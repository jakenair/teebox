import UIKit
import Capacitor
import FirebaseCore
import FirebaseAuth
import Sentry

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Sentry init runs FIRST so a crash inside FirebaseApp.configure
        // (rare but seen on misconfigured GoogleService-Info.plist) is
        // captured. PLACEHOLDER DSN — replace with the iOS DSN from
        // Sentry → Settings → Projects → teebox-ios → Client Keys.
        // See SENTRY_SETUP.md.
        SentrySDK.start { options in
            options.dsn = "https://PLACEHOLDER@sentry.io/PLACEHOLDER"
            // Match the iOS bundle's environment: DEBUG builds report as
            // "development", Release / TestFlight / App Store as
            // "production". Aligns with the web init heuristic.
            #if DEBUG
            options.environment = "development"
            #else
            options.environment = "production"
            #endif
            // CFBundleShortVersionString is the user-visible version
            // (e.g. "1.0.0"). Pair with the build number for uniqueness.
            let shortVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "unknown"
            let buildNumber = (Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "0"
            options.releaseName = "teebox-ios@\(shortVersion)+\(buildNumber)"
            options.tracesSampleRate = 0.1
            // Privacy: screenshots + view hierarchy attachments can leak
            // photos in listings + chat content. Disable both.
            options.attachScreenshot = false
            options.attachViewHierarchy = false
            // Auto session tracking powers crash-free-user-rate in the
            // Sentry release-health dashboard.
            options.enableAutoSessionTracking = true
            // PII scrubber. Mirror the web/server beforeSend behaviour.
            options.beforeSend = { event in
                event.user?.email = nil
                event.user?.ipAddress = nil
                event.user?.username = nil
                return event
            }
        }
        FirebaseApp.configure()
        DispatchQueue.main.async {
            application.registerForRemoteNotifications()
        }
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {}
    func applicationDidEnterBackground(_ application: UIApplication) {}
    func applicationWillEnterForeground(_ application: UIApplication) {}
    func applicationDidBecomeActive(_ application: UIApplication) {}
    func applicationWillTerminate(_ application: UIApplication) {}

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Firebase Auth needs first crack at the URL (reCAPTCHA fallback flow can
        // bounce through Safari → back here).
        if Auth.auth().canHandle(url) {
            return true
        }
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        // Match the build's aps-environment. Debug builds use the sandbox
        // APNs servers; Release / TestFlight / App Store use prod. Picking
        // the wrong type silently routes the auth-silent-push to a server
        // that will never deliver it, which is exactly the
        // "phone code never arrives" symptom we were chasing.
        #if DEBUG
        Auth.auth().setAPNSToken(deviceToken, type: .sandbox)
        #else
        Auth.auth().setAPNSToken(deviceToken, type: .prod)
        #endif
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    }

    func application(_ application: UIApplication, didReceiveRemoteNotification notification: [AnyHashable : Any], fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        if Auth.auth().canHandleNotification(notification) {
            completionHandler(.noData)
            return
        }
        completionHandler(.newData)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

}

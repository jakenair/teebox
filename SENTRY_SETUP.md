# Sentry Setup — User-Side Steps

Crash + error reporting is wired across all three TeeBox surfaces
(web, iOS, Cloud Functions), but the code ships with `PLACEHOLDER`
DSNs that must be replaced before any errors will reach Sentry. This
doc walks through the one-time setup.

Estimated time: **15–20 minutes**.

## 1. Create the Sentry account + project

1. Sign up at <https://sentry.io>. The free "Developer" plan covers
   5k errors/month + 10k performance events/month — plenty for v1.
2. Create an **Organization** named `teebox` (or whatever).
3. Inside that org, create **three Projects**, all pointed at the
   SAME organization (so errors aggregate into one dashboard):

   | Project name  | Platform tab to pick      |
   |---------------|---------------------------|
   | `teebox-web`  | Browser → JavaScript      |
   | `teebox-ios`  | Mobile → Cocoa (Swift)    |
   | `teebox-fns`  | Server → Node.js          |

   Why three projects: per-platform release health (crash-free user
   rate, sessions, App Store version filters) only works when the
   SDK + project type match. One project per SDK is the supported
   shape — Sentry's docs explicitly recommend this.

## 2. Copy the three DSNs

Each project has a Client Key (DSN) at
**Settings → Projects → \<project\> → Client Keys (DSN)**. Copy each.

The DSNs are public values for the web + iOS SDKs (visible in the
shipped JS / app binary) — that's fine, they only allow event
submission, not reads. The functions DSN goes into a Firebase secret
since the server has no client-side disclosure.

| Surface         | Where to paste                                                                 |
|-----------------|--------------------------------------------------------------------------------|
| Web             | `index.html` — search for `https://PLACEHOLDER@sentry.io/PLACEHOLDER`           |
| iOS             | `ios/App/App/AppDelegate.swift` — same placeholder string                       |
| Cloud Functions | `firebase functions:secrets:set SENTRY_DSN` (uses the `teebox-fns` DSN)         |

After pasting the web + iOS DSNs, commit and redeploy:

```bash
# Web
npm run build:web
git add index.html
git commit -m "config: paste real Sentry DSN for web"
git push

# iOS
cd ios/App && pod install   # see step 3
# Then rebuild + upload via Xcode / Transporter as normal.

# Functions
firebase functions:secrets:set SENTRY_DSN
# (paste the teebox-fns DSN at the prompt)
firebase deploy --only functions
```

## 3. iOS — install the Sentry pod

The Podfile already lists `pod 'Sentry', '~> 8.46'`. From the repo
root, run:

```bash
cd ios/App
pod install --repo-update
```

This downloads the Sentry framework + regenerates the xcworkspace.
**Re-open Xcode from `App.xcworkspace` (not the .xcodeproj)** after
this — opening the project file directly will fail to link Sentry.

Sanity check:

```bash
grep -c "Sentry" ios/App/Podfile          # >= 1
grep -c "Sentry" ios/App/App/AppDelegate.swift  # >= 1
grep "Sentry" ios/App/Podfile.lock        # should appear after pod install
```

## 4. Wire alert rules

Sentry alert rules live in the Sentry web UI, not in code. After the
DSNs are pasted and the first events flow:

### Alert 1 — every new production error

Per-project (do this on **all three** projects).

1. Sentry → \<project\> → **Alerts** → **Create Alert** → **Issues**
2. **When** — `A new issue is created`
3. **If** (filter) — `The event's environment equals production`
4. **Then** — `Send a notification to → Member: jakenair23@gmail.com`
5. Action interval: **Every event** (no debounce — we want every
   first occurrence). Subsequent occurrences of the same issue won't
   re-fire, so volume stays bounded.
6. Save as `New issue (prod) → jake`.

### Alert 2 — crash-free user rate drop (iOS only)

Sentry's "Release Health" view exposes a `crash_free_users` metric
that only the iOS SDK reports today (web `tracesSampleRate` is low
and session replay is on-error-only).

1. Sentry → `teebox-ios` → **Alerts** → **Create Alert** → **Metric**
2. Metric: `Crash Free Sessions Rate (users)`
3. Threshold: `is less than 99%` over the **last 1 hour**
4. Action: notify `jakenair23@gmail.com`
5. Save as `iOS crash-free user rate < 99%`.

### Optional — function timeout alert

Cloud Run revisions time out at the function's `timeoutSeconds:` cap
and surface as uncaught errors. Add a third alert on `teebox-fns`:

1. **When** — `An event is seen`
2. **If** — `event.exception.values[].type` contains `TimeoutError`
3. **Then** — notify Jake

This lights up when (e.g.) the Stripe webhook starts spending too
long in `processedStripeEvents` reads.

## 5. Verify (post-deploy smoke)

After the first deploy with real DSNs:

### Web

Open <https://teeboxmarket.com> in a browser, open the console, and:

```js
// Should trigger a Sentry event tagged release=teebox-web@<version>
Sentry.captureException(new Error("smoke test — delete me"));
```

A new issue should land in Sentry within ~10 seconds. Verify the
`environment` tag is `production` and the `release` tag matches the
version in root `package.json`.

### iOS

In the App, force a crash from a debug build:

```swift
// Wire to a hidden debug-menu button if you want, or call once on
// boot in a one-off DEBUG branch:
#if DEBUG
SentrySDK.crash()
#endif
```

Crash report should appear in Sentry → `teebox-ios` after the next
app launch (Sentry buffers crash reports to disk and flushes on the
next clean start).

### Functions

Pick any wrapped function (e.g. `dailyEmailSmokeManual`) and force a
fail by passing a bad header or trigger:

```bash
curl -X POST -H "X-Smoke-Trigger: 0" \
  https://us-central1-teebox-market.cloudfunctions.net/dailyEmailSmokeManual
```

The 404 path doesn't throw, so to actually test a crash temporarily
deploy a one-line `throw new Error("sentry smoke");` in
`runEmailSmoke()` and trigger via header `X-Smoke-Trigger: 1`. The
error should land in `teebox-fns` tagged with a `K_REVISION` release
like `00043-abc` (Cloud Run auto-injects this per revision).

## 6. Release-tag handoff (Source Maps + dSYMs — optional)

The release tracking we wired is name-only (no symbolication uploads).
That's fine for v1 — JS stack traces stay readable on the
non-minified inline `<script>` blocks in index.html, and Swift
symbols are embedded in the .app for DEBUG and Release builds (until
"Strip Debug Symbols" is on for Release, which Xcode defaults to OFF
for app builds).

When you do want symbol uploads:

- **Web**: install `@sentry/cli`, run `sentry-cli releases new` +
  `sentry-cli releases files upload-sourcemaps dist/` in the
  `deploy:hosting` script. Not needed until you start bundling JS
  (today index.html is hand-written).
- **iOS**: enable "Upload symbols to Sentry" via the
  `sentry-cocoa` Run Script build phase. Documented at
  <https://docs.sentry.io/platforms/apple/guides/ios/dsym/>.
- **Functions**: Cloud Functions don't minify, so source maps are a
  no-op. Skip.

## 7. Where the placeholders live (audit checklist)

If you forget which spots need DSN edits, search for `PLACEHOLDER`:

```bash
grep -rn "PLACEHOLDER@sentry.io" \
  index.html ios/App/App/AppDelegate.swift functions/lib/sentry.js
```

There should be exactly **2 hits** after setup is complete (web
inline DSN + iOS inline DSN) and **0 hits** for the functions DSN
(it lives in the Firebase secret, not in source).

## 8. Known gaps / TODOs

- **Functions wrap coverage**: only 7 of ~60+ Cloud Functions
  handlers are wrapped today (the highest-value ones). The other
  ~55+ handlers are still vulnerable to silent error swallowing.
  Wrap the next batch by following the pattern documented at the
  top of `functions/lib/sentry.js`.
- **No session replay on iOS**: Sentry's Cocoa SDK has a separate
  "Sentry Session Replay" beta. We disabled `attachScreenshot` +
  `attachViewHierarchy` for privacy — re-evaluate if a specific
  crash pattern can't be reproduced from stack trace alone.
- **No GPC/DNT check**: web init doesn't honour
  `navigator.globalPrivacyControl`. Sentry doesn't run ads or sell
  data, so this isn't a GDPR/CCPA issue today, but tightening the
  init to skip when `window.__gpc === true` would be a clean
  future change.

/**
 * functions/lib/sentry.js
 * ─────────────────────────────────────────────────────────────────────────
 * Crash + unhandled-error reporting for Cloud Functions, backed by Sentry.
 *
 * WHAT IT DOES
 *   - `initSentry()` lazily initializes `@sentry/node` exactly once per
 *     warm instance, using the SENTRY_DSN secret. Repeat calls are no-ops.
 *   - `wrapFunction(handler)` wraps a Cloud Function entrypoint so any
 *     unhandled exception is reported to Sentry (and flushed before the
 *     instance is allowed to terminate) and then re-thrown so Cloud
 *     Functions sees the original failure shape.
 *   - PII scrubber in `beforeSend` nukes email + ip_address off the
 *     captured user context. We do NOT want Sentry holding marketplace
 *     contact data even temporarily.
 *
 * HOW TO WRAP A NEW HANDLER
 *   Change
 *       exports.foo = onRequest(opts, async (req, res) => { ... });
 *   to
 *       exports.foo = onRequest(
 *         { ...opts, secrets: [...(opts.secrets || []), SENTRY_DSN] },
 *         wrapFunction(async (req, res) => { ... })
 *       );
 *   The `SENTRY_DSN` secret MUST be listed in the function's `secrets:`
 *   array — otherwise `SENTRY_DSN.value()` returns undefined at runtime
 *   and `Sentry.init()` silently no-ops. The wrapper still catches errors
 *   but they get dropped before egressing.
 *
 *   For `onCall` handlers the wrapper signature is identical — the call
 *   handler receives `(request)` instead of `(req, res)`, but the
 *   wrapper passes args through verbatim.
 *
 *   For `onSchedule` and Firestore triggers the wrapper still works
 *   exactly the same (a single `event` arg).
 *
 * RELEASE TRACKING
 *   We read `process.env.K_REVISION`, which Cloud Run / Cloud Functions
 *   v2 injects on every revision automatically (e.g. "00043-abc"). That
 *   becomes the Sentry release identifier, so Sentry shows crash rates
 *   per deploy without us having to plumb anything extra.
 *
 * SAMPLING
 *   tracesSampleRate is set low (0.05). We don't run any explicit
 *   `Sentry.startTransaction()` calls today, so tracing is mostly free —
 *   but the low rate guards against an accidental future trace explosion.
 *
 * SECRETS REQUIRED
 *   - SENTRY_DSN — set via `firebase functions:secrets:set SENTRY_DSN`
 *     using the DSN from your Sentry project's "Server" / "Node" SDK
 *     setup page. NOTE: this is the SAME Sentry project as the web +
 *     iOS SDKs use; the DSN string differs per platform tab but routes
 *     to the same project. See SENTRY_SETUP.md.
 */

const {defineSecret} = require("firebase-functions/params");
const {logger} = require("firebase-functions");

// Lazy require so we don't pay the load cost on cold-starts that never
// touch a wrapped handler (e.g. emulator-only smoke runs). The Sentry
// SDK is ~600KB unminified — small but not free.
let _Sentry = null;
let _initialized = false;
let _initFailed = false;

const SENTRY_DSN = defineSecret("SENTRY_DSN");

function loadSentry() {
  if (_Sentry) return _Sentry;
  try {
    _Sentry = require("@sentry/node");
  } catch (e) {
    // @sentry/node not installed — log once and fall back to no-op.
    // This lets the smoke tests + local dev work without forcing every
    // contributor to `npm install` after pulling.
    if (!_initFailed) {
      logger.warn("[sentry] @sentry/node not available — no-op mode", {
        err: e && e.message,
      });
      _initFailed = true;
    }
    return null;
  }
  return _Sentry;
}

function initSentry() {
  if (_initialized) return;
  const Sentry = loadSentry();
  if (!Sentry) {
    _initialized = true; // don't retry on every wrapped call
    return;
  }

  // SENTRY_DSN.value() throws if the secret isn't bound to the function
  // declaration (`secrets: [SENTRY_DSN]`). Catch + warn so a missed
  // binding produces a single log line instead of crashing every call.
  let dsn;
  try {
    dsn = SENTRY_DSN.value();
  } catch (e) {
    logger.warn("[sentry] SENTRY_DSN not bound to this function", {
      err: e && e.message,
    });
    _initialized = true;
    return;
  }
  if (!dsn || dsn.includes("PLACEHOLDER")) {
    // Placeholder or unset — Sentry will never accept events. Skip init
    // so we don't fire warnings on every single function invocation.
    _initialized = true;
    return;
  }

  try {
    Sentry.init({
      dsn,
      environment: process.env.FUNCTIONS_EMULATOR === "true" ?
        "development" :
        "production",
      // Cloud Run injects K_REVISION per revision (e.g. "00043-abc").
      // Maps 1:1 to a deploy, so crash-by-release lights up automatically.
      release: process.env.K_REVISION || "unknown",
      tracesSampleRate: 0.05,
      // We don't want Sentry's default integrations capturing console.log
      // or unhandled-rejection events from unrelated processes — keep the
      // surface narrow to "things wrapFunction reported".
      beforeSend(event) {
        if (event.user) {
          delete event.user.email;
          delete event.user.ip_address;
        }
        // Some Cloud Function frameworks copy req.body into the event
        // request payload. Strip anything that looks like an email.
        if (event.request && event.request.data) {
          try {
            const s = typeof event.request.data === "string" ?
              event.request.data :
              JSON.stringify(event.request.data);
            if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(s)) {
              event.request.data = "[redacted: contains email]";
            }
          } catch (_e) {
            // Defensive — never let beforeSend itself throw.
          }
        }
        return event;
      },
    });
    _initialized = true;
    logger.info("[sentry] initialized", {
      release: process.env.K_REVISION || "unknown",
    });
  } catch (e) {
    logger.warn("[sentry] init failed — running without crash reporting", {
      err: e && e.message,
    });
    _initialized = true;
  }
}

/**
 * Wrap a Cloud Function handler. Forwards all args; reports any thrown
 * exception to Sentry; flushes (up to 2s) before re-throwing so the
 * event makes it out before the instance is reaped.
 *
 * Works for onRequest, onCall, onSchedule, onDocument* — anything that
 * returns either a promise or a synchronous value.
 */
function wrapFunction(handler) {
  return async (...args) => {
    initSentry();
    const Sentry = _Sentry;
    try {
      return await handler(...args);
    } catch (e) {
      if (Sentry && _initialized) {
        try {
          Sentry.captureException(e);
          // 2s flush ceiling — Cloud Functions kills the instance fast
          // after the handler returns/throws, so we can't wait forever.
          await Sentry.flush(2000);
        } catch (_inner) {
          // Sentry shouldn't be able to swallow the original error.
        }
      }
      throw e;
    }
  };
}

module.exports = {
  initSentry,
  wrapFunction,
  SENTRY_DSN,
  // Lazy accessor so callers can capture custom events without forcing
  // @sentry/node to load if they don't need it.
  get Sentry() {
    return loadSentry();
  },
};

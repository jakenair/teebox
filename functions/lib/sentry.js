/**
 * functions/lib/sentry.js — error reporting for Cloud Functions (r345 lane).
 *
 * NO-OP BY DESIGN until SENTRY_DSN exists in the function's environment:
 *   - no env var  → wrapFunction() returns the handler untouched, zero overhead
 *   - env present → lazy Sentry.init on first call, capture + flush + rethrow
 * The DSN is a plain env var (bind it at deploy with
 * --set-secrets SENTRY_DSN=SENTRY_DSN:latest) rather than defineSecret(), so a
 * deploy never fails because the secret doesn't exist yet. Nothing ships until
 * Jake hands over the DSN (see .internal-docs/SENTRY_REVIVAL_PLAN_2026-10-15.md).
 *
 * Privacy: user email / IP are stripped in beforeSend; request bodies that look
 * like they contain an email are redacted. Tracing and profiling are OFF
 * (free tier; errors only).
 */
const {logger} = require("firebase-functions");

let Sentry = null;
let initialized = false;

function dsn() {
  const v = process.env.SENTRY_DSN;
  return v && !v.includes("PLACEHOLDER") ? v : null;
}

function init() {
  if (initialized) return Sentry;
  initialized = true;
  if (!dsn()) return null;
  try {
    // eslint-disable-next-line global-require
    Sentry = require("@sentry/node");
    Sentry.init({
      dsn: dsn(),
      environment: process.env.FUNCTIONS_EMULATOR === "true" ? "development" : "production",
      release: process.env.K_REVISION ? `teebox-fns@${process.env.K_REVISION}` : "teebox-fns@unknown",
      tracesSampleRate: 0,
      profilesSampleRate: 0,
      sampleRate: 1.0,
      maxBreadcrumbs: 30,
      beforeSend(event) {
        if (event.user) { delete event.user.email; delete event.user.ip_address; }
        if (event.request && event.request.data) {
          try {
            const s = typeof event.request.data === "string" ? event.request.data : JSON.stringify(event.request.data);
            if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(s)) event.request.data = "[redacted: contains email]";
          } catch (_e) { /* leave as is */ }
        }
        return event;
      },
    });
    logger.info("[sentry] initialised", {release: process.env.K_REVISION || "unknown"});
  } catch (e) {
    logger.warn("[sentry] init failed — continuing without error reporting", {err: e && e.message});
    Sentry = null;
  }
  return Sentry;
}

/** Report an error and wait (briefly) for delivery. Safe to call when Sentry is off. */
async function captureException(err, context) {
  const S = init();
  if (!S) return;
  try {
    S.withScope((scope) => {
      if (context && context.function) scope.setTag("function", context.function);
      if (context && context.kind) scope.setTag("trigger", context.kind);
      if (context && context.uid) scope.setUser({id: context.uid});
      if (context && context.extra) scope.setContext("extra", context.extra);
      S.captureException(err);
    });
    await S.flush(2000);
  } catch (e) {
    logger.warn("[sentry] capture failed", {err: e && e.message});
  }
}

/**
 * wrapFunction(name, handler) — works for every v2 handler shape:
 *   onCall      (request)       → uid from request.auth
 *   onRequest   (req, res)
 *   onSchedule  (event)
 *   onDocument* (event)
 * Errors are captured and RETHROWN, so Firebase's own retry/HTTP semantics are
 * unchanged. HttpsError with a non-"internal" code is the handler saying "no" to
 * the caller — not a crash — and is not reported.
 */
function wrapFunction(name, kind, handler) {
  if (typeof kind === "function") { handler = kind; kind = "unknown"; }
  if (!dsn()) return handler;                        // no DSN → untouched
  return async function sentryWrapped(...args) {
    try {
      return await handler.apply(this, args);
    } catch (err) {
      const code = err && err.code;
      const isExpected = kind === "onCall" && err && err.constructor && err.constructor.name === "HttpsError" && code && code !== "internal" && code !== "unknown";
      if (!isExpected) {
        const req = args[0] || {};
        const uid = req.auth && req.auth.uid;
        await captureException(err, {function: name, kind, uid});
      }
      throw err;
    }
  };
}

module.exports = {wrapFunction, captureException, init, isEnabled: () => !!dsn()};

// functions/opsAlert.js
//
// Lightweight ops alerting for CRITICAL money-path + notification failures.
// Reuses the existing SMOKE_ALERT_WEBHOOK channel (the same one the Bingo
// cross-platform monitor posts to). Every alert is ALSO logged via
// logger.error with an [OPS_ALERT] prefix, so it is greppable in Cloud Logging
// even when the webhook secret is unset or the POST fails.
//
// Design contract: opsAlert() is BEST-EFFORT and NEVER throws. It is called
// from inside catch blocks on the payment / refund / notification paths, so it
// must not be able to turn an already-handled failure into an unhandled one.
// Any function that calls opsAlert MUST include OPS_ALERT_WEBHOOK in its
// `secrets:` array (and, for gcloud deploys, in --set-secrets) so the value is
// readable at runtime. If the secret is absent the log line still lands.

const crypto = require("crypto");
const http = require("http");
const https = require("https");
const {defineSecret} = require("firebase-functions/params");
const {logger} = require("firebase-functions");

// Same secret NAME the Bingo monitor uses — one shared alert channel. Defining
// the same param in two modules is fine; the params registry keys by name.
const OPS_ALERT_WEBHOOK = defineSecret("SMOKE_ALERT_WEBHOOK");

function postJson(urlString, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch (e) {
      reject(new Error(`invalid SMOKE_ALERT_WEBHOOK URL: ${e.message}`));
      return;
    }
    const lib = parsed.protocol === "http:" ? http : https;
    const req = lib.request({
      method: "POST",
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
      path: parsed.pathname + parsed.search,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      },
      timeout: timeoutMs,
    }, (resp) => {
      // Drain; the caller decides from the status whether to try again.
      resp.on("data", () => {});
      resp.on("end", () => resolve(resp.statusCode));
    });
    req.on("timeout", () => req.destroy(new Error("webhook POST timed out")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/**
 * Fire a best-effort ops alert. NEVER throws.
 * @param {string} severity  "critical" | "warn"
 * @param {string} title     short human headline
 * @param {object} [details] structured context (orderId, refundId, error, ...)
 * @param {{timeoutMs: (number|undefined)}} [opts] per attempt; callers with a
 *   short deadline keep the default (two attempts stay under 22 s)
 */
async function opsAlert(severity, title, details = {}, opts = {}) {
  const sev = String(severity || "warn").toUpperCase();
  // Always log first — this is the durable record, independent of the webhook.
  try {
    // INFO alerts (the daily message-holds digest with nothing pending, an
    // API access request) are notices, not failures: log them at INFO so
    // they stop counting as function errors. The ops alert policy only
    // matches CRITICAL/ERROR/WARN, and the webhook below still posts them.
    const line = `[OPS_ALERT][${sev}] ${title}`;
    if (sev === "INFO") logger.info(line, details);
    else logger.error(line, details);
  } catch (_e) { /* logging must never break the caller */ }

  let url;
  try {
    url = OPS_ALERT_WEBHOOK.value();
  } catch (_e) {
    return; // secret not bound at runtime — the log line above is the record
  }
  if (!url) return;

  try {
    const lines = Object.entries(details)
        .map(([k, v]) =>
          `  ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join("\n");
    const message =
      `\u{1F6A8} TeeBox OPS ALERT [${sev}]\n` +
      `${title}\n` +
      (lines ? `${lines}\n` : "");
    // One id per alert. The relay uses it as the email's idempotency key, so
    // the retry of an alert that did get through is not a second email, and
    // two alerts in the same minute are never mistaken for one (2026-11-23).
    const alertId = crypto.randomUUID();
    const body = JSON.stringify({text: message, content: message, message, alertId});
    const timeoutMs = opts.timeoutMs || 10_000;
    let failed = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const status = await postJson(url, body, timeoutMs);
        if (status >= 200 && status < 300) {
          if (attempt > 1) logger.info("[OPS_ALERT] relay answered on the second try", {alertId, first: failed});
          return;
        }
        failed = `relay answered ${status}`;
      } catch (e) {
        failed = String(e && e.message || e);
      }
      // The first call often times out on the relay's cold start; by now it
      // is warm.
      if (attempt === 1) await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(failed);
  } catch (err) {
    logger.error(
        `[OPS_ALERT] webhook POST failed twice: ${err && err.message || err}`);
  }
}

module.exports = {opsAlert, OPS_ALERT_WEBHOOK};

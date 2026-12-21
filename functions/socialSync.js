/**
 * functions/socialSync.js — read-only Meta analytics collector (2026-12-19).
 *   socialSyncDaily  05:00 Central: Instagram, Facebook Page and Ads insights → Firestore
 *   socialSyncNow    admin/team callable: the same run, at most once per 10 minutes
 * Reads Meta only (GET). Writes socialSnapshots / socialPosts / socialAds /
 * socialSync. Logic lives in lib/social/*; this file wires secrets, Firestore
 * and fetch.
 */
"use strict";
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {defineSecret} = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const {adminOrTeamGate} = require("./lib/adminGate");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");
const SYNC = require("./lib/social/sync");

const META_SYSTEM_USER_TOKEN = defineSecret("META_SYSTEM_USER_TOKEN");
const META_APP_SECRET = defineSecret("META_APP_SECRET");
const OPTS = {region: "us-central1", memory: "512MiB", timeoutSeconds: 540, maxInstances: 1,
  secrets: [META_SYSTEM_USER_TOKEN, META_APP_SECRET, OPS_ALERT_WEBHOOK]};

function readSecret(s) {
  try { return String(s.value() || "").trim(); } catch (_e) { return ""; }
}

/** {token, appSecret} or null when either is not set yet. */
function secrets(read = readSecret) {
  const token = read(META_SYSTEM_USER_TOKEN);
  const appSecret = read(META_APP_SECRET);
  return token && appSecret ? {token, appSecret} : null;
}

/**
 * The scheduled body. deps injectable for tests.
 * @return {Promise<object>} run summary, or {skipped: "not_configured"}
 */
async function daily({db, fetchImpl = fetch, keys, nowMs = Date.now(), alert = opsAlert, log = logger, sleep} = {}) {
  if (!keys) {
    log.warn("socialSync: META_SYSTEM_USER_TOKEN / META_APP_SECRET not set — skipping");
    return {skipped: "not_configured"};
  }
  return SYNC.runSync({db, fetchImpl, token: keys.token, appSecret: keys.appSecret, nowMs, alert, log, sleep});
}

/** The callable body (after the admin check). */
async function now({db, fetchImpl = fetch, keys, nowMs = Date.now(), alert = opsAlert, log = logger, sleep} = {}) {
  if (!keys) {
    log.warn("socialSync: META_SYSTEM_USER_TOKEN / META_APP_SECRET not set — skipping");
    return {ok: false, skipped: "not_configured"};
  }
  const slot = await SYNC.claimNowSlot(db, nowMs);
  if (!slot.ok) {
    throw new HttpsError("resource-exhausted", `Ran recently. Try again in ${Math.ceil(slot.retryAfterMs / 60000)} min.`);
  }
  return {ok: true, summary: await SYNC.runSync({db, fetchImpl, token: keys.token, appSecret: keys.appSecret, nowMs, alert, log, sleep})};
}

exports.socialSyncDaily = onSchedule(
    {...OPTS, schedule: "0 5 * * *", timeZone: "America/Chicago"},
    async () => {
      if (!admin.apps.length) admin.initializeApp();
      await daily({db: admin.firestore(), keys: secrets()});
    },
);

exports.socialSyncNow = onCall(
    {...OPTS},
    async (req) => {
      adminOrTeamGate(req);
      if (!admin.apps.length) admin.initializeApp();
      return now({db: admin.firestore(), keys: secrets()});
    },
);

exports._internal = {daily, now, secrets, readSecret};

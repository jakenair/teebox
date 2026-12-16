"use strict";
// Hourly eBay sync for every imported shop (see lib/baygolfSync.js and the list in lib/ebaySource.js). The 8 AM CT
// run also sends Jake the daily summary, per shop, with the listings removed. An alert goes out at once only for a
// real failure; a routine removal is not one (Jake 2026-12-14).
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {defineSecret} = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");
const EBAY_APP_ID = defineSecret("EBAY_APP_ID");
const EBAY_CERT_ID = defineSecret("EBAY_CERT_ID");

/** One hourly run. deps: {S (lib/baygolfSync), db, FieldValue, checkItem, alert(sev, title, details), log, now()} */
async function hourly({S, db, FieldValue, checkItem, alert, log = logger, now = Date.now}) {
  let failed = null;
  try {
    const out = await S.runSync({db, FieldValue, checkItem, now});
    log.info("baygolfEbaySync", {...out, removed: out.removed.length, priceChanges: out.priceChanges.length, errors: out.errors.length,
      ...(out.removed.length ? {removedItems: out.removed.map((r) => `${r.seller} ${r.itemId}`).slice(0, 50)} : {})});
    for (const a of S.alertsFor(out)) await alert("warn", a.title, a.details);
  } catch (e) {
    failed = e;
    await alert("warn", "eBay sync: the hourly run failed", {error: String(e && e.message || e).slice(0, 300)});
  }
  const hour = Number(new Date(now()).toLocaleString("en-US", {timeZone: "America/Chicago", hour: "numeric", hour12: false}));
  if (hour === 8) await alert("info", "eBay sync: daily summary", await S.dailySummary(db, now()));
  if (failed) throw failed;
}

const baygolfEbaySync = onSchedule(
    {schedule: "every 60 minutes", timeZone: "America/Chicago", region: "us-central1", memory: "256MiB", timeoutSeconds: 540,
      secrets: [EBAY_APP_ID, EBAY_CERT_ID, OPS_ALERT_WEBHOOK]},
    async () => {
      if (!admin.apps.length) admin.initializeApp();
      const {checkItem} = require("./lib/ebayBrowse");
      const keys = {appId: EBAY_APP_ID.value(), certId: EBAY_CERT_ID.value()};
      await hourly({S: require("./lib/baygolfSync"), db: admin.firestore(), FieldValue: admin.firestore.FieldValue,
        checkItem: (id) => checkItem(id, {...keys, timeoutMs: 8000}), alert: opsAlert});
    });

module.exports = {baygolfEbaySync, _hourly: hourly};

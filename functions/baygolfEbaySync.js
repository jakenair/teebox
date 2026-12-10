"use strict";
// Hourly Bay Golf eBay sync (see lib/baygolfSync.js). 8 AM CT run also sends Jake the daily summary.
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {defineSecret} = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");
const EBAY_APP_ID = defineSecret("EBAY_APP_ID");
const EBAY_CERT_ID = defineSecret("EBAY_CERT_ID");

const baygolfEbaySync = onSchedule(
    {schedule: "every 60 minutes", timeZone: "America/Chicago", region: "us-central1", memory: "256MiB", timeoutSeconds: 540,
      secrets: [EBAY_APP_ID, EBAY_CERT_ID, OPS_ALERT_WEBHOOK]},
    async () => {
      if (!admin.apps.length) admin.initializeApp();
      const db = admin.firestore();
      const {checkItem} = require("./lib/ebayBrowse");
      const S = require("./lib/baygolfSync");
      const keys = {appId: EBAY_APP_ID.value(), certId: EBAY_CERT_ID.value()};
      const out = await S.runSync({db, FieldValue: admin.firestore.FieldValue, checkItem: (id) => checkItem(id, {...keys, timeoutMs: 8000})});
      logger.info("baygolfEbaySync", {...out, removed: out.removed.length, priceChanges: out.priceChanges.length, errors: out.errors.length});
      if (out.removed.length || out.skippedMidCheckout.length) {
        await opsAlert("warn", `Bay Golf: ${out.removed.length} listing(s) removed, sold/ended on eBay`,
            {removed: out.removed.map((r) => `${r.itemId} ${r.title}`).slice(0, 20), midCheckout: out.skippedMidCheckout.map((r) => r.itemId)});
      }
      if (out.errors.length >= 10) await opsAlert("warn", `Bay Golf eBay sync: ${out.errors.length} eBay errors this run`, {sample: out.errors.slice(0, 5)});
      const hour = Number(new Date().toLocaleString("en-US", {timeZone: "America/Chicago", hour: "numeric", hour12: false}));
      if (hour === 8) {
        const sum = await S.dailySummary(db);
        try { sum.sellerFeedPoll = await require("./lib/baygolfPoll").pollSummary(db); } catch (_e) { sum.sellerFeedPoll = "summary unavailable"; }
        await opsAlert("info", "Bay Golf eBay sync: daily summary", sum);
      }
    });

module.exports = {baygolfEbaySync};

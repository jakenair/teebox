"use strict";
// Hourly stock check for shops imported from a public Shopify product list (lib/storeStockSweep.js). Report only
// until opsFlags/blakeStockCheck.write is true. An alert goes out when the shop can't be read or a run stops itself;
// a routine change is logged, not alerted. No emails to the seller or buyers.
const {onSchedule} = require("firebase-functions/v2/scheduler");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");

const sleep = (n) => new Promise((r) => setTimeout(r, n));
/** GET a public JSON url. 200 and 404 are answers; anything else is retried, then returned as it is. */
async function getJson(url) {
  let last = null;
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, {headers: {"user-agent": "catalog-sync/1.0"}, signal: AbortSignal.timeout(20000)}).catch(() => null);
    if (r && r.status === 200) return {status: 200, json: await r.json().catch(() => null)};
    if (r && r.status === 404) return {status: 404, json: null};
    last = r ? r.status : 0;
    await sleep(1500 * (i + 1));
  }
  return {status: last || 0, json: null};
}

/** One scheduled run over every shop. deps: {sweep, db, FieldValue, vault, getJson, alert, log, now} */
async function hourly({sweep, db, FieldValue, vault, getJson: get, alert, log = logger, now = Date.now}) {
  for (const S of sweep.STORES) {
    const flagRef = db.doc(S.flagDoc);
    const flag = (await flagRef.get()).data() || {};
    if (flag.enabled === false) { log.info("blakeStockCheck: off", {store: S.key}); continue; }
    let out;
    try {
      out = await sweep.runStore(S, {db, FieldValue, vault, getJson: get, write: flag.write === true, now});
    } catch (e) {
      const why = String(e && e.message || e).slice(0, 300);
      log.error("blakeStockCheck: run failed, nothing changed after the failure", {store: S.key, error: why});
      await flagRef.set({lastRun: {at: FieldValue.serverTimestamp(), error: why}}, {merge: true}).catch(() => {});
      await alert("warn", `Stock check (${S.name}): the shop could not be read; nothing changed`, {error: why});
      continue;
    }
    log.info("blakeStockCheck", {...out, off: out.off.length, back: out.back.length, skipped: out.skipped.length,
      offItems: out.off.map((x) => `${x.title} | $${x.price} | ${x.why} | ${x.result}`).slice(0, 60),
      backItems: out.back.map((x) => `${x.title} | $${x.price} | ${x.result}`).slice(0, 60)});
    await flagRef.set({lastRun: {at: FieldValue.serverTimestamp(), write: out.write, storeProducts: out.storeProducts,
      checked: out.checked, stillForSale: out.stillForSale, off: out.off.length, back: out.back.length,
      stoppedBy: out.stoppedBy || null}}, {merge: true}).catch(() => {});
    if (out.stoppedBy) await alert("warn", `Stock check (${S.name}) stopped itself: ${out.stoppedBy}`, {store: S.key});
  }
}

const blakeStockCheck = onSchedule(
    {schedule: "every 60 minutes", timeZone: "America/Chicago", region: "us-central1", memory: "512MiB", timeoutSeconds: 540,
      retryCount: 0, secrets: [OPS_ALERT_WEBHOOK]},
    async () => {
      if (!admin.apps.length) admin.initializeApp();
      await hourly({sweep: require("./lib/storeStockSweep"), db: admin.firestore(), FieldValue: admin.firestore.FieldValue,
        vault: require("./lib/listingVault"), getJson, alert: opsAlert});
    });

module.exports = {blakeStockCheck, _hourly: hourly, _getJson: getJson};

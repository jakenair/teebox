"use strict";
// Bay Golf eBay sync (2026-12-09, Jake-approved plan). Every live Bay Golf import (listing with an eBay source
// item number) is re-checked on eBay: the HOT set every 3 h, the rest every 24 h. A listing gone on eBay
// (sold / ended / 404) is set to status "removed", removedReason "seller_sold_elsewhere" (no emails), logged,
// and its ledger row marked. Prices are never changed here. A price is only REPORTED when eBay has dropped BELOW
// the TeeBox price (TeeBox would be the dearer place to buy); TeeBox at or under eBay is on purpose (Matt
// undercuts eBay, Jake 12-10) and is never flagged. Daily summary to Jake via the ops relay. Off switch: opsFlags/baygolfEbaySync {enabled:false}.
//
// Budget (Jake 12-09): eBay Browse allows 5,000 calls/day per keyset. ONE shared daily counter
// (baygolfEbaySync/_budget_<Pacific date>) is incremented by this sync, the import tool's publish re-checks and
// the checkout check. The sync stops when the shared counter reaches DAILY_CAP (2,300); the publish tool stops at
// 4,500; the checkout check NEVER reads the counter (it only adds to it), so a buyer is never let through
// unchecked because of a cap. Hourly runs take at most PER_RUN items.
const {BAYGOLF_SELLER} = require("./ebaySource");

const HOT_EVERY_MS = 3 * 3600e3;
const COLD_EVERY_MS = 24 * 3600e3;
const PER_RUN = 150;
const DAILY_CAP = 2300;
const HOT_PRICE = 75;
const LEDGER = "bulkUploads/admin_baygolf_ebay_20261208/rows";
const STATE = "baygolfEbaySync";
const LOG = "baygolfEbaySyncLog";

const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : (typeof t === "number" ? t : 0));
// eBay's daily call limits roll over on Pacific time.
const dayKey = (now) => new Date(now).toLocaleDateString("en-CA", {timeZone: "America/Los_Angeles"});
const budgetRef = (db, now) => db.doc(`${STATE}/_budget_${dayKey(now)}`);
/** Add n calls to the shared counter (never throws; never blocks the caller). */
async function countCalls(db, FieldValue, n, source, now = Date.now()) {
  try { await budgetRef(db, now).set({calls: FieldValue.increment(n), by: {[source]: FieldValue.increment(n)}, day: dayKey(now)}, {merge: true}); } catch (_e) { /* best effort */ }
}

/** Hot: $75+, watched, or in someone's checkout. (Not "new on TeeBox": the whole import goes live at once,
 *  which would make ~950 items hot and blow the budget; TeeBox age doesn't change the odds of an eBay sale.) */
function isHot(l) {
  return Number(l.ask) >= HOT_PRICE || Number(l.watchlistCount || 0) > 0 ||
    Number(l.quantityReserved || 0) > 0 || l.status === "pending";
}

/**
 * THE one way a Bay Golf import is pulled because it is gone on eBay (hourly sync and the seller-events poll
 * both use it): status "removed" / "seller_sold_elsewhere", no emails, ledger row marked, log entry.
 * @param {object} x {id, ref, itemId, l}
 * @return {Promise<string>} "removed" | "already-sold-or-gone" | "mid-checkout"
 */
async function removeGone(db, FieldValue, x, why, via, now = Date.now()) {
  const did = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(x.ref)).data();
    if (!cur || cur.status === "sold" || cur.status === "removed" || Number(cur.quantitySold || 0) > 0) return "already-sold-or-gone";
    // A buyer is paying right now: never pull it mid-payment; alert instead (checkout re-checks eBay too).
    if (cur.status === "pending" && cur.pendingPaymentIntentId && ms(cur.pendingUntil) > now) return "mid-checkout";
    tx.update(x.ref, {status: "removed", removedReason: "seller_sold_elsewhere", removedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(), ebayGone: {why: String(why || ""), via, at: FieldValue.serverTimestamp()}});
    return "removed";
  });
  if (did === "removed") {
    const lr = await db.collection(LEDGER).where("listingId", "==", x.id).limit(1).get();
    if (!lr.empty) await lr.docs[0].ref.update({stage: "removed", location: "listings", soldOnEbay: true, review: true, reviewReasons: [`sold or ended on eBay (${via}): ` + why], removedAt: FieldValue.serverTimestamp()});
    await db.collection(LOG).add({at: FieldValue.serverTimestamp(), action: "removed", via, listingId: x.id, itemId: x.itemId, title: String((x.l || {}).title || "").slice(0, 70), why, result: did});
  }
  return did;
}

/**
 * One sync pass.
 * @param {object} deps {db, FieldValue, checkItem(itemId) -> {state, why, priceCents}, now(), log}
 * @param {object} [o] {write=true, perRun, dailyCap, force=false (check everything once, still capped)}
 */
async function runSync(deps, o = {}) {
  const {db, FieldValue, checkItem} = deps;
  const now = (deps.now || Date.now)();
  const write = o.write !== false;
  const perRun = o.perRun || PER_RUN; const dailyCap = o.dailyCap || DAILY_CAP;
  const out = {at: new Date(now).toISOString(), mode: write ? "WRITE" : "dry run", live: 0, hot: 0, due: 0, checked: 0, ok: 0,
    removed: [], priceChanges: [], errors: [], skippedMidCheckout: [], budget: null, stoppedBy: null};
  const flag = (await db.doc("opsFlags/baygolfEbaySync").get()).data() || {};
  if (flag.enabled === false) return {...out, stoppedBy: "disabled (opsFlags/baygolfEbaySync)"};
  const used = Number(((await budgetRef(db, now).get()).data() || {}).calls || 0);
  let left = Math.max(0, dailyCap - used);
  out.budget = {day: dayKey(now), usedBefore: used, cap: dailyCap};

  const snap = await db.collection("listings").where("sellerId", "==", BAYGOLF_SELLER).where("status", "in", ["active", "pending"]).get();
  const items = [];
  for (const d of snap.docs) {
    const l = d.data(); const itemId = String(l.ebaySourceItemId || "");
    if (!/^\d{9,15}$/.test(itemId)) continue; // Matt's own listings: not imports
    items.push({id: d.id, ref: d.ref, l, itemId, hot: isHot(l)});
  }
  out.live = items.length; out.hot = items.filter((x) => x.hot).length;
  const states = new Map();
  for (const x of items) states.set(x.id, (await db.doc(`${STATE}/${x.id}`).get()).data() || {});
  const due = items.filter((x) => o.force || (now - ms(states.get(x.id).lastCheckedAt)) >= (x.hot ? HOT_EVERY_MS : COLD_EVERY_MS))
      .sort((a, b) => (b.hot - a.hot) || (ms(states.get(a.id).lastCheckedAt) - ms(states.get(b.id).lastCheckedAt)));
  out.due = due.length;
  for (const x of due) {
    if (out.checked >= perRun) { out.stoppedBy = `per-run cap ${perRun}`; break; }
    if (left <= 0) { out.stoppedBy = `daily cap ${dailyCap} reached`; break; }
    const v = await checkItem(x.itemId);
    out.checked++; left--;
    const st = {itemId: x.itemId, lastCheckedAt: FieldValue.serverTimestamp(), lastState: v.state, lastWhy: String(v.why || "").slice(0, 120), hot: x.hot};
    if (v.state === "error") { out.errors.push({listingId: x.id, itemId: x.itemId, why: v.why}); delete st.lastCheckedAt; st.lastErrorAt = FieldValue.serverTimestamp(); }
    if (v.state === "ok") {
      out.ok++;
      if (v.priceCents) {
        st.ebayPriceCents = v.priceCents;
        const tbCents = Math.round(Number(x.l.ask) * 100); const suggested = v.priceCents - 100;
        // Flag only when eBay is now cheaper than TeeBox. Never flag a TeeBox price already at or under eBay.
        if (Number.isFinite(tbCents) && v.priceCents < tbCents) {
          const pc = {listingId: x.id, itemId: x.itemId, title: String(x.l.title || "").slice(0, 70), ebay: v.priceCents / 100, teebox: tbCents / 100, suggested: suggested / 100};
          out.priceChanges.push(pc); st.priceFlag = {...pc, at: FieldValue.serverTimestamp(), applied: false};
        } else st.priceFlag = FieldValue.delete();
      }
    }
    if (v.state === "gone") {
      let did = "removed";
      if (write) did = await removeGone(db, FieldValue, x, v.why, "sync", now);
      const rec = {listingId: x.id, itemId: x.itemId, title: String(x.l.title || "").slice(0, 70), why: v.why, result: write ? did : "would remove"};
      if (did === "mid-checkout") out.skippedMidCheckout.push(rec); else out.removed.push(rec);
    }
    if (write) await db.doc(`${STATE}/${x.id}`).set(st, {merge: true});
  }
  if (write && out.checked) await countCalls(db, FieldValue, out.checked, "sync", now);
  if (write) await db.collection(LOG).add({at: FieldValue.serverTimestamp(), action: "run", live: out.live, hot: out.hot, due: out.due, checked: out.checked,
    ok: out.ok, removed: out.removed.length, priceChanges: out.priceChanges.length, errors: out.errors.length, stoppedBy: out.stoppedBy});
  return out;
}

/** Last 24 h for the daily summary (from the log + current price flags). */
async function dailySummary(db, now = Date.now()) {
  const since = new Date(now - 864e5);
  const logs = (await db.collection(LOG).where("at", ">=", since).get()).docs.map((d) => d.data());
  const runs = logs.filter((x) => x.action === "run");
  const removed = logs.filter((x) => x.action === "removed").map((x) => `${x.itemId} ${x.title} (${x.why})`);
  const flags = (await db.collection(STATE).where("priceFlag.applied", "==", false).get()).docs.map((d) => d.data().priceFlag)
      .map((p) => `${p.itemId} ${p.title}: eBay dropped to $${p.ebay.toFixed(2)}, TeeBox is $${p.teebox.toFixed(2)} (eBay − $1 would be $${p.suggested.toFixed(2)})`);
  return {runs: runs.length, checked: runs.reduce((a, r) => a + (r.checked || 0), 0), errors: runs.reduce((a, r) => a + (r.errors || 0), 0),
    removed, ebayNowCheaperThanTeeBox: flags};
}

module.exports = {runSync, dailySummary, removeGone, isHot, countCalls, dayKey, STATE, LOG, HOT_EVERY_MS, COLD_EVERY_MS, PER_RUN, DAILY_CAP};

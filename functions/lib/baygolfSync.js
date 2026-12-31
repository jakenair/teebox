"use strict";
// eBay sync for imported shops (2026-12-09 Bay Golf; 2026-12-14 every seller in lib/ebaySource EBAY_SELLERS; the
// file, function and collection names keep "baygolf" because they are deployed). Every live import (listing with an
// eBay source item number) is re-checked on eBay: the HOT set every 3 h, the rest every 12 h. A listing gone on eBay
// (sold, or ended for any reason, or 404: the sync doesn't care which) is set to status "removed", removedReason
// "seller_sold_elsewhere" (no emails), logged, and its ledger row marked. Prices are never changed here. A price is
// only REPORTED when eBay has dropped BELOW the TeeBox price; TeeBox at or under eBay is on purpose (Jake 12-10)
// and is never flagged.
// Off switch: opsFlags/baygolfEbaySync {enabled:false}; one shop only: {pausedSellers: ["gimmie609"]}.
//
// Budget: eBay Browse allows 5,000 calls/day per keyset. ONE shared daily counter
// (baygolfEbaySync/_budget_<Pacific date>) is incremented by this sync, the import tool's publish re-checks and
// the checkout check. The sync stops when the shared counter reaches DAILY_CAP; the publish tool stops at 4,500;
// the checkout check NEVER reads the counter (it only adds to it), so a buyer is never let through unchecked
// because of a cap. Numbers: scripts/simulate-ebay-sync.cjs.
// Fairness: due items are taken one per shop in turn (hot before cold), and no shop may use calls another shop
// still needs today, so a big shop can't starve a small one or the other way round.
const {EBAY_SELLERS} = require("./ebaySource");

const HOT_EVERY_MS = 3 * 3600e3;
const COLD_EVERY_MS = 12 * 3600e3;
// Runs are hourly and an item is stamped part-way through one, so exactly N hours later it is a minute or two
// short of due and slipped to the next hour (hot really ran every 4 h). Due a little early keeps the real pace.
const DUE_SLACK_MS = 15 * 60e3;
const PER_RUN = 250;
const DAILY_CAP = 3600;
// More than this many ended listings for one shop in a single run: pause that shop and alert, remove nothing (founder 12-24).
const BRAKE_PER_RUN = 25;
const MAX_ERRORS_IN_A_ROW = 10; // eBay is down or refusing us: stop, the next hourly run tries again
const MAX_RUN_MS = 7 * 60e3; // the function is killed at 9 minutes
const HOT_PRICE = 75;
const STATE = "baygolfEbaySync";
const LOG = "baygolfEbaySyncLog";
const ERROR_ALERT = 10;

const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : (typeof t === "number" ? t : 0));
// eBay's daily call limits roll over on Pacific time.
const dayKey = (now) => new Date(now).toLocaleDateString("en-CA", {timeZone: "America/Los_Angeles"});
const budgetRef = (db, now) => db.doc(`${STATE}/_budget_${dayKey(now)}`);
/** How much of the Pacific day is left, 0..1. */
function dayLeft(now) {
  const [h, m] = new Date(now).toLocaleTimeString("en-GB", {timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit"}).split(":").map(Number);
  return 1 - ((h % 24) * 60 + m) / 1440;
}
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

/** One item per shop in turn: [a1,a2,a3],[b1] -> a1,b1,a2,a3. */
function inTurn(lists) {
  const out = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}

/**
 * Calls to keep back for a shop for the rest of today: what its listings need, never more than an equal share of
 * the cap, shrinking as the day runs out.
 */
function reserveFor(hot, cold, now, dailyCap, shops) {
  const need = hot * (864e5 / HOT_EVERY_MS) + cold * (864e5 / COLD_EVERY_MS);
  return Math.ceil(Math.min(need, dailyCap / shops) * dayLeft(now));
}

/**
 * One sync pass over every shop.
 * @param {object} deps {db, FieldValue, checkItem(itemId) -> {state, why, priceCents}, now(), clock()}
 * @param {object} [o] {write=true, perRun, dailyCap, maxRunMs, sellers, force=false (check everything once, still capped)}
 */
async function runSync(deps, o = {}) {
  const {db, FieldValue, checkItem} = deps;
  const now = (deps.now || Date.now)();
  const clock = deps.clock || Date.now; const startedAt = clock();
  const write = o.write !== false;
  const perRun = o.perRun || PER_RUN; const dailyCap = o.dailyCap || DAILY_CAP; const maxRunMs = o.maxRunMs || MAX_RUN_MS;
  const out = {at: new Date(now).toISOString(), mode: write ? "WRITE" : "dry run", live: 0, hot: 0, due: 0, checked: 0, ok: 0,
    removed: [], priceChanges: [], errors: [], skippedMidCheckout: [], braked: [], budget: null, stoppedBy: null, capReachedFirst: false, sellers: {}};
  const flag = (await db.doc("opsFlags/baygolfEbaySync").get()).data() || {};
  if (flag.enabled === false) return {...out, stoppedBy: "disabled (opsFlags/baygolfEbaySync)"};
  const paused = Array.isArray(flag.pausedSellers) ? flag.pausedSellers : [];
  const budget = (await budgetRef(db, now).get()).data() || {};
  const used = Number(budget.calls || 0);
  let left = Math.max(0, dailyCap - used);
  out.budget = {day: dayKey(now), usedBefore: used, cap: dailyCap};

  const shops = [];
  for (const seller of (o.sellers || EBAY_SELLERS)) {
    const sum = out.sellers[seller.key] = {live: 0, hot: 0, due: 0, checked: 0, ok: 0, removed: 0, priceChanges: 0, errors: 0};
    if (paused.includes(seller.key)) { sum.paused = true; continue; }
    const snap = await db.collection("listings").where("sellerId", "==", seller.uid).where("status", "in", ["active", "pending"]).get();
    const items = [];
    for (const d of snap.docs) {
      const l = d.data(); const itemId = String(l.ebaySourceItemId || "");
      if (!/^\d{9,15}$/.test(itemId)) continue; // the seller's own TeeBox listings: not imports
      items.push({id: d.id, ref: d.ref, l, itemId, hot: isHot(l), seller, sum});
    }
    for (let i = 0; i < items.length; i += 50) {
      await Promise.all(items.slice(i, i + 50).map(async (x) => { x.last = ms(((await db.doc(`${STATE}/${x.id}`).get()).data() || {}).lastCheckedAt); }));
    }
    const due = items.filter((x) => o.force || (now - x.last) >= (x.hot ? HOT_EVERY_MS : COLD_EVERY_MS) - DUE_SLACK_MS)
        .sort((a, b) => a.last - b.last);
    sum.live = items.length; sum.hot = items.filter((x) => x.hot).length; sum.due = due.length;
    out.live += sum.live; out.hot += sum.hot; out.due += sum.due;
    shops.push({seller, due, live: items.length, hot: sum.hot});
  }
  for (const s of shops) s.reserve = reserveFor(s.hot, s.live - s.hot, now, dailyCap, shops.length);
  const heldFor = new Map(shops.map((s) => [s.seller.key, shops.reduce((a, t) => a + (t === s ? 0 : t.reserve), 0)]));
  const queue = [...inTurn(shops.map((s) => s.due.filter((x) => x.hot))), ...inTurn(shops.map((s) => s.due.filter((x) => !x.hot)))];

  let errorsInARow = 0;
  const gone = [];
  for (const x of queue) {
    if (out.checked >= perRun) { out.stoppedBy = `per-run cap ${perRun}`; break; }
    if (left <= 0) { out.stoppedBy = `daily cap ${dailyCap} reached`; break; }
    if (clock() - startedAt > maxRunMs) { out.stoppedBy = "out of time this run"; break; }
    if (left <= heldFor.get(x.seller.key)) { x.sum.heldBack = (x.sum.heldBack || 0) + 1; continue; } // the rest of today's calls are the other shop's
    const v = await checkItem(x.itemId);
    out.checked++; x.sum.checked++; left--;
    const st = {itemId: x.itemId, seller: x.seller.key, lastCheckedAt: FieldValue.serverTimestamp(), lastState: v.state, lastWhy: String(v.why || "").slice(0, 120), hot: x.hot};
    if (v.state === "error") { out.errors.push({listingId: x.id, itemId: x.itemId, why: v.why}); x.sum.errors++; delete st.lastCheckedAt; st.lastErrorAt = FieldValue.serverTimestamp(); }
    if (v.state === "ok") {
      out.ok++; x.sum.ok++;
      if (v.priceCents) {
        st.ebayPriceCents = v.priceCents;
        const tbCents = Math.round(Number(x.l.ask) * 100); const suggested = v.priceCents - 100;
        // Flag only when eBay is now cheaper than TeeBox. Never flag a TeeBox price already at or under eBay.
        if (Number.isFinite(tbCents) && v.priceCents < tbCents) {
          const pc = {listingId: x.id, itemId: x.itemId, title: String(x.l.title || "").slice(0, 70), ebay: v.priceCents / 100, teebox: tbCents / 100, suggested: suggested / 100};
          out.priceChanges.push(pc); x.sum.priceChanges++; st.priceFlag = {...pc, seller: x.seller.key, at: FieldValue.serverTimestamp(), applied: false};
        } else st.priceFlag = FieldValue.delete();
      }
    }
    // 2026-12-24 (founder): nothing is removed inside the loop. A shop that would lose more than BRAKE_PER_RUN
    // listings in one run is paused instead (a bulk relist under new item numbers looks exactly like this).
    if (v.state === "gone") { gone.push({x, v, st}); errorsInARow = 0; continue; }
    if (write) await db.doc(`${STATE}/${x.id}`).set(st, {merge: true});
    errorsInARow = v.state === "error" ? errorsInARow + 1 : 0;
    if (errorsInARow >= MAX_ERRORS_IN_A_ROW) { out.stoppedBy = `${MAX_ERRORS_IN_A_ROW} eBay errors in a row`; break; }
  }
  const goneBy = new Map();
  for (const g of gone) goneBy.set(g.x.seller.key, (goneBy.get(g.x.seller.key) || 0) + 1);
  for (const [key, n] of goneBy) {
    if (n <= (o.brakePerRun || BRAKE_PER_RUN)) continue;
    const mine = gone.filter((g) => g.x.seller.key === key);
    out.braked.push({seller: key, count: n, sample: mine.slice(0, 10).map((g) => `${g.x.itemId} ${String(g.x.l.title || "").slice(0, 60)} (${g.v.why})`)});
    out.sellers[key].braked = n;
    if (write) {
      if (!paused.includes(key)) paused.push(key);
      await db.doc("opsFlags/baygolfEbaySync").set({pausedSellers: [...paused],
        brake: {[key]: {at: FieldValue.serverTimestamp(), count: n}}}, {merge: true});
      await db.collection(LOG).add({at: FieldValue.serverTimestamp(), action: "brake", seller: key, count: n});
    }
  }
  const brakedKeys = new Set(out.braked.map((b) => b.seller));
  for (const {x, v, st} of gone) {
    if (brakedKeys.has(x.seller.key)) continue; // nothing removed, nothing stamped: all still due when the shop is unpaused
    {
      let did = "removed";
      if (write) {
        did = await db.runTransaction(async (tx) => {
          const cur = (await tx.get(x.ref)).data();
          if (!cur || cur.status === "sold" || cur.status === "removed" || Number(cur.quantitySold || 0) > 0) return "already-sold-or-gone";
          // A buyer is paying right now: never pull it mid-payment; alert instead (checkout re-checks eBay too).
          if (cur.status === "pending" && ms(cur.pendingUntil) > now) return "mid-checkout";
          tx.update(x.ref, {status: "removed", removedReason: "seller_sold_elsewhere", removedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(), ebayGone: {why: String(v.why || ""), via: "sync", at: FieldValue.serverTimestamp()}});
          return "removed";
        });
        if (did === "removed") await require("./listingVault").settle(db, x.id);
      }
      const rec = {seller: x.seller.key, listingId: x.id, itemId: x.itemId, title: String(x.l.title || "").slice(0, 70), why: v.why, result: write ? did : "would remove"};
      if (did === "mid-checkout") out.skippedMidCheckout.push(rec); else { out.removed.push(rec); x.sum.removed++; }
      if (did !== "mid-checkout") st.priceFlag = FieldValue.delete(); // no longer for sale: nothing to flag in the summary
      if (write && did === "removed") {
        const lr = await db.collection(x.seller.ledger).where("listingId", "==", x.id).limit(1).get();
        if (!lr.empty) await lr.docs[0].ref.update({stage: "removed", location: "listings", soldOnEbay: true, review: true, reviewReasons: ["sold or ended on eBay (sync): " + v.why], removedAt: FieldValue.serverTimestamp()});
        await db.collection(LOG).add({at: FieldValue.serverTimestamp(), action: "removed", ...rec});
      }
    }
    if (write) await db.doc(`${STATE}/${x.id}`).set(st, {merge: true});
  }
  if (!out.stoppedBy && shops.some((s) => out.sellers[s.seller.key].heldBack)) out.stoppedBy = `daily cap ${dailyCap}: what is left is kept for the other shop`;
  if (write && out.checked) await countCalls(db, FieldValue, out.checked, "sync", now);
  // "Cap reached" is worth one alert a day, not one an hour.
  if (/^daily cap/.test(out.stoppedBy || "") && !budget.capAlertedAt) {
    out.capReachedFirst = true;
    if (write) await budgetRef(db, now).set({capAlertedAt: FieldValue.serverTimestamp()}, {merge: true});
  }
  if (write) {
    await db.collection(LOG).add({at: FieldValue.serverTimestamp(), action: "run", live: out.live, hot: out.hot, due: out.due, checked: out.checked,
      ok: out.ok, removed: out.removed.length, priceChanges: out.priceChanges.length, errors: out.errors.length, stoppedBy: out.stoppedBy, sellers: out.sellers});
  }
  return out;
}

/**
 * What needs a human NOW. Routine removals are not here: they go in the daily summary only (Jake 12-14).
 * @return {Array<{title: string, details: object}>}
 */
function alertsFor(out) {
  const alerts = [];
  for (const b of (out.braked || [])) {
    alerts.push({title: `eBay sync PAUSED for ${b.seller}: ${b.count} listings ended on eBay in one run, nothing was removed`,
      details: {why: "More than " + BRAKE_PER_RUN + " at once usually means a bulk relist under new item numbers, not real sales.",
        toResume: "Check the shop on eBay, then remove it from opsFlags/baygolfEbaySync.pausedSellers.", sample: b.sample}});
  }
  if (out.skippedMidCheckout.length) {
    alerts.push({title: "eBay sync: item ended on eBay while a buyer is paying for it on TeeBox",
      details: {items: out.skippedMidCheckout.map((r) => `${r.seller}: ${r.itemId} ${r.title} (${r.why})`)}});
  }
  const keyErrors = out.errors.filter((e) => /token|keys missing/i.test(String(e.why)));
  if (keyErrors.length >= 2) { // one rejected token fixes itself on the next item
    alerts.push({title: "eBay sync: eBay is refusing our sign-in (token)", details: {errors: out.errors.length, stoppedBy: out.stoppedBy, sample: keyErrors.slice(0, 3)}});
  } else if (out.errors.length >= ERROR_ALERT) {
    alerts.push({title: `eBay sync: ${out.errors.length} eBay errors this run`, details: {checked: out.checked, stoppedBy: out.stoppedBy, sample: out.errors.slice(0, 5)}});
  }
  if (out.capReachedFirst) alerts.push({title: "eBay sync: daily eBay call cap reached, checks resume at midnight Pacific", details: {budget: out.budget, checked: out.checked, due: out.due, sellers: out.sellers}});
  return alerts;
}

/** Last 24 h per shop for the daily summary (from the log + current price flags). Rows from before 12-14 carry no shop: Bay Golf. */
async function dailySummary(db, now = Date.now(), sellers = EBAY_SELLERS) {
  const since = new Date(now - 864e5);
  const logs = (await db.collection(LOG).where("at", ">=", since).get()).docs.map((d) => d.data());
  const runs = logs.filter((x) => x.action === "run");
  const flags = (await db.collection(STATE).where("priceFlag.applied", "==", false).get()).docs.map((d) => d.data().priceFlag);
  const first = sellers[0].key; const of = (x) => x.seller || first;
  const out = {runs: runs.length};
  for (const s of sellers) {
    const n = (f) => runs.reduce((a, r) => a + Number(r.sellers ? (r.sellers[s.key] || {})[f] || 0 : (s.key === first ? r[f] || 0 : 0)), 0);
    out[s.name] = {checked: n("checked"), errors: n("errors"),
      removed: logs.filter((x) => x.action === "removed" && of(x) === s.key).map((x) => `${x.itemId} ${x.title} (${x.why})`),
      ebayNowCheaperThanTeeBox: flags.filter((p) => of(p) === s.key)
          .map((p) => `${p.itemId} ${p.title}: eBay dropped to $${p.ebay.toFixed(2)}, TeeBox is $${p.teebox.toFixed(2)} (eBay − $1 would be $${p.suggested.toFixed(2)})`)};
  }
  return out;
}

module.exports = {BRAKE_PER_RUN, runSync, alertsFor, dailySummary, isHot, inTurn, reserveFor, countCalls, dayKey,
  HOT_EVERY_MS, COLD_EVERY_MS, DUE_SLACK_MS, PER_RUN, DAILY_CAP};

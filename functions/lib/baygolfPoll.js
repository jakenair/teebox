"use strict";
// Bay Golf seller-events poll (2026-12-10, Jake-approved Phase 1). Every 10 minutes, with Matt's READ-ONLY eBay
// consent, ask eBay which of HIS listings ended since the last run (one or two calls for the whole catalog) and
// pull the matching TeeBox imports. Once a day a full sweep of his active listings catches anything missed.
//
// Safety, in order:
//   1. Mode. opsFlags/baygolfEbayPoll {mode: "dry" (default) | "live", enabled}. Dry = only logs "would remove".
//   2. Wrong-account check. The first sweep must find at least half of our live imports among the connected
//      account's active listings, or the connection is marked mismatch and the poll refuses to run.
//   3. Second opinion. Nothing is removed on the seller feed alone: each candidate is re-checked with the same
//      public eBay check the hourly sync and checkout use; only "gone" there removes. Disagreements wait and alert.
//   4. Cap. More than MAX_REMOVE candidates in one run = stop and alert, remove nothing.
//   5. Removal itself is lib/baygolfSync.removeGone (never mid-payment, never a sold item, no emails).
// The hourly sync and the checkout check keep running unchanged; checkout stays the final net.
const {BAYGOLF_SELLER} = require("./ebaySource");
const S = require("./baygolfSync");

const CTL = "opsFlags/baygolfEbayPoll";
const CONN = `${S.STATE}/_connection`;
const POLL = `${S.STATE}/_poll`;
const PLOG = "baygolfEbayPollLog";
const OVERLAP_MS = 5 * 60e3;
const FIRST_LOOKBACK_MS = 24 * 3600e3;
const MAX_WINDOW_MS = 47 * 3600e3;
const MAX_REMOVE = 40;
const UNCONFIRMED_ALERT_AT = 6; // ~1 hour of disagreement between the seller feed and the public check
const SWEEP_HOUR_CT = 3;

const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : (typeof t === "number" ? t : 0));
const ctDay = (now) => new Date(now).toLocaleDateString("en-CA", {timeZone: "America/Chicago"});
const ctHour = (now) => Number(new Date(now).toLocaleString("en-US", {timeZone: "America/Chicago", hour: "numeric", hour12: false})) % 24;

/**
 * One poll pass. Throws on eBay/API failure (the caller records it with recordFailure).
 * @param {object} deps {db, FieldValue, seller: {endedBetween(fromMs,toMs), allActive()}, checkItem(itemId), now()}
 * @param {object} [o] {sweep: force the full sweep}
 */
async function runPoll(deps, o = {}) {
  const {db, FieldValue, seller, checkItem} = deps;
  const now = (deps.now || Date.now)();
  const out = {at: new Date(now).toISOString(), mode: "dry", window: null, ended: 0, candidates: 0, removed: [], wouldRemove: [],
    unconfirmed: [], midCheckout: [], sweep: null, alerts: [], stoppedBy: null, ebayCalls: 0, browseCalls: 0};
  const ctl = (await db.doc(CTL).get()).data() || {};
  if (ctl.enabled === false) return {...out, stoppedBy: "disabled (opsFlags/baygolfEbayPoll)"};
  out.mode = ctl.mode === "live" ? "live" : "dry";
  const conn = (await db.doc(CONN).get()).data() || {};
  if (!conn.connected) return {...out, stoppedBy: "not connected"};
  if (conn.mismatch) return {...out, stoppedBy: "connected account failed the wrong-account check"};
  const st = (await db.doc(POLL).get()).data() || {};
  const maxRemove = Number(ctl.maxRemove) || MAX_REMOVE;

  const snap = await db.collection("listings").where("sellerId", "==", BAYGOLF_SELLER).where("status", "in", ["active", "pending"]).get();
  const live = new Map();
  for (const d of snap.docs) {
    const l = d.data(); const itemId = String(l.ebaySourceItemId || "");
    if (/^\d{9,15}$/.test(itemId)) live.set(itemId, {id: d.id, ref: d.ref, l, itemId});
  }

  // 1. What ended since the last run (overlapping window; a failed run is simply covered by the next one).
  const last = ms(st.lastTo);
  const from = last ? Math.max(last - OVERLAP_MS, now - MAX_WINDOW_MS) : now - FIRST_LOOKBACK_MS;
  out.window = {from: new Date(from).toISOString(), to: new Date(now).toISOString()};
  const ended = await seller.endedBetween(from, now);
  out.ebayCalls += ended.calls; out.ended = ended.items.length;
  const cand = new Map(); // itemId -> why
  for (const it of ended.items) if (live.has(it.id)) cand.set(it.id, "ended on eBay (seller feed)");
  for (const id of Object.keys(st.unconfirmed || {})) if (live.has(id) && !cand.has(id)) cand.set(id, "ended on eBay (seller feed, re-check)");

  // 2. Daily full sweep (also the wrong-account check on first use).
  const sweepDue = o.sweep || !conn.verified || (st.lastSweepDay !== ctDay(now) && ctHour(now) >= SWEEP_HOUR_CT);
  if (sweepDue) {
    const act = await seller.allActive();
    out.ebayCalls += act.calls;
    const active = new Map(act.items.map((x) => [x.id, x.qty]));
    let overlap = 0;
    for (const id of live.keys()) if (active.has(id)) overlap++;
    out.sweep = {ebayActive: active.size, teeboxLive: live.size, overlap, missing: 0, onEbayNotOnTeeBox: [...active.keys()].filter((id) => !live.has(id)).length};
    if (live.size >= 20 && overlap < live.size * 0.5) {
      // Either the wrong eBay account was connected, or the feed is not returning what we expect. Remove nothing.
      if (!conn.verified) {
        await db.doc(CONN).set({mismatch: true, mismatchAt: FieldValue.serverTimestamp(), mismatchDetail: out.sweep}, {merge: true});
        out.alerts.push({level: "error", title: "Bay Golf eBay connection: the connected account does not look like Matt's store. Poll stopped.", detail: out.sweep});
        out.stoppedBy = "wrong-account check failed";
      } else {
        out.alerts.push({level: "error", title: "Bay Golf eBay sweep looks wrong (too few of our listings found). Nothing removed.", detail: out.sweep});
        out.stoppedBy = "sweep sanity check failed";
      }
      await db.collection(PLOG).add({at: FieldValue.serverTimestamp(), action: "run", mode: out.mode, stoppedBy: out.stoppedBy, sweep: out.sweep});
      return out;
    }
    if (!conn.verified) await db.doc(CONN).set({verified: true, verifiedAt: FieldValue.serverTimestamp(), verifiedDetail: out.sweep}, {merge: true});
    for (const id of live.keys()) {
      if (cand.has(id)) continue;
      if (!active.has(id)) { cand.set(id, "not among the seller's active eBay listings (daily sweep)"); out.sweep.missing++; }
      else if (active.get(id) === 0) { cand.set(id, "quantity 0 on eBay (daily sweep)"); out.sweep.missing++; }
    }
  }

  // 3. Cap.
  out.candidates = cand.size;
  if (cand.size > maxRemove) {
    out.stoppedBy = `more than ${maxRemove} listings to remove in one run (${cand.size}); nothing removed`;
    if (!st.capAlerted) out.alerts.push({level: "error", title: "Bay Golf eBay poll stopped: " + out.stoppedBy, detail: {sample: [...cand.keys()].slice(0, 10)}});
    await db.doc(POLL).set({capAlerted: true, lastRunAt: FieldValue.serverTimestamp()}, {merge: true});
    await db.collection(PLOG).add({at: FieldValue.serverTimestamp(), action: "run", mode: out.mode, stoppedBy: out.stoppedBy, candidates: cand.size});
    return out;
  }

  // 4. Second opinion, then remove (live) or log (dry).
  const unconfirmed = {};
  for (const [itemId, why] of cand) {
    const x = live.get(itemId);
    const rec = {listingId: x.id, itemId, title: String(x.l.title || "").slice(0, 70), why};
    const v = await checkItem(itemId);
    out.browseCalls++;
    if (v.state !== "gone") {
      const n = Number((st.unconfirmed || {})[itemId] || 0) + (v.state === "ok" ? 1 : 0);
      unconfirmed[itemId] = n;
      out.unconfirmed.push({...rec, publicCheck: v.state, times: n});
      if (n === UNCONFIRMED_ALERT_AT) out.alerts.push({level: "warn", title: "Bay Golf: eBay's seller feed says ended, the public check still says for sale", detail: rec});
      continue;
    }
    if (out.mode === "live") {
      const did = await S.removeGone(db, FieldValue, x, why + "; public check: " + v.why, "poll", now);
      if (did === "mid-checkout") out.midCheckout.push(rec); else out.removed.push({...rec, result: did});
    } else {
      out.wouldRemove.push(rec);
      const ref = db.doc(`${PLOG}/would_${itemId}`);
      if (!(await ref.get()).exists) await ref.set({at: FieldValue.serverTimestamp(), action: "would-remove", ...rec, publicCheck: v.why});
    }
  }
  if (out.browseCalls) await S.countCalls(db, FieldValue, out.browseCalls, "poll", now);

  const patch = {lastTo: now, lastOkAt: FieldValue.serverTimestamp(), lastRunAt: FieldValue.serverTimestamp(), failures: 0, alerted: false, capAlerted: false,
    lastError: FieldValue.delete(), unconfirmed, mode: out.mode};
  if (out.sweep) { patch.lastSweepDay = ctDay(now); patch.lastSweep = {...out.sweep, at: new Date(now).toISOString()}; }
  // update(), not set-merge: `unconfirmed` must be REPLACED (a merge would keep ids that have since cleared).
  await db.doc(POLL).set({mode: out.mode}, {merge: true});
  await db.doc(POLL).update(patch);
  await db.collection(PLOG).add({at: FieldValue.serverTimestamp(), action: "run", mode: out.mode, ended: out.ended, candidates: out.candidates,
    removed: out.removed.length, wouldRemove: out.wouldRemove.length, unconfirmed: out.unconfirmed.length, sweep: out.sweep, ebayCalls: out.ebayCalls, browseCalls: out.browseCalls});
  return out;
}

/**
 * Record a failed poll. Alerts: at once when the token stops working; otherwise on the 2nd failure in a row.
 * @return {Promise<{level: string, title: string, detail: object}|null>} the alert to send, if any
 */
async function recordFailure(db, FieldValue, err) {
  const st = (await db.doc(POLL).get()).data() || {};
  const failures = Number(st.failures || 0) + 1;
  const why = String((err && err.message) || err).slice(0, 200);
  const auth = !!(err && err.auth);
  const alertNow = !st.alerted && (auth || failures >= 2);
  await db.doc(POLL).set({failures, lastError: why, lastErrorAt: FieldValue.serverTimestamp(), lastRunAt: FieldValue.serverTimestamp(), alerted: st.alerted || alertNow}, {merge: true});
  if (auth) await db.doc(CONN).set({tokenOk: false, tokenFailedAt: FieldValue.serverTimestamp()}, {merge: true});
  await db.collection(PLOG).add({at: FieldValue.serverTimestamp(), action: "failed", why, auth, failures});
  if (!alertNow) return null;
  return auth ?
    {level: "error", title: "Bay Golf eBay connection: Matt's eBay authorization stopped working. He needs to reconnect.", detail: {why, note: "Hourly sync and checkout check still protect buyers."}} :
    {level: "error", title: `Bay Golf eBay poll failed ${failures} times in a row`, detail: {why, note: "Hourly sync and checkout check still protect buyers."}};
}

/** Last 24 h of the poll, for the 8 AM summary. */
async function pollSummary(db, now = Date.now()) {
  const conn = (await db.doc(CONN).get()).data() || {};
  if (!conn.connected) return {connected: false};
  const st = (await db.doc(POLL).get()).data() || {};
  const logs = (await db.collection(PLOG).where("at", ">=", new Date(now - 864e5)).get()).docs.map((d) => d.data());
  const runs = logs.filter((x) => x.action === "run");
  const sum = (k) => runs.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  return {connected: true, verified: !!conn.verified, tokenOk: conn.tokenOk !== false, mode: st.mode || "dry", polls: runs.length, failed: logs.filter((x) => x.action === "failed").length,
    removedByPoll: sum("removed"), wouldRemove: logs.filter((x) => x.action === "would-remove").map((x) => `${x.itemId} ${x.title}`),
    stillDisagreeing: Object.keys(st.unconfirmed || {}).length, lastSweep: st.lastSweep || null, ebayCalls: sum("ebayCalls")};
}

module.exports = {runPoll, recordFailure, pollSummary, CTL, CONN, POLL, PLOG, MAX_REMOVE, UNCONFIRMED_ALERT_AT};

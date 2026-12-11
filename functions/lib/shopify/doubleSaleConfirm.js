"use strict";
// Double sale, the Shopify side of the follow-up (founder, 2026-12-11).
//
//   confirm  a few minutes after soldSync recorded the incident, read the
//            seller's Shopify stock again. Still below zero: the unit really
//            sold twice ("confirmed"). Zero or more: the seller fixed it
//            ("cleared"). Shopify can't be read: "unreadable" (a person decides).
//   undo     after the TeeBox buyer was paid back (decided and done outside
//            the Shopify files), put back the units TeeBox took off Shopify for
//            that order, never past zero.
//
// This file reads and writes shopifyDoubleSales and shopifyItems, and reads and
// (for undo) raises Shopify stock. It never touches a TeeBox order, a payment
// or a listing; it only passes the incident on by setting confirmState.

const config = require("./config");
const shopApi = require("./shopApi");
const {connectionUsable} = require("./importer");

const CONFIRM_DELAY_MS = 150 * 1000; // 2.5 minutes after detection
const WORK_LEASE_MS = 90 * 1000;
const MAX_ATTEMPTS = 6;
const SWEEP_MAX = 20;

/** What to do next for this incident. Pure. */
function nextStep(rec, nowMs) {
  if (!rec) return "none";
  if (!rec.confirmState) return nowMs >= (Number(rec.detectedAtMs) || 0) + CONFIRM_DELAY_MS ? "confirm" : "wait";
  if (rec.confirmState === "confirmed" && rec.refundState === "refunded" && rec.undoState === "pending") return "undo";
  return "none";
}

/** Result of the second look. Pure. `units` is what TeeBox took off for this incident. */
function confirmResult(s, units) {
  if (!s || !s.exists || s.available == null) return {confirmState: "unreadable", confirmWhy: "shopify_item_missing"};
  if (s.available < 0) return {confirmState: "confirmed", confirmShortfall: Math.min(Math.max(1, units), -s.available), confirmAvailable: s.available};
  return {confirmState: "cleared", confirmAvailable: s.available};
}

/** Units to put back: what was paid back, but never past zero. Pure. */
function undoUnits(available, refundUnits) {
  return Math.max(0, Math.min(Math.trunc(Number(refundUnits) || 0), -Math.trunc(Number(available) || 0), shopApi.MAX_RESTORE_UNITS));
}

async function takeLease(deps, ref, holder, step) {
  return deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) return null;
    const r = s.data();
    if (nextStep(r, deps.now()) !== step) return null;
    if (r.workLease && r.workLease.holder !== holder && Number(r.workLease.until) > deps.now()) return null;
    tx.update(ref, {workLease: {holder, until: deps.now() + WORK_LEASE_MS}});
    return r;
  });
}

async function readState(deps, rec) {
  const shop = rec.shopDomain;
  const [cfg, conn, app] = await Promise.all([deps.db.doc("config/shopifySync").get(),
    deps.db.doc(`shopifyConnections/${shop}`).get(), deps.db.doc(`shopifyApps/${shop}`).get()]);
  const ctx = {cfg: cfg.exists ? cfg.data() : undefined, connection: conn.exists ? conn.data() : null, app: app.exists ? app.data() : null};
  if (!connectionUsable(ctx, deps.flags) || ctx.connection.uid !== rec.sellerId) throw Object.assign(new Error("unavailable"), {code: "sync_unavailable"});
  const loc = ctx.connection.locationGid;
  return {loc, s: await shopApi.itemState(deps, {shop, locationGid: loc, inventoryItemGid: rec.inventoryItemGid})};
}

/** @return {Promise<string>} "wait" | "skipped" | "confirmed" | "cleared" | "unreadable" | "retry" */
async function confirm(deps, incidentId) {
  const ref = deps.db.doc(`shopifyDoubleSales/${incidentId}`);
  const rec = await takeLease(deps, ref, deps.holder || "confirm", "confirm");
  if (!rec) return "skipped";
  let out;
  try {
    const {s} = await readState(deps, rec);
    out = confirmResult(s, Number(rec.teeboxUnsyncedUnits) || 1);
  } catch (e) {
    const attempts = (Number(rec.confirmAttempts) || 0) + 1;
    const why = String((e && e.code) || "shopify_error").slice(0, 60);
    if (attempts < MAX_ATTEMPTS) { await ref.update({workLease: null, confirmAttempts: attempts, confirmLastError: why}); return "retry"; }
    out = {confirmState: "unreadable", confirmWhy: why, confirmAttempts: attempts};
  }
  await ref.update({...out, confirmAtMs: deps.now(), workLease: null});
  await deps.db.collection("shopifySyncLog").add({shopDomain: rec.shopDomain, itemId: rec.itemId || null, listingId: rec.listingId,
    direction: "double_sale_confirm", outcome: out.confirmState, atMs: deps.now(),
    expireAt: deps.at(deps.now() + config.SYNC_LOG_TTL_DAYS * 86400000)}).catch(() => {});
  return out.confirmState;
}

/** @return {Promise<string>} "skipped" | "done" | "not_needed" | "failed" | "retry" */
async function undo(deps, incidentId) {
  const ref = deps.db.doc(`shopifyDoubleSales/${incidentId}`);
  const rec = await takeLease(deps, ref, deps.holder || "undo", "undo");
  if (!rec) return "skipped";
  const fail = async (why) => {
    const attempts = (Number(rec.undoAttempts) || 0) + 1;
    const final = attempts >= MAX_ATTEMPTS;
    await ref.update({workLease: null, undoAttempts: attempts, undoLastError: why, ...(final ? {undoState: "failed", undoAtMs: deps.now()} : {})});
    return final ? "failed" : "retry";
  };
  try {
    for (let n = 0; n < 3; n++) {
      const {loc, s} = await readState(deps, rec);
      if (!s.exists || s.available == null) return fail("shopify_item_missing");
      const units = undoUnits(s.available, rec.refundUnits);
      if (units <= 0) { await ref.update({workLease: null, undoState: "not_needed", undoUnits: 0, undoAtMs: deps.now()}); return "not_needed"; }
      const r = await shopApi.restoreStock(deps, {shop: rec.shopDomain, inventoryItemGid: rec.inventoryItemGid, locationGid: loc, units,
        changeFrom: s.available, listingId: rec.listingId, incidentId});
      if (r.ok) {
        await ref.update({workLease: null, undoState: "done", undoUnits: units, undoAtMs: deps.now()});
        if (rec.itemId) await deps.db.doc(`shopifyItems/${rec.itemId}`).update({lastAvailable: s.available + units, updatedAt: deps.serverNow()}).catch(() => {});
        await deps.db.collection("shopifySyncLog").add({shopDomain: rec.shopDomain, itemId: rec.itemId || null, listingId: rec.listingId,
          direction: "teebox_to_shopify", outcome: "double_sale_units_put_back", units, atMs: deps.now(),
          expireAt: deps.at(deps.now() + config.SYNC_LOG_TTL_DAYS * 86400000)}).catch(() => {});
        return "done";
      }
      if (!r.stale) return fail(String(r.code || "adjust_refused").slice(0, 60));
    }
    return fail("adjust_stale");
  } catch (e) {
    return fail(String((e && e.code) || "shopify_error").slice(0, 60));
  }
}

/** Do whatever this incident needs next on the Shopify side. Safe to repeat. */
async function advance(deps, incidentId) {
  const s = await deps.db.doc(`shopifyDoubleSales/${incidentId}`).get();
  const step = nextStep(s.exists ? s.data() : null, deps.now());
  if (step === "confirm") return confirm(deps, incidentId);
  if (step === "undo") return undo(deps, incidentId);
  return step;
}

/**
 * Reconcile sweep: every incident still open. Runs the next Shopify-side step
 * and, when a confirmed incident has sat for 10 minutes with no decision,
 * nudges the record (a write) so the decision function runs again.
 */
async function sweepOpen(deps, {max = SWEEP_MAX, nudgeAfterMs = 10 * 60 * 1000, maxNudges = 6} = {}) {
  const q = await deps.db.collection("shopifyDoubleSales").where("open", "==", true).get();
  const out = [];
  for (const d of q.docs.slice(0, max)) {
    const r = d.data();
    let step = await advance(deps, d.id).catch(() => "error");
    const waiting = r.confirmState === "confirmed" && (!r.refundState || r.refundState === "refund_pending");
    if (step === "none" && waiting && deps.now() - (Number(r.confirmAtMs) || 0) > nudgeAfterMs && (Number(r.nudges) || 0) < maxNudges) {
      await d.ref.update({nudges: (Number(r.nudges) || 0) + 1, nudgedAtMs: deps.now()});
      step = "nudged";
    }
    out.push({id: d.id, step});
  }
  return out;
}

module.exports = {nextStep, confirmResult, undoUnits, confirm, undo, advance, sweepOpen, CONFIRM_DELAY_MS, MAX_ATTEMPTS};

"use strict";
const vault = require("./listingVault");
// Double sale: the automatic refund (founder decision, 2026-12-11).
//
// A Shopify-synced item sold on TeeBox after it had already sold on the
// seller's Shopify store. Shopify sync records the incident and, a few minutes
// later, re-reads the seller's Shopify stock (lib/shopify/doubleSaleConfirm.js).
// Only when that second read still shows the unit oversold ("confirmed") does
// this file act: it refunds the TeeBox buyer in full, takes the listing off
// sale ("sold_on_shopify", never offered for relist), and hands back to Shopify
// sync to put the unit back on the seller's Shopify stock and tell the seller.
//
// This is the ONLY place the double-sale path touches money, and it lives
// outside lib/shopify/ on purpose (test/unit/shopifyNoMoney.test.js).
//
// Automatic only when ALL of these hold, otherwise "manual_required" + alert:
//   - exactly one paid, unrefunded, undisputed, live-mode order explains the
//     incident: the newest for the listing, its quantity equal to both the units
//     TeeBox pushed and the units Shopify is short
//   - nothing shipped: awaiting shipment, no label, no tracking
//   - the order total is at most ORDER_CAP_CENTS ($500)
//   - at most DAILY_CAP (3) automatic refunds for the shop that UTC day
//   - config/shopifySync.autoRefundOff is not true (the off switch)
// The refund uses the same request and idempotency key as the seller's own
// refund button (refund_{orderId}), so the two can never both pay out.

const ORDER_CAP_CENTS = 50000;
const DAILY_CAP = 3;
const LEASE_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const REMOVED_REASON = "sold_on_shopify";
const TERMINAL = ["refunded", "refund_failed", "manual_required"];
const SALE_FIELDS = ["soldAt", "soldTo", "orderId"];

const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : (Number(t) || 0));
const cents = (o) => Number(o.amountCents || Math.round(Number(o.amount || 0) * 100)) || 0;
const dayKey = (nowMs) => new Date(nowMs).toISOString().slice(0, 10);

/**
 * Which order, if any, may be refunded automatically. Pure.
 * @param {object} rec the incident @param {object[]} orders [{id, ...order}] for the listing
 * @return {{order: object}|{manual: string}}
 */
function pickOrder(rec, orders) {
  const open = (orders || []).filter((o) => o.status === "paid" && !o.refunded && !o.refundId && !o.partiallyRefunded &&
      (!o.sellerId || o.sellerId === rec.sellerId)).sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  const o = open[0];
  if (!o) return {manual: "no_paid_order"};
  if (o.livemode !== true) return {manual: "not_live_order"};
  if (o.disputed || o.disputeId) return {manual: "disputed"};
  if (o.fulfillmentStatus !== "awaiting_seller_shipment" || o.shippedAt || o.labelUrl || o.trackingNumber || o.shippoTransactionId) {
    return {manual: "already_shipping"};
  }
  const qty = Math.max(1, Number(o.quantity || 1));
  if (qty !== Number(rec.confirmShortfall) || qty !== Number(rec.teeboxUnsyncedUnits)) return {manual: "quantity_mismatch"};
  const amount = cents(o);
  if (!(amount > 0)) return {manual: "bad_amount"};
  if (amount > ORDER_CAP_CENTS) return {manual: "over_order_cap"};
  return {order: o};
}

/**
 * What the refund does to the listing. Pure. The unit never goes back on sale
 * from TeeBox: Shopify is where this seller's stock lives.
 * @return {{set: object, del: string[]}}
 */
function listingAfter(l, qty, orderId) {
  const status = l.status || "active";
  if (status === "pending") return {set: {}, del: []}; // another buyer is paying: leave it; Shopify sync ends it after
  const set = {quantitySold: Math.max(0, (Number(l.quantitySold) || 0) - qty)};
  // The listing doesn't name its order (it is public); soldAt says it sold out.
  const del = status === "sold" || (status !== "active" && l.soldAt) ? SALE_FIELDS : [];
  if (status === "sold" || status === "active") Object.assign(set, {status: "removed", removedReason: REMOVED_REASON, removedVia: "shopify"});
  return {set, del};
}

async function setManual(deps, ref, why, extra) {
  const did = await deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists || TERMINAL.includes(s.data().refundState)) return false;
    tx.update(ref, {refundState: "manual_required", manualReason: why, refundDecidedAtMs: deps.now(), refundLeaseUntil: null, ...(extra || {})});
    return true;
  });
  if (did) {
    await deps.opsAlert("critical", "Shopify double sale: NOT refunded automatically, needs your decision", {
      incidentId: ref.id, why, ...(extra && extra.cancelledOrderId ? {orderId: extra.cancelledOrderId} : {})});
  }
  return "manual_required";
}

/**
 * Act on one confirmed incident. Safe to repeat (lease, order-keyed refund,
 * mirror guarded by the refund id).
 * deps: db, now, FieldValue, stripe() -> client, opsAlert(sev, title, details), log
 * @return {Promise<string>} "skipped" | "manual_required" | "refunded" | "refund_failed" | "retry"
 */
async function processConfirmed(deps, incidentId) {
  const {db} = deps;
  const FV = deps.FieldValue;
  const ref = db.doc(`shopifyDoubleSales/${incidentId}`);
  const pre = await ref.get();
  if (!pre.exists) return "skipped";
  const rec = pre.data();
  if (rec.confirmState !== "confirmed" || TERMINAL.includes(rec.refundState)) return "skipped";
  if (rec.refundState === "refund_pending" && Number(rec.refundLeaseUntil) > deps.now()) return "skipped";

  const cfg = await db.doc("config/shopifySync").get();
  if (!cfg.exists || cfg.data().autoRefundOff === true) return setManual(deps, ref, cfg.exists ? "auto_refund_off" : "config_missing");

  let order;
  if (rec.cancelledOrderId) { // a retry: stay on the order already chosen
    const os = await db.doc(`orders/${rec.cancelledOrderId}`).get();
    if (!os.exists) return setManual(deps, ref, "order_missing");
    order = {id: os.id, ...os.data()};
  } else {
    const q = await db.collection("orders").where("listingId", "==", rec.listingId).get();
    const pick = pickOrder(rec, q.docs.map((d) => ({id: d.id, ...d.data()})));
    if (pick.manual) return setManual(deps, ref, pick.manual);
    order = pick.order;
  }
  const orderId = order.id;
  const orderRef = db.doc(`orders/${orderId}`);
  const amountCents = cents(order);
  const qty = Math.max(1, Number(order.quantity || 1));

  // Lease + the shop's daily allowance, in one transaction.
  const capRef = db.doc(`shopifyDoubleSaleCaps/${rec.shopDomain}_${dayKey(deps.now())}`);
  const lease = await db.runTransaction(async (tx) => {
    const [s, c] = [await tx.get(ref), await tx.get(capRef)];
    const r = s.exists ? s.data() : null;
    if (!r || r.confirmState !== "confirmed" || TERMINAL.includes(r.refundState)) return "skipped";
    if (r.refundState === "refund_pending" && Number(r.refundLeaseUntil) > deps.now()) return "skipped";
    const attempts = (Number(r.refundAttempts) || 0) + 1;
    if (attempts > MAX_ATTEMPTS) return "too_many";
    if (!r.capDay) {
      const used = Number(c.exists && c.data().count) || 0;
      if (used >= DAILY_CAP) return "over_daily_cap";
      tx.set(capRef, {shopDomain: r.shopDomain, day: dayKey(deps.now()), count: used + 1, updatedAtMs: deps.now()}, {merge: true});
    }
    tx.update(ref, {refundState: "refund_pending", cancelledOrderId: orderId, refundAmountCents: amountCents, refundUnits: qty,
      refundAttempts: attempts, refundLeaseUntil: deps.now() + LEASE_MS, capDay: r.capDay || dayKey(deps.now())});
    return "go";
  });
  if (lease === "skipped") return "skipped";
  if (lease === "over_daily_cap") return setManual(deps, ref, "over_daily_cap", {cancelledOrderId: orderId});
  const failed = async (why) => {
    await ref.update({refundState: "refund_failed", refundError: String(why).slice(0, 200), refundDecidedAtMs: deps.now(), refundLeaseUntil: null});
    await deps.opsAlert("critical", "Shopify double sale: the automatic refund FAILED, refund the order by hand", {incidentId, orderId, why: String(why).slice(0, 200)});
    return "refund_failed";
  };
  if (lease === "too_many") return failed("too many attempts");

  // Re-check the order right before paying it back (the seller may have refunded or shipped it meanwhile).
  const fresh = await orderRef.get();
  const f = fresh.exists ? fresh.data() : null;
  if (!f) return setManual(deps, ref, "order_missing", {cancelledOrderId: orderId});
  let refundId = null;
  if (f.refunded) {
    refundId = f.refundId || null; // already paid back (the seller's own button): nothing more to pay
  } else {
    const again = pickOrder({...rec, sellerId: rec.sellerId}, [{id: orderId, ...f}]);
    if (again.manual) return setManual(deps, ref, again.manual, {cancelledOrderId: orderId});
    try {
      const refund = await deps.stripe().refunds.create({payment_intent: orderId, reason: "requested_by_customer",
        refund_application_fee: true, reverse_transfer: true}, {idempotencyKey: `refund_${orderId}`});
      refundId = refund.id;
    } catch (e) {
      if (e && e.code === "idempotency_key_in_use") { // the seller's button is mid-flight: look again shortly
        await ref.update({refundLeaseUntil: deps.now() + 30000});
        return "retry";
      }
      if (!(e && e.code === "charge_already_refunded")) return failed((e && e.message) || "refund failed");
    }

    // Mirror: order refunded, listing off sale. Guarded so a re-run changes nothing.
    let mirrored = false; let lastErr = null;
    for (let n = 1; n <= 3 && !mirrored; n++) {
      try {
        await vault.withOpen(db, order.listingId, () => db.runTransaction(async (tx) => {
          const os = await tx.get(orderRef);
          if (!os.exists) throw new Error("order vanished");
          const o = os.data();
          if (o.refunded) return;
          const lref = o.listingId ? db.doc(`listings/${o.listingId}`) : null;
          const ls = lref ? await tx.get(lref) : null;
          if (lref && ls.exists) {
            vault.assertOpen(ls.data());
            const a = listingAfter(ls.data(), qty, orderId);
            const u = {...a.set};
            for (const k of a.del) u[k] = FV.delete();
            if (u.status === "removed") u.removedAt = FV.serverTimestamp();
            if (Object.keys(u).length) tx.update(lref, {...u, updatedAt: FV.serverTimestamp()});
          }
          tx.update(orderRef, {refundId: refundId || null, refundedAt: FV.serverTimestamp(), refundedAmountCents: amountCents,
            refunded: true, status: "refunded", fulfillmentStatus: "refunded", relistOffer: "na",
            refundedBy: "system_double_sale", doubleSaleIncidentId: incidentId});
        }));
        mirrored = true;
      } catch (e) { lastErr = e; if (n < 3) await new Promise((r) => setTimeout(r, 200 * n)); }
    }
    if (!mirrored) {
      await orderRef.set({refundReconcileNeeded: true, refundReconcileRefundId: refundId || null, refundReconcileAt: FV.serverTimestamp()},
          {merge: true}).catch(() => {});
      await ref.update({refundState: "refund_failed", refundId: refundId || null, refundError: "refunded at the processor, order not updated",
        refundDecidedAtMs: deps.now(), refundLeaseUntil: null});
      await deps.opsAlert("critical", "Shopify double sale: buyer refunded but the order record FAILED to update, needs reconcile",
          {incidentId, orderId, refundId: refundId || null, error: String((lastErr && lastErr.message) || lastErr).slice(0, 200)});
      return "refund_failed";
    }

    // The buyer's email: the refunds/{id} record is what sends it (emailTriggers.onRefundEmail). Once only.
    if (refundId) {
      try {
        await db.doc(`refunds/${refundId}`).create({orderId, buyerId: order.buyerId || null, sellerId: order.sellerId || null,
          listingId: order.listingId || null, amount: amountCents / 100, amountCents, currency: "usd",
          reason: "an order we had to cancel: the item sold in the seller's own store just before your purchase",
          stripeRefundId: refundId, refundedBy: "system_double_sale", actor: "system", issuedByAdmin: false, fullRefund: true,
          doubleSaleIncidentId: incidentId, createdAt: FV.serverTimestamp()});
      } catch (e) {
        const dup = e && (e.code === 6 || e.code === "already-exists" || /already exists/i.test(String(e.message)));
        if (!dup && deps.log) deps.log.error("double sale: refund record write failed", {incidentId, orderId});
      }
    }
  }

  await ref.update({refundState: "refunded", refundId: refundId || null, refundDecidedAtMs: deps.now(), refundLeaseUntil: null,
    undoState: "pending", refundedBySeller: f.refunded === true});
  await deps.opsAlert("warn", "Shopify double sale: TeeBox order refunded automatically", {incidentId, orderId,
    amount: `$${(amountCents / 100).toFixed(2)}`, shopDomain: rec.shopDomain, listingId: rec.listingId});
  return "refunded";
}

module.exports = {processConfirmed, pickOrder, listingAfter, ORDER_CAP_CENTS, DAILY_CAP, REMOVED_REASON, TERMINAL, MAX_ATTEMPTS};

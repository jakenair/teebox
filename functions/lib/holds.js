"use strict";
// ONE checkout-hold rule for Buy now and the cart (founder, 2026-11-17).
//
// A listing is held for a buyer's checkout for HOLD_MS. When a hold expires
// it is released ONLY after the buyer's PaymentIntent is cancelled in Stripe,
// so a stale checkout tab can never pay for an item that has moved on to
// someone else (the double-sale bug: the old PI stayed payable forever).
//
//   cancel succeeds            -> release; the late payer's confirm fails
//                                 (Stripe: payment_intent_unexpected_state)
//   PI already succeeded /     -> do NOT release; that buyer won the race and
//   processing / unknown          the webhook completes their sale
//
// If a payment still succeeds for an item that is no longer theirs (belt and
// braces: multi-unit lazy resets, a Stripe/Firestore race we didn't foresee),
// saleConflict() says so and refundConflict() refunds it in full, records
// checkoutConflicts/{pi} (never an order: no seller email, no ad Purchase),
// and tells the buyer. Never a double sale.

const HOLD_MS = 10 * 60 * 1000;

/**
 * Cancel a hold's PaymentIntent. Treat "already cancelled" as success.
 * @return {Promise<{cancelled: boolean, status?: string}>}
 */
async function cancelHoldPayment(stripe, piId) {
  try {
    await stripe.paymentIntents.cancel(piId, {cancellation_reason: "abandoned"});
    return {cancelled: true};
  } catch (_e) {
    try {
      const pi = await stripe.paymentIntents.retrieve(piId);
      if (pi && pi.status === "canceled") return {cancelled: true};
      return {cancelled: false, status: (pi && pi.status) || "unknown"};
    } catch (_e2) {
      return {cancelled: false, status: "unknown"};
    }
  }
}

const tsMs = (v) => (v && typeof v.toMillis === "function") ? v.toMillis() : (Number(v) || 0);

/**
 * Release an expired hold on a listing (cancel its PI first).
 * @param {{db: object, stripe: object, FieldValue: object, listingRef: object, now?: number}} p
 * @return {Promise<{released: boolean, reason?: string, piId?: string|null}>}
 */
async function releaseExpiredHold(p) {
  const {db, stripe, FieldValue, listingRef} = p;
  const now = p.now || Date.now();
  const snap = await listingRef.get();
  if (!snap.exists) return {released: false, reason: "missing"};
  const l = snap.data() || {};
  const until = tsMs(l.pendingUntil);
  if (l.status !== "pending" || !until || until >= now) return {released: false, reason: "not-expired"};
  const piId = l.pendingPaymentIntentId || null;
  if (piId) {
    const c = await cancelHoldPayment(stripe, piId);
    if (!c.cancelled) return {released: false, reason: "payment-" + c.status, piId};
  }
  const released = await db.runTransaction(async (tx) => {
    const s = await tx.get(listingRef);
    if (!s.exists) return false;
    const cur = s.data() || {};
    // Someone else changed the hold meanwhile (new reservation, sale): leave it.
    if (cur.status !== "pending" || (cur.pendingPaymentIntentId || null) !== piId ||
        tsMs(cur.pendingUntil) >= now) return false;
    tx.update(listingRef, {
      status: "active",
      pendingBuyer: FieldValue.delete(),
      pendingUntil: FieldValue.delete(),
      pendingPaymentIntentId: FieldValue.delete(),
      pendingCheckoutId: FieldValue.delete(),
      quantityReserved: FieldValue.delete(),
    });
    return true;
  });
  return released ? {released: true, piId} : {released: false, reason: "changed", piId};
}

/**
 * Is a succeeded payment for an item that is no longer this buyer's to buy?
 * Pure. Same-buyer retries (a second PI for the same hold) are not conflicts
 * until the item is actually sold.
 * @return {null|"sold"|"reserved-by-other"|"sold-out"}
 */
function saleConflict(listing, piId, buyerId, qty) {
  if (!listing) return null; // deleted listing: legacy behaviour (order still recorded)
  const st = listing.status || "active";
  if (st === "sold") return "sold";
  if (st === "pending" && listing.pendingPaymentIntentId && listing.pendingPaymentIntentId !== piId &&
      listing.pendingBuyer && listing.pendingBuyer !== buyerId) return "reserved-by-other";
  const total = Math.max(1, Number(listing.quantity || 1));
  const sold = Math.max(0, Number(listing.quantitySold || 0));
  if (sold + Math.max(1, Number(qty || 1)) > total) return "sold-out";
  return null;
}

/**
 * Refund a conflicting payment in full and record it. Idempotent per PI.
 * For a Buy now destination charge the seller's transfer and our fee are
 * reversed with it (nobody keeps money for an item they didn't sell).
 * @return {Promise<{refundId: string|null, already: boolean}>}
 */
async function refundConflict(p) {
  const {db, stripe, FieldValue, pi, listingId, buyerId, reason} = p;
  const ref = db.collection("checkoutConflicts").doc(pi.id);
  const prev = await ref.get();
  if (prev.exists && prev.data().refundId) return {refundId: prev.data().refundId, already: true};
  if (!prev.exists) {
    await ref.set({
      paymentIntentId: pi.id, listingId: listingId || null, buyerId: buyerId || null,
      reason, amountCents: pi.amount, livemode: pi.livemode === true,
      createdAt: FieldValue.serverTimestamp(),
    });
  }
  const params = {payment_intent: pi.id, reason: "requested_by_customer",
    metadata: {teebox: "hold-conflict", conflict: String(reason)}};
  if (pi.transfer_data || (pi.metadata && pi.metadata.stripeAccountId)) {
    params.reverse_transfer = true;
    params.refund_application_fee = true;
  }
  const refund = await stripe.refunds.create(params, {idempotencyKey: "hold_conflict_refund_" + pi.id});
  await ref.set({refundId: refund.id, refundStatus: refund.status, refundedAt: FieldValue.serverTimestamp()}, {merge: true});
  return {refundId: refund.id, already: false};
}

module.exports = {HOLD_MS, cancelHoldPayment, releaseExpiredHold, saleConflict, refundConflict};

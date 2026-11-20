"use strict";
// Multi-seller cart checkout (founder-approved plan, 2026-11-17).
//
// ONE PaymentIntent on the TeeBox platform account (separate charges and
// transfers). After it succeeds, every item is committed or refunded on its
// own, then each seller gets ONE transfer for their items, tied to the charge
// with source_transaction (TeeBox never fronts a seller from its balance, and
// the money becomes available to them on the same schedule as Buy now).
//
// Holds use the same fields and the same 10-minute rule as Buy now
// (lib/holds.js): status 'pending' (last unit) / quantityReserved,
// pendingBuyer, pendingUntil, pendingPaymentIntentId, plus pendingCheckoutId.
// Nothing is reserved while it sits in a cart — only from checkout start.
//
// Everything takes injected {db, stripe, FieldValue} so it runs against a
// fake Firestore in unit tests and Stripe TEST mode in the e2e run.

const holds = require("./holds");
const P = require("./cartPricing");

const tsMs = (v) => (v && typeof v.toMillis === "function") ? v.toMillis() : (Number(v) || 0);
const UNAVAILABLE_COPY = {
  "missing": "This listing was removed.",
  "own": "This is your own listing.",
  "sold": "This item just sold.",
  "reserved": "Someone else is checking out with this item right now.",
  "qty": "Not enough left in stock.",
  "not-active": "This listing isn't available.",
  "seller-setup": "This seller hasn't finished setting up payouts yet.",
  "price": "This listing has an invalid price.",
};

/**
 * Can this buyer check out qty of this listing right now? Pure; shared by
 * reserveCart (inside its transaction) and the read-only cart quote, so the
 * cart page and checkout can never disagree about what is available.
 * @return {{ok: true, unitCents, reservedNow, isLastUnit}|{ok: false, reason: string}}
 */
function checkItem(l, seller, buyerId, qty, now) {
  if (!l) return {ok: false, reason: "missing"};
  if (l.sellerId === buyerId) return {ok: false, reason: "own"};
  const st = l.status || "active";
  const pendingUntil = tsMs(l.pendingUntil);
  const expired = pendingUntil > 0 && pendingUntil < now;
  if (st === "sold") return {ok: false, reason: "sold"};
  if (st === "pending" && !(expired && !l.pendingPaymentIntentId) && l.pendingBuyer !== buyerId) return {ok: false, reason: "reserved"};
  if (st !== "active" && st !== "pending") return {ok: false, reason: "not-active"};
  const s = seller || {};
  if (!s.stripeAccountId || !s.stripeChargesEnabled) return {ok: false, reason: "seller-setup"};
  const unitCents = Math.round(Number(l.ask) * 100);
  if (!Number.isFinite(unitCents) || unitCents <= 0) return {ok: false, reason: "price"};
  const total = Math.max(1, Number(l.quantity || 1));
  const sold = Math.max(0, Number(l.quantitySold || 0));
  // Units held by live checkouts (a buyer's previous cart checkout is
  // released before a new one reserves, so it never counts against them).
  const reservedNow = expired ? 0 : Math.max(0, Number(l.quantityReserved || 0));
  if (qty + reservedNow > total - sold) return {ok: false, reason: total - sold - reservedNow <= 0 ? "sold" : "qty"};
  return {ok: true, unitCents, reservedNow, isLastUnit: qty + reservedNow === total - sold};
}

/**
 * Reserve every available cart item in ONE transaction.
 * @param {{db, FieldValue, Timestamp, buyerId, checkoutId, items: Array<{listingId, qty}>, now?: number}} p
 * @return {Promise<{reserved: Array, unavailable: Array<{listingId, reason, message}>}>}
 */
async function reserveCart(p) {
  const {db, buyerId, checkoutId} = p;
  const now = p.now || Date.now();
  const until = p.Timestamp.fromMillis(now + holds.HOLD_MS);
  const want = new Map();
  for (const it of p.items || []) {
    const id = String(it.listingId || "");
    if (!id || id.length > 128) continue;
    want.set(id, Math.min(99, Math.max(1, parseInt(it.qty, 10) || 1)));
  }
  return db.runTransaction(async (tx) => {
    const ids = [...want.keys()];
    const refs = ids.map((id) => db.collection("listings").doc(id));
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    const sellerIds = [...new Set(snaps.filter((s) => s.exists).map((s) => s.data().sellerId).filter(Boolean))];
    const sellerSnaps = await Promise.all(sellerIds.map((s) => tx.get(db.collection("users").doc(String(s)))));
    const sellers = new Map(sellerSnaps.map((s) => [s.id, s.exists ? s.data() : {}]));
    const reserved = [], unavailable = [], writes = [];
    snaps.forEach((snap, i) => {
      const listingId = ids[i], qty = want.get(listingId);
      const l = snap.exists ? snap.data() : null;
      const c = checkItem(l, l ? sellers.get(String(l.sellerId)) : null, buyerId, qty, now);
      if (!c.ok) return unavailable.push({listingId, reason: c.reason, message: UNAVAILABLE_COPY[c.reason]});
      const {unitCents, reservedNow, isLastUnit} = c;
      const seller = sellers.get(String(l.sellerId)) || {};
      writes.push([refs[i], {
        ...(isLastUnit ? {status: "pending"} : {}),
        pendingBuyer: buyerId, pendingUntil: until, quantityReserved: reservedNow + qty,
        pendingCheckoutId: checkoutId,
      }]);
      reserved.push({listingId, qty, sellerId: l.sellerId, stripeAccountId: seller.stripeAccountId,
        tier: seller.tier === "pro" ? "pro" : "free",
        cat: String(l.cat || "").toLowerCase(), unitCents, title: l.title || "Listing", isLastUnit});
    });
    writes.forEach(([r, u]) => tx.update(r, u));
    return {reserved, unavailable};
  });
}

/**
 * Release a checkout's holds (abandon / expiry / failed start). Cancels the
 * PaymentIntent FIRST; if Stripe says it already succeeded or is processing,
 * nothing is released (the payment completes via finalizeCart).
 * @return {Promise<{released: number, reason?: string}>}
 */
async function releaseCart(p) {
  const {db, stripe, FieldValue, checkoutId} = p;
  const ref = db.collection("checkouts").doc(checkoutId);
  const snap = await ref.get();
  if (!snap.exists) return {released: 0, reason: "missing"};
  const co = snap.data();
  if (co.status === "paid" || co.status === "released") return {released: 0, reason: co.status};
  if (co.paymentIntentId) {
    const c = await holds.cancelHoldPayment(stripe, co.paymentIntentId);
    if (!c.cancelled) return {released: 0, reason: "payment-" + c.status};
  }
  const ids = (co.items || []).map((i) => i.listingId);
  let released = 0;
  await db.runTransaction(async (tx) => {
    const refs = ids.map((id) => db.collection("listings").doc(id));
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    snaps.forEach((s, i) => {
      if (!s.exists) return;
      const l = s.data();
      if (l.pendingCheckoutId !== checkoutId) return; // someone else's hold now
      // Same buyer took this item into a Buy now checkout since: leave it.
      if (l.pendingPaymentIntentId && co.paymentIntentId && l.pendingPaymentIntentId !== co.paymentIntentId) return;
      const item = co.items[i];
      const nextReserved = Math.max(0, Number(l.quantityReserved || 0) - Number(item.qty || 1));
      tx.update(refs[i], {
        ...(l.status === "pending" ? {status: "active"} : {}),
        pendingBuyer: FieldValue.delete(), pendingUntil: FieldValue.delete(),
        pendingPaymentIntentId: FieldValue.delete(), pendingCheckoutId: FieldValue.delete(),
        quantityReserved: nextReserved,
      });
      released++;
    });
    tx.update(ref, {status: "released", releasedAt: FieldValue.serverTimestamp()});
  });
  return {released};
}

/**
 * Payment succeeded: commit each item or refund it, one order per seller,
 * one source_transaction transfer per seller. Idempotent per PaymentIntent.
 * @param {{db, stripe, FieldValue, pi: object, now?: number}} p
 * @return {Promise<{already?: boolean, ok: string[], failed: Array, orders: string[], transfers: Object, refundCents: number}>}
 */
async function finalizeCart(p) {
  const {db, stripe, FieldValue, pi} = p;
  const checkoutId = pi.metadata && pi.metadata.checkoutId;
  if (!checkoutId) throw new Error("not a cart PaymentIntent");
  const coRef = db.collection("checkouts").doc(checkoutId);
  let result = null;
  await db.runTransaction(async (tx) => {
    const coSnap = await tx.get(coRef);
    if (!coSnap.exists) throw new Error("checkout " + checkoutId + " missing");
    const co = coSnap.data();
    if (co.status === "paid") { result = {already: true, ...(co.result || {})}; return; }
    const refs = co.items.map((i) => db.collection("listings").doc(i.listingId));
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    const ok = [], failed = [];
    snaps.forEach((s, i) => {
      const item = co.items[i];
      const l = s.exists ? s.data() : null;
      let why = null;
      if (!l) why = "missing";
      else if (l.pendingCheckoutId !== checkoutId) why = holds.saleConflict(l, pi.id, co.buyerId, item.qty) || "hold-lost";
      else why = holds.saleConflict(l, pi.id, co.buyerId, item.qty);
      if (why) { failed.push({listingId: item.listingId, reason: why}); return; }
      ok.push(item.listingId);
      const total = Math.max(1, Number(l.quantity || 1));
      const newSold = Math.max(0, Number(l.quantitySold || 0)) + item.qty;
      const nextReserved = Math.max(0, Number(l.quantityReserved || 0) - item.qty);
      tx.update(refs[i], {
        ...(newSold >= total ? {status: "sold", soldAt: FieldValue.serverTimestamp(), soldTo: co.buyerId, orderId: pi.id + "__" + item.sellerId} : {status: "active"}),
        quantitySold: newSold, quantityReserved: nextReserved,
        pendingBuyer: FieldValue.delete(), pendingUntil: FieldValue.delete(),
        pendingPaymentIntentId: FieldValue.delete(), pendingCheckoutId: FieldValue.delete(),
      });
    });
    const fr = P.failureRefund(co.groups, failed.map((f) => f.listingId));
    const orders = [];
    // Step 2: ONE Meta/TikTok Purchase per cart, not one per seller. The
    // first seller order carries the whole cart (items still sold, their
    // value and ids); the others are marked secondary and skipped by
    // metaCapi.purchaseSkipReason. Match keys ride on every order.
    const capiFields = require("./capiCarry").orderCapiFields(pi.metadata);
    const soldLines = co.groups.flatMap((g) => g.items.filter((i) => ok.includes(i.listingId)));
    const cartMeta = {cartItemCents: soldLines.reduce((s, i) => s + i.lineCents, 0),
      cartItemCount: soldLines.reduce((s, i) => s + i.qty, 0), cartListingIds: soldLines.map((i) => i.listingId)};
    for (const g of co.groups) {
      const keep = g.items.filter((i) => ok.includes(i.listingId));
      if (!keep.length) continue;
      const lost = fr.perSeller[g.sellerId] || {itemCents: 0, feeCents: 0, shippingCents: 0};
      const itemCents = keep.reduce((s, i) => s + i.lineCents, 0);
      const feeCents = keep.reduce((s, i) => s + i.feeCents, 0);
      const shippingCents = (g.shippingCents || 0) - lost.shippingCents;
      const orderId = pi.id + "__" + g.sellerId;
      orders.push(orderId);
      tx.set(db.collection("orders").doc(orderId), {
        paymentIntentId: pi.id, checkoutId, kind: "cart",
        listingId: keep[0].listingId,
        items: keep.map((i) => ({listingId: i.listingId, title: i.title, qty: i.qty, unitPriceCents: i.unitCents,
          itemCents: i.lineCents, feeCents: i.feeCents, payoutCents: i.payoutCents, refundedCents: 0})),
        buyerId: co.buyerId, sellerId: g.sellerId, stripeAccountId: g.stripeAccountId,
        amountCents: itemCents + shippingCents, amount: (itemCents + shippingCents) / 100, currency: "usd",
        quantity: keep.reduce((s, i) => s + i.qty, 0),
        itemCents, shippingCents, shippingParts: g.shippingParts || [],
        platformFeeCents: feeCents, sellerPayoutCents: itemCents - feeCents,
        transferId: null, chargeId: null, shipping: pi.shipping || null, receiptEmail: pi.receipt_email || null,
        livemode: pi.livemode === true, status: "paid", fulfillmentStatus: "awaiting_seller_shipment",
        ...capiFields,
        ...(orders.length === 1 ? {cartPrimary: true, ...cartMeta} : {cartPrimary: false}),
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    result = {ok, failed, orders, refundCents: fr.refundCents, transfers: {}};
    tx.update(coRef, {status: "paid", paidAt: FieldValue.serverTimestamp(), result});
  });
  if (result.already) return result;

  // ── money movement, after the commit (each step idempotent) ──
  const chargeId = typeof pi.latest_charge === "string" ? pi.latest_charge : (pi.latest_charge && pi.latest_charge.id);
  if (result.refundCents > 0) {
    const r = await stripe.refunds.create({payment_intent: pi.id, amount: result.refundCents, reason: "requested_by_customer",
      metadata: {teebox: "cart-item-unavailable", checkoutId}}, {idempotencyKey: "cart_unavailable_refund_" + pi.id});
    result.refundId = r.id;
  }
  const co = (await coRef.get()).data();
  for (const orderId of result.orders) {
    const o = (await db.collection("orders").doc(orderId).get()).data();
    const t = await stripe.transfers.create({
      amount: o.sellerPayoutCents, currency: "usd", destination: o.stripeAccountId,
      source_transaction: chargeId, transfer_group: checkoutId,
      metadata: {teebox: "cart", orderId, checkoutId, sellerId: o.sellerId},
    }, {idempotencyKey: "cart_transfer_" + orderId});
    await db.collection("orders").doc(orderId).update({transferId: t.id, chargeId});
    result.transfers[o.sellerId] = {transferId: t.id, amountCents: o.sellerPayoutCents};
  }
  await coRef.update({result, chargeId, groupsAtPayment: co.groups});
  return result;
}

/**
 * Refund one item of a cart order: the buyer gets the item price (+ optional
 * shipping), and ONLY this seller's transfer is reversed by item - fee. Other
 * sellers in the same cart are untouched.
 * @return {Promise<{refundId: string, reversalId: string, refundCents: number, reversedCents: number}>}
 */
async function refundCartItem(p) {
  const {db, stripe, FieldValue, orderId, listingId, includeShippingCents} = p;
  const ref = db.collection("orders").doc(orderId);
  const o = (await ref.get()).data();
  if (!o || o.kind !== "cart") throw new Error("not a cart order");
  const item = (o.items || []).find((i) => i.listingId === listingId);
  if (!item) throw new Error("item not in order");
  if (item.refundedCents > 0) throw new Error("item already refunded");
  const ship = Math.max(0, Math.min(Number(includeShippingCents || 0), o.shippingCents - (o.shippingRefundedCents || 0)));
  const refundCents = item.itemCents + ship;
  const refund = await stripe.refunds.create({payment_intent: o.paymentIntentId, amount: refundCents, reason: "requested_by_customer",
    metadata: {teebox: "cart-item-refund", orderId, listingId}}, {idempotencyKey: `cart_item_refund_${orderId}_${listingId}`});
  const rev = await stripe.transfers.createReversal(o.transferId, {amount: item.payoutCents,
    metadata: {teebox: "cart-item-refund", orderId, listingId}}, {idempotencyKey: `cart_item_reversal_${orderId}_${listingId}`});
  const items = o.items.map((i) => i.listingId === listingId ? {...i, refundedCents: item.itemCents, refundId: refund.id, reversalId: rev.id} : i);
  const allRefunded = items.every((i) => i.refundedCents > 0);
  await ref.update({items, shippingRefundedCents: (o.shippingRefundedCents || 0) + ship,
    refundedAmountCents: (o.refundedAmountCents || 0) + refundCents,
    ...(allRefunded ? {refunded: true, status: "refunded", fulfillmentStatus: "refunded"} : {}),
    refundedAt: FieldValue.serverTimestamp()});
  return {refundId: refund.id, reversalId: rev.id, refundCents, reversedCents: item.payoutCents};
}

/**
 * Which sellers a dispute on a cart charge should debit.
 *   amount == one seller order's total  -> that seller only
 *   amount == the whole charge          -> every seller, each their own payout
 *   anything else                       -> nobody automatically (ops decides)
 * Pure.
 * @return {{mode: "seller"|"all"|"manual", debits: Array<{orderId, sellerId, transferId, amountCents}>}}
 */
function disputeDebits(dispute, orders, piAmountCents) {
  const live = orders.filter((o) => !o.refunded);
  const match = live.filter((o) => o.amountCents - (o.refundedAmountCents || 0) === dispute.amount);
  if (match.length === 1) {
    const o = match[0];
    return {mode: "seller", debits: [{orderId: o.id, sellerId: o.sellerId, transferId: o.transferId,
      amountCents: o.items.filter((i) => !(i.refundedCents > 0)).reduce((s, i) => s + i.payoutCents, 0)}]};
  }
  if (dispute.amount === piAmountCents) {
    return {mode: "all", debits: live.map((o) => ({orderId: o.id, sellerId: o.sellerId, transferId: o.transferId,
      amountCents: o.items.filter((i) => !(i.refundedCents > 0)).reduce((s, i) => s + i.payoutCents, 0)}))};
  }
  return {mode: "manual", debits: []};
}

/** Apply disputeDebits: reverse exactly those transfers; record on each order. */
async function applyDisputeDebits(p) {
  const {db, stripe, FieldValue, dispute} = p;
  const pi = dispute.payment_intent;
  const q = await db.collection("orders").where("paymentIntentId", "==", pi).get();
  const orders = q.docs.map((d) => ({id: d.id, ...d.data()})).filter((o) => o.kind === "cart");
  const piAmount = p.piAmountCents;
  const plan = disputeDebits(dispute, orders, piAmount);
  const done = [];
  for (const d of plan.debits) {
    if (!d.transferId || d.amountCents <= 0) continue;
    const rev = await stripe.transfers.createReversal(d.transferId, {amount: d.amountCents,
      metadata: {teebox: "cart-dispute", disputeId: dispute.id, orderId: d.orderId}}, {idempotencyKey: `cart_dispute_${dispute.id}_${d.orderId}`});
    await db.collection("orders").doc(d.orderId).set({disputeId: dispute.id, disputeFundsWithdrawn: true,
      sellerDebited: true, reversalId: rev.id, reversedCents: d.amountCents, disputedAt: FieldValue.serverTimestamp()}, {merge: true});
    done.push({...d, reversalId: rev.id});
  }
  return {mode: plan.mode, debits: done};
}

module.exports = {checkItem, reserveCart, releaseCart, finalizeCart, refundCartItem, disputeDebits, applyDisputeDebits, UNAVAILABLE_COPY};

"use strict";
// checkoutHolds/{listingId}: who is paying for a listing right now, and the
// payment id (2026-12-15). Listings are public, so these never go on them.
// The public listing keeps only status, pendingUntil and quantityReserved.
// Server only; firestore.rules denies every client.
//
// One entry PER BUYER (2026-12-15, "Only 0 available" fix):
//   {holds: {[buyerId]: {qty, nonce, paymentIntentId, replacing}}}
// Checkout used to count a buyer's own reserved unit as somebody else's, so
// closing and reopening checkout on the last unit was refused for 15 minutes.
//   nonce      which opening of checkout this is (part of the Stripe key)
//   replacing  a payment being cancelled because its buyer reopened checkout;
//              its "canceled" event must not release the hold
// Older shapes still read: {buyerId, paymentIntentId} on this document, and
// pendingBuyer / pendingPaymentIntentId on the listing.

const crypto = require("crypto");
const ref = (db, listingId) => db.collection("checkoutHolds").doc(String(listingId));
const newNonce = () => crypto.randomBytes(9).toString("base64url");

/**
 * @param {{exists: boolean, data: function(): object}} snap the hold document
 * @param {object} listing
 * @return {Object<string, {qty: number, nonce: (string|null), paymentIntentId: (string|null), replacing: (string|null)}>}
 */
function read(snap, listing) {
  const h = (snap && snap.exists && snap.data()) || {};
  const l = listing || {};
  if (h.holds && typeof h.holds === "object") return {...h.holds};
  const buyerId = h.buyerId || l.pendingBuyer || null;
  if (!buyerId) return {};
  return {[buyerId]: {qty: 1, nonce: null, replacing: null,
    paymentIntentId: h.paymentIntentId || l.pendingPaymentIntentId || null}};
}

/** The buyer holding with this payment, or null. */
function ownerOf(holds, paymentIntentId) {
  if (!paymentIntentId) return null;
  return Object.keys(holds).find((b) => holds[b].paymentIntentId === paymentIntentId) || null;
}

/** Write the map back (deletes the document when nobody holds). */
function write(tx, docRef, holds, FV) {
  if (Object.keys(holds).length) tx.set(docRef, {holds, updatedAt: FV.serverTimestamp()});
  else tx.delete(docRef);
}

/**
 * May this buyer take `qty` units now? Pure. Their own open hold is put back
 * first, so reopening checkout always gets the units they already had.
 * @param {{listing: object, holds: object, buyerId: string, qty: number, nowMs: number}} p
 * @return {{ok: boolean, free: number, others: number, remaining: number, lastUnit: boolean, holds: object, mine: (object|null)}}
 */
function plan({listing, holds, buyerId, qty, nowMs}) {
  const until = listing.pendingUntil && listing.pendingUntil.toMillis ? listing.pendingUntil.toMillis() : 0;
  const lapsed = until > 0 && until < nowMs;
  const remaining = Math.max(1, Number(listing.quantity || 1)) - Math.max(0, Number(listing.quantitySold || 0));
  const mine = holds[buyerId] || null;
  // Once the window has lapsed nobody's hold counts (same rule as before).
  const reserved = lapsed ? 0 : Math.max(0, Number(listing.quantityReserved || 0));
  const others = Math.max(0, reserved - (mine && !lapsed ? Math.max(1, Number(mine.qty) || 1) : 0));
  const free = Math.max(0, remaining - others);
  const keep = lapsed ? {} : {...holds};
  delete keep[buyerId];
  return {ok: qty <= free, free, others, remaining, lastUnit: qty + others === remaining, holds: keep, mine};
}

/** Takes an old-style hold off the public listing. */
const clearLegacy = (FV) => ({pendingBuyer: FV.delete(), pendingPaymentIntentId: FV.delete()});

/**
 * Before a buyer who already has a payment open gets a new one, the old one is
 * cancelled, so two payments can never both go through.
 * @param {{db: object, FV: object, stripe: object, listingRef: object, listingId: string, buyerId: string, log: object}} p
 * @return {Promise<"none"|"cancelled"|"in_progress"|"retry">} in_progress: the
 *   old payment is already going through. retry: Stripe couldn't say.
 */
async function retireOldPayment({db, FV, stripe, listingRef, listingId, buyerId, log}) {
  const holdRef = ref(db, listingId);
  const mark = (pi, replacing) => db.runTransaction(async (tx) => {
    const [hs, ls] = [await tx.get(holdRef), await tx.get(listingRef)];
    const holds = read(hs, ls.exists ? ls.data() : {});
    if (!holds[buyerId] || (pi && holds[buyerId].paymentIntentId !== pi)) return null;
    const old = holds[buyerId].paymentIntentId;
    if (!old) return null;
    holds[buyerId] = {...holds[buyerId], replacing: replacing ? old : null};
    write(tx, holdRef, holds, FV);
    return old;
  });
  const old = await mark(null, true);
  if (!old) return "none";
  let status = null;
  try {
    status = (await stripe.paymentIntents.cancel(old, {cancellation_reason: "abandoned"})).status;
  } catch (e) {
    try {
      status = (await stripe.paymentIntents.retrieve(old)).status;
    } catch (_e) { /* unknown: treated as retry */ }
    log.warn("checkout reopened: old payment not cancelled", {listingId, status, error: String(e && e.message || e).slice(0, 160)});
  }
  if (status === "canceled") return "cancelled";
  await mark(old, false); // still a real payment: its own events decide the hold
  return status === "processing" || status === "succeeded" || status === "requires_capture" ? "in_progress" : "retry";
}

/**
 * Put the new payment on this buyer's hold. False when checkout was opened
 * again (or the hold was released) meanwhile: the caller cancels the payment.
 */
async function attachPayment({db, FV, listingId, buyerId, nonce, paymentIntentId}) {
  const holdRef = ref(db, listingId);
  return db.runTransaction(async (tx) => {
    const holds = read(await tx.get(holdRef), {});
    const h = holds[buyerId];
    if (!h || h.nonce !== nonce || (h.paymentIntentId && h.paymentIntentId !== paymentIntentId)) return false;
    holds[buyerId] = {...h, paymentIntentId, replacing: null};
    write(tx, holdRef, holds, FV);
    return true;
  });
}

/**
 * A guest's buyer id comes from their email. One who fixes a typo in it keeps
 * their hold: the payment id, known only to their browser, proves it is theirs.
 */
async function adopt({db, FV, listingRef, listingId, buyerId, paymentIntentId}) {
  const holdRef = ref(db, listingId);
  return db.runTransaction(async (tx) => {
    const [hs, ls] = [await tx.get(holdRef), await tx.get(listingRef)];
    const holds = read(hs, ls.exists ? ls.data() : {});
    const owner = ownerOf(holds, paymentIntentId);
    if (!owner || owner === buyerId || holds[buyerId] || !/^guest_/.test(owner)) return false;
    holds[buyerId] = holds[owner];
    delete holds[owner];
    write(tx, holdRef, holds, FV);
    return true;
  });
}

module.exports = {adopt, ref, read, ownerOf, write, plan, clearLegacy, newNonce, retireOldPayment, attachPayment};

"use strict";
// checkoutHolds/{listingId}: who is paying for a listing right now, and the
// payment id (2026-12-15). Listings are public, so these never go on them.
// The public listing keeps only status, pendingUntil and quantityReserved.
// Server only; firestore.rules denies every client.
// Holds written before this change sit on the listing: read() falls back to it.

const ref = (db, listingId) => db.collection("checkoutHolds").doc(String(listingId));

/**
 * @param {{exists: boolean, data: function(): object}} snap the hold document
 * @param {object} listing
 * @return {{buyerId: (string|null), paymentIntentId: (string|null)}}
 */
function read(snap, listing) {
  const h = (snap && snap.exists && snap.data()) || {};
  const l = listing || {};
  return {buyerId: h.buyerId || l.pendingBuyer || null,
    paymentIntentId: h.paymentIntentId || l.pendingPaymentIntentId || null};
}

/** Takes an old-style hold off the public listing. */
const clearLegacy = (FV) => ({pendingBuyer: FV.delete(), pendingPaymentIntentId: FV.delete()});

module.exports = {ref, read, clearLegacy};

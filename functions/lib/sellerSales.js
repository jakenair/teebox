"use strict";
// The public "N sold" on a seller's profile (2026-12-17, profiles/{uid}.salesCount).
//
// One rule, guest and account buyers alike: a paid order that hasn't been fully
// refunded is a sale. It counts the moment the payment is recorded and stops
// counting on a full refund. A partial refund still counts.
//
// The number is always recounted from the orders, never incremented, so a
// repeated webhook or trigger can't count a sale twice.

/** @param {object} o order @return {boolean} */
const countsAsSale = (o) => !!o && !!o.sellerId && o.status === "paid" && o.refunded !== true;

/**
 * Recount one seller and save it if it changed.
 * @return {Promise<{count: number, changed: boolean}>}
 */
async function recount(db, sellerId) {
  const ref = db.collection("profiles").doc(String(sellerId));
  return db.runTransaction(async (tx) => {
    const [orders, profile] = await Promise.all([
      tx.get(db.collection("orders").where("sellerId", "==", String(sellerId))), tx.get(ref)]);
    const count = orders.docs.filter((d) => countsAsSale(d.data())).length;
    const had = profile.exists ? profile.data().salesCount : undefined;
    const changed = had !== count && !(had === undefined && count === 0);
    if (changed) tx.set(ref, {salesCount: count}, {merge: true});
    return {count, changed};
  });
}

/** recount() for a payment or refund path: a failure is logged, never thrown. */
async function recountQuietly(db, sellerId, logger) {
  if (!sellerId) return null;
  try {
    return await recount(db, sellerId);
  } catch (e) {
    logger.error("sellerSales: recount failed", {sellerId, error: String(e && e.message || e)});
    return null;
  }
}

module.exports = {countsAsSale, recount, recountQuietly};

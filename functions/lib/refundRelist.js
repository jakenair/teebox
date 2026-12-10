"use strict";
// What a full refund does to the listing, and the seller's "Put this item
// back on sale?" answer (2026-12-10). Pure; refundOrder applies the result
// inside its own transaction. Money is not decided here.
//
// With the question (new clients send askRelist: true):
//  - a sold-out listing does NOT go back on sale at refund time. It is parked
//    as "removed" / "refunded_relist_pending", tagged with the order, and only
//    an explicit Yes puts it back. No answer = stays off sale.
//  - a multi-unit listing that still has units on sale stays on sale; the
//    refunded unit stays out of stock until Yes.
//  - a listing that was taken down for any other reason is never offered and
//    never restored (same as before).
// Without the question (older apps) the listing is restored as before.

const PENDING = "refunded_relist_pending";
const DECLINED = "refunded_not_relisted";
const SALE_FIELDS = ["soldAt", "soldTo", "orderId"];

const int = (v, min) => Math.max(min, Number(v) || 0);

/**
 * @param {object} l listing before the refund
 * @param {number} qty units on the refunded order
 * @param {string} orderId
 * @param {boolean} ask true when the caller will ask the seller
 * @return {{set: object, del: string[], offer: string}} offer: "pending" | "na"
 */
function afterFullRefund(l, qty, orderId, ask) {
  const total = int(l.quantity || 1, 1);
  const sold = int(l.quantitySold, 0);
  const nextSold = Math.max(0, sold - qty);
  const status = l.status || "active";
  if (!ask) {
    const set = {quantitySold: nextSold};
    if (status === "sold" && total - nextSold > 0) set.status = "active";
    return {set, del: SALE_FIELDS, offer: "na"};
  }
  if (status === "sold") {
    return {set: {quantitySold: nextSold, status: "removed", removedReason: PENDING, refundHoldOrderId: orderId},
      del: SALE_FIELDS, offer: "pending"};
  }
  if (status === "active" || status === "pending") return {set: {}, del: [], offer: "pending"};
  return {set: {quantitySold: nextSold}, del: SALE_FIELDS, offer: "na"};
}

/**
 * The seller's answer. `result` is what happened to the listing:
 * "relisted" | "kept-off" | "unavailable" (taken down or gone meanwhile).
 * @param {object|null} l listing now (null when deleted)
 * @param {number} qty
 * @param {string} orderId
 * @param {boolean} yes
 * @return {{set: object, del: string[], result: string}}
 */
function decide(l, qty, orderId, yes) {
  if (!l) return {set: {}, del: [], result: yes ? "unavailable" : "kept-off"};
  const parked = l.status === "removed" && l.refundHoldOrderId === orderId;
  if (parked) {
    return yes ?
      {set: {status: "active"}, del: ["removedReason", "refundHoldOrderId", "removedAt"], result: "relisted"} :
      {set: {removedReason: DECLINED}, del: ["refundHoldOrderId"], result: "kept-off"};
  }
  if (l.status === "active" || l.status === "pending") {
    return yes ?
      {set: {quantitySold: Math.max(0, int(l.quantitySold, 0) - qty)}, del: [], result: "relisted"} :
      {set: {}, del: [], result: "kept-off"};
  }
  return {set: {}, del: [], result: yes ? "unavailable" : "kept-off"};
}

module.exports = {afterFullRefund, decide, PENDING, DECLINED};

"use strict";
// Cart pricing (founder-approved plan, 2026-11-17; step 2 "match today's
// money rules", 2026-11-20). Every number a cart checkout charges or
// transfers comes from here, so it is unit-tested in one place.
//
// Same rules as Buy now (createPaymentIntent), nothing cart-only:
//   fee        lib/fees.computeFees on each LINE (unit x qty), rounded once
//              per line - exactly how Buy now rounds one order
//   seller     receives sum(line - fee) for their lines, nothing else
//   shipping   the ONE flat table and parcel table in shippoIntegration.js
//              (no copy here), carrier rates passed through with NO buffer
//              (Buy now charges the raw rate), one parcel per LINE whatever
//              the quantity (Buy now: one parcel per order)
//     - small (flat-tier) lines from one seller share ONE box: the lower of
//         (a) the sum of their flat tiers, or
//         (b) the carrier rate for the combined box
//       a single small line is just its flat tier (today's Buy now price)
//     - clubs / bags (live-rate categories) ship one box per line at the
//       carrier rate
//   TeeBox     keeps fees + shipping, pays labels + one Stripe fee per cart

const {computeFees} = require("./fees");
const SI = require("../shippoIntegration")._internal;

const FEE_RATE = computeFees(10000, "free").feeRate;
const MAX_ITEMS = 20;
const MAX_SELLERS = 5;
const FLAT_SHIPPING_CENTS = SI.FLAT_SHIPPING_CENTS;

/** Buy now's fee for one line (unit price x qty), same rounding. */
const lineFeeCents = (lineCents, tier) => computeFees(lineCents, tier).platformFeeCents;
const isSmall = (cat) => Number.isFinite(FLAT_SHIPPING_CENTS[String(cat || "").toLowerCase()]);

/** One box for several small items: stack heights, keep the biggest footprint, sum weights. */
function combinedSmallParcel(cats) {
  let length = 0, width = 0, height = 0, weight = 0;
  for (const c of cats) {
    const p = SI.parcelForCategory(c);
    if (!p || !isSmall(c)) continue;
    length = Math.max(length, Number(p.length)); width = Math.max(width, Number(p.width));
    height += Number(p.height); weight += Number(p.weight);
  }
  return {length: String(length), width: String(width), height: String(Math.min(height, 24)),
    weight: String(weight), distance_unit: "in", mass_unit: "lb"};
}

/**
 * Validate the cart's size limits. items: [{listingId, sellerId}]
 * @return {null|string} error message
 */
function checkLimits(items) {
  if (!items.length) return "Your cart is empty.";
  if (items.length > MAX_ITEMS) return `A checkout can have at most ${MAX_ITEMS} items.`;
  const sellers = new Set(items.map((i) => i.sellerId));
  if (sellers.size > MAX_SELLERS) return `A checkout can include items from at most ${MAX_SELLERS} sellers.`;
  return null;
}

/**
 * Group priced items by seller and work out what each seller group needs
 * for shipping. items: [{listingId, sellerId, cat, unitCents, qty, tier?}]
 * @return {Array<{sellerId, items, itemCents, feeCents, payoutCents,
 *   small: string[], large: string[], flatSumCents: number}>}
 */
function groupBySeller(items) {
  const by = new Map();
  for (const it of items) {
    if (!by.has(it.sellerId)) by.set(it.sellerId, {sellerId: it.sellerId, items: [], itemCents: 0, feeCents: 0, small: [], large: []});
    const g = by.get(it.sellerId);
    const qty = Math.max(1, Number(it.qty || 1));
    const lineCents = it.unitCents * qty;
    const lineFee = lineFeeCents(lineCents, it.tier);
    g.items.push({...it, qty, lineCents, feeCents: lineFee, payoutCents: lineCents - lineFee});
    g.itemCents += lineCents; g.feeCents += lineFee;
    // One parcel per line, like Buy now's one parcel per order.
    (isSmall(it.cat) ? g.small : g.large).push({listingId: it.listingId, cat: String(it.cat || "").toLowerCase()});
  }
  return [...by.values()].map((g) => ({...g, payoutCents: g.itemCents - g.feeCents,
    flatSumCents: g.small.reduce((s, x) => s + FLAT_SHIPPING_CENTS[x.cat], 0)}));
}

/**
 * Shipping for one seller group. quotes come from the carrier (Shippo):
 *   combinedRateCents  rate for the combined small-item box (or null if no quote)
 *   largeRateCents     [rate per large parcel, same order as group.large] (null entries = no quote)
 * @return {{cents: number|null, parcels: number, pending: boolean, parts: Array}}
 *   cents null + pending=true when a large item has no quote yet (needs the address)
 */
function groupShipping(group, quotes) {
  const q = quotes || {};
  const parts = [];
  let cents = 0, pending = false, parcels = 0;
  if (group.small.length === 1) {
    parts.push({kind: "flat", cents: group.flatSumCents, items: group.small.map((x) => x.listingId)});
    cents += group.flatSumCents; parcels++;
  } else if (group.small.length > 1) {
    const live = Number.isFinite(q.combinedRateCents) && q.combinedRateCents > 0 ? q.combinedRateCents : null;
    const pick = live != null && live < group.flatSumCents ? live : group.flatSumCents;
    parts.push({kind: live != null && live < group.flatSumCents ? "combined-live" : "combined-flat-sum",
      cents: pick, flatSumCents: group.flatSumCents, liveCents: live, items: group.small.map((x) => x.listingId)});
    cents += pick; parcels++;
  }
  group.large.forEach((x, i) => {
    const r = q.largeRateCents && q.largeRateCents[i];
    if (Number.isFinite(r) && r > 0) {
      parts.push({kind: "live", cents: r, rateCents: r, items: [x.listingId]}); cents += r;
    } else {
      parts.push({kind: "live-pending", cents: null, items: [x.listingId]}); pending = true;
    }
    parcels++;
  });
  return {cents: pending ? null : cents, parcels, pending, parts};
}

/**
 * Full cart totals once every group's shipping is known.
 * @return {{itemCents, shippingCents, totalCents, feeCents, payoutCents, groups}}
 */
function cartTotals(groups, shippingByGroup) {
  let itemCents = 0, shippingCents = 0, fee = 0, payout = 0, pending = false;
  const out = groups.map((g) => {
    const s = shippingByGroup[g.sellerId] || {cents: null, pending: true};
    if (s.cents == null) pending = true;
    itemCents += g.itemCents; fee += g.feeCents; payout += g.payoutCents; shippingCents += s.cents || 0;
    return {...g, shippingCents: s.cents, shippingParts: s.parts || [], shippingPending: !!s.pending};
  });
  return {itemCents, shippingCents, totalCents: itemCents + shippingCents, feeCents: fee, payoutCents: payout,
    shippingPending: pending, groups: out};
}

/**
 * What to refund when some items can't be completed after payment.
 * failedIds: listing ids that failed. A seller group that loses ALL its items
 * gets its whole shipping back; a group that keeps some items keeps its
 * shipping (the box still ships) unless an entire large parcel failed, whose
 * own shipping is refunded.
 * @return {{refundCents, perSeller: Object<string,{itemCents, feeCents, shippingCents}>}}
 */
function failureRefund(groupsWithShipping, failedIds) {
  const failed = new Set(failedIds);
  let refund = 0; const perSeller = {};
  for (const g of groupsWithShipping) {
    const lost = g.items.filter((i) => failed.has(i.listingId));
    if (!lost.length) continue;
    const itemCents = lost.reduce((s, i) => s + i.lineCents, 0);
    const fee = lost.reduce((s, i) => s + i.feeCents, 0);
    let ship = 0;
    if (lost.length === g.items.length) ship = g.shippingCents || 0;
    else for (const part of g.shippingParts || []) if (part.kind === "live" && part.items.every((id) => failed.has(id))) ship += part.cents;
    perSeller[g.sellerId] = {itemCents, feeCents: fee, shippingCents: ship};
    refund += itemCents + ship;
  }
  return {refundCents: refund, perSeller};
}

module.exports = {FEE_RATE, MAX_ITEMS, MAX_SELLERS, FLAT_SHIPPING_CENTS, lineFeeCents, isSmall,
  combinedSmallParcel, checkLimits, groupBySeller, groupShipping, cartTotals, failureRefund};

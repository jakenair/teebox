"use strict";
// Buyer shipping that never loses money on a sale (founder rule, 2026-12-24).
// NOT wired into checkout yet: built and tested, waiting for Jake's go.
//
// Buyer shipping = the higher of
//   (a) the flat price for the box, or
//   (b) (label to the buyer's address + protection cost + Shippo's label fee
//        + the card processor's fixed fee + its rate x the item
//        - our seller fee + the margin) / (1 - rate),
//       rounded UP to the next 50 cents.
// With (b), TeeBox nets at least the margin after paying the label and the
// payment fee on the whole charge (item + shipping), for the most expensive
// payment method we accept.
//
// Rates. Cards measured on our own Stripe charges (Dec 2026): 2.9% + 30c.
// Klarna 5.99% + 30c and Affirm 6% + 30c are Stripe's published US prices; we
// have no such charge yet to measure. The rule uses the highest: 6% + 30c.

const PAY_RATE_BPS = 600;
const PAY_FIXED_CENTS = 30;
const SHIPPO_LABEL_FEE_CENTS = 5;
const MARGIN_CENTS = 100;
const ROUND_TO_CENTS = 50;

const int = (v) => Math.max(0, Math.round(Number(v) || 0));

/** (b): the lowest shipping price that still nets the margin. Pure. */
function costPlusCents({labelCents, protectionCostCents = 0, itemCents, feeCents}) {
  const need = int(labelCents) + int(protectionCostCents) + SHIPPO_LABEL_FEE_CENTS + PAY_FIXED_CENTS +
    Math.ceil(int(itemCents) * PAY_RATE_BPS / 10000) - int(feeCents) + MARGIN_CENTS;
  if (need <= 0) return 0;
  const raw = need * 10000 / (10000 - PAY_RATE_BPS);
  return Math.ceil(raw / ROUND_TO_CENTS) * ROUND_TO_CENTS;
}

/**
 * The buyer's shipping price. Pure.
 * @param {{flatCents:number, labelCents:number, protectionCostCents?:number, itemCents:number, feeCents:number}} a
 * @return {{cents:number, basis:"flat"|"cost", flatCents:number, costPlusCents:number}}
 */
function buyerShipping(a) {
  const flat = int(a.flatCents);
  const cost = costPlusCents(a);
  return cost > flat ? {cents: cost, basis: "cost", flatCents: flat, costPlusCents: cost} :
    {cents: flat, basis: "flat", flatCents: flat, costPlusCents: cost};
}

/**
 * What TeeBox keeps on an order, in cents. Pure. `rateBps`/`fixedCents`
 * default to the most expensive method; pass the real ones to check a card.
 */
function netCents({itemCents, shippingCents, feeCents, labelCents, protectionCostCents = 0,
  rateBps = PAY_RATE_BPS, fixedCents = PAY_FIXED_CENTS}) {
  const charge = int(itemCents) + int(shippingCents);
  const pay = Math.round(charge * rateBps / 10000) + fixedCents;
  return int(feeCents) + int(shippingCents) - int(labelCents) - int(protectionCostCents) - SHIPPO_LABEL_FEE_CENTS - pay;
}

// No label rate came back: never guess low. A high price for that box
// (above every real quote we have seen for it), and the caller logs it.
const SAFE_HIGH_CENTS = {
  "clubs:iron42": 2500, "clubs:iron48": 2500, "clubs:wood48": 3000, "clubs:single": 4000,
  "clubs:partial48": 5000, "clubs:partial": 5000, "clubs:full": 7500, "bags": 7500, "shafts": 2500,
  "apparel": 1500, "headcovers": 1500, "accessories": 2000, "balls": 2000, "shoes": 2500,
};
const SAFE_HIGH_DEFAULT_CENTS = 7500;
const safeHighLabelCents = (parcelKey) => SAFE_HIGH_CENTS[String(parcelKey || "")] || SAFE_HIGH_DEFAULT_CENTS;

/** Last check before payment: would this order leave TeeBox under $0? Pure. */
function wouldLoseMoney(a) { return netCents(a) < 0; }

module.exports = {buyerShipping, costPlusCents, netCents, wouldLoseMoney, safeHighLabelCents,
  PAY_RATE_BPS, PAY_FIXED_CENTS, SHIPPO_LABEL_FEE_CENTS, MARGIN_CENTS, ROUND_TO_CENTS, SAFE_HIGH_CENTS};

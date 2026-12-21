// functions/lib/fees.js
//
// Single source of truth for the marketplace fee/payout math. Extracted from
// createPaymentIntent so the arithmetic can be unit-tested in isolation (no
// Stripe, no emulator) and so the "you'll net $X" seller-side estimate can
// reuse the EXACT same function the charge uses — no drift between the quote
// and the actual application_fee.
//
// Pro Seller subscribers ($14.99/mo, tier === "pro") pay the same 8.5% as everyone else. `tier` is server-written by stripeWebhook on subscription events
// and whitelisted out of client writes by firestore.rules, so a client cannot
// fabricate a lower fee.

const PLATFORM_FEE_PERCENT = 0.085;
// Pro repriced to match the standard rate (8.5% since 2026-08-27, was 6.5%) (founder ruling, Phase 2 2026-08-25): at 3% the
// platform cleared ~0.1% after Stripe's variable rate — a guaranteed
// per-sale loss at every realistic price. Zero accounts were ever on Pro,
// so nobody is grandfathered. The tier plumbing (server-written `tier`,
// webhook, rules whitelist) is kept intact for a future perks-based
// re-launch; signup is disabled in createSubscriptionCheckout.
// Pro Seller ($19.99/mo, founder 2026-12-21): 6% of the item, at least $1.70
// an order, and never more than the Standard fee on the same order.
const PLATFORM_FEE_PERCENT_PRO = 0.06;
const PRO_MIN_FEE_CENTS = 170;

/**
 * Compute the platform fee + seller payout for a sale.
 * @param {number} priceCents  integer sale price in cents (the buyer's item total)
 * @param {string} tier        "pro" and everything else → 8.5% (flat since 2026-08-27)
 * @return {{tier: string, feeRate: number, platformFeeCents: number,
 *           sellerPayoutCents: number}}
 */
function computeFees(priceCents, tier) {
  const cents = Math.max(0, Math.round(Number(priceCents) || 0));
  const normalizedTier = tier === "pro" ? "pro" : "free";
  const standardFeeCents = Math.round(cents * PLATFORM_FEE_PERCENT);
  // Match the historical inline behavior exactly: Math.round on the fee, payout
  // is the remainder. Rounding the fee (not the payout) keeps the platform fee
  // the rounded value and guarantees fee + payout === price (no lost cent).
  let platformFeeCents = standardFeeCents;
  let feeRate = PLATFORM_FEE_PERCENT;
  if (normalizedTier === "pro") {
    feeRate = PLATFORM_FEE_PERCENT_PRO;
    const pro = Math.max(Math.round(cents * PLATFORM_FEE_PERCENT_PRO), PRO_MIN_FEE_CENTS);
    platformFeeCents = Math.min(pro, standardFeeCents); // never above Standard
  }
  platformFeeCents = Math.min(Math.max(0, platformFeeCents), cents);
  const sellerPayoutCents = cents - platformFeeCents;
  return {tier: normalizedTier, feeRate, platformFeeCents, sellerPayoutCents, standardFeeCents};
}

/**
 * What Pro would have saved on a seller's recent sales (2026-12-21). Paid,
 * live orders in the window only; refunded/cancelled/test orders are left
 * out. Fees are on the item price (itemCents), never shipping, the same base
 * createPaymentIntent uses. Pure: orders are plain objects with
 * {itemCents|unitPriceCents|amountCents, status, livemode, createdAtMs}.
 */
const PRO_MONTHLY_CENTS = 1999;
const COUNTED_STATUSES = ["paid", "shipped", "delivered", "completed", "label_created", "in_transit"];
function proSavingsFromOrders(orders, nowMs, days = 30) {
  const since = nowMs - days * 86400000;
  let salesCents = 0; let count = 0; let standardFeeCents = 0; let proFeeCents = 0;
  for (const o of orders || []) {
    if (!o || o.livemode === false) continue;
    if (!COUNTED_STATUSES.includes(String(o.status || ""))) continue;
    if (!(Number(o.createdAtMs) >= since && Number(o.createdAtMs) <= nowMs)) continue;
    const item = Math.round(Number(o.itemCents ?? o.unitPriceCents ?? o.amountCents) || 0);
    if (item <= 0) continue;
    count += 1;
    salesCents += item;
    standardFeeCents += computeFees(item, "free").platformFeeCents;
    proFeeCents += computeFees(item, "pro").platformFeeCents;
  }
  const savingsCents = standardFeeCents - proFeeCents;
  return {days, count, salesCents, standardFeeCents, proFeeCents, savingsCents,
    subscriptionCents: PRO_MONTHLY_CENTS, netCents: savingsCents - PRO_MONTHLY_CENTS};
}

module.exports = {
  proSavingsFromOrders,
  PRO_MONTHLY_CENTS,
  computeFees,
  PLATFORM_FEE_PERCENT,
  PLATFORM_FEE_PERCENT_PRO,
  PRO_MIN_FEE_CENTS,
};

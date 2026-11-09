// functions/lib/fees.js
//
// Single source of truth for the marketplace fee/payout math. Extracted from
// createPaymentIntent so the arithmetic can be unit-tested in isolation (no
// Stripe, no emulator) and so the "you'll net $X" seller-side estimate can
// reuse the EXACT same function the charge uses — no drift between the quote
// and the actual application_fee.
//
// Pro Seller subscribers ($14.99/mo, tier === "pro") pay 5% (min $2.29);
// everyone else pays 8.5% (min $1.35). `tier` is server-written by
// stripeWebhook on subscription events and whitelisted out of client writes
// by firestore.rules, so a client cannot fabricate a lower fee.

const PLATFORM_FEE_PERCENT = 0.085;
const PLATFORM_FEE_PERCENT_PRO = 0.05;
// Per-sale minimum fees (founder ruling 2026-11-09). Full-cost model: Stripe
// 2.9% + 30c on item + shipping (the platform pays it under destination
// charges) plus Connect payout costs (0.25% + 25c per daily payout). At the
// bare percentage, Standard lost money on items up to ~$15.70 and Pro up to
// ~$45; the floors needed were $1.34 / $2.26 — set with a little headroom.
// The $2/month active-account fee is NOT covered per sale (by design).
const MIN_FEE_CENTS = 135;
const MIN_FEE_CENTS_PRO = 229;
// The Standard minimum raises the fee on items under ~$15.88, and the seller
// agreement promises 30 days' notice of a fee change, so it only applies to
// sales from this instant (midnight Central). Pro's minimum applies at once:
// nobody was on Pro when it was introduced.
const MIN_FEE_EFFECTIVE_MS = Date.parse("2026-12-09T06:00:00Z");

/**
 * Compute the platform fee + seller payout for a sale.
 * @param {number} priceCents  integer sale price in cents (the buyer's item total)
 * @param {string} tier        "pro" → 5% (min $2.29), never more than the
 *                             standard fee; everything else → 8.5% (min $1.35)
 * @param {number} [nowMs]     sale time (defaults to now); gates the Standard minimum
 * @return {{tier: string, feeRate: number, minFeeCents: number,
 *           platformFeeCents: number, sellerPayoutCents: number}}
 */
function computeFees(priceCents, tier, nowMs = Date.now()) {
  const cents = Math.max(0, Math.round(Number(priceCents) || 0));
  const normalizedTier = tier === "pro" ? "pro" : "free";
  // Math.round on the percentage, then the per-sale minimum, never more than
  // the price itself. Payout is the remainder, so fee + payout === price.
  const fee = (rate, min) => Math.min(cents, Math.max(Math.round(cents * rate), min));
  const stdMin = nowMs >= MIN_FEE_EFFECTIVE_MS ? MIN_FEE_CENTS : 0;
  const stdFee = fee(PLATFORM_FEE_PERCENT, stdMin);
  // Pro pays the lower of the two (founder ruling 2026-11-09): the $2.29 Pro
  // minimum must never make a Pro seller pay more than a standard seller.
  const isPro = normalizedTier === "pro";
  const feeRate = isPro ? PLATFORM_FEE_PERCENT_PRO : PLATFORM_FEE_PERCENT;
  const minFeeCents = isPro ? MIN_FEE_CENTS_PRO : stdMin;
  const platformFeeCents = isPro ? Math.min(fee(PLATFORM_FEE_PERCENT_PRO, MIN_FEE_CENTS_PRO), stdFee) : stdFee;
  const sellerPayoutCents = cents - platformFeeCents;
  return {tier: normalizedTier, feeRate, minFeeCents, platformFeeCents, sellerPayoutCents};
}

module.exports = {
  computeFees,
  PLATFORM_FEE_PERCENT,
  PLATFORM_FEE_PERCENT_PRO,
  MIN_FEE_CENTS,
  MIN_FEE_CENTS_PRO,
  MIN_FEE_EFFECTIVE_MS,
};

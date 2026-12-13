/**
 * functions/lib/shippingTerms.js — seller-set shipping (2026-12-12).
 *
 * A seller can price shipping three ways, per listing or as a shop default:
 *   carrier  TeeBox's own pricing (flat by category, carrier rate for clubs
 *            and bags). The buyer's shipping pays for a TeeBox prepaid label.
 *   flat     the buyer pays the seller's flat price
 *   free     the buyer pays nothing for shipping
 * With flat or free the SELLER ships on their own label and adds tracking
 * (the way they already ship on eBay): the buyer's shipping goes to the
 * seller's payout, TeeBox buys no label and adds no shipping protection.
 *
 * Stored as listings/{id}.shipping = {mode, flatCents?, updatedAt} and
 * users/{uid}.shippingDefault = the same. Both are server-written only.
 * A listing's own terms win; a listing without any uses the shop default.
 * Pure: no I/O here.
 */
"use strict";

const MODES = ["carrier", "flat", "free"];
const MIN_FLAT_CENTS = 100;
const MAX_FLAT_CENTS = 15000;

/** @return {{mode: string, flatCents?: number}|null} null when the input isn't valid terms */
function normalize(input) {
  if (!input || typeof input !== "object") return null;
  const mode = String(input.mode || "");
  if (!MODES.includes(mode)) return null;
  if (mode !== "flat") return {mode};
  const c = Number(input.flatCents);
  if (!Number.isInteger(c) || c < MIN_FLAT_CENTS || c > MAX_FLAT_CENTS) return null;
  return {mode, flatCents: c};
}

/**
 * The terms that apply to a listing: its own, else the shop default, else null.
 * "carrier" (explicit or by default) returns null: TeeBox's pricing applies.
 * @return {{mode: "flat"|"free", flatCents: number, source: "listing"|"shop"}|null}
 */
function resolve(listing, seller) {
  const own = normalize(listing && listing.shipping);
  const shop = normalize(seller && seller.shippingDefault);
  const t = own || shop;
  if (!t || t.mode === "carrier") return null;
  return {mode: t.mode, flatCents: t.mode === "flat" ? t.flatCents : 0, source: own ? "listing" : "shop"};
}

/** True when the listing has no terms of its own, so the shop default has to be read. */
function needsShopDefault(listing) {
  return !normalize(listing && listing.shipping);
}

/** What the buyer sees, e.g. "+ $9.90 shipping" or "Free shipping". */
function label(terms) {
  if (!terms) return "";
  if (terms.mode === "free" || !terms.flatCents) return "Free shipping";
  const d = terms.flatCents / 100;
  return "+ $" + (Number.isInteger(d) ? String(d) : d.toFixed(2)) + " shipping";
}

module.exports = {MODES, MIN_FLAT_CENTS, MAX_FLAT_CENTS, normalize, resolve, needsShopDefault, label};

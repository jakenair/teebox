"use strict";
// Optional per-shop price markup for Shopify sync.
//
// shopifyApps/{shop}.priceMarkupPct is a percentage added to the Shopify price
// when a listing is published and whenever sync copies a Shopify price onto the
// listing (PRODUCTS_UPDATE and reconcile). Missing, 0, negative, non-numeric or
// above MAX_MARKUP_PCT means no markup, so existing shops behave exactly as
// before unless the field is set.
//
// TeeBox stores listing prices in dollars with at most 2 decimals
// (listingSchema: ask = Math.round(price * 100) / 100), so the marked-up price
// is rounded to the nearest cent.

const MAX_MARKUP_PCT = 100;

/** @return {number} a usable markup percentage, or 0 when unset/invalid. */
function markupPct(raw) {
  if (raw == null || raw === "") return 0;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || n <= 0 || n > MAX_MARKUP_PCT) return 0;
  return n;
}

/**
 * Apply a markup to a Shopify price (dollars). Returns the same value when
 * there is no markup or the price isn't a number.
 * @return {number|string|null}
 */
function applyMarkup(price, pct) {
  const p = markupPct(pct);
  if (price == null || price === "" || !Number.isFinite(Number(price)) || p === 0) return price;
  const cents = Math.round(Number(price) * 100);
  // Round half up on the cent, using integer math where possible.
  const marked = Math.round((cents * (100 + p)) / 100);
  return marked / 100;
}

/** Markup configured on a shopifyApps registry row (or its data). */
function markupFromApp(app) {
  return markupPct(app && app.priceMarkupPct);
}

module.exports = {markupPct, applyMarkup, markupFromApp, MAX_MARKUP_PCT};

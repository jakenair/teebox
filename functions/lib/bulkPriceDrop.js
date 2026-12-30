"use strict";
/**
 * functions/lib/bulkPriceDrop.js: pure pricing, rounding, floor, and
 * eligibility rules for My Shop "Run a Sale" bulk price markdowns.
 *
 * Kept pure so both the Cloud Function callable (bulkLowerListingPrices)
 * and unit tests share one source of truth.
 */

const {inCheckout} = require("./checkoutHold");
const schema = require("./listingSchema");
const PRICE_FLOOR = Number.isFinite(schema.PRICE_FLOOR) ? schema.PRICE_FLOOR : 5;
const PRICE_MAX = Number.isFinite(schema.PRICE_MAX) ? schema.PRICE_MAX : 1000000;
const HIGH_VALUE = Number.isFinite(schema.HIGH_VALUE) ? schema.HIGH_VALUE : 300;

const MAX_PERCENT_OFF = 90;
const PRICE_DROP_ALERT_FRAC = 0.05; // matches onListingPriceUpdate in missingProducers.js
const MAX_SELECTED_IDS = 500;
const BATCH_LIMIT = 400; // safely below Firestore's 500-write batch cap
const VALID_DISCOUNT_TYPES = new Set(["percent", "amount"]);
const VALID_ROUNDINGS = new Set(["whole", "99", "cents"]);
const VALID_SCOPES = new Set(["all", "selected"]);
const DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function toMillis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Validate and normalize the request payload for bulkLowerListingPrices.
 * Returns {ok: true, value} or {ok: false, message}.
 */
function validateRequest(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return {ok: false, message: "Invalid request payload."};
  }
  const scope = data.scope;
  if (!VALID_SCOPES.has(scope)) {
    return {ok: false, message: "Choose whether to discount all active listings or selected listings."};
  }
  let listingIds = null;
  if (scope === "selected") {
    if (!Array.isArray(data.listingIds) || data.listingIds.length === 0) {
      return {ok: false, message: "Select at least one listing to discount."};
    }
    const seen = new Set();
    listingIds = [];
    for (const rawId of data.listingIds) {
      if (typeof rawId !== "string" || !DOC_ID_RE.test(rawId)) {
        return {ok: false, message: "One or more listing IDs are invalid."};
      }
      if (!seen.has(rawId)) {
        seen.add(rawId);
        listingIds.push(rawId);
      }
    }
    if (listingIds.length > MAX_SELECTED_IDS) {
      return {ok: false, message: `Select at most ${MAX_SELECTED_IDS} listings at a time.`};
    }
  }
  const discountType = data.discountType;
  if (!VALID_DISCOUNT_TYPES.has(discountType)) {
    return {ok: false, message: "Discount type must be percent or amount."};
  }
  const discountValue = Number(data.discountValue);
  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    return {ok: false, message: "Enter a discount greater than zero."};
  }
  if (discountType === "percent" && discountValue > MAX_PERCENT_OFF) {
    return {ok: false, message: `Percentage off cannot exceed ${MAX_PERCENT_OFF}%.`};
  }
  if (discountType === "amount" && discountValue >= PRICE_MAX) {
    return {ok: false, message: "Dollar amount off is out of range."};
  }
  const rounding = data.rounding == null ? "whole" : data.rounding;
  if (!VALID_ROUNDINGS.has(rounding)) {
    return {ok: false, message: "Unsupported rounding mode."};
  }
  return {
    ok: true,
    value: {scope, listingIds, discountType, discountValue, rounding},
  };
}

/**
 * Determine whether a listing is eligible for a bulk price drop.
 * Skips sold, pending (in checkout), removed, hidden, flagged, expired,
 * sold-out, or invalid-price listings.
 */
function checkListingEligible(listing, nowMs) {
  if (!listing || typeof listing !== "object") {
    return {eligible: false, reason: "invalid_listing"};
  }
  const status = listing.status || "active";
  if (status !== "active") {
    return {eligible: false, reason: status};
  }
  const expMs = toMillis(listing.expiresAt);
  if (expMs > 0 && expMs <= nowMs) {
    return {eligible: false, reason: "expired"};
  }
  if (inCheckout(listing, nowMs)) {
    return {eligible: false, reason: "in_checkout"};
  }
  const qty = Math.max(1, Number(listing.quantity || 1));
  const sold = Math.max(0, Number(listing.quantitySold || 0));
  if (sold >= qty) {
    return {eligible: false, reason: "sold"};
  }
  const ask = Number(listing.ask);
  if (!Number.isFinite(ask) || ask <= 0 || ask >= PRICE_MAX) {
    return {eligible: false, reason: "invalid_price"};
  }
  return {eligible: true};
}

/**
 * Round a discounted price according to the selected rounding mode.
 * Never returns a value higher than oldAsk.
 */
function applyRounding(raw, oldAsk, rounding) {
  if (rounding === "cents") {
    return Math.round(raw * 100) / 100;
  }
  if (rounding === "99") {
    let candidate = Math.round((Math.floor(raw) + 0.99) * 100) / 100;
    if (candidate >= oldAsk) {
      candidate = Math.round((Math.floor(raw) - 0.01) * 100) / 100;
    }
    return candidate;
  }
  // Default: "whole" — nearest whole dollar
  return Math.round(raw);
}

/**
 * Compute the lowered price for one listing.
 * Enforces the safe minimum price floor ($5) and guarantees prices strictly
 * decrease (never $0, never negative, never increases or no-ops).
 */
function computeLoweredPrice(oldAsk, {discountType, discountValue, rounding = "whole", floor = PRICE_FLOOR}) {
  const cur = Number(oldAsk);
  if (!Number.isFinite(cur) || cur <= 0) {
    return {skipped: true, reason: "invalid_price", oldAsk: cur};
  }
  if (cur <= floor) {
    return {skipped: true, reason: "at_or_below_floor", oldAsk: cur};
  }
  const raw = discountType === "percent"
    ? cur * (1 - discountValue / 100)
    : cur - discountValue;

  const rounded = applyRounding(raw, cur, rounding);
  const floored = rounded < floor;
  const newAsk = floored ? floor : rounded;

  if (!Number.isFinite(newAsk) || newAsk < floor || newAsk >= cur) {
    return {skipped: true, reason: "no_decrease", oldAsk: cur};
  }

  const dropAmount = Math.round((cur - newAsk) * 100) / 100;
  const dropFrac = (cur - newAsk) / cur;
  const dropPct = Math.round(dropFrac * 1000) / 10;
  const triggersWatchlistAlert = dropFrac >= PRICE_DROP_ALERT_FRAC;

  return {
    skipped: false,
    oldAsk: cur,
    newAsk,
    dropAmount,
    dropFrac,
    dropPct,
    floored,
    triggersWatchlistAlert,
  };
}

/**
 * Build the Firestore update object for a lowered listing price, mirroring
 * updateListing's companion fields so bid/ask, high-value auth flags, and
 * updatedAt stay consistent.
 */
function buildPriceUpdate(listing, newAsk, FieldValue) {
  const isHighValue = newAsk >= HIGH_VALUE;
  const update = {
    ask: newAsk,
    bid: Math.round(newAsk * 0.9),
    requiresAuth: isHighValue,
    updatedAt: FieldValue.serverTimestamp(),
  };
  const wasHighValue = !!(listing && listing.requiresAuth);
  if (listing && listing.authReviewState !== "rejected" && !isHighValue && wasHighValue) {
    update.authReviewState = "na";
  }
  return update;
}

module.exports = {
  PRICE_FLOOR,
  PRICE_MAX,
  HIGH_VALUE,
  MAX_PERCENT_OFF,
  PRICE_DROP_ALERT_FRAC,
  MAX_SELECTED_IDS,
  BATCH_LIMIT,
  validateRequest,
  checkListingEligible,
  applyRounding,
  computeLoweredPrice,
  buildPriceUpdate,
};

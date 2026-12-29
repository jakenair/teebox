"use strict";
// Checkout shipping-address edge-case guards (2026-12-29 checkout audit).
//
// Oversized golf parcels (clubs: 42-48" boxes, bags: 38x14x12, shafts: 48")
// ship via UPS/FedEx Ground:
//   1. UPS/FedEx cannot deliver to PO Boxes (and USPS dimensional surcharges
//      on 48" boxes can exceed $40+).
//   2. Shipping 38-48" boxes to Alaska (AK) or Hawaii (HI) costs $40-$90+
//      vs. TeeBox's $13-$35 contiguous-US flat tiers, causing severe label
//      losses if not gated.
//
// Small/soft categories (apparel, headcovers, accessories, balls, shoes) ship
// via USPS and continue to support PO Boxes and all 50 US states seamlessly.

const OVERSIZE_CATS = new Set(["clubs", "bags", "shafts"]);
const NON_CONTIGUOUS_STATES = new Set(["AK", "HI"]);

// Matches PO Box variants ("PO Box 123", "P.O. Box 45", "P O Box 9",
// "Post Office Box 7", "POB 123", "PO Drawer 4") without false-positiving
// on street names like "123 Boxwood Ln" or "456 Boxelder Dr".
const PO_BOX_RE = /(?:^|[\s,])(?:p\.?\s*o\.?\s*(?:box|bin|drawer)|post\s+office\s+box|p\.?o\.?b\.?\s*#?\d+)\b/i;

function isOversizeCategory(cat) {
  return OVERSIZE_CATS.has(String(cat || "").trim().toLowerCase());
}

function isPoBoxAddress(addr) {
  if (!addr || typeof addr !== "object") return false;
  const a = addr.address && typeof addr.address === "object" ? addr.address : addr;
  const lines = [a.line1, a.line2, a.street1, a.street2]
    .map((s) => String(s || "").trim())
    .filter(Boolean);
  return lines.some((line) => PO_BOX_RE.test(line));
}

function normalizedState(addr) {
  if (!addr || typeof addr !== "object") return "";
  const a = addr.address && typeof addr.address === "object" ? addr.address : addr;
  return String(a.state || "").trim().toUpperCase();
}

function isNonContiguousUsState(addr) {
  return NON_CONTIGUOUS_STATES.has(normalizedState(addr));
}

/**
 * Validate a destination address against the listing's category.
 * Returns {ok: true} or {ok: false, code, error}.
 */
function validateCheckoutShippingAddress(listing, addr) {
  const cat = listing && typeof listing === "object" ? listing.cat : listing;
  if (!isOversizeCategory(cat)) return {ok: true};

  if (isPoBoxAddress(addr)) {
    return {
      ok: false,
      code: "po_box_not_supported",
      error: "Golf clubs, bags, and shafts ship via UPS/FedEx and cannot be delivered to a PO Box. Please enter a street address.",
    };
  }
  if (isNonContiguousUsState(addr)) {
    return {
      ok: false,
      code: "non_contiguous_oversize",
      error: "Golf clubs, bags, and shafts currently ship to the contiguous 48 US states only (AK/HI shipping coming soon). Email support@teeboxmarket.com for a custom quote.",
    };
  }
  return {ok: true};
}

module.exports = {
  OVERSIZE_CATS,
  NON_CONTIGUOUS_STATES,
  isOversizeCategory,
  isPoBoxAddress,
  isNonContiguousUsState,
  validateCheckoutShippingAddress,
};

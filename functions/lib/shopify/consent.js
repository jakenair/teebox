"use strict";
// What a seller agrees to when connecting Shopify (design 6.2). The card shows
// exactly this text; the version and hash are stored with the grant in the
// existing append-only apiConsents collection with partnerId "shopify".
// Change the text and the version together.
//
// The double-sale sentence in the design ("the TeeBox order is cancelled and
// the buyer refunded in full automatically") is NOT here: that behaviour is
// design section 5, which is not approved or built. Add it only together with
// section 5, with a new version.
const crypto = require("node:crypto");

const CONSENT = {
  version: "2026-12-17-shopify-2",
  allows: [
    "Read your Shopify products, prices, photos and stock levels",
    "Create TeeBox listings from the items you choose, and from items you add to Shopify later, once TeeBox has the details it needs",
    "Keep quantity on TeeBox matched to Shopify, and take an item off TeeBox when it sells or is removed on Shopify",
    "Lower your Shopify stock when an item sells on TeeBox",
  ],
  never: [
    "See your Shopify orders or customers",
    "Change your Shopify products, prices or photos, or raise your stock",
    "Take or refund payments on Shopify",
    "Agree to TeeBox's terms for you",
  ],
  notes: [
    "Listings start at your Shopify price. If you change a price in Shopify later, your TeeBox price stays as it is unless you turn on \"Keep prices in sync\".",
    "If you disconnect, the listings made from Shopify come off TeeBox. Orders already paid are not affected.",
    "TeeBox's fee and buyer-paid shipping work the same as for your other listings.",
  ],
};
CONSENT.hash = crypto.createHash("sha256")
    .update(JSON.stringify([CONSENT.version, CONSENT.allows, CONSENT.never, CONSENT.notes])).digest("hex").slice(0, 32);

const SURFACES = ["web", "ios", "android"];

/** @return {object} the fields to store, or throws Error("consent_required") */
function checkConsent(c) {
  if (!c || c.accepted !== true || c.version !== CONSENT.version) throw new Error("consent_required");
  return {method: "connected_tools_screen", surface: SURFACES.includes(c.surface) ? c.surface : "web",
    consentVersion: CONSENT.version, consentHash: CONSENT.hash};
}

module.exports = {CONSENT, checkConsent};

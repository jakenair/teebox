"use strict";
// Bay Golf: mirror their eBay shipping terms on TeeBox (2026-12-12). Pure
// planning, no writes. Shop default = their flat price ($9.90); a listing whose
// eBay shipping is free gets its own "free" terms; a listing with any other
// eBay price is left on the shop default and reported, never guessed.
// NOT applied anywhere until Jake confirms Matt agreed.
const DEFAULT_FLAT_CENTS = 990;

/**
 * @param {Array<{id: string, ebayItemId: string, shipping?: object}>} listings
 * @param {Object<string, number|null>} ebayShipCents by eBay item id; null/missing = unknown
 * @param {number} [flatCents]
 * @return {{shopDefault: object, free: string[], flat: string[], other: object[], unknown: string[], already: string[]}}
 */
function plan(listings, ebayShipCents, flatCents = DEFAULT_FLAT_CENTS) {
  const out = {shopDefault: {mode: "flat", flatCents}, free: [], flat: [], other: [], unknown: [], already: []};
  for (const l of listings) {
    const c = ebayShipCents[l.ebayItemId];
    if (!Number.isFinite(c)) { out.unknown.push(l.id); continue; }
    if (c === 0) { (l.shipping && l.shipping.mode === "free" ? out.already : out.free).push(l.id); continue; }
    if (c === flatCents) { out.flat.push(l.id); continue; }
    out.other.push({id: l.id, ebayItemId: l.ebayItemId, ebayShipCents: c});
  }
  return out;
}

module.exports = {plan, DEFAULT_FLAT_CENTS};

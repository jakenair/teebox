"use strict";
// Suggest a TeeBox spec category for a Shopify product (design 3.2). A
// SUGGESTION only: the review screen marks it "suggested", the seller
// confirms, and validateListingInput is the only judge. "other" is never
// suggested (it needs a browse category the seller must choose).
//
// Order: most specific first. One deliberate change from the design's list:
// headcovers, shafts, grips and gloves are checked BEFORE the club types,
// because "Driver Headcover", "Driver Shaft" and "Putter Grip" are not clubs.
// Shafts come first only for the product type; in titles and tags a club is
// often described with its shaft ("Qi10 Driver, Ventus shaft"), so there the
// club types are tried before "shaft".

const SPECS = require("../../data/listing-specs.json");

const RULES = [
  ["headcover", /\bhead ?covers?\b/],
  ["shaft", /\bshafts?\b/],
  ["accessories", /\bgrips?\b|\bgloves?\b/],
  ["putter", /\bputters?\b/],
  ["wedge", /\bwedges?\b|\b(sand|lob|gap|approach) wedge\b/],
  ["hybrid", /\bhybrids?\b|\brescue\b/],
  ["fairway", /\bfairway\b|\b\d{1,2} ?-?woods?\b|\bwood \d{1,2}\b|\b[3579]w\b/],
  ["driver", /\bdrivers?\b|\b1w\b/],
  ["iron-set", /\biron sets?\b|\birons\b|\b[3-7] ?- ?(pw|aw|gw|sw|[6-9])\b/],
  ["single-iron", /\b([1-9]|one|two|three|four|five|six|seven|eight|nine) ?-?iron\b|\bdriving iron\b/],
  ["balls", /\bgolf balls?\b|\bballs\b|\bdozen\b/],
  ["bag", /\bbags?\b/],
  ["shoes", /\bshoes?\b|\bfootwear\b|\bspikeless\b/],
  ["apparel", /\b(polo|shirt|t-shirt|tee shirt|pants|trousers|shorts|jacket|hat|cap|beanie|visor|hoodie|sweater|vest|pullover|quarter[- ]zip|skirt|skort|dress|outerwear|apparel)s?\b/],
  ["accessories", /\b(rangefinder|towel|tees|divot|ball marker|umbrella|training aid|gps|scorecard|alignment stick|accessor(y|ies))\b/],
];

const clean = (v) => String(v == null ? "" : v).toLowerCase().replace(/[_/|]+/g, " ").replace(/\s+/g, " ");

// Title and tag order: "shaft" moved after the club types.
const WEAK_RULES = [...RULES.filter(([c]) => c !== "shaft"), ...RULES.filter(([c]) => c === "shaft")];
WEAK_RULES.splice(WEAK_RULES.findIndex(([c]) => c === "balls"), 0, WEAK_RULES.pop());

function firstMatch(text, rules) {
  if (!text.trim()) return null;
  for (const [cat, re] of rules) if (re.test(text)) return cat;
  return null;
}

/**
 * @param {{productType?: string, categoryName?: string, tags?: string[], title?: string}} p
 * @return {{category: string, from: string}|null}
 */
function suggestCategory(p) {
  const x = p || {};
  // The seller's own product type and Shopify's taxonomy name are stronger
  // signals than tags and title words, so they are tried alone first.
  const strong = [clean(x.productType), clean(x.categoryName)].join(" | ");
  const weak = [...(Array.isArray(x.tags) ? x.tags : []).map(clean), clean(x.title)].join(" | ");
  for (const [text, from, rules] of [[strong, "product_type", RULES], [weak, "tags_title", WEAK_RULES]]) {
    const cat = firstMatch(text, rules);
    if (cat && Object.hasOwn(SPECS.categories, cat) && cat !== "other") return {category: cat, from};
  }
  return null;
}

module.exports = {suggestCategory, RULES};

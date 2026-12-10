"use strict";
// Bay Golf Exchange imports (2026-12-09): listings copied from Matt's eBay store carry the eBay item number
// in `ebaySourceItemId`. Only HIS listings with a well-formed number count; every other seller and every
// other listing gets null, so their emails, pushes and checkout never change.
const BAYGOLF_SELLER = "lH4T9H5Ox2ep4mEMmMsSC40f5HS2";

/** @return {{itemId: string, url: string} | null} */
function ebaySource(listing) {
  if (!listing || listing.sellerId !== BAYGOLF_SELLER) return null;
  const id = String(listing.ebaySourceItemId || "").trim();
  if (!/^\d{9,15}$/.test(id)) return null;
  return {itemId: id, url: `https://www.ebay.com/itm/${id}`};
}

module.exports = {ebaySource, BAYGOLF_SELLER};

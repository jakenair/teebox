"use strict";
// Sellers whose eBay store is imported to TeeBox. THE one list: the hourly sync (lib/baygolfSync.js), the eBay
// check at checkout (createPaymentIntent), the "END THIS ON EBAY NOW" sale notice (emailTriggers.js,
// pushTriggers.js) and the old-app feed guard (baygolfGuard.js) all read it. To add a seller, add a row here and
// redeploy those functions.
//
// Imported listings carry the eBay item number in `ebaySourceItemId`. Only listings of a seller on this list with
// a well-formed number count; every other seller and listing gets null, so nothing changes for them.
//
//   key       short name used in logs and in opsFlags/baygolfEbaySync {pausedSellers: ["<key>"]}
//   name      what alerts and the daily summary call the shop
//   ledger    import ledger rows ({item, listingId, stage, location, ...})
//   staging   where the feed guard parks a listing it has to pull
//   guardAll  feed guard: true = none of the seller's listings hold a protected place in the old app's
//             newest-200 window (Bay Golf, unchanged); false = only the imports give way, and listings the seller
//             made by hand are protected like anyone else's
const EBAY_SELLERS = Object.freeze([
  Object.freeze({key: "baygolf", uid: "lH4T9H5Ox2ep4mEMmMsSC40f5HS2", name: "Bay Golf",
    ledger: "bulkUploads/admin_baygolf_ebay_20261208/rows", staging: "baygolfStaging", guardAll: true}),
  Object.freeze({key: "gimmie609", uid: "tvMKM6jWeif52EUPpLdoWKR1YT22", name: "It's a Gimmie 609",
    ledger: "bulkUploads/admin_gimmie609_ebay_20261214/rows", staging: "gimmie609Staging", guardAll: false}),
]);
const BAYGOLF_SELLER = EBAY_SELLERS[0].uid;
const byUid = new Map(EBAY_SELLERS.map((s) => [s.uid, s]));

/** @return {object|null} the EBAY_SELLERS row for a uid */
function ebaySeller(uid) {
  return byUid.get(uid) || null;
}

/** @return {{itemId: string, url: string} | null} */
function ebaySource(listing) {
  // 2026-12-17: listings from a store the seller connected (lib/ebaySync) count too.
  if (!listing || !(byUid.has(listing.sellerId) || listing.source === "ebay")) return null;
  const id = String(listing.ebaySourceItemId || "").trim();
  if (!/^\d{9,15}$/.test(id)) return null;
  return {itemId: id, url: `https://www.ebay.com/itm/${id}`};
}

module.exports = {ebaySource, ebaySeller, EBAY_SELLERS, BAYGOLF_SELLER};

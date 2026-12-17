"use strict";
// Listings whose price and stock are managed in Shopify (design 4.4 row 8).
//
// While a listing made by Shopify sync is linked to a live item on a
// connection that still exists, its price and quantity follow Shopify: the
// seller's edit paths (updateListing, Seller API PATCH) refuse to change them.
// Title, description, condition, specs and photos stay editable in TeeBox.
// 2026-12-17: the price is copied once, at import. It follows Shopify (and is
// locked here) only while the seller has "keep prices in sync" on; otherwise
// the seller may change it on TeeBox. Pass managedByShopify's answer to
// changedManagedFields as the third argument to get that; without it both
// fields count as managed (the stricter answer).
// After a disconnect or uninstall the listings come off TeeBox.
//
// Reads shopifyLinks, shopifyItems and shopifyConnections only; the listing is
// passed in by the caller. A listing without source "shopify" costs no reads.

const LOCKED_ITEM_STATES = ["live", "held", "publishing"];
const LOCKED_CONNECTION_STATUSES = ["active", "paused", "needs_reauth", "blocked"];
const MESSAGE = "Price and quantity for this item are managed in Shopify. Change them in your Shopify admin.";
const QUANTITY_MESSAGE = "Quantity for this item is managed in Shopify. Change it in your Shopify admin.";
/** What to tell the seller about the fields that were refused. Pure. */
const messageFor = (fields) => ((fields || []).includes("price") ? MESSAGE : QUANTITY_MESSAGE);

/** @return {Promise<null|{shopDomain: string, itemId: string, keepPrices: boolean}>} */
async function managedByShopify(db, listingId, listing) {
  if (!listing || listing.source !== "shopify" || !listingId) return null;
  const link = await db.doc(`shopifyLinks/${listingId}`).get();
  if (!link.exists) return null;
  const {itemId, shopDomain} = link.data() || {};
  if (!itemId || !shopDomain) return null;
  const [item, conn] = await Promise.all([db.doc(`shopifyItems/${itemId}`).get(), db.doc(`shopifyConnections/${shopDomain}`).get()]);
  if (!item.exists || item.data().listingId !== listingId || !LOCKED_ITEM_STATES.includes(item.data().state)) return null;
  if (!conn.exists || !LOCKED_CONNECTION_STATUSES.includes(conn.data().status)) return null;
  return {shopDomain, itemId, keepPrices: conn.data().keepPrices === true};
}

const sameNumber = (a, b) => Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.round(Number(a) * 100) === Math.round(Number(b) * 100);

/**
 * Which managed fields would this edit change? Pure. A value equal to the
 * current one is not a change (the app's edit form always sends both).
 * @param {object} cur the listing @param {{price?: any, quantity?: any, quantityAvailable?: any}} next
 * @param {{keepPrices: boolean}} [managed] managedByShopify's answer
 * @return {string[]} subset of ["price", "quantity"]
 */
function changedManagedFields(cur, next, managed) {
  const priceToo = !managed || managed.keepPrices === true;
  const out = [];
  if (priceToo && next.price !== undefined && next.price !== null && !sameNumber(next.price, cur.ask)) out.push("price");
  const qtyChanged = next.quantity !== undefined && next.quantity !== null && !sameNumber(next.quantity, cur.quantity);
  if (qtyChanged || (next.quantityAvailable !== undefined && next.quantityAvailable !== null)) out.push("quantity");
  return out;
}

module.exports = {managedByShopify, changedManagedFields, MESSAGE, QUANTITY_MESSAGE, messageFor, LOCKED_ITEM_STATES, LOCKED_CONNECTION_STATUSES};

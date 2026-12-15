"use strict";
// Checkout stock check (2026-12-11): is this Shopify-synced listing still in
// stock on Shopify RIGHT NOW? Called by shopifyStockCheck (fixed egress IP) on
// behalf of checkout, before any payment exists. Read-only: one Admin API read,
// no writes anywhere. It knows nothing about the buyer, the order or the payment.
//
// Answers: {state: "ok"|"gone"|"skip"|"error", available?, why?}
//   ok    Shopify has enough units           gone  Shopify has too few (or the product is off sale)
//   skip  not a Shopify-synced listing       error could not tell (the caller lets the sale go ahead)

const shopApi = require("./shopApi");
const {connectionUsable} = require("./importer");

/** Pure. `unsynced` = TeeBox units sold but not yet taken off Shopify. */
function verdict(s, {quantity = 1, unsynced = 0} = {}) {
  if (!s || !s.exists) return {state: "gone", why: "shopify_removed"};
  if (s.productStatus !== "ACTIVE") return {state: "gone", why: "shopify_not_active"};
  if (s.available == null) return {state: "gone", why: "shopify_not_stocked"};
  if (s.continueSelling || !s.tracked) return {state: "ok", available: s.available};
  const left = s.available - Math.max(0, unsynced);
  return left >= Math.max(1, quantity) ? {state: "ok", available: left} : {state: "gone", why: "shopify_sold_out", available: left};
}

async function check(deps, {listingId, quantity}) {
  if (typeof listingId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(listingId)) return {state: "skip", why: "bad_id"};
  const link = await deps.db.doc(`shopifyLinks/${listingId}`).get();
  if (!link.exists) return {state: "skip", why: "not_synced"};
  const {itemId, shopDomain} = link.data();
  try {
    const [cfg, conn, app, is, lsnap] = await Promise.all([deps.db.doc("config/shopifySync").get(),
      deps.db.doc(`shopifyConnections/${shopDomain}`).get(), deps.db.doc(`shopifyApps/${shopDomain}`).get(),
      deps.db.doc(`shopifyItems/${itemId}`).get(), require("../listingVault").get(deps.db, listingId)]);
    const ctx = {cfg: cfg.exists ? cfg.data() : undefined, connection: conn.exists ? conn.data() : null, app: app.exists ? app.data() : null};
    const item = is.exists ? is.data() : null;
    if (!item || item.listingId !== listingId) return {state: "skip", why: "not_synced"};
    if (!connectionUsable(ctx, deps.flags)) return {state: "error", why: "sync_unavailable"};
    const s = await shopApi.itemState(deps, {shop: shopDomain, locationGid: ctx.connection.locationGid, inventoryItemGid: item.inventoryItemGid});
    const sold = Math.max(0, Number(lsnap.exists && lsnap.data().quantitySold) || 0);
    return verdict(s, {quantity: Math.max(1, Math.trunc(Number(quantity) || 1)), unsynced: sold - Math.max(0, Number(item.teeboxSoldSynced) || 0)});
  } catch (e) {
    return {state: "error", why: String((e && e.code) || "shopify_error").slice(0, 60)};
  }
}

module.exports = {check, verdict};

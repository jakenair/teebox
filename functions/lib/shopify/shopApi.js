"use strict";
// Shopify Admin GraphQL calls for phases 2 to 4, with a usable token. Every
// query and mutation shape lives here, each marked where it is unverified.
// `deps.fetch` is injected; nothing runs at import time.
//
// What TeeBox ever WRITES to Shopify: inventoryAdjustQuantities with a
// NEGATIVE delta after a TeeBox sale, its own webhook subscriptions (create,
// and delete on account deletion), and appUninstall (its own access, on
// account deletion).
// Never products, prices, photos, orders, customers, or a stock increase.

const config = require("./config");
const oauth = require("./oauth");
const {adminGraphql, postTokenRequest} = require("./adminClient");
const {getAccessToken, authFailureUpdate, TokenError} = require("./tokenRefresh");
const {numericId} = require("./docs");

async function appFor(deps, shop) {
  const s = await deps.db.doc(`shopifyApps/${shop}`).get();
  if (!s.exists) throw new oauth.ShopifyError("not_available", "No registry row.", 404);
  return s.data();
}

/**
 * A usable access token for the shop (refreshing under the lease when due).
 * A refresh that Shopify refuses counts towards needs_reauth (design 2.9).
 */
async function shopToken(deps, shop) {
  try {
    const tok = await getAccessToken({db: deps.db, keyring: deps.keyring(), shop, holder: deps.holder || "worker", nowMs: deps.now,
      sleep: deps.sleep, refresh: async ({refreshToken}) => {
        const app = await appFor(deps, shop);
        const secret = await deps.getAppSecret(app.secretName);
        const json = await postTokenRequest(deps.fetch, oauth.refreshTokenRequest({shop, clientId: app.clientId, clientSecret: secret, refreshToken}));
        return oauth.parseTokenResponse(json, deps.now());
      }});
    return tok;
  } catch (e) {
    if (e instanceof TokenError && (e.code === "refresh_invalid" || e.code === "needs_reauth")) await noteAuthFailure(deps, shop);
    throw e;
  }
}

async function noteAuthFailure(deps, shop) {
  const ref = deps.db.doc(`shopifyConnections/${shop}`);
  await deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) return;
    const u = authFailureUpdate(s.data(), deps.now(), false);
    tx.update(ref, {consecutiveAuthFailures: u.consecutiveAuthFailures, firstAuthFailureAt: u.firstAuthFailureAt,
      ...(u.needsReauth && s.data().status === "active" ? {status: "needs_reauth", needsReauthAt: deps.serverNow()} : {}),
      updatedAt: deps.serverNow()});
  }).catch(() => {});
}

async function gql(deps, shop, query, variables) {
  const token = await shopToken(deps, shop);
  const r = await adminGraphql({fetch: deps.fetch, shop, accessToken: token, query, variables});
  if (r.fellForward && deps.log) deps.log.warn("shopify: API version fell forward", {shop, used: r.apiVersionUsed});
  return r.data;
}

// ---------------------------------------------------------------- products (phase 2)

// NEEDS A DEV-STORE TEST: query cost. 4 products x (10 media + 50 variants x
// (1 media + inventory level)) is estimated under the 1,000-point cap. A product
// with more than 50 variants is imported in part and flagged (variantsTruncated).
const PRODUCTS_PAGE = 4;
const VARIANTS_PER_PRODUCT = 50;
const PRODUCTS_QUERY = `query TeeBoxProducts($first: Int!, $after: String, $loc: ID!) {
  products(first: $first, after: $after, sortKey: ID) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id handle title vendor productType tags status descriptionHtml description updatedAt isGiftCard requiresSellingPlan
      category { name }
      media(first: 10) { nodes { mediaContentType ... on MediaImage { image { url } } } }
      variants(first: ${VARIANTS_PER_PRODUCT}) {
        pageInfo { hasNextPage }
        nodes {
          id title price sku inventoryPolicy
          selectedOptions { name value }
          media(first: 1) { nodes { mediaContentType ... on MediaImage { image { url } } } }
          inventoryItem { id tracked requiresShipping
            inventoryLevel(locationId: $loc) { quantities(names: ["available"]) { name quantity } } }
        }
      }
    }
  }
}`;

async function productsPage(deps, {shop, locationGid, after}) {
  const d = await gql(deps, shop, PRODUCTS_QUERY, {first: PRODUCTS_PAGE, after: after || null, loc: locationGid});
  const p = d.products || {};
  return {products: Array.isArray(p.nodes) ? p.nodes : [], hasNextPage: !!(p.pageInfo && p.pageInfo.hasNextPage),
    endCursor: (p.pageInfo && p.pageInfo.endCursor) || null};
}

// ---------------------------------------------------------------- one item, fresh (phases 3 and 4)

// NEEDS A DEV-STORE TEST: InventoryItem.variant and inventoryLevel(locationId:)
// as written here (design 9.10).
const ITEM_STATE_QUERY = `query TeeBoxItemState($id: ID!, $loc: ID!) {
  inventoryItem(id: $id) {
    id tracked requiresShipping
    inventoryLevel(locationId: $loc) { quantities(names: ["available"]) { name quantity } }
    variant { id price inventoryPolicy product { id status } }
  }
}`;

/**
 * The truth for one item right now. `exists: false` when Shopify no longer has
 * the item or its product. Never derived from a webhook body (design 4.1 rule 1).
 */
async function itemState(deps, {shop, locationGid, inventoryItemGid}) {
  const d = await gql(deps, shop, ITEM_STATE_QUERY, {id: inventoryItemGid, loc: locationGid});
  return parseItemState(d);
}

function parseItemState(d) {
  const it = d && d.inventoryItem;
  if (!it || !it.variant || !it.variant.product) return {exists: false};
  const lvl = it.inventoryLevel;
  const q = lvl && Array.isArray(lvl.quantities) ? lvl.quantities.find((x) => x && x.name === "available") : null;
  const available = q && Number.isFinite(Number(q.quantity)) ? Math.trunc(Number(q.quantity)) : null;
  const raw = String(it.variant.price == null ? "" : (typeof it.variant.price === "object" ? it.variant.price.amount : it.variant.price));
  return {
    exists: true,
    available, // null: not stocked at the synced location
    tracked: it.tracked === true,
    requiresShipping: it.requiresShipping !== false,
    continueSelling: String(it.variant.inventoryPolicy || "").toUpperCase() === "CONTINUE",
    productStatus: String(it.variant.product.status || "").toUpperCase(),
    price: /^\d+(\.\d+)?$/.test(raw) ? (Math.round(Number(raw) * 100) / 100).toFixed(2) : null,
  };
}

// ---------------------------------------------------------------- the stock decrement (phase 4)

// NEEDS A DEV-STORE TEST (design 9.5): the allowed `reason` values, whether
// changeFromQuantity is accepted on adjust and acts as a compare-and-set, the
// error code when it is stale, and the @idempotent directive taking a variable.
const ADJUST_MUTATION = `mutation TeeBoxSold($input: InventoryAdjustQuantitiesInput!, $key: String!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
    inventoryAdjustmentGroup { id }
    userErrors { field message code }
  }
}`;

/** The mutation's input. Pure. Always a decrease. */
function adjustInput({inventoryItemGid, locationGid, units, changeFrom, listingId}) {
  if (!Number.isInteger(units) || units <= 0) throw new Error("units must be a positive whole number");
  return {
    reason: "correction",
    name: "available",
    referenceDocumentUri: `https://teeboxmarket.com/?listing=${encodeURIComponent(listingId)}`,
    changes: [{delta: -units, inventoryItemId: inventoryItemGid, locationId: locationGid, changeFromQuantity: changeFrom}],
  };
}

/**
 * The idempotency key for "this listing's sold count reached N" (design 4.3).
 * `epoch` (2026-12-11) counts how many times the sold count has gone DOWN (a
 * refund); without it the count reaching N a second time would reuse the key
 * and Shopify would skip the decrease.
 */
function adjustKey(listingId, quantitySold, epoch) {
  const e = Math.max(0, Math.trunc(Number(epoch) || 0));
  return `teebox-${listingId}-sold-${quantitySold}` + (e ? `-e${e}` : "");
}

// 2026-12-11 (founder): the ONE increase TeeBox ever writes. After a confirmed
// double sale the TeeBox order is refunded, so the units TeeBox took off
// Shopify for that order are put back (never more than it took, at most
// MAX_RESTORE_UNITS, once per incident by idempotency key).
const MAX_RESTORE_UNITS = 5;
function restoreInput({inventoryItemGid, locationGid, units, changeFrom, listingId}) {
  if (!Number.isInteger(units) || units <= 0 || units > MAX_RESTORE_UNITS) throw new Error("restore units out of range");
  return {
    reason: "correction",
    name: "available",
    referenceDocumentUri: `https://teeboxmarket.com/?listing=${encodeURIComponent(listingId)}`,
    changes: [{delta: units, inventoryItemId: inventoryItemGid, locationId: locationGid, changeFromQuantity: changeFrom}],
  };
}
function restoreKey(incidentId) { return `teebox-undo-${incidentId}`; }

// A refunded or cancelled TeeBox order puts its units back on Shopify.
// Separate from the double-sale undo above: keyed by order, and allowed up to
// the listing quantity cap (99) rather than the double-sale cap of 5.
const MAX_RESTOCK_UNITS = 99;
function restockInput({inventoryItemGid, locationGid, units, changeFrom, listingId}) {
  if (!Number.isInteger(units) || units <= 0 || units > MAX_RESTOCK_UNITS) throw new Error("restock units out of range");
  return {
    reason: "correction",
    name: "available",
    referenceDocumentUri: `https://teeboxmarket.com/?listing=${encodeURIComponent(listingId)}`,
    changes: [{delta: units, inventoryItemId: inventoryItemGid, locationId: locationGid, changeFromQuantity: changeFrom}],
  };
}
function restockKey(orderId) { return `teebox-restock-${orderId}`; }

/** Put back the units of one refunded TeeBox order. Same idempotency key on every retry. */
async function restockOrder(deps, {shop, inventoryItemGid, locationGid, units, changeFrom, listingId, orderId}) {
  const d = await gql(deps, shop, ADJUST_MUTATION, {input: restockInput({inventoryItemGid, locationGid, units, changeFrom, listingId}),
    key: restockKey(orderId)});
  return parseAdjust(d);
}

/** Put back units TeeBox took off for a refunded double sale. @return {{ok: true}|{ok: false, stale: boolean, code: string|null}} */
async function restoreStock(deps, {shop, inventoryItemGid, locationGid, units, changeFrom, listingId, incidentId}) {
  const d = await gql(deps, shop, ADJUST_MUTATION, {input: restoreInput({inventoryItemGid, locationGid, units, changeFrom, listingId}),
    key: restoreKey(incidentId)});
  return parseAdjust(d);
}

/** @return {{ok: true}|{ok: false, stale: boolean, code: string|null}} */
async function decrementStock(deps, {shop, inventoryItemGid, locationGid, units, changeFrom, listingId, quantitySold, epoch}) {
  const d = await gql(deps, shop, ADJUST_MUTATION, {input: adjustInput({inventoryItemGid, locationGid, units, changeFrom, listingId}),
    key: adjustKey(listingId, quantitySold, epoch)});
  return parseAdjust(d);
}

function parseAdjust(d) {
  const r = d && d.inventoryAdjustQuantities;
  const errs = r && Array.isArray(r.userErrors) ? r.userErrors : [];
  if (r && r.inventoryAdjustmentGroup && !errs.length) return {ok: true};
  const code = errs[0] && errs[0].code ? String(errs[0].code) : null;
  // Assumed (open question): a stale changeFromQuantity reports a *_STALE code.
  return {ok: false, stale: !!code && /STALE/.test(code), code};
}

// ---------------------------------------------------------------- webhook subscriptions (phase 3)

const SYNC_TOPICS = ["INVENTORY_LEVELS_UPDATE", "PRODUCTS_UPDATE", "PRODUCTS_DELETE", "SHOP_UPDATE"];

// NEEDS A DEV-STORE TEST: the input field for the address (`uri` per the
// design's reading of 2026-10; older versions used `callbackUrl`).
const SUBSCRIBE_MUTATION = `mutation TeeBoxSubscribe($topic: WebhookSubscriptionTopic!, $uri: String!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: {uri: $uri}) {
    webhookSubscription { id topic }
    userErrors { field message }
  }
}`;
const SUBSCRIPTIONS_QUERY = `query TeeBoxSubscriptions {
  webhookSubscriptions(first: 50) { nodes { id topic uri } }
}`;

/** Read-only list of our webhook subscriptions on the shop. @return {Promise<object>} {topic: gid} */
async function listSubscriptions(deps, shop) {
  const d = await gql(deps, shop, SUBSCRIPTIONS_QUERY, {});
  const have = {};
  for (const n of (d.webhookSubscriptions && d.webhookSubscriptions.nodes) || []) {
    if (n && n.uri === config.WEBHOOK_URL) have[n.topic] = n.id;
  }
  return have;
}

/** Create any of the sync subscriptions that are missing. @return {object} {topic: gid} */
async function ensureSubscriptions(deps, shop) {
  const d = await gql(deps, shop, SUBSCRIPTIONS_QUERY, {});
  const have = {};
  for (const n of (d.webhookSubscriptions && d.webhookSubscriptions.nodes) || []) {
    if (n && n.uri === config.WEBHOOK_URL) have[n.topic] = n.id;
  }
  const created = [];
  for (const topic of SYNC_TOPICS) {
    if (have[topic]) continue;
    const r = await gql(deps, shop, SUBSCRIBE_MUTATION, {topic, uri: config.WEBHOOK_URL});
    const w = r.webhookSubscriptionCreate || {};
    if (w.webhookSubscription && w.webhookSubscription.id) { have[topic] = w.webhookSubscription.id; created.push(topic); }
  }
  return {subscriptions: have, created};
}

// ---------------------------------------------------------------- revoke (account deletion)

// webhookSubscriptionDelete(id: ID!) -> {deletedWebhookSubscriptionId, userErrors}
// (shopify.dev admin-graphql 2026-10). Only the calling app's subscriptions are
// listed and deletable.
const UNSUBSCRIBE_MUTATION = `mutation TeeBoxUnsubscribe($id: ID!) {
  webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { field message } }
}`;
// appUninstall: "Apps use this mutation to uninstall themselves
// programmatically" (no arguments; uninstalls only the calling app; the
// token stops working). NEEDS A DEV-STORE TEST: whether Shopify then sends
// app/uninstalled to us (harmless either way: onUninstall finds no connection
// or an already-ended shop).
const UNINSTALL_MUTATION = `mutation TeeBoxUninstall {
  appUninstall { app { id } userErrors { field message } }
}`;

/** Delete every webhook subscription of ours on the shop. @return {{deleted: number, failed: number}} */
async function removeSubscriptions(deps, shop) {
  const d = await gql(deps, shop, SUBSCRIPTIONS_QUERY, {});
  let deleted = 0; let failed = 0;
  for (const n of (d.webhookSubscriptions && d.webhookSubscriptions.nodes) || []) {
    if (!n || !n.id) continue;
    try {
      const r = await gql(deps, shop, UNSUBSCRIBE_MUTATION, {id: n.id});
      const w = r.webhookSubscriptionDelete || {};
      if (w.deletedWebhookSubscriptionId && !(w.userErrors || []).length) deleted++; else failed++;
    } catch (_e) { failed++; }
  }
  return {deleted, failed};
}

/** Revoke our access: the app uninstalls itself from the shop. @return {{ok: boolean}} */
async function uninstallApp(deps, shop) {
  const d = await gql(deps, shop, UNINSTALL_MUTATION, {});
  const u = d.appUninstall || {};
  return {ok: !(u.userErrors || []).length && !!u.app};
}

/** gid for a webhook body id. */
const gid = (type, id) => (/^\d{1,20}$/.test(String(id)) ? `gid://shopify/${type}/${id}` : null);

module.exports = {shopToken, gql, PRODUCTS_PAGE, VARIANTS_PER_PRODUCT, PRODUCTS_QUERY, productsPage, ITEM_STATE_QUERY, itemState,
  parseItemState, ADJUST_MUTATION, adjustInput, adjustKey, decrementStock, parseAdjust, restoreInput, restoreKey, restoreStock, MAX_RESTORE_UNITS, restockInput, restockKey, restockOrder, MAX_RESTOCK_UNITS, SYNC_TOPICS, listSubscriptions, ensureSubscriptions, gid,
  numericId, removeSubscriptions, uninstallApp, UNSUBSCRIBE_MUTATION, UNINSTALL_MUTATION};

"use strict";
// The only code that talks to Shopify over the network, with `fetch` passed in
// (tests pass a fake; nothing here runs at import time). GraphQL Admin API
// only (REST is legacy, design 1.5). Phase 1 uses two calls: the token
// endpoint and one read of the shop's name, currency and locations.
//
// Never log a request body, a response body or a header from these calls:
// they carry the client secret or tokens.

const {API_VERSION} = require("./config");
const {requireShop, ShopifyError} = require("./oauth");

const TIMEOUT_MS = 10000;

/** Send a token request built by oauth.accessTokenRequest / refreshTokenRequest. */
async function postTokenRequest(fetch, req, timeoutMs = TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(req.url, {method: "POST", headers: req.headers, body: req.body, redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)});
  } catch (_e) {
    const err = new ShopifyError("token_endpoint_unreachable", "Couldn't reach Shopify.", 502);
    err.body = null;
    throw err;
  }
  let json = null;
  try { json = await res.json(); } catch (_e) { json = null; }
  if (!res.ok) {
    // Keep only the OAuth error code: the body may echo what was sent.
    const err = new ShopifyError("token_request_failed", "Shopify refused the token request.", 502);
    err.status = res.status;
    err.body = {error: json && typeof json.error === "string" ? json.error.slice(0, 60) : null};
    throw err;
  }
  return json;
}

/**
 * Is this a throttled response? OPEN QUESTION (design 9.4, NEEDS A DEV-STORE
 * TEST): Shopify's docs did not state the throttled GraphQL response's status
 * and error code. Assumed: HTTP 429, or 200 with errors[].extensions.code
 * "THROTTLED".
 */
function isThrottled(status, json) {
  if (status === 429) return true;
  const errs = json && Array.isArray(json.errors) ? json.errors : [];
  return errs.some((e) => e && e.extensions && e.extensions.code === "THROTTLED");
}

/** One GraphQL Admin API call. */
async function adminGraphql({fetch, shop, accessToken, query, variables, timeoutMs = TIMEOUT_MS}) {
  const s = requireShop(shop);
  let res;
  try {
    res = await fetch(`https://${s}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: {"Content-Type": "application/json", "Accept": "application/json", "X-Shopify-Access-Token": accessToken},
      body: JSON.stringify({query, variables: variables || {}}),
    });
  } catch (_e) {
    throw new ShopifyError("shopify_unreachable", "Couldn't reach Shopify.", 502);
  }
  let json = null;
  try { json = await res.json(); } catch (_e) { json = null; }
  if (isThrottled(res.status, json)) throw new ShopifyError("throttled", "Shopify asked us to slow down.", 503);
  if (res.status === 401) throw new ShopifyError("unauthorized", "Shopify refused the access token.", 502);
  // A 403 is treated as an IP allowlist problem (design 2.7): it alerts the
  // owner, it does not count against the seller's connection.
  if (res.status === 403) throw new ShopifyError("forbidden", "Shopify refused the request (check the IP allowlist).", 502);
  if (res.status >= 500 || !res.ok) throw new ShopifyError("shopify_unavailable", "Shopify had a problem.", 502);
  if (!json || (Array.isArray(json.errors) && json.errors.length)) {
    throw new ShopifyError("graphql_error", "Shopify couldn't answer the query.", 502);
  }
  const used = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-shopify-api-version") : null;
  return {data: json.data || {}, extensions: json.extensions || null, apiVersionUsed: used || null,
    fellForward: !!(used && used !== API_VERSION)};
}

// NEEDS A DEV-STORE TEST: that `shop` needs no extra scope and that
// `locations(first:)` with `isActive` works under read_locations at 2026-10
// (design 9.8).
const SHOP_INFO_QUERY = `query TeeBoxShopInfo {
  shop { id name currencyCode }
  locations(first: 10) { nodes { id name isActive } }
}`;

function parseShopInfo(data) {
  const shop = (data && data.shop) || {};
  const locs = data && data.locations && Array.isArray(data.locations.nodes) ? data.locations.nodes : [];
  return {shopGid: String(shop.id || ""), shopName: String(shop.name || "").slice(0, 120),
    currency: String(shop.currencyCode || "").toUpperCase(),
    locations: locs.map((l) => ({id: String(l.id || ""), name: String(l.name || "").slice(0, 120), isActive: l.isActive !== false}))};
}

module.exports = {TIMEOUT_MS, postTokenRequest, isThrottled, adminGraphql, SHOP_INFO_QUERY, parseShopInfo};

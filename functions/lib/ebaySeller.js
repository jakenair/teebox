"use strict";
// eBay seller connection (2026-12-10, Jake-approved Phase 1). A seller grants READ-ONLY consent
// (authorization-code grant, scope sell.listing.read only: no orders, no buyer data, no write calls), and we
// read his own listings through eBay's GraphQL Listing API (sellerListingSearch: activeListings / endedListings).
// Verified against developer.ebay.com on 2026-12-10 (spec listing.graphqls):
//   - sellerListingSearch needs sell.listing.read OR sell.listing; "Users may only retrieve their own listings."
//   - endedListings filters: endAtRange / modifiedAtRange / startAtRange {startAt, endAt}
//   - consent: auth.ebay.com/oauth2/authorize (redirect_uri = the app's RuName); tokens: /identity/v1/oauth2/token;
//     access token ~2 h, refresh token ~18 months; a refresh may ask only for scopes granted at consent.
// NOT yet proven with a real token (first dry run proves or fails it loudly): the GraphQL host/path and headers.
// Both are overridable from opsFlags/baygolfEbayPoll without a deploy.
// Nothing here ever logs or returns a token in an error message.
const AUTH = "https://auth.ebay.com/oauth2/authorize";
const TOKEN = "https://api.ebay.com/identity/v1/oauth2/token";
const GRAPHQL = "https://api.ebay.com/graphql";
const SCOPES = ["https://api.ebay.com/oauth/api_scope/sell.listing.read"];

class EbayAuthError extends Error { constructor(m) { super(m); this.name = "EbayAuthError"; this.auth = true; } }

function consentUrl({appId, ruName, state, scopes = SCOPES}) {
  const q = new URLSearchParams({client_id: appId, redirect_uri: ruName, response_type: "code", scope: scopes.join(" "), state, prompt: "login"});
  return AUTH + "?" + q.toString();
}

async function tokenCall({appId, certId, fetchImpl = fetch, timeoutMs = 10000}, form) {
  const r = await fetchImpl(TOKEN, {method: "POST", signal: AbortSignal.timeout(timeoutMs),
    headers: {"Content-Type": "application/x-www-form-urlencoded", "Authorization": "Basic " + Buffer.from(appId + ":" + certId).toString("base64")},
    body: new URLSearchParams(form).toString()});
  let j = {};
  try { j = await r.json(); } catch (_e) { /* not JSON */ }
  if (!r.ok) {
    // eBay's error names only (invalid_grant, invalid_scope, ...); never the request or response body.
    const code = String(j.error || "").replace(/[^a-z_]/gi, "").slice(0, 40);
    const e = (r.status === 400 || r.status === 401) ? new EbayAuthError(`eBay token HTTP ${r.status} ${code}`) : new Error(`eBay token HTTP ${r.status} ${code}`);
    throw e;
  }
  return j;
}

/** Consent code -> {refreshToken, refreshExpiresInSec, accessToken, expiresInSec}. */
async function exchangeCode(keys, {code, ruName}) {
  const j = await tokenCall(keys, {grant_type: "authorization_code", code, redirect_uri: ruName});
  if (!j.refresh_token) throw new Error("eBay returned no refresh token");
  return {refreshToken: j.refresh_token, refreshExpiresInSec: Number(j.refresh_token_expires_in) || null, accessToken: j.access_token, expiresInSec: Number(j.expires_in) || 7200};
}

/** Refresh token -> short-lived access token (same read-only scope). */
async function accessToken(keys, refreshToken, scopes = SCOPES) {
  const j = await tokenCall(keys, {grant_type: "refresh_token", refresh_token: refreshToken, scope: scopes.join(" ")});
  if (!j.access_token) throw new EbayAuthError("eBay returned no access token");
  return j.access_token;
}

const Q_ENDED = `query($in: SellerEndedListingSearchInput) { sellerListingSearch { endedListings(searchInput: $in) { __typename
  ... on SellerListings { listings { listingId } pagination { nextCursor totalElements } }
  ... on SellerListingSearchInvalidInput { errorCode errorMessage } } } }`;
const Q_ACTIVE = `query($in: SellerActiveListingSearchInput) { sellerListingSearch { activeListings(searchInput: $in) { __typename
  ... on SellerListings { listings { listingId listing { listingTerms { totalQuantityAvailable } } } pagination { nextCursor totalElements } }
  ... on SellerListingSearchInvalidInput { errorCode errorMessage } } } }`;

async function gql({token, fetchImpl = fetch, endpoint = GRAPHQL, timeoutMs = 20000}, query, variables) {
  const r = await fetchImpl(endpoint, {method: "POST", signal: AbortSignal.timeout(timeoutMs),
    headers: {"Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + token, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US"},
    body: JSON.stringify({query, variables})});
  if (r.status === 401 || r.status === 403) throw new EbayAuthError("eBay listing API HTTP " + r.status);
  if (!r.ok) throw new Error("eBay listing API HTTP " + r.status);
  const j = await r.json();
  if (j.errors && j.errors.length) throw new Error("eBay listing API error: " + String(j.errors[0].message || "").slice(0, 160));
  return j.data;
}

/** Pages one of the two searches to the end. @return {Promise<{items: Array<{id: string, qty: number|null}>, total: number|null, calls: number}>} */
async function searchAll(ctx, kind, filters, {pageSize = 100, maxPages = 60} = {}) {
  const field = kind === "ended" ? "endedListings" : "activeListings";
  const items = []; let cursor = null; let total = null; let calls = 0;
  for (let p = 0; p < maxPages; p++) {
    const input = {pagination: cursor ? {pageCursor: cursor} : {maxPageSize: pageSize}};
    if (filters) input.filters = filters;
    const data = await gql(ctx, kind === "ended" ? Q_ENDED : Q_ACTIVE, {in: input});
    calls++;
    const res = data && data.sellerListingSearch && data.sellerListingSearch[field];
    if (!res) throw new Error("eBay listing API: empty result");
    if (res.__typename !== "SellerListings") throw new Error("eBay listing API rejected the search: " + String(res.errorCode || res.__typename).slice(0, 80));
    for (const l of res.listings || []) {
      const q = l.listing && l.listing.listingTerms ? l.listing.listingTerms.totalQuantityAvailable : null;
      items.push({id: String(l.listingId), qty: Number.isFinite(q) ? q : null});
    }
    const pg = res.pagination || {};
    if (Number.isFinite(pg.totalElements)) total = pg.totalElements;
    cursor = pg.nextCursor || null;
    if (!cursor) return {items, total, calls};
  }
  throw new Error("eBay listing API: more than " + maxPages + " pages");
}

const iso = (ms) => new Date(ms).toISOString();
/** Listings of this seller that ENDED (sold out, ended by him, expired) between two times. */
const endedBetween = (ctx, fromMs, toMs) => searchAll(ctx, "ended", {endAtRange: {startAt: iso(fromMs), endAt: iso(toMs)}});
/** Every active listing of this seller, with its remaining quantity. */
const allActive = (ctx) => searchAll(ctx, "active", null);

module.exports = {consentUrl, exchangeCode, accessToken, endedBetween, allActive, searchAll, EbayAuthError, SCOPES, GRAPHQL};

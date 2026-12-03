"use strict";
// Shopify OAuth (authorization code grant, expiring offline tokens). Pure:
// builds URLs and request bodies and checks signatures; the caller does the I/O.
// Source: https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/authorization-code-grant
// and .../offline-access-tokens (read 2026-12-02, design section 1.2).
//
// No secret is ever logged or returned. Errors name what failed, never a value.

const crypto = require("node:crypto");
const {SCOPES, STATE_TTL_MS, REQUEST_SKEW_MS} = require("./config");

// Anchored at both ends (design 1.2). No trimming: whitespace is refused.
const SHOP_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;

class ShopifyError extends Error {
  constructor(code, message, status) {
    super(message || code);
    this.code = code;
    this.status = status || 400;
  }
}

/** The shop's myshopify.com domain in lower case, or null if it isn't one. */
function normalizeShop(shop) {
  if (typeof shop !== "string" || shop.length > 255) return null;
  if (!SHOP_RE.test(shop)) return null;
  return shop.toLowerCase();
}

function requireShop(shop) {
  const s = normalizeShop(shop);
  if (!s) throw new ShopifyError("bad_shop", "That isn't a myshopify.com shop address.");
  return s;
}

/** https://{shop}/admin/oauth/authorize?... (offline token: no per-user grant option). */
function buildAuthorizeUrl({shop, clientId, redirectUri, state, scopes = SCOPES}) {
  const s = requireShop(shop);
  if (!clientId || !redirectUri || !state) throw new ShopifyError("bad_authorize_input", "Missing an authorize parameter.");
  const q = new URLSearchParams({client_id: String(clientId), scope: scopes.join(","),
    redirect_uri: String(redirectUri), state: String(state)});
  return `https://${s}/admin/oauth/authorize?${q.toString()}`;
}

/** Query pairs from a raw query string (no leading "?") or a plain object. */
function queryPairs(query) {
  if (typeof query === "string") return [...new URLSearchParams(query.replace(/^\?/, "")).entries()];
  return Object.entries(query || {}).flatMap(([k, v]) =>
    (Array.isArray(v) ? v.map((x) => [k, String(x)]) : [[k, v == null ? "" : String(v)]]));
}

/**
 * The message Shopify signs: every parameter except hmac (and the legacy
 * signature), sorted by name, URL-encoded as name=value joined by "&".
 * Encoding follows Shopify's own JS library (URLSearchParams). For the plain
 * values in Shopify's documented example this equals the raw query string.
 * NEEDS A DEV-STORE TEST: a value with reserved characters (the base64 `host`
 * parameter can end in "=") must verify against a real Shopify request.
 */
function signedMessage(query) {
  const pairs = queryPairs(query).filter(([k]) => k !== "hmac" && k !== "signature");
  pairs.sort(([a], [b]) => a.localeCompare(b));
  return new URLSearchParams(pairs).toString();
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !/^[0-9a-f]+$/i.test(a) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), "hex"), Buffer.from(b.toLowerCase(), "hex"));
}

/** Verify the hmac on an OAuth request (App URL start or redirect callback). Constant-time. */
function verifyQueryHmac(query, secret) {
  if (!secret) return false;
  const pairs = queryPairs(query);
  const given = pairs.filter(([k]) => k === "hmac");
  if (given.length !== 1) return false;
  const expected = crypto.createHmac("sha256", String(secret)).update(signedMessage(query)).digest("hex");
  return safeEqualHex(given[0][1], expected);
}

/** One query value, refusing repeats (a repeated shop/state is an attack, not a typo). */
function single(query, name) {
  const v = queryPairs(query).filter(([k]) => k === name);
  return v.length === 1 ? v[0][1] : null;
}

/** Is the signed request's timestamp (seconds) within the allowed skew? */
function timestampFresh(tsSeconds, nowMs) {
  const t = Number(tsSeconds);
  if (!Number.isFinite(t) || t <= 0) return false;
  return Math.abs(nowMs - t * 1000) <= REQUEST_SKEW_MS;
}

/**
 * What arrived at the App URL. OPEN QUESTION (design 9.1, NEEDS A DEV-STORE
 * TEST): what Shopify sends to the App URL of a non-embedded, dashboard-made
 * app after a custom-distribution install link. Assumed: a signed request with
 * shop, timestamp and hmac (and maybe host). Anything else is refused, so a
 * TeeBox-started authorize URL is never offered to an unsigned visitor.
 * @return {{kind: "shopify_signed", shop: string}|{kind: "refused", why: string}}
 */
function classifyStartRequest(query) {
  const shop = normalizeShop(single(query, "shop"));
  if (!shop) return {kind: "refused", why: "bad_shop"};
  if (!single(query, "hmac") || !single(query, "timestamp")) return {kind: "refused", why: "unsigned"};
  return {kind: "shopify_signed", shop};
}

/** A fresh OAuth state. Only its SHA-256 is stored (shopifyOAuthStates/{hash}). */
function createState({shop, nowMs, randomBytes = crypto.randomBytes}) {
  const s = requireShop(shop);
  const state = randomBytes(32).toString("base64url");
  return {state, hash: hashValue(state), record: {shop: s, createdAtMs: nowMs, expiresAtMs: nowMs + STATE_TTL_MS, used: false}};
}

function hashValue(v) { return crypto.createHash("sha256").update(String(v)).digest("hex"); }

/** Why a stored state can't be used for this callback, or null. Single use is the caller's transaction. */
function stateProblem(record, {shop, nowMs}) {
  if (!record) return "unknown_state";
  if (record.used === true) return "state_used";
  if (!(Number(record.expiresAtMs) > nowMs)) return "state_expired";
  if (record.shop !== shop) return "state_shop_mismatch";
  return null;
}

/** A one-time claim code for the Connected tools page. Only its hash is stored. */
function createClaimCode(randomBytes = crypto.randomBytes) {
  const code = randomBytes(24).toString("base64url");
  return {code, hash: hashValue(code)};
}

const CLAIM_CODE_RE = /^[A-Za-z0-9_-]{32}$/;

/** POST https://{shop}/admin/oauth/access_token with expiring=1 (form encoded). */
function accessTokenRequest({shop, clientId, clientSecret, code}) {
  const s = requireShop(shop);
  if (!code || typeof code !== "string" || code.length > 512) throw new ShopifyError("bad_code", "Missing authorization code.");
  return {url: `https://${s}/admin/oauth/access_token`, method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
    body: new URLSearchParams({client_id: String(clientId), client_secret: String(clientSecret), code, expiring: "1"}).toString()};
}

/** The refresh request: same endpoint, grant_type=refresh_token. */
function refreshTokenRequest({shop, clientId, clientSecret, refreshToken}) {
  const s = requireShop(shop);
  if (!refreshToken) throw new ShopifyError("no_refresh_token", "No refresh token.");
  return {url: `https://${s}/admin/oauth/access_token`, method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
    body: new URLSearchParams({client_id: String(clientId), client_secret: String(clientSecret),
      grant_type: "refresh_token", refresh_token: String(refreshToken)}).toString()};
}

/**
 * Parse a token response. Expiring tokens are mandatory (owner decision): a
 * response without expires_in and refresh_token is refused, never stored as a
 * non-expiring token.
 */
function parseTokenResponse(json, nowMs) {
  const j = json && typeof json === "object" ? json : {};
  const expiresIn = Number(j.expires_in);
  const refreshIn = Number(j.refresh_token_expires_in);
  if (typeof j.access_token !== "string" || !j.access_token) throw new ShopifyError("token_missing", "Shopify sent no access token.", 502);
  if (typeof j.refresh_token !== "string" || !j.refresh_token || !(expiresIn > 0)) {
    throw new ShopifyError("token_not_expiring", "Shopify sent a non-expiring token; refused.", 502);
  }
  return {
    accessToken: j.access_token,
    accessTokenExpiresAtMs: nowMs + expiresIn * 1000,
    refreshToken: j.refresh_token,
    // 90 days when issued (design 1.2) if Shopify leaves the field out.
    refreshTokenExpiresAtMs: nowMs + (refreshIn > 0 ? refreshIn : 90 * 86400) * 1000,
    scopes: typeof j.scope === "string" ? j.scope.split(",").map((s) => s.trim()).filter(Boolean) : [],
  };
}

/**
 * Required scopes Shopify did not grant. A write scope also grants read
 * (design 1.3), so write_inventory satisfies read_inventory.
 */
function missingScopes(granted, required = SCOPES) {
  const g = new Set(granted || []);
  return required.filter((s) => !g.has(s) && !(s.startsWith("read_") && g.has("write_" + s.slice(5))));
}

module.exports = {
  SHOP_RE, ShopifyError, normalizeShop, requireShop, buildAuthorizeUrl, signedMessage, verifyQueryHmac, single,
  timestampFresh, classifyStartRequest, createState, stateProblem, hashValue, createClaimCode, CLAIM_CODE_RE,
  accessTokenRequest, refreshTokenRequest, parseTokenResponse, missingScopes, queryPairs,
};

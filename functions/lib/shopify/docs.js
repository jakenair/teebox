"use strict";
// Firestore document shapes for Shopify sync (design 2.4), as builders and
// validators. Pure: times are passed in; `at(ms)` turns milliseconds into
// whatever the caller stores (a Firestore Timestamp in production) and `now`
// is the caller's server-time sentinel.
//
// All collections are server-only (rules default deny). Tokens live ONLY in
// shopifySecrets, sealed (tokenCrypto); assertNoTokens() guards every other doc.

const {normalizeShop} = require("./oauth");
const {API_VERSION, EVENT_TTL_DAYS, CLAIM_TTL_MS} = require("./config");

const APP_STATUSES = ["registered", "installed", "disabled"];
const CONNECTION_STATUSES = ["pending_claim", "active", "paused", "needs_reauth", "blocked", "uninstalled", "disconnected"];
const ITEM_STATES = ["needs_info", "ready", "publishing", "live", "held", "ended", "skipped", "blocked", "error"];
const EVENT_STATUSES = ["received", "queued", "done", "retry", "ignored", "failed", "duplicate"];
const DAY = 86400000;

// Secret Manager secret names a registry row may point at. Anything else is
// refused, so a bad registry row can never make the Shopify code read some
// other TeeBox secret.
const SECRET_NAME_RE = /^shopify-app-[a-z0-9][a-z0-9-]{0,58}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** "example-golf.myshopify.com" -> "example-golf" (used in document ids). */
function shopKey(shopDomain) {
  const s = normalizeShop(shopDomain);
  if (!s) throw new Error("bad shop");
  return s.slice(0, -".myshopify.com".length);
}

/** "gid://shopify/InventoryItem/123" -> "123". */
function numericId(gid) {
  const m = String(gid || "").match(/^gid:\/\/shopify\/[A-Za-z]+\/(\d{1,20})$/);
  return m ? m[1] : null;
}

function itemId(shopDomain, inventoryItemGid) {
  const n = numericId(inventoryItemGid);
  if (!n) throw new Error("bad inventory item id");
  return `${shopKey(shopDomain)}_${n}`;
}

/** Fail loudly if a document meant for a readable place carries a token. */
function assertNoTokens(doc) {
  const walk = (o, path) => {
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      if (/token|secret/i.test(k)) throw new Error(`token-like field ${path}${k} outside shopifySecrets`);
      walk(v, `${path}${k}.`);
    }
  };
  walk(doc, "");
  return doc;
}

/** shopifyApps/{shopDomain}: the registry the owner fills before a shop installs. */
function validateAppRegistry(doc, shopDomain) {
  const d = doc || {};
  const errors = [];
  if (normalizeShop(d.shopDomain) !== shopDomain) errors.push("shopDomain");
  if (!CLIENT_ID_RE.test(String(d.clientId || ""))) errors.push("clientId");
  if (!SECRET_NAME_RE.test(String(d.secretName || ""))) errors.push("secretName");
  if (d.expectedUid != null && !(typeof d.expectedUid === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(d.expectedUid))) errors.push("expectedUid");
  if (!["custom", "public"].includes(d.distribution)) errors.push("distribution");
  if (!APP_STATUSES.includes(d.status)) errors.push("status");
  return {ok: errors.length === 0, errors};
}

/** Shop facts read once at install: {shopGid, shopName, currency, locations[]}. */
function chooseLocation(locations) {
  const active = (Array.isArray(locations) ? locations : []).filter((l) => l && l.id && l.isActive !== false);
  if (active.length === 1) return {locationGid: active[0].id, locationName: String(active[0].name || "").slice(0, 120), blockedReason: null};
  return {locationGid: null, locationName: null, blockedReason: active.length ? "multi_location_choose_one" : "no_location"};
}

/** shopifyConnections/{shopDomain} after OAuth, before a seller claims it. */
function buildPendingConnection({shopDomain, shopInfo, scopes, now}) {
  const info = shopInfo || {};
  const loc = chooseLocation(info.locations);
  const currency = String(info.currency || "").toUpperCase();
  const blockedReason = currency !== "USD" ? "currency_not_usd" : loc.blockedReason;
  return assertNoTokens({
    uid: null, shopDomain, shopGid: String(info.shopGid || ""), shopName: String(info.shopName || "").slice(0, 120),
    currency, status: "pending_claim", blockedReason: blockedReason || null,
    scopes: (scopes || []).slice(0, 20), locationGid: loc.locationGid, locationName: loc.locationName,
    apiVersion: API_VERSION, webhookSubscriptions: {}, consent: null,
    installedAt: now, claimedAt: null, lastWebhookAt: null, lastStockCheckAt: null, lastFullSyncAt: null,
    consecutiveAuthFailures: 0, firstAuthFailureAt: null,
    counts: {needsInfo: 0, ready: 0, live: 0, blocked: 0, ended: 0}, categoryMap: {}, updatedAt: now,
  });
}

/** shopifySecrets/{shopDomain}. `sealed` comes from tokenRefresh.sealedTokenFields. */
function buildSecretsDoc(sealed, now) {
  for (const k of ["accessTokenEnc", "refreshTokenEnc"]) {
    if (typeof sealed[k] !== "string" || !sealed[k].startsWith("stk1.")) throw new Error(`${k} must be sealed`);
  }
  return {accessTokenEnc: sealed.accessTokenEnc, accessTokenExpiresAt: sealed.accessTokenExpiresAt,
    refreshTokenEnc: sealed.refreshTokenEnc, refreshTokenExpiresAt: sealed.refreshTokenExpiresAt,
    keyVersion: sealed.keyVersion, refreshLease: null, updatedAt: now};
}

/** shopifyOAuthStates/{hash}: 10 minutes, single use. */
function buildStateDoc(record, at) {
  return {shop: record.shop, used: false, createdAtMs: record.createdAtMs, expiresAtMs: record.expiresAtMs,
    expireAt: at(record.expiresAtMs)};
}

/** shopifyClaims/{codeHash}: 30 minutes, single use; stores only the hash (the id). */
function buildClaimDoc({shopDomain, nowMs, at}) {
  return {shopDomain, used: false, createdAtMs: nowMs, expiresAtMs: nowMs + CLAIM_TTL_MS, expireAt: at(nowMs + CLAIM_TTL_MS)};
}

function claimProblem(claim, nowMs) {
  if (!claim) return "unknown_claim";
  if (claim.used === true) return "claim_used";
  if (!(Number(claim.expiresAtMs) > nowMs)) return "claim_expired";
  return null;
}

/**
 * shopifyItems/{shopKey}_{inventoryItemId} from one mapped variant
 * (mapping.mapProduct). State: blocked if Shopify-side reasons, else needs_info.
 */
function buildItemDoc(mapped, {shopDomain, uid, now}) {
  if (!numericId(mapped.inventoryItemGid)) throw new Error("item needs an inventory item id");
  return assertNoTokens({
    shopDomain, uid, productGid: mapped.productGid, variantGid: mapped.variantGid, inventoryItemGid: mapped.inventoryItemGid,
    snapshot: mapped.snapshot, mapped: mapped.mapped, draft: {}, suggested: mapped.suggested,
    needsInfo: mapped.needsInfo, notes: mapped.notes,
    validation: {ok: false, errors: []},
    state: mapped.blockedReason ? "blocked" : "needs_info", blockedReason: mapped.blockedReason,
    listingId: null, teeboxSoldSynced: 0, pendingEnd: null, pendingPrice: null, lease: null,
    lastAvailable: mapped.snapshot.available, lastSyncedAt: now, lastError: null, updatedAt: now,
  });
}

/** shopifyLinks/{listingId}: written in the listing's own create transaction (phase 2). */
function buildLinkDoc({shopDomain, itemId: id, uid, now}) {
  return {shopDomain, itemId: id, uid, createdAt: now};
}

/** shopifyEvents/{webhookId}: idempotency record, 14-day TTL. */
function buildEventDoc({webhookId, shopDomain, topic, eventId, triggeredAt, payload, status, nowMs, at, now}) {
  if (!EVENT_STATUSES.includes(status)) throw new Error("bad event status");
  return {shopDomain, topic, eventId: eventId || null, triggeredAt: triggeredAt || null, receivedAt: now,
    payload: payload || {}, status, attempts: 0, lastError: null, webhookId,
    expireAt: at(nowMs + EVENT_TTL_DAYS * DAY)};
}

/** What a seller may see about a connection (never tokens). */
function publicConnection(c) {
  const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : (typeof t === "number" ? t : null));
  return assertNoTokens({shopDomain: c.shopDomain, shopName: c.shopName || "", status: c.status,
    blockedReason: c.blockedReason || null, locationName: c.locationName || null, counts: c.counts || {},
    claimedAt: ms(c.claimedAt), lastWebhookAt: ms(c.lastWebhookAt), lastFullSyncAt: ms(c.lastFullSyncAt)});
}

module.exports = {APP_STATUSES, CONNECTION_STATUSES, ITEM_STATES, EVENT_STATUSES, SECRET_NAME_RE,
  shopKey, numericId, itemId, assertNoTokens, validateAppRegistry, chooseLocation, buildPendingConnection,
  buildSecretsDoc, buildStateDoc, buildClaimDoc, claimProblem, buildItemDoc, buildLinkDoc, buildEventDoc, publicConnection};

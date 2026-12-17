"use strict";
// Shopify sync v1: constants and the flag / kill-switch readers (design 2.6).
// Pure: no network, no Firestore. Callers pass in what they read.
//
// Layers (owner GO 2026-12-03: on for the test store only):
//   SHOPIFY_SYNC_ENABLED  the master switch. false: every Shopify endpoint
//                         answers "not available" before it reads or writes anything.
//   SHOPIFY_SYNC_OPEN     false: every endpoint refuses any shop not listed in
//                         config/shopifySync.testShops (with its shopifyApps row
//                         in status "registered") and any TeeBox uid not in
//                         config/shopifySync.testUids (design layer 1). The
//                         master switch may be on ONLY while this is false;
//                         test/unit/shopifyService.test.js fails otherwise.
//   config/shopifySync.paused  true stops all sync writes (design layer 2). A
//                         missing or unreadable config document counts as paused.
//   shopifyConnections.status / shopifyApps.status  per shop (design layer 3).
// This flag is separate from the seller API's LIVE_API_ENABLED on purpose.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor
// anywhere in Shopify sync (test/unit/noMoneyIntegrations.test.js enforces it).

const SHOPIFY_SYNC_ENABLED = true; // test store only: see SHOPIFY_SYNC_OPEN and config/shopifySync
const SHOPIFY_SYNC_OPEN = false;
// Phase 3: queue stock and product webhooks for the sync worker instead of
// ignoring them. ON since 2026-12-11 (founder: last step of the double-sale
// batch, after everything else was live and green). Still test store only:
// SHOPIFY_SYNC_OPEN is false. false = the webhook accepts and ignores them, and
// reconcile subscribes to nothing.
const SHOPIFY_SYNC_WEBHOOKS = true;

// Pinned Admin API / webhook version. Bump once a quarter after a dev-store run.
const API_VERSION = "2026-10";

// Minimum scopes (owner decision). No orders, no customers.
const SCOPES = ["read_products", "read_inventory", "write_inventory", "read_locations"];

const FUNCTIONS_ORIGIN = "https://us-central1-teebox-market.cloudfunctions.net";
const AUTH_FUNCTION_URL = `${FUNCTIONS_ORIGIN}/shopifyAuth`;
const START_PATH = "/start";
const CALLBACK_PATH = "/callback";
const APP_URL = AUTH_FUNCTION_URL + START_PATH; // Dev Dashboard "App URL"
const REDIRECT_URI = AUTH_FUNCTION_URL + CALLBACK_PATH; // Dev Dashboard "Allowed redirection URL"
const WEBHOOK_URL = `${FUNCTIONS_ORIGIN}/shopifyWebhook`;
// Where the seller lands after Shopify, with a one-time claim code.
const CONNECTED_TOOLS_URL = "https://teeboxmarket.com/settings/tools/";

const STATE_TTL_MS = 10 * 60 * 1000;
const CLAIM_TTL_MS = 30 * 60 * 1000;
const REQUEST_SKEW_MS = 60 * 60 * 1000; // a signed Shopify request's timestamp may be this far off
const EVENT_TTL_DAYS = 14;
const SYNC_LOG_TTL_DAYS = 90;
const REAUTH_SECONDS = 300; // same 5-minute sign-in rule as createApiConnection

/** Read the master switch. `override` is for tests only. */
function syncEnabled(override) {
  if (override && typeof override.enabled === "boolean") return override.enabled;
  return SHOPIFY_SYNC_ENABLED === true;
}

function syncOpen(override) {
  if (override && typeof override.open === "boolean") return override.open;
  return SHOPIFY_SYNC_OPEN === true;
}

const TEST_SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/**
 * config/shopifySync as read from Firestore (or undefined). Fails closed: a
 * missing document, or one without paused === false, is paused, and lists no
 * test shops or test accounts.
 * @return {{paused: boolean, testUids: string[], testShops: string[]}}
 */
function readSyncConfig(data) {
  const d = data && typeof data === "object" ? data : {};
  const testUids = Array.isArray(d.testUids) ? d.testUids.filter((u) => typeof u === "string" && u).slice(0, 200) : [];
  // Exact lower-case myshopify.com domains only; anything else is ignored.
  const testShops = Array.isArray(d.testShops) ? d.testShops.filter((s) => typeof s === "string" && TEST_SHOP_RE.test(s)).slice(0, 50) : [];
  return {paused: d.paused !== false, testUids, testShops};
}

/**
 * Where "Connect Shopify" sends the seller: the app's page at Shopify (an
 * install must start there). From config/shopifySync.installUrl; anything that
 * isn't an https page of Shopify's own is ignored.
 * @return {string|null}
 */
function installUrl(data) {
  try {
    const u = new URL(String((data && data.installUrl) || ""));
    const ok = u.protocol === "https:" && !u.username && !u.password && !u.port && ["apps.shopify.com", "admin.shopify.com"].includes(u.hostname);
    return ok ? u.href : null;
  } catch (_e) { return null; }
}

/** May this shop use Shopify sync at all? (Its registry row is checked separately.) */
function shopAllowed(shop, cfg, override) {
  if (!syncEnabled(override)) return false;
  if (typeof shop !== "string" || !shop) return false;
  if (syncOpen(override)) return true;
  return readSyncConfig(cfg).testShops.includes(shop);
}

/** May this TeeBox account use Shopify sync at all? */
function uidAllowed(uid, cfg, override) {
  if (!syncEnabled(override)) return false;
  if (!uid || typeof uid !== "string") return false;
  if (syncOpen(override)) return true;
  return readSyncConfig(cfg).testUids.includes(uid);
}

/**
 * May the sync write to TeeBox listings or Shopify stock for this shop right now?
 * Read fresh inside every writing transaction (design 2.6 layer 2).
 */
/** Phase-3 webhooks queued? (override.syncWebhooks for tests) */
function syncWebhooksOn(override) {
  return override && typeof override.syncWebhooks === "boolean" ? override.syncWebhooks : SHOPIFY_SYNC_WEBHOOKS;
}

function writesAllowed({cfg, connection, app}, override) {
  if (!syncEnabled(override)) return {ok: false, why: "disabled"};
  if (readSyncConfig(cfg).paused) return {ok: false, why: "paused"};
  if (!app || app.status !== "registered") return {ok: false, why: "app_disabled"};
  if (!connection || connection.status !== "active") return {ok: false, why: "connection_" + ((connection && connection.status) || "missing")};
  if (!shopAllowed(connection.shopDomain, cfg, override)) return {ok: false, why: "shop_not_listed"};
  if (!syncOpen(override) && !readSyncConfig(cfg).testUids.includes(connection.uid)) return {ok: false, why: "uid_not_listed"};
  return {ok: true, why: null};
}

module.exports = {
  SHOPIFY_SYNC_ENABLED, SHOPIFY_SYNC_OPEN, SHOPIFY_SYNC_WEBHOOKS, syncWebhooksOn, API_VERSION, SCOPES,
  FUNCTIONS_ORIGIN, AUTH_FUNCTION_URL, START_PATH, CALLBACK_PATH, APP_URL, REDIRECT_URI, WEBHOOK_URL,
  CONNECTED_TOOLS_URL, STATE_TTL_MS, CLAIM_TTL_MS, REQUEST_SKEW_MS, EVENT_TTL_DAYS, SYNC_LOG_TTL_DAYS, REAUTH_SECONDS,
  installUrl, syncEnabled, syncOpen, readSyncConfig, uidAllowed, shopAllowed, writesAllowed,
};

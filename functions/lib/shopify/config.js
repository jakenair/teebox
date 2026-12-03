"use strict";
// Shopify sync v1: constants and the flag / kill-switch readers (design 2.6).
// Pure: no network, no Firestore. Callers pass in what they read.
//
// Everything is OFF by default:
//   SHOPIFY_SYNC_ENABLED  false: every Shopify endpoint answers "not available"
//                         before it reads or writes anything (the master switch).
//   SHOPIFY_SYNC_OPEN     false: even when enabled, only uids listed in
//                         config/shopifySync.testUids may use it (design layer 1).
//   config/shopifySync.paused  true stops all sync writes (design layer 2). A
//                         missing or unreadable config document counts as paused.
//   shopifyConnections.status / shopifyApps.status  per shop (design layer 3).
// This flag is separate from the seller API's LIVE_API_ENABLED on purpose.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor
// anywhere in Shopify sync (test/unit/noMoneyIntegrations.test.js enforces it).

const SHOPIFY_SYNC_ENABLED = false;
const SHOPIFY_SYNC_OPEN = false;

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

/**
 * config/shopifySync as read from Firestore (or undefined). Fails closed: a
 * missing document, or one without paused === false, is paused.
 * @return {{paused: boolean, testUids: string[]}}
 */
function readSyncConfig(data) {
  const d = data && typeof data === "object" ? data : {};
  const testUids = Array.isArray(d.testUids) ? d.testUids.filter((u) => typeof u === "string" && u).slice(0, 200) : [];
  return {paused: d.paused !== false, testUids};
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
function writesAllowed({cfg, connection, app}, override) {
  if (!syncEnabled(override)) return {ok: false, why: "disabled"};
  if (readSyncConfig(cfg).paused) return {ok: false, why: "paused"};
  if (!app || app.status === "disabled") return {ok: false, why: "app_disabled"};
  if (!connection || connection.status !== "active") return {ok: false, why: "connection_" + ((connection && connection.status) || "missing")};
  return {ok: true, why: null};
}

module.exports = {
  SHOPIFY_SYNC_ENABLED, SHOPIFY_SYNC_OPEN, API_VERSION, SCOPES,
  FUNCTIONS_ORIGIN, AUTH_FUNCTION_URL, START_PATH, CALLBACK_PATH, APP_URL, REDIRECT_URI, WEBHOOK_URL,
  CONNECTED_TOOLS_URL, STATE_TTL_MS, CLAIM_TTL_MS, REQUEST_SKEW_MS, EVENT_TTL_DAYS, SYNC_LOG_TTL_DAYS, REAUTH_SECONDS,
  syncEnabled, syncOpen, readSyncConfig, uidAllowed, writesAllowed,
};

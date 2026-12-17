"use strict";
// Shopify webhooks: signature check, headers, topic routing. Pure.
// Source: https://shopify.dev/docs/apps/build/webhooks/subscribe/https and
// .../compliance/privacy-law-compliance (design 1.4).
//
// The signature is a base64 HMAC-SHA256 of the RAW body keyed with the app's
// client secret. A body that has been parsed and re-serialised will not verify.

const crypto = require("node:crypto");
const {normalizeShop} = require("./oauth");

const COMPLIANCE_TOPICS = ["customers/data_request", "customers/redact", "shop/redact"];
// Phase 1 handles these four. Stock and product topics are recorded and left
// for phase 3 (they are not subscribed before then).
const PHASE1_TOPICS = ["app/uninstalled", ...COMPLIANCE_TOPICS];
const LATER_TOPICS = ["inventory_levels/update", "inventory_levels/disconnect", "inventory_items/update",
  "inventory_items/delete", "products/create", "products/update", "products/delete", "shop/update", "app/scopes_update"];

/** Constant-time check of X-Shopify-Hmac-SHA256 against the raw body. */
function verifyWebhookHmac(rawBody, headerValue, secret) {
  if (!secret || typeof headerValue !== "string" || !headerValue) return false;
  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== "string") return false;
  let given;
  try { given = Buffer.from(headerValue, "base64"); } catch (_e) { return false; }
  // Buffer.from ignores bad characters, so check the round trip too.
  if (given.toString("base64") !== headerValue) return false;
  const expected = crypto.createHmac("sha256", String(secret)).update(rawBody).digest();
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function header(headers, name) {
  const h = headers || {};
  const v = h[name] !== undefined ? h[name] : h[name.toLowerCase()];
  return Array.isArray(v) ? String(v[0]) : (v == null ? "" : String(v));
}

/** The Shopify headers we use. Values are not trusted until the HMAC passes. */
function readWebhookHeaders(headers) {
  return {
    hmac: header(headers, "x-shopify-hmac-sha256"),
    topic: header(headers, "x-shopify-topic").trim().toLowerCase(),
    shop: normalizeShop(header(headers, "x-shopify-shop-domain").trim()),
    webhookId: header(headers, "x-shopify-webhook-id").trim(),
    eventId: header(headers, "x-shopify-event-id").trim() || null,
    triggeredAt: header(headers, "x-shopify-triggered-at").trim() || null,
    apiVersion: header(headers, "x-shopify-api-version").trim() || null,
  };
}

const WEBHOOK_ID_RE = /^[A-Za-z0-9-]{1,100}$/;

/** What to do with a verified webhook in phase 1. */
function routeTopic(topic) {
  if (topic === "app/uninstalled") return "uninstall";
  if (topic === "shop/redact") return "shop_redact";
  if (topic === "customers/data_request" || topic === "customers/redact") return "customer_compliance";
  if (LATER_TOPICS.includes(topic)) return "later";
  return "unknown";
}

/**
 * Keep only the ids needed from a payload (design 2.4: "payload trimmed to the
 * ids needed"). Compliance payloads carry customer ids and emails; none are kept.
 */
function trimPayload(topic, body) {
  const b = body && typeof body === "object" ? body : {};
  const pick = (...keys) => Object.fromEntries(keys.filter((k) => b[k] != null && typeof b[k] !== "object")
      .map((k) => [k, String(b[k]).slice(0, 200)]));
  switch (topic) {
    case "inventory_levels/update":
    case "inventory_levels/disconnect":
      return pick("inventory_item_id", "location_id", "updated_at");
    case "inventory_items/update":
    case "inventory_items/delete":
    case "products/create":
    case "products/update":
    case "products/delete":
      return pick("id", "admin_graphql_api_id", "updated_at");
    case "shop/redact":
    case "app/uninstalled":
      return pick("shop_id", "id");
    default:
      return {};
  }
}

module.exports = {COMPLIANCE_TOPICS, PHASE1_TOPICS, LATER_TOPICS, WEBHOOK_ID_RE,
  verifyWebhookHmac, readWebhookHeaders, routeTopic, trimPayload, header};

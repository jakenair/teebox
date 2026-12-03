"use strict";
// Shopify sync v1, phase 1: Firebase wiring only. Logic is in lib/shopify/.
//
//   shopifyAuth             (HTTPS)    /start (Shopify's App URL) and /callback (OAuth redirect)
//   shopifyWebhook          (HTTPS)    app/uninstalled + customers/data_request, customers/redact, shop/redact
//   shopifyClaimConnection  (callable) seller binds the installed shop to their account, with consent
//   shopifyDisconnect       (callable) seller disconnects
//   shopifyGetStatus        (callable) the Connected tools card (never tokens)
//
// OFF: lib/shopify/config.js SHOPIFY_SYNC_ENABLED is false, so every endpoint
// answers "not available" before reading or writing anything. This file is
// NOT exported from functions/index.js yet (see the phase-1 report): exporting
// it would make the next full functions deploy create these functions and
// require the SHOPIFY_TOKEN_KEY secret to exist.
//
// Secrets: SHOPIFY_TOKEN_KEY (32-byte token sealing key) by defineSecret, bound
// only here. Each Shopify app's client secret is read at run time from Secret
// Manager by the name in shopifyApps/{shop}.secretName (shopify-app-*), cached
// for 5 minutes. Nothing secret is logged.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor
// anywhere in here (test/unit/noMoneyIntegrations.test.js enforces it).

const {onRequest, onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const {defineSecret} = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("node:crypto");
const service = require("./lib/shopify/service");
const {makeKeyring} = require("./lib/shopify/tokenCrypto");
const {SECRET_NAME_RE} = require("./lib/shopify/docs");
const {ShopifyError} = require("./lib/shopify/oauth");

const SHOPIFY_TOKEN_KEY = defineSecret("SHOPIFY_TOKEN_KEY");
const REGION = "us-central1";

// Per-app client secrets from Secret Manager (REST, through the function's own
// service account). Only shopify-app-* names are ever read.
const SECRET_CACHE_MS = 5 * 60 * 1000;
const secretCache = new Map();
async function getAppSecret(name) {
  if (!SECRET_NAME_RE.test(String(name || ""))) throw new Error("bad secret name");
  const hit = secretCache.get(name);
  if (hit && hit.until > Date.now()) return hit.value;
  const {GoogleAuth} = require("google-auth-library");
  const auth = new GoogleAuth({scopes: ["https://www.googleapis.com/auth/cloud-platform"]});
  const project = await auth.getProjectId();
  const client = await auth.getClient();
  const res = await client.request({
    url: `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${name}/versions/latest:access`,
    timeout: 5000,
  });
  const value = Buffer.from(res.data.payload.data, "base64").toString("utf8").trim();
  secretCache.set(name, {value, until: Date.now() + SECRET_CACHE_MS});
  return value;
}

function deps() {
  return {
    db: admin.firestore(),
    now: () => Date.now(),
    serverNow: () => admin.firestore.FieldValue.serverTimestamp(),
    at: (ms) => admin.firestore.Timestamp.fromMillis(ms),
    randomBytes: crypto.randomBytes,
    fetch: (...a) => fetch(...a),
    getAppSecret,
    keyring: () => makeKeyring([SHOPIFY_TOKEN_KEY.value()]),
    log: {info: (m, o) => logger.info(m, o), warn: (m, o) => logger.warn(m, o), error: (m, o) => logger.error(m, o)},
  };
}

function send(res, out) {
  for (const [k, v] of Object.entries(out.headers || {})) res.set(k, v);
  res.status(out.status).send(out.body);
}

// The query is passed RAW: the OAuth hmac is checked against Shopify's own pairs.
exports.shopifyAuth = onRequest(
    {secrets: [SHOPIFY_TOKEN_KEY], region: REGION, memory: "256MiB", timeoutSeconds: 30, maxInstances: 5, cors: false},
    async (req, res) => {
      const url = String(req.originalUrl || req.url || "");
      const i = url.indexOf("?");
      send(res, await service.handleAuth(deps(), {method: req.method, path: req.path,
        rawQuery: i >= 0 ? url.slice(i + 1) : ""}));
    },
);

// Shopify's limits: answer within 5 seconds; non-200 is a failure (design 1.4).
exports.shopifyWebhook = onRequest(
    {region: REGION, memory: "256MiB", timeoutSeconds: 10, maxInstances: 10, cors: false},
    async (req, res) => {
      try {
        send(res, await service.handleWebhook(deps(), {method: req.method, headers: req.headers, rawBody: req.rawBody}));
      } catch (e) {
        logger.error("shopifyWebhook: unexpected", {error: String(e && e.code || "unexpected")});
        res.status(500).send("Try again later.");
      }
    },
);

function toHttps(e) {
  if (e instanceof ShopifyError) {
    const code = e.status === 404 ? "not-found" : e.status === 403 ? "permission-denied" : e.status === 401 ? "unauthenticated" :
      e.status === 412 ? "failed-precondition" : "failed-precondition";
    return new HttpsError(code, e.message, e.code === "reauth_required" ? {reauthRequired: true} : {code: e.code});
  }
  logger.error("shopify callable: unexpected", {error: String(e && e.code || "unexpected")});
  return new HttpsError("internal", "Something went wrong. Please try again.");
}

const CALLABLE = {region: REGION, memory: "256MiB", timeoutSeconds: 30};

exports.shopifyClaimConnection = onCall(CALLABLE, async (req) => {
  try {
    return await service.claimConnection(deps(), {uid: req.auth && req.auth.uid,
      authTime: req.auth && req.auth.token && req.auth.token.auth_time, data: req.data});
  } catch (e) { throw toHttps(e); }
});

exports.shopifyDisconnect = onCall(CALLABLE, async (req) => {
  try {
    return await service.disconnect(deps(), {uid: req.auth && req.auth.uid, data: req.data});
  } catch (e) { throw toHttps(e); }
});

exports.shopifyGetStatus = onCall(CALLABLE, async (req) => {
  try {
    return await service.getStatus(deps(), {uid: req.auth && req.auth.uid});
  } catch (e) { throw toHttps(e); }
});

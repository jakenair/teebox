"use strict";
// Shopify sync phase 1: what the endpoints do, with every dependency passed in
// (database, clock, randomness, fetch, the app-secret reader, the token key).
// functions/shopifySync.js only wires these to Firebase. Unit-tested with a
// fake Firestore and a fake fetch.
//
// FIRST LINE OF EVERY ENTRY POINT: if the master switch is off, answer "not
// available" before reading or writing anything.
//
// Phase 1 scope: OAuth start/callback, claim (bind to a seller with consent),
// disconnect, status, and the webhooks app/uninstalled + the three compliance
// topics. It never creates, edits or ends a listing, and never writes Shopify.
// NO payments, payouts, refunds, transfers, orders or the payment processor.

const config = require("./config");
const oauth = require("./oauth");
const webhooks = require("./webhooks");
const docs = require("./docs");
const {checkConsent, CONSENT} = require("./consent");
const {sealedTokenFields} = require("./tokenRefresh");
const {postTokenRequest, adminGraphql, SHOP_INFO_QUERY, parseShopInfo} = require("./adminClient");
const {isSuspended} = require("../sellerApiKeys");
const policy = require("../storeSync/policy");

const {ShopifyError} = oauth;
const TEXT = {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store"};
const NOT_AVAILABLE = Object.freeze({status: 404, headers: TEXT, body: "Not available."});
const page = (status, body) => ({status, headers: TEXT, body});
const redirect = (url) => ({status: 302, headers: {"Location": url, "Cache-Control": "no-store"}, body: ""});

function notAvailableError() { return new ShopifyError("not_available", "Shopify sync isn't available.", 404); }

async function readConfig(db) {
  const snap = await db.doc("config/shopifySync").get();
  return snap.exists ? snap.data() : undefined;
}

async function loadApp(db, shop) {
  const snap = await db.doc(`shopifyApps/${shop}`).get();
  if (!snap.exists) return null;
  const app = snap.data();
  return docs.validateAppRegistry(app, shop).ok ? app : null;
}

/**
 * The test-store switch (owner GO 2026-12-03). A shop may use any endpoint
 * only if its registry row is in status "registered" AND, while
 * SHOPIFY_SYNC_OPEN is false, the shop is listed in config/shopifySync.testShops
 * and the TeeBox account registered for it is in testUids.
 */
async function appAllowed(deps, app, shop) {
  if (!app || app.status !== "registered") return false;
  if (config.syncOpen(deps.flags)) return true;
  const cfg = await readConfig(deps.db);
  return config.shopAllowed(shop, cfg, deps.flags) && !!app.expectedUid && config.uidAllowed(app.expectedUid, cfg, deps.flags);
}

/** "/start", "/shopifyAuth/start" (the function URL keeps its name) -> "start". */
function authStep(path) {
  const m = String(path || "").match(/^(?:\/shopifyAuth)?\/(start|callback)\/?$/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- OAuth

async function handleAuth(deps, req) {
  if (!config.syncEnabled(deps.flags)) return NOT_AVAILABLE;
  if (req.method !== "GET") return page(405, "Method not allowed.");
  const step = authStep(req.path);
  if (!step) return page(404, "Not found.");
  const q = typeof req.rawQuery === "string" ? req.rawQuery : (req.query || {});
  try {
    return step === "start" ? await authStart(deps, q) : await authCallback(deps, q);
  } catch (e) {
    if (e instanceof ShopifyError) {
      deps.log && deps.log.warn("shopifyAuth refused", {step, code: e.code});
      return page(e.status, e.message);
    }
    deps.log && deps.log.error("shopifyAuth failed", {step, error: String(e && e.code || "unexpected")});
    return page(500, "Something went wrong. Try again from the install link.");
  }
}

async function verifiedApp(deps, q, shop) {
  const app = await loadApp(deps.db, shop);
  if (!(await appAllowed(deps, app, shop))) throw new ShopifyError("not_available", "Not available.", 404);
  let secret;
  try { secret = await deps.getAppSecret(app.secretName); } catch (_e) {
    throw new ShopifyError("secret_unavailable", "Not available right now. Try again in a few minutes.", 503);
  }
  if (!oauth.verifyQueryHmac(q, secret)) throw new ShopifyError("bad_hmac", "This link isn't valid.", 401);
  if (!oauth.timestampFresh(oauth.single(q, "timestamp"), deps.now())) {
    throw new ShopifyError("stale_request", "This link has expired. Open the app from Shopify again.", 401);
  }
  return {app, secret};
}

async function authStart(deps, q) {
  const c = oauth.classifyStartRequest(q);
  if (c.kind !== "shopify_signed") throw new ShopifyError(c.why, "Open TeeBox from your Shopify admin, using the install link TeeBox sent you.", 400);
  const {app} = await verifiedApp(deps, q, c.shop);
  // Already connected: opening the app from Shopify admin goes to TeeBox,
  // not through OAuth again. (Part of open question 9.1: confirm on a dev store
  // what Shopify sends here on each open.)
  const [conn, sec] = await Promise.all([deps.db.doc(`shopifyConnections/${c.shop}`).get(),
    deps.db.doc(`shopifySecrets/${c.shop}`).get()]);
  if (conn.exists && conn.data().status === "active" && sec.exists) return redirect(config.CONNECTED_TOOLS_URL);
  const st = oauth.createState({shop: c.shop, nowMs: deps.now(), randomBytes: deps.randomBytes});
  await deps.db.doc(`shopifyOAuthStates/${st.hash}`).set(docs.buildStateDoc(st.record, deps.at));
  return redirect(oauth.buildAuthorizeUrl({shop: c.shop, clientId: app.clientId, redirectUri: config.REDIRECT_URI, state: st.state}));
}

async function consumeState(deps, {state, shop}) {
  if (typeof state !== "string" || !state || state.length > 200) throw new ShopifyError("unknown_state", "This link isn't valid.", 400);
  const ref = deps.db.doc(`shopifyOAuthStates/${oauth.hashValue(state)}`);
  await deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const problem = oauth.stateProblem(snap.exists ? snap.data() : null, {shop, nowMs: deps.now()});
    if (problem) throw new ShopifyError(problem, "This link has already been used or has expired. Start again from Shopify.", 400);
    tx.update(ref, {used: true, usedAtMs: deps.now()});
  });
}

async function authCallback(deps, q) {
  const shop = oauth.normalizeShop(oauth.single(q, "shop"));
  if (!shop) throw new ShopifyError("bad_shop", "This link isn't valid.", 400);
  const {app, secret} = await verifiedApp(deps, q, shop);
  const code = oauth.single(q, "code");
  if (!code) throw new ShopifyError("bad_code", "This link isn't valid.", 400);
  await consumeState(deps, {state: oauth.single(q, "state"), shop});

  const json = await postTokenRequest(deps.fetch, oauth.accessTokenRequest({shop, clientId: app.clientId, clientSecret: secret, code}));
  const tokens = oauth.parseTokenResponse(json, deps.now());
  const missing = oauth.missingScopes(tokens.scopes);
  if (missing.length) throw new ShopifyError("missing_scopes", "TeeBox needs all four permissions to connect. Install the app again and approve them.", 403);
  const info = parseShopInfo((await adminGraphql({fetch: deps.fetch, shop, accessToken: tokens.accessToken, query: SHOP_INFO_QUERY})).data);

  const sealed = sealedTokenFields(deps.keyring(), shop, tokens);
  const claim = oauth.createClaimCode(deps.randomBytes);
  const connRef = deps.db.doc(`shopifyConnections/${shop}`);
  await deps.db.runTransaction(async (tx) => {
    const prev = await tx.get(connRef);
    const p = prev.exists ? prev.data() : {};
    // Reinstall or reconnect: back to pending_claim. The account that had it
    // before is remembered, so only that account (or the registered one) can claim.
    tx.set(connRef, {...docs.buildPendingConnection({shopDomain: shop, shopInfo: info, scopes: tokens.scopes, now: deps.serverNow()}),
      previousUid: p.uid || p.previousUid || null, claimHash: claim.hash,
      // Reconnected before the old listings were all down: they still come down.
      listingsPendingOffSale: p.listingsPendingOffSale === true,
      categoryMap: p.categoryMap && typeof p.categoryMap === "object" ? p.categoryMap : {}});
    tx.set(deps.db.doc(`shopifySecrets/${shop}`), docs.buildSecretsDoc(sealed, deps.serverNow()));
    tx.set(deps.db.doc(`shopifyClaims/${claim.hash}`), docs.buildClaimDoc({shopDomain: shop, nowMs: deps.now(), at: deps.at}));
  });
  deps.log && deps.log.info("shopifyAuth: installed, waiting for claim", {shop, blocked: info.currency !== "USD"});
  return redirect(`${config.CONNECTED_TOOLS_URL}?shopify_claim=${encodeURIComponent(claim.code)}`);
}

// ---------------------------------------------------------------- callables

async function requireAllowed(deps, uid) {
  if (!config.syncEnabled(deps.flags)) throw notAvailableError();
  const cfg = await readConfig(deps.db);
  if (!config.uidAllowed(uid, cfg, deps.flags)) throw notAvailableError();
  return cfg;
}

/** The name Admin shows for the seller. Pure. */
const nameOf = (user, conn) => (user && (user.displayName || user.username)) || (conn && conn.shopName) || "";

/** Bind a pending connection to the signed-in seller after they agree (design 6.2 step 5). */
async function claimConnection(deps, {uid, authTime, data}) {
  if (!config.syncEnabled(deps.flags)) throw notAvailableError();
  if (!uid) throw new ShopifyError("unauthenticated", "Sign in first.", 401);
  const cfg = await requireAllowed(deps, uid);
  const t = Number(authTime) || 0;
  if (!(t > 0 && deps.now() / 1000 - t <= config.REAUTH_SECONDS)) {
    throw new ShopifyError("reauth_required", "Confirm it's you before connecting Shopify.", 412);
  }
  const d = data || {};
  const code = String(d.code || "");
  if (!oauth.CLAIM_CODE_RE.test(code)) throw new ShopifyError("unknown_claim", "This connection link isn't valid. Start again from Shopify.", 404);
  let agreed;
  try { agreed = checkConsent(d.consent); } catch (_e) {
    throw new ShopifyError("consent_required", "Review what TeeBox can do with your shop and agree before connecting.", 400);
  }
  const hash = oauth.hashValue(code);
  const claimRef = deps.db.doc(`shopifyClaims/${hash}`);
  return deps.db.runTransaction(async (tx) => {
    const claimSnap = await tx.get(claimRef);
    const claim = claimSnap.exists ? claimSnap.data() : null;
    const problem = docs.claimProblem(claim, deps.now());
    if (problem) throw new ShopifyError(problem, "This connection link has been used or has expired. Start again from Shopify.", 404);
    const shop = claim.shopDomain;
    const connRef = deps.db.doc(`shopifyConnections/${shop}`);
    const [connSnap, appSnap, userSnap] = await tx.getAll(connRef, deps.db.doc(`shopifyApps/${shop}`), deps.db.doc(`users/${uid}`));
    const conn = connSnap.exists ? connSnap.data() : null;
    const app = appSnap.exists ? appSnap.data() : null;
    if (!conn || conn.status !== "pending_claim" || conn.claimHash !== hash) {
      throw new ShopifyError("claim_used", "This connection link has been used or has expired. Start again from Shopify.", 404);
    }
    if (!app || app.status !== "registered" || !config.shopAllowed(shop, cfg, deps.flags)) throw notAvailableError();
    if (app.expectedUid && app.expectedUid !== uid) {
      throw new ShopifyError("wrong_account", "This shop is set up for a different TeeBox account. Sign in with that account.", 403);
    }
    if (!app.expectedUid && conn.previousUid && conn.previousUid !== uid) {
      throw new ShopifyError("wrong_account", "This shop is linked to a different TeeBox account.", 403);
    }
    const user = userSnap.exists ? userSnap.data() : {};
    if (user.banned === true || isSuspended(user, deps.now())) throw new ShopifyError("seller_disabled", "This account can't connect tools.", 403);
    const status = conn.blockedReason ? "blocked" : "active";
    tx.update(connRef, {uid, status, claimedAt: deps.serverNow(), claimHash: null, previousUid: null,
      consent: {...agreed, at: deps.serverNow()}, updatedAt: deps.serverNow()});
    tx.update(claimRef, {used: true, usedAtMs: deps.now()});
    tx.set(deps.db.collection("apiConsents").doc(), {event: "granted", uid, partnerId: "shopify", partnerName: "Shopify",
      connectionId: shop, ...agreed, at: deps.serverNow()});
    policy.adminLog(tx, deps.db, deps.serverNow(), {uid, name: nameOf(user, conn), action: "store_connected", metadata: {store: "Shopify", shop}});
    return {shopDomain: shop, shopName: conn.shopName || "", status, blockedReason: conn.blockedReason || null};
  });
}

/**
 * The seller disconnects. While the test-store switch is in force, only a
 * listed shop and a listed account (owner rule: every endpoint refuses the
 * rest). To cut off a shop that is no longer listed, use the registry script.
 * Deletes the tokens and records the revoke. The listings made from Shopify
 * always come off sale (2026-12-17; "keep" is no longer offered): never while a
 * buyer is checking out, and what sold or is paid is untouched. Not done:
 * removing webhook subscriptions at Shopify (the tokens are gone, so Shopify's
 * deliveries are refused as not connected) and uninstalling the app there.
 */
async function disconnect(deps, {uid, data}) {
  if (!config.syncEnabled(deps.flags)) throw notAvailableError();
  if (!uid) throw new ShopifyError("unauthenticated", "Sign in first.", 401);
  const cfg = await requireAllowed(deps, uid);
  const shop = oauth.normalizeShop((data || {}).shopDomain);
  if (!shop) throw new ShopifyError("not_found", "No such connection.", 404);
  const listings = "end";
  if (!config.shopAllowed(shop, cfg, deps.flags)) throw notAvailableError();
  const connRef = deps.db.doc(`shopifyConnections/${shop}`);
  const up = await deps.db.collection("shopifyItems").where("shopDomain", "==", shop).where("state", "in", ["live", "held"]).get();
  const live = up.docs.filter((d) => d.data().uid === uid).length;
  return deps.db.runTransaction(async (tx) => {
    const [snap, userSnap] = await tx.getAll(connRef, deps.db.doc(`users/${uid}`));
    const c = snap.exists ? snap.data() : null;
    if (!c || c.uid !== uid) throw new ShopifyError("not_found", "No such connection.", 404);
    if (c.status === "disconnected") return {shopDomain: shop, status: "disconnected", already: true};
    tx.delete(deps.db.doc(`shopifySecrets/${shop}`));
    tx.update(connRef, {status: "disconnected", disconnectedAt: deps.serverNow(), updatedAt: deps.serverNow(),
      listingsOnDisconnect: listings, listingsPendingOffSale: true, started: false});
    tx.set(deps.db.collection("apiConsents").doc(), {event: "revoked", uid, partnerId: "shopify", partnerName: "Shopify",
      connectionId: shop, method: "connected_tools_screen", at: deps.serverNow()});
    policy.adminLog(tx, deps.db, deps.serverNow(), {uid, name: nameOf(userSnap.exists ? userSnap.data() : {}, c), action: "store_disconnected",
      metadata: {store: "Shopify", shop, live}});
    return {shopDomain: shop, shopName: c.shopName || "", status: "disconnected", listings, live};
  });
}

/** The Connected tools card. Never returns tokens. Not allowed: no card. */
async function getStatus(deps, {uid}) {
  if (!config.syncEnabled(deps.flags) || !uid) return {available: false, connections: []};
  const cfg = await readConfig(deps.db);
  if (!config.uidAllowed(uid, cfg, deps.flags)) return {available: false, connections: []};
  const snap = await deps.db.collection("shopifyConnections").where("uid", "==", uid).get();
  return {available: true, open: config.syncOpen(deps.flags),
    consent: {version: CONSENT.version, allows: CONSENT.allows, never: CONSENT.never, notes: CONSENT.notes},
    connections: snap.docs.map((d) => d.data())
        .filter((c) => config.shopAllowed(c.shopDomain, cfg, deps.flags) && c.status !== "pending_claim").map(docs.publicConnection)};
}

// ---------------------------------------------------------------- webhooks

const SHOP_COLLECTIONS = [["shopifyItems", "shopDomain"], ["shopifyLinks", "shopDomain"], ["shopifyEvents", "shopDomain"],
  ["shopifyImports", "shopDomain"], ["shopifySyncLog", "shopDomain"], ["shopifyClaims", "shopDomain"], ["shopifyOAuthStates", "shop"]];

/** app/uninstalled: tokens deleted at once, connection marked (design 2.9). */
async function onUninstall(deps, shop) {
  const connRef = deps.db.doc(`shopifyConnections/${shop}`);
  await deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(connRef);
    tx.delete(deps.db.doc(`shopifySecrets/${shop}`));
    if (snap.exists) {
      // Taking synced listings off sale is phase 3 (it writes listings); the
      // flag tells that code there is work waiting.
      tx.update(connRef, {status: "uninstalled", uninstalledAt: deps.serverNow(), claimHash: null,
        listingsPendingOffSale: true, started: false, updatedAt: deps.serverNow()});
      const c = snap.data();
      if (c.uid && c.status !== "uninstalled" && c.status !== "disconnected") {
        policy.adminLog(tx, deps.db, deps.serverNow(), {uid: c.uid, name: nameOf(null, c), action: "store_disconnected",
          reason: "The app was removed in Shopify", metadata: {store: "Shopify", shop}});
      }
    }
  });
}

/**
 * shop/redact: delete everything keyed to the shop (design 2.9). TeeBox
 * listings are the seller's TeeBox content and stay. The owner's registry row
 * stays (it holds no shop data beyond the domain).
 */
async function redactShop(deps, shop) {
  const del = [deps.db.doc(`shopifyConnections/${shop}`), deps.db.doc(`shopifySecrets/${shop}`)];
  for (const [col, field] of SHOP_COLLECTIONS) {
    const snap = await deps.db.collection(col).where(field, "==", shop).get();
    for (const d of snap.docs) del.push(d.ref);
  }
  for (let i = 0; i < del.length; i += 400) {
    const b = deps.db.batch();
    for (const r of del.slice(i, i + 400)) b.delete(r);
    await b.commit();
  }
  return del.length;
}

function isAlreadyExists(e) {
  return !!e && (e.code === 6 || e.code === "already-exists" || /ALREADY_EXISTS/.test(String(e.message)));
}

async function handleWebhook(deps, req) {
  if (!config.syncEnabled(deps.flags)) return NOT_AVAILABLE;
  if (req.method !== "POST") return page(405, "Method not allowed.");
  const h = webhooks.readWebhookHeaders(req.headers);
  // Anything we can't verify gets 401 (Shopify's compliance rule for a bad HMAC).
  if (!h.shop || !h.topic || !webhooks.WEBHOOK_ID_RE.test(h.webhookId)) return page(401, "Unauthorized.");
  const app = await loadApp(deps.db, h.shop);
  if (!app) return page(401, "Unauthorized.");
  // Test-store switch: a shop that isn't listed is refused before its secret is read.
  if (!(await appAllowed(deps, app, h.shop))) return NOT_AVAILABLE;
  let secret;
  try { secret = await deps.getAppSecret(app.secretName); } catch (_e) { return page(503, "Try again later."); }
  if (!webhooks.verifyWebhookHmac(req.rawBody, h.hmac, secret)) {
    deps.log && deps.log.warn("shopifyWebhook: bad hmac", {shop: h.shop, topic: h.topic});
    return page(401, "Unauthorized.");
  }
  let body = {};
  try { body = JSON.parse(Buffer.isBuffer(req.rawBody) ? req.rawBody.toString("utf8") : String(req.rawBody || "{}")); } catch (_e) { body = {}; }

  const route = webhooks.routeTopic(h.topic);
  const eventRef = deps.db.doc(`shopifyEvents/${h.webhookId}`);
  try {
    await eventRef.create(docs.buildEventDoc({webhookId: h.webhookId, shopDomain: h.shop, topic: h.topic, eventId: h.eventId,
      triggeredAt: h.triggeredAt, payload: webhooks.trimPayload(h.topic, body), status: "received",
      nowMs: deps.now(), at: deps.at, now: deps.serverNow()}));
  } catch (e) {
    if (!isAlreadyExists(e)) throw e;
    // A repeat delivery. Finished before: nothing runs. Left unfinished by a
    // failed attempt: run again (every phase-1 action is idempotent).
    const prev = await eventRef.get();
    if (!prev.exists || ["done", "ignored", "queued"].includes(prev.data().status)) return page(200, "OK");
  }
  let status = "done";
  try {
    if (route === "uninstall") await onUninstall(deps, h.shop);
    else if (route === "shop_redact") await redactShop(deps, h.shop);
    else if (route === "customer_compliance") status = "done"; // v1 stores no Shopify customer data: nothing to return or delete
    else if (route === "later" && config.syncWebhooksOn(deps.flags)) status = "queued"; // phase 3 worker (shopifyEventWorker)
    else status = "ignored"; // stock and product topics while phase 3 is off
  } catch (e) {
    deps.log && deps.log.error("shopifyWebhook: processing failed", {shop: h.shop, topic: h.topic, error: String(e && e.code || "unexpected")});
    await eventRef.set({status: "retry", attempts: 1, lastError: "processing_failed"}, {merge: true}).catch(() => {});
    return page(500, "Try again later.");
  }
  // set (not update): shop/redact has just deleted this shop's events, this one included.
  await eventRef.set({shopDomain: h.shop, topic: h.topic, status, doneAtMs: deps.now(), expireAt: deps.at(deps.now() + config.EVENT_TTL_DAYS * 86400000)},
      {merge: true});
  deps.log && deps.log.info("shopifyWebhook", {shop: h.shop, topic: h.topic, status});
  return page(200, "OK");
}

module.exports = {NOT_AVAILABLE, authStep, handleAuth, handleWebhook, claimConnection, disconnect, getStatus,
  onUninstall, redactShop, loadApp, SHOP_COLLECTIONS};

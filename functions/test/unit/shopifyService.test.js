"use strict";
// Shopify sync phase 1 endpoints, with a fake Firestore and a fake Shopify.
// Every secret and token here is random per run.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const S = require("../../lib/shopify/service");
const C = require("../../lib/shopify/config");
const O = require("../../lib/shopify/oauth");
const K = require("../../lib/shopify/tokenCrypto");
const D = require("../../lib/shopify/docs");
const {CONSENT} = require("../../lib/shopify/consent");
const {fakeFirestore, Timestamp, FieldValue} = require("./helpers/fakeFirestore");

const SHOP = "some-shop.myshopify.com";
const NOW = 1_800_000_000_000;
const TS = String(Math.floor(NOW / 1000));

function world({flags = {enabled: true, open: false}, testUids = ["u1", "u2"], testShops = [SHOP], expectedUid = "u1", currency = "USD", scope} = {}) {
  const secret = crypto.randomBytes(24).toString("hex");
  const ring = K.makeKeyring([crypto.randomBytes(32).toString("hex")]);
  const issued = {access: "at_" + crypto.randomBytes(12).toString("hex"), refresh: "rt_" + crypto.randomBytes(12).toString("hex")};
  const f = fakeFirestore({
    [`shopifyApps/${SHOP}`]: {shopDomain: SHOP, clientId: "client_abc12345", secretName: "shopify-app-some-shop",
      expectedUid, distribution: "custom", status: "registered"},
    "config/shopifySync": {paused: false, testUids, testShops},
    "users/u1": {}, "users/u2": {},
  });
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({url, init});
    const json = url.endsWith("/admin/oauth/access_token") ?
      {access_token: issued.access, expires_in: 3600, refresh_token: issued.refresh, refresh_token_expires_in: 7776000,
        scope: scope || "read_products,read_inventory,write_inventory,read_locations"} :
      {data: {shop: {id: "gid://shopify/Shop/1", name: "Fairway Finds", currencyCode: currency},
        locations: {nodes: [{id: "gid://shopify/Location/9", name: "Main", isActive: true}]}}};
    return {ok: true, status: 200, json: async () => json, headers: {get: () => C.API_VERSION}};
  };
  const deps = {flags, db: f.db, now: () => NOW, serverNow: () => FieldValue.serverTimestamp(), at: (ms) => Timestamp.fromMillis(ms),
    randomBytes: crypto.randomBytes, fetch, getAppSecret: async (name) => { assert.equal(name, "shopify-app-some-shop"); return secret; },
    keyring: () => ring, log: {info() {}, warn() {}, error() {}}};
  const sign = (params) => {
    const q = new URLSearchParams(params).toString();
    return `${q}&hmac=${crypto.createHmac("sha256", secret).update(O.signedMessage(q)).digest("hex")}`;
  };
  const signBody = (body) => crypto.createHmac("sha256", secret).update(body).digest("base64");
  return {f, deps, sign, signBody, issued, ring, calls, secret};
}

async function install(w) {
  const start = await S.handleAuth(w.deps, {method: "GET", path: "/start", rawQuery: w.sign({shop: SHOP, timestamp: TS, host: "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvc29tZS1zaG9w"})});
  assert.equal(start.status, 302, start.body);
  const state = new URL(start.headers.Location).searchParams.get("state");
  const cbQuery = w.sign({code: "code123", shop: SHOP, state, timestamp: TS});
  const cb = await S.handleAuth(w.deps, {method: "GET", path: "/shopifyAuth/callback", rawQuery: cbQuery});
  return {start, state, cbQuery, cb};
}

const consent = {accepted: true, version: CONSENT.version, surface: "web"};
const fresh = Math.floor(NOW / 1000) - 10;

// ---------------------------------------------------------------- flag off

function poisonDb() {
  return new Proxy({}, {get(_t, k) { throw new Error(`database touched (${String(k)}) while sync is off`); }});
}

test("shipped switches: the master switch is on ONLY together with the test-store allowlist (OPEN false)", () => {
  assert.equal(C.SHOPIFY_SYNC_OPEN, false, "never open to every shop without the owner's word");
  if (C.SHOPIFY_SYNC_ENABLED) assert.equal(C.SHOPIFY_SYNC_OPEN, false);
  // With the shipped constants a shop or account must be listed.
  assert.equal(C.shopAllowed(SHOP, {testShops: []}), false);
  assert.equal(C.shopAllowed(SHOP, undefined), false, "no config document: nothing allowed");
  assert.equal(C.uidAllowed("u1", undefined), false);
  assert.equal(C.shopAllowed(SHOP, {testShops: [SHOP]}), C.SHOPIFY_SYNC_ENABLED);
  assert.equal(C.uidAllowed("u1", {testUids: ["u1"]}), C.SHOPIFY_SYNC_ENABLED);
  assert.deepEqual(C.readSyncConfig({testShops: ["Some-Shop.myshopify.com", "evil.com", SHOP, 5]}).testShops, [SHOP],
      "only exact lower-case myshopify.com domains count");
});

test("shipped switches: with no config document every endpoint refuses (no override)", async () => {
  const w = world();
  w.f.store.delete("config/shopifySync");
  delete w.deps.flags;
  const start = await S.handleAuth(w.deps, {method: "GET", path: "/start", rawQuery: w.sign({shop: SHOP, timestamp: TS})});
  assert.equal(start.status, 404);
  assert.equal((await hook(w, "app/uninstalled", {})).status, 404);
  await assert.rejects(S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code: "x".repeat(32), consent}}), (e) => e.code === "not_available");
  await assert.rejects(S.disconnect(w.deps, {uid: "u1", data: {shopDomain: SHOP}}), (e) => e.code === "not_available");
  assert.deepEqual(await S.getStatus(w.deps, {uid: "u1"}), {available: false, connections: []});
});

test("test-store switch: a shop not in testShops is refused by every endpoint", async () => {
  const w = world();
  const {cb} = await install(w);
  const code = new URL(cb.headers.Location).searchParams.get("shopify_claim");
  // Now take the shop off the list.
  w.f.store.get("config/shopifySync").testShops = ["other-shop.myshopify.com"];
  assert.equal((await S.handleAuth(w.deps, {method: "GET", path: "/start", rawQuery: w.sign({shop: SHOP, timestamp: TS})})).status, 404);
  const cb2 = await S.handleAuth(w.deps, {method: "GET", path: "/callback", rawQuery: w.sign({code: "c", shop: SHOP, state: "s", timestamp: TS})});
  assert.equal(cb2.status, 404);
  const before = w.f.list("shopifyEvents").length;
  assert.equal((await hook(w, "app/uninstalled", {})).status, 404);
  assert.equal(w.f.list("shopifyEvents").length, before, "nothing recorded");
  assert.ok(w.f.store.has(`shopifySecrets/${SHOP}`), "nothing changed");
  await assert.rejects(S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code, consent}}), (e) => e.code === "not_available");
  await assert.rejects(S.disconnect(w.deps, {uid: "u1", data: {shopDomain: SHOP}}), (e) => e.code === "not_available");
  assert.deepEqual((await S.getStatus(w.deps, {uid: "u1"})).connections, []);
});

test("test-store switch: registry row must be 'registered'; the registered account must be a test account", async () => {
  for (const status of ["disabled", "installed", "anything"]) {
    const w = world();
    w.f.store.get(`shopifyApps/${SHOP}`).status = status;
    assert.equal((await S.handleAuth(w.deps, {method: "GET", path: "/start", rawQuery: w.sign({shop: SHOP, timestamp: TS})})).status, 404, status);
    assert.ok([401, 404].includes((await hook(w, "shop/redact", {})).status), status);
  }
  const noUid = world({testUids: ["u2"]});
  assert.equal((await S.handleAuth(noUid.deps, {method: "GET", path: "/start", rawQuery: noUid.sign({shop: SHOP, timestamp: TS})})).status, 404);
  assert.equal((await hook(noUid, "app/uninstalled", {})).status, 404);
});

test("master switch off: every endpoint answers 'not available' before touching the database, Shopify or a secret", async () => {
  const deps = {flags: {enabled: false}, db: poisonDb(), now: () => NOW, fetch: () => { throw new Error("fetch"); },
    getAppSecret: () => { throw new Error("secret"); }, keyring: () => { throw new Error("key"); }};
  for (const path of ["/start", "/callback", "/shopifyAuth/start", "/nope"]) {
    const r = await S.handleAuth(deps, {method: "GET", path, rawQuery: "shop=" + SHOP});
    assert.equal(r.status, 404);
    assert.equal(r.body, "Not available.");
  }
  const w = await S.handleWebhook(deps, {method: "POST", headers: {"x-shopify-topic": "app/uninstalled"}, rawBody: Buffer.from("{}")});
  assert.deepEqual([w.status, w.body], [404, "Not available."]);
  await assert.rejects(S.claimConnection(deps, {uid: "u1", authTime: fresh, data: {code: "x".repeat(32), consent}}), (e) => e.code === "not_available");
  await assert.rejects(S.disconnect(deps, {uid: "u1", data: {shopDomain: SHOP}}), (e) => e.code === "not_available");
  assert.deepEqual(await S.getStatus(deps, {uid: "u1"}), {available: false, connections: []});
  // Explicit override off behaves the same.
  const r2 = await S.handleAuth({...deps, flags: {enabled: false}}, {method: "GET", path: "/start", rawQuery: ""});
  assert.equal(r2.status, 404);
});

test("config: a missing or unclear config document counts as paused; writes need every layer", () => {
  assert.deepEqual(C.readSyncConfig(undefined), {paused: true, testUids: [], testShops: []});
  assert.equal(C.readSyncConfig({paused: "no"}).paused, true);
  assert.equal(C.readSyncConfig({paused: false}).paused, false);
  const on = {enabled: true};
  const ok = {cfg: {paused: false, testShops: [SHOP], testUids: ["u1"]}, connection: {status: "active", shopDomain: SHOP, uid: "u1"}, app: {status: "registered"}};
  assert.equal(C.writesAllowed(ok, on).ok, true);
  assert.equal(C.writesAllowed(ok, {enabled: false}).why, "disabled");
  assert.equal(C.writesAllowed({...ok, cfg: {...ok.cfg, testShops: []}}, on).why, "shop_not_listed");
  assert.equal(C.writesAllowed({...ok, cfg: {...ok.cfg, testUids: []}}, on).why, "uid_not_listed");
  assert.equal(C.writesAllowed({...ok, app: {status: "installed"}}, on).why, "app_disabled");
  assert.equal(C.writesAllowed({...ok, cfg: {}}, on).why, "paused");
  assert.equal(C.writesAllowed({...ok, app: {status: "disabled"}}, on).why, "app_disabled");
  assert.equal(C.writesAllowed({...ok, connection: {status: "paused"}}, on).why, "connection_paused");
  assert.equal(C.uidAllowed("u9", {testUids: ["u1"]}, {enabled: true, open: false}), false);
  assert.equal(C.uidAllowed("u9", {testUids: []}, {enabled: true, open: true}), true);
  assert.equal(C.shopAllowed("x.myshopify.com", {}, {enabled: true, open: true}), true);
});

// ---------------------------------------------------------------- OAuth

test("install: start redirects to Shopify; callback stores sealed tokens and a pending connection; seller lands with a claim code", async () => {
  const w = world();
  const {start, cb} = await install(w);
  const auth = new URL(start.headers.Location);
  assert.equal(auth.host, SHOP);
  assert.equal(auth.searchParams.get("redirect_uri"), C.REDIRECT_URI);
  assert.equal(cb.status, 302, cb.body);
  const land = new URL(cb.headers.Location);
  assert.equal(land.origin + land.pathname, C.CONNECTED_TOOLS_URL);
  assert.match(land.searchParams.get("shopify_claim"), O.CLAIM_CODE_RE);

  const tokenCall = w.calls.find((c) => c.url.endsWith("/admin/oauth/access_token"));
  assert.equal(new URLSearchParams(tokenCall.init.body).get("expiring"), "1");
  const conn = w.f.store.get(`shopifyConnections/${SHOP}`);
  assert.equal(conn.status, "pending_claim");
  assert.equal(conn.uid, null);
  assert.equal(conn.currency, "USD");
  assert.equal(conn.locationGid, "gid://shopify/Location/9");
  assert.equal(conn.apiVersion, "2026-10");
  const sec = w.f.store.get(`shopifySecrets/${SHOP}`);
  const everything = JSON.stringify([...w.f.store.values()]);
  assert.ok(!everything.includes(w.issued.access) && !everything.includes(w.issued.refresh), "no token stored in the clear anywhere");
  assert.equal(K.decryptToken(w.ring, sec.accessTokenEnc, K.aadFor(SHOP, "access")), w.issued.access);
  assert.equal(K.decryptToken(w.ring, sec.refreshTokenEnc, K.aadFor(SHOP, "refresh")), w.issued.refresh);
  assert.equal(sec.accessTokenExpiresAt, NOW + 3600000);
  assert.equal(w.f.store.get(`shopifyApps/${SHOP}`).status, "registered", "the registry row is the owner's; the install doesn't change it");
});

test("callback: state replay is rejected and nothing is exchanged twice", async () => {
  const w = world();
  const {cbQuery} = await install(w);
  const exchanges = w.calls.length;
  const again = await S.handleAuth(w.deps, {method: "GET", path: "/callback", rawQuery: cbQuery});
  assert.equal(again.status, 400);
  assert.match(again.body, /already been used/);
  assert.equal(w.calls.length, exchanges);
});

test("callback: tampered, unsigned, unknown state, wrong shop, stale timestamp are rejected before any exchange", async () => {
  const w = world();
  const {state} = await install(w);
  w.calls.length = 0;
  const signed = w.sign({code: "code999", shop: SHOP, state, timestamp: TS});
  const cases = [
    [signed.replace("code999", "code998"), 401],
    [`code=x&shop=${SHOP}&state=${state}&timestamp=${TS}`, 401],
    [w.sign({code: "c", shop: SHOP, state: "made-up", timestamp: TS}), 400],
    [w.sign({code: "c", shop: "evil.example.com", state, timestamp: TS}), 400],
    [w.sign({code: "c", shop: SHOP, state, timestamp: String(Number(TS) - 7200)}), 401],
  ];
  for (const [q, status] of cases) {
    const r = await S.handleAuth(w.deps, {method: "GET", path: "/callback", rawQuery: q});
    assert.equal(r.status, status, q);
  }
  assert.equal(w.calls.length, 0, "no token exchange for a refused callback");
});

test("start: unsigned, unregistered shop, non-test account, disabled app, POST are refused", async () => {
  const w = world();
  assert.equal((await S.handleAuth(w.deps, {method: "GET", path: "/start", rawQuery: `shop=${SHOP}`})).status, 400);
  assert.equal((await S.handleAuth(w.deps, {method: "GET", path: "/start", rawQuery: w.sign({shop: "other.myshopify.com", timestamp: TS})})).status, 404);
  assert.equal((await S.handleAuth(w.deps, {method: "POST", path: "/start", rawQuery: ""})).status, 405);
  const notTest = world({expectedUid: "u9"});
  assert.equal((await S.handleAuth(notTest.deps, {method: "GET", path: "/start", rawQuery: notTest.sign({shop: SHOP, timestamp: TS})})).status, 404);
  const open = world({expectedUid: "u9", flags: {enabled: true, open: true}});
  assert.equal((await S.handleAuth(open.deps, {method: "GET", path: "/start", rawQuery: open.sign({shop: SHOP, timestamp: TS})})).status, 302, "open: any registered shop");
  const off = world();
  off.f.store.get(`shopifyApps/${SHOP}`).status = "disabled";
  assert.equal((await S.handleAuth(off.deps, {method: "GET", path: "/start", rawQuery: off.sign({shop: SHOP, timestamp: TS})})).status, 404);
});

test("callback: a token without all four scopes is refused and nothing is stored", async () => {
  const w = world({scope: "read_products"});
  const {cb} = await install(w);
  assert.equal(cb.status, 403);
  assert.equal(w.f.store.has(`shopifySecrets/${SHOP}`), false);
  assert.equal(w.f.store.has(`shopifyConnections/${SHOP}`), false);
});

test("non-USD shop: installs but the connection is blocked when claimed", async () => {
  const w = world({currency: "CAD"});
  const {cb} = await install(w);
  const code = new URL(cb.headers.Location).searchParams.get("shopify_claim");
  const r = await S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code, consent}});
  assert.deepEqual([r.status, r.blockedReason], ["blocked", "currency_not_usd"]);
});

// ---------------------------------------------------------------- claim / status / disconnect

test("claim: binds the shop to the seller with consent recorded; single use; status never returns tokens; disconnect deletes tokens", async () => {
  const w = world();
  const {cb} = await install(w);
  const code = new URL(cb.headers.Location).searchParams.get("shopify_claim");
  await assert.rejects(S.claimConnection(w.deps, {uid: "u1", authTime: fresh - 400, data: {code, consent}}), (e) => e.code === "reauth_required");
  await assert.rejects(S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code, consent: {...consent, version: "old"}}}), (e) => e.code === "consent_required");
  await assert.rejects(S.claimConnection(w.deps, {uid: "u2", authTime: fresh, data: {code, consent}}), (e) => e.code === "wrong_account");
  await assert.rejects(S.claimConnection(w.deps, {uid: "u3", authTime: fresh, data: {code, consent}}), (e) => e.code === "not_available", "not a test account");

  const r = await S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code, consent}});
  assert.deepEqual(r, {shopDomain: SHOP, shopName: "Fairway Finds", status: "active", blockedReason: null});
  const conn = w.f.store.get(`shopifyConnections/${SHOP}`);
  assert.equal(conn.uid, "u1");
  assert.equal(conn.consent.consentHash, CONSENT.hash);
  const grants = w.f.list("apiConsents").map((p) => w.f.store.get(p));
  assert.equal(grants.length, 1);
  assert.deepEqual([grants[0].event, grants[0].partnerId, grants[0].connectionId], ["granted", "shopify", SHOP]);
  await assert.rejects(S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code, consent}}), (e) => e.code === "claim_used");

  const st = await S.getStatus(w.deps, {uid: "u1"});
  assert.equal(st.available, true);
  assert.equal(st.connections[0].status, "active");
  assert.ok(!/token|secret|Enc/i.test(JSON.stringify(st)));
  assert.deepEqual(await S.getStatus(w.deps, {uid: "u9"}), {available: false, connections: []});

  // Opening the app from Shopify again goes straight to TeeBox.
  const reopen = await S.handleAuth(w.deps, {method: "GET", path: "/start", rawQuery: w.sign({shop: SHOP, timestamp: TS})});
  assert.equal(reopen.headers.Location, C.CONNECTED_TOOLS_URL);

  await assert.rejects(S.disconnect(w.deps, {uid: "u2", data: {shopDomain: SHOP}}), (e) => e.code === "not_found");
  const d = await S.disconnect(w.deps, {uid: "u1", data: {shopDomain: SHOP}});
  assert.equal(d.status, "disconnected");
  assert.equal(w.f.store.has(`shopifySecrets/${SHOP}`), false);
  assert.equal(w.f.store.get(`shopifyConnections/${SHOP}`).status, "disconnected");
  assert.equal(w.f.list("apiConsents").map((p) => w.f.store.get(p).event).sort().join(","), "granted,revoked");
});

test("claim: a reinstall can only be claimed by the account that had the shop", async () => {
  const w = world({expectedUid: null});
  delete w.f.store.get(`shopifyApps/${SHOP}`).expectedUid;
  w.deps.flags = {enabled: true, open: true};
  let {cb} = await install(w);
  await S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code: new URL(cb.headers.Location).searchParams.get("shopify_claim"), consent}});
  assert.equal((await hook(w, "app/uninstalled", {}, {id: "un-1"})).status, 200);
  ({cb} = await install(w));
  const code = new URL(cb.headers.Location).searchParams.get("shopify_claim");
  assert.equal(w.f.store.get(`shopifyConnections/${SHOP}`).previousUid, "u1");
  await assert.rejects(S.claimConnection(w.deps, {uid: "u2", authTime: fresh, data: {code, consent}}), (e) => e.code === "wrong_account");
  assert.equal((await S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code, consent}})).status, "active");
});

test("claim: banned seller refused", async () => {
  const w = world();
  w.f.store.set("users/u1", {banned: true});
  const {cb} = await install(w);
  const code = new URL(cb.headers.Location).searchParams.get("shopify_claim");
  await assert.rejects(S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code, consent}}), (e) => e.code === "seller_disabled");
});

// ---------------------------------------------------------------- webhooks

function hook(w, topic, body, {id = crypto.randomUUID(), sig} = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  return S.handleWebhook(w.deps, {method: "POST", rawBody: raw, headers: {
    "x-shopify-topic": topic, "x-shopify-shop-domain": SHOP, "x-shopify-webhook-id": id,
    "x-shopify-hmac-sha256": sig || w.signBody(raw), "x-shopify-event-id": "ev1", "x-shopify-triggered-at": "2026-12-03T00:00:00Z"}});
}

test("webhook: bad or missing signature is 401; unknown shop is 401; GET is 405", async () => {
  const w = world();
  assert.equal((await hook(w, "app/uninstalled", {}, {sig: crypto.randomBytes(32).toString("base64")})).status, 401);
  assert.equal((await S.handleWebhook(w.deps, {method: "POST", rawBody: Buffer.from("{}"), headers: {"x-shopify-topic": "shop/redact", "x-shopify-shop-domain": SHOP}})).status, 401);
  const other = await S.handleWebhook(w.deps, {method: "POST", rawBody: Buffer.from("{}"), headers: {"x-shopify-topic": "shop/redact",
    "x-shopify-shop-domain": "nobody.myshopify.com", "x-shopify-webhook-id": "w1", "x-shopify-hmac-sha256": w.signBody("{}")}});
  assert.equal(other.status, 401);
  assert.equal((await S.handleWebhook(w.deps, {method: "GET", headers: {}})).status, 405);
  assert.equal(w.f.list("shopifyEvents").length, 0, "nothing recorded for an unverified request");
});

test("webhook app/uninstalled: tokens deleted at once, connection uninstalled, duplicate delivery does nothing", async () => {
  const w = world();
  const {cb} = await install(w);
  await S.claimConnection(w.deps, {uid: "u1", authTime: fresh, data: {code: new URL(cb.headers.Location).searchParams.get("shopify_claim"), consent}});
  const r = await hook(w, "app/uninstalled", {id: 1, shop_id: 1, email: "owner@example.com"}, {id: "wh-1"});
  assert.equal(r.status, 200);
  assert.equal(w.f.store.has(`shopifySecrets/${SHOP}`), false);
  const conn = w.f.store.get(`shopifyConnections/${SHOP}`);
  assert.deepEqual([conn.status, conn.listingsPendingOffSale], ["uninstalled", true]);
  const ev = w.f.store.get("shopifyEvents/wh-1");
  assert.equal(ev.status, "done");
  assert.ok(!JSON.stringify(ev).includes("owner@example.com"), "payload trimmed to ids");
  const writes = w.f.writes.length;
  assert.equal((await hook(w, "app/uninstalled", {id: 1}, {id: "wh-1"})).status, 200);
  assert.deepEqual(w.f.writes.slice(writes).map((x) => x.op + " " + x.path), ["create shopifyEvents/wh-1"],
      "duplicate: only the refused create, nothing else written");
});

test("webhook shop/redact: everything keyed to the shop is deleted; TeeBox listings stay", async () => {
  const w = world();
  await install(w);
  const item = `shopifyItems/${D.shopKey(SHOP)}_21`;
  w.f.store.set(item, {shopDomain: SHOP});
  w.f.store.set("shopifyLinks/L1", {shopDomain: SHOP, itemId: "x"});
  w.f.store.set("shopifySyncLog/a", {shopDomain: SHOP});
  w.f.store.set("shopifyItems/other_1", {shopDomain: "other.myshopify.com"});
  w.f.store.set("listings/L1", {title: "x", sellerId: "u1"});
  assert.equal((await hook(w, "shop/redact", {shop_id: 1, shop_domain: SHOP}, {id: "wh-r"})).status, 200);
  for (const p of [`shopifyConnections/${SHOP}`, `shopifySecrets/${SHOP}`, item, "shopifyLinks/L1", "shopifySyncLog/a"]) {
    assert.equal(w.f.store.has(p), false, p);
  }
  assert.equal(w.f.list("shopifyClaims").length, 0);
  assert.equal(w.f.list("shopifyOAuthStates").length, 0);
  assert.ok(w.f.store.has("shopifyItems/other_1"), "other shops untouched");
  assert.ok(w.f.store.has("listings/L1"), "listings untouched");
  assert.equal(w.f.store.get("shopifyEvents/wh-r").status, "done");
});

test("webhook customers/* compliance: verified, 200, nothing kept; stock topics queued for the worker (ignored when the switch is off)", async () => {
  const w = world();
  for (const t of ["customers/data_request", "customers/redact"]) {
    const r = await hook(w, t, {customer: {id: 5, email: "c@example.com"}, orders_requested: [1]}, {id: "c-" + t.length});
    assert.equal(r.status, 200);
    const ev = w.f.store.get("shopifyEvents/c-" + t.length);
    assert.deepEqual([ev.status, ev.payload], ["done", {}]);
  }
  // 2026-12-11: the stock-webhook switch ships ON: the event is queued for shopifyEventWorker; the webhook itself changes no listing.
  await hook(w, "inventory_levels/update", {inventory_item_id: 21, location_id: 9, available: 0}, {id: "inv-1"});
  assert.equal(w.f.store.get("shopifyEvents/inv-1").status, "queued");
  // switch off: recorded and ignored, as in phase 1
  const flags = w.deps.flags;
  w.deps.flags = {...(flags || {}), syncWebhooks: false};
  await hook(w, "inventory_levels/update", {inventory_item_id: 21, location_id: 9, available: 0}, {id: "inv-2"});
  w.deps.flags = flags;
  assert.equal(w.f.store.get("shopifyEvents/inv-2").status, "ignored");
  assert.equal(w.f.list("listings").length, 0);
});

test("webhook: a failed attempt is retried on the next delivery", async () => {
  const w = world();
  await install(w);
  w.f.fail(/^shopifySecrets\//, 1);
  assert.equal((await hook(w, "app/uninstalled", {}, {id: "wh-x"})).status, 500);
  assert.equal(w.f.store.get("shopifyEvents/wh-x").status, "retry");
  assert.equal((await hook(w, "app/uninstalled", {}, {id: "wh-x"})).status, 200);
  assert.equal(w.f.store.get("shopifyEvents/wh-x").status, "done");
  assert.equal(w.f.store.has(`shopifySecrets/${SHOP}`), false);
});

// ---------------------------------------------------------------- document shapes

test("documents: ids, registry validation, no tokens outside shopifySecrets", () => {
  assert.equal(D.shopKey(SHOP), "some-shop");
  assert.equal(D.itemId(SHOP, "gid://shopify/InventoryItem/123"), "some-shop_123");
  assert.throws(() => D.itemId(SHOP, "123"));
  assert.equal(D.numericId("gid://shopify/Product/9"), "9");
  assert.equal(D.numericId("gid://shopify/Product/9/../x"), null);
  const good = {shopDomain: SHOP, clientId: "client_abc12345", secretName: "shopify-app-some-shop", distribution: "custom", status: "registered"};
  assert.equal(D.validateAppRegistry(good, SHOP).ok, true);
  for (const name of ["SHOPIFY_TOKEN_KEY", "RESEND_API_KEY", "shopify-app-", "shopify-app-X", "projects/p/secrets/x"]) {
    assert.deepEqual(D.validateAppRegistry({...good, secretName: name}, SHOP).errors, ["secretName"], name);
  }
  assert.deepEqual(D.validateAppRegistry(good, "other.myshopify.com").errors, ["shopDomain"]);
  assert.throws(() => D.assertNoTokens({a: {accessToken: "x"}}), /outside shopifySecrets/);
  assert.throws(() => D.buildSecretsDoc({accessTokenEnc: "plain", refreshTokenEnc: "stk1.x"}, 0), /sealed/);
  assert.deepEqual(D.chooseLocation([{id: "a", isActive: true}, {id: "b", isActive: true}]).blockedReason, "multi_location_choose_one");
  assert.deepEqual(D.chooseLocation([{id: "a", isActive: true}, {id: "b", isActive: false}]).locationGid, "a");
  assert.equal(D.chooseLocation([]).blockedReason, "no_location");
  assert.equal(S.authStep("/start"), "start");
  assert.equal(S.authStep("/shopifyAuth/callback/"), "callback");
  assert.equal(S.authStep("/start/x"), null);
});

test("documents: item doc from a mapped variant starts needs_info or blocked", () => {
  const M = require("../../lib/shopify/mapping");
  const p = {id: "gid://shopify/Product/1", title: "Odyssey Putter", vendor: "Odyssey", status: "ACTIVE",
    media: [{image: {url: "https://cdn.shopify.com/a.jpg"}}],
    variants: [{id: "gid://shopify/ProductVariant/2", title: "Default Title", price: "120", inventoryPolicy: "DENY",
      inventoryItem: {id: "gid://shopify/InventoryItem/3", tracked: true, inventoryLevel: {quantities: [{name: "available", quantity: 1}]}}}]};
  const [it] = M.mapProduct(p, {shopCurrency: "USD"}).items;
  const doc = D.buildItemDoc(it, {shopDomain: SHOP, uid: "u1", now: 1});
  assert.equal(doc.state, "needs_info");
  assert.equal(doc.teeboxSoldSynced, 0);
  assert.deepEqual(doc.draft, {});
  const blocked = D.buildItemDoc({...it, blockedReason: "not_tracked"}, {shopDomain: SHOP, uid: "u1", now: 1});
  assert.equal(blocked.state, "blocked");
  const ev = D.buildEventDoc({webhookId: "w", shopDomain: SHOP, topic: "t", status: "received", nowMs: NOW, at: (ms) => ms, now: 0});
  assert.equal(ev.expireAt, NOW + 14 * 86400000);
});

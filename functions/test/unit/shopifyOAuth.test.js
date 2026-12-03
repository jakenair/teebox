"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const O = require("../../lib/shopify/oauth");
const W = require("../../lib/shopify/webhooks");
const C = require("../../lib/shopify/config");

// Shopify's own documented example (secret "hush").
const DOC_QUERY = "code=0907a61c0c8d55e99db179b68161bc00&shop=some-shop.myshopify.com&state=0.6784241404160823&timestamp=1337178173";
const DOC_HMAC = "700e2dadb827fcc8609e9d5ce208b2e9cdaab9df07390d2cbca10d7c328fc4bf";

test("callback hmac: Shopify's documented vector verifies, in any parameter order", () => {
  assert.equal(O.verifyQueryHmac(`${DOC_QUERY}&hmac=${DOC_HMAC}`, "hush"), true);
  assert.equal(O.verifyQueryHmac(`hmac=${DOC_HMAC}&timestamp=1337178173&state=0.6784241404160823&shop=some-shop.myshopify.com&code=0907a61c0c8d55e99db179b68161bc00`, "hush"), true);
  assert.equal(O.verifyQueryHmac({code: "0907a61c0c8d55e99db179b68161bc00", shop: "some-shop.myshopify.com",
    state: "0.6784241404160823", timestamp: "1337178173", hmac: DOC_HMAC}, "hush"), true, "parsed object form");
  assert.equal(O.signedMessage(`${DOC_QUERY}&hmac=${DOC_HMAC}`), DOC_QUERY);
});

test("callback hmac: tampered, wrong secret, missing, repeated or malformed hmac is rejected", () => {
  const ok = `${DOC_QUERY}&hmac=${DOC_HMAC}`;
  assert.equal(O.verifyQueryHmac(ok.replace("some-shop", "evil-shop"), "hush"), false, "shop changed");
  assert.equal(O.verifyQueryHmac(ok.replace("0907a61c", "0907a61d"), "hush"), false, "code changed");
  assert.equal(O.verifyQueryHmac(ok + "&extra=1", "hush"), false, "parameter added");
  assert.equal(O.verifyQueryHmac(ok, "not-hush"), false, "wrong secret");
  assert.equal(O.verifyQueryHmac(ok, ""), false, "no secret");
  assert.equal(O.verifyQueryHmac(DOC_QUERY, "hush"), false, "no hmac");
  assert.equal(O.verifyQueryHmac(`${ok}&hmac=${DOC_HMAC}`, "hush"), false, "two hmacs");
  assert.equal(O.verifyQueryHmac(`${DOC_QUERY}&hmac=${DOC_HMAC.slice(0, 62)}`, "hush"), false, "short hmac");
  assert.equal(O.verifyQueryHmac(`${DOC_QUERY}&hmac=${"z".repeat(64)}`, "hush"), false, "not hex");
});

test("shop domain: the anchored myshopify.com pattern", () => {
  for (const good of ["some-shop.myshopify.com", "A1.myshopify.com", "x.myshopify.com", "Example-Golf.myshopify.com"]) {
    assert.ok(O.normalizeShop(good), good);
  }
  assert.equal(O.normalizeShop("Example-Golf.myshopify.com"), "example-golf.myshopify.com");
  for (const bad of ["", "myshopify.com", ".myshopify.com", "-shop.myshopify.com", "shop.myshopify.com.evil.com",
    "evil.com/shop.myshopify.com", "https://shop.myshopify.com", "shop.myshopify.com/", "shop.myshopify.com ",
    " shop.myshopify.com", "shop.myshopify.com\n", "a.b.myshopify.com", "shop_x.myshopify.com", "shop.shopify.com",
    "shop.myshopify.co", "shop%2Emyshopify.com", "shop.myshopify.com:443", "x".repeat(250) + ".myshopify.com", null, 42, ["a.myshopify.com"]]) {
    assert.equal(O.normalizeShop(bad), null, JSON.stringify(bad));
  }
  assert.throws(() => O.buildAuthorizeUrl({shop: "evil.com", clientId: "abc", redirectUri: C.REDIRECT_URI, state: "s"}), /myshopify/);
});

test("authorize URL: shop host, the four scopes, the exact redirect, the state; no per-user grant", () => {
  const u = new URL(O.buildAuthorizeUrl({shop: "some-shop.myshopify.com", clientId: "client123", redirectUri: C.REDIRECT_URI, state: "st8"}));
  assert.equal(u.origin + u.pathname, "https://some-shop.myshopify.com/admin/oauth/authorize");
  assert.equal(u.searchParams.get("client_id"), "client123");
  assert.equal(u.searchParams.get("scope"), "read_products,read_inventory,write_inventory,read_locations");
  assert.equal(u.searchParams.get("redirect_uri"), "https://us-central1-teebox-market.cloudfunctions.net/shopifyAuth/callback");
  assert.equal(u.searchParams.get("state"), "st8");
  assert.equal(u.searchParams.has("grant_options[]"), false);
});

test("state: random, stored as a hash, expires, single shop", () => {
  const now = 1_800_000_000_000;
  const a = O.createState({shop: "some-shop.myshopify.com", nowMs: now});
  const b = O.createState({shop: "some-shop.myshopify.com", nowMs: now});
  assert.notEqual(a.state, b.state);
  assert.equal(a.hash, crypto.createHash("sha256").update(a.state).digest("hex"));
  assert.ok(!JSON.stringify(a.record).includes(a.state), "the record never holds the state itself");
  assert.equal(O.stateProblem(a.record, {shop: "some-shop.myshopify.com", nowMs: now + 1000}), null);
  assert.equal(O.stateProblem(a.record, {shop: "other.myshopify.com", nowMs: now}), "state_shop_mismatch");
  assert.equal(O.stateProblem(a.record, {shop: "some-shop.myshopify.com", nowMs: now + C.STATE_TTL_MS}), "state_expired");
  assert.equal(O.stateProblem({...a.record, used: true}, {shop: "some-shop.myshopify.com", nowMs: now}), "state_used");
  assert.equal(O.stateProblem(null, {shop: "some-shop.myshopify.com", nowMs: now}), "unknown_state");
});

test("signed request timestamp: within an hour either way", () => {
  const now = 1337178173 * 1000;
  assert.equal(O.timestampFresh("1337178173", now), true);
  assert.equal(O.timestampFresh(String(1337178173 - 3601), now), false);
  assert.equal(O.timestampFresh(String(1337178173 + 3601), now), false);
  assert.equal(O.timestampFresh("abc", now), false);
});

test("start request: only a signed request with a valid shop starts OAuth (open question 9.1)", () => {
  assert.deepEqual(O.classifyStartRequest(`shop=some-shop.myshopify.com&timestamp=1&hmac=${DOC_HMAC}`), {kind: "shopify_signed", shop: "some-shop.myshopify.com"});
  assert.equal(O.classifyStartRequest("shop=some-shop.myshopify.com").why, "unsigned");
  assert.equal(O.classifyStartRequest("shop=evil.com&timestamp=1&hmac=aa").why, "bad_shop");
  assert.equal(O.classifyStartRequest("shop=a.myshopify.com&shop=b.myshopify.com&timestamp=1&hmac=aa").why, "bad_shop", "repeated shop");
});

test("token request: expiring=1, form encoded; refresh uses grant_type=refresh_token", () => {
  const secret = crypto.randomBytes(16).toString("hex");
  const r = O.accessTokenRequest({shop: "some-shop.myshopify.com", clientId: "cid", clientSecret: secret, code: "abc"});
  assert.equal(r.url, "https://some-shop.myshopify.com/admin/oauth/access_token");
  const body = new URLSearchParams(r.body);
  assert.equal(body.get("expiring"), "1");
  assert.equal(body.get("code"), "abc");
  assert.equal(r.headers["Content-Type"], "application/x-www-form-urlencoded");
  const f = new URLSearchParams(O.refreshTokenRequest({shop: "some-shop.myshopify.com", clientId: "cid", clientSecret: secret, refreshToken: "rt"}).body);
  assert.equal(f.get("grant_type"), "refresh_token");
  assert.equal(f.get("refresh_token"), "rt");
});

test("token response: expiring tokens only; scopes; write implies read", () => {
  const now = 1_000_000;
  const t = O.parseTokenResponse({access_token: "at", expires_in: 3600, refresh_token: "rt", refresh_token_expires_in: 7776000,
    scope: "read_products,write_inventory,read_locations"}, now);
  assert.equal(t.accessTokenExpiresAtMs, now + 3600000);
  assert.equal(t.refreshTokenExpiresAtMs, now + 7776000000);
  assert.deepEqual(O.missingScopes(t.scopes), []);
  assert.deepEqual(O.missingScopes(["read_products", "read_inventory"]), ["write_inventory", "read_locations"]);
  assert.throws(() => O.parseTokenResponse({access_token: "at", scope: "read_products"}, now), (e) => e.code === "token_not_expiring");
  assert.throws(() => O.parseTokenResponse({}, now), (e) => e.code === "token_missing");
});

test("webhook hmac: base64 of the raw body (vector computed with openssl)", () => {
  const body = "{\"shop_id\":954889,\"shop_domain\":\"some-shop.myshopify.com\"}";
  const sig = "Tr2c7Me17fTQwz4kN7AGPjEn0lRCShuYgLnmDSgxA4k=";
  assert.equal(W.verifyWebhookHmac(Buffer.from(body), sig, "hush"), true);
  assert.equal(W.verifyWebhookHmac(body, sig, "hush"), true);
  assert.equal(W.verifyWebhookHmac(Buffer.from(body.replace("954889", "954880")), sig, "hush"), false, "body changed");
  assert.equal(W.verifyWebhookHmac(Buffer.from(JSON.stringify(JSON.parse(body), null, 1)), sig, "hush"), false, "re-serialised body");
  assert.equal(W.verifyWebhookHmac(Buffer.from(body), sig, "wrong"), false);
  assert.equal(W.verifyWebhookHmac(Buffer.from(body), "", "hush"), false);
  assert.equal(W.verifyWebhookHmac(Buffer.from(body), sig.slice(0, -4), "hush"), false);
  assert.equal(W.verifyWebhookHmac(Buffer.from(body), "!!" + sig, "hush"), false, "junk characters");
  assert.equal(W.verifyWebhookHmac(undefined, sig, "hush"), false);
});

test("webhook routing and payload trimming keep no customer data", () => {
  assert.equal(W.routeTopic("app/uninstalled"), "uninstall");
  assert.equal(W.routeTopic("shop/redact"), "shop_redact");
  assert.equal(W.routeTopic("customers/redact"), "customer_compliance");
  assert.equal(W.routeTopic("customers/data_request"), "customer_compliance");
  assert.equal(W.routeTopic("inventory_levels/update"), "later");
  assert.equal(W.routeTopic("orders/create"), "unknown");
  assert.deepEqual(W.trimPayload("customers/redact", {customer: {email: "a@b.c"}, orders_to_redact: [1]}), {});
  assert.deepEqual(W.trimPayload("inventory_levels/update", {inventory_item_id: 5, location_id: 7, available: 3, x: {y: 1}}),
      {inventory_item_id: "5", location_id: "7"});
});

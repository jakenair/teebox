"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const K = require("../../lib/shopify/tokenCrypto");
const R = require("../../lib/shopify/tokenRefresh");
const {fakeFirestore} = require("./helpers/fakeFirestore");

const SHOP = "some-shop.myshopify.com";
const fakeKey = () => crypto.randomBytes(32).toString("hex"); // generated per test run, never a real key
const fakeToken = (p) => p + crypto.randomBytes(16).toString("hex");

test("seal: round trip; the envelope never contains the token", () => {
  const ring = K.makeKeyring([fakeKey()]);
  const tok = fakeToken("shpat_");
  const env = K.encryptToken(ring, tok, K.aadFor(SHOP, "access"));
  assert.match(env, /^stk1\.[0-9a-f]{8}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(!env.includes(tok));
  assert.equal(K.decryptToken(ring, env, K.aadFor(SHOP, "access")), tok);
  assert.notEqual(K.encryptToken(ring, tok, K.aadFor(SHOP, "access")), env, "fresh IV every time");
});

test("seal: wrong key, other shop, other field, tampering all fail", () => {
  const ring = K.makeKeyring([fakeKey()]);
  const env = K.encryptToken(ring, fakeToken("t"), K.aadFor(SHOP, "access"));
  const code = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };
  assert.equal(code(() => K.decryptToken(K.makeKeyring([fakeKey()]), env, K.aadFor(SHOP, "access"))), "unknown_key");
  // Same key id but a different key can't happen by construction; a forged id with another key:
  const other = K.makeKeyring([fakeKey()]);
  const forged = env.replace(/^stk1\.[0-9a-f]{8}/, `stk1.${other.currentId}`);
  assert.equal(code(() => K.decryptToken(other, forged, K.aadFor(SHOP, "access"))), "decrypt_failed");
  assert.equal(code(() => K.decryptToken(ring, env, K.aadFor("other-shop.myshopify.com", "access"))), "decrypt_failed", "copied to another shop");
  assert.equal(code(() => K.decryptToken(ring, env, K.aadFor(SHOP, "refresh"))), "decrypt_failed", "moved to the refresh field");
  const parts = env.split(".");
  const flip = (s) => { const b = Buffer.from(s, "base64url"); b[0] ^= 1; return b.toString("base64url"); };
  for (const i of [2, 3, 4]) {
    const p = [...parts]; p[i] = flip(p[i]);
    assert.equal(code(() => K.decryptToken(ring, p.join("."), K.aadFor(SHOP, "access"))), "decrypt_failed", `part ${i} (iv, ciphertext, tag)`);
  }
  for (const bad of ["", "stk1", "stk2." + parts.slice(1).join("."), parts.slice(0, 4).join("."), env + ".x", null]) {
    assert.equal(code(() => K.decryptToken(ring, bad, K.aadFor(SHOP, "access"))), "bad_envelope", String(bad));
  }
});

test("key: 32 bytes as hex or base64 only; errors never echo the value", () => {
  const raw = crypto.randomBytes(32);
  assert.deepEqual(K.parseKey(raw.toString("hex")), raw);
  assert.deepEqual(K.parseKey(raw.toString("base64")), raw);
  assert.deepEqual(K.parseKey(raw.toString("base64url")), raw);
  for (const bad of ["", "short", crypto.randomBytes(16).toString("hex"), crypto.randomBytes(33).toString("base64"), null]) {
    assert.throws(() => K.parseKey(bad), (e) => e.code === "bad_key_length" && !String(e.message).includes(String(bad || "§")));
  }
  assert.throws(() => K.makeKeyring([]), (e) => e.code === "no_key");
});

test("rotation: new key seals, old envelopes still open, needsReseal says which", () => {
  const oldK = fakeKey(); const newK = fakeKey();
  const oldRing = K.makeKeyring([oldK]);
  const env = K.encryptToken(oldRing, "tok-old", K.aadFor(SHOP, "access"));
  const ring = K.makeKeyring([newK, oldK]);
  assert.equal(K.decryptToken(ring, env, K.aadFor(SHOP, "access")), "tok-old");
  assert.equal(K.needsReseal(ring, env), true);
  const env2 = K.encryptToken(ring, "tok-new", K.aadFor(SHOP, "access"));
  assert.equal(K.needsReseal(ring, env2), false);
  assert.throws(() => K.decryptToken(oldRing, env2, K.aadFor(SHOP, "access")), (e) => e.code === "unknown_key");
});

// ---------------------------------------------------------------- refresh

const NOW = 1_800_000_000_000;
const MIN = 60000;

test("decide: use with more than 5 minutes left; refresh otherwise; wait on another's live lease; reauth when the refresh token is gone", () => {
  const base = {accessTokenEnc: "a", refreshTokenEnc: "r", accessTokenExpiresAt: NOW + 30 * MIN, refreshTokenExpiresAt: NOW + 80 * 86400000};
  assert.equal(R.decide(base, NOW, "w1"), "use");
  assert.equal(R.decide({...base, accessTokenExpiresAt: NOW + 5 * MIN}, NOW, "w1"), "refresh", "exactly 5 minutes left refreshes");
  assert.equal(R.decide({...base, accessTokenExpiresAt: NOW - 1}, NOW, "w1"), "refresh");
  const leased = {...base, accessTokenExpiresAt: NOW, refreshLease: {holder: "w2", until: NOW + 10000}};
  assert.equal(R.decide(leased, NOW, "w1"), "wait");
  assert.equal(R.decide(leased, NOW, "w2"), "refresh", "own lease");
  assert.equal(R.decide({...leased, refreshLease: {holder: "w2", until: NOW - 1}}, NOW, "w1"), "refresh", "expired lease is free");
  assert.equal(R.decide({...base, accessTokenExpiresAt: NOW, refreshTokenExpiresAt: NOW}, NOW, "w1"), "reauth");
  assert.equal(R.decide({...base, accessTokenExpiresAt: NOW, refreshTokenEnc: null}, NOW, "w1"), "reauth");
  assert.equal(R.decide(null, NOW, "w1"), "reauth");
});

test("auth failures: needs_reauth only after 3 in a row over at least 15 minutes; a success resets", () => {
  let c = {};
  c = {...c, ...R.authFailureUpdate(c, NOW, false)};
  assert.equal(c.needsReauth, false);
  c = {...c, ...R.authFailureUpdate(c, NOW + MIN, false)};
  c = {...c, ...R.authFailureUpdate(c, NOW + 2 * MIN, false)};
  assert.equal(c.consecutiveAuthFailures, 3);
  assert.equal(c.needsReauth, false, "three quick failures are not enough");
  c = {...c, ...R.authFailureUpdate(c, NOW + 15 * MIN, false)};
  assert.equal(c.needsReauth, true);
  assert.deepEqual(R.authFailureUpdate(c, NOW + 16 * MIN, true), {consecutiveAuthFailures: 0, firstAuthFailureAt: null, needsReauth: false});
});

test("refresh failure classification (open question: Shopify's exact error body)", () => {
  assert.equal(R.classifyRefreshFailure(400, {error: "invalid_grant"}), "invalid");
  assert.equal(R.classifyRefreshFailure(401, {}), "invalid");
  assert.equal(R.classifyRefreshFailure(400, {error: "something_else"}), "transient");
  assert.equal(R.classifyRefreshFailure(502, {error: "invalid_grant"}), "transient");
  assert.equal(R.classifyRefreshFailure(undefined, null), "transient");
});

function seeded(ring, {accessExp, access = "at-old", refresh = "rt-old", lease = null}) {
  const f = fakeFirestore({[`shopifySecrets/${SHOP}`]: {
    ...R.sealedTokenFields(ring, SHOP, {accessToken: access, accessTokenExpiresAtMs: accessExp,
      refreshToken: refresh, refreshTokenExpiresAtMs: NOW + 80 * 86400000}),
    refreshLease: lease}});
  return f;
}

test("getAccessToken: fresh token used without calling Shopify", async () => {
  const ring = K.makeKeyring([fakeKey()]);
  const f = seeded(ring, {accessExp: NOW + 30 * MIN});
  let calls = 0;
  const tok = await R.getAccessToken({db: f.db, keyring: ring, shop: SHOP, holder: "w1", nowMs: () => NOW,
    refresh: async () => { calls++; }});
  assert.equal(tok, "at-old");
  assert.equal(calls, 0);
});

test("getAccessToken: refresh stores BOTH rotated tokens, sealed, and releases the lease", async () => {
  const ring = K.makeKeyring([fakeKey()]);
  const f = seeded(ring, {accessExp: NOW + MIN});
  const seen = [];
  const tok = await R.getAccessToken({db: f.db, keyring: ring, shop: SHOP, holder: "w1", nowMs: () => NOW,
    refresh: async ({refreshToken}) => {
      seen.push(refreshToken);
      return {accessToken: "at-new", accessTokenExpiresAtMs: NOW + 60 * MIN, refreshToken: "rt-new", refreshTokenExpiresAtMs: NOW + 90 * 86400000};
    }});
  assert.equal(tok, "at-new");
  assert.deepEqual(seen, ["rt-old"]);
  const s = f.store.get(`shopifySecrets/${SHOP}`);
  assert.equal(s.refreshLease, null);
  assert.equal(K.decryptToken(ring, s.refreshTokenEnc, K.aadFor(SHOP, "refresh")), "rt-new", "the rotated refresh token is kept");
  assert.equal(K.decryptToken(ring, s.accessTokenEnc, K.aadFor(SHOP, "access")), "at-new");
  assert.ok(!JSON.stringify(s).includes("rt-new") && !JSON.stringify(s).includes("at-new"), "stored sealed only");
});

test("getAccessToken: two workers at once make ONE refresh call; the loser waits and re-reads", async () => {
  const ring = K.makeKeyring([fakeKey()]);
  const f = seeded(ring, {accessExp: NOW + MIN});
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const refresh = async () => {
    calls++;
    await gate;
    return {accessToken: "at-new", accessTokenExpiresAtMs: NOW + 60 * MIN, refreshToken: "rt-new", refreshTokenExpiresAtMs: NOW + 90 * 86400000};
  };
  let waits = 0;
  const sleep = async () => { waits++; release(); await new Promise((r) => setImmediate(r)); };
  const a = R.getAccessToken({db: f.db, keyring: ring, shop: SHOP, holder: "w1", nowMs: () => NOW, refresh, sleep});
  const b = R.getAccessToken({db: f.db, keyring: ring, shop: SHOP, holder: "w2", nowMs: () => NOW, refresh, sleep});
  const [ta, tb] = await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.ok(waits >= 1);
  assert.equal(ta, "at-new");
  assert.equal(tb, "at-new");
});

test("getAccessToken: an invalid refresh releases the lease and says reconnect; the old refresh token is kept", async () => {
  const ring = K.makeKeyring([fakeKey()]);
  const f = seeded(ring, {accessExp: NOW - 1});
  await assert.rejects(R.getAccessToken({db: f.db, keyring: ring, shop: SHOP, holder: "w1", nowMs: () => NOW,
    refresh: async () => { const e = new Error("x"); e.status = 400; e.body = {error: "invalid_grant"}; throw e; }}),
  (e) => e.code === "refresh_invalid");
  const s = f.store.get(`shopifySecrets/${SHOP}`);
  assert.equal(s.refreshLease, null);
  assert.equal(K.decryptToken(ring, s.refreshTokenEnc, K.aadFor(SHOP, "refresh")), "rt-old");
  await assert.rejects(R.getAccessToken({db: f.db, keyring: ring, shop: SHOP, holder: "w1", nowMs: () => NOW,
    refresh: async () => { const e = new Error("x"); e.status = 503; throw e; }}), (e) => e.code === "refresh_failed");
});

test("getAccessToken: a lease that is never released makes the caller give up, not refresh twice", async () => {
  const ring = K.makeKeyring([fakeKey()]);
  const f = seeded(ring, {accessExp: NOW - 1, lease: {holder: "stuck", until: NOW + 20000}});
  let calls = 0;
  await assert.rejects(R.getAccessToken({db: f.db, keyring: ring, shop: SHOP, holder: "w1", nowMs: () => NOW,
    sleep: async () => {}, refresh: async () => { calls++; }}), (e) => e.code === "lease_busy");
  assert.equal(calls, 0);
});

test("getAccessToken: no secrets document means reconnect", async () => {
  const f = fakeFirestore();
  await assert.rejects(R.getAccessToken({db: f.db, keyring: K.makeKeyring([fakeKey()]), shop: SHOP, holder: "w1",
    nowMs: () => NOW, refresh: async () => {}}), (e) => e.code === "needs_reauth");
});

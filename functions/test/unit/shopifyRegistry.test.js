"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const R = require("../../lib/shopify/registry");
const D = require("../../lib/shopify/docs");
const {fakeFirestore} = require("./helpers/fakeFirestore");

const SHOP = "teebox-sync-test.myshopify.com";
const CID = "0123456789abcdef0123456789abcdef"; // a made-up 32-hex client id

test("register: writes a valid 'registered' row with the secret NAME only; client id is required and not a placeholder", async () => {
  const f = fakeFirestore();
  for (const bad of ["", "<CLIENT_ID_FROM_DEV_DASHBOARD>", "PASTE_CLIENT_ID", "todo"]) {
    await assert.rejects(R.register(f.db, {shop: SHOP, clientId: bad, expectedUid: "u1", now: 1}), /client-id/);
  }
  await assert.rejects(R.register(f.db, {shop: SHOP, clientId: CID, now: 1}), /--uid/);
  await assert.rejects(R.register(f.db, {shop: "evil.com", clientId: CID, expectedUid: "u1", now: 1}), /myshopify/);
  await assert.rejects(R.register(f.db, {shop: SHOP, clientId: CID, expectedUid: "u1", secretName: "SHOPIFY_TOKEN_KEY", now: 1}), /secretName/);
  const r = await R.register(f.db, {shop: SHOP, clientId: CID, expectedUid: "u1", now: 1});
  assert.deepEqual(r, {shop: SHOP, secretName: "shopify-app-teebox-sync-test", created: true});
  const row = f.store.get(`shopifyApps/${SHOP}`);
  assert.equal(D.validateAppRegistry(row, SHOP).ok, true);
  assert.equal(row.status, "registered");
  assert.ok(!Object.keys(row).some((k) => /^secret$|token/i.test(k)));
});

test("disable / enable / list; allow / disallow the test lists; pause", async () => {
  const f = fakeFirestore();
  await R.register(f.db, {shop: SHOP, clientId: CID, expectedUid: "u1", now: 1});
  assert.deepEqual(await R.setStatus(f.db, {shop: SHOP, status: "disabled", reason: "x", now: 2}), {shop: SHOP, status: "disabled"});
  assert.equal((await R.list(f.db))[0].status, "disabled");
  await R.setStatus(f.db, {shop: SHOP, status: "registered", now: 3});
  await assert.rejects(R.setStatus(f.db, {shop: "nope.myshopify.com", status: "disabled", now: 3}), /no registry row/);
  await assert.rejects(R.setStatus(f.db, {shop: SHOP, status: "installed", now: 3}), /status/);
  const a = await R.setTestAccess(f.db, {shop: SHOP, uid: "u1", allow: true, now: 4});
  assert.deepEqual(a, {testShops: [SHOP], testUids: ["u1"], paused: true}, "a new config doc starts paused");
  await R.setPaused(f.db, {paused: false, now: 5});
  const b = await R.setTestAccess(f.db, {shop: SHOP, uid: "u1", allow: false, now: 6});
  assert.deepEqual(b, {testShops: [], testUids: [], paused: false});
});

test("the script never reads or prints a secret value", () => {
  const src = readFileSync(path.join(__dirname, "..", "..", "scripts", "shopify-app.cjs"), "utf8");
  assert.ok(!/secretmanager|accessSecretVersion|versions\/latest|process\.env\.[A-Z_]*SECRET/i.test(src));
  assert.ok(!/client-secret/i.test(src.replace(/\/\/.*$/gm, "")), "no --client-secret argument");
});

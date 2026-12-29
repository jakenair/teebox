"use strict";
// Refund restock (once per order) and optional per-shop price markup.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {fakeFirestore, Timestamp, FieldValue} = require("./helpers/fakeFirestore");
const K = require("../../lib/shopify/tokenCrypto");
const {sealedTokenFields} = require("../../lib/shopify/tokenRefresh");
const importer = require("../../lib/shopify/importer");
const publisher = require("../../lib/shopify/publisher");
const syncCore = require("../../lib/shopify/syncCore");
const soldSync = require("../../lib/shopify/soldSync");
const markup = require("../../lib/shopify/markup");
const registry = require("../../lib/shopify/registry");
const C = require("../../lib/shopify/config");

const SHOP = "teebox-sync-test.myshopify.com";
const LOC = "gid://shopify/Location/9";
const DRAFT = {category: "driver", condition: "Very Good", specs: {model: "Qi10", loft: "10.5", flex: "S", dexterity: "RH"}};
const INV = "gid://shopify/InventoryItem/21";
const IID = "teebox-sync-test_21";

const variant = (n, o = {}) => ({id: `gid://shopify/ProductVariant/1${n}`, title: "Default Title", price: "100.00", sku: "S" + n,
  inventoryPolicy: "DENY", selectedOptions: [{name: "Title", value: "Default Title"}], media: {nodes: []},
  inventoryItem: {id: `gid://shopify/InventoryItem/2${n}`, tracked: true, requiresShipping: true,
    inventoryLevel: {quantities: [{name: "available", quantity: 3}]}}, ...o});
const product = (n, o = {}) => ({id: `gid://shopify/Product/${n}`, title: "TaylorMade Qi10 Driver", vendor: "TaylorMade",
  productType: "Drivers", tags: [], status: "ACTIVE", isGiftCard: false, requiresSellingPlan: false,
  descriptionHtml: "<p>Light marks.</p>", description: "Light marks.",
  media: {nodes: [{mediaContentType: "IMAGE", image: {url: `https://cdn.shopify.com/s/files/1/p${n}.jpg?v=1`}}]},
  variants: {nodes: [variant(n)], pageInfo: {hasNextPage: false}}, ...o});

function fakeShop(products) {
  const st = {products, stock: {}, price: {}, status: {}, gone: new Set(), adjust: [], keys: new Map(), fail: false};
  for (const p of products) for (const v of p.variants.nodes) {
    st.stock[v.inventoryItem.id] = v.inventoryItem.inventoryLevel.quantities[0].quantity;
    st.price[v.inventoryItem.id] = v.price; st.status[v.inventoryItem.id] = p.status;
  }
  const answer = (q, vars) => {
    if (q.includes("TeeBoxProducts")) {
      const i = vars.after ? Number(vars.after) : 0;
      const page = st.products.slice(i, i + vars.first);
      return {products: {nodes: page, pageInfo: {hasNextPage: i + vars.first < st.products.length, endCursor: String(i + vars.first)}}};
    }
    if (q.includes("TeeBoxItemState")) {
      if (st.fail) throw Object.assign(new Error("down"), {code: "shopify_down"});
      return {inventoryItem: {id: vars.id, tracked: true, requiresShipping: true,
        inventoryLevel: {quantities: [{name: "available", quantity: st.stock[vars.id]}]},
        variant: {id: "v", price: st.price[vars.id], inventoryPolicy: "DENY", product: {id: "p", status: st.status[vars.id]}}}};
    }
    if (q.includes("TeeBoxSold")) {
      const ch = vars.input.changes[0];
      if (st.keys.has(vars.key)) return st.keys.get(vars.key);
      st.stock[ch.inventoryItemId] += ch.delta; st.adjust.push({key: vars.key, delta: ch.delta});
      const ok = {inventoryAdjustQuantities: {inventoryAdjustmentGroup: {id: "g" + st.adjust.length}, userErrors: []}};
      st.keys.set(vars.key, ok);
      return ok;
    }
    throw new Error("unexpected query");
  };
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    return {ok: true, status: 200, json: async () => ({data: answer(body.query, body.variables)}), headers: {get: () => C.API_VERSION}};
  };
  return {st, fetch};
}

function world() {
  let clock = 1.75e12;
  const ring = K.makeKeyring([crypto.randomBytes(32).toString("hex")]);
  const shop = fakeShop([product(1)]);
  const f = fakeFirestore({
    [`shopifyApps/${SHOP}`]: {shopDomain: SHOP, clientId: "client_abc12345", secretName: "shopify-app-teebox-sync-test", expectedUid: "u1",
      distribution: "custom", status: "registered"},
    "config/shopifySync": {paused: false, testUids: ["u1"], testShops: [SHOP]},
    [`shopifyConnections/${SHOP}`]: {shopDomain: SHOP, uid: "u1", status: "active", locationGid: LOC, currency: "USD", shopName: "Fairway Finds"},
    [`shopifySecrets/${SHOP}`]: sealedTokenFields(ring, SHOP, {accessToken: "at_test", accessTokenExpiresAtMs: clock + 3600e3,
      refreshToken: "rt_test", refreshTokenExpiresAtMs: clock + 90 * 864e5}),
    "users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true},
  });
  const deps = {db: f.db, now: () => clock, nowMs: () => clock, serverNow: () => FieldValue.serverTimestamp(), at: (ms) => Timestamp.fromMillis(ms),
    FieldValue, Timestamp, fetch: shop.fetch, keyring: () => ring, getAppSecret: async () => { throw new Error("not needed"); },
    sleep: async () => {}, log: {info() {}, warn() {}, error() {}},
    auth: {getUser: async (uid) => ({uid, emailVerified: true, disabled: false, providerData: []})},
    scanText: async () => ({clean: true}),
    fetchPhoto: async (u) => ({buffer: Buffer.from(u), contentType: "image/jpeg", ext: "jpg"}),
    storePhoto: async ({uid, listingId, index}) =>
      `https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/${encodeURIComponent(`listings/${uid}/${listingId}/${index}.jpg`)}?alt=media`,
    logError: () => {}};
  return {f, deps, shop};
}

async function publishLive(w) {
  await importer.startImport(w.deps, {shop: SHOP, uid: "u1"});
  const jobs = [...w.f.store.keys()].filter((k) => k.startsWith("shopifyImports/"));
  const jobId = jobs[0].split("/")[1];
  for (let i = 0; i < 20; i++) { const r = await importer.importStep(w.deps, jobId); if (r !== "continued") break; }
  await publisher.saveReview(w.deps, {uid: "u1", itemId: IID, draft: DRAFT});
  await publisher.queuePublish(w.deps, {uid: "u1", shop: SHOP, itemIds: [IID]});
  const r = await publisher.publishOne(w.deps, IID);
  assert.equal(r.state, "live", JSON.stringify(r));
  return r.listingId;
}

test("markup: 0% leaves the price, 5.5% rounds to cents, invalid and negative mean 0", () => {
  assert.equal(markup.applyMarkup(100, 0), 100);
  assert.equal(markup.applyMarkup("100.00", undefined), "100.00");
  assert.equal(markup.applyMarkup(100, 5.5), 105.5);
  assert.equal(markup.applyMarkup(19.99, 5.5), 21.09);
  assert.equal(markup.applyMarkup(249.99, 5.5), 263.74);
  for (const bad of [-1, -5.5, "nope", "", null, 101, NaN]) assert.equal(markup.markupPct(bad), 0, String(bad));
  assert.equal(markup.applyMarkup(80, -4), 80);
  assert.equal(markup.applyMarkup(80, "bad"), 80);
});

test("markup: registry accepts 0 and 5.5 and rejects invalid or negative", async () => {
  const f = fakeFirestore({[`shopifyApps/${SHOP}`]: {shopDomain: SHOP}});
  assert.deepEqual(await registry.setMarkup(f.db, {shop: SHOP, pct: "5.5", now: 1}), {shop: SHOP, priceMarkupPct: 5.5});
  assert.equal(f.store.get(`shopifyApps/${SHOP}`).priceMarkupPct, 5.5);
  assert.equal((await registry.setMarkup(f.db, {shop: SHOP, pct: "0", now: 1})).priceMarkupPct, 0);
  await assert.rejects(registry.setMarkup(f.db, {shop: SHOP, pct: "-2", now: 1}), /markup must be/);
  await assert.rejects(registry.setMarkup(f.db, {shop: SHOP, pct: "abc", now: 1}), /markup must be/);
  await assert.rejects(registry.setMarkup(f.db, {shop: SHOP, pct: "150", now: 1}), /markup must be/);
});

test("markup: publish and a later Shopify price update both use 5.5%", async () => {
  const w = world();
  w.f.store.set(`shopifyApps/${SHOP}`, {...w.f.store.get(`shopifyApps/${SHOP}`), priceMarkupPct: 5.5});
  const listingId = await publishLive(w);
  assert.equal(Number(w.f.store.get("listings/" + listingId).ask), 105.5);
  w.shop.st.price[INV] = "200.00";
  assert.equal(await syncCore.syncItem(w.deps, IID), "edited");
  assert.equal(Number(w.f.store.get("listings/" + listingId).ask), 211);
  // Same Shopify price again: markup is not applied twice.
  assert.equal(await syncCore.syncItem(w.deps, IID), "none");
  assert.equal(Number(w.f.store.get("listings/" + listingId).ask), 211);
});

test("markup: unset markup keeps the Shopify price", async () => {
  const w = world();
  const listingId = await publishLive(w);
  assert.equal(Number(w.f.store.get("listings/" + listingId).ask), 100);
});

test("restock: a refunded order puts its units back once", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.shop.st.stock[INV] = 2;
  assert.equal(await soldSync.queueRestock(w.f.db, {orderId: "pi_1", listingId, units: 1}), "queued");
  assert.equal(await soldSync.pushRestock(w.deps, "pi_1"), "restocked");
  assert.equal(w.shop.st.stock[INV], 3);
  assert.deepEqual(w.shop.st.adjust.at(-1), {key: "teebox-restock-pi_1", delta: 1});
  const logs = [...w.f.store.entries()].filter(([k]) => k.startsWith("shopifySyncLog/")).map(([, v]) => v);
  assert.ok(logs.some((l) => l.outcome === "restocked" && l.orderId === "pi_1"));
});

test("restock: a duplicate call or duplicate queue does not restock twice", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.shop.st.stock[INV] = 2;
  await soldSync.queueRestock(w.f.db, {orderId: "pi_1", listingId, units: 1});
  assert.equal(await soldSync.pushRestock(w.deps, "pi_1"), "restocked");
  assert.equal(await soldSync.queueRestock(w.f.db, {orderId: "pi_1", listingId, units: 1}), "exists");
  assert.equal(await soldSync.pushRestock(w.deps, "pi_1"), "already_restocked");
  assert.equal(w.shop.st.stock[INV], 3);
  assert.equal(w.shop.st.adjust.length, 1);
});

test("restock: a listing that is not Shopify-synced is a no-op", async () => {
  const w = world();
  w.f.store.set("listings/csv1", {source: "csv", sellerId: "u1"});
  await soldSync.queueRestock(w.f.db, {orderId: "pi_csv", listingId: "csv1", units: 1});
  assert.equal(await soldSync.pushRestock(w.deps, "pi_csv"), "not_synced");
  assert.equal(w.shop.st.adjust.length, 0);
  assert.equal(w.f.store.get("shopifyRestockRequests/pi_csv").status, "skipped");
});

test("restock: a Shopify error stays pending and a later retry succeeds once", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.shop.st.stock[INV] = 2;
  await soldSync.queueRestock(w.f.db, {orderId: "pi_err", listingId, units: 1});
  w.shop.st.fail = true;
  assert.equal(await soldSync.pushRestock(w.deps, "pi_err"), "retry");
  assert.equal(w.f.store.get("shopifyRestockRequests/pi_err").status, "pending");
  assert.equal(w.shop.st.stock[INV], 2);
  w.shop.st.fail = false;
  const retried = await soldSync.retryPendingRestocks(w.deps);
  assert.deepEqual(retried, ["restocked"]);
  assert.equal(w.shop.st.stock[INV], 3);
  assert.equal(await soldSync.pushRestock(w.deps, "pi_err"), "already_restocked");
  assert.equal(w.shop.st.stock[INV], 3);
});

test("restock: a double-sale refund is left to the double-sale undo", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.f.store.set("shopifyDoubleSales/inc1", {listingId, cancelledOrderId: "pi_ds", open: true});
  w.shop.st.stock[INV] = 0;
  await soldSync.queueRestock(w.f.db, {orderId: "pi_ds", listingId, units: 1});
  assert.equal(await soldSync.pushRestock(w.deps, "pi_ds"), "double_sale");
  assert.equal(w.shop.st.adjust.length, 0);
});

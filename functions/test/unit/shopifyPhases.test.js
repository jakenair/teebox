"use strict";
// Shopify sync phases 2 to 4 on an in-memory database and a fake Shopify.
// Every value here is made up in the test; nothing talks to a network.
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
const shopApi = require("../../lib/shopify/shopApi");
const S = require("../../lib/shopify/service");
const C = require("../../lib/shopify/config");
const D = require("../../lib/shopify/docs");

const SHOP = "teebox-sync-test.myshopify.com";
const LOC = "gid://shopify/Location/9";
const BUCKET = "https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/";
const DRAFT = {category: "driver", condition: "Very Good", specs: {model: "Qi10", loft: "10.5", flex: "S", dexterity: "RH"}};

const variant = (n, o = {}) => ({id: `gid://shopify/ProductVariant/1${n}`, title: "Default Title", price: "249.99", sku: "S" + n,
  inventoryPolicy: "DENY", selectedOptions: [{name: "Title", value: "Default Title"}], media: {nodes: []},
  inventoryItem: {id: `gid://shopify/InventoryItem/2${n}`, tracked: true, requiresShipping: true,
    inventoryLevel: {quantities: [{name: "available", quantity: 3}]}}, ...o});
const product = (n, o = {}) => ({id: `gid://shopify/Product/${n}`, title: "TaylorMade Qi10 Driver", vendor: "TaylorMade",
  productType: "Drivers", tags: [], status: "ACTIVE", isGiftCard: false, requiresSellingPlan: false,
  descriptionHtml: "<p>Light marks.</p>", description: "Light marks.",
  media: {nodes: [{mediaContentType: "IMAGE", image: {url: `https://cdn.shopify.com/s/files/1/p${n}.jpg?v=1`}}]},
  variants: {nodes: [variant(n)], pageInfo: {hasNextPage: false}}, ...o});

/** A fake shop: products, per-item stock/price/status, and a record of every call. */
function fakeShop(products) {
  const st = {products, stock: {}, price: {}, status: {}, gone: new Set(), calls: [], adjust: [], keys: new Map(), staleOnce: false, subs: []};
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
      if (st.gone.has(vars.id)) return {inventoryItem: null};
      return {inventoryItem: {id: vars.id, tracked: true, requiresShipping: true,
        inventoryLevel: {quantities: [{name: "available", quantity: st.stock[vars.id]}]},
        variant: {id: "v", price: st.price[vars.id], inventoryPolicy: "DENY", product: {id: "p", status: st.status[vars.id]}}}};
    }
    if (q.includes("TeeBoxSold")) {
      const ch = vars.input.changes[0];
      if (st.keys.has(vars.key)) return st.keys.get(vars.key);
      if (st.staleOnce || ch.changeFromQuantity !== st.stock[ch.inventoryItemId]) {
        st.staleOnce = false;
        return {inventoryAdjustQuantities: {inventoryAdjustmentGroup: null, userErrors: [{field: ["input"], message: "stale", code: "CHANGE_FROM_QUANTITY_STALE"}]}};
      }
      st.stock[ch.inventoryItemId] += ch.delta; st.adjust.push({key: vars.key, delta: ch.delta});
      const ok = {inventoryAdjustQuantities: {inventoryAdjustmentGroup: {id: "g" + st.adjust.length}, userErrors: []}};
      st.keys.set(vars.key, ok);
      return ok;
    }
    if (q.includes("TeeBoxSubscriptions")) return {webhookSubscriptions: {nodes: st.subs}};
    if (q.includes("TeeBoxUnsubscribe")) { st.subs = st.subs.filter((x) => x.id !== vars.id); st.unsubscribed = (st.unsubscribed || 0) + 1; return {webhookSubscriptionDelete: {deletedWebhookSubscriptionId: vars.id, userErrors: []}}; }
    if (q.includes("TeeBoxUninstall")) { st.uninstalled = true; return {appUninstall: {app: {id: "gid://shopify/App/1"}, userErrors: []}}; }
    if (q.includes("TeeBoxSubscribe")) { const n = {id: "w" + st.subs.length, topic: vars.topic, uri: vars.uri}; st.subs.push(n); return {webhookSubscriptionCreate: {webhookSubscription: n, userErrors: []}}; }
    throw new Error("unexpected query");
  };
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    st.calls.push({url, query: body.query.match(/(query|mutation) (\w+)/)[2], token: init.headers["X-Shopify-Access-Token"]});
    return {ok: true, status: 200, json: async () => ({data: answer(body.query, body.variables)}), headers: {get: () => C.API_VERSION}};
  };
  return {st, fetch};
}

function world({products = [product(1)], paused = false, conn = {}} = {}) {
  let clock = 1.75e12;
  const ring = K.makeKeyring([crypto.randomBytes(32).toString("hex")]);
  const access = "at_" + crypto.randomBytes(12).toString("hex");
  const shop = fakeShop(products);
  const f = fakeFirestore({
    [`shopifyApps/${SHOP}`]: {shopDomain: SHOP, clientId: "client_abc12345", secretName: "shopify-app-teebox-sync-test", expectedUid: "u1",
      distribution: "custom", status: "registered"},
    "config/shopifySync": {paused, testUids: ["u1"], testShops: [SHOP]},
    [`shopifyConnections/${SHOP}`]: {shopDomain: SHOP, uid: "u1", status: "active", locationGid: LOC, currency: "USD", shopName: "Fairway Finds", ...conn},
    [`shopifySecrets/${SHOP}`]: sealedTokenFields(ring, SHOP, {accessToken: access, accessTokenExpiresAtMs: clock + 3600e3,
      refreshToken: "rt_" + crypto.randomBytes(8).toString("hex"), refreshTokenExpiresAtMs: clock + 90 * 864e5}),
    "users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true},
    "users/u2": {sellerVerified: true, sellerAge18At: 1},
  });
  const stored = [];
  const deps = {db: f.db, now: () => clock, nowMs: () => clock, serverNow: () => FieldValue.serverTimestamp(), at: (ms) => Timestamp.fromMillis(ms),
    FieldValue, Timestamp, fetch: shop.fetch, keyring: () => ring, getAppSecret: async () => { throw new Error("not needed"); },
    sleep: async () => {}, log: {info() {}, warn() {}, error() {}},
    auth: {getUser: async (uid) => ({uid, emailVerified: true, disabled: false, providerData: []})},
    scanText: async () => ({clean: true}),
    fetchPhoto: async (u) => ({buffer: Buffer.from(u), contentType: "image/jpeg", ext: "jpg"}),
    storePhoto: async ({uid, listingId, index}) => { const u = `${BUCKET}listings%2F${uid}%2F${listingId}%2F${index}.jpg?alt=media`; stored.push(u); return u; },
    logError: () => {}};
  return {f, deps, shop, access, stored, tick: (ms) => { clock += ms; }, item: (id) => f.store.get("shopifyItems/" + id)};
}

const IID = (n) => `teebox-sync-test_2${n}`;

async function importAll(w) {
  const id = await importer.startImport(w.deps, {shop: SHOP, uid: "u1"});
  for (let i = 0; i < 20; i++) { const r = await importer.importStep(w.deps, id); if (r !== "continued") return {id, r}; }
  throw new Error("import did not finish");
}

async function publishLive(w, n = 1) {
  await importAll(w);
  await publisher.saveReview(w.deps, {uid: "u1", itemId: IID(n), draft: DRAFT});
  const q = await publisher.queuePublish(w.deps, {uid: "u1", shop: SHOP, itemIds: [IID(n)]});
  assert.deepEqual(q.queued, [IID(n)]);
  const r = await publisher.publishOne(w.deps, IID(n));
  assert.equal(r.state, "live", JSON.stringify(r) + JSON.stringify(w.item(IID(n))));
  return r.listingId;
}

// ── phase 2 ─────────────────────────────────────────────────────────────────

test("import pages through every product, one item per variant, and creates no listing", async () => {
  const w = world({products: [1, 2, 3, 4, 5, 6].map((n) => product(n))});
  const {r, id} = await importAll(w);
  assert.equal(r, "done");
  assert.equal(w.f.list("shopifyItems").length, 6);
  assert.equal(w.f.list("listings").length, 0);
  const job = w.f.store.get("shopifyImports/" + id);
  assert.equal(job.status, "done"); assert.equal(job.pages, 2);
  assert.equal(w.item(IID(1)).state, "needs_info", "category and condition still to answer");
  assert.ok(w.shop.st.calls.every((c) => c.token === w.access && c.url.includes(`/admin/api/${C.API_VERSION}/graphql.json`)));
  assert.equal(w.f.store.get(`shopifyConnections/${SHOP}`).counts.needsInfo, 6);
});

test("import refuses a shop that isn't listed, a disabled app, or an account not on the test list", async () => {
  for (const tweak of [(w) => w.f.store.set("config/shopifySync", {paused: false, testUids: ["u1"], testShops: []}),
    (w) => w.f.store.set(`shopifyApps/${SHOP}`, {...w.f.store.get(`shopifyApps/${SHOP}`), status: "disabled"}),
    (w) => w.f.store.set("config/shopifySync", {paused: false, testUids: ["u9"], testShops: [SHOP]})]) {
    const w = world(); tweak(w);
    const {r} = await importAll(w);
    assert.equal(r, "stopped");
    assert.equal(w.shop.st.calls.length, 0, "no Shopify call");
  }
});

test("a re-import keeps the seller's answers and never moves a live item back to review", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.shop.st.products[0].title = "TaylorMade Qi10 Driver Head Only";
  await importAll(w);
  const it = w.item(IID(1));
  assert.equal(it.state, "live"); assert.equal(it.listingId, listingId); assert.deepEqual(it.draft, DRAFT);
});

test("review: only the seller's own item; price and quantity can't be set; blocked stays blocked", async () => {
  const w = world({products: [product(1), product(2, {variants: {nodes: [variant(2, {price: "2.00"})]}})]});
  await importAll(w);
  await assert.rejects(publisher.saveReview(w.deps, {uid: "u2", itemId: IID(1), draft: DRAFT}), /not found/i);
  const r = await publisher.saveReview(w.deps, {uid: "u1", itemId: IID(1), draft: {...DRAFT, price: "1.00", quantity: 50}});
  assert.equal(r.state, "ready");
  assert.equal(w.item(IID(1)).draft.price, undefined);
  assert.equal((await publisher.saveReview(w.deps, {uid: "u1", itemId: IID(2), draft: DRAFT})).state, "blocked");
  const q = await publisher.queuePublish(w.deps, {uid: "u1", shop: SHOP, itemIds: [IID(2)]});
  assert.deepEqual(q.queued, []);
});

test("category for a whole product type is remembered and pre-fills the next import", async () => {
  const w = world({products: [product(1)]});
  await importAll(w);
  await publisher.saveReview(w.deps, {uid: "u1", itemId: IID(1), draft: {category: "driver"}, applyToProductType: true});
  assert.equal(w.f.store.get(`shopifyConnections/${SHOP}`).categoryMap.Drivers, "driver");
  w.shop.st.products.push(product(2));
  await importAll(w);
  assert.equal(w.item(IID(2)).draft.category, "driver");
});

test("publish: one listing through the shared create path, with its link, at Shopify's price and stock", async () => {
  const w = world();
  const listingId = await publishLive(w);
  const l = w.f.store.get("listings/" + listingId);
  assert.equal(l.sellerId, "u1"); assert.equal(l.source, "shopify"); assert.equal(l.ask, 249.99); assert.equal(l.quantity, 3);
  assert.equal(l.photos.length, 1);
  assert.deepEqual(w.f.store.get("shopifyLinks/" + listingId).itemId, IID(1));
  assert.equal(w.item(IID(1)).teeboxSoldSynced, 0);
  // Counted against the shared daily cap, not the Sell form's.
  assert.ok(w.f.store.get("users/u1/rateLimits/bulkListingCreate"));
  // A second publish of the same item does nothing.
  assert.deepEqual((await publisher.queuePublish(w.deps, {uid: "u1", shop: SHOP, itemIds: [IID(1)]})).queued, []);
  assert.equal(w.f.list("listings").length, 1);
});

test("publish while paused, or with text the filter refuses, makes no listing", async () => {
  const w = world();
  await importAll(w);
  await publisher.saveReview(w.deps, {uid: "u1", itemId: IID(1), draft: DRAFT});
  await publisher.queuePublish(w.deps, {uid: "u1", shop: SHOP, itemIds: [IID(1)]});
  w.deps.scanText = async () => ({clean: false, category: "x"});
  assert.deepEqual(await publisher.publishOne(w.deps, IID(1)), {state: "error", error: "content_violation"});
  assert.equal(w.f.list("listings").length, 0);
  const p = world({paused: true});
  await importAll(p);
  await assert.rejects(publisher.saveReview(p.deps, {uid: "u1", itemId: IID(1), draft: DRAFT}), /isn't available/);
});

// ── phase 3 ─────────────────────────────────────────────────────────────────

test("sync: Shopify's price and stock reach the listing; a sale on TeeBox not yet pushed is held back", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.shop.st.price["gid://shopify/InventoryItem/21"] = "199.00";
  w.shop.st.stock["gid://shopify/InventoryItem/21"] = 5;
  assert.equal(await syncCore.syncItem(w.deps, IID(1)), "edited");
  let l = w.f.store.get("listings/" + listingId);
  assert.equal(l.ask, 199); assert.equal(l.quantity, 5);
  // TeeBox sells 2 that Shopify doesn't know yet, and the seller adds 1 in Shopify (5 -> 6):
  // TeeBox offers 6 - 2 = 4, never 6.
  w.f.store.set("listings/" + listingId, {...l, quantitySold: 2});
  w.shop.st.stock["gid://shopify/InventoryItem/21"] = 6;
  assert.equal(await syncCore.syncItem(w.deps, IID(1)), "edited");
  l = w.f.store.get("listings/" + listingId);
  assert.equal(l.quantity - l.quantitySold, 4);
});

test("sync ends the listing when Shopify sells out, deletes it, or drafts it; never one in checkout", async () => {
  for (const change of [(st) => { st.stock["gid://shopify/InventoryItem/21"] = 0; },
    (st) => { st.gone.add("gid://shopify/InventoryItem/21"); },
    (st) => { st.status["gid://shopify/InventoryItem/21"] = "DRAFT"; }]) {
    const w = world();
    const listingId = await publishLive(w);
    change(w.shop.st);
    const l = w.f.store.get("listings/" + listingId);
    w.f.store.set("listings/" + listingId, {...l, quantityReserved: 1, pendingUntil: Timestamp.fromMillis(w.deps.now() + 600e3)});
    assert.equal(await syncCore.syncItem(w.deps, IID(1)), "held");
    assert.equal(w.f.store.get("listings/" + listingId).status, "active");
    assert.equal(w.item(IID(1)).state, "held");
    w.tick(601e3); // the checkout window lapses: reconcile finishes the job
    await syncCore.reconcileShop(w.deps, SHOP);
    const after = w.f.store.get("listings/" + listingId);
    assert.equal(after.status, "removed"); assert.equal(after.removedVia, "shopify");
    assert.equal(w.item(IID(1)).state, "ended");
  }
});

test("sync leaves a listing the seller ended in TeeBox ended, and a re-import doesn't relist it", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), status: "removed", removedVia: "teebox"});
  await syncCore.syncItem(w.deps, IID(1));
  assert.equal(w.item(IID(1)).state, "ended");
  assert.equal(w.item(IID(1)).listingRemovedBySeller, true);
  await importAll(w);
  assert.equal(w.item(IID(1)).state, "ended");
  assert.equal(w.item(IID(1)).backInStock, false);
});

test("a price under TeeBox's floor ends the listing instead of leaving a stale price", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.shop.st.price["gid://shopify/InventoryItem/21"] = "2.00";
  assert.equal(await syncCore.syncItem(w.deps, IID(1)), "ended");
  assert.equal(w.f.store.get("listings/" + listingId).removedReason, "shopify_price_rejected");
});

test("after an uninstall every synced listing goes off sale (reconcile)", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.f.store.set(`shopifyConnections/${SHOP}`, {...w.f.store.get(`shopifyConnections/${SHOP}`), status: "uninstalled", listingsPendingOffSale: true});
  const r = await syncCore.reconcileShop(w.deps, SHOP);
  assert.deepEqual(r, {shop: SHOP, ended: 1, held: 0});
  assert.equal(w.f.store.get("listings/" + listingId).removedReason, "shopify_uninstalled");
  assert.equal(w.f.store.get(`shopifyConnections/${SHOP}`).listingsPendingOffSale, false);
});

test("webhook switch: stock topics are ignored while phase 3 is off, queued when on; the event worker syncs by id only", async () => {
  const secret = crypto.randomBytes(24).toString("hex");
  const w = world();
  const listingId = await publishLive(w);
  w.deps.getAppSecret = async () => secret;
  const body = JSON.stringify({inventory_item_id: 21, location_id: 9, available: 999});
  const send = (id, flags) => S.handleWebhook({...w.deps, flags}, {method: "POST", rawBody: Buffer.from(body), headers: {
    "x-shopify-shop-domain": SHOP, "x-shopify-topic": "inventory_levels/update", "x-shopify-webhook-id": id,
    "x-shopify-hmac-sha256": crypto.createHmac("sha256", secret).update(body).digest("base64"),
    "x-shopify-event-id": "e" + id, "x-shopify-triggered-at": new Date(w.deps.now()).toISOString()}});
  assert.equal((await send("11111111-1111-4111-8111-111111111111", {enabled: true})).status, 200);
  assert.equal(w.f.store.get("shopifyEvents/11111111-1111-4111-8111-111111111111").status, "ignored");
  assert.equal(C.SHOPIFY_SYNC_WEBHOOKS, false, "shipped off");
  assert.equal((await send("22222222-2222-4222-8222-222222222222", {enabled: true, syncWebhooks: true})).status, 200);
  const ev = w.f.store.get("shopifyEvents/22222222-2222-4222-8222-222222222222");
  assert.equal(ev.status, "queued");
  assert.equal(ev.payload.available, undefined, "the body's count is never kept");
  w.shop.st.stock["gid://shopify/InventoryItem/21"] = 1;
  const r = await syncCore.processEvent(w.deps, {shop: SHOP, topic: ev.topic, payload: ev.payload});
  assert.deepEqual(r.outcomes, ["edited"]);
  assert.equal(w.f.store.get("listings/" + listingId).quantity, 1, "from the fresh read, not the body's 999");
});

test("subscriptions: only the four sync topics, to our webhook URL, created once", async () => {
  const w = world();
  const a = await shopApi.ensureSubscriptions(w.deps, SHOP);
  assert.deepEqual(a.created, shopApi.SYNC_TOPICS);
  const b = await shopApi.ensureSubscriptions(w.deps, SHOP);
  assert.deepEqual(b.created, []);
  assert.ok(w.shop.st.subs.every((s) => s.uri === C.WEBHOOK_URL));
});

// ── phase 4 ─────────────────────────────────────────────────────────────────

test("a TeeBox sale lowers Shopify stock once, by the units sold, keyed by the sold count", async () => {
  const w = world();
  const listingId = await publishLive(w);
  assert.equal(soldSync.soldIncreased({quantitySold: 0}, {quantitySold: 0, status: "sold"}), false);
  assert.equal(soldSync.soldIncreased({quantitySold: 0}, {quantitySold: 1}), true);
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), quantitySold: 2});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "decremented");
  assert.deepEqual(w.shop.st.adjust, [{key: `teebox-${listingId}-sold-2`, delta: -2}]);
  assert.equal(w.shop.st.stock["gid://shopify/InventoryItem/21"], 1);
  assert.equal(w.item(IID(1)).teeboxSoldSynced, 2);
  assert.equal(await soldSync.pushSold(w.deps, listingId), "up_to_date");
  // A lost write retried with the same key changes nothing at Shopify.
  w.f.store.set("shopifyItems/" + IID(1), {...w.item(IID(1)), teeboxSoldSynced: 0});
  await soldSync.pushSold(w.deps, listingId);
  assert.equal(w.shop.st.adjust.length, 1);
  // The sync after our own decrement doesn't put the units back.
  await syncCore.syncItem(w.deps, IID(1));
  const l = w.f.store.get("listings/" + listingId);
  assert.equal(l.quantity - l.quantitySold, 1);
});

test("a stale count is read again; a double sale is only recorded; a listing not from Shopify is ignored", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.shop.st.staleOnce = true;
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), quantitySold: 1});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "decremented");
  w.shop.st.stock["gid://shopify/InventoryItem/21"] = 0; // sold on Shopify too
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), quantitySold: 2});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "decremented_oversold");
  assert.equal(w.item(IID(1)).doubleSaleSuspected, true);
  assert.equal(w.f.list("orders").length, 0);
  assert.equal(await soldSync.pushSold(w.deps, "someOtherListing"), "not_synced");
});

test("a paused sync still lowers Shopify stock; a disabled app does not", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.f.store.set("config/shopifySync", {...w.f.store.get("config/shopifySync"), paused: true});
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), quantitySold: 1});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "decremented");
  w.f.store.set(`shopifyApps/${SHOP}`, {...w.f.store.get(`shopifyApps/${SHOP}`), status: "disabled"});
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), quantitySold: 2});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "unavailable");
});

test("item ids from webhook bodies are only numeric Shopify ids", () => {
  assert.equal(shopApi.gid("InventoryItem", "21"), "gid://shopify/InventoryItem/21");
  for (const bad of ["../x", "1/2", "", "a".repeat(5), "1".repeat(21)]) assert.equal(shopApi.gid("InventoryItem", bad), null);
  assert.equal(D.itemId(SHOP, "gid://shopify/InventoryItem/21"), IID(1));
});

// ── review list, disconnect choice, sold-hook gate, emails (2026-12-03 pm) ──

test("the sold hook's first check needs no read: only source 'shopify' with a higher sold count", () => {
  assert.equal(soldSync.shouldPush({quantitySold: 0}, {quantitySold: 1, source: "shopify"}), true);
  for (const [b, a] of [[{quantitySold: 0}, {quantitySold: 1}], [{quantitySold: 0}, {quantitySold: 1, source: "api"}],
    [{quantitySold: 1}, {quantitySold: 1, source: "shopify"}], [{}, null], [null, {source: "shopify", quantitySold: 1, status: "active"}]]) {
    assert.equal(soldSync.shouldPush(b, a), b === null ? true : false);
  }
  // The wiring calls shouldPush before anything else (no db, no deps).
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "..", "shopifySync.js"), "utf8");
  const body = src.slice(src.indexOf("exports.shopifyOnListingSold"));
  assert.ok(body.indexOf("shouldPush") < body.indexOf("workerDeps"), "gate first");
  assert.ok(!/admin\.firestore|\.get\(/.test(body.slice(0, body.indexOf("return;"))), "no reads before the gate");
});

test("review list: the seller's items only, Shopify fields read-only, no condition suggested, readable while paused", async () => {
  const w = world({products: [product(1), product(2, {variants: {nodes: [variant(2, {price: "2.00"})]}})]});
  await importAll(w);
  const r = await publisher.listItems(w.deps, {uid: "u1", shop: SHOP});
  assert.equal(r.items.length, 2);
  const a = r.items.find((i) => i.itemId === IID(1));
  assert.equal(a.price, "249.99"); assert.equal(a.quantity, 3); assert.equal(a.photos.length, 1);
  assert.equal(a.suggested.category, "driver"); assert.equal("condition" in a.suggested, false);
  assert.equal(r.items.find((i) => i.itemId === IID(2)).blocked.reason, "under_floor");
  await assert.rejects(publisher.listItems(w.deps, {uid: "u2", shop: SHOP}), /isn't available/);
  w.f.store.set("config/shopifySync", {...w.f.store.get("config/shopifySync"), paused: true});
  assert.equal((await publisher.listItems(w.deps, {uid: "u1", shop: SHOP})).paused, true);
});

test("disconnect: 'end' takes the Shopify listings off sale through reconcile; 'keep' leaves them", async () => {
  for (const choice of ["end", "keep"]) {
    const w = world();
    const listingId = await publishLive(w);
    await importer.recount(w.deps, SHOP);
    const r = await S.disconnect({...w.deps, flags: {enabled: true}}, {uid: "u1", data: {shopDomain: SHOP, listings: choice}});
    assert.equal(r.listings, choice); assert.equal(r.live, 1);
    assert.equal(w.f.store.get(`shopifySecrets/${SHOP}`), undefined, "tokens deleted");
    await syncCore.reconcileShop(w.deps, SHOP);
    assert.equal(w.f.store.get("listings/" + listingId).status, choice === "end" ? "removed" : "active");
    assert.equal((await S.disconnect({...w.deps, flags: {enabled: true}}, {uid: "u1", data: {shopDomain: SHOP}})).already, true);
  }
});

test("status for the card carries the consent text and hides a pending connection", async () => {
  const w = world({conn: {status: "pending_claim"}});
  const st = await S.getStatus({...w.deps, flags: {enabled: true, open: false}}, {uid: "u1"});
  assert.equal(st.available, true); assert.equal(st.open, false);
  assert.ok(st.consent.allows.length && st.consent.never.length && st.consent.version);
  assert.deepEqual(st.connections, []);
});

const fs = require("node:fs");
const path = require("node:path");
const FN = path.join(__dirname, "..", "..");
const built = (n) => path.join(FN, "emails-build", "transactional", n + ".js");
const haveBuild = ["ShopifyConnected", "ShopifyDisconnected"].every((n) => fs.existsSync(built(n)) &&
  fs.statSync(built(n)).mtimeMs >= fs.statSync(path.join(FN, "emails", "transactional", n + ".jsx")).mtimeMs);

test("emails: connected and disconnected say what happens, plainly, no claims or emoji", {skip: !haveBuild && "run `npm run build:emails` first"}, async () => {
  const {render} = require("@react-email/render");
  const text = async (n, ctx) => (await render(require(built(n))(ctx))).replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ")
      .replace(/&#x27;|&#39;|’/g, "'").replace(/\s+/g, " ");
  const c = await text("ShopifyConnected", {shopName: "Fairway Finds", shopDomain: SHOP});
  assert.match(c, /Fairway Finds/); assert.match(c, /Nothing is listed until you review/); assert.match(c, /can't see your Shopify orders/);
  assert.equal(require(built("ShopifyConnected")).subject({}), "Shopify was connected to your TeeBox account");
  const end = await text("ShopifyDisconnected", {shopName: "Fairway Finds", listings: "end", live: 3});
  assert.match(end, /Your 3 listings made from Shopify will come off TeeBox/);
  const keep = await text("ShopifyDisconnected", {shopName: "Fairway Finds", listings: "keep", live: 1});
  assert.match(keep, /Your 1 listing made from Shopify stays on TeeBox, but no longer follows Shopify/);
  assert.match(await text("ShopifyDisconnected", {how: "uninstalled", listings: "end", live: 0}), /app was removed[\s\S]*No TeeBox listings were made/);
  for (const n of ["ShopifyConnected", "ShopifyDisconnected"]) {
    const src = fs.readFileSync(path.join(FN, "emails", "transactional", n + ".jsx"), "utf8");
    assert.doesNotMatch(src, /verified|authentic|refund|held until|[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/iu, n);
  }
});

// ── 2026-12-05: double-sale alert (11a), account deletion (11b), price/stock lock (11c) ──

const alert = require("../../lib/doubleSaleAlert");
const accountDeletion = require("../../lib/shopify/accountDeletion");
const managed = require("../../lib/shopify/managed");
const apiCore = require("../../lib/sellerApiCore");

async function oversell(w) {
  const listingId = await publishLive(w);
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), quantitySold: 1});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "decremented");
  w.shop.st.stock["gid://shopify/InventoryItem/21"] = 0; // the last units sold on Shopify too
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), quantitySold: 2});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "decremented_oversold");
  return listingId;
}

/** Alert deps: a fake template, captured emails and alerts. */
function alertWorld(w, {failSeller = 0} = {}) {
  const sent = []; const alerts = [];
  const template = Object.assign((ctx) => ({ctx}), {subject: (ctx) => (ctx.audience === "ops" ? "Double sale: x" : "Action needed")});
  const deps = {...w.deps, holder: "t", template, opsRecipients: ["ops-a@example.test", "ops-b@example.test"],
    sellerEmail: async (uid) => (uid === "u1" ? "seller@example.test" : null),
    sendEmail: async (o) => { if (o.uid === "u1" && failSeller > 0) { failSeller--; throw new Error("resend down"); } sent.push(o); },
    opsAlert: async (sev, title, details) => { alerts.push({sev, title, details}); }};
  return {deps, sent, alerts};
}

test("11a: a double sale writes one incident record, keyed by listing and sold count", async () => {
  const w = world();
  const listingId = await oversell(w);
  const id = soldSync.doubleSaleId(listingId, 2);
  const rec = w.f.store.get("shopifyDoubleSales/" + id);
  assert.equal(rec.status, "detected");
  assert.equal(rec.sellerId, "u1"); assert.equal(rec.shopDomain, SHOP); assert.equal(rec.listingId, listingId);
  assert.equal(rec.shortfallUnits, 1); assert.equal(rec.shopifyAvailable, 0); assert.equal(rec.productTitle, "TaylorMade Qi10 Driver");
  assert.equal(w.f.list("shopifyDoubleSales").length, 1);
  // The same incident again (a retried trigger re-running the oversold path) does not make a second record.
  assert.equal(await soldSync.recordDoubleSale(w.deps, soldSync.doubleSaleRecord({listingId, sold: 2, item: w.item(IID(1)), itemId: IID(1),
    available: 0, units: 1, nowMs: 1, at: 1})), "exists");
  assert.equal(w.f.list("shopifyDoubleSales").length, 1);
  assert.equal(w.f.list("orders").length, 0);
});

test("11a: a failed record write is retried by the reconcile sweep", async () => {
  const w = world();
  w.f.fail(/^shopifyDoubleSales\//, 1);
  const listingId = await oversell(w);
  assert.equal(w.f.list("shopifyDoubleSales").length, 0);
  assert.equal(w.item(IID(1)).doubleSaleRecordPending, true);
  assert.equal(await soldSync.retryPendingRecords(w.deps, SHOP), 1);
  assert.ok(w.f.store.get("shopifyDoubleSales/" + soldSync.doubleSaleId(listingId, 2)));
  assert.equal(await soldSync.retryPendingRecords(w.deps, SHOP), 0);
});

test("11a: the alert emails ops and the seller once, fires opsAlert once, reads but never writes orders", async () => {
  const w = world();
  const listingId = await oversell(w);
  const order = {listingId, quantity: 1, amountCents: 26499, status: "paid", fulfillmentStatus: "awaiting_seller_shipment", livemode: false,
    createdAt: Timestamp.fromMillis(1.75e12 + 5000)};
  w.f.store.set("orders/pi_test_newest", order);
  w.f.store.set("orders/pi_test_older", {...order, createdAt: Timestamp.fromMillis(1.75e12 - 86400e3)});
  const before = JSON.stringify([...w.f.store.entries()].filter(([k]) => k.startsWith("orders/")));
  const a = alertWorld(w);
  const id = soldSync.doubleSaleId(listingId, 2);
  assert.equal(await alert.sendDoubleSaleAlert(a.deps, id), "sent");
  assert.deepEqual(a.sent.map((m) => m.to), ["ops-a@example.test", "ops-b@example.test", "seller@example.test"]);
  assert.deepEqual(a.sent.map((m) => m.idempotencyKey), [`double-sale-ops-${id}-0`, `double-sale-ops-${id}-1`, `double-sale-seller-${id}`]);
  const ctx = a.sent[2].react.ctx;
  assert.equal(ctx.audience, "seller");
  assert.deepEqual(ctx.orders.map((o) => o.orderId), ["pi_test_newest", "pi_test_older"]);
  assert.equal(ctx.orders[0].amount, "$264.99");
  assert.equal(ctx.shopifyProductUrl, "https://admin.shopify.com/store/teebox-sync-test/products/1");
  assert.equal(a.alerts.length, 1); assert.equal(a.alerts[0].sev, "critical");
  assert.equal(a.alerts[0].details.teeboxOrders, "pi_test_newest, pi_test_older");
  // 2026-12-05: the Shopify side is the imported product (title, product id, SKU), never a Shopify order id.
  assert.equal(ctx.productTitle, "TaylorMade Qi10 Driver"); assert.equal(ctx.shopifyProductId, "1"); assert.equal(ctx.sku, "S1");
  assert.equal(ctx.shopifyVariantId, "11");
  assert.equal(a.alerts[0].details.shopifyProductTitle, "TaylorMade Qi10 Driver");
  assert.equal(a.alerts[0].details.shopifyProductId, "1"); assert.equal(a.alerts[0].details.shopifyVariantSku, "S1");
  assert.equal(Object.keys(a.alerts[0].details).some((k) => /order/i.test(k) && k !== "teeboxOrders"), false, "no Shopify order field");
  const rec = w.f.store.get("shopifyDoubleSales/" + id);
  assert.equal(rec.status, "alerted"); assert.ok(rec.alertDoneAtMs); assert.equal(rec.alertLease, null);
  assert.deepEqual(rec.teeboxOrderIds, ["pi_test_newest", "pi_test_older"]);
  assert.equal(rec.shopifyProductId, "1"); assert.equal(rec.shopifyVariantSku, "S1");
  // Again (a retried trigger, or the sweep): nothing more is sent.
  assert.equal(await alert.sendDoubleSaleAlert(a.deps, id), "skipped");
  assert.equal(a.sent.length, 3); assert.equal(a.alerts.length, 1);
  assert.equal(JSON.stringify([...w.f.store.entries()].filter(([k]) => k.startsWith("orders/"))), before, "orders untouched");
});

test("11a: a failed seller email is retried alone; ops email and opsAlert are not repeated", async () => {
  const w = world();
  const listingId = await oversell(w);
  const a = alertWorld(w, {failSeller: 1});
  const id = soldSync.doubleSaleId(listingId, 2);
  assert.equal(await alert.sendDoubleSaleAlert(a.deps, id), "partial");
  assert.equal(a.sent.length, 2); assert.equal(a.alerts.length, 1);
  assert.equal(w.f.store.get("shopifyDoubleSales/" + id).status, "detected");
  // Not due yet for the sweep (5 minutes); then due.
  assert.deepEqual(await alert.sweepUnsent(a.deps), []);
  w.tick(6 * 60 * 1000);
  assert.deepEqual(await alert.sweepUnsent(a.deps), ["sent"]);
  assert.deepEqual(a.sent.map((m) => m.to), ["ops-a@example.test", "ops-b@example.test", "seller@example.test"]);
  assert.equal(a.alerts.length, 1);
  assert.deepEqual(await alert.sweepUnsent(a.deps), []);
});

test("11a: an incident record without product fields is filled from the imported Shopify item", async () => {
  const w = world();
  const listingId = await oversell(w);
  const id = soldSync.doubleSaleId(listingId, 2);
  const r0 = w.f.store.get("shopifyDoubleSales/" + id);
  w.f.store.set("shopifyDoubleSales/" + id, {...r0, productGid: null, variantGid: null, productTitle: "", variantTitle: "", sku: ""});
  const a = alertWorld(w);
  assert.equal(await alert.sendDoubleSaleAlert(a.deps, id), "sent");
  const ctx = a.sent[0].react.ctx;
  assert.equal(ctx.productTitle, "TaylorMade Qi10 Driver"); assert.equal(ctx.shopifyProductId, "1"); assert.equal(ctx.sku, "S1");
  assert.equal(ctx.variantTitle, "", "Shopify's 'Default Title' is not shown");
  assert.equal(ctx.shopifyProductUrl, "https://admin.shopify.com/store/teebox-sync-test/products/1");
});

test("11a: a run holding the lease blocks a second one; no seller email address is recorded, not retried forever", async () => {
  const w = world();
  const listingId = await oversell(w);
  const id = soldSync.doubleSaleId(listingId, 2);
  w.f.store.set("shopifyDoubleSales/" + id, {...w.f.store.get("shopifyDoubleSales/" + id), sellerId: "nobody",
    alertLease: {holder: "other", until: 1.75e12 + 60e3}});
  const a = alertWorld(w);
  assert.equal(await alert.sendDoubleSaleAlert(a.deps, id), "skipped");
  w.tick(3 * 60 * 1000);
  assert.equal(await alert.sendDoubleSaleAlert(a.deps, id), "sent");
  assert.equal(w.f.store.get("shopifyDoubleSales/" + id).sellerEmailSkipped, "no_email");
  assert.equal(a.sent.length, 2);
});

test("11a: the email names both sides and says nothing was refunded", {skip: !fs.existsSync(built("ShopifyDoubleSale")) && "run `npm run build:emails` first"}, async () => {
  const {render} = require("@react-email/render");
  const T = require(built("ShopifyDoubleSale"));
  const ctx = alert.alertContext({id: "L1_2", listingId: "L1", sellerId: "u1", shopDomain: SHOP, productGid: "gid://shopify/Product/7",
    variantGid: "gid://shopify/ProductVariant/70", productTitle: "Qi10", variantTitle: "Black", sku: "QI10", shortfallUnits: 1, shopifyAvailable: 0, detectedAtMs: 1.75e12},
  {title: "TaylorMade Qi10"}, [{orderId: "pi_x", quantity: 1, amountCents: 1000, createdAtMs: 1.75e12, status: "paid", fulfillmentStatus: "", livemode: true}], "Fairway Finds");
  const text = async (c) => (await render(T(c))).replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;|’/g, "'").replace(/\s+/g, " ");
  const ops = await text({...ctx, audience: "ops"});
  assert.match(ops, /pi_x/); assert.match(ops, /Nothing was cancelled or refunded/); assert.match(ops, /L1_2/);
  assert.match(ops, /Shopify product/); assert.match(ops, /Qi10 \( ?Black ?\)/); assert.match(ops, /Product ID 7/); assert.match(ops, /Variant ID 70/);
  assert.match(ops, /SKU QI10/);
  const seller = await text({...ctx, audience: "seller"});
  assert.match(seller, /don't ship the TeeBox order yet/); assert.match(seller, /pi_x/); assert.match(seller, /Nothing has been cancelled or refunded yet/);
  assert.match(seller, /Product ID 7/); assert.match(seller, /SKU QI10/);
  for (const t of [ops, seller]) {
    assert.doesNotMatch(t, /Shopify order(?! id)/i, "no Shopify order block");
    assert.doesNotMatch(t, /order scope|can't read Shopify orders/);
  }
  assert.ok(T.subject({...ctx, audience: "ops"}).length <= 50);
  assert.equal(T.subject({audience: "seller"}), "Action needed: an item may have sold twice");
});

test("11b: deleting the account disconnects Shopify: webhooks deleted, app uninstalled, every stored token and doc deleted", async () => {
  const w = world();
  const listingId = await publishLive(w);
  await shopApi.ensureSubscriptions(w.deps, SHOP);
  assert.equal(w.shop.st.subs.length, shopApi.SYNC_TOPICS.length);
  w.f.store.set("shopifyConnections/other-shop.myshopify.com", {shopDomain: "other-shop.myshopify.com", uid: "u2", status: "active"});
  const queued = await accountDeletion.queueAccountDeletion(w.deps, "u1");
  assert.deepEqual(queued, [SHOP]);
  const c = w.f.store.get(`shopifyConnections/${SHOP}`);
  assert.equal(c.status, "disconnected"); assert.equal(c.listingsOnDisconnect, "account_deleted"); assert.equal(c.revokePending, true);
  assert.equal(w.f.store.get(`shopifyRevocations/${SHOP}`).status, "queued");
  assert.ok(w.f.list("apiConsents").some((p) => w.f.store.get(p).method === "account_deleted"));
  // Sync stops at once: a sale can't push, the price can't be synced.
  assert.equal(await syncCore.syncItem(w.deps, IID(1)), "not_available");
  assert.equal(await accountDeletion.processRevocation(w.deps, SHOP), "done");
  assert.equal(w.shop.st.subs.length, 0); assert.equal(w.shop.st.uninstalled, true);
  for (const p of [`shopifySecrets/${SHOP}`, `shopifyConnections/${SHOP}`, "shopifyItems/" + IID(1), "shopifyLinks/" + listingId]) {
    assert.equal(w.f.store.has(p), false, p);
  }
  const job = w.f.store.get(`shopifyRevocations/${SHOP}`);
  assert.equal(job.status, "done"); assert.equal(job.uid, null); assert.equal(job.uninstalled, true); assert.equal(job.hadToken, true);
  assert.equal(JSON.stringify(job).includes("at_"), false);
  // Another account's shop is untouched; a second run does nothing.
  assert.equal(w.f.store.get("shopifyConnections/other-shop.myshopify.com").status, "active");
  assert.equal(await accountDeletion.processRevocation(w.deps, SHOP), "skipped");
  assert.deepEqual(await accountDeletion.queueAccountDeletion(w.deps, "u1"), []);
});

test("11b: Shopify unreachable: retried, then local tokens deleted anyway and the job marked gave_up", async () => {
  const w = world();
  await publishLive(w);
  await accountDeletion.queueAccountDeletion(w.deps, "u1");
  const down = {...w.deps, fetch: async () => { throw new Error("offline"); }};
  for (let i = 1; i < accountDeletion.MAX_ATTEMPTS; i++) {
    assert.equal(await accountDeletion.processRevocation(down, SHOP), "retry");
    assert.ok(w.f.store.has(`shopifySecrets/${SHOP}`));
    assert.deepEqual(await accountDeletion.retryRevocations(down), [], "waits before the next try");
    w.tick(11 * 60 * 1000);
  }
  assert.deepEqual(await accountDeletion.retryRevocations(down), ["gave_up"]);
  assert.equal(w.f.store.has(`shopifySecrets/${SHOP}`), false);
  assert.equal(w.f.store.has(`shopifyConnections/${SHOP}`), false);
  assert.equal(w.f.store.get(`shopifyRevocations/${SHOP}`).status, "gave_up");
});

test("11b: an account with no Shopify shop costs two reads and writes nothing", async () => {
  const w = world();
  const n = w.f.writes.length;
  assert.deepEqual(await accountDeletion.queueAccountDeletion(w.deps, "u9"), []);
  assert.equal(w.f.writes.length, n);
});

test("11c: a synced listing's price and stock are managed in Shopify until the shop is disconnected", async () => {
  const w = world();
  const listingId = await publishLive(w);
  const l = w.f.store.get("listings/" + listingId);
  assert.deepEqual(await managed.managedByShopify(w.f.db, listingId, l), {shopDomain: SHOP, itemId: IID(1)});
  assert.deepEqual(managed.changedManagedFields(l, {price: 249.99, quantity: l.quantity}), []);
  assert.deepEqual(managed.changedManagedFields(l, {price: "249.990", quantity: l.quantity}), []);
  assert.deepEqual(managed.changedManagedFields(l, {price: 200, quantity: l.quantity + 1}), ["price", "quantity"]);
  assert.deepEqual(managed.changedManagedFields(l, {quantityAvailable: 0}), ["quantity"]);
  assert.deepEqual(managed.changedManagedFields(l, {}), []);
  // Not from Shopify: no reads at all.
  const n = w.f.writes.length;
  assert.equal(await managed.managedByShopify({doc: () => { throw new Error("read"); }}, "x", {source: "api"}), null);
  assert.equal(w.f.writes.length, n);
  // Seller API PATCH: price and stock refused, other fields pass this check.
  const e = await apiCore.refuseShopifyManaged({db: w.f.db}, listingId, l, {price: 199}).then(() => null, (x) => x);
  assert.equal(e && e.status, 409); assert.equal(e.code, "managed_in_shopify"); assert.deepEqual(e.extra.fields, ["price"]);
  const e2 = await apiCore.refuseShopifyManaged({db: w.f.db}, listingId, l, {quantity_available: 0}).then(() => null, (x) => x);
  assert.equal(e2 && e2.code, "managed_in_shopify");
  await apiCore.refuseShopifyManaged({db: w.f.db}, listingId, l, {title: "New title", price: 249.99});
  // Disconnect (keep): the seller manages price and stock by hand again.
  await S.disconnect({...w.deps, flags: {enabled: true}}, {uid: "u1", data: {shopDomain: SHOP, listings: "keep"}});
  assert.equal(await managed.managedByShopify(w.f.db, listingId, l), null);
  await apiCore.refuseShopifyManaged({db: w.f.db}, listingId, l, {price: 199});
});

test("11c: updateListing and the Seller API PATCH check before any write", () => {
  const idx = fs.readFileSync(path.join(FN, "index.js"), "utf8");
  const body = idx.slice(idx.indexOf("exports.updateListing = onCall"));
  const guard = body.indexOf("managed.managedByShopify(db, listingId, cur)");
  assert.ok(guard > 0 && guard < body.indexOf("scanFields(") && guard < body.indexOf(".update("), "guard before scan and write");
  assert.match(body.slice(guard, guard + 400), /managed_in_shopify/);
  const core = fs.readFileSync(path.join(FN, "lib", "sellerApiCore.js"), "utf8");
  const patch = core.slice(core.indexOf("async function patchListing"));
  assert.ok(patch.indexOf("refuseShopifyManaged") < patch.indexOf("endListing("), "checked before the sold-out end path");
});

test("11b: deleteUserAccount queues the Shopify disconnect before it removes listings, and never fails on it", () => {
  const idx = fs.readFileSync(path.join(FN, "index.js"), "utf8");
  const body = idx.slice(idx.indexOf("exports.deleteUserAccount = onCall"), idx.indexOf("exports.exchangeIdTokenForCustomToken"));
  const q = body.indexOf("queueAccountDeletion(");
  assert.ok(q > 0 && q < body.indexOf("removedReason: \"seller_account_deleted\""));
  const tryAt = body.lastIndexOf("try {", q); const catchAt = body.indexOf("} catch (e) {", q);
  assert.ok(tryAt > 0 && catchAt > q && !/throw /.test(body.slice(catchAt, body.indexOf("// ── 1.", catchAt))));
});

// ── 2026-12-05 (13): reconcile pages through every item; deleted webhooks are re-created ──

/** A shop with `n` imported items, all live with matching listings (so a re-check changes nothing). */
async function bigShop(n) {
  const w = world({products: Array.from({length: n}, (_, i) => product(i + 1))});
  const id = await importer.startImport(w.deps, {shop: SHOP, uid: "u1"});
  let r = "continued";
  for (let i = 0; i < 200 && r === "continued"; i++) r = await importer.importStep(w.deps, id);
  assert.notEqual(r, "continued", "import finished");
  const items = w.f.list("shopifyItems").filter((p) => w.f.store.get(p).shopDomain === SHOP);
  assert.equal(items.length, n);
  for (const p of items) {
    const it = w.f.store.get(p);
    const listingId = "L_" + p.split("/")[1];
    w.f.store.set(p, {...it, state: "live", listingId, uid: "u1", lease: null});
    w.f.store.set("listings/" + listingId, {status: "active", sellerId: "u1", quantity: 3, quantitySold: 0, ask: 249.99});
  }
  return w;
}
const stateReads = (w) => w.shop.st.calls.filter((c) => c.query === "TeeBoxItemState").length;

test("13a: reconcile checks all 120 items of a shop in one run (it used to stop at 50)", async () => {
  const w = await bigShop(120);
  const c0 = stateReads(w);
  const r = await syncCore.reconcileShop(w.deps, SHOP);
  assert.equal(r.done, 120); assert.equal(r.finished, true);
  assert.equal(stateReads(w) - c0, 120);
  assert.ok(r.outcomes.every((o) => o === "none"), JSON.stringify([...new Set(r.outcomes)]));
  const c = w.f.store.get(`shopifyConnections/${SHOP}`);
  assert.equal(c.reconcileCursor, null); assert.ok(c.reconcilePassAtMs);
});

test("13a: a run capped below the shop's size saves a cursor and the next runs carry on, each item once per pass", async () => {
  const w = await bigShop(120);
  // A currency change asked for a full re-check before this pass started.
  w.f.store.set(`shopifyConnections/${SHOP}`, {...w.f.store.get(`shopifyConnections/${SHOP}`), recheckAll: true, recheckAllAtMs: 1.75e12 - 1});
  const seen = [];
  const realSync = w.shop.fetch;
  w.deps.fetch = async (url, init) => { const b = JSON.parse(init.body); if (/TeeBoxItemState/.test(b.query)) seen.push(b.variables.id); return realSync(url, init); };
  const r1 = await syncCore.reconcileShop(w.deps, SHOP, {maxItems: 50});
  assert.equal(r1.done, 50); assert.equal(r1.finished, false);
  let c = w.f.store.get(`shopifyConnections/${SHOP}`);
  assert.equal(c.reconcileCursor, r1.cursor); assert.equal(c.recheckAll, true, "not cleared mid-pass");
  w.tick(15 * 60e3);
  const r2 = await syncCore.reconcileShop(w.deps, SHOP, {maxItems: 50});
  assert.equal(r2.done, 50); assert.equal(r2.finished, false);
  w.tick(15 * 60e3);
  const r3 = await syncCore.reconcileShop(w.deps, SHOP, {maxItems: 50});
  assert.equal(r3.done, 20); assert.equal(r3.finished, true);
  assert.equal(seen.length, 120); assert.equal(new Set(seen).size, 120, "every item exactly once");
  c = w.f.store.get(`shopifyConnections/${SHOP}`);
  assert.equal(c.reconcileCursor, null); assert.equal(c.recheckAll, false, "a full pass clears recheckAll");
  // The next run starts a new pass from the top.
  const r4 = await syncCore.reconcileShop(w.deps, SHOP, {maxItems: 50});
  assert.equal(r4.done, 50); assert.equal(seen[120], seen[0]);
});

test("13a: recheckAll set during a pass survives that pass; a deadline stops a run without losing its place", async () => {
  const w = await bigShop(120);
  const r1 = await syncCore.reconcileShop(w.deps, SHOP, {maxItems: 100});
  assert.equal(r1.finished, false);
  w.tick(1000);
  await syncCore.processEvent(w.deps, {shop: SHOP, topic: "shop/update", payload: {}});
  w.tick(1000);
  const r2 = await syncCore.reconcileShop(w.deps, SHOP, {maxItems: 100});
  assert.equal(r2.done, 20); assert.equal(r2.finished, true);
  assert.equal(w.f.store.get(`shopifyConnections/${SHOP}`).recheckAll, true, "the pass began before the currency change");
  w.tick(1000);
  // A run whose deadline has already passed checks nothing and keeps the cursor where it was.
  const r3 = await syncCore.reconcileShop(w.deps, SHOP, {maxItems: 100, deadlineMs: 1});
  assert.equal(r3.done, 0); assert.equal(r3.finished, false);
  assert.equal(w.f.store.get(`shopifyConnections/${SHOP}`).reconcileCursor, null);
  const r4 = await syncCore.reconcileShop(w.deps, SHOP);
  assert.equal(r4.done, 120); assert.equal(r4.finished, true);
  assert.equal(w.f.store.get(`shopifyConnections/${SHOP}`).recheckAll, false);
});

test("13b: a webhook subscription deleted at Shopify is detected and re-created; nothing happens with the switch off", async () => {
  const w = world();
  assert.deepEqual(await syncCore.checkWebhooks(w.deps, SHOP, {on: false}), {checked: false});
  assert.equal(w.shop.st.calls.length, 0, "switch off: no Shopify call");
  const first = await syncCore.checkWebhooks(w.deps, SHOP, {on: true});
  assert.deepEqual(first.created.sort(), [...shopApi.SYNC_TOPICS].sort());
  assert.equal(w.shop.st.subs.length, shopApi.SYNC_TOPICS.length);
  // Nothing missing: no create call.
  const creates = () => w.shop.st.calls.filter((c) => c.query === "TeeBoxSubscribe").length;
  const n0 = creates();
  assert.deepEqual((await syncCore.checkWebhooks(w.deps, SHOP, {on: true})).created, []);
  assert.equal(creates(), n0);
  // The seller (or Shopify, after failed deliveries) deletes one; another app's hook on a different address doesn't count.
  w.shop.st.subs = w.shop.st.subs.filter((s) => s.topic !== "INVENTORY_LEVELS_UPDATE");
  w.shop.st.subs.push({id: "other", topic: "INVENTORY_LEVELS_UPDATE", uri: "https://example.test/not-ours"});
  w.tick(15 * 60e3);
  const again = await syncCore.checkWebhooks(w.deps, SHOP, {on: true});
  assert.deepEqual(again.created, ["INVENTORY_LEVELS_UPDATE"]); assert.deepEqual(again.stillMissing, []);
  assert.equal(creates(), n0 + 1);
  assert.equal(w.shop.st.subs.filter((s) => s.uri === C.WEBHOOK_URL).length, shopApi.SYNC_TOPICS.length);
  const c = w.f.store.get(`shopifyConnections/${SHOP}`);
  assert.deepEqual(c.webhooksRecreated, ["INVENTORY_LEVELS_UPDATE"]); assert.equal(c.webhooksRecreatedAtMs, 1.75e12 + 15 * 60e3);
  assert.deepEqual(c.webhooksMissing, []);
});

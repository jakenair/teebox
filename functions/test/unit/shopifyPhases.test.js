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
    "users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true, shippingFrom: {line1: "1 Main St", city: "Austin", state: "TX", postal_code: "78701"}},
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

test("sync: Shopify's stock reaches the listing, its price only with keep prices in sync; a sale on TeeBox not yet pushed is held back", async () => {
  // 2026-12-17 brief: the price is copied at import only, unless the seller turns on "keep prices in sync".
  const w = world();
  const listingId = await publishLive(w);
  w.shop.st.price["gid://shopify/InventoryItem/21"] = "199.00";
  w.shop.st.stock["gid://shopify/InventoryItem/21"] = 5;
  assert.equal(await syncCore.syncItem(w.deps, IID(1)), "edited");
  let l = w.f.store.get("listings/" + listingId);
  assert.equal(l.ask, 249.99); assert.equal(l.quantity, 5);
  await w.f.db.doc(`shopifyConnections/${SHOP}`).update({keepPrices: true});
  w.tick(61000);
  assert.equal(await syncCore.syncItem(w.deps, IID(1)), "edited");
  l = w.f.store.get("listings/" + listingId);
  assert.equal(l.ask, 199);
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

test("with keep prices in sync, a price under TeeBox's floor ends the listing instead of leaving a stale price", async () => {
  const w = world({conn: {keepPrices: true}});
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
  assert.equal((await send("11111111-1111-4111-8111-111111111111", {enabled: true, syncWebhooks: false})).status, 200);
  assert.equal(w.f.store.get("shopifyEvents/11111111-1111-4111-8111-111111111111").status, "ignored");
  assert.equal(C.SHOPIFY_SYNC_WEBHOOKS, true, "shipped ON since 2026-12-11 (founder)");
  assert.equal(C.SHOPIFY_SYNC_OPEN, false, "still the test store only");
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

test("disconnect always takes the Shopify listings off sale through reconcile; a 'keep' request is ignored", async () => {
  // 2026-12-17 brief: "synced listings come down cleanly"; keeping them is no longer offered.
  for (const choice of ["end", "keep", undefined]) {
    const w = world();
    const listingId = await publishLive(w);
    await importer.recount(w.deps, SHOP);
    const r = await S.disconnect({...w.deps, flags: {enabled: true}}, {uid: "u1", data: {shopDomain: SHOP, listings: choice}});
    assert.equal(r.listings, "end"); assert.equal(r.live, 1);
    assert.equal(w.f.store.get(`shopifySecrets/${SHOP}`), undefined, "tokens deleted");
    await syncCore.reconcileShop(w.deps, SHOP);
    assert.equal(w.f.store.get("listings/" + listingId).status, "removed");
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

test("11a: the first email names both sides and says nothing was refunded yet", {skip: !fs.existsSync(built("ShopifyDoubleSale")) && "run `npm run build:emails` first"}, async () => {
  const {render} = require("@react-email/render");
  const T = require(built("ShopifyDoubleSale"));
  const ctx = alert.alertContext({id: "L1_2", listingId: "L1", sellerId: "u1", shopDomain: SHOP, productGid: "gid://shopify/Product/7",
    variantGid: "gid://shopify/ProductVariant/70", productTitle: "Qi10", variantTitle: "Black", sku: "QI10", shortfallUnits: 1, shopifyAvailable: 0, detectedAtMs: 1.75e12},
  {title: "TaylorMade Qi10"}, [{orderId: "pi_x", quantity: 1, amountCents: 1000, createdAtMs: 1.75e12, status: "paid", fulfillmentStatus: "", livemode: true}], "Fairway Finds");
  const text = async (c) => (await render(T(c))).replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;|’/g, "'").replace(/\s+/g, " ");
  const ops = await text({...ctx, audience: "ops"});
  assert.match(ops, /pi_x/); assert.match(ops, /Nothing has been cancelled or refunded yet/); assert.match(ops, /refunded in full automatically/); assert.match(ops, /L1_2/);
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

test("11c: a synced listing's stock (and its price, with keep prices in sync) is managed in Shopify until the shop is disconnected", async () => {
  const w = world();
  const listingId = await publishLive(w);
  const l = w.f.store.get("listings/" + listingId);
  const m = await managed.managedByShopify(w.f.db, listingId, l);
  assert.deepEqual(m, {shopDomain: SHOP, itemId: IID(1), keepPrices: false});
  assert.deepEqual(managed.changedManagedFields(l, {price: 200, quantity: l.quantity + 1}, m), ["quantity"], "price is the seller's to change in TeeBox");
  assert.deepEqual(managed.changedManagedFields(l, {price: 200, quantity: l.quantity}, {...m, keepPrices: true}), ["price"]);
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

// ── 2026-12-11: double-sale protection (founder decision): second stock read,
// automatic refund behind limits, unit put back, outcome emails; checkout
// stock check; sold-count fixes ──

const confirm = require("../../lib/shopify/doubleSaleConfirm");
const stockCheck = require("../../lib/shopify/stockCheck");
const core = require("../../lib/doubleSaleCore");
const INV21 = "gid://shopify/InventoryItem/21";

/** Money-side deps: a fake payment processor that records every call. */
function moneyWorld(w, {fail = null} = {}) {
  const calls = []; const alerts = [];
  const stripe = () => ({refunds: {create: async (p, o) => {
    calls.push({p, key: o && o.idempotencyKey});
    if (fail) { const e = new Error(fail.message || "declined"); e.code = fail.code; throw e; }
    return {id: "re_" + p.payment_intent, amount: 22900, currency: "usd", status: "succeeded"};
  }}});
  return {calls, alerts, deps: {db: w.f.db, now: w.deps.now, FieldValue, stripe, log: {error() {}},
    opsAlert: async (sev, title, details) => { alerts.push({sev, title, details}); }}};
}
const paidOrder = (listingId, o = {}) => ({listingId, sellerId: "u1", buyerId: "b1", quantity: 1, amountCents: 22900, status: "paid",
  fulfillmentStatus: "awaiting_seller_shipment", livemode: true, createdAt: Timestamp.fromMillis(1.75e12 + 1000), ...o});

/** An oversold listing with its order, confirmed by the second read. */
async function confirmed(w, order = {}) {
  const listingId = await oversell(w);
  const id = soldSync.doubleSaleId(listingId, 2);
  w.f.store.set("orders/pi_ds", paidOrder(listingId, order));
  w.tick(confirm.CONFIRM_DELAY_MS + 1000);
  assert.equal(await confirm.advance(w.deps, id), "confirmed");
  return {listingId, id, rec: () => w.f.store.get("shopifyDoubleSales/" + id)};
}

test("double sale: the second read waits, then confirms while Shopify is still below zero", async () => {
  const w = world();
  const listingId = await oversell(w);
  const id = soldSync.doubleSaleId(listingId, 2);
  assert.equal(w.f.store.get("shopifyDoubleSales/" + id).open, true);
  assert.equal(await confirm.advance(w.deps, id), "wait");
  w.tick(confirm.CONFIRM_DELAY_MS + 1);
  assert.equal(await confirm.advance(w.deps, id), "confirmed");
  const r = w.f.store.get("shopifyDoubleSales/" + id);
  assert.deepEqual([r.confirmState, r.confirmShortfall, r.confirmAvailable], ["confirmed", 1, -1]);
  assert.equal(await confirm.advance(w.deps, id), "none", "nothing more until the money side decides");
});

test("double sale: cleared when the seller restocked; nothing is refunded and the seller is told to ship", async () => {
  const w = world();
  const listingId = await oversell(w);
  const id = soldSync.doubleSaleId(listingId, 2);
  w.f.store.set("orders/pi_ds", paidOrder(listingId));
  w.shop.st.stock[INV21] = 2;
  w.tick(confirm.CONFIRM_DELAY_MS + 1);
  assert.equal(await confirm.advance(w.deps, id), "cleared");
  const m = moneyWorld(w);
  assert.equal(await core.processConfirmed(m.deps, id), "skipped");
  assert.equal(m.calls.length, 0);
  const a = alertWorld(w);
  assert.equal(await alert.sendOutcome(a.deps, id), "sent");
  assert.ok(a.sent.every((x) => x.react.ctx.stage === "cleared") && a.sent.length === 3);
  assert.equal(w.f.store.get("shopifyDoubleSales/" + id).open, false);
  assert.equal(w.f.store.get("orders/pi_ds").status, "paid");
});

test("double sale: Shopify unreadable six times becomes a manual case with a critical alert, never a refund", async () => {
  const w = world();
  const listingId = await oversell(w);
  const id = soldSync.doubleSaleId(listingId, 2);
  w.tick(confirm.CONFIRM_DELAY_MS + 1);
  const real = w.deps.fetch;
  w.deps.fetch = async () => { throw Object.assign(new Error("down"), {code: "shopify_down"}); };
  for (let i = 0; i < confirm.MAX_ATTEMPTS - 1; i++) { assert.equal(await confirm.advance(w.deps, id), "retry"); w.tick(120000); }
  assert.equal(await confirm.advance(w.deps, id), "unreadable");
  w.deps.fetch = real;
  const m = moneyWorld(w);
  assert.equal(await core.processConfirmed(m.deps, id), "skipped");
  const a = alertWorld(w);
  assert.equal(await alert.sendOutcome(a.deps, id), "sent");
  assert.ok(a.sent.every((x) => x.react.ctx.stage === "manual"));
  assert.ok(a.alerts.some((x) => x.sev === "critical" && /could not re-read Shopify/.test(x.title)));
});

test("double sale: a confirmed incident refunds the one TeeBox order once, removes the listing, puts the unit back, tells everyone", async () => {
  const w = world();
  const {listingId, id, rec} = await confirmed(w);
  const m = moneyWorld(w);
  assert.equal(await core.processConfirmed(m.deps, id), "refunded");
  assert.deepEqual(m.calls, [{p: {payment_intent: "pi_ds", reason: "requested_by_customer", refund_application_fee: true, reverse_transfer: true},
    key: "refund_pi_ds"}], "the seller button's own request and key");
  const o = w.f.store.get("orders/pi_ds");
  assert.deepEqual([o.status, o.refunded, o.fulfillmentStatus, o.relistOffer, o.refundId, o.refundedAmountCents, o.refundedBy],
      ["refunded", true, "refunded", "na", "re_pi_ds", 22900, "system_double_sale"]);
  const l = w.f.store.get("listings/" + listingId);
  assert.deepEqual([l.status, l.removedReason, l.removedVia, l.quantitySold], ["removed", "sold_on_shopify", "shopify", 1]);
  const refund = w.f.store.get("refunds/re_pi_ds");
  assert.deepEqual([refund.orderId, refund.amountCents, refund.actor, refund.fullRefund, refund.buyerId], ["pi_ds", 22900, "system", true, "b1"]);
  assert.match(refund.reason, /sold in the seller's own store/);
  assert.deepEqual([rec().refundState, rec().cancelledOrderId, rec().undoState, rec().refundUnits], ["refunded", "pi_ds", "pending", 1]);
  assert.equal(w.f.list("shopifyDoubleSaleCaps").length, 1);
  assert.ok(m.alerts.some((x) => x.sev === "warn" && /refunded automatically/.test(x.title)));
  // repeats change nothing
  assert.equal(await core.processConfirmed(m.deps, id), "skipped");
  assert.equal(m.calls.length, 1);
  // the listing trigger sees the sold count go down: sync count follows, new epoch, item not revived (Shopify took it down)
  assert.equal(soldSync.soldDecreased({source: "shopify", quantitySold: 2}, l), true);
  assert.equal(soldSync.revivable(l), false);
  assert.equal(await soldSync.noteSoldDecrease(w.deps, listingId, {revive: false}), "lowered");
  assert.deepEqual([w.item(IID(1)).teeboxSoldSynced, w.item(IID(1)).soldEpoch], [1, 1]);
  // Shopify side: the unit TeeBox took off goes back, never past zero, once
  assert.equal(w.shop.st.stock[INV21], -1);
  assert.equal(await confirm.advance(w.deps, id), "done");
  assert.equal(w.shop.st.stock[INV21], 0);
  assert.deepEqual(w.shop.st.adjust.at(-1), {key: "teebox-undo-" + id, delta: 1});
  assert.equal(await confirm.advance(w.deps, id), "none");
  assert.equal(w.shop.st.stock[INV21], 0);
  // outcome emails
  const a = alertWorld(w);
  assert.equal(await alert.sendOutcome(a.deps, id), "sent");
  assert.deepEqual(a.sent.map((x) => x.idempotencyKey), [`double-sale-outcome-seller-${id}`, `double-sale-outcome-ops-${id}-0`, `double-sale-outcome-ops-${id}-1`]);
  const ctx = a.sent[0].react.ctx;
  assert.deepEqual([ctx.stage, ctx.orderId, ctx.amount, ctx.undoState, ctx.undoUnits], ["refunded", "pi_ds", "$229.00", "done", 1]);
  assert.equal(await alert.sendOutcome(a.deps, id), "skipped");
  assert.deepEqual([rec().open, rec().outcomeStage], [false, "refunded"]);
});

test("double sale: the seller already fixed Shopify stock, so nothing is put back", async () => {
  const w = world();
  const {id, rec} = await confirmed(w);
  const m = moneyWorld(w);
  assert.equal(await core.processConfirmed(m.deps, id), "refunded");
  w.shop.st.stock[INV21] = 0; const n = w.shop.st.adjust.length;
  assert.equal(await confirm.advance(w.deps, id), "not_needed");
  assert.equal(w.shop.st.adjust.length, n); assert.equal(rec().undoState, "not_needed");
});

for (const [name, order, why] of [
  ["over $500", {amountCents: 50001}, "over_order_cap"],
  ["a label was bought", {labelUrl: "https://x/label.pdf"}, "already_shipping"],
  ["it has tracking", {trackingNumber: "1Z"}, "already_shipping"],
  ["it shipped", {fulfillmentStatus: "shipped"}, "already_shipping"],
  ["the order is for 2 units but 1 is short", {quantity: 2}, "quantity_mismatch"],
  ["the order is test-mode", {livemode: false}, "not_live_order"],
  ["the order is disputed", {disputed: true}, "disputed"],
  ["the order was partly refunded", {partiallyRefunded: true}, "no_paid_order"],
]) {
  test(`double sale: no automatic refund when ${name}; alert instead`, async () => {
    const w = world();
    const {listingId, id, rec} = await confirmed(w, order);
    const before = JSON.stringify(w.f.store.get("orders/pi_ds"));
    const m = moneyWorld(w);
    assert.equal(await core.processConfirmed(m.deps, id), "manual_required");
    assert.equal(m.calls.length, 0);
    assert.deepEqual([rec().refundState, rec().manualReason], ["manual_required", why]);
    assert.equal(JSON.stringify(w.f.store.get("orders/pi_ds")), before);
    assert.notEqual(w.f.store.get("listings/" + listingId).status, "removed");
    assert.equal(m.alerts.filter((x) => x.sev === "critical" && /needs your decision/.test(x.title)).length, 1);
    assert.equal(await core.processConfirmed(m.deps, id), "skipped");
    assert.equal(m.alerts.length, 1, "alerted once");
    const a = alertWorld(w);
    assert.equal(await alert.sendOutcome(a.deps, id), "sent");
    assert.ok(a.sent.every((x) => x.react.ctx.stage === "manual" && x.react.ctx.manualReason === why));
  });
}

test("double sale: exactly $500.00 is refunded; the fourth of the day for one shop is not", async () => {
  const w = world();
  const {id} = await confirmed(w, {amountCents: 50000});
  const m = moneyWorld(w);
  assert.equal(await core.processConfirmed(m.deps, id), "refunded");
  const day = new Date(w.deps.now()).toISOString().slice(0, 10);
  assert.equal(w.f.store.get(`shopifyDoubleSaleCaps/${SHOP}_${day}`).count, 1);
  // two more today already
  w.f.store.set(`shopifyDoubleSaleCaps/${SHOP}_${day}`, {shopDomain: SHOP, day, count: 3});
  const base = w.f.store.get("shopifyDoubleSales/" + id);
  w.f.store.set("orders/pi_ds4", paidOrder(base.listingId, {createdAt: Timestamp.fromMillis(w.deps.now())}));
  w.f.store.set("shopifyDoubleSales/L4_1", {...base, refundState: null, cancelledOrderId: null, capDay: null, undoState: null, open: true});
  assert.equal(await core.processConfirmed(m.deps, "L4_1"), "manual_required");
  assert.equal(w.f.store.get("shopifyDoubleSales/L4_1").manualReason, "over_daily_cap");
  assert.equal(m.calls.length, 1, "no fourth refund");
  assert.equal(w.f.store.get("orders/pi_ds4").status, "paid");
  assert.equal(w.f.store.get(`shopifyDoubleSaleCaps/${SHOP}_${day}`).count, 3);
});

test("double sale: the off switch, a missing config and a processor failure never leave it silent", async () => {
  let w = world();
  let c = await confirmed(w);
  w.f.store.set("config/shopifySync", {...w.f.store.get("config/shopifySync"), autoRefundOff: true});
  let m = moneyWorld(w);
  assert.equal(await core.processConfirmed(m.deps, c.id), "manual_required");
  assert.equal(c.rec().manualReason, "auto_refund_off"); assert.equal(m.calls.length, 0);

  w = world(); c = await confirmed(w);
  m = moneyWorld(w, {fail: {code: "card_error", message: "nope"}});
  assert.equal(await core.processConfirmed(m.deps, c.id), "refund_failed");
  assert.equal(w.f.store.get("orders/pi_ds").status, "paid", "order untouched when the refund fails");
  assert.ok(m.alerts.some((x) => x.sev === "critical" && /FAILED/.test(x.title)));
  assert.equal(await core.processConfirmed(m.deps, c.id), "skipped");

  w = world(); c = await confirmed(w);
  m = moneyWorld(w, {fail: {code: "charge_already_refunded"}});
  assert.equal(await core.processConfirmed(m.deps, c.id), "refunded", "already refunded at the processor counts as done");
  assert.equal(w.f.store.get("orders/pi_ds").refunded, true);
  assert.equal(w.f.list("refunds").length, 0, "no second buyer email");

  w = world(); c = await confirmed(w);
  m = moneyWorld(w, {fail: {code: "idempotency_key_in_use"}});
  assert.equal(await core.processConfirmed(m.deps, c.id), "retry");
  assert.equal(c.rec().refundState, "refund_pending");
});

test("double sale: when the seller refunded the order first, TeeBox pays nothing more and still puts the unit back", async () => {
  const w = world();
  const {id, rec} = await confirmed(w);
  const m = moneyWorld(w);
  // the seller's own button runs between our pick and our refund
  const realGet = m.deps.db.doc;
  let n = 0;
  m.deps.db = {...w.f.db, doc: (p) => {
    if (p === "orders/pi_ds" && ++n === 1) w.f.store.set("orders/pi_ds", {...w.f.store.get("orders/pi_ds"), refunded: true, status: "refunded", refundId: "re_seller"});
    return realGet(p);
  }};
  assert.equal(await core.processConfirmed(m.deps, id), "refunded");
  assert.equal(m.calls.length, 0);
  assert.deepEqual([rec().refundId, rec().refundedBySeller, rec().undoState], ["re_seller", true, "pending"]);
});

test("pickOrder takes the newest paid order only, and listingAfter never puts a unit back on sale", () => {
  const rec = {sellerId: "u1", confirmShortfall: 1, teeboxUnsyncedUnits: 1};
  const o = (id, at, x = {}) => ({id, ...paidOrder("L", {createdAt: Timestamp.fromMillis(at), ...x})});
  assert.equal(core.pickOrder(rec, [o("old", 1), o("new", 5), o("mid", 3)]).order.id, "new");
  assert.equal(core.pickOrder(rec, [o("old", 1), o("new", 5, {refunded: true})]).order.id, "old");
  assert.deepEqual(core.pickOrder(rec, []), {manual: "no_paid_order"});
  assert.deepEqual(core.pickOrder(rec, [o("x", 1, {sellerId: "someone_else"})]), {manual: "no_paid_order"});
  assert.deepEqual(core.listingAfter({status: "sold", quantitySold: 1, orderId: "pi"}, 1, "pi"),
      {set: {quantitySold: 0, status: "removed", removedReason: "sold_on_shopify", removedVia: "shopify"}, del: ["soldAt", "soldTo", "orderId"]});
  assert.deepEqual(core.listingAfter({status: "active", quantity: 3, quantitySold: 2}, 1, "pi").set.status, "removed");
  assert.deepEqual(core.listingAfter({status: "pending", quantitySold: 2}, 1, "pi"), {set: {}, del: []});
  assert.deepEqual(core.listingAfter({status: "removed", removedReason: "admin_takedown", quantitySold: 1}, 1, "pi"), {set: {quantitySold: 0}, del: []});
});

test("fix: after a refund lowers the sold count, the next sale is pushed to Shopify again with a new key", async () => {
  const w = world();
  const listingId = await publishLive(w);
  const L = () => w.f.store.get("listings/" + listingId);
  w.f.store.set("listings/" + listingId, {...L(), quantitySold: 1});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "decremented");
  assert.equal(w.shop.st.stock[INV21], 2);
  w.f.store.set("listings/" + listingId, {...L(), quantitySold: 0}); // refunded
  assert.equal(await soldSync.noteSoldDecrease(w.deps, listingId, {revive: true}), "lowered");
  w.f.store.set("listings/" + listingId, {...L(), quantitySold: 1}); // sold again
  assert.equal(await soldSync.pushSold(w.deps, listingId), "decremented");
  assert.equal(w.shop.st.stock[INV21], 1, "lowered a second time");
  assert.deepEqual(w.shop.st.adjust.map((a) => a.key), [`teebox-${listingId}-sold-1`, `teebox-${listingId}-sold-1-e1`]);
  // the hook was missed: pushSold itself notices sold < synced and follows it down
  w.f.store.set("listings/" + listingId, {...L(), quantitySold: 0});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "up_to_date");
  assert.deepEqual([w.item(IID(1)).teeboxSoldSynced, w.item(IID(1)).soldEpoch], [0, 2]);
  assert.equal(shopApi.adjustKey("L", 3), "teebox-L-sold-3"); assert.equal(shopApi.adjustKey("L", 3, 2), "teebox-L-sold-3-e2");
  assert.equal(soldSync.doubleSaleId("L", 2), "L_2"); assert.equal(soldSync.doubleSaleId("L", 2, 1), "L_2_e1");
});

test("fix: a listing parked by a refund is not read as ended by the seller; relisted, it follows Shopify again", async () => {
  const rr = require("../../lib/refundRelist");
  assert.deepEqual(syncCore.PARKED_REASONS, [rr.PENDING, rr.DECLINED, "seller_removed"]);
  const w = world();
  const listingId = await publishLive(w);
  const L = () => w.f.store.get("listings/" + listingId);
  for (const reason of syncCore.PARKED_REASONS) {
    w.f.store.set("listings/" + listingId, {...L(), status: "removed", removedReason: reason, refundHoldOrderId: "pi_1"});
    w.tick(61000);
    assert.equal(await syncCore.syncItem(w.deps, IID(1)), "none");
    assert.deepEqual([w.item(IID(1)).state, w.item(IID(1)).listingRemovedBySeller], ["live", undefined]);
  }
  // the seller says Yes: active again; Shopify's price change is followed (keep prices in sync is on)
  await w.f.db.doc(`shopifyConnections/${SHOP}`).update({keepPrices: true});
  w.f.store.set("listings/" + listingId, {...L(), status: "active", removedReason: FieldValue.delete()});
  const cur = L(); delete cur.removedReason; delete cur.refundHoldOrderId; w.f.store.set("listings/" + listingId, cur);
  w.shop.st.price[INV21] = "199.00"; w.tick(61000);
  assert.equal(await syncCore.syncItem(w.deps, IID(1)), "edited");
  assert.equal(L().ask, 199);
  // a sold-out item that went "ended" comes back under sync when its sale is refunded
  w.f.store.set("shopifyItems/" + IID(1), {...w.item(IID(1)), state: "ended", teeboxSoldSynced: 1});
  assert.equal(await soldSync.noteSoldDecrease(w.deps, listingId, {revive: true}), "lowered_revived");
  assert.equal(w.item(IID(1)).state, "live");
  // still ended by the seller: stays ended
  w.f.store.set("listings/" + listingId, {...L(), status: "removed", removedReason: "seller_ended"});
  w.tick(61000);
  assert.equal(await syncCore.syncItem(w.deps, IID(1)), "ended_by_seller");
});

test("fix: a sale whose Shopify decrease failed is flagged and pushed by the next reconcile", async () => {
  const w = world();
  const listingId = await publishLive(w);
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), quantitySold: 1});
  const real = w.deps.fetch;
  w.deps.fetch = async () => { throw Object.assign(new Error("down"), {code: "shopify_down"}); };
  assert.equal(await soldSync.pushSold(w.deps, listingId), "retry");
  assert.equal(w.item(IID(1)).soldPushPending, true);
  assert.equal(w.shop.st.stock[INV21], 3);
  w.deps.fetch = real; w.tick(61000);
  assert.deepEqual(await soldSync.retryPendingPushes(w.deps, SHOP), ["decremented"]);
  assert.equal(w.shop.st.stock[INV21], 2);
  assert.equal(w.item(IID(1)).soldPushPending, false);
  assert.deepEqual(await soldSync.retryPendingPushes(w.deps, SHOP), []);
  // a busy item (another worker holds it) is flagged too
  w.f.store.set("listings/" + listingId, {...w.f.store.get("listings/" + listingId), quantitySold: 2});
  w.f.store.set("shopifyItems/" + IID(1), {...w.item(IID(1)), lease: {holder: "other", until: w.deps.now() + 30000}});
  assert.equal(await soldSync.pushSold(w.deps, listingId), "busy");
  assert.equal(w.item(IID(1)).soldPushPending, true);
});

test("checkout stock check: gone when Shopify has too few, ok otherwise, error (sale allowed) when it can't tell", async () => {
  const s = (o) => ({exists: true, available: 1, tracked: true, requiresShipping: true, continueSelling: false, productStatus: "ACTIVE", price: "1.00", ...o});
  assert.equal(stockCheck.verdict(s({}), {quantity: 1}).state, "ok");
  assert.deepEqual(stockCheck.verdict(s({available: 0}), {quantity: 1}), {state: "gone", why: "shopify_sold_out", available: 0});
  assert.equal(stockCheck.verdict(s({available: 1}), {quantity: 2}).state, "gone");
  assert.equal(stockCheck.verdict(s({available: 1}), {quantity: 1, unsynced: 1}).state, "gone", "a TeeBox sale not yet pushed counts");
  assert.equal(stockCheck.verdict({exists: false}).state, "gone");
  assert.equal(stockCheck.verdict(s({productStatus: "DRAFT"})).state, "gone");
  assert.equal(stockCheck.verdict(s({available: 0, continueSelling: true})).state, "ok");
  const w = world();
  const listingId = await publishLive(w);
  const calls = w.shop.st.calls.length;
  assert.deepEqual(await stockCheck.check(w.deps, {listingId, quantity: 1}), {state: "ok", available: 3});
  assert.equal(w.shop.st.calls.length, calls + 1, "one read");
  w.shop.st.stock[INV21] = 0;
  assert.equal((await stockCheck.check(w.deps, {listingId, quantity: 1})).state, "gone");
  assert.equal((await stockCheck.check(w.deps, {listingId: "notShopify", quantity: 1})).state, "skip");
  assert.equal((await stockCheck.check(w.deps, {listingId: "../x", quantity: 1})).state, "skip");
  const writes = w.f.writes.length;
  w.deps.fetch = async () => { throw new Error("down"); };
  assert.equal((await stockCheck.check(w.deps, {listingId, quantity: 1})).state, "error");
  assert.equal(w.f.writes.length, writes, "the check writes nothing");
});

test("double sale: every outcome email renders and says the right thing", {skip: !fs.existsSync(built("ShopifyDoubleSale")) && "run `npm run build:emails` first"}, async () => {
  const {render} = require("@react-email/render");
  const T = require(built("ShopifyDoubleSale"));
  const text = async (c) => (await render(T(c))).replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;|’/g, "'").replace(/\s+/g, " ");
  const base = {itemTitle: "TaylorMade Qi10", shopName: "Fairway Finds", shopDomain: SHOP, orderId: "pi_x", amount: "$229.00", units: 1,
    incidentId: "L1_2", listingId: "L1", sellerId: "u1", productTitle: "Qi10", sku: "QI10", shopifyProductId: "7"};
  let t = await text({...base, audience: "seller", stage: "refunded", undoState: "done", undoUnits: 1});
  assert.match(t, /do not ship the TeeBox order/); assert.match(t, /refunded the buyer in full \( ?\$229\.00 ?\)/); assert.match(t, /pi_x/);
  assert.match(t, /put back the 1 unit TeeBox had taken off your Shopify stock/); assert.match(t, /off sale/);
  assert.doesNotMatch(t, /put this item back on sale|relist it/i);
  t = await text({...base, audience: "seller", stage: "refunded", undoState: "failed", undoUnits: 1});
  assert.match(t, /Please add 1 back in Shopify/);
  t = await text({...base, audience: "seller", stage: "manual", manualReason: "over_order_cap"});
  assert.match(t, /don't ship the TeeBox order yet/); assert.match(t, /Nothing has been cancelled or refunded/);
  t = await text({...base, audience: "seller", stage: "cleared"});
  assert.match(t, /ship it as normal/);
  t = await text({...base, audience: "ops", stage: "manual", manualReason: "over_order_cap"});
  assert.match(t, /over the \$500 automatic limit/); assert.match(t, /pi_x/);
  t = await text({...base, audience: "ops", stage: "manual", manualReason: "over_daily_cap"});
  assert.match(t, /already had 3 automatic refunds today/);
  t = await text({...base, audience: "ops", stage: "refunded", undoState: "done", undoUnits: 1});
  assert.match(t, /refunded in full \( ?\$229\.00 ?\)/); assert.match(t, /not offered for relist/);
  for (const stage of ["detected", "refunded", "manual", "cleared"]) {
    assert.ok(T.subject({...base, audience: "ops", stage}).length <= 50);
    assert.ok(T.subject({audience: "seller", stage}).length > 10);
  }
});

// ── settings-page callable (lib/shopify/store.js, 2026-12-17) ──────────────
const store = require("../../lib/shopify/store");
const call = (w, data, uid = "u1") => store.handle({...w.deps, flags: {enabled: true}}, {uid, data, deadlineMs: w.deps.now() + 60000});
const publishQueued = async (w) => { for (const p of w.f.list("shopifyItems")) if (w.f.store.get(p).state === "publishing") await publisher.publishOne(w.deps, p.split("/")[1]); };

test("store: the preview lists items and publishes nothing until Start syncing", async () => {
  const w = world({products: [1, 2].map((n) => product(n))});
  await importAll(w);
  const v = await call(w, {op: "list", shop: SHOP});
  assert.equal(v.started, false); assert.equal(v.items.length, 2);
  assert.equal(w.f.list("listings").length, 0);
  assert.doesNotMatch(JSON.stringify(v), /accessToken|refreshToken|Enc"/);
});

test("store: choosing a selection skips the rest; with payouts + ship-from the chosen ones publish", async () => {
  const w = world({products: [1, 2].map((n) => product(n))});
  await importAll(w);
  for (const n of [1, 2]) await publisher.saveReview(w.deps, {uid: "u1", itemId: IID(n), draft: DRAFT});
  const r = await call(w, {op: "start", shop: SHOP, itemIds: [IID(1)]});
  assert.equal(r.skipped, 1);
  assert.equal(w.item(IID(2)).state, "skipped");
  await publishQueued(w);
  assert.equal(w.item(IID(1)).state, "live");
});

test("store: nothing is queued while payouts or ship-from are missing", async () => {
  const w = world();
  await w.f.db.doc("users/u1").update({shippingFrom: null});
  await importAll(w);
  await publisher.saveReview(w.deps, {uid: "u1", itemId: IID(1), draft: DRAFT});
  await call(w, {op: "start", shop: SHOP, all: true});
  assert.notEqual(w.item(IID(1)).state, "publishing");
  const v = await call(w, {op: "list", shop: SHOP});
  assert.deepEqual(v.setup, {payouts: true, shipFrom: false});
});

test("store: a new shop stops at its cap; Admin's number per seller wins", async () => {
  const w = world({products: [1, 2, 3].map((n) => product(n))});
  w.f.store.set("storeCaps/u1", {cap: 2});
  await importAll(w);
  for (const n of [1, 2, 3]) await publisher.saveReview(w.deps, {uid: "u1", itemId: IID(n), draft: DRAFT});
  await call(w, {op: "start", shop: SHOP, all: true});
  assert.equal(w.f.list("shopifyItems").filter((p) => w.f.store.get(p).state === "publishing").length, 2);
});

test("store: keep prices in sync is a plain on/off; another seller can't change it", async () => {
  const w = world();
  await importAll(w);
  assert.equal((await call(w, {op: "settings", shop: SHOP, keepPrices: true})).keepPrices, true);
  assert.equal(w.f.store.get(`shopifyConnections/${SHOP}`).keepPrices, true);
  await assert.rejects(call(w, {op: "settings", shop: SHOP, keepPrices: "yes"}));
  await assert.rejects(call(w, {op: "settings", shop: SHOP, keepPrices: false}, "u2"));
});

test("store: disconnect takes synced listings down and tokens are deleted", async () => {
  const w = world();
  const listingId = await publishLive(w);
  const r = await call(w, {op: "disconnect", shop: SHOP});
  assert.equal(r.status, "disconnected");
  assert.equal(w.f.store.get(`shopifySecrets/${SHOP}`), undefined);
  assert.equal(w.f.store.get("listings/" + listingId).status, "removed");
});

test("store: unknown operations are refused", async () => {
  const w = world();
  await assert.rejects(call(w, {op: "publishEverything"}), /Unknown request/);
  await assert.rejects(call(w, {op: "list"}, null), /Sign in/);
});

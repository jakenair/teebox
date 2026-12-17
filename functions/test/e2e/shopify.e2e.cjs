// End-to-end test of Shopify sync against the Firestore/Auth/Storage EMULATORS
// and a FAKE Shopify (no network). The real functions from shopifySync.js run:
// shopifyAuth over HTTP (express), callables and triggers through .run().
//   install (OAuth) -> claim from Connected tools -> import -> review -> publish
//   -> Shopify stock/price change (webhook) -> TeeBox listing updated
//   -> TeeBox sale (quantitySold) -> Shopify stock lowered once
//   -> disconnect "end" -> listing off sale.
// Every secret here is generated in this process. Run: test/e2e/run-shopify-e2e.sh
const path = require("path");
const crypto = require("crypto");
for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST"]) if (!process.env[k]) throw new Error(k + " unset — refusing");
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || "127.0.0.1:9199";
process.env.STORAGE_EMULATOR_HOST = process.env.STORAGE_EMULATOR_HOST || "http://127.0.0.1:9199";
process.env.GCLOUD_PROJECT = "demo-teebox";
for (const k of ["RESEND_API_KEY", "OPS_ALERT_WEBHOOK", "STRIPE_SECRET_KEY"]) delete process.env[k];
process.env.SHOPIFY_TOKEN_KEY = crypto.randomBytes(32).toString("hex"); // throwaway sealing key
const APP_SECRET = crypto.randomBytes(24).toString("hex"); // throwaway "client secret"

const FN = path.join(__dirname, "..", "..");
const SHOP = "teebox-sync-test.myshopify.com";
const LOC = "gid://shopify/Location/9";
const INV = "gid://shopify/InventoryItem/21";

// ── No real network: only the emulators on localhost ─────────────────────────
const https = require("https");
const blocked = [];
https.request = function(...a) {
  const o = typeof a[0] === "string" || a[0] instanceof URL ? new URL(a[0]) : (a[0] || {});
  blocked.push(String(o.hostname || o.host)); throw new Error("harness: blocked https");
};

// ── Fake Secret Manager (the function reads shopify-app-* by REST) ───────────
const gal = require(path.join(FN, "node_modules/google-auth-library"));
const secretReads = [];
// (the package's exports are read-only getters, so patch the class itself)
gal.GoogleAuth.prototype.getProjectId = async function() { return "demo-teebox"; };
gal.GoogleAuth.prototype.getClient = async function() {
  return {request: async ({url}) => {
    const m = url.match(/\/secrets\/([^/]+)\/versions\/latest:access$/);
    secretReads.push(m && m[1]);
    if (!m || m[1] !== "shopify-app-teebox-sync-test") throw new Error("no such secret");
    return {data: {payload: {data: Buffer.from(APP_SECRET).toString("base64")}}};
  }};
};

// ── Fake Shopify (OAuth token endpoint + Admin GraphQL) ──────────────────────
const shop = {stock: 3, price: "249.99", status: "ACTIVE", adjust: [], keys: new Map(), tokens: new Set(), subs: [], calls: [], stateIds: []};
const product = () => ({id: "gid://shopify/Product/1", title: "TaylorMade Qi10 Driver", vendor: "TaylorMade", productType: "Drivers", tags: [],
  status: shop.status, isGiftCard: false, requiresSellingPlan: false, descriptionHtml: "<p>Light marks on the crown.</p>", description: "Light marks on the crown.",
  media: {nodes: [{mediaContentType: "IMAGE", image: {url: "https://cdn.shopify.com/s/files/1/qi10-a.jpg"}},
    {mediaContentType: "IMAGE", image: {url: "https://cdn.shopify.com/s/files/1/qi10-b.jpg"}}]},
  variants: {pageInfo: {hasNextPage: false}, nodes: [{id: "gid://shopify/ProductVariant/11", title: "Default Title", price: shop.price, sku: "QI10",
    inventoryPolicy: "DENY", selectedOptions: [{name: "Title", value: "Default Title"}], media: {nodes: []},
    inventoryItem: {id: INV, tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: shop.stock}]}}}]}});
function graphql(q, v) {
  const name = q.match(/(?:query|mutation) (\w+)/)[1];
  shop.calls.push(name);
  if (name === "TeeBoxShopInfo" || /shop\s*\{/.test(q) && !/products|inventoryItem/.test(q)) {
    return {shop: {id: "gid://shopify/Shop/1", name: "Fairway Finds", currencyCode: "USD"}, locations: {nodes: [{id: LOC, name: "Main", isActive: true}]}};
  }
  if (name === "TeeBoxProducts") return {products: {nodes: [product()], pageInfo: {hasNextPage: false, endCursor: "c1"}}};
  if (name === "TeeBoxItemState") {
    shop.stateIds.push(v.id);
    return {inventoryItem: {id: INV, tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: shop.stock}]},
      variant: {id: "v", price: shop.price, inventoryPolicy: "DENY", product: {id: "p", status: shop.status}}}};
  }
  if (name === "TeeBoxSold") {
    if (shop.keys.has(v.key)) return shop.keys.get(v.key);
    const ch = v.input.changes[0];
    if (ch.changeFromQuantity !== shop.stock) return {inventoryAdjustQuantities: {inventoryAdjustmentGroup: null, userErrors: [{message: "stale", code: "CHANGE_FROM_QUANTITY_STALE"}]}};
    shop.stock += ch.delta; shop.adjust.push({key: v.key, delta: ch.delta});
    const ok = {inventoryAdjustQuantities: {inventoryAdjustmentGroup: {id: "g" + shop.adjust.length}, userErrors: []}};
    shop.keys.set(v.key, ok); return ok;
  }
  if (name === "TeeBoxSubscriptions") return {webhookSubscriptions: {nodes: shop.subs}};
  if (name === "TeeBoxUnsubscribe") { shop.subs = shop.subs.filter((x) => x.id !== v.id); return {webhookSubscriptionDelete: {deletedWebhookSubscriptionId: v.id, userErrors: []}}; }
  if (name === "TeeBoxUninstall") { shop.uninstalled = true; return {appUninstall: {app: {id: "gid://shopify/App/1"}, userErrors: []}}; }
  if (name === "TeeBoxSubscribe") { const n = {id: "w" + shop.subs.length, topic: v.topic, uri: v.uri}; shop.subs.push(n); return {webhookSubscriptionCreate: {webhookSubscription: n, userErrors: []}}; }
  throw new Error("fake shopify: unexpected " + name);
}
const realFetch = global.fetch;
global.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return realFetch(url, init);
  if (u.hostname !== SHOP) { blocked.push(u.hostname); throw new Error("harness: blocked " + u.hostname); }
  const json = (status, body) => ({ok: status < 400, status, json: async () => body, headers: {get: (h) => (/api-version/i.test(h) ? "2026-10" : null)}});
  if (u.pathname === "/admin/oauth/access_token") {
    const p = new URLSearchParams(init.body);
    if (p.get("client_secret") !== APP_SECRET) return json(401, {error: "invalid_client"});
    const at = "shpat_" + crypto.randomBytes(12).toString("hex"); shop.tokens.add(at);
    return json(200, {access_token: at, expires_in: 3600, refresh_token: "shprt_" + crypto.randomBytes(12).toString("hex"),
      refresh_token_expires_in: 7776000, scope: "read_products,read_inventory,write_inventory,read_locations"});
  }
  if (/\/admin\/api\/[^/]+\/graphql\.json$/.test(u.pathname)) {
    if (!shop.tokens.has(init.headers["X-Shopify-Access-Token"])) return json(401, {errors: "unauthorized"});
    const b = JSON.parse(init.body);
    return json(200, {data: graphql(b.query, b.variables || {})});
  }
  return json(404, {});
};

// Photos from cdn.shopify.com: a generated JPEG (the real fetcher is SSRF-guarded and would need DNS).
const sharp = require(path.join(FN, "node_modules/sharp"));
const photoFetch = require(path.join(FN, "lib/photoFetch"));
photoFetch.fetchPhoto = async (url) => {
  const h = crypto.createHash("sha256").update(url).digest();
  return {buffer: await sharp({create: {width: 800, height: 600, channels: 3, background: {r: h[0], g: h[1], b: h[2]}}}).jpeg().toBuffer(), contentType: "image/jpeg", ext: "jpg"};
};
// Emails: capture instead of sending.
const sent = [];
const {render: renderEmail} = require(path.join(FN, "node_modules/@react-email/render"));
const plain = (html) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
require(path.join(FN, "lib/email")).sendEmail = async (o) => {
  const text = o.template === "ShopifyDoubleSale" && o.react ? plain(await renderEmail(o.react)) : "";
  sent.push({to: o.to, subject: o.subject, template: o.template, text});
};

// 2026-12-11: a FAKE payment processor for the double-sale refund (records every call; no network).
const Module = require("module"); const fs = require("fs");
const refundCalls = [];
{
  const sp = fs.realpathSync(require.resolve("stripe", {paths: [FN]}));
  const m = new Module(sp); m.filename = sp; m.loaded = true;
  m.exports = () => ({refunds: {create: async (p, o) => {
    refundCalls.push({p, key: o && o.idempotencyKey});
    return {id: "re_" + p.payment_intent, amount: 22900, currency: "usd", status: "succeeded"};
  }}});
  require.cache[sp] = m;
}
// Google identity for the checkout stock question: this process is "the project's own service account".
const OWN_SA = "runtime@demo-teebox.iam.gserviceaccount.com";
const idTokens = {good: {email: OWN_SA, email_verified: true}, stranger: {email: "someone@else.iam.gserviceaccount.com", email_verified: true}};
gal.GoogleAuth.prototype.getCredentials = async function() { return {client_email: OWN_SA}; };
gal.OAuth2Client.prototype.verifyIdToken = async function({idToken, audience}) {
  if (!idTokens[idToken] || audience !== process.env.STORE_STOCK_URL) throw new Error("bad token");
  return {getPayload: () => idTokens[idToken]};
};
let stockToken = "good";
gal.GoogleAuth.prototype.getIdTokenClient = async function() {
  return {request: async ({url, data}) => {
    const r = await realFetch(url, {method: "POST", headers: {"authorization": "Bearer " + stockToken, "content-type": "application/json"}, body: JSON.stringify(data)});
    if (!r.ok) throw Object.assign(new Error("http " + r.status), {code: r.status});
    return {data: await r.json()};
  }};
};

require(path.join(FN, "index.js")); // initializes firebase-admin, as in prod
const moneyFn = require(path.join(FN, "doubleSaleRefund.js"));
const storeStock = require(path.join(FN, "lib/storeStockCheck.js"));
const S = require(path.join(FN, "shopifySync.js"));
const config = require(path.join(FN, "lib/shopify/config"));
// The stock-webhook switch ships ON (2026-12-11). This run starts with it off and turns it on per section,
// so both behaviours are exercised.
const shippedWebhooksOn = config.syncWebhooksOn();
config.syncWebhooksOn = () => false;
const registry = require(path.join(FN, "lib/shopify/registry"));
const oauth = require(path.join(FN, "lib/shopify/oauth"));
const {CONSENT} = require(path.join(FN, "lib/shopify/consent"));
const admin = require(path.join(FN, "node_modules/firebase-admin"));
const express = require(path.join(FN, "node_modules/express"));
const db = admin.firestore();

const results = [];
const check = (name, ok, detail) => {
  results.push({name, ok: !!ok});
  console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined && !ok ? "  " + JSON.stringify(detail).slice(0, 600) : ""));
};
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
const sign = (params) => { const q = new URLSearchParams(params).toString(); return q + "&hmac=" + crypto.createHmac("sha256", APP_SECRET).update(oauth.signedMessage(q)).digest("hex"); };
const real = require("./realListing.cjs");
const doc = async (p) => { if (p.startsWith("listings/")) return real.read(db, p.slice(9)); const s = await db.doc(p).get(); return s.exists ? s.data() : null; };
const req = (uid, data) => ({auth: uid ? {uid, token: {auth_time: Math.floor(Date.now() / 1000)}} : undefined, data, rawRequest: {}});
const snap = async (p) => p.startsWith("listings/") ? real.snap(db, p.slice(9)) : db.doc(p).get();
const none = {exists: false, data: () => undefined};
const ev = (params, before, after) => ({id: crypto.randomUUID(), params, data: {before, after}});

async function mkUser(label, extra) {
  const u = await admin.auth().createUser({email: `qa-shopify-${label}-${Date.now()}@example.test`, password: "qa-pass-123456", emailVerified: true});
  await db.doc("users/" + u.uid).set({displayName: "QA " + label, ...(extra || {})});
  return u.uid;
}
const CONSENTED = {sellerVerified: true, sellerAge18At: 1, sellerTermsVersion: "2026-11-17", stripeChargesEnabled: true,
  shippingFrom: {line1: "1 Main St", city: "Austin", state: "TX", postal_code: "78701"}}; // 2026-12-17: ship-from is required before synced items go live

(async () => {
  const app = express();
  app.all("/shopifyAuth/*", (q, r) => S.shopifyAuth(q, r));
  app.post("/shopifyWebhook", express.raw({type: "*/*"}), (q, r) => { q.rawBody = q.body; return S.shopifyWebhook(q, r); });
  app.post("/shopifyStockCheck", express.json(), (q, r) => S.shopifyStockCheck(q, r));
  const server = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  const BASE = `http://127.0.0.1:${server.address().port}`;
  process.env.STORE_STOCK_URL = `${BASE}/shopifyStockCheck`;

  const owner = await mkUser("owner", CONSENTED);
  const other = await mkUser("other", CONSENTED);

  // ── Registry and test switch, as the registry script does ──────────────────
  await registry.register(db, {shop: SHOP, clientId: "0123456789abcdef0123456789abcdef", expectedUid: owner, now: Date.now()});
  await registry.setTestAccess(db, {shop: SHOP, uid: owner, allow: true, now: Date.now()});
  await registry.setTestAccess(db, {shop: SHOP, uid: other, allow: true, now: Date.now()});
  const paused = await rejects(S.shopifyGetStatus.run(req(owner, {})));
  check("status answers while paused", !paused);
  await registry.setPaused(db, {paused: false, now: Date.now()});

  // ── Install: /start -> Shopify authorize -> /callback -> Connected tools ────
  const ts = String(Math.floor(Date.now() / 1000));
  const start = await realFetch(`${BASE}/shopifyAuth/start?${sign({shop: SHOP, timestamp: ts, host: "YWRtaW4="})}`, {redirect: "manual"});
  const authz = new URL(start.headers.get("location") || "http://x/");
  check("start redirects to Shopify's authorize page with our state", start.status === 302 && authz.hostname === SHOP && authz.searchParams.get("state"), start.status);
  const bad = await realFetch(`${BASE}/shopifyAuth/start?shop=${SHOP}&timestamp=${ts}&hmac=${"0".repeat(64)}`, {redirect: "manual"});
  check("a forged start is refused", bad.status === 401, bad.status);
  const cb = await realFetch(`${BASE}/shopifyAuth/callback?${sign({code: "code-" + crypto.randomBytes(6).toString("hex"), shop: SHOP, state: authz.searchParams.get("state"), timestamp: ts})}`, {redirect: "manual"});
  const back = new URL(cb.headers.get("location") || "http://x/");
  const code = back.searchParams.get("shopify_claim");
  check("callback stores sealed tokens and sends the seller to Connected tools with a claim code",
      cb.status === 302 && back.pathname === "/settings/tools/" && /^[A-Za-z0-9_-]{32}$/.test(code || ""), {status: cb.status, loc: back.pathname});
  const sec = await doc(`shopifySecrets/${SHOP}`);
  check("tokens at rest are sealed, never plain", sec && /^stk1\./.test(sec.accessTokenEnc) && ![...shop.tokens].some((t) => JSON.stringify(sec).includes(t)));
  check("the app secret was read by name from Secret Manager", secretReads.every((n) => n === "shopify-app-teebox-sync-test") && secretReads.length > 0);
  check("connection waits for a claim", (await doc(`shopifyConnections/${SHOP}`)).status === "pending_claim");

  // ── Claim from the Connected tools card ─────────────────────────────────────
  const consent = {accepted: true, version: CONSENT.version, surface: "web"};
  const st0 = await S.shopifyGetStatus.run(req(owner, {}));
  check("card: pilot account sees the Shopify card with the consent text, no connection yet", st0.available && st0.consent.version === CONSENT.version && st0.connections.length === 0);
  const notAllowed = await mkUser("stranger", CONSENTED);
  check("card: an account not on the test list sees nothing", !(await S.shopifyGetStatus.run(req(notAllowed, {}))).available);
  const e1 = await rejects(S.shopifyClaimConnection.run(req(notAllowed, {code, consent})));
  check("claim refused for an account not on the test list", e1 && e1.httpErrorCode && e1.code === "not-found", e1 && e1.code);
  const e2 = await rejects(S.shopifyClaimConnection.run(req(other, {code, consent})));
  check("claim refused for a listed account that isn't the shop's registered account", e2 && e2.code === "permission-denied", e2 && e2.code);
  const e3 = await rejects(S.shopifyClaimConnection.run(req(owner, {code, consent: {...consent, accepted: false}})));
  check("claim needs consent", e3 && e3.code === "failed-precondition", e3 && e3.code);
  const stale = await rejects(S.shopifyClaimConnection.run({auth: {uid: owner, token: {auth_time: Math.floor(Date.now() / 1000) - 3600}}, data: {code, consent}, rawRequest: {}}));
  check("claim needs a recent sign-in", stale && stale.details && stale.details.reauthRequired === true);
  const claimed = await S.shopifyClaimConnection.run(req(owner, {code, consent}));
  check("the registered account claims the shop", claimed.status === "active" && claimed.shopDomain === SHOP, claimed);
  check("connect email sent to the seller", sent.some((m) => m.template === "ShopifyConnected"));
  const again = await rejects(S.shopifyClaimConnection.run(req(owner, {code, consent})));
  check("a claim code works once", again && again.code === "not-found");
  const grants = await db.collection("apiConsents").where("uid", "==", owner).where("partnerId", "==", "shopify").get();
  check("consent recorded", grants.docs.some((d) => d.data().event === "granted" && d.data().consentVersion === CONSENT.version));
  const st1 = await S.shopifyGetStatus.run(req(owner, {}));
  check("card shows the connected shop, never tokens", st1.connections[0].status === "active" && !/shpat_|shprt_|stk1\./.test(JSON.stringify(st1)));

  // ── Import -> review -> publish ─────────────────────────────────────────────
  const {importId} = await S.shopifyStartImport.run(req(owner, {shop: SHOP}));
  for (let i = 0; i < 5; i++) {
    const after = await snap(`shopifyImports/${importId}`);
    if (after.data().status !== "running") break;
    await S.shopifyImportWorker.run(ev({importId}, none, after));
  }
  check("import finished, nothing listed yet", (await doc(`shopifyImports/${importId}`)).status === "done" &&
      (await db.collection("listings").where("sellerId", "==", owner).get()).empty);
  const list0 = await S.shopifyListItems.run(req(owner, {shop: SHOP}));
  const item = list0.items[0];
  check("review list: one item, Shopify's price/stock/photos, condition not suggested", list0.items.length === 1 && item.price === "249.99" &&
      item.quantity === 3 && item.photos.length === 2 && item.state === "needs_info" && !("condition" in item.suggested), item);
  check("another account can't read the list", !!(await rejects(S.shopifyListItems.run(req(other, {shop: SHOP})))));
  const saved = await S.shopifySaveReview.run(req(owner, {itemId: item.itemId,
    draft: {category: "driver", condition: "Very Good", specs: {model: "Qi10", loft: "10.5°", flex: "S", dexterity: "RH"}, price: "1"}}));
  check("review saved: ready", saved.state === "ready", saved);
  const q = await S.shopifyPublishItems.run(req(owner, {shop: SHOP, itemIds: [item.itemId]}));
  check("publish queued", q.queued.length === 1, q);
  const itemPath = `shopifyItems/${item.itemId}`;
  await S.shopifyPublishWorker.run(ev({itemId: item.itemId}, {exists: true, data: () => ({state: "ready"})}, await snap(itemPath)));
  const live = await doc(itemPath);
  const listingId = live.listingId;
  const l0 = await doc("listings/" + listingId);
  check("published: one listing, source shopify, Shopify's price and stock, photos stored in our bucket", live.state === "live" && l0 &&
      l0.source === "shopify" && l0.ask === 249.99 && l0.quantity === 3 && l0.photos.length === 2 && l0.photos.every((u) => u.includes("firebasestorage")), {live, l0});
  check("link written with the listing", (await doc("shopifyLinks/" + listingId)).itemId === item.itemId);

  // ── Shopify stock and price change -> webhook -> TeeBox listing ─────────────
  const hook = async (topic, body) => {
    const raw = JSON.stringify(body);
    const r = await realFetch(`${BASE}/shopifyWebhook`, {method: "POST", body: raw, headers: {"content-type": "application/json",
      "x-shopify-shop-domain": SHOP, "x-shopify-topic": topic, "x-shopify-webhook-id": crypto.randomUUID(), "x-shopify-event-id": crypto.randomUUID(),
      "x-shopify-triggered-at": new Date().toISOString(), "x-shopify-hmac-sha256": crypto.createHmac("sha256", APP_SECRET).update(raw).digest("base64")}});
    const evs = await db.collection("shopifyEvents").where("shopDomain", "==", SHOP).where("topic", "==", topic).get();
    return {status: r.status, events: evs.docs};
  };
  shop.stock = 5; shop.price = "229.00";
  const off = await hook("inventory_levels/update", {inventory_item_id: 21, location_id: 9, available: 999});
  check("the stock-webhook switch ships ON, for the test store only", shippedWebhooksOn === true && config.SHOPIFY_SYNC_OPEN === false);
  check("with the switch OFF a stock webhook is accepted and ignored", off.status === 200 && off.events.every((d) => d.data().status === "ignored") &&
      (await doc("listings/" + listingId)).ask === 249.99);
  const realOn = config.syncWebhooksOn;
  config.syncWebhooksOn = () => true; // phase 3 on, for this run only
  const on = await hook("products/update", {id: 1, admin_graphql_api_id: "gid://shopify/Product/1"});
  const queued = on.events.find((d) => d.data().status === "queued");
  check("with phase 3 on the webhook queues the event", on.status === 200 && !!queued);
  await S.shopifyEventWorker.run(ev({webhookId: queued.id}, none, await queued.ref.get()));
  const l1 = await doc("listings/" + listingId);
  // 2026-12-17: stock follows Shopify; the price stays as imported unless "keep prices in sync" is on.
  check("TeeBox listing follows Shopify stock from a fresh read (not the body); price stays as imported", l1.ask === 249.99 && l1.quantity === 5, {ask: l1.ask, q: l1.quantity});
  check("event marked done", (await queued.ref.get()).data().status === "done");

  // ── TeeBox sale -> Shopify stock lowered once ───────────────────────────────
  const before = await snap("listings/" + listingId);
  await db.doc("listings/" + listingId).update({quantitySold: 1}); // what a completed checkout does to the listing (no payment code here)
  const after = await snap("listings/" + listingId);
  await S.shopifyOnListingSold.run(ev({listingId}, before, after));
  check("sale lowered Shopify stock by 1 with the sold-count key", shop.stock === 4 && shop.adjust.length === 1 && shop.adjust[0].key === `teebox-${listingId}-sold-1`, shop.adjust);
  await S.shopifyOnListingSold.run(ev({listingId}, before, after)); // a retried trigger
  check("a repeated trigger changes nothing", shop.stock === 4 && shop.adjust.length === 1);
  check("item records the sale as synced", (await doc(itemPath)).teeboxSoldSynced === 1);
  const callsBefore = shop.calls.length;
  const nonShopify = (await db.collection("listings").add({sellerId: owner, source: "api", quantitySold: 0, status: "active"})).id;
  const nb = await snap("listings/" + nonShopify);
  await db.doc("listings/" + nonShopify).update({quantitySold: 1});
  await S.shopifyOnListingSold.run(ev({listingId: nonShopify}, nb, await snap("listings/" + nonShopify)));
  check("a sale of a listing not from Shopify does nothing", shop.calls.length === callsBefore);
  const echo = await hook("inventory_levels/update", {inventory_item_id: 21, location_id: 9});
  const q2 = echo.events.filter((d) => d.data().status === "queued");
  for (const d of q2) await S.shopifyEventWorker.run(ev({webhookId: d.id}, none, await d.ref.get()));
  const l2 = await doc("listings/" + listingId);
  check("our own decrement's webhook doesn't put the unit back", l2.quantity - l2.quantitySold === 4, {q: l2.quantity, sold: l2.quantitySold});

  // ── Price and stock are managed in Shopify (updateListing refuses them) ─────
  const idx = require(path.join(FN, "index.js"));
  const editBase = {listingId, title: l2.title, brand: l2.brand, cat: l2.cat, condition: l2.condition, desc: l2.desc || "", ask: l2.ask,
    quantity: l2.quantity, photos: l2.photos, specCategory: l2.specCategory, specs: l2.specs || {}};
  // 2026-12-17: the price is the seller's to change unless "keep prices in sync" is on.
  await db.doc(`shopifyConnections/${SHOP}`).update({keepPrices: true});
  const pe = await rejects(idx.updateListing.run(req(owner, {...editBase, ask: 199})));
  check("with keep prices in sync on, updateListing refuses a price change on a listing managed in Shopify", pe && pe.code === "failed-precondition" &&
      pe.details && pe.details.error === "managed_in_shopify" && pe.details.fields.join() === "price", pe && {code: pe.code, d: pe.details});
  const qe = await rejects(idx.updateListing.run(req(owner, {...editBase, quantity: l2.quantity + 1})));
  check("updateListing refuses a quantity change on a listing managed in Shopify", qe && qe.details && qe.details.error === "managed_in_shopify");
  const te = await rejects(idx.updateListing.run(req(owner, {...editBase, title: "TaylorMade Qi10 Driver 10.5"})));
  check("an edit with price and quantity unchanged is not refused as managed", !te || !(te.details && te.details.error === "managed_in_shopify"),
      te && {code: te.code, m: te.message});
  check("the refused edits changed nothing", (await doc("listings/" + listingId)).ask === 249.99);
  await db.doc(`shopifyConnections/${SHOP}`).update({keepPrices: false});

  // ── 2026-12-11 checkout stock question: checkout's client -> shopifyStockCheck (HTTP) -> Shopify ──
  const stockBefore = shop.stock; const callsSC = shop.calls.length;
  const stk1 = await storeStock.check(listingId, {quantity: 1});
  check("stock check: in stock on Shopify -> ok, one read, nothing written to Shopify", stk1.state === "ok" && shop.calls.length === callsSC + 1 &&
      shop.calls.at(-1) === "TeeBoxItemState" && shop.stock === stockBefore, stk1);
  shop.stock = 0;
  const stk2 = await storeStock.check(listingId, {quantity: 1});
  check("stock check: sold out on Shopify -> gone (checkout refuses the sale)", stk2.state === "gone" && stk2.why === "shopify_sold_out", stk2);
  shop.stock = stockBefore;
  const stk3 = await storeStock.check("not_a_shopify_listing", {quantity: 1});
  check("stock check: a listing not from Shopify is skipped without a Shopify call", stk3.state === "skip" && shop.calls.length === callsSC + 2, stk3);
  stockToken = "stranger";
  const stk4 = await storeStock.check(listingId, {quantity: 1});
  check("stock check: a caller that is not TeeBox's own service account is refused (and checkout fails open)", stk4.state === "error" && shop.calls.length === callsSC + 2, stk4);
  const anon = await realFetch(`${BASE}/shopifyStockCheck`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({listingId})});
  check("stock check: no token -> 401", anon.status === 401, anon.status);
  stockToken = "good";

  // ── Double sale (2026-12-11): alert, second stock read, automatic refund, unit put back, outcome emails ──
  // An order as checkout would have written it (the checkout code itself is not run here).
  const buyer = await mkUser("buyer");
  await db.doc("orders/pi_e2e_double_sale").set({listingId, sellerId: owner, buyerId: buyer, quantity: 1, amountCents: 22900, status: "paid",
    fulfillmentStatus: "awaiting_seller_shipment", livemode: true, createdAt: admin.firestore.Timestamp.now()});
  const orderBefore = JSON.stringify(await doc("orders/pi_e2e_double_sale"));
  shop.stock = 0; // the last unit sold on Shopify meanwhile
  const b2 = await snap("listings/" + listingId);
  const sold2 = (b2.data().quantitySold || 0) + 1;
  await db.doc("listings/" + listingId).update({quantitySold: sold2});
  await S.shopifyOnListingSold.run(ev({listingId}, b2, await snap("listings/" + listingId)));
  const incId = `${listingId}_${sold2}`;
  const incPath = `shopifyDoubleSales/${incId}`;
  const inc = await snap(incPath);
  check("double sale: one incident record, keyed by listing and sold count", inc.exists && inc.data().status === "detected" &&
      inc.data().shortfallUnits === 1 && inc.data().sellerId === owner && inc.data().open === true, inc.exists && inc.data());
  check("double sale: TeeBox's decrease took Shopify below zero", shop.stock === -1, shop.stock);
  const ownerEmail = (await admin.auth().getUser(owner)).email;
  const n0 = sent.length;
  await S.shopifyDoubleSaleAlert.run({id: crypto.randomUUID(), params: {incidentId: incId}, data: inc});
  const ds = sent.slice(n0).filter((m) => m.template === "ShopifyDoubleSale");
  check("double sale: the ops address and the seller are emailed at once", ds.some((m) => m.to === ownerEmail) &&
      ds.some((m) => /@teeboxmarket\.com$/.test(m.to)) && ds.length >= 2, ds);
  await S.shopifyDoubleSaleAlert.run({id: crypto.randomUUID(), params: {incidentId: incId}, data: await snap(incPath)});
  check("double sale: a repeated trigger sends nothing more", sent.filter((m) => m.template === "ShopifyDoubleSale").length === ds.length);
  const incDone = await doc(incPath);
  check("double sale: record alerted, names the TeeBox order", incDone.status === "alerted" && incDone.opsAlertAtMs > 0 &&
      (incDone.teeboxOrderIds || []).includes("pi_e2e_double_sale"), incDone);
  // 2026-12-05 (11): the Shopify side is the imported product (title, product id, SKU), never a Shopify order id.
  check("double sale: both first emails name the TeeBox order and the Shopify product, and say nothing is refunded yet",
      ds.every((m) => /pi_e2e_double_sale/.test(m.text) && /TaylorMade Qi10 Driver/.test(m.text) && /Product ID 1\b/.test(m.text) &&
        /SKU QI10/.test(m.text) && !/Shopify order/i.test(m.text) && /Nothing has been cancelled or refunded yet/.test(m.text)) &&
      incDone.shopifyProductId === "1" && incDone.shopifyVariantSku === "QI10", ds.map((m) => m.text.slice(0, 900)));

  // The worker and the refund function, run the way Firestore would run them (on each write of the record).
  process.env.STRIPE_SECRET_KEY = "sk_test_e2e_stub"; // read by the fake only
  const worker = async (before) => S.shopifyDoubleSaleWorker.run(ev({incidentId: incId}, before || await snap(incPath), await snap(incPath)));
  const money = async () => { const x = await snap(incPath); return moneyFn.doubleSaleRefund.run(ev({incidentId: incId}, x, x)); };
  await worker(); await money();
  check("double sale: inside the wait nothing is re-read and nothing is refunded", !(await doc(incPath)).confirmState && refundCalls.length === 0 &&
      JSON.stringify(await doc("orders/pi_e2e_double_sale")) === orderBefore && (await db.collection("refunds").get()).empty);
  await db.doc(incPath).update({detectedAtMs: Date.now() - 200000}); // the wait is over
  const reads0 = shop.stateIds.length;
  await worker();
  const c1 = await doc(incPath);
  check("double sale: the second read of Shopify confirms it (still below zero)", c1.confirmState === "confirmed" && c1.confirmShortfall === 1 &&
      c1.confirmAvailable === -1 && shop.stateIds.length === reads0 + 1, c1);
  check("double sale: the Shopify worker itself refunds nothing", refundCalls.length === 0 && JSON.stringify(await doc("orders/pi_e2e_double_sale")) === orderBefore);
  const lBefore = await snap("listings/" + listingId);
  await money();
  const o2 = await doc("orders/pi_e2e_double_sale"); const lAfter = await doc("listings/" + listingId); const r2 = await doc(incPath);
  check("double sale: ONE refund request, for the whole order, with the seller button's own key", refundCalls.length === 1 &&
      refundCalls[0].key === "refund_pi_e2e_double_sale" && refundCalls[0].p.payment_intent === "pi_e2e_double_sale" && refundCalls[0].p.amount === undefined &&
      refundCalls[0].p.refund_application_fee === true && refundCalls[0].p.reverse_transfer === true, refundCalls);
  check("double sale: the order is refunded in full and never offered for relist", o2.status === "refunded" && o2.refunded === true &&
      o2.fulfillmentStatus === "refunded" && o2.refundedAmountCents === 22900 && o2.relistOffer === "na" && o2.refundedBy === "system_double_sale", o2);
  check("double sale: the listing is off sale as sold on Shopify", lAfter.status === "removed" && lAfter.removedReason === "sold_on_shopify" &&
      lAfter.removedVia === "shopify" && lAfter.quantitySold === sold2 - 1, {s: lAfter.status, r: lAfter.removedReason, sold: lAfter.quantitySold});
  const rdoc = await doc("refunds/re_pi_e2e_double_sale");
  check("double sale: the buyer's refund record is written once (it sends the buyer's refund email)", rdoc && rdoc.orderId === "pi_e2e_double_sale" &&
      rdoc.buyerId === buyer && rdoc.amountCents === 22900 && rdoc.fullRefund === true && rdoc.actor === "system" &&
      (await db.collection("refunds").get()).size === 1, rdoc);
  check("double sale: record says refunded, unit still to put back, one of today's 3 used", r2.refundState === "refunded" && r2.cancelledOrderId === "pi_e2e_double_sale" &&
      r2.undoState === "pending" && (await db.collection("shopifyDoubleSaleCaps").get()).docs.map((d) => d.data().count).join() === "1", r2);
  // The listing write above (sold count down) reaches the sold hook, as in prod.
  const adj0 = shop.adjust.length;
  await S.shopifyOnListingSold.run(ev({listingId}, lBefore, await snap("listings/" + listingId)));
  const itemAfter = await doc(itemPath);
  check("double sale: the sync's sold count follows the refund down (no Shopify write from the hook)", itemAfter.teeboxSoldSynced === sold2 - 1 &&
      itemAfter.soldEpoch === 1 && shop.adjust.length === adj0, {synced: itemAfter.teeboxSoldSynced, epoch: itemAfter.soldEpoch});
  const n1 = sent.length;
  await worker();
  check("double sale: the unit TeeBox took off Shopify is put back, once, to zero", shop.stock === 0 && shop.adjust.length === adj0 + 1 &&
      shop.adjust.at(-1).delta === 1 && shop.adjust.at(-1).key === `teebox-undo-${incId}`, {stock: shop.stock, adjust: shop.adjust.slice(-2)});
  const out = sent.slice(n1).filter((m) => m.template === "ShopifyDoubleSale");
  const sellerOut = out.find((m) => m.to === ownerEmail);
  check("double sale: the seller is told the order was cancelled and refunded, not to ship, and that the unit was put back",
      sellerOut && sellerOut.subject === "TeeBox order cancelled: please don't ship it" && /do not ship the TeeBox order/.test(sellerOut.text) &&
      /refunded the buyer in full \( ?\$229\.00 ?\)/.test(sellerOut.text) && /pi_e2e_double_sale/.test(sellerOut.text) &&
      /put back the 1 unit TeeBox had taken off your Shopify stock/.test(sellerOut.text) && !/back on sale\?/i.test(sellerOut.text), sellerOut);
  check("double sale: ops gets the outcome too", out.some((m) => /@teeboxmarket\.com$/.test(m.to) && /^Double sale refunded/.test(m.subject)), out.map((m) => m.subject));
  const r3 = await doc(incPath);
  check("double sale: incident closed", r3.open === false && r3.undoState === "done" && r3.outcomeStage === "refunded" && r3.outcomeDoneAtMs > 0, r3);
  // Everything again: nothing more happens anywhere.
  const n2 = sent.length; const adj1 = shop.adjust.length;
  await worker(); await money(); await worker(); await S.shopifyReconcile.run({}); await money();
  check("double sale: repeats refund nothing more, write nothing more to Shopify, email nothing more", refundCalls.length === 1 && shop.adjust.length === adj1 &&
      shop.stock === 0 && sent.slice(n2).filter((m) => m.template === "ShopifyDoubleSale").length === 0 && (await db.collection("refunds").get()).size === 1);
  // The seller's own refund button afterwards answers "already refunded" (same order, same key): never a second payout.
  const btn = await require(path.join(FN, "index.js")).refundOrder.run({data: {orderId: "pi_e2e_double_sale"}, auth: {uid: owner, token: {}}, rawRequest: {}});
  check("double sale: the seller's Refund button afterwards finds it already refunded and pays nothing", btn.alreadyRefunded === true &&
      btn.relistOffer === "na" && refundCalls.length === 1, btn);
  const relistAns = await require(path.join(FN, "index.js")).refundOrder.run({data: {orderId: "pi_e2e_double_sale", relist: true}, auth: {uid: owner, token: {}}, rawRequest: {}});
  check("double sale: 'put it back on sale' is not available for this order", relistAns.result === "unchanged" &&
      (await doc("listings/" + listingId)).status === "removed", relistAns);

  // A second incident over the $500 limit: alert, no refund.
  await db.doc("orders/pi_e2e_big").set({listingId, sellerId: owner, buyerId: buyer, quantity: 1, amountCents: 50001, status: "paid",
    fulfillmentStatus: "awaiting_seller_shipment", livemode: true, createdAt: admin.firestore.Timestamp.now()});
  const bigId = `${listingId}_big`;
  await db.doc(`shopifyDoubleSales/${bigId}`).set({...r3, open: true, confirmState: "confirmed", confirmShortfall: 1, refundState: null, cancelledOrderId: null,
    capDay: null, undoState: null, outcomeDoneAtMs: null, outcomeSellerEmailAtMs: null, outcomeOpsEmailAtMs: null, outcomeStage: null});
  const bigSnap = await snap(`shopifyDoubleSales/${bigId}`);
  await moneyFn.doubleSaleRefund.run(ev({incidentId: bigId}, bigSnap, bigSnap));
  const bigRec = await doc(`shopifyDoubleSales/${bigId}`);
  const n3 = sent.length;
  await S.shopifyDoubleSaleWorker.run(ev({incidentId: bigId}, bigSnap, await snap(`shopifyDoubleSales/${bigId}`)));
  const bigOut = sent.slice(n3).filter((m) => m.template === "ShopifyDoubleSale");
  check("double sale over $500: not refunded, order untouched, marked for a manual decision", bigRec.refundState === "manual_required" &&
      bigRec.manualReason === "over_order_cap" && refundCalls.length === 1 && (await doc("orders/pi_e2e_big")).status === "paid", bigRec);
  check("double sale over $500: ops and the seller are told a person will decide", bigOut.some((m) => /NEEDS YOU/.test(m.subject) && /over the \$500 automatic limit/.test(m.text)) &&
      bigOut.some((m) => m.to === ownerEmail && /ship the TeeBox order yet/.test(m.text) && /Nothing has been cancelled or refunded/.test(m.text)), bigOut.map((m) => [m.to, m.subject]));

  // Put the test listing back on sale for the sections below (test set-up only; TeeBox itself never relists it).
  await db.doc("orders/pi_e2e_big").delete();
  shop.stock = 3;
  await real.update(db, listingId, {status: "active", removedReason: admin.firestore.FieldValue.delete(),
    removedVia: admin.firestore.FieldValue.delete(), removedAt: admin.firestore.FieldValue.delete()});
  await db.doc(itemPath).update({state: "live"});

  // ── Disconnect "end" -> listing off sale ────────────────────────────────────
  await db.doc(`shopifyConnections/${SHOP}`).update({counts: {live: 1}});
  const dc = await S.shopifyDisconnect.run(req(owner, {shopDomain: SHOP, listings: "end"}));
  check("disconnect deletes the tokens", dc.status === "disconnected" && !(await doc(`shopifySecrets/${SHOP}`)));
  check("disconnect email sent", sent.some((m) => m.template === "ShopifyDisconnected"));
  await S.shopifyReconcile.run({});
  const l3 = await doc("listings/" + listingId);
  check("the Shopify listing comes off TeeBox", l3.status === "removed" && l3.removedVia === "shopify", {s: l3.status, via: l3.removedVia});
  config.syncWebhooksOn = realOn;

  // ── Account deletion disconnects Shopify (deleteUserAccount + revoke worker) ─
  // The shop is connected again, to the second test account, with a live token.
  const {makeKeyring} = require(path.join(FN, "lib/shopify/tokenCrypto"));
  const {sealedTokenFields} = require(path.join(FN, "lib/shopify/tokenRefresh"));
  const at2 = "shpat_" + crypto.randomBytes(12).toString("hex"); shop.tokens.add(at2);
  await db.doc(`shopifySecrets/${SHOP}`).set(sealedTokenFields(makeKeyring([process.env.SHOPIFY_TOKEN_KEY]), SHOP, {accessToken: at2,
    accessTokenExpiresAtMs: Date.now() + 3600e3, refreshToken: "shprt_" + crypto.randomBytes(8).toString("hex"), refreshTokenExpiresAtMs: Date.now() + 864e5}));
  await db.doc(`shopifyConnections/${SHOP}`).set({shopDomain: SHOP, uid: other, status: "active", locationGid: LOC, currency: "USD", shopName: "Fairway Finds"});
  await db.doc("shopifyItems/e2e-del-item").set({shopDomain: SHOP, uid: other, state: "live", listingId: "e2e-del-listing"});
  await db.doc("shopifyLinks/e2e-del-listing").set({shopDomain: SHOP, itemId: "e2e-del-item", uid: other});
  shop.subs = [{id: "w-del-1", topic: "PRODUCTS_UPDATE", uri: config.WEBHOOK_URL}, {id: "w-del-2", topic: "INVENTORY_LEVELS_UPDATE", uri: config.WEBHOOK_URL}];
  const del = await idx.deleteUserAccount.run(req(other, {}));
  check("account deletion still completes", del && del.deleted === true, del);
  const cDel = await doc(`shopifyConnections/${SHOP}`);
  check("account deletion stops Shopify sync at once (connection disconnected, revoke queued)", cDel && cDel.status === "disconnected" &&
      (await doc(`shopifyRevocations/${SHOP}`)).status === "queued", cDel);
  await S.shopifyRevokeWorker.run({id: crypto.randomUUID(), params: {shop: SHOP}, data: await snap(`shopifyRevocations/${SHOP}`)});
  check("Shopify side: our webhooks deleted and the app uninstalled (token revoked)", shop.subs.length === 0 && shop.uninstalled === true, shop.subs);
  const left = [];
  for (const p of [`shopifySecrets/${SHOP}`, `shopifyConnections/${SHOP}`, "shopifyItems/e2e-del-item", "shopifyLinks/e2e-del-listing"]) if (await doc(p)) left.push(p);
  check("every stored token and connection document is deleted", left.length === 0, left);
  const job = await doc(`shopifyRevocations/${SHOP}`);
  check("the revoke job keeps an audit row without the account id", job.status === "done" && job.uid === null && job.uninstalled === true, job);

  // ── 2026-12-05 (13): reconcile pages through a 120-item shop; a deleted webhook is re-created ──
  const big = await mkUser("big", CONSENTED);
  await registry.setTestAccess(db, {shop: SHOP, uid: big, allow: true, now: Date.now()});
  const at3 = "shpat_" + crypto.randomBytes(12).toString("hex"); shop.tokens.add(at3);
  await db.doc(`shopifySecrets/${SHOP}`).set(sealedTokenFields(makeKeyring([process.env.SHOPIFY_TOKEN_KEY]), SHOP, {accessToken: at3,
    accessTokenExpiresAtMs: Date.now() + 3600e3, refreshToken: "shprt_" + crypto.randomBytes(8).toString("hex"), refreshTokenExpiresAtMs: Date.now() + 864e5}));
  await db.doc(`shopifyConnections/${SHOP}`).set({shopDomain: SHOP, uid: big, status: "active", locationGid: LOC, currency: "USD", shopName: "Fairway Finds"});
  shop.stock = 3; shop.price = "249.99"; shop.status = "ACTIVE"; shop.uninstalled = false;
  const BIG = 120;
  for (let i0 = 0; i0 < BIG; i0 += 40) {
    const bw = db.batch();
    for (let i = i0; i < Math.min(BIG, i0 + 40); i++) {
      const n = String(1000 + i);
      bw.set(db.doc(`shopifyItems/e2e-big-${n}`), {shopDomain: SHOP, uid: big, state: "live", listingId: `e2e-big-l${n}`,
        productGid: `gid://shopify/Product/${n}`, inventoryItemGid: `gid://shopify/InventoryItem/${n}`, teeboxSoldSynced: 0});
      bw.set(db.doc(`listings/e2e-big-l${n}`), {sellerId: big, source: "shopify", status: "active", quantity: 3, quantitySold: 0, ask: 249.99});
    }
    await bw.commit();
  }
  shop.subs = ["PRODUCTS_CREATE", "PRODUCTS_UPDATE", "PRODUCTS_DELETE", "SHOP_UPDATE"].map((t, i) => ({id: "w-big-" + i, topic: t, uri: config.WEBHOOK_URL}));
  config.syncWebhooksOn = () => true; // phase 3 on, for this section only
  shop.stateIds = [];
  const subCalls = () => shop.calls.filter((c) => c === "TeeBoxSubscribe").length;
  const sc0 = subCalls();
  await S.shopifyReconcile.run({});
  check("reconcile re-checks all 120 items of the shop (not just the first 50), each once",
      shop.stateIds.length === BIG && new Set(shop.stateIds).size === BIG, {reads: shop.stateIds.length, distinct: new Set(shop.stateIds).size});
  const cBig = await doc(`shopifyConnections/${SHOP}`);
  check("the pass finished: no cursor left, pass time recorded", cBig.reconcileCursor === null && cBig.reconcilePassAtMs > 0, cBig);
  check("the deleted INVENTORY_LEVELS_UPDATE webhook was detected and re-created", subCalls() === sc0 + 1 &&
      shop.subs.filter((x) => x.uri === config.WEBHOOK_URL).map((x) => x.topic).sort().join() === "INVENTORY_LEVELS_UPDATE,PRODUCTS_CREATE,PRODUCTS_DELETE,PRODUCTS_UPDATE,SHOP_UPDATE" &&
      (cBig.webhooksRecreated || []).join() === "INVENTORY_LEVELS_UPDATE" && (cBig.webhooksMissing || []).length === 0, {subs: shop.subs, c: cBig.webhooksRecreated});
  const bigListings = await db.collection("listings").where("sellerId", "==", big).get();
  check("a clean re-check changes no listing", bigListings.size === BIG && bigListings.docs.every((d) => d.data().ask === 249.99 && d.data().status === "active"));
  shop.stateIds = [];
  await S.shopifyReconcile.run({});
  check("next run: every item again, nothing re-created (all four present)", shop.stateIds.length === BIG && subCalls() === sc0 + 1);
  config.syncWebhooksOn = realOn;
  shop.subs = shop.subs.filter((x) => x.topic !== "SHOP_UPDATE");
  const sc1 = subCalls();
  await S.shopifyReconcile.run({});
  check("with the phase 3 switch off, reconcile subscribes to nothing", subCalls() === sc1);

  check("no request left this machine", blocked.length === 0, blocked);
  const orders = await db.collection("orders").get();
  // 2026-12-11: the ONLY order or payment write in the whole run is the double-sale refund above:
  // one order, changed only in its refund fields, one refund record, one request to the (fake) processor.
  const REFUND_FIELDS = ["refundId", "refundedAt", "refundedAmountCents", "refunded", "status", "fulfillmentStatus", "relistOffer", "refundedBy", "doubleSaleIncidentId"];
  const rest = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).filter(([k]) => !REFUND_FIELDS.includes(k))));
  check("the only order or payment write was the one double-sale refund (one order, refund fields only, one processor call)", orders.size === 1 &&
      orders.docs[0].id === "pi_e2e_double_sale" && rest(orders.docs[0].data()) === rest(JSON.parse(orderBefore)) &&
      Object.keys(orders.docs[0].data()).every((k) => k in JSON.parse(orderBefore) || REFUND_FIELDS.includes(k)) &&
      refundCalls.length === 1 && (await db.collection("refunds").get()).size === 1);
  server.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error("E2E CRASH", e); process.exit(1); });

"use strict";
// 2026-12-09: createPaymentIntent eBay re-check for Bay Golf imports, end to end against the Firestore + Auth
// emulators. Real index.js handler; Stripe, Resend and the ops alert are stubs; eBay is a scripted fake.
// Run: run-ebay-checkout-e2e.sh (needs Java).
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) { console.error("emulator only"); process.exit(2); }
Object.assign(process.env, {GCLOUD_PROJECT: "demo-teebox-guest", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_WEBHOOK_SECRET: "whsec_stub",
  RESEND_API_KEY: "re_stub", UNSUBSCRIBE_SECRET: "u", OPS_ALERT_WEBHOOK: "", POSTHOG_API_KEY: "", META_CAPI_TOKEN: "", SHIPPO_API_KEY: "",
  EBAY_APP_ID: "app_stub", EBAY_CERT_ID: "cert_stub_1234"});
const path = require("node:path"); const fs = require("node:fs"); const Module = require("node:module"); const assert = require("node:assert/strict");
const FN = path.join(__dirname, "../..");
const PIS = []; const ALERTS = [];
const fakeStripe = () => ({
  paymentIntents: {
    create: async (p) => { const id = "pi_stub_" + (PIS.length + 1); const pi = {id, client_secret: id + "_secret", status: "requires_payment_method", ...p}; PIS.push(pi); return pi; },
    update: async (id, p) => ({id, ...p}), retrieve: async (id) => ({id}), cancel: async (id) => ({id, status: "canceled"}),
  },
  customers: {create: async () => ({id: "cus_stub"}), list: async () => ({data: []})},
});
const stub = (file, exp) => { const p = fs.realpathSync(file); const m = new Module(p); m.exports = exp; m.loaded = true; m.filename = p; require.cache[p] = m; };
stub(require.resolve("stripe", {paths: [FN]}), fakeStripe);
const oa = require(path.join(FN, "opsAlert.js"));
stub(path.join(FN, "opsAlert.js"), {...oa, opsAlert: async (lvl, msg, info) => { ALERTS.push({lvl, msg, info}); }});
// eBay fake: mode per item number; every other outbound host is blocked.
const EBAY = {mode: {}, calls: []};
const realFetch = global.fetch;
global.fetch = async (u, o = {}) => {
  const url = new URL(typeof u === "string" ? u : u.url);
  if (["127.0.0.1", "localhost"].includes(url.hostname)) return realFetch(u, o);
  if (url.hostname === "api.ebay.com" && url.pathname.endsWith("/oauth2/token")) return new Response(JSON.stringify({access_token: "tok", expires_in: 7200}), {status: 200});
  if (url.hostname === "api.ebay.com" && url.pathname.endsWith("/get_item_by_legacy_id")) {
    const id = url.searchParams.get("legacy_item_id"); EBAY.calls.push(id);
    const m = EBAY.mode[id] || "IN_STOCK";
    if (m === "SLOW") await new Promise((r, j) => { const t = setTimeout(r, 5000); o.signal && o.signal.addEventListener("abort", () => { clearTimeout(t); j(Object.assign(new Error("aborted"), {name: "AbortError"})); }); });
    if (m === 404 || m === 500) return new Response("{}", {status: m});
    return new Response(JSON.stringify({price: {value: "22.85"}, estimatedAvailabilities: [{estimatedAvailabilityStatus: m === "SLOW" ? "IN_STOCK" : m, estimatedRemainingQuantity: m === "IN_STOCK" || m === "SLOW" ? 1 : 0}]}), {status: 200});
  }
  throw new Error("e2e: blocked " + url.hostname);
};
// 2026-12-11: the seller-store stock question (Shopify-synced listings). The answer is scripted per listing;
// the real call (lib/storeStockCheck -> shopifyStockCheck -> Shopify) is covered by shopify.e2e.cjs.
const STORE = {mode: {}, calls: []};
stub(path.join(FN, "lib/storeStockCheck.js"), {check: async (id, o) => {
  STORE.calls.push({id, o});
  const m = STORE.mode[id] || "ok";
  return m === "gone" ? {state: "gone", why: "shopify_sold_out"} : m === "error" ? {state: "error", why: "timeout"} : {state: "ok", available: 1};
}});
const fns = require(path.join(FN, "index.js"));
const admin = require("firebase-admin"); const db = admin.firestore();
const {EBAY_SELLERS} = require(path.join(FN, "lib/ebaySource.js")); const BG = EBAY_SELLERS[0].uid; const GIM = EBAY_SELLERS[1].uid;
let n = 0; const ok = (m) => { n++; console.log("ok", n, m); };
const real = require("./realListing.cjs");
const get = async (p) => { if (p.startsWith("listings/")) return real.read(db, p.slice(9)); const s = await db.doc(p).get(); return s.exists ? s.data() : null; };
async function idToken(uid) {
  const t = await admin.auth().createCustomToken(uid);
  const r = await realFetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake`,
      {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({token: t, returnSecureToken: true})});
  return (await r.json()).idToken;
}
function cpi(body, tok) {
  return new Promise((done) => {
    const t0 = Date.now();
    const res = {statusCode: 200, headers: {}, on() { return this; }, once() { return this; }, setHeader() {}, getHeader() {}, removeHeader() {}, set() { return this; },
      status(c) { this.statusCode = c; return this; }, json(b) { done({s: this.statusCode, b, ms: Date.now() - t0}); }, send(b) { done({s: this.statusCode, b, ms: Date.now() - t0}); }, end() { done({s: this.statusCode, ms: Date.now() - t0}); }};
    fns.createPaymentIntent({method: "POST", headers: {authorization: "Bearer " + tok, origin: "https://teeboxmarket.com", "x-forwarded-for": "203.0.113.9"},
      body, rawBody: Buffer.from(JSON.stringify(body)), url: "/", path: "/", get(h) { return this.headers[String(h).toLowerCase()]; }, ip: "203.0.113.9", socket: {}}, res);
  });
}
const L = (sellerId, o) => ({title: "QA wedge", brand: "PowerBilt", cat: "accessories", ask: 22.85, sellerId, status: "active", quantity: 1, quantitySold: 0, quantityReserved: 0,
  photos: ["https://firebasestorage.googleapis.com/v0/b/x/o/a.jpg?alt=media"], condition: "Good", createdAt: admin.firestore.Timestamp.now(), ...o});

(async () => {
  const FROM = {name: "Shop", street1: "1 Main St", city: "Austin", state: "TX", zip: "78701", country: "US"};
  for (const [uid, email] of [[BG, "bg@example.test"], [GIM, "gim@example.test"], ["otherSeller", "other@example.test"], ["buyer1", "buyer@example.test"]]) {
    await admin.auth().createUser({uid, email, emailVerified: true, password: "x-not-used-123456"});
  }
  await db.doc("users/" + BG).set({stripeAccountId: "acct_bg", stripeChargesEnabled: true, shippingFrom: FROM});
  await db.doc("users/" + GIM).set({stripeAccountId: "acct_g", stripeChargesEnabled: true, shippingFrom: FROM});
  await db.doc("users/otherSeller").set({stripeAccountId: "acct_o", stripeChargesEnabled: true, shippingFrom: FROM});
  await db.doc("users/buyer1").set({buyerAge18At: admin.firestore.Timestamp.now()});
  const tok = await idToken("buyer1");
  const buy = (lid) => cpi({listingId: lid, quantity: 1, age18: true}, tok);

  // other sellers: untouched, even with an eBay number on the doc
  await db.doc("listings/o1").set(L("otherSeller", {ebaySourceItemId: "318900000001"}));
  let r = await buy("o1");
  assert.equal(r.s, 200, JSON.stringify(r.b)); assert.equal(EBAY.calls.length, 0); assert.equal(PIS.length, 1);
  assert.equal(ALERTS.filter((a) => /eBay/.test(a.msg)).length, 0); ok("other seller: sale proceeds, 0 eBay calls, no eBay alert");
  // Matt's own (non-imported) listing: no eBay number -> no check
  await db.doc("listings/b0").set(L(BG, {}));
  r = await buy("b0"); assert.equal(r.s, 200, JSON.stringify(r.b)); assert.equal(EBAY.calls.length, 0); ok("Bay Golf listing without an eBay number: 0 eBay calls");
  // import still for sale
  await db.doc("listings/b1").set(L(BG, {ebaySourceItemId: "318901649935"}));
  r = await buy("b1"); assert.equal(r.s, 200, JSON.stringify(r.b)); assert.deepEqual(EBAY.calls, ["318901649935"]); assert.equal(PIS.length, 3);
  let l = await get("listings/b1"); assert.equal(l.status, "pending"); assert.equal(l.pendingBuyer, undefined); assert.equal(Object.keys((await get("checkoutHolds/b1")).holds).join(), "buyer1"); ok("import in stock on eBay: 1 check, sale proceeds normally (reserved)");
  // sold on eBay (404) and out of stock: refused, removed, no PaymentIntent
  for (const [lid, item, mode] of [["b2", "318901649936", 404], ["b3", "318901649937", "OUT_OF_STOCK"]]) {
    EBAY.mode[item] = mode; await db.doc("listings/" + lid).set(L(BG, {ebaySourceItemId: item}));
    const before = PIS.length; r = await buy(lid);
    assert.equal(r.s, 409); assert.deepEqual(r.b, {error: "Sorry, this item just sold.", code: "sold_elsewhere"}); assert.equal(PIS.length, before, "no PaymentIntent");
    l = await get("listings/" + lid);
    assert.deepEqual([l.status, l.removedReason, l.quantityReserved, l.pendingBuyer, l.pendingUntil, l.ebayGone.via], ["removed", "seller_sold_elsewhere", 0, undefined, undefined, "checkout"]);
    assert.ok(l.removedAt);
  }
  ok("gone on eBay (404, out of stock): 409 'this item just sold', listing removed, hold cleared, no PaymentIntent");
  // eBay slow: fail open within the 2 s budget, alert
  EBAY.mode["318901649938"] = "SLOW"; await db.doc("listings/b4").set(L(BG, {ebaySourceItemId: "318901649938"}));
  ALERTS.length = 0; r = await buy("b4");
  assert.equal(r.s, 200, JSON.stringify(r.b)); assert.ok(r.ms < 4500, "took " + r.ms + " ms"); assert.equal(PIS.length, 4);
  const eb = () => ALERTS.filter((a) => /eBay/.test(a.msg)); // (the legacy-client shipping warning is unrelated)
  assert.equal(eb().length, 1); assert.match(eb()[0].msg, /sale allowed/); assert.match(eb()[0].info.why, /timeout/); ok(`eBay slow: sale allowed after ${r.ms} ms, alerted`);
  // eBay 500: fail open, alert
  EBAY.mode["318901649939"] = 500; await db.doc("listings/b5").set(L(BG, {ebaySourceItemId: "318901649939"}));
  ALERTS.length = 0; r = await buy("b5"); assert.equal(r.s, 200, JSON.stringify(r.b)); assert.equal(eb().length, 1); assert.match(eb()[0].info.why, /HTTP 500/); ok("eBay 500: sale allowed, alerted");
  // 2026-12-14: the second imported shop gets the same check
  const g0 = EBAY.calls.length; let pg = PIS.length;
  await db.doc("listings/g0").set(L(GIM, {})); r = await buy("g0"); assert.equal(r.s, 200, JSON.stringify(r.b)); assert.equal(EBAY.calls.length, g0, "his own listing: no check");
  await db.doc("listings/g1").set(L(GIM, {ebaySourceItemId: "880165359104"})); r = await buy("g1"); assert.equal(r.s, 200, JSON.stringify(r.b)); assert.deepEqual(EBAY.calls.slice(g0), ["880165359104"]);
  EBAY.mode["880165359105"] = 404; await db.doc("listings/g2").set(L(GIM, {ebaySourceItemId: "880165359105"})); pg = PIS.length; r = await buy("g2");
  assert.equal(r.s, 409); assert.equal(r.b.code, "sold_elsewhere"); assert.equal(PIS.length, pg, "no PaymentIntent"); assert.equal((await get("listings/g2")).removedReason, "seller_sold_elsewhere");
  EBAY.mode["880165359106"] = 500; await db.doc("listings/g3").set(L(GIM, {ebaySourceItemId: "880165359106"})); ALERTS.length = 0; r = await buy("g3");
  assert.equal(r.s, 200, JSON.stringify(r.b)); assert.match(eb()[0].msg, /^It's a Gimmie 609: eBay check failed/);
  ok("Gimmie 609: own listing unchecked, import checked, gone on eBay refused + removed, eBay error allowed + alerted by name");
  // already sold on TeeBox: the normal refusal, no eBay call
  const c = EBAY.calls.length; await db.doc("listings/b6").set(L(BG, {ebaySourceItemId: "318901649940", status: "sold", quantitySold: 1}));
  r = await buy("b6"); assert.equal(r.s, 409); assert.match(r.b.error, /not available/); assert.equal(EBAY.calls.length, c); ok("sold on TeeBox: normal refusal, no eBay call");

  // ── 2026-12-11: listings published by Shopify sync ask the seller's store before any PaymentIntent ──
  const before0 = STORE.calls.length;
  assert.equal(before0, 0, "no store question for any listing above (none came from Shopify sync)");
  ok("listings not from Shopify sync: 0 store stock questions");
  await db.doc("listings/s1").set(L("otherSeller", {source: "shopify"}));
  let pis = PIS.length; r = await buy("s1");
  assert.equal(r.s, 200, JSON.stringify(r.b)); assert.deepEqual(STORE.calls, [{id: "s1", o: {quantity: 1, timeoutMs: 2500}}]); assert.equal(PIS.length, pis + 1);
  ok("Shopify listing in stock: 1 question, sale proceeds");
  STORE.mode.s2 = "gone"; await db.doc("listings/s2").set(L("otherSeller", {source: "shopify"}));
  pis = PIS.length; r = await buy("s2");
  assert.equal(r.s, 409); assert.deepEqual(r.b, {error: "Sorry, this item just sold.", code: "sold_elsewhere"}); assert.equal(PIS.length, pis, "no PaymentIntent");
  l = await get("listings/s2");
  assert.deepEqual([l.status, l.quantityReserved || 0, l.pendingBuyer, l.pendingPaymentIntentId], ["active", 0, undefined, undefined]);
  ok("Shopify listing sold out in the seller's store: 409 'this item just sold', hold released, no PaymentIntent");
  STORE.mode.s3 = "error"; await db.doc("listings/s3").set(L("otherSeller", {source: "shopify"}));
  pis = PIS.length; r = await buy("s3");
  assert.equal(r.s, 200, JSON.stringify(r.b)); assert.equal(PIS.length, pis + 1);
  ok("store question fails or times out: sale allowed (fail open)");
  console.log(`\nALL ${n} PASSED`);
  process.exit(0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });

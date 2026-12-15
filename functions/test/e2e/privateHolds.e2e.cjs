"use strict";
// 2026-12-15: a whole purchase, with the buyer, order and payment ids never on
// the public listing. Real createPaymentIntent + stripeWebhook + sweep against
// the Firestore and Auth emulators with the real rules; Stripe is a stub.
// Run: run-private-holds-e2e.sh (needs Java).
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
  charges: {retrieve: async (id) => ({id, transfer: "tr_1", payment_method_details: {card: {fingerprint: "fp"}}})},
  webhooks: {constructEvent: (raw) => JSON.parse(raw.toString("utf8"))},
  customers: {create: async () => ({id: "cus_stub"}), list: async () => ({data: []})},
});
const stub = (file, exp) => { const p = fs.realpathSync(file); const m = new Module(p); m.exports = exp; m.loaded = true; m.filename = p; require.cache[p] = m; };
stub(require.resolve("stripe", {paths: [FN]}), fakeStripe);
const oa = require(path.join(FN, "opsAlert.js"));
stub(path.join(FN, "opsAlert.js"), {...oa, opsAlert: async (lvl, msg, info) => { ALERTS.push({lvl, msg, info}); }});
const realFetch = global.fetch;
global.fetch = async (u, o = {}) => {
  const url = new URL(typeof u === "string" ? u : u.url);
  if (["127.0.0.1", "localhost"].includes(url.hostname)) return realFetch(u, o);
  throw new Error("e2e: blocked " + url.hostname);
};
const fns = require(path.join(FN, "index.js"));
const admin = require("firebase-admin"); const db = admin.firestore(); const TS = admin.firestore.Timestamp;
let n = 0; const ok = (m) => { n++; console.log("ok", n, m); };
const get = async (p) => { const s = await db.doc(p).get(); return s.exists ? s.data() : null; };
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

const SECRET = ["buyer1", "buyer2", "pi_stub_", "pi_old"];
const REST = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/demo-teebox-guest/databases/(default)/documents/`;
const pub = async (p, tok) => { const r = await realFetch(REST + p, tok ? {headers: {authorization: "Bearer " + tok}} : {}); return {s: r.status, t: await r.text()}; };
async function clean(lid, when) { // what any stranger can read about this listing
  const r = await pub("listings/" + lid); assert.equal(r.s, 200, when);
  for (const x of SECRET) assert.ok(!r.t.includes(x), when + ": the public listing shows " + x);
}
let ev = 0;
function hook(type, pi) {
  const body = Buffer.from(JSON.stringify({id: "evt_h" + (++ev), type, created: Math.floor(Date.now() / 1000), data: {object: pi}}));
  return new Promise((done) => {
    const res = {statusCode: 200, headers: {}, on() { return this; }, once() { return this; }, setHeader() {}, getHeader() {}, removeHeader() {}, set() { return this; },
      status(c) { this.statusCode = c; return this; }, json(b) { done({s: this.statusCode, b}); }, send(b) { done({s: this.statusCode, b}); }, end() { done({s: this.statusCode}); }};
    fns.stripeWebhook({method: "POST", headers: {"stripe-signature": "x"}, rawBody: body, body, url: "/", path: "/", get() {}, on() {}}, res);
  });
}
const paid = (pi) => ({...pi, currency: "usd", livemode: false, latest_charge: "ch_1"});

(async () => {
  const FROM = {name: "Shop", street1: "1 Main St", city: "Austin", state: "TX", zip: "78701", country: "US"};
  for (const uid of ["seller1", "buyer1", "buyer2"]) await admin.auth().createUser({uid, email: uid + "@example.test", emailVerified: true});
  await db.doc("users/seller1").set({stripeAccountId: "acct_1", stripeChargesEnabled: true, shippingFrom: FROM});
  for (const u of ["buyer1", "buyer2"]) await db.doc("users/" + u).set({buyerAge18At: TS.now()});
  const t1 = await idToken("buyer1"); const t2 = await idToken("buyer2"); const ts = await idToken("seller1");
  const buy = (lid, tok, quantity = 1) => cpi({listingId: lid, quantity, age18: true}, tok);
  const list = (lid, o) => db.doc("listings/" + lid).set(L("seller1", o));

  await list("p1");
  let r = await buy("p1", t1); assert.equal(r.s, 200, JSON.stringify(r.b));
  let l = await get("listings/p1"); let h = await get("checkoutHolds/p1"); const pi1 = PIS[0];
  assert.deepEqual([l.status, l.quantityReserved, !!l.pendingUntil, h.buyerId, h.paymentIntentId], ["pending", 1, true, "buyer1", pi1.id]);
  await clean("p1", "held"); ok("checkout holds the item; buyer and payment id are only in the private hold");
  for (const [who, tok] of [["signed out", null], ["another member", t2], ["the seller", ts], ["the buyer", t1]]) {
    assert.equal((await pub("checkoutHolds/p1", tok)).s, 403, who);
  }
  ok("the private hold is refused to everyone: signed out, other members, seller, buyer");
  assert.equal((await buy("p1", t2)).s, 409); assert.equal((await get("checkoutHolds/p1")).buyerId, "buyer1"); ok("a second buyer is refused and the hold stays put");
  const again = await buy("p1", t1);
  l = await get("listings/p1"); h = await get("checkoutHolds/p1");
  console.log("   same buyer tries again:", again.s, JSON.stringify(again.b).slice(0, 90), "reserved", l.quantityReserved);
  const live = PIS.find((p) => p.id === h.paymentIntentId);
  r = await hook("payment_intent.succeeded", paid(live)); assert.equal(r.s, 200);
  l = await get("listings/p1"); const o = await get("orders/" + live.id);
  assert.deepEqual([l.status, l.quantitySold, l.quantityReserved, l.soldTo, l.orderId, !!l.soldAt, await get("checkoutHolds/p1")], ["sold", 1, 0, undefined, undefined, true, null]);
  assert.deepEqual([o.buyerId, o.sellerId, o.listingId, o.status, o.itemCents, o.amountCents], ["buyer1", "seller1", "p1", "paid", 2285, live.amount]);
  assert.equal(o.platformFeeCents + o.sellerPayoutCents, 2285);
  await clean("p1", "sold"); ok("paid: sold, hold gone, the order has the buyer and the money split, the listing has neither id");
  assert.equal((await pub("orders/" + live.id, t2)).s, 403); assert.equal((await pub("orders/" + live.id, t1)).s, 200); ok("the order opens for its buyer, not for another member");
  await hook("payment_intent.succeeded", paid(live)); assert.equal((await get("listings/p1")).quantitySold, 1); ok("the same payment event twice counts once");

  await list("p2"); await buy("p2", t1); const pi2 = PIS[PIS.length - 1];
  await hook("payment_intent.payment_failed", pi2); await hook("payment_intent.canceled", pi2);
  l = await get("listings/p2"); assert.deepEqual([l.status, l.quantityReserved, await get("checkoutHolds/p2")], ["active", 0, null]);
  assert.equal((await buy("p2", t2)).s, 200); await clean("p2", "re-held"); ok("payment failed: back on sale, hold gone, the next buyer can buy");

  await list("p3"); await buy("p3", t1); await db.doc("listings/p3").update({pendingUntil: TS.fromMillis(Date.now() - 1000)});
  await fns.releaseExpiredReservations.run({}); l = await get("listings/p3");
  assert.deepEqual([l.status, await get("checkoutHolds/p3")], ["active", null]); ok("abandoned checkout: the sweep puts it back on sale and clears the hold");

  await list("p4", {quantity: 3}); await buy("p4", t1); const pi4 = PIS[PIS.length - 1];
  l = await get("listings/p4"); assert.deepEqual([l.status, l.quantityReserved], ["active", 1]); await clean("p4", "multi-unit held");
  await hook("payment_intent.succeeded", paid(pi4)); l = await get("listings/p4");
  assert.deepEqual([l.status, l.quantitySold, l.quantityReserved, await get("checkoutHolds/p4")], ["active", 1, 0, null]); ok("several units: one sold, the rest stay on sale");

  // a checkout that was already open when this shipped (ids still on the listing)
  const old = {pendingBuyer: "buyer1", pendingPaymentIntentId: "pi_old", pendingUntil: TS.fromMillis(Date.now() + 9e5), quantityReserved: 1, status: "pending"};
  await list("p5", old); await hook("payment_intent.canceled", {...pi2, id: "pi_old", metadata: {...pi2.metadata, listingId: "p5"}});
  assert.equal((await get("listings/p5")).status, "active"); await clean("p5", "old hold released");
  await list("p6", old); assert.equal((await buy("p6", t2)).s, 409); await hook("payment_intent.succeeded", {...paid(pi2), id: "pi_old", metadata: {...pi2.metadata, listingId: "p6"}});
  assert.equal((await get("listings/p6")).status, "sold"); await clean("p6", "old hold paid"); ok("checkouts opened before the change still pay, fail and block others correctly");

  await db.doc("users/seller1").update({stripeChargesEnabled: false}); await list("p7");
  r = await buy("p7", t1); l = await get("listings/p7");
  assert.equal(r.s, 409); assert.deepEqual([l.status, l.quantityReserved, await get("checkoutHolds/p7")], ["active", 0, null]); ok("money gate: seller without payouts is refused and no hold is left");
  console.log(`PASS ${n}/${n}`); process.exit(0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });

"use strict";
// 2026-12-15: a buyer who closes and reopens checkout gets their own item back. Real createPaymentIntent + stripeWebhook + sweep against
// the Firestore and Auth emulators with the real rules; Stripe is a stub.
// Run: run-reopen-e2e.sh (needs Java).
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) { console.error("emulator only"); process.exit(2); }
Object.assign(process.env, {GCLOUD_PROJECT: "demo-teebox-guest", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_WEBHOOK_SECRET: "whsec_stub",
  RESEND_API_KEY: "re_stub", UNSUBSCRIBE_SECRET: "u", OPS_ALERT_WEBHOOK: "", POSTHOG_API_KEY: "", META_CAPI_TOKEN: "", SHIPPO_API_KEY: "",
  EBAY_APP_ID: "app_stub", EBAY_CERT_ID: "cert_stub_1234"});
const path = require("node:path"); const fs = require("node:fs"); const Module = require("node:module"); const assert = require("node:assert/strict");
const FN = path.join(__dirname, "../..");
const PIS = []; const BYKEY = {}; let cancelDown = false; let slowCreate = 0; const ALERTS = [];
const fakeStripe = () => ({
  paymentIntents: {
    create: async (p, o) => {
      if (BYKEY[o.idempotencyKey]) return BYKEY[o.idempotencyKey]; // what Stripe does
      const id = "pi_stub_" + (PIS.length + 1); const pi = {id, client_secret: id + "_secret", status: "requires_payment_method", ...p};
      PIS.push(pi); BYKEY[o.idempotencyKey] = pi; if (slowCreate) await new Promise((r) => setTimeout(r, slowCreate)); return pi;
    },
    update: async (id, p) => ({id, ...p}), retrieve: async (id) => { if (cancelDown) throw new Error("stripe down"); return PIS.find((x) => x.id === id); },
    cancel: async (id) => {
      const x = PIS.find((q) => q.id === id); if (cancelDown) throw new Error("stripe down");
      if (["processing", "succeeded"].includes(x.status)) throw new Error("cannot cancel: " + x.status);
      x.status = "canceled"; return x;
    },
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
const SHIP = {name: "Gina", address: {line1: "1 Main St", city: "Austin", state: "TX", postal_code: "78701", country: "US"}};
const cpiGuest = (body) => new Promise((done) => {
  const res = {statusCode: 200, headers: {}, on() { return this; }, once() { return this; }, setHeader() {}, getHeader() {}, removeHeader() {}, set() { return this; },
    status(c) { this.statusCode = c; return this; }, json(b) { done({s: this.statusCode, b}); }, send(b) { done({s: this.statusCode, b}); }, end() { done({s: this.statusCode}); }};
  fns.createPaymentIntent({method: "POST", headers: {origin: "https://teeboxmarket.com", "x-forwarded-for": "203.0.113.7"}, body, rawBody: Buffer.from(JSON.stringify(body)),
    url: "/", path: "/", get(h) { return this.headers[String(h).toLowerCase()]; }, ip: "203.0.113.7", socket: {}}, res);
});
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

  const held = async (lid, who) => ((await get("checkoutHolds/" + lid)) || {holds: {}}).holds[who] || null;
  const units = async (lid) => { const l = await get("listings/" + lid); return [l.status, l.quantityReserved || 0, l.quantitySold || 0]; };
  const last = () => PIS[PIS.length - 1]; const open = () => PIS.filter((p) => p.status !== "canceled");
  const lapse = (lid) => db.doc("listings/" + lid).update({pendingUntil: TS.fromMillis(Date.now() - 1000)});

  // ── reopen, one in stock
  await list("r1"); let r = await buy("r1", t1); assert.equal(r.s, 200); const a1 = last();
  r = await buy("r1", t1); assert.equal(r.s, 200, JSON.stringify(r.b)); const a2 = last();
  assert.notEqual(a2.id, a1.id); assert.equal(a1.status, "canceled"); assert.ok(r.b.clientSecret.startsWith(a2.id));
  assert.equal((await held("r1", "buyer1")).paymentIntentId, a2.id); assert.deepEqual(await units("r1"), ["pending", 1, 0]);
  ok("reopen with one in stock: works, still one unit held, old payment cancelled, new one returned");
  await hook("payment_intent.canceled", a1); assert.deepEqual(await units("r1"), ["pending", 1, 0]); assert.equal((await held("r1", "buyer1")).paymentIntentId, a2.id);
  ok("Stripe's 'cancelled' notice for the old payment doesn't release the item");
  r = await buy("r1", t2); assert.equal(r.s, 409); assert.deepEqual(await units("r1"), ["pending", 1, 0]); ok("a second buyer during the hold: still refused, hold untouched");
  for (let i = 0; i < 4; i++) { r = await buy("r1", t1); assert.equal(r.s, 200); } assert.equal(open().length, 1); assert.deepEqual(await units("r1"), ["pending", 1, 0]);
  ok("reopened four more times: one open payment, one unit held");
  await hook("payment_intent.succeeded", paid(last())); assert.deepEqual(await units("r1"), ["sold", 0, 1]); assert.equal(await held("r1", "buyer1"), null);
  assert.equal((await db.collection("orders").where("listingId", "==", "r1").get()).size, 1); ok("then pays: one order, sold, hold gone");

  // ── cancel notice arrives before the new payment is attached
  await list("r2"); await buy("r2", t1); const b1 = last(); slowCreate = 500; const p2 = buy("r2", t1);
  await new Promise((z) => setTimeout(z, 250)); await hook("payment_intent.canceled", b1); r = await p2; slowCreate = 0;
  assert.equal(r.s, 200); assert.deepEqual(await units("r2"), ["pending", 1, 0]); assert.equal((await held("r2", "buyer1")).paymentIntentId, last().id); ok("cancel notice landing mid-reopen: item stays held");

  // ── old payment is really going through
  for (const st of ["processing", "succeeded"]) {
    await list("r3" + st); await buy("r3" + st, t1); const c = last(); c.status = st; const n0 = PIS.length;
    r = await buy("r3" + st, t1); assert.equal(r.s, 409); assert.equal(r.b.code, "payment_in_progress"); assert.equal(PIS.length, n0);
    await hook("payment_intent.succeeded", paid(c)); assert.equal((await units("r3" + st))[0], "sold");
  }
  ok("reopen while the first payment is going through: no second payment, says so, the first one completes");
  await list("r4"); await buy("r4", t1); const d1 = last(); cancelDown = true; r = await buy("r4", t1); cancelDown = false;
  assert.equal(r.s, 503); assert.equal((await held("r4", "buyer1")).paymentIntentId, d1.id); assert.equal((await held("r4", "buyer1")).replacing, null);
  await hook("payment_intent.canceled", d1); assert.deepEqual(await units("r4"), ["active", 0, 0]); ok("Stripe unreachable: asks to try again, hold unchanged and still releases normally");

  // ── expired hold
  await list("e1"); await buy("e1", t1); const e1 = last(); await lapse("e1"); r = await buy("e1", t1); assert.equal(r.s, 200); assert.equal(e1.status, "canceled"); assert.deepEqual(await units("e1"), ["pending", 1, 0]);
  ok("own hold expired: reopen works, old payment cancelled");
  await lapse("e1"); r = await buy("e1", t2); assert.equal(r.s, 200); assert.equal(await held("e1", "buyer1"), null); assert.ok(await held("e1", "buyer2")); assert.deepEqual(await units("e1"), ["pending", 1, 0]);
  r = await buy("e1", t1); assert.equal(r.s, 409); ok("someone else's hold expired: the next buyer gets it, and the first buyer is now the one refused");
  await lapse("e1"); await fns.releaseExpiredReservations.run({}); assert.deepEqual(await units("e1"), ["active", 0, 0]); ok("the sweep still clears expired holds");

  // ── more than one unit
  await list("m1", {quantity: 3}); r = await buy("m1", t1, 2); assert.equal(r.s, 200); assert.deepEqual(await units("m1"), ["active", 2, 0]);
  r = await buy("m1", t1, 2); assert.equal(r.s, 200); assert.deepEqual(await units("m1"), ["active", 2, 0]); ok("3 in stock, buyer reopens for 2: still 2 held, not 4");
  r = await buy("m1", t2, 2); assert.equal(r.s, 409); assert.match(r.b.error, /Only 1 available/); r = await buy("m1", t2, 1); assert.equal(r.s, 200); const m2 = last(); assert.deepEqual(await units("m1"), ["pending", 3, 0]);
  ok("second buyer sees exactly the 1 left, takes it, listing shows held");
  r = await buy("m1", t1, 3); assert.equal(r.s, 409); assert.match(r.b.error, /Only 2 available/); assert.deepEqual(await units("m1"), ["pending", 3, 0]); ok("first buyer can't grow into the other buyer's unit");
  r = await buy("m1", t1, 1); assert.equal(r.s, 200); const m1 = last(); assert.deepEqual(await units("m1"), ["active", 2, 0]); ok("first buyer drops to 1: the spare unit goes back on sale");
  await hook("payment_intent.succeeded", paid(m1)); assert.deepEqual(await units("m1"), ["active", 1, 1]); assert.equal((await held("m1", "buyer2")).paymentIntentId, m2.id); assert.ok((await get("listings/m1")).pendingUntil);
  ok("first buyer pays: second buyer's hold survives");
  await hook("payment_intent.canceled", m2); assert.deepEqual(await units("m1"), ["active", 0, 1]); assert.equal(await get("checkoutHolds/m1"), null); ok("second buyer cancels: their unit is released, nothing left over");

  // ── two taps at once
  await list("d1"); slowCreate = 300; const two = await Promise.all([buy("d1", t1), buy("d1", t1)]); slowCreate = 0;
  assert.ok(two.some((x) => x.s === 200)); assert.deepEqual(await units("d1"), ["pending", 1, 0]); const now = await held("d1", "buyer1");
  const good = two.filter((x) => x.s === 200).map((x) => x.b.clientSecret.split("_secret")[0]); assert.ok(good.includes(now.paymentIntentId));
  assert.equal(PIS.filter((p) => p.metadata.listingId === "d1" && p.status !== "canceled").length, 1); ok("two taps at once: one unit, one open payment (" + two.map((x) => x.s).join("/") + ")");

  // ── refused after reserving
  await list("g1"); await buy("g1", t1); await db.doc("users/seller1").update({stripeChargesEnabled: false}); r = await buy("g1", t1);
  assert.equal(r.s, 409); assert.deepEqual(await units("g1"), ["active", 0, 0]); assert.equal(await get("checkoutHolds/g1"), null); ok("money gate on reopen: refused, nothing left held");
  await db.doc("users/seller1").update({stripeChargesEnabled: true}); r = await buy("g1", t1); assert.equal(r.s, 200); assert.equal(last().status, "requires_payment_method"); ok("and buyable again once the seller is ready");

  // ── guests: the hold starts when they tap Pay
  const guest = (body) => cpiGuest({guest: true, quantity: 1, shippingAware: true, ...body});
  const A = "gina@example.com"; const pay = (lid, email, x) => guest({listingId: lid, email, age18: true, shipTo: SHIP, ...x});
  await list("u1"); r = await pay("u1", A); assert.equal(r.s, 200, JSON.stringify(r.b)); const g1 = last();
  r = await pay("u1", A); assert.equal(r.s, 200, JSON.stringify(r.b)); assert.equal(g1.status, "canceled"); const g2 = last(); assert.deepEqual(await units("u1"), ["pending", 1, 0]); ok("guest taps Pay a second time: works, one unit, one open payment");
  r = await guest({quoteOnly: true, listingId: "u1", shipTo: SHIP}); assert.equal(r.s, 409); r = await guest({quoteOnly: true, listingId: "u1", shipTo: SHIP, heldPaymentId: "pi_someone_else"}); assert.equal(r.s, 409);
  r = await guest({quoteOnly: true, listingId: "u1", shipTo: SHIP, heldPaymentId: g2.id}); assert.equal(r.s, 200, JSON.stringify(r.b)); ok("guest reopens the sheet: priced for them, still refused for everyone else");
  r = await pay("u1", "other@example.com"); assert.equal(r.s, 409); r = await pay("u1", "gina.b@example.com", {heldPaymentId: g2.id}); assert.equal(r.s, 200, JSON.stringify(r.b)); assert.equal(g2.status, "canceled");
  assert.deepEqual(await units("u1"), ["pending", 1, 0]); await hook("payment_intent.succeeded", paid(last())); assert.equal((await units("u1"))[0], "sold"); ok("guest corrects their email: keeps the hold and can pay; another guest can't take it");

  // ── holds written by the version that is live now
  await list("o1", {status: "pending", quantityReserved: 1, pendingUntil: TS.fromMillis(Date.now() + 6e5)}); PIS.push({id: "pi_stub_old", status: "requires_payment_method", metadata: {}});
  await db.doc("checkoutHolds/o1").set({buyerId: "buyer1", paymentIntentId: "pi_stub_old"}); assert.equal((await buy("o1", t2)).s, 409);
  r = await buy("o1", t1); assert.equal(r.s, 200); assert.deepEqual(await units("o1"), ["pending", 1, 0]); ok("a hold made before this fix: its buyer can reopen, others can't take it");
  console.log(`PASS ${n}/${n}`); process.exit(0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });

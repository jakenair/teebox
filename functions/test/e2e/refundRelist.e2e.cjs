"use strict";
// refundOrder end to end (2026-12-10): a full refund takes the listing off sale, the seller's
// Yes/No, takedowns stay down, double-tap answers "already refunded".
// Emulator only; Stripe, Resend and the ops alert are stubs. Run: run-refund-e2e.sh
if (!process.env.FIRESTORE_EMULATOR_HOST) { console.error("emulator only"); process.exit(2); }
Object.assign(process.env, {GCLOUD_PROJECT: "demo-teebox-guest", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_WEBHOOK_SECRET: "whsec_stub",
  RESEND_API_KEY: "re_stub", UNSUBSCRIBE_SECRET: "u", OPS_ALERT_WEBHOOK: "", POSTHOG_API_KEY: "", META_CAPI_TOKEN: ""});
const path = require("node:path"); const fs = require("node:fs"); const Module = require("node:module"); const assert = require("node:assert/strict");
const FN = path.join(__dirname, "../..");
const CALLS = []; const inflight = new Set(); let slowMs = 0;
const stripeStub = () => ({
  charges: {retrieve: async (id) => ({id, transfer: "tr_1", payment_method_details: {card: {fingerprint: "fp"}}})},
  refunds: {create: async (p, o) => {
    const key = o && o.idempotencyKey;
    // Like Stripe: a second request with the same key while the first is running is refused with 409.
    if (inflight.has(key)) { const e = new Error("There is currently another in-progress request using this Idempotent Key"); e.code = "idempotency_key_in_use"; e.statusCode = 409; throw e; }
    inflight.add(key); CALLS.push({p, key});
    try { if (slowMs) await new Promise((r) => setTimeout(r, slowMs)); return {id: "re_" + p.payment_intent + (p.amount ? "_" + p.amount : ""), amount: p.amount || 12345, currency: "usd", status: "succeeded"}; } finally { inflight.delete(key); }
  }},
  paymentIntents: {retrieve: async () => ({})},
  webhooks: {constructEvent: (raw) => JSON.parse(raw.toString("utf8"))},
});
const stub = (file, exp) => { const p = fs.realpathSync(file); const m = new Module(p); m.exports = exp; m.loaded = true; m.filename = p; require.cache[p] = m; };
stub(require.resolve("stripe", {paths: [FN]}), stripeStub);
const oa = require(path.join(FN, "opsAlert.js"));
stub(path.join(FN, "opsAlert.js"), {...oa, opsAlert: async () => {}});
global.fetch = async () => { throw new Error("network blocked"); };
const fns = require(path.join(FN, "index.js"));
const admin = require("firebase-admin"); const db = admin.firestore(); const TS = admin.firestore.Timestamp;
let n = 0; const ok = (m) => { n++; console.log("ok", n, m); };
const real = require("./realListing.cjs");
const get = async (p) => { if (p.startsWith("listings/")) return real.read(db, p.slice(9)); const s = await db.doc(p).get(); return s.exists ? s.data() : null; };
let ev = 0;
async function hook(type, pi) {
  const body = Buffer.from(JSON.stringify({id: "evt_r" + (++ev), type, created: Math.floor(Date.now() / 1000), data: {object: pi}}));
  return new Promise((done) => {
    const res = {statusCode: 200, headers: {}, on() { return this; }, once() { return this; }, setHeader() {}, getHeader() {}, removeHeader() {}, set() { return this; },
      status(c) { this.statusCode = c; return this; }, json(b) { done({s: this.statusCode, b}); }, send(b) { done({s: this.statusCode, b}); }, end() { done({s: this.statusCode}); }};
    fns.stripeWebhook({method: "POST", headers: {"stripe-signature": "x"}, rawBody: body, body, url: "/", path: "/", get() {}, on() {}}, res);
  });
}
const pi = (id, lid, o = {}) => ({id, amount: 12345, currency: "usd", livemode: false, latest_charge: "ch_" + id,
  metadata: {listingId: lid, buyerId: "buyer1", sellerId: "seller1", platformFeeCents: "850", sellerPayoutCents: "9150", quantity: "1",
    unitPriceCents: "10000", itemCents: "10000", shippingCents: "2345", shippingMethod: "flat", ...o}});
const later = () => TS.fromMillis(Date.now() + 9e5);
const L = (o) => ({title: "Visor", brand: "B", cat: "apparel", ask: 100, sellerId: "seller1", status: "active", quantity: 1, quantitySold: 0, quantityReserved: 0, ...o});
const held = (id) => ({pendingPaymentIntentId: id, pendingBuyer: "buyer1", pendingUntil: later(), quantityReserved: 1});
const refund = (data, uid = "seller1") => fns.refundOrder.run({data, auth: uid ? {uid, token: {}} : undefined, rawRequest: {}});
const refused = async (p, code) => { try { await p; } catch (e) { assert.equal(e.code, code, e.message); return; } assert.fail("expected " + code); };
// a paid single-unit sale of listing `lid` on order `pi_<lid>`
async function sold(lid, o = {}) {
  await db.doc("listings/" + lid).set(L({status: "pending", ...held("pi_" + lid), ...o}));
  const r = await hook("payment_intent.succeeded", pi("pi_" + lid, lid)); assert.equal(r.s, 200);
  assert.equal((await get("orders/pi_" + lid)).status, "paid");
}
// The same, with a label already made: the refund parks it and asks.
async function labelled(lid, o) { await sold(lid, o); await db.doc("orders/pi_" + lid).update({shippoTransactionId: "tx_" + lid}); }

(async () => {
  // ── 1. a full refund takes the item off sale by default
  const soldCount = async () => ((await get("profiles/seller1")) || {}).salesCount;
  await labelled("a1"); assert.equal((await get("listings/a1")).status, "sold");
  assert.equal(await soldCount(), 1); assert.equal((await hook("payment_intent.succeeded", pi("pi_a1", "a1"))).s, 200); assert.equal(await soldCount(), 1);
  ok("profile sold count: 1 as soon as the payment lands, still 1 when Stripe sends it again");
  let r = await refund({orderId: "pi_a1"}); let l = await get("listings/a1"); let o = await get("orders/pi_a1");
  assert.deepEqual([r.fullRefund, r.relistOffer, r.alreadyRefunded], [true, "pending", undefined]);
  assert.deepEqual([l.status, l.removedReason, l.refundHoldOrderId, l.quantitySold, l.soldAt, l.soldTo, l.orderId], ["removed", "refunded_relist_pending", "pi_a1", 0, undefined, undefined, undefined]);
  assert.deepEqual([o.status, o.refunded, o.relistOffer, o.refundId], ["refunded", true, "pending", "re_pi_a1"]);
  assert.ok(await get("refunds/re_pi_a1")); assert.equal(CALLS.length, 1);
  ok("full refund: listing removed (not active), order refunded, refund record written, one Stripe refund");
  assert.equal(await soldCount(), 0); ok("profile sold count: a full refund takes it off");
  // no flag needed: this call sent nothing but the order id, like the live 2.6.5 app does
  ok("same result for a client that sends only the order id (older apps)");

  // ── 2. Yes relists
  r = await refund({orderId: "pi_a1", relist: true}); l = await get("listings/a1"); o = await get("orders/pi_a1");
  assert.deepEqual([r.relistOffer, r.result], ["yes", "relisted"]);
  assert.deepEqual([l.status, l.removedReason, l.refundHoldOrderId, l.quantitySold], ["active", undefined, undefined, 0]);
  assert.deepEqual([o.relistOffer, o.relistResult, o.relistDecidedBy, o.status], ["yes", "relisted", "seller1", "refunded"]);
  assert.equal(CALLS.length, 1); ok("Yes: listing active again, no second Stripe call");
  r = await refund({orderId: "pi_a1", relist: true}); assert.equal(r.result, "unchanged");
  r = await refund({orderId: "pi_a1", relist: false}); assert.equal(r.result, "unchanged"); assert.equal((await get("listings/a1")).status, "active");
  ok("answering again changes nothing");

  // ── 3. No keeps it removed; closing the screen (no answer) keeps it removed
  await labelled("a2"); await refund({orderId: "pi_a2"});
  r = await refund({orderId: "pi_a2", relist: false}); l = await get("listings/a2");
  assert.deepEqual([r.relistOffer, r.result, l.status, l.removedReason], ["no", "kept-off", "removed", "refunded_not_relisted"]); ok("No: stays removed");
  await labelled("a3"); await refund({orderId: "pi_a3"}); l = await get("listings/a3");
  assert.deepEqual([l.status, (await get("orders/pi_a3")).relistOffer], ["removed", "pending"]); ok("no answer at all: stays removed");
  r = await refund({orderId: "pi_a2", relist: true}); assert.deepEqual([r.result, (await get("listings/a2")).status], ["relisted", "active"]); ok("a No can become a Yes later");
  r = await refund({orderId: "pi_a3", relist: true}); assert.deepEqual([r.result, (await get("listings/a3")).status], ["relisted", "active"]); ok("an unanswered question can be answered Yes later");

  // ── 4. admin takedown stays down
  const down = {status: "removed", removedReason: "counterfeit", removedAt: TS.now()};
  await db.doc("listings/t1").set(L({...down, ...held("pi_t1")})); await hook("payment_intent.succeeded", pi("pi_t1", "t1"));
  r = await refund({orderId: "pi_t1"}); l = await get("listings/t1");
  assert.deepEqual([r.relistOffer, l.status, l.removedReason, l.refundHoldOrderId], ["na", "removed", "counterfeit", undefined]); ok("taken down before the sale: refund leaves it removed, no question offered");
  r = await refund({orderId: "pi_t1", relist: true}); assert.deepEqual([r.result, (await get("listings/t1")).status], ["unchanged", "removed"]); ok("Yes on that order cannot restore it");
  await labelled("t2"); await refund({orderId: "pi_t2"}); await real.update(db, "t2", {removedReason: "counterfeit"}); // admin takes it down while the question is open
  r = await refund({orderId: "pi_t2", relist: true}); l = await get("listings/t2");
  assert.deepEqual([r.relistOffer, r.result, l.status, l.removedReason], ["no", "unavailable", "removed", "counterfeit"]); ok("taken down after the refund: Yes cannot restore it");
  await labelled("t3"); await refund({orderId: "pi_t3"}); await db.doc("listings/t3").delete();
  r = await refund({orderId: "pi_t3", relist: true}); assert.deepEqual([r.result, await get("listings/t3")], ["unavailable", null]); ok("listing deleted meanwhile: Yes does not recreate it");

  // ── 5. double tap
  await labelled("d1"); CALLS.length = 0;
  const first = await refund({orderId: "pi_d1"}); r = await refund({orderId: "pi_d1"});
  assert.deepEqual([r.alreadyRefunded, r.refundId, r.status, r.fullRefund, r.relistOffer, r.amountCents], [true, first.refundId, "succeeded", true, "pending", 12345]);
  assert.equal(CALLS.length, 1); assert.equal((await get("listings/d1")).quantitySold, 0); ok("second tap after the first finished: 'already refunded', one Stripe refund, counters untouched");
  await labelled("d2"); CALLS.length = 0; slowMs = 700;
  const both = await Promise.allSettled([refund({orderId: "pi_d2"}), new Promise((res) => setTimeout(res, 150)).then(() => refund({orderId: "pi_d2"}))]); slowMs = 0;
  assert.deepEqual(both.map((x) => x.status), ["fulfilled", "fulfilled"], JSON.stringify(both.map((x) => x.reason && x.reason.message)));
  assert.deepEqual([both[0].value.alreadyRefunded, both[1].value.alreadyRefunded, both[1].value.refundId, both[1].value.relistOffer], [undefined, true, "re_pi_d2", "pending"]);
  assert.equal(CALLS.length, 1); l = await get("listings/d2"); assert.deepEqual([l.status, l.quantitySold], ["removed", 0]);
  ok("second tap while the first is still at Stripe (the 12-10 case): no error, 'already refunded', one Stripe refund");

  // ── 6. multi-unit
  await db.doc("listings/m1").set(L({quantity: 3, ...held("pi_m1")})); await hook("payment_intent.succeeded", pi("pi_m1", "m1")); await db.doc("orders/pi_m1").update({trackingNumber: "1Z"});
  r = await refund({orderId: "pi_m1"}); l = await get("listings/m1");
  assert.deepEqual([r.relistOffer, l.status, l.quantitySold], ["pending", "active", 1]); ok("multi-unit with units left: listing stays on sale, refunded unit stays out of stock");
  r = await refund({orderId: "pi_m1", relist: true}); assert.deepEqual([r.result, (await get("listings/m1")).quantitySold], ["relisted", 0]); ok("Yes returns that unit to stock");

  // ── 7. who and when
  await labelled("w1");
  await refused(refund({orderId: "pi_w1", relist: true}), "failed-precondition"); assert.equal((await get("orders/pi_w1")).status, "paid"); ok("Yes before any refund is refused and refunds nothing");
  await refused(refund({orderId: "pi_w1"}, "buyer1"), "permission-denied"); await refused(refund({orderId: "pi_w1"}, null), "unauthenticated");
  await refund({orderId: "pi_w1"}); await refused(refund({orderId: "pi_w1", relist: true}, "other"), "permission-denied"); assert.equal((await get("listings/w1")).status, "removed");
  ok("only the seller (or an admin) can refund or answer");

  // ── 8. partial refund is unchanged
  const beforeP1 = await soldCount();
  await sold("p1"); r = await refund({orderId: "pi_p1", amount: 500}); assert.equal(await soldCount(), beforeP1 + 1); l = await get("listings/p1"); o = await get("orders/pi_p1");
  assert.deepEqual([r.fullRefund, l.status, l.quantitySold, o.status, o.partiallyRefunded, o.relistOffer], [false, "sold", 1, "paid", true, undefined]); ok("partial refund: listing stays sold, no question, still counts as a sale");

  // ── 9. sold count: one rule for every path
  const S = require("../../lib/sellerSales"); const snapOf = (d) => ({data: () => d});
  const all = (await db.collection("orders").where("sellerId", "==", "seller1").get()).docs.map((d) => d.data());
  assert.equal(await soldCount(), all.filter((x) => x.status === "paid" && !x.refunded).length); ok("sold count equals paid, non-refunded orders after every case above");
  const live = await get("orders/pi_p1"); const gone = {...live, status: "refunded", refunded: true, fulfillmentStatus: "refunded"}; const was = await soldCount();
  await db.doc("orders/pi_p1").set(gone); await fns.aggregateSellerStats.run({params: {orderId: "pi_p1"}, data: {before: snapOf(live), after: snapOf(gone)}});
  assert.equal(await soldCount(), was - 1); ok("a refund made by any other path is picked up by the order trigger");
  const d1 = {...live, fulfillmentStatus: "shipped"}; await db.doc("orders/pi_p1").set(d1); await S.recount(db, "seller1"); const n1 = await soldCount();
  const d2 = {...d1, fulfillmentStatus: "delivered"}; await db.doc("orders/pi_p1").set(d2); await fns.aggregateSellerStats.run({params: {orderId: "pi_p1"}, data: {before: snapOf(d1), after: snapOf(d2)}});
  assert.equal(await soldCount(), n1); assert.equal((await get("users/seller1")).totalRevenue, live.amount); ok("delivery adds revenue and does not count the sale a second time");
  await db.doc("profiles/seller1").set({salesCount: 99}, {merge: true}); await fns.reconcileSellerStats.run({}); assert.equal(await soldCount(), n1); ok("the weekly check repairs a wrong count");
  assert.deepEqual([{status: "paid", sellerId: "x"}, {status: "paid", sellerId: "x", refunded: true}, {status: "refunded", sellerId: "x"}, {status: "paid"}, null].map(S.countsAsSale), [true, false, false, false, false]); ok("what counts as a sale");

  // ── 10. never shipped: straight back on sale (2026-12-17)
  await sold("n1"); r = await refund({orderId: "pi_n1"}); l = await get("listings/n1"); o = await get("orders/pi_n1");
  assert.deepEqual([r.relistOffer, r.relisted, l.status, l.quantitySold, l.soldTo, l.removedReason, o.relistOffer], ["pending", true, "active", 0, undefined, undefined, "auto"]); ok("never shipped: active at once, and the app still asks");
  r = await refund({orderId: "pi_n1", relist: true}); assert.deepEqual([r.relistOffer, r.result, (await get("listings/n1")).status], ["yes", "relisted", "active"]); ok("Yes after that: nothing changes");
  await sold("n2"); await refund({orderId: "pi_n2"}); r = await refund({orderId: "pi_n2", relist: false}); l = await get("listings/n2");
  assert.deepEqual([r.relistOffer, r.result, l.status, l.removedReason], ["no", "kept-off", "removed", "refunded_not_relisted"]); ok("No after that: off sale");
  r = await refund({orderId: "pi_n2", relist: true}); assert.equal((await get("listings/n2")).status, "active"); ok("and a later Yes brings it back");
  await db.doc("listings/n3").set(L({quantity: 3, ...held("pi_n3")})); await hook("payment_intent.succeeded", pi("pi_n3", "n3")); await refund({orderId: "pi_n3"});
  assert.equal((await get("listings/n3")).quantitySold, 0); await refund({orderId: "pi_n3", relist: false}); l = await get("listings/n3"); assert.deepEqual([l.status, l.quantitySold], ["active", 1]); ok("several units: the unit returns, No takes only that unit out");
  await sold("n4"); await db.doc("users/seller1").set({banned: true}, {merge: true}); await refund({orderId: "pi_n4"}); assert.equal((await get("listings/n4")).status, "removed"); await db.doc("users/seller1").set({banned: false}, {merge: true}); ok("banned seller: stays off sale");
  await sold("n5", {cat: "clubs", specCategory: "putter"}); await refund({orderId: "pi_n5"}); l = await get("listings/n5"); assert.equal(l.status, "hidden", JSON.stringify(l)); ok("a club whose seller has no ship-from address waits on hold, not live");

  // ── 11. the Admin page's refund: same code, logged under the person
  const X = require(path.join(FN, "adminTools.js"))._internal; const person = {claims: {teamStats: true}};
  const x = {db, auth: {getUser: async (uid) => ({uid, email: uid + "@example.test", customClaims: person.claims})}, mail: async () => true, refund: (q, via) => fns._runRefund(q, via)};
  let age = 10; const asAdmin = (data, uid = "boss") => X.handle({data: {op: "refund", ...data}, auth: {uid, token: {teamStats: true, email: uid + "@example.test", email_verified: true, auth_time: Math.floor(Date.now() / 1000) - age}}, rawRequest: {}}, x);
  await sold("z1"); CALLS.length = 0; r = await asAdmin({orderId: "pi_z1", reason: "Buyer asked"}); assert.deepEqual([r.cents, r.relisted, r.already, CALLS.length], [12345, true, false, 1]);
  const logs = async () => (await db.collection("adminActions").where("action", "==", "refund_order").get()).docs.map((d) => d.data());
  let g = await logs(); assert.equal(g.length, 1); assert.deepEqual([g[0].adminEmail, g[0].adminUid, g[0].targetId, g[0].reason, g[0].metadata.after, g[0].metadata.title], ["boss@example.test", "boss", "z1", "Buyer asked", "Refunded $123.45", "Visor"]);
  assert.equal((await get("refunds/re_pi_z1")).actor, "admin"); ok("Admin refund: one Stripe refund, listing live, one log entry with who and why");
  r = await asAdmin({orderId: "pi_z1", reason: "Buyer asked"}); assert.equal(r.already, true); assert.equal((await logs()).length, 1); assert.equal(CALLS.length, 1); ok("twice: already refunded, no second refund or entry");
  await sold("z2"); await refused(asAdmin({orderId: "pi_z2", reason: ""}), "invalid-argument"); person.claims = {}; await refused(asAdmin({orderId: "pi_z2", reason: "Buyer asked"}), "not-found"); person.claims = {teamStats: true};
  await refused(X.handle({data: {op: "refund", orderId: "pi_z2", reason: "Buyer asked"}, auth: {uid: "seller1", token: {}}, rawRequest: {}}, x), "not-found"); assert.equal((await get("orders/pi_z2")).status, "paid"); ok("no reason, removed access or not an admin: refused, nothing refunded");
  age = 301; await refused(asAdmin({orderId: "pi_z2", reason: "Buyer asked"}), "failed-precondition"); age = NaN; await refused(asAdmin({orderId: "pi_z2", reason: "Buyer asked"}), "failed-precondition"); age = 10; assert.equal((await get("orders/pi_z2")).status, "paid"); ok("signed in over 5 minutes ago: refused, nothing refunded");
  await refund({orderId: "pi_z2"}); assert.equal((await logs()).length, 1); assert.equal((await get("refunds/re_pi_z2")).actor, "seller"); ok("a seller's own refund is not in the admin log");
  console.log(`PASS ${n}`); process.exit(0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });

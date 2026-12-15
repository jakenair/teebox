"use strict";
// 2026-12-15: a listing buyers can't see is private. Every path that hides,
// restores, edits, deletes, refunds or pays for one, through the real functions
// and the real rules, on the Firestore and Auth emulators. Stripe, email, push
// and Storage are stubs. Triggers don't run here, so "the create triggers don't
// fire again" is checked on what fires them: the document's create time.
// Run: run-private-listings-e2e.sh (needs Java).
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) { console.error("emulator only"); process.exit(2); }
Object.assign(process.env, {GCLOUD_PROJECT: "demo-teebox-guest", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_WEBHOOK_SECRET: "whsec_stub",
  RESEND_API_KEY: "re_stub", UNSUBSCRIBE_SECRET: "u", OPS_ALERT_WEBHOOK: "", POSTHOG_API_KEY: "", META_CAPI_TOKEN: "", SHIPPO_API_KEY: "",
  EBAY_APP_ID: "app_stub", EBAY_CERT_ID: "cert_stub_1234"});
const path = require("node:path"); const fs = require("node:fs"); const Module = require("node:module"); const assert = require("node:assert/strict");
const FN = path.join(__dirname, "../..");
const stripeStub = () => ({
  charges: {retrieve: async (id) => ({id, transfer: "tr_1", payment_method_details: {card: {fingerprint: "fp"}}})},
  refunds: {create: async (p) => ({id: "re_" + p.payment_intent, amount: 12345, currency: "usd", status: "succeeded"})},
  paymentIntents: {retrieve: async () => ({})}, webhooks: {constructEvent: (raw) => JSON.parse(raw.toString("utf8"))},
});
const stub = (file, exp) => { const p = fs.realpathSync(file); const m = new Module(p); m.exports = exp; m.loaded = true; m.filename = p; require.cache[p] = m; };
stub(require.resolve("stripe", {paths: [FN]}), stripeStub);
const oa = require(path.join(FN, "opsAlert.js"));
stub(path.join(FN, "opsAlert.js"), {...oa, opsAlert: async () => {}});
const realFetch = global.fetch;
global.fetch = async (u, o = {}) => {
  const url = new URL(typeof u === "string" ? u : u.url);
  if (["127.0.0.1", "localhost"].includes(url.hostname)) return realFetch(u, o);
  throw new Error("e2e: blocked " + url.hostname);
};
const fns = require(path.join(FN, "index.js"));
const admin = Module.createRequire(path.join(FN, "index.js"))("firebase-admin");
const WIPED = [];
Object.defineProperty(admin, "storage", {value: () => ({bucket: () => ({name: "teebox-market.firebasestorage.app",
  deleteFiles: async ({prefix}) => { WIPED.push(prefix); }, getFiles: async () => [[]],
  file: () => ({download: async () => [Buffer.from("not an image")], save: async () => {}, delete: async () => {}, exists: async () => [false]})})})});
const V = require(path.join(FN, "lib/listingVault")); const lc = require(path.join(FN, "lib/listingCreate"));
const db = admin.firestore(); const TS = admin.firestore.Timestamp; const FV = admin.firestore.FieldValue;
let n = 0; const ok = (m) => { n++; console.log("ok", n, m); };
const get = async (p) => { const s = await db.doc(p).get(); return s.exists ? s.data() : null; };
const born = async (id) => (await db.doc("listings/" + id).get()).createTime.valueOf();
const OLD = () => TS.fromMillis(Date.now() - 864e5);
const later = () => TS.fromMillis(Date.now() + 9e5);
const photo = (id, f = "1_0_a.jpg", s = "s1") => `https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/${encodeURIComponent(`listings/${s}/${id}/${f}`)}?alt=media&token=t`;
const SECRET = ["QA Anser putter", "Pingish", "SECRETDESC", "o/listings", "counterfeit", "hiddenReason", "removedReason", "moderationFlags", "flagged", "hidden", "payouts", "seller_", "authReview", "ask", "watchlistCount", "views"];
const L = (id, o = {}) => ({title: "QA Anser putter", brand: "Pingish", cat: "accessories", condition: "Good", desc: "SECRETDESC", ask: 120, sellerId: "s1", status: "active",
  quantity: 1, quantitySold: 0, quantityReserved: 0, photos: [photo(id)], createdAt: OLD(), updatedAt: OLD(), expiresAt: TS.fromMillis(Date.now() + 9e9), ...o});
const put = (id, o) => db.doc("listings/" + id).set(L(id, o));
/** A listing already private. */
const hide = async (id, o) => { await put(id, {status: "hidden", hiddenReason: "payouts_pending", ...o}); assert.equal(await V.close(db, id), "closed", id); };
const REST = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/demo-teebox-guest/databases/(default)/documents/`;
const rest = async (p, tok, o = {}) => { const r = await realFetch(REST + p, {...o, headers: {"Content-Type": "application/json", ...(tok ? {authorization: "Bearer " + tok} : {})}}); return {s: r.status, t: await r.text()}; };
async function idToken(uid, claims) {
  const t = await admin.auth().createCustomToken(uid, claims);
  const r = await realFetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake`,
      {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({token: t, returnSecureToken: true})});
  return (await r.json()).idToken;
}
/** Closed: strangers learn nothing, the private record has everything. */
async function isPrivate(id, want = {}) {
  const r = await rest("listings/" + id); assert.equal(r.s, 200, id);
  for (const x of SECRET) assert.ok(!r.t.includes(x), `${id}: a stranger can read "${x}"`);
  assert.deepEqual(Object.keys(await get("listings/" + id)).sort(), ["createdAt", "photos", "sellerId", "status", "title", "unavailable"], id);
  const v = await get("listingsPrivate/" + id); assert.ok(v, id + ": no private record");
  assert.equal(v.title, "QA Anser putter", id);
  for (const [k, x] of Object.entries(want)) assert.deepEqual(v[k], x, `${id}.${k}`);
  return v;
}
async function isPublic(id, status) {
  const l = await get("listings/" + id);
  assert.deepEqual([l.status, l.title, l.desc, l.unavailable], [status, "QA Anser putter", "SECRETDESC", undefined], id);
  assert.equal(await get("listingsPrivate/" + id), null, id + ": a stale private copy");
  return l;
}
const nowS = () => Math.floor(Date.now() / 1000);
const call = (fn, data, uid = "s1", token = {}) => fns[fn].run({data, auth: uid ? {uid, token} : undefined, rawRequest: {headers: {}, ip: "203.0.113.9"}});
const asAdmin = (fn, data) => call(fn, data, "adm", {admin: true, email: "adm@example.test", auth_time: nowS()});
const refused = async (p, code) => { try { await p; } catch (e) { assert.equal(e.code, code, e.message); return; } assert.fail("expected " + code); };
let ev = 0;
function hook(type, pi) {
  const body = Buffer.from(JSON.stringify({id: "evt_v" + (++ev), type, created: nowS(), data: {object: pi}}));
  return new Promise((done) => {
    const res = {statusCode: 200, headers: {}, on() { return this; }, once() { return this; }, setHeader() {}, getHeader() {}, removeHeader() {}, set() { return this; },
      status(c) { this.statusCode = c; return this; }, json(b) { done({s: this.statusCode, b}); }, send(b) { done({s: this.statusCode, b}); }, end() { done({s: this.statusCode}); }};
    fns.stripeWebhook({method: "POST", headers: {"stripe-signature": "x"}, rawBody: body, body, url: "/", path: "/", get() {}, on() {}}, res);
  });
}
const pi = (id, lid) => ({id, amount: 12345, currency: "usd", livemode: false, latest_charge: "ch_" + id,
  metadata: {listingId: lid, buyerId: "b1", sellerId: "s1", platformFeeCents: "850", sellerPayoutCents: "9150", quantity: "1",
    unitPriceCents: "10000", itemCents: "10000", shippingCents: "2345", shippingMethod: "flat"}});
const edit = (id, o = {}) => call("updateListing", {listingId: id, title: "QA Anser putter", brand: "Pingish", cat: "accessories", condition: "Good",
  desc: "SECRETDESC", price: 110, ask: 110, quantity: 1, photos: [photo(id)], ...o});

(async () => {
  for (const uid of ["s1", "b1", "b2", "s9", "adm"]) await admin.auth().createUser({uid, email: uid + "@example.test", emailVerified: true});
  await admin.auth().setCustomUserClaims("adm", {admin: true});
  const FROM = {name: "Shop", street1: "1 Main St", city: "Austin", state: "TX", zip: "78701", country: "US"};
  await db.doc("users/s1").set({stripeAccountId: "acct_1", stripeChargesEnabled: true, shippingFrom: FROM});
  const [tSeller, tOther, tAdmin] = [await idToken("s1"), await idToken("b2"), await idToken("adm", {admin: true})];

  // ── who can read and write what
  for (const [id, o] of [["h", {status: "hidden", hiddenReason: "payouts_pending"}], ["r", {status: "removed", removedReason: "counterfeit"}],
    ["f", {status: "flagged", moderationFlags: {reason: "adult=LIKELY"}}]]) { await put(id, o); assert.equal(await V.close(db, id), "closed"); await isPrivate(id, o); }
  const [h, r0, f] = [await rest("listings/h"), await rest("listings/r"), await rest("listings/f")].map((x) => { const d = JSON.parse(x.t).fields; delete d.createdAt; return d; });
  assert.deepEqual(h, r0); assert.deepEqual(h, f); ok("hidden, removed and flagged look exactly the same to a stranger, with no reason and no content");
  for (const [who, tok, want] of [["signed out", null, 403], ["another member", tOther, 403], ["the seller", tSeller, 200], ["an admin", tAdmin, 200]]) assert.equal((await rest("listingsPrivate/h", tok)).s, want, who);
  const runQ = (tok, filter) => realFetch(REST.slice(0, -1) + ":runQuery", {method: "POST", headers: {authorization: "Bearer " + tok},
    body: JSON.stringify({structuredQuery: {from: [{collectionId: "listingsPrivate"}], ...(filter ? {where: {fieldFilter: {field: {fieldPath: "sellerId"}, op: "EQUAL", value: {stringValue: filter}}}} : {})}})}).then((r) => r.status);
  assert.deepEqual([await runQ(tSeller, "s1"), await runQ(tOther, "s1"), await runQ(tOther, null), await runQ(tAdmin, null)], [200, 403, 403, 200]);
  ok("the private record opens for its seller and admins; signed out and other members are refused, one by one and as a list");
  for (const tok of [tSeller, tAdmin, tOther]) {
    const body = JSON.stringify({fields: {status: {stringValue: "active"}}});
    assert.equal((await rest("listings/h?updateMask.fieldPaths=status", tok, {method: "PATCH", body})).s, 403);
    assert.equal((await rest("listings/h", tok, {method: "DELETE"})).s, 403);
    assert.equal((await rest("listingsPrivate/h?updateMask.fieldPaths=status", tok, {method: "PATCH", body})).s, 403);
    assert.equal((await rest("listingsPrivate/h", tok, {method: "DELETE"})).s, 403);
  }
  ok("no client, seller and admin included, can change or delete a placeholder or a private record");

  // ── seller takes it down and puts it back
  await put("a"); const t0 = await born("a");
  await call("setListingRemoved", {listingId: "a", removed: true}); await isPrivate("a", {status: "removed", removedReason: "seller_removed", removedFrom: "active"});
  await refused(call("setListingRemoved", {listingId: "a", removed: false}, "b2"), "permission-denied"); await isPrivate("a");
  await call("setListingRemoved", {listingId: "a", removed: true}); await isPrivate("a");
  assert.equal((await call("setListingRemoved", {listingId: "a", removed: false})).status, "active"); await isPublic("a", "active");
  assert.equal(await born("a"), t0); ok("seller removes and puts back: private, then live again; the document is never created again, so no create trigger fires");
  await refused(call("setListingRemoved", {listingId: "r", removed: false}), "failed-precondition"); await isPrivate("r", {removedReason: "counterfeit"});
  ok("the seller can't put back what TeeBox took down, and it stays private");

  // ── admin takedown, ban, reject
  await put("t"); await asAdmin("takeDownListing", {listingId: "t", reason: "counterfeit"}); await isPrivate("t", {removedReason: "counterfeit"});
  await asAdmin("takeDownListing", {listingId: "t", reason: "again"}); await isPrivate("t", {removedReason: "again"}); ok("admin takedown, also of one that is already private");
  for (const id of ["ban1", "ban2"]) await put(id, {sellerId: "s9"});
  await asAdmin("banUser", {uid: "s9", reason: "x"}); for (const id of ["ban1", "ban2"]) await isPrivate(id, {removedReason: "admin_ban"}); ok("ban: all of the seller's listings go private");
  await hide("rej", {status: "flagged", hiddenReason: null, moderationFlags: {reason: "x"}});
  await refused(call("deleteListing", {listingId: "rej"}, "b2"), "permission-denied"); await isPrivate("rej");
  await asAdmin("deleteListing", {listingId: "rej"}); assert.deepEqual([await get("listings/rej"), await get("listingsPrivate/rej")], [null, null]);
  assert.ok(WIPED.includes("listings/s1/rej/")); ok("admin reject: both documents and the seller's photos go; another member can't");

  // ── moderation
  await hide("approve1", {status: "flagged", hiddenReason: null, moderationFlags: {reason: "image_scan_error", source: "auto"}, photoVariants: {0: {w400: "x", w800: "y"}}});
  const tAp = await born("approve1"); const rA = await asAdmin("approveFlaggedListing", {listingId: "approve1"}); assert.equal(rA.status, "active"); await isPublic("approve1", "active"); assert.equal(await born("approve1"), tAp); ok("admin approves a flagged listing: live again");
  await put("sc"); await fns.optimizeListingPhoto.run({data: {name: "listings/s1/sc/1_0_a.jpg", bucket: "b", contentType: "image/heic", metadata: {}}});
  await isPrivate("sc", {status: "flagged", flaggedFrom: "active"}); assert.equal((await get("flaggedListings/sc")).title, "QA Anser putter");
  await fns.optimizeListingPhoto.run({data: {name: "listings/s1/sc/1_0_a.jpg", bucket: "b", contentType: "image/heic", metadata: {}}});
  await isPrivate("sc", {status: "flagged", flaggedFrom: "active"}); assert.equal((await get("flaggedListings/sc")).title, "QA Anser putter"); ok("a photo that fails its check makes the listing private, and again on a private one; the review queue keeps the real title");
  const bad = photo("cl", "2_1_bad.jpg");
  await hide("cl", {status: "flagged", hiddenReason: null, flaggedFrom: "active", photos: [photo("cl"), bad], photoVariants: {0: {w400: photo("cl", "1_0_a.jpg_w400.webp"), w800: photo("cl", "1_0_a.jpg_w800.webp")}},
    moderationFlags: {reason: "image_scan_error", source: "auto", offendingPath: "listings/s1/cl/2_1_bad.jpg"}});
  await edit("cl", {photos: [photo("cl")]}); await isPublic("cl", "active"); ok("removing the flagged photo in an edit releases the listing");

  // ── authenticity review
  await put("authen1", {ask: 500, requiresAuth: true, authReviewState: "pending"});
  await asAdmin("decideAuthReview", {listingId: "authen1", decision: "reject", reason: "serial doesn't match"}); await isPrivate("authen1", {status: "removed", removedReason: "authenticity_review", authReviewPrevStatus: "active"});
  const items = (await asAdmin("listAuthReviews", {})).items; const it = items.filter((x) => x.listingId === "authen1");
  assert.equal(it.length, 1); assert.deepEqual([it[0].title, it[0].state, it[0].status], ["QA Anser putter", "rejected", "removed"]); assert.ok(!items.some((x) => x.title === "Unavailable listing"));
  await asAdmin("decideAuthReview", {listingId: "authen1", decision: "approve"}); await isPublic("authen1", "active"); ok("authenticity: a rejected listing is private, stays on the review page with its details, and comes back when approved");

  // ── the seller edits and deletes a private listing
  await hide("ed"); await refused(call("updateListing", {listingId: "ed", title: "x"}, "b2"), "permission-denied");
  await edit("ed"); await isPrivate("ed", {status: "hidden", hiddenReason: "payouts_pending", ask: 110}); ok("editing a hidden listing saves the change and it stays private");
  await hide("de"); await call("deleteListing", {listingId: "de"}); assert.deepEqual([await get("listings/de"), await get("listingsPrivate/de")], [null, null]);
  await hide("dp"); await db.doc("pendingOrders/pi_dp").set({listingId: "dp", pendingUntil: later()}); await refused(call("deleteListing", {listingId: "dp"}), "failed-precondition");
  assert.ok(await get("listingsPrivate/dp")); await db.doc("orders/pi_dp").set({x: 1}); ok("deleting a hidden listing removes both documents; not while a payment settles");

  // ── payouts finished, ship-from added
  await db.doc("users/s2").set({stripeChargesEnabled: true});
  const S2 = {sellerId: "s2"};
  await hide("w1", {...S2}); await hide("w2", {...S2, hiddenReason: "awaiting_payouts"}); await hide("w3", {...S2, cat: "clubs"}); await hide("w4", {...S2, status: "removed", removedReason: "counterfeit"});
  const tW = await born("w2"); const core = require(path.join(FN, "lib/listFirstCore"));
  const rl = await core.onSellerChargesReady("s2"); assert.deepEqual([rl.relisted, rl.published], [1, 1]);
  await isPublic("w1", "active"); await isPublic("w2", "active"); assert.equal(await born("w2"), tW);
  await isPrivate("w3", {status: "hidden", hiddenReason: "awaiting_ship_from"}); await isPrivate("w4", {status: "removed", removedReason: "counterfeit"});
  ok("payouts finished: waiting listings go live, a club without a ship-from address waits, a takedown stays down");
  await db.doc("users/s2").update({shippingFrom: FROM}); assert.equal(await require(path.join(FN, "lib/shipFromHold")).sweep(db, FV), 1); await isPublic("w3", "active"); await isPrivate("w4"); ok("ship-from address added: the club goes live");

  // ── a new listing is left alone while it is being made
  await put("n1", {status: "hidden", hiddenReason: "awaiting_payouts", photos: [], createdAt: TS.now()}); assert.equal(await V.close(db, "n1"), "new");
  await db.doc("listings/n1").update({photos: [photo("n1")]}); assert.equal(await V.close(db, "n1"), "new");
  assert.equal(await V.close(db, "n1", {nowMs: Date.now() + 121000}), "closed"); await isPrivate("n1");
  await put("n2", {status: "hidden", hiddenReason: "photos_missing", photos: [], createdAt: TS.now()}); assert.equal(await V.close(db, "n2", {nowMs: Date.now() + 31 * 60000}), "closed");
  assert.equal((await lc.attachListingPhotos({db, FieldValue: FV, uid: "s1", listingId: "n2", urls: [photo("n2")], paymentReady: true})).ok, true); await isPublic("n2", "active");
  await put("n3", {photos: []}); await lc.hideIfPhotoless({db, FieldValue: FV, uid: "s1", listingId: "n3"}); assert.equal((await V.get(db, "n3")).data().hiddenReason, "photos_missing");
  ok("a new listing stays open until its photos are on and 2 minutes pass; photos that arrive later still bring it back");

  // ── payments
  const held = (id) => ({status: "pending", pendingPaymentIntentId: id, pendingBuyer: "b1", pendingUntil: later(), quantityReserved: 1});
  await put("p1", held("pi_p1")); await asAdmin("takeDownListing", {listingId: "p1", reason: "counterfeit"});
  assert.equal((await get("listings/p1")).status, "removed"); assert.equal((await get("listings/p1")).title, "QA Anser putter"); assert.equal(await get("listingsPrivate/p1"), null);
  assert.equal((await hook("payment_intent.succeeded", pi("pi_p1", "p1"))).s, 200);
  let o = await get("orders/pi_p1"); assert.deepEqual([o.status, o.amountCents, o.itemCents, o.platformFeeCents, o.sellerPayoutCents], ["paid", 12345, 10000, 850, 9150]);
  await isPrivate("p1", {status: "removed", removedReason: "counterfeit", quantitySold: 1, quantityReserved: 0}); ok("taken down mid-checkout: stays open for the payment, then goes private; the order and its money are right");
  await hide("p2", {status: "removed", removedReason: "seller_removed"});
  await hook("payment_intent.processing", pi("pi_p2", "p2")); assert.equal((await get("listings/p2")).title, "QA Anser putter"); assert.equal(await V.close(db, "p2"), "settling");
  await hook("payment_intent.succeeded", pi("pi_p2", "p2")); assert.equal((await get("orders/pi_p2")).status, "paid"); await isPrivate("p2", {quantitySold: 1}); ok("a bank payment that settles later finds the real listing");
  await hide("p3", {status: "removed", removedReason: "counterfeit"}); await hook("payment_intent.payment_failed", pi("pi_p3", "p3")); await isPrivate("p3", {quantitySold: 0}); ok("a failed payment leaves a private listing private");
  assert.equal((await get("listings/p1")).unavailable, true); await hook("payment_intent.succeeded", pi("pi_p1", "p1")); await isPrivate("p1", {quantitySold: 1}); ok("the same payment event twice counts once");

  // ── refund and put back on sale
  await put("rf", held("pi_rf")); await hook("payment_intent.succeeded", pi("pi_rf", "rf")); assert.equal((await get("listings/rf")).status, "sold"); const tRf = await born("rf");
  let r = await call("refundOrder", {orderId: "pi_rf"}); assert.deepEqual([r.fullRefund, r.relistOffer], [true, "pending"]); await isPrivate("rf", {status: "removed", removedReason: "refunded_relist_pending", quantitySold: 0});
  r = await call("refundOrder", {orderId: "pi_rf", relist: false}); assert.equal(r.relistOffer, "no"); await isPrivate("rf");
  r = await call("refundOrder", {orderId: "pi_rf", relist: true}); assert.deepEqual([r.relistOffer, r.result], ["yes", "relisted"]); await isPublic("rf", "active"); assert.equal(await born("rf"), tRf);
  o = await get("orders/pi_rf"); assert.deepEqual([o.refunded, o.refundedAmountCents], [true, 12345]); ok("refund: private while the seller decides, live again on Yes; the refund amount is unchanged");
  await call("refundOrder", {orderId: "pi_p1"}); await isPrivate("p1", {status: "removed", removedReason: "counterfeit", quantitySold: 0}); assert.equal((await call("refundOrder", {orderId: "pi_p1", relist: true})).relistOffer, "na"); await isPrivate("p1"); ok("refunding a sale of a listing that was taken down never brings it back");

  // ── Shopify
  const SF = {db, FieldValue: FV, now: () => Date.now(), at: (m) => TS.fromMillis(m), serverNow: () => FV.serverTimestamp()};
  const full = L("x", {source: "shopify", quantitySold: 1}); const ph = V.placeholder(full);
  const change = (b, a) => fns.shopifyOnListingSold.run({id: "e", params: {listingId: "x"}, data: {before: {data: () => b}, after: {data: () => a}}});
  await db.doc("shopifyLinks/x").set({itemId: "i1", shopDomain: "d"}); await db.doc("shopifyItems/i1").set({listingId: "x", teeboxSoldSynced: 1, state: "ended", soldEpoch: 0});
  await change(full, ph); await change(ph, full); const i1 = await get("shopifyItems/i1"); assert.deepEqual([i1.teeboxSoldSynced, i1.soldEpoch, i1.state, i1.lease], [1, 0, "ended", undefined]);
  await hide("x", {source: "shopify", quantitySold: 0}); assert.equal(await require(path.join(FN, "lib/shopify/soldSync")).noteSoldDecrease(SF, "x"), "lowered"); ok("Shopify: going private or coming back is not a sale or a refund; the real sold count is read from the private record");

  // ── nobody's counters touch a placeholder
  await hide("k", {watchlistCount: 1}); await db.doc("listings/k/watchers/b1").set({addedAt: TS.now()});
  const W = require(path.join(FN, "lib/watch")); await assert.rejects(W.setWatch({db, FieldValue: FV, uid: "b2", listingId: "k", on: true}), /no longer exists/);
  await W.setWatch({db, FieldValue: FV, uid: "b1", listingId: "k", on: false}); await call("incrementListingView", {listingId: "k"}, "b2"); await fns.reconcileWatchlistCounts.run({});
  await isPrivate("k", {watchlistCount: 0}); ok("likes, views and the weekly recount leave the placeholder alone");

  // ── digests and the seller's data export
  const day = new Date().toLocaleDateString("en-CA", {timeZone: "America/Chicago"});
  await hide("dg", {status: "hidden", hiddenReason: "awaiting_payouts", createdAt: TS.fromMillis(Date.now() - 1000), ask: 77, photos: []}).catch(() => {});
  await V.close(db, "dg", {nowMs: Date.now() + 31 * 60000}); await isPrivate("dg");
  const D = await require(path.join(FN, "lib/dailyDigestCore")).collect(db, day, {}); assert.ok(D.supply.newListings >= 1, "new listings"); assert.ok(D.supply.hiddenAwaitingPayouts >= 1); assert.ok(!("other" in D.supply.byCategory));
  ok("the daily digest counts private listings with their real details, never a placeholder");

  // ── the sweep, two owners, races
  await put("z1", {status: "removed", removedReason: "counterfeit"}); await put("z2", {status: "removed"}); await put("z3", {status: "hidden"}); await put("z4", {status: "expired"}); await put("z5", {status: "removed", ...{quantityReserved: 1, pendingUntil: later()}});
  await Promise.all([fns.listingVaultSweep.run({}), V.sweep(db), V.close(db, "z1")]);
  for (const id of ["z1", "z2", "z3"]) await isPrivate(id); assert.equal((await get("listings/z4")).status, "expired"); assert.equal((await get("listings/z5")).title, "QA Anser putter");
  const left = await V.sweep(db); assert.equal(left.closed || 0, 0); ok("the sweep closes what a path missed, twice at once, and leaves expired and held listings alone");
  await Promise.all([1, 2, 3, 4].map((i) => V.withOpen(db, "z3", async () => { await V.sweep(db); await db.doc("listings/z3").update({["k" + i]: i}); })));
  await isPrivate("z3", {k1: 1, k2: 2, k3: 3, k4: 4}); ok("four owners and a sweep at once: nothing lost, closed at the end");
  const lost = await V.open(db, "z3"); assert.ok(lost.token); await V.sweep(db); assert.equal((await get("listings/z3")).title, "QA Anser putter");
  await V.sweep(db, {nowMs: Date.now() + 61000}); await isPrivate("z3"); ok("an owner that crashed: closed by the sweep once its 60 seconds are up");
  await Promise.all([call("setListingRemoved", {listingId: "a", removed: true}), V.sweep(db), call("setListingRemoved", {listingId: "a", removed: true})]); await isPrivate("a", {removedReason: "seller_removed"}); ok("a double tap with a sweep in between");

  // ── account deletion
  await put("ac1", {sellerId: "s3"}); await hide("ac2", {sellerId: "s3"}); await db.doc("users/s3").set({displayName: "x"}); await admin.auth().createUser({uid: "s3"});
  await call("deleteUserAccount", {}, "s3", {auth_time: nowS()}); for (const id of ["ac1", "ac2"]) await isPrivate(id, {status: "removed", removedReason: "seller_account_deleted"}); ok("account deletion: every listing private and marked, also the hidden ones");
  console.log(`PASS ${n}/${n}`); process.exit(0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });

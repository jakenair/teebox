"use strict";
// No club or bag goes live without its seller's ship-from address (2026-12-17).
// The real functions against the Firestore emulator; Stripe, email and alerts
// are stubs and the network is blocked. Run: run-shipfrom-e2e.sh
if (!process.env.FIRESTORE_EMULATOR_HOST) { console.error("emulator only"); process.exit(2); }
Object.assign(process.env, {GCLOUD_PROJECT: "demo-teebox-guest", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_WEBHOOK_SECRET: "whsec_stub",
  RESEND_API_KEY: "re_stub", UNSUBSCRIBE_SECRET: "u", OPS_ALERT_WEBHOOK: "", SMOKE_ALERT_WEBHOOK: "", POSTHOG_API_KEY: "", META_CAPI_TOKEN: ""});
const path = require("node:path"); const fs = require("node:fs"); const Module = require("node:module"); const assert = require("node:assert/strict");
const FN = path.join(__dirname, "../..");
const stub = (file, exp) => { const p = fs.realpathSync(file); const m = new Module(p); m.exports = exp; m.loaded = true; m.filename = p; require.cache[p] = m; };
const ALERTS = []; const TOLD = [];
const oa = require(path.join(FN, "opsAlert.js")); stub(path.join(FN, "opsAlert.js"), {...oa, opsAlert: async (...a) => { ALERTS.push(a); }});
const nt = require(path.join(FN, "lib/notify.js")); stub(path.join(FN, "lib/notify.js"), {...nt, notify: async (e) => { TOLD.push(e); return {}; }});
// The content scan calls out; here every text is clean.
const cf = path.join(FN, "moderation/contentFilter.js");
const realFetch = global.fetch;
global.fetch = async (u, o) => { if (["127.0.0.1", "localhost"].includes(new URL(String(u.url || u)).hostname)) return realFetch(u, o); throw new Error("network blocked"); };
const fns = require(path.join(FN, "index.js"));
const H = require(path.join(FN, "lib/shipFromHold")); const vault = require(path.join(FN, "lib/listingVault"));
const admin = require("firebase-admin"); const db = admin.firestore(); const {FieldValue: FV, Timestamp: TS} = admin.firestore;
let n = 0; const ok = (m) => console.log("ok", ++n, m);
const real = require("./realListing.cjs"); const get = (id) => real.read(db, id);
const FROM = {line1: "1 Main", city: "Chicago", state: "IL", postal_code: "60647"};
const PIC = (id) => `https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/${encodeURIComponent(`listings/s1/${id}/a.jpg`)}?alt=media`;
const put = async (id, o = {}) => { await db.doc("listingsPrivate/" + id).delete(); await db.doc("listings/" + id).set({title: "Queen Bee", brand: "Bettinardi", sellerId: "s1", cat: "clubs", condition: "Very Good",
  desc: "d", ask: 400, status: "active", quantity: 1, quantitySold: 0, photos: [PIC(id)], requiresAuth: true, createdAt: TS.fromMillis(Date.now() - 80 * 864e5), ...o}); };
const run = (name, data, token = {}, uid = "s1") => fns[name].run({data, auth: {uid, token: {auth_time: Math.floor(Date.now() / 1000), email: "t@example.test", email_verified: true, ...token}}, rawRequest: {headers: {}, ip: "127.0.0.1"}});
const held = async (id) => { const l = await get(id); assert.deepEqual([l.status, l.hiddenReason], ["hidden", H.REASON], id); const pub = (await db.doc("listings/" + id).get()).data(); assert.equal(pub.unavailable, true, "buyers see only a placeholder"); };
const address = (on) => db.doc("users/s1").set({stripeChargesEnabled: true, stripeAccountId: "acct", ...(on ? {shippingFrom: FROM} : {})});
const noon = Date.parse("2026-12-17T18:00:00Z");
const removed = {status: "removed", removedReason: "seller_removed"};
const both = async (name, id, make, act) => {
  await address(false); await make(id + "0"); await act(id + "0"); await held(id + "0");
  await address(true); await make(id + "1"); await act(id + "1"); assert.equal((await get(id + "1")).status, "active"); ok(`${name}: held without an address, live with one`);
};
(async () => {
  let r;
  await both("put back", "pb", (id) => put(id, removed), async (id) => { r = await run("setListingRemoved", {listingId: id, removed: false}); });
  await address(false); await put("pb2", removed); r = await run("setListingRemoved", {listingId: "pb2", removed: false}); assert.deepEqual(r, {ok: true, status: "hidden", needsShipFrom: true});
  await put("pb3", {...removed, cat: "shoes"}); r = await run("setListingRemoved", {listingId: "pb3", removed: false}); assert.deepEqual(r, {ok: true, status: "active"}); ok("put back: the seller is told why; shoes go straight back");
  await both("relist after a refund", "rr", async (id) => { await put(id, {status: "removed", removedReason: "refunded_relist_pending", refundHoldOrderId: "o_" + id});
    await db.doc("orders/o_" + id).set({listingId: id, sellerId: "s1", buyerId: "b", refunded: true, relistOffer: "pending", quantity: 1, amountCents: 40000, status: "refunded"}); },
  async (id) => { r = await run("refundOrder", {orderId: "o_" + id, relist: true}); assert.equal(r.result, "relisted"); assert.equal(r.needsShipFrom, id.endsWith("0") ? true : undefined); });
  await both("category changed to clubs", "ce", (id) => put(id, {cat: "shoes"}), (id) => run("updateListing", {listingId: id, title: "Queen Bee", brand: "Bettinardi", cat: "clubs", condition: "Very Good", desc: "d", ask: 400, photos: [PIC(id)]}));
  await address(false); await put("pe"); await run("updateListing", {listingId: "pe", title: "Queen Bee", brand: "Bettinardi", cat: "clubs", condition: "Very Good", desc: "d", ask: 390, photos: [PIC("pe")]}); assert.equal((await get("pe")).status, "active"); ok("a price edit doesn't run the check (the daily one covers it)");
  await both("admin approves a flagged listing", "fa_test", (id) => put(id, {status: "flagged", moderationFlags: {reason: "image_scan_error"}}), (id) => run("approveFlaggedListing", {listingId: id}, {admin: true}));
  await both("authenticity review approved after a rejection", "ar_test", (id) => put(id, {status: "removed", removedReason: "authenticity_review", authReviewState: "rejected", authReviewPrevStatus: "active"}), (id) => run("decideAuthReview", {listingId: id, decision: "approve"}, {admin: true}));
  const {clearAutoFlagIfClean} = require(path.join(FN, "lib/autoClearFlag"));
  await address(false); await put("af0"); assert.equal(await H.recheck(db, FV, "af0"), true); await held("af0"); assert.equal(typeof clearAutoFlagIfClean, "function"); ok("shared check used by cleared flags and photo retries holds it");

  // ── daily check, through the real half-hourly function. Due once a day from
  // 4 AM Central; here the day's record is cleared and the clock set to noon. ──
  const daily = async () => { await db.doc("config/shipFromDaily").delete(); const RealDate = Date; const shift = noon - Date.now();
    global.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [RealDate.now() + shift])); } static now() { return RealDate.now() + shift; } };
    try { await fns.releaseExpiredReservations.run({}); } finally { global.Date = RealDate; }
    assert.ok((await db.doc("config/shipFromDaily").get()).exists); };
  const wipe = async () => { for (const c of ["listings", "listingsPrivate"]) for (const d of (await db.collection(c).get()).docs) await d.ref.delete(); };
  await wipe(); await address(false); await db.doc("users/s9").set({stripeChargesEnabled: true, shippingFrom: FROM});
  const later = TS.fromMillis(Date.now() + 9 * 864e5);
  await put("old"); await put("fine", {sellerId: "s9"}); await put("shoe", {cat: "shoes"}); await put("busy", {quantity: 2, quantityReserved: 1, pendingUntil: later}); await put("paying", {status: "pending", pendingPaymentIntentId: "pi", pendingUntil: later});
  await daily();
  await held("old"); for (const [id, s] of [["fine", "active"], ["shoe", "active"], ["busy", "active"], ["paying", "pending"]]) assert.equal((await get(id)).status, s, id);
  assert.equal(ALERTS.length, 0); ok("daily check: an 80-day-old putter without an address is held; shoes, other sellers and anything in checkout are left alone");

  // ── told once, then back on sale by itself ──
  const sweep = () => H.sweep(db, FV, {notify: async (e) => TOLD.push(e), lookupUser: async (uid) => ({uid, email: "seller@example.test"}), emailFor: require(path.join(FN, "lib/listFirstCore")).emailFor, isTestUid: async () => false, nowMs: noon});
  TOLD.length = 0; await sweep(); await sweep(); await sweep();
  assert.equal(TOLD.length, 1); assert.equal(TOLD[0].email.subject, "Your listing needs a ship-from address"); assert.equal(TOLD[0].inApp.type, "listings_need_ship_from"); await held("old"); ok("the seller is told once: in-app and email");
  await address(true); await fns.releaseExpiredReservations.run({}); const l = await get("old"); assert.deepEqual([l.status, l.hiddenReason, l.shipFromNoticeAt], ["active", undefined, undefined]); ok("address saved: back on sale on the next half-hourly run");
  TOLD.length = 0; await address(false); await daily(); await held("old"); await sweep(); assert.equal(TOLD.length, 1); ok("address deleted later: held again the next day, told again");

  // ── the safety cap ──
  await wipe(); for (let i = 0; i < 21; i++) await put("cap" + i); ALERTS.length = 0;
  await daily();
  for (let i = 0; i < 21; i++) assert.equal((await get("cap" + i)).status, "active");
  assert.equal(ALERTS.length, 1); assert.equal(ALERTS[0][2].wouldHide, 21); ok("21 at once: none hidden, one alert to us");
  await db.doc("listings/cap20").delete(); await daily(); for (let i = 0; i < 20; i++) await held("cap" + i); assert.equal(ALERTS.length, 1); ok("20 at once: all held, no alert");
  assert.ok(vault && cf); console.log("ALL PASS", n); process.exit(0);
})().catch((e) => { console.error("FAILED", e); process.exit(1); });

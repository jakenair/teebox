"use strict";
// setListingRemoved against the Firestore emulator. Run: run-remove-e2e.sh
if (!process.env.FIRESTORE_EMULATOR_HOST) { console.error("emulator only"); process.exit(2); }
const path = require("node:path"); const assert = require("node:assert/strict"); const Module = require("node:module");
const req = Module.createRequire(path.join(__dirname, "../../index.js"));
const admin = req("firebase-admin"); admin.initializeApp({projectId: "demo-teebox-guest"});
const {setListingRemoved} = req("./setListingRemoved"); const db = admin.firestore(); const TS = admin.firestore.Timestamp;
let n = 0; const ok = (m) => console.log("ok", ++n, m);
const call = (id, removed, uid = "s1") => setListingRemoved.run({data: {listingId: id, removed}, auth: uid ? {uid, token: {}} : undefined, rawRequest: {}});
const put = (id, o = {}) => db.doc("listings/" + id).set({title: "Wedge", sellerId: "s1", ask: 100, status: "active", quantity: 1, quantitySold: 0, photos: ["p"], desc: "d", ...o});
const real = require("./realListing.cjs");
const get = (id) => real.read(db, id);
const refused = async (p, reason) => { try { await p; } catch (e) { assert.equal((e.details && e.details.reason) || e.code, reason, e.message); return; } assert.fail("expected " + reason); };
const later = TS.fromMillis(Date.now() + 9e5); const past = TS.fromMillis(Date.now() - 1000);
const gone = {status: "removed", removedReason: "seller_removed"};
(async () => {
  await db.doc("users/s1").set({stripeChargesEnabled: true}); await db.doc("users/s2").set({stripeChargesEnabled: false});
  await db.doc("users/s3").set({stripeChargesEnabled: true, banned: true}); await db.doc("users/s4").set({stripeChargesEnabled: true, suspendedUntil: later});
  await put("a"); await call("a", true); let l = await get("a");
  assert.deepEqual([l.status, l.removedReason, l.photos, l.desc, l.ask], ["removed", "seller_removed", ["p"], "d", 100]); ok("remove: off sale, everything kept");
  await call("a", true); ok("remove twice: no error");
  await call("a", false); l = await get("a"); assert.deepEqual([l.status, l.removedReason, l.removedAt], ["active", undefined, undefined]); ok("put back: live again, markers cleared");
  await put("b", {status: "pending", pendingPaymentIntentId: "pi", pendingUntil: later, quantityReserved: 1});
  await refused(call("b", true), "in_checkout"); assert.equal((await get("b")).status, "pending"); ok("blocked during a checkout, listing unchanged");
  await put("m", {quantity: 3, quantityReserved: 1, pendingUntil: later}); await refused(call("m", true), "in_checkout"); ok("blocked: one of several units is held");
  await put("c", {status: "pending", pendingPaymentIntentId: "pi", pendingUntil: past}); await call("c", true); assert.equal((await get("c")).status, "removed"); ok("a lapsed checkout doesn't block");
  await put("d"); await db.doc("pendingOrders/pi_d").set({listingId: "d", pendingUntil: later}); await refused(call("d", true), "payment_processing"); ok("blocked while a bank payment settles");
  await db.doc("orders/pi_d").set({x: 1}); await call("d", true); ok("a settled payment no longer blocks");
  await put("e", {status: "sold"}); await refused(call("e", true), "sold"); ok("sold refused");
  for (const [st, extra] of [["hidden", {hiddenReason: "awaiting_ship_from"}], ["flagged", {moderationFlags: {reason: "x"}}], ["expired", {}]]) {
    await put("h", {status: st, ...extra}); await call("h", true); l = await get("h"); assert.deepEqual([l.status, l.removedFrom], ["removed", st]);
    assert.equal((await call("h", false)).status, st); l = await get("h"); assert.deepEqual([l.status, l.removedFrom, l.removedReason], [st, undefined, undefined]);
  } ok("hidden, flagged, expired: removed, then back as they were, not live");
  await put("hp", {status: "hidden", hiddenReason: "awaiting_payouts"}); await call("hp", true); assert.equal((await call("hp", false)).status, "active"); assert.equal((await get("hp")).hiddenReason, undefined); ok("hidden for payouts that are set up now: goes live");
  await put("fc", {status: "flagged", moderationFlags: {reason: "x"}}); await call("fc", true); await real.update(db, "fc", {moderationFlags: admin.firestore.FieldValue.delete()}); assert.equal((await call("fc", false)).status, "active"); ok("flag cleared while removed: goes live");
  await put("wd", {status: "weird"}); await refused(call("wd", true), "bad_status"); ok("unknown status refused");
  for (const r of ["admin_takedown", "admin_ban", "seller_sold_elsewhere", undefined]) { await put("t", {status: "removed", ...(r ? {removedReason: r} : {})}); await refused(call("t", false), "not_seller_removed"); } ok("admin takedown, ban and eBay sale can't be put back");
  await put("r", {...gone, authReviewState: "rejected"}); await refused(call("r", false), "auth_rejected"); ok("failed authenticity review can't be put back");
  await put("n", {...gone, photos: []}); await refused(call("n", false), "no_photos"); ok("no photos can't be put back");
  await put("u2", {...gone, sellerId: "s2"}); await refused(call("u2", false, "s2"), "payouts"); ok("needs payouts to put back");
  for (const u of ["s3", "s4"]) { await put("u3", {...gone, sellerId: u}); await refused(call("u3", false, u), "permission-denied"); } ok("banned or suspended seller can't put back");
  await refused(call("a", true, "s2"), "permission-denied"); await refused(call("a", true, null), "unauthenticated"); await refused(call("zz", true), "not-found"); await refused(call("a", "yes"), "invalid-argument"); ok("someone else's listing, signed out, missing, bad input");
  console.log("ALL PASS", n); process.exit(0);
})().catch((e) => { console.error("FAILED", e); process.exit(1); });

// Emulator test for functions/baygolfGuard.js (zero-displacement guard).
// FIRESTORE_EMULATOR_HOST=127.0.0.1:8091 node scripts/test-baygolf-guard-emulator.cjs
"use strict";
const assert = require("assert");
if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("emulator only");
const admin = require("../functions/node_modules/firebase-admin");
admin.initializeApp({projectId: "demo-guard"});
const db = admin.firestore();
const {Timestamp} = admin.firestore;
const g = require("../functions/baygolfGuard.js");
const BG = "lH4T9H5Ox2ep4mEMmMsSC40f5HS2";
const LEDGER = "bulkUploads/admin_baygolf_ebay_20261208/rows";
const T0 = Date.parse("2026-10-01T00:00:00Z");
const photo = ["https://x/p.jpg"];

async function wipe() {
  for (const c of ["listings", "baygolfStaging", "baygolfGuardLog", "opsFlags"]) {
    const s = await db.collection(c).get();
    for (const d of s.docs) await d.ref.delete();
  }
  const s = await db.collection(LEDGER).get();
  for (const d of s.docs) await d.ref.delete();
}
async function put(id, sellerId, minute, extra = {}) {
  await db.doc(`listings/${id}`).set({sellerId, status: "active", photos: photo, title: id,
    createdAt: Timestamp.fromMillis(T0 + minute * 60e3), ...extra});
}

(async () => {
  await wipe();
  // 100 other sellers' listings (oldest), 95 imported Bay Golf, 3 of Matt's own (not imported), 2 hidden.
  for (let i = 0; i < 100; i++) await put(`o${i}`, `seller${i % 7}`, i);
  for (let i = 0; i < 95; i++) {
    await put(`bg${i}`, BG, 1000 + i);
    await db.doc(`${LEDGER}/item${i}`).set({item: `item${i}`, listingId: `bg${i}`, stage: "live", location: "listings"});
  }
  for (let i = 0; i < 3; i++) await put(`own${i}`, BG, 500 + i);
  await put("h0", "sellerX", 2000, {status: "hidden"});
  await put("h1", "sellerY", 2001, {status: "hidden"});
  // 200 docs exactly: nothing displaced.
  let r = await g._runGuard(db, {trigger: "t1"});
  assert.equal(r.displacedBefore, 0); assert.equal(r.unpublished.length, 0);

  // Other sellers list 4 new items -> 4 oldest others fall out -> 4 oldest IMPORTED Bay Golf go to staging.
  for (let i = 0; i < 4; i++) await put(`n${i}`, "seller9", 3000 + i);
  r = await g._runGuard(db, {trigger: "t2"});
  assert.equal(r.displacedBefore, 4);
  assert.equal(r.displacedAfter, 0);
  assert.deepEqual(r.unpublished.map((x) => x.listingId), ["bg0", "bg1", "bg2", "bg3"]);
  for (let i = 0; i < 4; i++) {
    assert.equal((await db.doc(`listings/bg${i}`).get()).exists, false);
    const s = (await db.doc(`baygolfStaging/bg${i}`).get()).data();
    assert.equal(s.status, "hidden"); assert.equal(s.hiddenReason, "displacement_guard"); assert.equal(s.title, `bg${i}`);
    assert.equal((await db.doc(`${LEDGER}/item${i}`).get()).get("stage"), "photos");
  }
  for (let i = 0; i < 3; i++) assert.equal((await db.doc(`listings/own${i}`).get()).exists, true, "Matt's own listings untouched");
  assert.equal((await db.collection("baygolfGuardLog").get()).size, 4);

  // A sold Bay Golf listing is never pulled: mark bg4 sold, add 1 more -> bg5 goes instead.
  await db.doc("listings/bg4").update({quantitySold: 1});
  await put("n4", "seller9", 3010);
  r = await g._runGuard(db, {trigger: "t3"});
  assert.deepEqual(r.unpublished.map((x) => x.listingId), ["bg5"]);

  // A hidden doc entering the window also counts (hidden docs take slots).
  await put("h2", "sellerZ", 3020, {status: "hidden"});
  r = await g._runGuard(db, {trigger: "t4"});
  assert.equal(r.unpublished.length, 1); assert.equal(r.displacedAfter, 0);

  // Concurrent runs (two creates at once) don't over-unpublish.
  await put("n5", "seller9", 3030); await put("n6", "seller9", 3031);
  const [a, b] = await Promise.all([g._runGuard(db, {trigger: "c1"}), g._runGuard(db, {trigger: "c2"})]);
  assert.equal(a.unpublished.length + b.unpublished.length, 2, "exactly one Bay Golf listing per displaced listing");

  // Off switch.
  await db.doc("opsFlags/baygolfGuard").set({enabled: false});
  await put("n7", "seller9", 3040);
  r = await g._runGuard(db, {trigger: "off"});
  assert.equal(r.skipped, "disabled");
  await db.doc("opsFlags/baygolfGuard").set({enabled: true});
  r = await g._runGuard(db, {trigger: "on"});
  assert.equal(r.unpublished.length, 1);

  // Final invariant: every other seller's active listing is inside the newest 200.
  assert.equal((await g._displaced(db)).count, 0);
  console.log("baygolf guard emulator test: all assertions passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

#!/usr/bin/env node
"use strict";
// Fill the Seller API SANDBOX with realistic fake sellers and listings, one or
// more in every category. Refuses to run on any project except the sandbox or
// the emulator's demo-teebox.
//
//   FIRESTORE_EMULATOR_HOST=... FIREBASE_AUTH_EMULATOR_HOST=... \
//   FIREBASE_STORAGE_EMULATOR_HOST=... node scripts/seed-sandbox.cjs --project demo-teebox
//   node scripts/seed-sandbox.cjs --project <sandbox project id>
//   ... --clear     remove everything this script created, and nothing else
//
// Safe to re-run: fixed ids, so it resets the same records. Listings go through
// listingSchema (the same validation and document the API writes). Every
// record is marked; sellers use @example.test addresses that can't receive mail.

const {SANDBOX_PROJECT} = require("../lib/sellerApiConfig");
const DEMO = "demo-teebox";

/** Pure: may the seed run? @return {string|null} why not, or null */
function refuse(project, env) {
  if (project !== DEMO && project !== SANDBOX_PROJECT) return `refusing: project must be ${DEMO} or ${SANDBOX_PROJECT}`;
  const ids = [env.GCLOUD_PROJECT, env.GOOGLE_CLOUD_PROJECT].filter(Boolean);
  try { const p = JSON.parse(env.FIREBASE_CONFIG || "{}").projectId; if (p) ids.push(p); } catch (_e) { /* not JSON */ }
  if (ids.some((p) => p !== project)) return "refusing: the environment names a different project";
  const hosts = ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST"];
  if (project === DEMO && !hosts.every((h) => env[h])) return `refusing: ${DEMO} only runs against the Firestore, Auth and Storage emulators`;
  if (project !== DEMO && hosts.some((h) => env[h])) return "refusing: emulator variables are set for a real project";
  return null;
}

const SELLERS = [
  {id: "sbseller-ready", name: "Fairway Finds", ready: true},
  {id: "sbseller-shop", name: "Back Nine Golf Shop", ready: true, approved: true},
  {id: "sbseller-nopayouts", name: "New Seller", ready: false},
];

// category, title, brand, condition, price, specs, {quantity, status, seller, cat}
const ITEMS = [
  ["driver", "TaylorMade Qi10 Driver 10.5 Stiff", "TaylorMade", "Very Good", 279.99, {model: "Qi10", shaftBrand: "Fujikura", shaftModel: "Ventus Blue 60"}],
  ["driver", "Callaway Paradym Ai Smoke Max", "Callaway", "Like New", 329, {model: "Paradym Ai Smoke Max"}],
  ["fairway", "Titleist TSR2 3 Wood", "Titleist", "Good", 159.5, {model: "TSR2"}],
  ["hybrid", "Ping G430 Hybrid", "Ping", "Very Good", 139, {model: "G430"}, {status: "sold"}],
  ["iron-set", "Mizuno Pro 245 Iron Set", "Mizuno", "Like New", 749, {model: "Pro 245"}],
  ["single-iron", "Srixon ZX5 Mk II Single Iron", "Srixon", "Good", 69, {model: "ZX5 Mk II"}],
  ["wedge", "Titleist Vokey SM9 Wedge", "Titleist", "Good", 89, {model: "Vokey SM9"}, {quantity: 3, sold: 1}],
  ["wedge", "Cleveland RTX 6 Zipcore Wedge", "Cleveland", "Fair", 45, {model: "RTX 6 Zipcore"}, {status: "expired"}],
  ["putter", "Odyssey Ai-One Seven Putter", "Odyssey", "Very Good", 189, {model: "Ai-One Seven"}],
  ["shaft", "Project X HZRDUS Smoke Shaft", "Project X", "Like New", 119, {model: "HZRDUS Smoke", weight: "60g"}],
  ["balls", "Titleist Pro V1 Practice Balls", "Titleist", "New with Tags", 42, {model: "Pro V1"}, {quantity: 12}],
  ["bag", "Sun Mountain 4.5LS Stand Bag", "Sun Mountain", "Very Good", 145, {model: "4.5LS"}],
  ["apparel", "Peter Millar Performance Polo", "Peter Millar", "New with Tags", 48, {}, {quantity: 4}],
  ["shoes", "FootJoy Premiere Series Golf Shoes", "FootJoy", "Like New", 85, {model: "Premiere Series"}],
  ["headcover", "Blue Tartan Driver Headcover", "Unbranded", "New with Tags", 28, {}, {quantity: 6}],
  ["accessories", "Bushnell Tour V5 Rangefinder", "Bushnell", "Good", 169, {itemType: "Rangefinder"}],
  ["other", "Vintage Course Scorecard Set", "Unbranded", "Good", 20, {}, {cat: "accessories"}],
  ["putter", "Scotty Cameron Special Select Newport", "Scotty Cameron", "Very Good", 259, {model: "Special Select Newport"}, {seller: "sbseller-nopayouts"}],
];

/** Pure: the listing documents, validated by the same code the API uses. */
function buildListings({FieldValue, Timestamp, nowMs, bucket}) {
  const schema = require("../lib/listingSchema");
  return ITEMS.map(([category, title, brand, condition, price, specs, o = {}], i) => {
    const id = `sandbox${String(i + 1).padStart(3, "0")}`;
    const seller = SELLERS.find((s) => s.id === (o.seller || (i % 2 ? "sbseller-shop" : "sbseller-ready")));
    const filled = {...specs};
    for (const f of schema.SPECS.categories[category].fields) {
      if (f.req && filled[f.k] === undefined) {
        const opts = f.options || [];
        filled[f.k] = opts[Math.min(1, opts.length - 1)];
      }
    }
    const photoCount = price >= schema.HIGH_VALUE ? 4 : 2;
    const v = schema.validateListingInput({title, brand, category, cat: o.cat, condition, price, quantity: o.quantity || 1,
      description: "Sandbox listing. Not a real item.", specs: filled, photoCount});
    if (!v.ok) throw new Error(`${id} ${title}: ${JSON.stringify(v.errors)}`);
    const doc = schema.buildListingDoc(v.value, {uid: seller.id, source: "api", FieldValue, Timestamp, nowMs, paymentReady: seller.ready});
    const failed = schema.rulesCreateCheck(doc);
    if (failed.length) throw new Error(`${id}: ${failed.join(", ")}`);
    const at = Timestamp.fromMillis(nowMs - (ITEMS.length - i) * 3600e3);
    Object.assign(doc, {createdAt: at, updatedAt: at, sandboxSeed: true,
      photos: Array.from({length: photoCount}, (_, n) =>
        `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(`listings/${seller.id}/${id}/seed_${n}_.jpg`)}?alt=media&token=seed`)});
    if (o.sold) doc.quantitySold = o.sold;
    if (o.status) doc.status = o.status;
    if (o.status === "sold") { doc.soldAt = at; doc.quantitySold = doc.quantity; }
    return {id, doc};
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const pi = argv.indexOf("--project");
  const project = pi >= 0 ? argv[pi + 1] : "";
  const why = refuse(project, process.env);
  if (why) { console.error(why); process.exit(2); }
  process.env.GCLOUD_PROJECT = project; // listingSchema accepts this project's bucket
  const admin = require("firebase-admin");
  admin.initializeApp({projectId: project});
  const db = admin.firestore();
  const {FieldValue, Timestamp} = admin.firestore;
  const listings = buildListings({FieldValue, Timestamp, nowMs: Date.now(), bucket: `${project}.firebasestorage.app`});

  if (argv.includes("--clear")) {
    let n = 0;
    const mine = await db.collection("listings").where("sandboxSeed", "==", true).get();
    for (const d of mine.docs) { await d.ref.delete(); n++; }
    for (const s of SELLERS) {
      await admin.storage().bucket(`${project}.firebasestorage.app`).deleteFiles({prefix: `listings/${s.id}/sandbox`});
    }
    for (const s of SELLERS) {
      await db.doc(`users/${s.id}`).delete();
      await admin.auth().deleteUser(s.id).catch((e) => { if (e.code !== "auth/user-not-found") throw e; });
    }
    console.log(`cleared ${n} listings, ${SELLERS.length} sellers`);
    return;
  }
  for (const s of SELLERS) {
    const props = {email: `${s.id}@example.test`, emailVerified: true, displayName: s.name};
    try { await admin.auth().updateUser(s.id, props); } catch (e) {
      if (e.code !== "auth/user-not-found") throw e;
      await admin.auth().createUser({uid: s.id, ...props}); // no password: nobody can sign in
    }
    await db.doc(`users/${s.id}`).set({displayName: s.name, isTestAccount: true, sandboxSeed: true,
      sellerVerified: true, sellerAge18At: FieldValue.serverTimestamp(), sellerTermsVersion: require("../lib/sellerConsent").SELLER_TERMS_VERSION,
      stripeChargesEnabled: s.ready, ...(s.approved ? {integrationsApproved: true} : {})});
  }
  // Real (plain) photo files, so every photo URL the API returns works.
  const sharp = require("sharp");
  const bucket = admin.storage().bucket(`${project}.firebasestorage.app`);
  const jpg = await sharp({create: {width: 1200, height: 1200, channels: 3, background: "#2d5e36"}}).jpeg().toBuffer();
  let files = 0;
  for (const l of listings) {
    for (const u of l.doc.photos) {
      await bucket.file(decodeURIComponent(u.match(/\/o\/([^?]+)/)[1])).save(jpg, {resumable: false,
        metadata: {contentType: "image/jpeg", metadata: {firebaseStorageDownloadTokens: "seed", optimized: "true"}}});
      files++;
    }
  }
  const b = db.batch();
  for (const l of listings) b.set(db.doc(`listings/${l.id}`), l.doc);
  await b.commit();
  const byCat = {};
  for (const l of listings) byCat[l.doc.specCategory] = (byCat[l.doc.specCategory] || 0) + 1;
  console.log(`seeded ${project}: ${SELLERS.length} sellers, ${listings.length} listings, ${files} photos`, JSON.stringify(byCat));
}

module.exports = {refuse, buildListings, SELLERS, ITEMS};
if (require.main === module) main().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });

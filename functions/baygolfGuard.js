"use strict";
// Imported-shop zero-displacement guard (Jake 2026-12-08: "no seller loses visibility because of Bay Golf. Ever.";
// 2026-12-14: every shop in lib/ebaySource EBAY_SELLERS. Names keep "baygolf" because they are deployed.)
//
// Old iOS builds (before 2.6.8) load the newest 200 listings by createdAt and filter on the device.
// Until 2.6.8 is the main app, every other active/pending listing must stay inside that window.
// If one would fall out, the OLDEST imported listing goes back to its shop's staging collection (every field
// kept, photos stay in Storage). That path writes no notification or email, and nothing listens for
// deletes on listings/. Runs on every listing create and hourly.
// Off switch: opsFlags/baygolfGuard {enabled:false}. Log: baygolfGuardLog/{auto}.

const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");

const {EBAY_SELLERS, ebaySeller, ebaySource} = require("./lib/ebaySource");
const WINDOW = 200;
const MAX_PER_RUN = 25;

// A listing that gives way to everyone else's: anything of Bay Golf's, and the eBay imports of the other shops.
function givesWay(x) {
  const s = ebaySeller(x.sellerId);
  return !!s && (s.guardAll || !!ebaySource(x));
}
function visibleOther(x) {
  return x && !givesWay(x) && (x.status === "active" || x.status === "pending") &&
    Array.isArray(x.photos) && x.photos.length > 0;
}

// Other sellers' listings that the old app's newest-200 window no longer reaches.
async function displaced(db) {
  const win = await db.collection("listings").orderBy("createdAt", "desc").limit(WINDOW).get();
  if (win.size < WINDOW) return {count: 0, ids: [], cutoff: null};
  const cutoff = win.docs[win.size - 1].get("createdAt");
  const inWin = new Set(win.docs.map((d) => d.id));
  const older = await db.collection("listings")
      .where("status", "in", ["active", "pending"]).where("createdAt", "<=", cutoff).get();
  const ids = older.docs.filter((d) => !inWin.has(d.id) && visibleOther(d.data())).map((d) => d.id);
  return {count: ids.length, ids, cutoff};
}

// Oldest live listing that came from an import (never one the shop made by hand, never sold) AND sits
// inside the old app's window (createdAt >= cutoff). Unpublishing one outside the window frees no slot, so
// it would only hide the shop for nothing (12-09: imports can be dated below every other seller's listing).
async function oldestImported(db, cutoff) {
  const live = [];
  for (const seller of EBAY_SELLERS) {
    const snap = await db.collection("listings").where("sellerId", "==", seller.uid)
        .where("status", "==", "active").get();
    for (const doc of snap.docs) if (givesWay(doc.data())) live.push({doc, seller});
  }
  const cut = cutoff && cutoff.toMillis ? cutoff.toMillis() : null;
  const made = ({doc}) => doc.get("createdAt").toMillis();
  const docs = live.filter(({doc}) => !(Number(doc.get("quantitySold")) > 0))
      .filter((x) => cut == null || made(x) >= cut)
      .sort((a, b) => made(a) - made(b));
  for (const {doc, seller} of docs) {
    const row = await db.collection(seller.ledger).where("listingId", "==", doc.id).limit(1).get();
    if (!row.empty) return {doc, seller, row: row.docs[0]};
  }
  return null;
}

async function runGuard(db, {trigger = "manual", FieldValue = admin.firestore.FieldValue} = {}) {
  const flag = (await db.doc("opsFlags/baygolfGuard").get()).data();
  if (flag && flag.enabled === false) return {skipped: "disabled"};
  const out = {trigger, unpublished: [], displacedBefore: 0, displacedAfter: 0, stuck: null};
  let d = await displaced(db);
  out.displacedBefore = d.count;
  for (let i = 0; d.count > 0 && i < MAX_PER_RUN; i++) {
    const pick = await oldestImported(db, d.cutoff);
    if (!pick) { out.stuck = "no imported listing inside the old app's window (other sellers alone fill it)"; break; }
    const lref = pick.doc.ref;
    const moved = await db.runTransaction(async (tx) => {
      const cur = await tx.get(lref);
      if (!cur.exists || cur.get("status") !== "active" || Number(cur.get("quantitySold")) > 0) return false;
      tx.set(db.doc(`${pick.seller.staging}/${lref.id}`), {...cur.data(), status: "hidden", hiddenReason: "displacement_guard",
        hiddenAt: FieldValue.serverTimestamp()});
      tx.delete(lref);
      tx.update(pick.row.ref, {stage: "photos", location: pick.seller.staging, unpublishedAt: FieldValue.serverTimestamp(),
        unpublishedBy: "displacement_guard"});
      return true;
    });
    if (moved) {
      out.unpublished.push({listingId: lref.id, item: pick.row.get("item"), seller: pick.seller.key});
      await db.collection("baygolfGuardLog").add({at: FieldValue.serverTimestamp(), trigger, seller: pick.seller.key, listingId: lref.id,
        item: pick.row.get("item"), displacedIds: d.ids.slice(0, 20)});
    }
    d = await displaced(db);
  }
  out.displacedAfter = d.count;
  if (out.unpublished.length || out.stuck || out.displacedAfter) logger.info("baygolfGuard", out);
  return out;
}

const baygolfGuardOnCreate = onDocumentCreated(
    {document: "listings/{listingId}", region: "us-central1", memory: "256MiB", timeoutSeconds: 120},
    async (event) => {
      if (!admin.apps.length) admin.initializeApp();
      await runGuard(admin.firestore(), {trigger: `create:${event.params.listingId}`});
    });

const baygolfGuardHourly = onSchedule(
    {schedule: "every 60 minutes", region: "us-central1", memory: "256MiB", timeoutSeconds: 300},
    async () => {
      if (!admin.apps.length) admin.initializeApp();
      await runGuard(admin.firestore(), {trigger: "hourly"});
    });

module.exports = {baygolfGuardOnCreate, baygolfGuardHourly, _runGuard: runGuard, _displaced: displaced, _oldestImported: oldestImported};

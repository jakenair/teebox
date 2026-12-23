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
//
// 2026-12-23: this used to load every active listing older than the window, whole, on EVERY new
// listing (about 4,300 documents after the Dec 21 import): the function ran out of its 256 MiB and
// a 72-row upload queued hundreds of runs. Now:
//   - a new listing (recentOnly) reads the newest WINDOW + CREATE_LOOKBACK listings, once. The
//     listings a new one pushes out are the ones just past the window, so that is where it looks.
//   - the hourly run still checks every older listing, a page at a time, keeping only the ids.
// `win` (the window's own documents) is returned so the pick below needs no second read.
const CREATE_LOOKBACK = 25;
const PAGE = 500;
async function displaced(db, {recentOnly = false} = {}) {
  const snap = await db.collection("listings").orderBy("createdAt", "desc").limit(WINDOW + (recentOnly ? CREATE_LOOKBACK : 0)).get();
  const win = snap.docs.slice(0, WINDOW);
  if (win.length < WINDOW) return {count: 0, ids: [], cutoff: null, win};
  const cutoff = win[win.length - 1].get("createdAt");
  if (recentOnly) {
    const ids = snap.docs.slice(WINDOW).filter((d) => visibleOther(d.data())).map((d) => d.id);
    return {count: ids.length, ids, cutoff, win};
  }
  const inWin = new Set(win.map((d) => d.id));
  const ids = [];
  let after = null;
  for (;;) {
    let q = db.collection("listings").where("status", "in", ["active", "pending"]).where("createdAt", "<=", cutoff)
        .orderBy("createdAt").orderBy("__name__").select("sellerId", "status", "photos", "ebaySourceItemId", "createdAt").limit(PAGE);
    if (after) q = q.startAfter(after[0], after[1]);
    const older = await q.get();
    for (const d of older.docs) if (!inWin.has(d.id) && visibleOther(d.data())) ids.push(d.id);
    if (older.size < PAGE) break;
    const last = older.docs[older.size - 1];
    after = [last.get("createdAt"), last.id];
  }
  return {count: ids.length, ids, cutoff, win};
}

// Oldest live listing that came from an import (never one the shop made by hand, never sold) AND sits
// inside the old app's window (createdAt >= cutoff). Unpublishing one outside the window frees no slot, so
// it would only hide the shop for nothing (12-09: imports can be dated below every other seller's listing).
// 2026-12-23: taken from the window's documents (already read) instead of loading every active
// listing of every imported shop: a listing inside the window is, by definition, one of those.
async function oldestImported(db, cutoff, win) {
  const live = [];
  for (const doc of win || []) {
    const x = doc.data();
    const seller = ebaySeller(x.sellerId);
    if (seller && x.status === "active" && givesWay(x)) live.push({doc, seller});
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

async function runGuard(db, {trigger = "manual", FieldValue = admin.firestore.FieldValue, recentOnly = false} = {}) {
  const flag = (await db.doc("opsFlags/baygolfGuard").get()).data();
  if (flag && flag.enabled === false) return {skipped: "disabled"};
  const out = {trigger, unpublished: [], displacedBefore: 0, displacedAfter: 0, stuck: null};
  let d = await displaced(db, {recentOnly});
  out.displacedBefore = d.count;
  for (let i = 0; d.count > 0 && i < MAX_PER_RUN; i++) {
    const pick = await oldestImported(db, d.cutoff, d.win);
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
    d = await displaced(db, {recentOnly});
  }
  out.displacedAfter = d.count;
  if (out.unpublished.length || out.stuck || out.displacedAfter) logger.info("baygolfGuard", out);
  return out;
}

const baygolfGuardOnCreate = onDocumentCreated(
    {document: "listings/{listingId}", region: "us-central1", memory: "256MiB", timeoutSeconds: 120},
    async (event) => {
      if (!admin.apps.length) admin.initializeApp();
      await runGuard(admin.firestore(), {trigger: `create:${event.params.listingId}`, recentOnly: true});
    });

const baygolfGuardHourly = onSchedule(
    {schedule: "every 60 minutes", region: "us-central1", memory: "256MiB", timeoutSeconds: 300},
    async () => {
      if (!admin.apps.length) admin.initializeApp();
      await runGuard(admin.firestore(), {trigger: "hourly"});
    });

module.exports = {baygolfGuardOnCreate, baygolfGuardHourly, _runGuard: runGuard, _displaced: displaced, _oldestImported: oldestImported};

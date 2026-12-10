"use strict";
// Bay Golf zero-displacement guard (Jake 2026-12-08: "no seller loses visibility because of Bay Golf. Ever.")
//
// Old iOS builds (before 2.6.8) load the newest 200 listings by createdAt and filter on the device.
// Until 2.6.8 is the main app, every non-Bay-Golf active/pending listing must stay inside that window.
// If one would fall out, the OLDEST imported Bay Golf listing goes back to baygolfStaging (every field
// kept, photos stay in Storage). That path writes no notification or email, and nothing listens for
// deletes on listings/. Runs on every listing create and hourly.
// Off switch: opsFlags/baygolfGuard {enabled:false}. Log: baygolfGuardLog/{auto}.

const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");

const BG_SELLER = "lH4T9H5Ox2ep4mEMmMsSC40f5HS2";
const LEDGER = "bulkUploads/admin_baygolf_ebay_20261208/rows";
const STAGING = "baygolfStaging";
const WINDOW = 200;
const MAX_PER_RUN = 25;

function visibleOther(x) {
  return x && x.sellerId !== BG_SELLER && (x.status === "active" || x.status === "pending") &&
    Array.isArray(x.photos) && x.photos.length > 0;
}

// Non-Bay-Golf listings that the old app's newest-200 window no longer reaches.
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

// Oldest live Bay Golf listing that came from the import (never Matt's own listings, never sold) AND sits
// inside the old app's window (createdAt >= cutoff). Unpublishing one outside the window frees no slot, so
// it would only hide Bay Golf for nothing (12-09: imports can be dated below every other seller's listing).
async function oldestImported(db, cutoff) {
  const live = await db.collection("listings").where("sellerId", "==", BG_SELLER)
      .where("status", "==", "active").get();
  const cut = cutoff && cutoff.toMillis ? cutoff.toMillis() : null;
  const docs = live.docs.filter((d) => !(Number(d.get("quantitySold")) > 0))
      .filter((d) => cut == null || d.get("createdAt").toMillis() >= cut)
      .sort((a, b) => a.get("createdAt").toMillis() - b.get("createdAt").toMillis());
  for (const d of docs) {
    const row = await db.collection(LEDGER).where("listingId", "==", d.id).limit(1).get();
    if (!row.empty) return {doc: d, row: row.docs[0]};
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
    if (!pick) { out.stuck = "no imported Bay Golf listing inside the old app's window (other sellers alone fill it)"; break; }
    const lref = pick.doc.ref;
    const moved = await db.runTransaction(async (tx) => {
      const cur = await tx.get(lref);
      if (!cur.exists || cur.get("status") !== "active" || Number(cur.get("quantitySold")) > 0) return false;
      tx.set(db.doc(`${STAGING}/${lref.id}`), {...cur.data(), status: "hidden", hiddenReason: "displacement_guard",
        hiddenAt: FieldValue.serverTimestamp()});
      tx.delete(lref);
      tx.update(pick.row.ref, {stage: "photos", location: STAGING, unpublishedAt: FieldValue.serverTimestamp(),
        unpublishedBy: "displacement_guard"});
      return true;
    });
    if (moved) {
      out.unpublished.push({listingId: lref.id, item: pick.row.get("item")});
      await db.collection("baygolfGuardLog").add({at: FieldValue.serverTimestamp(), trigger, listingId: lref.id,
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

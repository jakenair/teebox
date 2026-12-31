"use strict";
// CSV bulk upload, server step. Seller Integrations Phase 1, 2026-11-17.
// Pure-ish core (all I/O injected) so it can be unit-tested with a fake db.
//
// Flow (client: bulk-upload.html):
//   1. Seller picks a CSV (+ optional zip of photos). The browser parses it,
//      shows a preview table with row-by-row errors (same rules as below,
//      run client-side for speed), and the seller confirms.
//   2. The browser sends rows in batches of up to 10 to bulkCreateListings.
//      Each row is validated again here (the server is authoritative),
//      created through lib/listingCreate (same document + triggers as the
//      Sell form), and its photo LINKS are fetched safely (lib/photoFetch).
//   3. For rows with photo FILES (zip / picked files), the browser uploads
//      them to listings/{uid}/{listingId}/ exactly like the Sell form, then
//      calls finishBulkListings to attach them. Rows whose photos never get
//      attached are swept after 45 min (bulkPhotoSweep) and taken down if
//      they are short of their photo minimum.
//
// Rules (founder rulings 2026-11-17):
//   - max 200 rows per upload; a failed row never blocks the others
//   - daily cap 25 / 200 (lib/listingCreate.bulkCapFor), CSV + API combined
//   - if the FIRST 5 rows that pass validation are ALL flagged by the content
//     filter, the whole upload is held for review: no further rows are created
//     until an admin approves (reviewBulkUpload). Each listing created is
//     still moderated individually by moderateListingOnCreate, as in the app.
//   - retries are safe: a row that was already created returns its listing.

const schema = require("./listingSchema");
const lc = require("./listingCreate");

const MAX_ROWS = 200;
const MAX_BATCH = 10;
const HOLD_SAMPLE = 5;
const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

class BulkError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Is a client-supplied photo URL a file in THIS seller's folder for THIS listing? */
function isOwnListingPhotoUrl(url, uid, listingId) {
  if (typeof url !== "string" || !schema.STORAGE_URL_RE.test(url)) return false;
  const want = encodeURIComponent(`listings/${uid}/${listingId}/`);
  return url.includes("/o/" + want);
}

/**
 * Open (or resume) an upload. Creates bulkUploads/{uploadId} on first use.
 * @return {Promise<object>} the upload doc data
 */
async function openUpload({db, FieldValue, uid, uploadId, rowsTotal, fileName, aiAssist, extra}) {
  if (!UPLOAD_ID_RE.test(String(uploadId || ""))) throw new BulkError("invalid-argument", "Bad upload id.");
  const n = Number(rowsTotal);
  if (!Number.isInteger(n) || n < 1) throw new BulkError("invalid-argument", "The file has no rows.");
  if (n > MAX_ROWS) throw new BulkError("invalid-argument", `Up to ${MAX_ROWS} rows per upload. Split the file and upload the rest separately.`);
  const ref = db.doc(`bulkUploads/${uploadId}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const u = snap.data() || {};
      if (u.sellerId !== uid) throw new BulkError("permission-denied", "This upload belongs to another account.");
      if (u.status === "rejected") throw new BulkError("failed-precondition", "This upload was declined in review. Contact support@teeboxmarket.com.");
      return u;
    }
    const u = {sellerId: uid, rowsTotal: n, fileName: String(fileName || "").slice(0, 120),
      aiAssist: aiAssist === true, status: "open", screened: 0, flaggedFirst: 0,
      created: 0, failed: 0, held: 0, createdAt: FieldValue.serverTimestamp(), ...(extra || {})};
    tx.set(ref, u);
    return u;
  });
}

/**
 * Record one screened row against the first-5 hold rule. Atomic.
 * @return {Promise<{status: string, justHeld: boolean}>}
 */
async function screenRow({db, uploadId, flagged}) {
  const ref = db.doc(`bulkUploads/${uploadId}`);
  return db.runTransaction(async (tx) => {
    const u = (await tx.get(ref)).data() || {};
    if (u.status !== "open") return {status: u.status, justHeld: false};
    const screened = (Number(u.screened) || 0);
    if (screened >= HOLD_SAMPLE) return {status: "open", justHeld: false};
    const nextScreened = screened + 1;
    const nextFlagged = (Number(u.flaggedFirst) || 0) + (flagged ? 1 : 0);
    const hold = nextScreened === HOLD_SAMPLE && nextFlagged === HOLD_SAMPLE;
    tx.update(ref, {screened: nextScreened, flaggedFirst: nextFlagged, ...(hold ? {status: "held"} : {})});
    return {status: "open", justHeld: hold};
  });
}

/**
 * Process one batch of rows. Never throws for a row problem: each row gets a
 * result. Throws BulkError only for whole-request problems.
 *
 * deps: {db, auth, FieldValue, Timestamp, scan(fields) -> Promise<bool flagged>,
 *        importPhoto({url, listingId, index}) -> Promise<string storageUrl>,
 *        onHeld(upload) -> Promise<void>, nowMs?}
 * req:  {uid, uploadId, rowsTotal, fileName, aiAssist,
 *        rows: [{rowNumber, input: {...listing fields}, photoUrls: [], photoFiles: n}]}
 */
async function processBatch(deps, req) {
  const {db, auth, FieldValue, Timestamp} = deps;
  const uid = req.uid;
  const rows = Array.isArray(req.rows) ? req.rows : [];
  if (!rows.length) throw new BulkError("invalid-argument", "No rows sent.");
  if (rows.length > MAX_BATCH) throw new BulkError("invalid-argument", `Send at most ${MAX_BATCH} rows at a time.`);

  const {cap, paymentReady, testAccount} = await lc.assertSellerCanList({db, auth, uid});

  // Check-only pass for the preview table: the exact server validation, with
  // nothing created, no quota used and no moderation scan.
  if (req.dryRun === true) {
    return {dryRun: true, cap, results: rows.map((row) => {
      const photoUrls = (Array.isArray(row.photoUrls) ? row.photoUrls : []).filter(Boolean).slice(0, 10);
      const photoFiles = Math.max(0, Math.min(10, Number(row.photoFiles) || 0));
      const v = schema.validateListingInput({...(row.input || {}), photoCount: photoUrls.length + photoFiles});
      return v.ok ? {rowNumber: row.rowNumber, status: "ok", normalized: {title: v.value.title, ask: v.value.ask,
        condition: v.value.condition, cat: v.value.cat, specCategory: v.value.specCategory, quantity: v.value.quantity}} :
        {rowNumber: row.rowNumber, status: "invalid", errors: v.errors};
    })};
  }

  // 2026-12-28: a team upload for a shop (adminBulkCreateListings). Same
  // checks and the same content screen; every listing is born hidden and no
  // "listings are live" email is sent (lib/bulkLiveSummary skips the kind).
  const bornHidden = req.bornHidden === true;
  await openUpload({db, FieldValue, uid, uploadId: req.uploadId, rowsTotal: req.rowsTotal,
    fileName: req.fileName, aiAssist: req.aiAssist,
    extra: bornHidden ? {kind: ADMIN_UPLOAD, uploadedBy: String(req.uploadedBy || "")} : null});

  const results = [];
  const sorted = [...rows].sort((a, b) => Number(a.rowNumber) - Number(b.rowNumber));
  for (const row of sorted) {
    const rowNumber = Number(row.rowNumber);
    if (!Number.isInteger(rowNumber) || rowNumber < 1 || rowNumber > MAX_ROWS) {
      results.push({rowNumber: row.rowNumber, status: "failed", errors: [{field: "row", message: "Bad row number."}]});
      continue;
    }
    results.push(await processRow(deps, {uid, cap, paymentReady, testAccount, uploadId: req.uploadId, rowNumber, row, bornHidden}));
  }

  // Counters for the upload (best-effort summary; per-row docs are the truth).
  const inc = (s) => results.filter((r) => r.status === s && !r.already).length;
  const upRef = db.doc(`bulkUploads/${req.uploadId}`);
  await upRef.update({
    created: FieldValue.increment(inc("created")),
    failed: FieldValue.increment(inc("failed")),
    held: FieldValue.increment(inc("held")),
    updatedAt: FieldValue.serverTimestamp(),
  });
  const up = (await upRef.get()).data() || {};
  return {uploadId: req.uploadId, status: up.status, results};
}

async function processRow(deps, {uid, cap, paymentReady, testAccount, uploadId, rowNumber, row, bornHidden}) {
  const {db, FieldValue, Timestamp} = deps;
  const rowRef = db.doc(`bulkUploads/${uploadId}/rows/r${rowNumber}`);
  const prev = await rowRef.get();
  const photoUrls = (Array.isArray(row.photoUrls) ? row.photoUrls : []).map(String).filter(Boolean).slice(0, 10);
  const photoFiles = Math.max(0, Math.min(10, Number(row.photoFiles) || 0));
  if (prev.exists && prev.data().status === "created") {
    const p = prev.data();
    const out = {rowNumber, status: "created", listingId: p.listingId, importedUrls: p.importedUrls || [],
      photoErrors: p.photoErrors || [], already: true};
    // The browser never sent this row's photo files (the request that created
    // it failed on the way back): ask for them again.
    if (photoFiles > 0 && p.listingId && (await db.doc(`bulkPendingPhotos/${p.listingId}`).get()).exists) out.awaitingFiles = photoFiles;
    return out;
  }
  // 2026-12-23: the row's listing exists but the request died before its
  // photos were done (out of memory, timeout). Finish THAT listing; never
  // create a second one.
  const resumeId = prev.exists && prev.data().status === "creating" && prev.data().listingId ?
    String(prev.data().listingId) : null;

  const v = schema.validateListingInput({...(row.input || {}), photoCount: photoUrls.length + photoFiles});
  if (!v.ok && !resumeId) {
    await rowRef.set({rowNumber, status: "failed", errors: v.errors, at: FieldValue.serverTimestamp()});
    return {rowNumber, status: "failed", errors: v.errors};
  }
  if (resumeId) return finishRow(deps, {uid, uploadId, rowNumber, rowRef, listingId: resumeId, photoUrls, photoFiles, resumed: true});

  const upSnap = await db.doc(`bulkUploads/${uploadId}`).get();
  const upStatus = (upSnap.data() || {}).status;
  if (upStatus === "held") {
    await rowRef.set({rowNumber, status: "held", at: FieldValue.serverTimestamp()});
    return {rowNumber, status: "held"};
  }

  if (upStatus === "open") {
    let flagged = false;
    try { flagged = await deps.scan({title: v.value.title, brand: v.value.brand, desc: v.value.desc,
      cat: v.value.cat, condition: v.value.condition}); } catch (_e) { flagged = true; }
    const s = await screenRow({db, uploadId, flagged});
    if (s.justHeld && deps.onHeld) {
      try { await deps.onHeld({uploadId, uid}); } catch (_e) { /* alert is best-effort */ }
    }
    // The 5th row itself is one of the screened rows and is still created
    // (each listing is held individually by moderateListingOnCreate anyway).
  }

  const q = await lc.reserveBulkQuota({db, Timestamp, uid, want: 1, cap, nowMs: deps.nowMs});
  if (q.granted < 1) {
    const when = new Date(q.resetAt).toISOString();
    const err = {field: "row", message: `Daily limit of ${cap} reached. Try again after ${when}.`, code: "daily-limit", resetAt: when};
    await rowRef.set({rowNumber, status: "failed", errors: [err], at: FieldValue.serverTimestamp()});
    return {rowNumber, status: "failed", errors: [err]};
  }

  let listingId;
  try {
    // The row is marked "creating" with its listing id in the SAME write as
    // the listing, so a request that dies after this point can be resumed and
    // a listing can never exist without its row.
    listingId = await lc.createListingDoc({db, FieldValue, Timestamp, uid, value: v.value, source: "csv", paymentReady, testAccount, bornHidden, nowMs: deps.nowMs,
      withTx: async (tx, id) => { tx.set(rowRef, {rowNumber, status: "creating", listingId: id, at: FieldValue.serverTimestamp()}); }});
  } catch (e) {
    await lc.releaseBulkQuota({db, uid, n: 1});
    const err = {field: "row", message: String(e && e.message || e)};
    await rowRef.set({rowNumber, status: "failed", errors: [err], at: FieldValue.serverTimestamp()});
    return {rowNumber, status: "failed", errors: [err]};
  }
  return finishRow(deps, {uid, uploadId, rowNumber, rowRef, listingId, photoUrls, photoFiles, resumed: false});
}

/** Photos + the row's final record, for a new listing or one being resumed. */
async function finishRow(deps, {uid, uploadId, rowNumber, rowRef, listingId, photoUrls, photoFiles, resumed}) {
  const {db, FieldValue} = deps;
  // Photo links: fetched one at a time, each with the SSRF guards.
  const importedUrls = [];
  const photoErrors = [];
  for (let i = 0; i < photoUrls.length; i++) {
    try {
      importedUrls.push(await deps.importPhoto({url: photoUrls[i], listingId, index: i}));
    } catch (e) {
      photoErrors.push({url: photoUrls[i].slice(0, 200), message: String(e && e.message || e)});
    }
  }

  const out = {rowNumber, status: "created", listingId, importedUrls, photoErrors, ...(resumed ? {resumed: true} : {})};
  if (photoFiles === 0) {
    const a = await lc.attachListingPhotos({db, FieldValue, uid, listingId, urls: importedUrls});
    out.photos = a.photos;
    if (!a.ok) { out.takenDown = true; out.takenDownReason = a.reason; }
  } else {
    // The browser uploads the files, then calls finishBulkListings.
    await db.doc(`bulkPendingPhotos/${listingId}`).set({uploadId, sellerId: uid, importedUrls,
      createdAt: FieldValue.serverTimestamp()});
    out.awaitingFiles = photoFiles;
  }
  await rowRef.set({rowNumber, status: "created", listingId, importedUrls, photoErrors,
    ...(out.takenDown ? {takenDown: out.takenDownReason} : {}), at: FieldValue.serverTimestamp()});
  return out;
}

/**
 * Attach the browser-uploaded photo files for rows created by processBatch.
 * items: [{listingId, urls: [...]}]. Only URLs inside this seller's own folder
 * for that listing are accepted.
 */
/** Storage object path inside a listing photo URL, or null. */
function listingPhotoObjectPath(url) {
  if (typeof url !== "string" || !schema.STORAGE_URL_RE.test(url)) return null;
  try {
    const u = new URL(url);
    let raw = "";
    const m = /\/o\/(.+)$/.exec(u.pathname);
    raw = decodeURIComponent(m ? m[1] : u.pathname.replace(/^\//, ""));
    const parts = raw.split("/");
    if (parts.length !== 4 || parts[0] !== "listings" || !parts[1] || !parts[2] || !parts[3]) return null;
    return {path: raw, owner: parts[1], listingId: parts[2], file: parts[3]};
  } catch (_e) { return null; }
}

/**
 * Attach the browser-uploaded photo files for rows created by processBatch.
 * items: [{listingId, urls: [...]}]. Only URLs inside this seller's own folder
 * for that listing are accepted.
 *
 * Team upload (/admin/bulk-upload) is different: the browser uploads local
 * photo files into the signed-in admin's folder, because the page may only
 * know the shop by email. finishBulkListings then passes team: true. For a
 * team caller, a file in the admin's own folder for that listing is copied
 * into the shop's folder (relocatePhoto) and the copied URL is attached.
 * Files already in the shop's folder are attached as they are. photo_urls
 * links are imported earlier by the server and are not changed here.
 */
async function finishPhotos({db, FieldValue, relocatePhoto}, {uid, uploadId, items, team = false}) {
  const list = Array.isArray(items) ? items.slice(0, MAX_BATCH) : [];
  const results = [];
  for (const it of list) {
    const listingId = String(it && it.listingId || "");
    const pRef = db.doc(`bulkPendingPhotos/${listingId}`);
    const p = listingId ? await pRef.get() : null;
    if (!p || !p.exists) { results.push({listingId, ok: false, reason: "not-pending"}); continue; }
    const pd = p.data() || {};
    if (pd.uploadId !== uploadId) { results.push({listingId, ok: false, reason: "not-yours"}); continue; }

    let owner = pd.sellerId;
    const listingSnap = listingId ? await db.doc(`listings/${listingId}`).get() : null;
    const listingSeller = listingSnap && listingSnap.exists ? listingSnap.data().sellerId : null;
    if (team && listingSeller) owner = listingSeller;

    const callerIsOwner = owner === uid;
    if (!callerIsOwner && !team) { results.push({listingId, ok: false, reason: "not-yours"}); continue; }
    if (!team && pd.sellerId !== uid) { results.push({listingId, ok: false, reason: "not-yours"}); continue; }

    const urls = Array.isArray(it.urls) ? it.urls : [];
    const mine = [];
    let copyFailed = false;
    for (const u of urls) {
      if (isOwnListingPhotoUrl(u, owner, listingId)) { mine.push(u); continue; }
      if (!team || callerIsOwner) continue;
      // Team caller: accept a file they uploaded into their own folder, and copy it to the shop.
      if (!isOwnListingPhotoUrl(u, uid, listingId)) continue;
      if (typeof relocatePhoto !== "function") { copyFailed = true; continue; }
      try {
        const moved = await relocatePhoto({url: u, fromUid: uid, toUid: owner, listingId});
        if (moved && isOwnListingPhotoUrl(moved, owner, listingId)) mine.push(moved);
        else copyFailed = true;
      } catch (_e) { copyFailed = true; }
    }
    if (copyFailed && !mine.length) {
      // Leave the pending row so a retry can attach the photos.
      results.push({listingId, ok: false, reason: "photo-copy-failed"});
      continue;
    }
    const a = await lc.attachListingPhotos({db, FieldValue, uid: owner, listingId, urls: [...(pd.importedUrls || []), ...mine]});
    await pRef.delete();
    results.push({listingId, ok: a.ok, photos: a.photos, ...(a.ok ? {} : {reason: a.reason})});
  }
  return {results};
}

/** Sweep rows whose photo files never arrived (tab closed mid-upload). */
async function sweepPendingPhotos({db, FieldValue}, {olderThanMs, nowMs}) {
  const cutoff = new Date((nowMs || Date.now()) - olderThanMs);
  const snap = await db.collection("bulkPendingPhotos").where("createdAt", "<", cutoff).limit(200).get();
  let swept = 0; let takenDown = 0;
  for (const d of snap.docs) {
    const pd = d.data() || {};
    const a = await lc.attachListingPhotos({db, FieldValue, uid: pd.sellerId, listingId: d.id, urls: pd.importedUrls || []});
    if (!a.ok) takenDown++;
    await d.ref.delete();
    swept++;
  }
  return {swept, takenDown};
}

// What to log when a request or a row is refused (2026-12-23: five 400s with
// no reason in the logs). Ids, row numbers, field names and our own fixed
// messages only: never what the seller typed (validation messages can quote it).
/**
 * Publish a team upload once the shop has approved it: every listing of the
 * upload that is still hidden for review goes on sale, if it has a photo and
 * the seller can take payment (otherwise it waits for payouts, like any
 * listing). Anything edited, sold, removed or hidden for another reason is
 * left alone. dryRun counts without changing anything.
 */
async function publishUpload({db, FieldValue, vault}, {uploadId, dryRun}) {
  const upRef = db.doc(`bulkUploads/${String(uploadId || "")}`);
  const up = (await upRef.get()).data();
  if (!up || up.kind !== ADMIN_UPLOAD) throw new BulkError("not-found", "No such team upload.");
  const seller = (await db.doc(`users/${up.sellerId}`).get()).data() || {};
  const ready = seller.stripeChargesEnabled === true;
  const rows = await upRef.collection("rows").where("status", "==", "created").get();
  const out = {uploadId, sellerId: up.sellerId, dryRun: dryRun === true, published: 0, waitingForPayouts: 0, noPhoto: 0, leftAlone: 0};
  for (const r of rows.docs) {
    const id = r.data().listingId; if (!id) continue;
    const ref = db.doc(`listings/${id}`);
    const run = () => db.runTransaction(async (tx) => {
      const l = (await tx.get(ref)).data();
      if (!l || l.sellerId !== up.sellerId || l.status !== "hidden" || l.hiddenReason !== lc.SELLER_REVIEW) return "leftAlone";
      if (!(Array.isArray(l.photos) && l.photos.length)) return "noPhoto";
      if (dryRun !== true) {
        tx.update(ref, ready ? {status: "active", hiddenReason: FieldValue.delete(), hiddenAt: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()} :
          {hiddenReason: "awaiting_payouts", updatedAt: FieldValue.serverTimestamp()});
      }
      return ready ? "published" : "waitingForPayouts";
    });
    out[await (vault ? vault.withOpen(db, id, run, {sellerId: up.sellerId}) : run())]++;
  }
  if (dryRun !== true) await upRef.update({publishedAt: FieldValue.serverTimestamp(), publishedCount: out.published});
  return out;
}

const ADMIN_UPLOAD = "admin-upload";

const rowNumbersOf = (rows) => (Array.isArray(rows) ? rows : []).slice(0, MAX_BATCH)
    .map((r) => Number(r && r.rowNumber)).filter((n) => Number.isInteger(n) && n > 0 && n <= MAX_ROWS);
const safeUploadId = (id) => (UPLOAD_ID_RE.test(String(id || "")) ? String(id) : null);
function refusalLog({uid, data, error}) {
  const d = data || {};
  const known = error instanceof BulkError || error instanceof lc.ListingCreateError;
  return {uid: uid || null, uploadId: safeUploadId(d.uploadId), dryRun: d.dryRun === true,
    rowNumbers: rowNumbersOf(d.rows), rowsTotal: Number.isInteger(Number(d.rowsTotal)) ? Number(d.rowsTotal) : null,
    code: known ? String(error.code) : "internal",
    reason: known ? String(error.message).slice(0, 200) : "unexpected error"};
}
function rejectedRowsLog({uid, data, result}) {
  const d = data || {};
  return ((result && result.results) || []).filter((r) => r.status === "invalid" || r.status === "failed")
      .map((r) => ({uid: uid || null, uploadId: safeUploadId(d.uploadId), dryRun: d.dryRun === true,
        rowNumber: Number.isInteger(Number(r.rowNumber)) ? Number(r.rowNumber) : null,
        fields: [...new Set((r.errors || []).map((e) => String(e.field || "row").slice(0, 40)))],
        codes: [...new Set((r.errors || []).map((e) => e.code).filter(Boolean).map(String))]}));
}

module.exports = {
  processBatch, finishPhotos, sweepPendingPhotos, openUpload, screenRow, isOwnListingPhotoUrl, listingPhotoObjectPath,
  refusalLog, rejectedRowsLog,
  BulkError, MAX_ROWS, MAX_BATCH, HOLD_SAMPLE, ADMIN_UPLOAD, publishUpload,
};

"use strict";
// CSV bulk upload callables. Seller Integrations Phase 1, 2026-11-17.
// Logic lives in lib/bulkUploadCore.js; this file is the Firebase wiring.
//
//   bulkCreateListings   (callable) create up to 10 rows per call
//   finishBulkListings   (callable) attach browser-uploaded photo files
//   reviewBulkUpload     (callable, admin) approve / decline a held upload
//   bulkPhotoSweep       (every 30 min) take down rows whose photos never came
//   onBulkUploadLive     (bulkUploads update) ONE "N listings are live" email per upload
//
// NO payments, payouts, refunds, transfers or Stripe anywhere in here
// (founder hard rule; test/unit/noMoneyIntegrations.test.js enforces it).

const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {onDocumentUpdated} = require("firebase-functions/v2/firestore");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const core = require("./lib/bulkUploadCore");
const {ListingCreateError} = require("./lib/listingCreate");
const {fetchPhoto, storeListingPhoto} = require("./lib/photoFetch");
const {adminGate, bulkAdminGate} = require("./lib/adminGate");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");
const {RESEND_API_KEY} = require("./lib/email");

const REGION = "us-central1";

function toHttps(e) {
  if (e instanceof HttpsError) return e;
  if (e instanceof core.BulkError || e instanceof ListingCreateError) return new HttpsError(e.code, e.message);
  logger.error("bulk upload: unexpected error", e);
  return new HttpsError("internal", "Something went wrong. Please try again.");
}

async function scanListingText(fields, uid) {
  const {scanFields, shouldHoldListing} = require("./moderation/contentFilter");
  const result = await scanFields(fields, "listing", uid, null);
  return shouldHoldListing(result).hold === true;
}

exports.bulkCreateListings = onCall(
    // 2026-12-23: 512MiB ran out twice during one seller's 80-row upload (photo
    // links are fetched and decoded in this function). 1GiB; deploy with
    // scripts/deploy-fn.sh --memory=1Gi --cpu=1 bulkCreateListings.
    {region: REGION, memory: "1GiB", cpu: 1, timeoutSeconds: 120, concurrency: 20, maxInstances: 20,
      secrets: [OPS_ALERT_WEBHOOK]},
    async (req) => {
      if (!req.auth) throw new HttpsError("unauthenticated", "Sign in to upload listings.");
      const uid = req.auth.uid;
      const d = req.data || {};
      const db = admin.firestore();
      const bucket = admin.storage().bucket("teebox-market.firebasestorage.app");
      try {
        const result = await core.processBatch({
          db, auth: admin.auth(),
          FieldValue: admin.firestore.FieldValue, Timestamp: admin.firestore.Timestamp,
          scan: (fields) => scanListingText(fields, uid),
          importPhoto: async ({url, listingId, index}) => {
            const p = await fetchPhoto(url);
            return storeListingPhoto({bucket, uid, listingId, index, ...p});
          },
          onHeld: async ({uploadId}) => {
            await opsAlert("warn", `Bulk upload ${uploadId} HELD for review: the first 5 rows were all flagged ` +
              "by the content filter. No more rows will be created until you approve or decline it " +
              "(reviewBulkUpload).", {uploadId, sellerId: uid});
          },
        }, {uid, uploadId: d.uploadId, rowsTotal: d.rowsTotal, fileName: d.fileName,
          aiAssist: d.aiAssist === true, rows: d.rows, dryRun: d.dryRun === true});
        for (const r of core.rejectedRowsLog({uid, data: d, result})) logger.info("bulk upload: row refused", r);
        return result;
      } catch (e) {
        logger.warn("bulk upload: request refused", core.refusalLog({uid, data: d, error: e}));
        throw toHttps(e);
      }
    },
);


/**
 * Copy one team-upload photo from the admin's folder into the shop's folder
 * for the same listing, and return a download URL for the copy.
 * The Admin SDK bypasses Storage rules, so storage.rules does not need to let
 * an admin write into another seller's folder.
 */
async function relocateTeamPhoto(bucket, {url, fromUid, toUid, listingId}) {
  const src = core.listingPhotoObjectPath(url);
  if (!src || src.owner !== fromUid || src.listingId !== listingId) return null;
  const safe = src.file.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  const destPath = `listings/${toUid}/${listingId}/team_${Date.now()}_${safe}`;
  await bucket.file(src.path).copy(bucket.file(destPath));
  const token = require("node:crypto").randomUUID();
  const [meta] = await bucket.file(destPath).getMetadata();
  await bucket.file(destPath).setMetadata({
    contentType: meta.contentType || "image/jpeg",
    metadata: {...(meta.metadata || {}), firebaseStorageDownloadTokens: token},
  });
  return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(destPath)}?alt=media&token=${token}`;
}

// Team upload for a shop (2026-12-28). The same core, the same checks and the
// same content screen as the seller's own upload; the listings belong to the
// shop, are born hidden, and nothing is emailed. Photo links only (a team
// member cannot write files into the shop's folder).
async function resolveSeller(forSeller) {
  const v = String(forSeller || "").trim();
  if (!v) throw new HttpsError("invalid-argument", "Choose a shop.");
  try {
    const u = v.includes("@") ? await admin.auth().getUserByEmail(v.toLowerCase()) : await admin.auth().getUser(v);
    return u.uid;
  } catch (_e) { throw new HttpsError("not-found", "No account found for that shop."); }
}

exports.adminBulkCreateListings = onCall(
    {region: REGION, memory: "1GiB", cpu: 1, timeoutSeconds: 120, concurrency: 20, maxInstances: 5,
      secrets: [OPS_ALERT_WEBHOOK]},
    async (req) => {
      bulkAdminGate(req);
      const d = req.data || {};
      const uid = await resolveSeller(d.forSeller);
      const db = admin.firestore();
      const bucket = admin.storage().bucket("teebox-market.firebasestorage.app");
      const rows = (Array.isArray(d.rows) ? d.rows : []).map((r) => ({...r, photoFiles: 0}));
      try {
        const result = await core.processBatch({
          db, auth: admin.auth(),
          FieldValue: admin.firestore.FieldValue, Timestamp: admin.firestore.Timestamp,
          scan: (fields) => scanListingText(fields, uid),
          importPhoto: async ({url, listingId, index}) => {
            const p = await fetchPhoto(url);
            return storeListingPhoto({bucket, uid, listingId, index, ...p});
          },
          onHeld: async ({uploadId}) => {
            await opsAlert("warn", `Team upload ${uploadId} HELD for review: the first 5 rows were all flagged by the content filter.`,
                {uploadId, sellerId: uid, uploadedBy: req.auth.uid});
          },
        }, {uid, uploadId: d.uploadId, rowsTotal: d.rowsTotal, fileName: d.fileName, aiAssist: false, rows,
          dryRun: d.dryRun === true, bornHidden: true, uploadedBy: req.auth.uid});
        logger.info("team upload", {by: req.auth.uid, sellerId: uid, uploadId: d.uploadId, dryRun: d.dryRun === true, rows: rows.length});
        return {...result, sellerId: uid};
      } catch (e) {
        logger.warn("team upload: request refused", core.refusalLog({uid, data: d, error: e}));
        throw toHttps(e);
      }
    },
);

exports.adminPublishBulkUpload = onCall(
    {region: REGION, memory: "256MiB", timeoutSeconds: 120},
    async (req) => {
      bulkAdminGate(req);
      const d = req.data || {};
      try {
        const r = await core.publishUpload({db: admin.firestore(), FieldValue: admin.firestore.FieldValue, vault: require("./lib/listingVault")},
            {uploadId: d.uploadId, dryRun: d.dryRun === true});
        logger.info("team upload publish", {by: req.auth.uid, ...r});
        return r;
      } catch (e) { throw toHttps(e); }
    },
);

exports.finishBulkListings = onCall(
    {region: REGION, memory: "256MiB", timeoutSeconds: 60, concurrency: 40, maxInstances: 20},
    async (req) => {
      if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
      const d = req.data || {};
      try {
        const token = req.auth.token || {};
        // Team upload page allows the admin claim or the bulkAdmin claim.
        const team = token.admin === true || token.bulkAdmin === true;
        const bucket = admin.storage().bucket("teebox-market.firebasestorage.app");
        return await core.finishPhotos({
          db: admin.firestore(), FieldValue: admin.firestore.FieldValue,
          relocatePhoto: team ? (args) => relocateTeamPhoto(bucket, args) : undefined,
        }, {uid: req.auth.uid, uploadId: String(d.uploadId || ""), items: d.items, team});
      } catch (e) {
        throw toHttps(e);
      }
    },
);

exports.reviewBulkUpload = onCall(
    {region: REGION, memory: "256MiB", timeoutSeconds: 30, secrets: [RESEND_API_KEY]},
    async (req) => {
      adminGate(req);
      const {uploadId, decision} = req.data || {};
      if (!["approve", "decline"].includes(decision)) throw new HttpsError("invalid-argument", "decision must be approve or decline");
      const db = admin.firestore();
      const ref = db.doc(`bulkUploads/${String(uploadId || "")}`);
      const snap = await ref.get();
      if (!snap.exists) throw new HttpsError("not-found", "No such upload.");
      const u = snap.data() || {};
      if (u.status !== "held") throw new HttpsError("failed-precondition", `Upload is ${u.status}, not held.`);
      const status = decision === "approve" ? "approved" : "rejected";
      await ref.update({status, reviewedBy: req.auth.token.email || req.auth.uid,
        reviewedAt: admin.firestore.FieldValue.serverTimestamp()});
      try {
        const {resolveUserEmail} = require("./lib/emailRecipient");
        const {email: to} = await resolveUserEmail(u.sellerId, null, (x) => admin.auth().getUser(x));
        if (to) {
          const {sendEmail} = require("./lib/email");
          const approved = status === "approved";
          await sendEmail({to, uid: u.sellerId, category: "transactional", template: "BulkUploadReviewed",
            subject: approved ? "Your TeeBox bulk upload is approved" : "Your TeeBox bulk upload was not approved",
            text: approved ?
              "Thanks for waiting. We reviewed your bulk upload and it's approved. Open Bulk upload on teeboxmarket.com " +
              "and upload the same file again: rows already listed are skipped, and the rest will be created.\n\n" +
              "Questions? Reply to this email." :
              "We reviewed your bulk upload and couldn't approve it, because several listings didn't meet our listing rules. " +
              "Listings already created are being reviewed one by one. Reply to this email if you have questions.",
            idempotencyKey: `bulk_review_${uploadId}_${status}`});
        }
      } catch (e) {
        logger.warn("reviewBulkUpload: seller email failed", {uploadId, error: String(e && e.message || e)});
      }
      return {ok: true, status};
    },
);

// ONE "N listings are live" email per upload (2026-12-05), sent when every row
// has an outcome. onListingLive sends nothing for these listings (source csv).
// Logic in lib/bulkLiveSummary.js.
function loadBulkLiveTemplate() {
  try { return require("./emails-build/transactional/BulkListingsLive"); } catch (_e) { return null; }
}

async function sendBulkLiveEmail({to, uid, count, uploadId}) {
  const {sendEmail} = require("./lib/email");
  const {summaryKey} = require("./lib/bulkLiveSummary");
  const ctx = {user: {uid}, count, appUrl: "https://teeboxmarket.com",
    shopUrl: `https://teeboxmarket.com/seller/${encodeURIComponent(uid)}`};
  const Tpl = loadBulkLiveTemplate();
  const subject = Tpl ? Tpl.subject(ctx) : `${count} listings are live on TeeBox`;
  return sendEmail({to, uid, category: "transactional", template: "BulkListingsLive", subject,
    ...(Tpl ? {react: Tpl(ctx)} : {html: `<p>${count} listings from your upload are now live on TeeBox.</p>` +
      `<p><a href="${ctx.shopUrl}">View your shop</a></p>`}),
    idempotencyKey: summaryKey(uploadId)});
}

exports.onBulkUploadLive = onDocumentUpdated(
    {document: "bulkUploads/{uploadId}", region: REGION, memory: "256MiB", timeoutSeconds: 120,
      secrets: [RESEND_API_KEY]},
    async (event) => {
      const S = require("./lib/bulkLiveSummary");
      const after = event.data && event.data.after && event.data.after.data();
      if (!S.shouldSummarize(after)) return;
      await new Promise((r) => setTimeout(r, S.SETTLE_MS));
      const {resolveUserEmail} = require("./lib/emailRecipient");
      const r = await S.summarizeUpload({
        db: admin.firestore(), FieldValue: admin.firestore.FieldValue,
        buyable: require("./lib/buyable"),
        resolveEmail: async (uid, docEmail) =>
          (await resolveUserEmail(uid, docEmail, (x) => admin.auth().getUser(x))).email,
        send: sendBulkLiveEmail,
      }, event.params.uploadId);
      logger.info("onBulkUploadLive", {uploadId: event.params.uploadId, ...r});
      return r;
    },
);

exports.bulkPhotoSweep = onSchedule(
    {schedule: "every 30 minutes", region: REGION, memory: "256MiB", timeoutSeconds: 120},
    async () => {
      const r = await core.sweepPendingPhotos({db: admin.firestore(), FieldValue: admin.firestore.FieldValue},
          {olderThanMs: 45 * 60 * 1000});
      if (r.swept) logger.info("bulkPhotoSweep", r);
    },
);

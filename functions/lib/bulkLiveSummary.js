"use strict";
// ONE "N listings are live" email per CSV bulk upload (2026-12-05).
//
// Before: onListingLive emailed the seller once per listing. A 30-row upload
// sent 30 emails inside a minute, all on the same per-seller-per-minute
// Resend key, so Resend refused all but the first (35 of 37 on 2026-12-04).
// Now onListingLive stays quiet for source "csv" listings and the upload
// itself sends one summary, once every row has been processed.
//
// Same rules as the per-listing email: only listings that are still there
// and live after moderation, only for a seller who can take payment (an
// unready seller gets payout reminders from onListingLive, unchanged), and a
// club or bag waiting for a ship-from address doesn't count.
// All I/O injected so it runs on the in-memory test database.

const LIVE = new Set(["active", "live", "available"]);
const SETTLE_MS = 12000; // same wait as onListingLive (moderation removes held listings)

const n = (v) => Number(v) || 0;

/** Every row of the upload has an outcome. Pure. */
function isComplete(u) {
  return !!u && n(u.rowsTotal) > 0 && n(u.created) + n(u.failed) + n(u.held) >= n(u.rowsTotal);
}

/** Should this bulkUploads doc state start a summary? Pure. */
function shouldSummarize(u) {
  // 2026-12-28: a team upload for a shop is hidden until published; no "live" email for it.
  return isComplete(u) && !u.liveSummary && u.status !== "rejected" && n(u.created) > 0 && u.kind !== "admin-upload";
}

/** Resend idempotency key: one per upload. */
const summaryKey = (uploadId) => `bulk_live_${uploadId}`;

/**
 * Claim the upload, count its live listings, send one email.
 * deps: {db, FieldValue, buyable: {hasShipFrom, needsShipFrom},
 *        resolveEmail(uid, docEmail) -> Promise<string|null>,
 *        send({to, uid, count, uploadId}) -> Promise<object>}
 * @return {Promise<object>} what happened (also written to liveSummary)
 */
async function summarizeUpload(deps, uploadId) {
  const {db, FieldValue} = deps;
  const ref = db.doc(`bulkUploads/${uploadId}`);
  const u = await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const d = s.exists ? s.data() || {} : null;
    if (!d || !shouldSummarize(d)) return null;
    tx.update(ref, {liveSummary: {state: "claimed", at: FieldValue.serverTimestamp()}});
    return d;
  });
  if (!u) return {skipped: true, reason: "not-ready-or-claimed"};
  const finish = async (out) => {
    try { await ref.update({liveSummary: {...out, at: FieldValue.serverTimestamp()}}); } catch (_e) { /* best-effort */ }
    return out;
  };

  const sellerSnap = await db.doc(`users/${u.sellerId}`).get();
  const seller = sellerSnap.exists ? {uid: sellerSnap.id, ...sellerSnap.data()} : null;
  if (!seller) return finish({state: "skipped", reason: "no-seller"});
  if (seller.stripeChargesEnabled !== true) return finish({state: "skipped", reason: "payouts-not-ready"});

  const rows = await ref.collection("rows").where("status", "==", "created").get();
  const ids = [...new Set(rows.docs.map((d) => (d.data() || {}).listingId).filter(Boolean))];
  const snaps = ids.length ? await db.getAll(...ids.map((id) => db.doc(`listings/${id}`))) : [];
  const live = snaps.filter((s) => {
    if (!s.exists) return false;
    const l = s.data() || {};
    if (l.sellerId !== u.sellerId || !LIVE.has(String(l.status || "").toLowerCase())) return false;
    return !(deps.buyable.needsShipFrom(l) && !deps.buyable.hasShipFrom(seller));
  });
  if (!live.length) return finish({state: "skipped", reason: "none-live"});

  const to = await deps.resolveEmail(u.sellerId, seller.email);
  if (!to) return finish({state: "skipped", reason: "no-email", count: live.length});
  let r;
  try {
    r = await deps.send({to, uid: u.sellerId, count: live.length, uploadId});
  } catch (e) {
    r = {sent: false, error: String(e && e.message || e)};
  }
  return finish(r && r.sent ? {state: "sent", count: live.length} :
    {state: r && r.skipped ? "skipped" : "error", reason: String((r && (r.reason || r.error)) || "unknown").slice(0, 200),
      count: live.length});
}

module.exports = {isComplete, shouldSummarize, summarizeUpload, summaryKey, SETTLE_MS, LIVE};

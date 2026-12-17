"use strict";
// One create-with-photos for every server-side integration (seller API,
// Shopify sync). Moved out of lib/sellerApiCore.js unchanged (design 2.2,
// 2026-12-03). Order, which is the point of sharing it:
//   1. reserve one listing from the shared daily cap (bulkListingCreate)
//   2. count the photo downloads against apiPhotoDownloads, before downloading
//   3. download every photo (no listing exists yet)
//   4. create the listing document, with the caller's own re-check and records
//      inside the same transaction (withTx)
//   5. store the photos in the listing's folder and attach them
//   on failure: the quota is given back if no listing was made; a listing
//   whose photos didn't attach is taken off sale (hideIfPhotoless).
// Errors the caller shows are built by the caller (`errors`), so the seller
// API's responses are byte-for-byte unchanged.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor
// (test/unit/noMoneyIntegrations.test.js).

const crypto = require("node:crypto");
const lc = require("./listingCreate");
const {sellerMessage} = require("./photoFetch");

const MIN_PHOTOS = 1;
const PHOTO_PHASE_MS = 45000; // = sellerApiConfig.LIMITS.photoPhaseMs

/**
 * Fetch every URL first (no listing yet). Returns buffers + per-URL errors.
 * The same picture sent twice counts once.
 */
async function prefetchPhotos(deps, urls, photoPhaseMs = PHOTO_PHASE_MS) {
  const out = new Array(urls.length).fill(null);
  const errors = [];
  const fail = (index, message) => errors.push({index, url: urls[index].slice(0, 200), message});
  const stopAt = Date.now() + photoPhaseMs;
  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const i = next++;
      if (Date.now() > stopAt) { fail(i, "the photos took too long to download"); continue; }
      try {
        out[i] = await deps.fetchPhoto(urls[i]);
      } catch (e) { fail(i, sellerMessage(e)); }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  const seen = new Map();
  out.forEach((p, i) => {
    if (!p) return;
    const id = p.buffer ? crypto.createHash("sha256").update(p.buffer).digest("hex") : p.url;
    if (seen.has(id)) { out[i] = null; fail(i, `same photo as photo_urls[${seen.get(id)}]`); } else seen.set(id, i);
  });
  return {photos: out.filter(Boolean), errors: errors.sort((a, b) => a.index - b.index)};
}

/**
 * Count photo downloads before making them. They are never given back.
 * @param {function} limitError (cap, resetAtMs) => Error to throw when over
 */
async function reservePhotos(deps, {uid, user, photoCap}, n, limitError) {
  if (!n) return;
  const cap = photoCap || lc.photoCapFor(user); // photoCap: store sync, which has its own limits (lib/storeSync/policy)
  const q = await lc.reserveBulkQuota({db: deps.db, Timestamp: deps.Timestamp, uid, want: n, cap,
    nowMs: deps.nowMs ? deps.nowMs() : Date.now(), counter: "apiPhotoDownloads", whole: true});
  if (q.granted < n) throw limitError(cap, q.resetAt);
}

async function storePhotos(deps, uid, listingId, photos, photoErrors, logLabel = "sellerApi") {
  const stored = [];
  for (let i = 0; i < photos.length; i++) {
    try {
      stored.push(await deps.storePhoto({uid, listingId, index: i, ...photos[i]}));
    } catch (e) {
      if (deps.logError) deps.logError(`${logLabel}: photo upload failed`, e);
      photoErrors.push({index: i, url: null, message: "the photo could not be saved"});
    }
  }
  return stored;
}

/**
 * Create one listing with its photos.
 * @param {object} deps {db, FieldValue, Timestamp, nowMs(), fetchPhoto, storePhoto, isPhotoUrl, logError}
 * @param {object} o {uid, user, value (validateListingInput().value), urls, seller ({cap, paymentReady, testAccount}),
 *   source ("api"), resumeListingId (a listing an earlier attempt made, or null), withTx(tx, id),
 *   photoCap (store sync's own daily photo limit), preapproved (Featured Shop: no $300+ queue), serverFields (store sync only),
 *   errors: {dailyLimit(cap, resetAtMs), photoLimit(cap, resetAtMs), photoShort(got, errors)},
 *   mapError(e) (what to throw for a failure before the listing exists), logLabel}
 * @return {Promise<{listingId: string, photoErrors: object[]}>}
 */
async function createListingWithPhotos(deps, o) {
  const {db, FieldValue, Timestamp} = deps;
  const now = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const mapError = o.mapError || ((e) => e);
  let listingId = o.resumeListingId || null;
  const resumed = !!listingId;

  // Both daily limits come before any download.
  if (!resumed) {
    const q = await lc.reserveBulkQuota({db, Timestamp, uid: o.uid, want: 1, cap: o.seller.cap, nowMs: now()});
    if (q.granted < 1) throw o.errors.dailyLimit(o.seller.cap, q.resetAt);
  }
  let pre;
  try {
    await reservePhotos(deps, {uid: o.uid, user: o.user, photoCap: o.photoCap}, o.urls.length, o.errors.photoLimit);
    pre = await prefetchPhotos(deps, o.urls, o.photoPhaseMs);
    if (pre.photos.length < MIN_PHOTOS) throw o.errors.photoShort(pre.photos.length, pre.errors);
    if (!resumed) {
      listingId = await lc.createListingDoc({db, FieldValue, Timestamp, uid: o.uid, value: o.value, source: o.source,
        paymentReady: o.seller.paymentReady, testAccount: o.seller.testAccount, nowMs: now(), withTx: o.withTx,
        preapproved: o.preapproved, serverFields: o.serverFields});
    }
  } catch (e) {
    if (!resumed) await lc.releaseBulkQuota({db, uid: o.uid, n: 1});
    throw mapError(e);
  }

  const photoErrors = [...pre.errors];
  try {
    const stored = await storePhotos(deps, o.uid, listingId, pre.photos, photoErrors, o.logLabel);
    await lc.attachListingPhotos({db, FieldValue, uid: o.uid, listingId, urls: stored, isPhotoUrl: deps.isPhotoUrl,
      ...(resumed ? {paymentReady: o.seller.paymentReady} : {})});
    if (resumed) await require("./shipFromHold").recheck(db, FieldValue, listingId);
  } catch (e) {
    // Never leave it for sale without photos; a retry finishes it.
    try { await lc.hideIfPhotoless({db, FieldValue, uid: o.uid, listingId}); } catch (e2) {
      if (deps.logError) deps.logError(`${o.logLabel || "sellerApi"}: could not hide a photo-less listing`, e2);
    }
    throw e;
  }
  return {listingId, photoErrors};
}

module.exports = {MIN_PHOTOS, PHOTO_PHASE_MS, prefetchPhotos, reservePhotos, storePhotos, createListingWithPhotos};

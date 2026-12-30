"use strict";
/**
 * functions/bulkLowerListingPrices.js: authenticated seller callable for
 * My Shop "Run a Sale" bulk price markdowns.
 *
 * Verifies sellerId === uid, skips non-active / in-checkout / Shopify-managed
 * listings, enforces the $5 minimum floor, and writes in Firestore batches so
 * onListingPriceUpdate (functions/missingProducers.js, 5%+ threshold) fires
 * watchlist price-drop alerts cleanly.
 *
 * Input:  {
 *   scope: "all" | "selected",
 *   listingIds?: string[],
 *   discountType: "percent" | "amount",
 *   discountValue: number,
 *   rounding?: "whole" | "99" | "cents"
 * }
 * Output: {
 *   ok: true,
 *   updatedCount, alertEligibleCount, flooredCount,
 *   skippedCount, skippedByReason, updated
 * }
 */

const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const managed = require("./lib/shopify/managed");
const {
  BATCH_LIMIT,
  validateRequest,
  checkListingEligible,
  computeLoweredPrice,
  buildPriceUpdate,
} = require("./lib/bulkPriceDrop");

const GET_ALL_CHUNK = 100;

function bumpSkip(skippedByReason, reason) {
  skippedByReason[reason] = (skippedByReason[reason] || 0) + 1;
}

/**
 * Load candidate listing snapshots for the seller.
 * For scope === "selected", verifies every existing listing belongs to uid.
 */
async function loadCandidates(db, uid, scope, listingIds, skippedByReason) {
  if (scope === "all") {
    const snap = await db.collection("listings")
        .where("sellerId", "==", uid)
        .where("status", "==", "active")
        .get();
    return snap.docs.map((d) => ({id: d.id, ref: d.ref, data: d.data() || {}}));
  }

  const out = [];
  for (let i = 0; i < listingIds.length; i += GET_ALL_CHUNK) {
    const chunk = listingIds.slice(i, i + GET_ALL_CHUNK);
    const refs = chunk.map((id) => db.doc(`listings/${id}`));
    const snaps = await db.getAll(...refs);
    for (const s of snaps) {
      if (!s.exists) {
        bumpSkip(skippedByReason, "not_found");
        continue;
      }
      const data = s.data() || {};
      if (data.sellerId !== uid) {
        throw new HttpsError("permission-denied", "You can only change prices on your own listings.");
      }
      out.push({id: s.id, ref: s.ref, data});
    }
  }
  return out;
}

/**
 * Core execution separated for clean unit testing with injected deps.
 */
async function executeBulkLowerListingPrices(deps, uid, rawData) {
  const checked = validateRequest(rawData);
  if (!checked.ok) {
    throw new HttpsError("invalid-argument", checked.message);
  }
  const {scope, listingIds, discountType, discountValue, rounding} = checked.value;
  const nowMs = deps.now();
  const skippedByReason = {};

  const candidates = await loadCandidates(deps.db, uid, scope, listingIds, skippedByReason);
  const toWrite = [];

  for (const item of candidates) {
    const elig = checkListingEligible(item.data, nowMs);
    if (!elig.eligible) {
      bumpSkip(skippedByReason, elig.reason);
      continue;
    }
    // Shopify-synced listings take their price from Shopify (same lock as updateListing).
    if (item.data.source === "shopify") {
      const lock = await deps.managedByShopify(deps.db, item.id, item.data);
      if (lock) {
        bumpSkip(skippedByReason, "managed_in_shopify");
        continue;
      }
    }
    const calc = computeLoweredPrice(item.data.ask, {discountType, discountValue, rounding});
    if (calc.skipped) {
      bumpSkip(skippedByReason, calc.reason);
      continue;
    }
    toWrite.push({
      id: item.id,
      ref: item.ref,
      data: item.data,
      calc,
    });
  }

  // Write in Firestore batches under the 500-op limit so each listing update
  // triggers onListingPriceUpdate cleanly.
  for (let i = 0; i < toWrite.length; i += BATCH_LIMIT) {
    const slice = toWrite.slice(i, i + BATCH_LIMIT);
    const batch = deps.db.batch();
    for (const entry of slice) {
      batch.update(entry.ref, buildPriceUpdate(entry.data, entry.calc.newAsk, deps.FieldValue));
    }
    await batch.commit();
  }

  let alertEligibleCount = 0;
  let flooredCount = 0;
  const updated = toWrite.map(({id, calc}) => {
    if (calc.triggersWatchlistAlert) alertEligibleCount++;
    if (calc.floored) flooredCount++;
    return {
      id,
      oldAsk: calc.oldAsk,
      newAsk: calc.newAsk,
      dropPct: calc.dropPct,
      floored: calc.floored,
      triggersWatchlistAlert: calc.triggersWatchlistAlert,
    };
  });

  const skippedCount = Object.values(skippedByReason).reduce((a, b) => a + b, 0);
  return {
    ok: true,
    updatedCount: updated.length,
    alertEligibleCount,
    flooredCount,
    skippedCount,
    skippedByReason,
    updated,
  };
}

exports.bulkLowerListingPrices = onCall(
    {region: "us-central1", memory: "256MiB", timeoutSeconds: 60, maxInstances: 20},
    async (req) => {
      if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
      const uid = req.auth.uid;
      const result = await executeBulkLowerListingPrices(
          {
            db: admin.firestore(),
            FieldValue: admin.firestore.FieldValue,
            now: () => Date.now(),
            managedByShopify: managed.managedByShopify,
          },
          uid,
          req.data,
      );
      logger.info("bulkLowerListingPrices", {
        uid,
        scope: req.data && req.data.scope,
        discountType: req.data && req.data.discountType,
        discountValue: req.data && req.data.discountValue,
        updatedCount: result.updatedCount,
        alertEligibleCount: result.alertEligibleCount,
        skippedCount: result.skippedCount,
      });
      return result;
    },
);

// Non-enumerable test hook (same pattern as setListingRemoved.js) so index.js
// never exports it as a Cloud Function.
Object.defineProperty(exports, "_internal", {value: {executeBulkLowerListingPrices}});

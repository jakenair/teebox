/**
 * functions/lib/listingRestoreGuard.js
 * ─────────────────────────────────────────────────────────────────────────
 * One rule for every path that keeps a listing live or brings one back
 * (expireListings top-up, scripts/restore-expired-listings.mjs, any future
 * bulk job). Seller renewals are guarded by the same conditions in
 * firestore.rules (isValidListingUpdate).
 *
 * 2026-11-11: a scam listing that had been hidden only by letting it expire
 * was put back live by a bulk restore. Since then a listing can never be
 * restored or extended when:
 *   - its seller is banned, suspended (until a future time), or deleted;
 *   - it carries doNotRestore: true (set on scam/fraud takedowns);
 *   - it was taken down (status removed, or any removedReason);
 *   - it is in any status other than active or expired (sold, flagged,
 *     pending...).
 *
 * restoreBlockReason(listing, seller, nowMs) → null when allowed, else a
 * short reason string. seller is the users/{uid} doc data, or null when the
 * doc is missing (treated as blocked: nobody to sell it).
 */
"use strict";

function toMillis(v) {
  if (!v) return null;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number") return v;
  return null;
}

function restoreBlockReason(listing, seller, nowMs) {
  const l = listing || {};
  const now = typeof nowMs === "number" ? nowMs : Date.now();
  if (l.doNotRestore === true) return "listing marked doNotRestore";
  const status = l.status || "active";
  if (status === "removed") return "listing was taken down (removed)";
  if (l.removedReason) return "listing has a removedReason: " + String(l.removedReason).slice(0, 80);
  if (status !== "active" && status !== "expired") return "listing status is " + status;
  if (!seller) return "seller account missing";
  if (seller.banned === true) return "seller is banned";
  if (seller.suspended === true) {
    const until = toMillis(seller.suspendedUntil);
    if (until === null || until > now) return "seller is suspended";
  }
  return null;
}

// expireListings top-up plan. listings: [{id, data}], sellersById: {uid:
// users doc data | null}. Returns the ids to extend and their new expiry
// (6 months from creation), skipping any listing the guard blocks.
function planTopUp(listings, sellersById, nowMs, lifetimeDays) {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const out = {extend: [], blocked: []};
  for (const {id, data} of listings || []) {
    const created = toMillis(data && data.createdAt);
    const exp = toMillis(data && data.expiresAt);
    if (created === null || exp === null) continue;
    const sixMonths = created + lifetimeDays * DAY_MS;
    if (!(sixMonths > exp && sixMonths > nowMs)) continue;
    const why = restoreBlockReason(data, sellersById[data.sellerId] || null, nowMs);
    if (why) {
      out.blocked.push({id, why});
      continue;
    }
    out.extend.push({id, expiresAtMs: sixMonths});
  }
  return out;
}

module.exports = {restoreBlockReason, planTopUp};

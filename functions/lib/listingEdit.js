"use strict";
// One listing edit and one listing end for every server-side integration
// (seller API, Shopify sync). Moved out of lib/sellerApiCore.js unchanged
// (design 2.2, 2026-12-03) so Shopify sync re-validates and ends listings with
// exactly the seller API's rules. The callers load the listing and re-check
// their own access inside the transaction; this file decides what may change.
//
// Errors are keys.ApiError (status, code, message), the same objects the
// seller API already returns, so its responses are byte-for-byte unchanged.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor
// (test/unit/noMoneyIntegrations.test.js).

const schema = require("./listingSchema");
const {inCheckout, heldUnits} = require("./checkoutHold");
const {ApiError} = require("./sellerApiKeys");

const LOCKED = ["sold", "pending", "pending_payment", "paid", "shipped", "delivered_pending_inspection", "complete"];

const numStr = (v) => (v == null ? "" : String(v).slice(0, 40));

/** API-shaped fields -> validateListingInput's input. */
function toSchemaInput(b, photoCount) {
  return {
    title: b.title, brand: b.brand, category: b.category, cat: b.browse_category,
    condition: b.condition, price: numStr(b.price),
    quantity: b.quantity == null ? "" : numStr(b.quantity),
    description: b.description, specs: b.specs || {}, photoCount,
  };
}

function apiField(f) {
  if (f === "cat") return "browse_category";
  if (f === "photos") return "photo_urls";
  if (f.startsWith("spec:")) return "specs." + f.slice(5);
  return f;
}

function validationError(errors) {
  const list = errors.map((e) => ({field: apiField(e.field), message: e.message}));
  return new ApiError(422, "validation_failed", list[0] ? list[0].message : "Validation failed.", {errors: list});
}

/**
 * What an edit does to the $300+ authenticity review (same rule as
 * updateListing). An edit never clears a rejection, whatever the new price.
 * @param {object} cur @param {boolean} isHighValue
 * @return {string|null} the new authReviewState, or null to leave it alone
 */
function authReviewAfterEdit(cur, isHighValue) {
  if (cur.authReviewState === "rejected") return null;
  if (isHighValue && !cur.requiresAuth) return "pending";
  if (!isHighValue && cur.requiresAuth) return "na";
  return null;
}

/** What the edit asks the total quantity to become, or null. Throws if it can't. */
function patchedQuantity(cur, body, nowMs) {
  const taken = Math.max(0, Number(cur.quantitySold) || 0) + heldUnits(cur, nowMs);
  const bad = (field, message) => validationError([{field, message}]);
  let quantity = null;
  if (body.quantity_available != null) {
    const a = body.quantity_available;
    if (!Number.isInteger(a) || a < 0) throw bad("quantity_available", "quantity_available must be a whole number, 0 or more.");
    if (a === 0) {
      throw new ApiError(400, "use_end", "To mark a listing sold out, send quantity_available: 0 on its own, or POST /v1/listings/{id}/end.");
    }
    quantity = taken + a;
  } else if (body.quantity != null) {
    quantity = body.quantity;
    if (!Number.isInteger(quantity) || quantity < 1) throw bad("quantity", "quantity must be a whole number from 1 to 99.");
    if (quantity < taken) throw bad("quantity", `quantity can't be below the ${taken} already sold or in checkout.`);
  }
  if (quantity > 99) throw bad(body.quantity_available != null ? "quantity_available" : "quantity", "Total quantity can't be more than 99.");
  return quantity;
}

/** The whole listing as it would be after the edit, checked. Throws if it breaks a rule. */
function patchedValue(cur, body, photoCount) {
  const curSpecs = {...(cur.specs || {})}; delete curSpecs.brand;
  const pick = (k, v) => (body[k] != null ? body[k] : v);
  const v = schema.validateListingInput(toSchemaInput({
    title: pick("title", cur.title),
    brand: pick("brand", cur.brand),
    category: pick("category", cur.specCategory),
    browse_category: pick("browse_category", cur.cat),
    condition: pick("condition", cur.condition),
    price: pick("price", cur.ask),
    description: pick("description", cur.desc || ""),
    // Changing category starts its specs fresh; otherwise given keys overlay current ones.
    specs: body.category != null && body.category !== cur.specCategory ? (body.specs || {}) : {...curSpecs, ...(body.specs || {})},
    quantity: 1,
  }, photoCount));
  if (!v.ok) throw validationError(v.errors);
  return v.value;
}

/** Only the fields the edit sent (plus what follows from them). */
function patchedFields(body, value) {
  const has = (...ks) => ks.some((k) => body[k] != null);
  return {
    ...(has("title") ? {title: value.title} : {}),
    ...(has("brand") ? {brand: value.brand} : {}),
    ...(has("condition") ? {condition: value.condition} : {}),
    ...(has("description") ? {desc: value.desc} : {}),
    ...(has("price") ? {ask: value.ask, bid: Math.round(value.ask * 0.9)} : {}),
    ...(has("category", "browse_category") ? {cat: value.cat} : {}),
    ...(has("category") ? {specCategory: value.specCategory} : {}),
    ...(has("category", "specs", "brand") ? {specs: value.specs} : {}),
  };
}

function guardEditable(l) {
  const s = l.status || "active";
  if (s === "pending") throw new ApiError(409, "checkout_in_progress", "A buyer is checking out this listing right now. Retry in a few minutes.");
  if (LOCKED.includes(s)) throw new ApiError(409, "listing_sold", "This listing has sold and can't be changed.");
  if (s === "removed") throw new ApiError(409, "listing_ended", "This listing has ended and can't be changed.");
  if (s === "expired") throw new ApiError(409, "listing_expired", "This listing has expired. The seller can renew it in TeeBox.");
  // "flagged" (a photo that failed its check), other hidden reasons, and any
  // status this file doesn't know: TeeBox is looking at it.
  // test_account (2026-12-05): a test account's listing stays hidden; its
  // seller may still edit it (no edit path changes that status).
  if (s !== "active" && !(s === "hidden" && ["awaiting_payouts", "awaiting_ship_from", "photos_missing", "test_account"].includes(l.hiddenReason))) {
    throw new ApiError(409, "listing_under_review", "This listing is under review by TeeBox and can't be changed right now.");
  }
}

const photosOf = (l) => (Array.isArray(l.photos) ? l.photos : []);

// The photoVariants map is keyed by photo index; keep only entries whose
// source file is still in the new photo list (same as updateListing).
function storagePath(url) {
  const m = String(url || "").match(/\/o\/([^?]+)/);
  if (!m) return null;
  try { const p = decodeURIComponent(m[1]); return p.startsWith("listings/") ? p : null; } catch (_e) { return null; }
}
function rekeyPhotoVariants(prev, nextPhotos) {
  const byPath = new Map();
  for (const v of Object.values(prev || {})) {
    const any = v && (v.w400 || v.w800 || v.w1200);
    const vp = any ? storagePath(any) : null;
    if (vp) byPath.set(vp.replace(/_w(400|800|1200)\.webp$/, ""), v);
  }
  const out = {};
  (nextPhotos || []).forEach((u, j) => { const p = storagePath(u); if (p && byPath.has(p)) out[String(j)] = byPath.get(p); });
  return out;
}

/**
 * The update for one edit, decided on the listing as it is INSIDE the
 * caller's transaction. Throws (ApiError) if the edit can't be saved.
 * @param {object} cur the listing as read in the transaction
 * @param {object} body API-shaped fields to change
 * @param {{stored: string[]|null, degraded: boolean, nowMs: number, FieldValue}} o
 * @return {{update: object, prevPhotos: string[]}}
 */
function editUpdate(cur, body, {stored, degraded, nowMs, FieldValue}) {
  guardEditable(cur); // re-checked inside the transaction: a checkout may have started
  const quantity = patchedQuantity(cur, body, nowMs);
  const prevPhotos = photosOf(cur);
  const value = patchedValue(cur, body, (stored || prevPhotos).length);
  const isHighValue = value.ask >= schema.HIGH_VALUE;
  const update = {
    ...patchedFields(body, value),
    ...(stored ? {photos: stored} : {}),
    ...(quantity != null ? {quantity} : {}),
    requiresAuth: isHighValue, updatedAt: FieldValue.serverTimestamp(),
  };
  if (stored && cur.photoVariants && typeof cur.photoVariants === "object") {
    update.photoVariants = rekeyPhotoVariants(cur.photoVariants, stored);
  }
  const review = authReviewAfterEdit(cur, isHighValue);
  if (review) update.authReviewState = review;
  if (degraded) {
    update.needsReview = true; update.needsReviewReason = "edit_scan_degraded";
    update.needsReviewAt = FieldValue.serverTimestamp();
  }
  // A listing hidden only for missing photos comes back once it has them
  // (2026-11-30: payment-ready or not; live before payouts).
  if (stored && cur.status === "hidden" && cur.hiddenReason === "photos_missing") {
    update.status = "active"; update.hiddenReason = FieldValue.delete();
  }
  return {update, prevPhotos};
}

/**
 * The end of one listing, decided INSIDE the caller's transaction. Refused
 * while a buyer's checkout hold is live, never forced.
 * @param {object} l the listing as read in the transaction
 * @param {object} fields what the caller records (removedReason, removedVia, ...)
 * @return {object|null} the update to write, or null if it already ended
 */
function endUpdate(l, {nowMs, FieldValue, fields}) {
  const s = l.status || "active";
  if (s === "removed") return null;
  // A hold whose window has lapsed no longer counts, same as deleteListing.
  if (inCheckout(l, nowMs)) {
    throw new ApiError(409, "checkout_in_progress", "A buyer is checking out this listing right now, so it can't be ended. Retry in a few minutes.");
  }
  if (s !== "pending" && LOCKED.includes(s)) throw new ApiError(409, "listing_sold", "This listing has already sold.");
  return {status: "removed", ...fields, removedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()};
}

module.exports = {LOCKED, toSchemaInput, apiField, validationError, authReviewAfterEdit, patchedQuantity, patchedValue,
  patchedFields, guardEditable, photosOf, rekeyPhotoVariants, editUpdate, endUpdate};

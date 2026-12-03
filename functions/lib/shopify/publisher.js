"use strict";
// Phase 2 review and publish (design 2.3, 3.x). The seller answers what
// Shopify can't tell us (category, condition, specs), then chooses which
// items to publish. Publishing goes through the SAME create path as the seller
// API (lib/listingCreateWithPhotos.js): same daily caps, same photo checks,
// same text filter, same listing document.
//
// Price and quantity always come from Shopify; the seller's draft can't set them.
// NO payments, payouts, refunds, transfers, orders or the payment processor.

const config = require("./config");
const docs = require("./docs");
const {ShopifyError} = require("./oauth");
const {toListingInput} = require("./mapping");
const {reviewState, AUTO_STATES} = require("./importer");
const schema = require("../listingSchema");
const lc = require("../listingCreate");
const cwp = require("../listingCreateWithPhotos");

const DRAFT_FIELDS = ["title", "brand", "description", "category", "browseCategory", "condition", "specs"];
const MAX_PUBLISH_PER_CALL = 25;
const ITEM_LEASE_MS = 120000;
const SOURCE = "shopify";

const refuse = (code, message, status = 412) => new ShopifyError(code, message, status);

async function ctxFor(deps, shop) {
  const [cfg, conn, app] = await Promise.all([deps.db.doc("config/shopifySync").get(),
    deps.db.doc(`shopifyConnections/${shop}`).get(), deps.db.doc(`shopifyApps/${shop}`).get()]);
  return {cfg: cfg.exists ? cfg.data() : undefined, connection: conn.exists ? conn.data() : null, app: app.exists ? app.data() : null};
}

/** The caller's item, or a refusal that says nothing about other sellers' items. */
async function ownItem(deps, uid, itemId) {
  if (typeof itemId !== "string" || !/^[a-z0-9-]{1,80}_\d{1,20}$/.test(itemId)) throw refuse("not_found", "Item not found.", 404);
  const s = await deps.db.doc(`shopifyItems/${itemId}`).get();
  if (!s.exists || s.data().uid !== uid) throw refuse("not_found", "Item not found.", 404);
  return {ref: s.ref || deps.db.doc(`shopifyItems/${itemId}`), item: s.data()};
}

async function requireWritable(deps, shop, uid) {
  const ctx = await ctxFor(deps, shop);
  const w = config.writesAllowed(ctx, deps.flags);
  if (!w.ok) throw refuse("not_available", "Shopify sync isn't available for this shop right now.", w.why === "paused" ? 503 : 404);
  if (ctx.connection.uid !== uid) throw refuse("not_found", "Item not found.", 404);
  return ctx;
}

/** Only the fields a seller may set, as plain short strings. Pure. */
function cleanDraft(raw) {
  const d = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const k of DRAFT_FIELDS) {
    if (d[k] == null) continue;
    if (k === "specs") {
      if (typeof d.specs !== "object" || Array.isArray(d.specs)) continue;
      out.specs = Object.fromEntries(Object.entries(d.specs).slice(0, 30)
          .filter(([sk, sv]) => /^[a-zA-Z0-9_]{1,40}$/.test(sk) && (typeof sv === "string" || typeof sv === "number"))
          .map(([sk, sv]) => [sk, String(sv).slice(0, 200)]));
    } else if (typeof d[k] === "string") out[k] = d[k].slice(0, k === "description" ? 5000 : 200);
  }
  return out;
}

/**
 * Save the seller's answers for one item and re-check it.
 * `applyToProductType`: remember the category for every item of this product type.
 */
async function saveReview(deps, {uid, itemId, draft, applyToProductType}) {
  const {ref, item} = await ownItem(deps, uid, itemId);
  await requireWritable(deps, item.shopDomain, uid);
  if (!AUTO_STATES.includes(item.state)) throw refuse("item_locked", "This item is already published or skipped.", 409);
  const next = {...(item.draft || {}), ...cleanDraft(draft)};
  const r = reviewState(item, next);
  await ref.update({draft: next, state: r.state, validation: r.validation, updatedAt: deps.serverNow()});
  const pt = item.snapshot && item.snapshot.productType;
  if (applyToProductType && pt && next.category) {
    const conn = deps.db.doc(`shopifyConnections/${item.shopDomain}`);
    const c = (await conn.get()).data() || {};
    const map = {...(c.categoryMap || {})};
    if (Object.keys(map).length < 200 || pt in map) {
      map[pt] = String(next.category).slice(0, 60);
      await conn.update({categoryMap: map, updatedAt: deps.serverNow()});
    }
  }
  return {itemId, state: r.state, errors: r.validation.errors};
}

/** skip / unskip one item. */
async function setItem(deps, {uid, itemId, action}) {
  const {ref, item} = await ownItem(deps, uid, itemId);
  await requireWritable(deps, item.shopDomain, uid);
  if (action === "skip") {
    if (!AUTO_STATES.includes(item.state)) throw refuse("item_locked", "This item is already published.", 409);
    await ref.update({state: "skipped", updatedAt: deps.serverNow()});
    return {itemId, state: "skipped"};
  }
  if (action === "unskip") {
    if (item.state !== "skipped") return {itemId, state: item.state};
    const r = reviewState(item, item.draft || {});
    await ref.update({state: r.state, validation: r.validation, updatedAt: deps.serverNow()});
    return {itemId, state: r.state};
  }
  throw refuse("bad_request", "Unknown action.", 400);
}

/** Queue up to 25 ready items for publishing. The worker publishes them one at a time. */
async function queuePublish(deps, {uid, shop, itemIds}) {
  if (!Array.isArray(itemIds) || !itemIds.length) throw refuse("bad_request", "Choose at least one item.", 400);
  if (itemIds.length > MAX_PUBLISH_PER_CALL) throw refuse("bad_request", `Publish at most ${MAX_PUBLISH_PER_CALL} items at a time.`, 400);
  await requireWritable(deps, shop, uid);
  const queued = []; const skipped = [];
  for (const id of [...new Set(itemIds)]) {
    let own;
    try { own = await ownItem(deps, uid, id); } catch (_e) { skipped.push({itemId: id, why: "not_found"}); continue; }
    if (own.item.shopDomain !== shop) { skipped.push({itemId: id, why: "not_found"}); continue; }
    const ok = await deps.db.runTransaction(async (tx) => {
      const s = await tx.get(own.ref);
      const it = s.exists ? s.data() : null;
      // A ready item, or one whose listing was made but whose photos failed (a retry finishes it).
      if (!it || !(it.state === "ready" && !it.listingId) && !(it.state === "error" && it.listingId)) return false;
      tx.update(own.ref, {state: "publishing", publishQueuedAtMs: deps.now(), lastError: null, updatedAt: deps.serverNow()});
      return true;
    });
    if (ok) queued.push(id); else skipped.push({itemId: id, why: "not_ready"});
  }
  return {queued, skipped};
}

/** Take the item for publishing; null if another worker has it or it moved on. */
async function leaseForPublish(deps, ref, holder) {
  return deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const it = s.exists ? s.data() : null;
    if (!it || it.state !== "publishing") return null;
    if (it.lease && it.lease.holder !== holder && Number(it.lease.until) > deps.now()) return null;
    tx.update(ref, {lease: {holder, until: deps.now() + ITEM_LEASE_MS}});
    return it;
  });
}

const scanFieldsOf = (value) => ({title: value.title, brand: value.brand, desc: value.desc,
  cat: value.cat, condition: value.condition, ...schema.specScanFields(value.specs)});

/**
 * Publish one queued item. Deps add {auth, FieldValue, Timestamp, nowMs, fetchPhoto,
 * storePhoto, isPhotoUrl, scanText, logError} (the seller API's photo deps).
 * @return {Promise<{state: string, listingId?: string, error?: string}>}
 */
async function publishOne(deps, itemId) {
  const ref = deps.db.doc(`shopifyItems/${itemId}`);
  const holder = deps.holder || "publish";
  const item = await leaseForPublish(deps, ref, holder);
  if (!item) return {state: "skipped"};
  const fail = async (code) => {
    await ref.update({state: "error", lease: null, lastError: code, updatedAt: deps.serverNow()});
    return {state: "error", error: code};
  };
  const ctx = await ctxFor(deps, item.shopDomain);
  if (!config.writesAllowed(ctx, deps.flags).ok || ctx.connection.uid !== item.uid) return fail("not_available");

  const v = schema.validateListingInput(toListingInput(item, item.draft || {}));
  if (!v.ok) return fail("validation_failed");
  let seller;
  try { seller = await lc.assertSellerCanList({db: deps.db, auth: deps.auth, uid: item.uid}); } catch (_e) { return fail("seller_cannot_list"); }
  const scan = await deps.scanText(scanFieldsOf(v.value), item.uid);
  if (scan && scan.clean === false) return fail("content_violation");

  const urls = ((item.snapshot && item.snapshot.imageUrls) || []).slice(0, schema.MAX_PHOTOS);
  const err = (code) => () => Object.assign(new Error(code), {code});
  try {
    const {listingId} = await cwp.createListingWithPhotos(deps, {
      uid: item.uid, user: seller.user, value: v.value, urls, seller, source: SOURCE, resumeListingId: item.listingId || null,
      logLabel: "shopifyPublish",
      // The listing, its Shopify link and the item's listingId land together or not at all.
      withTx: async (tx, newId) => {
        const [cs, is] = await tx.getAll(deps.db.doc(`shopifyConnections/${item.shopDomain}`), ref);
        const c = cs.exists ? cs.data() : null;
        const it = is.exists ? is.data() : null;
        if (!c || c.status !== "active" || c.uid !== item.uid) throw Object.assign(new Error("connection_not_active"), {code: "connection_not_active"});
        if (!it || it.state !== "publishing" || it.listingId) throw Object.assign(new Error("item_moved_on"), {code: "item_moved_on"});
        tx.set(deps.db.doc(`shopifyLinks/${newId}`), docs.buildLinkDoc({shopDomain: item.shopDomain, itemId, uid: item.uid, now: deps.serverNow()}));
        tx.update(ref, {listingId: newId, teeboxSoldSynced: 0, updatedAt: deps.serverNow()});
      },
      errors: {dailyLimit: err("daily_limit_reached"), photoLimit: err("photo_limit_reached"), photoShort: err("photo_fetch_failed")},
    });
    await ref.update({state: "live", lease: null, lastError: null, publishedAtMs: deps.now(), updatedAt: deps.serverNow()});
    return {state: "live", listingId};
  } catch (e) {
    return fail(String((e && e.code) || "publish_failed").slice(0, 60));
  }
}

module.exports = {DRAFT_FIELDS, MAX_PUBLISH_PER_CALL, SOURCE, cleanDraft, saveReview, setItem, queuePublish, publishOne, ownItem};

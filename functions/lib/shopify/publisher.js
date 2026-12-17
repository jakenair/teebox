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
const {reviewState, withDefaults, AUTO_STATES, connectionUsable} = require("./importer");
const schema = require("../listingSchema");
const lc = require("../listingCreate");
const cwp = require("../listingCreateWithPhotos");
const policy = require("../storeSync/policy");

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
  const {connection} = await requireWritable(deps, item.shopDomain, uid);
  const locked = () => refuse("item_locked", "This item is already published or skipped.", 409);
  if (!AUTO_STATES.includes(item.state)) throw locked();
  const {next, r} = await deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref); const cur = s.exists ? s.data() : null;
    if (!cur || !AUTO_STATES.includes(cur.state)) throw locked();
    const d = {...(cur.draft || {}), ...cleanDraft(draft)};
    const v = reviewState(cur, withDefaults(d, connection));
    // A listing that was already made stays "error" until the publisher finishes it.
    const state = cur.listingId && v.state === "ready" ? "error" : v.state;
    tx.update(ref, {draft: d, state, validation: v.validation, lastError: cur.listingId ? cur.lastError || null : null, retryAtMs: null, publishAttempts: 0, updatedAt: deps.serverNow()});
    return {next: d, r: {...v, state}};
  });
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
  const {connection} = await requireWritable(deps, item.shopDomain, uid);
  if (action === "skip") {
    if (!AUTO_STATES.includes(item.state)) throw refuse("item_locked", "This item is already published.", 409);
    await ref.update({state: "skipped", updatedAt: deps.serverNow()});
    return {itemId, state: "skipped"};
  }
  if (action === "unskip") {
    if (item.state !== "skipped") return {itemId, state: item.state};
    const r = reviewState(item, withDefaults(item.draft, connection));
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
  const pol = await policy.sellerPolicy(deps.db, uid);
  if (!pol.ready) throw refuse("setup_needed", "Turn on payouts and add a ship-from address first.");
  const busy = await deps.db.collection("shopifyItems").where("shopDomain", "==", shop).where("state", "==", "publishing").get();
  const room = policy.roomFor({cap: pol.cap, live: await policy.liveCount(deps.db, uid) + busy.docs.length});
  const queued = []; const skipped = [];
  for (const id of [...new Set(itemIds)]) {
    if (queued.length >= room) { skipped.push({itemId: id, why: "limit"}); continue; }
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

/** Move an item out of "publishing", unless something else already did (a disconnect, a takedown). */
async function settle(deps, ref, fields) {
  return deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists || s.data().state !== "publishing") return false;
    tx.update(ref, {lease: null, ...fields, updatedAt: deps.serverNow()});
    return true;
  });
}

// A started sync tries these again by itself; nothing is wrong with the item.
const WAIT = {daily_limit_reached: 6 * 3600000, photo_limit_reached: 6 * 3600000, seller_cannot_list: 3600000, not_available: 3600000, setup_needed: 0};
/** Daily create allowance for a sync: the seller's live cap is the real limit, so this only stops a runaway. Pure. */
const dailyCapFor = (cap) => (cap === null ? 1000 : Math.min(1000, Math.max(policy.MAX_NEW_PER_RUN, cap)));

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
  const ctx = await ctxFor(deps, item.shopDomain);
  const started = !!ctx.connection && ctx.connection.started === true;
  const fail = async (code, extra) => {
    const cur = await ref.get();
    const made = cur.exists && !!cur.data().listingId;
    const waits = started && !made && code in WAIT;
    const state = waits ? "ready" : "error";
    await settle(deps, ref, {state, lastError: code, retryAtMs: deps.now() + (waits ? WAIT[code] : 15 * 60000),
      ...(waits ? {} : {publishAttempts: (Number(item.publishAttempts) || 0) + 1}), ...extra});
    return {state: (extra && extra.state) || state, error: code};
  };
  if (!config.writesAllowed(ctx, deps.flags).ok || ctx.connection.uid !== item.uid) return fail("not_available");

  const pol = await policy.sellerPolicy(deps.db, item.uid);
  if (!pol.ready) return fail("setup_needed");
  const draft = withDefaults(item.draft, ctx.connection);
  const v = schema.validateListingInput(toListingInput(item, draft));
  if (!v.ok) return fail("validation_failed", started && !item.listingId ? {state: "needs_info", validation: reviewState(item, draft).validation} : undefined);
  let seller;
  try { seller = await lc.assertSellerCanList({db: deps.db, auth: deps.auth, uid: item.uid}); } catch (_e) { return fail("seller_cannot_list"); }
  const scan = await deps.scanText(scanFieldsOf(v.value), item.uid);
  if (scan && scan.clean === false) return fail("content_violation");

  const urls = ((item.snapshot && item.snapshot.imageUrls) || []).slice(0, schema.MAX_PHOTOS);
  const err = (code) => () => Object.assign(new Error(code), {code});
  try {
    const {listingId} = await cwp.createListingWithPhotos(deps, {
      // The bulk-upload limits (25 or 200 a day) are for uploads; a sync run has its own.
      uid: item.uid, user: {...seller.user, bulkDailyCap: dailyCapFor(pol.cap)}, value: v.value, urls, seller: {...seller, cap: dailyCapFor(pol.cap)},
      source: SOURCE, preapproved: pol.featured, resumeListingId: item.listingId || null,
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
    await settle(deps, ref, {state: "live", lastError: null, retryAtMs: null, publishAttempts: 0, endedReason: null, publishedAtMs: deps.now(),
      listedPrice: v.value.price, sourcePrice: null, priceDiffers: false});
    await policy.record(deps, {uid: item.uid, source: SOURCE, kind: "added", title: v.value.title, itemId, listingId});
    return {state: "live", listingId};
  } catch (e) {
    return fail(String((e && e.code) || "publish_failed").slice(0, 60));
  }
}

const {REASONS} = require("./mapping");
const PAGE_ITEMS = 200;

/**
 * One item as the review page shows it. Shopify's price, quantity and photos
 * are read-only; condition is never suggested.
 */
function reviewView(id, it) {
  const snap = it.snapshot || {};
  const sug = it.suggested || {};
  return {
    itemId: id, state: it.state, listingId: it.listingId || null,
    title: (it.mapped && it.mapped.title) || snap.productTitle || "", variantTitle: snap.variantTitle || "", sku: snap.sku || "",
    brand: (it.mapped && it.mapped.brand) || "", price: snap.price || null,
    quantity: (it.mapped && it.mapped.quantity) || 0, photos: (snap.imageUrls || []).slice(0, 10),
    productType: snap.productType || "",
    suggested: {category: sug.category || null, categoryFrom: sug.categoryFrom || null, specs: sug.specs || {}},
    draft: it.draft || {}, errors: ((it.validation && it.validation.errors) || []).slice(0, 30),
    blocked: it.blockedReason ? {reason: it.blockedReason, message: (REASONS[it.blockedReason] || {}).message || "",
      fix: (REASONS[it.blockedReason] || {}).fix || ""} : null,
    lastError: it.state === "error" ? it.lastError || null : null,
    backInStock: it.backInStock === true, endedBySeller: it.listingRemovedBySeller === true,
  };
}

/** The seller's imported items for one shop (the review page). */
async function listItems(deps, {uid, shop}) {
  const ctx = await ctxFor(deps, shop);
  if (!ctx.connection || ctx.connection.uid !== uid || !connectionUsable(ctx, deps.flags)) { // reading is fine while paused
    throw refuse("not_available", "Shopify sync isn't available for this shop right now.", 404);
  }
  const q = await deps.db.collection("shopifyItems").where("shopDomain", "==", shop).get();
  const items = q.docs.filter((d) => d.data().uid === uid).slice(0, PAGE_ITEMS).map((d) => reviewView(d.id, d.data()));
  const order = {needs_info: 0, ready: 1, error: 2, publishing: 3, blocked: 4, live: 5, held: 6, ended: 7, skipped: 8};
  items.sort((a, b) => (order[a.state] - order[b.state]) || a.title.localeCompare(b.title));
  const imp = await deps.db.collection("shopifyImports").where("shopDomain", "==", shop).get();
  const last = imp.docs.map((d) => d.data()).sort((a, b) => (b.startedAtMs || 0) - (a.startedAtMs || 0))[0] || null;
  return {shopDomain: shop, shopName: ctx.connection.shopName || "", paused: config.readSyncConfig(ctx.cfg).paused, items, truncated: q.docs.length > PAGE_ITEMS,
    importStatus: last ? {status: last.status, items: last.items || 0, startedAtMs: last.startedAtMs || null} : null};
}

module.exports = {settle, dailyCapFor, listItems, reviewView, DRAFT_FIELDS, MAX_PUBLISH_PER_CALL, SOURCE, cleanDraft, saveReview, setItem, queuePublish, publishOne, ownItem};

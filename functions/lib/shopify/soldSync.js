"use strict";
// Phase 4: a TeeBox sale lowers the seller's Shopify stock (design 4.3).
// Reads the listing's quantitySold ONLY: no order, payment, PaymentIntent or
// payout field is read or written. The Shopify write is
// inventoryAdjustQuantities with a negative delta, a compare-and-set on the
// count we just read (changeFromQuantity), and an idempotency key per sold
// count (teebox-{listingId}-sold-{quantitySold}), so a retry never takes the
// stock down twice.
//
// If Shopify had fewer units than TeeBox sold (a double sale), this records
// doubleSaleSuspected on the item and creates shopifyDoubleSales/{listingId}_{sold}
// (deterministic id: one record per incident, design 5.6). Creating that record
// is the hand-off: shopifyDoubleSaleAlert emails the founder and the seller,
// shopifyDoubleSaleWorker re-reads Shopify a few minutes later
// (lib/shopify/doubleSaleConfirm.js), and the refund itself is decided and made
// OUTSIDE the Shopify files (founder, 2026-12-11). Nothing in
// this file touches an order or a payment.
//
// 2026-12-11 fixes:
//  - a push that fails (Shopify down, lease busy, sync unavailable) is flagged
//    soldPushPending and retried by reconcile (retryPendingPushes); before, it
//    was never tried again.
//  - when the sold count goes DOWN (a refund), teeboxSoldSynced follows it and
//    soldEpoch goes up, so the next sale is pushed (new idempotency key) and a
//    sold-out item whose listing may come back is checked by reconcile again.

const config = require("./config");
const shopApi = require("./shopApi");
const {connectionUsable} = require("./importer");
const vault = require("../listingVault");

const ITEM_LEASE_MS = 60000;
const MAX_STALE_RETRIES = 2;

/** Did this listing write sell units? Pure; quantitySold only. */
function soldIncreased(before, after) {
  const b = Math.max(0, Number(before && before.quantitySold) || 0);
  const a = Math.max(0, Number(after && after.quantitySold) || 0);
  return a > b;
}

/**
 * The trigger's first check: a listing made by Shopify sync whose sold count
 * went up. Pure, no reads; every other listing update stops here.
 */
function shouldPush(before, after) {
  return !!after && after.source === "shopify" && soldIncreased(before, after);
}

async function leaseItem(deps, ref, holder) {
  return deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const it = s.exists ? s.data() : null;
    if (!it) return null;
    if (it.lease && it.lease.holder !== holder && Number(it.lease.until) > deps.now()) return null;
    tx.update(ref, {lease: {holder, until: deps.now() + ITEM_LEASE_MS}});
    return it;
  });
}

/** shopifyDoubleSales/{id} id for one incident: the listing and its sold count. */
function doubleSaleId(listingId, sold, epoch) {
  const e = Math.max(0, Math.trunc(Number(epoch) || 0));
  return `${listingId}_${sold}` + (e ? `_e${e}` : "");
}

/** Did this listing write give units back (a refund)? Pure; quantitySold only. */
function soldDecreased(before, after) {
  if (!after || after.source !== "shopify") return false;
  const b = Math.max(0, Number(before && before.quantitySold) || 0);
  const a = Math.max(0, Number(after.quantitySold) || 0);
  return a < b;
}

/**
 * The double-sale record (design 5.6, alert-only fields). Pure. Holds ids and
 * counts from the sync only; who bought on either side is not known here.
 */
function doubleSaleRecord({listingId, sold, item, itemId, available, units, nowMs, at}) {
  const snap = (item && item.snapshot) || {};
  return {id: doubleSaleId(listingId, sold, item && item.soldEpoch), data: {
    listingId, itemId, shopDomain: item.shopDomain, sellerId: item.uid, soldCount: sold,
    productGid: item.productGid || null, variantGid: item.variantGid || null, inventoryItemGid: item.inventoryItemGid || null,
    productTitle: String(snap.productTitle || "").slice(0, 200), variantTitle: String(snap.variantTitle || "").slice(0, 120),
    sku: String(snap.sku || "").slice(0, 80),
    detectedBy: "listing_trigger", detectedAtMs: nowMs, detectedAt: at,
    shopifyAvailable: available, teeboxUnsyncedUnits: units, shortfallUnits: Math.max(0, units - Math.max(0, available)),
    status: "detected", open: true,
  }};
}

/** Create the record once; a retry of the same incident finds it and leaves it. */
async function recordDoubleSale(deps, {id, data}) {
  try {
    await deps.db.doc(`shopifyDoubleSales/${id}`).create(data);
    return "created";
  } catch (e) {
    if (e && (e.code === 6 || e.code === "already-exists" || /ALREADY_EXISTS/.test(String(e.message)))) return "exists";
    throw e;
  }
}

/**
 * Push every TeeBox sale of one listing to Shopify that hasn't been pushed yet.
 * Safe to repeat. @return {Promise<string>} what happened
 */
async function pushSold(deps, listingId) {
  const link = await deps.db.doc(`shopifyLinks/${listingId}`).get();
  if (!link.exists) return "not_synced";
  const {itemId, shopDomain} = link.data();
  const ref = deps.db.doc(`shopifyItems/${itemId}`);
  const holder = deps.holder || "sold";
  const item = await leaseItem(deps, ref, holder);
  if (!item) {
    // Another worker holds the item. Flag it so reconcile pushes this sale (no lease needed for a flag).
    await ref.update({soldPushPending: true}).catch(() => {});
    return "busy";
  }
  const release = (fields) => ref.update({lease: null, updatedAt: deps.serverNow(), ...fields});
  if (item.listingId !== listingId || item.shopDomain !== shopDomain) { await release({}); return "not_synced"; }

  const [cfg, conn, app, lsnap] = await Promise.all([deps.db.doc("config/shopifySync").get(),
    deps.db.doc(`shopifyConnections/${shopDomain}`).get(), deps.db.doc(`shopifyApps/${shopDomain}`).get(),
    vault.get(deps.db, listingId)]);
  const ctx = {cfg: cfg.exists ? cfg.data() : undefined, connection: conn.exists ? conn.data() : null, app: app.exists ? app.data() : null};
  // A paused sync still lowers Shopify stock (pausing stops TeeBox listing
  // changes, not the protection against selling the same unit twice).
  if (!connectionUsable(ctx, deps.flags) || ctx.connection.uid !== item.uid) {
    await release({lastError: "sold_sync_unavailable", soldPushPending: true}); return "unavailable";
  }
  const sold = Math.max(0, Number(lsnap.exists && lsnap.data().quantitySold) || 0); // the ONLY listing field read
  const synced = Math.max(0, Number(item.teeboxSoldSynced) || 0);
  const units = sold - synced;
  const epoch = Math.max(0, Number(item.soldEpoch) || 0);
  if (units <= 0) {
    // sold below synced: a refund gave units back and the decrease hook was missed. Follow it down.
    await release({soldPushPending: false, ...(units < 0 ? {teeboxSoldSynced: sold, soldEpoch: epoch + 1} : {})});
    return "up_to_date";
  }

  for (let attempt = 0; attempt <= MAX_STALE_RETRIES; attempt++) {
    let s; let r;
    try {
      s = await shopApi.itemState(deps, {shop: shopDomain, locationGid: ctx.connection.locationGid, inventoryItemGid: item.inventoryItemGid});
      if (!s.exists || s.available == null) {
        await release({lastError: "shopify_item_missing", soldSyncBlocked: true}); return "item_missing";
      }
      r = await shopApi.decrementStock(deps, {shop: shopDomain, inventoryItemGid: item.inventoryItemGid,
        locationGid: ctx.connection.locationGid, units, changeFrom: s.available, listingId, quantitySold: sold, epoch});
    } catch (e) {
      await release({lastError: String((e && e.code) || "shopify_error").slice(0, 60), soldPushPending: true}); return "retry";
    }
    if (r.ok) {
      const oversold = s.available < units;
      let recordFailed = false;
      if (oversold) {
        try {
          await recordDoubleSale(deps, doubleSaleRecord({listingId, sold, item, itemId: ref.id, available: s.available, units,
            nowMs: deps.now(), at: deps.serverNow()}));
        } catch (e) {
          recordFailed = true; // the item flag below still marks it; the reconcile sweep re-creates the record
          if (deps.log) deps.log.error("shopify: double-sale record failed", {listingId, error: String((e && e.code) || "unexpected")});
        }
      }
      await release({teeboxSoldSynced: sold, lastError: null, soldSyncBlocked: false, soldPushPending: false, lastAvailable: s.available - units,
        ...(oversold ? {doubleSaleSuspected: true, doubleSaleAtMs: deps.now(), doubleSaleSold: sold, doubleSaleAvailable: s.available,
          doubleSaleUnits: units, doubleSaleRecordPending: recordFailed} : {})});
      await deps.db.collection("shopifySyncLog").add({shopDomain, itemId, listingId, direction: "teebox_to_shopify",
        outcome: oversold ? "decremented_oversold" : "decremented", units, atMs: deps.now(),
        expireAt: deps.at(deps.now() + config.SYNC_LOG_TTL_DAYS * 86400000)}).catch(() => {});
      return oversold ? "decremented_oversold" : "decremented";
    }
    if (!r.stale) { await release({lastError: String(r.code || "adjust_refused").slice(0, 60), soldPushPending: true}); return "refused"; }
    // Stale: Shopify's count moved between our read and the write. Read again.
  }
  await release({lastError: "adjust_stale", soldPushPending: true});
  return "retry";
}

/**
 * Reconcile sweep: re-create any double-sale record whose first write failed
 * (item.doubleSaleRecordPending). Bounded; safe to repeat.
 */
async function retryPendingRecords(deps, shop) {
  const q = await deps.db.collection("shopifyItems").where("shopDomain", "==", shop).where("doubleSaleRecordPending", "==", true).get();
  let made = 0;
  for (const d of q.docs.slice(0, 20)) {
    const it = d.data();
    if (!it.listingId || !it.doubleSaleSold) continue;
    await recordDoubleSale(deps, doubleSaleRecord({listingId: it.listingId, sold: it.doubleSaleSold, item: it, itemId: d.id,
      available: Number(it.doubleSaleAvailable) || 0, units: Number(it.doubleSaleUnits) || 0, nowMs: deps.now(), at: deps.serverNow()}));
    await d.ref.update({doubleSaleRecordPending: false});
    made++;
  }
  return made;
}

/**
 * Reconcile sweep (2026-12-11): sales whose Shopify decrease failed or was
 * skipped (soldPushPending). Bounded; pushSold is safe to repeat.
 */
async function retryPendingPushes(deps, shop, {max = 20} = {}) {
  const q = await deps.db.collection("shopifyItems").where("shopDomain", "==", shop).where("soldPushPending", "==", true).get();
  const out = [];
  for (const d of q.docs.slice(0, max)) {
    const it = d.data();
    if (!it.listingId) { await d.ref.update({soldPushPending: false}); continue; }
    out.push(await pushSold(deps, it.listingId));
  }
  return out;
}

/**
 * The listing's sold count went down (a refund). Lower teeboxSoldSynced with
 * it and start a new epoch, so the next sale is pushed with a fresh key; and
 * put an "ended" item back under reconcile's eye when `revive` (the listing was
 * not taken down by Shopify sync), so a relisted listing follows Shopify again.
 * @return {Promise<string>}
 */
async function noteSoldDecrease(deps, listingId, {revive = false} = {}) {
  const link = await deps.db.doc(`shopifyLinks/${listingId}`).get();
  if (!link.exists) return "not_synced";
  const ref = deps.db.doc(`shopifyItems/${link.data().itemId}`);
  return deps.db.runTransaction(async (tx) => {
    const [is, lsnap] = [await tx.get(ref), await vault.get(deps.db, listingId, tx)];
    if (!is.exists || is.data().listingId !== listingId) return "not_synced";
    const it = is.data();
    const sold = Math.max(0, Number(lsnap.exists && lsnap.data().quantitySold) || 0);
    const synced = Math.max(0, Number(it.teeboxSoldSynced) || 0);
    const u = {};
    if (sold < synced) { u.teeboxSoldSynced = sold; u.soldEpoch = Math.max(0, Number(it.soldEpoch) || 0) + 1; }
    if (revive && it.state === "ended" && !it.listingRemovedBySeller) u.state = "live";
    if (!Object.keys(u).length) return "unchanged";
    tx.update(ref, {...u, updatedAt: deps.serverNow()});
    return u.state ? "lowered_revived" : "lowered";
  });
}

/** May an ended item be looked at again after a refund? Not when Shopify sync itself took the listing down. Pure. */
function revivable(after) {
  return !!after && !(after.status === "removed" && after.removedVia === "shopify");
}


const MAX_RESTOCK_ATTEMPTS = 8;

/** Safe Firestore doc id for an order id. */
function restockDocId(orderId) {
  const id = String(orderId || "");
  return /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : null;
}

/**
 * Queue one restock for a fully refunded TeeBox order. Create-once: a second
 * call for the same order leaves the existing request (done or pending) alone.
 * Called from the refund path, which is outside the Shopify files.
 */
async function queueRestock(db, {orderId, listingId, units}) {
  const id = restockDocId(orderId);
  if (!id || !listingId) return "skipped";
  const n = Math.max(1, Math.min(shopApi.MAX_RESTOCK_UNITS, Math.trunc(Number(units) || 1)));
  try {
    await db.doc(`shopifyRestockRequests/${id}`).create({
      orderId: id, listingId: String(listingId), units: n, status: "pending", attempts: 0,
      createdAtMs: Date.now(),
    });
    return "queued";
  } catch (e) {
    if (e && (e.code === 6 || e.code === "already-exists" || /ALREADY_EXISTS|already exists/i.test(String(e.message)))) return "exists";
    throw e;
  }
}

async function doubleSaleOwnsRestock(deps, listingId, orderId) {
  const q = await deps.db.collection("shopifyDoubleSales").where("listingId", "==", listingId).limit(20).get();
  for (const d of q.docs) {
    const r = d.data() || {};
    if (r.cancelledOrderId === orderId) return true;
    // An open incident may still put this unit back itself (undo). Don't add it twice.
    if (r.open === true) return true;
  }
  return false;
}

/**
 * Put a refunded order's units back on the seller's Shopify stock, once.
 * The request doc shopifyRestockRequests/{orderId} is the idempotency marker.
 * @return {Promise<string>}
 */
async function pushRestock(deps, orderId) {
  const id = restockDocId(orderId);
  if (!id) return "bad_order";
  const reqRef = deps.db.doc(`shopifyRestockRequests/${id}`);
  const reqSnap = await reqRef.get();
  if (!reqSnap.exists) return "missing";
  const req = reqSnap.data() || {};
  if (req.status === "done" || req.status === "skipped") return req.status === "done" ? "already_restocked" : "skipped";

  const listingId = String(req.listingId || "");
  const units = Math.max(1, Math.min(shopApi.MAX_RESTOCK_UNITS, Math.trunc(Number(req.units) || 1)));
  const finish = async (status, outcome, extra) => {
    await reqRef.set({status, outcome, updatedAtMs: deps.now(), ...(extra || {})}, {merge: true});
    return outcome;
  };
  const retryLater = async (why) => {
    const attempts = (Number(req.attempts) || 0) + 1;
    const status = attempts >= MAX_RESTOCK_ATTEMPTS ? "failed" : "pending";
    await reqRef.set({status, outcome: why, attempts, lastError: why, updatedAtMs: deps.now()}, {merge: true});
    await deps.db.collection("shopifySyncLog").add({listingId, orderId: id, direction: "teebox_to_shopify",
      outcome: status === "failed" ? "restock_failed" : "restock_retry", reason: why, atMs: deps.now(),
      expireAt: deps.at(deps.now() + config.SYNC_LOG_TTL_DAYS * 86400000)}).catch(() => {});
    return status === "failed" ? "failed" : "retry";
  };

  const link = listingId ? await deps.db.doc(`shopifyLinks/${listingId}`).get() : null;
  if (!link || !link.exists) return finish("skipped", "not_synced");
  if (await doubleSaleOwnsRestock(deps, listingId, id)) {
    await deps.db.collection("shopifySyncLog").add({listingId, orderId: id, direction: "teebox_to_shopify",
      outcome: "restock_skipped_double_sale", atMs: deps.now(),
      expireAt: deps.at(deps.now() + config.SYNC_LOG_TTL_DAYS * 86400000)}).catch(() => {});
    return finish("skipped", "double_sale");
  }

  const {itemId, shopDomain} = link.data();
  const ref = deps.db.doc(`shopifyItems/${itemId}`);
  const holder = deps.holder || "restock";
  const item = await leaseItem(deps, ref, holder);
  if (!item) return retryLater("busy");
  const release = (fields) => ref.update({lease: null, updatedAt: deps.serverNow(), ...fields});
  if (item.listingId !== listingId || item.shopDomain !== shopDomain) {
    await release({});
    return finish("skipped", "not_synced");
  }

  const [cfg, conn, app] = await Promise.all([deps.db.doc("config/shopifySync").get(),
    deps.db.doc(`shopifyConnections/${shopDomain}`).get(), deps.db.doc(`shopifyApps/${shopDomain}`).get()]);
  const ctx = {cfg: cfg.exists ? cfg.data() : undefined, connection: conn.exists ? conn.data() : null, app: app.exists ? app.data() : null};
  if (!connectionUsable(ctx, deps.flags) || ctx.connection.uid !== item.uid) {
    await release({});
    return retryLater("unavailable");
  }

  for (let attempt = 0; attempt <= MAX_STALE_RETRIES; attempt++) {
    let s; let r;
    try {
      s = await shopApi.itemState(deps, {shop: shopDomain, locationGid: ctx.connection.locationGid, inventoryItemGid: item.inventoryItemGid});
      if (!s.exists || s.available == null) {
        await release({lastError: "shopify_item_missing"});
        return finish("skipped", "item_missing");
      }
      r = await shopApi.restockOrder(deps, {shop: shopDomain, inventoryItemGid: item.inventoryItemGid,
        locationGid: ctx.connection.locationGid, units, changeFrom: s.available, listingId, orderId: id});
    } catch (e) {
      await release({lastError: String((e && e.code) || "shopify_error").slice(0, 60)});
      return retryLater(String((e && e.code) || "shopify_error").slice(0, 60));
    }
    if (r.ok) {
      await release({lastAvailable: s.available + units, lastError: null});
      await deps.db.collection("shopifySyncLog").add({shopDomain, itemId, listingId, orderId: id,
        direction: "teebox_to_shopify", outcome: "restocked", units, atMs: deps.now(),
        expireAt: deps.at(deps.now() + config.SYNC_LOG_TTL_DAYS * 86400000)}).catch(() => {});
      return finish("done", "restocked", {units});
    }
    if (!r.stale) {
      await release({lastError: String(r.code || "adjust_refused").slice(0, 60)});
      return retryLater(String(r.code || "adjust_refused").slice(0, 60));
    }
  }
  await release({lastError: "adjust_stale"});
  return retryLater("adjust_stale");
}

/** Reconcile: retry restock requests that are still pending. Bounded. */
async function retryPendingRestocks(deps, {max = 20} = {}) {
  const q = await deps.db.collection("shopifyRestockRequests").where("status", "==", "pending").limit(max).get();
  const out = [];
  for (const d of q.docs) out.push(await pushRestock(deps, d.id));
  return out;
}

module.exports = {soldDecreased, noteSoldDecrease, revivable, retryPendingPushes, shouldPush, soldIncreased, pushSold, MAX_STALE_RETRIES, doubleSaleId, doubleSaleRecord, recordDoubleSale,
  retryPendingRecords, queueRestock, pushRestock, retryPendingRestocks};

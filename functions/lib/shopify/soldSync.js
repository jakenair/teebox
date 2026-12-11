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
// is the hand-off to shopifyDoubleSaleAlert, which only ALERTS (owner + seller
// email, opsAlert). Section 5 (automatic cancel and refund) is NOT built and
// must not be.

const config = require("./config");
const shopApi = require("./shopApi");
const {connectionUsable} = require("./importer");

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
function doubleSaleId(listingId, sold) { return `${listingId}_${sold}`; }

/**
 * The double-sale record (design 5.6, alert-only fields). Pure. Holds ids and
 * counts from the sync only; who bought on either side is not known here.
 */
function doubleSaleRecord({listingId, sold, item, itemId, available, units, nowMs, at}) {
  const snap = (item && item.snapshot) || {};
  return {id: doubleSaleId(listingId, sold), data: {
    listingId, itemId, shopDomain: item.shopDomain, sellerId: item.uid, soldCount: sold,
    productGid: item.productGid || null, variantGid: item.variantGid || null, inventoryItemGid: item.inventoryItemGid || null,
    productTitle: String(snap.productTitle || "").slice(0, 200), variantTitle: String(snap.variantTitle || "").slice(0, 120),
    sku: String(snap.sku || "").slice(0, 80),
    detectedBy: "listing_trigger", detectedAtMs: nowMs, detectedAt: at,
    shopifyAvailable: available, teeboxUnsyncedUnits: units, shortfallUnits: Math.max(0, units - Math.max(0, available)),
    status: "detected",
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
  if (!item) return "busy";
  const release = (fields) => ref.update({lease: null, updatedAt: deps.serverNow(), ...fields});
  if (item.listingId !== listingId || item.shopDomain !== shopDomain) { await release({}); return "not_synced"; }

  const [cfg, conn, app, lsnap] = await Promise.all([deps.db.doc("config/shopifySync").get(),
    deps.db.doc(`shopifyConnections/${shopDomain}`).get(), deps.db.doc(`shopifyApps/${shopDomain}`).get(),
    deps.db.doc(`listings/${listingId}`).get()]);
  const ctx = {cfg: cfg.exists ? cfg.data() : undefined, connection: conn.exists ? conn.data() : null, app: app.exists ? app.data() : null};
  // A paused sync still lowers Shopify stock (pausing stops TeeBox listing
  // changes, not the protection against selling the same unit twice).
  if (!connectionUsable(ctx, deps.flags) || ctx.connection.uid !== item.uid) {
    await release({lastError: "sold_sync_unavailable"}); return "unavailable";
  }
  const sold = Math.max(0, Number(lsnap.exists && lsnap.data().quantitySold) || 0); // the ONLY listing field read
  const synced = Math.max(0, Number(item.teeboxSoldSynced) || 0);
  const units = sold - synced;
  if (units <= 0) { await release({}); return "up_to_date"; }

  for (let attempt = 0; attempt <= MAX_STALE_RETRIES; attempt++) {
    let s; let r;
    try {
      s = await shopApi.itemState(deps, {shop: shopDomain, locationGid: ctx.connection.locationGid, inventoryItemGid: item.inventoryItemGid});
      if (!s.exists || s.available == null) {
        await release({lastError: "shopify_item_missing", soldSyncBlocked: true}); return "item_missing";
      }
      r = await shopApi.decrementStock(deps, {shop: shopDomain, inventoryItemGid: item.inventoryItemGid,
        locationGid: ctx.connection.locationGid, units, changeFrom: s.available, listingId, quantitySold: sold});
    } catch (e) {
      await release({lastError: String((e && e.code) || "shopify_error").slice(0, 60)}); return "retry";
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
      await release({teeboxSoldSynced: sold, lastError: null, soldSyncBlocked: false, lastAvailable: s.available - units,
        ...(oversold ? {doubleSaleSuspected: true, doubleSaleAtMs: deps.now(), doubleSaleSold: sold, doubleSaleAvailable: s.available,
          doubleSaleUnits: units, doubleSaleRecordPending: recordFailed} : {})});
      await deps.db.collection("shopifySyncLog").add({shopDomain, itemId, listingId, direction: "teebox_to_shopify",
        outcome: oversold ? "decremented_oversold" : "decremented", units, atMs: deps.now(),
        expireAt: deps.at(deps.now() + config.SYNC_LOG_TTL_DAYS * 86400000)}).catch(() => {});
      return oversold ? "decremented_oversold" : "decremented";
    }
    if (!r.stale) { await release({lastError: String(r.code || "adjust_refused").slice(0, 60)}); return "refused"; }
    // Stale: Shopify's count moved between our read and the write. Read again.
  }
  await release({lastError: "adjust_stale"});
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

module.exports = {shouldPush, soldIncreased, pushSold, MAX_STALE_RETRIES, doubleSaleId, doubleSaleRecord, recordDoubleSale,
  retryPendingRecords};

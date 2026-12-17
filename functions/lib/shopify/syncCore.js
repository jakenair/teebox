"use strict";
// Phase 3: Shopify -> TeeBox price, quantity and removal sync (design 4.1, 4.2).
// Rules:
//   1. Never trust a webhook body: it only says WHICH item to look at; the
//      truth is a fresh read from Shopify (shopApi.itemState).
//   2. One worker per item at a time (item lease).
//   3. TeeBox units sold but not yet taken off Shopify (quantitySold -
//      teeboxSoldSynced) are subtracted from Shopify's count, so a sale on
//      TeeBox is never sold again before phase 4's decrement lands.
//   4. A listing in a buyer's checkout is never edited or ended; the change
//      waits (pendingEnd / pendingPrice, state "held") and reconcile retries.
//   5. A listing the seller ended in TeeBox stays ended.
//   6. The price was copied at import. A later change in Shopify reaches the
//      listing only if the seller turned on "keep prices in sync"; otherwise it
//      is noted on the item (sourcePrice, priceDiffers) for Admin.
// Edits and ends use lib/listingEdit.js, the seller API's own rules.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor.
// A double sale is only recorded (doubleSaleSuspected); section 5 is not built.

const config = require("./config");
const docs = require("./docs");
const shopApi = require("./shopApi");
const edit = require("../listingEdit");
const {inCheckout, heldUnits} = require("../checkoutHold");
const {MAX_QTY} = require("./mapping");
const vault = require("../listingVault");
const policy = require("../storeSync/policy");
const reasons = require("./reasons");

const ITEM_LEASE_MS = 60000;
const RECONCILE_BATCH = 50; // items per page
const RECONCILE_MAX_PER_RUN = 250; // items per shop per run (about 1 Admin API read each); the cursor resumes the rest
const OFF_SALE_AT_ONCE = 10;
const REMOVED_VIA = "shopify";
// The two "parked" removedReason values the seller's order tools write
// (kept in step by test/unit/shopifyDoubleSale.test.js).
// "seller_removed" (My Shop trash button) is undoable too, so "Put back" must find the item still synced.
const PARKED_REASONS = ["refunded_relist_pending", "refunded_not_relisted", "seller_removed"];

/**
 * What the listing should become, given Shopify's state. Pure.
 * @param {object} l the listing @param {object} item the shopifyItems doc
 * @param {object} s shopApi.parseItemState result @param {object} o {nowMs, currency, keepPrices}
 * @return {{kind: "none"|"end"|"edit"|"ended_by_seller"|"sold_out", reason?: string, body?: object, available?: number}}
 */
function plan(l, item, s, {currency, nowMs = 0, keepPrices = false}) {
  const status = (l && l.status) || "missing";
  if (!l) return {kind: "ended_by_seller", reason: "listing_missing"};
  // 2026-12-11: parked by a refund (waiting for the seller's "put it back on sale?" answer).
  // Not the seller ending it: the item stays under sync, so a relisted listing follows Shopify again.
  if (status === "removed" && PARKED_REASONS.includes(l.removedReason)) return {kind: "none"};
  if (status === "removed") return l.removedVia === REMOVED_VIA ? {kind: "none"} : {kind: "ended_by_seller", reason: "removed_in_teebox"};
  if (status !== "pending" && edit.LOCKED.includes(status)) return {kind: "sold_out"};
  if (!s.exists) return {kind: "end", reason: "shopify_removed"};
  if (s.productStatus !== "ACTIVE") return {kind: "end", reason: "shopify_not_active"};
  if (!s.tracked || s.continueSelling || !s.requiresShipping) return {kind: "end", reason: "shopify_not_syncable"};
  if (currency && currency !== "USD") return {kind: "end", reason: "shopify_currency"};
  if (s.available == null) return {kind: "end", reason: "shopify_not_stocked"};
  const unsynced = Math.max(0, (Number(l.quantitySold) || 0) - (Number(item.teeboxSoldSynced) || 0));
  const available = s.available - unsynced;
  if (available <= 0) return {kind: "end", reason: "shopify_sold_out", available};
  if (keepPrices && s.price == null) return {kind: "end", reason: "shopify_bad_price"};
  const body = {};
  const taken = Math.max(0, Number(l.quantitySold) || 0) + heldUnits(l, nowMs);
  const want = Math.min(available, MAX_QTY, 99 - taken);
  if (want <= 0) return {kind: "none"}; // already at the 99 cap
  const nowAvail = (Number(l.quantity) || 0) - taken;
  if (want !== nowAvail) body.quantity_available = want;
  if (keepPrices && Number(s.price) !== Number(l.ask)) body.price = Number(s.price);
  return Object.keys(body).length ? {kind: "edit", body, available} : {kind: "none", available};
}

/** What the item says about prices after a sync. Pure. */
function priceFields(l, s, {keepPrices, priced}) {
  const listed = priced != null ? priced : l && l.ask != null ? Number(l.ask) : null;
  const differs = !keepPrices && s.exists && s.price != null && listed != null && Number(s.price) !== listed;
  return {listedPrice: listed, sourcePrice: differs ? Number(s.price) : null, priceDiffers: differs};
}
/** Who took it down on TeeBox. Pure. */
const takenDownBy = (l) => (l && (l.removedBy === "admin" || /^admin_/.test(String(l.removedReason || ""))) ? "admin" : "seller");
const titleOf = (it) => (it.draft && it.draft.title) || (it.mapped && it.mapped.title) || (it.snapshot && it.snapshot.productTitle) || "";
const recordRemoved = (deps, it, itemId, reason) => policy.record(deps, {uid: it.uid, source: "shopify", kind: "removed", title: titleOf(it),
  reason: reasons.endReason(reason), itemId, listingId: it.listingId});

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

async function ctxFor(deps, shop) {
  const [cfg, conn, app] = await Promise.all([deps.db.doc("config/shopifySync").get(),
    deps.db.doc(`shopifyConnections/${shop}`).get(), deps.db.doc(`shopifyApps/${shop}`).get()]);
  return {cfg: cfg.exists ? cfg.data() : undefined, connection: conn.exists ? conn.data() : null, app: app.exists ? app.data() : null};
}

async function logSync(deps, entry) {
  try {
    await deps.db.collection("shopifySyncLog").add({...entry, atMs: deps.now(),
      expireAt: deps.at(deps.now() + config.SYNC_LOG_TTL_DAYS * 86400000)});
  } catch (_e) { /* the log never blocks a sync */ }
}

/**
 * End one listing for a Shopify reason, inside a transaction. Held (not ended)
 * while a buyer is checking out.
 * @return {Promise<"ended"|"held"|"already">}
 */
async function endForShopify(deps, {listingId, uid, reason}) {
  const ref = deps.db.doc(`listings/${listingId}`);
  return vault.withOpen(deps.db, listingId, () => deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const l = s.exists ? s.data() : null;
    if (l && l.sellerId === uid) vault.assertOpen(l);
    if (!l || l.sellerId !== uid || l.status === "removed") return "already";
    if (inCheckout(l, deps.now())) return "held";
    const u = edit.endUpdate(l, {nowMs: deps.now(), FieldValue: deps.FieldValue, fields: {
      removedReason: reason, removedVia: REMOVED_VIA}});
    if (!u) return "already";
    tx.update(ref, u);
    return "ended";
  }), {sellerId: uid}).catch((e) => {
    if (e && e.code === "listing_sold") return "already";
    throw e;
  });
}

/** Apply a price/quantity edit inside a transaction. @return {"edited"|"held"} */
async function editForShopify(deps, {listingId, uid, body}) {
  const ref = deps.db.doc(`listings/${listingId}`);
  try {
    await vault.withOpen(deps.db, listingId, () => deps.db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      const l = s.exists ? s.data() : null;
      if (!l || l.sellerId !== uid) throw Object.assign(new Error("listing_missing"), {code: "listing_missing"});
      vault.assertOpen(l);
      const {update} = edit.editUpdate(l, body, {stored: null, degraded: false, nowMs: deps.now(), FieldValue: deps.FieldValue});
      tx.update(ref, update);
    }), {sellerId: uid});
    return "edited";
  } catch (e) {
    if (e && e.code === "checkout_in_progress") return "held";
    throw e;
  }
}

/**
 * Bring one item's listing in line with Shopify. Safe to repeat.
 * @return {Promise<string>} what happened
 */
async function syncItem(deps, itemId) {
  const ref = deps.db.doc(`shopifyItems/${itemId}`);
  const holder = deps.holder || "sync";
  const item = await leaseItem(deps, ref, holder);
  if (!item) return "busy";
  const release = (fields) => ref.update({lease: null, updatedAt: deps.serverNow(), ...fields});
  if (!["live", "held"].includes(item.state) || !item.listingId) { await release({}); return "not_live"; }
  const ctx = await ctxFor(deps, item.shopDomain);
  const w = config.writesAllowed(ctx, deps.flags);
  if (!w.ok || ctx.connection.uid !== item.uid) { await release({lastError: "not_available"}); return "not_available"; }

  let s;
  try {
    s = await shopApi.itemState(deps, {shop: item.shopDomain, locationGid: ctx.connection.locationGid, inventoryItemGid: item.inventoryItemGid});
  } catch (e) {
    await release({lastError: String((e && e.code) || "shopify_error").slice(0, 60)});
    return "retry";
  }
  const lsnap = await vault.get(deps.db, item.listingId);
  const l = lsnap.exists ? lsnap.data() : null;
  const keepPrices = ctx.connection.keepPrices === true;
  const p = plan(l, item, s, {currency: ctx.connection.currency, nowMs: deps.now(), keepPrices});
  const base = {lastAvailable: s.exists ? s.available : null, lastSyncedAt: deps.serverNow(), lastError: null, endedReason: null,
    ...priceFields(l, s, {keepPrices})};
  let outcome = p.kind;
  try {
    if (p.kind === "end") {
      const r = await endForShopify(deps, {listingId: item.listingId, uid: item.uid, reason: p.reason});
      outcome = r === "held" ? "held" : "ended";
      await release({...base, state: r === "held" ? "held" : "ended", pendingEnd: r === "held" ? p.reason : null, pendingPrice: null,
        ...(r === "held" ? {} : {endedReason: p.reason})});
      if (r === "ended") await recordRemoved(deps, item, itemId, p.reason);
    } else if (p.kind === "edit") {
      const r = await editForShopify(deps, {listingId: item.listingId, uid: item.uid, body: p.body});
      outcome = r;
      await release({...base, ...(r === "edited" && p.body.price != null ? priceFields(l, s, {keepPrices, priced: p.body.price}) : {}),
        state: r === "held" ? "held" : "live", pendingEnd: null,
        pendingPrice: r === "held" && p.body.price != null ? String(p.body.price) : null});
    } else if (p.kind === "ended_by_seller") {
      await release({...base, state: "ended", listingRemovedBySeller: true, endedReason: takenDownBy(l), priceDiffers: false, sourcePrice: null,
        pendingEnd: null, pendingPrice: null});
    } else if (p.kind === "sold_out") {
      await release({...base, state: "ended", endedReason: "sold_on_teebox", priceDiffers: false, sourcePrice: null, pendingEnd: null, pendingPrice: null});
    } else {
      await release({...base, state: "live", pendingEnd: null, pendingPrice: null});
    }
  } catch (e) {
    // A change the listing rules refuse (for example a price under the floor): end it rather than leave a stale price.
    if (e && e.code === "validation_failed") {
      const r = await endForShopify(deps, {listingId: item.listingId, uid: item.uid, reason: "shopify_price_rejected"});
      outcome = r === "held" ? "held" : "ended";
      await release({...base, state: r === "held" ? "held" : "ended", pendingEnd: r === "held" ? "shopify_price_rejected" : null,
        ...(r === "held" ? {} : {endedReason: "shopify_price_rejected"})});
      if (r === "ended") await recordRemoved(deps, item, itemId, "shopify_price_rejected");
    } else {
      await release({lastError: String((e && e.code) || "sync_failed").slice(0, 60)});
      outcome = "retry";
    }
  }
  await logSync(deps, {shopDomain: item.shopDomain, itemId, listingId: item.listingId, direction: "shopify_to_teebox", outcome,
    reason: p.reason || null});
  return outcome;
}

/** Item ids a webhook points at. Reads only ids from the trimmed payload. */
async function itemsForEvent(deps, {shop, topic, payload}) {
  const b = payload || {};
  if (topic === "inventory_levels/update" || topic === "inventory_levels/disconnect" ||
      topic === "inventory_items/update" || topic === "inventory_items/delete") {
    const id = b.inventory_item_id || b.id;
    const g = shopApi.gid("InventoryItem", id);
    return g ? [docs.itemId(shop, g)] : [];
  }
  if (topic === "products/update" || topic === "products/delete") {
    const g = b.admin_graphql_api_id && /^gid:\/\/shopify\/Product\/\d{1,20}$/.test(b.admin_graphql_api_id) ?
      b.admin_graphql_api_id : shopApi.gid("Product", b.id);
    if (!g) return [];
    const q = await deps.db.collection("shopifyItems").where("shopDomain", "==", shop).where("productGid", "==", g).get();
    return q.docs.map((d) => d.id);
  }
  return [];
}

/** Process one queued sync event (phase 3 worker). */
async function processEvent(deps, {shop, topic, payload}) {
  if (topic === "shop/update") {
    // Currency may have changed: every live item is re-checked by reconcile.
    await deps.db.doc(`shopifyConnections/${shop}`).update({recheckAll: true, recheckAllAtMs: deps.now(), updatedAt: deps.serverNow()});
    return {items: 0};
  }
  // A product TeeBox hasn't seen: read the shop again (only once the seller has started the sync).
  if (topic === "products/create") return {items: 0, outcomes: [await require("./store").newProduct(deps, shop)]};
  const ids = await itemsForEvent(deps, {shop, topic, payload});
  const out = [];
  for (const id of ids) {
    const s = await deps.db.doc(`shopifyItems/${id}`).get();
    if (s.exists && s.data().shopDomain === shop) out.push(await syncItem(deps, id));
  }
  return {items: out.length, outcomes: out};
}

/**
 * Reconcile one shop (scheduled): retries held items, re-checks live ones,
 * takes everything off sale after an uninstall.
 *
 * 2026-12-05: pages through ALL of the shop's live and held items (it used to
 * stop at the first 50). Items are read in document-id order, RECONCILE_BATCH
 * per page; one run checks at most `maxItems` items or until `deadlineMs`, and
 * saves where it stopped (shopifyConnections.reconcileCursor) so the next run
 * carries on. When a pass reaches the end the cursor is cleared and
 * reconcilePassAtMs is set; recheckAll (a currency change) is cleared only by a
 * pass that started after it was set.
 */
async function reconcileShop(deps, shop, {maxItems = RECONCILE_MAX_PER_RUN, deadlineMs = null} = {}) {
  const cref = deps.db.doc(`shopifyConnections/${shop}`);
  const conn = await cref.get();
  if (!conn.exists) return {shop, done: 0};
  const c = conn.data();
  if (c.listingsPendingOffSale) return takeListingsOffSale(deps, shop, c.status === "uninstalled" ? "shopify_uninstalled" : "shopify_disconnected", {deadlineMs});
  const startCursor = typeof c.reconcileCursor === "string" && c.reconcileCursor ? c.reconcileCursor : null;
  const passStartedAtMs = startCursor ? (Number(c.reconcilePassStartedAtMs) || 0) : deps.now();
  let cursor = startCursor;
  let finished = false;
  const outcomes = [];
  while (outcomes.length < maxItems) {
    if (deadlineMs && deps.now() >= deadlineMs) break;
    const size = Math.min(RECONCILE_BATCH, maxItems - outcomes.length);
    let q = deps.db.collection("shopifyItems").where("shopDomain", "==", shop).where("state", "in", ["live", "held"]).orderBy("__name__");
    if (cursor) q = q.startAfter(cursor);
    const page = await q.limit(size).get();
    let stopped = false;
    for (let i = 0; i < page.docs.length; i++) {
      outcomes.push(await syncItem(deps, page.docs[i].id));
      cursor = page.docs[i].id;
      if (deadlineMs && deps.now() >= deadlineMs && i < page.docs.length - 1) { stopped = true; break; }
    }
    if (stopped) break;
    if (page.docs.length < size) { finished = true; break; }
  }
  const upd = finished ?
    {reconcileCursor: null, reconcilePassStartedAtMs: null, reconcilePassAtMs: deps.now(),
      ...(c.recheckAll && (Number(c.recheckAllAtMs) || 0) <= passStartedAtMs ? {recheckAll: false} : {})} :
    {reconcileCursor: cursor, reconcilePassStartedAtMs: passStartedAtMs};
  await cref.update({...upd, updatedAt: deps.serverNow()});
  return {shop, done: outcomes.length, outcomes, finished, cursor: finished ? null : cursor};
}

/**
 * Webhook subscriptions (2026-12-05): compare what Shopify has for our address
 * against SYNC_TOPICS and re-create any that are missing (a seller, or Shopify
 * after repeated delivery failures, can delete them). Runs only while the
 * phase 3 switch is on: with it off TeeBox subscribes to nothing.
 * @return {Promise<{checked: boolean, missing?: string[], created?: string[], stillMissing?: string[]}>}
 */
async function checkWebhooks(deps, shop, {on = config.syncWebhooksOn()} = {}) {
  if (!on) return {checked: false};
  const r = await shopApi.ensureSubscriptions(deps, shop);
  const stillMissing = shopApi.SYNC_TOPICS.filter((t) => !r.subscriptions[t]);
  const missing = [...r.created, ...stillMissing];
  await deps.db.doc(`shopifyConnections/${shop}`).update({webhooksCheckedAtMs: deps.now(),
    ...(r.created.length ? {webhooksRecreatedAtMs: deps.now(), webhooksRecreated: r.created} : {}),
    webhooksMissing: stillMissing, ...(stillMissing.length ? {} : {webhooksSubscribedAtMs: deps.now()}),
    updatedAt: deps.serverNow()});
  if (missing.length && deps.log) {
    deps.log.warn("shopify: webhook subscriptions were missing", {shop, recreated: r.created, stillMissing});
  }
  return {checked: true, missing, created: r.created, stillMissing};
}

/**
 * After an uninstall or disconnect: end every synced listing (held ones wait
 * for their checkout to finish). Clears listingsPendingOffSale when nothing is left.
 */
async function takeListingsOffSale(deps, shop, reason, {deadlineMs = null} = {}) {
  const q = await deps.db.collection("shopifyItems").where("shopDomain", "==", shop).where("state", "in", ["live", "held", "publishing"]).get();
  let left = 0; let ended = 0; let done = 0;
  const one = async (d) => {
    const it = d.data();
    // Nothing was listed yet: it goes back to the review list, ready if the seller connects again.
    if (!it.listingId) { await d.ref.update({state: "ready", lease: null, updatedAt: deps.serverNow()}); return; }
    const r = await endForShopify(deps, {listingId: it.listingId, uid: it.uid, reason});
    if (r === "held") { left++; await d.ref.update({state: "held", pendingEnd: reason, updatedAt: deps.serverNow()}); return; }
    ended++; await d.ref.update({state: "ended", pendingEnd: null, endedReason: reason, priceDiffers: false, sourcePrice: null, updatedAt: deps.serverNow()});
    if (r === "ended") await recordRemoved(deps, it, d.id, reason);
  };
  for (; done < q.docs.length && !(deadlineMs && deps.now() >= deadlineMs); done += OFF_SALE_AT_ONCE) {
    await Promise.all(q.docs.slice(done, done + OFF_SALE_AT_ONCE).map(one));
  }
  if (!left && done >= q.docs.length) {
    await deps.db.doc(`shopifyConnections/${shop}`).update({listingsPendingOffSale: false, updatedAt: deps.serverNow()});
  }
  return {shop, ended, held: left};
}

module.exports = {priceFields, plan, syncItem, endForShopify, editForShopify, itemsForEvent, processEvent, reconcileShop, takeListingsOffSale,
  checkWebhooks, REMOVED_VIA, PARKED_REASONS, RECONCILE_BATCH, RECONCILE_MAX_PER_RUN};

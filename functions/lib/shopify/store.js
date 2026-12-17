"use strict";
// Self-serve "Connect Shopify" (2026-12-17): what the settings page asks for
// (the shopifyStore callable; answers in the VIEW shape of storeSync/policy.js)
// and the work that goes on by itself once the seller pressed "Start syncing".
//
// The limits are policy.js's: nothing goes live before payouts and a ship-from
// address are in place, the seller's cap, at most 200 new items per run.
// Access is unchanged: while SHOPIFY_SYNC_OPEN is false, listed test shops and
// accounts only.
// NO payments, payouts, refunds, transfers, orders or the payment processor.

const config = require("./config");
const docs = require("./docs");
const {ShopifyError, normalizeShop} = require("./oauth");
const importer = require("./importer");
const publisher = require("./publisher");
const service = require("./service");
const syncCore = require("./syncCore");
const reasons = require("./reasons");
const {REASONS} = require("./mapping");
const schema = require("../listingSchema");
const policy = require("../storeSync/policy");

const SOURCE = "shopify";
const MAX_ITEMS = 2000;
const CHUNK = 20;
const REIMPORT_MS = 6 * 3600000;
const REQUESTED_GAP_MS = 5 * 60000; // new products: at most one import every 5 minutes
const RESCAN_GAP_MS = 60000;
const STUCK_PUBLISH_MS = 15 * 60000;
const MAX_PUBLISH_ATTEMPTS = 4;
const PUBLISH_LEASE_MS = 120000;
const NO_RETRY = ["content_violation", "validation_failed"];

const refuse = (code, message, status) => new ShopifyError(code, message, status);
const notAvailable = () => refuse("not_available", "Shopify sync isn't available.", 404);
const itemsOf = (deps, shop) => deps.db.collection("shopifyItems").where("shopDomain", "==", shop);

async function inChunks(list, fn) {
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(...await Promise.all(list.slice(i, i + CHUNK).map(fn)));
  return out;
}

async function requireAccount(deps, uid) {
  if (!config.syncEnabled(deps.flags)) throw notAvailable();
  if (!uid) throw refuse("unauthenticated", "Sign in first.", 401);
  const s = await deps.db.doc("config/shopifySync").get();
  const cfg = s.exists ? s.data() : undefined;
  if (!config.uidAllowed(uid, cfg, deps.flags)) throw notAvailable();
  return cfg;
}

/** The seller's own shop, whatever its status. Another seller's shop looks like no shop. */
async function ownShop(deps, uid, shopRaw) {
  const cfg = await requireAccount(deps, uid);
  const shop = normalizeShop(shopRaw);
  const [conn, app] = shop ? await Promise.all([deps.db.doc(`shopifyConnections/${shop}`).get(), deps.db.doc(`shopifyApps/${shop}`).get()]) : [];
  if (!conn || !conn.exists || conn.data().uid !== uid || !config.shopAllowed(shop, cfg, deps.flags)) throw refuse("not_found", "No such shop.", 404);
  return {shop, cfg, connection: conn.data(), app: app.exists ? app.data() : null};
}

/** The same, for anything that changes items: connected, and sync not paused. */
async function writableShop(deps, uid, shopRaw) {
  const ctx = await ownShop(deps, uid, shopRaw);
  if (!config.writesAllowed(ctx, deps.flags).ok) throw refuse("not_available", "Shopify sync isn't available for this shop right now.", 412);
  return ctx;
}

// ---------------------------------------------------------------- what the page shows

/** Before the start, an item is shown as it would be if the seller accepted the suggestions. Pure. */
function shownState(it, connection) {
  if (connection.started === true || !importer.AUTO_STATES.includes(it.state)) return {state: it.state, validation: it.validation || {}};
  return importer.reviewState(it, importer.withDefaults(importer.fillSuggestions(it.draft, it.suggested), connection));
}

function whyOf(it, state, validation) {
  if (state === "blocked") { const r = REASONS[it.blockedReason] || {}; return [r.message, r.fix].filter(Boolean); }
  if (state === "needs_info") return importer.whyHeld(validation);
  if (state === "error" || (state === "ready" && it.lastError)) return [reasons.publishError(it.lastError)];
  if (state === "held") return ["A buyer is checking out. The change follows once they're done."];
  if (state === "ended") return [it.endedReason ? reasons.endReason(it.endedReason) : it.listingRemovedBySeller ? "Taken down on TeeBox" : "Off TeeBox"];
  return [];
}

function row(id, it, connection) {
  const snap = it.snapshot || {}; const m = it.mapped || {}; const draft = it.draft || {};
  const {state, validation} = shownState(it, connection);
  const listed = ["live", "held"].includes(state) && it.listedPrice != null;
  return {itemId: id, state, listingId: it.listingId || null, title: draft.title || m.title || snap.productTitle || "",
    price: listed ? Number(it.listedPrice) : snap.price == null ? null : Number(snap.price), quantity: Number(m.quantity) || 0,
    photo: (snap.imageUrls || [])[0] || null, photos: (snap.imageUrls || []).length,
    category: draft.category || (it.suggested && it.suggested.category) || null, why: whyOf(it, state, validation),
    ...(it.priceDiffers === true ? {priceDiffers: true, sourcePrice: Number(it.sourcePrice)} : {})};
}

const ORDER = {needs_info: 0, error: 1, ready: 2, publishing: 3, blocked: 4, live: 5, held: 6, ended: 7, skipped: 8};

async function list(deps, {uid, shop: want}) {
  const cfg = await requireAccount(deps, uid);
  let shop = want;
  if (!shop) {
    const q = await deps.db.collection("shopifyConnections").where("uid", "==", uid).get();
    const own = q.docs.map((d) => d.data()).filter((c) => c.status !== "pending_claim" && config.shopAllowed(c.shopDomain, cfg, deps.flags));
    const best = own.find((c) => c.status === "active") || own[0];
    shop = best && best.shopDomain;
  }
  const pol = await policy.sellerPolicy(deps.db, uid);
  const base = {source: SOURCE, shop: null, name: "", status: "none", paused: config.readSyncConfig(cfg).paused, scanning: false, started: false,
    setup: pol.setup, cap: pol.cap, live: await policy.liveCount(deps.db, uid), keepPrices: false, defaultCondition: "", truncated: false, items: []};
  if (!shop) return base;
  const ctx = await ownShop(deps, uid, shop);
  const c = ctx.connection;
  Object.assign(base, {shop: ctx.shop, name: c.shopName || ctx.shop, status: c.status, blockedReason: c.blockedReason || null,
    started: c.started === true, keepPrices: c.keepPrices === true, defaultCondition: c.defaultCondition || ""});
  if (!importer.connectionUsable(ctx, deps.flags)) return base;
  const [q, imp] = await Promise.all([itemsOf(deps, ctx.shop).limit(MAX_ITEMS + 1).get(), importer.lastImport(deps, ctx.shop)]);
  const items = q.docs.slice(0, MAX_ITEMS).filter((d) => d.data().uid === uid).map((d) => row(d.id, d.data(), c));
  items.sort((a, b) => (ORDER[a.state] - ORDER[b.state]) || a.title.localeCompare(b.title));
  return {...base, scanning: !!imp && imp.status === "running", truncated: q.docs.length > MAX_ITEMS, items};
}

async function item(deps, {uid, itemId}) {
  const {item: it} = await publisher.ownItem(deps, uid, itemId);
  const {connection} = await ownShop(deps, uid, it.shopDomain);
  const draft = it.draft || {}; const sug = it.suggested || {};
  const r = row(itemId, it, connection);
  return {...r, photos: ((it.snapshot || {}).imageUrls || []).slice(0, schema.MAX_PHOTOS), brand: draft.brand || (it.mapped && it.mapped.brand) || "",
    condition: draft.condition || connection.defaultCondition || "",
    suggested: {category: sug.category || null, condition: null, specs: sug.specs || {}}, draft,
    errors: r.state === "needs_info" ? (shownState(it, connection).validation.errors || []) : []};
}

// ---------------------------------------------------------------- publishing on its own

/** One pass at a time per shop, so two can't both use the last free places. */
async function withPublishLease(deps, shop, fn) {
  const ref = deps.db.doc(`shopifyConnections/${shop}`);
  const mine = `${deps.now()}-${Math.random().toString(36).slice(2)}`;
  const got = await deps.db.runTransaction(async (tx) => {
    const c = (await tx.get(ref)).data();
    if (!c || (c.publishLease && Number(c.publishLease.until) > deps.now())) return false;
    tx.update(ref, {publishLease: {holder: mine, until: deps.now() + PUBLISH_LEASE_MS}});
    return true;
  });
  if (!got) return {queued: 0, why: "busy"};
  try { return await fn(); } finally {
    await deps.db.runTransaction(async (tx) => {
      const c = (await tx.get(ref)).data();
      if (c && c.publishLease && c.publishLease.holder === mine) tx.update(ref, {publishLease: null});
    }).catch(() => {});
  }
}

const isDue = (it, nowMs) => !(Number(it.retryAtMs) > nowMs);
const mayQueue = (it, nowMs) => isDue(it, nowMs) && (it.state === "ready" && !it.listingId ||
  it.state === "error" && !NO_RETRY.includes(it.lastError) && (Number(it.publishAttempts) || 0) < MAX_PUBLISH_ATTEMPTS);

/**
 * Put complete items on their way to TeeBox, as many as the seller may have.
 * Runs at the start, after each import, after an answer and in reconcile.
 * @return {Promise<{queued: number, why?: string}>}
 */
async function publishWaiting(deps, shop) {
  const [cfg, conn, app] = await Promise.all(["config/shopifySync", `shopifyConnections/${shop}`, `shopifyApps/${shop}`].map((p) => deps.db.doc(p).get()));
  const c = conn.exists ? conn.data() : null;
  if (!c || c.started !== true || c.listingsPendingOffSale) return {queued: 0, why: "not_started"};
  if (!config.writesAllowed({cfg: cfg.exists ? cfg.data() : undefined, connection: c, app: app.exists ? app.data() : null}, deps.flags).ok) return {queued: 0, why: "not_available"};
  const pol = await policy.sellerPolicy(deps.db, c.uid);
  if (!pol.ready) return {queued: 0, why: "setup"};
  return withPublishLease(deps, shop, async () => {
    const now = deps.now();
    const q = await itemsOf(deps, shop).where("state", "in", ["ready", "error", "publishing"]).get();
    let publishing = 0;
    for (const d of q.docs) {
      const it = d.data();
      if (it.state !== "publishing") continue;
      const stuck = now - (Number(it.publishQueuedAtMs) || 0) > STUCK_PUBLISH_MS && !(it.lease && Number(it.lease.until) > now);
      if (!stuck) { publishing++; continue; }
      // Its worker died. Back in line; a listing it had already made is finished, not made twice.
      await publisher.settle(deps, d.ref, {state: it.listingId ? "error" : "ready", lastError: "publish_failed", publishAttempts: (Number(it.publishAttempts) || 0) + 1});
    }
    const room = policy.roomFor({cap: pol.cap, live: await policy.liveCount(deps.db, c.uid) + publishing});
    const ids = q.docs.filter((d) => d.data().uid === c.uid && mayQueue(d.data(), now)).slice(0, room);
    const done = await inChunks(ids, (d) => deps.db.runTransaction(async (tx) => {
      const s = await tx.get(d.ref);
      if (!s.exists || !mayQueue(s.data(), now)) return false;
      tx.update(d.ref, {state: "publishing", publishQueuedAtMs: now, retryAtMs: null, updatedAt: deps.serverNow()});
      return true;
    }));
    return {queued: done.filter(Boolean).length};
  });
}

/** Scheduled, every 15 minutes: finish a stuck import, look for new products, publish what was waiting. */
async function maintain(deps, shop) {
  await importer.bumpStale(deps, shop);
  const s = await deps.db.doc(`shopifyConnections/${shop}`).get();
  const c = s.exists ? s.data() : {};
  if (c.started !== true || c.listingsPendingOffSale) return {imported: false, queued: 0};
  const now = deps.now();
  const age = now - (Number(c.lastImportAtMs) || 0);
  const due = age >= REIMPORT_MS || (Number(c.importRequestedAtMs) > 0 && age >= REQUESTED_GAP_MS);
  if (due) await importer.startImport(deps, {shop, uid: c.uid});
  return {imported: due, ...await publishWaiting(deps, shop)};
}

/** products/create: look at the shop again soon. */
async function newProduct(deps, shop) {
  const ref = deps.db.doc(`shopifyConnections/${shop}`);
  const s = await ref.get(); const c = s.exists ? s.data() : {};
  if (c.started !== true || c.status !== "active") return "not_started";
  const last = await importer.lastImport(deps, shop);
  if ((last && last.status === "running") || deps.now() - (Number(c.lastImportAtMs) || 0) < REQUESTED_GAP_MS) {
    await ref.update({importRequestedAtMs: deps.now()}); // the scheduled run picks it up
    return "requested";
  }
  await importer.startImport(deps, {shop, uid: c.uid});
  return "started";
}

// ---------------------------------------------------------------- what the seller does

function cleanCondition(v) {
  if (v === undefined || v === null) return undefined;
  if (v === "" || schema.SPECS.conditions.includes(v)) return v;
  throw refuse("bad_request", "Choose a condition from the list.", 400);
}

async function save(deps, {uid, itemId, draft, applyToProductType}) {
  const r = await publisher.saveReview(deps, {uid, itemId, draft, applyToProductType: applyToProductType === true});
  if (r.state !== "ready") return r;
  const {item: it} = await publisher.ownItem(deps, uid, itemId);
  await publishWaiting(deps, it.shopDomain);
  return {...r, state: (await publisher.ownItem(deps, uid, itemId)).item.state};
}

async function set(deps, {uid, itemId, action}) {
  const r = await publisher.setItem(deps, {uid, itemId, action});
  if (action !== "unskip" || r.state !== "ready") return r;
  const {item: it} = await publisher.ownItem(deps, uid, itemId);
  await publishWaiting(deps, it.shopDomain);
  return {itemId, state: (await publisher.ownItem(deps, uid, itemId)).item.state};
}

/**
 * Check every item still under review again with the shop's settings.
 * `chosen` (a Set, or null for all): the items the seller picked; the others
 * that were waiting become skipped. `confirm`: take the suggestions as answers.
 */
async function reviewAll(deps, shop, connection, {chosen = null, confirm = false} = {}) {
  const q = await itemsOf(deps, shop).get();
  const states = await inChunks(q.docs.filter((d) => d.data().uid === connection.uid), async (d) => {
    const r = await deps.db.runTransaction(async (tx) => {
      const s = await tx.get(d.ref); const it = s.exists ? s.data() : null;
      if (!it) return null;
      const picked = !chosen || chosen.has(d.id);
      if (!importer.AUTO_STATES.includes(it.state) && !(chosen && picked && it.state === "skipped")) return null;
      if (!picked) {
        if (!["ready", "needs_info"].includes(it.state)) return null;
        tx.update(d.ref, {state: "skipped", updatedAt: deps.serverNow()});
        return {state: "skipped"};
      }
      if (it.state === "error" && (it.listingId || !confirm)) return {state: "ready"}; // publishWaiting finishes it
      const draft = confirm ? importer.fillSuggestions(it.draft, it.suggested) : it.draft || {};
      const v = importer.reviewState(it, importer.withDefaults(draft, connection));
      const note = confirm && v.state === "needs_info" && it.heldNoted !== true;
      tx.update(d.ref, {draft, state: v.state, validation: v.validation, lastError: null, retryAtMs: null, publishAttempts: 0,
        ...(note ? {heldNoted: true} : {}), updatedAt: deps.serverNow()});
      return {state: v.state, note: note ? {title: (it.mapped || {}).title, reason: importer.whyHeld(v.validation).slice(0, 2).join(" "), itemId: d.id} : null};
    });
    if (r && r.note) await policy.record(deps, {uid: connection.uid, source: SOURCE, kind: "held", ...r.note});
    return r ? r.state : null;
  });
  return (s) => states.filter((x) => x === s).length;
}

/** The seller presses "Start syncing" for everything, or for the items they ticked. */
async function start(deps, {uid, shop: want, all, itemIds, defaultCondition}) {
  const {shop, connection} = await writableShop(deps, uid, want);
  const cond = cleanCondition(defaultCondition);
  let chosen = null;
  if (all !== true) {
    if (!Array.isArray(itemIds) || !itemIds.length || itemIds.length > MAX_ITEMS || itemIds.some((i) => typeof i !== "string")) {
      throw refuse("bad_request", "Choose at least one item.", 400);
    }
    chosen = new Set(itemIds);
    const last = connection.started === true ? null : await importer.lastImport(deps, shop);
    // Items read after the choice would look like new products and be listed without being chosen.
    if (last && last.status === "running") throw refuse("scan_running", "TeeBox is still reading your shop. Try again in a moment.", 409);
  }
  const ref = deps.db.doc(`shopifyConnections/${shop}`);
  const c = {...connection, ...(cond === undefined ? {} : {defaultCondition: cond})};
  const count = await reviewAll(deps, shop, c, {chosen, confirm: true});
  await ref.update({started: true, startedAtMs: connection.startedAtMs || deps.now(), ...(cond === undefined ? {} : {defaultCondition: cond}), updatedAt: deps.serverNow()});
  // Pages read while the items were being confirmed still hold the old answers.
  if (all === true) await reviewAll(deps, shop, c, {confirm: true});
  await publishWaiting(deps, shop);
  await importer.recount(deps, shop);
  return {starting: count("ready"), held: count("needs_info"), skipped: count("skipped")};
}

async function settings(deps, {uid, shop: want, keepPrices, defaultCondition}) {
  const {shop, connection} = await writableShop(deps, uid, want);
  const cond = cleanCondition(defaultCondition);
  if (keepPrices !== undefined && typeof keepPrices !== "boolean") throw refuse("bad_request", "Unknown setting.", 400);
  const u = {...(keepPrices === undefined ? {} : {keepPrices}), ...(cond === undefined ? {} : {defaultCondition: cond})};
  if (!Object.keys(u).length) throw refuse("bad_request", "Unknown setting.", 400);
  await deps.db.doc(`shopifyConnections/${shop}`).update({...u, updatedAt: deps.serverNow()});
  const c = {...connection, ...u};
  if (cond !== undefined && cond !== (connection.defaultCondition || "") && c.started === true) {
    await reviewAll(deps, shop, c);
    await publishWaiting(deps, shop);
  }
  return {shop, keepPrices: c.keepPrices === true, defaultCondition: c.defaultCondition || ""};
}

async function rescan(deps, {uid, shop: want}) {
  const ctx = await ownShop(deps, uid, want);
  if (!importer.connectionUsable(ctx, deps.flags)) throw refuse("not_available", "Shopify sync isn't available for this shop right now.", 412);
  const last = await importer.lastImport(deps, ctx.shop);
  if (!last || last.status === "running" || deps.now() - (Number(last.startedAtMs) || 0) >= RESCAN_GAP_MS) await importer.startImport(deps, {shop: ctx.shop, uid});
  return {shop: ctx.shop, scanning: true};
}

/** Cuts the connection, then starts taking the listings down; what is left (or in a checkout) the scheduled run finishes. */
async function disconnect(deps, {uid, shop, deadlineMs}) {
  const r = await service.disconnect(deps, {uid, data: {shopDomain: shop}});
  if (!r.already) {
    try { await syncCore.takeListingsOffSale(deps, r.shopDomain, "shopify_disconnected", {deadlineMs}); } catch (e) {
      if (deps.log) deps.log.error("shopify: off-sale pass failed, the scheduled run repeats it", {shop: r.shopDomain, error: String((e && e.code) || "unexpected")});
    }
  }
  return {shop: r.shopDomain, shopName: r.shopName || "", status: "disconnected", live: r.live || 0, already: r.already === true};
}

async function connectUrl(deps, {uid}) {
  return {url: config.installUrl(await requireAccount(deps, uid))};
}

const OPS = {list, item, save, set, start, settings, rescan, disconnect, connectUrl};

/** The one callable behind the settings page. */
async function handle(deps, {uid, data, deadlineMs}) {
  if (!config.syncEnabled(deps.flags)) throw notAvailable();
  if (!uid) throw refuse("unauthenticated", "Sign in first.", 401);
  const d = data && typeof data === "object" ? data : {};
  if (!Object.hasOwn(OPS, d.op)) throw refuse("bad_request", "Unknown request.", 400);
  return docs.assertNoTokens(await OPS[d.op](deps, {...d, uid, deadlineMs}));
}

module.exports = {handle, publishWaiting, maintain, newProduct, row, OPS: Object.keys(OPS), MAX_ITEMS, REIMPORT_MS, REQUESTED_GAP_MS, STUCK_PUBLISH_MS, MAX_PUBLISH_ATTEMPTS};

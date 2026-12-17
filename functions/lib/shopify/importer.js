"use strict";
// Phase 2 import (design 2.3 shopifyImportWorker): pages through the shop's
// products and writes one shopifyItems document per variant. Self-continuing:
// each step handles one page and bumps the job's `step`, which fires the
// trigger again. Never creates a listing; publishing is the seller's choice.
//
// Database and Shopify are injected (deps); the merge rules are pure.
// NO payments, payouts, refunds, transfers, orders or the payment processor.

const config = require("./config");
const docs = require("./docs");
const {mapProduct, validateItem} = require("./mapping");
const shopApi = require("./shopApi");
const vault = require("../listingVault");
const policy = require("../storeSync/policy");

const JOB_LEASE_MS = 120000;
const AUTO_STATES = ["needs_info", "ready", "blocked", "error"]; // the import may move these; the rest are the seller's or the sync's

/** Is the connection usable for reading Shopify and writing our own items? (Listing writes also need !paused.) */
function connectionUsable({cfg, connection, app}, flags) {
  if (!config.syncEnabled(flags)) return false;
  if (!app || app.status !== "registered") return false;
  if (!connection || connection.status !== "active") return false;
  return config.shopAllowed(connection.shopDomain, cfg, flags) && config.uidAllowed(connection.uid, cfg, flags);
}

/**
 * The seller pressed "Start syncing" with the suggested category and details in
 * front of them: that is their answer wherever they gave no other. Pure.
 */
function fillSuggestions(draft, suggested) {
  const d = {...(draft || {})}; const s = suggested || {};
  if (!d.category && s.category) d.category = s.category;
  if (d.category && d.category === s.category) d.specs = {...(s.specs || {}), ...(d.specs || {})};
  return d;
}
/** The seller's own default condition for the shop, where an item has none. Never guessed. Pure. */
function withDefaults(draft, connection) {
  const c = connection && connection.defaultCondition;
  return c && !(draft && draft.condition) ? {...(draft || {}), condition: c} : draft || {};
}
/** Why an item is waiting, in words. Pure. */
const whyHeld = (validation) => ((validation && validation.errors) || []).map((e) => e.message).slice(0, 5);

// An item that came off only because the stock ran out may be listed again when
// it is back. One that came off in a disconnect may, once the seller connects
// and starts again. Anything else stays off.
const BACK_WHEN_STOCKED = ["shopify_sold_out"];
const BACK_AFTER_RECONNECT = ["shopify_disconnected", "shopify_uninstalled"];
function mayComeBack(prev, mapped, connection) {
  if (!prev || prev.state !== "ended" || prev.listingRemovedBySeller) return false;
  if (!(mapped.mapped.quantity > 0) || mapped.blockedReason) return false;
  if (Number(prev.teeboxSoldSynced) > 0 || Number(prev.soldEpoch) > 0) return false; // it sold here once
  return (connection && connection.started === true ? BACK_WHEN_STOCKED : BACK_AFTER_RECONNECT).includes(prev.endedReason);
}
/** The listing it had: never sold, and taken down by the sync itself, not by the seller or an admin. Pure. */
function cleanlyEnded(l) {
  return !!l && l.status === "removed" && l.removedVia === "shopify" && !l.removedBy && !(Number(l.quantitySold) > 0);
}

/** needs_info / ready / blocked for an item the seller hasn't published. Pure. */
function reviewState(item, draft) {
  if (item.blockedReason) return {state: "blocked", validation: {ok: false, errors: []}};
  const v = validateItem(item, draft || {});
  return {state: v.ok ? "ready" : "needs_info", validation: {ok: v.ok, errors: v.ok ? [] : v.errors.slice(0, 30)}};
}

/**
 * The item document after an import, given what was there before. Pure.
 * Keeps the seller's answers (draft), the listing link and any state the
 * seller or the sync set (publishing, live, held, ended, skipped).
 */
function mergeImported(existing, mapped, {shopDomain, uid, categoryMap, now, connection, revive}) {
  const base = docs.buildItemDoc(mapped, {shopDomain, uid, now});
  let prev = existing || null;
  if (prev && revive) prev = {...prev, state: "needs_info", listingId: null, previousListingId: prev.listingId || null, endedReason: null, backInStock: false, priceDiffers: false};
  let draft = prev && prev.draft && typeof prev.draft === "object" ? {...prev.draft} : {};
  // "All items of product type X are category Y", remembered from the review screen (the seller's own answer).
  const pt = mapped.snapshot.productType;
  if (!draft.category && pt && categoryMap && typeof categoryMap[pt] === "string") draft.category = categoryMap[pt];
  if (connection && connection.started === true) draft = fillSuggestions(draft, base.suggested);
  // Everything the sync has recorded about the item stays; only what Shopify told us is replaced.
  const out = {...(prev || {}), ...base, draft};
  if (prev) {
    for (const k of ["listingId", "teeboxSoldSynced", "pendingEnd", "pendingPrice", "lease", "lastError", "createdAt"]) {
      if (prev[k] !== undefined) out[k] = prev[k];
    }
  }
  if (prev && !AUTO_STATES.includes(prev.state)) {
    out.state = prev.state;
    out.validation = prev.validation || out.validation;
    out.backInStock = prev.state === "ended" && !prev.listingRemovedBySeller && mapped.mapped.quantity > 0 && !mapped.blockedReason;
    if (prev.listingRemovedBySeller) out.listingRemovedBySeller = true;
    return out;
  }
  const r = reviewState(out, withDefaults(draft, connection));
  // A publish that failed stays failed (a retry is the publisher's to make) unless the item itself changed.
  const same = prev && prev.state === "error" && (prev.listingId || JSON.stringify([prev.mapped, prev.draft]) === JSON.stringify([out.mapped, out.draft]));
  const state = same && r.state === "ready" ? "error" : r.state;
  return {...out, state, validation: r.validation, ...(prev && prev.state === "error" && state !== "error" ? {lastError: null, publishAttempts: 0} : {})};
}

const RUNNING_STALE_MS = 5 * 60000; // a step that never finished: reconcile moves it on
const MAX_BUMPS = 10;

/** The shop's newest import job, or null. */
async function lastImport(deps, shop) {
  const q = await deps.db.collection("shopifyImports").where("shopDomain", "==", shop).get();
  const d = q.docs.sort((a, b) => (b.data().startedAtMs || 0) - (a.data().startedAtMs || 0))[0];
  return d ? {id: d.id, ref: d.ref, ...d.data()} : null;
}

/** Start an import job for a claimed shop. One at a time: a running one is returned instead. */
async function startImport(deps, {shop, uid}) {
  const last = await lastImport(deps, shop);
  if (last && last.status === "running" && last.uid === uid) return last.id;
  const ref = deps.db.collection("shopifyImports").doc();
  await ref.set({shopDomain: shop, uid, status: "running", step: 1, cursor: null, pages: 0, items: 0,
    startedAtMs: deps.now(), lastStepAtMs: deps.now(), lease: null, lastError: null, updatedAt: deps.serverNow()});
  await deps.db.doc(`shopifyConnections/${shop}`).update({lastImportAtMs: deps.now(), importRequestedAtMs: null});
  return ref.id;
}

async function readCtx(deps, shop) {
  const [cfg, conn, app] = await Promise.all([deps.db.doc("config/shopifySync").get(),
    deps.db.doc(`shopifyConnections/${shop}`).get(), deps.db.doc(`shopifyApps/${shop}`).get()]);
  return {cfg: cfg.exists ? cfg.data() : undefined, connection: conn.exists ? conn.data() : null, app: app.exists ? app.data() : null};
}

/** Reconcile: an import whose step failed or died is moved on; after MAX_BUMPS it is given up. */
async function bumpStale(deps, shop) {
  const j = await lastImport(deps, shop);
  if (!j || j.status !== "running" || deps.now() - Number(j.lastStepAtMs || j.startedAtMs || 0) < RUNNING_STALE_MS) return false;
  if ((Number(j.bumps) || 0) >= MAX_BUMPS) { await j.ref.update({status: "failed", lease: null, updatedAt: deps.serverNow()}); return false; }
  await j.ref.update({step: (Number(j.step) || 0) + 1, bumps: (Number(j.bumps) || 0) + 1, lease: null, lastStepAtMs: deps.now(), updatedAt: deps.serverNow()});
  return true;
}

/**
 * One page. Safe to call twice for the same step: the job lease and the step
 * number make the second call a no-op.
 * @return {Promise<"done"|"continued"|"skipped"|"stopped">}
 */
async function importStep(deps, importId) {
  const ref = deps.db.doc(`shopifyImports/${importId}`);
  const holder = deps.holder || "import";
  const job = await deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const j = s.exists ? s.data() : null;
    if (!j || j.status !== "running") return null;
    if (j.lease && j.lease.holder !== holder && Number(j.lease.until) > deps.now()) return null;
    tx.update(ref, {lease: {holder, until: deps.now() + JOB_LEASE_MS, step: j.step}});
    return j;
  });
  if (!job) return "skipped";
  const ctx = await readCtx(deps, job.shopDomain);
  if (!connectionUsable(ctx, deps.flags) || ctx.connection.uid !== job.uid || !ctx.connection.locationGid) {
    await ref.update({status: "stopped", lease: null, lastError: "connection_not_usable", updatedAt: deps.serverNow()});
    return "stopped";
  }
  let page;
  try {
    page = await shopApi.productsPage(deps, {shop: job.shopDomain, locationGid: ctx.connection.locationGid, after: job.cursor});
  } catch (e) {
    // Left running with its lease expiring: the reconcile scheduler bumps it again.
    await ref.update({lease: null, lastError: String(e && e.code || "shopify_error").slice(0, 60), updatedAt: deps.serverNow()});
    return "stopped";
  }
  const mapped = [];
  for (const p of page.products) {
    const truncated = !!(p.variants && p.variants.pageInfo && p.variants.pageInfo.hasNextPage);
    for (const it of mapProduct(p, {shopCurrency: ctx.connection.currency, shopName: ctx.connection.shopName}).items) {
      if (!docs.numericId(it.inventoryItemGid)) continue; // a variant without an inventory item can't sync
      if (truncated) it.notes.push("variants_truncated");
      mapped.push(it);
    }
  }
  const refs = mapped.map((m) => deps.db.doc(`shopifyItems/${docs.itemId(job.shopDomain, m.inventoryItemGid)}`));
  // One transaction per item: imports run on their own now, so a publish or a sale may be moving the same item.
  const one = (m, i) => deps.db.runTransaction(async (tx) => {
    const s = await tx.get(refs[i]);
    const prev = s.exists ? s.data() : null;
    let revive = false;
    if (mayComeBack(prev, m, ctx.connection)) {
      const l = prev.listingId ? await vault.get(deps.db, prev.listingId, tx) : null;
      revive = !!l && l.exists && cleanlyEnded(l.data());
    }
    const doc = mergeImported(prev, m, {shopDomain: job.shopDomain, uid: job.uid, revive, connection: ctx.connection,
      categoryMap: ctx.connection.categoryMap, now: deps.serverNow()});
    if (!prev) doc.createdAt = deps.serverNow();
    const held = ctx.connection.started === true && doc.state === "needs_info" && doc.heldNoted !== true;
    if (held) doc.heldNoted = true;
    tx.set(refs[i], doc);
    return held ? {title: m.mapped.title, reason: whyHeld(doc.validation).slice(0, 2).join(" "), itemId: refs[i].id} : null;
  });
  for (let i = 0; i < mapped.length; i += 20) {
    const held = await Promise.all(mapped.slice(i, i + 20).map((m, k) => one(m, i + k)));
    for (const h of held) if (h) await policy.record(deps, {uid: job.uid, source: "shopify", kind: "held", ...h});
  }
  const more = page.hasNextPage && !!page.endCursor;
  await ref.update({cursor: page.endCursor, pages: (job.pages || 0) + 1, items: (job.items || 0) + mapped.length, lease: null, lastStepAtMs: deps.now(),
    lastError: null, updatedAt: deps.serverNow(), ...(more ? {step: job.step + 1} : {status: "done", doneAtMs: deps.now()})});
  if (!more) await recount(deps, job.shopDomain);
  return more ? "continued" : "done";
}

/** Recount the shop's items for the Connected tools card. */
async function recount(deps, shop) {
  const snap = await deps.db.collection("shopifyItems").where("shopDomain", "==", shop).get();
  const counts = {needsInfo: 0, ready: 0, live: 0, blocked: 0, ended: 0, skipped: 0, publishing: 0, held: 0, error: 0};
  const key = {needs_info: "needsInfo"};
  snap.docs.forEach((d) => { const k = key[d.data().state] || d.data().state; if (k in counts) counts[k]++; });
  await deps.db.doc(`shopifyConnections/${shop}`).update({counts, lastFullSyncAt: deps.serverNow(), updatedAt: deps.serverNow()});
  return counts;
}

module.exports = {fillSuggestions, withDefaults, whyHeld, mayComeBack, cleanlyEnded, lastImport, bumpStale, MAX_BUMPS, connectionUsable, reviewState, mergeImported, startImport, importStep, recount, AUTO_STATES, JOB_LEASE_MS};

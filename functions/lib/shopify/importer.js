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

const JOB_LEASE_MS = 120000;
const AUTO_STATES = ["needs_info", "ready", "blocked", "error"]; // the import may move these; the rest are the seller's or the sync's

/** Is the connection usable for reading Shopify and writing our own items? (Listing writes also need !paused.) */
function connectionUsable({cfg, connection, app}, flags) {
  if (!config.syncEnabled(flags)) return false;
  if (!app || app.status !== "registered") return false;
  if (!connection || connection.status !== "active") return false;
  return config.shopAllowed(connection.shopDomain, cfg, flags) && config.uidAllowed(connection.uid, cfg, flags);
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
function mergeImported(existing, mapped, {shopDomain, uid, categoryMap, now}) {
  const base = docs.buildItemDoc(mapped, {shopDomain, uid, now});
  const prev = existing || null;
  const draft = prev && prev.draft && typeof prev.draft === "object" ? {...prev.draft} : {};
  // "All items of product type X are category Y", remembered from the review screen (the seller's own answer).
  const pt = mapped.snapshot.productType;
  if (!draft.category && pt && categoryMap && typeof categoryMap[pt] === "string") draft.category = categoryMap[pt];
  const out = {...base, draft};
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
  const r = reviewState(out, draft);
  return {...out, state: r.state, validation: r.validation};
}

/** Start an import job for a claimed shop. */
async function startImport(deps, {shop, uid}) {
  const ref = deps.db.collection("shopifyImports").doc();
  await ref.set({shopDomain: shop, uid, status: "running", step: 1, cursor: null, pages: 0, items: 0,
    startedAtMs: deps.now(), lease: null, lastError: null, updatedAt: deps.serverNow()});
  return ref.id;
}

async function readCtx(deps, shop) {
  const [cfg, conn, app] = await Promise.all([deps.db.doc("config/shopifySync").get(),
    deps.db.doc(`shopifyConnections/${shop}`).get(), deps.db.doc(`shopifyApps/${shop}`).get()]);
  return {cfg: cfg.exists ? cfg.data() : undefined, connection: conn.exists ? conn.data() : null, app: app.exists ? app.data() : null};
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
  const snaps = refs.length ? await deps.db.getAll(...refs) : [];
  const batch = deps.db.batch();
  mapped.forEach((m, i) => {
    const prev = snaps[i].exists ? snaps[i].data() : null;
    const doc = mergeImported(prev, m, {shopDomain: job.shopDomain, uid: job.uid,
      categoryMap: ctx.connection.categoryMap, now: deps.serverNow()});
    if (!prev) doc.createdAt = deps.serverNow();
    batch.set(refs[i], doc);
  });
  const more = page.hasNextPage && !!page.endCursor;
  batch.update(ref, {cursor: page.endCursor, pages: (job.pages || 0) + 1, items: (job.items || 0) + mapped.length, lease: null,
    lastError: null, updatedAt: deps.serverNow(), ...(more ? {step: job.step + 1} : {status: "done", doneAtMs: deps.now()})});
  await batch.commit();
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

module.exports = {connectionUsable, reviewState, mergeImported, startImport, importStep, recount, AUTO_STATES, JOB_LEASE_MS};

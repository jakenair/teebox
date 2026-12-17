"use strict";
// Connected eBay stores (2026-12-17). Everything is injected (deps), so it runs
// the same in unit tests, the emulator and production.
//
//   ebayConnections/{uid}   the store: username, status, started, keepPrices, counts
//   ebaySecrets/{uid}       the sealed eBay token (server only, never sent to a browser)
//   ebayItems/{uid}_{item}  one eBay listing: what it maps to, its state, its TeeBox listing
//
// SELF-SERVE IS OFF: only accounts in config/ebaySync.testUids can connect until
// eBay answers the license question (founder 2026-12-17). Shops already synced
// by the Bay Golf sync (lib/ebaySource EBAY_SELLERS) can't connect here, so
// nothing is listed twice; they keep working as they are.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor.

const policy = require("../storeSync/policy");
const {mapItem, evaluate} = require("./mapping");
const browse = require("./browse");
const edit = require("../listingEdit");
const vault = require("../listingVault");
const {inCheckout} = require("../checkoutHold");
const {EBAY_SELLERS} = require("../ebaySource");

const OPEN = false; // founder 2026-12-17: not for new shops until eBay answers
const SOURCE = "ebay";
const REMOVED_VIA = "ebay_sync";
const LIVE = ["live", "held", "publishing"];
const OPEN_STATES = ["checking", "needs_info", "ready", "blocked", "error"];
const DETAIL_PER_RUN = 150;
const KEEP_FOR_CHECKS = 50; // calls kept back each run for sold/ended checks
const HOT_MS = 6 * 3600e3;
const COLD_MS = 24 * 3600e3;
const DETAIL_FRESH_MS = 6 * 3600e3;
const LEASE_MS = 120000;
const REPEAT_DAYS = 60;
const PULLED = ["admin_takedown", "admin_ban", "authenticity_review"];

const itemDoc = (uid, itemId) => `ebayItems/${uid}_${itemId}`;
const synced = new Set(EBAY_SELLERS.map((s) => s.uid));

/** May this account use eBay connect? Pure. */
function allowed(uid, cfg, flags) {
  if (!uid || synced.has(uid)) return false;
  const open = flags && typeof flags.open === "boolean" ? flags.open : OPEN;
  return open || (Array.isArray(cfg && cfg.testUids) && cfg.testUids.includes(uid));
}
const readCfg = async (db) => { const s = await db.doc("config/ebaySync").get(); return s.exists ? s.data() || {} : {}; };

/** The seller's draft with their shop-wide default condition under it. Pure. */
const draftOf = (it, conn) => ({...(conn.defaultCondition && !(it.draft || {}).condition ? {condition: conn.defaultCondition} : {}), ...(it.draft || {})});

/** State for an item that isn't live, from what eBay told us and the seller's answers. Pure. */
function judge(it, conn, repeatKeys) {
  if (!it.m) return {state: "checking", why: ["Checking this item with eBay."], errors: []};
  const e = evaluate(it.m, draftOf(it, conn));
  if (e.state === "ready" && repeatKeys && repeatKeys.has(policy.titleKey(it.m.title)) && !(it.draft && it.draft.repeatOk)) {
    return {state: "needs_info", why: ["This looks like an item that already sold or was taken down on TeeBox. Check it before it goes live."], errors: [{field: "repeat", message: "Possible repeat"}]};
  }
  return {state: e.state, why: e.why, errors: e.errors};
}

/** What the TeeBox quantity should be. Never raised after a TeeBox sale (we can't lower eBay's count). Pure. */
function wantQuantity(l, ebayQty, nowMs) {
  const sold = Number(l.quantitySold) || 0;
  const taken = sold + (Number(l.quantityReserved) || 0) * (inCheckout(l, nowMs) ? 1 : 0);
  const nowAvail = Math.max(0, (Number(l.quantity) || 0) - taken);
  const want = Math.min(99 - taken, sold > 0 ? Math.min(ebayQty, nowAvail) : ebayQty);
  return {want: Math.max(0, want), nowAvail};
}

// ── listing writes (same rules as the seller API and Shopify sync) ─────────

async function endListing(deps, {listingId, uid, reason}) {
  const ref = deps.db.doc(`listings/${listingId}`);
  try {
    return await vault.withOpen(deps.db, listingId, () => deps.db.runTransaction(async (tx) => {
      const s = await tx.get(ref); const l = s.exists ? s.data() : null;
      if (!l || l.sellerId !== uid || l.status === "removed") return "already";
      vault.assertOpen(l);
      if (inCheckout(l, deps.now())) return "held";
      const u = edit.endUpdate(l, {nowMs: deps.now(), FieldValue: deps.FieldValue, fields: {removedReason: reason, removedVia: REMOVED_VIA}});
      if (!u) return "already";
      tx.update(ref, u);
      return "ended";
    }), {sellerId: uid});
  } catch (e) {
    if (e && e.code === "listing_sold") return "sold";
    if (e && e.code === "checkout_in_progress") return "held";
    throw e;
  }
}

async function editListing(deps, {listingId, uid, body}) {
  const ref = deps.db.doc(`listings/${listingId}`);
  try {
    await vault.withOpen(deps.db, listingId, () => deps.db.runTransaction(async (tx) => {
      const s = await tx.get(ref); const l = s.exists ? s.data() : null;
      if (!l || l.sellerId !== uid) throw Object.assign(new Error("listing_missing"), {code: "listing_missing"});
      vault.assertOpen(l);
      tx.update(ref, edit.editUpdate(l, body, {stored: null, degraded: false, nowMs: deps.now(), FieldValue: deps.FieldValue}).update);
    }), {sellerId: uid});
    return "edited";
  } catch (e) {
    if (e && (e.code === "checkout_in_progress" || e.code === "listing_sold")) return "held";
    throw e;
  }
}

// ── one run for one store ──────────────────────────────────────────────────

/** What happened to a live item's TeeBox listing since the last run. Pure. */
function listingFate(l) {
  if (!l) return {ended: true, reason: "listing_missing", terminal: true};
  if (l.status === "sold" || (Number(l.quantitySold) > 0 && Number(l.quantitySold) >= Number(l.quantity))) return {ended: true, reason: "sold_on_teebox", terminal: true};
  if (l.status === "removed" && l.removedVia !== REMOVED_VIA) {
    return {ended: true, terminal: true, reason: PULLED.includes(l.removedReason) ? "pulled_by_admin" : "ended_by_seller"};
  }
  if (l.status === "expired") return {ended: true, reason: "expired", terminal: true};
  return {ended: false};
}

/**
 * One pass over one store. Safe to repeat. deps: {db, now, at, serverNow,
 * FieldValue, fetch, sleep, appToken, flags, callsPerDay?}
 * @return {Promise<object>} counts for the log
 */
async function runStore(deps, uid) {
  const out = {uid, listed: 0, added: 0, detailed: 0, ended: 0, priced: 0, qty: 0, queued: 0, stoppedBy: null};
  const cref = deps.db.doc(`ebayConnections/${uid}`);
  const cs = await cref.get();
  if (!cs.exists) return {...out, stoppedBy: "no_connection"};
  const conn = cs.data();
  if (conn.listingsPendingOffSale) return {...out, ...(await takeOffSale(deps, uid, conn.offSaleReason || "store_disconnected"))};
  if (conn.status !== "active") return {...out, stoppedBy: "not_active"};
  const cfg = await readCfg(deps.db);
  if (!allowed(uid, cfg, deps.flags) || cfg.paused === true) return {...out, stoppedBy: "not_available"};

  const B = await browse.client(deps);
  try {
    const items = new Map((await deps.db.collection("ebayItems").where("uid", "==", uid).get()).docs.map((d) => [d.data().itemId, {ref: d.ref, ...d.data()}]));
    const list = await B.listSeller(conn.username);
    out.listed = list.items.length;
    const seen = new Set();
    let batch = deps.db.batch(); let n = 0;
    const flush = async () => { if (n) await batch.commit(); batch = deps.db.batch(); n = 0; };
    for (const s of list.items) {
      seen.add(s.itemId);
      const it = items.get(s.itemId);
      if (!it) {
        const doc = {uid, itemId: s.itemId, state: "checking", summary: s, m: null, draft: {}, auto: !!conn.started, createdAtMs: deps.now(), lastSeenAtMs: deps.now(), why: ["Checking this item with eBay."]};
        batch.set(deps.db.doc(itemDoc(uid, s.itemId)), doc); items.set(s.itemId, {ref: deps.db.doc(itemDoc(uid, s.itemId)), ...doc}); out.added++;
      } else {
        batch.update(it.ref, {summary: s, lastSeenAtMs: deps.now()}); it.summary = s;
      }
      if (++n >= 400) await flush();
    }
    await flush();

    // Gone from the store: confirmed one by one before anything comes down. Only when the list was read in full.
    if (list.complete) {
      for (const it of items.values()) {
        if (seen.has(it.itemId) || !(LIVE.includes(it.state) || OPEN_STATES.includes(it.state) || it.state === "checking")) continue;
        if (B.left() <= 0) { out.stoppedBy = "daily_limit"; break; }
        const v = await B.getItem(it.itemId);
        if (v.state === "gone") { await goneOnEbay(deps, it, v.why); out.ended++; }
      }
    } else out.stoppedBy = "list_incomplete:" + list.why;

    // Details for new items, oldest first, keeping calls back for the checks above.
    const repeat = await repeatKeys(deps, uid);
    const todo = [...items.values()].filter((it) => it.state === "checking").sort((a, b) => a.createdAtMs - b.createdAtMs);
    for (const it of todo.slice(0, DETAIL_PER_RUN)) {
      if (B.left() <= KEEP_FOR_CHECKS) { out.stoppedBy = out.stoppedBy || "daily_limit"; break; }
      await detail(deps, B, it, conn, repeat); out.detailed++;
    }

    // Live items: what happened on TeeBox, then eBay's quantity and price.
    for (const it of items.values()) {
      if (!["live", "held"].includes(it.state) || !it.listingId) continue;
      const l = (await vault.get(deps.db, it.listingId)).data() || null;
      const fate = listingFate(l);
      if (fate.ended) {
        await it.ref.update({state: "ended", endedReason: fate.reason, terminal: fate.terminal, priceDiffers: false});
        await policy.record(deps, {uid, source: SOURCE, kind: "removed", title: it.m && it.m.title, reason: fate.reason, itemId: it.itemId, listingId: it.listingId});
        out.ended++; continue;
      }
      out.priced += await priceStep(deps, it, l, conn);
      const due = deps.now() - (it.checkedAtMs || 0) >= ((Number(l.ask) >= 75 || Number(l.quantity) > 1) ? HOT_MS : COLD_MS);
      if (due && B.left() > 0) out.qty += await quantityStep(deps, B, it, l);
    }

    // Publishing: only after the seller started, only once payouts and ship-from are done, within the cap.
    if (conn.started) out.queued = await queueReady(deps, uid, conn);
    await recount(deps, uid);
    await cref.update({lastScanAtMs: deps.now(), lastScan: {...out, uid: null}, scanRequested: false});
    return out;
  } finally {
    await B.settle();
  }
}

async function repeatKeys(deps, uid) {
  const since = deps.now() - REPEAT_DAYS * 864e5;
  const s = await deps.db.collection("ebayItems").where("uid", "==", uid).where("terminal", "==", true).get();
  return new Set(s.docs.map((d) => d.data()).filter((x) => (x.endedAtMs || 0) >= since && x.m && ["sold_on_teebox", "pulled_by_admin"].includes(x.endedReason))
      .map((x) => policy.titleKey(x.m.title)));
}

async function detail(deps, B, it, conn, repeat) {
  const v = await B.getItem(it.itemId);
  if (v.state === "error") return;
  if (v.variations) { await it.ref.update({state: "blocked", why: ["This eBay listing has options to choose from. List each one on TeeBox yourself."], detailAtMs: deps.now()}); it.state = "blocked"; return; }
  if (v.state === "gone") { await it.ref.update({state: "ended", endedReason: "gone_on_ebay", endedAtMs: deps.now(), why: ["No longer for sale on eBay."]}); it.state = "ended"; return; }
  const m = mapItem(v.item);
  const j = judge({...it, m}, conn, repeat);
  await it.ref.update({m, detailAtMs: deps.now(), state: j.state, why: j.why, errors: j.errors});
  Object.assign(it, {m, state: j.state});
  if (j.state === "needs_info" && conn.started) await policy.record(deps, {uid: it.uid, source: SOURCE, kind: "held", title: m.title, reason: (j.why || [])[0], itemId: it.itemId});
}

async function goneOnEbay(deps, it, why) {
  if (LIVE.includes(it.state) && it.listingId) {
    const r = await endListing(deps, {listingId: it.listingId, uid: it.uid, reason: "seller_sold_elsewhere"});
    if (r === "held") { await it.ref.update({state: "held", pendingEnd: "gone_on_ebay"}); return; }
    await policy.record(deps, {uid: it.uid, source: SOURCE, kind: "removed", title: it.m && it.m.title, reason: "Sold or ended on eBay", itemId: it.itemId, listingId: it.listingId});
  }
  await it.ref.update({state: "ended", endedReason: "gone_on_ebay", endedAtMs: deps.now(), terminal: false, pendingEnd: null, priceDiffers: false, why: [String(why || "Ended on eBay")]});
  it.state = "ended";
}

/** Price: copied at import. Later changes only with "keep prices in sync", else shown in Admin. @return {number} */
async function priceStep(deps, it, l, conn) {
  const src = it.summary && it.summary.priceCents;
  if (!Number.isFinite(src)) return 0;
  const tb = Math.round(Number(l.ask) * 100);
  if (src === tb) { if (it.priceDiffers) await it.ref.update({priceDiffers: false, sourcePriceCents: src}); return 0; }
  if (conn.keepPrices === true && src >= 500) {
    const r = await editListing(deps, {listingId: it.listingId, uid: it.uid, body: {price: src / 100}});
    if (r === "edited") {
      await it.ref.update({priceDiffers: false, sourcePriceCents: src});
      await policy.record(deps, {uid: it.uid, source: SOURCE, kind: "price", title: l.title, reason: `$${(tb / 100).toFixed(2)} → $${(src / 100).toFixed(2)}`, itemId: it.itemId, listingId: it.listingId});
      return 1;
    }
    return 0;
  }
  if (!it.priceDiffers || it.sourcePriceCents !== src) await it.ref.update({priceDiffers: true, sourcePriceCents: src, priceSeenAtMs: deps.now()});
  return 0;
}

async function quantityStep(deps, B, it, l) {
  const v = await B.getItem(it.itemId);
  if (v.state === "error") return 0;
  if (v.state === "gone") { await goneOnEbay(deps, it, v.why); return 1; }
  await it.ref.update({checkedAtMs: deps.now()});
  const q = mapItem(v.item).quantity;
  const {want, nowAvail} = wantQuantity(l, q, deps.now());
  if (want <= 0) { await goneOnEbay(deps, it, "None left on eBay"); return 1; }
  if (want === nowAvail) return 0;
  return (await editListing(deps, {listingId: it.listingId, uid: it.uid, body: {quantity_available: want}})) === "edited" ? 1 : 0;
}

/** Ready items -> publishing, within the cap and this run's 200. @return {number} */
async function queueReady(deps, uid, conn) {
  const pol = await policy.sellerPolicy(deps.db, uid);
  await deps.db.doc(`ebayConnections/${uid}`).update({setup: pol.setup});
  if (!pol.ready) return 0;
  const q = await deps.db.collection("ebayItems").where("uid", "==", uid).where("state", "in", ["ready", "publishing"]).get();
  const publishing = q.docs.filter((d) => d.data().state === "publishing").length;
  const room = policy.roomFor({cap: pol.cap, live: (await policy.liveCount(deps.db, uid)) + publishing});
  const ready = q.docs.filter((d) => d.data().state === "ready" && d.data().auto !== false).sort((a, b) => (a.data().createdAtMs || 0) - (b.data().createdAtMs || 0)).slice(0, room);
  for (const d of ready) await d.ref.update({state: "publishing", queuedAtMs: deps.now(), lease: null});
  return ready.length;
}

/**
 * Publish one queued item (Firestore trigger on state -> publishing). deps add
 * {auth, Timestamp, nowMs, fetchPhoto, storePhoto, scanText, logError}.
 */
async function publishOne(deps, docId) {
  const ref = deps.db.doc(`ebayItems/${docId}`);
  const holder = deps.holder || "publish";
  const it = await deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref); const x = s.exists ? s.data() : null;
    if (!x || x.state !== "publishing") return null;
    if (x.lease && x.lease.holder !== holder && x.lease.until > deps.now()) return null;
    tx.update(ref, {lease: {holder, until: deps.now() + LEASE_MS}});
    return x;
  });
  if (!it) return {state: "skipped"};
  const fail = async (code, state = "error") => { await ref.update({state, lease: null, lastError: code}); return {state, error: code}; };
  const conn = (await deps.db.doc(`ebayConnections/${it.uid}`).get()).data();
  if (!conn || conn.status !== "active" || !allowed(it.uid, await readCfg(deps.db), deps.flags)) return fail("not_available", "ready");
  const pol = await policy.sellerPolicy(deps.db, it.uid);
  if (!pol.ready) return fail("setup_needed", "ready");
  // Still for sale on eBay right now? Fresh details if ours are old.
  let m = it.m;
  if (!m || deps.now() - (it.detailAtMs || 0) > DETAIL_FRESH_MS) {
    const B = await browse.client(deps);
    try {
      const v = await B.getItem(it.itemId);
      if (v.state === "gone") { await ref.update({state: "ended", endedReason: "gone_on_ebay", lease: null}); return {state: "ended"}; }
      if (v.state !== "ok" || !v.item) return fail("ebay_unreachable", "ready");
      m = mapItem(v.item);
      await ref.update({m, detailAtMs: deps.now()});
    } finally { await B.settle(); }
  }
  const e = evaluate(m, draftOf(it, conn));
  if (e.state !== "ready") { await ref.update({state: e.state, why: e.why, errors: e.errors, lease: null}); return {state: e.state}; }
  const lc = require("../listingCreate");
  let seller;
  try { seller = await lc.assertSellerCanList({db: deps.db, auth: deps.auth, uid: it.uid}); } catch (_e) { return fail("seller_cannot_list"); }
  const v = e.value;
  const scan = await deps.scanText({title: v.title, brand: v.brand, desc: v.desc, cat: v.cat, condition: v.condition}, it.uid);
  if (scan && scan.clean === false) return fail("content_violation", "blocked");
  const err = (code) => () => Object.assign(new Error(code), {code});
  try {
    const {listingId} = await require("../listingCreateWithPhotos").createListingWithPhotos(deps, {
      uid: it.uid, user: seller.user, value: v, urls: m.photos, seller: {...seller, cap: policy.DAY_LISTINGS}, photoCap: policy.DAY_PHOTOS,
      source: SOURCE, preapproved: pol.featured, serverFields: {ebaySourceItemId: it.itemId}, resumeListingId: it.listingId || null, logLabel: "ebayPublish",
      withTx: async (tx) => {
        const [cs, is] = await tx.getAll(deps.db.doc(`ebayConnections/${it.uid}`), ref);
        if (!cs.exists || cs.data().status !== "active") throw Object.assign(new Error("connection_not_active"), {code: "connection_not_active"});
        if (!is.exists || is.data().state !== "publishing" || is.data().listingId) throw Object.assign(new Error("item_moved_on"), {code: "item_moved_on"});
      },
      errors: {dailyLimit: err("daily_limit_reached"), photoLimit: err("photo_limit_reached"), photoShort: err("photo_fetch_failed")},
    });
    await ref.update({state: "live", listingId, lease: null, lastError: null, publishedAtMs: deps.now(), importPriceCents: Math.round(v.ask * 100), sourcePriceCents: Math.round(v.ask * 100), priceDiffers: false, checkedAtMs: deps.now()});
    await policy.record(deps, {uid: it.uid, source: SOURCE, kind: "added", title: v.title, itemId: it.itemId, listingId});
    return {state: "live", listingId};
  } catch (e2) {
    return fail(String((e2 && e2.code) || "publish_failed").slice(0, 60));
  }
}

/** Disconnect / permission gone / account closed: every synced listing comes down (never mid-checkout; sold is untouched). */
async function takeOffSale(deps, uid, reason) {
  const q = await deps.db.collection("ebayItems").where("uid", "==", uid).where("state", "in", [...LIVE, ...OPEN_STATES, "checking"]).get();
  let ended = 0; let held = 0;
  for (const d of q.docs) {
    const it = d.data();
    if (!it.listingId) { await d.ref.update({state: "ended", endedReason: reason, lease: null}); continue; }
    const r = await endListing(deps, {listingId: it.listingId, uid, reason: "store_disconnected"});
    if (r === "held") { held++; continue; }
    ended++;
    await d.ref.update({state: "ended", endedReason: reason, endedAtMs: deps.now(), lease: null, priceDiffers: false});
    await policy.record(deps, {uid, source: SOURCE, kind: "removed", title: it.m && it.m.title, reason: "Store disconnected", itemId: it.itemId, listingId: it.listingId});
  }
  if (!held) await deps.db.doc(`ebayConnections/${uid}`).update({listingsPendingOffSale: false});
  await recount(deps, uid);
  return {ended, held};
}

async function recount(deps, uid) {
  const s = await deps.db.collection("ebayItems").where("uid", "==", uid).select("state").get();
  const counts = {};
  s.docs.forEach((d) => { const k = d.data().state; counts[k] = (counts[k] || 0) + 1; });
  await deps.db.doc(`ebayConnections/${uid}`).update({counts});
  return counts;
}

module.exports = {OPEN, SOURCE, REMOVED_VIA, allowed, readCfg, judge, draftOf, wantQuantity, listingFate, runStore, publishOne, takeOffSale, recount, endListing, itemDoc, LIVE, OPEN_STATES};

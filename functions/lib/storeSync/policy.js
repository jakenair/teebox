"use strict";
// Rules shared by every connected store (eBay and Shopify), 2026-12-17. One
// place, so the two can't drift:
//   - at most 100 live synced listings per seller; Admin can set another number
//     per seller (storeCaps/{uid}.cap); Featured Shops have no limit
//   - nothing goes live before payouts are on AND a ship-from address is saved
//   - at most 200 new items per sync run
//   - the source's price is copied once, at import. Later changes are shown in
//     Admin and applied only if the seller turned on "keep prices in sync"
//   - an item that sold, or that the seller or an admin took down, is never
//     added again
//   - $300+ listings of a Featured Shop skip the authenticity queue; everyone
//     else's go through it as usual
//
// Both sources answer the settings page in one shape; see VIEW below.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor
// (test/unit/noMoneyIntegrations.test.js).

const {hasShipFrom} = require("../buyable");

const DEFAULT_CAP = 100;
const MAX_CAP = 10000;
const MAX_NEW_PER_RUN = 200;
const SOURCES = ["ebay", "shopify"];
const NAME = {ebay: "eBay", shopify: "Shopify"};
// What a sync may create and download per seller per day: room for hourly runs, not the CSV upload's 25/200.
const DAY_LISTINGS = 2000;
const DAY_PHOTOS = 20000;
const LOG = "storeSyncLog";
const LOG_DAYS = 90;

/*
 * VIEW: what the ebayStore and shopifyStore callables answer.
 *  op "list"     {source, shop, name, status, paused, scanning, started, setup: {payouts, shipFrom}, cap: number|null,
 *                 live, keepPrices, truncated, items: [row]}
 *    row         {itemId, state, listingId, title, price, quantity, photo, photos: n, category, why: [string]}
 *    state       needs_info | ready | publishing | live | held | ended | skipped | blocked | error
 *  op "item"     {itemId} -> row + {photos: [url], brand, condition, suggested: {category, condition, specs}, draft, errors}
 *  op "save"     {itemId, draft} -> {itemId, state, errors}
 *  op "set"      {itemId, action: "skip"|"unskip"}
 *  op "start"    {shop, all: true} or {shop, itemIds} -> {starting, held, skipped}
 *  op "settings" {shop, keepPrices}
 *  op "rescan"   {shop}
 *  op "disconnect" {shop} -> {status: "disconnected", live}
 */

/** A whole number 0..10000, or null when none is set. Pure. */
function capOverride(v) {
  return Number.isInteger(v) && v >= 0 && v <= MAX_CAP ? v : null;
}

/** @return {number|null} null = no limit. Pure. */
function capFor({featured, override}) {
  if (featured) return null;
  const o = capOverride(override);
  return o === null ? DEFAULT_CAP : o;
}

/** How many more may go live in this run. Pure. */
function roomFor({cap, live}) {
  return Math.max(0, Math.min(MAX_NEW_PER_RUN, cap === null ? MAX_NEW_PER_RUN : cap - live));
}

/** Everything about the seller a sync run needs, read fresh. */
async function sellerPolicy(db, uid) {
  const [u, f, c] = await Promise.all([db.doc(`users/${uid}`).get(), db.doc(`featuredShops/${uid}`).get(), db.doc(`storeCaps/${uid}`).get()]);
  const user = u.exists ? u.data() || {} : {};
  const featured = f.exists && f.data().active === true;
  const setup = {payouts: user.stripeChargesEnabled === true, shipFrom: hasShipFrom(user)};
  return {user, featured, cap: capFor({featured, override: c.exists ? c.data().cap : null}), setup,
    ready: setup.payouts && setup.shipFrom && user.banned !== true};
}

/** The seller's synced listings that are up now, from any source. */
async function liveCount(db, uid) {
  const s = await db.collection("listings").where("sellerId", "==", uid).where("status", "in", ["active", "pending"]).select("source").get();
  return s.docs.filter((d) => SOURCES.includes(d.data().source)).length;
}

/** One line for the seller's daily email. Never throws. kind: added | held | removed | price */
async function record(deps, {uid, source, kind, title, reason, itemId, listingId}) {
  try {
    await deps.db.collection(LOG).add({uid, source, kind, title: String(title || "Untitled").slice(0, 140), reason: reason ? String(reason).slice(0, 200) : null,
      itemId: itemId || null, listingId: listingId || null, atMs: deps.now(), expireAt: deps.at(deps.now() + LOG_DAYS * 864e5)});
  } catch (_e) { /* the log never stops a sync */ }
}

/** Admin's Activity tab: connects, disconnects and cap changes. `write` is a transaction or batch. */
function adminLog(write, db, serverNow, {uid, name, action, reason, before, after, metadata}) {
  write.set(db.collection("adminActions").doc(), {adminUid: uid, adminEmail: "", by: "seller", action, targetType: "user", targetId: uid,
    reason: reason || "", metadata: {name: String(name || "").slice(0, 80), before: before || null, after: after || null, ...(metadata || {})}, performedAt: serverNow});
}

/** Loose match for "is this the same item again?". Pure. */
const titleKey = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

module.exports = {DEFAULT_CAP, MAX_CAP, MAX_NEW_PER_RUN, DAY_LISTINGS, DAY_PHOTOS, SOURCES, NAME, LOG, capOverride, capFor, roomFor, sellerPolicy, liveCount, record, adminLog, titleKey};

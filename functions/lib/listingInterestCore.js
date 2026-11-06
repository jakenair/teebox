// functions/lib/listingInterestCore.js — watcher-facing listing activity:
// price drops, per-day view counting and the "interest is heating up" email.
//
// Every decision (thresholds, recipient selection, caps, dedupe ids, the kill
// switch) is a pure function here so node:test can cover it with no emulator;
// the few Firestore helpers take an injected db. The Cloud Functions that wire
// these up live in functions/listingInterest.js (views + heating-up) and
// functions/missingProducers.js (price drop).
//
// Source of truth for "who watches this listing" is listings/{id}/watchers/
// {uid} (Phase 3, lib/watch.js). The old collectionGroup('watchlist') read
// (users/{uid}/watchlist/{listingId}) matched ZERO docs in prod, which is why
// no price-drop email or notification had ever been produced.

"use strict";

const crypto = require("crypto");

// ── Kill switch ─────────────────────────────────────────────────────────
// Defaults OFF. Anything other than the exact string "true" means compute +
// log only: no email, no in-app notification, no dedupe/cap docs consumed
// (so turning it on later doesn't find caps burned by dry runs).
const ENABLE_ENV = "LISTING_INTEREST_EMAILS_ENABLED";
function isEnabled(env) {
  return (env || process.env)[ENABLE_ENV] === "true";
}

// ── Thresholds ──────────────────────────────────────────────────────────
const TZ = "America/Chicago";
// Price drop: unchanged from the original producer (skip rounding tweaks).
const PRICE_DROP_MIN_FRAC = 0.05;
// Heating up, views signal: fires once per listing per Chicago day when the
// distinct-viewer count for the day crosses this.
const HEAT_VIEWS_THRESHOLD = 10;
// Heating up, watcher signal: a new like fires when the listing then has at
// least this many watchers. 2 = "you're not alone" (the recipient plus the
// new liker), which is also the smallest count the email will print.
const HEAT_MIN_WATCHERS = 2;
// Display floors for the email body.
const SHOW_WATCHERS_MIN = 2;
const SHOW_VIEWS_MIN = 5;
// Caps (enforced with server-side docs in listingInterestCaps/).
const PAIR_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000; // per (listing, watcher)
// Views: anonymous device ids are client-chosen, so one IP may contribute at
// most this many distinct anonymous viewers per listing per day.
const ANON_PER_IP_PER_LISTING_DAY = 3;
const VIEW_RATE_PER_MIN = 60;
// Fan-out ceiling per event (matches the old producers' limit).
const MAX_WATCHERS_READ = 500;
// Per-viewer marker docs carry expireAt for a Firestore TTL policy.
const VIEW_MARKER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Heating-up EMAIL audience (founder decision 2026-11-06): marketing opt-in
// AND active within this many days. Inactive or non-consenting watchers still
// get the in-app notification; only the email is gated.
const ACTIVITY_AUDIENCE_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

// ── Dates ───────────────────────────────────────────────────────────────
function chicagoDayKey(when) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(when || new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return get("year") + "-" + get("month") + "-" + get("day");
}

// ── Viewer identity ─────────────────────────────────────────────────────
// Anonymous viewers send a random per-device id (js/app-main.js, localStorage
// tb_vid). Format is strict so the id can't smuggle a path or a huge string.
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
function isValidDeviceId(s) {
  return typeof s === "string" && DEVICE_ID_RE.test(s);
}

function isValidListingId(s) {
  return typeof s === "string" && s.length > 0 && s.length <= 128 &&
    !s.includes("/");
}

/** "u:<uid>" when signed in (anonymous auth included), else "d:<deviceId>". */
function viewerKey({uid, deviceId}) {
  if (uid) return "u:" + uid;
  if (isValidDeviceId(deviceId)) return "d:" + deviceId;
  return null;
}

/**
 * Marker doc id for one viewer on one listing-day. Salted with the listing
 * and day so the same person hashes differently on every listing and every
 * day (no cross-listing linkage even for someone with Admin access).
 */
function viewerHash(listingId, dayKey, key) {
  return crypto.createHash("sha256")
      .update(`${listingId}|${dayKey}|${key}`).digest("hex").slice(0, 32);
}

function ipHash(ip) {
  if (!ip) return null;
  return crypto.createHash("sha256").update("ip|" + ip).digest("hex").slice(0, 32);
}

function crossedThreshold(prev, next, threshold) {
  return Number(prev) < threshold && Number(next) >= threshold;
}

// ── Price drop ──────────────────────────────────────────────────────────
/**
 * Decide whether a listings/{id} update is a notifiable price drop.
 * @return {{fire:boolean, why?:string, oldPrice?:number, newPrice?:number,
 *   oldPriceCents?:number, newPriceCents?:number, percentDropped?:number}}
 */
function priceDropDecision(before, after) {
  if (!before || !after) return {fire: false, why: "no-data"};
  const oldPrice = Number(before.ask);
  const newPrice = Number(after.ask);
  if (!Number.isFinite(oldPrice) || !Number.isFinite(newPrice)) {
    return {fire: false, why: "no-price"};
  }
  if (oldPrice <= 0 || newPrice <= 0) return {fire: false, why: "no-price"};
  if (newPrice >= oldPrice) return {fire: false, why: "not-a-drop"};
  const frac = (oldPrice - newPrice) / oldPrice;
  if (frac < PRICE_DROP_MIN_FRAC) return {fire: false, why: "below-threshold"};
  if (after.status !== "active") return {fire: false, why: "not-active"};
  return {
    fire: true,
    oldPrice,
    newPrice,
    oldPriceCents: Math.round(oldPrice * 100),
    newPriceCents: Math.round(newPrice * 100),
    percentDropped: Math.round(frac * 100),
  };
}

/**
 * priceDropEvents doc id. Includes the new price, so down→up→down to the same
 * price is deduped (create() hits ALREADY_EXISTS); a NEW lower price fires.
 */
function priceDropEventId(listingId, uid, newPriceCents) {
  return `${listingId}_${uid}_${newPriceCents}`;
}

function _uniq(uids) {
  return [...new Set((uids || []).filter((u) => typeof u === "string" && u))];
}

/** Every watcher except the seller. */
function selectPriceDropRecipients({watcherUids, sellerId}) {
  return _uniq(watcherUids).filter((u) => u !== sellerId);
}

// ── Heating up ──────────────────────────────────────────────────────────
/**
 * Should a heating-up signal fan out at all?
 * reason "watcher": a new like; needs >= HEAT_MIN_WATCHERS watchers.
 * reason "views":   today's distinct viewers crossed HEAT_VIEWS_THRESHOLD.
 */
function heatSignalDecision({reason, listing, watcherCount, viewsToday}) {
  if (!listing) return {fire: false, why: "listing-gone"};
  if (listing.status !== "active") return {fire: false, why: "not-active"};
  const w = Number(watcherCount) || 0;
  if (reason === "watcher") {
    if (w < HEAT_MIN_WATCHERS) return {fire: false, why: "too-few-watchers"};
    return {fire: true};
  }
  if (reason === "views") {
    if ((Number(viewsToday) || 0) < HEAT_VIEWS_THRESHOLD) {
      return {fire: false, why: "below-view-threshold"};
    }
    if (w < 1) return {fire: false, why: "no-watchers"};
    return {fire: true};
  }
  return {fire: false, why: "unknown-reason"};
}

/** Every OTHER watcher: never the seller, never the person who just liked. */
function selectHeatRecipients({watcherUids, sellerId, triggerUid}) {
  return _uniq(watcherUids).filter((u) => u !== sellerId && u !== triggerUid);
}

/** Counts the email may print (null = hide that line). */
function heatDisplayCounts({watcherCount, viewsToday}) {
  const w = Number(watcherCount) || 0;
  const v = Number(viewsToday) || 0;
  return {
    watchers: w >= SHOW_WATCHERS_MIN ? w : null,
    views: v >= SHOW_VIEWS_MIN ? v : null,
  };
}

function capPairId(listingId, uid) {
  return `pair_${listingId}_${uid}`;
}
function capDayId(uid, dayKey) {
  return `day_${uid}_${dayKey}`;
}

/**
 * Caps: at most one heating-up per (listing, watcher) per 7 days and at most
 * one per watcher per Chicago day (across all listings).
 */
function capDecision({pairLastAtMs, dayClaimed, nowMs}) {
  if (dayClaimed) return {allowed: false, why: "daily-cap"};
  const last = Number(pairLastAtMs) || 0;
  if (last && nowMs - last < PAIR_COOLDOWN_MS) {
    return {allowed: false, why: "pair-cooldown"};
  }
  return {allowed: true};
}

function heatEventId({listingId, reason, dayKey, triggerUid}) {
  return reason === "watcher" ?
    `${listingId}_w_${triggerUid}_${dayKey}` :
    `${listingId}_views_${dayKey}`;
}

function listingImageUrl(listing) {
  const l = listing || {};
  return (Array.isArray(l.photos) && typeof l.photos[0] === "string" && l.photos[0]) ||
    l.imageUrl || null;
}

function isAlreadyExists(e) {
  const code = e && (e.code || e.status);
  return code === 6 || code === "already-exists" ||
    /already exists/i.test(String(e && e.message));
}

// ── Firestore helpers (injected db) ─────────────────────────────────────
/** Watcher uids for one listing, from the Phase 3 graph. */
async function listWatcherUids(db, listingId, limit) {
  const snap = await db.collection("listings").doc(listingId)
      .collection("watchers").limit(limit || MAX_WATCHERS_READ).get();
  return snap.docs.map((d) => d.id);
}

/**
 * Atomically check + claim both caps for one recipient. Returns the
 * capDecision; on allowed the two cap docs are written in the same
 * transaction, so concurrent fan-outs can't both send.
 */
async function claimHeatCaps({db, listingId, uid, dayKey, nowMs}) {
  const caps = db.collection("listingInterestCaps");
  const pairRef = caps.doc(capPairId(listingId, uid));
  const dayRef = caps.doc(capDayId(uid, dayKey));
  return db.runTransaction(async (tx) => {
    const [pairSnap, daySnap] = await Promise.all([tx.get(pairRef), tx.get(dayRef)]);
    const decision = capDecision({
      pairLastAtMs: pairSnap.exists ? Number((pairSnap.data() || {}).at) || 0 : 0,
      dayClaimed: daySnap.exists,
      nowMs,
    });
    if (!decision.allowed) return decision;
    // expireAt: a Firestore TTL policy on listingInterestCaps discards each
    // cap once it can no longer block anything (no PII kept past that).
    tx.set(pairRef, {at: nowMs, listingId, uid,
      expireAt: new Date(nowMs + PAIR_COOLDOWN_MS + 24 * 3600 * 1000)});
    tx.set(dayRef, {at: nowMs, listingId, uid, day: dayKey,
      expireAt: new Date(nowMs + 2 * 24 * 3600 * 1000)});
    return decision;
  });
}

/**
 * Record one view. Server-only docs:
 *   listings/{id}/viewDays/{YYYY-MM-DD}               {count, anonCount, day, listingId, sellerId, updatedAt}
 *   listings/{id}/viewDays/{day}/viewers/{viewerHash} {at, expireAt}            (one per distinct viewer)
 *   listings/{id}/viewDays/{day}/ipCaps/{ipHash}      {n, expireAt}             (anonymous only)
 * When the day's count crosses HEAT_VIEWS_THRESHOLD, the views heat event is
 * written in the SAME transaction (exactly once per listing per day).
 * @return {Promise<{counted:boolean, why?:string, count?:number, crossed?:boolean}>}
 */
async function recordView({db, FieldValue, listingId, uid, deviceId, ip, now}) {
  const when = now || new Date();
  const nowMs = when.getTime();
  const key = viewerKey({uid, deviceId});
  if (!key) return {counted: false, why: "no-viewer"};
  const dayKey = chicagoDayKey(when);
  const listingRef = db.collection("listings").doc(listingId);
  const dayRef = listingRef.collection("viewDays").doc(dayKey);
  const markerRef = dayRef.collection("viewers").doc(viewerHash(listingId, dayKey, key));
  const ipH = uid ? null : ipHash(ip);
  const ipRef = ipH ? dayRef.collection("ipCaps").doc(ipH) : null;
  const expireAt = new Date(nowMs + VIEW_MARKER_TTL_MS);
  return db.runTransaction(async (tx) => {
    const reads = [tx.get(listingRef), tx.get(dayRef), tx.get(markerRef)];
    if (ipRef) reads.push(tx.get(ipRef));
    const [lSnap, dSnap, mSnap, ipSnap] = await Promise.all(reads);
    if (!lSnap.exists) return {counted: false, why: "listing-gone"};
    const listing = lSnap.data() || {};
    if (uid && uid === listing.sellerId) return {counted: false, why: "own-listing"};
    const day = dSnap.exists ? (dSnap.data() || {}) : {};
    const prev = Number(day.count) || 0;
    if (mSnap.exists) return {counted: false, why: "already-counted", count: prev};
    if (ipRef) {
      const n = ipSnap && ipSnap.exists ? Number((ipSnap.data() || {}).n) || 0 : 0;
      if (n >= ANON_PER_IP_PER_LISTING_DAY) return {counted: false, why: "ip-cap", count: prev};
      tx.set(ipRef, {n: n + 1, expireAt});
    }
    const next = prev + 1;
    tx.set(markerRef, {at: nowMs, expireAt});
    tx.set(dayRef, {
      count: next,
      anonCount: (Number(day.anonCount) || 0) + (uid ? 0 : 1),
      day: dayKey,
      listingId,
      sellerId: listing.sellerId || null,
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    const crossed = crossedThreshold(prev, next, HEAT_VIEWS_THRESHOLD);
    if (crossed) {
      tx.set(db.collection("listingInterestEvents")
          .doc(heatEventId({listingId, reason: "views", dayKey})), {
        listingId, reason: "views", day: dayKey, viewsToday: next,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    return {counted: true, count: next, crossed};
  });
}

/** Today's distinct-viewer count for a listing (0 if none). */
async function viewsToday(db, listingId, dayKey) {
  const snap = await db.collection("listings").doc(listingId)
      .collection("viewDays").doc(dayKey).get();
  return snap.exists ? Number((snap.data() || {}).count) || 0 : 0;
}

// ── Heating-up email audience ───────────────────────────────────────────
function _toMs(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v === "number") return v;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : 0;
}

/**
 * Last activity for an account, from Firebase Auth metadata. The app never
 * writes a users/{uid}.lastActiveAt (or any lastSeen) field, so Auth is the
 * only real signal. lastRefreshTime moves every time the client SDK refreshes
 * the ID token (each app open / about hourly while open, web and iOS alike);
 * lastSignInTime only moves on an explicit sign-in, which a persisted session
 * may not repeat for months. Take the later of the two.
 * @param {{metadata?:{lastRefreshTime?:string|null, lastSignInTime?:string}}} authUser
 * @return {number} epoch ms, 0 when unknown
 */
function lastActiveMs(authUser) {
  const m = (authUser && authUser.metadata) || {};
  return Math.max(_toMs(m.lastRefreshTime), _toMs(m.lastSignInTime));
}

/**
 * Who may receive the heating-up EMAIL: marketing opt-in
 * (users/{uid}.marketingConsent.granted === true, same field lib/email.js
 * gates on), not opted out of listingActivity, and active within
 * ACTIVITY_AUDIENCE_DAYS. sendEmail's preflight still re-checks consent,
 * suppression and pause at send time; this is the audience rule on top.
 * @return {{allowed:boolean, why?:string, lastActiveMs?:number}}
 */
function activityAudienceDecision({authUser, userDoc, nowMs}) {
  const d = userDoc || {};
  if (!d.marketingConsent || d.marketingConsent.granted !== true) {
    return {allowed: false, why: "no-marketing-consent"};
  }
  if (d.emailPrefs && d.emailPrefs.listingActivity === false) {
    return {allowed: false, why: "opted-out"};
  }
  if (!authUser) return {allowed: false, why: "no-auth-user"};
  const last = lastActiveMs(authUser);
  if (!last) return {allowed: false, why: "no-activity-signal"};
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (now - last > ACTIVITY_AUDIENCE_DAYS * DAY_MS) {
    return {allowed: false, why: "inactive", lastActiveMs: last};
  }
  return {allowed: true, lastActiveMs: last};
}

/** First 6 chars of a uid, for logs and the dry-run report. */
function redactUid(uid) {
  return uid ? String(uid).slice(0, 6) + "…" : "?";
}

module.exports = {
  ENABLE_ENV, isEnabled,
  TZ, PRICE_DROP_MIN_FRAC, HEAT_VIEWS_THRESHOLD, HEAT_MIN_WATCHERS,
  SHOW_WATCHERS_MIN, SHOW_VIEWS_MIN, PAIR_COOLDOWN_MS,
  ANON_PER_IP_PER_LISTING_DAY, VIEW_RATE_PER_MIN, MAX_WATCHERS_READ,
  ACTIVITY_AUDIENCE_DAYS, lastActiveMs, activityAudienceDecision,
  chicagoDayKey, isValidDeviceId, isValidListingId, viewerKey, viewerHash,
  ipHash, crossedThreshold,
  priceDropDecision, priceDropEventId, selectPriceDropRecipients,
  heatSignalDecision, selectHeatRecipients, heatDisplayCounts,
  capPairId, capDayId, capDecision, heatEventId, listingImageUrl,
  isAlreadyExists, redactUid,
  listWatcherUids, claimHeatCaps, recordView, viewsToday,
};

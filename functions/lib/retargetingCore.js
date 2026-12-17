// functions/lib/retargetingCore.js — audience rules for the three
// "retargeting" marketing flows. Pure: no Firestore, no Auth, no clock reads
// (callers pass `nowMs`), so node:test covers every rule with plain objects.
// The loader (lib/retargetingData.js) gathers the inputs; the scheduler
// (functions/retargetingEmails.js) and the read-only dry-run
// (scripts/retargeting-dryrun.mjs) both call planRetargeting() on them.
//
//   A  "list your gear"      signed up, nothing ever listed.
//        A2 = day 2 after signup, A7 = day 7. Stops once they list.
//   B  "finish your listing" started a listing (listingStarts/{uid} or an
//        aiDraftLogs Caddie call) and published nothing since. 24h later.
//   C  "still looking?"      viewed (listingViews marker) or liked
//        (users.watchlist) a listing and didn't buy it. 24h later, with that
//        listing plus 2-3 similar live listings. If it sold: the C-sold
//        variant, but only with >= 2 similar listings; otherwise no email.
//
// Rules shared by every step:
//   • marketing consent / suppression / pause / emailPrefs.retargeting —
//     lib/email.js evaluatePreflight (the SAME function sendEmail runs);
//   • test / QA / internal accounts excluded (exclusionReason);
//   • global cap: no marketing email of ANY category in the last 3 days
//     (lastMarketingMs, from emailSends + marketingEmailCaps/{uid});
//   • each step at most once per user ever (sent markers retargetingSends/
//     {uid}_{step});
//   • at most one retargeting email per user per run (priority B > C > A7 > A2).

"use strict";

const ENABLE_ENV = "RETARGETING_EMAILS_ENABLED";
function isEnabled(env) {
  return (env || process.env)[ENABLE_ENV] === "true";
}

const CATEGORY = "retargeting";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Global marketing cap: at most one marketing email per user per 3 days.
const MARKETING_CAP_MS = 3 * DAY_MS;

// Eligibility windows [minAge, maxAge). The scheduler runs once a day, so the
// lower bound is the promised delay and the extra width is catch-up room: a
// user blocked by the 3-day cap on their exact day still gets the step on a
// later run inside the window (the sent marker keeps it to once).
const WINDOWS = Object.freeze({
  A2: {min: 2 * DAY_MS, max: 5 * DAY_MS},
  A7: {min: 7 * DAY_MS, max: 10 * DAY_MS},
  B: {min: 24 * HOUR_MS, max: 72 * HOUR_MS},
  C: {min: 24 * HOUR_MS, max: 72 * HOUR_MS},
});

const STEPS = Object.freeze({
  A2: "listGearDay2",
  A7: "listGearDay7",
  B: "finishListing",
  C: "stillLooking",
});
// One email per user per run; the most specific signal wins.
const PRIORITY = [STEPS.B, STEPS.C, STEPS.A7, STEPS.A2];

const TEMPLATES = Object.freeze({
  [STEPS.A2]: "RetargetListDay2",
  [STEPS.A7]: "RetargetListDay7",
  [STEPS.B]: "RetargetFinishListing",
  [STEPS.C]: "RetargetStillLooking",
});

// Founder-signed sends.
const FROM = "Jake at TeeBox <jakenair@mail.teeboxmarket.com>";
const REPLY_TO = "jakenair@teeboxmarket.com";

const SITE = "https://teeboxmarket.com";
// ?view=sell: the r406 web router waits for sign-in (or guest mode) and then
// calls handleSellClick, so it works for signed-out recipients too (they get
// the welcome wall, then land in the sell form after signing in).
const SELL_URL = `${SITE}/?view=sell`;
function listingUrl(id) {
  return `${SITE}/listing/${encodeURIComponent(String(id || ""))}`;
}

// A7 prints "[X] new listings went up this week" only when X is at least this;
// below it the template uses a count-free sentence.
const MIN_NEW_LISTINGS_TO_PRINT = 5;
// Similar listings: price band around the hero, and how many to show.
const SIMILAR_MIN = 2;
// C prints "N golfers are watching" only at N >= this (N excludes the
// recipient's own like). Folds in the old "interest heating up" email.
const MIN_WATCHERS_TO_PRINT = 3;
// From this America/Chicago date the $1.35 per-sale minimum fee applies, so
// A day-2 says "91.5% on most sales" instead of "91.5% of the sale".
const MIN_FEE_FROM = "2026-12-09";

/** YYYY-MM-DD in America/Chicago for a ms timestamp. */
function chicagoDay(ms) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Is the per-sale minimum fee in force on this send date (Chicago)? */
function minFeeActive(nowMs) {
  return chicagoDay(nowMs) >= MIN_FEE_FROM;
}

/** Watchers to print on C (null below the floor). Excludes the recipient. */
function watchersToShow(listing, recipientWatches) {
  const n = Math.max(0, Number(listing && listing.watchlistCount) || 0) -
    (recipientWatches ? 1 : 0);
  return n >= MIN_WATCHERS_TO_PRINT ? n : null;
}
const SIMILAR_MAX = 3;
const PRICE_BAND = {lo: 0.5, hi: 2.0};

// ── Test / QA / internal exclusion ───────────────────────────────────────
const TEST_EMAIL_RE = /@(teeboxqa\.dev|teeboxtest\.invalid|teeboxmarket\.invalid)$/i;
const INTERNAL_EMAILS = new Set([
  "jakenair@teeboxmarket.com",
  "appreview@teeboxmarket.com",
  "devicetest@teeboxmarket.com",
]);
const CAPI_GATE_RE = /^capi-gate-[^@]*@teeboxmarket\.com$/i;

/** @return {string|null} why this account must never get these emails. */
function exclusionReason({email, doc, authDisabled}) {
  const e = String(email || "").trim().toLowerCase();
  const d = doc || {};
  if (!e) return "no-email";
  if (TEST_EMAIL_RE.test(e)) return "test-email-domain";
  if (INTERNAL_EMAILS.has(e) || CAPI_GATE_RE.test(e)) return "internal";
  if (d.isTestAccount === true || d.isSmokeTestUser === true) return "test-flag";
  if (authDisabled === true || d.disabled === true || d.deleted === true ||
      d.banned === true || d.deletedAt || d.bannedAt) return "inactive-account";
  return null;
}

// ── Small helpers ────────────────────────────────────────────────────────
/** Firestore Timestamp | Date | ms number | ISO string → ms (0 if none). */
function toMs(v) {
  if (!v) return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string") {
    const n = Date.parse(v);
    return Number.isFinite(n) ? n : 0;
  }
  if (typeof v._seconds === "number") return v._seconds * 1000;
  return 0;
}

function inWindow(ageMs, w) {
  return ageMs >= w.min && ageMs < w.max;
}

function markerId(uid, step) {
  return `${uid}_${step}`;
}

/** Cap check: is the last marketing send (any category) inside 3 days? */
function capBlocked(lastMarketingMs, nowMs) {
  const last = Number(lastMarketingMs) || 0;
  return last > 0 && nowMs - last < MARKETING_CAP_MS;
}

/** First name for "Hey [first name]," — null when nothing name-like. */
function firstName(displayName) {
  const raw = String(displayName || "").trim();
  if (!raw || raw.includes("@")) return null;
  const first = raw.split(/\s+/)[0];
  if (!/^[\p{L}][\p{L}'’-]{0,19}$/u.test(first)) return null;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

/** Title safe for a subject/body; null when unusable. */
function cleanTitle(t, max = 60) {
  const s = String(t || "").replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ").trim();
  if (s.length < 2) return null;
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}

function listingCategory(l) {
  return String((l && (l.specCategory || l.cat || l.category)) || "")
      .trim().toLowerCase() || null;
}

function listingPrice(l) {
  const n = Number(l && (l.ask != null ? l.ask : l.price));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function fmtPrice(usd) {
  const n = Number(usd) || 0;
  if (!n) return null;
  return Number.isInteger(n) ? `$${n.toLocaleString("en-US")}` :
    `$${n.toFixed(2)}`;
}

function listingImage(l) {
  const p = l && Array.isArray(l.photos) ? l.photos[0] : null;
  if (typeof p === "string" && /^https:\/\//.test(p)) return p;
  if (p && typeof p.url === "string" && /^https:\/\//.test(p.url)) return p.url;
  return null;
}

function isLiveListing(l) {
  return !!l && l.status === "active" && l.isTest !== true &&
    listingPrice(l) > 0 && !!listingImage(l);
}

/** Email-safe listing card data. */
function listingCard(l) {
  return {
    id: l.id,
    title: cleanTitle(l.title, 80) || "Golf gear",
    price: fmtPrice(listingPrice(l)),
    condition: l.condition ? String(l.condition) : null,
    imageUrl: listingImage(l),
    url: listingUrl(l.id),
  };
}

// ── New-listings count for A7 ────────────────────────────────────────────
/**
 * Non-test listings created in the last 7 days (removed/flagged excluded,
 * since those never stayed up for buyers).
 */
function countNewListings({listings, nowMs, testSellerUids}) {
  const cutoff = nowMs - 7 * DAY_MS;
  const tests = testSellerUids || new Set();
  return (listings || []).filter((l) => {
    const c = toMs(l.createdAt);
    if (!c || c < cutoff || c > nowMs) return false;
    if (l.isTest === true || tests.has(l.sellerId)) return false;
    return !["removed", "flagged"].includes(String(l.status || ""));
  }).length;
}

// ── Similar listings for C ───────────────────────────────────────────────
/**
 * Up to SIMILAR_MAX live listings in the hero's category: never the hero,
 * never the viewer's own; prefer other sellers and the price band, then
 * closest price. Same-seller items fill in only if other sellers can't reach
 * SIMILAR_MIN.
 */
function pickSimilar({hero, pool, viewerUid, testSellerUids}) {
  const cat = listingCategory(hero);
  if (!cat) return [];
  const tests = testSellerUids || new Set();
  const heroPrice = listingPrice(hero);
  const cands = (pool || []).filter((l) =>
    l && l.id !== hero.id && isLiveListing(l) &&
    listingCategory(l) === cat &&
    l.sellerId !== viewerUid && !tests.has(l.sellerId));
  const inBand = (l) => !heroPrice || (listingPrice(l) >= heroPrice * PRICE_BAND.lo &&
    listingPrice(l) <= heroPrice * PRICE_BAND.hi);
  const dist = (l) => heroPrice ? Math.abs(Math.log(listingPrice(l) / heroPrice)) : 0;
  const rank = (a, b) => (Number(inBand(b)) - Number(inBand(a))) ||
    (dist(a) - dist(b)) || (toMs(b.createdAt) - toMs(a.createdAt)) ||
    String(a.id).localeCompare(String(b.id));
  const others = cands.filter((l) => l.sellerId !== hero.sellerId).sort(rank);
  let picked = others.slice(0, SIMILAR_MAX);
  if (picked.length < SIMILAR_MIN) {
    const same = cands.filter((l) => l.sellerId === hero.sellerId).sort(rank);
    picked = picked.concat(same).slice(0, SIMILAR_MAX);
  }
  return picked;
}

// ── Per-flow decisions ───────────────────────────────────────────────────
/** A: signed up, no listing ever. Returns the step or {skip}. */
function decideA({signupMs, listedEver, nowMs}) {
  if (!signupMs) return {skip: "no-signup-time"};
  if (listedEver) return {skip: "has-listed"};
  const age = nowMs - signupMs;
  if (inWindow(age, WINDOWS.A2)) return {step: STEPS.A2};
  if (inWindow(age, WINDOWS.A7)) return {step: STEPS.A7};
  return {skip: "outside-window"};
}

/**
 * B: started a listing 24-72h ago and published nothing since.
 * @param {{startedMs:number,title?:string}|null} start latest start signal
 * @param {number[]} listingCreatedMs createdAt of every listing by this user
 */
function decideB({start, listingCreatedMs, nowMs}) {
  if (!start || !start.startedMs) return {skip: "no-start"};
  if (!inWindow(nowMs - start.startedMs, WINDOWS.B)) return {skip: "outside-window"};
  // Published anything at/after the start (60s slack for clock skew between
  // the start call and the listing write) → finished, no nudge.
  const publishedSince = (listingCreatedMs || [])
      .some((c) => c && c >= start.startedMs - 60 * 1000);
  if (publishedSince) return {skip: "published"};
  return {step: STEPS.B, title: cleanTitle(start.title, 60)};
}

/**
 * C: most recent view/like 24-72h ago on a listing the user didn't buy and
 * doesn't own. Active → normal email; sold → C-sold only with >= 2 similar.
 * @param {Array<{listingId:string, atMs:number, kind:"view"|"like"}>} interactions
 * @param {Map<string,object>} listingsById hero lookups (with id)
 * @param {Set<string>} boughtListingIds listings this user has an order for
 * @param {object[]} pool active listings for similar picks
 */
function decideC({uid, interactions, listingsById, boughtListingIds, pool,
  nowMs, testSellerUids}) {
  const seen = new Set();
  const ordered = (interactions || [])
      .filter((i) => i && i.listingId && inWindow(nowMs - i.atMs, WINDOWS.C))
      .sort((a, b) => b.atMs - a.atMs)
      .filter((i) => (seen.has(i.listingId) ? false : seen.add(i.listingId)));
  if (!ordered.length) return {skip: "no-interaction"};
  const bought = boughtListingIds || new Set();
  let soldFallback = null;
  let lastSkip = "listing-not-eligible";
  for (const i of ordered) {
    const l = listingsById && listingsById.get(i.listingId);
    if (!l) { lastSkip = "listing-gone"; continue; }
    if (l.sellerId === uid) { lastSkip = "own-listing"; continue; }
    if (bought.has(l.id)) { lastSkip = "bought"; continue; }
    if (l.isTest === true || (testSellerUids && testSellerUids.has(l.sellerId))) {
      lastSkip = "test-listing"; continue;
    }
    if (l.status === "sold") {
      if (!soldFallback) soldFallback = {l, i};
      lastSkip = "sold";
      continue;
    }
    if (!isLiveListing(l)) { lastSkip = "not-active"; continue; }
    const similar = pickSimilar({hero: l, pool, viewerUid: uid, testSellerUids});
    return {step: STEPS.C, variant: "active", hero: l, similar, kind: i.kind};
  }
  if (soldFallback) {
    const similar = pickSimilar({hero: soldFallback.l, pool, viewerUid: uid, testSellerUids});
    if (similar.length >= SIMILAR_MIN) {
      return {step: STEPS.C, variant: "sold", hero: soldFallback.l, similar,
        kind: soldFallback.i.kind};
    }
    return {skip: "sold-too-few-similar"};
  }
  return {skip: lastSkip};
}

// ── Plan ─────────────────────────────────────────────────────────────────
/**
 * Decide who gets what today. Every input is plain data.
 *
 * @param {object} p
 * @param {number} p.nowMs
 * @param {Array<{uid,email,displayName,signupMs,authDisabled,doc}>} p.users
 *   consenting users with their users/{uid} doc and Auth fields
 * @param {(args:{category,user,suppressed})=>{allowed,reason?}} p.preflight
 *   lib/email.js evaluatePreflight
 * @param {Set<string>} p.suppressedUids emailSuppressions/{uid} ids
 * @param {Set<string>} p.sentMarkers "uid_step" ids already sent/claimed
 * @param {Map<string,number>} p.lastMarketingMs uid → last marketing send ms
 * @param {Map<string,number[]>} p.listingCreatedBySeller uid → createdAt ms[]
 * @param {Map<string,{startedMs,title}>} p.starts uid → latest start
 * @param {Map<string,Array>} p.interactions uid → [{listingId, atMs, kind}]
 * @param {Map<string,object>} p.listingsById
 * @param {Map<string,Set<string>>} p.boughtBy uid → listingIds ordered
 * @param {object[]} p.activePool active listings
 * @param {Set<string>} p.testSellerUids
 * @param {number} p.newListingsCount for A7
 * @return {{sends:object[], stats:object}}
 */
function planRetargeting(p) {
  const nowMs = p.nowMs;
  const stats = {
    scanned: 0,
    excluded: {},
    consent: {},
    candidates: {[STEPS.A2]: 0, [STEPS.A7]: 0, [STEPS.B]: 0, [STEPS.C]: 0},
    alreadySent: 0,
    capBlocked: 0,
    sends: {[STEPS.A2]: 0, [STEPS.A7]: 0, [STEPS.B]: 0, [STEPS.C]: 0},
    cSold: 0,
  };
  const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
  const sends = [];
  const markers = p.sentMarkers || new Set();
  for (const u of p.users || []) {
    stats.scanned += 1;
    const ex = exclusionReason({email: u.email, doc: u.doc, authDisabled: u.authDisabled});
    if (ex) { bump(stats.excluded, ex); continue; }
    const gate = p.preflight({
      category: CATEGORY,
      user: u.doc || {},
      suppressed: !!(p.suppressedUids && p.suppressedUids.has(u.uid)),
    });
    if (!gate.allowed) { bump(stats.consent, gate.reason || "blocked"); continue; }

    const created = (p.listingCreatedBySeller && p.listingCreatedBySeller.get(u.uid)) || [];
    const options = {};
    const b = decideB({start: p.starts && p.starts.get(u.uid), listingCreatedMs: created, nowMs});
    if (b.step) options[b.step] = b;
    const c = decideC({
      uid: u.uid,
      interactions: p.interactions && p.interactions.get(u.uid),
      listingsById: p.listingsById,
      boughtListingIds: p.boughtBy && p.boughtBy.get(u.uid),
      pool: p.activePool,
      nowMs,
      testSellerUids: p.testSellerUids,
    });
    if (c.step) options[c.step] = c;
    const a = decideA({signupMs: u.signupMs, listedEver: created.length > 0, nowMs});
    if (a.step) options[a.step] = a;

    const eligible = PRIORITY.filter((s) => options[s]);
    eligible.forEach((s) => { stats.candidates[s] += 1; });
    const fresh = eligible.filter((s) => !markers.has(markerId(u.uid, s)));
    if (eligible.length && !fresh.length) { stats.alreadySent += 1; continue; }
    if (!fresh.length) continue;
    if (capBlocked(p.lastMarketingMs && p.lastMarketingMs.get(u.uid), nowMs)) {
      stats.capBlocked += 1;
      continue;
    }
    const step = fresh[0];
    const d = options[step];
    stats.sends[step] += 1;
    if (step === STEPS.C && d.variant === "sold") stats.cSold += 1;
    sends.push({
      uid: u.uid,
      email: u.email,
      step,
      template: TEMPLATES[step],
      ctx: buildCtx({step, decision: d, user: u, newListingsCount: p.newListingsCount, nowMs}),
    });
  }
  return {sends, stats};
}

/** Template props for one send. Only public listing data + a first name. */
function buildCtx({step, decision, user, newListingsCount, nowMs}) {
  const base = {user: {uid: user.uid, firstName: firstName(user.displayName)}};
  if (step === STEPS.A2) {
    return {...base, sellUrl: SELL_URL, minFeeActive: minFeeActive(nowMs)};
  }
  if (step === STEPS.A7) {
    const n = Number(newListingsCount) || 0;
    return {...base, sellUrl: SELL_URL,
      newListingsCount: n >= MIN_NEW_LISTINGS_TO_PRINT ? n : null};
  }
  if (step === STEPS.B) return {...base, sellUrl: SELL_URL, title: decision.title || null};
  const wl = (user.doc && user.doc.watchlist) || {};
  const recipientWatches = Object.prototype.hasOwnProperty.call(wl, decision.hero.id);
  return {
    ...base,
    variant: decision.variant,
    watchers: decision.variant === "active" ?
      watchersToShow(decision.hero, recipientWatches) : null,
    listing: listingCard(decision.hero),
    similar: decision.similar.map(listingCard),
  };
}

module.exports = {
  ENABLE_ENV, isEnabled, CATEGORY, STEPS, PRIORITY, TEMPLATES, WINDOWS,
  MARKETING_CAP_MS, FROM, REPLY_TO, SELL_URL, MIN_NEW_LISTINGS_TO_PRINT,
  SIMILAR_MIN, SIMILAR_MAX, DAY_MS, HOUR_MS, MIN_WATCHERS_TO_PRINT, MIN_FEE_FROM,
  chicagoDay, minFeeActive, watchersToShow,
  exclusionReason, toMs, inWindow, markerId, capBlocked, firstName, cleanTitle,
  listingCategory, listingPrice, fmtPrice, listingImage, isLiveListing,
  listingCard, listingUrl, countNewListings, pickSimilar,
  decideA, decideB, decideC, planRetargeting, buildCtx,
};

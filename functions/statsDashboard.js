/**
 * functions/statsDashboard.js — data for the Admin section (/admin/stats).
 *
 * WHO: accounts carrying the custom claim teamStats:true with a verified
 * email. The claim is the one admin list; only the Admin SDK can set it
 * (scripts/set-stats-claim.cjs, which holds the two addresses). Everyone else,
 * signed in or not, gets "not-found", so the function doesn't advertise itself.
 *
 * WHAT: totals, plus the last events and orders as item, price and time. Never
 * a name, email, address or account id.
 *
 * COST: every read is a date range, a count() or a capped list. `reads` in the
 * log is what one call cost.
 */
"use strict";
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const D = require("./lib/dailyDigestCore");
const vault = require("./lib/listingVault");
const SE = require("./lib/statsEvents");
const {isTestListingDoc, isTestUserDoc} = require("./lib/testAccounts");

const DAYS = {"today": 1, "7d": 7, "30d": 30};
const CACHE_MS = {"today": 20e3, "7d": 2 * 60e3, "30d": 10 * 60e3};
const FEED = 20;
const TEST_ID = /^(mg_|qa_|pwbuyer_)/;
const n = (v) => Number(v) || 0;
const ms = (t) => t && t.toMillis ? t.toMillis() : 0;

/** @param {object} auth request.auth @return {boolean} */
function allowed(auth) {
  const t = auth && auth.token;
  return !!(t && t.teamStats === true && t.email_verified === true);
}

const itemCents = (o) => n(o.itemCents != null ? o.itemCents : (o.amountCents != null ? o.amountCents : o.amount));
const isRefunded = (o) => o.status === "refunded" || !!o.refundedAt;
/** A live-mode order that isn't a QA fixture; pure. */
const isRealOrder = (o) => o.livemode !== false && ![o.buyerId, o.sellerId, o.listingId].some((x) => TEST_ID.test(String(x || "")));

/**
 * Raw rows → the numbers on the page; pure. Every figure counts everyone and
 * says how many were ours (`internal`), except views, where our signed-in team
 * is already left out.
 */
function summarize({orders, listings, users, events, views, team, flags = []}) {
  const real = orders.filter(isRealOrder);
  const kept = real.filter((o) => !isRefunded(o));
  const ours = (o) => D.teamOrder(o, team);
  const tally = (rows, f) => ({count: rows.length, internal: rows.filter(f).length});
  // Buy Now is our add to cart. The app reports only the checkout that the same
  // tap opens, so an app checkout counts as its add to cart too (2026-12-17).
  const ev = (type) => {
    const all = events.filter((e) => e.type === type || (type === "add_to_cart" && e.type === "checkout_started" && e.platform === "ios"));
    const rows = all.filter((e) => e.outsideUS !== true); // we only ship in the US
    return {...tally(rows, (e) => e.internal === true), outsideUS: all.length - rows.length, unknown: rows.filter((e) => e.internal === null).length};
  };
  const people = users.filter((u) => !isTestUserDoc(u) && !TEST_ID.test(u.id) && (!team.known || team.known.has(u.id)));
  const purchases = {...tally(kept, ours), gmvCents: kept.reduce((a, o) => a + itemCents(o), 0), refunded: real.length - kept.length};
  const checkouts = ev("checkout_started");
  return {
    purchases,
    revenueCents: kept.reduce((a, o) => a + n(o.platformFeeCents), 0),
    addToCarts: ev("add_to_cart"), checkouts, paymentDetails: ev("payment_details"),
    views: {count: views},
    // One-club shipping quotes over $18 (shippoIntegration writes one per listing, area and day).
    highQuotes: {count: flags.length, listings: new Set(flags.map((f) => f.listingId)).size},
    newListings: tally(listings.filter((l) => !isTestListingDoc(l, l.id)), (l) => team.uids.has(String(l.sellerId || ""))),
    signups: tally(people, (u) => team.uids.has(u.id)),
    conversion: checkouts.count ? purchases.count / checkouts.count : null,
  };
}

/** Listings + cart taps + purchases, newest first; pure. */
function mergeFeed({listings, orders, events, info, team}) {
  const item = (id) => info.get(String(id)) || {title: "Listing no longer available", askCents: null};
  return [
    ...listings.filter((l) => !isTestListingDoc(l, l.id)).map((l) => ({type: "listed", title: String(l.title || "Untitled").slice(0, 90),
      cents: Math.round(n(l.ask) * 100) || null, at: ms(l.createdAt), internal: team.uids.has(String(l.sellerId || ""))})),
    ...events.filter((e) => e.type === "add_to_cart").map((e) => ({type: "add_to_cart", title: item(e.listingId).title,
      cents: e.valueCents || item(e.listingId).askCents, at: ms(e.at), internal: e.internal, platform: e.platform, ...(e.outsideUS === true ? {outsideUS: true} : {})})),
    ...orders.filter(isRealOrder).map((o) => ({type: "purchased", title: item(o.listingId).title, cents: itemCents(o), at: ms(o.createdAt),
      internal: D.teamOrder(o, team), refunded: isRefunded(o)})),
  ].filter((x) => x.at).sort((a, b) => b.at - a.at).slice(0, FEED);
}

// Kept in memory per server instance, so two people watching share one read.
const memo = new Map();
async function cached(key, ttl, now, fn) {
  const hit = memo.get(key);
  if (hit && now - hit.at < ttl) return hit.v;
  const v = await fn();
  memo.set(key, {at: now, v});
  return v;
}

async function loadTeam(db, auth, use) {
  const [cfg, users] = await Promise.all([
    db.doc("config/meta").get().then((s) => { use(1); return s.exists ? s.data() : {}; }),
    (async () => {
      const all = []; let token;
      do {
        const p = await auth.listUsers(1000, token);
        for (const u of p.users) all.push({uid: u.uid, email: u.email, customClaims: u.customClaims});
        token = p.pageToken;
      } while (token && all.length < 50000);
      return all;
    })(),
  ]);
  const team = D.teamFrom(users, cfg);
  for (const u of users) if ((u.customClaims || {}).teamStats === true) team.uids.add(String(u.uid));
  return team;
}

async function loadRange(db, range, now, team, use) {
  const today = D.ctDate(now);
  const days = Array.from({length: DAYS[range]}, (_, i) => D.addDays(today, -i));
  const start = new Date(D.ctMidnight(days[days.length - 1]));
  const rows = async (c, f, ...sel) => {
    const s = await db.collection(c).where(f, ">=", start).select(f, ...sel).limit(5000).get();
    use(s.size || 1);
    return s.docs.map((d) => ({id: d.id, ...d.data()}));
  };
  const count = async (q) => { const c = (await q.count().get()).data().count; use(Math.max(1, Math.ceil(c / 1000))); return c; };
  // Views on one day, our signed-in team left out (same rule as the digest).
  const dayViews = async (day) => {
    const w = D.dayWindow(day);
    const q = db.collection("listingViews").where("lastViewedAt", ">=", w.start).where("lastViewedAt", "<", w.end);
    const uids = [...team.uids];
    const ours = await Promise.all(Array.from({length: Math.ceil(uids.length / 30)}, (_, i) =>
      count(q.where("uid", "in", uids.slice(i * 30, i * 30 + 30)))));
    return Math.max(0, await count(q) - ours.reduce((a, b) => a + b, 0));
  };
  const listingCols = ["sellerId", "isTest", "isTestListing", "title", "status", "unavailable"];
  const [orders, pub, priv, users, events, flags, snaps] = await Promise.all([
    rows("orders", "createdAt", "status", "refundedAt", "livemode", "buyerId", "sellerId", "listingId", "receiptEmail", "buyerEmail",
        "itemCents", "amountCents", "amount", "platformFeeCents"),
    rows("listings", "createdAt", ...listingCols), rows(vault.VAULT, "createdAt", ...listingCols),
    rows("users", "createdAt", "isTestAccount"),
    rows(SE.COLLECTION, "at", "type", "internal", "outsideUS", "platform"),
    rows("shippingFlags", "at", "listingId"),
    days.length > 1 ? db.getAll(...days.slice(1).map((d) => db.doc(`metrics_daily/${d}`))) : [],
  ]);
  use(snaps.length);
  const saved = new Map(snaps.filter((s) => s.exists).map((s) => [s.id, n(s.data().demand && s.data().demand.listingViews)]));
  const perDay = await Promise.all(days.map((d) => saved.has(d) ? saved.get(d) : dayViews(d)));
  return summarize({orders, listings: vault.mergeRows(pub, priv), users, events, flags, team, views: perDay.reduce((a, b) => a + b, 0)});
}

async function loadFeed(db, now, team, use) {
  const last = async (c, f, lim) => {
    const s = await db.collection(c).orderBy(f, "desc").limit(lim).get();
    use(s.size || 1);
    return s.docs.map((d) => ({id: d.id, ...d.data()}));
  };
  const [pub, priv, orders, events] = await Promise.all([last("listings", "createdAt", FEED), last(vault.VAULT, "createdAt", 5),
    last("orders", "createdAt", FEED), last(SE.COLLECTION, "at", 2 * FEED)]);
  const listings = vault.mergeRows(pub, priv);
  const ids = [...new Set([...events.filter((e) => e.type === "add_to_cart"), ...orders].map((x) => String(x.listingId || "")).filter(Boolean))];
  const info = await cached("titles", 10 * 60e3, now, async () => new Map());
  const need = ids.filter((id) => !info.has(id));
  if (need.length) {
    const got = await vault.getMany(db, need);
    use(need.length);
    got.forEach((s, i) => {
      const l = s.exists ? s.data() : null;
      if (l && !vault.isPlaceholder(l)) info.set(need[i], {title: String(l.title || "Untitled").slice(0, 90), askCents: Math.round(n(l.ask) * 100) || null});
    });
  }
  const recentOrders = orders.filter(isRealOrder).slice(0, 10).map((o) => ({title: (info.get(String(o.listingId)) || {title: "Listing no longer available"}).title,
    cents: itemCents(o), at: ms(o.createdAt), internal: D.teamOrder(o, team), refunded: isRefunded(o)}));
  return {feed: mergeFeed({listings, orders, events, info, team}), recentOrders};
}

/** The whole answer for one request. `deps` keeps it testable. */
async function run(data, {db, auth, now = Date.now()}) {
  let reads = 0;
  const use = (k) => { reads += k; };
  if (data && data.view === "daily") {
    const days = await cached("daily", 10 * 60e3, now, async () => {
      const s = await db.collection("metrics_daily").orderBy("date", "desc").limit(35).get();
      use(s.size || 1);
      return s.docs.map((d) => { const m = d.data(); return {date: m.date, money: m.money, supply: m.supply, demand: m.demand, health: m.health, top: m.top || []}; });
    });
    return {reads, body: {days}};
  }
  const range = Object.prototype.hasOwnProperty.call(DAYS, String(data && data.range)) ? data.range : "today";
  const team = await cached("team", 10 * 60e3, now, () => loadTeam(db, auth, use));
  const [totals, live] = await Promise.all([
    cached("range:" + range + D.ctDate(now), CACHE_MS[range], now, () => loadRange(db, range, now, team, use)),
    cached("feed", 20e3, now, () => loadFeed(db, now, team, use)),
  ]);
  return {reads, body: {range, at: now, totals, ...live}};
}

exports.statsDashboard = onCall({region: "us-central1", memory: "256MiB", timeoutSeconds: 30, maxInstances: 2}, async (req) => {
  if (!allowed(req.auth)) throw new HttpsError("not-found", "Not found");
  const r = await run(req.data || {}, {db: admin.firestore(), auth: admin.auth()});
  logger.info("statsDashboard", {view: (req.data || {}).view || "stats", range: r.body.range || null, reads: r.reads});
  return r.body;
});
exports._internal = {allowed, summarize, mergeFeed, run, memo};

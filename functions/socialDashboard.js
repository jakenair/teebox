/**
 * functions/socialDashboard.js — the read behind Admin → Social (2026-12-19).
 *
 * Admin claim or the Admin-section teamStats claim (lib/adminGate
 * adminOrTeamGate, the same check as socialSyncNow, 2026-12-21). Reads what
 * socialSync saved (socialSnapshots, socialPosts, socialAds, socialSync/state)
 * plus TeeBox's own daily numbers (metrics_daily) and the orders that arrived
 * from a Meta ad click. Never calls Meta. Client reads of these collections
 * are refused by firestore.rules except for admins; nobody writes them but the
 * server.
 */
"use strict";
const {onCall} = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const {adminOrTeamGate} = require("./lib/adminGate");
const D = require("./lib/social/dates");

const MAX_DAYS = 90;
const cents = (v) => (v == null || !Number.isFinite(Number(v)) ? 0 : Math.round(Number(v) * 100));
const n0 = (v) => (v == null || !Number.isFinite(Number(v)) ? 0 : Number(v));
const nOrNull = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const ms = (t) => (t == null ? null : typeof t.toMillis === "function" ? t.toMillis() : t instanceof Date ? t.getTime() : Number(t) || null);
const META_SOURCE = /^(facebook|fb|instagram|ig|meta|an|messenger)$/i;

/** Ad-click order: a Meta click id, or a utm_source naming Facebook/Instagram. */
function fromMetaAd(o) {
  if (o && o.fbc) return true;
  const s = o && o.adAttribution && o.adAttribution.utm_source;
  return !!(s && META_SOURCE.test(String(s).trim()));
}

/**
 * Daily follower totals. Days the sync ran carry `followers`; Instagram's other
 * days carry follower_count (new followers that day), so walk back from the
 * newest known total. Facebook's page_follows is already a total.
 */
function followerSeries(platform, byDate, dates) {
  const out = {};
  if (platform === "facebook") {
    for (const d of dates) { const s = byDate[d] || {}; out[d] = nOrNull(s.followers) ?? nOrNull(s.metrics && s.metrics.page_follows); }
    return out;
  }
  let next = null; let nextNew = null;
  for (let i = dates.length - 1; i >= 0; i--) {
    const d = dates[i]; const s = byDate[d] || {};
    const known = nOrNull(s.followers);
    const v = known != null ? known : next != null ? next - n0(nextNew) : null;
    out[d] = v;
    next = v; nextNew = s.metrics ? s.metrics.follower_count : null;
  }
  return out;
}

const PICK = {
  instagram: (m) => ({reach: nOrNull(m.reach), views: nOrNull(m.views), interactions: nOrNull(m.total_interactions)}),
  facebook: (m) => ({reach: nOrNull(m.page_total_media_view_unique), views: nOrNull(m.page_media_view), interactions: nOrNull(m.page_post_engagements)}),
};

function postRow(p) {
  const m = p.metrics || {};
  const ig = p.platform === "instagram";
  return {
    platform: p.platform, id: p.postId, type: ig ? (p.kind || p.mediaType || "") : "POST",
    caption: p.caption || "", permalink: /^https:\/\//.test(String(p.permalink || "")) ? p.permalink : null,
    thumb: /^https:\/\//.test(String(p.thumbnail || "")) ? p.thumbnail : null, at: ms(p.postedAt) || p.postedAtMs || null,
    views: n0(ig ? m.views : m.post_media_view), reach: n0(ig ? m.reach : m.post_total_media_view_unique),
    likes: n0(ig ? (m.likes ?? p.likeCount) : m.reactions_total), comments: n0(ig ? (m.comments ?? p.commentsCount) : 0),
    saves: n0(ig ? m.saved : 0), shares: n0(ig ? m.shares : 0), insightsError: p.insightsError || null,
  };
}

/**
 * Pure: shape the stored docs for the page.
 * @param {{snapshots: object[], posts: object[], ads: object[], state: object|null, daily: object[], orders: object[], nowMs: number, days: number}} x
 */
function build(x) {
  const today = D.ctDate(x.nowMs);
  const from = D.addDays(today, -(x.days - 1));
  const dates = D.dayList(from, today).reverse();
  const platforms = [];
  for (const id of ["instagram", "facebook"]) {
    const byDate = {};
    let handle = null;
    for (const s of x.snapshots) {
      if (s.platform !== id || !s.date || s.date < from) continue;
      byDate[s.date] = s;
      if (id === "instagram" && s.username) handle = "@" + s.username;
      if (id === "facebook" && s.name) handle = s.name;
    }
    if (!Object.keys(byDate).length) continue;
    const f = followerSeries(id, byDate, dates);
    const series = dates.filter((d) => byDate[d]).map((d) => ({date: d, followers: f[d], ...PICK[id]((byDate[d] || {}).metrics || {})}));
    platforms.push({id, handle, series});
  }

  const posts = x.posts.map(postRow).filter((p) => p.at && D.ctDate(p.at) >= from).sort((a, b) => b.at - a.at);

  const campaignDays = x.ads.filter((a) => a.level === "campaign" && a.date >= from).map((a) => ({
    date: a.date, id: String(a.id), name: a.campaignName || a.id, spendCents: cents(a.spend), clicks: n0(a.clicks),
    lpv: n0(a.landingPageViews), purchases: n0(a.purchases), valueCents: cents(a.purchaseValue)}));
  const adBy = {};
  for (const c of campaignDays) {
    const d = adBy[c.date] = adBy[c.date] || {date: c.date, spendCents: 0, clicks: 0, lpv: 0, purchases: 0, valueCents: 0};
    for (const k of ["spendCents", "clicks", "lpv", "purchases", "valueCents"]) d[k] += c[k];
  }
  const adDays = dates.map((d) => adBy[d] || {date: d, spendCents: 0, clicks: 0, lpv: 0, purchases: 0, valueCents: 0});

  const dayDoc = {};
  for (const m of x.daily) if (m && m.date) dayDoc[m.date] = m;
  const metaSales = {};
  for (const o of x.orders) {
    if (o.livemode === false || o.refunded === true || !fromMetaAd(o)) continue;
    const at = ms(o.createdAt); if (!at) continue;
    const d = D.ctDate(at); metaSales[d] = (metaSales[d] || 0) + 1;
  }
  const postsBy = {};
  for (const p of posts) { const d = D.ctDate(p.at); const e = postsBy[d] = postsBy[d] || {n: 0, v: 0}; e.n += 1; e.v += p.views; }
  const traction = dates.map((d) => {
    const m = dayDoc[d];
    return {date: d, posts: (postsBy[d] || {}).n || 0, postViews: (postsBy[d] || {}).v || 0, adSpendCents: adBy[d] ? adBy[d].spendCents : 0,
      signups: m ? n0(m.demand && m.demand.newUsers) : null, listings: m ? n0(m.supply && m.supply.newListings) : null,
      sales: m ? n0(m.money && m.money.orders) : null, metaSales: metaSales[d] || 0};
  });

  const st = x.state || {};
  const lastError = {};
  for (const [p, e] of Object.entries(st.lastError || {})) if (e) lastError[p] = {at: ms(e.at), message: String(e.message || "").slice(0, 300)};
  return {
    sample: false, syncedAt: ms(st.lastRunAt), lastOkAt: Object.fromEntries(Object.entries(st.lastOkAt || {}).map(([k, v]) => [k, ms(v)])),
    lastError, signupsAttributed: false, platforms, posts: posts.slice(0, 200), ads: {days: adDays, campaignDays}, traction,
  };
}

async function load(db, nowMs, days) {
  const today = D.ctDate(nowMs);
  const from = D.addDays(today, -(days - 1));
  const since = new Date(D.ctMidnight(from));
  const docs = (s) => s.docs.map((d) => d.data());
  const [snapshots, posts, ads, state, daily, orders] = await Promise.all([
    db.collection("socialSnapshots").where("date", ">=", from).get().then(docs),
    db.collection("socialPosts").where("postedAt", ">=", since).get().then(docs),
    db.collection("socialAds").where("date", ">=", from).get().then(docs),
    db.doc("socialSync/state").get().then((s) => (s.exists ? s.data() : null)),
    db.collection("metrics_daily").where("date", ">=", from).get().then(docs),
    db.collection("orders").where("createdAt", ">=", since).select("createdAt", "fbc", "adAttribution", "livemode", "refunded").get().then(docs),
  ]);
  return build({snapshots, posts, ads, state, daily, orders, nowMs, days});
}

exports.socialDashboard = onCall({region: "us-central1", memory: "256MiB", timeoutSeconds: 30, maxInstances: 2}, async (req) => {
  adminOrTeamGate(req);
  const days = Math.min(MAX_DAYS, Math.max(7, Math.round(Number((req.data || {}).days)) || MAX_DAYS));
  const out = await load(admin.firestore(), Date.now(), days);
  logger.info("socialDashboard", {days, platforms: out.platforms.length, posts: out.posts.length, adDays: out.ads.campaignDays.length});
  return out;
});
exports._internal = {build, load, followerSeries, fromMetaAd, postRow};

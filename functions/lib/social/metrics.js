/**
 * functions/lib/social/metrics.js — metric names and response → document mapping.
 *
 * Metric names verified against Meta docs 2026-12-19. Deprecated names
 * (impressions, page_impressions*, post_impressions*, page_fans,
 * post_engaged_users, plays) must never be requested. Pure, no I/O.
 */
"use strict";
const {DAY_MS, endTimeToDate, parseGraphTime} = require("./dates");

const IG_ACCOUNT_TOTAL = ["reach", "views", "profile_views", "profile_links_taps", "website_clicks", "accounts_engaged",
  "total_interactions", "likes", "comments", "saves", "shares", "follows_and_unfollows"];
const IG_FOLLOWER_SERIES = "follower_count";
const IG_PROFILE_FIELDS = ["followers_count", "media_count", "username"];
const IG_MEDIA_FIELDS = ["id", "media_type", "media_product_type", "caption", "permalink", "thumbnail_url", "media_url",
  "timestamp", "like_count", "comments_count"];
const IG_MEDIA_METRICS = {
  FEED: ["views", "reach", "likes", "comments", "saved", "shares", "total_interactions", "profile_visits", "follows"],
  REELS: ["views", "reach", "likes", "comments", "saved", "shares", "total_interactions", "ig_reels_avg_watch_time"],
  STORY: ["views", "reach", "follows", "profile_visits", "shares", "total_interactions", "replies", "navigation"],
  CAROUSEL_ALBUM: ["views", "reach", "likes", "comments", "saved", "shares", "total_interactions"],
};
const FB_PAGE_METRICS = ["page_follows", "page_daily_follows", "page_media_view", "page_total_media_view_unique",
  "page_post_engagements", "page_views_total"];
const FB_POST_FIELDS = ["id", "message", "permalink_url", "created_time", "full_picture"];
const FB_POST_METRICS = ["post_media_view", "post_total_media_view_unique", "post_reactions_by_type_total", "post_clicks"];
const ADS_FIELDS = ["campaign_id", "campaign_name", "adset_name", "ad_id", "ad_name", "spend", "impressions", "reach",
  "clicks", "ctr", "cpc", "actions", "action_values", "purchase_roas"];
const ADS_LEVELS = ["campaign", "ad"];

const ALLOWED_METRICS = new Set([...IG_ACCOUNT_TOTAL, IG_FOLLOWER_SERIES, ...Object.values(IG_MEDIA_METRICS).flat(),
  ...FB_PAGE_METRICS, ...FB_POST_METRICS]);
const FORBIDDEN_METRICS = ["impressions", "page_fans", "post_engaged_users", "plays"];
const FORBIDDEN_PREFIXES = ["page_impressions", "post_impressions"];

const num = (v) => { if (v === undefined || v === null || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };

/** Which metric set a media item takes. */
function mediaKind(m) {
  const product = String((m && m.media_product_type) || "").toUpperCase();
  const type = String((m && m.media_type) || "").toUpperCase();
  if (product === "STORY") return "STORY";
  if (product === "REELS") return "REELS";
  if (type === "CAROUSEL_ALBUM") return "CAROUSEL_ALBUM";
  return "FEED";
}

/**
 * Refresh rule: < 30 days old every run; 30–90 days only if never fetched or
 * fetched > 7 days ago; older than 90 days never.
 */
function needsRefresh(postMs, lastFetchedMs, nowMs) {
  if (!Number.isFinite(postMs)) return false;
  const age = nowMs - postMs;
  if (age > 90 * DAY_MS) return false;
  if (age < 30 * DAY_MS) return true;
  return !Number.isFinite(lastFetchedMs) || nowMs - lastFetchedMs > 7 * DAY_MS;
}

/** Value of one insights entry: total_value.value, else the last values[].value, else null. */
function entryValue(e) {
  if (!e) return null;
  if (e.total_value && e.total_value.value !== undefined) return valueOf(e.total_value.value);
  if (Array.isArray(e.values) && e.values.length) return valueOf(e.values[e.values.length - 1].value);
  return null;
}
function valueOf(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "object") return v; // e.g. post_reactions_by_type_total {like: 3, love: 1}
  return num(v);
}

/**
 * {name: value} for the requested names. A metric missing from the response is
 * null, never 0 (small IG accounts get empty sets).
 */
function insightsToMap(body, names) {
  const data = (body && Array.isArray(body.data)) ? body.data : [];
  const out = {};
  for (const n of names) out[n] = null;
  for (const e of data) if (e && e.name && Object.prototype.hasOwnProperty.call(out, e.name)) out[e.name] = entryValue(e);
  return out;
}

/** Daily series → {date: {metric: value}}, dated by the day each value covers. */
function seriesByDate(body) {
  const out = {};
  const data = (body && Array.isArray(body.data)) ? body.data : [];
  for (const e of data) {
    for (const v of (Array.isArray(e.values) ? e.values : [])) {
      const date = endTimeToDate(v.end_time);
      if (!date) continue;
      (out[date] = out[date] || {})[e.name] = valueOf(v.value);
    }
  }
  return out;
}

const snippet = (s) => (s == null ? null : String(s).slice(0, 140));

function mapIgMedia(m) {
  return {
    platform: "instagram", postId: String(m.id), mediaType: m.media_type || null, productType: m.media_product_type || null,
    kind: mediaKind(m), caption: snippet(m.caption), permalink: m.permalink || null,
    thumbnail: m.thumbnail_url || m.media_url || null, postedAtMs: parseGraphTime(m.timestamp),
    likeCount: num(m.like_count), commentsCount: num(m.comments_count),
  };
}

function reactionsTotal(r) {
  if (!r || typeof r !== "object") return null;
  return Object.values(r).reduce((s, v) => s + (Number(v) || 0), 0);
}

function mapFbPost(p) {
  return {
    platform: "facebook", postId: String(p.id), caption: snippet(p.message), permalink: p.permalink_url || null,
    thumbnail: p.full_picture || null, postedAtMs: parseGraphTime(p.created_time),
  };
}

/** {action_type: value} from an actions / action_values array. */
function actionMap(arr) {
  const out = {};
  for (const a of (Array.isArray(arr) ? arr : [])) if (a && a.action_type) out[a.action_type] = num(a.value);
  return out;
}
const PURCHASE_TYPES = ["purchase", "offsite_conversion.fb_pixel_purchase"];
const firstOf = (map, types) => { for (const t of types) if (map[t] != null) return map[t]; return null; };

/** Purchases, purchase value, landing page views and ROAS from one ads insights row. */
function extractActions(row) {
  const acts = actionMap(row && row.actions);
  const vals = actionMap(row && row.action_values);
  const purchases = firstOf(acts, PURCHASE_TYPES);
  const purchaseValue = firstOf(vals, PURCHASE_TYPES);
  const spend = num(row && row.spend);
  const roasMap = actionMap(row && row.purchase_roas);
  let roas = firstOf(roasMap, ["omni_purchase", ...PURCHASE_TYPES]);
  if (roas == null) { const any = Object.values(roasMap).find((v) => v != null); roas = any == null ? null : any; }
  if (roas == null && purchaseValue != null && spend) roas = Math.round((purchaseValue / spend) * 10000) / 10000;
  return {purchases, purchaseValue, landingPageViews: acts.landing_page_view == null ? null : acts.landing_page_view, roas};
}

/** One ads insights row → {docId, data}, or null if it has no id/date. */
function mapAdRow(row, level) {
  const id = level === "ad" ? row.ad_id : row.campaign_id;
  const date = row.date_start;
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return null;
  return {
    docId: `${date}_${level}_${id}`,
    data: {
      date, level, id: String(id), campaignId: row.campaign_id || null, campaignName: row.campaign_name || null,
      adsetName: row.adset_name || null, adId: row.ad_id || null, adName: row.ad_name || null,
      spend: num(row.spend), impressions: num(row.impressions), reach: num(row.reach), clicks: num(row.clicks),
      ctr: num(row.ctr), cpc: num(row.cpc), ...extractActions(row),
    },
  };
}

function normalizeAdAccount(id) {
  const s = String(id || "").trim();
  if (!s) return null;
  return s.startsWith("act_") ? s : `act_${s}`;
}

function isForbiddenMetric(name) {
  return FORBIDDEN_METRICS.includes(name) || FORBIDDEN_PREFIXES.some((p) => String(name).startsWith(p));
}

module.exports = {IG_ACCOUNT_TOTAL, IG_FOLLOWER_SERIES, IG_PROFILE_FIELDS, IG_MEDIA_FIELDS, IG_MEDIA_METRICS, FB_PAGE_METRICS,
  FB_POST_FIELDS, FB_POST_METRICS, ADS_FIELDS, ADS_LEVELS, ALLOWED_METRICS, isForbiddenMetric, mediaKind, needsRefresh,
  insightsToMap, seriesByDate, mapIgMedia, mapFbPost, reactionsTotal, extractActions, mapAdRow, normalizeAdAccount, snippet};

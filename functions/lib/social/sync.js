/**
 * functions/lib/social/sync.js — one Meta analytics sync run (read-only on Meta).
 *
 * Platforms run in order instagram → facebook → ads. Each has its own Graph
 * client, so a rate-limit stop or an error on one never stops the others.
 * Everything collected before a stop is already written. All deps injected
 * (db, fetchImpl, sleep, alert, log) so the whole run is testable offline.
 *
 * Writes:
 *   socialSnapshots/{instagram|facebook}_{YYYY-MM-DD}
 *   socialPosts/{instagram|facebook}_{postId}
 *   socialAds/{YYYY-MM-DD}_{campaign|ad}_{id}
 *   socialSync/state
 */
"use strict";
const D = require("./dates");
const M = require("./metrics");
const G = require("./graph");

const PLATFORMS = ["instagram", "facebook", "ads"];
const NOW_WINDOW_MS = 10 * 60e3;
const MAX_MEDIA_INSIGHTS = 150;

/** Run a sub-step; record a non-rate-limit error and carry on. Rate limits propagate. */
async function step(r, label, fn) {
  try { return await fn(); } catch (e) {
    if (e && e.rateLimited) throw e;
    r.errors.push(`${label}: ${G.sanitize(e && e.message || e)}`);
    return undefined;
  }
}

/** Insights call with all metrics at once; on an invalid-metric error (code 100) fall back to one metric per call. */
async function insightsWithFallback(client, path, metrics, params, token, r) {
  try {
    return M.insightsToMap(await client.get(path, {...params, metric: metrics}, token), metrics);
  } catch (e) {
    if (e && e.rateLimited) throw e;
    if (!(e && e.code === 100) || metrics.length === 1) throw e;
  }
  const out = {};
  for (const m of metrics) {
    try {
      Object.assign(out, M.insightsToMap(await client.get(path, {...params, metric: [m]}, token), [m]));
    } catch (e) {
      if (e && e.rateLimited) throw e;
      out[m] = null;
      r.soft += 1;
    }
  }
  return out;
}

function snapshotWriter(db, nowMs, r) {
  return async (platform, date, patch) => {
    await db.doc(`socialSnapshots/${platform}_${date}`).set({platform, date, ...patch, syncedAt: new Date(nowMs)}, {merge: true});
    r.counts.snapshots = (r.counts.snapshots || 0) + 1;
  };
}

async function lastFetchedMs(db, path) {
  const snap = await db.doc(path).get();
  const d = snap.exists ? snap.data() : null;
  const f = d && d.fetchedAt;
  if (!f) return NaN;
  if (typeof f.toMillis === "function") return f.toMillis();
  if (f instanceof Date) return f.getTime();
  return Number(f);
}

// ─── Discovery ───────────────────────────────────────────────────────
/** /me/accounts once per run (memoised), with whichever client asks first. */
function makeDiscovery(token) {
  let pages = null;
  return async (client) => {
    if (!pages) {
      const body = await client.get("/me/accounts", {fields: ["id", "name", "access_token", "instagram_business_account"], limit: 50}, token);
      pages = Array.isArray(body.data) ? body.data : [];
    }
    return pages;
  };
}

// ─── Instagram ───────────────────────────────────────────────────────
async function runInstagram(ctx, client, r) {
  const {db, token, cfg, today, nowMs, first} = ctx;
  let igId = cfg.igUserId ? String(cfg.igUserId) : null;
  if (!igId) {
    const pages = await ctx.discover(client);
    const page = (cfg.pageId && pages.find((p) => String(p.id) === String(cfg.pageId))) || pages.find((p) => p.instagram_business_account) || null;
    igId = page && page.instagram_business_account ? String(page.instagram_business_account.id) : null;
  }
  if (!igId) throw new Error("no Instagram business account found (set config/social.igUserId)");
  const snap = snapshotWriter(db, nowMs, r);

  await step(r, "ig profile", async () => {
    const p = await client.get(`/${igId}`, {fields: M.IG_PROFILE_FIELDS}, token);
    const n = (v) => (v == null ? null : Number(v));
    await snap("instagram", today, {followers: n(p.followers_count), mediaCount: n(p.media_count), username: p.username || null, igUserId: igId});
  });

  await step(r, "ig follower_count", async () => {
    const from = D.addDays(today, first ? -29 : -3);
    const {since, until} = D.unixRange(from, D.addDays(today, -1));
    const body = await client.get(`/${igId}/insights`, {metric: [M.IG_FOLLOWER_SERIES], period: "day", metric_type: "time_series", since, until}, token);
    const byDate = M.seriesByDate(body);
    for (const date of D.dayList(from, D.addDays(today, -1))) {
      const v = byDate[date] && byDate[date][M.IG_FOLLOWER_SERIES];
      await snap("instagram", date, {metrics: {[M.IG_FOLLOWER_SERIES]: v === undefined ? null : v}});
    }
  });

  const days = D.dayList(D.addDays(today, first ? -30 : -3), D.addDays(today, -1));
  for (const date of days) {
    await step(r, `ig account ${date}`, async () => {
      const {since, until} = D.unixRange(date, date);
      const metrics = await insightsWithFallback(client, `/${igId}/insights`, M.IG_ACCOUNT_TOTAL,
          {period: "day", metric_type: "total_value", since, until}, token, r);
      await snap("instagram", date, {metrics});
    });
  }

  // Media, newest first, last 90 days.
  const cutoff = nowMs - 90 * D.DAY_MS;
  let insightCalls = 0;
  await step(r, "ig media", () => client.eachPage(`/${igId}/media`, {fields: M.IG_MEDIA_FIELDS, limit: 50}, token, async (rows) => {
    for (const m of rows) {
      const doc = M.mapIgMedia(m);
      if (!Number.isFinite(doc.postedAtMs) || doc.postedAtMs < cutoff) return false;
      const path = `socialPosts/instagram_${doc.postId}`;
      const old = nowMs - doc.postedAtMs >= 30 * D.DAY_MS ? await lastFetchedMs(db, path) : NaN;
      if (!M.needsRefresh(doc.postedAtMs, old, nowMs)) continue;
      const out = {...doc, postedAt: new Date(doc.postedAtMs), fetchedAt: new Date(nowMs)};
      if (insightCalls < MAX_MEDIA_INSIGHTS) {
        insightCalls += 1;
        try {
          const names = M.IG_MEDIA_METRICS[doc.kind];
          out.metrics = M.insightsToMap(await client.get(`/${doc.postId}/insights`, {metric: names}, token), names);
          out.insightsError = null;
        } catch (e) {
          if (e && e.rateLimited) { await db.doc(path).set(out, {merge: true}); throw e; }
          out.insightsError = G.sanitize(e && e.message || e); // fields-only data is kept
          r.soft += 1;
        }
      }
      await db.doc(path).set(out, {merge: true});
      r.counts.posts = (r.counts.posts || 0) + 1;
    }
    return true;
  }, 10));
}

// ─── Facebook Page ───────────────────────────────────────────────────
async function runFacebook(ctx, client, r) {
  const {db, token, cfg, today, nowMs, first} = ctx;
  const pages = await ctx.discover(client);
  let page = cfg.pageId ? pages.find((p) => String(p.id) === String(cfg.pageId)) : pages[0];
  if (!page && cfg.pageId) page = await client.get(`/${cfg.pageId}`, {fields: ["id", "name", "access_token"]}, token);
  if (!page || !page.id) throw new Error("no Facebook Page found (set config/social.pageId)");
  const pageId = String(page.id);
  const pageToken = page.access_token;
  if (!pageToken) throw new Error("no Page access token for the Page");
  const snap = snapshotWriter(db, nowMs, r);

  await step(r, "fb page", async () => {
    const p = await client.get(`/${pageId}`, {fields: ["followers_count", "name"]}, pageToken);
    await snap("facebook", today, {followers: p.followers_count == null ? null : Number(p.followers_count), name: p.name || null, pageId});
  });

  const yesterday = D.addDays(today, -1);
  const windows = D.chunkDays(D.addDays(today, first ? -90 : -3), yesterday, 30);
  for (const w of windows) {
    await step(r, `fb insights ${w.from}..${w.to}`, async () => {
      const {since, until} = D.unixRange(w.from, w.to);
      let body;
      try {
        body = await client.get(`/${pageId}/insights`, {metric: M.FB_PAGE_METRICS, period: "day", since, until}, pageToken);
      } catch (e) {
        if (!(e && e.code === 100)) throw e;
        body = {data: []}; // one bad metric: fetch the rest one by one
        for (const m of M.FB_PAGE_METRICS) {
          try {
            const b = await client.get(`/${pageId}/insights`, {metric: [m], period: "day", since, until}, pageToken);
            body.data.push(...(b.data || []));
          } catch (e2) { if (e2 && e2.rateLimited) throw e2; r.soft += 1; }
        }
      }
      const byDate = M.seriesByDate(body);
      for (const date of D.dayList(w.from, w.to)) {
        const metrics = {};
        for (const m of M.FB_PAGE_METRICS) metrics[m] = byDate[date] && byDate[date][m] !== undefined ? byDate[date][m] : null;
        await snap("facebook", date, {metrics});
      }
    });
  }

  const cutoff = nowMs - 90 * D.DAY_MS;
  await step(r, "fb posts", () => client.eachPage(`/${pageId}/posts`, {fields: M.FB_POST_FIELDS, since: D.unix(cutoff), limit: 25}, pageToken, async (rows) => {
    for (const p of rows) {
      const doc = M.mapFbPost(p);
      if (!Number.isFinite(doc.postedAtMs) || doc.postedAtMs < cutoff) return false;
      const path = `socialPosts/facebook_${doc.postId}`;
      const old = nowMs - doc.postedAtMs >= 30 * D.DAY_MS ? await lastFetchedMs(db, path) : NaN;
      if (!M.needsRefresh(doc.postedAtMs, old, nowMs)) continue;
      const out = {...doc, postedAt: new Date(doc.postedAtMs), fetchedAt: new Date(nowMs)};
      try {
        const metrics = M.insightsToMap(await client.get(`/${doc.postId}/insights`, {metric: M.FB_POST_METRICS}, pageToken), M.FB_POST_METRICS);
        metrics.reactions_total = M.reactionsTotal(metrics.post_reactions_by_type_total);
        out.metrics = metrics;
        out.insightsError = null;
      } catch (e) {
        if (e && e.rateLimited) { await db.doc(path).set(out, {merge: true}); throw e; }
        out.insightsError = G.sanitize(e && e.message || e);
        r.soft += 1;
      }
      await db.doc(path).set(out, {merge: true});
      r.counts.posts = (r.counts.posts || 0) + 1;
    }
    return true;
  }, 10));
}

// ─── Ads ─────────────────────────────────────────────────────────────
async function runAds(ctx, client, r) {
  const {db, token, cfg, today, nowMs, first} = ctx;
  let act = M.normalizeAdAccount(cfg.adAccountId);
  if (!act) {
    const body = await client.get("/me/adaccounts", {fields: ["id", "name", "account_status"], limit: 50}, token);
    const accts = Array.isArray(body.data) ? body.data : [];
    const a = accts.find((x) => Number(x.account_status) === 1);
    act = a ? M.normalizeAdAccount(a.id) : null;
  }
  if (!act) throw new Error("no active ad account found (set config/social.adAccountId)");
  const windows = D.chunkDays(D.addDays(today, first ? -90 : -7), today, 30);
  for (const w of windows) {
    for (const level of M.ADS_LEVELS) {
      await step(r, `ads ${level} ${w.from}..${w.to}`, () => client.eachPage(`/${act}/insights`,
          {level, time_increment: 1, time_range: {since: w.from, until: w.to}, fields: M.ADS_FIELDS, limit: 200}, token, async (rows) => {
            for (const row of rows) {
              const m = M.mapAdRow(row, level);
              if (!m) continue;
              await db.doc(`socialAds/${m.docId}`).set({...m.data, adAccountId: act, syncedAt: new Date(nowMs)}, {merge: true});
              r.counts.adRows = (r.counts.adRows || 0) + 1;
            }
            return true;
          }, 20));
    }
  }
}

const RUNNERS = {instagram: runInstagram, facebook: runFacebook, ads: runAds};

/**
 * One full run. Never throws for a Graph/platform failure.
 * @param {{db, fetchImpl, token: string, appSecret: string, nowMs: number, alert?: Function, log?: object,
 *   sleep?: Function, platforms?: string[]}} deps
 */
async function runSync(deps) {
  const {db, fetchImpl, token, appSecret, nowMs} = deps;
  const log = deps.log || {info() {}, warn() {}, error() {}};
  const alert = deps.alert || (async () => {});
  const today = D.ctDate(nowMs);
  const stateRef = db.doc("socialSync/state");
  const stateSnap = await stateRef.get();
  const state = stateSnap.exists ? (stateSnap.data() || {}) : {};
  const cfgSnap = await db.doc("config/social").get();
  const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
  const discover = makeDiscovery(token);
  const backoff = {n: 0};
  const results = {};
  const usage = {};

  for (const platform of (deps.platforms || PLATFORMS)) {
    const r = {platform, ok: false, stopped: false, errors: [], soft: 0, counts: {}};
    const client = G.makeClient({fetchImpl, appSecret, sleep: deps.sleep, backoff, onUsage: (u) => { usage[platform] = u; }});
    const first = !(state.firstRunDone && state.firstRunDone[platform]);
    try {
      await RUNNERS[platform]({db, token, cfg, today, nowMs, first, discover}, client, r);
    } catch (e) {
      if (e && e.rateLimited) r.stopped = true;
      else r.errors.push(G.sanitize(e && e.message || e));
    }
    if (client.isStopped()) r.stopped = true;
    r.ok = !r.errors.length && !r.stopped;
    r.calls = client.calls();
    results[platform] = r;
  }

  const at = new Date(nowMs);
  const patch = {lastRunAt: at, lastOkAt: {}, firstRunDone: {}, lastError: {}, usage: {}, lastRun: {}};
  for (const [p, r] of Object.entries(results)) {
    if (r.ok) { patch.lastOkAt[p] = at; patch.firstRunDone[p] = true; patch.lastError[p] = null; } else {
      patch.lastError[p] = {at, message: r.errors.length ? r.errors.slice(0, 3).join(" | ").slice(0, 500) : "rate limited: stopped early, partial data kept"};
    }
    patch.usage[p] = usage[p] || null;
    patch.lastRun[p] = {ok: r.ok, stopped: r.stopped, errorCount: r.errors.length, softErrors: r.soft, calls: r.calls, counts: r.counts};
  }
  for (const k of ["lastOkAt", "firstRunDone"]) if (!Object.keys(patch[k]).length) delete patch[k];
  try { await stateRef.set(patch, {merge: true}); } catch (e) { log.error("socialSync: state write failed", {error: G.sanitize(e && e.message)}); }

  // One alert per failed platform per run (same opsAlert path the other jobs use).
  for (const r of Object.values(results)) {
    if (!r.errors.length) continue;
    await alert("warn", `Social sync: ${r.platform} had ${r.errors.length} error(s)`,
        {platform: r.platform, errors: r.errors.slice(0, 5), stoppedEarly: r.stopped, counts: r.counts});
  }
  const summary = {};
  for (const [p, r] of Object.entries(results)) summary[p] = {ok: r.ok, stopped: r.stopped, errors: r.errors.length, soft: r.soft, calls: r.calls, counts: r.counts};
  log.info("socialSync", summary);
  return summary;
}

/**
 * socialSyncNow throttle: claim the slot unless the last manual run started
 * < 10 minutes ago. @return {{ok: boolean, retryAfterMs?: number}}
 */
async function claimNowSlot(db, nowMs, windowMs = NOW_WINDOW_MS) {
  const ref = db.doc("socialSync/nowLock");
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const last = snap.exists ? Number((snap.data() || {}).lastAtMs) || 0 : 0;
    if (last && nowMs - last < windowMs) return {ok: false, retryAfterMs: windowMs - (nowMs - last)};
    tx.set(ref, {lastAtMs: nowMs, at: new Date(nowMs)}, {merge: true});
    return {ok: true};
  });
}

module.exports = {PLATFORMS, NOW_WINDOW_MS, runSync, claimNowSlot, _internal: {runInstagram, runFacebook, runAds, insightsWithFallback}};

"use strict";
// Meta analytics collector (functions/socialSync.js + lib/social/*). Fake fetch
// and an in-memory db only; nothing touches the network. Tokens are fakes.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const D = require("../../lib/social/dates");
const G = require("../../lib/social/graph");
const M = require("../../lib/social/metrics");
const SYNC = require("../../lib/social/sync");
const {_internal: FN} = require("../../socialSync");

const TOKEN = "fake-system-user-token";
const PAGE_TOKEN = "fake-page-token";
const SECRET = "fake-app-secret";
const NOW = Date.parse("2026-12-19T12:00:00Z"); // 06:00 Central
const TODAY = "2026-12-19";
const IG = "1784000000000001";
const PAGE = "100000000000001";
const ACT = "act_200000000000001";
const silent = {info() {}, warn() {}, error() {}};
const noSleep = async () => {};

// ─── tiny in-memory Firestore ─────────────────────────────────────────
function fakeDb() {
  const store = new Map();
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
  const merge = (a, b) => { const o = {...(a || {})}; for (const [k, v] of Object.entries(b)) o[k] = isObj(v) && isObj(o[k]) ? merge(o[k], v) : v; return o; };
  const ref = (p) => ({path: p, get: async () => ({exists: store.has(p), data: () => store.get(p)}),
    set: async (d, o) => { store.set(p, o && o.merge ? merge(store.get(p), d) : {...d}); }});
  return {store, doc: ref, runTransaction: async (fn) => fn({get: (r) => r.get(), set: (r, d, o) => r.set(d, o)})};
}

// ─── fake Graph API ──────────────────────────────────────────────────
const day = (d) => `${D.addDays(d, 1)}T08:00:00+0000`; // end_time of day d
function graphWorld(opts = {}) {
  const calls = [];
  const media = opts.media || [
    {id: "m1", media_type: "IMAGE", media_product_type: "FEED", caption: "x".repeat(200), permalink: "https://ig/p/1", media_url: "https://cdn/1.jpg", timestamp: "2026-12-10T15:00:00+0000", like_count: 3, comments_count: 1},
    {id: "m2", media_type: "VIDEO", media_product_type: "REELS", caption: "reel", permalink: "https://ig/p/2", thumbnail_url: "https://cdn/2t.jpg", media_url: "https://cdn/2.mp4", timestamp: "2026-11-01T15:00:00+0000"},
    {id: "m3", media_type: "CAROUSEL_ALBUM", media_product_type: "FEED", timestamp: "2026-12-01T15:00:00+0000"},
    {id: "old", media_type: "IMAGE", media_product_type: "FEED", timestamp: "2026-08-01T15:00:00+0000"},
  ];
  async function fetchImpl(url) {
    const u = new URL(url);
    const path = u.pathname.replace("/v27.0", "");
    const q = Object.fromEntries(u.searchParams);
    calls.push({url, path, q});
    const reply = (body, status = 200, headers = {}) => ({ok: status < 400, status,
      headers: {get: (n) => headers[n.toLowerCase()] || null}, json: async () => body});
    if (opts.hook) { const h = opts.hook(path, q, calls.length); if (h) return reply(h.body, h.status, h.headers); }
    if (path === "/me/accounts") return reply({data: [{id: PAGE, name: "TeeBox", access_token: PAGE_TOKEN, instagram_business_account: {id: IG}}]});
    if (path === "/me/adaccounts") return reply({data: [{id: "act_999", account_status: 2}, {id: ACT, account_status: 1}]});
    if (path === `/${IG}`) return reply({followers_count: 42, media_count: 7, username: "teebox"});
    if (path === `/${IG}/insights` && q.metric_type === "time_series") return reply({data: opts.emptyIg ? [] : [{name: "follower_count", period: "day", values: [{value: 2, end_time: day("2026-12-18")}]}]});
    if (path === `/${IG}/insights`) return reply({data: opts.emptyIg ? [] : [{name: "reach", total_value: {value: 10}}, {name: "views", total_value: {value: 0}}]});
    if (path === `/${IG}/media`) return reply({data: media});
    if (path.endsWith("/insights") && media.some((m) => path === `/${m.id}/insights`)) {
      if (path === "/m3/insights") return reply({error: {message: "not supported", code: 10}}, 400);
      return reply({data: [{name: "views", values: [{value: 55}]}, {name: "reach", values: [{value: 40}]}]});
    }
    if (path === `/${PAGE}`) return reply({followers_count: 12, name: "TeeBox"});
    if (path === `/${PAGE}/insights`) return reply({data: [{name: "page_media_view", period: "day", values: [{value: 9, end_time: day("2026-12-17")}]}]});
    if (path === `/${PAGE}/posts`) return reply({data: [{id: `${PAGE}_1`, message: "hi", permalink_url: "https://fb/1", created_time: "2026-12-15T10:00:00+0000", full_picture: "https://cdn/fb1.jpg"}]});
    if (path === `/${PAGE}_1/insights`) return reply({data: [{name: "post_media_view", values: [{value: 30}]}, {name: "post_reactions_by_type_total", values: [{value: {like: 2, love: 1}}]}]});
    if (path === `/${ACT}/insights`) {
      if (q.level === "campaign") {
        return reply({data: [{date_start: "2026-12-18", campaign_id: "c1", campaign_name: "Holiday", spend: "20.00", impressions: "1000", clicks: "10", ctr: "1.0", cpc: "2.0",
          actions: [{action_type: "landing_page_view", value: "8"}, {action_type: "offsite_conversion.fb_pixel_purchase", value: "1"}, {action_type: "purchase", value: "2"}],
          action_values: [{action_type: "purchase", value: "150.00"}], purchase_roas: [{action_type: "omni_purchase", value: "7.5"}]}]});
      }
      return reply({data: [{date_start: "2026-12-18", campaign_id: "c1", ad_id: "a1", ad_name: "Driver", spend: "5", actions: []}]});
    }
    return reply({error: {message: `unexpected ${path}`, code: 100}}, 400);
  }
  return {fetchImpl, calls};
}

const run = (db, w, extra = {}) => SYNC.runSync({db, fetchImpl: w.fetchImpl, token: TOKEN, appSecret: SECRET, nowMs: NOW, log: silent, sleep: noSleep, ...extra});

// ─── pure helpers ────────────────────────────────────────────────────
test("appsecret_proof is HMAC-SHA256(token) keyed with the app secret, hex; URL is v27.0", () => {
  const want = crypto.createHmac("sha256", SECRET).update(TOKEN).digest("hex");
  assert.equal(G.appsecretProof(TOKEN, SECRET), want);
  const u = new URL(G.buildUrl("/me/accounts", {fields: ["id", "name"], time_range: {since: "a", until: "b"}}, TOKEN, SECRET));
  assert.equal(u.origin + u.pathname, "https://graph.facebook.com/v27.0/me/accounts");
  assert.equal(u.searchParams.get("appsecret_proof"), want);
  assert.equal(u.searchParams.get("fields"), "id,name");
  assert.deepEqual(JSON.parse(u.searchParams.get("time_range")), {since: "a", until: "b"});
});

test("usage headers: max across X-App-Usage and X-Business-Use-Case-Usage; >= 80 backs off", () => {
  const h = {get: (n) => ({"x-app-usage": "{\"call_count\":12,\"total_time\":3,\"total_cputime\":2}",
    "x-business-use-case-usage": "{\"123\":[{\"type\":\"ads_insights\",\"call_count\":5,\"total_cputime\":81,\"total_time\":4}]}"})[n] || null};
  const u = G.parseUsage(h);
  assert.equal(u.max, 81); assert.equal(u.app.call_count, 12); assert.equal(u.buc.total_cputime, 81);
  assert.equal(G.shouldBackOff(u), true);
  assert.equal(G.shouldBackOff(G.parseUsage({get: () => null})), false);
  assert.equal(G.parseUsage({get: (n) => (n === "x-app-usage" ? "not json" : null)}), null);
  assert.deepEqual([0, 1, 2, 10].map(G.backoffMs), [2000, 4000, 8000, 30000]);
  for (const c of [4, 17, 32, 613, 80001, 80014]) assert.ok(G.isRateLimitCode(c), String(c));
  for (const c of [1, 100, 190, 80000, 80015]) assert.ok(!G.isRateLimitCode(c), String(c));
});

test("dates: Central day boundaries, newest-first 30-day windows, end_time → covered day", () => {
  assert.equal(D.ctDate(Date.parse("2026-12-19T05:30:00Z")), "2026-12-18");
  assert.equal(D.ctMidnight("2026-12-19"), Date.parse("2026-12-19T06:00:00Z"));
  assert.equal(D.ctMidnight("2026-07-01"), Date.parse("2026-07-01T05:00:00Z"));
  const w = D.chunkDays(D.addDays(TODAY, -90), D.addDays(TODAY, -1), 30);
  assert.equal(w.length, 3);
  assert.deepEqual(w[0], {from: "2026-11-19", to: "2026-12-18"});
  assert.equal(w[2].from, "2026-09-20");
  for (const x of w) assert.ok(D.dayList(x.from, x.to).length <= 30);
  assert.equal(D.endTimeToDate("2026-12-18T08:00:00+0000"), "2026-12-17");
});

test("media refresh rule: < 30 d always; 30-90 d if never or > 7 d ago; > 90 d never", () => {
  const d = D.DAY_MS;
  assert.equal(M.needsRefresh(NOW - 5 * d, NOW - 3600e3, NOW), true);
  assert.equal(M.needsRefresh(NOW - 40 * d, NaN, NOW), true);
  assert.equal(M.needsRefresh(NOW - 40 * d, NOW - 2 * d, NOW), false);
  assert.equal(M.needsRefresh(NOW - 40 * d, NOW - 8 * d, NOW), true);
  assert.equal(M.needsRefresh(NOW - 91 * d, NaN, NOW), false);
  assert.equal(M.mediaKind({media_product_type: "STORY", media_type: "VIDEO"}), "STORY");
  assert.equal(M.mediaKind({media_product_type: "REELS"}), "REELS");
  assert.equal(M.mediaKind({media_type: "CAROUSEL_ALBUM", media_product_type: "FEED"}), "CAROUSEL_ALBUM");
  assert.equal(M.mediaKind({media_type: "IMAGE"}), "FEED");
});

test("ads actions: prefer purchase over pixel purchase, value, landing_page_view, ROAS", () => {
  const a = M.extractActions({spend: "20", actions: [{action_type: "offsite_conversion.fb_pixel_purchase", value: "1"}, {action_type: "purchase", value: "2"}, {action_type: "landing_page_view", value: "8"}],
    action_values: [{action_type: "purchase", value: "150.00"}], purchase_roas: [{action_type: "omni_purchase", value: "7.5"}]});
  assert.deepEqual(a, {purchases: 2, purchaseValue: 150, landingPageViews: 8, roas: 7.5});
  const b = M.extractActions({spend: "10", actions: [{action_type: "offsite_conversion.fb_pixel_purchase", value: "1"}], action_values: [{action_type: "offsite_conversion.fb_pixel_purchase", value: "45"}]});
  assert.deepEqual(b, {purchases: 1, purchaseValue: 45, landingPageViews: null, roas: 4.5});
  assert.deepEqual(M.extractActions({spend: "5"}), {purchases: null, purchaseValue: null, landingPageViews: null, roas: null});
  assert.equal(M.mapAdRow({date_start: "2026-12-18", campaign_id: "c9"}, "campaign").docId, "2026-12-18_campaign_c9");
  assert.equal(M.mapAdRow({campaign_id: "c9"}, "campaign"), null);
});

test("no deprecated metric names in any list", () => {
  for (const m of M.ALLOWED_METRICS) assert.ok(!M.isForbiddenMetric(m), m);
});

// ─── full run ────────────────────────────────────────────────────────
test("first run: every URL v27.0 + valid appsecret_proof, allowed metrics only, page token for Page calls, 90/30-day backfills", async () => {
  const db = fakeDb(); const w = graphWorld();
  const out = await run(db, w);
  assert.ok(w.calls.length > 10);
  for (const c of w.calls) {
    assert.ok(c.url.startsWith("https://graph.facebook.com/v27.0/"), c.path);
    const tok = c.q.access_token;
    assert.ok(tok === TOKEN || tok === PAGE_TOKEN);
    assert.equal(c.q.appsecret_proof, crypto.createHmac("sha256", SECRET).update(tok).digest("hex"), c.path);
    for (const m of (c.q.metric ? c.q.metric.split(",") : [])) {
      assert.ok(M.ALLOWED_METRICS.has(m), `unexpected metric ${m}`);
      assert.ok(!M.isForbiddenMetric(m), m);
    }
    assert.ok(!c.q.action_attribution_windows, "no attribution windows requested");
  }
  // Page token for every Page call; system token for IG + ads.
  for (const c of w.calls.filter((x) => x.path.startsWith(`/${PAGE}`))) assert.equal(c.q.access_token, PAGE_TOKEN, c.path);
  for (const c of w.calls.filter((x) => x.path.startsWith(`/${IG}`) || x.path.startsWith(`/${ACT}`))) assert.equal(c.q.access_token, TOKEN, c.path);

  // FB page insights: 3 windows of ≤ 30 days covering the last 90 days.
  const fbIns = w.calls.filter((c) => c.path === `/${PAGE}/insights`);
  assert.equal(fbIns.length, 3);
  for (const c of fbIns) assert.ok((Number(c.q.until) - Number(c.q.since)) / 86400 <= 30.05);
  assert.equal(Number(fbIns[2].q.since), D.unix(D.ctMidnight(D.addDays(TODAY, -90))));
  assert.equal(Number(fbIns[0].q.until), D.unix(D.ctMidnight(TODAY)));
  // IG follower_count: ≤ 30 days time series; account total_value: 30 single days.
  const fc = w.calls.find((c) => c.q.metric === "follower_count");
  assert.equal(fc.q.metric_type, "time_series");
  assert.ok((Number(fc.q.until) - Number(fc.q.since)) / 86400 <= 30.05);
  const tv = w.calls.filter((c) => c.path === `/${IG}/insights` && c.q.metric_type === "total_value");
  assert.equal(tv.length, 30);
  assert.equal(tv[0].q.metric.split(",").length, 12);
  // Ads: 90-day backfill in ≤ 30-day windows × 2 levels, daily rows.
  const ads = w.calls.filter((c) => c.path === `/${ACT}/insights`);
  assert.equal(ads.length, 8); // 91 inclusive days → 4 windows × campaign + ad
  for (const c of ads) { assert.equal(c.q.time_increment, "1"); assert.ok(["campaign", "ad"].includes(c.q.level)); }

  // Docs.
  const s = db.store;
  const igToday = s.get(`socialSnapshots/instagram_${TODAY}`);
  assert.equal(igToday.followers, 42); assert.equal(igToday.username, "teebox");
  assert.equal(s.get("socialSnapshots/instagram_2026-12-18").metrics.follower_count, 2);
  assert.equal(s.get("socialSnapshots/instagram_2026-12-18").metrics.reach, 10);
  assert.equal(s.get("socialSnapshots/instagram_2026-12-18").metrics.views, 0);
  assert.equal(s.get("socialSnapshots/instagram_2026-12-18").metrics.saves, null);
  assert.equal(s.get("socialSnapshots/facebook_2026-12-17").metrics.page_media_view, 9);
  assert.equal(s.get("socialSnapshots/facebook_2026-12-17").metrics.page_follows, null);
  const m1 = s.get("socialPosts/instagram_m1");
  assert.equal(m1.caption.length, 140); assert.equal(m1.thumbnail, "https://cdn/1.jpg"); assert.equal(m1.metrics.views, 55);
  assert.equal(s.get("socialPosts/instagram_m2").thumbnail, "https://cdn/2t.jpg");
  const m3 = s.get("socialPosts/instagram_m3");
  assert.ok(m3 && m3.insightsError && !m3.metrics, "carousel insights error keeps fields-only data");
  assert.ok(!s.has("socialPosts/instagram_old"), "older than 90 days skipped");
  const reelCall = w.calls.find((c) => c.path === "/m2/insights");
  assert.ok(reelCall.q.metric.includes("ig_reels_avg_watch_time"));
  const fbPost = s.get(`socialPosts/facebook_${PAGE}_1`);
  assert.equal(fbPost.metrics.reactions_total, 3); assert.equal(fbPost.metrics.post_clicks, null);
  const camp = s.get("socialAds/2026-12-18_campaign_c1");
  assert.equal(camp.spend, 20); assert.equal(camp.purchases, 2); assert.equal(camp.purchaseValue, 150);
  assert.equal(camp.landingPageViews, 8); assert.equal(camp.roas, 7.5); assert.equal(camp.adAccountId, ACT);
  assert.ok(s.has("socialAds/2026-12-18_ad_a1"));

  const st = s.get("socialSync/state");
  assert.deepEqual(st.firstRunDone, {instagram: true, facebook: true, ads: true});
  assert.equal(st.lastError.instagram, null);
  assert.ok(out.instagram.ok && out.facebook.ok && out.ads.ok);
  assert.ok(!JSON.stringify([...s.values()]).includes(TOKEN) && !JSON.stringify([...s.values()]).includes(PAGE_TOKEN), "no token stored");

  // Second run: short windows (3 days FB/IG, 7 days ads).
  const w2 = graphWorld();
  await run(db, w2);
  assert.equal(w2.calls.filter((c) => c.path === `/${PAGE}/insights`).length, 1);
  assert.equal(w2.calls.filter((c) => c.path === `/${IG}/insights` && c.q.metric_type === "total_value").length, 3);
  const a2 = w2.calls.filter((c) => c.path === `/${ACT}/insights`);
  assert.equal(a2.length, 2);
  assert.deepEqual(JSON.parse(a2[0].q.time_range), {since: "2026-12-12", until: TODAY});
});

test("config/social overrides discovery", async () => {
  const db = fakeDb(); const w = graphWorld();
  await db.doc("config/social").set({igUserId: IG, pageId: PAGE, adAccountId: "200000000000001"});
  await run(db, w);
  assert.ok(!w.calls.some((c) => c.path === "/me/adaccounts"));
  assert.ok(w.calls.some((c) => c.path === `/${ACT}/insights`));
});

test("usage header >= 80 stops that platform early, keeps data, other platforms still run", async () => {
  const db = fakeDb();
  const sleeps = [];
  const w = graphWorld({hook: (path, q) => (path === `/${IG}/insights` && q.metric_type === "total_value" ?
    {body: {data: [{name: "reach", total_value: {value: 5}}]}, headers: {"x-app-usage": "{\"call_count\":85,\"total_time\":1,\"total_cputime\":1}"}} : null)});
  const out = await run(db, w, {sleep: async (ms) => { sleeps.push(ms); }});
  assert.equal(out.instagram.stopped, true);
  assert.equal(out.instagram.ok, false);
  // Exactly one total_value call made; its data was kept.
  assert.equal(w.calls.filter((c) => c.path === `/${IG}/insights` && c.q.metric_type === "total_value").length, 1);
  assert.equal(db.store.get("socialSnapshots/instagram_2026-12-18").metrics.reach, 5);
  assert.ok(!w.calls.some((c) => c.path === `/${IG}/media`), "media skipped after the stop");
  assert.equal(sleeps[0], 2000);
  assert.ok(out.facebook.ok && out.ads.ok);
  const st = db.store.get("socialSync/state");
  assert.equal(st.firstRunDone.instagram, undefined, "backfill retried next run");
  assert.match(st.lastError.instagram.message, /rate limited/);
  assert.equal(st.usage.instagram.max, 85);
});

test("rate-limit error code stops the platform without an ops alert", async () => {
  const db = fakeDb(); const alerts = [];
  const w = graphWorld({hook: (path) => (path === `/${ACT}/insights` ? {status: 400, body: {error: {message: "too many calls", code: 80000 + 4}}} : null)});
  const out = await run(db, w, {alert: async (...a) => alerts.push(a)});
  assert.equal(out.ads.stopped, true);
  assert.equal(w.calls.filter((c) => c.path === `/${ACT}/insights`).length, 1);
  assert.equal(alerts.length, 0);
  assert.ok(out.instagram.ok && out.facebook.ok);
});

test("an error on one platform doesn't stop the others; one alert per failed platform", async () => {
  const db = fakeDb(); const alerts = [];
  const w = graphWorld({hook: (path) => (path === "/me/accounts" ? {status: 500, body: {error: {message: "boom access_token=EAAsecretsecretsecretsecretsecret", code: 2}}} : null)});
  const out = await run(db, w, {alert: async (...a) => alerts.push(a)});
  assert.equal(out.instagram.ok, false); assert.equal(out.facebook.ok, false);
  assert.equal(out.ads.ok, true);
  assert.ok(db.store.has("socialAds/2026-12-18_campaign_c1"));
  assert.equal(alerts.length, 2);
  assert.deepEqual(alerts.map((a) => a[2].platform).sort(), ["facebook", "instagram"]);
  assert.ok(!JSON.stringify(alerts).includes("EAAsecret"), "token-shaped text redacted");
  assert.ok(!JSON.stringify(db.store.get("socialSync/state")).includes("EAAsecret"));
});

test("empty IG insights (small account) store null, not 0", async () => {
  const db = fakeDb(); const w = graphWorld({emptyIg: true});
  await run(db, w);
  const snap = db.store.get("socialSnapshots/instagram_2026-12-18");
  for (const m of [...M.IG_ACCOUNT_TOTAL, "follower_count"]) assert.equal(snap.metrics[m], null, m);
});

test("invalid-metric error falls back to one metric per call", async () => {
  const db = fakeDb();
  const w = graphWorld({hook: (path, q) => {
    if (path !== `/${IG}/insights` || q.metric_type !== "total_value") return null;
    if (q.metric.includes(",")) return {status: 400, body: {error: {message: "bad metric", code: 100}}};
    if (q.metric === "follows_and_unfollows") return {status: 400, body: {error: {message: "bad metric", code: 100}}};
    return {body: {data: [{name: q.metric, total_value: {value: 1}}]}};
  }});
  const out = await run(db, w, {platforms: ["instagram"]});
  const snap = db.store.get("socialSnapshots/instagram_2026-12-18");
  assert.equal(snap.metrics.reach, 1); assert.equal(snap.metrics.follows_and_unfollows, null);
  assert.ok(out.instagram.ok); assert.ok(out.instagram.soft >= 30);
});

// ─── wiring ──────────────────────────────────────────────────────────
test("missing secrets: clean no-op, no fetch, no writes", async () => {
  const db = fakeDb(); let fetched = 0; const warns = [];
  const log = {...silent, warn: (m) => warns.push(m)};
  const r = await FN.daily({db, keys: FN.secrets(() => ""), fetchImpl: async () => { fetched++; }, log});
  assert.deepEqual(r, {skipped: "not_configured"});
  assert.equal(fetched, 0); assert.equal(db.store.size, 0); assert.equal(warns.length, 1);
  assert.equal(FN.secrets((s) => (s.name === "META_APP_SECRET" ? "x" : "")), null);
  const n = await FN.now({db, keys: null, fetchImpl: async () => { fetched++; }, log});
  assert.equal(n.ok, false); assert.equal(fetched, 0);
});

test("socialSyncNow: once per 10 minutes", async () => {
  const db = fakeDb(); const w = graphWorld();
  const keys = {token: TOKEN, appSecret: SECRET};
  const a = await FN.now({db, keys, fetchImpl: w.fetchImpl, nowMs: NOW, log: silent, sleep: noSleep, alert: async () => {}});
  assert.equal(a.ok, true);
  await assert.rejects(FN.now({db, keys, fetchImpl: w.fetchImpl, nowMs: NOW + 5 * 60e3, log: silent, sleep: noSleep}), (e) => e.code === "resource-exhausted");
  const c = await SYNC.claimNowSlot(db, NOW + 11 * 60e3);
  assert.equal(c.ok, true);
});

test("socialSyncNow callable is admin or Admin-section team only (2026-12-21)", async () => {
  const {adminOrTeamGate} = require("../../lib/adminGate");
  assert.throws(() => adminOrTeamGate({auth: {token: {}}}), (e) => e.code === "permission-denied");
  assert.throws(() => adminOrTeamGate({auth: {token: {teamStats: true}}}), (e) => e.code === "permission-denied");
  assert.throws(() => adminOrTeamGate({}), (e) => e.code === "unauthenticated");
  const src = require("fs").readFileSync(require.resolve("../../socialSync.js"), "utf8");
  assert.match(src, /onCall\([\s\S]*?adminOrTeamGate\(req\)/);
});

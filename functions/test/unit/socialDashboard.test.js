// socialDashboard: stored docs → the Social tab's shape (2026-12-19).
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {build, followerSeries, fromMetaAd} = require("../../socialDashboard")._internal;

const NOW = Date.parse("2026-12-19T18:00:00Z"); // Dec 19, noon CT
const base = {snapshots: [], posts: [], ads: [], state: null, daily: [], orders: [], nowMs: NOW, days: 7};

test("Instagram follower totals walk back from the newest known total using new followers per day", () => {
  // The 18th's total = the 19th's total minus new followers on the 19th (unknown here, so 0);
  // the 17th's = the 18th's minus the 18th's 5 new followers.
  const by = {"2026-12-19": {followers: 1000, metrics: {follower_count: null}}, "2026-12-18": {metrics: {follower_count: 5}}, "2026-12-17": {metrics: {follower_count: 3}}};
  const f = followerSeries("instagram", by, ["2026-12-17", "2026-12-18", "2026-12-19"]);
  assert.deepEqual(f, {"2026-12-19": 1000, "2026-12-18": 1000, "2026-12-17": 995});
});
test("Facebook uses the stored total, else page_follows", () => {
  const f = followerSeries("facebook", {"2026-12-18": {metrics: {page_follows: 40}}, "2026-12-19": {followers: 41}}, ["2026-12-18", "2026-12-19"]);
  assert.deepEqual(f, {"2026-12-18": 40, "2026-12-19": 41});
});
test("Meta ad orders: a click id or a Facebook/Instagram utm_source; other sources don't count", () => {
  assert.equal(fromMetaAd({fbc: "fb.1.x"}), true);
  assert.equal(fromMetaAd({adAttribution: {utm_source: "IG"}}), true);
  assert.equal(fromMetaAd({adAttribution: {utm_source: "facebook"}}), true);
  assert.equal(fromMetaAd({adAttribution: {utm_source: "tiktok"}}), false);
  assert.equal(fromMetaAd({}), false);
});
test("ads: campaign rows become cents per day; ad-level rows are not double counted", () => {
  const out = build({...base, ads: [
    {level: "campaign", date: "2026-12-18", id: "c1", campaignName: "Putters", spend: 12.34, clicks: 10, landingPageViews: 7, purchases: 1, purchaseValue: 80},
    {level: "ad", date: "2026-12-18", id: "a1", spend: 12.34, clicks: 10},
    {level: "campaign", date: "2026-11-01", id: "c1", spend: 99}]});
  const d = out.ads.days.find((x) => x.date === "2026-12-18");
  assert.deepEqual(d, {date: "2026-12-18", spendCents: 1234, clicks: 10, lpv: 7, purchases: 1, valueCents: 8000});
  assert.equal(out.ads.campaignDays.length, 1);
  assert.equal(out.ads.days.length, 7);
});
test("traction joins TeeBox's daily numbers, posts and Meta ad sales; a day with no digest is null, not 0", () => {
  const out = build({...base,
    daily: [{date: "2026-12-18", demand: {newUsers: 4}, supply: {newListings: 9}, money: {orders: 2}}],
    posts: [{platform: "instagram", postId: "p1", postedAt: new Date("2026-12-18T20:00:00Z"), metrics: {views: 500, reach: 300}}],
    orders: [{createdAt: new Date("2026-12-18T20:00:00Z"), fbc: "fb.1.x"}, {createdAt: new Date("2026-12-18T21:00:00Z"), fbc: "fb.1.y", livemode: false},
      {createdAt: new Date("2026-12-18T22:00:00Z"), fbc: "fb.1.z", refunded: true}]});
  const t = out.traction.find((x) => x.date === "2026-12-18");
  assert.deepEqual(t, {date: "2026-12-18", posts: 1, postViews: 500, adSpendCents: 0, signups: 4, listings: 9, sales: 2, metaSales: 1});
  assert.equal(out.traction.find((x) => x.date === "2026-12-17").signups, null);
});
test("posts map per platform and drop non-https links", () => {
  const out = build({...base, posts: [
    {platform: "facebook", postId: "f1", postedAtMs: NOW - 864e5, permalink: "javascript:alert(1)", thumbnail: "http://x", metrics: {post_media_view: 50, post_total_media_view_unique: 40, reactions_total: 6}},
    {platform: "instagram", postId: "old", postedAtMs: NOW - 30 * 864e5}]});
  assert.equal(out.posts.length, 1);
  assert.equal(out.posts[0].permalink, null);
  assert.equal(out.posts[0].thumb, null);
  assert.equal(out.posts[0].views, 50);
  assert.equal(out.posts[0].likes, 6);
});
test("platform cards: only platforms with saved data; handle from the snapshot; state times as ms", () => {
  const out = build({...base, snapshots: [{platform: "instagram", date: "2026-12-19", followers: 900, username: "teeboxmarket", metrics: {reach: 100, views: 200, total_interactions: 7}}],
    state: {lastRunAt: new Date(NOW - 6e5), lastError: {ads: {at: new Date(NOW), message: "no active ad account"}}}});
  assert.equal(out.platforms.length, 1);
  assert.equal(out.platforms[0].handle, "@teeboxmarket");
  assert.deepEqual(out.platforms[0].series.at(-1), {date: "2026-12-19", followers: 900, reach: 100, views: 200, interactions: 7});
  assert.equal(out.syncedAt, NOW - 6e5);
  assert.equal(out.lastError.ads.message, "no active ad account");
});
test("no invented days: the series covers only days with saved data", () => {
  const out = build({...base, snapshots: [{platform: "instagram", date: "2026-12-19", followers: 900, metrics: {}}, {platform: "instagram", date: "2026-12-18", metrics: {follower_count: 2}}]});
  assert.deepEqual(out.platforms[0].series.map((x) => [x.date, x.followers]), [["2026-12-18", 900], ["2026-12-19", 900]]);
});

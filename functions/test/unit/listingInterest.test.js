// functions/test/unit/listingInterest.test.js
// Watched-listing activity: price-drop watcher lookup + threshold + dedupe,
// view counting (per viewer per Chicago day, seller excluded, IP cap), the
// heating-up signal, recipient selection and the 7-day / daily caps. Pure or
// against a tiny in-memory Firestore fake — no emulator. Run: npm test
"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const core = require("../../lib/listingInterestCore");

// ── Minimal in-memory Firestore (only what lib/listingInterestCore uses) ──
function fakeDb(seed = {}) {
  const store = new Map(Object.entries(seed)); // path -> data
  const snap = (path) => ({
    id: path.split("/").pop(),
    exists: store.has(path),
    data: () => store.get(path),
    get: (k) => (store.get(path) || {})[k],
  });
  const write = (path, data, opts) => {
    const clean = JSON.parse(JSON.stringify(data, (k, v) => (v && v.__sentinel ? null : v)));
    store.set(path, opts && opts.merge ? {...(store.get(path) || {}), ...clean} : clean);
  };
  const docRef = (path) => ({
    path,
    id: path.split("/").pop(),
    collection: (c) => colRef(`${path}/${c}`),
    get: async () => snap(path),
    set: async (d, o) => write(path, d, o),
    create: async (d) => {
      if (store.has(path)) throw Object.assign(new Error("already exists"), {code: 6});
      write(path, d);
    },
  });
  const colRef = (path) => {
    let lim = Infinity;
    const api = {
      doc: (id) => docRef(`${path}/${id}`),
      limit: (n) => { lim = n; return api; },
      get: async () => {
        const depth = path.split("/").length + 1;
        const docs = [...store.keys()]
            .filter((k) => k.startsWith(path + "/") && k.split("/").length === depth)
            .slice(0, lim).map(snap);
        return {docs, size: docs.length, empty: !docs.length};
      },
    };
    return api;
  };
  const db = {
    store,
    collection: (c) => colRef(c),
    runTransaction: async (fn) => {
      const writes = [];
      const tx = {
        get: async (ref) => snap(ref.path),
        set: (ref, d, o) => { writes.push([ref.path, d, o]); },
      };
      const out = await fn(tx);
      for (const [p, d, o] of writes) write(p, d, o);
      return out;
    },
  };
  return db;
}
const FieldValue = {serverTimestamp: () => ({__sentinel: "ts"})};

// ── Kill switch ─────────────────────────────────────────────────────────
test("kill switch: only the exact string 'true' enables sends", () => {
  assert.equal(core.isEnabled({}), false);
  assert.equal(core.isEnabled({LISTING_INTEREST_EMAILS_ENABLED: "1"}), false);
  assert.equal(core.isEnabled({LISTING_INTEREST_EMAILS_ENABLED: "TRUE"}), false);
  assert.equal(core.isEnabled({LISTING_INTEREST_EMAILS_ENABLED: "true"}), true);
});

// ── Price drop ──────────────────────────────────────────────────────────
test("price drop: fires at >= 5% on an active listing, with cents + percent", () => {
  const d = core.priceDropDecision({ask: 100, status: "active"}, {ask: 95, status: "active"});
  assert.equal(d.fire, true);
  assert.equal(d.oldPriceCents, 10000);
  assert.equal(d.newPriceCents, 9500);
  assert.equal(d.percentDropped, 5);
});

test("price drop: below threshold, increases, zero/missing price and inactive listings don't fire", () => {
  const A = "active";
  assert.equal(core.priceDropDecision({ask: 99, status: A}, {ask: 98, status: A}).why, "below-threshold");
  assert.equal(core.priceDropDecision({ask: 90, status: A}, {ask: 99, status: A}).why, "not-a-drop");
  assert.equal(core.priceDropDecision({ask: 90, status: A}, {ask: 90, status: A}).why, "not-a-drop");
  assert.equal(core.priceDropDecision({ask: 0, status: A}, {ask: 50, status: A}).why, "no-price");
  assert.equal(core.priceDropDecision({status: A}, {ask: 50, status: A}).why, "no-price");
  assert.equal(core.priceDropDecision({ask: 100, status: A}, {ask: 50, status: "sold"}).why, "not-active");
  assert.equal(core.priceDropDecision({ask: 100, status: A}, {ask: 50}).why, "not-active");
  assert.equal(core.priceDropDecision(null, {ask: 50}).fire, false);
});

test("price drop: watcher lookup reads listings/{id}/watchers (the Phase 3 graph), not users/*/watchlist", async () => {
  const db = fakeDb({
    "listings/L1": {sellerId: "seller", ask: 80, status: "active"},
    "listings/L1/watchers/alice": {addedAt: 1},
    "listings/L1/watchers/bob": {addedAt: 1},
    "listings/L1/watchers/seller": {addedAt: 1},
    "listings/L2/watchers/carol": {addedAt: 1},
    "users/dave/watchlist/L1": {listingId: "L1"}, // the dead legacy shape
  });
  const uids = await core.listWatcherUids(db, "L1");
  assert.deepEqual(uids.sort(), ["alice", "bob", "seller"]);
  const r = core.selectPriceDropRecipients({watcherUids: uids, sellerId: "seller"});
  assert.deepEqual(r.sort(), ["alice", "bob"]);
});

test("price drop: dedupe id is per (listing, watcher, new price)", () => {
  const a = core.priceDropEventId("L1", "alice", 9500);
  assert.equal(a, "L1_alice_9500");
  assert.equal(core.priceDropEventId("L1", "alice", 9500), a); // down-up-down → same id
  assert.notEqual(core.priceDropEventId("L1", "alice", 9000), a); // new low → new event
  assert.notEqual(core.priceDropEventId("L1", "bob", 9500), a);
});

test("price drop: recipients are unique and never include the seller or blanks", () => {
  const r = core.selectPriceDropRecipients({watcherUids: ["a", "a", "", null, "s", "b"], sellerId: "s"});
  assert.deepEqual(r, ["a", "b"]);
});

// ── Views ───────────────────────────────────────────────────────────────
test("device id validation: random ids pass, paths / short / long / junk fail", () => {
  assert.ok(core.isValidDeviceId("3f2b8c1e-9a4d-4b7e-8c2f-1a2b3c4d5e6f"));
  assert.ok(core.isValidDeviceId("abcdefABCDEF0123"));
  assert.equal(core.isValidDeviceId("short"), false);
  assert.equal(core.isValidDeviceId("a".repeat(65)), false);
  assert.equal(core.isValidDeviceId("abc/def/ghi/jklmnop"), false);
  assert.equal(core.isValidDeviceId("abc def ghi jklmnop"), false);
  assert.equal(core.isValidDeviceId(12345678901234567), false);
  assert.equal(core.isValidListingId("a/b"), false);
  assert.equal(core.isValidListingId(""), false);
  assert.ok(core.isValidListingId("AbC123"));
});

test("Chicago day key rolls at Chicago midnight, not UTC", () => {
  // 2026-11-07T05:30Z is 23:30 on Nov 6 in Chicago (CST, UTC-6).
  assert.equal(core.chicagoDayKey(new Date("2026-11-07T05:30:00Z")), "2026-11-06");
  assert.equal(core.chicagoDayKey(new Date("2026-11-07T06:30:00Z")), "2026-11-07");
});

test("viewer hash is stable per listing-day and unlinkable across listings/days", () => {
  const h = core.viewerHash("L1", "2026-11-06", "u:alice");
  assert.equal(h, core.viewerHash("L1", "2026-11-06", "u:alice"));
  assert.notEqual(h, core.viewerHash("L2", "2026-11-06", "u:alice"));
  assert.notEqual(h, core.viewerHash("L1", "2026-11-07", "u:alice"));
  assert.ok(!h.includes("alice"));
});

const NOW = new Date("2026-11-06T18:00:00Z");
function viewDb() {
  return fakeDb({"listings/L1": {sellerId: "seller", status: "active", ask: 100}});
}

test("views: one count per viewer per listing per day; seller excluded", async () => {
  const db = viewDb();
  const v = (o) => core.recordView({db, FieldValue, listingId: "L1", now: NOW, ...o});
  assert.equal((await v({uid: "alice"})).counted, true);
  assert.equal((await v({uid: "alice"})).why, "already-counted");
  assert.equal((await v({uid: "seller"})).why, "own-listing");
  assert.equal((await v({uid: "bob"})).count, 2);
  const day = db.store.get("listings/L1/viewDays/2026-11-06");
  assert.equal(day.count, 2);
  assert.equal(day.sellerId, "seller");
  // Next Chicago day counts alice again.
  const tomorrow = await core.recordView({db, FieldValue, listingId: "L1", uid: "alice",
    now: new Date("2026-11-07T18:00:00Z")});
  assert.equal(tomorrow.count, 1);
});

test("views: anonymous device ids count, but at most 3 per IP per listing per day", async () => {
  const db = viewDb();
  const v = (deviceId, ip) => core.recordView({db, FieldValue, listingId: "L1", deviceId, ip, now: NOW});
  for (let i = 0; i < 3; i++) assert.equal((await v(`device-${i}-aaaaaaaaaaaa`, "1.2.3.4")).counted, true);
  assert.equal((await v("device-3-aaaaaaaaaaaa", "1.2.3.4")).why, "ip-cap");
  assert.equal((await v("device-3-aaaaaaaaaaaa", "5.6.7.8")).counted, true);
  assert.equal((await v("bad", "5.6.7.8")).why, "no-viewer");
  assert.equal(db.store.get("listings/L1/viewDays/2026-11-06").anonCount, 4);
  // No raw IP or device id is stored anywhere.
  const dump = JSON.stringify([...db.store.entries()]);
  assert.ok(!dump.includes("1.2.3.4") && !dump.includes("device-0"));
});

test("views: crossing the threshold writes the views heat event exactly once per day", async () => {
  const db = viewDb();
  let crossings = 0;
  for (let i = 0; i < core.HEAT_VIEWS_THRESHOLD + 3; i++) {
    const r = await core.recordView({db, FieldValue, listingId: "L1", uid: `u${i}`, now: NOW});
    if (r.crossed) crossings += 1;
  }
  assert.equal(crossings, 1);
  const evt = db.store.get("listingInterestEvents/L1_views_2026-11-06");
  assert.equal(evt.reason, "views");
  assert.equal(evt.viewsToday, core.HEAT_VIEWS_THRESHOLD);
});

test("views: a missing listing is not counted", async () => {
  const r = await core.recordView({db: fakeDb(), FieldValue, listingId: "nope", uid: "a", now: NOW});
  assert.equal(r.why, "listing-gone");
});

// ── Heating up ──────────────────────────────────────────────────────────
test("heat signal: watcher reason needs >= 2 watchers; views reason needs the threshold + a watcher", () => {
  const listing = {status: "active"};
  assert.equal(core.heatSignalDecision({reason: "watcher", listing, watcherCount: 1}).why, "too-few-watchers");
  assert.equal(core.heatSignalDecision({reason: "watcher", listing, watcherCount: 2}).fire, true);
  assert.equal(core.heatSignalDecision({reason: "views", listing, watcherCount: 1, viewsToday: 9}).why, "below-view-threshold");
  assert.equal(core.heatSignalDecision({reason: "views", listing, watcherCount: 0, viewsToday: 10}).why, "no-watchers");
  assert.equal(core.heatSignalDecision({reason: "views", listing, watcherCount: 1, viewsToday: 10}).fire, true);
  assert.equal(core.heatSignalDecision({reason: "watcher", listing: {status: "sold"}, watcherCount: 5}).why, "not-active");
  assert.equal(core.heatSignalDecision({reason: "watcher", listing: null, watcherCount: 5}).why, "listing-gone");
  assert.equal(core.heatSignalDecision({reason: "other", listing, watcherCount: 5}).fire, false);
});

test("heat recipients: every OTHER watcher — never the seller, never the new liker", () => {
  const r = core.selectHeatRecipients({
    watcherUids: ["alice", "bob", "seller", "newbie", "bob"],
    sellerId: "seller", triggerUid: "newbie",
  });
  assert.deepEqual(r, ["alice", "bob"]);
  // views signal has no trigger user
  assert.deepEqual(core.selectHeatRecipients({watcherUids: ["a", "s"], sellerId: "s", triggerUid: null}), ["a"]);
});

test("heat display: watchers shown only at >= 2, views only at >= 5", () => {
  assert.deepEqual(core.heatDisplayCounts({watcherCount: 1, viewsToday: 4}), {watchers: null, views: null});
  assert.deepEqual(core.heatDisplayCounts({watcherCount: 2, viewsToday: 5}), {watchers: 2, views: 5});
});

test("heat event ids: per (listing, liker, day) for likes; per (listing, day) for views", () => {
  assert.equal(core.heatEventId({listingId: "L", reason: "watcher", dayKey: "2026-11-06", triggerUid: "u"}), "L_w_u_2026-11-06");
  assert.equal(core.heatEventId({listingId: "L", reason: "views", dayKey: "2026-11-06"}), "L_views_2026-11-06");
});

test("caps (pure): daily cap blocks; pair cooldown is 7 days", () => {
  const now = Date.UTC(2026, 10, 6);
  const day = 24 * 3600 * 1000;
  assert.equal(core.capDecision({pairLastAtMs: 0, dayClaimed: false, nowMs: now}).allowed, true);
  assert.equal(core.capDecision({pairLastAtMs: 0, dayClaimed: true, nowMs: now}).why, "daily-cap");
  assert.equal(core.capDecision({pairLastAtMs: now - 6 * day, dayClaimed: false, nowMs: now}).why, "pair-cooldown");
  assert.equal(core.capDecision({pairLastAtMs: now - 7 * day, dayClaimed: false, nowMs: now}).allowed, true);
});

test("caps (claimed): one per watcher per day across listings, one per (listing, watcher) per 7 days", async () => {
  const db = fakeDb();
  const day = 24 * 3600 * 1000;
  const t0 = Date.UTC(2026, 10, 6, 18);
  const claim = (listingId, uid, dayKey, nowMs) => core.claimHeatCaps({db, listingId, uid, dayKey, nowMs});
  assert.equal((await claim("L1", "alice", "2026-11-06", t0)).allowed, true);
  // same day, different listing → daily cap
  assert.equal((await claim("L2", "alice", "2026-11-06", t0 + 1000)).why, "daily-cap");
  // other watcher unaffected
  assert.equal((await claim("L1", "bob", "2026-11-06", t0)).allowed, true);
  // next day, same listing → still inside 7-day pair cooldown
  assert.equal((await claim("L1", "alice", "2026-11-07", t0 + day)).why, "pair-cooldown");
  // next day, different listing → allowed
  assert.equal((await claim("L2", "alice", "2026-11-07", t0 + day)).allowed, true);
  // 7 days later, original listing → allowed again
  assert.equal((await claim("L1", "alice", "2026-11-13", t0 + 7 * day)).allowed, true);
  // cap docs carry a TTL field
  assert.ok(db.store.get("listingInterestCaps/pair_L1_alice").expireAt);
});

const built = require("node:path").join(__dirname, "..", "..", "emails-build", "lifecycle", "InterestHeatingUp.js");
test("InterestHeatingUp: subject <= 50 chars, body hides low counts, no emoji",
    {skip: !require("node:fs").existsSync(built) && "run `npm run build:emails` first"},
    async () => {
      const Tpl = require(built);
      const {render} = require("@react-email/render");
      const listing = {id: "L1", title: "Driver", priceCents: 24900, imageUrl: "https://x/y.jpg"};
      assert.equal(Tpl.subject({listing, counts: {watchers: 3}}), "3 golfers are watching Driver");
      assert.match(Tpl.subject({listing, counts: {watchers: null}}), /^Interest is heating up/);
      const longTitle = {title: "Scotty Cameron Special Select Newport 2 Putter 34in"};
      assert.ok(Tpl.subject({listing: longTitle, counts: {watchers: 3}}).length <= 50);
      const html = await render(Tpl({user: {uid: "u1"}, listing, counts: {watchers: 3, views: 12}}));
      assert.match(html, /3 golfers are watching/);
      assert.match(html, /12 views today/);
      assert.match(html, /\$249/);
      assert.match(html, /listing\/L1/);
      assert.match(html, /unsubscribe/i);
      const low = await render(Tpl({user: {uid: "u1"}, listing, counts: {watchers: null, views: null}}));
      assert.doesNotMatch(low, /golfers are watching|views today/);
      assert.doesNotMatch(html, /\p{Extended_Pictographic}/u);
    });

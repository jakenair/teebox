"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../../lib/baygolfSync");
const BG = "lH4T9H5Ox2ep4mEMmMsSC40f5HS2";
const LEDGER = "bulkUploads/admin_baygolf_ebay_20261208/rows";
const ts = (m) => ({toMillis: () => m, _ms: m});
const SENT = {ts: {__ts: 1}, del: {__del: 1}};
const FieldValue = {serverTimestamp: () => SENT.ts, delete: () => SENT.del, increment: (n) => ({__inc: n})};

function fakeDb(now) {
  const store = new Map();
  const apply = (cur, patch) => { const o = {...(cur || {})}; for (const [k, v] of Object.entries(patch)) {
    if (v === SENT.del) delete o[k]; else if (v === SENT.ts) o[k] = ts(now); else if (v && v.__inc) o[k] = (o[k] || 0) + v.__inc;
    else if (v && typeof v === "object" && !v.toMillis && !Array.isArray(v)) o[k] = apply({}, v); else o[k] = v; } return o; };
  const snapOf = (p) => ({id: p.split("/").pop(), exists: store.has(p), ref: ref(p), data: () => store.get(p), get: (k) => (store.get(p) || {})[k]});
  function ref(p) { return {path: p, id: p.split("/").pop(), get: async () => snapOf(p), set: async (d, o) => store.set(p, apply(o && o.merge ? store.get(p) : {}, d)),
    update: async (d) => store.set(p, apply(store.get(p), d))}; }
  const q = (c, f = [], lim = Infinity) => ({where: (a, op, v) => q(c, [...f, [a, op, v]], lim), limit: (n) => q(c, f, n),
    get: async () => { let docs = [...store.keys()].filter((k) => k.startsWith(c + "/") && k.split("/").length === c.split("/").length + 1).map(snapOf);
      for (const [a, op, v] of f) docs = docs.filter((d) => { const x = a.split(".").reduce((o, k) => (o || {})[k], d.data());
        return op === "==" ? x === v : op === "in" ? v.includes(x) : op === ">=" ? (x && x.toMillis ? x.toMillis() : 0) >= +v : false; });
      docs = docs.slice(0, lim); return {docs, empty: !docs.length, size: docs.length}; },
    add: async (d) => { const p = `${c}/a${store.size}`; store.set(p, apply({}, d)); return ref(p); }});
  return {store, collection: (c) => q(c), doc: ref,
    runTransaction: async (fn) => fn({get: (r) => r.get(), update: (r, d) => store.set(r.path, apply(store.get(r.path), d))})};
}
const NOW = Date.parse("2026-12-10T15:00:00Z");
function world() {
  const db = fakeDb(NOW);
  const L = (id, o) => db.store.set("listings/" + id, {sellerId: BG, status: "active", ask: 20, publishedAt: ts(NOW - 30 * 864e5), createdAt: ts(1), ...o});
  L("hotWatched", {ebaySourceItemId: "100000000001", publishedAt: ts(NOW - 864e5), watchlistCount: 2});
  L("hotPricey", {ebaySourceItemId: "100000000002", ask: 120});
  L("cold", {ebaySourceItemId: "100000000003"});
  L("gone", {ebaySourceItemId: "100000000004"});
  L("goneMidPay", {ebaySourceItemId: "100000000005", status: "pending", pendingPaymentIntentId: "pi_1", pendingUntil: ts(NOW + 6e5)});
  L("priceUp", {ebaySourceItemId: "100000000006", ask: 19.25});
  L("ebayDropped", {ebaySourceItemId: "100000000007", ask: 30});
  L("samePrice", {ebaySourceItemId: "100000000008", ask: 21});
  L("mattOwn", {});
  db.store.set("listings/other", {sellerId: "x", status: "active", ebaySourceItemId: "100000000009"});
  db.store.set(`${LEDGER}/100000000004`, {item: "100000000004", listingId: "gone", stage: "live"});
  return db;
}
const EBAY = {"100000000004": {state: "gone", why: "sold out"}, "100000000005": {state: "gone", why: "HTTP 404"}, "100000000006": {state: "ok", why: "IN_STOCK", priceCents: 2525},
  "100000000002": {state: "ok", why: "IN_STOCK", priceCents: 13300}, "100000000007": {state: "ok", why: "IN_STOCK", priceCents: 2750}};
const checker = (calls) => async (id) => { calls.push(id); return EBAY[id] || {state: "ok", why: "IN_STOCK", priceCents: 2100}; };

test("first pass: only Bay Golf imports, gone -> removed + ledger + log, mid-payment kept, price change only reported", async () => {
  const db = world(); const calls = [];
  const r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW});
  assert.equal(r.live, 8); assert.equal(r.checked, 8); assert.ok(!calls.includes("100000000009"), "other seller never checked");
  assert.deepEqual(r.removed.map((x) => x.listingId), ["gone"]);
  const g = db.store.get("listings/gone"); assert.deepEqual([g.status, g.removedReason, g.ebayGone.via], ["removed", "seller_sold_elsewhere", "sync"]);
  assert.equal(db.store.get(`${LEDGER}/100000000004`).stage, "removed");
  assert.deepEqual(r.skippedMidCheckout.map((x) => x.listingId), ["goneMidPay"]); assert.equal(db.store.get("listings/goneMidPay").status, "pending");
  // Only "eBay is now cheaper than TeeBox" is flagged; TeeBox under eBay (the undercut) or equal to it is not.
  assert.deepEqual(r.priceChanges.map((p) => p.listingId), ["ebayDropped"]);
  const pc = r.priceChanges[0]; assert.deepEqual([pc.ebay, pc.teebox, pc.suggested], [27.5, 30, 26.5]);
  assert.equal(db.store.get("baygolfEbaySync/priceUp").priceFlag, undefined, "TeeBox cheaper than eBay: no flag");
  assert.equal(db.store.get("baygolfEbaySync/samePrice").priceFlag, undefined, "same price: no flag");
  assert.equal(db.store.get("listings/ebayDropped").ask, 30, "price never changed by the sync");
  assert.equal(db.store.get(`baygolfEbaySync/_budget_2026-12-10`).calls, 8);
});

test("cadence: hot again after 3 h, the rest only after 12 h; errors retried next run", async () => {
  const db = world(); const calls = [];
  await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW});
  calls.length = 0;
  let r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW + 3.5 * 3600e3});
  assert.deepEqual(calls.sort(), ["100000000001", "100000000002", "100000000005"], "hot only (watched, $120, in checkout); new-on-TeeBox alone is not hot");
  calls.length = 0; r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW + 11 * 3600e3});
  assert.ok(!calls.includes("100000000003"), "cold not yet at 11 h");
  calls.length = 0; r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW + 12 * 3600e3 - 60e3});
  assert.ok(calls.includes("100000000003") && calls.includes("100000000006"), "cold on the 12th hourly run, even a minute short of 12 h");
  const db2 = world(); const c2 = [];
  await S.runSync({db: db2, FieldValue, checkItem: async (id) => { c2.push(id); return {state: "error", why: "timeout"}; }, now: () => NOW});
  c2.length = 0; await S.runSync({db: db2, FieldValue, checkItem: async (id) => { c2.push(id); return {state: "ok"}; }, now: () => NOW + 60e3});
  assert.equal(c2.length, 8, "errored items are due again on the next run");
});

test("caps and off switch", async () => {
  let db = world(); let calls = [];
  let r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW}, {perRun: 2});
  assert.equal(r.checked, 2); assert.match(r.stoppedBy, /per-run cap 2/);
  db = world(); db.store.set("baygolfEbaySync/_budget_2026-12-10", {calls: S.DAILY_CAP - 1}); calls = [];
  r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW});
  assert.equal(r.checked, 1); assert.match(r.stoppedBy, new RegExp("daily cap " + S.DAILY_CAP + " reached"));
  db = world(); db.store.set("opsFlags/baygolfEbaySync", {enabled: false}); calls = [];
  r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW});
  assert.equal(calls.length, 0); assert.match(r.stoppedBy, /disabled/);
  db = world(); calls = [];
  r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW}, {write: false});
  assert.equal(db.store.get("listings/gone").status, "active", "dry run writes nothing"); assert.equal(r.removed[0].result, "would remove");
});

test("a freshly published, cheap, unwatched import is NOT hot (bulk import must not flood the budget)", () => {
  assert.equal(S.isHot({ask: 19.25, publishedAt: ts(NOW), status: "active"}), false);
  assert.equal(S.isHot({ask: 75, status: "active"}), true);
});

// ── 2026-12-14: more than one shop ──
const {EBAY_SELLERS} = require("../../lib/ebaySource");
const E = require("../../lib/ebayBrowse");
const {_hourly: hourly} = require("../../baygolfEbaySync.js");
const GIM = EBAY_SELLERS[1];
const gim = (db, id, item, o) => db.store.set("listings/" + id, {sellerId: GIM.uid, status: "active", ask: 20, ebaySourceItemId: item, createdAt: ts(1), ...o});
const ok = async () => ({state: "ok", why: "IN_STOCK", priceCents: 2100});
const many = (bg, gm, o = {}) => { const db = fakeDb(NOW);
  for (let i = 0; i < bg; i++) db.store.set("listings/b" + i, {sellerId: BG, status: "active", ask: 20, ebaySourceItemId: String(1e11 + i), ...o});
  for (let i = 0; i < gm; i++) gim(db, "g" + i, String(2e11 + i), o); return db; };

test("both shops in one run: each removal goes to its own ledger, log row and daily summary section", async () => {
  const db = world(); gim(db, "gGone", "200000000001"); gim(db, "gOk", "200000000002"); gim(db, "gOwn", undefined);
  db.store.set(`${GIM.ledger}/200000000001`, {item: "200000000001", listingId: "gGone", stage: "live"});
  const r = await S.runSync({db, FieldValue, now: () => NOW, checkItem: async (id) => id === "200000000001" ? {state: "gone", why: "ended x"} : (EBAY[id] || ok())});
  assert.equal(r.sellers.baygolf.live, 8); assert.equal(r.sellers.gimmie609.live, 2, "his hand-made listing is not an import");
  assert.deepEqual(r.removed.map((x) => [x.seller, x.listingId]).sort(), [["baygolf", "gone"], ["gimmie609", "gGone"]]);
  assert.equal(db.store.get("listings/gGone").removedReason, "seller_sold_elsewhere");
  assert.equal(db.store.get(`${GIM.ledger}/200000000001`).stage, "removed");
  assert.equal(db.store.get(`${LEDGER}/100000000004`).stage, "removed");
  db.store.set("baygolfEbaySyncLog/old", {at: ts(NOW - 36e5), action: "removed", itemId: "9", title: "before 12-14", why: "ended"});
  const sum = await S.dailySummary(db, NOW);
  assert.equal(sum["Bay Golf"].removed.length, 2, "older log rows carry no shop and count as Bay Golf");
  assert.equal(sum["It's a Gimmie 609"].removed.length, 1); assert.match(sum["It's a Gimmie 609"].removed[0], /^200000000001 /);
  assert.equal(sum["Bay Golf"].checked, 8); assert.equal(sum["It's a Gimmie 609"].checked, 2);
  assert.equal(sum["Bay Golf"].ebayNowCheaperThanTeeBox.length, 1); assert.equal(sum["It's a Gimmie 609"].ebayNowCheaperThanTeeBox.length, 0);
});

test("ended on eBay without a sale is removed exactly like a sold one (real single-item check, pretend eBay)", async () => {
  const past = new Date(Date.now() - 36e5).toISOString(); const future = new Date(Date.now() + 864e5).toISOString();
  const stock = (n, st = "IN_STOCK") => ({price: {value: "21.00"}, estimatedAvailabilities: [{estimatedAvailabilityStatus: st, estimatedRemainingQuantity: n}]});
  const ebay = {
    "200000000001": [200, {...stock(1), itemEndDate: past}], // ended, never sold: eBay still says 1 in stock
    "200000000002": [200, stock(0, "OUT_OF_STOCK")], // sold
    "200000000003": [404, {}], // deleted
    "200000000004": [200, {...stock(1), itemEndDate: future}], // still running
  };
  const fetchImpl = async (url) => { if (url.includes("oauth2/token")) return {ok: true, status: 200, json: async () => ({access_token: "t", expires_in: 7200})};
    const [status, body] = ebay[url.split("legacy_item_id=")[1]]; return {ok: status === 200, status, json: async () => body}; };
  E._reset();
  for (const uid of [BG, GIM.uid]) {
    const db = fakeDb(NOW); for (const id of Object.keys(ebay)) gim(db, "x" + id.slice(-1), id, {sellerId: uid});
    const r = await S.runSync({db, FieldValue, now: () => NOW, checkItem: (id) => E.checkItem(id, {appId: "a", certId: "bbbb", fetchImpl})});
    const g = (n) => db.store.get("listings/x" + n);
    for (const n of [1, 2, 3]) assert.deepEqual([g(n).status, g(n).removedReason], ["removed", "seller_sold_elsewhere"], `item ${n}`);
    assert.equal(g(4).status, "active"); assert.equal(r.removed.length, 3); assert.match(g(1).ebayGone.why, /^ended /);
    assert.deepEqual(S.alertsFor(r), [], "routine removals never alert at once");
  }
});

test("fairness: a small run is shared, hot goes first, and one shop can't eat the other's calls for the day", async () => {
  let r = await S.runSync({db: many(300, 30), FieldValue, checkItem: ok, now: () => NOW}, {perRun: 20});
  assert.deepEqual([r.sellers.baygolf.checked, r.sellers.gimmie609.checked], [10, 10]);
  let db = many(50, 50); db.store.get("listings/b49").ask = 90; const order = [];
  await S.runSync({db, FieldValue, now: () => NOW, checkItem: async (id) => { order.push(id); return ok(); }}, {perRun: 3});
  assert.equal(order[0], String(1e11 + 49), "hot first");
  // Bay Golf is huge and Gimmie's 30 were all just checked: their calls for the rest of today stay reserved.
  db = many(400, 30); for (let i = 0; i < 30; i++) db.store.set("baygolfEbaySync/g" + i, {lastCheckedAt: ts(NOW)});
  r = await S.runSync({db, FieldValue, checkItem: ok, now: () => NOW}, {perRun: 1000, dailyCap: 200});
  const keep = S.reserveFor(0, 30, NOW, 200, 2); assert.ok(keep > 0);
  assert.equal(r.sellers.baygolf.checked, 200 - keep); assert.match(r.stoppedBy, /kept for the other shop/);
  // With no Gimmie listings nothing is reserved: Bay Golf alone can use the whole cap, as before.
  r = await S.runSync({db: many(400, 0), FieldValue, checkItem: ok, now: () => NOW}, {perRun: 1000, dailyCap: 200});
  assert.equal(r.sellers.baygolf.checked, 200);
});

test("pausing one shop leaves the other running", async () => {
  const db = many(3, 3); db.store.set("opsFlags/baygolfEbaySync", {pausedSellers: ["gimmie609"]});
  const r = await S.runSync({db, FieldValue, checkItem: ok, now: () => NOW});
  assert.deepEqual([r.sellers.baygolf.checked, r.sellers.gimmie609.checked, r.sellers.gimmie609.paused], [3, 0, true]);
});

test("a dead eBay or an overlong run stops early instead of working through the list", async () => {
  let r = await S.runSync({db: many(60, 0), FieldValue, checkItem: async () => ({state: "error", why: "HTTP 503"}), now: () => NOW});
  assert.equal(r.checked, 10); assert.match(r.stoppedBy, /errors in a row/);
  let t = 0; r = await S.runSync({db: many(60, 0), FieldValue, checkItem: async () => { t += 60e3; return ok(); }, now: () => NOW, clock: () => t});
  assert.ok(r.checked < 10); assert.match(r.stoppedBy, /out of time/);
});

test("alerts: only real failures, and the daily-cap one once a day", async () => {
  const base = {errors: [], removed: [{}, {}], skippedMidCheckout: [], priceChanges: [{}]};
  const err = (n, why) => Array.from({length: n}, () => ({why}));
  assert.deepEqual(S.alertsFor(base), []);
  assert.deepEqual(S.alertsFor({...base, errors: err(9, "timeout after 8000 ms")}), []);
  assert.deepEqual(S.alertsFor({...base, errors: err(1, "eBay token rejected (401)")}), [], "one rejected token renews itself");
  assert.match(S.alertsFor({...base, errors: err(10, "HTTP 503")})[0].title, /10 eBay errors/);
  assert.match(S.alertsFor({...base, errors: err(10, "eBay token HTTP 401")})[0].title, /sign-in/);
  assert.match(S.alertsFor({...base, skippedMidCheckout: [{seller: "baygolf", itemId: "1", title: "t", why: "ended"}]})[0].title, /while a buyer is paying/);
  const db = many(5, 0); const day = S.dayKey(NOW); db.store.set(`baygolfEbaySync/_budget_${day}`, {calls: S.DAILY_CAP});
  const first = await S.runSync({db, FieldValue, checkItem: ok, now: () => NOW}); const second = await S.runSync({db, FieldValue, checkItem: ok, now: () => NOW + 36e5});
  assert.match(S.alertsFor(first)[0].title, /cap reached/); assert.deepEqual(S.alertsFor(second), []);
});

test("hourly run: removals reach the 8 AM summary only; a run that fails outright alerts and still fails", async () => {
  const log = {info() {}}; const at8 = Date.parse("2026-12-10T14:05:00Z"); // 8:05 AM Chicago
  const run = async (db, now, checkItem) => { const sent = []; let threw = null;
    try { await hourly({S, db, FieldValue, checkItem, log, now: () => now, alert: async (sev, title, d) => sent.push([sev, title, d])}); } catch (e) { threw = e; }
    return {sent, threw}; };
  const gone = async (id) => id === "100000000004" ? {state: "gone", why: "ended x"} : ok();
  assert.deepEqual((await run(world(), at8 + 36e5, gone)).sent, []);
  const r = await run(world(), at8, gone);
  assert.deepEqual(r.sent.map((s) => s.slice(0, 2)), [["info", "eBay sync: daily summary"]]); assert.equal(r.sent[0][2]["Bay Golf"].removed.length, 1);
  const bad = world(); const real = bad.collection; bad.collection = (c) => { if (c === "listings") throw new Error("boom"); return real(c); };
  const f = await run(bad, at8 + 36e5, ok);
  assert.deepEqual(f.sent.map((s) => s.slice(0, 2)), [["warn", "eBay sync: the hourly run failed"]]); assert.equal(f.threw.message, "boom");
});

// 2026-12-24 (founder): a shop that would lose more than 25 listings in one run is paused, nothing is removed.
function manyGone(n) {
  const db = fakeDb(NOW);
  for (let i = 0; i < n; i++) db.store.set("listings/g" + i, {sellerId: BG, status: "active", ask: 20, title: "Club " + i, ebaySourceItemId: String(200000000000 + i), publishedAt: ts(NOW - 30 * 864e5), createdAt: ts(1)});
  db.store.set("listings/fine", {sellerId: BG, status: "active", ask: 20, ebaySourceItemId: "300000000001", publishedAt: ts(NOW - 30 * 864e5), createdAt: ts(1)});
  return db;
}
const goneChecker = async (id) => (id.startsWith("2") ? {state: "gone", why: "ended 2026-12-22T17:08:00.000Z"} : {state: "ok", why: "IN_STOCK", priceCents: 2100});

test("brake: 26 ended in one run -> shop paused, alert, nothing removed, items stay due", async () => {
  const db = manyGone(26);
  const r = await S.runSync({db, FieldValue, checkItem: goneChecker, now: () => NOW});
  assert.equal(r.removed.length, 0);
  assert.deepEqual(r.braked.map((b) => [b.seller, b.count]), [["baygolf", 26]]);
  for (let i = 0; i < 26; i++) assert.equal(db.store.get("listings/g" + i).status, "active");
  assert.equal(db.store.get("baygolfEbaySync/g0"), undefined, "not stamped: checked again once unpaused");
  assert.ok(db.store.get("baygolfEbaySync/fine").lastCheckedAt, "healthy items are still stamped");
  const flag = db.store.get("opsFlags/baygolfEbaySync"); assert.deepEqual(flag.pausedSellers, ["baygolf"]); assert.equal(flag.brake.baygolf.count, 26);
  const a = S.alertsFor(r); assert.equal(a.length, 1); assert.match(a[0].title, /PAUSED for baygolf: 26 listings/);
  // the next run leaves the paused shop alone
  const calls = []; const r2 = await S.runSync({db, FieldValue, checkItem: async (id) => { calls.push(id); return goneChecker(id); }, now: () => NOW + 3600e3});
  assert.equal(calls.length, 0); assert.equal(r2.sellers.baygolf.paused, true); assert.equal(db.store.get("listings/g3").status, "active");
});

test("brake: 25 ended in one run is under the limit -> removed as before", async () => {
  const db = manyGone(25);
  const r = await S.runSync({db, FieldValue, checkItem: goneChecker, now: () => NOW});
  assert.equal(r.removed.length, 25); assert.equal(r.braked.length, 0);
  assert.equal(db.store.get("listings/g24").status, "removed"); assert.equal(db.store.get("baygolfEbaySync/g24").lastState, "gone");
  assert.equal(db.store.get("opsFlags/baygolfEbaySync"), undefined);
});

test("brake: a dry run reports the brake and writes nothing", async () => {
  const db = manyGone(30);
  const r = await S.runSync({db, FieldValue, checkItem: goneChecker, now: () => NOW}, {write: false});
  assert.equal(r.braked[0].count, 30); assert.equal(db.store.get("opsFlags/baygolfEbaySync"), undefined);
});

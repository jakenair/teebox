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

test("cadence: hot again after 3 h, the rest only after 24 h; errors retried next run", async () => {
  const db = world(); const calls = [];
  await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW});
  calls.length = 0;
  let r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW + 3.5 * 3600e3});
  assert.deepEqual(calls.sort(), ["100000000001", "100000000002", "100000000005"], "hot only (watched, $120, in checkout); new-on-TeeBox alone is not hot");
  calls.length = 0; r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW + 25 * 3600e3});
  assert.ok(calls.includes("100000000003") && calls.includes("100000000006"), "cold after a day");
  const db2 = world(); const c2 = [];
  await S.runSync({db: db2, FieldValue, checkItem: async (id) => { c2.push(id); return {state: "error", why: "timeout"}; }, now: () => NOW});
  c2.length = 0; await S.runSync({db: db2, FieldValue, checkItem: async (id) => { c2.push(id); return {state: "ok"}; }, now: () => NOW + 60e3});
  assert.equal(c2.length, 8, "errored items are due again on the next run");
});

test("caps and off switch", async () => {
  let db = world(); let calls = [];
  let r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW}, {perRun: 2});
  assert.equal(r.checked, 2); assert.match(r.stoppedBy, /per-run cap 2/);
  db = world(); db.store.set("baygolfEbaySync/_budget_2026-12-10", {calls: 2299}); calls = [];
  r = await S.runSync({db, FieldValue, checkItem: checker(calls), now: () => NOW});
  assert.equal(r.checked, 1); assert.match(r.stoppedBy, /daily cap 2300/);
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

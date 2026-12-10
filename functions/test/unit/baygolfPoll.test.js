"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("../../lib/baygolfPoll");
const E = require("../../lib/ebaySeller");
const BG = "lH4T9H5Ox2ep4mEMmMsSC40f5HS2";
const LEDGER = "bulkUploads/admin_baygolf_ebay_20261208/rows";
const ts = (m) => ({toMillis: () => m, _ms: m});
const SENT = {ts: {__ts: 1}, del: {__del: 1}};
const FieldValue = {serverTimestamp: () => SENT.ts, delete: () => SENT.del, increment: (n) => ({__inc: n})};

function fakeDb(now) {
  const store = new Map();
  const apply = (cur, patch, deep) => { const o = {...(cur || {})}; for (const [k, v] of Object.entries(patch)) {
    if (v === SENT.del) delete o[k]; else if (v === SENT.ts) o[k] = ts(now); else if (v && v.__inc) o[k] = (o[k] || 0) + v.__inc;
    else if (deep && v && typeof v === "object" && !v.toMillis && !Array.isArray(v)) o[k] = apply(o[k], v, true); else o[k] = v; } return o; };
  const snapOf = (p) => ({id: p.split("/").pop(), exists: store.has(p), ref: ref(p), data: () => store.get(p)});
  function ref(p) { return {path: p, id: p.split("/").pop(), get: async () => snapOf(p),
    set: async (d, o) => store.set(p, apply(o && o.merge ? store.get(p) : {}, d, !!(o && o.merge))),
    update: async (d) => { if (!store.has(p)) throw new Error("NOT_FOUND " + p); store.set(p, apply(store.get(p), d, false)); }}; }
  const q = (c, f = [], lim = Infinity) => ({where: (a, op, v) => q(c, [...f, [a, op, v]], lim), limit: (n) => q(c, f, n),
    get: async () => { let docs = [...store.keys()].filter((k) => k.startsWith(c + "/") && k.split("/").length === c.split("/").length + 1).map(snapOf);
      for (const [a, op, v] of f) docs = docs.filter((d) => { const x = a.split(".").reduce((o, k) => (o || {})[k], d.data());
        return op === "==" ? x === v : op === "in" ? v.includes(x) : op === ">=" ? (x && x.toMillis ? x.toMillis() : 0) >= +v : false; });
      docs = docs.slice(0, lim); return {docs, empty: !docs.length, size: docs.length}; },
    add: async (d) => { const p = `${c}/a${store.size}`; store.set(p, apply({}, d)); return ref(p); }});
  return {store, collection: (c) => q(c), doc: ref,
    runTransaction: async (fn) => fn({get: (r) => r.get(), update: (r, d) => store.set(r.path, apply(store.get(r.path), d))})};
}

const NOW = Date.parse("2026-12-11T15:00:00Z"); // 9 AM CT
const id = (n) => String(200000000000 + n);
/** 30 live imports (1..30), one of Matt's own listings, one other seller. Connected + verified, dry mode. */
function world(o = {}) {
  const db = fakeDb(NOW);
  for (let n = 1; n <= 30; n++) db.store.set("listings/L" + n, {sellerId: BG, status: "active", ask: 20, title: "Club " + n, ebaySourceItemId: id(n)});
  db.store.set("listings/mattOwn", {sellerId: BG, status: "active", title: "own"});
  db.store.set("listings/other", {sellerId: "x", status: "active", ebaySourceItemId: id(1)});
  db.store.set(`${LEDGER}/${id(1)}`, {listingId: "L1", stage: "live"});
  db.store.set(P.CONN, {connected: true, verified: true, ...(o.conn || {})});
  db.store.set(P.POLL, {lastTo: NOW - 10 * 60e3, lastSweepDay: "2026-12-11", ...(o.poll || {})});
  if (o.ctl) db.store.set(P.CTL, o.ctl);
  return db;
}
const active = (skip = [], zero = []) => ({calls: 1, total: 30, items: Array.from({length: 30}, (_, i) => i + 1).filter((n) => !skip.includes(n)).map((n) => ({id: id(n), qty: zero.includes(n) ? 0 : 1}))});
function deps(db, {ended = [], gone = [], act = active(), calls = {}} = {}) {
  calls.browse = []; calls.windows = []; calls.sweeps = 0;
  return {db, FieldValue, now: () => NOW,
    seller: {endedBetween: async (a, b) => { calls.windows.push([a, b]); return {items: ended.map((n) => ({id: id(n), qty: null})), calls: 1}; }, allActive: async () => { calls.sweeps++; return act; }},
    checkItem: async (x) => { calls.browse.push(x); return gone.map(id).includes(x) ? {state: "gone", why: "sold out"} : {state: "ok", why: "IN_STOCK", priceCents: 2100}; }};
}

test("dry run (default): ended + confirmed gone is only logged, nothing removed; window overlaps the last run", async () => {
  const db = world(); const calls = {};
  const r = await P.runPoll(deps(db, {ended: [1, 2, 999], gone: [1], calls}));
  assert.equal(r.mode, "dry");
  assert.deepEqual(calls.windows[0], [NOW - 15 * 60e3, NOW], "5-minute overlap with the previous run");
  assert.deepEqual(calls.browse.sort(), [id(1), id(2)], "only OUR live imports get a second opinion (999 is not ours)");
  assert.deepEqual(r.wouldRemove.map((x) => x.listingId), ["L1"]);
  assert.equal(db.store.get("listings/L1").status, "active", "dry run removes nothing");
  assert.equal(db.store.get(`${P.PLOG}/would_${id(1)}`).action, "would-remove");
  assert.deepEqual(r.unconfirmed.map((x) => x.listingId), ["L2"], "feed says ended, public check says for sale: wait");
  assert.equal(db.store.get(P.POLL).unconfirmed[id(2)], 1);
  assert.equal(db.store.get(P.POLL).lastTo, NOW);
  assert.equal(calls.sweeps, 0, "sweep already done today");
});

test("live: removed exactly like the sync (seller_sold_elsewhere, ledger, log); never mid-payment; other sellers untouched", async () => {
  const db = world({ctl: {mode: "live"}});
  db.store.set("listings/L3", {...db.store.get("listings/L3"), status: "pending", pendingPaymentIntentId: "pi_1", pendingUntil: ts(NOW + 6e5)});
  const r = await P.runPoll(deps(db, {ended: [1, 3], gone: [1, 3]}));
  const l = db.store.get("listings/L1");
  assert.deepEqual([l.status, l.removedReason, l.ebayGone.via], ["removed", "seller_sold_elsewhere", "poll"]);
  assert.equal(db.store.get(`${LEDGER}/${id(1)}`).stage, "removed");
  assert.deepEqual(r.removed.map((x) => x.listingId), ["L1"]);
  assert.deepEqual(r.midCheckout.map((x) => x.listingId), ["L3"]); assert.equal(db.store.get("listings/L3").status, "pending");
  assert.equal(db.store.get("listings/other").status, "active", "another seller's listing with the same number is never touched");
  assert.ok([...db.store.values()].some((v) => v.action === "removed" && v.via === "poll"), "written to the shared sync log");
});

test("disagreement clears when the public check catches up; alerts once after an hour", async () => {
  const db = world({ctl: {mode: "live"}, poll: {unconfirmed: {[id(2)]: 5, [id(4)]: 2}}});
  const r = await P.runPoll(deps(db, {ended: [], gone: [4]}));
  assert.deepEqual(r.removed.map((x) => x.listingId), ["L4"], "re-checked from the waiting list and removed");
  assert.equal(r.alerts.length, 1); assert.match(r.alerts[0].title, /seller feed says ended/);
  assert.deepEqual(db.store.get(P.POLL).unconfirmed, {[id(2)]: 6}, "the waiting list is replaced, not merged");
});

test("daily sweep: missing or quantity 0 on eBay become candidates; first sweep verifies the account", async () => {
  const db = world({ctl: {mode: "live"}, conn: {verified: false}, poll: {lastSweepDay: "2026-12-10"}}); const calls = {};
  const r = await P.runPoll(deps(db, {act: active([7], [8]), gone: [7, 8], calls}));
  assert.equal(calls.sweeps, 1);
  assert.deepEqual(r.removed.map((x) => x.listingId).sort(), ["L7", "L8"]);
  assert.equal(db.store.get(P.CONN).verified, true);
  assert.equal(db.store.get(P.POLL).lastSweepDay, "2026-12-11");
  assert.deepEqual([r.sweep.ebayActive, r.sweep.teeboxLive, r.sweep.overlap], [29, 30, 29]);
});

test("wrong eBay account connected: nothing removed, connection marked, poll refuses afterwards", async () => {
  const db = world({ctl: {mode: "live"}, conn: {verified: false}});
  const strangers = {calls: 1, items: [{id: "999000000001", qty: 1}, {id: id(1), qty: 1}]};
  const r = await P.runPoll(deps(db, {act: strangers, gone: Array.from({length: 30}, (_, i) => i + 1)}));
  assert.equal(r.stoppedBy, "wrong-account check failed"); assert.equal(r.removed.length, 0); assert.equal(r.alerts[0].level, "error");
  assert.equal(db.store.get(P.CONN).mismatch, true);
  assert.equal([...db.store.entries()].filter(([k, v]) => k.startsWith("listings/") && v.status === "removed").length, 0);
  const again = await P.runPoll(deps(db, {ended: [1], gone: [1]}));
  assert.match(again.stoppedBy, /wrong-account/);
});

test("a verified account whose sweep suddenly returns almost nothing removes nothing", async () => {
  const db = world({ctl: {mode: "live"}, poll: {lastSweepDay: "2026-12-10"}});
  const r = await P.runPoll(deps(db, {act: {calls: 1, items: []}, gone: Array.from({length: 30}, (_, i) => i + 1)}));
  assert.equal(r.stoppedBy, "sweep sanity check failed"); assert.equal(r.removed.length, 0);
  assert.equal(db.store.get(P.CONN).mismatch, undefined, "a verified connection is not disowned by one bad sweep");
});

test("cap: too many removals in one run stops with one alert and removes nothing", async () => {
  const db = world({ctl: {mode: "live", maxRemove: 5}});
  const many = [1, 2, 3, 4, 5, 6];
  const r = await P.runPoll(deps(db, {ended: many, gone: many}));
  assert.match(r.stoppedBy, /more than 5/); assert.equal(r.alerts.length, 1); assert.equal(r.removed.length, 0);
  assert.equal(db.store.get("listings/L1").status, "active");
  const r2 = await P.runPoll(deps(db, {ended: many, gone: many}));
  assert.equal(r2.alerts.length, 0, "no repeat alert every 10 minutes");
});

test("not connected / disabled: no eBay call at all", async () => {
  for (const o of [{conn: {connected: false}}, {ctl: {enabled: false}}]) {
    const db = world(o); const calls = {};
    const r = await P.runPoll(deps(db, {ended: [1], gone: [1], calls}));
    assert.ok(r.stoppedBy); assert.equal(calls.windows.length, 0); assert.equal(calls.browse.length, 0);
  }
});

test("failures: alert on the 2nd in a row, at once when the token stops working, never repeated", async () => {
  const db = world();
  assert.equal(await P.recordFailure(db, FieldValue, new Error("eBay listing API HTTP 500")), null);
  const a = await P.recordFailure(db, FieldValue, new Error("eBay listing API HTTP 500"));
  assert.match(a.title, /failed 2 times in a row/);
  assert.equal(await P.recordFailure(db, FieldValue, new Error("again")), null, "already alerted");
  await P.runPoll(deps(db)); assert.equal(db.store.get(P.POLL).failures, 0, "a good run resets the count");
  const b = await P.recordFailure(db, FieldValue, new E.EbayAuthError("eBay token HTTP 400 invalid_grant"));
  assert.match(b.title, /authorization stopped working/); assert.equal(db.store.get(P.CONN).tokenOk, false);
});

test("eBay client: read-only scope only, consent URL, paging, errors never carry a token", async () => {
  assert.deepEqual(E.SCOPES, ["https://api.ebay.com/oauth/api_scope/sell.listing.read"]);
  const u = new URL(E.consentUrl({appId: "APP", ruName: "RU", state: "st"}));
  assert.equal(u.origin + u.pathname, "https://auth.ebay.com/oauth2/authorize");
  assert.deepEqual([u.searchParams.get("client_id"), u.searchParams.get("redirect_uri"), u.searchParams.get("response_type"), u.searchParams.get("scope"), u.searchParams.get("state")],
      ["APP", "RU", "code", "https://api.ebay.com/oauth/api_scope/sell.listing.read", "st"]);
  const bodies = [];
  const pages = [{listings: [{listingId: "1"}, {listingId: "2"}], pagination: {nextCursor: "c2", totalElements: 3}}, {listings: [{listingId: "3"}], pagination: {nextCursor: null, totalElements: 3}}];
  const fetchImpl = async (url, o) => { bodies.push(JSON.parse(o.body)); assert.equal(o.headers.Authorization, "Bearer TKN");
    return {ok: true, status: 200, json: async () => ({data: {sellerListingSearch: {endedListings: {__typename: "SellerListings", ...pages[bodies.length - 1]}}}})}; };
  const r = await E.endedBetween({token: "TKN", fetchImpl}, 0, 1000);
  assert.deepEqual(r.items.map((x) => x.id), ["1", "2", "3"]); assert.equal(r.calls, 2);
  assert.deepEqual(bodies[0].variables.in, {pagination: {maxPageSize: 100}, filters: {endAtRange: {startAt: "1970-01-01T00:00:00.000Z", endAt: "1970-01-01T00:00:01.000Z"}}});
  assert.deepEqual(bodies[1].variables.in.pagination, {pageCursor: "c2"});
  assert.ok(!/mutation/i.test(JSON.stringify(bodies)), "queries only");
  await assert.rejects(E.endedBetween({token: "TKN", fetchImpl: async () => ({ok: false, status: 401, json: async () => ({})})}, 0, 1), (e) => e.auth === true && !/TKN/.test(e.message));
  await assert.rejects(E.accessToken({appId: "A", certId: "SECRETCERT", fetchImpl: async () => ({ok: false, status: 400, json: async () => ({error: "invalid_grant", error_description: "x REFRESHVALUE"})})}, "REFRESHVALUE"),
      (e) => e.auth === true && /invalid_grant/.test(e.message) && !/REFRESHVALUE|SECRETCERT/.test(e.message));
});

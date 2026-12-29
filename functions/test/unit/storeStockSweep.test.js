"use strict";
// Hourly stock check for a shop imported from its public Shopify list (lib/storeStockSweep.js).
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {fakeFirestore, FieldValue} = require("./helpers/fakeFirestore");
const sweep = require("../../lib/storeStockSweep");
const {_hourly: hourly} = require("../../blakeStockCheck");

const mk = (seed) => { const f = fakeFirestore(seed); f.db.store = f.store; return f.db; };
const S = {...sweep.STORES[0], minProducts: 3};
const vault = {PUBLIC: "listings", VAULT: "listingsPrivate", withOpen: async (db, id, fn) => {
  // the real vault moves the record into listings/{id} while it is worked on
  const v = db.store.get("listingsPrivate/" + id);
  if (v) { db.store.set("listings/" + id, v); db.store.delete("listingsPrivate/" + id); }
  const r = await fn();
  const l = db.store.get("listings/" + id);
  if (l && l.status === "removed") { db.store.set("listingsPrivate/" + id, l); db.store.set("listings/" + id, {status: "removed", unavailable: true, sellerId: l.sellerId}); }
  return r;
}};
const prod = (handle, available) => ({handle, variants: [{sku: "sku-" + handle, available}]});
function store(products, pages = {}) {
  const calls = [];
  const getJson = async (url) => {
    calls.push(url);
    if (pages.down) return {status: 503, json: null};
    const m = url.match(/products\.json\?limit=\d+&page=(\d+)/);
    if (m) return {status: 200, json: {products: Number(m[1]) === 1 ? products : []}};
    const h = decodeURIComponent(url.match(/products\/(.+)\.js$/)[1]);
    const p = (pages.own || products).find((x) => x.handle === h);
    return p ? {status: 200, json: {available: p.variants.some((v) => v.available)}} : {status: 404, json: null};
  };
  return {getJson, calls};
}
const L = (handle, extra = {}) => ({sellerId: S.uid, importedFrom: "shopify", shopifyHandle: handle, title: "Club " + handle, ask: 50, status: "active", ...extra});
const off = (handle, extra = {}) => L(handle, {status: "removed", removedReason: "seller_sold_elsewhere", removedFrom: "active",
  shopifyGone: {why: "out of stock on Shopify", via: "hourly-check"}, ...extra});
const run = (db, st, write) => sweep.runStore(S, {db, FieldValue, vault, getJson: st.getJson, write, now: () => 1e12});

test("nothing available in the shop: off sale, never sold; report-only changes nothing", async () => {
  const db = mk({"listings/a": L("a"), "listings/b": L("b"), "listings/c": L("c"), "listings/mine": {sellerId: S.uid, status: "active", title: "By hand"}});
  const st = store([prod("a", true), prod("b", false), prod("c", true), prod("x", true)]);
  const dry = await run(db, st, false);
  assert.deepEqual([dry.checked, dry.stillForSale, dry.off.length, dry.off[0].result], [3, 2, 1, "would take off sale"]);
  assert.equal(db.store.get("listings/b").status, "active", "report only: untouched");
  const wet = await run(db, st, true);
  assert.equal(wet.off[0].result, "taken off sale");
  const b = db.store.get("listingsPrivate/b");
  assert.deepEqual([b.status, b.removedReason, b.removedFrom, b.shopifyGone.via], ["removed", "seller_sold_elsewhere", "active", "hourly-check"]);
  assert.ok(!b.quantitySold && !b.soldAt, "not marked sold");
  assert.equal(db.store.get("listings/mine").status, "active", "a listing not from the import is never looked at");
});

test("missing from the list is confirmed on the product's own page; mid-checkout and sold are left alone", async () => {
  const db = mk({"listings/gone": L("gone"), "listings/still": L("still"),
    "listings/hold": L("hold", {status: "pending", pendingUntil: 2e12}), "listings/a": L("a"), "listings/b": L("b")});
  const st = store([prod("a", true), prod("b", true), prod("hold", false), prod("z", true)], {own: [prod("still", true)]});
  const r = await run(db, st, true);
  assert.deepEqual(r.off.map((x) => [x.listingId, x.why]), [["gone", "product page gone (404)"]]);
  assert.equal(db.store.get("listings/still").status, "active");
  assert.equal(db.store.get("listings/hold").status, "pending", "a buyer is paying: left alone");
  assert.ok(r.skipped.some((x) => x.listingId === "hold" && /mid-checkout/.test(x.result)));
});

test("the shop can't be read, a short list, or too many gone at once: nothing changes", async () => {
  const seed = {};
  for (let i = 0; i < 50; i++) seed["listings/l" + i] = L("h" + i);
  const all = (avail) => Array.from({length: 50}, (_, i) => prod("h" + i, avail));
  let db = mk(seed);
  await assert.rejects(run(db, store(all(true), {down: true}), true), sweep.StoreUnreachable);
  const short = await run(db, store([prod("h0", false)]), true);
  assert.match(short.stoppedBy, /nothing changed/);
  const many = await run(db, store(all(false)), true);
  assert.match(many.stoppedBy, /50 listings look out of stock at once/);
  assert.ok([...db.store.entries()].every(([k, v]) => !k.startsWith("listings/") || v.status === "active"), "every listing still on sale");
  // the wrapper alerts and writes no listing
  db = mk(seed);
  const alerts = [];
  await hourly({sweep: {...sweep, STORES: [S]}, db, FieldValue, vault, getJson: store(all(true), {down: true}).getJson,
    alert: async (sev, title) => alerts.push(title), log: {info() {}, error() {}}});
  assert.equal(alerts.length, 1); assert.match(alerts[0], /could not be read; nothing changed/);
  assert.equal(db.store.get(S.flagDoc).lastRun.error.includes("503"), true);
});

test("back in stock: only a listing this check took off, from on sale, is put back", async () => {
  const db = mk({
    "listingsPrivate/ours": off("ours"), "listings/ours": {status: "removed", unavailable: true, sellerId: S.uid},
    "listingsPrivate/soldHere": off("soldHere", {quantitySold: 1}),
    "listingsPrivate/admin": off("admin", {removedReason: "admin_takedown", removedBy: "admin"}),
    "listingsPrivate/seller": L("seller", {status: "removed", removedReason: "seller_sold_elsewhere", removedFrom: "active"}),
    "listingsPrivate/wasHidden": off("wasHidden", {removedFrom: "hidden"}),
    "listingsPrivate/flagged": off("flagged", {status: "flagged"}),
    "listingsPrivate/stillOut": off("stillOut"),
    "listings/a": L("a"), "listings/b": L("b"),
  });
  const st = store([prod("ours", true), prod("soldHere", true), prod("admin", true), prod("seller", true), prod("wasHidden", true),
    prod("flagged", true), prod("stillOut", false), prod("a", true), prod("b", true)]);
  const dry = await run(db, st, false);
  assert.deepEqual(dry.back.map((x) => [x.listingId, x.result]), [["ours", "would put back on sale"]]);
  assert.equal(db.store.get("listingsPrivate/ours").status, "removed");
  const wet = await run(db, st, true);
  assert.deepEqual(wet.back.map((x) => x.listingId), ["ours"]);
  const o = db.store.get("listings/ours");
  assert.equal(o.status, "active"); assert.equal(o.removedReason, undefined); assert.equal(o.shopifyGone, undefined);
  assert.equal(o.stockBack.via, "hourly-check");
  for (const id of ["soldHere", "admin", "seller", "wasHidden", "flagged", "stillOut"]) assert.notEqual((db.store.get("listingsPrivate/" + id) || {}).status, "active", id);
});

test("report only is the default: the flag must say write", async () => {
  const db = mk({"listings/a": L("a"), "listings/b": L("b"), "listings/c": L("c")});
  const st = store([prod("a", false), prod("b", true), prod("c", true)]);
  const base = {sweep: {...sweep, STORES: [S]}, db, FieldValue, vault, getJson: st.getJson, alert: async () => {}, log: {info() {}, error() {}}};
  await hourly(base);
  assert.equal(db.store.get("listings/a").status, "active");
  assert.deepEqual([db.store.get(S.flagDoc).lastRun.write, db.store.get(S.flagDoc).lastRun.off], [false, 1]);
  db.store.set(S.flagDoc, {write: true});
  await hourly(base);
  assert.equal(db.store.get("listingsPrivate/a").status, "removed");
});

test("2026-12-28: On In Two is a second store, log only until its own flag says write", async () => {
  const o = sweep.STORES.find((x) => x.key === "onintwo");
  assert.equal(o.uid, "xsytteR8c8ZPNAU1f9gDFOyods23");
  assert.equal(o.flagDoc, "opsFlags/onintwoStockCheck");
  assert.notEqual(o.flagDoc, sweep.STORES[0].flagDoc);
  const seen = []; const flags = {"opsFlags/blakeStockCheck": {write: true}};
  const fdb = {doc: (p) => ({get: async () => ({data: () => flags[p]}), set: async () => {}})};
  await hourly({sweep: {STORES: sweep.STORES, runStore: async (S, d) => { seen.push([S.key, d.write]); return {store: S.key, write: d.write, off: [], back: [], skipped: []}; }},
    db: fdb, FieldValue: {serverTimestamp: () => 0}, vault: null, getJson: async () => ({}), alert: async () => {}, log: {info() {}, error() {}}});
  assert.deepEqual(seen.slice(0, 2), [["blake", true], ["onintwo", false]]);
  assert.deepEqual(seen[2], ["sticksngrips", false], "12-29: Sticks & Grips is log only too");
});

test("2026-12-29: On In Two stops above 25 in one run (its own limit); 25 goes through", async () => {
  const O = {...sweep.STORES.find((x) => x.key === "onintwo"), minProducts: 3};
  assert.equal(O.maxOff, 25);
  const seedN = (n) => { const s = {}; for (let i = 0; i < n; i++) s["listings/o" + i] = {...L("h" + i), sellerId: O.uid}; return s; };
  const gone = (n) => Array.from({length: n}, (_, i) => prod("h" + i, false));
  const runO = (db, st) => sweep.runStore(O, {db, FieldValue, vault, getJson: st.getJson, write: true, now: () => 1e12});
  let db = mk(seedN(26));
  const many = await runO(db, store(gone(26)));
  assert.match(many.stoppedBy, /26 listings look out of stock at once \(limit 25 a run\); nothing changed/);
  assert.ok([...db.store.entries()].every(([k, v]) => !k.startsWith("listings/") || v.status === "active"), "nothing taken down");
  db = mk(seedN(25));
  const ok = await runO(db, store(gone(25)));
  assert.equal(ok.stoppedBy || null, null);
  assert.equal([...db.store.entries()].filter(([k, v]) => k.startsWith("listings/") && v.status === "removed").length, 25);
});

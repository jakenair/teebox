"use strict";
// Bay Golf zero-displacement guard (functions/baygolfGuard.js) against an in-memory Firestore.
const test = require("node:test");
const assert = require("node:assert/strict");
const {_runGuard: runGuard} = require("../../baygolfGuard.js");

const BG = "lH4T9H5Ox2ep4mEMmMsSC40f5HS2";
const LEDGER = "bulkUploads/admin_baygolf_ebay_20261208/rows";
const ts = (ms) => ({toMillis: () => ms, _ms: ms});
const FieldValue = {serverTimestamp: () => ts(Date.now())};

function fakeDb() {
  const store = new Map();
  const cmp = (a, b) => (a && a.toMillis ? a.toMillis() : a) - (b && b.toMillis ? b.toMillis() : b);
  const snapOf = (path) => { const data = store.get(path); const id = path.split("/").pop();
    return {id, exists: !!data, ref: docRef(path), data: () => data && {...data}, get: (f) => data && data[f]}; };
  function docRef(path) {
    return {id: path.split("/").pop(), path,
      get: async () => snapOf(path), set: async (d) => { store.set(path, {...d}); },
      update: async (d) => { store.set(path, {...store.get(path), ...d}); }, delete: async () => { store.delete(path); }};
  }
  function query(coll, filters = [], order = null, lim = Infinity, after = null) {
    const orders = order || [];
    const val = (d, f) => (f === "__name__" ? d.id : d.get(f));
    const cmpv = (a, b) => (typeof a === "string" ? (a < b ? -1 : a > b ? 1 : 0) : cmp(a, b));
    return {
      where: (f, op, v) => query(coll, [...filters, [f, op, v]], order, lim, after),
      orderBy: (f, dir) => query(coll, filters, [...orders, [f, dir]], lim, after),
      limit: (n) => query(coll, filters, order, n, after),
      startAfter: (...vals) => query(coll, filters, order, lim, vals),
      select: () => query(coll, filters, order, lim, after),
      get: async () => {
        let docs = [...store.keys()].filter((k) => k.startsWith(coll + "/") && k.split("/").length === coll.split("/").length + 1).map(snapOf);
        for (const [f, op, v] of filters) docs = docs.filter((d) => { const x = d.get(f);
          return op === "==" ? x === v : op === "in" ? v.includes(x) : op === "<=" ? cmp(x, v) <= 0 : op === ">=" ? cmp(x, v) >= 0 : false; });
        const by = (a, b) => { for (const [f, dir] of orders) { const r = (dir === "desc" ? -1 : 1) * cmpv(val(a, f), val(b, f)); if (r) return r; } return 0; };
        if (orders.length) docs.sort(by);
        if (after) docs = docs.filter((d) => { for (let i = 0; i < orders.length; i++) { const r = (orders[i][1] === "desc" ? -1 : 1) * cmpv(val(d, orders[i][0]), after[i]); if (r) return r > 0; } return false; });
        docs = docs.slice(0, lim);
        return {docs, size: docs.length, empty: !docs.length};
      },
      add: async (d) => { const p = `${coll}/auto${store.size}`; store.set(p, d); return docRef(p); },
      doc: (id) => docRef(`${coll}/${id}`),
    };
  }
  return {store, collection: (c) => query(c), doc: (p) => docRef(p),
    runTransaction: async (fn) => fn({get: (r) => r.get(), set: (r, d) => store.set(r.path, {...d}), delete: (r) => store.delete(r.path),
      update: (r, d) => store.set(r.path, {...store.get(r.path), ...d})})};
}
const other = (db, i, ms) => db.store.set(`listings/o${i}`, {sellerId: "other" + (i % 7), status: "active", photos: ["p"], createdAt: ts(ms)});
const bg = (db, i, ms) => { db.store.set(`listings/b${i}`, {sellerId: BG, status: "active", photos: ["p"], createdAt: ts(ms)});
  db.store.set(`${LEDGER}/${900000000000 + i}`, {item: String(900000000000 + i), listingId: `b${i}`, stage: "live", location: "listings"}); };
const live = (db) => [...db.store.entries()].filter(([k, v]) => k.startsWith("listings/") && v.sellerId === BG).length;

test("recent Bay Golf in the window: one is moved to staging when another seller's listing would fall out", async () => {
  const db = fakeDb();
  for (let i = 0; i < 150; i++) other(db, i, 1000 + i);
  for (let i = 0; i < 50; i++) bg(db, i, 5000 + i);
  other(db, 999, 9000);
  const r = await runGuard(db, {trigger: "t", FieldValue});
  assert.equal(r.displacedBefore, 1); assert.equal(r.displacedAfter, 0); assert.equal(r.unpublished.length, 1);
  assert.equal(r.unpublished[0].listingId, "b0", "oldest Bay Golf inside the window");
  assert.equal(db.store.get("baygolfStaging/b0").hiddenReason, "displacement_guard");
});

test("Bay Golf dated below every other seller: full set live, nobody displaced, guard does nothing", async () => {
  const db = fakeDb();
  for (let i = 0; i < 150; i++) other(db, i, 100000 + i);
  for (let i = 0; i < 900; i++) bg(db, i, 1000 + i);
  for (let i = 150; i < 200; i++) { other(db, i, 200000 + i); const r = await runGuard(db, {trigger: "create", FieldValue}); assert.equal(r.unpublished.length, 0); assert.equal(r.displacedBefore, 0); }
  assert.equal(live(db), 900);
});

test("other sellers alone overflow the window: no Bay Golf listing is pulled (it would free no slot)", async () => {
  const db = fakeDb();
  for (let i = 0; i < 205; i++) other(db, i, 100000 + i);
  for (let i = 0; i < 50; i++) bg(db, i, 1000 + i);
  const r = await runGuard(db, {trigger: "create", FieldValue});
  assert.ok(r.displacedBefore > 0); assert.equal(r.unpublished.length, 0); assert.match(r.stuck, /inside the old app's window/);
  assert.equal(live(db), 50);
});

test("mixed: only Bay Golf listings inside the window are candidates, oldest of those first", async () => {
  const db = fakeDb();
  for (let i = 0; i < 196; i++) other(db, i, 100000 + i);
  for (let i = 0; i < 40; i++) bg(db, i, 1000 + i);          // below every other seller
  for (let i = 40; i < 45; i++) bg(db, i, 300000 + i);       // newer than everyone: inside the window
  const r = await runGuard(db, {trigger: "create", FieldValue});
  assert.deepEqual(r.unpublished.map((u) => u.listingId), ["b40"]);
  assert.equal(r.displacedAfter, 0); assert.equal(live(db), 44);
});

test("off switch", async () => {
  const db = fakeDb(); db.store.set("opsFlags/baygolfGuard", {enabled: false});
  assert.deepEqual(await runGuard(db, {FieldValue}), {skipped: "disabled"});
});

// ── 2026-12-14: second imported shop ──
const GIM = require("../../lib/ebaySource").EBAY_SELLERS[1];
const gim = (db, i, ms) => { db.store.set(`listings/g${i}`, {sellerId: GIM.uid, status: "active", photos: ["p"], createdAt: ts(ms), ebaySourceItemId: String(200000000000 + i)});
  db.store.set(`${GIM.ledger}/${200000000000 + i}`, {item: String(200000000000 + i), listingId: `g${i}`, stage: "live", location: "listings"}); };

test("Gimmie imports give way like Bay Golf's: back to his own staging, his own ledger row marked", async () => {
  const db = fakeDb();
  for (let i = 0; i < 198; i++) other(db, i, 1000 + i);
  gim(db, 1, 5000); bg(db, 1, 6000); other(db, 999, 9000);
  const r = await runGuard(db, {trigger: "t", FieldValue});
  assert.deepEqual(r.unpublished.map((u) => u.listingId), ["g1"], "oldest import of any shop");
  assert.ok(db.store.get(`${GIM.staging}/g1`)); assert.ok(!db.store.get("listings/g1")); assert.ok(!db.store.get("baygolfStaging/g1"));
  const row = db.store.get(`${GIM.ledger}/200000000001`); assert.deepEqual([row.location, row.unpublishedBy], [GIM.staging, "displacement_guard"]);
});

test("back-dated Gimmie imports outside the window count as nobody displaced and stay live", async () => {
  const db = fakeDb(); for (let i = 0; i < 200; i++) other(db, i, 100000 + i); for (let i = 0; i < 190; i++) gim(db, i, 1000 + i);
  const r = await runGuard(db, {FieldValue}); assert.equal(r.displacedBefore, 0); assert.equal(r.unpublished.length, 0);
});

test("a listing Gimmie made by hand is never pulled, and is protected like any other seller's", async () => {
  const db = fakeDb(); const own = (id, ms) => db.store.set(`listings/${id}`, {sellerId: GIM.uid, status: "active", photos: ["p"], createdAt: ts(ms)});
  own("own1", 500); // oldest of all: just outside the window
  for (let i = 0; i < 199; i++) other(db, i, 1000 + i); bg(db, 1, 5000);
  let r = await runGuard(db, {FieldValue}); assert.equal(r.displacedBefore, 1); assert.deepEqual(r.unpublished.map((u) => u.listingId), ["b1"]);
  own("own2", 9000); r = await runGuard(db, {FieldValue}); assert.equal(r.unpublished.length, 0); assert.ok(db.store.get("listings/own2") && db.store.get("listings/own1"));
});

// 2026-12-23: the guard loaded the whole catalog on every new listing and ran out of memory.
test("a new listing reads only the window and the few listings just past it; the result is the same", async () => {
  const db = fakeDb();
  for (let i = 0; i < 150; i++) other(db, i, 1000 + i);
  for (let i = 0; i < 50; i++) bg(db, i, 5000 + i);
  other(db, 999, 9000);
  const reads = [];
  const real = db.collection;
  db.collection = (c) => { const q = real(c); const wrap = (x) => new Proxy(x, {get: (t, k) => (k === "get" ? async () => { const r = await t.get(); reads.push([c, r.size]); return r; } :
    typeof t[k] === "function" ? (...a) => { const y = t[k](...a); return y && typeof y.get === "function" && typeof y.where === "function" ? wrap(y) : y; } : t[k])}); return wrap(q); };
  const r = await runGuard(db, {trigger: "create:o999", FieldValue, recentOnly: true});
  assert.equal(r.displacedBefore, 1); assert.equal(r.displacedAfter, 0);
  assert.equal(r.unpublished[0].listingId, "b0", "same pick as the full check");
  const listingReads = reads.filter(([c]) => c === "listings");
  assert.ok(listingReads.every(([, n]) => n <= 225), "never more than the window + 25 listings in one read");
  assert.equal(listingReads.length, 2, "one read before the move, one after");
});

test("the hourly check still finds a listing far outside the window, reading a page at a time", async () => {
  const db = fakeDb();
  for (let i = 0; i < 1300; i++) other(db, i, 1000 + i); // 1,100 other sellers' listings older than the window
  for (let i = 0; i < 30; i++) bg(db, i, 500000 + i); // 30 Bay Golf inside the newest 200
  const r = await runGuard(db, {trigger: "hourly", FieldValue});
  assert.equal(r.displacedBefore, 1130, "every older listing was counted, past the first page of 500");
  assert.equal(r.unpublished.length, 25, "at most 25 moves a run, as before");
  assert.equal(r.unpublished[0].listingId, "b0");
  const quick = await runGuard(db, {trigger: "create:x", FieldValue, recentOnly: true});
  assert.equal(quick.displacedBefore, 25, "a new listing looks only at the 25 just past the window");
});

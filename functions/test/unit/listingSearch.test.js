"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");
const S = require("../../lib/listingSearch");
const {isTestListingDoc} = require("../../lib/testAccounts");
const {_search} = require("../../searchListings");

let n = 0;
const L = (o) => Object.assign({status: "active", photos: ["https://x/p.jpg"], title: "Item", brand: "", cat: "clubs",
  sellerId: "s1", ask: 10, createdAt: {toMillis: () => 1000}}, o, {_id: o.id || "l" + (++n)});
const entries = (list) => list.map((d) => S.toEntry(d._id, d, isTestListingDoc)).filter(Boolean);
const titles = (list, q) => S.search(entries(list), typeof q === "string" ? {q} : q).map((c) => c.title);

test("a word matches from its start, never from the middle", () => {
  const list = [L({title: "Ping G430 Driver", brand: "Ping"}), L({title: "Free shipping stamping kit"})];
  assert.deepEqual(titles(list, "ping"), ["Ping G430 Driver"]);
  assert.deepEqual(titles(list, "PING g43"), ["Ping G430 Driver"]);
});
test("every word must match, in any order and across title, brand and category", () => {
  const list = [L({title: "Newport 2", brand: "Scotty Cameron", specCategory: "putter"}), L({title: "Cameron jacket"})];
  assert.deepEqual(titles(list, "putter scotty"), ["Newport 2"]);
  assert.deepEqual(titles(list, "scotty jacket"), []);
});
test("plurals and split or joined names", () => {
  const list = [L({title: "T100 Iron Set", brand: "Titleist", specCategory: "iron-set"}), L({title: "TaylorMade Qi10 Driver"})];
  assert.deepEqual(titles(list, "t 100"), ["T100 Iron Set"]);
  assert.deepEqual(titles(list, "taylor made drivers"), ["TaylorMade Qi10 Driver"]);
  assert.deepEqual(titles([L({title: "T-100 irons"})], "t100"), ["T-100 irons"]);
});
test("descriptions count only when nothing else matched", () => {
  const list = [L({title: "Ping Anser"}), L({title: "Odyssey putter", desc: "similar to a Ping, has a ballmark"})];
  assert.deepEqual(titles(list, "ping"), ["Ping Anser"]);
  assert.deepEqual(titles(list, "ballmark"), ["Odyssey putter"]);
});
test("only symbols finds nothing; an empty search lists everything, newest first", () => {
  const list = [L({title: "old"}), L({title: "new", createdAt: {toMillis: () => 5000}})];
  assert.deepEqual(titles(list, "!!!"), []);
  assert.deepEqual(titles(list, {}), ["new", "old"]);
});
test("never shows sold, hidden, removed, flagged, expired, photo-less or test listings", () => {
  const bad = ["sold", "hidden", "removed", "flagged", "expired", undefined].map((status) => L({status}))
      .concat(L({photos: []}), L({photos: null}), L({isTest: true}), L({id: "mg_1"}), L({sellerId: "qa_1"}));
  assert.equal(entries(bad).length, 0);
  assert.equal(entries([L({status: "pending"})]).length, 1);
});
test("the category filter drops other clubs and keeps anything unsure", () => {
  const list = [L({title: "a", specCategory: "putter"}), L({title: "b", specCategory: "driver"}),
    L({title: "c", specCategory: "other"}), L({title: "d"})];
  assert.deepEqual(titles(list, {cat: "putter"}).sort(), ["a", "c", "d"]);
  assert.equal(titles(list, {cat: "vintage"}).length, 4);
  assert.equal(titles([L({title: "i", specCategory: "single-iron"})], {cat: "irons"}).length, 1);
});
test("brand is exact, ignoring capitals", () => {
  assert.deepEqual(titles([L({title: "a", brand: "RAM"}), L({title: "b", brand: "Rambler"})], {brand: "ram"}), ["a"]);
});
test("the answer carries no description or unexpected fields", () => {
  const [c] = S.search(entries([L({desc: "call me", shippingFrom: {line1: "x"}, aiNotes: "y"})]), {});
  assert.ok(!JSON.stringify(c).match(/call me|shippingFrom|aiNotes|line1/));
});

function fakeRes() {
  const r = {headers: {}, code: 0, body: null};
  r.set = (k, v) => (r.headers[k.toLowerCase()] = v, r);
  r.status = (c) => (r.code = c, r);
  r.send = r.json = (b) => (r.body = b, r);
  return r;
}
const req = (query, o = {}) => ({method: "GET", query, get: () => o.enc || ""});

test("endpoint: answers, gzips, caches the catalog, rejects other methods", async () => {
  _search.reset();
  let loads = 0;
  const load = async () => (loads++, entries([L({title: "Ping Zing"})]));
  const a = fakeRes();
  await _search.handle(req({q: "ping"}), a, load);
  assert.equal(a.code, 200);
  assert.equal(JSON.parse(a.body).total, 1);
  const b = fakeRes();
  await _search.handle(req({q: ["x"], cat: {a: 1}}, {enc: "gzip, br"}), b, load);
  assert.equal(JSON.parse(zlib.gunzipSync(b.body)).total, 1);
  assert.equal(loads, 1);
  const c = fakeRes();
  await _search.handle({...req({}), method: "POST"}, c, load);
  assert.equal(c.code, 405);
});
test("endpoint: a failed reload serves the last copy; with none it answers 500, uncached", async () => {
  _search.reset();
  const fail = async () => {
    throw new Error("down");
  };
  const a = fakeRes();
  await _search.handle(req({}), a, fail);
  assert.equal(a.code, 500);
  assert.equal(a.headers["cache-control"], "no-store");
  await _search.entries(1, async () => entries([L({})]));
  assert.equal((await _search.entries(1 + _search.CACHE_MS * 2, fail)).length, 1);
});

// ── shop names (2026-12-15) ──
const shop = (id, ...names) => S.toShop(id, names, "");
const SHOPS = [shop("gim", "It's a Gimmie 609"), shop("bay", "Bay Golf Exchange"), shop("loft", "Loft & Lie Speed Shop"),
  shop("poe", "Poe Golf", "David Brown"), shop("lou", "LousGolfLounge"), shop("top", "Topping Deals")];
const STOCK = [L({id: "g1", title: "Vokey Wedge", sellerId: "gim"}), L({id: "g2", title: "Ping Iron", sellerId: "gim", brand: "Ping"}),
  L({id: "b1", title: "Cobra Driver", sellerId: "bay", cat: "apparel"}), L({id: "b2", title: "Naples Bay Wedge", sellerId: "x"}),
  L({id: "t1", title: "Odyssey Putter", sellerId: "top"}), L({id: "p1", title: "Brown belt", sellerId: "poe", desc: "golf"})];
const names = (q) => S.searchShops(SHOPS, q).map((s) => s.name);
const ids = (q) => S.search(entries(STOCK), {q}, SHOPS).map((c) => c.id);
test("any part of a shop's name finds it, in any case, with or without punctuation", () => {
  for (const q of ["gimmie", "GIMMIE", "gim", "it's a gimmie", "It’s a Gimmie 609", "its a gimmie", "609", "gimmie 609", "609 gimmie", "immie", "itsagimmie"]) assert.deepEqual(names(q), ["It's a Gimmie 609"], q);
  assert.deepEqual(names("loft and lie"), ["Loft & Lie Speed Shop"]); assert.deepEqual(names("exchange"), ["Bay Golf Exchange"]);
  assert.deepEqual(names("poe"), ["Poe Golf"]); assert.deepEqual(names("lounge"), ["LousGolfLounge"]); assert.deepEqual(names("zzz"), []); assert.deepEqual(names("!"), []);
});
test("a shop's name brings its listings", () => {
  for (const q of ["gimmie", "it's a gimmie", "609", "immie"]) assert.deepEqual(ids(q).sort(), ["g1", "g2"], q);
  assert.deepEqual(ids("poe golf"), ["p1"]);
});
test("gear that matches by itself comes before the shop's other listings", () => {
  assert.deepEqual(ids("bay"), ["b2", "b1"]);
});
test("shared words and mid-word hits never add a shop's listings to gear results", () => {
  assert.deepEqual(ids("ping"), ["g2"]); assert.ok(!ids("golf").includes("b1")); assert.ok(!ids("gol").includes("b1")); assert.ok(!ids("shop").includes("t1")); assert.deepEqual(ids("it"), []);
});
test("shop and item words together", () => {
  assert.deepEqual(ids("gimmie wedge"), ["g1"]); assert.deepEqual(ids("gimmie putter"), []);
});
test("without shop names the search works as before", () => {
  assert.deepEqual(S.search(entries(STOCK), {q: "gimmie"}).length, 0); assert.deepEqual(S.search(entries(STOCK), {q: "vokey"}).map((c) => c.id), ["g1"]);
});

// ── Category chips and ranking (2026-12-17) ─────────────────────────────
const K = (title, specCategory, extra = {}) => S.toEntry(title, {status: "active", title, specCategory, brand: "Ping", cat: "clubs",
  photos: ["a", "b"], ask: 100, condition: "Good", createdAt: 1, sellerId: "s", ...extra}, null);
const order = (list, q) => S.search(list, {q}, [], 1e13).map((c) => c.title);

test("a listing's chip is its own category; a missing one is read from the title", () => {
  const k = (title, specCategory, cat) => S.kindOf({title, specCategory, cat});
  assert.equal(k("Ping G430 Driver", "driver"), "driver");
  assert.equal(k("L.A.B DF2.1 Putter", undefined, "clubs"), "putter");
  assert.equal(k("Travis Matthew Polo", undefined, "apparel"), "apparel");
  assert.equal(k("NEW Golf Pride Tour Velvet Jumbo 60X", "other", "accessories"), "accessories");
  assert.equal(k("Callaway Hand Warmer", undefined, "accessories"), "accessories");
  assert.equal(k("Garsen Putter Grip Oversize Jumbo", undefined, "accessories"), "accessories");
  assert.equal(k("Titleist AP1 Pitching Wedge", "single-iron"), "wedge");
  assert.equal(k("Ping Eye 2 7 Iron", "single-iron"), "single-iron");
  assert.equal(k("", "", ""), "accessories");
});

test("brand search: clubs, then bags and shafts, then apparel, balls and accessories", () => {
  const list = [K("Ping Hat", "apparel", {ask: 900, createdAt: 9}), K("Ping Balls", "balls", {ask: 500}), K("Ping Bag", "bag", {ask: 800}),
    K("Ping Wedge", "wedge", {ask: 20})];
  assert.deepEqual(order(list, "ping"), ["Ping Wedge", "Ping Bag", "Ping Hat", "Ping Balls"]);
});

test("full iron sets and dearer clubs come first when quality is similar", () => {
  const list = [K("Ping 7 Iron", "single-iron", {ask: 30}), K("Ping Driver", "driver", {ask: 300}), K("Ping Iron Set", "iron-set", {ask: 250})];
  assert.deepEqual(order(list, "ping"), ["Ping Iron Set", "Ping Driver", "Ping 7 Iron"]);
  // Price never beats everything: the same club in poor shape drops below.
  const worn = [K("Ping Worn", "driver", {ask: 220, condition: "Fair"}), K("Ping Clean", "driver", {ask: 200, condition: "Like New"})];
  assert.deepEqual(order(worn, "ping"), ["Ping Clean", "Ping Worn"]);
  // And a silly price gains nothing past the cap.
  const silly = [K("Ping Silly", "driver", {ask: 99999, condition: "Fair"}), K("Ping Fine", "driver", {ask: 1000})];
  assert.deepEqual(order(silly, "ping"), ["Ping Fine", "Ping Silly"]);
});

test("a search that names a kind of item gets that kind first", () => {
  const list = [K("Scotty Putter W/ Headcover", "putter", {ask: 900}), K("Scotty Headcover", "headcover", {ask: 40}), K("Scotty Putter Grip", "accessories", {ask: 15})];
  assert.equal(order(list, "scotty headcover")[0], "Scotty Headcover");
  assert.equal(order(list, "scotty putter")[0], "Scotty Putter W/ Headcover");
  assert.equal(order(list, "putter grip")[0], "Scotty Putter Grip");
});

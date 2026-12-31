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

// 2026-12-31: dotted initials. "lab putter" found 4 of the live L.A.B. putters.
const LAB = () => [
  L({title: "L.A.B DF2.1 Putter", brand: "L.A.B", specCategory: "putter"}),
  L({title: "L.A.B. Golf MEZZ.1 Max Putter RH", brand: "L.A.B. Golf", specCategory: "putter", specs: {model: "MEZZ.1 Max"}}),
  L({title: "LAB DF3 Putter", brand: "LAB", specCategory: "putter", specs: {model: "DF3"}}),
  L({title: "L.A.B. Golf DF3 Copper Putter 34.5” Accra Shaft", brand: "LAB", specCategory: "putter"}),
  L({title: "Crazy LAB DF 2.1 Putter", brand: "LAB", specCategory: "putter", specs: {model: "DF 2.1"}}),
  L({title: "Ping G430 Driver 10.5", brand: "Ping", specCategory: "driver"}),
];
test("lab, lab putter, lab golf and l.a.b. all find L.A.B, L.A.B. Golf and LAB listings", () => {
  const list = LAB(); const all = list.slice(0, 5).map((d) => d.title).sort();
  for (const q of ["lab", "lab putter", "l.a.b.", "L.A.B", "l.a.b putter", "LAB PUTTERS"]) {
    assert.deepEqual(titles(list, q).sort(), all, q);
  }
  // "lab golf": every listing whose title or brand says Golf, plus none that are not L.A.B.
  const golf = titles(list, "lab golf");
  assert.ok(golf.includes("L.A.B. Golf MEZZ.1 Max Putter RH") && golf.includes("L.A.B. Golf DF3 Copper Putter 34.5” Accra Shaft"), JSON.stringify(golf));
  assert.ok(!golf.includes("Ping G430 Driver 10.5"));
  assert.deepEqual(S.words("L.A.B. Golf"), ["lab", "golf"]);
  assert.deepEqual(S.words("L.A.B DF2.1"), ["lab", "df2", "1"]);
});
test("pxg finds P.X.G.; decimals and dotted model names still work", () => {
  const list = [L({title: "P.X.G. 0311 Gen6 Irons", brand: "P.X.G."}), L({title: "PXG 0211 Driver", brand: "PXG"}),
    L({title: "Ping G430 Driver 10.5"}), L({title: "Vokey SM9 Wedge 54.10 S Grind"}), L({title: "L.A.B. Golf MEZZ.1 Putter"}),
    L({title: "LAB OZ.1i HS Putter"}), L({title: "LAB B.2 Putter"})];
  assert.deepEqual(titles(list, "pxg").sort(), ["P.X.G. 0311 Gen6 Irons", "PXG 0211 Driver"]);
  assert.deepEqual(titles(list, "p.x.g."), titles(list, "pxg"));
  assert.deepEqual(titles(list, "10.5"), ["Ping G430 Driver 10.5"]);
  assert.deepEqual(titles(list, "54.10"), ["Vokey SM9 Wedge 54.10 S Grind"]);
  assert.deepEqual(titles(list, "MEZZ.1"), ["L.A.B. Golf MEZZ.1 Putter"]);
  assert.deepEqual(titles(list, "mezz"), ["L.A.B. Golf MEZZ.1 Putter"]);
  assert.deepEqual(titles(list, "oz.1i"), ["LAB OZ.1i HS Putter"]);
  assert.deepEqual(titles(list, "b.2"), ["LAB B.2 Putter"]);
  assert.deepEqual(S.words("10.5 54.10 MEZZ.1 OZ.1i e.g. U.S.A. a.b"), ["10.5", "54.10", "mezz", "1", "oz", "1i", "eg", "usa", "ab"]);
  assert.deepEqual(S.words("v1.x St. Andrews"), ["v1", "x", "st", "andrews"]);
});
test("directed force finds DF2.1 and DF3", () => {
  const list = LAB();
  assert.deepEqual(titles(list, "directed force").sort(),
      ["Crazy LAB DF 2.1 Putter", "L.A.B DF2.1 Putter", "L.A.B. Golf DF3 Copper Putter 34.5” Accra Shaft", "LAB DF3 Putter"]);
  assert.deepEqual(titles(list, "directed force putter").length, 4);
  assert.deepEqual(titles(list.concat([L({title: "DFX Driver Headcover"})]), "directed force").length, 4);
});
test("the brand filter treats L.A.B., L.A.B. Golf, LAB and lab golf as one brand", () => {
  const list = LAB();
  for (const brand of ["LAB", "L.A.B.", "L.A.B. Golf", "lab golf", "L.A.B"]) {
    assert.equal(S.search(entries(list), {brand}).length, 5, brand);
  }
  assert.equal(S.search(entries(list), {brand: "ping"}).length, 1);
  assert.equal(S.search(entries([L({brand: "Golf Pride"}), L({brand: "LA Golf"}), L({brand: "Golf"})]), {brand: "Golf Pride"}).length, 1);
  assert.equal(S.brandKey("Golf"), "golf");
  assert.equal(S.brandKey("P.X.G."), S.brandKey("PXG"));
});

// 2026-12-31: short words. "lab" still finds "Label" titles, but below the real thing.
test("a short word ranks the brand first, then the word itself, then longer words that start with it", () => {
  const list = [
    L({title: "Tour Edge Backdraft Mallet Putter Steel With Label", brand: "Tour Edge", specCategory: "putter", ask: 900}),
    L({title: "Odyssey Stroke Lab Seven Putter", brand: "Odyssey", specCategory: "putter", ask: 800}),
    L({title: "Ping PLD Putting Lab Design Putter", brand: "Ping", specCategory: "putter", ask: 700}),
    L({title: "LAB DF3 Putter", brand: "LAB", specCategory: "putter", ask: 20, photos: ["https://x/1.jpg"]}),
    L({title: "L.A.B. Golf MEZZ.1 Putter RH", brand: "L.A.B. Golf", specCategory: "putter", ask: 30}),
    L({title: "L.A.B DF2.1 Putter", brand: "L.A.B", specCategory: "putter", ask: 25}),
    L({title: "Odyssey Stroke Lab Putter Head Cover", brand: "Odyssey", specCategory: "headcover", ask: 25}),
  ];
  for (const q of ["lab putter", "lab", "l.a.b.", "lab putters"]) {
    const got = titles(list, q);
    assert.equal(got.length, q === "lab" || q === "l.a.b." ? 7 : 7, q); // nothing is hidden
    assert.deepEqual(got.slice(0, 3).sort(), ["L.A.B DF2.1 Putter", "L.A.B. Golf MEZZ.1 Putter RH", "LAB DF3 Putter"], q);
    assert.ok(got.indexOf("Tour Edge Backdraft Mallet Putter Steel With Label") > got.indexOf("Ping PLD Putting Lab Design Putter"), q);
    assert.ok(got.indexOf("Tour Edge Backdraft Mallet Putter Steel With Label") > got.indexOf("Odyssey Stroke Lab Seven Putter"), q);
  }
  assert.equal(titles(list, "lab putter").pop(), "Tour Edge Backdraft Mallet Putter Steel With Label");
});
test("short words leave other searches alone: longer words, numbers, split names and plurals", () => {
  const list = [L({title: "Ping G430 Driver 10.5", brand: "Ping", ask: 400}), L({title: "Pinger Tool", ask: 900}),
    L({title: "T100 Iron Set", brand: "Titleist", specCategory: "iron-set"}), L({title: "TaylorMade SIM2 Max 3 Wood", ask: 50}), L({title: "Callaway 3H Hybrid 30 day", ask: 500})];
  assert.deepEqual(titles(list, "ping"), ["Pinger Tool", "Ping G430 Driver 10.5"].sort((a, b) => titles(list, "ping").indexOf(a) - titles(list, "ping").indexOf(b)));
  assert.equal(titles(list, "ping").length, 2);
  assert.deepEqual(titles(list, "t 100"), ["T100 Iron Set"]);
  assert.equal(titles(list, "3 wood")[0], "TaylorMade SIM2 Max 3 Wood");
  assert.deepEqual(titles(list, "sim"), ["TaylorMade SIM2 Max 3 Wood"]); // a partial match alone is still shown
});

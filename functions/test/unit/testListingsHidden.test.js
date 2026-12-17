"use strict";
// 2026-12-05 (founder): "Listings from accounts flagged as test are created
// hidden." Unit proof for every create path and every public surface that is
// pure code. The emulator run (test/e2e/testListingsHidden.e2e.cjs) proves the
// same against real Firestore queries.
//
// A hidden listing is status "hidden" + hiddenReason "test_account". Each
// surface test below uses a listing that is hidden BUT NOT flagged
// isTestListing and whose seller is not a known test account, so it proves
// the status alone keeps it out (the isTestListing filters are a second,
// independent guard, tested elsewhere).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ta = require("../../lib/testAccounts");
const C = require("../../lib/listingCreate");
const S = require("../../lib/listingSchema");

const REPO = path.join(__dirname, "..", "..", "..");
const TS = {fromMillis: (ms) => ({toMillis: () => ms})};
const FV = {serverTimestamp: () => "ts", delete: () => "<deleted>"};
const NOW = Date.parse("2026-12-05T18:00:00Z");
const PHOTO = (id, i) => `https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/listings%2Fs%2F${id}%2F${i}.jpg?alt=media`;

function fakeDb(seed) {
  const store = new Map(Object.entries(seed || {}));
  let n = 0;
  const snap = (p) => ({exists: store.has(p), data: () => store.get(p), id: p.split("/").pop()});
  const ref = (p) => ({path: p, id: p.split("/").pop(),
    get: async () => snap(p),
    set: async (d) => { store.set(p, {...d}); },
    update: async (d) => { store.set(p, {...store.get(p), ...d}); }});
  return {
    store,
    doc: (p) => ref(p),
    collection: (c) => ({doc: (id) => ref(`${c}/${id || "auto" + (++n)}`)}),
    runTransaction: async (fn) => fn({
      get: async (r) => snap(r.path),
      create: (r, d) => store.set(r.path, {...d}),
      set: (r, d) => store.set(r.path, {...d}),
      update: (r, d) => store.set(r.path, {...store.get(r.path), ...d}),
    }),
  };
}
const value = () => S.validateListingInput({title: "QA TEST FootJoy Gloves", brand: "FootJoy", category: "glove",
  condition: "New with Tags", price: "25", quantity: "4", photoCount: 1}).value ||
  S.validateListingInput({title: "QA TEST Peter Millar Polo", brand: "Peter Millar", category: "apparel",
    condition: "Good", price: "45", specs: {apparelType: "Polo", size: "L"}, photoCount: 1}).value;

// A listing a buyer could see, then the same one hidden for a test account.
const live = (o) => ({id: "L_live", status: "active", title: "Real Driver", brand: "Ping", cat: "accessories", ask: 120,
  condition: "Good", sellerId: "realSeller", photos: [PHOTO("L_live", 0)], quantity: 1, quantitySold: 0,
  createdAt: NOW - 3600e3, ...o});
const hiddenTest = (o) => live({id: "L_hidden", title: "Hidden Test Driver", status: "hidden", hiddenReason: "test_account",
  sellerId: "someSeller", photos: [PHOTO("L_hidden", 0)], ...o});

// ── create paths ──────────────────────────────────────────────────────────

test("isTestSeller: fixed QA uid, users.isTestAccount, QA email; a real seller is not", () => {
  assert.equal(ta.isTestSeller("qa_h10", {}, "x@gmail.com"), true);
  assert.equal(ta.isTestSeller("mg_seller", null, ""), true);
  assert.equal(ta.isTestSeller("abc", {isTestAccount: true}, "x@gmail.com"), true);
  assert.equal(ta.isTestSeller("abc", {}, "a@teeboxqa.dev"), true);
  assert.equal(ta.isTestSeller("TOhaTLDQB3QVsBIq2ilvKmfcyA22", {isTestAccount: false}, "shop@example.com"), false);
});

test("testHidePatch: active or other-hidden becomes hidden/test_account; terminal statuses keep theirs", () => {
  assert.deepEqual(ta.testHidePatch({status: "active"}), {isTestListing: true, status: "hidden", hiddenReason: "test_account"});
  assert.deepEqual(ta.testHidePatch({}), {isTestListing: true, status: "hidden", hiddenReason: "test_account"});
  for (const r of ["awaiting_payouts", "photos_missing", "payouts_pending", "awaiting_ship_from", "qa_hold"]) {
    assert.equal(ta.testHidePatch({status: "hidden", hiddenReason: r, isTestListing: true}).hiddenReason, "test_account", r);
  }
  for (const s of ["sold", "pending", "removed", "expired", "flagged"]) {
    assert.deepEqual(ta.testHidePatch({status: s}), {isTestListing: true}, s);
  }
  assert.equal(ta.testHidePatch({status: "hidden", hiddenReason: "test_account", isTestListing: true}), null);
});

test("assertSellerCanList reports testAccount (flag / QA email / QA uid) and not for a real seller", async () => {
  const ok = {sellerVerified: true, sellerAge18At: 1};
  const db = fakeDb({"users/real": ok, "users/flagged": {...ok, isTestAccount: true}, "users/mail": ok, "users/qa_h10": ok});
  const auth = (email) => ({getUser: async () => ({emailVerified: true, email})});
  assert.equal((await C.assertSellerCanList({db, auth: auth("golfer@gmail.com"), uid: "real"})).testAccount, false);
  assert.equal((await C.assertSellerCanList({db, auth: auth("golfer@gmail.com"), uid: "flagged"})).testAccount, true);
  assert.equal((await C.assertSellerCanList({db, auth: auth("q1@teeboxqa.dev"), uid: "mail"})).testAccount, true);
  assert.equal((await C.assertSellerCanList({db, auth: auth("golfer@gmail.com"), uid: "qa_h10"})).testAccount, true);
});

test("createListingDoc (CSV + seller API): a test account's listing is BORN hidden; a real one is active", async () => {
  const db = fakeDb();
  const v = value();
  assert.ok(v, "valid input");
  const tId = await C.createListingDoc({db, FieldValue: FV, Timestamp: TS, uid: "flagged", value: v, source: "csv", testAccount: true, nowMs: NOW});
  const t = db.store.get("listings/" + tId);
  assert.deepEqual({s: t.status, r: t.hiddenReason, f: t.isTestListing, at: t.hiddenAt}, {s: "hidden", r: "test_account", f: true, at: "ts"});
  // A fixed QA uid is hidden even if a caller forgets to pass testAccount.
  const qId = await C.createListingDoc({db, FieldValue: FV, Timestamp: TS, uid: "qa_h10", value: v, source: "api", nowMs: NOW});
  assert.equal(db.store.get("listings/" + qId).status, "hidden");
  // In-transaction create (the API path) is hidden too.
  const xId = await C.createListingDoc({db, FieldValue: FV, Timestamp: TS, uid: "flagged", value: v, source: "api", testAccount: true,
    nowMs: NOW, withTx: async () => {}});
  assert.equal(db.store.get("listings/" + xId).hiddenReason, "test_account");
  const rId = await C.createListingDoc({db, FieldValue: FV, Timestamp: TS, uid: "real", value: v, source: "csv", testAccount: false, nowMs: NOW});
  const r = db.store.get("listings/" + rId);
  assert.equal(r.status, "active");
  assert.equal("hiddenReason" in r, false);
  assert.equal("isTestListing" in r, false);
});

test("photo attach / photo-less hide / photo retry never publish a test listing", async () => {
  const db = fakeDb({"listings/T": {sellerId: "u1", status: "hidden", hiddenReason: "test_account", isTestListing: true, photos: []}});
  let r = await C.attachListingPhotos({db, FieldValue: FV, uid: "u1", listingId: "T", urls: [PHOTO("T", 0)], paymentReady: true});
  assert.equal(r.ok, true);
  assert.equal(db.store.get("listings/T").status, "hidden");
  assert.equal(db.store.get("listings/T").hiddenReason, "test_account");
  db.store.set("listings/T", {...db.store.get("listings/T"), photos: []});
  r = await C.attachListingPhotos({db, FieldValue: FV, uid: "u1", listingId: "T", urls: []});
  assert.equal(db.store.get("listings/T").hiddenReason, "test_account", "not re-labelled photos_missing (a sweep could publish that)");
  await C.hideIfPhotoless({db, FieldValue: FV, uid: "u1", listingId: "T"});
  assert.equal(db.store.get("listings/T").hiddenReason, "test_account");
});

test("create trigger (Sell form / any client or admin create): stamps AND hides, with timestamps; real untouched", async () => {
  const db = fakeDb({"users/flagged": {isTestAccount: true}, "users/real": {},
    "listings/A": {sellerId: "flagged", status: "active"}, "listings/B": {sellerId: "real", status: "active"},
    "listings/C": {sellerId: "flagged", status: "hidden", hiddenReason: "awaiting_payouts"}});
  const ctx = {db, auth: {getUser: async () => ({email: "x@gmail.com"})}, cache: new Map(), FieldValue: FV};
  assert.equal(await ta.stampIfTestListing(ctx, db.store.get("listings/A"), "A"), true);
  assert.deepEqual(db.store.get("listings/A"), {sellerId: "flagged", status: "hidden", hiddenReason: "test_account",
    isTestListing: true, hiddenAt: "ts", updatedAt: "ts"});
  assert.equal(await ta.stampIfTestListing(ctx, db.store.get("listings/B"), "B"), false);
  assert.equal(db.store.get("listings/B").status, "active");
  assert.equal(await ta.stampIfTestListing(ctx, db.store.get("listings/C"), "C"), true);
  assert.equal(db.store.get("listings/C").hiddenReason, "test_account", "awaiting_payouts would be published by the trigger / sweep");
  assert.equal(await ta.stampIfTestListing(ctx, db.store.get("listings/A"), "A"), false, "second run writes nothing");
});

test("admin approval of a flagged photo puts a test listing back to hidden/test_account, never active", () => {
  const {planApproval} = require("../../lib/photoPrune");
  const flags = {reason: "image_scan_error", offendingPath: "x"};
  const p = planApproval({status: "flagged", isTestListing: true, moderationFlags: flags, photos: [PHOTO("T", 0)]});
  assert.equal(p.setActive, false);
  assert.equal(p.setTestHidden, true);
  const real = planApproval({status: "flagged", moderationFlags: flags, photos: [PHOTO("R", 0)]});
  assert.equal(real.setActive, true);
  assert.equal(real.setTestHidden, undefined);
  const src = fs.readFileSync(path.join(__dirname, "../../moderationApprove.js"), "utf8");
  assert.match(src, /if \(plan\.setTestHidden\) \{ update\.status = "hidden"; update\.hiddenReason = "test_account"; \}/);
});

test("trigger source: a test listing returns before the payouts promotion / ship-from hold", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../listFirst.js"), "utf8");
  const i = src.indexOf("if (testHidden) return;");
  assert.ok(i > 0 && i < src.indexOf("const awaiting = status === HIDDEN_STATUS"), "early return sits before the promotion");
});

// ── surfaces ──────────────────────────────────────────────────────────────

// Home feed, search, categories, "more like this" (window.PRODUCTS) — the
// exact filter chain from js/app-auth.js loadListings, read out of the file.
function webFeedFilter() {
  const src = fs.readFileSync(path.join(REPO, "js/app-auth.js"), "utf8");
  const tm = src.match(/window\.__tbIsTestListing = (\(p\) =>[\s\S]*?\);)\n/);
  const sm = src.match(/\.filter\(p => p\.status !== 'expired'[^\n]*'hidden'\)/g);
  assert.ok(tm && sm && sm.length >= 2, "feed filters found in js/app-auth.js (first page + infinite scroll)");
  const box = {window: {}};
  vm.runInNewContext(`window.__tbIsTestListing = ${tm[1]}`, box);
  // eslint-disable-next-line no-new-func
  const statusOk = new Function("list", "return list" + sm[0] + ";");
  return (list) => statusOk(list).filter((p) => !box.window.__tbIsTestListing(p))
      .filter((p) => Array.isArray(p.photos) && p.photos.length > 0);
}

test("SEARCH / HOME / categories (window.PRODUCTS): a hidden listing is dropped by status alone", () => {
  const f = webFeedFilter();
  const out = f([live(), hiddenTest(), hiddenTest({id: "L_h2", isTestListing: true})]).map((p) => p.id);
  assert.deepEqual(out, ["L_live"]);
});

test("HOME first paint (index.html early REST queries) asks Firestore for status == active only", async () => {
  const html = fs.readFileSync(path.join(REPO, "index.html"), "utf8");
  // Run the page's own query code with fetch recorded: newest listings plus one query per pool shop.
  const a = html.indexOf("var isActive = {fieldFilter:");
  const b = html.indexOf("// 2026-12-03 listing fast path", a);
  assert.ok(a > 0 && b > a, "early-paint query code found");
  const bodies = [];
  const box = {window: {TB_FEED_POOL_SHOPS: {ids: ["shopA", "shopB"], limit: 40}}, fields: ["title"], Promise, JSON,
    fetch: (url, o) => { bodies.push(JSON.parse(o.body)); return Promise.resolve({ok: true, json: () => []}); }};
  await vm.runInNewContext("(function () {" + html.slice(a, b) + "\nreturn runPool(); })()", box);
  assert.equal(bodies.length, 3);
  const active = {fieldFilter: {field: {fieldPath: "status"}, op: "EQUAL", value: {stringValue: "active"}}};
  for (const {structuredQuery: q} of bodies) {
    assert.deepEqual(q.from, [{collectionId: "listings"}]);
    const all = q.where.compositeFilter ? (assert.equal(q.where.compositeFilter.op, "AND"), q.where.compositeFilter.filters) : [q.where];
    assert.ok(all.some((f) => JSON.stringify(f) === JSON.stringify(active)), "every query is active-only");
  }
  assert.equal((html.slice(a, b).match(/documents:runQuery/g) || []).length, 1); // no second way in
  // The ?listing= fast path paints only an active, non-test listing.
  assert.match(html, /if \(str\('status'\) !== 'active'\) return null;/);
});

test("HOME For You ranking (js/feed-rank.js) never ranks a hidden listing", () => {
  const R = require(path.join(REPO, "js/feed-rank.js"));
  const box = {window: {}};
  vm.runInNewContext(fs.readFileSync(path.join(REPO, "js/feed-rank-config.js"), "utf8"), box);
  const items = [live(), hiddenTest()];
  const res = R.rank(items, {now: NOW, seed: "s", cfg: box.window.TB_FEED_CONFIG, catalog: items});
  assert.deepEqual(res.list.map((p) => p.id), ["L_live"]);
});

test("META catalog feed (metaFeed): hidden row dropped; the query reads active/pending/sold only", () => {
  const F = require("../../metaFeed.js")._feed;
  assert.equal(F.feedEligibleStatus(hiddenTest(), NOW), false);
  const built = F.buildFeedCsv([live(), hiddenTest()], new Set(), NOW, {});
  assert.equal(built.rows, 1);
  assert.ok(built.csv.includes("L_live") && !built.csv.includes("L_hidden"));
  const src = fs.readFileSync(path.join(__dirname, "../../metaFeed.js"), "utf8");
  const q = src.slice(src.indexOf("async function loadListings"), src.indexOf("async function loadSellerBlocks"));
  assert.deepEqual([...q.matchAll(/where\("status", "==", "(\w+)"\)/g)].map((x) => x[1]), ["active", "pending", "sold"]);
});

test("TIKTOK catalog (tiktokCatalog + legacy tiktokFeed): hidden row dropped", () => {
  const T = require("../../tiktokCatalog.js")._tiktok;
  const F = require("../../metaFeed.js")._feed;
  const built = T.buildTikTokCsv([live(), hiddenTest()], {testSellers: new Set(), blocks: null, now: NOW,
    bucketName: T.BUCKET, generations: new Map()});
  assert.ok(built.csv.includes("L_live") && !built.csv.includes("L_hidden"), built.csv.slice(0, 300));
  const legacy = F.toTikTokCsv(F.buildFeedCsv([live(), hiddenTest()], new Set(), NOW, {jpgFirst: true}).csv);
  assert.ok(legacy.includes("L_live") && !legacy.includes("L_hidden"));
});

test("SITEMAP (regenerateSitemap): the listing query is status == active", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../sitemapRegenerator.js"), "utf8");
  const q = src.slice(src.indexOf("exports.regenerateSitemap"), src.indexOf("const xml = buildSitemapXml"));
  assert.match(q, /\.where\("status", "==", "active"\)/);
  assert.equal([...q.matchAll(/\.where\("status"/g)].length, 1);
});

test("STATIC listing pages + build sitemap (scripts/generate-listing-pages.mjs): hidden gets no page and no URL", async () => {
  const G = await import(path.join(REPO, "scripts/generate-listing-pages.mjs"));
  const vals = G.LISTINGS_QUERY.structuredQuery.where.fieldFilter.value.arrayValue.values.map((v) => v.stringValue);
  assert.deepEqual(vals, ["active", "pending", "sold"]);
  const rows = [live(), hiddenTest(), live({id: "L_sold", status: "sold"})].map((l) => ({document: {
    name: "projects/p/databases/(default)/documents/listings/" + l.id,
    fields: {title: {stringValue: l.title}, status: {stringValue: l.status}, sellerId: {stringValue: l.sellerId},
      ask: {integerValue: String(l.ask)}, ...(l.hiddenReason ? {hiddenReason: {stringValue: l.hiddenReason}} : {})}}}));
  const all = G.parseRows(rows);
  const pub = G.publicListings(all, () => false);
  assert.deepEqual(pub.map((l) => l.id), ["L_live", "L_sold"]);
  // A QA listing that is NOT hidden is still dropped by the test filter.
  assert.deepEqual(G.publicListings(all, (l) => l.id === "L_live").map((l) => l.id), ["L_sold"]);
  const prev = process.cwd();
  process.chdir(REPO);
  try {
    const xml = G.buildSitemap(pub);
    assert.ok(xml.includes("/listing/L_live/") && !xml.includes("L_hidden") && !xml.includes("/listing/L_sold/"));
  } finally { process.chdir(prev); }
});

test("FEATURED SHOPS (js/featured-shops.js) renders curated shops, never listings", () => {
  const src = fs.readFileSync(path.join(REPO, "js/featured-shops.js"), "utf8");
  assert.match(src, /collection\(getFirestore\(getApp\(\)\), 'featuredShops'\)/);
  assert.equal(/'listings'/.test(src), false, "no listings query in the Featured Shops loader");
});

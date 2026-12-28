"use strict";
// CI pre-render of listing pages + sitemaps (2026-12-17):
// scripts/generate-listing-pages.mjs and scripts/check-sitemap.mjs.
// Paging, the fail-closed rules, the QA filter without Firebase Auth, the
// sold 30-day noindex, the sitemap split, and the publish check.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ta = require("../../lib/testAccounts");

const REPO = path.join(__dirname, "..", "..", "..");
const load = () => import(path.join(REPO, "scripts/generate-listing-pages.mjs"));
const loadCheck = () => import(path.join(REPO, "scripts/check-sitemap.mjs"));
const NOW = Date.parse("2026-12-17T12:00:00Z");
const DAY = 86400e3;
const docName = (id) => `projects/teebox-market/databases/(default)/documents/listings/${id}`;
const row = (id, f = {}) => ({document: {name: docName(id), fields: {
  title: {stringValue: f.title || "Club " + id}, status: {stringValue: f.status || "active"},
  sellerId: {stringValue: f.sellerId || "seller1"}, ask: {integerValue: String(f.ask || 100)},
  ...(f.updatedAt ? {updatedAt: {timestampValue: f.updatedAt}} : {}),
  ...(f.isTestListing ? {isTestListing: {booleanValue: true}} : {})}}});

test("query: same status filter, ordered by document name, 300 a page; startAt is AFTER the last doc", async () => {
  const G = await load();
  const sq = G.LISTINGS_QUERY.structuredQuery;
  assert.deepEqual(sq.where.fieldFilter.value.arrayValue.values.map((v) => v.stringValue), ["active", "pending", "sold"]);
  assert.equal(sq.orderBy[0].field.fieldPath, "__name__");
  assert.equal(sq.limit, 300);
  assert.equal(G.pageQuery(G.LISTINGS_QUERY, null).structuredQuery.startAt, undefined);
  const q = G.pageQuery(G.LISTINGS_QUERY, docName("x"));
  assert.deepEqual(q.structuredQuery.startAt, {values: [{referenceValue: docName("x")}], before: false});
  assert.equal(G.LISTINGS_QUERY.structuredQuery.startAt, undefined, "base query is not mutated");
});

test("paging: reads every page (no 500 cap) and stops on a short page", async () => {
  const G = await load();
  const ids = Array.from({length: 731}, (_, i) => "L" + String(i).padStart(4, "0"));
  const calls = [];
  const post = async (body) => {
    calls.push(body.structuredQuery.startAt ? body.structuredQuery.startAt.values[0].referenceValue : null);
    const after = calls.at(-1) ? ids.indexOf(calls.at(-1).split("/").pop()) + 1 : 0;
    const page = ids.slice(after, after + body.structuredQuery.limit).map((id) => row(id));
    return page.length ? page : [{readTime: "t"}];
  };
  const docs = await G.runPaged(G.LISTINGS_QUERY, {post, label: "listings"});
  assert.equal(docs.length, 731);
  assert.equal(calls.length, 3);
  assert.equal(new Set(docs.map((d) => d.document.name)).size, 731);
});

test("paging: an exact multiple of 300 needs one more (empty) page, which ends the read", async () => {
  const G = await load();
  let n = 0;
  const post = async () => (n++ < 2 ? Array.from({length: 300}, (_, i) => row(`p${n}_${i}`)) : [{readTime: "t"}]);
  assert.equal((await G.runPaged(G.LISTINGS_QUERY, {post, label: "listings"})).length, 600);
});

test("fail closed: a failed or malformed read throws FailClosed with no data in the message", async () => {
  const G = await load();
  await assert.rejects(G.runPaged(G.LISTINGS_QUERY, {post: async () => { throw new Error("secret body text"); }, label: "listings"}),
    (e) => e instanceof G.FailClosed && e.message === "listings read failed");
  await assert.rejects(G.runPaged(G.LISTINGS_QUERY, {post: async () => ({error: {message: "x"}}), label: "listings"}),
    (e) => e instanceof G.FailClosed && /unexpected shape/.test(e.message));
  let n = 0;
  await assert.rejects(G.runPaged(G.LISTINGS_QUERY, {post: async () => (n++ ? Promise.reject(new G.FailClosed("Firestore read failed (HTTP 403)")) : Array.from({length: 300}, (_, i) => row("a" + i))), label: "listings"}),
    (e) => e.message === "Firestore read failed (HTTP 403)", "a failure on page 2 still fails the whole read");
});

test("fail closed: thresholds (zero, under half of the last live count)", async () => {
  const G = await load();
  assert.equal(G.thresholdProblem(0, 100), "zero active listings");
  assert.equal(G.thresholdProblem(0, 0), "zero active listings");
  assert.match(G.thresholdProblem(49, 100), /49 < 50% of the last live count 100/);
  assert.equal(G.thresholdProblem(50, 100), null);
  assert.equal(G.thresholdProblem(1331, 100), null);
  assert.equal(G.thresholdProblem(5, 0), null, "no listings live before: any non-zero count is fine");
});

test("fail closed: QA_SELLER_UIDS missing or empty", async () => {
  const G = await load();
  for (const v of [undefined, "", " , ,"]) assert.throws(() => G.parseQaUids(v), G.FailClosed);
  assert.deepEqual([...G.parseQaUids(" a, b ,,c ")], ["a", "b", "c"]);
});

test("live baseline: sitemap-listings.xml first, else today's single sitemap.xml, else fail closed", async () => {
  const G = await load();
  const urlset = (n) => `<urlset>${Array.from({length: n}, (_, i) => `<url><loc>https://teeboxmarket.com/listing/x${i}/</loc></url>`).join("")}<url><loc>https://teeboxmarket.com/</loc></url></urlset>`;
  const site = (map) => async (u) => map[u.split("/").pop()] || {status: 404, text: ""};
  assert.deepEqual(await G.liveBaseline(site({"sitemap-listings.xml": {status: 200, text: urlset(1200)}})), {count: 1200, from: "sitemap-listings.xml"});
  assert.deepEqual(await G.liveBaseline(site({"sitemap.xml": {status: 200, text: urlset(100)}})), {count: 100, from: "sitemap.xml"});
  await assert.rejects(G.liveBaseline(site({"sitemap-listings.xml": {status: 503, text: ""}})), G.FailClosed);
  await assert.rejects(G.liveBaseline(site({"sitemap.xml": {status: 200, text: "<sitemapindex/>"}})), G.FailClosed,
    "an index without sitemap-listings.xml is wrong, not zero");
  await assert.rejects(G.liveBaseline(site({})), G.FailClosed);
});

test("QA filter without Auth: listing flags, QA prefixes, flagged users and the secret's uids all drop out", async () => {
  const G = await load();
  const all = G.parseRows([row("L_ok"), row("L_flag", {isTestListing: true}), row("qa_1"),
    row("L_pfx", {sellerId: "pwbuyer_9"}), row("L_secret", {sellerId: "emailOnlyQa"}), row("L_fs", {sellerId: "flaggedUser"}),
    row("L_hidden", {status: "hidden"})]);
  const pub = G.publicListings(all, G.testFilter(ta, new Set(["emailOnlyQa", "flaggedUser"])));
  assert.deepEqual(pub.map((l) => l.id), ["L_ok"]);
});

test("sold pages: noindex 30+ days after updatedAt (or with no date); active/pending never", async () => {
  const G = await load();
  const at = (d) => new Date(NOW - d * DAY).toISOString();
  assert.equal(G.soldNoindex({status: "sold", updatedAt: at(29)}, NOW), false);
  assert.equal(G.soldNoindex({status: "sold", updatedAt: at(30)}, NOW), true);
  assert.equal(G.soldNoindex({status: "sold"}, NOW), true);
  assert.equal(G.soldNoindex({status: "pending", updatedAt: at(90)}, NOW), false);
  assert.equal(G.soldNoindex({status: "active", updatedAt: at(90)}, NOW), false);
  const [old, fresh, pend] = G.parseRows([row("S1", {status: "sold", updatedAt: at(45)}), row("S2", {status: "sold", updatedAt: at(3)}), row("P1", {status: "pending"})]);
  const prev = process.cwd(); process.chdir(REPO);
  try {
    assert.match(G.listingPage(old, NOW), /<meta name="robots" content="noindex" \/>/);
    assert.doesNotMatch(G.listingPage(fresh, NOW), /noindex/);
    assert.match(G.listingPage(fresh, NOW), /class="cond">Sold</);
    assert.match(G.listingPage(pend, NOW), /class="cond">Pending</);
    assert.match(G.listingPage(old, NOW), /<link rel="canonical" href="https:\/\/teeboxmarket.com\/listing\/S1\/" \/>/);
  } finally { process.chdir(prev); }
});

test("sitemaps: index -> pages + listings; listings are active only, with lastmod", async () => {
  const G = await load();
  const all = G.parseRows([row("A1", {updatedAt: "2026-12-16T10:00:00Z"}), row("A2"), row("S1", {status: "sold"}), row("P1", {status: "pending"})]);
  const xml = G.buildSitemap(all);
  assert.equal(G.countListingUrls(xml), 2);
  assert.match(xml, /<loc>https:\/\/teeboxmarket.com\/listing\/A1\/<\/loc>\n    <lastmod>2026-12-16T10:00:00.000Z<\/lastmod>/);
  assert.ok(!xml.includes("/S1/") && !xml.includes("/P1/"));
  const idx = G.buildSitemapIndex(NOW);
  assert.match(idx, /<sitemapindex/);
  assert.deepEqual([...idx.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]),
    ["https://teeboxmarket.com/sitemap-pages.xml", "https://teeboxmarket.com/sitemap-listings.xml"]);
  const prev = process.cwd(); process.chdir(REPO);
  try {
    const pages = G.buildPagesSitemap();
    assert.equal(G.countListingUrls(pages), 0, "no listing URLs in the pages sitemap");
    assert.match(pages, /<loc>https:\/\/teeboxmarket.com\/<\/loc>/);
  } finally { process.chdir(prev); }
});

test("publish check: a good build passes; a missing page, a foreign canonical or a noindex page in the sitemap fails", async () => {
  const G = await load();
  const C = await loadCheck();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seo-check-"));
  try {
    const all = G.parseRows([row("A1"), row("A2"), row("S1", {status: "sold"})]);
    const prev = process.cwd(); process.chdir(REPO);
    let pagesXml;
    try {
      for (const l of all) {
        fs.mkdirSync(path.join(dir, "listing", l.id), {recursive: true});
        fs.writeFileSync(path.join(dir, "listing", l.id, "index.html"), G.listingPage(l, NOW));
      }
      pagesXml = '<urlset><url><loc>https://teeboxmarket.com/</loc></url><url><loc>https://teeboxmarket.com/brand/titleist</loc></url></urlset>';
    } finally { process.chdir(prev); }
    fs.writeFileSync(path.join(dir, "index.html"), '<link rel="canonical" href="https://teeboxmarket.com/" />');
    fs.mkdirSync(path.join(dir, "brand"));
    fs.writeFileSync(path.join(dir, "brand", "titleist.html"), '<link rel="canonical" href="https://teeboxmarket.com/brand/titleist" />');
    fs.writeFileSync(path.join(dir, "sitemap-pages.xml"), pagesXml);
    fs.writeFileSync(path.join(dir, "sitemap-listings.xml"), G.buildSitemap(all));
    fs.writeFileSync(path.join(dir, "sitemap.xml"), G.buildSitemapIndex(NOW));
    let r = C.checkSite(dir);
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.counts, {pages: 2, listings: 2, listingFiles: 3});

    fs.writeFileSync(path.join(dir, "brand", "titleist.html"), '<link rel="canonical" href="https://teeboxmarket.com/brand/other" />');
    assert.match(C.checkSite(dir).problems[0], /canonical is not self: .*titleist/);
    fs.writeFileSync(path.join(dir, "brand", "titleist.html"), '<link rel="canonical" href="https://teeboxmarket.com/brand/titleist" /><meta name="robots" content="noindex" />');
    assert.match(C.checkSite(dir).problems[0], /noindex page in sitemap/);
    fs.writeFileSync(path.join(dir, "brand", "titleist.html"), '<link rel="canonical" href="https://teeboxmarket.com/brand/titleist" />');
    fs.rmSync(path.join(dir, "listing", "A2"), {recursive: true});
    r = C.checkSite(dir);
    assert.ok(r.problems.some((p) => /no page for .*\/listing\/A2\//.test(p)));
    fs.writeFileSync(path.join(dir, "sitemap.xml"), "<urlset></urlset>");
    assert.ok(C.checkSite(dir).problems.includes("sitemap.xml is not the expected sitemap index"));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test("public logs: the scripts never print documents, rows, uids or tokens", () => {
  for (const f of ["scripts/generate-listing-pages.mjs", "scripts/check-sitemap.mjs"]) {
    const src = fs.readFileSync(path.join(REPO, f), "utf8");
    const prints = [...src.matchAll(/console\.(log|error|warn|info|debug)\(([^;]*)\);/g)].map((m) => m[2]);
    assert.ok(prints.length > 0, f);
    for (const p of prints) {
      assert.doesNotMatch(p, /JSON\.stringify|\brows\b|\bdocs\b|\.document\b|TOKEN|token\b|qaUids\]|secretUids\]|\bl\.(title|sellerId|desc)|e\.stack/, `${f}: ${p}`);
    }
  }
});

test("pages.yml: builds and publishes only; keyless auth pinned; generator after build-public; no commit/push", () => {
  const y = fs.readFileSync(path.join(REPO, ".github/workflows/pages.yml"), "utf8");
  assert.match(y, /cron: "17 \*\/2 \* \* \*"/);
  assert.match(y, /google-github-actions\/auth@[0-9a-f]{40}/);
  assert.match(y, /create_credentials_file: false/);
  assert.doesNotMatch(y, /credentials_json|git push|git commit|contents: write/);
  assert.equal([...y.matchAll(/upload-pages-artifact|upload-artifact/g)].length, 1, "the built site is the only artifact");
  const order = ["build-public.mjs", "generate-listing-pages.mjs --out public-web", "check-sitemap.mjs public-web", "upload-pages-artifact"].map((s) => y.indexOf(s));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), "order: build-public, generate, check, upload");
});

// 2026-12-27: links between pages (brand hubs -> listings, listings -> related).
const P = "https://firebasestorage.googleapis.com/v0/b/x/o/p.jpg";
const L = (id, o = {}) => ({id, title: `Ping club ${id}`, brand: "Ping", cat: "clubs", specCategory: "putter", ask: 80, condition: "Good",
  status: "active", photo: P, photoVariants: {}, specs: {}, updatedAt: `2026-12-${String(10 + Number(id.slice(1))).padStart(2, "0")}T00:00:00Z`, ...o});

test("related listings: active only, never itself, same brand and kind first, at most 6", async () => {
  const g = await load();
  const all = [L("a1"), L("a2"), L("a3", {status: "sold"}), L("a4", {status: "pending"}), L("a5", {photo: null}),
    L("a6", {specCategory: "driver"}), L("a7", {brand: "Odyssey"}), L("a8"), L("a9", {brand: "Titleist", specCategory: "wedge"})];
  const idx = g.relatedIndex(all);
  const r = g.relatedFor(all[0], idx).map((x) => x.id);
  assert.deepEqual(r, ["a8", "a2", "a6", "a7"]); // same brand + kind (newest first), then same brand, then same kind
  assert.ok(!r.includes("a1") && !r.includes("a3") && !r.includes("a4") && !r.includes("a5"));
  const many = Array.from({length: 12}, (_, i) => L("b" + i));
  assert.equal(g.relatedFor(many[0], g.relatedIndex(many)).length, 6);
  assert.deepEqual(g.relatedFor(all[0], null), []);
});

test("listing page: visible breadcrumb and related links; brand link only when the hub exists", async () => {
  const g = await load();
  const cwd = process.cwd(); process.chdir(REPO);
  try {
    const html = g.listingPage(L("a1"), Date.now(), [L("a2"), L("a8")]);
    assert.match(html, /<nav class="crumbs" aria-label="Breadcrumb"><a href="\/">Home<\/a>.*<a href="\/brand\/ping">Ping<\/a>/);
    assert.equal((html.split('<section class="related">')[1].match(/href="\/listing\/a[28]\/"/g) || []).length, 2);
    const noHub = g.listingPage(L("a1", {brand: "No Such Brand Co"}), Date.now(), []);
    assert.ok(!/href="\/brand\//.test(noHub));
    assert.ok(!/class="related"/.test(noHub));
  } finally { process.chdir(cwd); }
});

test("brand hub: up to 24 active listings as plain links, rules read from the page", async () => {
  const g = await load();
  const hub = fs.readFileSync(path.join(REPO, "brand/ping.html"), "utf8");
  const cat = fs.readFileSync(path.join(REPO, "brand/ping-drivers.html"), "utf8");
  assert.deepEqual(g.hubSpec(hub), {brand: "Ping", category: "", byBrand: true});
  assert.deepEqual(g.hubSpec(cat), {brand: "Ping", category: "Drivers", byBrand: true});
  assert.equal(g.hubSpec("<html></html>"), null);
  const all = [...Array.from({length: 30}, (_, i) => L("c" + i)), L("d1", {status: "sold"}), L("d2", {brand: "Odyssey"}), L("d3", {specCategory: "driver"})];
  const items = g.hubListings(g.hubSpec(hub), all);
  assert.equal(items.length, 24);
  assert.ok(items.every((x) => x.status === "active" && x.brand === "Ping"));
  assert.deepEqual(g.hubListings(g.hubSpec(cat), all).map((x) => x.id), ["d3"]);
  const out = g.withHubListings(hub, items);
  assert.equal((out.match(/class="listing-card" href="\/listing\/[a-z0-9]+\/"/g) || []).length, 24);
  assert.ok(!/photo skeleton/.test(out));
  assert.match(out, /function renderEmpty\(\) \{ if \(grid\.dataset\.static\) return;/);
  assert.ok(!/renderListings\(items\) \{ if \(items\.length </.test(out)); // brand-only page: the live read wins
  assert.match(g.withHubListings(cat, [all[0]]), /function renderListings\(items\) \{ if \(items\.length < Number\(grid\.dataset\.static/); // category page keeps the fuller list
  assert.equal(g.withHubListings(hub, []), hub); // nothing to link: page untouched
  assert.equal(g.withHubListings(out, items), out); // already filled: never doubled
});

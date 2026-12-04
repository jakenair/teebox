// r182: static per-listing SEO pages + sitemap regeneration (build:web step).
//
// GitHub Pages serves the REPO ROOT, so pages are written to /listing/<id>/
// index.html in the repo (committed like brand/ and reads/). Every ?listing=
// deep link serves the identical SPA shell — query-param URLs can never be
// indexed as distinct pages — so each active listing gets a real static URL
// with unique <title>/meta/OG/Product JSON-LD and a crawlable path from the
// feed cards' <a href> (see .product-name-link in index.html).
//
// Also regenerates sitemap.xml: static base + brand/*.html + reads/*.html +
// generated listing URLs. Reads Firestore via REST using the local gcloud
// ADC token (build runs on the deploy machine). FAIL-SOFT: any error leaves
// the existing pages/sitemap untouched so a network blip can't break builds.
//
// Staleness is accepted (Jake, 2026-07-30): pages regenerate on each
// build/push, not on each listing change — infrastructure so listings are
// born indexable, not a live mirror.
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync, readdirSync, rmSync, existsSync } from "node:fs";

const SITE = "https://teeboxmarket.com";
const esc = (s) => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function fetchActiveListings() {
  const token = execSync("gcloud auth print-access-token", { encoding: "utf8" }).trim();
  const body = JSON.stringify({
    structuredQuery: {
      from: [{ collectionId: "listings" }],
      // r346: sold + pending pages too, so every catalog-feed link (Meta keeps
      // retired items as "out of stock" rather than dropping them) resolves to
      // a real page instead of the 404 → ?listing= redirect. Sitemap stays
      // active-only below.
      where: { fieldFilter: { field: { fieldPath: "status" }, op: "IN", value: { arrayValue: { values: [
        { stringValue: "active" }, { stringValue: "pending" }, { stringValue: "sold" } ] } } } },
      limit: 500,
    },
  });
  const out = execSync(
    `curl -s -X POST "https://firestore.googleapis.com/v1/projects/teebox-market/databases/(default)/documents:runQuery" -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '${body.replace(/'/g, "'\\''")}'`,
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const rows = JSON.parse(out);
  const listings = [];
  for (const r of rows) {
    const d = r.document;
    if (!d) continue;
    const f = d.fields || {};
    const v = (k) => { const x = f[k] || {}; return x.stringValue ?? x.integerValue ?? x.doubleValue ?? null; };
    const photos = ((f.photos || {}).arrayValue || {}).values || [];
    listings.push({
      id: d.name.split("/").pop(),
      title: v("title") || "Golf gear",
      brand: v("brand") || "",
      cat: v("cat") || "accessories",
      ask: Number(v("ask") || 0),
      condition: v("condition") || "",
      status: v("status") || "active",
      desc: v("desc") || "",
      photo: photos.length ? photos[0].stringValue : null,
      specCategory: v("specCategory") || "",
      sellerId: v("sellerId") || "",
      isTest: ((f.isTest || {}).booleanValue === true) || ((f.isTestListing || {}).booleanValue === true),
      specs: Object.fromEntries(Object.entries(((f.specs || {}).mapValue || {}).fields || {})
        .map(([k, x]) => [k, x.stringValue ?? x.integerValue ?? x.doubleValue ?? ""])
        .filter(([, x]) => String(x).trim())),
    });
  }
  return listings;
}

// r417: category + spec rows on the static page (Shafts launch). Category
// text mirrors functions/metaFeed.js PRODUCT_TYPE; spec labels mirror the
// sell form (js/app-auth.js SPEC_SCHEMA) for the keys worth showing.
const CATEGORY_TEXT = {
  clubs: "Golf > Clubs", bags: "Golf > Bags", balls: "Golf > Balls", headcovers: "Golf > Headcovers",
  accessories: "Golf > Accessories", apparel: "Golf > Apparel", shoes: "Golf > Shoes", shafts: "Golf > Shafts",
};
const SPEC_TEXT = [
  ["model", "Model"], ["clubType", "Fits"], ["loft", "Loft"], ["flex", "Flex"], ["weight", "Weight (g)"],
  ["tipSize", "Tip size"], ["length", "Length"], ["adapter", "Adapter"], ["shaftType", "Shaft type"],
  ["shaftBrand", "Shaft brand"], ["shaftModel", "Shaft model"], ["dexterity", "Dexterity"], ["size", "Size"],
];
function listingPage(l) {
  const category = CATEGORY_TEXT[l.cat] || "";
  const specRows = SPEC_TEXT.filter(([k]) => l.specs && l.specs[k]).slice(0, 10);
  const name = esc(l.title);
  const brand = esc(l.brand);
  const desc = esc((l.desc || `${l.brand} ${l.title} — used golf gear on TeeBox.`).slice(0, 155));
  const url = `${SITE}/listing/${l.id}/`;
  const img = l.photo && /^https:\/\/(firebasestorage\.googleapis\.com|[a-z0-9-]+\.firebasestorage\.app)\//.test(l.photo) ? esc(l.photo) : `${SITE}/icon-512.png`;
  const jsonld = JSON.stringify({
    "@context": "https://schema.org", "@type": "Product",
    name: l.title, ...(l.brand ? { brand: { "@type": "Brand", name: l.brand } } : {}),
    ...(category ? { category } : {}),
    ...(specRows.length ? { additionalProperty: specRows.map(([k, label]) => ({ "@type": "PropertyValue", name: label, value: String(l.specs[k]) })) } : {}),
    image: l.photo || undefined, description: (l.desc || "").slice(0, 500) || undefined,
    offers: { "@type": "Offer", price: String(l.ask), priceCurrency: "USD",
      availability: l.status === "active" ? "https://schema.org/InStock" : "https://schema.org/SoldOut", url },
  });
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${name}${brand ? ` — ${brand}` : ""} | TeeBox Market</title>
<meta name="description" content="${desc}" />
<link rel="canonical" href="${url}" />
<meta name="theme-color" content="#0b1a0e" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<meta name="apple-itunes-app" content="app-id=6763954448, app-argument=${SITE}/?listing=${l.id}" />
<meta property="og:type" content="product" />
<meta property="og:site_name" content="TeeBox" />
<meta property="og:title" content="${name}${brand ? ` — ${brand}` : ""}" />
<meta property="og:description" content="${desc}" />
<meta property="og:url" content="${url}" />
<meta property="og:image" content="${img}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${name}" />
<meta name="twitter:image" content="${img}" />
<script type="application/ld+json">${jsonld}</script>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@500;600&family=DM+Sans:wght@400;500&display=swap" />
<!-- 2.6.7: the same tokens as the app (one tokens file). -->
<link rel="stylesheet" href="/assets/tokens.css" />
<style>
  * { box-sizing:border-box; margin:0; padding:0; }
  body { font-family:var(--font-body); font-size:var(--text-md); background:var(--cream); color:var(--gray-900); line-height:1.5; }
  header { border-bottom:1px solid var(--gray-200); padding:var(--space-4) var(--space-5); }
  header a { color:var(--gray-900); font-family:var(--font-display); font-weight:600; font-size:var(--text-lg); text-decoration:none; }
  header a span { color:var(--gold-500); }
  main { max-width:1120px; margin:0 auto; padding:var(--space-5) var(--space-4) var(--space-7); }
  .l { display:grid; grid-template-columns:minmax(0,1fr); gap:var(--space-5); align-items:start; }
  @media (min-width:900px) { main { padding:var(--space-6) var(--space-5) var(--space-8); } .l { grid-template-columns:minmax(0,1.15fr) minmax(0,1fr); gap:var(--space-6); } }
  /* 2026-12-03: height follows the width (the 600x600 attributes squashed tall photos). */
  img.photo { width:100%; height:auto; aspect-ratio:1 / 1; object-fit:cover; border-radius:var(--radius-card); background:var(--white); display:block; }
  .brand { font-size:var(--text-sm); color:var(--gray-600); margin-bottom:4px; }
  h1 { font-family:var(--font-display); font-size:var(--text-lg); font-weight:500; line-height:1.25; margin:0 0 var(--space-2); }
  .price { font-family:var(--font-display); font-size:var(--text-lg); font-weight:500; }
  .cond { font-family:var(--font-body); font-size:var(--text-sm); font-weight:400; color:var(--gray-600); margin-left:var(--space-2); }
  p.desc { margin:var(--space-5) 0 0; color:var(--gray-900); }
  .cta { display:flex; align-items:center; justify-content:center; min-height:44px; margin-top:var(--space-4); background:var(--green-700); color:var(--white); border-radius:var(--radius-btn); padding:0 var(--space-5); font-weight:500; font-size:var(--text-sm); text-decoration:none; }
  .cta:hover { background:var(--gray-900); }
  dl.specs { display:grid; grid-template-columns:auto 1fr; gap:var(--space-2) var(--space-4); margin:var(--space-5) 0 0; font-size:var(--text-sm); }
  dl.specs dt { color:var(--gray-600); font-weight:400; }
  dl.specs dd { margin:0; }
  .fine { font-size:var(--text-xs); color:var(--gray-600); margin-top:var(--space-2); }
</style>
<!-- Meta Pixel (web only): loader no-ops in the native shell — see /fb-pixel.js -->
<script defer src="/fb-pixel.js"></script>
<noscript><img height="1" width="1" style="display:none" src="https://www.facebook.com/tr?id=4535316483381655&ev=PageView&noscript=1" /></noscript>
</head>
<body>
<header><a href="/"><span>Tee</span>Box</a></header>
<main><div class="l">
  ${l.photo ? `<img class="photo" src="${img}" alt="${name}" width="600" height="600" />` : ""}
  <div>
  ${brand ? `<div class="brand">${brand}</div>` : ""}
  <h1>${name}</h1>
  <div class="price">$${Number(l.ask).toLocaleString()}${l.status !== "active" ? `<span class="cond">Sold</span>` : l.condition ? `<span class="cond">${esc(l.condition)}</span>` : ""}</div>
  <a class="cta" href="/?listing=${l.id}">${l.status === "active" ? "View &amp; buy on TeeBox" : "See similar on TeeBox"} &rarr;</a>
  <div class="fine">Stripe-secured checkout &middot; 7-day dispute window &middot; 8.5% seller fee</div>
  ${specRows.length ? `<dl class="specs">${specRows.map(([k, label]) => `<dt>${esc(label)}</dt><dd>${esc(String(l.specs[k]).slice(0, 120))}</dd>`).join("")}</dl>` : ""}
  ${l.desc ? `<p class="desc">${esc(l.desc.slice(0, 600))}</p>` : ""}
  </div>
</div></main>
</body>
</html>
`;
}

function buildSitemap(listings) {
  const urls = [
    { loc: `${SITE}/`, cf: "daily", pr: "1.0" },
    { loc: `${SITE}/bingo.html`, cf: "daily", pr: "0.7" },
    { loc: `${SITE}/privacy.html`, cf: "monthly", pr: "0.3" },
  ];
  for (const f of readdirSync("brand").filter((x) => x.endsWith(".html")).sort()) {
    urls.push({ loc: `${SITE}/brand/${f.replace(/\.html$/, "")}`, cf: "daily", pr: "0.8" });
  }
  for (const f of readdirSync("reads").filter((x) => x.endsWith(".html") && x !== "index.html").sort()) {
    urls.push({ loc: `${SITE}/reads/${f}`, cf: "weekly", pr: "0.7" });
  }
  urls.push({ loc: `${SITE}/reads/`, cf: "weekly", pr: "0.6" });
  for (const l of listings) {
    if (l.status && l.status !== "active") continue; // sold/pending pages exist but are not sitemap-worthy
    urls.push({ loc: `${SITE}/listing/${l.id}/`, cf: "daily", pr: "0.9" });
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map((u) => `  <url>\n    <loc>${u.loc}</loc>\n    <changefreq>${u.cf}</changefreq>\n    <priority>${u.pr}</priority>\n  </url>`).join("\n") +
    `\n</urlset>\n`;
}

// 2026-11-16: QA listings never get a public page or sitemap URL. Uses the
// shared functions/lib/testAccounts.js (flagged users + QA Auth emails + QA
// ids). If test accounts can't be loaded, generation is skipped (fail-soft,
// existing pages untouched) rather than risk publishing a QA listing.
async function loadTestFilter() {
  const { createRequire } = await import("node:module");
  const req = createRequire(new URL("../functions/package.json", import.meta.url));
  const admin = req("firebase-admin");
  if (!admin.apps.length) admin.initializeApp({ projectId: "teebox-market", credential: admin.credential.applicationDefault() });
  const ta = req("./lib/testAccounts.js");
  const uids = await ta.loadTestUids({ db: admin.firestore(), auth: admin.auth() });
  return (l) => ta.isTestListingDoc(l, l.id) || (l.sellerId && uids.has(l.sellerId));
}

try {
  const isTest = await loadTestFilter();
  const all = fetchActiveListings();
  const listings = all.filter((l) => !isTest(l));
  if (all.length !== listings.length) console.log(`  (skipped ${all.length - listings.length} QA listing(s))`);
  if (!listings.length) throw new Error("zero active listings returned — refusing to wipe pages");
  if (existsSync("listing")) rmSync("listing", { recursive: true });
  for (const l of listings) {
    mkdirSync(`listing/${l.id}`, { recursive: true });
    writeFileSync(`listing/${l.id}/index.html`, listingPage(l));
  }
  writeFileSync("sitemap.xml", buildSitemap(listings));
  console.log(`✓ ${listings.length} listing pages + sitemap.xml (${listings.length} listing URLs + brand + reads)`);
} catch (e) {
  console.warn(`⚠ listing-page generation skipped (${e.message}) — existing pages/sitemap left untouched`);
}

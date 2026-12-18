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
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SITE = "https://teeboxmarket.com";
const esc = (s) => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// The runQuery body (exported so the emulator test runs the very same query).
export const LISTINGS_QUERY = {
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
};

function fetchActiveListings() {
  const token = execSync("gcloud auth print-access-token", { encoding: "utf8" }).trim();
  const body = JSON.stringify(LISTINGS_QUERY);
  const out = execSync(
    `curl -s -X POST "https://firestore.googleapis.com/v1/projects/teebox-market/databases/(default)/documents:runQuery" -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '${body.replace(/'/g, "'\\''")}'`,
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return parseRows(JSON.parse(out));
}

// Firestore REST runQuery rows -> plain listing objects. Pure (exported for
// functions/test/unit/testListingsHidden.test.js).
export function parseRows(rows) {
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
      hiddenReason: v("hiddenReason") || "",
      desc: v("desc") || "",
      photo: photos.length ? photos[0].stringValue : null,
      // 2026-12-05 perf: photo 1's resized webp copies (w400/w800/w1200), when
      // the variants function has made them. The page shows one; og:image and
      // JSON-LD keep the original.
      photoVariants: Object.fromEntries(Object.entries(((((((f.photoVariants || {}).mapValue || {}).fields || {})["0"] || {}).mapValue || {}).fields) || {})
        .map(([k, x]) => [k, x.stringValue || ""]).filter(([k, u]) => /^w(400|800|1200)$/.test(k) && u)),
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
// r499 SEO: our condition grades -> schema.org OfferItemCondition. Only "New
// with Tags" is new; every other grade is used. Unknown grades are left out.
const CONDITION_SCHEMA = {
  "new with tags": "https://schema.org/NewCondition", "new": "https://schema.org/NewCondition",
  "like new": "https://schema.org/UsedCondition", "excellent": "https://schema.org/UsedCondition",
  "very good": "https://schema.org/UsedCondition", "good": "https://schema.org/UsedCondition",
  "fair": "https://schema.org/UsedCondition", "poor": "https://schema.org/UsedCondition",
};
export const conditionSchema = (c) => CONDITION_SCHEMA[String(c || "").trim().toLowerCase()] || "";
// Brand hub for the breadcrumb, only when brand/<slug>.html exists ("Scotty
// Cameron" -> scotty-cameron, "Holderness & Bourne" -> holderness-bourne).
export const brandSlug = (b) => String(b || "").toLowerCase().replace(/&/g, " ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const hubExists = (slug) => !!slug && existsSync(`brand/${slug}.html`);

export function listingPage(l) {
  const category = CATEGORY_TEXT[l.cat] || "";
  const specRows = SPEC_TEXT.filter(([k]) => l.specs && l.specs[k]).slice(0, 10);
  const name = esc(l.title);
  const brand = esc(l.brand);
  const desc = esc((l.desc || `${l.brand} ${l.title} — used golf gear on TeeBox.`).slice(0, 155));
  const url = `${SITE}/listing/${l.id}/`;
  const okPhoto = (u) => !!u && /^https:\/\/(firebasestorage\.googleapis\.com|[a-z0-9-]+\.firebasestorage\.app)\//.test(u);
  const img = okPhoto(l.photo) ? esc(l.photo) : `${SITE}/icon-512.png`;
  // 2026-12-05 perf: the on-page photo was the full original (170 KB for a
  // typical phone photo) and was the page's LCP. Use the 1200px variant when it
  // exists (~45 KB); otherwise the original, as before. No srcset: the variant
  // names give the LONGER side, not the width (a portrait "w800" is 600 wide),
  // so w-descriptors would overstate the width and pick a blurrier copy.
  const pv = l.photoVariants || {};
  const heroSrc = okPhoto(pv.w1200) ? esc(pv.w1200) : img;
  const cond = conditionSchema(l.condition);
  const slug = brandSlug(l.brand);
  const crumbs = [{ name: "TeeBox", item: `${SITE}/` },
    ...(hubExists(slug) ? [{ name: l.brand, item: `${SITE}/brand/${slug}` }] : []),
    { name: l.title, item: url }];
  const breadcrumb = JSON.stringify({ "@context": "https://schema.org", "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({ "@type": "ListItem", position: i + 1, name: c.name, item: c.item })) });
  const jsonld = JSON.stringify({
    "@context": "https://schema.org", "@type": "Product",
    name: l.title, sku: l.id, ...(l.brand ? { brand: { "@type": "Brand", name: l.brand } } : {}),
    ...(category ? { category } : {}),
    ...(specRows.length ? { additionalProperty: specRows.map(([k, label]) => ({ "@type": "PropertyValue", name: label, value: String(l.specs[k]) })) } : {}),
    image: l.photo || undefined, description: (l.desc || "").slice(0, 500) || undefined,
    ...(cond ? { itemCondition: cond } : {}),
    offers: { "@type": "Offer", price: String(l.ask), priceCurrency: "USD", ...(cond ? { itemCondition: cond } : {}),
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
<script type="application/ld+json">${breadcrumb}</script>
<style>
  :root { --green-950:#0b1a0e; --green-900:#122016; --green-600:#2d5438; --green-700:#22402b;
    --gold-400:#e0b840; --cream:#faf8f3; --gray-500:#7a7a72; --gray-900:#1c1c18; }
  * { box-sizing:border-box; margin:0; padding:0; }
  body { font-family:'DM Sans',system-ui,sans-serif; background:var(--cream); color:var(--gray-900); line-height:1.6; }
  header { background:var(--green-950); padding:1rem 1.4rem; }
  header a { color:#fff; font-family:Georgia,serif; font-weight:900; font-size:1.4rem; text-decoration:none; }
  header a span { color:var(--gold-400); }
  main { max-width:640px; margin:0 auto; padding:1.5rem 1.2rem 3rem; }
  /* 2026-12-03: height follows the width (the 600x600 attributes squashed tall photos). */
  img.photo { width:100%; height:auto; aspect-ratio:1 / 1; object-fit:cover; border-radius:14px; background:#eee; }
  .brand { text-transform:uppercase; letter-spacing:1px; font-size:12px; color:var(--gray-500); font-weight:700; margin-top:1.2rem; }
  h1 { font-family:Georgia,serif; font-size:1.6rem; line-height:1.25; margin:4px 0 8px; }
  .price { font-family:Georgia,serif; font-size:2rem; font-weight:800; }
  .cond { display:inline-block; background:#eaf5ee; color:var(--green-700); border-radius:50px; padding:3px 12px; font-size:12px; font-weight:600; margin-left:10px; vertical-align:middle; }
  p.desc { margin:1rem 0 1.5rem; color:#3c3c38; }
  .cta { display:block; text-align:center; background:var(--green-600); color:#fff; border-radius:10px; padding:14px; font-weight:800; font-size:16px; text-decoration:none; }
  dl.specs { display:grid; grid-template-columns:auto 1fr; gap:4px 14px; margin:1rem 0 0; font-size:14px; }
  dl.specs dt { color:var(--gray-500); font-weight:600; }
  dl.specs dd { margin:0; }
  .fine { font-size:12px; color:var(--gray-500); text-align:center; margin-top:10px; }
</style>
<!-- Meta Pixel (web only): loader no-ops in the native shell — see /fb-pixel.js -->
<script defer src="/fb-pixel.js"></script>
<noscript><img height="1" width="1" style="display:none" src="https://www.facebook.com/tr?id=4535316483381655&ev=PageView&noscript=1" /></noscript>
</head>
<body>
<header><a href="/"><span>Tee</span>Box</a></header>
<main>
  ${l.photo ? `<img class="photo" src="${heroSrc}" alt="${name}" width="600" height="600" fetchpriority="high" />` : ""}
  ${brand ? `<div class="brand">${brand}</div>` : ""}
  <h1>${name}</h1>
  <div class="price">$${Number(l.ask).toLocaleString()}${l.status !== "active" ? `<span class="cond">Sold</span>` : l.condition ? `<span class="cond">${esc(l.condition)}</span>` : ""}</div>
  ${specRows.length ? `<dl class="specs">${specRows.map(([k, label]) => `<dt>${esc(label)}</dt><dd>${esc(String(l.specs[k]).slice(0, 120))}</dd>`).join("")}</dl>` : ""}
  ${l.desc ? `<p class="desc">${esc(l.desc.slice(0, 600))}</p>` : ""}
  <a class="cta" href="/?listing=${l.id}">${l.status === "active" ? "View &amp; buy on TeeBox" : "See similar on TeeBox"} &rarr;</a>
  <div class="fine">Stripe-secured checkout &middot; 7-day dispute window</div>
</main>
</body>
</html>
`;
}

export function buildSitemap(listings) {
  const urls = [
    { loc: `${SITE}/`, cf: "daily", pr: "1.0" },
    { loc: `${SITE}/privacy.html`, cf: "monthly", pr: "0.3" },
  ];
  for (const f of readdirSync("brand").filter((x) => x.endsWith(".html")).sort()) {
    // r499: a hub whose canonical points at another hub is a duplicate; leave it out.
    const canon = (readFileSync(`brand/${f}`, "utf8").match(/<link rel="canonical" href="([^"]+)"/) || [])[1];
    if (canon && canon !== `${SITE}/brand/${f.replace(/\.html$/, "")}`) continue;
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

// The listings that get a public page. The query already asks for
// active/pending/sold only; this repeats it so a hidden listing (status
// "hidden", e.g. a test account's, 2026-12-05) can never get a page or a
// sitemap URL even if the query changes. Pure (exported for tests).
const PAGE_STATUSES = new Set(["active", "pending", "sold"]);
export function publicListings(all, isTest) {
  return (all || []).filter((l) => PAGE_STATUSES.has(l.status || "active") && !isTest(l));
}

async function main() {
  const isTest = await loadTestFilter();
  const all = fetchActiveListings();
  const listings = publicListings(all, isTest);
  if (all.length !== listings.length) console.log(`  (skipped ${all.length - listings.length} QA or hidden listing(s))`);
  if (!listings.length) throw new Error("zero active listings returned — refusing to wipe pages");
  if (existsSync("listing")) rmSync("listing", { recursive: true });
  for (const l of listings) {
    mkdirSync(`listing/${l.id}`, { recursive: true });
    writeFileSync(`listing/${l.id}/index.html`, listingPage(l));
  }
  writeFileSync("sitemap.xml", buildSitemap(listings));
  console.log(`✓ ${listings.length} listing pages + sitemap.xml (${listings.length} listing URLs + brand + reads)`);
}

// Runs only as a script (build:web), not when a test imports the helpers.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (e) {
    console.warn(`⚠ listing-page generation skipped (${e.message}) — existing pages/sitemap left untouched`);
  }
}

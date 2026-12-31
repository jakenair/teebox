// Static per-listing SEO pages + sitemaps (r182; CI pre-render 2026-12-17).
//
// Every ?listing= deep link serves the identical SPA shell, which can't be
// indexed as distinct pages, so each listing gets a real static URL with its
// own <title>/meta/OG/Product JSON-LD and a crawlable path from the feed
// cards' <a href>.
//
// Runs in the Pages workflow (.github/workflows/pages.yml), AFTER
// build-public.mjs, writing into the publish folder. Nothing is committed.
//
//   node scripts/generate-listing-pages.mjs --out public-web   write pages + sitemaps
//   node scripts/generate-listing-pages.mjs --dry-run          read + check, write nothing
//
// Writes <out>/listing/<id>/index.html (active, pending, sold) and
//   <out>/sitemap.xml           sitemap index
//   <out>/sitemap-pages.xml     home, brand hubs, Reads
//   <out>/sitemap-listings.xml  active listings only, <lastmod> from updatedAt
//
// Credentials: GOOGLE_ACCESS_TOKEN (CI: short-lived token for the read-only
// seo-pages-reader account, via keyless Workload Identity Federation), else
// the local `gcloud auth print-access-token`. Firestore reads only; no Auth.
//
// QA filter (no Firebase Auth access, Jake 2026-12-17): listing flags + QA id
// prefixes (functions/lib/testAccounts.js), users.isTestAccount, and the QA
// seller uids in the QA_SELLER_UIDS secret (comma-separated).
//
// FAIL CLOSED (exit 1, nothing written, so Pages keeps the last good site):
// a read fails, QA_SELLER_UIDS is missing, zero active listings, fewer than
// half of the live site's last listing count, or the live count can't be read.
//
// PUBLIC LOGS (the repo is public): print counts and pass/fail only. Never
// print listing or user data, tokens, uids, or raw responses.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const SITE = "https://teeboxmarket.com";
const DOCS = "https://firestore.googleapis.com/v1/projects/teebox-market/databases/(default)/documents";
export const PAGE_SIZE = 300;
export const MIN_RATIO = 0.5;          // fewer than half of the last live count: don't publish
export const SOLD_NOINDEX_DAYS = 30;   // sold pages: noindex 30 days after updatedAt
const MAX_PAGES = 400;                 // 120,000 docs: a runaway-loop guard, not a business limit

/** An error whose message is safe to print in public logs (no data). */
export class FailClosed extends Error {}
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
    // 2026-12-17: no 500 cap. Paged by document name (300 a page, startAt after the last).
    orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
    limit: PAGE_SIZE,
  },
};

// users.isTestAccount == true (ids only).
export const QA_USERS_QUERY = {
  structuredQuery: {
    from: [{ collectionId: "users" }],
    select: { fields: [{ fieldPath: "__name__" }] },
    where: { fieldFilter: { field: { fieldPath: "isTestAccount" }, op: "EQUAL", value: { booleanValue: true } } },
    orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
    limit: PAGE_SIZE,
  },
};

/** The query for the page after `lastName` (a full document name). Pure. */
export function pageQuery(base, lastName) {
  const q = structuredClone(base);
  if (lastName) q.structuredQuery.startAt = { values: [{ referenceValue: lastName }], before: false };
  return q;
}

function accessToken() {
  if (process.env.GOOGLE_ACCESS_TOKEN) return process.env.GOOGLE_ACCESS_TOKEN;
  try {
    return execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new FailClosed("no credentials (GOOGLE_ACCESS_TOKEN unset and gcloud has no token)");
  }
}

/**
 * Every document a query matches, page by page. `post` is injectable for
 * tests. Throws FailClosed on any HTTP or shape error, with only the status.
 */
export async function runPaged(base, { post, label }) {
  const docs = [];
  let last = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    let rows;
    try {
      rows = await post(pageQuery(base, last));
    } catch (e) {
      throw e instanceof FailClosed ? e : new FailClosed(`${label} read failed`);
    }
    if (!Array.isArray(rows)) throw new FailClosed(`${label} read returned an unexpected shape`);
    const got = rows.filter((r) => r && r.document);
    docs.push(...got);
    if (got.length < base.structuredQuery.limit) return docs;
    last = got[got.length - 1].document.name;
  }
  throw new FailClosed(`${label} read did not finish within ${MAX_PAGES} pages`);
}

function firestorePost(token) {
  return async (body) => {
    const r = await fetch(`${DOCS}:runQuery`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new FailClosed(`Firestore read failed (HTTP ${r.status})`);
    return r.json();
  };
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
      updatedAt: (f.updatedAt || {}).timestampValue || null,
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

/** Sold 30+ days ago (by updatedAt; a sold listing with no date counts as old). Pure. */
/** The /s/<id>/ share copy of a listing page: always noindex; canonical stays /listing/<id>/. */
export function sharePage(l, now = Date.now()) {
  const html = listingPage(l, now);
  return html.includes('<meta name="robots" content="noindex" />') ? html :
    html.replace('<meta name="theme-color"', '<meta name="robots" content="noindex" />\n<meta name="theme-color"');
}

export function soldNoindex(l, now = Date.now()) {
  if (l.status !== "sold") return false;
  const t = Date.parse(l.updatedAt || "");
  return !Number.isFinite(t) || now - t >= SOLD_NOINDEX_DAYS * 86400e3;
}

// 2026-12-27 (SEO, links between pages). Listings another page may link to:
// active only (never sold, pending, removed or hidden; QA listings are already
// filtered out before this runs), and with a real photo.
const okPhotoUrl = (u) => !!u && /^https:\/\/(firebasestorage\.googleapis\.com|[a-z0-9-]+\.firebasestorage\.app)\//.test(u);
export const linkable = (l) => !!l && l.status === "active" && okPhotoUrl(l.photo);
const newestFirst = (a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")) || String(a.id).localeCompare(String(b.id));
const cardPrice = (n) => { const v = Number(n); return Number.isFinite(v) && v > 0 ? "$" + v.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 }) : ""; };
const cardPhoto = (l) => esc(okPhotoUrl((l.photoVariants || {}).w400) ? l.photoVariants.w400 : l.photo);

/** Lookup tables for related listings, built once per publish. Pure. */
export function relatedIndex(listings) {
  const byBrand = new Map(); const byKind = new Map();
  const add = (m, k, l) => { if (!k) return; if (!m.has(k)) m.set(k, []); m.get(k).push(l); };
  for (const l of (listings || []).filter(linkable).sort(newestFirst)) {
    add(byBrand, String(l.brand || "").toLowerCase(), l);
    add(byKind, String(l.specCategory || l.cat || "").toLowerCase(), l);
  }
  return { byBrand, byKind };
}
/** Up to `max` other active listings: same brand and kind first, then same brand, then same kind. Pure. */
export function relatedFor(l, index, max = 6) {
  if (!index) return [];
  const brand = String(l.brand || "").toLowerCase(); const kind = String(l.specCategory || l.cat || "").toLowerCase();
  const sameBrand = index.byBrand.get(brand) || []; const sameKind = index.byKind.get(kind) || [];
  const out = []; const seen = new Set([l.id]);
  const take = (list) => { for (const x of list) { if (out.length >= max) return; if (!seen.has(x.id)) { seen.add(x.id); out.push(x); } } };
  take(sameBrand.filter((x) => String(x.specCategory || x.cat || "").toLowerCase() === kind));
  take(sameBrand); take(sameKind);
  return out;
}

// 2026-12-31 Meta ads audit. Static listing pages are written at publish time,
// so a price drop or a sale after the last publish left a stale price and a
// buy button on the page. This script runs in the visitor's browser and:
//   1. carries fbclid, gclid, ttclid and utm_* onto both links into the shop;
//   2. reads the live listing from the public Firestore REST API and updates
//      the price, and swaps Buy Now for Pending / Sold when it is not active.
// Buy Now goes to /?listing=<id>&checkout=1, which js/checkout-guest.js already
// opens as checkout once the listing is showing. "View details" opens the
// listing itself. If the read fails, the published page stays as it is.
export const LISTING_LIVE_SCRIPT = `(function(){
  var m = location.pathname.match(/^\\/(?:listing|s)\\/([A-Za-z0-9_-]{1,64})\\/?$/);
  var id = m ? m[1] : '';
  var cta = document.getElementById('tbCta'), price = document.getElementById('tbPrice');
  var track = [];
  try { new URLSearchParams(location.search).forEach(function(v, n) { if (/^(utm_[a-z]+|fbclid|ttclid|gclid)$/.test(n)) track.push(encodeURIComponent(n) + '=' + encodeURIComponent(v)); }); } catch (e) {}
  function href(checkout) { return '/?listing=' + encodeURIComponent(id) + (checkout ? '&checkout=1' : '') + (track.length ? '&' + track.join('&') : ''); }
  function links() {
    var active = price && price.getAttribute('data-status') === 'active';
    if (cta && id) cta.setAttribute('href', href(active));
    var d = document.getElementById('tbDetails');
    if (d && id) d.setAttribute('href', href(false));
  }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function show(status, ask) {
    if (!price || !cta) return;
    price.setAttribute('data-status', status);
    var amt = price.querySelector('.amt');
    if (amt && isFinite(ask) && ask > 0) amt.textContent = '$' + Number(ask).toLocaleString();
    var cond = price.getAttribute('data-condition') || '';
    var badge = status === 'active' ? cond : status === 'pending' ? 'Pending' : 'Sold';
    var old = price.querySelector('.cond');
    if (old) old.parentNode.removeChild(old);
    if (badge) price.insertAdjacentHTML('beforeend', '<span class="cond">' + esc(badge) + '</span>');
    var d = document.getElementById('tbDetails');
    if (status === 'active') {
      cta.innerHTML = 'Buy Now &rarr;';
      // Published as sold/pending but live again: add the details link back.
      if (!d) { d = document.createElement('a'); d.className = 'cta-alt'; d.id = 'tbDetails'; d.textContent = 'View details'; cta.parentNode.insertBefore(d, cta.nextSibling); }
    } else {
      cta.innerHTML = 'See similar on TeeBox &rarr;';
      if (d) d.parentNode.removeChild(d);
    }
    links();
  }
  links();
  if (!id || !window.fetch) return;
  fetch('https://firestore.googleapis.com/v1/projects/teebox-market/databases/(default)/documents/listings/' + encodeURIComponent(id), { cache: 'no-store' })
    .then(function(r) { return r.ok ? r.json() : null; })
    .then(function(doc) {
      if (!doc || !doc.fields) return;
      var f = doc.fields;
      var status = f.status && f.status.stringValue ? f.status.stringValue : 'active';
      var ask = f.ask ? Number('integerValue' in f.ask ? f.ask.integerValue : f.ask.doubleValue) : NaN;
      show(status, ask);
    })
    .catch(function() {});
})();`;

export function listingPage(l, now = Date.now(), related = []) {
  const category = CATEGORY_TEXT[l.cat] || "";
  const specRows = SPEC_TEXT.filter(([k]) => l.specs && l.specs[k]).slice(0, 10);
  const name = esc(l.title);
  const brand = esc(l.brand);
  const desc = esc((l.desc || `${l.brand} ${l.title} — used golf gear on TeeBox.`).slice(0, 155));
  // 2026-12-24: link previews (iMessage, Facebook) lead with the price and
  // condition; the search description above is unchanged.
  const askNum = Number(l.ask);
  const priceText = Number.isFinite(askNum) && askNum > 0 ?
    "$" + askNum.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(askNum) ? 0 : 2, maximumFractionDigits: 2 }) : "";
  const lead = [l.status === "active" || l.status === "pending" ? priceText : "Sold", l.condition || ""].filter(Boolean).join(" · ");
  const ogDesc = esc(((lead ? lead + " · " : "") + (l.desc || `${l.brand} ${l.title} — used golf gear on TeeBox.`)).slice(0, 155));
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
  const crumbNav = `<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a>` +
    (hubExists(slug) ? `<span aria-hidden="true">&rsaquo;</span><a href="/brand/${slug}">${brand}</a>` : "") +
    `<span aria-hidden="true">&rsaquo;</span><span aria-current="page">${name}</span></nav>`;
  const relatedHtml = related.length ? `<section class="related"><h2>More like this</h2><div class="related-grid">` +
    related.map((r) => `<a href="/listing/${r.id}/"><img src="${cardPhoto(r)}" alt="${esc(r.title)}" width="200" height="200" loading="lazy" /><span class="rt">${esc(r.title)}</span><span class="rp">${cardPrice(r.ask)}</span></a>`).join("") +
    `</div></section>` : "";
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
${soldNoindex(l, now) ? `<meta name="robots" content="noindex" />\n` : ""}<meta name="theme-color" content="#0b1a0e" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="preconnect" href="https://js.stripe.com" crossorigin />
<link rel="prefetch" href="/" as="document" />
<meta name="apple-itunes-app" content="app-id=6763954448, app-argument=${SITE}/?listing=${l.id}" />
<meta property="og:type" content="product" />
<meta property="og:site_name" content="TeeBox" />
<meta property="og:title" content="${name}${brand ? ` — ${brand}` : ""}" />
<meta property="og:description" content="${ogDesc}" />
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
  .cta-alt { display:block; text-align:center; margin-top:10px; color:var(--green-700); font-weight:600; font-size:14px; }
  dl.specs { display:grid; grid-template-columns:auto 1fr; gap:4px 14px; margin:1rem 0 0; font-size:14px; }
  dl.specs dt { color:var(--gray-500); font-weight:600; }
  dl.specs dd { margin:0; }
  .fine { font-size:12px; color:var(--gray-500); text-align:center; margin-top:10px; }
  .crumbs { font-size:13px; color:var(--gray-500); margin-bottom:12px; display:flex; flex-wrap:wrap; gap:4px 8px; align-items:center; }
  .crumbs a { color:var(--green-700); text-decoration:none; padding:6px 0; }
  .crumbs [aria-current] { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:100%; }
  .related { margin-top:2.2rem; }
  .related h2 { font-family:Georgia,serif; font-size:1.2rem; margin-bottom:10px; }
  .related-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:12px; }
  .related-grid a { color:inherit; text-decoration:none; display:block; min-width:0; }
  .related-grid img { width:100%; height:auto; aspect-ratio:1 / 1; object-fit:cover; border-radius:10px; background:#eee; display:block; }
  .related-grid .rt { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; font-size:13px; line-height:1.3; margin-top:6px; }
  .related-grid .rp { display:block; font-weight:800; font-size:14px; margin-top:2px; }
  @media (max-width:480px) { .related-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } }
</style>
<!-- 2026-12-31 Meta ads audit: keep the ad click's fbclid. Catalog ads land on
/listing/<id>/?fbclid=…; save it as _fbc now, in Meta's own format
(fb.1.<ms>.<fbclid>), before the visitor taps through to the shop. Same rules
as index.html: web + production host only, skipped for Do Not Sell or Share / GPC. -->
<script>
(function(){try{
  if(navigator.globalPrivacyControl===true)return;
  try{if(localStorage.getItem('tb_dnsps')==='1')return}catch(e){}
  if(/(^|;\s*)tb_dnsps=1(;|$)/.test(document.cookie||''))return;
  if(window.Capacitor&&window.Capacitor.isNativePlatform&&window.Capacitor.isNativePlatform())return;
  if(!/^(www\.)?teeboxmarket\.com$/.test(location.hostname))return;
  var c=new URLSearchParams(location.search).get('fbclid');
  if(!c||!/^[A-Za-z0-9_-]{8,500}$/.test(c))return;
  var cur=(document.cookie.match(/(?:^|; )_fbc=([^;]*)/)||[])[1]||'';
  if(!cur||cur.split('.').slice(3).join('.')!==c)document.cookie='_fbc=fb.1.'+Date.now()+'.'+c+'; max-age=7776000; path=/; domain=.teeboxmarket.com; SameSite=Lax; Secure';
}catch(e){}})();
</script>
<!-- Meta Pixel (web only): loader no-ops in the native shell — see /fb-pixel.js -->
<script defer src="/fb-pixel.js"></script>
<noscript><img height="1" width="1" style="display:none" src="https://www.facebook.com/tr?id=4535316483381655&ev=PageView&noscript=1" /></noscript>
</head>
<body>
<header><a href="/"><span>Tee</span>Box</a></header>
<main>
  ${crumbNav}
  ${l.photo ? `<img class="photo" src="${heroSrc}" alt="${name}" width="600" height="600" fetchpriority="high" />` : ""}
  ${brand ? `<div class="brand">${brand}</div>` : ""}
  <h1>${name}</h1>
  <div class="price" id="tbPrice" data-status="${esc(l.status)}" data-condition="${esc(l.condition || "")}"><span class="amt">$${Number(l.ask).toLocaleString()}</span>${l.status === "pending" ? `<span class="cond">Pending</span>` : l.status !== "active" ? `<span class="cond">Sold</span>` : l.condition ? `<span class="cond">${esc(l.condition)}</span>` : ""}</div>
  ${specRows.length ? `<dl class="specs">${specRows.map(([k, label]) => `<dt>${esc(label)}</dt><dd>${esc(String(l.specs[k]).slice(0, 120))}</dd>`).join("")}</dl>` : ""}
  ${l.desc ? `<p class="desc">${esc(l.desc.slice(0, 600))}</p>` : ""}
  <a class="cta" id="tbCta" href="/?listing=${l.id}${l.status === "active" ? "&amp;checkout=1" : ""}">${l.status === "active" ? "Buy Now" : "See similar on TeeBox"} &rarr;</a>
  ${l.status === "active" ? '<a class="cta-alt" id="tbDetails" href="/?listing=' + l.id + '">View details</a>' : ""}
  <div class="fine">Stripe-secured checkout &middot; 7-day dispute window</div>
  ${relatedHtml}
</main>
<script>
${LISTING_LIVE_SCRIPT}
</script>
</body>
</html>
`;
}

// Brand hubs (2026-12-27): the listing grid was filled only by script, so the
// HTML had no listing links. At publish time up to 24 active listings (Jake 12-28, the same count the page loads) go into
// the grid as plain links; the page's own script still replaces them on load.
// The rules mirror the hub's script (brand/<slug>.html: BRAND_NAME, CATEGORY,
// FILTER_BY_BRAND, CATEGORY_RULES).
const HUB_CATEGORY_RULES = {
  "Drivers": { cats: ["driver"] }, "Irons": { cats: ["iron-set", "single-iron"] }, "Putters": { cats: ["putter"] },
  "Wedges": { cats: ["wedge"] }, "Wedges (Vokey)": { cats: ["wedge"], words: ["vokey"] }, "Golf Shoes": { cats: ["shoes"] },
  "Golf Balls": { cats: ["balls"] }, "Pro V1 Golf Balls": { cats: ["balls"], words: ["pro v1", "prov1"] },
  "Gloves": { cats: ["accessories", "apparel", "other"], words: ["glove"] },
  "Headwear": { cats: ["apparel", "accessories", "other"], words: ["hat", "cap", "visor", "beanie", "headwear"] },
  "Polos": { cats: ["apparel"], words: ["polo"] },
  "Quarter Zips": { cats: ["apparel"], words: ["quarter zip", "quarter-zip", "1/4 zip", "1/4-zip", "pullover"] },
};
/** What a hub page lists, read from its own script. null = not a hub we understand (left untouched). Pure. */
export function hubSpec(html) {
  const str = (k) => { const m = String(html).match(new RegExp(`const ${k} = "([^"]*)";`)); return m ? m[1] : null; };
  const brand = str("BRAND_NAME"); if (brand == null) return null;
  const category = str("CATEGORY") || "";
  const fb = String(html).match(/const FILTER_BY_BRAND = (true|false);/);
  const byBrand = fb ? fb[1] === "true" : true;
  if (!byBrand && !category) return null;
  if (byBrand && !brand) return null;
  return { brand, category, byBrand };
}
/** The active listings a hub links to, newest first. Pure. */
export function hubListings(spec, listings, max = 24) {
  if (!spec) return [];
  const rule = spec.category ? HUB_CATEGORY_RULES[spec.category] : null;
  return (listings || []).filter(linkable).filter((l) => {
    if (spec.byBrand && String(l.brand || "").toLowerCase() !== spec.brand.toLowerCase()) return false;
    if (!spec.category) return true;
    const cat = String(l.specCategory || l.cat || "").toLowerCase();
    if (!rule) return cat === spec.category.toLowerCase();
    if (!rule.cats.includes(cat)) return false;
    const text = (l.title + " " + Object.values(l.specs || {}).join(" ")).toLowerCase();
    return !rule.words || rule.words.some((w) => text.includes(w));
  }).sort(newestFirst).slice(0, max);
}
/** The hub page with its grid filled. Same card markup as the page's script, so nothing jumps when it re-renders. Pure. */
export function withHubListings(html, items) {
  if (!items.length) return html;
  const open = String(html).match(/<div id="listings-grid"[^>]*>/); if (!open) return html;
  const start = open.index + open[0].length; const end = html.indexOf("\n    </div>", start);
  if (end < 0 || /<a\s/.test(html.slice(start, end))) return html; // unknown layout, or already filled
  const cards = items.map((l) => `\n      <a class="listing-card" href="/listing/${l.id}/"><div class="photo" style="background-image:url('${cardPhoto(l)}')"></div>` +
    `<div class="body"><div class="brand">${esc(l.brand)}</div><div class="title">${esc(l.title)}</div><div class="price">${cardPrice(l.ask)}</div>` +
    `${l.condition ? `<div class="cond">${esc(l.condition)}</div>` : ""}</div></a>`).join("");
  let out = html.slice(0, open.index) + open[0].replace(/>$/, ` data-static="${items.length}">`) + cards + html.slice(end);
  // If the live read comes back empty or fails, keep the listings already on the page.
  out = out.replace("function renderEmpty() {", "function renderEmpty() { if (grid.dataset.static) return;")
    .replace("function renderError() {", "function renderError() { if (grid.dataset.static) return;");
  // A category page's own read only covers the newest 120 listings site-wide, so it can find fewer
  // than the build did. Keep the fuller list then. (A brand-only page reads its brand exactly: live wins.)
  if ((hubSpec(html) || {}).category) {
    out = out.replace("function renderListings(items) {", "function renderListings(items) { if (items.length < Number(grid.dataset.static || 0)) return;");
  }
  return out;
}

const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const urlset = (urls) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  urls.map((u) => `  <url>\n    <loc>${xmlEsc(u.loc)}</loc>\n${u.lastmod ? `    <lastmod>${u.lastmod}</lastmod>\n` : ""}    <changefreq>${u.cf}</changefreq>\n    <priority>${u.pr}</priority>\n  </url>`).join("\n") +
  `\n</urlset>\n`;

/** Home, privacy, brand hubs (self-canonical only), Reads. Reads brand/ and reads/ from the cwd (repo root). */
export function buildPagesSitemap() {
  const urls = [
    { loc: `${SITE}/`, cf: "daily", pr: "1.0" },
    { loc: `${SITE}/privacy.html`, cf: "monthly", pr: "0.3" },
    // 2026-12-27: each URL here is exactly that page's own canonical (check-sitemap.mjs enforces it).
    { loc: `${SITE}/about.html`, cf: "monthly", pr: "0.5" },
    { loc: `${SITE}/shipping/`, cf: "monthly", pr: "0.5" },
    { loc: `${SITE}/evans-scholars.html`, cf: "monthly", pr: "0.4" },
    { loc: `${SITE}/support`, cf: "monthly", pr: "0.4" },
    { loc: `${SITE}/terms`, cf: "monthly", pr: "0.3" },
    { loc: `${SITE}/refunds`, cf: "monthly", pr: "0.3" },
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
  return urlset(urls);
}

/** Active listings only (pending/sold pages exist but aren't sitemap-worthy). Pure. */
export function buildSitemap(listings) {
  return urlset((listings || []).filter((l) => (l.status || "active") === "active").map((l) => ({
    loc: `${SITE}/listing/${l.id}/`, cf: "daily", pr: "0.9",
    ...(Number.isFinite(Date.parse(l.updatedAt || "")) ? { lastmod: new Date(l.updatedAt).toISOString() } : {}),
  })));
}

export function buildSitemapIndex(now = Date.now()) {
  const lm = new Date(now).toISOString();
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    ["sitemap-pages.xml", "sitemap-listings.xml"].map((f) => `  <sitemap>\n    <loc>${SITE}/${f}</loc>\n    <lastmod>${lm}</lastmod>\n  </sitemap>`).join("\n") +
    `\n</sitemapindex>\n`;
}

/** Listing URLs in a sitemap (urlset or the old single sitemap.xml). Pure. */
export const countListingUrls = (xml) => [...String(xml).matchAll(/<loc>[^<]*\/listing\/[^<]+<\/loc>/g)].length;

/**
 * The live site's last published listing count: sitemap-listings.xml once the
 * CI build has published, else the listing URLs in today's single sitemap.xml.
 * Any other outcome is FailClosed. `get` is injectable for tests.
 */
export async function liveBaseline(get) {
  const a = await get(`${SITE}/sitemap-listings.xml`);
  if (a.status === 200 && /<urlset/.test(a.text)) return { count: countListingUrls(a.text), from: "sitemap-listings.xml" };
  if (a.status !== 404) throw new FailClosed(`live sitemap-listings.xml: HTTP ${a.status}`);
  const b = await get(`${SITE}/sitemap.xml`);
  if (b.status === 200 && /<urlset/.test(b.text)) return { count: countListingUrls(b.text), from: "sitemap.xml" };
  throw new FailClosed(`live sitemap.xml: HTTP ${b.status}${b.status === 200 ? " (not a urlset)" : ""}`);
}

/** Pure: the publish/no-publish decision. Returns null when OK, else the reason. */
export function thresholdProblem(activeCount, baseline) {
  if (!activeCount) return "zero active listings";
  if (baseline > 0 && activeCount < baseline * MIN_RATIO) return `active listings ${activeCount} < ${MIN_RATIO * 100}% of the last live count ${baseline}`;
  return null;
}

/** QA_SELLER_UIDS (comma-separated). Missing or empty is FailClosed. Pure. */
export function parseQaUids(raw) {
  const ids = String(raw || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.length) throw new FailClosed("QA_SELLER_UIDS is missing or empty");
  return new Set(ids);
}

/** The QA predicate: listing flags + QA id prefixes + flagged users + the secret's uids. */
export function testFilter(ta, qaUids) {
  return (l) => ta.isTestListingDoc(l, l.id) || (!!l.sellerId && qaUids.has(l.sellerId));
}

// The listings that get a public page. The query already asks for
// active/pending/sold only; this repeats it so a hidden listing (status
// "hidden", e.g. a test account's, 2026-12-05) can never get a page or a
// sitemap URL even if the query changes. Pure (exported for tests).
const PAGE_STATUSES = new Set(["active", "pending", "sold"]);
export function publicListings(all, isTest) {
  return (all || []).filter((l) => PAGE_STATUSES.has(l.status || "active") && !isTest(l));
}

async function main(argv) {
  const dry = argv.includes("--dry-run");
  const oi = argv.indexOf("--out");
  const out = oi >= 0 ? argv[oi + 1] : null;
  if (!dry && !out) throw new FailClosed("give --out <publish folder> or --dry-run (pages are no longer written into the repo)");
  if (out && !existsSync(`${out}/index.html`)) throw new FailClosed(`--out ${out} has no index.html; run build-public.mjs first`);

  const ta = createRequire(new URL("../functions/package.json", import.meta.url))("./lib/testAccounts.js");
  const secretUids = parseQaUids(process.env.QA_SELLER_UIDS);
  const post = firestorePost(accessToken());

  const flagged = (await runPaged(QA_USERS_QUERY, { post, label: "QA users" })).map((r) => r.document.name.split("/").pop());
  const qaUids = new Set([...secretUids, ...flagged]);
  const all = parseRows(await runPaged(LISTINGS_QUERY, { post, label: "listings" }));
  const listings = publicListings(all, testFilter(ta, qaUids));
  const active = listings.filter((l) => l.status === "active").length;
  const now = Date.now();
  const noindex = listings.filter((l) => soldNoindex(l, now)).length;

  const base = await liveBaseline(async (u) => {
    try {
      const r = await fetch(u, { redirect: "follow", cache: "no-store" });
      return { status: r.status, text: r.status === 200 ? await r.text() : "" };
    } catch { throw new FailClosed(`could not fetch the live ${u.split("/").pop()}`); }
  });

  console.log(`listings read: ${all.length} | QA filtered out: ${all.length - listings.length} | QA uids: ${qaUids.size} (${flagged.length} flagged in Firestore)`);
  console.log(`pages: ${listings.length} (active ${active}, pending ${listings.filter((l) => l.status === "pending").length}, sold ${listings.filter((l) => l.status === "sold").length}, sold+noindex ${noindex})`);
  console.log(`last live count: ${base.count} (from ${base.from}) | threshold: ${Math.ceil(base.count * MIN_RATIO)}`);
  const problem = thresholdProblem(active, base.count);
  if (problem) throw new FailClosed(problem);

  const pagesXml = buildPagesSitemap();
  const listingsXml = buildSitemap(listings);
  const relIndex = relatedIndex(listings);
  // Brand hubs are read from the repo (cwd) and, on a real run, rewritten only in the publish folder.
  const hubs = readdirSync("brand").filter((f) => f.endsWith(".html")).sort().map((f) => {
    const html = readFileSync(`brand/${f}`, "utf8"); return { f, html, items: hubListings(hubSpec(html), listings) };
  });
  const pageUrls = [...pagesXml.matchAll(/<loc>/g)].length;
  if (dry) {
    for (const l of listings) listingPage(l, now, relatedFor(l, relIndex)); // render everything once, so a template error fails the dry run too
    console.log(`brand hubs with listing links: ${hubs.filter((h) => h.items.length).length} of ${hubs.length}`);
    console.log(`DRY RUN ok: would write ${listings.length} pages, sitemap-pages.xml ${pageUrls} URLs, sitemap-listings.xml ${countListingUrls(listingsXml)} URLs`);
    return;
  }
  rmSync(`${out}/listing`, { recursive: true, force: true }); // committed pages copied by build-public are replaced, so removed listings drop out
  for (const l of listings) {
    mkdirSync(`${out}/listing/${l.id}`, { recursive: true });
    writeFileSync(`${out}/listing/${l.id}/index.html`, listingPage(l, now, relatedFor(l, relIndex)));
    // 2026-12-24 share copy: the same page at /s/<id>/, a path the iOS app does
    // not claim (it claims /listing/*), so a shared link shows this listing's
    // preview and opens in the browser. Not indexed, not in the sitemap; its
    // canonical is the /listing/ page.
    mkdirSync(`${out}/s/${l.id}`, { recursive: true });
    writeFileSync(`${out}/s/${l.id}/index.html`, sharePage(l, now));
  }
  for (const h of hubs) if (h.items.length && existsSync(`${out}/brand/${h.f}`)) writeFileSync(`${out}/brand/${h.f}`, withHubListings(h.html, h.items));
  console.log(`brand hubs with listing links: ${hubs.filter((h) => h.items.length).length} of ${hubs.length}`);
  writeFileSync(`${out}/sitemap-pages.xml`, pagesXml);
  writeFileSync(`${out}/sitemap-listings.xml`, listingsXml);
  writeFileSync(`${out}/sitemap.xml`, buildSitemapIndex(now));
  console.log(`PASS: wrote ${listings.length} pages, sitemap-pages.xml ${pageUrls} URLs, sitemap-listings.xml ${countListingUrls(listingsXml)} URLs`);
}

// Runs only as a script, not when a test imports the helpers.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    // Public log: only our own data-free messages; anything else is named, not dumped.
    console.error(`FAIL (nothing published): ${e instanceof FailClosed ? e.message : `unexpected ${e && e.name ? e.name : "error"}`}`);
    process.exit(1);
  }
}

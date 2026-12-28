#!/usr/bin/env node
// Publish gate for the sitemaps (CI pre-render, 2026-12-17). Runs on the
// built folder after generate-listing-pages.mjs; any failure stops the
// workflow, so Pages keeps serving the last good site.
//
//   node scripts/check-sitemap.mjs public-web
//
// Checks:
//   - sitemap.xml is an index of exactly sitemap-pages.xml + sitemap-listings.xml, both present;
//   - every sitemap URL maps to a file in the build (would return 200),
//     that file's canonical is the URL itself, and it isn't noindex;
//   - every listing page in the build (sitemap or not) is self-canonical.
// PUBLIC LOG: counts and pass/fail; on failure, the first failing public URL.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SITE = "https://teeboxmarket.com";
const locs = (xml) => [...String(xml).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, "&"));

/** Public URL -> file in the build, or null if no file would serve it. Pure. */
export function fileFor(url) {
  if (!url.startsWith(`${SITE}/`)) return null;
  const p = url.slice(SITE.length);
  if (p === "/") return "index.html";
  if (/^\/listing\/[A-Za-z0-9_-]+\/$/.test(p)) return `${p.slice(1)}index.html`;
  if (/^\/brand\/[a-z0-9-]+$/.test(p)) return `${p.slice(1)}.html`;
  if (p === "/reads/") return "reads/index.html";
  if (p === "/shipping/") return "shipping/index.html";
  // Extensionless pages GitHub Pages serves from <name>.html (2026-12-27).
  if (/^\/(support|terms|refunds)$/.test(p)) return `${p.slice(1)}.html`;
  if (/^\/[a-z0-9/_-]+\.html$/.test(p)) return p.slice(1);
  return null;
}

const canonicalOf = (html) => (html.match(/<link rel="canonical" href="([^"]+)"/) || [])[1] || "";
const isNoindex = (html) => /<meta\s+name="robots"\s+content="[^"]*noindex/i.test(html);

/** Returns {problems, counts}. `dir` is the built site. */
export function checkSite(dir) {
  const problems = [];
  const read = (f) => readFileSync(path.join(dir, f), "utf8");
  const idx = existsSync(path.join(dir, "sitemap.xml")) ? read("sitemap.xml") : "";
  const want = [`${SITE}/sitemap-pages.xml`, `${SITE}/sitemap-listings.xml`];
  if (!/<sitemapindex/.test(idx) || JSON.stringify(locs(idx)) !== JSON.stringify(want)) problems.push("sitemap.xml is not the expected sitemap index");
  const counts = { pages: 0, listings: 0, listingFiles: 0 };
  for (const [name, key] of [["sitemap-pages.xml", "pages"], ["sitemap-listings.xml", "listings"]]) {
    if (!existsSync(path.join(dir, name))) { problems.push(`${name} missing`); continue; }
    const urls = locs(read(name));
    counts[key] = urls.length;
    if (!urls.length) problems.push(`${name} is empty`);
    if (new Set(urls).size !== urls.length) problems.push(`${name} has duplicate URLs`);
    for (const u of urls) {
      const f = fileFor(u);
      if (!f || !existsSync(path.join(dir, f))) { problems.push(`no page for ${u}`); continue; }
      const html = read(f);
      if (canonicalOf(html) !== u) problems.push(`canonical is not self: ${u}`);
      if (isNoindex(html)) problems.push(`noindex page in sitemap: ${u}`);
      if (key === "listings" && !/"@type":"Product"/.test(html)) problems.push(`no Product schema: ${u}`);
    }
  }
  const ldir = path.join(dir, "listing");
  for (const id of existsSync(ldir) ? readdirSync(ldir) : []) {
    const f = `listing/${id}/index.html`;
    if (!existsSync(path.join(dir, f))) continue;
    counts.listingFiles++;
    if (canonicalOf(read(f)) !== `${SITE}/listing/${id}/`) problems.push(`canonical is not self: ${SITE}/listing/${id}/`);
  }
  if (counts.listingFiles < counts.listings) problems.push("fewer listing pages than sitemap listing URLs");
  return { problems, counts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir || !existsSync(dir)) { console.error("FAIL: give the built folder, e.g. public-web"); process.exit(1); }
  const { problems, counts } = checkSite(dir);
  console.log(`sitemap-pages.xml ${counts.pages} URLs | sitemap-listings.xml ${counts.listings} URLs | listing pages ${counts.listingFiles}`);
  if (problems.length) {
    console.error(`FAIL (nothing published): ${problems.length} problem(s); first: ${problems[0]}`);
    process.exit(1);
  }
  console.log("PASS: every sitemap URL has a page, is self-canonical and indexable");
}

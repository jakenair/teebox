"use strict";
// content/faq.json is the one source of truth for support.html (2026-12-18).
// These tests keep the page in sync with it, keep its links pointing at real
// anchors, and keep the policy claims tied to what the code actually does.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const REPO = path.join(__dirname, "..", "..", "..");
const read = (f) => fs.readFileSync(path.join(REPO, f), "utf8");
const loadSync = () => import(path.join(REPO, "scripts/sync-faq.mjs"));
const faq = JSON.parse(read("content/faq.json"));
const all = JSON.stringify(faq);
const item = (id) => faq.sections.flatMap((s) => s.items || []).find((i) => i.id === id);

test("support.html is exactly what content/faq.json renders (no drift)", async () => {
  const S = await loadSync();
  const html = read("support.html");
  assert.equal(S.apply(html, S.loadFaq(path.join(REPO, "content/faq.json"))), html);
});

test("every #anchor the FAQ links to exists on its page", () => {
  const pages = {"/support": "support.html", "/terms": "terms.html", "/shipping/": "shipping/index.html",
    "/refunds": "refunds.html", "/acceptable-use": "acceptable-use.html", "/privacy.html": "privacy.html"};
  const support = read("support.html");
  const links = [...all.matchAll(/href=\\"([^"\\]*)#([a-z0-9-]+)\\"/g)].map((m) => [m[1] || "/support", m[2]]);
  links.push(["/support", "condition"], ["/support", "contact"]); // from acceptable-use, index.html, contact.html
  assert.ok(links.length >= 6);
  for (const [p, id] of links) {
    const f = pages[p]; assert.ok(f, "unknown page " + p);
    const html = f === "support.html" ? support : read(f);
    assert.match(html, new RegExp(`id="${id}"`), `${p}#${id}`);
  }
});

test("fee in the FAQ matches the fee the server charges", () => {
  const {PLATFORM_FEE_PERCENT, PLATFORM_FEE_PERCENT_PRO} = require("../../lib/fees");
  const pct = `${+(PLATFORM_FEE_PERCENT * 100).toFixed(2)}%`;
  assert.ok(PLATFORM_FEE_PERCENT_PRO < PLATFORM_FEE_PERCENT); // Pro (opt-in, $19.99/mo) is lower; the FAQ states the standard fee
  assert.ok(item("seller-fee").a.includes(pct), "FAQ fee " + pct);
  assert.doesNotMatch(all, /(?<![\d.])(6\.5|3|5)\s?%/, "no old fee numbers");
});

test("policy claims match the code", () => {
  const SP = require("../../lib/shippingParcels");
  assert.doesNotMatch(all, /discretion/i, "refund wording follows the Refunds page");
  assert.doesNotMatch(all, /doesn.t cover carrier loss/i);
  assert.doesNotMatch(item("sold-elsewhere").a, /immediately|instantly|right away/i);
  // eBay timing: 3 h hot ($75+), 12 h cold — lib/baygolfSync.
  const sync = read("functions/lib/baygolfSync.js");
  assert.match(sync, /HOT_EVERY_MS = 3 \* 3600e3/); assert.match(sync, /COLD_EVERY_MS = 12 \* 3600e3/); assert.match(sync, /HOT_PRICE = 75/);
  assert.match(item("sold-elsewhere").a, /every 3 hours/); assert.match(item("sold-elsewhere").a, /every 12 hours/);
  assert.match(item("sold-elsewhere").a, /\$75/);
  // Protection: over $100, 1.25%.
  const p = SP.protectionFor(10001, null); assert.ok(p.protectionCents > 0); assert.equal(SP.protectionFor(10000, null).protectionCents, 0);
  assert.match(item("lost-damaged").a, /over \$100/); assert.match(item("lost-damaged").a, /1\.25%/);
  // Listings show before payouts but can't be bought (lib/buyable).
  assert.match(read("functions/lib/buyable.js"), /seller_not_ready/);
  assert.match(item("how-to-sell").a, /can't purchase it until payout setup/);
  // Offers: 48 h unanswered; acceptance doesn't hold the item.
  assert.match(item("offers").a, /48 hours/); assert.match(item("offers").a, /does <strong>not<\/strong> hold/);
  // Guest claim link: 30 days (lib/guestCheckout CLAIM_TTL_MS).
  assert.match(read("functions/lib/guestCheckout.js"), /CLAIM_TTL_MS = 30 \* 24/);
  assert.match(item("guest-checkout").a, /30 days/);
});

test("condition guide lists exactly the listing form's values", () => {
  const form = read("index.html").match(/<select id="sellCondition"[^>]*>([\s\S]*?)<\/select>/)[1];
  const values = [...form.matchAll(/<option[^>]*>([^<]+)<\/option>/g)].map((m) => m[1]);
  assert.deepEqual(values, ["New with Tags", "Like New", "Very Good", "Good", "Fair"]);
  const cond = faq.sections.find((s) => s.id === "condition").html;
  const rows = [...cond.matchAll(/<th scope="row">([^<]+)/g)].map((m) => m[1]);
  assert.deepEqual(rows, values);
});

test("redirect pages exist, are noindex, and are published", () => {
  const build = read("scripts/build-public.mjs");
  for (const [f, to] of [["faq", "/support"], ["help", "/support"], ["returns", "/refunds"], ["contact", "/support#contact"]]) {
    const h = read(`${f}.html`);
    assert.match(h, /<meta name="robots" content="noindex"/);
    assert.ok(h.includes(`url=${to}"`) && h.includes(`location.replace('${to}')`), f);
    assert.ok(build.includes(`'${f}.html'`), f + " allowlisted");
  }
  assert.match(read(".github/workflows/pages.yml"), /sync-faq\.mjs --check/);
});

#!/usr/bin/env node
// scripts/test-listing-prefetch.mjs — Buy Now plan B (2026-12-05) + seller
// page passport section. Playwright against a LOCAL static server of this
// worktree; reads production listings read-only (public Firestore reads).
//
//   BASE=http://localhost:8795 node scripts/test-listing-prefetch.mjs
//
// Nothing is written anywhere: every Cloud Function / Cloud Run call is
// aborted (no PaymentIntent, no view counter), and analytics hosts are
// blocked. The page-head listing fetch (index.html fast path) is the only
// request that is stubbed, to stage "the listing changed after the page
// fetched it". The Firestore SDK channel can be delayed to hold the catalog
// back, which is what a slow phone sees.
import { chromium } from "playwright";
import assert from "node:assert/strict";

const BASE = process.env.BASE || "http://localhost:8795";
const BUYABLE = process.env.BUYABLE_ID || "0bkcTXzkrBFHFRZTUaDW"; // active, seller payout-ready, cat accessories
const SOLD = process.env.SOLD_ID || "Dz1pLve20iBNRuehvnUN"; // status sold
const GONE = "zzNoSuchListing00000001"; // does not exist
const NO_COURSES = process.env.NO_COURSES_UID || "TOhaTLDQB3QVsBIq2ilvKmfcyA22";
const WITH_COURSES = process.env.WITH_COURSES_UID || "jlrMiXDmrYNPSb4YEtJvzZHrz8b2";
const REST = "https://firestore.googleapis.com/v1/projects/teebox-market/databases/(default)/documents/listings/";

let passed = 0, failed = 0;
const results = [];
async function test(name, fn) {
  const t = Date.now();
  try { await fn(); passed++; results.push(`ok   ${name} (${Date.now() - t} ms)`); }
  catch (e) { failed++; results.push(`FAIL ${name}: ${e && e.message ? e.message.split("\n")[0] : e}`); }
  console.log(results[results.length - 1]);
}

const browser = await chromium.launch();

// opts.prefetch: 'real' | 'abort' | (json) => json (edits the real REST doc)
// opts.sdkDelayMs: hold every Firestore SDK channel request this long
async function openPage(path, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const blocked = [];
  await ctx.route(/cloudfunctions\.net|\.run\.app|posthog|facebook|tiktok|doubleclick|googletagmanager/, (r) => {
    blocked.push(r.request().url()); return r.abort();
  });
  if (opts.sdkDelayMs) {
    await ctx.route(/firestore\.googleapis\.com\/google\.firestore\.v1\.Firestore\//, async (r) => {
      await new Promise((res) => setTimeout(res, opts.sdkDelayMs));
      try { await r.continue(); } catch (_e) {}
    });
  }
  const prefetch = opts.prefetch || "real";
  await ctx.route((u) => u.href.startsWith(REST) && !u.href.slice(REST.length).includes(":"), async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    if (prefetch === "abort") return r.abort();
    if (prefetch === "real") return r.continue();
    const resp = await r.fetch();
    let json = {};
    try { json = await resp.json(); } catch (_e) {}
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(prefetch(json)) });
  });
  await ctx.addInitScript(() => {
    window.__R = { toasts: [], viewContent: 0, buyVisibleAt: null, loadedAt: null, opens: [] };
    // Wrap globals once they exist (a top-level function declaration would
    // replace a property trap, so poll and re-assign instead).
    const want = [];
    const trap = (name, wrap) => want.push([name, wrap]);
    const tick = setInterval(() => {
      for (const [name, wrap] of want) {
        const f = window[name];
        if (typeof f === "function" && !f.__tbw) { const w = wrap(f); w.__tbw = true; window[name] = w; }
      }
    }, 5);
    setTimeout(() => clearInterval(tick), 60000);
    trap("showToast", (f) => function (m, ...a) { window.__R.toasts.push(String(m)); return f.call(this, m, ...a); });
    trap("fbTrack", (f) => function (ev, ...a) { if (ev === "ViewContent") window.__R.viewContent++; return f.call(this, ev, ...a); });
    trap("openDetailModal", (f) => function (...a) { window.__R.opens.push({ t: performance.now(), loaded: !!window.__listingsLoaded, refresh: !!(a[1] && a[1].refresh) }); return f.apply(this, a); });
    addEventListener("teebox-listings-loaded", () => { if (!window.__R.loadedAt) window.__R.loadedAt = performance.now(); });
    const poll = () => {
      const btn = document.getElementById("detailBuyNowBtn"), bd = document.getElementById("detailBackdrop");
      if (!window.__R.buyVisibleAt && btn && bd && bd.classList.contains("open") && !bd.classList.contains("fp-pending") && btn.offsetParent && btn.getBoundingClientRect().height > 0) {
        window.__R.buyVisibleAt = performance.now();
        window.__R.atBuyVisible = { loaded: !!window.__listingsLoaded, text: btn.textContent.trim(), disabled: btn.disabled,
          ask: (document.getElementById("detailAsk") || {}).textContent, ship: (document.getElementById("detailShipNote") || {}).textContent };
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
  });
  const page = await ctx.newPage();
  await page.goto(BASE + path, { waitUntil: "commit" });
  return { ctx, page, blocked };
}
const R = (page) => page.evaluate(() => window.__R);
const sheet = (page) => page.evaluate(() => {
  const bd = document.getElementById("detailBackdrop"), btn = document.getElementById("detailBuyNowBtn");
  return { open: bd.classList.contains("open"), id: (document.getElementById("detailGallery") || {}).dataset?.listingId,
    ask: document.getElementById("detailAsk").textContent, ship: (document.getElementById("detailShipNote") || {}).textContent,
    btn: btn.textContent.trim(), disabled: btn.disabled, loaded: !!window.__listingsLoaded, histLen: history.length };
});
const waitBuy = (page, ms = 30000) => page.waitForFunction(() => window.__R && window.__R.buyVisibleAt, null, { timeout: ms, polling: 100 });
const waitLoaded = (page, ms = 45000) => page.waitForFunction(() => window.__listingsLoaded === true, null, { timeout: ms, polling: 100 });
const setAsk = (n) => (j) => { j.fields.ask = { integerValue: String(n) }; return j; };

// (a) Buy Now from the page-head copy, before the catalog, with the right price and shipping.
await test("a: Buy Now shows before the catalog, price + shipping right, one ViewContent", async () => {
  const { ctx, page, blocked } = await openPage(`/?listing=${BUYABLE}`, { sdkDelayMs: 5000 });
  await waitBuy(page);
  const r = await R(page);
  assert.equal(r.atBuyVisible.loaded, false, "catalog had already loaded: prefetch path not exercised");
  assert.equal(r.atBuyVisible.text, "Buy Now");
  assert.equal(r.atBuyVisible.disabled, false);
  assert.equal(r.atBuyVisible.ask, "$60");
  const flat = await page.evaluate(() => (window.FLAT_SHIPPING_DOLLARS_BY_CAT || {}).accessories);
  assert.equal(r.atBuyVisible.ship.split("\n")[0].trim().startsWith(Number.isFinite(flat) ? `+ $${flat} shipping` : "Shipping calculated"), true, "ship note: " + r.atBuyVisible.ship);
  await waitLoaded(page);
  await page.waitForTimeout(1500);
  const s = await sheet(page); const r2 = await R(page);
  assert.equal(s.open, true); assert.equal(s.ask, "$60"); assert.equal(s.btn, "Buy Now");
  assert.equal(r2.viewContent, 1, "ViewContent fired " + r2.viewContent + " times");
  assert.equal(r2.opens.filter((o) => o.refresh).length, 0, "no re-render when nothing changed: " + JSON.stringify(r2.opens) + " changed=" + JSON.stringify(await page.evaluate(() => window.__tbFL.liveChanged)));
  assert.ok(!blocked.some((u) => /createPaymentIntent/.test(u)));
  await ctx.close();
});

// (b) Sold after the page fetched it: no purchase.
await test("b1: listing sold after the page fetch -> sheet turns Sold when the catalog lands", async () => {
  const { ctx, page } = await openPage(`/?listing=${SOLD}`, {
    sdkDelayMs: 5000,
    prefetch: (j) => { j.fields.status = { stringValue: "active" }; return j; },
  });
  await waitBuy(page);
  const r = await R(page);
  assert.equal(r.atBuyVisible.loaded, false);
  assert.equal(r.atBuyVisible.text, "Buy Now", "stale copy shows as active first");
  await waitLoaded(page);
  await page.waitForFunction(() => document.getElementById("detailBuyNowBtn").textContent.trim() === "Sold", null, { timeout: 20000 });
  const s = await sheet(page);
  assert.equal(s.disabled, true); assert.equal(s.open, true);
  const r2 = await R(page);
  assert.equal(r2.viewContent, 1);
  await ctx.close();
});

await test("b2: Buy tapped on the stale copy before the catalog -> checkout refuses, no payment call", async () => {
  const { ctx, page, blocked } = await openPage(`/?listing=${SOLD}`, {
    sdkDelayMs: 2500,
    prefetch: (j) => { j.fields.status = { stringValue: "active" }; return j; },
  });
  await waitBuy(page);
  assert.equal((await R(page)).atBuyVisible.loaded, false);
  await page.click("#detailBuyNowBtn");
  await page.waitForFunction(() => window.__R.toasts.length > 0 || document.getElementById("authScreen")?.classList.contains("open"), null, { timeout: 20000 });
  const r = await R(page);
  const auth = await page.evaluate(() => !!document.getElementById("authScreen")?.classList.contains("open"));
  if (!auth) assert.ok(r.toasts.some((t) => /sold|no longer available/i.test(t)), "toasts: " + JSON.stringify(r.toasts));
  const co = await page.evaluate(() => document.getElementById("checkoutBackdrop").classList.contains("open"));
  assert.equal(co, false, "checkout opened for a sold listing");
  assert.ok(!blocked.some((u) => /createPaymentIntent|guestCheckout|Guest/i.test(u)), "a payment call was attempted");
  await ctx.close();
});

await test("b3: listing gone after the page fetch -> sheet closes with a notice", async () => {
  const { ctx, page } = await openPage(`/?listing=${GONE}`, {
    sdkDelayMs: 4000,
    prefetch: () => ({ name: REST + GONE, fields: {
      title: { stringValue: "Test putter" }, brand: { stringValue: "Test" }, ask: { integerValue: "50" }, status: { stringValue: "active" },
      cat: { stringValue: "putters" }, sellerId: { stringValue: "nobodyAtAll000000000001" }, condition: { stringValue: "Good" },
      photos: { arrayValue: { values: [{ stringValue: "https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/none.jpg?alt=media" }] } },
    } }),
  });
  await waitBuy(page);
  await waitLoaded(page);
  await page.waitForFunction(() => !document.getElementById("detailBackdrop").classList.contains("open"), null, { timeout: 20000 });
  const r = await R(page);
  assert.ok(r.toasts.some((t) => /no longer available/i.test(t)), JSON.stringify(r.toasts));
  await ctx.close();
});

// (c) Price changed between the page fetch and the catalog.
await test("c1: price changed -> the sheet shows the catalog price before any tap", async () => {
  const { ctx, page } = await openPage(`/?listing=${BUYABLE}`, { sdkDelayMs: 5000, prefetch: setAsk(45) });
  await waitBuy(page);
  const r = await R(page);
  assert.equal(r.atBuyVisible.loaded, false);
  assert.equal(r.atBuyVisible.ask, "$45", "stale copy first");
  await waitLoaded(page);
  await page.waitForFunction(() => document.getElementById("detailAsk").textContent === "$60", null, { timeout: 15000 });
  const r2 = await R(page);
  assert.equal(r2.opens.filter((o) => o.refresh).length, 1, "one live re-render");
  assert.equal(r2.viewContent, 1, "re-render must not re-fire ViewContent");
  const s = await sheet(page);
  assert.equal(s.btn, "Buy Now");
  await ctx.close();
});

await test("c2: Buy tapped on a stale price before the catalog -> checkout shows the live price", async () => {
  const { ctx, page, blocked } = await openPage(`/?listing=${BUYABLE}`, { sdkDelayMs: 2500, prefetch: setAsk(45) });
  await waitBuy(page);
  assert.equal((await R(page)).atBuyVisible.loaded, false);
  await page.click("#detailBuyNowBtn");
  await page.waitForFunction(() => document.getElementById("checkoutBackdrop").classList.contains("open") || document.getElementById("authScreen")?.classList.contains("open"), null, { timeout: 20000 });
  const co = await page.evaluate(() => ({ open: document.getElementById("checkoutBackdrop").classList.contains("open"), item: document.getElementById("checkoutItemPrice").textContent }));
  if (co.open) assert.equal(co.item, "$60.00", "checkout item line: " + co.item);
  else console.log("note c2: sign-in screen opened (guest checkout not eligible here); price check covered by c1");
  // the payment call itself is blocked in this test (no PaymentIntent is ever created)
  console.log(`note c2: blocked server calls: ${blocked.filter((u) => /cloudfunctions|run\.app/.test(u)).map((u) => u.split("?")[0].split("/").pop()).join(", ") || "none"}`);
  await ctx.close();
});

// (d) Links without the page-head copy behave as before.
await test("d1: page-head fetch fails -> sheet opens only after the catalog (old path)", async () => {
  const { ctx, page } = await openPage(`/?listing=${BUYABLE}`, { prefetch: "abort", sdkDelayMs: 2000 });
  await waitBuy(page, 45000);
  const r = await R(page);
  const fl = await page.evaluate(() => window.__tbFL && { state: window.__tbFL.state, doc: !!window.__tbFL.doc, taken: !!window.__tbFL.taken });
  assert.equal(fl.doc, false, "a page-head copy exists although its fetch failed");
  assert.equal(fl.taken, false, "the sheet used a page-head copy");
  assert.equal(r.atBuyVisible.ask, "$60"); assert.equal(r.atBuyVisible.text, "Buy Now");
  assert.equal(r.viewContent, 1);
  await ctx.close();
});

await test("d2: sold listing link (no stub) -> Sold, not buyable", async () => {
  const { ctx, page } = await openPage(`/?listing=${SOLD}`);
  await page.waitForFunction(() => document.getElementById("detailBackdrop")?.classList.contains("open") && !document.getElementById("detailBackdrop").classList.contains("fp-pending"), null, { timeout: 45000 });
  await page.waitForTimeout(1000);
  const s = await sheet(page);
  assert.equal(s.btn, "Sold"); assert.equal(s.disabled, true);
  await ctx.close();
});

await test("d3: plain home page, then a card tap -> unchanged (no prefetch involved)", async () => {
  const { ctx, page } = await openPage(`/`);
  await waitLoaded(page);
  const has = await page.evaluate(() => ({ fl: !!window.__tbFL, take: typeof window.__tbTakePrefetchedListing }));
  assert.equal(has.fl, false); assert.equal(has.take, "undefined");
  await page.evaluate((id) => window.openDetailModal(id), BUYABLE);
  await page.waitForFunction(() => document.getElementById("detailBackdrop").classList.contains("open"), null, { timeout: 15000 });
  const s = await sheet(page);
  assert.equal(s.ask, "$60"); assert.equal(s.btn, "Buy Now");
  await ctx.close();
});

// Listing photo reuse: the fast-path photo node stays, with high priority.
await test("e: the early photo is kept by the app (same <img> node) and has fetchpriority=high", async () => {
  const { ctx, page } = await openPage(`/?listing=${BUYABLE}`, { sdkDelayMs: 3000 });
  await page.waitForFunction(() => {
    const bd = document.getElementById("detailBackdrop");
    const im = document.querySelector("#detailGallery .ig-slide img");
    if (bd && bd.classList.contains("fp-pending") && im) { im.dataset.tbFastPaint = "1"; return true; }
    return false;
  }, null, { timeout: 30000, polling: 20 });
  await waitBuy(page);
  await waitLoaded(page);
  await page.waitForTimeout(1500);
  const r = await page.evaluate(() => {
    const im = document.querySelector('#detailGallery .ig-slide[data-idx="0"] img');
    return { kept: im && im.dataset.tbFastPaint === "1", prio: im && im.getAttribute("fetchpriority"), slides: document.querySelectorAll("#detailGallery .ig-slide").length, ok: im && im.complete && im.naturalWidth > 0 };
  });
  assert.equal(r.kept, true, "app rebuilt the first photo");
  assert.equal(r.prio, "high");
  assert.ok(r.slides >= 1 && r.ok, JSON.stringify(r));
  await ctx.close();
});

// Seller page thumbnails: smaller copies, first 4 eager.
await test("f: seller grid uses w400/w800 copies, first 4 eager + high priority, rest lazy", async () => {
  const { ctx, page } = await openPage(`/?seller=${NO_COURSES}`);
  await page.waitForFunction(() => document.querySelectorAll(".profile-listings img").length > 4, null, { timeout: 45000 });
  await page.waitForTimeout(4000);
  const r = await page.evaluate(() => {
    const imgs = [...document.querySelectorAll(".profile-listings .profile-listing-img img")];
    const bytes = performance.getEntriesByType("resource").filter((e) => /firebasestorage/.test(e.name) && e.initiatorType === "img")
      .reduce((s, e) => s + (e.encodedBodySize || e.transferSize || 0), 0);
    return { n: imgs.length, variants: imgs.filter((i) => /_w(400|800)\.webp/.test(i.currentSrc || i.src)).length,
      eager: imgs.slice(0, 4).every((i) => i.loading === "eager" && i.getAttribute("fetchpriority") === "high"),
      lazy: imgs.slice(4).every((i) => i.loading === "lazy"), kb: Math.round(bytes / 1024) };
  });
  console.log("note f:", JSON.stringify(r));
  assert.ok(r.n > 4); assert.equal(r.eager, true); assert.equal(r.lazy, true);
  assert.ok(r.variants >= r.n - 2, `only ${r.variants}/${r.n} use the smaller copies`);
  await ctx.close();
});

// Change 1: seller page passport section.
async function profileSamples(uid) {
  const { ctx, page } = await openPage(`/?seller=${uid}`);
  await page.addInitScript(() => {});
  await page.waitForFunction(() => document.querySelector("#passportWall"), null, { timeout: 45000 });
  const samples = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    samples.push(await page.evaluate(() => {
      const sec = document.querySelector("#passportWall")?.closest(".profile-section");
      return sec ? { hidden: sec.hidden, h: Math.round(sec.getBoundingClientRect().height), stamps: sec.querySelectorAll(".pp-stamp").length } : null;
    }));
    await page.waitForTimeout(100);
  }
  await ctx.close();
  return samples.filter(Boolean);
}
await test("seller with no courses: Courses Played never takes space", async () => {
  const s = await profileSamples(NO_COURSES);
  assert.ok(s.length > 5);
  assert.ok(s.every((x) => x.hidden && x.h === 0), JSON.stringify(s.slice(0, 3)));
});
await test("seller with courses: Courses Played appears with stamps", async () => {
  const s = await profileSamples(WITH_COURSES);
  const last = s[s.length - 1];
  assert.equal(last.hidden, false); assert.ok(last.stamps > 0 && last.h > 0, JSON.stringify(last));
});

await browser.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

"use strict";
// 2026-12-31 Meta ads audit fixes: capiRelay keeps a full length fbc (500),
// static listing pages hydrate the live price/status and offer Buy Now, save
// _fbc early and boot the pixel immediately, and the SPA router keeps
// fbclid / gclid / ttclid / utm_* in the address bar.
const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("https");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {EventEmitter} = require("events");

const sent = [];
https.request = (opts, cb) => {
  const req = new EventEmitter();
  let body = "";
  req.write = (d) => { body += d; };
  req.destroy = () => {};
  req.end = () => {
    sent.push({host: opts.hostname, body: JSON.parse(body)});
    const res = new EventEmitter();
    res.statusCode = 200;
    cb(res);
    res.emit("data", JSON.stringify({events_received: 1}));
    res.emit("end");
  };
  return req;
};
global.fetch = async () => { throw new Error("network blocked in this test"); };
Object.assign(process.env, {GCLOUD_PROJECT: "teebox-market", META_CAPI_TOKEN: "fake", TIKTOK_EVENTS_API_TOKEN: ""});
delete process.env.FUNCTIONS_EMULATOR;

const admin = require("firebase-admin");
const docs = {"config/meta": {internalUids: ["uidStaff"], internalEmails: ["staff@example.com"]}};
const ref = (p) => ({
  path: p,
  get: async () => ({exists: !!docs[p], data: () => docs[p], get: (k) => (docs[p] || {})[k]}),
  set: async (d) => { docs[p] = {...(docs[p] || {}), ...d}; },
  create: async (d) => { docs[p] = d; },
});
const db = {doc: ref, collection: (c) => ({doc: (id) => ref(`${c}/${id}`)})};
Object.defineProperty(admin, "firestore", {value: Object.assign(() => db, {FieldValue: {serverTimestamp: () => "ts"}}), configurable: true});
Object.defineProperty(admin, "auth", {configurable: true, value: () => ({
  getUser: async (uid) => ({uid, email: "staff@example.com", customClaims: {metaInternal: true}}),
})});

const capi = require("../../metaCapi");
const REPO = path.join(__dirname, "..", "..", "..");

test("capiRelay sends a long fbc intact up to 500 characters", async () => {
  const fbc = "fb.1." + Date.now() + "." + "A".repeat(300);
  assert.ok(fbc.length > 200 && fbc.length < 500);
  sent.length = 0;
  const r = await capi.capiRelay.run({auth: {uid: "uidStaff", token: {email: "staff@example.com"}},
    rawRequest: {ip: "203.0.113.9", headers: {"user-agent": "UA"}},
    data: {eventName: "AddToCart", eventId: "atc_long_fbc", sourceUrl: "https://teeboxmarket.com/", fbc, params: {content_ids: ["real"], value: 24}}});
  const out = sent.filter((s) => s.host === "graph.facebook.com");
  assert.equal(r.ok, true);
  assert.equal(out.length, 1);
  assert.equal(out[0].body.data[0].user_data.fbc, fbc, "fbc is not cut at 200");

  const huge = "fb.1." + Date.now() + "." + "B".repeat(600);
  sent.length = 0;
  await capi.capiRelay.run({auth: {uid: "uidStaff", token: {email: "staff@example.com"}},
    rawRequest: {ip: "203.0.113.9", headers: {"user-agent": "UA"}},
    data: {eventName: "AddToCart", eventId: "atc_huge_fbc", sourceUrl: "https://teeboxmarket.com/", fbc: huge, params: {content_ids: ["real"], value: 24}}});
  const out2 = sent.filter((s) => s.host === "graph.facebook.com");
  assert.equal(out2[0].body.data[0].user_data.fbc.length, 500);
});

test("guest hashed email flag stays off by default", () => {
  const src = fs.readFileSync(path.join(REPO, "functions/metaCapi.js"), "utf8");
  assert.match(src, /sendGuestHashedEmail: false/);
});

const listing = (status) => ({id: "X7wmwqjn2ztBDI44YrKV", title: "Callaway Irons", brand: "Callaway", ask: 199, status, condition: "Good", desc: "Nice"});

test("static listing page: Buy Now + View details, live hydration, early _fbc, JSON-LD kept", async () => {
  const G = await import(path.join(REPO, "scripts/generate-listing-pages.mjs"));
  const html = G.listingPage(listing("active"));
  assert.match(html, /id="tbCta" href="\/\?listing=X7wmwqjn2ztBDI44YrKV&amp;checkout=1">Buy Now/);
  assert.match(html, /id="tbDetails" href="\/\?listing=X7wmwqjn2ztBDI44YrKV">View details/);
  assert.match(html, /<script type="application\/ld\+json">\{"@context":"https:\/\/schema.org","@type":"Product"/);
  assert.match(html, /firestore\.googleapis\.com\/v1\/projects\/teebox-market/);
  assert.match(html, /_fbc=fb\.1\.'\+Date\.now\(\)/);
  assert.ok(html.indexOf("_fbc=fb.1.") < html.indexOf("/fb-pixel.js"), "_fbc capture runs before the pixel loader tag");
  assert.doesNotMatch(html, /View &amp; buy on TeeBox/);
  const sold = G.listingPage(listing("sold"));
  assert.match(sold, /id="tbCta" href="\/\?listing=X7wmwqjn2ztBDI44YrKV">See similar on TeeBox/);
  assert.doesNotMatch(sold, /id="tbDetails"/);
  assert.match(G.sharePage(listing("active")), /noindex/);
});

// Run the page's live script against a tiny fake DOM.
function fakeEl(attrs = {}) {
  const el = {attrs: {...attrs}, children: [], parentNode: null, innerHTML: "", textContent: "", className: "", id: attrs.id || ""};
  el.getAttribute = (k) => (k in el.attrs ? el.attrs[k] : null);
  el.setAttribute = (k, v) => { el.attrs[k] = String(v); };
  el.removeAttribute = (k) => { delete el.attrs[k]; };
  el.querySelector = (sel) => el.children.find((c) => c.cls === sel.slice(1)) || null;
  el.insertAdjacentHTML = (_pos, h) => { const c = fakeEl(); c.cls = "cond"; c.textContent = h.replace(/<[^>]+>/g, ""); c.parentNode = el; el.children.push(c); };
  el.parentNode = {removeChild: (c) => { el.children = el.children.filter((x) => x !== c); }, insertBefore: (n) => { el.inserted = n; }};
  return el;
}
async function runLive(published, liveDoc, search = "") {
  const G = await import(path.join(REPO, "scripts/generate-listing-pages.mjs"));
  const price = fakeEl({id: "tbPrice", "data-status": published, "data-condition": "Good"});
  const amt = fakeEl(); amt.cls = "amt"; amt.textContent = "$199"; amt.parentNode = price; price.children.push(amt);
  if (published !== "active") { const c = fakeEl(); c.cls = "cond"; c.textContent = published === "pending" ? "Pending" : "Sold"; c.parentNode = price; price.children.push(c); }
  const cta = fakeEl({id: "tbCta"});
  let details = published === "active" ? fakeEl({id: "tbDetails"}) : null;
  if (details) details.parentNode = {removeChild: () => { details = null; }};
  cta.parentNode = {insertBefore: (n) => { details = n; n.parentNode = {removeChild: () => { details = null; }}; }};
  const ctx = {
    location: {pathname: "/listing/X7wmwqjn2ztBDI44YrKV/", search},
    URLSearchParams,
    document: {
      getElementById: (id) => (id === "tbPrice" ? price : id === "tbCta" ? cta : id === "tbDetails" ? details : null),
      createElement: () => fakeEl(),
    },
    fetch: async () => (liveDoc ? {ok: true, json: async () => liveDoc} : {ok: false}),
  };
  ctx.window = ctx;
  vm.runInNewContext(G.LISTING_LIVE_SCRIPT, ctx);
  await new Promise((r) => setTimeout(r, 10));
  return {price, amt, cta, details: () => details};
}
const doc = (status, ask) => ({fields: {status: {stringValue: status}, ask: {integerValue: String(ask)}}});

test("live script: price drop updates the price, links keep fbclid and utm", async () => {
  const r = await runLive("active", doc("active", 149), "?fbclid=IwAR12345678&utm_source=facebook");
  assert.equal(r.amt.textContent, "$149");
  assert.match(r.cta.getAttribute("href"), /^\/\?listing=X7wmwqjn2ztBDI44YrKV&checkout=1&fbclid=IwAR12345678&utm_source=facebook$/);
  assert.equal(r.cta.innerHTML, "Buy Now &rarr;");
  assert.match(r.details().getAttribute("href"), /^\/\?listing=X7wmwqjn2ztBDI44YrKV&fbclid=IwAR12345678&utm_source=facebook$/);
});

test("live script: pending or sold swaps Buy Now for the status", async () => {
  const p = await runLive("active", doc("pending", 149), "?fbclid=IwAR12345678");
  assert.equal(p.price.getAttribute("data-status"), "pending");
  assert.equal(p.price.querySelector(".cond").textContent, "Pending");
  assert.match(p.cta.innerHTML, /See similar on TeeBox/);
  assert.equal(p.cta.getAttribute("href"), "/?listing=X7wmwqjn2ztBDI44YrKV&fbclid=IwAR12345678");
  assert.equal(p.details(), null);
  const s = await runLive("active", doc("sold", 199));
  assert.equal(s.price.querySelector(".cond").textContent, "Sold");
  assert.match(s.cta.innerHTML, /See similar/);
});

test("live script: failed read leaves the published page alone", async () => {
  const r = await runLive("active", null, "?gclid=abc");
  assert.equal(r.amt.textContent, "$199");
  assert.equal(r.cta.getAttribute("href"), "/?listing=X7wmwqjn2ztBDI44YrKV&checkout=1&gclid=abc");
});

test("fb-pixel.js boots immediately on static listing pages", () => {
  const src = fs.readFileSync(path.join(REPO, "fb-pixel.js"), "utf8");
  assert.match(src, /isStaticListingPage\) \{ boot\(\); \}/);
  const re = /^\/(listing|s)\/[^/]+/;
  assert.ok(re.test("/listing/X7wmwqjn2ztBDI44YrKV/"));
  assert.ok(re.test("/s/X7wmwqjn2ztBDI44YrKV/"));
  assert.ok(!re.test("/"));
});

test("router keeps tracking params and the deep link tidy keeps listing + tracking", () => {
  const src = fs.readFileSync(path.join(REPO, "js/app-main.js"), "utf8");
  assert.match(src, /if \(u\) return withTracking\(u\);/);
  assert.match(src, /return withTracking\('\/'\);/);
  assert.doesNotMatch(src, /if \(!__sellerPath\) history\.replaceState\(\{\}, '', location\.pathname\);/);
  assert.match(src, /k === 'listing' \|\| \/\^\(utm_\[a-z\]\+\|fbclid\|gclid\|ttclid\)\$\//);
  assert.match(src, /function __tbPvKey/);
});

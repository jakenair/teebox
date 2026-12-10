"use strict";
// 2026-12-09: eBay re-check at checkout for Bay Golf imports (lib/ebayBrowse + createPaymentIntent wiring).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const E = require("../../lib/ebayBrowse");

const res = (status, body) => ({ok: status >= 200 && status < 300, status, json: async () => body});
const fetchWith = (itemStatus, body, {delayMs = 0} = {}) => async (url, opts) => {
  if (url.includes("oauth2/token")) return res(200, {access_token: "tok", expires_in: 7200});
  if (delayMs) await new Promise((r, j) => { const t = setTimeout(r, delayMs); opts.signal.addEventListener("abort", () => { clearTimeout(t); j(Object.assign(new Error("aborted"), {name: "AbortError"})); }); });
  return res(itemStatus, body);
};
const keys = {appId: "a", certId: "bbbbbbbb"};

test("verdicts: in stock ok (with price), out of stock / sold out / 404 gone, 5xx error", async () => {
  E._reset();
  assert.deepEqual(await E.checkItem("318901649935", {...keys, fetchImpl: fetchWith(200, {price: {value: "23.85"}, estimatedAvailabilities: [{estimatedAvailabilityStatus: "IN_STOCK", estimatedRemainingQuantity: 1}]})}),
      {state: "ok", why: "IN_STOCK", priceCents: 2385});
  assert.equal((await E.checkItem("1", {...keys, fetchImpl: fetchWith(200, {estimatedAvailabilities: [{estimatedAvailabilityStatus: "OUT_OF_STOCK"}]})})).state, "gone");
  assert.equal((await E.checkItem("1", {...keys, fetchImpl: fetchWith(200, {estimatedAvailabilities: [{estimatedAvailabilityStatus: "IN_STOCK", estimatedRemainingQuantity: 0}]})})).state, "gone");
  assert.equal((await E.checkItem("1", {...keys, fetchImpl: fetchWith(404, {})})).state, "gone");
  assert.equal((await E.checkItem("1", {...keys, fetchImpl: fetchWith(503, {})})).state, "error");
  assert.equal((await E.checkItem("1", {fetchImpl: fetchWith(200, {})})).state, "error", "no keys -> error (fail open)");
});

test("2-second budget: a slow eBay comes back as error (fail open), never hangs", async () => {
  E._reset();
  const t0 = Date.now();
  const v = await E.checkItem("1", {...keys, timeoutMs: 300, fetchImpl: fetchWith(200, {}, {delayMs: 5000})});
  assert.equal(v.state, "error"); assert.match(v.why, /timeout/); assert.ok(Date.now() - t0 < 1000);
});

test("createPaymentIntent wiring: Bay Golf only, before the PaymentIntent, gone -> removed + 409, error -> sale continues", () => {
  const s = fs.readFileSync(path.join(__dirname, "../../index.js"), "utf8");
  const fn = s.slice(s.indexOf("exports.createPaymentIntent = onRequest("), s.indexOf("paymentIntents.create("));
  assert.ok(fn.length > 1000);
  assert.match(fn, /secrets: \[[\s\S]*EBAY_APP_ID, EBAY_CERT_ID\]/);
  assert.match(fn, /ebay: require\("\.\/lib\/ebaySource"\)\.ebaySource\(listing\)/);
  const blk = fn.slice(fn.indexOf("if (reservation.ebay) {"));
  assert.ok(fn.indexOf("if (reservation.ebay) {") > 0, "check sits before paymentIntents.create");
  assert.match(blk, /timeoutMs: 2000/);
  assert.match(blk, /status: "removed", removedReason: "seller_sold_elsewhere"/);
  assert.match(blk, /return res\.status\(409\)\.json\(\{error: "Sorry, this item just sold\.", code: "sold_elsewhere"\}\)/);
  assert.match(blk, /if \(cur\.status === "sold" \|\| Number\(cur\.quantitySold \|\| 0\) > 0\) return;/);
  const errBranch = blk.slice(blk.indexOf('if (ev.state === "error")'), blk.indexOf("if (!stripeAccountId"));
  assert.doesNotMatch(errBranch, /return res\./, "error/timeout branch must not refuse the sale");
});

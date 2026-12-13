// Seller-set shipping terms: what is valid, which terms apply, and what the buyer reads.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const ST = require("../../lib/shippingTerms");
const C = require(path.join("..", "..", "..", "js", "ship-info.js"));

test("normalize: three modes, flat needs whole cents in range", () => {
  assert.deepEqual(ST.normalize({mode: "carrier"}), {mode: "carrier"});
  assert.deepEqual(ST.normalize({mode: "free", flatCents: 500}), {mode: "free"});
  assert.deepEqual(ST.normalize({mode: "flat", flatCents: 990}), {mode: "flat", flatCents: 990});
  for (const bad of [null, {}, {mode: "cheap"}, {mode: "flat"}, {mode: "flat", flatCents: 99}, {mode: "flat", flatCents: 15001}, {mode: "flat", flatCents: 9.9}, {mode: "flat", flatCents: "990x"}]) {
    assert.equal(ST.normalize(bad), null, JSON.stringify(bad));
  }
});
test("resolve: the listing's own terms win, then the shop default, else TeeBox pricing", () => {
  const shop = {shippingDefault: {mode: "flat", flatCents: 990}};
  assert.deepEqual(ST.resolve({}, shop), {mode: "flat", flatCents: 990, source: "shop"});
  assert.deepEqual(ST.resolve({shipping: {mode: "free"}}, shop), {mode: "free", flatCents: 0, source: "listing"});
  assert.equal(ST.resolve({shipping: {mode: "carrier"}}, shop), null, "a listing can opt back to carrier rate");
  assert.equal(ST.resolve({}, {}), null);
  assert.equal(ST.resolve({}, null), null);
  assert.equal(ST.resolve({shipping: {mode: "flat", flatCents: 5}}, null), null, "bad stored terms are ignored");
  assert.deepEqual(ST.resolve({shipping: {mode: "flat", flatCents: 5}}, shop), {mode: "flat", flatCents: 990, source: "shop"});
  assert.equal(ST.needsShopDefault({shipping: {mode: "carrier"}}), false);
  assert.equal(ST.needsShopDefault({}), true);
});
test("label: server and browser say the same thing", () => {
  for (const [t, want] of [[{mode: "flat", flatCents: 990}, "+ $9.90 shipping"], [{mode: "flat", flatCents: 1200}, "+ $12 shipping"], [{mode: "free", flatCents: 0}, "Free shipping"]]) {
    assert.equal(ST.label(t), want);
    assert.equal(C.sellerTermsText(t), want);
    assert.equal(C.sellerTermsText({sellerSet: true, terms: t.mode, shippingCents: t.flatCents}), want, "estimate answer shape");
  }
  assert.equal(C.sellerTermsText(null), "");
  assert.equal(C.sellerTermsText({mode: "carrier"}), "");
});

"use strict";
// 2026-12-21: single clubs that read as bundles (loft/bounce, model names,
// "Irons"/"Set" in an old club's name). Real bundles must stay bundles.
const {describe, it} = require("node:test");
const assert = require("assert");
const SP = require("../../lib/shippingParcels");
const key = (title, specCategory, specs = {}) => SP.parcelForListing({cat: "clubs", title, specCategory, specs}).key;
const slim = (k) => /^clubs:(iron42|iron48|wood48)$/.test(k);

describe("single clubs no longer read as bundles", () => {
  it("loft/bounce is not a wedge pair", () => assert.ok(slim(key("Vokey SM10 54°/12° D Grind Sand Wedge", "wedge"))));
  it("a model name like 20/20 is not a pair", () => assert.ok(slim(key("Golden Ram Hindsight 20/20 Putter 35\"", "putter", {headStyle: "Blade"}))));
  it("one named iron is single even with 'Irons' or 'Set' in the name", () => {
    assert.ok(slim(key("Long Burke Graduated Irons 407C Mashie 4 Iron", "single-iron")));
    assert.ok(slim(key("Star Eros 2 Iron Matched Set Rustless", "single-iron")));
  });
});
describe("real bundles stay bundles", () => {
  it("wedge pairs and sets", () => {
    assert.ok(!slim(key("Vokey SM9 50/56 wedges", "wedge")));
    assert.ok(!slim(key("Cleveland 52 & 58 wedge pair", "wedge")));
    assert.ok(!slim(key("Solus wedge set 52 56 60", "wedge")));
  });
  it("two named irons, or irons with a count", () => {
    assert.ok(!slim(key("Mizuno 4 Iron and 5 Iron set", "single-iron"))); // two named irons: the one-iron rule stays off
    assert.ok(!slim(key("Ping i210 irons 2 pc", "single-iron")));
  });
  it("two named clubs with no bundle word are a 2-3 club bundle ($15)", () => {
    assert.strictEqual(key("Mizuno 4 Iron and 5 Iron", "single-iron"), "clubs:single");
    assert.strictEqual(key("TaylorMade 3 Wood & 5 Wood", "fairway"), "clubs:single");
    assert.ok(slim(key("TaylorMade Stealth 3 Wood 15°", "fairway")));
  });
  it("a too-long putter still uses the big box", () => assert.ok(!slim(key("Scotty Cameron Big Sur 49\" Putter", "putter", {length: "49\"", headStyle: "Mallet"}))));
});

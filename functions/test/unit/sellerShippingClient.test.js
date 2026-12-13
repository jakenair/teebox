// js/seller-shipping.js: what the settings form sends.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const C = require(path.join("..", "..", "..", "js", "seller-shipping.js"));
const ST = require("../../lib/shippingTerms");

test("dollars to cents", () => {
  for (const [v, c] of [["9.90", 990], ["$9.9", 990], ["12", 1200], [" 150 ", 15000]]) assert.equal(C.parseDollars(v), c);
  for (const v of ["", "abc", "9.999", "-5", "1,000", "1e2"]) assert.ok(Number.isNaN(C.parseDollars(v)), v);
});
test("every request the form builds is one the server accepts", () => {
  for (const [m, f] of [["carrier", ""], ["free", ""], ["flat", "9.90"], ["flat", "1"], ["flat", "150"]]) {
    const r = C.readChoice(m, f);
    assert.equal(r.scope, "shop"); assert.ok(ST.normalize(r), JSON.stringify(r));
  }
  for (const [m, f] of [["flat", ""], ["flat", "0.99"], ["flat", "150.01"], ["", ""]]) assert.ok(C.readChoice(m, f).error, m + f);
});

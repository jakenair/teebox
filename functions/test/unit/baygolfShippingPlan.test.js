// Bay Golf shipping plan: eBay free -> free, eBay $9.90 -> shop default, anything else reported.
const test = require("node:test");
const assert = require("node:assert/strict");
const {plan} = require("../../lib/baygolfShippingPlan");

test("plan mirrors eBay terms and guesses nothing", () => {
  const L = [{id: "a", ebayItemId: "1"}, {id: "b", ebayItemId: "2"}, {id: "c", ebayItemId: "3"}, {id: "d", ebayItemId: "4"}, {id: "e", ebayItemId: "5", shipping: {mode: "free"}}];
  const p = plan(L, {"1": 0, "2": 990, "3": 1495, "5": 0});
  assert.deepEqual(p, {shopDefault: {mode: "flat", flatCents: 990}, free: ["a"], flat: ["b"], other: [{id: "c", ebayItemId: "3", ebayShipCents: 1495}], unknown: ["d"], already: ["e"]});
});

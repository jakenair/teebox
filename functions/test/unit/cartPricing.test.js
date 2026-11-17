"use strict";
const test = require("node:test");
const assert = require("node:assert");
const P = require("../../lib/cartPricing");

const it = (id, seller, cat, dollars, qty) => ({listingId: id, sellerId: seller, cat, unitCents: dollars * 100, qty: qty || 1});

test("fee is 8.5% per item, rounded per item; seller gets item - fee", () => {
  const [g] = P.groupBySeller([it("a", "S", "apparel", 25), it("b", "S", "apparel", 33)]);
  assert.strictEqual(g.feeCents, 213 + 281); // 212.5 -> 213, 280.5 -> 281
  assert.strictEqual(g.payoutCents, 5800 - 494);
});

test("limits: 20 items, 5 sellers", () => {
  const many = Array.from({length: 21}, (_, i) => it("x" + i, "S", "apparel", 10));
  assert.match(P.checkLimits(many), /at most 20 items/);
  const sellers = Array.from({length: 6}, (_, i) => it("y" + i, "S" + i, "apparel", 10));
  assert.match(P.checkLimits(sellers), /at most 5 sellers/);
  assert.strictEqual(P.checkLimits(sellers.slice(0, 5)), null);
});

test("one small item ships at its flat tier (same as Buy now)", () => {
  const [g] = P.groupBySeller([it("a", "S", "shoes", 80)]);
  assert.deepStrictEqual(P.groupShipping(g, {}).cents, 1400);
});

test("several small items: lower of flat sum or combined live + buffer", () => {
  const [g] = P.groupBySeller([it("a", "S", "apparel", 40), it("b", "S", "headcovers", 30), it("c", "S", "balls", 20)]);
  assert.strictEqual(g.flatSumCents, 3200);
  // cheap combined box: $11.40 + max(.50, 3%=.34) = $11.90
  const s1 = P.groupShipping(g, {combinedRateCents: 1140});
  assert.strictEqual(s1.cents, 1190); assert.strictEqual(s1.parts[0].kind, "combined-live");
  // pricier than separate flats -> buyer pays the flat sum (never more than buying separately)
  assert.strictEqual(P.groupShipping(g, {combinedRateCents: 4000}).cents, 3200);
  // no quote -> flat sum (always covers the label)
  assert.strictEqual(P.groupShipping(g, {}).cents, 3200);
});

test("clubs/bags: one parcel each at carrier rate + buffer; pending until quoted", () => {
  const [g] = P.groupBySeller([it("d", "S", "clubs", 150), it("e", "S", "bags", 120), it("f", "S", "apparel", 30)]);
  const pend = P.groupShipping(g, {});
  assert.strictEqual(pend.pending, true); assert.strictEqual(pend.cents, null);
  const s = P.groupShipping(g, {largeRateCents: [1401, 4994]});
  // 1401 + 50 (3% = 42 < 50) ; 4994 + 150 (3%) ; + 1000 flat apparel
  assert.strictEqual(s.cents, 1451 + 5144 + 1000);
  assert.strictEqual(s.parcels, 3);
});

test("buffer = max($0.50, 3%)", () => {
  assert.strictEqual(P.bufferedCents(1000), 1050);
  assert.strictEqual(P.bufferedCents(5000), 5150);
});

test("3-seller cart totals add up; transfers + TeeBox keep = total", () => {
  const groups = P.groupBySeller([it("a", "A", "apparel", 100), it("b", "B", "accessories", 50), it("c", "C", "clubs", 200)]);
  const ship = {};
  for (const g of groups) ship[g.sellerId] = P.groupShipping(g, {largeRateCents: [1401]});
  const t = P.cartTotals(groups, ship);
  assert.strictEqual(t.itemCents, 35000);
  assert.strictEqual(t.shippingCents, 1000 + 1200 + 1451);
  assert.strictEqual(t.feeCents, 850 + 425 + 1700);
  assert.strictEqual(t.payoutCents + t.feeCents + t.shippingCents, t.totalCents);
});

test("failure refund: lost item + its shipping share, never charged for it", () => {
  const groups = P.groupBySeller([it("a", "A", "apparel", 100), it("b1", "B", "apparel", 50), it("b2", "B", "headcovers", 30), it("c", "C", "clubs", 200)]);
  const ship = {}; for (const g of groups) ship[g.sellerId] = P.groupShipping(g, {combinedRateCents: 1100, largeRateCents: [1401]});
  const t = P.cartTotals(groups, ship);
  // whole seller A fails -> item + all of A's shipping
  assert.deepStrictEqual(P.failureRefund(t.groups, ["a"]).refundCents, 10000 + 1000);
  // one of B's two small items fails -> item only (the box still ships)
  assert.strictEqual(P.failureRefund(t.groups, ["b2"]).refundCents, 3000);
  // C's club fails -> item + its parcel
  assert.strictEqual(P.failureRefund(t.groups, ["c"]).refundCents, 20000 + 1451);
});

test("combined parcel stacks heights, sums weight", () => {
  assert.deepStrictEqual(P.combinedSmallParcel(["apparel", "headcovers", "balls"]),
    {length: "12", width: "10", height: "9", weight: "5", distance_unit: "in", mass_unit: "lb"});
});

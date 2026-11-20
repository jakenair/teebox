"use strict";
const test = require("node:test");
const assert = require("node:assert");
const P = require("../../lib/cartPricing");

const it = (id, seller, cat, dollars, qty) => ({listingId: id, sellerId: seller, cat, unitCents: dollars * 100, qty: qty || 1});

test("fee is 8.5% per line, rounded per line; seller gets line - fee", () => {
  const [g] = P.groupBySeller([it("a", "S", "apparel", 25), it("b", "S", "apparel", 33)]);
  assert.strictEqual(g.feeCents, 213 + 281); // 212.5 -> 213, 280.5 -> 281
  assert.strictEqual(g.payoutCents, 5800 - 494);
});

test("step 2: fee per line equals Buy now's computeFees on the same line (qty > 1 rounded once)", () => {
  const {computeFees} = require("../../lib/fees");
  // $12.30 x 3 = $36.90: per unit would be 105 x 3 = 315; per line round(313.65) = 314
  const [g] = P.groupBySeller([{listingId: "q", sellerId: "S", cat: "balls", unitCents: 1230, qty: 3}]);
  assert.strictEqual(g.feeCents, computeFees(3690, "free").platformFeeCents);
  assert.strictEqual(g.feeCents, 314);
  for (const cents of [1, 99, 1234, 4321, 99999]) {
    for (const qty of [1, 2, 7]) {
      const [h] = P.groupBySeller([{listingId: "x", sellerId: "S", cat: "apparel", unitCents: cents, qty}]);
      assert.strictEqual(h.feeCents, computeFees(cents * qty, "free").platformFeeCents, `${cents} x ${qty}`);
      assert.strictEqual(h.payoutCents, computeFees(cents * qty, "free").sellerPayoutCents);
    }
  }
  assert.strictEqual(P.FEE_RATE, 0.085);
});

test("step 2: one shipping table — the cart uses shippoIntegration's flat tiers, not a copy", () => {
  const SI = require("../../shippoIntegration")._internal;
  assert.strictEqual(P.FLAT_SHIPPING_CENTS, SI.FLAT_SHIPPING_CENTS);
  for (const [cat, cents] of Object.entries(SI.FLAT_SHIPPING_CENTS)) {
    const [g] = P.groupBySeller([it("a", "S", cat, 50)]);
    assert.strictEqual(P.groupShipping(g, {}).cents, cents, cat);
  }
});

test("step 2: a line with qty > 1 ships as ONE parcel at its flat tier (Buy now: one parcel per order)", () => {
  const [g] = P.groupBySeller([{listingId: "a", sellerId: "S", cat: "apparel", unitCents: 2000, qty: 3}]);
  assert.strictEqual(g.small.length, 1);
  assert.strictEqual(P.groupShipping(g, {}).cents, 1000);
  const [c] = P.groupBySeller([{listingId: "d", sellerId: "S", cat: "clubs", unitCents: 9000, qty: 2}]);
  assert.strictEqual(c.large.length, 1);
  assert.strictEqual(P.groupShipping(c, {largeRateCents: [1420]}).cents, 1420);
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

test("several small items: lower of flat sum or the combined box's carrier rate (no buffer)", () => {
  const [g] = P.groupBySeller([it("a", "S", "apparel", 40), it("b", "S", "headcovers", 30), it("c", "S", "balls", 20)]);
  assert.strictEqual(g.flatSumCents, 3200);
  // cheap combined box: the raw $11.40 carrier rate, nothing added
  const s1 = P.groupShipping(g, {combinedRateCents: 1140});
  assert.strictEqual(s1.cents, 1140); assert.strictEqual(s1.parts[0].kind, "combined-live");
  // pricier than separate flats -> buyer pays the flat sum (never more than buying separately)
  assert.strictEqual(P.groupShipping(g, {combinedRateCents: 4000}).cents, 3200);
  // no quote -> flat sum (always covers the label)
  assert.strictEqual(P.groupShipping(g, {}).cents, 3200);
});

test("clubs/bags: one parcel each at the raw carrier rate (no buffer, same as Buy now); pending until quoted", () => {
  const [g] = P.groupBySeller([it("d", "S", "clubs", 150), it("e", "S", "bags", 120), it("f", "S", "apparel", 30)]);
  const pend = P.groupShipping(g, {});
  assert.strictEqual(pend.pending, true); assert.strictEqual(pend.cents, null);
  const s = P.groupShipping(g, {largeRateCents: [1401, 4994]});
  // raw rates + 1000 flat apparel
  assert.strictEqual(s.cents, 1401 + 4994 + 1000);
  assert.strictEqual(s.parcels, 3);
});

test("step 2: no buffer helper remains", () => {
  assert.strictEqual(P.bufferedCents, undefined);
});

test("3-seller cart totals add up; transfers + TeeBox keep = total", () => {
  const groups = P.groupBySeller([it("a", "A", "apparel", 100), it("b", "B", "accessories", 50), it("c", "C", "clubs", 200)]);
  const ship = {};
  for (const g of groups) ship[g.sellerId] = P.groupShipping(g, {largeRateCents: [1401]});
  const t = P.cartTotals(groups, ship);
  assert.strictEqual(t.itemCents, 35000);
  assert.strictEqual(t.shippingCents, 1000 + 1200 + 1401);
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
  assert.strictEqual(P.failureRefund(t.groups, ["c"]).refundCents, 20000 + 1401);
});

test("combined parcel stacks heights, sums weight", () => {
  assert.deepStrictEqual(P.combinedSmallParcel(["apparel", "headcovers", "balls"]),
    {length: "12", width: "10", height: "9", weight: "5", distance_unit: "in", mass_unit: "lb"});
});

test("step 2: Meta/TikTok Purchase fires once per cart, keyed by the PaymentIntent, valued at the whole cart", () => {
  const M = require("../../metaCapi")._internal || require("../../metaCapi");
  const base = {kind: "cart", paymentIntentId: "pi_cart1", status: "paid", livemode: true, currency: "usd"};
  const primary = {...base, cartPrimary: true, listingId: "a", itemCents: 4000, quantity: 1,
    cartItemCents: 4000 + 2500 + 30000, cartItemCount: 3, cartListingIds: ["a", "b", "c"]};
  const secondary = {...base, cartPrimary: false, listingId: "b", itemCents: 2500, quantity: 1};
  assert.strictEqual(M.purchaseSkipReason(primary), "");
  assert.strictEqual(M.purchaseSkipReason(secondary), "cart-secondary");
  const ev = M.buildPurchaseEvent({order: primary, orderId: "pi_cart1__S1", userData: {em: "x"}, now: 1});
  assert.strictEqual(ev.event_id, "purchase_pi_cart1");
  assert.strictEqual(ev.custom_data.order_id, "pi_cart1");
  assert.strictEqual(ev.custom_data.value, 365);
  assert.deepStrictEqual(ev.custom_data.content_ids, ["a", "b", "c"]);
  assert.strictEqual(ev.custom_data.num_items, 3);
  // Buy now orders are unchanged
  const buy = {status: "paid", livemode: true, listingId: "L", itemCents: 5000, quantity: 1, currency: "usd"};
  assert.strictEqual(M.purchaseSkipReason(buy), "");
  const ev2 = M.buildPurchaseEvent({order: buy, orderId: "pi_buy", userData: {}, now: 1});
  assert.strictEqual(ev2.event_id, "purchase_pi_buy");
  assert.strictEqual(ev2.custom_data.value, 50);
  assert.deepStrictEqual(ev2.custom_data.content_ids, ["L"]);
});

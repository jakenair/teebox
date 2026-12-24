"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("../../lib/shippingPrice");
const {computeFees} = require("../../lib/fees");

test("Dec 23 putter: $25.95, $11.54 label; $9 lost money, the rule charges enough", () => {
  const fee = computeFees(2595, "free").platformFeeCents; // 221
  assert.equal(P.netCents({itemCents: 2595, shippingCents: 900, feeCents: fee, labelCents: 1154, rateBps: 290}) < 0, true);
  const s = P.buyerShipping({flatCents: 1300, labelCents: 1154, itemCents: 2595, feeCents: fee});
  assert.equal(s.basis, "cost");
  assert.equal(s.cents, 1350); // (1154+5+30+156-221+100)/0.94 = 1302.1 -> 1350
  assert.ok(P.netCents({itemCents: 2595, shippingCents: s.cents, feeCents: fee, labelCents: 1154}) >= 100);
});

test("flat price stands when it already covers the order", () => {
  const fee = computeFees(50000, "free").platformFeeCents;
  const s = P.buyerShipping({flatCents: 1400, labelCents: 1273, itemCents: 50000, feeCents: fee});
  assert.equal(s.basis, "flat");
  assert.equal(s.cents, 1400);
});

test("rounds up to the next 50 cents, never down", () => {
  assert.equal(P.costPlusCents({labelCents: 1000, itemCents: 1000, feeCents: 85}) % 50, 0);
  const c = P.costPlusCents({labelCents: 1000, itemCents: 1000, feeCents: 85}); // need 1110 -> 1180.9 -> 1200
  assert.equal(c, 1200);
});

test("every price, tier and method nets at least $1 across a wide grid", () => {
  for (const tier of ["free", "pro"]) for (const item of [500, 1000, 2500, 5000, 10000, 50000, 250000]) {
    for (const label of [400, 900, 1500, 2500, 6000]) for (const prot of [0, Math.ceil(item * 0.0125)]) {
      const fee = computeFees(item, tier).platformFeeCents;
      const s = P.buyerShipping({flatCents: 0, labelCents: label, protectionCostCents: prot, itemCents: item, feeCents: fee});
      for (const [rateBps, fixedCents] of [[290, 30], [599, 30], [600, 30]]) {
        const net = P.netCents({itemCents: item, shippingCents: s.cents, feeCents: fee, labelCents: label, protectionCostCents: prot, rateBps, fixedCents});
        // s.cents is 0 when the seller fee alone already covers everything.
        assert.ok(net >= 99, `tier ${tier} item ${item} label ${label} prot ${prot} rate ${rateBps}: net ${net}`);
      }
    }
  }
});

test("no rate: a high price for the box, never a low guess", () => {
  assert.equal(P.safeHighLabelCents("clubs:wood48"), 3000);
  assert.equal(P.safeHighLabelCents("something new"), 7500);
});

test("last check: an order under $0 is refused", () => {
  assert.equal(P.wouldLoseMoney({itemCents: 3495, shippingCents: 1000, feeCents: 297, labelCents: 1273, rateBps: 290}), true);
  assert.equal(P.wouldLoseMoney({itemCents: 3495, shippingCents: 1500, feeCents: 297, labelCents: 1273}), false);
});

// Pro savings estimate for the My Shop upgrade card (2026-12-21).
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {proSavingsFromOrders, computeFees} = require("../../lib/fees");

const NOW = Date.UTC(2026, 11, 21, 18);
const day = 86400000;
const o = (itemCents, extra = {}) => ({itemCents, status: "paid", livemode: true, createdAtMs: NOW - day, ...extra});

test("sums 8.5% vs 6% (with the $1.70 minimum) per order", () => {
  const r = proSavingsFromOrders([o(10000), o(2000), o(5000)], NOW);
  assert.equal(r.count, 3);
  assert.equal(r.salesCents, 17000);
  assert.equal(r.standardFeeCents, 850 + 170 + 425);
  assert.equal(r.proFeeCents, 600 + 170 + 300);
  assert.equal(r.savingsCents, 375);
  assert.equal(r.netCents, 375 - 1999);
});

test("leaves out old, refunded, cancelled and test orders, and uses the item price (not shipping)", () => {
  const r = proSavingsFromOrders([
    o(10000, {createdAtMs: NOW - 31 * day}),
    o(10000, {status: "refunded"}),
    o(10000, {status: "refund_pending"}),
    o(10000, {livemode: false}),
    {amountCents: 12000, itemCents: 10000, status: "shipped", livemode: true, createdAtMs: NOW - 2 * day},
  ], NOW);
  assert.equal(r.count, 1);
  assert.equal(r.salesCents, 10000);
  assert.equal(r.savingsCents, 250);
});

test("no sales -> zero savings, net is minus the subscription", () => {
  const r = proSavingsFromOrders([], NOW);
  assert.deepEqual([r.count, r.savingsCents, r.netCents], [0, 0, -1999]);
});

test("savings are never negative per order (Pro never above Standard)", () => {
  for (let c = 1; c <= 30000; c += 7) {
    const s = computeFees(c, "free").platformFeeCents - computeFees(c, "pro").platformFeeCents;
    assert.ok(s >= 0, "cents=" + c);
  }
});

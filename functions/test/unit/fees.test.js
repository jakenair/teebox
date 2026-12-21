// functions/test/unit/fees.test.js
// Pure unit tests for the fee/payout math. No Stripe, no emulator, no Java.
// Run: npm test   (node --test)

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {
  computeFees,
  PLATFORM_FEE_PERCENT,
  PLATFORM_FEE_PERCENT_PRO,
  PRO_MIN_FEE_CENTS,
} = require("../../lib/fees");

test("free tier charges 8.5%", () => {
  const r = computeFees(10000, "free");
  assert.equal(r.tier, "free");
  assert.equal(r.feeRate, 0.085);
  assert.equal(r.platformFeeCents, 850);
  assert.equal(r.sellerPayoutCents, 9150);
});

test("pro tier: 6%, $1.70 minimum, never above Standard (2026-12-21)", () => {
  const r = computeFees(10000, "pro");
  assert.equal(r.tier, "pro");
  assert.equal(r.feeRate, 0.06);
  assert.equal(r.platformFeeCents, 600);
  assert.equal(r.sellerPayoutCents, 9400);
  assert.equal(r.standardFeeCents, 850);
  // the approved margin table
  assert.equal(computeFees(2000, "pro").platformFeeCents, 170); // $20: minimum = Standard
  assert.equal(computeFees(2833, "pro").platformFeeCents, 170); // minimum (Standard 241)
  assert.equal(computeFees(5000, "pro").platformFeeCents, 300);
  assert.equal(computeFees(25000, "pro").platformFeeCents, 1500);
  // the minimum never pushes a small order above Standard
  assert.equal(computeFees(100, "pro").platformFeeCents, 9);
  assert.equal(computeFees(1500, "pro").platformFeeCents, 128);
});

test("pro is never above Standard, at every price", () => {
  for (let price = 0; price <= 100000; price++) {
    assert.ok(computeFees(price, "pro").platformFeeCents <= computeFees(price, "free").platformFeeCents, `price=${price}`);
  }
});

test("missing / unknown tier defaults to free (8.5%) — no client-fabricated discount", () => {
  for (const t of [undefined, null, "", "FREE", "Pro", "PRO", "gold", 0, true]) {
    const r = computeFees(10000, t);
    assert.equal(r.tier, "free", `tier=${JSON.stringify(t)} should be free`);
    assert.equal(r.platformFeeCents, 850);
  }
  // Only the exact lowercase "pro" (server-written by the webhook) is Pro.
  assert.equal(computeFees(10000, "pro").platformFeeCents, 600);
  assert.equal(computeFees(10000, "pro").tier, "pro");
});

test("fee rounds half-up and fee + payout always equals price", () => {
  // 7700 * 0.085 = 654.5 → rounds to 655 (Math.round half-up).
  const r = computeFees(7700, "free");
  assert.equal(r.platformFeeCents, 655);
  assert.equal(r.sellerPayoutCents, 7045);
  assert.equal(r.platformFeeCents + r.sellerPayoutCents, 7700);
});

test("invariant: fee + payout === price across a wide range, both tiers", () => {
  for (let price = 0; price <= 500000; price += 137) {
    for (const tier of ["free", "pro"]) {
      const r = computeFees(price, tier);
      assert.equal(
          r.platformFeeCents + r.sellerPayoutCents, price,
          `price=${price} tier=${tier} fee+payout must equal price`);
      assert.ok(r.platformFeeCents >= 0 && r.sellerPayoutCents >= 0,
          `price=${price} tier=${tier} must be non-negative`);
      assert.ok(r.platformFeeCents <= price,
          `price=${price} tier=${tier} fee must not exceed price`);
    }
  }
});

test("zero price → zero fee and zero payout", () => {
  const r = computeFees(0, "free");
  assert.equal(r.platformFeeCents, 0);
  assert.equal(r.sellerPayoutCents, 0);
});

test("non-integer / garbage price is coerced to a safe integer", () => {
  assert.equal(computeFees(99.7, "free").platformFeeCents,
      computeFees(100, "free").platformFeeCents); // rounds price first
  assert.equal(computeFees(-500, "free").platformFeeCents, 0); // clamped to 0
  assert.equal(computeFees("abc", "free").platformFeeCents, 0); // NaN → 0
  assert.equal(computeFees(NaN, "free").sellerPayoutCents, 0);
});

test("large amount stays exact (no float drift)", () => {
  const r = computeFees(1000000, "pro"); // $10,000 sale, pro 6%
  assert.equal(r.platformFeeCents, 60000);
  assert.equal(r.sellerPayoutCents, 940000);
});

test("exported constants match the documented rates", () => {
  assert.equal(PLATFORM_FEE_PERCENT, 0.085);
  assert.equal(PLATFORM_FEE_PERCENT_PRO, 0.06);
  assert.equal(PRO_MIN_FEE_CENTS, 170);
});

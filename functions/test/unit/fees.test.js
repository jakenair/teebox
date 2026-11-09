// functions/test/unit/fees.test.js
// Pure unit tests for the fee/payout math. No Stripe, no emulator, no Java.
// Run: npm test   (node --test)

const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  computeFees,
  PLATFORM_FEE_PERCENT,
  PLATFORM_FEE_PERCENT_PRO,
  MIN_FEE_CENTS,
  MIN_FEE_CENTS_PRO,
  MIN_FEE_EFFECTIVE_MS,
} = require("../../lib/fees");

// A sale time after the Standard minimum takes effect, and one before it.
const AFTER = MIN_FEE_EFFECTIVE_MS;
const BEFORE = MIN_FEE_EFFECTIVE_MS - 1;

test("standard tier charges 8.5% above the minimum", () => {
  const r = computeFees(10000, "free", AFTER);
  assert.equal(r.tier, "free");
  assert.equal(r.feeRate, 0.085);
  assert.equal(r.platformFeeCents, 850);
  assert.equal(r.sellerPayoutCents, 9150);
});

test("pro tier charges 5% above the minimum", () => {
  const r = computeFees(10000, "pro", AFTER);
  assert.equal(r.tier, "pro");
  assert.equal(r.feeRate, 0.05);
  assert.equal(r.platformFeeCents, 500);
  assert.equal(r.sellerPayoutCents, 9500);
});

test("standard minimum is $1.35 once effective, and not before", () => {
  assert.equal(computeFees(500, "free", AFTER).platformFeeCents, 135);
  assert.equal(computeFees(1500, "free", AFTER).platformFeeCents, 135); // 127.5 → min
  assert.equal(computeFees(1589, "free", AFTER).platformFeeCents, 135); // 135.07 → 135
  assert.equal(computeFees(2000, "free", AFTER).platformFeeCents, 170); // percentage wins
  assert.equal(computeFees(500, "free", BEFORE).platformFeeCents, 43); // bare 8.5%
  assert.equal(computeFees(1500, "free", BEFORE).platformFeeCents, 128);
});

test("pro minimum is $2.29, but pro never pays more than standard", () => {
  assert.equal(computeFees(4500, "pro", AFTER).platformFeeCents, 229); // 225 → min
  assert.equal(computeFees(4580, "pro", AFTER).platformFeeCents, 229);
  assert.equal(computeFees(5000, "pro", AFTER).platformFeeCents, 250); // percentage wins
  // Below ~$26.94 the standard fee is lower than the $2.29 Pro minimum.
  assert.equal(computeFees(500, "pro", AFTER).platformFeeCents, 135);
  assert.equal(computeFees(2000, "pro", AFTER).platformFeeCents, 170);
  assert.equal(computeFees(2700, "pro", AFTER).platformFeeCents, 229);
  // Before the standard minimum starts, the cap is the bare 8.5%.
  assert.equal(computeFees(500, "pro", BEFORE).platformFeeCents, 43);
  for (let c = 0; c <= 200000; c += 7) {
    for (const now of [BEFORE, AFTER]) {
      assert.ok(computeFees(c, "pro", now).platformFeeCents <= computeFees(c, "free", now).platformFeeCents,
          `price=${c}: pro must not exceed standard`);
    }
  }
});

test("the minimum never exceeds the price itself", () => {
  assert.equal(computeFees(100, "pro", AFTER).platformFeeCents, 100);
  assert.equal(computeFees(100, "pro", AFTER).sellerPayoutCents, 0);
  assert.equal(computeFees(100, "free", AFTER).platformFeeCents, 100);
});

test("missing / unknown tier defaults to standard — no client-fabricated discount", () => {
  for (const t of [undefined, null, "", "FREE", "Pro", "PRO", "gold", 0, true]) {
    const r = computeFees(10000, t, AFTER);
    assert.equal(r.tier, "free", `tier=${JSON.stringify(t)} should be free`);
    assert.equal(r.platformFeeCents, 850);
  }
  assert.equal(computeFees(10000, "pro", AFTER).platformFeeCents, 500);
});

test("the minimum never exceeds the price itself (pro)", () => {
  assert.equal(computeFees(100, "pro", AFTER).sellerPayoutCents, 0);
});

test("fee rounds half-up and fee + payout always equals price", () => {
  // 7700 * 0.085 = 654.5 → rounds to 655 (Math.round half-up).
  const r = computeFees(7700, "free", AFTER);
  assert.equal(r.platformFeeCents, 655);
  assert.equal(r.sellerPayoutCents, 7045);
  assert.equal(r.platformFeeCents + r.sellerPayoutCents, 7700);
});

test("invariant: fee + payout === price across a wide range, both tiers, both eras", () => {
  for (let price = 0; price <= 500000; price += 137) {
    for (const tier of ["free", "pro"]) {
      for (const now of [BEFORE, AFTER]) {
        const r = computeFees(price, tier, now);
        assert.equal(r.platformFeeCents + r.sellerPayoutCents, price,
            `price=${price} tier=${tier} fee+payout must equal price`);
        assert.ok(r.platformFeeCents >= 0 && r.sellerPayoutCents >= 0,
            `price=${price} tier=${tier} must be non-negative`);
        assert.ok(r.platformFeeCents <= price,
            `price=${price} tier=${tier} fee must not exceed price`);
      }
    }
  }
});

test("full-cost model: no sale at $5+ loses money before the $2 monthly account fee", () => {
  // Platform pays Stripe 2.9% + 30c on item + shipping ($10 modelled) and
  // Connect 0.25% + 25c per payout (daily payouts: one per sale).
  for (let price = 500; price <= 100000; price += 1) {
    for (const tier of ["free", "pro"]) {
      const {platformFeeCents: fee} = computeFees(price, tier, AFTER);
      const cost = 0.029 * (price + 1000) + 30 + 0.0025 * (price - fee) + 25;
      assert.ok(fee >= cost,
          `price=${price} tier=${tier}: fee ${fee} < cost ${cost.toFixed(1)}`);
    }
  }
});

test("zero price → zero fee and zero payout", () => {
  const r = computeFees(0, "free", AFTER);
  assert.equal(r.platformFeeCents, 0);
  assert.equal(r.sellerPayoutCents, 0);
});

test("non-integer / garbage price is coerced to a safe integer", () => {
  assert.equal(computeFees(9970, "free", AFTER).platformFeeCents,
      computeFees(9970.4, "free", AFTER).platformFeeCents); // rounds price first
  assert.equal(computeFees(-500, "free", AFTER).platformFeeCents, 0); // clamped to 0
  assert.equal(computeFees("abc", "free", AFTER).platformFeeCents, 0); // NaN → 0
  assert.equal(computeFees(NaN, "free", AFTER).sellerPayoutCents, 0);
});

test("large amount stays exact (no float drift)", () => {
  const r = computeFees(1000000, "pro", AFTER); // $10,000 sale, pro 5%
  assert.equal(r.platformFeeCents, 50000);
  assert.equal(r.sellerPayoutCents, 950000);
});

test("exported constants match the documented rates", () => {
  assert.equal(PLATFORM_FEE_PERCENT, 0.085);
  assert.equal(PLATFORM_FEE_PERCENT_PRO, 0.05);
  assert.equal(MIN_FEE_CENTS, 135);
  assert.equal(MIN_FEE_CENTS_PRO, 229);
  assert.equal(new Date(MIN_FEE_EFFECTIVE_MS).toISOString(), "2026-12-09T06:00:00.000Z");
});

test("client take-home preview uses the same rates, minimums and start date", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../../js/app-main.js"), "utf8");
  const m = src.match(/const TB_FEES = (\{[^;]+\});/);
  assert.ok(m, "js/app-main.js must define TB_FEES");
  const c = JSON.parse(m[1]);
  assert.deepEqual(c, {
    std: {rate: PLATFORM_FEE_PERCENT, minCents: MIN_FEE_CENTS, minFrom: MIN_FEE_EFFECTIVE_MS},
    pro: {rate: PLATFORM_FEE_PERCENT_PRO, minCents: MIN_FEE_CENTS_PRO, minFrom: 0},
  });
});

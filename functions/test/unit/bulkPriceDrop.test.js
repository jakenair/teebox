"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const P = require("../../lib/bulkPriceDrop");
const callableMod = require("../../bulkLowerListingPrices");
const {executeBulkLowerListingPrices} = callableMod._internal;

const NOW = Date.UTC(2026, 11, 30, 18, 0, 0);
const FUTURE = NOW + 30 * 86400000;
const PAST = NOW - 60000;

const fakeFieldValue = {
  serverTimestamp: () => ({__ts: true}),
};

function makeFakeDb(docsMap) {
  const store = new Map(Object.entries(docsMap).map(([k, v]) => [k, {...v}]));
  const batchSizes = [];

  const makeRef = (docPath) => ({
    path: docPath,
    id: docPath.split("/").pop(),
  });

  const makeSnap = (docPath) => {
    const val = store.get(docPath);
    return {
      exists: val !== undefined,
      id: docPath.split("/").pop(),
      ref: makeRef(docPath),
      data: () => (val ? {...val} : undefined),
    };
  };

  return {
    store,
    batchSizes,
    doc: (p) => makeRef(p),
    getAll: async (...refs) => refs.map((r) => makeSnap(r.path)),
    collection: (col) => {
      const filters = [];
      const q = {
        where: (field, op, val) => {
          filters.push({field, op, val});
          return q;
        },
        get: async () => {
          const docs = [];
          for (const [k, v] of store.entries()) {
            if (!k.startsWith(col + "/")) continue;
            const match = filters.every((f) => f.op === "==" && v[f.field] === f.val);
            if (match) docs.push(makeSnap(k));
          }
          return {docs, empty: docs.length === 0};
        },
      };
      return q;
    },
    batch: () => {
      const ops = [];
      return {
        update: (ref, patch) => ops.push({ref, patch}),
        commit: async () => {
          batchSizes.push(ops.length);
          for (const {ref, patch} of ops) {
            const cur = store.get(ref.path);
            assert.ok(cur, `missing doc on batch update: ${ref.path}`);
            store.set(ref.path, {...cur, ...patch});
          }
        },
      };
    },
  };
}

// ── 1. Price math, rounding, floor, and 5% alert threshold ──────────────────

test("percent discount with whole-dollar rounding", () => {
  const r = P.computeLoweredPrice(200, {discountType: "percent", discountValue: 15, rounding: "whole"});
  assert.equal(r.skipped, false);
  assert.equal(r.newAsk, 170);
  assert.equal(r.dropPct, 15);
  assert.equal(r.floored, false);
  assert.equal(r.triggersWatchlistAlert, true);
});

test("percent discount with .99 rounding never exceeds oldAsk", () => {
  const r = P.computeLoweredPrice(200, {discountType: "percent", discountValue: 10, rounding: "99"});
  assert.equal(r.skipped, false);
  assert.equal(r.newAsk, 180.99);
  assert.ok(r.newAsk < 200);

  // Edge case where floor(raw)+0.99 would be >= oldAsk (e.g. $10.50 - $0.25 = $10.25 -> 10.99 >= 10.50)
  const r2 = P.computeLoweredPrice(10.5, {discountType: "amount", discountValue: 0.25, rounding: "99"});
  assert.equal(r2.skipped, false);
  assert.equal(r2.newAsk, 9.99);
  assert.ok(r2.newAsk < 10.5);
});

test("flat dollar discount enforces $5 minimum floor and never goes <= 0", () => {
  const r = P.computeLoweredPrice(12, {discountType: "amount", discountValue: 50, rounding: "whole"});
  assert.equal(r.skipped, false);
  assert.equal(r.newAsk, 5);
  assert.equal(r.floored, true);
  assert.equal(r.triggersWatchlistAlert, true);
});

test("listing already at or below $5 floor is skipped", () => {
  const r1 = P.computeLoweredPrice(5, {discountType: "percent", discountValue: 20});
  assert.equal(r1.skipped, true);
  assert.equal(r1.reason, "at_or_below_floor");

  const r2 = P.computeLoweredPrice(4, {discountType: "amount", discountValue: 1});
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, "at_or_below_floor");
});

test("tiny discount that rounds to same price is skipped (never no-ops or increases)", () => {
  const r = P.computeLoweredPrice(10, {discountType: "percent", discountValue: 1, rounding: "whole"});
  assert.equal(r.skipped, true);
  assert.equal(r.reason, "no_decrease");
});

test("5% watchlist alert threshold matches onListingPriceUpdate", () => {
  // $100 -> $96 is 4% (below 5%)
  const r4 = P.computeLoweredPrice(100, {discountType: "amount", discountValue: 4});
  assert.equal(r4.triggersWatchlistAlert, false);

  // $100 -> $95 is exactly 5% (triggers alert)
  const r5 = P.computeLoweredPrice(100, {discountType: "amount", discountValue: 5});
  assert.equal(r5.triggersWatchlistAlert, true);
});

// ── 2. Request validation ───────────────────────────────────────────────────

test("validateRequest rejects invalid inputs and deduplicates listingIds", () => {
  assert.equal(P.validateRequest(null).ok, false);
  assert.equal(P.validateRequest({scope: "bogus", discountType: "percent", discountValue: 10}).ok, false);
  assert.equal(P.validateRequest({scope: "selected", listingIds: [], discountType: "percent", discountValue: 10}).ok, false);
  assert.equal(P.validateRequest({scope: "all", discountType: "percent", discountValue: 0}).ok, false);
  assert.equal(P.validateRequest({scope: "all", discountType: "percent", discountValue: -5}).ok, false);
  assert.equal(P.validateRequest({scope: "all", discountType: "percent", discountValue: 95}).ok, false);
  assert.equal(P.validateRequest({scope: "all", discountType: "amount", discountValue: 1000000}).ok, false);
  assert.equal(P.validateRequest({scope: "selected", listingIds: ["bad/id"], discountType: "percent", discountValue: 10}).ok, false);

  const ok = P.validateRequest({scope: "selected", listingIds: ["a", "b", "a"], discountType: "percent", discountValue: 10});
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.listingIds, ["a", "b"]);
  assert.equal(ok.value.rounding, "whole");
});

// ── 3. Eligibility & companion fields ───────────────────────────────────────

test("checkListingEligible skips non-active, expired, sold-out, and in-checkout listings", () => {
  const base = {sellerId: "s1", status: "active", ask: 100, expiresAt: FUTURE};
  assert.equal(P.checkListingEligible(base, NOW).eligible, true);

  for (const status of ["sold", "pending", "removed", "hidden", "flagged", "expired"]) {
    const res = P.checkListingEligible({...base, status}, NOW);
    assert.equal(res.eligible, false, status);
    assert.equal(res.reason, status);
  }
  assert.equal(P.checkListingEligible({...base, expiresAt: PAST}, NOW).reason, "expired");
  assert.equal(P.checkListingEligible({...base, quantityReserved: 1, pendingUntil: FUTURE}, NOW).reason, "in_checkout");
  assert.equal(P.checkListingEligible({...base, pendingPaymentIntentId: "pi_1"}, NOW).reason, "in_checkout");
  // Lapsed checkout window is eligible again
  assert.equal(P.checkListingEligible({...base, quantityReserved: 1, pendingUntil: PAST}, NOW).eligible, true);
  assert.equal(P.checkListingEligible({...base, quantity: 2, quantitySold: 2}, NOW).reason, "sold");
});

test("buildPriceUpdate mirrors updateListing companion fields", () => {
  const u1 = P.buildPriceUpdate({requiresAuth: true, authReviewState: "pending"}, 250, fakeFieldValue);
  assert.equal(u1.ask, 250);
  assert.equal(u1.bid, 225);
  assert.equal(u1.requiresAuth, false);
  assert.equal(u1.authReviewState, "na");
  assert.deepEqual(u1.updatedAt, {__ts: true});

  // Never clears a rejected authenticity review
  const u2 = P.buildPriceUpdate({requiresAuth: true, authReviewState: "rejected"}, 250, fakeFieldValue);
  assert.equal(u2.authReviewState, undefined);
});

// ── 4. Callable execution (ownership, skipping, Shopify lock, batching) ─────

test("executeBulkLowerListingPrices scope=all updates only eligible own listings and skips others", async () => {
  const db = makeFakeDb({
    "listings/ok1": {sellerId: "u1", status: "active", ask: 200, expiresAt: FUTURE},
    "listings/ok2": {sellerId: "u1", status: "active", ask: 10, expiresAt: FUTURE},
    "listings/atFloor": {sellerId: "u1", status: "active", ask: 5, expiresAt: FUTURE},
    "listings/inCheckout": {sellerId: "u1", status: "active", ask: 150, quantityReserved: 1, pendingUntil: FUTURE},
    "listings/expired": {sellerId: "u1", status: "active", ask: 150, expiresAt: PAST},
    "listings/shopifyLocked": {sellerId: "u1", status: "active", ask: 300, source: "shopify", expiresAt: FUTURE},
    "listings/sold": {sellerId: "u1", status: "sold", ask: 200},
    "listings/hidden": {sellerId: "u1", status: "hidden", ask: 200},
    "listings/removed": {sellerId: "u1", status: "removed", ask: 200},
    "listings/otherSeller": {sellerId: "u2", status: "active", ask: 200, expiresAt: FUTURE},
  });

  const res = await executeBulkLowerListingPrices(
      {
        db,
        FieldValue: fakeFieldValue,
        now: () => NOW,
        managedByShopify: async (_db, id) => (id === "shopifyLocked" ? {shopDomain: "shop.myshopify.com", itemId: "i1"} : null),
      },
      "u1",
      {scope: "all", discountType: "amount", discountValue: 20, rounding: "whole"},
  );

  assert.equal(res.ok, true);
  assert.equal(res.updatedCount, 2);
  assert.equal(res.flooredCount, 1);
  assert.equal(res.alertEligibleCount, 2);
  assert.equal(db.store.get("listings/ok1").ask, 180);
  assert.equal(db.store.get("listings/ok1").bid, 162);
  assert.equal(db.store.get("listings/ok2").ask, 5); // floored
  assert.equal(db.store.get("listings/atFloor").ask, 5);
  assert.equal(db.store.get("listings/inCheckout").ask, 150);
  assert.equal(db.store.get("listings/expired").ask, 150);
  assert.equal(db.store.get("listings/shopifyLocked").ask, 300);
  assert.equal(db.store.get("listings/otherSeller").ask, 200);
  assert.equal(res.skippedByReason.at_or_below_floor, 1);
  assert.equal(res.skippedByReason.in_checkout, 1);
  assert.equal(res.skippedByReason.expired, 1);
  assert.equal(res.skippedByReason.managed_in_shopify, 1);
});

test("executeBulkLowerListingPrices scope=selected rejects another seller's listing", async () => {
  const db = makeFakeDb({
    "listings/mine": {sellerId: "u1", status: "active", ask: 100, expiresAt: FUTURE},
    "listings/theirs": {sellerId: "u2", status: "active", ask: 100, expiresAt: FUTURE},
  });

  await assert.rejects(
      () => executeBulkLowerListingPrices(
          {db, FieldValue: fakeFieldValue, now: () => NOW, managedByShopify: async () => null},
          "u1",
          {scope: "selected", listingIds: ["mine", "theirs"], discountType: "percent", discountValue: 10},
      ),
      (err) => err && err.code === "permission-denied",
  );
  // Nothing written when permission check fails
  assert.equal(db.store.get("listings/mine").ask, 100);
});

test("executeBulkLowerListingPrices chunks writes into Firestore batches under 500", async () => {
  const docs = {};
  for (let i = 0; i < 450; i++) {
    docs[`listings/L${i}`] = {sellerId: "u1", status: "active", ask: 100, expiresAt: FUTURE};
  }
  const db = makeFakeDb(docs);
  const res = await executeBulkLowerListingPrices(
      {db, FieldValue: fakeFieldValue, now: () => NOW, managedByShopify: async () => null},
      "u1",
      {scope: "all", discountType: "percent", discountValue: 10},
  );
  assert.equal(res.updatedCount, 450);
  assert.deepEqual(db.batchSizes, [400, 50]);
  assert.equal(db.store.get("listings/L0").ask, 90);
  assert.equal(db.store.get("listings/L449").ask, 90);
});

test("seller-facing Run a Sale UI never uses the word SKU/SKUs", () => {
  const saleJs = fs.readFileSync(path.join(__dirname, "../../../js/shop-sale.js"), "utf8");
  assert.equal(/\bskus?\b/i.test(saleJs), false, "js/shop-sale.js must not mention SKU/SKUs");
  assert.equal(Object.keys(callableMod).includes("_internal"), false, "_internal must stay non-enumerable");
  assert.equal(typeof callableMod.bulkLowerListingPrices, "function");
});

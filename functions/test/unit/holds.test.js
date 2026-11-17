"use strict";
const test = require("node:test");
const assert = require("node:assert");
const holds = require("../../lib/holds");

const FV = {delete: () => "__DEL__"};
const ts = (ms) => ({toMillis: () => ms});
function fakeDb(doc) {
  const state = {doc: doc ? {...doc} : null};
  const ref = {get: async () => ({exists: !!state.doc, data: () => state.doc})};
  const db = {runTransaction: async (fn) => fn({
    get: async () => ({exists: !!state.doc, data: () => state.doc}),
    update: (_r, u) => { for (const [k, v] of Object.entries(u)) { if (v === "__DEL__") delete state.doc[k]; else state.doc[k] = v; } },
  })};
  return {db, ref, state};
}
const stripeWith = (cancelOk, status) => ({paymentIntents: {
  cancel: async () => { if (!cancelOk) throw new Error("cannot cancel"); return {status: "canceled"}; },
  retrieve: async () => ({status}),
}});
const NOW = 1_800_000_000_000;

test("HOLD_MS is 10 minutes", () => assert.strictEqual(holds.HOLD_MS, 600000));

test("expired hold: PI cancelled, then released", async () => {
  const {db, ref, state} = fakeDb({status: "pending", pendingUntil: ts(NOW - 1), pendingPaymentIntentId: "pi_1", pendingBuyer: "b1"});
  const r = await holds.releaseExpiredHold({db, stripe: stripeWith(true), FieldValue: FV, listingRef: ref, now: NOW});
  assert.deepStrictEqual(r, {released: true, piId: "pi_1"});
  assert.strictEqual(state.doc.status, "active");
  assert.ok(!("pendingPaymentIntentId" in state.doc));
});

test("expired hold whose payment already SUCCEEDED is not released (buyer won the race)", async () => {
  const {db, ref, state} = fakeDb({status: "pending", pendingUntil: ts(NOW - 1), pendingPaymentIntentId: "pi_1", pendingBuyer: "b1"});
  const r = await holds.releaseExpiredHold({db, stripe: stripeWith(false, "succeeded"), FieldValue: FV, listingRef: ref, now: NOW});
  assert.strictEqual(r.released, false);
  assert.strictEqual(r.reason, "payment-succeeded");
  assert.strictEqual(state.doc.status, "pending");
});

test("unknown Stripe state fails safe (no release)", async () => {
  const {db, ref} = fakeDb({status: "pending", pendingUntil: ts(NOW - 1), pendingPaymentIntentId: "pi_1"});
  const s = {paymentIntents: {cancel: async () => { throw new Error("x"); }, retrieve: async () => { throw new Error("down"); }}};
  const r = await holds.releaseExpiredHold({db, stripe: s, FieldValue: FV, listingRef: ref, now: NOW});
  assert.deepStrictEqual(r, {released: false, reason: "payment-unknown", piId: "pi_1"});
});

test("live (unexpired) hold is never touched", async () => {
  const {db, ref} = fakeDb({status: "pending", pendingUntil: ts(NOW + 60000), pendingPaymentIntentId: "pi_1"});
  const r = await holds.releaseExpiredHold({db, stripe: stripeWith(true), FieldValue: FV, listingRef: ref, now: NOW});
  assert.strictEqual(r.reason, "not-expired");
});

test("saleConflict", () => {
  assert.strictEqual(holds.saleConflict({status: "pending", pendingPaymentIntentId: "pi_1", pendingBuyer: "b1"}, "pi_1", "b1", 1), null);
  assert.strictEqual(holds.saleConflict({status: "active", quantity: 1, quantitySold: 0}, "pi_1", "b1", 1), null);
  assert.strictEqual(holds.saleConflict({status: "sold", soldTo: "b2"}, "pi_1", "b1", 1), "sold");
  assert.strictEqual(holds.saleConflict({status: "sold", soldTo: "b1", orderId: "pi_0"}, "pi_1", "b1", 1), "sold");
  assert.strictEqual(holds.saleConflict({status: "pending", pendingPaymentIntentId: "pi_2", pendingBuyer: "b2"}, "pi_1", "b1", 1), "reserved-by-other");
  assert.strictEqual(holds.saleConflict({status: "pending", pendingPaymentIntentId: "pi_2", pendingBuyer: "b1"}, "pi_1", "b1", 1), null);
  assert.strictEqual(holds.saleConflict({status: "active", quantity: 3, quantitySold: 3}, "pi_1", "b1", 1), "sold-out");
  assert.strictEqual(holds.saleConflict({status: "active", quantity: 3, quantitySold: 2}, "pi_1", "b1", 2), "sold-out");
  assert.strictEqual(holds.saleConflict(null, "pi_1", "b1", 1), null);
});

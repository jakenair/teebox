// functions/test/unit/refundRelist.test.js — what a full refund does to a listing, and the seller's relist answer.
const test = require("node:test");
const assert = require("node:assert/strict");
const {afterFullRefund, decide, PENDING, DECLINED} = require("../../lib/refundRelist");
const SALE = ["soldAt", "soldTo", "orderId"];

test("a sold-out listing is parked off sale, never active", () => {
  const r = afterFullRefund({status: "sold", quantity: 1, quantitySold: 1}, 1, "pi_1");
  assert.deepEqual(r.set, {quantitySold: 0, status: "removed", removedReason: PENDING, refundHoldOrderId: "pi_1"});
  assert.deepEqual(r.del, SALE);
  assert.equal(r.offer, "pending");
});

test("a multi-unit listing with units left stays on sale, refunded unit stays out", () => {
  const r = afterFullRefund({status: "active", quantity: 3, quantitySold: 1}, 1, "pi_1");
  assert.deepEqual(r, {set: {}, del: [], offer: "pending"});
});

test("a taken-down listing is never offered or restored", () => {
  for (const st of ["removed", "flagged", "hidden", "expired"]) {
    const r = afterFullRefund({status: st, quantity: 1, quantitySold: 1}, 1, "pi_1");
    assert.equal(r.offer, "na"); assert.equal(r.set.status, undefined); assert.equal(r.set.quantitySold, 0);
  }
});

test("Yes relists a parked listing; No keeps it removed", () => {
  const parked = {status: "removed", removedReason: PENDING, refundHoldOrderId: "pi_1", quantity: 1, quantitySold: 0};
  const yes = decide(parked, 1, "pi_1", true);
  assert.equal(yes.result, "relisted"); assert.equal(yes.set.status, "active"); assert.ok(yes.del.includes("refundHoldOrderId"));
  const no = decide(parked, 1, "pi_1", false);
  assert.deepEqual([no.result, no.set.removedReason, no.set.status], ["kept-off", DECLINED, undefined]);
});

test("Yes cannot undo someone else's takedown, another order's hold, or a deleted listing", () => {
  assert.equal(decide({status: "removed", removedReason: "counterfeit"}, 1, "pi_1", true).result, "unavailable");
  assert.equal(decide({status: "removed", removedReason: PENDING, refundHoldOrderId: "pi_2"}, 1, "pi_1", true).result, "unavailable");
  assert.equal(decide({status: "removed", removedReason: DECLINED}, 1, "pi_1", true).result, "unavailable");
  assert.equal(decide({status: "removed", removedReason: DECLINED, refundHoldOrderId: "pi_1"}, 1, "pi_1", true).result, "relisted"); // No, then Yes later
  assert.equal(decide(null, 1, "pi_1", true).result, "unavailable");
  assert.equal(decide({status: "removed", removedReason: "counterfeit", refundHoldOrderId: "pi_1"}, 1, "pi_1", true).result, "unavailable"); // taken down after the refund
  assert.deepEqual(decide({status: "sold", quantitySold: 1}, 1, "pi_1", true).set, {});
});

test("multi-unit: Yes returns the unit to stock, No leaves it out", () => {
  assert.deepEqual(decide({status: "active", quantity: 3, quantitySold: 2}, 1, "pi_1", true), {set: {quantitySold: 1}, del: [], result: "relisted"});
  assert.deepEqual(decide({status: "active", quantity: 3, quantitySold: 2}, 1, "pi_1", false), {set: {}, del: [], result: "kept-off"});
});

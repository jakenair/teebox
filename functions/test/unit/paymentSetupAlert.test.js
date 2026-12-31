"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("../../lib/paymentSetupAlert");
const S = require("../../lib/statsEvents");

test("setup errors alert; card declines and buyer-side failures never do", () => {
  for (const r of ["invalid_request_error", "payment_intent_invalid_parameter", "parameter_missing", "parameter_invalid_empty",
    "payment_intent_unexpected_state", "api_error", "resource_missing", "amount_too_small"]) assert.equal(P.isSetupError(r), true, r);
  for (const r of ["card_declined", "generic_decline", "insufficient_funds", "expired_card", "incorrect_cvc", "incorrect_number",
    "do_not_honor", "lost_card", "stolen_card", "processing_error", "payment_intent_authentication_failure", "incomplete_number",
    "card_error", "validation_error", "unknown", "", null, "fraudulent"]) assert.equal(P.isSetupError(r), false, String(r));
});

function fakeDb() {
  let data = null;
  const ref = {};
  return {doc: () => ref, runTransaction: async (fn) => fn({get: async () => ({exists: !!data, data: () => data}), set: (_r, v) => { data = {...(data || {}), ...v}; }})};
}
test("one email per 15 minutes; the next one says how many happened in between", async () => {
  const db = fakeDb(); const t0 = 1e12;
  assert.deepEqual(await P.admit(db, t0), {alert: true, count: 1});
  assert.deepEqual(await P.admit(db, t0 + 60e3), {alert: false, count: 1});
  assert.deepEqual(await P.admit(db, t0 + 120e3), {alert: false, count: 2});
  assert.deepEqual(await P.admit(db, t0 + P.EVERY_MS + 1), {alert: true, count: 3});
  assert.deepEqual(await P.admit(db, t0 + P.EVERY_MS + 2), {alert: false, count: 1});
});
test("a broken counter still alerts", async () => {
  assert.deepEqual(await P.admit({doc: () => ({}), runTransaction: async () => { throw new Error("down"); }}), {alert: true, count: 1});
});
test("payment_failed is saved as a checkout step with the reason code only", () => {
  const b = S.build({name: "Stat:payment_failed", eventId: "e1", listingId: "abc123", reason: "payment_intent_invalid_parameter", device: "iphone", guest: false, internal: false});
  assert.equal(b.doc.type, "payment_failed");
  assert.equal(b.doc.reason, "payment_intent_invalid_parameter");
  assert.deepEqual(Object.keys(b.doc).sort(), ["device", "guest", "iab", "internal", "listingId", "platform", "reason", "type", "valueCents"]);
});

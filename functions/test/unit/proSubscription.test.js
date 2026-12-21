"use strict";
// Pro subscription fixes (2026-12-21): event-order guard and the Pro price check.
const {describe, it} = require("node:test");
const assert = require("assert");
const S = require("../../lib/subscription");

const sub = (lookup, extra = {}) => ({id: "sub_1", customer: "cus_1", status: "active",
  items: {data: [{price: {id: "price_x", lookup_key: lookup}}]}, ...extra});

describe("Pro price check", () => {
  it("only the teebox_pro_monthly_v1 price makes a seller Pro", () => {
    assert.strictEqual(S.isProSubscription(sub("teebox_pro_monthly_v1")), true);
    assert.strictEqual(S.isProSubscription(sub("some_other_plan")), false);
    assert.strictEqual(S.isProSubscription(sub(undefined)), false);
    assert.strictEqual(S.isProSubscription({id: "sub_2"}), false);
    assert.strictEqual(S.isProSubscription(null), false);
  });
});

describe("event-order guard uses Stripe's event time", () => {
  it("never drops the activating event that was created first but arrives after processing", () => {
    // created (incomplete) at T=100 is applied; updated (active) created at T=101 arrives later
    assert.strictEqual(S.isStaleEvent({proSubscriptionEventAt: 100}, 101), false);
    // the old bug: compared against processing time; a T=101 event processed after a
    // server timestamp of T=102 was dropped. Now only a truly older event is skipped.
    assert.strictEqual(S.isStaleEvent({proSubscriptionEventAt: 102}, 101), true);
  });
  it("same second is applied; no history applies anything", () => {
    assert.strictEqual(S.isStaleEvent({proSubscriptionEventAt: 100}, 100), false);
    assert.strictEqual(S.isStaleEvent({}, 100), false);
    assert.strictEqual(S.isStaleEvent({proSubscriptionEventAt: 100}, 0), false);
    assert.strictEqual(S.isStaleEvent(null, 5), false);
  });
});

"use strict";
// Pro lifecycle on Stripe API dahlia payloads (2026-12-21): failed renewal,
// refunded $19.99 charge, cancel at period end, and order refunds left alone.
// The handlers run against an in-memory Firestore; nothing touches prod.
const {describe, it, beforeEach} = require("node:test");
const assert = require("assert");
const admin = require("firebase-admin");

// ── in-memory Firestore: users + profiles, the calls lib/subscription makes ──
const store = new Map();
const merge = (path, data) => {
  const cur = store.get(path) || {};
  const next = {...cur};
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === "object" && v.constructor && /FieldValue|Transform|Sentinel/.test(v.constructor.name)) next[k] = "<server>";
    else next[k] = v;
  }
  store.set(path, next);
};
const ref = (path) => ({
  id: path.split("/").pop(),
  path,
  get: async () => ({exists: store.has(path), id: path.split("/").pop(), ref: ref(path), data: () => store.get(path)}),
  set: async (data) => merge(path, data),
});
const fakeDb = {
  doc: (path) => ref(path),
  collection: (name) => ({
    where: (field, _op, val) => ({
      limit: () => ({
        get: async () => {
          const docs = [...store.entries()]
              .filter(([p, d]) => p.startsWith(name + "/") && d[field] === val)
              .map(([p]) => ({id: p.split("/").pop(), ref: ref(p), data: () => store.get(p)}));
          return {empty: docs.length === 0, docs};
        },
      }),
    }),
  }),
};
const realFirestore = admin.firestore;
const fs = () => fakeDb;
fs.FieldValue = realFirestore.FieldValue;
fs.Timestamp = realFirestore.Timestamp;
Object.defineProperty(admin, "firestore", {configurable: true, get: () => fs});
Object.defineProperty(admin, "auth", {configurable: true, get: () => () => ({revokeRefreshTokens: async () => {}})});

const S = require("../../lib/subscription");

const UID = "seller1";
const CUS = "cus_seller1";
const proSub = (status, extra = {}) => ({
  id: "sub_pro", customer: CUS, status, cancel_at_period_end: false,
  items: {data: [{price: {id: "price_new", lookup_key: "teebox_pro_monthly_v1"}, current_period_end: 1800000000}]},
  ...extra,
});
const user = () => store.get(`users/${UID}`);
const profile = () => store.get(`profiles/${UID}`) || {};

beforeEach(() => {
  store.clear();
  store.set(`users/${UID}`, {stripeCustomerId: CUS});
});

describe("dahlia field locations", () => {
  it("invoice → subscription via invoice.parent.subscription_details (old shape still read)", () => {
    assert.strictEqual(S.invoiceSubscriptionId({parent: {type: "subscription_details", subscription_details: {subscription: "sub_pro"}}}), "sub_pro");
    assert.strictEqual(S.invoiceSubscriptionId({subscription: "sub_old"}), "sub_old");
    assert.strictEqual(S.invoiceSubscriptionId({parent: null}), null);
  });
  it("period end comes from the subscription item", () => {
    assert.strictEqual(S.subscriptionPeriodEndSec(proSub("active")), 1800000000);
    assert.strictEqual(S.subscriptionPeriodEndSec({current_period_end: 1700000000, items: {data: [{}]}}), 1700000000);
  });
  it("activation stores the period end from the item", async () => {
    await S.handleSubscriptionUpsert(proSub("active"), 100);
    assert.strictEqual(user().tier, "pro");
    assert.strictEqual(user().proCurrentPeriodEnd.toMillis(), 1800000000 * 1000);
    assert.strictEqual(profile().isPro, true);
  });
});

describe("failed renewal", () => {
  it("past_due keeps Pro during Smart Retries; when retries end Stripe cancels and Pro ends", async () => {
    await S.handleSubscriptionUpsert(proSub("active"), 100);
    await S.handleSubscriptionUpsert(proSub("past_due"), 200);
    assert.strictEqual(user().tier, "pro");
    assert.strictEqual(user().proSubscriptionStatus, "past_due");
    // Retries exhausted → "cancel the subscription" → customer.subscription.deleted
    await S.handleSubscriptionDeleted(proSub("canceled"), 300);
    assert.strictEqual(user().tier, "free");
    assert.strictEqual(profile().isPro, false);
  });
  it("if retries end in 'unpaid' instead, Pro ends too", async () => {
    await S.handleSubscriptionUpsert(proSub("active"), 100);
    await S.handleSubscriptionUpsert(proSub("unpaid"), 300);
    assert.strictEqual(user().tier, "free");
  });
});

describe("refunded $19.99 charge", () => {
  const subCharge = {id: "ch_sub", customer: CUS, payment_intent: "pi_sub", refunded: true, amount: 1999, amount_refunded: 1999};
  const stripeFor = (invoiceFor) => ({
    invoicePayments: {list: async ({payment}) => ({data: invoiceFor[payment.payment_intent] ? [{invoice: invoiceFor[payment.payment_intent]}] : []})},
    invoices: {retrieve: async (id) => ({id, parent: {type: "subscription_details", subscription_details: {subscription: "sub_pro"}}})},
  });

  it("a full refund of the Pro charge ends Pro immediately", async () => {
    await S.handleSubscriptionUpsert(proSub("active"), 100);
    const subId = await S.subscriptionIdForCharge(stripeFor({pi_sub: "in_1"}), subCharge);
    assert.strictEqual(subId, "sub_pro");
    await S.handleSubscriptionChargeRefunded(subCharge, subId, 150);
    assert.strictEqual(user().tier, "free");
    assert.strictEqual(user().proSubscriptionStatus, "refunded");
    assert.strictEqual(profile().isPro, false);
  });
  it("an order refund (no invoice behind the PaymentIntent) is told apart and never touches Pro", async () => {
    await S.handleSubscriptionUpsert(proSub("active"), 100);
    const orderCharge = {id: "ch_order", customer: null, payment_intent: "pi_order", refunded: true};
    const subId = await S.subscriptionIdForCharge(stripeFor({pi_sub: "in_1"}), orderCharge);
    assert.strictEqual(subId, null);
    assert.strictEqual(user().tier, "pro");
  });
  it("a partial refund leaves Pro on", async () => {
    await S.handleSubscriptionUpsert(proSub("active"), 100);
    await S.handleSubscriptionChargeRefunded({...subCharge, refunded: false, amount_refunded: 500}, "sub_pro", 150);
    assert.strictEqual(user().tier, "pro");
  });
  it("a refund on some other subscription leaves Pro on", async () => {
    await S.handleSubscriptionUpsert(proSub("active"), 100);
    await S.handleSubscriptionChargeRefunded(subCharge, "sub_other", 150);
    assert.strictEqual(user().tier, "pro");
  });
});

describe("cancel at period end", () => {
  it("cancel in the portal keeps Pro until the period ends, then deleted ends it", async () => {
    await S.handleSubscriptionUpsert(proSub("active"), 100);
    await S.handleSubscriptionUpsert(proSub("active", {cancel_at_period_end: true}), 200);
    assert.strictEqual(user().tier, "pro");
    assert.strictEqual(user().proCancelAtPeriodEnd, true);
    await S.handleSubscriptionDeleted(proSub("canceled", {cancel_at_period_end: true}), 300);
    assert.strictEqual(user().tier, "free");
    assert.strictEqual(user().proCancelAtPeriodEnd, false);
    assert.strictEqual(profile().isPro, false);
  });
});

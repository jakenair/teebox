"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isTestStripeKey,
  customerFieldForKey,
  ensureBuyerCustomerSession,
} = require("../../lib/buyerCustomer");

test("customerFieldForKey separates live and test keys", () => {
  assert.equal(isTestStripeKey("sk_test_123"), true);
  assert.equal(isTestStripeKey("rk_test_abc"), true);
  assert.equal(isTestStripeKey("sk_live_123"), false);
  assert.equal(customerFieldForKey("sk_test_123"), "stripeTestCustomerId");
  assert.equal(customerFieldForKey("sk_live_123"), "stripeCustomerId");
  assert.equal(customerFieldForKey(""), "stripeCustomerId");
});

test("ensureBuyerCustomerSession creates live customer and session when missing", async () => {
  const writes = [];
  const createdCustomers = [];
  const createdSessions = [];
  const stripeClient = {
    customers: {
      create: async (params, opts) => {
        createdCustomers.push({params, opts});
        return {id: "cus_live_new1"};
      },
    },
    customerSessions: {
      create: async (params) => {
        createdSessions.push(params);
        return {client_secret: "cuss_secret_123"};
      },
    },
  };
  const userRef = {
    set: async (data, opts) => writes.push({data, opts}),
  };
  const FieldValue = {serverTimestamp: () => "TS"};

  const res = await ensureBuyerCustomerSession({
    stripeClient,
    userRef,
    uid: "buyer_1",
    email: "buyer@example.com",
    name: "Dylan",
    userData: {},
    secretKey: "sk_live_xxx",
    FieldValue,
  });

  assert.equal(res.customerId, "cus_live_new1");
  assert.equal(res.customerSessionClientSecret, "cuss_secret_123");
  assert.equal(createdCustomers.length, 1);
  assert.equal(createdCustomers[0].opts.idempotencyKey, "buyer-cus-live-buyer_1");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].data.stripeCustomerId, "cus_live_new1");
  assert.equal(writes[0].data.stripeCustomerCreatedAt, "TS");
  assert.equal(createdSessions[0].components.payment_element.features.payment_method_redisplay, "enabled");
});

test("ensureBuyerCustomerSession reuses existing test customer without touching live field", async () => {
  let createCalls = 0;
  const stripeClient = {
    customers: {create: async () => { createCalls++; return {id: "cus_nope"}; }},
    customerSessions: {create: async (p) => ({client_secret: "cuss_" + p.customer})},
  };
  const res = await ensureBuyerCustomerSession({
    stripeClient,
    userRef: null,
    uid: "buyer_2",
    userData: {stripeCustomerId: "cus_live_keep", stripeTestCustomerId: "cus_test_ok"},
    secretKey: "sk_test_xxx",
  });
  assert.equal(createCalls, 0);
  assert.equal(res.customerId, "cus_test_ok");
  assert.equal(res.customerSessionClientSecret, "cuss_cus_test_ok");
});

test("ensureBuyerCustomerSession self-heals resource_missing customer ID", async () => {
  let attempts = 0;
  const writes = [];
  const stripeClient = {
    customers: {create: async () => ({id: "cus_live_recreated"})},
    customerSessions: {
      create: async (p) => {
        attempts++;
        if (p.customer === "cus_stale_from_test") {
          const err = new Error("No such customer: 'cus_stale_from_test'");
          err.code = "resource_missing";
          throw err;
        }
        return {client_secret: "cuss_healed"};
      },
    },
  };
  const res = await ensureBuyerCustomerSession({
    stripeClient,
    userRef: {set: async (d) => writes.push(d)},
    uid: "buyer_3",
    userData: {stripeCustomerId: "cus_stale_from_test"},
    secretKey: "sk_live_xxx",
    FieldValue: {serverTimestamp: () => "TS"},
  });
  assert.equal(attempts, 2);
  assert.equal(res.customerId, "cus_live_recreated");
  assert.equal(res.customerSessionClientSecret, "cuss_healed");
  assert.equal(writes[0].stripeCustomerId, "cus_live_recreated");
});

test("ensureBuyerCustomerSession fails open when Stripe throws", async () => {
  const stripeClient = {
    customers: {create: async () => { throw new Error("Stripe 503"); }},
    customerSessions: {create: async () => ({client_secret: "nope"})},
  };
  const res = await ensureBuyerCustomerSession({
    stripeClient,
    uid: "buyer_4",
    userData: {},
    secretKey: "sk_live_xxx",
  });
  assert.deepEqual(res, {customerId: null, customerSessionClientSecret: null});
});

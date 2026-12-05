"use strict";
// Order-email payload snapshot (2026-12-05). Runs the REAL order-email
// producers of a functions tree (emailTriggers.js: order placed buyer+seller,
// label, out for delivery, funds released, refund, dispute buyer+seller+admin,
// shipped, delivered) plus the single-listing "your listing is live" email,
// on the in-memory database with the clock frozen, and records exactly what
// each one hands to Resend (payload + options). Nothing is sent: the `resend`
// module is replaced by a recorder.
//
// Used by test/unit/orderEmailSnapshot.test.js, and run against a checkout of
// origin/main to make the golden file:
//   node -e 'require("<branch>/functions/test/unit/helpers/orderEmailSnapshot.js")
//     .snapshot("<main>/functions").then((s) => console.log(JSON.stringify(s, null, 1)))'
// Call it once per process (it patches require.cache and firebase-admin).

const path = require("node:path");
const crypto = require("node:crypto");
const {mock} = require("node:test");

const FIXED_NOW = Date.UTC(2026, 11, 5, 18, 0, 0);
const sha = (s) => (s == null ? s : crypto.createHash("sha256").update(String(s)).digest("hex"));

/** Same object with html/text replaced by their sha256 (keeps the file small). */
function digest(payload) {
  const p = {...payload};
  if ("html" in p) p.html = sha(p.html);
  if ("text" in p) p.text = sha(p.text);
  return p;
}

async function snapshot(fnRoot, {resendAnswers} = {}) {
  const req = (m) => require(require.resolve(m, {paths: [fnRoot]}));
  process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || "re_stub_not_a_key";
  mock.timers.enable({apis: ["Date"], now: FIXED_NOW});

  const calls = [];
  const resendPath = require.resolve("resend", {paths: [fnRoot]});
  require.cache[resendPath] = {id: resendPath, filename: resendPath, loaded: true, exports: {
    Resend: class {
      constructor() {
        this.emails = {send: async (payload, options) => {
          calls.push({payload: JSON.parse(JSON.stringify(payload)), options: JSON.parse(JSON.stringify(options || {}))});
          const a = resendAnswers && resendAnswers.shift();
          return a || {data: {id: "re_" + calls.length}, error: null};
        }};
      }
    },
  }};
  for (const stub of [["lib/push.js", {sendPush: async () => ({sent: 1})}]]) {
    const p = path.join(fnRoot, stub[0]);
    require.cache[p] = {id: p, filename: p, loaded: true, exports: stub[1]};
  }

  const {fakeFirestore, Timestamp, FieldValue} = require("./fakeFirestore");
  const B = "qa_snap_buyer"; const S = "qa_snap_seller";
  const order = (extra) => ({buyerId: B, sellerId: S, listingId: "L1", amount: 245, amountCents: 26200,
    itemCents: 24500, shippingCents: 1700, quantity: 1, fulfillmentStatus: "awaiting_seller_shipment",
    shipping: {name: "Pat Buyer", line1: "1 Fairway Dr", city: "Austin", state: "TX", postal_code: "78701", country: "US"},
    createdAt: Timestamp.fromMillis(FIXED_NOW - 3600000), ...extra});
  const f = fakeFirestore({
    [`users/${B}`]: {displayName: "Pat Buyer", firstName: "Pat"},
    [`users/${S}`]: {displayName: "Sam Seller", firstName: "Sam", stripeChargesEnabled: true,
      shippingFrom: {name: "Sam", line1: "2 Tee Ln", city: "Dallas", state: "TX", postal_code: "75201", country: "US"}},
    "listings/L1": {sellerId: S, title: "Scotty Cameron Newport 2", ask: 245, cat: "putters", brand: "Scotty Cameron",
      condition: "Very Good", photos: ["https://firebasestorage.googleapis.com/v0/b/x/o/p1.jpg?alt=media"], status: "sold"},
    "orders/O1": order({}),
    "orders/O2": order({fulfillmentStatus: "awaiting_seller_shipment"}),
    "orders/O3": order({fulfillmentStatus: "shipped", trackingNumber: "9400100000000000000000"}),
  });
  const admin = req("firebase-admin");
  Object.defineProperty(admin, "firestore", {configurable: true, value: Object.assign(() => f.db, {FieldValue, Timestamp})});
  Object.defineProperty(admin, "auth", {configurable: true, value: () => ({
    getUser: async (uid) => ({uid, email: `delivered+${uid}@resend.dev`, emailVerified: true}),
  })});

  const ET = require(path.join(fnRoot, "emailTriggers.js"));
  const SE = require(path.join(fnRoot, "securityEmailTriggers.js"));
  const snap = (id, d) => ({params: {orderId: id, payoutId: id, refundId: id, disputeId: id, listingId: id},
    data: {data: () => d, ref: f.db.doc("listings/" + id)}});
  const change = (id, b, a) => ({params: {orderId: id}, data: {before: {data: () => b}, after: {data: () => a}}});

  const out = [];
  const step = async (label, fn) => {
    const from = calls.length;
    await fn();
    for (const c of calls.slice(from)) out.push({label, payload: digest(c.payload), options: c.options});
  };
  const o1 = f.store.get("orders/O1");
  await step("OrderPlacedBuyer+Seller", () => ET.onOrderCreatedEmail.run(snap("O1", o1)));
  await step("LabelCreated", () => ET.onOrderLabelEmail.run(change("O1", o1, {...o1, labelUrl: "https://shippo.example/label.pdf"})));
  await step("OrderOutForDelivery", () => ET.onOrderShippingStatusEmail.run(change("O1",
      {...o1, shippingStatus: "transit"}, {...o1, shippingStatus: "out_for_delivery", trackingNumber: "9400100000000000000000",
        trackingCarrier: "usps", trackingUrl: "https://tools.usps.com/x"})));
  await step("FundsReleased", () => ET.onPayoutReleasedEmail.run(snap("P1", {sellerId: S, orderId: "O1", amount: 22400, amountCents: 22400})));
  await step("RefundIssued", () => ET.onRefundEmail.run(snap("R1", {orderId: "O1", amount: 26200, amountCents: 26200, reason: "requested_by_customer"})));
  await step("DisputeOpened buyer+seller+admin", () => ET.onDisputeOpenedEmail.run(snap("D1", {orderId: "O1", reason: "not_as_described",
    details: "Grip is torn", openedBy: B})));
  await step("OrderShipped", () => ET.markOrderShipped.run({auth: {uid: S, token: {}}, data: {orderId: "O2", carrier: "usps",
    trackingNumber: "9400100000000000000001"}}));
  await step("DeliveredSeller", () => ET.confirmOrderDelivered.run({auth: {uid: B, token: {}}, data: {orderId: "O3"}}));
  // Single listing from the Sell form (no source): the per-listing email.
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => realSetTimeout(fn, 0);
  try {
    const l2 = {sellerId: S, title: "Titleist TSR3 Driver", ask: 320, cat: "putters", condition: "Excellent", status: "active",
      photos: ["https://firebasestorage.googleapis.com/v0/b/x/o/p2.jpg?alt=media"]};
    f.store.set("listings/L2", l2);
    await step("ListingLive (single)", () => SE.onListingLive.run(snap("L2", l2)));
  } finally {
    global.setTimeout = realSetTimeout;
  }
  mock.timers.reset();
  return out;
}

module.exports = {snapshot, digest, FIXED_NOW};

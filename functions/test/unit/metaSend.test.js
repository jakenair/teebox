// What actually goes out to Meta (2026-12-16): the real functions run here, with
// the HTTPS call replaced by a recorder. Nothing can reach Meta from this file.
const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("https");
const {EventEmitter} = require("events");

const sent = [];
https.request = (opts, cb) => {
  const req = new EventEmitter();
  let body = "";
  req.write = (d) => {
    body += d;
  };
  req.destroy = () => {};
  req.end = () => {
    sent.push({host: opts.hostname, path: String(opts.path).split("?")[0], body: JSON.parse(body)});
    const res = new EventEmitter();
    res.statusCode = 200;
    cb(res);
    res.emit("data", JSON.stringify({events_received: 1, fbtrace_id: "fake"}));
    res.emit("end");
  };
  return req;
};
// Any other way out fails the test.
global.fetch = async () => {
  throw new Error("network blocked in this test");
};

Object.assign(process.env, {GCLOUD_PROJECT: "teebox-market", META_CAPI_TOKEN: "fake", TIKTOK_EVENTS_API_TOKEN: ""});
delete process.env.FUNCTIONS_EMULATOR;

const admin = require("firebase-admin");
const docs = {
  "config/meta": {internalUids: ["uidStaff"], internalEmails: ["staff@example.com"]},
  "listings/real": {sellerId: "s1", status: "sold"},
  "listings/qa": {sellerId: "s1", isTestListing: true},
};
const ref = (path) => ({
  path,
  get: async () => ({exists: !!docs[path], data: () => docs[path], get: (k) => (docs[path] || {})[k]}),
  set: async (d) => {
    docs[path] = {...(docs[path] || {}), ...d};
  },
  create: async (d) => {
    if (docs[path]) throw Object.assign(new Error("6 ALREADY_EXISTS"), {code: 6});
    docs[path] = d;
  },
});
const db = {doc: ref, collection: (c) => ({doc: (id) => ref(`${c}/${id}`)})};
const firestore = Object.assign(() => db, {FieldValue: {serverTimestamp: () => "ts", arrayUnion: (x) => [x]}});
Object.defineProperty(admin, "firestore", {value: firestore, configurable: true});
Object.defineProperty(admin, "auth", {configurable: true, value: () => ({
  getUser: async (uid) => ({uid, email: uid === "uidStaff" ? "staff@example.com" : "", customClaims: {metaInternal: uid === "uidStaff"}}),
})});

const capi = require("../../metaCapi");
const order = {status: "paid", livemode: true, listingId: "real", currency: "usd", quantity: 1, itemCents: 2400,
  amountCents: 3400, checkoutIp: "203.0.113.9", checkoutUa: "UA", checkoutPlatform: "web"};
const buy = async (id, o) => {
  sent.length = 0;
  await capi.capiPurchaseOnOrderCreated.run({params: {orderId: id}, data: {data: () => ({...order, ...o})}});
  return sent.filter((s) => s.host === "graph.facebook.com");
};

test("Purchase goes out for our own emails and accounts: guest, signed in, QA domain", async () => {
  for (const [id, o] of [
    ["pi_guest", {buyerId: "guest_1", guestCheckout: true, receiptEmail: "staff@example.com"}],
    ["pi_signed", {buyerId: "uidStaff", receiptEmail: "staff@example.com"}],
    ["pi_domain", {buyerId: "u9", receiptEmail: "someone@teeboxmarket.com"}],
    ["pi_ios", {buyerId: "uidStaff", checkoutPlatform: "ios"}],
  ]) {
    const out = await buy(id, o);
    assert.equal(out.length, 1, id);
    assert.equal(out[0].path, "/v21.0/4535316483381655/events");
    const ev = out[0].body.data[0];
    assert.equal(ev.event_name, "Purchase");
    assert.equal(ev.event_id, "purchase_" + id);
    assert.equal(ev.custom_data.value, 24);
    assert.equal(ev.custom_data.currency, "USD");
    assert.equal("test_event_code" in out[0].body, false);
  }
});

test("guest Purchase still carries no email (founder ruling)", async () => {
  const [x] = await buy("pi_g2", {buyerId: "guest_2", guestCheckout: true, receiptEmail: "staff@example.com"});
  assert.equal(x.body.data[0].user_data.em, undefined);
  assert.ok(x.body.data[0].user_data.external_id);
});

test("still stopped: opt-out, Stripe test mode, unpaid, QA listing", async () => {
  assert.equal((await buy("pi_o", {buyerId: "u1", capiOptOut: true})).length, 0);
  assert.equal((await buy("pi_t", {buyerId: "u1", livemode: false})).length, 0);
  assert.equal((await buy("pi_p", {buyerId: "u1", status: "pending"})).length, 0);
  assert.equal((await buy("pi_q", {buyerId: "u1", listingId: "qa"})).length, 0);
});

test("a redelivered order is not sent twice", async () => {
  assert.equal((await buy("pi_twice", {buyerId: "u1"})).length, 1);
  assert.equal((await buy("pi_twice", {buyerId: "u1"})).length, 0);
});

test("test code sits beside data, never inside the event: Purchase", async () => {
  const [x] = await buy("pi_code", {buyerId: "guest_3", capiTestCode: "TEST123"});
  assert.equal(x.body.test_event_code, "TEST123");
  assert.equal("test_event_code" in x.body.data[0], false);
});

test("relay and server InitiateCheckout: staff account sends, test code beside data", async () => {
  const relay = async (data) => {
    sent.length = 0;
    const r = await capi.capiRelay.run({auth: {uid: "uidStaff", token: {email: "staff@example.com"}},
      rawRequest: {ip: "203.0.113.9", headers: {"user-agent": "UA"}},
      data: {eventName: "AddToCart", eventId: "atc_1", sourceUrl: "https://teeboxmarket.com/", params: {content_ids: ["real"], value: 24}, ...data}});
    return {r, out: sent.filter((s) => s.host === "graph.facebook.com")};
  };
  const a = await relay({});
  assert.deepEqual([a.r.ok, a.out.length, "test_event_code" in a.out[0].body], [true, 1, false]);
  const b = await relay({testEventCode: "TEST123"});
  assert.equal(b.out[0].body.test_event_code, "TEST123");
  assert.equal("test_event_code" in b.out[0].body.data[0], false);

  // Team accounts stay out of the daily digest's listing-start count.
  const c = await relay({eventName: "ListingStarted", eventId: "ls_1"});
  assert.equal(c.out.length, 1);
  assert.equal(Object.keys(docs).some((k) => k.startsWith("metrics_events/")), false);

  sent.length = 0;
  const st = await capi._internal.sendServerInitiateCheckout({authUser: {uid: "uidStaff", email: "staff@example.com"},
    capi: {capiPlatform: "ios", capiTestCode: "TEST123"}, paymentIntent: {id: "pi_ic", livemode: true}, listingId: "real", itemCents: 2400});
  assert.equal(st, "sent");
  assert.equal(sent[0].body.test_event_code, "TEST123");
  assert.equal("test_event_code" in sent[0].body.data[0], false);
});

test("our own copy for /admin/stats: saved once, tagged, no personal data (2026-12-17)", async () => {
  const saved = () => Object.entries(docs).filter(([k]) => k.startsWith("statsEvents/")).map(([, v]) => v);
  for (const k of Object.keys(docs)) if (k.startsWith("statsEvents/")) delete docs[k];
  const relay = (auth, data) => capi.capiRelay.run({auth, rawRequest: {ip: "203.0.113.9", headers: {"user-agent": "UA"}},
    data: {eventName: "AddToCart", eventId: "atc_s1", sourceUrl: "https://teeboxmarket.com/", params: {content_ids: ["real"], value: 24.5}, ...data}});
  const buyer = {uid: "uidBuyer", token: {email: "buyer@example.net"}};
  await relay(buyer, {});
  await relay(buyer, {}); // a retry is the same event
  assert.deepEqual(saved(), [{type: "add_to_cart", listingId: "real", valueCents: 2450, platform: "web", guest: false, internal: false, at: "ts"}]);
  await relay({uid: "uidStaff", token: {email: "staff@example.com"}}, {eventId: "atc_s2"});
  await relay(null, {eventName: "AddPaymentInfo", eventId: "api_s3"});
  assert.deepEqual(saved().slice(1).map((e) => [e.type, e.guest, e.internal]), [["add_to_cart", false, true], ["payment_details", true, false]]);
  const before = saved().length;
  await relay(buyer, {eventName: "ViewContent", eventId: "vc_1"}); // not one of the three
  await relay(buyer, {eventId: "atc_s4", sourceUrl: "http://localhost:8080/"}); // not the live site
  await relay(buyer, {eventId: "atc_s5", params: {content_ids: ["qa"]}}); // test listing
  assert.equal(saved().length, before);
  const ios = (over) => capi._internal.sendServerInitiateCheckout({authUser: {uid: "uidBuyer"}, capi: {capiPlatform: "ios"},
    paymentIntent: {id: "pi_app", livemode: true}, listingId: "real", itemCents: 2400, ...over});
  await ios({}); await ios({});
  await ios({capi: {capiPlatform: "web", capiIcEventId: "ic_web"}, paymentIntent: {id: "pi_web", livemode: true}}); // the web's comes from capiRelay
  assert.deepEqual(saved().slice(before).map((e) => [e.type, e.platform, e.valueCents]), [["checkout_started", "ios", 2400]]);
  assert.ok(!/uidBuyer|uidStaff|@|203\.0/.test(JSON.stringify(saved())));
});

test("guest Purchase hashed email respects config/meta.sendGuestHashedEmail flag", () => {
  const order = {buyerId: "guest_flag", guestCheckout: true, receiptEmail: "buyer@example.com"};
  const udOff = capi._internal.buildUserData(order, {}, {sendGuestHashedEmail: false});
  assert.equal(udOff.em, undefined);
  const udOn = capi._internal.buildUserData(order, {}, {sendGuestHashedEmail: true});
  assert.equal(udOn.em, capi._internal.hashEmail("buyer@example.com"));
});

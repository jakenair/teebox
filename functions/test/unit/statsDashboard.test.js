// The Admin section's function (2026-12-17): who gets in, and the arithmetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../../statsDashboard")._internal;
const SE = require("../../lib/statsEvents");
const run = require("../../statsDashboard").statsDashboard.run;

test("only a verified account with the server-set claim gets in; everyone else gets not-found", async () => {
  assert.equal(S.allowed({token: {teamStats: true, email_verified: true}}), true);
  for (const auth of [undefined, null, {}, {token: {}}, {token: {email_verified: true}}, {token: {teamStats: true}},
    {token: {teamStats: true, email_verified: false}}, {token: {teamStats: "true", email_verified: true}},
    {token: {admin: true, email_verified: true}},
    // Having the right address proves nothing without the claim.
    {token: {email: "jakenair@teeboxmarket.com", email_verified: true}}]) {
    assert.equal(S.allowed(auth), false);
    await assert.rejects(run({auth, data: {range: "today"}}), (e) => e.code === "not-found" && e.message === "Not found");
  }
});

const at = (t) => ({toMillis: () => t});
const team = {uids: new Set(["jake"]), emails: new Set(["jake@example.com"]), known: new Set(["jake", "u1", "u2"])};
const order = {status: "paid", livemode: true, buyerId: "u1", sellerId: "s", listingId: "L1", itemCents: 2400, amountCents: 3400, platformFeeCents: 204, createdAt: at(50)};

test("totals: refunds out of money, test rows out, ours counted and labelled", () => {
  const t = S.summarize({team, views: 900,
    orders: [order, {...order, buyerId: "guest_x", receiptEmail: "Jake+1@example.com"}, {...order, status: "refunded"}, {...order, livemode: false}, {...order, listingId: "qa_1"}],
    listings: [{id: "a", sellerId: "jake"}, {id: "b", sellerId: "s"}, {id: "qa_2", sellerId: "s", isTestListing: true}],
    users: [{id: "u1"}, {id: "jake"}, {id: "deleted"}, {id: "u2", isTestAccount: true}],
    events: [{type: "add_to_cart", internal: true}, {type: "add_to_cart", internal: null}, {type: "add_to_cart", internal: false, outsideUS: true}, ...Array(8).fill({type: "checkout_started", internal: false}), {type: "payment_details", internal: false}]});
  assert.deepEqual(t.purchases, {count: 2, internal: 1, gmvCents: 4800, refunded: 1});
  assert.equal(t.revenueCents, 408);
  assert.deepEqual(t.addToCarts, {count: 2, internal: 1, outsideUS: 1, unknown: 1});
  assert.equal(t.conversion, 0.25);
  assert.deepEqual(t.highQuotes, {count: 0, listings: 0});
  const app = S.summarize({team, views: 0, orders: [], listings: [], users: [], events: [{type: "add_to_cart", platform: "web", internal: false}, {type: "checkout_started", platform: "web", internal: false}, {type: "checkout_started", platform: "ios", internal: false}]});
  assert.deepEqual([app.addToCarts.count, app.checkouts.count], [2, 2], "an app checkout is also a Buy Now tap");
  assert.deepEqual(S.summarize({team, views: 0, orders: [], listings: [], users: [], events: [], flags: [{listingId: "a"}, {listingId: "a"}, {listingId: "b"}]}).highQuotes, {count: 3, listings: 2});
  assert.deepEqual([t.newListings, t.signups], [{count: 2, internal: 1}, {count: 2, internal: 1}]);
  assert.equal(S.summarize({team, views: 0, orders: [order], listings: [], users: [], events: []}).conversion, null); // no checkouts: no rate
});

test("feed: newest first, 20 at most, and nothing that identifies a person", () => {
  const info = new Map([["L1", {title: "Putter", askCents: 2400}]]);
  const f = S.mergeFeed({team, info, orders: [{...order, buyerEmail: "buyer@example.net", shipping: {name: "Pat"}}],
    listings: Array.from({length: 25}, (_, i) => ({id: "l" + i, title: "Club " + i, ask: 10, sellerId: "s", sellerName: "Sam", createdAt: at(i)})),
    events: [{type: "add_to_cart", listingId: "L1", internal: null, at: at(60)}, {type: "checkout_started", listingId: "L1", at: at(70)}]});
  assert.equal(f.length, 20);
  assert.deepEqual(f.slice(0, 3).map((x) => [x.type, x.title, x.cents]), [["add_to_cart", "Putter", 2400], ["purchased", "Putter", 2400], ["listed", "Club 24", 1000]]);
  assert.ok(f.every((x) => Object.keys(x).every((k) => ["type", "title", "cents", "at", "internal", "refunded", "platform", "outsideUS"].includes(k))));
  assert.ok(!/example\.net|Pat|Sam|"u1"/.test(JSON.stringify(f)));
});

test("event records: bad input ignored, and a failed write never throws", async () => {
  assert.equal(SE.build({name: "Purchase", eventId: "x", listingId: "L1"}), null);
  assert.equal(SE.build({name: "AddToCart", eventId: "x", listingId: "../users/1"}), null);
  assert.equal(SE.build({name: "AddToCart", eventId: "x", listingId: "L1", valueCents: -5}).doc.valueCents, null);
  const db = {collection: () => ({doc: () => ({create: async () => { throw new Error("down"); }})})};
  assert.equal(await SE.record(db, 1, {name: "AddToCart", eventId: "x", listingId: "L1"}), "error");
});

test("outside the US: by time zone, unknown stays counted, and only yes/no is kept", () => {
  for (const z of ["America/Chicago", "America/New_York", "America/Indiana/Knox", "Pacific/Honolulu", "US/Central"]) assert.equal(SE.outsideUS(z), false, z);
  for (const z of ["Asia/Karachi", "Europe/London", "America/Toronto", "America/Mexico_City"]) assert.equal(SE.outsideUS(z), true, z);
  for (const z of ["", null, "UTC", "Etc/GMT+5", "<script>"]) assert.equal(SE.outsideUS(z), null);
  const d = SE.build({name: "AddToCart", eventId: "x", listingId: "L1", tz: "Asia/Karachi"}).doc;
  assert.equal(d.outsideUS, true); assert.ok(!/Karachi/.test(JSON.stringify(d)));
  assert.ok(!("outsideUS" in SE.build({name: "AddToCart", eventId: "x", listingId: "L1"}).doc));
});

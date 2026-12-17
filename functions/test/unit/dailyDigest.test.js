const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../../lib/dailyDigestCore");

test("Central days, DST included", () => {
  assert.equal(new Date(C.ctMidnight("2026-11-23")).toISOString(), "2026-11-23T06:00:00.000Z");
  assert.equal(new Date(C.ctMidnight("2026-07-01")).toISOString(), "2026-07-01T05:00:00.000Z");
  assert.equal((C.ctMidnight("2026-11-02") - C.ctMidnight("2026-11-01")) / 36e5, 25);
  assert.equal((C.ctMidnight("2027-03-15") - C.ctMidnight("2027-03-14")) / 36e5, 23);
  assert.equal(C.ctDate(Date.parse("2026-11-24T05:59:00Z")), "2026-11-23");
  assert.equal(C.addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(C.isMonday("2026-11-23"), true);
});
test("money: live and real only; GMV is items, paid includes shipping", () => {
  const m = C.moneyFrom([{amountCents: 5000, itemCents: 4000, shippingCents: 1000, platformFeeCents: 340, sellerPayoutCents: 3660, livemode: true},
    {amountCents: 9900, livemode: false}, {amountCents: 9900, buyerId: "qa_x"}, {amount: 3500}]);
  assert.deepEqual([m.orders, m.gmvCents, m.paidCents, m.feeCents], [2, 7500, 8500, 340]);
});
const M = (o) => ({date: "2026-11-22", money: C.moneyFrom([]), supply: {newListings: 1, byCategory: {clubs: 1}, askCents: 100, sellersListing: 1, highValue: 0, activeListings: 9},
  demand: {newUsers: 2, listingViews: 3, listingsViewed: 1, conversations: null, offers: 0, savedSearches: 0},
  health: {ordersUnshippedOver3Days: 0, holdsPending: 1, flagged: 0, reports: 0, highValueToSee: 0, emailsSent: 1, emailsBounced: 0, emailsComplained: 0},
  top: [{id: "a", title: "<b>Putter</b>", askCents: 100, status: "active", views: 1}], errors: [], ...o});
test("email: four sections, escaped titles, test prefix, missing numbers say so", () => {
  const r = C.render(M(), {test: true});
  assert.match(r.subject, /^\[TEST\] TeeBox daily: Sunday, November 22$/);
  for (const s of ["Money", "Supply", "Demand", "Health", "Top listings"]) assert.ok(r.html.includes(s) && r.text.includes(s));
  assert.ok(!r.html.includes("<b>Putter") && r.html.includes("&lt;b&gt;Putter"));
  assert.ok(r.text.includes("Conversations started: not available"));
  assert.ok(!/Last week/.test(r.html));
  assert.ok(!/@/.test(r.text));
});
test("Monday section", () => {
  const w = C.weekly([M(), M()]);
  assert.deepEqual([w.days, w.newUsers, w.listingViews], [2, 4, 6]);
  assert.match(C.render(M(), {week: w}).html, /Last week \(2 of 7 days on record\)/);
});

test("team accounts: ours are not customers (2026-11-30)", () => {
  const team = C.teamFrom([{uid: "jake", email: "x@gmail.com", customClaims: {admin: true}}, {uid: "staff", email: "a@teeboxmarket.com"},
    {uid: "buyer", email: "b@gmail.com"}, {uid: "flagged", email: "c@gmail.com", customClaims: {metaInternal: true}}], {internalUids: ["cfg1"], internalEmails: ["Dev.Phone@gmail.com"]});
  assert.deepEqual([...team.uids].sort(), ["cfg1", "flagged", "jake", "staff"]);
  assert.equal(team.known.has("buyer"), true);
  const m = C.moneyFrom([{amountCents: 5000, itemCents: 4000, buyerId: "buyer", sellerId: "jake"}, {amountCents: 3500, buyerId: "jake"},
    {amountCents: 2000, buyerId: "guest_abc", receiptEmail: "someone@teeboxmarket.com"}, {amountCents: 2000, buyerId: "guest_abd", receiptEmail: "devphone@gmail.com"}], team);
  assert.deepEqual([m.orders, m.gmvCents], [4, 11500]); // 2026-12-17: a purchase counts even when one of us is the buyer
  // Left out: we sold it to ourselves (signed in, or as a guest with a team address), or it was our own test listing.
  const own = [{buyerId: "jake", sellerId: "staff"}, {buyerId: "guest_x", receiptEmail: "x@gmail.com", sellerId: "jake"}, {buyerId: "buyer", sellerId: "jake", testListing: true}]
      .map((o) => ({amountCents: 100, ...o}));
  assert.equal(C.moneyFrom(own, team).orders, 0);
  // The Dec 16 order: a guest with a team address, buying a real seller's club.
  const dec16 = C.moneyFrom([{amountCents: 3400, itemCents: 2400, shippingCents: 1000, buyerId: "guest_x", receiptEmail: "x@gmail.com", sellerId: "lou", livemode: true}], team);
  assert.deepEqual([dec16.orders, dec16.gmvCents, dec16.paidCents], [1, 2400, 3400]);
  assert.equal(C.moneyFrom([{amountCents: 3500, buyerId: "jake"}]).orders, 1); // no team list given: unchanged
  assert.equal(C.teamFrom(null, {}).known, null);
});
test("supply rows: payouts sub-line, listings started, standing line (2026-11-30)", () => {
  const supply = {newListings: 5, newNoPayouts: 5, liveNoPayouts: 0, hiddenAwaitingPayouts: 8, listingStarts: 4, startersWhoListed: 2,
    byCategory: {clubs: 4}, askCents: 100, sellersListing: 2, highValue: 0, activeListings: 92};
  const t = C.render(M({supply})).text;
  for (const s of ["New listings: 5", "From sellers without payouts set up: 5 of 5", "Listings started: 4 people", "2 of them listed",
    "Live listings whose seller hasn't set up payouts: 0", "Hidden until the seller sets up payouts: 8"]) assert.ok(t.includes(s), s + "\n" + t);
  const old = C.render(M()).text; // a snapshot from before these fields existed
  assert.ok(old.includes("From sellers without payouts set up: not available") && !old.includes("Hidden until"));
});

test("payout outreach row shows only when the list exists (2026-11-30)", () => {
  const supply = {newListings: 0, byCategory: {}, askCents: 0, sellersListing: 0, highValue: 0, activeListings: 99,
    payoutOutreach: {label: "Nov 30", contacted: 15, finished: 2}};
  assert.ok(C.render(M({supply})).text.includes("Sellers emailed about payouts (Nov 30) who finished setup: 2 of 15"));
  assert.ok(!C.render(M()).text.includes("Sellers emailed about payouts"));
});

// functions/test/unit/retargeting.test.js
// Retargeting flows (lib/retargetingCore.js): audience rules, the 3-day global
// marketing cap, test-account exclusion, sold-listing skip, stop-if-listed,
// idempotency, kill switch, and the shared consent gate (lib/email.js
// evaluatePreflight). No emulator. Run: npm test

const {test} = require("node:test");
const assert = require("node:assert/strict");
const core = require("../../lib/retargetingCore");
const {evaluatePreflight, MARKETING_CATEGORIES, CATEGORIES} = require("../../lib/email");
const {__retargetingTest: R} = require("../../retargetingEmails");

const DAY = core.DAY_MS;
const HOUR = core.HOUR_MS;
const NOW = Date.parse("2026-11-10T16:30:00Z");
const S = core.STEPS;

const CONSENT = {marketingConsent: {granted: true}};

function user(uid, over = {}) {
  return {uid, email: `${uid}@example.com`, displayName: "Sam Golfer",
    signupMs: NOW - 2.5 * DAY, authDisabled: false, doc: {...CONSENT}, ...over};
}
function listing(id, over = {}) {
  return {id, title: `Club ${id}`, status: "active", ask: 100, specCategory: "driver",
    sellerId: "seller1", condition: "Very Good",
    photos: [`https://img.example/${id}.jpg`], createdAt: NOW - 20 * DAY, ...over};
}
function plan(over = {}) {
  return core.planRetargeting({
    nowMs: NOW,
    users: [],
    preflight: evaluatePreflight,
    suppressedUids: new Set(),
    sentMarkers: new Set(),
    lastMarketingMs: new Map(),
    listingCreatedBySeller: new Map(),
    starts: new Map(),
    interactions: new Map(),
    listingsById: new Map(),
    boughtBy: new Map(),
    activePool: [],
    testSellerUids: new Set(),
    newListingsCount: 11,
    ...over,
  });
}
const steps = (r) => r.sends.map((s) => `${s.uid}:${s.step}`);

// ── Kill switch ──
test("kill switch: only the exact string \"true\" enables sending", () => {
  assert.equal(core.ENABLE_ENV, "RETARGETING_EMAILS_ENABLED");
  assert.equal(core.isEnabled({RETARGETING_EMAILS_ENABLED: "true"}), true);
  for (const v of [undefined, "", "TRUE", "1", "yes", "true "]) {
    assert.equal(core.isEnabled({RETARGETING_EMAILS_ENABLED: v}), false, String(v));
  }
});

// ── Category wiring ──
test("retargeting is a marketing category (consent-gated, unsubscribable)", () => {
  assert.equal(CATEGORIES.RETARGETING, "retargeting");
  assert.equal(MARKETING_CATEGORIES.has("retargeting"), true);
  assert.equal(core.CATEGORY, "retargeting");
  const gdpr = require("../../gdprConsent").MARKETING_PREF_KEYS;
  assert.ok(gdpr.includes("retargeting"));
});

// ── Consent gate (evaluatePreflight, shared with sendEmail) ──
test("evaluatePreflight: consent, suppression, pause, per-category opt-out", () => {
  const c = "retargeting";
  assert.deepEqual(evaluatePreflight({category: c, user: CONSENT}), {allowed: true});
  assert.equal(evaluatePreflight({category: c, user: {}}).reason, "no-marketing-consent");
  assert.equal(evaluatePreflight({category: c, user: {marketingConsent: {granted: false}}}).reason,
      "no-marketing-consent");
  // a literal dotted top-level key is NOT consent (old set() bug shape)
  assert.equal(evaluatePreflight({category: c, user: {"marketingConsent.granted": true}}).reason,
      "no-marketing-consent");
  assert.equal(evaluatePreflight({category: c, user: CONSENT, suppressed: true}).reason, "suppressed");
  assert.equal(evaluatePreflight({category: c, user: {...CONSENT, emailSuppressed: true}}).reason,
      "user-suppressed");
  assert.equal(evaluatePreflight({category: c, user: {...CONSENT, marketingPausedUntil: NOW + DAY},
    nowMs: NOW}).reason, "marketing-paused");
  assert.equal(evaluatePreflight({category: c, user: {...CONSENT, marketingPausedUntil: NOW - DAY},
    nowMs: NOW}).allowed, true);
  assert.equal(evaluatePreflight({category: c, user: {...CONSENT, emailPrefs: {retargeting: false}}}).reason,
      "opted-out");
  // opting out of a different category doesn't block this one
  assert.equal(evaluatePreflight({category: c, user: {...CONSENT, emailPrefs: {priceDrops: false}}}).allowed,
      true);
  assert.equal(evaluatePreflight({category: "transactional", user: {}, suppressed: true}).allowed, true);
});

test("planner drops non-consenting / opted-out users before any flow", () => {
  const r = plan({users: [
    user("a", {doc: {}}),
    user("b", {doc: {...CONSENT, emailPrefs: {retargeting: false}}}),
    user("c"),
  ], suppressedUids: new Set(["c"])});
  assert.deepEqual(r.sends, []);
  assert.equal(r.stats.consent["no-marketing-consent"], 1);
  assert.equal(r.stats.consent["opted-out"], 1);
  assert.equal(r.stats.consent.suppressed, 1);
});

// ── Test / internal exclusion ──
test("exclusion: QA domains, test flags, internal addresses, capi-gate-*", () => {
  const ex = (email, doc = {}) => core.exclusionReason({email, doc});
  assert.equal(ex("x@teeboxqa.dev"), "test-email-domain");
  assert.equal(ex("x@TEEBOXTEST.INVALID"), "test-email-domain");
  assert.equal(ex("x@teeboxmarket.invalid"), "test-email-domain");
  assert.equal(ex("jakenair@teeboxmarket.com"), "internal");
  assert.equal(ex("AppReview@teeboxmarket.com"), "internal");
  assert.equal(ex("devicetest@teeboxmarket.com"), "internal");
  assert.equal(ex("capi-gate-2026-11-01@teeboxmarket.com"), "internal");
  assert.equal(ex("golfer@gmail.com", {isTestAccount: true}), "test-flag");
  assert.equal(ex("golfer@gmail.com", {isSmokeTestUser: true}), "test-flag");
  assert.equal(ex("golfer@gmail.com", {deleted: true}), "inactive-account");
  assert.equal(ex(""), "no-email");
  assert.equal(ex("golfer@gmail.com"), null);
  // a real-domain address that merely contains a test word is fine
  assert.equal(ex("teebox.fixture@example.com"), null);
  assert.equal(ex("support@teeboxmarket.com"), null);
});

test("planner never emails excluded accounts even when otherwise eligible", () => {
  const r = plan({users: [
    user("t1", {email: "seller@teeboxqa.dev"}),
    user("t2", {doc: {...CONSENT, isTestAccount: true}}),
    user("t3", {email: "capi-gate-7@teeboxmarket.com"}),
    user("ok"),
  ]});
  assert.deepEqual(steps(r), ["ok:listGearDay2"]);
  assert.equal(r.stats.excluded["test-email-domain"], 1);
  assert.equal(r.stats.excluded["test-flag"], 1);
  assert.equal(r.stats.excluded.internal, 1);
});

// ── Flow A ──
test("A: day-2 and day-7 windows; nothing outside them", () => {
  const at = (d) => core.decideA({signupMs: NOW - d * DAY, listedEver: false, nowMs: NOW});
  assert.equal(at(1.9).skip, "outside-window");
  assert.equal(at(2).step, S.A2);
  assert.equal(at(4.9).step, S.A2);
  assert.equal(at(5.5).skip, "outside-window");
  assert.equal(at(7).step, S.A7);
  assert.equal(at(9.9).step, S.A7);
  assert.equal(at(10).skip, "outside-window");
});

test("A: stops once the user has listed anything", () => {
  assert.equal(core.decideA({signupMs: NOW - 2.5 * DAY, listedEver: true, nowMs: NOW}).skip, "has-listed");
  const r = plan({
    users: [user("lister", {signupMs: NOW - 7.5 * DAY}), user("nope", {signupMs: NOW - 7.5 * DAY})],
    listingCreatedBySeller: new Map([["lister", [NOW - 3 * DAY]]]),
  });
  assert.deepEqual(steps(r), ["nope:listGearDay7"]);
});

test("A7 count: printed only at >= 5, test listings/sellers excluded", () => {
  const ls = [
    {createdAt: NOW - DAY, sellerId: "s", status: "active"},
    {createdAt: NOW - 2 * DAY, sellerId: "s", status: "sold"},
    {createdAt: NOW - 3 * DAY, sellerId: "s", status: "removed"},
    {createdAt: NOW - 3 * DAY, sellerId: "qa", status: "active"},
    {createdAt: NOW - 3 * DAY, sellerId: "s", status: "active", isTest: true},
    {createdAt: NOW - 8 * DAY, sellerId: "s", status: "active"},
  ];
  assert.equal(core.countNewListings({listings: ls, nowMs: NOW, testSellerUids: new Set(["qa"])}), 2);
  const u = {uid: "u", displayName: null};
  assert.equal(core.buildCtx({step: S.A7, decision: {}, user: u, newListingsCount: 4}).newListingsCount, null);
  assert.equal(core.buildCtx({step: S.A7, decision: {}, user: u, newListingsCount: 11}).newListingsCount, 11);
});

test("first name: real names only, else null (template says \"Hey there\")", () => {
  assert.equal(core.firstName("sam golfer"), "Sam");
  assert.equal(core.firstName("José Ramírez"), "José");
  assert.equal(core.firstName("sam.sample@example.com"), null);
  assert.equal(core.firstName("  "), null);
  assert.equal(core.firstName("xX_420_Xx"), null);
});

// ── Flow B ──
test("B: 24-72h after a start, skipped if anything was published since", () => {
  const start = (h, title) => ({startedMs: NOW - h * HOUR, title});
  assert.equal(core.decideB({start: start(23), listingCreatedMs: [], nowMs: NOW}).skip, "outside-window");
  assert.equal(core.decideB({start: start(25, "Ping G430 Driver"), listingCreatedMs: [], nowMs: NOW}).title,
      "Ping G430 Driver");
  assert.equal(core.decideB({start: start(73), listingCreatedMs: [], nowMs: NOW}).skip, "outside-window");
  assert.equal(core.decideB({start: start(30), listingCreatedMs: [NOW - 29 * HOUR], nowMs: NOW}).skip,
      "published");
  // an OLD listing doesn't count as finishing this one
  assert.equal(core.decideB({start: start(30), listingCreatedMs: [NOW - 40 * DAY], nowMs: NOW}).step, S.B);
  assert.equal(core.decideB({start: null, listingCreatedMs: [], nowMs: NOW}).skip, "no-start");
  assert.equal(core.decideB({start: start(30, "  "), listingCreatedMs: [], nowMs: NOW}).title, null);
});

test("B beats A for the same user (one email per run)", () => {
  const r = plan({users: [user("u")], starts: new Map([["u", {startedMs: NOW - 26 * HOUR, title: "Odyssey putter"}]])});
  assert.deepEqual(steps(r), ["u:finishListing"]);
  assert.equal(r.sends[0].ctx.title, "Odyssey putter");
  assert.equal(r.stats.candidates[S.A2], 1);
});

test("recordListingStart input clamp", () => {
  assert.deepEqual(R.cleanStartInput({title: "  Titleist\nT200  ", category: "IRON-SET"}),
      {title: "Titleist T200", category: "iron-set"});
  assert.deepEqual(R.cleanStartInput({category: "clubs"}), {title: null, category: "clubs"});
  assert.deepEqual(R.cleanStartInput({title: 42, category: "../x"}), {title: null, category: null});
  assert.equal(R.cleanStartInput({title: "x".repeat(500)}).title.length, 80);
  assert.deepEqual(R.cleanStartInput(null), {title: null, category: null});
});

// ── Flow C ──
function cInputs(heroOver = {}, extra = {}) {
  const hero = listing("hero", {ask: 200, sellerId: "s1", ...heroOver});
  const pool = [
    hero,
    listing("sim1", {ask: 180, sellerId: "s2"}),
    listing("sim2", {ask: 260, sellerId: "s3"}),
    listing("sim3", {ask: 900, sellerId: "s4"}), // out of band
    listing("sim4", {ask: 210, sellerId: "s1"}), // same seller as hero
    listing("own", {ask: 200, sellerId: "viewer"}), // viewer's own
    listing("putter", {ask: 200, specCategory: "putter", sellerId: "s5"}),
  ];
  return {
    users: [user("viewer", {signupMs: NOW - 40 * DAY})],
    interactions: new Map([["viewer", [{listingId: "hero", atMs: NOW - 30 * HOUR, kind: "view"}]]]),
    listingsById: new Map(pool.map((l) => [l.id, l])),
    activePool: pool.filter((l) => l.status === "active"),
    ...extra,
  };
}

test("C: active listing → hero + similar (same category, band, other sellers first)", () => {
  const r = plan(cInputs());
  assert.deepEqual(steps(r), ["viewer:stillLooking"]);
  const ctx = r.sends[0].ctx;
  assert.equal(ctx.variant, "active");
  assert.equal(ctx.listing.id, "hero");
  assert.equal(ctx.listing.price, "$200");
  assert.equal(ctx.listing.url, "https://teeboxmarket.com/listing/hero");
  const ids = ctx.similar.map((l) => l.id);
  assert.deepEqual(ids, ["sim1", "sim2", "sim3"]);
  assert.ok(!ids.includes("own") && !ids.includes("putter") && !ids.includes("hero"));
});

test("C: same-seller items only fill in when other sellers can't reach 2", () => {
  const hero = listing("h", {sellerId: "s1"});
  const pool = [hero, listing("a", {sellerId: "s2"}), listing("b", {sellerId: "s1"})];
  const ids = core.pickSimilar({hero, pool, viewerUid: "v"}).map((l) => l.id);
  assert.deepEqual(ids, ["a", "b"]);
});

test("C: sold listing → C-sold with >= 2 similar, else no email", () => {
  const r = plan(cInputs({status: "sold"}));
  assert.equal(r.sends[0].ctx.variant, "sold");
  assert.equal(r.stats.cSold, 1);
  const thin = cInputs({status: "sold", specCategory: "shoes"});
  thin.activePool.push(listing("shoe1", {specCategory: "shoes", sellerId: "s9"}));
  const r2 = plan(thin);
  assert.deepEqual(r2.sends, []);
  assert.equal(core.decideC({uid: "viewer", interactions: thin.interactions.get("viewer"),
    listingsById: thin.listingsById, pool: thin.activePool, nowMs: NOW}).skip, "sold-too-few-similar");
});

test("C: skipped when the listing isn't active, is theirs, or they bought it", () => {
  for (const status of ["expired", "removed", undefined]) {
    assert.deepEqual(plan(cInputs({status})).sends.filter((s) => s.step === S.C), [], String(status));
  }
  assert.deepEqual(plan(cInputs({sellerId: "viewer"})).sends, []);
  assert.deepEqual(plan(cInputs({}, {boughtBy: new Map([["viewer", new Set(["hero"])]])})).sends, []);
});

test("C: only interactions 24-72h old; the most recent eligible one wins", () => {
  const base = cInputs();
  base.interactions = new Map([["viewer", [{listingId: "hero", atMs: NOW - 5 * HOUR, kind: "view"}]]]);
  assert.deepEqual(plan(base).sends, []);
  base.interactions = new Map([["viewer", [
    {listingId: "hero", atMs: NOW - 60 * HOUR, kind: "view"},
    {listingId: "sim2", atMs: NOW - 26 * HOUR, kind: "like"},
  ]]]);
  assert.equal(plan(base).sends[0].ctx.listing.id, "sim2");
});

// ── Global 3-day cap ──
test("cap: any marketing send in the last 3 days blocks every flow", () => {
  assert.equal(core.capBlocked(NOW - 2.9 * DAY, NOW), true);
  assert.equal(core.capBlocked(NOW - 3 * DAY, NOW), false);
  assert.equal(core.capBlocked(0, NOW), false);
  const r = plan({
    users: [user("recent"), user("old"), user("fresh")],
    lastMarketingMs: new Map([["recent", NOW - DAY], ["old", NOW - 4 * DAY]]),
  });
  assert.deepEqual(steps(r), ["old:listGearDay2", "fresh:listGearDay2"]);
  assert.equal(r.stats.capBlocked, 1);
});

test("cap: a user eligible for several steps gets only one email per run", () => {
  const inp = cInputs();
  inp.users = [user("viewer", {signupMs: NOW - 2.5 * DAY})];
  inp.starts = new Map([["viewer", {startedMs: NOW - 30 * HOUR}]]);
  const r = plan(inp);
  assert.deepEqual(steps(r), ["viewer:finishListing"]);
  assert.equal(r.stats.candidates[S.C], 1);
  assert.equal(r.stats.candidates[S.A2], 1);
});

// ── Idempotency ──
test("idempotency: a sent marker blocks that step forever; other steps still allowed", () => {
  const r = plan({users: [user("u")], sentMarkers: new Set([core.markerId("u", S.A2)])});
  assert.deepEqual(r.sends, []);
  assert.equal(r.stats.alreadySent, 1);
  // B already sent, A2 still due → A2 goes
  const r2 = plan({users: [user("u")],
    starts: new Map([["u", {startedMs: NOW - 30 * HOUR}]]),
    sentMarkers: new Set([core.markerId("u", S.B)])});
  assert.deepEqual(steps(r2), ["u:listGearDay2"]);
  assert.equal(core.markerId("abc", S.C), "abc_stillLooking");
});

test("re-running the same plan with its own markers sends nothing", () => {
  const inp = {users: [user("a"), user("b", {signupMs: NOW - 8 * DAY})]};
  const first = plan(inp);
  assert.equal(first.sends.length, 2);
  const markers = new Set(first.sends.map((s) => core.markerId(s.uid, s.step)));
  assert.deepEqual(plan({...inp, sentMarkers: markers}).sends, []);
});

// ── A day-2 fee wording switch (Chicago send date) ──
test("A day-2: \"on most sales\" from 2026-12-09 America/Chicago", () => {
  // 2026-12-09 05:59Z is still Dec 8 in Chicago (CST, UTC-6).
  assert.equal(core.chicagoDay(Date.parse("2026-12-09T05:59:00Z")), "2026-12-08");
  assert.equal(core.minFeeActive(Date.parse("2026-12-09T05:59:00Z")), false);
  assert.equal(core.minFeeActive(Date.parse("2026-12-09T06:00:00Z")), true);
  assert.equal(core.minFeeActive(NOW), false);
  assert.equal(core.minFeeActive(Date.parse("2027-03-01T16:00:00Z")), true);
  const u = {uid: "u", displayName: null};
  assert.equal(core.buildCtx({step: S.A2, decision: {}, user: u, nowMs: NOW}).minFeeActive, false);
  assert.equal(core.buildCtx({step: S.A2, decision: {}, user: u,
    nowMs: Date.parse("2026-12-10T16:30:00Z")}).minFeeActive, true);
});

// ── C watchers line (folded-in interest email) ──
test("C: \"N golfers are watching\" only at N >= 3, recipient's own like excluded", () => {
  assert.equal(core.watchersToShow({watchlistCount: 3}, false), 3);
  assert.equal(core.watchersToShow({watchlistCount: 3}, true), null);
  assert.equal(core.watchersToShow({watchlistCount: 4}, true), 3);
  assert.equal(core.watchersToShow({watchlistCount: 2}, false), null);
  assert.equal(core.watchersToShow({}, false), null);
  const inp = cInputs({watchlistCount: 5});
  assert.equal(plan(inp).sends[0].ctx.watchers, 5);
  inp.users = [user("viewer", {signupMs: NOW - 40 * DAY,
    doc: {...CONSENT, watchlist: {hero: {addedAt: NOW - 30 * HOUR}}}})];
  assert.equal(plan(inp).sends[0].ctx.watchers, 4);
  assert.equal(plan(cInputs({watchlistCount: 2})).sends[0].ctx.watchers, null);
  assert.equal(plan(cInputs({status: "sold", watchlistCount: 9})).sends[0].ctx.watchers, null);
});

// ── Templates ──
test("templates: subjects, fallbacks and Base footer (unsubscribe + prefs + address)", async () => {
  const {render} = require("@react-email/render");
  const load = (n) => require(`../../emails/lifecycle/${n}.jsx`);
  let A2;
  try {
    A2 = load("RetargetListDay2");
  } catch (_e) {
    // .jsx needs the esbuild step; use the built copy.
    A2 = null;
  }
  const req = (n) => {
    try { return require(`../../emails-build/lifecycle/${n}.js`); } catch (_e) { return null; }
  };
  const T = {
    A2: A2 || req("RetargetListDay2"), A7: req("RetargetListDay7"),
    B: req("RetargetFinishListing"), C: req("RetargetStillLooking"),
  };
  if (!T.A2 || !T.A7 || !T.B || !T.C) {
    // emails-build missing (run `npm run build:emails`); skip the render half.
    return;
  }
  assert.equal(T.A2.subject({}), "That driver in your garage has a resale value");
  assert.equal(T.A7.subject({}), "Golfers are shopping on TeeBox this week");
  assert.equal(T.B.subject({title: "Ping G430 Driver"}), "Your Ping G430 Driver is one tap from live");
  assert.equal(T.B.subject({title: null}), "Your listing is one tap from live");
  assert.equal(T.C.subject({listing: {title: "Scotty Cameron Newport 2"}}),
      "Still thinking about the Scotty Cameron Newport 2?");
  const strip = (h) => h.replace(/<!-- -->/g, "");
  const html = strip(await render(T.A2({user: {uid: "u1", firstName: null}})));
  assert.match(html, /Hey there, /);
  assert.match(html, /16649 Oak Park Ave/);
  assert.match(html, /unsubscribe\.html\?t=/);
  assert.match(html, /\?prefs=email/);
  const h7 = strip(await render(T.A7({user: {uid: "u1"}, newListingsCount: null})));
  assert.match(h7, /New listings are going up on TeeBox every week\./);
  const hb = strip(await render(T.B({user: {uid: "u1"}, title: null})));
  assert.match(hb, /You started a listing but didn/);
  // No "recent sales" claim anywhere; fee wording switches on minFeeActive.
  const a2Now = strip(await render(T.A2({user: {uid: "u1", firstName: "Mike"}, minFeeActive: false})));
  const a2Dec = strip(await render(T.A2({user: {uid: "u1", firstName: "Mike"}, minFeeActive: true})));
  assert.match(a2Now, /suggests a price\. You keep 91\.5% of the sale, and we give you a prepaid shipping label\./);
  assert.match(a2Dec, /You keep 91\.5% on most sales, and we give you a prepaid shipping label\./);
  assert.match(a2Now, /No listing fees/);
  assert.match(h7, /Caddie will suggest a price\./);
  const card = {id: "x", title: "Ping G430 Driver", price: "$250", url: "https://teeboxmarket.com/listing/x"};
  const cW = strip(await render(T.C({user: {uid: "u1"}, listing: card, similar: [], watchers: 4})));
  const cN = strip(await render(T.C({user: {uid: "u1"}, listing: card, similar: [], watchers: 2})));
  assert.match(cW, /4 golfers are watching/);
  assert.doesNotMatch(cN, /golfers are watching/);
  for (const h of [a2Now, a2Dec, h7, hb, cW]) assert.doesNotMatch(h, /recent sales/i);
});

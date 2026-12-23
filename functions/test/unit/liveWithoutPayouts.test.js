"use strict";
// Listings live without payout setup (founder, 2026-11-30). A listing is live
// before its seller can take payment; nothing is ever charged meanwhile; the
// seller is told a buyer is waiting; after 8 days it is hidden until payouts
// are set up. Everything runs on the in-memory database; nothing is sent.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const admin = require("firebase-admin");
const {fakeFirestore, Timestamp, FieldValue} = require("./helpers/fakeFirestore");
const FN = path.join(__dirname, "..", "..");

// lib/notify stub: captures every fan-out instead of sending. `boom` makes it throw.
const sent = [];
let boom = false;
const notifyPath = path.join(FN, "lib", "notify.js");
require.cache[notifyPath] = {id: notifyPath, filename: notifyPath, loaded: true,
  exports: {notify: async (e) => { if (boom) throw new Error("push service down"); sent.push(e); return {inApp: "written"}; }, writeInApp: async () => {}}};

// lib/push stub: captures pushes sent by pushTriggers.
const pushes = [];
const pushPath = path.join(FN, "lib", "push.js");
require.cache[pushPath] = {id: pushPath, filename: pushPath, loaded: true,
  exports: {sendPush: async (uid, payload, category, opts) => { pushes.push({uid, payload, category, opts}); return {sent: 1}; }}};

const core = require(path.join(FN, "lib/listFirstCore"));
const pr = require(path.join(FN, "lib/payoutReminders"));
const schema = require(path.join(FN, "lib/listingSchema"));
const lc = require(path.join(FN, "lib/listingCreate"));
const hold = require(path.join(FN, "lib/shipFromHold"));
const {reasonOf} = require(path.join(FN, "lib/checkoutRefusal"));
const {unbuyableReason} = require(path.join(FN, "lib/buyable"));
const LF = require(path.join(FN, "listFirst"));
const PT = require(path.join(FN, "pushTriggers"));

const D = 86400000; const H = 3600000;
const ts = (ms) => Timestamp.fromMillis(ms);
const src = (f) => fs.readFileSync(path.join(FN, f), "utf8");

/** Run fn with admin.firestore() / admin.auth() pointed at the fake. */
async function withAdmin(f, fn, emails = {}) {
  const keep = ["firestore", "auth"].map((k) => [k, Object.getOwnPropertyDescriptor(admin, k)]);
  Object.defineProperty(admin, "firestore", {configurable: true, value: Object.assign(() => f.db, {FieldValue, Timestamp})});
  Object.defineProperty(admin, "auth", {configurable: true, value: () => ({getUser: async (uid) => {
    if (!emails[uid]) throw new Error("no user");
    return {uid, email: emails[uid]};
  }})});
  try { return await fn(); } finally {
    for (const [k, was] of keep) { if (was) Object.defineProperty(admin, k, was); else delete admin[k]; }
  }
}
const mkRes = () => ({statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }});
const emailFor = (o) => ({to: o.to, template: o.templateName, ctx: o.ctx});

// ── A1: creation ───────────────────────────────────────────────────────────
const created = (f, id, data) => LF.countListingCreate.run({params: {listingId: id}, data: {data: () => data, ref: f.db.doc("listings/" + id)}});

// 2026-12-07 (founder): no listing is live before its seller can take payment.
test("A1 an unready seller's listing saved hidden/awaiting_payouts stays that way", async () => {
  const doc = {sellerId: "s1", status: "hidden", hiddenReason: "awaiting_payouts", title: "Putter", cat: "clubs"};
  const f = fakeFirestore({"users/s1": {stripeChargesEnabled: false}, "listings/L1": {...doc}});
  await withAdmin(f, () => created(f, "L1", doc));
  assert.equal(f.store.get("listings/L1").status, "hidden");
  assert.equal(f.store.get("listings/L1").hiddenReason, "awaiting_payouts");
});

test("A1 an unready seller's active create (installed iOS, older web) is demoted to awaiting_payouts", async () => {
  for (const user of [{}, {stripeChargesEnabled: false}, null]) {
    const doc = {sellerId: "s1", status: "active", cat: "clubs", title: "Driver"};
    const f = fakeFirestore({...(user ? {"users/s1": user} : {}), "listings/L1": {...doc}});
    await withAdmin(f, () => created(f, "L1", doc));
    assert.equal(f.store.get("listings/L1").status, "hidden");
    assert.equal(f.store.get("listings/L1").hiddenReason, "awaiting_payouts");
  }
});

test("A1 a demotion never touches a listing that moved on meanwhile (taken down, sold, photos missing)", async () => {
  for (const now of [{status: "removed"}, {status: "sold"}, {status: "hidden", hiddenReason: "photos_missing"}]) {
    const f = fakeFirestore({"users/s1": {}, "listings/L1": {sellerId: "s1", ...now}});
    await withAdmin(f, () => created(f, "L1", {sellerId: "s1", status: "active"}));
    assert.equal(f.store.get("listings/L1").status, now.status);
    assert.equal(f.store.get("listings/L1").hiddenReason, now.hiddenReason);
  }
});

test("A1 a demoted listing is published by onSellerChargesReady when Stripe enables charges", async () => {
  const f = fakeFirestore({"users/s1": {stripeChargesEnabled: true},
    "listings/L1": {sellerId: "s1", status: "hidden", hiddenReason: "awaiting_payouts", cat: "accessories", title: "Glove"},
    "listings/L2": {sellerId: "s1", status: "hidden", hiddenReason: "payouts_pending", cat: "accessories", title: "Hat"}});
  await withAdmin(f, () => core.onSellerChargesReady("s1"));
  assert.equal(f.store.get("listings/L1").status, "active");
  assert.equal(f.store.get("listings/L2").status, "active");
});

test("A1 a READY seller is unchanged: a club with no ship-from address is still held", async () => {
  const doc = {sellerId: "s1", status: "active", cat: "clubs"};
  const f = fakeFirestore({"users/s1": {stripeChargesEnabled: true}, "listings/L1": {...doc}});
  await withAdmin(f, () => created(f, "L1", doc));
  assert.deepEqual([f.store.get("listings/L1").status, f.store.get("listings/L1").hiddenReason], ["hidden", "awaiting_ship_from"]);
  // and a ready seller's awaiting_payouts create is left for onSellerChargesReady
  const d2 = {sellerId: "s1", status: "hidden", hiddenReason: "awaiting_payouts"};
  const f2 = fakeFirestore({"users/s1": {stripeChargesEnabled: true}, "listings/L2": {...d2}});
  await withAdmin(f2, () => created(f2, "L2", d2));
  assert.equal(f2.store.get("listings/L2").hiddenReason, "awaiting_payouts");
});

test("A1 a listing that moved on meanwhile (photos missing, taken down) is never made active", async () => {
  const ev = {sellerId: "s1", status: "hidden", hiddenReason: "awaiting_payouts"};
  for (const now of [{status: "hidden", hiddenReason: "photos_missing"}, {status: "removed"}, {status: "flagged"}]) {
    const f = fakeFirestore({"users/s1": {}, "listings/L1": {sellerId: "s1", ...now}});
    await withAdmin(f, () => created(f, "L1", ev));
    assert.equal(f.store.get("listings/L1").status, now.status);
  }
  // other hidden reasons at create are not touched either
  const f = fakeFirestore({"users/s1": {}, "listings/L1": {sellerId: "s1", status: "hidden", hiddenReason: "moderation_hold"}});
  await withAdmin(f, () => created(f, "L1", {sellerId: "s1", status: "hidden", hiddenReason: "moderation_hold"}));
  assert.equal(f.store.get("listings/L1").status, "hidden");
});

test("A1 server-built documents: active for a ready seller, awaiting_payouts for an unready one; both pass the rules mirror", () => {
  const v = schema.validateListingInput({title: "TaylorMade Qi10 Driver", brand: "TaylorMade", category: "driver", condition: "Very Good",
    price: 249.99, specs: {model: "Qi10", loft: "10.5", flex: "S", dexterity: "RH"}, photoCount: 2}).value;
  const FV = {serverTimestamp: () => "ts"}; const TS = {fromMillis: (m) => ({toMillis: () => m})};
  for (const [paymentReady, status, reason] of [[true, "active", undefined], [undefined, "active", undefined], [false, "hidden", "awaiting_payouts"]]) {
    const d = schema.buildListingDoc(v, {uid: "u1", source: "api", FieldValue: FV, Timestamp: TS, nowMs: 1e12, paymentReady});
    assert.equal(d.status, status); assert.equal(d.hiddenReason, reason);
    assert.deepEqual(schema.rulesCreateCheck(d), []);
  }
});

test("A1 photos retry: back on sale for a ready seller, awaiting_payouts for an unready one; ship-from release unchanged", async () => {
  const url = "https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/listings%2Fs1%2FL1%2Fa.jpg?alt=media";
  for (const [paymentReady, status, reason] of [[true, "active", undefined], [false, "hidden", "awaiting_payouts"]]) {
    const f = fakeFirestore({"listings/L1": {sellerId: "s1", status: "hidden", hiddenReason: "photos_missing", photos: []}});
    const r = await lc.attachListingPhotos({db: f.db, FieldValue, uid: "s1", listingId: "L1", urls: [url], paymentReady});
    assert.equal(r.ok, true);
    assert.equal(f.store.get("listings/L1").status, status);
    assert.equal(f.store.get("listings/L1").hiddenReason, reason);
  }
  const g = fakeFirestore({"users/s1": {shippingFrom: {line1: "1 Main", city: "X", state: "IL", postal_code: "60647"}},
    "listings/L2": {sellerId: "s1", status: "hidden", hiddenReason: "awaiting_ship_from", cat: "clubs"}});
  assert.equal(await hold.publishHeld(g.db, FieldValue, "s1"), 1);
  assert.equal(g.store.get("listings/L2").status, "active");
});

test("A1 reminder 1 fires for an unready seller's ACTIVE listing, by push and email, with the live copy", async () => {
  const T0 = Date.parse("2026-12-01T21:00:00Z"); // 15:00 Central
  const f = fakeFirestore({"users/s1": {}, "config/listFirst": {clockEpochMs: T0 - 30 * D},
    "listings/L1": {sellerId: "s1", status: "active", title: "Scotty Cameron Newport 2", createdAt: ts(T0)}});
  const calls = {push: [], email: []};
  const deps = {db: f.db, sendPush: async (uid, p) => { calls.push.push(p); return {sent: 1}; },
    sendEmail: async (o) => { calls.email.push(o); return {sent: true}; },
    loadTemplate: () => Object.assign((ctx) => ctx, {subject: (ctx) => ctx.copy.emailSubject}),
    authEmail: async () => "seller@example.com", logger: {info() {}, warn() {}}};
  const r = await pr.runReminderForSeller("s1", {deps, nowMs: T0 + 60000, trigger: "create"});
  assert.deepEqual([r.sent, r.stage, r.channel], [true, 1, "push+email"]);
  assert.equal(calls.push[0].title, "Your Scotty Cameron Newport 2 is live");
  assert.equal(calls.email[0].subject, "Your Scotty Cameron Newport 2 is live");
  assert.match(calls.email[0].react.copy.hideLine, /^If payouts aren't set up by Dec 9, we'll hide the listing/);
  // onListingLive still reaches it: an active listing of an unready seller runs the reminder.
  const t = src("securityEmailTriggers.js");
  assert.match(t, /const isLive = status === "active"/);
  assert.match(t, /if \(seller\.stripeChargesEnabled !== true\) \{[\s\S]{0,200}runReminderForSeller\(sellerId, \{trigger: "create"\}\)/);
});

// ── A2: time limit ─────────────────────────────────────────────────────────
test("A2 clock starts at the latest of createdAt, publishedAt and the epoch; hidden at 8 days, not at 7d23h", () => {
  const E = Date.parse("2026-12-01T09:00:00Z");
  const base = {sellerReady: false, testSeller: false, clockEpochMs: E};
  const L = (o) => ({status: "active", sellerId: "s1", ...o});
  // from createdAt (after the epoch)
  const c = L({createdAt: ts(E + 2 * D)});
  assert.equal(core.payoutClockStartMs(c, E), E + 2 * D);
  assert.equal(core.shouldHideForPayouts(c, {...base, nowMs: E + 10 * D - H}), false, "7d23h");
  assert.equal(core.shouldHideForPayouts(c, {...base, nowMs: E + 10 * D}), true, "8d");
  // from publishedAt (republished later than it was created)
  const p = L({createdAt: ts(E + D), publishedAt: ts(E + 5 * D)});
  assert.equal(core.payoutClockStartMs(p, E), E + 5 * D);
  assert.equal(core.shouldHideForPayouts(p, {...base, nowMs: E + 13 * D - 1}), false);
  assert.equal(core.shouldHideForPayouts(p, {...base, nowMs: E + 13 * D}), true);
  // from the epoch (listing older than the ship date)
  const o = L({createdAt: ts(E - 90 * D)});
  assert.equal(core.payoutClockStartMs(o, E), E);
  assert.equal(core.shouldHideForPayouts(o, {...base, nowMs: E + 8 * D - H}), false);
  assert.equal(core.shouldHideForPayouts(o, {...base, nowMs: E + 8 * D}), true);
  assert.equal(core.payoutHideAtMs(o, E), E + 8 * D);
  assert.equal(core.PAYOUT_HIDE_DAYS, 8);
});

test("A2 missing epoch hides nothing; a ready seller, a test seller and a non-active listing are never hidden", () => {
  const E = Date.parse("2026-12-01T09:00:00Z");
  const old = {status: "active", createdAt: ts(E - 400 * D)};
  const now = E + 400 * D;
  for (const bad of [null, undefined, 0, -1, NaN, "1764579600000", {}]) {
    assert.equal(core.payoutClockStartMs(old, bad), null);
    assert.equal(core.payoutHideAtMs(old, bad), null);
    assert.equal(core.shouldHideForPayouts(old, {sellerReady: false, testSeller: false, clockEpochMs: bad, nowMs: now}), false, String(bad));
  }
  const ok = {sellerReady: false, testSeller: false, clockEpochMs: E, nowMs: now};
  assert.equal(core.shouldHideForPayouts(old, ok), true);
  assert.equal(core.shouldHideForPayouts(old, {...ok, sellerReady: true}), false);
  assert.equal(core.shouldHideForPayouts(old, {...ok, sellerReady: undefined}), false, "unknown is not 'unready'");
  assert.equal(core.shouldHideForPayouts(old, {...ok, testSeller: true}), false);
  assert.equal(core.shouldHideForPayouts(old, {...ok, testSeller: undefined}), false);
  for (const status of ["pending", "sold", "hidden", "expired", "removed", undefined]) {
    assert.equal(core.shouldHideForPayouts({...old, status}, ok), false, String(status));
  }
  assert.equal(core.shouldHideForPayouts(null, ok), false);
});

test("A2 the clock epoch comes from config/listFirst.clockEpochMs; missing doc, field or a bad value is null", async () => {
  assert.equal(await core.readClockEpochMs(fakeFirestore({}).db), null);
  assert.equal(await core.readClockEpochMs(fakeFirestore({"config/listFirst": {}}).db), null);
  assert.equal(await core.readClockEpochMs(fakeFirestore({"config/listFirst": {clockEpochMs: "soon"}}).db), null);
  assert.equal(await core.readClockEpochMs(fakeFirestore({"config/listFirst": {clockEpochMs: 1764579600000}}).db), 1764579600000);
  assert.equal(await core.readClockEpochMs({collection: () => { throw new Error("down"); }}), null);
});

test("A2 the sweep hides only overdue listings of unready real sellers, and nothing without the epoch", async () => {
  const now = Date.now();
  const seed = () => ({
    "users/unready": {}, "users/ready": {stripeChargesEnabled: true}, "users/qa": {isTestAccount: true},
    "listings/old": {sellerId: "unready", status: "active", title: "Old", createdAt: ts(now - 9 * D)},
    "listings/fresh": {sellerId: "unready", status: "active", title: "Fresh", createdAt: ts(now - 7 * D - 23 * H)},
    "listings/republished": {sellerId: "unready", status: "active", createdAt: ts(now - 20 * D), publishedAt: ts(now - 2 * D)},
    "listings/readyOld": {sellerId: "ready", status: "active", createdAt: ts(now - 30 * D)},
    "listings/qaOld": {sellerId: "qa", status: "active", createdAt: ts(now - 30 * D)},
  });
  const none = fakeFirestore(seed());
  await withAdmin(none, () => LF.hideUnonboardedListings.run({}));
  for (const id of ["old", "fresh", "republished", "readyOld", "qaOld"]) assert.equal(none.store.get("listings/" + id).status, "active", id);

  sent.length = 0;
  const f = fakeFirestore({...seed(), "config/listFirst": {clockEpochMs: now - 60 * D}});
  await withAdmin(f, () => LF.hideUnonboardedListings.run({}), {unready: "u@example.com"});
  const old = f.store.get("listings/old");
  assert.deepEqual([old.status, old.hiddenReason, !!old.hiddenAt], ["hidden", "payouts_pending", true]);
  for (const id of ["fresh", "republished", "readyOld", "qaOld"]) assert.equal(f.store.get("listings/" + id).status, "active", id);
  const n = sent.filter((e) => e.recipientUid === "unready");
  assert.equal(n.length, 1);
  assert.ok(n[0].inApp && n[0].push, "in-app and push to the seller");
  assert.equal(n[0].inApp.type, "listings_hidden");
});

// ── A3: reminder channels ──────────────────────────────────────────────────
test("A3 channels: 1 and 4 push AND email; 2 and 3 push, email only when no push lands", async () => {
  const T0 = Date.parse("2026-12-01T21:00:00Z");
  const run = async (stage, push) => {
    const log = {anchorMs: T0, count: stage - 1, sent: {}};
    for (let n = 1; n < stage; n++) log.sent[n] = {atMs: T0 + pr.CADENCE_MS[n - 1]};
    const f = fakeFirestore({"users/s1": {}, "payoutReminders/s1": log,
      "listings/L1": {sellerId: "s1", status: "active", title: "Polo", createdAt: ts(T0)}});
    const calls = {push: 0, email: []};
    const deps = {db: f.db, sendPush: async () => { calls.push++; return push; },
      sendEmail: async (o) => { calls.email.push(o); return {sent: true}; },
      loadTemplate: () => Object.assign((ctx) => ctx, {subject: (ctx) => ctx.copy.emailSubject}),
      authEmail: async () => "seller@example.com", logger: {info() {}, warn() {}}};
    const r = await pr.runReminderForSeller("s1", {deps, nowMs: T0 + pr.CADENCE_MS[stage - 1] + 60000});
    assert.equal(r.stage, stage);
    return {r, calls};
  };
  for (const stage of [1, 4]) {
    const a = await run(stage, {sent: 1});
    assert.deepEqual([a.r.channel, a.calls.push, a.calls.email.length], ["push+email", 1, 1], "stage " + stage);
    assert.equal(a.calls.email[0].idempotencyKey, `payout-reminder-s1-${stage}`);
    assert.equal(a.calls.email[0].category, "payoutReminders");
    const b = await run(stage, {sent: 0, skipped: "no-tokens"});
    assert.deepEqual([b.r.channel, b.calls.email.length], ["email", 1]);
  }
  for (const stage of [2, 3]) {
    const a = await run(stage, {sent: 1});
    assert.deepEqual([a.r.channel, a.calls.email.length], ["push", 0], "stage " + stage);
    const b = await run(stage, {sent: 0, skipped: "no-tokens"});
    assert.deepEqual([b.r.channel, b.calls.email.length], ["email", 1], "stage " + stage);
  }
  assert.deepEqual(pr.BOTH_CHANNEL_STAGES, [1, 4]);
});

test("A3 push quiet hours still defer every stage with no email; a ready seller gets nothing", async () => {
  const T0 = Date.parse("2026-12-01T21:00:00Z");
  const f = fakeFirestore({"users/s1": {}, "listings/L1": {sellerId: "s1", status: "active", title: "Polo", createdAt: ts(T0)}});
  let emails = 0;
  const deps = {db: f.db, sendPush: async () => ({sent: 0, skipped: "quiet-hours"}), sendEmail: async () => { emails++; return {sent: true}; },
    loadTemplate: () => Object.assign(() => ({}), {subject: () => "s"}), authEmail: async () => "a@b.co", logger: {info() {}, warn() {}}};
  const r = await pr.runReminderForSeller("s1", {deps, nowMs: T0 + 1000});
  assert.deepEqual([r.sent, r.reason, emails], [false, "quiet-hours-push", 0]);
  f.store.set("users/s1", {stripeChargesEnabled: true});
  assert.equal((await pr.runReminderForSeller("s1", {deps, nowMs: T0 + 2000})).reason, "charges-enabled");
});

test("A3 the hide date is left out when there is no clock, and for a listing that is not live", async () => {
  const T0 = Date.parse("2026-12-01T21:00:00Z");
  const run = async (seed) => {
    const f = fakeFirestore({"users/s1": {}, ...seed});
    const calls = [];
    const deps = {db: f.db, sendPush: async (u, p) => { calls.push(p); return {sent: 1}; }, sendEmail: async (o) => { calls.push(o); return {sent: true}; },
      loadTemplate: () => Object.assign((ctx) => ctx, {subject: (ctx) => ctx.copy.title}), authEmail: async () => "a@b.co", logger: {info() {}, warn() {}}};
    await pr.runReminderForSeller("s1", {deps, nowMs: T0 + 1000});
    return calls;
  };
  const noClock = await run({"listings/L1": {sellerId: "s1", status: "active", title: "Polo", createdAt: ts(T0)}});
  assert.equal(noClock[0].title, "Your Polo is live");
  assert.equal(noClock[1].react.copy.hideLine, "");
  const legacy = await run({"config/listFirst": {clockEpochMs: T0 - D},
    "listings/L1": {sellerId: "s1", status: "hidden", hiddenReason: "awaiting_payouts", title: "Polo", createdAt: ts(T0)}});
  assert.equal(legacy[0].title, "Your Polo is almost live", "a hidden listing is never called live");
  // a live listing is named ahead of an older hidden one
  const mixed = await run({"config/listFirst": {clockEpochMs: T0 - D},
    "listings/L1": {sellerId: "s1", status: "hidden", hiddenReason: "awaiting_payouts", title: "Old Wedge", createdAt: ts(T0 + 500)},
    "listings/L2": {sellerId: "s1", status: "active", title: "Polo", createdAt: ts(T0)}});
  assert.equal(mixed[0].title, "Your Polo is live");
});

// ── A4: buyer waiting ──────────────────────────────────────────────────────
const waitingSeed = (o = {}) => ({"users/seller": {stripeAccountId: "acct_1", stripeChargesEnabled: false},
  "listings/L1": {sellerId: "seller", status: "active", title: "Scotty Cameron Newport 2", photos: ["https://x/p.jpg"], ...o}});

const REFUSAL = 'return res.status(409).json({error: "This seller is finishing payout setup, so this can\'t be bought yet.", code: "seller_not_ready"});';

test("A4 the refusal: 409, the message and code, classified as before; checkout itself tells nobody", () => {
  const s = src("index.js");
  const start = s.indexOf("exports.createPaymentIntent = onRequest(");
  const fn = s.slice(start, s.indexOf("\nexports.", start + 10));
  assert.equal(fn.split(REFUSAL).length - 1, 2, "both refusals are the same plain answer");
  const body = {error: "This seller is finishing payout setup, so this can't be bought yet.", code: "seller_not_ready"};
  assert.equal(reasonOf(body, 409), "seller_cannot_take_payment");
  assert.equal(reasonOf({error: body.error}, 409), "seller_cannot_take_payment", "by message too");
  assert.equal(reasonOf({error: "This seller hasn't finished setting up payouts yet."}, 409), "seller_cannot_take_payment", "old message");
  assert.equal(reasonOf({code: "no_ship_from", error: "x"}, 409), "no_ship_from");
  // no email, push or interest record from checkout: no email secrets, no list-first code
  const secrets = fn.slice(fn.indexOf("secrets: ["), fn.indexOf("],", fn.indexOf("secrets: [")));
  assert.doesNotMatch(secrets, /RESEND|UNSUBSCRIBE/);
  assert.doesNotMatch(fn, /listFirstCore|buyerWaiting|recordInterestAndNudge|sendEmail\(/);
  assert.equal(core.refuseSellerNotReady, undefined);
});

test("A4 a waiting buyer's interest is recorded and the seller gets in-app, push AND email at once", async () => {
  const f = fakeFirestore(waitingSeed());
  sent.length = 0;
  await withAdmin(f, () => core.buyerWaiting({listingId: "L1", buyerId: "buyer1"}, {emailFor}), {seller: "seller@example.com"});
  const i = f.store.get("listingInterest/L1_buyer1");
  assert.deepEqual([i.listingId, i.sellerId, i.buyerId, i.notifiedAt], ["L1", "seller", "buyer1", null]);
  assert.equal(f.store.get("listings/L1").interestCount, 1);
  assert.equal(sent.length, 1);
  const n = sent[0];
  assert.equal(n.recipientUid, "seller");
  assert.equal(n.dedupeKey, "interest:L1", "6h per listing");
  assert.equal(n.inApp.title, "Someone wants your Scotty Cameron Newport 2");
  assert.equal(n.push.payload.deepLink, "teebox://payouts");
  assert.deepEqual([n.email.to, n.email.template], ["seller@example.com", "SellerBuyerInterest"]);
  assert.match(n.email.ctx.setupUrl, /^https:\/\/teeboxmarket\.com\/\?payouts=setup$/);
  // the same buyer again: nothing new recorded, no second nudge
  await withAdmin(f, () => core.buyerWaiting({listingId: "L1", buyerId: "buyer1"}, {emailFor}), {seller: "seller@example.com"});
  assert.equal(sent.length, 1);
  assert.equal(f.store.get("listings/L1").interestCount, 1);
});

test("A4 buyerWaiting never throws: a throwing nudge, a failing database, a missing listing", async () => {
  boom = true;
  try {
    const f = fakeFirestore(waitingSeed());
    const r = await withAdmin(f, () => core.buyerWaiting({listingId: "L1", buyerId: "buyer1"}, {emailFor}), {seller: "s@example.com"});
    assert.deepEqual([r.ok, r.reason], [false, "error"]);
  } finally { boom = false; }
  assert.equal((await core.buyerWaiting({listingId: "L1", buyerId: "b"}, {db: {collection: () => { throw new Error("db down"); }}})).ok, false);
  const gone = await withAdmin(fakeFirestore({}), () => core.buyerWaiting({listingId: "gone", buyerId: "b"}));
  assert.deepEqual([gone.ok, gone.reason], [false, "listing-gone"]);
  assert.deepEqual(await core.buyerWaiting({listingId: "L1", buyerId: "b"}, {db: null, lookupUser: () => { throw new Error("x"); }}).then((r) => r.ok), false);
});

test("A4 no buyer id leaves no interest record; own listing, a ready seller and a listing off sale do nothing", async () => {
  sent.length = 0;
  const f = fakeFirestore(waitingSeed());
  await withAdmin(f, () => core.buyerWaiting({listingId: "L1", buyerId: null}, {emailFor}), {seller: "s@example.com"});
  assert.deepEqual(f.list("listingInterest"), []);
  assert.equal(sent.length, 1, "the seller is still told");
  sent.length = 0;
  const cases = [
    [waitingSeed(), "seller", "own-listing"],
    [{...waitingSeed(), "users/seller": {stripeChargesEnabled: true}}, "b", "seller-ready"],
    [waitingSeed({status: "pending"}), "b", "status:pending"],
  ];
  for (const [seed, buyerId, reason] of cases) {
    const g = fakeFirestore(seed);
    const r = await withAdmin(g, () => core.buyerWaiting({listingId: "L1", buyerId}, {emailFor}));
    assert.deepEqual([r.ok, r.reason], [false, reason]);
    assert.deepEqual(g.list("listingInterest"), []);
  }
  assert.equal(sent.length, 0);
});

test("A4 caps: 3 seller nudges per 24h across listings; interest is still recorded", async () => {
  sent.length = 0;
  const seed = {"users/seller": {}};
  for (let i = 1; i <= 5; i++) seed["listings/L" + i] = {sellerId: "seller", status: "active", title: "Item " + i};
  const f = fakeFirestore(seed);
  await withAdmin(f, async () => {
    for (let i = 1; i <= 5; i++) await core.buyerWaiting({listingId: "L" + i, buyerId: "buyer" + i}, {emailFor});
  });
  assert.equal(sent.length, core.SELLER_NUDGE_CAP_PER_DAY);
  assert.equal(f.list("listingInterest").length, 5);
});

test("A4 notifySellerInterest uses the same code and keeps its answers", async () => {
  sent.length = 0;
  const f = fakeFirestore(waitingSeed());
  const call = () => withAdmin(f, () => LF.notifySellerInterest.run({auth: {uid: "buyer1"}, data: {listingId: "L1"}}), {seller: "s@example.com"});
  assert.deepEqual(await call(), {ok: true, interestCount: 1, sellerNudged: true});
  assert.deepEqual(await call(), {ok: true, duplicate: true, interestCount: 1});
  assert.equal(sent.length, 1);
  assert.ok(sent[0].push && sent[0].inApp && "email" in sent[0]);
  const s = src("listFirst.js");
  assert.match(s, /recordInterestAndNudge\(\{listing, buyerId, seller\}\)/);
  assert.doesNotMatch(s, /collection\("listingInterest"\)\.doc\(/, "the record lives in one place (listFirstCore)");
});

test("A4 no PaymentIntent for an unready seller: both refusals return before Stripe is asked for one", () => {
  const s = src("index.js");
  const start = s.indexOf("exports.createPaymentIntent = onRequest(");
  const create = s.indexOf("stripeClient.paymentIntents.create(", start);
  assert.ok(start > 0 && create > start);
  const body = s.slice(start, create);
  // guest price check: the plain refusal, nothing else in the block
  const g = body.indexOf("if (!sd.stripeAccountId || !sd.stripeChargesEnabled) {");
  assert.ok(g > 0);
  assert.equal(body.slice(g, body.indexOf("}", body.indexOf(REFUSAL, g) + REFUSAL.length) + 1).replace(/\s+/g, " "),
      "if (!sd.stripeAccountId || !sd.stripeChargesEnabled) { " + REFUSAL + " }");
  // main path: fresh read of users/{seller}, rollback, alert, then the refusal
  assert.match(body, /const sellerSnap = await db\.collection\("users"\)\s*\.doc\(reservation\.sellerId\)\s*\.get\(\);/);
  assert.match(body, /const stripeChargesEnabled = !!sellerData\.stripeChargesEnabled;/);
  const gate = body.indexOf("if (!stripeAccountId || !stripeChargesEnabled) {");
  assert.ok(gate > 0);
  const block = body.slice(gate, body.indexOf("\n      }\n", gate));
  assert.ok(block.indexOf("await rollbackReservation();") > 0);
  assert.ok(block.indexOf("await opsAlert(\"warn\",") > block.indexOf("await rollbackReservation();"));
  assert.ok(block.trimEnd().endsWith(REFUSAL), "the plain refusal is the last statement");
  assert.ok(block.indexOf(REFUSAL) > block.indexOf("await opsAlert(\"warn\","));
  // exactly one place creates a PaymentIntent in this function, and it is after the gate
  const fnEnd = s.indexOf("\nexports.", start + 10);
  assert.equal(s.slice(start, fnEnd).split("paymentIntents.create(").length - 1, 1);
  assert.doesNotMatch(s, /hasn't finished setting up payouts yet/);
  // the pure rule agrees
  assert.equal(unbuyableReason({cat: "apparel"}, {stripeChargesEnabled: false}), "seller_not_ready");
  assert.equal(unbuyableReason({cat: "apparel"}, null), "seller_not_ready");
  assert.equal(unbuyableReason({cat: "apparel"}, {stripeChargesEnabled: "true"}), "seller_not_ready");
  assert.equal(unbuyableReason({cat: "apparel"}, {stripeChargesEnabled: true}), null);
});

// ── A5: offers ─────────────────────────────────────────────────────────────
test("A5 an offer accepted by an unready seller: buyer's interest recorded, seller nudged with the amount", async () => {
  sent.length = 0;
  const f = fakeFirestore(waitingSeed());
  const go = () => withAdmin(f, () => core.buyerWaiting({listingId: "L1", buyerId: "buyer1", acceptedOffer: {id: "O1", amount: 1200}}, {emailFor}),
      {seller: "seller@example.com"});
  const r = await go();
  assert.equal(r.ok, true);
  assert.equal(f.store.get("listingInterest/L1_buyer1").notifiedAt, null, "the ready-notification will reach them");
  const n = sent[0];
  assert.equal(n.recipientUid, "seller");
  assert.equal(n.inApp.title, "You accepted $1,200 for your Scotty Cameron Newport 2");
  assert.equal(n.inApp.body, "Set up payouts so the buyer can pay.");
  assert.deepEqual([n.push.payload.title, n.push.payload.body], [n.inApp.title, n.inApp.body]);
  assert.equal(n.email.ctx.acceptedAmount, 1200);
  assert.equal(n.dedupeKey, "offer-accepted-unready:O1");
  // a buyer who had already tapped "notify me" still triggers the seller's offer nudge
  const g = fakeFirestore({...waitingSeed(), "listingInterest/L1_buyer1": {listingId: "L1", sellerId: "seller", buyerId: "buyer1", notifiedAt: null}});
  sent.length = 0;
  await withAdmin(g, () => core.buyerWaiting({listingId: "L1", buyerId: "buyer1", acceptedOffer: {id: "O2", amount: 80}}, {emailFor}));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].inApp.title, "You accepted $80 for your Scotty Cameron Newport 2");
});

test("A5 the offer trigger reads the seller fresh, sends the waiting variant, and leaves ready sellers alone", () => {
  const s = src("index.js");
  const a = s.indexOf("exports.notifyOnOfferUpdated = onDocumentUpdated(");
  const fn = s.slice(a, s.indexOf("\nexports.", a + 10));
  assert.match(fn, /if \(after\.status === "accepted" && after\.sellerId\) \{/);
  assert.match(fn, /sellerWaiting = !\(ss\.exists && ss\.data\(\)\.stripeChargesEnabled === true\);/);
  assert.match(fn, /if \(sellerWaiting\) \{[\s\S]{0,200}buyerWaiting\(\{\s*listingId: after\.listingId, buyerId: after\.buyerId,\s*acceptedOffer: \{id: event\.params\.offerId, amount: Number\(after\.amount \|\| 0\)\}/);
  assert.match(fn, /waiting: sellerWaiting,/);
});

const built = (n) => path.join(FN, "emails-build", "transactional", n + ".js");
const haveBuild = ["OfferUpdated", "BuyerListingAvailable", "SellerBuyerInterest", "PayoutSetupReminder", "ListingLive", "SellerListingsHidden"]
    .every((n) => fs.existsSync(built(n)) && fs.statSync(built(n)).mtimeMs >= fs.statSync(path.join(FN, "emails", "transactional", n + ".jsx")).mtimeMs);
const text = async (name, ctx) => {
  const {render} = require("@react-email/render");
  const html = await render(require(built(name))(ctx));
  return html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ")
      .replace(/&#x27;|&#39;|’/g, "'").replace(/&quot;|“|”/g, "\"").replace(/&amp;/g, "&").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1");
};
const PAYOUT_PARAGRAPH = "Stripe will ask for your name, address, date of birth, the last 4 of your SSN and a bank account. " +
  "It takes about 3 minutes. Buyers pay through TeeBox and Stripe sends the money to your bank. Nothing is charged to you.";

test("A5/A7 rendered emails: waiting offer has no pay prompt; standard payout paragraph; no payment-hold claim",
    {skip: !haveBuild && "run `npm run build:emails` first"}, async () => {
      const Offer = require(built("OfferUpdated"));
      const ctx = {buyer: {firstName: "Al"}, seller: {displayName: "Bo"}, listing: {id: "L1", title: "Putter"}, offer: {id: "O1", amount: 1200},
        status: "accepted", waiting: true};
      assert.equal(Offer.subject(ctx), "Offer accepted on Putter");
      const w = await text("OfferUpdated", ctx);
      assert.match(w, /Bo accepted your offer of \$\s?1,200\. They're finishing payout setup, so you can't pay yet\. We'll tell you the moment you can\./);
      assert.doesNotMatch(w, /Pay now|Open offer|lock it in/);
      assert.match(await text("OfferUpdated", {...ctx, seller: {}}), /The seller accepted your offer of/);
      // a ready seller's accepted offer is what it was
      assert.equal(Offer.subject({...ctx, waiting: false}), "Offer accepted: Putter");
      assert.match(await text("OfferUpdated", {...ctx, waiting: false}), /Pay now to lock it in[\s\S]*Open offer/);
      assert.match(await text("OfferUpdated", {...ctx, status: "declined", waiting: true}), /wasn't accepted/);

      const buyer = await text("BuyerListingAvailable", {user: {uid: "u"}, listing: {id: "L1", title: "Putter", ask: 100}});
      assert.match(buyer, /If an item never arrives or isn't as described, you can open a dispute within 7 days of delivery\./);
      for (const f of fs.readdirSync(path.join(FN, "emails", "transactional"))) {
        assert.doesNotMatch(src("emails/transactional/" + f), /held until|payment is held|until the item is delivered/i, f);
      }

      const Interest = require(built("SellerBuyerInterest"));
      const sCtx = {user: {uid: "u"}, listing: {title: "Putter"}, interestCount: 1};
      for (const c of [sCtx, {...sCtx, acceptedAmount: 1200}]) assert.ok((await text("SellerBuyerInterest", c)).includes(PAYOUT_PARAGRAPH));
      assert.equal(Interest.subject({...sCtx, acceptedAmount: 1200}), "You accepted $1,200 for your Putter");
      assert.equal(Interest.subject(sCtx), "Someone wants your Putter");
      for (const stage of [1, 2, 3, 4]) {
        const t = await text("PayoutSetupReminder", {user: {uid: "u"}, stage, copy: pr.copyFor(stage, {label: "Polo", date: "Dec 9"})});
        assert.ok(t.includes(PAYOUT_PARAGRAPH), "stage " + stage);
        assert.match(t, /Set up payouts/);
        assert.match(t, /Dec 9/);
        assert.doesNotMatch(t, /quick ID check|publishes automatically/);
      }
      const live = await text("ListingLive", {user: {uid: "u"}, listing: {id: "L1", title: "Putter"}, payoutsReady: false, hideDate: "Dec 9"});
      assert.ok(live.includes(PAYOUT_PARAGRAPH));
      assert.match(live, /If payouts aren't set up by Dec 9, we'll hide the listing until you finish\. It comes back on its own when you do\./);
      const hidden = await text("SellerListingsHidden", {user: {uid: "u"}, listings: [{id: "a", title: "Putter"}], days: 8});
      assert.ok(hidden.includes(PAYOUT_PARAGRAPH));
      assert.match(hidden, /live on TeeBox for 8 days[\s\S]*it comes back on its own/);
    });

// ── A6: the public flag ────────────────────────────────────────────────────
test("A6 mirrorChargesReady writes profiles/{uid}.chargesReady by merge and never throws", async () => {
  const f = fakeFirestore({"profiles/u1": {displayName: "Al", tier: "pro"}});
  assert.equal(await core.mirrorChargesReady("u1", true, f.db), true);
  assert.deepEqual(f.store.get("profiles/u1"), {displayName: "Al", tier: "pro", chargesReady: true});
  await core.mirrorChargesReady("u1", false, f.db);
  assert.equal(f.store.get("profiles/u1").chargesReady, false);
  await core.mirrorChargesReady("u1", "yes", f.db);
  assert.equal(f.store.get("profiles/u1").chargesReady, false, "only a real true is ready");
  await core.mirrorChargesReady("u2", true, f.db);
  assert.deepEqual(f.store.get("profiles/u2"), {chargesReady: true});
  f.fail(/profiles\/u1/);
  assert.equal(await core.mirrorChargesReady("u1", true, f.db), false);
  assert.equal(await core.mirrorChargesReady("", true, f.db), false);
  assert.deepEqual(f.writes.filter((w) => !w.path.startsWith("profiles/")), [], "nothing but the profile is written");
});

test("A6 every path that learns the Stripe status keeps the public flag in step", () => {
  const s = src("index.js");
  const fnBody = (startMark) => { const a = s.indexOf(startMark); assert.ok(a > 0, startMark); return s.slice(a, s.indexOf("\n}", a)); };
  const sync = fnBody("async function syncConnectAccountStatus(account) {");
  assert.match(sync, /await userDoc\.ref\.update\(update\);[\s\S]{0,160}mirrorChargesReady\(userDoc\.id, update\.stripeChargesEnabled\);/);
  const deauth = fnBody("async function handleAccountDeauthorized(event) {");
  assert.match(deauth, /stripeChargesEnabled: false,[\s\S]{0,400}mirrorChargesReady\(usersSnap\.docs\[0\]\.id, false\);/);
  const a = s.indexOf("exports.getStripeAccountStatus = onCall(");
  const status = s.slice(a, s.indexOf("\nexports.", a + 10));
  assert.match(status, /mirrorChargesReady\(uid, !!acct\.charges_enabled\);/);
  assert.match(status, /if \(isOrphan\) \{[\s\S]{0,500}mirrorChargesReady\(uid, false\);/);
  // account deletion: the anonymised public profile says not ready
  assert.match(s, /await db\.doc\(`profiles\/\$\{uid\}`\)\.set\(\{\s*displayName: "Deleted user",[\s\S]{0,300}chargesReady: false,\s*\}, \{merge: true\}\);/);
  // what those functions write to users/{uid} is what it was
  assert.match(sync, /const update = \{\s*stripeChargesEnabled: !!account\.charges_enabled,\s*stripePayoutsEnabled: !!account\.payouts_enabled,\s*stripeDetailsSubmitted: !!account\.details_submitted,\s*stripeRequirementsCount: [^\n]+\n\s*stripeAccountUpdatedAt: admin\.firestore\.FieldValue\.serverTimestamp\(\),\s*\};/);
});

// ── Offer accepted before payouts: the buyer's push (owner, 2026-11-30) ─────
const offerEvent = (before, after) => ({params: {offerId: "O1"}, data: {before: {data: () => before}, after: {data: () => after}}});
const OFFER = {listingId: "L1", sellerId: "seller", buyerId: "buyer1", amount: 1200};

test("offer push: accepted by an unready seller says wait, never 'Tap to pay'; a ready seller's is unchanged", async () => {
  const run = async (seed, status = "accepted") => {
    pushes.length = 0;
    const f = fakeFirestore(seed);
    await withAdmin(f, () => PT.pushOnOfferUpdated.run(offerEvent({...OFFER, status: "pending"}, {...OFFER, status})));
    assert.equal(pushes.length, 1);
    return pushes[0];
  };
  const L = {"listings/L1": {sellerId: "seller", title: "Putter"}};
  for (const seller of [{displayName: "Bo"}, {displayName: "Bo", stripeChargesEnabled: false}, {displayName: "Bo", stripeChargesEnabled: "true"}, null]) {
    const w = await run({...L, ...(seller ? {"users/seller": seller} : {})});
    assert.equal(w.uid, "buyer1");
    assert.equal(w.payload.title, "Offer accepted");
    assert.equal(w.payload.body, "The seller is finishing payout setup. We'll tell you when you can pay.");
    assert.equal(w.payload.kind, "offer-accepted");
    assert.equal(w.opts.urgent, false);
  }
  const r = await run({...L, "users/seller": {displayName: "Bo", stripeChargesEnabled: true}});
  assert.deepEqual([r.payload.title, r.payload.body, r.opts.urgent], ["Your offer was accepted", "Bo accepted your $1,200 offer. Tap to pay.", true]);
  // declined and countered never read as waiting
  const d = await run({...L, "users/seller": {displayName: "Bo"}}, "declined");
  assert.equal(d.payload.title, "Your offer was declined");
});

test("offer push: when the seller can't be read, the push is the ordinary one", async () => {
  pushes.length = 0;
  const f = fakeFirestore({"listings/L1": {sellerId: "seller", title: "Putter"}, "users/seller": {displayName: "Bo"}});
  // The name lookup reads users/seller once (and swallows its own errors); the
  // readiness read is the one that fails here.
  const users = f.db.collection.bind(f.db);
  let reads = 0;
  f.db.collection = (c) => {
    const col = users(c);
    if (c !== "users") return col;
    return {...col, doc: (id) => ({...col.doc(id), get: async () => { if (++reads > 1) throw new Error("UNAVAILABLE"); return col.doc(id).get(); }})};
  };
  await withAdmin(f, () => PT.pushOnOfferUpdated.run(offerEvent({...OFFER, status: "pending"}, {...OFFER, status: "accepted"})));
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].payload.title, "Your offer was accepted");
  assert.match(pushes[0].payload.body, /Tap to pay\.$/);
});

// ── Reminders reach every unready seller (owner, 2026-11-30) ────────────────
const R0 = Date.parse("2026-12-01T21:00:00Z"); // 15:00 Central
const remDeps = (f, calls, push = {sent: 1}) => ({db: f.db,
  sendPush: async (uid, p) => { calls.push.push({uid, ...p}); return push; },
  sendEmail: async (o) => { calls.email.push(o); return {sent: true}; },
  loadTemplate: () => Object.assign((ctx) => ctx, {subject: (ctx) => ctx.copy.emailSubject}),
  authEmail: async (uid) => uid + "@example.com", logger: {info() {}, warn() {}, error() {}}});
const usedUp = (anchorMs) => ({anchorMs, count: 4, doneAtMs: anchorMs + 7 * D, createdAtMs: anchorMs,
  sent: {1: {atMs: anchorMs}, 2: {atMs: anchorMs + D}, 3: {atMs: anchorMs + 3 * D}, 4: {atMs: anchorMs + 7 * D}}});

test("reminders: one clock for reminders and the hide pass; the anchor is the earliest clock start of a seller's listings", () => {
  const E = R0;
  const a = {status: "active", createdAt: ts(E - 30 * D)};
  const b = {status: "active", createdAt: ts(E + 2 * D)};
  const c = {status: "hidden", hiddenReason: "awaiting_payouts", createdAt: ts(E - 5 * D), publishedAt: ts(E + D)};
  assert.equal(core.clockStartMs(a, E), E);
  assert.equal(core.clockStartMs(b, E), E + 2 * D);
  assert.equal(core.clockStartMs(c, E), E + D);
  for (const l of [a, b, c]) assert.equal(core.payoutClockStartMs(l, E), core.clockStartMs(l, E), "hide pass uses the same clock");
  assert.equal(core.payoutHideAtMs(a, E), core.clockStartMs(a, E) + 8 * D);
  assert.equal(pr.CADENCE_MS[3] + D, core.PAYOUT_HIDE_DAYS * D, "hidden one day after reminder 4");
  // no epoch: reminders use max(createdAt, publishedAt); the hide pass has no clock
  assert.equal(core.clockStartMs(a, null), E - 30 * D);
  assert.equal(core.clockStartMs(c, undefined), E + D);
  assert.equal(core.payoutClockStartMs(a, null), null);
  assert.equal(core.sellerAnchorMs([b, a, c], E), E);
  assert.equal(core.sellerAnchorMs([b, c], E), E + D);
  assert.equal(core.sellerAnchorMs([b, a], null), E - 30 * D);
  // listings that don't wait on payouts, and test listings, never set the anchor
  assert.equal(core.sellerAnchorMs([{status: "sold", createdAt: ts(E - 9 * D)}, {status: "hidden", hiddenReason: "payouts_pending", createdAt: ts(E - 9 * D)},
    {status: "active", isTest: true, createdAt: ts(E - 9 * D)}, {id: "qa_1", status: "active", createdAt: ts(E - 9 * D)}, b], null), E + 2 * D);
  assert.equal(core.sellerAnchorMs([], E), 0);
  assert.equal(pr.anchorFrom([a], E + D, E), E);
  assert.equal(pr.anchorFrom([], E + D, E), E + D, "no dated listing: now");
});

test("reminders: a seller who used up the old four gets a fresh cycle when the epoch moves their anchor", async () => {
  const old = R0 - 21 * D; const E = R0 - 2 * H;
  const f = fakeFirestore({"users/s1": {}, "config/listFirst": {clockEpochMs: E}, "payoutReminders/s1": usedUp(old),
    "listings/L1": {sellerId: "s1", status: "active", title: "Polo", createdAt: ts(old)}});
  const calls = {push: [], email: []};
  const deps = remDeps(f, calls);
  assert.equal(pr.needsNewCycle(usedUp(old), E, R0), true);
  const r = await pr.runReminderForSeller("s1", {deps, nowMs: R0});
  assert.deepEqual([r.sent, r.stage, r.channel, r.cycle, r.newCycle], [true, 1, "push+email", 2, true]);
  assert.equal(calls.push[0].title, "Your Polo is live");
  assert.equal(calls.email[0].idempotencyKey, "payout-reminder-s1-c2-1", "not swallowed as a repeat of the old stage 1");
  assert.match(calls.email[0].react.copy.hideLine, /by Dec 9,/);
  const log = f.store.get("payoutReminders/s1");
  assert.deepEqual([log.anchorMs, log.cycle, log.count, log.doneAtMs, Object.keys(log.sent), log.skipped], [E, 2, 1, null, ["1"], {}]);
  assert.deepEqual([log.previous.cycle, log.previous.anchorMs, log.previous.count, log.previous.doneAtMs, Object.keys(log.previous.sent).length],
      [1, old, 4, old + 7 * D, 4]);
  // the new cycle runs on the usual cadence from the new anchor, then stops for good
  assert.equal((await pr.runReminderForSeller("s1", {deps, nowMs: R0 + 20 * H})).reason, "not-due");
  const at = [E + D + H, E + 3 * D + H, E + 7 * D + H];
  for (let i = 0; i < 3; i++) assert.equal((await pr.runReminderForSeller("s1", {deps, nowMs: at[i]})).stage, i + 2);
  assert.equal(calls.push[3].body, "On Dec 9 we'll hide it until you finish.");
  const end = await pr.runReminderForSeller("s1", {deps, nowMs: E + 7 * D + 2 * H});
  assert.deepEqual([end.sent, end.reason], [false, "done"]);
  assert.equal(f.store.get("payoutReminders/s1").cycle, 2, "no third cycle on the same anchor");
  assert.equal(calls.push.length, 4);
  // the hide pass takes the listing one day after reminder 4
  const l = f.store.get("listings/L1");
  assert.equal(core.shouldHideForPayouts(l, {sellerReady: false, testSeller: false, clockEpochMs: E, nowMs: E + 8 * D - 1}), false);
  assert.equal(core.shouldHideForPayouts(l, {sellerReady: false, testSeller: false, clockEpochMs: E, nowMs: E + 8 * D}), true);
});

test("reminders: no new cycle without an anchor change", async () => {
  const old = R0 - 21 * D;
  const seed = (extra) => ({"users/s1": {}, "payoutReminders/s1": usedUp(old),
    "listings/L1": {sellerId: "s1", status: "active", title: "Polo", createdAt: ts(old)}, ...extra});
  // no epoch at all; an epoch older than the listing; an anchor only 30 minutes later
  for (const extra of [{}, {"config/listFirst": {clockEpochMs: old - 5 * D}}, {"config/listFirst": {clockEpochMs: old + H / 2}}]) {
    const f = fakeFirestore(seed(extra));
    const calls = {push: [], email: []};
    const before = JSON.stringify(f.store.get("payoutReminders/s1"));
    const r = await pr.runReminderForSeller("s1", {deps: remDeps(f, calls), nowMs: R0});
    assert.deepEqual([r.sent, r.reason], [false, "done"]);
    assert.equal(calls.push.length + calls.email.length, 0);
    assert.equal(JSON.stringify(f.store.get("payoutReminders/s1")), before, "log untouched");
  }
  // pure rule: only a used-up log, only a later anchor, never a cancelled one
  assert.equal(pr.needsNewCycle(usedUp(old), old + H, R0), false, "exactly an hour is not more than an hour");
  assert.equal(pr.needsNewCycle(usedUp(old), old + H + 1, R0), true);
  assert.equal(pr.needsNewCycle(usedUp(old), old - 9 * D, R0), false, "earlier anchor");
  assert.equal(pr.needsNewCycle({anchorMs: old, count: 2, sent: {}}, R0, R0), false, "still in progress");
  assert.equal(pr.needsNewCycle({...usedUp(old), cancelledAtMs: old}, R0, R0), false);
  assert.equal(pr.needsNewCycle({anchorMs: old, doneAtMs: old + D, count: 1}, R0, R0), true, "done counts as used up");
  assert.equal(pr.needsNewCycle(usedUp(old), 0, R0), false);
  assert.equal(pr.needsNewCycle(null, R0, R0), false);
});

test("reminders: skipUntilMs blocks every send, a new cycle included", async () => {
  const old = R0 - 21 * D; const far = Date.parse("2099-01-01T00:00:00Z");
  for (const [log, why] of [[{...usedUp(old), skipUntilMs: far}, "done"], [{anchorMs: R0 - D, skipUntilMs: far}, "skip-window"], [{skipUntilMs: far}, "skip-window"]]) {
    const f = fakeFirestore({"users/s1": {}, "config/listFirst": {clockEpochMs: R0 - 2 * H}, "payoutReminders/s1": log,
      "listings/L1": {sellerId: "s1", status: "active", title: "Polo", createdAt: ts(old)}});
    const calls = {push: [], email: []};
    const r = await pr.runReminderForSeller("s1", {deps: remDeps(f, calls), nowMs: R0});
    assert.deepEqual([r.sent, r.reason], [false, why]);
    assert.equal(calls.push.length + calls.email.length, 0);
    const after = f.store.get("payoutReminders/s1");
    assert.equal(after.skipUntilMs, far);
    assert.equal(after.cycle, undefined, "no cycle started under the skip");
    assert.equal(after.previous, undefined);
  }
  assert.equal(pr.needsNewCycle({...usedUp(old), skipUntilMs: far}, R0, R0), false);
  assert.equal(pr.mayBeDue({...usedUp(old), skipUntilMs: far}, R0, R0), false);
  // once the window has passed the seller is treated like anyone else
  assert.equal(pr.needsNewCycle({...usedUp(old), skipUntilMs: R0 - 1}, R0, R0), true);
});

test("reminders: the sweep finds a seller whose only listing is 3 weeks old; ready and test sellers get nothing", async () => {
  const seed = {
    "users/old": {}, "users/fresh": {}, "users/ready": {stripeChargesEnabled: true}, "users/readyHeld": {stripeChargesEnabled: true},
    "users/qa": {isTestAccount: true}, "users/qaListing": {}, "users/hiddenOnly": {}, "users/soldOnly": {},
    "listings/a": {sellerId: "old", status: "active", title: "Old Putter", createdAt: ts(R0 - 21 * D)},
    "listings/b": {sellerId: "fresh", status: "active", title: "New Wedge", createdAt: ts(R0 - H)},
    "listings/c": {sellerId: "ready", status: "active", title: "Ready", createdAt: ts(R0 - 21 * D)},
    "listings/d": {sellerId: "readyHeld", status: "hidden", hiddenReason: "awaiting_payouts", title: "Held", createdAt: ts(R0 - 3 * D)},
    "listings/e": {sellerId: "qa", status: "active", title: "QA", createdAt: ts(R0 - 21 * D)},
    "listings/f": {sellerId: "qaListing", status: "active", isTest: true, title: "Test listing", createdAt: ts(R0 - 21 * D)},
    "listings/g": {sellerId: "hiddenOnly", status: "hidden", hiddenReason: "awaiting_payouts", title: "Saved", createdAt: ts(R0 - 21 * D)},
    "listings/h": {sellerId: "soldOnly", status: "sold", title: "Sold", createdAt: ts(R0 - 21 * D)},
    "payoutReminders/readyHeld": {anchorMs: R0 - 3 * D, count: 1, sent: {1: {atMs: R0 - 3 * D}}},
  };
  const f = fakeFirestore(seed);
  const calls = {push: [], email: []};
  const deps = remDeps(f, calls);
  const readySeen = [];
  const sum = await pr.runReminderSweep({deps, nowMs: R0, isTestUid: async (uid) => uid === "qa",
    onSellerReady: async (uid) => { readySeen.push(uid); await pr.cancelReminders(uid, "charges-enabled", deps); return {published: 1}; }});
  const got = Object.fromEntries(calls.push.map((p) => [p.uid, p.title]));
  // no epoch: the 3-week-old listing's seller is at reminder 4, the new one at reminder 1
  assert.deepEqual(Object.keys(got).sort(), ["fresh", "hiddenOnly", "old"]);
  assert.equal(got.old, "Last reminder: set up payouts for your Old Putter");
  assert.equal(got.fresh, "Your New Wedge is live");
  assert.deepEqual([sum.unready, sum.sent, sum.testSkipped, sum.readyHandled, sum.published], [4, 3, 1, 1, 1]);
  assert.deepEqual(readySeen, ["readyHeld"]);
  assert.ok(f.store.get("payoutReminders/readyHeld").cancelledAtMs, "a ready seller's reminders are cancelled");
  for (const uid of ["ready", "qa", "qaListing", "soldOnly"]) assert.equal(f.store.has("payoutReminders/" + uid), false, uid);
  // with the epoch set, the same old seller starts at reminder 1 and the copy names the hide date
  const g = fakeFirestore({...seed, "config/listFirst": {clockEpochMs: R0 - H}});
  const c2 = {push: [], email: []};
  await pr.runReminderSweep({deps: remDeps(g, c2), nowMs: R0, isTestUid: async (uid) => uid === "qa"});
  assert.equal(c2.push.find((p) => p.uid === "old").title, "Your Old Putter is live");
  assert.equal(g.store.get("payoutReminders/old").anchorMs, R0 - H);
  // a second run 30 minutes later sends nothing and reads no seller's listings again
  const before = c2.push.length;
  const again = await pr.runReminderSweep({deps: remDeps(g, c2), nowMs: R0 + H / 2, isTestUid: async (uid) => uid === "qa"});
  assert.equal(c2.push.length, before);
  assert.equal(again.sent, 0);
  assert.equal(again.notDue, 3);
});

test("reminders: a seller who turns ready is cancelled and never sent to, by either producer", async () => {
  const f = fakeFirestore({"users/s1": {stripeChargesEnabled: true}, "payoutReminders/s1": {anchorMs: R0 - 2 * D, count: 1, sent: {1: {atMs: R0 - 2 * D}}},
    "listings/L1": {sellerId: "s1", status: "active", title: "Polo", createdAt: ts(R0 - 2 * D)}});
  const calls = {push: [], email: []};
  const r = await pr.runReminderForSeller("s1", {deps: remDeps(f, calls), nowMs: R0});
  assert.deepEqual([r.sent, r.reason], [false, "charges-enabled"]);
  const log = f.store.get("payoutReminders/s1");
  assert.deepEqual([!!log.cancelledAtMs, log.cancelReason], [true, "charges-enabled"]);
  // unready again later: a cancelled log never restarts
  f.store.set("users/s1", {});
  assert.equal((await pr.runReminderForSeller("s1", {deps: remDeps(f, calls), nowMs: R0 + 5 * D})).reason, "cancelled");
  const sum = await pr.runReminderSweep({deps: remDeps(f, calls), nowMs: R0 + 5 * D});
  assert.equal(sum.sent, 0);
  assert.equal(calls.push.length + calls.email.length, 0);
  assert.match(src("listFirst.js"), /runReminderSweep\(\{[\s\S]{0,300}onSellerReady: onSellerChargesReady,[\s\S]{0,200}isTestUid: \(uid\) => tl\.isTestUid\(uid, tctx\),/);
});

// 2026-12-23: the live scan stopped at 2,000 listings; with 4,000+ live, sellers past that were never looked at.
test("reminders: the sweep pages through every live listing, past the first 2,000", async () => {
  const seed = {"users/big": {stripeChargesEnabled: true}, "users/late": {}};
  for (let i = 0; i < pr.SWEEP_SCAN_LIMIT * 2 + 5; i++) {
    seed["listings/a" + String(i).padStart(5, "0")] = {sellerId: "big", status: "active", title: "Shop item", createdAt: ts(R0 - D)};
  }
  seed["listings/zzz"] = {sellerId: "late", status: "active", title: "Late Driver", createdAt: ts(R0 - H)}; // last in id order
  const f = fakeFirestore(seed);
  const calls = {push: [], email: []};
  const sum = await pr.runReminderSweep({deps: remDeps(f, calls), nowMs: R0});
  assert.equal(sum.scanned, pr.SWEEP_SCAN_LIMIT * 2 + 6, "every live listing was read");
  assert.deepEqual([sum.sellers, sum.unready, sum.sent], [2, 1, 1], "the seller past the old limit is found and reminded");
  assert.equal(calls.push[0].uid, "late");
});

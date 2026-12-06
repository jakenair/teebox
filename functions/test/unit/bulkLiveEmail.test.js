"use strict";
// Bulk-upload "listings are live" email + Resend rate-limit retry (2026-12-05).
// On 2026-12-04 a 30-row CSV upload sent one email per listing on the same
// per-seller-per-minute Resend key; Resend refused 35 of 37. Now:
//   (a) a bulk upload sends ONE summary email and no per-listing email
//   (b) a single listing (Sell form, or the seller API) is emailed as before
//   (c) only a rate-limit answer is retried, with backoff; nothing else is
// Everything runs on the in-memory database; `resend` is a recorder, nothing
// is sent.
const {test, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const admin = require("firebase-admin");
const {fakeFirestore, Timestamp, FieldValue} = require("./helpers/fakeFirestore");
const FN = path.join(__dirname, "..", "..");

process.env.RESEND_API_KEY = "re_stub_not_a_key";
let answers = [];
const calls = [];
const resendPath = require.resolve("resend", {paths: [FN]});
require.cache[resendPath] = {id: resendPath, filename: resendPath, loaded: true, exports: {
  Resend: class {
    constructor() {
      this.emails = {send: async (payload, options) => {
        calls.push({payload, options});
        const a = answers.shift();
        if (a instanceof Error) throw a;
        return a || {data: {id: "re_" + calls.length}, error: null};
      }};
    }
  },
}};
const pushPath = path.join(FN, "lib", "push.js");
require.cache[pushPath] = {id: pushPath, filename: pushPath, loaded: true, exports: {sendPush: async () => ({sent: 1})}};

const email = require(path.join(FN, "lib/email"));
const B = require(path.join(FN, "lib/bulkUploadCore"));
const S = require(path.join(FN, "lib/bulkLiveSummary"));
const BL = require(path.join(FN, "bulkListings"));
const SE = require(path.join(FN, "securityEmailTriggers"));

const waits = [];
email.__setSleepForTests(async (ms) => { waits.push(ms); });
// The 12 s moderation settle in both triggers runs instantly here.
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, _ms, ...a) => realSetTimeout(fn, 0, ...a);

beforeEach(() => { calls.length = 0; answers = []; waits.length = 0; });

function useFake(f) {
  Object.defineProperty(admin, "firestore", {configurable: true, value: Object.assign(() => f.db, {FieldValue, Timestamp})});
  Object.defineProperty(admin, "auth", {configurable: true, value: () => ({
    getUser: async (uid) => ({uid, email: `delivered+${uid}@resend.dev`, emailVerified: true}),
  })});
}
const SELLER = {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true};
const row = (rowNumber, over) => ({rowNumber, photoUrls: ["https://cdn.example.com/a.jpg"], photoFiles: 0, input: {
  title: `Callaway Apex Polo ${rowNumber}`, brand: "Callaway", category: "apparel", condition: "Good", price: "35",
  specs: {apparelType: "Polo", size: "L"}, ...over}});
const PHOTO = (uid, id, i) => "https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/" +
  encodeURIComponent(`listings/${uid}/${id}/${i}.jpg`) + "?alt=media";
const coreDeps = (f) => ({db: f.db, auth: {getUser: async () => ({emailVerified: true})}, FieldValue, Timestamp,
  scan: async () => false, importPhoto: async ({listingId, index}) => PHOTO("u1", listingId, index)});
const created = (f, id) => SE.onListingLive.run({params: {listingId: id},
  data: {data: () => f.store.get("listings/" + id), ref: f.db.doc("listings/" + id)}});
const uploadChanged = (f, id, before) => BL.onBulkUploadLive.run({params: {uploadId: id},
  data: {before: {data: () => before}, after: {data: () => f.store.get("bulkUploads/" + id)}}});
const UP = "upload_abcdefghijkl";

// ── (a) bulk upload → one summary ─────────────────────────────────────────
test("(a) bulk upload of 12 listings (+1 bad row) sends ONE summary email and no per-listing email", async () => {
  const f = fakeFirestore({"users/u1": {...SELLER}});
  useFake(f);
  const rows = [...Array(12)].map((_, i) => row(i + 1));
  rows.push(row(13, {price: "2"})); // fails validation
  const batch1 = await B.processBatch(coreDeps(f), {uid: "u1", uploadId: UP, rowsTotal: 13, fileName: "inv.csv", rows: rows.slice(0, 10)});
  // Mid-upload: the doc changes but not every row has an outcome → nothing.
  assert.equal(await uploadChanged(f, UP, {}), undefined);
  const batch2 = await B.processBatch(coreDeps(f), {uid: "u1", uploadId: UP, rowsTotal: 13, fileName: "inv.csv", rows: rows.slice(10)});
  const ids = [...batch1.results, ...batch2.results].filter((r) => r.status === "created").map((r) => r.listingId);
  assert.equal(ids.length, 12);
  for (const id of ids) {
    const r = await created(f, id);
    assert.deepEqual(r, {skipped: true, reason: "bulk-upload"});
    assert.ok(f.store.get("listings/" + id).listingLiveEmailedAt, "stamped, so a retry stays quiet");
  }
  assert.equal(calls.length, 0, "no per-listing email");

  const before = {...f.store.get("bulkUploads/" + UP)};
  // Two update events land at once (counter write + another batch): still one email.
  const [r1, r2] = await Promise.all([uploadChanged(f, UP, before), uploadChanged(f, UP, before)]);
  assert.equal(calls.length, 1, "exactly one summary email");
  assert.deepEqual([r1, r2].filter(Boolean).filter((r) => r.state === "sent"), [{state: "sent", count: 12}]);
  const {payload, options} = calls[0];
  assert.equal(payload.to, "delivered+u1@resend.dev");
  assert.equal(payload.subject, "12 listings are live on TeeBox");
  assert.match(payload.html, /12 listings are live/);
  assert.match(payload.html, /https:\/\/teeboxmarket\.com\/seller\/u1/);
  assert.deepEqual(options, {idempotencyKey: `bulk_live_${UP}`});
  assert.deepEqual(payload.tags, [{name: "category", value: "transactional"}, {name: "template", value: "BulkListingsLive"}]);
  assert.equal(f.store.get("bulkUploads/" + UP).liveSummary.state, "sent");

  // A later update of the same upload (e.g. a retried batch) sends nothing more.
  await uploadChanged(f, UP, before);
  assert.equal(calls.length, 1);
});

test("(a) the summary counts only listings still live: moderation-removed and taken-down rows are left out", async () => {
  const f = fakeFirestore({"users/u1": {...SELLER}});
  useFake(f);
  const r = await B.processBatch(coreDeps(f), {uid: "u1", uploadId: UP, rowsTotal: 4, rows: [row(1), row(2), row(3), row(4)]});
  const ids = r.results.map((x) => x.listingId);
  f.store.delete("listings/" + ids[0]); // moderateListingOnCreate held + deleted it
  f.store.set("listings/" + ids[1], {...f.store.get("listings/" + ids[1]), status: "hidden", hiddenReason: "photos_missing"});
  await uploadChanged(f, UP, {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.subject, "2 listings are live on TeeBox");
});

test("(a) a seller who can't take payment gets no summary (payout reminders cover them, unchanged)", async () => {
  const f = fakeFirestore({"users/u1": {...SELLER}});
  useFake(f);
  await B.processBatch(coreDeps(f), {uid: "u1", uploadId: UP, rowsTotal: 2, rows: [row(1), row(2)]});
  f.store.set("users/u1", {...SELLER, stripeChargesEnabled: false});
  const r = await uploadChanged(f, UP, {});
  assert.deepEqual(r, {state: "skipped", reason: "payouts-not-ready"});
  assert.equal(calls.length, 0);
});

test("(a) a rejected (held then declined) upload sends no summary", async () => {
  assert.equal(S.shouldSummarize({rowsTotal: 2, created: 2, status: "rejected"}), false);
  assert.equal(S.shouldSummarize({rowsTotal: 2, created: 0, failed: 2, status: "open"}), false);
  assert.equal(S.shouldSummarize({rowsTotal: 3, created: 2, status: "open"}), false);
  assert.equal(S.shouldSummarize({rowsTotal: 3, created: 2, held: 1, status: "held"}), true);
  assert.equal(S.shouldSummarize({rowsTotal: 2, created: 2, status: "open", liveSummary: {state: "sent"}}), false);
});

// ── (b) single listing → unchanged ────────────────────────────────────────
for (const [label, extra] of [["Sell form (no source)", {}], ["seller API (source api)", {source: "api"}]]) {
  test(`(b) a single ${label} listing still gets its own "your listing is live" email`, async () => {
    const l = {sellerId: "u1", title: "Titleist TSR3 Driver", ask: 320, cat: "apparel", status: "active", ...extra};
    const f = fakeFirestore({"users/u1": {...SELLER}, "listings/L9": l});
    useFake(f);
    await created(f, "L9");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].payload.subject, 'Your listing "Titleist TSR3 Driver" is live');
    // 6(ii) 2026-12-05: keyed on the listing id, not seller + minute.
    assert.deepEqual(calls[0].options, {idempotencyKey: "listing-live-L9"});
    assert.equal(calls[0].payload.headers["X-Entity-Ref-ID"], "listing-live-L9");
    assert.deepEqual(calls[0].payload.tags, [{name: "category", value: "transactional"}, {name: "template", value: "ListingLive"}]);
  });
}

test("(b) two Sell-form listings from one seller in the same minute each send once; a retry of either is not a second send", async () => {
  const l = (t) => ({sellerId: "u1", title: t, ask: 100, cat: "apparel", status: "active"});
  const f = fakeFirestore({"users/u1": {...SELLER}, "listings/LA": l("Polo A"), "listings/LB": l("Polo B")});
  useFake(f);
  await created(f, "LA");
  await created(f, "LB");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.options.idempotencyKey), ["listing-live-LA", "listing-live-LB"]);
  // Trigger retry for LA: the listingLiveEmailedAt stamp stops it before Resend.
  await created(f, "LA");
  assert.equal(calls.length, 2);
});

// ── (c) rate-limit retry ───────────────────────────────────────────────────
const RATE = {data: null, error: {name: "rate_limit_exceeded", statusCode: 429, message: "Too many requests"}, headers: {}};
const send = () => email.sendEmail({to: "delivered@resend.dev", subject: "Hi", html: "<p>x</p>", template: "T", uid: "u1",
  idempotencyKey: "k1"});

test("(c) a 429 is retried with backoff, same payload and key, then succeeds", async () => {
  useFake(fakeFirestore({}));
  answers = [RATE, {...RATE, headers: {"retry-after": "2"}}];
  const r = await send();
  assert.deepEqual(r, {sent: true, id: "re_3"});
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.deepEqual(c.payload, calls[0].payload);
    assert.deepEqual(c.options, {idempotencyKey: "k1"});
  }
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 250 && waits[0] <= 500, `first wait ${waits[0]}`);
  assert.ok(waits[1] >= 2000, `Retry-After honoured: ${waits[1]}`);
});

test("(c) a 429 with no name (plain HTTP 429) is retried; gives up after 3 retries", async () => {
  useFake(fakeFirestore({}));
  const plain = {data: null, error: {name: "application_error", statusCode: 429, message: "slow down"}};
  answers = [plain, plain, plain, plain, plain];
  const r = await send();
  assert.equal(calls.length, 4);
  assert.deepEqual(r, {sent: false, error: "slow down"});
  assert.equal(waits.length, 3);
  assert.ok(waits[1] > waits[0] / 2 && waits[2] >= 1000, `exponential: ${waits}`);
});

for (const [label, answer] of [
  ["idempotency conflict", {data: null, error: {name: "invalid_idempotent_request", statusCode: 409,
    message: "This idempotency key has been used with this HTTP method and endpoint within the last 24 hours, but the request body was modified"}}],
  ["concurrent idempotent request", {data: null, error: {name: "concurrent_idempotent_requests", statusCode: 409, message: "busy"}}],
  ["validation error", {data: null, error: {name: "validation_error", statusCode: 422, message: "bad to"}}],
  ["daily quota (429, but waiting can't help)", {data: null, error: {name: "daily_quota_exceeded", statusCode: 429, message: "quota"}}],
  ["server error", {data: null, error: {name: "application_error", statusCode: 500, message: "oops"}}],
  ["thrown network error", new Error("socket hang up")],
]) {
  test(`(c) ${label} is NOT retried`, async () => {
    useFake(fakeFirestore({}));
    answers = [answer, {data: {id: "never"}, error: null}];
    const r = await send();
    assert.equal(calls.length, 1);
    assert.equal(r.sent, false);
    assert.equal(waits.length, 0);
  });
}

test("(c) isRateLimitError / rateLimitDelayMs", () => {
  assert.equal(email.isRateLimitError({name: "rate_limit_exceeded"}), true);
  assert.equal(email.isRateLimitError({statusCode: 429}), true);
  assert.equal(email.isRateLimitError({name: "monthly_quota_exceeded", statusCode: 429}), false);
  assert.equal(email.isRateLimitError(null), false);
  assert.equal(email.rateLimitDelayMs(0, undefined, () => 0), 250);
  assert.equal(email.rateLimitDelayMs(0, undefined, () => 1), 500);
  assert.equal(email.rateLimitDelayMs(2, undefined, () => 1), 2000);
  assert.equal(email.rateLimitDelayMs(9, undefined, () => 1), 8000, "capped");
  assert.equal(email.rateLimitDelayMs(0, "3", () => 0), 3000, "Retry-After seconds");
  assert.equal(email.rateLimitDelayMs(0, "60", () => 0), 8000, "Retry-After capped");
});

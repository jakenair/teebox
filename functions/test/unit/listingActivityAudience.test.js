// functions/test/unit/listingActivityAudience.test.js
// Heating-up EMAIL audience: marketing opt-in AND active (Firebase Auth
// lastRefreshTime / lastSignInTime) within ACTIVITY_AUDIENCE_DAYS, plus the
// one-click unsubscribe every such email must carry. sendEmail runs for real
// against a stubbed Resend client and an in-memory Firestore. Run: npm test
"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || "demo-teebox";
process.env.RESEND_API_KEY = "re_test_stub";
process.env.UNSUBSCRIBE_HMAC_SECRET = "unit-test-secret";

// ── Resend stub: capture what would be sent ──
const sends = [];
const resendPath = require.resolve("resend");
require.cache[resendPath] = {id: resendPath, filename: resendPath, loaded: true,
  exports: {Resend: class {
    constructor() {
      this.emails = {send: async (payload) => { sends.push(payload); return {data: {id: "stub"}}; }};
    }
  }}};

// ── firebase-admin Firestore stub (preflight reads users/ + emailSuppressions/) ──
const admin = require("firebase-admin");
const docs = new Map();
const fakeFs = {
  collection: (c) => ({
    doc: (id) => ({get: async () => ({exists: docs.has(`${c}/${id}`), data: () => docs.get(`${c}/${id}`)})}),
    add: async () => ({}),
  }),
};
const realFirestore = admin.firestore;
// firestore is a prototype getter on the admin namespace; shadow it with an
// own property (this process only — node:test runs each file separately).
Object.defineProperty(admin, "firestore", {configurable: true,
  value: Object.assign(() => fakeFs, {FieldValue: {serverTimestamp: () => null},
    Timestamp: realFirestore && realFirestore.Timestamp})});

const core = require("../../lib/listingInterestCore");
const email = require("../../lib/email");
const {buildHeatEmail} = require("../../listingInterest").__test;

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-06T18:00:00Z");
const ago = (days) => new Date(NOW - days * DAY).toUTCString(); // Auth metadata format
const optedIn = {marketingConsent: {granted: true}};
const authUser = (uid, {refreshDaysAgo = null, signInDaysAgo = 200} = {}) => ({
  uid, email: `${uid}@example.com`,
  metadata: {
    lastSignInTime: signInDaysAgo == null ? undefined : ago(signInDaysAgo),
    lastRefreshTime: refreshDaysAgo == null ? null : ago(refreshDaysAgo),
  },
});
const FakeTpl = Object.assign(() => null, {subject: () => "3 golfers are watching Driver"});
const tplListing = {id: "L1", title: "Driver", priceCents: 24900};
const plan = (uid, au, userDoc) => buildHeatEmail({
  uid, authUser: au, userDoc, Tpl: FakeTpl, tplListing,
  counts: {watchers: 3, views: null}, dayKey: "2026-11-06", nowMs: NOW,
});

test("audience constant is 90 days", () => {
  assert.equal(core.ACTIVITY_AUDIENCE_DAYS, 90);
});

test("activity signal: later of Auth lastRefreshTime and lastSignInTime", () => {
  assert.equal(core.lastActiveMs(authUser("a", {refreshDaysAgo: 3, signInDaysAgo: 200})), Date.parse(ago(3)));
  assert.equal(core.lastActiveMs(authUser("a", {refreshDaysAgo: null, signInDaysAgo: 10})), Date.parse(ago(10)));
  assert.equal(core.lastActiveMs({metadata: {}}), 0);
  assert.equal(core.lastActiveMs(null), 0);
});

test("audience decision: opted-in + active passes; inactive 91d, no consent, opted out, no signal fail", () => {
  const d = (au, doc) => core.activityAudienceDecision({authUser: au, userDoc: doc, nowMs: NOW});
  assert.equal(d(authUser("a", {refreshDaysAgo: 2}), optedIn).allowed, true);
  assert.equal(d(authUser("a", {refreshDaysAgo: 90}), optedIn).allowed, true, "exactly 90 days is still in");
  assert.equal(d(authUser("a", {refreshDaysAgo: 91, signInDaysAgo: 120}), optedIn).why, "inactive");
  assert.equal(d(authUser("a", {refreshDaysAgo: 2}), {}).why, "no-marketing-consent");
  assert.equal(d(authUser("a", {refreshDaysAgo: 2}), {marketingConsent: {granted: false}}).why, "no-marketing-consent");
  assert.equal(d(authUser("a", {refreshDaysAgo: 2}), null).why, "no-marketing-consent");
  assert.equal(d(authUser("a", {refreshDaysAgo: 2}),
      {...optedIn, emailPrefs: {listingActivity: false}}).why, "opted-out");
  assert.equal(d(null, optedIn).why, "no-auth-user");
  assert.equal(d({metadata: {}}, optedIn).why, "no-activity-signal");
});

test("opted-in + active watcher: email built and sent with one-click unsubscribe headers", async () => {
  sends.length = 0;
  docs.clear();
  docs.set("users/active1", optedIn);
  const p = await plan("active1", authUser("active1", {refreshDaysAgo: 5}), optedIn);
  assert.ok(p.email, `expected an email, got ${p.why}`);
  assert.equal(p.email.category, email.CATEGORIES.LISTING_ACTIVITY);
  assert.equal(p.email.uid, "active1");
  assert.equal(p.email.to, "active1@example.com");

  const res = await email.sendEmail({...p.email, react: null, html: "<p>hi</p>", text: "hi"});
  assert.equal(res.sent, true, JSON.stringify(res));
  assert.equal(sends.length, 1);
  const h = sends[0].headers;
  assert.match(h["List-Unsubscribe"], /^<https:\/\/teeboxmarket\.com\/unsubscribe\.html\?t=[^>]+>, <mailto:unsubscribe@mail\.teeboxmarket\.com\?subject=unsubscribe-listingActivity>$/);
  assert.equal(h["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  const token = h["List-Unsubscribe"].match(/\?t=([^>]+)>/)[1];
  assert.deepEqual(email.verifyUnsubscribeToken(token), {ok: true, uid: "active1", category: "listingActivity"});
  assert.match(sends[0].from, /hello@mail\.teeboxmarket\.com/, "marketing sending identity");
});

test("opted-in but inactive 91 days: no email (in-app only), nothing sent", async () => {
  sends.length = 0;
  const p = await plan("idle1", authUser("idle1", {refreshDaysAgo: 91, signInDaysAgo: 300}), optedIn);
  assert.equal(p.email, null);
  assert.equal(p.why, "inactive");
  assert.equal(sends.length, 0);
});

test("active but not opted in: no email", async () => {
  const p = await plan("nocon1", authUser("nocon1", {refreshDaysAgo: 1}), {});
  assert.equal(p.email, null);
  assert.equal(p.why, "no-marketing-consent");
});

test("sendEmail still enforces consent itself for listingActivity", async () => {
  sends.length = 0;
  docs.clear();
  docs.set("users/nocon2", {});
  const res = await email.sendEmail({to: "x@example.com", subject: "s", html: "<p>x</p>",
    category: "listingActivity", uid: "nocon2", template: "InterestHeatingUp"});
  assert.equal(res.skipped, true);
  assert.equal(res.reason, "no-marketing-consent");
  assert.equal(sends.length, 0);
});

test("unsubscribeHeaders: marketing with uid gets both headers; transactional or no uid gets none", () => {
  const h = email.unsubscribeHeaders({uid: "u1", category: "listingActivity"});
  assert.ok(h["List-Unsubscribe"].includes("unsubscribe.html?t="));
  assert.equal(h["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.deepEqual(email.unsubscribeHeaders({uid: "u1", category: "transactional"}), {});
  assert.deepEqual(email.unsubscribeHeaders({uid: null, category: "listingActivity"}), {});
});

const built = path.join(__dirname, "..", "..", "emails-build", "lifecycle", "InterestHeatingUp.js");
test("InterestHeatingUp footer carries the signed one-click unsubscribe link",
    {skip: !fs.existsSync(built) && "run `npm run build:emails` first"},
    async () => {
      const Tpl = require(built);
      const {render} = require("@react-email/render");
      const html = await render(Tpl({user: {uid: "active1"}, listing: tplListing, counts: {watchers: 3}}));
      const m = html.match(/href="https:\/\/teeboxmarket\.com\/unsubscribe\.html\?t=([^"]+)"/);
      assert.ok(m, "footer unsubscribe link present");
      assert.deepEqual(email.verifyUnsubscribeToken(m[1]), {ok: true, uid: "active1", category: "listingActivity"});
    });

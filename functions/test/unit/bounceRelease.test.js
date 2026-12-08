"use strict";
// Bounce-fix release (2026-12-07):
//   (a) the suppression list now applies to order, welcome, payout and digest
//       email; an unreachable order recipient gets ONE ops alert per order +
//       role and counts as settled in the order-email retry state
//   (b) a domain that can't receive mail (DNS) is skipped; unknown = send
//   (d) digests go only to email-verified, active accounts
// In-memory database; `resend` and opsAlert are recorders; DNS is a fake.
// Addresses are built at runtime on the reserved .test domain.
const {test, beforeEach} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const admin = require("firebase-admin");
const {fakeFirestore, Timestamp, FieldValue} = require("./helpers/fakeFirestore");
const FN = path.join(__dirname, "..", "..");

const addr = (name) => name + "@" + "example.test";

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
const alerts = [];
const opsPath = path.join(FN, "opsAlert.js");
const {defineSecret} = require("firebase-functions/params");
require.cache[opsPath] = {id: opsPath, filename: opsPath, loaded: true, exports: {
  OPS_ALERT_WEBHOOK: defineSecret("SMOKE_ALERT_WEBHOOK"),
  opsAlert: async (severity, title, details) => { alerts.push({severity, title, details}); },
}};

const email = require(path.join(FN, "lib/email"));
const {addrKey} = require(path.join(FN, "lib/bounceHandling"));
const R = require(path.join(FN, "lib/orderEmailRetry"));
const ED = require(path.join(FN, "lib/emailDomain"));
const DR = require(path.join(FN, "lib/digestRecipients"));
const ET = require(path.join(FN, "emailTriggers"));
const DD = require(path.join(FN, "dailyDigest"));
email.__setSleepForTests(async () => {});

let authUsers = {};
function useFake(f) {
  Object.defineProperty(admin, "firestore", {configurable: true, value: Object.assign(() => f.db, {FieldValue, Timestamp})});
  Object.defineProperty(admin, "auth", {configurable: true, value: () => ({
    getUser: async (uid) => {
      if (!authUsers[uid]) { const e = new Error("no user"); e.code = "auth/user-not-found"; throw e; }
      return {uid, emailVerified: true, disabled: false, ...authUsers[uid]};
    },
    getUserByEmail: async (e) => {
      const hit = Object.entries(authUsers).find(([, u]) => u.email === e);
      if (!hit) { const x = new Error("no user"); x.code = "auth/user-not-found"; throw x; }
      return {uid: hit[0], emailVerified: true, disabled: false, ...hit[1]};
    },
    generateEmailVerificationLink: async () => "https://teebox-market.firebaseapp.com/__/auth/action?oobCode=x",
  })});
}
beforeEach(() => { calls.length = 0; answers = []; alerts.length = 0; authUsers = {}; email.__setDomainCheckForTests(null); });

const suppressAddr = (a) => ({[`emailSuppressions/${addrKey(a)}`]: {email: a, reason: "hard-bounce"}});
const sends = (f) => f.list("emailSends").map((p) => f.store.get(p));

// ── (a) suppression per email kind ─────────────────────────────────────────
for (const template of [...email.SUPPRESSION_ENFORCED_TEMPLATES]) {
  test(`(a) ${template}: a suppressed address is skipped, nothing reaches Resend`, async () => {
    const to = addr("bounced");
    const f = fakeFirestore(suppressAddr(to));
    useFake(f);
    const r = await email.sendEmail({to, subject: "Hi", html: "<p>x</p>", template, uid: "u1",
      category: template === "WeeklyDigest" ? "weeklyDigest" : "transactional"});
    assert.equal(r.skipped, true);
    assert.equal(r.reason, "suppressed");
    assert.equal(calls.length, 0);
    assert.equal(sends(f)[0].status, "skipped-suppressed");
  });
}

test("(a) the same templates still send to an address that is not suppressed", async () => {
  const f = fakeFirestore(suppressAddr(addr("someone-else")));
  useFake(f);
  for (const template of ["OrderPlacedBuyer", "SignupWelcome", "FundsReleased", "PayoutFailed", "DailyDigest"]) {
    const r = await email.sendEmail({to: addr("fine"), subject: "Hi", html: "<p>x</p>", template, uid: "u1"});
    assert.equal(r.sent, true, template);
  }
  assert.equal(calls.length, 5);
});

test("(c) new-message notification: suppressed address skipped via the notify seam; unverified recipient still gets it", async () => {
  const notify = require(path.join(FN, "lib/notify")).notify;
  const bounced = addr("msg-bounced");
  const f = fakeFirestore({...suppressAddr(bounced), "users/u2": {emailVerified: false}});
  useFake(f);
  authUsers = {u2: {email: addr("msg-unverified"), emailVerified: false}};
  const msg = (to, uid) => ({recipientUid: uid, email: {to, subject: "New message from S", html: "<p>x</p>",
    category: "transactional", uid, template: "NewMessageDigest"}});
  const a = await notify(msg(bounced, "u1"));
  assert.equal(a.email.reason, "suppressed");
  assert.equal(calls.length, 0);
  const b = await notify(msg(addr("msg-unverified"), "u2"));
  assert.equal(b.email.sent, true, "no verification gate");
  assert.equal(calls.length, 1);
  assert.deepEqual(sends(f).map((x) => x.status).sort(), ["sent", "skipped-suppressed"]);
});

test("(a) security mail (not in the set) still bypasses the list", async () => {
  const to = addr("bounced");
  useFake(fakeFirestore(suppressAddr(to)));
  for (const template of ["PasswordReset", "EmailVerification", "TwoFactorCode"]) {
    const r = await email.sendEmail({to, subject: "Hi", html: "<p>x</p>", template, uid: "u1"});
    assert.equal(r.sent, true, template);
  }
});

test("(a) payout setup reminders (own category) were and still are gated", async () => {
  const to = addr("bounced");
  useFake(fakeFirestore(suppressAddr(to)));
  const r = await email.sendEmail({to, subject: "Hi", html: "<p>x</p>", template: "PayoutSetupReminder", uid: "u1",
    category: "payoutReminders"});
  assert.equal(r.reason, "suppressed");
});

test("(a) uid suppression counts only for the address it was written for", async () => {
  const old = addr("old"); const now = addr("new");
  useFake(fakeFirestore({"emailSuppressions/u1": {uid: "u1", email: old, reason: "hard-bounce"}}));
  const a = await email.sendEmail({to: now, subject: "Hi", html: "<p>x</p>", template: "OrderPlacedBuyer", uid: "u1"});
  assert.equal(a.sent, true, "changed address is not cut off");
  const b = await email.sendEmail({to: old.toUpperCase(), subject: "Hi", html: "<p>x</p>", template: "OrderPlacedBuyer", uid: "u1"});
  assert.equal(b.reason, "suppressed");
  useFake(fakeFirestore({"emailSuppressions/u1": {uid: "u1", reason: "complaint"}}));
  const c = await email.sendEmail({to: now, subject: "Hi", html: "<p>x</p>", template: "SignupWelcome", uid: "u1"});
  assert.equal(c.reason, "suppressed", "uid doc with no address recorded suppresses");
});

test("(a) explicit enforceSuppression overrides the template set", async () => {
  const to = addr("bounced");
  useFake(fakeFirestore(suppressAddr(to)));
  const r = await email.sendEmail({to, subject: "Hi", html: "<p>x</p>", template: "OrderPlacedBuyer", enforceSuppression: false});
  assert.equal(r.sent, true);
  const s = await email.sendEmail({to, subject: "Hi", html: "<p>x</p>", template: "Anything", enforceSuppression: true});
  assert.equal(s.reason, "suppressed");
});

test("(a) a read error on the list fails open", async () => {
  const to = addr("x");
  const f = fakeFirestore({});
  useFake(f);
  f.db.collection = () => { throw new Error("UNAVAILABLE"); };
  assert.equal(await email.onSuppressionList({uid: "u1", to}), false);
});

// ── (a) order-placed: alert once per role, settled retry state ─────────────
const B = "buyer1"; const S = "seller1";
function orderWorld(extra = {}) {
  authUsers = {[B]: {email: addr("buyer1")}, [S]: {email: addr("seller1")}};
  return fakeFirestore({
    [`users/${B}`]: {displayName: "Pat Buyer"},
    [`users/${S}`]: {displayName: "Sam Seller"},
    "listings/L1": {sellerId: S, title: "Scotty Cameron Newport 2", ask: 245, status: "sold"},
    "orders/O1": {buyerId: B, sellerId: S, listingId: "L1", amount: 245, amountCents: 26200, fulfillmentStatus: "awaiting_seller_shipment"},
    ...extra,
  });
}
const placed = (f, id = "O1") => ET.onOrderCreatedEmail.run({params: {orderId: id}, time: new Date().toISOString(),
  data: {data: () => f.store.get(`orders/${id}`)}});
const unreachable = () => alerts.filter((a) => /can't be emailed/.test(a.title));
const failedTwice = () => alerts.filter((a) => /failed twice/.test(a.title));

test("(a) suppressed buyer: seller still emailed, ONE alert (no address in it), state complete", async () => {
  const f = orderWorld(suppressAddr(addr("buyer1")));
  useFake(f);
  await placed(f);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload.to, addr("seller1"));
  assert.equal(unreachable().length, 1);
  const a = unreachable()[0];
  assert.equal(a.severity, "warn");
  assert.equal(a.details.orderId, "O1");
  assert.equal(a.details.role, "buyer");
  assert.equal(a.details.uid, B);
  assert.equal(a.details.address, "bu***@example.test");
  assert.ok(!JSON.stringify(a).includes(addr("buyer1")), "full address never in the alert");
  const st = f.store.get("orderEmailState/O1");
  assert.equal(st.complete, true);
  assert.deepEqual(st.done, {buyer: true, seller: true});
  assert.deepEqual(st.unreachableAlerted, {buyer: true});
  assert.equal(st.unreachable.buyer, "suppressed");
  // A replay of the event: complete, nothing sent, no second alert.
  await placed(f);
  assert.equal(calls.length, 1);
  assert.equal(unreachable().length, 1);
  assert.equal(failedTwice().length, 0);
});

test("(a) both suppressed: one alert per role, and later order emails don't re-alert", async () => {
  const f = orderWorld({...suppressAddr(addr("buyer1")), ...suppressAddr(addr("seller1"))});
  useFake(f);
  await placed(f);
  assert.equal(calls.length, 0);
  assert.deepEqual(unreachable().map((a) => a.details.role).sort(), ["buyer", "seller"]);
  const o1 = f.store.get("orders/O1");
  await ET.onOrderLabelEmail.run({params: {orderId: "O1"}, data: {before: {data: () => o1},
    after: {data: () => ({...o1, labelUrl: "https://shippo.example/l.pdf"})}}});
  await ET.onRefundEmail.run({params: {refundId: "R1"}, data: {data: () => ({orderId: "O1", amountCents: 100})}});
  await ET._shared.noteUnreachableOrderRecipient({orderId: "O1", role: "seller", uid: S, template: "X", reason: "suppressed", to: addr("seller1")});
  assert.equal(calls.length, 0);
  assert.equal(unreachable().length, 2, "still one per role");
  assert.equal(f.store.get("orderEmailState/O1").complete, true);
});

test("(a) suppressed buyer + seller send failing twice: buyer settled at once, 'failed twice' names only the seller", async () => {
  const f = orderWorld(suppressAddr(addr("buyer1")));
  useFake(f);
  const err = {data: null, error: {name: "application_error", statusCode: 500, message: "oops"}};
  answers = [err];
  await assert.rejects(placed(f), /not sent to seller/);
  let st = f.store.get("orderEmailState/O1");
  assert.deepEqual(st.done, {buyer: true});
  assert.equal(st.complete, false);
  answers = [err];
  await assert.rejects(placed(f), /not sent to seller/);
  assert.equal(failedTwice().length, 1);
  assert.deepEqual(failedTwice()[0].details.notSent, ["seller"]);
  answers = [];
  await placed(f);
  st = f.store.get("orderEmailState/O1");
  assert.equal(st.complete, true);
  assert.equal(unreachable().length, 1, "buyer alerted once across all attempts");
  assert.equal(failedTwice().length, 1);
  assert.equal(calls.filter((c) => c.payload.to === addr("buyer1")).length, 0);
});

test("(a) retry helper: a suppressed / undeliverable skip is settled, never a failure", () => {
  assert.equal(R.settled({skipped: true, reason: "suppressed"}), true);
  assert.equal(R.settled({skipped: true, reason: "undeliverable_domain"}), true);
  const fin = R.finishAttempt(2, false, []);
  assert.deepEqual(fin, {complete: true, alert: false, retry: false});
});

test("(b) order-placed to an undeliverable domain: skipped, settled, one alert with the domain reason", async () => {
  const f = orderWorld();
  useFake(f);
  email.__setDomainCheckForTests(async (a) => (a === addr("buyer1") ?
    {status: "undeliverable", why: "nxdomain"} : {status: "ok", why: "mx"}));
  await placed(f);
  assert.equal(calls.length, 1);
  assert.equal(unreachable().length, 1);
  assert.match(unreachable()[0].details.reason, /domain/);
  assert.equal(f.store.get("orderEmailState/O1").complete, true);
  assert.ok(sends(f).some((s) => s.status === "skipped-undeliverable_domain"));
});

// ── (b) send preflight domain check ────────────────────────────────────────
test("(b) sendEmail: undeliverable skips; unknown and ok send; a throwing check sends", async () => {
  useFake(fakeFirestore({}));
  const send = () => email.sendEmail({to: addr("x"), subject: "Hi", html: "<p>x</p>", template: "PasswordReset"});
  email.__setDomainCheckForTests(async () => ({status: "undeliverable", why: "no-mx-no-a"}));
  assert.deepEqual(await send(), {skipped: true, reason: "undeliverable_domain"});
  assert.equal(calls.length, 0);
  email.__setDomainCheckForTests(async () => ({status: "unknown", why: "mx-ETIMEOUT"}));
  assert.equal((await send()).sent, true);
  email.__setDomainCheckForTests(async () => ({status: "ok", why: "mx"}));
  assert.equal((await send()).sent, true);
  email.__setDomainCheckForTests(async () => { throw new Error("boom"); });
  assert.equal((await send()).sent, true);
});

// ── (b) MX lookup ──────────────────────────────────────────────────────────
const dnsErr = (code) => Object.assign(new Error(code), {code});
function fakeResolver(table) {
  const n = {mx: 0, a: 0, aaaa: 0};
  const run = (kind, d) => {
    n[kind]++;
    const v = (table[d] || {})[kind];
    if (v instanceof Error) return Promise.reject(v);
    if (v === undefined) return Promise.reject(dnsErr("ENODATA"));
    return Promise.resolve(v);
  };
  return {n, resolveMx: (d) => run("mx", d), resolve4: (d) => run("a", d), resolve6: (d) => run("aaaa", d)};
}
const DOMAINS = {
  "has-mx.org": {mx: [{exchange: "mx1.has-mx.org", priority: 10}]},
  "a-only.org": {a: ["192.0.2.1"]},
  "aaaa-only.org": {aaaa: ["2001:db8::1"]},
  "gone.org": {mx: dnsErr("ENOTFOUND")},
  "empty.org": {},
  "nullmx.org": {mx: [{exchange: "", priority: 0}]},
  "slow.org": {mx: dnsErr("ETIMEOUT")},
  "servfail.org": {mx: dnsErr("ESERVFAIL")},
  "a-slow.org": {a: dnsErr("ETIMEOUT")},
};

test("(b) MX lookup: MX / A / AAAA ok; NXDOMAIN, null MX, nothing = undeliverable; timeout/SERVFAIL = unknown", async () => {
  const res = fakeResolver(DOMAINS);
  const look = async (d) => (await ED.lookupDomain(d, res)).status;
  assert.equal(await look("has-mx.org"), "ok");
  assert.equal(await look("a-only.org"), "ok");
  assert.equal(await look("aaaa-only.org"), "ok");
  assert.equal(await look("gone.org"), "undeliverable");
  assert.equal(await look("empty.org"), "undeliverable");
  assert.equal(await look("nullmx.org"), "undeliverable");
  assert.equal(await look("slow.org"), "unknown");
  assert.equal(await look("servfail.org"), "unknown");
  assert.equal(await look("a-slow.org"), "unknown", "no MX and the A lookup timed out");
  assert.equal(await look("typo.test"), "undeliverable", "reserved TLD, no lookup");
  assert.equal(await look("nodot"), "undeliverable");
});

test("(b) known providers skip DNS; domainOf / maskEmail", async () => {
  const res = fakeResolver({});
  assert.equal((await ED.lookupDomain("gmail.com", res)).status, "ok");
  assert.equal(res.n.mx, 0);
  assert.equal(ED.domainOf(" Pat.Smith@Gmail.COM "), "gmail.com");
  assert.equal(ED.domainOf("no-at-sign"), "");
  assert.equal(ED.maskEmail(addr("patsmith")), "pa***@example.test");
  assert.equal(ED.maskEmail("p" + "@" + "x.test"), "p***@x.test");
});

test("(b) cache: one lookup per domain inside the TTL, again after it; unknown is cached briefly", async () => {
  let t = 1_000_000;
  const res = fakeResolver(DOMAINS);
  const c = ED.make({resolver: res, now: () => t});
  const a1 = await c.check("x" + "@" + "has-mx.org");
  const a2 = await c.check("y" + "@" + "HAS-MX.org");
  assert.equal(a1.cached, false);
  assert.equal(a2.cached, true);
  assert.equal(res.n.mx, 1);
  t += ED.TTL_MS.ok + 1;
  await c.check("z" + "@" + "has-mx.org");
  assert.equal(res.n.mx, 2);
  await c.check("x" + "@" + "slow.org");
  await c.check("x" + "@" + "slow.org");
  assert.equal(res.n.mx, 3, "unknown cached");
  t += ED.TTL_MS.unknown + 1;
  await c.check("x" + "@" + "slow.org");
  assert.equal(res.n.mx, 4, "unknown re-checked after its short TTL");
  assert.ok(ED.TTL_MS.unknown < ED.TTL_MS.undeliverable && ED.TTL_MS.undeliverable < ED.TTL_MS.ok);
});

test("(b) profileFlag: soft flag only on a definite answer", () => {
  assert.deepEqual(ED.profileFlag({status: "undeliverable", why: "nxdomain"}, "T"),
      {emailDomainOk: false, emailDomainWhy: "nxdomain", emailDomainCheckedAt: "T"});
  assert.deepEqual(ED.profileFlag({status: "ok", why: "mx"}, "T"), {emailDomainOk: true, emailDomainCheckedAt: "T"});
  assert.equal(ED.profileFlag({status: "unknown", why: "mx-ETIMEOUT"}, "T"), null);
});

// ── (d) digest recipients ──────────────────────────────────────────────────
const NOW = Date.UTC(2026, 11, 7);
const au = (over) => ({uid: "u1", email: addr("u1"), emailVerified: true, disabled: false, ...over});
test("(d) digestEligible: verified + active only", () => {
  const e = (a, d, o) => DR.digestEligible(a, d, NOW, o).why;
  assert.equal(e(au(), {}), "ok");
  assert.equal(e(null, {}), "no-account");
  assert.equal(e(au({disabled: true}), {}), "disabled");
  assert.equal(e(au({email: undefined}), {}), "no-email");
  assert.equal(e(au({emailVerified: false}), {}), "unverified");
  assert.equal(e(au(), {deleted: true}), "deleted");
  assert.equal(e(au(), {banned: true}), "banned");
  assert.equal(e(au(), {suspended: true}), "suspended");
  assert.equal(e(au(), {suspended: true, suspendedUntil: Timestamp.fromMillis(NOW - 1000)}), "ok", "suspension over");
  assert.equal(e(au(), {frozen: true}), "frozen");
  assert.equal(e(au(), {isTestAccount: true}), "test");
  assert.equal(e(au({uid: "qa_1"}), {}), "test");
  assert.equal(e(au(), {isTestAccount: true}, {allowTest: true}), "ok");
  assert.equal(e(au(), {emailDomainOk: false}), "undeliverable-domain");
  assert.deepEqual(DR.tally([{why: "ok"}, {why: "ok"}, {why: "test"}]), {ok: 2, test: 1});
});

test("(d) weekly digest: only verified, active, unsuppressed accounts get it", async () => {
  process.env.WEEKLY_DIGEST_ENABLED = "true";
  const consent = {emailPrefs: {weeklyDigest: true}, marketingConsent: {granted: true}};
  const ids = ["ok1", "unverified", "disabled", "banned", "testacct", "suppressed", "gone"];
  authUsers = Object.fromEntries(ids.filter((u) => u !== "gone").map((u) => [u, {email: addr(u),
    emailVerified: u !== "unverified", disabled: u === "disabled"}]));
  const f = fakeFirestore({
    ...Object.fromEntries(ids.map((u) => [`users/${u}`, {...consent,
      ...(u === "banned" ? {banned: true} : {}), ...(u === "testacct" ? {isTestAccount: true} : {})}])),
    ...suppressAddr(addr("suppressed")),
  });
  useFake(f);
  // the fake can't query a nested field: hand the scheduler every users doc
  const coll = f.db.collection.bind(f.db);
  f.db.collection = (c) => (c === "users" ? {...coll(c), where: () => coll(c)} : coll(c));
  try {
    await ET.weeklyDigestScheduler.run({});
  } finally {
    delete process.env.WEEKLY_DIGEST_ENABLED;
  }
  assert.deepEqual(calls.map((c) => c.payload.to), [addr("ok1")]);
  assert.ok(sends(f).some((s) => s.status === "skipped-suppressed"));
});

test("(d) daily digest: DIGEST_RECIPIENTS addresses without a verified, active account are left out", async () => {
  authUsers = {t1: {email: addr("team1")}, t2: {email: addr("team2"), emailVerified: false}, t3: {email: addr("team3")}};
  const f = fakeFirestore({"users/t3": {frozen: true}, "users/t1": {isTestAccount: true}});
  useFake(f);
  const r = await DD.filterRecipients([addr("team1"), addr("team2"), addr("team3"), addr("nobody")],
      {auth: admin.auth(), db: f.db, nowMs: NOW});
  assert.deepEqual(r.to, [addr("team1")], "team test flag allowed for the internal report");
  assert.deepEqual(r.dropped.map((d) => d.why), ["unverified", "frozen", "no-account"]);
  assert.ok(!JSON.stringify(r.dropped).includes(addr("team2")), "masked");
});

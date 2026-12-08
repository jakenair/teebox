// functions/test/unit/backfillSuppressions.test.js — the backfill applies the webhook's rules and exclusions.
// Fake addresses are built at runtime on the reserved .test TLD (or a named domain for domain rules).
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../../scripts/backfill-suppressions.cjs");

const at = (user, dom) => [user, dom].join("@");
const none = {userDoc: null, adminClaim: false, laterDelivered: 0};
const day = 864e5;
const NOW = 100 * day;

test("exclusions: QA, resend test inbox, own domain, staff, delivered since", () => {
  assert.equal(S.exclusion({email: at("x", "teeboxqa.dev")}, none), "qa-test");
  assert.equal(S.exclusion({email: at("x", "example.test"), uid: "qa_1"}, none), "qa-test");
  assert.equal(S.exclusion({email: at("x", "example.test")}, {...none, userDoc: {isTestAccount: true}}), "qa-test");
  assert.equal(S.exclusion({email: at("delivered+a", "resend.dev")}, none), "resend-test-inbox");
  assert.equal(S.exclusion({email: at("x", "teeboxmarket.com")}, none), "own-domain");
  assert.equal(S.exclusion({email: at("x", "mail.teeboxmarket.com")}, none), "own-domain");
  assert.equal(S.exclusion({email: at("x", "example.test")}, {...none, adminClaim: true}), "staff-admin");
  assert.equal(S.exclusion({email: at("x", "example.test")}, {...none, userDoc: {role: "staff"}}), "staff-admin");
  assert.equal(S.exclusion({email: at("x", "example.test")}, {...none, laterDelivered: 1}), "delivered-since");
  assert.equal(S.exclusion({email: at("x", "example.test")}, none), "");
});

test("decide: complaint and Permanent suppress; dead domain suppresses; 3 soft in 30 days suppress; else count", () => {
  assert.equal(S.decide([{kind: "complaint", atMs: NOW}], "ok", NOW).reason, "complaint");
  assert.equal(S.decide([{kind: "permanent", atMs: NOW}], "ok", NOW).reason, "hard-bounce");
  assert.equal(S.decide([{kind: "transient", atMs: NOW}], "undeliverable", NOW).reason, "dead-domain-bounce");
  const three = [1, 2, 3].map((n) => ({kind: "transient", atMs: NOW - n * day}));
  assert.equal(S.decide(three, "ok", NOW).reason, "repeated-soft-bounce");
  const old = [1, 2, 40].map((n) => ({kind: "transient", atMs: NOW - n * day}));
  assert.deepEqual([S.decide(old, "ok", NOW).action, S.decide(old, "ok", NOW).softAtMs.length], ["count", 2]);
});

test("address categories", () => {
  assert.equal(S.addressCategory(at("x", "example.test"), "undeliverable", []), "typo-domain");
  assert.equal(S.addressCategory(at("x", "icloud.com"), "ok", []), "icloud");
  assert.equal(S.addressCategory(at("x", "example.test"), "ok", [{kind: "permanent"}]), "dead-mailbox");
  assert.equal(S.addressCategory(at("x", "example.test"), "ok", [{kind: "transient"}]), "other");
});

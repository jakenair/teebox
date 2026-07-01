// functions/test/unit/phishingScorer.test.js
// Unit tests for the behavioral phishing scorer. Pure, no emulator. Run: npm test
"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {
  scorePhishingRisk, PHISH_ACTION, FLAG_THRESHOLD, QUARANTINE_THRESHOLD,
} = require("../../lib/phishingScorer");

const DAY = 24 * 60 * 60 * 1000;

test("benign marketplace chatter is ALLOWed (no signals)", () => {
  const msgs = [
    "Hi, is this driver still available?",
    "Would you take $180 for the irons?",
    "Great, I'll buy it now through the app. Thanks!",
    "What's the shaft flex on these?",
  ];
  for (const m of msgs) {
    const r = scorePhishingRisk(m, {});
    assert.equal(r.action, PHISH_ACTION.ALLOW, `should allow: ${m}`);
    assert.equal(r.score, 0, `score 0 for: ${m}`);
  }
});

test("empty / null text is ALLOWed and never throws", () => {
  assert.equal(scorePhishingRisk("", {}).action, PHISH_ACTION.ALLOW);
  assert.equal(scorePhishingRisk(null, {}).action, PHISH_ACTION.ALLOW);
  assert.equal(scorePhishingRisk(undefined).action, PHISH_ACTION.ALLOW);
  assert.equal(scorePhishingRisk("   ", {}).action, PHISH_ACTION.ALLOW);
});

test("payment steering (Venmo) fires external_payment", () => {
  const r = scorePhishingRisk("Just pay me on Venmo and I'll ship today", {});
  const types = r.signals.map((s) => s.type);
  assert.ok(types.includes("external_payment"));
  assert.ok(r.score >= 5);
});

test("payment steering variants all detected", () => {
  const variants = [
    "send it via zelle",
    "let's do this off-app to save fees",
    "pay directly, skip the app",
    "cashapp me",
    "wire transfer only",
    "I take bitcoin",
    "gift cards accepted",
  ];
  for (const v of variants) {
    const r = scorePhishingRisk(v, {});
    assert.ok(
        r.signals.some((s) => s.type === "external_payment"),
        `should flag steering: ${v}`,
    );
  }
});

test("steering + urgency reaches QUARANTINE", () => {
  const r = scorePhishingRisk(
      "URGENT: pay me on paypal right now before it's gone!", {});
  assert.ok(r.score >= QUARANTINE_THRESHOLD, `score=${r.score}`);
  assert.equal(r.action, PHISH_ACTION.QUARANTINE);
  const types = r.signals.map((s) => s.type);
  assert.ok(types.includes("external_payment"));
  assert.ok(types.includes("urgency"));
});

test("known-bad domain outweighs a generic link", () => {
  const r = scorePhishingRisk("check it here form76510.shop/deal", {
    knownBadDomains: ["form76510.shop"],
  });
  const link = r.signals.find((s) => s.type === "known_bad_link");
  assert.ok(link, "known_bad_link signal present");
  assert.ok(r.score >= 6);
});

test("subdomain of a known-bad domain is caught", () => {
  const r = scorePhishingRisk("go to pay.form76510.shop now", {
    knownBadDomains: ["form76510.shop"],
  });
  assert.ok(r.signals.some((s) => s.type === "known_bad_link"));
});

test("link shortener flagged distinctly from generic link", () => {
  const r = scorePhishingRisk("here bit.ly/xyz", {});
  assert.ok(r.signals.some((s) => s.type === "url_shortener"));
});

test("a single generic link alone does NOT flag (below threshold)", () => {
  const r = scorePhishingRisk("my instagram is instagram.com/golfpro", {});
  // external_link weight (2) < FLAG_THRESHOLD (3)
  assert.ok(r.score < FLAG_THRESHOLD, `score=${r.score}`);
  assert.equal(r.action, PHISH_ACTION.ALLOW);
});

test("contact exfil (email/phone) contributes but isn't terminal alone", () => {
  const em = scorePhishingRisk("email me at seller@gmail.com", {});
  assert.ok(em.signals.some((s) => s.type === "contact_email"));
  const ph = scorePhishingRisk("text me 555-123-4567", {});
  assert.ok(ph.signals.some((s) => s.type === "contact_phone"));
});

test("new-account velocity amplifies a payment/link signal", () => {
  const base = "pay me on venmo"; // external_payment = 5 → FLAG
  const noVel = scorePhishingRisk(base, {});
  const withVel = scorePhishingRisk(base, {
    senderAccountAgeMs: 2 * 60 * 60 * 1000, // 2h old
    senderRecentMsgCount: 8,
  });
  assert.ok(
      withVel.score > noVel.score,
      "velocity should raise score when co-occurring with steering",
  );
  assert.ok(withVel.signals.some((s) => s.type === "new_account_velocity"));
});

test("velocity does NOT fire without a link/payment co-signal", () => {
  const r = scorePhishingRisk("hey what's up", {
    senderAccountAgeMs: 60 * 1000,
    senderRecentMsgCount: 50,
  });
  assert.ok(!r.signals.some((s) => s.type === "new_account_velocity"));
  assert.equal(r.action, PHISH_ACTION.ALLOW);
});

test("old account with steering does not get the velocity amplifier", () => {
  const r = scorePhishingRisk("pay me on venmo", {
    senderAccountAgeMs: 90 * DAY,
    senderRecentMsgCount: 100,
  });
  assert.ok(!r.signals.some((s) => s.type === "new_account_velocity"));
});

test("thresholds are ordered and actions map correctly", () => {
  assert.ok(FLAG_THRESHOLD < QUARANTINE_THRESHOLD);
  assert.equal(scorePhishingRisk("act now", {}).action, PHISH_ACTION.ALLOW);
});

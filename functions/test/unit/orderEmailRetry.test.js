"use strict";
// Order-placed email retry bookkeeping (2.6.7). Simulates the trigger's
// attempt loop against lib/orderEmailRetry.js with an in-memory state doc.
const test = require("node:test");
const assert = require("node:assert");
const R = require("../../lib/orderEmailRetry");

const T0 = Date.parse("2026-12-08T15:00:00Z");

// One attempt the way the trigger runs it. sendResult(role, attempt) returns
// a sendEmail-shaped result, or "crash" to model the instance dying.
function attempt(state, sendResult, nowMs = T0) {
  const d = R.startAttempt(state, {eventTimeMs: T0, nowMs});
  if (d.write) Object.assign(state, d.write);
  const alerts = [];
  if (d.alert) { state.alerted = true; alerts.push("start"); }
  const alerted = !!state.alerted;
  if (d.stop) return {stop: d.reason, alerts, sent: []};
  const pending = ["buyer", "seller"].filter((r) => !d.done[r]);
  const results = pending.map((r) => [r, sendResult(r, d.attempt)]);
  if (results.some(([, x]) => x === "crash")) return {crash: true, alerts, sent: []};
  const failed = results.filter(([, x]) => !R.settled(x)).map(([r]) => r);
  const sent = results.filter(([, x]) => R.settled(x)).map(([r]) => r);
  state.done = {...d.done, ...Object.fromEntries(sent.map((r) => [r, true]))};
  const fin = R.finishAttempt(d.attempt, alerted, failed);
  state.complete = fin.complete;
  if (fin.alert) { state.alerted = true; alerts.push("finish"); }
  return {retry: fin.retry, alerts, sent, failed};
}

test("first try succeeds: both sent once, complete, no alert, a replay sends nothing", () => {
  const st = {};
  const a = attempt(st, () => ({sent: true}));
  assert.deepStrictEqual(a.sent, ["buyer", "seller"]);
  assert.strictEqual(a.retry, false);
  assert.deepStrictEqual(a.alerts, []);
  assert.strictEqual(st.complete, true);
  assert.strictEqual(attempt(st, () => ({sent: true})).stop, "complete");
});

test("seller fails once: retry re-sends only the seller, no alert", () => {
  const st = {};
  const a1 = attempt(st, (r, n) => (r === "seller" && n === 1 ? {sent: false, error: "500"} : {sent: true}));
  assert.deepStrictEqual(a1.failed, ["seller"]);
  assert.strictEqual(a1.retry, true);
  const a2 = attempt(st, () => ({sent: true}));
  assert.deepStrictEqual(a2.sent, ["seller"]);
  assert.deepStrictEqual([...a1.alerts, ...a2.alerts], []);
  assert.strictEqual(st.complete, true);
});

test("fails twice: exactly one ops alert, keeps retrying, then succeeds", () => {
  const st = {};
  const runs = [];
  for (let i = 0; i < 4; i++) {
    runs.push(attempt(st, (r, n) => (n <= 3 ? {sent: false, error: "timeout"} : {sent: true})));
    if (st.complete) break;
  }
  assert.deepStrictEqual(runs.map((x) => x.alerts.length), [0, 1, 0, 0]);
  assert.strictEqual(st.complete, true);
});

test("instance dies twice (out of memory): the third attempt alerts and sends", () => {
  const st = {};
  assert.ok(attempt(st, () => "crash").crash);
  assert.ok(attempt(st, () => "crash").crash);
  const a3 = attempt(st, () => ({sent: true}));
  assert.deepStrictEqual(a3.alerts, ["start"]);
  assert.deepStrictEqual(a3.sent, ["buyer", "seller"]);
});

test("stops after MAX_ATTEMPTS and never alerts twice", () => {
  const st = {};
  let alerts = 0; let last;
  for (let i = 0; i < R.MAX_ATTEMPTS + 2; i++) {
    last = attempt(st, () => ({sent: false, error: "down"}));
    alerts += last.alerts.length;
  }
  assert.strictEqual(st.attempts, R.MAX_ATTEMPTS);
  assert.strictEqual(last.stop, "max-attempts");
  assert.strictEqual(alerts, 1);
});

test("the last attempt does not ask for another retry", () => {
  assert.strictEqual(R.finishAttempt(R.MAX_ATTEMPTS, true, ["buyer"]).retry, false);
  assert.strictEqual(R.finishAttempt(R.MAX_ATTEMPTS - 1, true, ["buyer"]).retry, true);
});

test("an order older than MAX_AGE_MS never gets a late email", () => {
  const st = {attempts: 1};
  const a = attempt(st, () => ({sent: true}), T0 + R.MAX_AGE_MS + 1);
  assert.strictEqual(a.stop, "too-old");
  assert.strictEqual(st.attempts, 1);
});

test("deliberate skips (suppressed, test address) count as done", () => {
  assert.strictEqual(R.settled({skipped: true, reason: "suppressed"}), true);
  assert.strictEqual(R.settled({sent: true, id: "x"}), true);
  assert.strictEqual(R.settled({sent: false, error: "x"}), false);
  assert.strictEqual(R.settled(undefined), false);
});

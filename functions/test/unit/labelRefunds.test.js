"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {_internal: LR} = require("../../labelRefunds");

const NOW = Date.UTC(2026, 11, 28);
const H = 3600 * 1000;
const base = {refunded: true, shippoTransactionId: "txn_1", shippingLabelEnv: "live", shippingLabelRateCents: 731,
  trackingNumber: "9400", refundedAt: new Date(NOW - 100 * H)};
const pre = {tracking_status: {status: "PRE_TRANSIT"}, tracking_history: [{status: "PRE_TRANSIT"}]};

test("a label with any carrier scan is never voided (the Dec 17 order)", () => {
  const dec17 = {tracking_status: {status: "DELIVERED"}, tracking_history: [{status: "PRE_TRANSIT"}, {status: "TRANSIT"}, {status: "DELIVERED"}]};
  assert.equal(LR.decide(base, dec17, NOW).action, "used");
  assert.equal(LR.decide(base, {tracking_status: {status: "PRE_TRANSIT"}, tracking_history: [{status: "TRANSIT"}]}, NOW).action, "used");
  assert.equal(LR.decide(base, {tracking_status: {status: "RETURNED"}}, NOW).action, "used");
  assert.equal(LR.decide({...base, shippedAt: new Date(NOW - 50 * H)}, pre, NOW).action, "used");
});

test("no scan: waits 72 hours after the refund, then asks", () => {
  assert.equal(LR.decide({...base, refundedAt: new Date(NOW - 71 * H)}, pre, NOW).action, "wait");
  assert.equal(LR.decide({...base, refundedAt: new Date(NOW - 73 * H)}, pre, NOW).action, "request");
  assert.equal(LR.decide({...base, refundedAt: null}, pre, NOW).action, "wait");
});

test("tracking that can't be read is never treated as unused", () => {
  assert.equal(LR.decide(base, null, NOW).action, "wait");
});

test("skips: not refunded, no label, test label, already decided", () => {
  assert.equal(LR.decide({...base, refunded: false}, pre, NOW).action, "skip");
  assert.equal(LR.decide({...base, shippoTransactionId: ""}, pre, NOW).action, "skip");
  assert.equal(LR.decide({...base, shippingLabelEnv: "test"}, pre, NOW).action, "skip");
  assert.equal(LR.decide({...base, labelRefundStatus: "requested"}, pre, NOW).action, "skip");
});

function fakeDb(orders) {
  const writes = {};
  return {writes, collection: () => ({where: () => ({limit: () => ({get: async () => ({
    docs: Object.entries(orders).map(([id, o]) => ({id, data: () => o, ref: {set: async (v) => { writes[id] = {...(writes[id] || {}), ...v}; }}})),
  })})})})};
}

test("run: asks once per unused label, marks used labels, reports both", async () => {
  const db = fakeDb({
    used: {...base, shippoTransactionId: "t_used"},
    unused: {...base, shippoTransactionId: "t_unused"},
    fresh: {...base, shippoTransactionId: "t_fresh", refundedAt: new Date(NOW - 5 * H)},
    done: {...base, shippoTransactionId: "t_done", labelRefundStatus: "requested"},
    nolabel: {refunded: true},
  });
  const asked = []; let mail = null;
  const out = await LR.run({db, nowMs: NOW,
    getTrack: async (o) => (o.shippoTransactionId === "t_used" ? {tracking_status: {status: "TRANSIT"}} : pre),
    requestRefund: async (t) => { asked.push(t); return {ok: true, status: "QUEUED"}; },
    notify: async (lines) => { mail = lines; }});
  assert.deepEqual(asked, ["t_unused"]);
  assert.equal(db.writes.used.labelRefundStatus, "used");
  assert.equal(db.writes.unused.labelRefundStatus, "requested"); assert.equal(db.writes.unused.labelRefundCents, 731);
  assert.equal(db.writes.fresh, undefined); assert.equal(db.writes.done, undefined);
  assert.deepEqual({used: out.used, requested: out.requested, waiting: out.waiting, failed: out.failed}, {used: 1, requested: 1, waiting: 1, failed: 0});
  assert.equal(mail.length, 2); assert.match(mail.join(" "), /NOT voided/);
});

test("run: a refused request is not marked, so it is tried again", async () => {
  const db = fakeDb({a: base});
  const out = await LR.run({db, nowMs: NOW, getTrack: async () => pre, requestRefund: async () => ({ok: false}), notify: async () => {}});
  assert.equal(out.failed, 1); assert.equal(db.writes.a, undefined);
});

test("report-only: asks Shippo for nothing and writes nothing, but lists every decision", async () => {
  const db = fakeDb({used: {...base, shippoTransactionId: "t_used"}, unused: {...base, shippoTransactionId: "t_unused"}});
  const asked = []; let mail = null;
  const out = await LR.run({db, nowMs: NOW, reportOnly: true,
    getTrack: async (o) => (o.shippoTransactionId === "t_used" ? {tracking_status: {status: "DELIVERED"}} : pre),
    requestRefund: async (t) => { asked.push(t); return {ok: true}; }, notify: async (l) => { mail = l; }});
  assert.deepEqual(asked, []); assert.deepEqual(db.writes, {});
  assert.equal(out.used, 1); assert.equal(out.requested, 1); assert.equal(mail.length, 2);
  assert.ok(mail.every((l) => l.startsWith("REPORT ONLY.")));
});

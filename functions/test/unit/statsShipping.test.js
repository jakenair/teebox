"use strict";
// 2026-12-21: Admin → Shipping costs (flat shipping overage by week and box).
const test = require("node:test");
const assert = require("node:assert/strict");
const {shippingCosts, weekOf, run} = require("../../statsDashboard")._internal;

const at = (iso) => Date.parse(iso);
const rows = [
  {orderId: "pi_a", env: "live", at: at("2026-12-22T18:00:00Z"), parcelKey: "clubs:wood48", shippingMethod: "flat", quotedCents: 1000, flatCents: 1000, actualCents: 1443, overageCents: 443},
  {orderId: "pi_b", env: "live", at: at("2026-12-23T18:00:00Z"), parcelKey: "clubs:iron42", shippingMethod: "flat", quotedCents: 900, flatCents: 900, actualCents: 632, overageCents: 0},
  {orderId: "pi_c", env: "live", at: at("2026-12-16T18:00:00Z"), parcelKey: "bags", shippingMethod: "flat", quotedCents: 3500, flatCents: 3500, actualCents: 3987, overageCents: 487},
  {orderId: "pi_t", env: "test", at: at("2026-12-22T18:00:00Z"), parcelKey: "bags", shippingMethod: "flat", quotedCents: 3500, flatCents: 3500, actualCents: 9000, overageCents: 5500},
];

test("weekOf: Monday, Central time", () => {
  assert.equal(weekOf(at("2026-12-21T15:00:00Z")), "2026-12-21"); // Mon
  assert.equal(weekOf(at("2026-12-27T23:00:00Z")), "2026-12-21"); // Sun 5 PM CT
  assert.equal(weekOf(at("2026-12-28T03:00:00Z")), "2026-12-21"); // Sun 9 PM CT, already Mon in UTC
  assert.equal(weekOf(at("2026-12-28T07:00:00Z")), "2026-12-28");
});

test("shippingCosts: live labels by week and box; test labels only counted", () => {
  const s = shippingCosts(rows.map((r) => ({...r})));
  assert.equal(s.testLabels, 1);
  assert.deepEqual(s.weeks.map((w) => [w.week, w.labels, w.overageCents, w.overLabels]), [["2026-12-21", 2, 443, 1], ["2026-12-14", 1, 487, 1]]);
  assert.equal(s.weeks[0].chargedCents, 1900);
  assert.equal(s.weeks[0].actualCents, 2075);
  assert.deepEqual(s.boxes.map((b) => [b.key, b.flatCents, b.overageCents]), [["bags", 3500, 487], ["clubs:wood48", 1000, 443], ["clubs:iron42", 900, 0]]);
  assert.equal(s.boxes[0].box, "Bag box");
  assert.deepEqual(s.labels.map((l) => l.orderId), ["pi_b", "pi_a", "pi_c"]);
  assert.equal(s.labels[1].overageCents, 443);
  assert.ok(!JSON.stringify(s).includes("@"), "no emails");
});

test("run view=shipping reads shippingLabelDeltas once", async () => {
  let asked = null;
  const doc = (r) => ({id: r.orderId, data: () => ({...r, createdAt: {toMillis: () => r.at}})});
  const db = {collection: (c) => { asked = c; const q = {where: () => q, select: () => q, limit: () => q, get: async () => ({size: rows.length, docs: rows.map(doc)})}; return q; }};
  const r = await run({view: "shipping"}, {db, auth: null, now: at("2026-12-23T20:00:00Z") + 1e9});
  assert.equal(asked, "shippingLabelDeltas");
  assert.equal(r.body.weeks.length, 2);
  assert.equal(r.reads, 4);
});

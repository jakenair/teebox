// Restore guard (2026-11-11): banned sellers and taken-down / scam listings
// can never be restored or extended by any expiry, renewal or bulk job.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {restoreBlockReason, planTopUp} = require("../../lib/listingRestoreGuard");

const NOW = Date.parse("2026-11-11T12:00:00Z");
const DAY = 86400000;
const ok = {displayName: "Fine"};

test("allows a plain expired listing from a seller in good standing", () => {
  assert.equal(restoreBlockReason({status: "expired"}, ok, NOW), null);
  assert.equal(restoreBlockReason({status: "active"}, ok, NOW), null);
});

test("blocks a banned seller", () => {
  assert.match(restoreBlockReason({status: "expired"}, {banned: true}, NOW), /banned/);
});

test("blocks a suspended seller until the suspension ends", () => {
  assert.match(restoreBlockReason({status: "expired"}, {suspended: true, suspendedUntil: new Date(NOW + DAY)}, NOW), /suspended/);
  assert.match(restoreBlockReason({status: "expired"}, {suspended: true}, NOW), /suspended/);
  assert.equal(restoreBlockReason({status: "expired"}, {suspended: true, suspendedUntil: new Date(NOW - DAY)}, NOW), null);
});

test("blocks a missing seller account", () => {
  assert.match(restoreBlockReason({status: "expired"}, null, NOW), /missing/);
});

test("blocks removed, scam-marked and doNotRestore listings", () => {
  assert.match(restoreBlockReason({status: "removed"}, ok, NOW), /removed/);
  assert.match(restoreBlockReason({status: "expired", removedReason: "scam: founder confirmed"}, ok, NOW), /removedReason/);
  assert.match(restoreBlockReason({status: "expired", doNotRestore: true}, ok, NOW), /doNotRestore/);
});

test("blocks sold, flagged and pending listings", () => {
  for (const s of ["sold", "flagged", "pending"]) {
    assert.match(restoreBlockReason({status: s}, ok, NOW), new RegExp(s));
  }
});

test("the 2026-11-11 scam listing, as it is stored now, can never come back", () => {
  const scam = {status: "removed", doNotRestore: true, sellerId: "X45a", removedReason: "scam: founder confirmed"};
  assert.notEqual(restoreBlockReason(scam, {banned: true}, NOW), null);
  // Even if someone flips its status back to expired by hand:
  assert.notEqual(restoreBlockReason({...scam, status: "expired"}, ok, NOW), null);
});

test("expireListings top-up extends good listings to 6 months and skips guarded ones", () => {
  const created = NOW - 57 * DAY; // 60-day expiry lands in 3 days
  const base = {status: "active", createdAt: new Date(created), expiresAt: new Date(created + 60 * DAY)};
  const plan = planTopUp([
    {id: "good", data: {...base, sellerId: "ok"}},
    {id: "banned", data: {...base, sellerId: "bad"}},
    {id: "dnr", data: {...base, sellerId: "ok", doNotRestore: true}},
    {id: "old", data: {...base, sellerId: "ok", createdAt: new Date(NOW - 200 * DAY)}},
  ], {ok, bad: {banned: true}}, NOW, 182);
  assert.deepEqual(plan.extend, [{id: "good", expiresAtMs: created + 182 * DAY}]);
  assert.deepEqual(plan.blocked.map((b) => b.id).sort(), ["banned", "dnr"]);
});

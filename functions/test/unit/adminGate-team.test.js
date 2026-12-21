"use strict";
// 2026-12-21: Admin → Social accepts the admin claim or a verified teamStats claim, nobody else.
const test = require("node:test");
const assert = require("node:assert/strict");
const G = require("../../lib/adminGate");
const req = (token) => ({auth: token ? {uid: "u", token} : null});
const code = (r) => { try { G.adminOrTeamGate(r); return "ok"; } catch (e) { return e.code; } };

test("adminOrTeamGate: admin or verified teamStats only", () => {
  assert.equal(code(req({admin: true})), "ok");
  assert.equal(code(req({teamStats: true, email_verified: true})), "ok");
  assert.equal(code(req({teamStats: true, email_verified: false})), "permission-denied");
  assert.equal(code(req({teamStats: "true", email_verified: true})), "permission-denied");
  assert.equal(code(req({email_verified: true})), "permission-denied");
  assert.equal(code(req(null)), "unauthenticated");
  assert.equal(code(req({admin: false, teamStats: false})), "permission-denied");
});

test("adminGate itself is unchanged: teamStats alone is not admin", () => {
  assert.throws(() => G.adminGate(req({teamStats: true, email_verified: true})), (e) => e.code === "permission-denied");
});

"use strict";
// (d) Order emails are byte-for-byte what origin/main sends (2026-12-05).
// test/fixtures/orderEmailPayloads.main.json was made by running
// helpers/orderEmailSnapshot.js against origin/main 830d9b4 (before the
// rate-limit retry in lib/email.js). This runs the same producers on this tree
// and compares every Resend call: from, to, subject, html + text (sha256),
// reply_to, headers, tags, idempotency key, and their order.
// A deliberate template change makes this fail: regenerate the fixture then.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {snapshot} = require("./helpers/orderEmailSnapshot");

test("(d) order + single-listing email payloads are identical to origin/main", async () => {
  const golden = require("../fixtures/orderEmailPayloads.main.json");
  const now = await snapshot(path.join(__dirname, "..", ".."));
  assert.equal(now.length, 12);
  assert.deepEqual(now, golden);
});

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
  // Every order email: byte for byte what origin/main sends.
  assert.deepEqual(now.slice(0, 11), golden.slice(0, 11));
  // The single-listing "listing live" email: identical except its
  // idempotency key (and the X-Entity-Ref-ID header that mirrors it), now
  // keyed on the listing id (Jake 6(ii), 2026-12-05).
  const g = structuredClone(golden[11]);
  assert.equal(g.label, "ListingLive (single)");
  g.options = {idempotencyKey: "listing-live-L2"};
  g.payload.headers = {...g.payload.headers, "X-Entity-Ref-ID": "listing-live-L2"};
  assert.deepEqual(now[11], g);
});

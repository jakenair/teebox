"use strict";
const test = require("node:test"); const assert = require("node:assert/strict");
const {accountParams, collectFields} = require("../../lib/connectOnboarding");

test("a shop name is never sent to Stripe as the legal name", () => {
  const p = accountParams({uid: "u1", email: "a@example.com", phone: "+15555550100", displayName: "It's a Gimmie 609", appUrl: "https://x"});
  assert.deepEqual(p.individual, {email: "a@example.com", phone: "+15555550100"});
  assert.equal(p.metadata.displayName, "It's a Gimmie 609"); assert.equal(p.business_profile.url, "https://x/seller/u1");
  assert.deepEqual(accountParams({uid: "u2", appUrl: "https://x"}).individual, {});
});
test("the form asks for everything only after Stripe rejected something", () => {
  assert.equal(collectFields({requirements: {errors: [], past_due: []}}), "currently_due");
  assert.equal(collectFields({requirements: {errors: [{code: "verification_failed_keyed_identity"}]}}), "eventually_due");
  assert.equal(collectFields({requirements: {past_due: ["individual.id_number"]}}), "eventually_due");
  assert.equal(collectFields(null), "currently_due");
});

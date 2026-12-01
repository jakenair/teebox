// QA/test addresses never get email (2026-12-01). Pure check only; sendEmail
// calls it before the suppression gate for every category.
"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {allTestRecipients} = require("../../lib/email");

test("QA and test domains are skipped", () => {
  assert.equal(allTestRecipients("qa_seller_1@teeboxqa.dev"), true);
  assert.equal(allTestRecipients("x@teeboxtest.invalid"), true);
  assert.equal(allTestRecipients("jakenair+qa7@teeboxmarket.com"), true);
  assert.equal(allTestRecipients(["a@teeboxqa.dev", "b@teeboxtest.invalid"]), true);
});

test("real addresses, Resend's delivery sink and mixed lists still send", () => {
  assert.equal(allTestRecipients("buyer@gmail.com"), false);
  assert.equal(allTestRecipients("delivered+qa1@resend.dev"), false);
  assert.equal(allTestRecipients("jakenair@teeboxmarket.com"), false);
  assert.equal(allTestRecipients(["a@teeboxqa.dev", "buyer@gmail.com"]), false);
  assert.equal(allTestRecipients(""), false);
  assert.equal(allTestRecipients([]), false);
  assert.equal(allTestRecipients(undefined), false);
});

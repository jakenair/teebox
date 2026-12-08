"use strict";
// Who may receive a digest email (2026-12-07, bounce fix).
//
// A digest goes only to an account that is email-verified AND active.
// "Active" uses only flags the code already writes:
//   - the Firebase Auth user exists (account deletion removes it) and is not
//     disabled (Auth disabled: admin ban, freezeAccount "this wasn't me")
//   - users/{uid}.deleted !== true      (deleteAccount tombstone)
//   - users/{uid}.banned !== true       (admin ban; listingCreate checks it)
//   - not suspended right now           (users/{uid}.suspended + suspendedUntil,
//                                        lib/sellerApiKeys.isSuspended)
//   - users/{uid}.frozen !== true       (freezeAccount)
//   - not a test account                (lib/testAccounts: isTestAccount flag,
//                                        QA uid prefix, QA email)
//   - users/{uid}.emailDomainOk !== false (lib/emailDomain soft flag)
// The bounce/complaint suppression list is applied by sendEmail itself
// (DailyDigest and WeeklyDigest both check it).

const {isTestEmail, isTestUserDoc} = require("./testAccounts");
const {isSuspended} = require("./sellerApiKeys");

const TEST_UID_RE = /^(mg_|qa_|pwbuyer_)/;

/**
 * @param {{uid: string, email: (string|undefined), emailVerified: boolean, disabled: boolean}|null} authUser
 * @param {object|null} userDoc users/{uid} data ({} or null when absent)
 * @param {number} nowMs
 * @param {{allowTest?: boolean}} [opts] allowTest: internal digests to team
 * @return {{ok: boolean, why: string}}
 */
function digestEligible(authUser, userDoc, nowMs, opts = {}) {
  if (!authUser) return {ok: false, why: "no-account"};
  if (authUser.disabled === true) return {ok: false, why: "disabled"};
  if (!authUser.email) return {ok: false, why: "no-email"};
  if (authUser.emailVerified !== true) return {ok: false, why: "unverified"};
  const d = userDoc || {};
  if (d.deleted === true) return {ok: false, why: "deleted"};
  if (d.banned === true) return {ok: false, why: "banned"};
  if (isSuspended(d, nowMs)) return {ok: false, why: "suspended"};
  if (d.frozen === true) return {ok: false, why: "frozen"};
  if (!opts.allowTest && (isTestUserDoc(d) || TEST_UID_RE.test(String(authUser.uid || "")) || isTestEmail(authUser.email))) {
    return {ok: false, why: "test"};
  }
  if (d.emailDomainOk === false) return {ok: false, why: "undeliverable-domain"};
  return {ok: true, why: "ok"};
}

/** {why: count} for a log line; pure. */
function tally(results) {
  const out = {};
  for (const r of results) out[r.why] = (out[r.why] || 0) + 1;
  return out;
}

module.exports = {digestEligible, tally};

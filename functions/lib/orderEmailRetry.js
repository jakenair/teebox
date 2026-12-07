"use strict";
// Order-placed email retry bookkeeping (2.6.7, founder 2026-12-07).
//
// The Nov 20 order sent no order-placed email: onOrderCreatedEmail ran out
// of memory and the trigger had retries off, so nothing tried again. Now the
// trigger retries, and orderEmailState/{orderId} remembers which recipients
// already got their email so a retry never sends one twice:
//   {attempts, done: {buyer: true, seller: true}, complete, alerted, ...}
// An attempt that dies (out of memory, timeout) never reaches "complete", so
// the next attempt counts it as a failure too. After the second failed
// attempt, ops gets ONE alert. Retries stop after MAX_ATTEMPTS or once the
// order is MAX_AGE_MS old, so an old order never gets a surprise email.
// Pure functions: the trigger does the reads, writes and sends.

const MAX_ATTEMPTS = 5;
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const ALERT_AFTER_FAILURES = 2;

/**
 * Decide what a new attempt does, from the stored state.
 * @param {object} state  orderEmailState doc data ({} when none)
 * @param {{eventTimeMs:number, nowMs:number}} t
 * @return {{stop:boolean, reason?:string, attempt?:number, done:object,
 *   alert:boolean, write?:object}}
 */
function startAttempt(state, t) {
  const s = state || {};
  const done = {...(s.done || {})};
  const prev = Number(s.attempts) || 0;
  if (s.complete) return {stop: true, reason: "complete", done, alert: false};
  // Every earlier attempt that did not complete failed (sent nothing for at
  // least one recipient, or died before it could say so).
  const alertNow = prev >= ALERT_AFTER_FAILURES && !s.alerted;
  if (prev >= MAX_ATTEMPTS) {
    return {stop: true, reason: "max-attempts", done, alert: alertNow};
  }
  if (Number.isFinite(t.eventTimeMs) && t.nowMs - t.eventTimeMs > MAX_AGE_MS) {
    return {stop: true, reason: "too-old", done, alert: alertNow};
  }
  const attempt = prev + 1;
  return {stop: false, attempt, done, alert: alertNow, write: {attempts: attempt}};
}

/**
 * Decide what happens after this attempt's sends.
 * @param {number} attempt  this attempt's number (1-based)
 * @param {boolean} alerted  an alert was already sent for this order
 * @param {string[]} failedRoles  recipients whose send failed this attempt
 * @return {{complete:boolean, alert:boolean, retry:boolean}}
 */
function finishAttempt(attempt, alerted, failedRoles) {
  const failed = (failedRoles || []).length > 0;
  return {
    complete: !failed,
    alert: failed && attempt >= ALERT_AFTER_FAILURES && !alerted,
    retry: failed && attempt < MAX_ATTEMPTS,
  };
}

/**
 * Did a send result deliver (or deliberately not send) the email?
 * sendEmail returns {sent:true}, {skipped:true, reason} (suppressed, test
 * address, opted out: deliberate, never retried) or {sent:false, error}.
 * @param {*} result
 * @return {boolean}
 */
function settled(result) {
  return !!(result && (result.sent === true || result.skipped === true));
}

module.exports = {startAttempt, finishAttempt, settled,
  MAX_ATTEMPTS, MAX_AGE_MS, ALERT_AFTER_FAILURES};

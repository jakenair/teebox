"use strict";
// Failed-payment alert (2026-12-31). The checkout page reports why a payment
// failed (Stripe's code only, never card or buyer details). A card decline is
// normal and is only counted. A SETUP error means our own request to Stripe was
// wrong (signed-in checkout was broken for a week this way and nobody knew):
// those email the founder, at most once every 15 minutes, with the count since
// the last email.

const EVERY_MS = 15 * 60 * 1000;
// Stripe error types and codes that mean "our request was wrong", not "the card was refused".
const SETUP = new Set([
  "invalid_request_error", "api_error", "authentication_error", "idempotency_error", "rate_limit_error",
  "payment_intent_invalid_parameter", "payment_intent_unexpected_state", "payment_intent_incompatible_payment_method",
  "payment_method_unactivated", "payment_method_unexpected_state", "payment_method_configuration_failures",
  "resource_missing", "url_invalid", "amount_too_small", "amount_too_large", "account_invalid", "platform_api_key_expired",
  "api_key_expired", "transfers_not_allowed", "payouts_not_allowed", "livemode_mismatch", "secret_key_required",
  "token_already_used", "setup_intent_unexpected_state", "shipping_address_invalid",
]);

/** Is this failure reason a setup error (ours), not a decline (the buyer's card)? Pure. */
function isSetupError(reason) {
  const r = String(reason || "").toLowerCase();
  return SETUP.has(r) || /^parameter_/.test(r);
}

/**
 * Count it and decide whether to email now. Never throws.
 * @return {Promise<{alert: boolean, count: number}>} count = setup errors since the last email, this one included
 */
async function admit(db, now = Date.now()) {
  const ref = db.doc("opsState/paymentSetupAlert");
  try {
    return await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      const d = s.exists ? s.data() : {};
      const pending = (Number(d.pending) || 0) + 1;
      if (now - (Number(d.lastSentAt) || 0) < EVERY_MS) {
        tx.set(ref, {pending}, {merge: true});
        return {alert: false, count: pending};
      }
      tx.set(ref, {pending: 0, lastSentAt: now}, {merge: true});
      return {alert: true, count: pending};
    });
  } catch (_e) {
    return {alert: true, count: 1}; // when in doubt, tell the founder
  }
}

module.exports = {EVERY_MS, isSetupError, admit};

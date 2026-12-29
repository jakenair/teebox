"use strict";
// Platform Stripe Customer + CustomerSession helper for signed-in marketplace
// checkout (2026-12-29 checkout audit).
//
// Why CustomerSession instead of top-level setup_future_usage on the PI:
//   - Setting setup_future_usage on the PaymentIntent hides BNPL methods
//     (Affirm, Klarna, Afterpay) and PayPal in Payment Element.
//   - CustomerSession with payment_element features lets returning buyers see
//     and reuse saved cards, opt in to save a new card, and remove old cards
//     while keeping Affirm, Klarna, Afterpay, PayPal, Link, and wallets live.
//
// Live/test isolation:
//   - Live keys (sk_live_/rk_live_) store/reuse users/{uid}.stripeCustomerId
//     (shared cleanly with Pro Seller subscriptions and account deletion).
//   - Test keys (sk_test_/rk_test_) use users/{uid}.stripeTestCustomerId so a
//     test-mode cus_ ID can never collide with or overwrite a live cus_ ID.

function isTestStripeKey(secretKey) {
  return /^(?:sk|rk)_test_/i.test(String(secretKey || "").trim());
}

function customerFieldForKey(secretKey) {
  return isTestStripeKey(secretKey) ? "stripeTestCustomerId" : "stripeCustomerId";
}

function isMissingCustomerErr(err) {
  if (!err) return false;
  const code = String(err.code || (err.raw && err.raw.code) || "");
  const msg = String(err.message || "");
  return code === "resource_missing" || /no such customer/i.test(msg);
}

function customerSessionParams(customerId) {
  return {
    customer: customerId,
    components: {
      payment_element: {
        enabled: true,
        features: {
          payment_method_redisplay: "enabled",
          payment_method_save: "enabled",
          payment_method_remove: "enabled",
        },
      },
    },
  };
}

/**
 * Resolve (or lazily create) a platform Stripe Customer for a signed-in buyer
 * and mint a short-lived CustomerSession client secret for Payment Element.
 *
 * Fail-open: never throws. If Stripe is slow or rejects customer/session
 * creation, returns {customerId: null, customerSessionClientSecret: null} so
 * checkout still proceeds normally without saved cards.
 */
async function ensureBuyerCustomerSession({
  stripeClient,
  userRef,
  uid,
  email,
  name,
  userData,
  secretKey,
  FieldValue,
  logger,
}) {
  if (!stripeClient || !uid) {
    return {customerId: null, customerSessionClientSecret: null};
  }
  const field = customerFieldForKey(secretKey);
  const mode = field === "stripeTestCustomerId" ? "test" : "live";
  let customerId = userData && typeof userData[field] === "string" && /^cus_[A-Za-z0-9_]+$/.test(userData[field])
    ? userData[field]
    : null;

  const createAndSaveCustomer = async (suffix) => {
    const customer = await stripeClient.customers.create(
      {
        ...(email ? {email} : {}),
        ...(name ? {name} : {}),
        metadata: {firebaseUid: uid},
      },
      {idempotencyKey: `buyer-cus-${mode}-${uid}${suffix ? "-" + suffix : ""}`},
    );
    const id = customer && customer.id ? String(customer.id) : null;
    if (id && userRef) {
      const patch = {[field]: id};
      if (mode === "live" && FieldValue && typeof FieldValue.serverTimestamp === "function") {
        patch.stripeCustomerCreatedAt = FieldValue.serverTimestamp();
      }
      await userRef.set(patch, {merge: true}).catch((e) => {
        if (logger && logger.warn) logger.warn("buyerCustomer: failed to persist customerId", {uid, error: e && e.message});
      });
    }
    return id;
  };

  try {
    if (!customerId) {
      customerId = await createAndSaveCustomer("");
    }
    if (!customerId) return {customerId: null, customerSessionClientSecret: null};

    try {
      const session = await stripeClient.customerSessions.create(customerSessionParams(customerId));
      return {
        customerId,
        customerSessionClientSecret: (session && session.client_secret) || null,
      };
    } catch (sessErr) {
      // Self-heal if a stale/wrong-mode cus_ ID was previously stored on the user doc.
      if (isMissingCustomerErr(sessErr)) {
        if (logger && logger.warn) {
          logger.warn("buyerCustomer: stored customer missing in current Stripe mode; recreating", {uid, field});
        }
        customerId = await createAndSaveCustomer(String(Date.now()));
        if (!customerId) return {customerId: null, customerSessionClientSecret: null};
        const retrySession = await stripeClient.customerSessions.create(customerSessionParams(customerId));
        return {
          customerId,
          customerSessionClientSecret: (retrySession && retrySession.client_secret) || null,
        };
      }
      // Customer itself may still be valid even if session creation failed transiently.
      if (logger && logger.warn) {
        logger.warn("buyerCustomer: customerSessions.create failed (continuing without saved-card session)", {
          uid, error: sessErr && sessErr.message,
        });
      }
      return {customerId, customerSessionClientSecret: null};
    }
  } catch (err) {
    if (logger && logger.warn) {
      logger.warn("buyerCustomer: ensureBuyerCustomerSession failed (fail-open)", {
        uid, error: err && err.message,
      });
    }
    return {customerId: null, customerSessionClientSecret: null};
  }
}

module.exports = {
  isTestStripeKey,
  customerFieldForKey,
  isMissingCustomerErr,
  customerSessionParams,
  ensureBuyerCustomerSession,
};

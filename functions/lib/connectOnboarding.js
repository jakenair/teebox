"use strict";
// What we send Stripe when a seller starts payout setup (createStripeOnboardingLink).

/**
 * Params for a new Express account. No name: a TeeBox display name is often a shop name, and anything sent here
 * becomes the seller's LEGAL name. Stripe doesn't ask again for prefilled fields, so identity checks then fail
 * (It's a Gimmie 609, 2026-12-15). Once a link exists only the seller can correct it.
 */
function accountParams({uid, email, phone, displayName, appUrl}) {
  return {
    type: "express",
    country: "US",
    email,
    capabilities: {card_payments: {requested: true}, transfers: {requested: true}},
    business_type: "individual",
    business_profile: {
      mcc: "5941", // sporting goods
      product_description: "Used + new golf gear via the TeeBox marketplace",
      // The seller's public TeeBox storefront, not the bare domain: Stripe asks for a business URL.
      url: `${appUrl}/seller/${uid}`,
    },
    individual: {...(email ? {email} : {}), ...(phone ? {phone} : {})},
    metadata: {firebaseUid: uid, ...(displayName ? {displayName} : {})},
    settings: {payouts: {schedule: {interval: "daily"}}},
  };
}

/**
 * How much the form asks for. Normally only what Stripe needs today. When Stripe has already rejected something,
 * everything outstanding (such as an ID photo), so the seller fixes it in one visit.
 */
function collectFields(account) {
  const r = (account && account.requirements) || {};
  return (r.errors || []).length || (r.past_due || []).length ? "eventually_due" : "currently_due";
}

module.exports = {accountParams, collectFields};

"use strict";
// Plain words for why an item is held, not published, or off sale. Shown on the
// settings page and in the seller's daily email. Pure.

const PUBLISH_ERRORS = {
  content_violation: "Its text breaks the TeeBox listing rules.",
  photo_fetch_failed: "Its photos couldn't be downloaded from Shopify.",
  daily_limit_reached: "TeeBox's daily listing limit was reached. It will be tried again.",
  photo_limit_reached: "TeeBox's daily photo limit was reached. It will be tried again.",
  seller_cannot_list: "Your account needs to finish seller setup before listing.",
  validation_failed: "Some details are missing.",
  not_available: "Shopify sync is paused.",
};
const END_REASONS = {
  shopify_removed: "Deleted in Shopify",
  shopify_not_active: "No longer active in Shopify",
  shopify_not_syncable: "Shopify no longer tracks its stock",
  shopify_currency: "Your shop no longer sells in US dollars",
  shopify_not_stocked: "No longer stocked at the location TeeBox syncs with",
  shopify_sold_out: "Sold out in Shopify",
  shopify_bad_price: "Its Shopify price couldn't be read",
  shopify_price_rejected: "Its Shopify price is under TeeBox's minimum",
  shopify_disconnected: "You disconnected Shopify",
  shopify_uninstalled: "The TeeBox app was removed in Shopify",
  sold_on_teebox: "Sold on TeeBox",
  seller: "You took it down on TeeBox",
  admin: "Taken down by TeeBox",
};
const publishError = (code) => PUBLISH_ERRORS[code] || "It could not be published. Check its details.";
const endReason = (code) => END_REASONS[code] || "Ended in Shopify";

module.exports = {PUBLISH_ERRORS, END_REASONS, publishError, endReason};

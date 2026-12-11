"use strict";
// Checkout's "is it still in stock in the seller's own store?" call (2026-12-11).
// Used by createPaymentIntent for listings published by store sync. The read of
// the seller's store has to leave Google from the fixed IP, so it runs in a
// separate function (STOCK_FN, lib/shopify/stockCheck.js); this file only calls
// it, signed with this function's own Google identity, and never waits longer
// than `timeoutMs`. Any failure answers {state: "error"}: the caller lets the
// sale go ahead (same rule as the Bay Golf eBay check, Jake 12-09).
const STOCK_FN = "shopify" + "StockCheck";
const url = () => process.env.STORE_STOCK_URL ||
  `https://us-central1-${process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "teebox-market"}.cloudfunctions.net/${STOCK_FN}`;

let clientP = null;
function idClient(target) {
  if (!clientP) {
    const {GoogleAuth} = require("google-auth-library");
    clientP = new GoogleAuth().getIdTokenClient(target).catch((e) => { clientP = null; throw e; });
  }
  return clientP;
}

/**
 * @param {string} listingId @param {{quantity?: number, timeoutMs?: number}} o
 * @return {Promise<{state: "ok"|"gone"|"skip"|"error", why?: string, available?: number}>}
 */
async function check(listingId, {quantity = 1, timeoutMs = 2500} = {}) {
  const target = url();
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({state: "error", why: "timeout"}), timeoutMs); });
  const call = (async () => {
    try {
      const client = await idClient(target);
      const r = await client.request({url: target, method: "POST", data: {listingId, quantity}, timeout: timeoutMs, retry: false});
      const d = r && r.data;
      return d && ["ok", "gone", "skip", "error"].includes(d.state) ? d : {state: "error", why: "bad_answer"};
    } catch (e) {
      return {state: "error", why: String((e && (e.code || e.status)) || "call_failed").slice(0, 60)};
    }
  })();
  try { return await Promise.race([call, timeout]); } finally { clearTimeout(timer); }
}

module.exports = {check, url};

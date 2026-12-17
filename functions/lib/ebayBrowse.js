"use strict";
// Minimal eBay Browse API client for Bay Golf imports (2026-12-09): client-credentials token (cached per
// instance), getItemByLegacyId with a hard total deadline, and a sold/ended verdict. Used by the checkout
// check (fail open) and the scheduled sync. Keys come from Secret Manager (EBAY_APP_ID / EBAY_CERT_ID).
const API = "https://api.ebay.com";
const SCOPE = "https://api.ebay.com/oauth/api_scope";
let cached = {key: "", token: "", expMs: 0};

async function withDeadline(fetchImpl, url, opts, deadlineMs) {
  const left = deadlineMs - Date.now();
  if (left <= 0) throw new Error("eBay deadline passed");
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), left);
  try { return await fetchImpl(url, {...opts, signal: ac.signal}); } finally { clearTimeout(t); }
}

async function token({appId, certId, fetchImpl = fetch, deadlineMs, now = Date.now}) {
  const key = appId + ":" + certId.slice(-4);
  if (cached.key === key && cached.token && now() < cached.expMs - 5 * 60e3) return cached.token;
  const r = await withDeadline(fetchImpl, API + "/identity/v1/oauth2/token", {method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded", "Authorization": "Basic " + Buffer.from(appId + ":" + certId).toString("base64")},
    body: "grant_type=client_credentials&scope=" + encodeURIComponent(SCOPE)}, deadlineMs);
  if (!r.ok) throw new Error("eBay token HTTP " + r.status);
  const j = await r.json();
  cached = {key, token: j.access_token, expMs: now() + (Number(j.expires_in) || 7200) * 1000};
  return cached.token;
}

/** Verdict for a Browse getItem result: ok (for sale) | gone (sold/ended/removed) | error (unknown). */
function verdict(status, item) {
  if (status === 404 || status === 410) return {state: "gone", why: "not on eBay (HTTP " + status + ")"};
  if (status !== 200 || !item) return {state: "error", why: "HTTP " + status};
  const av = (item.estimatedAvailabilities || [])[0] || {};
  if (item.itemEndDate && Date.parse(item.itemEndDate) < Date.now()) return {state: "gone", why: "ended " + item.itemEndDate};
  if (av.estimatedRemainingQuantity === 0) return {state: "gone", why: "sold out"};
  if (av.estimatedAvailabilityStatus && !["IN_STOCK", "LIMITED_STOCK"].includes(av.estimatedAvailabilityStatus)) return {state: "gone", why: av.estimatedAvailabilityStatus};
  const price = item.price && Number(item.price.value);
  return {state: "ok", why: av.estimatedAvailabilityStatus || "listed", priceCents: Number.isFinite(price) ? Math.round(price * 100) : null};
}

/** One fresh check. Never throws: timeouts and failures come back as {state: "error"}. */
async function checkItem(itemId, {appId, certId, fetchImpl = fetch, timeoutMs = 2000, now = Date.now} = {}) {
  const deadlineMs = now() + timeoutMs;
  try {
    if (!appId || !certId) return {state: "error", why: "eBay keys missing"};
    const t = await token({appId, certId, fetchImpl, deadlineMs, now});
    let r = await withDeadline(fetchImpl, `${API}/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(itemId)}`,
        {headers: {"Authorization": "Bearer " + t, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US", "Accept": "application/json"}}, deadlineMs);
    if (r.status === 401) { cached.token = ""; return {state: "error", why: "eBay token rejected (401)"}; }
    const item = r.status === 200 ? await r.json() : null;
    return verdict(r.status, item);
  } catch (e) {
    return {state: "error", why: /abort|deadline/i.test(String(e && (e.name + e.message))) ? `timeout after ${timeoutMs} ms` : String(e && e.message || e).slice(0, 120)};
  }
}

module.exports = {checkItem, verdict, token, _reset: () => { cached = {key: "", token: "", expMs: 0}; }};

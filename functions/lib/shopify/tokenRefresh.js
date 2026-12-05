"use strict";
// Getting a usable Shopify access token (design 2.5). Access tokens last one
// hour; every refresh returns a NEW access token and a NEW refresh token, and
// the previous refresh token stays usable until the new one is used (or 30
// days after first use, or its 90-day expiry). So:
//   - more than 5 minutes left: use the stored access token;
//   - otherwise one worker takes shopifySecrets/{shop}.refreshLease in a
//     transaction, refreshes, stores BOTH new tokens, releases the lease;
//   - a worker that finds the lease held waits and re-reads;
//   - a crash between "Shopify issued" and "we stored" is safe, because the
//     stored (previous) refresh token still works for the next attempt;
//   - an invalid refresh, or a refresh token past its expiry, means the seller
//     must reconnect (connection status needs_reauth), but only after three
//     failures in a row spread over at least 15 minutes (design 2.9).
//
// The decision functions are pure. getAccessToken() takes the database and
// the refresh call as arguments; it never calls Shopify itself.

const {encryptToken, decryptToken, aadFor} = require("./tokenCrypto");

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const LEASE_MS = 30 * 1000; // longer than one refresh call's own timeout (10 s)
const WAIT_STEP_MS = 1000;
const MAX_WAITS = 8;
const AUTH_FAILURES_FOR_REAUTH = 3;
const AUTH_FAILURE_SPAN_MS = 15 * 60 * 1000;

class TokenError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

const num = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() : Number(v) || 0);

/**
 * What a worker holding `holder` should do with this secrets document now.
 * @return {"use"|"refresh"|"wait"|"reauth"}
 */
function decide(secrets, nowMs, holder) {
  const s = secrets || {};
  if (!s.accessTokenEnc && !s.refreshTokenEnc) return "reauth";
  if (s.accessTokenEnc && num(s.accessTokenExpiresAt) - nowMs > REFRESH_MARGIN_MS) return "use";
  if (!s.refreshTokenEnc || num(s.refreshTokenExpiresAt) <= nowMs) return "reauth";
  const lease = s.refreshLease || null;
  if (lease && lease.holder !== holder && num(lease.until) > nowMs) return "wait";
  return "refresh";
}

/** The lease fields to write when taking it. */
function takeLease(holder, nowMs) { return {refreshLease: {holder, until: nowMs + LEASE_MS}}; }

/** Is the lease still ours? (It may have expired and been taken by another worker.) */
function holdsLease(secrets, holder, nowMs) {
  const l = secrets && secrets.refreshLease;
  return !!(l && l.holder === holder && num(l.until) > nowMs);
}

/**
 * Classify a failed refresh. OPEN QUESTION (NEEDS A DEV-STORE TEST): the
 * exact status and body Shopify returns for a revoked or used-up refresh
 * token. Assumed: 400 or 401 with an OAuth-style error ("invalid_grant",
 * "invalid_request", "invalid_token"). Anything else is treated as transient.
 * @return {"invalid"|"transient"}
 */
function classifyRefreshFailure(status, body) {
  const err = body && typeof body === "object" ? String(body.error || "") : String(body || "");
  if ((status === 400 || status === 401) && /invalid_(grant|request|token|client)|revoked|expired/i.test(err)) return "invalid";
  if (status === 401) return "invalid";
  return "transient";
}

/**
 * Connection fields after one more auth failure (or a success: ok=true).
 * @return {{consecutiveAuthFailures: number, firstAuthFailureAt: number|null, needsReauth: boolean}}
 */
function authFailureUpdate(connection, nowMs, ok) {
  if (ok) return {consecutiveAuthFailures: 0, firstAuthFailureAt: null, needsReauth: false};
  const c = connection || {};
  const n = (Number(c.consecutiveAuthFailures) || 0) + 1;
  const first = n === 1 ? nowMs : (num(c.firstAuthFailureAt) || nowMs);
  return {consecutiveAuthFailures: n, firstAuthFailureAt: first,
    needsReauth: n >= AUTH_FAILURES_FOR_REAUTH && nowMs - first >= AUTH_FAILURE_SPAN_MS};
}

/** The secrets-document fields that store a fresh token pair (sealed). */
function sealedTokenFields(keyring, shop, tokens) {
  return {
    accessTokenEnc: encryptToken(keyring, tokens.accessToken, aadFor(shop, "access")),
    accessTokenExpiresAt: tokens.accessTokenExpiresAtMs,
    refreshTokenEnc: encryptToken(keyring, tokens.refreshToken, aadFor(shop, "refresh")),
    refreshTokenExpiresAt: tokens.refreshTokenExpiresAtMs,
    keyVersion: keyring.currentId,
  };
}

/**
 * A usable access token for one shop.
 * @param {object} d {db, keyring, shop, holder, nowMs(), sleep(ms), refresh({refreshToken}) -> parsed token response}
 *   `refresh` throws an Error with .status and .body on an HTTP failure.
 * @return {Promise<string>} the access token (never log it)
 */
async function getAccessToken(d) {
  const {db, keyring, shop, holder} = d;
  const now = d.nowMs || Date.now;
  const sleep = d.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const ref = db.doc(`shopifySecrets/${shop}`);
  for (let attempt = 0; attempt <= MAX_WAITS; attempt++) {
    const step = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const s = snap.exists ? snap.data() : null;
      const what = decide(s, now(), holder);
      if (what === "refresh") tx.update(ref, takeLease(holder, now()));
      return {what, s};
    });
    if (step.what === "use") return decryptToken(keyring, step.s.accessTokenEnc, aadFor(shop, "access"));
    if (step.what === "reauth") throw new TokenError("needs_reauth", "The Shopify connection must be renewed.");
    if (step.what === "wait") { await sleep(WAIT_STEP_MS); continue; }

    const refreshToken = decryptToken(keyring, step.s.refreshTokenEnc, aadFor(shop, "refresh"));
    let tokens;
    try {
      tokens = await d.refresh({refreshToken});
    } catch (e) {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists && holdsLease(snap.data(), holder, now())) tx.update(ref, {refreshLease: null});
      });
      const kind = classifyRefreshFailure(e && e.status, e && e.body);
      throw new TokenError(kind === "invalid" ? "refresh_invalid" : "refresh_failed", "Shopify token refresh failed.");
    }
    // Store whatever Shopify just issued: it is the newest pair. If our lease
    // ran out and another worker refreshed meanwhile, the pair with the later
    // expiry wins; either refresh token is still accepted by Shopify.
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const cur = snap.exists ? snap.data() : {};
      if (!holdsLease(cur, holder, now()) && num(cur.accessTokenExpiresAt) >= tokens.accessTokenExpiresAtMs) return;
      tx.update(ref, {...sealedTokenFields(keyring, shop, tokens), refreshLease: null, updatedAt: now()});
    });
    return tokens.accessToken;
  }
  throw new TokenError("lease_busy", "Another worker is refreshing this shop's token. Try again shortly.");
}

module.exports = {REFRESH_MARGIN_MS, LEASE_MS, MAX_WAITS, AUTH_FAILURES_FOR_REAUTH, AUTH_FAILURE_SPAN_MS, TokenError,
  decide, takeLease, holdsLease, classifyRefreshFailure, authFailureUpdate, sealedTokenFields, getAccessToken};

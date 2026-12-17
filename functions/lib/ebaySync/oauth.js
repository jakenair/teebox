"use strict";
// eBay sign-in for sellers (2026-12-17). The seller signs in on eBay's own page
// and approves; TeeBox never sees a password or an API key.
//
// What we ask for: who they are (commerce.identity.readonly) and nothing else.
// That proves which eBay store is theirs. The listings themselves are read
// through eBay's public Browse API, the same way the Bay Golf sync reads them,
// so TeeBox can't see orders, buyers or messages and can't change anything.
//
// The token is kept, sealed, for one reason: once a day it is used to confirm
// the seller hasn't taken the permission back on eBay.
// Nothing here logs or returns a token, a code or eBay's response body.

const crypto = require("node:crypto");
const {encryptToken, decryptToken} = require("../shopify/tokenCrypto");

const AUTH = "https://auth.ebay.com/oauth2/authorize";
const TOKEN = "https://api.ebay.com/identity/v1/oauth2/token";
const IDENTITY = "https://apiz.ebay.com/commerce/identity/v1/user/";
const PUBLIC_KEY = "https://api.ebay.com/commerce/notification/v1/public_key/";
const SCOPES = ["https://api.ebay.com/oauth/api_scope/commerce.identity.readonly"];

class EbayError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

const aad = (uid) => Buffer.from(`teebox-ebay|${uid}|refresh`, "utf8");
const seal = (keyring, uid, token) => encryptToken(keyring, token, aad(uid));
const unseal = (keyring, uid, envelope) => decryptToken(keyring, envelope, aad(uid));

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

function consentUrl({appId, ruName, state}) {
  return AUTH + "?" + new URLSearchParams({client_id: appId, redirect_uri: ruName, response_type: "code", scope: SCOPES.join(" "), state, prompt: "login"}).toString();
}

async function tokenCall({keys, fetch}, form) {
  let r; let j = {};
  try {
    r = await fetch(TOKEN, {method: "POST", signal: AbortSignal.timeout(10000),
      headers: {"Content-Type": "application/x-www-form-urlencoded", "Authorization": "Basic " + Buffer.from(keys.appId + ":" + keys.certId).toString("base64")},
      body: new URLSearchParams(form).toString()});
    j = await r.json();
  } catch (_e) { if (!r) throw new EbayError("ebay_unreachable"); }
  if (r.ok) return j;
  // invalid_grant = the seller took the permission back, or it ran out.
  throw new EbayError(j.error === "invalid_grant" ? "permission_gone" : "ebay_refused");
}

/** @return {Promise<{refreshToken: string, refreshExpiresAtMs: number|null, accessToken: string}>} */
async function exchangeCode(ctx, {code, ruName, nowMs}) {
  const j = await tokenCall(ctx, {grant_type: "authorization_code", code, redirect_uri: ruName});
  if (!j.refresh_token || !j.access_token) throw new EbayError("ebay_refused");
  const s = Number(j.refresh_token_expires_in);
  return {refreshToken: j.refresh_token, accessToken: j.access_token, refreshExpiresAtMs: s > 0 ? nowMs + s * 1000 : null};
}

async function refreshAccess(ctx, refreshToken) {
  const j = await tokenCall(ctx, {grant_type: "refresh_token", refresh_token: refreshToken, scope: SCOPES.join(" ")});
  if (!j.access_token) throw new EbayError("ebay_refused");
  return j.access_token;
}

/** Who signed in. Only the two ids are kept; the rest of eBay's answer (name, address) is dropped here. */
async function whoAmI({fetch}, accessToken) {
  let r;
  try { r = await fetch(IDENTITY, {signal: AbortSignal.timeout(10000), headers: {"Authorization": "Bearer " + accessToken, "Accept": "application/json"}}); } catch (_e) { throw new EbayError("ebay_unreachable"); }
  if (!r.ok) throw new EbayError(r.status === 401 || r.status === 403 ? "permission_gone" : "ebay_refused");
  const j = await r.json();
  const username = String(j.username || "").trim(); const userId = String(j.userId || "").trim();
  if (!/^[A-Za-z0-9._*-]{1,64}$/.test(username)) throw new EbayError("no_username");
  return {username, userId: userId.slice(0, 80)};
}

// ── eBay's account-closure notices ──────────────────────────────────────────

/** eBay checks our address by asking for this answer. Pure. */
function challengeResponse({challengeCode, verificationToken, endpoint}) {
  return crypto.createHash("sha256").update(challengeCode).update(verificationToken).update(endpoint).digest("hex");
}

/** "-----BEGIN PUBLIC KEY-----xxxx-----END PUBLIC KEY-----" on one line -> PEM. */
function pem(key) {
  const body = String(key || "").replace(/-----(BEGIN|END) PUBLIC KEY-----/g, "").replace(/\s+/g, "");
  return `-----BEGIN PUBLIC KEY-----\n${(body.match(/.{1,64}/g) || []).join("\n")}\n-----END PUBLIC KEY-----\n`;
}

const keyCache = new Map();
/** Was this notice really signed by eBay? @return {Promise<boolean>} */
async function noticeIsFromEbay({fetch, appToken}, {rawBody, signatureHeader}) {
  let h;
  try { h = JSON.parse(Buffer.from(String(signatureHeader || ""), "base64").toString("utf8")); } catch (_e) { return false; }
  const kid = String((h && h.kid) || "");
  if (!/^[A-Za-z0-9-]{8,80}$/.test(kid) || !h.signature) return false;
  let k = keyCache.get(kid);
  if (!k) {
    const r = await fetch(PUBLIC_KEY + kid, {signal: AbortSignal.timeout(8000), headers: {"Authorization": "Bearer " + await appToken(), "Accept": "application/json"}});
    if (r.status === 404 || r.status === 400) return false;
    if (!r.ok) throw new EbayError("ebay_unreachable"); // ask eBay to send it again
    k = await r.json();
    keyCache.set(kid, k);
  }
  const digest = /^SHA-?256$/i.test(k.digest || "") ? "sha256" : "sha1";
  try { return crypto.createVerify(digest).update(rawBody).verify(pem(k.key), String(h.signature), "base64"); } catch (_e) { return false; }
}

module.exports = {SCOPES, EbayError, seal, unseal, sha, consentUrl, exchangeCode, refreshAccess, whoAmI, challengeResponse, noticeIsFromEbay, _keys: keyCache};

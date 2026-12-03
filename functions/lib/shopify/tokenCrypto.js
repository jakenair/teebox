"use strict";
// Shopify token encryption at rest (design 2.5). AES-256-GCM with a 32-byte
// key the caller supplies (in production: the Secret Manager secret
// SHOPIFY_TOKEN_KEY, bound with defineSecret to the Shopify functions only).
//
// Envelope (a string, safe to store):  stk1.<keyId>.<iv>.<ciphertext>.<tag>
//   stk1    format version
//   keyId   first 8 hex chars of SHA-256 of the key: says which key sealed it
//   iv, ciphertext, tag   base64url; iv is 12 random bytes, tag 16 bytes
// Additional authenticated data binds a ciphertext to one shop and one field,
// so a value copied to another shop's document, or from the refresh field to
// the access field, will not decrypt.
//
// Rotation: build the keyring with the new key first and the old one after.
// New writes use the first key; old envelopes still open with the old one;
// needsReseal() says which stored values to rewrite. Then drop the old key.
//
// Never log a key, a token or an envelope.

const crypto = require("node:crypto");

const FORMAT = "stk1";

class TokenCryptoError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** A 32-byte key from 64 hex characters or base64 / base64url. The value is never echoed. */
function parseKey(value) {
  if (Buffer.isBuffer(value)) {
    if (value.length !== 32) throw new TokenCryptoError("bad_key_length");
    return Buffer.from(value);
  }
  const s = String(value == null ? "" : value).trim();
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) buf = Buffer.from(s, "hex");
  else if (/^[A-Za-z0-9+/_-]{43}={0,1}$/.test(s)) buf = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (!buf || buf.length !== 32) throw new TokenCryptoError("bad_key_length");
  return buf;
}

function keyId(key) { return crypto.createHash("sha256").update(key).digest("hex").slice(0, 8); }

/**
 * @param {Array<string|Buffer>} keys newest first
 * @return {{currentId: string, keys: Map<string, Buffer>}}
 */
function makeKeyring(keys) {
  const list = (Array.isArray(keys) ? keys : [keys]).filter((k) => k != null && k !== "");
  if (!list.length) throw new TokenCryptoError("no_key");
  const map = new Map();
  for (const k of list) {
    const buf = parseKey(k);
    const id = keyId(buf);
    if (!map.has(id)) map.set(id, buf);
  }
  return {currentId: keyId(parseKey(list[0])), keys: map};
}

/** The additional authenticated data for one stored token. */
function aadFor(shopDomain, field) {
  if (!shopDomain || !field) throw new TokenCryptoError("bad_aad");
  return Buffer.from(`teebox-shopify|${shopDomain}|${field}`, "utf8");
}

const b64u = (b) => Buffer.from(b).toString("base64url");

function encryptToken(keyring, plaintext, aad, randomBytes = crypto.randomBytes) {
  if (typeof plaintext !== "string" || !plaintext) throw new TokenCryptoError("bad_plaintext");
  const key = keyring.keys.get(keyring.currentId);
  const iv = randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return [FORMAT, keyring.currentId, b64u(iv), b64u(ct), b64u(c.getAuthTag())].join(".");
}

function parseEnvelope(envelope) {
  const parts = typeof envelope === "string" ? envelope.split(".") : [];
  if (parts.length !== 5 || parts[0] !== FORMAT || !/^[0-9a-f]{8}$/.test(parts[1])) throw new TokenCryptoError("bad_envelope");
  const [, kid, iv, ct, tag] = parts;
  const dec = (s) => (/^[A-Za-z0-9_-]*$/.test(s) ? Buffer.from(s, "base64url") : null);
  const out = {kid, iv: dec(iv), ct: dec(ct), tag: dec(tag)};
  if (!out.iv || out.iv.length !== 12 || !out.tag || out.tag.length !== 16 || !out.ct || !out.ct.length) {
    throw new TokenCryptoError("bad_envelope");
  }
  return out;
}

function decryptToken(keyring, envelope, aad) {
  const e = parseEnvelope(envelope);
  const key = keyring.keys.get(e.kid);
  if (!key) throw new TokenCryptoError("unknown_key");
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key, e.iv, {authTagLength: 16});
    d.setAAD(aad);
    d.setAuthTag(e.tag);
    return Buffer.concat([d.update(e.ct), d.final()]).toString("utf8");
  } catch (_e) {
    throw new TokenCryptoError("decrypt_failed");
  }
}

/** Was this envelope sealed with an older key? */
function needsReseal(keyring, envelope) {
  return parseEnvelope(envelope).kid !== keyring.currentId;
}

module.exports = {FORMAT, TokenCryptoError, parseKey, keyId, makeKeyring, aadFor, encryptToken, decryptToken,
  needsReseal, parseEnvelope};

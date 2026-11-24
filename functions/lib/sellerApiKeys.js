"use strict";
// Seller API v1: keys. Founder decisions 2026-11-20.
//
// Two keys on every request:
//   X-TeeBox-Partner-Key: pk_live_...       issued by TeeBox to an approved partner
//   Authorization: Bearer sk_conn_live_...  created by a seller for ONE partner
// A connection key only works together with the partner key it was made for,
// so a leaked connection key is useless to anyone else.
//
// Storage (server-only collections; firestore.rules deny all client access):
//   apiPartners/{partnerId}       name, status active|disabled, mode, keyHash|null, keyLast4,
//                                 liveApproved (live only: true = the founder let this partner go live)
//   apiConnections/{connectionId} uid, partnerId, status active|revoked, keyHash, keyLast4
//   apiConsents/{id}              append-only record of every grant and revoke (lib/sellerApiConsent.js)
//   apiKeys/{sha256(key)}         {kind: "partner", partnerId} | {kind: "connection", connectionId, partnerId, uid}
// Only the SHA-256 of a key is stored; the key itself is shown once.
//
// KILL SWITCH: setting apiPartners/{id}.status = "disabled" refuses that
// partner's key AND every seller connection made for it on the very next
// request (both are read fresh on every request, never cached). Setting
// liveApproved to anything but true does the same on live.

const crypto = require("node:crypto");
const {checkConsent} = require("./sellerApiConsent");

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const KEY_RE = /^(pk_(live|test)_|sk_conn_(live|test)_)[0-9A-Za-z]{43}$/;

class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status; this.code = code; this.extra = extra || null;
  }
}

/** 43 base62 chars = 256 bits of randomness. */
function randomToken(bytes = crypto.randomBytes(64)) {
  let out = "";
  for (let i = 0; out.length < 43; i++) {
    if (i >= bytes.length) { bytes = crypto.randomBytes(64); i = 0; }
    const b = bytes[i];
    if (b < 248) out += ALPHABET[b % 62]; // rejection sampling, no modulo bias
  }
  return out;
}

function newKey(prefix) { return prefix + randomToken(); }
function hashKey(key) { return crypto.createHash("sha256").update(String(key)).digest("hex"); }
function last4(key) { return String(key).slice(-4); }
function keyMode(key) {
  const m = String(key).match(/^(?:pk|sk_conn)_(live|test)_/);
  return m ? m[1] : null;
}

const PARTNER_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
/** Live is for partners the founder approved; the sandbox needs no approval. */
const mayUse = (cfg, partner) => !(cfg && cfg.live) || (!!partner && partner.liveApproved === true);

const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : 0);

/** Suspended right now (admin suspendUser). Pure. */
function isSuspended(user, nowMs) {
  if (!user || user.suspended !== true) return false;
  const until = ms(user.suspendedUntil);
  return until === 0 || until > nowMs;
}

/**
 * Was this connection made before the seller's sessions were last reset?
 * Firebase moves tokensValidAfterTime on a password change or reset, and on
 * every server-side sign-out (ban, account recovery), so a key made during a
 * takeover dies with the sessions. Pure.
 */
function predatesSessionReset(connection, authUser) {
  const reset = authUser && authUser.tokensValidAfterTime ? Date.parse(authUser.tokensValidAfterTime) : 0;
  const made = ms(connection && connection.createdAt);
  return reset > 0 && made > 0 && made < reset;
}

/**
 * Record that a connection died with a session reset: marked revoked, its key
 * removed, logged with the consents. Once only.
 * @return {Promise<object|null>} what to tell the owner, or null if already done
 */
async function revokeAfterReset({db, FieldValue}, connectionId) {
  const ref = db.doc(`apiConnections/${connectionId}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.data().status !== "active") return null;
    const c = snap.data();
    tx.update(ref, {status: "revoked", revokedAt: FieldValue.serverTimestamp(), revokedReason: "session_reset"});
    tx.delete(db.doc(`apiKeys/${c.keyHash}`));
    tx.set(db.collection("apiConsents").doc(), {event: "revoked", uid: c.uid, partnerId: c.partnerId,
      partnerName: c.partnerName || c.partnerId, connectionId, method: "session_reset", at: FieldValue.serverTimestamp()});
    return {connectionId, uid: c.uid, partnerName: c.partnerName || c.partnerId, keyLast4: c.keyLast4};
  });
}

function header(headers, name) {
  const h = headers || {};
  const v = h[name] !== undefined ? h[name] : h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : (v == null ? "" : String(v));
}

/**
 * Read and check the two keys' shape. No database access. The keys' own prefix
 * decides the environment, so this runs before any database handle is chosen.
 * @return {{pk: string, ck: string, mode: "live"|"test"}}
 */
function readKeys(headers) {
  const pk = header(headers, "x-teebox-partner-key").trim();
  const bearer = header(headers, "authorization").trim();
  const ck = bearer.replace(/^Bearer\s+/i, "");
  if (!pk) throw new ApiError(401, "missing_partner_key", "Send your partner key in the X-TeeBox-Partner-Key header.");
  if (!bearer || ck === bearer) throw new ApiError(401, "missing_connection_key", "Send the seller's connection key as: Authorization: Bearer sk_conn_...");
  if (!KEY_RE.test(pk) || !pk.startsWith("pk_")) throw new ApiError(401, "invalid_partner_key", "That partner key isn't valid.");
  if (!KEY_RE.test(ck) || !ck.startsWith("sk_conn_")) throw new ApiError(401, "invalid_connection_key", "That connection key isn't valid.");
  const mode = keyMode(pk);
  if (mode !== keyMode(ck)) {
    throw new ApiError(401, "wrong_environment", "Use a test partner key with a test connection key, or a live one with a live one. They can't be mixed.");
  }
  return {pk, ck, mode: mode === "live" ? "live" : "test"};
}

/**
 * Authenticate a request. Reads the partner, the connection and the seller
 * fresh every time (that is what makes the kill switch instant). `db` must be
 * the handle for the keys' own environment.
 * @return {Promise<{partnerId, partner, connectionId, connection, uid, user}>}
 */
async function authenticate({db, auth, cfg, nowMs, FieldValue, notifyDisconnected}, {pk, ck}) {
  if (keyMode(pk) !== cfg.mode || keyMode(ck) !== cfg.mode) {
    throw new ApiError(401, "wrong_environment", "These keys belong to the other environment.");
  }
  const [pSnap, cSnap] = await Promise.all([
    db.doc(`apiKeys/${hashKey(pk)}`).get(), db.doc(`apiKeys/${hashKey(ck)}`).get()]);
  const pRef = pSnap.exists ? pSnap.data() : null;
  const cRef = cSnap.exists ? cSnap.data() : null;
  if (!pRef || pRef.kind !== "partner") throw new ApiError(401, "invalid_partner_key", "That partner key isn't valid.");
  if (!cRef || cRef.kind !== "connection") throw new ApiError(401, "invalid_connection_key", "That connection key isn't valid, or the seller revoked it.");

  const [partnerSnap, connSnap] = await Promise.all([
    db.doc(`apiPartners/${pRef.partnerId}`).get(), db.doc(`apiConnections/${cRef.connectionId}`).get()]);
  const partner = partnerSnap.exists ? partnerSnap.data() : null;
  const connection = connSnap.exists ? connSnap.data() : null;
  if (!partner || partner.keyHash !== hashKey(pk)) throw new ApiError(401, "invalid_partner_key", "That partner key isn't valid (it may have been replaced).");
  if (partner.status !== "active") {
    throw new ApiError(403, "partner_disabled", "This partner's API access is paused. Contact TeeBox.");
  }
  if (!mayUse(cfg, partner)) {
    throw new ApiError(403, "partner_not_live", "TeeBox hasn't approved this partner for the live API. Use your test keys.");
  }
  if (!connection || connection.keyHash !== hashKey(ck)) throw new ApiError(401, "invalid_connection_key", "That connection key isn't valid, or the seller revoked it.");
  if (connection.status !== "active") throw new ApiError(401, "connection_revoked", "The seller disconnected this tool. Ask them to connect it again in TeeBox.");
  if (connection.partnerId !== pRef.partnerId) {
    throw new ApiError(403, "connection_partner_mismatch", "This connection key was made for a different tool.");
  }

  const uid = connection.uid;
  let authUser;
  try { authUser = await auth.getUser(uid); } catch (_e) {
    throw new ApiError(401, "seller_not_found", "The seller's TeeBox account no longer exists.");
  }
  if (authUser.disabled) throw new ApiError(403, "seller_disabled", "The seller's TeeBox account is disabled.");
  if (predatesSessionReset(connection, authUser)) {
    if (FieldValue) {
      const gone = await revokeAfterReset({db, FieldValue}, cRef.connectionId);
      if (gone && notifyDisconnected) await Promise.resolve(notifyDisconnected(gone)).catch(() => {});
    }
    throw new ApiError(401, "connection_revoked", "The seller secured their account after connecting this tool. Ask them to connect it again in TeeBox.");
  }
  const uSnap = await db.doc(`users/${uid}`).get();
  const user = uSnap.exists ? (uSnap.data() || {}) : {};
  if (user.banned === true || isSuspended(user, nowMs ? nowMs() : Date.now())) {
    throw new ApiError(403, "seller_disabled", "The seller's TeeBox account can't list items.");
  }

  return {live: cfg.live === true, partnerId: pRef.partnerId, partner, connectionId: cRef.connectionId, connection, uid, user, authUser};
}

/**
 * Is this request still allowed, right now? Called inside the transaction that
 * writes (before any write), because authenticate() ran before slow work such
 * as photo downloads: a ban, kill switch, rotation or disconnect in between
 * must stop the write (2026-11-23). The sign-in reset is read just before.
 */
async function recheck({db, auth, nowMs}, ctx, tx) {
  let authUser;
  try { authUser = await auth.getUser(ctx.uid); } catch (_e) {
    throw new ApiError(401, "seller_not_found", "The seller's TeeBox account no longer exists.");
  }
  const [pSnap, cSnap, uSnap] = await tx.getAll(db.doc(`apiPartners/${ctx.partnerId}`),
      db.doc(`apiConnections/${ctx.connectionId}`), db.doc(`users/${ctx.uid}`));
  const partner = pSnap.exists ? pSnap.data() : null;
  const connection = cSnap.exists ? cSnap.data() : null;
  if (!partner || partner.keyHash !== ctx.partner.keyHash) throw new ApiError(401, "invalid_partner_key", "That partner key isn't valid (it may have been replaced).");
  if (partner.status !== "active") throw new ApiError(403, "partner_disabled", "This partner's API access is paused. Contact TeeBox.");
  if (!mayUse({live: ctx.live}, partner)) throw new ApiError(403, "partner_not_live", "TeeBox hasn't approved this partner for the live API. Use your test keys.");
  if (!connection || connection.status !== "active" || connection.keyHash !== ctx.connection.keyHash || predatesSessionReset(connection, authUser)) {
    throw new ApiError(401, "connection_revoked", "The seller disconnected this tool. Ask them to connect it again in TeeBox.");
  }
  const user = uSnap.exists ? uSnap.data() : {};
  if (authUser.disabled || user.banned === true || isSuspended(user, nowMs ? nowMs() : Date.now())) {
    throw new ApiError(403, "seller_disabled", "The seller's TeeBox account can't list items.");
  }
}

/**
 * Issue a partner (admin only). Returns the key ONCE. With key: false the
 * partner is recorded without one (a live partner before its first key).
 */
async function createPartner({db, FieldValue, cfg}, {partnerId, name, contactEmail, liveApproved = false, key: withKey = true}) {
  if (!PARTNER_ID_RE.test(String(partnerId || ""))) throw new Error("partnerId: lowercase letters, digits, dashes (2-40)");
  if (!name) throw new Error("name required");
  const ref = db.doc(`apiPartners/${partnerId}`);
  const key = withKey ? newKey(cfg.partnerPrefix) : null;
  const h = key ? hashKey(key) : null;
  await db.runTransaction(async (tx) => {
    if ((await tx.get(ref)).exists) throw new Error(`partner ${partnerId} already exists (use rotate)`);
    tx.set(ref, {name: String(name).slice(0, 80), contactEmail: String(contactEmail || "").slice(0, 200),
      status: "active", mode: cfg.mode, keyHash: h, keyLast4: key ? last4(key) : null,
      ...(cfg.live ? {liveApproved: liveApproved === true} : {}),
      createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    if (h) tx.set(db.doc(`apiKeys/${h}`), {kind: "partner", partnerId, createdAt: FieldValue.serverTimestamp()});
  });
  return {partnerId, key};
}

/**
 * Replace a partner's key; the old key stops working immediately. A live key
 * is only made for a partner that is approved for live.
 */
async function rotatePartnerKey({db, FieldValue, cfg}, {partnerId}) {
  const ref = db.doc(`apiPartners/${partnerId}`);
  const key = newKey(cfg.partnerPrefix);
  const h = hashKey(key);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error(`no partner ${partnerId}`);
    if (!mayUse(cfg, snap.data())) throw new Error(`partner ${partnerId} is not approved for live`);
    if (snap.data().keyHash) tx.delete(db.doc(`apiKeys/${snap.data().keyHash}`));
    tx.set(db.doc(`apiKeys/${h}`), {kind: "partner", partnerId, createdAt: FieldValue.serverTimestamp()});
    tx.update(ref, {keyHash: h, keyLast4: last4(key), updatedAt: FieldValue.serverTimestamp()});
  });
  return {partnerId, key};
}

/** Take a partner's key away. Its seller connections stay, but nothing can use them. */
async function revokePartnerKey({db, FieldValue}, {partnerId}) {
  const ref = db.doc(`apiPartners/${partnerId}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error(`no partner ${partnerId}`);
    const h = snap.data().keyHash;
    if (!h) return {partnerId, revoked: false};
    tx.delete(db.doc(`apiKeys/${h}`));
    tx.update(ref, {keyHash: null, keyLast4: null, keyRevokedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    return {partnerId, revoked: true};
  });
}

/** Let a partner use live, or stop it at once. Live database only. */
async function setPartnerLive({db, FieldValue, cfg}, {partnerId, approved, name, contactEmail}) {
  if (!cfg.live) throw new Error("live approval is for the live environment");
  if (typeof approved !== "boolean") throw new Error("approved must be true or false");
  const ref = db.doc(`apiPartners/${partnerId}`);
  if (!(await ref.get()).exists) {
    if (!approved) throw new Error(`no live partner ${partnerId}`);
    await createPartner({db, FieldValue, cfg}, {partnerId, name, contactEmail, liveApproved: true, key: false});
  } else {
    await ref.update({liveApproved: approved, liveChangedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
  }
  return {partnerId, liveApproved: approved};
}

/** The kill switch. status "disabled" pauses the partner and all its connections. */
async function setPartnerStatus({db, FieldValue}, {partnerId, status, reason}) {
  if (!["active", "disabled"].includes(status)) throw new Error("status must be active or disabled");
  const ref = db.doc(`apiPartners/${partnerId}`);
  if (!(await ref.get()).exists) throw new Error(`no partner ${partnerId}`);
  await ref.update({status, statusReason: String(reason || "").slice(0, 200),
    statusChangedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
  return {partnerId, status};
}

const CONNECTS_PER_DAY = 10; // per seller per tool

/**
 * A seller connects a tool: one connection key for one active partner.
 * Called from the createApiConnection callable (signed-in seller). One
 * transaction on the seller's slot for this tool, so parallel calls can't
 * leave two working keys; capped per day.
 */
async function createConnection({db, FieldValue, Timestamp, cfg, nowMs}, {uid, partnerId, consent, method}) {
  let agreed;
  try { agreed = checkConsent(consent, method); } catch (_e) {
    throw new ApiError(400, "consent_required", "Review what this tool can do and agree before connecting it.");
  }
  const pid = String(partnerId || "");
  if (!PARTNER_ID_RE.test(pid)) throw new ApiError(404, "partner_not_found", "That tool isn't available to connect.");
  const now = nowMs ? nowMs() : Date.now();
  const key = newKey(cfg.connectionPrefix);
  const h = hashKey(key);
  const ref = db.collection("apiConnections").doc();
  const slotRef = db.doc(`apiConnectionSlots/${uid}_${pid}`);
  const out = await db.runTransaction(async (tx) => {
    const [pSnap, slotSnap, uSnap] = await Promise.all([
      tx.get(db.doc(`apiPartners/${pid}`)), tx.get(slotRef), tx.get(db.doc(`users/${uid}`))]);
    if (!pSnap.exists || pSnap.data().status !== "active" || !mayUse(cfg, pSnap.data())) throw new ApiError(404, "partner_not_found", "That tool isn't available to connect.");
    const user = uSnap.exists ? uSnap.data() : {};
    if (user.banned === true || isSuspended(user, now)) throw new ApiError(403, "seller_disabled", "This account can't connect tools.");
    const slot = slotSnap.exists ? slotSnap.data() : {};
    const fresh = !(now - (Number(slot.windowStart) || 0) < 864e5);
    const count = fresh ? 0 : Number(slot.count) || 0;
    if (count >= CONNECTS_PER_DAY) throw new ApiError(429, "too_many_connections", "You've connected this tool too many times today. Try again tomorrow.");
    const oldRef = slot.connectionId ? db.doc(`apiConnections/${slot.connectionId}`) : null;
    const old = oldRef ? await tx.get(oldRef) : null;
    const replaces = !!(old && old.exists && old.data().status === "active");
    const partnerName = pSnap.data().name || pid;
    // One live connection per seller per tool: connecting again replaces the old key.
    if (replaces) {
      tx.update(oldRef, {status: "revoked", revokedAt: FieldValue.serverTimestamp(), revokedReason: "replaced"});
      tx.delete(db.doc(`apiKeys/${old.data().keyHash}`));
      tx.set(db.collection("apiConsents").doc(), {event: "revoked", uid, partnerId: pid, partnerName: old.data().partnerName || pid,
        connectionId: oldRef.id, method: "replaced_by_new_connection", at: FieldValue.serverTimestamp()});
    }
    tx.set(ref, {uid, partnerId: pid, partnerName, status: "active",
      mode: cfg.mode, keyHash: h, keyLast4: last4(key), createdAt: FieldValue.serverTimestamp(),
      consent: {...agreed, at: FieldValue.serverTimestamp()}});
    // When and how the seller authorized this tool. Same transaction as the
    // key: one can't exist without the other.
    tx.set(db.collection("apiConsents").doc(), {event: "granted", uid, partnerId: pid, partnerName, connectionId: ref.id,
      ...agreed, at: FieldValue.serverTimestamp()});
    tx.set(db.doc(`apiKeys/${h}`), {kind: "connection", connectionId: ref.id, partnerId: pid, uid,
      createdAt: FieldValue.serverTimestamp()});
    tx.set(slotRef, {connectionId: ref.id, count: count + 1, windowStart: fresh ? now : slot.windowStart,
      updatedAt: FieldValue.serverTimestamp()});
    return {partnerName, replaced: replaces ? 1 : 0};
  });
  return {connectionId: ref.id, partnerId: pid, partnerName: out.partnerName, key, replaced: out.replaced};
}

/** A seller disconnects a tool. Only the owner can revoke. */
async function revokeConnection({db, FieldValue}, {uid, connectionId, method}) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(connectionId || ""))) throw new ApiError(404, "connection_not_found", "No such connection.");
  const ref = db.doc(`apiConnections/${connectionId}`);
  const snap = await ref.get();
  if (!snap.exists || snap.data().uid !== uid) throw new ApiError(404, "connection_not_found", "No such connection.");
  if (snap.data().status === "revoked") return {connectionId, status: "revoked"};
  const batch = db.batch();
  batch.update(ref, {status: "revoked", revokedAt: FieldValue.serverTimestamp(), revokedReason: "seller"});
  batch.delete(db.doc(`apiKeys/${snap.data().keyHash}`));
  batch.set(db.collection("apiConsents").doc(), {event: "revoked", uid, partnerId: snap.data().partnerId,
    partnerName: snap.data().partnerName || snap.data().partnerId, connectionId: ref.id,
    method: String(method || "connected_tools_screen").slice(0, 40), at: FieldValue.serverTimestamp()});
  await batch.commit();
  return {connectionId, status: "revoked"};
}

/** The seller's connections, for Profile > Connected tools. Never returns keys. */
async function listConnections({db, auth, FieldValue, notifyDisconnected}, {uid}) {
  const q = db.collection("apiConnections").where("uid", "==", uid);
  let snap = await q.get();
  // A key that died with a session reset must not look connected.
  if (auth && FieldValue) {
    const authUser = await auth.getUser(uid);
    const dead = snap.docs.filter((d) => d.data().status === "active" && predatesSessionReset(d.data(), authUser));
    for (const d of dead) {
      const gone = await revokeAfterReset({db, FieldValue}, d.id);
      if (gone && notifyDisconnected) await Promise.resolve(notifyDisconnected(gone)).catch(() => {});
    }
    if (dead.length) snap = await q.get();
  }
  return snap.docs.map((d) => {
    const c = d.data();
    const ms = (t) => (t && t.toMillis ? t.toMillis() : null);
    return {connectionId: d.id, partnerId: c.partnerId, partnerName: c.partnerName, status: c.status,
      keyLast4: c.keyLast4, createdAt: ms(c.createdAt), lastUsedAt: ms(c.lastUsedAt), revokedAt: ms(c.revokedAt),
      authorizedHow: (c.consent && c.consent.method) || null, authorizedOn: (c.consent && c.consent.surface) || null};
  }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** Active partners a seller can connect to; on live, only the approved ones. */
async function listPartners({db, cfg}) {
  const snap = await db.collection("apiPartners").where("status", "==", "active").get();
  return snap.docs.filter((d) => mayUse(cfg, d.data())).map((d) => ({partnerId: d.id, name: d.data().name || d.id}))
      .sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = {
  ApiError, readKeys, authenticate, recheck, createPartner, rotatePartnerKey, revokePartnerKey, setPartnerLive, setPartnerStatus,
  createConnection, revokeConnection, listConnections, listPartners,
  newKey, hashKey, keyMode, randomToken, header, KEY_RE, PARTNER_ID_RE, isSuspended, predatesSessionReset, revokeAfterReset, CONNECTS_PER_DAY,
};

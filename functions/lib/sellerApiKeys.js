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
//   apiPartners/{partnerId}       name, status active|disabled, mode, keyHash, keyLast4
//   apiConnections/{connectionId} uid, partnerId, status active|revoked, keyHash, keyLast4
//   apiConsents/{id}              append-only record of every grant and revoke (lib/sellerApiConsent.js)
//   apiKeys/{sha256(key)}         {kind: "partner", partnerId} | {kind: "connection", connectionId, partnerId, uid}
//                                 | {kind: "revoked_connection", connectionId, partnerId, revokedAt, revokedReason}
// Only the SHA-256 of a key is stored; the key itself is shown once.
//
// REVOKED KEYS (2026-12-05): a disconnected or replaced connection key leaves
// a tombstone under its hash instead of nothing, so the API can answer
// connection_revoked (as documented) rather than invalid_connection_key. A
// tombstone never authenticates: authenticate() only accepts kind "connection".
//
// KILL SWITCH: setting apiPartners/{id}.status = "disabled" refuses that
// partner's key AND every seller connection made for it on the very next
// request (both are read fresh on every request, never cached).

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
 * Replace a connection key's record with a tombstone (in a transaction or
 * batch). The tombstone carries no uid, so nothing that looks keys up by
 * seller finds it, and it can't be used to sign in.
 */
function tombstoneKey(w, {db, FieldValue}, keyHash, connectionId, partnerId, reason) {
  if (!keyHash) return;
  w.set(db.doc(`apiKeys/${keyHash}`), {kind: "revoked_connection", connectionId, partnerId: String(partnerId || ""),
    revokedReason: String(reason || "seller").slice(0, 40), revokedAt: FieldValue.serverTimestamp()});
}

const REVOKED_MESSAGES = {
  replaced: "The seller connected this tool again, which replaced this key. Ask them for the new key.",
  session_reset: "The seller secured their account after connecting this tool. Ask them to connect it again in TeeBox.",
};
const revokedError = (reason) => new ApiError(401, "connection_revoked",
    REVOKED_MESSAGES[reason] || "The seller disconnected this tool. Ask them to connect it again in TeeBox.");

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
    tombstoneKey(tx, {db, FieldValue}, c.keyHash, connectionId, c.partnerId, "session_reset");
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
  const revoked = !!cRef && cRef.kind === "revoked_connection";
  if (!cRef || (cRef.kind !== "connection" && !revoked)) throw new ApiError(401, "invalid_connection_key", "That connection key isn't valid.");

  const [partnerSnap, connSnap] = await Promise.all([
    db.doc(`apiPartners/${pRef.partnerId}`).get(),
    revoked ? Promise.resolve(null) : db.doc(`apiConnections/${cRef.connectionId}`).get()]);
  const partner = partnerSnap.exists ? partnerSnap.data() : null;
  const connection = connSnap && connSnap.exists ? connSnap.data() : null;
  if (!partner || partner.keyHash !== hashKey(pk)) throw new ApiError(401, "invalid_partner_key", "That partner key isn't valid (it may have been replaced).");
  if (partner.status !== "active") {
    throw new ApiError(403, "partner_disabled", "This partner's API access is paused. Contact TeeBox.");
  }
  // A revoked key is refused whatever else is true. Only the partner it was
  // made for learns that it was revoked; to anyone else it is just invalid.
  if (revoked) {
    if (cRef.partnerId !== pRef.partnerId) throw new ApiError(401, "invalid_connection_key", "That connection key isn't valid.");
    throw revokedError(cRef.revokedReason);
  }
  if (!connection || connection.keyHash !== hashKey(ck)) throw new ApiError(401, "invalid_connection_key", "That connection key isn't valid.");
  if (connection.status !== "active") throw revokedError(connection.revokedReason);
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

  return {partnerId: pRef.partnerId, partner, connectionId: cRef.connectionId, connection, uid, user, authUser};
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
  if (!connection || connection.status !== "active" || connection.keyHash !== ctx.connection.keyHash || predatesSessionReset(connection, authUser)) {
    throw new ApiError(401, "connection_revoked", "The seller disconnected this tool. Ask them to connect it again in TeeBox.");
  }
  const user = uSnap.exists ? uSnap.data() : {};
  if (authUser.disabled || user.banned === true || isSuspended(user, nowMs ? nowMs() : Date.now())) {
    throw new ApiError(403, "seller_disabled", "The seller's TeeBox account can't list items.");
  }
}

/**
 * Issue a partner (admin only; scripts/api-partner.cjs). Returns the key ONCE.
 */
// testOnly (2026-12-03): a partner only test accounts can see and connect to,
// for checking Connected tools on live without showing a QA tool to sellers.
// testOnlyUids (2026-12-05): a test-only partner is also shown to, and can be
// connected by, exactly these sellers (the founder enters them on /admin/api/).
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TEST_ONLY_UIDS_MAX = 25;

/**
 * Clean an allowlist of seller uids: an array or a comma/space/newline list.
 * Throws on anything that isn't a uid. Pure.
 * @return {string[]}
 */
function normalizeUidList(v) {
  const raw = Array.isArray(v) ? v : String(v == null ? "" : v).split(/[\s,]+/);
  const out = [];
  for (const x of raw) {
    const u = String(x == null ? "" : x).trim();
    if (!u) continue;
    if (!UID_RE.test(u)) throw new Error(`not a seller uid: ${u.slice(0, 40)}`);
    if (!out.includes(u)) out.push(u);
  }
  if (out.length > TEST_ONLY_UIDS_MAX) throw new Error(`at most ${TEST_ONLY_UIDS_MAX} seller uids`);
  return out;
}

/**
 * May this seller see and connect this partner? Everyone may, unless the
 * partner is test-only: then QA accounts and the partner's own allowlist. Pure.
 */
function partnerVisibleTo(p, {tester, uid} = {}) {
  if (!p || p.testOnly !== true) return true;
  if (tester === true) return true;
  return !!uid && Array.isArray(p.testOnlyUids) && p.testOnlyUids.includes(uid);
}

async function createPartner({db, FieldValue, cfg}, {partnerId, name, contactEmail, testOnly, testOnlyUids}) {
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(String(partnerId || ""))) throw new Error("partnerId: lowercase letters, digits, dashes (2-40)");
  if (!name) throw new Error("name required");
  const allow = testOnly === true ? normalizeUidList(testOnlyUids) : [];
  if (testOnly !== true && testOnlyUids != null && normalizeUidList(testOnlyUids).length) throw new Error("testOnlyUids needs testOnly");
  const ref = db.doc(`apiPartners/${partnerId}`);
  if ((await ref.get()).exists) throw new Error(`partner ${partnerId} already exists (use rotate)`);
  const key = newKey(cfg.partnerPrefix);
  const h = hashKey(key);
  const batch = db.batch();
  batch.set(ref, {name: String(name).slice(0, 80), contactEmail: String(contactEmail || "").slice(0, 200),
    status: "active", mode: cfg.mode, keyHash: h, keyLast4: last4(key), testOnly: testOnly === true,
    ...(testOnly === true ? {testOnlyUids: allow} : {}),
    createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
  batch.set(db.doc(`apiKeys/${h}`), {kind: "partner", partnerId, createdAt: FieldValue.serverTimestamp()});
  await batch.commit();
  return {partnerId, key};
}

/** Replace a partner's key; the old key stops working immediately. */
async function rotatePartnerKey({db, FieldValue, cfg}, {partnerId}) {
  const ref = db.doc(`apiPartners/${partnerId}`);
  const snap = await ref.get();
  if (!snap.exists) throw new Error(`no partner ${partnerId}`);
  const key = newKey(cfg.partnerPrefix);
  const h = hashKey(key);
  const batch = db.batch();
  batch.delete(db.doc(`apiKeys/${snap.data().keyHash}`));
  batch.set(db.doc(`apiKeys/${h}`), {kind: "partner", partnerId, createdAt: FieldValue.serverTimestamp()});
  batch.update(ref, {keyHash: h, keyLast4: last4(key), updatedAt: FieldValue.serverTimestamp()});
  await batch.commit();
  return {partnerId, key};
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
async function createConnection({db, FieldValue, Timestamp, cfg, nowMs}, {uid, partnerId, consent, method, tester}) {
  let agreed;
  try { agreed = checkConsent(consent, method); } catch (_e) {
    throw new ApiError(400, "consent_required", "Review what this tool can do and agree before connecting it.");
  }
  const pid = String(partnerId || "");
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(pid)) throw new ApiError(404, "partner_not_found", "That tool isn't available to connect.");
  const now = nowMs ? nowMs() : Date.now();
  const key = newKey(cfg.connectionPrefix);
  const h = hashKey(key);
  const ref = db.collection("apiConnections").doc();
  const slotRef = db.doc(`apiConnectionSlots/${uid}_${pid}`);
  const candidateIds = (await db.collection("apiConnections")
      .where("uid", "==", uid).where("partnerId", "==", pid).where("status", "==", "active").get()).docs.map((c) => c.id);
  const out = await db.runTransaction(async (tx) => {
    const [pSnap, slotSnap, uSnap] = await Promise.all([
      tx.get(db.doc(`apiPartners/${pid}`)), tx.get(slotRef), tx.get(db.doc(`users/${uid}`))]);
    if (!pSnap.exists || pSnap.data().status !== "active") throw new ApiError(404, "partner_not_found", "That tool isn't available to connect.");
    if (!partnerVisibleTo(pSnap.data(), {tester, uid})) throw new ApiError(404, "partner_not_found", "That tool isn't available to connect.");
    const user = uSnap.exists ? uSnap.data() : {};
    if (user.banned === true || isSuspended(user, now)) throw new ApiError(403, "seller_disabled", "This account can't connect tools.");
    const slot = slotSnap.exists ? slotSnap.data() : {};
    const fresh = !(now - (Number(slot.windowStart) || 0) < 864e5);
    const count = fresh ? 0 : Number(slot.count) || 0;
    if (count >= CONNECTS_PER_DAY) throw new ApiError(429, "too_many_connections", "You've connected this tool too many times today. Try again tomorrow.");
    // One live connection per seller per tool: connecting again replaces the
    // old key. 2026-12-02: found by asking the database for EVERY active
    // connection of this seller and tool, not only the one the slot names. A
    // connection made before slots existed (or whose slot was lost) used to
    // stay active next to the new one, so its key kept working.
    // The candidates are listed outside the transaction (the sandbox database
    // guard only allows document reads inside one) and each is re-read here,
    // so only one that is still active is retired.
    const ids = new Set(candidateIds);
    if (slot.connectionId) ids.add(String(slot.connectionId));
    const actives = (await Promise.all([...ids].map((id) => tx.get(db.doc(`apiConnections/${id}`)))))
        .filter((c) => c.exists && c.data().status === "active" && c.data().uid === uid && c.data().partnerId === pid);
    const partnerName = pSnap.data().name || pid;
    for (const old of actives) {
      tx.update(old.ref, {status: "revoked", revokedAt: FieldValue.serverTimestamp(), revokedReason: "replaced"});
      tombstoneKey(tx, {db, FieldValue}, old.data().keyHash, old.id, pid, "replaced");
      tx.set(db.collection("apiConsents").doc(), {event: "revoked", uid, partnerId: pid, partnerName: old.data().partnerName || pid,
        connectionId: old.id, method: "replaced_by_new_connection", at: FieldValue.serverTimestamp()});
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
    return {partnerName, replaced: actives.length};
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
  tombstoneKey(batch, {db, FieldValue}, snap.data().keyHash, ref.id, snap.data().partnerId, "seller");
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

/**
 * Active partners a seller can connect to. Test-only partners only for test
 * accounts and the sellers on that partner's allowlist.
 */
async function listPartners({db}, opts) {
  const who = {tester: !!(opts && opts.tester === true), uid: opts && opts.uid ? String(opts.uid) : ""};
  const snap = await db.collection("apiPartners").where("status", "==", "active").get();
  return snap.docs.filter((d) => partnerVisibleTo(d.data(), who))
      .map((d) => ({partnerId: d.id, name: d.data().name || d.id}))
      .sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = {
  ApiError, readKeys, authenticate, recheck, createPartner, rotatePartnerKey, setPartnerStatus,
  createConnection, revokeConnection, listConnections, listPartners,
  newKey, hashKey, keyMode, randomToken, header, KEY_RE, isSuspended, predatesSessionReset, revokeAfterReset, CONNECTS_PER_DAY,
  normalizeUidList, partnerVisibleTo, TEST_ONLY_UIDS_MAX,
};

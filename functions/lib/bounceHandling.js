"use strict";
// What a Resend bounce or complaint does to our suppression list (2026-11-30,
// revised 2026-12-07).
//
// Before 2026-12-01 the webhook suppressed only when the bounce type contained
// "hard", "invalid" or "undeliverable". Resend sends "Permanent" or
// "Transient", so every bounce was "logged only", emailSends never got a
// bounced status and emailSuppressions stayed empty. Rules now:
//   - Permanent (or no type given)  -> suppress at once
//   - Transient to a domain that cannot receive mail (typo domain, NXDOMAIN;
//     SES reports these as Transient) -> suppress at once
//   - other Transient               -> counted per recipient; the 3rd inside
//                                      30 days suppresses. A retried webhook
//                                      for the same email is counted once.
//   - Complaint                     -> suppress at once
//   - email.suppressed (Resend's own list refused the send) -> suppress
// The recipient is matched by the email's Resend id (emailSends.resendId),
// then by address. A suppression is written under the uid when there is one
// and always under a key made from the address, so lib/email can refuse a
// send even when the address belongs to no account.
//
// The matching emailSends doc gets status bounced / complained / suppressed.
// Later sent/delivered/opened/clicked events never overwrite those (Resend
// does not deliver its events in order), see nextStatus().

const crypto = require("crypto");

const SOFT_LIMIT = 3;
const SOFT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const ENGAGEMENT_RANK = {sent: 1, delivered: 2, opened: 3, clicked: 4};
const FAILURE_RANK = {suppressed: 1, bounced: 2, complained: 3};

/** Trimmed lower-case address, or "" ; pure. */
function normEmail(email) {
  return String(email || "").trim().toLowerCase();
}

/** Suppression doc id for an address that may have no account. */
function addrKey(email) {
  const e = normEmail(email);
  return e ? "addr_" + crypto.createHash("sha256").update(e).digest("hex").slice(0, 32) : "";
}

/** "hard" | "soft" from a Resend bounce payload; pure. */
function bounceKind(data) {
  const d = data || {};
  const t = String((d.bounce && d.bounce.type) || d.bounce_type || "");
  if (!t) return "hard";
  return /hard|permanent|invalid|undeliverable/i.test(t) ? "hard" : "soft";
}

/** Soft-bounce times still inside the window, with this one added; pure. */
function softTimes(prev, nowMs) {
  return [...(Array.isArray(prev) ? prev : []), nowMs].map(Number)
      .filter((t) => Number.isFinite(t) && nowMs - t < SOFT_WINDOW_MS).slice(-10);
}

/**
 * The emailSends status to write when `incoming` arrives on a doc whose status
 * is `prev`, or null to leave it. Failures (bounced, complained, suppressed)
 * are never replaced by engagement events, and engagement only moves forward
 * (a late "sent" does not undo "delivered"). Pure.
 * @param {string} prev
 * @param {string} incoming
 * @return {(string|null)}
 */
function nextStatus(prev, incoming) {
  const pf = FAILURE_RANK[prev] || 0;
  const inf = FAILURE_RANK[incoming] || 0;
  if (inf) return inf > pf ? incoming : null;
  if (pf) return null;
  return (ENGAGEMENT_RANK[incoming] || 0) > (ENGAGEMENT_RANK[prev] || 0) ? incoming : null;
}

/**
 * The emailSuppressions doc body. The webhook and the backfill script both
 * write exactly this shape. Pure.
 * @param {{uid: (string|null), email: (string|null), reason: string, bounceType: (string|null), source: string}} p
 * @param {*} stamp server timestamp value
 * @return {object}
 */
function suppressionDoc({uid, email, reason, bounceType, source}, stamp) {
  return {uid: uid || null, email: normEmail(email) || null, reason, bounceType: bounceType || null,
    source: source || "resend-webhook", at: stamp};
}

async function findSend(db, data, email) {
  const id = (data && (data.email_id || data.id)) || null;
  if (id) {
    const m = await db.collection("emailSends").where("resendId", "==", String(id)).limit(1).get();
    if (!m.empty) return m.docs[0];
  }
  if (email) {
    const m = await db.collection("emailSends").where("to", "==", email).orderBy("sentAt", "desc").limit(1).get();
    if (!m.empty) return m.docs[0];
  }
  return null;
}

/** Write the suppression under the address key and (when known) the uid. */
async function suppress(db, stamp, {uid, email, reason, bounceType, source}) {
  const doc = suppressionDoc({uid, email, reason, bounceType, source}, stamp);
  const key = addrKey(email);
  if (uid) {
    await db.collection("users").doc(uid).set({emailSuppressed: true, emailSuppressedAt: stamp}, {merge: true});
    await db.collection("emailSuppressions").doc(uid).set(doc);
  }
  if (key) await db.collection("emailSuppressions").doc(key).set(doc);
}

/** Mark the emailSends doc failed unless it already holds an equal or worse failure. */
async function markSend(send, status, fields) {
  if (!send) return;
  const prev = (send.data() || {}).status;
  const s = nextStatus(prev, status);
  await send.ref.set(s ? {status: s, ...fields} : fields, {merge: true});
}

/**
 * Count one soft bounce for a recipient; returns the count inside the window.
 * The same Resend email id is counted once (webhook retries).
 */
async function countSoft(db, key, {uid, emailId, bounceType, stamp, nowMs}) {
  const ref = db.collection("emailBounces").doc(key);
  return db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const prev = s.exists ? s.data() : {};
    const ids = Array.isArray(prev.softEmailIds) ? prev.softEmailIds : [];
    if (emailId && ids.includes(emailId)) {
      return (Array.isArray(prev.softAtMs) ? prev.softAtMs : []).filter((t) => nowMs - Number(t) < SOFT_WINDOW_MS).length;
    }
    const times = softTimes(prev.softAtMs, nowMs);
    tx.set(ref, {uid: uid || null, softAtMs: times, softEmailIds: [...ids, emailId].filter(Boolean).slice(-10),
      lastBounceType: bounceType || null, updatedAt: stamp}, {merge: true});
    return times.length;
  });
}

/**
 * @param {object} db Firestore
 * @param {*} stamp server timestamp value
 * @param {{type: string, data: object}} evt Resend webhook event
 * @param {number} [nowMs]
 * @param {{checkDomain?: function(string): Promise<{status: string}>}} [opts]
 *   checkDomain: lib/emailDomain.checkEmailDomain in production; omitted in
 *   tests (no DNS) and then no domain rule is applied.
 * @return {Promise<{action: string, uid: (string|null), kind: (string|undefined), softCount: (number|undefined)}>}
 */
async function handleDeliveryFailure(db, stamp, evt, nowMs = Date.now(), opts = {}) {
  const data = (evt && evt.data) || {};
  const type = (evt && evt.type) || "";
  const email = (data.to && data.to[0]) || data.email || null;
  const emailId = (data.email_id || data.id) ? String(data.email_id || data.id) : null;
  if (!["email.bounced", "email.complained", "email.suppressed"].includes(type)) {
    return {action: "ignored", uid: null};
  }
  const send = await findSend(db, data, email);
  const uid = (send && send.data().uid) || null;
  const bounce = data.bounce || {};
  const bounceType = bounce.type || data.bounce_type || null;

  if (type === "email.complained") {
    await markSend(send, "complained", {complainedAt: stamp});
    await suppress(db, stamp, {uid, email, reason: "complaint"});
    await db.collection("complaints").doc(uid || addrKey(email) || "unknown").set({uid, email, at: stamp, payload: data});
    return {action: "suppressed", uid, kind: "complaint"};
  }
  if (type === "email.suppressed") {
    await markSend(send, "suppressed", {suppressedAt: stamp});
    await suppress(db, stamp, {uid, email, reason: "provider-suppressed"});
    return {action: "suppressed", uid, kind: "provider"};
  }

  const kind = bounceKind(data);
  await markSend(send, "bounced", {bounceType, bounceSubType: bounce.subType || null, bounceKind: kind, bouncedAt: stamp});
  if (kind === "hard") {
    await suppress(db, stamp, {uid, email, reason: "hard-bounce", bounceType});
    return {action: "suppressed", uid, kind};
  }
  if (email && typeof opts.checkDomain === "function") {
    let r = null;
    try {
      r = await opts.checkDomain(email);
    } catch (_e) {
      r = null;
    }
    if (r && r.status === "undeliverable") {
      await suppress(db, stamp, {uid, email, reason: "dead-domain-bounce", bounceType});
      return {action: "suppressed", uid, kind: "dead-domain"};
    }
  }
  const key = uid || addrKey(email);
  if (!key) return {action: "counted", uid, kind, softCount: 0};
  const softCount = await countSoft(db, key, {uid, emailId, bounceType, stamp, nowMs});
  if (softCount >= SOFT_LIMIT) {
    await suppress(db, stamp, {uid, email, reason: "repeated-soft-bounce", bounceType});
    return {action: "suppressed", uid, kind, softCount};
  }
  return {action: "counted", uid, kind, softCount};
}

module.exports = {addrKey, normEmail, bounceKind, softTimes, nextStatus, suppressionDoc, suppress, handleDeliveryFailure,
  SOFT_LIMIT, SOFT_WINDOW_MS};

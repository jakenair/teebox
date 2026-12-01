"use strict";
// What a Resend bounce or complaint does to our suppression list (2026-11-30).
//
// Until now the webhook suppressed only when the bounce type contained
// "hard", "invalid" or "undeliverable". Resend sends "Permanent" or
// "Transient", so nothing was ever suppressed and emailSuppressions stayed
// empty. Rules now:
//   - Permanent (or no type given)  -> suppress at once
//   - Transient                     -> counted per recipient; the 3rd inside
//                                      30 days suppresses
//   - Complaint                     -> suppress at once
// The recipient is matched by the email's Resend id (emailSends.resendId),
// then by address. A suppression is written under the uid when there is one
// and always under a key made from the address, so lib/email can refuse a
// send even when the address belongs to no account.

const crypto = require("crypto");

const SOFT_LIMIT = 3;
const SOFT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Suppression doc id for an address that may have no account. */
function addrKey(email) {
  const e = String(email || "").trim().toLowerCase();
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

async function suppress(db, stamp, {uid, email, reason, bounceType}) {
  const doc = {uid: uid || null, email: email || null, reason, bounceType: bounceType || null, at: stamp};
  const key = addrKey(email);
  if (uid) {
    await db.collection("users").doc(uid).set({emailSuppressed: true, emailSuppressedAt: stamp}, {merge: true});
    await db.collection("emailSuppressions").doc(uid).set(doc);
  }
  if (key) await db.collection("emailSuppressions").doc(key).set(doc);
}

/**
 * @param {object} db Firestore
 * @param {*} stamp server timestamp value
 * @param {{type: string, data: object}} evt Resend webhook event
 * @param {number} [nowMs]
 * @return {Promise<{action: string, uid: (string|null), kind: (string|undefined), softCount: (number|undefined)}>}
 */
async function handleDeliveryFailure(db, stamp, evt, nowMs = Date.now()) {
  const data = (evt && evt.data) || {};
  const type = (evt && evt.type) || "";
  const email = (data.to && data.to[0]) || data.email || null;
  const send = await findSend(db, data, email);
  const uid = (send && send.data().uid) || null;
  const bounceType = (data.bounce && data.bounce.type) || data.bounce_type || null;

  if (type === "email.complained") {
    if (send) await send.ref.set({status: "complained"}, {merge: true});
    await suppress(db, stamp, {uid, email, reason: "complaint"});
    await db.collection("complaints").doc(uid || addrKey(email) || "unknown").set({uid, email, at: stamp, payload: data});
    return {action: "suppressed", uid, kind: "complaint"};
  }
  if (type !== "email.bounced") return {action: "ignored", uid};

  if (send) await send.ref.set({status: "bounced", bounceType}, {merge: true});
  const kind = bounceKind(data);
  if (kind === "hard") {
    await suppress(db, stamp, {uid, email, reason: "hard-bounce", bounceType});
    return {action: "suppressed", uid, kind};
  }
  const key = uid || addrKey(email);
  if (!key) return {action: "counted", uid, kind, softCount: 0};
  const ref = db.collection("emailBounces").doc(key);
  const softCount = await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const times = softTimes(s.exists ? s.data().softAtMs : [], nowMs);
    tx.set(ref, {uid, softAtMs: times, lastBounceType: bounceType, updatedAt: stamp}, {merge: true});
    return times.length;
  });
  if (softCount >= SOFT_LIMIT) {
    await suppress(db, stamp, {uid, email, reason: "repeated-soft-bounce", bounceType});
    return {action: "suppressed", uid, kind, softCount};
  }
  return {action: "counted", uid, kind, softCount};
}

module.exports = {addrKey, bounceKind, softTimes, handleDeliveryFailure, SOFT_LIMIT, SOFT_WINDOW_MS};

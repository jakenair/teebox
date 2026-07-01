// functions/antiPhisher.js
//
// ⚠️ NOT YET DEPLOYED — new code, safe to merge, must be deployed per the
//    IMPROVEMENT_PASS_2026-07-01.md deploy plan (gcloud functions deploy
//    --source=./functions). It is ADDITIVE: a NEW onDocumentCreated trigger on
//    the messages path that runs ALONGSIDE the existing moderateMessage. It does
//    NOT modify moderateMessage or any of the #34 at-risk onDocumentUpdated
//    triggers.
//
// Behavioral phishing scorer wiring. moderateMessage catches KNOWN-bad content
// (slurs, PII, blocklisted domains); this scores BEHAVIORAL phishing patterns
// that evade a static blocklist — steering payment off-platform, urgency
// pressure, contact exfiltration, novel/shortened links, new-account velocity —
// and writes findings to the `moderationQueue` collection for human review.
//
// FAIL-CLOSED: any error while scoring or building context results in a
// moderationQueue entry (needsReview + failClosed:true), never a silent pass.

"use strict";

const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const {
  scorePhishingRisk, PHISH_ACTION,
} = require("./lib/phishingScorer");

const TRIGGER = {region: "us-central1", memory: "256MiB", maxInstances: 50};

// Recent-message window used for the new-account velocity signal.
const VELOCITY_WINDOW_MS = 60 * 60 * 1000; // 1h
const VELOCITY_SAMPLE_CAP = 20; // don't scan more than this many recent msgs

/**
 * Build best-effort behavioral context for the sender. Any failure here is
 * allowed to throw — the trigger's outer catch fail-closes on it.
 * @param {FirebaseFirestore.Firestore} db
 * @param {string|null} senderId
 * @param {number} nowMs
 * @returns {Promise<{senderAccountAgeMs?:number, senderRecentMsgCount?:number, knownBadDomains:string[]}>}
 */
async function buildContext(db, senderId, nowMs) {
  const ctx = {knownBadDomains: []};

  // Admin-extensible bad-domain list (same source moderateMessage uses).
  try {
    const cfg = await db.doc("config/messaging").get();
    const extra = cfg.exists && cfg.data() && cfg.data().knownBadDomains;
    if (Array.isArray(extra)) ctx.knownBadDomains = extra;
  } catch (e) {
    // Non-fatal: fall back to empty extra list (hardcoded list still applies
    // in moderateMessage; the scorer just won't have the runtime extras).
    logger.warn("antiPhisher: config/messaging read failed", e);
  }

  if (!senderId) return ctx;

  // Account age from users/{uid}.createdAt.
  const uSnap = await db.doc(`users/${senderId}`).get();
  if (uSnap.exists) {
    const created = uSnap.data() && uSnap.data().createdAt;
    const createdMs = created && typeof created.toMillis === "function" ?
      created.toMillis() : null;
    if (createdMs) ctx.senderAccountAgeMs = Math.max(0, nowMs - createdMs);
  }

  // Recent sent-message velocity — a cheap capped count across the sender's
  // conversations. Uses a collectionGroup on messages if available; falls back
  // to skipping the signal (undefined count → scorer just won't fire it).
  try {
    const since = admin.firestore.Timestamp.fromMillis(
        nowMs - VELOCITY_WINDOW_MS);
    const snap = await db.collectionGroup("messages")
        .where("senderId", "==", senderId)
        .where("createdAt", ">=", since)
        .limit(VELOCITY_SAMPLE_CAP)
        .get();
    ctx.senderRecentMsgCount = snap.size;
  } catch (e) {
    // Missing index / permission → skip velocity signal (not fail-closed:
    // velocity alone never escalates; it only amplifies a link/payment hit).
    logger.warn("antiPhisher: velocity query skipped", e.message || e);
  }

  return ctx;
}

/**
 * Write a moderation-queue entry for a scored message.
 * @param {FirebaseFirestore.Firestore} db
 * @param {object} entry
 * @returns {Promise<void>}
 */
async function writeQueueEntry(db, entry) {
  const id = `msg_${entry.cid}_${entry.messageId}`; // idempotent per message
  await db.collection("moderationQueue").doc(id).set({
    type: "message_phishing",
    conversationId: entry.cid,
    messageId: entry.messageId,
    senderId: entry.senderId || null,
    textPreview: String(entry.text || "").slice(0, 280),
    score: entry.result.score,
    action: entry.result.action,
    signals: entry.result.signals || [],
    failClosed: !!entry.failClosed,
    error: entry.result.error || null,
    status: "pending",
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});
}

exports.scoreMessagePhishing = onDocumentCreated(
    {document: "conversations/{cid}/messages/{messageId}", ...TRIGGER},
    async (event) => {
      const db = admin.firestore();
      const cid = event.params.cid;
      const messageId = event.params.messageId;

      let msg = null;
      try {
        msg = event.data && event.data.data();
      } catch (e) {
        logger.error("antiPhisher: could not read message doc", e);
      }
      if (!msg) return;
      const text = (msg.text == null ? "" : String(msg.text));
      const senderId = msg.senderId || msg.fromUid || null;
      if (!text.trim()) return;

      // Use the doc's own createdAt when present so retries are deterministic;
      // fall back to a per-invocation clock (Date.now is allowed in functions).
      const createdMs = msg.createdAt && typeof msg.createdAt.toMillis ===
        "function" ? msg.createdAt.toMillis() : Date.now();

      try {
        const ctx = await buildContext(db, senderId, createdMs);
        const result = scorePhishingRisk(text, ctx);
        if (result.action === PHISH_ACTION.ALLOW) return; // below threshold
        await writeQueueEntry(db, {cid, messageId, senderId, text, result});
        logger.info(
            `antiPhisher: ${result.action} msg ${messageId} ` +
            `score=${result.score} signals=` +
            result.signals.map((s) => s.type).join(","),
        );
      } catch (err) {
        // FAIL-CLOSED — never silently pass a message we couldn't score.
        logger.error("antiPhisher: scoring failed — fail-closed", err);
        try {
          await writeQueueEntry(db, {
            cid, messageId, senderId, text,
            failClosed: true,
            result: {
              score: -1, signals: [], action: PHISH_ACTION.QUARANTINE,
              error: (err && err.message) || String(err),
            },
          });
        } catch (e2) {
          logger.error("antiPhisher: fail-closed queue write ALSO failed", e2);
        }
      }
    },
);

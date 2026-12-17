// functions/retargetingEmails.js — the three retargeting marketing flows.
//
//   retargetingEmailsDaily  scheduler, 10:30 America/Chicago. Loads inputs
//                           (lib/retargetingData.js), plans with
//                           lib/retargetingCore.planRetargeting, then sends.
//   recordListingStart      callable. The server-side "started a listing"
//                           signal for Flow B: js/app-main.js openSellModal
//                           (signed-in, not edit mode) calls it, and again
//                           once the title is typed. Writes ONLY the caller's
//                           own listingStarts/{uid} doc (server-only; the
//                           firestore.rules default-deny covers it).
//
// KILL SWITCH: env RETARGETING_EMAILS_ENABLED must be exactly "true" to send.
// Anything else = plan + log the would-send list (uid prefixes + steps, no
// addresses) and stop: no email, no sent markers, no cap docs.
//
// Per send, in ONE transaction (claimSend):
//   • retargetingSends/{uid}_{step} must not exist  → each step once per user
//   • marketingEmailCaps/{uid}.lastSentAt older than 3 days → global cap
//   then both are written. After sendEmail: the marker is stamped with the
//   outcome; if nothing was sent (preflight skip / Resend error) the cap doc
//   is restored to its previous value so the skip doesn't burn the cap.
//
// Global cap across ALL marketing categories: the planner reads every
// status=="sent" emailSends row of a marketing category in the last 3 days
// (sendEmail logs every send there) plus marketingEmailCaps/{uid}. The other
// marketing senders (price drop, saved search, abandoned cart, ...) don't
// consult the cap yet; they still COUNT toward it via emailSends.

"use strict";

const {onSchedule} = require("firebase-functions/v2/scheduler");
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");

const core = require("./lib/retargetingCore");
const {loadRetargetingInputs} = require("./lib/retargetingData");
const {
  sendEmail,
  evaluatePreflight,
  MARKETING_CATEGORIES,
  RESEND_API_KEY,
  UNSUBSCRIBE_SECRET,
} = require("./lib/email");

const MAX_SENDS_PER_RUN = 200;

function getTemplate(name) {
  try {
    return require(`./emails-build/lifecycle/${name}`);
  } catch (_e1) {
    try {
      return require(`./emails/lifecycle/${name}`);
    } catch (e2) {
      logger.warn(`retargeting: template lifecycle/${name} not loaded`, e2.message);
      return null;
    }
  }
}

/** Transactionally claim the sent marker + the global cap for one send. */
async function claimSend(db, {uid, step, template}) {
  const markerRef = db.collection("retargetingSends").doc(core.markerId(uid, step));
  const capRef = db.collection("marketingEmailCaps").doc(uid);
  return db.runTransaction(async (tx) => {
    const [m, c] = await Promise.all([tx.get(markerRef), tx.get(capRef)]);
    if (m.exists) return {ok: false, why: "already-sent"};
    const prev = c.exists ? c.data() : null;
    if (core.capBlocked(prev && core.toMs(prev.lastSentAt), Date.now())) {
      return {ok: false, why: "cap"};
    }
    const now = admin.firestore.FieldValue.serverTimestamp();
    tx.set(markerRef, {uid, step, template, status: "claimed", claimedAt: now});
    tx.set(capRef, {lastSentAt: now, lastCategory: core.CATEGORY, lastStep: step});
    return {ok: true, prev};
  });
}

async function finishSend(db, {uid, step, prev, result}) {
  const markerRef = db.collection("retargetingSends").doc(core.markerId(uid, step));
  const capRef = db.collection("marketingEmailCaps").doc(uid);
  const status = result && result.sent ? "sent" :
    `skipped-${(result && (result.reason || result.error)) || "unknown"}`.slice(0, 120);
  try {
    await markerRef.set({status, resendId: (result && result.id) || null,
      doneAt: admin.firestore.FieldValue.serverTimestamp()}, {merge: true});
    if (!(result && result.sent)) {
      if (prev) await capRef.set(prev);
      else await capRef.delete();
    }
  } catch (e) {
    logger.error("retargeting: finishSend write failed", {uid: uid.slice(0, 6), step, err: e.message});
  }
  return status;
}

async function runRetargeting({nowMs = Date.now(), env = process.env} = {}) {
  const db = admin.firestore();
  const inputs = await loadRetargetingInputs({
    db, auth: admin.auth(), nowMs, marketingCategories: MARKETING_CATEGORIES, logger,
  });
  const plan = core.planRetargeting({...inputs, preflight: evaluatePreflight});
  const enabled = core.isEnabled(env);
  logger.info("retargetingEmailsDaily plan", {enabled, stats: plan.stats});
  if (!enabled) {
    logger.info(`retargetingEmailsDaily: ${core.ENABLE_ENV} != "true" — would send`, {
      wouldSend: plan.sends.map((s) => ({uid: s.uid.slice(0, 6), step: s.step,
        variant: s.ctx.variant || null})),
    });
    return {enabled, stats: plan.stats, sent: 0};
  }
  const outcome = {};
  let sent = 0;
  for (const s of plan.sends.slice(0, MAX_SENDS_PER_RUN)) {
    const Tpl = getTemplate(s.template);
    if (!Tpl) { outcome["no-template"] = (outcome["no-template"] || 0) + 1; continue; }
    let claim;
    try {
      claim = await claimSend(db, s);
    } catch (e) {
      logger.error("retargeting: claim failed", {uid: s.uid.slice(0, 6), err: e.message});
      continue;
    }
    if (!claim.ok) { outcome[claim.why] = (outcome[claim.why] || 0) + 1; continue; }
    let result;
    try {
      result = await sendEmail({
        to: s.email,
        subject: Tpl.subject(s.ctx),
        react: Tpl(s.ctx),
        category: core.CATEGORY,
        uid: s.uid,
        template: s.template,
        from: core.FROM,
        replyTo: core.REPLY_TO,
        tags: [{name: "flow", value: s.step}],
        idempotencyKey: `retargeting-${s.uid}-${s.step}`,
      });
    } catch (e) {
      result = {sent: false, error: e.message || String(e)};
    }
    const status = await finishSend(db, {...s, prev: claim.prev, result});
    outcome[status] = (outcome[status] || 0) + 1;
    if (result && result.sent) sent += 1;
  }
  logger.info("retargetingEmailsDaily done", {sent, outcome});
  return {enabled, stats: plan.stats, sent, outcome};
}

exports.retargetingEmailsDaily = onSchedule(
    {
      schedule: "30 10 * * *",
      timeZone: "America/Chicago",
      secrets: [RESEND_API_KEY, UNSUBSCRIBE_SECRET],
      region: "us-central1",
      memory: "512MiB",
      timeoutSeconds: 540,
      maxInstances: 1,
    },
    async () => {
      try {
        await runRetargeting();
      } catch (e) {
        logger.error("retargetingEmailsDaily failed", e.message || e);
      }
    },
);

// ── recordListingStart ───────────────────────────────────────────────────
const SPEC_CATEGORIES = new Set([
  "driver", "fairway", "hybrid", "iron-set", "single-iron", "wedge",
  "putter", "balls", "bag", "apparel", "shoes", "headcover",
  "accessories", "other",
  // browse categories (#sellCat): clubs, bags, headcovers, ...
  "clubs", "bags", "headcovers",
]);

/** Pure input clamp (exported for tests). */
function cleanStartInput(data) {
  const d = data && typeof data === "object" ? data : {};
  const title = core.cleanTitle(typeof d.title === "string" ? d.title.slice(0, 200) : "", 80);
  const cat = String(d.category || "").toLowerCase();
  return {title, category: SPEC_CATEGORIES.has(cat) ? cat : null};
}

exports.recordListingStart = onCall(
    {region: "us-central1", memory: "256MiB", timeoutSeconds: 10,
      concurrency: 1, maxInstances: 20},
    async (request) => {
      if (!request.auth || !request.auth.uid) {
        throw new HttpsError("unauthenticated", "Sign in required.");
      }
      const uid = request.auth.uid;
      const {title, category} = cleanStartInput(request.data);
      const ref = admin.firestore().collection("listingStarts").doc(uid);
      const now = admin.firestore.FieldValue.serverTimestamp();
      const update = {uid, lastStartedAt: now, source: "sellModal",
        opens: admin.firestore.FieldValue.increment(title ? 0 : 1)};
      if (title) update.title = title;
      if (category) update.category = category;
      try {
        const snap = await ref.get();
        if (!snap.exists) update.firstStartedAt = now;
        await ref.set(update, {merge: true});
      } catch (e) {
        logger.warn("recordListingStart failed", e.message);
      }
      return {ok: true};
    },
);

exports.__retargetingTest = {cleanStartInput, runRetargeting};

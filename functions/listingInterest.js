// functions/listingInterest.js — per-day listing views + the "interest is
// heating up" email to a listing's other watchers.
//
//   recordListingView      callable. One count per viewer per listing per
//                          Chicago day; signed-in OR anonymous (random
//                          per-device id); seller self-views excluded.
//   onListingInterestEvent listingInterestEvents/{id} onCreate → fan out the
//                          heating-up email + in-app to every OTHER watcher.
//
// Event producers (both write listingInterestEvents/ with a deterministic id,
// so a replay can't fan out twice):
//   • setWatch (index.js) after a new like → {reason:"watcher", triggerUid}
//   • recordListingView when today's distinct viewers cross the threshold
//     (lib/listingInterestCore.recordView, same transaction) → {reason:"views"}
//
// EMAIL AUDIENCE: the heating-up email goes only to watchers who opted in to
// marketing AND were active (Firebase Auth lastRefreshTime/lastSignInTime) in
// the last ACTIVITY_AUDIENCE_DAYS (90); everyone else gets the in-app
// notification only. Every email is category listingActivity with a uid, so
// sendEmail adds RFC 8058 List-Unsubscribe headers and Base adds the footer
// link (lib/listingInterestCore.activityAudienceDecision, buildHeatEmail).
//
// KILL SWITCH: env LISTING_INTEREST_EMAILS_ENABLED must be exactly "true" to
// send anything. Off (the default) = compute + log the would-send list only;
// no email, no in-app doc, no cap docs. View counting is NOT gated — it only
// writes server-owned counters and is what the dry-run report reads.
//
// Storage choice for views (vs a sharded counter): one viewDays/{day} doc per
// listing-day holding the count, plus one tiny marker doc per distinct viewer
// in a subcollection. Markers give an exact distinct count with no cap (a
// capped hash set inside the day doc would undercount on exactly the days we
// care about, and would put viewer hashes in the doc the seller may read),
// and the check-then-increment runs in one transaction, so a double-fired
// call can't count twice. The ~1 write/sec/doc ceiling on the day doc is
// orders of magnitude above TeeBox's traffic (a few hundred views/month);
// shard the day doc if a listing ever sustains more than that.

const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const core = require("./lib/listingInterestCore");
const {notify} = require("./lib/notify");
const {resolveUserEmail} = require("./lib/emailRecipient");
const {CATEGORIES, RESEND_API_KEY, UNSUBSCRIBE_SECRET} = require("./lib/email");

const VIEW_CALLABLE = {
  region: "us-central1",
  memory: "256MiB",
  timeoutSeconds: 15,
  // 256MiB is <1 vCPU; Cloud Run rejects concurrency > 1 there (see
  // likeNotify.js). Views are low volume at TeeBox's scale.
  concurrency: 1,
  maxInstances: 50,
};
const EMAIL_FN = {
  region: "us-central1",
  memory: "256MiB",
  timeoutSeconds: 120,
  concurrency: 1,
  maxInstances: 10,
};

// Same sliding-window shape as index.js checkRateLimit, but keyed so it also
// covers anonymous callers (hashed IP). Server-only collection; fails open.
async function checkViewRateLimit(db, key, maxPerMinute) {
  const ref = db.collection("viewRateLimits").doc(key);
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const now = Date.now();
      const recent = (snap.exists ? (snap.data().hits || []) : [])
          .map(Number).filter((n) => Number.isFinite(n) && n > now - 60000)
          .slice(-maxPerMinute * 2);
      if (recent.length >= maxPerMinute) return {ok: false};
      recent.push(now);
      tx.set(ref, {hits: recent, expireAt: new Date(now + 24 * 3600 * 1000)});
      return {ok: true};
    });
  } catch (err) {
    logger.warn("checkViewRateLimit failed; failing open", err && err.message);
    return {ok: true};
  }
}

function clientIp(request) {
  const raw = request && request.rawRequest;
  if (!raw) return null;
  // Google's front end APPENDS the real client address to X-Forwarded-For,
  // so the LAST entry is the one a client can't forge (the first is
  // whatever the caller sent).
  const xff = raw.headers && raw.headers["x-forwarded-for"];
  if (xff) {
    const parts = String(xff).split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return raw.ip || null;
}

exports.recordListingView = onCall(VIEW_CALLABLE, async (request) => {
  const data = request.data || {};
  const listingId = data.listingId;
  if (!core.isValidListingId(listingId)) {
    throw new HttpsError("invalid-argument", "listingId required");
  }
  const uid = (request.auth && request.auth.uid) || null;
  const deviceId = uid ? null : data.deviceId;
  if (!uid && !core.isValidDeviceId(deviceId)) {
    throw new HttpsError("invalid-argument", "deviceId required");
  }
  const db = admin.firestore();
  const ip = clientIp(request);
  const rlKey = uid ? `u_${uid}` : `ip_${core.ipHash(ip) || "unknown"}`;
  const rl = await checkViewRateLimit(db, rlKey, core.VIEW_RATE_PER_MIN);
  if (!rl.ok) return {ok: true, counted: false, why: "rate-limited"};
  try {
    const r = await core.recordView({
      db, FieldValue: admin.firestore.FieldValue, listingId, uid, deviceId, ip,
    });
    if (r.crossed) logger.info("recordListingView: views threshold crossed", {listingId, count: r.count});
    // Only the boolean goes back: the count is the seller's to see.
    return {ok: true, counted: !!r.counted};
  } catch (err) {
    logger.error("recordListingView failed", {listingId, err: err && err.message});
    throw new HttpsError("internal", "Could not record view");
  }
});

// Template loader — same tolerant pattern as emailTriggers.js.
function getTemplate(name) {
  try {
    return require(`./emails-build/lifecycle/${name}`);
  } catch (_e1) {
    try {
      return require(`./emails/lifecycle/${name}`);
    } catch (e2) {
      logger.warn(`getTemplate: lifecycle/${name} not loaded`, e2.message);
      return null;
    }
  }
}

/**
 * The heating-up email for ONE recipient, or {email:null, why} when this
 * watcher is outside the email audience (lib/listingInterestCore
 * activityAudienceDecision: marketing opt-in AND active within
 * ACTIVITY_AUDIENCE_DAYS) or has no deliverable address. The returned opts
 * always carry uid + the listingActivity category, which is what makes
 * sendEmail add List-Unsubscribe / List-Unsubscribe-Post and the Base
 * footer render the signed one-click unsubscribe link.
 */
async function buildHeatEmail({uid, authUser, userDoc, Tpl, tplListing, counts, dayKey, nowMs}) {
  const aud = core.activityAudienceDecision({authUser, userDoc, nowMs});
  if (!aud.allowed) return {email: null, why: aud.why};
  if (!Tpl) return {email: null, why: "no-template"};
  const resolved = await resolveUserEmail(uid, null, async () => authUser);
  if (!resolved.email) return {email: null, why: "no-email"};
  const ctx = {user: {uid}, listing: tplListing, counts};
  return {
    email: {
      to: resolved.email,
      subject: Tpl.subject(ctx),
      react: Tpl(ctx),
      category: CATEGORIES.LISTING_ACTIVITY,
      uid,
      template: "InterestHeatingUp",
      idempotencyKey: `heat-${tplListing.id}-${uid}-${dayKey}`,
    },
  };
}

/**
 * Plan + (when enabled) send one heating-up fan-out. Returns a summary for
 * logs. scripts/listing-interest-dryrun.mjs re-does the reads read-only but
 * takes every decision from the same lib/listingInterestCore functions.
 */
async function runHeatFanout({listingId, reason, triggerUid, dayKey}) {
  const db = admin.firestore();
  const enabled = core.isEnabled();
  const lSnap = await db.collection("listings").doc(listingId).get();
  const listing = lSnap.exists ? lSnap.data() : null;
  const watcherUids = listing ? await core.listWatcherUids(db, listingId) : [];
  const views = listing ? await core.viewsToday(db, listingId, dayKey) : 0;
  const decision = core.heatSignalDecision({
    reason, listing, watcherCount: watcherUids.length, viewsToday: views,
  });
  if (!decision.fire) return {listingId, reason, skipped: decision.why};
  const recipients = core.selectHeatRecipients({
    watcherUids, sellerId: listing.sellerId, triggerUid,
  });
  const counts = core.heatDisplayCounts({watcherCount: watcherUids.length, viewsToday: views});
  if (!enabled) {
    logger.info("heating-up DRY RUN (kill switch off) — would notify", {
      listingId, reason, watchers: watcherUids.length, viewsToday: views,
      recipients: recipients.map(core.redactUid),
    });
    return {listingId, reason, dryRun: true, recipients: recipients.length};
  }

  const Tpl = getTemplate("InterestHeatingUp");
  const title = String(listing.title || "Listing");
  const tplListing = {
    id: listingId,
    title,
    imageUrl: core.listingImageUrl(listing),
    priceCents: Math.round(Number(listing.ask || 0) * 100),
    condition: listing.condition || null,
  };
  let sent = 0;
  let capped = 0;
  let emailInactive = 0;
  for (const uid of recipients) {
    const cap = await core.claimHeatCaps({db, listingId, uid, dayKey, nowMs: Date.now()});
    if (!cap.allowed) { capped += 1; continue; }
    let email;
    try {
      const [authUser, userSnap] = await Promise.all([
        admin.auth().getUser(uid).catch(() => null),
        db.collection("users").doc(uid).get(),
      ]);
      const plan = await buildHeatEmail({
        uid, authUser, userDoc: userSnap.exists ? userSnap.data() : null,
        Tpl, tplListing, counts, dayKey, nowMs: Date.now(),
      });
      email = plan.email || undefined;
      if (!email) {
        logger.info("heating-up: in-app only", {uid: core.redactUid(uid), why: plan.why});
        if (plan.why === "inactive" || plan.why === "no-activity-signal") emailInactive += 1;
      }
    } catch (e) {
      logger.warn("heating-up: email build failed (in-app only)", e && e.message);
    }
    const parts = [];
    if (counts.watchers) parts.push(`${counts.watchers} golfers are watching`);
    if (counts.views) parts.push(`${counts.views} views today`);
    await notify({
      recipientUid: uid,
      inApp: {
        kind: "listing-interest",
        listingId,
        listingTitle: title,
        watcherCount: watcherUids.length,
        viewsToday: views,
        preview: `${parts.join(", ") || "Interest is heating up"} on "${title.slice(0, 60)}"`,
      },
      email,
    });
    sent += 1;
  }
  return {listingId, reason, recipients: recipients.length, sent, capped, emailInactive};
}

exports.onListingInterestEvent = onDocumentCreated(
    {
      document: "listingInterestEvents/{eventId}",
      secrets: [RESEND_API_KEY, UNSUBSCRIBE_SECRET],
      ...EMAIL_FN,
    },
    async (event) => {
      try {
        const evt = event.data && event.data.data();
        if (!evt || !core.isValidListingId(evt.listingId)) return;
        const res = await runHeatFanout({
          listingId: evt.listingId,
          reason: evt.reason,
          triggerUid: evt.triggerUid || null,
          dayKey: evt.day || core.chicagoDayKey(),
        });
        logger.info("onListingInterestEvent", {eventId: event.params.eventId, ...res});
      } catch (err) {
        logger.error("onListingInterestEvent error", err);
      }
    },
);

module.exports.__test = {checkViewRateLimit, clientIp, runHeatFanout, buildHeatEmail};

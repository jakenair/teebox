"use strict";
/**
 * Payout-setup reminders (r422, founder approval 2026-11-19).
 *
 * Who: ANY seller who can't take payment yet and has a non-test listing
 *      buyers can see (status "active"; 2026-11-30: listings go live before
 *      payouts), or an older one still saved as "hidden" / "awaiting_payouts".
 *      How old the listing is doesn't matter.
 * When: at the seller's anchor, then 24h, 3 days and 7 days after it. 4
 *      reminders at most, then stop. Cancelled the moment the seller is
 *      charges-enabled. The anchor is the EARLIEST clock start among those
 *      listings, clock start = max(createdAt, publishedAt,
 *      config/listFirst.clockEpochMs): the same clock the hide pass uses
 *      (lib/listFirstCore.clockStartMs), so the listing is hidden one day
 *      after reminder 4.
 *      A seller who already used up four reminders gets the sequence once
 *      more when their anchor has moved later (the clock epoch was set, or
 *      their old listings are gone and a new one is live): see needsNewCycle.
 * How:  2026-11-30: reminders 1 and 4 go by push AND email. Reminders 2 and
 *      3 go by push; email (Resend, category payoutReminders, honors
 *      unsubscribe) only when no push was delivered (no valid token / push
 *      category off). No sends 21:00-08:00 in the seller's time zone
 *      (pushPrefs.quietHours.tz when they have one, otherwise Central).
 *
 * Log: payoutReminders/{uid} — one doc per seller, server-only (no rule, so
 * clients are denied). Every stage is claimed in a transaction before it is
 * sent and recorded after, so a re-run (scheduler retry, onListingLive retry,
 * two triggers at once) never double-sends.
 *
 * Producers: onListingLive (stage 1, right after save) and the
 * payoutSetupReminders schedule (every 30 min; stages 2-4, plus stage 1 when
 * the save happened in quiet hours). No onUpdate trigger (#34).
 */

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const CADENCE_MS = [0, 1 * DAY, 3 * DAY, 7 * DAY];
const MAX_REMINDERS = CADENCE_MS.length; // 4
// Two reminders never land closer than this, even after a quiet-hours
// deferral or a scheduler outage.
const MIN_GAP_MS = 12 * HOUR;
// A claim older than this is treated as abandoned (the send crashed).
const CLAIM_STALE_MS = 10 * 60 * 1000;
const QUIET_START_MIN = 21 * 60; // 21:00
const QUIET_END_MIN = 8 * 60; //   08:00
const DEFAULT_TZ = "America/Chicago";
// Same threshold as the listing-card view badge (js/app-main.js
// VIEW_BADGE_MIN). Below it, the reminder never mentions views.
const VIEW_BADGE_MIN = 10;
const AWAITING_STATUS = "hidden";
const AWAITING_REASON = "awaiting_payouts";
const EMAIL_CATEGORY = "payoutReminders";
const PUSH_CATEGORY = "orders"; // seller-ops bucket, default ON, user can turn off
const LOG_COLLECTION = "payoutReminders";
const SETUP_URL = "https://teeboxmarket.com/?payouts=setup";
const SETUP_DEEPLINK = "teebox://payouts/setup";
// 2026-11-30: reminders 1 and 4 always send the email as well as the push.
const BOTH_CHANNEL_STAGES = [1, MAX_REMINDERS];
// A used-up log starts over only when the seller's anchor is later than the
// log's by more than this (never for timestamp noise).
const NEW_CYCLE_MIN_SHIFT_MS = HOUR;

// ── pure helpers ────────────────────────────────────────────────────────

function handledStages(log) {
  const s = new Set();
  Object.keys((log && log.sent) || {}).forEach((k) => s.add(Number(k)));
  Object.keys((log && log.skipped) || {}).forEach((k) => s.add(Number(k)));
  return s;
}

function lastSentMs(log) {
  let m = 0;
  Object.values((log && log.sent) || {}).forEach((v) => {
    const t = Number(v && v.atMs) || 0;
    if (t > m) m = t;
  });
  return m;
}

/**
 * Which stage (1-4) is due now, or null. When several are overdue (scheduler
 * outage), only the LATEST is sent; the earlier ones come back in
 * `supersede` so the caller records them as skipped instead of firing a burst.
 * @return {{stage:number, supersede:number[]}|{stage:null, reason:string}}
 */
function dueStage(log, nowMs) {
  if (!log || !Number.isFinite(Number(log.anchorMs))) return {stage: null, reason: "no-anchor"};
  if (log.cancelledAtMs) return {stage: null, reason: "cancelled"};
  if (log.doneAtMs) return {stage: null, reason: "done"};
  if (log.skipUntilMs && nowMs < Number(log.skipUntilMs)) return {stage: null, reason: "skip-window"};
  const handled = handledStages(log);
  if (handled.size >= MAX_REMINDERS || Number(log.count || 0) >= MAX_REMINDERS) {
    return {stage: null, reason: "max"};
  }
  const anchor = Number(log.anchorMs);
  let due = null;
  const open = [];
  for (let n = 1; n <= MAX_REMINDERS; n++) {
    if (handled.has(n)) continue;
    if (nowMs >= anchor + CADENCE_MS[n - 1]) { open.push(n); due = n; }
  }
  if (due == null) return {stage: null, reason: "not-due"};
  const last = lastSentMs(log);
  if (last && nowMs - last < MIN_GAP_MS) return {stage: null, reason: "min-gap"};
  return {stage: due, supersede: open.filter((n) => n !== due)};
}

/**
 * Should a seller whose log is used up (4 sent, or done) get the sequence
 * again? Only when the anchor computed from their listings now is later than
 * the log's anchor by more than an hour. Never for a log that is cancelled,
 * still in progress, without an anchor, or inside its skipUntilMs window. Pure.
 */
function needsNewCycle(log, anchorMs, nowMs) {
  if (!log || log.cancelledAtMs) return false;
  if (log.skipUntilMs && Number(nowMs) < Number(log.skipUntilMs)) return false;
  if (!(Number(log.count || 0) >= MAX_REMINDERS || log.doneAtMs)) return false;
  const was = Number(log.anchorMs);
  const is = Number(anchorMs);
  if (!Number.isFinite(was) || !Number.isFinite(is) || is <= 0) return false;
  return is - was > NEW_CYCLE_MIN_SHIFT_MS;
}

/** The log as it is after a new cycle starts: old data kept under `previous`. Pure. */
function newCycleLog(log, anchorMs, nowMs) {
  const cycle = Number(log.cycle || 1);
  return {
    anchorMs: Number(anchorMs), sent: {}, skipped: {}, count: 0, doneAtMs: null,
    cycle: cycle + 1, cycleStartedAtMs: nowMs,
    previous: {cycle, anchorMs: log.anchorMs == null ? null : log.anchorMs, sent: log.sent || {}, skipped: log.skipped || {},
      count: Number(log.count || 0), doneAtMs: log.doneAtMs || null},
  };
}

/**
 * Cheap check for the schedule: could this seller be due anything now? True
 * for a seller with no log yet, one who needs a new cycle, or one with a
 * stage due. Quiet hours and claims are decided later. Pure.
 */
function mayBeDue(log, anchorMs, nowMs) {
  if (!log || !Number.isFinite(Number(log.anchorMs))) return true;
  if (needsNewCycle(log, anchorMs, nowMs)) return true;
  return dueStage(log, nowMs).stage != null;
}

/** Minutes since local midnight in `tz` (falls back to Central on a bad tz). */
function localMinutes(nowMs, tz) {
  const fmt = (zone) => new Intl.DateTimeFormat("en-US", {
    hour12: false, hour: "2-digit", minute: "2-digit", timeZone: zone,
  }).formatToParts(new Date(nowMs));
  let parts;
  try { parts = fmt(tz || DEFAULT_TZ); } catch (_e) { parts = fmt(DEFAULT_TZ); }
  const hh = Number(parts.find((p) => p.type === "hour").value) % 24;
  const mm = Number(parts.find((p) => p.type === "minute").value);
  return hh * 60 + mm;
}

function parseHHMM(s) {
  const m = /^([0-2]?\d):([0-5]\d)$/.exec(String(s || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * Seller's quiet window: their own pushPrefs.quietHours when set (start/end
 * and tz), otherwise 21:00-08:00 Central. The fixed 21-08 window always
 * applies on top, so a custom setting can only widen it.
 */
function quietWindowFor(user) {
  const qh = (user && user.pushPrefs && user.pushPrefs.quietHours) || null;
  const tz = (qh && typeof qh.tz === "string" && qh.tz) || DEFAULT_TZ;
  const start = qh ? parseHHMM(qh.start) : null;
  const end = qh ? parseHHMM(qh.end) : null;
  return {tz, start, end};
}

function inWindow(nowMin, start, end) {
  if (start == null || end == null || start === end) return false;
  if (start < end) return nowMin >= start && nowMin < end;
  return nowMin >= start || nowMin < end;
}

function isQuietNow(user, nowMs) {
  const w = quietWindowFor(user);
  const nowMin = localMinutes(nowMs, w.tz);
  return inWindow(nowMin, QUIET_START_MIN, QUIET_END_MIN) || inWindow(nowMin, w.start, w.end);
}

/** Short item name for copy: listing title, trimmed at a word to 40 chars. */
function itemLabel(listing) {
  const raw = String((listing && (listing.title || listing.brand)) || "").replace(/\s+/g, " ").trim();
  if (!raw) return "listing";
  if (raw.length <= 40) return raw;
  const cut = raw.slice(0, 40);
  const sp = cut.lastIndexOf(" ");
  return (sp > 20 ? cut.slice(0, sp) : cut).replace(/[\s,.;:-]+$/, "");
}

/** Real 7-day views from the r421 viewDays buckets (never invented). */
function realViews7d(listing, nowMs) {
  try {
    const {sumWindow} = require("./listingViews");
    return sumWindow(listing && listing.viewDays, nowMs);
  } catch (_e) {
    return 0;
  }
}

/** "Dec 9" in the seller's time zone; "" when there is no usable date. */
function shortDate(ms, tz) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return "";
  const fmt = (zone) => new Intl.DateTimeFormat("en-US", {month: "short", day: "numeric", timeZone: zone})
      .format(new Date(Number(ms)));
  try { return fmt(tz || DEFAULT_TZ); } catch (_e) { return fmt(DEFAULT_TZ); }
}

/**
 * Copy for a stage (2026-11-30: the listing is live; buyers can't pay yet).
 * Plain text, no emoji. `views` is only used when it is a real count at or
 * above VIEW_BADGE_MIN, and never on stage 1. `date` is the day the listing
 * is hidden ("Dec 9"); without one, every sentence that names it is left out.
 * `live: false` is a seller whose only waiting listings are older hidden /
 * awaiting_payouts ones: they keep the r422 "almost live" copy.
 * @return {{title:string, body:string, emailSubject:string, emailIntro:string, hideLine:string, viewsUsed:number}}
 */
function copyFor(stage, {label, more = 0, views = 0, date = "", live = true}) {
  if (!live) return legacyCopyFor(stage, {label, more, views});
  const useViews = stage >= 2 && Number(views) >= VIEW_BADGE_MIN;
  const hideLine = date ?
    `If payouts aren't set up by ${date}, we'll hide the listing until you finish. It comes back on its own when you do.` : "";
  const noDateBody = "Set up payouts so buyers can pay. About 3 minutes.";
  let c;
  switch (stage) {
    case 1:
      c = {
        title: `Your ${label} is live`,
        body: noDateBody,
        emailSubject: `Your ${label} is live`,
        emailIntro: `Buyers can see your ${label} now. They can't check out until you set up payouts. ` +
          "Until then they see \"Seller is finishing setup\" where the Buy button goes.",
        hideLine,
      };
      break;
    case 2:
      c = {
        title: `Buyers can't pay for your ${label} yet`,
        body: "It's live, but nobody can buy it until payouts are set up.",
        emailSubject: `Buyers can't pay for your ${label} yet`,
        emailIntro: `Your ${label} is live, but nobody can buy it until payouts are set up.`,
        hideLine,
      };
      break;
    case 3:
      c = {
        title: `Your ${label} is still waiting on payout setup`,
        body: "The first buyer who wants it will have to wait for you.",
        emailSubject: `Still one step left on your ${label}`,
        emailIntro: `Your ${label} has been live for 3 days. ` +
          "The first buyer who wants it will have to wait for you to set up payouts.",
        hideLine,
      };
      break;
    default:
      c = {
        title: `Last reminder: set up payouts for your ${label}`,
        body: date ? `On ${date} we'll hide it until you finish.` : noDateBody,
        emailSubject: `Last reminder about your ${label}`,
        emailIntro: date ?
          `This is the last reminder. If payouts aren't set up by ${date}, we'll hide your ${label} until you finish. ` +
            "It comes back on its own when you do." :
          `This is the last reminder. Your ${label} is live, but nobody can buy it until payouts are set up.`,
        hideLine: "",
      };
  }
  if (useViews) {
    const n = Number(views);
    c.title = `${n} people have looked at your ${label}`;
    // Reminder 4 keeps its body: it is the only push that names the date.
    if (!(stage >= MAX_REMINDERS && date)) c.body = "They can't pay until you set up payouts.";
    c.emailSubject = c.title;
    c.emailIntro = `${n} people have looked at your ${label} in the last 7 days. ` +
      "They can't pay until you set up payouts.";
    c.hideLine = hideLine;
  }
  return {...c, viewsUsed: useViews ? Number(views) : 0};
}

/** r422 copy, for a listing that is still hidden / awaiting_payouts. */
function legacyCopyFor(stage, {label, more = 0, views = 0}) {
  const many = more > 0;
  const name = many ? `${label} and ${more} more` : label;
  const isAre = many ? "are" : "is";
  const isntArent = many ? "aren't" : "isn't";
  const useViews = stage >= 2 && Number(views) >= VIEW_BADGE_MIN;
  if (useViews) {
    return {
      title: `Buyers are already looking at your ${label}`,
      body: "Finish payout setup so they can buy it. About 3 minutes.",
      emailIntro: `Your ${label} has had ${Number(views)} views in the last 7 days, ` +
        "but buyers can't check out until your payout setup is done.",
      viewsUsed: Number(views),
    };
  }
  switch (stage) {
    case 1:
      return {
        title: `Your ${name} ${isAre} almost live`,
        body: "Finish payout setup to start selling. About 3 minutes.",
        emailIntro: `Your ${name} ${isAre} saved. ` +
          "Buyers will see it as soon as your payout setup is done.",
        viewsUsed: 0,
      };
    case 2:
      return {
        title: `Your ${name} ${isntArent} live yet`,
        body: "Buyers can't see it until payout setup is done. About 3 minutes.",
        emailIntro: `Your ${name} ${isntArent} visible to buyers yet. ` +
          "Finish payout setup and it publishes right away.",
        viewsUsed: 0,
      };
    case 3:
      return {
        title: `Your ${name} ${isAre} still waiting`,
        body: "Finish payout setup and it goes live right away.",
        emailIntro: `Your ${name} ${isAre} still waiting on payout setup. ` +
          "It goes live the moment you finish.",
        viewsUsed: 0,
      };
    default:
      return {
        title: `Last reminder: your ${name} ${isntArent} live`,
        body: "Finish payout setup any time and it publishes automatically.",
        emailIntro: `This is the last reminder. Your ${name} ${isAre} saved and ` +
          "will publish automatically whenever you finish payout setup.",
        viewsUsed: 0,
      };
  }
}

/** Pick the listing to name: the most-viewed one when views are real, else the newest. */
function pickListing(listings, nowMs) {
  const rows = (listings || []).map((l) => ({l, v: realViews7d(l, nowMs)}));
  if (!rows.length) return {listing: null, views: 0};
  const top = rows.slice().sort((a, b) => b.v - a.v)[0];
  if (top.v >= VIEW_BADGE_MIN) return {listing: top.l, views: top.v};
  const ms = (l) => (l.createdAt && l.createdAt.toMillis ? l.createdAt.toMillis() : 0);
  const newest = rows.slice().sort((a, b) => ms(b.l) - ms(a.l))[0];
  return {listing: newest.l, views: 0};
}

// 2026-11-30: the earliest clock start among the seller's waiting listings
// (lib/listFirstCore.sellerAnchorMs, the hide pass's clock). Now when no
// listing has a usable date.
function anchorFrom(listings, nowMs, clockEpochMs) {
  const a = require("./listFirstCore").sellerAnchorMs(listings, clockEpochMs);
  return a && a <= nowMs ? a : nowMs;
}

// ── Firestore + channels ────────────────────────────────────────────────

function defaultDeps() {
  const admin = require("firebase-admin");
  return {
    admin,
    db: admin.firestore(),
    sendPush: require("./push").sendPush,
    sendEmail: require("./email").sendEmail,
    loadTemplate: (name) => {
      try { return require(`../emails-build/transactional/${name}`); } catch (_e) {
        try { return require(`../emails/transactional/${name}`); } catch (_e2) { return null; }
      }
    },
    authEmail: async (uid) => {
      try { const u = await admin.auth().getUser(uid); return u.email || null; } catch (_e) { return null; }
    },
    logger: require("firebase-functions").logger,
  };
}

// 2026-11-30: a not-ready seller's live listings count, as do older ones
// still saved hidden / awaiting_payouts. Test listings never do. Equality-only
// queries, no new index.
async function awaitingListings(db, uid) {
  const {VAULT, mergeRows} = require("./listingVault");
  const waitingIn = (c) => db.collection(c).where("sellerId", "==", uid).where("status", "==", AWAITING_STATUS)
      .where("hiddenReason", "==", AWAITING_REASON).limit(50).get();
  const [live, waiting, priv] = await Promise.all([
    db.collection("listings").where("sellerId", "==", uid).where("status", "==", "active").limit(50).get(),
    waitingIn("listings"), waitingIn(VAULT),
  ]);
  const {waitsOnPayouts} = require("./listFirstCore");
  const rows = (docs) => docs.map((d) => ({id: d.id, ...d.data()}));
  return mergeRows(rows([...live.docs, ...waiting.docs]), rows(priv.docs)).filter((l) => waitsOnPayouts(l, l.id));
}

/**
 * When this live listing is hidden if payouts still aren't set up: clock
 * start + 8 days (lib/listFirstCore). 0 when there is no clock (config doc
 * missing), the listing isn't live, or the day has already passed.
 */
function hideAtMsFor(listing, nowMs, clockEpochMs) {
  try {
    if (!listing || listing.status !== "active") return 0;
    const core = require("./listFirstCore");
    const at = core.payoutHideAtMs(listing, clockEpochMs);
    return at && at > nowMs ? at : 0;
  } catch (_e) {
    return 0;
  }
}

/** Stop all future reminders for a seller. Idempotent; never throws. */
async function cancelReminders(uid, reason, deps) {
  deps = deps || defaultDeps();
  const ref = deps.db.collection(LOG_COLLECTION).doc(uid);
  try {
    await deps.db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) return;
      const d = s.data() || {};
      if (d.cancelledAtMs) return;
      tx.set(ref, {cancelledAtMs: Date.now(), cancelReason: String(reason || "charges-enabled"),
        claim: null}, {merge: true});
    });
    return true;
  } catch (e) {
    deps.logger.warn(`[payoutReminders] cancel failed ${uid}`, e && e.message);
    return false;
  }
}

/**
 * Send whichever reminder is due for this seller, if any. Safe to call from
 * any number of producers at once.
 * @return {Promise<object>} outcome summary (for logs/tests)
 */
async function runReminderForSeller(uid, opts = {}) {
  const deps = opts.deps || defaultDeps();
  const db = deps.db;
  const nowMs = opts.nowMs || Date.now();
  const trigger = opts.trigger || "schedule";
  const logRef = db.collection(LOG_COLLECTION).doc(uid);

  const userSnap = await db.collection("users").doc(uid).get();
  const user = userSnap.exists ? (userSnap.data() || {}) : {};
  if (user.stripeChargesEnabled === true) {
    await cancelReminders(uid, "charges-enabled", deps);
    return {uid, sent: false, reason: "charges-enabled"};
  }
  const listings = await awaitingListings(db, uid);
  if (!listings.length) return {uid, sent: false, reason: "no-awaiting-listings"};
  if (isQuietNow(user, nowMs)) return {uid, sent: false, reason: "quiet-hours"};
  // One clock for the anchor and the hide date (the schedule passes it in).
  const clockEpochMs = Object.prototype.hasOwnProperty.call(opts, "clockEpochMs") ?
    opts.clockEpochMs : await require("./listFirstCore").readClockEpochMs(db);
  const anchorNow = anchorFrom(listings, nowMs, clockEpochMs);

  // Claim the stage (transaction) so concurrent producers can't both send.
  const claimed = await db.runTransaction(async (tx) => {
    const s = await tx.get(logRef);
    let log = s.exists ? (s.data() || {}) : {};
    const patch = {};
    // A seller who used up the old four reminders and whose anchor has moved
    // later starts the sequence over, once. update(): whole fields are
    // replaced, so the old `sent` / `skipped` entries don't survive a merge.
    let fresh = null;
    if (s.exists && needsNewCycle(log, anchorNow, nowMs)) {
      fresh = newCycleLog(log, anchorNow, nowMs);
      log = {...log, ...fresh};
    }
    const write = (o) => {
      if (fresh) tx.update(logRef, {...fresh, ...o});
      else if (Object.keys(o).length) tx.set(logRef, o, {merge: true});
    };
    if (!Number.isFinite(Number(log.anchorMs))) {
      log.anchorMs = anchorNow;
      patch.anchorMs = log.anchorMs;
      patch.createdAtMs = nowMs;
    }
    if (log.claim && log.claim.atMs && nowMs - Number(log.claim.atMs) < CLAIM_STALE_MS) {
      write(patch);
      return {stage: null, reason: "claimed-elsewhere"};
    }
    const d = dueStage(log, nowMs);
    if (!d.stage) {
      write(patch);
      return d;
    }
    const skipped = {};
    (d.supersede || []).forEach((n) => { skipped[n] = {atMs: nowMs, reason: "superseded"}; });
    write({...patch, claim: {stage: d.stage, atMs: nowMs, trigger},
      ...(Object.keys(skipped).length ? {skipped} : {})});
    return {stage: d.stage, cycle: Number(log.cycle || 1), newCycle: !!fresh};
  });
  if (!claimed.stage) return {uid, sent: false, reason: claimed.reason};
  const stage = claimed.stage;
  const cycle = claimed.cycle || 1;

  // Name a live listing when there is one (2026-11-30).
  const liveOnes = listings.filter((l) => l.status === "active");
  const pool = liveOnes.length ? liveOnes : listings;
  const {listing, views} = pickListing(pool, nowMs);
  const label = itemLabel(listing);
  const date = shortDate(hideAtMsFor(listing, nowMs, clockEpochMs), quietWindowFor(user).tz);
  const copy = copyFor(stage, {label, more: pool.length - 1, views, date, live: liveOnes.length > 0});

  let channel = null;
  let pushRes = null;
  let emailRes = null;
  try {
    pushRes = await deps.sendPush(uid, {
      title: copy.title,
      body: copy.body,
      deepLink: SETUP_DEEPLINK,
      imageUrl: (listing && listing.photos && listing.photos[0]) || "",
      kind: "payout-setup-reminder",
      // No listingId on purpose: the web push click handler opens
      // /?listing=<id> when one is present, and this listing isn't public.
      data: {kind: "payout-setup-reminder", stage: String(stage), webUrl: "/?payouts=setup"},
    }, PUSH_CATEGORY, {threadId: "payouts"});
  } catch (e) {
    pushRes = {sent: 0, skipped: "push-error"};
  }
  const pushed = !!(pushRes && pushRes.sent > 0);
  if (pushed) channel = "push";
  if (!pushed && pushRes && pushRes.skipped === "quiet-hours") {
    // sendPush's own quiet window (user prefs) disagreed with ours: release
    // the claim and let the next run try again.
    await logRef.set({claim: null}, {merge: true});
    return {uid, sent: false, reason: "quiet-hours-push", stage};
  }
  // Reminders 1 and 4: email as well. 2 and 3: email only when no push landed.
  if (!pushed || BOTH_CHANNEL_STAGES.includes(stage)) {
    const to = (await deps.authEmail(uid)) || user.email || null;
    const Tpl = deps.loadTemplate("PayoutSetupReminder");
    if (to && Tpl) {
      const ctx = {user: {uid, ...user}, listing, label, more: listings.length - 1,
        stage, copy, setupUrl: SETUP_URL};
      try {
        emailRes = await deps.sendEmail({
          to, uid, react: Tpl(ctx), subject: Tpl.subject(ctx),
          category: EMAIL_CATEGORY, template: "PayoutSetupReminder",
          // A later cycle is a new email, not a repeat of cycle 1's.
          idempotencyKey: cycle > 1 ? `payout-reminder-${uid}-c${cycle}-${stage}` : `payout-reminder-${uid}-${stage}`,
        });
      } catch (e) {
        emailRes = {skipped: true, reason: "email-error"};
      }
      if (emailRes && emailRes.sent === true) channel = pushed ? "push+email" : "email";
    }
  }

  const pushWhy = pushRes ? (pushRes.skipped || `sent=${pushRes.sent || 0}`) : "none";
  if (channel) {
    await db.runTransaction(async (tx) => {
      const s = await tx.get(logRef);
      const log = s.exists ? (s.data() || {}) : {};
      const count = Number(log.count || 0) + 1;
      tx.set(logRef, {
        sent: {[stage]: {atMs: nowMs, channel, listingId: listing ? listing.id : null,
          title: copy.title, viewsUsed: copy.viewsUsed, trigger, pushWhy}},
        count,
        claim: null,
        ...(stage >= MAX_REMINDERS ? {doneAtMs: nowMs} : {}),
      }, {merge: true});
    });
    deps.logger.info(`[payoutReminders] sent stage ${stage} to ${uid} via ${channel} (${trigger})`);
    return {uid, sent: true, stage, channel, title: copy.title, cycle, ...(claimed.newCycle ? {newCycle: true} : {})};
  }
  // No channel reached the seller (no token AND no email / unsubscribed).
  // Record it so the stage isn't retried every 30 minutes forever.
  await logRef.set({
    skipped: {[stage]: {atMs: nowMs, reason: "no-channel", pushWhy,
      emailWhy: emailRes ? (emailRes.reason || emailRes.error || "not-sent") : "no-email-or-template"}},
    claim: null,
    ...(stage >= MAX_REMINDERS ? {doneAtMs: nowMs} : {}),
  }, {merge: true});
  return {uid, sent: false, reason: "no-channel", stage};
}

const SWEEP_SCAN_LIMIT = 2000; // listings per page
const SWEEP_MAX_PAGES = 100; // a runaway stop (200,000 live listings), not a working limit

/**
 * The scheduled pass (payoutSetupReminders, every 30 min). Finds every seller
 * who can't take payment and has a listing that waits on payouts, whatever
 * the listing's age, and sends whichever reminder is due.
 *
 * Reads per run: every live listing (in pages of SWEEP_SCAN_LIMIT) and every hidden
 * / awaiting_payouts listing (up to 1000), as projections; up to 500 open
 * listingInterest rows; one users doc per distinct seller found; one
 * payoutReminders doc per seller who can't take payment; config/listFirst.
 * Only a seller with a reminder actually due costs more (runReminderForSeller).
 *
 * @param {{nowMs?:number, deps?:object, onSellerReady?:function, isTestUid?:function}} opts
 *   onSellerReady(uid): a charges-enabled seller who still has an
 *   awaiting_payouts listing or a waiting buyer (missed webhook).
 *   isTestUid(uid): QA sellers are never reminded; an error counts as QA.
 * @return {Promise<object>} summary for the log
 */
async function runReminderSweep(opts = {}) {
  const deps = opts.deps || defaultDeps();
  const db = deps.db;
  const nowMs = opts.nowMs || Date.now();
  const core = require("./listFirstCore");
  const summary = {scanned: 0, sellers: 0, unready: 0, sent: 0, published: 0, readyHandled: 0,
    testSkipped: 0, notDue: 0, skipped: {}};
  // heal = a ready seller here means a missed webhook: publish / tell buyers.
  const heal = new Set();
  // seller uid -> their listings that wait on payouts (ids and dates only).
  const bySeller = new Map();
  const add = (d, extra) => {
    const l = {id: d.id, ...(d.data() || {}), ...extra};
    if (!l.sellerId || !core.waitsOnPayouts(l, d.id)) return;
    if (!bySeller.has(l.sellerId)) bySeller.set(l.sellerId, []);
    bySeller.get(l.sellerId).push(l);
  };
  const FIELDS = ["sellerId", "createdAt", "publishedAt", "isTest", "isTestListing"];
  try {
    const snaps = await Promise.all(["listings", require("./listingVault").VAULT].map((c) => db.collection(c)
        .where("status", "==", AWAITING_STATUS)
        .where("hiddenReason", "==", AWAITING_REASON)
        .select(...FIELDS)
        .limit(1000).get()));
    const waiting = new Map(snaps.flatMap((s) => s.docs).map((d) => [d.id, d])); // once each
    summary.scanned += waiting.size;
    waiting.forEach((d) => {
      const sid = (d.data() || {}).sellerId;
      if (sid) heal.add(sid);
      add(d, {status: AWAITING_STATUS, hiddenReason: AWAITING_REASON});
    });
  } catch (e) {
    deps.logger.error("[payoutReminders] scan failed", e);
    return {...summary, error: "scan-failed"};
  }
  try {
    // Every live listing, whatever its age. Single-field index only.
    // 2026-12-23: read in pages until there are no more. It used to stop at
    // the first SWEEP_SCAN_LIMIT listings, so with 4,000+ live some sellers
    // were never looked at.
    let last = null;
    for (let page = 0; page < SWEEP_MAX_PAGES; page++) {
      let q = db.collection("listings").where("status", "==", "active")
          .orderBy("__name__").select(...FIELDS).limit(SWEEP_SCAN_LIMIT);
      if (last) q = q.startAfter(last);
      const live = await q.get();
      summary.scanned += live.size;
      live.docs.forEach((d) => add(d, {status: "active"}));
      if (live.size < SWEEP_SCAN_LIMIT) { last = null; break; }
      last = live.docs[live.docs.length - 1].id; // the document id: what "__name__" orders by
    }
    if (last) {
      deps.logger.error(`[payoutReminders] live scan stopped after ${SWEEP_MAX_PAGES} pages of ${SWEEP_SCAN_LIMIT}; some sellers were not looked at`);
    }
  } catch (e) {
    deps.logger.error("[payoutReminders] live scan failed", e);
  }
  try {
    const waiting = await db.collection("listingInterest")
        .where("notifiedAt", "==", null).limit(500).get();
    waiting.docs.forEach((d) => { const sid = d.data().sellerId; if (sid) heal.add(sid); });
  } catch (e) {
    deps.logger.error("[payoutReminders] waiting-buyer scan failed", e);
  }
  const sellers = [...new Set([...heal, ...bySeller.keys()])];
  summary.sellers = sellers.length;
  const getAll = async (col, ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i += 100) {
      out.push(...await db.getAll(...ids.slice(i, i + 100).map((id) => db.collection(col).doc(id))));
    }
    return out;
  };
  const userSnaps = await getAll("users", sellers);
  const unready = [];
  for (const us of userSnaps) {
    if (us.exists && us.data().stripeChargesEnabled === true) {
      // Ready: never reminded. One with a listing still held back or a buyer
      // still waiting is published / its buyers told, and its log cancelled.
      if (!heal.has(us.id)) continue;
      try {
        const r = opts.onSellerReady ? await opts.onSellerReady(us.id) : await cancelReminders(us.id, "charges-enabled", deps);
        summary.published += (r && r.published) || 0;
        summary.readyHandled++;
      } catch (e) {
        deps.logger.warn(`[payoutReminders] seller ${us.id} failed`, e && e.message);
      }
    } else if (bySeller.has(us.id)) {
      unready.push(us.id);
    }
  }
  summary.unready = unready.length;
  const clockEpochMs = await core.readClockEpochMs(db);
  const logSnaps = unready.length ? await getAll(LOG_COLLECTION, unready) : [];
  for (const ls of logSnaps) {
    const uid = ls.id;
    try {
      const anchor = core.sellerAnchorMs(bySeller.get(uid), clockEpochMs);
      // Nothing due and no new cycle: no further reads for this seller.
      if (!mayBeDue(ls.exists ? ls.data() : null, anchor, nowMs)) { summary.notDue++; continue; }
      let testSeller = false;
      if (opts.isTestUid) {
        try { testSeller = await opts.isTestUid(uid); } catch (_e) { testSeller = true; }
      }
      if (testSeller) { summary.testSkipped++; continue; }
      const r = await runReminderForSeller(uid, {trigger: "schedule", clockEpochMs, nowMs, deps});
      if (r.sent) summary.sent++;
      else summary.skipped[r.reason] = (summary.skipped[r.reason] || 0) + 1;
    } catch (e) {
      deps.logger.warn(`[payoutReminders] seller ${uid} failed`, e && e.message);
    }
  }
  return summary;
}

module.exports = {
  CADENCE_MS, MAX_REMINDERS, MIN_GAP_MS, CLAIM_STALE_MS, VIEW_BADGE_MIN,
  AWAITING_STATUS, AWAITING_REASON, EMAIL_CATEGORY, PUSH_CATEGORY, LOG_COLLECTION,
  SETUP_URL, SETUP_DEEPLINK, DEFAULT_TZ, BOTH_CHANNEL_STAGES,
  NEW_CYCLE_MIN_SHIFT_MS, needsNewCycle, newCycleLog, mayBeDue,
  dueStage, isQuietNow, quietWindowFor, localMinutes, itemLabel, copyFor, legacyCopyFor, shortDate,
  pickListing, anchorFrom, realViews7d,
  runReminderForSeller, runReminderSweep, SWEEP_SCAN_LIMIT, SWEEP_MAX_PAGES, cancelReminders, awaitingListings,
};

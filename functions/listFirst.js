// functions/listFirst.js
//
// LIST-FIRST seller onboarding (founder ruling 2026-10-19) — Cloud Functions.
// Core helpers + constants live in ./lib/listFirstCore.js.
//
//   countListingCreate       onDocumentCreated(listings/{id}) — maintains the
//                            per-seller daily counter the create RULE reads
//                            (users/{uid}/rateLimits/listingCreate).
//   notifySellerInterest     callable — buyer taps "Seller is finishing setup
//                            — tap to get notified": records interest and
//                            nudges the seller (push + email + in-app).
//   hideUnonboardedListings  scheduled daily — hides (not deletes) listings
//                            whose seller still isn't charges-ready 8 days
//                            after the listing's clock start (2026-11-30),
//                            emails "Finish setup to relist";
//                            ALSO the self-heal pass that relists + notifies
//                            buyers for sellers who became ready since the
//                            last run (no onUpdate trigger — the #34 rule).
//                            ALSO holds live clubs and bags whose seller has
//                            no ship-from address (2026-12-17).

const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const {notify} = require("./lib/notify");
const {RESEND_API_KEY, UNSUBSCRIBE_SECRET} = require("./lib/email");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");
const {
  APP_URL, PAYOUT_SETUP_URL, RATE_WINDOW_MS, PAYOUT_HIDE_DAYS,
  HIDDEN_STATUS, HIDDEN_REASON, AWAITING_REASON,
  emailFor, lookupUser, onSellerChargesReady, interestTapAllowed, recordInterestAndNudge,
  shouldHideForPayouts, readClockEpochMs,
  countsTowardFormLimit,
} = require("./lib/listFirstCore");

const USER_CALLABLE = {
  region: "us-central1", memory: "256MiB", timeoutSeconds: 30,
  concurrency: 80, maxInstances: 100,
};
const LIGHT_TRIGGER = {
  region: "us-central1", memory: "256MiB", timeoutSeconds: 60,
  concurrency: 80, maxInstances: 100,
};
const EMAIL_SECRETS = [RESEND_API_KEY, UNSUBSCRIBE_SECRET];

// ── countListingCreate ─────────────────────────────────────────────────
// Rolling 24h window: {count, resetAt}. The rule admits a create while
// count < cap OR resetAt has passed, so this seeds a new window the first
// time a create lands after resetAt. Fires AFTER the create, so the 11th
// create in a window is the first one denied. (A burst of parallel creates
// can overshoot by a few before the counter catches up — acceptable for a
// throttle; the rule, not this trigger, is the enforcement point.)
exports.countListingCreate = onDocumentCreated(
    {document: "listings/{listingId}", ...LIGHT_TRIGGER},
    async (event) => {
      const d = (event.data && event.data.data()) || {};
      const uid = d.sellerId;
      if (!uid) return;
      // 2026-12-03: a listing from a test account is marked on the listing
      // itself, so the web feed (which sees only the listing) leaves it out.
      // 2026-12-05: and hidden (status "hidden", reason "test_account"). This
      // is the one point every create passes through: the app's Sell form
      // (client write), CSV, the seller API, admin re-creates. The server
      // paths already create it hidden (lib/listingCreate); this catches the
      // rest within seconds of the write.
      let testHidden = false;
      try {
        const ta = require("./lib/testAccounts");
        const tctx = ta.adminCtx();
        const stamped = await ta.stampIfTestListing(tctx, d, event.params.listingId);
        if (stamped) logger.info("countListingCreate: test listing stamped + hidden", {listingId: event.params.listingId});
        testHidden = stamped || await ta.isTestListing(d, event.params.listingId, tctx);
      } catch (e) {
        logger.warn("countListingCreate: test-listing stamp failed", {error: String(e && e.message || e)});
      }
      // Admin re-creates (releaseListingHold) don't count against the seller.
      if (d.moderationCleared === true) return;
      const db = admin.firestore();
      const ref = db.collection("users").doc(uid)
          .collection("rateLimits").doc("listingCreate");
      // CSV and API listings have their own daily cap (lib/listingCreate);
      // they never use up the Sell form's.
      if (countsTowardFormLimit(d)) try {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const now = Date.now();
          const cur = snap.exists ? (snap.data() || {}) : {};
          const resetMs = cur.resetAt && cur.resetAt.toMillis ? cur.resetAt.toMillis() : 0;
          if (!snap.exists || resetMs <= now) {
            tx.set(ref, {
              count: 1,
              windowStartedAt: admin.firestore.Timestamp.fromMillis(now),
              resetAt: admin.firestore.Timestamp.fromMillis(now + RATE_WINDOW_MS),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          } else {
            tx.update(ref, {
              count: admin.firestore.FieldValue.increment(1),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        });
      } catch (e) {
        logger.error(`countListingCreate failed for ${uid}`, e);
      }
      // A seller who can't take payment yet has no live listing (2026-12-07,
      // see below). A seller who CAN take payment: a club or bag without a
      // ship-from address is held. onCreate only; no onUpdate trigger (#34).
      // A test listing is never published or moved to another hidden reason
      // (which a later sweep could publish).
      if (testHidden) return;
      const status = String(d.status || "active");
      const awaiting = status === HIDDEN_STATUS && d.hiddenReason === AWAITING_REASON;
      if (status !== "active" && !awaiting) return;
      try {
        const us = await db.collection("users").doc(uid).get();
        const ready = us.exists && us.data().stripeChargesEnabled === true;
        if (ready) {
          // An awaiting_payouts create by a ready seller is left to
          // onSellerChargesReady (payoutSetupReminders sweep), as before.
          if (status !== "active") return;
          // Ready to take payment, but a club or bag still needs an address.
          if (await require("./lib/shipFromHold").holdIfNeeded(db, admin.firestore.FieldValue, event.data.ref, us.data())) {
            logger.info(`[listFirst] held for ship-from ${event.params.listingId} (seller ${uid})`);
          }
          return;
        }
        // 2026-12-07 (founder): no listing is live before its seller can take
        // payment. An awaiting_payouts create stays as it is; an "active"
        // create (installed iOS builds, older web) is demoted to it here,
        // seconds after the write. onSellerChargesReady publishes both when
        // Stripe enables charges.
        if (awaiting) return;
        const lref = event.data.ref;
        const demoted = await db.runTransaction(async (tx) => {
          const cur = await tx.get(lref);
          const l = cur.exists ? (cur.data() || {}) : null;
          // Only a listing still live: one that was taken down, held for
          // photos or moderated meanwhile stays where it is.
          if (!l || l.status !== "active") return false;
          tx.update(lref, {
            status: HIDDEN_STATUS,
            hiddenReason: AWAITING_REASON,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          return true;
        });
        if (demoted) logger.info(`[listFirst] unready seller's active create → awaiting_payouts ${event.params.listingId} (seller ${uid})`);
      } catch (e) {
        logger.error(`[listFirst] awaiting_payouts demotion failed ${event.params.listingId}`, e);
      }
    },
);

// ── notifySellerInterest ───────────────────────────────────────────────
// data: {listingId}
// returns {ok, alreadyBuyable?, duplicate?, interestCount?}
exports.notifySellerInterest = onCall(
    {...USER_CALLABLE, secrets: EMAIL_SECRETS},
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Sign in required.");
      const buyerId = request.auth.uid;
      const listingId = request.data && request.data.listingId;
      if (!listingId || typeof listingId !== "string" || listingId.length > 64) {
        throw new HttpsError("invalid-argument", "listingId required");
      }
      const db = admin.firestore();
      const lSnap = await db.collection("listings").doc(listingId).get(); // a private one reads as removed
      if (!lSnap.exists) throw new HttpsError("not-found", "Listing not found");
      const listing = {id: lSnap.id, ...lSnap.data()};
      if (listing.sellerId === buyerId) {
        throw new HttpsError("failed-precondition", "That's your own listing.");
      }
      if (listing.status !== "active") {
        throw new HttpsError("failed-precondition", "This listing isn't available.");
      }
      const seller = await lookupUser(listing.sellerId);
      if (seller.stripeChargesEnabled) {
        // Race: seller finished setup while the buyer was looking. Tell the
        // client to refresh and show Buy Now.
        return {ok: true, alreadyBuyable: true};
      }
      if (!(await interestTapAllowed(buyerId))) {
        throw new HttpsError("resource-exhausted", "Too many requests — try again later.");
      }

      // 2026-11-30: record + nudge is shared with an offer accepted before
      // payouts (listFirstCore.recordInterestAndNudge). The web client also
      // calls this when checkout answers seller_not_ready.
      // The seller nudge is in-app + push + email together; caps unchanged.
      const r = await recordInterestAndNudge({listing, buyerId, seller});
      if (r.duplicate) return {ok: true, duplicate: true, interestCount: r.interestCount};
      logger.info(`[listFirst] interest recorded ${listingId} by ${buyerId} (n=${r.interestCount}, nudged=${r.sellerNudged})`);
      return {ok: true, interestCount: r.interestCount, sellerNudged: r.sellerNudged};
    },
);

// ── hideUnonboardedListings ────────────────────────────────────────────
exports.hideUnonboardedListings = onSchedule(
    {
      schedule: "every day 04:00",
      timeZone: "America/Chicago",
      region: "us-central1",
      memory: "512MiB",
      timeoutSeconds: 300,
      secrets: [...EMAIL_SECRETS, OPS_ALERT_WEBHOOK],
    },
    async () => {
      const db = admin.firestore();
      const nowMs = Date.now();
      const cutoff = admin.firestore.Timestamp.fromMillis(
          nowMs - PAYOUT_HIDE_DAYS * 86400000);
      const summary = {scanned: 0, hidden: 0, sellersEmailed: 0, healedSellers: 0,
        relisted: 0, buyersNotified: 0};

      // Pass A — hide (2026-11-30): a live listing whose seller still can't
      // take payment 8 days after its clock start = max(createdAt,
      // publishedAt, config/listFirst.clockEpochMs). No clockEpochMs = hide
      // nothing. Decision: listFirstCore.shouldHideForPayouts. Uses the
      // existing (status ASC, createdAt DESC) index.
      const clockEpochMs = await readClockEpochMs(db);
      if (clockEpochMs == null) {
        logger.warn("[hideUnonboarded] config/listFirst.clockEpochMs is not set; nothing will be hidden");
      }
      const old = clockEpochMs == null ? {size: 0, docs: []} : await db.collection("listings")
          .where("status", "==", "active")
          .where("createdAt", "<", cutoff)
          .orderBy("createdAt", "desc")
          .limit(500).get();
      summary.scanned = old.size;
      const candidatesBySeller = new Map();
      old.docs.forEach((d) => {
        const l = d.data() || {};
        if (!l.sellerId) return;
        if (!candidatesBySeller.has(l.sellerId)) candidatesBySeller.set(l.sellerId, []);
        candidatesBySeller.get(l.sellerId).push({id: d.id, ref: d.ref, title: l.title || "Untitled", l});
      });
      const candidateIds = [...candidatesBySeller.keys()];
      const candidateUsers = candidateIds.length
        ? await db.getAll(...candidateIds.map((id) => db.collection("users").doc(id)))
        : [];
      const bySeller = new Map();
      const tl = require("./lib/testAccounts");
      const tctx = tl.adminCtx();
      for (const us of candidateUsers) {
        const sellerReady = us.exists && us.data().stripeChargesEnabled === true;
        if (sellerReady) continue;
        // 2026-11-16 rule: a QA seller's listings are never swept or emailed.
        let testSeller = true;
        try { testSeller = await tl.isTestUid(us.id, tctx); } catch (_e) { testSeller = true; }
        const rows = (candidatesBySeller.get(us.id) || []).filter((r) =>
          shouldHideForPayouts(r.l, {sellerReady, testSeller, clockEpochMs, nowMs}));
        if (rows.length) bySeller.set(us.id, rows);
      }
      const sellerIds = [...bySeller.keys()];
      for (const uid of sellerIds) {
        const rows = bySeller.get(uid) || [];
        if (!rows.length) continue;
        try {
          const batch = db.batch();
          rows.forEach((r) => batch.update(r.ref, {
            status: HIDDEN_STATUS,
            hiddenReason: HIDDEN_REASON,
            hiddenAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          }));
          await batch.commit();
          await require("./lib/listingVault").closeMany(db, rows.map((r) => r.id));
          summary.hidden += rows.length;
        } catch (e) {
          logger.error(`[hideUnonboarded] batch failed for ${uid}`, e);
          continue;
        }
        try {
          const seller = await lookupUser(uid);
          const n = rows.length;
          const res = await notify({
            recipientUid: uid,
            dedupeKey: `hidden:${uid}:${new Date().toISOString().slice(0, 10)}`,
            inApp: {
              type: "listings_hidden",
              title: n === 1 ? "Your listing is paused" : `${n} listings paused`,
              body: "Finish payout setup to relist — they go live again automatically.",
              listingId: rows[0].id,
            },
            push: {
              payload: {
                title: n === 1 ? `"${String(rows[0].title).slice(0, 40)}" is paused` : `${n} listings paused`,
                body: `They've been live ${PAYOUT_HIDE_DAYS} days without payouts set up. Finish setup (~3 min) to relist.`,
                deepLink: "teebox://payouts",
                kind: "listings-hidden",
                data: {kind: "listings-hidden", count: String(n)},
              },
              category: "orders",
              opts: {threadId: "payouts"},
            },
            email: emailFor({
              templateName: "SellerListingsHidden",
              to: seller.email, uid,
              ctx: {user: seller, listings: rows.map((r) => ({id: r.id, title: r.title})),
                appUrl: APP_URL, setupUrl: PAYOUT_SETUP_URL, days: PAYOUT_HIDE_DAYS},
            }),
          });
          if (res && res.email && res.email.sent) summary.sellersEmailed++;
        } catch (e) {
          logger.warn(`[hideUnonboarded] notify failed for ${uid}`, e && e.message);
        }
      }

      // Pass B — self-heal: sellers who became charges-ready since the last
      // run (webhook flipped the flag but nothing relisted/notified). Candidates
      // = owners of hidden listings ∪ sellers with un-notified interest.
      const candidates = new Set();
      try {
        const hidden = await Promise.all(["listings", require("./lib/listingVault").VAULT].map((c) => db.collection(c)
            .where("status", "==", HIDDEN_STATUS)
            .where("hiddenReason", "==", HIDDEN_REASON)
            .limit(500).get()));
        hidden.flatMap((s) => s.docs).forEach((d) => { const s = d.data().sellerId; if (s) candidates.add(s); });
        const waiting = await db.collection("listingInterest")
            .where("notifiedAt", "==", null).limit(500).get();
        waiting.docs.forEach((d) => { const s = d.data().sellerId; if (s) candidates.add(s); });
      } catch (e) {
        logger.error("[hideUnonboarded] candidate scan failed", e);
      }
      const candIds = [...candidates];
      const candSnaps = candIds.length
        ? await db.getAll(...candIds.map((id) => db.collection("users").doc(id)))
        : [];
      for (const s of candSnaps) {
        if (!(s.exists && s.data().stripeChargesEnabled === true)) continue;
        const r = await onSellerChargesReady(s.id);
        summary.healedSellers++;
        summary.relisted += r.relisted;
        summary.buyersNotified += r.buyersNotified;
      }
      // Pass C (2026-12-17): a live club or bag whose seller has no ship-from
      // address is held (lib/shipFromHold). releaseExpiredReservations tells
      // the seller and publishes it once the address is there.
      try {
        summary.shipFrom = await require("./lib/shipFromHold").holdLive(db, admin.firestore.FieldValue,
            {alert: (title, details) => opsAlert("warn", title, details)});
      } catch (e) {
        logger.error("[hideUnonboarded] ship-from check failed", e);
      }
      logger.info("[hideUnonboarded] done", summary);
    },
);

// ── payoutSetupReminders (r422) ────────────────────────────────────────
// Every 30 min: every seller who can't take payment yet and has a listing
// buyers can see gets whichever reminder is due (at their anchor, then 24h,
// 3d, 7d; max 4; quiet hours 21-08 seller-local, Central by default).
// Reminders 1 and 4 go by push and email, 2 and 3 by push with email when no
// push lands. Sellers who turn out to be charges-enabled are published /
// their waiting buyers told instead (self-heal for a missed webhook) and
// their reminders cancelled. The per-seller log (payoutReminders/{uid}) makes
// every run idempotent. All logic: lib/payoutReminders.js.
// 2026-11-30: listings are live before payouts, so the scan no longer goes
// by listing age. It reads every live listing (and the older hidden /
// awaiting_payouts ones), groups them by seller, and keeps the sellers who
// can't take payment: a listing made three weeks ago counts like one made
// today. The anchor is the earliest clock start among a seller's listings
// (listFirstCore.sellerAnchorMs, the hide pass's clock).
// The sweep itself is lib/payoutReminders.runReminderSweep.
exports.payoutSetupReminders = onSchedule(
    {
      schedule: "every 30 minutes",
      timeZone: "America/Chicago",
      region: "us-central1",
      memory: "512MiB",
      timeoutSeconds: 300,
      secrets: EMAIL_SECRETS,
    },
    async () => {
      const tl = require("./lib/testAccounts");
      const tctx = tl.adminCtx();
      const summary = await require("./lib/payoutReminders").runReminderSweep({
        // A ready seller with something still held back: publish / tell buyers
        // (cancels their reminders first).
        onSellerReady: onSellerChargesReady,
        // 2026-11-16 rule: a QA seller is never reminded.
        isTestUid: (uid) => tl.isTestUid(uid, tctx),
      });
      logger.info("[payoutReminders] done", summary);
    },
);

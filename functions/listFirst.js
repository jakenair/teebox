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

const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const {notify} = require("./lib/notify");
const {RESEND_API_KEY, UNSUBSCRIBE_SECRET} = require("./lib/email");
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
      // 2026-11-30 (founder): a listing is live before payouts are set up.
      // A seller who can't take payment yet keeps an "active" create as is
      // (Buy was never possible: createPaymentIntent 409s for an unready
      // seller). Older app builds and API clients still save such a listing
      // as hidden/awaiting_payouts; publish those here, seconds after create.
      // A seller who CAN take payment is unchanged: a club or bag without a
      // ship-from address is held. onCreate only; no onUpdate trigger (#34).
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
        if (!awaiting) return; // already live
        const lref = event.data.ref;
        const promoted = await db.runTransaction(async (tx) => {
          const cur = await tx.get(lref);
          const l = cur.exists ? (cur.data() || {}) : null;
          // Only a listing still in exactly that state: one that was taken
          // down, held for photos or moderated meanwhile stays where it is.
          if (!l || l.status !== HIDDEN_STATUS || l.hiddenReason !== AWAITING_REASON) return false;
          tx.update(lref, {
            status: "active",
            hiddenReason: admin.firestore.FieldValue.delete(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          return true;
        });
        if (promoted) logger.info(`[listFirst] awaiting_payouts create → active ${event.params.listingId} (seller ${uid})`);
      } catch (e) {
        logger.error(`[listFirst] live-before-payouts promotion failed ${event.params.listingId}`, e);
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
      const lSnap = await db.collection("listings").doc(listingId).get();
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

      // 2026-11-30: record + nudge is shared with a refused checkout and an
      // offer accepted before payouts (listFirstCore.recordInterestAndNudge).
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
      secrets: EMAIL_SECRETS,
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
        const hidden = await db.collection("listings")
            .where("status", "==", HIDDEN_STATUS)
            .where("hiddenReason", "==", HIDDEN_REASON)
            .limit(500).get();
        hidden.docs.forEach((d) => { const s = d.data().sellerId; if (s) candidates.add(s); });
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
      logger.info("[hideUnonboarded] done", summary);
    },
);

// ── payoutSetupReminders (r422) ────────────────────────────────────────
// Every 30 min: every seller who can't take payment yet and has a listing
// buyers can see gets whichever reminder is due (right after save, 24h, 3d,
// 7d; max 4; quiet hours 21-08 seller-local, Central by default). Reminders 1
// and 4 go by push and email, 2 and 3 by push with email when no push lands.
// Sellers who turn out to be charges-enabled are published / their waiting
// buyers told instead (self-heal for a missed webhook) and their reminders
// cancelled. The per-seller log (payoutReminders/{uid}) makes every run
// idempotent. All logic: lib/payoutReminders.js.
// 2026-11-30: listings are live before payouts, so the sellers to look at
// are the owners of (a) older hidden/awaiting_payouts listings, (b) live
// listings created in the last REMINDER_SCAN_DAYS days and (c) listings with
// a buyer still waiting to be told.
const REMINDER_SCAN_DAYS = 9; // last reminder is day 7, plus quiet-hours slack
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
      const db = admin.firestore();
      const pr = require("./lib/payoutReminders");
      const summary = {sellers: 0, sent: 0, published: 0, skipped: {}};
      // heal = a ready seller here means a missed webhook: publish / tell buyers.
      const heal = new Set();
      const remind = new Set();
      try {
        const snap = await db.collection("listings")
            .where("status", "==", HIDDEN_STATUS)
            .where("hiddenReason", "==", AWAITING_REASON)
            .limit(1000).get();
        snap.docs.forEach((d) => { const s = d.data().sellerId; if (s) { heal.add(s); remind.add(s); } });
      } catch (e) {
        logger.error("[payoutReminders] scan failed", e);
        return;
      }
      try {
        const since = admin.firestore.Timestamp.fromMillis(Date.now() - REMINDER_SCAN_DAYS * 86400000);
        // Same (status ASC, createdAt DESC) index the hide pass uses.
        const live = await db.collection("listings")
            .where("status", "==", "active")
            .where("createdAt", ">=", since)
            .orderBy("createdAt", "desc")
            .limit(1000).get();
        live.docs.forEach((d) => { const s = d.data().sellerId; if (s) remind.add(s); });
      } catch (e) {
        logger.error("[payoutReminders] live scan failed", e);
      }
      try {
        const waiting = await db.collection("listingInterest")
            .where("notifiedAt", "==", null).limit(500).get();
        waiting.docs.forEach((d) => { const s = d.data().sellerId; if (s) heal.add(s); });
      } catch (e) {
        logger.error("[payoutReminders] waiting-buyer scan failed", e);
      }
      const sellers = [...new Set([...heal, ...remind])];
      summary.sellers = sellers.length;
      const userSnaps = [];
      for (let i = 0; i < sellers.length; i += 100) {
        userSnaps.push(...await db.getAll(...sellers.slice(i, i + 100).map((id) => db.collection("users").doc(id))));
      }
      for (const us of userSnaps) {
        const uid = us.id;
        try {
          if (us.exists && us.data().stripeChargesEnabled === true) {
            if (!heal.has(uid)) continue; // an ordinary ready seller with a new listing
            const r = await onSellerChargesReady(uid);
            summary.published += (r && r.published) || 0;
            continue;
          }
          if (!remind.has(uid)) continue;
          const r = await pr.runReminderForSeller(uid, {trigger: "schedule"});
          if (r.sent) summary.sent++;
          else summary.skipped[r.reason] = (summary.skipped[r.reason] || 0) + 1;
        } catch (e) {
          logger.warn(`[payoutReminders] seller ${uid} failed`, e && e.message);
        }
      }
      logger.info("[payoutReminders] done", summary);
    },
);

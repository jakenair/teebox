// functions/lib/listFirstCore.js
//
// LIST-FIRST seller onboarding (founder ruling 2026-10-19) — shared core.
//
// Anyone with a verified email can create a listing without finishing
// Stripe; Stripe is required only before an item can be BOUGHT (the
// createPaymentIntent 409 money gate, unchanged). This module holds the
// pieces that several entry points need:
//
//   • onSellerChargesReady(uid)  — the moment a seller becomes charges-ready
//       (getStripeAccountStatus sync, or the daily sweep's self-heal pass):
//       relist their auto-hidden listings and tell every buyer who tapped
//       "notify me" that the item can now be bought.
//   • constants shared with firestore.rules (daily cap) and the client
//       (hidden status + reason).
//
// Plain helpers only — the Cloud Functions live in ../listFirst.js so the
// deploy scanner never sees a non-function export.

const admin = require("firebase-admin");
const {logger} = require("firebase-functions");
const {notify} = require("./notify");
const {CATEGORIES} = require("./email");

const APP_URL = "https://teeboxmarket.com";
// Deep link that mints a FRESH Stripe account link on arrival (client
// ?payouts=setup handler → A['stripe-connect'] → createStripeOnboardingLink).
const PAYOUT_SETUP_URL = `${APP_URL}/?payouts=setup`;
// MUST match listingDailyCap() in firestore.rules.
const LISTING_DAILY_CAP = 10;
const RATE_WINDOW_MS = 24 * 60 * 60 * 1000;
// 2026-11-30 (founder): a listing is live before payouts. If payouts still
// aren't set up 8 days after its clock start (one day after the day-7
// reminder) it is hidden (payouts_pending) and comes back when the seller
// finishes. Clock start = max(createdAt, publishedAt, clockEpochMs), where
// clockEpochMs is config/listFirst.clockEpochMs (set by the founder at ship).
// No clockEpochMs = nothing is hidden.
const PAYOUT_HIDE_DAYS = 8;
const CLOCK_CONFIG_DOC = "config/listFirst";
// Seller-level ceiling on "Someone wants your [item]" nudges (push+email+
// in-app), on top of the per-listing 6h dedupe: at most this many per rolling
// 24h however many listings/buyers are involved. Interest is still RECORDED
// (and the buyer still gets notified when the seller is ready) — only the
// seller-facing nag is capped.
const SELLER_NUDGE_CAP_PER_DAY = 3;
const HIDDEN_STATUS = "hidden";
const HIDDEN_REASON = "payouts_pending";
// r422 "list now, publish after payouts": a listing saved by a seller who
// isn't charges-enabled yet. Same status ("hidden") as the 7-day pause, so
// every client build already in the App Store keeps it out of browse,
// search, category and other people's storefronts; only the reason differs.
// 2026-11-30: no longer written by the server (listings go live before
// payouts), but older documents and older app builds still carry it.
const AWAITING_REASON = "awaiting_payouts";

// Lazy template loader — same tolerant pattern as securityEmailTriggers.
function loadTemplate(category, name) {
  try {
    return require(`../emails-build/${category}/${name}`);
  } catch (e1) {
    try {
      return require(`../emails/${category}/${name}`);
    } catch (e2) {
      logger.warn(`[listFirst] template ${category}/${name} not loaded`, e2.message);
      return null;
    }
  }
}

// Build the `email` block for notify() from a template + ctx, or null when
// the recipient has no email / the template is missing (push + in-app still
// go out).
function emailFor({templateName, to, uid, ctx}) {
  if (!to) return null;
  const Tpl = loadTemplate("transactional", templateName);
  if (!Tpl) return null;
  let react; let subject;
  try {
    react = Tpl(ctx);
    subject = typeof Tpl.subject === "function" ? Tpl.subject(ctx) : undefined;
  } catch (e) {
    logger.error(`[listFirst] template ${templateName} failed`, e.message);
    return null;
  }
  return {
    to, uid, react,
    subject: subject || "TeeBox",
    category: CATEGORIES.TRANSACTIONAL,
    template: templateName,
  };
}

async function lookupUser(uid) {
  const db = admin.firestore();
  const [authUser, snap] = await Promise.all([
    admin.auth().getUser(uid).catch(() => null),
    db.collection("users").doc(uid).get().catch(() => null),
  ]);
  const data = snap && snap.exists ? snap.data() : {};
  return {
    uid,
    email: (authUser && authUser.email) || data.email || null,
    displayName: (authUser && authUser.displayName) || data.displayName || null,
    stripeChargesEnabled: data.stripeChargesEnabled === true,
    ...data,
  };
}

// Relist hidden listings + notify waiting buyers. Idempotent: a second call
// finds nothing hidden and no un-notified interest. Never throws.
async function onSellerChargesReady(uid) {
  const out = {relisted: 0, expiredInstead: 0, buyersNotified: 0, published: 0};
  if (!uid) return out;
  const db = admin.firestore();
  // r422: the seller is charges-enabled, so no more payout-setup reminders.
  // Runs first and for every seller (test accounts too) so cancel-on-onboard
  // never depends on the relist below.
  try {
    await require("./payoutReminders").cancelReminders(uid, "charges-enabled");
  } catch (e) {
    logger.warn(`[listFirst] reminder cancel failed for ${uid}`, e && e.message);
  }
  // 2026-11-16: a TEST seller's listings never trigger buyer emails.
  {
    const tl = require("./testAccounts");
    if (await tl.isTestUid(uid, tl.adminCtx())) return {...out, skipped: "test-seller"};
  }
  const now = admin.firestore.Timestamp.now();

  // 1. Relist. Equality-only queries → no composite index needed.
  //    (a) the 7-day pause (payouts_pending) and (b) r422 listings saved
  //    before payouts (awaiting_payouts), which publish for the first time.
  const published = [];
  const vault = require("./listingVault");
  const mine = (c) => c.where("sellerId", "==", uid).where("status", "==", HIDDEN_STATUS)
      .where("hiddenReason", "in", [HIDDEN_REASON, AWAITING_REASON]).limit(400);
  try {
    await vault.withOpenWhere(db, mine, async () => {
      const [pausedSnap, awaitingSnap] = await Promise.all([HIDDEN_REASON, AWAITING_REASON].map((r) =>
        db.collection("listings")
            .where("sellerId", "==", uid)
            .where("status", "==", HIDDEN_STATUS)
            .where("hiddenReason", "==", r)
            .limit(200).get()));
      // Clubs and bags also need a ship-from address; those wait for it.
      const {hasShipFrom, needsShipFrom} = require("./buyable");
      const me = (await db.collection("users").doc(uid).get()).data() || null;
      const all = [...pausedSnap.docs, ...awaitingSnap.docs];
      const held = hasShipFrom(me) ? [] : all.filter((d) => needsShipFrom(d.data()));
      for (const d of held) {
        await d.ref.update({hiddenReason: require("./shipFromHold").REASON, updatedAt: admin.firestore.FieldValue.serverTimestamp()});
      }
      const docs = all.filter((d) => !held.includes(d));
      if (docs.length) {
        const batch = db.batch();
        docs.forEach((d) => {
          const l = d.data() || {};
          const expired = l.expiresAt && l.expiresAt.toMillis &&
            l.expiresAt.toMillis() < now.toMillis();
          const wasAwaiting = l.hiddenReason === AWAITING_REASON;
          batch.update(d.ref, {
            // Past its 60-day life while hidden → hand it to the normal
            // renew flow instead of resurrecting a stale listing.
            status: expired ? "expired" : "active",
            hiddenReason: admin.firestore.FieldValue.delete(),
            hiddenAt: admin.firestore.FieldValue.delete(),
            ...(wasAwaiting ? {publishedAt: admin.firestore.FieldValue.serverTimestamp(),
              listingLiveEmailedAt: admin.firestore.FieldValue.serverTimestamp()} :
              {relistedAt: admin.firestore.FieldValue.serverTimestamp()}),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          if (expired) out.expiredInstead++;
          else if (wasAwaiting) { out.published++; published.push({id: d.id, ...l}); } else out.relisted++;
        });
        await batch.commit();
      }
    });
  } catch (e) {
    logger.error(`[listFirst] relist failed for ${uid}`, e);
  }

  // 1b. r422: tell the seller their saved listing(s) are now live.
  //     dedupeKey keeps the webhook + status callable (which can both land
  //     within seconds) from double-sending.
  if (published.length) {
    try {
      const seller = await lookupUser(uid);
      const first = published[0];
      const t = String(first.title || "Your listing").slice(0, 50);
      const n = published.length;
      const title = n === 1 ? "Your listing is live" : `${n} listings are live`;
      const body = n === 1 ?
        `${t} is now on TeeBox and buyers can purchase it.` :
        `${t} and ${n - 1} more are now on TeeBox and buyers can purchase them.`;
      await notify({
        recipientUid: uid,
        dedupeKey: `published:${uid}:${published.map((p) => p.id).sort().join(",")}`.slice(0, 280),
        dedupeWindowMs: 24 * 60 * 60 * 1000,
        inApp: {type: "listing_published", title, body, listingId: first.id},
        push: {
          payload: {
            title, body,
            deepLink: `teebox://listing/${first.id}`,
            imageUrl: (first.photos && first.photos[0]) || "",
            kind: "listing-published",
            data: {listingId: first.id, kind: "listing-published"},
          },
          category: "orders",
          opts: {threadId: "payouts"},
        },
        email: emailFor({
          templateName: "ListingLive",
          to: seller.email, uid,
          ctx: {user: seller, listing: first, appUrl: APP_URL, payoutsReady: true,
            moreCount: n - 1},
        }),
      });
    } catch (e) {
      logger.warn(`[listFirst] published notify failed for ${uid}`, e && e.message);
    }
  }

  // 2. Tell waiting buyers.
  try {
    const pending = await db.collection("listingInterest")
        .where("sellerId", "==", uid)
        .where("notifiedAt", "==", null)
        .limit(500).get();
    if (pending.empty) return out;
    const byListing = new Map();
    pending.docs.forEach((d) => {
      const r = d.data() || {};
      if (!byListing.has(r.listingId)) byListing.set(r.listingId, []);
      byListing.get(r.listingId).push({ref: d.ref, ...r});
    });
    const listingRefs = [...byListing.keys()].map((id) => db.collection("listings").doc(id));
    const listingSnaps = listingRefs.length ? await db.getAll(...listingRefs) : [];
    const sellerName = (await lookupUser(uid)).displayName || "The seller";
    for (const ls of listingSnaps) {
      const rows = byListing.get(ls.id) || [];
      const listing = ls.exists ? {id: ls.id, ...ls.data()} : null;
      const buyable = !!listing && listing.status === "active";
      for (const row of rows) {
        const stamp = {notifiedAt: admin.firestore.FieldValue.serverTimestamp()};
        if (buyable) {
          try {
            const buyer = await lookupUser(row.buyerId);
            const title = String(listing.title || "The item you asked about").slice(0, 60);
            await notify({
              recipientUid: row.buyerId,
              dedupeKey: `available:${ls.id}:${row.buyerId}`,
              inApp: {
                type: "listing_available",
                title: `${title} is ready to buy`,
                body: `${sellerName} finished payout setup. Grab it before someone else does.`,
                listingId: ls.id,
              },
              push: {
                payload: {
                  title: `${title} is ready to buy`,
                  body: `${sellerName} finished setup — you asked us to let you know.`,
                  deepLink: `teebox://listing/${ls.id}`,
                  imageUrl: (listing.photos && listing.photos[0]) || "",
                  kind: "listing-available",
                  data: {listingId: ls.id, kind: "listing-available"},
                },
                category: "savedSearches",
                opts: {threadId: `listing-${ls.id}`},
              },
              email: emailFor({
                templateName: "BuyerListingAvailable",
                to: buyer.email, uid: row.buyerId,
                ctx: {user: buyer, listing, sellerName, appUrl: APP_URL},
              }),
            });
            out.buyersNotified++;
          } catch (e) {
            logger.warn(`[listFirst] buyer notify failed ${row.buyerId}`, e && e.message);
          }
        } else {
          stamp.skippedReason = listing ? `status:${listing.status}` : "listing-gone";
        }
        await row.ref.set(stamp, {merge: true}).catch(() => {});
      }
    }
  } catch (e) {
    logger.error(`[listFirst] buyer fan-out failed for ${uid}`, e);
  }
  logger.info(`[listFirst] onSellerChargesReady ${uid}`, out);
  return out;
}

/**
 * Keep the PUBLIC flag buyers read (profiles/{uid}.chargesReady) in step with
 * users/{uid}.stripeChargesEnabled. Called by every path that learns the
 * Stripe status (2026-11-30). Merge write; never throws, so it can't fail a
 * webhook or a callable.
 */
async function mirrorChargesReady(uid, ready, db) {
  if (!uid) return false;
  try {
    await (db || admin.firestore()).collection("profiles").doc(String(uid))
        .set({chargesReady: ready === true}, {merge: true});
    return true;
  } catch (e) {
    logger.warn(`profiles.chargesReady denorm failed for ${uid}`, e && e.message);
    return false;
  }
}

// Rolling-window counter shared by the nudge cap (same storage shape as
// index.js checkRateLimit: users/{uid}/rateLimits/{key}.hits[]). Fail-open.
async function rollingLimitAllowed(uid, key, max, windowMs) {
  const db = admin.firestore();
  const ref = db.collection("users").doc(uid).collection("rateLimits").doc(key);
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const now = Date.now();
      const recent = ((snap.exists && snap.data().hits) || [])
          .map(Number).filter((n) => Number.isFinite(n) && n > now - windowMs).slice(-max * 2);
      if (recent.length >= max) return false;
      recent.push(now);
      tx.set(ref, {hits: recent, updatedAt: admin.firestore.FieldValue.serverTimestamp()}, {merge: true});
      return true;
    });
  } catch (e) {
    logger.warn(`rollingLimitAllowed(${key}) failed open`, e && e.message);
    return true;
  }
}

// ── Time limit (2026-11-30) ─────────────────────────────────────────────
const tsMs = (v) => (v && typeof v.toMillis === "function" ? Number(v.toMillis()) || 0 : 0);
const validEpoch = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * THE clock for a listing waiting on payouts: max(createdAt, publishedAt,
 * clockEpochMs). The payout reminders and the hide pass both start from it.
 * Without a usable epoch it is max(createdAt, publishedAt) (the reminders
 * still run; the hide pass does not, see payoutClockStartMs). 0 = no dates. Pure.
 */
function clockStartMs(listing, clockEpochMs) {
  return Math.max(tsMs(listing && listing.createdAt), tsMs(listing && listing.publishedAt),
      validEpoch(clockEpochMs) ? clockEpochMs : 0);
}

/** Clock start for the payout time limit, or null without a clock epoch. Pure. */
function payoutClockStartMs(listing, clockEpochMs) {
  if (!validEpoch(clockEpochMs)) return null;
  return clockStartMs(listing, clockEpochMs);
}

/**
 * Does this listing put its seller in the payout reminders? Live, or still
 * saved hidden / awaiting_payouts, and not a test listing. Pure.
 */
function waitsOnPayouts(listing, listingId) {
  const l = listing || {};
  const status = String(l.status || "");
  if (status !== "active" && !(status === HIDDEN_STATUS && l.hiddenReason === AWAITING_REASON)) return false;
  return !require("./testAccounts").isTestListingDoc(l, listingId || l.id);
}

/**
 * A seller's reminder anchor: the EARLIEST clock start among their listings
 * that wait on payouts. 0 when none has a date. Pure.
 */
function sellerAnchorMs(listings, clockEpochMs) {
  let a = 0;
  for (const l of listings || []) {
    if (!waitsOnPayouts(l, l && l.id)) continue;
    const t = clockStartMs(l, clockEpochMs);
    if (t && (!a || t < a)) a = t;
  }
  return a;
}

/** When the listing is hidden if payouts still aren't set up, or null. Pure. */
function payoutHideAtMs(listing, clockEpochMs) {
  const start = payoutClockStartMs(listing, clockEpochMs);
  return start == null ? null : start + PAYOUT_HIDE_DAYS * 86400000;
}

/**
 * Should the sweep hide this listing now? Only a live listing of a real
 * seller who can't take payment, 8 full days after its clock start. Pure.
 * @param {object} listing
 * @param {{sellerReady:boolean, testSeller:boolean, clockEpochMs:*, nowMs:number}} o
 * @return {boolean}
 */
function shouldHideForPayouts(listing, {sellerReady, testSeller, clockEpochMs, nowMs}) {
  if (!listing || listing.status !== "active") return false;
  if (sellerReady !== false || testSeller !== false) return false;
  const at = payoutHideAtMs(listing, clockEpochMs);
  return at != null && Number(nowMs) >= at;
}

/** config/listFirst.clockEpochMs, or null when the doc or field is missing or bad. Never throws. */
async function readClockEpochMs(db) {
  try {
    const [c, id] = CLOCK_CONFIG_DOC.split("/");
    const snap = await (db || admin.firestore()).collection(c).doc(id).get();
    const v = snap.exists ? (snap.data() || {}).clockEpochMs : null;
    return validEpoch(v) ? v : null;
  } catch (e) {
    logger.warn("[listFirst] clock epoch read failed", e && e.message);
    return null;
  }
}

// ── Buyer waiting (2026-11-30) ──────────────────────────────────────────
const usd = (n) => `$${Number(n || 0).toLocaleString("en-US")}`;

/**
 * Record that this buyer is waiting on this listing (so onSellerChargesReady
 * tells them) and nudge the seller by in-app + push + email, all three at
 * once. One code path for the "notify me" tap (notifySellerInterest; the web
 * client also calls it when checkout answers seller_not_ready) and an offer
 * accepted before payouts. createPaymentIntent itself sends nothing. Caller
 * has checked the seller is not charges-enabled.
 *
 * Nudge caps (interest itself is always recorded):
 *   - the same buyer again: no nudge
 *   - per listing: notify() dedupeKey, 1 fan-out per 6h
 *   - per seller: SELLER_NUDGE_CAP_PER_DAY per rolling 24h across all listings
 * `acceptedOffer` ({id, amount}) is the seller's own action: one nudge per
 * offer, outside those caps. `buyerId` null (guest) records nothing.
 * @return {Promise<{created:boolean, duplicate:boolean, interestCount:number, sellerNudged:boolean}>}
 */
async function recordInterestAndNudge({listing, buyerId, seller, acceptedOffer}, deps = {}) {
  const db = deps.db || admin.firestore();
  const send = deps.notify || notify;
  const mail = deps.emailFor || emailFor;
  const listingId = listing.id;
  const listingRef = db.collection("listings").doc(listingId);
  let created = false;
  if (buyerId) {
    const ref = db.collection("listingInterest").doc(`${listingId}_${buyerId}`);
    created = await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (s.exists) return false;
      tx.set(ref, {
        listingId, sellerId: listing.sellerId, buyerId,
        listingTitle: String(listing.title || "").slice(0, 120),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        notifiedAt: null,
      });
      // A private listing's placeholder carries no counts (lib/listingVault).
      const vault = require("./listingVault");
      if (!vault.isPlaceholder(listing) && !vault.isPrivateStatus(listing)) {
        tx.set(listingRef, {interestCount: admin.firestore.FieldValue.increment(1)}, {merge: true});
      }
      return true;
    });
  }
  const interestCount = Number(listing.interestCount || 0) + (created ? 1 : 0);
  const out = {created, duplicate: !!buyerId && !created, interestCount, sellerNudged: false};
  if (!acceptedOffer) {
    if (out.duplicate) return out;
    if (!(await rollingLimitAllowed(listing.sellerId, "interestNudge",
        SELLER_NUDGE_CAP_PER_DAY, RATE_WINDOW_MS))) {
      logger.info(`[listFirst] seller nudge cap hit for ${listing.sellerId}; interest recorded only`);
      return out;
    }
  }
  const title = String(listing.title || "your item").slice(0, 60);
  const others = interestCount > 1 ? ` (${interestCount} buyers waiting)` : "";
  const head = acceptedOffer ? `You accepted ${usd(acceptedOffer.amount)} for your ${title}` : `Someone wants your ${title}`;
  const nudge = await send({
    recipientUid: listing.sellerId,
    // One seller nudge per listing per 6h, however many buyers tap.
    dedupeKey: acceptedOffer ? `offer-accepted-unready:${acceptedOffer.id}` : `interest:${listingId}`,
    inApp: {
      type: "buyer_interest",
      title: head,
      body: acceptedOffer ? "Set up payouts so the buyer can pay." :
        `Finish payout setup to sell it${others}. About 3 minutes.`,
      listingId,
    },
    push: {
      payload: {
        title: head,
        body: acceptedOffer ? "Set up payouts so the buyer can pay." :
          `Finish payout setup to sell it${others} — about 3 minutes.`,
        deepLink: "teebox://payouts",
        imageUrl: (listing.photos && listing.photos[0]) || "",
        kind: "buyer-interest",
        data: {listingId, kind: "buyer-interest"},
      },
      // Buyer-demand signal → same bucket as offers (default ON).
      category: "offers",
      opts: {threadId: `listing-${listingId}`},
    },
    // Always sent with the push, never as a fallback for it.
    email: mail({
      templateName: "SellerBuyerInterest",
      to: seller.email, uid: listing.sellerId,
      ctx: {user: seller, listing, interestCount, appUrl: APP_URL, setupUrl: PAYOUT_SETUP_URL,
        ...(acceptedOffer ? {acceptedAmount: Number(acceptedOffer.amount) || 0} : {})},
    }),
  });
  out.sellerNudged = !(nudge && nudge.skipped);
  return out;
}

// "Notify me" taps: 20/hour/buyer so one account can't
// ring every seller's phone.
const interestTapAllowed = (uid) => rollingLimitAllowed(uid, "interestTap", 20, 60 * 60 * 1000);

/**
 * A buyer is waiting on a listing whose seller can't take payment (an offer
 * accepted before payouts): record their interest and nudge the seller.
 * Re-reads the listing and the seller, and does nothing if the seller is
 * ready after all. NEVER throws.
 * @param {{listingId:string, buyerId:?string, acceptedOffer:?object}} a buyerId null = guest
 */
async function buyerWaiting({listingId, buyerId, acceptedOffer}, deps = {}) {
  try {
    const db = deps.db || admin.firestore();
    const snap = await require("./listingVault").get(db, String(listingId));
    if (!snap.exists) return {ok: false, reason: "listing-gone"};
    const listing = {id: snap.id, ...snap.data()};
    if (!listing.sellerId || listing.sellerId === buyerId) return {ok: false, reason: "own-listing"};
    if (listing.status !== "active") return {ok: false, reason: `status:${listing.status}`};
    const seller = await (deps.lookupUser || lookupUser)(listing.sellerId);
    if (seller.stripeChargesEnabled === true) return {ok: false, reason: "seller-ready"};
    if (!acceptedOffer && buyerId && !(await interestTapAllowed(buyerId))) return {ok: false, reason: "buyer-rate-limit"};
    const r = await recordInterestAndNudge({listing, buyerId: buyerId || null, seller, acceptedOffer}, deps);
    logger.info(`[listFirst] buyer waiting on ${listingId} (buyer ${buyerId || "guest"}, n=${r.interestCount}, nudged=${r.sellerNudged})`);
    return {ok: true, ...r};
  } catch (e) {
    try { logger.warn(`[listFirst] buyerWaiting failed for ${listingId}`, e && e.message); } catch (_e) { /* never throws */ }
    return {ok: false, reason: "error"};
  }
}

/** Does this new listing use up the Sell form's daily limit? Pure. */
function countsTowardFormLimit(l) {
  return !["csv", "api", "shopify"].includes(l && l.source);
}

module.exports = {
  countsTowardFormLimit,
  APP_URL, PAYOUT_SETUP_URL,
  LISTING_DAILY_CAP, RATE_WINDOW_MS, PAYOUT_HIDE_DAYS, CLOCK_CONFIG_DOC,
  SELLER_NUDGE_CAP_PER_DAY, rollingLimitAllowed,
  clockStartMs, waitsOnPayouts, sellerAnchorMs,
  payoutClockStartMs, payoutHideAtMs, shouldHideForPayouts, readClockEpochMs,
  recordInterestAndNudge, interestTapAllowed, buyerWaiting,
  mirrorChargesReady,
  HIDDEN_STATUS, HIDDEN_REASON, AWAITING_REASON,
  emailFor, lookupUser, onSellerChargesReady,
};

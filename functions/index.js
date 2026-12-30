const {onRequest, onCall, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {
  onDocumentCreated,
  onDocumentUpdated,
} = require("firebase-functions/v2/firestore");
const {defineSecret} = require("firebase-functions/params");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const HOLD_DOC = require("./lib/checkoutHoldDoc");
const VAULT = require("./lib/listingVault");
const stripe = require("stripe");
const disputeReversal = require("./lib/disputeReversal");
const accountLinking = require("./lib/accountLinking");
const exchangeFlow = require("./lib/exchangeFlow");
const watchLib = require("./lib/watch");
// Best-effort ops alerting for money-path failures (never throws). Functions
// that call opsAlert must include OPS_ALERT_WEBHOOK in their secrets array.
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");
// Single notification fan-out seam (in-app + push + email; honors prefs).
const {notify} = require("./lib/notify");

admin.initializeApp();

const stripeSecret = defineSecret("STRIPE_SECRET_KEY");
const webhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");
const geminiSecret = defineSecret("GEMINI_API_KEY");
// RESEND_KEY hoisted to top so stripeWebhook (line ~540) can declare it
// in its secrets[] array. Previously declared down at the legacy
// sendEmail wrapper — caused a TDZ when stripeWebhook tried to bind it.
const RESEND_KEY = defineSecret("RESEND_API_KEY");

// Admin checks: the admin:true custom claim, in lib/adminGate.js.
const {adminGate, isAdminAuth} = require("./lib/adminGate");

// ── Analytics helper (PostHog product analytics) ─────────────────────
// captureServerEvent fires snake_case product events from server-side
// flows (Stripe webhooks, refund callable, dispute webhook) per the
// taxonomy in events.md. The helper is no-throw — if the secret is
// unavailable in a given function context it logs once and silently
// drops events. ANY function calling captureServerEvent must include
// `posthogSecret` in its secrets list (see analytics.js header).
//
// LAZY-INIT NOTE (2026-05-19): the heavy SDK + helper bodies are loaded
// lazily via thin wrappers to keep the deploy-time discovery scan under
// the firebase CLI 10s budget. `posthogSecret` MUST stay eager because
// it is a `defineSecret` ParamResource — discovery scans the
// `secrets:[posthogSecret,...]` arrays on each function's option block
// to declare the binding. If the param were lazy, deploy would either
// fail or detach the secret. See the matching pattern in
// functions/moderation/contentFilter.js getFilter().
const {posthogSecret} = require("./lib/analytics");
function captureServerEvent(...args) {
  return require("./lib/analytics").captureServerEvent(...args);
}
function shutdownAnalytics(...args) {
  return require("./lib/analytics").shutdownAnalytics(...args);
}

// Ban-evasion signal capture + cross-reference helpers. See
// functions/banEvasion.js for the V1 design + limitations. The module
// is no-throw — every helper fails open so a Firestore hiccup never
// blocks a legitimate checkout. Defense-in-depth on top of the existing
// `users/{uid}.banned` check.
//
// Lazy-init via thin wrappers — see analytics block above for rationale.
function captureFraudSignal(...args) {
  return require("./banEvasion").captureFraudSignal(...args);
}
function checkFingerprintAgainstBanned(...args) {
  return require("./banEvasion").checkFingerprintAgainstBanned(...args);
}
function extractClientIp(...args) {
  return require("./banEvasion").extractClientIp(...args);
}
function flagUserBanned(...args) {
  return require("./banEvasion").flagUserBanned(...args);
}

// Sizing presets for the four common shapes — keep one source of truth
// so we can tune the whole platform at once. Values are picked to handle
// a 100x traffic spike (influencer post / viral share) without piling up
// cold-starts at the buyer/seller path.
//
//   • USER_CALLABLE — onCall shape used by signed-in users. 30s budget,
//     tight cold-start ceiling, room to scale to 100 instances.
//   • LIGHT_TRIGGER — Firestore trigger for tiny doc updates (counters,
//     fan-outs). Default memory + 60s is fine; concurrency boosted.
//   • EMAIL_TRIGGER — Firestore trigger that calls Resend / Stripe API.
//     Keep memory low but allow long timeout for retried HTTP.
//   • SCHEDULED_BATCH — onSchedule sweep that reads/writes hundreds of
//     docs. Needs more memory + a 5-min budget.
const USER_CALLABLE = {
  region: "us-central1",
  memory: "256MiB",
  timeoutSeconds: 30,
  concurrency: 80,
  maxInstances: 100,
};
const LIGHT_TRIGGER = {
  region: "us-central1",
  memory: "256MiB",
  timeoutSeconds: 60,
  concurrency: 80,
  maxInstances: 100,
};
const EMAIL_TRIGGER = {
  region: "us-central1",
  memory: "256MiB",
  timeoutSeconds: 60,
  concurrency: 40,
  maxInstances: 50,
};
const SCHEDULED_BATCH = {
  region: "us-central1",
  memory: "512MiB",
  timeoutSeconds: 300,
};
// Pro Seller price: found at checkout by lookup key teebox_pro_monthly_v1
// (lib/subscription.js), not a price-ID secret (2026-12-21).

// Tier-based platform fees. Free sellers pay 8.5%; Pro Seller subscribers
// ($14.99/mo) pay 3%. Break-even is ~$385/mo of GMV. Keep these in sync
// with the marketing copy in the Pro upgrade modal in index.html.
// Fee constants from lib/fees.js. computeFees() wiring is deferred to its own
// dedicated money-math deploy (see createPaymentIntent) — inline for now.
const {computeFees} = require("./lib/fees");
// Structure 2 (founder ruling 2026-09-04): buyer-paid shipping. Flat tiers
// live in shippoIntegration.js next to the live-rate quote engine so the
// checkout charge and getShippingQuote can never disagree on a price.
// r421 guest checkout: same secret name the shippo callables declare; a
// second defineSecret of one name is the documented way to share it.
const SHIPPO_KEY_FOR_GUEST = defineSecret("SHIPPO_API_KEY");
// 2026-12-09: Bay Golf eBay imports are re-checked on eBay at checkout (createPaymentIntent, fail open).
const EBAY_APP_ID = defineSecret("EBAY_APP_ID");
const EBAY_CERT_ID = defineSecret("EBAY_CERT_ID");

/**
 * r421 guest shipping price. Flat categories need no address. Live-rate
 * categories (clubs, bags) are quoted from the guest's complete address with
 * the same engine updateCheckoutShipping uses; without one → pending.
 * Errors from the quote engine (HttpsError) become HttpError for onRequest.
 * 2026-11-21: shippingCents includes shipping protection (items over the
 * config/shipping threshold); q carries the carrier/protection split.
 * @return {Promise<{shippingCents:number, method:string, pending:boolean, carrier?:string, q?:Object}>}
 */
async function guestShippingQuote(db, listing, shipTo, itemCents) {
  const SI = require("./shippoIntegration")._internal;
  const flatQ = await SI.flatQuoteForListing(db, listing, itemCents);
  if (flatQ) return {shippingCents: flatQ.shippingCents, method: "flat", pending: false, q: flatQ};
  const toAddr = SI.normalizeAddress(shipTo);
  if (!toAddr || !SI.addressIsComplete(toAddr)) return {shippingCents: 0, method: "live", pending: true};
  try {
    const q = await SI.quoteForListing(db, listing, toAddr, itemCents);
    return {shippingCents: q.shippingCents, method: q.method, pending: false, carrier: q.carrier || "", q};
  } catch (e) {
    const code = e && e.code;
    const status = code === "unavailable" ? 503 : 412;
    throw new HttpError(status, (e && e.message) || "Couldn't get a shipping rate right now.");
  }
}
const PENDING_WINDOW_MS = 15 * 60 * 1000;
const ALLOWED_ORIGINS = [
  "https://teeboxmarket.com",
  "https://www.teeboxmarket.com",
  "https://teebox-market.web.app",
  "https://teebox-market.firebaseapp.com",
  "capacitor://localhost",
  "http://localhost",
];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Step-up reauth gate for DESTRUCTIVE admin actions (banUser,
// suspendUser, takeDownListing, refundOrder admin path). The Firebase
// ID token includes `auth_time` (UNIX seconds) of the last
// reauthentication. We require the caller to have reauthenticated
// within the last 5 minutes; otherwise we throw failed-precondition
// with {reauthRequired: true} so the client UI can intercept and
// force a re-login. Read-only admin endpoints (moderation queue
// reads, user lookup, etc.) are intentionally NOT gated by this —
// those are fine with session-level auth.
const ADMIN_REAUTH_WINDOW_SECS = 300;
function requireFreshAdminAuth(req) {
  const authTime = req && req.auth && req.auth.token &&
    req.auth.token.auth_time;
  const nowSecs = Math.floor(Date.now() / 1000);
  if (typeof authTime !== "number" ||
      nowSecs - authTime > ADMIN_REAUTH_WINDOW_SECS) {
    throw new HttpsError(
        "failed-precondition",
        "Admin re-auth required",
        {reauthRequired: true, lastAuthAt: authTime || null});
  }
}

async function getAuthedUser(req) {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  const idToken = authHeader.substring(7);
  try {
    // Pass checkRevoked=true so server-side revocations (logout-everywhere,
    // password reset, tier change, seller-verification) take effect on the
    // very next API call rather than waiting for the 1h ID-token TTL.
    return await admin.auth().verifyIdToken(idToken, true);
  } catch (err) {
    logger.warn("Invalid ID token:", err.message);
    return null;
  }
}

// SHA-256 prefix of an email, used in error logs to avoid leaking PII while
// still letting us trace a recurring failure to a specific account.
const emailHash = (e) => e ? require("crypto").createHash("sha256")
    .update(String(e)).digest("hex").slice(0, 12) : null;

// ─────────────────────────────────────────────────────────────
// checkRateLimit — generic per-UID rolling-window throttle.
//   Stored at users/{uid}/rateLimits/{key}. Server-only (Admin
//   SDK bypasses rules) so no Firestore rule is required.
//
//   Maintains an array of recent request timestamps within the
//   last 60s. Drops anything older, then admits or rejects based
//   on `maxPerMinute`. A Firestore transaction guards against
//   races between concurrent requests from the same UID.
//
//   Fail-open by design: if Firestore is unavailable, we log and
//   admit the request rather than break the user-facing flow
//   (e.g. checkout). Stripe idempotency + per-listing reservation
//   remain the hard correctness guarantees; this is just throttle.
//
//   Returns { ok: true } or { ok: false, retryAfterSec }.
// ─────────────────────────────────────────────────────────────
async function checkRateLimit(uid, key, maxPerMinute) {
  if (!uid || !key) return {ok: true};
  const WINDOW_MS = 60 * 1000;
  const db = admin.firestore();
  const ref = db
      .collection("users").doc(uid)
      .collection("rateLimits").doc(key);
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const now = Date.now();
      const cutoff = now - WINDOW_MS;
      const prev = snap.exists ? (snap.data().hits || []) : [];
      // Trim and cap defensively so a buggy client can't grow the
      // array unboundedly across windows.
      const recent = prev
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n) && n > cutoff)
          .slice(-maxPerMinute * 2);
      if (recent.length >= maxPerMinute) {
        const oldest = recent[0];
        const retryAfterSec = Math.max(
            1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
        return {ok: false, retryAfterSec};
      }
      recent.push(now);
      tx.set(ref, {
        hits: recent,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
      return {ok: true};
    });
  } catch (err) {
    logger.error(`checkRateLimit(${key}) failed; failing open`, err);
    return {ok: true};
  }
}

// ─────────────────────────────────────────────────────────────
// createPaymentIntent
//   - Buyer must be authenticated (Firebase ID token)
//   - Price is pulled from Firestore, never trusted from client
//   - Listing is atomically reserved before the PI is created
// ─────────────────────────────────────────────────────────────
const BUY = require("./lib/buyable");
const NO_SHIP_FROM_MSG = "This seller hasn't added a ship-from address yet, so shipping can't be priced. " +
  "Message them from the listing, or check back soon.";
exports.createPaymentIntent = onRequest(
  {
    // META_CAPI_TOKEN (2026-11-14): server-side InitiateCheckout for web AND
    // the iOS app — see sendServerInitiateCheckout in metaCapi.js.
    secrets: [stripeSecret, OPS_ALERT_WEBHOOK,
      require("./metaCapi")._internal.META_CAPI_TOKEN,
      // r421 guest checkout: live-rate (clubs/bags) guests are quoted from
      // the address at create time, so this function needs the Shippo key.
      SHIPPO_KEY_FOR_GUEST,
      // 2026-12-09: eBay re-check for Bay Golf imports (only listings with an eBay source item number).
      EBAY_APP_ID, EBAY_CERT_ID],
    cors: ALLOWED_ORIGINS,
    // Sizing — this is the critical hot path for revenue. Keep one warm
    // instance to eliminate cold-start checkout drop-off at peak.
    region: "us-central1",
    memory: "512MiB",
    timeoutSeconds: 30,
    concurrency: 80,
    minInstances: 1,
    maxInstances: 50,
  },
  async (req, res) => {
    if (req.method !== "POST") {
      return res.status(405).json({error: "Method not allowed"});
    }

    const authUser = await getAuthedUser(req);
    // 2026-11-23: every refusal says why, so a lost checkout is never a guess.
    require("./lib/checkoutRefusal").logRefusals(req, res, {
      uid: authUser ? authUser.uid : null, logger});
    // ── r421 guest checkout (web only) ──
    // No ID token + body.guest === true → a guest buyer identified only by
    // the email they typed. Every listing/seller money gate below still runs.
    // A request WITH a valid token is always the signed-in path (unchanged).
    const guestBody = req.body || {};
    const isGuest = !authUser && guestBody.guest === true;
    if (!authUser && !isGuest) {
      return res.status(401).json({error: "Not authenticated"});
    }
    const G = require("./lib/guestCheckout");
    let guestEmail = null;
    if (isGuest) {
      guestEmail = G.normalizeEmail(guestBody.email);
      // A price-only quote (sheet open, before the email is typed) needs no
      // email; a real checkout always does.
      if (!guestEmail && guestBody.quoteOnly !== true) {
        return res.status(400).json({error: "Enter a valid email address."});
      }
    }
    // ── Ban-evasion: layer 1 (direct ban check) ──
    // Account bans don't apply to guests (no account); the IP layer below
    // and the post-charge card-fingerprint check still do.
    if (!isGuest) {
    // Bare-minimum block: deny a checkout from a user the admin queue
    // has banned (users/{uid}.banned == true). Failing open on a
    // Firestore hiccup here would let a banned user back in, but the
    // tradeoff is acceptable: an outage that prevents the read is rare
    // enough that we'd rather not break legitimate checkout.
    try {
      const banSnap = await admin.firestore()
          .doc(`users/${authUser.uid}`).get();
      if (banSnap.exists && banSnap.data() && banSnap.data().banned === true) {
        return res.status(403).json({error: "Account suspended"});
      }
    } catch (banReadErr) {
      // Fail CLOSED: if we cannot verify ban status we refuse the checkout
      // rather than risk letting a banned buyer through on a Firestore hiccup.
      // Retryable (503) — a legitimate buyer just tries again; a banned buyer
      // never slips past on a transient read failure.
      logger.error(
          "createPaymentIntent: ban-status read failed — failing closed",
          banReadErr);
      // Observability: a fail-closed here BLOCKS a (possibly legitimate) buyer.
      // If these spike, the ban-status read path is broken, not just a blip.
      await opsAlert("warn",
          "createPaymentIntent: ban-status read failed (checkout blocked, failing closed)",
          {uid: authUser.uid,
            error: String((banReadErr && banReadErr.message) || banReadErr)});
      return res.status(503).json(
          {error: "Couldn't verify your account right now. Please try again."});
    }
    } // end signed-in ban check

    // ── Ban-evasion: layer 2 (IP cross-reference, pre-charge) ──
    // Capture the caller's IP and ask banEvasion.js whether any prior
    // signal with the same IP belongs to a banned user. If so, ban the
    // new account immediately and reject. Card-fingerprint matching
    // happens post-charge in handlePaymentSucceeded (we don't have the
    // fingerprint until Stripe charges the card). All best-effort:
    // banEvasion fails open on any internal error.
    const callerIp = extractClientIp(req);
    if (callerIp) {
      const ipCheck = await checkFingerprintAgainstBanned({ip: callerIp});
      if (ipCheck.banned && isGuest) {
        logger.warn("createPaymentIntent: IP-match ban — guest checkout refused", {matchedUid: ipCheck.matchedUid});
        return res.status(403).json({error: "Account not eligible for purchases"});
      }
      if (ipCheck.banned) {
        logger.warn(
            "createPaymentIntent: IP-match ban — " +
            `new uid ${authUser.uid} shares ip ${callerIp} with banned ` +
            `uid ${ipCheck.matchedUid}`,
        );
        await flagUserBanned({
          uid: authUser.uid,
          reason: "ip-match-ban-evasion",
          matchedUid: ipCheck.matchedUid,
          matchedField: ipCheck.matchedField,
        });
        return res.status(403).json({
          error: "Account not eligible for purchases",
        });
      }
    }
    // 2026-11-23 (founder): an unverified email no longer stops a purchase.
    // The order confirmation carries the confirm-your-email link instead.
    const buyerId = isGuest ? (guestEmail ? G.guestBuyerId(guestEmail) : "guest_quote") : authUser.uid;
    // Meta/TikTok server events: guests get NO email (founder ruling) — the
    // synthetic id only. Signed-in buyers are unchanged.
    const capiUser = isGuest ? {uid: buyerId} : authUser;
    const quoteOnly = isGuest && guestBody.quoteOnly === true;
    const heldPaymentId = isGuest && typeof guestBody.heldPaymentId === "string" &&
      /^pi_[A-Za-z0-9_]{6,80}$/.test(guestBody.heldPaymentId) ? guestBody.heldPaymentId : null;

    // `shippingAware: true` marks a Structure-2 client that renders the
    // shipping line in its order summary. Absent (stale/legacy client) the
    // charge stays item-only — charging more than the buyer's UI shows is
    // never acceptable — and we alert for visibility on the stale tail.
    const {listingId, quantity, shippingAware, offerId} = req.body || {};
    // r294 — Meta Conversions API match keys. _fbp/_fbc are cookies Meta's
    // own pixel set in the buyer's browser, forwarded by the client. They
    // are NOT user fields, so they sit inside the r278 PII ruling. Stored on
    // the PaymentIntent so the webhook can put them on the order, where the
    // CAPI trigger reads them. Length-capped: metadata values max 500 chars
    // and these are attacker-influencable strings.
    // Meta CAPI carry-along (match keys + opt-out) — metadata only, see lib/capiCarry.js.
    const capi = require("./lib/capiCarry").capiFromRequest(req.body, req.headers);
    if (!listingId || typeof listingId !== "string" || listingId.length > 128) {
      return res.status(400).json({error: "Missing or invalid listingId"});
    }
    let qty = parseInt(quantity, 10);
    if (!Number.isFinite(qty) || qty < 1) qty = 1;
    if (qty > 99) qty = 99;

    const db = admin.firestore();

    // ── 18+ to buy (founder ruling 2026-11-03) ──
    // Asked once per account: the buyer ticks "I'm 18 or older" in the
    // checkout sheet and the client resends with age18:true, which we record.
    // Clients from r396 on send ageGate:1. A request WITHOUT it is a shipped
    // iOS build that has no checkbox; while BUYER_AGE_LEGACY_ALLOW is true those
    // pass (logged) so iOS checkout keeps working until the next app build.
    // ageGate:2 (r437) shows payment first with the box right above the Pay
    // button, and records the tick (confirmBuyerAge18) before paying.
    if (isGuest && !quoteOnly && guestBody.age18 !== true) {
      return res.status(412).json({error: "age-required"});
    }
    // 2026-12-28 checkout audit (P1/P2): prefill returning signed-in buyer's
    // saved US shipping address from the users/{uid} doc we already read here.
    let savedShipping = null;
    let buyerUserRef = null;
    let buyerUserData = null;
    if (!isGuest) try {
      const ageRef = db.doc(`users/${buyerId}`);
      buyerUserRef = ageRef;
      const ageSnap = await ageRef.get();
      buyerUserData = ageSnap.exists ? ageSnap.data() : {};
      if (ageSnap.exists) {
        const sf = ageSnap.data().shippingFrom || null;
        const a = sf && sf.address && typeof sf.address === "object" ? sf.address : sf;
        const t = (v) => String(v == null ? "" : v).trim();
        const line1 = a ? t(a.line1 || a.street1) : "";
        const city = a ? t(a.city) : "";
        const state = a ? t(a.state).toUpperCase() : "";
        const zip = a ? t(a.postal_code || a.zip) : "";
        if (line1 && city && /^[A-Z]{2}$/.test(state) && /^\d{5}(-\d{4})?$/.test(zip)) {
          savedShipping = {
            name: t((sf && sf.name) || ageSnap.data().displayName || ""),
            address: {
              line1,
              ...(t(a.line2 || a.street2) ? {line2: t(a.line2 || a.street2)} : {}),
              city,
              state,
              postal_code: zip,
              country: "US",
            },
          };
        }
      }
      if (!(ageSnap.exists && ageSnap.data().buyerAge18At)) {
        const body = req.body || {};
        if (body.age18 === true) {
          await ageRef.set({
            buyerAge18At: admin.firestore.FieldValue.serverTimestamp(),
          }, {merge: true});
        } else if (body.ageGate === 2) {
          // asked on this screen; recorded before payment
        } else if (body.ageGate || !BUYER_AGE_LEGACY_ALLOW) {
          return res.status(412).json({error: "age-required"});
        } else {
          logger.info("createPaymentIntent: legacy client without age gate", {buyerId});
        }
      }
    } catch (ageErr) {
      logger.error("createPaymentIntent: age check failed — failing closed", ageErr);
      return res.status(503).json(
          {error: "Couldn't verify your account right now. Please try again."});
    }

    const listingRef = db.collection("listings").doc(listingId);

    // ── Offer-priced checkout (accept-and-pay) ──
    // When the buyer is paying an offer the seller agreed to, the price
    // comes from the frozen offer doc, NOT listing.ask. PAYMENT IS THE
    // ACCEPTANCE — no buyer-side status write is needed (or allowed by
    // rules); the server is the sole price authority:
    //   status 'accepted'  → buyer pays offer.amount (seller took the offer)
    //   status 'countered' → buyer pays offer.counterAmount (accepts counter)
    // Any other state (pending/declined/expired) is not payable. The offer
    // doc is immutable once it leaves 'pending' (rules only permit updates
    // while pending), so amount/counterAmount can't shift under us — a
    // pre-transaction read is safe. Offers are always single-unit.
    let offerPriceCents = null;
    let validatedOfferId = null;
    if (isGuest && offerId != null) {
      return res.status(400).json({error: "Sign in to pay an accepted offer."});
    }
    if (offerId != null) {
      if (typeof offerId !== "string" || offerId.length > 128) {
        return res.status(400).json({error: "Invalid offerId"});
      }
      const offerSnap = await db.collection("offers").doc(offerId).get();
      if (!offerSnap.exists) {
        return res.status(404).json({error: "Offer not found"});
      }
      const offer = offerSnap.data() || {};
      if (offer.buyerId !== buyerId) {
        return res.status(403).json({error: "This offer isn't yours"});
      }
      if (offer.listingId !== listingId) {
        return res.status(400).json(
            {error: "Offer doesn't match this listing"});
      }
      if (offer.fulfilledOrderId) {
        return res.status(409).json(
            {error: "This offer was already used for a purchase."});
      }
      let agreedDollars = null;
      if (offer.status === "accepted") {
        agreedDollars = Number(offer.amount);
      } else if (offer.status === "countered") {
        agreedDollars = Number(offer.counterAmount);
      } else {
        return res.status(409).json(
            {error: "This offer isn't ready for checkout yet."});
      }
      if (!Number.isFinite(agreedDollars) || agreedDollars <= 0) {
        return res.status(400).json({error: "Offer has an invalid amount"});
      }
      offerPriceCents = Math.round(agreedDollars * 100);
      validatedOfferId = offerId;
      qty = 1; // Offers are always single-unit.
    }

    try {
      // Per-UID rate limit: 60 req / rolling 60s. Stripe idempotency
      // and the per-listing reservation already prevent double-charges,
      // but without this a buyer could hammer createPaymentIntent across
      // many listingIds (scraping pricing, locking inventory in pending,
      // burning Stripe API quota). Fail-open inside checkRateLimit so a
      // Firestore blip doesn't break checkout.
      // ── r421 guest gates: rate limits, self-purchase, quote-only ──
      if (isGuest) {
        const FV = admin.firestore.FieldValue;
        const ipKey = "ip:" + (callerIp || "unknown");
        const checks = quoteOnly ?
          [[ipKey + ":quote", G.GUEST_LIMITS.ipQuote10m]] :
          [[ipKey + ":create10m", G.GUEST_LIMITS.ipCreate10m],
            [ipKey + ":createDay", G.GUEST_LIMITS.ipCreateDay],
            ["email:" + guestEmail + ":createHour", G.GUEST_LIMITS.emailCreateHour]];
        for (const [k, rule] of checks) {
          const r = await G.guestRateLimit(db, FV, k, rule);
          if (!r.ok) {
            if (r.retryAfterSec) res.set("Retry-After", String(r.retryAfterSec));
            logger.warn("createPaymentIntent: guest rate limit", {rule: k.replace(/^(ip|email):[^:]+/, "$1:*")});
            return res.status(429).json({error: "Too many checkout attempts. Please wait a few minutes and try again."});
          }
        }
        const lPre = await listingRef.get();
        if (!lPre.exists) return res.status(404).json({error: "Listing not found"});
        const lp = lPre.data() || {};
        // Self-purchase: the seller's own sign-in email (any +tag / Gmail dot
        // variant) can't buy their own listing as a guest.
        let sellerEmail = null;
        try {
          sellerEmail = lp.sellerId ? (await admin.auth().getUser(lp.sellerId)).email : null;
        } catch (_e) {
          sellerEmail = null;
        }
        if (guestEmail && sellerEmail && G.sameIdentity(sellerEmail, guestEmail)) {
          return res.status(400).json({error: "You cannot buy your own listing"});
        }
        if (quoteOnly) {
          // Price check for the guest sheet. No hold, no PaymentIntent.
          // Same availability + seller money gate as a real checkout.
          const st = lp.status || "active";
          const pu = lp.pendingUntil && lp.pendingUntil.toMillis ? lp.pendingUntil.toMillis() : 0;
          // A guest who tapped Pay and came back: the hold is theirs, proved by
          // the payment id only their browser has (2026-12-15).
          const qHolds = HOLD_DOC.read(await HOLD_DOC.ref(db, listingId).get(), lp);
          const qMine = HOLD_DOC.ownerOf(qHolds, heldPaymentId);
          const avail = HOLD_DOC.plan({listing: lp, holds: qHolds, buyerId: qMine || "", qty, nowMs: Date.now()}).free;
          if (!(st === "active" || (st === "pending" && (pu < Date.now() || qMine)))) {
            return res.status(409).json({error: `Listing is not available (status: ${st})`});
          }
          if (qty > avail) {
            return res.status(409).json({error: `Only ${Math.max(0, avail)} available right now — please try a smaller quantity.`});
          }
          const sSnap = await db.collection("users").doc(String(lp.sellerId || "_")).get();
          const sd = sSnap.exists ? sSnap.data() : {};
          if (!sd.stripeAccountId || !sd.stripeChargesEnabled) {
            return res.status(409).json({error: "This seller is finishing payout setup, so this can't be bought yet.", code: "seller_not_ready"});
          }
          if (BUY.needsShipFrom(lp) && !BUY.hasShipFrom(sd)) {
            return res.status(409).json({error: NO_SHIP_FROM_MSG, code: "no_ship_from"});
          }
          const itemCentsQ = Math.round(Number(lp.ask) * 100) * qty;
          if (!Number.isFinite(itemCentsQ) || itemCentsQ <= 0) return res.status(500).json({error: "Listing has invalid price"});
          // 2026-12-19 wallet sheet: price the destination the sheet gives us
          // (city/state/ZIP, no street) and save it; Pay charges that quote.
          if (guestBody.walletQuote === true) {
            const WQ = require("./lib/walletQuote");
            const SIw = require("./shippoIntegration")._internal;
            const flatW = await SIw.flatQuoteForListing(db, lp, itemCentsQ);
            let wq = null;
            if (!flatW) {
              const dest = WQ.destination(guestBody.shipTo);
              if (!dest) return res.status(400).json({error: "We ship to US addresses with a 5-digit ZIP."});
              try {
                wq = await WQ.quote(db, {listingId, itemCents: itemCentsQ, dest, nowMs: Date.now(),
                  price: (addr) => SIw.quoteForListing(db, lp, addr, itemCentsQ)});
              } catch (e) {
                return res.status(e && e.code === "unavailable" ? 503 : 412).json({error: (e && e.message) || "Couldn't get a shipping rate right now."});
              }
            }
            const wqQ = flatW || wq.q;
            return res.json({quoteOnly: true, walletQuoteId: wq ? wq.id : null, itemCents: itemCentsQ,
              shippingCents: wqQ.shippingCents, carrierCents: wqQ.carrierCents, protectionCents: wqQ.protectionCents,
              shippingPending: false, shippingMethod: wqQ.method, amountCents: itemCentsQ + wqQ.shippingCents});
          }
          const ship = await guestShippingQuote(db, lp, guestBody.shipTo, itemCentsQ);
          return res.json({quoteOnly: true, itemCents: itemCentsQ, shippingCents: ship.shippingCents,
            carrierCents: ship.q ? ship.q.carrierCents : 0, protectionCents: ship.q ? ship.q.protectionCents : 0,
            shippingPending: ship.pending, shippingMethod: ship.method,
            // 2026-12-29 checkout audit (P0): omit onBehalfOf/on_behalf_of on
            // US-to-US destination charges so platform-configured BNPL (Affirm,
            // Klarna, Afterpay) and PayPal work for every seller without
            // requiring per-seller BNPL Connect capabilities.
            amountCents: itemCentsQ + (ship.pending ? 0 : ship.shippingCents)});
        }
      }

      const rl = isGuest ? {ok: true} : await checkRateLimit(buyerId, "createPaymentIntent", 60);
      if (!rl.ok) {
        if (rl.retryAfterSec) {
          res.set("Retry-After", String(rl.retryAfterSec));
        }
        return res.status(429).json({
          error: "Too many checkout attempts. " +
            "Please wait a moment and try again.",
        });
      }

      const stripeClient = stripe(stripeSecret.value());
      // This buyer reopened checkout: cancel the payment they left open before
      // making a new one (lib/checkoutHoldDoc). Their units stay theirs.
      if (heldPaymentId) { // same guest, corrected email
        await HOLD_DOC.adopt({db, FV: admin.firestore.FieldValue, listingRef, listingId, buyerId, paymentIntentId: heldPaymentId});
      }
      const retired = await HOLD_DOC.retireOldPayment({db, FV: admin.firestore.FieldValue, stripe: stripeClient,
        listingRef, listingId, buyerId, log: logger});
      if (retired === "in_progress") {
        return res.status(409).json({error: "Your payment for this item is already going through. Check your orders in a minute.",
          code: "payment_in_progress"});
      }
      if (retired === "retry") {
        return res.status(503).json({error: "Couldn't reopen checkout just now. Please try again."});
      }

      const reservation = await db.runTransaction(async (tx) => {
        const snap = await tx.get(listingRef);
        if (!snap.exists) {
          throw new HttpError(404, "Listing not found");
        }
        const listing = snap.data();
        // Who is holding it is private (2026-12-15): lib/checkoutHoldDoc.
        const holds = HOLD_DOC.read(await tx.get(HOLD_DOC.ref(db, listingId)), listing);

        if (listing.sellerId === buyerId) {
          throw new HttpError(400, "You cannot buy your own listing");
        }

        const now = Date.now();
        const pendingUntilMs = listing.pendingUntil?.toMillis?.() ?? 0;
        const effectiveStatus = listing.status || "active";
        const isActive = effectiveStatus === "active";
        const isExpiredPending =
          effectiveStatus === "pending" && pendingUntilMs < now;
        const isSameBuyerRetry =
          effectiveStatus === "pending" && !!holds[buyerId];

        if (!isActive && !isExpiredPending && !isSameBuyerRetry) {
          throw new HttpError(
            409,
            `Listing is not available (status: ${effectiveStatus})`
          );
        }

        // Multi-quantity stock check. quantity / quantitySold default to 1/0
        // for legacy single-unit listings. quantityReserved tracks units
        // currently held in PI-pending state across concurrent buyers so a
        // race can't oversell — e.g. two buyers reserving the last unit
        // simultaneously. Lazy-reset: if the listing's pendingUntil window
        // has already elapsed we treat current reserved as 0 so the next
        // buyer can take over rather than wait for a sweeper.
        // The buyer's own open hold is put back first (2026-12-15): counting it
        // as someone else's refused them their own item ("Only 0 available").
        const totalQty = Math.max(1, Number(listing.quantity || 1));
        const plan = HOLD_DOC.plan({listing, holds, buyerId, qty, nowMs: now});
        if (!plan.ok) {
          throw new HttpError(
            409,
            `Only ${plan.free} available right now — please try a smaller quantity.`
          );
        }
        // Another tab finished opening checkout since the cancel above.
        if (plan.mine && plan.mine.paymentIntentId && plan.mine.replacing !== plan.mine.paymentIntentId) {
          throw new HttpError(409, "Checkout is already opening. Please try again.");
        }

        // Offer-priced checkout overrides the sticker with the frozen,
        // server-validated offer amount; otherwise use the listing ask.
        // Both flow through the same fee + shipping math below.
        const unitPriceCents = offerPriceCents != null
          ? offerPriceCents
          : Math.round(Number(listing.ask) * 100);
        if (!Number.isFinite(unitPriceCents) || unitPriceCents <= 0) {
          throw new HttpError(500, "Listing has invalid price");
        }
        const priceCents = unitPriceCents * qty;

        // For multi-stock listings, only flip to "pending" when the LAST
        // unit is being reserved. Otherwise keep status active so other
        // buyers can keep purchasing remaining units in parallel.
        const isLastUnit = plan.lastUnit;
        const newReserved = plan.others + qty;
        // A repeat of the same request while the first is still opening keeps
        // its nonce, so Stripe answers both with the same payment.
        const nonce = plan.mine && plan.mine.nonce && !plan.mine.paymentIntentId && plan.mine.qty === qty ?
          plan.mine.nonce : HOLD_DOC.newNonce();
        HOLD_DOC.write(tx, HOLD_DOC.ref(db, listingId), {...plan.holds, [buyerId]: {qty, nonce, paymentIntentId: null,
          replacing: (plan.mine && plan.mine.paymentIntentId) || null}}, admin.firestore.FieldValue);
        tx.update(listingRef, isLastUnit ? {
          status: "pending",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          ...HOLD_DOC.clearLegacy(admin.firestore.FieldValue),
          pendingUntil: admin.firestore.Timestamp.fromMillis(
            now + PENDING_WINDOW_MS
          ),
          quantityReserved: newReserved,
        } : {
          // Fewer units than this buyer held before: the rest go back on sale.
          ...(effectiveStatus === "pending" ? {status: "active"} : {}),
          // Reserve units atomically without locking the whole listing.
          // The Stripe webhook commits the increment to quantitySold and
          // decrements quantityReserved in the same tx; here we just keep
          // the listing active.
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          ...HOLD_DOC.clearLegacy(admin.firestore.FieldValue),
          pendingUntil: admin.firestore.Timestamp.fromMillis(
            now + PENDING_WINDOW_MS
          ),
          quantityReserved: newReserved,
        });

        return {
          priceCents,
          unitPriceCents,
          qty,
          totalQty,
          isLastUnit,
          nonce,
          sellerId: listing.sellerId,
          title: listing.title || "Listing",
          cat: listing.cat || "",
          // 2026-12-09: {itemId, url} for eBay imports (shops in lib/ebaySource), null for every other listing.
          ebay: require("./lib/ebaySource").ebaySource(listing),
          storeSynced: listing.source === "shopify", // 2026-12-11: stock lives in the seller's own store
          // 2026-11-21: what the box classifier reads (clubs ship in one of
          // three boxes; see lib/shippingParcels.js).
          shipListing: {id: listingId, cat: listing.cat || "", specs: listing.specs || {},
            specCategory: listing.specCategory || "", title: listing.title || "",
            desc: listing.desc || "", sellerId: listing.sellerId},
        };
      });

      // Look up the seller's Stripe Connect account. Without an active
      // Connect account + chargesEnabled, we can't route funds to them —
      // refuse to charge so the buyer doesn't pay for an item the seller
      // can never get paid for.
      const sellerSnap = await db.collection("users")
        .doc(reservation.sellerId)
        .get();
      const sellerData = sellerSnap.exists ? sellerSnap.data() : {};
      const stripeAccountId = sellerData.stripeAccountId || null;
      const stripeChargesEnabled = !!sellerData.stripeChargesEnabled;

      // Tier-aware platform fee. Pro Seller subscribers ($14.99/mo,
      // tier === 'pro') pay the same 8.5% as everyone else (fee flattened 2026-08-27). The tier value
      // is server-written by stripeWebhook on customer.subscription.*
      // events, so a malicious client can't fabricate it (the firestore
      // rules whitelist also blocks client writes to `tier`).
      // NOTE: computeFees(lib/fees.js) wiring is intentionally DEFERRED to its
      // own dedicated money-math deploy (keeps this list-first deploy
      // logging-only so the money-gate result is unambiguous). Behavior here is
      // identical to lib/fees.js (which is unit-tested) — inline for now.
      // 2026-12-21: Pro = 6%, $1.70 minimum, never above Standard (lib/fees.js).
      const sellerTier = sellerData.tier === "pro" ? "pro" : "free";
      const {platformFeeCents, sellerPayoutCents} =
          computeFees(reservation.priceCents, sellerTier);

      // Roll back the reservation: revert status if we flipped it, clear
      // pending pointers, and decrement quantityReserved by exactly the
      // qty this request added. Shared between the seller-not-onboarded
      // branch and the Stripe-API-throw catch below.
      const rollbackReservation = async () => {
        try {
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(listingRef);
            if (!snap.exists) return;
            const cur = snap.data();
            const holdRef = HOLD_DOC.ref(db, listingId);
            const holds = HOLD_DOC.read(await tx.get(holdRef), cur);
            // Only this request's own hold: not one a newer tab has taken over.
            if (!holds[buyerId] || holds[buyerId].nonce !== reservation.nonce || holds[buyerId].paymentIntentId) return;
            delete holds[buyerId];
            const curReserved = Math.max(
              0, Number(cur.quantityReserved || 0));
            const nextReserved = Math.max(0, curReserved - reservation.qty);
            const update = {
              pendingBuyer: admin.firestore.FieldValue.delete(),
              ...(Object.keys(holds).length ? {} : {pendingUntil: admin.firestore.FieldValue.delete()}),
              pendingPaymentIntentId: admin.firestore.FieldValue.delete(),
              quantityReserved: nextReserved,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            };
            // Only flip status back to active if we were the ones who
            // moved it to pending (last-unit reservation).
            if (cur.status === "pending" && reservation.isLastUnit) {
              update.status = "active";
            }
            tx.update(listingRef, update);
            HOLD_DOC.write(tx, holdRef, holds, admin.firestore.FieldValue);
          });
        } catch (rollbackErr) {
          logger.error("createPaymentIntent: rollback failed", rollbackErr);
        }
      };

      // ── 2026-12-11 store sync: still in stock in the seller's own store? ──
      // Runs ONLY for listings published by store sync (source "shopify"). Before any PaymentIntent exists:
      //   the store has too few units   -> hold released, sale refused (409); the sync takes the listing down
      //   slow (> 2.5 s) or any error   -> FAIL OPEN: sale goes ahead, logged (same rule as the eBay check)
      if (reservation.storeSynced) {
        const sv = await require("./lib/storeStockCheck").check(listingId, {quantity: qty, timeoutMs: 2500});
        if (sv.state === "gone") {
          await rollbackReservation();
          logger.warn("createPaymentIntent: refused, item sold in the seller's store", {listingId, why: sv.why || null});
          return res.status(409).json({error: "Sorry, this item just sold.", code: "sold_elsewhere"});
        }
        if (sv.state === "error") {
          logger.warn("createPaymentIntent: store stock check failed, sale allowed (fail open)", {listingId, why: sv.why || null});
        }
      }

      // ── 2026-12-09 imported shops (lib/ebaySource): still for sale on eBay? ──
      // Runs ONLY for listings with an eBay source item number (lib/ebaySource returns null for every other
      // seller and listing, so this block is skipped for them). Before any PaymentIntent exists:
      //   gone on eBay (sold / ended / 404) -> listing removed ("seller_sold_elsewhere"), sale refused (409)
      //   eBay slow (> 2 s) or erroring     -> FAIL OPEN: sale goes ahead, logged + ops alert (Jake 12-09)
      if (reservation.ebay) {
        let ebayKeys = {};
        try {
          ebayKeys = {appId: EBAY_APP_ID.value(), certId: EBAY_CERT_ID.value()};
        } catch (_e) { /* keys not bound -> checkItem returns error -> fail open */ }
        const ev = await require("./lib/ebayBrowse").checkItem(reservation.ebay.itemId, {...ebayKeys, timeoutMs: 2000});
        // Shared eBay call counter (the sync reads it to leave room for checkout; checkout never reads it).
        void require("./lib/baygolfSync").countCalls(db, admin.firestore.FieldValue, 1, "checkout"); // never awaited: no added latency
        if (ev.state === "gone") {
          try {
            await db.runTransaction(async (tx) => {
              const snap = await tx.get(listingRef);
              if (!snap.exists) return;
              const cur = snap.data();
              if (cur.status === "sold" || Number(cur.quantitySold || 0) > 0) return; // a paid sale is never touched
              const FV = admin.firestore.FieldValue;
              tx.update(listingRef, {status: "removed", removedReason: "seller_sold_elsewhere",
                removedAt: FV.serverTimestamp(), updatedAt: FV.serverTimestamp(),
                pendingBuyer: FV.delete(), pendingUntil: FV.delete(), pendingPaymentIntentId: FV.delete(),
                quantityReserved: 0, ebayGone: {why: String(ev.why || ""), via: "checkout", at: FV.serverTimestamp()}});
              tx.delete(HOLD_DOC.ref(db, listingId));
            });
            await VAULT.settle(db, listingId);
          } catch (goneErr) {
            logger.error("createPaymentIntent: eBay-gone removal failed; releasing hold", goneErr);
            await rollbackReservation();
          }
          logger.warn("createPaymentIntent: refused, item sold on eBay",
              {listingId, ebayItemId: reservation.ebay.itemId, why: ev.why});
          return res.status(409).json({error: "Sorry, this item just sold.", code: "sold_elsewhere"});
        }
        if (ev.state === "error") {
          logger.error("createPaymentIntent: eBay check failed, sale allowed (fail open)",
              {listingId, ebayItemId: reservation.ebay.itemId, why: ev.why});
          try {
            await Promise.race([
              opsAlert("warn", `${require("./lib/ebaySource").ebaySeller(reservation.sellerId).name}: eBay check failed at checkout (sale allowed)`,
                  {listingId, ebayItemId: reservation.ebay.itemId, why: ev.why}),
              new Promise((r) => setTimeout(r, 800)),
            ]);
          } catch (_e) { /* alerting must never block a sale */ }
        }
      }

      if (!stripeAccountId || !stripeChargesEnabled) {
        await rollbackReservation();
        // Observability (list-first cold-start signal): a buyer reached checkout
        // on a listing whose seller isn't charges-ready. Expected occasionally
        // now that listings publish pre-onboarding; a SPIKE means many sellers
        // publishing but not finishing payout setup — that's a cold-start health
        // signal worth paging on. Best-effort; never blocks the (already-safe)
        // refusal below.
        await opsAlert("warn",
            "createPaymentIntent: checkout on a non-charges-ready seller (list-first)",
            {listingId, sellerId: reservation.sellerId || null,
              buyerUid: buyerId, guest: isGuest});
        return res.status(409).json({error: "This seller is finishing payout setup, so this can't be bought yet.", code: "seller_not_ready"});
      }

      // A club or bag is priced from the seller's ship-from address. Without
      // one the buyer would only find out after filling in the whole form.
      if (BUY.needsShipFrom(reservation) && !BUY.hasShipFrom(sellerData)) {
        await rollbackReservation();
        return res.status(409).json({error: NO_SHIP_FROM_MSG, code: "no_ship_from"});
      }

      // ── Structure 2 (founder ruling 2026-09-04): buyer-paid shipping ──
      // The 8.5% fee stays on the ITEM only; the buyer's shipping payment
      // is retained by the platform (application_fee_amount = fee +
      // shipping) to fund the prepaid label. Flat categories are priced
      // right here from the category alone — no address needed. Live-rate
      // categories (none since 2026-12-21: clubs and bags went flat) are
      // created item-only with shippingPending and re-priced by
      // updateCheckoutShipping once the buyer's address is complete: the
      // PI exists before the address is typed (the AddressElement lives
      // inside the same checkout modal), so an exact quote can't happen at
      // create time. Shipping is one parcel per ORDER, not per unit —
      // matches the label flow, which buys one label per order.
      // MUST stay below the charges gate above: the gate's 409 fires
      // before any shipping logic (MONEY_GATE_RUNBOOK sends no address).
      let shippingCents = 0;
      let shippingMethod = "legacy";
      let shippingPending = false;
      let guestShip = null;
      // 2026-11-21: the quote (carrier + protection split, box key) behind
      // shippingCents, carried into PI metadata and the order.
      let shipQ = null;
      const shipListing = reservation.shipListing ||
        {cat: reservation.cat, sellerId: reservation.sellerId};
      if (isGuest) {
        // 2026-12-29 checkout audit: block PO Boxes and AK/HI for oversized
        // UPS parcels (clubs, bags, shafts) before quoting or charging.
        const addrCheck = require("./lib/shippingValidation").validateCheckoutShippingAddress(shipListing, guestBody.shipTo);
        if (!addrCheck.ok) {
          await rollbackReservation();
          return res.status(400).json({error: addrCheck.error, code: addrCheck.code});
        }
        // Guests are quoted from their address now (no re-price step): the
        // PaymentIntent is only created when they tap Pay, after the address
        // is complete. A live-rate item without a quotable address is refused
        // before any charge exists (and the hold is rolled back).
        // Wallet pay is priced from the full street address like the card form
        // (2026-12-19, option A): the ZIP quote the sheet showed is never
        // charged, so TeeBox never absorbs a shipping gap.
        try {
          guestShip = await guestShippingQuote(db, shipListing, guestBody.shipTo, reservation.priceCents);
        } catch (qErr) {
          await rollbackReservation();
          throw qErr;
        }
        if (guestShip.pending) {
          await rollbackReservation();
          return res.status(400).json({error: "Enter your full shipping address to get the shipping price."});
        }
        shippingCents = guestShip.shippingCents;
        shippingMethod = guestShip.method;
        shipQ = guestShip.q || null;
      } else if (shippingAware === true) {
        // 2026-12-21: clubs and bags are flat too, priced by box, so this
        // asks the listing (box) rather than the category.
        const flatQ = await require("./shippoIntegration")._internal.flatQuoteForListing(db, shipListing, reservation.priceCents);
        if (flatQ) {
          shippingCents = flatQ.shippingCents;
          shippingMethod = "flat";
          shipQ = flatQ;
        } else {
          shippingMethod = "live";
          shippingPending = true;
        }
      } else {
        // Item-only charge from a shipping-unaware client: the platform
        // absorbs the label for this order. Expected briefly around the
        // Structure-2 web deploy (stale tabs/SW); a sustained stream means
        // the web half didn't ship — page on it.
        await opsAlert("warn",
            "createPaymentIntent: legacy shipping-unaware checkout — " +
            "item-only charge, platform absorbs this order's label",
            {listingId, buyerUid: buyerId});
      }
      const totalAmountCents = reservation.priceCents + shippingCents;


      // Truncate description to Stripe's 1000-char limit, defensively.
      const description = `teebox — ${reservation.title}`.slice(0, 200);

      // Idempotency: same buyer + listing + qty + 5-minute bucket → same
      // PI. Including qty in the key matters: without it, a buyer who
      // tweaks the quantity selector and retries within 5 min would get
      // back the original PI for the wrong amount. Shipping method + cents
      // are included for the same reason: a legacy retry and a
      // shipping-aware retry inside one bucket differ in amount/metadata,
      // and Stripe rejects a reused key with different params.
      // The nonce changes each time checkout is reopened: without it Stripe would
      // answer with the payment that was just cancelled.
      const idempotencyKey = `pi_${listingId}_${buyerId}_${reservation.nonce}_${reservation.qty}_` +
        `${shippingMethod}${shippingCents}_${Math.floor(
          Date.now() / (5 * 60 * 1000)
        )}`;

      // Stripe Connect destination charge: platform receives the funds,
      // automatically transfers (priceCents - applicationFee) to the
      // seller's connected account. Stripe handles the split — no manual
      // payouts, no holding funds on our books.
      // 2026-12-29 checkout audit (P1): attach a platform Stripe Customer +
      // CustomerSession for signed-in buyers so returning shoppers can reuse
      // and save cards via Payment Element without setting top-level
      // setup_future_usage (which would hide Affirm/Klarna/Afterpay/PayPal).
      let buyerCustomer = {customerId: null, customerSessionClientSecret: null};
      if (!isGuest) {
        buyerCustomer = await require("./lib/buyerCustomer").ensureBuyerCustomerSession({
          stripeClient,
          userRef: buyerUserRef || db.doc(`users/${buyerId}`),
          uid: buyerId,
          email: (authUser && authUser.email) || undefined,
          name: (authUser && authUser.displayName) || (buyerUserData && buyerUserData.displayName) || undefined,
          userData: buyerUserData || {},
          secretKey: stripeSecret.value(),
          FieldValue: admin.firestore.FieldValue,
          logger,
        });
      }

      let paymentIntent;
      try {
        paymentIntent = await stripeClient.paymentIntents.create(
          {
            amount: totalAmountCents,
            currency: "usd",
            ...(buyerCustomer.customerId ? {customer: buyerCustomer.customerId} : {}),
            // 2026-12-28 checkout audit (P0): use automatic_payment_methods for
            // both guest and signed-in checkouts so mobile shoppers can pay with
            // Affirm, Klarna, Afterpay, PayPal, Stripe Link, wallets, or cards
            // (controlled via Stripe Dashboard payment method settings).
            automatic_payment_methods: {enabled: true},
            payment_method_options: {
              card: {request_three_d_secure: "automatic"},
            },
            description,
            statement_descriptor_suffix: "TEEBOX",
            // Stripe-native receipt as a fallback so the buyer always has a
            // payment record even if the Resend "order confirmed" email
            // fails. authUser is email-verified by this point (see the
            // email_verified gate above), so .email is present + trusted.
            receipt_email: isGuest ? guestEmail : authUser.email,
            // ── Connect bits ──
            // Fee + shipping both stay with the platform: the destination
            // transfer to the seller = amount − application_fee =
            // item − fee. The shipping portion funds the prepaid label.
            // 2026-12-29 checkout audit (P0): omit on_behalf_of on US-to-US
            // destination charges. Setting on_behalf_of forces Stripe to check
            // each seller's individual BNPL/PayPal Connect capabilities (only
            // card_payments + transfers are requested at onboarding), silently
            // hiding Affirm, Klarna, Afterpay, and PayPal on every listing.
            // Omitting on_behalf_of keeps instant Connect transfers intact while
            // letting all sellers inherit TeeBox's platform payment methods.
            application_fee_amount: platformFeeCents + shippingCents,
            transfer_data: {destination: stripeAccountId},
            metadata: {
              listingId,
              buyerId,
              sellerId: reservation.sellerId || "",
              stripeAccountId,
              platformFeeCents: String(platformFeeCents),
              sellerPayoutCents: String(sellerPayoutCents),
              quantity: String(reservation.qty),
              unitPriceCents: String(reservation.unitPriceCents),
              sellerTier,
              feeRateBps: String(reservation.priceCents > 0 ?
                Math.round(platformFeeCents / reservation.priceCents * 10000) : 0),
              // Structure 2: item vs shipping split. shippingPending="1"
              // marks a live-rate PI awaiting its updateCheckoutShipping
              // re-price — it must never reach payment in that state (the
              // client gates Pay on the quote; the webhook alerts if one
              // slips through anyway).
              itemCents: String(reservation.priceCents),
              shippingCents: String(shippingCents),
              // Carrier/protection split + quoted box (2026-11-21). A
              // live-rate PI gets these from updateCheckoutShipping.
              ...(shipQ ? require("./shippoIntegration")._internal.shippingMetadata(shipQ) : {}),
              shippingMethod,
              ...(shippingPending ? {shippingPending: "1"} : {}),
              // Offer-priced checkout: carry the offer id so the webhook
              // can stamp it fulfilled and block a second use.
              ...(validatedOfferId ? {offerId: validatedOfferId} : {}),
              // r421 guest checkout: the webhook stores buyerEmail on the
              // order (guest emails + claim link). Never sent to Meta.
              // 2026-12-19: 18+/Terms confirmed by paying; which wording was shown.
              ...(require("./lib/walletQuote").ageVersion(guestBody.ageConfirmVersion) ? {
                ageConfirmVersion: guestBody.ageConfirmVersion,
                ...(isGuest ? {ageConfirmAt: new Date().toISOString()} : {}),
              } : {}),
              ...(isGuest ? {guest: "1", buyerEmail: guestEmail, age18: "1",
                ...(guestShip && guestShip.carrier ? {shippingCarrier: guestShip.carrier} : {}),
              } : {}),
              // r294: Meta CAPI match keys (see above).
              ...require("./lib/capiCarry").capiMetadata(capi),
            },
          },
          {idempotencyKey}
        );
      } catch (stripeErr) {
        // Stripe API blew up — we successfully reserved the listing but
        // failed to create the PI. Roll the reservation back so the
        // listing doesn't sit in pending until the sweeper cleans it.
        logger.error("createPaymentIntent: Stripe API threw", stripeErr);
        await rollbackReservation();
        throw stripeErr;
      }

      const attached = await HOLD_DOC.attachPayment({db, FV: admin.firestore.FieldValue, listingId, buyerId,
        nonce: reservation.nonce, paymentIntentId: paymentIntent.id});
      if (!attached) {
        await stripeClient.paymentIntents.cancel(paymentIntent.id, {cancellation_reason: "abandoned"})
            .catch((e) => logger.warn("createPaymentIntent: superseded payment not cancelled", {listingId, error: e && e.message}));
        return res.status(409).json({error: "Checkout was opened again in another window. Please try again."});
      }

      // Meta InitiateCheckout, server leg (metaCapi.sendServerInitiateCheckout).
      // Runs alongside the listing update and is capped at 1.5s so a slow
      // Meta never delays checkout; it never throws.
      const icSend = require("./metaCapi")._internal.sendServerInitiateCheckout({
        authUser: capiUser, guestEmail: isGuest ? guestEmail : "", capi, paymentIntent, listingId,
        itemCents: reservation.priceCents, quantity: reservation.qty,
      });
      const icStatus = await Promise.race([
        icSend, new Promise((r) => setTimeout(() => r("timeout"), 1500)),
      ]);
      if (icStatus !== "sent") logger.info("createPaymentIntent: InitiateCheckout " + icStatus);

      // Capture the pre-charge fraud signal (IP only — the card
      // fingerprint isn't available until the charge actually settles).
      // The post-charge handler in handlePaymentSucceeded fills in the
      // cardFingerprint on the same hour-bucketed doc via merge:true.
      // Best-effort, never throws.
      if (callerIp) {
        captureFraudSignal({uid: buyerId, ip: callerIp});
      }

      return res.json({
        clientSecret: paymentIntent.client_secret,
        // Total the buyer pays right now (item + shipping). For a live-rate
        // category this excludes shipping until updateCheckoutShipping
        // re-prices the PI — shippingPending tells the client to gate Pay
        // and call it once the address is complete.
        amountCents: totalAmountCents,
        itemCents: reservation.priceCents,
        shippingCents,
        carrierCents: shipQ ? shipQ.carrierCents : (shippingPending ? 0 : shippingCents),
        protectionCents: shipQ ? shipQ.protectionCents : 0,
        shippingMethod,
        shippingPending,
        paymentIntentId: paymentIntent.id,
        ...(!isGuest && savedShipping ? {savedShipping} : {}),
        ...(!isGuest && buyerCustomer.customerSessionClientSecret
          ? {customerSessionClientSecret: buyerCustomer.customerSessionClientSecret}
          : {}),
      });
    } catch (err) {
      if (err instanceof HttpError) {
        return res.status(err.status).json({error: err.message});
      }
      logger.error("createPaymentIntent error", err);
      return res.status(500).json({error: "Internal error"});
    }
  }
);

// ─────────────────────────────────────────────────────────────
// stripeWebhook
//   - Idempotent order creation (doc id = payment intent id)
//   - Handles success, failure, and cancellation
// ─────────────────────────────────────────────────────────────
exports.stripeWebhook = onRequest(
  {
    // posthogSecret added so handlePaymentSucceeded (purchase_completed)
    // and handleDisputeOpened (dispute_opened) can fire server-side
    // events. See functions/lib/analytics.js for the contract.
    // RESEND_KEY added so handlePayoutFailed (migrated to lib/email.js
    // sendEmail) can actually deliver — previously silently no-op'd.
    secrets: [stripeSecret, webhookSecret, posthogSecret, RESEND_KEY,
      OPS_ALERT_WEBHOOK],
    // Stripe retries on non-2xx, so we need fast acks even under burst.
    // High concurrency + bigger memory + tight timeout — webhook bodies
    // are small but order-creation transactions need headroom.
    region: "us-central1",
    memory: "512MiB",
    timeoutSeconds: 30,
    concurrency: 200,
    maxInstances: 50,
  },
  async (req, res) => {
    const stripeClient = stripe(stripeSecret.value());
    const sig = req.headers["stripe-signature"];
    let event;

    try {
      event = stripeClient.webhooks.constructEvent(
        req.rawBody,
        sig,
        webhookSecret.value()
      );
    } catch (err) {
      logger.error("Webhook signature verification failed:", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // ── Event-id replay protection (H3 ordering) ──
    // We READ the marker first. If the event is already recorded
    // (ok=true or permanent=true), short-circuit. The marker WRITE
    // happens after the handler succeeds (success) or after we classify
    // as a permanent failure — never before, so a transient failure
    // doesn't leave the marker set and silently swallow the retry.
    const db = admin.firestore();
    const markerRef = db.collection("processedStripeEvents").doc(event.id);
    try {
      const markerSnap = await markerRef.get();
      if (markerSnap.exists) {
        const m = markerSnap.data() || {};
        // Either a previous success OR a recorded permanent failure —
        // both mean: don't run the handler again.
        if (m.ok === true || m.permanent === true) {
          logger.info(
            `Stripe event ${event.id} (${event.type}) already processed ` +
              `(ok=${!!m.ok} permanent=${!!m.permanent}) — skipping`,
          );
          return res.json({received: true, duplicate: true});
        }
        // Marker exists but neither flag set — legacy marker from the
        // old write-first scheme. Treat as already-processed to preserve
        // existing semantics for in-flight events.
        if (!m.ok && !m.permanent) {
          logger.info(
            `Stripe event ${event.id} (${event.type}) has legacy marker ` +
              "— skipping",
          );
          return res.json({received: true, duplicate: true});
        }
      }
    } catch (readErr) {
      // Couldn't read the marker — log and continue. Handler dedupe
      // (per-order tx etc.) still protects us; worst case is a rollup
      // counter double-counts, which is preferable to silently dropping.
      logger.error("processedStripeEvents read failed", readErr);
    }

    try {
      switch (event.type) {
        case "payment_intent.succeeded":
          await handlePaymentSucceeded(event.data.object, stripeClient);
          break;
        case "payment_intent.payment_failed":
        case "payment_intent.canceled":
          await VAULT.withOpen(admin.firestore(), (event.data.object.metadata || {}).listingId,
              () => releaseListingOnFailure(event.data.object));
          break;
        case "payment_intent.processing":
          await handlePaymentProcessing(event.data.object);
          break;
        case "account.updated":
          // Seller's Connect status changed (finished onboarding,
          // requirement added, etc.). Mirror it into Firestore so the
          // app can gate Buy Now + show payout-status banners.
          await syncConnectAccountStatus(event.data.object);
          break;
        case "account.application.deauthorized":
          await handleAccountDeauthorized(event);
          break;
        case "charge.dispute.created":
          await handleDisputeOpened(event.data.object);
          break;
        case "charge.dispute.funds_withdrawn":
          await handleDisputeFundsWithdrawn(
              event.data.object, stripeClient);
          break;
        case "charge.dispute.funds_reinstated":
          await handleDisputeFundsReinstated(event.data.object);
          break;
        case "payout.failed":
          await handlePayoutFailed(event);
          break;
        case "identity.verification_session.verified":
        case "identity.verification_session.requires_input":
        case "identity.verification_session.canceled":
          await handleIdentitySessionUpdate(event);
          break;
        // ── Pro Seller subscription lifecycle ──
        // We listen on the subscription object directly (rather than
        // checkout.session.completed) so renewals, plan changes, and
        // cancellations all flow through one handler. Stripe's Smart
        // Retries handles dunning on payment failures — the subscription
        // stays in `past_due` (still active) for the retry window and
        // only flips to `canceled` if all retries fail.
        // H4: pass event.created for out-of-order guard inside the handler.
        case "customer.subscription.created":
        case "customer.subscription.updated":
          await handleSubscriptionUpsert(event.data.object, event.created);
          break;
        case "customer.subscription.deleted":
          await handleSubscriptionDeleted(event.data.object, event.created);
          break;
        // H5: Pro subscription payment failure (after Smart Retries window).
        case "invoice.payment_failed": {
          // 2026-12-21: subscription id via invoice.parent (API dahlia).
          const invoice = event.data.object;
          const subId = invoiceSubscriptionId(invoice);
          if (subId) {
            const sub = await stripeClient.subscriptions.retrieve(subId);
            await handlePaymentFailed(invoice, sub, event.created);
          }
          break;
        }
        // H6: 3DS / SCA challenge required on a renewal.
        case "invoice.payment_action_required": {
          const invoice = event.data.object;
          if (invoiceSubscriptionId(invoice)) {
            await handlePaymentActionRequired(invoice, event.created);
          }
          break;
        }
        // H7: subscription invoice refunded → flip user back to free.
        // We discriminate marketplace charges (handled by refundOrder
        // callable) from subscription-invoice charges via charge.invoice.
        case "charge.refunded": {
          // 2026-12-21: API dahlia has no charge.invoice; the charge's
          // PaymentIntent leads to its invoice (invoicePayments). Order
          // payments have no invoice, so an order refund never ends Pro.
          const charge = event.data.object;
          const subId = await subscriptionIdForCharge(stripeClient, charge);
          if (subId) await handleSubscriptionChargeRefunded(charge, subId, event.created);
          break;
        }
        default:
          logger.info(`Unhandled event type: ${event.type}`);
      }
      // H3: success — record marker AFTER handler completed. Retries on
      // *this* event id will now short-circuit at the read above.
      try {
        await markerRef.set({
          type: event.type,
          processedAt: admin.firestore.FieldValue.serverTimestamp(),
          ok: true,
        });
      } catch (markerErr) {
        // Couldn't record success marker — log but don't fail the
        // response (we'd rather Stripe occasionally redeliver than
        // burn its retry budget for a marker-write failure).
        logger.error("processedStripeEvents success write failed", markerErr);
      }
      return res.json({received: true});
    } catch (err) {
      logger.error(`Error handling ${event.type}:`, err);
      // Classify the error so we don't burn Stripe's retry budget on
      // permanently-broken events. Firestore "unavailable" / "deadline
      // exceeded" are transient — return 500 so Stripe retries with
      // exponential backoff. Anything else is permanent (bad metadata,
      // unknown listing/account shape, etc.) — return 200 so Stripe
      // stops retrying. The event will still be visible in our
      // Cloud Functions logs for manual triage.
      const code = err && (err.code || err.status);
      // H2: handlers throw `err.transient = true` for "user not found
      // yet, retry me" — funnel that into the same retry path as the
      // gRPC unavailable/deadline codes.
      const transient = (err && err.transient === true) ||
        code === 14 || code === 4 ||
        code === "UNAVAILABLE" || code === "DEADLINE_EXCEEDED" ||
        code === "unavailable" || code === "deadline-exceeded" ||
        code === "internal" ||
        (typeof code === "string" && /unavailable|deadline/i.test(code));
      if (transient) {
        // H3: do NOT write the marker — we want Stripe to retry.
        return res.status(500).send("Error processing webhook (retryable)");
      }
      // H3: permanent — record marker so we don't replay forever.
      try {
        await markerRef.set({
          type: event.type,
          processedAt: admin.firestore.FieldValue.serverTimestamp(),
          permanent: true,
          error: String((err && err.message) || err),
        });
      } catch (markerErr) {
        logger.error(
          "processedStripeEvents permanent write failed", markerErr);
      }
      // Observability: a PERMANENT webhook failure means Stripe charged the
      // buyer but our Firestore order/GMV will never reconcile from this event.
      // This is the highest-severity money-path drift — page on it.
      await opsAlert("critical",
          "Stripe webhook PERMANENTLY failed — order/payment will not reconcile",
          {eventType: event.type, eventId: event.id,
            error: String((err && err.message) || err)});
      return res.status(200).json({received: true, error: "permanent"});
    }
  }
);

// ─────────────────────────────────────────────────────────────
// Pro Seller subscription handlers
//
// Implementation lives in ./lib/subscription so the daily smoke test
// (functions/smokeTest.js) can call the EXACT same writes the webhook
// fires — otherwise the smoke would silently drift from reality.
// See SMOKE_TEST_OPS.md for the contract.
//
// We map Stripe's customer.id → users/{uid} via the stripeCustomerId
// field stored on the user doc when createSubscriptionCheckout fires.
// The `tier` field is the source of truth for fee calculation in
// createPaymentIntent — it must only ever be written by the helpers in
// ./lib/subscription (server-side) or the firestore rules whitelist
// will catch the client.
// ─────────────────────────────────────────────────────────────
const {
  handleSubscriptionUpsert,
  handleSubscriptionDeleted,
  findUserByStripeCustomer,
  mirrorTierToProfile,
  PRO_LOOKUP_KEY,
  invoiceSubscriptionId,
  subscriptionIdForCharge,
  handleSubscriptionChargeRefunded,
} = require("./lib/subscription");
const PRO_PRICE_CENTS = 1999; // $19.99/mo (founder 2026-12-21)

// Local twin of lib/subscription.findUserByMetadataFallback — we need
// it here for the invoice.* + charge.refunded handlers below, which
// also need to gracefully back-fill a missing stripeCustomerId. Kept
// in sync with the lib version (intentional duplication to avoid
// reaching into the lib's private surface).
async function findUserByMetadataUidFallback(uidOrSub) {
  const fallbackUid = (typeof uidOrSub === "string") ?
    uidOrSub :
    (uidOrSub && uidOrSub.metadata && uidOrSub.metadata.firebaseUid);
  if (!fallbackUid) return null;
  const ref = admin.firestore().doc(`users/${fallbackUid}`);
  const snap = await ref.get();
  if (!snap.exists) return null;
  return {id: fallbackUid, ref, data: () => snap.data()};
}

// H5: invoice.payment_failed handler — after Stripe's Smart Retries
// dunning has exhausted (or for the very first failed renewal). The
// subscription status is the source of truth for fee tier; this handler
// just stamps failure timestamps + counters so the in-app billing UI
// + subscriptionLifecycle.js triggers (email/push) have something to
// read.
async function handlePaymentFailed(invoice, sub, _eventCreatedSec) {
  if (!invoice) return;
  let userDoc = await findUserByStripeCustomer(invoice.customer);
  if (!userDoc && sub && sub.metadata && sub.metadata.firebaseUid) {
    userDoc = await findUserByMetadataUidFallback(sub.metadata.firebaseUid);
  }
  if (!userDoc) {
    const err = new Error(
      `invoice.payment_failed for unknown customer ${invoice.customer}`,
    );
    err.transient = true;
    throw err;
  }
  await userDoc.ref.set({
    proPaymentFailedAt: admin.firestore.FieldValue.serverTimestamp(),
    proPaymentFailureCount: admin.firestore.FieldValue.increment(1),
    proLastInvoiceStatus: "payment_failed",
  }, {merge: true});
  // Best-effort in-app notification. Email / push are handled by the
  // subscriptionLifecycle.js Firestore triggers — this is just the
  // notification-bell entry.
  try {
    await writeNotification(userDoc.id, {
      type: "pro_payment_failed",
      title: "Pro Seller payment failed",
      body: "Update your payment method to keep your Pro benefits.",
      deepLink: "teebox://billing",
    });
  } catch (e) {
    logger.error("writeNotification failed (payment_failed)", e);
  }
  logger.info(
    `invoice.payment_failed → flagged ${userDoc.id} (sub=${sub && sub.id})`,
  );
}

// H6: invoice.payment_action_required handler — 3DS / SCA challenge
// needed for a renewal. Stripe will NOT retry on its own; the user
// must complete the challenge via the hosted invoice/portal URL.
async function handlePaymentActionRequired(invoice, _eventCreatedSec) {
  if (!invoice) return;
  let userDoc = await findUserByStripeCustomer(invoice.customer);
  if (!userDoc) {
    // Invoice doesn't carry subscription metadata directly; fall back
    // via customer-id only. If still missing, ask Stripe to retry.
    const err = new Error(
      `invoice.payment_action_required for unknown customer ` +
      `${invoice.customer}`,
    );
    err.transient = true;
    throw err;
  }
  await userDoc.ref.set({
    proPaymentActionRequiredAt:
      admin.firestore.FieldValue.serverTimestamp(),
    proLastInvoiceStatus: "payment_action_required",
  }, {merge: true});
  try {
    await writeNotification(userDoc.id, {
      type: "pro_payment_action_required",
      title: "Action required to renew Pro Seller",
      body: "Your bank needs you to confirm the payment. Open billing " +
        "to finish.",
      deepLink: "teebox://billing",
    });
  } catch (e) {
    logger.error("writeNotification failed (payment_action_required)", e);
  }
  logger.info(`invoice.payment_action_required → flagged ${userDoc.id}`);
}

// H7: charge.refunded for a Pro charge: lib/subscription.js handleSubscriptionChargeRefunded.

async function syncConnectAccountStatus(account) {
  if (!account || !account.id) return;
  const db = admin.firestore();
  // Reverse-lookup the user by their stored stripeAccountId.
  const usersSnap = await db.collection("users")
    .where("stripeAccountId", "==", account.id).limit(1).get();
  if (usersSnap.empty) {
    logger.warn(`account.updated for unknown account ${account.id}`);
    return;
  }
  const userDoc = usersSnap.docs[0];
  const update = {
    stripeChargesEnabled: !!account.charges_enabled,
    stripePayoutsEnabled: !!account.payouts_enabled,
    stripeDetailsSubmitted: !!account.details_submitted,
    stripeRequirementsCount: ((account.requirements || {}).currently_due || []).length,
    stripeAccountUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  const wasChargesEnabled = (userDoc.data() || {}).stripeChargesEnabled === true;
  await userDoc.ref.update(update);
  // 2026-11-30: keep the public flag buyers read in step (never throws).
  await require("./lib/listFirstCore").mirrorChargesReady(userDoc.id, update.stripeChargesEnabled);
  logger.info(`Synced Connect status for ${userDoc.id}: ` +
    `charges=${update.stripeChargesEnabled}, payouts=${update.stripePayoutsEnabled}`);
  // r422 "list now, publish after payouts": the webhook is the path that
  // fires even when the seller never comes back to the app, so publish their
  // waiting listings (and relist 7-day-paused ones), stop payout reminders,
  // tell them it's live, and notify waiting buyers. Same helper the
  // getStripeAccountStatus callable uses; idempotent. Never fails the
  // webhook ack. No onUpdate trigger (#34).
  if (update.stripeChargesEnabled && !wasChargesEnabled) {
    try {
      const r = await require("./lib/listFirstCore").onSellerChargesReady(userDoc.id);
      logger.info(`account.updated → onSellerChargesReady ${userDoc.id}`, r);
    } catch (e) {
      logger.warn(`onSellerChargesReady (webhook) failed for ${userDoc.id}`, e && e.message);
    }
  }
}

async function handleDisputeOpened(dispute) {
  if (!dispute || !dispute.payment_intent) return;
  const db = admin.firestore();
  const orderRef = db.collection("orders").doc(dispute.payment_intent);

  // Wrap in a tx so disputeCreatedAt is written ONCE — on the very first
  // dispute event for the order. Subsequent dispute updates (status
  // changes, additional evidence requested) re-fire the webhook and we
  // don't want to clobber the original timestamp the seller's evidence
  // deadline counter is anchored on.
  let sellerId = null;
  let listingTitle = "your listing";
  let evidenceDueByMs = null;
  try {
    const due = dispute.evidence_details && dispute.evidence_details.due_by;
    if (due) evidenceDueByMs = Number(due) * 1000;
  } catch (_e) { /* ignore */ }

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    const existing = snap.exists ? snap.data() : {};
    sellerId = existing.sellerId || null;
    const update = {
      disputed: true,
      disputeId: dispute.id,
      disputeReason: dispute.reason || "",
      disputeAmountCents: dispute.amount || 0,
      disputeStatus: dispute.status || "needs_response",
    };
    if (!existing.disputeCreatedAt) {
      update.disputeCreatedAt = admin.firestore.FieldValue.serverTimestamp();
    }
    if (evidenceDueByMs) {
      update.disputeEvidenceDueBy =
          admin.firestore.Timestamp.fromMillis(evidenceDueByMs);
    }
    tx.set(orderRef, update, {merge: true});
  });

  // Pull the order doc fresh so we have sellerId + listingTitle for the
  // notification fan-out + disputes/{id} email write below. We do this
  // outside the tx to avoid the transaction having to re-read after
  // we've already written.
  let orderBuyerId = null;
  let orderListingId = null;
  if (sellerId) {
    try {
      const orderSnap = await orderRef.get();
      if (orderSnap.exists) {
        const o = orderSnap.data();
        sellerId = sellerId || o.sellerId;
        orderBuyerId = o.buyerId || null;
        orderListingId = o.listingId || null;
        if (o.listingId) {
          const lsnap = await VAULT.get(db, o.listingId).catch(() => null);
          if (lsnap && lsnap.exists) {
            listingTitle = lsnap.data().title || listingTitle;
          }
        }
      }
    } catch (e) { /* non-fatal */ }
  }

  // Notify the seller via in-app notification (push fan-out happens
  // inside writeNotification). Email is handled by the JSX dispute
  // trigger (onDisputeOpenedEmail) further down — see disputes/{id}
  // write below. We intentionally no longer send an inline-HTML email
  // from here to avoid duplicate seller emails.
  if (sellerId) {
    try {
      await writeNotification(sellerId, {
        kind: "chargeback",
        type: "chargeback",
        orderId: dispute.payment_intent,
        listingTitle,
        disputeId: dispute.id,
        reason: dispute.reason || "",
        amountCents: dispute.amount || 0,
      }).catch((e) => logger.warn("chargeback notif failed", e));
    } catch (notifyErr) {
      logger.warn(
        `handleDisputeOpened: notification fan-out failed: ${notifyErr.message}`);
    }
  }

  // Mirror the refund pattern — write disputes/{stripeDisputeId} so the
  // JSX email trigger (onDisputeOpenedEmail in emailTriggers.js) can fan
  // out to BOTH buyer + seller via DisputeOpenedBuyer.jsx /
  // DisputeOpenedSeller.jsx. Use .create() so Stripe webhook replays
  // surface as ALREADY_EXISTS and get swallowed (idempotency).
  try {
    await db.collection("disputes").doc(dispute.id).create({
      orderId: dispute.payment_intent,
      buyerId: orderBuyerId,
      sellerId: sellerId || null,
      listingId: orderListingId,
      amountCents: dispute.amount || 0,
      currency: dispute.currency || "usd",
      reason: dispute.reason || "",
      stripeDisputeId: dispute.id,
      evidenceDueBy: (dispute.evidence_details &&
          dispute.evidence_details.due_by) || null,
      status: dispute.status || "needs_response",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (writeErr) {
    const code = writeErr && (writeErr.code || writeErr.status);
    if (code === 6 || code === "already-exists" ||
        /already exists/i.test(String(writeErr && writeErr.message))) {
      logger.info(
          `handleDisputeOpened: disputes/${dispute.id} already exists — Stripe replay`);
    } else {
      logger.warn(
          `handleDisputeOpened: failed to write disputes/${dispute.id}: ${writeErr.message}`);
    }
  }

  // Analytics: priority event #10 — `dispute_opened`. Server-side
  // ONLY (no client knowledge of dispute creation — Stripe sends the
  // webhook directly). Attributed to the seller's UID since the
  // dispute is a seller-facing event the dashboard funnel needs to
  // segment by. Webhook replays of charge.dispute.created carry the
  // same dispute.id, so the disputes/{id}.create() idempotency above
  // guarantees we only reach this line once per dispute.
  captureServerEvent({
    userId: sellerId || null,
    event: "dispute_opened",
    props: {
      orderId: dispute.payment_intent,
      disputeId: dispute.id,
      buyerId: orderBuyerId || null,
      sellerId: sellerId || null,
      listingId: orderListingId || null,
      reason: dispute.reason || "",
      amountCents: dispute.amount || 0,
      evidenceDueBy: (dispute.evidence_details &&
          dispute.evidence_details.due_by) || null,
    },
  });

  logger.warn(`Dispute opened on order ${dispute.payment_intent}: ${dispute.reason}`);
}

// ─────────────────────────────────────────────────────────────
// handleDisputeFundsWithdrawn — Stripe pulled money back from the
// destination account to cover the chargeback. We respond by reversing
// the original transfer (with refund_application_fee=true so the seller
// — not the platform — also eats their share of the fee). The order is
// tagged with disputeFundsWithdrawn so the seller dashboard can show a
// clear "balance debited" status.
// ─────────────────────────────────────────────────────────────
async function handleDisputeFundsWithdrawn(dispute, stripeClient) {
  if (!dispute || !dispute.payment_intent) return;
  const db = admin.firestore();
  const orderRef = db.collection("orders").doc(dispute.payment_intent);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) {
    logger.warn(
        `funds_withdrawn for unknown order ${dispute.payment_intent}`);
    return;
  }
  // lib/disputeReversal: resolves the transfer via latest_charge when the
  // order never captured it, reverses ONLY the seller's share (no fee
  // refund), and records failure as failure (sellerDebited:false +
  // reversalError) instead of the old unconditional sellerDebited:true.
  await disputeReversal.reverseSellerTransferForDispute({
    dispute,
    order: orderSnap.data(),
    orderRef,
    stripe: stripeClient,
    logger,
    FieldValue: admin.firestore.FieldValue,
  });
}

// ─────────────────────────────────────────────────────────────
// handleDisputeFundsReinstated — Stripe reversed the withdrawal because
// the dispute was won. We can't undo our transfer reversal, but we
// note it on the order so the dashboard reflects reality.
// ─────────────────────────────────────────────────────────────
async function handleDisputeFundsReinstated(dispute) {
  if (!dispute || !dispute.payment_intent) return;
  const db = admin.firestore();
  await db.collection("orders").doc(dispute.payment_intent).set({
    disputeFundsReinstated: true,
    disputeFundsReinstatedAt:
      admin.firestore.FieldValue.serverTimestamp(),
    disputeStatus: dispute.status || "won",
  }, {merge: true});
  logger.info(`Dispute funds reinstated on ${dispute.payment_intent}`);
}

// ─────────────────────────────────────────────────────────────
// handlePayoutFailed — Stripe couldn't deposit to the seller's bank.
// Notify them so they can update their account before the next attempt.
// ─────────────────────────────────────────────────────────────
async function handlePayoutFailed(event) {
  const accountId = event && event.account;
  const payout = event && event.data && event.data.object;
  if (!accountId || !payout) return;
  const db = admin.firestore();
  const usersSnap = await db.collection("users")
      .where("stripeAccountId", "==", accountId).limit(1).get();
  if (usersSnap.empty) {
    logger.warn(`payout.failed for unknown account ${accountId}`);
    return;
  }
  const uid = usersSnap.docs[0].id;
  const amountCents = Number(payout.amount || 0);
  const failureMsg = payout.failure_message ||
      payout.failure_code || "unknown reason";
  await writeNotification(uid, {
    kind: "payout_failed",
    type: "payout_failed",
    amountCents,
    failureMessage: failureMsg,
    payoutId: payout.id || null,
  }).catch((e) => logger.warn("payout_failed notif failed", e));

  try {
    const seller = await lookupUser(uid);
    if (seller && seller.email) {
      // Render via canonical <Base/> layout (PayoutFailed.jsx). Replaces
      // a legacy `emailShell` body (no physical address / unsub footer).
      const PayoutFailedTpl =
        loadEmailTemplate("transactional", "PayoutFailed");
      const ctx = {
        seller: {uid, displayName: seller.displayName, email: seller.email},
        amountCents,
        failureMessage: failureMsg,
      };
      const subject = (PayoutFailedTpl && PayoutFailedTpl.subject) ?
        PayoutFailedTpl.subject(ctx) : "Payout failed — action required";
      await sendEmailCanonical({
        to: seller.email,
        subject,
        react: PayoutFailedTpl ? PayoutFailedTpl(ctx) : null,
        category: "transactional",
        uid,
        template: "PayoutFailed",
      });
    }
  } catch (e) {
    logger.warn("payout_failed: email fan-out failed", e.message);
  }
}

// ─────────────────────────────────────────────────────────────
// handleAccountDeauthorized — seller disconnected the Stripe Connect
// account from our platform (e.g. via Stripe Dashboard). Clear their
// payouts state so the buy flow refuses to charge buyers for items
// the seller can no longer get paid for.
// ─────────────────────────────────────────────────────────────
async function handleAccountDeauthorized(event) {
  const accountId = event && (event.account ||
      (event.data && event.data.object && event.data.object.id));
  if (!accountId) return;
  const db = admin.firestore();
  const usersSnap = await db.collection("users")
      .where("stripeAccountId", "==", accountId).limit(1).get();
  if (usersSnap.empty) {
    logger.warn(`account.deauthorized for unknown account ${accountId}`);
    return;
  }
  const ref = usersSnap.docs[0].ref;
  await ref.update({
    stripeAccountId: admin.firestore.FieldValue.delete(),
    stripeChargesEnabled: false,
    stripePayoutsEnabled: false,
    stripeDetailsSubmitted: false,
    stripeAccountDeauthorizedAt:
      admin.firestore.FieldValue.serverTimestamp(),
  });
  // 2026-11-30: the public flag buyers read goes false too (never throws).
  await require("./lib/listFirstCore").mirrorChargesReady(usersSnap.docs[0].id, false);
  logger.info(`Cleared Connect state for ${usersSnap.docs[0].id} ` +
    `(account ${accountId} deauthorized)`);
}

// ─────────────────────────────────────────────────────────────
// handlePaymentProcessing — ACH / SEPA / wallet redirects can sit in
// `processing` for hours-to-days before settling. Record a placeholder
// pendingOrder so the listing stays reserved during that window and we
// don't trigger releaseListingOnFailure if the PI never reaches a
// terminal failure event.
// ─────────────────────────────────────────────────────────────
async function handlePaymentProcessing(pi) {
  if (!pi || !pi.id) return;
  const db = admin.firestore();
  const {listingId, buyerId, sellerId} = pi.metadata || {};
  const amountCents = Number(pi.amount || 0);
  const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;
  const pendingUntilMs = Date.now() + TEN_DAYS_MS;
  await db.collection("pendingOrders").doc(pi.id).set({
    paymentIntentId: pi.id,
    listingId: listingId || null,
    buyerId: buyerId || null,
    sellerId: sellerId || null,
    amountCents,
    processingStartedAt:
      admin.firestore.FieldValue.serverTimestamp(),
    pendingUntil:
      admin.firestore.Timestamp.fromMillis(pendingUntilMs),
  }, {merge: true});
  if (listingId) {
    try {
      // update, not set: never re-create a listing that was deleted.
      await VAULT.withOpen(db, listingId, () => db.collection("listings").doc(listingId).update({
        pendingUntil:
          admin.firestore.Timestamp.fromMillis(pendingUntilMs),
      }));
    } catch (e) {
      logger.warn("payment.processing: listing extend failed", e.message);
    }
  }
}

// ─────────────────────────────────────────────────────────────
// handleIdentitySessionUpdate — Stripe Identity verification finished,
// needs more input, or was canceled. Flip the corresponding flags on
// users/{uid} so the app can gate identity-required surfaces.
// ─────────────────────────────────────────────────────────────
async function handleIdentitySessionUpdate(event) {
  const obj = event && event.data && event.data.object;
  if (!obj) return;
  const uid = obj.metadata && obj.metadata.uid;
  if (!uid) {
    logger.warn(
      `identity event ${event.type} missing metadata.uid`);
    return;
  }
  const db = admin.firestore();
  const update = {
    identityUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (event.type === "identity.verification_session.verified") {
    update.identityVerified = true;
    update.identityPending = false;
    update.identityVerifiedAt =
      admin.firestore.FieldValue.serverTimestamp();
  } else if (event.type === "identity.verification_session.requires_input") {
    update.identityVerified = false;
    update.identityPending = true;
    update.identityRequiresInput = true;
  } else if (event.type === "identity.verification_session.canceled") {
    update.identityVerified = false;
    update.identityPending = false;
    update.identityCanceledAt =
      admin.firestore.FieldValue.serverTimestamp();
  }
  await db.collection("users").doc(uid).set(update, {merge: true});
}

// A sale can land on a listing that was taken down meanwhile: the real record is
// opened for it, never the placeholder (lib/listingVault).
async function handlePaymentSucceeded(pi, stripeClient) {
  const {listingId} = pi.metadata || {};
  return VAULT.withOpen(admin.firestore(), listingId, () => recordPaidOrder(pi, stripeClient));
}

async function recordPaidOrder(pi, stripeClient) {
  const db = admin.firestore();
  const {
    listingId,
    buyerId,
    sellerId,
    platformFeeCents,
    sellerPayoutCents,
    quantity,
    unitPriceCents,
    itemCents,
    shippingCents,
    shippingMethod,
    shippingPending,
    shippingCarrierCents,
    shippingProtectionCents,
    insuredValueCents,
    shippingParcelKey,
    offerId,
    guest,
    buyerEmail: guestBuyerEmail,
    ageConfirmVersion,
    ageConfirmAt,
  } = pi.metadata || {};
  // r421 guest checkout: buyer has no account yet; buyerId is guest_<hash>.
  const isGuestOrder = guest === "1" &&
    require("./lib/guestCheckout").isGuestBuyerId(buyerId || "");
  const orderQty = Math.max(1, parseInt(quantity || "1", 10));
  // Structure 2: pi.amount = item + shipping. Item-only value drives the
  // sale rollups (priceHistory, GMV) so shipping never inflates them.
  // Legacy PIs (no itemCents metadata) were item-only — fall back cleanly.
  const orderItemCents = Number(itemCents) || pi.amount;
  const orderShippingCents = Number(shippingCents) || 0;

  // A live-rate PI must be re-priced (updateCheckoutShipping) before the
  // buyer can pay — the client gates the Pay button on it. If one slips
  // through, shipping was never collected and the platform eats the full
  // label with no revenue against it: loud, not silent.
  if (shippingPending === "1") {
    await opsAlert("error",
        `Order ${pi.id} PAID with shippingPending — live-rate shipping ` +
        "was never collected; label cost is unfunded. Investigate the " +
        "client Pay gate.",
        {orderId: pi.id, listingId: listingId || null});
  }

  // Capture the destination-charge transferId so charge.dispute.
  // funds_withdrawn can reverse it without a round-trip back to Stripe.
  // 2026-10-24: PI payloads on the pinned API version carry `latest_charge`
  // (an id), not `charges.data[]` — lib/disputeReversal.resolveCharge handles
  // both shapes and fetches the Charge when only the id is present.
  let transferId = null;
  // Card fingerprint — Stripe's stable per-card hash, used by banEvasion.js
  // to detect a banned user re-attempting checkout with the same card.
  let cardFingerprint = null;
  try {
    const ch = await disputeReversal.resolveCharge(pi, stripeClient);
    transferId = disputeReversal.transferIdFromCharge(ch);
    cardFingerprint = disputeReversal.cardFingerprintFromCharge(ch);
    if (!transferId) {
      logger.warn(`handlePaymentSucceeded: no transferId resolved for ${pi.id} ` +
        `(latest_charge=${pi.latest_charge ? "present" : "absent"})`);
    }
  } catch (e) {
    logger.warn(`handlePaymentSucceeded: charge resolve failed for ${pi.id}: ${e.message}`);
  }

  const orderRef = db.collection("orders").doc(pi.id);
  const listingRef = listingId
    ? db.collection("listings").doc(listingId)
    : null;

  // alreadyProcessed flag lets us skip the priceHistory + globalStats
  // rollups below when the order doc already existed — without this,
  // a webhook redelivery would double-count GMV on the homepage and
  // append a duplicate sale to the model's sparkline.
  let alreadyProcessed = false;
  let orphaned = false; // paid for a listing that no longer exists
  const orphanRef = db.collection("orphanPayments").doc(pi.id);

  await db.runTransaction(async (tx) => {
    alreadyProcessed = false;
    orphaned = false;
    const [existingOrder, listingSnap, holdSnap] = await Promise.all([
      tx.get(orderRef),
      listingRef ? tx.get(listingRef) : Promise.resolve(null),
      listingRef ? tx.get(HOLD_DOC.ref(db, listingId)) : Promise.resolve(null),
    ]);

    if (existingOrder.exists) {
      logger.info(`Order ${pi.id} already processed, skipping`);
      alreadyProcessed = true;
      return;
    }

    if (listingSnap && listingSnap.exists) VAULT.assertOpen(listingSnap.data());

    // Nothing to sell: no order (so no "you sold it" email), just a record
    // and, right after this transaction, a full refund.
    if (listingRef && require("./lib/paidListing").isMissingListing(listingSnap)) {
      const prior = await tx.get(orphanRef);
      if (prior.exists && prior.data().status === "refunded") {
        alreadyProcessed = true; // redelivery; refunded once already
        return;
      }
      orphaned = true;
      tx.set(orphanRef, {
        paymentIntentId: pi.id,
        listingId,
        buyerId: buyerId || null,
        sellerId: sellerId || null,
        amountCents: pi.amount,
        currency: pi.currency || null,
        livemode: pi.livemode === true,
        status: "refund_pending",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
      return;
    }

    tx.set(orderRef, {
      paymentIntentId: pi.id,
      listingId: listingId || null,
      buyerId: buyerId || null,
      sellerId: sellerId || null,
      amountCents: pi.amount,
      amount: pi.amount / 100,
      currency: pi.currency,
      quantity: orderQty,
      // Structure 2 split: amountCents is what the buyer paid (item +
      // shipping); itemCents/shippingCents break it down. sellerPayoutCents
      // stays item − fee — the buyer's shipping never touches the payout.
      itemCents: orderItemCents,
      shippingCents: orderShippingCents,
      shippingMethod: shippingMethod || "legacy",
      // 2026-11-21: shippingCents = carrier + protection. The split and
      // the quoted box drive the receipt breakdown and the label (same
      // box, insured at insuredValueCents). Absent on older PIs.
      ...(shippingCarrierCents !== undefined ? {
        shippingCarrierCents: Number(shippingCarrierCents) || 0,
        shippingProtectionCents: Number(shippingProtectionCents) || 0,
        insuredValueCents: Number(insuredValueCents) || 0,
      } : {}),
      ...(shippingParcelKey ? {shippingParcelKey: String(shippingParcelKey)} : {}),
      unitPriceCents: Number(unitPriceCents) || orderItemCents,
      platformFeeCents: Number(platformFeeCents) || 0,
      sellerPayoutCents: Number(sellerPayoutCents) || 0,
      transferId: transferId || null,
      // Buyer's shipping destination from Stripe AddressElement.
      // Without this the seller has no way to know where to ship —
      // previously the field was never written and the Sold-tab Ship-To
      // column always rendered "—". (Launch blocker fix.)
      shipping: pi.shipping || null,
      receiptEmail: pi.receipt_email || null,
      // r421: guests — the address every order email goes to until the
      // claim link moves the order onto a real account.
      ...(isGuestOrder ? {
        guestCheckout: true,
        buyerEmail: String(guestBuyerEmail || pi.receipt_email || "").toLowerCase() || null,
        buyerAge18: true,
      } : {}),
      // 2026-12-19: "By paying, you confirm you're 18 or older and agree to
      // the Terms" — the wording shown and when. Guests: the Pay tap (PI
      // created then). Signed-in: the PI exists earlier, so the payment time.
      ...(require("./lib/walletQuote").ageVersion(ageConfirmVersion) ? {buyerAgeConfirm: {
        version: ageConfirmVersion, text: require("./lib/walletQuote").AGE_TEXT[ageConfirmVersion],
        at: ageConfirmAt && !isNaN(Date.parse(ageConfirmAt)) ? admin.firestore.Timestamp.fromDate(new Date(ageConfirmAt)) :
          admin.firestore.FieldValue.serverTimestamp(),
        how: ageConfirmAt ? "pay_tap" : "payment_succeeded",
      }} : {}),
      // Meta CAPI (2026-10-29): Stripe mode of the PaymentIntent. The live
      // webhook secret already rejects test-mode events, but the Purchase
      // trigger refuses anything not explicitly live as a second lock.
      livemode: pi.livemode === true,
      status: "paid",
      fulfillmentStatus: "awaiting_seller_shipment",
      // r294 — Meta CAPI match keys, carried from checkout via PI metadata.
      // capiPurchaseOnOrderCreated reads these; without at least one of them
      // it skips rather than send an unmatchable event. Nulls, not undefined,
      // so the field shape is stable for the trigger.
      ...require("./lib/capiCarry").orderCapiFields(pi.metadata),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    if (listingSnap && listingSnap.exists) {
      const listing = listingSnap.data();
      // Counters, and the one status rule: a payment never puts a listing
      // back on sale (an admin takedown stays removed). See lib/paidListing.
      const next = require("./lib/paidListing").afterSale(listing, orderQty);
      // This buyer's hold ends; other buyers' holds on other units stay.
      const holds = HOLD_DOC.read(holdSnap, listing);
      const payer = HOLD_DOC.ownerOf(holds, pi.id);
      if (payer) delete holds[payer];
      tx.update(listingRef, {
        status: next.status,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        quantitySold: next.quantitySold,
        quantityReserved: next.quantityReserved,
        ...(next.fullySold ? {
          // Buyer and order ids are never written here: listings are public,
          // and orders/{id} already has both (2026-12-15).
          soldAt: admin.firestore.FieldValue.serverTimestamp(),
        } : {}),
        pendingBuyer: admin.firestore.FieldValue.delete(),
        ...(Object.keys(holds).length && !next.fullySold ? {} : {pendingUntil: admin.firestore.FieldValue.delete()}),
        pendingPaymentIntentId: admin.firestore.FieldValue.delete(),
      });
      HOLD_DOC.write(tx, HOLD_DOC.ref(db, listingId), next.fullySold ? {} : holds, admin.firestore.FieldValue);
    }
  });

  if (orphaned) {
    await refundOrphanPayment(pi, stripeClient, orphanRef);
    return;
  }

  // The seller's public sold count: recounted from orders, so a redelivery is
  // harmless (and repairs a count that failed the first time).
  await require("./lib/sellerSales").recountQuietly(db, sellerId, logger);

  // Early-out on redelivery so we never double-count rollups.
  if (alreadyProcessed) return;

  // Offer-priced checkout: stamp the offer fulfilled so it can't be
  // reused for a second discounted purchase. createPaymentIntent already
  // refuses an offer carrying fulfilledOrderId; this closes the loop on
  // success. Best-effort — the order is already committed, and for the
  // common single-unit listing the sold/pending guard is the hard stop.
  if (offerId) {
    try {
      await db.collection("offers").doc(offerId).set({
        fulfilledOrderId: pi.id,
        status: "fulfilled",
        fulfilledAt: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
    } catch (offerErr) {
      logger.warn(
          `handlePaymentSucceeded: offer ${offerId} fulfill-stamp failed`,
          offerErr);
    }
  }

  // After the order/listing transaction commits, append the sale to
  // the public priceHistory document for this model so the detail
  // sparkline can render. Best-effort, non-fatal.
  try {
    if (listingRef) {
      const lsnap = await listingRef.get();
      if (lsnap.exists) {
        const ld = lsnap.data();
        const model = `${ld.brand || ""} ${ld.title || ""}`.trim();
        if (model) {
          const slug = model
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .slice(0, 80);
          const histRef = db.collection("priceHistory").doc(slug);
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(histRef);
            const sales = (snap.exists ? snap.data().sales || [] : []).slice(-119);
            // Item-only — a $58 bag shipping charge is not a sale price.
            sales.push({t: Date.now(), priceCents: orderItemCents});
            tx.set(
              histRef,
              {model, sales, updatedAt: admin.firestore.FieldValue.serverTimestamp()},
              {merge: true}
            );
          });
        }
      }
    }
  } catch (err) {
    logger.warn("priceHistory rollup failed:", err.message);
  }

  // Denormalized homepage stats — `globalStats/all` is a single doc the
  // homepage reads with one getDoc() instead of scanning priceHistory.
  // Atomic increment so concurrent webhook deliveries don't lose writes.
  // Best-effort, non-fatal: a failure here can't block order recording.
  try {
    await db.collection("globalStats").doc("all").set(
      {
        // Item-only GMV — buyer-paid shipping (Structure 2) is pass-through
        // label funding, not merchandise volume.
        totalGmvCents: admin.firestore.FieldValue.increment(orderItemCents),
        totalSold: admin.firestore.FieldValue.increment(1),
        lastSaleAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      {merge: true}
    );
  } catch (err) {
    logger.warn("globalStats bump failed:", err.message);
  }

  // Analytics: priority event #8 — `purchase_completed`. Server-side
  // ONLY (the canonical source of revenue truth is the Stripe webhook;
  // the client-side `payment_authorized` fire — not in scope — would
  // double-count). Attributed to the buyer's UID so the funnel
  // (checkout_started → purchase_completed) connects cleanly on the
  // buyer profile. Webhook-replay safety: this only runs past the
  // `alreadyProcessed` guard above, so PostHog never sees duplicates
  // even when Stripe redelivers the same event.
  captureServerEvent({
    userId: buyerId || null,
    event: "purchase_completed",
    props: {
      orderId: pi.id,
      paymentIntentId: pi.id,
      listingId: listingId || null,
      buyerId: buyerId || null,
      sellerId: sellerId || null,
      amountCents: pi.amount,
      itemCents: orderItemCents,
      shippingCents: orderShippingCents,
      currency: pi.currency,
      qty: orderQty,
      unitPriceCents: Number(unitPriceCents) || orderItemCents,
      platformFeeCents: Number(platformFeeCents) || 0,
      sellerPayoutCents: Number(sellerPayoutCents) || 0,
    },
  });

  // ── Ban-evasion: post-charge card-fingerprint cross-reference ──
  // Now that the charge succeeded we have Stripe's stable card
  // fingerprint. Persist it on the same hour-bucketed signal doc the
  // pre-charge IP capture wrote (or create a new one if the IP capture
  // missed). Then ask banEvasion.js whether any prior signal with the
  // same card-fingerprint belongs to a banned user. If so, retroactively
  // ban the new account — the order itself completes (the refund flow
  // exists to make the buyer whole if support intervenes) but the new
  // account can't make future purchases. Best-effort, never throws.
  if (buyerId && cardFingerprint) {
    try {
      await captureFraudSignal({uid: buyerId, cardFingerprint});
      const cardCheck = await checkFingerprintAgainstBanned({cardFingerprint});
      if (cardCheck.banned && cardCheck.matchedUid !== buyerId) {
        logger.warn(
            "handlePaymentSucceeded: card-fingerprint-match ban — " +
            `new uid ${buyerId} shares card ${cardFingerprint.slice(0, 6)}… ` +
            `with banned uid ${cardCheck.matchedUid}; flagging order ${pi.id}`,
        );
        await flagUserBanned({
          uid: buyerId,
          reason: "card-fingerprint-match-ban-evasion",
          matchedUid: cardCheck.matchedUid,
          matchedField: cardCheck.matchedField,
        });
        // Flag the order so admin / support can prioritize refunding it.
        try {
          await db.collection("orders").doc(pi.id).set({
            fraudFlag: "ban-evasion-card-match",
            fraudMatchedUid: cardCheck.matchedUid,
            fraudFlaggedAt: admin.firestore.FieldValue.serverTimestamp(),
          }, {merge: true});
        } catch (flagErr) {
          logger.warn(
              "handlePaymentSucceeded: order fraud-flag failed",
              flagErr.message);
        }
      }
    } catch (err) {
      logger.warn(
          "handlePaymentSucceeded: ban-evasion post-charge check failed",
          err.message);
    }
  }

  logger.info(`Order ${pi.id} recorded for listing ${listingId}`);
}

/**
 * A payment succeeded for a listing that no longer exists: refund it in full
 * (same parameters as refundOrder), record it and alert the founder. A failed
 * refund throws a transient error, so Stripe redelivers and it is tried again;
 * the idempotency key keeps it to one refund.
 */
async function refundOrphanPayment(pi, stripeClient, orphanRef) {
  const info = {paymentIntentId: pi.id, listingId: (pi.metadata || {}).listingId || null, amountCents: pi.amount};
  let refund;
  try {
    refund = await stripeClient.refunds.create({
      payment_intent: pi.id,
      reason: "requested_by_customer",
      refund_application_fee: true,
      reverse_transfer: true,
    }, {idempotencyKey: `orphan_refund_${pi.id}`});
  } catch (e) {
    if (!(e && e.code === "charge_already_refunded")) {
      logger.error("orphan payment: refund FAILED", {...info, error: String(e && e.message || e)});
      await orphanRef.set({status: "refund_failed", error: String(e && e.message || e),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()}, {merge: true});
      await opsAlert("critical",
          `Payment ${pi.id} is for a listing that no longer exists and the automatic refund FAILED. ` +
          "Stripe will retry; refund it by hand if this repeats.", info);
      const err = new Error("orphan refund failed");
      err.transient = true;
      throw err;
    }
  }
  await orphanRef.set({status: "refunded", refundId: (refund && refund.id) || null,
    refundedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()}, {merge: true});
  logger.error("orphan payment refunded", info);
  await opsAlert("critical",
      `Payment ${pi.id} ($${(pi.amount / 100).toFixed(2)}) was for a listing that no longer exists. ` +
      "It was refunded automatically and no order was created.", info);
}

async function releaseListingOnFailure(pi) {
  const db = admin.firestore();
  const {listingId, quantity} = pi.metadata || {};
  if (!listingId) return;
  const releasedQty = Math.max(1, parseInt(quantity || "1", 10));

  const listingRef = db.collection("listings").doc(listingId);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(listingRef);
    if (!snap.exists) return;
    const listing = snap.data();
    VAULT.assertOpen(listing);
    const holdRef = HOLD_DOC.ref(db, listingId);
    const holds = HOLD_DOC.read(await tx.get(holdRef), listing);
    const owner = HOLD_DOC.ownerOf(holds, pi.id);
    // Cancelled because its buyer reopened checkout: the units are still theirs.
    if (Object.values(holds).some((h) => h.replacing === pi.id)) return;

    const matchesThisPI = !!owner;
    if (owner) delete holds[owner];
    const others = Object.keys(holds).length > 0;
    const isPending = listing.status === "pending";
    // We decrement quantityReserved whenever this PI matches even on
    // multi-stock listings that stayed `active` — otherwise concurrent
    // buyers would see stale reservation counts. Clamp at 0 so a
    // double-fired failure event can't drag it negative.
    const curReserved = Math.max(
        0, Number(listing.quantityReserved || 0));
    const nextReserved = Math.max(0, curReserved - releasedQty);

    if (matchesThisPI) HOLD_DOC.write(tx, holdRef, holds, admin.firestore.FieldValue);
    if (isPending && matchesThisPI) {
      tx.update(listingRef, {
        status: "active",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        quantityReserved: nextReserved,
        pendingBuyer: admin.firestore.FieldValue.delete(),
        ...(others ? {} : {pendingUntil: admin.firestore.FieldValue.delete()}),
        pendingPaymentIntentId: admin.firestore.FieldValue.delete(),
      });
      logger.info(`Released listing ${listingId} after PI ${pi.id} failed`);
    } else if (matchesThisPI) {
      // Multi-stock listing stayed active — just unwind the reservation.
      tx.update(listingRef, {
        quantityReserved: nextReserved,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        pendingBuyer: admin.firestore.FieldValue.delete(),
        ...(others ? {} : {pendingUntil: admin.firestore.FieldValue.delete()}),
        pendingPaymentIntentId: admin.firestore.FieldValue.delete(),
      });
    } else if (curReserved > 0 && !others) {
      // Stale reservation cleanup edge-case: no PI pointer but reserved
      // count > 0. Best-effort decrement so we don't leak units.
      tx.update(listingRef, {
        quantityReserved: nextReserved,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
  });
  // The "still settling" placeholder is done; deleteListing reads it.
  await db.collection("pendingOrders").doc(pi.id).delete()
      .catch((e) => logger.warn("pendingOrders cleanup failed", {pi: pi.id, error: String(e && e.message || e)}));
}

// ─────────────────────────────────────────────────────────────
// expireListings (scheduled, daily 03:00 America/Chicago)
//   Tops up 60-day expiries from older app builds to 6 months from
//   creation, then flips active listings whose expiresAt < now to
//   status='expired'. Sellers can renew from their dashboard.
// ─────────────────────────────────────────────────────────────
const LISTING_LIFETIME_DAYS = 182;
const LISTING_TOPUP_AHEAD_DAYS = 3;
exports.expireListings = onSchedule(
  {
    schedule: "every day 03:00",
    timeZone: "America/Chicago",
    // Batch can read up to 500 listings + write them — give it room.
    memory: "512MiB",
    timeoutSeconds: 300,
  },
  async () => {
    const db = admin.firestore();
    const now = admin.firestore.Timestamp.now();
    // Listings live 6 months from creation (founder, 2026-11-11; was 60
    // days). Older app builds still write a 60-day expiresAt, so first top
    // up any active listing due within LISTING_TOPUP_AHEAD_DAYS whose
    // 6-month mark is later. Done ahead of time because the seller
    // dashboard treats a past expiresAt as expired before this job runs.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const soon = admin.firestore.Timestamp.fromMillis(
        now.toMillis() + LISTING_TOPUP_AHEAD_DAYS * DAY_MS);
    const due = await db
      .collection("listings")
      .where("status", "==", "active")
      .where("expiresAt", "<", soon)
      .limit(500)
      .get();
    let toppedUp = 0;
    if (!due.empty) {
      const topUp = db.batch();
      due.docs.forEach((d) => {
        const created = d.get("createdAt");
        const exp = d.get("expiresAt");
        if (!created || !created.toMillis || !exp || !exp.toMillis) return;
        const sixMonths = created.toMillis() + LISTING_LIFETIME_DAYS * DAY_MS;
        if (sixMonths > exp.toMillis() && sixMonths > now.toMillis()) {
          topUp.update(d.ref, {
            expiresAt: admin.firestore.Timestamp.fromMillis(sixMonths),
          });
          toppedUp++;
        }
      });
      if (toppedUp) await topUp.commit();
    }
    if (toppedUp) logger.info(`expireListings: extended ${toppedUp} listing(s) to 6 months`);
    const snap = await db
      .collection("listings")
      .where("status", "==", "active")
      .where("expiresAt", "<", now)
      .limit(500)
      .get();
    if (snap.empty) {
      logger.info("expireListings: nothing to expire");
      return;
    }
    const batch = db.batch();
    snap.docs.forEach((d) => {
      batch.update(d.ref, {
        status: "expired",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        expiredAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });
    await batch.commit();
    logger.info(`expireListings: flipped ${snap.size} listing(s) to expired`);
  }
);

// ─────────────────────────────────────────────────────────────
// moderateImage (callable, STUB)
//   Wraps Google Cloud Vision SafeSearch. Returns {safe: true|false}
//   so the client can refuse to attach a flagged image.
//
// To activate:
//   1. gcloud services enable vision.googleapis.com --project teebox-market
//   2. cd functions && npm install @google-cloud/vision
//   3. Uncomment the import + the body below.
//   4. Redeploy.
// ─────────────────────────────────────────────────────────────
exports.moderateImage = onCall({...USER_CALLABLE, memory: "512MiB"}, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in");
  }
  // const { ImageAnnotatorClient } = require("@google-cloud/vision");
  // const client = new ImageAnnotatorClient();
  // const url = request.data && request.data.url;
  // if (!url || typeof url !== "string") {
  //   throw new HttpsError("invalid-argument", "url required");
  // }
  // const [result] = await client.safeSearchDetection(url);
  // const ss = result.safeSearchAnnotation || {};
  // const bad = ["LIKELY", "VERY_LIKELY"];
  // const safe = !(bad.includes(ss.adult) || bad.includes(ss.violence) ||
  //                bad.includes(ss.racy)  || bad.includes(ss.medical));
  // return { safe, signals: ss };
  return {safe: true, stub: true};
});

// ─────────────────────────────────────────────────────────────
// notifyOnNewMessage (Firestore trigger, STUB)
//   Sends a transactional email to the recipient on every new
//   /conversations/{cid}/messages/{mid} create.
//
// To activate:
//   1. Sign up for Resend (https://resend.com), grab an API key.
//   2. firebase functions:secrets:set RESEND_API_KEY  (paste key)
//   3. cd functions && npm install resend
//   4. Uncomment the import + body and add `secrets: [RESEND_KEY]`
//      to the export options.
//   5. Redeploy.
// ─────────────────────────────────────────────────────────────
// const {onDocumentCreated} = require("firebase-functions/v2/firestore");
// const RESEND_KEY = defineSecret("RESEND_API_KEY");
//
// exports.notifyOnNewMessage = onDocumentCreated(
//   { document: "conversations/{cid}/messages/{mid}", secrets: [RESEND_KEY] },
//   async (event) => {
//     const msg = event.data.data();
//     const conv = (await admin.firestore()
//       .doc(`conversations/${event.params.cid}`).get()).data();
//     const recipientUid = conv.participants.find(p => p !== msg.senderId);
//     if (!recipientUid) return;
//     const recipient = await admin.auth().getUser(recipientUid);
//     if (!recipient.email) return;  // phone-only accounts have no email
//     const { Resend } = require("resend");
//     const resend = new Resend(RESEND_KEY.value());
//     await resend.emails.send({
//       from: "TeeBox <noreply@mail.teeboxmarket.com>",
//       to: recipient.email,
//       subject: "New message about " + (conv.listingTitle || "your listing"),
//       text: msg.text.slice(0, 500) + "\n\nReply at https://teeboxmarket.com",
//     });
//   }
// );

// ─────────────────────────────────────────────────────────────
// emailVerifiedLive(request)
//   ID-token email_verified claims are minted at sign-in and stay
//   stale for up to an hour after the user clicks the verify link —
//   the account flips instantly but the cached token doesn't. Gates
//   that trust the claim alone reject freshly-verified users
//   (2026-08-05: cost a seller his first listing — three dead-end
//   400s minutes after he verified). Fast path is the claim; on a
//   false claim, confirm against the live Auth record before
//   rejecting. The extra lookup only runs on the rare stale path.
// ─────────────────────────────────────────────────────────────
async function emailVerifiedLive(request) {
  const tok = (request.auth && request.auth.token) || {};
  if (tok.email_verified === true) return true;
  try {
    const live = await admin.auth().getUser(request.auth.uid);
    return live.emailVerified === true;
  } catch (_e) {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────
// requestSellerVerification (callable)
//   Client can't set sellerVerified=true on its own user doc
//   (Firestore rules block the field). This function is the only
//   way the flag gets flipped. Right now the gate is "agreed to
//   the terms of service"; swap the placeholder logic for real
//   KYC (ID check, bank-account verification) when ready.
// ─────────────────────────────────────────────────────────────
exports.requestSellerVerification = onCall(USER_CALLABLE, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in");
  }
  // Email verification no longer gates seller onboarding (founder ruling
  // 2026-09-13). The real identity gate is Stripe Connect KYC — required to
  // list via the stripeChargesEnabled rule — which is far stronger than an
  // email click. This unblocks the ~41% of signups (comcast/yahoo/aol/…)
  // whose verification mail never lands. Email verification is now
  // notifications-only, never a wall in front of selling.
  const uid = request.auth.uid;
  const phone = request.auth.token.phone_number || null;
  const data = request.data || {};

  if (data.termsAgreed !== true) {
    throw new HttpsError(
      "failed-precondition",
      "You must agree to the Seller Terms of Service"
    );
  }

  const db = admin.firestore();
  await db.doc(`users/${uid}`).set(
    {
      phone,
      sellerVerified: true,
      sellerVerifiedAt: admin.firestore.FieldValue.serverTimestamp(),
      termsAgreed: true,
      termsAgreedAt: admin.firestore.FieldValue.serverTimestamp(),
      // 18+ to sell (2026-11-03). Optional here so shipped iOS builds
      // without the checkbox can still list; createStripeOnboardingLink
      // enforces it before any Stripe step.
      ...(data.age18 === true ? {
        sellerAge18At: admin.firestore.FieldValue.serverTimestamp(),
      } : {}),
    },
    {merge: true}
  );

  // NOTE: this used to revokeRefreshTokens(uid) "so the seller-verified
  // state propagates" — but sellerVerified was never a token claim: the
  // listing-create rule and every callable gate read the users doc, which
  // the write above updates instantly. The revoke's only real effect was
  // forcing a surprise re-auth within an hour of becoming a seller
  // (removed 2026-08-05).

  return {verified: true};
});

// ─────────────────────────────────────────────────────────────
// deleteUserAccount (callable)
//   Apple guideline 5.1.1(vi) — apps that allow account creation
//   must offer an in-app account-deletion path. This function:
//     1. Marks the seller's listings as removed (preserves
//        order/dispute history for the other party)
//     2. Anonymizes the public profile and private user doc
//     3. Deletes the Firebase Auth record so the phone number is
//        freed and the user is signed out everywhere
//   Uses the admin SDK so it bypasses Firestore rules and works
//   without a recent re-authentication on the client.
// ─────────────────────────────────────────────────────────────
exports.deleteUserAccount = onCall({
  ...USER_CALLABLE,
  timeoutSeconds: 300,
  secrets: [stripeSecret],
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in");
  }
  const uid = request.auth.uid;
  const db = admin.firestore();
  const now = admin.firestore.FieldValue.serverTimestamp();

  // ── 0. Shopify sync (feat/shopify-sync only, 2026-12-05; NOT on main):
  // disconnect every Shopify shop on this account BEFORE the listings step,
  // so sync stops writing at once. A queued job (run by the Shopify revoke
  // worker, which holds the token key) then deletes our webhooks at Shopify,
  // uninstalls the app (revokes the token) and deletes every stored token and
  // connection document. Best-effort: never blocks the account deletion.
  try {
    const shops = await require("./lib/shopify/accountDeletion").queueAccountDeletion({
      db, now: () => Date.now(),
      serverNow: () => admin.firestore.FieldValue.serverTimestamp(),
    }, uid);
    if (shops.length) {
      logger.info(`deleteUserAccount: Shopify disconnect queued (${shops.length})`);
    }
  } catch (e) {
    logger.warn(`deleteUserAccount: Shopify disconnect failed: ${e.message}`);
    await opsAlert("warn", "deleteUserAccount: Shopify disconnect failed",
        {uid, error: String(e && e.message || e).slice(0, 200)});
  }

  // ── 1. Mark all the seller's listings as removed. Page through with
  // a cursor so we don't silently truncate at 400 like the old code did
  // — power sellers can have hundreds of listings.
  const LISTINGS_PAGE = 400;
  let listingsCursor = null;
  let listingsTouched = 0;
  while (true) {
    let q = db.collection("listings")
      .where("sellerId", "==", uid)
      .orderBy("__name__")
      .limit(LISTINGS_PAGE);
    if (listingsCursor) q = q.startAfter(listingsCursor);
    const snap = await q.get();
    if (snap.empty) break;
    const gone = {status: "removed", removedAt: now, removedReason: "seller_account_deleted"};
    const batch = db.batch();
    snap.forEach((doc) => {
      // Already private: the placeholder says nothing, the record is marked below.
      if (!VAULT.isPlaceholder(doc.data())) batch.update(doc.ref, gone);
    });
    await batch.commit();
    await VAULT.closeMany(db, snap.docs.map((d) => d.id));
    listingsTouched += snap.size;
    if (snap.size < LISTINGS_PAGE) break;
    listingsCursor = snap.docs[snap.docs.length - 1];
  }
  for (let after = null; ;) {
    let q = db.collection(VAULT.VAULT).where("sellerId", "==", uid).orderBy("__name__").limit(LISTINGS_PAGE);
    if (after) q = q.startAfter(after);
    const snap = await q.get();
    const batch = db.batch();
    snap.forEach((d) => {
      batch.update(d.ref, {status: "removed", removedAt: now, removedReason: "seller_account_deleted"});
    });
    if (!snap.empty) await batch.commit();
    if (snap.size < LISTINGS_PAGE) break;
    after = snap.docs[snap.docs.length - 1];
  }

  // ── 2. Recursively delete user-owned subcollections. These hold PII
  // (saved searches, FCM tokens, watchlist, notifications, rate limits)
  // that we shouldn't keep around after a deletion request.
  const deleteSubcollection = async (path) => {
    const PAGE = 500;
    while (true) {
      const snap = await db.collection(path).limit(PAGE).get();
      if (snap.empty) return;
      const batch = db.batch();
      snap.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      if (snap.size < PAGE) return;
    }
  };
  const subcollections = [
    "watchlist",
    "savedSearches",
    "fcmTokens",
    "notifications",
    "rateLimits",
  ];
  for (const sub of subcollections) {
    try {
      await deleteSubcollection(`users/${uid}/${sub}`);
    } catch (e) {
      logger.warn(`deleteUserAccount: ${sub} sweep failed: ${e.message}`);
    }
  }

  // ── 3. Storage prefixes — wipe listing photos + avatars for this UID.
  // Stripping these lets us free bucket cost and honor the data-deletion
  // request. We don't fail-stop on bucket errors (e.g. wrong project) —
  // the auth deletion below is the user-visible "done" signal.
  try {
    const bucket = admin.storage().bucket();
    await bucket.deleteFiles({prefix: `listings/${uid}/`})
        .catch((e) => logger.warn(`listings/${uid}/ wipe failed`, e.message));
    await bucket.deleteFiles({prefix: `avatars/${uid}/`})
        .catch((e) => logger.warn(`avatars/${uid}/ wipe failed`, e.message));
  } catch (e) {
    logger.warn(`deleteUserAccount: Storage sweep failed: ${e.message}`);
  }

  // ── 4. Pull the user doc so we can grab Stripe ids before clearing.
  let userSnap;
  try {
    userSnap = await db.doc(`users/${uid}`).get();
  } catch (_e) { userSnap = null; }
  const userData = (userSnap && userSnap.exists) ? userSnap.data() : {};

  // ── 5. Stripe customer + subscription teardown. Best-effort: Stripe
  // refuses to delete accounts with balance/dispute history, and we
  // don't want that to block the user's account deletion request.
  if (userData.stripeCustomerId) {
    try {
      const stripeClient = stripe(stripeSecret.value());
      // Cancel any active subscriptions first — `customers.del` returns
      // success even if subs are still active, but they keep billing,
      // which we never want.
      try {
        const subs = await stripeClient.subscriptions.list({
          customer: userData.stripeCustomerId,
          status: "all",
          limit: 20,
        });
        for (const s of (subs.data || [])) {
          if (s.status === "active" || s.status === "trialing" ||
              s.status === "past_due" || s.status === "unpaid") {
            await stripeClient.subscriptions.cancel(s.id)
                .catch((e) => logger.warn(
                    `subs.cancel ${s.id} failed`, e.message));
          }
        }
      } catch (e) {
        logger.warn(
            `deleteUserAccount: subs.list failed: ${e.message}`);
      }
      await stripeClient.customers.del(userData.stripeCustomerId)
          .catch((e) => logger.warn(
              `customers.del ${userData.stripeCustomerId} failed`,
              e.message));
    } catch (e) {
      logger.warn(`deleteUserAccount: Stripe customer teardown ${e.message}`);
    }
  }

  if (userData.stripeAccountId) {
    try {
      const stripeClient = stripe(stripeSecret.value());
      await stripeClient.accounts.del(userData.stripeAccountId)
          .catch((e) => logger.warn(
              `accounts.del ${userData.stripeAccountId} failed`,
              e.message));
    } catch (e) {
      logger.warn(`deleteUserAccount: Stripe account teardown ${e.message}`);
    }
  }

  // ── 6. Anonymize the public profile. We keep the doc rather than
  // deleting it so order/dispute history rendered on the other party's
  // side still resolves (the listing renders "Deleted user").
  // NOTE: Skipping message anonymization (would damage marketplace
  // trust + delete legitimate conversation history). Display name is
  // shown as "Deleted user" anywhere their handle would normally appear.
  await db.doc(`profiles/${uid}`).set({
    displayName: "Deleted user",
    bio: "",
    location: "",
    handicap: null,
    avatarUrl: null,
    deleted: true,
    deletedAt: now,
    // 2026-11-30: a deleted account can't take payment; public flag off.
    chargesReady: false,
  }, {merge: true});

  // ── 7. Clear the private user doc. We zero out Stripe references and
  // tier as well as the existing fields so a future Auth-record re-use
  // (same uid in a new sign-up) can't inherit stale Connect/customer
  // state from the deleted account.
  await db.doc(`users/${uid}`).set({
    phone: null,
    displayName: "Deleted user",
    deleted: true,
    deletedAt: now,
    sellerVerified: false,
    stripeCustomerId: admin.firestore.FieldValue.delete(),
    stripeAccountId: admin.firestore.FieldValue.delete(),
    stripeChargesEnabled: false,
    stripePayoutsEnabled: false,
    stripeDetailsSubmitted: false,
    tier: "free",
    watchlist: admin.firestore.FieldValue.delete(),
    blocked: admin.firestore.FieldValue.delete(),
  }, {merge: true});

  // ── 8. Finally delete the Auth record. This frees the phone number
  // and signs the user out everywhere.
  try {
    await admin.auth().deleteUser(uid);
  } catch (err) {
    logger.warn(`Auth delete failed for ${uid}: ${err.message}`);
    throw new HttpsError("internal", "Could not finalize account deletion");
  }

  logger.info(
    `User account ${uid} deleted at user request ` +
    `(listings=${listingsTouched})`);
  return {deleted: true, listingsRemoved: listingsTouched};
});

// ─────────────────────────────────────────────────────────────
// exchangeIdTokenForCustomToken
//   Bridges native iOS OAuth (Google / Apple via the Capacitor
//   @capacitor-firebase/authentication plugin) to the Firebase JS
//   SDK auth instance running inside the WKWebView.
//
//   Why we don't just call signInWithCredential() on the client:
//   on iOS WKWebView the JS-SDK's signInWithCredential() path hangs
//   indefinitely at the identitytoolkit accounts:signInWithIdp call
//   (confirmed at G5/A5 across Builds 40-45 even after switching
//   to inMemoryPersistence). signInWithCustomToken() uses a different
//   identitytoolkit endpoint (accounts:signInWithCustomToken) which
//   does NOT hang in WKWebView. So we mint a custom token server-side
//   and the client signs in with that.
//
//   Inputs (callable):
//     { idToken, providerId, rawNonce? }
//       providerId: 'google.com' | 'apple.com'
//       rawNonce:   required for Apple (the un-hashed nonce that the
//                   plugin generated; Apple's id_token includes the
//                   SHA-256 hash of it in the `nonce` claim)
//
//   Verification:
//     - Google: google-auth-library.OAuth2Client.verifyIdToken with
//       the iOS OAuth client_id as audience.
//     - Apple: fetch JWKS from https://appleid.apple.com/auth/keys,
//       jwt-verify with issuer = https://appleid.apple.com and
//       audience = the iOS bundle ID (com.teeboxmarket.app). If
//       rawNonce is provided, also confirm sha256(rawNonce) == nonce.
//
//   Then look up (or create) a Firebase Auth user keyed off the
//   verified email + provider sub, and mint a custom token.
//
//   Rate limit: 20 exchanges/min/sub (per OAuth subject id) — generous
//   enough that retries on flaky networks don't trip it, but tight
//   enough that a stolen idToken can't be replayed thousands of times.
// ─────────────────────────────────────────────────────────────

// iOS GoogleSignIn client ID (from ios/App/App/GoogleService-Info.plist).
// Tokens minted by the Capacitor plugin's native Google flow have this
// value in `aud`. Hard-coded rather than secret — these are public
// identifiers, like the firebaseConfig in index.html.
const IOS_GOOGLE_CLIENT_ID =
    "982122063122-1pjjhvrnpcqhfvaumi9hlmvtsgnlm8kb.apps.googleusercontent.com";
// Web Auth client ID used by the Firebase JS SDK when running in a
// browser. Accept both audiences so the same Cloud Function can serve
// the (currently unused) web-side bridge if we ever need it.
const WEB_GOOGLE_CLIENT_ID =
    "982122063122-web.apps.googleusercontent.com"; // placeholder; web flow uses popup
// Apple audience = iOS bundle id.
const APPLE_BUNDLE_ID = "com.teeboxmarket.app";
// Lazy singletons — instantiated on first call so cold-start cost
// only hits the first auth attempt, not unrelated requests.
let _googleAuthClient = null;
let _appleJwks = null;

async function _verifyGoogleIdToken(idToken) {
  const {OAuth2Client} = require("google-auth-library");
  if (!_googleAuthClient) _googleAuthClient = new OAuth2Client();
  const ticket = await _googleAuthClient.verifyIdToken({
    idToken,
    audience: [IOS_GOOGLE_CLIENT_ID, WEB_GOOGLE_CLIENT_ID],
  });
  const payload = ticket.getPayload();
  if (!payload || !payload.sub) {
    throw new HttpsError("unauthenticated", "Google token has no sub");
  }
  return {
    sub: payload.sub,
    email: payload.email || null,
    emailVerified: payload.email_verified === true,
    name: payload.name || null,
  };
}

async function _verifyAppleIdToken(idToken, rawNonce) {
  const jose = require("jose");
  const crypto = require("crypto");
  if (!_appleJwks) {
    _appleJwks = jose.createRemoteJWKSet(
        new URL("https://appleid.apple.com/auth/keys"),
    );
  }
  const {payload} = await jose.jwtVerify(idToken, _appleJwks, {
    issuer: "https://appleid.apple.com",
    audience: APPLE_BUNDLE_ID,
  });
  if (!payload || !payload.sub) {
    throw new HttpsError("unauthenticated", "Apple token has no sub");
  }
  // Apple's `nonce` claim is SHA-256(rawNonce) base64url-encoded
  // (Firebase's plugin hashes it before passing to ASAuthorization).
  // Tightened: always verify when Apple included a nonce in the token,
  // even if the client didn't pass us a rawNonce. The previous gate
  // `rawNonce && payload.nonce` skipped the check whenever the client
  // omitted rawNonce, defeating Apple's replay protection.
  if (payload.nonce) {
    if (!rawNonce || typeof rawNonce !== "string") {
      throw new HttpsError(
        "unauthenticated",
        "Apple sign-in requires a rawNonce when the id_token has one.");
    }
    const hashed = crypto
        .createHash("sha256")
        .update(String(rawNonce))
        .digest("hex");
    // Apple may return either the hex hash or the base64url-encoded
    // hash depending on SDK version — accept both shapes.
    const hashedB64 = crypto
        .createHash("sha256")
        .update(String(rawNonce))
        .digest("base64")
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
    if (payload.nonce !== hashed && payload.nonce !== hashedB64) {
      logger.warn("Apple nonce mismatch", {
        claimed: payload.nonce,
        expectedHex: hashed,
      });
      throw new HttpsError("unauthenticated", "Apple nonce mismatch");
    }
  }
  return {
    sub: payload.sub,
    email: payload.email || null,
    emailVerified: payload.email_verified === true ||
        payload.email_verified === "true",
    name: null, // Apple only returns name on first sign-in via separate field
  };
}

// _findOrCreateUser REMOVED 2026-10-26 — replaced by lib/accountLinking.resolveFederatedSignIn
// (one person = one account: needs-link / relay-choice / link intents; see the lib header).

// ─────────────────────────────────────────────────────────────
// claimGuestOrder (r421 guest checkout)
//   The one-time link in a guest's order-confirmation email lands on
//   /?claim=<token>. Tapping it is the proof that the guest controls the
//   inbox, so ONLY here do we attach guest orders to an account:
//     - no account for that email → create one (email verified: the link
//       just proved it), attach, sign in.
//     - account exists → attach to it and sign in as it. Never before the
//       tap, never on the strength of a matching email alone.
//   Single-use (transaction). Expired/used links still attach when the
//   caller is ALREADY signed in with a verified account on that same email.
//   Returns a custom token so the web client can signInWithCustomToken.
// ─────────────────────────────────────────────────────────────
exports.claimGuestOrder = onCall(
    {...USER_CALLABLE},
    async (request) => {
      const G = require("./lib/guestCheckout");
      const db = admin.firestore();
      const ip = extractClientIp(request.rawRequest || {}) || "unknown";
      const rl = await G.guestRateLimit(db, admin.firestore.FieldValue,
          "ip:" + ip + ":claim", G.GUEST_LIMITS.ipClaim10m);
      if (!rl.ok) throw new HttpsError("resource-exhausted", "Too many attempts. Try again in a few minutes.");
      const docId = G.claimDocId(request.data && request.data.token);
      if (!docId) throw new HttpsError("invalid-argument", "This link isn't valid.");
      const ref = db.collection("guestClaims").doc(docId);

      // Single-use: mark used inside a transaction before doing anything.
      const claim = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const d = snap.exists ? snap.data() : null;
        const dec = G.claimDecision(d);
        if (dec.ok) tx.update(ref, {usedAt: admin.firestore.FieldValue.serverTimestamp()});
        return {d, dec};
      });
      const d = claim.d;
      if (!claim.dec.ok) {
        // Used/expired link: still fine for someone already signed in with a
        // VERIFIED account on that exact email (idempotent re-attach).
        const au = request.auth && request.auth.token;
        const sameSignedIn = d && au && au.email_verified === true &&
          G.normalizeEmail(au.email) === G.normalizeEmail(d.email);
        if (!sameSignedIn) {
          const msg = claim.dec.code === "not-found" || claim.dec.code === "invalid" ?
            "This link isn't valid." :
            "This link has already been used or has expired. Sign in with the email you checked out with to see your order.";
          throw new HttpsError("failed-precondition", msg, {code: claim.dec.code});
        }
      }
      const email = G.normalizeEmail(d.email);
      const guestId = d.guestBuyerId;

      // Find or create the account for this (now proven) email.
      let user = null;
      let isNewAccount = false;
      try {
        user = await admin.auth().getUserByEmail(email);
      } catch (e) {
        if (!(e && e.code === "auth/user-not-found")) throw e;
      }
      const firstOrder = d.orderId ? await db.collection("orders").doc(String(d.orderId)).get() : null;
      const shipName = firstOrder && firstOrder.exists && firstOrder.data().shipping && firstOrder.data().shipping.name;
      if (!user) {
        user = await admin.auth().createUser({
          email, emailVerified: true,
          ...(shipName ? {displayName: String(shipName).slice(0, 60)} : {}),
        });
        isNewAccount = true;
      } else {
        if (user.disabled) {
          throw new HttpsError("failed-precondition", "This account is disabled. Contact support@teeboxmarket.com.");
        }
        if (!user.emailVerified) await admin.auth().updateUser(user.uid, {emailVerified: true});
      }
      const uid = user.uid;

      // Attach every guest order placed with this email (the link proves the
      // inbox, and every one of them was confirmed to that inbox).
      const os = await db.collection("orders").where("buyerId", "==", guestId).get();
      const orderIds = [];
      let age18 = false;
      const batch = db.batch();
      os.docs.forEach((o) => {
        orderIds.push(o.id);
        if (o.data().buyerAge18) age18 = true;
        batch.update(o.ref, {
          buyerId: uid,
          claimedAt: admin.firestore.FieldValue.serverTimestamp(),
          claimedFromGuestId: guestId,
        });
      });
      batch.set(db.doc(`users/${uid}`), {
        ...(age18 ? {buyerAge18At: admin.firestore.FieldValue.serverTimestamp()} : {}),
        guestClaimedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
      batch.set(ref, {claimedUid: uid, claimedOrderIds: orderIds}, {merge: true});
      await batch.commit();

      // A ban the card-fingerprint check put on the guest id follows the person.
      try {
        const gSnap = await db.doc(`users/${guestId}`).get();
        if (gSnap.exists && gSnap.data().banned === true) {
          await flagUserBanned({uid, reason: "guest-claim-inherits-ban", matchedUid: guestId, matchedField: "guestBuyerId"});
        }
      } catch (e) {
        logger.warn("claimGuestOrder: ban carry-over check failed", e.message || e);
      }

      logger.info("claimGuestOrder: attached", {orders: orderIds.length, isNewAccount});
      const already = request.auth && request.auth.uid === uid;
      const customToken = already ? null : await admin.auth().createCustomToken(uid);
      return {ok: true, orderIds, isNewAccount, customToken};
    },
);

exports.exchangeIdTokenForCustomToken = onCall(
    {...USER_CALLABLE},
    async (request) => {
      const idToken = request.data && request.data.idToken;
      const providerId = request.data && request.data.providerId;
      const rawNonce = request.data && request.data.rawNonce;
      if (!idToken || typeof idToken !== "string") {
        throw new HttpsError("invalid-argument", "idToken required");
      }
      if (providerId !== "google.com" && providerId !== "apple.com" && providerId !== "facebook.com") {
        throw new HttpsError(
            "invalid-argument",
            "providerId must be google.com, apple.com or facebook.com",
        );
      }
      // Phase 2 (2026-10-26): intent = "signin" (default) | "create" | "link".
      // "link" attaches the provider to the CALLER's signed-in account;
      // "create" confirms a relay-email sign-up after the client asked.
      const intent = ["signin", "create", "link"].includes(request.data && request.data.intent) ?
        request.data.intent : "signin";
      const callerUid = request.auth && request.auth.uid ? request.auth.uid : null;
      if (intent === "link" && !callerUid) {
        throw new HttpsError("unauthenticated", "Sign in first to connect another sign-in method.");
      }
      // Apple replay protection — force the client to send the raw
      // nonce that was hashed into the id_token. Without it,
      // _verifyAppleIdToken can't verify and we'd be accepting any
      // valid-shape Apple token (incl. replays from another app).
      // Facebook (2.6.1, iOS Limited Login): same rule — the OIDC token carries
      // sha256(rawNonce); lib/facebookToken refuses a token without it.
      if (providerId === "apple.com" || providerId === "facebook.com") {
        if (typeof rawNonce !== "string" || !rawNonce) {
          throw new HttpsError(
              "invalid-argument",
              `rawNonce required for ${providerId === "apple.com" ? "Apple" : "Facebook"} sign-in`,
          );
        }
      }
      let verified;
      try {
        if (providerId === "google.com") {
          verified = await _verifyGoogleIdToken(idToken);
        } else if (providerId === "facebook.com") {
          verified = await require("./lib/facebookToken").verifyFacebookIdToken({idToken, rawNonce});
        } else {
          verified = await _verifyAppleIdToken(idToken, rawNonce);
        }
      } catch (err) {
        if (err instanceof HttpsError) throw err;
        logger.warn(`Token exchange — bad ${providerId} idToken: ${err.message}`);
        throw new HttpsError("unauthenticated", "Invalid ID token");
      }

      // Rate limit replays on the same OAuth subject. We use the verified
      // sub as the synthetic "uid" key so this works pre-Firebase-auth.
      // 20/min is generous (network retries, etc) but stops a leaked token
      // from being replayed indefinitely.
      const rlKey = `${providerId}:${verified.sub}`.slice(0, 100);
      const rl = await checkRateLimit(`oauth_${rlKey}`, "exchangeIdToken", 20);
      if (!rl.ok) {
        throw new HttpsError(
            "resource-exhausted",
            "Too many sign-in attempts. Please wait a moment and try again.",
        );
      }

      let uid;
      // Compatibility gate: App Store builds ≤ 118 never send `intent` and
      // can only render {customToken} / a non-2xx error. See lib/exchangeFlow.
      const legacyClient = exchangeFlow.isLegacyClient(request.data);
      if (legacyClient) logger.info("exchangeIdTokenForCustomToken: legacy client", {providerId});
      try {
        const out = await exchangeFlow.decideExchange({
          auth: admin.auth(), providerId, verified, callerUid, intent, legacyClient,
        });
        if (out.response) return out.response;
        uid = out.uid;
      } catch (err) {
        // Propagate the explicit "already-exists" pre-takeover error so
        // the client can show the right "sign in with the other method"
        // copy. Anything else gets bucketed as internal.
        if (err instanceof HttpsError) throw err;
        logger.error("exchangeIdTokenForCustomToken: resolveFederatedSignIn failed", {
          providerId,
          sub: verified && verified.sub,
          // Email PII redacted to a short SHA-256 prefix so the log is
          // still useful for grouping duplicate failures without
          // exposing the user's address.
          emailHash: emailHash(verified && verified.email),
          errCode: err && err.code,
          errMessage: err && err.message,
          errStack: err && err.stack,
        });
        throw new HttpsError(
            "internal",
            `findOrCreateUser: ${err && err.message ? err.message : "unknown"}`,
        );
      }
      const additionalClaims = {};
      // Note: do NOT include `email` in additional claims — it's a reserved
      // Firebase JWT claim and `createCustomToken` will reject it.
      try {
        const customToken = await admin.auth().createCustomToken(
            uid, additionalClaims,
        );
        return {customToken};
      } catch (err) {
        logger.error("exchangeIdTokenForCustomToken: createCustomToken failed", {
          uid,
          errCode: err && err.code,
          errMessage: err && err.message,
          errStack: err && err.stack,
        });
        throw new HttpsError(
            "internal",
            `createCustomToken: ${err && err.message ? err.message : "unknown"}`,
        );
      }
    },
);

// ─────────────────────────────────────────────────────────────
// onReviewCreated (Firestore trigger)
//   When a buyer leaves a review at reviews/{orderId}, recompute
//   seller aggregates (count, avg rating, 5-star %) on the
//   seller's public profile so listing/profile cards can render
//   them without an N+1 read.
// ─────────────────────────────────────────────────────────────
exports.onReviewCreated = onDocumentCreated(
  {document: "reviews/{orderId}", ...LIGHT_TRIGGER},
  async (event) => {
    try {
      const review = event.data && event.data.data();
      if (!review) {
        logger.warn("onReviewCreated: empty review payload");
        return;
      }
      // Attribute to whoever the review is ABOUT, not to the order's seller.
      // This aggregated on review.sellerId and ignored `role`/`revieweeId`,
      // which pre-dates seller->buyer reviews. Result: when a SELLER reviewed
      // their BUYER (role:"seller"), sellerId was the seller, so the seller's
      // own outbound review was counted into their own star rating — a seller
      // could inflate their rating simply by reviewing their buyers, and the
      // buyer never received the rating they actually earned.
      const subjectId = review.revieweeId ||
        (review.role === "seller" ? review.buyerId : review.sellerId);
      if (!subjectId) {
        logger.warn(
          `onReviewCreated: review ${event.params.orderId} has no revieweeId ` +
          `(role=${review.role || "unset"}) — cannot attribute`
        );
        return;
      }

      // Cap the rollup at 1000 reviews — past that the average is statistically
      // stable and the function is just paying for cold storage reads. If a
      // seller crosses this we'll switch to an incremental counter.
      const db = admin.firestore();
      const snap = await db
        .collection("reviews")
        .where("revieweeId", "==", subjectId)
        .limit(1000)
        .get();

      // Split by who WROTE the review. The star badge beside a seller's name
      // on a listing card is a SELLER rating, so it must only count reviews
      // left by buyers about this person as a seller (role "buyer", or absent
      // on legacy docs written before roles existed). Reviews a seller left
      // about a buyer (role "seller") describe them as a BUYER and are rolled
      // up separately — never into the seller badge.
      let total = 0;
      let fiveStars = 0;
      let reviewCount = 0;
      let buyerTotal = 0;
      let buyerReviewCount = 0;
      snap.forEach((d) => {
        const r = d.data();
        const rating = Number(r.rating) || 0;
        if (r.role === "seller") {
          buyerReviewCount += 1;
          buyerTotal += rating;
          return;
        }
        reviewCount += 1;
        total += rating;
        if (rating >= 5) fiveStars += 1;
      });

      const avgRating = reviewCount > 0
        ? Math.round((total / reviewCount) * 10) / 10
        : 0;
      const fiveStarPct = reviewCount > 0
        ? Math.round((fiveStars / reviewCount) * 100)
        : 0;
      const buyerAvgRating = buyerReviewCount > 0
        ? Math.round((buyerTotal / buyerReviewCount) * 10) / 10
        : 0;

      await db.doc(`profiles/${subjectId}`).set(
        {
          reviewCount,
          avgRating,
          fiveStarPct,
          buyerReviewCount,
          buyerAvgRating,
          // Wired later once we track seller message-response timing.
          responseRate: null,
          lastReviewAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        {merge: true}
      );

      logger.info(
        `onReviewCreated: profile ${subjectId} -> ${reviewCount} seller ` +
          `reviews (avg ${avgRating}, 5-star ${fiveStarPct}%), ` +
          `${buyerReviewCount} buyer reviews (avg ${buyerAvgRating})`
      );
    } catch (err) {
      logger.error("onReviewCreated error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// incrementListingView (callable)
//   Bumps a sharded counter on listings/{listingId} (fields
//   views_0..views_9), throttled to one count per user per
//   listing per 24h via a marker doc in listingViews. Returns
//   the fresh total so the caller can render it.
//
//   Sharding rationale (SCALING_AUDIT #2): a single document
//   field is capped at ~1 sustained write/sec by Firestore.
//   On a viral listing that ceiling caused contention/staleness.
//   Spreading writes across 10 random shard fields lifts the
//   effective ceiling to ~10 writes/sec/listing.
//
//   Document shape:
//     listings/{id}.views_0 .. views_9  (number, server-owned)
//     listings/{id}.views                (legacy — pre-shard
//       counter; still readable. New writes never touch it, and
//       the read path treats it as an additional shard for
//       backward compat. No migration required.)
//     listings/{id}.lastViewedAt         (server timestamp)
// ─────────────────────────────────────────────────────────────
// High-frequency callable — every product detail view fires this. Bump
// concurrency so a single instance can soak up the bursts.
const VIEW_SHARD_COUNT = 10;
exports.incrementListingView = onCall(
  {...USER_CALLABLE, concurrency: 200, timeoutSeconds: 15},
  async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in");
  }
  const uid = request.auth.uid;
  const data = request.data || {};
  const listingId = data.listingId;
  if (!listingId || typeof listingId !== "string" || listingId.length > 128) {
    throw new HttpsError("invalid-argument", "listingId required");
  }

  const db = admin.firestore();
  const listingRef = db.collection("listings").doc(listingId);
  const markerRef = db.collection("listingViews").doc(`${listingId}_${uid}`);
  const now = Date.now();
  const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

  try {
    const markerSnap = await markerRef.get();
    const lastViewedMs = markerSnap.exists
      ? markerSnap.data().lastViewedAt?.toMillis?.() ?? 0
      : 0;
    const withinWindow = now - lastViewedMs < TWENTY_FOUR_HOURS_MS;

    if (!withinWindow && !VAULT.isPlaceholder((await listingRef.get()).data())) {
      // Pick a random shard so concurrent viewers spread their
      // writes across 10 fields instead of contending on one.
      const shard = Math.floor(Math.random() * VIEW_SHARD_COUNT);
      await listingRef.update({
        [`views_${shard}`]: admin.firestore.FieldValue.increment(1),
        lastViewedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      await markerRef.set(
        {
          listingId,
          uid,
          lastViewedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        {merge: true}
      );
    }

    // Sum the shards (plus the legacy `views` field, if present)
    // so the caller renders the correct total even on listings
    // that still hold pre-shard counts.
    const fresh = await listingRef.get();
    let views = 0;
    if (fresh.exists) {
      const d = fresh.data() || {};
      views = Number(d.views) || 0;
      for (let i = 0; i < VIEW_SHARD_COUNT; i++) {
        views += Number(d[`views_${i}`]) || 0;
      }
    }
    return {views};
  } catch (err) {
    logger.error("incrementListingView error", err);
    throw new HttpsError("internal", "Could not record listing view");
  }
});

// ─────────────────────────────────────────────────────────────
// recordListingView (callable, r421) — supersedes incrementListingView
//   for the web client. Guests count (anonymous session id), sellers'
//   own views don't, 24h dedupe per viewer per listing, per-IP limits.
//   Also keeps the rolling viewDays map behind the eye / Trending
//   badges. App Check is NOT required (token minting is failing).
//   Logic + limits: functions/lib/listingViews.js. Never throws to the
//   client for an uncounted view; it is best-effort analytics.
// ─────────────────────────────────────────────────────────────
exports.recordListingView = onCall(
    {...USER_CALLABLE, concurrency: 200, timeoutSeconds: 15},
    async (request) => {
      const data = request.data || {};
      const uid = request.auth ? request.auth.uid : null;
      let ip = null;
      try { ip = extractClientIp(request.rawRequest); } catch (_e) { ip = null; }
      try {
        return await require("./lib/listingViews").recordView({
          db: admin.firestore(),
          FieldValue: admin.firestore.FieldValue,
          listingId: data.listingId,
          uid,
          anonId: uid ? null : data.anonId,
          ip,
        });
      } catch (err) {
        logger.error("recordListingView error", err);
        return {counted: false, reason: "error"};
      }
    });

// ─────────────────────────────────────────────────────────────
// incrementListingMessage (Firestore trigger)
//   Counts inbound buyer interest. Bumps
//   listings/{listingId}.messageCount when a non-seller posts a
//   new message in a conversation tied to a listing.
// ─────────────────────────────────────────────────────────────
exports.incrementListingMessage = onDocumentCreated(
  {document: "conversations/{cid}/messages/{messageId}", ...LIGHT_TRIGGER},
  async (event) => {
    try {
      const msg = event.data && event.data.data();
      if (!msg) return;

      const db = admin.firestore();
      let listingId = msg.listingId || null;
      let sellerId = msg.sellerId || null;

      // Fall back to the parent conversation doc if the message
      // doesn't carry the listingId/sellerId itself. The client only
      // writes {senderId, text, createdAt} on each message — the
      // conversation doc holds participants/listingId/sellerId.
      const conversationId = event.params.cid || msg.conversationId;
      if ((!listingId || !sellerId) && conversationId) {
        const convSnap = await db
          .collection("conversations")
          .doc(conversationId)
          .get();
        if (convSnap.exists) {
          const conv = convSnap.data();
          listingId = listingId || conv.listingId || null;
          sellerId = sellerId || conv.sellerId || null;
        }
      }

      if (!listingId) {
        logger.info(
          `incrementListingMessage: ${event.params.messageId} has no listingId, skipping`
        );
        return;
      }

      const senderId = msg.senderId || msg.fromUid || null;
      if (sellerId && senderId && senderId === sellerId) {
        // Seller's own outbound message; not a fresh inbound interest signal.
        return;
      }

      const lref = db.collection("listings").doc(listingId);
      const priv = VAULT.isPlaceholder((await lref.get()).data());
      await (priv ? db.collection(VAULT.VAULT).doc(listingId) : lref).update({
        messageCount: admin.firestore.FieldValue.increment(1),
      });
    } catch (err) {
      logger.error("incrementListingMessage error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// moderateMessage (Firestore trigger)
//   Authoritative server-side re-scan of every new chat message
//   for off-platform / PII content. Client runs the same detector
//   for UX (confirm-before-send) but anything written here is what
//   actually drives the inbound interstitial + risk-score counters.
//
//   On a HARD match:
//     • writes messageFlags/{messageId} (admin-only read via rules)
//     • increments users/{senderId}.offPlatformFlags
//     • increments users/{recipientId}.offPlatformSoftFlags
//     • increments conversations/{cid}.flaggedMessageCount
//     • patches the message doc with {flagged: {severity, types[]}}
//       so the client renders the warning on next snapshot.
//
//   v1 is regex + keyword only (deterministic, no per-message cost).
//   TODO: enable Gemini classifier in v2 for ambiguous SOFT-only hits;
//   gate by users/{uid}.modLlmCallsToday = {date, n} at 100/day/user.
// ─────────────────────────────────────────────────────────────
const {
  modDetectOffPlatform,
} = require("./moderation/offPlatform");
// Detector constants + helpers (MOD_KNOWN_BAD_DOMAINS, modExtractExternalHosts,
// …) live in moderation/offPlatform.js so they are unit-testable.


exports.moderateMessage = onDocumentCreated(
  {
    document: "conversations/{cid}/messages/{messageId}",
    ...LIGHT_TRIGGER,
    secrets: [geminiSecret],
  },
  async (event) => {
    try {
      const msg = event.data && event.data.data();
      if (!msg) return;
      const text = msg.text || "";
      if (!text) return;

      // Layer A — content moderation (slurs / profanity / harassment).
      // Runs BEFORE the PII detector so we delete the message outright
      // for hard category violations rather than just flagging. The
      // sendMessage callable already pre-checks, but clients can still
      // write to /messages directly via firestore.rules, so this trigger
      // is the backstop. scanContent (loaded near line 5670) writes
      // moderationLog internally.
      try {
        const senderIdForScan = msg.senderId || msg.fromUid || null;
        const {scanContent: _scanContent} =
          require("./moderation/contentFilter");
        const modResult = await _scanContent(
            text, "message", senderIdForScan, null,
        );
        if (!modResult.clean) {
          logger.warn("moderation: deleting message (content violation)", {
            messageId: event.params.messageId,
            conversationId: event.params.cid,
            category: modResult.category,
          });
          try {
            await event.data.ref.delete();
          } catch (e) {
            logger.error("moderation: message delete failed", e);
          }
          return;
        }
      } catch (e) {
        logger.error("moderateMessage: content scan failed", e);
        // Fail open — continue to PII layer.
      }

      // Layer B — PII / off-platform detector (existing). Keeps the
      // soft-flag + hard-flag UI semantics so seller-buyer exchanges
      // outside the marketplace get warned, not blocked.
      // 2026-10-30: same allowlist / high-risk TLDs / blocklist as sendMessage
      // (config/messaging). Allowlisted links never flag; a plain-text domain
      // only flags HARD for a flagged sender (or high-risk TLD / scam phrase).
      const risk = require("./moderation/messageRisk");
      const mcfg = await loadMessagingConfig();
      const extraBad = Array.isArray(mcfg.knownBadDomains) ? mcfg.knownBadDomains : [];
      const detOpts = {allowlist: risk.resolveLinkAllowlist(mcfg),
        highRiskTlds: mcfg.highRiskTlds};
      let det = modDetectOffPlatform(text, extraBad, detOpts);
      const plainUncounted = det.plainHosts.filter((h) =>
        det.countedHosts.indexOf(h) === -1 && det.allowlistedHosts.indexOf(h) === -1);
      const senderIdForFlag = msg.senderId || msg.fromUid || null;
      if (plainUncounted.length && senderIdForFlag) {
        try {
          const su = await admin.firestore().collection("users").doc(senderIdForFlag).get();
          if (su.exists && risk.isFlaggedSender(su.data())) {
            det = modDetectOffPlatform(text, extraBad, {...detOpts, senderFlagged: true});
          }
        } catch (e) {
          logger.warn("moderateMessage: sender flag lookup failed", e);
        }
      }
      // 2026-10-29: fake-payment scam phrases ("payment did not go through",
      // "confirm via the link", …). Alone they don't hold the message, but
      // they flag it HARD so the recipient gets the warning card.
      const scamPhrases = det.scamPhrases;
      if (!det.matched && !scamPhrases.length) return;
      if (scamPhrases.length) {
        det.matched = true;
        det.severity = "HARD";
        if (!det.types.includes("scam_phrase")) det.types.push("scam_phrase");
        det.patterns.push({type: "phrase", name: "scam_phrase",
          match: scamPhrases.join(",").slice(0, 80)});
      }

      // Known-bad domain → QUARANTINE. This is the backstop for messages
      // written directly to /messages (bypassing the sendMessage callable's
      // pre-write block). Delete the delivered doc and record a BLOCKED flag.
      if (det.knownBad) {
        const dbq = admin.firestore();
        const FieldValueQ = admin.firestore.FieldValue;
        const senderIdQ = msg.senderId || msg.fromUid || null;
        try {
          await dbq.collection("messageFlags").doc(event.params.messageId).set({
            messageId: event.params.messageId,
            conversationId: event.params.cid,
            senderId: senderIdQ,
            severity: "BLOCKED",
            types: det.types,
            patterns: det.patterns,
            textPreview: text.slice(0, 240),
            action: "quarantined_known_bad_domain",
            createdAt: FieldValueQ.serverTimestamp(),
          });
        } catch (e) {
          logger.warn("moderateMessage: known-bad flag write failed", e);
        }
        if (senderIdQ) {
          try {
            await dbq.collection("users").doc(senderIdQ).set({
              offPlatformFlags: FieldValueQ.increment(1),
              knownBadLinkFlags: FieldValueQ.increment(1),
            }, {merge: true});
          } catch (e) {
            logger.warn("moderateMessage: known-bad counter failed", e);
          }
        }
        try {
          await event.data.ref.delete();
        } catch (e) {
          logger.error("moderateMessage: known-bad delete failed", e);
        }
        logger.warn(
            "moderateMessage: QUARANTINED known-bad-domain message " +
            event.params.messageId + " hosts=" + det.externalHosts.join(","));
        return;
      }

      const db = admin.firestore();
      const cid = event.params.cid;
      const messageId = event.params.messageId;
      const senderId = msg.senderId || msg.fromUid || null;

      // Resolve the recipient from the parent conversation's participants.
      let recipientId = null;
      let listingId = msg.listingId || null;
      try {
        const convSnap = await db.collection("conversations").doc(cid).get();
        if (convSnap.exists) {
          const conv = convSnap.data() || {};
          listingId = listingId || conv.listingId || null;
          const parts = Array.isArray(conv.participants) ? conv.participants : [];
          recipientId = parts.find((u) => u && u !== senderId) || null;
        }
      } catch (e) {
        logger.warn("moderateMessage: conv lookup failed", e);
      }

      const FieldValue = admin.firestore.FieldValue;
      const flagDoc = {
        messageId,
        conversationId: cid,
        listingId,
        senderId,
        recipientId,
        severity: det.severity,
        types: det.types,
        patterns: det.patterns,
        textPreview: text.slice(0, 240),
        createdAt: FieldValue.serverTimestamp(),
      };

      // Best-effort fan-out: flag doc first (the audit trail), then the
      // counters and the message-doc patch. Each await is isolated so one
      // missing/locked doc can't bury the others.
      try {
        await db.collection("messageFlags").doc(messageId).set(flagDoc);
      } catch (e) {
        logger.warn("moderateMessage: messageFlags write failed", e);
      }

      try {
        await db.collection("conversations").doc(cid).set({
          flaggedMessageCount: FieldValue.increment(1),
          lastFlaggedAt: FieldValue.serverTimestamp(),
        }, {merge: true});
      } catch (e) {
        logger.warn("moderateMessage: conv counter failed", e);
      }

      if (senderId) {
        const senderInc = det.severity === "HARD" ?
          {offPlatformFlags: FieldValue.increment(1)} :
          {offPlatformSoftFlags: FieldValue.increment(1)};
        try {
          await db.collection("users").doc(senderId).set(senderInc, {merge: true});
        } catch (e) {
          logger.warn("moderateMessage: sender counter failed", e);
        }
      }
      if (recipientId) {
        // Recipient always gets a soft increment so the system tracks
        // both ends of every flagged exchange.
        try {
          await db.collection("users").doc(recipientId).set({
            offPlatformSoftFlags: FieldValue.increment(1),
          }, {merge: true});
        } catch (e) {
          logger.warn("moderateMessage: recipient counter failed", e);
        }
      }

      // Patch the message doc so the existing onSnapshot listener picks
      // up the flag and renders the interstitial on the recipient's UI.
      try {
        // hosts: the link domains, shown in plain text on the recipient's
        // warning card ("This link goes to <domain>, not TeeBox").
        // Only the hosts that counted (never an allowlisted one); [] tells
        // the client not to re-derive hosts from the text.
        const flagged = {severity: det.severity, types: det.types,
          hosts: (det.countedHosts || []).slice(0, 5)};
        await event.data.ref.update({flagged});
      } catch (e) {
        logger.warn("moderateMessage: msg patch failed", e);
      }

      logger.info(
          `moderateMessage: flagged ${messageId} severity=${det.severity} types=${det.types.join(",")}`,
      );
    } catch (err) {
      logger.error("moderateMessage error", err);
    }
  },
);

// ─────────────────────────────────────────────────────────────
// MESSAGE-HOLD lifecycle — alert / list / approve / reject / daily digest.
// Lives in ./messageHolds.js (2026-10-30). A hold is a QUARANTINE, not a
// delay: the TTL on expireAt DISCARDS it (no onDelete trigger); only the
// admin releaseHold() callable ever delivers a held message.
// ─────────────────────────────────────────────────────────────
{
  const mh = require("./messageHolds");
  exports.onMessageHoldCreated = mh.onMessageHoldCreated;
  exports.listMessageHolds = mh.listMessageHolds;
  exports.releaseHold = mh.releaseHold;
  exports.rejectHold = mh.rejectHold;
  exports.messageHoldsDailyDigest = mh.messageHoldsDailyDigest;
}

// ─────────────────────────────────────────────────────────────
// ADMIN MODERATION ACTIONS — banUser / suspendUser /
//   takeDownListing / onReportCreate.
//
//   adminGate() — single source of truth for who can call the
//   privileged onCall functions: the admin:true custom claim
//   (lib/adminGate.js). firestore.rules / storage.rules check the same claim.
//
//   Every admin action writes to adminActions/{auto} with admin uid,
//   email, target ref, reason, and a serverTimestamp — the runbook
//   relies on this audit log for "who removed listing X" forensics.
// ─────────────────────────────────────────────────────────────
async function logAdminAction(req, action, targetType, targetId, reason, metadata) {
  try {
    await admin.firestore().collection("adminActions").add({
      adminUid: req.auth.uid,
      adminEmail: req.auth.token && req.auth.token.email,
      action,
      targetType,
      targetId,
      reason: reason || "",
      metadata: metadata || {},
      performedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (e) {
    logger.warn("logAdminAction failed", e);
  }
}

exports.banUser = onCall(
    {...USER_CALLABLE},
    async (req) => {
      adminGate(req);
      // Destructive admin action — require a fresh re-auth within 5 min.
      requireFreshAdminAuth(req);
      const {uid, reason} = req.data || {};
  if (!uid || typeof uid !== "string") {
    throw new HttpsError("invalid-argument", "uid required");
  }
  const db = admin.firestore();
  await db.doc(`users/${uid}`).set({
    banned: true,
    bannedAt: admin.firestore.FieldValue.serverTimestamp(),
    banReason: String(reason || "").slice(0, 500),
  }, {merge: true});
  // Revoke any active sessions so the user is signed out on next API call.
  try {
    await admin.auth().revokeRefreshTokens(uid);
  } catch (e) {
    logger.warn("banUser: revokeRefreshTokens failed", e);
  }
  // Pull all of their active listings off the marketplace.
  const ls = await db.collection("listings")
      .where("sellerId", "==", uid)
      .where("status", "==", "active").get();
  if (!ls.empty) {
    const batch = db.batch();
    ls.forEach((d) => batch.update(d.ref, {
      status: "removed",
      removedAt: admin.firestore.FieldValue.serverTimestamp(),
      removedReason: "admin_ban",
    }));
    await batch.commit();
    await VAULT.closeMany(db, ls.docs.map((d) => d.id));
  }
  await logAdminAction(req, "ban_user", "user", uid, reason, {listingsRemoved: ls.size});
  return {ok: true, listingsRemoved: ls.size};
});

exports.suspendUser = onCall(
    {...USER_CALLABLE},
    async (req) => {
      adminGate(req);
      // Destructive admin action — require a fresh re-auth within 5 min.
      requireFreshAdminAuth(req);
      const {uid, hours, reason} = req.data || {};
  if (!uid || typeof uid !== "string") {
    throw new HttpsError("invalid-argument", "uid required");
  }
  const h = Number(hours);
  if (!Number.isFinite(h) || h <= 0 || h > 24 * 365) {
    throw new HttpsError("invalid-argument", "hours must be 1..8760");
  }
  const until = new Date(Date.now() + h * 3600 * 1000);
  await admin.firestore().doc(`users/${uid}`).set({
    suspended: true,
    suspendedUntil: admin.firestore.Timestamp.fromDate(until),
    suspendReason: String(reason || "").slice(0, 500),
  }, {merge: true});
  await logAdminAction(req, "suspend_user", "user", uid, reason, {hours: h});
  return {ok: true, suspendedUntil: until.toISOString()};
});

exports.takeDownListing = onCall(
    {...USER_CALLABLE},
    async (req) => {
      adminGate(req);
      // Destructive admin action — require a fresh re-auth within 5 min.
      requireFreshAdminAuth(req);
      const {listingId, reason} = req.data || {};
  if (!listingId || typeof listingId !== "string") {
    throw new HttpsError("invalid-argument", "listingId required");
  }
  const db = admin.firestore();
  await VAULT.withOpen(db, listingId, () => db.doc(`listings/${listingId}`).update({
    status: "removed",
    removedAt: admin.firestore.FieldValue.serverTimestamp(),
    removedReason: String(reason || "admin_takedown").slice(0, 200),
  }));
  await logAdminAction(req, "take_down_listing", "listing", listingId, reason);
  return {ok: true};
});

// onReportCreate — bump users/{targetUid}.reportCount when an abuse
// report comes in. Cheap aggregate that lets the admin queue surface
// "this user has been reported N times" without a sub-query.
exports.onReportCreate = onDocumentCreated(
  {document: "reports/{reportId}", ...LIGHT_TRIGGER},
  async (event) => {
    try {
      const r = event.data && event.data.data();
      if (!r) return;
      const targetUid = r.targetUid ||
        (r.targetType === "user" ? r.targetId : null);
      if (!targetUid) return;
      await admin.firestore().doc(`users/${targetUid}`).set({
        reportCount: admin.firestore.FieldValue.increment(1),
        lastReportedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
    } catch (err) {
      logger.error("onReportCreate error", err);
    }
  },
);

// ─────────────────────────────────────────────────────────────
// Likes / watch list — Phase 3 (2026-10-27). lib/watch.js owns the graph:
//   listings/{id}/watchers/{uid}   one doc per liker (server-written only)
//   listings.watchlistCount        written in the SAME transaction
//   users/{uid}.watchlist          mirror for the Likes screen + old bundles
// ─────────────────────────────────────────────────────────────

// setWatch — the client's like toggle. Idempotent; returns the new state and
// count so the UI can reconcile its optimistic value.
exports.setWatch = onCall({...USER_CALLABLE}, async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in to like listings.");
  const listingId = request.data && request.data.listingId;
  const on = !!(request.data && request.data.on);
  if (typeof listingId !== "string" || !listingId) {
    throw new HttpsError("invalid-argument", "listingId required");
  }
  const rl = await checkRateLimit(uid, "setWatch", 60);
  if (!rl.ok) throw new HttpsError("resource-exhausted", "Slow down a little and try again.");
  try {
    return await watchLib.setWatch({
      db: admin.firestore(), FieldValue: admin.firestore.FieldValue, uid, listingId, on,
    });
  } catch (err) {
    if (err && (err.code === "not-found" || err.code === "invalid-argument")) {
      throw new HttpsError(err.code, err.message);
    }
    logger.error("setWatch failed", {uid, listingId, on, err: err && err.message});
    throw new HttpsError("internal", "Could not update likes.");
  }
});

// syncWatchlistCount — legacy shim. App bundles shipped before Phase 3 still
// write the users/{uid}.watchlist map directly; converge the watchers graph
// + count from the diff. Every step checks the watcher doc first, so a map
// change that setWatch already wrote (same transaction) or a redelivered
// event is a no-op — no double counting. Remove once every bundle in use
// calls setWatch.
exports.syncWatchlistCount = onDocumentUpdated(
  {document: "users/{uid}", ...LIGHT_TRIGGER},
  async (event) => {
    try {
      const before = (event.data && event.data.before && event.data.before.data()) || {};
      const after = (event.data && event.data.after && event.data.after.data()) || {};
      const r = await watchLib.syncWatchersFromMapDiff({
        db: admin.firestore(), FieldValue: admin.firestore.FieldValue,
        uid: event.params.uid, before, after,
      });
      if (r.applied) logger.info("syncWatchlistCount: legacy map write converged", {uid: event.params.uid, applied: r.applied});
    } catch (err) {
      logger.error("syncWatchlistCount error", err);
    }
  },
);

// reconcileWatchlistCounts — weekly self-heal. The count is now written in
// the same transaction as the watcher doc, so drift should be zero; this
// recounts every listing from its watchers subcollection (the source of
// truth) and logs anything it had to correct.
exports.reconcileWatchlistCounts = onSchedule(
  {schedule: "0 5 * * 1", timeZone: "UTC", ...SCHEDULED_BATCH},
  async () => {
    const db = admin.firestore();
    const listingsSnap = await db.collection("listings").get();
    let healed = 0;
    for (const ldoc of listingsSnap.docs) {
      const r = await watchLib.recountListing({db, listingRef: ldoc.ref});
      if (r.healed) { healed += 1; logger.warn("reconcileWatchlistCounts: drift", {listingId: ldoc.id, had: r.have, now: r.want}); }
    }
    logger.info(`reconcileWatchlistCounts: ${listingsSnap.size} listings, ${healed} counts corrected`);
  },
);

// ─────────────────────────────────────────────────────────────
// aggregateSellerStats (Firestore trigger)
//   When an order transitions to fulfillmentStatus='delivered', roll up
//   revenue onto the seller's account. The public sold count is separate:
//   paid, non-refunded orders (lib/sellerSales).
//   Idempotent on the before/after diff so re-writes don't
//   double-count.
// ─────────────────────────────────────────────────────────────
// applySellerSaleStatsIdempotent — single, idempotent place to apply a sale's
// seller stats (totalRevenue+lastSaleAt→private users/). Guarded by orders/{id}.sellerStatsApplied so it can be called from
// multiple paths (the synchronous confirmOrderDelivered does it inline; this
// helper backs the trigger) without ever double-counting. All in one
// transaction: read the order, bail if already applied / not delivered, else
// blind-increment + set the marker atomically.
async function applySellerSaleStatsIdempotent(db, orderId) {
  const ref = db.collection("orders").doc(String(orderId));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return {applied: false, reason: "missing"};
    const o = snap.data() || {};
    if (o.sellerStatsApplied === true) return {applied: false, reason: "already"};
    if (o.fulfillmentStatus !== "delivered") {
      return {applied: false, reason: "not_delivered"};
    }
    const sellerId = o.sellerId;
    if (!sellerId) return {applied: false, reason: "no_seller"};
    const amount = Number(o.amount) || 0;
    tx.set(db.collection("users").doc(sellerId),
        {totalRevenue: admin.firestore.FieldValue.increment(amount),
          lastSaleAt: admin.firestore.FieldValue.serverTimestamp()}, {merge: true});
    tx.set(ref, {sellerStatsApplied: true}, {merge: true});
    return {applied: true, sellerId, amount};
  });
}

// releaseExpiredReservations (r179 belt-and-braces) — scheduled sweep that
// releases listings whose checkout-reservation window (pendingUntil) has
// lapsed with no succeeded payment. Primary healing is client-side
// (isListingPendingNow lets the next buyer's createPaymentIntent reclaim
// lazily); this sweep keeps the CATALOG DATA honest even with zero buyer
// traffic — a stale `pending` otherwise sits in feed queries indefinitely.
// Query is status-only (tiny set; avoids a composite index) with the expiry
// filtered in code. A listing mid-ACH/wallet settlement is safe: the
// payment_intent.processing handler extends pendingUntil by 10 days, so it
// never looks expired here; a succeeded payment flips status to sold.
exports.releaseExpiredReservations = onSchedule(
  // The secrets are for the ship-from notice and the daily check's alert (lib/shipFromHold).
  {schedule: "every 30 minutes", ...SCHEDULED_BATCH, secrets: [RESEND_KEY, require("./lib/email").UNSUBSCRIBE_SECRET, OPS_ALERT_WEBHOOK]},
  async () => {
    const db = admin.firestore();
    const now = Date.now();
    // Clubs and bags waiting on a ship-from address (lib/shipFromHold).
    try {
      const lf = require("./lib/listFirstCore");
      const ta = require("./lib/testAccounts");
      const n = await require("./lib/shipFromHold").sweep(db, admin.firestore.FieldValue, {
        notify: require("./lib/notify").notify, lookupUser: lf.lookupUser, emailFor: lf.emailFor,
        isTestUid: (uid) => ta.isTestUid(uid, ta.adminCtx()),
      });
      if (n) logger.info(`shipFromHold: published ${n} listing(s)`);
    } catch (e) {
      logger.error("shipFromHold sweep failed", e);
    }
    // Once a day from 4 AM Central: every live club and bag is checked too.
    try {
      await require("./lib/shipFromHold").dailyHold(db, admin.firestore.FieldValue,
        {alert: (title, details) => opsAlert("warn", title, details)});
    } catch (e) {
      logger.error("shipFromHold daily check failed", e);
    }
    const snap = await db.collection("listings")
        .where("status", "==", "pending").limit(300).get();
    if (snap.empty) return;
    const batch = db.batch();
    let released = 0;
    snap.forEach((d) => {
      const pu = d.data().pendingUntil;
      const ms = pu && typeof pu.toMillis === "function" ? pu.toMillis() : 0;
      if (ms > 0 && ms < now) {
        batch.update(d.ref, {
          status: "active",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          pendingBuyer: admin.firestore.FieldValue.delete(),
          pendingUntil: admin.firestore.FieldValue.delete(),
          pendingPaymentIntentId: admin.firestore.FieldValue.delete(),
          quantityReserved: admin.firestore.FieldValue.delete(),
        });
        batch.delete(HOLD_DOC.ref(db, d.id));
        released++;
      }
    });
    if (released) {
      await batch.commit();
      logger.info(`releaseExpiredReservations: released ${released} stale reservation(s)`);
    }
  },
);

// syncBlockedThreads (r173) — when a user's blocked map changes, stamp/clear
// `blockedBy.{blockerUid}` on every conversation the pair shares (Admin SDK;
// the field is NOT in the client update whitelist so it can't be forged).
// Both clients hide threads with a non-empty blockedBy from the inbox and
// the unread-badge count. Unblocking clears the key; if BOTH users blocked
// each other, each key is independent so one unblock doesn't unhide the
// other's block.
exports.syncBlockedThreads = onDocumentUpdated(
  {document: "users/{uid}", ...LIGHT_TRIGGER},
  async (event) => {
    try {
      const uid = event.params.uid;
      const before = (event.data && event.data.before && event.data.before.data()) || {};
      const after = (event.data && event.data.after && event.data.after.data()) || {};
      const beforeIds = new Set(Object.keys(before.blocked || {}));
      const afterIds = new Set(Object.keys(after.blocked || {}));
      const changed = [];
      for (const id of afterIds) if (!beforeIds.has(id)) changed.push({other: id, blocked: true});
      for (const id of beforeIds) if (!afterIds.has(id)) changed.push({other: id, blocked: false});
      if (!changed.length) return;
      const db = admin.firestore();
      // One query covers every pair: all conversations this user is in.
      const convs = await db.collection("conversations")
          .where("participants", "array-contains", uid).limit(500).get();
      const batch = db.batch();
      let writes = 0;
      for (const {other, blocked} of changed) {
        for (const d of convs.docs) {
          const parts = d.data().participants || [];
          if (!parts.includes(other)) continue;
          batch.set(d.ref, {
            blockedBy: {[uid]: blocked ? true : admin.firestore.FieldValue.delete()},
          }, {merge: true});
          writes++;
        }
      }
      if (writes) await batch.commit();
    } catch (err) {
      logger.error("syncBlockedThreads error", err);
    }
  },
);

// aggregateSellerStats — now an IDEMPOTENT BACKSTOP only. The authoritative
// count is applied synchronously inside confirmOrderDelivered's transaction
// (P1 sold-count fix, 2026-06-25), so this onUpdate trigger — unreliable per
// #34 — no longer owns the count. It just re-applies via the marker-guarded
// helper for any future delivery path that doesn't count inline; the marker
// makes a double-fire a no-op. reconcileSellerStats is the self-heal.
exports.aggregateSellerStats = onDocumentUpdated(
  {document: "orders/{orderId}", ...LIGHT_TRIGGER},
  async (event) => {
    try {
      const after = event.data && event.data.after && event.data.after.data();
      if (!after) return;
      // Any path that refunds or un-refunds an order (seller, admin, double
      // sale) moves the public sold count.
      const S = require("./lib/sellerSales");
      const before = event.data.before && event.data.before.data();
      if (S.countsAsSale(before) !== S.countsAsSale(after)) {
        await S.recountQuietly(admin.firestore(), after.sellerId, logger);
      }
      if (after.fulfillmentStatus !== "delivered") return;
      if (after.sellerStatsApplied === true) return; // already counted inline
      const db = admin.firestore();
      const r = await applySellerSaleStatsIdempotent(db, event.params.orderId);
      if (r.applied) {
        logger.info(
          `aggregateSellerStats(backstop): applied for ${event.params.orderId} ` +
          `seller ${r.sellerId} +1, +$${r.amount}`);
      }
    } catch (err) {
      logger.error("aggregateSellerStats error", err);
    }
  }
);

// reconcileSellerStats — weekly self-heal. Recomputes each seller's salesCount
// (paid, non-refunded orders: lib/sellerSales) and totalRevenue (orders with
// fulfillmentStatus=='delivered') and authoritatively corrects any drift
// (e.g. a count lost to a dropped #34 event before the synchronous path
// existed). Authoritative overwrite, not increment. NOTE: full-scan of
// orders; fine at current volume — paginate / per-seller count()
// when the orders collection grows large.
exports.reconcileSellerStats = onSchedule(
  {schedule: "0 5 * * 1", timeZone: "UTC", ...SCHEDULED_BATCH},
  async () => {
    const db = admin.firestore();
    const snap = await db.collection("orders")
      .select("sellerId", "fulfillmentStatus", "amount").get();
    const bySeller = {};
    snap.forEach((d) => {
      const o = d.data() || {};
      const s = o.sellerId;
      if (!s) return;
      if (!bySeller[s]) bySeller[s] = {revenue: 0};
      if (o.fulfillmentStatus === "delivered") bySeller[s].revenue += Number(o.amount) || 0;
    });
    let healedCount = 0; let healedRevenue = 0;
    for (const [sellerId, agg] of Object.entries(bySeller)) {
      try {
        if ((await require("./lib/sellerSales").recount(db, sellerId)).changed) healedCount += 1;
        const uSnap = await db.doc(`users/${sellerId}`).get();
        const curRev = Number((uSnap.data() || {}).totalRevenue) || 0;
        if (Math.round(curRev) !== Math.round(agg.revenue)) {
          await db.doc(`users/${sellerId}`).set(
            {totalRevenue: agg.revenue}, {merge: true});
          healedRevenue += 1;
        }
      } catch (e) {
        logger.error(`reconcileSellerStats: seller ${sellerId} failed`, e);
      }
    }
    logger.info(
      `reconcileSellerStats: ${Object.keys(bySeller).length} sellers, ` +
      `${healedCount} salesCount + ${healedRevenue} revenue corrected`);
  }
);

// ─────────────────────────────────────────────────────────────
// generateDailyBingoPuzzle — DELETED 2026-05-12.
//
// This scheduled function previously wrote dailyGames/{YYYY-MM-DD}
// with 9 randomly-picked course IDs, but no client ever read the
// collection (the bingo client derives its daily puzzle locally via
// a deterministic seeded shuffle of bingo-courses.js — see
// `dailySeed` in index.html). The function used Math.random(), so
// even if a reader appeared it would disagree with the client's
// deterministic output.
//
// Removed: the scheduled job, the BINGO_COURSE_POOL constant, the
// pickNRandom helper, and the local todayUtcDateKey helper.
// SCHEDULED_BATCH (sizing preset) is retained — used by other jobs.
//
// Post-deploy action required: run `firebase deploy --only functions`
// to delete the function from the live Cloud Functions deployment.
// Until then, the scheduled job will continue to run in production
// against an empty BINGO_COURSE_POOL signature (well, it will run
// the OLD deployed code unchanged — only the next deploy retires it).
//
// The corresponding /dailyGames/{date} rule was also removed from
// firestore.rules. See BINGO_CACHING_AUDIT.md for original analysis.
// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
// notifyOnSavedSearchMatch (Firestore trigger)
//   On every new active listing, scan savedSearches with
//   notifyOnNew==true and create an in-app notification doc for
//   each saved search whose query criteria match. Push delivery
//   wires up later — this just records the match.
// ─────────────────────────────────────────────────────────────
const SAVED_SEARCH_SCAN_CAP = 200;

function listingMatchesSavedSearch(listing, query) {
  if (!query || typeof query !== "object") return false;

  if (query.category) {
    // Listings store category as `cat` (per sell-form), older docs may
    // have `category`. Accept either. (Bug fix: previously only checked
    // listing.category, which meant every saved search with a category
    // filter silently returned false for every listing ever created —
    // saved-search match notifications never fired for category filters.)
    const lc = String(listing.cat || listing.category || "").toLowerCase();
    if (lc !== String(query.category).toLowerCase()) return false;
  }

  if (query.brand) {
    const lb = String(listing.brand || "").toLowerCase();
    if (lb !== String(query.brand).toLowerCase()) return false;
  }

  if (query.condition) {
    const lcond = String(listing.condition || "").toLowerCase();
    if (lcond !== String(query.condition).toLowerCase()) return false;
  }

  const ask = Number(listing.ask);
  if (Number.isFinite(Number(query.priceMin))) {
    if (!Number.isFinite(ask) || ask < Number(query.priceMin)) return false;
  }
  if (Number.isFinite(Number(query.priceMax))) {
    if (!Number.isFinite(ask) || ask > Number(query.priceMax)) return false;
  }

  return true;
}

exports.notifyOnSavedSearchMatch = onDocumentCreated(
  {document: "listings/{listingId}", ...LIGHT_TRIGGER, memory: "512MiB"},
  async (event) => {
    try {
      const listing = event.data && event.data.data();
      if (!listing) return;
      const listingId = event.params.listingId;
      // 2026-11-16: body moved to lib/savedSearchFanout.js; TEST listings
      // (lib/testAccounts) fan out to nobody.
      const {savedSearchFanout} = require("./lib/savedSearchFanout");
      const {adminCtx} = require("./lib/testAccounts");
      const r = await savedSearchFanout({
        db: admin.firestore(), listing, listingId,
        matches: listingMatchesSavedSearch, scanCap: SAVED_SEARCH_SCAN_CAP,
        now: () => admin.firestore.FieldValue.serverTimestamp(),
        testCtx: adminCtx(), log: logger,
      });
      if (r.matched > 0) {
        logger.info(
          `notifyOnSavedSearchMatch: listing ${listingId} matched ${r.matched} ` +
            `saved search(es)`
        );
      }
    } catch (err) {
      logger.error("notifyOnSavedSearchMatch error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// expireOldOffers (scheduled, hourly)
//   Flips offers with status=='pending' and expiresAt < now to
//   status='expired'. Batches in chunks of 100 to stay well
//   under Firestore's 500-op batch limit.
// ─────────────────────────────────────────────────────────────
exports.expireOldOffers = onSchedule(
  {
    schedule: "every 1 hours",
    memory: "512MiB",
    timeoutSeconds: 300,
  },
  async () => {
    try {
      const db = admin.firestore();
      const now = admin.firestore.Timestamp.now();
      const snap = await db
        .collection("offers")
        .where("status", "==", "pending")
        .where("expiresAt", "<", now)
        .get();

      if (snap.empty) {
        logger.info("expireOldOffers: nothing to expire");
        return;
      }

      const docs = snap.docs;
      const CHUNK = 100;
      let expired = 0;
      for (let i = 0; i < docs.length; i += CHUNK) {
        const slice = docs.slice(i, i + CHUNK);
        const batch = db.batch();
        slice.forEach((d) => {
          batch.update(d.ref, {
            status: "expired",
            expiredAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        });
        await batch.commit();
        expired += slice.length;
      }

      logger.info(`expireOldOffers: expired ${expired} pending offer(s)`);
    } catch (err) {
      logger.error("expireOldOffers error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// generateReferralCode (callable)
//   Mints (or returns) a stable 6-char alphanumeric referral code
//   for the signed-in user. Reserves the code under
//   referrals/{code} so future redeemers can look the referrer up
//   by code. Retries up to 5 times on collision.
// ─────────────────────────────────────────────────────────────
const REFERRAL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function randomReferralCode() {
  let s = "";
  for (let i = 0; i < 6; i++) {
    s += REFERRAL_ALPHABET.charAt(
      Math.floor(Math.random() * REFERRAL_ALPHABET.length)
    );
  }
  return s;
}

exports.generateReferralCode = onCall(USER_CALLABLE, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in");
  }
  const uid = request.auth.uid;
  const db = admin.firestore();

  try {
    const userRef = db.doc(`users/${uid}`);
    const userSnap = await userRef.get();
    const existing =
      userSnap.exists && userSnap.data().referralCode
        ? String(userSnap.data().referralCode)
        : null;
    if (existing) {
      return {
        code: existing,
        shareUrl: `https://teebox-market.web.app/?ref=${existing}`,
      };
    }

    let code = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = randomReferralCode();
      const refRef = db.doc(`referrals/${candidate}`);
      try {
        const claimed = await db.runTransaction(async (tx) => {
          const snap = await tx.get(refRef);
          if (snap.exists) return false;
          tx.set(refRef, {
            userId: uid,
            code: candidate,
            usedBy: [],
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          return true;
        });
        if (claimed) {
          code = candidate;
          break;
        }
      } catch (txErr) {
        logger.warn(
          `generateReferralCode: tx attempt ${attempt} failed: ${txErr.message}`
        );
      }
    }

    if (!code) {
      logger.error(
        `generateReferralCode: could not mint unique code for ${uid} after 5 tries`
      );
      throw new HttpsError("internal", "Could not generate referral code");
    }

    await userRef.set({referralCode: code}, {merge: true});

    return {
      code,
      shareUrl: `https://teebox-market.web.app/?ref=${code}`,
    };
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    logger.error("generateReferralCode error", err);
    throw new HttpsError("internal", "Could not generate referral code");
  }
});

// ─────────────────────────────────────────────────────────────
// redeemReferralCredit — now an IDEMPOTENT BACKSTOP. The authoritative credit
// is applied synchronously inside confirmOrderDelivered (P1 referral fix,
// 2026-06-25) via lib/referral.applyReferralCreditIdempotent. This onUpdate
// trigger — unreliable per #34 — just re-applies through the same per-buyer
// marker-guarded helper (never double-credits). reconcileReferralCredits is
// the weekly self-heal.
exports.redeemReferralCredit = onDocumentUpdated(
  {document: "orders/{orderId}", ...LIGHT_TRIGGER},
  async (event) => {
    try {
      const after = event.data && event.data.after && event.data.after.data();
      if (!after) return;
      if (after.fulfillmentStatus !== "delivered") return;
      if (!after.buyerId) return;
      const db = admin.firestore();
      const {applyReferralCreditIdempotent} = require("./lib/referral");
      const r = await applyReferralCreditIdempotent(db, after.buyerId);
      if (r.applied) {
        logger.info(
          `redeemReferralCredit(backstop): credited buyer ${after.buyerId} ` +
          `+ referrer ${r.referrerId} (code ${r.code})`);
      }
    } catch (err) {
      logger.error("redeemReferralCredit error", err);
    }
  }
);

// reconcileReferralCredits — weekly self-heal. For every distinct buyer with a
// delivered order, runs the idempotent helper (no-op unless they have an
// unredeemed referral + a delivered purchase). Catches any credit lost to a
// dropped #34 event before the synchronous path existed.
exports.reconcileReferralCredits = onSchedule(
  {schedule: "0 5 * * 1", timeZone: "UTC", ...SCHEDULED_BATCH},
  async () => {
    const db = admin.firestore();
    const {applyReferralCreditIdempotent} = require("./lib/referral");
    const snap = await db.collection("orders")
      .where("fulfillmentStatus", "==", "delivered").get();
    const buyers = [...new Set(
      snap.docs.map((d) => (d.data() || {}).buyerId).filter(Boolean))];
    let credited = 0;
    for (const buyerId of buyers) {
      try {
        const r = await applyReferralCreditIdempotent(db, buyerId);
        if (r.applied) credited += 1;
      } catch (e) {
        logger.error(`reconcileReferralCredits: buyer ${buyerId} failed`, e);
      }
    }
    logger.info(
      `reconcileReferralCredits: ${buyers.length} buyers checked, ` +
      `${credited} credited`);
  }
);

// ─────────────────────────────────────────────────────────────
// notifyOnWatchlistPriceDrop (scheduled, every 4 hours)
//   For each listing whose ask price decreased since the last
//   recorded `lastPriceCheck` value, write a notification doc to
//   every user who has it in their watchlist. Uses a small
//   index doc (`pricesIndex/{listingId}`) to remember the
//   previous price between runs.
// ─────────────────────────────────────────────────────────────
exports.notifyOnWatchlistPriceDrop = onSchedule(
  {schedule: "every 4 hours", ...SCHEDULED_BATCH},
  async () => {
    try {
      const db = admin.firestore();
      const listingsSnap = await db.collection("listings")
        .where("status", "==", "active")
        .limit(500)
        .get();

      let notified = 0;
      const __testCtx = require("./lib/testAccounts").adminCtx();
      for (const doc of listingsSnap.docs) {
        const listing = doc.data();
        const ask = Number(listing.ask || 0);
        if (!ask) continue;
        // 2026-11-16: QA listings never notify real watchers.
        if (await require("./lib/testAccounts").isTestListing(listing, doc.id, __testCtx)) continue;

        const idxRef = db.collection("pricesIndex").doc(doc.id);
        const idx = await idxRef.get();
        const prev = idx.exists ? Number(idx.data().ask || 0) : 0;

        // Always update the index. Only notify if it dropped.
        await idxRef.set({ask, updatedAt: admin.firestore.FieldValue.serverTimestamp()}, {merge: true});
        if (prev <= 0 || ask >= prev) continue;

        // Find users who have this listing in their watchlist
        const watchSnap = await db.collectionGroup("watchlist")
          .where("listingId", "==", doc.id)
          .limit(200)
          .get();
        if (watchSnap.empty) continue;

        const drop = prev - ask;
        const pct = Math.round((drop / prev) * 100);

        const batch = db.batch();
        watchSnap.forEach((w) => {
          // Path is users/{uid}/watchlist/{listingId}; uid is parent.parent.id
          const uid = w.ref.parent.parent.id;
          if (uid === listing.sellerId) return; // don't notify the seller
          const notifRef = db.collection("users").doc(uid)
            .collection("notifications").doc();
          batch.set(notifRef, {
            kind: "price-drop",
            listingId: doc.id,
            listingTitle: listing.title || "Listing",
            previousAsk: prev,
            currentAsk: ask,
            dropAmount: drop,
            dropPct: pct,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            read: false,
          });
        });
        await batch.commit();
        notified += watchSnap.size;
      }

      logger.info(`notifyOnWatchlistPriceDrop: wrote ${notified} notification(s)`);
    } catch (err) {
      logger.error("notifyOnWatchlistPriceDrop error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// NSFW / SafeSearch helpers (Cloud Vision)
//
// Cloud Vision SafeSearch returns five signals on each image:
//   adult, racy, violence, medical, spoof
// each as one of:
//   VERY_UNLIKELY | UNLIKELY | POSSIBLE | LIKELY | VERY_LIKELY
//
// Policy: TeeBox is a public golf-gear marketplace. We block any image
// that is LIKELY/VERY_LIKELY **adult**, VERY_LIKELY **racy**, or
// VERY_LIKELY **violence**. We do NOT block on `medical` or `spoof` (would
// catch too many legitimate listings — clubhouse selfies, etc.).
//
// RACY THRESHOLD (loosened 2026-09-17): racy blocks at VERY_LIKELY only,
// not LIKELY. Cloud Vision's `racy` signal false-positives heavily on
// ordinary product photos (fabric, close-ups, skin-tone colors) — it had
// auto-hidden legit golf gear (a Scotty Cameron headcover, an Olympia
// Fields vest) at racy=LIKELY, invisible to buyers and the seller. adult
// stays strict (LIKELY+) — that's the real App Store / porn liability.
//
// COST NOTE: Cloud Vision SafeSearch billing is $1.50 per 1,000
// calls after the first 1,000 free per month. At 100 listings/mo
// (~3 photos each = 300 calls) → free tier covers it. At 10,000
// listings/mo (~30k calls) → ~$43.50/mo. Acceptable given the
// liability cost of leaving porn on a marketplace App Store
// reviewers visit. See MODERATION_RUNBOOK.md for the full math.
// ─────────────────────────────────────────────────────────────
const SAFE_SEARCH_BLOCK_LEVEL = new Set(["LIKELY", "VERY_LIKELY"]); // adult
const SAFE_SEARCH_RACY_BLOCK = new Set(["VERY_LIKELY"]); // racy (loosened — see above)
function isSafeForMarketplace(annotation) {
  if (!annotation) return true; // Vision API failed open — log + allow.
  const adult = annotation.adult || "VERY_UNLIKELY";
  const racy = annotation.racy || "VERY_UNLIKELY";
  const violence = annotation.violence || "VERY_UNLIKELY";
  if (SAFE_SEARCH_BLOCK_LEVEL.has(adult)) return false;
  if (SAFE_SEARCH_RACY_BLOCK.has(racy)) return false;
  if (violence === "VERY_LIKELY") return false;
  return true;
}
// Self-healing for listings hidden by an automated image check lives in
// lib/autoClearFlag.js — pure enough to unit-test without booting
// firebase-admin, and the safety rules (only ever clear an AUTOMATED flag,
// only on a re-scan that passed the same thresholds) are documented there.
const {
  clearAutoFlagIfClean,
  AUTO_FLAG_SOURCE,
} = require("./lib/autoClearFlag");
// A flagged listing is private (lib/listingVault): open it for the check, and
// close it again if it stays off sale. Any other listing is left alone.
async function releaseFlagIfClean(args) {
  try {
    const db = admin.firestore();
    const real = await VAULT.get(db, args.listingId);
    if (!real.exists || real.data().status !== "flagged") return false;
    return await VAULT.withOpen(db, args.listingId, () => clearAutoFlagIfClean(
        {db, FieldValue: admin.firestore.FieldValue, logger}, args));
  } catch (e) {
    logger.error("releaseFlagIfClean failed", args.listingId, e && e.message);
    return false;
  }
}

function describeSafeSearchTrip(annotation) {
  if (!annotation) return "unknown";
  const reasons = [];
  if (SAFE_SEARCH_BLOCK_LEVEL.has(annotation.adult)) reasons.push(`adult=${annotation.adult}`);
  if (SAFE_SEARCH_RACY_BLOCK.has(annotation.racy)) reasons.push(`racy=${annotation.racy}`);
  if (annotation.violence === "VERY_LIKELY") reasons.push(`violence=${annotation.violence}`);
  return reasons.join(",") || "unknown";
}

// SafeSearch lives in lib/safeSearch.js so there is exactly one copy of the
// retry logic (both optimizeListingPhoto and optimizePassportPhoto use it)
// and so it can be unit-tested with no network. See that file for the
// 2026-10-01 incident write-up.
const {runSafeSearchWithRetry} = require("./lib/safeSearch");

// We mirror flagged listings to a top-level `flaggedListings` collection
// that the admin queue UI queries directly.

// Generate 400px + 800px WebP derivatives of a listing photo and record their
// download URLs on the listing doc under photoVariants[index]. Grid/list/thumb
// then fetch a small image instead of the full 1600px original (the perf win).
// Variant files are written with optimized:"true" so they don't re-trigger
// optimizeListingPhoto. Best-effort: a throw here never blocks upload/moderation.
//   Index = the 2nd '_'-delimited token of the filename — uploads are
//   `listings/{uid}/{listingId}/{ts}_{i}_{safeName}` (index.html) and photos[i]
//   maps to it, so photoVariants[i] aligns with photos[i] on the client.
// Moved to ./lib/listingPhotoVariants (2026-10-16) so approveFlaggedListing
// and scripts/backfill-photo-variants.mjs encode variants with the SAME code
// path as this trigger. Signature unchanged for the call below.
const {writeListingPhotoVariants, SIZES: PHOTO_VARIANT_SIZES} = require("./lib/listingPhotoVariants");
const {pruneAtDeletion, flagStatus} = require("./lib/photoPrune");
// QA uploads are handled the same but alert nobody. The marks are ones a client
// can't set: a fixed QA uid or listing id, or isTest written by the server.
const isTestUpload = (listing, sellerId, listingId) => require("./lib/testAccounts")
    .isTestListingDoc({...(listing || {}), sellerId}, listingId);

// convertToWebp lives in ./lib/imageConvert so the optimizeListingPhoto trigger
// and scripts/backfill-heic.mjs share ONE implementation (no drift). It decodes
// JPEG/PNG/WebP/AVIF via sharp and Apple HEVC-HEIC via a heic-convert fallback,
// throwing IMG_DECODE_FAILED if neither can decode — see that file for detail.
const {convertToWebp} = require("./lib/imageConvert");

// ─────────────────────────────────────────────────────────────
// optimizeListingPhoto (Storage trigger)
//   Runs whenever a new image is uploaded to listings/{id}/photos.
//   Strips EXIF (privacy: removes geolocation), resizes to a sensible
//   max dimension, and rewrites as WebP. The original is replaced
//   in-place to keep URLs stable. Skips files that are already
//   processed (have a content-disposition or webp content-type).
//
//   After optimization, runs Cloud Vision SafeSearch. If the photo
//   is NSFW (adult/racy LIKELY+, or violence VERY_LIKELY), the file
//   is deleted from Storage and the parent listing is flagged for
//   manual review. See MODERATION_RUNBOOK.md.
// ─────────────────────────────────────────────────────────────
exports.optimizeListingPhoto = require("firebase-functions/v2/storage")
  .onObjectFinalized(
    // r346: RESEND_API_KEY bound so the "no photos left — please re-upload"
    // email can go out (sendEmail fails quiet without it). Deploy note: an
    // in-place update preserves bound secrets only if they were bound before;
    // the first deploy after this change needs
    //   --set-secrets=RESEND_API_KEY=RESEND_API_KEY:latest
    // r417 (2026-11-16): 2GiB + ONE photo per instance + 120s. At 1GiB with
    // concurrency 80, a 48MP iPhone HEIC (raw from a browser that can't
    // decode it) peaked at 1061MiB and the container was killed, taking the
    // listing's other photo down with it — neither was converted.
    {memory: "2GiB", cpu: 1, concurrency: 1, timeoutSeconds: 120,
      region: "us-east1", bucket: "teebox-market.firebasestorage.app",
      secrets: [RESEND_KEY]},
    async (event) => {
      const obj = event.data;
      if (!obj || !obj.name) return;
      // Only process listing photos.
      if (!obj.name.startsWith("listings/")) return;
      // Skip non-images and already-WebP files.
      const contentType = obj.contentType || "";
      if (!contentType.startsWith("image/")) return;
      // Our own output (the re-encoded original and its resized copies). Only
      // the server can set this mark: storage.rules refuse it from clients. A
      // file's NAME proves nothing, so it is not trusted (2026-11-23).
      if (obj.metadata && obj.metadata.optimized === "true") return;
      const bucket = admin.storage().bucket(obj.bucket);
      const file = bucket.file(obj.name);
      // Kept in outer scope so we can derive the small variants AFTER
      // SafeSearch confirms the image is safe — no variants of an NSFW image
      // we're about to delete.
      let baseSharp = null;
      // Hoisted so SafeSearch can scan these bytes directly instead of making
      // Vision re-fetch the object from GCS (incident 2026-10-01).
      let optimizedBytes = null;
      let convertFailed = false;
      let convertErr = null;
      try {
        const crypto = require("crypto");
        const [buf] = await file.download();
        const {baseSharp: bs, webp} = await convertToWebp(buf);
        baseSharp = bs;
        optimizedBytes = webp;
        // Preserve the client's download token if the finalize event carried
        // one, so URLs captured at upload time keep working; otherwise mint one.
        // (The previous in-place save omitted the token entirely — unlike the
        // variant save — which could invalidate the client's captured URL.)
        const token = (obj.metadata &&
            obj.metadata.firebaseStorageDownloadTokens) ||
            crypto.randomUUID();
        await file.save(webp, {
          metadata: {
            contentType: "image/webp",
            cacheControl: "public, max-age=31536000",
            metadata: {optimized: "true", firebaseStorageDownloadTokens: token},
          },
          resumable: false,
        });
        logger.info(`optimized ${obj.name} → ${webp.length} bytes`);
      } catch (err) {
        convertFailed = true;
        convertErr = err;
        logger.error("optimizeListingPhoto convert failed (fail-loud)",
            obj.name, err && err.message);
      }

      // FAIL LOUD: if we could not decode/convert the image, do NOT leave the
      // unrenderable original in place and proceed as if done — that is exactly
      // how raw image/heic used to reach buyers as broken placeholders. Flag the
      // listing with a distinct reason and stop; there is no point running
      // SafeSearch on bytes we cannot even decode.
      if (convertFailed) {
        const fparts = obj.name.split("/");
        if (fparts.length < 4) return;
        const fSellerId = fparts[1];
        const fListingId = fparts[2];
        const reason = "image_process_error";
        const db = admin.firestore();
        const listingRef = db.collection("listings").doc(fListingId);
        let listingData = null;
        try {
          await VAULT.withOpen(db, listingRef.id, async () => {
            const snap = await listingRef.get();
            if (!snap.exists) return;
            listingData = snap.data();
            VAULT.assertOpen(listingData);
            await listingRef.update({
              ...flagStatus(listingData),
              moderationFlags: {
                reason,
                source: AUTO_FLAG_SOURCE,
                flaggedAt: admin.firestore.FieldValue.serverTimestamp(),
                offendingPath: obj.name,
              },
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          });
        } catch (e) {
          logger.error("imageProcessError: listing flag write failed",
              fListingId, e);
        }
        try {
          const data = listingData || {};
          await db.collection("flaggedListings").doc(fListingId).set({
            listingId: fListingId, sellerId: fSellerId,
            title: data.title || "(unknown)",
            brand: data.brand || "",
            photos: data.photos || [],
            reason,
            offendingPath: obj.name,
            status: "pending",
            flaggedAt: admin.firestore.FieldValue.serverTimestamp(),
          }, {merge: true});
        } catch (e) {
          logger.error("imageProcessError: flaggedListings write failed",
              fListingId, e);
        }
        try {
          await db.collection("users").doc(fSellerId)
              .collection("notifications").add({
                kind: "listing-under-review",
                subject: "Photo couldn't be processed",
                body: "One of your listing photos is in an unsupported format " +
                  "and couldn't be processed. Please re-upload it as a JPEG or " +
                  "PNG so buyers can see it.",
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                read: false,
              });
        } catch (e) {
          logger.error("imageProcessError: seller notify failed", fListingId, e);
        }
        try {
          if (!isTestUpload(listingData, fSellerId, fListingId)) await opsAlert("warn",
              "Listing image could not be decoded/converted — flagged " +
              "(fail-loud)",
              {listingId: fListingId, sellerId: fSellerId, path: obj.name,
                err: convertErr && convertErr.message});
        } catch (_e) { /* best-effort */ }
        return;
      }

      // ── Cloud Vision SafeSearch ──
      // Path is `listings/{sellerId}/{listingId}/{file}`.
      const parts = obj.name.split("/");
      if (parts.length < 4) return;
      const sellerId = parts[1];
      const listingId = parts[2];
      let safeSearch = null;
      let scanFailed = false;
      try {
        const {annotation, error} = await runSafeSearchWithRetry(
            optimizedBytes,
            `gs://${obj.bucket}/${obj.name}`,
            "optimizeListingPhoto");
        if (error) throw error;
        safeSearch = annotation;
      } catch (err) {
        logger.error(
            "SafeSearch failed after retries — failing closed (flag for review)",
            obj.name, err && err.message);
        scanFailed = true;
      }
      // FAIL CLOSED (was: fail OPEN / silent pass). If Vision threw after
      // retries OR returned no annotation, we cannot verify the image — so we
      // do NOT let it sail through. Flag the listing for review via the same
      // admin queue as NSFW, but do NOT delete the photo (we can't confirm it's
      // unsafe — a human/retry clears it). Distinct reason so the queue shows
      // "scan failed" vs an NSFW trip.
      if (scanFailed || !safeSearch) {
        const reason = "image_scan_error";
        const db = admin.firestore();
        const listingRef = db.collection("listings").doc(listingId);
        let listingData = null;
        try {
          await VAULT.withOpen(db, listingRef.id, async () => {
            const snap = await listingRef.get();
            if (!snap.exists) return;
            listingData = snap.data();
            VAULT.assertOpen(listingData);
            await listingRef.update({
              ...flagStatus(listingData),
              moderationFlags: {
                reason,
                source: AUTO_FLAG_SOURCE,
                flaggedAt: admin.firestore.FieldValue.serverTimestamp(),
                offendingPath: obj.name,
              },
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          });
        } catch (e) {
          logger.error("imageScanError: listing flag write failed", listingId, e);
        }
        try {
          const data = listingData || {};
          await db.collection("flaggedListings").doc(listingId).set({
            listingId, sellerId,
            title: data.title || "(unknown)",
            brand: data.brand || "",
            photos: data.photos || [],
            reason,
            offendingPath: obj.name,
            status: "pending",
            flaggedAt: admin.firestore.FieldValue.serverTimestamp(),
          }, {merge: true});
        } catch (e) {
          logger.error("imageScanError: flaggedListings write failed", listingId, e);
        }
        try {
          await db.collection("users").doc(sellerId)
              .collection("notifications").add({
                kind: "listing-under-review",
                subject: "Listing under review",
                body: "We're double-checking a photo on your listing, so it " +
                  "isn't visible yet. We'll restore it shortly.",
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                read: false,
              });
        } catch (e) {
          logger.error("imageScanError: seller notify failed", listingId, e);
        }
        try {
          if (!isTestUpload(listingData, sellerId, listingId)) await opsAlert("warn",
              "Listing image scan failed — flagged for review (fail-closed)",
              {listingId, sellerId, path: obj.name});
        } catch (_e) { /* best-effort */ }
        return;
      }

      if (isSafeForMarketplace(safeSearch)) {
        // Safe — generate the small WebP variants (400/800px) for fast
        // grid/list/thumb loads and record them on the listing. Best-effort.
        if (baseSharp) {
          try {
            await writeListingPhotoVariants(bucket, obj.name, listingId, baseSharp);
          } catch (e) {
            logger.error("photoVariants write failed", obj.name, e && e.message);
          }
        }
        // Self-heal: if an automated check previously hid this listing, a
        // clean re-scan releases it. Without this a seller had no way out —
        // firestore.rules blocks the status transition and updateListing
        // never touches status, so re-uploading a good photo changed nothing
        // and the listing stayed invisible until an admin intervened.
        await releaseFlagIfClean(
            {listingId, sellerId, objPath: obj.name, annotation: safeSearch});
        return;
      }

      const reason = describeSafeSearchTrip(safeSearch);
      logger.warn("moderation: NSFW photo flagged", {
        path: obj.name,
        sellerId,
        listingId,
        reason,
        signals: safeSearch,
      });

      // 1. Delete the offending photo immediately.
      try {
        await file.delete({ignoreNotFound: true});
      } catch (e) {
        logger.error("moderation: photo delete failed", obj.name, e);
      }

      // 2. Flag the parent listing — only if it still exists. The
      //    text-side moderateListingOnCreate may have already deleted
      //    the doc; in that case we don't want to recreate an orphan
      //    via merge:true. We also short-circuit the rest if so.
      //
      //    r346: the SAME write prunes the deleted object's URL out of
      //    photos[] (and re-keys photoVariants) and records it under
      //    moderationFlags.removedPhotoUrl. Before this, approving a
      //    false positive re-activated a listing that still pointed at an
      //    object we had deleted (2026-09-14 vest; found via the Meta feed
      //    2026-10-16). If nothing is left, the reason becomes
      //    "no_photos" — the listing stays hidden until the seller
      //    re-uploads; approval alone cannot make it visible.
      const db = admin.firestore();
      const listingRef = db.collection("listings").doc(listingId);
      let listingData = null;
      let pruned = {update: null, empty: false, removedUrl: null};
      try {
        const found = await VAULT.withOpen(db, listingId, async () => {
          const snap = await listingRef.get();
          if (!snap.exists) return false;
          listingData = snap.data();
          VAULT.assertOpen(listingData);
          pruned = pruneAtDeletion(listingData, obj.name,
              {reason, source: AUTO_FLAG_SOURCE, signals: safeSearch || {}});
          pruned.update.moderationFlags.flaggedAt = admin.firestore.FieldValue.serverTimestamp();
          pruned.update.updatedAt = admin.firestore.FieldValue.serverTimestamp();
          await listingRef.update(pruned.update);
          logger.info("moderation: photo pruned from listing", {
            listingId, removedUrl: !!pruned.removedUrl,
            photosLeft: (pruned.update.photos || listingData.photos || []).length,
          });
          return true;
        });
        if (!found) {
          logger.info("moderation: listing already gone, skipping flag", listingId);
          return;
        }
      } catch (e) {
        logger.error("moderation: listing flag write failed", listingId, e);
      }
      const photosLeft = (pruned.update && pruned.update.photos) || (listingData && listingData.photos) || [];
      const queueReason = pruned.empty ? "no_photos" : reason;

      // 3. Mirror into flaggedListings/{listingId} for the admin
      //    queue UI to read (admin queue queries this collection,
      //    not the listings collection — keeps the moderation
      //    surface area tight). listingData is set in step 2 only
      //    if the listing still existed; default to {} otherwise.
      try {
        const data = listingData || {};
        await db.collection("flaggedListings").doc(listingId).set({
          listingId,
          sellerId,
          title: data.title || "(unknown)",
          brand: data.brand || "",
          photos: photosLeft,          // what is actually left, not the pre-delete array
          reason: queueReason,
          tripReason: reason,
          signals: safeSearch || {},
          offendingPath: obj.name,
          removedPhotoUrl: pruned.removedUrl || null,
          status: "pending",
          flaggedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, {merge: true});
      } catch (e) {
        logger.error("moderation: flaggedListings write failed", listingId, e);
      }

      // 4. Notify the seller. In-app always (pushNotificationDispatch
      //    forwards it as FCM when they have tokens). When the listing has
      //    NO photos left it cannot come back on its own, so the notice
      //    says so plainly and the same message also goes out by email —
      //    the one case where silence would strand the listing.
      const noticeBody = pruned.empty ?
        "The photo on your listing couldn't be approved and was removed, so the " +
        "listing is hidden. Please re-upload a photo of the item from My Shop " +
        "and it will go live again." :
        "One of your photos couldn't be approved automatically and was removed. " +
        "Our team is taking a look at the listing.";
      try {
        await db.collection("users").doc(sellerId)
          .collection("notifications").add({
            kind: "listing-under-review",
            subject: pruned.empty ? "Please re-upload a photo" : "Listing under review",
            body: noticeBody,
            listingId,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            read: false,
          });
      } catch (e) {
        logger.error("moderation: seller notification failed", sellerId, e);
      }
      if (pruned.empty) {
        try {
          const {resolveUserEmail} = require("./lib/emailRecipient");
          const {email} = await resolveUserEmail(sellerId, null, (u) => admin.auth().getUser(u));
          if (email) {
            let Tpl = null;
            try {
              Tpl = require("./emails-build/transactional/ListingPhotoRemoved");
            } catch (_e) {
              Tpl = null;
            }
            const ctx = {listingId, title: (listingData && listingData.title) || "your listing"};
            await require("./lib/email").sendEmail({
              to: email,
              uid: sellerId,
              subject: Tpl && Tpl.subject ? Tpl.subject(ctx) : "Please re-upload a photo for your TeeBox listing",
              react: Tpl ? Tpl(ctx) : null,
              html: Tpl ? null : `<p>${noticeBody}</p>`,
              category: "transactional",
              template: "ListingPhotoRemoved",
              idempotencyKey: `listing-photo-removed-${listingId}`,
            });
          } else {
            logger.warn("moderation: no seller email for re-upload notice", {sellerId, listingId});
          }
        } catch (e) {
          logger.error("moderation: re-upload email failed", sellerId, e);
        }
      }
    }
  );

// ─────────────────────────────────────────────────────────────
// createIdentitySession (callable)
//   Creates a Stripe Identity Verification Session. Returned
//   client_secret + url is used by the iOS / web client to embed
//   the verification flow. We mark the user as `identityPending`
//   and only flip to `identityVerified=true` when the
//   stripeIdentityWebhook receives `identity.verification_session.verified`.
// ─────────────────────────────────────────────────────────────
exports.createIdentitySession = onCall(
  {secrets: [stripeSecret]},
  async (request) => {
    const auth = request.auth;
    if (!auth) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }
    const uid = auth.uid;
    try {
      const s = stripe(stripeSecret.value());
      const session = await s.identity.verificationSessions.create({
        type: "document",
        metadata: {uid},
        options: {
          document: {
            require_id_number: false,
            require_live_capture: true,
            require_matching_selfie: true,
          },
        },
      });
      await admin.firestore().collection("users").doc(uid).set({
        identityPending: true,
        identitySessionId: session.id,
        identityRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
      return {
        url: session.url,
        clientSecret: session.client_secret,
      };
    } catch (err) {
      logger.error("createIdentitySession error", err);
      throw new HttpsError("internal", "Could not start verification.");
    }
  }
);

// ─────────────────────────────────────────────────────────────
// pushNotificationDispatch (Firestore trigger) — LEGACY FAN-OUT
//
// Fires on every users/{uid}/notifications/{notifId} doc create and
// sends an FCM multicast. This path was the original push pipeline
// (pre pushTriggers.js). Once functions/pushTriggers.js shipped the
// new direct producers (pushOnOfferCreated / pushOnOfferUpdated /
// pushOnNewMessage / pushOnOrderCreated), this trigger started
// double-sending: the JS callers in this file write the notification
// doc AND fire the new push trigger, so the user got two pushes for
// the same event.
//
// Behaviour:
//   * config/features.legacyPushDispatch === true  → send FCM (legacy)
//   * field missing OR === false (default)          → skip FCM send,
//     but STILL leave the notification doc in place so the in-app
//     notification center keeps working
//
// To re-enable temporarily (rollback):
//   firebase firestore:set config/features '{"legacyPushDispatch": true}' \
//     --merge --project teebox-market
// ─────────────────────────────────────────────────────────────
exports.pushNotificationDispatch = onDocumentCreated(
  {document: "users/{uid}/notifications/{notifId}", ...LIGHT_TRIGGER},
  async (event) => {
    try {
      const uid = event.params.uid;
      const data = event.data && event.data.data();
      if (!data) return;
      const db = admin.firestore();

      // Legacy duplicate-fan-out kill-switch. The new direct producers
      // in functions/pushTriggers.js are now the canonical FCM senders
      // for offers + messages + orders. We still want the notification
      // doc to exist (the in-app notification center reads it), so we
      // bail BEFORE the messaging.sendEachForMulticast call but AFTER
      // the trigger has fired.
      try {
        const cfgSnap = await db.doc("config/features").get();
        const legacyPushEnabled = cfgSnap.exists &&
          cfgSnap.data().legacyPushDispatch === true;
        if (!legacyPushEnabled) {
          return;
        }
      } catch (_cfgErr) {
        // Fail closed: if we can't read the flag, default to OFF.
        // Better to miss one legacy push than double-send every push.
        return;
      }

      // 2026-11-16: never push about a QA listing (lib/testAccounts).
      if (data.listingId) {
        const tl = require("./lib/testAccounts");
        if (await tl.isTestListingId(data.listingId, tl.adminCtx())) return;
      }

      const tokensSnap = await db.collection("users").doc(uid)
        .collection("fcmTokens").get();
      if (tokensSnap.empty) return;

      // Compose a short notification body based on the notification kind.
      let title = "TeeBox";
      let body = "You have a new notification";
      if (data.kind === "price-drop") {
        title = `Price drop on ${data.listingTitle || "your watchlist"}`;
        body = `Now $${data.currentAsk} (was $${data.previousAsk}, -${data.dropPct}%)`;
      } else if (data.kind === "saved-search-match") {
        title = data.searchName
          ? `New match for "${data.searchName}"`
          : "New listing matches your saved search";
        const priceStr = (data.listingPrice != null)
          ? ` — $${data.listingPrice}`
          : "";
        body = `${data.listingTitle || "Tap to view"}${priceStr}`;
      } else if (data.kind === "offer-received") {
        title = `New offer: $${data.amount}`;
        body = `From ${data.buyerName || "a buyer"} on ${data.listingTitle || "your listing"}`;
      } else if (data.kind === "offer-accepted") {
        title = "Offer accepted!";
        body = `${data.sellerName || "The seller"} accepted your $${data.amount} offer.`;
      } else if (data.kind === "offer-declined") {
        title = "Offer declined";
        body = `${data.sellerName || "The seller"} passed on your $${data.amount} offer.`;
      } else if (data.kind === "offer-countered") {
        title = `Counter offer: $${data.counterAmount}`;
        body = `${data.sellerName || "The seller"} countered your offer.`;
      } else if (data.kind === "new-message") {
        title = `New message from ${data.fromName || "buyer"}`;
        body = data.preview || "Tap to read";
      } else if (data.kind === "order-placed") {
        title = `You sold ${data.listingTitle || "an item"}`;
        body = `$${data.amount} — ship within 3 business days.`;
      } else if (data.kind === "order-shipped") {
        title = `Your ${data.listingTitle || "order"} shipped`;
        body = data.trackingNumber
          ? `${data.carrier || "Carrier"} · ${data.trackingNumber}`
          : "On its way!";
      } else if (data.kind === "order-delivered") {
        title = "Order delivered";
        body = `${data.listingTitle || "Your item"} reached the buyer. Payout incoming.`;
      } else if (data.kind === "review-received") {
        title = `New ${data.rating || ""}★ review`;
        body = data.preview || "Tap to read your review.";
      }

      const tokens = [];
      tokensSnap.forEach((t) => tokens.push(t.id));
      const resp = await admin.messaging().sendEachForMulticast({
        tokens,
        notification: {title, body},
        data: {
          kind: String(data.kind || ""),
          // Mirror kind to a snake_case `type` for native handlers that
          // key off the saved-search-match payload (saved_search_match).
          type: String(data.kind || "").replace(/-/g, "_"),
          listingId: String(data.listingId || ""),
          savedSearchId: String(data.searchId || ""),
          notificationId: String(event.params.notifId),
        },
      });

      // Prune dead tokens.
      const dead = [];
      resp.responses.forEach((r, i) => {
        if (!r.success && r.error &&
            (r.error.code === "messaging/registration-token-not-registered" ||
             r.error.code === "messaging/invalid-registration-token")) {
          dead.push(tokens[i]);
        }
      });
      if (dead.length) {
        const batch = db.batch();
        dead.forEach((t) => batch.delete(
          db.collection("users").doc(uid).collection("fcmTokens").doc(t)
        ));
        await batch.commit();
        logger.info(`pruned ${dead.length} dead FCM token(s) for ${uid}`);
      }
    } catch (err) {
      logger.error("pushNotificationDispatch error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// Email + push fan-out helpers
//   Each user-facing event (order placed/shipped/delivered, offer
//   received/responded, message received, review received) writes a
//   notification doc (which fires pushNotificationDispatch) AND, when
//   RESEND_API_KEY is configured, sends a transactional email via
//   Resend. Email failure never blocks push — they're independent.
// ─────────────────────────────────────────────────────────────
// RESEND_KEY is hoisted to the top of this file (line ~20) so it's
// available to stripeWebhook's secrets[] binding. Keep this reference
// here as documentation; the const is declared once at the top.
const FROM_EMAIL = "TeeBox <noreply@mail.teeboxmarket.com>";
const APP_URL = "https://teeboxmarket.com";

// Canonical email sender + React Email template loader. Used by the
// migrated producers below (SignupWelcome, NewMessageDigest, OfferCreated,
// OfferUpdated, sendBrandedPasswordReset, sendBrandedVerification) in
// place of the legacy `emailShell()` + local `sendEmail()` path, which
// renders a footer with NO physical address and NO unsubscribe link
// (CAN-SPAM exposure). `sendEmail` from lib/email.js handles consent
// gating, recordSend, suppression, and unsubscribe-footer rendering via
// the canonical <Base/> layout.
// Lazy-init via thin wrapper — defers loading lib/email (and its Resend
// SDK chain) until first send. Keeps deploy-time discovery scan fast.
function sendEmailCanonical(...args) {
  return require("./lib/email").sendEmail(...args);
}

// Lazy-require compiled email templates from emails-build/. Matches the
// loader pattern in emailTriggers.js — falls back to raw ./emails/
// (which won't render but lets node --check pass during partial rollout).
function loadEmailTemplate(category, name) {
  try {
    return require(`./emails-build/${category}/${name}`);
  } catch (e1) {
    try {
      return require(`./emails/${category}/${name}`);
    } catch (e2) {
      logger.warn(`loadEmailTemplate ${category}/${name} failed`, e2.message);
      return null;
    }
  }
}

async function lookupUser(uid) {
  if (!uid) return null;
  const db = admin.firestore();
  const [authUser, profileSnap] = await Promise.all([
    admin.auth().getUser(uid).catch(() => null),
    db.collection("users").doc(uid).get().catch(() => null),
  ]);
  return {
    uid,
    email: authUser ? authUser.email : null,
    displayName: (profileSnap && profileSnap.exists && profileSnap.data().displayName) ||
      (authUser && authUser.displayName) || "TeeBox member",
  };
}

async function writeNotification(uid, doc) {
  if (!uid) return;
  const db = admin.firestore();
  await db.collection("users").doc(uid).collection("notifications").add({
    ...doc,
    userId: uid,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    read: false,
  });
}

// Lightweight branded email shell. Inline styles only (Gmail strips
// <style> blocks). Cream + green palette mirrors the app.
function emailShell(headline, bodyHtml, ctaLabel, ctaUrl) {
  const cta = ctaLabel && ctaUrl
    ? `<p style="margin:28px 0 0;text-align:center;">
         <a href="${ctaUrl}" style="display:inline-block;background:#1f4827;color:#fff;
            text-decoration:none;font-weight:600;padding:13px 28px;border-radius:50px;">
           ${ctaLabel}
         </a>
       </p>`
    : "";
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f6f2e8;
    font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1a1a1a;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f2e8;padding:32px 16px;">
      <tr><td align="center">
        <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.06);">
          <tr><td style="background:#14301a;padding:24px;text-align:center;">
            <span style="font-family:Georgia,serif;font-style:italic;font-weight:700;font-size:28px;color:#e7d28a;">TeeBox</span>
          </td></tr>
          <tr><td style="padding:32px 28px 16px;">
            <h1 style="margin:0 0 16px;font-size:22px;font-weight:700;color:#14301a;">${headline}</h1>
            ${bodyHtml}
            ${cta}
          </td></tr>
          <tr><td style="padding:24px 28px 28px;border-top:1px solid #f0eadb;color:#777;font-size:12px;line-height:1.5;text-align:center;">
            TeeBox · The peer-to-peer marketplace for golfers<br/>
            <a href="${APP_URL}/support" style="color:#1f4827;">Help</a> ·
            <a href="${APP_URL}/privacy.html" style="color:#1f4827;">Privacy</a>
          </td></tr>
        </table>
      </td></tr>
    </table></body></html>`;
}

// REMOVED (2026-06): the legacy consent-bypassing `sendEmail({to,subject,html})`
// — it skipped the recordSend / GDPR-consent / suppression / unsubscribe path
// in lib/email.js. It had no remaining callers (every producer already uses
// sendEmailCanonical → lib/email.sendEmail). Nothing sends email outside the
// consented/unsubscribe-aware path now. (emailShell above is its dead body
// helper, left inert; remove in a tidy-up.)

// ─────────────────────────────────────────────────────────────
// Legacy order email triggers removed (2026-05-13)
//   `notifyOnOrderCreated` and `notifyOnOrderUpdated` were duplicate
//   senders alongside the JSX path in emailTriggers.js
//   (`onOrderCreatedEmail`, `onOrderShippingStatusEmail`,
//   `onOrderLabelEmail`). They also bypassed `preflightAllowed`
//   (no unsubscribe footer / physical address / GDPR consent gate).
//   The canonical replacements live in `functions/emailTriggers.js`
//   and render through React Email templates that include compliant
//   footers. The `trackingUrl` helper went with them — only the
//   legacy shipped-email body referenced it.
// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
// notifyOnOfferCreated — push + email seller when a buyer offers
// ─────────────────────────────────────────────────────────────
exports.notifyOnOfferCreated = onDocumentCreated(
  {document: "offers/{offerId}", secrets: [RESEND_KEY], ...EMAIL_TRIGGER},
  async (event) => {
    try {
      const offer = event.data && event.data.data();
      if (!offer || !offer.sellerId) return;
      const db = admin.firestore();
      const [seller, buyer, listingSnap] = await Promise.all([
        lookupUser(offer.sellerId),
        lookupUser(offer.buyerId),
        offer.listingId ? VAULT.get(db, offer.listingId).catch(() => null) : null,
      ]);
      const listing = (listingSnap && listingSnap.exists) ? listingSnap.data() : {};
      const listingTitle = listing.title || "your listing";

      await writeNotification(offer.sellerId, {
        kind: "offer-received",
        listingId: offer.listingId,
        offerId: event.params.offerId,
        listingTitle,
        amount: Number(offer.amount || 0),
        buyerName: (buyer && buyer.displayName) || "a buyer",
      });
      if (seller && seller.email) {
        // Render via canonical <Base/> layout (lib/email.js + emails-build).
        // The legacy `emailShell` path had no physical address or unsub
        // link (CAN-SPAM exposure). This template lives at
        // functions/emails/transactional/OfferCreated.jsx.
        const OfferCreatedTpl =
          loadEmailTemplate("transactional", "OfferCreated");
        const ctx = {
          seller: {
            uid: offer.sellerId,
            displayName: seller.displayName,
            firstName: (seller.displayName || "").split(" ")[0] || "",
          },
          buyer: {
            uid: offer.buyerId,
            displayName: (buyer && buyer.displayName) || "A buyer",
          },
          listing: {
            id: offer.listingId,
            title: listingTitle,
          },
          offer: {
            id: event.params.offerId,
            amount: Number(offer.amount || 0),
          },
        };
        const subject = (OfferCreatedTpl && OfferCreatedTpl.subject) ?
          OfferCreatedTpl.subject(ctx) : `New offer on ${listingTitle}`;
        await sendEmailCanonical({
          to: seller.email,
          subject,
          react: OfferCreatedTpl ? OfferCreatedTpl(ctx) : null,
          category: "transactional",
          uid: offer.sellerId,
          template: "OfferCreated",
        });
      }
    } catch (err) {
      logger.error("notifyOnOfferCreated error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// notifyOnOfferUpdated — push + email buyer on accept/decline/counter
// ─────────────────────────────────────────────────────────────
exports.notifyOnOfferUpdated = onDocumentUpdated(
  {document: "offers/{offerId}", secrets: [RESEND_KEY], ...EMAIL_TRIGGER},
  async (event) => {
    try {
      const before = event.data.before.data();
      const after = event.data.after.data();
      if (!before || !after) return;
      if (before.status === after.status) return;
      if (!["accepted", "declined", "countered"].includes(after.status)) return;
      const db = admin.firestore();
      const [buyer, seller, listingSnap] = await Promise.all([
        lookupUser(after.buyerId),
        lookupUser(after.sellerId),
        after.listingId ? VAULT.get(db, after.listingId).catch(() => null) : null,
      ]);
      const listing = (listingSnap && listingSnap.exists) ? listingSnap.data() : {};
      const listingTitle = listing.title || "the listing";
      const sellerName = (seller && seller.displayName) || "The seller";

      const kind = after.status === "accepted" ? "offer-accepted"
        : after.status === "declined" ? "offer-declined"
        : "offer-countered";
      // 2026-11-30: an offer accepted by a seller who can't take payment yet
      // can't be paid. The buyer gets the "waiting" email (no Pay now), their
      // interest is recorded so they hear the moment the seller is ready, and
      // the seller is nudged (in-app + push + email) with the accepted
      // amount. Read fresh; when the read fails the buyer gets the ordinary
      // email (checkout refuses safely either way).
      let sellerWaiting = false;
      if (after.status === "accepted" && after.sellerId) {
        try {
          const ss = await db.collection("users").doc(after.sellerId).get();
          sellerWaiting = !(ss.exists && ss.data().stripeChargesEnabled === true);
        } catch (_e) {
          sellerWaiting = false;
        }
      }
      await writeNotification(after.buyerId, {
        kind, listingId: after.listingId, offerId: event.params.offerId,
        listingTitle, sellerName,
        amount: Number(after.amount || 0),
        counterAmount: Number(after.counterAmount || 0),
        ...(sellerWaiting ? {sellerNotReady: true} : {}),
      });
      if (sellerWaiting) {
        // Never throws.
        await require("./lib/listFirstCore").buyerWaiting({
          listingId: after.listingId, buyerId: after.buyerId,
          acceptedOffer: {id: event.params.offerId, amount: Number(after.amount || 0)},
        });
      }

      if (buyer && buyer.email) {
        // Render via canonical <Base/> layout. Template handles the three
        // status variants (accepted/declined/countered) internally.
        const OfferUpdatedTpl =
          loadEmailTemplate("transactional", "OfferUpdated");
        const ctx = {
          buyer: {
            uid: after.buyerId,
            displayName: (buyer && buyer.displayName) || "there",
            firstName: ((buyer && buyer.displayName) || "").split(" ")[0] || "",
          },
          seller: {
            uid: after.sellerId,
            displayName: sellerName,
          },
          listing: {
            id: after.listingId,
            title: listingTitle,
          },
          offer: {
            id: event.params.offerId,
            amount: Number(after.amount || 0),
            counterAmount: Number(after.counterAmount || 0),
          },
          status: after.status,
          waiting: sellerWaiting,
        };
        const subject = (OfferUpdatedTpl && OfferUpdatedTpl.subject) ?
          OfferUpdatedTpl.subject(ctx) :
          (after.status === "accepted" ? `Offer accepted: ${listingTitle}` :
            after.status === "declined" ? `Offer declined: ${listingTitle}` :
              `Counter offer on ${listingTitle}`);
        await sendEmailCanonical({
          to: buyer.email,
          subject,
          react: OfferUpdatedTpl ? OfferUpdatedTpl(ctx) : null,
          category: "transactional",
          uid: after.buyerId,
          template: "OfferUpdated",
        });
      }
    } catch (err) {
      logger.error("notifyOnOfferUpdated error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// notifyOnNewMessage — push (immediate) + email (when not online)
// ─────────────────────────────────────────────────────────────
// Throttle window: a recipient receives at most one email per
// (thread × 4 hours). Subsequent messages within the window bump only
// the in-app notification + a pending-count doc, so the next email
// can advertise "N+1 new messages" rather than spamming inboxes.
const MESSAGE_EMAIL_THROTTLE_MS = 4 * 60 * 60 * 1000;

exports.notifyOnNewMessage = onDocumentCreated(
  {document: "conversations/{cid}/messages/{messageId}", secrets: [RESEND_KEY], ...EMAIL_TRIGGER},
  async (event) => {
    try {
      const msg = event.data && event.data.data();
      if (!msg) return;
      const db = admin.firestore();
      const FieldValue = admin.firestore.FieldValue;
      const conversationId = event.params.cid;
      const messageId = event.params.messageId;
      const senderId = msg.senderId || msg.fromUid;
      // Resolve the recipient from the parent conversation. Client only
      // writes {senderId, text, createdAt} on the message itself
      // (index.html sendMessage), so participants live on the conv doc.
      let recipientUid = msg.recipientId || msg.toUid;
      let listingId = msg.listingId || null;
      if (!recipientUid || !listingId) {
        const conv = await db.collection("conversations").doc(conversationId).get();
        if (conv.exists) {
          const c = conv.data();
          if (!recipientUid) {
            recipientUid = (c.participants || []).find((p) => p !== senderId);
          }
          if (!listingId) listingId = c.listingId || null;
        }
      }
      if (!recipientUid) return;
      if (recipientUid === senderId) return;
      const [recipient, sender] = await Promise.all([
        lookupUser(recipientUid),
        lookupUser(senderId),
      ]);
      const fromName = (sender && sender.displayName) || "A buyer";
      const preview = String(msg.text || msg.body || "").slice(0, 120);

      // In-app notification ALWAYS fires (badge / inbox dot). Routed through
      // the seam — behavior-preserving (notify writes the same doc shape).
      await notify({
        recipientUid,
        inApp: {
          kind: "new-message",
          listingId,
          conversationId,
          fromName,
          preview,
        },
      });

      // Phone-only / no-email recipients: nothing else to do.
      if (!recipient || !recipient.email) return;

      // ── Throttling: read the recipient's last-email-sent timestamp for
      // this thread. If we're inside the 4-hour cooldown, bump a
      // pending-count doc and exit (no email send).
      const userRef = db.doc(`users/${recipientUid}`);
      const pendingRef = db
        .collection("conversations").doc(conversationId)
        .collection("pendingNotifyCounts").doc(recipientUid);

      const now = Date.now();
      const userSnap = await userRef.get();
      const lastByThread =
        (userSnap.exists && userSnap.data().lastMessageNotificationByThread) || {};
      const lastAt = lastByThread[conversationId];
      const lastAtMs =
        (lastAt && typeof lastAt.toMillis === "function" && lastAt.toMillis()) ||
        (typeof lastAt === "number" ? lastAt : 0);

      if (lastAtMs && (now - lastAtMs) < MESSAGE_EMAIL_THROTTLE_MS) {
        await pendingRef.set({
          count: FieldValue.increment(1),
          lastMessageId: messageId,
          lastAt: FieldValue.serverTimestamp(),
        }, {merge: true});
        logger.info(
          `notifyOnNewMessage: throttled — last email ${Math.round((now - lastAtMs) / 60000)}m ago ` +
          `for ${recipientUid} in ${conversationId}`,
        );
        return;
      }

      // Outside the cooldown (or first message): include any pending
      // batched count in the subject, then send + clear the pending doc.
      let batchedCount = 0;
      try {
        const pendingSnap = await pendingRef.get();
        if (pendingSnap.exists) {
          batchedCount = Number(pendingSnap.data().count || 0);
        }
      } catch (e) {
        logger.warn("notifyOnNewMessage: pending read failed", e);
      }

      // Render via canonical <Base/> layout (NewMessageDigest.jsx). Replaces
      // the legacy `emailShell` body which lacked the compliant footer.
      const totalNew = batchedCount + 1;
      const NewMessageDigestTpl =
        loadEmailTemplate("transactional", "NewMessageDigest");
      const ctx = {
        recipient: {
          uid: recipientUid,
          displayName: (recipient && recipient.displayName) || "",
        },
        fromName,
        preview,
        totalNew,
      };
      const subject = (NewMessageDigestTpl && NewMessageDigestTpl.subject) ?
        NewMessageDigestTpl.subject(ctx) :
        (totalNew > 1 ?
          `${totalNew} new messages from ${fromName}` :
          `New message from ${fromName}`);
      // Email via the seam — behavior-preserving (notify → lib/email.sendEmail,
      // which sendEmailCanonical already wraps; same consent/unsubscribe path).
      await notify({
        recipientUid,
        email: {
          to: recipient.email,
          subject,
          react: NewMessageDigestTpl ? NewMessageDigestTpl(ctx) : null,
          category: "transactional",
          uid: recipientUid,
          template: "NewMessageDigest",
        },
      });

      // Stamp the watermark (per-thread) so the next 4 hours are silent.
      await userRef.set({
        lastMessageNotificationByThread: {[conversationId]: FieldValue.serverTimestamp()},
      }, {merge: true});

      // Clear the batched-count doc — it's been folded into the email we
      // just sent.
      if (batchedCount > 0) {
        try {
          await pendingRef.delete();
        } catch (e) {
          logger.warn("notifyOnNewMessage: pending delete failed", e);
        }
      }
    } catch (err) {
      logger.error("notifyOnNewMessage error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// welcomeOnFirstProfileWrite
//   Fires the first time a users/{uid} doc is created — which happens
//   right after the first sign-in regardless of provider (email, Google,
//   phone). Sends a branded welcome email. Firebase's built-in
//   verification email is separate (it's just the "click to verify"
//   link); this one is the actual welcome.
// ─────────────────────────────────────────────────────────────
exports.welcomeOnFirstProfileWrite = onDocumentCreated(
  {document: "users/{uid}", secrets: [RESEND_KEY], ...EMAIL_TRIGGER},
  async (event) => {
    try {
      const uid = event.params.uid;
      // r179: stamp the public profile's createdAt from the Auth record.
      // No signup path ever wrote it (client whitelists exclude it), so the
      // four member-since/tenure render surfaces silently no-op'd. Server-
      // only write (field is outside the client hasOnly() whitelists).
      try {
        const authRec = await admin.auth().getUser(uid);
        const created = authRec && authRec.metadata &&
          authRec.metadata.creationTime;
        if (created) {
          const createdTs = admin.firestore.Timestamp.fromDate(new Date(created));
          await admin.firestore().collection("profiles").doc(uid).set(
              {createdAt: createdTs}, {merge: true});
          // 2026-10-29: also users/{uid}.createdAt, for EVERY provider. This
          // trigger fires on the first users-doc write whatever created it
          // (client bootstrap after a Google/Apple/Facebook popup or native
          // exchange, or completeAccountSetup), so it is the one server-side
          // signup hook all providers share. Only fills a missing value;
          // update() so it can never resurrect a deleted doc.
          const udoc = (event.data && event.data.data && event.data.data()) || {};
          if (!udoc.createdAt) {
            await admin.firestore().collection("users").doc(uid)
                .update({createdAt: createdTs});
          }
        }
      } catch (e) {
        logger.warn("welcomeOnFirstProfileWrite: createdAt stamp failed", e);
      }
      const u = await lookupUser(uid);
      if (!u || !u.email) return;
      // 2026-12-07: soft flag when the address's domain can't receive mail
      // (typo or dead domain). Never blocks sign-up; only a definite DNS
      // answer of "undeliverable" writes, so a normal signup costs no write.
      // sendEmail below skips such an address on its own (undeliverable_domain).
      try {
        const ED = require("./lib/emailDomain");
        const r = await ED.checkEmailDomain(u.email);
        if (r.status === ED.UNDELIVERABLE) {
          await admin.firestore().collection("users").doc(uid)
              .update(ED.profileFlag(r, admin.firestore.FieldValue.serverTimestamp()));
          logger.warn("welcomeOnFirstProfileWrite: email domain can't receive mail",
              {uid, address: ED.maskEmail(u.email), why: r.why});
        }
      } catch (e) {
        logger.warn("welcomeOnFirstProfileWrite: domain check failed", e && e.message);
      }
      // Render via canonical <Base/> layout (SignupWelcome.jsx). Replaces
      // the legacy `emailShell` body which lacked the compliant footer
      // (CAN-SPAM exposure on every new signup).
      const SignupWelcomeTpl =
        loadEmailTemplate("transactional", "SignupWelcome");
      const ctx = {
        user: {
          uid,
          displayName: u.displayName,
          firstName: (u.displayName || "").split(" ")[0] || "",
          email: u.email,
        },
      };
      const subject = (SignupWelcomeTpl && SignupWelcomeTpl.subject) ?
        SignupWelcomeTpl.subject(ctx) : "Welcome to TeeBox";
      await sendEmailCanonical({
        to: u.email,
        subject,
        react: SignupWelcomeTpl ? SignupWelcomeTpl(ctx) : null,
        category: "transactional",
        uid,
        template: "SignupWelcome",
      });
    } catch (err) {
      logger.error("welcomeOnFirstProfileWrite error", err);
    }
  }
);

// ─────────────────────────────────────────────────────────────
// BRANDED AUTH EMAILS — password reset + email verification
//
//   Firebase Auth's built-in `sendPasswordResetEmail()` and
//   `sendEmailVerification()` deliver from `noreply@<project>.
//   firebaseapp.com`, which has no DKIM/SPF for our domain and
//   often hits spam. These two callables instead:
//     1. Use the Admin SDK to *generate* the action link (no email
//        is sent automatically — we get the URL back).
//     2. Wrap it in our branded `emailShell` HTML.
//     3. Ship it via Resend from `noreply@mail.teeboxmarket.com`
//        (DKIM/SPF/DMARC-signed for deliverability).
//
//   Both functions are conservative on enumeration:
//     - sendBrandedPasswordReset always returns success even if
//       the email isn't on file.
//     - sendBrandedVerification requires auth, so it can't be
//       used to probe for accounts.
// ─────────────────────────────────────────────────────────────
const AUTH_EMAIL_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// continueURL Firebase appends to the action link as `?continueUrl=`.
// After the user finishes the action on Firebase's hosted handler, they
// land here. `?launch=auth` re-opens the app to the auth screen on web
// and is a registered Universal Link target for iOS so the Capacitor
// app can resume cleanly.
const AUTH_CONTINUE_URL = `${APP_URL}/?launch=auth`;
const AUTH_ACTION_CODE_SETTINGS = {
  url: AUTH_CONTINUE_URL,
  handleCodeInApp: false,
};

exports.sendBrandedPasswordReset = onCall(
  {...USER_CALLABLE, secrets: [RESEND_KEY]},
  async (request) => {
    const data = request.data || {};
    const rawEmail = typeof data.email === "string" ? data.email.trim() : "";
    const email = rawEmail.toLowerCase();
    if (!email || !AUTH_EMAIL_EMAIL_RE.test(email)) {
      throw new HttpsError("invalid-argument", "A valid email is required.");
    }

    // Rate-limit per-email (not per-UID — the caller is unauthed).
    // 5/min is enough for a fat-fingered user retry but cuts off
    // scripted abuse. Key namespace: `pwReset:<email>` under the
    // throwaway uid `_pwReset` so we share the same Firestore
    // schema as authed limits.
    const rl = await checkRateLimit(
        "_pwReset", `email:${email}`, 5);
    if (!rl.ok) {
      throw new HttpsError(
          "resource-exhausted",
          `Too many requests. Try again in ${rl.retryAfterSec}s.`,
      );
    }

    let resetUrl = null;
    try {
      resetUrl = await admin.auth().generatePasswordResetLink(
          email, AUTH_ACTION_CODE_SETTINGS);
    } catch (err) {
      // Anti-enumeration: if the user doesn't exist, swallow and
      // return ok. Anything else (Firebase quota, transient) we log
      // but still return ok so timing + response shape don't leak
      // existence either.
      const code = err && err.code;
      if (code !== "auth/user-not-found" &&
          code !== "auth/email-not-found") {
        logger.error("sendBrandedPasswordReset: generateLink failed", err);
      }
      return {ok: true};
    }

    // Revoke existing sessions on other devices. If an attacker still
    // has a stolen ID token (or the user just wants a clean reset),
    // this kills it server-side. We do this BEFORE sending the email
    // so a race where the user clicks the link before the revoke lands
    // is impossible. Best-effort lookup — failures don't block the
    // email send.
    try {
      const u = await admin.auth().getUserByEmail(email).catch(() => null);
      if (u && u.uid) {
        await admin.auth().revokeRefreshTokens(u.uid);
      }
    } catch (e) {
      logger.warn(
        `sendBrandedPasswordReset: revokeRefreshTokens failed: ${e.message}`);
    }

    if (resetUrl) {
      // Render via canonical <Base/> layout (PasswordReset.jsx). Replaces
      // the legacy `emailShell` body — the JSX template already exists at
      // functions/emails/security/PasswordReset.jsx and emits a compliant
      // footer with physical address.
      const PasswordResetTpl =
        loadEmailTemplate("security", "PasswordReset");
      // Best-effort uid resolution for the recordSend log. Anti-enum
      // posture means we don't gate on this — if lookup fails, we still
      // send (transactional category bypasses prefs/consent anyway).
      let uidForLog = null;
      try {
        const u = await admin.auth().getUserByEmail(email).catch(() => null);
        if (u && u.uid) uidForLog = u.uid;
      } catch (_e) { /* ignore */ }
      const ctx = {
        user: {uid: uidForLog, email},
        resetUrl,
        ip: (request.rawRequest &&
          (request.rawRequest.headers["x-forwarded-for"] ||
            request.rawRequest.ip)) || "",
      };
      const subject = (PasswordResetTpl && PasswordResetTpl.subject) ?
        PasswordResetTpl.subject(ctx) : "Reset your TeeBox password";
      try {
        await sendEmailCanonical({
          to: email,
          subject,
          react: PasswordResetTpl ? PasswordResetTpl(ctx) : null,
          category: "transactional",
          uid: uidForLog,
          template: "PasswordReset",
        });
      } catch (err) {
        // sendEmailCanonical already logs internally; never surface to
        // the caller (anti-enumeration).
        logger.error("sendBrandedPasswordReset: send failed", err);
      }
    }
    return {ok: true};
  },
);

// r412: also callable WITHOUT sign-in from teeboxmarket.com/verify-email/
// when a link has expired. That page passes the signed `r` token from the
// email (lib/verifyLink), which names the account; the fresh link still goes
// only to that account's own address on file. Signed-in callers (the app's
// Resend buttons) work exactly as before.
const {UNSUBSCRIBE_SECRET: VERIFY_LINK_SECRET} = require("./lib/email");
const verifyLink = require("./lib/verifyLink");
const VERIFY_RESEND_COOLDOWN_MS = 60 * 1000;

exports.sendBrandedVerification = onCall(
  {...USER_CALLABLE, secrets: [RESEND_KEY, VERIFY_LINK_SECRET]},
  async (request) => {
    let linkSecret = "";
    try {
      linkSecret = VERIFY_LINK_SECRET.value();
    } catch (_) { /* unbound in emulator → plain Firebase links */ }
    let uid = request.auth && request.auth.uid;
    const viaLink = !uid;
    if (!uid) {
      const r = request.data && request.data.r;
      uid = verifyLink.readResendToken(r, linkSecret);
      if (!uid) {
        throw new HttpsError("unauthenticated",
            "Sign in to the TeeBox app to get a new link.");
      }
    }

    const rl = await checkRateLimit(uid, "verifyEmail", 3);
    if (!rl.ok) {
      throw new HttpsError(
          "resource-exhausted",
          `Too many requests. Try again in ${rl.retryAfterSec}s.`,
      );
    }

    let authUser;
    try {
      authUser = await admin.auth().getUser(uid);
    } catch (err) {
      logger.error("sendBrandedVerification: getUser failed", err);
      throw new HttpsError("not-found", "User not found.");
    }
    if (!authUser.email) {
      throw new HttpsError(
          "failed-precondition",
          "No email on file for this account.",
      );
    }
    if (authUser.emailVerified) {
      return {ok: true, alreadyVerified: true};
    }

    // Shared 60s cooldown with every other verification send (signup,
    // app Resend, expired-link page): one fresh email a minute, max.
    const userRef = admin.firestore().collection("users").doc(uid);
    const lastSnap = await userRef.get().catch(() => null);
    const last = lastSnap && lastSnap.exists &&
        lastSnap.get("verificationEmailSentAt");
    if (last && last.toMillis &&
        Date.now() - last.toMillis() < VERIFY_RESEND_COOLDOWN_MS) {
      const wait = Math.ceil((VERIFY_RESEND_COOLDOWN_MS -
          (Date.now() - last.toMillis())) / 1000);
      throw new HttpsError("resource-exhausted",
          `Too many requests. Try again in ${wait}s.`,
          {retryAfterSec: wait});
    }

    // Daily cap (rolling 24h, VERIFY_DAILY_CAP per account) on top of the
    // cooldown below, so neither the app button nor the no-sign-in
    // expired-link page can be used to flood an inbox. Reserved in a
    // transaction before sending.
    const capRef = admin.firestore().collection("users").doc(uid)
        .collection("rateLimits").doc("verifyEmailDaily");
    const cap = await admin.firestore().runTransaction(async (tx) => {
      const snap = await tx.get(capRef);
      const d = verifyLink.dailyCapDecision(
          snap.exists ? snap.get("sends") : [], Date.now());
      if (d.ok) {
        tx.set(capRef, {sends: d.sends,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()});
      }
      return d;
    });
    if (!cap.ok) {
      logger.warn(`sendBrandedVerification: daily cap uid=${uid}`);
      const hrs = Math.ceil(cap.retryAfterSec / 3600);
      throw new HttpsError("resource-exhausted",
          `Daily limit reached. Try again in about ${hrs} hours.`,
          {retryAfterSec: cap.retryAfterSec, daily: true});
    }

    let verifyUrl;
    try {
      verifyUrl = verifyLink.brandedVerifyUrl(
          await admin.auth().generateEmailVerificationLink(
              authUser.email, AUTH_ACTION_CODE_SETTINGS),
          uid, linkSecret);
    } catch (err) {
      logger.error("sendBrandedVerification: generateLink failed", err);
      throw new HttpsError("internal", "Could not generate link.");
    }

    // Render via canonical <Base/> layout (EmailVerification.jsx). The
    // JSX template already exists at functions/emails/security/
    // EmailVerification.jsx and emits a compliant footer.
    const EmailVerificationTpl =
      loadEmailTemplate("security", "EmailVerification");
    const ctx = {
      user: {
        uid,
        email: authUser.email,
        firstName: (authUser.displayName || "").split(" ")[0] || "",
        displayName: authUser.displayName || "",
      },
      verificationUrl: verifyUrl,
    };
    const subject = (EmailVerificationTpl && EmailVerificationTpl.subject) ?
      EmailVerificationTpl.subject(ctx) : "Verify your TeeBox email";
    try {
      await sendEmailCanonical({
        to: authUser.email,
        subject,
        react: EmailVerificationTpl ? EmailVerificationTpl(ctx) : null,
        category: "transactional",
        uid,
        template: "EmailVerification",
      });
    } catch (err) {
      logger.error("sendBrandedVerification: send failed", err);
      throw new HttpsError("internal", "Could not send email.");
    }
    await userRef.set({
      verificationEmailSentAt: admin.firestore.FieldValue.serverTimestamp(),
    }, {merge: true}).catch(() => {});
    logger.info(`sendBrandedVerification: sent uid=${uid} via=${
      viaLink ? "expired-link-page" : "signed-in"}`);
    return {ok: true, sentTo: verifyLink.maskEmail(authUser.email),
      cooldownSec: VERIFY_RESEND_COOLDOWN_MS / 1000};
  },
);

// ─────────────────────────────────────────────────────────────
// STRIPE CONNECT — seller onboarding + status
//
// createStripeOnboardingLink (callable)
//   - First call: creates an Express account, stores the id on the user,
//     returns an account-link URL the user opens in a browser/webview.
//   - Subsequent calls: re-issues a fresh link if onboarding wasn't
//     finished, or returns null + status if it was.
//   - Stripe redirects the user back to teeboxmarket.com on completion.
//
// getStripeAccountStatus (callable)
//   - Reads the live status from Stripe (chargesEnabled, payoutsEnabled,
//     requirements). Server-of-record stays Stripe; we cache the booleans
//     in users/{uid} via the account.updated webhook.
// ─────────────────────────────────────────────────────────────
exports.createStripeOnboardingLink = onCall(
  {secrets: [stripeSecret]},
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in required.");
    }
    // Email verification no longer gates Stripe onboarding (founder ruling
    // 2026-09-13): Stripe's own KYC is the identity gate. See
    // requestSellerVerification above for the full rationale.
    const uid = request.auth.uid;
    const db = admin.firestore();
    const stripeClient = stripe(stripeSecret.value());
    const userRef = db.collection("users").doc(uid);
    const userSnap = await userRef.get();
    const user = userSnap.exists ? userSnap.data() : {};

    // Pull email + phone to pre-fill Stripe's onboarding form (never a name) so the
    // seller types as little as possible (list-first polish, 2026-10-19).
    let email; let displayName; let phone;
    try {
      const authUser = await admin.auth().getUser(uid);
      email = authUser.email || user.email || undefined;
      displayName = authUser.displayName || user.displayName || undefined;
      phone = toE164US(authUser.phoneNumber || user.phone) || undefined;
    } catch (_e) { /* swallow — Stripe will collect on the form */ }
    // Test accounts (the prod smoke walk and QA harnesses) never touch live
    // Stripe. Before 2026-11-03 every smoke listing left an orphaned live
    // Express account behind (22 deleted that day). No Stripe call at all.
    if (isTestAccount(email, user)) {
      return {url: null, accountId: null, skipped: "test-account"};
    }

    // 18+ to sell (founder ruling 2026-11-03). The seller confirms once,
    // either on the Sell form (requestSellerVerification) or in the age
    // dialog before this call (age18: true); recorded on the user doc.
    if (!user.sellerAge18At) {
      if (!(request.data && request.data.age18 === true)) {
        throw new HttpsError("failed-precondition",
            "age-required: Sellers must be 18 or older.");
      }
      await userRef.set({
        sellerAge18At: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
    }

    const onboarding = require("./lib/connectOnboarding");
    let accountId = user.stripeAccountId;
    if (!accountId) {
      const account = await stripeClient.accounts.create(
          onboarding.accountParams({uid, email, phone, displayName, appUrl: APP_URL}));
      accountId = account.id;
      await userRef.set({
        stripeAccountId: accountId,
        stripeAccountCreatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
    }

    // prepareOnly: pre-create the Connect account in the background right
    // after a listing is published, so the later "Set up payouts" tap only
    // has to mint a link (one Stripe call instead of two → faster redirect).
    if (request.data && request.data.prepareOnly === true) {
      return {url: null, accountId, prepared: true};
    }

    // Refresh URL is hit if the link expires while the user is filling
    // out the form — sends them back to call us again for a new link.
    // Return URL is hit on completion. The form keeps to what Stripe needs
    // today, or asks for everything when it already rejected something.
    let fields = "currently_due";
    if (user.stripeDetailsSubmitted === true) {
      try { fields = onboarding.collectFields(await stripeClient.accounts.retrieve(accountId)); } catch (_e) { /* today's items only */ }
    }
    const link = await stripeClient.accountLinks.create({
      account: accountId,
      refresh_url: `${APP_URL}/?stripe=refresh`,
      return_url: `${APP_URL}/?stripe=onboarded`,
      type: "account_onboarding",
      collection_options: {fields},
    });
    return {url: link.url, accountId};
  },
);

// US phone → E.164 for Stripe prefill. Anything that isn't a clean 10-digit
// (or 1+10) number is dropped — a bad prefill is worse than none.
// Test accounts: smoke/QA email domains, or users/{uid}.isTestAccount set by
// a harness. Excluded from live Stripe and from every metric.
const TEST_EMAIL_RE = /@(teeboxtest\.invalid|teeboxqa\.dev)$/i;
// Shipped iOS builds (≤ 2.6.x) have no buyer age checkbox. Flip to false once
// the build with the age step is the minimum supported version.
const BUYER_AGE_LEGACY_ALLOW = true;
function isTestAccount(email, user) {
  return TEST_EMAIL_RE.test(String(email || "")) ||
    !!(user && user.isTestAccount === true);
}

function toE164US(raw) {
  const d = String(raw || "").replace(/\D/g, "");
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d[0] === "1") return `+${d}`;
  return undefined;
}

exports.getStripeAccountStatus = onCall(
  // r422: RESEND_KEY so the publish path below (onSellerChargesReady) can
  // email "your listing is live" + waiting buyers when this callable wins the
  // race with the account.updated webhook. deploy-fn.sh keeps existing
  // secrets: add it on the Run service with --update-secrets at deploy.
  {secrets: [stripeSecret, RESEND_KEY], ...USER_CALLABLE},
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in required.");
    }
    const uid = request.auth.uid;
    const db = admin.firestore();
    const userSnap = await db.collection("users").doc(uid).get();
    const user = userSnap.exists ? userSnap.data() : {};
    if (!user.stripeAccountId) {
      return {connected: false};
    }
    const stripeClient = stripe(stripeSecret.value());
    let acct;
    try {
      acct = await stripeClient.accounts.retrieve(user.stripeAccountId);
    } catch (err) {
      // Self-heal: if the stored id is a leftover test-mode Connect account
      // (or otherwise missing), the live-mode Stripe key throws here. Clear
      // the orphaned id so the next "Set up payouts" click can create a
      // fresh live-mode account, and tell the client it was reset.
      const msg = String((err && err.message) || err);
      const code = err && err.code;
      const status = err && err.statusCode;
      const isOrphan =
        code === "resource_missing" ||
        /test account|No such account/i.test(msg) ||
        (status === 400 && /was a test account/i.test(msg));
      if (isOrphan) {
        await db.collection("users").doc(uid).update({
          stripeAccountId: admin.firestore.FieldValue.delete(),
          stripeChargesEnabled: false,
          stripePayoutsEnabled: false,
          stripeDetailsSubmitted: false,
        }).catch(() => {});
        // 2026-11-30: public flag off with it (never throws).
        await require("./lib/listFirstCore").mirrorChargesReady(uid, false);
        return {
          connected: false,
          chargesEnabled: false,
          recovered: true,
          message: "Previous Stripe setup was reset",
        };
      }
      throw new HttpsError("internal", msg);
    }
    // Cache the booleans in Firestore so the client can skip the round-trip
    // to Stripe on every page load — webhook already does this on changes,
    // this is a belt-and-suspenders sync for first-time fetches.
    await db.collection("users").doc(uid).update({
      stripeChargesEnabled: !!acct.charges_enabled,
      stripePayoutsEnabled: !!acct.payouts_enabled,
      stripeDetailsSubmitted: !!acct.details_submitted,
    }).catch(() => {});
    // 2026-11-30: keep the public flag buyers read in step (never throws).
    await require("./lib/listFirstCore").mirrorChargesReady(uid, !!acct.charges_enabled);
    // LIST-FIRST: the client calls this on the ?stripe=onboarded return and
    // on every dashboard open, so it's the fastest path to notice a seller
    // just became charges-ready → relist their auto-hidden listings and tell
    // waiting buyers. The daily sweep self-heals anything this misses (a
    // webhook-only flip with no client visit). Best-effort, never throws.
    if (acct.charges_enabled && user.stripeChargesEnabled !== true) {
      try {
        await require("./lib/listFirstCore").onSellerChargesReady(uid);
      } catch (e) {
        logger.warn(`onSellerChargesReady failed for ${uid}`, e && e.message);
      }
    }
    return {
      connected: true,
      accountId: acct.id,
      chargesEnabled: !!acct.charges_enabled,
      payoutsEnabled: !!acct.payouts_enabled,
      detailsSubmitted: !!acct.details_submitted,
      requirementsDue: (acct.requirements && acct.requirements.currently_due) || [],
    };
  },
);

// ─────────────────────────────────────────────────────────────
// createStripeLoginLink (callable)
//   Mints a single-use Stripe Express dashboard login URL for the
//   authenticated seller. Lets them check their payout history, KYC
//   status, etc. without us re-implementing all of that UI.
//
//   TODO(audit): wire from Account hub UI — currently nothing in the
//   client calls this function. Add a "Manage payouts" button on the
//   account screen that resolves this and opens the URL in a new tab.
// ─────────────────────────────────────────────────────────────
exports.createStripeLoginLink = onCall(
  {secrets: [stripeSecret], ...USER_CALLABLE},
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in required.");
    }
    const uid = request.auth.uid;
    const db = admin.firestore();
    const userSnap = await db.collection("users").doc(uid).get();
    const user = userSnap.exists ? userSnap.data() : {};
    if (!user.stripeAccountId) {
      throw new HttpsError(
        "failed-precondition",
        "Finish Stripe onboarding before opening the dashboard.");
    }
    try {
      const stripeClient = stripe(stripeSecret.value());
      const result = await stripeClient.accounts.createLoginLink(
          user.stripeAccountId);
      return {url: result.url};
    } catch (err) {
      logger.error("createStripeLoginLink failed", err);
      throw new HttpsError("internal", "Could not open Stripe dashboard.");
    }
  },
);

// ─────────────────────────────────────────────────────────────
// revokeMySession (callable)
//   Server-side refresh-token revoke for "sign out everywhere" + as a
//   pre-step before client-side fbSignOut. The next verifyIdToken with
//   checkRevoked=true (we pass true in getAuthedUser) will reject any
//   ID token issued before this revoke timestamp.
// ─────────────────────────────────────────────────────────────
exports.revokeMySession = onCall(USER_CALLABLE, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }
  const uid = request.auth.uid;
  try {
    await admin.auth().revokeRefreshTokens(uid);
  } catch (err) {
    logger.error(`revokeMySession failed for ${uid}`, err);
    throw new HttpsError("internal", "Could not sign out.");
  }
  return {revoked: true};
});

// ─────────────────────────────────────────────────────────────
// PRO SELLER — subscription checkout + customer portal
//
// createSubscriptionCheckout (callable)
//   - Creates (or reuses) a Stripe Customer for the user
//   - Spins up a Stripe-hosted Checkout Session in subscription mode
//     against STRIPE_PRO_PRICE_ID
//   - Returns { url } for the client to redirect into
//   The customer.id is persisted on first creation so the webhook can
//   reverse-look-up the user when the subscription event lands.
//
// createBillingPortalSession (callable)
//   - Opens Stripe's hosted billing portal so a Pro subscriber can
//     update card / cancel / view invoices without us building any UI.
//   - Configure the portal once in the Stripe Dashboard → Settings →
//     Billing → Customer portal.
// ─────────────────────────────────────────────────────────────
exports.createSubscriptionCheckout = onCall(
  {secrets: [stripeSecret]},
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in required.");
    }
    // 2026-12-21: Pro re-launched at $19.99/mo, 6% fee (lib/fees.js). The
    // price is found by its lookup key (teebox_pro_monthly_v1), so a new
    // Stripe price only needs the key moved, never a redeploy. The price must
    // be active, USD, monthly and $19.99, or checkout refuses.
    const uid = request.auth.uid;
    const db = admin.firestore();
    const stripeClient = stripe(stripeSecret.value());
    let priceId = null;
    try {
      const found = await stripeClient.prices.list(
          {lookup_keys: [PRO_LOOKUP_KEY], active: true, limit: 1});
      const p = found.data[0];
      if (p && p.currency === "usd" && p.unit_amount === PRO_PRICE_CENTS &&
          p.recurring && p.recurring.interval === "month" &&
          p.recurring.interval_count === 1) priceId = p.id;
      else logger.error("Pro price lookup: missing or wrong shape", {id: p && p.id});
    } catch (e) {
      logger.error("Pro price lookup failed", {message: e && e.message});
    }
    if (!priceId) {
      throw new HttpsError(
        "failed-precondition",
        "Pro plan is not configured yet. Try again soon.",
      );
    }
    const userRef = db.collection("users").doc(uid);
    const userSnap = await userRef.get();
    const user = userSnap.exists ? userSnap.data() : {};

    // Refuse to spin up a 2nd subscription if the user already has one
    // active. They should use the billing portal to manage it.
    if (user.tier === "pro" && user.proSubscriptionId) {
      throw new HttpsError(
        "already-exists",
        "You're already on Pro. Open Manage subscription to change " +
          "payment details or cancel.",
      );
    }

    // Fetch email + name for the Stripe customer record. Stripe needs an
    // email for receipt + dunning emails — required by best practice.
    let email; let displayName;
    try {
      const authUser = await admin.auth().getUser(uid);
      email = authUser.email || undefined;
      displayName = authUser.displayName || user.displayName || undefined;
    } catch (_e) { /* swallow — Checkout will collect email if needed */ }

    // Reuse the customer.id if we created one previously. Stops the
    // user from accumulating duplicate Customer records in Stripe if
    // they bounce out of Checkout multiple times.
    let customerId = user.stripeCustomerId;
    try {
      if (!customerId) {
        // L1: idempotency key — a double-tap during slow customer
        // create gets the same customer back instead of duplicates.
        const customer = await stripeClient.customers.create({
          email,
          name: displayName,
          metadata: {firebaseUid: uid},
        }, {idempotencyKey: `customer-create-${uid}`});
        customerId = customer.id;
        await userRef.set({
          stripeCustomerId: customerId,
          stripeCustomerCreatedAt:
            admin.firestore.FieldValue.serverTimestamp(),
        }, {merge: true});
      }

      // H1: server-side guard against two-tab / two-device double-subscribe.
      // The local users/{uid} check above only catches users whose webhook
      // has already landed; between paying on Stripe and the webhook
      // arriving (seconds to minutes), a second tab could otherwise spin
      // up a duplicate subscription. Stripe is the source of truth.
      const existing = await stripeClient.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 5,
      });
      const blocking = existing.data.find((s) =>
        ["active", "trialing", "past_due", "incomplete"].includes(s.status),
      );
      if (blocking) {
        throw new HttpsError(
          "already-exists",
          "You already have a Pro subscription. Use Manage subscription " +
            "to make changes.",
          {subscriptionId: blocking.id, status: blocking.status},
        );
      }

      const session = await stripeClient.checkout.sessions.create({
        mode: "subscription",
        customer: customerId,
        line_items: [{price: priceId, quantity: 1}],
        success_url: `${APP_URL}/?checkout=pro_success`,
        cancel_url: `${APP_URL}/?checkout=pro_cancel`,
        // Tag the session + the resulting subscription with the firebase
        // uid as a belt-and-suspenders backup for the customer-id lookup.
        client_reference_id: uid,
        subscription_data: {metadata: {firebaseUid: uid}},
        // Allow_promotion_codes lets us run launch / referral coupons
        // without code changes — they're configured in the Stripe Dashboard.
        allow_promotion_codes: true,
      }, {
        // L1: idempotency key with a 60s bucket — a double-tap within
        // the same minute returns the same Checkout Session url. A new
        // minute = new session (acceptable; user retried after a delay).
        idempotencyKey:
          `checkout-session-${uid}-${(Date.now() / 60000) | 0}`,
      });

      return {url: session.url, sessionId: session.id};
    } catch (e) {
      // M1: translate Stripe SDK errors into useful client-facing
      // messages instead of opaque `internal`.
      if (e instanceof HttpsError) throw e;
      if (e && e.type === "StripeCardError") {
        throw new HttpsError("aborted", e.message, {code: e.code});
      }
      if (e && e.type === "StripeInvalidRequestError") {
        logger.error("createSubscriptionCheckout Stripe error", e);
        throw new HttpsError(
          "failed-precondition",
          "Pro plan is not properly configured. Try again later.",
          {code: e.code},
        );
      }
      throw e; // unknown — let onCall wrap as internal
    }
  },
);

exports.createBillingPortalSession = onCall(
  {secrets: [stripeSecret]},
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in required.");
    }
    const uid = request.auth.uid;
    const db = admin.firestore();
    const userSnap = await db.collection("users").doc(uid).get();
    const user = userSnap.exists ? userSnap.data() : {};
    if (!user.stripeCustomerId) {
      throw new HttpsError(
        "failed-precondition",
        "No subscription found for this account.",
      );
    }
    const stripeClient = stripe(stripeSecret.value());
    const session = await stripeClient.billingPortal.sessions.create({
      customer: user.stripeCustomerId,
      return_url: `${APP_URL}/?billing=portal_return`,
    });
    return {url: session.url};
  },
);

// ─────────────────────────────────────────────────────────────
// refundOrder (callable)
//   Seller- or platform-initiated refund. Reverses the payment intent,
//   refunds the buyer, and reverses the application_fee proportionally
//   (Stripe handles the maths via refund_application_fee=true).
// ─────────────────────────────────────────────────────────────

// Queue a one-time Shopify restock for a fully refunded order. The Shopify
// worker ignores listings that are not Shopify-synced, and skips double-sale
// refunds that already put the unit back. Never fails the refund.
async function queueShopifyRestock(db, orderId, order) {
  try {
    if (!order || !order.listingId) return;
    await require("./lib/shopify/soldSync").queueRestock(db, {
      orderId, listingId: order.listingId, units: Math.max(1, Number(order.quantity || 1)),
    });
  } catch (e) {
    logger.warn("refundOrder: could not queue Shopify restock", {orderId, error: String((e && e.message) || e)});
  }
}

exports.refundOrder = onCall(
  // posthogSecret attached so `refund_issued` server-event can fire
  // after the Stripe refund + Firestore mirror succeed.
  {secrets: [stripeSecret, posthogSecret, OPS_ALERT_WEBHOOK]},
  (request) => runRefund(request),
);
// Also the Admin page's refund (adminTools op "refund"), which has already
// checked the caller against Auth: `via` = {uid, email, reason}.
// Non-enumerable, so deploys don't see another function.
Object.defineProperty(exports, "_runRefund", {value: (request, via) => runRefund(request, via)});
async function runRefund(request, via = null) {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in required.");
    }
    const {orderId, reason, amount} = request.data || {};
    if (!orderId || typeof orderId !== "string") {
      throw new HttpsError("invalid-argument", "orderId required");
    }
    const db = admin.firestore();
    const orderRef = db.collection("orders").doc(orderId);

    // ── Pre-flight read (outside tx) just to validate the caller before
    // we burn a Stripe API call. The authoritative re-check happens
    // inside the tx below, after the Stripe refund succeeds.
    const preSnap = await orderRef.get();
    if (!preSnap.exists) {
      throw new HttpsError("not-found", "Order not found");
    }
    const pre = preSnap.data();
    // Allow the seller OR a platform admin (admin claim; mirrors
    // firestore.rules:24-30 isAdmin) to issue refunds. Before this gate,
    // the only escape hatch for support refunds was opening the Stripe
    // Dashboard directly — which bypassed our `refunds/{id}` mirror and
    // therefore skipped the RefundIssued email to the buyer.
    const callerEmail = (request.auth.token && request.auth.token.email) || null;
    const isCallerSeller = !via && pre.sellerId === request.auth.uid;
    const isCallerAdmin = !!via || isAdminAuth(request.auth);
    if (!isCallerSeller && !isCallerAdmin) {
      throw new HttpsError(
        "permission-denied",
        "Only the seller or an admin can issue a refund.");
    }
    // Step-up reauth ONLY on the admin path — sellers self-refunding
    // their own orders use session-level auth (their store-level
    // controls already gate their actions). When an admin is refunding
    // someone else's order (and they're not also the seller), force a
    // fresh re-auth.
    if (!via && isCallerAdmin && !isCallerSeller) {
      requireFreshAdminAuth(request);
    }
    const {relist} = request.data || {};
    const refundRelist = require("./lib/refundRelist");
    const FV = admin.firestore.FieldValue;
    const applyListing = (tx, ref, r) => {
      const u = {...r.set};
      for (const f of r.del) u[f] = FV.delete();
      if (Object.keys(u).length) tx.update(ref, u);
    };
    // What a repeat call gets back: the refund that already happened, never
    // an error (double-tap, retry after a dropped connection).
    const alreadyRefunded = (o) => ({
      alreadyRefunded: true,
      refundId: o.refundId || null,
      status: "succeeded",
      amountCents: Number(o.refundedAmountCents || orderAmountCentsOf(o)),
      fullRefund: true,
      relistOffer: asked(o.relistOffer || "na"),
      ...(o.relistOffer === "auto" ? {relisted: true} : {}),
    });
    // Every client version opens the "back on sale" question on "pending".
    const asked = (offer) => offer === "auto" ? "pending" : offer;
    const orderAmountCentsOf = (o) => Number(o.amountCents ||
        Math.round(Number(o.amount || 0) * 100));

    // ── "Put this item back on sale?" — the seller's answer after a full
    // refund. No Stripe call. Only an order whose refund left the question
    // open can be answered; anything else is refused or a no-op.
    if (typeof relist === "boolean") {
      if (!pre.refunded) {
        throw new HttpsError(
          "failed-precondition", "Refund the order before choosing.");
      }
      const answered = await VAULT.withOpen(db, pre.listingId, () => db.runTransaction(async (tx) => {
        const oSnap = await tx.get(orderRef);
        const o = oSnap.data() || {};
        // "no" can still become "yes" later (a seller cannot reactivate a
        // removed listing any other way); "yes" and "na" are final.
        if (!["pending", "no", "auto"].includes(o.relistOffer)) {
          return {relistOffer: o.relistOffer || "na", result: "unchanged"};
        }
        const lRef = o.listingId ?
          db.collection("listings").doc(o.listingId) : null;
        const lSnap = lRef ? await tx.get(lRef) : null;
        if (lSnap && lSnap.exists) VAULT.assertOpen(lSnap.data());
        const d = (o.relistOffer === "auto" ? refundRelist.decideAuto : refundRelist.decide)(
            lSnap && lSnap.exists ? lSnap.data() : null,
            Math.max(1, Number(o.quantity || 1)), orderId, relist);
        if (lRef && lSnap && lSnap.exists) applyListing(tx, lRef, d);
        const answer = relist && d.result === "relisted" ? "yes" : "no";
        tx.update(orderRef, {
          relistOffer: answer,
          relistResult: d.result,
          relistDecidedAt: FV.serverTimestamp(),
          relistDecidedBy: request.auth.uid,
        });
        return {relistOffer: answer, result: d.result};
      }));
      // A club or bag waits for the seller's ship-from address (2026-12-17).
      const held = answered.result === "relisted" &&
        await require("./lib/shipFromHold").recheck(db, FV, pre.listingId);
      return held ? {...answered, needsShipFrom: true} : answered;
    }

    if (pre.refunded && !Number.isFinite(Number(amount))) {
      // A retry after the refund already landed still makes sure the Shopify
      // restock request exists. Create-once, so it cannot restock twice.
      await queueShopifyRestock(db, orderId, pre);
      return alreadyRefunded(pre);
    }

    // Optional partial-refund amount in cents. Must be > 0, must not
    // exceed (orderAmount - alreadyRefunded). Falls through to a full
    // refund when amount is omitted.
    const orderAmountCents = Number(pre.amountCents ||
        Math.round(Number(pre.amount || 0) * 100));
    const priorRefundedCents = Number(pre.refundedAmountCents || 0);
    let refundAmountCents = null;
    if (amount != null) {
      const parsed = parseInt(amount, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new HttpsError(
          "invalid-argument", "amount must be a positive integer (cents).");
      }
      if (parsed + priorRefundedCents > orderAmountCents) {
        throw new HttpsError(
          "invalid-argument",
          `Refund exceeds remaining balance ($${
            ((orderAmountCents - priorRefundedCents) / 100).toFixed(2)}).`);
      }
      refundAmountCents = parsed;
    }

    const stripeClient = stripe(stripeSecret.value());

    // Call Stripe BETWEEN the validation read and the commit-side
    // listing rollback tx. The tx wraps the rollback writes only —
    // Stripe calls can't sit inside a Firestore tx (they're network
    // ops and tx retries would double-charge).
    const refundParams = {
      payment_intent: orderId,
      reason: ["duplicate", "fraudulent", "requested_by_customer"]
        .includes(reason) ? reason : "requested_by_customer",
      refund_application_fee: true,
      reverse_transfer: true,
    };
    if (refundAmountCents != null) refundParams.amount = refundAmountCents;

    let refund;
    try {
      // Idempotency key so a transient client retry can't issue a
      // second refund. Stripe replays the cached refund for the same
      // key. Key is order-scoped — partial refunds on the same order
      // need distinct calls (Stripe enforces this server-side).
      refund = await stripeClient.refunds.create(refundParams, {
        idempotencyKey: `refund_${orderId}` +
          (refundAmountCents != null ? `_${refundAmountCents}` : ""),
      });
    } catch (stripeErr) {
      // A second tap while the first call is still at Stripe: Stripe answers
      // 409 idempotency_key_in_use. That is not a failure. Wait for the first
      // call to finish and answer with its result.
      if (stripeErr && stripeErr.code === "idempotency_key_in_use") {
        for (let i = 0; i < 12; i++) {
          await new Promise((r) => setTimeout(r, 500));
          const again = await orderRef.get();
          const o = again.exists ? again.data() : {};
          if (o.refunded || (o.refundId && refundAmountCents != null)) {
            logger.info(`refundOrder: duplicate call for ${orderId}, first one finished`);
            return {...alreadyRefunded(o), fullRefund: o.refunded === true};
          }
        }
        logger.warn(`refundOrder: duplicate call for ${orderId}, first one still running`);
        return {alreadyRefunded: true, inProgress: true, refundId: null,
          status: "pending", fullRefund: refundAmountCents == null, relistOffer: "na"};
      }
      logger.error("refundOrder: Stripe API failed", stripeErr);
      throw new HttpsError("internal",
          `Refund failed: ${stripeErr.message || "unknown"}`);
    }

    const isFullRefund = (refundAmountCents == null) ||
        (refundAmountCents + priorRefundedCents >= orderAmountCents);

    // Commit-side tx: roll back listing inventory + flag the order as
    // refunded. The Stripe refund is already done at this point; if
    // the tx fails, the order doc just won't reflect it and we log —
    // a follow-up admin sync can patch it.
    // Commit-side mirror (refund resilience). The Stripe refund already
    // happened (idempotent key). To avoid the "refunded-but-unflagged +
    // inventory-not-restored" drift, this is now:
    //   (a) IDEMPOTENT — guarded on refund.id so a re-run can't double-restock
    //       (the restock is set-based and NOT safe to repeat once curSold>=qty),
    //   (b) bounded-RETRIED (3×) so a transient Firestore failure self-heals,
    //   (c) on final failure, writes a detectable refundReconcileNeeded marker
    //       and surfaces the error — never a silent drift.
    let relistOffer = "na";
    let listingTitle = "";
    let mirrored = false;
    let lastMirrorErr = null;
    for (let attempt = 1; attempt <= 3 && !mirrored; attempt++) {
      try {
        await VAULT.withOpen(db, pre.listingId, () => db.runTransaction(async (tx) => {
          const orderSnap = await tx.get(orderRef);
          if (!orderSnap.exists) {
            throw new Error(`order ${orderId} vanished mid-refund`);
          }
          const order = orderSnap.data();
          // IDEMPOTENCY GUARD: if this exact Stripe refund is already mirrored,
          // a prior attempt committed — re-running would double-decrement
          // quantitySold. No-op.
          if (order.refundId === refund.id) {
            relistOffer = order.relistOffer || "na";
            return;
          }
          const qty = Math.max(1, Number(order.quantity || 1));
          const listingId = order.listingId;
          let listingSnap = null;
          let listingRef = null;
          if (listingId) {
            listingRef = db.collection("listings").doc(listingId);
            listingSnap = await tx.get(listingRef);
            if (listingSnap.exists) VAULT.assertOpen(listingSnap.data());
          }
          const sellerSnap = await tx.get(db.collection("users").doc(String(order.sellerId || "_")));
          const l = listingSnap && listingSnap.exists ? listingSnap.data() : {};
          listingTitle = String(l.title || order.listingTitle || "").slice(0, 140);

          const orderUpdate = {
            refundId: refund.id,
            refundedAt: admin.firestore.FieldValue.serverTimestamp(),
            refundedAmountCents: priorRefundedCents +
                (refundAmountCents != null ? refundAmountCents : orderAmountCents),
          };
          if (isFullRefund) {
            orderUpdate.refunded = true;
            orderUpdate.status = "refunded";
            orderUpdate.fulfillmentStatus = "refunded";
          } else {
            orderUpdate.partiallyRefunded = true;
          }

          // Full refund only — a partial refund keeps the unit sold. What
          // happens to the listing (and whether the seller is asked) is
          // lib/refundRelist.
          if (isFullRefund) {
            let offer = "na";
            if (listingRef && listingSnap && listingSnap.exists) {
              const r = refundRelist.afterFullRefund(
                  listingSnap.data(), qty, orderId,
                  !refundRelist.mayHaveShipped(order) && (sellerSnap.data() || {}).banned !== true);
              applyListing(tx, listingRef, r);
              offer = r.offer;
            }
            orderUpdate.relistOffer = offer;
            relistOffer = offer;
          }
          tx.update(orderRef, orderUpdate);
          // Admin refunds show in the Activity log under whoever did them.
          if (isCallerAdmin && !isCallerSeller) {
            const usd = `$${((refundAmountCents != null ? refundAmountCents : orderAmountCents) / 100).toFixed(2)}`;
            tx.set(db.collection("adminActions").doc(`refund_${refund.id}`), {
              adminUid: request.auth.uid, adminEmail: (via && via.email) || callerEmail || "", action: "refund_order",
              targetType: "listing", targetId: String(listingId || ""), reason: (via && via.reason) || String(reason || "Refund").slice(0, 300),
              metadata: {orderId, sellerId: String(order.sellerId || ""), title: listingTitle, before: "Paid",
                after: `${isFullRefund ? "Refunded" : "Partly refunded"} ${usd}`},
              performedAt: FV.serverTimestamp(),
            });
          }
        }));
        mirrored = true;
      } catch (mirrorErr) {
        lastMirrorErr = mirrorErr;
        logger.warn(
            `refundOrder: mirror tx attempt ${attempt}/3 failed for order ` +
            `${orderId}`, mirrorErr);
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 200 * attempt));
        }
      }
    }
    if (!mirrored) {
      // Stripe refunded but the Firestore mirror failed after retries. Make the
      // drift DETECTABLE + surface it — never silent.
      logger.error(
          `refundOrder: mirror FAILED after 3 attempts — Stripe refund ` +
          `${refund.id} on order ${orderId} not reflected; needs reconcile`,
          lastMirrorErr);
      try {
        await orderRef.set({
          refundReconcileNeeded: true,
          refundReconcileRefundId: refund.id,
          refundReconcileAt: admin.firestore.FieldValue.serverTimestamp(),
        }, {merge: true});
      } catch (markerErr) {
        logger.error(
            `refundOrder: reconcile marker write ALSO failed for order ` +
            `${orderId}`, markerErr);
      }
      // Observability: money LEFT the platform (Stripe refunded) but the order
      // mirror failed — records are inconsistent until a human reconciles.
      await opsAlert("critical",
          "Refund issued at Stripe but order mirror FAILED — needs reconcile",
          {orderId: String(orderId), refundId: refund.id,
            error: String((lastMirrorErr && lastMirrorErr.message) ||
              lastMirrorErr)});
      throw new HttpsError(
          "internal",
          "Your refund was issued, but updating the order failed. " +
          "Support has been notified to reconcile it.");
    }

    // Back on sale still waits for the seller's ship-from address, like any relist.
    if (relistOffer === "auto") await require("./lib/shipFromHold").recheck(db, FV, pre.listingId);

    // A full refund takes the sale off the seller's public sold count.
    if (isFullRefund) {
      await require("./lib/sellerSales").recountQuietly(db, pre.sellerId, logger);
      await queueShopifyRestock(db, orderId, pre);
    }

    // ── Email producer for the buyer-facing refund email (audit #24).
    // The downstream onRefundEmail trigger in emailTriggers.js listens
    // on refunds/{id} creates and emails the buyer via the
    // RefundIssued.jsx template. Without this write the trigger never
    // fires. Doc id = Stripe refund id → idempotent: a retried
    // refundOrder call returns the same Stripe refund (Stripe's own
    // idempotency key replays it) so the second create() is a no-op
    // for the trigger (existing doc → no onCreate event).
    //
    // We write OUTSIDE the inventory tx for two reasons:
    //   1. The tx wraps writes that need rollback if order/listing
    //      state shifts mid-flight. The refund-email producer doesn't
    //      need that — Stripe has already refunded the buyer.
    //   2. If the inventory tx fails we still want the buyer to get
    //      their refund email (the refund itself succeeded). Putting
    //      it after the tx means we always email on a successful
    //      Stripe refund, even if Firestore inventory rollback fails.
    const refundDocAmountCents = refundAmountCents != null ?
        refundAmountCents : orderAmountCents;
    // Tag the actor so downstream (RefundIssued email, audit log,
    // analytics) can distinguish a seller-initiated refund from an
    // admin-initiated one. Admin-issued refunds also surface in the
    // email subject/body so the buyer understands the source.
    const refundActor = isCallerAdmin && !isCallerSeller ? "admin" : "seller";
    try {
      await db.collection("refunds").doc(refund.id).create({
        orderId,
        buyerId: pre.buyerId || null,
        sellerId: pre.sellerId,
        listingId: pre.listingId || null,
        amount: refundDocAmountCents / 100,
        amountCents: refundDocAmountCents,
        currency: refund.currency || "usd",
        reason: refundParams.reason,
        stripeRefundId: refund.id,
        refundedBy: request.auth.uid,
        actor: refundActor,
        issuedByAdmin: refundActor === "admin",
        adminEmail: refundActor === "admin" ? callerEmail : null,
        fullRefund: isFullRefund,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } catch (writeErr) {
      // `create()` throws ALREADY_EXISTS if the doc already exists,
      // which means a previous run of refundOrder for this same Stripe
      // refund id already wrote it. That's the desired idempotency
      // path — swallow it so we don't fail the callable. Any other
      // error: log but don't throw, because the Stripe refund DID
      // succeed and we already returned that fact to the seller.
      const code = writeErr && (writeErr.code || writeErr.status);
      if (code === 6 || code === "already-exists" ||
          /already exists/i.test(String(writeErr && writeErr.message))) {
        logger.info(
            `refundOrder: refunds/${refund.id} already exists — skip`);
      } else {
        logger.error(
            `refundOrder: refunds/${refund.id} write failed`, writeErr);
      }
    }

    // Analytics: priority event #9 — `refund_issued`. Server-side
    // ONLY (Stripe is the source of truth for refund state). Attributed
    // to the seller's UID since they initiated the callable. The
    // create()-or-already-exists idempotency above guarantees we only
    // reach this line on the FIRST run for a given (orderId, amount)
    // tuple — PostHog dedupes by distinct_id+event+timestamp so even
    // if a duplicate fires, the row collapses.
    captureServerEvent({
      userId: request.auth.uid,
      event: "refund_issued",
      props: {
        orderId,
        refundId: refund.id,
        refundAmountCents: refundDocAmountCents,
        currency: refund.currency || "usd",
        initiatedBy: refundActor,
        reason: refundParams.reason,
        fullRefund: isFullRefund,
        buyerId: pre.buyerId || null,
        sellerId: pre.sellerId,
        listingId: pre.listingId || null,
      },
    });

    return {
      refundId: refund.id,
      status: refund.status,
      amountCents: refund.amount,
      fullRefund: isFullRefund,
      relistOffer: asked(relistOffer),
      ...(relistOffer === "auto" ? {relisted: true} : {}),
    };
}

// ─────────────────────────────────────────────────────────────
// generateListingDescription + suggestListingPrice (Gemini) RETIRED
// 2026-09-24 (founder ruling, Listing v2): replaced by the single
// draftListingFromPhotos callable in ./listingAssist.js (Anthropic
// Haiku 4.5 — title + description + condition + photo-read specs +
// price band in one call). The deployed Gemini functions are deleted
// from prod in the same r257 lane; geminiSecret STAYS — moderateMessage
// still uses it. Privacy §6 swaps the processor entry in the same bump.
// ─────────────────────────────────────────────────────────────


// ──────────────────────────────────────────────────────────────────────
// CONTENT MODERATION TRIGGERS
//
// Apple App Store guideline 1.2 requires UGC apps to filter offensive
// content. The canonical filter lives in moderation/contentFilter.js —
// these triggers are the chokepoints that delete / clear UGC docs when
// the filter rejects them. Audit writes to moderationLog/{auto_id}
// happen inside scanContent (best-effort, never blocks the reject
// path). All four contentType values covered:
//
//   listing  → moderateListingOnCreate (delete on reject)
//   message  → moderateMessage (existing PII trigger + new content
//                filter) + sendMessage callable pre-check (throws
//                HttpsError on reject)
//   profile  → moderateProfileOnWrite (onUpdate; clears offending
//              field) + moderateProfileOnCreate (onCreate; same)
//              + moderateUserDocOnWrite (users/{uid}.displayName)
//   offer    → moderateOfferOnCreate (delete on reject)
//
// The legacy EXPLICIT_BLOCKLIST / findExplicitTerm helpers below are
// kept ONLY because `moderateMessage` (line ~2616) still calls
// modDetectOffPlatform which is a different (PII-focused) detector.
// findExplicitTerm itself is no longer used — superseded by
// scanContent. Left in place to avoid touching unrelated areas.
// ──────────────────────────────────────────────────────────────────────
// Lazy-init via thin wrappers — defers loading the bad-words filter
// + customBlocklist construction until first scan. The matching
// pattern is inside contentFilter.js itself (getFilter()). Keeps the
// deploy-time discovery scan fast.
function scanContent(...args) {
  return require("./moderation/contentFilter").scanContent(...args);
}
function scanFields(...args) {
  return require("./moderation/contentFilter").scanFields(...args);
}

const EXPLICIT_BLOCKLIST = [
  "fuck", "shit", "asshole", "bitch", "cunt", "dick ", "pussy", "cock ",
  "tits", "tit ", "whore", "slut", "bastard", "retard", "fag", "faggot",
  "nigger", "nigga", "kike", "spic", "chink", "tranny", "dyke",
  "jizz", "blowjob", "handjob", "rimjob",
  "porn", "xxx", "nude", "nudes", "naked", "sex", "sexy", "sexual", "erotic",
  "horny", "penis", "vagina", "boobs", "boob", "nipple", "orgasm",
  "masturbat", "wank", "rape", "molest", "pedo",
  "beastiality", "bestiality", "incest",
];

function findExplicitTerm(text) {
  if (!text) return null;
  const s = String(text).toLowerCase();
  for (const term of EXPLICIT_BLOCKLIST) {
    const trimmed = term.trim();
    const re = new RegExp("\\b" + trimmed + "\\b", "i");
    if (re.test(s)) return trimmed;
  }
  return null;
}

// ── moderateListingOnCreate ─────────────────────────────────────────
// Fires on listings/{id} create. Calls scanContent across every
// freeform field. If ANY field violates, the listing is deleted and
// a moderationLog audit row is written. We deliberately do NOT log
// the matched term or full field contents — scanContent already
// captured the redacted excerpt in moderationLog.
exports.moderateListingOnCreate = onDocumentCreated(
    {document: "listings/{listingId}", ...LIGHT_TRIGGER, secrets: [OPS_ALERT_WEBHOOK]},
    async (event) => {
      const snap = event.data;
      if (!snap) return;
      const d = snap.data() || {};
      const sellerId = d.sellerId || null;
      const listingId = event.params.listingId;

      // Admin already vetted this content (re-created via releaseListingHold,
      // which sets moderationCleared — a field the create RULE whitelist blocks
      // clients from setting, so only the admin path can reach here). Skip the
      // re-scan so a released false-positive doesn't loop back into the queue.
      if (d.moderationCleared === true) return;

      const {scanFields: _scan, shouldHoldListing} =
        require("./moderation/contentFilter");
      let result;
      try {
        result = await _scan(
            {title: d.title, brand: d.brand, desc: d.desc,
              cat: d.cat, condition: d.condition,
              ...require("./lib/listingSchema").specScanFields(d.specs)},
            "listing", sellerId, null);
      } catch (e) {
        // scanFields is internally fail-open, but if it ever THROWS, treat it
        // as an unverifiable scan → FAIL CLOSED (hold), never pass.
        logger.error("moderateListingOnCreate: scan threw — failing closed", e);
        result = {clean: true, degraded: true, category: null};
      }

      const decision = shouldHoldListing(result);
      if (!decision.hold) return; // clean + verified → leave live

      // HOLD FOR REVIEW (was: silent delete). Quarantine the full content so an
      // admin can release (re-create) it; the live listing is removed from the
      // marketplace; the seller is notified; admin is alerted. A content
      // violation AND a degraded/errored scan both land here (fail closed).
      const db = admin.firestore();
      try {
        await db.collection("listingHolds").doc(listingId).set({
          listingId,
          sellerId,
          content: d, // full snapshot — restorable by releaseListingHold
          reason: decision.reason,
          category: result.category || null,
          redactedExcerpt: result.redactedExcerpt || null,
          status: "pending",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          // TTL: discarded ~HOLD_TTL_DAYS later. Discard ≠ publish — only the
          // admin releaseListingHold ever re-creates the listing.
          expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + HOLD_TTL_MS),
        });
        await snap.ref.delete(); // remove from the live marketplace
        await writeNotification(sellerId, {
          type: "listing_under_review",
          title: "Your listing is under review",
          body: `"${String(d.title || "Your listing").slice(0, 40)}" is being ` +
            "reviewed and isn't visible yet. We'll restore it if it's all clear.",
          listingId,
        });
        await opsAlert("warn", "Listing held for review", {
          listingId, sellerId, reason: decision.reason,
          category: result.category || null,
        });
        logger.warn("moderation: listing HELD for review", {
          listingId, sellerId, reason: decision.reason});
      } catch (e) {
        logger.error("moderateListingOnCreate: hold failed", e);
      }
    },
);

// releaseListingHold(holdId, note?) — admin-only. Re-creates the held listing
// from its quarantined content (the ONLY path that republishes a held listing;
// TTL expiry just discards). Sets moderationCleared so the re-create doesn't
// loop back through moderateListingOnCreate. Mirrors releaseHold for messages.
exports.releaseListingHold = onCall(
    {...USER_CALLABLE},
    async (req) => {
      adminGate(req);
      const {holdId, note} = req.data || {};
      if (!holdId || typeof holdId !== "string") {
        throw new HttpsError("invalid-argument", "holdId required");
      }
      const db = admin.firestore();
      const holdRef = db.collection("listingHolds").doc(holdId);
      const snap = await holdRef.get();
      if (!snap.exists) {
        throw new HttpsError("not-found",
            "Listing hold not found (it may have expired and been discarded).");
      }
      const hold = snap.data() || {};
      if (hold.status !== "pending") {
        throw new HttpsError("failed-precondition",
            `Hold is '${hold.status || "unknown"}', not pending.`);
      }
      if (!hold.content || !hold.listingId) {
        throw new HttpsError("failed-precondition",
            "Hold is missing listing content.");
      }
      // 2026-11-16: the hold snapshot is taken before the client attaches
      // photos, so content.photos is usually []. Rebuild it from the uploads
      // in Storage (lib/holdPhotos.js), and keep the photoVariants that
      // optimizeListingPhoto already wrote onto the (ghost) listing doc.
      const restored = {...hold.content, moderationCleared: true};
      let photosRebuilt = 0;
      if (!Array.isArray(restored.photos) || restored.photos.length === 0) {
        try {
          const {photosForHeldListing} = require("./lib/holdPhotos");
          const urls = await photosForHeldListing(admin.storage().bucket(),
              hold.sellerId || restored.sellerId, hold.listingId);
          if (urls.length) {
            restored.photos = urls;
            photosRebuilt = urls.length;
          }
        } catch (e) {
          logger.warn("releaseListingHold: photo rebuild failed", {holdId, err: e && e.message});
        }
      }
      const ghost = await db.collection("listings").doc(hold.listingId).get();
      const pv = ghost.exists ? ghost.get("photoVariants") : null;
      if (pv && typeof pv === "object" && !restored.photoVariants) restored.photoVariants = pv;
      if (!Array.isArray(restored.photos) || restored.photos.length === 0) {
        throw new HttpsError("failed-precondition",
            "No photos found for this hold, so the listing would stay hidden. Not released.");
      }
      // Remove the empty copy first so this is a CREATE: onListingLive (the
      // seller's "your listing is live" email + push) only fires on create.
      // Found 2026-11-16: releasing over the ghost was an update, so the
      // released seller was never told.
      if (ghost.exists) await db.collection("listings").doc(hold.listingId).delete();
      await db.collection("listings").doc(hold.listingId).set(restored, {merge: false});
      await holdRef.set({
        status: "released",
        releasedAt: admin.firestore.FieldValue.serverTimestamp(),
        releasedBy: req.auth.uid,
        releaseNote: String(note || "").slice(0, 300),
      }, {merge: true});
      await logAdminAction(req, "release_listing_hold", "listingHold", holdId,
          note, {listingId: hold.listingId});
      logger.info(`releaseListingHold: restored ${hold.listingId} from ${holdId}`, {photosRebuilt});
      return {ok: true, restored: true, listingId: hold.listingId, photosRebuilt};
    },
);

// ── Listing photo Storage GC helpers ────────────────────────────────
// Photos live at Storage path `listings/{sellerId}/{listingId}/{file}`
// and are persisted on the listing doc as Firebase download URLs of the
// form:
//   https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<enc-path>?alt=media&token=...
// `storagePathFromDownloadUrl` reverses that encoding back to the object
// path so we can address the file via the Admin SDK. Returns null for
// anything that isn't a recognizable Firebase Storage download URL
// (e.g. a gs:// URI or an external URL) — callers skip those rather
// than risk deleting an unrelated object.
function storagePathFromDownloadUrl(url) {
  if (!url || typeof url !== "string") return null;
  const m = url.match(/\/o\/([^?]+)/);
  if (!m || !m[1]) return null;
  let path;
  try {
    path = decodeURIComponent(m[1]);
  } catch (_e) {
    return null;
  }
  // Only ever touch objects under the listings/ prefix. Defense in
  // depth: a malformed/forged URL can never make us delete outside the
  // listing photo namespace.
  if (!path.startsWith("listings/")) return null;
  return path;
}

// Whether a string is a download URL pointing at OUR Storage bucket.
// Image moderation runs only on objects in our bucket (optimizeListingPhoto
// + Cloud Vision SafeSearch); accepting an arbitrary external URL in
// listings.photos[] would render unmoderated content to buyers via the
// offers panel + SEO LD-JSON paths. This is the callable-side equivalent
// of allPhotosInBucket() in firestore.rules — same prefix check, applied
// inline because the Admin SDK bypasses rules.
function isInBucketStorageUrl(url) {
  if (typeof url !== "string") return false;
  return /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/teebox-market\.firebasestorage\.app\//.test(url)
      || /^https:\/\/teebox-market\.firebasestorage\.app\//.test(url);
}

// Delete any Storage objects whose download URL was in `beforeUrls` but
// is no longer in `afterUrls`. Best-effort: a Storage hiccup is logged
// but never blocks the moderation/edit path. `expectedListingId`
// constrains deletes to the listing's own folder.
async function deleteRemovedListingPhotos(beforeUrls, afterUrls, expectedListingId) {
  const before = Array.isArray(beforeUrls) ? beforeUrls : [];
  const after = new Set(
      (Array.isArray(afterUrls) ? afterUrls : []).map((u) => String(u)));
  const removed = before
      .map((u) => String(u))
      .filter((u) => !after.has(u));
  if (removed.length === 0) return;
  // Named explicitly: callables deployed via the gcloud lane have no default
  // storageBucket in FIREBASE_CONFIG, so bucket() with no name throws.
  // Same bucket optimizeListingPhoto writes listing photos into.
  const bucket = admin.storage().bucket("teebox-market.firebasestorage.app");
  await Promise.allSettled(removed.map(async (url) => {
    const path = storagePathFromDownloadUrl(url);
    if (!path) return;
    // Path shape: listings/{sellerId}/{listingId}/{file}. Only delete
    // when the listingId segment matches the doc being edited so a
    // crafted URL can't GC another listing's photos.
    const seg = path.split("/");
    if (seg.length < 4 || seg[2] !== String(expectedListingId)) return;
    // The original plus its WebP derivatives (lib/listingPhotoVariants.js
    // writes `${objName}_${size}.webp`).
    for (const p of [path, `${path}_w400.webp`, `${path}_w800.webp`, `${path}_w1200.webp`]) {
      try {
        await bucket.file(p).delete({ignoreNotFound: true});
      } catch (e) {
        logger.warn("listing photo GC: delete failed", {path: p, err: e && e.message});
      }
    }
  }));
  logger.info("listing photo GC: removed photos deleted", {listingId: expectedListingId, count: removed.length});
}

// photoVariants is keyed by photo INDEX. When an edit removes or reorders
// photos, re-key each surviving photo's variants to its new index (matched by
// storage object path, not position) so cards never show a removed photo or a
// deleted variant. Variants for a photo that has none yet are left for
// optimizeListingPhoto to fill.
function rekeyPhotoVariants(prevVariants, nextPhotos) {
  const byPath = new Map();
  for (const v of Object.values(prevVariants || {})) {
    const any = v && (v.w400 || v.w800 || v.w1200);
    const vp = any ? storagePathFromDownloadUrl(String(any)) : null;
    if (vp) byPath.set(vp.replace(/_w(400|800|1200)\.webp$/, ""), v);
  }
  const out = {};
  (nextPhotos || []).forEach((u, j) => {
    const p = storagePathFromDownloadUrl(String(u));
    if (p && byPath.has(p)) out[String(j)] = byPath.get(p);
  });
  return out;
}


// Listing statuses where a seller edit is FORBIDDEN. A listing that is
// reserved by a buyer (`pending`) or sold/in-fulfillment must not have
// its price/title/etc. changed out from under an in-flight purchase.
// The listing doc itself only ever holds `active|expired|pending|sold|
// flagged|removed`; the order-side `paid|shipped|delivered_pending_
// inspection|complete` names are included so the lock set stays correct
// if listing status vocabulary is ever widened to mirror fulfillment.
const LISTING_LOCKED_STATUSES = [
  "sold", "pending", "pending_payment", "paid", "shipped",
  "delivered_pending_inspection", "complete",
];

function lockedReasonForStatus(status) {
  switch (status) {
    case "sold": return "it has already sold";
    case "pending":
    case "pending_payment": return "a buyer is currently checking out";
    case "paid": return "it has been paid for";
    case "shipped": return "it has shipped";
    case "delivered_pending_inspection":
      return "it was delivered and is awaiting buyer inspection";
    case "complete": return "the sale is complete";
    case "flagged": return "it's currently under review";
    default: return `its status is "${status}"`;
  }
}

// ── moderateListingOnUpdate: DELETED 2026-11-19 (founder OK) ─────────
// The gen2 onUpdate trigger had received malformed events (no before/after)
// since the May 2026 runtime change, so it never moderated anything; it only
// logged errors and wrote "trigger_malfunction" rows (2,980, exported to
// ~/Desktop/teebox-private before removal). Its two duties now live in:
//   • content moderation: updateListing's synchronous scanFields pre-write
//     gate + firestore.rules limiting direct writes to operational fields;
//   • removed-photo Storage GC: updateListing (deleteRemovedListingPhotos,
//     with photoVariants re-keyed by rekeyPhotoVariants).
// No onUpdate triggers (#34).

// ─────────────────────────────────────────────────────────────
// updateListing (callable) — the canonical seller listing-EDIT path.
//
// Why a callable rather than a direct client Firestore write:
//   • Locked-status enforcement must read the CURRENT server state
//     (status can flip to pending/sold the instant a buyer checks
//     out — a client-side check races that). The Admin SDK reads the
//     authoritative doc inside the function.
//   • Server-side content pre-scan rejects a profane edit
//     synchronously (HttpsError) so the seller gets immediate
//     feedback (the old moderateListingOnUpdate async backstop was deleted 2026-11-19)
//     backstop for anything that slips the pre-check.
//   • createdAt / sellerId / id / status / server-owned counters are
//     never accepted from the client here.
//
// firestore.rules relationship: the rules still permit a seller to
// write the SAME editable whitelist directly on their own
// non-locked listing (renew/pin paths rely on that, and it's
// defense-in-depth). The callable is the product edit path; the
// rules are the backstop. They are coherent — the rules' locked
// gate (status must be active|expired) is a strict SUBSET of this
// callable's lock set, so nothing the callable rejects could sneak
// through the rules, and nothing the callable writes is wider than
// the rules allow.
// ─────────────────────────────────────────────────────────────
exports.updateListing = onCall(USER_CALLABLE, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in");
  }
  const uid = request.auth.uid;
  const data = request.data || {};
  const listingId = data.listingId;
  if (!listingId || typeof listingId !== "string" ||
      listingId.length > 128) {
    throw new HttpsError("invalid-argument", "listingId required");
  }

  const db = admin.firestore();
  const ref = db.collection("listings").doc(listingId);
  const snap = await VAULT.get(db, listingId); // the seller's own, also when buyers can't see it
  if (!snap.exists) {
    throw new HttpsError("not-found", "Listing not found.");
  }
  const cur = snap.data() || {};

  // Ownership: only the seller who owns the listing can edit it.
  if (cur.sellerId !== uid) {
    throw new HttpsError(
        "permission-denied", "You can only edit your own listings.");
  }

  // Locked-status gate. A reserved/sold/in-fulfillment listing must
  // not change out from under an in-flight purchase. Return a
  // structured error carrying the actual status + a human reason so
  // the client can render: "This listing is locked because [reason].
  // Contact support if you need to make a change."
  const status = cur.status || "active";
  if (LISTING_LOCKED_STATUSES.includes(status)) {
    throw new HttpsError(
        "failed-precondition",
        "This listing is locked and cannot be edited.",
        {
          error: "listing_locked",
          status,
          reason: lockedReasonForStatus(status),
        });
  }

  // ── Validation: mirror submitListing's create-time checks ──
  const title = typeof data.title === "string" ? data.title.trim() : "";
  const brand = typeof data.brand === "string" ? data.brand.trim() : "";
  const cat = typeof data.cat === "string" ? data.cat : "";
  const condition =
    typeof data.condition === "string" ? data.condition : "";
  const desc = typeof data.desc === "string" ? data.desc.trim() : "";
  const price = Number(data.ask);
  // Quantity: strict integer 1..99 if sent; preserve current if omitted.
  // The old parseInt-and-clamp path silently defaulted missing/bad
  // input to 1, which would reset a 5-stock listing to 1 on any edit
  // that didn't re-send quantity. Fail loud on bad input; preserve on
  // missing.
  let quantity;
  if (data.quantity === undefined || data.quantity === null) {
    quantity = Number.isInteger(cur.quantity) && cur.quantity >= 1 ?
      cur.quantity : 1;
  } else if (!Number.isInteger(data.quantity) ||
             data.quantity < 1 || data.quantity > 99) {
    throw new HttpsError("invalid-argument",
        "Quantity must be a whole number between 1 and 99.");
  } else {
    quantity = data.quantity;
  }
  // Shopify sync (feat/shopify-sync, 2026-12-05): a listing linked to a live
  // Shopify item takes its price and stock from Shopify. Refuse a change to
  // either (the form sends both; unchanged values pass). No reads unless the
  // listing came from Shopify sync.
  {
    const managed = require("./lib/shopify/managed");
    if (await managed.managedByShopify(db, listingId, cur)) {
      const fields = managed.changedManagedFields(cur,
          {price: data.ask == null ? undefined : price, quantity});
      if (fields.length) {
        throw new HttpsError("failed-precondition", managed.MESSAGE,
            {error: "managed_in_shopify", fields});
      }
    }
  }
  const photos = Array.isArray(data.photos) ?
    data.photos.filter((u) => typeof u === "string" && u.length > 0) : [];

  // Image-moderation boundary. Cloud Vision SafeSearch only runs on
  // objects uploaded into our bucket via optimizeListingPhoto. If
  // photos[] is allowed to reference external URLs, a client (this
  // callable bypasses rules — Admin SDK) can plant unmoderated content
  // that the offers panel + SEO LD-JSON render unconditionally. Reject
  // any URL outside the bucket prefix. The firestore.rules side
  // (allPhotosInBucket) enforces the same invariant on direct writes.
  // New photos must be in this listing's own folder (see isOwnPhoto in
  // firestore.rules): the scanner flags the listing named in the path.
  const ownPrefix = `listings/${uid}/${listingId}/`;
  const {objectPathFromUrl} = require("./lib/photoPrune");
  const already = new Set((Array.isArray(cur.photos) ? cur.photos : []).map(String));
  const isOwn = (u) => {
    const p = objectPathFromUrl(u) || "";
    return p.startsWith(ownPrefix) && !p.slice(ownPrefix.length).includes("/") && !/_w\d+\.webp$/i.test(p);
  };
  if (photos.some((u) => !isInBucketStorageUrl(u) || !(already.has(u) || isOwn(u)))) {
    throw new HttpsError(
        "invalid-argument",
        "All photos must be uploaded through the listing form.",
        {error: "photo_url_invalid"});
  }

  if (!title || !brand || !cat || !condition) {
    throw new HttpsError(
        "invalid-argument", "Please fill in all required fields.");
  }
  if (title.length > 120 || brand.length > 60 ||
      cat.length > 40 || condition.length > 40) {
    throw new HttpsError("invalid-argument", "A field is too long.");
  }
  if (desc.length > 4000) {
    throw new HttpsError("invalid-argument", "Description is too long.");
  }
  if (!Number.isFinite(price) || price <= 0 || price >= 1000000) {
    throw new HttpsError(
        "invalid-argument", "Please enter a valid price.");
  }
  // Price floor (Structure 2, founder ruling 2026-09-08): buyers fund
  // shipping now, so the Structure-1 label-affordability floors are
  // retired — a token $5 floor stays to deter junk listings. Mirrors
  // categoryFloor() in firestore.rules (which covers direct-write
  // creates) and collectSellErrors client-side.
  const priceFloor = 5;
  if (price < priceFloor) {
    throw new HttpsError(
        "invalid-argument",
        `Minimum listing price is $${priceFloor}.`);
  }
  if (photos.length < 1) {
    throw new HttpsError(
        "invalid-argument", "Add at least one photo.");
  }
  if (photos.length > 10) {
    throw new HttpsError(
        "invalid-argument", "A listing can have at most 10 photos.");
  }
  // Same photo rules at every price (founder, 2026-11-23).
  const isHighValue = price >= 300;

  // ── Server-side content pre-scan (synchronous reject) ──
  // Same fields the moderateListingOnUpdate trigger scans. Reject
  // shape matches sendMessage so the client's isContentViolationError
  // / showContentViolationToast path lights up unchanged.
  //
  // FAILURE MODE: if the scan throws or runs in a reduced/degraded state,
  // still ALLOW the edit but mark the listing `needsReview` and log it so a
  // human can re-check — content is never passed through unchecked. A clean
  // scan persists normally; a hard violation still hard-rejects below.
  let modResult;
  try {
    modResult = await scanFields(
        {title, brand, desc, cat, condition,
          ...require("./lib/listingSchema").specScanFields(data.specs)},
        "listing", uid, request);
  } catch (e) {
    logger.error(
        "updateListing: content scan threw — allowing edit but flagging " +
        "needsReview", e);
    modResult = {clean: true, degraded: true};
  }
  if (!modResult.clean) {
    throw new HttpsError("invalid-argument", "Content violation", {
      error: "content_violation",
      category: modResult.category,
    });
  }
  const scanDegraded = !!modResult.degraded;

  // ── Persist the editable set + updatedAt. Never touch sellerId,
  // createdAt, status, id, or server-owned counters. bid is derived
  // the same way submitListing derives it (90% of ask) so the
  // bid/ask invariant the rules enforce holds. ──
  // Listing v2 (r257): structured specs. Validate hard — client-supplied.
  const SPEC_CATS = ["driver", "fairway", "hybrid", "iron-set",
    "single-iron", "wedge", "putter", "balls", "bag", "apparel", "shoes",
    "headcover", "accessories", "shaft", "other"];
  let specCategory = null;
  let specs = null;
  if (data.specCategory != null) {
    specCategory = String(data.specCategory);
    if (!SPEC_CATS.includes(specCategory)) {
      throw new HttpsError("invalid-argument", "Unknown spec category.");
    }
  }
  if (data.specs != null) {
    if (typeof data.specs !== "object" || Array.isArray(data.specs)) {
      throw new HttpsError("invalid-argument", "Bad specs shape.");
    }
    const entries = Object.entries(data.specs);
    if (entries.length > 30) {
      throw new HttpsError("invalid-argument", "Too many spec fields.");
    }
    specs = {};
    for (const [k, v] of entries) {
      if (typeof k !== "string" || k.length > 40 ||
          !/^[a-zA-Z][a-zA-Z0-9]{0,39}$/.test(k)) {
        throw new HttpsError("invalid-argument", "Bad spec key.");
      }
      const val = String(v);
      if (val.length > 120) {
        throw new HttpsError("invalid-argument", "Spec value too long.");
      }
      specs[k] = val;
    }
  }

  const update = {
    title,
    brand,
    cat,
    ask: price,
    bid: Math.round(price * 0.9),
    condition,
    desc,
    ...(specCategory != null ? {specCategory} : {}),
    ...(specs != null ? {specs} : {}),
    photos,
    quantity,
    requiresAuth: isHighValue,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  // 2026-11-19: photo bookkeeping moved here from the (deleted)
  // moderateListingOnUpdate trigger. Only when the photo list changed.
  const prevPhotos = Array.isArray(cur.photos) ? cur.photos.map(String) : [];
  const photosChanged = prevPhotos.length !== photos.length ||
    prevPhotos.some((u, i) => u !== String(photos[i]));
  if (photosChanged && cur.photoVariants && typeof cur.photoVariants === "object") {
    update.photoVariants = rekeyPhotoVariants(cur.photoVariants, photos);
  }
  // Edit-scan degraded (a moderation layer failed open): allow the edit
  // but flag it for human review rather than silently trusting it.
  if (scanDegraded) {
    update.needsReview = true;
    update.needsReviewReason = "edit_scan_degraded";
    update.needsReviewAt = admin.firestore.FieldValue.serverTimestamp();
  }
  // authReviewState changes only when the price crosses the high-value
  // line: new high-value → pending (an admin looks afterwards; it stays
  // live), dropped below → na.
  const wasHighValue = !!cur.requiresAuth;
  if (cur.authReviewState === "rejected") {
    // An edit (or a lower price) never clears a rejected review.
  } else if (isHighValue && !wasHighValue) {
    update.authReviewState = "pending";
  } else if (!isHighValue && wasHighValue) {
    update.authReviewState = "na";
  }

  try {
    await VAULT.withOpen(db, listingId, async () => {
      if (snap.private) VAULT.assertOpen((await ref.get()).data());
      await ref.update(update);
    }, {sellerId: uid});
  } catch (e) {
    logger.error("updateListing write failed", e);
    throw new HttpsError("internal", "Could not save your changes.");
  }
  // Moved to clubs or bags: that needs a ship-from address (2026-12-17).
  if (cat !== cur.cat) {
    await require("./lib/shipFromHold").recheck(db, admin.firestore.FieldValue, listingId);
  }
  // Removing the photo that failed its check may be all a flagged listing
  // needed; there is no new upload to trigger a re-scan in that case.
  if (photosChanged && status === "flagged") {
    await releaseFlagIfClean({listingId, sellerId: uid, objPath: "", annotation: null})
        .catch((e) => logger.warn("updateListing: flag re-check failed", {listingId, error: String(e && e.message || e)}));
  }
  // Storage GC for photos the seller removed (after the write, best-effort;
  // never fails the edit).
  if (photosChanged) {
    try {
      await deleteRemovedListingPhotos(prevPhotos, photos, listingId);
    } catch (e) {
      logger.warn("updateListing: photo GC failed", {listingId, err: e && e.message});
    }
  }
  if (scanDegraded) {
    logger.error(
        "updateListing: content scan DEGRADED — edit allowed but flagged " +
        "needsReview for a human", {listingId, uid});
    try {
      await admin.firestore().collection("moderationLog").add({
        uid, contentType: "listing", category: null, redactedExcerpt: null,
        originatingIp: null, action: "scan_degraded", listingId,
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
        notes: "updateListing content scan ran degraded (a moderation layer " +
          "failed open). Edit allowed but the listing is flagged needsReview.",
      });
    } catch (_e) { /* best-effort audit */ }
  }
  return {ok: true, listingId};
});

// ── updateProfile (callable) ───────────────────────────────────────
// Profile-path mirror of updateListing's synchronous moderation gate.
// profiles/{uid} content (displayName/bio/location) is written ONLY
// through this callable so it gets a synchronous scanFields pre-write
// scan. firestore.rules restricts direct client writes to these content
// fields (callable-only). Same handling as updateListing: a hard
// violation rejects; a scan that throws still saves but flags
// needsReview + logs for human review.
exports.updateProfile = onCall(USER_CALLABLE, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to update your profile.");
  }
  const uid = request.auth.uid;
  const data = request.data || {};

  // r170: content fields are written only when PROVIDED — an absent field no
  // longer blanks the stored value. (Pre-r170 clients always send all three
  // strings, so this is backward-compatible; it makes partial saves like the
  // name-gate and sign-in seeding safe.) A PROVIDED displayName must be a
  // real name: blanking it is rejected, as are too-short and reserved /
  // staff-impersonation names. Moderation triggers (Admin SDK writes) can
  // still clear a violating name — that path bypasses this callable.
  const hasField = (k) => typeof data[k] === "string";
  const displayName = hasField("displayName") ?
    data.displayName.replace(/\s+/g, " ").trim().slice(0, 60) : null;
  const bio = hasField("bio") ? data.bio.trim().slice(0, 600) : null;
  const location = hasField("location") ?
    data.location.trim().slice(0, 80) : null;

  if (displayName !== null) {
    if (displayName.length < 2) {
      throw new HttpsError(
          "invalid-argument",
          "Display name must be at least 2 characters.",
          {error: "display_name_required"});
    }
    const RESERVED_NAMES = new RegExp(
        "^(teebox|admin|administrator|support|moderator|mod|" +
        "teebox\\s+(support|admin|team|official|staff))$", "i");
    if (RESERVED_NAMES.test(displayName)) {
      throw new HttpsError(
          "invalid-argument", "That display name is reserved.",
          {error: "display_name_reserved"});
    }
  }

  const updates = {
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (displayName !== null) updates.displayName = displayName;
  if (bio !== null) updates.bio = bio;
  if (location !== null) updates.location = location;

  if (data.handicap !== undefined && data.handicap !== null &&
      data.handicap !== "") {
    const hc = Number(data.handicap);
    if (!Number.isFinite(hc) || hc < -10 || hc > 54) {
      throw new HttpsError(
          "invalid-argument", "Handicap must be between -10 and 54.");
    }
    updates.handicap = hc;
  }

  if (Array.isArray(data.golfBag)) {
    const seen = new Set();
    updates.golfBag = data.golfBag
        .filter((s) => typeof s === "string")
        .map((s) => s.trim().slice(0, 60))
        .filter((s) => s.length > 0)
        .filter((s) => {
          const k = s.toLowerCase();
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        })
        .slice(0, 14);
  }

  // avatarUrl is uploaded client-side to our Storage bucket; only accept
  // an in-bucket URL (same invariant as listing photos).
  if (typeof data.avatarUrl === "string" && data.avatarUrl.length > 0) {
    if (!isInBucketStorageUrl(data.avatarUrl)) {
      throw new HttpsError(
          "invalid-argument", "Invalid avatar image.",
          {error: "avatar_url_invalid"});
    }
    updates.avatarUrl = data.avatarUrl;
  }

  // ── Synchronous content scan (reject on hit; degraded → needsReview) ──
  let modResult;
  try {
    modResult = await scanFields(
        {
          displayName: displayName || "",
          bio: bio || "",
          location: location || "",
        }, "profile", uid, request);
  } catch (e) {
    logger.error(
        "updateProfile: content scan threw — saving but flagging " +
        "needsReview", e);
    modResult = {clean: true, degraded: true};
  }
  if (!modResult.clean) {
    throw new HttpsError("invalid-argument", "Content violation", {
      error: "content_violation",
      category: modResult.category,
    });
  }
  const scanDegraded = !!modResult.degraded;
  if (scanDegraded) {
    updates.needsReview = true;
    updates.needsReviewReason = "profile_scan_degraded";
    updates.needsReviewAt = admin.firestore.FieldValue.serverTimestamp();
  }

  try {
    await admin.firestore().collection("profiles").doc(uid)
        .set(updates, {merge: true});
  } catch (e) {
    logger.error("updateProfile write failed", e);
    throw new HttpsError("internal", "Could not save your profile.");
  }
  if (scanDegraded) {
    logger.error(
        "updateProfile: content scan DEGRADED — profile saved but flagged " +
        "needsReview for a human", {uid});
    try {
      await admin.firestore().collection("moderationLog").add({
        uid, contentType: "profile", category: null, redactedExcerpt: null,
        originatingIp: null, action: "scan_degraded", listingId: null,
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
        notes: "updateProfile content scan ran degraded (a moderation layer " +
          "failed open). Edit allowed but the profile is flagged needsReview.",
      });
    } catch (_e) { /* best-effort audit */ }
  }
  return {ok: true};
});

// ── moderateProfileOnCreate / OnWrite (profiles/{uid}) ─────────────
// Profile docs hold the public-facing displayName + bio. We clear
// the offending field rather than delete the doc (user still needs
// an account). Both create + update paths covered.
// Alert (never silently pass) when an UPDATE moderation handler receives an
// event with no before/after snapshots. A silent early-exit is
// indistinguishable from "no moderation needed," so we log + flag for review
// instead. Mirrors the alert in moderateListingOnUpdate.
async function _alertModerationMalfunction(contentType, event) {
  logger.error(
      `moderate ${contentType} update: malformed event — no before/after`,
      {
        hasEventData: !!(event && event.data),
        eventKeys: event ? Object.keys(event).slice(0, 30) : null,
        eventParams: event && event.params,
      });
  try {
    await admin.firestore().collection("moderationLog").add({
      uid: null, contentType, category: null, redactedExcerpt: null,
      originatingIp: null, action: "trigger_malfunction", listingId: null,
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
      notes: `moderate ${contentType} update received an event with no ` +
        "before/after snapshots; content was not re-scanned for this write. " +
        "Flagged for review.",
    });
  } catch (e) {
    logger.error(`moderation ${contentType}: malfunction audit write failed`, e);
  }
}

async function _moderateProfileDoc(event, isCreate) {
  const dataSnap = isCreate ?
    (event.data) :
    (event.data && event.data.after);
  if (!dataSnap) {
    if (!isCreate) await _alertModerationMalfunction("profile", event);
    return;
  }
  const after = dataSnap.data() || {};
  const uid = event.params.userId;
  const fields = ["displayName", "bio", "location"];
  const updates = {};
  for (const f of fields) {
    const val = after[f];
    if (!val || typeof val !== "string") continue;
    // On update, skip fields that didn't change — scanContent on the
    // before-value already ran on its create trigger.
    if (!isCreate) {
      const before = event.data.before && event.data.before.data() || {};
      if (before[f] === val) continue;
    }
    const result = await scanContent(val, "profile", uid, null);
    if (!result.clean) {
      updates[f] = "";
      logger.warn(
          "moderation: cleared profile field (content violation)",
          {userId: uid, field: f, category: result.category},
      );
    }
  }
  if (Object.keys(updates).length === 0) return;
  try {
    await dataSnap.ref.set(updates, {merge: true});
  } catch (e) {
    logger.error("moderation: profile clear failed", e);
  }
}

exports.moderateProfileOnCreate = onDocumentCreated(
    {document: "profiles/{userId}", ...LIGHT_TRIGGER},
    async (event) => {
      try {
        await _moderateProfileDoc(event, true);
      } catch (e) {
        logger.error("moderateProfileOnCreate error", e);
      }
    },
);

exports.moderateProfileOnWrite = onDocumentUpdated(
    {document: "profiles/{userId}", ...LIGHT_TRIGGER},
    async (event) => {
      try {
        await _moderateProfileDoc(event, false);
      } catch (e) {
        logger.error("moderateProfileOnWrite error", e);
      }
    },
);

// ── moderateUserDocOnWrite (users/{uid}.displayName) ────────────────
// users/{uid} also carries a displayName field (separate from
// profiles/{uid}). Sweep on create + update. Clears the field on
// violation; never deletes the user doc.
async function _moderateUserDoc(event, isCreate) {
  const dataSnap = isCreate ? event.data : (event.data && event.data.after);
  if (!dataSnap) {
    if (!isCreate) await _alertModerationMalfunction("user", event);
    return;
  }
  const after = dataSnap.data() || {};
  const uid = event.params.uid;
  if (!after.displayName || typeof after.displayName !== "string") return;
  if (!isCreate) {
    const before = event.data.before && event.data.before.data() || {};
    if (before.displayName === after.displayName) return;
  }
  const result = await scanContent(after.displayName, "profile", uid, null);
  if (result.clean) return;
  logger.warn(
      "moderation: cleared users.displayName (content violation)",
      {uid, category: result.category},
  );
  try {
    await dataSnap.ref.set({displayName: ""}, {merge: true});
  } catch (e) {
    logger.error("moderation: users displayName clear failed", e);
  }
}

exports.moderateUserDocOnCreate = onDocumentCreated(
    {document: "users/{uid}", ...LIGHT_TRIGGER},
    async (event) => {
      try {
        await _moderateUserDoc(event, true);
      } catch (e) {
        logger.error("moderateUserDocOnCreate error", e);
      }
    },
);

exports.moderateUserDocOnUpdate = onDocumentUpdated(
    {document: "users/{uid}", ...LIGHT_TRIGGER},
    async (event) => {
      try {
        await _moderateUserDoc(event, false);
      } catch (e) {
        logger.error("moderateUserDocOnUpdate error", e);
      }
    },
);

// reconcileUserDisplayNames — weekly self-heal for moderateUserDocOnUpdate,
// the #34-unreliable trigger that clears a violating users/{uid}.displayName
// on EDIT (displayName is a direct client write — no synchronous gate). A
// dropped onUpdate lets an abusive rename persist; this re-scans every user's
// displayName and clears violations.
exports.reconcileUserDisplayNames = onSchedule(
  {schedule: "0 5 * * 1", timeZone: "UTC", ...SCHEDULED_BATCH},
  async () => {
    const db = admin.firestore();
    const {scanContent: _scan} = require("./moderation/contentFilter");
    const snap = await db.collection("users").get();
    let cleared = 0;
    for (const d of snap.docs) {
      const dn = (d.data() || {}).displayName;
      if (!dn || typeof dn !== "string") continue;
      try {
        const r = await _scan(dn, "profile", d.id, null);
        if (!r.clean) {
          await d.ref.set({displayName: ""}, {merge: true});
          cleared += 1;
        }
      } catch (e) {
        logger.error(`reconcileUserDisplayNames: ${d.id} failed`, e);
      }
    }
    logger.info(
      `reconcileUserDisplayNames: ${snap.size} users, ${cleared} cleared`);
  }
);

// ── moderateOfferOnCreate (offers/{id}.message) ─────────────────────
// Offers carry an optional `message` field (≤500 chars per rules) that
// the buyer types as a pitch to the seller. Sweep on create — delete
// the doc if violating.
exports.moderateOfferOnCreate = onDocumentCreated(
    {document: "offers/{offerId}", ...LIGHT_TRIGGER},
    async (event) => {
      const snap = event.data;
      if (!snap) return;
      const d = snap.data() || {};
      if (!d.message || typeof d.message !== "string") return;
      const buyerId = d.buyerId || null;
      const result = await scanContent(d.message, "offer", buyerId, null);
      if (result.clean) return;
      logger.warn(
          "moderation: blocking offer (content violation)",
          {offerId: event.params.offerId, buyerId,
            category: result.category},
      );
      try {
        await snap.ref.delete();
      } catch (e) {
        logger.error("moderation: offer delete failed", e);
      }
    },
);

// ─────────────────────────────────────────────────────────────
// backfillGlobalStats (admin-only callable, ONE-TIME)
//   Sums every paid order's amount + count and seeds the
//   `globalStats/all` denormalized doc the homepage reads. Idempotent
//   via merge-overwrite, so safe to call again if needed. Run once
//   after the perf migration that swaps the homepage scan for a
//   single-doc read.
//
//   USER ACTION: after `firebase deploy --only functions:backfillGlobalStats`
//   call this once from the browser as an admin:
//
//     firebase.functions().httpsCallable('backfillGlobalStats')()
//
//   Or via gcloud / `firebase functions:shell`. Returns {totalGmvCents,
//   totalSold, ordersScanned}.
// ─────────────────────────────────────────────────────────────
exports.backfillGlobalStats = onCall(
    {
      ...USER_CALLABLE,
      timeoutSeconds: 300,
      memory: "512MiB",
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Must be signed in");
      }
      adminGate(request);
      // Destructive bulk write — require a fresh re-auth within 5 min.
      requireFreshAdminAuth(request);

      const db = admin.firestore();
      // Page through paid orders to avoid blowing past Firestore limits.
      // We only need amountCents per doc — keep batching defensive.
      let totalGmvCents = 0;
      let totalSold = 0;
      let lastSaleMs = 0;
      let cursor = null;
      const PAGE = 500;

      while (true) {
        let q = db.collection("orders")
            .where("status", "==", "paid")
            .orderBy("createdAt", "asc")
            .limit(PAGE);
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.get();
        if (snap.empty) break;
        for (const d of snap.docs) {
          const data = d.data();
          const cents = Number(data.amountCents) ||
            Math.round(Number(data.amount || 0) * 100);
          if (Number.isFinite(cents) && cents > 0) {
            totalGmvCents += cents;
            totalSold += 1;
          }
          const ts = data.createdAt && data.createdAt.toMillis ?
            data.createdAt.toMillis() : 0;
          if (ts > lastSaleMs) lastSaleMs = ts;
        }
        cursor = snap.docs[snap.docs.length - 1];
        if (snap.size < PAGE) break;
      }

      const payload = {
        totalGmvCents,
        totalSold,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        backfilledAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (lastSaleMs > 0) {
        payload.lastSaleAt = admin.firestore.Timestamp.fromMillis(lastSaleMs);
      }
      await db.collection("globalStats").doc("all").set(payload, {merge: true});

      logger.info(
          `backfillGlobalStats: seeded ${totalSold} orders, ` +
        `$${(totalGmvCents / 100).toFixed(2)} GMV`
      );
      return {totalGmvCents, totalSold, ordersScanned: totalSold};
    }
);

// ─────────────────────────────────────────────────────────────
// sendMessage (onCall callable) — authoritative rate-limit + abuse
// prevention middleware. Every in-app chat send goes through this;
// the client no longer calls addDoc directly on the messages
// subcollection. The four rules enforced:
//   1. New accounts (createdAt within newAccountWindowHours): cap of
//      newAccountMessageLimit sends. Reject with rate_limited_new_account.
//   2. Any account: max breadthRecipientLimit DISTINCT recipients per
//      breadthWindowHours. Reject with rate_limited_breadth.
//   3. Identical message text to >= duplicateRecipientThreshold
//      distinct recipients within duplicateWindowHours: hold (not
//      delivered, queued in messageHolds/{id} for moderator review).
//   4. PII-flagged messages (clientFlag.severity === 'HARD'): max
//      piiPerRecipientLimit per recipient per piiPerRecipientWindowHours.
//      First PII msg is delivered normally (existing interstitial
//      handles UX); subsequent PII msg to the SAME recipient inside
//      the window is held.
//   5. (2026-10-29) A link to any host off the link allowlist is held when
//      the sender is < linkHoldTrustAgeHours old OR has no completed
//      transaction; .cfd/.top/.xyz/.icu links and links next to a
//      fake-payment scam phrase are always held. Account age comes from
//      Firebase Auth (fail closed), not the users doc.
//      (2026-10-30) Allowlist = config.linkAllowlist or messageRisk
//      DEFAULT_LINK_ALLOWLIST (domain + subdomains): never held, no card.
//      Only http(s) links count; a plain-text domain counts only on a
//      high-risk TLD, for a flagged sender, or next to a scam phrase.
//   6. (2026-10-29) A sender < newSellerStartAgeHours old may start threads
//      with at most newSellerStartLimit different sellers per hour; the next
//      start is held and users/{uid}.reviewFlag is set.
//
// Limits live in Firestore at `config/messaging` so we can tune them
// without redeploying. Read is cached in-memory for 60s per instance
// to avoid hot-doc reads under fan-out.
//
// Pruning strategy: IN-LINE on each call (we filter stale entries out
// of the user-doc maps before counting). This trades a slightly larger
// user-doc payload for skipping a daily collection-group scan, which
// the prompt explicitly calls out as the cheap option.
// ─────────────────────────────────────────────────────────────
const MESSAGING_CONFIG_DEFAULTS = {
  newAccountWindowHours: 24,
  newAccountMessageLimit: 10,
  breadthWindowHours: 1,
  breadthRecipientLimit: 20,
  duplicateWindowHours: 1,
  duplicateRecipientThreshold: 3,
  piiPerRecipientWindowHours: 24,
  piiPerRecipientLimit: 1,
  // Additive blocklist on top of the hardcoded MOD_KNOWN_BAD_DOMAINS. Admins
  // can append new phishing domains here (Firebase console) without a redeploy.
  knownBadDomains: [],
  // 2026-10-29 anti-phishing hardening (see moderation/messageRisk.js).
  // Rule 5: a non-exempt link is HELD unless the sender is at least this old
  // AND has ≥1 completed transaction. Links on highRiskTlds are always held.
  linkHoldTrustAgeHours: 168,
  highRiskTlds: ["cfd", "top", "xyz", "icu"],
  // Rule 6: a sender younger than newSellerStartAgeHours may START threads
  // with at most newSellerStartLimit different sellers per
  // newSellerStartWindowHours; later starts are held + the account flagged.
  newSellerStartAgeHours: 168,
  newSellerStartWindowHours: 1,
  newSellerStartLimit: 2,
  enabled: true,
};

// Held messages are a QUARANTINE, not a delay. They self-discard via a
// Firestore TTL on `messageHolds.expireAt` after this many days. TTL deletion
// is a silent DROP — there is deliberately NO onDelete trigger, so an expired
// hold can never be delivered. The ONLY path that delivers a held message is
// the explicit admin releaseHold() callable.
const HOLD_TTL_DAYS = 30;
const HOLD_TTL_MS = HOLD_TTL_DAYS * 24 * 3600 * 1000;

// Per-instance cache. Cloud Functions v2 keeps warm instances around
// across invocations, so this stays populated between calls in a way
// that costs us 0 reads beyond the first per 60s window.
let CONFIG_CACHE = {data: null, fetchedAt: 0};
const CONFIG_TTL_MS = 60 * 1000;

async function loadMessagingConfig() {
  const now = Date.now();
  if (CONFIG_CACHE.data && (now - CONFIG_CACHE.fetchedAt) < CONFIG_TTL_MS) {
    return CONFIG_CACHE.data;
  }
  const db = admin.firestore();
  const ref = db.collection("config").doc("messaging");
  try {
    const snap = await ref.get();
    if (!snap.exists) {
      // First read after deploy — seed defaults so admins can tune
      // from the Firebase console immediately.
      try {
        await ref.set(MESSAGING_CONFIG_DEFAULTS, {merge: false});
      } catch (e) {
        logger.warn("loadMessagingConfig: seed failed", e);
      }
      CONFIG_CACHE = {data: {...MESSAGING_CONFIG_DEFAULTS}, fetchedAt: now};
      return CONFIG_CACHE.data;
    }
    const data = {...MESSAGING_CONFIG_DEFAULTS, ...(snap.data() || {})};
    CONFIG_CACHE = {data, fetchedAt: now};
    return data;
  } catch (err) {
    logger.error("loadMessagingConfig: read failed, using defaults", err);
    // Fail open with defaults — we'd rather rate-limit at the default
    // numbers than block every send if the config doc is briefly
    // unreachable.
    return {...MESSAGING_CONFIG_DEFAULTS};
  }
}

function hashMessageContent(text) {
  const norm = String(text || "").trim().toLowerCase().replace(/\s+/g, " ");
  return require("crypto").createHash("sha256").update(norm).digest("hex");
}

function tsToMillis(v) {
  if (!v) return 0;
  if (typeof v === "number") return v;
  if (v.toMillis) return v.toMillis();
  if (v._seconds) return v._seconds * 1000 + Math.floor((v._nanoseconds || 0) / 1e6);
  if (v instanceof Date) return v.getTime();
  return 0;
}

const {
  detectScamPhrases,
  resolveLinkAllowlist,
  isFlaggedSender,
  resolveAccountCreatedMs,
  isCompletedOrder,
  decideLinkHold,
  needsTxLookup,
  decideNewSellerStart,
} = require("./moderation/messageRisk");

// Account creation time for the sender: Auth metadata.creationTime first,
// cached onto users/{uid}.createdAt when the doc lacks it; the doc field is
// only the fallback when Auth is unreachable; both unknown → treated as new.
async function resolveSenderCreatedMs(senderId, sender, senderRef, now) {
  let authCreationTime = null;
  try {
    const rec = await admin.auth().getUser(senderId);
    authCreationTime = (rec && rec.metadata && rec.metadata.creationTime) || null;
  } catch (e) {
    logger.warn("sendMessage: auth getUser failed, falling back to doc createdAt", e);
  }
  const r = resolveAccountCreatedMs({
    authCreationTime, docCreatedAt: sender.createdAt, now,
  });
  if (r.source === "auth" && !tsToMillis(sender.createdAt)) {
    try {
      // update(): never creates the doc (that would pre-empt the client's
      // first-sign-in bootstrap). A missing doc just skips the cache.
      await senderRef.update({
        createdAt: admin.firestore.Timestamp.fromMillis(r.ms),
      });
    } catch (_e) { /* cache only */ }
  }
  if (r.source === "unknown") {
    logger.warn("sendMessage: sender age unknown — treating as new", {senderId});
  }
  return r;
}

// ≥1 completed order as buyer OR seller (definition: messageRisk
// isCompletedOrder). Single-field equality queries, no composite index.
// null on error → decideLinkHold treats it as "none" (fail closed).
async function senderHasCompletedTx(db, uid) {
  try {
    const [asBuyer, asSeller] = await Promise.all([
      db.collection("orders").where("buyerId", "==", uid).limit(25).get(),
      db.collection("orders").where("sellerId", "==", uid).limit(25).get(),
    ]);
    return [...asBuyer.docs, ...asSeller.docs]
        .some((d) => isCompletedOrder(d.data()));
  } catch (e) {
    logger.warn("sendMessage: completed-order lookup failed (fail closed)", e);
    return null;
  }
}

// Rule 6 bookkeeping. newSellerStarts is a NESTED map {sellerUid: ts},
// written with update() field paths (uids contain no dots) — set() with a
// dotted key would create a literal "newSellerStarts.<uid>" field and the
// rule would silently never fire (2026-09-18 bug class). Stale entries are
// pruned in the same write. reviewFlag is a nested map written whole.
async function recordNewSellerStart(senderRef, sellerId, staleKeys, nowTs, reviewFlag) {
  const FieldValue = admin.firestore.FieldValue;
  const patch = {[`newSellerStarts.${sellerId}`]: nowTs};
  for (const k of staleKeys || []) {
    if (k !== sellerId) patch[`newSellerStarts.${k}`] = FieldValue.delete();
  }
  if (reviewFlag) patch.reviewFlag = reviewFlag;
  try {
    await senderRef.update(patch);
  } catch (e) {
    if (e && (e.code === 5 || e.code === "not-found")) {
      try {
        await senderRef.set({
          newSellerStarts: {[sellerId]: nowTs},
          ...(reviewFlag ? {reviewFlag} : {}),
        }, {merge: true});
      } catch (e2) {
        logger.error("sendMessage: newSellerStarts seed failed", e2);
      }
    } else {
      logger.error("sendMessage: newSellerStarts update failed", e);
    }
  }
}

exports.sendMessage = onCall(USER_CALLABLE, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to send messages.");
  }
  const senderId = request.auth.uid;
  // r173: a verified contact channel is required to message — kills
  // seconds-old throwaway-account DMs. Phone-auth sessions count as
  // verified (mirrors the isEmailVerified() helper in firestore.rules).
  const _tok = request.auth.token || {};
  if (_tok.email_verified !== true && !_tok.phone_number &&
      !(await emailVerifiedLive(request))) {
    throw new HttpsError("failed-precondition",
        "Verify your email to send messages.",
        {error: "email_unverified"});
  }
  const data = request.data || {};
  const conversationId = String(data.conversationId || "").slice(0, 200);
  const recipientId = String(data.recipientId || "").slice(0, 200);
  const text = String(data.text || "");
  const clientFlag = data.clientFlag && typeof data.clientFlag === "object" ?
    data.clientFlag : null;

  if (!conversationId || !recipientId || !text.trim()) {
    throw new HttpsError("invalid-argument", "Missing conversationId, recipientId, or text.");
  }
  if (text.length > 2000) {
    throw new HttpsError("invalid-argument", "Message too long (max 2000 chars).");
  }
  if (recipientId === senderId) {
    throw new HttpsError("invalid-argument", "Cannot message yourself.");
  }
  // A banned account's sign-in can outlive the ban by up to an hour.
  const senderDoc = await admin.firestore().doc(`users/${senderId}`).get();
  if (senderDoc.exists && senderDoc.data().banned === true) {
    throw new HttpsError("permission-denied", "This account is suspended.", {error: "banned"});
  }

  // Content moderation — runs BEFORE the write. Throws an HttpsError
  // with category metadata so the client can surface a localized toast.
  // scanContent writes the moderationLog audit row internally
  // (best-effort, never blocks). See moderation/contentFilter.js.
  const modResult = await scanContent(text, "message", senderId, request);
  if (!modResult.clean) {
    throw new HttpsError("invalid-argument", "Content violation", {
      error: "content_violation",
      category: modResult.category,
      suggestion: "Please revise your message and try again.",
    });
  }

  const config = await loadMessagingConfig();
  if (config.enabled === false) {
    // Kill-switch: if an admin flips `enabled` to false we skip ALL
    // rate-limit checks but still verify conversation membership and
    // write the message via the Admin SDK.
  }

  // ──── External-link / phishing pre-write gate ────
  // Durable fix for the 2026-06-25 credential-phish campaign. Runs the same
  // detector as the moderateMessage trigger, but BEFORE the write so a
  // known-bad domain never reaches the recipient at all. Admins can extend
  // the blocklist via config.messaging.knownBadDomains (string[]).
  const extraBadDomains = Array.isArray(config.knownBadDomains) ?
    config.knownBadDomains : [];
  // 2026-10-30: link allowlist (config.linkAllowlist overrides the code
  // default) — allowlisted links are never held and never flag HARD.
  const linkAllowlist = resolveLinkAllowlist(config);
  const detOpts = {allowlist: linkAllowlist, highRiskTlds: config.highRiskTlds};
  let offDet = modDetectOffPlatform(text, extraBadDomains, detOpts);
  if (offDet.knownBad) {
    // Hard block. Record a BLOCKED audit row, then reject — never delivered.
    try {
      await admin.firestore().collection("messageFlags").add({
        senderId,
        conversationId,
        severity: "BLOCKED",
        types: offDet.types,
        patterns: offDet.patterns,
        textPreview: text.slice(0, 240),
        action: "blocked_known_bad_domain_send",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      await admin.firestore().collection("users").doc(senderId).set({
        offPlatformFlags: admin.firestore.FieldValue.increment(1),
        knownBadLinkFlags: admin.firestore.FieldValue.increment(1),
      }, {merge: true});
    } catch (_e) { /* best-effort audit; the block below is the enforcement */ }
    throw new HttpsError("invalid-argument", "Content violation", {
      error: "blocked_link",
      category: "phishing_link",
      suggestion: "This message contains a link we don't allow. Keep " +
        "payments on TeeBox — we'll never ask you to confirm a payment " +
        "through an outside link.",
    });
  }

  const db = admin.firestore();
  const FieldValue = admin.firestore.FieldValue;
  const now = Date.now();
  const nowTs = admin.firestore.Timestamp.now();

  // Verify the conversation exists and the sender is a participant.
  // Fail closed — the rules already enforce this on the client path,
  // but since we write via Admin SDK we MUST re-check here.
  const convRef = db.collection("conversations").doc(conversationId);
  const convSnap = await convRef.get();
  if (!convSnap.exists) {
    throw new HttpsError("not-found", "Conversation does not exist.");
  }
  const conv = convSnap.data() || {};
  const participants = Array.isArray(conv.participants) ? conv.participants : [];
  if (!participants.includes(senderId)) {
    throw new HttpsError("permission-denied", "Not a participant of this conversation.");
  }
  if (!participants.includes(recipientId)) {
    throw new HttpsError("invalid-argument", "recipientId is not a participant.");
  }

  // Block check — same semantics as firestore.rules notBlockedByRecipient().
  // Also (L-2) reject sends to a deleted recipient — their account is
  // anonymized + Auth removed, so the message would go nowhere.
  try {
    const rUserSnap = await db.collection("users").doc(recipientId).get();
    if (rUserSnap.exists) {
      const rUser = rUserSnap.data() || {};
      if (rUser.deleted === true) {
        throw new HttpsError(
            "failed-precondition",
            "This person is no longer on TeeBox, so you can't message them.",
            {error: "recipient_deleted"});
      }
      const blocked = rUser.blocked || {};
      if (blocked && Object.prototype.hasOwnProperty.call(blocked, senderId)) {
        throw new HttpsError("permission-denied", "Recipient has blocked you.");
      }
    }
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    logger.warn("sendMessage: block check failed (continuing)", e);
  }

  // L-1: don't allow messaging about a removed/vanished listing
  // (send-to-nowhere). Sold/pending listings stay messageable so buyers
  // and sellers can follow up post-sale; only a removed or missing
  // listing closes sending. History stays readable; only the send stops.
  if (conv.listingId) {
    try {
      const lSnap = await VAULT.get(db, String(conv.listingId));
      const lStatus = lSnap.exists ?
        ((lSnap.data() || {}).status || "active") : "missing";
      if (lStatus === "removed" || lStatus === "missing") {
        throw new HttpsError(
            "failed-precondition",
            "This listing is no longer available, so messaging is closed.",
            {error: "listing_unavailable", status: lStatus});
      }
    } catch (e) {
      if (e instanceof HttpsError) throw e;
      logger.warn(
          "sendMessage: listing availability check failed (continuing)", e);
    }
  }

  // Load sender user doc up-front; all four rules read it.
  const senderRef = db.collection("users").doc(senderId);
  const senderSnap = await senderRef.get();
  const sender = senderSnap.exists ? (senderSnap.data() || {}) : {};

  // r173: symmetric block. Blocking was one-directional (only "someone who
  // blocked you can't be reached BY you") — now the blocker can't message
  // the person they blocked either.
  if (sender.blocked && sender.blocked[recipientId]) {
    throw new HttpsError("failed-precondition",
        "You've blocked this user. Unblock them to send a message.",
        {error: "you_blocked_recipient"});
  }

  // 2026-10-30: for a FLAGGED sender (reviewFlag / offPlatformFlags > 0) a
  // plain-text domain mention counts as a link. Re-run the detector with
  // that context only when it could change the answer.
  const senderFlagged = isFlaggedSender(sender);
  if (senderFlagged && offDet.plainHosts.length) {
    offDet = modDetectOffPlatform(text, extraBadDomains, {...detOpts, senderFlagged: true});
  }

  // ──── Account age (Rules 1, 5, 6) ────
  // Source of truth is Firebase Auth metadata.creationTime. users/{uid}
  // .createdAt was missing on every Google/Apple doc and all but one password
  // doc, so tsToMillis(undefined)=0 silently skipped Rules 1 and 5 for every
  // sender (2026-10-28 incident: a 90-second-old account's phishing link was
  // delivered). Unknown age = brand new (fail closed).
  const senderAge = await resolveSenderCreatedMs(senderId, sender, senderRef, now);
  const accountAgeMs = Math.max(0, now - senderAge.ms);

  // ──── Rule 1: new-account send cap ────
  if (config.enabled !== false) {
    const newAccountWindowMs = config.newAccountWindowHours * 3600 * 1000;
    if (accountAgeMs < newAccountWindowMs) {
      // In-line decay: if lastDecayAt is older than the window, reset
      // the counter before checking. Otherwise the user would be
      // limited forever after their first 10 sends.
      const lastDecayAtMs = tsToMillis(sender.lastDecayAt);
      let counter = Number(sender.messagesSent24h) || 0;
      if (lastDecayAtMs > 0 && (now - lastDecayAtMs) >= newAccountWindowMs) {
        counter = 0;
      }
      if (counter >= config.newAccountMessageLimit) {
        throw new HttpsError(
            "resource-exhausted",
            "New accounts can send a limited number of messages in their first 24 hours.",
            {ruleId: "rate_limited_new_account"},
        );
      }
    }
  }

  // ──── Rule 2: breadth cap (distinct recipients/hour) ────
  const breadthWindowMs = config.breadthWindowHours * 3600 * 1000;
  const recentRecipients = (sender.recentRecipients && typeof sender.recentRecipients === "object") ?
    sender.recentRecipients : {};
  // In-line prune: only count entries inside the window.
  const freshRecipients = {};
  for (const [rid, ts] of Object.entries(recentRecipients)) {
    const ms = tsToMillis(ts);
    if (ms > 0 && (now - ms) < breadthWindowMs) {
      freshRecipients[rid] = ts;
    }
  }
  if (config.enabled !== false) {
    const distinctCount = Object.keys(freshRecipients).length;
    const alreadyMessaged = Object.prototype.hasOwnProperty.call(freshRecipients, recipientId);
    // Only NEW recipients tick the count past the limit.
    if (!alreadyMessaged && distinctCount >= config.breadthRecipientLimit) {
      throw new HttpsError(
          "resource-exhausted",
          "You're messaging too many different people too quickly.",
          {ruleId: "rate_limited_breadth"},
      );
    }
  }

  // ──── Rule 3: duplicate-spam-pattern hold ────
  const hash = hashMessageContent(text);
  const duplicateWindowMs = config.duplicateWindowHours * 3600 * 1000;
  const contentHashes = (sender.contentHashes && typeof sender.contentHashes === "object") ?
    sender.contentHashes : {};
  const existingHash = contentHashes[hash] || null;
  let firstSentAtMs = 0;
  let priorRecipients = [];
  if (existingHash) {
    firstSentAtMs = tsToMillis(existingHash.firstSentAt);
    if (firstSentAtMs > 0 && (now - firstSentAtMs) < duplicateWindowMs) {
      priorRecipients = Array.isArray(existingHash.recipients) ? existingHash.recipients : [];
    } else {
      // Stale entry; treat as fresh for this send.
      firstSentAtMs = 0;
      priorRecipients = [];
    }
  }
  const newRecipient = !priorRecipients.includes(recipientId);
  const wouldBeCount = priorRecipients.length + (newRecipient ? 1 : 0);
  let heldByRule3 = false;
  if (
    config.enabled !== false &&
    newRecipient &&
    wouldBeCount >= config.duplicateRecipientThreshold
  ) {
    heldByRule3 = true;
  }

  // ──── Rule 4: PII-per-recipient cap ────
  const piiWindowMs = config.piiPerRecipientWindowHours * 3600 * 1000;
  // Audit 2026-09-17 (M1): don't trust the client's flag alone — a scripted
  // client can send clientFlag:null to skip the per-recipient PII cap. The
  // server already ran its own detector (offDet) on the text; OR it in.
  const isHardPii = !!((clientFlag && clientFlag.severity === "HARD") ||
    (offDet && offDet.severity === "HARD"));
  const piiSentTo = (sender.piiSentTo && typeof sender.piiSentTo === "object") ?
    sender.piiSentTo : {};
  let heldByRule4 = false;
  if (config.enabled !== false && isHardPii) {
    const lastPiiAtMs = tsToMillis(piiSentTo[recipientId]);
    if (lastPiiAtMs > 0 && (now - lastPiiAtMs) < piiWindowMs) {
      // Already sent piiPerRecipientLimit (default 1) PII msg in the
      // window — subsequent ones get held.
      heldByRule4 = true;
    }
  }

  // ──── Rule 5: external link from an untrusted sender → hold ────
  // A link to any host other than teeboxmarket.com (+ subdomains) or
  // apps.apple.com is HELD when the sender is under linkHoldTrustAgeHours
  // (168 h) old OR has zero completed transactions (moderation/messageRisk
  // isCompletedOrder). Regardless of the sender, a link on a high-risk TLD
  // (.cfd/.top/.xyz/.icu) or a link alongside a fake-payment scam phrase is
  // always held. Trusted senders' links are delivered with the
  // moderateMessage interstitial, as before.
  // 2026-10-30: only hosts that COUNT as links (offDet.countedHosts: scheme
  // links off the allowlist, plus plain-text mentions on a high-risk TLD /
  // from a flagged sender / next to a scam phrase) are considered. A scam
  // phrase with no counted link is delivered with the warning card.
  const scamPhrases = detectScamPhrases(text);
  const externalHosts = (offDet && Array.isArray(offDet.countedHosts)) ?
    offDet.countedHosts : [];
  let linkHold = {hold: false, reason: null, holdableHosts: []};
  if (config.enabled !== false && externalHosts.length) {
    const linkArgs = {
      externalHosts,
      scamPhrases,
      accountAgeMs,
      trustAgeMs: Number(config.linkHoldTrustAgeHours) * 3600 * 1000,
      highRiskTlds: config.highRiskTlds,
      allowlist: linkAllowlist,
    };
    const hasCompletedTx = needsTxLookup(linkArgs) ?
      await senderHasCompletedTx(db, senderId) : null;
    linkHold = decideLinkHold({...linkArgs, hasCompletedTx});
  }
  const heldByRule5 = linkHold.hold;

  // ──── Rule 6: new account starting threads with too many sellers ────
  // A sender under newSellerStartAgeHours old may START conversations with at
  // most newSellerStartLimit different sellers per rolling
  // newSellerStartWindowHours. The 3rd+ new seller is held and the account
  // auto-flagged (users/{uid}.reviewFlag + the hold's ops alert). Replying
  // in a thread that already has a delivered message never counts.
  const sellerStart = decideNewSellerStart({
    accountAgeMs,
    ageWindowMs: Number(config.newSellerStartAgeHours) * 3600 * 1000,
    conv,
    senderId,
    recipientId,
    starts: sender.newSellerStarts,
    now,
    windowMs: Number(config.newSellerStartWindowHours) * 3600 * 1000,
    limit: Number(config.newSellerStartLimit),
  });
  const heldByRule6 = config.enabled !== false && sellerStart.hold;
  if (config.enabled !== false && sellerStart.isStart) {
    // Record every start ATTEMPT (held or delivered) so a burst can't reset
    // itself. update() with field paths, never set() with dotted keys (see
    // the 2026-09-18 note above the counter update below).
    await recordNewSellerStart(senderRef, recipientId, sellerStart.staleKeys,
        nowTs, heldByRule6 ? {
          reason: "new_account_seller_burst",
          at: nowTs,
          sellersInWindow: sellerStart.freshSellers.length + 1,
          conversationId,
        } : null);
  }

  // ──── Hold path: write messageHolds/{id}, skip the convo write. ────
  // Nothing is written to the conversation (no message, no lastMessage bump):
  // the recipient sees nothing until an admin runs releaseHold().
  if (heldByRule3 || heldByRule4 || heldByRule5 || heldByRule6) {
    const reasons = [];
    if (heldByRule3) reasons.push("duplicate_spam_pattern");
    if (heldByRule5) reasons.push(linkHold.reason);
    if (heldByRule6) reasons.push("new_account_seller_burst");
    if (heldByRule4) reasons.push("pii_repeated_recipient");
    const reason = reasons[0];
    const holdRef = db.collection("messageHolds").doc();
    try {
      await holdRef.set({
        sender: senderId,
        recipient: recipientId,
        conversationId,
        text,
        reason,
        reasons,
        hash: heldByRule3 ? hash : null,
        clientFlag: clientFlag || null,
        offPlatformTypes: externalHosts.length ? offDet.types : null,
        externalHosts: externalHosts.length ? externalHosts : null,
        scamPhrases: scamPhrases.length ? scamPhrases : null,
        senderAccountAgeHours: Math.round(accountAgeMs / 360000) / 10,
        senderAgeSource: senderAge.source,
        senderFlagged,
        reviewFlag: heldByRule6 ? true : null,
        createdAt: FieldValue.serverTimestamp(),
        // TTL field: a Firestore TTL policy on `expireAt` discards this hold
        // ~HOLD_TTL_DAYS after creation. Discard ≠ delivery (no onDelete
        // trigger); only releaseHold() ever delivers a held message.
        expireAt: admin.firestore.Timestamp.fromMillis(now + HOLD_TTL_MS),
        status: "pending",
      });
    } catch (e) {
      logger.error("sendMessage: messageHolds write failed", e);
      throw new HttpsError("internal", "Could not queue message for review.");
    }
    // Don't bump counters on a held message — the user shouldn't be
    // penalized further for one that won't reach the recipient.
    return {ok: false, held: true, reason};
  }

  // ──── Deliver: Admin-SDK write into conversations/{cid}/messages ────
  // Same payload builder releaseHold (admin approve) uses — messageHolds.js.
  const msgRef = convRef.collection("messages").doc();
  const [msgWrite, convWrite] = require("./messageHolds").buildDeliveryWrites({
    convRef, msgRef, senderId, text, clientFlag, FieldValue});
  try {
    await msgWrite.ref.set(msgWrite.data);
  } catch (e) {
    logger.error("sendMessage: message write failed", e);
    throw new HttpsError("internal", "Could not send message.");
  }

  // Bump the conversation's last-message fields (the client used to
  // do this; we own it now so the inbox sort and unread badge stay
  // accurate).
  try {
    await convWrite.ref.set(convWrite.data, convWrite.opts);
  } catch (e) {
    logger.warn("sendMessage: conv lastMessage bump failed", e);
  }

  // ──── Update sender counters / maps. Single set() with merge so
  // every field lands atomically and we don't pay multiple writes.
  const senderUpdate = {
    messagesSent24h: FieldValue.increment(1),
    lastDecayAt: sender.lastDecayAt || nowTs,
    [`recentRecipients.${recipientId}`]: nowTs,
  };
  // Reset lastDecayAt if we crossed the window — keeps the counter
  // honest under the in-line decay strategy.
  const lastDecayAtMs = tsToMillis(sender.lastDecayAt);
  const newAccountWindowMs = config.newAccountWindowHours * 3600 * 1000;
  if (!lastDecayAtMs || (now - lastDecayAtMs) >= newAccountWindowMs) {
    senderUpdate.messagesSent24h = 1;
    senderUpdate.lastDecayAt = nowTs;
  }

  // contentHashes: append recipient to the hash bucket (or seed a
  // fresh bucket if the previous one had aged out).
  const updatedRecipients = priorRecipients.includes(recipientId) ?
    priorRecipients : priorRecipients.concat([recipientId]);
  senderUpdate[`contentHashes.${hash}`] = {
    recipients: updatedRecipients,
    firstSentAt: firstSentAtMs > 0 ?
      admin.firestore.Timestamp.fromMillis(firstSentAtMs) : nowTs,
  };

  if (isHardPii) {
    senderUpdate[`piiSentTo.${recipientId}`] = nowTs;
  }

  // MUST be update(), not set(). Firestore's set() treats a dotted key as a
  // LITERAL field name, so `contentHashes.<hash>` was stored as a top-level
  // field literally called "contentHashes.<hash>" and `sender.contentHashes`
  // read back undefined on the very next send. Every accumulator reset to
  // empty each time, so Rules 1-5 (new-account cap, breadth cap, duplicate
  // blast hold, PII cap, new-account-link hold) could never reach their
  // thresholds and messageHolds stayed empty for the life of the feature.
  // The 2026-09-18 tr.ee campaign blasted 4 identical messages past a
  // duplicateRecipientThreshold of 3 because of this. update() interprets
  // dotted keys as field paths, which is what every rule above assumes.
  try {
    await senderRef.update(senderUpdate);
  } catch (e) {
    if (e && (e.code === 5 || e.code === "not-found")) {
      // No user doc yet — seed the nested shape so later update()s merge.
      try {
        await senderRef.set({
          messagesSent24h: 1,
          lastDecayAt: nowTs,
          recentRecipients: {[recipientId]: nowTs},
          contentHashes: {[hash]: {
            recipients: updatedRecipients,
            firstSentAt: nowTs,
          }},
          ...(isHardPii ? {piiSentTo: {[recipientId]: nowTs}} : {}),
        }, {merge: true});
      } catch (e2) {
        logger.error("sendMessage: counter seed failed", e2);
      }
    } else {
      // Counters are best-effort — the message already shipped. Log loudly
      // so we can see if a sender starts evading rate limits because their
      // user doc keeps failing to write.
      logger.error("sendMessage: counter update failed", e);
    }
  }

  return {ok: true, messageId: msgRef.id};
});

// ─────────────────────────────────────────────────────────────
// Push notification triggers (offer / order / payout / saved-search).
// Lives in its own file to keep this monolith from growing further.
// Re-exports its onDocumentCreated/Updated handlers via this require —
// `firebase deploy --only functions` picks them up automatically.
// ─────────────────────────────────────────────────────────────
Object.assign(exports, require("./listingAssist"));
Object.assign(exports, require("./pushTriggers"));
Object.assign(exports, require("./likeNotify"));
Object.assign(exports, require("./passportLikeCount"));
// LIST-FIRST seller onboarding (2026-10-19): countListingCreate (daily-cap
// counter the create rule reads), notifySellerInterest (buyer "notify me"),
// hideUnonboardedListings (7-day auto-hide + self-heal relist). See the
// file header for why there is no onUpdate trigger here.
Object.assign(exports, require("./listFirst"));
// completeAccountSetup (2026-10-19): idempotent server-side finish for new
// accounts (name, users/profiles docs, verification email) so a client-side
// timeout during sign-up never leaves a half-made account.
exports.completeAccountSetup = require("./accountSetup").completeAccountSetup;
// 2.6.1: Facebook sign-ins can arrive with no email (phone-only / declined).
exports.setAccountEmail = require("./accountSetup").setAccountEmail;
// 2026-10-29: ops alerts → email (+ optional Telegram ops chat). SMOKE_ALERT_WEBHOOK points here.
exports.opsAlertRelay = require("./opsAlertRelay").opsAlertRelay;

// Logo Bingo daily push triggers (morning reminder + 9pm streak saver).
// Isolated in its own file so deploys can't blast-radius the offer / order
// triggers above. See bingoPushTriggers.js for the schedule + de-dupe logic.
Object.assign(exports, require("./bingoPushTriggers"));

// Email system (transactional + security + lifecycle + webhooks).
// All Cloud Functions for email live in ./emailTriggers — see that file
// + EMAIL_OPS_RUNBOOK.md for ramp + DNS + bounce-handling docs.
Object.assign(exports, require("./emailTriggers"));

// GDPR marketing-consent capture (updateMarketingConsent +
// dismissMarketingBanner callables). Required by lib/email.js
// preflightAllowed() for any marketing-category send. See
// GDPR_CONSENT_SCHEMA.md for the field shape + audit-trail design.
Object.assign(exports, require("./gdprConsent"));

// Premium subscription lifecycle (email + push). Observes users/{uid}
// tier / proSubscriptionStatus / proCancelAtPeriodEnd transitions written
// by handleSubscriptionUpsert + handleSubscriptionDeleted. See
// PREMIUM_NOTIFICATIONS_TEST.md for the verification runbook.
Object.assign(exports, require("./subscriptionLifecycle"));

// Daily Pro Seller subscription smoke test (04:00 ET). See
// SMOKE_TEST_OPS.md for the runbook + secret setup.
// smokeTest.js removed 2026-10-24 (smokeProUpgrade + Manual deleted; Stripe test key never provisioned).

// Logo Bingo offline-play sync. Receives the local game state from the
// client after a tap or on reconnect-drain and writes the durable mirror
// to users/{uid}/bingoGames/{date}. See ./bingoSync.js for the validation
// model.
Object.assign(exports, require("./bingoSync"));

// Sunday Nine daily grid game: server re-scores the raw guess log and owns
// the streak. See ./sundayNine.js.
Object.assign(exports, require("./sundayNine"));

// Logo Bingo daily-puzzle generator. Scheduled (UTC midnight) writer
// that produces dailyPuzzles/{YYYY-MM-DD} with the canonical 9 courses
// + CDN URLs. Single source of truth for both web and iOS clients —
// fixes the cross-platform divergence captured in
// LOGO_BINGO_DIAGNOSIS.md. See ./bingoDailyPuzzle.js for the algorithm.
Object.assign(exports, require("./bingoDailyPuzzle"));

// Logo Bingo cross-platform monitor. Runs daily at 04:05 ET and asserts
// the /dailyPuzzles/{today} doc exists, has the right shape, matches
// the canonical selection algorithm, and carries valid logoUrls.
// Fails open to logger.error + SMOKE_ALERT_WEBHOOK if it ever diverges.
Object.assign(exports, require("./bingoCrossPlatformMonitor"));

// Logo Bingo leaderboards — daily-percentile / friends / country /
// global-streak surfaces. Reacts to users/{uid}/bingoGames/{date}
// creates (written by syncBingoProgress in ./bingoSync.js) via the
// onBingoWinAggregate trigger; exposes four callables for the post-win
// results panel in index.html (getBingoPercentile,
// getBingoCountryPercentile, getBingoFriendsBoard,
// getBingoGlobalStreakRecord).
Object.assign(exports, require("./bingoLeaderboards"));

// Daily transactional email smoke test (04:00 ET). Sends 4 templates to
// SMOKE_EMAIL_INBOX via Resend, waits 60s, verifies last_event via the
// Resend API. See EMAIL_SMOKE_OPS.md for the runbook + secret setup.
Object.assign(exports, require("./emailSmokeTest"));

// AbandonedCart lifecycle scheduler — daily 15:00 ET. Sends the
// AbandonedCart email to users with >=$100 of watchlist value, no purchase
// in the last 7d, no abandonedCart email in the last 30d, and GDPR
// marketing consent. See ./abandonedCartTrigger.js for the heuristic.
Object.assign(exports, require("./abandonedCartTrigger"));
// 2026-12-21: cart reminder emails v1 (real checkouts, 2 h + 24 h, max 2).
{
  const cr = require("./cartReminders");
  exports.saveCartReminder = cr.saveCartReminder;
  exports.sendCartReminders = cr.sendCartReminders;
}
// 2026-12-21: Pro upgrade card numbers (last 30 days, 8.5% vs 6%).
exports.proSavingsEstimate = require("./proSavings").proSavingsEstimate;

// Missing email producers per EMAIL_TRIGGER_AUDIT.md sections #23, #24,
// #26, #27. Wires a Stripe Connect webhook (payout.paid → payouts/{id}),
// the saved-search match scheduler V2 (correct schema), and the price-
// drop producer+emailer. See ./missingProducers.js header for detail.
// NOTE: Producer 2 (refund-issued) is wired inline in `refundOrder`
// above — it writes refunds/{stripeRefundId} after the Stripe refund
// succeeds.
Object.assign(exports, require("./missingProducers"));

// Marketing pause-30-days toggle (setMarketingPause callable). Writes
// users/{uid}.marketingPausedUntil so the email send gate can skip
// marketing-cat sends without revoking GDPR consent. Backs the
// "Pause all marketing" toggle in account-settings → Email preferences.
Object.assign(exports, require("./emailPauseToggle"));
// r346: idempotent flagged-listing approval (prunes deleted photos, backfills
// variants) + the monthly photo-gap audit. See the file headers.
Object.assign(exports, require("./moderationApprove"));
// Admin decisions on $300+ authenticity reviews. See authReviewAdmin.js.
Object.assign(exports, require("./authReviewAdmin"));
// ZIP estimates, carrier tracking, ship-by reminders. See shippingInfo.js.
{ const {getShippingEstimate, shippoTrackingWebhook, shipByReminders} = require("./shippingInfo"); Object.assign(exports, {getShippingEstimate, shippoTrackingWebhook, shipByReminders}); }
// 18+ tick at checkout, ship-from holds. See buyerChecks.js.
Object.assign(exports, require("./buyerChecks"));
// Daily activity digest + admin metrics. See dailyDigest.js.
{ const {dailyActivityDigest, listDailyMetrics} = require("./dailyDigest"); Object.assign(exports, {dailyActivityDigest, listDailyMetrics}); }
// The Admin section (/admin/stats). See statsDashboard.js.
{ const {statsDashboard} = require("./statsDashboard"); Object.assign(exports, {statsDashboard}); }
// Its Inventory, Popular, Users and Activity tabs, and their actions. See adminTools.js.
{ const {adminTools} = require("./adminTools"); Object.assign(exports, {adminTools}); }
// Seller delete, refused while a buyer is checking out. See deleteListing.js.
Object.assign(exports, require("./deleteListing"));
// Seller takes a listing off sale or puts it back; nothing is deleted. See setListingRemoved.js.
Object.assign(exports, require("./setListingRemoved"));
// Seller bulk price-lowering ('Run a Sale' in My Shop). See bulkLowerListingPrices.js.
Object.assign(exports, require("./bulkLowerListingPrices"));
// Seller API v1. Sandbox only until sellerApiConfig.LIVE_API_ENABLED. The
// Connected tools callables list and revoke connections; they refuse to make
// new ones until then.
Object.assign(exports, require("./sellerApi"));
// 2026-12-03: partner applications on /developers and live-key approval on /admin/api/.
Object.assign(exports, require("./apiPartnerAdmin"));

// Seller bulk upload (CSV / XLSX), 2026-12 build. Same listing rules, daily
// caps and moderation as every other listing (lib/listingCreate). No payment code.
Object.assign(exports, require("./bulkListings"));

// Shopify sync test pilot (owner GO 2026-12-03). Every function refuses any
// shop not in config/shopifySync.testShops and any account not in testUids
// (lib/shopify/config.js). Exported by name, never the whole module. Secrets:
// SHOPIFY_TOKEN_KEY and RESEND_API_KEY (see shopifySync.js). No payment code.
{ const s = require("./shopifySync"); for (const k of ["shopifyAuth", "shopifyWebhook", "shopifyGetStatus", "shopifyClaimConnection", "shopifyDisconnect", "shopifyStartImport", "shopifyListItems", "shopifySaveReview", "shopifySetItem", "shopifyPublishItems", "shopifyImportWorker", "shopifyPublishWorker", "shopifyEventWorker", "shopifyReconcile", "shopifyOnListingSold", "shopifyOnRestockRequest", "shopifyDoubleSaleAlert", "shopifyDoubleSaleWorker", "shopifyStockCheck", "shopifyRevokeWorker"]) exports[k] = s[k]; }
// 2026-12-11: a confirmed double sale on a store-synced listing refunds the TeeBox buyer (lib/doubleSaleCore.js).
exports.doubleSaleRefund = require("./doubleSaleRefund").doubleSaleRefund;
// Turns the Seller API off at $100 of cloud spend. See budgetGuard.js.
Object.assign(exports, require("./budgetGuard"));
Object.assign(exports, require("./photoGapAudit"));
// r345: runSellerInviteCampaign — admin-only, dry-run by default (see file header).
Object.assign(exports, require("./sellerInviteCampaign"));

// Security + listing-live email producers per EMAIL_TRIGGER_AUDIT.md
// sections #2, #4, #5, #6, #7, #8, #9. Exposes `notifySecurityEvent`
// (callable, fired from index.html security handlers after a successful
// password / email / payout / deletion / verify event) and the
// `onListingLive` Firestore trigger. See ./securityEmailTriggers.js
// header for the metadata-capture + idempotency policy.
Object.assign(exports, require("./securityEmailTriggers"));


// Email usage monitor — alerts when Resend Free-tier 100/day cap approaches.
Object.assign(exports, require("./emailUsageMonitor"));

// Daily AI founder briefing (07:00 ET). Queries 24h of marketplace
// activity, asks Claude Sonnet for a ~200-word summary + "Top 3 things to
// act on today", emails it to the founder, and persists to
// founderBriefings/{YYYY-MM-DD}. See ./founderBriefing.js header for
// secret setup + manual-trigger usage.
Object.assign(exports, require("./founderBriefing"));

// GDPR Article 20 portability — exportMyData callable. Bundles every
// Firestore record we hold for the calling user into a single JSON,
// audits the export to dataExports/{auto-id}. See dataPortability.js
// header for the v1 size cap (~5 MB warn, ~9 MB hard) and the future
// background-export-to-Storage path.
Object.assign(exports, require("./dataPortability"));

// Sitemap regenerator (hourly). Reads active listings created in the
// last 90 days, builds sitemap.xml, writes to sitemap/latest in
// Firestore. The actual deploy path (GH Pages sync vs Cloud Storage
// origin) is in SITEMAP_DEPLOY.md.
Object.assign(exports, require("./sitemapRegenerator"));

// Shippo shipping-label scaffold (v1 STUB). Exposes createShippingLabel
// + getShippingFeatureFlag callables; declares the SHIPPO_API_KEY secret.
// See SHIPPING_LABELS_DEPLOY.md for the integration checklist when v1.1
// is ready to ship real labels.
Object.assign(exports, require("./shippoIntegration"));
// 2026-11-21: carrier-adjustment import (daily) + weekly digest. Track only;
// nothing is ever deducted. NOT deployed until founder GO.
Object.assign(exports, require("./shippingAdjustments"));
Object.assign(exports, require("./metaCapi"));
// Meta Commerce catalog feed (GET /meta-feed.csv, token-protected). See metaFeed.js.
Object.assign(exports, require("./metaFeed"));
// Public TikTok catalog feed + its JPEG images (/feeds/**). See tiktokCatalog.js.
exports.tiktokCatalog = require("./tiktokCatalog").tiktokCatalog;
// Public listing search over every live listing. See searchListings.js.
exports.searchListings = require("./searchListings").searchListings;
// r417: client-reported listing post failures → log + throttled ops alert.
Object.assign(exports, require("./listingFailures"));
// 2026-11-17: AI price estimate stamped on new listings (For You overpriced rule).
exports.stampListingPriceEstimate = require("./priceEstimate").stampListingPriceEstimate;
// 2026-12-03: the one-shot still-available recheck (2026-11-16 email) is
// removed. It ran once, deleted its own Scheduler job, and is no longer
// deployed (checked: no Cloud Run service, no Scheduler job, no caller).

// Avatar w96/w256 WebP derivatives. Additive only — no moderation, no purge,
// never rewrites the original. See the header of avatarVariants.js.
// Named export, NOT Object.assign: the module also exports the
// writeAvatarVariants helper for the backfill script, and that is a plain
// function — re-exporting it here would offer it to the deployer as if it
// were a deployable function.
exports.optimizeAvatar = require("./avatarVariants").optimizeAvatar;

// Passport round sharing (opt-in, opaque token, projected public read).
// Named exports — the module also exports helpers that are not deployable.
exports.sharePassportRound = require("./passportShare").sharePassportRound;
exports.unsharePassportRound = require("./passportShare").unsharePassportRound;
exports.getSharedRound = require("./passportShare").getSharedRound;

// ─────────────────────────────────────────────────────────────
// PASSPORT PHOTO MODERATION (audit 2026-09-17, HIGH). Course-passport photos
// are PUBLIC (profile wall, Discover feed, course pages) but used to bypass
// optimizeListingPhoto, which only handles listings/. This trigger covers
// passport/{uid}/{courseId}/{file}:
//   1. Re-encode via sharp → strips EXIF/GPS (client downscale is fail-open
//      for e.g. HEIC on desktop, so originals with location data could land).
//   2. Cloud Vision SafeSearch with the same thresholds as listings.
//   3. On a trip: delete the object AND pull its URL out of the round's
//      `photos` array (+ hasPhotos), notify the owner, ops-alert. Fail-closed
//      on scan errors (delete + notify) — a public feed can't carry unverified
//      images.
// Deploy: gen2, us-east1, storage finalize on teebox-market.firebasestorage.app
// (same shape as optimizeListingPhoto).
// ─────────────────────────────────────────────────────────────
exports.optimizePassportPhoto = require("firebase-functions/v2/storage")
  .onObjectFinalized(
    {memory: "1GiB", region: "us-east1", bucket: "teebox-market.firebasestorage.app"},
    async (event) => {
      // Normalise the event payload. Eventarc delivers this trigger in
      // GCS_NOTIFICATION mode; depending on the framework path the CloudEvent
      // `data` can arrive as (a) the StorageObjectData object, (b) a Pub/Sub
      // wrapper {message:{data:<base64 JSON>}}, or (c) a raw JSON string/
      // Buffer. Unwrap all three so `obj.name` is always the object path.
      let obj = event && event.data;
      // Observed in prod (audit 2026-09-17): with no FUNCTION_SIGNATURE_TYPE
      // set, the framework hands the raw GCS notification body straight
      // through — `event` IS the StorageObjectData (has .name/.bucket/
      // .contentType) and event.data is undefined. Accept that shape first.
      if (!obj && event && typeof event.name === "string" && event.name) obj = event;
      const rawType = Buffer.isBuffer(obj) ? "buffer" : typeof obj;
      const rawKeys = (obj && typeof obj === "object" && !Buffer.isBuffer(obj)) ? Object.keys(obj).slice(0, 8) : [];
      try {
        if (Buffer.isBuffer(obj)) obj = JSON.parse(obj.toString("utf8"));
        else if (typeof obj === "string") obj = JSON.parse(obj);
        if (obj && obj.message && obj.message.data && !obj.name) {
          obj = JSON.parse(Buffer.from(obj.message.data, "base64").toString("utf8"));
        }
      } catch (e) {
        logger.error("optimizePassportPhoto: could not parse event data", {rawType, err: e && e.message});
        return;
      }
      // Fallback (audit 2026-09-17): for this trigger Eventarc delivers events
      // whose CloudEvent `data` is absent, but `subject` still carries
      // "objects/<name>" and `source` the bucket. Rebuild the object record
      // from GCS metadata so the pipeline runs regardless of payload shape.
      if (!obj || !obj.name) {
        const subject = (event && event.subject) || "";
        const name = subject.startsWith("objects/") ? subject.slice("objects/".length) : "";
        const srcBucket = ((event && event.source) || "").split("/buckets/")[1] ||
            "teebox-market.firebasestorage.app";
        if (name) {
          try {
            const [meta] = await admin.storage().bucket(srcBucket).file(name).getMetadata();
            obj = {name, bucket: srcBucket, contentType: meta.contentType, metadata: meta.metadata};
          } catch (e) {
            logger.warn("optimizePassportPhoto: subject fallback metadata fetch failed", {name, err: e && e.message});
          }
        }
      }
      if (!obj || !obj.name) {
        // Couldn't find an object path in any known shape — log so it's visible.
        logger.warn("optimizePassportPhoto: no object name in event", {
          rawType, rawKeys, ceType: event && event.type, ceSubject: event && event.subject,
          ceKeys: event ? Object.keys(event).slice(0, 12) : [],
        });
        return;
      }
      // Every finalize on the bucket reaches this trigger (listings too) —
      // bail silently on non-passport paths BEFORE logging to keep logs quiet.
      if (!obj.name.startsWith("passport/")) return;
      // Entry diagnostics (audit 2026-09-17) for passport objects only.
      logger.info("optimizePassportPhoto: event", {
        rawType, name: obj.name, contentType: obj.contentType,
        optimized: obj.metadata && obj.metadata.optimized,
        parts: obj.name.split("/").length,
      });
      const contentType = obj.contentType || "";
      if (!contentType.startsWith("image/")) return;
      if (obj.metadata && obj.metadata.optimized === "true") return; // our own re-save
      const parts = obj.name.split("/");
      if (parts.length < 4) return;
      const ownerUid = parts[1];
      const courseId = parts[2];
      const bucket = admin.storage().bucket(obj.bucket);
      const file = bucket.file(obj.name);
      const db = admin.firestore();
      const roundRef = db.collection("passport").doc(ownerUid)
          .collection("played").doc(courseId);

      // Remove this object's URL from the round doc (URL contains the encoded
      // object path) and delete the object. Shared by NSFW + fail-closed paths.
      async function purge(reason) {
        try { await file.delete({ignoreNotFound: true}); } catch (e) {
          logger.error("passport moderation: delete failed", obj.name, e);
        }
        try {
          const snap = await roundRef.get();
          if (snap.exists) {
            const enc = encodeURIComponent(obj.name);
            const photos = (snap.data().photos || []).filter((u) =>
              typeof u !== "string" || (!u.includes(enc) && !u.includes(obj.name)));
            await roundRef.update({
              photos,
              hasPhotos: photos.length > 0,
              moderationFlags: admin.firestore.FieldValue.arrayUnion({
                reason, path: obj.name, at: new Date().toISOString(),
              }),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        } catch (e) { logger.error("passport moderation: doc update failed", obj.name, e); }
        try {
          await db.collection("users").doc(ownerUid).collection("notifications").add({
            kind: "passport-photo-removed",
            subject: "A passport photo was removed",
            body: reason === "image_scan_error" ?
              "We couldn't verify one of your course photos, so it was removed. " +
              "Please try re-uploading it as a JPEG or PNG." :
              "One of your course photos didn't meet our community guidelines " +
              "and was removed.",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            read: false,
          });
        } catch (e) { logger.error("passport moderation: notify failed", ownerUid, e); }
        try {
          await opsAlert("warn", "Passport photo removed by moderation",
              {ownerUid, courseId, path: obj.name, reason});
        } catch (_e) { /* best-effort */ }
      }

      // 1) Re-encode via the SAME convertToWebp the listings trigger uses
      //    (founder ruling 2026-09-21: passport variants mirror listings —
      //    1600px WebP replaces the original in place, EXIF/GPS stripped,
      //    HEIC decoded via the shared fallback). Keep the client's download
      //    token so the URL already stored on the round keeps working.
      //    baseSharp is kept to derive the w400/w800 variants AFTER
      //    SafeSearch confirms the image is safe — no variants of a photo
      //    we're about to purge. Convert-or-fail-loud: a decode failure
      //    purges (passport's existing behavior — stricter than listings'
      //    flag-for-review, kept).
      let baseSharp = null;
      // Hoisted so SafeSearch scans these bytes directly rather than making
      // Vision re-fetch from GCS (incident 2026-10-01).
      let optimizedBytes = null;
      try {
        const crypto = require("crypto");
        const [buf] = await file.download();
        const {baseSharp: bs, webp} = await convertToWebp(buf);
        baseSharp = bs;
        optimizedBytes = webp;
        const token = (obj.metadata && obj.metadata.firebaseStorageDownloadTokens) ||
            crypto.randomUUID();
        await file.save(webp, {
          metadata: {
            contentType: "image/webp",
            cacheControl: "public, max-age=31536000, immutable",
            metadata: {optimized: "true", firebaseStorageDownloadTokens: token},
          },
          resumable: false,
        });
      } catch (err) {
        logger.error("optimizePassportPhoto: re-encode failed (fail-closed)", obj.name, err && err.message);
        await purge("image_process_error");
        return;
      }

      // 2) SafeSearch (same thresholds as listings; retries transient errors).
      let safeSearch = null;
      let scanFailed = false;
      try {
        const {annotation, error} = await runSafeSearchWithRetry(
            optimizedBytes,
            `gs://${obj.bucket}/${obj.name}`,
            "optimizePassportPhoto");
        if (error) throw error;
        safeSearch = annotation;
      } catch (err) {
        logger.error("optimizePassportPhoto: SafeSearch failed after retries (fail-closed)",
            obj.name, err && err.message);
        scanFailed = true;
      }
      if (scanFailed || !safeSearch) { await purge("image_scan_error"); return; }
      if (isSafeForMarketplace(safeSearch)) {
        // 3) Clean → emit the w400/w800 WebP variants (mirrors
        //    writeListingPhotoVariants; passport keys by the file BASENAME
        //    ("<stamp>_<i>") instead of bare index because passport edits
        //    re-upload whole batches with fresh stamps — bare indexes from
        //    different batches would collide, basenames never do). The
        //    Firestore merge waits for the round doc: ppSave uploads photos
        //    BEFORE writing the doc, so on a cold trigger the doc may lag by
        //    seconds; if it never appears (abandoned save), skip the write —
        //    never create a phantom round doc.
        try {
          await writePassportPhotoVariants(bucket, obj.name, roundRef, baseSharp);
        } catch (e) {
          // Best-effort like listings: variant failure never removes the
          // (safe, already-optimized) original.
          logger.error("optimizePassportPhoto: variant write failed", obj.name, e && e.message);
        }
        return;
      }
      const reason = describeSafeSearchTrip(safeSearch);
      logger.warn("passport moderation: NSFW photo removed",
          {path: obj.name, ownerUid, courseId, reason, signals: safeSearch});
      await purge(reason);
    });

// Generate 400/800/1200px WebP derivatives of a passport photo (sizes shared
// with listings via lib/listingPhotoVariants.SIZES) and record
// their download URLs on the round doc under photoVariants.<basename>
// (basename = "<stamp>_<i>", the object filename minus extension — no dots,
// safe as a Firestore field-path segment). Mirrors writeListingPhotoVariants.
async function writePassportPhotoVariants(bucket, objName, roundRef, baseSharp) {
  if (!baseSharp) return;
  const crypto = require("crypto");
  const fileName = String(objName.split("/").pop());
  const basename = fileName.replace(/\.[^.]+$/, "");
  if (!basename || basename.includes(".")) {
    logger.warn("passportVariants: unusable basename", objName);
    return;
  }
  const urls = {};
  for (const [key, px, q] of PHOTO_VARIANT_SIZES) {
    const buf = await baseSharp.clone()
        .resize({width: px, height: px, fit: "inside", withoutEnlargement: true})
        // No .withMetadata() — it RETAINS EXIF rather than stripping it. See
        // the note in lib/imageConvert.js. Passport photos are PUBLIC, so a
        // camera-roll GPS tag reaching here would be served at a public URL.
        .webp({quality: q})
        .toBuffer();
    const path = `${objName}_${key}.webp`;
    const token = crypto.randomUUID();
    await bucket.file(path).save(buf, {
      metadata: {
        contentType: "image/webp",
        cacheControl: "public, max-age=31536000, immutable",
        metadata: {optimized: "true", firebaseStorageDownloadTokens: token},
      },
      resumable: false,
    });
    urls[key] = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}` +
      `/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
  }
  // Wait out the upload→setDoc gap in ppSave (photos upload first, the round
  // doc lands right after). 4 tries over ~30s; a doc that never appears is an
  // abandoned save — leave no phantom doc behind.
  for (let attempt = 0; attempt < 4; attempt++) {
    const snap = await roundRef.get();
    if (snap.exists) {
      await roundRef.set({photoVariants: {[basename]: urls}}, {merge: true});
      return;
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, (attempt + 1) * 7000));
  }
  logger.warn("passportVariants: round doc never appeared — variants stored, doc skipped",
      {objName});
}

// Bay Golf zero-displacement guard (2026-12-08)
const baygolfGuard = require("./baygolfGuard");
exports.baygolfGuardOnCreate = baygolfGuard.baygolfGuardOnCreate;
exports.baygolfGuardHourly = baygolfGuard.baygolfGuardHourly;
// 2026-12-09: eBay sync for the shops in lib/ebaySource (hot every 3 h, rest every 12 h; removes listings sold/ended on eBay).
exports.baygolfEbaySync = require("./baygolfEbaySync").baygolfEbaySync;

// ─────────────────────────────────────────────────────────────
// listingVaultSweep (scheduled, every 5 minutes)
//   Listings buyers can't see are private (lib/listingVault). Every path that
//   hides one closes it itself; this closes whatever a path missed, and new
//   listings once their photos are on.
// ─────────────────────────────────────────────────────────────
exports.listingVaultSweep = onSchedule(
  {...SCHEDULED_BATCH, schedule: "every 5 minutes", timeoutSeconds: 120, maxInstances: 1},
  async () => {
    const r = await VAULT.sweep(admin.firestore());
    if (r.checked) logger.info("listingVaultSweep", r);
  },
);

// 2026-12-19: read-only Meta analytics (Instagram, Facebook Page, Ads) → socialSnapshots/socialPosts/socialAds. Admin "sync now" callable.
{ const {socialSyncDaily, socialSyncNow} = require("./socialSync"); Object.assign(exports, {socialSyncDaily, socialSyncNow}); }
{ const {socialDashboard} = require("./socialDashboard"); Object.assign(exports, {socialDashboard}); }

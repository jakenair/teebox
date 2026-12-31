// functions/metaCapi.js
//
// Meta Conversions API — the SERVER half of the measurement r278 started.
//
// Why this exists: the browser pixel alone loses a large share of conversions
// to ad blockers, Safari ITP and iOS. Meta then optimises against incomplete
// signal, which costs real money once spend starts. CAPI sends the same event
// server-side, from a place an ad blocker cannot reach — the Stripe webhook's
// own record of the sale.
//
// DEDUPLICATION is the whole trick. Meta collapses a browser event and a
// server event into one when they share `event_name` + `event_id`. r278 made
// this possible by keying the browser Purchase as `purchase_<paymentIntentId>`
// — deterministic, and derivable here without the client telling us anything.
// Get this wrong and every sale counts twice.
//
// PII RULE (founder ruling, index.html r278 comment): no email, name or phone
// in any event; whether hashed email is ever sent server-side is explicitly
// "a separate, still-unruled decision". So this file sends NO personal data.
// It identifies the user with Meta's OWN browser cookies — _fbp and _fbc —
// which are ad-tech identifiers Meta set itself, not user fields we hold.
// That keeps match quality usable without ruling on the open question. If
// hashed email is approved later, add it in buildUserData() and nowhere else.
//
// Fails CLOSED and SILENT: no token, no pixel, a network error or a 4xx all
// log and return. A measurement call must never affect an order.

const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {defineSecret} = require("firebase-functions/params");
const {logger} = require("firebase-functions");
const crypto = require("crypto");
const https = require("https");
const admin = require("firebase-admin");
const metaGate = require("./lib/metaGate");
const statsEvents = require("./lib/statsEvents");
const tiktok = require("./tiktokEvents");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");

// Created by the founder in Secret Manager. Until it exists this module is
// inert by design, so it is safe to deploy before the token is minted.
const META_CAPI_TOKEN = defineSecret("META_CAPI_TOKEN");

// The pixel already live on teeboxmarket.com (fb-pixel.js TEEBOX_META_PIXEL_ID
// + the <noscript> fallbacks). Override per deployment with the META_PIXEL_ID
// env var; the default keeps the live pixel working when none is set.
const PIXEL_ID = process.env.META_PIXEL_ID || "4535316483381655";
const GRAPH_VERSION = "v21.0";

const LIGHT = {
  region: "us-central1",
  memory: "256MiB",
  timeoutSeconds: 30,
  maxInstances: 10,
};

/**
 * POST a batch of events to the Conversions API.
 * @param {string} token Meta system-user access token.
 * @param {Array<object>} events CAPI event objects.
 * @param {string} [testEventCode] Events Manager test code. Meta reads it only
 *   at the top level, beside `data`; inside an event it is ignored (2026-12-16).
 * @return {Promise<{ok: boolean, status: number, body: string}>}
 */
function postEvents(token, events, testEventCode) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(testEventCode ?
      {data: events, test_event_code: String(testEventCode)} : {data: events});
    const req = https.request({
      method: "POST",
      hostname: "graph.facebook.com",
      path: `/${GRAPH_VERSION}/${PIXEL_ID}/events?access_token=` +
        encodeURIComponent(token),
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
      timeout: 10000,
    }, (res) => {
      let body = "";
      res.on("data", (d) => {
        body += d;
      });
      res.on("end", () => resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        body: body.slice(0, 500),
      }));
    });
    req.on("timeout", () => req.destroy(new Error("CAPI POST timed out")));
    req.on("error", (e) => resolve({ok: false, status: 0, body: e.message}));
    req.write(payload);
    req.end();
  });
}

/**
 * POST with bounded retries (2026-12-10). A dropped connection, a timeout, a
 * 429 or a 5xx is retried; a 4xx is Meta refusing the event and is not.
 * The same payload (same event_id) goes out each time, so a retry that lands
 * twice is deduplicated by Meta.
 * @param {function(): Promise<{ok: boolean, status: number, body: string}>} post
 * @param {{delaysMs?: number[], sleep?: function(number): Promise<void>, budgetMs?: number, now?: function(): number}} [o]
 * @return {Promise<{ok: boolean, status: number, body: string, attempts: number}>}
 */
async function postWithRetry(post, o = {}) {
  const delays = o.delaysMs || [1000, 3000];
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now || Date.now;
  const started = now();
  let res = {ok: false, status: 0, body: "not sent"};
  for (let attempt = 1; attempt <= delays.length + 1; attempt++) {
    try {
      res = await post();
    } catch (e) {
      res = {ok: false, status: 0, body: String((e && e.message) || e)};
    }
    const retryable = !res.ok && (res.status === 0 || res.status === 429 || res.status >= 500);
    if (!retryable || attempt > delays.length) return {...res, attempts: attempt};
    // No new attempt once the time budget is spent (the live function keeps a
    // 30 s limit; a third 10 s timeout in a row would run past it).
    if (o.budgetMs && now() - started + delays[attempt - 1] > o.budgetMs) return {...res, attempts: attempt};
    await sleep(delays[attempt - 1]);
  }
  return {...res, attempts: delays.length + 1};
}

/** Where each order's server Purchase outcome is recorded (no triggers listen here). */
const PURCHASE_SENDS = "capiPurchaseSends";

/**
 * Normalise an email the way Meta requires before hashing: trim, lowercase.
 * Meta rejects a hash computed over anything else, silently — the event is
 * accepted and simply never matches, so a formatting slip is invisible.
 * @param {string} raw Email address.
 * @return {string} SHA-256 hex digest, or "" when there is nothing to hash.
 */
function hashEmail(raw) {
  const email = String(raw || "").trim().toLowerCase();
  if (!email || email.indexOf("@") < 1) return "";
  return crypto.createHash("sha256").update(email, "utf8").digest("hex");
}

/**
 * Normalise a phone the way Meta requires before hashing: digits only,
 * country code included, no "+", no leading zeros. Firebase Auth stores
 * E.164 ("+13125551234"), so stripping non-digits is the whole job.
 * @param {string} raw Phone number.
 * @return {string} SHA-256 hex digest, or "" when nothing usable.
 */
/**
 * external_id — our Firebase uid, SHA-256 hashed the way Meta normalises
 * other identifiers. Opaque either way, but hashing keeps the raw uid out of
 * Meta's systems (Jake, 2026-10-26: "hashed external_id (Firebase uid)").
 * @param {string} uid Firebase uid.
 * @return {string} SHA-256 hex digest, or "" when empty.
 */
function hashExternalId(uid) {
  const v = String(uid || "").trim();
  if (!v) return "";
  return crypto.createHash("sha256").update(v, "utf8").digest("hex");
}

function hashPhone(raw) {
  const digits = String(raw || "").replace(/\D+/g, "").replace(/^0+/, "");
  if (digits.length < 7) return "";
  return crypto.createHash("sha256").update(digits, "utf8").digest("hex");
}

/**
 * Identifiers Meta can match on. _fbp and _fbc are cookies Meta's own pixel
 * set in the buyer's browser; the client forwards them through the
 * PaymentIntent so they survive to the webhook. IP and user agent are
 * captured at checkout for the same reason — a Firestore trigger has no
 * request context of its own.
 *
 * `em` is a SHA-256 hash of the buyer's email, approved for purchase
 * matching by the founder ruling of 2026-09-28 and disclosed in
 * privacy.html. It is one-way; Meta cannot recover the address from it.
 *
 * `ph` (SHA-256 of the buyer's VERIFIED Firebase Auth phone, E.164) is
 * wired but OFF by default: the 2026-09-28 ruling approved hashed email
 * only, and privacy.html does not yet disclose phone hashing. The code
 * path stays so turning it on is a flag flip, not a code change:
 *   Firestore config/meta { sendHashedPhone: true }
 * TODO(founder): before flipping, add the clause to privacy.html §CAPI —
 * "…a one-way hash of your email address and, where you verified one,
 * your phone number" — then set the flag. Until then `extra.phone` is
 * ignored even when present.
 *
 * STILL BANNED, and this is the only place that could leak them: plaintext
 * email, name, phone. Do not add fn, ln or an unhashed em/ph here. If a
 * future ruling permits more, add it in THIS function and nowhere else, so
 * there is exactly one place to audit what leaves for Meta.
 *
 * `external_id` is the buyer's uid — our own stable identifier, meaningless
 * to anyone without our database, and the thing that lets Meta join a
 * browser event to a server event for the same person.
 * @param {object} order The order document.
 * @param {{phone?: string, email?: string}} [extra] Verified Auth values.
 * @param {{sendHashedPhone?: boolean}} [cfg] config/meta flags (default off).
 * @return {object} CAPI user_data.
 */
function buildUserData(order, extra, cfg) {
  const ud = {};
  const x = extra || {};
  const c = cfg || {};
  if (order.fbp) ud.fbp = String(order.fbp);
  if (order.fbc) ud.fbc = String(order.fbc);
  if (order.checkoutIp) ud.client_ip_address = String(order.checkoutIp);
  if (order.checkoutUa) ud.client_user_agent = String(order.checkoutUa);
  if (order.buyerId) ud.external_id = hashExternalId(order.buyerId);
  // The buyer's address lives on the order as `receiptEmail` — the value
  // Stripe was given at checkout. There is NO buyerEmail/email field; reading
  // one would hash undefined and silently never match, which is exactly how
  // this class of bug hides (the event is accepted by Meta either way).
  // Verified against a live order doc on 2026-10-02.
  // r421: guest checkout orders never send the buyer's email (founder
  // ruling). They match on fbp/fbc/ip/ua/external_id only.
  const em = order.guestCheckout === true ? null :
    hashEmail(order.receiptEmail || order.buyerEmail || order.email || x.email);
  if (em) ud.em = em;
  if (c.sendHashedPhone === true) {
    const ph = hashPhone(x.phone);
    if (ph) ud.ph = ph;
  }
  return ud;
}

/**
 * Runtime flags from Firestore config/meta (admin-written via console):
 *   testEventCode   string  — attached to SERVER-originated events while
 *                             validating in Events Manager. Delete it after:
 *                             Meta drops test events from reporting, so a
 *                             forgotten code hides real sales.
 *   sendHashedPhone boolean — see buildUserData(); default false.
 * Cached per instance for 60s so the relay does not pay a read per event.
 * @return {Promise<{testEventCode: string, sendHashedPhone: boolean}>}
 */
//   internalUids    string[] — team accounts, left out of the daily digest's
//   internalEmails  string[]   counts. They do NOT stop Meta/TikTok events
//                             (Jake, 2026-12-16: events fire for every buyer).
const EMPTY_CFG = {testEventCode: "", sendHashedPhone: false, internalUids: [], internalEmails: []};
let _metaCfg = {at: 0, v: EMPTY_CFG};
async function metaConfig() {
  if (Date.now() - _metaCfg.at < 60000) return _metaCfg.v;
  try {
    const snap = await admin.firestore().collection("config").doc("meta").get();
    const d = (snap.exists && snap.data()) || {};
    _metaCfg = {at: Date.now(), v: {
      testEventCode: d.testEventCode ? String(d.testEventCode).slice(0, 60) : "",
      sendHashedPhone: d.sendHashedPhone === true,
      internalUids: Array.isArray(d.internalUids) ? d.internalUids.map(String).slice(0, 200) : [],
      internalEmails: Array.isArray(d.internalEmails) ? d.internalEmails.map(String).slice(0, 200) : [],
    }};
  } catch (_e) {
    _metaCfg = {at: Date.now(), v: EMPTY_CFG};
  }
  return _metaCfg.v;
}

/**
 * Why an order must NOT produce a Purchase event, or "" when it should.
 *   - not paid: a pending hold is not a conversion.
 *   - test mode: Stripe test-mode payments never count (Dylan, 2026-10-29).
 *   - opted-out: the buyer had Do Not Sell or Share / GPC on at checkout.
 *     Orders written before this field existed have livemode undefined and
 *     are treated as live (the live webhook secret already filtered them).
 * @param {object} order
 * @return {string} reason to skip, or "" to send
 */
function purchaseSkipReason(order) {
  if (!order || order.status !== "paid") return "not-paid";
  if (order.livemode === false) return "test-mode";
  // Buyer used Do Not Sell or Share / GPC at checkout (carried via PI metadata).
  if (order.capiOptOut === true) return "opted-out";
  return "";
}

/**
 * The item price in dollars — what Meta's `value` carries (Dylan, 2026-10-29:
 * item price, not the buyer's total). Structure-2 orders store itemCents;
 * older ones only unitPriceCents (× quantity); the oldest only amountCents,
 * which for them WAS the item price (no buyer-paid shipping yet).
 * @param {object} order
 * @return {number}
 */
function purchaseValueDollars(order) {
  const o = order || {};
  let cents = Number(o.itemCents);
  if (!Number.isFinite(cents) || cents <= 0) {
    const unit = Number(o.unitPriceCents);
    const qty = Math.max(1, Number(o.quantity || 1));
    cents = Number.isFinite(unit) && unit > 0 ? unit * qty : Number(o.amountCents || 0);
  }
  return Math.round(cents) / 100;
}

/**
 * Build the standard Meta "Purchase" event for a paid order. Pure: no I/O.
 * event_id = purchase_<paymentIntentId> (the order doc id IS the PI id, see
 * handlePaymentSucceeded) and MUST match the browser leg or Meta counts the
 * sale twice. content_ids = [listingId] = the catalog feed's item `id`
 * (functions/metaFeed.js uses the listing doc id), so catalog retargeting
 * and Purchase tie to the same product.
 * @param {object} p
 * @param {object} p.order      order document data
 * @param {string} p.orderId    order doc id (= PaymentIntent id)
 * @param {object} p.userData   from buildUserData()
 * @param {number} [p.now]      epoch seconds (tests)
 * @return {object} CAPI event
 */
function buildPurchaseEvent({order, orderId, userData, now}) {
  const o = order || {};
  const ev = {
    event_name: "Purchase",
    event_time: now || Math.floor(Date.now() / 1000),
    event_id: "purchase_" + orderId,
    action_source: "website",
    event_source_url: o.listingId ?
      "https://teeboxmarket.com/listing/" + encodeURIComponent(String(o.listingId)) + "/" :
      "https://teeboxmarket.com/",
    user_data: userData,
    custom_data: {
      currency: String(o.currency || "usd").toUpperCase(),
      value: purchaseValueDollars(o),
      content_type: "product",
      content_ids: o.listingId ? [String(o.listingId)] : [],
      order_id: String(orderId),
      num_items: Math.max(1, Number(o.quantity || 1)),
    },
  };
  // Which client checked out ("ios" | "web"), so app sales are visible in
  // Events Manager even though both arrive as server events.
  if (o.checkoutPlatform) ev.custom_data.platform = String(o.checkoutPlatform);
  return ev;
}

/**
 * Server-side Purchase, fired from the order Stripe actually created.
 *
 * event_id MUST match the browser's `purchase_<paymentIntentId>` or Meta
 * counts the sale twice and every ROAS number downstream is wrong.
 */
exports.capiPurchaseOnOrderCreated = onDocumentCreated(
    {document: "orders/{orderId}", ...LIGHT, timeoutSeconds: 60, secrets: [META_CAPI_TOKEN, tiktok.TIKTOK_EVENTS_API_TOKEN]},
    async (event) => {
      const snap = event.data;
      if (!snap) return;
      const order = snap.data() || {};
      const orderId = event.params.orderId;

      let token = "";
      try {
        token = META_CAPI_TOKEN.value() || "";
      } catch (_e) {
        token = "";
      }
      if (!token) {
        logger.info("capiPurchase: META_CAPI_TOKEN unset - skipping", {orderId});
        return;
      }

      // Only real, paid, LIVE-mode orders. A pending hold is not a conversion
      // and a Stripe test-mode payment never is.
      const skip = purchaseSkipReason(order);
      if (skip) {
        logger.info(`capiPurchase: ${skip} - skipping`, {orderId, status: order.status, livemode: order.livemode});
        return;
      }

      // Verified phone (and email as a fallback) from Auth — the order doc
      // carries neither. Best-effort: a lookup failure just means fewer keys.
      let extra = {};
      if (order.buyerId) {
        try {
          const u = await admin.auth().getUser(String(order.buyerId));
          extra = {phone: u.phoneNumber || "", email: u.email || ""};
        } catch (_e) {
          extra = {};
        }
      }
      const cfg = await metaConfig();
      // 2026-12-16 (Jake): never skipped because of WHO bought it, our own
      // accounts included. Only a QA listing or a non-prod runtime stops it. A
      // test code from the checkout session or config/meta tags the event for
      // the Test Events tab.
      const tl = require("./lib/testAccounts");
      const gate = metaGate.gateDecision({
        testListing: !!order.listingId && await tl.isTestListingId(String(order.listingId), tl.adminCtx()),
        nonProd: metaGate.isNonProdRuntime(),
        testEventCode: metaGate.cleanTestCode(order.capiTestCode) || cfg.testEventCode,
      });
      if (!gate.send) {
        logger.info(`capiPurchase: ${gate.reason} - skipping`, {orderId});
        return;
      }
      // 2026-11-15: TikTok Events API CompletePayment, same event_id as the TikTok
      // pixel (purchase_<paymentIntentId>). Skipped while a Meta test code is
      // set (the order is a test). Hashed email + external_id, never phone.
      if (!gate.testEventCode) {
        await tiktok.sendTikTokEvent({
          tag: "capiPurchase", name: "Purchase", eventId: "purchase_" + orderId,
          contentId: order.listingId, value: purchaseValueDollars(order),
          price: Number(order.unitPriceCents) > 0 ? Number(order.unitPriceCents) / 100 : undefined,
          quantity: order.quantity,
          email: order.guestCheckout === true ? "" : (order.receiptEmail || extra.email),
          url: order.listingId ? "https://teeboxmarket.com/?listing=" + encodeURIComponent(String(order.listingId)) : "",
        });
      }
      const userData = buildUserData(order, extra, cfg);
      if (!Object.keys(userData).length) {
        // Meta rejects an event with no identifier at all. Better to send
        // nothing than to send junk that drags match quality down.
        logger.warn("capiPurchase: no usable identifier - skipping", {orderId});
        return;
      }

      const ev = buildPurchaseEvent({order, orderId, userData});
      const eventId = ev.event_id;
      const valueDollars = ev.custom_data.value;

      // 2026-12-10: one record per order. A redelivered trigger finds "sent"
      // and stops; a failed send is retried here and, if it still fails, is
      // recorded and alerted instead of vanishing.
      const sendRef = admin.firestore().collection(PURCHASE_SENDS).doc(String(orderId));
      try {
        const prior = await sendRef.get();
        if (prior.exists && prior.get("status") === "sent") {
          logger.info("capiPurchase: already sent - skipping", {orderId});
          return;
        }
      } catch (_e) { /* a failed read must not block the send; event_id still dedupes */ }

      const res = await postWithRetry(() => postEvents(token, [ev], gate.testEventCode), module.exports._internal.retryOptions || {budgetMs: 15000});
      const record = {
        status: res.ok ? "sent" : "failed", eventId, attempts: res.attempts, httpStatus: res.status,
        valueDollars, test: !!gate.testEventCode, at: admin.firestore.FieldValue.serverTimestamp(),
        ...(res.ok ? {} : {error: String(res.body || "").slice(0, 300)}),
      };
      try {
        await sendRef.set(record, {merge: true});
      } catch (e) {
        logger.warn("capiPurchase: could not record the outcome", {orderId, error: String(e && e.message || e)});
      }
      if (res.ok) {
        logger.info(
            `capiPurchase: sent event_id=${eventId} value=${valueDollars}`,
            {orderId, matchKeys: Object.keys(userData), gate: gate.reason,
              platform: order.checkoutPlatform || null, attempts: res.attempts});
      } else {
        logger.error(
            `capiPurchase: FAILED after ${res.attempts} attempt(s), status ${res.status}`,
            {orderId, body: res.body});
        try {
          await require("./opsAlert").opsAlert("warning",
              "Meta did not receive a Purchase event (server copy)",
              {orderId: String(orderId), eventId, attempts: res.attempts, status: res.status});
        } catch (_e) { /* the alert is best-effort */ }
      }
    },
);


// ─────────────────────────────────────────────────────────────────────────
// capiRelay — the server leg for events that have no server-side moment.
//
// Purchase is emitted from the order document, because the order is the
// authoritative record that money moved. The other funnel events have no
// equivalent: "tapped Buy Now" exists only in the browser. So the browser
// hands us the event plus the event_id it already sent to the pixel, and we
// re-send it from the server with the SAME id. Meta collapses the pair.
//
// Why bother, when the pixel already sent it: the pixel is blocked for a
// large share of users. The server copy is the one that always arrives, and
// the shared event_id is what stops the two being counted twice.
//
// SECURITY — this endpoint writes into ad reporting, so it is deliberately
// narrow:
//   - auth required. That also means we derive external_id and the hashed
//     email from the VERIFIED token, never from the request body.
//   - Purchase is REJECTED. It is server-authoritative from the order doc;
//     accepting it here would let any signed-in user fabricate conversions
//     and corrupt every ROAS number downstream.
//   - event names are allowlisted, value is bounded, currency is pinned.
// ─────────────────────────────────────────────────────────────────────────
/**
 * Claim the once-per-uid CompleteRegistration marker. True on the first call
 * for a uid, false on every later one. One transaction on
 * capiRelayOnce/{uid}; the doc stores when and with which event_id it fired.
 * @param {FirebaseFirestore.Firestore} db
 * @param {string} uid
 * @param {string} eventId
 * @return {Promise<boolean>}
 */
async function claimOnce(db, uid, eventId) {
  const ref = db.collection("capiRelayOnce").doc(String(uid));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) return false;
    tx.set(ref, {at: admin.firestore.FieldValue.serverTimestamp(), eventId: String(eventId).slice(0, 200)});
    return true;
  });
}

/**
 * True only for https://teeboxmarket.com / www pages.
 * @param {string} u
 * @return {boolean}
 */
function isProdSourceUrl(u) {
  try {
    const x = new URL(String(u || ""));
    return x.protocol === "https:" && /^(www\.)?teeboxmarket\.com$/.test(x.hostname);
  } catch (_e) {
    return false;
  }
}

const CAPI_RELAY_EVENTS = new Set([
  "AddToCart",
  "InitiateCheckout",
  "AddPaymentInfo", // 2026-12-10: payment form completed (card details valid), before Pay
  "CompleteRegistration",
  "ListItem", // Meta dataset switch: ListingCreated renamed, carries source
  "ListingStarted", // r386: top of the seller funnel; custom event, auth-only
  "ViewContent",
  "PageView",
  "EngagedView", // 2026-11-25: custom; 15 s on a listing plus a scroll or second photo
]);
// Browsing events may come from guests — most ad-driven visitors are not
// signed in when they look at a listing. These carry no identity
// beyond Meta's own cookies + IP/UA, which is all a guest pixel hit has too.
// 2026-11-25: guests check out now, so their buy-intent events count too.
const CAPI_ANON_EVENTS = new Set(["ViewContent", "PageView", "EngagedView", "AddToCart", "InitiateCheckout", "AddPaymentInfo"]);
const CAPI_MAX_VALUE = 100000; // $100k — far above any real listing

/** One checkout step into statsEvents (see lib/statsEvents CHECKOUT_TYPES). Never throws. */
async function recordCheckoutStep(auth, d, eventName) {
  try {
    if (metaGate.isNonProdRuntime()) return {ok: false, skipped: "non-prod"};
    const ios = d.platform === "ios" && /^capacitor:\/\/localhost(\/|$)/.test(String(d.sourceUrl || ""));
    if (!ios && !isProdSourceUrl(d.sourceUrl)) return {ok: false, skipped: "non-prod-host"};
    const eventId = String(d.eventId || "").slice(0, 200);
    if (!eventId) return {ok: false, skipped: "no-event-id"};
    const sp = d.params || {};
    const listingId = String(sp.listingId || "").slice(0, 128);
    const cfg = await metaConfig();
    const who = {uid: auth && auth.uid, email: auth && auth.token && auth.token.email, claims: auth && auth.token};
    let internal = statsEvents.isOurs(who, cfg) || !!metaGate.cleanTestCode(d.testEventCode);
    if (!internal && listingId) {
      const tl = require("./lib/testAccounts");
      internal = await tl.isTestListingId(listingId, tl.adminCtx()).catch(() => false);
    }
    const saved = await statsEvents.record(admin.firestore(), admin.firestore.FieldValue.serverTimestamp(), {
      name: eventName, eventId, listingId, valueCents: Number(sp.valueCents), platform: ios ? "ios" : "web",
      guest: !auth, internal, tz: d.tz, reason: sp.reason, sid: sp.sid, device: sp.device, iab: sp.iab, seconds: sp.seconds});
    // 2026-12-31: a payment refused because OUR request was wrong (not a card decline) emails the founder.
    if (saved === "saved" && eventName === "Stat:payment_failed") {
      const psa = require("./lib/paymentSetupAlert");
      const reason = String(sp.reason || "").slice(0, 40);
      if (psa.isSetupError(reason)) {
        const a = await psa.admit(admin.firestore());
        if (a.alert) {
          await opsAlert("critical", "Checkout: a payment failed with a Stripe setup error", {
            reason, buyer: auth ? "signed in" : "guest", platform: ios ? "ios" : "web", device: String(sp.device || ""),
            listingId, ourOwnTest: internal ? "yes" : "no", sinceLastEmail: a.count,
            note: "Not a card decline: our request to Stripe was refused. Look at Stripe > Developers > Logs.",
          }, {timeoutMs: 5000});
        }
      }
    }
    return {ok: saved === "saved" || saved === "duplicate", saved};
  } catch (e) {
    logger.warn("capiRelay: checkout step not saved", {eventName, error: String(e && e.message || e)});
    return {ok: false, skipped: "error"};
  }
}

exports.capiRelay = onCall(
    {...LIGHT, secrets: [META_CAPI_TOKEN, tiktok.TIKTOK_EVENTS_API_TOKEN, OPS_ALERT_WEBHOOK]},
    async (request) => {
      const auth = request.auth;
      const d = request.data || {};
      const eventName = String(d.eventName || "");
      // 2026-12-21: checkout steps for /admin/stats. Saved in statsEvents only,
      // never sent to Meta or TikTok; production site (or the iOS app) only.
      if (statsEvents.CHECKOUT_TYPES[eventName]) return recordCheckoutStep(auth, d, eventName);
      if (!auth && !CAPI_ANON_EVENTS.has(eventName)) {
        throw new HttpsError("unauthenticated", "Sign-in required.");
      }
      let token = "";
      try {
        token = META_CAPI_TOKEN.value() || "";
      } catch (_e) {
        token = "";
      }
      // Fail quiet, not loud: tracking must never break a user action.
      if (!token) return {ok: false, skipped: "no-token"};

      if (!CAPI_RELAY_EVENTS.has(eventName)) {
        // Purchase lands here too, by design.
        throw new HttpsError("invalid-argument", "Unsupported event.");
      }
      const eventId = String(d.eventId || "").slice(0, 200);
      if (!eventId) {
        throw new HttpsError("invalid-argument", "eventId required for dedup.");
      }
      // r387: CompleteRegistration is relayed ONCE per account, server-side.
      // Old App Store bundles (pre-r346) re-fire it on every launch for as long
      // as a persisted session never re-authenticates, and no client fix can
      // reach them; this marker stops every repeat at the door.
      if (eventName === "CompleteRegistration" && auth) {
        const first = await claimOnce(admin.firestore(), auth.uid, eventId);
        if (!first) {
          logger.info("capiRelay: CompleteRegistration already relayed for this uid, skipped");
          return {ok: false, skipped: "already-registered"};
        }
      }

      // Non-prod never reaches production. Who is signed in does not matter
      // (Jake, 2026-12-16: every Meta event fires for everyone).
      const relayCfg = await metaConfig();
      const gate = metaGate.gateDecision({
        nonProd: metaGate.isNonProdRuntime(),
        testEventCode: metaGate.cleanTestCode(d.testEventCode) || relayCfg.testEventCode,
      });
      if (!gate.send) {
        logger.info("capiRelay: skipped", {eventName, reason: gate.reason});
        return {ok: false, skipped: gate.reason};
      }
      // 2026-11-15: only events from the production site. A dev server,
      // preview or test harness calling the real capiRelay must not report to
      // the prod pixel (or open a new "website" on it in Events Manager).
      if (!isProdSourceUrl(d.sourceUrl)) {
        logger.info("capiRelay: skipped", {eventName, reason: "non-prod-host"});
        return {ok: false, skipped: "non-prod-host"};
      }
      // 2026-11-16: events about a QA listing never reach Meta/TikTok
      // (lib/testAccounts — the shared QA check).
      {
        const ids = d.params && Array.isArray(d.params.content_ids) ? d.params.content_ids : [];
        if (ids.length) {
          const tl = require("./lib/testAccounts");
          const tctx = tl.adminCtx();
          for (const id of ids.slice(0, 5)) {
            if (await tl.isTestListingId(String(id), tctx)) {
              logger.info("capiRelay: skipped", {eventName, reason: "test-listing"});
              return {ok: false, skipped: "test-listing"};
            }
          }
        }
      }
      // 2026-11-30: the daily digest's "Listings started" reads this: who
      // opened the sell flow, one doc per Central day (server-only, rules
      // default deny). Team accounts stay out of that count.
      if (eventName === "ListingStarted" && auth && auth.uid && !metaGate.isInternalAccount(
          {uid: auth.uid, email: auth.token && auth.token.email, claims: auth.token}, relayCfg)) {
        const day = require("./lib/dailyDigestCore").ctDate(Date.now());
        await admin.firestore().doc(`metrics_events/${day}`)
            .set({listingStartedUids: admin.firestore.FieldValue.arrayUnion(auth.uid)}, {merge: true})
            .catch((e) => logger.warn("capiRelay: listing-start count failed", {error: String(e && e.message || e)}));
      }

      // 2026-12-17: our own copy of add to cart, checkout started and payment
      // details entered, for /admin/stats. No ids or contact details are kept.
      if (statsEvents.TYPES[eventName]) {
        const sp = d.params || {};
        const who = {uid: auth && auth.uid, email: auth && auth.token && auth.token.email, claims: auth && auth.token};
        const saved = await statsEvents.record(admin.firestore(), admin.firestore.FieldValue.serverTimestamp(), {
          name: eventName, eventId, listingId: Array.isArray(sp.content_ids) ? sp.content_ids[0] : "",
          valueCents: Number(sp.value) * 100, platform: "web", guest: !auth, tz: d.tz,
          internal: !!gate.testEventCode || statsEvents.isOurs(who, relayCfg)});
        if (saved === "error") logger.warn("capiRelay: stats event not saved", {eventName});
      }

      // 2026-11-15: TikTok Events API copy of the same browser event (same
      // event_id as the TikTok pixel). Same gate as Meta:
      // non-prod never reaches production; a Meta test code also keeps TikTok
      // out of production (routed to TikTok's Test Events only with a TikTok
      // code). Hashed email only, never phone.
      let ttSend = Promise.resolve("not-applicable");
      const tp = d.params || {};
      const ttTest = tiktok.cleanTikTokTestCode(d.ttTestEventCode);
      if (tiktok._internal.EVENT_MAP[eventName] && eventName !== "Purchase" &&
          (!gate.testEventCode || ttTest)) {
        const rr = request.rawRequest || {};
        const hh = rr.headers || {};
        ttSend = tiktok.sendTikTokEvent({
          tag: "capiRelay", name: eventName, eventId,
          contentId: Array.isArray(tp.content_ids) ? tp.content_ids[0] : "",
          value: tp.value, price: tp.price, quantity: tp.num_items,
          email: auth && auth.token && auth.token.email,
          ip: rr.ip || hh["x-forwarded-for"], userAgent: hh["user-agent"],
          ttp: d.ttp, ttclid: d.ttclid, url: d.sourceUrl, testEventCode: ttTest,
        });
      }
      // The web client sends InitiateCheckout here for TikTok only: Meta's
      // server copy comes from createPaymentIntent.
      if (d.ttOnly === true) {
        const st = await ttSend;
        return {ok: st === "sent", tiktok: st};
      }

      // Identity comes from the verified token, never the body.
      const ud = {};
      if (auth) {
        ud.external_id = hashExternalId(auth.uid);
        const em = hashEmail(auth.token && auth.token.email);
        if (em) ud.em = em;
        // ph: flag-gated, default off — see buildUserData().
        const cfg = await metaConfig();
        if (cfg.sendHashedPhone === true) {
          const ph = hashPhone(auth.token && auth.token.phone_number);
          if (ph) ud.ph = ph;
        }
      }
      if (d.fbp) ud.fbp = String(d.fbp).slice(0, 200);
      if (d.fbc) ud.fbc = String(d.fbc).slice(0, 200);
      const ip = request.rawRequest &&
        (request.rawRequest.ip ||
         (request.rawRequest.headers || {})["x-forwarded-for"]);
      if (ip) ud.client_ip_address = String(ip).split(",").pop().trim();
      const ua = request.rawRequest &&
        (request.rawRequest.headers || {})["user-agent"];
      if (ua) ud.client_user_agent = String(ua).slice(0, 300);

      const p = d.params || {};
      const custom = {};
      if (Array.isArray(p.content_ids)) {
        custom.content_ids = p.content_ids.slice(0, 20).map((x) => String(x).slice(0, 128));
      }
      if (p.content_type) custom.content_type = String(p.content_type).slice(0, 40);
      if (p.content_category) custom.content_category = String(p.content_category).slice(0, 60);
      if (p.source === "bingo" || p.source === "direct") custom.source = p.source;
      const val = Number(p.value);
      if (Number.isFinite(val) && val >= 0 && val <= CAPI_MAX_VALUE) {
        custom.value = Math.round(val * 100) / 100;
        custom.currency = "USD";
      }
      const numItems = Number(p.num_items);
      if (Number.isFinite(numItems) && numItems > 0 && numItems < 1000) {
        custom.num_items = Math.floor(numItems);
      }

      if (!Object.keys(ud).length) {
        // Meta rejects an event with no identifier at all (a guest with
        // cookies blocked and no forwarded IP). Nothing useful to send.
        await ttSend; // the TikTok copy may still have an identifier (_ttp)
        return {ok: false, skipped: "no-identifier"};
      }

      const evt = {
        event_name: eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: eventId,
        action_source: "website",
        user_data: ud,
        custom_data: custom,
      };
      if (d.sourceUrl) evt.event_source_url = String(d.sourceUrl).slice(0, 500);

      const res = await postEvents(token, [evt], gate.testEventCode);
      await ttSend; // never rejects
      if (!res.ok) {
        logger.error("capiRelay: Meta rejected the event", {
          eventName, eventId, status: res.status, body: res.body,
        });
        return {ok: false, status: res.status};
      }
      let received = null;
      try {
        received = JSON.parse(res.body).events_received;
      } catch (_e) { /* body is capped at 500 chars; the count is a bonus */ }
      logger.info("capiRelay: sent", {eventName, eventId, eventsReceived: received});
      return {ok: true};
    },
);


// ─────────────────────────────────────────────────────────────────────────
// Server-side InitiateCheckout — fired from createPaymentIntent, the one
// checkout function BOTH the website and the iOS app call (2026-11-14).
//
// Before this, InitiateCheckout's server copy came only from the browser
// relay, which the iOS shell deliberately skips (no pixel there), so app
// checkouts produced no InitiateCheckout at all.
//
// Dedup, by client:
//   - iOS app: no pixel, so nothing to dedupe against. event_id =
//     ic_<paymentIntentId>; a retry inside Stripe's 5-minute idempotency
//     bucket returns the same PaymentIntent, so the id is stable.
//   - web that sends icEventId (the id it gave the pixel): sent here with
//     that id, so Meta collapses the pixel + server pair. Such clients no
//     longer relay InitiateCheckout themselves.
//   - web WITHOUT icEventId (the client live before this change): skipped,
//     because that client still relays it through capiRelay with the pixel's
//     id. Sending a second copy here would double-count.
// ─────────────────────────────────────────────────────────────────────────

/**
 * Why createPaymentIntent must NOT send InitiateCheckout, or "".
 * @param {{platform: string, icEventId: string, optOut: boolean, livemode: boolean}} p
 * @return {string}
 */
function initiateCheckoutSkipReason(p) {
  const x = p || {};
  if (x.optOut) return "opted-out";
  if (x.livemode !== true) return "test-mode";
  if (x.platform !== "ios" && !x.icEventId) return "web-client-relays-it";
  return "";
}

/**
 * Pure builder for the server InitiateCheckout event.
 * @param {object} p
 * @return {object} CAPI event
 */
function buildInitiateCheckoutEvent(p) {
  const ev = {
    event_name: "InitiateCheckout",
    event_time: p.now || Math.floor(Date.now() / 1000),
    event_id: p.icEventId || ("ic_" + p.paymentIntentId),
    action_source: "website",
    event_source_url: "https://teeboxmarket.com/listing/" +
      encodeURIComponent(String(p.listingId)) + "/",
    user_data: p.userData,
    custom_data: {
      content_ids: [String(p.listingId)],
      content_type: "product",
      value: Math.round(Number(p.itemCents || 0)) / 100,
      currency: "USD",
      num_items: Math.max(1, Number(p.quantity || 1)),
      platform: p.platform || "web",
    },
  };
  return ev;
}

/**
 * Send InitiateCheckout for a PaymentIntent createPaymentIntent just made.
 * Never throws; resolves to a short status for logging. The caller must have
 * META_CAPI_TOKEN in its secrets.
 * @param {object} p
 * @param {object} p.authUser   decoded ID token (uid, email, custom claims)
 * @param {object} p.capi       lib/capiCarry capiFromRequest() output
 * @param {{id: string, livemode: boolean}} p.paymentIntent
 * @param {string} p.listingId
 * @param {number} p.itemCents  item total (price × qty), no shipping
 * @param {number} p.quantity
 * @return {Promise<string>}
 */
async function sendServerInitiateCheckout(p) {
  try {
    const c = p.capi || {};
    const skip = initiateCheckoutSkipReason({
      platform: c.capiPlatform, icEventId: c.capiIcEventId,
      optOut: c.capiOptOut, livemode: p.paymentIntent && p.paymentIntent.livemode,
    });
    if (skip) return "skipped:" + skip;
    let token = "";
    try {
      token = META_CAPI_TOKEN.value() || "";
    } catch (_e) {
      token = "";
    }
    if (!token) return "skipped:no-token";
    const cfg = await metaConfig();
    const au = p.authUser || {};
    const tl = require("./lib/testAccounts");
    const qaListing = !!p.listingId && await tl.isTestListingId(String(p.listingId), tl.adminCtx());
    const gate = metaGate.gateDecision({
      testListing: qaListing,
      nonProd: metaGate.isNonProdRuntime(),
      testEventCode: c.capiTestCode || cfg.testEventCode,
    });
    if (!gate.send) return "skipped:" + gate.reason;
    // 2026-12-17: the app has no browser relay, so its checkout start is kept
    // for /admin/stats here (the web's is kept by capiRelay).
    if (c.capiPlatform === "ios") {
      await statsEvents.record(admin.firestore(), admin.firestore.FieldValue.serverTimestamp(), {
        name: "InitiateCheckout", eventId: "ic_" + p.paymentIntent.id, listingId: p.listingId, valueCents: p.itemCents,
        platform: "ios", guest: !au.uid, internal: !!gate.testEventCode || statsEvents.isOurs({uid: au.uid, email: au.email, claims: au}, cfg)});
    }
    const ud = {};
    if (au.uid) ud.external_id = hashExternalId(au.uid);
    const em = hashEmail(au.email);
    if (em) ud.em = em;
    if (c.capiFbp) ud.fbp = c.capiFbp;
    if (c.capiFbc) ud.fbc = c.capiFbc;
    if (c.capiIp) ud.client_ip_address = c.capiIp;
    if (c.capiUa) ud.client_user_agent = c.capiUa;
    const ev = buildInitiateCheckoutEvent({
      paymentIntentId: p.paymentIntent.id, icEventId: c.capiIcEventId,
      listingId: p.listingId, itemCents: p.itemCents, quantity: p.quantity,
      platform: c.capiPlatform, userData: ud,
    });
    const res = await postEvents(token, [ev], gate.testEventCode);
    if (!res.ok) {
      logger.warn("capiInitiateCheckout: Meta rejected", {status: res.status, body: res.body});
      return "rejected:" + res.status;
    }
    logger.info("capiInitiateCheckout: sent", {eventId: ev.event_id, platform: c.capiPlatform, gate: gate.reason});
    return "sent";
  } catch (e) {
    logger.warn("capiInitiateCheckout: error", {err: e && e.message});
    return "error";
  }
}

module.exports._internal = {postEvents, postWithRetry, PURCHASE_SENDS, retryOptions: undefined, isProdSourceUrl, buildUserData, hashEmail, hashPhone, hashExternalId, PIXEL_ID, GRAPH_VERSION, CAPI_RELAY_EVENTS, CAPI_ANON_EVENTS, claimOnce, buildPurchaseEvent, purchaseSkipReason, purchaseValueDollars, initiateCheckoutSkipReason, buildInitiateCheckoutEvent, sendServerInitiateCheckout, META_CAPI_TOKEN};

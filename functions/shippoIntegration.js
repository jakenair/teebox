/**
 * functions/shippoIntegration.js
 * ─────────────────────────────────────────────────────────────────────────
 * Shippo shipping-label integration.
 *
 * Callable `createShippingLabel` is the seller-facing entry point. It:
 *   1. Validates the caller is the order's seller.
 *   2. Resolves the from-address from users/{sellerId}.shippingFrom
 *      (rejects with failed-precondition if unset).
 *   3. Resolves the to-address from orders/{orderId}.shippingAddress
 *      (Stripe AddressElement persisted by stripeWebhook).
 *   4. Posts to Shippo /shipments with async:false → gets rates[].
 *   5. Picks a rate (cheapest overall <70lb / cheapest UPS Ground >=70lb),
 *      re-rated fresh for the order's quoted box (shippingParcelKey); a
 *      higher-than-collected rate is still bought and logged
 *      (shippingLabelDeltas) — founder, 2026-11-21.
 *   6. Posts to Shippo /transactions with that rate → gets {label_url,
 *      tracking_number, label_file_type}.
 *   7. Writes labelUrl, trackingNumber, carrier, shippingLabelPurchasedAt
 *      to orders/{orderId} — onOrderLabelEmail (emailTriggers.js:332)
 *      then emails the buyer.
 *   8. Tags the order doc with shippingLabelEnv = "test" | "live" so we
 *      never confuse fake vs real labels in the dashboard.
 *
 * Production guard: refuses to call Shippo if the SHIPPO_API_KEY starts
 * with shippo_test_ AND we're running in the teebox-market prod project
 * (process.env.GCLOUD_PROJECT === "teebox-market"). This prevents the
 * foot-gun where a misconfigured prod env binds a test key — the seller
 * would get a fake "SHIPPO_TRANSIT" tracking number that USPS doesn't
 * recognize.
 *
 * Error contract:
 *   {ok: false, reason: "shippo-not-configured", message}    SHIPPO_API_KEY unset
 *   {ok: false, reason: "missing-from-address", message}      seller has no shippingFrom
 *   {ok: false, reason: "missing-to-address", message}        order has no shippingAddress
 *   {ok: false, reason: "test-key-in-prod", message}          guard tripped
 *   {ok: false, reason: "no-rates", message, details}         Shippo returned no rates
 *   {ok: false, reason: "label-purchase-failed", message, details}
 *                                                              transaction failed
 *   {ok: false, reason: "shippo-down", message}               Shippo 5xx / network error
 *   {ok: true, labelUrl, trackingNumber, carrier, rateAmount, env}
 *
 * Cost (Structure 2, founder ruling 2026-09-04): the label is prepaid by
 * the BUYER's shipping payment, which the platform retains at charge time
 * (application_fee_amount = fee + shipping in createPaymentIntent). The
 * seller pays nothing and confirms nothing — they just print. Shippo's
 * flat $0.05/label transaction fee stays platform-paid.
 */

const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {defineSecret} = require("firebase-functions/params");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");

// Declare the secret. Set via:
//   firebase functions:secrets:set SHIPPO_API_KEY
// Test value starts with shippo_test_; live with shippo_live_.
const SHIPPO_API_KEY = defineSecret("SHIPPO_API_KEY");
// Stripe key for updateCheckoutShipping (retrieving + re-pricing the
// checkout PaymentIntent); ops webhook for guard alerts. Same params as
// index.js — firebase-functions dedupes secret definitions by name.
// (Structure 1's seller-funded label recovery, which also used this key
// inside createShippingLabel, is retired — Structure 2, 2026-09-04.)
const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
const {OPS_ALERT_WEBHOOK} = require("./opsAlert");

// Parcels (2026-11-21, founder approval): clubs ship in one of three boxes
// the seller picks (single / partial / full), every other category keeps
// one box. A mis-declared parcel draws an uncapped carrier adjustment
// billed to us 30-60 days later, so the SAME parcel is used for the
// checkout quote and the label (orders keep shippingParcelKey).
// Definitions + the classifier live in lib/shippingParcels.js.
const SP = require("./lib/shippingParcels");
const {sendEmail, RESEND_API_KEY} = require("./lib/email");

// ─── Structure 2 (buyer-paid shipping) — flat tiers + live-rate categories ──
// Founder ruling 2026-09-04: buyer pays shipping (Mercari model). HYBRID
// pricing — flat tiers for soft/small/medium (shown upfront on the listing),
// live carrier rate for oversize (clubs, bags) where cross-country variance is
// too wide to flatten. Flat cents set to cover a worst-case (long-haul) label
// from real Shippo quotes; platform absorbs rare overage. A category ABSENT
// from this map (clubs, bags) => live rate via Shippo.
const FLAT_SHIPPING_CENTS = {
  apparel: 1000,      // $10  (real long-haul ~$8.76)
  headcovers: 1000,   // $10
  accessories: 1200,  // $12
  balls: 1400,        // $14  (founder 2026-12-24 night: $12 lost money to the West Coast, label $12.32)
  shoes: 1400,        // $14
  shafts: 1200,       // $12  (founder 2026-12-24 night: $10 lost money to the West Coast, label $10.39)
  // clubs, bags → flat by box, flatShippingCentsFor below (2026-12-21)
};

// 2026-12-21 (founder ruling): clubs and bags also ship at one flat price,
// shown on the listing before checkout, so the buyer never sees shipping go
// up at the address step. TeeBox pays any label that costs more; every
// label is logged in shippingLabelDeltas with its overage.
const CLUB_FLAT_CENTS = {
  // 2026-12-24 (founder): 900 -> 1300 and 1000 -> 1400. Two club orders in a
  // row cost more to label (UPS $11.54, $12.73) than the buyer paid.
  // 2026-12-24 night (founder): priced to cover the farthest city tested
  // (Bay Golf, Blake, Pin High -> six cities): 48" club box $14, wood box $16.
  short: 1300, // 42 x 4 x 4 club box: one putter, iron or wedge up to 39"
  short48: 1400, // 48 x 4 x 4 club box
  long: 1600, // one driver, fairway wood, hybrid or mallet putter (wood box)
  // Sets and bags are NOT flat any more (same ruling): they are priced from
  // the buyer's address by lib/shippingPrice.js, and these are the minimums.
  bundle: 1500, // 2-3 clubs (48 x 8 x 8 box)
  partial: 1500, // 4-7 clubs
  full: 2500, // 8+ clubs
};
const BAG_FLAT_CENTS = 3500;
const SPRICE = require("./lib/shippingPrice");
const {computeFees} = require("./lib/fees");

/**
 * The flat shipping price for a listing, in cents, or null for a live rate.
 * Clubs are priced by the box the label will use (lib/shippingParcels.js).
 * @param {Object} listing {cat, specCategory, specs, title, desc}
 * @return {number|null}
 */
function flatShippingCentsFor(listing) {
  const cat = String((listing && listing.cat) || "").toLowerCase();
  if (Number.isFinite(FLAT_SHIPPING_CENTS[cat])) return FLAT_SHIPPING_CENTS[cat];
  if (cat !== "clubs") return null; // bags: live rate by address
  const key = SP.parcelForListing(listing).key;
  // One club: priced by its box. A mallet putter (specs.headStyle "Mallet",
  // or no head style given) ships in the wood box, so it pays $14 (founder
  // 2026-12-21); blade and mid-mallet putters ship in the club box.
  if (key === "clubs:wood48") return CLUB_FLAT_CENTS.long;
  if (key === "clubs:iron42") return CLUB_FLAT_CENTS.short;
  if (key === "clubs:iron48") return CLUB_FLAT_CENTS.short48;
  return null; // 2-3 clubs, partial and full sets, unknown boxes: live rate by address
}

/**
 * The least a buyer pays to ship a listing, before protection: its flat
 * price, or for an address-priced box (sets, bags) the old flat price.
 * @param {Object} listing
 * @return {number} cents (0 when the box has no minimum)
 */
function flatMinimumCentsFor(listing) {
  const flat = flatShippingCentsFor(listing);
  if (Number.isFinite(flat)) return flat;
  const cat = String((listing && listing.cat) || "").toLowerCase();
  if (cat === "bags") return BAG_FLAT_CENTS;
  if (cat !== "clubs") return 0;
  const key = SP.parcelForListing(listing).key;
  if (key === SP.PARTIAL_KEY || key === "clubs:partial") return CLUB_FLAT_CENTS.partial;
  if (key === "clubs:full") return CLUB_FLAT_CENTS.full;
  if (key === "clubs:single") return CLUB_FLAT_CENTS.bundle;
  return 0;
}

// Alaska, Hawaii, Puerto Rico and the other territories, and military mail:
// never tested at a flat price, so every box is priced from the address.
const REMOTE_STATES = new Set(["AK", "HI", "PR", "VI", "GU", "AS", "MP", "AA", "AE", "AP"]);
function isRemoteDestination(toAddr) {
  const a = toAddr || {};
  if (REMOTE_STATES.has(String(a.state || "").trim().toUpperCase())) return true;
  if (/^(APO|FPO|DPO)$/i.test(String(a.city || "").trim())) return true;
  const z = parseInt(String(a.zip || "").replace(/\D/g, "").slice(0, 3), 10);
  if (!Number.isFinite(z)) return false;
  return (z >= 6 && z <= 9) || (z >= 90 && z <= 98) || z === 340 || (z >= 962 && z <= 969) || (z >= 995 && z <= 999);
}

// Returns {cents, method:'flat'|'live', carrier, service, parcelKey} or
// {error}. Flat categories are resolved with zero Shippo calls; live
// categories rate-shop with pickRate (cheapest overall <70lb). The parcel
// (dims AND weight) comes from the listing: clubs by box type.
// `cents` is the carrier rate only; protection is added by the caller.
async function quoteShippingCents(apiKey, listing, fromAddress, toAddress, cfg, forceLive = false) {
  const {key: parcelKey, parcel} = SP.parcelForListing(listing);
  const flat = flatShippingCentsFor(listing);
  if (Number.isFinite(flat) && !forceLive) {
    return {cents: flat, method: "flat", carrier: null, service: null, parcelKey};
  }
  const shipmentRes = await shippoFetch(apiKey, "/shipments/", {
    address_from: shippoAddress(fromAddress),
    address_to: shippoAddress(toAddress),
    parcels: [parcel],
    async: false,
  });
  if (shipmentRes.networkErr || !shipmentRes.ok ||
      !shipmentRes.body || !Array.isArray(shipmentRes.body.rates)) {
    return {error: "rate-unavailable"};
  }
  const rate = pickRate(SP.filterCarriers(shipmentRes.body.rates, cfg), Number(parcel.weight));
  if (!rate) return {error: "no-rate"};
  if (SP.isHighSingleQuote(parcelKey, Math.round(Number(rate.amount) * 100))) {
    logger.warn("single-club shipping quote over $18", {listingId: (listing && listing.id) || null,
      parcelKey, carrier: rate.provider || null, service: (rate.servicelevel && rate.servicelevel.name) || null,
      cents: Math.round(Number(rate.amount) * 100), fromZip: String((fromAddress && fromAddress.zip) || "").slice(0, 3),
      toZip: String((toAddress && toAddress.zip) || "").slice(0, 3)});
  }
  return {
    cents: Math.round(Number(rate.amount) * 100),
    method: "live",
    carrier: rate.provider || null,
    service: (rate.servicelevel && rate.servicelevel.name) || null,
    estimatedDays: Number.isFinite(Number(rate.estimated_days)) ? Number(rate.estimated_days) : null,
    parcelKey,
  };
}

const USER_CALLABLE = {
  region: "us-central1",
  memory: "256MiB",
  timeoutSeconds: 60, // bumped from 30 — Shippo rate-shop can take ~5-10s
  concurrency: 40,
  maxInstances: 20,
};

// ─── Constants ────────────────────────────────────────────────────────
const SHIPPO_BASE = "https://api.goshippo.com";
// Default parcel: 12 × 8 × 4 inches, 2 lb (unknown category).
const DEFAULT_PARCEL = SP.parcelForKey("default");
// Heavy threshold — above this, default carrier picker prefers UPS Ground
// because USPS Priority Mail caps at 70lb and gets expensive past 50lb.
const HEAVY_LB = 70;
const PROD_PROJECT_ID = "teebox-market";
// Carriers that print a label from a QR code at the counter.
const QR_CARRIERS = ["USPS"];
const QR_MAX_EXTRA_CENTS = 100;

// ─── HTTP helpers ─────────────────────────────────────────────────────

// Tiny fetch wrapper that returns {ok, status, body, networkErr}. We
// avoid throwing on non-2xx so the caller can decide whether to retry.
// Node 22 native fetch is used (no extra dependency).
async function shippoFetch(apiKey, path, body) {
  const url = `${SHIPPO_BASE}${path}`;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `ShippoToken ${apiKey}`,
        "Content-Type": "application/json",
        // Per Shippo docs — pin the API version so we don't get
        // surprised by a backwards-incompatible change.
        "Shippo-API-Version": "2018-02-08",
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    // DNS / connection / TLS errors → treat as Shippo-down so the
    // caller surfaces a friendly retry message.
    return {networkErr: err.message || String(err)};
  }
  let parsed = null;
  try {
    parsed = await res.json();
  } catch (_e) {
    // Empty / non-JSON body — keep going with `null`. Some 5xx return
    // an HTML page; that's fine, we'll surface `status`.
  }
  return {ok: res.ok, status: res.status, body: parsed};
}

// ─── Rate picker ──────────────────────────────────────────────────────
// Build the ordered list of rates we are willing to buy, cheapest-first
// and at most one service level per carrier:
//   parcel weight <  HEAVY_LB → cheapest rate across carriers leads
//   parcel weight >= HEAVY_LB → cheapest UPS Ground leads
//                               (servicelevel.token contains "ups_ground"),
//                               remaining carriers stay behind it
// The caller walks this list, so a carrier that quotes but cannot sell
// (see isCarrierSetupError) costs one retry instead of the whole print.
// Returns [] if there are no usable rates at all.
function pickRateCandidates(rates, parcelWeightLb) {
  if (!Array.isArray(rates) || rates.length === 0) return [];
  const sortable = rates
      .filter((r) => r && r.amount && r.object_id)
      .map((r) => ({...r, _amt: Number(r.amount)}))
      .sort((a, b) => a._amt - b._amt);
  if (sortable.length === 0) return [];

  // One candidate per carrier — the cheapest service level from each.
  // Trying a second service level from a carrier that just refused to sell
  // us a label is wasted latency; a different carrier is the useful retry.
  const byProvider = [];
  const seen = new Set();
  for (const r of sortable) {
    const key = String(r.provider || "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    byProvider.push(r);
  }

  // Cheapest usable rate across carriers (founder ruling 2026-08-25).
  // The old sub-70lb branch preferred the cheapest USPS rate regardless of
  // price — fine for small parcels where USPS wins anyway, but USPS
  // dimensional pricing made it buy a $115–172 Ground Advantage label for
  // a 38x14x12 stand bag where UPS quotes $42–58, and a $17–23 label for
  // the 48" club tube where UPS quotes $13–15. Under seller-funded labels
  // that difference lands on the seller for a choice they didn't make.
  //
  // Heavy parcels still lead with UPS Ground (USPS Priority caps at 70lb
  // and gets expensive past 50lb), but it is now the FIRST candidate rather
  // than the only one, so an unregistered UPS account degrades to the next
  // carrier instead of failing the print outright.
  const heavy = Number(parcelWeightLb) >= HEAVY_LB;
  if (heavy) {
    const idx = byProvider.findIndex((r) => {
      const tok = (r.servicelevel && r.servicelevel.token) || "";
      return /ups.*ground/i.test(tok);
    });
    if (idx > 0) {
      const [upsGround] = byProvider.splice(idx, 1);
      byProvider.unshift(upsGround);
    } else if (idx === -1) {
      // No UPS Ground candidate: the cheapest UPS service level we do have
      // is still the better heavy-parcel bet than dimensional-priced USPS.
      const upsIdx = byProvider.findIndex(
          (r) => /ups/i.test(String(r.provider || "")));
      if (upsIdx > 0) {
        const [ups] = byProvider.splice(upsIdx, 1);
        byProvider.unshift(ups);
      }
    }
  }
  return byProvider;
}

// Back-compat single pick — the checkout quote path only needs a price,
// not a purchasable carrier, so it keeps taking the best candidate.
function pickRate(rates, parcelWeightLb) {
  return pickRateCandidates(rates, parcelWeightLb)[0] || null;
}

const CARRIER_SETUP_CODE_RE =
  /registration|carrier_?account|not_?enabled|unauthorized/i;
const CARRIER_SETUP_TEXT_RE = new RegExp([
  "not yet registered",
  "not registered",
  "registration",
  "activate account",
  "carrier account",
  "account is not",
  "not enabled",
  "no account",
  "invalid credentials",
  "out of service area",
].join("|"), "i");

// Did Shippo refuse because OUR account can't sell this carrier (rather
// than anything wrong with the shipment)? Shippo quotes carriers from its
// master accounts but rejects the transaction unless the carrier has been
// activated in the dashboard — the 2026-09-28 ups_registration_error.
// These are our-side configuration failures: retrying the same carrier
// never helps, a different carrier usually does.
function isCarrierSetupError(messages) {
  const arr = Array.isArray(messages) ? messages : [];
  return arr.some((m) => {
    const code = String((m && m.code) || "");
    const text = String((m && m.text) || "");
    const flat = text.replace(/\s+/g, " ");
    return CARRIER_SETUP_CODE_RE.test(code) || CARRIER_SETUP_TEXT_RE.test(flat);
  });
}

// ─── Address normalizer ──────────────────────────────────────────────
// Shippo wants {name, street1, street2?, city, state, zip, country, phone?,
// email?}. Our internal shape (from Stripe AddressElement) is
// {name, address: {line1, line2, city, state, postal_code, country}}.
// We accept either shape.
// Shippo validates some optional address attributes as "present but empty"
// rather than ignoring them: USPS rejected a transaction on 2026-09-29 with
// `Attribute "address_from.email" must not be empty` because normalizeAddress
// emits email:"" when the stored address has no email. Rates still came back,
// so the shipment call never surfaced it — only the purchase did. Strip the
// blank optionals on the way out instead of teaching every caller about it.
const OPTIONAL_ADDRESS_KEYS = ["email", "phone", "street2", "company"];
function shippoAddress(addr) {
  if (!addr || typeof addr !== "object") return addr;
  const out = {...addr};
  for (const k of OPTIONAL_ADDRESS_KEYS) {
    if (typeof out[k] === "string" && out[k].trim() === "") delete out[k];
  }
  return out;
}

function normalizeAddress(addr) {
  if (!addr || typeof addr !== "object") return null;
  // Already-Shippo shape
  if (addr.street1) return addr;
  // Stripe shape
  if (addr.address) {
    return {
      name: addr.name || "",
      street1: addr.address.line1 || "",
      street2: addr.address.line2 || "",
      city: addr.address.city || "",
      state: addr.address.state || "",
      zip: addr.address.postal_code || "",
      country: addr.address.country || "US",
      phone: addr.phone || "",
      email: addr.email || "",
    };
  }
  // Flat shape sometimes used in users/{uid}.shippingFrom
  return {
    name: addr.name || "",
    street1: addr.line1 || addr.street1 || "",
    street2: addr.line2 || addr.street2 || "",
    city: addr.city || "",
    state: addr.state || "",
    zip: addr.postal_code || addr.zip || "",
    country: addr.country || "US",
    phone: addr.phone || "",
    email: addr.email || "",
  };
}

function addressIsComplete(a) {
  return !!(a && a.street1 && a.city && a.state && a.zip);
}

// ─── Label delta (quoted vs actual) ──────────────────────────────────
// quoted = what the buyer paid for the shipping line (carrier rate +
// protection); actual = the label we bought (Shippo folds the insurance
// fee into the rate amount). One doc per order; written on every label so
// the collection doubles as a quote-accuracy log.
function labelDeltaDoc({orderId, order, rate, parcelKey, env, carrier}) {
  const quotedCents = Math.round(Number(order.shippingCents) || 0);
  const actualCents = Math.round(Number(rate.amount || 0) * 100);
  const delta = actualCents - quotedCents;
  // 2026-12-24: what TeeBox keeps on the order once the label is bought (seller
  // fee + buyer shipping - label - Shippo's label fee - the payment fee). The
  // label amount already includes protection. Card rate unless the order
  // records a pay-later method; null when the order has no item/fee split.
  const itemC = Number(order.itemCents); const feeC = Number(order.platformFeeCents);
  const payLater = /klarna|affirm|afterpay/i.test(String(order.paymentMethodType || ""));
  const netCents = Number.isFinite(itemC) && itemC > 0 && Number.isFinite(feeC) ?
    require("./lib/shippingPrice").netCents({itemCents: itemC, shippingCents: quotedCents, feeCents: feeC, labelCents: actualCents,
      ...(payLater ? {} : {rateBps: 290, fixedCents: 30})}) : null;
  return {
    netCents,
    // 2026-12-21: what TeeBox paid over the buyer's shipping (0 when the
    // label cost less), so /admin/stats can total it by week.
    overageCents: Math.max(0, delta),
    flatCents: order.shippingMethod === "flat" && Number.isFinite(Number(order.shippingCarrierCents)) ?
      Math.round(Number(order.shippingCarrierCents)) : null,
    orderId,
    sellerId: order.sellerId || null,
    listingId: order.listingId || null,
    shippingMethod: order.shippingMethod || "legacy",
    parcelKey: parcelKey || null,
    quotedCents,
    quotedCarrierCents: Number.isFinite(Number(order.shippingCarrierCents)) ?
      Math.round(Number(order.shippingCarrierCents)) : null,
    protectionCents: Math.round(Number(order.shippingProtectionCents) || 0),
    actualCents,
    deltaCents: delta,
    carrier: carrier || null,
    service: (rate.servicelevel && rate.servicelevel.token) || null,
    env,
  };
}

async function recordLabelDelta(db, args) {
  const doc = labelDeltaDoc(args);
  await db.collection("shippingLabelDeltas").doc(args.orderId).set({
    ...doc, createdAt: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});
  const cfg = await SP.getShippingConfig(db);
  // 2026-12-24: also alert on ANY order that nets TeeBox under $0, not only a
  // label $5 over what the buyer paid.
  const lost = Number.isFinite(doc.netCents) && doc.netCents < 0;
  if (doc.deltaCents <= cfg.labelDeltaAlertCents && !lost) return {doc, emailed: false};
  const usd = (c) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toFixed(2)}`;
  const lines = [
    ...(lost ? [`TeeBox LOSES ${usd(-doc.netCents)} on this order after the label and the payment fee.`] : []),
    `Order ${doc.orderId}: the label cost ${usd(doc.actualCents)}; the buyer paid ${usd(doc.quotedCents)} for shipping` +
      (doc.protectionCents ? ` (incl. ${usd(doc.protectionCents)} protection)` : "") + `.`,
    `Difference: ${usd(doc.deltaCents)} (TeeBox's Shippo account pays it; nothing was taken from the seller).`,
    `Box: ${SP.boxName(doc.parcelKey)} (${doc.parcelKey || "unknown"}). Carrier: ${doc.carrier || "?"} ${doc.service || ""}. Mode: ${doc.env}.`,
    `Seller: ${doc.sellerId || "?"}. Listing: ${doc.listingId || "?"}.`,
  ];
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;"}[ch]));
  await sendEmail({
    to: cfg.opsEmail,
    subject: lost ? `Order nets ${usd(doc.netCents)}: label ${usd(doc.actualCents)}, buyer paid ${usd(doc.quotedCents)}` :
      `Label ${usd(doc.deltaCents)} over buyer shipping`,
    text: lines.join("\n"),
    html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#14301a">${lines.map((l) => `<p style="margin:0 0 10px">${esc(l)}</p>`).join("")}</div>`,
    category: "transactional",
    template: "LabelDeltaAlert",
    idempotencyKey: `label-delta-${doc.orderId}`,
  });
  return {doc, emailed: true};
}

// ─── Main callable ────────────────────────────────────────────────────

exports.createShippingLabel = onCall(
    // STRIPE_SECRET_KEY dropped from this binding with Structure 1's
    // payout-deduction retirement — the label flow makes no Stripe calls.
    {...USER_CALLABLE, secrets: [SHIPPO_API_KEY, OPS_ALERT_WEBHOOK, RESEND_API_KEY]},
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Sign in required.");
      }
      const uid = request.auth.uid;
      const data = request.data || {};
      const {orderId} = data;
      // No client parcel override any more (2026-11-21): the label must
      // use the box the buyer was quoted for, and the client never sent
      // one. A seller-measured box is a later, server-validated step.
      const overrides = {
        fromAddress: data.fromAddress || null,
        toAddress: data.toAddress || null,
      };

      if (!orderId) {
        throw new HttpsError("invalid-argument", "orderId required.");
      }

      const db = admin.firestore();
      const orderRef = db.collection("orders").doc(orderId);
      const orderSnap = await orderRef.get();
      if (!orderSnap.exists) {
        throw new HttpsError("not-found", "Order not found.");
      }
      const order = orderSnap.data() || {};

      // Permission gate — seller-of-record only.
      if (order.sellerId !== uid) {
        throw new HttpsError(
            "permission-denied",
            "Only the seller of record can create a label.");
      }

      // Idempotency — if a label already exists, return it instead of
      // re-buying. Sellers double-clicking the button shouldn't drop
      // $0.05 + $8 every retry.
      if (order.labelUrl) {
        return {
          ok: true,
          labelUrl: order.labelUrl,
          trackingNumber: order.trackingNumber || null,
          carrier: order.carrier || null,
          env: order.shippingLabelEnv || null,
          qrUrl: order.labelQrUrl || null,
          cached: true,
        };
      }

      // Secret presence check.
      const apiKey = (() => {
        try {
          return SHIPPO_API_KEY.value();
        } catch (_) {
          return "";
        }
      })();
      if (!apiKey) {
        logger.info(
            "createShippingLabel: SHIPPO_API_KEY not set", {orderId});
        return {
          ok: false,
          reason: "shippo-not-configured",
          message: "Shipping labels aren't configured yet. " +
              "Purchase postage with any carrier and mark the order shipped " +
              "from your dashboard with the tracking number.",
        };
      }

      // Production guard — refuse test keys in prod project.
      const isTestKey = apiKey.startsWith("shippo_test_");
      const isProdProject = process.env.GCLOUD_PROJECT === PROD_PROJECT_ID;
      if (isTestKey && isProdProject) {
        logger.error(
            "createShippingLabel: test SHIPPO key in prod project — refusing",
            {orderId});
        return {
          ok: false,
          reason: "test-key-in-prod",
          message: "Shipping labels are temporarily unavailable " +
              "while we finish a configuration step. Please retry shortly.",
        };
      }
      const env = isTestKey ? "test" : "live";

      // ─── Resolve from-address ─────────────────────────────────────
      let fromAddress = normalizeAddress(overrides.fromAddress);
      if (!fromAddress) {
        const sellerSnap = await db.collection("users").doc(uid).get();
        const seller = sellerSnap.exists ? sellerSnap.data() : {};
        fromAddress = normalizeAddress(seller.shippingFrom);
        // We don't fall back to a HQ iPostal — the founder's intent is
        // that sellers must explicitly set their ship-from before
        // buying labels, so the return-address on the label reflects
        // who's actually mailing the package.
        if (!fromAddress) {
          return {
            ok: false,
            reason: "missing-from-address",
            message: "Set your ship-from address in Account → Settings → " +
                "Shipping before generating a label.",
          };
        }
        // Stamp the seller's name on top of the address if missing.
        if (!fromAddress.name) {
          fromAddress.name = seller.displayName || "TeeBox seller";
        }
      }
      if (!addressIsComplete(fromAddress)) {
        return {
          ok: false,
          reason: "missing-from-address",
          message: "Your ship-from address is incomplete. Please add " +
              "street, city, state, and ZIP in Account → Settings → Shipping.",
        };
      }

      // The carrier uses address_from.email to reach the SHIPPER about the
      // parcel, and USPS refuses to sell a label without one. Fill it from
      // the seller's own account so the notifications reach the person who
      // actually has the package; support@ is only a last resort so a label
      // is never blocked on a profile gap.
      if (!fromAddress.email) {
        let sellerEmail = "";
        try {
          const sSnap = await db.collection("users").doc(uid).get();
          sellerEmail = (sSnap.exists && sSnap.data().email) || "";
        } catch (e) {
          logger.warn("createShippingLabel: seller email lookup failed",
              {orderId, err: e.message});
        }
        if (!sellerEmail) {
          try {
            sellerEmail = (await admin.auth().getUser(uid)).email || "";
          } catch (e) {
            logger.warn("createShippingLabel: auth email lookup failed",
                {orderId, err: e.message});
          }
        }
        fromAddress.email = sellerEmail || "support@teeboxmarket.com";
      }

      // ─── Resolve to-address ────────────────────────────────────────
      let toAddress = normalizeAddress(overrides.toAddress);
      if (!toAddress) {
        toAddress = normalizeAddress(
            order.shippingAddress || order.shipping || null);
      }
      if (!toAddress || !addressIsComplete(toAddress)) {
        return {
          ok: false,
          reason: "missing-to-address",
          message: "This order doesn't have a complete shipping address. " +
              "Contact the buyer through messages to confirm before shipping.",
        };
      }

      // ─── Parcel: the box the buyer was quoted for ─────────────────
      // Orders since 2026-11-21 carry shippingParcelKey from checkout.
      // Older orders: derive it from the listing (clubs by box type); a
      // deleted listing falls back to DEFAULT_PARCEL as before.
      let parcelKey = order.shippingParcelKey || null;
      let parcel = parcelKey ? SP.parcelForKey(parcelKey) : null;
      if (!parcel) {
        try {
          if (order.listingId) {
            const lSnap = await require("./lib/listingVault").get(db, String(order.listingId));
            if (lSnap.exists) {
              ({key: parcelKey, parcel} = SP.parcelForListing(lSnap.data()));
            }
          }
        } catch (e) {
          logger.warn("createShippingLabel: listing lookup failed " +
              "(using default parcel)", {orderId, err: e.message});
        }
      }
      if (!parcel) {
        parcelKey = "default";
        parcel = DEFAULT_PARCEL;
      }

      // Shipping protection: insure at the item price when the buyer paid
      // for it at checkout (protectionCents > 0 on the order).
      const insurance = Number(order.shippingProtectionCents) > 0 ?
        SP.shippoInsurance(order.insuredValueCents || order.itemCents) : null;

      // ─── Step 1: Fresh rates for that parcel ───────────────────────
      // A checkout rate isn't guaranteed for 1-3 days (Shippo support,
      // 2026-11-21), so the label is always re-rated here.
      const shipmentBody = {
        address_from: shippoAddress(fromAddress),
        address_to: shippoAddress(toAddress),
        parcels: [parcel],
        ...(insurance ? {extra: {insurance}} : {}),
        async: false,
      };
      let shipmentRes = await shippoFetch(
          apiKey, "/shipments/", shipmentBody);

      if (shipmentRes.networkErr) {
        logger.error(
            "createShippingLabel: shipment network error",
            {orderId, err: shipmentRes.networkErr});
        return {
          ok: false,
          reason: "shippo-down",
          message: "Shipping rate lookup failed — please retry in a few minutes.",
        };
      }
      if (!shipmentRes.ok) {
        // 4xx → permanent error (bad address, etc.). 5xx → transient.
        const transient = shipmentRes.status >= 500;
        logger.warn(
            `createShippingLabel: Shippo /shipments ${shipmentRes.status}`,
            {orderId, body: shipmentRes.body});
        return {
          ok: false,
          reason: transient ? "shippo-down" : "no-rates",
          message: transient ?
            "Shipping rate lookup failed — please retry in a few minutes." :
            "We couldn't find any shipping rates for this address. " +
              "Double-check the buyer's address and try again.",
          details: shipmentRes.body || null,
        };
      }

      const rates = (shipmentRes.body && shipmentRes.body.rates) || [];
      if (!rates.length) {
        // Shippo may include messages[] with carrier-specific reasons
        // (e.g. "USPS: ZIP not deliverable"). Surface them so the seller
        // can act.
        const msgs = (shipmentRes.body && shipmentRes.body.messages) || [];
        logger.warn(
            "createShippingLabel: 0 rates from Shippo",
            {orderId, msgs});
        return {
          ok: false,
          reason: "no-rates",
          message: "We couldn't find any shipping rates for this address. " +
              (msgs.length ?
                  `${msgs[0].text || ""} ` :
                  "") +
              "Double-check the buyer's address and try again.",
          details: msgs,
        };
      }

      // ─── Step 2: Pick candidate rates (cheapest-first, one per carrier)
      // r280: buying only the single cheapest rate was a single point of
      // failure. Shippo happily QUOTES carriers whose account isn't
      // registered on ours and rejects only at purchase time. 2026-09-28,
      // order pi_3UJgPjACdHwBgjjd00MBEQel: UPS Ground Saver $6.73 undercut
      // USPS Ground Advantage $6.80 by seven cents, got picked, and the
      // transaction came back ups_registration_error — the seller saw
      // "check your Shippo balance" and never got a label, with a working
      // USPS rate sitting one slot down the list. So we now walk an ordered
      // candidate list and fall through to the next CARRIER whenever a
      // purchase fails for a carrier-setup reason.
      const parcelWeightLb = Number(parcel.weight || 0);
      // Same purchasable-carrier list the checkout quote used.
      const shipCfg = await SP.getShippingConfig(db);
      let candidates = pickRateCandidates(SP.filterCarriers(rates, shipCfg), parcelWeightLb);

      // No-printer label (2026-11-23): the seller shows a QR code and the
      // carrier prints the label. Asking for one drops the carriers that
      // can't do it, so it is used only when it doesn't cost more than
      // qrMaxExtraCents over the ordinary cheapest rate; otherwise the
      // seller gets the ordinary PDF and is told why.
      let qrUsed = false;
      let qrNote = null;
      if (data.qr === true && candidates.length) {
        const qrRes = await shippoFetch(apiKey, "/shipments/", {...shipmentBody,
          extra: {...(shipmentBody.extra || {}), qr_code_requested: true}});
        const qrRates = (qrRes.ok && qrRes.body && qrRes.body.rates) || [];
        const qrCands = pickRateCandidates(SP.filterCarriers(qrRates, shipCfg), parcelWeightLb)
            .filter((r) => QR_CARRIERS.includes(String(r.provider || "").toUpperCase()));
        const extra = qrCands.length ?
          Math.round((Number(qrCands[0].amount) - Number(candidates[0].amount)) * 100) : Infinity;
        if (extra <= QR_MAX_EXTRA_CENTS) {
          candidates = qrCands;
          shipmentRes = qrRes;
          qrUsed = true;
        } else {
          qrNote = "A no-printer label isn't available for this package. Here is the PDF label instead.";
        }
      }
      if (!candidates.length) {
        logger.warn(
            "createShippingLabel: pickRateCandidates returned nothing",
            {orderId, rateCount: rates.length});
        return {
          ok: false,
          reason: "no-rates",
          message: "No usable shipping rate was returned. " +
              "Contact support if this persists.",
          details: rates.slice(0, 5),
        };
      }

      // Structure 2 (founder ruling 2026-09-04): the label is prepaid by
      // the shipping the buyer paid at checkout (retained by the platform
      // via application_fee_amount); nothing is deducted from the seller.
      // 2026-11-21 (founder): never block the order on a price change.
      // Buy the cheapest valid rate even when it costs more than the buyer
      // paid; the difference is logged (shippingLabelDeltas) and emailed
      // when over the alert threshold. The old label-exceeds-collected
      // refusal is retired.

      // ─── Step 3: Buy label (fall through carriers on setup errors) ─
      // Bounded so a broadly misconfigured Shippo account can't turn one
      // click into ten upstream calls. A failed transaction buys nothing,
      // so retrying a different carrier costs only latency.
      const MAX_LABEL_ATTEMPTS = 4;
      const attempts = candidates.slice(0, MAX_LABEL_ATTEMPTS);
      let rate = null;
      let txn = null;
      const setupFailures = [];
      let lastFailure = null;

      for (const candidate of attempts) {
        const txnRes = await shippoFetch(apiKey, "/transactions/", {
          rate: candidate.object_id,
          label_file_type: "PDF",
          async: false,
        });

        if (txnRes.networkErr) {
          logger.error(
              "createShippingLabel: txn network error",
              {orderId, provider: candidate.provider,
                err: txnRes.networkErr});
          return {
            ok: false,
            reason: "shippo-down",
            message: "Shipping label purchase failed — " +
                "please retry in a few minutes.",
          };
        }

        const body = txnRes.body || null;
        const bodyMsgs = (body && body.messages) || [];

        if (!txnRes.ok || !body) {
          // 4xx → permanent for THIS rate; 5xx → transient for the whole
          // request, so stop rather than burn the other carriers.
          logger.warn(
              `createShippingLabel: Shippo /transactions ${txnRes.status}`,
              {orderId, provider: candidate.provider, body});
          if (txnRes.status >= 500) {
            return {
              ok: false,
              reason: "shippo-down",
              message: "Shipping label purchase failed — " +
                  "please retry in a few minutes.",
            };
          }
          if (isCarrierSetupError(bodyMsgs)) {
            setupFailures.push({
              provider: candidate.provider || "unknown",
              text: (bodyMsgs[0] && bodyMsgs[0].text) || "",
            });
            continue;
          }
          return {
            ok: false,
            reason: "label-purchase-failed",
            message: (bodyMsgs[0] && bodyMsgs[0].text) ||
                "Shipping label purchase failed. " +
                "Check your Shippo account funding and try again.",
            details: body,
          };
        }

        // Shippo returns status: "SUCCESS" | "ERROR" | "QUEUED". With
        // async:false we should get SUCCESS or ERROR.
        if (body.status === "ERROR" || !body.label_url) {
          const firstText = (bodyMsgs[0] && bodyMsgs[0].text) || "";
          if (isCarrierSetupError(bodyMsgs)) {
            // The carrier quoted us but our account can't buy from it.
            logger.warn(
                "createShippingLabel: carrier not purchasable — " +
                "trying next carrier",
                {orderId, provider: candidate.provider,
                  messages: bodyMsgs});
            setupFailures.push({
              provider: candidate.provider || "unknown",
              text: firstText,
            });
            continue;
          }
          logger.warn(
              "createShippingLabel: txn ERROR",
              {orderId, provider: candidate.provider, messages: bodyMsgs});
          lastFailure = {
            ok: false,
            reason: "label-purchase-failed",
            message: firstText || "Label purchase failed.",
            details: bodyMsgs || null,
          };
          break;
        }

        rate = candidate;
        txn = body;
        break;
      }

      if (!txn || !rate) {
        // A concrete carrier error (bad field, funding, address) is more
        // actionable than "no carrier is registered", so it wins even when
        // an earlier candidate failed on setup. Getting this backwards on
        // 2026-09-29 hid USPS's real complaint behind the UPS message.
        if (lastFailure) return lastFailure;
        if (setupFailures.length) {
          // Every carrier we tried quoted us but refuses to sell. This is
          // OUR configuration, not the seller's problem and not something
          // a retry fixes — page ops and say so plainly.
          const list = setupFailures
              .map((f) => f.provider)
              .join(", ");
          const {opsAlert} = require("./opsAlert");
          await opsAlert("error",
              `Shippo carrier not registered (${list}) — label purchase ` +
              `failed on order ${orderId}. Activate the carrier at ` +
              `https://apps.goshippo.com/settings/carriers. ` +
              `First message: ${setupFailures[0].text || "(none)"}`);
          return {
            ok: false,
            reason: "carrier-not-registered",
            message: "Label printing is temporarily unavailable on our " +
                "side — we've been alerted and are fixing it. Buy postage " +
                "from any carrier and mark the order shipped; you won't be " +
                "charged twice.",
            details: setupFailures,
          };
        }
        return lastFailure || {
          ok: false,
          reason: "label-purchase-failed",
          message: "Shipping label purchase failed. Please try again.",
        };
      }

      // ─── Step 4: Persist label on the order doc ───────────────────
      // emailTriggers.onOrderLabelEmail fires on first labelUrl write,
      // sending the LabelCreated email to the buyer.
      const carrier = rate.provider || "USPS";
      await orderRef.set({
        labelUrl: txn.label_url,
        trackingNumber: txn.tracking_number || null,
        trackingUrl: txn.tracking_url_provider || null,
        carrier,
        shippingLabelRateCents: Math.round(Number(rate.amount || 0) * 100),
        shippingLabelServiceLevel:
          (rate.servicelevel && rate.servicelevel.name) || null,
        shippingLabelToken:
          (rate.servicelevel && rate.servicelevel.token) || null,
        shippingLabelEnv: env,
        shippingLabelPurchasedAt: admin.firestore.FieldValue.serverTimestamp(),
        // Structure 2: funded by the buyer's shipping payment — no payout
        // deduction, no labelDeductCents, no transfer reversal.
        labelFundedBy: "buyer_shipping",
        // Reconciliation keys (shippingAdjustments matches Shippo invoice
        // rows on these) + the box the label declared.
        shippoTransactionId: txn.object_id || null,
        shippoShipmentId: (shipmentRes.body && shipmentRes.body.object_id) || null,
        shippingParcelKey: parcelKey,
        labelParcel: {length: parcel.length, width: parcel.width,
          height: parcel.height, weight: parcel.weight},
        labelQrUrl: (qrUsed && txn.qr_code_url) || null,
        labelInsuredCents: insurance ? Math.round(Number(insurance.amount) * 100) : 0,
      }, {merge: true});

      logger.info(
          `createShippingLabel: ${orderId} bought ` +
          `${carrier} ${rate.servicelevel && rate.servicelevel.name} ` +
          `for $${rate.amount} (env=${env})`);

      // Quoted vs actual. Never blocks or undoes the label.
      try {
        await recordLabelDelta(db, {orderId, order, rate, parcelKey, env, carrier});
      } catch (e) {
        logger.error("createShippingLabel: delta log failed", {orderId, err: e.message});
      }

      return {
        ok: true,
        labelUrl: txn.label_url,
        trackingNumber: txn.tracking_number || null,
        carrier,
        rateAmount: Number(rate.amount || 0),
        qrUrl: (qrUsed && txn.qr_code_url) || null,
        ...(qrNote || (data.qr === true && !txn.qr_code_url) ? {qrNote: qrNote || "No QR code was returned. Here is the PDF label instead."} : {}),
        env,
      };
    },
);

/**
 * getShippingFeatureFlag — lightweight callable for the client to
 * decide which "ship your item" CTA to render. Returns
 *   {enabled, env}
 * `env` is "test" | "live" | null — null when the secret is unset.
 * The client can show a small "TEST MODE" badge in the seller dashboard
 * when env === "test" so beta testers know the labels are fake.
 */
// ─── Structure 2: shared listing→quote resolver ────────────────────────
// One resolver behind BOTH getShippingQuote (pre-payment display) and
// updateCheckoutShipping (the PI re-price) so the number the buyer sees
// and the number the buyer is charged can never disagree.
// Throws HttpsError; returns {shippingCents, carrierCents, protectionCents,
// insuredCents, parcelKey, method, carrier, service, category}.
//   shippingCents = carrierCents + protectionCents: the buyer's whole
//   shipping line, which is what PI amount/application_fee add. The split
//   is kept beside it everywhere (PI metadata, order) so checkout, receipts
//   and the label delta can show and compare the parts.
// itemCents = the order's item total (unit price x qty); protection
// applies when it is over the config/shipping threshold.
// 2026-12-24 (founder): ONE place prices shipping for every path that has
// an address (signed-in, guest, wallet, offers, any quantity, any tier):
//   flat boxes to the lower 48  -> the flat price
//   sets, bags, and every box to AK/HI/PR/military -> the no-loss rule
//     (lib/shippingPrice.js), never under the flat minimum.
// o.feeCents: the order's real seller fee when the caller has it (an open
// checkout); otherwise it is worked out from the seller's tier.
// o.qty (2026-12-24 night, founder): shipping is charged PER ITEM. Two of
// a listing are two boxes; the label and the flat price are multiplied.
function shipQty(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 1 ? Math.min(99, n) : 1;
}

async function quoteForListing(db, listing, toAddr, itemCents, o = {}) {
  const cfg = await SP.getShippingConfig(db);
  const n = shipQty(o.qty);
  const remote = isRemoteDestination(toAddr);
  let q;
  try {
    q = await carrierQuoteForListing(db, listing, toAddr, {forceLive: remote});
  } catch (e) {
    // A flat box going to AK/HI/PR/military from a seller with no ship-from
    // (flat boxes never needed one): the safe high price, not a refusal.
    if (!remote || !Number.isFinite(flatShippingCentsFor(listing))) throw e;
    const cat = String((listing && listing.cat) || "").toLowerCase();
    const parcelKey = SP.parcelForListing(listing).key;
    const safe = SPRICE.safeHighLabelCents(cat === "clubs" ? parcelKey : cat);
    await noteNoRate(db, listing, toAddr, parcelKey, safe);
    q = {shippingCents: safe, method: "live", carrier: null, service: null, category: cat, parcelKey, noRate: true};
  }
  let feeCents = Number(o.feeCents);
  if (!Number.isFinite(feeCents) || feeCents < 0) feeCents = await sellerFeeCents(db, listing, itemCents);
  if (q.method === "live") return priceLive(q, listing, itemCents, feeCents, cfg, n);
  // 2026-12-24 night (founder): a flat box is checked against a LIVE label
  // quote for this buyer's real address (rural surcharges, a far seller, a
  // seller in AK/HI/PR). The flat price stands unless the order would net
  // under $0 at that label; then the no-loss rule prices it, and the buyer
  // sees that total before paying. No ship-from or no carrier answer: the
  // flat price (the approved price), since there is nothing to check against.
  const flatQ = withProtection(perItem(q, n), itemCents, cfg);
  let live = null;
  try {
    live = await carrierQuoteForListing(db, listing, toAddr, {forceLive: true});
  } catch (_e) {
    live = null;
  }
  if (!live || live.noRate || !(live.shippingCents > 0)) return flatQ;
  if (!SPRICE.wouldLoseMoney({itemCents, shippingCents: flatQ.shippingCents, feeCents,
    labelCents: live.shippingCents * n, protectionCostCents: flatQ.protectionCents})) {
    return {...flatQ, labelQuoteCents: live.shippingCents * n};
  }
  logger.warn("shipping: flat price would lose money at the live label, no-loss price used",
      {listingId: (listing && listing.id) || null, parcelKey: live.parcelKey, flatCents: flatQ.shippingCents, labelCents: live.shippingCents * n});
  return priceLive(live, listing, itemCents, feeCents, cfg, n);
}

// Pure. A flat quote for n items: n times the one-box price.
function perItem(q, n) {
  return n > 1 ? {...q, shippingCents: q.shippingCents * n, quantity: n} : q;
}

async function sellerFeeCents(db, listing, itemCents) {
  const s = await db.collection("users").doc(String((listing && listing.sellerId) || "_")).get();
  const tier = s.exists && s.data().tier === "pro" ? "pro" : "free";
  return computeFees(Math.round(Number(itemCents) || 0), tier).platformFeeCents;
}

// Pure. q.shippingCents is the carrier's label price (or the safe high
// price when no rate came back). The buyer's whole shipping line is the
// higher of (flat minimum + protection) and the cost-plus rule.
function priceLive(q, listing, itemCents, feeCents, cfg, qty) {
  const n = shipQty(qty);
  const {protectionCents, insuredCents} = SP.protectionFor(itemCents, cfg);
  const labelCents = q.shippingCents * n;
  const r = SPRICE.buyerShipping({flatCents: flatMinimumCentsFor(listing) * n + protectionCents, labelCents,
    protectionCostCents: protectionCents, itemCents, feeCents});
  return {...q, labelQuoteCents: labelCents, priceBasis: r.basis, shippingCents: r.cents,
    carrierCents: r.cents - protectionCents, protectionCents, insuredCents, ...(n > 1 ? {quantity: n} : {})};
}

function withProtection(q, itemCents, cfg) {
  const {protectionCents, insuredCents} = SP.protectionFor(itemCents, cfg);
  return {...q, carrierCents: q.shippingCents, protectionCents, insuredCents,
    shippingCents: q.shippingCents + protectionCents};
}

// Flat price (no address needed) for a flat-tier listing, with protection.
// Returns null for live-rate categories.
async function flatQuoteForListing(db, listing, itemCents, qty) {
  const cat = String((listing && listing.cat) || "").toLowerCase();
  const flat = flatShippingCentsFor(listing);
  if (!Number.isFinite(flat)) return null;
  return withProtection(perItem({shippingCents: flat, method: "flat", carrier: null, service: null,
    category: cat, parcelKey: SP.parcelForListing(listing).key}, shipQty(qty)), itemCents, await SP.getShippingConfig(db));
}

async function carrierQuoteForListing(db, listing, toAddr, o = {}) {
  const cat = String(listing.cat || "").toLowerCase();

  // Flat categories: no seller address / Shippo call needed.
  const flat = flatShippingCentsFor(listing);
  if (Number.isFinite(flat) && !o.forceLive) {
    return {shippingCents: flat, method: "flat",
      carrier: null, service: null, category: cat,
      parcelKey: SP.parcelForListing(listing).key};
  }

  // Live-rate categories (clubs, bags): need the seller's ship-from.
  const sellerSnap = await db.collection("users")
      .doc(String(listing.sellerId || "")).get();
  const fromAddr = normalizeAddress(
      (sellerSnap.exists ? sellerSnap.data() : {}).shippingFrom);
  if (!fromAddr || !addressIsComplete(fromAddr)) {
    throw new HttpsError(
        "failed-precondition",
        "This seller hasn't set a ship-from address yet.");
  }
  let apiKey = "";
  try {
    apiKey = SHIPPO_API_KEY.value() || "";
  } catch (_e) {
    apiKey = "";
  }
  if (!apiKey || apiKey.length < 8) {
    throw new HttpsError(
        "failed-precondition",
        "Live shipping quotes aren't available right now.");
  }
  let q = await quoteShippingCents(apiKey, listing, fromAddr, toAddr, await SP.getShippingConfig(db), o.forceLive === true);
  if (q.error) {
    // 2026-12-24 (founder): no rate came back. Never guess low: use the safe
    // high label price for this box, and log it.
    const parcelKey = SP.parcelForListing(listing).key;
    const safe = SPRICE.safeHighLabelCents(cat === "clubs" ? parcelKey : cat);
    await noteNoRate(db, listing, toAddr, parcelKey, safe);
    q = {cents: safe, method: "live", carrier: null, service: null, parcelKey, noRate: true};
  }
  if (SP.isHighSingleQuote(q.parcelKey, q.cents)) await noteHighQuote(db, listing, toAddr, q);
  return {shippingCents: q.cents, method: q.method,
    carrier: q.carrier, service: q.service, category: cat,
    parcelKey: q.parcelKey, estimatedDays: q.estimatedDays == null ? null : q.estimatedDays,
    ...(q.noRate ? {noRate: true} : {})};
}

// A live-rate quote that fell back to the safe high price. Never breaks a quote.
async function noteNoRate(db, listing, toAddr, parcelKey, cents) {
  const zip3 = String((toAddr && toAddr.zip) || "").replace(/\D/g, "").slice(0, 3) || "none";
  const id = String((listing && listing.id) || "unknown").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 100);
  logger.warn("shipping: no carrier rate, safe high price used", {listingId: id, parcelKey, zip3, cents});
  try {
    const day = new Date().toISOString().slice(0, 10);
    await db.collection("shippingFlags").doc(`${day}_${id}_${zip3}_norate`).create({listingId: id, zip3, cents, parcelKey, reason: "no_rate_safe_high",
      at: admin.firestore.FieldValue.serverTimestamp()});
  } catch (e) {
    if (!(e && e.code === 6)) logger.warn("shippingFlags not saved", {error: String(e && e.message || e)});
  }
}

// Counted on /admin/stats. Once per listing, destination area and day, however
// often the buyer's form asks again. Never breaks a quote.
async function noteHighQuote(db, listing, toAddr, q) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const zip3 = String((toAddr && toAddr.zip) || "").replace(/\D/g, "").slice(0, 3) || "none";
    const id = String((listing && listing.id) || "unknown").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 100);
    await db.collection("shippingFlags").doc(`${day}_${id}_${zip3}`).create({listingId: id, zip3, cents: q.cents, parcelKey: q.parcelKey,
      at: admin.firestore.FieldValue.serverTimestamp()});
  } catch (e) {
    if (!(e && e.code === 6)) logger.warn("shippingFlags not saved", {error: String(e && e.message || e)});
  }
}

// Item total for a listing at a quantity (getShippingQuote has no PI yet).
function listingItemCents(listing, qty) {
  const unit = Math.round(Number(listing && listing.ask) * 100);
  const n = Math.min(99, Math.max(1, parseInt(qty || 1, 10) || 1));
  return Number.isFinite(unit) && unit > 0 ? unit * n : 0;
}

// PI metadata for a quote (merged per key by Stripe on update).
function shippingMetadata(q) {
  return {
    shippingCents: String(q.shippingCents),
    shippingCarrierCents: String(q.carrierCents),
    shippingProtectionCents: String(q.protectionCents),
    insuredValueCents: String(q.insuredCents),
    shippingParcelKey: q.parcelKey || "",
  };
}

// ─── Callable: getShippingQuote (Structure 2) ──────────────────────────
// Checkout calls this once the buyer's address is entered (before payment)
// to price shipping. Flat categories return instantly (no Shippo call);
// oversize categories (clubs, bags) return the live carrier rate. The
// buyer's total = item + shippingCents; the seller keeps item − fee.
exports.getShippingQuote = onCall(
    {...USER_CALLABLE, secrets: [SHIPPO_API_KEY]},
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Sign in required.");
      }
      const {listingId, toAddress, quantity} = request.data || {};
      if (!listingId || typeof listingId !== "string") {
        throw new HttpsError("invalid-argument", "listingId required.");
      }
      const toAddr = normalizeAddress(toAddress);
      if (!toAddr || !addressIsComplete(toAddr)) {
        throw new HttpsError(
            "invalid-argument",
            "A complete shipping address is required to quote shipping.");
      }
      const db = admin.firestore();
      const lSnap = await require("./lib/listingVault").get(db, listingId);
      if (!lSnap.exists) {
        throw new HttpsError("not-found", "Listing not found.");
      }
      const listing = lSnap.data() || {};
      return await quoteForListing(db, {...listing, id: listingId}, toAddr, listingItemCents(listing, quantity), {qty: quantity});
    },
);

// ─── Callable: updateCheckoutShipping (Structure 2) ────────────────────
// Live-rate categories (clubs, bags) can't be priced when the PI is
// created — the checkout modal creates the PI before the buyer types an
// address. Once the AddressElement reports complete, the client calls
// this with the PI id + address; we re-quote SERVER-SIDE (the client
// never supplies a price) and update the PI in place:
//   amount = item + shipping
//   application_fee_amount = fee + shipping
// The client keeps Pay disabled until this returns. Callable also works
// for flat categories (idempotent — same amount), but the client only
// calls it when createPaymentIntent returned shippingPending.
exports.updateCheckoutShipping = onCall(
    {...USER_CALLABLE, secrets: [SHIPPO_API_KEY, STRIPE_SECRET_KEY]},
    async (request) => {
      try {
        return await repriceCheckout(request);
      } catch (e) {
        require("./lib/checkoutRefusal").logShippingRefusal(logger, {uid: request.auth && request.auth.uid,
          paymentIntentId: request.data && request.data.paymentIntentId}, e);
        throw e;
      }
    },
);
async function repriceCheckout(request) {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Sign in required.");
      }
      const uid = request.auth.uid;
      const {paymentIntentId, toAddress} = request.data || {};
      if (!paymentIntentId || typeof paymentIntentId !== "string" ||
          !paymentIntentId.startsWith("pi_") || paymentIntentId.length > 200) {
        throw new HttpsError("invalid-argument", "paymentIntentId required.");
      }
      const toAddr = normalizeAddress(toAddress);
      if (!toAddr || !addressIsComplete(toAddr)) {
        throw new HttpsError(
            "invalid-argument",
            "A complete shipping address is required to quote shipping.");
      }

      const stripeClient = require("stripe")(STRIPE_SECRET_KEY.value());
      const pi = await stripeClient.paymentIntents.retrieve(paymentIntentId);
      const md = (pi && pi.metadata) || {};

      // Only the buyer who owns this PI may re-price it, and only before
      // payment. (The amount is recomputed server-side from PI metadata +
      // our own quote either way — this gate just keeps strangers from
      // poking other people's checkouts.)
      if (md.buyerId !== uid) {
        throw new HttpsError(
            "permission-denied", "This checkout isn't yours.");
      }
      const updatable = ["requires_payment_method", "requires_confirmation",
        "requires_action"];
      if (!updatable.includes(pi.status)) {
        throw new HttpsError(
            "failed-precondition", "This payment has already been processed.");
      }
      const itemCents = Number(md.itemCents);
      const platformFeeCents = Number(md.platformFeeCents);
      if (!Number.isFinite(itemCents) || itemCents <= 0 ||
          !Number.isFinite(platformFeeCents) || platformFeeCents < 0) {
        // Pre-Structure-2 PI with no item/fee split — never re-price a
        // charge we can't decompose.
        throw new HttpsError(
            "failed-precondition",
            "This checkout can't be re-priced. Close it and try again.");
      }

      const db = admin.firestore();
      const lSnap = await require("./lib/listingVault").get(db, String(md.listingId || ""));
      if (!lSnap.exists) {
        throw new HttpsError("not-found", "Listing not found.");
      }
      const q = await quoteForListing(db, {...(lSnap.data() || {}), id: String(md.listingId)}, toAddr, itemCents, {feeCents: platformFeeCents, qty: md.quantity});
      // 2026-12-24: a checkout opened at a flat price keeps that price when the
      // flat table changes under it (the buyer was already shown it).
      const heldCents = Number(md.shippingCents);
      const heldCarrier = Number(md.shippingCarrierCents);
      // Same when the box stopped being flat (sets and bags, 2026-12-24 night).
      if (md.shippingMethod === "flat" && Number.isFinite(heldCents) && heldCents > 0 &&
          Number.isFinite(heldCarrier) && heldCarrier > 0 && heldCents !== q.shippingCents) {
        q.shippingCents = heldCents;
        q.carrierCents = heldCarrier;
        q.protectionCents = Math.max(0, heldCents - heldCarrier);
      }

      const amountCents = itemCents + q.shippingCents;
      await stripeClient.paymentIntents.update(paymentIntentId, {
        amount: amountCents,
        application_fee_amount: platformFeeCents + q.shippingCents,
        // Attach the destination now (confirmPayment re-sends it from the
        // AddressElement at confirm — this is belt-and-braces so the
        // order's ship-to survives any confirm-path change).
        shipping: {
          name: toAddr.name || request.auth.token.name || "TeeBox buyer",
          address: {
            line1: toAddr.street1,
            line2: toAddr.street2 || undefined,
            city: toAddr.city,
            state: toAddr.state,
            postal_code: toAddr.zip,
            country: toAddr.country || "US",
          },
        },
        // Metadata updates merge per-key; empty string deletes the key,
        // clearing the shippingPending flag the webhook alerts on.
        metadata: {
          ...shippingMetadata(q),
          shippingMethod: q.method,
          shippingCarrier: q.carrier || "",
          shippingService: q.service || "",
          shippingPending: "",
        },
      });

      logger.info(
          `updateCheckoutShipping: ${paymentIntentId} → ` +
          `$${(q.shippingCents / 100).toFixed(2)} ` +
          `(${q.method}${q.carrier ? " " + q.carrier : ""})`);

      return {
        ok: true,
        itemCents,
        shippingCents: q.shippingCents,
        carrierCents: q.carrierCents,
        protectionCents: q.protectionCents,
        amountCents,
        method: q.method,
        carrier: q.carrier,
        service: q.service,
      };
}

exports.getShippingFeatureFlag = onCall(
    {...USER_CALLABLE, secrets: [SHIPPO_API_KEY]},
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Sign in required.");
      }
      let v = "";
      try {
        v = SHIPPO_API_KEY.value() || "";
      } catch (_e) {
        v = "";
      }
      const enabled = !!(v && v.length > 8);
      let env = null;
      if (enabled) {
        env = v.startsWith("shippo_test_") ? "test" : "live";
      }
      return {enabled, env};
    },
);

// Exports surfaced for unit tests / introspection. These are NOT
// `exports.foo = onCall(...)` so they do not register as Cloud Functions.
module.exports._internal = {
  pickRate,
  pickRateCandidates,
  shippoAddress,
  isCarrierSetupError,
  normalizeAddress,
  addressIsComplete,
  DEFAULT_PARCEL,
  HEAVY_LB,
  // Shared with createPaymentIntent (index.js) so the checkout charge and
  // the quote engine can never disagree on a flat tier.
  FLAT_SHIPPING_CENTS,
  CLUB_FLAT_CENTS,
  BAG_FLAT_CENTS,
  flatShippingCentsFor,
  flatMinimumCentsFor,
  isRemoteDestination,
  shipQty,
  perItem,
  priceLive,
  sellerFeeCents,
  // r421: guest checkout quotes live-rate items at PaymentIntent create.
  quoteForListing,
  // 2026-11-21: flat price + protection for createPaymentIntent; metadata
  // shape shared with updateCheckoutShipping.
  flatQuoteForListing,
  withProtection,
  shippingMetadata,
  listingItemCents,
  labelDeltaDoc,
  quoteShippingCents,
  carrierQuoteForListing,
  SHIPPO_API_KEY,
};

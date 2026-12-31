"use strict";
// Our own copy of the three buying steps that used to go only to Meta
// (2026-12-17). /admin/stats reads them. One small document per event in
// statsEvents/{id}; server-only (firestore.rules default deny).
// Holds: type, listing, price, web/ios, time, guest, and whether it was one of
// our own accounts, and whether the browser's clock is set outside the US
// (yes/no only). Never a name, email, account id, cookie, time zone or IP.
const crypto = require("crypto");
const metaGate = require("./metaGate");

const COLLECTION = "statsEvents";
/** Meta event name → our type. */
const TYPES = {AddToCart: "add_to_cart", InitiateCheckout: "checkout_started", AddPaymentInfo: "payment_details"};
// 2026-12-21: checkout steps that used to go only to PostHog. Sent through
// capiRelay as "Stat:<type>", saved here, never forwarded to Meta or TikTok.
const CHECKOUT_TYPES = Object.fromEntries([
  "checkout_sheet_shown", "payment_form_ready", "pay_tapped", "pay_blocked", "wallet_unavailable",
  // 2026-12-29: reason = which field (address, email or card). Never its contents.
  "typing_started",
  // 2026-12-29: checkout ended; reason = form_loaded or form_not_loaded, seconds = how long it was open.
  "checkout_closed",
  "handoff_attempted", "handoff_success", "fallback_used", "handoff_banner_shown", "handoff_banner_tap",
  // 2026-12-31: a payment that failed; reason = Stripe's error code only. A setup error emails the founder (lib/paymentSetupAlert).
  "payment_failed",
].map((t) => [`Stat:${t}`, t]));
const ALL_TYPES = {...TYPES, ...CHECKOUT_TYPES};
const REASON_RE = /^[a-z][a-z0-9_]{0,39}$/;
const SID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const DEVICES = new Set(["android", "iphone", "desktop"]);
const IABS = new Set(["Facebook", "Instagram", "Messenger", "TikTok"]);
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Every time zone a browser in the US can report. We only ship in the US.
const US_TZ = /^(US\/.+|America\/(New_York|Detroit|Kentucky\/.+|Indiana\/.+|Indianapolis|Fort_Wayne|Louisville|Knox_IN|Chicago|Menominee|North_Dakota\/.+|Denver|Boise|Shiprock|Phoenix|Los_Angeles|Anchorage|Juneau|Sitka|Metlakatla|Yakutat|Nome|Adak|Atka|Puerto_Rico)|Pacific\/(Honolulu|Johnston|Guam|Saipan)|EST|MST|HST|EST5EDT|CST6CDT|MST7MDT|PST8PDT)$/;
/** true outside the US, false inside, null when the browser didn't say (or hides it as UTC). */
function outsideUS(tz) {
  const z = String(tz || "");
  if (!/^[A-Za-z0-9_+\-/]{2,64}$/.test(z) || /^(UTC|GMT|Etc\/.*)$/.test(z)) return null;
  return !US_TZ.test(z);
}

/**
 * The document for one event, or null when it isn't one we keep; pure.
 * The id comes from the browser's event id, so a retry writes the same document.
 */
function build({name, eventId, listingId, valueCents, platform, guest, internal, source, tz, reason, sid, device, iab, seconds}) {
  const type = ALL_TYPES[name];
  const listing = String(listingId || "");
  if (!type || !eventId || !ID_RE.test(listing)) return null;
  const v = Number(valueCents);
  return {
    id: `${type}_${crypto.createHash("sha256").update(String(eventId)).digest("hex").slice(0, 32)}`,
    doc: {type, listingId: listing, valueCents: Number.isFinite(v) && v > 0 && v <= 1e7 ? Math.round(v) : null,
      platform: platform === "ios" ? "ios" : "web", guest: guest === true, internal: internal === null ? null : internal === true,
      ...(outsideUS(tz) === null ? {} : {outsideUS: outsideUS(tz)}), ...(source ? {source} : {}),
      // Checkout steps only: why Pay was blocked / the hand-off fell back, the
      // tab's random session id (no identity), phone or desktop, in-app browser.
      ...(CHECKOUT_TYPES[name] ? {
        ...(REASON_RE.test(String(reason || "")) ? {reason: String(reason)} : {}),
        ...(SID_RE.test(String(sid || "")) ? {sid: String(sid)} : {}),
        ...(DEVICES.has(device) ? {device} : {}),
        ...(Number.isInteger(seconds) && seconds >= 0 && seconds <= 86400 ? {seconds} : {}),
        iab: IABS.has(iab) ? iab : null,
      } : {})},
  };
}

/** Ours: the internal list, the team domain, or an admin claim; pure. */
function isOurs(who, cfg) {
  const claims = (who && who.claims) || {};
  return claims.admin === true || claims.teamStats === true || metaGate.isInternalAccount(who, cfg);
}

/** Save one event. Never throws: counting must not break a purchase. */
async function record(db, at, e) {
  const b = build(e);
  if (!b) return "ignored";
  try {
    await db.collection(COLLECTION).doc(b.id).create({...b.doc, at});
    return "saved";
  } catch (err) {
    if (err && (err.code === 6 || /ALREADY_EXISTS/i.test(String(err.message)))) return "duplicate";
    return "error";
  }
}

module.exports = {COLLECTION, TYPES, CHECKOUT_TYPES, build, isOurs, outsideUS, record};

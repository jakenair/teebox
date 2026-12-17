"use strict";
// Our own copy of the three buying steps that used to go only to Meta
// (2026-12-17). /admin/stats reads them. One small document per event in
// statsEvents/{id}; server-only (firestore.rules default deny).
// Holds: type, listing, price, web/ios, time, guest, and whether it was one of
// our own accounts. Never a name, email, account id, cookie or IP.
const crypto = require("crypto");
const metaGate = require("./metaGate");

const COLLECTION = "statsEvents";
/** Meta event name → our type. */
const TYPES = {AddToCart: "add_to_cart", InitiateCheckout: "checkout_started", AddPaymentInfo: "payment_details"};
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The document for one event, or null when it isn't one we keep; pure.
 * The id comes from the browser's event id, so a retry writes the same document.
 */
function build({name, eventId, listingId, valueCents, platform, guest, internal, source}) {
  const type = TYPES[name];
  const listing = String(listingId || "");
  if (!type || !eventId || !ID_RE.test(listing)) return null;
  const v = Number(valueCents);
  return {
    id: `${type}_${crypto.createHash("sha256").update(String(eventId)).digest("hex").slice(0, 32)}`,
    doc: {type, listingId: listing, valueCents: Number.isFinite(v) && v > 0 && v <= 1e7 ? Math.round(v) : null,
      platform: platform === "ios" ? "ios" : "web", guest: guest === true, internal: internal === null ? null : internal === true,
      ...(source ? {source} : {})},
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

module.exports = {COLLECTION, TYPES, build, isOurs, record};

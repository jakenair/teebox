/**
 * Wallet (Apple Pay / Google Pay) shipping quotes, 2026-12-19.
 *
 * The wallet sheet tells us the destination (city, state, ZIP) before the
 * buyer confirms, but never the street. We price that destination with the
 * live engine and show it in the sheet. It is an ESTIMATE only: at Pay,
 * createPaymentIntent always prices the full street address (2026-12-19,
 * Jake's option A), and when that differs nothing is charged and the buyer
 * is shown the real total. TeeBox never absorbs a shipping gap.
 *
 * Quotes are cached per listing, item total and destination for 30 minutes
 * so repeated sheet updates don't call the carrier again.
 */
const crypto = require("crypto");

const TTL_MS = 30 * 60 * 1000;
const COLL = "walletQuotes";

const zip5 = (z) => String(z || "").replace(/\D/g, "").slice(0, 5);
const st = (s) => String(s || "").trim().toUpperCase().slice(0, 2);
const city = (c) => String(c || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 60);

/** The destination a wallet sheet gives us, or null when it isn't enough to price. */
function destination(a) {
  if (a && typeof a === "object" && a.address && typeof a.address === "object") a = a.address; // Stripe {name, address}
  if (!a || typeof a !== "object") return null;
  const country = String(a.country || "US").toUpperCase();
  const d = {zip: zip5(a.postal_code || a.zip), state: st(a.state), city: city(a.city), country};
  if (country !== "US" || d.zip.length !== 5) return null;
  return d;
}

/** Shippo-ready address for a destination (no street: the sheet hides it). */
function rateAddress(d) {
  return {city: d.city, state: d.state, zip: d.zip, country: "US"};
}

function quoteId(listingId, itemCents, d) {
  const h = crypto.createHash("sha256").update([listingId, itemCents, d.zip, d.state, d.city].join("|")).digest("hex").slice(0, 24);
  return "wq_" + h;
}

/**
 * Price a destination, reusing a saved quote for the same listing, total and
 * place. `price(addr)` is the live engine (quoteForListing bound to the listing).
 * @return {Promise<{id: string, q: object}>}
 */
async function quote(db, {listingId, itemCents, dest, nowMs, price}) {
  const id = quoteId(listingId, itemCents, dest);
  const ref = db.collection(COLL).doc(id);
  const hit = await ref.get();
  const c = hit.exists ? hit.data() : null;
  if (c && nowMs - c.atMs < TTL_MS && c.listingId === listingId && c.itemCents === itemCents) return {id, q: c.q};
  const q = await price(rateAddress(dest));
  const keep = {
    shippingCents: q.shippingCents, carrierCents: q.carrierCents, protectionCents: q.protectionCents,
    insuredCents: q.insuredCents || 0, method: q.method, carrier: q.carrier || null, service: q.service || null,
    parcelKey: q.parcelKey || null, category: q.category || null,
  };
  await ref.set({listingId, itemCents, zip: dest.zip, state: dest.state, city: dest.city, q: keep, atMs: nowMs,
    expireAt: new Date(nowMs + TTL_MS + 864e5)});
  return {id, q: keep};
}

// ─── 18+ and Terms, confirmed by paying (2026-12-19) ───────────────────
// The checkout shows "By paying, you confirm you're 18 or older and agree
// to the Terms" beside Pay. The client sends which wording it showed; the
// order keeps that version and when the buyer paid.
const AGE_TEXT = {
  "co-2026-12-19": "By paying, you confirm you're 18 or older and agree to the Terms.",
};
function ageVersion(v) {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(AGE_TEXT, v) ? v : null;
}

module.exports = {destination, rateAddress, quoteId, quote, ageVersion, AGE_TEXT, TTL_MS};

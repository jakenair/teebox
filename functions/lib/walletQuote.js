/**
 * Wallet (Apple Pay / Google Pay) shipping quotes, 2026-12-19.
 *
 * The wallet sheet tells us the destination (city, state, ZIP) before the
 * buyer confirms, but never the street. We price that destination with the
 * live engine, SAVE the quote, and put it in the sheet. When the buyer
 * confirms, createPaymentIntent charges the saved quote instead of
 * re-quoting from the full street address, so the price in the sheet is
 * always the price charged (the label is still bought at the real rate,
 * and the difference shows in the label-delta log like any quote).
 *
 * A saved quote is good for one listing, one item total, one destination
 * and 30 minutes. Anything else falls back to the normal full-address quote.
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

/**
 * The saved quote to charge, or null (then the caller quotes as before).
 * shipTo is the full address the wallet hands over at confirm; it must be
 * the same ZIP and state the sheet was priced for.
 */
async function use(db, {id, listingId, itemCents, shipTo, nowMs}) {
  if (typeof id !== "string" || !/^wq_[a-f0-9]{24}$/.test(id)) return null;
  const s = await db.collection(COLL).doc(id).get();
  if (!s.exists) return null;
  const c = s.data();
  const d = destination(shipTo);
  if (!d || nowMs - c.atMs >= TTL_MS || c.listingId !== listingId || c.itemCents !== itemCents) return null;
  if (c.zip !== d.zip || (d.state && c.state && c.state !== d.state)) return null;
  return c.q || null;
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

module.exports = {destination, rateAddress, quoteId, quote, use, ageVersion, AGE_TEXT, TTL_MS};

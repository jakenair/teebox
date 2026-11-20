"use strict";
// Cart endpoints' logic (2026-11-17). Thin layer over lib/cartCheckout.js
// (holds, finalize, refunds, disputes) and lib/cartPricing.js (all money
// math). Everything takes injected {db, stripe, ...} so the unit tests run it
// against a fake Firestore and a recording Stripe.
//
// One PaymentIntent on the TeeBox platform account for the whole cart (card,
// Apple Pay, Google Pay only). After it succeeds, finalizeCart writes one
// order per seller and makes one transfer per seller.

const crypto = require("crypto");
const C = require("./cartCheckout");
const P = require("./cartPricing");

class CartError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra || {}; }
}

const tsMs = (v) => (v && typeof v.toMillis === "function") ? v.toMillis() : (Number(v) || 0);

/** [{listingId, qty}] → deduped, capped, sane. */
function normalizeItems(items) {
  const out = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    const id = String((it && it.listingId) || "");
    if (!id || id.length > 128 || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
    out.set(id, Math.min(99, Math.max(1, parseInt(it.qty, 10) || 1)));
  }
  return [...out].map(([listingId, qty]) => ({listingId, qty}));
}

const SHIP_COPY = {
  "flat": "Flat rate",
  "combined-flat-sum": "One box",
  "combined-live": "One box",
  "live": "Carrier rate",
  "live-pending": "Calculated at checkout",
};

/** Public shape of a priced seller group (no Stripe account ids). */
function publicGroup(g, names) {
  return {
    sellerId: g.sellerId, sellerName: (names && names[g.sellerId]) || "TeeBox seller",
    itemCents: g.itemCents, shippingCents: g.shippingCents == null ? null : g.shippingCents,
    shippingPending: !!g.shippingPending, parcels: (g.shippingParts || []).length,
    shippingParts: (g.shippingParts || []).map((p) => ({kind: p.kind, label: SHIP_COPY[p.kind] || "Shipping",
      cents: p.cents == null ? null : p.cents, items: p.items})),
    items: g.items.map((i) => ({listingId: i.listingId, title: i.title, qty: i.qty, unitCents: i.unitCents, lineCents: i.lineCents})),
  };
}

async function sellerNames(db, ids) {
  const out = {};
  await Promise.all([...new Set(ids)].map(async (id) => {
    try { const s = await db.collection("profiles").doc(String(id)).get(); if (s.exists && s.data().displayName) out[id] = String(s.data().displayName).slice(0, 60); } catch (_e) { /* name is cosmetic */ }
  }));
  return out;
}

function priceGroups(reserved) {
  const groups = P.groupBySeller(reserved.map((r) => ({listingId: r.listingId, sellerId: r.sellerId, cat: r.cat,
    unitCents: r.unitCents, qty: r.qty, title: r.title, tier: r.tier, stripeAccountId: r.stripeAccountId || null})))
      .map((g) => ({...g, stripeAccountId: g.items[0].stripeAccountId || null}));
  const shipping = {};
  for (const g of groups) shipping[g.sellerId] = P.groupShipping(g, {});
  return P.cartTotals(groups, shipping);
}

/**
 * Read-only: what the cart page shows. No holds, no Stripe.
 * @return {Promise<{items, groups, itemCents, shippingCents, shippingPending, totalCents, limitError}>}
 */
async function quoteCart({db, buyerId, items, now}) {
  const want = normalizeItems(items).slice(0, P.MAX_ITEMS * 2);
  const t = now || Date.now();
  const snaps = await Promise.all(want.map((w) => db.collection("listings").doc(w.listingId).get()));
  const sellerIds = [...new Set(snaps.filter((s) => s.exists).map((s) => s.data().sellerId).filter(Boolean))];
  const sellerSnaps = await Promise.all(sellerIds.map((s) => db.collection("users").doc(String(s)).get()));
  const sellers = new Map(sellerSnaps.map((s) => [s.id, s.exists ? s.data() : {}]));
  const ok = [], rows = [];
  snaps.forEach((s, i) => {
    const {listingId, qty} = want[i];
    const l = s.exists ? s.data() : null;
    const c = C.checkItem(l, l ? sellers.get(String(l.sellerId)) : null, buyerId || "", qty, t);
    const row = {listingId, qty, available: c.ok, reason: c.ok ? null : c.reason, message: c.ok ? null : C.UNAVAILABLE_COPY[c.reason],
      title: l ? String(l.title || "Listing") : null, unitCents: l ? Math.round(Number(l.ask) * 100) || null : null,
      sellerId: l ? l.sellerId || null : null, cat: l ? String(l.cat || "").toLowerCase() : null,
      remaining: l ? Math.max(0, Math.max(1, Number(l.quantity || 1)) - Math.max(0, Number(l.quantitySold || 0))) : 0};
    rows.push(row);
    if (c.ok) ok.push({listingId, qty, sellerId: l.sellerId, cat: row.cat, unitCents: c.unitCents, title: row.title,
      tier: (sellers.get(String(l.sellerId)) || {}).tier === "pro" ? "pro" : "free"});
  });
  const totals = priceGroups(ok);
  const names = await sellerNames(db, totals.groups.map((g) => g.sellerId));
  return {items: rows, groups: totals.groups.map((g) => publicGroup(g, names)),
    itemCents: totals.itemCents, shippingCents: totals.shippingCents, shippingPending: totals.shippingPending,
    totalCents: totals.totalCents, limitError: ok.length ? P.checkLimits(ok) : null};
}

/**
 * Start a cart checkout: hold every available item (one transaction), price
 * it, create ONE PaymentIntent. A buyer's previous open cart checkout is
 * released first (one live cart checkout per buyer).
 */
async function startCartCheckout(p) {
  const {db, stripe, FieldValue, Timestamp, buyer} = p;
  const items = normalizeItems(p.items);
  if (!items.length) throw new CartError(400, "Your cart is empty.");
  if (items.length > P.MAX_ITEMS) throw new CartError(400, `A checkout can have at most ${P.MAX_ITEMS} items.`);
  const now = p.now || Date.now();
  const userRef = db.collection("users").doc(buyer.uid);
  const prevId = ((await userRef.get()).data() || {}).openCartCheckoutId;
  if (prevId) {
    const r = await C.releaseCart({db, stripe, FieldValue, checkoutId: prevId}).catch(() => ({released: 0, reason: "error"}));
    if (String(r.reason || "").startsWith("payment-")) {
      throw new CartError(409, "Your last cart payment is still going through. Check My Orders in a minute before trying again.");
    }
  }
  const checkoutId = "co_" + crypto.randomBytes(10).toString("hex");
  const coRef = db.collection("checkouts").doc(checkoutId);
  await coRef.set({buyerId: buyer.uid, status: "starting", items: [], createdAt: FieldValue.serverTimestamp()});
  const r = await C.reserveCart({db, FieldValue, Timestamp, buyerId: buyer.uid, checkoutId, items, now});
  const release = () => C.releaseCart({db, stripe, FieldValue, checkoutId}).catch(() => {});
  const coItems = r.reserved.map((x) => ({listingId: x.listingId, qty: x.qty, sellerId: x.sellerId}));
  await coRef.update({items: coItems});
  if (!r.reserved.length) {
    await release();
    throw new CartError(409, "None of the items in your cart can be bought right now.", {unavailable: r.unavailable});
  }
  const limit = P.checkLimits(r.reserved);
  if (limit) { await release(); throw new CartError(400, limit, {unavailable: r.unavailable}); }

  const totals = priceGroups(r.reserved);
  const expiresAt = Timestamp.fromMillis(now + require("./holds").HOLD_MS);
  await coRef.update({status: "open", groups: totals.groups, itemCents: totals.itemCents, shippingCents: totals.shippingCents,
    totalCents: totals.totalCents, feeCents: totals.feeCents, payoutCents: totals.payoutCents,
    shippingPending: totals.shippingPending, expiresAt});
  let pi;
  try {
    pi = await stripe.paymentIntents.create({
      amount: totals.totalCents, currency: "usd",
      // Step 2: card + Link, the same list guest Buy now uses. Apple Pay and
      // Google Pay ride on "card" and appear in the Payment Element where
      // the device and the Dashboard allow them. No bank debits or BNPL
      // (a delayed payment would leave a multi-seller hold open).
      payment_method_types: ["card", "link"],
      payment_method_options: {card: {request_three_d_secure: "automatic"}},
      description: `teebox cart — ${r.reserved.length} item${r.reserved.length === 1 ? "" : "s"} from ${totals.groups.length} seller${totals.groups.length === 1 ? "" : "s"}`,
      statement_descriptor_suffix: "TEEBOX",
      receipt_email: buyer.email || undefined,
      transfer_group: checkoutId,
      metadata: {kind: "cart", checkoutId, buyerId: buyer.uid, itemCount: String(r.reserved.length),
        sellerCount: String(totals.groups.length), itemCents: String(totals.itemCents),
        shippingCents: String(totals.shippingCents), feeCents: String(totals.feeCents),
        ...(totals.shippingPending ? {shippingPending: "1"} : {}), ...(p.metadata || {})},
    }, {idempotencyKey: "cart_pi_" + checkoutId});
  } catch (e) {
    await release();
    throw e;
  }
  await db.runTransaction(async (tx) => {
    const refs = coItems.map((i) => db.collection("listings").doc(i.listingId));
    const snaps = await Promise.all(refs.map((x) => tx.get(x)));
    snaps.forEach((s, i) => { if (s.exists && s.data().pendingCheckoutId === checkoutId) tx.update(refs[i], {pendingPaymentIntentId: pi.id}); });
    tx.update(coRef, {paymentIntentId: pi.id});
    tx.set(userRef, {openCartCheckoutId: checkoutId}, {merge: true});
  });
  const names = await sellerNames(db, totals.groups.map((g) => g.sellerId));
  return {clientSecret: pi.client_secret, paymentIntentId: pi.id, checkoutId, expiresAtMs: now + require("./holds").HOLD_MS,
    unavailable: r.unavailable, groups: totals.groups.map((g) => publicGroup(g, names)),
    itemCents: totals.itemCents, shippingCents: totals.shippingCents, amountCents: totals.totalCents,
    shippingPending: totals.shippingPending,
    // A multi-item box may get cheaper once the address is known.
    canReprice: totals.groups.some((g) => g.small.length > 1 || g.large.length > 0)};
}

const UPDATABLE = ["requires_payment_method", "requires_confirmation", "requires_action"];

async function ownOpenCheckout(db, uid, checkoutId) {
  if (typeof checkoutId !== "string" || !/^co_[a-f0-9]{20}$/.test(checkoutId)) throw new CartError(400, "checkoutId required.");
  const ref = db.collection("checkouts").doc(checkoutId);
  const s = await ref.get();
  if (!s.exists) throw new CartError(404, "Checkout not found.");
  const co = s.data();
  if (co.buyerId !== uid) throw new CartError(403, "This checkout isn't yours.");
  return {ref, co};
}

/**
 * Address entered: re-price every seller's shipping from carrier quotes and
 * update the PaymentIntent. quote.parcel(fromAddr, toAddr, parcel) and
 * quote.category(fromAddr, toAddr, cat) return cents or null (no rate).
 */
async function repriceCartShipping(p) {
  const {db, stripe, uid, checkoutId, toAddr, quote, normalizeAddress, addressIsComplete} = p;
  const {ref, co} = await ownOpenCheckout(db, uid, checkoutId);
  if (co.status !== "open" || !co.paymentIntentId) throw new CartError(409, "This checkout has ended. Close it and try again.");
  const pi = await stripe.paymentIntents.retrieve(co.paymentIntentId);
  if (!UPDATABLE.includes(pi.status)) throw new CartError(409, "This payment has already been processed.");
  const shipping = {};
  for (const g of co.groups) {
    const needsLive = g.small.length > 1 || g.large.length > 0;
    if (!needsLive) { shipping[g.sellerId] = P.groupShipping(g, {}); continue; }
    const seller = (await db.collection("users").doc(g.sellerId).get()).data() || {};
    const from = normalizeAddress(seller.shippingFrom);
    const fromOk = from && addressIsComplete(from);
    if (!fromOk && g.large.length) {
      throw new CartError(412, `${(g.items.find((i) => !P.isSmall(i.cat)) || g.items[0]).title}: this seller hasn't set a ship-from address yet. Remove it from your cart to check out the rest.`);
    }
    const q = {};
    if (fromOk && g.small.length > 1) {
      q.combinedRateCents = await quote.parcel(from, toAddr, P.combinedSmallParcel(g.small.map((x) => x.cat))).catch(() => null);
    }
    if (g.large.length) {
      q.largeRateCents = [];
      for (const x of g.large) q.largeRateCents.push(await quote.category(from, toAddr, x.cat).catch(() => null));
    }
    const s = P.groupShipping(g, q);
    if (s.pending) {
      const miss = g.large[q.largeRateCents.findIndex((c) => !Number.isFinite(c))];
      const it = g.items.find((i) => miss && i.listingId === miss.listingId) || g.items[0];
      throw new CartError(503, `Couldn't get a shipping rate for ${it.title}. Check the address and try again.`);
    }
    shipping[g.sellerId] = s;
  }
  const totals = P.cartTotals(co.groups, shipping);
  await stripe.paymentIntents.update(co.paymentIntentId, {
    amount: totals.totalCents,
    shipping: {name: toAddr.name || "TeeBox buyer", address: {line1: toAddr.street1, line2: toAddr.street2 || undefined,
      city: toAddr.city, state: toAddr.state, postal_code: toAddr.zip, country: toAddr.country || "US"}},
    metadata: {shippingCents: String(totals.shippingCents), shippingPending: ""},
  });
  await ref.update({groups: totals.groups, shippingCents: totals.shippingCents, totalCents: totals.totalCents, shippingPending: false});
  const names = await sellerNames(db, totals.groups.map((g) => g.sellerId));
  return {ok: true, itemCents: totals.itemCents, shippingCents: totals.shippingCents, amountCents: totals.totalCents,
    groups: totals.groups.map((g) => publicGroup(g, names))};
}

/** Buyer closed the checkout sheet: cancel the payment, release the holds. */
async function releaseCartCheckout(p) {
  const {db, stripe, FieldValue, uid, checkoutId} = p;
  const {co} = await ownOpenCheckout(db, uid, checkoutId);
  if (co.status === "paid") return {released: 0, paid: true};
  const r = await C.releaseCart({db, stripe, FieldValue, checkoutId});
  const userRef = db.collection("users").doc(uid);
  const u = (await userRef.get()).data() || {};
  if (u.openCartCheckoutId === checkoutId) await userRef.update({openCartCheckoutId: FieldValue.delete()});
  return r;
}

/** payment_intent.processing on a cart PI: keep every hold until it settles (as Buy now does). */
async function extendCartHolds({db, Timestamp, pi, now}) {
  const checkoutId = pi.metadata && pi.metadata.checkoutId;
  const s = await db.collection("checkouts").doc(checkoutId).get();
  if (!s.exists) return 0;
  const until = Timestamp.fromMillis((now || Date.now()) + 10 * 24 * 3600 * 1000);
  let n = 0;
  for (const it of s.data().items || []) {
    const ref = db.collection("listings").doc(it.listingId);
    const l = (await ref.get()).data();
    if (l && l.pendingCheckoutId === checkoutId && tsMs(l.pendingUntil) > 0) { await ref.update({pendingUntil: until}); n++; }
  }
  return n;
}

module.exports = {CartError, normalizeItems, quoteCart, startCartCheckout, repriceCartShipping, releaseCartCheckout,
  extendCartHolds, publicGroup};

"use strict";
// Listings buyers can't see are private (2026-12-15).
//
// listings/{id} is readable by anyone, so a listing that is hidden, removed or
// flagged moves to listingsPrivate/{id} (seller and admins only, rules) and a
// placeholder stays behind that says nothing about why. Expired, sold, pending
// and active listings stay public.
//
//   close(db, id)         non-public listing -> vault + placeholder
//   open(db, id)          the full record back in listings/{id}, for existing code
//   withOpen(db, id, fn)  open, run, close
//   get(db, id)           the real listing wherever it is; read only
//   openWhere / withOpenWhere   the same for "every hidden listing of X" queries
//   sweep(db)             closes whatever a path missed (listingVaultSweep)
//
// listings/{id} is always overwritten, never deleted and created again: the
// create triggers email the seller and alert saved searches.
// While a listing is open its content is in listings/{id}, readable by anyone,
// so callers that act for a user pass {sellerId} and someone else's private
// listing is never opened for them.

const crypto = require("node:crypto");
const {logger} = require("firebase-functions");
const {inCheckout} = require("./checkoutHold");

const PUBLIC = "listings";
const VAULT = "listingsPrivate";
const PRIVATE_STATUSES = ["hidden", "removed", "flagged"];
const LEASE_MS = 60 * 1000;
// A new listing is being filled in by the app or an upload: leave it alone
// until its photos are on and it has settled, or it was given up on.
const GRACE_REASONS = ["awaiting_payouts", "photos_missing", "awaiting_ship_from", "test_account"];
const GRACE_WITH_PHOTOS_MS = 2 * 60 * 1000;
const GRACE_MAX_MS = 30 * 60 * 1000;

const ms = (v) => v && typeof v.toMillis === "function" ? v.toMillis() : v instanceof Date ? v.getTime() : Number(v) || 0;
const isPlaceholder = (l) => !!l && l.unavailable === true;
const isPrivateStatus = (l) => !!l && !isPlaceholder(l) && PRIVATE_STATUSES.includes(String(l.status || "active"));
/** An update trigger saw a listing open or close, not a real change. */
const isVaultMove = (before, after) => isPlaceholder(before) || isPlaceholder(after);

/** Everything the public may know about a listing that isn't on sale. */
function placeholder(l) {
  return {status: "removed", unavailable: true, sellerId: l.sellerId || null,
    ...(l.createdAt ? {createdAt: l.createdAt} : {}), title: "Unavailable listing", photos: []};
}

/** The listing as it was, without the vault's own field. */
function strip(v) {
  if (!v) return v;
  const {_vault, ...l} = v;
  return l;
}

function inGrace(l, nowMs) {
  if (!l || l.status !== "hidden" || !GRACE_REASONS.includes(l.hiddenReason)) return false;
  const created = ms(l.createdAt);
  if (!created) return false;
  const age = nowMs - created;
  if (age >= GRACE_MAX_MS) return false;
  return !(Array.isArray(l.photos) && l.photos.length) || age < GRACE_WITH_PHOTOS_MS;
}

const refs = (db, id) => ({pub: db.doc(`${PUBLIC}/${id}`), priv: db.doc(`${VAULT}/${id}`)});
const liveLeases = (v, nowMs) => Object.fromEntries(Object.entries((v && v._vault && v._vault.leases) || {})
    .filter(([, until]) => Number(until) > nowMs));

/** A bank or wallet payment for this listing that hasn't settled (same rule as deleteListing). */
async function settling(tx, db, id, nowMs) {
  const s = await tx.get(db.collection("pendingOrders").where("listingId", "==", String(id)));
  const open = s.docs.filter((d) => ms(d.data().pendingUntil) > nowMs);
  if (!open.length) return false;
  const orders = await tx.getAll(...open.map((d) => db.doc(`orders/${d.id}`)));
  return orders.some((o) => !o.exists);
}

/** A listing was closed between opening it and reading it. withOpen starts over. */
class ClosedMidwayError extends Error {}
/** For code that must never act on a placeholder (a payment, a refund). */
function assertOpen(l) {
  if (isPlaceholder(l)) throw new ClosedMidwayError("listing closed while it was being changed");
}

/**
 * Move a non-public listing into the vault. Safe to call on any listing, any
 * number of times.
 * @param {object} db @param {string} id
 * @param {{token?: string, nowMs?: number}} [opts] token: the lease open() gave the caller
 * @return {Promise<string>} closed | already | public | missing | leased | in_checkout | settling | new
 */
async function close(db, id, opts = {}) {
  const {pub, priv} = refs(db, id);
  return db.runTransaction(async (tx) => {
    const nowMs = opts.nowMs || Date.now();
    const [ps, vs] = await Promise.all([tx.get(pub), tx.get(priv)]);
    const v = vs.exists ? vs.data() : null;
    const leases = liveLeases(v, nowMs);
    if (opts.token) delete leases[opts.token];
    const others = Object.keys(leases).length > 0;
    if (!ps.exists) {
      if (v && !others) tx.delete(priv);
      return "missing";
    }
    const l = ps.data();
    if (isPlaceholder(l)) {
      if (v && v._vault && v._vault.open && !others) tx.update(priv, {"_vault.open": false, "_vault.leases": {}});
      return "already";
    }
    if (others) {
      if (opts.token) tx.update(priv, {"_vault.leases": leases});
      return "leased";
    }
    // From here the public document is the truth, so a vault copy that isn't
    // being written now is stale.
    let skip = null;
    if (!isPrivateStatus(l)) skip = "public";
    else if (inCheckout(l, nowMs)) skip = "in_checkout";
    else if (inGrace(l, nowMs)) skip = "new";
    else if (await settling(tx, db, id, nowMs)) skip = "settling";
    if (skip) {
      if (v) tx.delete(priv);
      return skip;
    }
    tx.set(priv, {...strip(l), _vault: {at: nowMs, open: false, leases: {}}});
    tx.set(pub, placeholder(l));
    return "closed";
  });
}

/**
 * Put the full record back in listings/{id}. A non-public listing also gets a
 * lease so a sweep or another path's close() leaves it open until this one is done.
 * @param {object} db @param {string} id
 * @param {{sellerId?: string, leaseMs?: number, nowMs?: number}} [opts] sellerId: open only this seller's listing
 * @return {Promise<{token: (string|null), opened: boolean}>}
 */
async function open(db, id, opts = {}) {
  const {pub, priv} = refs(db, id);
  const none = {token: null, opened: false};
  const first = await pub.get();
  if (!first.exists) return none;
  if (opts.sellerId && first.data().sellerId !== opts.sellerId) return none;
  if (!isPlaceholder(first.data()) && !isPrivateStatus(first.data())) return none;
  const token = crypto.randomBytes(8).toString("hex");
  return db.runTransaction(async (tx) => {
    const nowMs = opts.nowMs || Date.now();
    const [ps, vs] = await Promise.all([tx.get(pub), tx.get(priv)]);
    if (!ps.exists) return none;
    const cur = ps.data();
    const closed = isPlaceholder(cur);
    if (!closed && !isPrivateStatus(cur)) return none;
    if (closed && !vs.exists) {
      logger.error("listingVault: placeholder without a private record", {listingId: id});
      return none;
    }
    const v = vs.exists ? vs.data() : null;
    const l = closed ? strip(v) : cur;
    const leases = {...liveLeases(v, nowMs), [token]: nowMs + (opts.leaseMs || LEASE_MS)};
    tx.set(priv, {...l, _vault: {at: (v && v._vault && v._vault.at) || nowMs, open: true, leases}});
    if (closed) tx.set(pub, l);
    return {token, opened: closed};
  });
}

/** close() that never throws: the sweep picks up what it couldn't do. */
async function settle(db, id, opts = {}) {
  if (db.noVault) return "public"; // the seller API sandbox: no client can read its listings
  try {
    if (!opts.token) {
      // Most listings are public and stay so: one read instead of a transaction.
      const s = await refs(db, id).pub.get();
      if (!s.exists || !isPrivateStatus(s.data())) return "public";
    }
    return await close(db, id, opts);
  } catch (e) {
    logger.warn("listingVault: close failed, the sweep will retry", {listingId: id, error: String(e && e.message || e)});
    return "failed";
  }
}

const inChunks = async (list, n, fn) => {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(...await Promise.all(list.slice(i, i + n).map(fn)));
  return out;
};
const closeMany = (db, ids) => inChunks([...new Set(ids)], 20, (id) => settle(db, id));

/**
 * Run fn with the full record in listings/{id}, then close it again if it
 * isn't public. With no id, or a listing that doesn't exist, fn just runs.
 */
async function withOpen(db, id, fn, opts = {}) {
  if (!id || db.noVault) return fn();
  for (let attempt = 0; ; attempt++) {
    const o = await open(db, id, opts);
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ClosedMidwayError) || attempt >= 2) throw e;
    } finally {
      await settle(db, id, {token: o.token});
    }
  }
}

/** Open every private listing matching build(collection). @return {Promise<Array<{id, token}>>} */
async function openWhere(db, build, opts = {}) {
  const s = await build(db.collection(VAULT)).get();
  return inChunks(s.docs, 20, async (d) => ({id: d.id, token: (await open(db, d.id, opts)).token}));
}

/** openWhere, run fn (its own query on listings now finds them), close them all. */
async function withOpenWhere(db, build, fn, opts = {}) {
  const opened = await openWhere(db, build, {leaseMs: 5 * LEASE_MS, ...opts});
  try {
    return await fn(opened.map((o) => o.id));
  } finally {
    await inChunks(opened, 20, (o) => settle(db, o.id, {token: o.token}));
  }
}

const snapLike = (ref, l, priv) => ({exists: !!l, id: ref.id, ref, private: priv, data: () => l || undefined,
  get: (f) => l ? l[f] : undefined});

/** The real listing, wherever it is. `tx` optional. Read only. */
async function get(db, id, tx) {
  const pub = db.doc(`${PUBLIC}/${id}`);
  const read = (r) => tx ? tx.get(r) : r.get();
  const s = await read(pub);
  if (db.noVault || !s.exists || !isPlaceholder(s.data())) return snapLike(pub, s.exists ? s.data() : null, false);
  const v = await read(db.doc(`${VAULT}/${id}`));
  return snapLike(pub, v.exists ? strip(v.data()) : s.data(), v.exists);
}

/** get() for a list of ids, in order. */
const getMany = (db, ids) => inChunks([...ids], 50, (id) => get(db, id));

/**
 * Rows read from both collections: placeholders out, private records in, each
 * listing once (the public document wins while one is open).
 * Public rows must carry `unavailable` (add it to any select()).
 */
function mergeRows(pubRows, privRows) {
  const out = new Map();
  for (const r of pubRows) if (!isPlaceholder(r)) out.set(r.id, r);
  for (const r of privRows) if (!out.has(r.id)) out.set(r.id, strip(r));
  return [...out.values()];
}

/**
 * Close anything a path missed. Reads only listings that are non-public and
 * still hold their content, plus vault records left open.
 * Placeholders have no price, so ordering by it leaves them out.
 */
async function sweep(db, {limit = 300, nowMs} = {}) {
  const [a, b, c] = await Promise.all([
    db.collection(PUBLIC).where("status", "in", ["hidden", "flagged"]).limit(limit).get(),
    db.collection(PUBLIC).where("status", "==", "removed").orderBy("ask").limit(limit).get(),
    db.collection(VAULT).where("_vault.open", "==", true).limit(limit).get(),
  ]);
  const ids = [...new Set([...a.docs, ...b.docs, ...c.docs].map((d) => d.id))];
  const r = {checked: ids.length};
  await inChunks(ids, 10, async (id) => {
    let k;
    try { k = await close(db, id, {nowMs}); } catch (e) {
      k = "failed";
      logger.error("listingVault sweep: close failed", {listingId: id, error: String(e && e.message || e)});
    }
    r[k] = (r[k] || 0) + 1;
  });
  return r;
}

module.exports = {PUBLIC, VAULT, PRIVATE_STATUSES, LEASE_MS, GRACE_WITH_PHOTOS_MS, GRACE_MAX_MS,
  isPlaceholder, isPrivateStatus, isVaultMove, placeholder, strip, inGrace, assertOpen, ClosedMidwayError,
  close, open, settle, closeMany, withOpen, openWhere, withOpenWhere, get, getMany, mergeRows, sweep};

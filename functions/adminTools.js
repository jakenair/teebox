/**
 * functions/adminTools.js: the Admin section's Inventory, Popular, Users and
 * Activity tabs, and everything they can do (2026-12-17).
 *
 * WHO: the same people as statsDashboard (teamStats claim, verified email);
 * everyone else gets "not-found". An action also looks the caller up in Auth at
 * that moment, so removing someone's access works at once.
 *
 * WHAT: pull / restore a listing, ban / unban an account, add / remove a
 * Featured Shop, refund an order in full (through refundOrder's own code, which
 * writes the log entry with the refund). Each needs a reason and is written to adminActions in the same
 * commit as the change. Nothing is deleted: a listing keeps its content and
 * remembers where it was (removedFrom), and restore or unban only brings back
 * what this page took down. Only a refund changes an order.
 */
"use strict";
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const crypto = require("crypto");
const A = require("./lib/adminData");
const vault = require("./lib/listingVault");
const {inCheckout} = require("./lib/checkoutHold");
const {allowed} = require("./statsDashboard")._internal;
const {RESEND_API_KEY, UNSUBSCRIBE_SECRET} = require("./lib/email");

const {defineSecret} = require("firebase-functions/params");
const {OPS_ALERT_WEBHOOK} = require("./opsAlert");

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_IDS = 100;
const LABEL = {live: "Live", held: "Held", sold: "Sold", removed: "Removed"};
const bad = (m) => new HttpsError("invalid-argument", m);
const no = (m) => new HttpsError("failed-precondition", m);

async function inChunks(list, size, fn) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(...await Promise.all(list.slice(i, i + size).map(fn)));
  return out;
}

const deps = () => ({db: admin.firestore(), auth: admin.auth(), mail: require("./lib/adminNoticeEmail").send,
  refund: (req, via) => require("./index")._runRefund(req, via)});
const FV = () => admin.firestore.FieldValue;

/** The audit entry. `write` is a transaction or batch, so it lands with the change or not at all. */
function log(write, db, who, action, type, targetId, reason, metadata) {
  write.set(db.collection("adminActions").doc(), {adminUid: who.uid, adminEmail: who.email, action, targetType: type, targetId, reason, metadata,
    performedAt: FV().serverTimestamp()});
}

/** Take one listing down. `why` is admin_takedown or admin_ban. */
async function takeDown(db, who, id, why, reason, batch) {
  return vault.withOpen(db, id, () => db.runTransaction(async (tx) => {
    const ref = db.doc(`listings/${id}`);
    const s = await tx.get(ref);
    if (!s.exists) return {id, ok: false, why: "This listing no longer exists."};
    const l = s.data();
    vault.assertOpen(l);
    const title = String(l.title || "Untitled").slice(0, 140);
    const status = l.status || "active";
    if (!A.PULLABLE.includes(status)) return {id, ok: false, title, why: status === "sold" ? "It has sold." : "It is already down."};
    const from = status === "pending" ? "active" : status;
    tx.update(ref, {status: "removed", removedReason: why, removedBy: "admin", removedFrom: from, removedAt: FV().serverTimestamp(), updatedAt: FV().serverTimestamp()});
    if (why === "admin_takedown") {
      log(tx, db, who, "pull_listing", "listing", id, reason, {sellerId: String(l.sellerId || ""), title, before: LABEL[A.bucketOf(status)], after: "Removed", batch});
    }
    return {id, ok: true, title, sellerId: String(l.sellerId || ""), paying: inCheckout(l, Date.now())};
  }));
}

const CANT = {payouts: "The seller hasn't finished payouts, so it can't go live yet.", no_photos: "It has no photos.", sold: "It has sold.",
  auth_rejected: "It didn't pass its authenticity review."};

/** Put one listing back where it was. Only for what this page took down. */
async function putBack(db, who, id, only, reason, batch) {
  const {restoreTo, REASON, HOLD} = require("./setListingRemoved")._internal;
  const shipFromHold = require("./lib/shipFromHold");
  try {
    return await vault.withOpen(db, id, () => db.runTransaction(async (tx) => {
      const ref = db.doc(`listings/${id}`);
      const s = await tx.get(ref);
      if (!s.exists) return {id, ok: false, why: "This listing no longer exists."};
      const l = s.data();
      vault.assertOpen(l);
      const title = String(l.title || "Untitled").slice(0, 140);
      if (!A.canRestore(l) || (only && l.removedReason !== only)) {
        return {id, ok: false, title, why: l.status === "removed" ? "It wasn't taken down from this page, so it can't be put back here." : "It isn't down."};
      }
      const seller = String(l.sellerId || "");
      const u = (await tx.get(db.doc(`users/${seller}`))).data() || {};
      if (u.banned === true) return {id, ok: false, title, why: "The seller is banned. Unban them first."};
      // Same checks as a seller putting their own listing back.
      const dest = await restoreTo(tx, db, seller, {...l, removedReason: REASON}, Date.now());
      const to = dest === HOLD ? "hidden" : dest;
      tx.update(ref, {status: to, removedReason: FV().delete(), removedBy: FV().delete(), removedFrom: FV().delete(), removedAt: FV().delete(),
        ...(to === "active" ? {hiddenReason: FV().delete()} : {}),
        ...(dest === HOLD ? {hiddenReason: shipFromHold.REASON, awaitingSince: FV().serverTimestamp(), shipFromNoticeAt: FV().delete()} : {}), updatedAt: FV().serverTimestamp()});
      if (!only) log(tx, db, who, "restore_listing", "listing", id, reason, {sellerId: seller, title, before: "Removed", after: LABEL[A.bucketOf(to)], batch});
      return {id, ok: true, title, sellerId: seller, live: to === "active"};
    }));
  } catch (e) {
    const r = e && e.details && e.details.reason;
    if (e instanceof HttpsError) return {id, ok: false, why: CANT[r] || "It can't be put back right now."};
    throw e;
  }
}

/** One bad listing must not stop the rest. */
const safely = (fn) => async (id) => {
  try { return await fn(id); } catch (e) {
    logger.error("adminTools: listing step failed", {listingId: id, error: String(e && e.message || e)});
    return {id, ok: false, why: "Something went wrong. Try this one again."};
  }
};

async function mailed(mail, o) {
  try { return await mail(o); } catch (e) {
    logger.error("adminTools: email failed", {kind: o.kind, uid: o.uid, error: String(e && e.message || e)});
    return false;
  }
}

async function pull(d, who, x) {
  const ids = idsOf(d); const reason = reasonOf(d); const batch = crypto.randomUUID();
  const done = await inChunks(ids, 10, safely((id) => takeDown(x.db, who, id, "admin_takedown", reason, batch)));
  const bySeller = new Map();
  for (const r of done) if (r.ok && r.sellerId) bySeller.set(r.sellerId, [...(bySeller.get(r.sellerId) || []), r.title]);
  // One email per seller, however many of their listings came down together.
  const sent = await inChunks([...bySeller], 5, ([uid, titles]) => mailed(x.mail, {kind: "pulled", uid, titles, reason, key: `admin-pull-${batch}-${uid}`}));
  return {results: done.map(({sellerId, ...r}) => r), emails: {sent: sent.filter(Boolean).length, of: sent.length}};
}

async function restore(d, who, x) {
  const ids = idsOf(d); const reason = reasonOf(d); const batch = crypto.randomUUID();
  return {results: (await inChunks(ids, 10, safely((id) => putBack(x.db, who, id, null, reason, batch)))).map(({sellerId, ...r}) => r)};
}

/** The account, or a refusal in words. */
async function target(x, uid) {
  if (typeof uid !== "string" || !ID.test(uid)) throw bad("Choose an account.");
  try { return await x.auth.getUser(uid); } catch (_e) { throw new HttpsError("not-found", "That account no longer exists."); }
}
const nameOf = async (db, uid, u) => String(((await db.doc(`profiles/${uid}`).get()).data() || {}).displayName || u.displayName || "No name").slice(0, 60);

/** Ids of a seller's listings, wherever they are kept, that pass `f`. */
async function sellerListings(db, uid, f) {
  const got = await Promise.all(["listings", vault.VAULT].map((c) => db.collection(c).where("sellerId", "==", uid)
      .select("status", "removedReason", "removedFrom", "removedBy", "unavailable").get()));
  return vault.mergeRows(...got.map((s) => s.docs.map((d) => ({id: d.id, ...d.data()})))).filter(f).map((l) => l.id);
}

async function ban(d, who, x) {
  const {db, auth} = x; const reason = reasonOf(d); const uid = d.uid;
  const t = await target(x, uid);
  if (uid === who.uid) throw no("You can't ban yourself.");
  if (A.isAdminClaims(t.customClaims)) throw no("This account belongs to an admin. Admins can't ban each other.");
  const name = await nameOf(db, uid, t);
  const first = await db.runTransaction(async (tx) => {
    const uref = db.doc(`users/${uid}`); const fref = db.doc(`featuredShops/${uid}`);
    const [u, f] = await Promise.all([tx.get(uref), tx.get(fref)]);
    if ((u.data() || {}).banned === true) return false;
    const featured = f.exists && f.data().active === true;
    tx.set(uref, {banned: true, bannedAt: FV().serverTimestamp(), banReason: reason, banRecord: {by: "admin", wasDisabled: t.disabled === true, featured}}, {merge: true});
    if (featured) tx.update(fref, {active: false, updatedBy: who.uid, updatedAt: FV().serverTimestamp()});
    log(tx, db, who, "ban_user", "user", uid, reason, {name, before: "Active", after: "Banned"});
    return true;
  });
  // Already banned: finish anything an earlier try left undone, nothing more.
  await auth.updateUser(uid, {disabled: true});
  await auth.revokeRefreshTokens(uid);
  const ids = await sellerListings(db, uid, (l) => A.PULLABLE.includes(l.status || "active"));
  const down = await inChunks(ids, 20, safely((id) => takeDown(db, who, id, "admin_ban", reason)));
  const open = await A.openOrders(db, uid);
  const emailed = first ? await mailed(x.mail, {kind: "banned", uid, reason, key: `admin-ban-${uid}-${Date.now()}`, to: t.email}) : false;
  return {already: !first, pulled: down.filter((r) => r.ok).length, failed: down.filter((r) => !r.ok).length, openOrders: open.length, emailed};
}

async function unban(d, who, x) {
  const {db, auth} = x; const reason = reasonOf(d); const uid = d.uid;
  const t = await target(x, uid);
  const name = await nameOf(db, uid, t);
  const rec = await db.runTransaction(async (tx) => {
    const uref = db.doc(`users/${uid}`); const fref = db.doc(`featuredShops/${uid}`);
    const [us, f] = await Promise.all([tx.get(uref), tx.get(fref)]);
    const u = us.data() || {};
    if (u.banned !== true) throw no("This account isn't banned.");
    const r = u.banRecord || {};
    tx.update(uref, {banned: false, unbannedAt: FV().serverTimestamp(), banReason: FV().delete(), banRecord: FV().delete()});
    if (r.featured && f.exists) tx.update(fref, {active: true, updatedBy: who.uid, updatedAt: FV().serverTimestamp()});
    log(tx, db, who, "unban_user", "user", uid, reason, {name, before: "Banned", after: "Active"});
    return r;
  });
  // Only undo a sign-in block that the ban itself put there.
  const signIn = !t.disabled || (rec.by === "admin" && !rec.wasDisabled);
  if (signIn && t.disabled) await auth.updateUser(uid, {disabled: false});
  const ids = await sellerListings(db, uid, (l) => l.removedReason === "admin_ban" && A.canRestore(l));
  const back = await inChunks(ids, 20, safely((id) => putBack(db, who, id, "admin_ban", reason)));
  return {restored: back.filter((r) => r.ok).length, failed: back.filter((r) => !r.ok).length, signIn};
}

async function feature(d, who, x) {
  const {db} = x; const reason = reasonOf(d); const uid = d.uid; const on = d.on === true;
  const t = await target(x, uid);
  const name = await nameOf(db, uid, t);
  const last = on ? await db.collection("featuredShops").orderBy("sortOrder", "desc").limit(1).get() : null;
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`featuredShops/${uid}`);
    const [f, u] = await Promise.all([tx.get(ref), tx.get(db.doc(`users/${uid}`))]);
    const now = f.exists && f.data().active === true;
    if (now === on) throw no(on ? "This shop is already featured." : "This shop isn't featured.");
    if (on && (u.data() || {}).banned === true) throw no("This account is banned.");
    const stamp = {active: on, updatedBy: who.uid, updatedAt: FV().serverTimestamp()};
    if (f.exists) tx.update(ref, stamp);
    else tx.set(ref, {sellerId: uid, displayName: name, logoUrl: "", sortOrder: (last.empty ? 0 : Number(last.docs[0].get("sortOrder")) || 0) + 1, ...stamp});
    log(tx, db, who, on ? "feature_shop" : "unfeature_shop", "user", uid, reason, {name, before: on ? "Not featured" : "Featured", after: on ? "Featured" : "Not featured"});
  });
  return {featured: on};
}

/** Money moves only within 5 minutes of signing in, like refundOrder's own admin path. */
const FRESH_SECS = 300;
function mustBeFresh(auth) {
  const t = auth && auth.token && auth.token.auth_time;
  if (!(Math.floor(Date.now() / 1000) - Number(t || NaN) <= FRESH_SECS)) {
    throw new HttpsError("failed-precondition", "Please sign in again to refund this order. Nothing was refunded.", {reauthRequired: true});
  }
}

async function refund(d, who, x, req) {
  mustBeFresh(req.auth);
  const reason = reasonOf(d);
  if (typeof d.orderId !== "string" || !ID.test(d.orderId)) throw bad("Choose an order.");
  const r = await x.refund({auth: req.auth, rawRequest: req.rawRequest, data: {orderId: d.orderId}}, {...who, reason});
  return {already: r.alreadyRefunded === true, busy: r.inProgress === true, cents: r.amountCents, relisted: r.relisted === true};
}

function reasonOf(d) {
  const r = String(d.reason || "").replace(/\s+/g, " ").trim();
  if (r.length < 3) throw bad("Write a short reason.");
  if (r.length > 300) throw bad("Keep the reason under 300 characters.");
  return r;
}
function idsOf(d) {
  const ids = [...new Set(Array.isArray(d.ids) ? d.ids : [])];
  if (!ids.length || ids.length > MAX_IDS || !ids.every((i) => typeof i === "string" && ID.test(i))) throw bad(`Choose 1 to ${MAX_IDS} listings.`);
  return ids;
}

/** Live synced-listing limit for one seller's connected stores (null = back to the default). */
async function storeCap(d, who, x) {
  const {db} = x; const reason = reasonOf(d); const uid = d.uid;
  const t = await target(x, uid);
  const name = await nameOf(db, uid, t);
  const cap = d.cap === null ? null : Number.isInteger(d.cap) ? d.cap : NaN;
  try {
    return await db.runTransaction((tx) => require("./lib/storeSync/admin").setCap(tx, db, {uid, cap, who, reason, name, serverNow: FV().serverTimestamp()}));
  } catch (e) { if (e.code === "bad_cap" || e.code === "same_cap") throw no(e.message); throw e; }
}

const ACTIONS = {pull, restore, ban, unban, feature, refund, storeCap};
const READS = {
  inventory: (d, x, now) => A.inventory(x.db, d, now),
  popular: (d, x, now) => A.popular(x.db, x.auth, d, now),
  users: (d, x, now) => A.users(x.db, x.auth, d, now),
  activity: (d, x) => A.activity(x.db, d, admin.firestore.Timestamp),
  user: async (d, x, now) => {
    const u = typeof d.uid === "string" && ID.test(d.uid) ? await A.user(x.db, x.auth, d.uid, now) : null;
    if (!u) throw new HttpsError("not-found", "That account no longer exists.");
    try { u.stores = await require("./lib/storeSync/admin").storeInfo(x.db, d.uid); } catch (_e) { u.stores = null; } // never blocks the page
    return u;
  },
};
const has = (o, k) => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);

async function handle(req, x) {
  if (!allowed(req.auth)) throw new HttpsError("not-found", "Not found");
  const d = req.data || {};
  if (has(READS, d.op)) {
    if (d.fresh === true) A.clear();
    return READS[d.op](d, x, Date.now());
  }
  if (!has(ACTIONS, d.op)) throw bad("Unknown request.");
  const me = await x.auth.getUser(req.auth.uid).catch(() => null);
  if (!me || me.disabled || (me.customClaims || {}).teamStats !== true) throw new HttpsError("not-found", "Not found");
  try {
    const out = await ACTIONS[d.op](d, {uid: me.uid, email: me.email || ""}, x, req);
    logger.info("adminTools action", {op: d.op, by: me.uid});
    return out;
  } finally {
    A.clear();
  }
}

exports.adminTools = onCall({region: "us-central1", memory: "512MiB", cpu: 1, timeoutSeconds: 540, maxInstances: 3, secrets: [RESEND_API_KEY, UNSUBSCRIBE_SECRET, defineSecret("STRIPE_SECRET_KEY"), require("./lib/analytics").posthogSecret, OPS_ALERT_WEBHOOK]},
    (req) => handle(req, deps()));
Object.defineProperty(exports, "_internal", {value: {handle}});

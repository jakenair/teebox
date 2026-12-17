"use strict";
// Clubs and bags need the seller's ship-from address before they can be sold
// (founder, 2026-11-23). The web Sell form asks for it first. A club or bag
// without one is saved hidden/awaiting_ship_from and publishes when the
// address is added: at once when the web or the /ship-from/ page saves it,
// else on the half-hourly sweep. No onUpdate trigger (#34).
//
// 2026-12-17: the check ran only when a listing was created, so one listed
// before 2026-11-23 stayed live without an address and a buyer was refused.
//   holdIfNeeded   a listing that was just created
//   recheck        a listing some other path just put live (put back, relist
//                  after a refund, photo retry, cleared flag, approval, edit)
//   holdLive       once a day, every live club and bag (renewals, an address
//                  the seller removed, anything a path missed)
//   noticeHeld     tells each seller once, from the half-hourly sweep
const {logger} = require("firebase-functions");
const {hasShipFrom, needsShipFrom} = require("./buyable");
const {inCheckout} = require("./checkoutHold");
const vault = require("./listingVault");

const REASON = "awaiting_ship_from";
const DAILY_HOUR = 4; // Central
const HOLD_CAP = 20; // the daily check never hides more than this in one run
const SHIP_FROM_URL = "https://teeboxmarket.com/ship-from/";

/** Publish one seller's held listings if the address is there now. @return {Promise<number>} */
async function publishHeld(db, FieldValue, uid) {
  const us = await db.collection("users").doc(uid).get();
  const u = us.exists ? us.data() : null;
  if (!hasShipFrom(u)) return 0;
  const held = (c) => c.where("sellerId", "==", uid).where("status", "==", "hidden")
      .where("hiddenReason", "==", REASON).limit(200);
  return vault.withOpenWhere(db, held, () => publishOpen(db, FieldValue, held(db.collection("listings"))));
}

async function publishOpen(db, FieldValue, query) {
  const snap = await query.get();
  if (snap.empty) return 0;
  const now = Date.now();
  const batch = db.batch();
  let live = 0;
  snap.docs.forEach((d) => {
    const l = d.data();
    const expired = l.expiresAt && l.expiresAt.toMillis && l.expiresAt.toMillis() < now;
    // 2026-11-30: a seller who can't take payment yet publishes too
    // (live before payouts); it can't be bought until charges enable.
    if (!expired) live++;
    batch.update(d.ref, {status: expired ? "expired" : "active", hiddenReason: FieldValue.delete(), hiddenAt: FieldValue.delete(),
      shipFromNoticeAt: FieldValue.delete(),
      ...(expired ? {} : {publishedAt: FieldValue.serverTimestamp()}), updatedAt: FieldValue.serverTimestamp()});
  });
  await batch.commit();
  return live;
}

/**
 * Every seller with held listings (small set): publish the ones whose address
 * is there now, and with `notice` tell the others.
 * @return {Promise<number>} listings published
 */
async function sweep(db, FieldValue, notice) {
  const snaps = await Promise.all(["listings", vault.VAULT].map((c) =>
    db.collection(c).where("status", "==", "hidden").where("hiddenReason", "==", REASON).limit(200).get()));
  const bySeller = new Map();
  for (const d of snaps.flatMap((s) => s.docs)) {
    const uid = String(d.data().sellerId || "");
    if (!uid) continue;
    if (!bySeller.has(uid)) bySeller.set(uid, new Map());
    // A record being worked on is in both collections; the private one wins.
    bySeller.get(uid).set(d.id, d);
  }
  let n = 0;
  for (const [uid, docs] of bySeller) {
    const live = await publishHeld(db, FieldValue, uid);
    n += live;
    if (live || !notice) continue;
    try { await noticeHeld(db, FieldValue, uid, [...docs.values()], notice); } catch (e) {
      logger.warn("shipFromHold: notice failed", {uid, error: String(e && e.message || e)});
    }
  }
  return n;
}

const centralHour = (nowMs) => Number(new Intl.DateTimeFormat("en-US",
    {timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23"}).format(new Date(nowMs)));

/**
 * Tell a seller, once, that their listings wait for an address: in-app and
 * email, 8 AM to 9 PM Central. Once per hold: while any of their held listings
 * carries the stamp, nothing more is sent; publishing clears it.
 * deps: {notify, lookupUser, emailFor, isTestUid, nowMs?}
 * @return {Promise<boolean>} true when sent
 */
async function noticeHeld(db, FieldValue, uid, docs, deps) {
  const hour = centralHour(deps.nowMs || Date.now());
  if (hour < 8 || hour >= 21) return false;
  if (!docs.length || docs.some((d) => d.data().shipFromNoticeAt)) return false;
  const seller = await deps.lookupUser(uid);
  // Saved since the sweep looked: the next run publishes them.
  if (hasShipFrom(seller) || await deps.isTestUid(uid)) return false;
  // Stamped first: a send that fails halfway is never repeated.
  const batch = db.batch();
  docs.forEach((d) => batch.update(d.ref, {shipFromNoticeAt: FieldValue.serverTimestamp()}));
  await batch.commit();
  const n = docs.length;
  const listings = docs.map((d) => ({id: d.id, title: d.data().title || "Untitled"}));
  await deps.notify({
    recipientUid: uid,
    inApp: {
      type: "listings_need_ship_from",
      title: n === 1 ? "Your listing needs a ship-from address" : `${n} listings need a ship-from address`,
      body: `Add it at teeboxmarket.com/ship-from and ${n === 1 ? "it goes" : "they go"} back on sale automatically.`,
      listingId: listings[0].id, url: SHIP_FROM_URL,
    },
    email: deps.emailFor({templateName: "SellerShipFromNeeded", to: seller.email, uid,
      ctx: {user: seller, listings, shipFromUrl: SHIP_FROM_URL}}),
  });
  logger.info("shipFromHold: seller told", {uid, listings: n});
  return true;
}

/** Hide a live club or bag whose seller has no address. Never one in a checkout. @return {Promise<boolean>} */
async function holdIfNeeded(db, FieldValue, ref, user) {
  return db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const l = s.exists ? s.data() : null;
    if (!l || l.status !== "active" || !needsShipFrom(l) || hasShipFrom(user)) return false;
    if (inCheckout(l, Date.now())) return false;
    tx.update(ref, {status: "hidden", hiddenReason: REASON, awaitingSince: FieldValue.serverTimestamp(),
      shipFromNoticeAt: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()});
    return true;
  });
}

/**
 * Call after anything that may have put a listing live. Never throws: checkout
 * refuses the sale meanwhile and the daily check catches what this missed.
 * @return {Promise<boolean>} true when the listing is now held
 */
async function recheck(db, FieldValue, listingId) {
  if (!listingId || db.noVault) return false; // the API sandbox sells nothing
  try {
    const ref = db.collection("listings").doc(String(listingId));
    const s = await ref.get();
    const l = s.exists ? s.data() : null;
    if (!l || l.status !== "active" || !l.sellerId || !needsShipFrom(l)) return false;
    const us = await db.collection("users").doc(l.sellerId).get();
    const held = await holdIfNeeded(db, FieldValue, ref, us.exists ? us.data() : null);
    if (held) {
      logger.info("shipFromHold: held", {listingId, sellerId: l.sellerId});
      await vault.settle(db, String(listingId));
    }
    return held;
  } catch (e) {
    logger.error("shipFromHold: recheck failed", {listingId, error: String(e && e.message || e)});
    return false;
  }
}

/**
 * Daily: hold every live club and bag whose seller has no address. Over the
 * cap it holds none and alerts, because that many at once means a mistake
 * here, not sellers without an address.
 * deps: {alert(title, details)}
 * @return {Promise<{checked: number, missing: number, held: number, capped: boolean}>}
 */
async function holdLive(db, FieldValue, deps) {
  const snap = await db.collection("listings").where("status", "==", "active").get();
  const now = Date.now();
  const live = snap.docs.filter((d) => d.data().sellerId && needsShipFrom(d.data()));
  const uids = [...new Set(live.map((d) => d.data().sellerId))];
  const users = new Map();
  for (let i = 0; i < uids.length; i += 100) {
    const got = await db.getAll(...uids.slice(i, i + 100).map((u) => db.collection("users").doc(u)));
    got.forEach((s) => users.set(s.id, s.exists ? s.data() : null));
  }
  const missing = live.filter((d) => !hasShipFrom(users.get(d.data().sellerId)) && !inCheckout(d.data(), now));
  const out = {checked: live.length, missing: missing.length, held: 0, capped: missing.length > HOLD_CAP};
  if (out.capped) {
    await deps.alert("Ship-from check stopped: too many listings at once. None were hidden.",
        {wouldHide: missing.length, cap: HOLD_CAP, sellers: new Set(missing.map((d) => d.data().sellerId)).size});
    return out;
  }
  for (const d of missing) {
    try {
      // The address as it is now, not as it was when the run started.
      const us = await db.collection("users").doc(d.data().sellerId).get();
      if (!await holdIfNeeded(db, FieldValue, d.ref, us.exists ? us.data() : null)) continue;
      out.held++;
      await vault.settle(db, d.id);
    } catch (e) {
      logger.error("shipFromHold: daily hold failed", {listingId: d.id, error: String(e && e.message || e)});
    }
  }
  return out;
}

const centralDay = (nowMs) => new Intl.DateTimeFormat("en-CA", {timeZone: "America/Chicago"}).format(new Date(nowMs));

/**
 * holdLive once a day, on the first run at or after 4 AM Central. Called by
 * the half-hourly job (hideUnonboardedListings is paused in production, so it
 * can't live there). The day is recorded only after a run that finished, so a
 * failed one is tried again half an hour later.
 * @return {Promise<object|null>} holdLive's result, or null when not due
 */
async function dailyHold(db, FieldValue, deps) {
  const nowMs = deps.nowMs || Date.now();
  if (centralHour(nowMs) < DAILY_HOUR) return null;
  const ref = db.doc("config/shipFromDaily");
  const day = centralDay(nowMs);
  const s = await ref.get();
  if (s.exists && s.data().day === day) return null;
  const r = await holdLive(db, FieldValue, deps);
  await ref.set({day, ...r, at: FieldValue.serverTimestamp()});
  logger.info("shipFromHold: daily check", {day, ...r});
  return r;
}

module.exports = {dailyHold, REASON, HOLD_CAP, SHIP_FROM_URL, publishHeld, sweep, noticeHeld, holdIfNeeded, recheck, holdLive};

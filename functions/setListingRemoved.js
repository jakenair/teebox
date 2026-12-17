/**
 * functions/setListingRemoved.js: the seller takes their own listing down, or
 * puts it back (2026-12-14, My Shop "Remove listing").
 *
 * Nothing is deleted: the listing keeps its photos, text and price and becomes
 * status "removed", removedReason "seller_removed". Only that reason can be put
 * back, so an admin takedown, a ban or an eBay sale can never be undone here.
 * A listing buyers couldn't see (hidden, flagged, expired) can be removed too;
 * removedFrom remembers that, and it goes back as it was, never straight live.
 * Refused while a buyer is paying, with the same checks as deleteListing.
 *
 * Input:  {listingId, removed: true|false}
 * Output: {ok: true, status, needsShipFrom?: true}
 */
"use strict";
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const {inCheckout} = require("./lib/checkoutHold");
const vault = require("./lib/listingVault");
const {hasShipFrom, needsShipFrom} = require("./lib/buyable");
const shipFromHold = require("./lib/shipFromHold");

const REASON = "seller_removed";
const HOLD = "hold"; // restoreTo: hidden until there is a ship-from address
const REMOVABLE = ["active", "pending", "hidden", "flagged", "expired"];
const BLOCKED = "This item is in a buyer's checkout. Try again in a few minutes.";
const no = (msg, reason) => new HttpsError("failed-precondition", msg, {reason});

/** Throws unless this listing can come off sale now. */
async function checkRemovable(tx, db, listingId, l, now) {
  const s = l.status || "active";
  if (s === "sold") throw no("This listing has sold.", "sold");
  if (inCheckout(l, now)) throw no(BLOCKED, "in_checkout");
  // A checkout whose window has lapsed ("pending") doesn't block.
  if (!REMOVABLE.includes(s)) throw no("This listing can't be removed right now.", "bad_status");
  // A bank payment still settling keeps its own record (same as deleteListing).
  const settling = await tx.get(db.collection("pendingOrders").where("listingId", "==", listingId));
  const open = settling.docs.filter((d) => {
    const until = d.data().pendingUntil;
    return until && until.toMillis() > now;
  });
  if (!open.length) return;
  const orders = await tx.getAll(...open.map((d) => db.doc(`orders/${d.id}`)));
  if (orders.some((o) => !o.exists)) throw no(BLOCKED, "payment_processing");
}

/** The status this listing goes back to. Throws unless this seller can put it back now. */
async function restoreTo(tx, db, uid, l, now) {
  if (l.removedReason !== REASON) throw no("TeeBox took this listing down, so it can't be put back from here.", "not_seller_removed");
  if (l.authReviewState === "rejected") throw no("This listing didn't pass its authenticity review.", "auth_rejected");
  if (Number(l.quantitySold || 0) >= Math.max(1, Number(l.quantity || 1))) throw no("This listing has sold.", "sold");
  const u = (await tx.get(db.doc(`users/${uid}`))).data() || {};
  const until = u.suspendedUntil && u.suspendedUntil.toMillis ? u.suspendedUntil.toMillis() : 0;
  if (u.banned === true || until > now) throw new HttpsError("permission-denied", "This account can't list right now.");
  const ready = u.stripeChargesEnabled === true;
  const from = l.removedFrom;
  if (from === "expired") return "expired";
  if (from === "flagged" && l.moderationFlags) return "flagged"; // still waiting for its review
  // Hidden only for missing payouts, and payouts are set up now: it can go live.
  if (from === "hidden" && !(ready && ["awaiting_payouts", "payouts_pending"].includes(l.hiddenReason))) return "hidden";
  if (!Array.isArray(l.photos) || !l.photos.length) throw no("Add a photo before putting this listing back.", "no_photos");
  if (!ready) throw no("Finish setting up payouts, then put this listing back.", "payouts");
  // A club or bag waits for the seller's address instead (2026-12-17).
  if (needsShipFrom(l) && !hasShipFrom(u)) return HOLD;
  return "active";
}

exports.setListingRemoved = onCall(
    {region: "us-central1", memory: "256MiB", timeoutSeconds: 30, maxInstances: 20},
    async (req) => {
      if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
      const uid = req.auth.uid;
      const {listingId, removed} = req.data || {};
      if (typeof listingId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(listingId)) throw new HttpsError("invalid-argument", "listingId required");
      if (typeof removed !== "boolean") throw new HttpsError("invalid-argument", "removed must be true or false");
      const db = admin.firestore();
      const FV = admin.firestore.FieldValue;
      const ref = db.doc(`listings/${listingId}`);
      let needsShipFromNow = false;
      const status = await vault.withOpen(db, listingId, () => db.runTransaction(async (tx) => {
        needsShipFromNow = false; // a retried transaction starts over
        const snap = await tx.get(ref);
        if (!snap.exists) throw new HttpsError("not-found", "Listing not found.");
        const l = snap.data();
        if (l.sellerId === uid) vault.assertOpen(l);
        if (l.sellerId !== uid) throw new HttpsError("permission-denied", "You can only change your own listings.");
        const isRemoved = l.status === "removed";
        if (isRemoved === removed) return l.status || "active"; // already so: a double tap is fine
        const now = Date.now();
        if (removed) {
          await checkRemovable(tx, db, listingId, l, now);
          tx.update(ref, {status: "removed", removedReason: REASON, removedAt: FV.serverTimestamp(),
            removedFrom: !l.status || l.status === "pending" ? "active" : l.status, updatedAt: FV.serverTimestamp()});
          return "removed";
        }
        const dest = await restoreTo(tx, db, uid, l, now);
        const to = dest === HOLD ? "hidden" : dest;
        needsShipFromNow = dest === HOLD || (to === "hidden" && l.hiddenReason === shipFromHold.REASON);
        tx.update(ref, {status: to, removedReason: FV.delete(), removedAt: FV.delete(), removedFrom: FV.delete(),
          ...(to === "active" ? {hiddenReason: FV.delete()} : {}),
          ...(dest === HOLD ? {hiddenReason: shipFromHold.REASON, awaitingSince: FV.serverTimestamp(), shipFromNoticeAt: FV.delete()} : {}), updatedAt: FV.serverTimestamp()});
        return to;
      }), {sellerId: uid});
      logger.info("setListingRemoved", {listingId, uid, removed, status});
      return {ok: true, status, ...(needsShipFromNow ? {needsShipFrom: true} : {})};
    });
// For adminTools. Not enumerable, so index.js never exports it as a function.
Object.defineProperty(exports, "_internal", {value: {restoreTo, REASON, HOLD}});

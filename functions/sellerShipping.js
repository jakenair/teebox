/**
 * functions/sellerShipping.js — seller-set shipping terms (2026-12-12).
 *   setShippingTerms  callable, signed-in seller: set the shop default, or one
 *                     listing's own terms. See lib/shippingTerms.js for what
 *                     the terms mean. Charges nobody; it only stores the choice
 *                     that createPaymentIntent and the estimate read.
 */
"use strict";
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const ST = require("./lib/shippingTerms");

const LOCKED = ["sold", "pending_payment"];

/**
 * @param {object} db
 * @param {object} FV FieldValue
 * @param {string} uid the signed-in seller
 * @param {{scope: string, listingId?: string, mode: string, flatCents?: number}} d
 * @return {Promise<object>}
 */
async function setTerms(db, FV, uid, d) {
  const scope = String((d && d.scope) || "");
  // "default" on a listing clears its own terms so the shop default applies again.
  const clear = scope === "listing" && d.mode === "default";
  const terms = clear ? null : ST.normalize(d);
  if (!clear && !terms) {
    const lo = ST.MIN_FLAT_CENTS / 100; const hi = ST.MAX_FLAT_CENTS / 100;
    throw new HttpsError("invalid-argument",
        "Choose carrier rate, a flat price from $" + lo + " to $" + hi + ", or free shipping.");
  }
  const value = clear ? FV.delete() : {...terms, updatedAt: FV.serverTimestamp()};
  if (scope === "shop") {
    // mergeFields replaces the whole field: a plain merge would leave an old flat price behind.
    await db.collection("users").doc(uid).set({shippingDefault: value}, {mergeFields: ["shippingDefault"]});
    return {ok: true, scope, terms};
  }
  if (scope !== "listing") throw new HttpsError("invalid-argument", "scope must be shop or listing.");
  const listingId = String(d.listingId || "");
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(listingId)) throw new HttpsError("invalid-argument", "listingId required.");
  const ref = db.collection("listings").doc(listingId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const l = snap.exists ? snap.data() : null;
    if (!l) throw new HttpsError("not-found", "Listing not found.");
    if (l.sellerId !== uid) throw new HttpsError("permission-denied", "You can only change your own listings.");
    // A sale in flight was priced on the old terms; don't move them under it.
    const held = l.status === "pending" && l.pendingUntil && l.pendingUntil.toMillis && l.pendingUntil.toMillis() > Date.now();
    if (LOCKED.includes(l.status) || held) {
      throw new HttpsError("failed-precondition", "This listing is being bought right now. Try again in a few minutes.");
    }
    tx.update(ref, {shipping: value, updatedAt: FV.serverTimestamp()});
  });
  return {ok: true, scope, listingId, terms};
}

exports.setShippingTerms = onCall(
    {region: "us-central1", memory: "256MiB", timeoutSeconds: 30, maxInstances: 5},
    async (req) => {
      if (!req.auth) throw new HttpsError("unauthenticated", "Sign in required.");
      return setTerms(admin.firestore(), admin.firestore.FieldValue, req.auth.uid, req.data || {});
    },
);

module.exports._internal = {setTerms};

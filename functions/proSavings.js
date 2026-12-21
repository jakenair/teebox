"use strict";
// proSavingsEstimate (callable, 2026-12-21): the My Shop "Upgrade to Pro"
// card's real numbers. The signed-in seller's own paid orders from the last
// 30 days, at the standard 8.5% vs Pro's 6% ($1.70 minimum, never above
// standard). Reads only the caller's orders; returns totals, no buyer data.
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const {proSavingsFromOrders} = require("./lib/fees");

exports.proSavingsEstimate = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in required.");
  const uid = request.auth.uid;
  const db = admin.firestore();
  const nowMs = Date.now();
  const since = admin.firestore.Timestamp.fromMillis(nowMs - 30 * 86400000);
  // Index orders (sellerId, createdAt desc) already exists.
  const snap = await db.collection("orders").where("sellerId", "==", uid)
      .where("createdAt", ">=", since).orderBy("createdAt", "desc").limit(1000).get();
  const orders = snap.docs.map((d) => {
    const x = d.data();
    const ts = x.createdAt && typeof x.createdAt.toMillis === "function" ? x.createdAt.toMillis() : 0;
    return {itemCents: x.itemCents, unitPriceCents: x.unitPriceCents, amountCents: x.amountCents,
      status: x.status, livemode: x.livemode, createdAtMs: ts};
  });
  const u = await db.doc(`users/${uid}`).get();
  const tier = u.exists && u.get("tier") === "pro" ? "pro" : "free";
  return {tier, ...proSavingsFromOrders(orders, nowMs, 30)};
});

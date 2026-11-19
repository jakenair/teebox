#!/usr/bin/env node
/* Make Offer end-to-end proof (2026-11-20). READ-ONLY: this script never
 * writes to Firestore, Stripe or Resend. Jake drives the app; this checks.
 *
 * Runbook (live, real money, refunded at the end):
 *   0. Seller = Jake's payout-ready account. Pick his $5 test listing.
 *      Buyer = a separate SIGNED-IN account (offers need sign-in; guests
 *      can't pay offers). Offers must be below the ask, so on a $5 listing
 *      offer $4.
 *   1. Buyer: open the listing -> Make Offer -> $4 -> tick the commit box -> Send.
 *   2. Seller: Notifications/My Shop -> Offers -> Accept.
 *   3. Buyer: My Offers -> Pay -> checkout (shipping is added on top) -> pay.
 *   4. Run:   node scripts/offer-e2e-verify.cjs --listing <listingId> --buyer <buyerEmail>
 *   5. Seller: My Shop -> Orders -> this order -> Refund (full).
 *   6. Run again with --after-refund.
 *
 *   cd functions && NODE_PATH=$PWD/node_modules node ../scripts/offer-e2e-verify.cjs --listing X --buyer b@x.com [--after-refund]
 *
 * Secrets (Stripe, Resend) are read in-process from Secret Manager and never
 * printed. Exit 0 = every check passed.
 */
"use strict";
const {execFileSync} = require("child_process");
const admin = require("firebase-admin");
admin.initializeApp({projectId: "teebox-market", credential: admin.credential.applicationDefault()});
const db = admin.firestore();

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const LISTING = arg("--listing");
const BUYER_EMAIL = (arg("--buyer") || "").toLowerCase();
const AFTER_REFUND = process.argv.includes("--after-refund");
if (!LISTING || !BUYER_EMAIL) { console.error("usage: --listing <id> --buyer <email> [--after-refund]"); process.exit(2); }

const secret = (name) => execFileSync("gcloud", ["secrets", "versions", "access", "latest", `--secret=${name}`, "--project=teebox-market"], {encoding: "utf8"}).trim();
const FEE_RATE = 0.085; // lib/fees.js: free and pro are both 8.5%

const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`); };

(async () => {
  const stripe = require("stripe")(secret("STRIPE_SECRET_KEY"));
  const buyer = await admin.auth().getUserByEmail(BUYER_EMAIL);
  const listingSnap = await db.doc(`listings/${LISTING}`).get();
  const listing = listingSnap.data() || {};
  const sellerUser = await admin.auth().getUser(listing.sellerId);
  const sellerDoc = (await db.doc(`users/${listing.sellerId}`).get()).data() || {};
  console.log(`listing ${LISTING} "${listing.title}" ask $${listing.ask}; buyer ${buyer.uid}; seller ${listing.sellerId}`);

  // newest offer by this buyer on this listing
  const offers = await db.collection("offers").where("listingId", "==", LISTING).where("buyerId", "==", buyer.uid).get();
  const offerDoc = offers.docs.sort((a, b) => (b.get("createdAt")?.toMillis() || 0) - (a.get("createdAt")?.toMillis() || 0))[0];
  check("offer exists", !!offerDoc);
  if (!offerDoc) return finish();
  const offer = offerDoc.data();
  const agreed = offer.status === "countered" || offer.counterAmount ? Number(offer.counterAmount || offer.amount) : Number(offer.amount);
  const agreedCents = Math.round(agreed * 100);
  console.log(`offer ${offerDoc.id}: amount $${offer.amount} status ${offer.status} fulfilledOrderId ${offer.fulfilledOrderId || "-"}`);
  check("offer was below the ask", Number(offer.amount) < Number(listing.ask), {offer: offer.amount, ask: listing.ask});
  check("offer accepted (or countered) by seller, then fulfilled", ["accepted", "countered"].includes(offer.status) && !!offer.fulfilledOrderId, {status: offer.status});

  const piId = offer.fulfilledOrderId;
  if (!piId) return finish();
  const pi = await stripe.paymentIntents.retrieve(piId, {expand: ["latest_charge"]});
  const md = pi.metadata || {};
  const shippingCents = Number(md.shippingCents || 0);
  const expectFee = Math.round(agreedCents * FEE_RATE);
  check("PI succeeded, live mode", pi.status === "succeeded" && pi.livemode === true, {status: pi.status, livemode: pi.livemode});
  check("PI carries this offer id", md.offerId === offerDoc.id, {metaOfferId: md.offerId});
  check("PI amount = offer + shipping", pi.amount === agreedCents + shippingCents, {piAmount: pi.amount, offerCents: agreedCents, shippingCents});
  check("fee = 8.5% of the offer price (not the ask)", Number(md.platformFeeCents) === expectFee, {platformFeeCents: md.platformFeeCents, expected: expectFee, ifAskWouldBe: Math.round(listing.ask * 100 * FEE_RATE)});
  check("application fee = fee + shipping (Buy Now model)", pi.application_fee_amount === expectFee + shippingCents, {application_fee_amount: pi.application_fee_amount});
  check("destination = seller's connected account", pi.transfer_data && pi.transfer_data.destination === sellerDoc.stripeAccountId && pi.on_behalf_of === sellerDoc.stripeAccountId);
  check("seller payout = offer - fee", Number(md.sellerPayoutCents) === agreedCents - expectFee, {sellerPayoutCents: md.sellerPayoutCents});

  const order = (await db.doc(`orders/${piId}`).get()).data();
  check("order doc exists", !!order);
  if (order) {
    check("order: buyer/seller/listing", order.buyerId === buyer.uid && order.sellerId === listing.sellerId && order.listingId === LISTING);
    check("order: itemCents = offer, amountCents = PI amount", order.itemCents === agreedCents && order.amountCents === pi.amount, {itemCents: order.itemCents, amountCents: order.amountCents});
    check("order: fee + payout match", order.platformFeeCents === expectFee && order.sellerPayoutCents === agreedCents - expectFee, {fee: order.platformFeeCents, payout: order.sellerPayoutCents});
    check("order: quantity 1", Number(order.quantity || 1) === 1);
    console.log(`order status: ${order.status}`);
  }

  // Emails (Resend, read-only list): buyer confirmation + seller sale email since the offer.
  try {
    const since = (offer.createdAt?.toMillis() || 0) - 60000;
    const r = await fetch("https://api.resend.com/emails?limit=100", {headers: {Authorization: "Bearer " + secret("RESEND_API_KEY")}});
    const list = ((await r.json()).data || []).filter((e) => Date.parse(e.created_at) >= since);
    const to = (addr) => list.filter((e) => (e.to || []).map((x) => String(x).toLowerCase()).includes(addr.toLowerCase()));
    const b = to(BUYER_EMAIL), s = to(sellerUser.email || "");
    console.log("emails to buyer:", b.map((e) => `${e.subject} [${e.last_event}]`));
    console.log("emails to seller:", s.map((e) => `${e.subject} [${e.last_event}]`));
    check("buyer got the offer-accepted + order emails", b.length >= 2, {count: b.length});
    check("seller got the new-offer + sale emails", s.length >= 2, {count: s.length});
    const amtStr = `$${agreed.toFixed(2)}`;
    console.log(`(read the order emails: they should show the offer price ${amtStr}, not the ask $${Number(listing.ask).toFixed(2)})`);
  } catch (e) {
    check("Resend email check ran", false, String(e.message || e).slice(0, 120));
  }

  if (AFTER_REFUND) {
    const refunds = await stripe.refunds.list({payment_intent: piId, limit: 10});
    const refunded = refunds.data.filter((x) => x.status === "succeeded").reduce((n, x) => n + x.amount, 0);
    check("refund succeeded for the full PI amount", refunded === pi.amount, {refunded, piAmount: pi.amount, ids: refunds.data.map((x) => x.id)});
    const fees = await stripe.applicationFees.list({charge: pi.latest_charge.id, limit: 1});
    const fee = fees.data[0];
    check("platform fee returned (refund_application_fee)", !!fee && fee.amount_refunded === fee.amount, fee ? {fee: fee.amount, refunded: fee.amount_refunded} : null);
    const tr = pi.latest_charge.transfer ? await stripe.transfers.retrieve(pi.latest_charge.transfer) : null;
    check("seller transfer reversed (reverse_transfer)", !!tr && tr.amount_reversed === tr.amount, tr ? {transfer: tr.amount, reversed: tr.amount_reversed} : null);
    const o2 = (await db.doc(`orders/${piId}`).get()).data() || {};
    check("order marked refunded", /refund/.test(String(o2.status || "")) || !!o2.refundedAt, {status: o2.status});
    const l2 = (await db.doc(`listings/${LISTING}`).get()).data() || {};
    console.log(`listing after refund: status ${l2.status}, quantitySold ${l2.quantitySold}`);
  }
  finish();
})().catch((e) => { console.error("FAILED:", e && e.message); process.exit(1); });

function finish() {
  console.log(results.length && results.every(Boolean) ? "ALL PASS" : "SOME FAILED");
  process.exit(results.length && results.every(Boolean) ? 0 : 1);
}

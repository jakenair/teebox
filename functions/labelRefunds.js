"use strict";
// Unused-label refunds (2026-12-24, founder).
//
// An order refunded before it shipped still has a prepaid label that TeeBox
// paid for. Shippo refunds an unused label on request; nothing asked.
//
//   refundUnusedLabels   daily 06:40 America/Chicago
//     Finds refunded orders that have a label and no label-refund decision
//     yet. For each one it reads the carrier's tracking from Shippo:
//       any carrier scan            -> "used". NEVER voided. Ops is told,
//                                      because a refunded order shipped.
//       no scan, refunded < 72h ago -> wait (the Dec 17 order was refunded
//                                      and then scanned the next day).
//       no scan, refunded >= 72h    -> ask Shippo for the refund.
//     The decision is stored on the order (labelRefundStatus) so each order
//     is asked about once.
//
// REPORT-ONLY until config/shipping.labelRefundsLive is true (founder
// 2026-12-24): it emails what it WOULD do, asks Shippo for nothing and
// writes nothing to any order.
//
// Nothing here touches Stripe, payouts or the buyer's refund.

const {onSchedule} = require("firebase-functions/v2/scheduler");
const {defineSecret} = require("firebase-functions/params");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const {getShippingConfig} = require("./lib/shippingParcels");
const {RESEND_API_KEY, sendEmail} = require("./lib/email");

const SHIPPO_API_KEY = defineSecret("SHIPPO_API_KEY");
const SHIPPO_BASE = "https://api.goshippo.com";
const WAIT_MS = 72 * 3600 * 1000;
const MAX_PER_RUN = 40;
// Statuses that mean the carrier never had the package.
const NOT_SCANNED = new Set(["", "UNKNOWN", "PRE_TRANSIT"]);

function ms(v) {
  if (!v) return null;
  if (typeof v.toMillis === "function") return v.toMillis();
  const n = v instanceof Date ? v.getTime() : Number(v);
  return Number.isFinite(n) ? n : null;
}

// Pure. track = Shippo's tracking object for the label (or null if it could
// not be read). Returns {action: "used"|"wait"|"request"|"skip", why}.
function decide(order, track, nowMs) {
  const o = order || {};
  if (!o.refunded) return {action: "skip", why: "not refunded"};
  if (!o.shippoTransactionId) return {action: "skip", why: "no label"};
  if (o.shippingLabelEnv && o.shippingLabelEnv !== "live") return {action: "skip", why: "test label"};
  if (o.labelRefundStatus) return {action: "skip", why: "already decided"};
  if (o.shippedAt || o.deliveredAt) return {action: "used", why: "order marked shipped"};
  // No tracking answer is never treated as "not scanned".
  if (!track || typeof track !== "object") return {action: "wait", why: "tracking unreadable"};
  const now = String((track.tracking_status && track.tracking_status.status) || "").toUpperCase();
  const history = Array.isArray(track.tracking_history) ? track.tracking_history : [];
  const scanned = !NOT_SCANNED.has(now) ||
    history.some((h) => !NOT_SCANNED.has(String((h && h.status) || "").toUpperCase()));
  if (scanned) return {action: "used", why: "carrier scan"};
  const refundedMs = ms(o.refundedAt);
  if (!refundedMs || nowMs - refundedMs < WAIT_MS) return {action: "wait", why: "refunded under 72 hours ago"};
  return {action: "request", why: "no carrier scan 72 hours after the refund"};
}

async function shippoGet(apiKey, path) {
  const res = await fetch(`${SHIPPO_BASE}${path}`, {headers: {Authorization: `ShippoToken ${apiKey}`}});
  if (!res.ok) return null;
  return res.json();
}

async function shippoRefund(apiKey, transactionId) {
  const res = await fetch(`${SHIPPO_BASE}/refunds/`, {
    method: "POST",
    headers: {"Authorization": `ShippoToken ${apiKey}`, "Content-Type": "application/json"},
    body: JSON.stringify({transaction: transactionId, async: false}),
  });
  let body = null;
  try {
    body = await res.json();
  } catch (_e) {
    body = null;
  }
  return {ok: res.ok, status: (body && body.status) || null};
}

// deps: {db, apiKey, nowMs, getTrack(order), requestRefund(txnId), notify(lines)}
async function run(deps) {
  const {db, nowMs} = deps;
  const out = {seen: 0, used: 0, waiting: 0, requested: 0, failed: 0, lines: []};
  const snap = await db.collection("orders").where("refunded", "==", true).limit(500).get();
  for (const d of snap.docs) {
    if (out.requested + out.used >= MAX_PER_RUN) break;
    const o = d.data() || {};
    if (!o.shippoTransactionId || o.labelRefundStatus) continue;
    out.seen++;
    let track = null;
    try {
      track = await deps.getTrack(o);
    } catch (_e) {
      track = null;
    }
    const dec = decide(o, track, nowMs);
    const usd = `$${((Number(o.shippingLabelRateCents) || 0) / 100).toFixed(2)}`;
    if (deps.reportOnly) {
      if (dec.action === "used") {
        out.used++;
        out.lines.push(`REPORT ONLY. Order ${d.id}: refunded, but its ${usd} label has a carrier scan. Would NOT be voided (recorded as a loss).`);
      } else if (dec.action === "request") {
        out.requested++;
        out.lines.push(`REPORT ONLY. Order ${d.id}: would ask Shippo to refund the unused ${usd} label.`);
      } else if (dec.action === "wait") {
        out.waiting++;
        out.lines.push(`REPORT ONLY. Order ${d.id}: ${usd} label, waiting (${dec.why}).`);
      }
      continue;
    }
    if (dec.action === "used") {
      await d.ref.set({labelRefundStatus: "used", labelRefundCheckedAt: admin.firestore.FieldValue.serverTimestamp()}, {merge: true});
      out.used++;
      out.lines.push(`Order ${d.id}: refunded, but its ${usd} label has a carrier scan. Label NOT voided. The item shipped after the refund.`);
    } else if (dec.action === "request") {
      let r = {ok: false, status: null};
      try {
        r = await deps.requestRefund(o.shippoTransactionId);
      } catch (_e) {
        r = {ok: false, status: null};
      }
      if (r.ok) {
        await d.ref.set({labelRefundStatus: "requested", labelRefundShippoStatus: r.status || null,
          labelRefundRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
          labelRefundCents: Number(o.shippingLabelRateCents) || 0}, {merge: true});
        out.requested++;
        out.lines.push(`Order ${d.id}: asked Shippo to refund the unused ${usd} label.`);
      } else {
        out.failed++;
        out.lines.push(`Order ${d.id}: Shippo did not accept the refund request for the ${usd} label. Will try again tomorrow.`);
      }
    } else if (dec.action === "wait") {
      out.waiting++;
    }
  }
  if (out.lines.length && deps.notify) await deps.notify(out.lines);
  return out;
}

exports.refundUnusedLabels = onSchedule({
  schedule: "every day 06:40",
  timeZone: "America/Chicago",
  secrets: [SHIPPO_API_KEY, RESEND_API_KEY],
  region: "us-central1",
  memory: "256MiB",
  timeoutSeconds: 300,
}, async () => {
  const apiKey = SHIPPO_API_KEY.value() || "";
  if (apiKey.length < 8) {
    logger.error("refundUnusedLabels: no Shippo key");
    return;
  }
  const db = admin.firestore();
  const cfg = await getShippingConfig(db);
  const raw = await db.doc("config/shipping").get();
  const reportOnly = !(raw.exists && raw.data().labelRefundsLive === true);
  const out = await run({
    db, apiKey, nowMs: Date.now(), reportOnly,
    getTrack: (o) => {
      const carrier = String(o.shippingCarrier || o.shippingLabelCarrier || "").toLowerCase() ||
        (/^1Z/i.test(String(o.trackingNumber || "")) ? "ups" : "usps");
      if (!o.trackingNumber) return null;
      return shippoGet(apiKey, `/tracks/${encodeURIComponent(carrier)}/${encodeURIComponent(o.trackingNumber)}`);
    },
    requestRefund: (txn) => shippoRefund(apiKey, txn),
    notify: (lines) => sendEmail({
      to: cfg.opsEmail,
      subject: `${reportOnly ? "REPORT ONLY. " : ""}Label refunds: ${lines.length} order${lines.length === 1 ? "" : "s"}`,
      text: lines.join("\n"),
      html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#14301a">${lines.map((l) => `<p style="margin:0 0 10px">${l.replace(/[&<>]/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;"}[c]))}</p>`).join("")}</div>`,
      category: "transactional",
      template: "LabelRefundReport",
      idempotencyKey: `label-refunds-${reportOnly ? "report-" : ""}${new Date().toISOString().slice(0, 10)}`,
    }),
  });
  logger.info("refundUnusedLabels", {reportOnly, seen: out.seen, used: out.used, waiting: out.waiting, requested: out.requested, failed: out.failed});
});

exports._internal = {decide, run, WAIT_MS};

"use strict";
// doubleSaleRefund (Firestore trigger): a Shopify double-sale incident was
// confirmed by the second stock read; refund the TeeBox buyer when every rule
// in lib/doubleSaleCore.js holds, otherwise alert for a manual decision.
// Founder decision 2026-12-11. Kept out of shopifySync.js: the Shopify files
// hold no money code.
const {onDocumentUpdated} = require("firebase-functions/v2/firestore");
const {logger} = require("firebase-functions");
const {defineSecret} = require("firebase-functions/params");
const admin = require("firebase-admin");
const core = require("./lib/doubleSaleCore");

const stripeSecret = defineSecret("STRIPE_SECRET_KEY");

exports.doubleSaleRefund = onDocumentUpdated({region: "us-central1", memory: "256MiB", timeoutSeconds: 120, maxInstances: 2,
  secrets: [stripeSecret, require("./opsAlert").OPS_ALERT_WEBHOOK], document: "shopifyDoubleSales/{incidentId}"}, async (event) => {
  const after = event.data && event.data.after && event.data.after.data();
  // First check, no reads: only a confirmed incident with no final decision yet.
  if (!after || after.confirmState !== "confirmed" || core.TERMINAL.includes(after.refundState)) return;
  const r = await core.processConfirmed({
    db: admin.firestore(), now: () => Date.now(), FieldValue: admin.firestore.FieldValue,
    stripe: () => require("stripe")(stripeSecret.value()),
    opsAlert: (sev, title, details) => require("./opsAlert").opsAlert(sev, title, details),
    log: {error: (m, o) => logger.error(m, o)},
  }, event.params.incidentId);
  logger.info("doubleSaleRefund", {incidentId: event.params.incidentId, outcome: r});
});

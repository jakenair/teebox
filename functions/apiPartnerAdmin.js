"use strict";
// Seller API partners: the public application and the founder's approval
// (2026-12-03). Logic lives in lib/apiApplications.js.
//
//   applyForApiAccess        (callable, no sign-in) the form on /developers
//   apiAdminList             (admin) applications, seller tool requests, partners
//   apiAdminApprove          (admin, fresh sign-in) approve -> live partner key, returned ONCE;
//                            optional test-only: visible only to QA accounts + listed seller uids
//   apiAdminDecline          (admin) decline an application
//   apiAdminPartnerStatus    (admin, fresh sign-in) pause or resume a partner (the kill switch)
//
// NO payments, payouts, refunds, transfers, orders or Stripe here.

const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const apps = require("./lib/apiApplications");
const keys = require("./lib/sellerApiKeys");
const config = require("./lib/sellerApiConfig");
const {adminGate, requireFreshAdminAuth} = require("./lib/adminGate");
const {RESEND_API_KEY} = require("./lib/email");

const REGION = "us-central1";
const CALLABLE = {region: REGION, memory: "256MiB", timeoutSeconds: 30};
// Applications are emailed here (founder, 2026-12-03).
const APPLICATIONS_TO = "jakenair@teeboxmarket.com";
const NETWORK_SALT = "teebox-api-apply-v1";

const deps = () => ({db: admin.firestore(), FieldValue: admin.firestore.FieldValue});

function toHttps(e) {
  if (e instanceof apps.ApplicationError) {
    const code = e.code === "invalid" ? "invalid-argument" : e.code === "limited" ? "resource-exhausted" :
      e.code === "not_found" ? "not-found" : "failed-precondition";
    return new HttpsError(code, e.message, e.field ? {field: e.field} : undefined);
  }
  if (e instanceof HttpsError) return e;
  logger.error("apiPartnerAdmin: unexpected error", e);
  return new HttpsError("internal", "Something went wrong. Please try again.");
}

exports.applyForApiAccess = onCall({...CALLABLE, secrets: [RESEND_API_KEY], maxInstances: 5}, async (req) => {
  const raw = req.rawRequest || {};
  let r;
  try {
    r = await apps.submitApplication(deps(), {input: req.data || {}, ip: raw.ip,
      salt: NETWORK_SALT, userAgent: raw.headers && raw.headers["user-agent"]});
  } catch (e) { throw toHttps(e); }
  if (!r.id) return {ok: true}; // a bot filled the hidden field: say nothing
  logger.info("applyForApiAccess", {applicationId: r.id, tool: r.value.tool});
  try {
    const m = apps.applicationEmail(r.id, r.value);
    await require("./lib/email").sendEmail({to: APPLICATIONS_TO, subject: m.subject, html: m.html, text: m.text,
      category: "transactional", template: "ApiApplication", replyTo: r.value.email, idempotencyKey: `api-application-${r.id}`});
  } catch (e) {
    // The application is saved either way; it shows on /admin/api/.
    logger.error("applyForApiAccess: founder email failed", {applicationId: r.id, error: String(e && e.message || e)});
  }
  return {ok: true, applicationId: r.id};
});

exports.apiAdminList = onCall(CALLABLE, async (req) => {
  adminGate(req);
  try { return await apps.listForAdmin(deps()); } catch (e) { throw toHttps(e); }
});

exports.apiAdminApprove = onCall(CALLABLE, async (req) => {
  adminGate(req);
  requireFreshAdminAuth(req); // it issues a live key
  if (!config.liveEnabled()) throw new HttpsError("failed-precondition", "Live access is switched off.");
  const d = req.data || {};
  try {
    const r = await apps.approveApplication({...deps(), cfg: config.resolve("live"), auth: admin.auth()},
        {applicationId: String(d.applicationId || ""), partnerId: String(d.partnerId || ""), adminUid: req.auth.uid,
          // Test-only (2026-12-05): only QA accounts and these seller uids see the tool.
          testOnly: d.testOnly === true, testOnlyUids: d.testOnlyUids});
    logger.info("apiAdminApprove", {applicationId: r.applicationId, partnerId: r.partnerId, by: req.auth.uid,
      testOnly: r.testOnly, testOnlyUids: r.testOnlyUids.length});
    return r; // the key is returned this once and never stored
  } catch (e) { throw toHttps(e); }
});

exports.apiAdminDecline = onCall(CALLABLE, async (req) => {
  adminGate(req);
  const d = req.data || {};
  try {
    return await apps.declineApplication(deps(), {applicationId: String(d.applicationId || ""), reason: d.reason, adminUid: req.auth.uid});
  } catch (e) { throw toHttps(e); }
});

exports.apiAdminPartnerStatus = onCall(CALLABLE, async (req) => {
  adminGate(req);
  requireFreshAdminAuth(req);
  const d = req.data || {};
  const status = d.status === "active" ? "active" : d.status === "disabled" ? "disabled" : "";
  if (!status) throw new HttpsError("invalid-argument", "status must be active or disabled");
  try {
    const r = await keys.setPartnerStatus(deps(), {partnerId: String(d.partnerId || ""), status, reason: String(d.reason || "")});
    logger.info("apiAdminPartnerStatus", {partnerId: r.partnerId, status: r.status, by: req.auth.uid});
    return r;
  } catch (e) {
    if (/^no partner /.test(String(e && e.message))) throw new HttpsError("not-found", "No such partner.");
    throw toHttps(e);
  }
});

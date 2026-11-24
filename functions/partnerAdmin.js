/**
 * functions/partnerAdmin.js — Seller API partner onboarding (2026-11-23).
 *
 *   requestPartnerAccess     public: the form on /developers
 * Admin only, behind /admin/partners (the last five also need a sign-in from
 * the last 5 minutes, and every one of those is written to adminActions):
 *   listPartnerApplications  applications and partners, never keys
 *   decidePartnerApplication approve or reject an application
 *   issuePartnerKey          a partner key, or a sandbox connection key
 *   revokePartnerKey         take a partner key away
 *   setPartnerStatus         the kill switch
 *   setPartnerLive           let a partner use the live API, or stop it
 *
 *   revealPartnerKey         public: the partner's one-time link
 *
 * A key is returned once, to the admin's page or to the partner's one-time
 * link. It is stored only as a hash and never logged or emailed. An approved
 * partner is emailed the link (founder copied), never the key.
 *
 * NO payments, payouts, refunds, transfers, orders or Stripe anywhere in here.
 */
"use strict";
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {defineSecret} = require("firebase-functions/params");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const {adminGate, requireFreshAdminAuth} = require("./lib/adminGate");
const {AGREEMENT, checkApplication, suggestPartnerId} = require("./lib/partnerApplications");
const keys = require("./lib/sellerApiKeys");
const L = require("./lib/partnerKeyLink");
const config = require("./lib/sellerApiConfig");
const {sandboxDb} = require("./lib/sandboxDb");
const {guestRateLimit} = require("./lib/guestCheckout");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");

const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
const FN = {region: "us-central1", memory: "256MiB", timeoutSeconds: 60, maxInstances: 5};
const DAY = 864e5;
const RULES = {ip: {max: 5, windowMs: DAY}, email: {max: 2, windowMs: DAY}, all: {max: 60, windowMs: DAY}};

const FV = () => admin.firestore.FieldValue;
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"}[c]));

/** The database and key settings for one environment. Anything but "live" is the sandbox. */
function side(mode) {
  const live = mode === "live";
  return {db: live ? admin.firestore() : sandboxDb(admin.firestore()), FieldValue: FV(), cfg: config.resolve(live ? "live" : "test")};
}
const MODES = ["test", "live"];
function wantMode(m) {
  if (!MODES.includes(m)) throw new HttpsError("invalid-argument", "mode must be test or live");
  return m;
}
function wantPartner(id) {
  const s = String(id || "");
  if (!keys.PARTNER_ID_RE.test(s)) throw new HttpsError("invalid-argument", "partnerId: lowercase letters, digits, dashes (2-40)");
  return s;
}
/** lib/sellerApiKeys throws plain errors written for the admin. */
function adminError(e) {
  if (e instanceof HttpsError) return e;
  if (e instanceof keys.ApiError || /^(partner|partnerId|no |name required|status must|approved must|live approval)/.test(String(e && e.message))) {
    return new HttpsError("failed-precondition", e.message);
  }
  logger.error("partnerAdmin: unexpected error", {error: String(e && e.message || e)});
  return new HttpsError("internal", "Something went wrong. Please try again.");
}
function logAction(req, action, partnerId, metadata) {
  return admin.firestore().collection("adminActions").add({
    adminUid: req.auth.uid, adminEmail: (req.auth.token && req.auth.token.email) || null,
    action, targetType: "apiPartner", targetId: partnerId, reason: String((metadata && metadata.reason) || "").slice(0, 200),
    metadata: metadata || {}, performedAt: FV().serverTimestamp(),
  });
}

async function emailFounder(id, v) {
  const to = String(process.env.OPS_ALERT_EMAIL || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!to.length) return false;
  const rows = [["Company", v.company], ["Contact", v.contactName], ["Email", v.email], ["Website", v.website], ["Use case", v.useCase]];
  const text = rows.map(([k, x]) => `${k}: ${x}`).join("\n") + "\n\nReview: https://teeboxmarket.com/admin/partners/";
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d2420">` +
    rows.map(([k, x]) => `<p style="margin:0 0 10px"><strong>${k}</strong><br><span style="white-space:pre-wrap">${esc(x)}</span></p>`).join("") +
    `<p><a href="https://teeboxmarket.com/admin/partners/">Review in TeeBox admin</a></p></div>`;
  const {sendEmail} = require("./lib/email");
  const out = await Promise.all(to.map((addr, n) => sendEmail({to: addr, subject: `Partner request: ${v.company}`.slice(0, 50), text, html,
    category: "transactional", template: "PartnerApplication", idempotencyKey: `partner-application-${id}-${n}`})));
  return out.some((r) => r && (r.sent || r.id));
}

exports.requestPartnerAccess = onCall({...FN, secrets: [RESEND_API_KEY, OPS_ALERT_WEBHOOK]}, async (req) => {
  const c = checkApplication(req.data);
  if (c.spam) { logger.info("requestPartnerAccess: honeypot"); return {ok: true}; }
  if (!c.ok) throw new HttpsError("invalid-argument", "Check the highlighted fields.", {fields: c.errors});
  const db = admin.firestore();
  const ip = String((req.rawRequest && req.rawRequest.ip) || "");
  // Keys are hashed before they are stored, so no address or email is kept.
  for (const [k, rule] of [[`papply:ip:${ip}`, RULES.ip], [`papply:email:${c.value.email}`, RULES.email], ["papply:all", RULES.all]]) {
    const r = await guestRateLimit(db, FV(), k, rule);
    if (!r.ok) throw new HttpsError("resource-exhausted", "You've sent this a few times already. We have it. Try again tomorrow.");
  }
  const ref = db.collection("apiPartnerApplications").doc();
  await ref.set({...c.value, status: "new", createdAt: FV().serverTimestamp(),
    agreement: {accepted: true, version: AGREEMENT.version, at: FV().serverTimestamp()}});
  logger.info("requestPartnerAccess", {applicationId: ref.id});
  let told = false;
  try { told = await emailFounder(ref.id, c.value); } catch (e) { logger.error("requestPartnerAccess: email failed", {error: String(e && e.message || e)}); }
  // The application is saved either way. The alert carries no contact details.
  if (!told) await opsAlert("info", "New API partner application", {applicationId: ref.id, review: "https://teeboxmarket.com/admin/partners/"});
  return {ok: true};
});

/** Email a partner its one-time key link, founder copied. @return {Promise<boolean>} */
async function emailKeyLink(partnerId, mode) {
  const db = admin.firestore();
  const info = (await db.doc(`apiPartnerIds/${partnerId}`).get()).data();
  if (!info || !info.contactEmail) return false;
  let contactName = "";
  if (info.applicationId) contactName = ((await db.doc(`apiPartnerApplications/${info.applicationId}`).get()).data() || {}).contactName || "";
  const token = await L.makeLink(db, FV(), {partnerId, mode, nowMs: Date.now()});
  const cc = String(process.env.PARTNER_EMAIL_CC || "").split(",").map((s) => s.trim()).filter(Boolean);
  const {sendEmail} = require("./lib/email");
  const r = await sendEmail({to: info.contactEmail, ...(cc.length ? {cc} : {}), ...L.linkEmail({company: info.name, contactName, mode, token}),
    category: "transactional", template: "PartnerKeyLink", idempotencyKey: `partner-key-link-${L._hash(token).slice(0, 24)}`});
  return !!(r && (r.sent || r.id));
}
async function tryEmailKeyLink(partnerId, mode) {
  try { return await emailKeyLink(partnerId, mode); } catch (e) {
    logger.error("partner key link email failed", {partnerId, mode, error: String(e && e.message || e)});
    return false;
  }
}

exports.revealPartnerKey = onCall(FN, async (req) => {
  const db = admin.firestore();
  const ip = String((req.rawRequest && req.rawRequest.ip) || "");
  const lim = await guestRateLimit(db, FV(), `pkey:ip:${ip}`, {max: 20, windowMs: 36e5});
  if (!lim.ok) throw new HttpsError("resource-exhausted", "Too many tries. Wait an hour and try again.");
  let r;
  try {
    r = await L.useLink(db, FV(), (req.data || {}).token, Date.now(), (l) => makePartnerKey(l.partnerId, l.mode));
  } catch (e) {
    if (e.message === "gone") throw new HttpsError("not-found", "This link was already used, replaced or has expired. Reply to our email for a new one.");
    throw adminError(e);
  }
  await db.collection("adminActions").add({adminUid: null, adminEmail: null, action: "partner_key_revealed", targetType: "apiPartner", targetId: r.partnerId,
    reason: "", metadata: {mode: r.mode, keyLast4: r.key.slice(-4)}, performedAt: FV().serverTimestamp()});
  logger.info("revealPartnerKey", {partnerId: r.partnerId, mode: r.mode});
  return {ok: true, mode: r.mode, key: r.key}; // this once
});

const ms = (v) => v && typeof v.toMillis === "function" ? v.toMillis() : null;

exports.listPartnerApplications = onCall(FN, async (req) => {
  adminGate(req);
  const db = admin.firestore();
  const [apps, sellers, ...byMode] = await Promise.all([
    db.collection("apiPartnerApplications").orderBy("createdAt", "desc").limit(100).get(),
    side("test").db.collection("users").limit(20).get(),
    ...MODES.map((m) => side(m).db.collection("apiPartners").get()),
  ]);
  const partners = {};
  for (let k = 0; k < MODES.length; k++) {
    for (const d of byMode[k].docs) {
      const p = d.data();
      const n = await side(MODES[k]).db.collection("apiConnections").where("partnerId", "==", d.id).where("status", "==", "active").count().get();
      const row = partners[d.id] || (partners[d.id] = {partnerId: d.id, name: p.name || d.id, test: null, live: null});
      row[MODES[k]] = {status: p.status, hasKey: !!p.keyHash, keyLast4: p.keyLast4 || "", connections: n.data().count,
        liveApproved: MODES[k] === "live" ? p.liveApproved === true : undefined, reason: p.statusReason || ""};
    }
  }
  const ids = await db.collection("apiPartnerIds").get();
  for (const d of ids.docs) if (!partners[d.id]) partners[d.id] = {partnerId: d.id, name: d.data().name, test: null, live: null};
  return {
    liveOpen: config.liveEnabled(),
    applications: apps.docs.map((d) => { const a = d.data(); return {id: d.id, company: a.company, contactName: a.contactName, email: a.email,
      website: a.website, useCase: a.useCase, status: a.status, partnerId: a.partnerId || "", reason: a.reason || "",
      suggestedId: suggestPartnerId(a.company), agreementVersion: (a.agreement || {}).version || "", createdAt: ms(a.createdAt)}; }),
    partners: Object.values(partners).sort((a, b) => a.name.localeCompare(b.name)),
    sandboxSellers: sellers.docs.map((d) => ({uid: d.id, name: d.data().displayName || d.id})),
  };
});

exports.decidePartnerApplication = onCall({...FN, secrets: [RESEND_API_KEY]}, async (req) => {
  adminGate(req);
  requireFreshAdminAuth(req);
  const d = req.data || {};
  const id = String(d.applicationId || "");
  if (!/^[A-Za-z0-9]{6,64}$/.test(id)) throw new HttpsError("invalid-argument", "applicationId required");
  if (!["approve", "reject"].includes(d.decision)) throw new HttpsError("invalid-argument", "decision must be approve or reject");
  const approve = d.decision === "approve";
  const partnerId = approve ? wantPartner(d.partnerId) : "";
  const reason = String(d.reason || "").trim().slice(0, 500);
  const db = admin.firestore();
  if (approve) {
    for (const m of MODES) {
      if ((await side(m).db.doc(`apiPartners/${partnerId}`).get()).exists) throw new HttpsError("failed-precondition", `The id "${partnerId}" is taken. Pick another.`);
    }
  }
  const ref = db.doc(`apiPartnerApplications/${id}`);
  const idRef = approve ? db.doc(`apiPartnerIds/${partnerId}`) : null;
  const out = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Application not found");
    const a = snap.data();
    const target = approve ? "approved" : "rejected";
    if (a.status === target) return {noop: true, partnerId: a.partnerId || ""};
    if (a.status === "approved") throw new HttpsError("failed-precondition", "Already approved. Use the partner's kill switch to stop access.");
    if (approve && (await tx.get(idRef)).exists) throw new HttpsError("failed-precondition", `The id "${partnerId}" is taken. Pick another.`);
    tx.update(ref, {status: target, reason, decidedAt: FV().serverTimestamp(), decidedBy: req.auth.uid, ...(approve ? {partnerId} : {})});
    if (approve) tx.set(idRef, {applicationId: id, name: a.company, contactEmail: a.email, createdAt: FV().serverTimestamp()});
    tx.set(db.collection("adminActions").doc(), {adminUid: req.auth.uid, adminEmail: (req.auth.token && req.auth.token.email) || null,
      action: `partner_application_${d.decision}`, targetType: "apiPartnerApplication", targetId: id, reason,
      metadata: approve ? {partnerId} : {}, performedAt: FV().serverTimestamp()});
    return {noop: false, partnerId};
  });
  // Approved: the partner gets its sandbox key link, once.
  const emailed = approve && !out.noop ? await tryEmailKeyLink(out.partnerId, "test") : false;
  logger.info("decidePartnerApplication", {applicationId: id, decision: d.decision, noop: out.noop, emailed});
  return {ok: true, ...out, emailed};
});

/** Name and contact for a partner that has no record in this environment yet. */
async function partnerInfo(partnerId) {
  const snap = await admin.firestore().doc(`apiPartnerIds/${partnerId}`).get();
  if (snap.exists) return snap.data();
  const t = await side("test").db.doc(`apiPartners/${partnerId}`).get();
  if (t.exists) return t.data();
  throw new HttpsError("not-found", "No such partner. Approve its application first.");
}

/** A partner key for one environment: the first, or a replacement. */
async function makePartnerKey(partnerId, mode) {
  const d = side(mode);
  const snap = await d.db.doc(`apiPartners/${partnerId}`).get();
  if (snap.exists && snap.data().status === "disabled") throw new HttpsError("failed-precondition", "This partner is turned off.");
  if (mode === "live") {
    if (!config.liveEnabled()) throw new HttpsError("failed-precondition", "The live API is off.");
    if (!snap.exists || snap.data().liveApproved !== true) throw new HttpsError("failed-precondition", "Approve this partner for live first.");
    return keys.rotatePartnerKey(d, {partnerId});
  }
  if (snap.exists) return keys.rotatePartnerKey(d, {partnerId});
  const info = await partnerInfo(partnerId);
  return keys.createPartner(d, {partnerId, name: info.name, contactEmail: info.contactEmail});
}

/** Send the partner a new one-time link instead of showing the key here. */
exports.emailPartnerKeyLink = onCall({...FN, secrets: [RESEND_API_KEY]}, async (req) => {
  adminGate(req);
  requireFreshAdminAuth(req);
  const partnerId = wantPartner((req.data || {}).partnerId);
  const mode = wantMode((req.data || {}).mode);
  await partnerInfo(partnerId);
  if (!(await emailKeyLink(partnerId, mode))) throw new HttpsError("failed-precondition", "No email went out. This partner has no contact email, or the send failed.");
  await logAction(req, "partner_key_link_sent", partnerId, {mode});
  return {ok: true};
});

exports.issuePartnerKey = onCall(FN, async (req) => {
  adminGate(req);
  requireFreshAdminAuth(req);
  const data = req.data || {};
  const partnerId = wantPartner(data.partnerId);
  const mode = wantMode(data.mode);
  const d = side(mode);
  try {
    let r;
    if (data.kind === "connection") {
      // A key for one of the fake sandbox sellers. Real sellers make their own.
      if (mode !== "test") throw new HttpsError("failed-precondition", "Live connection keys are made by the seller, in Connected tools.");
      const uid = String(data.sellerUid || "");
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(uid) || !(await d.db.doc(`users/${uid}`).get()).exists) throw new HttpsError("invalid-argument", "Pick a sandbox seller.");
      const {CONSENT} = require("./lib/sellerApiConsent");
      r = await keys.createConnection(d, {uid, partnerId, method: "sandbox_test_key",
        consent: {accepted: true, version: CONSENT.version, surface: "admin_script"}});
    } else if (data.kind === undefined || data.kind === "partner") {
      r = await makePartnerKey(partnerId, mode);
    } else throw new HttpsError("invalid-argument", "kind must be partner or connection");
    await logAction(req, "partner_key_issued", partnerId, {mode, kind: data.kind || "partner", keyLast4: r.key.slice(-4)});
    logger.info("issuePartnerKey", {partnerId, mode, kind: data.kind || "partner"});
    return {ok: true, partnerId, mode, kind: data.kind || "partner", key: r.key}; // this once
  } catch (e) { throw adminError(e); }
});

exports.revokePartnerKey = onCall(FN, async (req) => {
  adminGate(req);
  requireFreshAdminAuth(req);
  const partnerId = wantPartner((req.data || {}).partnerId);
  const mode = wantMode((req.data || {}).mode);
  try {
    const r = await keys.revokePartnerKey(side(mode), {partnerId});
    await logAction(req, "partner_key_revoked", partnerId, {mode, had: r.revoked});
    return {ok: true, revoked: r.revoked};
  } catch (e) { throw adminError(e); }
});

exports.setPartnerStatus = onCall(FN, async (req) => {
  adminGate(req);
  requireFreshAdminAuth(req);
  const data = req.data || {};
  const partnerId = wantPartner(data.partnerId);
  const status = data.status;
  if (!["active", "disabled"].includes(status)) throw new HttpsError("invalid-argument", "status must be active or disabled");
  const modes = data.mode === "both" ? MODES : [wantMode(data.mode)];
  const done = [];
  try {
    // Live first: that is the one with real listings.
    for (const m of [...modes].reverse()) {
      const d = side(m);
      if (!(await d.db.doc(`apiPartners/${partnerId}`).get()).exists) continue;
      await keys.setPartnerStatus(d, {partnerId, status, reason: String(data.reason || "")});
      done.push(m);
    }
    if (!done.length) throw new HttpsError("not-found", "No such partner.");
    await logAction(req, `partner_${status}`, partnerId, {modes: done, reason: String(data.reason || "")});
    return {ok: true, status, modes: done};
  } catch (e) { throw adminError(e); }
});

exports.setPartnerLive = onCall({...FN, secrets: [RESEND_API_KEY]}, async (req) => {
  adminGate(req);
  requireFreshAdminAuth(req);
  const data = req.data || {};
  const partnerId = wantPartner(data.partnerId);
  const approved = data.approved;
  if (typeof approved !== "boolean") throw new HttpsError("invalid-argument", "approved must be true or false");
  try {
    const info = approved ? await partnerInfo(partnerId) : {};
    const r = await keys.setPartnerLive(side("live"), {partnerId, approved, name: info.name, contactEmail: info.contactEmail});
    await logAction(req, approved ? "partner_live_approved" : "partner_live_removed", partnerId, {});
    const emailed = approved && config.liveEnabled() ? await tryEmailKeyLink(partnerId, "live") : false;
    return {ok: true, ...r, emailed};
  } catch (e) { throw adminError(e); }
});

"use strict";
// Seller API: partner applications and live-key approval (founder, 2026-12-03).
//
//   A tool applies on teeboxmarket.com/developers (no TeeBox account needed)
//   and accepts the Seller API Terms there. That acceptance is the record the
//   Terms (section 2.1 and 20.9) point to: who, for which company, which
//   version, when.
//   The founder approves it on /admin/api/ with one click. Approval issues a
//   LIVE partner key, shown to the admin once and never stored (only its
//   SHA-256 and last 4 characters are kept, like every other key).
//
// Live access exists only for partners that were approved here or issued by
// the admin script: there is no other way to get a pk_live_ key.
//
// Server-only collections (firestore.rules default deny):
//   apiApplications/{id}             the application and its decision
//   apiApplicationLimits/{key}       per-network and per-day counters
//   apiAccessRequests/{uid}          a SELLER asking for a tool (requestApiAccess)
//   apiPartners/{partnerId}          see lib/sellerApiKeys.js
//
// NO payments, payouts, refunds, transfers, orders or Stripe here.

const crypto = require("node:crypto");
const keys = require("./sellerApiKeys");

const TERMS_VERSION = "2026-12-03";
const TERMS_URL = "https://teeboxmarket.com/developers/terms/";
const SELLER_RANGES = ["1-10", "11-50", "51-250", "251-1,000", "More than 1,000"];
const PER_NETWORK_PER_DAY = 3;
const ALL_PER_DAY = 50;
const DAY_MS = 864e5;

class ApplicationError extends Error {
  constructor(code, message, field) { super(message); this.code = code; this.field = field || null; }
}

const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v)).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,180}\.[A-Za-z]{2,24}$/;

function normWebsite(v) {
  let s = str(v);
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch (_e) { return null; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".") || u.username || u.password) return null;
  return u.href.slice(0, 200);
}

/**
 * Check one application form. Pure.
 * @return {{ok: true, value: object} | {ok: false, errors: Array<{field: string, message: string}>}}
 */
function validateApplication(input) {
  const i = input || {};
  const errors = [];
  const err = (field, message) => errors.push({field, message});
  const tool = str(i.tool).slice(0, 81);
  const company = str(i.company).slice(0, 121);
  const name = str(i.name).slice(0, 81);
  const email = str(i.email).toLowerCase();
  const website = normWebsite(i.website);
  const sellers = str(i.sellers);
  const useCase = str(i.useCase).slice(0, 1001);
  if (tool.length < 2) err("tool", "Enter your tool's name.");
  else if (tool.length > 80) err("tool", "Tool name: 80 characters at most.");
  if (company.length < 2) err("company", "Enter your company's legal name.");
  else if (company.length > 120) err("company", "Company name: 120 characters at most.");
  if (name.length < 2) err("name", "Enter your name.");
  else if (name.length > 80) err("name", "Name: 80 characters at most.");
  if (!EMAIL_RE.test(email) || email.length > 200) err("email", "Enter a contact email address.");
  if (website === null || !website) err("website", "Enter your tool's website.");
  if (!SELLER_RANGES.includes(sellers)) err("sellers", "Pick roughly how many sellers you expect to connect.");
  if (useCase.length < 20) err("useCase", "Tell us in a sentence or two how your tool will use the API.");
  else if (useCase.length > 1000) err("useCase", "Use case: 1,000 characters at most.");
  if (i.acceptTerms !== true || str(i.termsVersion) !== TERMS_VERSION) {
    err("acceptTerms", "Accept the Seller API Terms to apply.");
  }
  if (errors.length) return {ok: false, errors};
  return {ok: true, value: {tool, company, name, email, website, sellers, useCase, termsVersion: TERMS_VERSION}};
}

/** A stable, non-reversible tag for the caller's network, for rate limits only. */
function networkTag(ip, salt) {
  return crypto.createHash("sha256").update(String(salt || "") + "|" + String(ip || "unknown")).digest("hex").slice(0, 32);
}

/**
 * Store a new application. Limits: 3 a day from one network, 50 a day in all.
 * A filled honeypot is accepted silently and dropped.
 * @return {Promise<{id: string|null, value: object|null, dropped?: boolean}>}
 */
async function submitApplication({db, FieldValue, nowMs}, {input, ip, salt, userAgent}) {
  const i = input || {};
  if (str(i.company_url) || str(i.fax)) return {id: null, value: null, dropped: true}; // bots fill hidden fields
  const v = validateApplication(i);
  if (!v.ok) {
    const first = v.errors[0];
    throw new ApplicationError("invalid", first.message, first.field);
  }
  const now = nowMs ? nowMs() : Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const tag = networkTag(ip, salt);
  const netRef = db.doc(`apiApplicationLimits/net_${tag}_${day}`);
  const allRef = db.doc(`apiApplicationLimits/all_${day}`);
  const ref = db.collection("apiApplications").doc();
  await db.runTransaction(async (tx) => {
    const [net, all] = await Promise.all([tx.get(netRef), tx.get(allRef)]);
    const n = net.exists ? Number(net.data().count) || 0 : 0;
    const a = all.exists ? Number(all.data().count) || 0 : 0;
    if (n >= PER_NETWORK_PER_DAY) throw new ApplicationError("limited", "We've had a few applications from you today. Email support@teeboxmarket.com instead.");
    if (a >= ALL_PER_DAY) throw new ApplicationError("limited", "Applications are closed for today. Try again tomorrow or email support@teeboxmarket.com.");
    const expireAt = new Date(now + 3 * DAY_MS);
    tx.set(netRef, {count: n + 1, expireAt}, {merge: true});
    tx.set(allRef, {count: a + 1, expireAt}, {merge: true});
    tx.set(ref, {...v.value, status: "new", network: tag, userAgent: str(userAgent).slice(0, 300),
      termsAcceptedAt: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp()});
  });
  return {id: ref.id, value: v.value};
}

/** A partner id from the tool's name: lowercase, digits, dashes, 2-40. Pure. */
function partnerIdFrom(tool) {
  const s = str(tool).toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return s.length >= 2 ? s : "";
}

const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : null);

/** Everything the admin page shows. Keys are never returned, only their last 4. */
async function listForAdmin({db}) {
  const [apps, reqs, partners] = await Promise.all([
    db.collection("apiApplications").orderBy("createdAt", "desc").limit(100).get(),
    db.collection("apiAccessRequests").orderBy("requestedAt", "desc").limit(100).get(),
    db.collection("apiPartners").get(),
  ]);
  return {
    termsVersion: TERMS_VERSION,
    applications: apps.docs.map((d) => {
      const a = d.data();
      return {id: d.id, tool: a.tool, company: a.company, name: a.name, email: a.email, website: a.website,
        sellers: a.sellers, useCase: a.useCase, status: a.status, termsVersion: a.termsVersion,
        createdAt: ms(a.createdAt), decidedAt: ms(a.decidedAt), partnerId: a.partnerId || null,
        declineReason: a.declineReason || ""};
    }),
    sellerRequests: reqs.docs.map((d) => {
      const r = d.data();
      return {uid: r.uid || d.id, tool: r.tool, note: r.note, status: r.status || "new", requestedAt: ms(r.requestedAt)};
    }),
    partners: partners.docs.map((d) => {
      const p = d.data();
      return {partnerId: d.id, name: p.name, contactEmail: p.contactEmail || "", status: p.status, mode: p.mode,
        keyLast4: p.keyLast4 || "", testOnly: p.testOnly === true,
        testOnlyUids: p.testOnly === true && Array.isArray(p.testOnlyUids) ? p.testOnlyUids : [], applicationId: p.applicationId || null,
        createdAt: ms(p.createdAt)};
    }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
  };
}

/**
 * The test-only choice on approval (2026-12-05). testOnly: only QA accounts
 * and the listed seller uids see and can connect the tool. Each uid must be a
 * real account when `auth` is given. Off: no list, same as before.
 * @return {Promise<{testOnly: boolean, testOnlyUids: string[]}>}
 */
async function testOnlyChoice({auth}, {testOnly, testOnlyUids}) {
  if (testOnly !== true) {
    if (testOnlyUids != null && String(testOnlyUids).trim() !== "" && !(Array.isArray(testOnlyUids) && !testOnlyUids.length)) {
      throw new ApplicationError("invalid", "Seller uids only go with the test-only option.", "testOnlyUids");
    }
    return {testOnly: false, testOnlyUids: []};
  }
  let uids;
  try { uids = keys.normalizeUidList(testOnlyUids); } catch (e) {
    throw new ApplicationError("invalid", String(e.message).replace(/^./, (c) => c.toUpperCase()) + ".", "testOnlyUids");
  }
  if (auth && uids.length) {
    const r = await auth.getUsers(uids.map((uid) => ({uid})));
    const missing = (r.notFound || []).map((x) => x.uid);
    if (missing.length) throw new ApplicationError("invalid", `No TeeBox account with uid ${missing.join(", ")}.`, "testOnlyUids");
  }
  return {testOnly: true, testOnlyUids: uids};
}

/**
 * Approve an application: issue a LIVE partner key. Returns the key ONCE.
 * Safe against a double click: the application moves new -> approving inside
 * a transaction first, so a second call finds it taken.
 */
async function approveApplication({db, FieldValue, cfg, auth}, {applicationId, partnerId, adminUid, testOnly, testOnlyUids}) {
  if (!cfg || cfg.mode !== "live") throw new ApplicationError("config", "Approval issues live keys only.");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(applicationId || ""))) throw new ApplicationError("not_found", "No such application.");
  const visibility = await testOnlyChoice({auth}, {testOnly, testOnlyUids}); // before anything changes
  const ref = db.doc(`apiApplications/${applicationId}`);
  const app = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new ApplicationError("not_found", "No such application.");
    const a = snap.data();
    if (a.status !== "new" && a.status !== "declined") throw new ApplicationError("decided", `This application is already ${a.status}.`);
    tx.update(ref, {status: "approving", approvingBy: String(adminUid || ""), approvingAt: FieldValue.serverTimestamp()});
    return a;
  });
  const pid = str(partnerId) || partnerIdFrom(app.tool);
  let issued;
  try {
    issued = await keys.createPartner({db, FieldValue, cfg}, {partnerId: pid, name: app.tool, contactEmail: app.email,
      ...(visibility.testOnly ? visibility : {})});
    await db.doc(`apiPartners/${pid}`).update({applicationId, company: app.company, acceptedBy: app.name,
      termsVersion: app.termsVersion, termsAcceptedAt: app.termsAcceptedAt || null, approvedBy: String(adminUid || "")});
  } catch (e) {
    await ref.update({status: app.status}).catch(() => {});
    throw new ApplicationError("issue_failed", String(e && e.message || e).replace(/use rotate/, "pick another partner id"));
  }
  await ref.update({status: "approved", partnerId: pid, decidedAt: FieldValue.serverTimestamp(), decidedBy: String(adminUid || "")});
  return {applicationId, partnerId: pid, name: app.tool, contactEmail: app.email, key: issued.key,
    testOnly: visibility.testOnly, testOnlyUids: visibility.testOnlyUids};
}

async function declineApplication({db, FieldValue}, {applicationId, reason, adminUid}) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(applicationId || ""))) throw new ApplicationError("not_found", "No such application.");
  const ref = db.doc(`apiApplications/${applicationId}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new ApplicationError("not_found", "No such application.");
    if (snap.data().status !== "new") throw new ApplicationError("decided", `This application is already ${snap.data().status}.`);
    tx.update(ref, {status: "declined", declineReason: str(reason).slice(0, 500),
      decidedAt: FieldValue.serverTimestamp(), decidedBy: String(adminUid || "")});
  });
  return {applicationId, status: "declined"};
}

/** Plain-text notice to the founder about a new application. Pure. */
function applicationEmail(id, v) {
  const lines = [
    `New Seller API application`,
    ``,
    `Tool: ${v.tool}`,
    `Company: ${v.company}`,
    `Contact: ${v.name} <${v.email}>`,
    `Website: ${v.website}`,
    `Sellers expected: ${v.sellers}`,
    `Terms accepted: version ${v.termsVersion}`,
    ``,
    `Use case:`,
    v.useCase,
    ``,
    `Review and approve: https://teeboxmarket.com/admin/api/ (application ${id})`,
  ];
  const text = lines.join("\n");
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"})[c]);
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d2420">` +
    lines.map((l) => (l ? esc(l) : "&nbsp;")).map((l) => `<div>${l.replace(/(https:\/\/teeboxmarket\.com\/admin\/api\/)/, "<a href=\"$1\">$1</a>")}</div>`).join("") + "</div>";
  return {subject: `API application: ${v.tool}`.slice(0, 60), text, html};
}

module.exports = {TERMS_VERSION, TERMS_URL, SELLER_RANGES, PER_NETWORK_PER_DAY, ALL_PER_DAY, ApplicationError,
  validateApplication, normWebsite, networkTag, submitApplication, partnerIdFrom, listForAdmin,
  approveApplication, testOnlyChoice, declineApplication, applicationEmail};

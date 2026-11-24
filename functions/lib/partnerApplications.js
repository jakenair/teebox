"use strict";
// Partner applications from /developers (2026-11-23): the checks, and what is
// stored. No network, no database handle of its own.
//
//   apiPartnerApplications/{id}  server-only (rules default deny)
//     company, contactName, email, website, useCase,
//     agreement {accepted, version, at}, status new|approved|rejected,
//     partnerId once approved, createdAt, decidedAt, decidedBy
//   apiPartnerIds/{partnerId}    {applicationId, name, contactEmail}: one
//     partner id is given out once.

const {textProblem} = require("./listingSchema");

// The version of /developers/terms and /developers/sandbox-agreement the form
// asks people to accept. Publish new wording with a new version, here and on
// the pages together (test/unit/partnerAdmin.test.js checks).
const AGREEMENT = {version: "v1", terms: "/developers/terms/", sandbox: "/developers/sandbox-agreement/"};

const FIELDS = {
  company: {label: "Company", min: 2, max: 80},
  contactName: {label: "Contact name", min: 2, max: 80},
  email: {label: "Email", min: 6, max: 200},
  website: {label: "Website", min: 4, max: 200},
  useCase: {label: "What you want to build", min: 20, max: 1500, multiline: true},
};
const ALLOWED = [...Object.keys(FIELDS), "agree", "agreementVersion", "fax"];
const EMAIL_RE = /^[^\s@<>()",;:\\]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;

/** "example.com" or "https://example.com/x" → https URL, or null. */
function cleanWebsite(raw) {
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : "https://" + raw); } catch (_e) { return null; }
  if (!["https:", "http:"].includes(u.protocol) || u.username || u.password) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*[a-z]$/i.test(u.hostname)) return null;
  return u.toString();
}

/**
 * @param {object} input from the form
 * @return {{ok: boolean, spam: (boolean|undefined), errors: object, value: (object|undefined)}}
 */
function checkApplication(input) {
  const i = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const errors = {};
  for (const k of Object.keys(i)) if (!ALLOWED.includes(k)) errors[String(k).slice(0, 40)] = "Unknown field.";
  // Hidden from people; only a script fills it in.
  if (typeof i.fax === "string" ? i.fax.trim() : i.fax != null) return {ok: false, spam: true, errors: {}};
  const value = {};
  for (const [k, f] of Object.entries(FIELDS)) {
    if (i[k] != null && typeof i[k] !== "string") { errors[k] = `${f.label} must be text.`; continue; }
    const v = String(i[k] || "").trim();
    if (!v) { errors[k] = `${f.label} is required.`; continue; }
    if (v.length < f.min) { errors[k] = `${f.label} needs at least ${f.min} characters.`; continue; }
    if (v.length > f.max) { errors[k] = `${f.label} can have at most ${f.max} characters.`; continue; }
    const bad = textProblem(v, {visible: true});
    if (bad) { errors[k] = `${f.label} ${bad}`; continue; }
    if (!f.multiline && /[\r\n\t]/.test(v)) { errors[k] = `${f.label} must be one line.`; continue; }
    value[k] = v;
  }
  if (value.email && !EMAIL_RE.test(value.email)) errors.email = "Enter an email address like name@company.com.";
  if (value.website) {
    const w = cleanWebsite(value.website);
    if (w) value.website = w; else errors.website = "Enter your website, like https://company.com.";
  }
  if (i.agree !== true) errors.agree = "Agree to the API terms and the sandbox agreement.";
  else if (i.agreementVersion !== AGREEMENT.version) errors.agree = "The terms have changed. Reload the page and read them again.";
  if (Object.keys(errors).length) return {ok: false, errors};
  value.email = value.email.toLowerCase();
  return {ok: true, errors, value};
}

/** "Fairway Tools, Inc." → "fairway-tools-inc" (a suggestion; the admin can change it). */
function suggestPartnerId(company) {
  const s = String(company || "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return s.length >= 2 ? s : "";
}

module.exports = {AGREEMENT, FIELDS, checkApplication, cleanWebsite, suggestPartnerId};

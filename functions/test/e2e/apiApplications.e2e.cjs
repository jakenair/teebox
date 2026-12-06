// End-to-end test of the partner application + live approval flow (2026-12-03)
// against the Firestore/Auth EMULATORS. Calls the real exported callables.
// Run by functions/test/e2e/run-api-e2e.sh after sellerApi.e2e.cjs.
const path = require("path");
for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST"]) if (!process.env[k]) throw new Error(k + " unset — refusing");
process.env.GCLOUD_PROJECT = "demo-teebox";
process.env.TEEBOX_API_LIVE_IN_EMULATOR = "1";
for (const k of ["RESEND_API_KEY", "OPS_ALERT_WEBHOOK", "STRIPE_SECRET_KEY"]) delete process.env[k];

const FN = path.join(__dirname, "..", "..");
const https = require("https");
const blocked = [];
https.request = function(...a) {
  const o = typeof a[0] === "string" || a[0] instanceof URL ? new URL(a[0]) : (a[0] || {});
  blocked.push(String(o.hostname || o.host || "")); throw new Error("harness: blocked");
};
const fns = require(path.join(FN, "index.js"));
const admin = require(path.join(FN, "node_modules/firebase-admin"));
const keys = require(path.join(FN, "lib/sellerApiKeys"));
const config = require(path.join(FN, "lib/sellerApiConfig"));
const apps = require(path.join(FN, "lib/apiApplications"));
const db = admin.firestore();

const results = [];
const check = (name, ok, detail) => {
  results.push({name, ok: !!ok});
  console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined && !ok ? "  " + JSON.stringify(detail).slice(0, 500) : ""));
};
const run = async (fn, req) => { try { return {ok: true, data: await fns[fn].run({rawRequest: {ip: "10.0.0.1", headers: {}}, ...req})}; } catch (e) { return {ok: false, code: e.code, message: e.message, details: e.details}; } };
const now = () => Math.floor(Date.now() / 1000);
const ADMIN = {uid: "admin-1", token: {admin: true, auth_time: now()}};
const FORM = (o) => ({tool: "Acme Lister", company: "Acme Lister Inc.", name: "Pat Doe", email: "pat@acme.example",
  website: "acme.example", sellers: "11-50", useCase: "We crosslist golf gear for resellers and want to post to TeeBox.",
  acceptTerms: true, termsVersion: apps.TERMS_VERSION, ...(o || {})});

(async () => {
  // ── Applying ────────────────────────────────────────────────────────────
  let r = await run("applyForApiAccess", {data: FORM()});
  check("1a a complete application is saved", r.ok && r.data.applicationId, r);
  const appId = r.data && r.data.applicationId;
  const saved = (await db.doc("apiApplications/" + appId).get()).data();
  check("1b it records the terms version and acceptance time", saved.status === "new" && saved.termsVersion === apps.TERMS_VERSION && saved.termsAcceptedAt && saved.website === "https://acme.example/", saved);
  check("1c the raw network address is not stored", !JSON.stringify(saved).includes("10.0.0.1"));
  for (const [label, over, field] of [["no terms", {acceptTerms: false}, "acceptTerms"], ["old terms", {termsVersion: "2020-01-01"}, "acceptTerms"],
    ["bad email", {email: "nope"}, "email"], ["no website", {website: ""}, "website"], ["odd sellers", {sellers: "9000"}, "sellers"],
    ["short use", {useCase: "hi"}, "useCase"], ["js website", {website: "javascript:alert(1)"}, "website"]]) {
    r = await run("applyForApiAccess", {data: FORM(over)});
    check("1d refused: " + label, !r.ok && r.code === "invalid-argument" && r.details && r.details.field === field, r);
  }
  r = await run("applyForApiAccess", {data: FORM({company_url: "spam"})});
  const before = (await db.collection("apiApplications").get()).size;
  check("1e a bot filling the hidden field gets ok and nothing is saved", r.ok && !r.data.applicationId, r);
  for (let i = 0; i < 2; i++) await run("applyForApiAccess", {data: FORM({tool: "Tool " + i})});
  r = await run("applyForApiAccess", {data: FORM({tool: "Tool 9"})});
  check("1f 3 a day from one network, the 4th is refused", !r.ok && r.code === "resource-exhausted", r);
  r = await run("applyForApiAccess", {data: FORM({tool: "Other Net"}), rawRequest: {ip: "10.0.0.2", headers: {}}});
  check("1f another network still can", r.ok, r);
  check("1g nothing left the machine (email skipped without a key)", blocked.length === 0, blocked);
  void before;

  // ── Admin list / approve ────────────────────────────────────────────────
  r = await run("apiAdminList", {auth: {uid: "u1", token: {}}});
  check("2a non-admins can't list", !r.ok && r.code === "permission-denied", r);
  r = await run("apiAdminList", {auth: ADMIN});
  check("2b the admin sees applications, no key material", r.ok && r.data.applications.some((a) => a.id === appId) && !/keyHash|pk_live_[0-9A-Za-z]{20}/.test(JSON.stringify(r.data)), r);
  r = await run("apiAdminApprove", {auth: {uid: "admin-1", token: {admin: true, auth_time: now() - 900}}, data: {applicationId: appId}});
  check("2c approving needs a fresh sign-in", !r.ok && r.details && r.details.reauthRequired === true, r);
  r = await run("apiAdminApprove", {auth: {uid: "u1", token: {auth_time: now()}}, data: {applicationId: appId}});
  check("2d non-admins can't approve", !r.ok && r.code === "permission-denied", r);
  r = await run("apiAdminApprove", {auth: ADMIN, data: {applicationId: appId}});
  const key = r.data && r.data.key;
  check("2e approval issues a live partner key once", r.ok && /^pk_live_/.test(key || "") && r.data.partnerId === "acme-lister", r.ok ? {partnerId: r.data.partnerId} : r);
  const p = (await db.doc("apiPartners/acme-lister").get()).data();
  check("2f only the hash and last 4 are stored", p && p.mode === "live" && p.keyLast4 === key.slice(-4) && !JSON.stringify(p).includes(key) && p.applicationId === appId && p.termsVersion === apps.TERMS_VERSION, p);
  r = await run("apiAdminApprove", {auth: ADMIN, data: {applicationId: appId}});
  check("2g a second click doesn't issue a second key", !r.ok && r.code === "failed-precondition", r);
  r = await run("apiAdminList", {auth: ADMIN});
  check("2h the list shows it approved, with last 4 only", r.ok && r.data.applications.find((a) => a.id === appId).status === "approved" &&
    r.data.partners.find((x) => x.partnerId === "acme-lister").keyLast4 === key.slice(-4) && !JSON.stringify(r.data).includes(key), r);
  const ctx = await keys.authenticate({db, FieldValue: admin.firestore.FieldValue, cfg: config.resolve("live"), auth: admin.auth()}, {pk: key, ck: "sk_conn_live_x"}).catch((e) => e.code);
  check("2i the issued key is a real live partner key (fails only on the seller key)", ctx === "invalid_connection_key", ctx);

  // ── Decline ─────────────────────────────────────────────────────────────
  const other = (await db.collection("apiApplications").where("tool", "==", "Other Net").get()).docs[0].id;
  r = await run("apiAdminDecline", {auth: ADMIN, data: {applicationId: other, reason: "Not a fit yet"}});
  check("3a decline works", r.ok && (await db.doc("apiApplications/" + other).get()).data().status === "declined", r);
  r = await run("apiAdminDecline", {auth: ADMIN, data: {applicationId: other}});
  check("3b can't decline twice", !r.ok, r);

  // ── Kill switch ─────────────────────────────────────────────────────────
  r = await run("apiAdminPartnerStatus", {auth: ADMIN, data: {partnerId: "acme-lister", status: "disabled", reason: "test"}});
  const st = (await db.doc("apiPartners/acme-lister").get()).data().status;
  const listed = (await keys.listPartners({db})).map((x) => x.partnerId);
  check("4a pausing a partner marks it disabled and hides it from sellers", r.ok && st === "disabled" && !listed.includes("acme-lister"), [r, st, listed]);
  r = await run("apiAdminPartnerStatus", {auth: ADMIN, data: {partnerId: "nope-tool", status: "active"}});
  check("4b unknown partner is not-found", !r.ok && r.code === "not-found", r);

  // ── Test-only partners ──────────────────────────────────────────────────
  await keys.createPartner({db, FieldValue: admin.firestore.FieldValue, cfg: config.resolve("live")}, {partnerId: "qa-tool", name: "QA Tool", testOnly: true});
  const seller = await admin.auth().createUser({email: `real-${Date.now()}@example.test`, password: "qa-pass-123456", emailVerified: true});
  await db.doc("users/" + seller.uid).set({sellerVerified: true, sellerAge18At: 1, sellerTermsVersion: "2026-11-17"});
  const qa = await admin.auth().createUser({uid: "qa_conn_" + Date.now().toString(36), email: `qa-${Date.now()}@example.test`, password: "qa-pass-123456", emailVerified: true});
  await db.doc("users/" + qa.uid).set({sellerVerified: true, sellerAge18At: 1, sellerTermsVersion: "2026-11-17"});
  const names = async (uid, email) => ((await run("listApiPartners", {auth: {uid, token: {email}}})).data || {partners: []}).partners.map((x) => x.partnerId);
  const realSees = await names(seller.uid, seller.email); const qaSees = await names(qa.uid, qa.email);
  check("5a a real seller does not see the test-only partner", !realSees.includes("qa-tool"), realSees);
  check("5b a QA account does", qaSees.includes("qa-tool"), qaSees);
  const consent = {accepted: true, version: require(path.join(FN, "lib/sellerApiConsent")).CONSENT.version, surface: "web"};
  r = await run("createApiConnection", {auth: {uid: seller.uid, token: {email: seller.email, auth_time: now()}}, data: {partnerId: "qa-tool", consent}});
  check("5c a real seller can't connect it", !r.ok && r.code === "not-found", r);
  r = await run("createApiConnection", {auth: {uid: qa.uid, token: {email: qa.email, auth_time: now()}}, data: {partnerId: "qa-tool", consent}});
  check("5d a QA account can", r.ok && /^sk_conn_live_/.test(r.data.key || ""), r.ok ? "ok" : r);

  // ── Test-only on approval, with a seller allowlist (2026-12-05) ──────────
  const listedSeller = await admin.auth().createUser({email: `listed-${Date.now()}@example.test`, password: "qa-pass-123456", emailVerified: true});
  await db.doc("users/" + listedSeller.uid).set({sellerVerified: true, sellerAge18At: 1, sellerTermsVersion: "2026-11-17"});
  r = await run("applyForApiAccess", {data: FORM({tool: "Pilot Lister"}), rawRequest: {ip: "10.0.0.3", headers: {}}});
  const pilotApp = r.data && r.data.applicationId;
  r = await run("applyForApiAccess", {data: FORM({tool: "Typo Lister"}), rawRequest: {ip: "10.0.0.4", headers: {}}});
  const typoApp = r.data && r.data.applicationId;
  r = await run("apiAdminApprove", {auth: ADMIN, data: {applicationId: typoApp, testOnly: true, testOnlyUids: ["no-such-uid-123"]}});
  check("6a a uid with no account is refused, nothing issued", !r.ok && r.code === "invalid-argument" && r.details && r.details.field === "testOnlyUids" &&
    (await db.doc("apiApplications/" + typoApp).get()).data().status === "new" && !(await db.doc("apiPartners/typo-lister").get()).exists, r);
  r = await run("apiAdminApprove", {auth: ADMIN, data: {applicationId: typoApp, testOnlyUids: [listedSeller.uid]}});
  check("6b a uid list without test-only is refused", !r.ok && r.code === "invalid-argument", r);
  r = await run("apiAdminApprove", {auth: ADMIN, data: {applicationId: pilotApp, testOnly: true, testOnlyUids: [listedSeller.uid]}});
  check("6c approve test-only with one listed seller", r.ok && r.data.testOnly === true && r.data.testOnlyUids.length === 1 && /^pk_live_/.test(r.data.key || ""), r.ok ? r.data.partnerId : r);
  const pp = (await db.doc("apiPartners/pilot-lister").get()).data();
  check("6d stored test-only with the list", pp.testOnly === true && pp.testOnlyUids.length === 1 && pp.testOnlyUids[0] === listedSeller.uid, pp);
  const listedSees = await names(listedSeller.uid, listedSeller.email);
  const realSees2 = await names(seller.uid, seller.email); const qaSees2 = await names(qa.uid, qa.email);
  check("6e VISIBLE to the listed seller", listedSees.includes("pilot-lister") && !listedSees.includes("qa-tool"), listedSees);
  check("6f HIDDEN from other sellers", !realSees2.includes("pilot-lister"), realSees2);
  check("6g visible to QA accounts", qaSees2.includes("pilot-lister"), qaSees2);
  r = await run("createApiConnection", {auth: {uid: seller.uid, token: {email: seller.email, auth_time: now()}}, data: {partnerId: "pilot-lister", consent}});
  check("6h CONNECT REFUSED for another seller (not-found, nothing written)", !r.ok && r.code === "not-found" &&
    (await db.collection("apiConnections").where("uid", "==", seller.uid).where("partnerId", "==", "pilot-lister").get()).empty, r);
  r = await run("createApiConnection", {auth: {uid: listedSeller.uid, token: {email: listedSeller.email, auth_time: now()}}, data: {partnerId: "pilot-lister", consent}});
  check("6i the listed seller can connect", r.ok && /^sk_conn_live_/.test(r.data.key || ""), r.ok ? "ok" : r);
  r = await run("apiAdminList", {auth: ADMIN});
  const pl = r.ok && r.data.partners.find((x) => x.partnerId === "pilot-lister");
  check("6j the admin list shows test-only and the uids", pl && pl.testOnly === true && pl.testOnlyUids[0] === listedSeller.uid, pl);
  const plain = r.ok && r.data.partners.find((x) => x.partnerId === "acme-lister");
  check("6k a plain approval is unchanged: not test-only, no list", plain && plain.testOnly === false && plain.testOnlyUids.length === 0, plain);
  r = await run("apiAdminPartnerStatus", {auth: ADMIN, data: {partnerId: "acme-lister", status: "active"}});
  const allSee = await names(seller.uid, seller.email);
  check("6l existing (non-test-only) partners still show to every seller", allSee.includes("acme-lister"), allSee);

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR", e && e.stack || e); process.exit(2); });

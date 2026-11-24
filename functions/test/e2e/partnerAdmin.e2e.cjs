// Partner onboarding end to end against the Firestore/Auth EMULATORS: request
// form → approve → sandbox key → live approval → live key → seller consent →
// revoke → kill switch, with the real callables and the real API core.
// Email is stubbed; nothing leaves the machine. Run: run-partner-e2e.sh (needs Java).
for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST"]) if (!process.env[k]) throw new Error(k + " unset: refusing");
process.env.GCLOUD_PROJECT = "demo-teebox";
process.env.TEEBOX_API_LIVE_IN_EMULATOR = "1";
process.env.OPS_ALERT_EMAIL = "ops@example.test";
process.env.PARTNER_EMAIL_CC = "founder@example.test";
for (const k of ["RESEND_API_KEY", "SMOKE_ALERT_WEBHOOK"]) delete process.env[k];
const path = require("node:path");
const assert = require("node:assert/strict");
const FN = path.join(__dirname, "..", "..");
const sent = []; let emailWorks = true;
const emailFile = require.resolve(path.join(FN, "lib/email"));
const realEmail = require(emailFile);
require.cache[emailFile].exports = {...realEmail, sendEmail: async (o) => { if (!emailWorks) throw new Error("down"); sent.push(o); return {sent: true, id: "x"}; }};
const logs = []; const keep = (w) => { const r = process[w].write.bind(process[w]); process[w].write = (c, ...a) => { logs.push(String(c)); return r(c, ...a); }; }; keep("stdout"); keep("stderr");
const fns = require(path.join(FN, "index.js"));
const admin = require(path.join(FN, "node_modules/firebase-admin"));
const core = require(path.join(FN, "lib/sellerApiCore"));
const keysLib = require(path.join(FN, "lib/sellerApiKeys"));
const {CONSENT} = require(path.join(FN, "lib/sellerApiConsent"));
const {sandboxDb} = require(path.join(FN, "lib/sandboxDb"));
const db = admin.firestore(); const sb = sandboxDb(db);
const now = () => Math.floor(Date.now() / 1000);
const ADM = () => ({uid: "adm", token: {admin: true, auth_time: now(), email: "adm@example.test"}});
const run = (n, data, auth = ADM()) => fns[n].run({auth, data, rawRequest: {ip: "9.9.9.9"}});
const apply = (o, ip = "1.1.1.1") => fns.requestPartnerAccess.run({auth: null, rawRequest: {ip}, data: {company: "Acme Lister", contactName: "Sam Reyes",
  email: "dev@acme.test", website: "acme.test", useCase: "List our sellers' golf items on TeeBox.", agree: true, agreementVersion: "v1", fax: "", ...o}});
const code = async (p) => { try { await p; return "ok"; } catch (e) { return e.code; } };
let n = 0; const ok = (m) => { n++; console.log("ok", n, m); };
const api = async (method, p, pk, ck, body) => {
  const e = {logError: () => {}, logInfo: () => {}, forMode: (m) => m === "live" ?
    {db, auth: admin.auth(), FieldValue: admin.firestore.FieldValue, Timestamp: admin.firestore.Timestamp, cfg: require(path.join(FN, "lib/sellerApiConfig")).resolve("live"), scanText: async () => ({clean: true}), logError: () => {}} :
    require(path.join(FN, "lib/sellerApiSandbox")).sandboxDeps({firestore: db, FieldValue: admin.firestore.FieldValue, Timestamp: admin.firestore.Timestamp, logError: () => {}})};
  const r = await core.handle(e, {method, path: p, query: {}, headers: {"x-teebox-partner-key": pk, "authorization": "Bearer " + ck}, body, bodyBytes: 0, ip: "1.1.1.1"});
  return [r.status, r.body.error ? r.body.error.code : r.body.environment || ""].join(" ");
};
(async () => {
  // The form
  assert.deepEqual(await apply({}), {ok: true});
  let apps = (await db.collection("apiPartnerApplications").get()).docs;
  assert.equal(apps.length, 1);
  const a = apps[0].data();
  assert.deepEqual([a.status, a.email, a.agreement.version, a.agreement.accepted, !!a.agreement.at.toMillis, "fax" in a], ["new", "dev@acme.test", "v1", true, true, false]); ok("request stored with the agreed version and time");
  assert.deepEqual([sent.length, sent[0].to, sent[0].subject], [1, "ops@example.test", "Partner request: Acme Lister"]); ok("founder told once, applicant not emailed");
  assert.ok(!JSON.stringify(logs).includes("dev@acme.test")); ok("no contact details in the logs");
  await apply({fax: "x"}); assert.equal((await db.collection("apiPartnerApplications").get()).size, 1); ok("honeypot looks fine and stores nothing");
  for (const bad of [{company: ""}, {email: "x"}, {agree: false}, {extra: 1}]) assert.equal(await code(apply(bad)), "invalid-argument");
  ok("bad requests refused");
  await apply({company: "<img src=x onerror=1>", email: "two@acme.test", useCase: "<script>alert(1)</script> and more text"}, "2.2.2.2");
  assert.ok(!/<script>|<img/.test(sent[1].html)); ok("email body escaped");
  emailWorks = false; await apply({company: "Mail Down Co", email: "three@acme.test"}, "3.3.3.3"); emailWorks = true;
  assert.equal((await db.collection("apiPartnerApplications").get()).size, 3);
  assert.ok(logs.some((l) => l.includes("New API partner application")) && !logs.some((l) => l.includes("three@acme.test"))); ok("email down: saved, alerted, no contact details in the alert");
  assert.equal(await code(apply({})), "ok"); assert.equal(await code(apply({})), "resource-exhausted"); ok("two a day per email");
  for (let k = 0; k < 8; k++) await apply({email: `many${k}@acme.test`}, "4.4.4.4").catch(() => {});
  assert.equal((await db.collection("apiPartnerApplications").where("email", ">=", "many").where("email", "<", "manz").get()).size, 5); ok("five a day per address");
  assert.ok(!(await db.collection("guestRateLimits").get()).docs.some((d) => /acme|4\.4\.4\.4/.test(d.id + JSON.stringify(d.data())))); ok("limits keep no address or email");
  // Approve
  const id = apps[0].id; const other = (await db.collection("apiPartnerApplications").where("company", "==", "Mail Down Co").get()).docs[0].id;
  const D = {applicationId: id, decision: "approve", partnerId: "acme-lister"};
  assert.equal(await code(run("decidePartnerApplication", D, {uid: "x", token: {auth_time: now()}})), "permission-denied");
  assert.equal(await code(run("decidePartnerApplication", {...D, partnerId: "Bad Id"})), "invalid-argument");
  assert.equal(await code(run("issuePartnerKey", {partnerId: "acme-lister", mode: "test"})), "not-found"); ok("no key before approval");
  assert.equal((await run("decidePartnerApplication", D)).ok, true);
  assert.equal((await run("decidePartnerApplication", D)).noop, true);
  {
    const links = () => sent.filter((x) => x.template === "PartnerKeyLink"); const tok = (m) => /developers\/key\/#([A-Za-z0-9_-]{43})/.exec(m.text)[1];
    assert.deepEqual([links().length, links()[0].to, links()[0].cc], [1, "dev@acme.test", ["founder@example.test"]]); ok("approved: one email with a link, founder copied, none on a repeat");
    const body = links()[0].text + links()[0].html; assert.ok(!/pk_(test|live)_/.test(body) && /developers\/terms/.test(body)); ok("no key in the email");
    const reveal = (t) => run("revealPartnerKey", {token: t}, null);
    const t1 = tok(links()[0]);
    for (const bad of ["", "x", "a".repeat(43), {}, null]) assert.equal(await code(reveal(bad)), "not-found"); ok("made-up links refused");
    const r1 = await reveal(t1); assert.ok(/^pk_test_/.test(r1.key)); assert.equal(await code(reveal(t1)), "not-found"); ok("link shows the key once");
    assert.ok(!JSON.stringify(logs).includes(r1.key) && !JSON.stringify(logs).includes(t1)); ok("neither key nor link in the logs");
    const stored = JSON.stringify((await db.collection("apiKeyLinks").get()).docs.map((x) => [x.id, x.data()])); assert.ok(!stored.includes(t1) && !stored.includes(r1.key)); ok("link and key stored only as hashes");
    await run("emailPartnerKeyLink", {partnerId: "acme-lister", mode: "test"}); const t2 = tok(links()[1]);
    await run("emailPartnerKeyLink", {partnerId: "acme-lister", mode: "test"}); const t3 = tok(links()[2]);
    assert.equal(await code(reveal(t2)), "not-found"); ok("a newer link replaces the older");
    await run("setPartnerStatus", {partnerId: "acme-lister", mode: "test", status: "disabled"}); assert.equal(await code(reveal(t3)), "failed-precondition");
    await run("setPartnerStatus", {partnerId: "acme-lister", mode: "test", status: "active"}); assert.ok(/^pk_test_/.test((await reveal(t3)).key)); ok("turned off: refused and the link still works once turned on");
    await run("emailPartnerKeyLink", {partnerId: "acme-lister", mode: "test"}); const t4 = tok(links()[3]);
    for (const x of (await db.collection("apiKeyLinks").where("status", "==", "open").get()).docs) await x.ref.update({expiresAtMs: Date.now() - 1});
    assert.equal(await code(reveal(t4)), "not-found"); ok("expired link refused");
    assert.equal(await code(run("emailPartnerKeyLink", {partnerId: "acme-lister", mode: "test"}, {uid: "x", token: {}})), "permission-denied"); ok("sending a link is admin only");
  }
  assert.equal(await code(run("decidePartnerApplication", {...D, applicationId: other})), "failed-precondition"); ok("approved once; an id is given out once");
  assert.equal(await code(run("decidePartnerApplication", {applicationId: id, decision: "reject"})), "failed-precondition");
  assert.equal((await run("decidePartnerApplication", {applicationId: other, decision: "reject", reason: "test"})).ok, true); ok("reject");
  // Sandbox key
  const t1 = await run("issuePartnerKey", {partnerId: "acme-lister", mode: "test"});
  assert.match(t1.key, /^pk_test_/);
  await sb.doc("users/sbseller-ready").set({displayName: "Fairway Finds", sellerVerified: true, sellerAge18At: 1, sellerTermsVersion: "2026-11-17", stripeChargesEnabled: true});
  const tc = await run("issuePartnerKey", {partnerId: "acme-lister", mode: "test", kind: "connection", sellerUid: "sbseller-ready"});
  assert.equal(await api("GET", "/v1/me", t1.key, tc.key), "200 sandbox"); ok("sandbox key and test connection work");
  const t2 = await run("issuePartnerKey", {partnerId: "acme-lister", mode: "test"});
  assert.equal(await api("GET", "/v1/me", t1.key, tc.key), "401 invalid_partner_key");
  assert.equal(await api("GET", "/v1/me", t2.key, tc.key), "200 sandbox"); ok("replacing a key stops the old one");
  assert.equal(await code(run("issuePartnerKey", {partnerId: "acme-lister", mode: "test", kind: "connection", sellerUid: "nobody"})), "invalid-argument");
  assert.equal(await code(run("issuePartnerKey", {partnerId: "acme-lister", mode: "live", kind: "connection", sellerUid: "sbseller-ready"})), "failed-precondition"); ok("no admin-made connection keys for real sellers");
  // Live
  assert.equal(await code(run("issuePartnerKey", {partnerId: "acme-lister", mode: "live"})), "failed-precondition"); ok("live key refused before live approval");
  assert.equal(await code(run("setPartnerLive", {partnerId: "never-heard", approved: true})), "not-found");
  await run("setPartnerLive", {partnerId: "acme-lister", approved: true});
  const l1 = await run("issuePartnerKey", {partnerId: "acme-lister", mode: "live"});
  assert.match(l1.key, /^pk_live_/); ok("approved for live, live key made");
  // The seller connects, with consent, through the real callables
  const u = (await admin.auth().createUser({email: `qa-pa-${Date.now()}@example.test`, password: "qa-pass-123456", emailVerified: true})).uid;
  await db.doc("users/" + u).set({displayName: "QA", sellerVerified: true, sellerAge18At: 1, sellerTermsVersion: "2026-11-17", stripeChargesEnabled: true});
  await new Promise((r) => setTimeout(r, 1200));
  const S = {uid: u, token: {auth_time: now()}};
  const tools = await run("listApiPartners", {}, S);
  assert.deepEqual([tools.open, tools.partners.map((p) => p.partnerId)], [true, ["acme-lister"]]); ok("the tool is offered once approved for live");
  assert.equal(await code(run("createApiConnection", {partnerId: "acme-lister"}, S)), "failed-precondition"); ok("no connection without consent");
  const c = await run("createApiConnection", {partnerId: "acme-lister", consent: {accepted: true, version: CONSENT.version, surface: "web"}}, S);
  assert.equal(await api("GET", "/v1/me", l1.key, c.key), "200 live"); ok("seller connected: live request works");
  const list = (await run("listApiConnections", {}, S)).connections;
  assert.equal(list[0].status, "active"); assert.ok(!JSON.stringify(list).includes(c.key)); ok("Connected tools shows it, never the key");
  // Live approval taken away: at once, for requests, new connections and mid-request
  const ctx = await keysLib.authenticate({db, auth: admin.auth(), cfg: require(path.join(FN, "lib/sellerApiConfig")).resolve("live")}, {pk: l1.key, ck: c.key});
  await run("setPartnerLive", {partnerId: "acme-lister", approved: false});
  assert.equal(await api("GET", "/v1/me", l1.key, c.key), "403 partner_not_live");
  assert.equal(await code(db.runTransaction((tx) => keysLib.recheck({db, auth: admin.auth()}, ctx, tx))), "partner_not_live");
  assert.deepEqual((await run("listApiPartners", {}, S)).partners, []);
  assert.equal(await code(run("createApiConnection", {partnerId: "acme-lister", consent: {accepted: true, version: CONSENT.version}}, S)), "not-found");
  assert.equal(await code(run("issuePartnerKey", {partnerId: "acme-lister", mode: "live"})), "failed-precondition");
  assert.equal(await api("GET", "/v1/me", t2.key, tc.key), "200 sandbox"); ok("live approval removed: live stops at once, sandbox keeps working");
  await run("setPartnerLive", {partnerId: "acme-lister", approved: true});
  assert.equal(await api("GET", "/v1/me", l1.key, c.key), "200 live"); ok("approved again: works again");
  // Kill switch
  await run("setPartnerStatus", {partnerId: "acme-lister", status: "disabled", mode: "both", reason: "test"});
  assert.equal(await api("GET", "/v1/me", l1.key, c.key), "403 partner_disabled"); assert.equal(await api("GET", "/v1/me", t2.key, tc.key), "403 partner_disabled"); ok("kill switch stops both");
  await run("setPartnerStatus", {partnerId: "acme-lister", status: "active", mode: "both"});
  assert.equal(await api("GET", "/v1/me", l1.key, c.key), "200 live");
  assert.equal(await code(run("setPartnerStatus", {partnerId: "nobody-here", status: "disabled", mode: "both"})), "not-found"); ok("and back on");
  // Seller revokes; admin revokes
  await run("revokeApiConnection", {connectionId: c.connectionId}, S);
  assert.equal(await api("GET", "/v1/me", l1.key, c.key), "401 invalid_connection_key");
  const ev = (await db.collection("apiConsents").where("uid", "==", u).get()).docs.map((d) => d.data().event).sort();
  assert.deepEqual(ev, ["granted", "revoked"]); ok("seller disconnects: key dead, grant and revoke on record");
  const c2 = await run("createApiConnection", {partnerId: "acme-lister", consent: {accepted: true, version: CONSENT.version, surface: "web"}}, S);
  assert.equal((await run("revokePartnerKey", {partnerId: "acme-lister", mode: "live"})).revoked, true);
  assert.equal(await api("GET", "/v1/me", l1.key, c2.key), "401 invalid_partner_key");
  assert.equal((await run("revokePartnerKey", {partnerId: "acme-lister", mode: "live"})).revoked, false);
  const l2 = await run("issuePartnerKey", {partnerId: "acme-lister", mode: "live"});
  assert.equal(await api("GET", "/v1/me", l2.key, c2.key), "200 live"); ok("live key revoked, then a new one");
  // What is kept, what is shown
  const view = JSON.stringify(await run("listPartnerApplications", {}));
  const all = [t1, t2, tc, l1, l2].map((k) => k.key).concat(c.key, c2.key);
  assert.ok(view.includes("acme-lister") && !all.some((k) => view.includes(k)) && !/[0-9a-f]{64}/.test(view)); ok("the admin list carries no key and no hash");
  let dump = "";
  for (const col of await db.listCollections()) for (const d of (await col.get()).docs) dump += d.id + JSON.stringify(d.data());
  assert.ok(!all.some((k) => dump.includes(k))); assert.ok(!all.some((k) => logs.join("").includes(k))); assert.ok(!all.some((k) => JSON.stringify(sent).includes(k))); ok("no key in the database, the logs or any email");
  const acts = (await db.collection("adminActions").get()).docs.map((d) => d.data().action);
  for (const x of ["partner_application_approve", "partner_application_reject", "partner_key_issued", "partner_key_revoked", "partner_live_approved", "partner_live_removed", "partner_disabled", "partner_active"]) assert.ok(acts.includes(x), x);
  ok("every admin change logged");
  console.log("PASS " + n); process.exit(0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });

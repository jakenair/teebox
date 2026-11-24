// functions/test/unit/partnerAdmin.test.js: the partner request form, and the pages around it.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const P = require("../../lib/partnerApplications");
const admin = require("../../partnerAdmin");

const ROOT = path.join(__dirname, "..", "..", "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const good = (o) => ({company: "Fairway Tools, Inc.", contactName: "Sam Reyes", email: "Dev@Example.test", website: "example.test",
  useCase: "List our sellers' golf items on TeeBox.", agree: true, agreementVersion: P.AGREEMENT.version, fax: "", ...o});

test("a good request is accepted, trimmed and normalised", () => {
  const r = P.checkApplication(good({company: "  Fairway Tools, Inc.  "}));
  assert.deepEqual(r.value, {company: "Fairway Tools, Inc.", contactName: "Sam Reyes", email: "dev@example.test",
    website: "https://example.test/", useCase: "List our sellers' golf items on TeeBox."});
  assert.equal(P.checkApplication(good({useCase: "Line one of a longer answer.\nLine two."})).ok, true);
});
test("every field is checked", () => {
  const bad = {company: ["", "a", "x".repeat(81), 5, {}, ["x"], "two\nlines", "a‮b", "ㅤㅤ"], contactName: ["", null],
    email: ["", "nope", "a@b", "a b@example.test", "a@example.test\nbcc: x@y.test", "<a@example.test>"],
    website: ["", "javascript:alert(1)", "ftp://example.test", "http://localhost", "https://1.2.3.4", "https://user:pw@example.test", "data:text/html,x", "not a site"],
    useCase: ["", "too short", "x".repeat(1501)], agree: [false, "true", 1, undefined]};
  for (const [k, vs] of Object.entries(bad)) {
    for (const v of vs) {
      const r = P.checkApplication(good({[k]: v}));
      assert.equal(r.ok, false, `${k}=${JSON.stringify(v)}`);
      assert.ok(r.errors[k], `${k}=${JSON.stringify(v)} names the field`);
    }
  }
  assert.ok(P.checkApplication(good({agreementVersion: "old"})).errors.agree);
  assert.ok(P.checkApplication(good({isAdmin: true})).errors.isAdmin);
  for (const v of [null, undefined, [], "x", 7]) assert.equal(P.checkApplication(v).ok, false);
});
test("the hidden field marks a script, whatever else was sent", () => {
  for (const v of ["x", 1, {}, true]) assert.equal(P.checkApplication(good({fax: v})).spam, true);
  assert.ok(!P.checkApplication(good({fax: "  "})).spam);
});
test("partner id suggestions are valid ids", () => {
  const {PARTNER_ID_RE} = require("../../lib/sellerApiKeys");
  for (const [c, want] of [["Fairway Tools, Inc.", "fairway-tools-inc"], ["Ünïcode Gölf", "u-ni-code-go-lf"], ["A".repeat(80), "a".repeat(40)]]) {
    const s = P.suggestPartnerId(c);
    assert.match(s, PARTNER_ID_RE);
    if (c !== "Ünïcode Gölf") assert.equal(s, want);
  }
  assert.equal(P.suggestPartnerId("!!!"), "");
});
test("every admin call refuses the signed out, the not-admin, and (for changes) a stale sign-in", async () => {
  const code = async (fn, auth) => { try { await fn.run({auth, data: {partnerId: "acme", mode: "test", status: "disabled", approved: true, applicationId: "abcdef1", decision: "approve"}}); return "ran"; } catch (e) { return e.code; } };
  const now = Math.floor(Date.now() / 1000);
  for (const n of ["listPartnerApplications", "decidePartnerApplication", "issuePartnerKey", "revokePartnerKey", "setPartnerStatus", "setPartnerLive"]) {
    assert.equal(await code(admin[n], null), "unauthenticated", n);
    assert.equal(await code(admin[n], {uid: "u", token: {auth_time: now}}), "permission-denied", n);
    assert.equal(await code(admin[n], {uid: "u", token: {admin: "true", auth_time: now}}), "permission-denied", n);
    if (n !== "listPartnerApplications") assert.equal(await code(admin[n], {uid: "u", token: {admin: true, auth_time: now - 301}}), "failed-precondition", n);
  }
});
test("the form posts what the server checks, and asks people to accept the version the server wants", () => {
  const html = read("developers/index.html");
  assert.ok(html.includes(`data-agreement-version="${P.AGREEMENT.version}"`));
  for (const k of Object.keys(P.FIELDS)) {
    assert.match(html, new RegExp(`id="pf-${k}" name="${k}" maxlength="${P.FIELDS[k].max}"`), k);
    assert.ok(html.includes(`id="pe-${k}"`));
  }
  assert.ok(html.includes(`href="${P.AGREEMENT.terms}"`) && html.includes(`href="${P.AGREEMENT.sandbox}"`));
  assert.ok(html.includes("cloudfunctions.net/requestPartnerAccess"));
});
test("a published legal page carries the version the form asks for", () => {
  for (const p of ["developers/terms/index.html", "developers/sandbox-agreement/index.html"]) {
    if (!fs.existsSync(path.join(ROOT, p))) continue;
    assert.ok(read(p).includes(`data-agreement-version="${P.AGREEMENT.version}"`), p);
    assert.match(read(p), /Last updated/);
  }
});
test("the partner overview: no claims about checking items, real fee, links to the form", () => {
  const html = read("developers/partners/index.html");
  assert.ok(!/authentic|verif|guarantee|inspect/i.test(html));
  assert.ok(html.includes("8.5%") && html.includes("/developers/#request"));
  const {SELLER_FEE_RATE} = (() => { try { return require("../../lib/fees"); } catch (_e) { return {}; } })();
  if (SELLER_FEE_RATE !== undefined) assert.equal(SELLER_FEE_RATE, 0.085);
  assert.ok(read("developers/index.html").includes('href="/developers/partners/"'));
});
test("the admin page keeps a key on screen only: no storage, no logging", () => {
  const html = read("admin/partners/index.html");
  assert.ok(html.includes("initializeAuth(") && !/[^.]getAuth\(app/.test(html));
  assert.ok(!/localStorage|sessionStorage|console\.|innerHTML|indexedDB/.test(html));
  assert.ok(html.includes('content="noindex'));
  const server = read("functions/partnerAdmin.js");
  assert.ok(![...server.matchAll(/logger\.\w+\([^;]*;|logAction\([^;]*;|sendEmail\([^;]*;/g)].some((m) => /r\.key(?!\.slice\(-4\))|\bkey:/.test(m[0])));
});

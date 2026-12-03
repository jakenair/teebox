// Partner applications (2026-12-03): pure checks.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const apps = require("../../lib/apiApplications");

const FORM = (o) => ({tool: "Acme Lister", company: "Acme Inc.", name: "Pat Doe", email: "Pat@Acme.example", website: "acme.example",
  sellers: "11-50", useCase: "We crosslist golf gear for resellers.", acceptTerms: true, termsVersion: apps.TERMS_VERSION, ...(o || {})});

test("a good form passes, normalized", () => {
  const r = apps.validateApplication(FORM());
  assert.equal(r.ok, true);
  assert.equal(r.value.email, "pat@acme.example");
  assert.equal(r.value.website, "https://acme.example/");
});
test("terms must be accepted at the current version", () => {
  for (const o of [{acceptTerms: false}, {acceptTerms: "true"}, {termsVersion: "2026-11-01"}]) {
    const r = apps.validateApplication(FORM(o));
    assert.equal(r.ok, false); assert.equal(r.errors[0].field, "acceptTerms");
  }
});
test("websites: only http(s) hosts", () => {
  for (const w of ["javascript:alert(1)", "ftp://x.com", "https://user:pw@x.com", "localhost", ""]) assert.ok(!apps.normWebsite(w), w);
  assert.equal(apps.normWebsite("http://shop.example/path"), "http://shop.example/path");
});
test("control characters are stripped, lengths capped", () => {
  const r = apps.validateApplication(FORM({tool: "Acme\u0000\u0007 Lister"}));
  assert.equal(r.value.tool, "Acme   Lister".replace(/\s+/g, (m) => m));
  assert.equal(apps.validateApplication(FORM({useCase: "x".repeat(1001)})).ok, false);
  assert.equal(apps.validateApplication(FORM({tool: "x".repeat(81)})).ok, false);
});
test("partner ids from tool names", () => {
  assert.equal(apps.partnerIdFrom("Acme Lister"), "acme-lister");
  assert.equal(apps.partnerIdFrom("  Vendoo!! "), "vendoo");
  assert.equal(apps.partnerIdFrom("Crème Brûlée Tool"), "creme-brulee-tool");
  assert.equal(apps.partnerIdFrom("!"), "");
  assert.ok(apps.partnerIdFrom("x".repeat(80)).length <= 40);
});
test("network tag is salted and not the address", () => {
  const t = apps.networkTag("1.2.3.4", "s");
  assert.match(t, /^[0-9a-f]{32}$/); assert.notEqual(t, apps.networkTag("1.2.3.4", "t")); assert.ok(!t.includes("1.2.3.4"));
});
test("the founder email escapes HTML", () => {
  const m = apps.applicationEmail("abc", apps.validateApplication(FORM({tool: "<img src=x onerror=alert(1)>", useCase: "<script>alert(1)</script> golf tools"})).value);
  assert.ok(!m.html.includes("<script>") && !m.html.includes("<img"));
  assert.ok(m.text.includes("/admin/api/"));
  assert.ok(m.subject.length <= 60);
});
test("the terms page, the form and the code agree on the version", () => {
  const root = path.join(__dirname, "..", "..", "..");
  const terms = fs.readFileSync(path.join(root, "developers/terms/index.html"), "utf8");
  const dev = fs.readFileSync(path.join(root, "developers/index.html"), "utf8");
  assert.match(terms, new RegExp("Version " + apps.TERMS_VERSION));
  assert.doesNotMatch(terms, /\[(BLANK|CONFIRM)|Notes for counsel|What the screen says today|Gaps between/);
  assert.ok(dev.includes(`const TERMS_VERSION = '${apps.TERMS_VERSION}'`));
  assert.ok(dev.includes(`(version ${apps.TERMS_VERSION})`));
});
test("Partner Kit limits match the code", () => {
  const L = require("../../lib/sellerApiConfig").LIMITS;
  const kit = fs.readFileSync(path.join(__dirname, "..", "..", "..", "developers/partners/index.html"), "utf8");
  assert.ok(kit.includes(`<td>${L.requestsPerMinute}</td>`));
  assert.ok(kit.includes(`<td>${L.partnerRequestsPerMinute.toLocaleString("en-US")}</td>`));
  assert.ok(kit.includes(`<td>${L.photoUrlsMax}</td>`));
  assert.doesNotMatch(kit, /(?![©®™])\p{Extended_Pictographic}/u);
});

// Seller API fixes 2026-12-05:
//   8a broken JSON answers the documented invalid_json (when the body arrives raw)
//   8b a disconnected or replaced key answers connection_revoked, not invalid_connection_key
//   8c OpenAPI documents every error field the code sends
//   9  test-only partners: QA accounts + an explicit seller allowlist
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {fakeFirestore, Timestamp, FieldValue} = require("./helpers/fakeFirestore");
const FN = path.join(__dirname, "..", "..");
const core = require(path.join(FN, "lib/sellerApiCore"));
const keys = require(path.join(FN, "lib/sellerApiKeys"));
const config = require(path.join(FN, "lib/sellerApiConfig"));
const apps = require(path.join(FN, "lib/apiApplications"));

const LIVE = config.resolve("live", {GCLOUD_PROJECT: "teebox-market"});
const TEST = config.resolve("test", {GCLOUD_PROJECT: "teebox-market"});
const AGREE = {method: "connected_tools_screen", consent: {accepted: true, version: require(path.join(FN, "lib/sellerApiConsent")).CONSENT.version, surface: "web"}};
const DRIVER = {title: "TaylorMade Qi10 Driver", brand: "TaylorMade", category: "driver", condition: "Very Good", price: 249.99,
  description: "Light marks.", specs: {model: "Qi10", loft: "10.5", flex: "S", dexterity: "RH"}, photo_urls: ["https://img.test/a.jpg"]};

/** A whole API on a fake database with one partner and one seller connection. */
async function world(cfg = LIVE) {
  const f = fakeFirestore({"users/s1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true},
    "users/s2": {sellerVerified: true}});
  const d = {db: f.db, FieldValue, Timestamp, cfg};
  const p = await keys.createPartner(d, {partnerId: "acme", name: "Acme"});
  const q = await keys.createPartner(d, {partnerId: "other", name: "Other"});
  const c = await keys.createConnection(d, {uid: "s1", partnerId: "acme", ...AGREE});
  const deps = {...d, auth: {getUser: async (uid) => ({uid, emailVerified: true, disabled: false, providerData: []})},
    scanText: async () => ({clean: true}),
    fetchPhoto: async (u) => ({buffer: Buffer.from(u), contentType: "image/jpeg", ext: "jpg"}),
    storePhoto: async ({uid, listingId, index}) => `https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/listings%2F${uid}%2F${listingId}%2F${index}.jpg?alt=media`,
    logError: () => {}};
  const env = {logError: () => {}, forMode: () => deps};
  const call = (method, pth, body, o = {}) => core.handle(env, {method, path: pth, query: o.query || {}, body,
    bodyBytes: Buffer.isBuffer(body) ? body.length : o.bodyBytes, ip: "1.2.3.4",
    headers: {"x-teebox-partner-key": o.pk || p.key, "authorization": "Bearer " + (o.ck || c.key), "content-type": "application/json", ...(o.headers || {})}});
  return {f, d, deps, p, q, c, call};
}
const code = (r) => `${r.status} ${r.body.error ? r.body.error.code : "ok"}`;

// ── 8a ─────────────────────────────────────────────────────────────────────
test("8a broken JSON sent raw: invalid_json, JSON body, request id header, nothing written", async () => {
  const w = await world();
  const before = w.f.store.size;
  for (const raw of ['{"title": "Driver", "price":', "null", "{not json", "[1,", "\"unterminated", "{\"a\":1}}"]) {
    for (const [m, p] of [["POST", "/v1/listings"], ["PATCH", "/v1/listings/L1"]]) {
      const r = await w.call(m, p, Buffer.from(raw));
      assert.equal(code(r), "400 invalid_json", `${m} ${raw}`);
      assert.ok(r.headers["X-Request-Id"] && r.headers["X-Request-Id"] === r.body.request_id);
      assert.match(r.headers["Content-Type"], /^application\/json/);
    }
  }
  // As a string too (a server that hands text over).
  assert.equal(code(await w.call("POST", "/v1/listings", "null")), "400 invalid_json");
  // No keys at all: the broken body is still answered in JSON.
  const nk = await core.handle({forMode: () => w.deps}, {method: "POST", path: "/v1/listings", query: {}, body: Buffer.from("null"),
    headers: {"content-type": "application/json"}});
  assert.equal(code(nk), "400 invalid_json");
  // Only rate-limit / audit rows for the authenticated calls; no listing.
  assert.equal([...w.f.store.keys()].filter((k) => k.startsWith("listings/")).length, 0);
  assert.ok(w.f.store.size >= before);
});

test("8a valid JSON sent raw works the same as parsed JSON; an empty raw body is no body", async () => {
  const w = await world();
  const r = await w.call("POST", "/v1/listings", Buffer.from(JSON.stringify(DRIVER)));
  assert.equal(code(r), "201 ok");
  const id = r.body.listing.id;
  { const pr = await w.call("PATCH", "/v1/listings/" + id, Buffer.from(JSON.stringify({price: 199}))); assert.equal(code(pr), "200 ok", JSON.stringify(pr.body)); }
  assert.equal(code(await w.call("POST", `/v1/listings/${id}/end`, Buffer.from(""))), "200 ok");
  assert.equal(code(await w.call("PATCH", "/v1/listings/" + id, Buffer.from("  "))), "400 invalid_json", "a PATCH needs an object");
});

test("8a a literal null is never 'no body' on sandbox sell; non-JSON types are still 415", async () => {
  const w = await world(TEST);
  const r = await w.call("POST", "/v1/listings", DRIVER);
  const id = r.body.listing.id;
  assert.equal(code(await w.call("POST", `/v1/sandbox/listings/${id}/sell`, Buffer.from("null"))), "400 invalid_json");
  assert.equal(code(await w.call("POST", `/v1/sandbox/listings/${id}/sell`, null)), "400 invalid_json");
  assert.equal(code(await w.call("POST", `/v1/sandbox/listings/${id}/sell`, undefined)), "200 ok");
  assert.equal(code(await w.call("POST", "/v1/listings", Buffer.from("{}"), {headers: {"content-type": "text/plain"}})), "415 unsupported_media_type");
  assert.equal(code(await w.call("POST", "/v1/listings", "title=x", {headers: {"content-type": "application/x-www-form-urlencoded"}})), "415 unsupported_media_type");
});

test("8a parseBody is pure: parsed bodies pass through untouched", () => {
  const o = {a: 1};
  assert.equal(core.parseBody({method: "POST", body: o}), o);
  assert.equal(core.parseBody({method: "POST", body: undefined}), undefined);
  assert.deepEqual(core.parseBody({method: "POST", body: Buffer.from('{"a":1}')}), {a: 1});
  for (const bad of ["{", "null", "[]", "1", "\"x\"", "true"]) {
    assert.throws(() => core.parseBody({method: "POST", body: Buffer.from(bad)}), (e) => e.code === "invalid_json" && e.status === 400, bad);
  }
});

// ── 8b ─────────────────────────────────────────────────────────────────────
test("8b after a seller disconnects: connection_revoked, and the key never works again", async () => {
  const w = await world();
  assert.equal(code(await w.call("GET", "/v1/me")), "200 ok");
  await keys.revokeConnection(w.d, {uid: "s1", connectionId: w.c.connectionId});
  const r = await w.call("GET", "/v1/me");
  assert.equal(code(r), "401 connection_revoked");
  assert.match(r.body.error.message, /disconnected/);
  const t = w.f.store.get("apiKeys/" + keys.hashKey(w.c.key));
  assert.equal(t.kind, "revoked_connection");
  assert.equal(t.uid, undefined, "a tombstone carries no uid");
  assert.equal(t.partnerId, "acme");
  // Every route refuses it, writes included.
  for (const [m, p, b] of [["POST", "/v1/listings", DRIVER], ["PATCH", "/v1/listings/L1", {price: 1}], ["POST", "/v1/listings/L1/end"], ["GET", "/v1/listings"]]) {
    assert.equal(code(await w.call(m, p, b)), "401 connection_revoked", `${m} ${p}`);
  }
  // A forged "connection" doc can't be made out of the tombstone by the API itself.
  await assert.rejects(keys.authenticate(w.deps, {pk: w.p.key, ck: w.c.key}), (e) => e.code === "connection_revoked");
});

test("8b revoked vs never existed vs another partner's key", async () => {
  const w = await world();
  await keys.revokeConnection(w.d, {uid: "s1", connectionId: w.c.connectionId});
  assert.equal(code(await w.call("GET", "/v1/me", null, {ck: keys.newKey("sk_conn_live_")})), "401 invalid_connection_key");
  // Another partner holding the revoked key learns nothing about it.
  assert.equal(code(await w.call("GET", "/v1/me", null, {pk: w.q.key})), "401 invalid_connection_key");
  // A paused partner is told it is paused first.
  await keys.setPartnerStatus(w.d, {partnerId: "acme", status: "disabled"});
  assert.equal(code(await w.call("GET", "/v1/me")), "403 partner_disabled");
  await keys.setPartnerStatus(w.d, {partnerId: "acme", status: "active"});
  // An old partner key is still just invalid.
  const old = w.p.key;
  await keys.rotatePartnerKey(w.d, {partnerId: "acme"});
  assert.equal(code(await w.call("GET", "/v1/me", null, {pk: old})), "401 invalid_partner_key");
});

test("8b connecting again: the old key says it was replaced, the new one works", async () => {
  const w = await world();
  const c2 = await keys.createConnection(w.d, {uid: "s1", partnerId: "acme", ...AGREE});
  const r = await w.call("GET", "/v1/me");
  assert.equal(code(r), "401 connection_revoked");
  assert.match(r.body.error.message, /replaced/);
  assert.equal(code(await w.call("GET", "/v1/me", null, {ck: c2.key})), "200 ok");
  // Exactly one working key for the seller: keys looked up by uid find only it.
  const byUid = (await w.f.db.collection("apiKeys").where("uid", "==", "s1").get()).docs;
  assert.equal(byUid.length, 1);
  assert.equal(byUid[0].data().connectionId, c2.connectionId);
});

test("8b session reset leaves a tombstone too", async () => {
  const w = await world();
  const gone = await keys.revokeAfterReset(w.d, w.c.connectionId);
  assert.ok(gone);
  const t = w.f.store.get("apiKeys/" + keys.hashKey(w.c.key));
  assert.equal(t.kind, "revoked_connection");
  assert.equal(t.revokedReason, "session_reset");
  const r = await w.call("GET", "/v1/me");
  assert.equal(code(r), "401 connection_revoked");
  assert.match(r.body.error.message, /secured their account/);
});

test("8b keys are still only ever looked up by SHA-256, never compared in the clear", () => {
  const src = fs.readFileSync(path.join(FN, "lib/sellerApiKeys.js"), "utf8");
  assert.match(src, /apiKeys\/\$\{hashKey\(ck\)\}/);
  assert.match(src, /connection\.keyHash !== hashKey\(ck\)/);
});

// ── 8c ─────────────────────────────────────────────────────────────────────
test("8c OpenAPI documents every error field the code sends, already_ended and photo_errors on PATCH", () => {
  const spec = JSON.parse(fs.readFileSync(path.join(FN, "..", "developers/openapi.json"), "utf8"));
  const errProps = spec.components.schemas.Error.properties.error.properties;
  for (const k of ["code", "message", "errors", "fields", "category", "photo_errors", "resets_at", "daily_limit", "retry_after"]) {
    assert.ok(errProps[k], "Error.error." + k);
  }
  // Every extra key the code puts on an ApiError is documented.
  const src = fs.readFileSync(path.join(FN, "lib/sellerApiCore.js"), "utf8");
  const extras = new Set();
  for (const m of src.matchAll(/new ApiError\([^;]*?,\s*\{([a-z_]+):/g)) extras.add(m[1]);
  for (const m of src.matchAll(/\{daily_limit: [^}]*?, resets_at:/g)) extras.add("resets_at");
  for (const k of extras) if (k !== "headers") assert.ok(errProps[k], "undocumented error field " + k);
  const patch = spec.paths["/v1/listings/{id}"].patch.responses["200"].content["application/json"].schema.properties;
  assert.ok(patch.already_ended && patch.photo_errors && patch.listing);
  const create = spec.paths["/v1/listings"].post.responses["201"].content["application/json"].schema.properties;
  assert.ok(create.photo_errors && !create.already_ended);
});

// ── 9 ──────────────────────────────────────────────────────────────────────
async function partners() {
  const f = fakeFirestore({"users/allowed": {}, "users/stranger": {}, "users/qa_x": {}});
  const d = {db: f.db, FieldValue, Timestamp, cfg: LIVE};
  await keys.createPartner(d, {partnerId: "public-tool", name: "Public Tool"});
  await keys.createPartner(d, {partnerId: "qa-tool", name: "QA Tool", testOnly: true});
  await keys.createPartner(d, {partnerId: "pilot", name: "Pilot", testOnly: true, testOnlyUids: "allowed\nother_uid"});
  return {f, d};
}
const names = (l) => l.map((x) => x.partnerId).sort();

test("9 a test-only partner is visible to listed sellers and QA accounts only", async () => {
  const {d} = await partners();
  assert.deepEqual(names(await keys.listPartners(d, {uid: "allowed"})), ["pilot", "public-tool"]);
  assert.deepEqual(names(await keys.listPartners(d, {uid: "stranger"})), ["public-tool"]);
  assert.deepEqual(names(await keys.listPartners(d, {uid: "stranger", tester: true})), ["pilot", "public-tool", "qa-tool"]);
  assert.deepEqual(names(await keys.listPartners(d, {})), ["public-tool"], "no uid, no test-only");
  assert.deepEqual(names(await keys.listPartners(d)), ["public-tool"]);
});

test("9 connecting: listed seller and QA yes, anyone else refused as not found", async () => {
  const {d, f} = await partners();
  const ok = await keys.createConnection(d, {uid: "allowed", partnerId: "pilot", ...AGREE});
  assert.ok(ok.key.startsWith("sk_conn_live_"));
  await assert.rejects(keys.createConnection(d, {uid: "stranger", partnerId: "pilot", ...AGREE}), (e) => e.code === "partner_not_found");
  await assert.rejects(keys.createConnection(d, {uid: "allowed", partnerId: "qa-tool", ...AGREE}), (e) => e.code === "partner_not_found");
  assert.ok((await keys.createConnection(d, {uid: "stranger", partnerId: "pilot", tester: true, ...AGREE})).key);
  assert.ok((await keys.createConnection(d, {uid: "stranger", partnerId: "public-tool", ...AGREE})).key);
  const refused = [...f.store.entries()].filter(([k, v]) => k.startsWith("apiConnections/") && v.uid === "stranger" && v.partnerId === "pilot" && !v.consent);
  assert.equal(refused.length, 0);
});

test("9 existing partners behave exactly as before", async () => {
  const f = fakeFirestore({});
  const d = {db: f.db, FieldValue, Timestamp, cfg: LIVE};
  // Documents as they exist today: no testOnlyUids field at all.
  f.store.set("apiPartners/legacy", {name: "Legacy", status: "active", testOnly: false});
  f.store.set("apiPartners/legacy-qa", {name: "Legacy QA", status: "active", testOnly: true});
  f.store.set("apiPartners/old", {name: "Old", status: "active"});
  assert.deepEqual(names(await keys.listPartners(d, {uid: "anyone"})), ["legacy", "old"]);
  assert.deepEqual(names(await keys.listPartners(d, {uid: "anyone", tester: true})), ["legacy", "legacy-qa", "old"]);
  assert.equal(keys.partnerVisibleTo({testOnly: true}, {uid: "x"}), false);
  assert.equal(keys.partnerVisibleTo({testOnly: true, testOnlyUids: "x"}, {uid: "x"}), false, "only a real list counts");
  // A plain partner stores no list.
  await keys.createPartner(d, {partnerId: "plain", name: "Plain"});
  assert.equal("testOnlyUids" in f.store.get("apiPartners/plain"), false);
});

test("9 the allowlist is checked: uids only, at most 25, only with test-only", () => {
  assert.deepEqual(keys.normalizeUidList(" a1 ,b_2\n\nc-3 a1"), ["a1", "b_2", "c-3"]);
  assert.deepEqual(keys.normalizeUidList(["x", " y "]), ["x", "y"]);
  assert.deepEqual(keys.normalizeUidList(undefined), []);
  assert.throws(() => keys.normalizeUidList("ok, ../evil"));
  assert.throws(() => keys.normalizeUidList("a@b.com"));
  assert.throws(() => keys.normalizeUidList(Array.from({length: 26}, (_, i) => "u" + i)));
});

test("9 approval: test-only with uids, uids must exist, plain approval unchanged", async () => {
  const f = fakeFirestore({
    "apiApplications/A1": {tool: "Pilot Tool", email: "a@pilot.test", company: "Pilot", name: "P", status: "new", termsVersion: apps.TERMS_VERSION},
    "apiApplications/A2": {tool: "Plain Tool", email: "a@plain.test", company: "Plain", name: "P", status: "new", termsVersion: apps.TERMS_VERSION},
    "apiApplications/A3": {tool: "Typo Tool", email: "a@typo.test", company: "Typo", name: "P", status: "new", termsVersion: apps.TERMS_VERSION},
  });
  const auth = {getUsers: async (ids) => ({users: ids.filter((x) => x.uid !== "ghost"), notFound: ids.filter((x) => x.uid === "ghost")})};
  const d = {db: f.db, FieldValue, cfg: LIVE, auth};
  const r = await apps.approveApplication(d, {applicationId: "A1", adminUid: "admin", testOnly: true, testOnlyUids: ["allowed", "allowed2"]});
  assert.equal(r.testOnly, true);
  const p = f.store.get("apiPartners/pilot-tool");
  assert.equal(p.testOnly, true);
  assert.deepEqual(p.testOnlyUids, ["allowed", "allowed2"]);
  const listed = (await apps.listForAdmin({db: f.db})).partners.find((x) => x.partnerId === "pilot-tool");
  assert.deepEqual(listed.testOnlyUids, ["allowed", "allowed2"]);

  const r2 = await apps.approveApplication(d, {applicationId: "A2", adminUid: "admin"});
  assert.equal(r2.testOnly, false);
  const p2 = f.store.get("apiPartners/plain-tool");
  assert.equal(p2.testOnly, false);
  assert.equal("testOnlyUids" in p2, false);

  await assert.rejects(apps.approveApplication(d, {applicationId: "A3", adminUid: "admin", testOnly: true, testOnlyUids: "ghost"}),
      (e) => e.code === "invalid" && e.field === "testOnlyUids" && /ghost/.test(e.message));
  await assert.rejects(apps.approveApplication(d, {applicationId: "A3", adminUid: "admin", testOnlyUids: ["allowed"]}),
      (e) => e.code === "invalid" && e.field === "testOnlyUids");
  assert.equal(f.store.get("apiApplications/A3").status, "new", "a refused approval changes nothing");
  assert.equal(f.store.get("apiPartners/typo-tool"), undefined);
});

"use strict";
const {test, beforeEach, afterEach} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {initializeCliFirestore} = require("../../scripts/firebase-cli-admin.cjs");

let home, configPath, time, calls, db, requests;
const START = 1800000000000;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "teebox-cli-auth-"));
  configPath = path.join(home, ".config", "configstore", "firebase-tools.json");
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  time = START;
  calls = [];
  requests = [];
  db = null;
});

afterEach(async () => {
  if (db && typeof db.terminate === "function") await db.terminate();
  fs.rmSync(home, {recursive: true, force: true});
});

function save(tokens) {
  fs.writeFileSync(configPath, JSON.stringify({tokens}));
}

function init(options = {}) {
  const defaultDb = {terminate: async () => {}};
  const admin = {
    initializeApp(opts) { calls.push(opts); },
    firestore() { return defaultDb; },
  };
  db = initializeCliFirestore(admin, "demo-test", {
    home,
    env: {},
    now: () => time,
    loadClient: () => ({clientId: "fake-client", clientSecret: "fake-client-secret"}),
    fetch: async (url, opts) => {
      requests.push({url, opts});
      return {ok: true, json: async () => ({access_token: "fake-refreshed-access", expires_in: 3600})};
    },
    ...options,
  });
  assert.deepEqual(calls, [{projectId: "demo-test"}]);
  return db;
}

async function headers() {
  const client = await db._settings.auth.getClient();
  return client.getRequestHeaders();
}

test("emulator and explicit credential settings preserve default initialization", () => {
  save({access_token: "fake-access", expires_at: START + 3600000});
  for (const env of [
    {FIRESTORE_EMULATOR_HOST: "localhost:8080"},
    {GOOGLE_APPLICATION_CREDENTIALS: "/fake/credentials.json"},
  ]) {
    calls = [];
    assert.equal(init({env})._settings, undefined);
  }
});

test("missing, unusable, or malformed CLI config uses default initialization", (t) => {
  assert.equal(init()._settings, undefined);
  calls = [];
  save({access_token: "fake-expired", expires_at: START - 1});
  assert.equal(init()._settings, undefined);
  calls = [];
  fs.writeFileSync(configPath, "fake-sensitive-malformed-content");
  const notes = [];
  t.mock.method(console, "error", (msg) => notes.push(String(msg)));
  assert.equal(init()._settings, undefined);
  assert.equal(notes.length, 1);
  assert.equal(notes.join("").includes("fake-sensitive-malformed-content"), false);
});

test("valid CLI access token authenticates Firestore without refreshing", async () => {
  save({access_token: "fake-access", refresh_token: "fake-refresh", expires_at: START + 3600000});
  init();
  const h = await headers();
  assert.equal(h.Authorization === "Bearer fake-access", true);
  assert.equal(requests.length, 0);
});

test("expired token refreshes once for concurrent requests and stays in memory", async () => {
  save({access_token: "fake-expired", refresh_token: "fake-refresh", expires_at: START - 1});
  const before = fs.readFileSync(configPath, "utf8");
  init();
  const result = await Promise.all([headers(), headers(), headers()]);
  for (const h of result) assert.equal(h.Authorization === "Bearer fake-refreshed-access", true);
  await headers();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://oauth2.googleapis.com/token");
  assert.equal(requests[0].opts.body.get("grant_type"), "refresh_token");
  assert.equal(fs.readFileSync(configPath, "utf8") === before, true);

  time += 3600000;
  await headers();
  assert.equal(requests.length, 2);

  fs.unlinkSync(configPath);
  await assert.rejects(headers(), /Firebase CLI login is missing or expired/);
});

test("refresh failures do not expose credentials", async () => {
  save({refresh_token: "fake-refresh"});
  init({fetch: async () => { throw new Error("fake-refresh fake-client-secret"); }});
  await assert.rejects(headers(), (e) => {
    assert.equal(e.message, "Could not refresh the Firebase CLI login. Run firebase login --reauth.");
    assert.equal(e.cause, undefined);
    return true;
  });
});

test("rejected refresh response asks the user to sign in again", async () => {
  save({refresh_token: "fake-refresh"});
  init({fetch: async () => ({ok: false, json: async () => ({error: "fake-refresh"})})});
  await assert.rejects(headers(), {
    message: "Could not refresh the Firebase CLI login. Run firebase login --reauth.",
  });
});

// The sandbox seed: refuses everything but the sandbox and the emulator.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {refuse, buildListings, SELLERS} = require("../../scripts/seed-sandbox.cjs");
const {SANDBOX_PROJECT, LIVE_PROJECT} = require("../../lib/sellerApiConfig");
const schema = require("../../lib/listingSchema");

const EMU = {FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080", FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
  FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9199"};

test("refuses live, unknown and missing projects, even with emulator variables", () => {
  for (const p of [LIVE_PROJECT, "", undefined, "some-project", SANDBOX_PROJECT + "-x"]) {
    assert.ok(refuse(p, {}), String(p));
    assert.ok(refuse(p, EMU), String(p));
  }
  assert.ok(refuse(SANDBOX_PROJECT, {GCLOUD_PROJECT: LIVE_PROJECT}));
  assert.ok(refuse("demo-teebox", {...EMU, FIREBASE_CONFIG: JSON.stringify({projectId: LIVE_PROJECT})}));
  assert.ok(refuse("demo-teebox", {}), "demo without emulators");
  assert.ok(refuse("demo-teebox", {FIRESTORE_EMULATOR_HOST: "x"}), "demo with only one emulator");
  assert.ok(refuse(SANDBOX_PROJECT, EMU), "sandbox with emulator variables");
  assert.equal(refuse("demo-teebox", EMU), null);
  assert.equal(refuse(SANDBOX_PROJECT, {}), null);
});

test("seeds every category with valid listings; sellers can't receive mail", () => {
  const Timestamp = {fromMillis: (m) => ({toMillis: () => m})};
  const ls = buildListings({FieldValue: {serverTimestamp: () => "ts"}, Timestamp, nowMs: 1e12, bucket: "demo-teebox.firebasestorage.app"});
  assert.deepEqual([...new Set(ls.map((l) => l.doc.specCategory))].sort(), Object.keys(schema.SPECS.categories).sort());
  for (const st of ["active", "sold", "expired", "hidden"]) assert.ok(ls.some((l) => l.doc.status === st), st);
  for (const l of ls) {
    assert.match(l.id, /^[A-Za-z0-9]+$/);
    assert.equal(l.doc.sandboxSeed, true);
    if (l.doc.ask >= 300) assert.deepEqual([l.doc.photos.length >= 4, l.doc.authReviewState], [true, "pending"]);
  }
  assert.equal(new Set(ls.map((l) => l.id)).size, ls.length);
  assert.ok(SELLERS.length >= 3);
});

"use strict";
// 2026-12-03: a listing from a seller flagged as a test account is stamped
// isTestListing:true, and the web's filter (js/app-auth.js) then leaves it out.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ta = require("../../lib/testAccounts");
const {run} = require("../../scripts/stamp-test-listings.cjs");

function fakeDb(seed) {
  const store = new Map(Object.entries(seed));
  const docs = (col) => [...store.entries()].filter(([k]) => k.startsWith(col + "/") && k.split("/").length === 2)
      .map(([k, v]) => ({id: k.split("/")[1], exists: true, data: () => v}));
  const query = (col, filters) => ({
    where: (f, _op, v) => query(col, [...filters, [f, v]]),
    select: () => query(col, filters),
    get: async () => ({docs: docs(col).filter((d) => filters.every(([f, v]) => d.data()[f] === v))}),
  });
  return {store, collection: (col) => ({
    ...query(col, []),
    doc: (id) => ({
      get: async () => ({exists: store.has(`${col}/${id}`), data: () => store.get(`${col}/${id}`)}),
      update: async (patch) => { store.set(`${col}/${id}`, {...store.get(`${col}/${id}`), ...patch}); },
    }),
  })};
}
const fakeAuth = (users) => ({
  getUser: async (uid) => { if (!users[uid]) throw new Error("user-not-found"); return {uid, email: users[uid]}; },
  listUsers: async () => ({users: Object.entries(users).map(([uid, email]) => ({uid, email}))}),
});

// The web filter, read out of the page script so this test fails if it drifts.
const src = fs.readFileSync(path.join(__dirname, "../../../js/app-auth.js"), "utf8");
const m = src.match(/window\.__tbIsTestListing = (\(p\) =>[\s\S]*?\);)\n/);
assert.ok(m, "web test-listing filter not found in js/app-auth.js");
const webHides = eval(m[1].replace(/;$/, "")); // eslint-disable-line no-eval

const seed = () => ({
  "users/realSeller": {displayName: "Real"},
  "users/flaggedSeller": {displayName: "QA by flag", isTestAccount: true},
  "users/emailSeller": {displayName: "QA by email"},
  "listings/L_real": {sellerId: "realSeller", status: "active"},
  "listings/L_flagged": {sellerId: "flaggedSeller", status: "active"},
  "listings/L_email": {sellerId: "emailSeller", status: "active"},
});
const AUTH = {realSeller: "golfer@example.com", flaggedSeller: "someone@example.com", emailSeller: "qa1@teeboxqa.dev"};

test("before the stamp, the web cannot tell a flagged seller's listing is a test (the gap)", () => {
  assert.equal(webHides({id: "L_flagged", sellerId: "flaggedSeller"}), false);
});

test("create trigger: a listing from a flagged test account is stamped and the web then hides it", async () => {
  const db = fakeDb(seed()); const ctx = {db, auth: fakeAuth(AUTH), cache: new Map()};
  assert.equal(await ta.stampIfTestListing(ctx, db.store.get("listings/L_flagged"), "L_flagged"), true);
  const l = db.store.get("listings/L_flagged");
  assert.equal(l.isTestListing, true);
  assert.equal(webHides({id: "L_flagged", ...l}), true);
});

test("create trigger: a QA sign-in email counts as a test account too", async () => {
  const db = fakeDb(seed()); const ctx = {db, auth: fakeAuth(AUTH), cache: new Map()};
  assert.equal(await ta.stampIfTestListing(ctx, db.store.get("listings/L_email"), "L_email"), true);
  assert.equal(webHides({id: "L_email", ...db.store.get("listings/L_email")}), true);
});

test("create trigger: a real seller's listing is never stamped; a stamped one is not written twice", async () => {
  const db = fakeDb(seed()); const ctx = {db, auth: fakeAuth(AUTH), cache: new Map()};
  assert.equal(await ta.stampIfTestListing(ctx, db.store.get("listings/L_real"), "L_real"), false);
  assert.equal(db.store.get("listings/L_real").isTestListing, undefined);
  assert.equal(webHides({id: "L_real", ...db.store.get("listings/L_real")}), false);
  // 2026-12-05: stamped AND hidden is left alone; stamped but still active is hidden.
  assert.equal(await ta.stampIfTestListing(ctx, {sellerId: "flaggedSeller", isTestListing: true,
    status: "hidden", hiddenReason: "test_account"}, "L_flagged"), false);
});

test("backfill: report-only writes nothing; --apply stamps exactly the test accounts' listings", async () => {
  const db = fakeDb(seed()); const lines = [];
  const dry = await run({db, auth: fakeAuth(AUTH), apply: false, log: (x) => lines.push(x)});
  assert.deepEqual({n: dry.listings, applied: dry.applied}, {n: 2, applied: false});
  assert.equal(db.store.get("listings/L_flagged").isTestListing, undefined);
  const done = await run({db, auth: fakeAuth(AUTH), apply: true, log: () => {}});
  assert.equal(done.listings, 2);
  assert.equal(db.store.get("listings/L_flagged").isTestListing, true);
  assert.equal(db.store.get("listings/L_email").isTestListing, true);
  assert.equal(db.store.get("listings/L_real").isTestListing, undefined);
  assert.equal((await run({db, auth: fakeAuth(AUTH), apply: true, log: () => {}})).listings, 0);
});

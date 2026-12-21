"use strict";
// saveCartReminder lockdown (2026-12-21): real checkout session, rate limits,
// email check, one cart per address + listing, switch off = nothing saved.
const {describe, it, beforeEach} = require("node:test");
const assert = require("assert");
const admin = require("firebase-admin");
if (!admin.apps.length) admin.initializeApp({projectId: "demo-test"});
const {saveOne} = require("../../cartReminders")._internal;

function fakeDb(seed) {
  const docs = new Map(Object.entries(seed || {}));
  const snap = (path) => ({exists: docs.has(path), data: () => docs.get(path), get: (f) => (docs.get(path) || {})[f], ref: ref(path)});
  const ref = (path) => ({path, get: async () => snap(path), set: async (v, o) => docs.set(path, o && o.merge ? {...(docs.get(path) || {}), ...v} : v)});
  const query = (col, filters, lim) => ({
    where: (f, op, v) => query(col, [...filters, [f, op, v]], lim),
    limit: (n) => query(col, filters, n),
    get: async () => {
      const rows = [...docs.entries()].filter(([p]) => p.startsWith(col + "/") && p.split("/").length === 2)
          .filter(([, d]) => filters.every(([f, op, v]) => op === "==" ? d[f] === v : true)).slice(0, lim || 1e9);
      return {size: rows.length, docs: rows.map(([p, d]) => ({id: p.split("/")[1], data: () => d}))};
    },
  });
  return {
    _docs: docs,
    doc: (p) => ref(p),
    collection: (c) => ({doc: (id) => ref(`${c}/${id}`), where: (f, op, v) => query(c, [[f, op, v]]), limit: (n) => query(c, [], n)}),
    runTransaction: async (fn) => fn({get: async (r) => snap(r.path), set: (r, v, o) => docs.set(r.path, o && o.merge ? {...(docs.get(r.path) || {}), ...v} : v)}),
  };
}
const now = Date.UTC(2026, 11, 21, 19, 0);
const SID = "0c9a7f2e-1111-4a2b-9c3d-abcdef123456";
const L = "it4ha2x1MSmGUYkavVTN";
const base = () => ({
  "config/features": {cartReminders: true},
  [`listings/${L}`]: {status: "active", sellerId: "seller1", ask: 198},
});
const evs = (list) => async () => list;
const shown = (o = {}) => ({type: "checkout_sheet_shown", listingId: L, atMs: now - 10 * 60e3, sid: SID, internal: false, ...o});
const save = (db, data, extra = {}) => saveOne(db, {auth: null, data: {listingId: L, sid: SID, email: "buyer@example.com", ...data}, ip: "203.0.113.9", now, waitMs: 0, events: evs([shown()]), ...extra});

describe("saveCartReminder lockdown", () => {
  let db;
  beforeEach(() => { db = fakeDb(base()); });
  it("saves a guest with a real recent checkout for that listing", async () => {
    assert.deepStrictEqual(await save(db, {}), {ok: true, reason: "saved"});
    const saved = [...db._docs.entries()].filter(([p]) => p.startsWith("cartReminders/"));
    assert.strictEqual(saved.length, 1);
    assert.strictEqual(saved[0][1].email, "buyer@example.com");
    assert.strictEqual(saved[0][1].appCheck, "missing");
  });
  it("switch off: nothing saved", async () => {
    db = fakeDb({...base(), "config/features": {cartReminders: false}});
    assert.strictEqual((await save(db, {})).reason, "off");
  });
  it("refuses without a checkout session, an old one, another listing's, or our own", async () => {
    assert.strictEqual((await save(db, {}, {events: evs([])})).reason, "no_session");
    assert.strictEqual((await save(db, {}, {events: evs([shown({atMs: now - 4 * 3600e3})])})).reason, "no_session");
    assert.strictEqual((await save(db, {}, {events: evs([shown({listingId: "otherListing1"})])})).reason, "no_session");
    assert.strictEqual((await save(db, {}, {events: evs([{type: "pay_tapped", listingId: L, atMs: now}])})).reason, "no_session");
    assert.strictEqual((await save(db, {}, {events: evs([shown({internal: true})])})).reason, "internal");
  });
  it("refuses a bad session id or listing id outright", async () => {
    await assert.rejects(() => save(db, {sid: "x"}), /Bad session/);
    await assert.rejects(() => save(db, {listingId: "../x"}), /Bad listing/);
  });
  it("refuses a sold, hidden-test or missing listing, and the seller's own", async () => {
    db = fakeDb({...base(), [`listings/${L}`]: {status: "sold", sellerId: "s"}});
    assert.strictEqual((await save(db, {})).reason, "listing");
    db = fakeDb({...base(), [`listings/${L}`]: {status: "active", isTestListing: true}});
    assert.strictEqual((await save(db, {})).reason, "listing");
    db = fakeDb({"config/features": {cartReminders: true}});
    assert.strictEqual((await save(db, {})).reason, "listing");
  });
  it("validates the email", async () => {
    for (const e of ["", "nope", "a@b", "a b@c.com", "x@y.c", "<x>@y.com", "a@-b.com"]) {
      db = fakeDb(base());
      assert.strictEqual((await save(db, {email: e})).reason, "no_email", e);
    }
  });
  it("rate limit: 5 saves per IP per hour", async () => {
    const r = [];
    for (let i = 0; i < 6; i++) r.push((await save(db, {email: `b${i}@example.com`})).reason);
    assert.deepStrictEqual(r, ["saved", "saved", "saved", "saved", "saved", "rate_limited"]);
  });
  it("rate limit: 5 saves per email per hour, across IPs", async () => {
    const r = [];
    for (let i = 0; i < 6; i++) r.push((await save(db, {}, {ip: `198.51.100.${i}`})).reason);
    assert.strictEqual(r[5], "rate_limited");
  });
  it("one cart per email per listing: a second save keeps the first clock", async () => {
    await save(db, {});
    const first = [...db._docs.entries()].find(([p]) => p.startsWith("cartReminders/"))[1].nextMs;
    assert.strictEqual((await save(db, {}, {ip: "198.51.100.77", now: now + 30 * 60e3})).reason, "kept");
    assert.strictEqual([...db._docs.entries()].filter(([p]) => p.startsWith("cartReminders/")).length, 1);
    assert.strictEqual([...db._docs.entries()].find(([p]) => p.startsWith("cartReminders/"))[1].nextMs, first);
  });
  it("signed in: uses the account email, never the posted one", async () => {
    const r = await saveOne(db, {auth: {uid: "u1", token: {email: "Me@Example.com"}}, data: {listingId: L, sid: SID, email: "victim@example.com"},
      ip: "203.0.113.10", now, waitMs: 0, events: evs([shown()])});
    assert.strictEqual(r.reason, "saved");
    assert.strictEqual([...db._docs.entries()].find(([p]) => p.startsWith("cartReminders/"))[1].email, "me@example.com");
  });
});

// functions/test/unit/listingVault.test.js — listings buyers can't see are
// private (lib/listingVault). The moves themselves against a small in-memory
// Firestore; the real database, rules and triggers are in
// test/e2e/privateListings.e2e.cjs.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const V = require("../../lib/listingVault");

const NOW = 1800000000000;
const ts = (m) => ({toMillis: () => m});
const clone = (v) => Array.isArray(v) ? v.map(clone) :
  v && typeof v === "object" && typeof v.toMillis !== "function" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v;

function fakeDb(seed = {}) {
  const docs = new Map(Object.entries(clone(seed)));
  const snap = (p) => ({exists: docs.has(p), id: p.split("/").pop(), data: () => clone(docs.get(p)), ref: doc(p)});
  const patch = (p, u) => {
    if (!docs.has(p)) throw new Error("no document " + p);
    for (const [k, v] of Object.entries(u)) {
      const path = k.split("."); let o = docs.get(p);
      while (path.length > 1) o = o[path.shift()];
      o[path[0]] = clone(v);
    }
  };
  function doc(p) { return {path: p, id: p.split("/").pop(), get: async () => snap(p), update: async (u) => patch(p, u)}; }
  const query = (c, f = []) => ({where: (...a) => query(c, [...f, a]), orderBy: (k) => query(c, [...f, [k, "has"]]), limit: () => query(c, f),
    get: async () => ({docs: [...docs.keys()].filter((p) => p.startsWith(c + "/")).filter((p) => f.every(([k, op, v]) => {
      const x = k.split(".").reduce((o, q) => o && o[q], docs.get(p));
      return op === "has" ? x !== undefined : op === "in" ? v.includes(x) : x === v;
    })).map(snap)})});
  return {docs, doc, collection: (c) => query(c),
    runTransaction: async (fn) => {
      const writes = [];
      const r = await fn({get: (x) => x.get(), getAll: async (...rs) => rs.map((x) => snap(x.path)),
        set: (x, d) => writes.push(() => docs.set(x.path, clone(d))), update: (x, u) => writes.push(() => patch(x.path, u)),
        delete: (x) => writes.push(() => docs.delete(x.path))});
      writes.forEach((w) => w());
      return r;
    }};
}
const L = (o) => ({sellerId: "s1", title: "QA putter", ask: 120, photos: ["u1"], status: "active", createdAt: ts(NOW - 864e5), ...o});
const keys = (o) => Object.keys(o).sort();
const PLACEHOLDER = ["createdAt", "photos", "sellerId", "status", "title", "unavailable"];

test("the placeholder is the same for every reason and carries nothing else", () => {
  const all = ["hidden", "removed", "flagged"].map((status) => V.placeholder(L({status, hiddenReason: "x", removedReason: "counterfeit", moderationFlags: {a: 1}})));
  for (const p of all) {
    assert.deepEqual(keys(p), PLACEHOLDER);
    assert.deepEqual([p.status, p.title, p.photos, p.unavailable], ["removed", "Unavailable listing", [], true]);
    assert.ok(!/hidden|flagged|counterfeit|QA putter|120/.test(JSON.stringify(p)));
  }
});

test("only hidden, removed and flagged are private", () => {
  for (const s of ["hidden", "removed", "flagged"]) assert.equal(V.isPrivateStatus({status: s}), true, s);
  for (const s of ["active", "pending", "sold", "expired", undefined]) assert.equal(V.isPrivateStatus({status: s}), false, String(s));
  assert.equal(V.isPrivateStatus(V.placeholder(L())), false);
});

test("a new listing is left alone until its photos are on and 2 minutes pass, or 30 minutes", () => {
  const g = (o, age) => V.inGrace(L({status: "hidden", hiddenReason: "awaiting_payouts", createdAt: ts(NOW - age), ...o}), NOW);
  assert.equal(g({photos: []}, 10 * 60000), true);
  assert.equal(g({}, 60000), true);
  assert.equal(g({}, 121000), false);
  assert.equal(g({photos: []}, 30 * 60000), false);
  assert.equal(g({hiddenReason: "photos_missing", photos: []}, 5 * 60000), true);
  assert.equal(g({hiddenReason: "payouts_pending"}, 60000), false);
  assert.equal(g({status: "removed"}, 60000), false);
  assert.equal(g({createdAt: undefined}, 60000), false);
});

test("close moves it, get and open give the full record back, and a second close is a no-op", async () => {
  const orig = L({status: "removed", removedReason: "counterfeit"});
  const db = fakeDb({"listings/a": orig});
  assert.equal(await V.close(db, "a", {nowMs: NOW}), "closed");
  assert.deepEqual(keys(db.docs.get("listings/a")), PLACEHOLDER);
  assert.equal(await V.close(db, "a", {nowMs: NOW}), "already");
  const g = await V.get(db, "a");
  assert.deepEqual([g.exists, g.id, g.private, keys(g.data()), g.get("removedReason")], [true, "a", true, keys(orig), "counterfeit"]);
  const o = await V.open(db, "a", {nowMs: NOW});
  assert.equal(o.opened, true);
  assert.deepEqual(keys(db.docs.get("listings/a")), keys(orig));
  assert.equal(await V.close(db, "a", {nowMs: NOW + 1000}), "leased");
  assert.equal(await V.close(db, "a", {nowMs: NOW + V.LEASE_MS + 1}), "closed"); // a crashed owner
});

test("two owners: it stays open until the last one is done", async () => {
  const db = fakeDb({"listings/a": L({status: "hidden"})});
  await V.close(db, "a", {nowMs: NOW});
  const [x, y] = [await V.open(db, "a", {nowMs: NOW}), await V.open(db, "a", {nowMs: NOW})];
  assert.equal(await V.close(db, "a", {token: x.token, nowMs: NOW}), "leased");
  assert.equal(db.docs.get("listings/a").status, "hidden");
  assert.equal(await V.close(db, "a", {token: y.token, nowMs: NOW}), "closed");
});

test("put back on sale: the private copy goes", async () => {
  const db = fakeDb({"listings/a": L({status: "hidden"})});
  await V.close(db, "a");
  await V.withOpen(db, "a", () => db.doc("listings/a").update({status: "active"}));
  assert.equal(db.docs.get("listings/a").status, "active");
  assert.equal(db.docs.has("listingsPrivate/a"), false);
});

test("held or settling listings are not moved", async () => {
  const soon = ts(Date.now() + 9e5);
  const db = fakeDb({"listings/a": L({status: "removed", quantityReserved: 1, pendingUntil: soon}), "listings/b": L({status: "removed"}),
    "pendingOrders/pi_1": {listingId: "b", pendingUntil: soon}});
  assert.equal(await V.close(db, "a"), "in_checkout");
  assert.equal(await V.close(db, "b"), "settling");
  db.docs.set("orders/pi_1", {});
  assert.equal(await V.close(db, "b"), "closed");
});

test("withOpen: someone else's private listing is never opened; errors still close; the sandbox has no vault", async () => {
  const db = fakeDb({"listings/a": L({status: "hidden"})});
  await V.close(db, "a");
  await V.withOpen(db, "a", () => assert.equal(db.docs.get("listings/a").unavailable, true), {sellerId: "someone"});
  await assert.rejects(V.withOpen(db, "a", async () => { assert.equal(db.docs.get("listings/a").status, "hidden"); throw new Error("boom"); }), /boom/);
  assert.equal(db.docs.get("listings/a").unavailable, true);
  assert.equal(await V.withOpen({noVault: true}, "a", () => 7), 7);
  const asked = [];
  const sandbox = {noVault: true, doc: (p) => { asked.push(p); return {id: "a", get: async () => ({exists: true, data: () => L({status: "removed"})})}; }};
  assert.equal((await V.get(sandbox, "a")).data().status, "removed");
  assert.deepEqual(asked, ["listings/a"]); // any other name would throw there
  assert.equal(await V.withOpen(db, "missing", () => 8), 8);
  assert.equal(await V.withOpen(db, null, () => 9), 9);
});

test("withOpen starts over when the listing was closed before it was read", async () => {
  const db = fakeDb({"listings/a": L({status: "hidden"})});
  await V.close(db, "a");
  let n = 0;
  await V.withOpen(db, "a", async () => { if (++n < 3) V.assertOpen(V.placeholder(L())); });
  assert.equal(n, 3);
  await assert.rejects(V.withOpen(db, "a", async () => V.assertOpen(V.placeholder(L()))), V.ClosedMidwayError);
});

test("mergeRows: no placeholders, each listing once, the public copy wins", () => {
  const rows = V.mergeRows([{id: "a", ...L()}, {id: "b", ...V.placeholder(L())}, {id: "c", status: "active"}, {id: "d", ...V.placeholder(L())}],
      [{id: "b", status: "hidden", _vault: {at: 1}}, {id: "c", status: "hidden"}]);
  assert.deepEqual(rows.map((r) => [r.id, r.status, "_vault" in r]), [["a", "active", false], ["c", "active", false], ["b", "hidden", false]]);
});

test("the sweep closes what was missed and what was left open, and nothing else", async () => {
  const db = fakeDb({"listings/h": L({status: "hidden"}), "listings/r": L({status: "removed"}), "listings/f": L({status: "flagged"}),
    "listings/ok": L(), "listings/e": L({status: "expired"}), "listings/p": V.placeholder(L()), "listingsPrivate/p": L({status: "hidden", _vault: {open: false, leases: {}}}),
    "listings/back": L(), "listingsPrivate/back": L({status: "hidden", _vault: {open: true, leases: {x: 1}}})});
  const r = await V.sweep(db);
  assert.deepEqual([r.checked, r.closed, r.public], [4, 3, 1]);
  for (const id of ["h", "r", "f"]) assert.equal(db.docs.get("listings/" + id).unavailable, true, id);
  assert.equal(db.docs.get("listings/ok").status, "active"); assert.equal(db.docs.get("listings/e").status, "expired");
  assert.equal(db.docs.has("listingsPrivate/back"), false); assert.equal(db.docs.has("listingsPrivate/p"), true);
  assert.equal((await V.sweep(db)).checked, 0);
});

test("a move is never a sale, a refund or a price change", () => {
  const full = L({source: "shopify", quantitySold: 1}); const p = V.placeholder(full);
  assert.ok(V.isVaultMove(full, p)); assert.ok(V.isVaultMove(p, full)); assert.ok(!V.isVaultMove(full, {...full, ask: 1}));
});

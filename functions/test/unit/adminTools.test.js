// The Admin section's tabs and actions (2026-12-17): who gets in, filters, and
// what is kept about searches. The actions themselves run in e2e/adminTools.e2e.cjs.
const test = require("node:test");
const assert = require("node:assert/strict");
const {handle} = require("../../adminTools")._internal;
const A = require("../../lib/adminData");
const L = require("../../lib/searchLog");
const OPS = ["inventory", "popular", "users", "user", "activity", "pull", "restore", "ban", "unban", "feature"];
const good = {uid: "me", token: {teamStats: true, email_verified: true}};
const untouched = new Proxy({}, {get() { throw new Error("the database was touched"); }});

test("every read and every action refuses anyone without the claim, before touching anything", async () => {
  for (const auth of [undefined, null, {token: {}}, {uid: "x", token: {email_verified: true}}, {uid: "x", token: {teamStats: true}}, {uid: "x", token: {admin: true, email_verified: true}},
    {uid: "x", token: {teamStats: "true", email_verified: true}}]) {
    for (const op of OPS) await assert.rejects(handle({auth, data: {op, ids: ["a"], uid: "a", reason: "because"}}, untouched), (e) => e.code === "not-found" && e.message === "Not found");
  }
});
test("an action checks the account again at that moment", async () => {
  for (const live of [{uid: "me", customClaims: {}}, {uid: "me", disabled: true, customClaims: {teamStats: true}}, {uid: "me", customClaims: {admin: true}}]) {
    const x = {db: untouched, mail: untouched, auth: {getUser: async () => live}};
    for (const op of OPS.slice(5)) await assert.rejects(handle({auth: good, data: {op, ids: ["a"], uid: "a", reason: "because"}}, x), (e) => e.code === "not-found");
  }
});
test("a reason is required, ids are checked, and unknown requests are refused", async () => {
  const x = {db: untouched, mail: untouched, auth: {getUser: async () => ({uid: "me", customClaims: {teamStats: true}})}};
  const no = (data, re) => assert.rejects(handle({auth: good, data}, x), (e) => e.code === "invalid-argument" && re.test(e.message));
  for (const op of ["pull", "restore"]) {
    for (const reason of [undefined, "", "  ", "ab", "x".repeat(301)]) await no({op, ids: ["a"], reason}, /reason/);
    for (const ids of [undefined, [], "a", ["../users/x"], [1], Array.from({length: 101}, (_, i) => "i" + i)]) await no({op, ids, reason: "because"}, /Choose/);
  }
  for (const op of ["ban", "unban", "feature"]) { await no({op, uid: "a", reason: ""}, /reason/); await no({op, uid: "../x", reason: "because"}, /account/); }
  for (const op of [undefined, "constructor", "__proto__", "delete"]) await no({op}, /Unknown/);
});

const row = (id, o) => ({id, title: id, brand: "", seller: "S", sellerId: "s", price: 10, cat: "putter", status: "live", v7: 0, vAll: 0, saves: 0, convs: 0, at: 0, featured: false, ...o});
test("inventory: search, filters, counts and sorting", () => {
  const rows = [row("a", {title: "Scotty Cameron", price: 300, saves: 2, at: Date.parse("2026-12-10T18:00:00Z")}), row("b", {title: "Ping putter", sellerId: "t", seller: "Lou", featured: true, price: 50, saves: 5, at: Date.parse("2026-12-11T05:00:00Z")}),
    row("c", {title: "Vokey", cat: "wedge", status: "removed", price: 80})];
  const ids = (f) => A.filterInventory(rows, f).out.map((r) => r.id).join("");
  assert.equal(ids({}), "bac"); assert.equal(ids({q: "lou ping"}), "b"); assert.equal(ids({cat: "putter", sort: "price", dir: "asc"}), "ba"); assert.equal(ids({sort: "saves", dir: "desc"}), "bac");
  assert.equal(ids({min: "60", max: "300"}), "ac"); assert.equal(ids({featured: true}), "b"); assert.equal(ids({seller: "t"}), "b"); assert.equal(ids({status: "removed"}), "c");
  assert.equal(ids({from: "2026-12-10", to: "2026-12-10"}), "ba"); // 05:00 UTC is still the 10th in Central time
  assert.deepEqual(A.filterInventory(rows, {status: "removed"}).counts, {live: 2, removed: 1});
});
test("only what this page took down can be restored", () => {
  const l = {status: "removed", removedBy: "admin", removedFrom: "active", removedReason: "admin_takedown"};
  assert.equal(A.canRestore(l), true); assert.equal(A.canRestore({...l, removedReason: "admin_ban"}), true);
  for (const o of [{removedReason: "seller_sold_elsewhere"}, {removedFrom: undefined}, {removedBy: undefined}, {status: "active"}, {removedReason: "scam: founder confirmed"}]) assert.equal(A.canRestore({...l, ...o}), false);
});
test("open orders: paid, live, not delivered or refunded", () => {
  const o = {livemode: true, status: "paid", sellerId: "s"};
  assert.equal(A.isOpen(o), true); assert.equal(A.isOpen({...o, fulfillmentStatus: "shipped"}), true);
  for (const x of [{fulfillmentStatus: "delivered"}, {status: "refunded"}, {refundedAt: 1}, {livemode: false}, {sellerId: null}]) assert.equal(A.isOpen({...o, ...x}), false);
});
test("popular views: one per person per listing, team and test listings out", () => {
  const by = new Map([["a", row("a")], ["b", row("b", {cat: "wedge", sellerId: "t", seller: "T"})], ["q", row("q", {test: true})]]);
  const p = A.popularViews([{listingId: "a"}, {listingId: "a", uid: "x"}, {listingId: "a", uid: "jake"}, {listingId: "b"}, {listingId: "q"}, {listingId: "gone"}], by, new Set(["jake"]));
  assert.deepEqual(p.listings.map((r) => [r.id, r.n]), [["a", 2], ["b", 1]]);
  assert.deepEqual(p.cats, [{cat: "putter", n: 2}, {cat: "wedge", n: 1}]); assert.deepEqual(p.sellers.map((s) => s.n), [2, 1]);
});
test("searches: nothing personal is stored, terms are merged across days", () => {
  assert.equal(L.termOf("  Scotty   CAMERON "), "scotty cameron"); assert.equal(L.termOf("10.5 driver"), "10.5 driver"); assert.equal(L.termOf("3-4-5-6-7-8-9 irons"), "3-4-5-6-7-8-9 irons");
  for (const q of ["a", "", "pat@example.com", "(312) 555-0142", "3125550142", "https://x.test", "x".repeat(61), "!!"]) assert.equal(L.termOf(q), "");
  const s = L.summarize([{day: "2026-12-16", term: "ping", n: 2, results: 5}, {day: "2026-12-17", term: "ping", n: 1, results: 9}, {day: "2026-12-17", term: "zzz", n: 4, results: 0}]);
  assert.deepEqual(s, {top: [{term: "zzz", n: 4, results: 0}, {term: "ping", n: 3, results: 9}], none: [{term: "zzz", n: 4, results: 0}], total: 7});
});
test("search log: a failed write and a flood never throw", async () => {
  L._reset(); let writes = 0;
  const fake = (set) => ({firestore: Object.assign(() => ({collection: () => ({doc: () => ({set})})}), {FieldValue: {increment: (n) => n, serverTimestamp: () => 0}})});
  assert.equal(await L.record(fake(async () => { throw new Error("down"); }), {q: "ping", results: 1, now: 0}), false);
  for (let i = 0; i < 200; i++) await L.record(fake(async () => { writes++; }), {q: "ping " + i, results: 1, now: 0});
  assert.equal(writes, 119);
});

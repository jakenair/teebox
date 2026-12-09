// 2026-12-08 P0 regression test: the home feed must not go empty when many
// hidden listings are newer than every active one. Runs against the Firestore
// EMULATOR only (FIRESTORE_EMULATOR_HOST, default 127.0.0.1:8080) with the real
// firestore.rules loaded. Queries are sent as an unauthenticated web client,
// the same structured queries js/app-auth.js builds (old vs fixed).
"use strict";
const assert = require("node:assert/strict");
const HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080";
const PROJECT = "demo-teebox";
const BASE = `http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
if (!/^(127\.0\.0\.1|localhost):/.test(HOST)) throw new Error("emulator only");

const N_ACTIVE = 120, N_HIDDEN = 1100;
const ts = (ms) => ({timestampValue: new Date(ms).toISOString()});
const s = (v) => ({stringValue: v});
const doc = (id, status, ms, photos = 1) => ({update: {name: `projects/${PROJECT}/databases/(default)/documents/listings/${id}`, fields: {
  status: s(status), createdAt: ts(ms), title: s(id), sellerId: s(status === "hidden" ? "seller_bulk" : "seller_" + (ms % 7)),
  photos: {arrayValue: {values: Array.from({length: photos}, () => s("https://example.invalid/p.jpg"))}}}}});

async function call(path, body, owner) {
  const r = await fetch(BASE + path, {method: "POST", headers: {"Content-Type": "application/json", ...(owner ? {Authorization: "Bearer owner"} : {})}, body: JSON.stringify(body)});
  const j = await r.json();
  if (!r.ok) throw new Error(path + " " + r.status + " " + JSON.stringify(j).slice(0, 300));
  return j;
}
async function seed() {
  await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, {method: "DELETE"});
  const t0 = Date.parse("2026-11-01T00:00:00Z");
  const writes = [];
  for (let i = 0; i < N_ACTIVE; i++) writes.push(doc(`act_${i}`, "active", t0 + i * 60e3));
  writes.push(doc("sold_1", "sold", t0 + 500 * 60e3), doc("flag_1", "flagged", t0 + 501 * 60e3), doc("rem_1", "removed", t0 + 502 * 60e3));
  const t1 = Date.parse("2026-12-08T00:00:00Z"); // every hidden doc is newer than every active one
  for (let i = 0; i < N_HIDDEN; i++) writes.push(doc(`hid_${i}`, "hidden", t1 + i * 1e3, 0));
  for (let i = 0; i < writes.length; i += 400) await call(":commit", {writes: writes.slice(i, i + 400)}, true);
}
const STATUS_IN = {fieldFilter: {field: {fieldPath: "status"}, op: "IN", value: {arrayValue: {values: [s("active"), s("pending")]}}}};
const ORDER = [{field: {fieldPath: "createdAt"}, direction: "DESCENDING"}, {field: {fieldPath: "__name__"}, direction: "DESCENDING"}];
async function runQuery({filtered, limit, after}) {
  const sq = {from: [{collectionId: "listings"}], orderBy: ORDER, limit};
  if (filtered) sq.where = STATUS_IN;
  if (after) sq.startAt = {values: [after.createdAt, {referenceValue: after.name}], before: false};
  const rows = await call(":runQuery", {structuredQuery: sq}); // no auth = guest web client, rules apply
  return rows.filter((r) => r.document).map((r) => r.document);
}
// The JS filter app-auth.js applies after fetching (unchanged by the fix).
const visible = (docs) => docs.filter((d) => !["expired", "sold", "removed", "flagged", "hidden"].includes(d.fields.status.stringValue) && (d.fields.photos?.arrayValue?.values || []).length > 0);

(async () => {
  await seed();
  // OLD: newest 200, filter in JS -> the hidden flood empties the page.
  const oldFirst = await runQuery({filtered: false, limit: 200});
  assert.equal(oldFirst.length, 200);
  assert.equal(visible(oldFirst).length, 0, "old query: page is all hidden");
  console.log("old query: fetched 200, visible 0 (reproduces the P0)");
  // NEW: status filtered in the query.
  const first = await runQuery({filtered: true, limit: 200});
  assert.equal(first.length, N_ACTIVE, "all active listings in one page");
  assert.equal(visible(first).length, N_ACTIVE);
  assert.ok(first.every((d) => d.fields.status.stringValue === "active"));
  console.log(`new query: fetched ${first.length}, visible ${visible(first).length}, hidden 0, sold/flagged/removed 0`);
  // NEW paging (60 a page, cursor), like fetchMoreListings.
  let after = null, seen = new Set(), pages = 0;
  for (;;) {
    const page = await runQuery({filtered: true, limit: 60, after: after && {createdAt: after.fields.createdAt, name: after.name}});
    pages++;
    for (const d of page) { assert.equal(d.fields.status.stringValue, "active"); assert.ok(!seen.has(d.name), "no repeats"); seen.add(d.name); }
    if (page.length < 60) break;
    after = page[page.length - 1];
  }
  assert.equal(seen.size, N_ACTIVE);
  console.log(`new paging: ${pages} pages of 60, ${seen.size} active, no hidden, no repeats`);
  console.log(`PASS (${N_HIDDEN} hidden newer than ${N_ACTIVE} active)`);
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });

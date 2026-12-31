// Seller Integrations Phase 1: CSV bulk upload server step.
// See functions/lib/bulkUploadCore.js.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const B = require("../../lib/bulkUploadCore");

// In-memory Firestore with the bits the core uses.
function fakeDb(seed) {
  const store = new Map(Object.entries(seed || {}));
  let n = 0;
  const apply = (p, d, merge) => {
    const cur = merge || store.has(p) ? {...(store.get(p) || {})} : {};
    for (const [k, v] of Object.entries(d)) {
      if (v && v.__inc !== undefined) cur[k] = (Number(cur[k]) || 0) + v.__inc;
      else cur[k] = v;
    }
    store.set(p, cur);
  };
  const snap = (p) => ({exists: store.has(p), data: () => store.get(p), id: p.split("/").pop(), ref: ref(p)});
  function ref(p) {
    return {path: p, id: p.split("/").pop(),
      get: async () => snap(p),
      set: async (d, o) => apply(p, d, o && o.merge ? true : false) || (o && o.merge ? null : store.set(p, {...d})),
      update: async (d) => apply(p, d, true),
      delete: async () => { store.delete(p); }};
  }
  return {
    store,
    doc: (p) => ref(p),
    collection: (c) => ({
      doc: (id) => ref(`${c}/${id || "auto" + (++n)}`),
      where: (field, op, val) => ({limit: () => ({get: async () => ({docs: [...store.keys()]
          .filter((k) => k.startsWith(c + "/") && k.split("/").length === 2)
          .filter((k) => { const v = store.get(k)[field]; return op === "<" && v < val; })
          .map((k) => snap(k))})})}),
    }),
    runTransaction: async (fn) => fn({
      get: async (r) => snap(r.path),
      set: (r, d, o) => (o && o.merge ? apply(r.path, d, true) : store.set(r.path, {...d})),
      create: (r, d) => { if (store.has(r.path)) throw new Error("exists"); store.set(r.path, {...d}); },
      update: (r, d) => apply(r.path, d, true),
    }),
  };
}
const FV = {serverTimestamp: () => new Date(1e12), increment: (x) => ({__inc: x})};
const TS = {fromMillis: (ms) => ({toMillis: () => ms})};
const auth = {getUser: async () => ({emailVerified: true})};
const PHOTO = (uid, id, i) => `https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/${encodeURIComponent(`listings/${uid}/${id}/${i}.jpg`)}?alt=media`;

const row = (rowNumber, over) => ({rowNumber, photoUrls: ["https://cdn.example.com/a.jpg"], photoFiles: 0, input: {
  title: `Callaway Apex Polo ${rowNumber}`, brand: "Callaway", category: "apparel", condition: "Good", price: "35",
  specs: {apparelType: "Polo", size: "L"}, ...over}});

function deps(db, over) {
  const held = [];
  return {held, d: {db, auth, FieldValue: FV, Timestamp: TS, nowMs: 1e12,
    scan: async () => false,
    importPhoto: async ({listingId, index}) => PHOTO("u1", listingId, index),
    onHeld: async (x) => { held.push(x); }, ...over}};
}
const req = (rows, over) => ({uid: "u1", uploadId: "upload_abcdefghijkl", rowsTotal: 50, fileName: "inv.csv", rows, ...over});

test("valid rows are created through the Sell-form path; a bad row never blocks the others", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true}});
  const {d} = deps(db);
  const r = await B.processBatch(d, req([row(1), row(2, {price: "2"}), row(3)]));
  assert.deepEqual(r.results.map((x) => x.status), ["created", "failed", "created"]);
  assert.match(r.results[1].errors[0].message, /Minimum listing price/);
  const l = db.store.get("listings/" + r.results[0].listingId);
  assert.equal(l.source, "csv");
  assert.equal(l.status, "active");
  assert.equal(l.photos.length, 1, "link photo imported and attached");
  const up = db.store.get("bulkUploads/upload_abcdefghijkl");
  assert.equal(up.created, 2);
  assert.equal(up.failed, 1);
});

test("2026-12-07: a seller without payouts gets a listing that waits for them (awaiting_payouts), photos attached", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}});
  const {d} = deps(db);
  const r = await B.processBatch(d, req([row(1)]));
  assert.equal(r.results[0].status, "created");
  const l = db.store.get("listings/" + r.results[0].listingId);
  assert.equal(l.status, "hidden");
  assert.equal(l.hiddenReason, "awaiting_payouts");
  assert.equal(l.photos.length, 1);
});

test("2026-12-07: a seller WITH payouts still gets a live listing", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true}});
  const {d} = deps(db);
  const r = await B.processBatch(d, req([row(1)]));
  const l = db.store.get("listings/" + r.results[0].listingId);
  assert.equal(l.status, "active");
  assert.equal(l.hiddenReason, undefined);
});

test("retrying a batch never double-creates", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}});
  const {d} = deps(db);
  const a = await B.processBatch(d, req([row(1)]));
  const b = await B.processBatch(d, req([row(1)]));
  assert.equal(b.results[0].already, true);
  assert.equal(b.results[0].listingId, a.results[0].listingId);
  assert.equal([...db.store.keys()].filter((k) => k.startsWith("listings/")).length, 1);
});

test("first 5 rows all flagged -> whole upload held; later rows not created; admin alerted once", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}});
  const {d, held} = deps(db, {scan: async () => true});
  const r1 = await B.processBatch(d, req([1, 2, 3, 4, 5].map((i) => row(i))));
  assert.deepEqual(r1.results.map((x) => x.status), ["created", "created", "created", "created", "created"]);
  assert.equal(r1.status, "held");
  assert.equal(held.length, 1);
  const r2 = await B.processBatch(d, req([row(6), row(7)]));
  assert.deepEqual(r2.results.map((x) => x.status), ["held", "held"]);
  assert.equal([...db.store.keys()].filter((k) => k.startsWith("listings/")).length, 5);
});

test("4 of the first 5 flagged -> not held", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}});
  let i = 0;
  const {d, held} = deps(db, {scan: async () => (++i !== 3)});
  const r = await B.processBatch(d, req([1, 2, 3, 4, 5, 6].map((k) => row(k))));
  assert.equal(r.status, "open");
  assert.equal(held.length, 0);
  assert.equal(r.results.filter((x) => x.status === "created").length, 6);
});

test("daily cap: 25 for standard sellers, the rest fail with a reset time; 200 for approved sellers", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}, "users/u1/rateLimits/bulkListingCreate":
    {count: 24, cap: 25, resetAt: TS.fromMillis(1e12 + 3600e3)}});
  const {d} = deps(db);
  const r = await B.processBatch(d, req([row(1), row(2)]));
  assert.deepEqual(r.results.map((x) => x.status), ["created", "failed"]);
  assert.equal(r.results[1].errors[0].code, "daily-limit");
  const db2 = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1, integrationsApproved: true}, "users/u1/rateLimits/bulkListingCreate":
    {count: 24, cap: 200, resetAt: TS.fromMillis(1e12 + 3600e3)}});
  const r2 = await B.processBatch(deps(db2).d, req([row(1), row(2)]));
  assert.deepEqual(r2.results.map((x) => x.status), ["created", "created"]);
});

test("upload limits: 200 rows max, 10 per batch, someone else's upload id refused", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}, "bulkUploads/upload_abcdefghijkl": {sellerId: "u2", status: "open"}});
  const {d} = deps(db);
  await assert.rejects(B.processBatch(d, req([row(1)], {rowsTotal: 201, uploadId: "upload_other_123456"})), /Up to 200 rows/);
  await assert.rejects(B.processBatch(d, req(Array.from({length: 11}, (_, i) => row(i + 1)), {uploadId: "upload_other_123456"})), /at most 10/);
  await assert.rejects(B.processBatch(d, req([row(1)])), /another account/);
});

test("photo files: listing waits for the browser upload; only the seller's own folder URLs attach; sweep takes down orphans", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}});
  const {d} = deps(db);
  const r = await B.processBatch(d, req([row(1, {price: "450"}), row(2)].map((x) => ({...x, photoUrls: [], photoFiles: 4}))));
  const [a, b] = r.results;
  assert.equal(a.awaitingFiles, 4);
  const good = [0, 1, 2, 3].map((i) => PHOTO("u1", a.listingId, i));
  const f = await B.finishPhotos({db, FieldValue: FV}, {uid: "u1", uploadId: "upload_abcdefghijkl",
    items: [{listingId: a.listingId, urls: [...good, PHOTO("u2", a.listingId, 9), "https://evil.example/x.jpg"]}]});
  assert.deepEqual(f.results[0], {listingId: a.listingId, ok: true, photos: 4});
  assert.equal(db.store.get("listings/" + a.listingId).photos.length, 4);
  // Row 2 never finishes: the sweep takes it down instead of leaving it live with no photo.
  const s = await B.sweepPendingPhotos({db, FieldValue: FV}, {olderThanMs: 45 * 60e3, nowMs: 1e12 + 3600e3});
  assert.deepEqual(s, {swept: 1, takenDown: 1});
  assert.equal(db.store.get("listings/" + b.listingId).status, "hidden");
  assert.equal(db.store.get("listings/" + b.listingId).hiddenReason, "photos_missing");
});

test("unverified email, banned, or no Seller Terms -> whole request refused", async () => {
  const db = fakeDb({"users/u1": {}});
  await assert.rejects(B.processBatch(deps(db).d, req([row(1)])), /Seller Terms/);
  // r428: Seller Terms without the 18+ confirmation is refused too.
  const db2 = fakeDb({"users/u1": {sellerVerified: true}});
  await assert.rejects(B.processBatch(deps(db2).d, req([row(1)])), /confirm in TeeBox|18 or older/i);
});

test("dry run validates with the server's own messages and creates nothing", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}});
  const r = await B.processBatch(deps(db).d, req([row(1), row(2, {condition: "mint"})], {dryRun: true}));
  assert.equal(r.dryRun, true);
  assert.equal(r.cap, 25);
  assert.deepEqual(r.results.map((x) => x.status), ["ok", "invalid"]);
  assert.match(r.results[1].errors[0].message, /Condition must be one of/);
  assert.equal([...db.store.keys()].filter((k) => !k.startsWith("users/")).length, 0);
});

// 2026-12-23: a request that died mid-row (out of memory) left a listing with
// no row record, and the page skipped the rest of the batch.
test("a request that dies during a row's photos is finished on the retry, never listed twice", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true}});
  const never = new Promise(() => {});
  let died = false;
  const {d} = deps(db, {importPhoto: async ({listingId, index}) => {
    if (!died && db.store.get("listings/" + listingId).title.endsWith(" 2")) { died = true; return never; }
    return PHOTO("u1", listingId, index);
  }});
  const batch = [row(1), row(2), row(3)];
  const first = B.processBatch(d, req(batch));
  await Promise.race([first, new Promise((r) => setTimeout(r, 50))]); // the instance is gone; nothing more runs
  const mid = [...db.store.keys()].filter((k) => k.startsWith("listings/"));
  assert.equal(mid.length, 2, "rows 1 and 2 exist, row 3 was never reached");
  const r2 = db.store.get("bulkUploads/upload_abcdefghijkl/rows/r2");
  assert.equal(r2.status, "creating");
  assert.ok(db.store.has("listings/" + r2.listingId), "the listing and its row record are written together");

  const again = await B.processBatch(d, req(batch));
  assert.deepEqual(again.results.map((x) => [x.status, !!x.already, !!x.resumed]),
      [["created", true, false], ["created", false, true], ["created", false, false]]);
  const all = [...db.store.entries()].filter(([k]) => k.startsWith("listings/"));
  assert.equal(all.length, 3, "three rows, three listings");
  assert.equal(new Set(all.map(([, v]) => v.title)).size, 3, "no duplicates");
  assert.equal(again.results[1].listingId, r2.listingId, "the half-made listing was finished, not replaced");
  assert.ok(all.every(([, v]) => v.photos.length === 1), "every listing has its photo");
  assert.equal(db.store.get("users/u1/rateLimits/bulkListingCreate").count, 3, "the retry used no extra daily quota");
  const third = await B.processBatch(d, req(batch));
  assert.ok(third.results.every((x) => x.already), "a third send changes nothing");
});

test("a row created before its photo files arrived asks for them again on a retry", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true}});
  const {d} = deps(db);
  const rows = [row(1, undefined)].map((x) => ({...x, photoUrls: [], photoFiles: 2}));
  const a = await B.processBatch(d, req(rows));
  assert.equal(a.results[0].awaitingFiles, 2);
  const b = await B.processBatch(d, req(rows));
  assert.equal(b.results[0].already, true);
  assert.equal(b.results[0].awaitingFiles, 2, "still waiting: the browser is asked again");
  await B.finishPhotos({db, FieldValue: FV}, {uid: "u1", uploadId: "upload_abcdefghijkl",
    items: [{listingId: a.results[0].listingId, urls: [PHOTO("u1", a.results[0].listingId, 0)]}]});
  const c = await B.processBatch(d, req(rows));
  assert.equal(c.results[0].awaitingFiles, undefined, "attached: not asked again");
});

test("refusal logs carry ids, row numbers and field names, never what the seller typed", () => {
  const data = {uploadId: "upload_abcdefghijkl", rowsTotal: 137, rows: [{rowNumber: 4, input: {title: "SECRET TITLE"}}, {rowNumber: "x"}, {rowNumber: 6}]};
  const a = B.refusalLog({uid: "u1", data, error: new B.BulkError("failed-precondition", "Confirm the Seller Terms first.")});
  assert.deepEqual(a, {uid: "u1", uploadId: "upload_abcdefghijkl", dryRun: false, rowNumbers: [4, 6], rowsTotal: 137,
    code: "failed-precondition", reason: "Confirm the Seller Terms first."});
  const b = B.refusalLog({uid: "u1", data: {uploadId: "<script>", rows: "nope"}, error: new Error("ECONNRESET 10.0.0.1 jake@example.com")});
  assert.deepEqual([b.uploadId, b.rowNumbers, b.code, b.reason], [null, [], "internal", "unexpected error"]);
  const rows = B.rejectedRowsLog({uid: "u1", data: {...data, dryRun: true}, result: {results: [
    {rowNumber: 4, status: "invalid", errors: [{field: "spec:loft", message: "Loft must be one of: ..."}, {field: "category", message: "Unknown category \"SECRET TITLE\"."}]},
    {rowNumber: 5, status: "ok"},
    {rowNumber: 6, status: "failed", errors: [{field: "row", message: "Daily limit of 25 reached.", code: "daily-limit"}]}]}});
  assert.deepEqual(rows, [
    {uid: "u1", uploadId: "upload_abcdefghijkl", dryRun: true, rowNumber: 4, fields: ["spec:loft", "category"], codes: []},
    {uid: "u1", uploadId: "upload_abcdefghijkl", dryRun: true, rowNumber: 6, fields: ["row"], codes: ["daily-limit"]}]);
  assert.doesNotMatch(JSON.stringify([a, b, rows]), /SECRET|example\.com|10\.0\.0/);
});

test("team upload: admin-folder photo files are copied into the shop folder before attach", async () => {
  const db = fakeDb({"users/shop1": {sellerVerified: true, sellerAge18At: 1}});
  const listingId = "Lteam1";
  db.store.set("listings/" + listingId, {sellerId: "shop1", photos: [], status: "hidden", hiddenReason: "photos_missing"});
  db.store.set("bulkPendingPhotos/" + listingId, {uploadId: "team_abcdefghijkl", sellerId: "shop1", importedUrls: []});
  const adminUrl = PHOTO("admin1", listingId, 0);
  const copied = [];
  const f = await B.finishPhotos({db, FieldValue: FV, relocatePhoto: async ({url, fromUid, toUid, listingId: id}) => {
    copied.push({url, fromUid, toUid, id});
    return PHOTO(toUid, id, 0);
  }}, {uid: "admin1", uploadId: "team_abcdefghijkl", team: true,
    items: [{listingId, urls: [adminUrl]}]});
  assert.equal(f.results[0].ok, true);
  assert.deepEqual(copied, [{url: adminUrl, fromUid: "admin1", toUid: "shop1", id: listingId}]);
  assert.deepEqual(db.store.get("listings/" + listingId).photos, [PHOTO("shop1", listingId, 0)]);
});

test("team upload: a non-team caller still cannot attach another seller's pending photos", async () => {
  const db = fakeDb({});
  db.store.set("listings/L2", {sellerId: "shop1", photos: [], status: "hidden"});
  db.store.set("bulkPendingPhotos/L2", {uploadId: "upload_abcdefghijkl", sellerId: "shop1", importedUrls: []});
  const f = await B.finishPhotos({db, FieldValue: FV}, {uid: "admin1", uploadId: "upload_abcdefghijkl",
    items: [{listingId: "L2", urls: [PHOTO("admin1", "L2", 0)]}]});
  assert.equal(f.results[0].reason, "not-yours");
});

test("seller photo files in the seller folder still attach unchanged", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}});
  const {d} = deps(db);
  const r = await B.processBatch(d, req([{...row(1), photoUrls: [], photoFiles: 1}]));
  const id = r.results[0].listingId;
  const f = await B.finishPhotos({db, FieldValue: FV}, {uid: "u1", uploadId: "upload_abcdefghijkl",
    items: [{listingId: id, urls: [PHOTO("u1", id, 0)]}]});
  assert.equal(f.results[0].ok, true);
});

// 2026-12-28: team upload for a shop (adminBulkCreateListings / adminPublishBulkUpload).
function withRows(db) {
  const doc = db.doc.bind(db);
  db.doc = (p) => ({...doc(p), collection: (c) => ({where: (f, _op, v) => ({get: async () => ({docs: [...db.store.keys()]
      .filter((k) => k.startsWith(`${p}/${c}/`) && db.store.get(k)[f] === v).map((k) => ({data: () => db.store.get(k)}))})})})});
  return db;
}
const liveSummary = require("../../lib/bulkLiveSummary");

test("team upload: every listing is born hidden for review, with photos, and never goes live by itself", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true}});
  const {d} = deps(db);
  const r = await B.processBatch(d, req([row(1), row(2)], {rowsTotal: 2, bornHidden: true, uploadedBy: "team1"}));
  assert.deepEqual(r.results.map((x) => x.status), ["created", "created"]);
  for (const x of r.results) {
    const l = db.store.get("listings/" + x.listingId);
    assert.equal(l.status, "hidden");
    assert.equal(l.hiddenReason, "seller_review");
    assert.equal(l.sellerId, "u1");
    assert.equal(l.photos.length, 1);
  }
  const up = db.store.get("bulkUploads/upload_abcdefghijkl");
  assert.equal(up.kind, "admin-upload");
  assert.equal(up.uploadedBy, "team1");
  assert.equal(liveSummary.shouldSummarize({...up, rowsTotal: 2, created: 2}), false); // no "listings are live" email
  assert.equal(liveSummary.shouldSummarize({rowsTotal: 2, created: 2, failed: 0, held: 0}), true); // a seller's own upload still gets it
});

test("team upload: the same seller checks apply (no Seller Terms -> refused, nothing created)", async () => {
  const db = fakeDb({"users/u1": {sellerAge18At: 1, stripeChargesEnabled: true}});
  const {d} = deps(db);
  await assert.rejects(B.processBatch(d, req([row(1)], {bornHidden: true})), /Seller Terms/);
  assert.equal([...db.store.keys()].filter((k) => k.startsWith("listings/")).length, 0);
});

test("team upload: the content screen still runs (first 5 rows all flagged -> upload held, the rest not created)", async () => {
  const db = fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true}});
  const {d, held} = deps(db, {scan: async () => true});
  const r = await B.processBatch(d, req([1, 2, 3, 4, 5, 6].map((i) => row(i)), {bornHidden: true}));
  assert.equal(held.length, 1);
  assert.equal(r.results[5].status, "held");
  assert.ok([...db.store.keys()].filter((k) => k.startsWith("listings/")).every((k) => db.store.get(k).status === "hidden"));
});

test("publish a team upload: dry run changes nothing; publish puts only still-in-review listings on sale", async () => {
  const db = withRows(fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true}}));
  const {d} = deps(db);
  const r = await B.processBatch(d, req([row(1), row(2), row(3)], {rowsTotal: 3, bornHidden: true}));
  const ids = r.results.map((x) => x.listingId);
  db.store.set("listings/" + ids[1], {...db.store.get("listings/" + ids[1]), status: "removed"}); // the shop pulled one
  db.store.set("listings/" + ids[2], {...db.store.get("listings/" + ids[2]), photos: []});
  const dry = await B.publishUpload({db, FieldValue: {...FV, delete: () => undefined}}, {uploadId: "upload_abcdefghijkl", dryRun: true});
  assert.deepEqual([dry.published, dry.leftAlone, dry.noPhoto], [1, 1, 1]);
  assert.equal(db.store.get("listings/" + ids[0]).status, "hidden");
  const out = await B.publishUpload({db, FieldValue: {...FV, delete: () => undefined}}, {uploadId: "upload_abcdefghijkl"});
  assert.deepEqual([out.published, out.leftAlone, out.noPhoto], [1, 1, 1]);
  assert.equal(db.store.get("listings/" + ids[0]).status, "active");
  assert.equal(db.store.get("listings/" + ids[1]).status, "removed");
  assert.equal(db.store.get("listings/" + ids[2]).status, "hidden");
});

test("publish refuses a seller's own upload id; a shop without payouts waits instead of going live", async () => {
  const db = withRows(fakeDb({"users/u1": {sellerVerified: true, sellerAge18At: 1}, "bulkUploads/upload_sellerownxxxx": {sellerId: "u1"}}));
  await assert.rejects(B.publishUpload({db, FieldValue: FV}, {uploadId: "upload_sellerownxxxx"}), /No such team upload/);
  const {d} = deps(db);
  const r = await B.processBatch(d, req([row(1)], {rowsTotal: 1, bornHidden: true}));
  assert.equal(db.store.get("listings/" + r.results[0].listingId).hiddenReason, "seller_review"); // not awaiting_payouts: turning payouts on must not publish it
  const out = await B.publishUpload({db, FieldValue: {...FV, delete: () => undefined}}, {uploadId: "upload_abcdefghijkl"});
  assert.equal(out.waitingForPayouts, 1);
  const l = db.store.get("listings/" + r.results[0].listingId);
  assert.equal(r.results[0].status, "created");
  assert.equal(l.status, "hidden"); assert.equal(l.hiddenReason, "awaiting_payouts");
});

test("team upload access: admin claim, or bulkAdmin with a verified email; nothing else", () => {
  const g = require("../../lib/adminGate");
  assert.equal(g.isBulkAdminAuth({token: {admin: true}}), true);
  assert.equal(g.isBulkAdminAuth({token: {bulkAdmin: true, email_verified: true}}), true);
  assert.equal(g.isBulkAdminAuth({token: {bulkAdmin: true}}), false);
  assert.equal(g.isBulkAdminAuth({token: {teamStats: true, email_verified: true}}), false);
  assert.throws(() => g.bulkAdminGate({auth: {token: {}}}), /Team upload access only/);
});

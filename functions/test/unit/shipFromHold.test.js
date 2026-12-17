"use strict";
// A club or bag is never live without its seller's ship-from address
// (2026-12-17). In-memory database; nothing is sent.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {fakeFirestore, Timestamp, FieldValue} = require("./helpers/fakeFirestore");
const FN = path.join(__dirname, "..", "..");
const H = require(path.join(FN, "lib/shipFromHold"));
const src = (f) => fs.readFileSync(path.join(FN, f), "utf8");

const FROM = {line1: "1 Main", city: "X", state: "IL", postal_code: "60647"};
const club = (o = {}) => ({sellerId: "s1", status: "active", cat: "clubs", title: "Putter", photos: ["p"], ask: 100, ...o});
const at = (f, id) => f.store.get("listingsPrivate/" + id) || f.store.get("listings/" + id);
const isHeld = (l) => l.status === "hidden" && l.hiddenReason === H.REASON;
const DAY = Date.parse("2026-12-17T18:00:00Z"); // noon Central
const NIGHT = Date.parse("2026-12-17T10:00:00Z"); // 4 AM Central
const withAll = (f) => { f.db.getAll = f.db.getAll || ((...refs) => Promise.all(refs.map((r) => r.get()))); return f; };

test("recheck: holds a live club or bag without an address, and only that", async () => {
  for (const [name, user, l, held] of [
    ["club, no address", {}, club(), true], ["bag, no address", {}, club({cat: "bags"}), true],
    ["no user record", null, club(), true], ["half an address", {shippingFrom: {city: "X", state: "IL"}}, club(), true],
    ["address saved", {shippingFrom: FROM}, club(), false], ["shoes", {}, club({cat: "shoes"}), false],
    ["sold", {}, club({status: "sold"}), false], ["removed", {}, club({status: "removed"}), false],
  ]) {
    const f = fakeFirestore({...(user ? {"users/s1": user} : {}), "listings/L1": l});
    assert.equal(await H.recheck(f.db, FieldValue, "L1"), held, name);
    assert.equal(isHeld(at(f, "L1")), held, name);
  }
});

test("recheck: never takes a listing out of a buyer's checkout, never throws", async () => {
  const later = Timestamp.fromMillis(Date.now() + 9e5);
  for (const l of [club({status: "pending", pendingPaymentIntentId: "pi", pendingUntil: later}), club({quantity: 3, quantityReserved: 1, pendingUntil: later})]) {
    const f = fakeFirestore({"users/s1": {}, "listings/L1": l});
    assert.equal(await H.recheck(f.db, FieldValue, "L1"), false);
    assert.equal(at(f, "L1").status, l.status);
  }
  assert.equal(await H.recheck({collection: () => { throw new Error("down"); }}, FieldValue, "L1"), false);
  assert.equal(await H.recheck({noVault: true}, FieldValue, "L1"), false);
});

const many = (n) => Object.fromEntries(Array.from({length: n}, (_, i) => ["listings/M" + i, club()]));
test("daily check: holds what is missing an address, whatever its age, and leaves the rest", async () => {
  const alerts = [];
  const f = withAll(fakeFirestore({"users/s1": {}, "users/s2": {shippingFrom: FROM}, ...many(3),
    "listings/ok": club({sellerId: "s2"}), "listings/shoe": club({cat: "shoes"}),
    "listings/busy": club({quantity: 2, quantityReserved: 1, pendingUntil: Timestamp.fromMillis(Date.now() + 9e5)})}));
  const r = await H.holdLive(f.db, FieldValue, {alert: async (...a) => alerts.push(a)});
  assert.deepEqual(r, {checked: 5, missing: 3, held: 3, capped: false});
  for (const id of ["M0", "M1", "M2"]) assert.ok(isHeld(at(f, id)), id);
  for (const id of ["ok", "shoe", "busy"]) assert.equal(at(f, id).status, "active", id);
  assert.equal(alerts.length, 0);
});

test("daily check: 20 are held, 21 holds none and alerts once", async () => {
  for (const [n, held, alerted] of [[20, 20, 0], [21, 0, 1]]) {
    const alerts = [];
    const f = withAll(fakeFirestore({"users/s1": {}, ...many(n)}));
    const r = await H.holdLive(f.db, FieldValue, {alert: async (...a) => alerts.push(a)});
    assert.equal(r.held, held); assert.equal(alerts.length, alerted);
    assert.equal(Array.from({length: n}, (_, i) => at(f, "M" + i)).filter(isHeld).length, held);
    if (alerted) assert.deepEqual(alerts[0][1], {wouldHide: 21, cap: 20, sellers: 1});
  }
});

test("daily check: a failed seller read hides nothing", async () => {
  const f = withAll(fakeFirestore({"users/s1": {shippingFrom: FROM}, ...many(3)}));
  f.db.getAll = async () => { throw new Error("UNAVAILABLE"); };
  await assert.rejects(H.holdLive(f.db, FieldValue, {alert: async () => {}}));
  assert.equal(at(f, "M0").status, "active");
});

test("daily check: once a day, from 4 AM Central, and again in half an hour if it failed", async () => {
  const f = withAll(fakeFirestore({"users/s1": {}, "listings/M0": club()}));
  const go = (iso) => H.dailyHold(f.db, FieldValue, {alert: async () => {}, nowMs: Date.parse(iso)});
  assert.equal(await go("2026-12-18T09:43:00Z"), null); // 3:43 AM
  assert.equal(at(f, "M0").status, "active");
  const read = f.db.getAll; f.db.getAll = async () => { throw new Error("UNAVAILABLE"); };
  await assert.rejects(go("2026-12-18T10:13:00Z")); // 4:13 AM, failed
  f.db.getAll = read;
  assert.equal((await go("2026-12-18T10:43:00Z")).held, 1);
  assert.equal(await go("2026-12-18T11:13:00Z"), null);
  assert.equal(await go("2026-12-19T05:30:00Z"), null); // 11:30 PM the same day
  assert.equal((await go("2026-12-19T10:13:00Z")).held, 0);
  assert.equal((await go("2026-07-18T09:13:00Z")).checked, 0); // 4:13 AM in summer time
});

const heldDoc = (o = {}) => club({status: "hidden", hiddenReason: H.REASON, ...o});
const notice = (over = {}) => {
  const sent = [];
  return {sent, deps: {notify: async (e) => sent.push(e), lookupUser: async (uid) => ({uid, email: "seller@example.test"}),
    emailFor: (o) => ({to: o.to, template: o.templateName, ctx: o.ctx}), isTestUid: async () => false, nowMs: DAY, ...over}};
};
test("the seller is told once, in-app and by email, with the link; not again on later runs or for a second listing", async () => {
  const f = fakeFirestore({"users/s1": {}, "listingsPrivate/L1": heldDoc(), "listingsPrivate/L2": heldDoc({title: "Driver"})});
  const n = notice();
  for (let i = 0; i < 3; i++) await H.sweep(f.db, FieldValue, n.deps);
  assert.equal(n.sent.length, 1);
  assert.match(n.sent[0].inApp.title, /2 listings need a ship-from address/);
  assert.equal(n.sent[0].email.template, "SellerShipFromNeeded");
  assert.equal(n.sent[0].email.ctx.shipFromUrl, "https://teeboxmarket.com/ship-from/");
  assert.equal(n.sent[0].push, undefined);
  f.store.set("listingsPrivate/L3", heldDoc());
  await H.sweep(f.db, FieldValue, n.deps);
  assert.equal(n.sent.length, 1);
});

test("no notice at night, to a test seller, or once the address is saved", async () => {
  for (const [over, user] of [[{nowMs: NIGHT}, {}], [{isTestUid: async () => true}, {}], [{lookupUser: async () => ({shippingFrom: FROM})}, {}]]) {
    const f = fakeFirestore({"users/s1": user, "listingsPrivate/L1": heldDoc()});
    const n = notice(over);
    await H.sweep(f.db, FieldValue, n.deps);
    assert.equal(n.sent.length, 0);
    assert.equal(at(f, "L1").shipFromNoticeAt, undefined); // the next run can still tell them
  }
});

test("a notice that fails is logged, not repeated, and doesn't stop the sweep", async () => {
  const f = fakeFirestore({"users/s1": {}, "users/s2": {}, "listingsPrivate/L1": heldDoc(), "listingsPrivate/L2": heldDoc({sellerId: "s2"})});
  let calls = 0;
  const n = notice({notify: async () => { calls++; throw new Error("mail down"); }});
  await H.sweep(f.db, FieldValue, n.deps); await H.sweep(f.db, FieldValue, n.deps);
  assert.equal(calls, 2); // one per seller
});

test("every path that puts a listing back live asks the check", () => {
  for (const [file, re] of [
    ["index.js", /cat !== cur\.cat\) \{\s*await require\("\.\/lib\/shipFromHold"\)\.recheck/], // category edit
    ["index.js", /answered\.result === "relisted" &&\s*await require\("\.\/lib\/shipFromHold"\)\.recheck/], // relist after a refund
    ["setListingRemoved.js", /needsShipFrom\(l\) && !hasShipFrom\(u\)\) return HOLD/], // put back
    ["moderationApprove.js", /shipFromHold"\)\.recheck/], ["authReviewAdmin.js", /shipFromHold"\)\.recheck/],
    ["lib/autoClearFlag.js", /back === "active"\) await require\("\.\/shipFromHold"\)\.recheck/],
    ["lib/listingCreateWithPhotos.js", /if \(resumed\) await require\("\.\/shipFromHold"\)\.recheck/], // photo retry
    ["lib/sellerApiCore.js", /shipFromHold"\)\.recheck/], ["listFirst.js", /holdIfNeeded/], ["index.js", /releaseExpiredReservations = onSchedule\([\s\S]{0,1800}dailyHold\(/],
    ["lib/listFirstCore.js", /needsShipFrom\(d\.data\(\)\)/], // payouts just enabled
  ]) assert.match(src(file), re, file);
});

test("the email renders: what happened, the listings, the button", async (t) => {
  const built = path.join(FN, "emails-build/transactional/SellerShipFromNeeded.js");
  if (!fs.existsSync(built)) return t.skip("run `npm run build:emails` first");
  const {render} = require("@react-email/render");
  const T = require(built);
  const one = {user: {uid: "u"}, listings: [{id: "a", title: "Queen Bee"}], shipFromUrl: H.SHIP_FROM_URL};
  const html = await render(T(one));
  assert.match(html, /Queen Bee/); assert.match(html, /href="https:\/\/teeboxmarket\.com\/ship-from\/"/);
  assert.equal(T.subject(one), "Your listing needs a ship-from address");
  assert.equal(T.subject({listings: [{}, {}]}), "2 listings need a ship-from address");
});

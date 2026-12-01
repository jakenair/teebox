// functions/test/unit/bounceHandling.test.js — bounces and complaints reach the suppression list.
const test = require("node:test");
const assert = require("node:assert/strict");
const B = require("../../lib/bounceHandling");
const C = require("../../lib/dailyDigestCore");

function fakeDb(seed = {}) {
  const store = new Map(Object.entries(seed));
  const docRef = (path) => ({
    path,
    get: async () => ({exists: store.has(path), data: () => store.get(path)}),
    set: async (d, o) => void store.set(path, o && o.merge ? {...(store.get(path) || {}), ...d} : d),
  });
  const query = (col, filters) => ({
    where: (f, _op, v) => query(col, [...filters, [f, v]]),
    orderBy: () => query(col, filters),
    limit: () => query(col, filters),
    get: async () => {
      const docs = [...store.entries()].filter(([k, v]) => k.startsWith(col + "/") && filters.every(([f, val]) => v[f] === val))
          .map(([k, v]) => ({ref: docRef(k), data: () => v}));
      return {empty: !docs.length, docs};
    },
  });
  return {
    store,
    collection: (c) => ({doc: (id) => docRef(`${c}/${id}`), where: (f, op, v) => query(c, [[f, v]])}),
    runTransaction: async (fn) => fn({get: (r) => r.get(), set: (r, d, o) => r.set(d, o)}),
  };
}
const bounce = (type, extra = {}) => ({type: "email.bounced", data: {email_id: "re1", to: ["a@x.com"], bounce: {type}, ...extra}});

test("Resend's Permanent is a hard bounce; Transient is soft", () => {
  assert.equal(B.bounceKind({bounce: {type: "Permanent"}}), "hard");
  assert.equal(B.bounceKind({bounce: {type: "Transient"}}), "soft");
  assert.equal(B.bounceKind({}), "hard");
  assert.equal(B.bounceKind({bounce_type: "hard_bounce"}), "hard");
});
test("a permanent bounce suppresses the user and the address, matched by Resend id", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "re1", uid: "u1", to: "other@x.com", status: "sent"}});
  const out = await B.handleDeliveryFailure(db, "ts", bounce("Permanent"));
  assert.deepEqual([out.action, out.uid, out.kind], ["suppressed", "u1", "hard"]);
  assert.equal(db.store.get("users/u1").emailSuppressed, true);
  assert.equal(db.store.get("emailSuppressions/u1").reason, "hard-bounce");
  assert.ok(db.store.has("emailSuppressions/" + B.addrKey("A@x.com ")));
  assert.equal(db.store.get("emailSends/s1").status, "bounced");
});
test("an address with no account is still suppressed by its key", async () => {
  const db = fakeDb();
  const out = await B.handleDeliveryFailure(db, "ts", bounce("Permanent"));
  assert.equal(out.uid, null);
  assert.ok(db.store.has("emailSuppressions/" + B.addrKey("a@x.com")));
  assert.equal([...db.store.keys()].filter((k) => k.startsWith("users/")).length, 0);
});
test("transient bounces are counted; the third in 30 days suppresses", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "re1", uid: "u1", to: "a@x.com"}});
  const day = 864e5;
  assert.equal((await B.handleDeliveryFailure(db, "ts", bounce("Transient"), 1 * day)).action, "counted");
  assert.equal((await B.handleDeliveryFailure(db, "ts", bounce("Transient"), 2 * day)).softCount, 2);
  assert.equal(db.store.has("emailSuppressions/u1"), false);
  const third = await B.handleDeliveryFailure(db, "ts", bounce("Transient"), 3 * day);
  assert.deepEqual([third.action, third.softCount], ["suppressed", 3]);
  assert.equal(db.store.get("emailSuppressions/u1").reason, "repeated-soft-bounce");
});
test("old transient bounces fall out of the window", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "re1", uid: "u1", to: "a@x.com"}});
  const day = 864e5;
  await B.handleDeliveryFailure(db, "ts", bounce("Transient"), 1 * day);
  await B.handleDeliveryFailure(db, "ts", bounce("Transient"), 2 * day);
  const later = await B.handleDeliveryFailure(db, "ts", bounce("Transient"), 40 * day);
  assert.deepEqual([later.action, later.softCount], ["counted", 1]);
});
test("a complaint suppresses and is recorded", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "re1", uid: "u1", to: "a@x.com"}});
  const out = await B.handleDeliveryFailure(db, "ts", {type: "email.complained", data: {email_id: "re1", to: ["a@x.com"]}});
  assert.equal(out.kind, "complaint");
  assert.equal(db.store.get("emailSuppressions/u1").reason, "complaint");
  assert.ok(db.store.has("complaints/u1"));
});
test("digest: bounce alert over 5% of 20+ sent, and the rate is shown", () => {
  const h = (sent, bounced) => ({health: {emailsSent: sent, emailsBounced: bounced}});
  assert.equal(C.bounceAlert(h(100, 6)), true);
  assert.equal(C.bounceAlert(h(100, 5)), false);
  assert.equal(C.bounceAlert(h(10, 5)), false);
});

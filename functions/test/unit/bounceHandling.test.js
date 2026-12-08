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
// Fake addresses are built at runtime on the reserved .test TLD.
const addr = (user, dom = "example.test") => [user, dom].join("@");
const A = addr("a");
const bounce = (type, extra = {}) => ({type: "email.bounced", data: {email_id: "re1", to: [A], bounce: {type}, ...extra}});

test("Resend's Permanent is a hard bounce; Transient is soft", () => {
  assert.equal(B.bounceKind({bounce: {type: "Permanent"}}), "hard");
  assert.equal(B.bounceKind({bounce: {type: "Transient"}}), "soft");
  assert.equal(B.bounceKind({}), "hard");
  assert.equal(B.bounceKind({bounce_type: "hard_bounce"}), "hard");
});
test("a permanent bounce suppresses the user and the address, matched by Resend id", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "re1", uid: "u1", to: addr("other"), status: "sent"}});
  const out = await B.handleDeliveryFailure(db, "ts", bounce("Permanent"));
  assert.deepEqual([out.action, out.uid, out.kind], ["suppressed", "u1", "hard"]);
  assert.equal(db.store.get("users/u1").emailSuppressed, true);
  assert.equal(db.store.get("emailSuppressions/u1").reason, "hard-bounce");
  assert.ok(db.store.has("emailSuppressions/" + B.addrKey(" " + A.toUpperCase() + " ")));
  assert.equal(db.store.get("emailSends/s1").status, "bounced");
});
test("an address with no account is still suppressed by its key", async () => {
  const db = fakeDb();
  const out = await B.handleDeliveryFailure(db, "ts", bounce("Permanent"));
  assert.equal(out.uid, null);
  assert.ok(db.store.has("emailSuppressions/" + B.addrKey(A)));
  assert.equal([...db.store.keys()].filter((k) => k.startsWith("users/")).length, 0);
});
test("transient bounces are counted; the third in 30 days suppresses", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "re1", uid: "u1", to: A}});
  const day = 864e5;
  assert.equal((await B.handleDeliveryFailure(db, "ts", bounce("Transient", {email_id: "re1"}), 1 * day)).action, "counted");
  assert.equal((await B.handleDeliveryFailure(db, "ts", bounce("Transient", {email_id: "re2"}), 2 * day)).softCount, 2);
  assert.equal(db.store.has("emailSuppressions/u1"), false);
  const third = await B.handleDeliveryFailure(db, "ts", bounce("Transient", {email_id: "re3"}), 3 * day);
  assert.deepEqual([third.action, third.softCount], ["suppressed", 3]);
  assert.equal(db.store.get("emailSuppressions/u1").reason, "repeated-soft-bounce");
});
test("old transient bounces fall out of the window", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "re1", uid: "u1", to: A}});
  const day = 864e5;
  await B.handleDeliveryFailure(db, "ts", bounce("Transient", {email_id: "re1"}), 1 * day);
  await B.handleDeliveryFailure(db, "ts", bounce("Transient", {email_id: "re2"}), 2 * day);
  const later = await B.handleDeliveryFailure(db, "ts", bounce("Transient", {email_id: "re3"}), 40 * day);
  assert.deepEqual([later.action, later.softCount], ["counted", 1]);
});
test("a complaint suppresses and is recorded", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "re1", uid: "u1", to: A}});
  const out = await B.handleDeliveryFailure(db, "ts", {type: "email.complained", data: {email_id: "re1", to: [A]}});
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

// ── 2026-12-07: the real Resend payload, status precedence, retries ──────
// Shape of a real Resend email.bounced event (address replaced).
const resendBounce = (type, emailId) => ({type: "email.bounced", data: {
  email_id: emailId, to: [A], subject: "s", tags: {category: "transactional"},
  bounce: {type, subType: type === "Permanent" ? "General" : "MailboxFull", message: "m", diagnosticCode: ["smtp; 550 5.1.1"]},
}});

test("real Resend Permanent payload: emailSends gets bounced + detail, both suppression docs in one shape", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "e1", uid: "u1", to: A, status: "sent"}});
  const out = await B.handleDeliveryFailure(db, "ts", resendBounce("Permanent", "e1"));
  assert.equal(out.action, "suppressed");
  const s = db.store.get("emailSends/s1");
  assert.deepEqual([s.status, s.bounceType, s.bounceSubType, s.bounceKind, s.bouncedAt], ["bounced", "Permanent", "General", "hard", "ts"]);
  const byUid = db.store.get("emailSuppressions/u1");
  const byAddr = db.store.get("emailSuppressions/" + B.addrKey(A));
  assert.deepEqual(byUid, byAddr);
  assert.deepEqual(byAddr, B.suppressionDoc({uid: "u1", email: A, reason: "hard-bounce", bounceType: "Permanent"}, "ts"));
  assert.deepEqual(Object.keys(byAddr).sort(), ["at", "bounceType", "email", "reason", "source", "uid"]);
  assert.equal(byAddr.source, "resend-webhook");
});

test("the suppression the webhook writes is the one lib/email's preflight key reads", () => {
  const key = B.addrKey(A);
  assert.match(key, /^addr_[0-9a-f]{32}$/);
  assert.equal(B.addrKey("  " + A.toUpperCase()), key);
  assert.equal(B.suppressionDoc({email: " " + A.toUpperCase(), reason: "r"}, 1).email, A);
});

test("a retried webhook for the same email counts the soft bounce once", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "e1", uid: "u1", to: A}});
  const day = 864e5;
  await B.handleDeliveryFailure(db, "ts", resendBounce("Transient", "e1"), 1 * day);
  const again = await B.handleDeliveryFailure(db, "ts", resendBounce("Transient", "e1"), 1 * day + 1000);
  assert.deepEqual([again.action, again.softCount], ["counted", 1]);
  assert.equal(db.store.get("emailBounces/u1").softAtMs.length, 1);
});

test("a Transient bounce to a dead domain (typo) suppresses at once; a live domain is only counted", async () => {
  const dead = async () => ({status: "undeliverable"});
  const live = async () => ({status: "ok"});
  const db1 = fakeDb({"emailSends/s1": {resendId: "e1", uid: "u1", to: A}});
  const out1 = await B.handleDeliveryFailure(db1, "ts", resendBounce("Transient", "e1"), 1, {checkDomain: dead});
  assert.deepEqual([out1.action, out1.kind], ["suppressed", "dead-domain"]);
  assert.equal(db1.store.get("emailSuppressions/" + B.addrKey(A)).reason, "dead-domain-bounce");
  assert.equal(db1.store.get("emailSends/s1").status, "bounced");
  const db2 = fakeDb();
  const out2 = await B.handleDeliveryFailure(db2, "ts", resendBounce("Transient", "e2"), 1, {checkDomain: live});
  assert.equal(out2.action, "counted");
  assert.equal(db2.store.has("emailSuppressions/" + B.addrKey(A)), false);
  const db3 = fakeDb();
  const out3 = await B.handleDeliveryFailure(db3, "ts", resendBounce("Transient", "e3"), 1,
      {checkDomain: async () => { throw new Error("dns down"); }});
  assert.equal(out3.action, "counted");
});

test("email.suppressed (Resend's own list) suppresses on our side too", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "e1", uid: "u1", to: A, status: "sent"}});
  const out = await B.handleDeliveryFailure(db, "ts", {type: "email.suppressed", data: {email_id: "e1", to: [A]}});
  assert.deepEqual([out.action, out.kind], ["suppressed", "provider"]);
  assert.equal(db.store.get("emailSends/s1").status, "suppressed");
  assert.equal(db.store.get("emailSuppressions/" + B.addrKey(A)).reason, "provider-suppressed");
});

test("other event types are ignored without reads", async () => {
  const out = await B.handleDeliveryFailure(fakeDb(), "ts", {type: "email.delivered", data: {to: [A]}});
  assert.equal(out.action, "ignored");
});

test("nextStatus: failures are never overwritten by late engagement events; engagement only moves forward", () => {
  assert.equal(B.nextStatus("bounced", "delivered"), null);
  assert.equal(B.nextStatus("bounced", "sent"), null);
  assert.equal(B.nextStatus("complained", "opened"), null);
  assert.equal(B.nextStatus("complained", "bounced"), null);
  assert.equal(B.nextStatus("delivered", "complained"), "complained");
  assert.equal(B.nextStatus("sent", "bounced"), "bounced");
  assert.equal(B.nextStatus("delivered", "sent"), null);
  assert.equal(B.nextStatus("sent", "delivered"), "delivered");
  assert.equal(B.nextStatus(undefined, "sent"), "sent");
  assert.equal(B.nextStatus("opened", "clicked"), "clicked");
});

test("a bounce arriving after delivered still marks the send bounced; a later delivered does not undo it", async () => {
  const db = fakeDb({"emailSends/s1": {resendId: "e1", uid: "u1", to: A, status: "delivered"}});
  await B.handleDeliveryFailure(db, "ts", resendBounce("Permanent", "e1"));
  assert.equal(db.store.get("emailSends/s1").status, "bounced");
  assert.equal(B.nextStatus(db.store.get("emailSends/s1").status, "delivered"), null);
});

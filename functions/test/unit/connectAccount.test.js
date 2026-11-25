// functions/test/unit/connectAccount.test.js — one Stripe account per seller.
const test = require("node:test");
const assert = require("node:assert/strict");
const {getOrCreateConnectAccount, LOCK_MS} = require("../../lib/connectAccount");

// In-memory Firestore: one transaction at a time, as the real one serializes
// conflicting ones.
function fakeDb(seed = {}) {
  const store = new Map(Object.entries(seed));
  let chain = Promise.resolve();
  const ref = (path) => ({
    path,
    set: async (d) => void store.set(path, d),
    delete: async () => void store.delete(path),
  });
  return {
    store,
    doc: ref,
    runTransaction(fn) {
      const run = chain.then(() => fn({
        get: async (r) => ({exists: store.has(r.path), data: () => store.get(r.path)}),
        set: (r, d, o) => store.set(r.path, o && o.merge ? {...(store.get(r.path) || {}), ...d} : d),
        delete: (r) => store.delete(r.path),
      }));
      chain = run.catch(() => {});
      return run;
    },
  };
}
// Stripe's idempotency: the same key returns the same account.
function fakeStripe(delay = 30) {
  const byKey = new Map();
  const s = {made: 0, calls: 0};
  s.create = async (key) => {
    s.calls++;
    await new Promise((r) => setTimeout(r, delay));
    if (!byKey.has(key)) byKey.set(key, {id: `acct_${++s.made}`});
    return byKey.get(key);
  };
  return s;
}
const go = (db, s, over = {}) => getOrCreateConnectAccount({
  db, uid: "u1", create: s.create, stamp: "now", wait: () => new Promise((r) => setTimeout(r, 5)), ...over});

test("22 taps at once make one account and all get the same id", async () => {
  const db = fakeDb(); const s = fakeStripe();
  const out = await Promise.all(Array.from({length: 22}, () => go(db, s)));
  assert.equal(s.made, 1);
  assert.equal(s.calls, 1);
  assert.deepEqual([...new Set(out.map((o) => o.accountId))], ["acct_1"]);
  assert.equal(out.filter((o) => o.created).length, 1);
  assert.equal(db.store.get("users/u1").stripeAccountId, "acct_1");
  assert.equal(db.store.has("stripeConnectLocks/u1"), false);
});
test("a saved account is reused; Stripe is never called", async () => {
  const db = fakeDb({"users/u1": {stripeAccountId: "acct_old"}}); const s = fakeStripe();
  assert.deepEqual(await go(db, s), {accountId: "acct_old", created: false});
  assert.equal(s.calls, 0);
});
test("a failed create releases the lock and the next tap succeeds", async () => {
  const db = fakeDb(); const s = fakeStripe();
  await assert.rejects(go(db, {create: async () => { throw new Error("stripe down"); }}), /stripe down/);
  assert.equal((await go(db, s)).accountId, "acct_1");
  assert.equal(s.made, 1);
});
test("crash after Stripe, before saving: the next tap gets the same account", async () => {
  const s = fakeStripe();
  const first = await s.create("connect-account-u1-att");
  const db = fakeDb({"stripeConnectLocks/u1": {at: Date.now() - LOCK_MS - 1, attempt: "att"}});
  assert.equal((await go(db, s)).accountId, first.id);
  assert.equal(s.made, 1);
});
test("a key Stripe refuses is dropped, not reused", async () => {
  const db = fakeDb(); const keys = [];
  await assert.rejects(go(db, {create: async (k) => {
    keys.push(k);
    throw Object.assign(new Error("x"), {type: "StripeIdempotencyError"});
  }}));
  await go(db, {create: async (k) => (keys.push(k), {id: "acct_9"})});
  assert.notEqual(keys[0], keys[1]);
});
test("waits are bounded: a stuck caller gives a busy error, never a second account", async () => {
  const db = fakeDb({"stripeConnectLocks/u1": {at: 1000, attempt: "a"}}); const s = fakeStripe();
  let t = 1000;
  await assert.rejects(go(db, s, {now: () => t, wait: async (ms) => { t += ms; }}), (e) => e.busy === true);
  assert.equal(s.calls, 0);
});

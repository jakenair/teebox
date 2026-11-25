// functions/lib/connectAccount.js
//
// One Stripe Connect account per seller, however many times payout setup is
// tapped. 2026-11-21: one seller's 22 parallel calls each read "no account
// yet" and created 22 live accounts. Nothing here charges or moves money.
//
//   1. users/{uid}.stripeAccountId set -> reuse it. Nothing is created.
//   2. Otherwise one caller takes stripeConnectLocks/{uid} in a transaction
//      and creates the account. The others wait for it and reuse it.
//   3. The Stripe call carries an idempotency key made from the lock's attempt
//      id, so a retry after a crash gets the same account, not a second one.
//   4. Saving the id is a transaction: a saved id is never overwritten.
//
// stripeConnectLocks has no firestore.rules match, so clients can't touch it.

const crypto = require("crypto");

const LOCK_MS = 60 * 1000; // a caller that died releases after this
const WAIT_MS = 12 * 1000; // how long the other taps wait
const POLL_MS = 400;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} p
 * @param {FirebaseFirestore.Firestore} p.db
 * @param {string} p.uid
 * @param {function(string): Promise<{id: string}>} p.create creates the Stripe
 *   account with the given idempotency key
 * @param {object} p.stamp server timestamp value for stripeAccountCreatedAt
 * @param {function(): number} [p.now] tests
 * @param {function(number): Promise} [p.wait] tests
 * @return {Promise<{accountId: string, created: boolean}>}
 */
async function getOrCreateConnectAccount({db, uid, create, stamp, now = Date.now, wait = sleep}) {
  const userRef = db.doc(`users/${uid}`);
  const lockRef = db.doc(`stripeConnectLocks/${uid}`);
  const deadline = now() + WAIT_MS;

  for (;;) {
    const turn = await db.runTransaction(async (tx) => {
      const [u, k] = await Promise.all([tx.get(userRef), tx.get(lockRef)]);
      const saved = u.exists && u.data().stripeAccountId;
      if (saved) return {accountId: saved};
      const lock = k.exists ? k.data() : null;
      if (lock && now() - lock.at < LOCK_MS) return {busy: true};
      // An expired lock keeps its attempt id: if that caller did reach
      // Stripe, the same key returns the account it made.
      const attempt = (lock && lock.attempt) || crypto.randomUUID();
      tx.set(lockRef, {at: now(), attempt});
      return {attempt};
    });

    if (turn.accountId) return {accountId: turn.accountId, created: false};

    if (turn.attempt) {
      let account;
      try {
        account = await create(`connect-account-${uid}-${turn.attempt}`);
      } catch (e) {
        // Release for the next tap. A key Stripe refuses (the seller's details
        // changed since the first try) must not be reused.
        const refused = e && (e.type === "StripeIdempotencyError" || e.code === "idempotency_error");
        await (refused ? lockRef.delete() : lockRef.set({at: 0, attempt: turn.attempt})).catch(() => {});
        throw e;
      }
      return db.runTransaction(async (tx) => {
        const u = await tx.get(userRef);
        const saved = u.exists && u.data().stripeAccountId;
        tx.delete(lockRef);
        if (saved) return {accountId: saved, created: false};
        tx.set(userRef, {stripeAccountId: account.id, stripeAccountCreatedAt: stamp}, {merge: true});
        return {accountId: account.id, created: true};
      });
    }

    if (now() >= deadline) {
      const e = new Error("payout-setup-busy");
      e.busy = true;
      throw e;
    }
    await wait(POLL_MS);
  }
}

module.exports = {getOrCreateConnectAccount, LOCK_MS, WAIT_MS};

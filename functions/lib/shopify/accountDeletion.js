"use strict";
// TeeBox account deleted -> Shopify disconnected (design 2.9, founder 2026-12-05).
//
// Two steps, so deleteUserAccount needs no Shopify secret and makes no
// Shopify call (those need the token key and, from 2027, the static egress IP):
//
//   1. queueAccountDeletion (called by deleteUserAccount, before its listings
//      step): every shop connected to (or last held by) the account is marked
//      disconnected at once (sync stops writing), and a
//      shopifyRevocations/{shop} job is written. Nothing else is read.
//   2. processRevocation (shopifyRevokeWorker trigger; shopifyReconcile
//      retries): with the shop's token, delete our webhook subscriptions and
//      uninstall the app (appUninstall revokes our access), then delete
//      everything TeeBox stored for the shop: tokens, connection, items,
//      links, events, imports, sync log, claims, OAuth states (the same set as
//      shop/redact). If Shopify can't be reached after MAX_ATTEMPTS, the local
//      data (tokens included) is deleted anyway and the job is marked gave_up
//      for the owner: TeeBox then holds nothing it could use.
//
// The TeeBox listings themselves are ended by deleteUserAccount. No payments,
// orders or listings are touched here.

const shopApi = require("./shopApi");
const {redactShop} = require("./service");

const MAX_ATTEMPTS = 6;
const LEASE_MS = 2 * 60 * 1000;
const RETRY_AFTER_MS = 10 * 60 * 1000;

/**
 * Step 1. @param {{db, now, serverNow}} deps
 * @return {Promise<string[]>} the shops queued
 */
async function queueAccountDeletion(deps, uid) {
  if (!uid || typeof uid !== "string") return [];
  const [a, b] = await Promise.all([
    deps.db.collection("shopifyConnections").where("uid", "==", uid).get(),
    deps.db.collection("shopifyConnections").where("previousUid", "==", uid).get(),
  ]);
  const shops = [...new Set([...a.docs, ...b.docs].map((d) => d.id))];
  for (const shop of shops) {
    const connRef = deps.db.doc(`shopifyConnections/${shop}`);
    await deps.db.runTransaction(async (tx) => {
      const s = await tx.get(connRef);
      if (!s.exists) return;
      const c = s.data();
      if (c.uid !== uid && c.previousUid !== uid) return;
      tx.update(connRef, {status: "disconnected", disconnectedAt: deps.serverNow(), updatedAt: deps.serverNow(),
        listingsOnDisconnect: "account_deleted", listingsPendingOffSale: false, recheckAll: false, claimHash: null, revokePending: true});
      tx.set(deps.db.doc(`shopifyRevocations/${shop}`), {shopDomain: shop, uid, reason: "account_deleted", status: "queued",
        attempts: 0, createdAtMs: deps.now(), createdAt: deps.serverNow()});
      tx.set(deps.db.collection("apiConsents").doc(), {event: "revoked", uid, partnerId: "shopify", partnerName: "Shopify",
        connectionId: shop, method: "account_deleted", at: deps.serverNow()});
    });
  }
  return shops;
}

async function lease(deps, ref, holder) {
  return deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) return null;
    const j = s.data();
    if (!["queued", "retry"].includes(j.status)) return null;
    if (j.lease && j.lease.holder !== holder && Number(j.lease.until) > deps.now()) return null;
    tx.update(ref, {lease: {holder, until: deps.now() + LEASE_MS}});
    return j;
  });
}

const code = (e) => String((e && e.code) || "shopify_error").slice(0, 60);

/**
 * Step 2. Safe to repeat. deps: the Shopify worker deps (db, fetch, keyring,
 * getAppSecret, now, serverNow, at, holder, log).
 * @return {Promise<"done"|"retry"|"gave_up"|"skipped">}
 */
async function processRevocation(deps, shop) {
  const ref = deps.db.doc(`shopifyRevocations/${shop}`);
  const job = await lease(deps, ref, deps.holder || "revoke");
  if (!job) return "skipped";
  const attempts = (Number(job.attempts) || 0) + 1;
  const out = {webhooksDeleted: 0, webhooksFailed: 0, uninstalled: false, errors: []};
  const sec = await deps.db.doc(`shopifySecrets/${shop}`).get();
  if (sec.exists) {
    try {
      const w = await shopApi.removeSubscriptions(deps, shop);
      out.webhooksDeleted = w.deleted; out.webhooksFailed = w.failed;
    } catch (e) { out.errors.push("webhooks:" + code(e)); }
    try {
      out.uninstalled = (await shopApi.uninstallApp(deps, shop)).ok;
      if (!out.uninstalled) out.errors.push("uninstall:refused");
    } catch (e) { out.errors.push("uninstall:" + code(e)); }
  }
  const revoked = !sec.exists || out.uninstalled; // no token left to revoke counts as revoked
  if (!revoked && attempts < MAX_ATTEMPTS) {
    await ref.update({status: "retry", attempts, lease: null, lastErrors: out.errors, nextAttemptAtMs: deps.now() + RETRY_AFTER_MS});
    return "retry";
  }
  const deletedDocs = await redactShop(deps, shop);
  // The job row stays as a small audit record without the account id.
  await ref.set({shopDomain: shop, reason: job.reason || "account_deleted", status: revoked ? "done" : "gave_up", attempts,
    uninstalled: out.uninstalled, hadToken: sec.exists, webhooksDeleted: out.webhooksDeleted, webhooksFailed: out.webhooksFailed,
    lastErrors: out.errors, deletedDocs, doneAtMs: deps.now(), lease: null, uid: null});
  return revoked ? "done" : "gave_up";
}

/** Reconcile sweep: jobs left in queued/retry. Bounded. */
async function retryRevocations(deps, max = 10) {
  const q = await deps.db.collection("shopifyRevocations").where("status", "in", ["queued", "retry"]).get();
  const due = q.docs.filter((d) => !(Number(d.data().nextAttemptAtMs) > deps.now())).slice(0, max);
  const out = [];
  for (const d of due) out.push(await processRevocation(deps, d.id));
  return out;
}

module.exports = {queueAccountDeletion, processRevocation, retryRevocations, MAX_ATTEMPTS};

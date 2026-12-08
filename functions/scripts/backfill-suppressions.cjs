#!/usr/bin/env node
"use strict";
// Backfill the bounce/complaint suppression list from Resend history (2026-12-07).
//
//   GCLOUD_PROJECT=teebox-market node scripts/backfill-suppressions.cjs <candidates.json>            # dry run (default)
//   GCLOUD_PROJECT=teebox-market node scripts/backfill-suppressions.cjs <candidates.json> --write    # write
//
// Until 2026-12-01 the Resend webhook recorded no bounce at all (see
// lib/bounceHandling.js). This applies the webhook's own rules to the bounces
// Resend still holds, writing exactly what the webhook writes:
//   - complaint                        -> suppress, reason "complaint"
//   - Permanent bounce                 -> suppress, reason "hard-bounce"
//   - Transient to a dead domain (DNS) -> suppress, reason "dead-domain-bounce"
//   - 3+ Transient inside 30 days      -> suppress, reason "repeated-soft-bounce"
//   - other Transient                  -> counted in emailBounces/{uid|addrKey}
//                                         (not suppressed), same doc as the webhook
// and the matching emailSends docs get status "bounced"/"complained".
//
// Excluded (never written): QA/test addresses and accounts (lib/testAccounts),
// the resend.dev test inbox, our own domain (teeboxmarket.com and its
// subdomains), accounts with the admin claim or a staff/admin flag, and any
// address that took a delivered/opened/clicked email after its last bounce.
//
// Idempotent: an address already on the list is left alone, emailSends only
// moves to a failure status (lib/bounceHandling.nextStatus), and a soft
// bounce already counted (same Resend email id) is not counted again.
//
// The candidates file holds addresses: keep it OUTSIDE the repo, mode 600.
// Format: JSON array of
//   {email, uid?, bounces: [{resendId, kind: "permanent"|"transient"|"complaint", atMs, bounceType?}]}
// Output prints counts and masked addresses only.

const fs = require("node:fs");
const path = require("node:path");

const B = require("../lib/bounceHandling");
const {isTestEmail, isTestUserDoc} = require("../lib/testAccounts");
const ED = require("../lib/emailDomain");

const SOURCE = "backfill-2026-12-07";
const OK_STATUSES = new Set(["delivered", "opened", "clicked"]);
const TEST_UID_RE = /^(mg_|qa_|pwbuyer_)/;
const OWN_DOMAIN_RE = /(^|\.)teeboxmarket\.com$/i;

/**
 * Why this candidate is excluded, or "" ; pure.
 * @param {{email: string, uid: (string|null)}} c
 * @param {{userDoc: (object|null), adminClaim: boolean, laterDelivered: number}} facts
 * @return {string}
 */
function exclusion(c, facts) {
  const email = B.normEmail(c.email);
  const domain = ED.domainOf(email);
  if (!email || !domain) return "no-address";
  if (isTestEmail(email) || isTestUserDoc(facts.userDoc) || TEST_UID_RE.test(c.uid || "")) return "qa-test";
  if (domain === "resend.dev") return "resend-test-inbox";
  if (OWN_DOMAIN_RE.test(domain)) return "own-domain";
  const u = facts.userDoc || {};
  if (facts.adminClaim || u.admin === true || u.isAdmin === true || u.staff === true || u.isStaff === true ||
      u.role === "admin" || u.role === "staff") return "staff-admin";
  if (facts.laterDelivered > 0) return "delivered-since";
  return "";
}

/**
 * What the webhook rules do with this address's bounces; pure.
 * @param {Array<{kind: string, atMs: number}>} bounces
 * @param {string} domainStatus lib/emailDomain status for the address
 * @param {number} nowMs
 * @return {{action: ("suppress"|"count"), reason: (string|null), category: string, softAtMs: number[]}}
 */
function decide(bounces, domainStatus, nowMs) {
  const list = Array.isArray(bounces) ? bounces : [];
  const has = (k) => list.some((b) => b.kind === k);
  const soft = list.filter((b) => b.kind === "transient").map((b) => Number(b.atMs)).filter(Number.isFinite).sort((a, b) => a - b);
  const inWindow = soft.filter((t) => nowMs - t < B.SOFT_WINDOW_MS);
  if (has("complaint")) return {action: "suppress", reason: "complaint", category: "complaint", softAtMs: inWindow};
  if (has("permanent")) return {action: "suppress", reason: "hard-bounce", category: "hard", softAtMs: inWindow};
  if (domainStatus === ED.UNDELIVERABLE) {
    return {action: "suppress", reason: "dead-domain-bounce", category: "soft", softAtMs: inWindow};
  }
  if (inWindow.length >= B.SOFT_LIMIT) {
    return {action: "suppress", reason: "repeated-soft-bounce", category: "soft", softAtMs: inWindow};
  }
  return {action: "count", reason: null, category: "soft", softAtMs: inWindow};
}

/** Address category for the report; pure. */
function addressCategory(email, domainStatus, bounces) {
  const d = ED.domainOf(email);
  if (domainStatus === ED.UNDELIVERABLE) return "typo-domain";
  if (["icloud.com", "me.com", "mac.com", "privaterelay.appleid.com"].includes(d)) return "icloud";
  if ((bounces || []).some((b) => b.kind === "permanent")) return "dead-mailbox";
  return "other";
}

function bump(o, k) {
  o[k] = (o[k] || 0) + 1;
}

async function main() {
  const argv = process.argv.slice(2);
  const file = argv.find((a) => !a.startsWith("--"));
  const write = argv.includes("--write");
  if (process.env.GCLOUD_PROJECT !== "teebox-market") {
    console.error("GCLOUD_PROJECT=teebox-market must be set (refusing to guess the project)");
    process.exit(2);
  }
  if (!file) {
    console.error("usage: GCLOUD_PROJECT=teebox-market node scripts/backfill-suppressions.cjs <candidates.json> [--write]");
    process.exit(2);
  }
  const abs = path.resolve(file);
  const repoRoot = path.resolve(__dirname, "..", "..");
  if (abs === repoRoot || abs.startsWith(repoRoot + path.sep)) {
    console.error("the candidates file holds addresses: keep it outside the repo");
    process.exit(2);
  }
  if ((fs.statSync(abs).mode & 0o077) !== 0) {
    console.error("the candidates file must be mode 600 (chmod 600 <file>)");
    process.exit(2);
  }
  const candidates = JSON.parse(fs.readFileSync(abs, "utf8"));
  if (!Array.isArray(candidates)) throw new Error("candidates file must be a JSON array");

  const admin = require("firebase-admin");
  admin.initializeApp({projectId: process.env.GCLOUD_PROJECT});
  const db = admin.firestore();
  const stamp = admin.firestore.FieldValue.serverTimestamp();
  const nowMs = Date.now();

  const excluded = {};
  const byCategory = {};
  const byAddress = {};
  const plan = [];
  let alreadySuppressed = 0;

  for (const raw of candidates) {
    const email = B.normEmail(raw.email);
    const bounces = Array.isArray(raw.bounces) ? raw.bounces : [];
    let uid = raw.uid || null;
    // uid from the logged send, else from Auth
    if (!uid) {
      for (const b of bounces) {
        const s = await db.collection("emailSends").where("resendId", "==", String(b.resendId)).limit(1).get();
        if (!s.empty && s.docs[0].data().uid) { uid = s.docs[0].data().uid; break; }
      }
    }
    let authUser = null;
    try {
      authUser = uid ? await admin.auth().getUser(uid) : await admin.auth().getUserByEmail(email);
      uid = uid || authUser.uid;
    } catch (_e) { /* no account */ }
    const userSnap = uid ? await db.collection("users").doc(uid).get() : null;
    const userDoc = userSnap && userSnap.exists ? userSnap.data() : null;
    const lastBounceAt = Math.max(0, ...bounces.map((b) => Number(b.atMs) || 0));
    const ids = new Set(bounces.map((b) => String(b.resendId)));
    let laterDelivered = 0;
    if (email) {
      const all = await db.collection("emailSends").where("to", "==", email).get();
      all.forEach((d) => {
        const v = d.data();
        const t = v.sentAt && v.sentAt.toMillis ? v.sentAt.toMillis() : 0;
        if (OK_STATUSES.has(v.status) && t > lastBounceAt && !ids.has(String(v.resendId))) laterDelivered++;
      });
    }
    const why = exclusion({email, uid}, {userDoc, adminClaim: !!(authUser && authUser.customClaims &&
      authUser.customClaims.admin === true), laterDelivered});
    if (why) { bump(excluded, why); continue; }

    const dom = await ED.checkEmailDomain(email);
    const d = decide(bounces, dom.status, nowMs);
    const key = B.addrKey(email);
    const existing = await db.collection("emailSuppressions").doc(key).get();
    if (d.action === "suppress" && existing.exists) { alreadySuppressed++; }
    bump(byCategory, d.reason || "soft-counted-only");
    bump(byAddress, addressCategory(email, dom.status, bounces));
    plan.push({email, uid, bounces, d, skipSuppress: existing.exists});
  }

  const toSuppress = plan.filter((p) => p.d.action === "suppress" && !p.skipSuppress);
  const toCount = plan.filter((p) => p.d.action === "count");
  console.log(`candidates: ${candidates.length}`);
  console.log(`excluded: ${JSON.stringify(excluded)}`);
  console.log(`kept: ${plan.length}  by rule: ${JSON.stringify(byCategory)}  by address: ${JSON.stringify(byAddress)}`);
  console.log(`already on the list (left alone): ${alreadySuppressed}`);
  console.log(`to suppress: ${toSuppress.length}  soft bounces to count only: ${toCount.length}`);
  for (const p of plan) {
    const verb = p.d.action === "suppress" ? (p.skipSuppress ? "already-suppressed" : "suppress") : "count";
    console.log(`  ${verb.padEnd(18)} ${ED.maskEmail(p.email).padEnd(28)} ${String(p.d.reason || "soft").padEnd(22)} ` +
      `bounces=${p.bounces.length} account=${p.uid ? "yes" : "no"}`);
  }

  if (!write) {
    console.log("dry run: nothing written (add --write)");
    return;
  }

  let sup = 0; let sends = 0; let counted = 0;
  for (const p of plan) {
    if (p.d.action === "suppress" && !p.skipSuppress) {
      const bt = (p.bounces.find((b) => b.bounceType) || {}).bounceType ||
        (p.d.reason === "hard-bounce" ? "Permanent" : p.d.reason === "complaint" ? null : "Transient");
      await B.suppress(db, stamp, {uid: p.uid, email: p.email, reason: p.d.reason, bounceType: bt, source: SOURCE});
      sup++;
    }
    if (p.d.action === "count") {
      const ref = db.collection("emailBounces").doc(p.uid || B.addrKey(p.email));
      const softIds = p.bounces.filter((b) => b.kind === "transient").map((b) => String(b.resendId));
      await db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        const prev = s.exists ? s.data() : {};
        const seen = new Set(Array.isArray(prev.softEmailIds) ? prev.softEmailIds : []);
        const fresh = p.bounces.filter((b) => b.kind === "transient" && !seen.has(String(b.resendId)));
        if (!fresh.length) return;
        const times = [...(Array.isArray(prev.softAtMs) ? prev.softAtMs : []), ...fresh.map((b) => Number(b.atMs))]
            .filter((t) => Number.isFinite(t) && nowMs - t < B.SOFT_WINDOW_MS).sort((a, b) => a - b).slice(-10);
        tx.set(ref, {uid: p.uid || null, softAtMs: times, softEmailIds: [...seen, ...softIds].slice(-10),
          lastBounceType: "Transient", updatedAt: stamp}, {merge: true});
        counted++;
      });
    }
    for (const b of p.bounces) {
      const s = await db.collection("emailSends").where("resendId", "==", String(b.resendId)).limit(1).get();
      if (s.empty) continue;
      const status = b.kind === "complaint" ? "complained" : "bounced";
      const next = B.nextStatus(s.docs[0].data().status, status);
      if (!next) continue;
      await s.docs[0].ref.set(status === "bounced" ?
        {status: next, bounceType: b.bounceType || (b.kind === "permanent" ? "Permanent" : "Transient"),
          bounceKind: b.kind === "permanent" ? "hard" : "soft", bouncedAt: stamp} :
        {status: next, complainedAt: stamp}, {merge: true});
      sends++;
    }
  }
  console.log(`written: suppressions ${sup}, soft-bounce counters ${counted}, emailSends updated ${sends}`);
}

module.exports = {exclusion, decide, addressCategory};

if (require.main === module) {
  main().catch((e) => { console.error("ERR", e.message); process.exit(1); });
}

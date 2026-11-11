#!/usr/bin/env node
// Bulk restore of expired listings — the ONLY sanctioned way to do one.
//
//   cd ~/dev/teebox && NODE_PATH=functions/node_modules node scripts/restore-expired-listings.cjs
//       → dry run: every expired listing, its seller, and the guard verdict.
//   ... --apply --ids=ID1,ID2   → restores ONLY those ids, after the founder
//                                 has reviewed the dry-run list.
//
// Every listing passes functions/lib/listingRestoreGuard.js first: banned or
// suspended sellers, taken-down listings (status removed / removedReason)
// and doNotRestore listings are refused even when named in --ids. Restored
// listings get 6 months and a moderationLog entry.
// (2026-11-11: a scam listing hidden by expiry was bulk-restored by mistake.)
"use strict";
const admin = require("firebase-admin");
const {restoreBlockReason} = require("../functions/lib/listingRestoreGuard");

admin.initializeApp({projectId: "teebox-market"});
const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const idsArg = (args.find((a) => a.startsWith("--ids=")) || "").slice(6);
const IDS = new Set(idsArg.split(",").map((s) => s.trim()).filter(Boolean));
const DAY = 86400000;

(async () => {
  if (APPLY && !IDS.size) {
    console.error("--apply needs --ids=… (the ids reviewed from the dry run).");
    process.exit(2);
  }
  const db = admin.firestore();
  const FV = admin.firestore.FieldValue;
  const snap = await db.collection("listings").where("status", "==", "expired").get();
  const sellers = {};
  let restored = 0;
  for (const d of snap.docs) {
    const x = d.data();
    if (!(x.sellerId in sellers)) {
      const u = await db.collection("users").doc(x.sellerId).get();
      sellers[x.sellerId] = u.exists ? u.data() : null;
    }
    const why = restoreBlockReason(x, sellers[x.sellerId], Date.now());
    const pick = IDS.has(d.id);
    console.log([d.id, (x.title || "").slice(0, 50), x.sellerId,
      why ? "BLOCKED: " + why : "ok", pick ? "(selected)" : ""].join(" | "));
    if (!APPLY || !pick || why) continue;
    const batch = db.batch();
    batch.update(d.ref, {
      status: "active",
      expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() + 182 * DAY),
      restoredAt: FV.serverTimestamp(),
    });
    batch.set(db.collection("moderationLog").doc(), {
      kind: "admin-restore-expired", listingId: d.id, sellerId: x.sellerId || null,
      previousStatus: "expired", by: "scripts/restore-expired-listings.cjs", at: FV.serverTimestamp(),
    });
    await batch.commit();
    restored++;
  }
  console.log(APPLY ? `restored ${restored}` : "(dry run — nothing changed)");
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

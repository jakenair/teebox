#!/usr/bin/env node
// Marks every listing that belongs to a test account with isTestListing:true,
// so the web feed (which can only see the listing) leaves it out.
//
//   node scripts/stamp-test-listings.cjs --project teebox-market          report only
//   node scripts/stamp-test-listings.cjs --project teebox-market --apply  write the stamps
//
// Safe to run again: stamped listings are skipped. Prints ids only.
"use strict";
const admin = require("firebase-admin");
const ta = require("../lib/testAccounts");

async function run({db, auth, apply, log}) {
  const uids = await ta.loadTestUids({db, auth});
  const todo = [];
  for (const uid of uids) {
    const snap = await db.collection("listings").where("sellerId", "==", uid).get();
    snap.docs.forEach((d) => { if ((d.data() || {}).isTestListing !== true) todo.push({id: d.id, sellerId: uid, status: d.data().status}); });
  }
  for (const t of todo) {
    log(`${apply ? "stamped" : "would stamp"} ${t.id} (seller ${t.sellerId}, ${t.status})`);
    if (apply) await db.collection("listings").doc(t.id).update({isTestListing: true});
  }
  return {testSellers: uids.size, listings: todo.length, applied: !!apply};
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--project");
  const projectId = i >= 0 ? args[i + 1] : "";
  if (!projectId) { console.error("--project is required"); process.exit(2); }
  admin.initializeApp({projectId});
  run({db: admin.firestore(), auth: admin.auth(), apply: args.includes("--apply"), log: console.log})
      .then((r) => { console.log(JSON.stringify(r)); process.exit(0); }, (e) => { console.error(e.message); process.exit(1); });
}
module.exports = {run};

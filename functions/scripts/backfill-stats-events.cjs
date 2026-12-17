#!/usr/bin/env node
"use strict";
// One-off (2026-12-17): add-to-carts, checkout starts and payment details that
// Meta accepted before statsEvents existed, read back from capiRelay's logs
// (kept 30 days). Same document ids as the live recorder, so nothing can be
// counted twice. Web only. The logs don't say who it was, so internal is null.
//
//   node scripts/backfill-stats-events.cjs            # dry run
//   node scripts/backfill-stats-events.cjs --apply
const {execFileSync} = require("node:child_process");
const admin = require("firebase-admin");
const SE = require("../lib/statsEvents");
const PROJECT = "teebox-market";
admin.initializeApp({projectId: PROJECT});
(async () => {
  const names = Object.keys(SE.TYPES).map((x) => `"${x}"`).join(" OR ");
  const logs = JSON.parse(execFileSync("gcloud", ["logging", "read",
    `resource.type="cloud_run_revision" AND resource.labels.service_name="capirelay" AND jsonPayload.message="capiRelay: sent" AND jsonPayload.eventName=(${names})`,
    `--project=${PROJECT}`, "--freshness=30d", "--limit=5000", "--format=json"], {encoding: "utf8", maxBuffer: 1 << 28}));
  const db = admin.firestore();
  const tally = {}; const bump = (k) => { tally[k] = (tally[k] || 0) + 1; };
  for (const l of logs) {
    const {eventName, eventId} = l.jsonPayload;
    // atc_<listing>_<time>, ic_<listing>_<time>; api_<payment id> → the payment's order, if it became one
    const m = /^(?:atc|ic)_(.+)_[a-z0-9]+$/.exec(eventId);
    let listingId = m && m[1];
    if (!listingId && /^api_/.test(eventId)) {
      const o = await db.doc("orders/" + eventId.slice(4).replace(/\//g, "")).get();
      listingId = o.exists ? o.data().listingId : "unknown";
    }
    const b = SE.build({name: eventName, eventId, listingId, platform: "web", guest: false, internal: null, source: "logs"});
    if (!b) { bump("skipped"); continue; }
    delete b.doc.guest; // not in the logs
    if (process.argv.includes("--apply")) {
      try { await db.collection(SE.COLLECTION).doc(b.id).create({...b.doc, at: admin.firestore.Timestamp.fromDate(new Date(l.timestamp))}); } catch (e) { if (e.code !== 6) throw e; bump("already there"); continue; }
    }
    bump(b.doc.type + (listingId === "unknown" ? " (listing unknown)" : ""));
  }
  console.log(process.argv.includes("--apply") ? "written:" : "dry run, would write:", JSON.stringify(tally));
})().then(() => process.exit(0)).catch((e) => { console.error("FAILED:", e.message); process.exit(1); });

#!/usr/bin/env node
"use strict";
// The one list of who sees the Admin section (/admin/stats), 2026-12-17.
// Each address below gets the custom claim teamStats:true; any other claims on
// the account are kept. The claim lives on the account, server-side: nobody can
// give it to themselves, and it grants nothing but this section.
//
//   node scripts/set-stats-claim.cjs --project teebox-market --list <file>          # dry run
//   node scripts/set-stats-claim.cjs --project teebox-market --list <file> --apply
//   node scripts/set-stats-claim.cjs --project teebox-market --apply --remove <email>
const admin = require("firebase-admin");
// Two accounts each for Jake and Dylan, 2026-12-17. Nobody else.
// The addresses live outside the repo (it is public): one per line in the file
// named by --list.
const fs = require("fs");
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i < 0 ? "" : argv[i + 1] || ""; };
const project = opt("--project");
const TEAM = opt("--list") ? fs.readFileSync(opt("--list"), "utf8").split(/\s+/).filter(Boolean) : [];
if (!opt("--remove") && !TEAM.length) { console.error("--list <file> is required"); process.exit(2); }
if (!project) { console.error("--project <id> is required"); process.exit(2); }
admin.initializeApp({projectId: project});

(async () => {
  const gone = opt("--remove");
  for (const email of gone ? [gone] : TEAM) {
    const u = await admin.auth().getUserByEmail(email);
    if (!gone && (!u.emailVerified || u.disabled)) throw new Error(`${email}: not a verified, active account`);
    const claims = {...(u.customClaims || {})};
    console.log(`${email}: has it now: ${claims.teamStats === true}, other claims: ${Object.keys(claims).filter((k) => k !== "teamStats").join(", ") || "none"}`);
    if (!argv.includes("--apply")) continue;
    if (gone) delete claims.teamStats; else claims.teamStats = true;
    await admin.auth().setCustomUserClaims(u.uid, claims);
    console.log(`  after: ${((await admin.auth().getUser(u.uid)).customClaims || {}).teamStats === true}`);
  }
  if (!argv.includes("--apply")) console.log("dry run: nothing changed (add --apply)");
})().then(() => process.exit(0)).catch((e) => { console.error("FAILED:", e.message); process.exit(1); });

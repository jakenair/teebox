#!/usr/bin/env node
"use strict";
// Narrow team claims, 2026-12-28. Each grants one tool and nothing else:
//   shopsEditor  /admin/featured-shops (logos and the Featured Shops list)
//   bulkAdmin    /admin/bulk-upload    (upload a shop's spreadsheet, hidden; publish it)
// Other claims on the account are kept. The address is given on the command
// line and is never stored in the repo.
//
//   node scripts/set-team-claim.cjs --project teebox-market --claim shopsEditor --email <address>           # dry run
//   node scripts/set-team-claim.cjs --project teebox-market --claim shopsEditor --email <address> --apply
//   node scripts/set-team-claim.cjs --project teebox-market --claim shopsEditor --email <address> --apply --remove
const admin = require("firebase-admin");
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i < 0 ? "" : argv[i + 1] || ""; };
const CLAIMS = ["shopsEditor", "bulkAdmin"];
const project = opt("--project"), claim = opt("--claim"), email = opt("--email");
if (!project || !email || !CLAIMS.includes(claim)) { console.error(`usage: --project <id> --claim <${CLAIMS.join("|")}> --email <address> [--apply] [--remove]`); process.exit(2); }
admin.initializeApp({projectId: project});

(async () => {
  const u = await admin.auth().getUserByEmail(email);
  const remove = argv.includes("--remove");
  if (!remove && (!u.emailVerified || u.disabled)) throw new Error("not a verified, active account");
  const claims = {...(u.customClaims || {})};
  console.log(`${claim}: has it now: ${claims[claim] === true}; other claims: ${Object.keys(claims).filter((k) => k !== claim).join(", ") || "none"}`);
  if (!argv.includes("--apply")) { console.log("dry run: nothing changed (add --apply)"); return; }
  if (remove) delete claims[claim]; else claims[claim] = true;
  await admin.auth().setCustomUserClaims(u.uid, claims);
  console.log(`after: ${((await admin.auth().getUser(u.uid)).customClaims || {})[claim] === true} (they sign out and in again to pick it up)`);
})().then(() => process.exit(0)).catch((e) => { console.error("FAILED:", e.message); process.exit(1); });

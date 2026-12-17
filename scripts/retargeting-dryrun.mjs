#!/usr/bin/env node
// scripts/retargeting-dryrun.mjs
// ───────────────────────────────────────────────────────────────────────
// READ-ONLY: how many users each retargeting flow (A day-2, A day-7, B, C)
// would email TODAY, after consent, the 3-day global marketing cap, test /
// internal exclusions and the sent markers. Counts only: no uids, no
// addresses, no listing titles. Never writes Firestore, never sends email.
//
// Same code path as the scheduler: functions/lib/retargetingData.js loads,
// functions/lib/retargetingCore.js plans, lib/email.js evaluatePreflight gates.
//
//   node scripts/retargeting-dryrun.mjs
//   node scripts/retargeting-dryrun.mjs --at 2026-11-11T16:30:00Z   # simulate a run time
//
// Auth: firebase-admin default credentials (gcloud ADC), projectId teebox-market.

import {createRequire} from 'module';
import {argv} from 'process';

const require = createRequire(import.meta.url);
const admin = require('../functions/node_modules/firebase-admin');
const core = require('../functions/lib/retargetingCore.js');
const {loadRetargetingInputs} = require('../functions/lib/retargetingData.js');
const {evaluatePreflight, MARKETING_CATEGORIES} = require('../functions/lib/email.js');

admin.initializeApp({projectId: 'teebox-market'});

const atIdx = argv.indexOf('--at');
const nowMs = atIdx >= 0 ? Date.parse(argv[atIdx + 1]) : Date.now();
if (!Number.isFinite(nowMs)) throw new Error('bad --at');

const inputs = await loadRetargetingInputs({
  db: admin.firestore(), auth: admin.auth(), nowMs, marketingCategories: MARKETING_CATEGORIES,
});
const {stats} = core.planRetargeting({...inputs, preflight: evaluatePreflight});

let startsInWindow = 0;
inputs.starts.forEach((s) => { if (core.inWindow(nowMs - s.startedMs, core.WINDOWS.B)) startsInWindow += 1; });
let interactorsInWindow = 0;
inputs.interactions.forEach((arr) => {
  if (arr.some((i) => core.inWindow(nowMs - i.atMs, core.WINDOWS.C))) interactorsInWindow += 1;
});
let capped = 0;
inputs.lastMarketingMs.forEach((ms) => { if (core.capBlocked(ms, nowMs)) capped += 1; });

const S = core.STEPS;
console.log(`Retargeting dry run @ ${new Date(nowMs).toISOString()} (kill switch ${core.ENABLE_ENV}; this script never sends)`);
console.log('');
console.log('Audience base');
console.log(`  users with marketingConsent.granted        ${stats.scanned}`);
console.log(`  excluded (test/internal/inactive/no email) ${Object.values(stats.excluded).reduce((a, b) => a + b, 0)}  ${JSON.stringify(stats.excluded)}`);
console.log(`  blocked by preflight (prefs/suppression)   ${Object.values(stats.consent).reduce((a, b) => a + b, 0)}  ${JSON.stringify(stats.consent)}`);
console.log(`  consenting users inside the 3-day cap      ${capped}`);
console.log('');
console.log('Signals');
console.log(`  B: consenting users with a start 24-72h ago        ${startsInWindow}`);
console.log(`  C: consenting users with a view/like 24-72h ago    ${interactorsInWindow}`);
console.log(`  A7: new non-test listings, last 7 days             ${inputs.newListingsCount}${inputs.newListingsCount < core.MIN_NEW_LISTINGS_TO_PRINT ? ' (below 5: count-free sentence)' : ''}`);
console.log('');
console.log('Eligible before cap/markers / WOULD SEND today');
console.log(`  A day-2  (${S.A2})   ${stats.candidates[S.A2]} / ${stats.sends[S.A2]}`);
console.log(`  A day-7  (${S.A7})   ${stats.candidates[S.A7]} / ${stats.sends[S.A7]}`);
console.log(`  B        (${S.B})  ${stats.candidates[S.B]} / ${stats.sends[S.B]}`);
console.log(`  C        (${S.C})   ${stats.candidates[S.C]} / ${stats.sends[S.C]}   (of which C-sold: ${stats.cSold})`);
console.log(`  skipped: already sent ${stats.alreadySent}, 3-day cap ${stats.capBlocked}`);
console.log(`  TOTAL would send: ${Object.values(stats.sends).reduce((a, b) => a + b, 0)}`);
process.exit(0);

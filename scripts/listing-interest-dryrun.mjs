#!/usr/bin/env node
// scripts/listing-interest-dryrun.mjs
// ───────────────────────────────────────────────────────────────────────
// READ-ONLY report of exactly which watcher emails the listing-interest
// producers WOULD send for a given Chicago day, so the founder can approve
// before LISTING_INTEREST_EMAILS_ENABLED is flipped to "true". Never writes
// Firestore, never sends email or push. Recipient uids are redacted to their
// first 6 chars.
//
// Every decision comes from functions/lib/listingInterestCore.js (the same
// code the Cloud Functions run); the email gate mirrors lib/email.js
// preflightAllowed (suppression, marketing consent, pause, per-category pref).
//
//   node scripts/listing-interest-dryrun.mjs                 # today (Chicago)
//   node scripts/listing-interest-dryrun.mjs --day 2026-11-06
//   node scripts/listing-interest-dryrun.mjs --since-days 7  # treat the last 7
//        days of new likes as if they happened today (a preview of volume)
//   node scripts/listing-interest-dryrun.mjs --drop <listingId> <newAsk>
//        # who a hypothetical price drop on one listing would notify
//
// Heating-up emails also apply the audience rule (marketing opt-in AND active
// within core.ACTIVITY_AUDIENCE_DAYS by Firebase Auth lastRefreshTime /
// lastSignInTime). The report ends with how many accounts qualify today.
//
// Auth: firebase-admin default credentials (gcloud ADC), projectId teebox-market.

import {createRequire} from 'module';
import {argv} from 'process';

const require = createRequire(import.meta.url);
const admin = require('../functions/node_modules/firebase-admin');
const core = require('../functions/lib/listingInterestCore.js');

admin.initializeApp({projectId: 'teebox-market'});
const db = admin.firestore();

function arg(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
}
const DAY = arg('--day') || core.chicagoDayKey(new Date());
const SINCE_DAYS = Number(arg('--since-days') || 0);
const DROP_ID = arg('--drop');
const DROP_ASK = DROP_ID ? Number(argv[argv.indexOf('--drop') + 2]) : null;

const r6 = (uid) => String(uid).slice(0, 6);
const trunc = (s, n = 44) => (String(s || '').length > n ? String(s).slice(0, n - 1) + '…' : String(s || ''));

// ── Read caches ──────────────────────────────────────────────────────────
const listingCache = new Map();
async function getListing(id) {
  if (!listingCache.has(id)) {
    const s = await db.collection('listings').doc(id).get();
    listingCache.set(id, s.exists ? s.data() : null);
  }
  return listingCache.get(id);
}
const gateCache = new Map();
// Mirror of lib/email.js preflightAllowed for a marketing category, plus
// the Auth email lookup (users/{uid} has no email on real accounts).
async function emailGate(uid, category) {
  const k = uid + '|' + category;
  if (gateCache.has(k)) return gateCache.get(k);
  let out = 'email';
  const [sup, user] = await Promise.all([
    db.collection('emailSuppressions').doc(uid).get(),
    db.collection('users').doc(uid).get(),
  ]);
  const d = user.exists ? user.data() : {};
  const paused = d.marketingPausedUntil;
  const pausedMs = paused && typeof paused.toMillis === 'function' ? paused.toMillis() : 0;
  if (sup.exists) out = 'in-app only (suppressed)';
  else if (d.emailSuppressed === true) out = 'in-app only (user-suppressed)';
  else if (!d.marketingConsent || d.marketingConsent.granted !== true) out = 'in-app only (no marketing consent)';
  else if (pausedMs > Date.now()) out = 'in-app only (marketing paused)';
  else if ((d.emailPrefs || {})[category] === false) out = `in-app only (opted out of ${category})`;
  else {
    let u = null;
    try {
      u = await admin.auth().getUser(uid);
    } catch (_e) {
      out = 'in-app only (no auth user)';
    }
    if (u && !u.email) out = 'in-app only (no email on account)';
    else if (u && category === 'listingActivity') {
      const aud = core.activityAudienceDecision({authUser: u, userDoc: d, nowMs: Date.now()});
      if (!aud.allowed) out = `in-app only (audience: ${aud.why})`;
    }
  }
  gateCache.set(k, out);
  return out;
}

// ── Heating up ───────────────────────────────────────────────────────────
// Caps are simulated in memory on top of what's already in prod, in event
// order, exactly as claimHeatCaps would apply them.
const claimedPairs = new Map(); // `${listingId}|${uid}` -> ms
const claimedDays = new Set(); // `${uid}|${day}`
async function capCheck(listingId, uid, nowMs) {
  const pk = `${listingId}|${uid}`;
  const dk = `${uid}|${DAY}`;
  let pairLast = claimedPairs.get(pk) || 0;
  let dayClaimed = claimedDays.has(dk);
  if (!pairLast) {
    const s = await db.collection('listingInterestCaps').doc(core.capPairId(listingId, uid)).get();
    if (s.exists) pairLast = Number(s.data().at) || 0;
  }
  if (!dayClaimed) {
    const s = await db.collection('listingInterestCaps').doc(core.capDayId(uid, DAY)).get();
    dayClaimed = s.exists;
  }
  const d = core.capDecision({pairLastAtMs: pairLast, dayClaimed, nowMs});
  if (d.allowed) { claimedPairs.set(pk, nowMs); claimedDays.add(dk); }
  return d;
}

async function heatingUp() {
  const events = [];
  // (a) new likes on DAY (or the last N days with --since-days)
  const allW = await db.collectionGroup('watchers').get();
  const days = new Set([DAY]);
  if (SINCE_DAYS > 0) {
    for (let i = 0; i < SINCE_DAYS; i++) days.add(core.chicagoDayKey(new Date(Date.now() - i * 86400000)));
  }
  for (const w of allW.docs) {
    const at = w.get('addedAt');
    const ms = at && typeof at.toMillis === 'function' ? at.toMillis() : 0;
    if (!ms || !days.has(core.chicagoDayKey(new Date(ms)))) continue;
    events.push({listingId: w.ref.parent.parent.id, reason: 'watcher', triggerUid: w.id, atMs: ms});
  }
  // (b) listings whose distinct viewers on DAY reached the threshold
  const vd = await db.collectionGroup('viewDays').get();
  let viewDocsToday = 0;
  for (const v of vd.docs) {
    if (v.id !== DAY) continue;
    viewDocsToday += 1;
    if ((Number(v.get('count')) || 0) >= core.HEAT_VIEWS_THRESHOLD) {
      events.push({listingId: v.ref.parent.parent.id, reason: 'views', triggerUid: null, atMs: Date.now()});
    }
  }
  events.sort((a, b) => a.atMs - b.atMs);

  console.log(`\n== HEATING UP (${DAY}${SINCE_DAYS ? `, likes from last ${SINCE_DAYS} days` : ''}) ==`);
  console.log(`signals: ${events.filter((e) => e.reason === 'watcher').length} new like(s), ` +
    `${events.filter((e) => e.reason === 'views').length} views-threshold crossing(s) ` +
    `(${viewDocsToday} listing(s) have view data for ${DAY}; threshold ${core.HEAT_VIEWS_THRESHOLD})`);
  let emails = 0;
  let inApps = 0;
  for (const e of events) {
    const listing = await getListing(e.listingId);
    const watcherUids = listing ? await core.listWatcherUids(db, e.listingId) : [];
    const views = listing ? await core.viewsToday(db, e.listingId, DAY) : 0;
    const dec = core.heatSignalDecision({reason: e.reason, listing, watcherCount: watcherUids.length, viewsToday: views});
    const label = `[${e.reason}${e.triggerUid ? ' by ' + r6(e.triggerUid) : ''}] "${trunc(listing && listing.title)}" ` +
      `(${watcherUids.length} watching, ${views} views today)`;
    if (!dec.fire) { console.log(`  - ${label}: no send (${dec.why})`); continue; }
    const recips = core.selectHeatRecipients({watcherUids, sellerId: listing.sellerId, triggerUid: e.triggerUid});
    const counts = core.heatDisplayCounts({watcherCount: watcherUids.length, viewsToday: views});
    if (!recips.length) { console.log(`  - ${label}: no other watchers`); continue; }
    console.log(`  - ${label}`);
    for (const uid of recips) {
      const cap = await capCheck(e.listingId, uid, e.atMs);
      if (!cap.allowed) { console.log(`      ${r6(uid)}  skip (${cap.why})`); continue; }
      const how = await emailGate(uid, 'listingActivity');
      inApps += 1;
      if (how === 'email') emails += 1;
      console.log(`      ${r6(uid)}  WOULD ${how === 'email' ? 'EMAIL + in-app' : how}` +
        `  | shows: ${counts.watchers ? counts.watchers + ' golfers are watching' : '-'}` +
        `${counts.views ? ', ' + counts.views + ' views today' : ''}`);
    }
  }
  console.log(`heating-up total: ${emails} email(s), ${inApps} in-app notification(s)`);
}

// ── Price drop ───────────────────────────────────────────────────────────
async function priceDrop() {
  console.log('\n== PRICE DROP ==');
  if (DROP_ID) {
    const l = await getListing(DROP_ID);
    if (!l) { console.log(`  listing ${DROP_ID} not found`); return; }
    const d = core.priceDropDecision(l, {...l, ask: DROP_ASK});
    console.log(`hypothetical: "${trunc(l.title)}" $${l.ask} -> $${DROP_ASK}: ` +
      (d.fire ? `fires (${d.percentDropped}% drop)` : `no send (${d.why})`));
    if (!d.fire) return;
    const recips = core.selectPriceDropRecipients({watcherUids: await core.listWatcherUids(db, DROP_ID), sellerId: l.sellerId});
    let emails = 0;
    for (const uid of recips) {
      const dupe = await db.collection('priceDropEvents').doc(core.priceDropEventId(DROP_ID, uid, d.newPriceCents)).get();
      if (dupe.exists) { console.log(`      ${r6(uid)}  skip (already notified at this price)`); continue; }
      const how = await emailGate(uid, 'priceDrops');
      if (how === 'email') emails += 1;
      console.log(`      ${r6(uid)}  WOULD ${how === 'email' ? 'EMAIL + in-app' : how}`);
    }
    console.log(`price-drop total: ${emails} email(s), ${recips.length} in-app`);
    return;
  }
  // The producer is an onUpdate trigger: it only fires on a live price edit,
  // and nothing in prod logs past edits. So "today" can't be replayed; show
  // the audience instead, plus likes whose price has already fallen >= 5%
  // since the like (informational — NOT sent; the trigger is forward-only).
  const active = await db.collection('listings').where('status', '==', 'active').get();
  let audience = 0;
  const belowSince = [];
  for (const ldoc of active.docs) {
    const l = ldoc.data();
    listingCache.set(ldoc.id, l);
    const ws = await ldoc.ref.collection('watchers').get();
    const recips = core.selectPriceDropRecipients({watcherUids: ws.docs.map((w) => w.id), sellerId: l.sellerId});
    audience += recips.length;
    for (const w of ws.docs) {
      if (w.id === l.sellerId) continue;
      const was = Number(w.get('priceWhenAdded') || 0);
      const now = Number(l.ask || 0);
      if (was > 0 && now > 0 && (was - now) / was >= core.PRICE_DROP_MIN_FRAC) {
        belowSince.push(`      ${r6(w.id)}  "${trunc(l.title)}" liked at $${was}, now $${now}`);
      }
    }
  }
  console.log(`no price edits are replayable; would fire only on a future >= ${core.PRICE_DROP_MIN_FRAC * 100}% cut.`);
  console.log(`audience: ${audience} (watcher, active listing) pair(s) across ${active.size} active listings`);
  console.log(`already cheaper than when liked (NOT sent, info only): ${belowSince.length}`);
  belowSince.forEach((s) => console.log(s));
  console.log('try: --drop <listingId> <newAsk> to see one hypothetical drop');
}

// ── Heating-up email audience size ───────────────────────────────────────
// Every Auth account (read-only listUsers) x users/{uid}: how many pass
// core.activityAudienceDecision today, plus a histogram of why the rest fail.
async function audienceCount() {
  console.log(`\n== HEATING-UP EMAIL AUDIENCE (marketing opt-in AND active <= ${core.ACTIVITY_AUDIENCE_DAYS}d) ==`);
  const nowMs = Date.now();
  const reasons = {};
  let total = 0;
  let qualify = 0;
  let token;
  do {
    const page = await admin.auth().listUsers(1000, token);
    token = page.pageToken;
    const refs = page.users.map((u) => db.collection('users').doc(u.uid));
    const snaps = refs.length ? await db.getAll(...refs) : [];
    page.users.forEach((u, i) => {
      total += 1;
      let why;
      if (!u.email) why = 'no-email';
      else {
        const aud = core.activityAudienceDecision({
          authUser: u, userDoc: snaps[i].exists ? snaps[i].data() : null, nowMs,
        });
        why = aud.allowed ? 'qualifies' : aud.why;
      }
      reasons[why] = (reasons[why] || 0) + 1;
      if (why === 'qualifies') qualify += 1;
    });
  } while (token);
  console.log(`auth accounts scanned: ${total}`);
  console.log(`qualify for the heating-up email: ${qualify}`);
  for (const [k, n] of Object.entries(reasons).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${n}`);
  console.log('(suppression / marketing pause are re-checked by sendEmail at send time and not subtracted here)');
}

console.log(`listing-interest dry run — READ ONLY — Chicago day ${DAY}`);
console.log(`kill switch in this shell: ${core.ENABLE_ENV}=${process.env[core.ENABLE_ENV] || '(unset)'} ` +
  '(the deployed value is set on the functions, not here)');
await heatingUp();
await priceDrop();
await audienceCount();
process.exit(0);

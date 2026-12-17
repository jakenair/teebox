// functions/lib/retargetingData.js — READ-ONLY loader for the retargeting
// flows. Gathers everything lib/retargetingCore.planRetargeting needs from
// Firestore + Firebase Auth. Never writes. Shared by the scheduler
// (functions/retargetingEmails.js) and scripts/retargeting-dryrun.mjs so the
// dry-run counts are exactly what the scheduler would act on.
//
// Reads per run (TeeBox scale: ~100 consenting users, ~40 active listings):
//   users where marketingConsent.granted == true   (the whole audience base:
//                                                   every flow needs consent)
//   Auth getUsers (100/batch)                      email, creationTime, name
//   emailSuppressions ids, test-account uids
//   retargetingSends + marketingEmailCaps getAll   sent markers, cap docs
//   emailSends status=="sent" && sentAt >= now-3d  (existing composite index)
//   listings where sellerId == uid                 one query per candidate
//   listingStarts / aiDraftLogs since now-72h      Flow B signals
//   listingViews lastViewedAt in [now-72h, now-24h) Flow C signal (+ watchlist)
//   listings status == "active"; createdAt >= now-7d
//   orders where buyerId == uid (C candidates only)

"use strict";

const core = require("./retargetingCore");

const USER_PAGE = 300;
const MAX_USERS = 5000;

async function pMapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({length: Math.min(limit, items.length)}, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/**
 * @param {{db:object, auth:object, nowMs:number, marketingCategories:Set<string>,
 *   logger?:object}} a
 */
async function loadRetargetingInputs({db, auth, nowMs, marketingCategories, logger}) {
  const warn = (m, e) => logger && logger.warn && logger.warn(m, e && e.message);

  // ── Audience base: marketing-consenting users ──
  const userDocs = [];
  let last = null;
  while (userDocs.length < MAX_USERS) {
    let q = db.collection("users").where("marketingConsent.granted", "==", true)
        .orderBy("__name__").limit(USER_PAGE);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) break;
    snap.docs.forEach((d) => userDocs.push(d));
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < USER_PAGE) break;
  }
  const uids = userDocs.map((d) => d.id);

  // ── Auth: canonical email + signup time (users docs carry no email) ──
  const authByUid = new Map();
  for (const ids of chunk(uids, 100)) {
    try {
      const r = await auth.getUsers(ids.map((uid) => ({uid})));
      for (const u of r.users) authByUid.set(u.uid, u);
    } catch (e) { warn("retargeting: auth.getUsers failed", e); }
  }
  const users = userDocs.map((d) => {
    const doc = d.data() || {};
    const a = authByUid.get(d.id) || null;
    const authCreated = a && a.metadata && Date.parse(a.metadata.creationTime);
    return {
      uid: d.id,
      email: (a && a.email) || null,
      displayName: (a && a.displayName) || doc.displayName || null,
      authDisabled: !!(a && a.disabled),
      signupMs: Number.isFinite(authCreated) && authCreated > 0 ?
        authCreated : core.toMs(doc.createdAt),
      doc,
    };
  });

  // ── Suppressions + test accounts ──
  const suppressedUids = new Set();
  try {
    (await db.collection("emailSuppressions").select().get())
        .docs.forEach((d) => suppressedUids.add(d.id));
  } catch (e) { warn("retargeting: suppression read failed", e); }
  const testSellerUids = new Set();
  for (const f of ["isTestAccount", "isSmokeTestUser"]) {
    try {
      (await db.collection("users").where(f, "==", true).select().get())
          .docs.forEach((d) => testSellerUids.add(d.id));
    } catch (e) { warn("retargeting: test-account read failed", e); }
  }

  // ── Sent markers + per-user cap docs ──
  const sentMarkers = new Set();
  const lastMarketingMs = new Map();
  const steps = Object.values(core.STEPS);
  const markerRefs = [];
  uids.forEach((uid) => steps.forEach((s) =>
    markerRefs.push(db.collection("retargetingSends").doc(core.markerId(uid, s)))));
  for (const refs of chunk(markerRefs, 300)) {
    if (!refs.length) continue;
    (await db.getAll(...refs)).forEach((s) => { if (s.exists) sentMarkers.add(s.id); });
  }
  for (const ids of chunk(uids, 300)) {
    if (!ids.length) continue;
    const snaps = await db.getAll(...ids.map((u) => db.collection("marketingEmailCaps").doc(u)));
    snaps.forEach((s) => {
      if (s.exists) {
        const ms = core.toMs(s.get("lastSentAt"));
        if (ms) lastMarketingMs.set(s.id, ms);
      }
    });
  }
  // Every marketing send in the last 3 days, any category (emailSends is the
  // log sendEmail writes for every send; index status ASC + sentAt ASC).
  try {
    const since = new Date(nowMs - core.MARKETING_CAP_MS);
    const snap = await db.collection("emailSends").where("status", "==", "sent")
        .where("sentAt", ">=", since).select("uid", "category", "sentAt").get();
    snap.docs.forEach((d) => {
      const x = d.data();
      if (!x.uid || !marketingCategories.has(x.category)) return;
      const ms = core.toMs(x.sentAt);
      if (ms > (lastMarketingMs.get(x.uid) || 0)) lastMarketingMs.set(x.uid, ms);
    });
  } catch (e) {
    // Fail CLOSED: without the log we can't prove the cap, so the scheduler
    // must not send. Surface it to the caller.
    throw new Error("retargeting: emailSends cap read failed: " + (e && e.message));
  }

  // ── Listings each audience user has ever created (A stop rule, B) ──
  const listingCreatedBySeller = new Map();
  await pMapLimit(uids, 10, async (uid) => {
    const s = await db.collection("listings").where("sellerId", "==", uid)
        .select("createdAt").get();
    listingCreatedBySeller.set(uid, s.docs.map((d) => core.toMs(d.get("createdAt")) || 1));
  });

  // ── Flow B: started-a-listing signals since now-72h ──
  const starts = new Map();
  const audience = new Set(uids);
  const noteStart = (uid, ms, title) => {
    if (!audience.has(uid) || !ms) return;
    const cur = starts.get(uid);
    if (!cur || ms > cur.startedMs) {
      starts.set(uid, {startedMs: ms, title: title || (cur && cur.title) || null});
    } else if (!cur.title && title) {
      cur.title = title;
    }
  };
  const bSince = new Date(nowMs - core.WINDOWS.B.max);
  try {
    (await db.collection("listingStarts").where("lastStartedAt", ">=", bSince).get())
        .docs.forEach((d) => noteStart(d.id, core.toMs(d.get("lastStartedAt")), d.get("title")));
  } catch (e) { warn("retargeting: listingStarts read failed", e); }
  try {
    (await db.collection("aiDraftLogs").where("at", ">=", bSince)
        .select("uid", "at", "draft.title").get())
        .docs.forEach((d) => {
          const x = d.data();
          noteStart(x.uid, core.toMs(x.at), x.draft && x.draft.title);
        });
  } catch (e) { warn("retargeting: aiDraftLogs read failed", e); }

  // ── Flow C: views (listingViews markers) + likes (users.watchlist) ──
  const interactions = new Map();
  const addI = (uid, listingId, atMs, kind) => {
    if (!audience.has(uid) || !listingId || !atMs) return;
    if (!interactions.has(uid)) interactions.set(uid, []);
    interactions.get(uid).push({listingId, atMs, kind});
  };
  try {
    const snap = await db.collection("listingViews")
        .where("lastViewedAt", ">=", new Date(nowMs - core.WINDOWS.C.max))
        .where("lastViewedAt", "<", new Date(nowMs - core.WINDOWS.C.min)).get();
    snap.docs.forEach((d) => {
      const x = d.data();
      addI(x.uid, x.listingId, core.toMs(x.lastViewedAt), "view");
    });
  } catch (e) { warn("retargeting: listingViews read failed", e); }
  users.forEach((u) => {
    const wl = (u.doc && u.doc.watchlist) || {};
    for (const [id, entry] of Object.entries(wl)) {
      addI(u.uid, id, core.toMs(entry && entry.addedAt), "like");
    }
  });

  // ── Listings: active pool, new-this-week, hero lookups ──
  const activeSnap = await db.collection("listings").where("status", "==", "active").get();
  const activePool = activeSnap.docs.map((d) => ({id: d.id, ...d.data()}));
  const listingsById = new Map(activePool.map((l) => [l.id, l]));
  const heroIds = new Set();
  interactions.forEach((arr) => arr.forEach((i) => heroIds.add(i.listingId)));
  const missing = [...heroIds].filter((id) => !listingsById.has(id) && !id.includes("/"));
  for (const ids of chunk(missing, 300)) {
    if (!ids.length) continue;
    (await db.getAll(...ids.map((id) => db.collection("listings").doc(id))))
        .forEach((s) => { if (s.exists) listingsById.set(s.id, {id: s.id, ...s.data()}); });
  }
  const weekSnap = await db.collection("listings")
      .where("createdAt", ">=", new Date(nowMs - 7 * core.DAY_MS))
      .select("createdAt", "sellerId", "status", "isTest").get();
  const newListingsCount = core.countNewListings({
    listings: weekSnap.docs.map((d) => ({id: d.id, ...d.data()})),
    nowMs, testSellerUids,
  });

  // ── Orders for C candidates (did they buy it?) ──
  const boughtBy = new Map();
  await pMapLimit([...interactions.keys()], 10, async (uid) => {
    try {
      const s = await db.collection("orders").where("buyerId", "==", uid)
          .select("listingId").limit(100).get();
      boughtBy.set(uid, new Set(s.docs.map((d) => d.get("listingId")).filter(Boolean)));
    } catch (e) {
      // Fail safe: unknown purchase history → treat as bought (no C email).
      warn("retargeting: orders read failed", e);
      boughtBy.set(uid, new Set([...(interactions.get(uid) || [])].map((i) => i.listingId)));
    }
  });

  return {
    nowMs, users, suppressedUids, testSellerUids, sentMarkers, lastMarketingMs,
    listingCreatedBySeller, starts, interactions, listingsById, activePool,
    boughtBy, newListingsCount,
  };
}

module.exports = {loadRetargetingInputs};

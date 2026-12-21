"use strict";
// Cart reminder emails, v1 (2026-12-21). See lib/cartReminders.js for the rules.
//   saveCartReminder   callable: checkout opened (signed in) or a valid guest
//                      email typed in checkout → one pending reminder per
//                      address + listing.
//   sendCartReminders  every 15 min: due reminders, re-checked, sent through
//                      lib/email (suppression list, account opt-outs and the
//                      marketing-consent gate for accounts all apply there).
// Guests unsubscribe with a token for their address key (handleUnsubscribe
// writes emailOptOuts/{addr_…}); accounts with the usual uid token.
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const CR = require("./lib/cartReminders");
const {sendEmail, RESEND_API_KEY, UNSUBSCRIBE_SECRET, makeUnsubscribeUrl, COMPANY_NAME, COMPANY_ADDRESS} = require("./lib/email");

const PER_RUN = 60;
/** The live switch: config/features.cartReminders === true (one Firestore write turns it on or off). */
async function remindersOn(db) {
  try { return (await db.doc("config/features").get()).get("cartReminders") === true; } catch (_e) { return false; }
}
/** users/{uid} for an account uid, or for the account that owns a guest's email. */
async function accountFor(db, r) {
  let uid = r.uid;
  if (!uid) { try { uid = (await admin.auth().getUserByEmail(r.email)).uid; } catch (_e) { uid = null; } }
  if (!uid) return null;
  const s = await db.doc(`users/${uid}`).get();
  return s.exists ? {uid, ...s.data()} : {uid};
}
const MAX_PENDING_PER_ADDRESS = 5;

async function isOurs(db, who) {
  const c = who.claims || {};
  if (c.admin === true || c.teamStats === true) return true;
  try {
    const cfg = (await db.doc("config/meta").get()).data() || {};
    return require("./lib/metaGate").isInternalAccount(who, cfg);
  } catch (_e) { return false; }
}

/** The tab's checkout steps for this session (statsEvents by sid); retried briefly for the write in flight. */
async function sessionEvents(db, sid, tries = 3, waitMs = 1500) {
  for (let i = 0; i < tries; i++) {
    const s = await db.collection(require("./lib/statsEvents").COLLECTION).where("sid", "==", sid).limit(60).get();
    const ev = s.docs.map((x) => { const e = x.data(); return {...e, atMs: e.at && e.at.toMillis ? e.at.toMillis() : 0}; });
    if (ev.some((e) => e.type === "checkout_sheet_shown") || i === tries - 1) return ev;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return [];
}

/** One capture. Returns a short status; never says whether an address is known. */
async function saveOne(db, {auth, data, ip = "", app = "", now = Date.now(), waitMs = 1500, events = sessionEvents}) {
  const d = data || {};
  const listingId = String(d.listingId || "");
  if (!CR.LISTING_RE.test(listingId)) throw new HttpsError("invalid-argument", "Bad listing.");
  const sid = String(d.sid || "");
  if (!CR.SID_RE.test(sid)) throw new HttpsError("invalid-argument", "Bad session.");
  if (!(await remindersOn(db))) return {ok: false, reason: "off"};
  const signedIn = !!(auth && auth.uid);
  const email = signedIn ? CR.norm(auth.token && auth.token.email) : CR.norm(d.email);
  if (!CR.validEmail(email)) return {ok: false, reason: "no_email"};
  // Rate limits (same store and helper as guest checkout's), per IP then per address.
  const G = require("./lib/guestCheckout");
  const FV = admin.firestore.FieldValue;
  for (const [k, rule] of [["cr:ip:" + (ip || "unknown") + ":hour", CR.LIMITS.ipHour], ["cr:email:" + email + ":hour", CR.LIMITS.emailHour]]) {
    const r = await G.guestRateLimit(db, FV, k, rule, now);
    if (!r.ok) return {ok: false, reason: "rate_limited"};
  }
  // A real checkout for this listing, opened in this tab in the last 3 hours.
  const sess = CR.sessionCheck(await events(db, sid, 3, waitMs), {listingId, now});
  if (sess !== "ok") return {ok: false, reason: sess === "internal" ? "internal" : "no_session"};
  if (require("./lib/email").allTestRecipients(email)) return {ok: false, reason: "test"};
  if (signedIn && await isOurs(db, {uid: auth.uid, email, claims: auth.token})) return {ok: false, reason: "internal"};
  const ls = await db.doc(`listings/${listingId}`).get();
  const l = ls.exists ? ls.data() : null;
  if (!l || l.status !== "active" || l.isTest || l.isTestListing) return {ok: false, reason: "listing"};
  if (signedIn && l.sellerId === auth.uid) return {ok: false, reason: "own"};
  const key = CR.addrKey(email);
  const pending = await db.collection(CR.COLLECTION).where("emailKey", "==", key).where("status", "==", "pending").limit(MAX_PENDING_PER_ADDRESS + 1).get();
  const ref = db.collection(CR.COLLECTION).doc(CR.docId(email, listingId));
  return db.runTransaction(async (tx) => {
    const prev = await tx.get(ref);
    const fields = CR.capture(prev.exists ? prev.data() : null, {email, uid: signedIn ? auth.uid : null, listingId, source: signedIn ? "signed_in" : "guest", now});
    if (!fields) return {ok: true, reason: "kept"};
    fields.appCheck = app === "VALID" ? "valid" : "missing"; // recorded, not enforced (only ~15% of live calls carry a token)
    if (pending.size >= MAX_PENDING_PER_ADDRESS) return {ok: false, reason: "limit"};
    tx.set(ref, {...fields, createdAt: admin.firestore.FieldValue.serverTimestamp()});
    return {ok: true, reason: "saved"};
  });
}

exports.saveCartReminder = onCall({region: "us-central1", memory: "256MiB", timeoutSeconds: 20, maxInstances: 5}, async (req) => {
  const ip = require("./banEvasion").extractClientIp(req.rawRequest) || "";
  const app = req.app ? "VALID" : "MISSING";
  const r = await saveOne(admin.firestore(), {auth: req.auth, data: req.data, ip, app});
  logger.info("saveCartReminder", {reason: r.reason, guest: !req.auth, appCheck: app});
  return {ok: r.ok};
});

/** Bought anything since the reminder started (same address or account)? */
async function boughtSince(db, r) {
  const since = Number(r.createdMs || 0);
  const qs = [db.collection("orders").where("buyerEmail", "==", r.email).limit(20), db.collection("orders").where("receiptEmail", "==", r.email).limit(20)];
  if (r.uid) qs.push(db.collection("orders").where("buyerId", "==", r.uid).limit(50));
  const snaps = await Promise.all(qs.map((q) => q.get()));
  return snaps.some((s) => s.docs.some((d) => {
    const o = d.data(); const t = o.createdAt && o.createdAt.toMillis ? o.createdAt.toMillis() : 0;
    return t >= since && o.livemode !== false && !["canceled", "cancelled", "failed"].includes(String(o.status || ""));
  }));
}

/** Send (or settle) one due reminder. Exported for tests through _internal. */
async function processOne(db, doc, {now = Date.now(), send = sendEmail} = {}) {
  const r = doc.data();
  const [ls, opt, mine] = await Promise.all([
    db.doc(`listings/${r.listingId}`).get(),
    db.doc(`${CR.OPT_OUTS}/${r.emailKey}`).get(),
    db.collection(CR.COLLECTION).where("emailKey", "==", r.emailKey).limit(30).get(),
  ]);
  const listing = ls.exists ? ls.data() : null;
  const lastSentMs = Math.max(0, ...mine.docs.filter((d) => d.id !== doc.id).map((d) => Number(d.data().lastSentMs || 0)));
  const acct = await accountFor(db, r);
  const optedOut = (opt.exists && (opt.data() || {})[CR.CATEGORY] === false) || CR.accountOptedOut(acct, now);
  const old = acct && acct.lifecycleEmailsSent && acct.lifecycleEmailsSent.abandonedCart;
  r.oldCartEmailMs = old && old.toMillis ? old.toMillis() : 0;
  const why = CR.skipReason({r, listing, boughtSince: await boughtSince(db, r), lastSentMs, optedOut, now});
  if (why === "daily_cap") { await doc.ref.update({nextMs: lastSentMs + CR.PER_PERSON_GAP_MS + 60e3}); return "deferred"; }
  if (why) { await doc.ref.update({status: why, nextMs: null, settledMs: now}); return why; }
  const n = Number(r.sent || 0) + 1;
  // Accounts: the usual uid token (their emailPrefs). Guests: their address key.
  // Accounts (including a guest whose email has one): the uid token, which
  // sets emailPrefs.cartReminder. Others: the address key → emailOptOuts.
  const unsubUid = (acct && acct.uid) || r.emailKey;
  const unsubUrl = makeUnsubscribeUrl({uid: unsubUid, category: CR.CATEGORY});
  // Checkout's own flat quote (carrier + protection); null for live-rate items.
  let shipCents = null; let protCents = 0;
  try {
    const q = await require("./shippoIntegration")._internal.flatQuoteForListing(db, listing, Math.round(Number(listing.ask || 0) * 100));
    if (q) { shipCents = q.carrierCents; protCents = q.protectionCents || 0; }
  } catch (_e) { shipCents = null; }
  const c = CR.emailContent({n, listing, listingId: r.listingId, shipCents, protCents, unsubUrl, postal: [COMPANY_NAME, COMPANY_ADDRESS].filter(Boolean).join(", ")});
  const res = await send({to: r.email, subject: c.subject, html: c.html, text: c.text, category: CR.CATEGORY,
    uid: (acct && acct.uid) || undefined, template: `CartReminder${n}`, idempotencyKey: `cart-reminder-${doc.id}-${n}`,
    from: CR.FROM, replyTo: CR.REPLY_TO, tags: [{name: "reminder", value: String(n)}],
    headers: acct && acct.uid ? {} : {"List-Unsubscribe": `<${unsubUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"}});
  if (res && res.sent) { await doc.ref.update({...CR.afterSend(r, now), [`resendIds.r${n}`]: res.id || null}); return "sent"; }
  // Refused by lib/email (suppressed, opted out, no consent, test address): stop for good.
  if (res && res.skipped) { await doc.ref.update({status: "skipped_" + String(res.reason || "unknown").replace(/[^a-z_-]/gi, "").slice(0, 30), nextMs: null, settledMs: now}); return "skipped"; }
  await doc.ref.update({nextMs: now + 30 * 60e3, errors: admin.firestore.FieldValue.increment(1)}); // try again later
  return "error";
}

exports.sendCartReminders = onSchedule({schedule: "every 15 minutes", timeZone: "America/Chicago", region: "us-central1",
  memory: "256MiB", timeoutSeconds: 300, secrets: [RESEND_API_KEY, UNSUBSCRIBE_SECRET]}, async () => {
  const db = admin.firestore();
  const now = Date.now();
  if (!(await remindersOn(db))) { logger.info("sendCartReminders: off"); return; }
  const due = await db.collection(CR.COLLECTION).where("status", "==", "pending").where("nextMs", "<=", now).orderBy("nextMs").limit(PER_RUN).get();
  const tally = {};
  for (const d of due.docs) {
    const k = await processOne(db, d, {now}).catch((e) => { logger.error("sendCartReminders: one failed", {error: String(e && e.message || e)}); return "error"; });
    tally[k] = (tally[k] || 0) + 1;
  }
  logger.info("sendCartReminders", {due: due.size, ...tally});
});

exports._internal = {saveOne, processOne, boughtSince};

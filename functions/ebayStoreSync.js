"use strict";
// Connect eBay (2026-12-17), self-serve store sync. NOT DEPLOYED.
//
//   ebayConnect         GET  /start?t=<one-use ticket>  -> eBay sign-in
//                       GET  /callback, /declined      <- eBay sends the seller back
//                       GET|POST /account-deletion     eBay's account-closure notices
//   ebayStore           callable for settings/tools/store/?source=ebay (VIEW in lib/storeSync/policy)
//   ebayStoreRun        hourly: every connected store
//   ebayStoreScanNow    first scan right after connecting / "Check again"
//   ebayStorePublish    one queued item -> TeeBox listing
//   storeSyncDigest     8 AM Central: each seller's daily eBay/Shopify sync email (added/held/removed)
//
// Self-serve is OFF (lib/ebaySync/sync.js OPEN=false): only config/ebaySync.testUids.
// Bay Golf and the other shops in lib/ebaySource EBAY_SELLERS keep their own sync.
// Tokens: sealed with STORE_TOKEN_KEY, server only, never sent to a browser or logged.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor.

const crypto = require("node:crypto");
const {onCall, onRequest, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {onDocumentWritten} = require("firebase-functions/v2/firestore");
const {defineSecret} = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const {makeKeyring} = require("./lib/shopify/tokenCrypto");
const O = require("./lib/ebaySync/oauth");
const S = require("./lib/ebaySync/sync");
const M = require("./lib/ebaySync/mapping");
const policy = require("./lib/storeSync/policy");

const EBAY_APP_ID = defineSecret("EBAY_APP_ID");
const EBAY_CERT_ID = defineSecret("EBAY_CERT_ID");
const STORE_TOKEN_KEY = defineSecret("STORE_TOKEN_KEY"); // created only with the founder's go
const EBAY_DELETION_TOKEN = defineSecret("EBAY_DELETION_TOKEN");
const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
const SITE = "https://teeboxmarket.com";
const BASE = "https://us-central1-teebox-market.cloudfunctions.net/ebayConnect";
const STATE_MS = 10 * 60e3;
const REGION = "us-central1";

const db = () => admin.firestore();
const keys = () => ({appId: EBAY_APP_ID.value(), certId: EBAY_CERT_ID.value()});
let appTok = null;
async function appToken() {
  if (appTok && appTok.until > Date.now() + 60e3) return appTok.t;
  const t = await require("./lib/ebayBrowse").token(keys());
  appTok = {t, until: Date.now() + 90 * 60e3};
  return t;
}
function deps(extra) {
  const FieldValue = admin.firestore.FieldValue;
  return {db: db(), now: Date.now, nowMs: Date.now, at: (ms) => admin.firestore.Timestamp.fromMillis(ms), serverNow: () => FieldValue.serverTimestamp(),
    FieldValue, Timestamp: admin.firestore.Timestamp, fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), appToken, ...extra};
}
const ring = () => makeKeyring([STORE_TOKEN_KEY.value()]);
const page = (res, status, title, body) => res.status(status).set("Cache-Control", "no-store").set("Content-Type", "text/html; charset=utf-8")
    .send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title><body style="font:16px system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem"><h1 style="font-size:1.3rem">${title}</h1><p>${body}</p><p><a href="${SITE}/settings/tools/">Back to Connected tools</a></p>`);
const back = (res, q) => res.redirect(303, `${SITE}/settings/tools/store/?source=ebay${q ? "&" + q : ""}`);

// ── sign-in ────────────────────────────────────────────────────────────────

/** The settings page asks for a one-use ticket (callable), then opens /start?t=. Nothing secret is in the URL eBay sees. */
async function newTicket(uid) {
  const t = crypto.randomBytes(24).toString("base64url");
  await db().doc(`ebayOAuthStates/${O.sha(t)}`).set({uid, kind: "ticket", expMs: Date.now() + STATE_MS, expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 864e5)});
  return t;
}

/** Use a one-use document once, inside a transaction. @return {object|null} */
async function takeOnce(id, kind) {
  const ref = db().doc(`ebayOAuthStates/${id}`);
  return db().runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const x = s.exists ? s.data() : null;
    if (!x || x.kind !== kind || x.usedAt || x.expMs < Date.now()) return null;
    tx.update(ref, {usedAt: Date.now()});
    return x;
  });
}

async function onStart(req, res) {
  const x = await takeOnce(O.sha(String(req.query.t || "")), "ticket");
  if (!x) return page(res, 400, "That link has expired", "Go back to Connected tools and press Connect eBay again.");
  if (!S.allowed(x.uid, await S.readCfg(db()))) return page(res, 403, "Not available yet", "Connecting an eBay store isn't open yet.");
  const state = crypto.randomBytes(24).toString("base64url");
  await db().doc(`ebayOAuthStates/${O.sha(state)}`).set({uid: x.uid, kind: "state", expMs: Date.now() + STATE_MS, expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 864e5)});
  const cfg = await S.readCfg(db());
  if (!cfg.ruName) return page(res, 503, "Not set up yet", "eBay sign-in isn't set up yet.");
  res.set("Cache-Control", "no-store").redirect(302, O.consentUrl({appId: keys().appId, ruName: cfg.ruName, state}));
}

async function onCallback(req, res) {
  const x = await takeOnce(O.sha(String(req.query.state || "")), "state");
  if (!x) return page(res, 400, "That sign-in has expired", "Go back to Connected tools and press Connect eBay again.");
  const code = String(req.query.code || "");
  if (!code) return back(res, "result=declined");
  const cfg = await S.readCfg(db());
  const uid = x.uid;
  try {
    if (!S.allowed(uid, cfg)) return back(res, "result=unavailable");
    const t = await O.exchangeCode({keys: keys(), fetch}, {code, ruName: cfg.ruName, nowMs: Date.now()});
    const who = await O.whoAmI({fetch}, t.accessToken);
    // One eBay store per TeeBox account, and one TeeBox account per eBay store.
    const other = await db().collection("ebayConnections").where("username", "==", who.username).where("status", "in", ["active", "needs_reauth"]).limit(2).get();
    if (other.docs.some((d) => d.id !== uid)) return back(res, "result=taken");
    const sealed = O.seal(ring(), uid, t.refreshToken);
    const FieldValue = admin.firestore.FieldValue;
    await db().runTransaction(async (tx) => {
      const cref = db().doc(`ebayConnections/${uid}`);
      const cur = (await tx.get(cref)).data() || {};
      tx.set(db().doc(`ebaySecrets/${uid}`), {refreshTokenEnc: sealed, refreshExpiresAtMs: t.refreshExpiresAtMs, updatedAt: FieldValue.serverTimestamp()});
      tx.set(cref, {uid, username: who.username, ebayUserId: who.userId, status: "active", started: cur.username === who.username ? !!cur.started : false,
        keepPrices: cur.username === who.username ? cur.keepPrices === true : false, listingsPendingOffSale: false, scanRequested: true,
        connectedAt: FieldValue.serverTimestamp(), connectedAtMs: Date.now(), updatedAt: FieldValue.serverTimestamp()}, {merge: true});
      policy.adminLog(tx, db(), FieldValue.serverTimestamp(), {uid, name: who.username, action: "store_connected", metadata: {source: "ebay"}});
    });
    await emailOwner(uid, "EbayConnected", {username: who.username}, `ebay-connected-${uid}-${Date.now()}`);
    return back(res, "result=connected");
  } catch (e) {
    logger.warn("ebayConnect callback failed", {code: e.code || "error"}); // never the token, code or eBay's reply
    return back(res, "result=" + (e.code === "no_username" ? "no_username" : "error"));
  }
}

async function onDeletion(req, res) {
  const endpoint = `${BASE}/account-deletion`;
  if (req.method === "GET") {
    const c = String(req.query.challenge_code || "");
    if (!c) return res.status(400).end();
    return res.status(200).json({challengeResponse: O.challengeResponse({challengeCode: c, verificationToken: EBAY_DELETION_TOKEN.value(), endpoint})});
  }
  if (req.method !== "POST") return res.status(405).end();
  let ok;
  try { ok = await O.noticeIsFromEbay({fetch, appToken}, {rawBody: req.rawBody, signatureHeader: req.get("x-ebay-signature")}); } catch (_e) { return res.status(503).end(); }
  if (!ok) return res.status(412).end();
  const n = (req.body && req.body.notification && req.body.notification.data) || {};
  // Close our side for that eBay account: listings come down, sealed token and item copies go.
  const q = await db().collection("ebayConnections").where("ebayUserId", "==", String(n.userId || "")).get();
  for (const d of q.docs) {
    await d.ref.update({status: "disconnected", listingsPendingOffSale: true, offSaleReason: "ebay_account_closed", username: null, ebayUserId: null});
    await db().doc(`ebaySecrets/${d.id}`).delete();
  }
  return res.status(200).end();
}

exports.ebayConnect = onRequest({region: REGION, secrets: [EBAY_APP_ID, EBAY_CERT_ID, STORE_TOKEN_KEY, EBAY_DELETION_TOKEN, RESEND_API_KEY], maxInstances: 5, memory: "256MiB"}, async (req, res) => {
  try {
    const p = req.path.replace(/\/+$/, "");
    if (p.endsWith("/start") && req.method === "GET") return await onStart(req, res);
    if (p.endsWith("/callback") && req.method === "GET") return await onCallback(req, res);
    if (p.endsWith("/declined") && req.method === "GET") return back(res, "result=declined");
    if (p.endsWith("/account-deletion")) return await onDeletion(req, res);
    return res.status(404).end();
  } catch (e) {
    logger.error("ebayConnect failed", {error: String(e && e.message).slice(0, 120)});
    return page(res, 500, "Something went wrong", "Please try again in a minute.");
  }
});

// ── the settings page ──────────────────────────────────────────────────────

function row(it) {
  const m = it.m || {}; const s = it.summary || {};
  return {itemId: it.itemId, state: it.state, listingId: it.listingId || null, title: m.title || s.title || "", price: m.price != null ? m.price : (s.priceCents != null ? s.priceCents / 100 : null),
    quantity: m.quantity || 1, photo: (m.photos || [])[0] || s.photo || null, photos: (m.photos || []).length, category: m.category || null, why: it.why || [],
    ...(it.priceDiffers === true ? {priceDiffers: true, sourcePrice: it.sourcePriceCents / 100} : {})};
}

async function view(uid) {
  const [cs, items, pol] = await Promise.all([db().doc(`ebayConnections/${uid}`).get(), db().collection("ebayItems").where("uid", "==", uid).get(), policy.sellerPolicy(db(), uid)]);
  const c = cs.exists ? cs.data() : null;
  const rows = items.docs.map((d) => row(d.data())).filter((r) => r.state !== "ended").sort((a, b) => a.title.localeCompare(b.title));
  return {source: "ebay", shop: c && c.username, name: c && c.username, status: c ? c.status : "none", paused: false, scanning: !!(c && c.scanRequested),
    started: !!(c && c.started), defaultCondition: (c && c.defaultCondition) || "", setup: pol.setup, cap: pol.cap, live: rows.filter((r) => r.state === "live").length, keepPrices: !!(c && c.keepPrices),
    truncated: rows.length > 1500, items: rows.slice(0, 1500), lastScan: c && c.lastScanAtMs || null};
}

exports.ebayStore = onCall({region: REGION, secrets: [EBAY_APP_ID, EBAY_CERT_ID, STORE_TOKEN_KEY, RESEND_API_KEY], enforceAppCheck: false, maxInstances: 10, memory: "512MiB"}, async (req) => {
  const uid = req.auth && req.auth.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in first.");
  const d = req.data || {}; const op = String(d.op || "list");
  const cfg = await S.readCfg(db());
  if (!S.allowed(uid, cfg)) throw new HttpsError("permission-denied", "Connecting an eBay store isn't open yet.");
  const cref = db().doc(`ebayConnections/${uid}`);
  const FieldValue = admin.firestore.FieldValue;
  const itemRef = (id) => { if (!/^\d{9,15}$/.test(String(id || ""))) throw new HttpsError("invalid-argument", "Unknown item."); return db().doc(S.itemDoc(uid, id)); };
  if (op === "connectUrl") return {url: `${BASE}/start?t=${await newTicket(uid)}`};
  if (op === "list") return view(uid);
  const conn = (await cref.get()).data();
  if (!conn || conn.status === "none") throw new HttpsError("failed-precondition", "Connect your eBay store first.");
  switch (op) {
    case "item": {
      const s = await itemRef(d.itemId).get();
      if (!s.exists) throw new HttpsError("not-found", "Unknown item.");
      const it = s.data(); const j = S.judge(it, conn, null);
      const m = it.m || {};
      return {...row(it), photos: m.photos || [], brand: (it.draft || {}).brand || m.brand || "", condition: (it.draft || {}).condition || conn.defaultCondition || "",
        suggested: {category: m.category || null, condition: m.condition || null, specs: m.specs || {}}, draft: it.draft || {}, errors: j.errors};
    }
    case "save": {
      const ref = itemRef(d.itemId);
      return db().runTransaction(async (tx) => {
        const s = await tx.get(ref); const it = s.exists ? s.data() : null;
        if (!it || !["needs_info", "ready", "blocked", "skipped"].includes(it.state) || !it.m) throw new HttpsError("failed-precondition", "This item can't be changed now.");
        const draft = M.cleanDraft(d.draft || {});
        const j = S.judge({...it, draft}, conn, null);
        const state = it.state === "skipped" ? "skipped" : (it.m.blocked ? "blocked" : j.state);
        tx.update(ref, {draft, state, why: j.why, errors: j.errors, auto: true});
        return {itemId: it.itemId, state, errors: j.errors};
      });
    }
    case "set": {
      const ref = itemRef(d.itemId); const s = await ref.get(); const it = s.data();
      if (!it || ["live", "publishing", "ended"].includes(it.state)) throw new HttpsError("failed-precondition", "This item can't be changed now.");
      if (d.action === "skip") await ref.update({state: "skipped", auto: false});
      else { const j = S.judge(it, conn, null); await ref.update({state: it.m && it.m.blocked ? "blocked" : j.state, why: j.why, auto: true}); }
      return {ok: true};
    }
    case "start": {
      // A selection marks the rest skipped; new items found later still come in automatically.
      if (!d.all) {
        const want = new Set((Array.isArray(d.itemIds) ? d.itemIds : []).map(String).slice(0, 5000));
        const all = await db().collection("ebayItems").where("uid", "==", uid).where("state", "in", ["needs_info", "ready", "checking"]).get();
        for (const x of all.docs) if (!want.has(x.data().itemId)) await x.ref.update({state: "skipped", auto: false});
      }
      await cref.update({started: true, startedAtMs: Date.now(), scanRequested: true});
      return view(uid);
    }
    case "settings": {
      const u = {};
      if (typeof d.keepPrices === "boolean") u.keepPrices = d.keepPrices;
      if (typeof d.defaultCondition === "string") u.defaultCondition = M.cleanDraft({condition: d.defaultCondition}).condition || "";
      if (!Object.keys(u).length) throw new HttpsError("invalid-argument", "Unknown setting.");
      await cref.update(u); return view(uid);
    }
    case "rescan": await cref.update({scanRequested: true}); return {ok: true};
    case "disconnect": {
      await db().runTransaction(async (tx) => {
        tx.update(cref, {status: "disconnected", started: false, listingsPendingOffSale: true, offSaleReason: "store_disconnected", disconnectedAtMs: Date.now()});
        tx.delete(db().doc(`ebaySecrets/${uid}`));
        policy.adminLog(tx, db(), FieldValue.serverTimestamp(), {uid, name: conn.username, action: "store_disconnected", metadata: {source: "ebay"}});
      });
      const r = await S.takeOffSale(deps(), uid, "store_disconnected");
      await emailOwner(uid, "EbayDisconnected", {username: conn.username, how: "seller"}, `ebay-disconnected-${uid}-${Date.now()}`);
      return {status: "disconnected", live: r.held};
    }
    default: throw new HttpsError("invalid-argument", "Unknown request.");
  }
});

// ── sync ───────────────────────────────────────────────────────────────────

/** Is the seller's permission still there? Once a day per store; gone -> needs_reauth and listings come down. */
async function checkPermission(uid) {
  const sref = db().doc(`ebaySecrets/${uid}`);
  const s = (await sref.get()).data();
  if (!s || s.checkedAtMs > Date.now() - 864e5) return;
  try {
    await O.refreshAccess({keys: keys(), fetch}, O.unseal(ring(), uid, s.refreshTokenEnc));
    await sref.update({checkedAtMs: Date.now()});
  } catch (e) {
    if (e.code !== "permission_gone") return;
    const c = (await db().doc(`ebayConnections/${uid}`).get()).data() || {};
    await db().doc(`ebayConnections/${uid}`).update({status: "needs_reauth", listingsPendingOffSale: true, offSaleReason: "ebay_permission_gone"});
    await emailOwner(uid, "EbayDisconnected", {username: c.username, how: "ebay"}, `ebay-reauth-${uid}-${Date.now()}`);
  }
}

exports.ebayStoreRun = onSchedule({region: REGION, schedule: "17 * * * *", timeZone: "America/Chicago", secrets: [EBAY_APP_ID, EBAY_CERT_ID, STORE_TOKEN_KEY, RESEND_API_KEY], timeoutSeconds: 540, memory: "512MiB", maxInstances: 1}, async () => {
  const cfg = await S.readCfg(db());
  if (cfg.paused === true) return;
  const q = await db().collection("ebayConnections").where("status", "in", ["active", "needs_reauth", "disconnected"]).get();
  for (const d of q.docs) {
    const c = d.data();
    if (c.status !== "active" && !c.listingsPendingOffSale) continue;
    try {
      if (c.status === "active") await checkPermission(d.id);
      const r = await S.runStore(deps(), d.id);
      logger.info("ebayStoreRun", r);
    } catch (e) {
      logger.error("ebayStoreRun failed", {uid: d.id, error: String(e && e.message).slice(0, 160)});
    }
  }
});

exports.ebayStoreScanNow = onDocumentWritten({region: REGION, document: "ebayConnections/{uid}", secrets: [EBAY_APP_ID, EBAY_CERT_ID], timeoutSeconds: 540, memory: "512MiB", maxInstances: 3}, async (ev) => {
  const after = ev.data && ev.data.after && ev.data.after.data();
  const before = ev.data && ev.data.before && ev.data.before.data();
  if (!after || after.scanRequested !== true || (before && before.scanRequested === true)) return;
  await S.runStore(deps(), ev.params.uid);
});

exports.ebayStorePublish = onDocumentWritten({region: REGION, document: "ebayItems/{id}", secrets: [EBAY_APP_ID, EBAY_CERT_ID], timeoutSeconds: 300, memory: "1GiB", maxInstances: 5}, async (ev) => {
  const after = ev.data && ev.data.after && ev.data.after.data();
  const before = ev.data && ev.data.before && ev.data.before.data();
  if (!after || after.state !== "publishing" || (before && before.state === "publishing")) return;
  const {fetchPhoto, storeListingPhoto} = require("./lib/photoFetch");
  const bucket = admin.storage().bucket(require("./lib/sellerApiConfig").resolve("live").bucket);
  const scanText = async (fields, uid) => {
    try { return await require("./moderation/contentFilter").scanFields(fields, "listing", uid, null); } catch (_e) { return {clean: true, degraded: true}; } // moderateListingOnCreate still scans
  };
  await S.publishOne(deps({auth: admin.auth(), holder: ev.id, scanText, fetchPhoto: (url) => fetchPhoto(url),
    storePhoto: ({uid, listingId, index, buffer, contentType, ext}) => storeListingPhoto({bucket, uid, listingId, index, buffer, contentType, ext}),
    logError: (m, e) => logger.error(m, {error: String(e && e.code || "unexpected")})}), ev.params.id);
});

/** Account deletion (index.js deleteUserAccount): stop syncing and drop the token before listings are removed there. Never throws. */
exports._ebayAccountDeleted = async (uid) => {
  try {
    const ref = db().doc(`ebayConnections/${uid}`);
    if (!(await ref.get()).exists) return false;
    await ref.update({status: "disconnected", started: false, listingsPendingOffSale: false, username: null, ebayUserId: null});
    await db().doc(`ebaySecrets/${uid}`).delete();
    return true;
  } catch (e) { logger.warn("ebay account deletion step failed", {error: String(e && e.message).slice(0, 120)}); return false; }
};

async function emailOwner(uid, template, ctx, idempotencyKey) {
  try {
    const {email} = await require("./lib/emailRecipient").resolveUserEmail(uid, null, (u) => admin.auth().getUser(u));
    if (!email) return false;
    const Tpl = require(`./emails-build/transactional/${template}`);
    await require("./lib/email").sendEmail({to: email, uid, subject: Tpl.subject(ctx), react: Tpl(ctx), category: "transactional", template, idempotencyKey});
    return true;
  } catch (e) { logger.error("store sync: email failed", {template, error: String((e && e.code) || (e && e.message) || "unexpected").slice(0, 120)}); return false; }
}
exports._emailOwner = emailOwner;

exports.storeSyncDigest = onSchedule({region: REGION, schedule: "0 8 * * *", timeZone: "America/Chicago", secrets: [RESEND_API_KEY], timeoutSeconds: 300, memory: "256MiB", maxInstances: 1}, async () => {
  const since = Date.now() - 864e5;
  const q = await db().collection(policy.LOG).where("atMs", ">=", since).get();
  const day = new Date().toISOString().slice(0, 10);
  let sent = 0;
  for (const g of require("./lib/storeSync/digest").group(q.docs.map((d) => d.data()))) {
    if (await emailOwner(g.uid, "StoreSyncDaily", g.ctx, `store-digest-${g.uid}-${g.source}-${day}`)) sent++;
  }
  logger.info("storeSyncDigest", {rows: q.size, sent});
});

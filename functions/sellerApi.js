"use strict";
// Seller API v1: Firebase wiring. Logic lives in lib/sellerApiCore.js and
// lib/sellerApiKeys.js; environment in lib/sellerApiConfig.js.
//
//   sellerApi              (HTTPS)    the partner API, served at api.teeboxmarket.com/v1
//   listApiPartners        (callable) tools a seller can connect (Profile > Connected tools)
//   createApiConnection    (callable) seller creates a connection key for one tool (shown once)
//   listApiConnections     (callable) seller's connections, never the keys
//   revokeApiConnection    (callable) seller disconnects a tool
//   requestApiAccess       (callable) seller asks for access for a tool not listed yet; alerts Jake
//
// Partners and their keys are issued by an admin with scripts/api-partner.cjs.
//
// NO payments, payouts, refunds, transfers, orders or Stripe anywhere in here
// (founder hard rule; test/unit/noMoneyIntegrations.test.js enforces it).

const {onRequest, onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const core = require("./lib/sellerApiCore");
const keys = require("./lib/sellerApiKeys");
const config = require("./lib/sellerApiConfig");
const {sandboxDeps} = require("./lib/sellerApiSandbox");
const {fetchPhoto, storeListingPhoto, photoSlots} = require("./lib/photoFetch");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");

const {defineSecret} = require("firebase-functions/params");
const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
const REGION = "us-central1";

async function scanText(fields, uid) {
  const {scanFields} = require("./moderation/contentFilter");
  try {
    return await scanFields(fields, "listing", uid, null);
  } catch (e) {
    // Same failure mode as updateListing: never pass content unchecked
    // silently; let it through flagged for a human (needsReview on edits;
    // moderateListingOnCreate still scans every create).
    logger.error("sellerApi: content scan threw", e);
    return {clean: true, degraded: true};
  }
}

function storagePath(url) {
  const m = String(url || "").match(/\/o\/([^?]+)/);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch (_e) { return null; }
}

// Two requests per instance may hold photos (up to 150 MB each); others wait 30 s.
const photoSlot = photoSlots(2, 30000);

function liveDeps() {
  const cfg = config.resolve("live");
  const bucket = admin.storage().bucket(cfg.bucket);
  return {
    db: admin.firestore(), auth: admin.auth(),
    FieldValue: admin.firestore.FieldValue, Timestamp: admin.firestore.Timestamp,
    cfg, scanText, photoSlot,
    fetchPhoto: (url) => fetchPhoto(url),
    storePhoto: ({uid, listingId, index, buffer, contentType, ext}) =>
      storeListingPhoto({bucket, uid, listingId, index, buffer, contentType, ext}),
    // Photos replaced by an API edit: delete the old files, only inside the
    // listing's own folder, with their resized copies (same rule as
    // updateListing's photo GC).
    deleteRemovedPhotos: async (before, after, listingId) => {
      const keep = new Set((after || []).map(storagePath));
      for (const u of before || []) {
        const p = storagePath(u);
        if (!p || keep.has(p) || !p.startsWith("listings/") || p.split("/")[2] !== listingId) continue;
        for (const f of [p, `${p}_w400.webp`, `${p}_w800.webp`, `${p}_w1200.webp`]) {
          await bucket.file(f).delete({ignoreNotFound: true}).catch((e) =>
            logger.warn("sellerApi: photo GC failed", {listingId, f, err: e && e.message}));
        }
      }
    },
    notifyDisconnected: emailToolDisconnected,
    logError,
  };
}

const logError = (msg, e) => logger.error(msg, e);

// The keys' prefix picks the environment. Live is refused until the founder
// turns it on (config.LIVE_API_ENABLED); everything else is the sandbox.
const environments = {
  logError,
  logInfo: (msg, o) => logger.info(msg, o),
  forMode: (mode) => {
    if (mode === "live") {
      if (!config.liveEnabled()) {
        throw new keys.ApiError(403, "live_not_open", "Live access is switched off right now. Use your test keys and try live again later.");
      }
      return liveDeps();
    }
    return sandboxDeps({firestore: admin.firestore(), FieldValue: admin.firestore.FieldValue,
      Timestamp: admin.firestore.Timestamp, logError});
  },
};

// BROKEN JSON (2026-12-05): Cloud Functions' server (functions-framework)
// parses application/json before this handler runs and, on a truncated body or
// a literal null, answers HTML "Bad Request" itself; this code never sees the
// request. lib/sellerApiCore parses a raw body into the documented
// invalid_json, but that only takes effect where the API is served with the
// body unparsed (a server of its own); nothing in a function can change it.
//
// The platform parses the body (up to 32 MB) before this code runs, and the
// worst JSON body measured takes about 1.3 GB. Memory and concurrency are set
// so an instance survives two of those at once; maxInstances caps the cost.
exports.sellerApi = onRequest(
    {secrets: [RESEND_API_KEY], region: REGION, memory: "4GiB", cpu: 2, timeoutSeconds: 120, concurrency: 2, maxInstances: 20, cors: false},
    async (req, res) => {
      const out = await core.handle(environments, {
        method: req.method, path: req.path, query: req.query || {}, headers: req.headers || {},
        body: req.body, bodyBytes: req.rawBody ? req.rawBody.length : 0, ip: req.ip,
      });
      for (const [k, v] of Object.entries(out.headers || {})) res.set(k, v);
      res.status(out.status).send(JSON.stringify(out.body));
    },
);

function toHttps(e) {
  if (e instanceof keys.ApiError) {
    const code = e.status === 404 ? "not-found" : e.status === 403 ? "permission-denied" :
      e.status === 429 ? "resource-exhausted" : "failed-precondition";
    return new HttpsError(code, e.message);
  }
  logger.error("seller api callable: unexpected error", e);
  return new HttpsError("internal", "Something went wrong. Please try again.");
}

function signedIn(req) {
  if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  return req.auth.uid;
}

const REAUTH_SECONDS = 300;

/** Owner emails. `template` is the template name; ctx also feeds the subject. */
async function emailOwner(uid, template, ctx, idempotencyKey) {
  const {resolveUserEmail} = require("./lib/emailRecipient");
  const {email} = await resolveUserEmail(uid, null, (u) => admin.auth().getUser(u));
  if (!email) return;
  const Tpl = require(`./emails-build/transactional/${template}`);
  await require("./lib/email").sendEmail({to: email, uid, subject: Tpl.subject(ctx), react: Tpl(ctx),
    category: "transactional", template, idempotencyKey});
}
const emailToolConnected = (uid, r) => emailOwner(uid, "ToolConnected",
    {partnerName: r.partnerName, keyLast4: String(r.key).slice(-4)}, `tool-connected-${r.connectionId}`);
const emailToolDisconnected = (c) => emailOwner(c.uid, "ToolDisconnected",
    {partnerName: c.partnerName, keyLast4: c.keyLast4}, `tool-disconnected-${c.connectionId}`)
    .catch((e) => logger.error("sellerApi: disconnect email failed", {uid: c.uid, error: String(e && e.message || e)}));

const CALLABLE = {region: REGION, memory: "256MiB", timeoutSeconds: 30};

// A QA account (lib/testAccounts.js) also sees and may connect test-only
// partners, so Connected tools can be checked on live without a QA tool
// showing to real sellers (2026-12-03). So do the sellers on that partner's
// own allowlist (testOnlyUids, set on /admin/api/ approval, 2026-12-05).
async function isTester(req) {
  const ta = require("./lib/testAccounts");
  const uid = req.auth.uid;
  if (ta.TEST_UID_RE.test(String(uid)) || ta.isTestEmail(req.auth.token && req.auth.token.email)) return true;
  try { return ta.isTestUserDoc((await admin.firestore().doc(`users/${uid}`).get()).data()); } catch (_e) { return false; }
}

exports.listApiPartners = onCall(CALLABLE, async (req) => {
  const uid = signedIn(req);
  const {CONSENT} = require("./lib/sellerApiConsent");
  try {
    return {open: config.liveEnabled(), partners: await keys.listPartners({db: admin.firestore()}, {tester: await isTester(req), uid}),
      consent: {version: CONSENT.version, allows: CONSENT.allows, never: CONSENT.never}};
  } catch (e) { throw toHttps(e); }
});

exports.createApiConnection = onCall({...CALLABLE, secrets: [RESEND_API_KEY]}, async (req) => {
  const uid = signedIn(req);
  // A key outlives the session that made it, so making one needs a sign-in
  // from the last 5 minutes (the same window as admin actions).
  const authTime = Number(req.auth.token && req.auth.token.auth_time) || 0;
  if (!(authTime > 0 && Date.now() / 1000 - authTime <= REAUTH_SECONDS)) {
    throw new HttpsError("failed-precondition", "Confirm it's you before connecting a tool.", {reauthRequired: true});
  }
  if (!config.liveEnabled()) throw new HttpsError("failed-precondition", "Connected tools aren't open yet.");
  const d = {db: admin.firestore(), FieldValue: admin.firestore.FieldValue, Timestamp: admin.firestore.Timestamp, cfg: config.resolve("live")};
  try {
    const r = await keys.createConnection(d, {uid, partnerId: String((req.data || {}).partnerId || ""),
      consent: (req.data || {}).consent, method: "connected_tools_screen", tester: await isTester(req)});
    logger.info("createApiConnection", {uid, partnerId: r.partnerId, connectionId: r.connectionId, replaced: r.replaced});
    // Tell the account owner, so a connection they didn't make is noticed.
    try {
      await emailToolConnected(uid, r);
    } catch (e) {
      logger.error("createApiConnection: owner email failed", {uid, error: String(e && e.message || e)});
    }
    return r; // the key is returned this once and never stored
  } catch (e) { throw toHttps(e); }
});

exports.listApiConnections = onCall({...CALLABLE, secrets: [RESEND_API_KEY]}, async (req) => {
  const uid = signedIn(req);
  try { return {connections: await keys.listConnections({db: admin.firestore(), auth: admin.auth(),
    FieldValue: admin.firestore.FieldValue, notifyDisconnected: emailToolDisconnected}, {uid})}; } catch (e) { throw toHttps(e); }
});

exports.revokeApiConnection = onCall(CALLABLE, async (req) => {
  const uid = signedIn(req);
  try {
    return await keys.revokeConnection({db: admin.firestore(), FieldValue: admin.firestore.FieldValue},
        {uid, connectionId: String((req.data || {}).connectionId || "")});
  } catch (e) { throw toHttps(e); }
});

exports.requestApiAccess = onCall({...CALLABLE, secrets: [OPS_ALERT_WEBHOOK]}, async (req) => {
  const uid = signedIn(req);
  const d = req.data || {};
  const tool = String(d.tool || "").trim().slice(0, 80);
  const note = String(d.note || "").trim().slice(0, 500);
  if (!tool) throw new HttpsError("invalid-argument", "Tell us which tool you want to connect.");
  const db = admin.firestore();
  const ref = db.doc(`apiAccessRequests/${uid}`);
  // One request a day, however many arrive at once.
  const fresh = await db.runTransaction(async (tx) => {
    const prev = await tx.get(ref);
    const last = prev.exists && prev.data().requestedAt ? prev.data().requestedAt.toMillis() : 0;
    if (Date.now() - last < 24 * 3600000) return false;
    tx.set(ref, {uid, tool, note, requestedAt: admin.firestore.FieldValue.serverTimestamp(), status: "new"});
    return true;
  });
  if (!fresh) return {ok: true, already: true};
  try {
    await opsAlert("info", `API access request: a seller wants to connect "${tool}". Review it in apiAccessRequests/${uid}.`,
        {uid, tool, note});
  } catch (e) { logger.warn("requestApiAccess: alert failed", e); }
  return {ok: true};
});

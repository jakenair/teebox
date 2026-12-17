"use strict";
// Shopify sync v1, phase 1: Firebase wiring only. Logic is in lib/shopify/.
//
//   shopifyAuth             (HTTPS)    /start (Shopify's App URL) and /callback (OAuth redirect)
//   shopifyWebhook          (HTTPS)    app/uninstalled + customers/data_request, customers/redact, shop/redact
//   shopifyClaimConnection  (callable) seller binds the installed shop to their account, with consent
//   shopifyDisconnect       (callable) seller disconnects
//   shopifyGetStatus        (callable) the Connected tools card (never tokens)
//
// TEST STORE ONLY: SHOPIFY_SYNC_ENABLED is on but SHOPIFY_SYNC_OPEN is off, so
// every endpoint refuses any shop not in config/shopifySync.testShops (registry
// row "registered") and any account not in testUids. functions/index.js
// exports every function below by name (test pilot, owner GO 2026-12-03).
//
// Secrets: SHOPIFY_TOKEN_KEY (32-byte token sealing key) by defineSecret, bound
// only here. Each Shopify app's client secret is read at run time from Secret
// Manager by the name in shopifyApps/{shop}.secretName (shopify-app-*), cached
// for 5 minutes. Nothing secret is logged.
//
// NO payments, payouts, refunds, transfers, orders or the payment processor
// anywhere in here (test/unit/noMoneyIntegrations.test.js enforces it). The
// double-sale follow-up here (shopifyDoubleSaleWorker) only re-reads Shopify
// stock, puts a unit back and sends emails; the money decision is a separate
// function outside the Shopify files.

const {onRequest, onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const {defineSecret} = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("node:crypto");
const service = require("./lib/shopify/service");
const {makeKeyring} = require("./lib/shopify/tokenCrypto");
const {SECRET_NAME_RE} = require("./lib/shopify/docs");
const {ShopifyError} = require("./lib/shopify/oauth");

const SHOPIFY_TOKEN_KEY = defineSecret("SHOPIFY_TOKEN_KEY");
const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
const REGION = "us-central1";
// Fixed egress IP (2026-12-05, founder-approved): functions that call a shop's
// Admin API leave Google from one static IP (136.65.88.108, address
// teebox-shopify-egress) via Direct VPC egress + Cloud NAT, so the app's
// Shopify IP allowlist can name it. Only those functions get this; the rest of
// TeeBox stays on Google's shared egress. scripts/deploy-fn.sh passes the same
// settings to gcloud for these functions.
const SHOPIFY_EGRESS = {networkInterface: {network: "teebox-egress", subnetwork: "teebox-egress-uc1"}, vpcEgress: "ALL_TRAFFIC"};

// Per-app client secrets from Secret Manager (REST, through the function's own
// service account). Only shopify-app-* names are ever read.
const SECRET_CACHE_MS = 5 * 60 * 1000;
const secretCache = new Map();
async function getAppSecret(name) {
  if (!SECRET_NAME_RE.test(String(name || ""))) throw new Error("bad secret name");
  const hit = secretCache.get(name);
  if (hit && hit.until > Date.now()) return hit.value;
  const {GoogleAuth} = require("google-auth-library");
  const auth = new GoogleAuth({scopes: ["https://www.googleapis.com/auth/cloud-platform"]});
  const project = await auth.getProjectId();
  const client = await auth.getClient();
  const res = await client.request({
    url: `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${name}/versions/latest:access`,
    timeout: 5000,
  });
  const value = Buffer.from(res.data.payload.data, "base64").toString("utf8").trim();
  secretCache.set(name, {value, until: Date.now() + SECRET_CACHE_MS});
  return value;
}

function deps() {
  return {
    db: admin.firestore(),
    now: () => Date.now(),
    serverNow: () => admin.firestore.FieldValue.serverTimestamp(),
    at: (ms) => admin.firestore.Timestamp.fromMillis(ms),
    randomBytes: crypto.randomBytes,
    fetch: (...a) => fetch(...a),
    getAppSecret,
    keyring: () => makeKeyring([SHOPIFY_TOKEN_KEY.value()]),
    log: {info: (m, o) => logger.info(m, o), warn: (m, o) => logger.warn(m, o), error: (m, o) => logger.error(m, o)},
  };
}

function send(res, out) {
  for (const [k, v] of Object.entries(out.headers || {})) res.set(k, v);
  res.status(out.status).send(out.body);
}

// The query is passed RAW: the OAuth hmac is checked against Shopify's own pairs.
exports.shopifyAuth = onRequest(
    {secrets: [SHOPIFY_TOKEN_KEY], region: REGION, memory: "256MiB", timeoutSeconds: 30, maxInstances: 5, cors: false, ...SHOPIFY_EGRESS},
    async (req, res) => {
      const url = String(req.originalUrl || req.url || "");
      const i = url.indexOf("?");
      send(res, await service.handleAuth(deps(), {method: req.method, path: req.path,
        rawQuery: i >= 0 ? url.slice(i + 1) : ""}));
    },
);

// Shopify's limits: answer within 5 seconds; non-200 is a failure (design 1.4).
exports.shopifyWebhook = onRequest(
    {region: REGION, memory: "256MiB", timeoutSeconds: 10, maxInstances: 10, cors: false},
    async (req, res) => {
      try {
        send(res, await service.handleWebhook(deps(), {method: req.method, headers: req.headers, rawBody: req.rawBody}));
      } catch (e) {
        logger.error("shopifyWebhook: unexpected", {error: String(e && e.code || "unexpected")});
        res.status(500).send("Try again later.");
      }
    },
);

function toHttps(e) {
  if (e instanceof ShopifyError) {
    const code = e.status === 404 ? "not-found" : e.status === 403 ? "permission-denied" : e.status === 401 ? "unauthenticated" :
      e.status === 412 ? "failed-precondition" : "failed-precondition";
    return new HttpsError(code, e.message, e.code === "reauth_required" ? {reauthRequired: true} : {code: e.code});
  }
  logger.error("shopify callable: unexpected", {error: String(e && e.code || "unexpected")});
  return new HttpsError("internal", "Something went wrong. Please try again.");
}

const CALLABLE = {region: REGION, memory: "256MiB", timeoutSeconds: 30, maxInstances: 10};

/**
 * Seller emails (same sender as the seller API's ToolConnected). Never throws:
 * a failed email never undoes a connect or disconnect. Sends nothing in an
 * emulator without RESEND_API_KEY (lib/email logs instead).
 */
async function emailOwner(uid, template, ctx, idempotencyKey) {
  try {
    const {resolveUserEmail} = require("./lib/emailRecipient");
    const {email} = await resolveUserEmail(uid, null, (u) => admin.auth().getUser(u));
    if (!email) return false;
    const Tpl = require(`./emails-build/transactional/${template}`);
    await require("./lib/email").sendEmail({to: email, uid, subject: Tpl.subject(ctx), react: Tpl(ctx),
      category: "transactional", template, idempotencyKey});
    return true;
  } catch (e) {
    logger.error("shopify: email failed", {template, error: String(e && e.code || e && e.message || "unexpected").slice(0, 120)});
    return false;
  }
}

exports.shopifyClaimConnection = onCall({...CALLABLE, secrets: [RESEND_API_KEY]}, async (req) => {
  let r;
  try {
    r = await service.claimConnection(deps(), {uid: req.auth && req.auth.uid,
      authTime: req.auth && req.auth.token && req.auth.token.auth_time, data: req.data});
  } catch (e) { throw toHttps(e); }
  // Start reading the shop right away, so the items are there when the page opens.
  if (r.status === "active") {
    try { await importer.startImport(deps(), {shop: r.shopDomain, uid: req.auth.uid}); } catch (e) {
      logger.error("shopify: first import not started", {shop: r.shopDomain, error: String(e && e.code || "unexpected")});
    }
  }
  await emailOwner(req.auth.uid, "ShopifyConnected", {shopName: r.shopName, shopDomain: r.shopDomain},
      `shopify-connected-${r.shopDomain}-${Date.now()}`);
  return r;
});

exports.shopifyDisconnect = onCall({...CALLABLE, secrets: [RESEND_API_KEY]}, async (req) => {
  let r;
  try {
    r = await service.disconnect(deps(), {uid: req.auth && req.auth.uid, data: req.data});
  } catch (e) { throw toHttps(e); }
  if (!r.already) {
    await emailOwner(req.auth.uid, "ShopifyDisconnected", {shopName: r.shopName, shopDomain: r.shopDomain, how: "seller",
      listings: r.listings, live: r.live}, `shopify-disconnected-${r.shopDomain}-${Date.now()}`);
  }
  return {shopDomain: r.shopDomain, status: r.status, listings: r.listings || null};
});

exports.shopifyGetStatus = onCall(CALLABLE, async (req) => {
  try {
    return await service.getStatus(deps(), {uid: req.auth && req.auth.uid});
  } catch (e) { throw toHttps(e); }
});

// ── Phases 2 to 4 (built 2026-12-03, NOT exported from index.js) ─────────────
//
//   shopifySaveReview      (callable) seller's answers for one item
//   shopifyListItems       (callable) the review page's items (Shopify's price, stock and photos read-only)
//   shopifySetItem         (callable) skip / unskip one item
//   shopifyPublishItems    (callable) queue up to 25 ready items
//   shopifyStore           (callable) all of the above and more for the settings page (lib/shopify/store.js)
//   shopifyStartImport     (callable) start a product import for the seller's shop
//   shopifyImportWorker    (Firestore) one page of products per step
//   shopifyPublishWorker   (Firestore) publishes one queued item through the seller API's create path
//   shopifyEventWorker     (Firestore) queued stock/product webhooks -> price/quantity/removal sync
//   shopifyReconcile       (schedule)  every 15 minutes: held items, live items, off-sale after uninstall
//   shopifyOnListingSold   (Firestore) a TeeBox sale lowers Shopify stock (reads quantitySold only)

const {onDocumentWritten, onDocumentUpdated, onDocumentCreated} = require("firebase-functions/v2/firestore");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const publisher = require("./lib/shopify/publisher");
const importer = require("./lib/shopify/importer");
const syncCore = require("./lib/shopify/syncCore");
const soldSync = require("./lib/shopify/soldSync");
const store = require("./lib/shopify/store");

async function scanListingText(fields, uid) {
  const {scanFields} = require("./moderation/contentFilter");
  try { return await scanFields(fields, "listing", uid, null); } catch (e) {
    logger.error("shopify: content scan threw", {error: String(e && e.code || "unexpected")});
    return {clean: true, degraded: true}; // same as the seller API; moderateListingOnCreate still scans
  }
}

function workerDeps(holder) {
  const {fetchPhoto, storeListingPhoto} = require("./lib/photoFetch");
  const sellerCfg = require("./lib/sellerApiConfig").resolve("live");
  const bucket = admin.storage().bucket(sellerCfg.bucket);
  return {...deps(), holder, auth: admin.auth(), FieldValue: admin.firestore.FieldValue, Timestamp: admin.firestore.Timestamp,
    nowMs: () => Date.now(), scanText: scanListingText, fetchPhoto: (url) => fetchPhoto(url),
    storePhoto: ({uid, listingId, index, buffer, contentType, ext}) => storeListingPhoto({bucket, uid, listingId, index, buffer, contentType, ext}),
    logError: (m, e) => logger.error(m, {error: String(e && e.code || "unexpected")})};
}

/**
 * Everything the settings page does with a connected shop: {op, ...}, answered
 * in the shape of lib/storeSync/policy.js (VIEW). Logic: lib/shopify/store.js.
 */
exports.shopifyStore = onCall({...CALLABLE, memory: "512MiB", timeoutSeconds: 120, secrets: [RESEND_API_KEY]}, async (req) => {
  let r;
  try {
    r = await store.handle({...deps(), FieldValue: admin.firestore.FieldValue, Timestamp: admin.firestore.Timestamp},
        {uid: req.auth && req.auth.uid, data: req.data, deadlineMs: Date.now() + 60000});
  } catch (e) { throw toHttps(e); }
  if (req.data.op !== "disconnect") return r;
  if (!r.already) {
    await emailOwner(req.auth.uid, "ShopifyDisconnected", {shopName: r.shopName, shopDomain: r.shop, how: "seller", listings: "end", live: r.live},
        `shopify-disconnected-${r.shop}-${Date.now()}`);
  }
  return {status: r.status, live: r.live};
});

const WORKER = {region: REGION, memory: "512MiB", timeoutSeconds: 300, maxInstances: 5, secrets: [SHOPIFY_TOKEN_KEY]};

exports.shopifySaveReview = onCall(CALLABLE, async (req) => {
  try {
    const d = req.data || {};
    return await publisher.saveReview(deps(), {uid: req.auth && req.auth.uid, itemId: d.itemId, draft: d.draft,
      applyToProductType: d.applyToProductType === true});
  } catch (e) { throw toHttps(e); }
});

exports.shopifyListItems = onCall(CALLABLE, async (req) => {
  try {
    return await publisher.listItems(deps(), {uid: req.auth && req.auth.uid, shop: String((req.data && req.data.shop) || "")});
  } catch (e) { throw toHttps(e); }
});

exports.shopifySetItem = onCall(CALLABLE, async (req) => {
  try {
    const d = req.data || {};
    return await publisher.setItem(deps(), {uid: req.auth && req.auth.uid, itemId: d.itemId, action: d.action});
  } catch (e) { throw toHttps(e); }
});

exports.shopifyPublishItems = onCall(CALLABLE, async (req) => {
  try {
    const d = req.data || {};
    return await publisher.queuePublish(deps(), {uid: req.auth && req.auth.uid, shop: d.shop, itemIds: d.itemIds});
  } catch (e) { throw toHttps(e); }
});

exports.shopifyStartImport = onCall({...CALLABLE, secrets: [SHOPIFY_TOKEN_KEY]}, async (req) => {
  try {
    const uid = req.auth && req.auth.uid;
    const shop = String((req.data && req.data.shop) || "");
    const c = await admin.firestore().doc(`shopifyConnections/${shop}`).get();
    const a = await admin.firestore().doc(`shopifyApps/${shop}`).get();
    const cfg = await admin.firestore().doc("config/shopifySync").get();
    if (!uid || !c.exists || c.data().uid !== uid ||
        !importer.connectionUsable({cfg: cfg.exists ? cfg.data() : undefined, connection: c.data(), app: a.exists ? a.data() : null})) {
      throw new ShopifyError("not_available", "Shopify sync isn't available for this shop right now.", 404);
    }
    return {importId: await importer.startImport(deps(), {shop, uid})};
  } catch (e) { throw toHttps(e); }
});

exports.shopifyImportWorker = onDocumentWritten({...WORKER, ...SHOPIFY_EGRESS, document: "shopifyImports/{importId}"}, async (event) => {
  const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
  const before = event.data && event.data.before && event.data.before.exists ? event.data.before.data() : null;
  if (!after || after.status !== "running" || (before && before.step === after.step)) return;
  const d = workerDeps("import-" + event.id);
  const r = await importer.importStep(d, event.params.importId);
  if (r === "done") await store.publishWaiting(d, after.shopDomain); // once the seller has started the sync
});

// Few at a time per instance: each publish holds up to a dozen photos in memory.
exports.shopifyPublishWorker = onDocumentUpdated({...WORKER, concurrency: 4, document: "shopifyItems/{itemId}"}, async (event) => {
  const before = event.data.before.data(); const after = event.data.after.data();
  if (!after || after.state !== "publishing" || (before && before.state === "publishing")) return;
  const r = await publisher.publishOne(workerDeps("publish-" + event.id), event.params.itemId);
  logger.info("shopifyPublishWorker", {itemId: event.params.itemId, state: r.state, error: r.error || null});
});

exports.shopifyEventWorker = onDocumentWritten({...WORKER, ...SHOPIFY_EGRESS, document: "shopifyEvents/{webhookId}"}, async (event) => {
  const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
  const before = event.data && event.data.before && event.data.before.exists ? event.data.before.data() : null;
  if (!after || after.status !== "queued" || (before && before.status === "queued")) return;
  const ref = admin.firestore().doc(`shopifyEvents/${event.params.webhookId}`);
  try {
    const r = await syncCore.processEvent(workerDeps("event-" + event.id), {shop: after.shopDomain, topic: after.topic, payload: after.payload});
    await ref.set({status: "done", items: r.items, doneAtMs: Date.now()}, {merge: true});
  } catch (e) {
    logger.error("shopifyEventWorker: failed", {topic: after.topic, error: String(e && e.code || "unexpected")});
    await ref.set({status: "failed", lastError: String(e && e.code || "unexpected").slice(0, 60)}, {merge: true}); // reconcile covers it
  }
});

exports.shopifyReconcile = onSchedule({region: REGION, schedule: "every 15 minutes", memory: "512MiB", timeoutSeconds: 540, ...SHOPIFY_EGRESS,
  secrets: [SHOPIFY_TOKEN_KEY, RESEND_API_KEY, require("./opsAlert").OPS_ALERT_WEBHOOK]}, async () => {
  const d = workerDeps("reconcile");
  // Leave time for the revoke and alert sweeps below (timeout 540 s). Items not
  // reached this run are picked up next run from the shop's reconcileCursor.
  const deadlineMs = Date.now() + 360 * 1000;
  const conns = await d.db.collection("shopifyConnections").where("status", "in", ["active", "uninstalled", "disconnected", "pending_claim"]).get();
  for (const c of conns.docs) {
    const x = c.data();
    if (x.status !== "active" && !x.listingsPendingOffSale) continue;
    try {
      // The app was removed in Shopify: tell the seller once (the webhook itself sends no email).
      if (x.status === "uninstalled" && x.uid && !x.uninstallEmailAtMs) {
        await c.ref.update({uninstallEmailAtMs: Date.now()});
        const live = Number((x.counts && x.counts.live) || 0) + Number((x.counts && x.counts.held) || 0);
        await emailOwner(x.uid, "ShopifyDisconnected", {shopName: x.shopName || "", shopDomain: c.id, how: "uninstalled",
          listings: "end", live}, `shopify-uninstalled-${c.id}-${x.uninstalledAt && x.uninstalledAt.toMillis ? x.uninstalledAt.toMillis() : "x"}`);
      }
      if (x.status === "active") {
        await soldSync.retryPendingRecords(d, c.id);
        // 2026-12-11: TeeBox sales whose Shopify decrease failed or was skipped.
        const pushes = await soldSync.retryPendingPushes(d, c.id);
        // Once started: new products, and complete items that were waiting for payouts, a ship-from address or room.
        const m = await store.maintain(d, c.id);
        if (m.imported || m.queued) logger.info("shopifyReconcile: ongoing sync", {shop: c.id, imported: m.imported, queued: m.queued});
        if (pushes.length) logger.info("shopifyReconcile: sold pushes retried", {shop: c.id, outcomes: pushes});
      }
      const r = await syncCore.reconcileShop(d, c.id, {deadlineMs});
      // Every run (phase 3 switch on only): re-create any of our webhook
      // subscriptions that were deleted at Shopify.
      let wh = {checked: false};
      if (x.status === "active") {
        try { wh = await syncCore.checkWebhooks(d, c.id); } catch (e) {
          logger.error("shopifyReconcile: webhook check failed", {shop: c.id, error: String(e && e.code || "unexpected")});
        }
      }
      logger.info("shopifyReconcile", {shop: c.id, done: r.done || 0, ended: r.ended || 0, held: r.held || 0,
        passFinished: r.finished !== false, webhooksChecked: wh.checked, webhooksRecreated: (wh.created || []).length});
    } catch (e) { logger.error("shopifyReconcile: shop failed", {shop: c.id, error: String(e && e.code || "unexpected")}); }
  }
  // Retries for the two 2026-12-05 jobs: account-deletion revokes, and
  // double-sale alerts not yet fully sent.
  try {
    const rv = await accountDeletion.retryRevocations(workerDeps("reconcile-revoke"));
    if (rv.length) logger.info("shopifyReconcile: revocations", {outcomes: rv});
  } catch (e) { logger.error("shopifyReconcile: revocations failed", {error: String(e && e.code || "unexpected")}); }
  try {
    const al = await doubleSaleAlert.sweepUnsent(alertDeps("reconcile-alert"));
    if (al.length) logger.info("shopifyReconcile: double-sale alerts", {outcomes: al});
  } catch (e) { logger.error("shopifyReconcile: double-sale alerts failed", {error: String(e && e.code || "unexpected")}); }
  // 2026-12-11: open double-sale incidents: second stock read, unit put back, outcome emails.
  try {
    const open = await doubleSaleConfirm.sweepOpen(workerDeps("reconcile-ds"));
    for (const o of open) await doubleSaleAlert.sendOutcome(alertDeps("reconcile-outcome"), o.id);
    if (open.length) logger.info("shopifyReconcile: open double sales", {steps: open});
  } catch (e) { logger.error("shopifyReconcile: open double sales failed", {error: String(e && e.code || "unexpected")}); }
});

// ── Double-sale alert and account-deletion revoke (2026-12-05, branch only) ──
//
//   shopifyDoubleSaleAlert (Firestore) a double-sale record was created: email the
//                          founder ops address(es) and the seller, and opsAlert,
//                          once per incident. ALERT ONLY: nothing is cancelled or
//                          refunded (lib/doubleSaleAlert.js).
//   shopifyRevokeWorker    (Firestore) an account was deleted: delete our webhooks
//                          at Shopify, uninstall the app, delete every stored token
//                          and document for the shop (lib/shopify/accountDeletion.js).

const doubleSaleAlert = require("./lib/doubleSaleAlert");
const doubleSaleConfirm = require("./lib/shopify/doubleSaleConfirm");
const accountDeletion = require("./lib/shopify/accountDeletion");

function alertDeps(holder) {
  const {opsAlert} = require("./opsAlert");
  const {resolveUserEmail} = require("./lib/emailRecipient");
  return {...deps(), holder, template: require("./emails-build/transactional/ShopifyDoubleSale"),
    sendEmail: (o) => require("./lib/email").sendEmail(o),
    // The same list opsAlertRelay sends ops alerts to: OPS_ALERT_EMAIL plus the TeeBox mailbox.
    opsRecipients: require("./opsAlertRelay")._internal.recipients(process.env.OPS_ALERT_EMAIL),
    sellerEmail: async (uid) => (await resolveUserEmail(uid, null, (u) => admin.auth().getUser(u))).email || null,
    opsAlert: (sev, title, details) => opsAlert(sev, title, details)};
}

function opsAlertSecret() { return require("./opsAlert").OPS_ALERT_WEBHOOK; }

exports.shopifyDoubleSaleAlert = onDocumentCreated({region: REGION, memory: "256MiB", timeoutSeconds: 120, maxInstances: 2,
  secrets: [RESEND_API_KEY, opsAlertSecret()], document: "shopifyDoubleSales/{incidentId}"}, async (event) => {
  const r = await doubleSaleAlert.sendDoubleSaleAlert(alertDeps("alert-" + event.id), event.params.incidentId);
  logger.info("shopifyDoubleSaleAlert", {incidentId: event.params.incidentId, outcome: r});
});

//   shopifyDoubleSaleWorker (Firestore, 2026-12-11) the Shopify side of the follow-up:
//                          a few minutes after the incident, read the seller's
//                          Shopify stock again (confirmed / cleared / unreadable);
//                          after the buyer was paid back (decided elsewhere), put
//                          the unit back on Shopify; then email the outcome.
exports.shopifyDoubleSaleWorker = onDocumentWritten({...WORKER, ...SHOPIFY_EGRESS, memory: "256MiB", timeoutSeconds: 300, maxInstances: 3,
  secrets: [SHOPIFY_TOKEN_KEY, RESEND_API_KEY, opsAlertSecret()], document: "shopifyDoubleSales/{incidentId}"}, async (event) => {
  const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
  if (!after || after.open !== true) return;
  const id = event.params.incidentId;
  const d = workerDeps("ds-" + event.id);
  // A new incident: wait out the delay here (bounded), then take the second look.
  if (doubleSaleConfirm.nextStep(after, Date.now()) === "wait" && !(event.data.before && event.data.before.exists)) {
    const wait = Math.min(240000, Math.max(0, (Number(after.detectedAtMs) || 0) + doubleSaleConfirm.CONFIRM_DELAY_MS - Date.now()));
    await new Promise((r) => setTimeout(r, wait + 250));
  }
  const step = await doubleSaleConfirm.advance(d, id);
  const out = await doubleSaleAlert.sendOutcome(alertDeps("outcome-" + event.id), id);
  if (step !== "none" || out !== "skipped") logger.info("shopifyDoubleSaleWorker", {incidentId: id, step, outcome: out});
});

// Checkout's stock question (2026-12-11): one read of the seller's Shopify
// stock from the fixed IP. Callable only by TeeBox's own functions: the request
// must carry a Google-signed identity token for THIS project's runtime service
// account, made for this function's URL. Read-only; answers in JSON.
const stockCheck = require("./lib/shopify/stockCheck");
const {FUNCTIONS_ORIGIN} = require("./lib/shopify/config");
let ownAccountP = null;
function ownAccount() {
  if (!ownAccountP) {
    const {GoogleAuth} = require("google-auth-library");
    ownAccountP = new GoogleAuth().getCredentials().then((c) => String(c.client_email || "")).catch((e) => { ownAccountP = null; throw e; });
  }
  return ownAccountP;
}
exports.shopifyStockCheck = onRequest({region: REGION, memory: "256MiB", timeoutSeconds: 15, maxInstances: 10, cors: false,
  secrets: [SHOPIFY_TOKEN_KEY], ...SHOPIFY_EGRESS}, async (req, res) => {
  if (req.method !== "POST") { res.status(405).json({state: "error", why: "method"}); return; }
  try {
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ""));
    if (!m) { res.status(401).json({state: "error", why: "unauthenticated"}); return; }
    const {OAuth2Client} = require("google-auth-library");
    const ticket = await new OAuth2Client().verifyIdToken({idToken: m[1],
      audience: process.env.STORE_STOCK_URL || `${FUNCTIONS_ORIGIN}/shopifyStockCheck`});
    const p = ticket.getPayload() || {};
    const own = await ownAccount();
    if (!own || p.email !== own || p.email_verified !== true) { res.status(403).json({state: "error", why: "forbidden"}); return; }
  } catch (_e) { res.status(401).json({state: "error", why: "unauthenticated"}); return; }
  const b = req.body && typeof req.body === "object" ? req.body : {};
  const out = await stockCheck.check(workerDeps("stock"), {listingId: b.listingId, quantity: b.quantity});
  if (out.state !== "ok" && out.state !== "skip") logger.info("shopifyStockCheck", {listingId: String(b.listingId || "").slice(0, 64), state: out.state, why: out.why || null});
  res.status(200).json(out);
});

exports.shopifyRevokeWorker = onDocumentCreated({...WORKER, ...SHOPIFY_EGRESS, memory: "256MiB", timeoutSeconds: 120, maxInstances: 2,
  document: "shopifyRevocations/{shop}"}, async (event) => {
  const r = await accountDeletion.processRevocation(workerDeps("revoke-" + event.id), event.params.shop);
  logger.info("shopifyRevokeWorker", {shop: event.params.shop, outcome: r});
});

// Fires on every listing write; does nothing unless quantitySold went up AND
// the listing came from Shopify sync. Reads quantitySold only.
exports.shopifyOnListingSold = onDocumentUpdated({...WORKER, ...SHOPIFY_EGRESS, memory: "256MiB", timeoutSeconds: 60, maxInstances: 10,
  document: "listings/{listingId}"}, async (event) => {
  // Runs on EVERY listing update in prod. First check, no reads: only listings
  // published by Shopify sync (source "shopify") whose sold count went up.
  const before = event.data && event.data.before && event.data.before.data();
  const after = event.data && event.data.after && event.data.after.data();
  // A listing going private or coming back (lib/listingVault) isn't a sale or a refund.
  if (require("./lib/listingVault").isVaultMove(before, after)) return;
  const push = soldSync.shouldPush(before, after);
  // 2026-12-11: the sold count went DOWN (a refund): keep the sync's count in step.
  const down = !push && soldSync.soldDecreased(before, after);
  if (!push && !down) return;
  if (down) {
    const r = await soldSync.noteSoldDecrease(workerDeps("unsold-" + event.id), event.params.listingId, {revive: soldSync.revivable(after)});
    logger.info("shopifyOnListingSold: sold count went down", {listingId: event.params.listingId, outcome: r});
    return;
  }
  const r = await soldSync.pushSold(workerDeps("sold-" + event.id), event.params.listingId);
  logger.info("shopifyOnListingSold", {listingId: event.params.listingId, outcome: r});
});

"use strict";
// Bay Golf eBay connection (2026-12-10, Phase 1).
//   ebayConnect       HTTPS: /start?k=<one-time link key> -> eBay's own sign-in + consent -> /callback -> "connected".
//                     The seller never gives TeeBox a password. Scope asked: sell.listing.read (read-only) only.
//   baygolfEbayPoll   every 10 minutes: lib/baygolfPoll.runPoll (dry run until opsFlags/baygolfEbayPoll.mode = "live").
// The refresh token goes straight from eBay's response into Secret Manager (EBAY_SELLER_REFRESH_BAYGOLF) and is
// never written to Firestore, logs, or a response. Config that is not secret (the app's RuName, overrides) lives
// in opsFlags/baygolfEbayPoll so it can be set without a deploy.
const crypto = require("crypto");
const {onRequest} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {defineSecret} = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const {opsAlert, OPS_ALERT_WEBHOOK} = require("./opsAlert");
const EBAY_APP_ID = defineSecret("EBAY_APP_ID");
const EBAY_CERT_ID = defineSecret("EBAY_CERT_ID");
const REFRESH_SECRET = "EBAY_SELLER_REFRESH_BAYGOLF";
const LINKS = "ebayConnectLinks";
const STATES = "ebayConnectStates";
const STATE_TTL_MS = 15 * 60e3;

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const db = () => { if (!admin.apps.length) admin.initializeApp(); return admin.firestore(); };
const keys = () => ({appId: EBAY_APP_ID.value(), certId: EBAY_CERT_ID.value()});

function page(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${title} · TeeBox</title>
<style>body{font:17px/1.5 system-ui,-apple-system,sans-serif;margin:0;background:#f6f5f1;color:#14261c}main{max-width:520px;margin:12vh auto;padding:32px 24px;background:#fff;border-radius:16px;box-shadow:0 2px 16px rgba(0,0,0,.06)}
h1{font-size:24px;margin:0 0 12px}p{margin:0 0 12px}small{color:#5b6b62}</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
}
const send = (res, code, title, body) => res.status(code).set("Cache-Control", "no-store").set("Referrer-Policy", "no-referrer").send(page(title, body));
const PROBLEM = "<p>Nothing was connected. Please use the link from TeeBox again, or reply to Jake and he will send a fresh one.</p>";

const ebayConnect = onRequest(
    {region: "us-central1", memory: "256MiB", timeoutSeconds: 60, maxInstances: 3, secrets: [EBAY_APP_ID, EBAY_CERT_ID, OPS_ALERT_WEBHOOK]},
    async (req, res) => {
      const route = String(req.path || "/").replace(/\/+$/, "").split("/").pop();
      try {
        if (req.method !== "GET") return send(res, 405, "Not available", PROBLEM);
        const E = require("./lib/ebaySeller");
        const P = require("./lib/baygolfPoll");
        const ctl = (await db().doc(P.CTL).get()).data() || {};
        const now = Date.now();

        if (route === "start") {
          const k = String(req.query.k || "");
          const link = /^[A-Za-z0-9_-]{32,80}$/.test(k) ? await db().doc(`${LINKS}/${sha(k)}`).get() : null;
          const ld = link && link.exists ? link.data() : null;
          if (!ld || ld.usedAt || !(ld.expiresAt && ld.expiresAt.toMillis() > now)) return send(res, 404, "This link is no longer valid", PROBLEM);
          if (!ctl.ruName) return send(res, 503, "Not ready yet", "<p>The eBay connection is still being set up. Please try again later.</p>");
          const state = crypto.randomBytes(24).toString("base64url");
          await db().doc(`${STATES}/${sha(state)}`).set({linkId: link.id, createdAt: admin.firestore.FieldValue.serverTimestamp(), expiresAtMs: now + STATE_TTL_MS});
          return res.redirect(302, E.consentUrl({appId: keys().appId, ruName: ctl.ruName, state, scopes: ctl.scopes || E.SCOPES}));
        }

        if (route === "callback") {
          const code = String(req.query.code || ""); const state = String(req.query.state || "");
          const sref = db().doc(`${STATES}/${sha(state)}`);
          const sd = state ? (await sref.get()).data() : null;
          if (!sd || sd.usedAt || !(sd.expiresAtMs > now)) return send(res, 400, "That took too long", PROBLEM);
          if (!code) return send(res, 200, "Not connected", "<p>eBay did not confirm the connection, so nothing was connected and nothing has changed.</p>" + PROBLEM);
          await sref.update({usedAt: admin.firestore.FieldValue.serverTimestamp()}); // a state works once
          const t = await E.exchangeCode(keys(), {code, ruName: ctl.ruName});
          await require("./lib/secretStore").addVersion(REFRESH_SECRET, t.refreshToken);
          await db().doc(P.CONN).set({connected: true, connectedAt: admin.firestore.FieldValue.serverTimestamp(), scopes: ctl.scopes || E.SCOPES,
            refreshExpiresAtMs: t.refreshExpiresInSec ? now + t.refreshExpiresInSec * 1000 : null, tokenOk: true, verified: false, mismatch: false, linkId: sd.linkId}, {merge: true});
          await db().doc(`${LINKS}/${sd.linkId}`).set({usedAt: admin.firestore.FieldValue.serverTimestamp()}, {merge: true});
          await opsAlert("info", "Bay Golf: Matt connected his eBay account (read-only). Poll starts in dry-run mode.", {});
          return send(res, 200, "Your eBay store is connected", "<p>Thanks, Matt. TeeBox can now see when one of your eBay listings sells or ends, and will take the matching TeeBox listing down within minutes.</p>" +
            "<p><small>This is read-only: TeeBox cannot change, end or create anything on eBay. You can disconnect at any time in eBay under Account → Permissions (third-party app access).</small></p><p>You can close this page.</p>");
        }

        if (route === "declined") return send(res, 200, "Not connected", "<p>You chose not to connect, so nothing has changed.</p>" + PROBLEM);
        return send(res, 404, "Not found", PROBLEM);
      } catch (e) {
        logger.error("ebayConnect failed", {route, why: String((e && e.message) || e).slice(0, 200)});
        await opsAlert("error", "Bay Golf eBay connect page failed", {route, why: String((e && e.message) || e).slice(0, 200)});
        return send(res, 500, "Something went wrong", PROBLEM);
      }
    });

const baygolfEbayPoll = onSchedule(
    {schedule: "every 10 minutes", timeZone: "America/Chicago", region: "us-central1", memory: "256MiB", timeoutSeconds: 300, maxInstances: 1,
      secrets: [EBAY_APP_ID, EBAY_CERT_ID, OPS_ALERT_WEBHOOK]},
    async () => {
      const P = require("./lib/baygolfPoll");
      const FieldValue = admin.firestore.FieldValue;
      const d = db();
      try {
        // Cheap exits first: no eBay or Secret Manager call until a seller is actually connected.
        const [ctl, conn] = await Promise.all([d.doc(P.CTL).get(), d.doc(P.CONN).get()]);
        if ((ctl.data() || {}).enabled === false || !(conn.data() || {}).connected || (conn.data() || {}).mismatch) return;
        const E = require("./lib/ebaySeller");
        const {checkItem} = require("./lib/ebayBrowse");
        const c = ctl.data() || {};
        const refresh = await require("./lib/secretStore").readLatest(REFRESH_SECRET);
        const token = await E.accessToken(keys(), refresh, c.scopes || E.SCOPES);
        const ctx = {token, endpoint: c.graphqlEndpoint || E.GRAPHQL};
        const out = await P.runPoll({db: d, FieldValue, checkItem: (id) => checkItem(id, {...keys(), timeoutMs: 8000}),
          seller: {endedBetween: (a, b) => E.endedBetween(ctx, a, b), allActive: () => E.allActive(ctx)}});
        logger.info("baygolfEbayPoll", {mode: out.mode, ended: out.ended, candidates: out.candidates, removed: out.removed.length, wouldRemove: out.wouldRemove.length,
          unconfirmed: out.unconfirmed.length, sweep: out.sweep, stoppedBy: out.stoppedBy});
        for (const a of out.alerts) await opsAlert(a.level, a.title, a.detail);
        if (out.removed.length || out.midCheckout.length) {
          await opsAlert("warn", `Bay Golf: ${out.removed.length} listing(s) removed, sold/ended on eBay (seller feed)`,
              {removed: out.removed.map((r) => `${r.itemId} ${r.title}`).slice(0, 20), midCheckout: out.midCheckout.map((r) => r.itemId)});
        }
      } catch (e) {
        logger.error("baygolfEbayPoll failed", {why: String((e && e.message) || e).slice(0, 200)});
        const a = await P.recordFailure(d, FieldValue, e).catch(() => null);
        if (a) await opsAlert(a.level, a.title, a.detail);
      }
    });

module.exports = {ebayConnect, baygolfEbayPoll};

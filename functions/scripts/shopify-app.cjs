#!/usr/bin/env node
"use strict";
// Shopify sync: the owner's app registry and test lists. Admin only (uses your
// gcloud ADC). Logic: lib/shopify/registry.js.
//
//   node scripts/shopify-app.cjs --project teebox-market register teebox-sync-test.myshopify.com \
//        --client-id <CLIENT_ID_FROM_DEV_DASHBOARD> --uid <teeboxUid> [--secret-name shopify-app-teebox-sync-test]
//   node scripts/shopify-app.cjs --project teebox-market list
//   node scripts/shopify-app.cjs --project teebox-market disable teebox-sync-test.myshopify.com "reason"
//   node scripts/shopify-app.cjs --project teebox-market enable teebox-sync-test.myshopify.com
//   node scripts/shopify-app.cjs --project teebox-market allow teebox-sync-test.myshopify.com <teeboxUid>
//   node scripts/shopify-app.cjs --project teebox-market disallow teebox-sync-test.myshopify.com <teeboxUid>
//   node scripts/shopify-app.cjs --project teebox-market pause | unpause
//   node scripts/shopify-app.cjs --project teebox-market markup teebox-sync-test.myshopify.com 5.5
//
// The client SECRET is never passed to, read by or printed by this script: it
// lives only in Secret Manager under the --secret-name (default
// shopify-app-<shop name>). The registry stores that name. The client ID is
// not secret but is always passed as an argument, never written into code.
// While SHOPIFY_SYNC_OPEN is false a shop works only when it is registered AND
// allowed (shop in testShops, its --uid in testUids).
// --project is required. Set FIRESTORE_EMULATOR_HOST to run against the emulator.

const admin = require("firebase-admin");
const registry = require("../lib/shopify/registry");

const argv = process.argv.slice(2);
function flag(name) {
  const i = argv.indexOf("--" + name);
  return i < 0 ? "" : String(argv.splice(i, 2)[1] || "");
}
const project = flag("project");
const clientId = flag("client-id");
const uidFlag = flag("uid");
const secretName = flag("secret-name");
if (!project) { console.error("--project <id> is required"); process.exit(2); }
const [cmd, shop, ...rest] = argv;

admin.initializeApp({projectId: project});
const db = admin.firestore();
const now = admin.firestore.FieldValue.serverTimestamp();

(async () => {
  switch (cmd) {
    case "register": {
      const r = await registry.register(db, {shop, clientId, secretName, expectedUid: uidFlag, now});
      console.log(`${r.created ? "registered" : "updated"} ${r.shop}; client secret is read from Secret Manager "${r.secretName}". ` +
        `Next: allow ${r.shop} <uid> to put it on the test lists.`);
      break;
    }
    case "list": {
      for (const a of await registry.list(db)) {
        console.log(`${a.shop}  ${a.status}  clientId=${a.clientId}  secret=${a.secretName}  uid=${a.expectedUid}  markup=${a.priceMarkupPct || 0}%`);
      }
      const cfg = await db.doc("config/shopifySync").get();
      const c = cfg.exists ? cfg.data() : {};
      console.log(`test shops: ${(c.testShops || []).join(", ") || "(none)"}; test uids: ${(c.testUids || []).length}; paused: ${c.paused !== false}`);
      break;
    }
    case "disable": case "enable": {
      const r = await registry.setStatus(db, {shop, status: cmd === "disable" ? "disabled" : "registered", reason: rest.join(" "), now});
      console.log(`${r.shop} is now ${r.status}${r.status === "disabled" ? " (every Shopify endpoint refuses it)" : ""}`);
      break;
    }
    case "allow": case "disallow": {
      const r = await registry.setTestAccess(db, {shop, uid: rest[0], allow: cmd === "allow", now});
      console.log(`test shops: ${r.testShops.join(", ") || "(none)"}; test uids: ${r.testUids.length}; paused: ${r.paused}`);
      break;
    }
    case "markup": {
      const r = await registry.setMarkup(db, {shop, pct: rest[0], now});
      console.log(`${r.shop} price markup is now ${r.priceMarkupPct}% (0 = Shopify price unchanged). ` +
        "Already-listed items pick it up on the next product update or reconcile.");
      break;
    }
    case "pause": case "unpause": {
      const r = await registry.setPaused(db, {paused: cmd === "pause", now});
      console.log(`Shopify sync writes ${r.paused ? "paused" : "allowed"}`);
      break;
    }
    default:
      console.error("commands: register | list | disable | enable | allow | disallow | pause | unpause | markup");
      process.exit(2);
  }
})().catch((e) => { console.error("error:", e.message); process.exit(1); });

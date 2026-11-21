#!/usr/bin/env node
"use strict";
// Issue and manage Seller API partners. Admin only (uses your gcloud ADC).
//
//   node scripts/api-partner.cjs --project teebox-sandbox create vendoo "Vendoo" dev@vendoo.example
//   node scripts/api-partner.cjs --project teebox-sandbox rotate vendoo
//   node scripts/api-partner.cjs --project teebox-market  disable vendoo "reason"   # KILL SWITCH
//   node scripts/api-partner.cjs --project teebox-market  enable vendoo
//   node scripts/api-partner.cjs --project teebox-sandbox list
//   node scripts/api-partner.cjs --project teebox-sandbox test-connection vendoo <sellerUid>
//
// Keys are NEVER printed. A new key is written to
// ~/Desktop/teebox-private/partner-keys/<project>-<partner>.txt (mode 600)
// for you to send to the partner over a secure channel, then delete.
// --project is required, so a live key can't be issued by accident.
// Set FIRESTORE_EMULATOR_HOST to run against the emulator.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const admin = require("firebase-admin");
const keys = require("../lib/sellerApiKeys");
const config = require("../lib/sellerApiConfig");

const argv = process.argv.slice(2);
const pi = argv.indexOf("--project");
if (pi < 0 || !argv[pi + 1]) {
  console.error("--project <teebox-sandbox|teebox-market> is required"); process.exit(2);
}
const project = argv[pi + 1];
argv.splice(pi, 2);
const [cmd, partnerId, ...rest] = argv;

admin.initializeApp({projectId: project});
const db = admin.firestore();
const cfg = config.resolve({GCLOUD_PROJECT: project});
const d = {db, FieldValue: admin.firestore.FieldValue, cfg};

function saveKey(kind, id, key) {
  const dir = path.join(os.homedir(), "Desktop", "teebox-private", "partner-keys");
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const f = path.join(dir, `${project}-${id}${kind === "connection" ? "-test-connection" : ""}.txt`);
  fs.writeFileSync(f, key + "\n", {mode: 0o600});
  return f;
}

(async () => {
  switch (cmd) {
    case "create": {
      const [name, email] = rest;
      const r = await keys.createPartner(d, {partnerId, name, contactEmail: email});
      console.log(`created partner ${r.partnerId} (${cfg.mode}); key saved to ${saveKey("partner", r.partnerId, r.key)}`);
      break;
    }
    case "rotate": {
      const r = await keys.rotatePartnerKey(d, {partnerId});
      console.log(`rotated ${r.partnerId}; old key stopped working; new key saved to ${saveKey("partner", r.partnerId, r.key)}`);
      break;
    }
    case "disable": case "enable": {
      const r = await keys.setPartnerStatus(d, {partnerId, status: cmd === "disable" ? "disabled" : "active", reason: rest.join(" ")});
      console.log(`${r.partnerId} is now ${r.status}${r.status === "disabled" ? " (its key and every seller connection made for it are refused)" : ""}`);
      break;
    }
    case "list": {
      const s = await db.collection("apiPartners").get();
      for (const p of s.docs) {
        const n = await db.collection("apiConnections").where("partnerId", "==", p.id).where("status", "==", "active").count().get();
        console.log(`${p.id}\t${p.data().status}\t${p.data().name}\tkey …${p.data().keyLast4}\t${n.data().count} active connections`);
      }
      break;
    }
    case "test-connection": {
      // Sandbox only: make a connection key for a sample seller so a partner
      // can start without signing in to the sandbox storefront.
      if (cfg.live) throw new Error("test-connection is sandbox only");
      const [uid] = rest;
      if (!uid) throw new Error("usage: test-connection <partnerId> <sellerUid>");
      const r = await keys.createConnection(d, {uid, partnerId});
      console.log(`connection ${r.connectionId} for ${uid}; key saved to ${saveKey("connection", partnerId, r.key)}`);
      break;
    }
    default:
      console.error("commands: create | rotate | disable | enable | list | test-connection"); process.exit(2);
  }
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });

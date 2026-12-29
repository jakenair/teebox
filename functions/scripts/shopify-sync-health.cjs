#!/usr/bin/env node
"use strict";
// Read-only per-seller Shopify two-way sync health check.
// NEVER writes to Firestore or Shopify.
//
// Usage:
//   node scripts/shopify-sync-health.cjs --project teebox-market --shop sticksngrips.myshopify.com
//   node scripts/shopify-sync-health.cjs --project teebox-market --all
//   node scripts/shopify-sync-health.cjs --project teebox-market --all --json
//   node scripts/shopify-sync-health.cjs --project teebox-market --shop sticksngrips.myshopify.com --strict
//
// Optional flags:
//   --json                  Print machine-readable JSON output
//   --strict                Exit 1 on WARN as well as FAIL (default: exit 0 on PASS/WARN, 1 on FAIL)
//   --warn-zero-markup      Warn when shopifyApps/{shop}.priceMarkupPct is 0%
//   --check-live-webhooks   Also query live Shopify webhook subscriptions (read-only GraphQL)

const admin = require("firebase-admin");
const {initializeCliFirestore} = require("./firebase-cli-admin.cjs");
const {normalizeShop} = require("../lib/shopify/oauth");
const {makeKeyring} = require("../lib/shopify/tokenCrypto");
const {SECRET_NAME_RE} = require("../lib/shopify/docs");
const shopApi = require("../lib/shopify/shopApi");
const hc = require("../lib/shopify/healthCheck");

const argv = process.argv.slice(2);
function flag(name) {
  const i = argv.indexOf("--" + name);
  return i < 0 ? "" : String(argv.splice(i, 2)[1] || "");
}
function hasFlag(name) {
  const i = argv.indexOf("--" + name);
  if (i < 0) return false;
  argv.splice(i, 1);
  return true;
}

if (hasFlag("help") || hasFlag("h")) {
  console.log("Usage: node scripts/shopify-sync-health.cjs --project <id> (--shop <shop>.myshopify.com | --all) [--json] [--strict] [--warn-zero-markup] [--check-live-webhooks]");
  process.exit(0);
}

const project = flag("project");
const rawShop = flag("shop");
const all = hasFlag("all");
const asJson = hasFlag("json");
const strict = hasFlag("strict");
const warnZeroMarkup = hasFlag("warn-zero-markup");
const checkLiveWebhooks = hasFlag("check-live-webhooks");

if (!project) { console.error("--project <id> is required"); process.exit(2); }
if (!all && !rawShop) { console.error("pass either --shop <shop>.myshopify.com or --all"); process.exit(2); }
if (all && rawShop) { console.error("pass --shop or --all, not both"); process.exit(2); }

const targetShop = rawShop ? normalizeShop(rawShop) : null;
if (rawShop && !targetShop) { console.error("invalid --shop domain (expected <name>.myshopify.com)"); process.exit(2); }

const db = initializeCliFirestore(admin, project);

async function readSecret(name) {
  const {GoogleAuth} = require("google-auth-library");
  const auth = new GoogleAuth({scopes: ["https://www.googleapis.com/auth/cloud-platform"]});
  const client = await auth.getClient();
  const res = await client.request({
    url: `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${name}/versions/latest:access`,
    timeout: 10000,
  });
  return Buffer.from(res.data.payload.data, "base64").toString("utf8").trim();
}

async function loadSellerListings(uid) {
  if (!uid) return [];
  const [pubSnap, privSnap] = await Promise.all([
    db.collection("listings").where("sellerId", "==", uid).get(),
    db.collection("listingsPrivate").where("sellerId", "==", uid).get(),
  ]);
  const byId = new Map();
  for (const d of pubSnap.docs) byId.set(d.id, {id: d.id, ...d.data()});
  for (const d of privSnap.docs) {
    const {_vault, ...rest} = d.data() || {};
    byId.set(d.id, {id: d.id, ...rest});
  }
  return Array.from(byId.values());
}

async function fetchLiveSubscriptions(shop) {
  const tokenKey = process.env.SHOPIFY_TOKEN_KEY || await readSecret("SHOPIFY_TOKEN_KEY");
  const keyring = makeKeyring([tokenKey]);
  const secretCache = new Map();
  const deps = {
    db,
    now: () => Date.now(),
    serverNow: () => admin.firestore.FieldValue.serverTimestamp(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    fetch: (...a) => fetch(...a),
    keyring: () => keyring,
    holder: "health-check-cli",
    getAppSecret: async (name) => {
      if (!SECRET_NAME_RE.test(String(name || ""))) throw new Error("bad secret name");
      if (secretCache.has(name)) return secretCache.get(name);
      const val = await readSecret(name);
      secretCache.set(name, val);
      return val;
    },
  };
  return shopApi.listSubscriptions(deps, shop);
}

async function inspectShop(shop, cfg, allRestocks, allDoubleSales, nowMs) {
  const [appSnap, connSnap, itemsSnap, linksSnap, logsSnap] = await Promise.all([
    db.doc(`shopifyApps/${shop}`).get(),
    db.doc(`shopifyConnections/${shop}`).get(),
    db.collection("shopifyItems").where("shopDomain", "==", shop).get(),
    db.collection("shopifyLinks").where("shopDomain", "==", shop).get(),
    db.collection("shopifySyncLog").where("shopDomain", "==", shop).get(),
  ]);

  const app = appSnap.exists ? appSnap.data() : null;
  const connection = connSnap.exists ? connSnap.data() : null;
  const uid = (connection && connection.uid) || (app && app.expectedUid) || null;
  const listings = await loadSellerListings(uid);
  const linkedListingIds = new Set(linksSnap.docs.map((d) => d.id));
  const items = itemsSnap.docs.map((d) => ({id: d.id, ...d.data()}));
  const syncLogs = logsSnap.docs.map((d) => ({id: d.id, ...d.data()}));

  // Filter restockRequests and doubleSales to this shop (by shopDomain or linked listingId).
  const restockRequests = allRestocks.filter((r) =>
    r.shopDomain === shop || (r.listingId && linkedListingIds.has(String(r.listingId)))
  );
  const doubleSales = allDoubleSales.filter((d) =>
    d.shopDomain === shop || (d.listingId && linkedListingIds.has(String(d.listingId)))
  );

  let liveSubscriptions = null;
  if (checkLiveWebhooks && connection && connection.status === "active") {
    try {
      liveSubscriptions = await fetchLiveSubscriptions(shop);
    } catch (e) {
      liveSubscriptions = null;
      if (!asJson) console.error(`[note] live webhook check skipped for ${shop}: ${e.message}`);
    }
  }

  return hc.evaluateShopHealth(
      {shop, cfg, app, connection, listings, linkedListingIds, items, restockRequests, doubleSales, syncLogs, liveSubscriptions},
      {nowMs, warnZeroMarkup}
  );
}

(async () => {
  const nowMs = Date.now();
  const [cfgSnap, restocksSnap, dsSnap] = await Promise.all([
    db.doc("config/shopifySync").get(),
    db.collection("shopifyRestockRequests").where("status", "in", ["pending", "failed"]).get(),
    db.collection("shopifyDoubleSales").where("open", "==", true).get(),
  ]);
  const cfg = cfgSnap.exists ? cfgSnap.data() : undefined;
  const allRestocks = restocksSnap.docs.map((d) => ({id: d.id, ...d.data()}));
  const allDoubleSales = dsSnap.docs.map((d) => ({id: d.id, ...d.data()}));

  let shops = [];
  if (targetShop) {
    shops = [targetShop];
  } else {
    const [appsSnap, connsSnap] = await Promise.all([
      db.collection("shopifyApps").get(),
      db.collection("shopifyConnections").get(),
    ]);
    const set = new Set([
      ...appsSnap.docs.map((d) => d.id),
      ...connsSnap.docs.map((d) => d.id),
    ]);
    shops = Array.from(set).sort();
  }

  const reports = [];
  for (const s of shops) {
    reports.push(await inspectShop(s, cfg, allRestocks, allDoubleSales, nowMs));
  }

  if (asJson) {
    console.log(JSON.stringify({project, checkedAtMs: nowMs, strict, reports}, null, 2));
  } else if (!reports.length) {
    console.log(`No Shopify shops registered or connected in project "${project}".`);
  } else {
    console.log(hc.formatTextReport(reports));
  }

  process.exit(hc.exitCodeForReports(reports, {strict}));
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});

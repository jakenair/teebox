#!/usr/bin/env node
"use strict";
// Link a seller's existing source:"csv" TeeBox listings (public + hidden
// listingsPrivate) to live Shopify inventory items so two-way sync covers them
// without re-importing or overwriting existing TeeBox prices.
//
// Dry-run by default; requires --apply to write to Firestore.
//
// Usage:
//   # Dry-run against live Shopify store (after OAuth install):
//   node scripts/link-csv-to-shopify.cjs --project teebox-market --shop sticksngrips.myshopify.com [--uid <sellerUid>]
//
//   # Offline dry-run preview against a Shopify product export CSV (before OAuth install):
//   node scripts/link-csv-to-shopify.cjs --project teebox-market --shop sticksngrips.myshopify.com --uid <sellerUid> --csv /path/to/products_export.csv
//
//   # Apply links to Firestore (idempotent; skips already-linked listings):
//   node scripts/link-csv-to-shopify.cjs --project teebox-market --shop sticksngrips.myshopify.com --apply
//
// Optional flags:
//   --json                 Print machine-readable JSON report
//   --include-all-sources  Include non-csv listings too (default: source === "csv" only)

const fs = require("node:fs");
const admin = require("firebase-admin");
const {initializeCliFirestore} = require("./firebase-cli-admin.cjs");
const {normalizeShop} = require("../lib/shopify/oauth");
const {makeKeyring} = require("../lib/shopify/tokenCrypto");
const {SECRET_NAME_RE} = require("../lib/shopify/docs");
const {markupFromApp} = require("../lib/shopify/markup");
const shopApi = require("../lib/shopify/shopApi");
const linker = require("../lib/shopify/csvLinker");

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
  console.log("Usage: node scripts/link-csv-to-shopify.cjs --project <id> --shop <shop>.myshopify.com [--uid <uid>] [--csv <export.csv>] [--apply] [--json]");
  process.exit(0);
}

const project = flag("project");
const rawShop = flag("shop");
const uidArg = flag("uid");
const csvPath = flag("csv");
const apply = hasFlag("apply");
const asJson = hasFlag("json");
const includeAllSources = hasFlag("include-all-sources");

if (!project) { console.error("--project <id> is required"); process.exit(2); }
const shop = normalizeShop(rawShop);
if (!shop) { console.error("--shop <shop>.myshopify.com is required"); process.exit(2); }
if (csvPath && apply) {
  console.error("--apply cannot be combined with --csv (offline CSV mode has no Shopify inventoryItemGids; dry-run only)");
  process.exit(2);
}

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

/** Read seller's public listings + vaulted listingsPrivate, merging so private docs replace placeholders. */
async function loadSellerListings(uid) {
  const [pubSnap, privSnap] = await Promise.all([
    db.collection("listings").where("sellerId", "==", uid).get(),
    db.collection("listingsPrivate").where("sellerId", "==", uid).get(),
  ]);
  const byId = new Map();
  for (const d of pubSnap.docs) {
    byId.set(d.id, {id: d.id, ...d.data(), _fromVault: false});
  }
  for (const d of privSnap.docs) {
    const data = d.data() || {};
    const {_vault, ...rest} = data;
    byId.set(d.id, {id: d.id, ...rest, _fromVault: true});
  }
  return Array.from(byId.values());
}

/** Page through all live Shopify products via shopApi.productsPage. */
async function fetchLiveShopifyCandidates(locationGid) {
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
    holder: "csv-linker-cli",
    getAppSecret: async (name) => {
      if (!SECRET_NAME_RE.test(String(name || ""))) throw new Error("bad secret name");
      if (secretCache.has(name)) return secretCache.get(name);
      const val = await readSecret(name);
      secretCache.set(name, val);
      return val;
    },
  };
  const products = [];
  let after = null;
  let pages = 0;
  do {
    const page = await shopApi.productsPage(deps, {shop, locationGid, after});
    products.push(...page.products);
    after = page.hasNextPage ? page.endCursor : null;
    pages++;
  } while (after && pages < 500);
  return linker.flattenShopifyProducts(products);
}

(async () => {
  const [appSnap, connSnap] = await Promise.all([
    db.doc(`shopifyApps/${shop}`).get(),
    db.doc(`shopifyConnections/${shop}`).get(),
  ]);
  const app = appSnap.exists ? appSnap.data() : null;
  const conn = connSnap.exists ? connSnap.data() : null;
  const uid = uidArg || (conn && conn.uid) || (app && app.expectedUid) || "";
  if (!uid) {
    console.error(`Could not resolve seller uid for ${shop}; pass --uid <sellerUid>`);
    process.exit(2);
  }
  const pct = markupFromApp(app);

  let candidates;
  if (csvPath) {
    const text = fs.readFileSync(csvPath, "utf8");
    candidates = linker.parseShopifyCsv(text);
  } else {
    if (!conn || !conn.locationGid) {
      console.error(`shopifyConnections/${shop} is missing or has no locationGid (install app first, or pass --csv for offline preview)`);
      process.exit(1);
    }
    candidates = await fetchLiveShopifyCandidates(conn.locationGid);
  }

  const [listings, linksSnap, itemsSnap] = await Promise.all([
    loadSellerListings(uid),
    db.collection("shopifyLinks").where("uid", "==", uid).get(),
    db.collection("shopifyItems").where("shopDomain", "==", shop).get(),
  ]);

  const linkedListingIds = new Set(linksSnap.docs.map((d) => d.id));
  const linkedItemIds = new Set();
  for (const d of itemsSnap.docs) {
    const it = d.data() || {};
    if (it.listingId) linkedItemIds.add(d.id);
  }

  const plan = linker.planLinks({
    listings,
    candidates,
    linkedListingIds,
    linkedItemIds,
    shopDomain: shop,
    priceMarkupPct: pct,
    includeAllSources,
  });

  const listingsById = new Map(listings.map((l) => [String(l.id), l]));
  const applied = {written: 0, skippedExisting: 0};

  if (apply && plan.matches.length) {
    const now = admin.firestore.FieldValue.serverTimestamp();
    for (const match of plan.matches) {
      const built = linker.buildLinkedDocs({
        match,
        listing: listingsById.get(match.listingId),
        shopDomain: shop,
        uid,
        now,
      });
      const linkRef = db.doc(`shopifyLinks/${built.listingId}`);
      const itemRef = db.doc(`shopifyItems/${built.itemId}`);
      const wrote = await db.runTransaction(async (tx) => {
        const [ls, is] = await Promise.all([tx.get(linkRef), tx.get(itemRef)]);
        if (ls.exists) return false;
        if (is.exists && is.data() && is.data().listingId && is.data().listingId !== built.listingId) return false;
        tx.set(linkRef, built.linkDoc);
        tx.set(itemRef, built.itemDoc, {merge: true});
        return true;
      });
      if (wrote) applied.written++; else applied.skippedExisting++;
    }
  }

  if (asJson) {
    console.log(JSON.stringify({
      shop,
      uid,
      mode: csvPath ? "offline_csv_dry_run" : (apply ? "apply" : "dry_run"),
      summary: plan.summary,
      applied: apply ? applied : null,
      matches: plan.matches.map((m) => ({
        listingId: m.listingId,
        listingTitle: m.listingTitle,
        listingStatus: m.listingStatus,
        method: m.method,
        itemId: m.itemId,
        handle: m.candidate.handle || null,
        sku: m.candidate.sku || null,
        listingPrice: m.listingPrice,
        shopifyPrice: m.shopifyPrice,
        expectedPrice: m.expectedPrice,
        markupWarning: m.markupWarning,
      })),
      ambiguous: plan.ambiguous,
      unmatched: plan.unmatched,
      skipped: plan.skipped,
    }, null, 2));
    return;
  }

  const s = plan.summary;
  console.log(`=== CSV-to-Shopify Linker: ${shop} (uid=${uid}) ===`);
  console.log(`Mode: ${csvPath ? "OFFLINE CSV DRY-RUN" : (apply ? "APPLY" : "DRY-RUN")} | configured markup: ${s.priceMarkupPct}%`);
  console.log(`Listings: ${s.totalListings} total, ${s.eligibleListings} eligible, ${s.skipped} skipped | Shopify variants: ${s.totalCandidates} (${s.alreadyLinkedCandidates} already linked)`);
  console.log(`Matched: ${s.matched} (handle=${s.byMethod.handle}, handle+sku=${s.byMethod["handle+sku"]}, handle+title=${s.byMethod["handle+title"]}, sku=${s.byMethod.sku}, title=${s.byMethod.title})`);
  console.log(`Ambiguous (not linked): ${s.ambiguous} | Unmatched: ${s.unmatched} | Price/markup warnings: ${s.markupWarnings}`);

  if (s.markupWarnings > 0) {
    console.log("\nPrice/markup warnings (first 10):");
    for (const m of plan.matches.filter((x) => x.markupWarning).slice(0, 10)) {
      console.log(`  - ${m.listingId} "${m.listingTitle.slice(0, 50)}": TeeBox $${m.listingPrice} vs Shopify $${m.shopifyPrice} (+ ${s.priceMarkupPct}% = $${m.expectedPrice})`);
    }
  }
  if (plan.ambiguous.length) {
    console.log("\nAmbiguous (never auto-linked, first 10):");
    for (const a of plan.ambiguous.slice(0, 10)) {
      console.log(`  - ${a.listingId} "${a.listingTitle.slice(0, 50)}": ${a.reason} (${a.detail})`);
    }
  }
  if (plan.unmatched.length) {
    console.log("\nUnmatched (first 10):");
    for (const u of plan.unmatched.slice(0, 10)) {
      console.log(`  - ${u.listingId} [${u.listingStatus}] "${u.listingTitle.slice(0, 60)}"`);
    }
  }
  if (apply) {
    console.log(`\nApplied: wrote ${applied.written} links/items (skipped ${applied.skippedExisting} already linked). Listing prices untouched.`);
  } else {
    console.log("\nDry run: nothing written to Firestore (add --apply with a live connection to write).");
  }
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});

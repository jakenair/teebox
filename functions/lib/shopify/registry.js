"use strict";
// The owner's Shopify app registry (shopifyApps/{shopDomain}) and the
// test-store lists (config/shopifySync). Used by scripts/shopify-app.cjs; the
// database is passed in so it is unit-tested with a fake. Holds no secret:
// the registry stores only the NAME of the Secret Manager secret that holds
// the app's client secret.

const {normalizeShop} = require("./oauth");
const docs = require("./docs");
const {markupPct, MAX_MARKUP_PCT} = require("./markup");

const PLACEHOLDER_RE = /^(<.*>|.*(paste|todo|placeholder|client[_-]?id|xxx).*)$/i;

/** Register (or re-register) one shop's custom app. Status becomes "registered". */
async function register(db, {shop, clientId, secretName, expectedUid, now}) {
  const s = normalizeShop(shop);
  if (!s) throw new Error("shop must be a <name>.myshopify.com domain");
  const cid = String(clientId || "").trim();
  if (!cid || PLACEHOLDER_RE.test(cid)) throw new Error("--client-id is required (the app's Client ID from the Dev Dashboard)");
  const name = String(secretName || `shopify-app-${docs.shopKey(s)}`);
  const uid = String(expectedUid || "").trim();
  if (!uid) throw new Error("--uid is required (the TeeBox account allowed to connect this shop)");
  const ref = db.doc(`shopifyApps/${s}`);
  const prev = await ref.get();
  const doc = {shopDomain: s, clientId: cid, secretName: name, expectedUid: uid, distribution: "custom", status: "registered",
    updatedAt: now, ...(prev.exists ? {} : {createdAt: now})};
  const v = docs.validateAppRegistry(doc, s);
  if (!v.ok) throw new Error("invalid registry row: " + v.errors.join(", "));
  await ref.set(doc, {merge: true});
  return {shop: s, secretName: name, created: !prev.exists};
}

async function setStatus(db, {shop, status, reason, now}) {
  const s = normalizeShop(shop);
  if (!s) throw new Error("shop must be a <name>.myshopify.com domain");
  if (!["registered", "disabled"].includes(status)) throw new Error("status must be registered or disabled");
  const ref = db.doc(`shopifyApps/${s}`);
  if (!(await ref.get()).exists) throw new Error(`no registry row for ${s}`);
  await ref.update({status, statusReason: String(reason || "").slice(0, 200), updatedAt: now});
  return {shop: s, status};
}

/** Registry rows, safe to print (no secret exists here to print). */
async function list(db) {
  const snap = await db.collection("shopifyApps").get();
  return snap.docs.map((d) => {
    const a = d.data();
    return {shop: d.id, status: a.status, clientId: a.clientId, secretName: a.secretName, expectedUid: a.expectedUid || null,
      priceMarkupPct: markupPct(a.priceMarkupPct)};
  }).sort((a, b) => a.shop.localeCompare(b.shop));
}

/** Add or remove a shop and/or uid on the test lists in config/shopifySync. */
async function setTestAccess(db, {shop, uid, allow, now}) {
  const s = shop ? normalizeShop(shop) : null;
  if (shop && !s) throw new Error("shop must be a <name>.myshopify.com domain");
  const ref = db.doc("config/shopifySync");
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = snap.exists ? snap.data() : {};
    const shops = new Set(Array.isArray(cur.testShops) ? cur.testShops : []);
    const uids = new Set(Array.isArray(cur.testUids) ? cur.testUids : []);
    if (s) allow ? shops.add(s) : shops.delete(s);
    if (uid) allow ? uids.add(String(uid)) : uids.delete(String(uid));
    // A new config document starts paused (no listing writes) until the owner clears it.
    const out = {testShops: [...shops].sort(), testUids: [...uids].sort(), paused: cur.paused !== false, updatedAt: now};
    tx.set(ref, out, {merge: true});
    return {testShops: out.testShops, testUids: out.testUids, paused: out.paused};
  });
}

async function setPaused(db, {paused, now}) {
  await db.doc("config/shopifySync").set({paused: paused === true, updatedAt: now}, {merge: true});
  return {paused: paused === true};
}


/**
 * Set the optional per-shop price markup (percent). 0 clears it.
 * Rejects negative, non-numeric and values above MAX_MARKUP_PCT.
 */
async function setMarkup(db, {shop, pct, now}) {
  const s = normalizeShop(shop);
  if (!s) throw new Error("shop must be a <name>.myshopify.com domain");
  const raw = String(pct == null ? "" : pct).trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error("markup must be a number from 0 to " + MAX_MARKUP_PCT);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_MARKUP_PCT) throw new Error("markup must be a number from 0 to " + MAX_MARKUP_PCT);
  const ref = db.doc(`shopifyApps/${s}`);
  if (!(await ref.get()).exists) throw new Error(`no registry row for ${s}`);
  await ref.set({priceMarkupPct: n, updatedAt: now}, {merge: true});
  return {shop: s, priceMarkupPct: n};
}

module.exports = {register, setStatus, list, setTestAccess, setPaused, setMarkup, PLACEHOLDER_RE};

/**
 * functions/searchListings.js — search over every live listing (2026-12-14).
 *
 *   GET /searchListings?q=scotty&cat=putter&brand=Ping   (all optional)
 *   -> {total, items: [card, …], shops: [{id, name, avatar, listings}]}   best match first with q, else newest first; shops only with q
 *
 * With &log=1 (sent once when a search has settled) the answer is empty and the
 * search is counted for the Admin page, without anything about who searched.
 *
 * Otherwise public and read-only: it returns only what a listing card already shows.
 * Each instance keeps the live catalog in memory for CACHE_MS, so typing a
 * search costs no Firestore reads; a rebuild reads each live listing once.
 * A sold item can therefore show for up to a minute. Opening it reads the
 * live listing, and checkout enforces stock as always.
 */
const {onRequest} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const zlib = require("zlib");
const S = require("./lib/listingSearch");
const {isTestListingDoc} = require("./lib/testAccounts");
const searchLog = require("./lib/searchLog");

const CACHE_MS = 60 * 1000;
const MAX_SHOPS = 4;
let cache = {at: 0, entries: null, shops: []};
let loading = null;

async function loadEntries() {
  const snap = await admin.firestore().collection("listings")
      .where("status", "in", ["active", "pending"]).select(...S.FIELDS).get();
  const list = snap.docs.map((d) => S.toEntry(d.id, d.data(), isTestListingDoc)).filter(Boolean);
  return {list, shops: await loadShops([...new Set(list.map((e) => e.card.sellerId).filter(Boolean))])};
}

/** Public names of everyone with something for sale. Null (keep the last copy) if they can't be read. */
async function loadShops(uids) {
  if (!uids.length) return [];
  try {
    const db = admin.firestore();
    const [profiles, featured] = await Promise.all([
      db.getAll(...uids.map((u) => db.collection("profiles").doc(u)), {fieldMask: ["displayName", "avatarUrl", "avatarVariants"]}),
      db.collection("featuredShops").where("active", "==", true).get(),
    ]);
    const band = new Map(featured.docs.map((d) => [d.id, d.get("displayName")]));
    return profiles.map((p) => {
      const d = (p.exists && p.data()) || {};
      const sizes = Object.values(d.avatarVariants || {}).pop() || {};
      const stamp = Object.keys(d.avatarVariants || {}).pop();
      const fresh = stamp && String(d.avatarUrl || "").includes(stamp);
      return S.toShop(p.id, [band.get(p.id), d.displayName], (fresh && sizes.w96) || d.avatarUrl);
    }).filter(Boolean);
  } catch (e) {
    logger.warn("searchListings: shop names not loaded", {error: String(e && e.message || e)});
    return null;
  }
}

/** Live catalog, at most CACHE_MS old; one rebuild at a time; old copy on error. */
async function entries(now = Date.now(), load = loadEntries) {
  if (cache.entries && now - cache.at < CACHE_MS) return cache.entries;
  if (!loading) {
    loading = load().then((got) => {
      const list = Array.isArray(got) ? got : got.list;
      cache = {at: now, entries: list, shops: (!Array.isArray(got) && got.shops) || cache.shops};
      logger.info("searchListings: catalog loaded", {listings: list.length});
      return list;
    }).finally(() => {
      loading = null;
    });
  }
  try {
    return await loading;
  } catch (e) {
    if (!cache.entries) throw e;
    logger.warn("searchListings: reload failed, using the last copy", {error: String(e && e.message || e)});
    return cache.entries;
  }
}

const param = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

async function handle(req, res, load) {
  res.set("Access-Control-Allow-Origin", "*");
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.status(405).send("Method not allowed");
    return;
  }
  try {
    const q = param(req.query.q, S.MAX_QUERY);
    const all = await entries(Date.now(), load);
    const items = S.search(all, {q, cat: param(req.query.cat, 40), brand: param(req.query.brand, 80)}, cache.shops);
    if (req.query.log === "1") {
      if (q && req.method === "GET") await searchLog.record(admin, {q, results: items.length});
      res.set("Cache-Control", "no-store");
      res.status(204).end();
      return;
    }
    const out = {total: items.length, items};
    if (q) {
      out.shops = S.searchShops(cache.shops, q).slice(0, MAX_SHOPS).map((s) => ({id: s.id, name: s.name, avatar: s.avatar, named: s.fit === 2,
        listings: all.reduce((k, e) => k + (e.card.sellerId === s.id ? 1 : 0), 0)}));
    }
    const body = Buffer.from(JSON.stringify(out));
    res.set("Content-Type", "application/json; charset=utf-8");
    res.set("Cache-Control", "public, max-age=30");
    res.set("Vary", "Accept-Encoding");
    if (/\bgzip\b/.test(String(req.get("accept-encoding") || ""))) {
      res.set("Content-Encoding", "gzip");
      res.status(200).send(zlib.gzipSync(body));
    } else {
      res.status(200).send(body);
    }
  } catch (e) {
    logger.error("searchListings failed", {error: String(e && e.message || e)});
    res.set("Cache-Control", "no-store");
    res.status(500).json({error: "Search is unavailable right now."});
  }
}

exports.searchListings = onRequest(
    {region: "us-central1", memory: "512MiB", cpu: 1, concurrency: 40, timeoutSeconds: 30,
      maxInstances: 5, cors: false},
    (req, res) => handle(req, res));
exports._search = {handle, entries, CACHE_MS, reset: () => {
  cache = {at: 0, entries: null, shops: []};
}};

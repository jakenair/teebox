/**
 * functions/searchListings.js — search over every live listing (2026-12-14).
 *
 *   GET /searchListings?q=scotty&cat=putter&brand=Ping   (all optional)
 *   -> {total, items: [card, …]}   newest first
 *
 * Public and read-only: it returns only what a listing card already shows.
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

const CACHE_MS = 60 * 1000;
let cache = {at: 0, entries: null};
let loading = null;

async function loadEntries() {
  const snap = await admin.firestore().collection("listings")
      .where("status", "in", ["active", "pending"]).select(...S.FIELDS).get();
  return snap.docs.map((d) => S.toEntry(d.id, d.data(), isTestListingDoc)).filter(Boolean);
}

/** Live catalog, at most CACHE_MS old; one rebuild at a time; old copy on error. */
async function entries(now = Date.now(), load = loadEntries) {
  if (cache.entries && now - cache.at < CACHE_MS) return cache.entries;
  if (!loading) {
    loading = load().then((list) => {
      cache = {at: now, entries: list};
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
    const items = S.search(await entries(Date.now(), load), {
      q: param(req.query.q, S.MAX_QUERY), cat: param(req.query.cat, 40), brand: param(req.query.brand, 80)});
    const body = Buffer.from(JSON.stringify({total: items.length, items}));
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
  cache = {at: 0, entries: null};
}};

/**
 * functions/tiktokCatalog.js
 * ─────────────────────────────────────────────────────────────────────────
 * tiktokCatalog — the public TikTok catalog feed and its images (2026-11-23).
 *
 *   GET /feeds/tiktok.csv
 *   GET /feeds/tiktok/img/<listingId>/<hash>.jpg
 *
 * Both are Firebase Hosting rewrites on teebox-market.web.app (teeboxmarket.com
 * is GitHub Pages and cannot proxy). The same paths work on the function URL.
 *
 * WHY NO TOKEN: the first TikTok feed took ?token= and the schedule was saved
 * with the literal placeholder, so TikTok got a 404 every day from 11-17 to
 * 11-22. Every field here is already public on the listing page, so there is
 * nothing for a token to protect. metaFeed and tiktokFeed keep their tokens.
 *
 * WHY THE IMAGE ROUTE: listing photos are stored as WebP behind a
 * ?alt=media&token= URL even when the object is named .jpg. TikTok takes JPG
 * or PNG only. This route serves a real JPEG, at least 500px on each side, at
 * a URL that ends in .jpg. <hash> comes from the photo's URL, so a replaced
 * photo gets a new address and each address can be cached hard. The address
 * also carries the stored object's generation, so a file overwritten in place
 * gets a new one too.
 *
 * CONVERTED IMAGES ARE STORED (2026-11-23): the first request for an address
 * converts the photo and saves the JPEG under feed-cache/tiktok/; every later
 * request reads it. The listing is still checked on every request, so a
 * removed listing stops being served. storage.rules deny clients that path.
 *
 * Built from the live listings on each fetch (10 minute cache), so it never
 * needs a schedule of its own. Row rules are metaFeed's feedRow, unchanged.
 */

const {onRequest} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const crypto = require("crypto");
const {_feed: F} = require("./metaFeed");

const IMG_BASE = "https://teebox-market.web.app/feeds/tiktok/img";
// Named: a gcloud-created function has no storageBucket in FIREBASE_CONFIG.
const BUCKET = "teebox-market.firebasestorage.app";
const CACHE_PREFIX = "feed-cache/tiktok/";
const STALE_CACHE_DAYS = 2; // a stored JPEG no address points at is removed after this
const CACHE_SECONDS = 600;
const MAX_ROWS = 5000;
const TITLE_MAX = 150;
const MIN_SIDE = 500;
const MAX_SIDE = 1200;
const MAX_EXTRA_IMAGES = 10;

// No ios_url: TikTok wants a custom scheme and the app registers none of its
// own (Info.plist has only the Google and Facebook sign-in schemes).
const COLUMNS = [
  "sku_id", "title", "description", "availability", "condition", "price",
  "link", "image_link", "brand", "additional_image_link",
  "google_product_category", "product_type", "item_group_id",
];
const REQUIRED = COLUMNS.slice(0, 9);

/**
 * Valid Unicode, no emoji, no control or zero-width characters. Keeps the
 * plain trademark signs, which Unicode also counts as pictographs.
 * @param {string} s
 * @return {string}
 */
function cleanText(s) {
  return String(s || "").toWellFormed().normalize("NFC")
      .replace(/(?![©®™])\p{Extended_Pictographic}/gu, "")
      .replace(/[\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{E0000}-\u{E007F}]/gu, "")
      .replace(/[\u200B-\u200F\u2028-\u202E\u2060-\u2064\u20E3\uFE00-\uFE0F\uFEFF\uFFFD]/g, "")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
}

/** Every cell quoted, quotes doubled. */
function quoted(v) {
  return "\"" + String(v == null ? "" : v).replace(/"/g, "\"\"") + "\"";
}

/** Short, stable id for one photo URL. */
function photoHash(url) {
  return crypto.createHash("sha256").update(String(url)).digest("hex").slice(0, 16);
}

/**
 * Object path in our own bucket for a listing photo URL, or "" for anything
 * else. Only listings/ objects: this route must never read other storage.
 * @param {string} url
 * @param {string} bucketName
 * @return {string}
 */
function listingObjectPath(url, bucketName) {
  let u;
  try {
    u = new URL(String(url || ""));
    if (u.protocol !== "https:") return "";
    let p = "";
    if (u.hostname === "firebasestorage.googleapis.com") {
      const m = u.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
      if (!m || m[1] !== bucketName) return "";
      p = decodeURIComponent(m[2]);
    } else if (u.hostname === "storage.googleapis.com") {
      const pre = `/${bucketName}/`;
      if (!u.pathname.startsWith(pre)) return "";
      p = decodeURIComponent(u.pathname.slice(pre.length));
    } else {
      return "";
    }
    return p.startsWith("listings/") && !p.includes("..") ? p : "";
  } catch (_e) {
    return "";
  }
}

/** "<hash>" or "<hash>-<generation>": the version part of an image address. */
function imageKey(photoUrl, generation) {
  return photoHash(photoUrl) + (generation ? `-${generation}` : "");
}

function imageUrl(listingId, photoUrl, generation) {
  return `${IMG_BASE}/${encodeURIComponent(String(listingId))}/${imageKey(photoUrl, generation)}.jpg`;
}

const cachePath = (listingId, photoUrl, generation) =>
  `${CACHE_PREFIX}${listingId}/${imageKey(photoUrl, generation)}.jpg`;

/**
 * One TikTok row, or {skip: reason}.
 * @param {object} l listing with `.id`
 * @param {object} ctx {testSellers, blocks, now, bucketName,
 *   generations?: Map<objectPath, generation>}
 * @return {object}
 */
function tiktokRow(l, ctx) {
  const r = F.feedRow(l, ctx.testSellers, ctx.now, {blocks: ctx.blocks});
  if (!r) {
    if (!F.feedEligibleStatus(l, ctx.now)) return {skip: `status ${l.status}`};
    if (!(Number(l.ask) > 0)) return {skip: "no price"};
    if (!require("./lib/authReview").authReviewPassed(l)) return {skip: "authenticity review not passed"};
    if (F.isBlocked(l, ctx.blocks)) return {skip: "seller not ready or no ship-from"};
    if (!Array.isArray(l.photos) || !l.photos.length) return {skip: "no photo"};
    return {skip: "test listing or unusable photo"};
  }
  const photos = l.photos.filter((u) => listingObjectPath(u, ctx.bucketName))
      .slice(0, 1 + MAX_EXTRA_IMAGES)
      .map((u) => imageUrl(l.id, u, ctx.generations && ctx.generations.get(listingObjectPath(u, ctx.bucketName))));
  if (!photos.length) return {skip: "no usable photo"};
  const brand = cleanText(r.brand) || "Unbranded";
  const title = cleanText(r.title).slice(0, TITLE_MAX).toWellFormed().trim() || "Golf gear";
  return {row: {
    sku_id: r.id,
    title,
    description: cleanText(r.description) || `${title} on TeeBox, the golfer-to-golfer marketplace.`,
    availability: r.availability,
    condition: r.condition,
    price: r.price,
    link: r.link,
    image_link: photos[0],
    brand,
    additional_image_link: photos.slice(1).join(","),
    google_product_category: r.google_product_category,
    product_type: r.product_type,
    item_group_id: r.item_group_id,
  }};
}

/**
 * Pure CSV builder.
 * @param {Array<object>} listings
 * @param {object} ctx see tiktokRow
 * @return {{csv: string, rows: number, skipped: Object<string, number>}}
 */
function buildTikTokCsv(listings, ctx) {
  const out = [COLUMNS.map(quoted).join(",")];
  const skipped = {};
  const seen = new Set();
  for (const l of listings || []) {
    const t = tiktokRow(l, ctx);
    if (t.skip) {
      skipped[t.skip] = (skipped[t.skip] || 0) + 1;
      continue;
    }
    if (seen.has(t.row.sku_id)) continue;
    seen.add(t.row.sku_id);
    out.push(COLUMNS.map((c) => quoted(t.row[c])).join(","));
    if (seen.size >= MAX_ROWS) break;
  }
  return {csv: out.join("\r\n") + "\r\n", rows: seen.size, skipped};
}

/**
 * Any stored photo → JPEG, no side under 500px, longest side at most 1200px
 * (padded with white when the photo is too narrow, never cropped).
 * @param {Buffer} buf
 * @return {Promise<Buffer>}
 */
async function toFeedJpeg(buf) {
  const sharp = require("sharp");
  const {data, info} = await sharp(buf, {limitInputPixels: 60e6}).rotate()
      .resize({width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true})
      .flatten({background: "#ffffff"})
      .toBuffer({resolveWithObject: true});
  const padX = Math.max(0, MIN_SIDE - info.width);
  const padY = Math.max(0, MIN_SIDE - info.height);
  return sharp(data).extend({
    left: Math.floor(padX / 2), right: Math.ceil(padX / 2),
    top: Math.floor(padY / 2), bottom: Math.ceil(padY / 2),
    background: "#ffffff",
  }).toColourspace("srgb").jpeg({quality: 84}).toBuffer();
}

/** @return {{kind: string, listingId: (string|undefined), hash: (string|undefined)}|null} */
function parsePath(p) {
  const s = String(p || "").replace(/^\/tiktokCatalog(?=\/)/, "");
  if (s === "/feeds/tiktok.csv") return {kind: "csv"};
  const m = s.match(/^\/feeds\/tiktok\/img\/([A-Za-z0-9_-]{1,64})\/([0-9a-f]{16})(?:-(\d{1,20}))?\.jpg$/);
  return m ? {kind: "img", listingId: m[1], hash: m[2], generation: m[3] || ""} : null;
}

let _cache = {at: 0, csv: "", rows: 0};

/** objectPath -> generation for listing photos; empty on error (plain addresses). */
// 2026-12-23: the plain getFiles() call asked Storage for the full record of
// every photo file (about 117,000 after the Dec 21 import) in one go. The feed
// stopped finishing inside its 60 s limit and the instance ran out of heap, so
// TikTok got 503/504 for a day. Now: only the fields used, a page at a time,
// and the seller folders read side by side.
const LIST_PAGE = 1000;
const LIST_PARALLEL = 8;
const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-";
/** Every object under `prefix`, with only `fields` (e.g. "name,generation"). */
async function listObjects(bucket, prefix, fields) {
  const out = [];
  let query = {prefix, autoPaginate: false, maxResults: LIST_PAGE, fields: `items(${fields}),nextPageToken`};
  while (query) {
    // The raw items: with a field list the File objects carry no metadata.
    const [, next, resp] = await bucket.getFiles(query);
    for (const it of (resp && resp.items) || []) out.push({name: it.name, metadata: it});
    query = next || null;
  }
  return out;
}
/** The same, split by the first character after `prefix` and read LIST_PARALLEL at a time. */
async function listObjectsWide(bucket, prefix, fields, list = listObjects) {
  const parts = ID_CHARS.split("").map((c) => prefix + c);
  const out = [];
  let next = 0;
  await Promise.all(Array.from({length: LIST_PARALLEL}, async () => {
    while (next < parts.length) {
      const part = parts[next++];
      for (const f of await list(bucket, part, fields)) out.push(f);
    }
  }));
  return out;
}

async function loadGenerations() {
  try {
    const files = await listObjectsWide(admin.storage().bucket(BUCKET), "listings/", "name,generation");
    return new Map(files.map((f) => [f.name, String(f.metadata.generation || "")]));
  } catch (e) {
    logger.warn("tiktokCatalog: generations unavailable", {error: String(e && e.message || e)});
    return new Map();
  }
}

/** Stored JPEGs no row points at any more, older than STALE_CACHE_DAYS. Pure. */
function staleCacheFiles(files, csv, now) {
  return files.filter((f) => f.name.startsWith(CACHE_PREFIX) &&
    now - f.createdMs > STALE_CACHE_DAYS * 864e5 &&
    !csv.includes(`/${f.name.slice(CACHE_PREFIX.length)}`)).map((f) => f.name);
}

async function sweepCache(csv, now) {
  try {
    const bucket = admin.storage().bucket(BUCKET);
    const files = await listObjectsWide(bucket, CACHE_PREFIX, "name,timeCreated");
    const stale = staleCacheFiles(files.map((f) => ({name: f.name, createdMs: Date.parse(f.metadata.timeCreated) || now})), csv, now).slice(0, 200);
    await Promise.all(stale.map((n) => bucket.file(n).delete({ignoreNotFound: true})));
    if (stale.length) logger.info("tiktokCatalog: removed unused stored images", {count: stale.length});
  } catch (e) {
    logger.warn("tiktokCatalog: cache sweep failed", {error: String(e && e.message || e)});
  }
}

async function serveCsv(req, res) {
  const now = Date.now();
  if (!_cache.csv || now - _cache.at > CACHE_SECONDS * 1000) {
    const started = Date.now();
    const generationsP = loadGenerations(); // the slow part: runs alongside the listing reads
    const listings = await F.loadListings();
    const [testSellers, blocks, generations] = await Promise.all([
      F.loadTestSellers(), F.loadSellerBlocks(listings), generationsP]);
    const built = buildTikTokCsv(listings, {
      testSellers, blocks, now, bucketName: BUCKET, generations});
    await sweepCache(built.csv, now);
    _cache = {at: now, csv: built.csv, rows: built.rows};
    logger.info("tiktokCatalog: rebuilt", {ms: Date.now() - started, photoFiles: generations.size, rows: built.rows, skipped: built.skipped,
      notReady: blocks.notReady.size, noShipFrom: blocks.noShipFrom.size});
  }
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", "inline; filename=\"tiktok.csv\"");
  // Not cached at the edge: every fetch reaches us, so every fetch is logged.
  // The built CSV is still kept in memory for CACHE_SECONDS.
  res.set("Cache-Control", "no-cache, max-age=0, s-maxage=0");
  res.set("X-TeeBox-Feed-Rows", String(_cache.rows));
  res.set("X-TeeBox-Feed-Generated", new Date(_cache.at).toISOString());
  logger.info("tiktokCatalog: feed served", {status: 200, bytes: Buffer.byteLength(_cache.csv), rows: _cache.rows,
    host: String(req.get("x-forwarded-host") || req.get("host") || ""), path: req.path, method: req.method,
    ua: String(req.get("user-agent") || "").slice(0, 120)});
  res.status(200).send(_cache.csv);
}

function notFound(res) {
  res.set("Cache-Control", "no-store");
  res.status(404).type("text/plain").send("Not found");
}

async function serveImage(route, res) {
  const snap = await admin.firestore().doc(`listings/${route.listingId}`).get();
  const l = snap.exists ? {id: snap.id, ...snap.data()} : null;
  // Same rows as the CSV: nothing removed, expired, hidden or test.
  if (!l || !F.feedEligibleStatus(l) ||
      !require("./lib/authReview").authReviewPassed(l) ||
      require("./lib/testAccounts").isTestListingDoc(l, l.id)) return notFound(res);
  const bucket = admin.storage().bucket(BUCKET);
  const url = (Array.isArray(l.photos) ? l.photos : []).find((u) => photoHash(u) === route.hash);
  const objectPath = url && listingObjectPath(url, bucket.name);
  if (!objectPath) return notFound(res);
  // The photo's own version decides what is stored and read; an old address
  // gets today's photo, cached only briefly.
  let generation;
  try {
    const [meta] = await bucket.file(objectPath).getMetadata();
    generation = String(meta.generation || "");
  } catch (e) {
    if (e && e.code === 404) return notFound(res);
    throw e;
  }
  const stored = bucket.file(cachePath(l.id, url, generation));
  let jpg = null;
  try {
    [jpg] = await stored.download();
  } catch (e) {
    if (!e || e.code !== 404) logger.warn("tiktokCatalog: stored image read failed", {error: String(e && e.message || e)});
  }
  const fromStore = !!jpg;
  if (!jpg) {
    const [buf] = await bucket.file(objectPath, {generation}).download();
    jpg = await toFeedJpeg(buf);
    try {
      await stored.save(jpg, {resumable: false, contentType: "image/jpeg"});
    } catch (e) {
      logger.warn("tiktokCatalog: storing image failed", {error: String(e && e.message || e)});
    }
  }
  res.set("Content-Type", "image/jpeg");
  res.set("X-TeeBox-Image", fromStore ? "stored" : "converted");
  res.set("Cache-Control", route.generation === generation ?
    "public, max-age=86400, s-maxage=604800" : "public, max-age=3600, s-maxage=3600");
  res.status(200).send(jpg);
}

// TikTok asks for every image at once (~470 on 2026-11-23): 5 instances x 8
// requests refused 146 of them. 30 x 16 takes the whole catalog in one burst.
exports.tiktokCatalog = onRequest(
    {region: "us-central1", memory: "2GiB", cpu: 2, concurrency: 16,
      timeoutSeconds: 60, maxInstances: 30, cors: false},
    async (req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.status(405).send("Method not allowed");
        return;
      }
      const route = parsePath(req.path);
      if (!route) return notFound(res);
      try {
        if (route.kind === "csv") await serveCsv(req, res);
        else await serveImage(route, res);
      } catch (err) {
        logger.error("tiktokCatalog failed", {path: req.path, error: String(err && err.message || err)});
        res.set("Cache-Control", "no-store");
        res.status(500).type("text/plain").send("Internal error");
      }
    });

exports._tiktok = {
  COLUMNS, REQUIRED, IMG_BASE, BUCKET, buildTikTokCsv, tiktokRow, cleanText, quoted, photoHash,
  listingObjectPath, imageUrl, imageKey, cachePath, staleCacheFiles, toFeedJpeg, parsePath,
  listObjects, listObjectsWide, ID_CHARS,
};

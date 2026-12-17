"use strict";
// Seller API v1: request handling. Founder decisions 2026-11-20/21.
// Framework-free and fully injectable so the same code runs in unit tests,
// the emulator e2e and the deployed function (sellerApi.js).
//
//   GET    /v1/me                      who this connection is, can the seller list
//   GET    /v1/categories              category tree + spec fields + listing rules
//   GET    /v1/listings                ?updated_since=&status=&limit=&cursor=
//   POST   /v1/listings                create (Idempotency-Key supported)
//   GET    /v1/listings/{id}
//   PATCH  /v1/listings/{id}           edit; quantity sync via quantity_available
//   POST   /v1/listings/{id}/end       end (refused while a buyer is checking out)
//   POST   /v1/sandbox/listings/{id}/sell   test keys only: pretend a buyer bought it
//
// Listings created here are the SAME document the Sell form writes
// (lib/listingCreate + lib/listingSchema), so moderation, photo processing
// and every create trigger run unchanged. Seller rules that apply:
//   - consent: the seller ticked 18+ and the Seller Terms themselves (lib/sellerConsent)
//   - payouts (2026-11-30): unready sellers' listings are live but can't be bought;
//     older ones may still be hidden/awaiting_payouts
//   - daily cap 25 / 200 shared with CSV (lib/listingCreate.bulkCapFor)
// A seller connected through an approved partner needs no individual approval
// (founder ruling 2026-11-20); the partner key is the approval.
//
// ENVIRONMENTS: the keys' prefix picks the deps (lib/sellerApiConfig.js). Test
// keys get lib/sellerApiSandbox.js, whose database handle can only reach
// sandbox_* collections. This file never builds its own database handle.
//
// NO payments, payouts, refunds, transfers, orders or Stripe anywhere in here
// (founder hard rule; test/unit/noMoneyIntegrations.test.js enforces it).

const crypto = require("node:crypto");
const schema = require("./listingSchema");
const lc = require("./listingCreate");
const {CONFIRM_MESSAGE} = require("./sellerConsent");
const {heldUnits} = require("./checkoutHold");
const keys = require("./sellerApiKeys");
const {LIMITS} = require("./sellerApiConfig");
// Shared with Shopify sync since 2026-12-03 (design 2.2): moved, not changed.
const edit = require("./listingEdit");
const cwp = require("./listingCreateWithPhotos");
const vault = require("./listingVault");

const {ApiError} = keys;
const {LOCKED, toSchemaInput, validationError, authReviewAfterEdit, patchedQuantity, patchedValue, guardEditable,
  photosOf, rekeyPhotoVariants} = edit;
const ID_RE = /^[A-Za-z0-9]{1,128}$/;
const API_STATUSES = ["active", "reserved", "sold", "expired", "ended", "awaiting_payouts", "needs_photos", "under_review"];

const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : (typeof t === "number" ? t : null));
const iso = (t) => { const m = ms(t); return m == null ? null : new Date(m).toISOString(); };
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const clock = (deps) => (deps.nowMs ? deps.nowMs() : Date.now());
const short = (s, n = 60) => { const t = String(s); return t.length > n ? t.slice(0, n) + "..." : t; };

// ── Serialisation ──────────────────────────────────────────────────────────

function apiStatus(l) {
  switch (l.status || "active") {
    case "active": return "active";
    case "pending": return "reserved";
    case "sold": return "sold";
    case "expired": return "expired";
    case "removed": return "ended";
    case "hidden":
      if (l.hiddenReason === "awaiting_payouts") return "awaiting_payouts";
      if (l.hiddenReason === "photos_missing") return "needs_photos";
      return "under_review";
    default: return "under_review";
  }
}

function changedMs(l) { return Math.max(ms(l.updatedAt) || 0, ms(l.createdAt) || 0); }

function serializeListing(id, l, cfg, origin, nowMs) {
  const total = Math.max(1, Number(l.quantity) || 1);
  const sold = Math.max(0, Number(l.quantitySold) || 0);
  const reserved = heldUnits(l, nowMs || Date.now());
  const status = apiStatus(l);
  const specs = {...(l.specs || {})};
  delete specs.brand; // stored twice by the Sell form; brand is its own field here
  return {
    id,
    url: cfg.listingUrlBase ? cfg.listingUrlBase + id : null,
    status,
    title: l.title || "",
    brand: l.brand || "",
    category: l.specCategory || null,
    browse_category: l.cat || null,
    condition: l.condition || "",
    price: Number(l.ask) || 0,
    currency: "USD",
    quantity: total,
    quantity_sold: sold,
    quantity_available: status === "active" ? Math.max(0, total - sold - reserved) : 0,
    description: l.desc || "",
    specs,
    photos: (Array.isArray(l.photos) ? l.photos : []).filter((u) => typeof u === "string"),
    created_at: iso(l.createdAt),
    updated_at: new Date(changedMs(l)).toISOString(),
    expires_at: iso(l.expiresAt),
    sold_at: iso(l.soldAt),
    ended_at: status === "ended" ? iso(l.removedAt) : null,
    created_via: l.source === "api" ? "api" : l.source === "csv" ? "csv" : "teebox",
    created_by_you: !!(origin && origin.partnerId),
  };
}

function serializeCategories() {
  const S = schema.SPECS;
  return {
    conditions: S.conditions,
    browse_categories: S.browseCats,
    categories: Object.entries(S.categories).map(([id, c]) => ({
      id, label: c.label,
      browse_category: c.browse || null,
      requires_browse_category: !c.browse,
      fields: (c.fields || []).map((f) => ({
        key: f.k, label: f.label, type: f.type === "select" ? "select" : "text",
        required: !!f.req, ...(f.type === "select" ? {options: f.options || []} : {}),
      })),
    })),
    rules: {
      price_min: schema.PRICE_FLOOR, currency: "USD", quantity_max: 99,
      photos_min: 1, photos_max: schema.MAX_PHOTOS,
      title_max: 120, brand_max: 60, description_max: 4000,
    },
  };
}

// ── Input ──────────────────────────────────────────────────────────────────

const CREATE_FIELDS = ["title", "brand", "category", "browse_category", "condition", "price", "quantity",
  "description", "specs", "photo_urls"];
const PATCH_FIELDS = ["title", "brand", "category", "browse_category", "condition", "price", "quantity",
  "quantity_available", "description", "specs", "photo_urls"];

const TEXT_FIELDS = ["title", "brand", "category", "browse_category", "condition", "description"];
const badField = (field, message) => new ApiError(422, "validation_failed", message, {errors: [{field, message}]});

const isJsonType = (req) => /^application\/([a-z0-9.+-]+\+)?json\s*(;|$)/i.test(keys.header(req.headers, "content-type").trim());
const isRaw = (b) => Buffer.isBuffer(b) || (typeof b === "string" && b !== "");

/**
 * Before anything else: refuse a body that is too big or isn't JSON. The
 * platform has already parsed it, so this stops our own work, not the parse.
 */
function checkRequest(req) {
  const declared = Number(keys.header(req.headers, "content-length")) || 0;
  const size = Math.max(declared, Number(req.bodyBytes) || 0);
  if (size > LIMITS.maxBodyBytes) {
    throw new ApiError(413, "payload_too_large", `The request body can't be more than ${LIMITS.maxBodyBytes / 1024} KB.`);
  }
  if (req.method !== "GET" && (size > 0 || isRaw(req.body)) && !isJsonType(req)) {
    throw new ApiError(415, "unsupported_media_type", "Send the body as JSON with Content-Type: application/json.");
  }
}

/**
 * The request body as JSON. A server that hands the bytes over unparsed (raw
 * body) gets them parsed here, so a truncated body or a literal null answers
 * with the documented invalid_json, a request id and JSON, never an HTML page
 * (2026-12-05). A body the platform already parsed is used as it is.
 * NOTE: Cloud Functions' own server parses application/json BEFORE this code
 * runs and answers broken JSON itself (HTML 400), so in the deployed function
 * this path only runs once the API is served raw (see sellerApi.js).
 * @return {object|undefined} undefined when there is no body
 */
function parseBody(req) {
  if (req.method === "GET") return req.body;
  if (!isRaw(req.body)) return req.body;
  const text = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
  if (text.trim() === "") return undefined;
  let v;
  try { v = JSON.parse(text); } catch (_e) { v = undefined; }
  // Every body this API takes is an object; null, a list or a bare value is not one.
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new ApiError(400, "invalid_json", "The body isn't a valid JSON object. Send a JSON object with Content-Type: application/json.");
  }
  return v;
}

function checkBody(body, allowed) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_json", "Send a JSON object with Content-Type: application/json.");
  }
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k)).slice(0, 10).map((k) => short(k, 40));
  if (unknown.length) {
    throw new ApiError(400, "unknown_field", `Unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}.`,
        {fields: unknown});
  }
  for (const k of TEXT_FIELDS) {
    if (body[k] != null && typeof body[k] !== "string") throw badField(k, `${k} must be text.`);
  }
  if (body.price != null && typeof body.price !== "number" && typeof body.price !== "string") throw badField("price", "price must be a number.");
  if (body.quantity != null && typeof body.quantity !== "number" && typeof body.quantity !== "string") throw badField("quantity", "quantity must be a whole number.");
  if (body.specs != null && (typeof body.specs !== "object" || Array.isArray(body.specs))) {
    throw badField("specs", "specs must be an object of field key to value.");
  }
  for (const [k, v] of Object.entries(body.specs || {})) {
    if (v != null && typeof v !== "string" && typeof v !== "number") throw badField("specs." + short(k, 40), "Each spec must be text.");
  }
  if (body.photo_urls != null) {
    if (!Array.isArray(body.photo_urls) || body.photo_urls.some((u) => typeof u !== "string" || u.length > 2048)) {
      throw new ApiError(422, "validation_failed", "photo_urls must be an array of https URLs.", {errors: [{field: "photo_urls", message: "must be an array of URLs"}]});
    }
    if (body.photo_urls.length > LIMITS.photoUrlsMax) {
      throw new ApiError(422, "validation_failed", `At most ${LIMITS.photoUrlsMax} photos per listing.`, {errors: [{field: "photo_urls", message: "too many photos"}]});
    }
  }
}

function sellerError(e) {
  if (!(e instanceof lc.ListingCreateError)) return e;
  if (e.message === CONFIRM_MESSAGE) return new ApiError(403, "seller_consent_required", e.message);
  if (/Verify your email/.test(e.message)) return new ApiError(403, "seller_email_unverified", e.message);
  if (e.code === "unauthenticated") return new ApiError(401, "seller_not_found", e.message);
  if (e.code === "permission-denied") return new ApiError(403, "seller_disabled", e.message);
  if (e.code === "invalid-argument") return new ApiError(422, "validation_failed", e.message);
  return new ApiError(400, "seller_cannot_list", e.message);
}

// ── Photos ─────────────────────────────────────────────────────────────────

/** Run with one of this instance's few photo slots, so photos can't fill its memory. */
async function withPhotoSlot(deps, fn) {
  if (!deps.photoSlot) return fn();
  try {
    return await deps.photoSlot(fn);
  } catch (e) {
    if (!e || !e.slotsFull) throw e;
    throw new ApiError(503, "busy", "TeeBox is busy with other photos. Retry in 30 seconds.", {retry_after: 30, headers: {"Retry-After": "30"}});
  }
}

/** Count photo downloads before making them. They are never given back. */
function reservePhotos(deps, ctx, n) {
  return cwp.reservePhotos(deps, ctx, n, (cap, resetAt) => new ApiError(429, "daily_limit_reached",
      `This seller has reached their daily limit of ${cap} photo downloads. ` +
      `Try again after ${new Date(resetAt).toISOString()}.`, {daily_limit: cap, resets_at: new Date(resetAt).toISOString()}));
}

const prefetchPhotos = (deps, urls) => cwp.prefetchPhotos(deps, urls, LIMITS.photoPhaseMs);
const storePhotos = (deps, ctx, listingId, photos, photoErrors) => cwp.storePhotos(deps, ctx.uid, listingId, photos, photoErrors);

const MIN_PHOTOS = cwp.MIN_PHOTOS;

function photoShortError(got, errors) {
  return new ApiError(422, "photo_fetch_failed",
      "A listing needs at least 1 photo, " +
      `and only ${got} of the photo URLs could be downloaded. Nothing was created or changed.`,
      {photo_errors: errors});
}

// ── Limits, idempotency, audit ─────────────────────────────────────────────

async function rateLimit(deps, ctx) {
  const {db, Timestamp} = deps;
  const now = clock(deps);
  const minute = Math.floor(now / 60000);
  const cRef = db.doc(`apiRate/c_${ctx.connectionId}_${minute}`);
  const expireAt = Timestamp.fromMillis((minute + 10) * 60000);
  const limited = (scope, limit) => ({ok: false, scope, limit, used: limit});
  // The partner counter is split into shards so busy partners don't queue on
  // one document. Start at a random shard and try the rest before refusing,
  // so the total is still exact.
  const shards = LIMITS.partnerRateShards;
  const perShard = Math.floor(LIMITS.partnerRequestsPerMinute / shards);
  const start = Math.floor((deps.random || Math.random)() * shards);
  const r = await db.runTransaction(async (tx) => {
    const c = await tx.get(cRef);
    const cn = c.exists ? Number(c.data().n) || 0 : 0;
    if (cn >= LIMITS.requestsPerMinute) return limited("connection", LIMITS.requestsPerMinute);
    for (let i = 0; i < shards; i++) {
      const pRef = db.doc(`apiRate/p_${ctx.partnerId}_${minute}_${(start + i) % shards}`);
      const p = await tx.get(pRef);
      const pn = p.exists ? Number(p.data().n) || 0 : 0;
      if (pn >= perShard) continue;
      tx.set(cRef, {n: cn + 1, expireAt});
      tx.set(pRef, {n: pn + 1, expireAt});
      return {ok: true, limit: LIMITS.requestsPerMinute, used: cn + 1};
    }
    return limited("partner", LIMITS.partnerRequestsPerMinute);
  });
  const resetSec = Math.max(1, Math.ceil(((minute + 1) * 60000 - now) / 1000));
  const headers = {"RateLimit-Limit": String(r.limit), "RateLimit-Remaining": String(Math.max(0, r.limit - r.used)),
    "RateLimit-Reset": String(resetSec)};
  if (!r.ok) {
    throw new ApiError(429, "rate_limited", r.scope === "partner" ?
      `Too many requests for this partner key (limit ${r.limit} per minute across all sellers). Retry after ${resetSec}s.` :
      `Too many requests for this seller (limit ${r.limit} per minute). Retry after ${resetSec}s.`,
    {retry_after: resetSec, headers: {...headers, "Retry-After": String(resetSec)}});
  }
  return headers;
}

const IDEM_RE = /^[\x21-\x7e]{1,255}$/;

/** @return {Promise<null|{replay: object}|{ref, bodyHash}>} */
async function idempotencyBegin(deps, ctx, key, body) {
  if (!key) return null;
  if (!IDEM_RE.test(key)) throw new ApiError(400, "invalid_idempotency_key", "Idempotency-Key must be 1-255 printable characters.");
  const {db, Timestamp} = deps;
  const now = clock(deps);
  const ref = db.doc(`apiIdempotency/${sha(ctx.connectionId + "\n" + key)}`);
  const bodyHash = sha(JSON.stringify(body || {}));
  return db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const d = s.exists ? s.data() : null;
    // An expired key is gone, whether or not the database has deleted it yet.
    const live = !!d && !(ms(d.expireAt) && ms(d.expireAt) <= now);
    if (live) {
      if (d.bodyHash !== bodyHash) {
        throw new ApiError(422, "idempotency_key_reused", "This Idempotency-Key was already used with a different request body.");
      }
      if (d.state === "done") return {replay: {status: d.status, body: JSON.parse(d.response)}};
      if (d.state !== "failed" && now - (ms(d.startedAt) || 0) < LIMITS.idempotencyLockMs) {
        throw new ApiError(409, "request_in_progress", "A request with this Idempotency-Key is still being processed. Retry in a few seconds.");
      }
    }
    // A create that got as far as making its listing resumes it, never repeats it.
    const listingId = live && d.listingId ? d.listingId : null;
    const claim = crypto.randomBytes(9).toString("base64url");
    tx.set(ref, {state: "processing", bodyHash, claim, startedAt: Timestamp.fromMillis(now),
      expireAt: Timestamp.fromMillis(now + LIMITS.idempotencyHours * 3600000), ...(listingId ? {listingId} : {})});
    return {ref, bodyHash, claim, listingId};
  });
}

async function idempotencyEnd(deps, idem, status, body) {
  if (!idem || !idem.ref) return;
  await deps.db.runTransaction(async (tx) => {
    const s = await tx.get(idem.ref);
    if (!s.exists || s.data().claim !== idem.claim) return; // a later retry owns the key now
    if (idem.listingId && status >= 400) {
      tx.set(idem.ref, {state: "failed", listingId: idem.listingId}, {merge: true});
    } else if (status >= 500) tx.delete(idem.ref);
    else tx.set(idem.ref, {state: "done", status, response: JSON.stringify(body)}, {merge: true});
  });
}

async function audit(deps, entry) {
  try {
    const {db, Timestamp} = deps;
    const now = clock(deps);
    await db.collection("apiAudit").add({...entry, at: Timestamp.fromMillis(now),
      expireAt: Timestamp.fromMillis(now + LIMITS.auditDays * 86400000)});
  } catch (_e) { /* audit is best-effort; never fails a request */ }
}

async function touchConnection(deps, ctx) {
  const now = clock(deps);
  if (now - (ms(ctx.connection.lastUsedAt) || 0) < 10 * 60000) return;
  try {
    await deps.db.doc(`apiConnections/${ctx.connectionId}`).update({lastUsedAt: deps.Timestamp.fromMillis(now)});
  } catch (_e) { /* best-effort */ }
}

// ── Handlers ───────────────────────────────────────────────────────────────

const notFound = () => new ApiError(404, "listing_not_found",
    "No such listing. A listing that returns 404 has been removed from TeeBox; delist it on your side.");

async function loadOwnListing(deps, ctx, id, tx) {
  if (!ID_RE.test(id)) throw notFound();
  const ref = deps.db.doc(`listings/${id}`);
  // About to write: the keys and the seller must still be good.
  if (tx) await keys.recheck(deps, ctx, tx);
  // Hidden, removed and flagged listings are private (lib/listingVault): a
  // read gets the real one, a write needs it open.
  const snap = tx ? await tx.get(ref) : await vault.get(deps.db, id);
  // Someone else's listing looks exactly like a missing one.
  if (!snap.exists || (snap.data() || {}).sellerId !== ctx.uid) {
    throw notFound();
  }
  if (tx) vault.assertOpen(snap.data());
  return {ref, data: snap.data() || {}};
}

const stillRunning = () => new ApiError(409, "request_in_progress",
    "A request with this Idempotency-Key is still being processed. Retry in a few seconds.");

async function originOf(deps, ctx, id) {
  const s = await deps.db.doc(`listingApiOrigin/${id}`).get();
  return s.exists && s.data().partnerId === ctx.partnerId ? s.data() : null;
}

async function getMe(deps, ctx) {
  const u = ctx.user;
  let canList = true; let reason = null;
  try { await lc.assertSellerCanList({db: deps.db, auth: deps.auth, uid: ctx.uid}); } catch (e) {
    const a = sellerError(e); canList = false; reason = {code: a.code, message: a.message};
  }
  const cap = lc.bulkCapFor(u);
  const q = await deps.db.doc(`users/${ctx.uid}/rateLimits/bulkListingCreate`).get();
  const qd = q.exists ? q.data() : {};
  const resetMs = ms(qd.resetAt) || 0;
  const now = clock(deps);
  const used = resetMs > now ? Number(qd.count) || 0 : 0;
  return {status: 200, body: {
    environment: deps.cfg.mode === "live" ? "live" : "sandbox",
    partner: {id: ctx.partnerId, name: ctx.partner.name || ctx.partnerId},
    seller: {
      display_name: u.displayName || u.username || null,
      can_list: canList, cannot_list_reason: reason,
      payouts_ready: u.stripeChargesEnabled === true,
      daily_listing_limit: cap, listings_created_today: used,
      daily_limit_resets_at: resetMs > now ? new Date(resetMs).toISOString() : null,
    },
  }};
}

const scanFieldsOf = (value) => ({title: value.title, brand: value.brand, desc: value.desc,
  cat: value.cat, condition: value.condition, ...schema.specScanFields(value.specs)});

/** A listing TeeBox took for review while it was being created. */
function heldListing(deps, ctx, id, value) {
  return serializeListing(id, {status: "hidden", hiddenReason: "moderation_hold", title: value.title, brand: value.brand,
    cat: value.cat, specCategory: value.specCategory, condition: value.condition, ask: value.ask, desc: value.desc,
    specs: value.specs, quantity: value.quantity, source: "api", createdAt: clock(deps)}, deps.cfg, {partnerId: ctx.partnerId});
}

async function createListing(deps, ctx, body, idem) {
  checkBody(body, CREATE_FIELDS);
  const urls = (body.photo_urls || []).map((u) => u.trim());
  const v = schema.validateListingInput(toSchemaInput(body, urls.length));
  if (!v.ok) throw validationError(v.errors);

  let seller;
  try { seller = await lc.assertSellerCanList({db: deps.db, auth: deps.auth, uid: ctx.uid}); } catch (e) { throw sellerError(e); }

  const scan = await deps.scanText(scanFieldsOf(v.value), ctx.uid);
  if (scan && scan.clean === false) {
    throw new ApiError(422, "content_violation", "This listing's text breaks the TeeBox listing rules. Nothing was created.",
        {category: scan.category || null});
  }
  return withPhotoSlot(deps, () => createWithPhotos(deps, ctx, v.value, urls, seller, idem));
}

async function createWithPhotos(deps, ctx, value, urls, seller, idem) {
  const {db, FieldValue} = deps;
  const created = (id, l, photoErrors) => ({status: 201, listingId: id, body: {
    listing: l && l.sellerId === ctx.uid ? serializeListing(id, l, deps.cfg, {partnerId: ctx.partnerId}) : heldListing(deps, ctx, id, value),
    photo_errors: photoErrors}});
  const read = async (id) => { const s = await vault.get(db, id); return s.exists ? s.data() || {} : null; };

  // A retry of a create that already made its listing carries on with it.
  let listingId = idem && idem.listingId ? idem.listingId : null;
  if (listingId) {
    const l = await read(listingId);
    const began = (await db.doc(`listingApiOrigin/${listingId}`).get()).exists;
    if (!l && !began) { listingId = null; idem.listingId = null; } // it was never saved
    else if (!l || l.sellerId !== ctx.uid || (Array.isArray(l.photos) && l.photos.length) ||
        !["active", "hidden", "flagged"].includes(l.status)) return created(listingId, l, []);
  }
  const {listingId: id, photoErrors} = await cwp.createListingWithPhotos(deps, {
    uid: ctx.uid, user: ctx.user, value, urls, seller, source: "api", resumeListingId: listingId,
    // The listing, which partner made it (founder ruling 2026-11-20; its own
    // document, so the listing stays field-for-field the Sell form's) and
    // the idempotency record land together or not at all.
    withTx: async (tx, newId) => {
      await keys.recheck(deps, ctx, tx); // before any write in this transaction
      if (idem) {
        const s = await tx.get(idem.ref);
        if (!s.exists || s.data().claim !== idem.claim) throw stillRunning();
      }
      tx.set(db.doc(`listingApiOrigin/${newId}`), {partnerId: ctx.partnerId, connectionId: ctx.connectionId,
        uid: ctx.uid, createdAt: FieldValue.serverTimestamp()});
      if (idem) { idem.listingId = newId; tx.update(idem.ref, {listingId: newId}); }
    },
    errors: {
      dailyLimit: (cap, resetAt) => new ApiError(429, "daily_limit_reached",
          `This seller has reached their daily limit of ${cap} new listings (shared with CSV upload). ` +
          `Try again after ${new Date(resetAt).toISOString()}.`, {daily_limit: cap, resets_at: new Date(resetAt).toISOString()}),
      photoLimit: (cap, resetAt) => new ApiError(429, "daily_limit_reached",
          `This seller has reached their daily limit of ${cap} photo downloads. ` +
          `Try again after ${new Date(resetAt).toISOString()}.`, {daily_limit: cap, resets_at: new Date(resetAt).toISOString()}),
      photoShort: photoShortError,
    },
    mapError: sellerError, photoPhaseMs: LIMITS.photoPhaseMs,
  });
  return created(id, await read(id), photoErrors);
}

async function getListing(deps, ctx, id) {
  const {data} = await loadOwnListing(deps, ctx, id);
  return {status: 200, listingId: id, body: {listing: serializeListing(id, data, deps.cfg, await originOf(deps, ctx, id))}};
}

// Times the database can hold.
const MIN_MS = -62135596800000;
const MAX_MS = 253402300799999;
const isTime = (n) => Number.isInteger(n) && n >= MIN_MS && n <= MAX_MS;

function decodeCursor(c) {
  try {
    const j = JSON.parse(Buffer.from(String(c).slice(0, 2000), "base64url").toString("utf8"));
    // A position is [milliseconds, listing id] plus, when there are any, the
    // nanoseconds past that millisecond.
    const ok = (p) => p === null || (Array.isArray(p) && isTime(p[0]) && typeof p[1] === "string" && ID_RE.test(p[1]) &&
      (p.length === 2 || (p.length === 3 && Number.isInteger(p[2]) && p[2] >= 0 && p[2] < 1e6)));
    if (j && isTime(j.s) && ok(j.a) && ok(j.b)) return j;
  } catch (_e) { /* fall through */ }
  throw new ApiError(400, "invalid_cursor", "That cursor isn't valid. Start again without a cursor.");
}
/** Nanoseconds past the millisecond. */
const subMs = (t) => (t && Number.isInteger(t.nanoseconds) ? t.nanoseconds % 1e6 : 0);
function cursorTime(Timestamp, [m, , ns]) {
  if (!ns) return Timestamp.fromMillis(m);
  const sec = Math.floor(m / 1000);
  return new Timestamp(sec, (m - sec * 1000) * 1e6 + ns);
}
const position = (x) => (x.ns ? [x.k, x.id, x.ns] : [x.k, x.id]);
const encodeCursor = (c) => Buffer.from(JSON.stringify(c), "utf8").toString("base64url");

/**
 * Everything that changed since a time, oldest change first.
 * Two streams merged: listings by updatedAt, and listings that have never been
 * updated (created in the app, no updatedAt yet) by createdAt. Each stream
 * resumes from its own position in the cursor, so nothing is skipped or
 * repeated. A page can be shorter than limit; keep going while has_more.
 */
async function listListings(deps, ctx, query) {
  const {db, Timestamp} = deps;
  const limit = query.limit == null ? LIMITS.listPageDefault : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.listPageMax) {
    throw new ApiError(400, "invalid_limit", `limit must be a whole number from 1 to ${LIMITS.listPageMax}.`);
  }
  let statuses = null;
  if (query.status) {
    statuses = String(query.status).split(",").map((s) => s.trim()).filter(Boolean);
    const bad = statuses.filter((s) => !API_STATUSES.includes(s));
    if (bad.length) throw new ApiError(400, "invalid_status", `Unknown status: ${short(bad.join(", "))}. Use: ${API_STATUSES.join(", ")}.`);
  }
  let cur;
  if (query.cursor) {
    cur = decodeCursor(query.cursor);
  } else {
    const raw = query.updated_since != null ? query.updated_since : query.updatedSince;
    let since = 0;
    if (raw != null && raw !== "") {
      since = Date.parse(String(raw));
      if (!isTime(since)) throw new ApiError(400, "invalid_updated_since", "updated_since must be an ISO 8601 time, e.g. 2026-12-01T00:00:00Z.");
    }
    cur = {s: since, a: null, b: null};
  }

  const page = limit + 1;
  const before = (x, y) => x.k < y.k || (x.k === y.k && (x.ns < y.ns || (x.ns === y.ns && x.id < y.id)));
  // One page of one stream, from listings and from the private ones. A
  // placeholder has no updatedAt, and is stepped over in the other stream.
  const read = async (field, pos) => {
    const snaps = await Promise.all(["listings", ...(db.noVault ? [] : [vault.VAULT])].map((c) => {
      let q = db.collection(c).where("sellerId", "==", ctx.uid).where(field, ">=", Timestamp.fromMillis(cur.s)).orderBy(field).orderBy("__name__");
      if (pos) q = q.startAfter(cursorTime(Timestamp, pos), pos[1]);
      return q.limit(page).get();
    }));
    const rows = snaps.map((s) => s.docs.map((d) => ({id: d.id, l: d.data(), k: ms(d.data()[field]), ns: subMs(d.data()[field])})));
    if (rows.length === 1) return rows[0];
    const pub = new Map(rows[0].map((r) => [r.id, r]));
    const priv = new Map(rows[1].map((r) => [r.id, r]));
    // Both copies exist while a listing is open: the public one is the truth.
    return [...rows[0].map((r) => !vault.isPlaceholder(r.l) ? r : priv.has(r.id) ? {...priv.get(r.id), l: vault.strip(priv.get(r.id).l)} : {...r, skip: true}),
      ...rows[1].filter((r) => !pub.has(r.id)).map((r) => ({...r, l: vault.strip(r.l)}))]
        .sort((x, y) => before(x, y) ? -1 : 1).slice(0, page);
  };
  const [A, B] = await Promise.all([read("updatedAt", cur.a), read("createdAt", cur.b)]);
  for (const r of B) if (ms(r.l.updatedAt) != null) r.skip = true;
  const aMore = A.length === page; const bMore = B.length === page;
  if (aMore) A.pop();
  if (bMore) B.pop();

  const out = [];
  let ia = 0; let ib = 0;
  let posA = cur.a; let posB = cur.b;
  while (out.length < limit) {
    const ha = ia < A.length ? A[ia] : null;
    const hb = ib < B.length ? B[ib] : null;
    // A stream that still has unread rows beyond its buffer can't be passed.
    if (!ha && aMore) break;
    if (!hb && bMore) break;
    if (!ha && !hb) break;
    if (ha && (!hb || before(ha, hb))) {
      ia++; posA = position(ha);
      if (!ha.skip) out.push(ha);
    } else {
      ib++; posB = position(hb);
      if (!hb.skip) out.push(hb); // has updatedAt: stream A reports it
    }
  }
  const hasMore = ia < A.length || ib < B.length || aMore || bMore;

  const origins = {};
  if (out.length) {
    const refs = out.map((x) => db.doc(`listingApiOrigin/${x.id}`));
    const snaps = db.getAll ? await db.getAll(...refs) : await Promise.all(refs.map((r) => r.get()));
    snaps.forEach((s, i) => { if (s.exists && s.data().partnerId === ctx.partnerId) origins[out[i].id] = s.data(); });
  }
  let data = out.map((x) => serializeListing(x.id, x.l, deps.cfg, origins[x.id]));
  if (statuses) data = data.filter((x) => statuses.includes(x.status));
  return {status: 200, body: {data, has_more: hasMore, next_cursor: hasMore ? encodeCursor({s: cur.s, a: posA, b: posB}) : null}};
}

/**
 * A listing made by Shopify sync and still linked takes its price and stock
 * from Shopify: refuse a change to either (an unchanged price or quantity
 * passes; quantity_available is always a stock change). No reads unless the
 * listing's source is "shopify".
 */
async function refuseShopifyManaged(deps, id, cur, body) {
  const managed = require("./shopify/managed");
  const next = {price: body.price, quantity: body.quantity, quantityAvailable: body.quantity_available};
  if (!managed.changedManagedFields(cur, next).length) return;
  if (!(await managed.managedByShopify(deps.db, id, cur))) return;
  throw new ApiError(409, "managed_in_shopify", managed.MESSAGE, {fields: managed.changedManagedFields(cur, next)});
}

async function patchListing(deps, ctx, id, body) {
  checkBody(body, PATCH_FIELDS);
  if (!Object.keys(body).length) throw new ApiError(400, "empty_update", "Send at least one field to change.");
  if (body.quantity != null && body.quantity_available != null) {
    throw new ApiError(400, "conflicting_fields", "Send quantity or quantity_available, not both.");
  }
  const cur0 = (await loadOwnListing(deps, ctx, id)).data;
  await refuseShopifyManaged(deps, id, cur0, body);

  // Sold out elsewhere: quantity_available 0 ends the listing.
  if (body.quantity_available === 0 && Object.keys(body).length === 1) {
    if (cur0.status !== "pending") guardEditable(cur0); // a lapsed hold can be ended; endListing checks
    return endListing(deps, ctx, id, "sold_elsewhere");
  }
  guardEditable(cur0);
  // Everything that can be refused is refused before any download. The same
  // checks run again inside the transaction, on the listing as it is then.
  patchedQuantity(cur0, body, clock(deps));
  const newUrls = body.photo_urls != null ? body.photo_urls.map((u) => u.trim()) : null;
  const value0 = patchedValue(cur0, body, newUrls ? newUrls.length : photosOf(cur0).length);

  let degraded = false;
  if ([...TEXT_FIELDS, "specs"].some((k) => body[k] != null)) {
    const scan = await deps.scanText(scanFieldsOf(value0), ctx.uid);
    if (scan && scan.clean === false) {
      throw new ApiError(422, "content_violation", "This text breaks the TeeBox listing rules. Nothing was changed.", {category: scan.category || null});
    }
    degraded = !!(scan && scan.degraded);
  }
  const save = () => savePatch(deps, ctx, id, body, newUrls, MIN_PHOTOS, degraded);
  return newUrls ? withPhotoSlot(deps, save) : save();
}

async function savePatch(deps, ctx, id, body, newUrls, need, degraded) {
  const {db, FieldValue} = deps;
  let stored = null; let photoErrors = [];
  let prevPhotos = [];
  try {
    if (newUrls) {
      await reservePhotos(deps, ctx, newUrls.length);
      const pre = await prefetchPhotos(deps, newUrls);
      if (pre.photos.length < need) throw photoShortError(pre.photos.length, pre.errors);
      photoErrors = [...pre.errors];
      stored = await storePhotos(deps, ctx, id, pre.photos, photoErrors);
      if (stored.length < need) throw photoShortError(stored.length, photoErrors);
    }
    await vault.withOpen(db, id, () => db.runTransaction(async (tx) => {
      const {ref, data: cur} = await loadOwnListing(deps, ctx, id, tx);
      const r = edit.editUpdate(cur, body, {stored, degraded, nowMs: clock(deps), FieldValue});
      prevPhotos = r.prevPhotos;
      tx.update(ref, r.update);
    }), {sellerId: ctx.uid});
  } catch (e) {
    // Nothing was saved, so the files just uploaded belong to nobody. Keep any
    // the listing does reference, in case the save went through after all.
    if (stored && stored.length && deps.deleteRemovedPhotos) {
      try {
        const s = await vault.get(db, id);
        await deps.deleteRemovedPhotos(stored, s.exists ? photosOf(s.data() || {}) : [], id);
      } catch (e2) { if (deps.logError) deps.logError("sellerApi: upload cleanup failed", e2); }
    }
    throw e;
  }
  if (stored && deps.deleteRemovedPhotos) {
    try { await deps.deleteRemovedPhotos(prevPhotos, stored, id); } catch (_e) { /* best-effort, like updateListing */ }
  }
  // New photos or a new category can put a club or bag on sale (2026-12-17).
  if (newUrls || body.category != null || body.browse_category != null) await require("./shipFromHold").recheck(db, FieldValue, id);
  const snap = await vault.get(db, id);
  return {status: 200, listingId: id, body: {listing: serializeListing(id, snap.data() || {}, deps.cfg, await originOf(deps, ctx, id)),
    ...(newUrls ? {photo_errors: photoErrors} : {})}};
}

async function endListing(deps, ctx, id, reason) {
  const {db, FieldValue} = deps;
  let already = false;
  await vault.withOpen(db, id, () => db.runTransaction(async (tx) => {
    already = false;
    const {ref, data: l} = await loadOwnListing(deps, ctx, id, tx);
    const update = edit.endUpdate(l, {nowMs: clock(deps), FieldValue, fields: {
      removedReason: reason === "sold_elsewhere" ? "seller_sold_elsewhere" : "seller_ended",
      removedVia: "api", removedByPartner: ctx.partnerId}});
    if (!update) { already = true; return; }
    tx.update(ref, update);
  }), {sellerId: ctx.uid});
  const snap = await vault.get(db, id);
  return {status: 200, listingId: id, body: {listing: serializeListing(id, snap.data() || {}, deps.cfg, await originOf(deps, ctx, id)),
    already_ended: already}};
}

/** Sandbox only: the same result a real sale leaves on a listing. */
async function sandboxSell(deps, ctx, id, rawBody) {
  if (deps.cfg.mode !== "test") throw new ApiError(404, "not_found", "No such endpoint. See https://teeboxmarket.com/developers.");
  const body = rawBody === undefined || rawBody === "" ? {} : rawBody; // a literal null is not "no body"
  checkBody(body, ["quantity"]);
  const qty = body.quantity == null ? 1 : body.quantity;
  if (!Number.isInteger(qty) || qty < 1) throw validationError([{field: "quantity", message: "quantity must be a whole number, 1 or more."}]);
  const {db, FieldValue} = deps;
  await db.runTransaction(async (tx) => {
    const {ref, data: l} = await loadOwnListing(deps, ctx, id, tx);
    if ((l.status || "active") !== "active") throw new ApiError(409, "listing_not_active", "Only an active listing can sell.");
    const total = Math.max(1, Number(l.quantity) || 1);
    const sold = Math.max(0, Number(l.quantitySold) || 0) + qty;
    if (sold > total) throw validationError([{field: "quantity", message: "quantity is more than the units still for sale."}]);
    tx.update(ref, {quantitySold: sold, updatedAt: FieldValue.serverTimestamp(),
      ...(sold === total ? {status: "sold", soldAt: FieldValue.serverTimestamp()} : {})});
  });
  return getListing(deps, ctx, id);
}

// ── Router ─────────────────────────────────────────────────────────────────

// A broken % escape is just an id that doesn't exist.
function decodeId(v) { try { return decodeURIComponent(v); } catch (_e) { return ""; } }

function route(method, path) {
  // The function URL may keep its own name in front of the path.
  const p = String(path || "").split("?")[0].replace(/^\/sellerApi(?=\/)/, "").replace(/\/+$/, "");
  const m = p.match(/^\/v1(\/.*)?$/);
  if (!m) return null;
  const rest = m[1] || "";
  if (rest === "/me" && method === "GET") return {name: "me"};
  if (rest === "/categories" && method === "GET") return {name: "categories"};
  if (rest === "/listings" && method === "GET") return {name: "list"};
  if (rest === "/listings" && method === "POST") return {name: "create"};
  let mm = rest.match(/^\/listings\/([^/]+)$/);
  if (mm && method === "GET") return {name: "get", id: decodeId(mm[1])};
  if (mm && method === "PATCH") return {name: "patch", id: decodeId(mm[1])};
  mm = rest.match(/^\/listings\/([^/]+)\/end$/);
  if (mm && method === "POST") return {name: "end", id: decodeId(mm[1])};
  mm = rest.match(/^\/sandbox\/listings\/([^/]+)\/sell$/);
  if (mm && method === "POST") return {name: "sandbox_sell", id: decodeId(mm[1])};
  if (mm) return {name: "method_not_allowed"};
  const known = ["/me", "/categories", "/listings"].includes(rest) || /^\/listings\/[^/]+(\/end)?$/.test(rest);
  return known ? {name: "method_not_allowed"} : null;
}

function errorBody(e) {
  const extra = e.extra || {};
  const {headers, ...rest} = extra;
  return {error: {code: e.code, message: e.message, ...rest}};
}

/**
 * Handle one request. req: {method, path, query, headers, body, ip}
 * env.forMode("test"|"live") returns that environment's deps, or throws an
 * ApiError when it isn't open. Called only after the keys' shape is checked.
 * @return {Promise<{status: number, body: object, headers: object}>}
 */
const {KeyGuard} = require("./sellerApiGuard");
const guard = new KeyGuard();
const {RefusalStats} = require("./refusalStats");
const refusals = new RefusalStats();
const REFUSED = new Set([401, 403, 413, 415, 429]);

async function handle(env, req) {
  const started = Date.now();
  let deps = null;
  const requestId = "req_" + crypto.randomBytes(9).toString("base64url");
  const headers = {"X-Request-Id": requestId, "Cache-Control": "no-store"};
  const r = route(req.method, req.path);
  let ctx = null; let idem = null; let result;
  try {
    checkRequest(req);
    const body = parseBody(req);
    if (!r) throw new ApiError(404, "not_found", "No such endpoint. See https://teeboxmarket.com/developers.");
    if (r.name === "method_not_allowed") throw new ApiError(405, "method_not_allowed", `${short(req.method, 10)} isn't supported on ${short(req.path, 100)}.`);
    const k = keys.readKeys(req.headers);
    deps = env.forMode(k.mode);
    const pairId = keys.hashKey(k.pk + k.ck);
    const hold = guard.wait(pairId, clock(deps));
    if (hold) {
      throw new ApiError(429, "rate_limited", `Too many requests with keys that don't work. Retry after ${hold}s.`,
          {retry_after: hold, headers: {"Retry-After": String(hold)}});
    }
    try {
      ctx = await keys.authenticate(deps, k);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) guard.refused(pairId, clock(deps));
      throw e;
    }
    guard.ok(pairId, clock(deps));
    Object.assign(headers, await rateLimit(deps, ctx));
    const q = req.query || {};
    switch (r.name) {
      case "me": result = await getMe(deps, ctx); break;
      case "categories": result = {status: 200, body: serializeCategories()}; break;
      case "list": result = await listListings(deps, ctx, q); break;
      case "get": result = await getListing(deps, ctx, r.id); break;
      case "patch": result = await patchListing(deps, ctx, r.id, body); break;
      case "sandbox_sell": result = await sandboxSell(deps, ctx, r.id, body); break;
      case "end": result = await endListing(deps, ctx, r.id, "ended"); break;
      case "create": {
        idem = await idempotencyBegin(deps, ctx, keys.header(req.headers, "idempotency-key"), body);
        if (idem && idem.replay) {
          result = {...idem.replay, replayed: true};
          headers["Idempotent-Replayed"] = "true";
          idem = null;
        } else {
          result = await createListing(deps, ctx, body, idem);
          await idempotencyEnd(deps, idem, result.status, result.body);
        }
        break;
      }
    }
  } catch (e) {
    const err = e instanceof ApiError ? e : null;
    if (!err && env.logError) env.logError("sellerApi: unexpected error", e);
    const status = err ? err.status : 500;
    const body = err ? errorBody(err) : {error: {code: "internal", message: "Something went wrong on our side. Retry, and contact TeeBox if it keeps happening."}};
    if (err && err.extra && err.extra.headers) Object.assign(headers, err.extra.headers);
    if (idem && idem.ref) await idempotencyEnd(deps, idem, status, body).catch(() => {});
    result = {status, body};
  }
  if (REFUSED.has(result.status)) {
    const summary = refusals.note({status: result.status, partnerKey: keys.header(req.headers, "x-teebox-partner-key"),
      ip: req.ip, nowMs: Date.now()});
    if (summary && env.logInfo) env.logInfo("sellerApi: refusals", summary);
  }
  post: {
    if (!ctx) break post;
    // A rate-limited request costs as little as we can make it.
    if (result.body && result.body.error && result.body.error.code === "rate_limited") break post;
    const done = Date.now();
    const mutating = req.method !== "GET";
    await audit(deps, {partnerId: ctx.partnerId, connectionId: ctx.connectionId, uid: ctx.uid, requestId,
      method: req.method, route: r ? r.name : null, listingId: result.listingId || (r && r.id) || null,
      status: result.status, code: result.body && result.body.error ? result.body.error.code : null,
      mutating, ms: done - started, ipHash: req.ip ? sha(req.ip).slice(0, 16) : null});
    await touchConnection(deps, ctx);
  }
  headers["Content-Type"] = "application/json; charset=utf-8";
  return {status: result.status, body: {...result.body, request_id: requestId}, headers};
}

module.exports = {
  handle, route, parseBody, checkRequest, serializeListing, serializeCategories, apiStatus, rekeyPhotoVariants,
  encodeCursor, decodeCursor, authReviewAfterEdit, API_STATUSES, LOCKED, CREATE_FIELDS, PATCH_FIELDS, refuseShopifyManaged,
};

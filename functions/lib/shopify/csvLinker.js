"use strict";
// Pure CSV-to-Shopify listing matcher and link-document planner.
//
// Links a seller's existing source:"csv" TeeBox listings (both public listings
// and hidden listingsPrivate docs) to live Shopify inventory items so two-way
// sync (webhooks, reconcile, checkout stock check, sold decrement) covers them
// without re-importing or overwriting existing TeeBox prices.
//
// Matching is strict and deterministic — it NEVER guesses:
//   1. Exact Shopify handle (with SKU / variant-title disambiguation for
//      multi-variant products)
//   2. Exact normalized SKU (strictly 1-to-1 unique on both sides)
//   3. Exact normalized title (strictly 1-to-1 unique on both sides)
// Anything 1-to-many, many-to-1, or unmatched is reported clearly and skipped.
//
// Pure: no network, no Firestore. All I/O lives in scripts/link-csv-to-shopify.cjs.

const docs = require("./docs");
const {applyMarkup, markupPct} = require("./markup");

const INELIGIBLE_STATUSES = new Set(["sold", "removed", "expired", "deleted", "flagged"]);

/** Normalize free text for exact title comparison (case/whitespace/punctuation). */
function normalizeText(raw) {
  if (raw == null) return "";
  return String(raw)
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[\u2018\u2019\u2032]/g, "'")
      .replace(/[\u201c\u201d\u2033]/g, '"')
      .replace(/[\u2010-\u2015]/g, "-")
      .replace(/\u00b0/g, " deg ")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .replace(/\s+/g, " ");
}

/** Normalize SKU (trimmed uppercase; empty string if absent). */
function normalizeSku(raw) {
  if (raw == null) return "";
  return String(raw).trim().toUpperCase();
}

/** Extract and normalize a Shopify product handle from a slug or URL. */
function normalizeHandle(raw) {
  if (raw == null) return "";
  let s = String(raw).trim().toLowerCase();
  if (!s) return "";
  const m = s.match(/\/products\/([a-z0-9_-]+)/i);
  if (m) s = m[1].toLowerCase();
  s = s.replace(/[?#].*$/, "").replace(/^\/+|\/+$/g, "");
  return /^[a-z0-9][a-z0-9_-]*$/.test(s) ? s : "";
}

/** Read any Shopify handle stored on a TeeBox listing doc. */
function extractListingHandle(listing) {
  if (!listing || typeof listing !== "object") return "";
  const fields = [
    listing.shopifyHandle,
    listing.handle,
    listing.urlHandle,
    listing.externalUrl,
    listing.sourceUrl,
    listing.productUrl,
    listing.specs && listing.specs.shopifyHandle,
  ];
  for (const v of fields) {
    const h = normalizeHandle(v);
    if (h) return h;
  }
  return "";
}

/** Read any SKU stored on a TeeBox listing doc. */
function extractListingSku(listing) {
  if (!listing || typeof listing !== "object") return "";
  const fields = [
    listing.sku,
    listing.sellerSku,
    listing.variantSku,
    listing.specs && listing.specs.sku,
  ];
  for (const v of fields) {
    const s = normalizeSku(v);
    if (s) return s;
  }
  return "";
}

/**
 * Check whether a TeeBox listing is eligible to be linked to Shopify.
 * @return {{ok: boolean, reason: string|null}}
 */
function checkListingEligibility(listing, {linkedListingIds = new Set(), includeAllSources = false} = {}) {
  if (!listing || typeof listing !== "object" || !listing.id) {
    return {ok: false, reason: "invalid_listing"};
  }
  if (listing.unavailable === true) {
    return {ok: false, reason: "placeholder"};
  }
  if (linkedListingIds.has(String(listing.id))) {
    return {ok: false, reason: "already_linked"};
  }
  const status = String(listing.status || "active").toLowerCase();
  if (INELIGIBLE_STATUSES.has(status)) {
    return {ok: false, reason: "status_" + status};
  }
  const src = String(listing.source || "").toLowerCase();
  if (!includeAllSources && src !== "csv") {
    return {ok: false, reason: src ? "source_" + src : "source_missing"};
  }
  return {ok: true, reason: null};
}

/**
 * Flatten GraphQL productsPage product nodes into one candidate per variant.
 * @param {object[]} products nodes from shopApi.productsPage
 * @return {object[]}
 */
function flattenShopifyProducts(products) {
  const out = [];
  for (const p of Array.isArray(products) ? products : []) {
    if (!p || typeof p !== "object") continue;
    const handle = normalizeHandle(p.handle);
    const productTitle = String(p.title || "").trim();
    const productStatus = String(p.status || "").toUpperCase();
    const variants = (p.variants && Array.isArray(p.variants.nodes)) ? p.variants.nodes : [];
    for (const v of variants) {
      if (!v || typeof v !== "object") continue;
      const inv = v.inventoryItem || {};
      const variantTitle = String(v.title || "").trim();
      const isDefault = !variantTitle || variantTitle.toLowerCase() === "default title";
      const fullTitle = isDefault ? productTitle : `${productTitle} - ${variantTitle}`;
      const lvl = inv.inventoryLevel;
      const qtyObj = lvl && Array.isArray(lvl.quantities) ?
        lvl.quantities.find((q) => q && q.name === "available") : null;
      const available = qtyObj && Number.isFinite(Number(qtyObj.quantity)) ?
        Math.trunc(Number(qtyObj.quantity)) : null;
      const rawPrice = v.price == null ? null :
        (typeof v.price === "object" ? v.price.amount : v.price);
      const price = rawPrice != null && Number.isFinite(Number(rawPrice)) ?
        Math.round(Number(rawPrice) * 100) / 100 : null;
      out.push({
        offline: false,
        productGid: p.id || null,
        variantGid: v.id || null,
        inventoryItemGid: inv.id || null,
        handle,
        productTitle,
        variantTitle: isDefault ? "" : variantTitle,
        fullTitle,
        sku: normalizeSku(v.sku),
        price,
        available,
        tracked: inv.tracked === true,
        requiresShipping: inv.requiresShipping !== false,
        continueSelling: String(v.inventoryPolicy || "").toUpperCase() === "CONTINUE",
        productStatus,
        vendor: String(p.vendor || "").trim(),
        productType: String(p.productType || "").trim(),
        tags: Array.isArray(p.tags) ? p.tags.slice(0, 30) : [],
      });
    }
  }
  return out;
}

/** RFC 4180 CSV parser (handles quoted fields, escaped quotes, CRLF/LF). */
function parseCsvRows(text) {
  const s = String(text || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    if (row.some((cell) => cell !== "")) rows.push(row);
  }
  return rows;
}

/**
 * Parse a Shopify product export CSV into offline candidates for dry-run preview.
 * Multi-image continuation rows (no price/title/variant) are skipped automatically.
 */
function parseShopifyCsv(csvText) {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => String(h || "").trim().toLowerCase());
  const col = (...names) => {
    for (const n of names) {
      const idx = header.indexOf(n.toLowerCase());
      if (idx >= 0) return idx;
    }
    return -1;
  };
  const iHandle = col("handle", "url handle");
  const iTitle = col("title");
  const iVendor = col("vendor");
  const iType = col("type", "product category", "product type");
  const iTags = col("tags");
  const iStatus = col("status");
  const iOpt1 = col("option1 value");
  const iOpt2 = col("option2 value");
  const iOpt3 = col("option3 value");
  const iSku = col("variant sku", "sku");
  const iPrice = col("variant price", "price");
  const iQty = col("variant inventory qty", "inventory quantity", "quantity");
  const iTracker = col("variant inventory tracker");
  const iPolicy = col("variant inventory policy");
  const iShipping = col("variant requires shipping");

  const byHandleMeta = new Map();
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const line = rows[r];
    const get = (idx) => (idx >= 0 && idx < line.length ? String(line[idx] || "").trim() : "");
    const handle = normalizeHandle(get(iHandle));
    const rawTitle = get(iTitle);
    const rawPrice = get(iPrice);
    const sku = normalizeSku(get(iSku));
    const opts = [get(iOpt1), get(iOpt2), get(iOpt3)]
        .filter((o) => o && o.toLowerCase() !== "default title");

    if (handle && rawTitle) {
      byHandleMeta.set(handle, {
        title: rawTitle,
        vendor: get(iVendor),
        productType: get(iType),
        status: (get(iStatus) || "ACTIVE").toUpperCase(),
        tags: get(iTags) ? get(iTags).split(",").map((t) => t.trim()).filter(Boolean) : [],
      });
    }
    // Skip photo-only continuation rows that carry neither a price nor a SKU nor option values.
    if (!rawPrice && !sku && !opts.length) continue;

    const meta = (handle && byHandleMeta.get(handle)) || {
      title: rawTitle,
      vendor: get(iVendor),
      productType: get(iType),
      status: (get(iStatus) || "ACTIVE").toUpperCase(),
      tags: [],
    };
    const productTitle = rawTitle || meta.title || "";
    const variantTitle = opts.join(" / ");
    const fullTitle = variantTitle ? `${productTitle} - ${variantTitle}` : productTitle;
    const price = rawPrice !== "" && Number.isFinite(Number(rawPrice)) ?
      Math.round(Number(rawPrice) * 100) / 100 : null;
    const rawQty = get(iQty);
    const available = rawQty !== "" && Number.isFinite(Number(rawQty)) ? Math.trunc(Number(rawQty)) : null;

    out.push({
      offline: true,
      productGid: null,
      variantGid: null,
      inventoryItemGid: null,
      handle,
      productTitle,
      variantTitle,
      fullTitle,
      sku,
      price,
      available,
      tracked: Boolean(get(iTracker)),
      requiresShipping: get(iShipping).toLowerCase() !== "false",
      continueSelling: get(iPolicy).toLowerCase() === "continue",
      productStatus: meta.status,
      vendor: meta.vendor,
      productType: meta.productType,
      tags: meta.tags,
    });
  }
  return out;
}

/** Group items into a Map<key, item[]> for non-empty keys. */
function groupBy(items, keyFn) {
  const m = new Map();
  for (const item of items) {
    const k = keyFn(item);
    if (!k) continue;
    let arr = m.get(k);
    if (!arr) { arr = []; m.set(k, arr); }
    arr.push(item);
  }
  return m;
}

/**
 * Compute price comparison between existing TeeBox listing and Shopify price
 * after applying shopifyApps/{shop}.priceMarkupPct.
 */
function comparePrice(listingPrice, shopifyPrice, pct) {
  const lp = Number(listingPrice);
  const sp = Number(shopifyPrice);
  if (!Number.isFinite(lp) || !Number.isFinite(sp) || shopifyPrice == null) {
    return {listingPrice: Number.isFinite(lp) ? lp : null, shopifyPrice: null, expectedPrice: null, priceDiff: null, markupWarning: false};
  }
  const expected = Number(applyMarkup(sp, pct));
  const diff = Math.round((lp - expected) * 100) / 100;
  return {
    listingPrice: Math.round(lp * 100) / 100,
    shopifyPrice: Math.round(sp * 100) / 100,
    expectedPrice: Math.round(expected * 100) / 100,
    priceDiff: diff,
    markupWarning: Math.abs(diff) > 0.01,
  };
}

/**
 * Deterministic, safe 3-pass CSV-to-Shopify matcher.
 * Never guesses on 1-to-many or many-to-1 ties.
 */
function planLinks({
  listings = [],
  candidates = [],
  linkedListingIds = new Set(),
  linkedItemIds = new Set(),
  shopDomain = "",
  priceMarkupPct = 0,
  includeAllSources = false,
} = {}) {
  const pct = markupPct(priceMarkupPct);
  const skipped = [];
  const eligible = [];

  for (const l of listings) {
    const chk = checkListingEligibility(l, {linkedListingIds, includeAllSources});
    if (!chk.ok) {
      skipped.push({listingId: l && l.id ? String(l.id) : null, title: (l && l.title) || "", reason: chk.reason});
      continue;
    }
    eligible.push({
      listing: l,
      id: String(l.id),
      handle: extractListingHandle(l),
      sku: extractListingSku(l),
      normTitle: normalizeText(l.title),
    });
  }

  // Exclude candidates whose inventoryItemGid is already linked to another listing.
  const availableCandidates = [];
  const alreadyLinkedCandidates = [];
  for (let idx = 0; idx < candidates.length; idx++) {
    const c = candidates[idx];
    let cItemId = null;
    if (shopDomain && c.inventoryItemGid) {
      try { cItemId = docs.itemId(shopDomain, c.inventoryItemGid); } catch (_e) { cItemId = null; }
    }
    if (cItemId && linkedItemIds.has(cItemId)) {
      alreadyLinkedCandidates.push({candidate: c, itemId: cItemId});
      continue;
    }
    availableCandidates.push({
      idx,
      candidate: c,
      itemId: cItemId,
      handle: normalizeHandle(c.handle),
      sku: normalizeSku(c.sku),
      normFullTitle: normalizeText(c.fullTitle || c.productTitle),
      normProductTitle: normalizeText(c.productTitle),
    });
  }

  const matches = [];
  const ambiguous = [];
  const matchedListingIds = new Set();
  const matchedCandidateIdxs = new Set();
  const ambiguousListingIds = new Set();

  const recordMatch = (le, ce, method) => {
    matchedListingIds.add(le.id);
    matchedCandidateIdxs.add(ce.idx);
    // TeeBox listings store their price in "ask"; support legacy "price" values too.
    const listingPrice = le.listing.ask != null ? le.listing.ask : le.listing.price;
    const pricing = comparePrice(listingPrice, ce.candidate.price, pct);
    matches.push({
      listingId: le.id,
      listingTitle: le.listing.title || "",
      listingStatus: le.listing.status || "active",
      hidden: String(le.listing.status || "") === "hidden",
      method,
      itemId: ce.itemId,
      candidate: ce.candidate,
      ...pricing,
    });
  };

  const recordAmbiguous = (le, reason, candidateCount, detail) => {
    ambiguousListingIds.add(le.id);
    ambiguous.push({
      listingId: le.id,
      listingTitle: le.listing.title || "",
      reason,
      candidateCount,
      detail: detail || "",
    });
  };

  const remListings = () => eligible.filter((e) => !matchedListingIds.has(e.id) && !ambiguousListingIds.has(e.id));
  const remCandidates = () => availableCandidates.filter((c) => !matchedCandidateIdxs.has(c.idx));

  // Pass 1: Exact Shopify handle (+ SKU or exact variant title when a handle has multiple variants)
  {
    const ls = remListings();
    const cs = remCandidates();
    const lByH = groupBy(ls, (e) => e.handle);
    const cByH = groupBy(cs, (c) => c.handle);
    for (const [h, lArr] of lByH.entries()) {
      const cArr = cByH.get(h);
      if (!cArr || !cArr.length) continue;
      if (lArr.length === 1 && cArr.length === 1) {
        recordMatch(lArr[0], cArr[0], "handle");
        continue;
      }
      // Multi-variant handle: try exact SKU within the handle, then exact fullTitle within the handle.
      const localMatchedC = new Set();
      for (const le of lArr) {
        const pool = cArr.filter((c) => !localMatchedC.has(c.idx));
        const bySku = le.sku ? pool.filter((c) => c.sku && c.sku === le.sku) : [];
        if (bySku.length === 1 && lArr.filter((x) => x.sku === le.sku).length === 1) {
          localMatchedC.add(bySku[0].idx);
          recordMatch(le, bySku[0], "handle+sku");
          continue;
        }
        const byTitle = le.normTitle ? pool.filter((c) => c.normFullTitle === le.normTitle) : [];
        if (byTitle.length === 1 && lArr.filter((x) => x.normTitle === le.normTitle).length === 1) {
          localMatchedC.add(byTitle[0].idx);
          recordMatch(le, byTitle[0], "handle+title");
          continue;
        }
        recordAmbiguous(le, "ambiguous_handle", cArr.length, `handle=${h} (listings=${lArr.length}, variants=${cArr.length})`);
      }
    }
  }

  // Pass 2: Exact normalized SKU (strictly 1-to-1 unique across remaining)
  {
    const ls = remListings();
    const cs = remCandidates();
    const lBySku = groupBy(ls, (e) => e.sku);
    const cBySku = groupBy(cs, (c) => c.sku);
    for (const [sku, lArr] of lBySku.entries()) {
      const cArr = cBySku.get(sku);
      if (!cArr || !cArr.length) continue;
      if (lArr.length === 1 && cArr.length === 1) {
        recordMatch(lArr[0], cArr[0], "sku");
      } else {
        for (const le of lArr) {
          recordAmbiguous(le, "ambiguous_sku", cArr.length, `sku=${sku} (listings=${lArr.length}, candidates=${cArr.length})`);
        }
      }
    }
  }

  // Pass 3: Exact normalized title (strictly 1-to-1 unique on both sides)
  {
    const ls = remListings();
    const cs = remCandidates();
    const lByTitle = groupBy(ls, (e) => e.normTitle);
    // Index candidates by normFullTitle (always) — never collide across variants
    const cByTitle = groupBy(cs, (c) => c.normFullTitle);
    for (const [nt, lArr] of lByTitle.entries()) {
      const cArr = cByTitle.get(nt);
      if (!cArr || !cArr.length) continue;
      if (lArr.length === 1 && cArr.length === 1) {
        recordMatch(lArr[0], cArr[0], "title");
      } else {
        for (const le of lArr) {
          recordAmbiguous(le, "ambiguous_title", cArr.length, `title="${le.listing.title}" (listings=${lArr.length}, candidates=${cArr.length})`);
        }
      }
    }
  }

  const unmatched = remListings().map((le) => ({
    listingId: le.id,
    listingTitle: le.listing.title || "",
    listingStatus: le.listing.status || "active",
    handle: le.handle || null,
    sku: le.sku || null,
  }));

  const byMethod = {handle: 0, "handle+sku": 0, "handle+title": 0, sku: 0, title: 0};
  let markupWarnings = 0;
  for (const m of matches) {
    byMethod[m.method] = (byMethod[m.method] || 0) + 1;
    if (m.markupWarning) markupWarnings++;
  }

  return {
    matches,
    ambiguous,
    unmatched,
    skipped,
    summary: {
      totalListings: listings.length,
      eligibleListings: eligible.length,
      totalCandidates: candidates.length,
      alreadyLinkedCandidates: alreadyLinkedCandidates.length,
      matched: matches.length,
      byMethod,
      ambiguous: ambiguous.length,
      unmatched: unmatched.length,
      skipped: skipped.length,
      priceMarkupPct: pct,
      markupWarnings,
    },
  };
}

/**
 * Build the exact Firestore documents (shopifyLinks/{listingId} and
 * shopifyItems/{itemId}) expected by syncCore, soldSync, and stockCheck.
 * Never mutates or returns a write to the listing doc (preserves listing price).
 */
function buildLinkedDocs({match, listing, shopDomain, uid, now}) {
  if (!match || !match.candidate) throw new Error("match.candidate is required");
  const c = match.candidate;
  if (!c.inventoryItemGid) throw new Error("cannot build link docs without inventoryItemGid (offline CSV mode is dry-run only)");
  if (!uid) throw new Error("uid is required");
  const id = docs.itemId(shopDomain, c.inventoryItemGid);
  const listingId = String(match.listingId);
  const linkDoc = docs.assertNoTokens(docs.buildLinkDoc({shopDomain, itemId: id, uid, now}));
  const sold = Math.max(0, Math.trunc(Number(listing && listing.quantitySold) || 0));
  const itemDoc = docs.assertNoTokens({
    shopDomain,
    uid,
    productGid: c.productGid || null,
    variantGid: c.variantGid || null,
    inventoryItemGid: c.inventoryItemGid,
    snapshot: {
      productTitle: c.productTitle || "",
      variantTitle: c.variantTitle || "",
      vendor: c.vendor || "",
      productType: c.productType || "",
      tags: Array.isArray(c.tags) ? c.tags : [],
      sku: c.sku || "",
      price: c.price != null ? Number(c.price).toFixed(2) : null,
      available: c.available != null ? c.available : null,
      tracked: c.tracked === true,
      requiresShipping: c.requiresShipping !== false,
      continueSelling: c.continueSelling === true,
      status: c.productStatus || "ACTIVE",
      handle: c.handle || "",
    },
    mapped: {},
    draft: {},
    suggested: {},
    needsInfo: [],
    notes: ["linked_from_csv"],
    validation: {ok: true, errors: []},
    state: "live",
    blockedReason: null,
    listingId,
    teeboxSoldSynced: sold,
    pendingEnd: null,
    pendingPrice: null,
    lease: null,
    lastAvailable: c.available != null ? c.available : null,
    lastSyncedAt: now,
    lastError: null,
    linkedFromCsv: true,
    updatedAt: now,
  });
  return {itemId: id, listingId, linkDoc, itemDoc};
}

module.exports = {
  INELIGIBLE_STATUSES,
  normalizeText,
  normalizeSku,
  normalizeHandle,
  extractListingHandle,
  extractListingSku,
  checkListingEligibility,
  flattenShopifyProducts,
  parseCsvRows,
  parseShopifyCsv,
  comparePrice,
  planLinks,
  buildLinkedDocs,
};

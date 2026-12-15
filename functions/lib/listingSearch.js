"use strict";
// Listing search over the WHOLE live catalog (2026-12-14). Pure: no Firestore.
//
// The site used to search only the newest 300 listings it had loaded, so most
// of the catalog could never be found. searchListings.js keeps every live
// listing in memory in the small shape below and matches here.
//
// Matching is by word START, not "contains": "ping" finds Ping, never
// "shipping" or "stamping". Every word of the query must match. Titles,
// brands, categories and specs are searched first; descriptions only when
// nothing else matched.

const MAX_QUERY = 80;
const MAX_WORDS = 8;

// The fields a result card, the Browse filters and the For You ranking read.
// Never the description, never anything private.
const FIELDS = [
  "title", "brand", "cat", "specCategory", "specs", "ask", "condition", "status",
  "sellerId", "photos", "photoVariants", "quantity", "quantitySold", "watchlistCount",
  "viewDays", "createdAt", "priceEstimate", "badge", "isTest", "isTestListing", "desc",
];

const CATEGORY_WORDS = {
  "driver": "driver", "fairway": "fairway wood", "hybrid": "hybrid rescue",
  "iron-set": "iron set irons", "single-iron": "single iron", "wedge": "wedge",
  "putter": "putter", "shaft": "shaft", "bag": "golf bag", "shoes": "golf shoes",
  "apparel": "apparel", "balls": "golf balls", "headcover": "headcover head cover",
  "accessories": "accessories", "clubs": "golf clubs", "bags": "golf bags",
  "headcovers": "headcovers head covers", "shafts": "shafts",
};
const SEARCHED_SPECS = [
  "model", "shaftBrand", "shaftModel", "shaftType", "grind", "headStyle", "clubType",
  "bagType", "apparelType", "hcType", "itemType", "grip",
];

/** Lowercase words: letters and digits, decimals kept ("10.5"). */
function words(s) {
  return String(s == null ? "" : s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
      .replace(/['’]/g, "").match(/\d+\.\d+|[a-z0-9]+/g) || [];
}

/** The words of a text plus each neighbouring pair joined ("t 100" also as "t100"). */
function index(text) {
  const w = words(text);
  const out = new Set(w);
  for (let i = 0; i + 1 < w.length; i++) out.add(w[i] + w[i + 1]);
  return [...out];
}

/** "drivers" also tries "driver"; short words and "ss" endings are left alone. */
function forms(word) {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? [word, word.slice(0, -1)] : [word];
}

const starts = (idx, word) => forms(word).some((f) => idx.some((w) => w.startsWith(f)));

/** Every query word starts a word in `idx`, alone or joined to its neighbour. */
function matchesAll(idx, q) {
  return q.length > 0 && q.every((w, i) => starts(idx, w) ||
    (i > 0 && starts(idx, q[i - 1] + w)) ||
    (i + 1 < q.length && starts(idx, w + q[i + 1])));
}

const millis = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : Number(t) || 0);

/**
 * One listing as kept in memory: `card` is sent to the browser, the rest is
 * for matching. Null when buyers must not see it.
 * @param {string} id
 * @param {object} d listings/{id}
 * @param {function(object, string): boolean} isTest
 * @return {{card: object, main: string[], desc: string[], at: number}|null}
 */
function toEntry(id, d, isTest) {
  if (!d || !["active", "pending"].includes(d.status)) return null;
  if (!Array.isArray(d.photos) || !d.photos.length) return null;
  if (isTest && isTest(d, id)) return null;
  const at = millis(d.createdAt);
  const v0 = (d.photoVariants && d.photoVariants["0"]) || {};
  const thumb = {};
  if (v0.w400) thumb.w400 = v0.w400;
  if (v0.w800) thumb.w800 = v0.w800;
  const card = {
    id, title: String(d.title || ""), brand: String(d.brand || ""), cat: String(d.cat || ""),
    specCategory: String(d.specCategory || ""), specs: d.specs || {}, ask: Number(d.ask) || 0,
    condition: String(d.condition || ""), status: d.status, sellerId: String(d.sellerId || ""),
    photo: String(d.photos[0] || ""), photoCount: d.photos.length, createdAt: at,
  };
  if (thumb.w400 || thumb.w800) card.thumb = thumb;
  // Optional numbers: left out when empty, to keep a big result small.
  for (const k of ["quantity", "quantitySold", "watchlistCount"]) {
    if (Number(d[k]) > 0) card[k] = Number(d[k]);
  }
  if (d.viewDays && Object.keys(d.viewDays).length) card.viewDays = d.viewDays;
  if (d.priceEstimate && Number(d.priceEstimate.mid) > 0) card.mid = Number(d.priceEstimate.mid);
  if (d.badge) card.badge = d.badge;
  const specText = SEARCHED_SPECS.map((k) => card.specs[k]).filter(Boolean).join(" | ");
  const main = [card.title, card.brand, CATEGORY_WORDS[card.specCategory] || "",
    CATEGORY_WORDS[card.cat] || card.cat, specText].flatMap(index);
  return {card, main: [...new Set(main)], desc: words(d.desc), at};
}

// Browse category -> specCategory values. A listing with no specCategory (or
// "other") is always kept: the browser decides those by title.
const CLUB_CATS = {
  driver: ["driver"], fairway: ["fairway"], hybrid: ["hybrid"], wedge: ["wedge"],
  putter: ["putter"], irons: ["iron-set", "single-iron"],
};

/**
 * Could this listing belong to the category? Deliberately loose: the browser
 * applies the exact rule (chipMatches), so this may keep too much but must
 * never drop a real match.
 */
function inCategory(card, cat) {
  const want = CLUB_CATS[cat];
  if (!want) return true;
  return !card.specCategory || card.specCategory === "other" || want.includes(card.specCategory);
}

/**
 * @param {Array<object>} entries toEntry results
 * @param {{q?: string, cat?: string, brand?: string}} query
 * @return {Array<object>} cards, newest first
 */
function search(entries, query) {
  const q = words(String(query.q || "").slice(0, MAX_QUERY)).slice(0, MAX_WORDS);
  const brand = String(query.brand || "").trim().toLowerCase();
  let out = entries;
  if (String(query.q || "").trim()) {
    out = entries.filter((e) => matchesAll(e.main, q));
    if (!out.length) out = entries.filter((e) => matchesAll(e.main.concat(e.desc), q));
  }
  if (query.cat && query.cat !== "all") out = out.filter((e) => inCategory(e.card, query.cat));
  if (brand) out = out.filter((e) => e.card.brand.trim().toLowerCase() === brand);
  return out.slice().sort((a, b) => b.at - a.at).map((e) => e.card);
}

module.exports = {FIELDS, MAX_QUERY, words, index, matchesAll, toEntry, inCategory, search};

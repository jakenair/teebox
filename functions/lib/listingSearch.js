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
//
// Shop names (2026-12-15): any part of a seller's public name finds the shop
// (searchShops), and its listings join the results. Gear that matches by
// itself always comes first, and words most shops share ("golf", "shop")
// never pull in a shop's listings, or "golf" would add whole catalogs.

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

/**
 * Lowercase words: letters and digits, decimals kept ("10.5"). Dotted initials
 * are one word (2026-12-31): "L.A.B." and "L.A.B" read "lab", "P.X.G." reads
 * "pxg". "MEZZ.1", "OZ.1i" and "54.10" are left alone.
 */
function words(s) {
  return String(s == null ? "" : s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
      .replace(/['’]/g, "")
      .replace(/(?<![a-z0-9.])[a-z](?:\.[a-z])+(?![a-z0-9])\.?/g, (m) => m.replace(/\./g, "") + " ")
      .match(/\d+\.\d+|[a-z0-9]+/g) || [];
}

/**
 * One key per brand however it is written: "L.A.B. Golf", "L.A.B", "LAB" and
 * "lab golf" are the same brand. A trailing "golf" is dropped unless it is
 * the whole name.
 */
function brandKey(s) {
  const w = words(s);
  if (w.length > 1 && w[w.length - 1] === "golf") w.pop();
  return w.join("");
}

// L.A.B.'s DF putters are "Directed Force" putters; listings rarely spell it out.
const DIRECTED_FORCE = /\bdf[ -]?(2\.1|3)/i;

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

// Short words (2026-12-31). A word of three letters or fewer often starts a
// longer, unrelated one ("lab" starts "label"). Those still match, but a
// listing that has the word itself comes first, and one whose BRAND is the
// word comes before both: 0 = brand, 1 = the word itself, 2 = only a longer word.
const SHORT = 3;
function exactness(e, q) {
  const short = q.filter((w) => w.length <= SHORT && !/^\d+$/.test(w));
  if (!short.length) return 0;
  const has = (idx, w) => forms(w).some((f) => idx.includes(f));
  const brand = index(e.card.brand);
  if (short.every((w) => has(brand, w))) return 0;
  return short.every((w) => has(e.main, w)) ? 1 : 2;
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
  const also = DIRECTED_FORCE.test(card.title + " | " + specText) ? "directed force" : "";
  const main = [card.title, card.brand, CATEGORY_WORDS[card.specCategory] || "",
    CATEGORY_WORDS[card.cat] || card.cat, specText, also].flatMap(index);
  const kind = card.kind = kindOf(d);
  return {card, main: [...new Set(main)], desc: words(d.desc), at, kind};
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

// ── Category chips and ranking (2026-12-17) ────────────────────────────
// The chip a listing counts under on the search results page. It is the
// listing's own category; a missing or "other" one is read from the title.
const KINDS = new Set(["driver", "fairway", "hybrid", "iron-set", "single-iron", "wedge", "putter", "shaft",
  "bag", "apparel", "shoes", "balls", "headcover", "accessories"]);
// First match wins: things made FOR a club come before the club itself, so a
// "putter grip" is never a putter.
const TITLE_KINDS = [
  ["headcover", /\b(head ?cover|putter cover|blade cover|mallet cover)/],
  ["accessories", /\b(grips?\b(?=.*\b(standard|midsize|jumbo|oversized?|60x|full set)\b)|hand warmer|divot|ball marker|towel|glove|rangefinder|umbrella|strap|alignment|training)/],
  ["apparel", /\b(polo|shirt|hat|visor|beanie|hoodie|jacket|pullover|vest|shorts|pants|trunks|skort|windbreaker|sweater|belt)\b/],
  ["shoes", /\b(shoes?|cleats|sneakers?)\b/],
  ["bag", /\b(stand|cart|staff|carry|golf|sunday|tour|travel) bag\b/],
  ["balls", /\b(golf balls?|dozen|pro v1x?)\b/],
  ["shaft", /\bshaft only\b/],
  ["iron-set", /\biron sets?\b|\birons\b/],
  ["putter", /\bputter\b/], ["wedge", /\bwedge\b/], ["hybrid", /\b(hybrid|rescue)\b/],
  ["single-iron", /\b([1-9]|one|two|three|four|five|six|seven|eight|nine) ?-?iron\b/],
  ["fairway", /\b(fairway|[3579] ?-?wood)\b/], ["driver", /\bdriver\b/],
];
function kindOf(d) {
  const title = String(d.title || "").toLowerCase();
  const own = String(d.specCategory || "");
  // Sold one at a time, a pitching wedge is filed as a single iron ("PW").
  // Someone tapping Wedges expects it there.
  if (own === "single-iron") return /\b(pitching|gap|approach|sand|lob) wedge\b/.test(title) ? "wedge" : own;
  if (KINDS.has(own)) return own;
  const hit = TITLE_KINDS.find(([, re]) => re.test(title));
  if (hit) return hit[0];
  return {apparel: "apparel", shoes: "shoes", balls: "balls", bags: "bag", headcovers: "headcover", shafts: "shaft"}[d.cat] || "accessories";
}

// Order for a search: clubs, then bags and shafts, then everything else.
const TIER = {"bag": 1, "shaft": 1, "headcover": 2, "shoes": 2, "apparel": 2, "balls": 2, "accessories": 2};
// A search that names a kind of item ("scotty headcover") wants that kind
// first, whatever its tier. The add-on words win over the club words they come
// with: "putter cover" is a headcover search.
const ASKED = [
  [["headcover"], ["headcover", "headcovers", "cover", "covers"]],
  [["accessories"], ["accessories", "accessory", "grip", "grips", "towel", "glove", "gloves", "strap", "rangefinder", "divot"]],
  [["shaft"], ["shaft", "shafts"]], [["bag"], ["bag", "bags"]],
  [["shoes"], ["shoe", "shoes"]], [["balls"], ["ball", "balls"]],
  [["apparel"], ["apparel", "hat", "hats", "polo", "polos", "shirt", "shirts", "jacket", "hoodie", "vest", "visor", "shorts", "pants"]],
  [["iron-set"], ["set", "sets"]], [["iron-set", "single-iron"], ["iron", "irons"]],
  [["driver"], ["driver", "drivers"]], [["hybrid"], ["hybrid", "hybrids", "rescue"]], [["wedge"], ["wedge", "wedges"]],
  [["putter"], ["putter", "putters"]], [["fairway"], ["fairway", "fairways", "wood", "woods"]],
];
function askedKinds(q) {
  const hit = ASKED.find(([, w]) => q.some((x) => w.includes(x)));
  return hit ? hit[0] : null;
}
const CONDITION = {"new with tags": 1, "like new": 1, "very good": 0.5, "fair": -1};

/**
 * How high a matching listing sits within its tier. Brand first, then full
 * sets and price, nudged by condition, photos and age, so a well-kept $400
 * driver passes a $20 one but a rough one does not pass its equal.
 */
function score(e, q, now) {
  const c = e.card;
  let s = 0;
  if (starts(words(c.brand), q[0] || " ") || (q[1] && starts(words(c.brand), q[1]))) s += 2;
  if (e.kind === "iron-set") s += 3;
  // Each doubling of price from $20 to about $1,000 is worth one point. The
  // cap keeps a made-up price from buying the top spot.
  s += Math.min(5.6, Math.max(0, Math.log2(Math.max(1, c.ask) / 20)));
  s += CONDITION[c.condition.toLowerCase()] || 0;
  s += c.photoCount >= 4 ? 0.5 : (c.photoCount < 2 ? -0.5 : 0);
  if (now - e.at < 14 * 864e5) s += 0.5;
  return s;
}

// Words that don't tell one shop from another.
const SHOP_GENERIC = new Set(["golf", "golfs", "club", "clubs", "shop", "shops", "store", "pro", "gear", "the", "a", "an",
  "it", "its", "my", "of", "and", "co", "company", "inc", "llc", "sports", "sport", "teebox", "member"]);
const squash = (s) => words(s).join("");
const shopWords = (s) => words(s).filter((w) => w !== "and");

/**
 * One seller as kept in memory.
 * @param {string} id uid
 * @param {Array<string>} names public names, the one to show first
 * @param {string} [avatar]
 * @return {{id: string, avatar: string, names: Array<object>}|null}
 */
function toShop(id, names, avatar) {
  const seen = new Set(); const out = [];
  for (const raw of names) {
    const name = String(raw || "").trim().slice(0, 60); const sq = squash(name);
    if (!sq || seen.has(sq)) continue;
    seen.add(sq);
    const w = shopWords(name);
    const own = new Set(w.filter((x) => !SHOP_GENERIC.has(x)));
    for (let i = 0; i + 1 < w.length; i++) if (!SHOP_GENERIC.has(w[i])) own.add(w[i] + w[i + 1]);
    out.push({name, sq, idx: index(w.join(" ")), own: [...own]});
  }
  return out.length ? {id, avatar: String(avatar || ""), names: out} : null;
}

/** How a query fits one name: 2 = names this shop, 1 = only appears in it, 0 = no. */
function nameFit(n, q) {
  const w = shopWords(q); const sq = squash(q);
  if (!w.length) return 0;
  if (sq.length >= 5 && n.sq.startsWith(sq) && n.own.some((o) => sq.includes(o) || (o.length > 3 && sq.includes(o.slice(0, 3))))) return 2;
  if (matchesAll(n.idx, w)) return w.some((x) => x.length >= 3 && !SHOP_GENERIC.has(x) && starts(n.own, x)) ? 2 : 1;
  return sq.length >= 3 && n.sq.includes(sq) ? 1 : 0;
}

/**
 * Shops whose public name contains the query, best fit first.
 * @param {Array<object>} shops toShop results
 * @param {string} query
 * @return {Array<{id: string, name: string, avatar: string, fit: number}>}
 */
function searchShops(shops, query) {
  const q = String(query || "").slice(0, MAX_QUERY).trim();
  if (squash(q).length < 2) return [];
  return (shops || []).map((s) => {
    let best = null;
    for (const n of s.names) {
      const fit = nameFit(n, q);
      if (fit && (!best || fit > best.fit)) best = {id: s.id, name: n.name, avatar: s.avatar, fit};
    }
    return best;
  }).filter(Boolean).sort((a, b) => b.fit - a.fit || a.name.localeCompare(b.name));
}

/** "gimmie wedge": some words name the shop, the rest describe the item. */
function shopAndItem(shops, entries, q) {
  if (q.length < 2) return [];
  const byId = new Map((shops || []).map((s) => [s.id, s]));
  return entries.filter((e) => {
    const s = byId.get(e.card.sellerId);
    if (!s) return false;
    return s.names.some((n) => {
      const named = q.filter((w) => w.length >= 3 && !SHOP_GENERIC.has(w) && starts(n.own, w));
      return named.length > 0 && q.every((w) => named.includes(w) || starts(e.main, w) || starts(n.idx, w));
    });
  });
}

/**
 * @param {Array<object>} entries toEntry results
 * @param {{q?: string, cat?: string, brand?: string}} query
 * @param {Array<object>} [shops] toShop results; without them shop names are not searched
 * @param {number} [now]
 * @return {Array<object>} cards. A search: gear that matches itself, then the named shop's; in each,
 *   the kind asked for, then clubs, bags and shafts, the rest; best score first. No search: newest first.
 */
function search(entries, query, shops, now = Date.now()) {
  const q = words(String(query.q || "").slice(0, MAX_QUERY)).slice(0, MAX_WORDS);
  const brand = brandKey(query.brand);
  let out = entries;
  let own = null;
  if (String(query.q || "").trim()) {
    out = entries.filter((e) => matchesAll(e.main, q));
    const found = searchShops(shops, query.q);
    const ids = new Set(found.filter((s) => s.fit === 2 || !out.length).map((s) => s.id));
    // Appearing somewhere inside a name ("golf", "ping" in "Topping") only counts
    // when nothing else matched, and never for a shared word alone.
    if (found.length && !found.some((s) => s.fit === 2) && shopWords(query.q).every((w) => [...SHOP_GENERIC].some((g) => g.startsWith(w)))) ids.clear();
    own = new Set(out);
    if (ids.size) out = out.concat(entries.filter((e) => ids.has(e.card.sellerId) && !own.has(e)));
    if (!out.length) out = shopAndItem(shops, entries, q);
    if (!out.length) out = entries.filter((e) => matchesAll(e.main.concat(e.desc), q));
  }
  if (query.cat && query.cat !== "all") out = out.filter((e) => inCategory(e.card, query.cat));
  if (brand) out = out.filter((e) => brandKey(e.card.brand) === brand);
  const late = (e) => (own && own.size && !own.has(e) ? 1 : 0);
  if (!q.length) return out.slice().sort((a, b) => b.at - a.at).map((e) => e.card);
  const asked = askedKinds(q);
  const tier = (e) => (asked && asked.includes(e.kind) ? -1 : (TIER[e.kind] || 0));
  return out.map((e) => ({e, l: late(e), x: exactness(e, q), t: tier(e), s: score(e, q, now)}))
      .sort((a, b) => a.l - b.l || a.x - b.x || a.t - b.t || b.s - a.s || b.e.at - a.e.at).map((x) => x.e.card);
}

module.exports = {FIELDS, MAX_QUERY, words, brandKey, index, matchesAll, toEntry, inCategory, kindOf, search, toShop, searchShops};

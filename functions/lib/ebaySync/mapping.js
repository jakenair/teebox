"use strict";
// One eBay item (Browse API getItem) -> a TeeBox listing input (2026-12-17). Pure.
//
// eBay's item specifics first, then the title, then what the description states
// outright. Where two of them disagree, or something required is missing, the
// item is HELD and the seller is asked: nothing is guessed. Same rules as the
// approved Bay Golf and Gimmie imports, minus everything shop-specific.
//
// The seller's own answers (draft) always win and settle a disagreement.

const schema = require("../listingSchema");
const T = require("./titleRules");
const X = require("./textRules");

const {SPECS} = schema;
const MAX_PHOTOS = 8;
const MAX_QTY = 99;
const FIELD_NAME = {dexterity: "hand", flex: "flex", loft: "loft", shaftType: "shaft material", ironNumber: "iron number", headStyle: "head shape",
  length: "length", clubType: "club type", tipSize: "tip size"};

const BLOCK = {
  not_golf: "This isn't a golf item.",
  auction: "Auctions can't be synced, only fixed-price listings.",
  variations: "This eBay listing has options to choose from. List each one on TeeBox yourself.",
  parts: "eBay lists it as for parts or not working.",
  not_usd: "TeeBox lists in US dollars only.",
  under_floor: `TeeBox's minimum price is $${schema.PRICE_FLOOR}.`,
  no_photo: "It has no photos on eBay.",
};

const aspectsOf = (item) => {
  const o = {};
  for (const a of item.localizedAspects || []) if (a && a.name) o[String(a.name).toLowerCase().trim()] = String(a.value || "").trim();
  return o;
};

/** eBay's order, the largest size it keeps, no repeats. */
function photosOf(item) {
  const urls = [item.image, ...(item.additionalImages || [])].map((x) => x && x.imageUrl).filter((u) => /^https:\/\/i\.ebayimg\.com\//.test(u || ""));
  return [...new Set(urls.map((u) => u.replace(/\/s-l\d+\.(jpg|jpeg|png|webp)/i, "/s-l1600.$1")))].slice(0, MAX_PHOTOS);
}

/** Units for sale now; eBay may only say "more than 10". null = eBay didn't say. */
function quantityOf(item) {
  const a = (item.estimatedAvailabilities || [])[0] || {};
  for (const v of [a.estimatedRemainingQuantity, a.estimatedAvailableQuantity]) if (Number.isFinite(v)) return Math.max(0, Math.min(MAX_QTY, Math.trunc(v)));
  return Number.isFinite(a.availabilityThreshold) ? Math.min(MAX_QTY, a.availabilityThreshold) : null;
}

const priceOf = (item) => {
  const n = item.price ? Number(item.price.value) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

/** eBay's condition, graded down when unsure. null = eBay gave none, so the seller is asked. */
function conditionOf(item, title) {
  const byId = {1000: "New with Tags", 1500: "Like New", 1750: "Good", 2000: "Like New", 2010: "Like New", 2020: "Very Good", 2030: "Good", 2500: "Good", 2750: "Like New",
    4000: "Very Good", 5000: "Good", 6000: "Fair"};
  const id = Number(item.conditionId);
  if (byId[id]) return byId[id];
  if (id !== 3000) return null;
  const t = title.toLowerCase();
  if (/\b(fair|worn|rough|as[- ]is|needs|crack|dent|rust(ed|y)?|scuff|chip(ped)?|scratch(es|ed)?|nick|ding|wear|bent|loose|split)\b/.test(t)) return "Fair";
  if (/\b(mint|excellent|like new|pristine|near new|nos|never used)\b/.test(t)) return "Very Good";
  return "Good";
}

/** Values as our own options; anything we don't have is dropped. */
function matchSpecs(category, raw) {
  const spec = SPECS.categories[category];
  const out = {};
  if (!spec) return out;
  for (const f of spec.fields) {
    let v = raw[f.k];
    if (f.k === "loft" && raw.loftNum != null && ["driver", "fairway", "hybrid", "wedge"].includes(category)) v = T.loftOpt(raw.loftNum, category);
    if (f.k === "length" && category === "putter" && raw.lengthNum != null) v = String(Math.round(raw.lengthNum * 2) / 2) + "\"";
    if (v == null || v === "") continue;
    if (f.type === "select") { const m = schema.matchOption(v, f.options || []); if (m) out[f.k] = m; } else out[f.k] = String(v).slice(0, 120);
  }
  return out;
}

const bagWords = /\b(golf|staff|cart|stand|carry|bag|\d-way|\d-div)\b/i;

/** Category and what the title says about it. `hold` = why a person has to look. */
function route(item, title, a) {
  const t = title;
  const cat = String(item.categoryPath || "").split("|").pop().trim();
  const b = T.findBrand(t);
  const ebayType = a["golf club type"] || a["club type"] || "";
  if (/golf clubs?( & shafts)?$/i.test(cat)) {
    let k = T.clubKind(t);
    if (k.kind === "unknown") {
      const kind = /wedge/i.test(ebayType) ? "wedge" : /fairway/i.test(ebayType) ? "fairway" : /hybrid/i.test(ebayType) ? "hybrid" : /putter/i.test(ebayType) ? "putter" : /driver/i.test(ebayType) ? "driver" : null;
      if (kind) k = {kind, from: "ebay"};
    }
    // A pitching wedge whose loft eBay states is a wedge; without one it is the set's PW.
    if (k.kind === "single-iron" && k.num === "PW" && /wedge/i.test(ebayType) && /\d{2}/.test(a.loft || "")) k = {kind: "wedge"};
    const model = T.modelFrom(t, b, T.CLUB_STOP);
    const base = {model, dexterity: T.hand(t), flex: T.flex(t), shaftBrand: T.shaftBrand(t)};
    const hc = T.hasHC(t) ? "Yes" : null;
    switch (k.kind) {
      case "putter": {
        const L = T.lengthIn(t);
        const style = /mid[- ]?mallet/i.test(t) ? "Mid-mallet" : /mallet/i.test(t) ? "Mallet" : /blade|anser|newport|\bzing\b|\bpal\b|bulls?eye|8802|wilson 8813/i.test(t) ? "Blade" : null;
        return {b, category: "putter", specs: {model, length: L != null ? String(Math.round(L * 2) / 2) + "\"" : null, headStyle: style, dexterity: base.dexterity, headcover: hc}};
      }
      case "driver": {
        const bare = /driver\s+(\d{1,2}(?:\.5)?)\b(?!\s*")/i.exec(t);
        const n = T.loftNum(t);
        return {b, category: "driver", from: k.from, specs: {...base, loft: T.loftOpt(n != null ? n : bare ? Number(bare[1]) : null, "driver"), headcover: hc}};
      }
      case "fairway": case "hybrid": return {b, category: k.kind, from: k.from, specs: {...base, loft: T.loftOpt(T.loftNum(t), k.kind), headcover: hc}};
      case "wedge": case "chipper": {
        const s = {...base, loft: T.loftOpt(T.loftIn(t), "wedge")};
        if (/\bwedge[- ]?flex\b/i.test(t)) s.flex = "Wedge";
        return {b, category: "wedge", from: k.from, specs: s};
      }
      case "single-iron": return {b, category: "single-iron", specs: {...base, ironNumber: k.num || null, shaftType: T.shaftType(t)}};
      case "set": {
        const m = /\b([2-7])\s*-\s*(pw|sw|gw|aw|lw|9)\b/i.exec(t);
        if (!m || !/iron/i.test(t)) {
          if (/iron/i.test(t)) return {b, category: "iron-set", specs: {...base, shaftType: T.shaftType(t)}}; // an iron set that doesn't say which clubs
          return {b, category: null, hold: "It looks like a mixed set. Choose what it is, or list the clubs separately."};
        }
        // Wedges named after the range ("5-9, GW") go in the model text, never into the range end.
        const ex = /^\s*[,+&]\s*((?:pw|gw|aw|sw|lw)(?:\s*[,+&/]\s*(?:pw|gw|aw|sw|lw))*)\b/i.exec(t.slice(m.index + m[0].length));
        const extras = ex ? ex[1].toUpperCase().split(/\s*[,+&/]\s*/) : [];
        const n = (m[2].toUpperCase() === "9" ? 9 : 10) - Number(m[1]) + 1 + extras.length;
        const makeup = `${m[1]}-${m[2].toUpperCase()}${extras.length ? " + " + extras.join(" + ") : ""}`;
        return {b, category: "iron-set", setMakeup: makeup, specs: {...base, model: (model ? model + " " : "") + `(${makeup})`, setFrom: m[1], setTo: m[2].toUpperCase(),
          shaftType: T.shaftType(t), shipBox: n >= 8 ? "full" : n >= 4 ? "partial" : "single"}};
      }
      case "head-only": return {b, category: null, hold: "It's a club head with no shaft. Choose how to list it."};
      case "driving-iron": return {b, category: "single-iron", hold: "It's a driving or utility iron. Add its number.", specs: {...base, shaftType: T.shaftType(t)}};
      default: return {b, category: null, hold: "We couldn't tell what kind of club it is."};
    }
  }
  if (/shafts?$/i.test(cat)) {
    const ct = /driver/i.test(t) ? "Driver" : /fairway/i.test(t) ? "Fairway" : /hybrid/i.test(t) ? "Hybrid" : /wedge/i.test(t) ? "Wedge" : /putter/i.test(t) ? "Putter" :
      /\biron\b|\.355|\.370|c-taper|modus|kbs tour|speedstep|elevate|dynamic gold/i.test(t) ? "Iron" : null;
    const tip = /\.335/.test(t) ? ".335" : /\.350/.test(t) ? ".350" : /\.355/.test(t) ? ".355 taper" : /\.370/.test(t) ? ".370" : null;
    const L = T.lengthIn(t);
    return {b, category: "shaft", specs: {model: T.modelFrom(t, b, /\b(stiff|regular|senior|x[- ]?stiff|extra|graphite|steel|\d{2}(\.\d+)?"|\.3\d\d|driver|fairway|wood|iron|shaft)\b/i) || b.brand,
      clubType: ct, flex: T.flex(t), tipSize: tip, shaftType: T.shaftType(t), length: L ? L + "\"" : null}};
  }
  if (/head ?covers?$/i.test(cat)) {
    return {b, category: "headcover", specs: {hcType: /putter|blade|mallet/i.test(t) ? "Putter" : /iron/i.test(t) ? "Iron covers" : /hybrid/i.test(t) ? "Hybrid" : /driver|1w/i.test(t) ? "Driver" :
      /\b(\d+|eleven)\s*wood\b|fairway|\d+w\b/i.test(t) ? "Fairway" : null}};
  }
  if (/bags?$/i.test(cat)) {
    if (/strap|backpack/i.test(t)) return {b, category: "accessories", specs: {itemType: "Bag strap"}};
    return {b, category: "bag", specs: {model: T.modelFrom(t, b, bagWords) || b.brand,
      bagType: /staff/i.test(t) ? "Staff" : /cart/i.test(t) ? "Cart" : /stand/i.test(t) ? "Stand" : /carry|sunday/i.test(t) ? "Carry" : /travel/i.test(t) ? "Travel" : null}};
  }
  if (/balls?$/i.test(cat)) {
    const q = /\b(12|24|36|48)\b/.exec(t) || (/\bdozen\b/i.test(t) && !/\d+\s*dozen/i.test(t) ? [0, "12"] : null);
    return {b, category: "balls", specs: {model: T.modelFrom(t, b, /\b(lot|\d+ pieces|dozen|\d+)\b/i) || "Assorted", quantity: q ? q[1] : "Other"}};
  }
  if (/shoes$/i.test(cat)) {
    const m = /\b(\d{1,2}(\.5)?)\b/.exec(t.replace(/men'?s\s*/i, ""));
    return {b, category: "shoes", specs: {model: T.modelFrom(t, b, /\b(men|\d|vintage|leather)\b/i) || b.brand, size: a["us shoe size"] || (m ? m[1] : null)}};
  }
  if (/hats?$/i.test(cat)) return {b, category: "apparel", specs: {apparelType: "Hat", size: a.size || "Other"}};
  const ACC = [[/training aid|swing trainer/i, "Training aid"], [/divot tool/i, "Divot tool"], [/tools? & supplies/i, "Club wrench"], [/grips?$/i, "Grip"], [/weights?$/i, "Weight kit"],
    [/rangefinder|gps/i, "Rangefinder"], [/bag tags?$/i, "Bag tag"], [/gloves?$/i, "Glove"], [/tees$/i, "Tees"], [/towels?$/i, "Towel"], [/umbrellas?$/i, "Umbrella"], [/ball markers?$/i, "Ball marker"]];
  const acc = ACC.find(([re]) => re.test(cat));
  if (acc) return {b, category: "accessories", specs: {itemType: acc[1]}};
  return {b, category: null, hold: "Choose a category for it."};
}

/**
 * "Hybrid" irons and wedges: eBay's club number decides, then a loft of 40 or
 * more. "Hybrid-Style" stays in the title.
 */
function hybridStyle(r, title, a) {
  const type = a["golf club type"] || a["club type"] || "";
  if (!/hybrid/i.test(type) || !/wedge|iron/i.test(type) || !r.category) return {r, title};
  const cn = String(a["club number"] || "");
  const loft = (/(\d{2}(?:\.\d)?)/.exec(String(a.loft || "")) || [])[1];
  const im = /^\s*([1-9])\s*-?\s*(iron)?\s*$/i.exec(cn) || /\b([1-9])\s*-?\s*iron\b/i.exec(cn);
  const cat = /wedge|\b(pw|gw|aw|uw|sw|lw)\b/i.test(cn) ? "wedge" : im ? "single-iron" : loft && Number(loft) >= 40 ? "wedge" : null;
  if (!cat) return {r, title};
  const {loft: _drop, ...keep} = r.specs || {};
  const tt = cat === r.category || /hybrid[- ]style/i.test(title) ? title : /\bhybrid\b/i.test(title) ? title.replace(/\bhybrid\b/i, "Hybrid-Style") : title;
  return {title: tt, r: {...r, category: cat, settled: true, specs: cat === r.category ? r.specs : {...keep, ...(im && cat === "single-iron" ? {ironNumber: im[1]} : {})}}};
}

const CAT_WORD = {"driver": /driver/i, "fairway": /fairway|wood/i, "hybrid": /hybrid|rescue/i, "wedge": /wedge/i, "putter": /putter/i, "single-iron": /iron/i, "iron-set": /iron/i};
const MODEL_JUNK = /\b(driver|wood|irons?|wedge|putter|hybrid|shaft|club|made in|only|flex|graphite|steel|stiff|regular|mph|\d+\s?g)\b/i;
const NOT_BRAND = /^(none|unbranded|n\/?a|tour|generic|.*silver scot|master iron|hammer|replace|custom built.*)$/i;
const PART_BRAND = /^(golf pride|aldila|true temper|mitsubishi|ust|fujikura|lamkin|kbs)/i;
const compact = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v != null && v !== ""));

/**
 * @param {object} item Browse getItem body
 * @return {{itemId, title, brand, category, condition, price, quantity, description, specs, photos, blocked: string|null, asks: string[]}}
 *   asks: why a person has to look, in words for the seller
 */
function mapItem(item) {
  const a = aspectsOf(item);
  const title0 = T.cleanTitle(item.title || "");
  const price = priceOf(item);
  const photos = photosOf(item);
  const qty = quantityOf(item);
  const out = {itemId: String(item.legacyItemId || ""), title: title0.slice(0, 120), brand: "", category: null, condition: conditionOf(item, title0), price,
    quantity: qty == null ? 1 : qty, description: "", specs: {}, photos, blocked: null, asks: []};
  const path = String(item.categoryPath || "");
  if (!/(^|\|)golf(\||$| )/i.test(path) || /baseball/i.test(path + " " + title0)) out.blocked = "not_golf";
  else if (!(item.buyingOptions || []).includes("FIXED_PRICE")) out.blocked = "auction";
  else if (item.primaryItemGroup) out.blocked = "variations";
  else if (Number(item.conditionId) === 7000) out.blocked = "parts";
  else if (!item.price || item.price.currency !== "USD") out.blocked = "not_usd";
  else if (price < schema.PRICE_FLOOR) out.blocked = "under_floor";
  else if (!photos.length) out.blocked = "no_photo";

  const h = hybridStyle(route(item, title0, a), title0, a);
  const r = h.r; const category = r.category; const b = r.b;
  const junior = T.isJunior(h.title);
  out.title = (junior && !/\bjunior\b/i.test(h.title) ? h.title + " Junior" : h.title).slice(0, 120).trim();
  const ebay = X.specsFromAspects(a, category);
  const isClub = !["shaft", "accessories"].includes(category);
  const eb = ebay.brand && !NOT_BRAND.test(ebay.brand) && !(isClub && PART_BRAND.test(ebay.brand)) ? ebay.brand.slice(0, 60) : null;
  const titleBrandOk = b.sure && !(isClub && PART_BRAND.test(b.brand));
  out.brand = titleBrandOk ? (b.brand === "MacGregor Jack Nicklaus" ? "MacGregor" : b.brand) : eb || "";
  if (r.hold) out.asks.push(r.hold);
  if (!category) { out.category = null; out.description = X.cleanDescription(item.description || item.shortDescription, {max: 600}); return out; }
  out.category = category;

  const d = X.readDescription(item.description || item.shortDescription || "");
  const said = X.specsFromFacts(d.facts);
  const fromTitle = compact(r.specs);
  const ebayOnly = matchSpecs(category, ebay);
  const descOnly = matchSpecs(category, said.specs);
  const titleSpecs = matchSpecs(category, fromTitle);
  const specs = {...descOnly, ...ebayOnly, ...titleSpecs, ...pickEbay(ebayOnly, titleSpecs)};
  if (titleSpecs.flex === "Wedge") specs.flex = "Wedge";
  if (titleSpecs.model) {
    const e = String(ebay.model || "");
    specs.model = e.toLowerCase().startsWith(titleSpecs.model.toLowerCase()) && !MODEL_JUNK.test(e) ? e : titleSpecs.model;
  }
  if (specs.model) {
    specs.model = T.tidyModel(specs.model, out.brand) || T.tidyModel(ebayOnly.model, out.brand);
    if (!specs.model) delete specs.model;
  }
  if (specs.loft === "Other") { delete specs.loft; out.asks.push("Its loft isn't in our list. Check the loft and the club type."); }

  for (const k of Object.keys(FIELD_NAME)) {
    if (k === "flex" && titleSpecs.flex === "Wedge") continue;
    const t = titleSpecs[k]; const e = ebayOnly[k]; const s = descOnly[k];
    const vals = [...new Set([t, e, ["dexterity", "flex", "loft", "length"].includes(k) ? s : null].filter((v) => v && v !== "Other").map(String))];
    if (vals.length > 1) { delete specs[k]; out.asks.push(`Your eBay listing gives two answers for ${FIELD_NAME[k]}: ${vals.join(" and ")}.`); }
  }
  for (const k of said.unsure) {
    const f = {loftNum: "loft", lengthNum: null}[k] === undefined ? k : {loftNum: "loft", lengthNum: null}[k];
    if (f && SPECS.categories[category].fields.some((x) => x.k === f) && specs[f] && !titleSpecs[f] && !ebayOnly[f]) { delete specs[f]; out.asks.push(`Your description gives two answers for ${FIELD_NAME[f]}.`); }
  }
  const type = a["golf club type"] || a["club type"] || "";
  const wedgeWord = /wedge|sand iron/i.test(out.title) && /wedge|iron/i.test(type);
  if (type && CAT_WORD[category] && !r.settled && !r.from && !wedgeWord && !CAT_WORD[category].test(type)) {
    out.asks.push(`The title says ${SPECS.categories[category].label.toLowerCase()} and eBay's details say "${type.slice(0, 40)}". Choose which it is.`);
  }
  // eBay names a brand the title never mentions: a person decides.
  const squash = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!titleBrandOk && eb && !squash(out.title).includes(squash(eb.split(/\s+/)[0]))) out.asks.push(`eBay says the brand is ${eb}, but the title doesn't. Check the brand.`);

  // The seller's own grade can only lower ours.
  if (d.grades.club != null && d.grades.club <= 7 && ["Good", "Very Good", "Like New"].includes(out.condition)) out.condition = "Fair";
  out.specs = compact(specs);
  if (r.specs && r.specs.shipBox) out.specs.shipBox = r.specs.shipBox;
  else if (SPECS.categories[category].fields.some((f) => f.k === "shipBox") && category !== "iron-set") out.specs.shipBox = "single";
  const notes = item.conditionDescription ? X.cleanDescription(item.conditionDescription, {max: 200}) : "";
  out.setMakeup = r.setMakeup || null; out.junior = junior;
  out.notes = [notes && "Condition notes: " + notes, X.extraText(d, {title: out.title})].filter(Boolean).join(" ");
  return out;
}

/** eBay's specifics win over the title except where the two disagree (asked separately). */
function pickEbay(ebayOnly, titleSpecs) {
  const {model, ...rest} = ebayOnly; void model;
  return Object.fromEntries(Object.entries(rest).filter(([k]) => titleSpecs[k] === undefined || k === "shaftModel"));
}

/**
 * What would go on TeeBox, with the seller's answers on top. Pure.
 * @return {{state: "ready"|"needs_info"|"blocked", errors: Array<{field, message}>, value?: object, why: string[]}}
 */
function evaluate(m, draft) {
  if (m.blocked) return {state: "blocked", errors: [], why: [BLOCK[m.blocked]]};
  const d = draft || {};
  const answered = d.category != null; // the form always sends every field it shows
  const category = d.category || m.category;
  const same = category === m.category;
  const specs = compact({...(same ? m.specs : {model: m.specs && m.specs.model}), ...(d.specs || {})});
  const brand = d.brand || m.brand; const condition = d.condition || m.condition; const title = d.title || m.title;
  const desc = [T.describe({title, brand, category, condition: condition || "", specs, setMakeup: same ? m.setMakeup : null, junior: m.junior}), m.notes].filter(Boolean).join(" ").slice(0, 800);
  const v = schema.validateListingInput({title, brand, category, cat: d.browseCategory, condition, price: m.price == null ? "" : m.price.toFixed(2),
    quantity: Math.max(1, m.quantity || 1), description: desc, specs, photoCount: m.photos.length});
  const asks = answered ? [] : m.asks.map((message) => ({field: "ask", message}));
  if (v.ok && !asks.length) return {state: "ready", errors: [], value: v.value, why: []};
  const errors = [...asks, ...(v.ok ? [] : v.errors)];
  const missing = (v.ok ? [] : v.errors).filter((e) => e.field.startsWith("spec:")).map((e) => {
    const f = ((SPECS.categories[category] || {}).fields || []).find((x) => "spec:" + x.k === e.field); return f ? f.label.toLowerCase() : e.field.slice(5);
  });
  const why = [...(missing.length ? ["Missing: " + missing.join(", ")] : []), ...asks.map((x) => x.message),
    ...(v.ok ? [] : v.errors).filter((e) => !e.field.startsWith("spec:") && !(e.field === "category" && asks.length)).map((e) => e.message)];
  return {state: "needs_info", errors: errors.slice(0, 30), why: [...new Set(why)].slice(0, 6)};
}

/** Only the fields the seller's form may send, as short strings. Pure. */
function cleanDraft(d) {
  const str = (v, n) => (v == null || v === "" ? undefined : String(v).slice(0, n));
  const specs = {};
  for (const [k, v] of Object.entries((d && d.specs) || {}).slice(0, 20)) if (/^[a-zA-Z]{1,24}$/.test(k) && str(v, 60)) specs[k] = str(v, 60);
  const out = {title: str(d.title, 80), brand: str(d.brand, 40), category: str(d.category, 40), browseCategory: str(d.browseCategory, 40), condition: str(d.condition, 20), specs};
  if (d.repeatOk === true) out.repeatOk = true;
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

module.exports = {cleanDraft, mapItem, evaluate, matchSpecs, photosOf, quantityOf, priceOf, BLOCK, MAX_PHOTOS};

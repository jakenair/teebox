"use strict";
// Shopify product -> TeeBox listing input (design section 3). Pure.
//
// One Shopify VARIANT becomes one TeeBox listing. What Shopify knows (title,
// vendor, description, photos, price, stock) is mapped. What Shopify does not
// know is NEVER guessed: condition, the category and the category's required
// specs always come back in `needsInfo` for the seller's review screen. A
// category may be SUGGESTED (marked as such) and option values may PREFILL a
// spec, but toListingInput() only ever uses the seller's own answers for them.
//
// Expected input: a product as read with the GraphQL Admin API (API_VERSION),
// lists either as arrays, {nodes: [...]}, or {edges: [{node}]}:
//   product  {id, title, vendor, productType, category {name}, tags[], description,
//             descriptionHtml, status, isGiftCard, requiresSellingPlan, media, variants}
//   variant  {id, title, price, sku, inventoryPolicy, selectedOptions [{name, value}], media,
//             inventoryItem {id, tracked, requiresShipping,
//                            inventoryLevel {quantities [{name: "available", quantity}]}}}
//   media    {mediaContentType: "IMAGE", image {url}} (or preview {image {url}})
// `inventoryItem.inventoryLevel` is the level at the connection's chosen
// location (queried with inventoryLevel(locationId:)); null means the item
// isn't stocked there.
// NEEDS A DEV-STORE TEST (design 9.10): the names of the inventoryPolicy
// values ("DENY" / "CONTINUE") and the meaning of `tracked` are from prior
// knowledge, as is the field shape above. isContinueSelling() and
// availableAtLocation() hold those assumptions in one place each.

const schema = require("../listingSchema");
const {htmlToText} = require("./htmlText");
const {suggestCategory} = require("./categorySuggest");

const SPECS = schema.SPECS;
const MAX_TITLE = 120;
const MAX_BRAND = 60;
const MAX_DESC = 4000;
const MAX_QTY = 99;
// The existing photo check refuses these (design 3.3); they are dropped here
// so an item whose only image is a TIFF shows "no photo" before publishing.
const REFUSED_IMAGE_EXT = /\.(tiff?|bmp|svg)(\?|$)/i;

const REASONS = {
  currency_not_usd: {message: "TeeBox lists in US dollars only.", fix: "Not available for shops that sell in another currency."},
  not_active: {message: "Not active on Shopify.", fix: "Set the product to Active in Shopify."},
  not_physical: {message: "Only physical items can be listed.", fix: null},
  not_tracked: {message: "Shopify isn't tracking stock for this item, so TeeBox can't tell when it sells.", fix: "Turn on stock tracking in Shopify."},
  continue_selling: {message: "Shopify lets this item sell with no stock, so TeeBox can't tell when it's gone.", fix: "Turn off \"Continue selling when out of stock\" in Shopify."},
  bad_price: {message: "The Shopify price couldn't be read.", fix: "Check the price in Shopify."},
  under_floor: {message: `TeeBox's minimum price is $${schema.PRICE_FLOOR}.`, fix: "Raise the price in Shopify."},
  no_photo: {message: "Listings need at least 1 photo.", fix: "Add a JPEG, PNG, WebP, GIF or HEIC photo under 15 MB in Shopify."},
  other_location: {message: "Stocked at a different location.", fix: "Stock it at the location TeeBox syncs with."},
  out_of_stock: {message: "Out of stock on Shopify.", fix: "It will show as ready when stock comes back."},
};

const list = (x) => (Array.isArray(x) ? x : x && Array.isArray(x.nodes) ? x.nodes :
  x && Array.isArray(x.edges) ? x.edges.map((e) => e && e.node).filter(Boolean) : []);
const text = (v) => (v == null || typeof v === "object" ? "" : String(v)).trim();

/** "Continue selling when out of stock" is on. Assumption noted above. */
function isContinueSelling(variant) {
  return text(variant && variant.inventoryPolicy).toUpperCase() === "CONTINUE";
}

/** Available units at the synced location, or null if not stocked there. Assumption noted above. */
function availableAtLocation(variant) {
  const v = variant || {};
  if (Number.isFinite(v.available)) return v.available; // already-normalized input
  const lvl = v.inventoryItem && v.inventoryItem.inventoryLevel;
  if (!lvl) return null;
  const q = list(lvl.quantities).find((x) => x && x.name === "available");
  const n = q ? Number(q.quantity) : NaN;
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function mediaUrls(media) {
  return list(media).filter((m) => m && (!m.mediaContentType || m.mediaContentType === "IMAGE"))
      .map((m) => text((m.image && m.image.url) || (m.preview && m.preview.image && m.preview.image.url)))
      .filter((u) => /^https:\/\//i.test(u));
}

/** Variant images first, then product images; distinct; refused formats dropped; at most 10. */
function imagesFor(product, variant) {
  const seen = new Set();
  const all = [];
  for (const u of [...mediaUrls(variant && variant.media), ...mediaUrls(product && product.media)]) {
    const key = u.split("?")[0];
    if (seen.has(key) || REFUSED_IMAGE_EXT.test(u)) continue;
    seen.add(key);
    all.push(u);
  }
  return {urls: all.slice(0, schema.MAX_PHOTOS), truncated: all.length > schema.MAX_PHOTOS};
}

function isDefaultTitle(s) { return /^default title$/i.test(text(s)); }

/** Title: product title, plus option values when the product has more than one variant. */
function titleFor(product, variant, variantCount) {
  const base = text(product.title).replace(/\s+/g, " ");
  let suffix = "";
  if (variantCount > 1 && !isDefaultTitle(variant.title)) {
    const vals = list(variant.selectedOptions).map((o) => text(o && o.value)).filter((v) => v && !isDefaultTitle(v));
    suffix = vals.length ? vals.join(" / ") : text(variant.title);
  }
  const full = suffix && !base.toLowerCase().includes(suffix.toLowerCase()) ? `${base} - ${suffix}` : base;
  if (full.length <= MAX_TITLE) return {title: full, trimmed: false};
  return {title: full.slice(0, MAX_TITLE).trimEnd(), trimmed: true};
}

/** Vendor as brand; blank when empty or the shop's own name (design 3.1). */
function brandFor(product, shopName) {
  const v = text(product.vendor).replace(/\s+/g, " ");
  if (!v || (shopName && v.toLowerCase() === text(shopName).toLowerCase())) return "";
  return v.slice(0, MAX_BRAND).trimEnd();
}

function descriptionFor(product) {
  const fromHtml = htmlToText(product.descriptionHtml);
  const d = (fromHtml || text(product.description)).replace(/\n{3,}/g, "\n\n");
  if (d.length <= MAX_DESC) return {description: d, trimmed: false};
  return {description: d.slice(0, MAX_DESC).trimEnd(), trimmed: true};
}

/** "129.9" -> "129.90"; null if not a plain positive amount. */
function priceFor(variant) {
  const raw = text(variant.price && typeof variant.price === "object" ? variant.price.amount : variant.price);
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  const n = Math.round(Number(raw) * 100) / 100;
  return Number.isFinite(n) ? n.toFixed(2) : null;
}

// Option name -> spec field key, and value spellings -> option values.
const OPTION_FIELD = {
  flex: ["flex", "shaft flex", "stiffness"], dexterity: ["hand", "dexterity", "handedness", "orientation"],
  loft: ["loft"], size: ["size", "shoe size", "us size"], length: ["length", "putter length"],
  headStyle: ["head style", "head type"], ironNumber: ["iron", "club"], shaftType: ["shaft type", "shaft material", "shaft"],
};
const VALUE_ALIASES = {
  flex: {stiff: "S", regular: "R", senior: "A", ladies: "L", "x-stiff": "X", "extra stiff": "X", "tour x": "TX"},
  dexterity: {right: "RH", "right hand": "RH", "right-handed": "RH", "right handed": "RH",
    left: "LH", "left hand": "LH", "left-handed": "LH", "left handed": "LH"},
};

function fieldForOption(spec, name) {
  const n = text(name).toLowerCase();
  if (!n) return null;
  return spec.fields.find((f) => f.k.toLowerCase() === n || f.label.toLowerCase() === n ||
    (OPTION_FIELD[f.k] || []).includes(n)) || null;
}

/** A Shopify option value as one of the field's own options, or null. Never "Other". */
function optionValueFor(field, value) {
  const v = text(value);
  if (!v) return null;
  if (field.type !== "select") return v.slice(0, 120);
  const alias = (VALUE_ALIASES[field.k] || {})[v.toLowerCase()];
  const m = schema.matchOption(alias || v, field.options || []);
  return m && m !== "Other" ? m : null;
}

/** Prefills for the suggested category's specs. Shown as "suggested"; never used unconfirmed. */
function specPrefills(category, product, variant, brand) {
  const spec = category && SPECS.categories[category];
  if (!spec) return {};
  const out = {};
  if (spec.fields.some((f) => f.k === "model")) {
    let model = text(product.title);
    if (brand && model.toLowerCase().startsWith(brand.toLowerCase())) model = model.slice(brand.length).trim();
    if (model) out.model = model.slice(0, 120);
  }
  for (const o of list(variant.selectedOptions)) {
    const f = fieldForOption(spec, o && o.name);
    if (!f || out[f.k] !== undefined) continue;
    const val = optionValueFor(f, o.value);
    if (val) out[f.k] = val;
  }
  return out;
}

function requiredSpecKeys(category) {
  const spec = category && SPECS.categories[category];
  return spec ? spec.fields.filter((f) => f.req).map((f) => "spec:" + f.k) : [];
}

function blockReasonsFor({product, variant, shopCurrency, price, images, available}) {
  const r = [];
  if (text(shopCurrency).toUpperCase() !== "USD") r.push("currency_not_usd");
  if (text(product.status).toUpperCase() !== "ACTIVE") r.push("not_active");
  const inv = variant.inventoryItem || {};
  if (product.isGiftCard === true || product.requiresSellingPlan === true || inv.requiresShipping === false) r.push("not_physical");
  if (inv.tracked !== true) r.push("not_tracked");
  if (isContinueSelling(variant)) r.push("continue_selling");
  if (price == null) r.push("bad_price");
  else if (Number(price) < schema.PRICE_FLOOR) r.push("under_floor");
  if (!images.urls.length) r.push("no_photo");
  if (available === null) r.push("other_location");
  else if (available <= 0) r.push("out_of_stock");
  return r;
}

/**
 * Map one product. Every variant gives one item; nothing is dropped silently.
 * @param {object} product GraphQL product (shape above)
 * @param {{shopCurrency: string, shopName?: string}} ctx
 * @return {{productGid: string, items: object[]}}
 */
function mapProduct(product, ctx) {
  const p = product || {};
  const c = ctx || {};
  const variants = list(p.variants);
  const brand = brandFor(p, c.shopName);
  const desc = descriptionFor(p);
  const tags = (Array.isArray(p.tags) ? p.tags : []).map(text).filter(Boolean).slice(0, 250);
  const suggestion = suggestCategory({productType: p.productType, categoryName: p.category && p.category.name, tags, title: p.title});
  const items = variants.map((v) => {
    const {title, trimmed} = titleFor(p, v, variants.length);
    const images = imagesFor(p, v);
    const price = priceFor(v);
    const available = availableAtLocation(v);
    const reasons = blockReasonsFor({product: p, variant: v, shopCurrency: c.shopCurrency, price, images, available});
    const notes = [];
    if (trimmed) notes.push("title_trimmed");
    if (desc.trimmed) notes.push("description_trimmed");
    if (images.truncated) notes.push("images_truncated");
    if (available > MAX_QTY) notes.push("quantity_capped");
    const category = suggestion ? suggestion.category : null;
    const needsInfo = ["category", "condition"];
    if (!brand) needsInfo.push("brand");
    needsInfo.push(...requiredSpecKeys(category));
    const inv = v.inventoryItem || {};
    return {
      productGid: text(p.id), variantGid: text(v.id), inventoryItemGid: text(inv.id),
      snapshot: {
        productTitle: text(p.title), variantTitle: isDefaultTitle(v.title) ? "" : text(v.title), vendor: text(p.vendor),
        productType: text(p.productType), tags, descriptionText: desc.description, price, sku: text(v.sku),
        options: list(v.selectedOptions).map((o) => ({name: text(o && o.name), value: text(o && o.value)})).slice(0, 10),
        imageUrls: images.urls, productStatus: text(p.status).toUpperCase(), tracked: inv.tracked === true,
        inventoryPolicy: text(v.inventoryPolicy).toUpperCase(), requiresShipping: inv.requiresShipping !== false,
        available, shopifyUpdatedAt: text(p.updatedAt) || null,
      },
      // What Shopify told us, ready for validateListingInput once the seller answers the rest.
      mapped: {title, brand, description: desc.description, price,
        quantity: available > 0 ? Math.min(available, MAX_QTY) : 0, photoCount: images.urls.length},
      suggested: {category, categoryFrom: suggestion ? suggestion.from : null, condition: null,
        specs: specPrefills(category, p, v, brand)},
      needsInfo,
      blockedReasons: reasons,
      blockedReason: reasons[0] || null,
      notes,
    };
  });
  return {productGid: text(p.id), items};
}

/**
 * The input for validateListingInput: what Shopify gave plus ONLY the seller's
 * own answers (draft). Suggestions are never used here. Price and quantity
 * always come from Shopify.
 */
function toListingInput(item, draft) {
  const m = (item && item.mapped) || {};
  const d = draft || {};
  const pick = (k) => (d[k] != null && String(d[k]).trim() !== "" ? d[k] : m[k]);
  return {title: pick("title"), brand: pick("brand"), description: pick("description"),
    category: d.category, cat: d.browseCategory, condition: d.condition,
    specs: d.specs && typeof d.specs === "object" ? d.specs : {},
    price: m.price, quantity: m.quantity, photoCount: m.photoCount};
}

/** Validate one item with the shared listing validator (the only judge). */
function validateItem(item, draft) {
  if (item && item.blockedReason) return {ok: false, errors: [{field: "item", message: REASONS[item.blockedReason].message}]};
  return schema.validateListingInput(toListingInput(item, draft));
}

module.exports = {REASONS, MAX_QTY, mapProduct, toListingInput, validateItem, titleFor, brandFor, priceFor, imagesFor,
  availableAtLocation, isContinueSelling, specPrefills, requiredSpecKeys, list};

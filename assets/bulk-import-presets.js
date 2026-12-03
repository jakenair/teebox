// Bulk upload import presets (2.6.7). Turns another tool's product export into
// TeeBox bulk-upload rows, in the browser. Nothing here lists anything: the
// rows it returns go through the same server checks and caps as the template.
//
// Column names were confirmed against each vendor's own documentation on
// 2026-12-03 (Shopify help centre + sample template; eBay Seller Hub Reports
// guide, File Exchange guide and condition ID list). Headers are matched by
// NAME, never by position, case-insensitively. A field an export does not
// carry is left blank so the preview shows it as "needs info": it is never
// guessed. The one exception is the category, which is suggested from the
// title and must be confirmed by the seller before the row can be listed.
//
// Vendoo and List Perfectly publish no export header list, so they use the
// generic column mapper until real export files are in hand.
//
// Loaded as a plain script (window.TBImport) and required by the unit tests.
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TBImport = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const PRESETS = [
    {id: "template", label: "TeeBox template"},
    {id: "shopify", label: "Shopify product export"},
    {id: "ebay-report", label: "eBay active listings report"},
    {id: "ebay-template", label: "eBay listing template (File Exchange / Seller Hub)"},
    {id: "vendoo", label: "Vendoo export", generic: true},
    {id: "listperfectly", label: "List Perfectly export", generic: true},
    {id: "generic", label: "Generic CSV", generic: true},
  ];
  const MAX_PHOTOS = 10;
  const FOR_PARTS_MESSAGE = "TeeBox doesn't accept for-parts items.";
  const SKIP_NOT_ADD = "End/Revise"; // shown as "12 rows skipped: End/Revise"

  const s = (v) => String(v == null ? "" : v).trim();
  const lc = (v) => s(v).toLowerCase();

  // ── header lookup ─────────────────────────────────────────────────────
  // eBay templates write "*Title" and "*Action(SiteID=US|...)": drop the
  // required-marker and any bracketed metadata before comparing.
  const normHeader = (h) => lc(h).replace(/^\*/, "").replace(/\(siteid=.*\)$/i, "").replace(/\s+/g, " ").trim();
  function indexHeaders(headerRow) {
    const map = new Map();
    (headerRow || []).forEach((h, j) => { const k = normHeader(h); if (k && !map.has(k)) map.set(k, j); });
    return map;
  }
  function getter(map) {
    const col = (...names) => { for (const n of names) { const j = map.get(n.toLowerCase()); if (j !== undefined) return j; } return -1; };
    const val = (cells, ...names) => { const j = col(...names); return j < 0 ? "" : s(cells[j]); };
    return {col, val, has: (...names) => col(...names) >= 0};
  }

  // ── text helpers ──────────────────────────────────────────────────────
  const ENT = {amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', hellip: "...", bull: "-", deg: "°", frac12: "1/2", trade: "", reg: "", copy: ""};
  function htmlToText(html) {
    let t = String(html == null ? "" : html);
    if (!/[<&]/.test(t)) return t.trim();
    t = t.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
        .replace(/<\s*br\s*\/?>/gi, "\n").replace(/<\/\s*(p|div|li|h[1-6]|tr|ul|ol|table)\s*>/gi, "\n")
        .replace(/<\s*li[^>]*>/gi, "- ").replace(/<[^>]*>/g, "")
        .replace(/&#(\d+);/g, (_m, n) => { const c = Number(n); return c > 31 && c < 0x10ffff ? String.fromCodePoint(c) : " "; })
        .replace(/&#x([0-9a-f]+);/gi, (_m, n) => { const c = parseInt(n, 16); return c > 31 && c < 0x10ffff ? String.fromCodePoint(c) : " "; })
        .replace(/&([a-z0-9]+);/gi, (m, n) => (Object.prototype.hasOwnProperty.call(ENT, n.toLowerCase()) ? ENT[n.toLowerCase()] : m));
    return t.replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  const cleanPrice = (v) => s(v).replace(/^[A-Z]{3}\s*/i, "").replace(/^[$£€]/, "").replace(/,/g, "").trim();
  const httpsOnly = (list) => {
    const out = [];
    for (const u of list) { const x = s(u); if (/^https:\/\/\S+$/i.test(x) && !out.includes(x)) out.push(x); }
    return out.slice(0, MAX_PHOTOS);
  };
  const splitUrls = (v) => s(v).split(/[|\s,;]+/).map(s).filter(Boolean);

  // ── category suggestion (a suggestion only; the seller confirms it) ───
  // First match wins, so the specific kinds come before the general ones.
  const CATEGORY_RULES = [
    ["headcover", /\bhead ?covers?\b/],
    ["shaft", /\bshaft only\b|\b(driver|fairway|hybrid|iron|wedge|wood) shaft\b|\bshafts?\b(?=.*\b(only|pull|pulled|uncut|adapter|sleeve)\b)/],
    ["putter", /\bputters?\b/],
    ["driver", /\bdrivers?\b/],
    ["fairway", /\bfairway\b|\b[3579] ?-?woods?\b|\b[3579]w\b/],
    ["hybrid", /\bhybrids?\b|\brescue\b|\butility\b/],
    ["wedge", /\bwedges?\b|\b(4[68]|5[02468]|6[024])\s?(°|deg|degree)\b|\b(gap|sand|lob) wedge\b/],
    ["iron-set", /\birons\b|\biron set\b|\b[3-6] ?- ?(pw|aw|gw|sw|9)\b/],
    ["single-iron", /\b[1-9] ?-?iron\b|\bsingle iron\b|\bdriving iron\b/],
    ["balls", /\bgolf balls?\b|\bballs\b|\bdozen\b|\bpro ?v1x?\b|\bchrome soft\b|\btp5x?\b/],
    ["bag", /\b(stand|cart|staff|carry|travel|tour|sunday) bag\b|\bgolf bag\b/],
    ["shoes", /\bshoes?\b|\bspikeless\b|\bcleats?\b/],
    ["apparel", /\bpolos?\b|\bshirts?\b|\bpullovers?\b|\bjackets?\b|\bvests?\b|\bshorts\b|\bpants\b|\bhats?\b|\bcaps?\b|\bvisors?\b|\bhood(ie|y)\b|\bsweaters?\b|\bquarter[- ]zip\b|\bskorts?\b|\bjoggers?\b|\bouterwear\b/],
    ["accessories", /\bgloves?\b|\brangefinders?\b|\bgps\b|\btowels?\b|\bball markers?\b|\bdivot\b|\bgrips?\b|\btees\b|\bumbrellas?\b|\bpush cart\b|\blaunch monitor\b/],
  ];
  function suggestCategory(...texts) {
    const t = " " + texts.map(lc).join(" ").replace(/[^a-z0-9°\- ]+/g, " ") + " ";
    for (const [cat, re] of CATEGORY_RULES) if (re.test(t)) return cat;
    return "";
  }

  // ── eBay conditions (table approved by the founder 2026-12-03) ────────
  // Anything not listed here is "needs info". 7000 is refused outright.
  const EBAY_CONDITION_ID = {
    "1000": "New with Tags", // New
    "2750": "Like New",
    "3010": "Fair", // Pre-owned - Fair
    "4000": "Very Good",
    "5000": "Good",
  };
  const EBAY_CONDITION_TEXT = {
    "new": "New with Tags",
    "like new": "Like New",
    "very good": "Very Good",
    "good": "Good",
    "pre-owned - fair": "Fair",
    "pre-owned – fair": "Fair",
  };
  const EBAY_FOR_PARTS_TEXT = /^for parts( or not working)?$/;
  /** @return {{condition: string, refuse: boolean}} */
  function ebayCondition(raw) {
    const v = lc(raw);
    if (!v) return {condition: "", refuse: false};
    const id = (v.match(/^\d{4}$/) || [])[0];
    if (id === "7000" || EBAY_FOR_PARTS_TEXT.test(v)) return {condition: "", refuse: true};
    if (id) return {condition: EBAY_CONDITION_ID[id] || "", refuse: false};
    return {condition: Object.prototype.hasOwnProperty.call(EBAY_CONDITION_TEXT, v) ? EBAY_CONDITION_TEXT[v] : "", refuse: false};
  }

  // ── row + result shapes ───────────────────────────────────────────────
  function blankRow() {
    return {title: "", brand: "", category: "", browse_category: "", condition: "", price: "", quantity: "", description: "",
      photoUrls: [], photoFiles: [], specs: {}, categoryGuessed: false, needQuantity: false, refuse: "", note: ""};
  }
  function result() { return {rows: [], skipped: [], unknown: []}; }
  function skip(res, reason) {
    const e = res.skipped.find((x) => x.reason === reason);
    if (e) e.count++; else res.skipped.push({reason, count: 1});
  }
  function withCategory(row, ...hints) {
    if (!row.category) { const c = suggestCategory(row.title, ...hints); if (c) { row.category = c; row.categoryGuessed = true; } }
    return row;
  }

  // ── Shopify product export ────────────────────────────────────────────
  // Current column names first, then the legacy names Shopify still accepts.
  const SHOPIFY = {
    handle: ["URL handle", "Handle"],
    title: ["Title"],
    description: ["Description", "Body (HTML)"],
    vendor: ["Vendor"],
    type: ["Type"],
    productCategory: ["Product category"],
    status: ["Status"],
    giftCard: ["Gift card"],
    price: ["Price", "Variant Price"],
    quantity: ["Inventory quantity", "Variant Inventory Qty"],
    sku: ["SKU", "Variant SKU"],
    option1: ["Option1 value"], option2: ["Option2 value"], option3: ["Option3 value"],
    image: ["Product image URL", "Image Src"],
    imagePosition: ["Image position"],
    variantImage: ["Variant image URL", "Variant Image"],
  };
  function isShopify(map) {
    const g = getter(map);
    return g.has(...SHOPIFY.handle) && g.has("Title") && g.has("Vendor") && g.has(...SHOPIFY.price);
  }
  function fromShopify(grid) {
    const res = result();
    const g = getter(indexHeaders(grid[0]));
    const v = (cells, key) => g.val(cells, ...SHOPIFY[key]);
    const groups = new Map(); // handle -> rows, in file order
    grid.slice(1).forEach((cells, i) => {
      const handle = v(cells, "handle") || "__row_" + i; // a row with no handle stands alone
      if (!groups.has(handle)) groups.set(handle, []);
      groups.get(handle).push(cells);
    });
    for (const rows of groups.values()) {
      const head = rows.find((c) => v(c, "title")) || rows[0];
      const title = v(head, "title");
      const status = lc(v(head, "status"));
      if (status && status !== "active") { skip(res, status === "draft" ? "draft products" : status + " products"); continue; }
      if (/^true$/i.test(v(head, "giftCard"))) { skip(res, "gift cards"); continue; }
      // Product photos: one row per image, ordered by position where given.
      const images = [];
      rows.forEach((c, i) => { const u = v(c, "image"); if (u) images.push({u, pos: Number(v(c, "imagePosition")) || 1000 + i}); });
      images.sort((a, b) => a.pos - b.pos);
      // A row is a variant when it prices or identifies something. A row that
      // carries only an image belongs to the product, not to a new variant.
      const variants = rows.filter((c, i) => i === rows.indexOf(head) || v(c, "price") || v(c, "sku") || v(c, "option1") || v(c, "option2") || v(c, "option3"));
      for (const c of variants) {
        const row = blankRow();
        const opts = ["option1", "option2", "option3"].map((k) => v(c, k)).filter((x) => x && !/^default title$/i.test(x));
        row.title = (title + (opts.length ? " - " + opts.join(" / ") : "")).slice(0, 120);
        row.brand = v(head, "vendor");
        row.price = cleanPrice(v(c, "price"));
        row.description = htmlToText(v(head, "description"));
        const qty = v(c, "quantity");
        if (qty === "") row.needQuantity = true; // Shopify only fills this for single-location shops
        else if (Number(qty) <= 0) { skip(res, "out of stock variants"); continue; }
        else row.quantity = String(Math.min(99, Math.floor(Number(qty)) || 0) || "");
        if (!row.quantity && !row.needQuantity) row.needQuantity = true;
        row.photoUrls = httpsOnly([v(c, "variantImage"), ...images.map((x) => x.u)]);
        withCategory(row, v(head, "type"), v(head, "productCategory"));
        res.rows.push(row);
      }
    }
    return res;
  }

  // ── eBay listing template (File Exchange and Seller Hub "Create listings") ──
  const EBAY_T = {
    action: ["Action"],
    title: ["Title"],
    price: ["Buy It Now price", "BuyItNowPrice"],
    startPrice: ["Start price", "StartPrice", "Price"],
    quantity: ["Quantity"],
    description: ["Description"],
    photos: ["Item photo URL", "PicURL"],
    condition: ["Condition ID", "ConditionID"],
    brand: ["Product:Brand", "C:Brand"],
    format: ["Format"],
    relationship: ["Relationship"],
  };
  function isEbayTemplate(map) {
    const g = getter(map);
    return g.has("Title") && g.has(...EBAY_T.photos) && g.has(...EBAY_T.condition);
  }
  function fromEbayTemplate(grid) {
    const res = result();
    const g = getter(indexHeaders(grid[0]));
    const v = (cells, key) => g.val(cells, ...EBAY_T[key]);
    for (const cells of grid.slice(1)) {
      if (/^#?info\b/i.test(s(cells[0]))) continue; // "#INFO" comment rows in Seller Hub files
      // Only "Add" rows are new listings ("Add(SiteID=US|...)" counts as Add).
      // End, Revise and every other action are skipped (owner decision 2026-12-03).
      const action = v(cells, "action");
      if (action && !/^add(\s*\(.*\))?$/i.test(action)) { skip(res, SKIP_NOT_ADD); continue; }
      if (/^variation$/i.test(v(cells, "relationship"))) { skip(res, "variation rows (list each variation as its own row)"); continue; }
      const title = v(cells, "title");
      if (!title) { skip(res, "rows with no title"); continue; }
      const row = blankRow();
      row.title = title.slice(0, 120);
      row.brand = v(cells, "brand");
      const auction = /auction|chinese/i.test(v(cells, "format"));
      row.price = cleanPrice(v(cells, "price") || (auction ? "" : v(cells, "startPrice")));
      const qty = v(cells, "quantity");
      row.quantity = qty && Number(qty) > 0 ? String(Math.min(99, Math.floor(Number(qty)))) : "";
      if (!row.quantity) row.needQuantity = true;
      row.description = htmlToText(v(cells, "description"));
      row.photoUrls = httpsOnly(s(v(cells, "photos")).split("|"));
      const cond = ebayCondition(v(cells, "condition"));
      if (cond.refuse) row.refuse = FOR_PARTS_MESSAGE; else row.condition = cond.condition;
      withCategory(row);
      res.rows.push(row);
    }
    return res;
  }

  // ── eBay Seller Hub "Active listings" report ──────────────────────────
  // The report has no photos, description or brand: those are "needs info".
  const EBAY_R = {
    item: ["Item number"],
    title: ["Title"],
    quantity: ["Available quantity"],
    current: ["Current price"],
    bin: ["Buy It Now price", "Auction Buy It Now price"],
    start: ["Start price"],
    format: ["Format"],
    condition: ["Condition"],
  };
  function isEbayReport(map) {
    const g = getter(map);
    return g.has("Item number") && g.has("Title") && g.has("Available quantity");
  }
  function fromEbayReport(grid) {
    const res = result();
    const g = getter(indexHeaders(grid[0]));
    const v = (cells, key) => g.val(cells, ...EBAY_R[key]);
    for (const cells of grid.slice(1)) {
      const title = v(cells, "title");
      if (!title) { skip(res, "rows with no title"); continue; }
      const qty = v(cells, "quantity");
      if (qty !== "" && Number(qty) <= 0) { skip(res, "out of stock listings"); continue; }
      const row = blankRow();
      row.title = title.slice(0, 120);
      // An auction's start or current price is a bid, not an asking price.
      const auction = /auction|chinese/i.test(v(cells, "format"));
      row.price = cleanPrice(auction ? v(cells, "bin") : (v(cells, "current") || v(cells, "bin") || v(cells, "start")));
      row.quantity = qty && Number(qty) > 0 ? String(Math.min(99, Math.floor(Number(qty)))) : "";
      if (!row.quantity) row.needQuantity = true;
      const cond = ebayCondition(v(cells, "condition"));
      if (cond.refuse) row.refuse = FOR_PARTS_MESSAGE; else row.condition = cond.condition;
      withCategory(row);
      res.rows.push(row);
    }
    return res;
  }

  // ── Generic CSV: the seller maps columns once ─────────────────────────
  const GENERIC_FIELDS = [
    {key: "title", label: "Title", required: true, aliases: ["title", "item title", "name", "product name", "listing title", "item name"]},
    {key: "brand", label: "Brand", aliases: ["brand", "vendor", "manufacturer", "make"]},
    {key: "price", label: "Price", required: true, aliases: ["price", "listing price", "list price", "asking price", "sale price"]},
    {key: "quantity", label: "Quantity", aliases: ["quantity", "qty", "stock", "available quantity", "inventory"]},
    {key: "condition", label: "Condition", aliases: ["condition"]},
    {key: "category", label: "Category", aliases: ["teebox category"]},
    {key: "description", label: "Description", aliases: ["description", "item description", "details", "body"]},
    {key: "photos", label: "Photo links", aliases: ["photo_urls", "photos", "images", "image urls", "image url", "image", "picture urls", "image 1", "image url 1", "photo 1"]},
  ];
  /** Suggest a mapping {fieldKey: headerText} from header names; the seller confirms it. */
  function suggestMapping(headerRow) {
    const out = {};
    const heads = (headerRow || []).map((h) => s(h));
    for (const f of GENERIC_FIELDS) {
      const hit = f.aliases.map((a) => heads.find((h) => lc(h) === a)).find(Boolean);
      if (hit) out[f.key] = hit;
    }
    return out;
  }
  // "Image 1" also means "Image 2", "Image 3"...: same name, different number.
  function siblingColumns(headerRow, chosen) {
    const heads = (headerRow || []).map((h) => s(h));
    const m = s(chosen).match(/^(.*?)(\d+)$/);
    if (!m) return heads.includes(s(chosen)) ? [s(chosen)] : [];
    const list = heads.map((h) => { const x = h.match(/^(.*?)(\d+)$/); return x && lc(x[1]) === lc(m[1]) ? {h, n: Number(x[2])} : null; }).filter(Boolean);
    return list.sort((a, b) => a.n - b.n).map((x) => x.h);
  }
  function fromGeneric(grid, mapping, conditions) {
    const res = result();
    const heads = (grid[0] || []).map((h) => s(h));
    const at = (cells, header) => { const j = heads.indexOf(s(header)); return j < 0 ? "" : s(cells[j]); };
    const m = mapping || {};
    const photoCols = m.photos ? siblingColumns(heads, m.photos) : [];
    const used = new Set([m.title, m.brand, m.price, m.quantity, m.condition, m.category, m.description, ...photoCols].filter(Boolean).map(s));
    res.unknown = heads.filter((h) => h && !used.has(h));
    const condOk = (conditions || []).map(lc);
    for (const cells of grid.slice(1)) {
      const row = blankRow();
      row.title = at(cells, m.title).slice(0, 120);
      if (!row.title) { skip(res, "rows with no title"); continue; }
      row.brand = at(cells, m.brand);
      row.price = cleanPrice(at(cells, m.price));
      const qty = at(cells, m.quantity);
      if (m.quantity && qty !== "" && Number(qty) <= 0) { skip(res, "out of stock rows"); continue; }
      row.quantity = qty && Number(qty) > 0 ? String(Math.min(99, Math.floor(Number(qty)))) : "";
      // A condition is kept only when it is one of TeeBox's own grades.
      const cond = at(cells, m.condition);
      if (EBAY_FOR_PARTS_TEXT.test(lc(cond))) row.refuse = FOR_PARTS_MESSAGE;
      else { const k = condOk.indexOf(lc(cond)); row.condition = k >= 0 ? conditions[k] : ""; }
      row.category = lc(at(cells, m.category)).replace(/ /g, "-");
      row.description = htmlToText(at(cells, m.description));
      row.photoUrls = httpsOnly(photoCols.flatMap((h) => splitUrls(at(cells, h))));
      withCategory(row);
      res.rows.push(row);
    }
    return res;
  }

  // ── entry points ──────────────────────────────────────────────────────
  /** Which preset does this header row look like? "" when none. */
  function detect(headerRow) {
    const map = indexHeaders(headerRow);
    if (isShopify(map)) return "shopify";
    if (isEbayTemplate(map)) return "ebay-template";
    if (isEbayReport(map)) return "ebay-report";
    return "";
  }
  const isGeneric = (id) => !!(PRESETS.find((p) => p.id === id) || {}).generic;
  /**
   * Convert a parsed file (rows of cell text, header first) into TeeBox rows.
   * opts: {mapping, conditions} for the generic mapper.
   * @return {{rows: object[], skipped: Array<{reason: string, count: number}>, unknown: string[]}}
   */
  function convert(presetId, grid, opts) {
    if (!grid || grid.length < 2) throw new Error("The file has a header row but no listings.");
    const map = indexHeaders(grid[0]);
    if (presetId === "shopify") {
      if (!isShopify(map)) throw new Error("This doesn't look like a Shopify product export. It needs the Handle (or URL handle), Title, Vendor and Price columns.");
      return fromShopify(grid);
    }
    if (presetId === "ebay-template") {
      if (!isEbayTemplate(map)) throw new Error("This doesn't look like an eBay listing template. It needs the Title, photo (PicURL or Item photo URL) and Condition ID columns.");
      return fromEbayTemplate(grid);
    }
    if (presetId === "ebay-report") {
      if (!isEbayReport(map)) throw new Error("This doesn't look like an eBay active listings report. It needs the Item number, Title and Available quantity columns.");
      return fromEbayReport(grid);
    }
    if (isGeneric(presetId)) return fromGeneric(grid, (opts && opts.mapping) || {}, (opts && opts.conditions) || []);
    throw new Error("Unknown import type.");
  }

  /** Skip reasons as one line each, e.g. "12 rows skipped: End/Revise", "1 draft products". */
  function skippedLines(skipped) {
    return (skipped || []).map((x) => x.reason === SKIP_NOT_ADD ?
      `${x.count} row${x.count === 1 ? "" : "s"} skipped: ${SKIP_NOT_ADD}` : `${x.count} ${x.reason}`);
  }

  return {PRESETS, GENERIC_FIELDS, FOR_PARTS_MESSAGE, SKIP_NOT_ADD, skippedLines, detect, convert, isGeneric, suggestMapping, siblingColumns,
    suggestCategory, ebayCondition, htmlToText, normHeader};
});

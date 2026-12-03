// Bulk upload import presets (assets/bulk-import-presets.js): another tool's
// export -> TeeBox bulk rows, in the browser. Fixtures: test/fixtures/import/.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const T = require("../../../assets/bulk-import-presets.js");

const FIX = path.join(__dirname, "..", "fixtures", "import");
// Same RFC 4180 reader as bulk-upload.html's parseCsv.
function parseCsv(text) {
  text = text.replace(/^﻿/, "");
  const out = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); out.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); out.push(row); }
  return out.filter((r) => r.some((c) => String(c).trim() !== ""));
}
const grid = (name) => parseCsv(fs.readFileSync(path.join(FIX, name), "utf8"));
const CONDITIONS = ["New with Tags", "Like New", "Very Good", "Good", "Fair"];
const skipped = (res) => Object.fromEntries(res.skipped.map((x) => [x.reason, x.count]));
const byTitle = (res, t) => res.rows.find((r) => r.title.startsWith(t));
const TEMPLATE_HEAD = ["title", "brand", "category", "browse_category", "condition", "price", "quantity", "description", "photo_urls", "photo_files", "spec_model", "spec_loft"];

test("detect: each fixture, and the TeeBox template is not detected as anything", () => {
  assert.equal(T.detect(grid("shopify-current.csv")[0]), "shopify");
  assert.equal(T.detect(grid("shopify-legacy.csv")[0]), "shopify");
  assert.equal(T.detect(grid("ebay-template-sellerhub.csv")[0]), "ebay-template");
  assert.equal(T.detect(grid("ebay-file-exchange.csv")[0]), "ebay-template");
  assert.equal(T.detect(grid("ebay-active-report.csv")[0]), "ebay-report");
  assert.equal(T.detect(grid("generic.csv")[0]), "");
  assert.equal(T.detect(TEMPLATE_HEAD), "");
});

test("convert refuses a file that doesn't match the picked preset", () => {
  const g = grid("generic.csv");
  assert.throws(() => T.convert("shopify", g), /doesn't look like a Shopify product export/);
  assert.throws(() => T.convert("ebay-template", g), /doesn't look like an eBay listing template/);
  assert.throws(() => T.convert("ebay-report", g), /doesn't look like an eBay active listings report/);
  assert.throws(() => T.convert("shopify", grid("ebay-active-report.csv")), /Shopify/);
  assert.throws(() => T.convert("ebay-report", [TEMPLATE_HEAD, ["x"]]), /eBay active listings report/);
  assert.throws(() => T.convert("shopify", [grid("shopify-current.csv")[0]]), /header row but no listings/);
  assert.throws(() => T.convert("nope", g), /Unknown import type/);
  assert.equal(T.isGeneric("vendoo"), true);
  assert.equal(T.isGeneric("listperfectly"), true);
  assert.equal(T.isGeneric("generic"), true);
  assert.equal(T.isGeneric("shopify"), false);
});

test("Shopify (current headers): one listing per variant, image rows are photos, skips with reasons", () => {
  const res = T.convert("shopify", grid("shopify-current.csv"));
  assert.deepEqual(res.rows.map((r) => r.title), [
    "TaylorMade Qi10 Driver - Regular", "TaylorMade Qi10 Driver - Stiff",
    "Scotty Cameron Newport 2 Putter 34in",
    "Peter Millar Crown Sport Polo Navy - M", "Peter Millar Crown Sport Polo Navy - L",
    "Ping G430 Max 10K",
  ]);
  assert.deepEqual(skipped(res), {"out of stock variants": 1, "draft products": 1, "archived products": 1, "gift cards": 1});
  const reg = byTitle(res, "TaylorMade Qi10 Driver - Regular");
  // Variant image first, then the product images in position order, the image-only row included.
  assert.deepEqual(reg.photoUrls.map((u) => u.split("/").pop().split(".")[0]), ["qi10-reg", "qi10-1", "qi10-2", "qi10-3", "qi10-4"]);
  const stiff = byTitle(res, "TaylorMade Qi10 Driver - Stiff");
  assert.deepEqual(stiff.photoUrls.map((u) => u.split("/").pop().split(".")[0]), ["qi10-1", "qi10-2", "qi10-3", "qi10-4"]);
  assert.equal(reg.brand, "TaylorMade");
  assert.equal(reg.price, "289.00");
  assert.equal(reg.quantity, "1");
  assert.equal(stiff.quantity, "2");
  assert.equal(reg.description, "Qi10 driver, 10.5° head.\n- Headcover included\n- Light wear on the sole");
  assert.doesNotMatch(reg.description, /[<>]/);
  // Nothing guessed except the category.
  for (const r of res.rows) {
    assert.equal(r.condition, "");
    assert.deepEqual(r.specs, {});
    assert.equal(r.refuse, "");
  }
  assert.equal(reg.category, "driver");
  assert.equal(reg.categoryGuessed, true);
  const putter = byTitle(res, "Scotty Cameron");
  assert.equal(putter.title, "Scotty Cameron Newport 2 Putter 34in"); // "Default Title" not appended
  assert.equal(putter.quantity, "");
  assert.equal(putter.needQuantity, true);
  assert.equal(putter.category, "putter");
  assert.equal(putter.photoUrls.length, 2);
  assert.equal(putter.description, "Newport 2, 34 inch. Original grip & headcover.");
  assert.equal(byTitle(res, "Peter Millar Crown Sport Polo Navy - L").quantity, "5");
  assert.equal(byTitle(res, "Peter Millar Crown Sport Polo Navy - M").category, "apparel");
  const ping = byTitle(res, "Ping G430");
  assert.equal(ping.category, "");
  assert.equal(ping.categoryGuessed, false);
});

test("Shopify (legacy headers): same rules", () => {
  const res = T.convert("shopify", grid("shopify-legacy.csv"));
  assert.deepEqual(res.rows.map((r) => r.title), [
    "Mizuno JPX 923 Hot Metal Irons 5-PW - Steel", "Mizuno JPX 923 Hot Metal Irons 5-PW - Graphite", "Titleist Pro V1 Golf Balls (Dozen)",
  ]);
  assert.deepEqual(res.skipped, []);
  const steel = res.rows[0];
  assert.equal(steel.brand, "Mizuno");
  assert.equal(steel.price, "549.00");
  assert.equal(res.rows[1].price, "599.00");
  assert.equal(steel.description, "Six clubs, 5 through PW.");
  assert.equal(steel.photoUrls.length, 2);
  assert.equal(steel.category, "iron-set");
  assert.equal(steel.condition, "");
  const balls = res.rows[2];
  assert.equal(balls.title, "Titleist Pro V1 Golf Balls (Dozen)");
  assert.equal(balls.quantity, "24");
  assert.equal(balls.category, "balls");
});

test("eBay condition table (approved): IDs, text, for-parts refused, the rest needs info", () => {
  const want = {"1000": "New with Tags", "2750": "Like New", "3010": "Fair", "4000": "Very Good", "5000": "Good",
    "1500": "", "1750": "", "2990": "", "3000": "", "6000": "", "2000": "", "2010": "", "2020": "", "2030": "", "2500": "", "": ""};
  for (const [id, cond] of Object.entries(want)) assert.deepEqual(T.ebayCondition(id), {condition: cond, refuse: false}, "ID " + id);
  assert.deepEqual(T.ebayCondition("7000"), {condition: "", refuse: true});
  assert.deepEqual(T.ebayCondition("For parts or not working"), {condition: "", refuse: true});
  assert.deepEqual(T.ebayCondition("Used"), {condition: "", refuse: false});
  assert.deepEqual(T.ebayCondition("New"), {condition: "New with Tags", refuse: false});
  assert.deepEqual(T.ebayCondition("Like New"), {condition: "Like New", refuse: false});
  assert.deepEqual(T.ebayCondition("Pre-owned - Fair"), {condition: "Fair", refuse: false});
  assert.equal(T.FOR_PARTS_MESSAGE, "TeeBox doesn't accept for-parts items.");
});

test("eBay template (Seller Hub headers): photos, conditions, for-parts, auction price", () => {
  const res = T.convert("ebay-template", grid("ebay-template-sellerhub.csv"));
  assert.equal(res.rows.length, 5);
  const drv = byTitle(res, "Callaway Paradym");
  assert.equal(drv.photoUrls.length, 3); // pipe-separated
  assert.equal(drv.condition, ""); // 3000 (Used) is needs info
  assert.equal(drv.price, "379.99");
  assert.equal(drv.quantity, "1");
  assert.equal(drv.brand, "");
  assert.equal(drv.description, "Used driver in great shape.\nIncludes headcover.");
  assert.equal(drv.category, "driver");
  assert.equal(drv.categoryGuessed, true);
  assert.equal(byTitle(res, "Odyssey").condition, "Like New"); // 2750
  assert.equal(byTitle(res, "Odyssey").quantity, "2");
  const parts = byTitle(res, "Titleist TSR2"); // 7000
  assert.equal(parts.refuse, "TeeBox doesn't accept for-parts items.");
  assert.equal(parts.condition, "");
  const shoes = byTitle(res, "FootJoy"); // 1000, auction: only the Buy It Now price
  assert.equal(shoes.condition, "New with Tags");
  assert.equal(shoes.price, "89.00");
  assert.equal(byTitle(res, "Cleveland").condition, ""); // 6000
  assert.equal(byTitle(res, "Cleveland").category, "wedge");
});

test("eBay template: only Add rows are imported; End, Revise and other actions are skipped and counted", () => {
  const res = T.convert("ebay-template", grid("ebay-template-sellerhub.csv"));
  assert.deepEqual(skipped(res), {"End/Revise": 2});
  assert.ok(!res.rows.some((r) => /Mizuno Pro 225|Vokey SM9/.test(r.title)));
  assert.deepEqual(T.skippedLines(res.skipped), ["2 rows skipped: End/Revise"]);
  assert.deepEqual(T.skippedLines([{reason: "End/Revise", count: 12}, {reason: "draft products", count: 1}]),
    ["12 rows skipped: End/Revise", "1 draft products"]);
  assert.deepEqual(T.skippedLines([{reason: "End/Revise", count: 1}]), ["1 row skipped: End/Revise"]);
  const head = ["*Action(SiteID=US|Country=US|Currency=USD|Version=1193)", "Title", "PicURL", "ConditionID", "StartPrice", "Quantity"];
  const row = (action, title) => [action, title, "https://i.ebayimg.com/x.jpg", "4000", "50", "1"];
  const mixed = T.convert("ebay-template", [head,
    row("Add", "A putter"), row("add", "B putter"), row("Add(SiteID=US|Country=US)", "C putter"), row("", "D putter"),
    row("End", "E"), row("Revise", "F"), row("Relist", "G"), row("VerifyAdd", "H"), row("Delete", "I")]);
  assert.deepEqual(mixed.rows.map((r) => r.title), ["A putter", "B putter", "C putter", "D putter"]);
  assert.deepEqual(skipped(mixed), {"End/Revise": 5});
});

test("eBay template: an auction with no Buy It Now price gets no price (never the start bid)", () => {
  const head = ["Action", "Title", "Start price", "Quantity", "Item photo URL", "Condition ID", "Format", "Buy It Now price"];
  const res = T.convert("ebay-template", [head, ["Add", "Ping Anser Putter", "9.99", "1", "https://i.ebayimg.com/x.jpg", "4000", "Auction", ""]]);
  assert.equal(res.rows[0].price, "");
  assert.equal(res.rows[0].condition, "Very Good");
});

test("eBay template (File Exchange headers): *-marked and SiteID headers, brand", () => {
  const res = T.convert("ebay-template", grid("ebay-file-exchange.csv"));
  assert.equal(res.rows.length, 2);
  const hy = res.rows[0];
  assert.equal(hy.title, "PING G425 Hybrid 4H 22 Degree Regular");
  assert.equal(hy.condition, "Very Good"); // 4000
  assert.equal(hy.brand, "PING");
  assert.equal(hy.price, "119.95");
  assert.equal(hy.photoUrls.length, 2);
  assert.equal(hy.category, "hybrid");
  assert.equal(res.rows[1].condition, ""); // 1500
  assert.equal(res.rows[1].category, "bag");
});

test("eBay active listings report: text conditions, out of stock skipped, auction price, no photos/brand/description", () => {
  const res = T.convert("ebay-report", grid("ebay-active-report.csv"));
  assert.deepEqual(skipped(res), {"out of stock listings": 1});
  assert.equal(res.rows.length, 4);
  for (const r of res.rows) {
    assert.deepEqual(r.photoUrls, []);
    assert.equal(r.brand, "");
    assert.equal(r.description, "");
  }
  assert.equal(byTitle(res, "Callaway").condition, ""); // "Used"
  assert.equal(byTitle(res, "Callaway").price, "379.99");
  assert.equal(byTitle(res, "Odyssey").condition, "Like New");
  assert.equal(byTitle(res, "Odyssey").quantity, "2");
  assert.equal(byTitle(res, "Titleist TSR2").refuse, "TeeBox doesn't accept for-parts items.");
  const shoes = byTitle(res, "FootJoy"); // auction, no Buy It Now: the current bid is not a price
  assert.equal(shoes.price, "");
  assert.equal(shoes.condition, "New with Tags");
  // Auction with a Buy It Now price uses it.
  const head = grid("ebay-active-report.csv")[0];
  const cells = head.map((h) => ({"Item number": "1", "Title": "Ping Anser Putter", "Available quantity": "1", "Format": "AUCTION",
    "Start price": "9.99", "Current price": "31.00", "Buy It Now price": "120.00", "Condition": "Good"})[h] || "");
  const one = T.convert("ebay-report", [head, cells]).rows[0];
  assert.equal(one.price, "120.00");
  assert.equal(one.condition, "Good");
  // A quantity that isn't a number is needs info, not "NaN".
  const bad = T.convert("ebay-report", [head, head.map((h) => ({"Item number": "2", "Title": "Odyssey putter", "Available quantity": "n/a", "Format": "FIXED_PRICE", "Current price": "50"})[h] || "")]).rows[0];
  assert.equal(bad.quantity, "");
  assert.equal(bad.needQuantity, true);
});

test("generic: suggestMapping from header names", () => {
  const head = grid("generic.csv")[0];
  assert.deepEqual(T.suggestMapping(head), {title: "Item Name", brand: "Make", price: "Listing Price", quantity: "Qty", photos: "Image 1"});
  assert.deepEqual(T.suggestMapping(["Title", "Price", "Condition", "Description", "Photos"]),
    {title: "Title", price: "Price", condition: "Condition", description: "Description", photos: "Photos"});
  assert.deepEqual(T.siblingColumns(head, "Image 1"), ["Image 1", "Image 2", "Image 3"]);
  assert.deepEqual(T.siblingColumns(head, "Notes"), ["Notes"]);
  const req = T.GENERIC_FIELDS.filter((f) => f.required).map((f) => f.key);
  assert.deepEqual(req, ["title", "price"]);
});

test("generic: mapping, numbered photo columns, https only, price cleaning, condition, rows without a title", () => {
  const g = grid("generic.csv");
  const mapping = {...T.suggestMapping(g[0]), condition: "Item Condition", description: "Notes"};
  const res = T.convert("generic", g, {mapping, conditions: CONDITIONS});
  assert.deepEqual(skipped(res), {"rows with no title": 1});
  assert.equal(res.rows.length, 2);
  const irons = res.rows[0];
  assert.equal(irons.title, "Srixon ZX5 Mk II Irons 4-PW");
  assert.equal(irons.brand, "Srixon");
  assert.equal(irons.price, "625.00"); // "$" dropped
  assert.equal(irons.quantity, "1");
  assert.equal(irons.condition, "Very Good");
  assert.equal(irons.description, "Seven clubs.");
  assert.deepEqual(irons.photoUrls, ["https://example-cdn.com/p/zx5-1.jpg", "https://example-cdn.com/p/zx5-2.jpg"]);
  assert.equal(irons.category, "iron-set");
  assert.equal(irons.categoryGuessed, true);
  const rf = res.rows[1];
  assert.equal(rf.price, "1199.00"); // thousands separator dropped
  assert.equal(rf.condition, ""); // "Gently used" is not a TeeBox grade
  assert.deepEqual(rf.photoUrls, ["https://example-cdn.com/p/v6.jpg"]); // http:// link dropped
  assert.equal(rf.quantity, "2");
  assert.deepEqual(res.unknown, ["Internal Code"]);
  // Vendoo / List Perfectly use the same mapper.
  assert.deepEqual(T.convert("vendoo", g, {mapping, conditions: CONDITIONS}).rows, res.rows);
  // Unmapped fields stay blank.
  const bare = T.convert("generic", g, {mapping: {title: "Item Name", price: "Listing Price"}, conditions: CONDITIONS});
  assert.equal(bare.rows[0].brand, "");
  assert.equal(bare.rows[0].quantity, "");
  assert.deepEqual(bare.rows[0].photoUrls, []);
});

test("generic: a for-parts condition is refused; a category column is used as given", () => {
  const head = ["Name", "Price", "Condition", "TeeBox category"];
  const res = T.convert("generic", [head, ["Broken driver head", "20", "For parts or not working", ""], ["Bushnell towel", "15", "good", "Accessories"]],
    {mapping: {title: "Name", price: "Price", condition: "Condition", category: "TeeBox category"}, conditions: CONDITIONS});
  assert.equal(res.rows[0].refuse, "TeeBox doesn't accept for-parts items.");
  assert.equal(res.rows[1].condition, "Good");
  assert.equal(res.rows[1].category, "accessories");
  assert.equal(res.rows[1].categoryGuessed, false);
});

test("htmlToText and suggestCategory", () => {
  assert.equal(T.htmlToText("<p>A &amp; B</p><p>C</p>"), "A & B\nC");
  assert.equal(T.htmlToText("plain text"), "plain text");
  assert.equal(T.htmlToText("<script>x()</script>Hi"), "Hi");
  assert.equal(T.suggestCategory("Scotty Cameron Putter Headcover"), "headcover");
  assert.equal(T.suggestCategory("Callaway 3 Wood"), "fairway");
  assert.equal(T.suggestCategory("Something else"), "");
});

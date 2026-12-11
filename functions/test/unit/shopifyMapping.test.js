"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../../lib/shopify/mapping");
const {htmlToText} = require("../../lib/shopify/htmlText");
const {suggestCategory} = require("../../lib/shopify/categorySuggest");
const schema = require("../../lib/listingSchema");

const CTX = {shopCurrency: "USD", shopName: "Fairway Finds"};
const img = (n) => ({mediaContentType: "IMAGE", image: {url: `https://cdn.shopify.com/s/files/1/p${n}.jpg?v=1`}});
const level = (n) => ({quantities: [{name: "available", quantity: n}]});
const variant = (o = {}) => ({id: "gid://shopify/ProductVariant/11", title: "Default Title", price: "249.99", sku: "SKU1",
  inventoryPolicy: "DENY", selectedOptions: [{name: "Title", value: "Default Title"}], media: {nodes: []},
  inventoryItem: {id: "gid://shopify/InventoryItem/21", tracked: true, requiresShipping: true, inventoryLevel: level(3)}, ...o});
const product = (o = {}) => ({id: "gid://shopify/Product/1", title: "TaylorMade Qi10 Driver", vendor: "TaylorMade",
  productType: "Drivers", tags: ["golf"], status: "ACTIVE", isGiftCard: false, requiresSellingPlan: false,
  descriptionHtml: "<p>Great driver.</p>", media: {nodes: [img(1)]}, variants: {nodes: [variant()]}, ...o});

test("single default-title variant: no 'Default Title' in the title; Shopify data mapped; condition and specs asked", () => {
  const {items} = M.mapProduct(product(), CTX);
  assert.equal(items.length, 1);
  const it = items[0];
  assert.equal(it.mapped.title, "TaylorMade Qi10 Driver");
  assert.ok(!/default title/i.test(it.mapped.title));
  assert.equal(it.mapped.brand, "TaylorMade");
  assert.equal(it.mapped.price, "249.99");
  assert.equal(it.mapped.quantity, 3);
  assert.equal(it.mapped.description, "Great driver.");
  assert.equal(it.blockedReason, null);
  assert.equal(it.snapshot.variantTitle, "");
  assert.equal(it.suggested.category, "driver");
  assert.equal(it.suggested.condition, null, "condition is never guessed");
  for (const k of ["category", "condition", "spec:model", "spec:loft", "spec:flex", "spec:dexterity"]) assert.ok(it.needsInfo.includes(k), k);
  assert.equal(it.suggested.specs.model, "Qi10 Driver", "model prefilled from the title minus the brand");
});

test("multi-variant: one item per variant, option values appended, option values prefill specs", () => {
  const p = product({variants: {edges: [
    {node: variant({id: "gid://shopify/ProductVariant/1", title: "Stiff / RH", inventoryItem: {id: "gid://shopify/InventoryItem/1", tracked: true, inventoryLevel: level(2)},
      selectedOptions: [{name: "Flex", value: "Stiff"}, {name: "Hand", value: "Right"}]})},
    {node: variant({id: "gid://shopify/ProductVariant/2", title: "Regular / LH", inventoryItem: {id: "gid://shopify/InventoryItem/2", tracked: true, inventoryLevel: level(1)},
      selectedOptions: [{name: "Flex", value: "Regular"}, {name: "Hand", value: "Left"}]})},
  ]}});
  const {items} = M.mapProduct(p, CTX);
  assert.deepEqual(items.map((i) => i.mapped.title), ["TaylorMade Qi10 Driver - Stiff / Right", "TaylorMade Qi10 Driver - Regular / Left"]);
  assert.deepEqual(items.map((i) => i.inventoryItemGid), ["gid://shopify/InventoryItem/1", "gid://shopify/InventoryItem/2"]);
  assert.deepEqual(items[0].suggested.specs, {model: "Qi10 Driver", flex: "S", dexterity: "RH"});
  assert.deepEqual(items[1].suggested.specs, {model: "Qi10 Driver", flex: "R", dexterity: "LH"});
  assert.ok(items[0].needsInfo.includes("spec:flex"), "prefilled specs still need the seller's confirmation");
});

test("prefills and suggestions are never used as the listing input; only the seller's answers", () => {
  const [it] = M.mapProduct(product(), CTX).items;
  const noAnswers = M.validateItem(it, {});
  assert.equal(noAnswers.ok, false);
  const fields = noAnswers.errors.map((e) => e.field);
  assert.ok(fields.includes("condition") && fields.includes("category"));
  const ok = M.validateItem(it, {category: "driver", condition: "Very Good",
    specs: {model: "Qi10", loft: "10.5", flex: "S", dexterity: "RH"}});
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.value.ask, 249.99);
  assert.equal(ok.value.quantity, 3);
  assert.equal(ok.value.cat, "clubs");
  // Price and quantity always come from Shopify, even if a draft tries to set them.
  assert.equal(M.toListingInput(it, {price: "1", quantity: 50}).price, "249.99");
});

test("draft, archived and unlisted products are not active", () => {
  for (const status of ["DRAFT", "ARCHIVED", "UNLISTED"]) {
    const [it] = M.mapProduct(product({status}), CTX).items;
    assert.equal(it.blockedReason, "not_active", status);
    assert.equal(M.validateItem(it, {category: "driver"}).ok, false);
  }
});

test("stock tracking off, and 'continue selling when out of stock', can't sync", () => {
  const [a] = M.mapProduct(product({variants: [variant({inventoryItem: {id: "gid://shopify/InventoryItem/2", tracked: false, inventoryLevel: level(3)}})]}), CTX).items;
  assert.equal(a.blockedReason, "not_tracked");
  assert.match(M.REASONS.not_tracked.message, /isn't tracking stock/);
  const [b] = M.mapProduct(product({variants: [variant({inventoryPolicy: "CONTINUE"})]}), CTX).items;
  assert.equal(b.blockedReason, "continue_selling");
  assert.match(M.REASONS.continue_selling.message, /sell with no stock/);
});

test("price: under $5 blocked with the floor message; unreadable price blocked; 129.9 -> 129.90", () => {
  const [a] = M.mapProduct(product({variants: [variant({price: "4.99"})]}), CTX).items;
  assert.equal(a.blockedReason, "under_floor");
  assert.equal(M.REASONS.under_floor.message, "TeeBox's minimum price is $5.");
  const [b] = M.mapProduct(product({variants: [variant({price: "5.00"})]}), CTX).items;
  assert.equal(b.blockedReason, null, "exactly $5 is allowed");
  assert.equal(M.mapProduct(product({variants: [variant({price: "abc"})]}), CTX).items[0].blockedReason, "bad_price");
  assert.equal(M.priceFor({price: "129.9"}), "129.90");
  assert.equal(M.priceFor({price: {amount: "75"}}), "75.00");
});

test("images: none -> blocked; more than 10 -> first 10, variant image first, duplicates and refused formats dropped", () => {
  const [a] = M.mapProduct(product({media: {nodes: []}}), CTX).items;
  assert.equal(a.blockedReason, "no_photo");
  const [svgOnly] = M.mapProduct(product({media: [{mediaContentType: "IMAGE", image: {url: "https://cdn.shopify.com/x.svg"}}]}), CTX).items;
  assert.equal(svgOnly.blockedReason, "no_photo");
  const many = Array.from({length: 13}, (_, i) => img(i + 1));
  many.push(img(1)); // duplicate (same path, query aside)
  many.push({mediaContentType: "VIDEO", preview: {image: {url: "https://cdn.shopify.com/video.jpg"}}});
  const [b] = M.mapProduct(product({media: {nodes: many}, variants: [variant({media: {nodes: [img(99)]}})]}), CTX).items;
  assert.equal(b.snapshot.imageUrls.length, 10);
  assert.equal(b.snapshot.imageUrls[0], "https://cdn.shopify.com/s/files/1/p99.jpg?v=1");
  assert.ok(b.notes.includes("images_truncated"));
  assert.ok(!b.snapshot.imageUrls.some((u) => u.includes("video")));
  assert.equal(b.mapped.photoCount, 10);
});

test("quantity: from the chosen location, capped at 99; 0 is out of stock; not stocked there is its own reason", () => {
  const q = (n) => M.mapProduct(product({variants: [variant({inventoryItem: {id: "gid://shopify/InventoryItem/2", tracked: true, inventoryLevel: n}})]}), CTX).items[0];
  const big = q(level(250));
  assert.equal(big.mapped.quantity, 99);
  assert.ok(big.notes.includes("quantity_capped"));
  assert.equal(q(level(0)).blockedReason, "out_of_stock");
  assert.equal(q(level(-2)).blockedReason, "out_of_stock");
  assert.equal(q(null).blockedReason, "other_location");
});

test("not physical, gift cards, subscription-only; non-USD shops", () => {
  assert.equal(M.mapProduct(product({isGiftCard: true}), CTX).items[0].blockedReason, "not_physical");
  assert.equal(M.mapProduct(product({requiresSellingPlan: true}), CTX).items[0].blockedReason, "not_physical");
  assert.equal(M.mapProduct(product({variants: [variant({inventoryItem: {id: "gid://shopify/InventoryItem/2", tracked: true, requiresShipping: false, inventoryLevel: level(1)}})]}), CTX).items[0].blockedReason, "not_physical");
  const cad = M.mapProduct(product(), {shopCurrency: "CAD"}).items[0];
  assert.equal(cad.blockedReason, "currency_not_usd");
  assert.equal(M.REASONS.currency_not_usd.message, "TeeBox lists in US dollars only.");
});

test("every blocked reason has plain copy (no 'verified' or authenticity claims)", () => {
  for (const [k, r] of Object.entries(M.REASONS)) {
    assert.ok(r.message && r.message.length < 120, k);
    assert.ok(!/verif|authentic|genuine/i.test(r.message + (r.fix || "")), k);
  }
});

test("brand: vendor trimmed to 60; blank when empty or the shop's own name", () => {
  assert.equal(M.mapProduct(product({vendor: "Fairway Finds"}), CTX).items[0].mapped.brand, "");
  assert.ok(M.mapProduct(product({vendor: ""}), CTX).items[0].needsInfo.includes("brand"));
  assert.equal(M.mapProduct(product({vendor: "x".repeat(80)}), CTX).items[0].mapped.brand.length, 60);
});

test("title: trimmed to 120 and flagged; option suffix not repeated when the title already has it", () => {
  const long = M.mapProduct(product({title: "T".repeat(130)}), CTX).items[0];
  assert.equal(long.mapped.title.length, 120);
  assert.ok(long.notes.includes("title_trimmed"));
  const t = M.titleFor({title: "Polo Shirt Blue"}, {title: "Blue", selectedOptions: [{name: "Color", value: "Blue"}]}, 2);
  assert.equal(t.title, "Polo Shirt Blue");
});

test("HTML description: paragraphs, lists, entities, scripts removed; trimmed to 4,000", () => {
  const html = "<h2>Specs</h2><p>Loft&nbsp;10.5&deg; &amp; stiff&#39;s flex.</p><ul><li>Head cover</li><li></li><li>Tool</li></ul>" +
    "<script>alert(1)</script><style>p{}</style><!-- note --><p>Line<br>two</p>";
  assert.equal(htmlToText(html), "Specs\n\nLoft 10.5° & stiff's flex.\n\n- Head cover\n- Tool\n\nLine\ntwo");
  assert.equal(htmlToText("a‮b<b>c</b>\u0007"), "abc", "control and direction characters removed");
  assert.equal(htmlToText("&#xD800;x&#0;"), "x", "invalid code points are not produced");
  assert.equal(htmlToText(null), "");
  const big = M.mapProduct(product({descriptionHtml: "<p>" + "word ".repeat(1200) + "</p>"}), CTX).items[0];
  assert.ok(big.mapped.description.length <= 4000);
  assert.ok(big.notes.includes("description_trimmed"));
  assert.equal(schema.textProblem(big.mapped.description), null);
  // Plain text used when there is no HTML.
  assert.equal(M.mapProduct(product({descriptionHtml: "", description: "Plain."}), CTX).items[0].mapped.description, "Plain.");
});

test("category suggestion: product type first; clubs vs covers, shafts, grips; never 'other'", () => {
  assert.deepEqual(suggestCategory({productType: "Putters", title: "Newport 2"}), {category: "putter", from: "product_type"});
  assert.equal(suggestCategory({title: "Scotty Cameron Putter Headcover"}).category, "headcover");
  assert.equal(suggestCategory({title: "Qi10 Driver with Ventus shaft"}).category, "driver");
  assert.equal(suggestCategory({title: "Ventus Black 6X shaft"}).category, "shaft");
  assert.equal(suggestCategory({title: "Golf Pride putter grip"}).category, "accessories");
  assert.equal(suggestCategory({title: "Apex Irons 4-PW"}).category, "iron-set");
  assert.equal(suggestCategory({title: "Mizuno 7 iron"}).category, "single-iron");
  assert.equal(suggestCategory({title: "Stealth 3 wood"}).category, "fairway");
  assert.equal(suggestCategory({title: "Vokey SM10 56 wedge"}).category, "wedge");
  assert.equal(suggestCategory({tags: ["Pro V1", "golf balls"], title: "Pro V1"}).category, "balls");
  assert.equal(suggestCategory({title: "Peter Millar polo"}).category, "apparel");
  assert.equal(suggestCategory({title: "Gift card"}), null);
  assert.equal(suggestCategory({}), null);
  const none = M.mapProduct(product({title: "Mystery item", productType: "", vendor: "Acme"}), CTX).items[0];
  assert.equal(none.suggested.category, null);
  assert.deepEqual(none.needsInfo, ["category", "condition"]);
});

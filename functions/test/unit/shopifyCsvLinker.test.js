"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const linker = require("../../lib/shopify/csvLinker");

function shopifyProduct({
  id = "gid://shopify/Product/100",
  handle = "scotty-cameron-newport-2",
  title = "Scotty Cameron Newport 2 Putter",
  status = "ACTIVE",
  vendor = "Titleist",
  variants = [],
} = {}) {
  return {
    id,
    handle,
    title,
    status,
    vendor,
    productType: "Putters",
    tags: ["putter"],
    variants: {
      nodes: variants.length ? variants : [{
        id: "gid://shopify/ProductVariant/200",
        title: "Default Title",
        price: "300.00",
        sku: "SC-NP2-35",
        inventoryPolicy: "DENY",
        inventoryItem: {
          id: "gid://shopify/InventoryItem/300",
          tracked: true,
          requiresShipping: true,
          inventoryLevel: {quantities: [{name: "available", quantity: 1}]},
        },
      }],
    },
  };
}

test("matches by exact Shopify handle (including URL slug) and SKU/title disambiguation", () => {
  const candidates = linker.flattenShopifyProducts([
    shopifyProduct({
      id: "gid://shopify/Product/101",
      handle: "ping-g430-driver",
      title: "Ping G430 Max Driver",
      variants: [{
        id: "gid://shopify/ProductVariant/201",
        title: "Default Title",
        price: "350.00",
        sku: "PING-G430",
        inventoryItem: {id: "gid://shopify/InventoryItem/301", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 2}]}},
      }],
    }),
    shopifyProduct({
      id: "gid://shopify/Product/102",
      handle: "vokey-sm10-wedge",
      title: "Titleist Vokey SM10 Wedge",
      variants: [
        {
          id: "gid://shopify/ProductVariant/202",
          title: "56° / S Grind",
          price: "150.00",
          sku: "SM10-56S",
          inventoryItem: {id: "gid://shopify/InventoryItem/302", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 1}]}},
        },
        {
          id: "gid://shopify/ProductVariant/203",
          title: "60° / M Grind",
          price: "150.00",
          sku: "SM10-60M",
          inventoryItem: {id: "gid://shopify/InventoryItem/303", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 1}]}},
        },
      ],
    }),
  ]);

  const listings = [
    {id: "L1", source: "csv", status: "active", title: "Completely Different Listing Title", price: 350, externalUrl: "https://shop.example.com/products/ping-g430-driver?variant=1"},
    {id: "L2", source: "csv", status: "hidden", title: "SM10 56 wedge", price: 150, shopifyHandle: "vokey-sm10-wedge", sku: "sm10-56s"},
    {id: "L3", source: "csv", status: "active", title: "Titleist Vokey SM10 Wedge - 60° / M Grind", price: 150, shopifyHandle: "vokey-sm10-wedge"},
  ];

  const plan = linker.planLinks({listings, candidates, shopDomain: "sticksngrips.myshopify.com"});
  assert.equal(plan.matches.length, 3);
  assert.equal(plan.ambiguous.length, 0);
  assert.equal(plan.unmatched.length, 0);
  assert.equal(plan.matches.find((m) => m.listingId === "L1").method, "handle");
  assert.equal(plan.matches.find((m) => m.listingId === "L2").method, "handle+sku");
  assert.equal(plan.matches.find((m) => m.listingId === "L2").hidden, true);
  assert.equal(plan.matches.find((m) => m.listingId === "L3").method, "handle+title");
});

test("matches by exact normalized SKU and unique normalized title", () => {
  const candidates = linker.flattenShopifyProducts([
    shopifyProduct({
      id: "gid://shopify/Product/110",
      handle: "prod-a",
      title: "Callaway Paradym Ai Smoke Driver",
      variants: [{
        id: "gid://shopify/ProductVariant/210",
        title: "Default Title",
        price: "400.00",
        sku: "CW-AI-105",
        inventoryItem: {id: "gid://shopify/InventoryItem/310", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 1}]}},
      }],
    }),
    shopifyProduct({
      id: "gid://shopify/Product/111",
      handle: "prod-b",
      title: "TaylorMade Qi10 9° Driver — Stiff",
      variants: [{
        id: "gid://shopify/ProductVariant/211",
        title: "Default Title",
        price: "380.00",
        sku: "",
        inventoryItem: {id: "gid://shopify/InventoryItem/311", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 1}]}},
      }],
    }),
  ]);

  const listings = [
    {id: "L_SKU", source: "csv", status: "active", title: "Paradym Driver", sku: " cw-ai-105 ", price: 400},
    {id: "L_TITLE", source: "csv", status: "active", title: "taylormade qi10 9 deg driver - stiff", price: 380},
  ];

  const plan = linker.planLinks({listings, candidates, shopDomain: "test-shop.myshopify.com"});
  assert.equal(plan.matches.length, 2);
  assert.equal(plan.matches.find((m) => m.listingId === "L_SKU").method, "sku");
  assert.equal(plan.matches.find((m) => m.listingId === "L_TITLE").method, "title");
});

test("rejects ambiguous duplicate titles and duplicate SKUs (never guesses)", () => {
  const candidates = linker.flattenShopifyProducts([
    shopifyProduct({
      id: "gid://shopify/Product/120",
      handle: "dup-title-1",
      title: "Titleist Pro V1 Golf Balls",
      variants: [{
        id: "gid://shopify/ProductVariant/220",
        title: "Default Title",
        price: "45.00",
        sku: "DUP-SKU",
        inventoryItem: {id: "gid://shopify/InventoryItem/320", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 5}]}},
      }],
    }),
    shopifyProduct({
      id: "gid://shopify/Product/121",
      handle: "dup-title-2",
      title: "Titleist Pro V1 Golf Balls",
      variants: [{
        id: "gid://shopify/ProductVariant/221",
        title: "Default Title",
        price: "45.00",
        sku: "DUP-SKU",
        inventoryItem: {id: "gid://shopify/InventoryItem/321", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 3}]}},
      }],
    }),
    shopifyProduct({
      id: "gid://shopify/Product/122",
      handle: "unique-one",
      title: "Mizuno JPX 923 Forged Iron Set",
      variants: [{
        id: "gid://shopify/ProductVariant/222",
        title: "Default Title",
        price: "650.00",
        sku: "",
        inventoryItem: {id: "gid://shopify/InventoryItem/322", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 1}]}},
      }],
    }),
  ]);

  const listings = [
    // Two listings share same title as 1 candidate -> ambiguous_title
    {id: "L_M1", source: "csv", status: "active", title: "Mizuno JPX 923 Forged Iron Set", price: 650},
    {id: "L_M2", source: "csv", status: "active", title: "Mizuno JPX 923 Forged Iron Set", price: 650},
    // One listing with duplicate SKU across 2 candidates -> ambiguous_sku
    {id: "L_S1", source: "csv", status: "active", title: "Pro V1", sku: "DUP-SKU", price: 45},
    // One listing with duplicate title across 2 candidates -> ambiguous_title
    {id: "L_T1", source: "csv", status: "active", title: "Titleist Pro V1 Golf Balls", price: 45},
  ];

  const plan = linker.planLinks({listings, candidates, shopDomain: "test-shop.myshopify.com"});
  assert.equal(plan.matches.length, 0);
  assert.equal(plan.ambiguous.length, 4);
  assert.equal(plan.ambiguous.find((a) => a.listingId === "L_S1").reason, "ambiguous_sku");
  assert.equal(plan.ambiguous.find((a) => a.listingId === "L_T1").reason, "ambiguous_title");
  assert.equal(plan.ambiguous.find((a) => a.listingId === "L_M1").reason, "ambiguous_title");
  assert.equal(plan.ambiguous.find((a) => a.listingId === "L_M2").reason, "ambiguous_title");
});

test("idempotent re-run skips already-linked listings and already-linked inventory items, plus sold/removed/placeholders/non-csv", () => {
  const candidates = linker.flattenShopifyProducts([
    shopifyProduct({
      id: "gid://shopify/Product/130",
      handle: "item-already-linked",
      title: "Already Linked Club",
      variants: [{
        id: "gid://shopify/ProductVariant/230",
        title: "Default Title",
        price: "200.00",
        sku: "ALK-1",
        inventoryItem: {id: "gid://shopify/InventoryItem/330", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 1}]}},
      }],
    }),
    shopifyProduct({
      id: "gid://shopify/Product/131",
      handle: "hidden-club",
      title: "Hidden Vault Club",
      variants: [{
        id: "gid://shopify/ProductVariant/231",
        title: "Default Title",
        price: "125.00",
        sku: "HID-1",
        inventoryItem: {id: "gid://shopify/InventoryItem/331", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 1}]}},
      }],
    }),
  ]);

  const listings = [
    {id: "L_LINKED", source: "csv", status: "active", title: "Already Linked Club", price: 200},
    {id: "L_DUP_INV", source: "csv", status: "active", title: "Already Linked Club", price: 200},
    {id: "L_SOLD", source: "csv", status: "sold", title: "Hidden Vault Club", price: 125},
    {id: "L_REMOVED", source: "csv", status: "removed", title: "Hidden Vault Club", price: 125},
    {id: "L_PLACEHOLDER", source: "csv", status: "removed", unavailable: true, title: "Unavailable listing"},
    {id: "L_NONCSV", source: "shopify", status: "active", title: "Hidden Vault Club", price: 125},
    {id: "L_HIDDEN", source: "csv", status: "hidden", title: "Hidden Vault Club", price: 131.88},
  ];

  const plan = linker.planLinks({
    listings,
    candidates,
    linkedListingIds: new Set(["L_LINKED"]),
    linkedItemIds: new Set(["sticksngrips_330"]),
    shopDomain: "sticksngrips.myshopify.com",
    priceMarkupPct: 5.5,
  });

  assert.equal(plan.matches.length, 1);
  assert.equal(plan.matches[0].listingId, "L_HIDDEN");
  assert.equal(plan.matches[0].hidden, true);
  assert.equal(plan.matches[0].markupWarning, false); // 125 * 1.055 = 131.88
  assert.equal(plan.matches[0].expectedPrice, 131.88);
  assert.equal(plan.unmatched.length, 1); // L_DUP_INV cannot steal sticksngrips_330
  assert.equal(plan.unmatched[0].listingId, "L_DUP_INV");

  const skipReasons = Object.fromEntries(plan.skipped.map((s) => [s.listingId, s.reason]));
  assert.equal(skipReasons.L_LINKED, "already_linked");
  assert.equal(skipReasons.L_SOLD, "status_sold");
  assert.equal(skipReasons.L_REMOVED, "status_removed");
  assert.equal(skipReasons.L_PLACEHOLDER, "placeholder");
  assert.equal(skipReasons.L_NONCSV, "source_shopify");
});

test("flags markupWarning when listing price differs from Shopify price + configured markup", () => {
  const candidates = linker.flattenShopifyProducts([
    shopifyProduct({
      id: "gid://shopify/Product/140",
      handle: "lab-putter",
      title: "LAB DF3 Putter",
      variants: [{
        id: "gid://shopify/ProductVariant/240",
        title: "Default Title",
        price: "375.00",
        sku: "LAB-DF3",
        inventoryItem: {id: "gid://shopify/InventoryItem/340", tracked: true, requiresShipping: true, inventoryLevel: {quantities: [{name: "available", quantity: 1}]}},
      }],
    }),
  ]);
  const listings = [{id: "L1", source: "csv", status: "hidden", title: "LAB DF3 Putter", price: 395.63}];

  const plan0 = linker.planLinks({listings, candidates, shopDomain: "sticksngrips.myshopify.com", priceMarkupPct: 0});
  assert.equal(plan0.matches[0].markupWarning, true);
  assert.equal(plan0.summary.markupWarnings, 1);

  const plan55 = linker.planLinks({listings, candidates, shopDomain: "sticksngrips.myshopify.com", priceMarkupPct: 5.5});
  assert.equal(plan55.matches[0].markupWarning, false);
  assert.equal(plan55.summary.markupWarnings, 0);

  const askListings = [{id: "L1", source: "csv", status: "hidden", title: "LAB DF3 Putter", ask: 395.63}];
  const askPlan = linker.planLinks({listings: askListings, candidates, shopDomain: "sticksngrips.myshopify.com", priceMarkupPct: 0});
  assert.equal(askPlan.matches[0].listingPrice, 395.63);
  assert.equal(askPlan.matches[0].shopifyPrice, 375);
  assert.equal(askPlan.summary.markupWarnings, 1);
  const askMarked = linker.planLinks({listings: askListings, candidates, shopDomain: "sticksngrips.myshopify.com", priceMarkupPct: 5.5});
  assert.equal(askMarked.summary.markupWarnings, 0);
});

test("parseShopifyCsv handles multi-image continuation rows and variant options for offline dry-run", () => {
  const csv = [
    'Handle,Title,Vendor,Type,Tags,Status,Option1 Name,Option1 Value,Variant SKU,Variant Price,Variant Inventory Qty,Variant Inventory Tracker,Variant Inventory Policy,Variant Requires Shipping,Image Src',
    'ping-g425,"Ping G425 Max, 10.5° Driver",Ping,Drivers,"driver, ping",active,Title,Default Title,PG-425,204.00,1,shopify,deny,true,https://cdn.shopify.com/1.jpg',
    'ping-g425,,,,,,,,,,,,,,https://cdn.shopify.com/2.jpg',
    'vokey-sm9,Vokey SM9 Wedge,Titleist,Wedges,wedge,active,Loft,54°,SM9-54,110.00,2,shopify,deny,true,https://cdn.shopify.com/3.jpg',
    'vokey-sm9,,,,,,Loft,58°,SM9-58,115.00,1,shopify,deny,true,https://cdn.shopify.com/4.jpg',
  ].join("\n");

  const cands = linker.parseShopifyCsv(csv);
  assert.equal(cands.length, 3);
  assert.equal(cands[0].offline, true);
  assert.equal(cands[0].handle, "ping-g425");
  assert.equal(cands[0].fullTitle, "Ping G425 Max, 10.5° Driver");
  assert.equal(cands[1].fullTitle, "Vokey SM9 Wedge - 54°");
  assert.equal(cands[2].fullTitle, "Vokey SM9 Wedge - 58°");
  assert.equal(cands[2].sku, "SM9-58");
});

test("buildLinkedDocs produces exact shopifyLinks and shopifyItems shapes and preserves quantitySold", () => {
  const candidates = linker.flattenShopifyProducts([shopifyProduct()]);
  const listing = {id: "LISTING_42", source: "csv", status: "active", title: "Scotty Cameron Newport 2 Putter", price: 316.5, quantitySold: 2};
  const plan = linker.planLinks({listings: [listing], candidates, shopDomain: "sticksngrips.myshopify.com", priceMarkupPct: 5.5});
  assert.equal(plan.matches.length, 1);

  const built = linker.buildLinkedDocs({
    match: plan.matches[0],
    listing,
    shopDomain: "sticksngrips.myshopify.com",
    uid: "seller_uid_1",
    now: "SERVER_TIME",
  });

  assert.equal(built.itemId, "sticksngrips_300");
  assert.equal(built.listingId, "LISTING_42");
  assert.deepEqual(built.linkDoc, {
    shopDomain: "sticksngrips.myshopify.com",
    itemId: "sticksngrips_300",
    uid: "seller_uid_1",
    createdAt: "SERVER_TIME",
  });
  assert.equal(built.itemDoc.state, "live");
  assert.equal(built.itemDoc.listingId, "LISTING_42");
  assert.equal(built.itemDoc.teeboxSoldSynced, 2);
  assert.equal(built.itemDoc.inventoryItemGid, "gid://shopify/InventoryItem/300");
  assert.equal(built.itemDoc.linkedFromCsv, true);
});

// Generates the import-preset test files. Header rows are copied from each
// vendor's documentation (confirmed 2026-12-03); the products are made up.
//   node make-fixtures.cjs
const fs = require("fs"), path = require("path");
const cell = (v) => { const s = String(v == null ? "" : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const write = (name, head, rows) => fs.writeFileSync(path.join(__dirname, name),
    [head, ...rows.map((r) => head.map((h) => r[h] == null ? "" : r[h]))].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n");
const img = (n) => `https://cdn.shopify.com/s/files/1/0612/3345/9001/files/${n}.jpg?v=1764700000`;

// Shopify, current column names (Shopify's published sample template header, verbatim).
const SHOP_NEW = "Title,URL handle,Description,Vendor,Product category,Type,Tags,Published on online store,Status,SKU,Variant Barcodes,Option1 name,Option1 value,Option1 Linked To,Option2 name,Option2 value,Option2 Linked To,Option3 name,Option3 value,Option3 Linked To,Price,Compare-at price,Cost per item,Charge tax,Tax code,Unit price total measure,Unit price total measure unit,Unit price base measure,Unit price base measure unit,Inventory tracker,Inventory quantity,Continue selling when out of stock,Weight value (grams),Weight unit for display,Requires shipping,Fulfillment service,Product image URL,Image position,Image alt text,Variant image URL,Gift card,SEO title,SEO description,Color (product.metafields.shopify.color-pattern),Google Shopping / Google product category,Google Shopping / Gender,Google Shopping / Age group,Google Shopping / Manufacturer part number (MPN),Google Shopping / Ad group name,Google Shopping / Ads labels,Google Shopping / Condition,Google Shopping / Custom product,Google Shopping / Custom label 0,Google Shopping / Custom label 1,Google Shopping / Custom label 2,Google Shopping / Custom label 3,Google Shopping / Custom label 4,Packed product length,Packed product width,Packed product height,Packed product dimension unit".split(",");
const base = {"Published on online store": "TRUE", "Charge tax": "TRUE", "Inventory tracker": "shopify", "Continue selling when out of stock": "DENY", "Requires shipping": "TRUE", "Fulfillment service": "manual", "Gift card": "FALSE"};
const shopNew = [
  // 1 product, 3 variants (flex), 4 images: the 4th image sits on an image-only row
  {...base, "Title": "TaylorMade Qi10 Driver", "URL handle": "taylormade-qi10-driver", "Description": "<p>Qi10 driver, <strong>10.5&deg;</strong> head.</p><ul><li>Headcover included</li><li>Light wear on the sole</li></ul>", "Vendor": "TaylorMade", "Type": "Drivers", "Tags": "driver, used", "Status": "Active", "SKU": "QI10-105-R", "Option1 name": "Flex", "Option1 value": "Regular", "Price": "289.00", "Inventory quantity": "1", "Product image URL": img("qi10-1"), "Image position": "1", "Variant image URL": img("qi10-reg")},
  {...base, "URL handle": "taylormade-qi10-driver", "SKU": "QI10-105-S", "Option1 value": "Stiff", "Price": "299.00", "Inventory quantity": "2", "Product image URL": img("qi10-2"), "Image position": "2"},
  {...base, "URL handle": "taylormade-qi10-driver", "SKU": "QI10-105-X", "Option1 value": "X-Stiff", "Price": "299.00", "Inventory quantity": "0", "Product image URL": img("qi10-3"), "Image position": "3"},
  {"URL handle": "taylormade-qi10-driver", "Product image URL": img("qi10-4"), "Image position": "4"},
  // single-variant product, quantity blank (multi-location shop)
  {...base, "Title": "Scotty Cameron Newport 2 Putter 34in", "URL handle": "scotty-cameron-newport-2", "Description": "Newport 2, 34 inch. Original grip & headcover.", "Vendor": "Scotty Cameron", "Type": "Putters", "Status": "Active", "SKU": "SC-NP2-34", "Option1 name": "Title", "Option1 value": "Default Title", "Price": "325", "Inventory quantity": "", "Product image URL": img("np2-1"), "Image position": "1"},
  {"URL handle": "scotty-cameron-newport-2", "Product image URL": img("np2-2"), "Image position": "2"},
  // apparel, two sizes
  {...base, "Title": "Peter Millar Crown Sport Polo Navy", "URL handle": "peter-millar-crown-sport-polo", "Description": "<p>Performance polo.</p>", "Vendor": "Peter Millar", "Type": "Apparel", "Status": "Active", "SKU": "PM-POLO-M", "Option1 name": "Size", "Option1 value": "M", "Price": "45.00", "Inventory quantity": "3", "Product image URL": img("pm-polo-1"), "Image position": "1"},
  {...base, "URL handle": "peter-millar-crown-sport-polo", "SKU": "PM-POLO-L", "Option1 value": "L", "Price": "45.00", "Inventory quantity": "5"},
  // draft and archived products are skipped; gift card skipped
  {...base, "Title": "Titleist Vokey SM10 Wedge 56", "URL handle": "vokey-sm10-56", "Vendor": "Titleist", "Type": "Wedges", "Status": "Draft", "SKU": "SM10-56", "Price": "129.00", "Inventory quantity": "1", "Product image URL": img("sm10-1")},
  {...base, "Title": "Callaway Rogue ST Max Fairway 3 Wood", "URL handle": "rogue-st-3w", "Vendor": "Callaway", "Type": "Fairway Woods", "Status": "Archived", "SKU": "RST-3W", "Price": "149.00", "Inventory quantity": "1", "Product image URL": img("rst-1")},
  {...base, "Title": "Shop Gift Card", "URL handle": "gift-card", "Vendor": "Fairway Finds", "Status": "Active", "Price": "50.00", "Gift card": "TRUE"},
  // something the title rules cannot place
  {...base, "Title": "Ping G430 Max 10K", "URL handle": "ping-g430-max-10k", "Description": "Head only.", "Vendor": "Ping", "Type": "", "Status": "Active", "SKU": "G430-10K", "Price": "310.00", "Inventory quantity": "1", "Product image URL": img("g430-1")},
];
write("shopify-current.csv", SHOP_NEW, shopNew);

// Shopify, legacy column names (the header Shopify's help page still documents).
const SHOP_OLD = "Handle,Title,Body (HTML),Vendor,Type,Tags,Published,Option1 Name,Option1 Value,Option2 Name,Option2 Value,Option3 Name,Option3 Value,Variant SKU,Variant Grams,Variant Inventory Tracker,Variant Inventory Qty,Variant Inventory Policy,Variant Fulfillment Service,Variant Price,Variant Compare-at Price,Variant Requires Shipping,Variant Taxable,Variant Barcode,Image Src,Image Alt Text".split(",");
write("shopify-legacy.csv", SHOP_OLD, [
  {"Handle": "mizuno-jpx-923-irons", "Title": "Mizuno JPX 923 Hot Metal Irons 5-PW", "Body (HTML)": "<p>Six clubs, 5 through PW.</p>", "Vendor": "Mizuno", "Type": "Iron Sets", "Published": "TRUE", "Option1 Name": "Shaft", "Option1 Value": "Steel", "Variant SKU": "JPX923-ST", "Variant Inventory Qty": "1", "Variant Price": "549.00", "Image Src": img("jpx-1")},
  {"Handle": "mizuno-jpx-923-irons", "Option1 Value": "Graphite", "Variant SKU": "JPX923-GR", "Variant Inventory Qty": "1", "Variant Price": "599.00", "Image Src": img("jpx-2")},
  {"Handle": "titleist-pro-v1-dozen", "Title": "Titleist Pro V1 Golf Balls (Dozen)", "Body (HTML)": "New in box.", "Vendor": "Titleist", "Type": "Balls", "Published": "TRUE", "Option1 Name": "Title", "Option1 Value": "Default Title", "Variant SKU": "PV1-12", "Variant Inventory Qty": "24", "Variant Price": "49.99", "Image Src": img("prov1")},
]);

// eBay Seller Hub "Create listings" template (field names from eBay's Seller Hub Reports help page).
const EBAY_SH = ["Action", "Custom label (SKU)", "Category ID", "Category Name", "Title", "Relationship", "Relationship details", "Schedule Time", "P:UPC", "P:EPID", "Start price", "Quantity", "Item photo URL", "Condition ID", "Description", "Format", "Duration", "Buy It Now price", "Location", "Max dispatch time"];
const ep = (n) => `https://i.ebayimg.com/images/g/${n}/s-l1600.jpg`;
write("ebay-template-sellerhub.csv", EBAY_SH, [
  {"Action": "Add", "Custom label (SKU)": "EB-001", "Category ID": "115280", "Title": "Callaway Paradym Ai Smoke Max Driver 9* Stiff RH", "Start price": "379.99", "Quantity": "1", "Item photo URL": [ep("a1"), ep("a2"), ep("a3")].join("|"), "Condition ID": "3000", "Description": "<div><b>Used</b> driver in great shape.<br>Includes headcover.</div>", "Format": "FixedPrice", "Duration": "GTC"},
  {"Action": "Add", "Custom label (SKU)": "EB-002", "Category ID": "115280", "Title": "Odyssey White Hot OG #7 Putter 35\"", "Start price": "149.00", "Quantity": "2", "Item photo URL": ep("b1"), "Condition ID": "2750", "Description": "Like new.", "Format": "FixedPrice", "Duration": "GTC"},
  {"Action": "Add", "Custom label (SKU)": "EB-003", "Category ID": "115280", "Title": "Titleist TSR2 Driver Head Only Cracked Face", "Start price": "40.00", "Quantity": "1", "Item photo URL": ep("c1"), "Condition ID": "7000", "Description": "For parts.", "Format": "FixedPrice", "Duration": "GTC"},
  {"Action": "Add", "Custom label (SKU)": "EB-004", "Category ID": "181150", "Title": "FootJoy Pro SL Golf Shoes Mens 10.5 White", "Start price": "9.99", "Quantity": "1", "Item photo URL": ep("d1"), "Condition ID": "1000", "Description": "New in box.", "Format": "Auction", "Duration": "Days_7", "Buy It Now price": "89.00"},
  {"Action": "Add", "Custom label (SKU)": "EB-005", "Category ID": "115280", "Title": "Cleveland RTX 6 ZipCore Wedge 56 Degree", "Start price": "79.00", "Quantity": "1", "Item photo URL": ep("e1"), "Condition ID": "6000", "Description": "Plays fine.", "Format": "FixedPrice", "Duration": "GTC"},
  // End and Revise rows are not new listings: skipped and counted ("2 rows skipped: End/Revise").
  {"Action": "End", "Custom label (SKU)": "EB-006", "Title": "Mizuno Pro 225 Irons 4-PW", "Start price": "699.00", "Quantity": "1", "Item photo URL": ep("h1"), "Condition ID": "4000", "Format": "FixedPrice", "Duration": "GTC"},
  {"Action": "Revise", "Custom label (SKU)": "EB-007", "Title": "Titleist Vokey SM9 Wedge 60", "Start price": "99.00", "Quantity": "1", "Item photo URL": ep("i1"), "Condition ID": "5000", "Format": "FixedPrice", "Duration": "GTC"},
]);

// eBay File Exchange (legacy) header names, with the metadata-carrying Action header.
const EBAY_FX = ["*Action(SiteID=US|Country=US|Currency=USD|Version=745|CC=UTF-8)", "*Category", "Title", "*ConditionID", "PicURL", "*Description", "*Format", "*Duration", "*StartPrice", "BuyItNowPrice", "*Quantity", "*Location", "CustomLabel", "Product:Brand"];
write("ebay-file-exchange.csv", EBAY_FX, [
  {[EBAY_FX[0]]: "Add", "*Category": "115280", "Title": "PING G425 Hybrid 4H 22 Degree Regular", "*ConditionID": "4000", "PicURL": ep("f1") + "|" + ep("f2"), "*Description": "Very good condition.", "*Format": "FixedPrice", "*Duration": "GTC", "*StartPrice": "119.95", "*Quantity": "1", "*Location": "Austin, TX", "CustomLabel": "FX-1", "Product:Brand": "PING"},
  {[EBAY_FX[0]]: "Add", "*Category": "115280", "Title": "Vessel Player IV Stand Bag Black", "*ConditionID": "1500", "PicURL": ep("g1"), "*Description": "Open box.", "*Format": "FixedPrice", "*Duration": "GTC", "*StartPrice": "285", "*Quantity": "1", "*Location": "Austin, TX", "CustomLabel": "FX-2", "Product:Brand": "Vessel"},
]);

// eBay Seller Hub Active listings report (column names from eBay's Seller Hub Reports guide).
const EBAY_AL = ["Item number", "Title", "Variation", "Custom label", "Available quantity", "Format", "Currency", "Start price", "Buy It Now price", "Reserve price", "Current price", "Sold quantity", "Watchers", "Bids", "Start Date", "End date", "eBay category 1 name", "eBay category 1 number", "Condition", "eBay Product ID (ePID)", "Listing site"];
write("ebay-active-report.csv", EBAY_AL, [
  {"Item number": "295812340011", "Title": "Callaway Paradym Ai Smoke Max Driver 9* Stiff RH", "Custom label": "EB-001", "Available quantity": "1", "Format": "FIXED_PRICE", "Currency": "USD", "Start price": "379.99", "Current price": "379.99", "Condition": "Used", "Listing site": "US"},
  {"Item number": "295812340012", "Title": "Odyssey White Hot OG #7 Putter 35\"", "Custom label": "EB-002", "Available quantity": "2", "Format": "FIXED_PRICE", "Currency": "USD", "Start price": "149.00", "Current price": "149.00", "Condition": "Like New", "Listing site": "US"},
  {"Item number": "295812340013", "Title": "Titleist TSR2 Driver Head Only Cracked Face", "Custom label": "EB-003", "Available quantity": "1", "Format": "FIXED_PRICE", "Currency": "USD", "Start price": "40.00", "Current price": "40.00", "Condition": "For parts or not working", "Listing site": "US"},
  {"Item number": "295812340014", "Title": "FootJoy Pro SL Golf Shoes Mens 10.5 White", "Custom label": "EB-004", "Available quantity": "1", "Format": "AUCTION", "Currency": "USD", "Start price": "9.99", "Current price": "31.00", "Bids": "4", "Condition": "New", "Listing site": "US"},
  {"Item number": "295812340015", "Title": "Bridgestone Tour B X Golf Balls 3 Dozen", "Custom label": "EB-006", "Available quantity": "0", "Format": "FIXED_PRICE", "Currency": "USD", "Start price": "99.00", "Current price": "99.00", "Condition": "New", "Listing site": "US"},
]);

// A generic export with made-up headers (stands in for any other tool).
write("generic.csv", ["Item Name", "Make", "Listing Price", "Qty", "Item Condition", "Notes", "Image 1", "Image 2", "Image 3", "Internal Code"], [
  {"Item Name": "Srixon ZX5 Mk II Irons 4-PW", "Make": "Srixon", "Listing Price": "$625.00", "Qty": "1", "Item Condition": "Very Good", "Notes": "Seven clubs.", "Image 1": "https://example-cdn.com/p/zx5-1.jpg", "Image 2": "https://example-cdn.com/p/zx5-2.jpg", "Internal Code": "A-17"},
  {"Item Name": "Bushnell Tour V6 Rangefinder", "Make": "Bushnell", "Listing Price": "1,199.00", "Qty": "2", "Item Condition": "Gently used", "Notes": "", "Image 1": "https://example-cdn.com/p/v6.jpg", "Image 3": "http://example-cdn.com/p/not-https.jpg", "Internal Code": "A-18"},
  {"Item Name": "", "Make": "Nike", "Listing Price": "20", "Qty": "1", "Internal Code": "A-19"},
]);
console.log("fixtures written");

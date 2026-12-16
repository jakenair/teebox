"use strict";
// 2026-12-09: Bay Golf eBay imports — "END THIS ON EBAY NOW" sale notice (email, push, in-app). Other sellers unchanged.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {ebaySource, ebaySeller, EBAY_SELLERS, BAYGOLF_SELLER} = require("../../lib/ebaySource");

const FN = path.resolve(__dirname, "../..");
const built = (n) => path.join(FN, "emails-build", "transactional", n + ".js");
async function html(name, ctx) {
  const {render} = require("@react-email/render");
  return render(require(built(name))(ctx));
}
const order = {id: "o1", itemCents: 2285, amountCents: 3285, sellerPayoutCents: 2091, platformFeeCents: 194};

test("ebaySource: only Bay Golf listings with a well-formed eBay item number", () => {
  assert.deepEqual(ebaySource({sellerId: BAYGOLF_SELLER, ebaySourceItemId: "318901649935"}),
      {itemId: "318901649935", url: "https://www.ebay.com/itm/318901649935"});
  assert.equal(ebaySource({sellerId: "someoneElse", ebaySourceItemId: "318901649935"}), null);
  assert.equal(ebaySource({sellerId: BAYGOLF_SELLER}), null, "Matt's own (non-imported) listings");
  assert.equal(ebaySource({sellerId: BAYGOLF_SELLER, ebaySourceItemId: "javascript:alert(1)"}), null);
  assert.equal(ebaySource(null), null);
});

test("Bay Golf seller email leads with END THIS ON EBAY NOW, the item number and the eBay link", async () => {
  const ebay = ebaySource({sellerId: BAYGOLF_SELLER, ebaySourceItemId: "318901649935"});
  const listing = {title: "PowerBilt EX100 TPS Hybrid-Style Pitching Wedge", sellerId: BAYGOLF_SELLER};
  const h = await html("OrderPlacedSellerEbay", {order, seller: {uid: BAYGOLF_SELLER}, listing, ebay});
  const i = h.indexOf("END THIS ON EBAY NOW");
  assert.ok(i > 0 && i < h.indexOf("You made a sale"), "banner comes before the normal sale content");
  assert.match(h, /318901649935/); assert.match(h, /href="https:\/\/www\.ebay\.com\/itm\/318901649935"/);
  assert.match(h, /\$20\.91/, "payout still shown");
  const T = require(built("OrderPlacedSellerEbay"));
  assert.equal(T.subject({listing, ebay}), "END THIS ON EBAY NOW: #318901649935 sold on TeeBox");
});

test("other sellers: still the unchanged OrderPlacedSeller template and trigger picks it", async () => {
  const listing = {title: "Ping G425 Driver", sellerId: "someoneElse"};
  const h = await html("OrderPlacedSeller", {order, seller: {uid: "someoneElse"}, listing});
  assert.doesNotMatch(h, /EBAY/i);
  const src = fs.readFileSync(path.join(FN, "emailTriggers.js"), "utf8");
  assert.match(src, /template: ebay \? "OrderPlacedSellerEbay" : "OrderPlacedSeller"/);
  const push = fs.readFileSync(path.join(FN, "pushTriggers.js"), "utf8");
  assert.match(push, /title: ebay \? `END THIS ON EBAY NOW: #\$\{ebay\.itemId\}` : `Your item sold for/);
});

test("2026-12-14: the one seller list covers both shops; nobody else, and no hand-made listing", () => {
  assert.deepEqual(EBAY_SELLERS.map((x) => x.key), ["baygolf", "gimmie609"]);
  for (const f of ["key", "uid", "name", "ledger", "staging"]) assert.equal(new Set(EBAY_SELLERS.map((x) => x[f])).size, EBAY_SELLERS.length, f + " is unique");
  const g = EBAY_SELLERS[1].uid;
  assert.deepEqual(ebaySource({sellerId: g, ebaySourceItemId: "880165359104"}), {itemId: "880165359104", url: "https://www.ebay.com/itm/880165359104"});
  assert.equal(ebaySource({sellerId: g}), null); assert.equal(ebaySeller("someoneElse"), null); assert.equal(ebaySeller(BAYGOLF_SELLER).name, "Bay Golf");
  // No other file keeps its own copy of a shop's uid or ledger.
  for (const f of ["baygolfGuard.js", "baygolfEbaySync.js", "lib/baygolfSync.js", "pushTriggers.js", "emailTriggers.js", "index.js"]) {
    const src = fs.readFileSync(path.join(FN, f), "utf8");
    for (const x of EBAY_SELLERS) assert.ok(!src.includes(x.uid) && !src.includes(x.ledger), `${f} hard-codes ${x.key}`);
  }
});

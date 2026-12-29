"use strict";
// Founder hard rule: Shopify sync never touches payments, payouts, refunds,
// transfers, the payment processor or orders (design 2.3: "None of these files
// may mention Stripe or orders"; section 5, the money function, is not built).
//
// Uses the SAME forbidden patterns as noMoneyIntegrations.test.js (read from
// that file, so the two can't drift) on EVERY file under lib/shopify/ plus
// shopifySync.js, so a new Shopify file is covered without editing a list.
// Owner's choice later: add these paths to noMoneyIntegrations.test.js FILES too.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync, readdirSync, existsSync} = require("node:fs");
const path = require("node:path");

const FN = path.join(__dirname, "..", "..");
const src = readFileSync(path.join(__dirname, "noMoneyIntegrations.test.js"), "utf8");
const block = src.match(/const FORBIDDEN = (\[[\s\S]*?\n\]);/);
assert.ok(block, "could not read FORBIDDEN from noMoneyIntegrations.test.js");
const FORBIDDEN = new Function(`return ${block[1]};`)();

const EXTRA = [
  [/collection\(\s*["']orders["']|doc\(\s*[`"']orders\//, "reads or writes orders"],
  [/require\(\s*["'][^"']*(stripe|paymentIntent|refund|payout)[^"']*["']\s*\)/i, "requires a money module"],
];
// Phases 2 to 4: listings are touched only by the sync (edits and ends through
// lib/listingEdit.js) and read by the sold hook (quantitySold only). Creates go
// through lib/listingCreateWithPhotos.js, never a direct write.
// stockCheck.js (2026-12-11, checkout's stock question) reads quantitySold only, like the sold hook.
const LISTING_FILES = ["lib/shopify/syncCore.js", "lib/shopify/soldSync.js", "lib/shopify/stockCheck.js"];
const LISTINGS_RE = /collection\(\s*["']listings["']|doc\(\s*[`"']listings\//;

const FILES = ["shopifySync.js", ...readdirSync(path.join(FN, "lib", "shopify")).filter((f) => f.endsWith(".js")).map((f) => `lib/shopify/${f}`)];

test("the Shopify file list is not empty and includes the entry point", () => {
  assert.ok(FILES.length >= 10, FILES.join(","));
  assert.ok(existsSync(path.join(FN, "shopifySync.js")));
  assert.ok(FORBIDDEN.length >= 8);
});

for (const f of FILES) {
  test(`no money code in ${f}`, () => {
    const code = readFileSync(path.join(FN, f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
    for (const [re, why] of [...FORBIDDEN, ...EXTRA]) assert.ok(!re.test(code), `${f} ${why} (${re})`);
    if (!LISTING_FILES.includes(f)) assert.ok(!LISTINGS_RE.test(code), `${f} touches listings directly`);
  });
}

// 2026-12-11 (founder): a CONFIRMED double sale refunds the TeeBox buyer
// automatically. That money code lives in doubleSaleRefund.js +
// lib/doubleSaleCore.js, outside every Shopify file (the scan above still
// covers all of lib/shopify/ and shopifySync.js), behind fixed limits.
test("the double-sale refund lives outside the Shopify files, behind the $500 and 3-a-day limits", () => {
  assert.equal(existsSync(path.join(FN, "lib", "shopify", "doubleSaleCore.js")), false);
  assert.equal(existsSync(path.join(FN, "doubleSaleRefund.js")), true);
  const core = require(path.join(FN, "lib/doubleSaleCore.js"));
  assert.equal(core.ORDER_CAP_CENTS, 50000);
  assert.equal(core.DAILY_CAP, 3);
  for (const f of FILES) {
    const code = readFileSync(path.join(FN, f), "utf8");
    assert.ok(!/doubleSaleCore|doubleSaleRefund/.test(code.replace(/\/\/.*$/gm, "")), `${f} reaches the refund code`);
  }
  // The refund code calls no Shopify API and never requires a Shopify file.
  for (const f of ["doubleSaleRefund.js", "lib/doubleSaleCore.js"]) {
    const code = readFileSync(path.join(FN, f), "utf8");
    assert.ok(!/require\(\s*["'][^"']*shopify[^"']*["']\s*\)/i.test(code), `${f} requires a Shopify file`);
  }
  // The only caller of the processor's refund in that path uses the seller button's own key.
  const code = readFileSync(path.join(FN, "lib/doubleSaleCore.js"), "utf8");
  assert.equal([...code.matchAll(/refunds\.create\(/g)].length, 1);
  assert.match(code, /idempotencyKey: `refund_\$\{orderId\}`/);
});

const PILOT = ["shopifyAuth", "shopifyWebhook", "shopifyGetStatus", "shopifyClaimConnection", "shopifyDisconnect", "shopifyStartImport",
  "shopifyListItems", "shopifySaveReview", "shopifySetItem", "shopifyPublishItems", "shopifyImportWorker", "shopifyPublishWorker",
  "shopifyEventWorker", "shopifyReconcile", "shopifyOnListingSold", "shopifyOnRestockRequest", "shopifyDoubleSaleAlert", "shopifyDoubleSaleWorker", "shopifyStockCheck",
  "shopifyRevokeWorker"];

test("functions/index.js exports the pilot's Shopify functions by name, on one line", () => {
  const index = readFileSync(path.join(FN, "index.js"), "utf8");
  const lines = index.split("\n").filter((l) => /shopifySync|shopify[A-Z]\w*/.test(l) && !/^\s*\/\//.test(l));
  assert.deepEqual(lines, ['{ const s = require("./shopifySync"); for (const k of [' + PILOT.map((n) => JSON.stringify(n)).join(", ") + ']) exports[k] = s[k]; }']);
  assert.ok(!/Object\.assign\(exports,\s*require\(\s*["']\.\/shopifySync["']\s*\)\)/.test(index), "never export the whole module");
});

test("index.js loads with the Shopify exports and nothing else from shopifySync", () => {
  const m = require(path.join(FN, "shopifySync.js"));
  assert.deepEqual(Object.keys(m).sort(), ["shopifyAuth", "shopifyClaimConnection", "shopifyDisconnect", "shopifyDoubleSaleAlert", "shopifyDoubleSaleWorker", "shopifyEventWorker",
    "shopifyGetStatus", "shopifyImportWorker", "shopifyListItems", "shopifyOnListingSold", "shopifyOnRestockRequest", "shopifyPublishItems", "shopifyPublishWorker", "shopifyReconcile",
    "shopifyRevokeWorker", "shopifySaveReview", "shopifySetItem", "shopifyStartImport", "shopifyStockCheck", "shopifyWebhook"]);
  const index = require(path.join(FN, "index.js"));
  assert.deepEqual(Object.keys(m).sort(), [...PILOT].sort(), "every Shopify function is in the pilot list");
  for (const k of PILOT) assert.equal(typeof index[k], "function", k);
});

test("the sold hook reads quantitySold only from the listing and never writes a listing", () => {
  const code = readFileSync(path.join(FN, "lib/shopify/soldSync.js"), "utf8").split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
  const listingReads = [...code.matchAll(/lsnap\.data\(\)\.(\w+)/g)].map((x) => x[1]);
  assert.deepEqual([...new Set(listingReads)], ["quantitySold"]);
  assert.ok(!/listings\/\$\{listingId\}`\)\.(set|update|delete)/.test(code));
  assert.ok(!/tx\.(set|update)\([^)]*listings/.test(code));
});

test("TeeBox writes to Shopify only a stock DECREASE (plus the bounded put-back after a refunded double sale), its own webhook subscriptions, and its own uninstall", () => {
  const api = readFileSync(path.join(FN, "lib/shopify/shopApi.js"), "utf8").split("\n").map((l) => l.replace(/^\s*\/\/.*$/, "")).join("\n");
  const mutations = [...api.matchAll(/mutation \w+[^{]*\{\s*(\w+)/g)].map((x) => x[1]).sort();
  assert.deepEqual(mutations, ["appUninstall", "inventoryAdjustQuantities", "webhookSubscriptionCreate", "webhookSubscriptionDelete"]);
  const {adjustInput} = require(path.join(FN, "lib/shopify/shopApi.js"));
  const i = adjustInput({inventoryItemGid: "gid://shopify/InventoryItem/1", locationGid: "gid://shopify/Location/2", units: 2, changeFrom: 5, listingId: "L"});
  assert.equal(i.changes[0].delta, -2);
  for (const bad of [0, -1, 1.5]) assert.throws(() => adjustInput({inventoryItemGid: "x", locationGid: "y", units: bad, changeFrom: 1, listingId: "L"}));
  // 2026-12-11: the one increase. Bounded, keyed once per incident, and called from one place only.
  const {restoreInput, restoreKey, MAX_RESTORE_UNITS} = require(path.join(FN, "lib/shopify/shopApi.js"));
  assert.equal(restoreInput({inventoryItemGid: "x", locationGid: "y", units: 1, changeFrom: -1, listingId: "L"}).changes[0].delta, 1);
  for (const bad of [0, -1, 1.5, MAX_RESTORE_UNITS + 1]) assert.throws(() => restoreInput({inventoryItemGid: "x", locationGid: "y", units: bad, changeFrom: 0, listingId: "L"}));
  assert.equal(restoreKey("L_1"), "teebox-undo-L_1");
  const callers = FILES.filter((f) => f !== "lib/shopify/shopApi.js" && /restoreStock\(/.test(readFileSync(path.join(FN, f), "utf8")));
  assert.deepEqual(callers, ["lib/shopify/doubleSaleConfirm.js"]);
  for (const f of FILES) {
    const code = readFileSync(path.join(FN, f), "utf8");
    if (f !== "lib/shopify/shopApi.js") assert.ok(!/\bmutation\s+\w+\s*[({]/.test(code), `${f} has a GraphQL mutation`);
  }
});

// 2026-12-05: the double-sale ALERT reads orders to name the TeeBox order in
// the email. It must never write one, never touch the payment processor, and
// never refund (the refund is lib/doubleSaleCore.js; this file only reports it).
test("the double-sale alert reads orders only, and has no money code", () => {
  const code = readFileSync(path.join(FN, "lib/doubleSaleAlert.js"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
  for (const [re, why] of FORBIDDEN) assert.ok(!re.test(code), `doubleSaleAlert ${why} (${re})`);
  const touches = [...code.matchAll(/collection\(\s*["']orders["']\s*\)([^;]*)/g)].map((x) => x[1]);
  assert.equal(touches.length, 1);
  assert.match(touches[0], /^\.where\("listingId", "==", listingId\)\.get\(\)$/);
  assert.ok(!/doc\(\s*[`"']orders/.test(code), "no order document is addressed");
  assert.ok(!/refund\w*\s*\(/i.test(code), "no refund call");
});

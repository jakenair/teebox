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
  // Phase 1 never creates, edits or ends a listing. Relax this line when phase 2 lands.
  [/collection\(\s*["']listings["']|doc\(\s*[`"']listings\//, "touches listings (phase 1)"],
];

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
  });
}

test("no double-sale refund function exists (design section 5 is not approved)", () => {
  assert.equal(existsSync(path.join(FN, "shopifyDoubleSale.js")), false);
  assert.equal(existsSync(path.join(FN, "lib", "doubleSaleCore.js")), false);
});

test("functions/index.js does not load Shopify sync yet", () => {
  const index = readFileSync(path.join(FN, "index.js"), "utf8");
  assert.ok(!/require\(\s*["']\.\/shopifySync["']\s*\)/.test(index), "shopifySync is exported; check the flag and the SHOPIFY_TOKEN_KEY secret first");
});

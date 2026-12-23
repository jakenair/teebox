"use strict";
// 2026-12-23: a seller who paid for Pro got "TeeBox: ProWelcome (JSX stub...)".
// The loader pointed at the .jsx sources, which Node can't require.
// Needs the compiled templates: npm run build:emails.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {render} = require("@react-email/render");

const FN = path.resolve(__dirname, "../..");
const DIR = path.join(FN, "emails-build/subscription");
if (!fs.existsSync(DIR)) execFileSync("npm", ["run", "build:emails"], {cwd: FN, stdio: "ignore"});

const NAMES = fs.readdirSync(path.join(FN, "emails/subscription")).map((f) => f.replace(/\.jsx$/, ""));
const ctx = {user: {uid: "u1", firstName: "Mike"}, renewal: {renewsOnLabel: "January 22", amountLabel: "$19.99"},
  subscription: {endsOnLabel: "January 22"}};

test("the lifecycle module loads compiled templates and has no placeholder", () => {
  const src = fs.readFileSync(path.join(FN, "subscriptionLifecycle.js"), "utf8");
  assert.match(src, /require\(`\.\/emails-build\/subscription\//);
  assert.doesNotMatch(src, /JSX stub/);
});

for (const name of NAMES) {
  test(`${name} renders with a real subject and links that exist`, async () => {
    const T = require(path.join(DIR, name));
    const html = await render(T(ctx));
    assert.ok(html.length > 1500);
    assert.ok(T.subject(ctx).length > 5);
    assert.doesNotMatch(html, /tab=billing|\/shop\/dashboard|JSX stub/);
    assert.match(html, /\?view=shop/);
  });
}

test("ProWelcome states the real fee and no perks that don't exist", async () => {
  const html = await render(require(path.join(DIR, "ProWelcome"))(ctx));
  const {PLATFORM_FEE_PERCENT_PRO, PLATFORM_FEE_PERCENT} = require("../../lib/fees");
  assert.ok(html.includes(`${PLATFORM_FEE_PERCENT_PRO * 100}% seller fee instead of ${PLATFORM_FEE_PERCENT * 100}%`));
  assert.doesNotMatch(html, /50 active|Priority placement|15 minutes/);
});

test("lofts: a 13.5 mini driver, a 24 fairway and a 31 hybrid can be listed; 99 can't", () => {
  const S = require("../../lib/listingSchema");
  const run = (category, loft) => S.validateListingInput({title: "TaylorMade BRNR Mini", brand: "TaylorMade", category,
    condition: "Good", price: "200", specs: {model: "BRNR", loft, flex: "S", dexterity: "RH"}, photoCount: 2});
  const loftErr = (r) => JSON.stringify(r).includes("spec:loft");
  for (const [c, l] of [["driver", "13.5"], ["driver", "11.5"], ["fairway", "24"], ["hybrid", "31"]]) assert.equal(loftErr(run(c, l)), false, `${c} ${l}`);
  assert.equal(loftErr(run("driver", "99")), true);
});

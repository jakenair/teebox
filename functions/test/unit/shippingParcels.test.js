// Club boxes, protection, shipping config and the label delta (2026-11-21).
const {test} = require("node:test");
const assert = require("node:assert/strict");
const SP = require("../../lib/shippingParcels");

test("club boxes: three sizes, all 48in long, sent with dims + weight", () => {
  assert.deepEqual(SP.CLUB_BOX_KEYS, ["single", "partial", "full"]);
  for (const k of SP.CLUB_BOX_KEYS) {
    const p = SP.parcelForKey("clubs:" + k);
    assert.equal(p.length, "48");
    for (const f of ["length", "width", "height", "weight"]) assert.ok(Number(p[f]) > 0, `${k}.${f}`);
    assert.equal(p.distance_unit, "in");
    assert.equal(p.mass_unit, "lb");
  }
  assert.deepEqual(SP.parcelForKey("clubs:single"), {length: "48", width: "8", height: "8", weight: "7", distance_unit: "in", mass_unit: "lb"});
  assert.equal(SP.parcelForKey("clubs:partial").weight, "12");
  assert.equal(SP.parcelForKey("clubs:full").weight, "22");
  assert.equal(SP.parcelForKey("clubs:bogus"), null);
  assert.equal(SP.parcelForKey("bags").length, "38");
});

test("every category resolves to a parcel with all four numbers", () => {
  for (const cat of ["clubs", "bags", "shoes", "apparel", "accessories", "headcovers", "balls", "shafts", ""]) {
    const {key, parcel} = SP.parcelForListing({cat});
    for (const f of ["length", "width", "height", "weight"]) assert.ok(Number(parcel[f]) > 0, `${cat}:${key}.${f}`);
  }
  assert.equal(SP.parcelForListing({cat: "clubs"}).key, "clubs:single");
  assert.equal(SP.parcelForListing({cat: "Bags"}).key, "bags");
  assert.equal(SP.parcelForListing({cat: "shafts"}).key, "shafts", "a bare shaft ships in its own 48 x 6 x 6 box (2026-12-21)");
  assert.equal(SP.describeParcel(SP.parcelForKey("shafts")), "48 × 6 × 6 in, up to 2 lb");
  assert.equal(require("../../shippoIntegration")._internal.flatShippingCentsFor({cat: "shafts"}), 1200);
});

test("classifier: seller pick wins", () => {
  assert.equal(SP.classifyClubBox({specs: {shipBox: "full"}, title: "Scotty Cameron putter"}).box, "full");
  assert.equal(SP.classifyClubBox({specs: {shipBox: "nope"}, title: "Scotty Cameron putter"}).box, "single");
});

test("classifier: iron set counted from setFrom/setTo", () => {
  const c = (from, to) => SP.classifyClubBox({specCategory: "iron-set", specs: {setFrom: from, setTo: to}});
  assert.equal(c("4", "PW").box, "partial"); // 7 clubs
  assert.equal(c("5", "PW").box, "partial");
  assert.equal(c("3", "PW").box, "full"); // 8
  assert.equal(c("4", "GW").box, "full"); // 8
  assert.equal(c("7", "9").box, "single"); // 3
  assert.equal(SP.ironRangeCount("4", "PW"), 7);
  assert.equal(SP.ironRangeCount("9", "4"), null);
});

test("classifier: title/description", () => {
  const t = (title, extra = {}) => SP.classifyClubBox({title, ...extra});
  assert.equal(t("Mizuno JPX 923 Hot Metal 5-PW").box, "partial");
  assert.equal(t("Ping G430 irons 4 thru GW").box, "full");
  assert.equal(t("Full set, 14 clubs + bag").box, "full");
  assert.equal(t("Complete set Callaway Strata").box, "full");
  assert.equal(t("Titleist 3 piece wedge bundle").box, "single");
  const irons = t("Callaway Steelhead XR Irons");
  assert.equal(irons.box, "partial");
  assert.equal(irons.confident, false, "set without a count goes on the review list");
  const fw = t("Cobra Fairway 16°", {specCategory: "fairway", desc: "hosel set to 16"});
  assert.equal(fw.box, "single");
  assert.equal(fw.confident, true);
  assert.equal(t("TaylorMade Qi10 Driver").box, "single");
  assert.equal(t("TaylorMade Qi10 Driver").source, "default");
  assert.equal(t("Vokey wedge set", {desc: "52 56 60"}).box, "single");
});

test("protection: only over the threshold, ceil of the rate, insured at item price", () => {
  const cfg = SP.cleanConfig({});
  assert.deepEqual(SP.protectionFor(10000, cfg), {protectionCents: 0, insuredCents: 0}, "exactly $100 is not over");
  assert.deepEqual(SP.protectionFor(10001, cfg), {protectionCents: 126, insuredCents: 10001});
  assert.deepEqual(SP.protectionFor(40000, cfg), {protectionCents: 500, insuredCents: 40000});
  assert.deepEqual(SP.protectionFor(40000, {...cfg, protectionFixedCents: 100}), {protectionCents: 600, insuredCents: 40000});
  assert.deepEqual(SP.protectionFor(40000, {...cfg, protectionEnabled: false}), {protectionCents: 0, insuredCents: 0});
  assert.deepEqual(SP.protectionFor(5000, {...cfg, protectionThresholdCents: 2500}), {protectionCents: 63, insuredCents: 5000});
  assert.deepEqual(SP.shippoInsurance(40000), {amount: "400.00", currency: "USD", content: "Golf equipment"});
  assert.equal(SP.shippoInsurance(0), null);
});

test("config: defaults, clean overrides, junk ignored", () => {
  const d = SP.cleanConfig(null);
  assert.equal(d.protectionThresholdCents, 10000);
  assert.equal(d.protectionRateBps, 125);
  assert.equal(d.labelDeltaAlertCents, 500);
  assert.equal(d.opsEmail, "jakenair@teeboxmarket.com");
  const c = SP.cleanConfig({protectionRateBps: 150, protectionThresholdCents: 20000, protectionEnabled: false,
    labelDeltaAlertCents: "9", opsEmail: "not an email", protectionFixedCents: 99999});
  assert.equal(c.protectionRateBps, 150);
  assert.equal(c.protectionThresholdCents, 20000);
  assert.equal(c.protectionEnabled, false);
  assert.equal(c.labelDeltaAlertCents, 500, "string ignored");
  assert.equal(c.opsEmail, "jakenair@teeboxmarket.com");
  assert.equal(c.protectionFixedCents, 0, "over cap ignored");
  assert.equal(SP.cleanConfig({protectionRateBps: 5000}).protectionRateBps, 125, "rate capped at 10%");
});

test("config: read once per minute from config/shipping", async () => {
  SP._resetConfigCache();
  let reads = 0;
  const db = {doc: (p) => ({get: async () => { reads++; assert.equal(p, "config/shipping"); return {exists: true, data: () => ({protectionRateBps: 200})}; }})};
  assert.equal((await SP.getShippingConfig(db, 1000)).protectionRateBps, 200);
  await SP.getShippingConfig(db, 30000);
  assert.equal(reads, 1);
  await SP.getShippingConfig(db, 70000);
  assert.equal(reads, 2);
  SP._resetConfigCache();
  const broken = {doc: () => ({get: async () => { throw new Error("down"); }})};
  assert.equal((await SP.getShippingConfig(broken, 1)).protectionRateBps, 125, "read failure falls back to defaults");
  SP._resetConfigCache();
});

test("names + descriptions", () => {
  assert.equal(SP.boxName("clubs:partial"), "Partial set / 4-7 clubs");
  assert.equal(SP.boxName("bags"), "Bag box");
  assert.equal(SP.describeParcel(SP.parcelForKey("clubs:full")), "48 × 14 × 10 in, up to 22 lb");
});

test("client box table matches the server", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "..", "..", "js", "app-auth.js"), "utf8");
  assert.match(src, /single:\s*\{[^}]*48 × 6 × 6 in for one club, 48 × 8 × 8 in for 2-3/);
  for (const k of ["partial48", "full"]) {
    const want = SP.describeParcel(SP.parcelForKey("clubs:" + k));
    const re = new RegExp(`${k.replace("48", "")}:\\s*\\{[^}]*dims: '${want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'`);
    assert.ok(re.test(src), `js/app-auth.js SHIP_BOXES.${k} should say "${want}"`);
  }
  const main = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "..", "..", "js", "app-main.js"), "utf8");
  for (const [k, p] of Object.entries(SP.CATEGORY_PARCELS)) {
    assert.ok(main.includes(`${k}: { name:`) && main.includes(SP.describeParcel(p)), `js/app-main.js SHIP_PARCEL_HINTS.${k}`);
  }
});

// ── shippoIntegration helpers ─────────────────────────────────────────
const SI = require("../../shippoIntegration")._internal;

test("withProtection adds protection to the shipping line and keeps the split", () => {
  const q = SI.withProtection({shippingCents: 2754, method: "live", parcelKey: "clubs:single"}, 40000, SP.cleanConfig({}));
  assert.equal(q.carrierCents, 2754);
  assert.equal(q.protectionCents, 500);
  assert.equal(q.insuredCents, 40000);
  assert.equal(q.shippingCents, 3254);
  assert.deepEqual(SI.shippingMetadata(q), {shippingCents: "3254", shippingCarrierCents: "2754",
    shippingProtectionCents: "500", insuredValueCents: "40000", shippingParcelKey: "clubs:single"});
  const cheap = SI.withProtection({shippingCents: 1400, method: "flat", parcelKey: "shoes"}, 9000, SP.cleanConfig({}));
  assert.equal(cheap.shippingCents, 1400);
  assert.equal(cheap.protectionCents, 0);
});

test("flat categories get protection too; live categories return null", async () => {
  SP._resetConfigCache();
  const db = {doc: () => ({get: async () => ({exists: false})})};
  const shoes = await SI.flatQuoteForListing(db, {cat: "shoes"}, 18000);
  assert.equal(shoes.carrierCents, 1400);
  assert.equal(shoes.protectionCents, 225);
  assert.equal(shoes.shippingCents, 1625);
  assert.equal(shoes.parcelKey, "shoes");
  assert.equal(await SI.flatQuoteForListing(db, {cat: "other"}, 18000), null);
  SP._resetConfigCache();
});

test("2026-12-21 flat club and bag prices, by box", async () => {
  const F = (l) => SI.flatShippingCentsFor(l);
  assert.equal(F({cat: "clubs", specCategory: "putter", title: "Scotty Cameron Newport 2", specs: {headStyle: "blade"}}), 1400);
  assert.equal(F({cat: "clubs", specCategory: "putter", title: "Odyssey 2-Ball", specs: {headStyle: "Mallet"}}), 1600, "mallet putter ships in the wood box");
  assert.equal(F({cat: "clubs", specCategory: "putter", title: "L.A.B DF2.1 Putter"}), 1600, "no head style: wood box");
  assert.equal(F({cat: "clubs", specCategory: "putter", title: "Ping Anser 2", specs: {headStyle: "Mid-mallet"}}), 1400);
  assert.equal(F({cat: "clubs", specCategory: "single-iron", title: "Titleist T100 7 iron"}), 1400, "no length listed: the 48 inch club box");
  assert.equal(F({cat: "clubs", specCategory: "wedge", title: "Vokey SM9 56"}), 1400);
  assert.equal(F({cat: "clubs", specCategory: "wedge", title: "Vokey SM9 56", specs: {length: '35"'}}), 1300, "35 inches: the 42 inch club box, unchanged");
  assert.equal(F({cat: "clubs", specCategory: "driver", title: "TaylorMade Qi10 driver"}), 1600);
  assert.equal(F({cat: "clubs", specCategory: "fairway", title: "Ping G430 3 wood"}), 1600);
  assert.equal(F({cat: "clubs", specCategory: "hybrid", title: "Callaway Apex hybrid"}), 1600);
  // 2026-12-24 night: sets and bags are priced from the address again; the old flat price is the minimum.
  const M = (l) => SI.flatMinimumCentsFor(l);
  for (const [l, min, why] of [[{cat: "clubs", specCategory: "wedge", title: "Vokey wedges 52/56/60"}, 1500, "2-3 club bundle"],
    [{cat: "clubs", specCategory: "iron-set", specs: {setFrom: "5", setTo: "PW"}}, 1500, "6 irons = partial"],
    [{cat: "clubs", specCategory: "iron-set", specs: {setFrom: "3", setTo: "LW"}}, 2500, "11 irons = full"],
    [{cat: "clubs", title: "Complete set with bag"}, 2500, "complete set"], [{cat: "bags", title: "Ping Hoofer"}, 3500, "bag"]]) {
    assert.equal(F(l), null, why + ": no flat price");
    assert.equal(M(l), min, why + ": minimum");
  }
  assert.equal(M({cat: "clubs", specCategory: "driver", title: "Qi10"}), 1600, "a flat box's minimum is its flat price");
  assert.equal(F({cat: "shoes"}), 1400, "old flat tiers unchanged");
  assert.equal(F({cat: "other"}), null);
  SP._resetConfigCache();
  const db = {doc: () => ({get: async () => ({exists: false})})};
  const q = await SI.flatQuoteForListing(db, {cat: "clubs", specCategory: "driver", title: "Qi10"}, 30000);
  assert.equal(q.method, "flat");
  assert.equal(q.carrierCents, 1600);
  assert.equal(q.protectionCents, 375, "protection still added over $100");
  assert.equal(q.shippingCents, 1975);
  assert.equal(q.parcelKey, "clubs:wood48", "the label still uses the real box");
  const cheap = await SI.carrierQuoteForListing(db, {cat: "clubs", specCategory: "putter", title: "Anser", specs: {headStyle: "Blade"}, sellerId: "x"}, null);
  assert.equal(cheap.shippingCents, 1400, "no seller address or carrier call needed");
  SP._resetConfigCache();
});

test("listingItemCents", () => {
  assert.equal(SI.listingItemCents({ask: 129.99}, 2), 25998);
  assert.equal(SI.listingItemCents({ask: 50}, "x"), 5000);
  assert.equal(SI.listingItemCents({ask: 50}, 500), 495000);
  assert.equal(SI.listingItemCents({}, 1), 0);
});

test("label delta: quoted = shipping line, actual = label (incl. insurance)", () => {
  const d = SI.labelDeltaDoc({orderId: "pi_1", env: "test", carrier: "UPS", parcelKey: "clubs:full",
    order: {shippingCents: 3254, shippingCarrierCents: 2754, shippingProtectionCents: 500, sellerId: "s", listingId: "l", shippingMethod: "live"},
    rate: {amount: "40.10", servicelevel: {token: "ups_ground"}}});
  assert.equal(d.quotedCents, 3254);
  assert.equal(d.actualCents, 4010);
  assert.equal(d.deltaCents, 756);
  assert.equal(d.protectionCents, 500);
  assert.equal(d.service, "ups_ground");
  assert.equal(d.overageCents, 756);
  assert.equal(d.flatCents, null, "live order");
  const flat = SI.labelDeltaDoc({orderId: "pi_3", env: "live", parcelKey: "clubs:wood48",
    order: {shippingCents: 1000, shippingCarrierCents: 1000, shippingMethod: "flat"}, rate: {amount: "14.43"}});
  assert.equal(flat.flatCents, 1000);
  assert.equal(flat.overageCents, 443);
  const under = SI.labelDeltaDoc({orderId: "pi_4", env: "live",
    order: {shippingCents: 900, shippingCarrierCents: 900, shippingMethod: "flat"}, rate: {amount: "6.32"}});
  assert.equal(under.overageCents, 0);
  assert.equal(under.deltaCents, -268);
  const legacy = SI.labelDeltaDoc({orderId: "pi_2", env: "live", order: {}, rate: {amount: "9.00"}});
  assert.equal(legacy.quotedCents, 0);
  assert.equal(legacy.quotedCarrierCents, null);
  assert.equal(legacy.shippingMethod, "legacy");
});

test("quoteShippingCents sends the box dims + weight for the listing", async () => {
  const realFetch = global.fetch;
  let sent = null;
  global.fetch = async (url, init) => {
    sent = JSON.parse(init.body);
    return {ok: true, status: 201, json: async () => ({rates: [
      {provider: "UPS", amount: "34.10", servicelevel: {token: "ups_ground", name: "Ground"}, estimated_days: 5, object_id: "r1"},
      {provider: "USPS", amount: "80.61", servicelevel: {token: "usps_ground_advantage", name: "Ground Advantage"}, object_id: "r2"},
    ]})};
  };
  try {
    // Only a box with no flat price is rated live now (2026-12-21).
    const q = await SI.quoteShippingCents("shippo_test_x", {cat: "other"}, {}, {});
    assert.deepEqual(sent.parcels, [SP.parcelForKey("default")]);
    assert.equal(q.cents, 3410);
    assert.equal(q.parcelKey, "default");
    const club = await SI.quoteShippingCents("k", {cat: "clubs", specs: {shipBox: "partial"}}, {}, {});
    assert.equal(club.method, "live", "partial sets are rated from the address again (2026-12-24)");
    assert.equal(club.cents, 3410);
    assert.equal(club.parcelKey, "clubs:partial48");
    const forced = await SI.quoteShippingCents("k", {cat: "apparel"}, {}, {}, null, true);
    assert.equal(forced.method, "live", "a flat box can be rated live (AK/HI/PR/military)");
    assert.equal(q.estimatedDays, 5);
    const flat = await SI.quoteShippingCents("k", {cat: "apparel"}, {}, {});
    assert.equal(flat.method, "flat");
    assert.equal(flat.parcelKey, "apparel");
  } finally {
    global.fetch = realFetch;
  }
});

test("carrier allow-list: quote and label use the same purchasable carriers", () => {
  const rates = [{provider: "UPS", amount: "27.54"}, {provider: "USPS", amount: "63.89"}];
  assert.equal(SP.filterCarriers(rates, SP.cleanConfig({})).length, 2, "empty = all");
  assert.deepEqual(SP.filterCarriers(rates, SP.cleanConfig({carriers: ["usps"]})).map((r) => r.provider), ["USPS"]);
  assert.deepEqual(SP.cleanConfig({carriers: ["USPS", 7, "<script>"]}).carriers, ["USPS"]);
  assert.equal(SI.pickRate(SP.filterCarriers(rates.map((r, i) => ({...r, object_id: "r" + i, servicelevel: {token: r.provider.toLowerCase() + "_ground", name: "Ground"}})), SP.cleanConfig({carriers: ["USPS"]})), 7).provider, "USPS");
});

// ── One club, its own box (2026-12-17) ──────────────────────────────────
test("one club gets a box its own shape; bundles keep the old one", () => {
  const k = (specCategory, title, specs = {}) => SP.parcelForListing({cat: "clubs", specCategory, title, specs: {shipBox: "single", ...specs}}).key;
  assert.equal(k("single-iron", "Northwestern J.C. Snead Touring Pro 3 Iron – Junior, Steel, RH 35.5\""), "clubs:iron42");
  assert.equal(k("single-iron", "Ping Eye 2 1 Iron 40\""), "clubs:iron48", "40in club does not go in a 42in box");
  assert.equal(k("wedge", "Ping s259 54° 10 Bounce"), "clubs:iron48", "length unknown: the long box");
  assert.equal(k("putter", "Ping B60", {headStyle: "Mid-mallet", length: "34\""}), "clubs:iron42");
  assert.equal(k("putter", "Spider Tour", {headStyle: "Mallet", length: "34\""}), "clubs:wood48", "a mallet head is wider than 4in");
  assert.equal(k("putter", "Mystery putter"), "clubs:wood48");
  assert.equal(k("driver", "Qi10 9* 45.75 inches"), "clubs:wood48");
  assert.equal(k("fairway", "Nike SQ 5 Wood – Tiger Woods 42\""), "clubs:wood48");
  assert.equal(k("hybrid", "Halo XL 3 Hybrid"), "clubs:wood48");
  assert.equal(k("putter", "Big Sur 49\" Putter", {headStyle: "Blade"}), "clubs:single", "too long for a 48in box");
  assert.equal(k("wedge", "Vokey Wedge Set 52 56 60"), "clubs:single");
  assert.equal(k("wedge", "Vokey 52/56 wedges"), "clubs:single");
  assert.equal(k("single-iron", "2 irons, 5 and 7"), "clubs:single");
  assert.equal(SP.parcelForListing({cat: "clubs", specCategory: "driver", specs: {shipBox: "full"}}).key, "clubs:full", "seller's bigger pick wins");
  assert.deepEqual(SP.parcelForKey("clubs:iron48"), {length: "48", width: "4", height: "4", weight: "3", distance_unit: "in", mass_unit: "lb"});
});

test("label = quote: every key a quote can store gives back the same box", () => {
  const samples = [["single-iron", "7 iron 37\""], ["wedge", "56 wedge"], ["driver", "Driver"], ["wedge", "Wedge set"]].map(([specCategory, title]) => ({cat: "clubs", specCategory, title}));
  for (const l of [...samples, {cat: "clubs", specCategory: "iron-set", specs: {setFrom: "5", setTo: "PW"}}, {cat: "bags"}, {cat: "shoes"}, {cat: "apparel"}, {cat: "balls"}, {cat: "headcovers"}, {cat: "accessories"}, {cat: "x"}]) {
    const q = SP.parcelForListing(l);
    assert.deepEqual(SP.parcelForKey(q.key), q.parcel, q.key);
    assert.match(SP.maxBoxLine(q.parcel), /^Ship in a box no bigger than /);
    assert.ok(SP.boxName(q.key));
  }
  assert.equal(SP.maxBoxLine(SP.parcelForKey("clubs:iron48")), "Ship in a box no bigger than 48 × 4 × 4 in, 3 lb or less packed.");
});

test("partial sets: new box for new quotes, old orders keep theirs", () => {
  assert.equal(SP.parcelForListing({cat: "clubs", specs: {shipBox: "partial"}}).key, "clubs:partial48");
  assert.equal(SP.maxBoxLine(SP.parcelForKey("clubs:partial48")), "Ship in a box no bigger than 48 × 8 × 6 in, 9 lb or less packed.");
  assert.deepEqual([SP.parcelForKey("clubs:partial").width, SP.parcelForKey("clubs:partial").weight], ["10", "12"]);
  assert.equal(SP.boxName("clubs:partial48"), SP.boxName("clubs:partial"));
});

test("over $18 for one club is flagged, sets and bags are not", () => {
  assert.equal(SP.isHighSingleQuote("clubs:iron42", 1801), true);
  assert.equal(SP.isHighSingleQuote("clubs:iron42", 1800), false);
  assert.equal(SP.isHighSingleQuote("clubs:single", 2910), true);
  assert.equal(SP.isHighSingleQuote("clubs:partial", 4200), false);
  assert.equal(SP.isHighSingleQuote("clubs:partial48", 2400), false);
  assert.equal(SP.isHighSingleQuote("bags", 5800), false);
});

test("Sold tab box sizes match the server", () => {
  const {TBShip} = (() => { const w = {}; const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "..", "..", "js", "ship-info.js"), "utf8");
    new Function("window", src)(w); return w; })();
  for (const [key, b] of Object.entries(TBShip.BOXES)) {
    assert.equal(TBShip.maxBoxLine(key), SP.maxBoxLine(SP.parcelForKey(key)), key);
    assert.equal(b.length, 4);
  }
  for (const key of [...Object.keys(SP.SLIM_BOXES).map((x) => "clubs:" + x), ...SP.CLUB_BOX_KEYS.map((x) => "clubs:" + x), ...Object.keys(SP.CATEGORY_PARCELS)]) assert.ok(TBShip.BOXES[key], key);
});

test("checkout hands over every field the box choice reads", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "..", "index.js"), "utf8");
  const at = src.indexOf("shipListing: {id: listingId"); assert.ok(at > 0);
  const block = src.slice(at, src.indexOf("},\n        };", at));
  const read = new Set(); const l = {cat: "clubs", specCategory: "wedge", title: "Wedge", desc: "35 in", specs: {}};
  SP.parcelForListing(new Proxy(l, {get: (o, k) => { if (typeof k === "string") read.add(k); return o[k]; }}));
  for (const k of read) assert.match(block, new RegExp(`\\b${k}:`), k);
});

test("2026-12-24 label record carries what TeeBox nets on the order", () => {
  const SI = require("../../shippoIntegration")._internal;
  const lost = SI.labelDeltaDoc({orderId: "pi_x", env: "live", rate: {amount: "12.73"},
    order: {itemCents: 3495, platformFeeCents: 297, shippingCents: 1000, shippingCarrierCents: 1000, shippingMethod: "flat"}});
  assert.equal(lost.netCents, -141); // 297 + 1000 - 1273 - 5 - (130 + 30)
  const ok = SI.labelDeltaDoc({orderId: "pi_y", env: "live", rate: {amount: "7.50"},
    order: {itemCents: 3495, platformFeeCents: 297, shippingCents: 1000, shippingMethod: "flat"}});
  assert.ok(ok.netCents > 0);
  assert.equal(SI.labelDeltaDoc({orderId: "pi_z", env: "live", rate: {amount: "7.50"}, order: {}}).netCents, null);
});

// ─── 2026-12-24 night: one rule prices every address-priced order ───────────
function shipDb({tier = "free", shipFrom = true} = {}) {
  const users = {s1: {tier, ...(shipFrom ? {shippingFrom: {name: "Shop", street1: "1 Main St", city: "Tampa", state: "FL", zip: "33601", country: "US"}} : {})}};
  const flags = [];
  return {flags, doc: () => ({get: async () => ({exists: false})}),
    collection: (c) => ({doc: (id) => ({get: async () => ({exists: !!users[id], data: () => users[id]}),
      create: async (d) => { flags.push({c, id, ...d}); }})})};
}
const withRates = async (amount, fn) => {
  const realFetch = global.fetch; const key = process.env.SHIPPO_API_KEY; process.env.SHIPPO_API_KEY = "shippo_test_key";
  global.fetch = async () => (amount == null ? {ok: false, status: 500, json: async () => ({})} :
    {ok: true, status: 201, json: async () => ({rates: [{provider: "UPS", amount: String(amount), servicelevel: {token: "ups_ground", name: "Ground"}, estimated_days: 4, object_id: "r1"}]})});
  try { return await fn(); } finally { global.fetch = realFetch; if (key === undefined) delete process.env.SHIPPO_API_KEY; else process.env.SHIPPO_API_KEY = key; SP._resetConfigCache(); }
};
const NY = {name: "B", street1: "5 Ave", city: "New York", state: "NY", zip: "10001", country: "US"};
const FULL = {id: "L1", cat: "clubs", title: "Complete set with bag", sellerId: "s1"};
const SPR = require("../../lib/shippingPrice");
const FEES = require("../../lib/fees");

test("sets: far address is priced by the no-loss rule and nets at least $1", async () => {
  await withRates("52.40", async () => {
    const q = await SI.quoteForListing(shipDb(), FULL, NY, 5000);
    assert.equal(q.method, "live"); assert.equal(q.priceBasis, "cost"); assert.equal(q.labelQuoteCents, 5240);
    const fee = FEES.computeFees(5000, "free").platformFeeCents;
    assert.equal(q.shippingCents, SPR.costPlusCents({labelCents: 5240, itemCents: 5000, feeCents: fee}));
    assert.equal(q.shippingCents % 50, 0, "rounded up to the next $0.50");
    assert.ok(SPR.netCents({itemCents: 5000, shippingCents: q.shippingCents, feeCents: fee, labelCents: 5240}) >= 100);
    assert.equal(q.carrierCents + q.protectionCents, q.shippingCents);
  });
});

test("sets: a cheap label never goes under the old flat price", async () => {
  await withRates("9.10", async () => {
    const q = await SI.quoteForListing(shipDb(), FULL, NY, 5000);
    assert.equal(q.priceBasis, "flat"); assert.equal(q.shippingCents, 2500);
    const bag = await SI.quoteForListing(shipDb(), {id: "B1", cat: "bags", title: "Ping Hoofer", sellerId: "s1"}, NY, 30000);
    assert.equal(bag.shippingCents, 3500 + 375, "bag minimum + protection"); assert.equal(bag.protectionCents, 375);
  });
});

test("sets: Pro pays a lower fee, so the buyer's shipping covers more; an open checkout uses its own fee", async () => {
  await withRates("40.00", async () => {
    const std = await SI.quoteForListing(shipDb(), FULL, NY, 20000);
    const pro = await SI.quoteForListing(shipDb({tier: "pro"}), FULL, NY, 20000);
    assert.ok(pro.shippingCents >= std.shippingCents);
    for (const [q, tier] of [[std, "free"], [pro, "pro"]]) {
      assert.ok(SPR.netCents({itemCents: 20000, shippingCents: q.shippingCents, feeCents: FEES.computeFees(20000, tier).platformFeeCents,
        labelCents: 4000, protectionCostCents: q.protectionCents}) >= 100, tier);
    }
    const held = await SI.quoteForListing(shipDb(), FULL, NY, 20000, {feeCents: 0});
    assert.ok(held.shippingCents > std.shippingCents, "fee passed in by the open checkout is the one used");
  });
});

test("no rate: sets use the safe high price and log it, never a refusal or a low guess", async () => {
  await withRates(null, async () => {
    const db = shipDb();
    const q = await SI.quoteForListing(db, FULL, NY, 5000);
    assert.equal(q.noRate, true); assert.equal(q.labelQuoteCents, SPR.safeHighLabelCents("clubs:full"));
    assert.ok(q.shippingCents >= 7500);
    assert.equal(db.flags.length, 1); assert.equal(db.flags[0].reason, "no_rate_safe_high");
  });
});

test("flat boxes: lower 48 stays flat with no carrier call; AK/HI/PR/military use the rule", async () => {
  const wedge = {id: "W1", cat: "clubs", specCategory: "wedge", title: "Vokey SM9 56", sellerId: "s1"};
  let called = 0; const realFetch = global.fetch; global.fetch = async () => { called++; throw new Error("no call expected"); };
  try {
    const q = await SI.quoteForListing(shipDb(), wedge, NY, 5000);
    assert.equal(q.method, "flat"); assert.equal(q.shippingCents, 1400); assert.equal(called, 0);
  } finally { global.fetch = realFetch; SP._resetConfigCache(); }
  await withRates("31.75", async () => {
    const ak = await SI.quoteForListing(shipDb(), wedge, {...NY, city: "Anchorage", state: "AK", zip: "99501"}, 5000);
    assert.equal(ak.method, "live"); assert.ok(ak.shippingCents > 3175);
    const noFrom = await SI.quoteForListing(shipDb({shipFrom: false}), wedge, {...NY, city: "APO", state: "AE", zip: "09012"}, 5000);
    assert.equal(noFrom.noRate, true, "no ship-from: safe high price, not a refusal"); assert.ok(noFrom.shippingCents >= 2500);
  });
  for (const [a, yes] of [[{state: "HI"}, true], [{zip: "00901"}, true], [{zip: "96701"}, true], [{city: "fpo", zip: "34002"}, true],
    [{zip: "99501"}, true], [{state: "NY", zip: "10001"}, false], [{zip: "90001"}, false], [{zip: "33601"}, false], [{}, false]]) {
    assert.equal(SI.isRemoteDestination(a), yes, JSON.stringify(a));
  }
});

// Farthest label seen in the 288-quote test (three sellers x six cities), per flat box.
test("flat boxes: every flat price nets above $0 at the farthest label tested, $10-$500, Standard and Pro, card and Klarna/Affirm", () => {
  const FAR = [[{cat: "clubs", specCategory: "wedge", title: "SM9", specs: {length: '35"'}}, 1039], [{cat: "clubs", specCategory: "wedge", title: "SM9"}, 1232],
    [{cat: "clubs", specCategory: "driver", title: "Qi10"}, 1399],
    [{cat: "apparel"}, 851], [{cat: "headcovers"}, 851], [{cat: "accessories"}, 1039], [{cat: "shoes"}, 1232]];
  // Shafts ($10, label up to $10.39) and balls ($12, label up to $12.32) are NOT in this list: their new prices
  // ($12 / $14) wait for the next app build, because the installed app shows the price written in its own page.
  for (const [l, label] of FAR) {
    for (const item of [1000, 2500, 5000, 10000, 50000]) {
      for (const tier of ["free", "pro"]) {
        for (const [rateBps, fixedCents] of [[290, 30], [600, 30]]) {
          const prot = SP.protectionFor(item, null).protectionCents;
          const net = SPR.netCents({itemCents: item, shippingCents: SI.flatShippingCentsFor(l) + prot, feeCents: FEES.computeFees(item, tier).platformFeeCents,
            labelCents: label, protectionCostCents: prot, rateBps, fixedCents});
          assert.ok(net > 0, `${JSON.stringify(l)} $${item / 100} ${tier} ${rateBps}: net ${net}`);
        }
      }
    }
  }
});

test("listing estimate and checkout give one number for one label (set to New York), and the estimate never caches a safe high fallback", async () => {
  const X = require("../../shippingInfo");
  const est = X.estimate || (X._internal && X._internal.estimate);
  const docs = new Map([["listings/L1", {...FULL, status: "active", ask: 50}],
    ["users/s1", {tier: "free", shippingFrom: {name: "Shop", street1: "1 Main St", city: "Tampa", state: "FL", zip: "33601", country: "US"}}]]);
  const ref = (p) => ({get: async () => ({exists: docs.has(p), data: () => docs.get(p)}), set: async (d) => { docs.set(p, d); }});
  const db = {doc: ref, collection: (c) => ({doc: (id) => ref(`${c}/${id}`)}), runTransaction: async () => ({ok: true})};
  SP._resetConfigCache();
  const e = await est(db, {listingId: "L1", zip: "10001", ip: "1.1.1.1", nowMs: 1e12}, async () => ({shippingCents: 5240, estimatedDays: 4}));
  const co = await withRates("52.40", () => SI.quoteForListing(shipDb(), FULL, NY, 5000));
  assert.equal(e.totalCents, co.shippingCents); assert.equal(e.shippingCents, co.carrierCents); assert.equal(e.protectionCents, co.protectionCents);
  assert.ok([...docs.keys()].some((k) => k.startsWith("shippingEstimates/")), "a real rate is cached");
  const before = docs.size;
  const fb = await est(db, {listingId: "L1", zip: "60601", ip: "1.1.1.1", nowMs: 1e12}, async () => ({shippingCents: 7500, noRate: true}));
  assert.ok(fb.totalCents >= 7500); assert.equal(docs.size, before, "fallback not cached");
  // a flat wedge to Honolulu is priced from the address on the listing too
  docs.set("listings/W1", {cat: "clubs", specCategory: "wedge", title: "SM9", sellerId: "s1", status: "active", ask: 50});
  let forced = null;
  const hi = await est(db, {listingId: "W1", zip: "96813", ip: "1.1.1.1", nowMs: 1e12}, async (_d, _l, _to, o) => { forced = o; return {shippingCents: 3175}; });
  assert.deepEqual(forced, {forceLive: true}); assert.ok(hi.totalCents > 3175); assert.ok(!hi.flat);
  const ny = await est(db, {listingId: "W1", zip: "10001", ip: "1.1.1.1", nowMs: 1e12}, async () => { throw new Error("no carrier call"); });
  assert.equal(ny.flat, true); assert.equal(ny.totalCents, 1400);
  SP._resetConfigCache();
});

// ─── 2026-12-24 night: quantity is charged per item; signed-in waits for the address ───
test("quantity 2: flat boxes charge two flat prices, sets two labels, and every case nets above $0", async () => {
  const wedge = {id: "W1", cat: "clubs", specCategory: "wedge", title: "Vokey SM9 56", sellerId: "s1"};
  const one = await SI.quoteForListing(shipDb(), wedge, NY, 5000);
  const two = await SI.quoteForListing(shipDb(), wedge, NY, 10000, {qty: 2});
  SP._resetConfigCache();
  assert.equal(two.method, "flat"); assert.equal(two.shippingCents, one.shippingCents * 2); assert.equal(two.quantity, 2);
  const f2 = await SI.flatQuoteForListing(shipDb(), wedge, 10000, 2);
  assert.equal(f2.shippingCents, two.shippingCents, "the no-address flat quote agrees");
  assert.equal((await SI.flatQuoteForListing(shipDb(), wedge, 5000)).shippingCents, one.shippingCents, "quantity 1 unchanged");
  SP._resetConfigCache();
  await withRates("43.86", async () => {
    const s1 = await SI.quoteForListing(shipDb(), FULL, NY, 15500);
    const s2 = await SI.quoteForListing(shipDb(), FULL, NY, 31000, {qty: 2});
    assert.equal(s2.labelQuoteCents, 8772, "two labels"); assert.ok(s2.shippingCents > s1.shippingCents + 4000, "the second label is charged");
    const fee = FEES.computeFees(31000, "free").platformFeeCents;
    assert.ok(SPR.netCents({itemCents: 31000, shippingCents: s2.shippingCents, feeCents: fee, labelCents: 8772, protectionCostCents: s2.protectionCents}) >= 100);
    const hi = await SI.quoteForListing(shipDb({tier: "pro"}), wedge, {...NY, city: "Honolulu", state: "HI", zip: "96813"}, 10000, {qty: 2});
    assert.equal(hi.method, "live"); assert.equal(hi.labelQuoteCents, 8772);
    assert.ok(SPR.netCents({itemCents: 10000, shippingCents: hi.shippingCents, feeCents: FEES.computeFees(10000, "pro").platformFeeCents, labelCents: 8772}) > 0);
  });
  for (const [v, n] of [[undefined, 1], ["2", 2], [0, 1], [-3, 1], ["x", 1], [500, 99]]) assert.equal(SI.shipQty(v), n);
});

test("signed-in checkout never takes a price before the address; callers pass the quantity through", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "../../index.js"), "utf8");
  const a = src.indexOf("} else if (shippingAware === true) {"); const b = src.indexOf("} else {", a);
  assert.ok(a > 0 && b > a);
  const branch = src.slice(a, b);
  assert.match(branch, /shippingPending = true;/); assert.doesNotMatch(branch, /flatQuoteForListing|shippingMethod = "flat"/);
  assert.match(src, /guestShippingQuote\(db, shipListing, guestBody\.shipTo, reservation\.priceCents, reservation\.qty\)/);
  const si = require("node:fs").readFileSync(require("node:path").join(__dirname, "../../shippoIntegration.js"), "utf8");
  assert.match(si, /\{feeCents: platformFeeCents, qty: md\.quantity\}/);
});

test("flat boxes are checked against a live label for the buyer's address; a losing flat price is replaced before payment", async () => {
  const wedge = {id: "W1", cat: "clubs", specCategory: "wedge", title: "Vokey SM9 56", sellerId: "s1"};
  const balls = {id: "B9", cat: "balls", title: "Pro V1 dozen", sellerId: "s1"};
  const MT = {...NY, city: "Ekalaka", state: "MT", zip: "59324"};
  await withRates("9.50", async () => {
    const q = await SI.quoteForListing(shipDb(), wedge, NY, 5000);
    assert.equal(q.method, "flat"); assert.equal(q.shippingCents, 1400); assert.equal(q.labelQuoteCents, 950);
    const b = await SI.quoteForListing(shipDb(), balls, NY, 1000);
    assert.equal(b.method, "flat"); assert.equal(b.shippingCents, 1400, "balls are $14");
  });
  await withRates("19.80", async () => {
    const q = await SI.quoteForListing(shipDb({tier: "pro"}), wedge, MT, 2500);
    assert.equal(q.method, "live"); assert.equal(q.priceBasis, "cost"); assert.ok(q.shippingCents > 1400);
    const fee = FEES.computeFees(2500, "pro").platformFeeCents;
    assert.ok(SPR.netCents({itemCents: 2500, shippingCents: q.shippingCents, feeCents: fee, labelCents: 1980}) >= 100);
    const two = await SI.quoteForListing(shipDb(), balls, MT, 2000, {qty: 2});
    assert.equal(two.labelQuoteCents, 3960, "two boxes checked");
    assert.ok(SPR.netCents({itemCents: 2000, shippingCents: two.shippingCents, feeCents: FEES.computeFees(2000, "free").platformFeeCents, labelCents: 3960}) > 0);
  });
  // No carrier answer or no ship-from: the approved flat price, never a refusal.
  await withRates(null, async () => {
    assert.equal((await SI.quoteForListing(shipDb(), wedge, NY, 5000)).shippingCents, 1400);
  });
  await withRates("40.00", async () => {
    assert.equal((await SI.quoteForListing(shipDb({shipFrom: false}), wedge, NY, 5000)).method, "flat");
  });
  assert.equal(SI.flatShippingCentsFor({cat: "balls"}), 1400);
});

test("listing estimate: a flat club to a rural ZIP shows the same repriced total checkout charges; a normal ZIP stays flat", async () => {
  const est = require("../../shippingInfo")._internal.estimate;
  const wedge = {id: "W1", cat: "clubs", specCategory: "wedge", title: "Vokey SM9 56", sellerId: "s1"};
  const docs = new Map([["listings/W1", {...wedge, status: "active", ask: 25}],
    ["users/s1", {tier: "free", shippingFrom: {name: "Shop", street1: "1 Main St", city: "Tampa", state: "FL", zip: "33601", country: "US"}}]]);
  const ref = (p) => ({get: async () => ({exists: docs.has(p), data: () => docs.get(p)}), set: async (d) => { docs.set(p, d); }});
  const db = {doc: ref, collection: (c) => ({doc: (id) => ref(`${c}/${id}`)}), runTransaction: async () => ({ok: true})};
  SP._resetConfigCache();
  const rural = await est(db, {listingId: "W1", zip: "59324", ip: "1.1.1.1", nowMs: 1e12}, async () => ({shippingCents: 2630, estimatedDays: 6}));
  const MT = {...NY, city: "Ekalaka", state: "MT", zip: "59324"};
  const co = await withRates("26.30", () => SI.quoteForListing(shipDb(), wedge, MT, 2500));
  assert.ok(!rural.flat); assert.equal(rural.totalCents, co.shippingCents); assert.ok(rural.totalCents > 2630);
  const city = await est(db, {listingId: "W1", zip: "10001", ip: "1.1.1.1", nowMs: 1e12}, async () => ({shippingCents: 1161, estimatedDays: 4}));
  assert.equal(city.flat, true); assert.equal(city.totalCents, 1400);
  SP._resetConfigCache();
});

"use strict";
// Connected eBay stores (lib/ebaySync): fake eBay, fake Firestore, no network.
const test = require("node:test");
const assert = require("node:assert/strict");
const {fakeFirestore, Timestamp, FieldValue} = require("./helpers/fakeFirestore");
const S = require("../../lib/ebaySync/sync");
const M = require("../../lib/ebaySync/mapping");
const policy = require("../../lib/storeSync/policy");
const O = require("../../lib/ebaySync/oauth");
const crypto = require("node:crypto");
const {makeKeyring} = require("../../lib/shopify/tokenCrypto");
const {ebaySource, EBAY_SELLERS} = require("../../lib/ebaySource");

const BUCKET = "https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/";
const E = (n) => String(318000000000 + Number(n));
const SHIP = {line1: "1 Main St", city: "Austin", state: "TX", postal_code: "78701"};

function ebayItem(id, o = {}) {
  return {legacyItemId: String(id), title: o.title || `TaylorMade Stealth 2 Driver 10.5* RH Stiff Graphite #${id}`,
    price: {value: String(o.price || "199.99"), currency: "USD"}, categoryPath: "Sporting Goods|Golf|Golf Clubs & Equipment|Golf Clubs",
    condition: "Used", conditionId: "3000", buyingOptions: ["FIXED_PRICE"],
    image: {imageUrl: `https://i.ebayimg.com/images/g/a${id}/s-l500.jpg`}, additionalImages: [{imageUrl: `https://i.ebayimg.com/images/g/b${id}/s-l500.jpg`}],
    localizedAspects: o.aspects || [{name: "Brand", value: "TaylorMade"}, {name: "Flex", value: "Stiff"}, {name: "Handedness", value: "Right-Handed"}],
    estimatedAvailabilities: [{estimatedAvailabilityStatus: "IN_STOCK", estimatedRemainingQuantity: o.qty || 1}],
    description: "<p>Light marks on the crown.</p><p>Ships fast via USPS. Returns accepted.</p>"};
}

function fakeEbay(username) {
  const e = {items: new Map(), calls: 0, gone: new Set()};
  e.fetch = async (url) => {
    e.calls++;
    const u = new URL(url);
    const json = (status, body) => ({ok: status < 400, status, json: async () => body});
    if (u.pathname.endsWith("/item_summary/search")) {
      assert.match(u.searchParams.get("filter"), new RegExp(`sellers:\\{${username}\\}`));
      const off = Number(u.searchParams.get("offset")); const lim = Number(u.searchParams.get("limit"));
      const all = [...e.items.values()].filter((x) => !e.gone.has(x.legacyItemId));
      return json(200, {total: all.length, itemSummaries: all.slice(off, off + lim).map((x) => ({legacyItemId: x.legacyItemId, title: x.title, price: x.price,
        seller: {username}, image: x.image}))});
    }
    if (u.pathname.endsWith("/get_item_by_legacy_id")) {
      const id = u.searchParams.get("legacy_item_id");
      if (!e.items.has(id) || e.gone.has(id)) return json(404, {errors: [{errorId: 11001}]});
      return json(200, e.items.get(id));
    }
    throw new Error("unexpected " + url);
  };
  return e;
}

function world({seller = {}, conn = {}, cfg = {testUids: ["u1"]}, featured = false, cap} = {}) {
  let clock = Date.UTC(2026, 11, 18, 15);
  const ebay = fakeEbay("fairwayfinds");
  const f0 = fakeFirestore({
    "config/ebaySync": cfg,
    "ebayConnections/u1": {uid: "u1", username: "fairwayfinds", status: "active", started: false, ...conn},
    "users/u1": {sellerVerified: true, sellerAge18At: 1, stripeChargesEnabled: true, shippingFrom: SHIP, ...seller},
    ...(featured ? {"featuredShops/u1": {active: true}} : {}),
    ...(cap != null ? {"storeCaps/u1": {cap}} : {}),
  });
  const f = {...f0, list: (c) => f0.list(c).map((p) => ({_path: p, ...f0.store.get(p)}))};
  const deps = {db: f.db, now: () => clock, nowMs: () => clock, serverNow: () => FieldValue.serverTimestamp(), at: (ms) => Timestamp.fromMillis(ms),
    FieldValue, Timestamp, fetch: ebay.fetch, appToken: async () => "app-token", sleep: async () => {}, gapMs: 0,
    auth: {getUser: async (uid) => ({uid, emailVerified: true, disabled: false, providerData: []})},
    scanText: async () => ({clean: true}),
    fetchPhoto: async (u) => ({buffer: Buffer.from(u), contentType: "image/jpeg", ext: "jpg"}),
    storePhoto: async ({uid, listingId, index}) => `${BUCKET}listings%2F${uid}%2F${listingId}%2F${index}.jpg?alt=media`,
    logError: () => {}};
  const add = (id, o) => ebay.items.set(E(id), ebayItem(E(id), o));
  const item = (id) => f.store.get(`ebayItems/u1_${E(id)}`);
  const publishAll = async () => {
    for (const d of f.list("ebayItems")) {
      if (d.state !== "publishing") continue;
      const r = await S.publishOne(deps, `u1_${d.itemId}`);
      assert.equal(r.state, "live", JSON.stringify(r));
    }
  };
  return {f, deps, ebay, add, item, publishAll, tick: (ms) => { clock += ms; }, listing: (id) => f.store.get(`listings/${id}`)};
}

test("only test accounts can connect while self-serve is off; shops the Bay Golf sync covers never can", () => {
  assert.equal(S.OPEN, false);
  assert.equal(S.allowed("u1", {testUids: ["u1"]}), true);
  assert.equal(S.allowed("u9", {testUids: ["u1"]}), false);
  for (const s of EBAY_SELLERS) assert.equal(S.allowed(s.uid, {testUids: [s.uid]}, {open: true}), false);
});

test("a scan before Start syncing shows the preview and lists nothing", async () => {
  const w = world();
  w.add(101); w.add(102, {title: "TaylorMade Stealth 2 Driver 10.5* RH Graphite", aspects: [{name: "Brand", value: "TaylorMade"}]}); // no flex anywhere
  const r = await S.runStore(w.deps, "u1");
  assert.equal(r.listed, 2, JSON.stringify(r));
  assert.equal(w.item(101).state, "ready");
  assert.equal(w.item(102).state, "needs_info");
  assert.match(w.item(102).why.join(" "), /flex/);
  assert.equal(w.f.list("listings").length, 0);
});

test("after Start: nothing goes live until payouts and ship-from are done, then it publishes with eBay's price", async () => {
  const w = world({seller: {stripeChargesEnabled: false}, conn: {started: true}});
  w.add(101, {price: "250"});
  await S.runStore(w.deps, "u1");
  assert.equal(w.item(101).state, "ready");
  assert.deepEqual(w.f.store.get("ebayConnections/u1").setup, {payouts: false, shipFrom: true});
  await w.f.db.doc("users/u1").update({stripeChargesEnabled: true});
  await S.runStore(w.deps, "u1");
  assert.equal(w.item(101).state, "publishing");
  await w.publishAll();
  const it = w.item(101);
  assert.equal(it.state, "live");
  const l = w.listing(it.listingId);
  assert.equal(l.source, "ebay");
  assert.equal(l.ebaySourceItemId, E(101));
  assert.equal(l.ask, 250);
  assert.equal(l.specs.flex, "S");
  assert.doesNotMatch(l.desc, /USPS|Returns/);
  assert.ok(ebaySource(l), "checkout re-checks eBay for it");
  assert.equal(w.f.list("storeSyncLog").filter((x) => x.kind === "added").length, 1);
});

test("new shops stop at their cap (Admin can change it); Featured Shops have none; $300+ is approved for Featured Shops only", async () => {
  const w = world({conn: {started: true}, cap: 1});
  w.add(1); w.add(2); w.add(3);
  const r = await S.runStore(w.deps, "u1");
  assert.equal(r.queued, 1);
  assert.equal(policy.capFor({featured: false, override: null}), 100);
  const f = world({conn: {started: true}, featured: true});
  f.add(1, {price: "450"}); f.add(2);
  assert.equal((await S.runStore(f.deps, "u1")).queued, 2);
  await f.publishAll();
  assert.equal(f.listing(f.item(1).listingId).authReviewState, "approved");
  const n = world({conn: {started: true}});
  n.add(1, {price: "450"});
  await S.runStore(n.deps, "u1"); await n.publishAll();
  assert.equal(n.listing(n.item(1).listingId).authReviewState, "pending");
});

test("an eBay price change shows for Admin and leaves the TeeBox price, unless keep prices in sync is on", async () => {
  const w = world({conn: {started: true}});
  w.add(101, {price: "200"});
  await S.runStore(w.deps, "u1"); await w.publishAll();
  w.add(101, {price: "180"});
  await S.runStore(w.deps, "u1");
  const id = w.item(101).listingId;
  assert.equal(w.listing(id).ask, 200);
  assert.equal(w.item(101).priceDiffers, true);
  assert.equal(w.item(101).sourcePriceCents, 18000);
  await w.f.db.doc("ebayConnections/u1").update({keepPrices: true});
  await S.runStore(w.deps, "u1");
  assert.equal(w.listing(id).ask, 180);
  assert.equal(w.item(101).priceDiffers, false);
});

test("sold or ended on eBay: the TeeBox listing comes down", async () => {
  const w = world({conn: {started: true}});
  w.add(101);
  await S.runStore(w.deps, "u1"); await w.publishAll();
  w.ebay.gone.add(E(101));
  await S.runStore(w.deps, "u1");
  const l = w.listing(w.item(101).listingId);
  assert.equal(l.status, "removed");
  assert.equal(l.removedReason, "seller_sold_elsewhere");
  assert.equal(w.item(101).state, "ended");
});

test("an incomplete eBay list never takes anything down", async () => {
  const w = world({conn: {started: true}});
  w.add(101);
  await S.runStore(w.deps, "u1"); await w.publishAll();
  const real = w.ebay.fetch;
  w.deps.fetch = async (url) => (String(url).includes("item_summary") ? {ok: false, status: 500, json: async () => ({})} : real(url));
  const r = await S.runStore(w.deps, "u1");
  assert.match(r.stoppedBy, /list_incomplete/);
  assert.equal(w.listing(w.item(101).listingId).status, "active");
});

test("sold on TeeBox or pulled: never added again, and a look-alike is held for the seller", async () => {
  const w = world({conn: {started: true}});
  w.add(101, {title: "Ping G425 Max Driver 9* RH Stiff Graphite"});
  await S.runStore(w.deps, "u1"); await w.publishAll();
  const id = w.item(101).listingId;
  await w.f.db.doc(`listings/${id}`).update({status: "sold", quantitySold: 1});
  await S.runStore(w.deps, "u1");
  assert.equal(w.item(101).state, "ended");
  assert.equal(w.item(101).terminal, true);
  await w.f.db.doc(`ebayItems/u1_${E(101)}`).update({endedAtMs: w.deps.now()});
  await S.runStore(w.deps, "u1"); // eBay still lists it
  assert.equal(w.item(101).state, "ended");
  assert.equal(w.f.list("listings").filter((l) => l.ebaySourceItemId === E(101)).length, 1);
  w.add(202, {title: "Ping G425 Max Driver 9* RH Stiff Graphite"}); // relisted under a new number
  await S.runStore(w.deps, "u1");
  assert.equal(w.item(202).state, "needs_info");
});

test("the seller ending a listing in TeeBox keeps it ended", async () => {
  const w = world({conn: {started: true}});
  w.add(101);
  await S.runStore(w.deps, "u1"); await w.publishAll();
  await w.f.db.doc(`listings/${w.item(101).listingId}`).update({status: "removed", removedReason: "seller_removed"});
  await S.runStore(w.deps, "u1");
  assert.equal(w.item(101).endedReason, "ended_by_seller");
  assert.equal(w.f.list("ebayItems").filter((x) => x.state === "publishing").length, 0);
});

test("disconnect takes synced listings down, but waits for a buyer who is checking out", async () => {
  const w = world({conn: {started: true}});
  w.add(1); w.add(2);
  await S.runStore(w.deps, "u1"); await w.publishAll();
  const [a, b] = [w.item(1).listingId, w.item(2).listingId];
  await w.f.db.doc(`listings/${b}`).update({status: "pending", pendingUntil: Timestamp.fromMillis(w.deps.now() + 600e3), quantityReserved: 1});
  await w.f.db.doc("ebayConnections/u1").update({status: "disconnected", listingsPendingOffSale: true});
  const r = await S.runStore(w.deps, "u1");
  assert.equal(r.ended, 1); assert.equal(r.held, 1);
  assert.equal(w.listing(a).status, "removed");
  assert.equal(w.listing(b).status, "pending");
  await w.f.db.doc(`listings/${b}`).update({status: "active", pendingUntil: null, quantityReserved: 0});
  await S.runStore(w.deps, "u1");
  assert.equal(w.listing(b).status, "removed");
  assert.equal(w.f.store.get("ebayConnections/u1").listingsPendingOffSale, false);
});

test("connected stores have their own daily eBay call limit, and keep 50 back for sold checks", async () => {
  const w = world();
  for (let i = 1; i <= 5; i++) w.add(i);
  w.deps.callsPerDay = 53; // 1 list call, then details only while more than 50 are left
  await S.runStore(w.deps, "u1");
  assert.equal(w.ebay.calls, 3);
  assert.equal(w.f.list("storeSyncBudget")[0].calls, 3);
  assert.equal(w.f.list("ebayItems").filter((x) => x.state === "checking").length, 3);
  assert.equal([...w.f.store.keys()].filter((k) => k.includes("_budget_")).length, 0, "Bay Golf's counter is untouched");
});

test("quantity follows eBay, and is never raised again after a TeeBox sale", () => {
  assert.deepEqual(S.wantQuantity({quantity: 3, quantitySold: 0}, 5, 0), {want: 5, nowAvail: 3});
  assert.deepEqual(S.wantQuantity({quantity: 3, quantitySold: 1}, 5, 0), {want: 2, nowAvail: 2});
  assert.deepEqual(S.wantQuantity({quantity: 3, quantitySold: 1}, 1, 0), {want: 1, nowAvail: 2});
});

test("mapping: auctions, multi-option listings and non-golf items are not imported", () => {
  const base = ebayItem(E(1));
  assert.equal(M.mapItem({...base, buyingOptions: ["AUCTION"]}).blocked, "auction");
  assert.equal(M.mapItem({...base, primaryItemGroup: {itemGroupId: "9"}}).blocked, "variations");
  assert.equal(M.mapItem({...base, categoryPath: "Sports Mem, Cards & Fan Shop|Autographs-Original|Baseball-MLB|Balls"}).blocked, "not_golf");
  const m = M.mapItem(base);
  assert.equal(m.condition, "Good");
  assert.equal(m.photos[0], "https://i.ebayimg.com/images/g/a318000000001/s-l1600.jpg");
  assert.equal(M.evaluate(m, null).state, "ready");
  assert.equal(M.evaluate(m, {condition: "Fair", category: "driver", specs: {loft: "10.5°", flex: "R", dexterity: "RH", model: "Stealth 2"}}).value.condition, "Fair");
});

test("sign-in asks eBay only for who the seller is, and the token is sealed to one account", () => {
  const u = new URL(O.consentUrl({appId: "app", ruName: "Tee_Box-ru", state: "s1"}));
  assert.equal(u.origin, "https://auth.ebay.com");
  assert.equal(u.searchParams.get("scope"), "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly");
  const ring = makeKeyring([crypto.randomBytes(32).toString("hex")]);
  const env = O.seal(ring, "u1", "v^1.1#refresh");
  assert.doesNotMatch(JSON.stringify(env), /refresh/);
  assert.equal(O.unseal(ring, "u1", env), "v^1.1#refresh");
  assert.throws(() => O.unseal(ring, "u2", env));
});

test("eBay's address check: sha256 of challenge + token + endpoint", () => {
  const want = crypto.createHash("sha256").update("abc" + "tok" + "https://x/account-deletion").digest("hex");
  assert.equal(O.challengeResponse({challengeCode: "abc", verificationToken: "tok", endpoint: "https://x/account-deletion"}), want);
});

test("an account-closure notice must carry eBay's signature", async () => {
  const {publicKey, privateKey} = crypto.generateKeyPairSync("ec", {namedCurve: "P-256"});
  const body = Buffer.from(JSON.stringify({notification: {data: {userId: "abc"}}}));
  const sig = crypto.createSign("sha1").update(body).sign(privateKey, "base64");
  const hdr = (s) => Buffer.from(JSON.stringify({alg: "ECDSA", kid: "kid-0001-test", signature: s, digest: "SHA1"})).toString("base64");
  const key = publicKey.export({type: "spki", format: "pem"}).replace(/\n/g, "");
  const fetch = async () => ({ok: true, status: 200, json: async () => ({key, digest: "SHA1", algorithm: "ECDSA"})});
  const ctx = {fetch, appToken: async () => "t"};
  assert.equal(await O.noticeIsFromEbay(ctx, {rawBody: body, signatureHeader: hdr(sig)}), true);
  assert.equal(await O.noticeIsFromEbay(ctx, {rawBody: Buffer.from("{}"), signatureHeader: hdr(sig)}), false);
  assert.equal(await O.noticeIsFromEbay(ctx, {rawBody: body, signatureHeader: "junk"}), false);
});

test("the seller's form can only send known fields", () => {
  const d = M.cleanDraft({title: "x".repeat(200), specs: {flex: "S", "bad key": "x", loft: ""}, price: 1, uid: "u9"});
  assert.equal(d.title.length, 80);
  assert.deepEqual(d.specs, {flex: "S"});
  assert.equal(d.price, undefined); assert.equal(d.uid, undefined);
});

test("admin: the limit is set per seller and logged; bad numbers are refused; Activity says who did it", async () => {
  const A = require("../../lib/storeSync/admin");
  const w = world();
  const who = {uid: "admin1", email: "a@example.test"};
  const r = await w.f.db.runTransaction((tx) => A.setCap(tx, w.f.db, {uid: "u1", cap: 250, who, reason: "trusted shop", name: "Fairway", serverNow: 1}));
  assert.deepEqual(r, {before: null, after: 250});
  assert.equal(w.f.store.get("storeCaps/u1").cap, 250);
  const log = w.f.list("adminActions")[0];
  assert.equal(log.action, "store_cap"); assert.equal(log.metadata.before, "Default (100)"); assert.equal(log.metadata.after, "250");
  await assert.rejects(w.f.db.runTransaction((tx) => A.setCap(tx, w.f.db, {uid: "u1", cap: 2.5, who, reason: "x", name: "", serverNow: 1})), /whole number/);
  const info = await A.storeInfo(w.f.db, "u1");
  assert.equal(info.cap, 250); assert.equal(info.stores[0].source, "eBay");
});

test("daily email: one per seller and source, one line per item, unknown kinds dropped", () => {
  const D = require("../../lib/storeSync/digest");
  const g = D.group([{uid: "u1", source: "ebay", kind: "added", title: "A", itemId: "1"}, {uid: "u1", source: "ebay", kind: "added", title: "A", itemId: "1"},
    {uid: "u1", source: "ebay", kind: "removed", title: "B", itemId: "2", reason: "Sold or ended on eBay"}, {uid: "u1", source: "shopify", kind: "held", title: "C"},
    {uid: "u2", source: "ebay", kind: "weird", title: "D"}]);
  assert.equal(g.length, 2);
  const e = g.find((x) => x.source === "ebay").ctx;
  assert.equal(e.source, "eBay"); assert.equal(e.added.length, 1); assert.equal(e.removed[0].reason, "Sold or ended on eBay");
  const Tpl = require("../../emails-build/transactional/StoreSyncDaily");
  assert.equal(Tpl.subject(e), "Your eBay sync: 1 added, 1 removed");
});

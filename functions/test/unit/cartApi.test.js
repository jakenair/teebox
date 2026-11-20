"use strict";
// Cart endpoints' logic (lib/cartApi.js) against an in-memory Firestore and a
// recording Stripe. No network.
const test = require("node:test");
const assert = require("node:assert");
const A = require("../../lib/cartApi");

function fakeDb(seed) {
  const docs = new Map(Object.entries(JSON.parse(JSON.stringify(seed || {}))));
  const DEL = "__DEL__";
  const clone = (x) => x === undefined ? undefined : JSON.parse(JSON.stringify(x, (k, v) => (v && typeof v.toMillis === "function") ? {__ms: v.toMillis()} : v),
    (k, v) => (v && typeof v === "object" && "__ms" in v) ? {toMillis: () => v.__ms} : v);
  const apply = (path, u, merge) => {
    const cur = merge ? {...(docs.get(path) || {})} : {};
    for (const [k, v] of Object.entries(u)) { if (v === DEL) delete cur[k]; else cur[k] = v; }
    docs.set(path, clone(cur));
  };
  const ref = (path) => ({path, id: path.split("/").pop(),
    get: async () => ({exists: docs.has(path), id: path.split("/").pop(), data: () => clone(docs.get(path))}),
    set: async (d, o) => apply(path, d, o && o.merge), update: async (u) => apply(path, u, true)});
  const db = {collection: (c) => ({doc: (id) => ref(c + "/" + id)}), runTransaction: async (fn) => {
    const writes = [];
    const r = await fn({get: (x) => x.get(), set: (x, d, o) => writes.push(() => x.set(d, o)), update: (x, u) => writes.push(() => x.update(u))});
    for (const w of writes) await w();
    return r;
  }};
  return {db, docs, FieldValue: {delete: () => DEL, serverTimestamp: () => "TS"}, Timestamp: {fromMillis: (ms) => ({toMillis: () => ms})}};
}
function fakeStripe(over) {
  const calls = {create: [], update: [], cancel: [], retrieve: []};
  return {calls, paymentIntents: {
    create: async (p, o) => { calls.create.push({p, o}); return {id: "pi_" + calls.create.length, client_secret: "pi_" + calls.create.length + "_secret_x", amount: p.amount}; },
    update: async (id, p) => { calls.update.push({id, p}); return {id, ...p}; },
    cancel: async (id) => { calls.cancel.push(id); return {id, status: "canceled"}; },
    retrieve: async (id) => { calls.retrieve.push(id); return {id, status: (over && over.status) || "requires_payment_method"}; },
  }};
}
const NOW = 1_800_000_000_000;
const L = (o) => ({status: "active", quantity: 1, quantitySold: 0, ask: 100, cat: "apparel", title: "T", ...o});
const seed = () => ({
  "users/A": {stripeAccountId: "acct_A", stripeChargesEnabled: true, shippingFrom: {name: "A", street1: "1 Main", city: "Austin", state: "TX", zip: "78701", country: "US"}},
  "users/B": {stripeAccountId: "acct_B", stripeChargesEnabled: true},
  "users/N": {},
  "users/buyer": {},
  "profiles/A": {displayName: "Alpha Golf"},
  "listings/a1": L({sellerId: "A", ask: 40, cat: "apparel", title: "Polo"}),
  "listings/a2": L({sellerId: "A", ask: 25, cat: "headcovers", title: "Cover"}),
  "listings/a3": L({sellerId: "A", ask: 300, cat: "clubs", title: "Driver"}),
  "listings/b1": L({sellerId: "B", ask: 50, cat: "accessories", title: "Rangefinder"}),
  "listings/sold": L({sellerId: "A", status: "sold", title: "Gone"}),
  "listings/held": L({sellerId: "B", status: "pending", pendingBuyer: "other", pendingPaymentIntentId: "pi_other", pendingUntil: {toMillis: () => NOW + 60000}, title: "Held"}),
  "listings/noob": L({sellerId: "N", title: "Setup"}),
});
const buyer = {uid: "buyer", email: "b@example.test"};

test("quoteCart: availability with reasons, grouped by seller, flat shipping known, clubs pending", async () => {
  const f = fakeDb(seed());
  const q = await A.quoteCart({db: f.db, buyerId: "buyer", now: NOW,
    items: ["a1", "a2", "a3", "b1", "sold", "held", "noob", "gone"].map((listingId) => ({listingId}))});
  const by = Object.fromEntries(q.items.map((i) => [i.listingId, i.reason || "ok"]));
  assert.deepStrictEqual(by, {a1: "ok", a2: "ok", a3: "ok", b1: "ok", sold: "sold", held: "reserved", noob: "seller-setup", gone: "missing"});
  assert.strictEqual(q.items.find((i) => i.listingId === "held").message, "Someone else is checking out with this item right now.");
  const ga = q.groups.find((g) => g.sellerId === "A");
  assert.strictEqual(ga.sellerName, "Alpha Golf");
  assert.strictEqual(ga.itemCents, 36500);
  assert.strictEqual(ga.shippingPending, true); // driver needs the address
  const gb = q.groups.find((g) => g.sellerId === "B");
  assert.strictEqual(gb.sellerName, "TeeBox seller");
  assert.strictEqual(gb.shippingCents, 1200);
  assert.strictEqual(q.itemCents, 41500);
  assert.strictEqual(q.shippingPending, true);
  assert.ok(!JSON.stringify(q).includes("acct_"), "no Stripe account ids leak to the client");
  assert.strictEqual(f.docs.get("listings/a1").status, "active", "quote holds nothing");
});

test("startCartCheckout: holds, ONE card + Link platform PI, checkout doc, PI id on every hold", async () => {
  const f = fakeDb(seed());
  const stripe = fakeStripe();
  const r = await A.startCartCheckout({...f, stripe, buyer, now: NOW, items: [{listingId: "a1"}, {listingId: "a2"}, {listingId: "b1"}, {listingId: "sold"}]});
  assert.strictEqual(stripe.calls.create.length, 1);
  const p = stripe.calls.create[0].p;
  assert.deepStrictEqual(p.payment_method_types, ["card", "link"]);
  assert.ok(!p.transfer_data && !p.on_behalf_of && !p.application_fee_amount, "platform charge; transfers happen after payment");
  // a1 $40 + a2 $25 (one box: flat sum $20 until the address re-prices it) + b1 $50 + $12
  assert.strictEqual(p.amount, 4000 + 2500 + 2000 + 5000 + 1200);
  assert.strictEqual(p.metadata.kind, "cart"); assert.strictEqual(p.metadata.checkoutId, r.checkoutId);
  assert.strictEqual(r.amountCents, p.amount); assert.strictEqual(r.canReprice, true);
  assert.deepStrictEqual(r.unavailable.map((u) => u.listingId), ["sold"]);
  for (const id of ["a1", "a2", "b1"]) {
    const l = f.docs.get("listings/" + id);
    assert.strictEqual(l.pendingCheckoutId, r.checkoutId); assert.strictEqual(l.pendingPaymentIntentId, "pi_1"); assert.strictEqual(l.status, "pending");
  }
  const co = f.docs.get("checkouts/" + r.checkoutId);
  assert.strictEqual(co.status, "open"); assert.strictEqual(co.paymentIntentId, "pi_1"); assert.strictEqual(co.groups.length, 2);
  assert.strictEqual(co.groups.find((g) => g.sellerId === "A").stripeAccountId, "acct_A");
  assert.strictEqual(f.docs.get("users/buyer").openCartCheckoutId, r.checkoutId);
});

test("a new cart checkout releases the buyer's previous one first (no double holds, no two payable PIs)", async () => {
  const f = fakeDb(seed());
  const stripe = fakeStripe();
  const r1 = await A.startCartCheckout({...f, stripe, buyer, now: NOW, items: [{listingId: "a1"}]});
  const r2 = await A.startCartCheckout({...f, stripe, buyer, now: NOW + 1000, items: [{listingId: "a1"}, {listingId: "b1"}]});
  assert.deepStrictEqual(stripe.calls.cancel, ["pi_1"]);
  assert.strictEqual(f.docs.get("checkouts/" + r1.checkoutId).status, "released");
  assert.strictEqual(f.docs.get("listings/a1").pendingCheckoutId, r2.checkoutId);
  assert.strictEqual(f.docs.get("listings/a1").pendingPaymentIntentId, "pi_2");
});

test("nothing available -> 409 with reasons, no PI, holds released", async () => {
  const f = fakeDb(seed());
  const stripe = fakeStripe();
  await assert.rejects(A.startCartCheckout({...f, stripe, buyer, now: NOW, items: [{listingId: "sold"}, {listingId: "held"}]}),
    (e) => e.status === 409 && e.extra.unavailable.length === 2);
  assert.strictEqual(stripe.calls.create.length, 0);
});

test("more than 5 sellers -> refused, holds released", async () => {
  const s = seed();
  const items = [];
  for (let i = 0; i < 6; i++) { s["users/S" + i] = {stripeAccountId: "acct_S" + i, stripeChargesEnabled: true}; s["listings/s" + i] = L({sellerId: "S" + i}); items.push({listingId: "s" + i}); }
  const f = fakeDb(s);
  const stripe = fakeStripe();
  await assert.rejects(A.startCartCheckout({...f, stripe, buyer, now: NOW, items}), (e) => e.status === 400 && /at most 5 sellers/.test(e.message));
  assert.strictEqual(stripe.calls.create.length, 0);
  assert.ok(!("pendingCheckoutId" in f.docs.get("listings/s0")));
  assert.strictEqual(f.docs.get("listings/s0").status, "active");
});

test("repriceCartShipping: combined box takes the cheaper carrier rate, clubs get the raw carrier rate (no buffer), PI updated", async () => {
  const f = fakeDb(seed());
  const stripe = fakeStripe();
  const r = await A.startCartCheckout({...f, stripe, buyer, now: NOW, items: [{listingId: "a1"}, {listingId: "a2"}, {listingId: "a3"}]});
  assert.strictEqual(r.shippingPending, true);
  const to = {name: "Buyer", street1: "2 Elm", city: "Denver", state: "CO", zip: "80202", country: "US"};
  const out = await A.repriceCartShipping({db: f.db, stripe, uid: "buyer", checkoutId: r.checkoutId, toAddr: to,
    normalizeAddress: (a) => a || null, addressIsComplete: (a) => !!(a && a.street1 && a.zip),
    quote: {parcel: async () => 1100, category: async (_f, _t, cat) => (cat === "clubs" ? 1800 : null)}});
  // box: min($20 flat sum, $11) = $11.00; driver: $18.00, nothing added
  assert.strictEqual(out.shippingCents, 1100 + 1800);
  assert.strictEqual(out.amountCents, 36500 + 1100 + 1800);
  const u = stripe.calls.update[0];
  assert.strictEqual(u.p.amount, out.amountCents); assert.strictEqual(u.p.metadata.shippingPending, "");
  assert.strictEqual(u.p.shipping.address.postal_code, "80202");
  assert.strictEqual(f.docs.get("checkouts/" + r.checkoutId).shippingPending, false);
});

test("repriceCartShipping refuses: someone else's checkout; seller without ship-from on a club; paid PI", async () => {
  const s = seed(); s["listings/b2"] = L({sellerId: "B", cat: "clubs", ask: 200, title: "Putter"});
  const f = fakeDb(s);
  const stripe = fakeStripe();
  const r = await A.startCartCheckout({...f, stripe, buyer, now: NOW, items: [{listingId: "b2"}]});
  const base = {db: f.db, checkoutId: r.checkoutId, toAddr: {street1: "x", zip: "1"}, normalizeAddress: (a) => a || null,
    addressIsComplete: (a) => !!(a && a.street1), quote: {parcel: async () => 1, category: async () => 1}};
  await assert.rejects(A.repriceCartShipping({...base, stripe, uid: "mallory"}), (e) => e.status === 403);
  await assert.rejects(A.repriceCartShipping({...base, stripe, uid: "buyer"}), (e) => e.status === 412 && /ship-from/.test(e.message));
  await assert.rejects(A.repriceCartShipping({...base, stripe: fakeStripe({status: "succeeded"}), uid: "buyer"}), (e) => e.status === 409);
});

test("releaseCartCheckout: owner only; cancels the PI then frees the holds", async () => {
  const f = fakeDb(seed());
  const stripe = fakeStripe();
  const r = await A.startCartCheckout({...f, stripe, buyer, now: NOW, items: [{listingId: "a1"}, {listingId: "b1"}]});
  await assert.rejects(A.releaseCartCheckout({...f, stripe, uid: "mallory", checkoutId: r.checkoutId}), (e) => e.status === 403);
  const out = await A.releaseCartCheckout({...f, stripe, uid: "buyer", checkoutId: r.checkoutId});
  assert.strictEqual(out.released, 2); assert.deepStrictEqual(stripe.calls.cancel, ["pi_1"]);
  assert.strictEqual(f.docs.get("listings/a1").status, "active");
  assert.ok(!("openCartCheckoutId" in f.docs.get("users/buyer")));
});

test("releaseCart leaves an item the same buyer has since taken into Buy now", async () => {
  const f = fakeDb(seed());
  const stripe = fakeStripe();
  const r = await A.startCartCheckout({...f, stripe, buyer, now: NOW, items: [{listingId: "a1"}, {listingId: "b1"}]});
  await f.db.collection("listings").doc("a1").update({pendingPaymentIntentId: "pi_buynow"}); // Buy now took a1 over
  const out = await A.releaseCartCheckout({...f, stripe, uid: "buyer", checkoutId: r.checkoutId});
  assert.strictEqual(out.released, 1);
  assert.strictEqual(f.docs.get("listings/a1").status, "pending");
  assert.strictEqual(f.docs.get("listings/a1").pendingPaymentIntentId, "pi_buynow");
});

test("normalizeItems drops junk ids and dedupes", () => {
  assert.deepStrictEqual(A.normalizeItems([{listingId: "a"}, {listingId: "a", qty: 3}, {listingId: "../x"}, {}, null, {listingId: "b", qty: 500}]),
    [{listingId: "a", qty: 3}, {listingId: "b", qty: 99}]);
});

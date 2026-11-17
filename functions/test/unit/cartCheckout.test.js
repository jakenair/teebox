"use strict";
const test = require("node:test");
const assert = require("node:assert");
const C = require("../../lib/cartCheckout");
const P = require("../../lib/cartPricing");

// ── in-memory Firestore (enough for the cart engine) ──
function fakeDb(seed) {
  const docs = new Map(Object.entries(JSON.parse(JSON.stringify(seed || {}))));
  const DEL = "__DEL__";
  const apply = (path, u, merge) => {
    const cur = merge ? {...(docs.get(path) || {})} : {};
    for (const [k, v] of Object.entries(u)) { if (v === DEL) delete cur[k]; else cur[k] = v; }
    docs.set(path, cur);
  };
  const ref = (path) => ({path, id: path.split("/").pop(),
    get: async () => ({exists: docs.has(path), id: path.split("/").pop(), data: () => docs.get(path) && JSON.parse(JSON.stringify(docs.get(path)))}),
    set: async (d, o) => apply(path, d, o && o.merge), update: async (u) => apply(path, u, true)});
  const col = (c) => ({doc: (id) => ref(c + "/" + id),
    where: (f, _op, v) => ({get: async () => {
      const hits = [...docs.entries()].filter(([k, d]) => k.startsWith(c + "/") && k.split("/").length === 2 && d[f] === v);
      return {docs: hits.map(([k, d]) => ({id: k.split("/")[1], data: () => JSON.parse(JSON.stringify(d))}))};
    }})});
  const db = {collection: col, runTransaction: async (fn) => {
    const writes = [];
    const r = await fn({get: (r) => r.get(), set: (r, d, o) => writes.push(() => r.set(d, o)), update: (r, u) => writes.push(() => r.update(u))});
    for (const w of writes) await w();
    return r;
  }};
  return {db, docs, FieldValue: {delete: () => DEL, serverTimestamp: () => "TS"}, Timestamp: {fromMillis: (ms) => ({toMillis: () => ms})}};
}
function fakeStripe() {
  const calls = {refunds: [], transfers: [], reversals: [], cancels: []};
  let n = 0;
  return {calls, refunds: {create: async (p, o) => { calls.refunds.push({p, o}); return {id: "re_" + (++n), status: "succeeded"}; }},
    transfers: {create: async (p, o) => { calls.transfers.push({p, o}); return {id: "tr_" + (++n)}; },
      createReversal: async (id, p, o) => { calls.reversals.push({id, p, o}); return {id: "trr_" + (++n)}; }},
    paymentIntents: {cancel: async (id) => { calls.cancels.push(id); return {status: "canceled"}; }, retrieve: async () => ({status: "canceled"})}};
}
const NOW = 1_800_000_000_000;
const listing = (o) => ({status: "active", quantity: 1, quantitySold: 0, ask: 100, cat: "apparel", title: "T", photos: ["x"], ...o});
const seed = () => ({
  "users/A": {stripeAccountId: "acct_A", stripeChargesEnabled: true},
  "users/B": {stripeAccountId: "acct_B", stripeChargesEnabled: true},
  "users/C": {stripeAccountId: "acct_C", stripeChargesEnabled: true},
  "users/N": {},
  "listings/a1": listing({sellerId: "A", ask: 100, cat: "apparel"}),
  "listings/b1": listing({sellerId: "B", ask: 50, cat: "accessories"}),
  "listings/c1": listing({sellerId: "C", ask: 200, cat: "clubs"}),
  "listings/sold": listing({sellerId: "A", status: "sold"}),
  "listings/mine": listing({sellerId: "buyer"}),
  "listings/noob": listing({sellerId: "N"}),
});

test("reserveCart: holds what it can, explains the rest, one transaction", async () => {
  const f = fakeDb(seed());
  const r = await C.reserveCart({...f, buyerId: "buyer", checkoutId: "co1", now: NOW,
    items: ["a1", "b1", "c1", "sold", "mine", "noob", "gone"].map((listingId) => ({listingId}))});
  assert.deepStrictEqual(r.reserved.map((x) => x.listingId), ["a1", "b1", "c1"]);
  assert.deepStrictEqual(Object.fromEntries(r.unavailable.map((u) => [u.listingId, u.reason])),
    {sold: "sold", mine: "own", noob: "seller-setup", gone: "missing"});
  const a1 = f.docs.get("listings/a1");
  assert.strictEqual(a1.status, "pending"); assert.strictEqual(a1.pendingCheckoutId, "co1");
  assert.strictEqual(a1.pendingUntil.toMillis(), NOW + 10 * 60000);
});

async function paidCart(f, mutateBeforePay) {
  const r = await C.reserveCart({...f, buyerId: "buyer", checkoutId: "co1", now: NOW, items: [{listingId: "a1"}, {listingId: "b1"}, {listingId: "c1"}]});
  const groups = P.groupBySeller(r.reserved).map((g) => ({...g, stripeAccountId: g.items[0].stripeAccountId}));
  const ship = {}; for (const g of groups) ship[g.sellerId] = P.groupShipping(g, {largeRateCents: [1401]});
  const t = P.cartTotals(groups, ship);
  await f.db.collection("checkouts").doc("co1").set({buyerId: "buyer", status: "open", paymentIntentId: "pi_1",
    items: r.reserved, groups: t.groups, totalCents: t.totalCents});
  for (const it of r.reserved) await f.db.collection("listings").doc(it.listingId).update({pendingPaymentIntentId: "pi_1"});
  if (mutateBeforePay) await mutateBeforePay(f);
  const stripe = fakeStripe();
  const res = await C.finalizeCart({...f, stripe, pi: {id: "pi_1", amount: t.totalCents, latest_charge: "ch_1", livemode: false, metadata: {checkoutId: "co1"}}});
  return {res, stripe, t};
}

test("finalizeCart: one order + one source_transaction transfer per seller; money adds up", async () => {
  const f = fakeDb(seed());
  const {res, stripe, t} = await paidCart(f);
  assert.deepStrictEqual(res.ok, ["a1", "b1", "c1"]);
  assert.strictEqual(res.refundCents, 0);
  assert.strictEqual(stripe.calls.transfers.length, 3);
  for (const x of stripe.calls.transfers) { assert.strictEqual(x.p.source_transaction, "ch_1"); assert.strictEqual(x.p.transfer_group, "co1"); }
  const byDest = Object.fromEntries(stripe.calls.transfers.map((x) => [x.p.destination, x.p.amount]));
  assert.deepStrictEqual(byDest, {acct_A: 10000 - 850, acct_B: 5000 - 425, acct_C: 20000 - 1700});
  const transferred = Object.values(byDest).reduce((a, b) => a + b, 0);
  assert.strictEqual(transferred + t.feeCents + t.shippingCents, t.totalCents);
  assert.strictEqual(f.docs.get("listings/b1").status, "sold");
  assert.ok(f.docs.has("orders/pi_1__A") && f.docs.has("orders/pi_1__B") && f.docs.has("orders/pi_1__C"));
  // idempotent: second finalize moves no money
  const again = await C.finalizeCart({...f, stripe, pi: {id: "pi_1", latest_charge: "ch_1", metadata: {checkoutId: "co1"}}});
  assert.strictEqual(again.already, true); assert.strictEqual(stripe.calls.transfers.length, 3);
});

test("item sold out mid-checkout: refunded (item + its shipping), no order, no transfer for that seller", async () => {
  const f = fakeDb(seed());
  const {res, stripe} = await paidCart(f, async (g) => {
    await g.db.collection("listings").doc("b1").update({status: "sold", pendingCheckoutId: "__DEL__", soldTo: "someoneElse"});
  });
  assert.deepStrictEqual(res.failed, [{listingId: "b1", reason: "sold"}]);
  assert.strictEqual(res.refundCents, 5000 + 1200);
  assert.strictEqual(stripe.calls.refunds[0].p.amount, 6200);
  assert.ok(!f.docs.has("orders/pi_1__B"));
  assert.deepStrictEqual(stripe.calls.transfers.map((x) => x.p.destination).sort(), ["acct_A", "acct_C"]);
});

test("refundCartItem: buyer refunded, ONLY that seller's transfer reversed (item - fee)", async () => {
  const f = fakeDb(seed());
  await paidCart(f);
  const stripe = fakeStripe();
  const o = f.docs.get("orders/pi_1__A");
  const r = await C.refundCartItem({...f, stripe, orderId: "pi_1__A", listingId: "a1"});
  assert.strictEqual(r.refundCents, 10000); assert.strictEqual(r.reversedCents, 9150);
  assert.strictEqual(stripe.calls.reversals.length, 1); assert.strictEqual(stripe.calls.reversals[0].id, o.transferId);
  assert.strictEqual(f.docs.get("orders/pi_1__A").status, "refunded");
  assert.strictEqual(f.docs.get("orders/pi_1__B").status, "paid");
});

test("disputes: one seller's amount -> only that seller; whole charge -> each seller their own payout; other -> manual", async () => {
  const f = fakeDb(seed());
  const {t} = await paidCart(f);
  const orders = ["A", "B", "C"].map((s) => ({id: "pi_1__" + s, ...f.docs.get("orders/pi_1__" + s)}));
  const one = C.disputeDebits({amount: 5000 + 1200}, orders, t.totalCents);
  assert.strictEqual(one.mode, "seller"); assert.deepStrictEqual(one.debits.map((d) => [d.sellerId, d.amountCents]), [["B", 4575]]);
  const all = C.disputeDebits({amount: t.totalCents}, orders, t.totalCents);
  assert.strictEqual(all.mode, "all"); assert.deepStrictEqual(all.debits.map((d) => d.amountCents), [9150, 4575, 18300]);
  assert.strictEqual(C.disputeDebits({amount: 777}, orders, t.totalCents).mode, "manual");
});

test("releaseCart cancels the payment first, then frees every hold", async () => {
  const f = fakeDb(seed());
  const r = await C.reserveCart({...f, buyerId: "buyer", checkoutId: "co1", now: NOW, items: [{listingId: "a1"}, {listingId: "b1"}]});
  await f.db.collection("checkouts").doc("co1").set({buyerId: "buyer", status: "open", paymentIntentId: "pi_9", items: r.reserved});
  const stripe = fakeStripe();
  const out = await C.releaseCart({...f, stripe, checkoutId: "co1"});
  assert.deepStrictEqual(stripe.calls.cancels, ["pi_9"]);
  assert.strictEqual(out.released, 2);
  assert.strictEqual(f.docs.get("listings/a1").status, "active");
  assert.ok(!("pendingCheckoutId" in f.docs.get("listings/a1")));
});

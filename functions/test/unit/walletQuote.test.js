// 2026-12-19 wallet sheet quotes + 18+/Terms wording (lib/walletQuote).
const test = require("node:test");
const assert = require("node:assert");
const WQ = require("../../lib/walletQuote");

function fakeDb() {
  const docs = new Map();
  return {docs, collection: (c) => ({doc: (id) => ({
    get: async () => ({exists: docs.has(c + "/" + id), data: () => docs.get(c + "/" + id)}),
    set: async (v) => { docs.set(c + "/" + id, v); },
  })})};
}
// Live engine stand-in: like the real carriers, a street raises the rate.
const RATES = {"60448": [839, 1025], "98104": [792, 912], "33101": [910, 1145]};
const engine = (calls) => async (addr) => {
  calls.push(addr);
  const r = RATES[addr.zip]; const c = addr.street1 ? r[1] : r[0];
  return {shippingCents: c, carrierCents: c, protectionCents: 0, insuredCents: 0, method: "live", carrier: "USPS", parcelKey: "clubs:single"};
};
const T0 = Date.UTC(2026, 11, 19, 15);

test("destination: wallet's partial address, Stripe or flat shape; US 5-digit only", () => {
  assert.deepStrictEqual(WQ.destination({address: {city: "Mokena", state: "il", postal_code: "60448-1234", country: "US"}}),
      {zip: "60448", state: "IL", city: "mokena", country: "US"});
  assert.deepStrictEqual(WQ.destination({postal_code: "98104"}), {zip: "98104", state: "", city: "", country: "US"});
  assert.strictEqual(WQ.destination({postal_code: "M5V 2T6", country: "CA"}), null);
  assert.strictEqual(WQ.destination({postal_code: "604"}), null);
  assert.strictEqual(WQ.destination(null), null);
});

test("rateAddress never sends a street (the sheet doesn't have one)", () => {
  assert.deepStrictEqual(WQ.rateAddress({zip: "60448", state: "IL", city: "mokena"}), {city: "mokena", state: "IL", zip: "60448", country: "US"});
});

for (const [zip, city, state] of [["60448", "Mokena", "IL"], ["98104", "Seattle", "WA"], ["33101", "Miami", "FL"]]) {
  test(`${city} ${state} ${zip}: the price shown in the sheet is the price used at Pay, though the street rate is higher`, async () => {
    const db = fakeDb(); const calls = [];
    const dest = WQ.destination({address: {city, state, postal_code: zip}});
    const {id, q} = await WQ.quote(db, {listingId: "L1", itemCents: 8000, dest, nowMs: T0, price: engine(calls)});
    assert.strictEqual(q.shippingCents, RATES[zip][0]);
    const atPay = await WQ.use(db, {id, listingId: "L1", itemCents: 8000, nowMs: T0 + 60e3,
      shipTo: {name: "B", address: {line1: "12 Elm St", city, state, postal_code: zip, country: "US"}}});
    assert.strictEqual(atPay.shippingCents, RATES[zip][0]);
    assert.ok(atPay.shippingCents < RATES[zip][1], "the street rate would have been higher");
    assert.strictEqual(calls.length, 1);
    assert.ok(!calls[0].street1);
  });
}

test("same listing, total and place within 30 min: no second carrier call", async () => {
  const db = fakeDb(); const calls = []; const dest = WQ.destination({postal_code: "60448", state: "IL", city: "Mokena"});
  const a = await WQ.quote(db, {listingId: "L1", itemCents: 8000, dest, nowMs: T0, price: engine(calls)});
  const b = await WQ.quote(db, {listingId: "L1", itemCents: 8000, dest, nowMs: T0 + 29 * 60e3, price: engine(calls)});
  assert.strictEqual(a.id, b.id); assert.strictEqual(calls.length, 1);
  await WQ.quote(db, {listingId: "L1", itemCents: 8000, dest, nowMs: T0 + 31 * 60e3, price: engine(calls)});
  assert.strictEqual(calls.length, 2, "expired → priced again");
});

test("a saved quote is refused for another ZIP, state, listing, total, after 30 min, or a forged id", async () => {
  const db = fakeDb(); const dest = WQ.destination({postal_code: "60448", state: "IL", city: "Mokena"});
  const {id} = await WQ.quote(db, {listingId: "L1", itemCents: 8000, dest, nowMs: T0, price: engine([])});
  const ship = (zip, state) => ({address: {line1: "1 A St", city: "X", state, postal_code: zip}});
  const use = (o) => WQ.use(db, {id, listingId: "L1", itemCents: 8000, shipTo: ship("60448", "IL"), nowMs: T0 + 1000, ...o});
  assert.ok(await use({}));
  assert.strictEqual(await use({shipTo: ship("98104", "WA")}), null);
  assert.strictEqual(await use({shipTo: ship("60448", "WA")}), null);
  assert.strictEqual(await use({listingId: "L2"}), null);
  assert.strictEqual(await use({itemCents: 16000}), null);
  assert.strictEqual(await use({nowMs: T0 + WQ.TTL_MS}), null);
  assert.strictEqual(await use({id: "wq_nothere000000000000000000"}), null);
  assert.strictEqual(await use({id: "../users/x"}), null);
});

test("engine failure surfaces (the client then falls back to the card form)", async () => {
  const db = fakeDb(); const dest = WQ.destination({postal_code: "60448"});
  await assert.rejects(WQ.quote(db, {listingId: "L1", itemCents: 8000, dest, nowMs: T0, price: async () => { throw new Error("unavailable"); }}));
  assert.strictEqual(db.docs.size, 0, "nothing saved");
});

test("18+/Terms wording: only known versions are recorded", () => {
  assert.strictEqual(WQ.ageVersion("co-2026-12-19"), "co-2026-12-19");
  assert.match(WQ.AGE_TEXT["co-2026-12-19"], /^By paying, you confirm you're 18 or older and agree to the Terms\.$/);
  for (const v of ["", "co-1999", "__proto__", "toString", null, 5]) assert.strictEqual(WQ.ageVersion(v), null);
});

"use strict";
// Monthly shipping rate check (2026-12-24, founder). READ-ONLY.
//
//   shippingRateCheck   the 17th of every month, 07:00 America/Chicago
//     (USPS's 2027 prices start January 17.)
//     Quotes every flat box from two real sellers' ship-from addresses to
//     big cities and remote mainland ZIPs, works out what TeeBox keeps on
//     each order at the flat prices in the code, and emails ops ONLY when a
//     row is under $0.50. The summary is saved in shippingRateChecks/{date}.
//
// It buys nothing, changes no price and writes to no listing or order.

const {onSchedule} = require("firebase-functions/v2/scheduler");
const {defineSecret} = require("firebase-functions/params");
const {logger} = require("firebase-functions");
const admin = require("firebase-admin");
const SP = require("./lib/shippingParcels");
const P = require("./lib/shippingPrice");
const {computeFees} = require("./lib/fees");
const {RESEND_API_KEY, sendEmail} = require("./lib/email");

const SHIPPO_API_KEY = defineSecret("SHIPPO_API_KEY");
const ALERT_UNDER_CENTS = 50;
// Sellers whose ship-from is used as the origin (Blake's Golf Shop, Bay Golf Exchange).
const ORIGIN_SELLERS = ["9Kru2AOD7ldOqHmhGpKQLjhXYCl2", "lH4T9H5Ox2ep4mEMmMsSC40f5HS2"];
const A = (city, state, zip, street1, remote) => ({name: "Rate check", street1: street1 || "100 Main St", city, state, zip, country: "US", remote: !!remote});
const DESTINATIONS = [
  A("Chicago", "IL", "60602", "121 N LaSalle St"), A("Los Angeles", "CA", "90012", "200 N Spring St"),
  A("New York", "NY", "10118", "350 5th Ave"), A("Miami", "FL", "33130", "73 W Flagler St"), A("Seattle", "WA", "98104", "600 4th Ave"),
  A("Ekalaka", "MT", "59324", "", true), A("Lusk", "WY", "82225", "", true), A("Jackman", "ME", "04945", "", true),
  A("Marfa", "TX", "79843", "", true), A("Copper Harbor", "MI", "49918", "", true), A("Tonopah", "NV", "89049", "", true),
];
// One listing per flat box; the flat price and parcel come from the same code checkout uses.
const BOXES = [
  ["Club box, 42 in", {cat: "clubs", specCategory: "wedge", title: "Wedge", specs: {length: "35"}}],
  ["Club box, 48 in", {cat: "clubs", specCategory: "wedge", title: "Wedge"}],
  ["Wood box", {cat: "clubs", specCategory: "driver", title: "Driver"}],
  ["Shafts", {cat: "shafts", title: "Shaft"}],
  ["Balls", {cat: "balls", title: "Balls"}],
  ["Shoes", {cat: "shoes", title: "Shoes"}],
  ["Apparel", {cat: "apparel", title: "Polo"}],
  ["Head covers", {cat: "headcovers", title: "Head cover"}],
  ["Accessories", {cat: "accessories", title: "Accessory"}],
];
const ITEM_CENTS = [1000, 2500, 5000, 10000, 50000];

// Pure. quotes = [{box, flatCents, origin, dest, remote, labelCents}].
// Every price x seller tier x payment method. `netCents` is at the flat
// price; `ruleNetCents` is after the live check that reprices a losing order.
function rowsFor(quotes, cfg) {
  const rows = [];
  for (const q of quotes) {
    if (!Number.isFinite(q.labelCents) || !Number.isFinite(q.flatCents)) continue;
    for (const itemCents of ITEM_CENTS) {
      for (const tier of ["free", "pro"]) {
        for (const pay of ["card", "paylater"]) {
          const feeCents = computeFees(itemCents, tier).platformFeeCents;
          const prot = SP.protectionFor(itemCents, cfg).protectionCents;
          const payArgs = pay === "card" ? {rateBps: 290, fixedCents: 30} : {};
          const base = {itemCents, feeCents, labelCents: q.labelCents, protectionCostCents: prot};
          const flatShip = q.flatCents + prot;
          const loses = P.wouldLoseMoney({...base, shippingCents: flatShip});
          const ship = loses ? Math.max(flatShip, P.costPlusCents(base)) : flatShip;
          rows.push({box: q.box, origin: q.origin, dest: q.dest, remote: !!q.remote, itemCents, tier, pay,
            flatCents: q.flatCents, labelCents: q.labelCents,
            netCents: P.netCents({...base, shippingCents: flatShip, ...payArgs}),
            repriced: loses, ruleNetCents: P.netCents({...base, shippingCents: ship, ...payArgs})});
        }
      }
    }
  }
  return rows;
}

// Pure. What the email says, or null when nothing is under the line.
// A flat price "needs to move" when a big-city row at that flat price is
// under the line; remote ZIPs are covered by the live check, so they are
// counted but only alert if the rule itself leaves a row under the line.
function summarize(rows) {
  const usd = (c) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toFixed(2)}`;
  const cityLow = rows.filter((r) => !r.remote && r.netCents < ALERT_UNDER_CENTS).sort((a, b) => a.netCents - b.netCents);
  const ruleLow = rows.filter((r) => r.ruleNetCents < ALERT_UNDER_CENTS && (r.remote || r.repriced)).sort((a, b) => a.ruleNetCents - b.ruleNetCents);
  const stats = {rows: rows.length, cityUnderLine: cityLow.length, cityBelowZero: cityLow.filter((r) => r.netCents < 0).length,
    remoteRepriced: rows.filter((r) => r.remote && r.repriced).length, afterRuleUnderLine: ruleLow.length,
    lowestCityCents: rows.filter((r) => !r.remote).reduce((m, r) => Math.min(m, r.netCents), Infinity),
    lowestAfterRuleCents: rows.reduce((m, r) => Math.min(m, r.ruleNetCents), Infinity)};
  if (!cityLow.length && !ruleLow.length) return {stats, lines: null};
  const lines = [];
  const byBox = {};
  for (const r of cityLow) {
    const b = byBox[r.box] || (byBox[r.box] = {n: 0, worst: r, maxLabel: 0, flat: r.flatCents});
    b.n++;
    if (r.netCents < b.worst.netCents) b.worst = r;
    b.maxLabel = Math.max(b.maxLabel, r.labelCents);
  }
  for (const [box, b] of Object.entries(byBox)) {
    lines.push(`${box}: flat ${usd(b.flat)}, highest city label ${usd(b.maxLabel)}. ${b.n} rows under $0.50; lowest ${usd(b.worst.netCents)} ` +
      `(${usd(b.worst.itemCents)} item, ${b.worst.tier === "pro" ? "Pro" : "Standard"}, ${b.worst.pay === "card" ? "card" : "pay later"}, ${b.worst.origin} to ${b.worst.dest}).`);
  }
  if (ruleLow.length) {
    const w = ruleLow[0];
    lines.push(`After the live-label check, ${ruleLow.length} rows are still under $0.50; lowest ${usd(w.ruleNetCents)} (${w.box}, ${w.origin} to ${w.dest}).`);
  }
  return {stats, lines};
}

// deps: {quote(listing, from, to) -> cents|null, origins: [{name, address}], cfg}
async function collect(deps) {
  const quotes = [];
  for (const [box, listing] of BOXES) {
    const flatCents = deps.flatFor(listing);
    for (const o of deps.origins) {
      for (const d of DESTINATIONS) {
        let labelCents = null;
        try {
          labelCents = await deps.quote(listing, o.address, d);
        } catch (_e) {
          labelCents = null;
        }
        quotes.push({box, flatCents, origin: o.name, dest: `${d.city} ${d.state}`, remote: d.remote, labelCents});
      }
    }
  }
  return quotes;
}

exports.shippingRateCheck = onSchedule({
  schedule: "0 7 17 * *",
  timeZone: "America/Chicago",
  secrets: [SHIPPO_API_KEY, RESEND_API_KEY],
  region: "us-central1",
  memory: "512MiB",
  timeoutSeconds: 540,
}, async () => {
  const apiKey = SHIPPO_API_KEY.value() || "";
  const SI = require("./shippoIntegration")._internal;
  const db = admin.firestore();
  const cfg = await SP.getShippingConfig(db);
  const origins = [];
  for (const uid of ORIGIN_SELLERS) {
    const s = await db.collection("users").doc(uid).get();
    const from = SI.normalizeAddress((s.exists ? s.data() : {}).shippingFrom);
    if (from && SI.addressIsComplete(from)) origins.push({name: `${from.city} ${from.state}`, address: from});
  }
  if (apiKey.length < 8 || !origins.length) {
    logger.error("shippingRateCheck: no Shippo key or no origin address");
    return;
  }
  const quotes = await collect({origins, cfg, flatFor: SI.flatShippingCentsFor,
    quote: async (listing, from, to) => {
      const q = await SI.quoteShippingCents(apiKey, listing, from, to, cfg, true);
      return q && !q.error && Number.isFinite(q.cents) ? q.cents : null;
    }});
  const rows = rowsFor(quotes, cfg);
  const {stats, lines} = summarize(rows);
  const noRate = quotes.filter((q) => q.labelCents == null).length;
  const day = new Date().toISOString().slice(0, 10);
  await db.collection("shippingRateChecks").doc(day).set({...stats, quotes: quotes.length, noRate, alerted: !!lines,
    at: admin.firestore.FieldValue.serverTimestamp()});
  logger.info("shippingRateCheck", {...stats, quotes: quotes.length, noRate, alerted: !!lines});
  // Silence would hide a broken check: half the quotes missing is also an email.
  const broken = noRate > quotes.length / 2;
  if (!lines && !broken) return;
  const body = broken ? [`The monthly rate check could not get ${noRate} of ${quotes.length} quotes. Prices were not checked.`] :
    ["Flat shipping prices that need a look (a row keeps TeeBox under $0.50):", ...lines,
      `${stats.rows} rows checked. Remote-ZIP rows repriced by the live check: ${stats.remoteRepriced}.`];
  await sendEmail({
    to: cfg.opsEmail,
    subject: broken ? "Shipping rate check could not run" : `Shipping rate check: ${lines.length} flat price${lines.length === 1 ? "" : "s"} to review`,
    text: body.join("\n"),
    html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#14301a">${body.map((l) => `<p style="margin:0 0 10px">${l.replace(/[&<>]/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;"}[c]))}</p>`).join("")}</div>`,
    category: "transactional",
    template: "ShippingRateCheck",
    idempotencyKey: `shipping-rate-check-${day}`,
  });
});

exports._internal = {rowsFor, summarize, collect, BOXES, DESTINATIONS, ALERT_UNDER_CENTS};

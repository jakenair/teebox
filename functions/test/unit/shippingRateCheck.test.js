"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {_internal: RC} = require("../../shippingRateCheck");
const SP = require("../../lib/shippingParcels");
const cfg = SP.SHIPPING_CONFIG_DEFAULTS;
const q = (o) => ({box: "Balls", flatCents: 1400, origin: "Boynton Beach FL", dest: "Chicago IL", remote: false, labelCents: 1077, ...o});

test("a healthy flat price sends nothing", () => {
  const rows = RC.rowsFor([q()], cfg);
  assert.equal(rows.length, 20);
  const s = RC.summarize(rows);
  assert.equal(s.lines, null); assert.ok(s.stats.lowestCityCents >= RC.ALERT_UNDER_CENTS);
});

test("a city label that leaves a row under $0.50 names the box, the flat price and the worst row", () => {
  const s = RC.summarize(RC.rowsFor([q({dest: "Los Angeles CA", labelCents: 1390})], cfg));
  assert.ok(s.lines && s.lines.length === 1);
  assert.match(s.lines[0], /^Balls: flat \$14\.00, highest city label \$13\.90\./);
  assert.ok(s.stats.cityUnderLine > 0);
});

test("remote ZIPs: a losing flat price is repriced by the rule and does not alert on its own", () => {
  const rows = RC.rowsFor([q({dest: "Ekalaka MT", remote: true, labelCents: 2342})], cfg);
  assert.ok(rows.every((r) => r.ruleNetCents > 0)); assert.ok(rows.some((r) => r.repriced && r.netCents < 0));
  const s = RC.summarize(rows);
  assert.ok(s.stats.remoteRepriced >= 10); assert.equal(s.lines, null);
  assert.equal(s.stats.cityUnderLine, 0);
});

test("collect: one quote per box, origin and destination; a failed quote is kept as missing", async () => {
  let n = 0;
  const quotes = await RC.collect({origins: [{name: "A", address: {}}, {name: "B", address: {}}], cfg, flatFor: () => 1400,
    quote: async () => { n++; if (n === 1) throw new Error("down"); return 1000; }});
  assert.equal(quotes.length, RC.BOXES.length * 2 * RC.DESTINATIONS.length);
  assert.equal(quotes[0].labelCents, null);
  assert.equal(RC.rowsFor(quotes, cfg).length, (quotes.length - 1) * 20);
});

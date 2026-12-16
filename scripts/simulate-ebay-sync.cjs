"use strict";
// Offline simulation of the hourly eBay sync (functions/lib/baygolfSync.js): the real runSync against an in-memory
// store and a pretend eBay. No network, no Firebase. Used to pick PER_RUN and DAILY_CAP.
//   node scripts/simulate-ebay-sync.cjs
const path = require("path");
const S = require(path.join(__dirname, "../functions/lib/baygolfSync.js"));
const {EBAY_SELLERS} = require(path.join(__dirname, "../functions/lib/ebaySource.js"));
const [BG, GIM] = EBAY_SELLERS;
const DAYS = 5; const CHECK_MS = 450; const READS_MS = 20e3; // measured in the live logs 12-14
const T0 = Date.parse("2026-12-15T08:05:00Z"); // 00:05 Pacific

function world(bg, bgHot, gim, gimHot, seeded) {
  const docs = new Map(); let clock = T0;
  const ts = (m) => ({toMillis: () => m});
  const NOWTS = {}; const DEL = {};
  const FieldValue = {serverTimestamp: () => NOWTS, delete: () => DEL, increment: (n) => ({inc: n})};
  const merge = (cur, d) => { const o = {...(cur || {})}; for (const [k, v] of Object.entries(d)) {
    if (v === DEL) delete o[k]; else if (v === NOWTS) o[k] = ts(clock); else if (v && v.inc) o[k] = (o[k] || 0) + v.inc;
    else if (k === "by") o.by = merge(o.by, v); else o[k] = v; } return o; };
  const ref = (p) => ({path: p, id: p.split("/").pop(), get: async () => ({data: () => docs.get(p)}),
    set: async (d, o) => { docs.set(p, merge(o && o.merge ? docs.get(p) : {}, d)); }});
  const bySeller = new Map([[BG.uid, []], [GIM.uid, []]]);
  const add = (s, i, hot, tag) => { const l = {sellerId: s.uid, status: "active", ask: hot ? 90 : 30, ebaySourceItemId: String((s === BG ? 1e11 : 2e11) + i)};
    const id = `${tag}${i}`; bySeller.get(s.uid).push({id, ref: ref("listings/" + id), data: () => l});
    // Already running: last checks spread over the old 24 h pace. Not seeded = a brand-new import, all due at once.
    if (seeded || s === BG) docs.set("baygolfEbaySync/" + id, {lastCheckedAt: ts(T0 - ((i * 7919) % 1000) / 1000 * (hot ? 3 : 24) * 3600e3)}); };
  for (let i = 0; i < bg; i++) add(BG, i, i < bgHot, "b");
  for (let i = 0; i < gim; i++) add(GIM, i, i < gimHot, "g");
  const db = {doc: ref, collection: (c) => {
    let uid = null; const q = {where: (f, op, v) => { if (f === "sellerId") uid = v; return q; }, get: async () => ({docs: c === "listings" ? bySeller.get(uid) : []}), add: async () => {}};
    return q; }};
  return {docs, db, FieldValue, get clock() { return clock; }, set clock(v) { clock = v; }};
}

async function simulate(name, o) {
  const w = world(o.bg, o.bgHot, o.gim, o.gimHot, o.seeded !== false);
  const hot = new Set(); const last = new Map(); const gaps = {}; const perDay = {}; const runs = []; let capped = 0; let dayCapped = 0;
  const firstDay = S.dayKey(T0);
  for (let h = 0; h < DAYS * 24; h++) {
    const now = T0 + h * 3600e3; w.clock = now + READS_MS;
    // Other users of the same eBay budget.
    if (o.other && h % 24 === 12) await S.countCalls(w.db, w.FieldValue, o.other, "publish", now);
    const r = await S.runSync({db: w.db, FieldValue: w.FieldValue, now: () => now, clock: () => w.clock,
      checkItem: async (id) => { w.clock += CHECK_MS;
        const shop = id[0] === "1" ? "Bay Golf" : "Gimmie"; const n = Number(id.slice(1)); const isHot = n < (shop === "Gimmie" ? o.gimHot : o.bgHot);
        const k = `${shop} ${isHot ? "hot" : "cold"}`;
        if (last.has(id) && h >= 48) (gaps[k] = gaps[k] || []).push((w.clock - last.get(id)) / 3600e3); // settled days only
        last.set(id, w.clock); hot.add(id); return {state: "ok", priceCents: 1e6}; }}, {perRun: o.perRun, dailyCap: o.dailyCap});
    runs.push(r.checked); if (/per-run/.test(r.stoppedBy || "")) capped++; if (/daily cap/.test(r.stoppedBy || "")) dayCapped++;
  }
  for (const [k, v] of w.docs) if (k.includes("/_budget_")) perDay[k.slice(-10)] = v.calls;
  const days = Object.entries(perDay).filter(([d]) => d >= firstDay).map(([, v]) => v).slice(0, DAYS);
  console.log(`\n${name}\n  per run ${o.perRun || S.PER_RUN}, daily cap ${o.dailyCap || S.DAILY_CAP}`);
  console.log(`  calls per day: ${days.join(", ")} | left for checkout and imports on the busiest day: ${5000 - Math.max(...days)}`);
  console.log(`  busiest run: ${Math.max(...runs)} checks (about ${Math.round((READS_MS + Math.max(...runs) * CHECK_MS) / 1000)} s) | runs that hit the per-run cap: ${capped}/${runs.length} | the daily cap: ${dayCapped}/${runs.length}`);
  for (const [k, g] of Object.entries(gaps).sort()) { g.sort((a, b) => a - b); console.log(`  ${k.padEnd(13)} time between checks, hours: typical ${g[g.length >> 1].toFixed(1)}, 95% within ${g[Math.floor(g.length * 0.95)].toFixed(1)}, longest ${g[g.length - 1].toFixed(1)}`); }
}

(async () => {
  const base = {bg: 1012, bgHot: 81, gim: 190, gimHot: 30};
  await simulate("1. Bay Golf alone (today's shop, new pace)", {...base, gim: 0, gimHot: 0});
  await simulate("2. Expected: Bay Golf + Gimmie, 30 Gimmie hot; Gimmie brand new so all due at once", {...base, seeded: false});
  await simulate("3. Same, with the old per-run 150", {...base, seeded: false, perRun: 150});
  await simulate("4. Heavy: 160 Bay Golf hot, 95 Gimmie hot", {...base, bgHot: 160, gimHot: 95});
  await simulate("5. Worst: all 190 Gimmie hot", {...base, gimHot: 190});
  await simulate("6. Expected, plus an import day using 600 calls at noon Pacific", {...base, other: 600});
  await simulate("7. Beyond the limits: 400 Bay Golf hot, 190 Gimmie hot (neither may starve)", {...base, bgHot: 400, gimHot: 190});
})();

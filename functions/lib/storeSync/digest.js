"use strict";
// The seller's daily store-sync email (2026-12-17): one per seller and source,
// from the last day of storeSyncLog. Pure grouping here; sending is in ebayStoreSync.js.
const {NAME} = require("./policy");

const KINDS = ["added", "held", "removed", "price"];

/** rows -> [{uid, source, ctx: {source, added, held, removed, price}}]. Pure. */
function group(rows) {
  const by = new Map();
  for (const r of rows) {
    if (!r || !r.uid || !NAME[r.source] || !KINDS.includes(r.kind)) continue;
    const k = r.uid + "|" + r.source;
    if (!by.has(k)) by.set(k, {uid: r.uid, source: r.source, ctx: {source: NAME[r.source], added: [], held: [], removed: [], price: []}, seen: new Set()});
    const g = by.get(k);
    const key = r.kind + "|" + (r.itemId || r.title); // one line per item and kind
    if (g.seen.has(key)) continue;
    g.seen.add(key);
    g.ctx[r.kind].push({title: r.title, reason: r.reason || null});
  }
  return [...by.values()].map(({uid, source, ctx}) => ({uid, source, ctx}));
}

module.exports = {group, KINDS};

"use strict";
// What people search for, for the Admin section's Popular tab (2026-12-17).
// One counter per term per Central day: searchTerms/{day}_{hash} =
// {day, term, n, results, lastAt}. Nothing about who searched is kept, and a
// search that looks like an email address or phone number is never stored.
const crypto = require("crypto");
const {ctDate} = require("./dailyDigestCore");

const COLLECTION = "searchTerms";
const PER_MINUTE = 120; // per server instance, so a script can't run up writes
let bucket = {minute: 0, n: 0};

/** The form a search is counted under, or "" when it must not be stored; pure. */
function termOf(q) {
  const t = String(q || "").normalize("NFKC").toLowerCase().replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim();
  if (t.length < 2 || t.length > 60 || !/[a-z0-9]/.test(t)) return "";
  if (/@|https?:|www\./.test(t) || /(\d[\s().-]*){10,}/.test(t)) return "";
  return t;
}

/**
 * Count one finished search. Never throws.
 * @return {Promise<boolean>} true when it was written
 */
async function record(admin, {q, results, now = Date.now()}) {
  const term = termOf(q);
  if (!term) return false;
  const minute = Math.floor(now / 6e4);
  if (bucket.minute !== minute) bucket = {minute, n: 0};
  if (++bucket.n > PER_MINUTE) return false;
  try {
    const day = ctDate(now);
    const id = `${day}_${crypto.createHash("sha256").update(term).digest("hex").slice(0, 20)}`;
    const FV = admin.firestore.FieldValue;
    await admin.firestore().collection(COLLECTION).doc(id)
        .set({day, term, n: FV.increment(1), results: Number(results) || 0, lastAt: FV.serverTimestamp()}, {merge: true});
    return true;
  } catch (_e) {
    return false;
  }
}

/** Daily counters -> top terms and zero-result terms; pure. */
function summarize(rows) {
  const by = new Map();
  for (const r of rows) {
    const cur = by.get(r.term) || {term: r.term, n: 0, results: 0, day: ""};
    cur.n += Number(r.n) || 0;
    if (String(r.day) >= cur.day) { cur.day = String(r.day); cur.results = Number(r.results) || 0; }
    by.set(r.term, cur);
  }
  const all = [...by.values()].map(({term, n, results}) => ({term, n, results})).sort((a, b) => b.n - a.n || a.term.localeCompare(b.term));
  return {top: all.slice(0, 25), none: all.filter((t) => !t.results).slice(0, 25), total: all.reduce((a, t) => a + t.n, 0)};
}

module.exports = {COLLECTION, termOf, record, summarize, _reset: () => { bucket = {minute: 0, n: 0}; }};

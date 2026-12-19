/**
 * functions/lib/social/dates.js — America/Chicago day math for the social sync.
 * Days are "YYYY-MM-DD" strings in Central time. Pure, no I/O.
 */
"use strict";
const TZ = "America/Chicago";
const DAY_MS = 864e5;
const fmtDate = new Intl.DateTimeFormat("en-CA", {timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"});
const fmtHour = new Intl.DateTimeFormat("en-US", {timeZone: TZ, hour: "2-digit", hourCycle: "h23"});

/** Central calendar date of an epoch ms. */
function ctDate(ms) { return fmtDate.format(new Date(ms)); }

/** "YYYY-MM-DD" + n days (calendar math, DST-free). */
function addDays(date, n) { return new Date(Date.parse(`${date}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10); }

/** Epoch ms of Central midnight at the start of `date` (DST-safe). */
function ctMidnight(date) {
  const base = Date.parse(`${date}T00:00:00Z`);
  for (const h of [5, 6]) {
    const ms = base + h * 36e5;
    if (ctDate(ms) === date && Number(fmtHour.format(new Date(ms))) === 0) return ms;
  }
  throw new Error("no Central midnight for " + date);
}

const unix = (ms) => Math.floor(ms / 1000);

/** Inclusive list of dates from..to, newest first. */
function dayList(from, to) {
  const out = [];
  for (let d = to; d >= from; d = addDays(d, -1)) out.push(d);
  return out;
}

/**
 * Split from..to (inclusive dates) into windows of at most maxDays days, newest
 * window first, so an early stop keeps the most recent data.
 * @return {Array<{from: string, to: string}>}
 */
function chunkDays(from, to, maxDays) {
  const out = [];
  let end = to;
  while (end >= from) {
    let start = addDays(end, -(maxDays - 1));
    if (start < from) start = from;
    out.push({from: start, to: end});
    end = addDays(start, -1);
  }
  return out;
}

/** since/until unix seconds covering the whole Central days from..to. */
function unixRange(from, to) { return {since: unix(ctMidnight(from)), until: unix(ctMidnight(addDays(to, 1)))}; }

/**
 * Graph insights stamp a daily value with the END of its day
 * ("2026-12-18T08:00:00+0000" = the day 2026-12-17). Returns the day it covers.
 */
function endTimeToDate(endTime) {
  const s = String(endTime || "");
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return null;
  return addDays(s.slice(0, 10), -1);
}

/** Graph timestamps use "+0000"; make them Date.parse-safe. */
function parseGraphTime(s) {
  if (!s) return null;
  const ms = Date.parse(String(s).replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return Number.isFinite(ms) ? ms : null;
}

module.exports = {TZ, DAY_MS, ctDate, addDays, ctMidnight, unix, dayList, chunkDays, unixRange, endTimeToDate, parseGraphTime};

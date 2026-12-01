#!/usr/bin/env node
/**
 * scripts/audit-sunday-nine.mjs
 *
 * Checks sunday-nine/players.json against PGA Tour season results, so a
 * result we forgot to enter is caught before a player reports it (2026-11-30:
 * all four 2026 majors were missing; Wyndham Clark was refused for
 * "2+ major wins").
 *
 * Source: the Wikipedia "<year> PGA Tour" schedule tables, which list each
 * official event's winner with his running career win count, e.g.
 *   |'''[[2026 U.S. Open (golf)|U.S. Open]]''' ... [[Wyndham Clark]]''' (5)
 *
 * It checks, for every winner in the seasons read:
 *   - he is in the database
 *   - his PGA Tour win total matches the latest running count
 *   - each major he won in these seasons is counted (at least that many)
 *   - The Players winner has Players = Y; the Tour Championship winner has
 *     FedEx/Tour Championship = Y
 *
 * It does NOT check Ryder/Presidents Cup rosters, LIV, world No. 1, the
 * Olympics, the U.S. Amateur or the NCAA champion: do those by hand after
 * each one (the list is printed at the end).
 *
 * Usage:  node scripts/audit-sunday-nine.mjs [--from=2023] [--to=2026]
 * Run it the Monday after each major, The Players and the Tour Championship,
 * and once a month for win totals. Fix the Google Sheet, re-export, rebuild,
 * then set data/sunday-nine/as-of.json to the day it came back clean.
 * Exit code 1 when anything differs. Read-only; changes nothing.
 */

import {readFileSync} from "node:fs";
import {dirname, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${k}=`));
  return a ? a.split("=")[1] : d;
};
const TO = Number(arg("to", new Date().getFullYear()));
const FROM = Number(arg("from", TO - 6));

const MAJORS = [
  [/Masters Tournament/i, 0, "the Masters"],
  [/PGA Championship/i, 1, "the PGA Championship"],
  [/U\.S\. Open/i, 2, "the U.S. Open"],
  [/Open Championship|The Open/i, 3, "The Open"],
];

// "Jäger" is entered as "Jaeger" in the sheet, "Højgaard" as "Hojgaard".
const translit = (s) => String(s).replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ø/g, "o").replace(/å/g, "a");
const norm = (s) => String(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/\(.*?\)/g, "").replace(/[^a-z ]+/g, " ").trim().split(/\s+/).sort().join(" ");

// Family-name-first spellings ("Im Sung-jae" for "Sungjae Im") share letters.
const letters = (s) => "~" + norm(s).replace(/ /g, "").split("").sort().join("");

function loadPlayers() {
  const {players, asOf} = JSON.parse(readFileSync(resolve(ROOT, "sunday-nine/players.json"), "utf8"));
  const by = new Map();
  for (const p of players) for (const n of [p.n, ...(p.aka || [])]) { by.set(norm(n), p); by.set(letters(n), p); }
  return {by, asOf, count: players.length};
}

/** One season page -> [{event, winners: [{names: [link, shown], wins}]}]; pure. */
export function parseSeason(wikitext) {
  const out = [];
  for (const row of wikitext.split(/\n\|-/)) {
    const winners = [];
    const re = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]'{0,3}\s*\((\d+)\)/g;
    let m;
    while ((m = re.exec(row))) winners.push({names: [m[1], m[2] || m[1]], wins: Number(m[3])});
    if (!winners.length) continue;
    const ev = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/.exec(row);
    if (!ev) continue;
    out.push({event: (ev[2] || ev[1]).trim(), winners});
  }
  return out;
}

async function season(year) {
  // 2013-14 to 2022-23 were wraparound seasons with a two-year page title.
  for (const title of [`${year}_PGA_Tour`, `${year - 1}–${String(year).slice(2)}_PGA_Tour`]) {
    const url = `https://en.wikipedia.org/w/index.php?title=${encodeURIComponent(title)}&action=raw`;
    const r = await fetch(url, {headers: {"User-Agent": "sunday-nine-audit/1.0"}});
    if (r.status === 404) continue;
    if (!r.ok) throw new Error(`${year}: HTTP ${r.status} from Wikipedia`);
    const rows = parseSeason(await r.text());
    if (rows.length) return rows;
  }
  return [];
}

async function main() {
  const {by, asOf, count} = loadPlayers();
  const find = (w) => by.get(norm(w.names[0])) || by.get(norm(w.names[1])) ||
    by.get(norm(translit(w.names[0]))) || by.get(norm(translit(w.names[1]))) ||
    by.get(letters(w.names[0])) || by.get(letters(w.names[1]));
  const findings = [];
  const latestWins = new Map(); // player id -> {wins, year, event}
  const majors = new Map(); // "id|slot" -> [years]
  let events = 0;
  for (let y = FROM; y <= TO; y++) {
    const rows = await season(y);
    if (!rows.length) { findings.push(`${y}: no results found on the season page (page layout changed?)`); continue; }
    events += rows.length;
    for (const {event, winners} of rows) {
      for (const w of winners) {
        const p = find(w);
        if (!p) { findings.push(`${y} ${event}: winner ${w.names[1]} is not in the database (or is spelled differently)`); continue; }
        latestWins.set(p.id, {wins: w.wins, year: y, event, name: p.n, db: p.wins});
        const mj = MAJORS.find(([re]) => re.test(event));
        if (mj && !/Senior|Women/i.test(event)) {
          const k = `${p.id}|${mj[1]}`;
          majors.set(k, [...(majors.get(k) || []), y]);
          const have = p.maj[mj[1]];
          if (have < majors.get(k).length) {
            findings.push(`${p.n}: won ${mj[2]} in ${majors.get(k).join(", ")} but the database has ${have}`);
          }
        }
        if (/Players Championship/i.test(event) && p.pl !== "Y") findings.push(`${p.n}: won The Players in ${y} but Players is ${p.pl}`);
        if (/^Tour Championship/i.test(event) && p.fx !== "Y") findings.push(`${p.n}: won the Tour Championship in ${y} but FedEx/Tour Championship is ${p.fx}`);
      }
    }
  }
  for (const v of latestWins.values()) {
    if (v.db !== v.wins) findings.push(`${v.name}: PGA Tour wins is ${v.db} in the database, ${v.wins} after the ${v.year} ${v.event}`);
  }
  const uniq = [...new Set(findings)];
  console.log(`[sunday-nine audit] ${count} players, records dated ${asOf || "not set"}; seasons ${FROM}-${TO}, ${events} events read`);
  if (uniq.length) console.log("Differences:\n  " + uniq.join("\n  "));
  else console.log("No differences in majors, The Players, the Tour Championship or win totals.");
  console.log("Not checked here, do by hand: Ryder Cup and Presidents Cup rosters, LIV debuts, new world No. 1, " +
    "Olympic fields and medals, U.S. Amateur and NCAA individual champions.");
  process.exit(uniq.length ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error("[sunday-nine audit] failed: " + (e && e.message || e)); process.exit(2); });
}

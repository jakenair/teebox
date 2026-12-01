#!/usr/bin/env node
// Size budget for a web ship (2026-12-01). Run from the repo root:
//   node perf/size-budget.mjs            check against perf/size-budget.json
//   node perf/size-budget.mjs --update   write today's numbers as the budget
// Exit 1 when any line is over budget. Budgets start at today's sizes so
// nothing can get worse; lower them as performance work lands.
import {readFileSync, writeFileSync, existsSync} from "node:fs";
import {gzipSync} from "node:zlib";
import {fileURLToPath} from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const budgetPath = path.join(root, "perf", "size-budget.json");
const gz = (buf) => gzipSync(buf, {level: 9}).length;
const read = (rel) => readFileSync(path.join(root, rel));

const html = read("index.html");
const htmlText = html.toString("utf8");

// Same-origin scripts the home page loads, taken from the page itself so a
// new script tag is counted without editing this file.
const scripts = [...htmlText.matchAll(/<script[^>]+src=["'](\/?js\/[^"'?]+)(?:\?[^"']*)?["']/g)]
    .map((m) => m[1].replace(/^\//, ""))
    .filter((rel, i, all) => all.indexOf(rel) === i && existsSync(path.join(root, rel)));

const inlineCss = [...htmlText.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
    .reduce((n, m) => n + Buffer.byteLength(m[1]), 0);
const inlineJs = [...htmlText.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .reduce((n, m) => n + Buffer.byteLength(m[1]), 0);

const now = {
  "index.html gzip": gz(html),
  "inline CSS bytes": inlineCss,
  "inline script bytes": inlineJs,
  "home JS total gzip": scripts.reduce((n, rel) => n + gz(read(rel)), 0),
};
for (const rel of scripts) {
  const size = gz(read(rel));
  if (size > 15 * 1024) now[`${rel} gzip`] = size;
}

if (process.argv.includes("--update")) {
  writeFileSync(budgetPath, JSON.stringify(now, null, 2) + "\n");
  console.log(`Budget written to perf/size-budget.json (${Object.keys(now).length} lines).`);
  process.exit(0);
}
if (!existsSync(budgetPath)) {
  console.error("No perf/size-budget.json. Run with --update once to set it.");
  process.exit(1);
}
const budget = JSON.parse(readFileSync(budgetPath, "utf8"));
const kb = (n) => (n / 1024).toFixed(1) + " KB";
let over = 0;
for (const [name, size] of Object.entries(now)) {
  const limit = budget[name];
  if (limit == null) {
    console.log(`NEW   ${name}: ${kb(size)} (no budget yet; run --update to accept)`);
    over++;
    continue;
  }
  // 1% slack so a one-line fix doesn't fail the ship.
  const bad = size > limit * 1.01;
  if (bad) over++;
  const diff = size - limit;
  console.log(`${bad ? "OVER " : "ok   "} ${name}: ${kb(size)} (budget ${kb(limit)}, ${diff >= 0 ? "+" : ""}${kb(diff)})`);
}
if (over) {
  console.error(`\n${over} line(s) over budget. Shrink it, or accept the growth on purpose with --update and say why in the commit.`);
  process.exit(1);
}
console.log("\nSize budget: PASS");

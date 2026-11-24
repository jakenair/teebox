#!/usr/bin/env node
// Turns a legal draft (Markdown, or text saved from a .docx) into a page under
// /developers, in the docs' own style.
//
//   node scripts/gen-dev-legal.mjs terms             ~/path/api-terms.md      --updated 2026-11-30
//   node scripts/gen-dev-legal.mjs sandbox-agreement ~/path/sandbox.txt       --updated 2026-11-30
//   add --dry to print the page instead of writing it
//
// Understands: # / ## / ### headings, "1. Title" or "1.2 Title" lines and
// ALL-CAPS lines as headings in plain text, - and * bullets, 1. / a) lists in
// Markdown, **bold**, [text](https://... or /path) links. Everything else is a
// paragraph. All text is escaped; no HTML passes through.
//
// The page carries data-agreement-version from lib/partnerApplications.js, the
// version the request form stores with each application. New wording means a
// new version there and in developers/index.html.
import fs from "node:fs";
import path from "node:path";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

export const PAGES = {
  "terms": {title: "Seller API Terms", description: "The terms for using the TeeBox Seller API."},
  "sandbox-agreement": {title: "Sandbox Agreement", description: "The agreement for using the TeeBox Seller API sandbox."},
};
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inline(s) {
  return esc(s)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\(((?:https:\/\/|\/)[^\s)]+)\)/g, (_m, t, u) => `<a href="${u}">${t}</a>`);
}

/** Draft text → HTML body. `markdown` false = plain text from a .docx. */
export function toHtml(text, {markdown = true} = {}) {
  const out = [];
  let list = null; let para = [];
  const endPara = () => { if (para.length) { out.push(`<p>${inline(para.join(" "))}</p>`); para = []; } };
  const endList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  const item = (tag, t) => { endPara(); if (list !== tag) { endList(); out.push(`<${tag}>`); list = tag; } out.push(`<li>${inline(t)}</li>`); };
  const heading = (n, t) => { endPara(); endList(); out.push(`<h${n}>${inline(t)}</h${n}>`); };
  for (const raw of text.replace(/\r\n?/g, "\n").replace(/ /g, " ").split("\n")) {
    const line = raw.trim();
    let m;
    if (!line) { endPara(); continue; }
    if (markdown && (m = line.match(/^(#{1,3})\s+(.+)$/))) { if (m[1].length > 1) heading(m[1].length, m[2]); continue; } // the page has its own h1
    if ((m = line.match(/^[-*•]\s+(.+)$/))) { item("ul", m[1]); continue; }
    if (!markdown && line.length <= 80 && !/[.;:,]$/.test(line)) {
      if ((m = line.match(/^\d+\.\s+.+$/))) { heading(2, line); continue; }
      if ((m = line.match(/^\d+\.\d+\.?\s+.+$/))) { heading(3, line); continue; }
      if (/[A-Z]{3}/.test(line) && line === line.toUpperCase()) { heading(2, line.charAt(0) + line.slice(1).toLowerCase()); continue; }
    }
    if (markdown && (m = line.match(/^\d+[.)]\s+(.+)$/))) { item("ol", m[1]); continue; }
    endList();
    para.push(line);
  }
  endPara(); endList();
  return out.join("\n");
}

export function niceDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(Date.parse(iso + "T12:00:00Z"))) throw new Error("--updated YYYY-MM-DD is required");
  return new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", {timeZone: "UTC", year: "numeric", month: "long", day: "numeric"});
}

export function page(slug, text, {updated, version, markdown}) {
  const p = PAGES[slug];
  if (!p) throw new Error("page must be one of: " + Object.keys(PAGES).join(", "));
  const left = text.match(/\[(?:TBD|TODO|INSERT[^\]]*|DATE|COMPANY[^\]]*|\s*_+\s*)\]|\bDRAFT\b|\bLorem ipsum\b/i);
  if (left) throw new Error(`the draft still has a placeholder: "${left[0]}"`);
  const body = toHtml(text, {markdown});
  if (body.length < 400) throw new Error("the draft looks empty");
  const docs = fs.readFileSync(path.join(ROOT, "developers/partners/index.html"), "utf8");
  const css = docs.slice(docs.indexOf("<style>"), docs.indexOf("</style>") + 8);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>TeeBox ${p.title}</title>
<meta name="description" content="${p.description}" />
<meta name="theme-color" content="#0b1a0e" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="canonical" href="https://teeboxmarket.com/developers/${slug}/" />
<!-- Written by scripts/gen-dev-legal.mjs. -->
${css}
</head>
<body>
<header><div class="bar">
  <a class="logo" href="/">Tee<span>Box</span></a>
  <span class="right">For listing tools</span>
</div></header>
<main class="one" data-agreement-version="${esc(version)}">
<h1>${p.title}</h1>
<p>Version ${esc(version)}. Last updated ${niceDate(updated)}.</p>
${body}
</main>
<footer><a href="/">TeeBox</a> &middot; <a href="/developers/">Seller API</a> &middot; <a href="/terms.html">Terms</a> &middot; <a href="/privacy.html">Privacy</a></footer>
</body>
</html>
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const u = argv.indexOf("--updated");
  const updated = u < 0 ? "" : String(argv.splice(u, 2)[1] || "");
  const dry = argv.includes("--dry");
  const [slug, file] = argv.filter((a) => a !== "--dry");
  try {
    if (!slug || !file) throw new Error("usage: gen-dev-legal.mjs <terms|sandbox-agreement> <draft.md|draft.txt> --updated YYYY-MM-DD [--dry]");
    const {AGREEMENT} = require(path.join(ROOT, "functions/lib/partnerApplications"));
    const html = page(slug, fs.readFileSync(file, "utf8"), {updated, version: AGREEMENT.version, markdown: /\.(md|markdown)$/i.test(file)});
    if (dry) console.log(html);
    else {
      const out = path.join(ROOT, "developers", slug, "index.html");
      fs.mkdirSync(path.dirname(out), {recursive: true});
      fs.writeFileSync(out, html);
      console.log("wrote " + path.relative(ROOT, out));
    }
  } catch (e) { console.error(e.message); process.exit(1); }
}

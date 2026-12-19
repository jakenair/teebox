#!/usr/bin/env node
/**
 * scripts/sync-faq.mjs — render content/faq.json (THE FAQ source of truth)
 * into support.html.
 *
 *   node scripts/sync-faq.mjs           # write support.html
 *   node scripts/sync-faq.mjs --check   # exit 1 if support.html is stale (CI)
 *
 * Owns two regions of support.html:
 *   <!-- tb-faq:start --> … <!-- tb-faq:end -->        the page body (in <main>)
 *   <!-- tb-faq-ld:start --> … <!-- tb-faq-ld:end -->  FAQPage JSON-LD (in <head>)
 * Also stamps FAQ answers into other pages (2026-12-19, checkout's buyer
 * protection box in index.html): any region
 *   <!-- tb-faq-snippet:ITEM-ID:start --> … <!-- tb-faq-snippet:ITEM-ID:end -->
 * gets that item's answer, verbatim, so the two can't drift.
 * First run (no markers yet): the body region replaces everything inside
 * <main>, and the JSON-LD region goes just before </head>.
 * Idempotent: a second run changes nothing.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SRC = path.join(ROOT, 'content', 'faq.json');
const PAGE = path.join(ROOT, 'support.html');
const CHECK = process.argv.includes('--check');

const ID = /^[a-z0-9-]+$/;

export function loadFaq(file = SRC) {
  const faq = JSON.parse(fs.readFileSync(file, 'utf8'));
  const seen = new Set();
  const need = (cond, msg) => { if (!cond) throw new Error('faq.json: ' + msg); };
  need(faq.contact && faq.contact.html, 'contact.html missing');
  need(Array.isArray(faq.sections) && faq.sections.length, 'sections missing');
  for (const s of faq.sections) {
    need(ID.test(s.id || '') && !seen.has(s.id), `bad or duplicate section id "${s.id}"`); seen.add(s.id);
    need(s.title, `section ${s.id} has no title`);
    need(s.html || (Array.isArray(s.items) && s.items.length), `section ${s.id} has no html or items`);
    for (const it of s.items || []) {
      need(ID.test(it.id || '') && !seen.has(it.id), `bad or duplicate item id "${it.id}"`); seen.add(it.id);
      need(it.q && it.a, `item ${it.id} needs q and a`);
    }
  }
  return faq;
}

const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&mdash;/g, '—').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/\s+/g, ' ').trim();

export function renderBody(faq) {
  const out = [];
  out.push('<!-- tb-faq:start -->');
  out.push('<!-- Generated from content/faq.json by scripts/sync-faq.mjs. Edit the JSON, not this block. -->');
  out.push(`  <div class="contact-card" id="contact">\n    <h2>${faq.contact.title}</h2>\n    ${faq.contact.html}\n  </div>`);
  const nav = faq.sections.filter((s) => s.items || s.id === 'condition')
      .map((s) => `<a href="#${s.id}">${s.title}</a>`).join(' · ');
  out.push(`  <nav class="faq-toc" aria-label="On this page">${nav}</nav>`);
  for (const s of faq.sections) {
    const parts = [`  <section id="${s.id}">`, `    <h2>${s.title}</h2>`];
    if (s.html) parts.push('    ' + s.html);
    for (const it of s.items || []) {
      parts.push(`    <h3 id="${it.id}">${it.q}</h3>`);
      parts.push('    ' + it.a);
    }
    parts.push('  </section>');
    out.push(parts.join('\n'));
  }
  out.push('<!-- tb-faq:end -->');
  return out.join('\n\n');
}

export function renderJsonLd(faq) {
  const qa = faq.sections.flatMap((s) => (s.items || []).map((it) => ({
    '@type': 'Question', 'name': text(it.q), 'acceptedAnswer': {'@type': 'Answer', 'text': text(it.a)},
  })));
  const json = JSON.stringify({'@context': 'https://schema.org', '@type': 'FAQPage', 'mainEntity': qa}, null, 1)
      .replace(/</g, '\\u003c');
  return `<!-- tb-faq-ld:start -->\n<script type="application/ld+json">\n${json}\n</script>\n<!-- tb-faq-ld:end -->`;
}

export function apply(html, faq) {
  const body = renderBody(faq); const ld = renderJsonLd(faq);
  let out = html;
  const B = /<!-- tb-faq:start -->[\s\S]*?<!-- tb-faq:end -->/;
  if (B.test(out)) out = out.replace(B, () => body);
  else {
    const M = /(<main>)[\s\S]*?(<\/main>)/;
    if (!M.test(out)) throw new Error('support.html: no <main> found');
    out = out.replace(M, (_m, a, b) => `${a}\n\n${body}\n\n${b}`);
  }
  const L = /<!-- tb-faq-ld:start -->[\s\S]*?<!-- tb-faq-ld:end -->/;
  if (L.test(out)) out = out.replace(L, () => ld);
  else out = out.replace('</head>', () => `${ld}\n</head>`);
  return out;
}

const SNIPPET_PAGES = [path.join(ROOT, 'index.html')];
const SNIP = /(<!-- tb-faq-snippet:([a-z0-9-]+):start -->\n)[\s\S]*?(\n<!-- tb-faq-snippet:\2:end -->)/g;
/** Stamp every snippet region in `html` with its FAQ item's answer. */
export function applySnippets(html, faq, file = 'page') {
  const items = new Map(faq.sections.flatMap((s) => (s.items || []).map((it) => [it.id, it.a])));
  return html.replace(SNIP, (_m, a, id, b) => {
    if (!items.has(id)) throw new Error(`${file}: tb-faq-snippet "${id}" is not an item in content/faq.json`);
    return a + items.get(id) + b;
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const faq = loadFaq();
  const pages = [[PAGE, (h) => apply(h, faq)]].concat(SNIPPET_PAGES.filter((f) => fs.existsSync(f))
      .map((f) => [f, (h) => applySnippets(h, faq, path.basename(f))]));
  let stale = 0;
  for (const [file, fn] of pages) {
    const name = path.basename(file);
    const cur = fs.readFileSync(file, 'utf8');
    const next = fn(cur);
    if (CHECK) {
      if (next !== cur) { console.error(`✗ ${name} is out of date with content/faq.json — run: node scripts/sync-faq.mjs`); stale++; } else console.log(`✓ ${name} matches content/faq.json`);
    } else if (next === cur) console.log(`✓ ${name} already up to date`);
    else { fs.writeFileSync(file, next); console.log(`✓ ${name} written from content/faq.json`); }
  }
  if (stale) process.exit(1);
}

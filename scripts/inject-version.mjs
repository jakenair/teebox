#!/usr/bin/env node
/**
 * scripts/inject-version.mjs
 * ─────────────────────────────────────────────────────────────────────
 * Rewrite the `window.APP_VERSION = window.APP_VERSION || "dev"` line
 * in dist/index.html (and ios/App/App/public/index.html — same file
 * after the build:web cap-sync step) so the Sentry SDK can tag every
 * event with a real release identifier instead of the literal "dev".
 *
 * Source of truth for the version: root package.json `version` field.
 * Bump the version there before each deploy.
 *
 * Why a post-copy rewrite instead of a build-time template:
 *   index.html is hand-edited and served verbatim by GitHub Pages /
 *   Firebase Hosting. We don't run a JS bundler that could substitute
 *   env vars at build time. A trivial sed-style swap is the smallest
 *   addition to the existing `cp` pipeline.
 *
 * Idempotent: runs against dist/ which is rebuilt on every `npm run
 * build:web` from the source index.html, so the swap always happens
 * exactly once on the freshly copied file.
 *
 * Failure mode: if the placeholder line is missing (someone edited the
 * Sentry init block), we log a warning but exit 0 — the build should
 * not fail because of analytics plumbing.
 */

import {readFileSync, writeFileSync, existsSync} from "node:fs";
import {join} from "node:path";

const ROOT = process.cwd();
const PKG_PATH = join(ROOT, "package.json");
const TARGETS = [
  join(ROOT, "dist", "index.html"),
  join(ROOT, "ios", "App", "App", "public", "index.html"),
];

let version = "unknown";
try {
  const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8"));
  version = pkg.version || "unknown";
} catch (e) {
  console.warn(`[inject-version] could not read package.json: ${e.message}`);
}

// Pattern we look for in index.html (must stay in sync with the
// SENTRY CRASH REPORTING block at the top of <body>):
//   window.APP_VERSION = window.APP_VERSION || "dev";
// Strict match — exact spacing, exact quotes — so an accidental edit
// produces a "skipped" warning instead of silently rewriting a different
// assignment.
const PATTERN = /window\.APP_VERSION = window\.APP_VERSION \|\| "dev";/;
const REPLACEMENT = `window.APP_VERSION = ${JSON.stringify(version)};`;

let patched = 0;
for (const target of TARGETS) {
  if (!existsSync(target)) continue;
  const html = readFileSync(target, "utf8");
  if (!PATTERN.test(html)) {
    console.warn(
      `[inject-version] pattern not found in ${target} — skipped`);
    continue;
  }
  const next = html.replace(PATTERN, REPLACEMENT);
  writeFileSync(target, next);
  console.log(`[inject-version] ${target} → ${version}`);
  patched++;
}

if (patched === 0) {
  console.warn(
    "[inject-version] no files patched. Sentry will tag events with " +
    "release='teebox-web@dev' until this is fixed.");
}

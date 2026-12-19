#!/usr/bin/env node
// Builds public-web/: ONLY the files visitors may load, pixels kept.
// Allowlist on purpose: a new file or folder in the repo stays private until
// it is added here. (dist/ is the iPhone app's copy, with the pixels stripped;
// it is a different build and this script never touches it.)
//
//   node scripts/build-public.mjs            build public-web/
//   node scripts/build-public.mjs --list     print what would be published
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'public-web');

const FILES = [
  'CNAME', '.nojekyll', '404.html', 'index.html', 'about.html', 'acceptable-use.html', 'bingo.html',
  'bulk-upload.html', 'dmca.html', 'evans-scholars.html', 'offline.html', 'privacy.html', 'refunds.html',
  'round.html', 'support.html', 'terms.html', 'unsubscribe.html', 'robots.txt', 'sitemap.xml',
  'faq.html', 'help.html', 'returns.html', 'contact.html', // redirect stubs (2026-12-18)
  'manifest.webmanifest', 'sw.js', 'firebase-messaging-sw.js', 'bingo-courses.js', 'bingo-select.mjs',
  'fb-pixel.js', 'tt-pixel.js', 'apple-app-site-association', 'apple-touch-icon.png', 'email-logo.png',
  'favicon.svg', 'icon.svg', 'icon-maskable.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png',
];
const FOLDERS = ['.well-known', 'admin', 'assets', 'brand', 'developers', 'js', 'listing', 'reads',
  'settings', 'ship-from', 'shipping', 'sunday-nine', 'verify-email'];
// Inside an allowed folder, only these kinds of file are published.
const KINDS = /\.(html|css|js|mjs|json|svg|png|jpe?g|webp|avif|gif|ico|woff2?|ttf|txt|xml|webmanifest|mp4)$/i;
const NO_EXTENSION_OK = /^\.well-known\//;
const NEVER = /(^|\/)(package(-lock)?\.json|node_modules|test|tests)(\/|$)/;
// A published file may never contain one of these.
const SECRET = /(sk|rk)_(live|test)_[A-Za-z0-9]{20,}|whsec_[A-Za-z0-9+/=]{24,}|sk-ant-[A-Za-z0-9_-]{30,}|\bre_[A-Za-z0-9]{6,}_[A-Za-z0-9]{16,}|-----BEGIN (RSA |EC )?PRIVATE KEY-----/;

// Tracked files only, so nothing lying around on a laptop can slip in.
const tracked = execFileSync('git', ['-C', ROOT, 'ls-files', '-z']).toString().split('\0').filter(Boolean);
const publish = []; const skipped = [];
for (const f of tracked) {
  const top = f.split('/')[0];
  if (FILES.includes(f)) publish.push(f);
  else if (f.includes('/') && FOLDERS.includes(top)) {
    if (!NEVER.test(f) && (KINDS.test(f) || NO_EXTENSION_OK.test(f))) publish.push(f); else skipped.push(f);
  }
}
const missing = FILES.filter((f) => !tracked.includes(f));
if (missing.length) { console.error('✗ expected files are not in the repo: ' + missing.join(', ')); process.exit(1); }
if (process.argv.includes('--list')) { console.log(publish.join('\n')); process.exit(0); }

fs.rmSync(OUT, {recursive: true, force: true});
for (const f of publish) {
  const from = path.join(ROOT, f); const to = path.join(OUT, f);
  if (fs.lstatSync(from).isSymbolicLink()) { console.error('✗ symlink refused: ' + f); process.exit(1); }
  const buf = fs.readFileSync(from);
  if (SECRET.test(buf.toString('latin1'))) { console.error('✗ looks like a secret, nothing published: ' + f); process.exit(1); }
  fs.mkdirSync(path.dirname(to), {recursive: true});
  fs.writeFileSync(to, buf);
}
for (const bad of ['functions', 'scripts', 'firestore.rules', 'storage.rules', 'firebase.json', 'package.json', '.github', '.internal-docs', 'ios', 'android']) {
  if (fs.existsSync(path.join(OUT, bad))) { console.error('✗ private path in the build: ' + bad); process.exit(1); }
}
if (!fs.readFileSync(path.join(OUT, 'index.html'), 'utf8').includes('/fb-pixel.js')) { console.error('✗ the web pixel is missing'); process.exit(1); }
console.log(`✓ public-web/: ${publish.length} of ${tracked.length} tracked files`);
if (skipped.length) console.log('  left out of allowed folders: ' + skipped.join(', '));

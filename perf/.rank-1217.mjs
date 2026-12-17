// Before (live site) and after (this branch, real listings) for four brand searches. Read-only.
import {chromium} from 'playwright'; import http from 'http'; import fs from 'fs'; import path from 'path'; import {createRequire} from 'module';
const require = createRequire(import.meta.url); const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const admin = require(ROOT + '/functions/node_modules/firebase-admin'); admin.initializeApp({projectId: 'teebox-market'});
const {_search} = require(ROOT + '/functions/searchListings.js');
const OUT = process.argv[2]; fs.mkdirSync(OUT, {recursive: true});
const T = {'.html': 'text/html', '.txt': 'text/plain', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/json'};
const srv = http.createServer((q, r) => { let f = path.join(ROOT, decodeURIComponent(q.url.split('?')[0])); if (f.endsWith('/')) f += 'index.html'; if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); } r.writeHead(200, {'content-type': T[path.extname(f)] || 'application/octet-stream'}); fs.createReadStream(f).pipe(r); }).listen(8811);
const ALLOW = /^(localhost|teeboxmarket\.com|www\.gstatic\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|firestore\.googleapis\.com|firebasestorage\.googleapis\.com|firebaseinstallations\.googleapis\.com|storage\.googleapis\.com)$/;
const local = (url) => new Promise((ok) => { const u = new URL(url); let code = 200; const h = {}; const res = {set: (k, v) => { h[k] = v; return res; }, status: (c) => { code = c; return res; }, send: (b) => ok({status: code, headers: h, body: b}), json: (o) => ok({status: code, headers: h, body: JSON.stringify(o)})}; _search.handle({method: 'GET', query: Object.fromEntries(u.searchParams), get: () => ''}, res); });
const b = await chromium.launch();
for (const [side, base] of [['before', 'https://teeboxmarket.com'], ['after', 'http://localhost:8811']]) for (const [size, vp] of [['desktop', {width: 1440, height: 900}], ['phone', {width: 390, height: 844}]]) {
  const ctx = await b.newContext({viewport: vp, deviceScaleFactor: size === 'phone' ? 2 : 1, isMobile: size === 'phone', hasTouch: size === 'phone', serviceWorkers: 'block'});
  await ctx.route('**/*', async (r) => { const u = new URL(r.request().url());
    if (/\/searchListings$/.test(u.pathname)) return side === 'after' ? r.fulfill(await local(u.href)) : r.continue();
    return ALLOW.test(u.hostname) ? r.continue() : r.abort(); });
  await ctx.addInitScript(() => { try { localStorage.setItem('tb_dnsps', '1'); } catch (_e) {} });
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(String(e).slice(0, 120)));
  await p.goto(base + '/robots.txt');
  const bad = await p.evaluate(async () => { const r = []; for (const u of ['https://us-central1-teebox-market.cloudfunctions.net/capiRelay', 'https://connect.facebook.net/en_US/fbevents.js', 'https://analytics.tiktok.com/i18n/pixel/events.js', 'https://example.on.aws/x', 'https://example.cloud.run/x', 'https://example.run.app/x', 'https://js.stripe.com/v3/']) { try { await fetch(u, {mode: 'no-cors'}); r.push(u); } catch (_e) { /* blocked */ } } return r; });
  if (bad.length) { console.log('NOT BLOCKED', bad); process.exit(3); }
  for (const q of ['TaylorMade', 'Scotty', 'Ping', 'Callaway']) {
    await p.goto(`${base}/?view=browse&q=${q}`, {waitUntil: 'domcontentloaded'});
    await p.click('[data-action="welcome-skip"]', {timeout: 2500}).catch(() => {});
    await p.waitForSelector('#browseGrid .product-card', {timeout: 45000}); await p.waitForTimeout(3500);
    const s = await p.evaluate(() => ({count: document.getElementById('browseResCount').textContent, sort: document.getElementById('browseSort').value, chips: [...document.querySelectorAll('.browse-kind')].map((e) => e.textContent.trim()), wide: document.documentElement.scrollWidth > innerWidth, top: [...document.querySelectorAll('#browseGrid .product-card')].slice(0, 10).map((c) => c.innerText.replace(/\s+/g, ' ').slice(0, 90))}));
    console.log(`\n### ${side} ${size} ${q} | ${s.count} | sort ${s.sort} | ${s.chips.join(', ')}${s.wide ? ' | TOO WIDE' : ''}`); if (size === 'desktop') s.top.forEach((t, i) => console.log(i + 1, t));
    await p.screenshot({path: `${OUT}/${q.toLowerCase()}-${size}-${side}.png`});
    if (side === 'after' && q === 'Ping') { const chip = p.locator('.browse-kind').filter({hasText: 'Putters'}); const want = await chip.locator('.browse-kind-n').textContent(); await chip.click(); await p.waitForTimeout(1500);
      const r = await p.evaluate(() => ({count: document.getElementById('browseResCount').textContent, url: location.search, h: document.querySelector('.browse-kind').getBoundingClientRect().height})); console.log('TAP Putters', want, '->', JSON.stringify(r)); await p.screenshot({path: `${OUT}/ping-putters-${size}-after.png`});
      await p.reload({waitUntil: 'domcontentloaded'}); await p.waitForSelector('#browseGrid .product-card', {timeout: 45000}); await p.waitForTimeout(1500); console.log('RELOAD keeps', await p.evaluate(() => (document.querySelector('.browse-kind.active') || {}).textContent)); await p.locator('.browse-kind.active').click(); await p.waitForTimeout(800); console.log('TAP AGAIN', await p.evaluate(() => document.getElementById('browseResCount').textContent + ' ' + location.search)); }
  }
  console.log(side, size, 'page errors', errs.length, errs.slice(0, 2)); await ctx.close();
}
await b.close(); srv.close(); process.exit(0);

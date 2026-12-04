// Featured Shops on TeeBox: the logo band at the top of the home page.
//
// Shops come from the featuredShops collection (doc id = sellerId), managed
// at /admin/featured-shops. Only docs with active == true are public, and the
// section stays hidden until at least one has loaded, so adding, removing or
// reordering a shop needs no code change and no new build.
//
// Loaded as a module AFTER app-auth.js: it reuses the Firebase app that file
// initialised (getApp() from the same SDK URL) and never creates a second
// one. The band sits near the top, so the last list seen is kept in
// localStorage and drawn at once on the next visit (no jump when Firestore
// answers); the fresh list replaces it. Any failure leaves the section as it
// was and logs one warning.
//
// When one set of logos is wider than the screen, the set is drawn twice (the
// copy hidden from screen readers and the keyboard) and CSS scrolls the strip
// by half its width, forever. When it fits, the logos sit still and centred.
const SDK = 'https://www.gstatic.com/firebasejs/12.12.0/';
const MAX_SHOPS = 48;

const section = document.getElementById('featuredShops');
const rail = document.getElementById('featuredShopsRail');
const viewport = rail && rail.parentElement;
const CACHE_KEY = 'tb_featured_shops_v1';
const SPEED_PX_PER_S = 40;

// Local test hook: a page served over plain http from localhost may hand the
// loader its shops instead of Firestore. Never honoured on the live site or
// in the app (https / capacitor schemes).
const isLocalTest = location.protocol === 'http:' &&
  (location.hostname === 'localhost' || location.hostname === '127.0.0.1');

function logoSrc(raw) {
  try {
    const u = new URL(String(raw || ''), location.href);
    if (u.protocol === 'https:') return u.href;
    if (isLocalTest && u.origin === location.origin) return u.href;
  } catch (_e) { /* not a URL */ }
  return '';
}

function clean(list) {
  return (Array.isArray(list) ? list : [])
    .filter((s) => s && s.active === true && typeof s.sellerId === 'string' && s.sellerId &&
      typeof s.displayName === 'string' && s.displayName.trim())
    .map((s) => ({
      sellerId: s.sellerId,
      displayName: s.displayName.trim().slice(0, 60),
      logoUrl: logoSrc(s.logoUrl),
      sortOrder: Number.isFinite(Number(s.sortOrder)) ? Number(s.sortOrder) : 0,
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.displayName.localeCompare(b.displayName))
    .slice(0, MAX_SHOPS);
}

async function fetchShops() {
  if (isLocalTest && Array.isArray(window.__featuredShopsTestData)) return window.__featuredShopsTestData;
  const [{ getApp }, { getFirestore, collection, query, where, limit, getDocs }] = await Promise.all([
    import(SDK + 'firebase-app.js'),
    import(SDK + 'firebase-firestore.js'),
  ]);
  const snap = await getDocs(query(collection(getFirestore(getApp()), 'featuredShops'),
    where('active', '==', true), limit(MAX_SHOPS)));
  return snap.docs.map((d) => ({ ...d.data(), sellerId: d.id }));
}

function nameFallback(tile, name) {
  const span = document.createElement('span');
  span.className = 'shop-tile-name';
  span.textContent = name;
  tile.replaceChildren(span);
}

function tileFor(shop) {
  const a = document.createElement('a');
  a.className = 'shop-tile';
  a.href = '/?seller=' + encodeURIComponent(shop.sellerId);
  a.setAttribute('role', 'listitem');
  a.setAttribute('aria-label', shop.displayName);
  if (!shop.logoUrl) { nameFallback(a, shop.displayName); return a; }
  const img = document.createElement('img');
  img.alt = shop.displayName;
  img.decoding = 'async';
  // A logo that fails to load becomes the shop's name, never a broken image.
  img.addEventListener('error', () => nameFallback(a, shop.displayName), { once: true });
  img.src = shop.logoUrl;
  a.append(img);
  return a;
}

function readCache() {
  try { return clean(JSON.parse(localStorage.getItem(CACHE_KEY) || '[]').map((s) => ({ ...s, active: true }))); }
  catch (_e) { return []; }
}
function writeCache(shops) {
  try {
    if (shops.length) localStorage.setItem(CACHE_KEY, JSON.stringify(shops));
    else localStorage.removeItem(CACHE_KEY);
  } catch (_e) { /* private mode or full: draw without a cache */ }
}

// Marquee only when one set doesn't fit. Measured with the copy removed, so
// resizing in either direction gives the right answer.
function layout() {
  rail.classList.remove('is-marquee');
  rail.querySelectorAll('[data-copy]').forEach((n) => n.remove());
  const originals = Array.from(rail.children);
  if (!originals.length || rail.scrollWidth <= viewport.clientWidth) return;
  for (const n of originals) {
    const c = n.cloneNode(true);
    c.dataset.copy = '1';
    c.setAttribute('aria-hidden', 'true');
    c.setAttribute('tabindex', '-1');
    c.removeAttribute('role');
    rail.append(c);
  }
  rail.classList.add('is-marquee');
  const half = rail.scrollWidth / 2;
  rail.style.setProperty('--shops-duration', Math.max(12, Math.round(half / SPEED_PX_PER_S)) + 's');
}

let drawn = '';
function draw(shops) {
  const key = JSON.stringify(shops);
  if (key === drawn) return;
  drawn = key;
  if (!shops.length) { section.hidden = true; rail.replaceChildren(); return; }
  const tiles = shops.map(tileFor);
  rail.replaceChildren(...tiles);
  section.hidden = false;
  layout();
  // Logo widths are only known once they load; lay out again then.
  const imgs = tiles.map((t) => t.querySelector('img')).filter((i) => i && !i.complete);
  if (imgs.length) {
    Promise.all(imgs.map((i) => new Promise((r) => {
      i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true });
    }))).then(layout);
  }
}

let started = false;
async function load() {
  if (started) return;
  started = true;
  try {
    const shops = clean(await fetchShops());
    draw(shops);
    writeCache(shops);
  } catch (e) {
    console.warn('[featured-shops] not shown:', (e && (e.code || e.message)) || e);
  }
}

if (section && rail && viewport) {
  if (!isLocalTest) draw(readCache());
  let t = 0;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(() => { if (!section.hidden) layout(); }, 150);
  });
  // The band is near the top: fetch as soon as the page has settled.
  if ('requestIdleCallback' in window) requestIdleCallback(load, { timeout: 1500 });
  else setTimeout(load, 800);
}

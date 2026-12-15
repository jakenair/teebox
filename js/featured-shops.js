// Featured Shops on TeeBox: the full-width logo band under the hero (2.6.7; band 2026-12-13).
//
// Shops come from the featuredShops collection (doc id = sellerId), managed
// at /admin/featured-shops. Only docs with active == true are public, and the
// section stays hidden until at least one has loaded, so adding, removing or
// reordering a shop needs no code change and no new build.
//
// Loaded as a module AFTER app-auth.js: it reuses the Firebase app that file
// initialised (getApp() from the same SDK URL) and never creates a second
// one. Nothing is fetched until the browser is idle or the bottom of the page
// is near. Any failure leaves the section hidden and logs one warning.
const SDK = 'https://www.gstatic.com/firebasejs/12.12.0/';
const MAX_SHOPS = 48;

const section = document.getElementById('featuredShops');
const rail = document.getElementById('featuredShopsRail');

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

// One request per logo to learn its width:height (2026-12-13). The strip's
// loop distance is measured from the tiles, so the widths must be known before
// it is built. A logo that fails, or takes longer than 4 s, becomes the shop's
// name instead of a broken image. The files are then in the browser cache.
function measureLogo(shop) {
  if (!shop.logoUrl) return Promise.resolve(shop);
  return new Promise((done) => {
    const probe = new Image();
    const timer = setTimeout(() => { shop.logoUrl = ''; done(shop); }, 4000);
    probe.onload = () => {
      clearTimeout(timer);
      if (probe.naturalWidth > 0 && probe.naturalHeight > 0) shop.ratio = Math.min(6, Math.max(0.5, probe.naturalWidth / probe.naturalHeight));
      else shop.logoUrl = '';
      done(shop);
    };
    probe.onerror = () => { clearTimeout(timer); shop.logoUrl = ''; done(shop); };
    probe.src = shop.logoUrl;
  });
}

function nameFallback(tile, name) {
  const span = document.createElement('span');
  span.className = 'shop-tile-name';
  span.textContent = name;
  tile.replaceChildren(span);
}

// Shops whose logo stands alone: no name under it on hover or focus (founder
// 2026-12-15, It's a Gimmie 609). The link and image keep the name for screen
// readers. Kept here because the shop records accept a fixed set of fields.
const NO_CAPTION = new Set(['tvMKM6jWeif52EUPpLdoWKR1YT22']);

function tileFor(shop) {
  const a = document.createElement('a');
  a.className = NO_CAPTION.has(shop.sellerId) ? 'shop-tile no-caption' : 'shop-tile';
  a.href = '/?seller=' + encodeURIComponent(shop.sellerId);
  a.setAttribute('role', 'listitem');
  a.setAttribute('aria-label', shop.displayName);
  if (!shop.logoUrl) { nameFallback(a, shop.displayName); return a; }
  const img = document.createElement('img');
  img.alt = shop.displayName;
  img.decoding = 'async';
  // The band gives every logo the same height (CSS) and lets the width follow
  // the logo's own proportions. The real proportions go on the element so the
  // browser knows the width before the file arrives and the strip never jumps.
  img.width = Math.round(100 * (shop.ratio || 2));
  img.height = 100;
  img.style.setProperty('--r', String(Math.round((shop.ratio || 2) * 1000) / 1000));
  // A logo that fails to load becomes the shop's name, never a broken image.
  img.addEventListener('error', () => nameFallback(a, shop.displayName), { once: true });
  img.src = shop.logoUrl;
  a.append(img);
  return a;
}

// 2.6.7 (founder 2026-12-07): the row is a slow, continuous logo strip that
// loops without a gap (web only since r465). The set of tiles is repeated inside one
// group until the group is at least as wide as the row, and the group is shown
// twice; the track moves left by exactly one group, then starts over, so the
// seam never shows (3 shops at 1280 or 48). Hover or a finger on the strip
// pauses it; a tap opens that shop. prefers-reduced-motion keeps today's
// static row. Copies are hidden from screen readers and the tab order, so each
// shop is announced and focusable once.
const SPEED_PX_PER_S = 32;
const reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
let shopsCache = [];

function staticRow() {
  rail.classList.remove('is-marquee');
  rail.replaceChildren(...shopsCache.map(tileFor));
}

function copyOf(tile) {
  const c = tile.cloneNode(true);
  c.setAttribute('aria-hidden', 'true');
  c.setAttribute('tabindex', '-1');
  c.removeAttribute('role');
  const img = c.querySelector('img');
  if (img) img.addEventListener('error', () => nameFallback(c, c.getAttribute('aria-label') || ''), { once: true });
  return c;
}

function buildMarquee() {
  if (!shopsCache.length) return;
  if (reduceMotion && reduceMotion.matches) { staticRow(); return; }
  const width = rail.clientWidth;
  if (!width) return;
  const originals = shopsCache.map(tileFor);
  const track = document.createElement('div');
  track.className = 'shops-track';
  const group = document.createElement('div');
  group.className = 'shops-group';
  group.append(...originals);
  track.append(group);
  rail.classList.add('is-marquee');
  rail.replaceChildren(track);
  // One pass of the set, trailing gap included (the group's right padding).
  const setWidth = group.scrollWidth;
  if (!setWidth) return;
  const repeats = Math.max(0, Math.ceil(width / setWidth) - 1);
  for (let i = 0; i < repeats; i++) group.append(...originals.map(copyOf));
  const second = group.cloneNode(false);
  second.setAttribute('aria-hidden', 'true');
  second.append(...[...group.children].map(copyOf));
  track.append(second);
  const groupWidth = group.scrollWidth;
  track.style.setProperty('--shops-shift', `-${groupWidth}px`);
  track.style.setProperty('--shops-dur', `${Math.max(12, groupWidth / SPEED_PX_PER_S).toFixed(1)}s`);
}

let lastWidth = 0;
function render() {
  const w = rail.clientWidth;
  if (w === lastWidth && rail.classList.contains('is-marquee')) return;
  lastWidth = w;
  buildMarquee();
}

// A finger on the strip pauses it; it moves again a moment after release.
let resumeTimer = 0;
rail && rail.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse') return;
  clearTimeout(resumeTimer);
  rail.classList.add('is-paused');
}, { passive: true });
const resume = () => { clearTimeout(resumeTimer); resumeTimer = setTimeout(() => rail.classList.remove('is-paused'), 1500); };
rail && rail.addEventListener('pointerup', resume, { passive: true });
rail && rail.addEventListener('pointercancel', resume, { passive: true });

let started = false;
// Web only (r465): the iOS app never shows this row, so it never asks for the shops either.
function inApp() {
  try {
    return document.body.classList.contains('is-native') ||
      !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  } catch (_e) { return false; }
}

async function load() {
  if (started) return;
  started = true;
  if (inApp()) return;
  try {
    const shops = clean(await fetchShops());
    if (!shops.length) return;
    await Promise.all(shops.map(measureLogo));
    shopsCache = shops;
    section.hidden = false;
    staticRow(); // today's row first; the strip replaces it once there's a width
    requestAnimationFrame(render);
    if ('ResizeObserver' in window) new ResizeObserver(() => render()).observe(rail);
    if (reduceMotion && reduceMotion.addEventListener) reduceMotion.addEventListener('change', () => { lastWidth = 0; render(); });
  } catch (e) {
    console.warn('[featured-shops] not shown:', (e && (e.code || e.message)) || e);
  }
}

if (section && rail) {
  // Whichever comes first: the browser going idle, or the end of the page
  // coming near. The section itself is display:none until it has shops, so
  // the footer is the thing to watch.
  if ('requestIdleCallback' in window) requestIdleCallback(load, { timeout: 1500 });
  else setTimeout(load, 2500);
  const footer = document.querySelector('footer.tb-footer');
  if (footer && 'IntersectionObserver' in window) {
    // The app scrolls inside #app-scroll, the web scrolls the page.
    const box = document.getElementById('app-scroll');
    const scroller = box && /auto|scroll/.test(getComputedStyle(box).overflowY) ? box : null;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((en) => en.isIntersecting)) { io.disconnect(); load(); }
    }, { root: scroller, rootMargin: '800px 0px' });
    io.observe(footer);
  }
}

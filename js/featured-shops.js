// Featured Shops on TeeBox: the logo row at the bottom of the home page.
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
  img.loading = 'lazy';
  img.decoding = 'async';
  img.width = 120;
  img.height = 72;
  // A logo that fails to load becomes the shop's name, never a broken image.
  img.addEventListener('error', () => nameFallback(a, shop.displayName), { once: true });
  img.src = shop.logoUrl;
  a.append(img);
  return a;
}

let started = false;
async function load() {
  if (started) return;
  started = true;
  try {
    const shops = clean(await fetchShops());
    if (!shops.length) return;
    rail.replaceChildren(...shops.map(tileFor));
    section.hidden = false;
  } catch (e) {
    console.warn('[featured-shops] not shown:', (e && (e.code || e.message)) || e);
  }
}

if (section && rail) {
  // Whichever comes first: the browser going idle, or the end of the page
  // coming near. The section itself is display:none until it has shops, so
  // the footer is the thing to watch.
  if ('requestIdleCallback' in window) requestIdleCallback(load, { timeout: 5000 });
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

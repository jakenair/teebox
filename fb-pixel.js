// TeeBox — Meta Pixel loader. WEB ONLY.
//
// Served from the site root and referenced by every HTML page's <head>.
// Deliberately NOT copied into dist/ by build:web, so the iOS Capacitor
// bundle ships without any pixel code (the <script src> 404s harmlessly
// in-app). Native tracking = ATT prompt + Meta SDK, a separate decision.
//
// Belt-and-braces: even if this file ever lands in a native bundle, the
// guards below no-op it (Capacitor runtime present, or a non-http(s)
// scheme like capacitor://).
//
// PageView fires exactly ONCE per page load — the app is a SPA and no
// route-change PageView calls exist anywhere. Standard events are fired
// from index.html app code via fbTrack(), which guards on window.fbq
// (undefined natively, so every call no-ops there too). No PII is ever
// sent in event params.
//
// ── CONFIG ──────────────────────────────────────────────────────────────
// The Meta Pixel ID. Public by nature (every visitor's browser receives
// it) and ALREADY LIVE on teeboxmarket.com, so this is the real id, not a
// placeholder — a placeholder here would blank the live pixel. To point
// the site at a different pixel change it HERE, in the three <noscript>
// fallbacks (index.html, bingo.html, scripts/generate-listing-pages.mjs),
// and set META_PIXEL_ID on the CAPI functions (functions/metaCapi.js).
var TEEBOX_META_PIXEL_ID = '4535316483381655';
(function () {
  try {
    // Opt-outs FIRST (CCPA/CPRA "Do Not Sell or Share", privacy.html
    // §do-not-share): the toggle sets BOTH localStorage and a first-party
    // cookie (tb_dnsps=1) so the choice survives either store being
    // cleared. Honored before anything else, alongside the Global
    // Privacy Control browser signal.
    if (navigator.globalPrivacyControl === true) return;
    try { if (window.localStorage && localStorage.getItem('tb_dnsps') === '1') return; } catch (_e) {}
    if (/(^|;\s*)tb_dnsps=1(;|$)/.test(document.cookie || '')) return;
    if (window.Capacitor && window.Capacitor.isNativePlatform &&
        window.Capacitor.isNativePlatform()) return;
    if (!/^https?:$/.test(window.location.protocol)) return;
    // 2026-11-15: production host only. localhost, preview servers, test
    // harnesses and any mirror must never report to the prod pixel (Events
    // Manager listed 5 websites for this pixel).
    if (!/^(www\.)?teeboxmarket\.com$/.test(window.location.hostname)) return;
  } catch (_e) { /* guard errors → fail closed (no pixel) */ return; }

  // r262 (Phase 2): the loader body runs late (see "When to boot" below).
  // fbevents.js + the signals config are ~244KB and were competing with the
  // feed for bandwidth and main thread during boot; on a throttled phone
  // products did not paint until 10.5s. PageView still fires exactly once, a
  // beat later — which is how Meta's async snippet is designed to behave.
  const boot = function () {
  /* eslint-disable */
  !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?
  n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;
  n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;
  t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,
  document,'script','https://connect.facebook.net/en_US/fbevents.js');
  /* eslint-enable */

  // Automatic events off: they added SubscribedButtonClick and a second
  // PageView with no server copy and no dedup key. Must precede init.
  window.fbq('set', 'autoConfig', false, TEEBOX_META_PIXEL_ID);
  // ...and no automatic PageView on every SPA pushState (eid ob3_plugin-set_*).
  // Those had no server copy, so they doubled PageView and diluted dedup.
  // Listing opens are already covered by ViewContent. Must precede init too.
  window.fbq.disablePushState = true;
  window.fbq('init', TEEBOX_META_PIXEL_ID);
  // PageView carries an event_id so the Conversions API copy (sent by
  // fbRelayToServer in index.html, when present) dedupes against it. Static
  // pages (brand/, reads/, listing/) have no relay — pixel only, which is fine.
  var pvId = 'pv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  window.fbq('track', 'PageView', {}, { eventID: pvId });
  try {
    if (typeof window.fbRelayToServer === 'function') window.fbRelayToServer('PageView', pvId, {});
  } catch (_e) { /* measurement never breaks the page */ }
  // r386: replay events the app fired before this loader booted (fbTrack queues
  // them in index.html). Same event_id as their server copies.
  try {
    var pend = window.__fbqPending || []; window.__fbqPending = [];
    for (var i = 0; i < pend.length; i++) {
      var a = pend[i];
      if (a[3]) window.fbq(a[0], a[1], a[2], a[3]); else window.fbq(a[0], a[1], a[2]);
    }
  } catch (_e) { /* never */ }
  };
  // When to boot (2026-12-05, perf/defer-pixels). Until boot, every event the
  // app fires waits in window.__fbqPending (fbTrack in index.html queues it)
  // and is sent at boot with its original params and event id, so nothing is
  // lost by waiting. Boot happens at the FIRST of:
  //   a) the page's load event has fired AND, on the marketplace page, the
  //      catalog is ready ('teebox-listings-loaded', 12 s cap as before) —
  //      then an idle moment. Content pages (no grid) need only (a)'s load.
  //   b) a conversion event (anything but the browse events below) is queued —
  //      AddToCart, InitiateCheckout, Purchase, Lead, CompleteRegistration,
  //      ListItem… — so it is never held behind a slow page. Same idle hop.
  //   c) a 20 s hard cap, in case load never fires.
  // History: r262 idle, r262b after first card, 2026-12-03 after the catalog.
  // The catalog-ready trigger still fired while images and deferred scripts
  // were loading; waiting for load too keeps the ~0.8 s of pixel script work
  // (fbevents + signals config) out of start-up.
  try {
    const idle = (f, t) => {
      try { (window.requestIdleCallback || function (g) { setTimeout(g, t); })(f, {timeout: t}); }
      catch (_e) { setTimeout(f, t); }
    };
    let started = false;
    const go = function (t) { if (started) return; started = true; idle(boot, t || 3000); };
    window.addEventListener('tb-pixels-now', function () { go(1500); });
    // (b): watch the pending queue for conversion events.
    const BROWSE = { PageView: 1, ViewContent: 1, EngagedView: 1, Search: 1, AddToWishlist: 1 };
    const urgent = function (a) { return !!(a && a[1] && !BROWSE[a[1]]); };
    const fireNow = function () { try { window.dispatchEvent(new Event('tb-pixels-now')); } catch (_e) { go(1500); } };
    const q = (window.__fbqPending = window.__fbqPending || []);
    q.push = function (a) {
      const n = Array.prototype.push.apply(q, arguments);
      if (urgent(a)) fireNow();
      return n;
    };
    for (let i = 0; i < q.length; i++) if (urgent(q[i])) { fireNow(); break; }
    // (a)
    const hasGrid = !!document.getElementById('productGrid');
    let loaded = document.readyState === 'complete';
    let catalog = !hasGrid || window.__listingsLoaded === true;
    const check = function () { if (loaded && catalog) go(3000); };
    if (!loaded) window.addEventListener('load', function () { loaded = true; check(); }, {once: true});
    if (!catalog) {
      window.addEventListener('teebox-listings-loaded', function () { catalog = true; check(); }, {once: true});
      setTimeout(function () { catalog = true; check(); }, 12000);
    }
    check();
    // (c)
    setTimeout(function () { go(1000); }, 20000);
  } catch (_e) { setTimeout(boot, 2500); }
})();

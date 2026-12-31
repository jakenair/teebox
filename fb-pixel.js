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

  // r262 (Phase 2): the loader body runs at idle. fbevents.js + the signals
  // config are ~244KB and were competing with the feed for bandwidth and
  // main thread during boot; on a throttled phone products did not paint
  // until 10.5s. PageView still fires exactly once, a beat later — which is
  // how Meta's async snippet is designed to behave anyway.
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
  window.__tbLoaderPvId = pvId; // the one PageView the relay accepts (index.html)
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
  // r262b: idle alone fired at ~4.8s on a throttled phone — mid-feed-load —
  // and competed with the product render. On the marketplace page, wait for
  // the grid to paint (cap 7s); on content pages (no grid) go at idle.
  try {
    const idle = (f, t) => {
      try { (window.requestIdleCallback || function (g) { setTimeout(g, t); })(f, {timeout: t + 700}); }
      catch (_e) { setTimeout(f, t); }
    };
    // 2026-12-28 checkout audit (P2): reduce boot deferral from 12s to 2.5s
    // (1.5s on direct ad/listing landings) so _fbp/_fbc cookies exist before
    // ViewContent and AddToCart relay to CAPI.
    const isAdOrListingLanding = /[?&](fbclid|listing)=/i.test(location.search || '');
    // 2026-12-31 Meta ads audit: static listing pages (/listing/<id>/ and the
    // /s/<id>/ share copy) are where catalog ads land, and a fast tap on
    // "Buy Now" left before the idle boot, so no PageView fired at all. These
    // pages have no feed to compete with, so boot right away.
    const isStaticListingPage = /^\/(listing|s)\/[^/]+/.test(location.pathname || '');
    if (isStaticListingPage) { boot(); }
    else if (!document.getElementById('productGrid')) { idle(boot, isAdOrListingLanding ? 200 : 600); }
    else {
      let started = false;
      const go = function () { if (started) return; started = true; idle(boot, 100); };
      if (window.__listingsLoaded === true) go();
      else {
        window.addEventListener('teebox-listings-loaded', go, {once: true});
        setTimeout(go, isAdOrListingLanding ? 1500 : 2500);
      }
    }
  } catch (_e) { setTimeout(boot, 1500); }
})();

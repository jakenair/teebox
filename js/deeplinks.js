// deeplinks.js — r459 (plan A). Small, early, classic (deferred) script.
//
// 1. The ?sell / ?payouts / ?prefs=email deep links and the sell form's
//    suggest-price + the detail sheet's quantity-stepper actions. These used
//    to live in js/bingo.js; they moved here unchanged so the two game modules
//    can load after the page instead of on the critical path. This tag sits
//    before app-auth.js, so the intent is recorded before the auth code's
//    pending-deep-link replay can look for it (same order as before, or earlier).
// 2. The game loader: js/bingo.js and js/sunday-nine.js are injected once the
//    page has loaded (idle, with a timeout). Until then window.openBingo /
//    openBingoStats / openSundayNine and the open-* actions are stand-ins that
//    load the module on demand and run the call once it is in. Each module
//    replaces the stand-ins with the real functions when it runs.
//    The module URLs (with the release ?v=) come from this tag's data-* attributes.
(function () {
  'use strict';
  window.__actions = window.__actions || {};
  const A = window.__actions;

  // ── Deep links (moved verbatim from bingo.js) ──────────────────────────
  try {
    const sp = new URLSearchParams(window.location.search);
    // r345: ?sell=1 from the seller-invite email. Signed-in → straight into
    // handleSellClick (it owns the Stripe-onboarding gate); otherwise stash
    // it like the others and replay after sign-in.
    if (sp.get('sell') === '1') {
      // r428: optional &cat=<spec key> (driver, putter, apparel, …) picked on open.
      const _cat = (sp.get('cat') || '').toLowerCase().replace(/[^a-z-]/g, '').slice(0, 20);
      if (_cat) window.__sellCatParam = _cat;
      if (window.CURRENT_USER) {
        setTimeout(() => { try { window.handleSellClick && window.handleSellClick(); } catch (_) {} }, 400);
      } else {
        window.__pendingDeepLink = 'sell';
      }
    }
    // r348: ?payouts=setup — every list-first nudge (listing-live email,
    // "someone wants your item", "listings paused") lands here. Signed-in →
    // mint a FRESH Stripe account link and go; guests sign in first and the
    // replay below does the same. Strip the param so a refresh doesn't loop.
    if (sp.get('payouts') === 'setup') {
      try { const u = new URL(window.location.href); u.searchParams.delete('payouts'); window.history.replaceState({}, '', u.pathname + u.search + u.hash); } catch (_) {}
      if (window.CURRENT_USER) {
        setTimeout(() => { try { window.__actions && window.__actions['stripe-connect'] && window.__actions['stripe-connect'](); } catch (_) {} }, 400);
      } else {
        window.__pendingDeepLink = 'payouts';
        // r451: signed out (payout emails) -> the sign-in sheet with the reason,
        // not the welcome wall. Wait for auth to resolve first: a member whose
        // session is still restoring is handled by the replay in app-auth.js.
        const askToSignIn = (n) => {
          if (window.CURRENT_USER) return;
          if (!window.__authResolved && n < 40) { setTimeout(() => askToSignIn(n + 1), 250); return; }
          if (window.CURRENT_USER || window.__pendingDeepLink !== 'payouts') return;
          window.__pendingDeepLink = null;
          try { window.hideWelcome && window.hideWelcome(); } catch (_) {}
          const go = () => { try { window.__actions && window.__actions['stripe-connect'] && window.__actions['stripe-connect'](); } catch (_) {} };
          // Log-in mode (these are existing sellers), with the reason as the title.
          try {
            window.__pendingAuthIntent = go;
            if (typeof window.openAuthSheet === 'function') {
              window.openAuthSheet('login', 'to finish payout setup');
              const t = document.getElementById('authSheetTitle'); if (t) t.textContent = 'Log in to finish payout setup';
            } else if (typeof window.requireAuth === 'function') { window.requireAuth('to finish payout setup', go); }
          } catch (_) {}
        };
        setTimeout(() => askToSignIn(0), 400);
      }
    }
    // 2026-12-19: ?offer=<id> is the "Open offer" button in the offer-accepted
    // email. Nothing read it, so a buyer landed on the homepage with no way to
    // pay (Poe Golf, Dec 16). Now: sign in if needed (offers need an account),
    // read the offer, then open checkout at the agreed price. The server
    // re-checks the buyer, listing, status and amount (createPaymentIntent).
    const offerId = sp.get('offer');
    if (offerId && /^[A-Za-z0-9_-]{1,128}$/.test(offerId)) {
      try { const u = new URL(window.location.href); u.searchParams.delete('offer'); window.history.replaceState({}, '', u.pathname + u.search + u.hash); } catch (_) {}
      const toast = (m) => { try { window.showToast && window.showToast(m); } catch (_) {} };
      const myOffers = () => { try { window.openMyOffers && window.openMyOffers(); } catch (_) {} };
      const payOffer = async () => {
        window.tbEvent && window.tbEvent('offer_link_opened', 'offer_email');
        let o = null;
        try {
          const fs = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-firestore.js');
          const snap = await fs.getDoc(fs.doc(fs.getFirestore(), 'offers', offerId));
          o = snap.exists() ? snap.data() : null;
        } catch (_) { o = null; }
        // Not found, or not this account's offer (the rules refuse the read).
        if (!o) { toast("We couldn't find that offer on this account. Here are your offers."); myOffers(); return; }
        // The seller's "new offer" email uses the same link. Sellers answer offers in
        // My Shop → Offers (My Offers lists only offers you SENT), never checkout.
        if (window.CURRENT_USER && o.sellerId === window.CURRENT_USER.uid) {
          const A = window.__actions || {};
          if (typeof A['open-shop-dashboard'] !== 'function' || typeof A['switch-dash-tab'] !== 'function') { myOffers(); return; }
          try { A['open-shop-dashboard'](); } catch (_) {}
          const toTab = (n) => {
            const tab = document.querySelector('.dash-tab[data-tab="offers"]');
            const pane = document.getElementById('dashTabOffers');
            if (tab && pane && tab.offsetParent !== null) { try { A['switch-dash-tab'](tab); } catch (_) {} return; }
            if (n < 20) setTimeout(() => toTab(n + 1), 250);
          };
          setTimeout(() => toTab(0), 300);
          return;
        }
        if (o.fulfilledOrderId) { toast('This offer is already paid. Thanks!'); return; }
        const amount = o.status === 'accepted' ? Number(o.amount) : o.status === 'countered' ? Number(o.counterAmount) : NaN;
        if (!(amount > 0)) {
          toast(o.status === 'pending' ? 'The seller hasn’t answered this offer yet.' : 'This offer can’t be paid anymore.');
          myOffers();
          return;
        }
        // openCheckout needs the listing in the feed; load it if it isn't there yet.
        const list = window.PRODUCTS || (window.PRODUCTS = []);
        if (!list.some((x) => String(x.id) === String(o.listingId)) && typeof window.__fetchListingForDetail === 'function') {
          try { const fresh = await window.__fetchListingForDetail(o.listingId); if (fresh) list.push(fresh); } catch (_) {}
        }
        if (typeof window.openCheckout !== 'function') { myOffers(); return; }
        window.openCheckout(o.listingId, 1, { offerId, offerAmount: amount });
      };
      // Wait for the saved session (up to 10 s); signed out → the sign-in sheet
      // with the reason, and the offer opens right after sign-in.
      const start = (n) => {
        if (!window.__authResolved && n < 40) { setTimeout(() => start(n + 1), 250); return; }
        if (window.CURRENT_USER) { payOffer(); return; }
        try { window.hideWelcome && window.hideWelcome(); } catch (_) {}
        window.__pendingAuthIntent = payOffer;
        try {
          if (typeof window.openAuthSheet === 'function') {
            window.openAuthSheet('login', 'to pay your accepted offer');
            const t = document.getElementById('authSheetTitle'); if (t) t.textContent = 'Log in to pay your accepted offer';
          } else if (typeof window.requireAuth === 'function') { window.requireAuth('to pay your accepted offer', payOffer); }
        } catch (_) {}
      };
      if (document.readyState === 'complete') setTimeout(() => start(0), 400);
      else window.addEventListener('load', () => setTimeout(() => start(0), 400), { once: true });
    }
    // ?prefs=email deep-link from the unsubscribe-success page footer.
    // Requires sign-in (guests can't have email prefs), so stash on the
    // auth screen and replay after sign-in if CURRENT_USER is null.
    if (sp.get('prefs') === 'email') {
      if (window.CURRENT_USER) {
        setTimeout(() => { try { window.openEmailPrefs && window.openEmailPrefs(); } catch (_) {} }, 200);
      } else {
        window.__pendingDeepLink = 'email-prefs';
      }
    }
  } catch {}

  // ── Sell form + detail sheet actions (moved verbatim from bingo.js) ────
  A['apply-suggest-price']  = (el) => {
    const p = Number(el.dataset.price || 0);
    const inp = document.getElementById('sellPrice');
    if (inp && p > 0) inp.value = String(p);
  };
  A['qty-step'] = (el) => {
    const dir = Number(el.dataset.dir || 0);
    const inp = document.getElementById('detailQty');
    if (!inp) return;
    const max = Number(inp.max || 1);
    const cur = Number(inp.value || 1);
    inp.value = String(Math.min(max, Math.max(1, cur + dir)));
  };

  // ── Share helper (moved verbatim from bingo.js; listing share uses it too) ──
  // Layered share helper — generic on purpose: the listing-share feature
  // (r15x queue) calls this same function. Returns 'shared-file' |
  // 'shared-text' | 'downloaded' | 'copied' | 'cancelled' | 'failed'.
  // Order: Web Share w/ image file (iOS Safari 15+, Android Chrome, and —
  // pending the TestFlight device test — Capacitor's WKWebView) → native
  // Capacitor sheet (text-only; the Share plugin needs a file:// URL and
  // Filesystem isn't bundled) → Web Share text + PNG download → clipboard
  // + PNG download. A user-cancelled sheet (AbortError) STOPS the chain —
  // cancel means cancel, not "try a worse method".
  window.shareOrFallback = async function(opts) {
    const { title, text, file, downloadName } = opts || {};
    const dl = () => {
      if (!file) return false;
      try {
        const url = URL.createObjectURL(file);
        const a = document.createElement('a');
        a.href = url; a.download = downloadName || file.name || 'teebox.png';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        return true;
      } catch { return false; }
    };
    const url = opts && opts.url;
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title, text }); return 'shared-file'; }
      catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
    }
    // r156: URL share (listing links). Native sheet first; the clipboard
    // rung below copies text+url together.
    if (url && !file && navigator.share) {
      try { await navigator.share({ title, text, url }); return 'shared-text'; }
      catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
    }
    try {
      const Cap = window.Capacitor;
      if (Cap && Cap.isNativePlatform && Cap.isNativePlatform()) {
        const Share = Cap.Plugins && Cap.Plugins.Share;
        if (Share && typeof Share.share === 'function') {
          await Share.share(url ? { title, text, url, dialogTitle: title } : { title, text, dialogTitle: title });
          return 'shared-text';
        }
      }
    } catch (e) { /* fall through */ }
    if (navigator.share) {
      try {
        await navigator.share({ title, text });
        return dl() ? 'downloaded' : 'shared-text';
      } catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
    }
    const downloaded = dl();
    try {
      await navigator.clipboard.writeText(url ? ((text ? text + '\n' : '') + url) : (text || ''));
      return downloaded ? 'downloaded' : 'copied';
    } catch {}
    try { window.prompt('Copy your result:', text); } catch {}
    return downloaded ? 'downloaded' : 'failed';
  };

  // ── Game loader ────────────────────────────────────────────────────────
  const me = document.currentScript;
  const SRC = {
    bingo: (me && me.dataset.bingo) || '/js/bingo.js',
    s9: (me && me.dataset.s9) || '/js/sunday-nine.js',
  };
  const loads = {};
  function loadGame(key) {
    if (loads[key]) return loads[key];
    loads[key] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.type = 'module';
      s.src = SRC[key];
      // A module's load event fires after it has run, i.e. after it has
      // replaced the stand-ins below with the real functions.
      s.onload = () => { if (key === 'bingo') afterBingo(); resolve(); };
      s.onerror = () => { delete loads[key]; reject(new Error('load failed: ' + SRC[key])); };
      document.body.appendChild(s);
    });
    return loads[key];
  }
  window.__tbLoadGame = loadGame;
  // Stand-in: load the module, then run the real function with the same args.
  function standIn(name, key) {
    const fn = function () {
      const args = arguments;
      return loadGame(key).then(() => {
        const real = window[name];
        if (typeof real === 'function' && real !== fn) return real.apply(window, args);
      }).catch((e) => { try { console.warn('[games]', e && e.message || e); } catch (_) {} });
    };
    window[name] = fn;
  }
  standIn('openBingo', 'bingo');
  standIn('openBingoStats', 'bingo');
  standIn('openSundayNine', 's9');
  // Same entries the modules register (they overwrite these when they run).
  A['open-bingo']       = () => window.openBingo();
  A['open-bingo-stats'] = () => { window.openBingoStats(); };
  A['open-sunday-nine'] = () => window.openSundayNine();

  // A sign-in that resolved before bingo.js ran found no bingo functions, so run
  // the same reconcile-then-drain the auth code runs at sign-in (best-effort).
  function afterBingo() {
    try {
      if (!window.CURRENT_USER) return;
      if (window.reconcileServerGame && window.bingoTodayUTC) {
        window.reconcileServerGame(window.bingoTodayUTC())
          .catch(() => {})
          .then(() => { if (window.drainBingoSyncQueue) return window.drainBingoSyncQueue(); })
          .catch(() => {});
      }
    } catch (_) {}
  }
  function loadAll() {
    loadGame('bingo').catch(() => {});
    loadGame('s9').catch(() => {});
  }
  function schedule() {
    if ('requestIdleCallback' in window) requestIdleCallback(loadAll, { timeout: 2000 });
    else setTimeout(loadAll, 200);
  }
  // ── Listing share links (2026-12-24) ───────────────────────────────────
  // A shared listing link is https://teeboxmarket.com/s/<id>/ (a copy of the
  // /listing/<id>/ page at a path the installed app does not claim), the page
  // with that listing's own photo, name and price in its preview. A new listing
  // has no page until the next publish (every 2 hours), so the listing sheet
  // asks once, when it opens, whether the page exists; Share uses the old
  // /?listing=<id> link when it doesn't (or when the answer isn't in yet).
  const pageKnown = {};
  window.TBListingPage = {
    check: function (id) {
      const k = String(id || '');
      if (!/^[A-Za-z0-9_-]{6,64}$/.test(k) || k in pageKnown) return;
      pageKnown[k] = false;
      try {
        fetch('https://teeboxmarket.com/s/' + encodeURIComponent(k) + '/', { method: 'HEAD', cache: 'no-store' })
          .then(function (r) { pageKnown[k] = !!(r && r.ok); })
          .catch(function () { pageKnown[k] = false; });
      } catch (_) { /* old link */ }
    },
    shareUrl: function (id) {
      const k = String(id || '');
      const tags = 'utm_source=seller_share&utm_medium=share&utm_campaign=listing';
      return pageKnown[k] === true
        ? 'https://teeboxmarket.com/s/' + encodeURIComponent(k) + '/?' + tags
        : 'https://teeboxmarket.com/?listing=' + encodeURIComponent(k) + '&' + tags;
    },
  };

  // In the app, a tapped teeboxmarket.com link arrives here (iOS hands
  // /listing/*, /seller/* and / to the app). Open that listing or shop.
  function routeAppLink(href) {
    try {
      const u = new URL(String(href || ''));
      if (!/(^|\.)teeboxmarket\.com$/.test(u.hostname)) return;
      const lid = (u.pathname.match(/^\/(?:listing|s)\/([A-Za-z0-9_-]{6,64})\/?$/) || [])[1] || u.searchParams.get('listing');
      const sid = (u.pathname.match(/^\/seller\/([A-Za-z0-9_-]+)\/?$/) || [])[1] || u.searchParams.get('seller');
      let tries = 0;
      const go = function () {
        if (lid && window.openDetailModal) return void window.openDetailModal(lid);
        if (!lid && sid && window.openProfile) return void window.openProfile(sid);
        if ((lid || sid) && ++tries < 40) setTimeout(go, 250); // app still starting
      };
      go();
    } catch (_) { /* not a link we know */ }
  }
  window.__tbRouteAppLink = routeAppLink;
  try {
    const Cap = window.Capacitor;
    const AppP = Cap && Cap.isNativePlatform && Cap.isNativePlatform() && Cap.Plugins && Cap.Plugins.App;
    if (AppP && typeof AppP.addListener === 'function') {
      AppP.addListener('appUrlOpen', function (ev) { routeAppLink(ev && ev.url); });
      if (typeof AppP.getLaunchUrl === 'function') {
        AppP.getLaunchUrl().then(function (r) { if (r && r.url) routeAppLink(r.url); }).catch(function () {});
      }
    }
  } catch (_) { /* web */ }

  // The iOS app loads them right away, as before: its overlay/history wiring
  // (app-main.js, on window load) wraps the game actions that exist at load.
  let native = false;
  try { native = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()); } catch (_) {}
  if (native) loadAll();
  else if (document.readyState === 'complete') schedule();
  else window.addEventListener('load', schedule, { once: true });
})();

/* r421 — guest checkout (web only) + in-app-browser handling.
 *
 * Classic script, loaded with defer after index.html's inline checkout code,
 * so it shares those top-level bindings (stripeInstance, stripeElements,
 * paymentElement, addressElement, checkoutProduct, ensureStripeLoaded,
 * CLOUD_FUNCTION_URL, setCheckoutError, friendlyStripeError, ...).
 *
 * GUEST CHECKOUT: a signed-out buyer on the website taps Buy Now and the
 * checkout sheet opens straight away. 2026-12-19 layout, top to bottom:
 * express pay (Apple Pay / Google Pay, when this browser has one), email,
 * card, ship-to; the 18+ tick and Pay pinned at the bottom. Nothing is
 * reserved while the sheet is open; the server creates the PaymentIntent (and
 * holds the listing) only when Pay — or the wallet's own Pay — is confirmed:
 * Stripe's deferred-intent Elements. Never on the iOS app (body.is-native) —
 * the app keeps today's signed-in flow. Kill switch: GUEST_CHECKOUT_ON.
 *
 * IN-APP BROWSERS (Facebook / Instagram / Messenger / TikTok): Google blocks
 * its sign-in inside embedded browsers, so the Google button is hidden there,
 * and the sign-up sheet offers "Open in Safari/browser" with the exact
 * listing link + UTMs.
 *
 * CHROME HANDOFF (2026-12-19): on Android inside Facebook or Instagram, the
 * Buy Now tap opens this checkout in Chrome instead (Google Pay works there,
 * not in the in-app browser), carrying the listing, the ad's UTMs + fbclid,
 * the Meta browser ids (_fbc/_fbp), the InitiateCheckout event id, the
 * PostHog id and the opt-out choice. If Chrome doesn't open, the checkout
 * opens here as before. Kill switch: HANDOFF_ON.
 */
(function () {
  'use strict';
  const GUEST_CHECKOUT_ON = true;
  // 2026-12-29: the Buy Now tap no longer jumps to Chrome by itself. Since
  // 12-21 it was tried 20 times, opened Chrome 6, and 7 shoppers left during
  // the 2.5 s wait before any form showed. The "Open in Chrome" card and the
  // Chrome landing stay (HANDOFF_ON).
  const AUTO_HANDOFF_ON = false;
  const HANDOFF_ON = true;
  const WALLET_QUOTE_MS = 9000; // Stripe allows 20 s to answer the sheet; give up well before
  const EXPRESS_ON = true;

  // ── In-app browser detection ──────────────────────────────────────────
  // Real UA markers: Facebook "FBAN/FBIOS" (iOS) or "FBAV"/"FB_IAB" (Android),
  // Messenger "FBAN/MessengerForiOS" / "Orca-Android", Instagram "Instagram
  // 3xx", TikTok "musical_ly" / "BytedanceWebview" / "TikTok".
  function iabName(ua) {
    const u = String(ua || '');
    if (/MessengerForiOS|Orca-Android|\bMessenger\b/i.test(u)) return 'Messenger';
    if (/Instagram/i.test(u)) return 'Instagram';
    if (/FBAN|FBAV|FB_IAB|FBIOS|FB4A/i.test(u)) return 'Facebook';
    if (/musical_ly|BytedanceWebview|TikTok|trill_/i.test(u)) return 'TikTok';
    return null;
  }
  const isIOS = (ua) => /iPhone|iPad|iPod/i.test(String(ua || ''));
  const isAndroid = (ua) => /Android/i.test(String(ua || ''));
  window.tbIabName = iabName;
  window.tbInAppBrowser = () => iabName(navigator.userAgent);

  // Keep the landing UTMs for the "open in browser" link and the handoff.
  const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'ttclid'];
  try {
    const sp = new URLSearchParams(location.search);
    const got = {};
    // Click ids run past 200 characters; the hand-off link already carries 500.
    UTM_KEYS.forEach((k) => { const v = sp.get(k); if (v) got[k] = v.slice(0, (k === 'fbclid' || k === 'ttclid') ? 500 : 200); });
    if (Object.keys(got).length) sessionStorage.setItem('tb_landing_utm', JSON.stringify(got));
  } catch (_e) {}
  function landingUtm() {
    let utm = {};
    try { utm = JSON.parse(sessionStorage.getItem('tb_landing_utm') || '{}') || {}; } catch (_e) {}
    try { new URLSearchParams(location.search).forEach((v, k) => { if (UTM_KEYS.includes(k)) utm[k] = v; }); } catch (_e) {}
    return utm;
  }

  function currentDeepLink() {
    const u = new URL('https://teeboxmarket.com/');
    let id = null;
    try { if (typeof currentDetailId !== 'undefined' && currentDetailId) id = String(currentDetailId); } catch (_e) {}
    if (!id && window.checkoutProduct && window.checkoutProduct.id) id = String(window.checkoutProduct.id);
    if (!id) { try { id = new URLSearchParams(location.search).get('listing'); } catch (_e) {} }
    if (id) u.searchParams.set('listing', id);
    const utm = landingUtm();
    Object.keys(utm).forEach((k) => u.searchParams.set(k, utm[k]));
    return u.toString();
  }
  window.tbCurrentDeepLink = currentDeepLink;

  // iOS: the x-safari- scheme hands the URL to Safari (iOS 17+). Android: an
  // intent:// URL opens the default browser. Either way we also copy the link
  // so the "••• → Open in browser" fallback is one paste away.
  function openInBrowser(url) {
    const target = url || currentDeepLink();
    try { navigator.clipboard && navigator.clipboard.writeText(target).catch(() => {}); } catch (_e) {}
    const ua = navigator.userAgent;
    if (isIOS(ua)) {
      location.href = 'x-safari-' + target;
    } else {
      const noScheme = target.replace(/^https?:\/\//, '');
      location.href = 'intent://' + noScheme + '#Intent;scheme=https;S.browser_fallback_url=' + encodeURIComponent(target) + ';end';
    }
    setTimeout(() => {
      const hint = document.getElementById('authSheetIabHint');
      if (hint) hint.hidden = false;
      const ghint = document.getElementById('guestIabHint2');
      if (ghint) ghint.hidden = false;
    }, 1200);
  }
  window.tbOpenInBrowser = openInBrowser;

  function applyIabToAuthSheet() {
    const name = window.tbInAppBrowser();
    const box = document.getElementById('authSheetIab');
    const google = document.getElementById('authSheetGoogle');
    if (!name) { if (box) box.hidden = true; return; }
    if (google) google.hidden = true; // Google refuses sign-in in embedded browsers
    if (box) {
      box.hidden = false;
      const lbl = document.getElementById('authSheetIabBtnLabel');
      if (lbl) lbl.textContent = isIOS(navigator.userAgent) ? 'Open in Safari' : 'Open in browser';
      const msg = document.getElementById('authSheetIabMsg');
      if (msg) msg.textContent = `You're in the ${name} browser. For Apple Pay and the fastest checkout, open this listing in ${isIOS(navigator.userAgent) ? 'Safari' : 'your browser'}.`;
    }
  }
  // Wrap openAuthSheet once app-main has defined it (defer order: app-main first).
  function wrapAuthSheet() {
    const orig = window.openAuthSheet;
    if (typeof orig !== 'function' || orig.__iabWrapped) return false;
    const wrapped = function (mode, reason) {
      const r = orig.apply(this, arguments);
      try { applyIabToAuthSheet(); } catch (_e) {}
      // flags reload inside the original re-applies Google visibility; re-hide after it.
      setTimeout(() => { try { applyIabToAuthSheet(); } catch (_e) {} }, 600);
      return r;
    };
    wrapped.__iabWrapped = true;
    window.openAuthSheet = wrapped;
    return true;
  }
  if (!wrapAuthSheet()) document.addEventListener('DOMContentLoaded', wrapAuthSheet);

  // ── Guest checkout ────────────────────────────────────────────────────
  const isNative = () => document.body.classList.contains('is-native') ||
    !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  // Staged rollout (founder, 2026-11-19): on for everyone only when the
  // public flag config/features.guestCheckout is true (one Firestore write,
  // no deploy); before that, only in a browser session opened with
  // ?guestco=1. GUEST_CHECKOUT_ON stays the hard kill switch.
  const guestFlagOn = () => !!(window.FEATURE_FLAGS && window.FEATURE_FLAGS.guestCheckout === true);
  const guestTester = () => { try { return sessionStorage.getItem('tb_guestco') === '1'; } catch (_e) { return false; } };
  // Preload the public flag doc once Firebase is initialized (app-auth.js is
  // a module that runs after this deferred script; calling getFirestore()
  // earlier would fail and cache empty flags for the whole session).
  (function preloadFlags(n) {
    if (window.firebaseAuth && typeof window.loadFeatureFlags === 'function') {
      try { window.loadFeatureFlags(); } catch (_e) {}
      return;
    }
    if (n > 0) setTimeout(() => preloadFlags(n - 1), 500);
  })(40);
  window.tbGuestCheckoutEligible = () => GUEST_CHECKOUT_ON && (guestFlagOn() || guestTester()) &&
    !window.CURRENT_USER && !isNative();

  const $ = (id) => document.getElementById(id);
  const fmtC = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const setText = (id, t) => { const el = $(id); if (el) el.textContent = t || ''; };

  // ── Chrome handoff (Android Facebook / Instagram) ─────────────────────
  // PostHog, sent at once: the in-app tab may lose focus right after.
  function hoEvent(name, props) {
    try { window.tbStatStep && window.tbStatStep(name, props); } catch (_e) {}
    try {
      const ph = window.posthog;
      if (!ph || typeof ph.capture !== 'function') return;
      const base = { platform: 'web', iab: iabName(navigator.userAgent), guest: !window.CURRENT_USER };
      ph.capture(name, Object.assign(base, props || {}), { send_instantly: true });
    } catch (_e) { /* never block checkout on analytics */ }
  }
  const handoffOff = () => {
    try {
      return new URLSearchParams(location.search).get('tb_ho_fail') === '1' || sessionStorage.getItem('tb_ho_off') === '1';
    } catch (_e) { return false; }
  };
  /** Android + Facebook/Instagram in-app browser (UA: FBAN / FBAV / Instagram). */
  function handoffEligible() {
    const ua = navigator.userAgent;
    return HANDOFF_ON && isAndroid(ua) && /FBAN|FBAV|FB_IAB|Orca-Android|Messenger|Instagram/i.test(ua) && !isNative() && !handoffOff();
  }
  window.tbHandoffEligible = handoffEligible;
  /** In an Android Facebook / Instagram / Messenger browser at all (the card shows even after a failed try). */
  const inAndroidIab = () => HANDOFF_ON && isAndroid(navigator.userAgent) && /FBAN|FBAV|FB_IAB|FB4A|Orca-Android|Messenger|Instagram/i.test(navigator.userAgent) && !isNative();
  // Why the in-app checkout is open, for the card and the events (2026-12-21 F).
  let chromeWhy = '';
  const chromeIntent = (target, fallback, anyBrowser) => 'intent://' + target.replace(/^https:\/\//, '') +
    '#Intent;scheme=https;' + (anyBrowser ? '' : 'package=com.android.chrome;') + 'S.browser_fallback_url=' + encodeURIComponent(fallback) + ';end';

  // Everything Chrome needs to carry on as the same shopper from the same ad
  // click. Opted-out shoppers carry the opt-out and no Meta ids.
  function handoffUrl(p, qty, ho, ic, extra) {
    const u = new URL('https://teeboxmarket.com/');
    u.searchParams.set('listing', String(p.id));
    u.searchParams.set('co', '1');
    if (qty > 1) u.searchParams.set('qty', String(qty));
    const utm = landingUtm();
    Object.keys(utm).forEach((k) => u.searchParams.set(k, String(utm[k]).slice(0, 500)));
    u.searchParams.set('tb_ho', ho);
    u.searchParams.set('tb_ic', ic);
    if (window.tbMetaOptedOut && window.tbMetaOptedOut()) {
      u.searchParams.set('tb_dnsps', '1');
    } else {
      const ids = (window.metaMatchIds && window.metaMatchIds()) || {};
      if (ids.fbc) u.searchParams.set('tb_fbc', ids.fbc);
      if (ids.fbp) u.searchParams.set('tb_fbp', ids.fbp);
    }
    try {
      const d = window.posthog && typeof window.posthog.get_distinct_id === 'function' && window.posthog.get_distinct_id();
      if (typeof d === 'string' && d) u.searchParams.set('tb_ph', d);
    } catch (_e) {}
    Object.keys(extra || {}).forEach((k) => u.searchParams.set(k, extra[k]));
    return u.toString();
  }

  /**
   * Called by openCheckout (index.html) on the Buy Now tap of an eligible
   * guest. Returns true when it took over (this tab then stops), false to
   * check out here. One try per listing per tab: a shopper who came back from
   * Chrome and taps Buy Now again checks out here. No loops: Chrome itself is
   * never eligible, and the fallback page carries tb_ho_fail=1.
   */
  window.tbTryChromeHandoff = function (p, qty) {
    if (!AUTO_HANDOFF_ON || !handoffEligible() || !p || p.id == null) return false;
    try { if (sessionStorage.getItem('tb_ho_tried_' + p.id) === '1') { chromeWhy = chromeWhy || 'retry'; return false; } } catch (_e) {}
    try { sessionStorage.setItem('tb_ho_tried_' + p.id, '1'); } catch (_e) {}
    const n = Math.max(1, Math.floor(Number(qty) || 1));
    const ho = 'ho_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const ic = 'ic_' + String(p.id) + '_' + Date.now().toString(36);
    const target = handoffUrl(p, n, ho, ic);
    // Chrome not installed: Android loads this in the in-app browser instead,
    // which opens the checkout here (see handoffLanding).
    const fallback = handoffUrl(p, n, ho, ic, { tb_ho_fail: '1' });
    hoEvent('handoff_attempted', { ho, listingId: String(p.id), app: iabName(navigator.userAgent) });
    if (window.showToast) window.showToast('Opening Chrome for Google Pay…');
    let left = false;
    const onHide = () => { if (document.visibilityState === 'hidden') left = true; };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onHide);
    const intent = chromeIntent(target, fallback, false);
    window.__tbLastHandoff = intent; // test hook (no behaviour)
    try { location.href = intent; } catch (_e) { /* the timer below falls back */ }
    setTimeout(() => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onHide);
      // The Buy Now tap closed the listing on its way to checkout; one step
      // back brings it back, so a shopper returning from Chrome (or closing
      // the fallback checkout) is on the listing, not the home page.
      const restored = restoreListing();
      if (left) { hoEvent('handoff_left_app', { ho, listingId: String(p.id) }); return; }
      // Still here: the in-app browser refused or ignored the switch.
      hoEvent('fallback_used', { ho, listingId: String(p.id), reason: 'no_switch' });
      chromeWhy = 'no_switch';
      setTimeout(async () => {
        if (!(await sellerReadyOrNotify(p.id))) return;
        window.openCheckout(p.id, n, { __tapped: true, __noHandoff: true, __icId: ic });
      }, restored ? 600 : 0);
    }, 2500);
    return true;
  };
  // The Buy handler's seller-ready check, for checkouts the hand-off opens
  // (Chrome, the no-Chrome fallback, a refused switch): the handler skipped it
  // to keep the switch inside the tap. Same server read and 2.5 s limit; if
  // the seller can't take payment, the Buy button switches to the normal
  // "Seller is finishing setup" flow instead of opening checkout. A failed or
  // slow read goes on to checkout (createPaymentIntent refuses safely).
  async function sellerReadyOrNotify(id) {
    const p = (window.PRODUCTS || []).find((x) => String(x.id) === String(id));
    if (!p || !p.sellerId || (window.CURRENT_USER && window.CURRENT_USER.uid === p.sellerId)) return true;
    let notReady = false;
    try {
      const { getFirestore, doc, getDocFromServer } = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-firestore.js');
      const ps = await Promise.race([getDocFromServer(doc(getFirestore(), 'profiles', String(p.sellerId))),
        new Promise((resolve) => setTimeout(() => resolve(null), 2500))]);
      notReady = !!(ps && ps.exists() && ps.data().chargesReady !== true);
    } catch (_e) { notReady = false; }
    if (!notReady) return true;
    hoEvent('pay_blocked', { listingId: String(id), reason: 'seller_not_ready' });
    try { const c = window.PROFILE_CACHE && window.PROFILE_CACHE.get(p.sellerId); if (c && c.data) c.data.chargesReady = false; } catch (_e) {}
    const bb = $('detailBuyNowBtn');
    if (bb) {
      bb.dataset.notifySetup = '1';
      bb.classList.add('is-notify-setup');
      bb.textContent = 'Seller is finishing setup — tap to get notified';
      // The listing must be showing for the notify flow; it is on the landing.
      const d = $('detailBackdrop');
      if (d && d.classList.contains('open')) bb.click();
    }
    return false;
  }
  window.__tbSellerReadyOrNotify = sellerReadyOrNotify; // test hook

  // Only our own router entry (history.state.tbIdx), never off the site.
  function restoreListing() {
    try {
      const d = $('detailBackdrop');
      if (d && d.classList.contains('open')) return false;
      if (!(history.state && Number(history.state.tbIdx) > 0)) return false;
      history.back();
      return true;
    } catch (_e) { return false; }
  }

  // The tab the handoff opened (Chrome), or the fallback page (in-app):
  // open the same checkout once. AddToCart already fired at the tap
  // (__tapped skips it); InitiateCheckout reuses the tap's id (__icId).
  (function handoffLanding() {
    let sp;
    try { sp = new URLSearchParams(location.search); } catch (_e) { return; }
    const ho = sp.get('tb_ho') || '', id = sp.get('listing') || '';
    if (sp.get('co') !== '1' || !/^ho_[a-z0-9]{6,30}$/.test(ho) || !/^[A-Za-z0-9_-]{4,64}$/.test(id)) return;
    try {
      if (sessionStorage.getItem('tb_ho_done_' + ho) === '1') return; // a reload never reopens it
      sessionStorage.setItem('tb_ho_done_' + ho, '1');
    } catch (_e) {}
    const failed = sp.get('tb_ho_fail') === '1';
    if (failed) { try { sessionStorage.setItem('tb_ho_off', '1'); } catch (_e) {} }
    const icRaw = sp.get('tb_ic') || '';
    const ic = /^ic_[A-Za-z0-9_]{6,80}$/.test(icRaw) ? icRaw : undefined;
    const qty = Math.max(1, Math.min(99, parseInt(sp.get('qty') || '1', 10) || 1));
    hoEvent(failed ? 'fallback_used' : 'handoff_success', Object.assign({ ho, listingId: id }, failed ? { reason: 'no_chrome' } : {}));
    if (failed) chromeWhy = 'no_chrome';
    const t0 = Date.now();
    (function wait() {
      const detail = $('detailBackdrop');
      const ready = typeof window.openCheckout === 'function' &&
        (window.PRODUCTS || []).some((x) => String(x.id) === id) &&
        (window.CURRENT_USER || window.tbGuestCheckoutEligible()) &&
        !!(detail && detail.classList.contains('open'));
      if (ready) {
        sellerReadyOrNotify(id).then((ok) => { if (ok) window.openCheckout(id, qty, { __tapped: true, __handoff: true, __icId: ic }); });
        return;
      }
      if (Date.now() - t0 < 15000) setTimeout(wait, 250);
      else hoEvent('handoff_open_timeout', { ho, listingId: id }); // the listing is showing; Buy Now still works
    })();
  })();

  // A reminder email link (?listing=<id>&checkout=1, 2026-12-21): open that
  // item's checkout once the listing is showing. A normal Buy Now otherwise
  // (cart + checkout events, the Chrome hand-off on Android in-app browsers is
  // skipped because this isn't a tap). Once per tab per item.
  (function checkoutLink() {
    let sp;
    try { sp = new URLSearchParams(location.search); } catch (_e) { return; }
    const id = sp.get('listing') || '';
    if (sp.get('checkout') !== '1' || sp.get('tb_ho') || !/^[A-Za-z0-9_-]{6,64}$/.test(id)) return;
    try { if (sessionStorage.getItem('tb_cl_' + id) === '1') return; sessionStorage.setItem('tb_cl_' + id, '1'); } catch (_e) {}
    const t0 = Date.now();
    (function wait() {
      const detail = $('detailBackdrop');
      const ready = typeof window.openCheckout === 'function' && (window.PRODUCTS || []).some((x) => String(x.id) === id) &&
        !!(detail && detail.classList.contains('open')) && (window.CURRENT_USER || (window.tbGuestCheckoutEligible && window.tbGuestCheckoutEligible()));
      if (ready) { window.openCheckout(id, 1, {}); return; }
      if (Date.now() - t0 < 15000) setTimeout(wait, 250);
    })();
  })();

  // ── "Open in Chrome" card (2026-12-21 F) ──────────────────────────────
  // Shown at the top of checkout whenever it opens inside an Android Facebook /
  // Instagram / Messenger browser: the automatic switch didn't happen (refused,
  // no Chrome, or this is a second Buy Now). The button is a real link, so the
  // switch comes from the shopper's own tap, the one the in-app browser honours.
  function showChromeCard(p) {
    const card = $('coChromeCard');
    if (!card) return;
    if (!inAndroidIab() || !p || p.id == null) { card.hidden = true; return; }
    const app = iabName(navigator.userAgent) || 'This app';
    const noChrome = chromeWhy === 'no_chrome';
    const ho = 'ho_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const ic = 'ic_' + String(p.id) + '_' + Date.now().toString(36);
    const qty = Math.max(1, Math.floor(Number(p.__qty) || 1));
    const target = handoffUrl(p, qty, ho, ic);
    const btn = $('coChromeBtn');
    btn.href = chromeIntent(target, handoffUrl(p, qty, ho, ic, { tb_ho_fail: '1' }), noChrome);
    btn.textContent = noChrome ? 'Open in your browser' : 'Open in Chrome';
    setText('coChromeTitle', noChrome ? 'Pay with Google Pay in your browser' : 'Pay with Google Pay in Chrome');
    setText('coChromeSub', `${app}’s browser can’t show Google Pay. ${noChrome ? 'Your browser' : 'Chrome'} opens this same item, ready to pay.`);
    $('coChromeHelp').hidden = true;
    card.hidden = false;
    card.dataset.ho = ho; card.dataset.lid = String(p.id);
    hoEvent('handoff_banner_shown', { ho, listingId: String(p.id), reason: chromeWhy || 'in_app' });
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('click', (ev) => {
      const t = ev.target && ev.target.closest && ev.target.closest('#coChromeBtn, #coChromeHere');
      if (!t) return;
      const card = $('coChromeCard'); if (!card) return;
      const ho = card.dataset.ho || '', listingId = card.dataset.lid || '';
      if (t.id === 'coChromeHere') {
        card.hidden = true;
        hoEvent('handoff_banner_dismissed', { ho, listingId });
        return;
      }
      // The link itself navigates (no preventDefault): that is the tap Android trusts.
      const link = handoffUrl({ id: listingId }, 1, ho, 'ic_' + listingId + '_' + Date.now().toString(36));
      try { navigator.clipboard && navigator.clipboard.writeText(link).catch(() => {}); } catch (_e) {}
      hoEvent('handoff_banner_tap', { ho, listingId });
      let left = false;
      const onHide = () => { if (document.visibilityState === 'hidden') left = true; };
      document.addEventListener('visibilitychange', onHide);
      setTimeout(() => {
        document.removeEventListener('visibilitychange', onHide);
        if (left) { hoEvent('handoff_left_app', { ho, listingId, from: 'banner' }); return; }
        $('coChromeHelp').hidden = false;
        hoEvent('fallback_used', { ho, listingId, reason: 'banner_no_switch' });
      }, 2500);
    });
  }

  // ── The checkout sheet ────────────────────────────────────────────────
  let G = null; // per-open guest state

  async function postCPI(body, quiet) {
    // A guest coming back to an item they already tapped Pay on: this shows the
    // server the hold on it is theirs (2026-12-15).
    const held = window.tbMyHoldPayment && window.tbMyHoldPayment(body.listingId);
    if (held) body = Object.assign({ heldPaymentId: held }, body);
    const res = await fetch(CLOUD_FUNCTION_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ guest: true }, body)),
    });
    let data = {};
    try { data = await res.json(); } catch (_e) {}
    if (!res.ok || data.error) {
      if (!quiet) window.coEvent && window.coEvent('checkout_blocked', { step: body.quoteOnly ? 'guest_quote' : 'create_payment', status: res.status, reason: String(data.code || data.error || '').slice(0, 120) });
      const e = new Error(data.error || `Payment server error (${res.status})`);
      e.status = res.status;
      // 2026-11-30: the server's code (seller_not_ready) goes to the caller.
      e.code = data.code || '';
      throw e;
    }
    return data;
  }
  // Fields every real payment sends (Meta match ids, opt-out, test code).
  const payExtras = () => Object.assign({ ageConfirmVersion: AGE_VERSION },
    window.metaMatchIds ? window.metaMatchIds() : {},
    (window.tbMetaOptedOut && window.tbMetaOptedOut()) ? { metaOptOut: true } : {},
    (window.metaTestEventCode && window.metaTestEventCode()) ? { testEventCode: window.metaTestEventCode() } : {});

  function addrPayload(v) {
    if (!v) return null;
    return { name: v.name || '', address: v.address || null };
  }

  // Errors sit at the field that caused them.
  const setAddrError = (m) => setText('coAddrError', m);
  const setExpressError = (m) => setText('coExpressError', m);

  function renderGuestTotals() {
    if (!G) return;
    const q = G.quote || {};
    const shipEl = $('checkoutShipPrice');
    // 2026-12-29: while shipping waits on the address, show what we know: an
    // estimate to the ZIP typed on the listing, else the lowest ("from")
    // price, else "$X + shipping". The exact number replaces it.
    const est = q.shippingPending && !G.addrComplete && window.TBShip && window.TBShip.checkout.estimate ? window.TBShip.checkout.estimate() : null;
    const estPre = est ? (est.lowest ? 'From ' : '≈ ') : '';
    if (shipEl) shipEl.textContent = q.shippingPending ? (G.addrComplete ? 'Calculating…' : (est ? estPre.toLowerCase() + fmtC(est.totalCents) + (est.lowest ? '' : ' to ' + est.zip) : 'Enter address below')) : (q.shippingCents > 0 ? fmtC(q.shippingCents) : 'Free');
    if (window.renderShipBreakdown) window.renderShipBreakdown(q.shippingPending ? null : q, fmtC);
    const totalEl = $('checkoutTotal');
    if (totalEl && Number.isFinite(q.itemCents)) totalEl.textContent = q.shippingPending ? (est ? estPre + fmtC(q.itemCents + Number(est.totalCents)) : fmtC(q.itemCents) + ' + shipping') : fmtC(q.itemCents + (q.shippingCents || 0));
    if (window.TBShip && Number.isFinite(q.itemCents)) window.TBShip.checkout.price(q.shippingPending ? null : { amountCents: q.itemCents + (q.shippingCents || 0), shippingCents: q.shippingCents });
    updatePayButton();
  }

  window.tbShipEstimateReady = () => { if (G && G.mounted) renderGuestTotals(); };

  // 2026-12-19: no 18+ box. “By paying, you confirm you’re 18 or older and
  // agree to the Terms” sits beside Pay; paying is the confirmation, and the
  // order records this wording's version (functions/lib/walletQuote AGE_TEXT).
  const AGE_VERSION = 'co-2026-12-19';
  window.TB_AGE_CONFIRM_VERSION = AGE_VERSION;
  // 2026-12-21: Pay is never a silent no-op. While the form is incomplete the
  // button looks disabled (is-blocked + aria-disabled) but still takes the
  // tap, so every tap is logged (pay_blocked + reason), explained above the
  // button and scrolled to the field that's missing. Real `disabled` only
  // while a payment is in flight.
  const BLOCK = {
    loading: { label: 'Loading…', msg: 'Checkout is still loading. One moment.', field: null },
    email_incomplete: { label: 'Enter your email', msg: 'Enter your email for the receipt and tracking.', field: 'guestCoRows' },
    address_incomplete: { label: 'Enter shipping address', msg: 'Enter your full shipping address.', field: 'checkoutShipRow' },
    address_restricted: { label: 'Update shipping address', msg: 'Please update your shipping address to continue.', field: 'checkoutShipRow' },
    quoting: { label: 'Getting shipping rate…', msg: 'Getting the shipping price for your address. One moment.', field: null },
    card_incomplete: { label: 'Enter payment details', msg: 'Enter your payment details to continue.', field: 'coCardLabel' },
  };
  const OVERSIZE_CATS = { clubs: 1, bags: 1, shafts: 1 };
  const PO_BOX_RE = /(?:^|[\s,])(?:p\.?\s*o\.?\s*(?:box|bin|drawer)|post\s+office\s+box|p\.?o\.?b\.?\s*#?\d+)\b/i;
  // Mirror functions/lib/shippingValidation.js so buyers see instant inline feedback
  // before tapping Pay when shipping clubs/bags/shafts to a PO Box or AK/HI.
  function oversizeAddressError(product, v) {
    const cat = String((product && product.cat) || '').trim().toLowerCase();
    if (!OVERSIZE_CATS[cat]) return '';
    const a = (v && v.address) || v || {};
    const lines = [a.line1, a.line2].map((s) => String(s || '').trim()).filter(Boolean);
    if (lines.some((line) => PO_BOX_RE.test(line))) {
      return 'Golf clubs, bags, and shafts ship via UPS/FedEx and cannot be delivered to a PO Box. Please enter a street address.';
    }
    const st = String(a.state || '').trim().toUpperCase();
    if (st === 'AK' || st === 'HI') {
      return 'Golf clubs, bags, and shafts currently ship to the contiguous 48 US states only (AK/HI shipping coming soon). Email support@teeboxmarket.com for a custom quote.';
    }
    return '';
  }
  // Verify Stripe Address Element returned all required US fields (not a partial autocomplete state).
  function isFullUsAddress(v) {
    const a = v && v.address;
    return !!(v && String(v.name || '').trim() && a &&
      String(a.line1 || '').trim() &&
      String(a.city || '').trim() &&
      String(a.state || '').trim() &&
      String(a.postal_code || '').trim());
  }
  function blockReason() {
    const q = G.quote || {};
    if (!G.mounted) return 'loading';
    // Same order as the form (2026-12-29): email, address, payment.
    if (!G.emailOk) return 'email_incomplete';
    if (G.addrErr) return 'address_restricted';
    if (!G.addrComplete) return 'address_incomplete';
    if (q.shippingPending || G.quoting) return 'quoting';
    if (!G.cardOk) return 'card_incomplete';
    return '';
  }
  const setPayHint = (m) => { const h = $('coPayHint'); if (h) { h.textContent = m || ''; h.hidden = !m; } };
  function payBlocked(reason, extra) {
    window.coEvent && window.coEvent('pay_blocked', Object.assign({ method: 'card', reason, wallet: G ? (G.walletState || 'none') : 'none' }, extra || {}));
  }
  function updatePayButton() {
    const btn = $('payBtn');
    if (!btn || !G || G.failed) return; // failed: the button is "Try again" (index.html)
    btn.dataset.action = 'guest-pay';
    const q = G.quote || {};
    const guard = $('coExpressGuard'); if (guard) guard.hidden = true;
    if (G.busy) { btn.disabled = true; return; }
    btn.disabled = false;
    const r = blockReason();
    if (r !== G.lastBlock) { G.lastBlock = r; setPayHint(''); } // the old hint no longer applies
    btn.classList.toggle('is-blocked', !!r);
    // Once the exact total is known it rides on the button, since on a phone
    // the summary has scrolled away by the time the buyer reaches email/card.
    // 2026-12-21: flat shipping (now clubs and bags too) is exact before the
    // address, so the total rides on the button from the first screen.
    const exact = !q.shippingPending && Number.isFinite(q.itemCents) && (r === 'email_incomplete' || r === 'card_incomplete' || (r === 'address_incomplete' && q.shippingMethod === 'flat'));
    if (r) { btn.setAttribute('aria-disabled', 'true'); btn.textContent = BLOCK[r].label + (exact ? ' · ' + fmtC(q.itemCents + (q.shippingCents || 0)) : ''); return; }
    btn.removeAttribute('aria-disabled');
    setPayHint('');
    btn.textContent = 'Pay ' + fmtC(q.itemCents + (q.shippingCents || 0));
  }
  // A tap on a blocked Pay: log it, say what's missing, take them there.
  function explainBlocked(r) {
    payBlocked(r);
    const b = r === 'address_restricted' && G && G.addrErr ? Object.assign({}, BLOCK.address_restricted, { msg: G.addrErr }) : BLOCK[r];
    setPayHint(b.msg);
    const el = b.field && $(b.field);
    if (el && el.scrollIntoView) { try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_e) { el.scrollIntoView(); } }
    if (r === 'card_incomplete' && paymentElement && paymentElement.focus) { try { paymentElement.focus(); } catch (_e) {} }
  }

  // 2026-11-30: the seller can't take payment yet. Nothing to retry: the
  // message, and Pay stays off for this open (busy is never cleared).
  function sellerNotReady() {
    if (!G) return;
    G.busy = true;
    setCheckoutError("This seller is finishing payout setup, so this can't be bought yet.");
    const ex = $('coExpress'); if (ex) ex.hidden = true;
    const btn = $('payBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Seller is finishing setup'; }
  }

  async function requote(addr) {
    if (!G) return;
    const mine = G; const seq = ++G.quoteSeq;
    G.quoting = true; renderGuestTotals();
    try {
      const d = await postCPI({ quoteOnly: true, listingId: String(G.product.id), quantity: Number(G.product.__qty || 1),
        shippingAware: true, shipTo: addr || undefined, email: G.email || undefined });
      if (G !== mine || seq !== G.quoteSeq) return;
      G.quote = d;
      if (!d.shippingPending && G.elements) {
        try { G.elements.update({ amount: d.amountCents }); } catch (_e) {}
      }
      setAddrError('');
    } catch (e) {
      if (G !== mine || seq !== G.quoteSeq) return;
      if (e && e.code === 'seller_not_ready') return sellerNotReady();
      setAddrError(e.message || 'We couldn’t price shipping to this address. Check it and try again.');
    } finally {
      if (G === mine && seq === G.quoteSeq) { G.quoting = false; renderGuestTotals(); }
    }
  }

  // Can this browser pay with Apple Pay / Google Pay? Decided before the sheet
  // is drawn, so the express slot never appears and then vanishes.
  async function walletAvailable() {
    if (!EXPRESS_ON || !stripeInstance || typeof stripeInstance.paymentRequest !== 'function') return null;
    try {
      const r = await Promise.race([
        stripeInstance.paymentRequest({ country: 'US', currency: 'usd', total: { label: 'TeeBox', amount: 100 } }).canMakePayment(),
        new Promise((res) => setTimeout(() => res(null), 1500)),
      ]);
      return r && (r.applePay || r.googlePay) ? (r.applePay ? 'Apple Pay' : 'Google Pay') : null;
    } catch (_e) { return null; }
  }

  // Shipping split for the wallet sheet: { carrier, prot, exact }.
  function splitOf(d) {
    const prot = Number(d.protectionCents) || 0;
    const ship = Number(d.shippingCents) || 0;
    const carrier = Number.isFinite(Number(d.carrierCents)) && Number(d.carrierCents) > 0 ? Number(d.carrierCents) : ship - prot;
    return { carrier: Math.max(0, carrier), prot };
  }
  async function zipEstimate(listingId, zip) {
    const { getFunctions, httpsCallable } = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-functions.js');
    const r = await httpsCallable(getFunctions(), 'getShippingEstimate')(zip ? { listingId, zip } : { listingId, lowest: true });
    const e = r.data || {};
    const prot = Number(e.protectionCents) || 0;
    const total = Number.isFinite(Number(e.totalCents)) ? Number(e.totalCents) : (Number(e.shippingCents) || 0) + prot;
    return { carrier: Math.max(0, total - prot), prot, exact: false };
  }
  // Flat categories are priced already; clubs/bags: an exact rate we already
  // got for this ZIP (a full-address quote), else the ZIP estimate.
  async function shipForZip(zip) {
    const q = G.quote || {};
    if (q.shippingMethod === 'flat' || !q.shippingPending) return Object.assign(splitOf(q), { exact: true });
    if (zip && G.exactByZip[zip]) return G.exactByZip[zip];
    return zipEstimate(String(G.product.id), zip);
  }
  const xTotal = (s) => G.quote.itemCents + s.carrier + s.prot;
  const xRates = (s) => [{ id: 'tracked', displayName: 'Tracked shipping · ships in 3 business days', amount: s.carrier }];
  const xLines = (s) => [{ name: String(G.product.name || 'Item').slice(0, 80), amount: G.quote.itemCents }]
    .concat(s.prot > 0 ? [{ name: 'Shipping protection', amount: s.prot }] : []);

  async function mountExpress(mine, q, wallet) {
    const box = $('coExpress'), skel = $('coExpressSkel');
    if (box) box.hidden = false;
    G.exactByZip = {};
    G.xShip = (q.shippingMethod === 'flat' || !q.shippingPending) ? Object.assign(splitOf(q), { exact: true }) : { carrier: 0, prot: 0, exact: false };
    if (q.shippingPending) {
      try { const s = await zipEstimate(String(G.product.id), ''); if (G === mine) G.xShip = s; } catch (_e) { /* the address step prices it */ }
    }
    if (G !== mine) return;
    G.x = stripeInstance.elements({
      mode: 'payment', currency: 'usd', amount: Math.max(50, xTotal(G.xShip)),
      // Temporary: align all guest Stripe Elements with the deployed Dec 24 createPaymentIntent until Firebase deploy access is live.
      paymentMethodTypes: ['card'], // Apple Pay / Google Pay ride on card
      ...(q.onBehalfOf ? { onBehalfOf: q.onBehalfOf } : {}),
      appearance: G.appearance,
    });
    const ece = G.x.create('expressCheckout', {
      buttonHeight: 48,
      buttonType: { applePay: 'buy', googlePay: 'buy' },
      buttonTheme: { applePay: 'black', googlePay: 'black' },
      paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'auto', paypal: 'auto' },
      layout: { maxColumns: 1, maxRows: 0, overflow: 'never' },
    });
    G.ece = ece;
    ece.on('ready', (ev) => {
      if (G !== mine) return;
      const m = (ev && ev.availablePaymentMethods) || {};
      const shown = Object.keys(m).filter((k) => m[k]);
      if (skel) skel.hidden = true;
      if (!shown.length) { G.walletState = 'unavailable'; if (box) box.hidden = true; window.coEvent && window.coEvent('wallet_unavailable', {}); return; }
      G.walletState = 'shown:' + shown.join('+');
      window.coEvent && window.coEvent('wallet_shown', { wallets: shown.join(',') });
      updatePayButton();
    });
    ece.on('click', (ev) => {
      if (G !== mine) return;
      setExpressError('');
      window.coEvent && window.coEvent('wallet_tapped', { wallet: ev.expressPaymentType });
      ev.resolve({
        emailRequired: true, shippingAddressRequired: true, allowedShippingCountries: ['US'],
        shippingRates: xRates(G.xShip), lineItems: xLines(G.xShip),
        business: { name: 'TeeBox' },
      });
    });
    // The sheet hands us the destination (city, state, ZIP; never the street).
    // Clubs/bags: the server prices that destination and the sheet shows it.
    // Pay is always priced from the full street address (2026-12-19, option A):
    // if that differs, nothing is charged and the buyer sees the real total
    // (next wallet tap shows it, or the card form). If the sheet can't be
    // priced in time, it is refused and the card form takes over.
    ece.on('shippingaddresschange', async (ev) => {
      if (G !== mine) return ev.reject();
      const zip = String((ev.address && ev.address.postal_code) || '').slice(0, 5);
      G.walletQuoteId = null;
      const t0 = Date.now();
      try {
        let s;
        if (G.quote.shippingMethod === 'flat' || !G.quote.shippingPending) s = await shipForZip(zip);
        // Option A: a Pay attempt already priced this ZIP from the street
        // address; show that real total in the sheet (Pay re-checks it).
        else if (zip && G.exactByZip[zip]) s = G.exactByZip[zip];
        else {
          const d = await Promise.race([
            postCPI({ quoteOnly: true, walletQuote: true, listingId: String(G.product.id), quantity: Number(G.product.__qty || 1),
              shippingAware: true, shipTo: { address: ev.address || {} } }),
            new Promise((_r, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'timeout' })), WALLET_QUOTE_MS)),
          ]);
          if (G !== mine) return ev.reject();
          s = Object.assign(splitOf(d), { exact: true });
          G.walletQuoteId = d.walletQuoteId || null;
          window.coEvent && window.coEvent('wallet_repriced', { ms: Date.now() - t0 });
        }
        G.xShip = s; G.xZip = zip;
        G.x.update({ amount: xTotal(s) });
        ev.resolve({ shippingRates: xRates(s), lineItems: xLines(s) });
      } catch (e) {
        try { ev.reject(); } catch (_e) {}
        if (G !== mine) return;
        G.xFallback = true;
        window.coEvent && window.coEvent('wallet_quote_failed', { reason: String((e && (e.code || e.status)) || 'error').slice(0, 30) });
      }
    });
    ece.on('cancel', () => {
      if (G !== mine) return;
      window.coEvent && window.coEvent('wallet_cancelled', {});
      if (G.xFallback) { G.xFallback = false; cardFallback(); }
    });
    ece.on('loaderror', (ev) => { if (G === mine) window.coEvent && window.coEvent('payment_form_error', { path: 'wallet', stage: 'load',
      reason: String((ev && ev.error && (ev.error.code || ev.error.type)) || 'loaderror').slice(0, 60) }); });
    ece.on('confirm', (ev) => expressPay(ev, mine, wallet));
    ece.mount('#express-element');
  }

  // The wallet couldn't price shipping in time: point to the card form, which
  // prices from the full address and shows the correct total before Pay.
  function cardFallback() {
    setExpressError('We couldn’t get the shipping price in time. Pay by card below: your total updates as soon as you enter your address.');
    const card = $('coCardLabel') || $('payment-element');
    if (card && card.scrollIntoView) { try { card.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_e) { card.scrollIntoView(); } }
  }

  async function expressPay(ev, mine, walletName) {
    if (G !== mine) return ev.paymentFailed({ reason: 'fail' });
    const method = ev.expressPaymentType || 'wallet';
    const label = method === 'apple_pay' ? 'Apple Pay' : method === 'google_pay' ? 'Google Pay' : (walletName || 'the wallet');
    const fail = (msg) => {
      try { ev.paymentFailed({ reason: 'fail' }); } catch (_e) {}
      if (G !== mine) return;
      G.busy = false; setExpressError(msg); updatePayButton();
    };
    G.busy = true; updatePayButton(); setExpressError('');
    window.coEvent && window.coEvent('pay_tapped', { method });
    try {
      const sub = await G.x.submit();
      if (sub && sub.error) return fail(friendlyStripeError(sub.error));
      const email = (ev.billingDetails && ev.billingDetails.email) || '';
      const sa = ev.shippingAddress || {};
      const shipTo = { name: sa.name || (ev.billingDetails && ev.billingDetails.name) || '', address: sa.address || null };
      const d = await postCPI(Object.assign({
        listingId: String(G.product.id), quantity: Number(G.product.__qty || 1), shippingAware: true,
        email, age18: true, shipTo,
      }, payExtras()));
      if (G !== mine) return fail('');
      if (window.tbMarkMyHold) window.tbMarkMyHold(G.product.id, String(d.clientSecret).split('_secret')[0]);
      if (d.amountCents !== xTotal(G.xShip)) {
        // The exact rate for the full address isn't the ZIP estimate the
        // wallet showed. Nothing is charged; the next tap shows the real one.
        const exact = Object.assign(splitOf(d), { exact: true });
        if (G.xZip) G.exactByZip[G.xZip] = exact;
        G.xShip = exact;
        try { G.x.update({ amount: d.amountCents }); } catch (_e) {}
        window.coEvent && window.coEvent('checkout_blocked', { step: 'express', reason: 'rate_changed', diffCents: d.amountCents - xTotal(G.xShip) });
        return fail('Shipping to your street address is ' + fmtC(d.shippingCents) + ', so your total is ' + fmtC(d.amountCents) + '. Nothing was charged. Tap ' + label + ' again to pay ' + fmtC(d.amountCents) + ', or pay by card below.');
      }
      rememberPayment(d, email);
      window.coEvent && window.coEvent('payment_submitted', { method });
      const { error, paymentIntent } = await stripeInstance.confirmPayment({
        elements: G.x, clientSecret: d.clientSecret, redirect: 'if_required',
        confirmParams: { return_url: 'https://teeboxmarket.com/?checkout=complete', shipping: shipTo.address ? shipTo : undefined },
      });
      if (error) {
        window.coEvent && window.coEvent('payment_failed', { method, reason: String(error.decline_code || error.code || error.type || 'unknown').slice(0, 60) });
        return fail(friendlyStripeError(error));
      }
      if (paymentIntent && (paymentIntent.status === 'succeeded' || paymentIntent.status === 'processing')) {
        return paid(mine, d, paymentIntent, email, method);
      }
      fail('Payment was not completed. Please try again.');
    } catch (e) {
      if (e && e.code === 'seller_not_ready') { fail(''); if (G === mine) sellerNotReady(); return; }
      if (e && e.status === 412 && /age-required/.test(e.message)) return fail('Please confirm you’re 18 or older.');
      fail((e && e.message) || 'Could not start payment. Try again.');
    }
  }

  function rememberPayment(d, email) {
    const piId = String(d.clientSecret).split('_secret_')[0];
    try {
      const meta = { listingId: String(G.product.id), itemCents: d.itemCents, qty: Number(G.product.__qty || 1) };
      window.__tbCheckoutMeta = Object.assign({ piId }, meta);
      sessionStorage.setItem('tb_co_' + piId, JSON.stringify(meta));
      sessionStorage.setItem('tb_guest_email', email);
    } catch (_e) {}
  }

  // ── Ready before Buy (2026-12-29) ─────────────────────────────────────
  // When a guest opens a listing: load Stripe, ask it once whether this
  // browser has Apple Pay / Google Pay, and get the price with shipping. The
  // price check holds nothing and sends no events; the checkout uses it if
  // Buy comes within a minute. Before this, all three started at the Buy tap.
  let walletMemo = null;
  function walletOnce() {
    if (!walletMemo) {
      walletMemo = Promise.resolve(ensureStripeLoaded())
        .then(() => (stripeInstance ? walletAvailable() : null))
        .catch(() => null)
        .then((v) => { if (!stripeInstance) walletMemo = null; return v; });
    }
    return walletMemo;
  }
  const WARM_MS = 60000;
  let warm = null;
  function warmCheckout(id, tries) {
    if (!id || window.CURRENT_USER || isNative()) return;
    if (!(window.tbGuestCheckoutEligible && window.tbGuestCheckoutEligible())) {
      // The guest-checkout flag may still be loading on a direct landing.
      if ((tries || 0) < 10) setTimeout(() => { if (warmWanted === String(id)) warmCheckout(id, (tries || 0) + 1); }, 300);
      return;
    }
    walletOnce();
    if (warm && warm.id === String(id) && Date.now() - warm.at < WARM_MS) return;
    const w = warm = { id: String(id), at: Date.now(), quote: null };
    w.quote = postCPI({ quoteOnly: true, listingId: String(id), quantity: 1, shippingAware: true }, true);
    w.quote.then((q) => walletOnce().then(() => primeStripeFrames(q && q.amountCents)), () => { if (warm === w) warm = null; });
  }
  // Stripe's card form is a set of frames that each download on first use
  // (about 0.9 s on a phone). Drawing one off-screen once, while the guest
  // reads the listing, puts those files in the browser's cache so the real
  // form appears at once. Nothing is shown, sent or charged; removed when drawn.
  let primed = false;
  function primeStripeFrames(amount) {
    if (primed || !stripeInstance || G) return;
    primed = true;
    try {
      const host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:absolute;left:-9999px;top:0;width:320px;height:1px;overflow:hidden;visibility:hidden;';
      document.body.appendChild(host);
      const els = stripeInstance.elements({ mode: 'payment', currency: 'usd', amount: Math.max(50, Number(amount) || 100), paymentMethodTypes: ['card', 'link'] });
      const pe = els.create('payment', { wallets: { applePay: 'never', googlePay: 'never', link: 'never' } });
      let gone = false;
      const done = () => { if (gone) return; gone = true; try { pe.destroy(); } catch (_e) {} try { host.remove(); } catch (_e) {} };
      pe.on('ready', () => setTimeout(done, 400));
      pe.on('loaderror', done);
      setTimeout(done, 15000);
      pe.mount(host);
    } catch (_e) { /* the real form still loads the normal way */ }
  }
  let warmWanted = null;
  window.__tbWarmState = () => ({ id: warm && warm.id, stripe: !!stripeInstance }); // test hook (no behaviour)

  // The checkout could not start (Stripe did not load, or the price check
  // failed). index.html turns Pay into "Try again"; this takes the greyed,
  // disabled look off it and puts the reason right above it (2026-12-29).
  window.tbGuestMountFailed = function (msg) {
    if (G) G.failed = true;
    document.body.classList.remove('co-loading');
    const btn = $('payBtn');
    if (btn) { btn.classList.remove('is-blocked'); btn.removeAttribute('aria-disabled'); btn.disabled = false; }
    setPayHint(msg || '');
  };

  // Called by openCheckout (index.html) in place of mountPaymentElement.
  window.mountGuestCheckout = async function mountGuestCheckout(product) {
    const mine = G = { product, quote: null, quoteSeq: 0, emailOk: false, email: '', cardOk: false, addrComplete: false, mounted: false, exactByZip: {} };
    document.body.classList.add('guest-checkout', 'co-loading');
    const rows = $('guestCoRows'); if (rows) rows.hidden = false;
    const ageRow = $('checkoutAgeRow'); if (ageRow) ageRow.style.display = '';
    const iab = window.tbInAppBrowser();
    try { showChromeCard(product); } catch (_e) {}
    const ih = $('guestIabHint'); if (ih) ih.hidden = !iab || inAndroidIab(); // Android: the Chrome card replaces the small link
    const ihl = $('guestIabBtnLabel'); if (ihl) ihl.textContent = isIOS(navigator.userAgent) ? 'Open in Safari for Apple Pay' : 'Open in browser for Google Pay';
    const sr = $('checkoutShipRow'); if (sr) sr.style.display = '';
    const ce = $('card-errors'); if (ce) ce.style.display = '';
    const ex = $('coExpress'); if (ex) ex.hidden = true;
    const sk = $('coExpressSkel'); if (sk) sk.hidden = false;
    setExpressError(''); setAddrError('');
    updatePayButton();

    // 2026-12-29: the price check (no hold) starts at once, alongside the
    // Stripe script, instead of after it. Flat shipping is known now;
    // clubs/bags wait for the address. The wallet check follows the script.
    // A script that has not arrived in 10 s is logged: before this, a checkout
    // stuck here sent nothing (2 of 50 since 12-22 sat 13 s and 60 s).
    const slowT = setTimeout(() => { if (G === mine && !stripeInstance && window.coEvent) window.coEvent('payment_form_error', { path: 'guest', stage: 'stripe_js', reason: 'slow_10s' }); }, 10000);
    const stripeReady = Promise.resolve(ensureStripeLoaded()).then((v) => { clearTimeout(slowT); return v; }, (e) => { clearTimeout(slowT); throw e; });
    const qty1 = Number(product.__qty || 1);
    const freshQuote = () => postCPI({ quoteOnly: true, listingId: String(product.id), quantity: qty1, shippingAware: true });
    // The price fetched when the listing opened, if it is under a minute old.
    const pre = warm && warm.id === String(product.id) && qty1 === 1 && Date.now() - warm.at < WARM_MS ? warm.quote : null;
    warm = null;
    const [q, wallet] = await Promise.all([
      pre ? pre.catch(freshQuote) : freshQuote(),
      stripeReady.then(() => (G === mine && stripeInstance ? walletOnce() : null)),
    ]);
    if (G !== mine) return null;
    if (!stripeInstance) {
      window.coEvent && window.coEvent('payment_form_error', { path: 'guest', stage: 'stripe_js', reason: 'load_failed' });
      throw new Error('Stripe failed to load.');
    }
    G.quote = q;
    // 2026-12-29: one event per field the first time the shopper puts anything
    // in it. Only that typing started and in which field; never what was typed.
    const typed = {};
    const typingStarted = (field) => {
      if (G !== mine || typed[field]) return;
      typed[field] = true;
      window.coEvent && window.coEvent('typing_started', { reason: field });
    };

    G.appearance = {
      theme: 'stripe',
      variables: { colorPrimary: '#22402b', colorBackground: '#ffffff', colorText: '#1c1c18', colorDanger: '#c0392b',
        fontFamily: 'DM Sans, system-ui, sans-serif', fontSizeBase: '16px', borderRadius: '10px', spacingUnit: '4px' },
      rules: { '.Input': { padding: '12px', boxShadow: 'none', border: '1px solid #e8e8e4' }, '.Label': { fontWeight: '500' } },
    };
    // 'none' = this browser can't use Apple Pay / Google Pay at all (checked
    // before Stripe draws anything); 'unavailable' = Stripe drew no button.
    G.walletState = wallet ? 'checking' : 'none';
    if (wallet) mountExpress(mine, q, wallet).catch(() => { const b = $('coExpress'); if (b && G === mine) { b.hidden = true; G.walletState = 'unavailable'; } });

    // Deferred intent: no PaymentIntent exists until Pay. card+link match the
    // server's guest PI types; wallets are the express button above.
    G.elements = stripeInstance.elements({
      mode: 'payment', currency: 'usd',
      amount: Math.max(50, q.amountCents || q.itemCents || 50),
      paymentMethodTypes: ['card', 'link'],
      // Must match the payment's on_behalf_of or Stripe refuses the payment.
      ...(q.onBehalfOf ? { onBehalfOf: q.onBehalfOf } : {}),
      appearance: G.appearance,
    });
    stripeElements = G.elements;
    const emailEl = G.elements.create('linkAuthentication', {});
    emailEl.mount('#guest-email-element');
    emailEl.on('change', (ev) => {
      if (G !== mine) return;
      G.email = (ev.value && ev.value.email) || '';
      G.emailOk = !!ev.complete;
      if (ev.empty === false || G.email) typingStarted('email');
      updatePayButton();
      // Cart reminder (2026-12-21): a valid email, saved a moment after typing stops.
      clearTimeout(G.crTimer);
      if (G.emailOk) G.crTimer = setTimeout(() => { if (G === mine && G.emailOk && window.tbSaveCartReminder) window.tbSaveCartReminder(G.product && G.product.id, G.email); }, 1500);
    });
    G.emailEl = emailEl;

    paymentElement = G.elements.create('payment', {
      layout: { type: 'tabs', defaultCollapsed: false },
      // Enable Stripe Link autofill alongside dynamic BNPL/PayPal/card tabs;
      // Apple Pay / Google Pay stay in the top express button when available.
      wallets: { applePay: 'never', googlePay: 'never', link: 'auto' },
    });
    const shownFrom = Date.now();
    paymentElement.on('ready', () => {
      if (G !== mine) return;
      document.body.classList.remove('co-loading');
      window.coEvent && window.coEvent('payment_form_shown', { ms: Date.now() - shownFrom, express: wallet || 'none' });
      window.coEvent && window.coEvent('payment_form_ready', { path: 'guest', ms: Date.now() - shownFrom });
    });
    paymentElement.on('loaderror', (ev) => { if (G === mine) window.coEvent && window.coEvent('checkout_blocked', { step: 'payment_form', reason: String((ev && ev.error && (ev.error.code || ev.error.type)) || 'load_error').slice(0, 60) }); });
    paymentElement.on('loaderror', (ev) => { if (G === mine) window.coEvent && window.coEvent('payment_form_error', { path: 'guest', stage: 'load',
      reason: String((ev && ev.error && (ev.error.code || ev.error.type)) || 'loaderror').slice(0, 60) }); });
    paymentElement.mount('#payment-element');
    const apiKey = 'g_' + String(product.id) + '_' + Date.now().toString(36); // guests have no PaymentIntent yet
    paymentElement.on('change', (ev) => {
      if (G !== mine) return;
      setCheckoutError(ev.error ? ev.error.message : '');
      G.cardOk = !!(ev && ev.complete);
      if (ev && ev.value && ev.value.type) G.payMethod = String(ev.value.type);
      if (ev && (ev.empty === false || ev.complete)) typingStarted('card');
      if (ev && ev.complete && window.tbAddPaymentInfo) window.tbAddPaymentInfo(G.product, apiKey);
      updatePayButton();
    });

    // Stripe's Address Element suggests addresses as the buyer types, US only.
    // 2026-12-29: suggestions and the US default are set outright, so the
    // city, state and ZIP boxes are there from the start.
    addressElement = G.elements.create('address', {
      mode: 'shipping', allowedCountries: ['US'],
      autocomplete: { mode: 'automatic' },
      display: { name: 'full' },
      // The ZIP typed for the listing's shipping estimate comes along.
      defaultValues: { address: Object.assign({ country: 'US' }, window.TBShip && window.TBShip.checkout.savedZip && window.TBShip.checkout.savedZip() ? { postal_code: window.TBShip.checkout.savedZip() } : {}) },
    });
    addressElement.mount('#address-element');
    addressElement.on('change', (ev) => {
      if (G !== mine) return;
      { const a = (ev.value && ev.value.address) || {};
        if (ev.complete || (ev.value && ev.value.name) || a.line1 || a.line2 || a.city || a.state || a.postal_code) typingStarted('address'); }
      const fullAddr = !!(ev.complete && isFullUsAddress(ev.value));
      const restrictMsg = oversizeAddressError(G.product, ev.value);
      G.addrErr = restrictMsg || '';
      G.addrComplete = fullAddr && !restrictMsg;
      G.addr = (fullAddr && !restrictMsg) ? addrPayload(ev.value) : null;
      if (restrictMsg) setAddrError(restrictMsg);
      else if (fullAddr) setAddrError('');
      if (fullAddr && window.TBShip) window.TBShip.checkout.zip(ev.value && ev.value.address && ev.value.address.postal_code);
      if (G.quote && G.quote.shippingMethod !== 'flat' && G.addrComplete) {
        clearTimeout(G.qT); G.qT = setTimeout(() => requote(G.addr), 350);
      } else if (G.quote && G.quote.shippingMethod !== 'flat' && !G.addrComplete) {
        G.quote = Object.assign({}, G.quote, { shippingPending: true });
        if (!restrictMsg) setAddrError('');
      }
      renderGuestTotals();
    });
    G.mounted = true;
    renderGuestTotals();
    return { amountCents: q.amountCents, itemCents: q.itemCents, shippingCents: q.shippingCents, shippingPending: q.shippingPending, guest: true };
  };

  async function guestPay() {
    if (!G || G.busy) return;
    const mine = G;
    const btn = $('payBtn');
    window.coEvent && window.coEvent('pay_tapped', { method: 'card', wallet: G.walletState || 'none' });
    const blocked = blockReason();
    if (blocked) return explainBlocked(blocked);
    const label = btn ? btn.textContent : 'Pay';
    G.busy = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Processing payment…'; }
    setCheckoutError(''); setPayHint('');
    // Card problems under the card, address problems under the address, and
    // always a line above Pay so it's seen. Every stop is logged.
    // Nothing the buyer typed is cleared.
    const fail = (msg, where, reason, extra) => {
      if (reason) payBlocked(reason, extra);
      if (G !== mine) return;
      if (where === 'addr') setAddrError(msg); else setCheckoutError(msg);
      G.busy = false;
      if (btn) btn.textContent = label;
      updatePayButton();
      setPayHint(msg);
    };
    try {
      const sub = await G.elements.submit();
      if (sub && sub.error) return fail(friendlyStripeError(sub.error), null, 'validation_error', { code: String(sub.error.code || sub.error.type || 'unknown').slice(0, 60) });
      const av = await addressElement.getValue();
      if (!av || !av.complete || !isFullUsAddress(av.value)) {
        return fail('Please enter your complete shipping address (street, city, state, and ZIP).', 'addr', 'address_incomplete');
      }
      const restrictErr = oversizeAddressError(G.product, av.value);
      if (restrictErr) return fail(restrictErr, 'addr', 'address_restricted');
      const shipTo = addrPayload(av.value);
      // The PaymentIntent — and the listing hold — start here, not at sheet open.
      const d = await postCPI(Object.assign({
        listingId: String(G.product.id), quantity: Number(G.product.__qty || 1), shippingAware: true,
        email: G.email, age18: true, shipTo,
      }, payExtras()));
      if (G !== mine) return;
      if (window.tbMarkMyHold) window.tbMarkMyHold(G.product.id, String(d.clientSecret).split('_secret')[0]);
      const expected = (G.quote && Number.isFinite(G.quote.itemCents)) ? G.quote.itemCents + (G.quote.shippingCents || 0) : null;
      if (expected != null && d.amountCents !== expected) {
        // Price moved between quote and Pay (e.g. carrier rate). Show it; buyer taps again.
        G.quote = Object.assign({}, G.quote, { itemCents: d.itemCents, shippingCents: d.shippingCents, carrierCents: d.carrierCents, protectionCents: d.protectionCents, shippingPending: false, amountCents: d.amountCents });
        try { G.elements.update({ amount: d.amountCents }); } catch (_e) {}
        renderGuestTotals();
        return fail('The total changed to ' + fmtC(d.amountCents) + '. Nothing was charged. Tap Pay to confirm.', null, 'total_changed', { diffCents: d.amountCents - expected });
      }
      const payMethod = G.payMethod || 'card';
      rememberPayment(d, G.email);
      window.coEvent && window.coEvent('payment_submitted', { method: payMethod });
      const { error, paymentIntent } = await stripeInstance.confirmPayment({
        elements: G.elements, clientSecret: d.clientSecret, redirect: 'if_required',
        confirmParams: {
          return_url: 'https://teeboxmarket.com/?checkout=complete',
          receipt_email: G.email || undefined,
          shipping: shipTo && shipTo.address ? shipTo : undefined,
        },
      });
      if (error) { window.coEvent && window.coEvent('payment_failed', { method: payMethod, reason: String(error.decline_code || error.code || error.type || 'unknown').slice(0, 60) }); return fail(friendlyStripeError(error)); }
      if (paymentIntent && (paymentIntent.status === 'succeeded' || paymentIntent.status === 'processing')) {
        return paid(mine, d, paymentIntent, G.email, payMethod);
      }
      fail('Payment was not completed. Please try again.', null, 'not_completed', { status: String((paymentIntent && paymentIntent.status) || 'none') });
    } catch (e) {
      if (e && e.status === 412 && /age-required/.test(e.message)) return fail('Please confirm you’re 18 or older.', null, 'server_error', { status: 412 });
      if (e && e.code === 'seller_not_ready') { payBlocked('seller_not_ready'); if (G === mine) sellerNotReady(); return; }
      fail((e && e.message) || 'Could not start payment. Try again.', e && e.status === 412 ? 'addr' : undefined, 'server_error', { status: Number(e && e.status) || 0, code: String((e && e.code) || '').slice(0, 60) });
    }
  }

  // Paid (card or wallet): Purchase pixel, local sold state, the calm
  // "Order placed" screen.
  function paid(mine, d, paymentIntent, email, method) {
    if (G !== mine) return;
    const product = G.product;
    if (paymentIntent.status === 'succeeded') {
      window.fbTrack && window.fbTrack('Purchase', { content_ids: [String(product.id)], content_type: 'product', value: (d.itemCents || paymentIntent.amount) / 100, currency: 'USD', order_id: paymentIntent.id, num_items: Number(product.__qty || 1) },
        { eventID: 'purchase_' + paymentIntent.id, once: 'purchase_' + paymentIntent.id });
    }
    window.coEvent && window.coEvent('payment_succeeded_client', { method, processing: paymentIntent.status === 'processing' });
    try {
      const idx = (window.PRODUCTS || []).findIndex((x) => String(x.id) === String(product.id));
      if (idx !== -1 && paymentIntent.status === 'succeeded') {
        const t = window.PRODUCTS[idx];
        const sold = Math.max(0, Number(t.quantitySold || 0)) + Number(product.__qty || 1);
        t.quantitySold = sold; if (sold >= Math.max(1, Number(t.quantity || 1))) t.status = 'sold';
      }
    } catch (_e) {}
    closeCheckoutDirect();
    const dbd = $('detailBackdrop'); if (dbd) dbd.classList.remove('open');
    showGuestDone({ product, email, d, processing: paymentIntent.status === 'processing' });
    if (window.loadListings) setTimeout(() => { try { window.loadListings(); } catch (_e) {} }, 1500);
  }

  function showGuestDone({ product, email, d, processing }) {
    const box = $('coDoneBackdrop');
    if (!box) { window.showToast && window.showToast('Payment successful. Check your email for your receipt.', 'success'); return; }
    const img = $('coDoneImg');
    if (img) {
      img.textContent = '';
      const src = product.photos && product.photos.length && window.safeImgUrl && window.safeImgUrl(product.photos[0]) && window.variantImgUrl ? window.variantImgUrl(product, 0, 'w400') : '';
      if (src) { const i = document.createElement('img'); i.src = src; i.alt = ''; img.appendChild(i); img.classList.remove('placeholder-art'); }
      else { img.classList.add('placeholder-art'); }
    }
    setText('coDoneName', product.name || '');
    const q = Number(product.__qty || 1);
    setText('coDoneMeta', [product.brand, product.condition].filter(Boolean).join(' · ') + (q > 1 ? ' · Qty ' + q : ''));
    const prot = Number(d.protectionCents) || 0;
    setText('coDoneItem', fmtC(Number(d.itemCents) || 0));
    setText('coDoneShip', fmtC(Math.max(0, (Number(d.shippingCents) || 0) - prot)));
    const pr = $('coDoneProtRow'); if (pr) pr.hidden = !(prot > 0);
    setText('coDoneProt', prot > 0 ? fmtC(prot) : '');
    setText('coDoneTotal', fmtC(Number(d.amountCents) || 0));
    setText('coDoneSub', processing ? 'Your payment is processing. We’ll email you when it confirms.' : 'Your payment went through and the seller has been told.');
    const mail = $('coDoneMail');
    if (mail) {
      mail.textContent = '';
      if (email) {
        const a = document.createElement('span'); a.textContent = 'We’ve emailed your receipt to ';
        const b = document.createElement('strong'); b.textContent = email;
        const c = document.createElement('span'); c.textContent = '. Its link saves the order to a free TeeBox account, no password needed.';
        mail.append(a, b, c);
      }
    }
    box.classList.add('open');
  }

  // Close: tear down guest-only rows; index.html's closeCheckoutDirect does the rest.
  function wrapClose() {
    const orig = window.closeCheckoutDirect;
    if (typeof orig !== 'function' || orig.__guestWrapped) return;
    const w = function () {
      const was = G; G = null;
      document.body.classList.remove('guest-checkout', 'co-loading');
      const rows = $('guestCoRows'); if (rows) rows.hidden = true;
      const ih = $('guestIabHint'); if (ih) ih.hidden = true;
      const cc = $('coChromeCard'); if (cc) cc.hidden = true;
      chromeWhy = '';
      const ex = $('coExpress'); if (ex) ex.hidden = true;
      setExpressError(''); setAddrError(''); setPayHint('');
      const pb = $('payBtn'); if (pb) { pb.classList.remove('is-blocked'); pb.removeAttribute('aria-disabled'); }
      if (was && was.emailEl) { try { was.emailEl.unmount(); } catch (_e) {} }
      if (was && was.ece) { try { was.ece.unmount(); } catch (_e) {} }
      if (was) { const ar = $('checkoutAgeRow'); if (ar) ar.style.display = 'none'; }
      return orig.apply(this, arguments);
    };
    w.__guestWrapped = true;
    window.closeCheckoutDirect = w;
    try { closeCheckoutDirect = w; } catch (_e) {} // the inline binding used by in-page callers
  }
  wrapClose();

  function bind() {
    const A = window.__actions;
    if (!A) return false;
    A['guest-pay'] = () => { guestPay(); };
    A['close-co-done'] = () => { const b = $('coDoneBackdrop'); if (b) b.classList.remove('open'); };
    A['iab-open-browser'] = () => openInBrowser();
    A['iab-copy-link'] = () => {
      const url = currentDeepLink();
      try { navigator.clipboard.writeText(url); window.showToast && window.showToast('Link copied. Paste it into Safari or Chrome.', 'success'); } catch (_e) {}
    };
    return true;
  }
  if (!bind()) document.addEventListener('DOMContentLoaded', bind);

  // 2026-12-21: Sign In while looking at a listing brings the buyer back to
  // it. The header/drawer Sign In normally goes to the full sign-in screen and
  // the listing is lost; with a listing open, sign-in goes through requireAuth,
  // which reopens the listing once signed in. Capture phase, so it doesn't
  // depend on which script registered the show-auth action.
  // On desktop the open sheet covers the header, so a buyer closes the listing
  // first: the last listing closed in the past 10 minutes counts too.
  let lastListing = null;
  (function watchSheet() {
    const bd = $('detailBackdrop'), g = $('detailGallery');
    if (!bd || !g || typeof MutationObserver !== 'function') { if (!bd) document.addEventListener('DOMContentLoaded', watchSheet, { once: true }); return; }
    let openId = null;
    new MutationObserver(() => {
      if (bd.classList.contains('open')) openId = g.dataset.listingId || openId;
      else if (openId) { lastListing = { id: openId, at: Date.now() }; openId = null; }
      // 2026-12-29: a guest has a listing open: get checkout ready (above).
      const now = bd.classList.contains('open') ? (g.dataset.listingId || null) : null;
      if (now !== warmWanted) { warmWanted = now; if (now) setTimeout(() => { if (warmWanted === now) warmCheckout(now, 0); }, 250); }
    }).observe(bd, { attributes: true, attributeFilter: ['class', 'data-listing-id'], subtree: true });
  })();
  document.addEventListener('click', (ev) => {
    const t = ev.target && ev.target.closest && ev.target.closest('[data-action="show-auth"]');
    if (!t || window.CURRENT_USER || typeof window.requireAuth !== 'function') return;
    const bd = $('detailBackdrop'), g = $('detailGallery');
    const id = (bd && bd.classList.contains('open') && g && g.dataset.listingId) ||
      (lastListing && Date.now() - lastListing.at < 600000 ? lastListing.id : null);
    if (!id) return;
    ev.preventDefault(); ev.stopPropagation();
    window.coEvent && window.coEvent('signin_from_listing', { listingId: String(id) });
    window.requireAuth('to continue', () => { if (window.openDetailModal) window.openDetailModal(id); });
  }, true);

  // Test hook (no behaviour): lets the local e2e read state.
  window.__guestCheckoutState = () => (G ? { mounted: G.mounted, emailOk: G.emailOk, cardOk: G.cardOk, addrComplete: G.addrComplete, quote: G.quote, express: !!G.ece, xShip: G.xShip || null, walletQuoteId: G.walletQuoteId || null } : null);
})();

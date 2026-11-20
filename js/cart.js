// ─────────────────────────────────────────────────────────────────────
// CART (2026-11-17, branch feat/cart — not deployed).
//
// Add to Cart on listing cards and the listing sheet, a cart icon with the
// item count (desktop nav + mobile/app tab bar), a cart page grouped by
// seller, and ONE checkout for the whole cart: one payment (card, Link,
// Apple Pay, Google Pay), one order per seller (server: createCartCheckout →
// stripeWebhook → lib/cartCheckout.finalizeCart).
//
// Buy Now is untouched: none of this code runs on the Buy Now path, and
// nothing here reads or writes Buy Now's checkout state.
//
// The cart itself lives on this device (localStorage) and holds nothing:
// items are only held for the buyer once they start checkout (10 minutes,
// same rule as Buy Now). The cart page asks the server (cartQuote) what is
// still available, so a sold or held item shows a clear message.
// Classic script, loaded deferred after app-main.js; uses its globals
// (window.__actions, showToast, requireAuth, ensureStripeLoaded,
// friendlyStripeError, CLOUD_FUNCTION_URL).
// ─────────────────────────────────────────────────────────────────────
(function () {
  'use strict';
  const A = window.__actions || (window.__actions = {});
  const KEY = 'tb_cart_v1';
  const MAX_LINES = 20;
  const esc = (s) => (window.safeText ? window.safeText(s) : String(s == null ? '' : s));
  const attr = (s) => (window.safeAttr ? window.safeAttr(s) : String(s == null ? '' : s));
  const fmt = (c) => '$' + (Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const ico = (n) => (window.ICONS && window.ICONS[n]) || '';
  const toast = (m, v) => { try { window.showToast && window.showToast(m, v); } catch (_e) {} };
  const ph = (ev, props) => { try { window.posthog && window.posthog.capture(ev, props || {}); } catch (_e) {} };
  const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

  // ── Off switch (cart step 2, Jake 2026-11-20) ─────────────────────────
  // Same pattern as guest checkout: on for everyone only when the public
  // flag config/features.cart is true (one Firestore write, no deploy);
  // before that, only in a browser session opened with ?cartco=1. Never in
  // the app (iOS is step 7). CART_ON is the hard kill switch. While off,
  // index.html hides every cart surface (body:not(.tb-cart-on)) and the
  // Add to Cart action does nothing, so the page is exactly today's.
  const CART_ON = true;
  try {
    const q = new URLSearchParams(location.search).get('cartco');
    if (q === '1') sessionStorage.setItem('tb_cartco', '1');
    else if (q === '0') sessionStorage.removeItem('tb_cartco');
  } catch (_e) {}
  const nativeNow = () => isNative || document.body.classList.contains('is-native');
  const cartFlagOn = () => !!(window.FEATURE_FLAGS && window.FEATURE_FLAGS.cart === true);
  const cartTester = () => { try { return sessionStorage.getItem('tb_cartco') === '1'; } catch (_e) { return false; } };
  const cartEligible = () => CART_ON && (cartFlagOn() || cartTester()) && !nativeNow();
  window.tbCartEligible = cartEligible;
  function applyCartGate() {
    const on = cartEligible();
    document.body.classList.toggle('tb-cart-on', on);
    return on;
  }
  applyCartGate();
  (function waitFlags(n) {
    if (window.firebaseAuth && typeof window.loadFeatureFlags === 'function') {
      try { Promise.resolve(window.loadFeatureFlags()).then(applyCartGate, applyCartGate); } catch (_e) {}
      return;
    }
    if (n > 0) setTimeout(() => waitFlags(n - 1), 500);
  })(40);
  const fnUrl = (name) => String(typeof CLOUD_FUNCTION_URL === 'string' ? CLOUD_FUNCTION_URL
    : 'https://us-central1-teebox-market.cloudfunctions.net/createPaymentIntent').replace(/createPaymentIntent$/, name);
  async function callable(name, data) {
    const { getFunctions, httpsCallable } = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-functions.js');
    const r = await httpsCallable(getFunctions(), name, { timeout: 60000 })(data);
    return (r && r.data) || {};
  }

  // ── Store ───────────────────────────────────────────────────────────
  function read() {
    try {
      const a = JSON.parse(localStorage.getItem(KEY) || '[]');
      return Array.isArray(a) ? a.filter((x) => x && typeof x.id === 'string').slice(0, MAX_LINES) : [];
    } catch (_e) { return []; }
  }
  // Storage that throws (some private modes) falls back to memory for this
  // page; otherwise localStorage is the only source of truth, so a cart
  // cleared or changed in another tab is never shadowed by a stale copy.
  let storageOk = true;
  try { localStorage.setItem(KEY + '_t', '1'); localStorage.removeItem(KEY + '_t'); } catch (_e) { storageOk = false; }
  let mem = storageOk ? [] : read();
  function write(list) {
    const next = list.slice(0, MAX_LINES);
    if (storageOk) { try { localStorage.setItem(KEY, JSON.stringify(next)); } catch (_e) { storageOk = false; } }
    if (!storageOk) mem = next;
    sync();
  }
  const items = () => (storageOk ? read() : mem.slice());
  const has = (id) => items().some((x) => x.id === String(id));
  const count = () => items().reduce((s, x) => s + Math.max(1, Number(x.qty || 1)), 0);
  window.tbCartHas = has;
  window.tbCartCount = count;
  // Another tab changed the cart.
  window.addEventListener('storage', (e) => { if (e.key === KEY) sync(); });

  function snapshot(p, qty) {
    let photo = '';
    try { photo = (p.photos && p.photos.length && window.safeImgUrl(p.photos[0])) ? window.variantImgUrl(p, 0, 'w400') : ''; } catch (_e) {}
    return { id: String(p.id), qty: Math.max(1, Number(qty || 1)), t: Date.now(), title: String(p.name || p.title || 'Listing'),
      askCents: Math.round(Number(p.ask || 0) * 100), photo, sellerId: p.sellerId || '', cat: p.cat || '', brand: p.brand || '' };
  }

  // ── Badges + button states ─────────────────────────────────────────
  function sync() {
    const n = count();
    document.querySelectorAll('.cart-count').forEach((b) => {
      b.textContent = n > 99 ? '99+' : String(n);
      b.hidden = n === 0;
    });
    document.querySelectorAll('[data-cart-nav]').forEach((b) => b.setAttribute('aria-label', n ? `Cart, ${n} item${n === 1 ? '' : 's'}` : 'Cart'));
    document.querySelectorAll('.card-cart-btn[data-product-id]').forEach((b) => {
      const inCart = has(b.dataset.productId);
      b.classList.toggle('in-cart', inCart);
      b.textContent = inCart ? 'In Cart' : 'Add to Cart';
    });
    syncDetailButton();
  }

  // The listing sheet's Add to Cart follows Buy Now's state: hidden when Buy
  // Now is locked (sold, pending, your own listing) or in "seller is
  // finishing setup" mode. Observing the Buy Now button keeps this in step
  // without touching any Buy Now code.
  function syncDetailButton() {
    const buy = document.getElementById('detailBuyNowBtn');
    const btn = document.getElementById('detailAddToCartBtn');
    if (!buy || !btn) return;
    const id = typeof currentDetailId !== 'undefined' && currentDetailId != null ? String(currentDetailId) : '';
    const p = id && (window.PRODUCTS || []).find((x) => String(x.id) === id);
    const show = !!(p && typeof p.id === 'string' && !buy.disabled && buy.dataset.notifySetup !== '1');
    btn.style.display = show ? '' : 'none';
    btn.dataset.productId = id;
    const inCart = show && has(id);
    btn.classList.toggle('in-cart', inCart);
    btn.textContent = inCart ? 'In Your Cart · View Cart' : 'Add to Cart';
  }
  try {
    const buy = document.getElementById('detailBuyNowBtn');
    if (buy) new MutationObserver(syncDetailButton).observe(buy, { attributes: true, childList: true, characterData: true, subtree: true });
  } catch (_e) {}

  // ── Add to Cart ─────────────────────────────────────────────────────
  A['add-to-cart'] = function (el, ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    if (!applyCartGate()) return;
    const fromDetail = el && el.id === 'detailAddToCartBtn';
    const id = String((el && el.dataset.productId) || (typeof currentDetailId !== 'undefined' ? currentDetailId : '') || '');
    if (!id) return;
    if (has(id)) { openCart(); return; }
    const p = (window.PRODUCTS || []).find((x) => String(x.id) === id);
    if (!p || typeof p.id !== 'string') { toast('Sorry, that listing is no longer available.'); return; }
    if (window.CURRENT_USER && p.sellerId === window.CURRENT_USER.uid) { toast("That's your listing."); return; }
    if (p.status === 'sold') { toast('Sorry, this listing has already sold.'); return; }
    if (window.isListingPendingNow && window.isListingPendingNow(p)) { toast('Another buyer is checking out with this item. Try again in a few minutes.'); return; }
    const list = items();
    if (list.length >= MAX_LINES) { toast(`Your cart is full (${MAX_LINES} items). Check out or remove something first.`); return; }
    const sellers = new Set(list.map((x) => x.sellerId).concat([p.sellerId]));
    if (sellers.size > 5) { toast('A cart can include items from up to 5 sellers. Check out first, then start a new cart.'); return; }
    let qty = 1;
    if (fromDetail) {
      const q = document.getElementById('detailQty');
      if (q && q.offsetParent !== null) qty = Math.max(1, Math.min(99, Number(q.value || 1)));
    }
    list.push(snapshot(p, qty));
    write(list);
    ph('cart_item_added', { listingId: id, sellerId: p.sellerId || null, cartSize: list.length });
    toast('Added to your cart.', 'success');
  };
  A['open-cart'] = () => { if (applyCartGate()) openCart(); };
  A['close-cart'] = () => closeCart();
  A['cart-remove'] = (el) => {
    const id = el && el.dataset.productId;
    write(items().filter((x) => x.id !== id));
    lastQuote = lastQuote && { ...lastQuote, items: (lastQuote.items || []).filter((x) => x.listingId !== id) };
    renderCart();
    if (id) quote();
  };
  A['cart-open-item'] = (el) => {
    const id = el && el.dataset.productId;
    if (!id) return;
    closeCart();
    if (window.openDetailModal) window.openDetailModal(id);
  };
  A['cart-checkout'] = () => {
    if (!window.requireAuth || window.requireAuth('to check out', () => openCartCheckout())) openCartCheckout();
  };

  // ── Cart page ───────────────────────────────────────────────────────
  let lastQuote = null, quoteSeq = 0;
  function openCart() {
    const b = document.getElementById('cartBackdrop');
    if (!b) return;
    lastQuote = null;
    renderCart();
    b.classList.add('open');
    ph('cart_viewed', { items: items().length });
    quote();
  }
  function closeCart() {
    const b = document.getElementById('cartBackdrop');
    if (b) b.classList.remove('open');
  }
  async function quote() {
    const list = items();
    if (!list.length) { lastQuote = null; renderCart(); return; }
    const seq = ++quoteSeq;
    try {
      const q = await callable('cartQuote', { items: list.map((x) => ({ listingId: x.id, qty: x.qty })) });
      if (seq !== quoteSeq) return;
      lastQuote = q;
      // Keep the local snapshot fresh (title/price) for the next instant render.
      const byId = new Map((q.items || []).map((i) => [i.listingId, i]));
      let changed = false;
      const next = items().map((x) => {
        const s = byId.get(x.id);
        if (s && s.title && (s.title !== x.title || (s.unitCents && s.unitCents !== x.askCents))) { changed = true; return { ...x, title: s.title, askCents: s.unitCents || x.askCents, priceWas: s.unitCents !== x.askCents ? x.askCents : x.priceWas }; }
        return x;
      });
      if (changed) { if (storageOk) { try { localStorage.setItem(KEY, JSON.stringify(next)); } catch (_e) {} } else mem = next; }
    } catch (_e) {
      if (seq !== quoteSeq) return;
      lastQuote = { error: true };
    }
    renderCart();
  }
  function sellerName(sid) {
    const g = lastQuote && (lastQuote.groups || []).find((x) => x.sellerId === sid);
    if (g && g.sellerName) return g.sellerName;
    try { const c = window.PROFILE_CACHE && window.PROFILE_CACHE.get(sid); if (c && c.data && c.data.displayName) return c.data.displayName; } catch (_e) {}
    return 'TeeBox seller';
  }
  const REASON_COPY = {
    sold: 'This item sold. Remove it to check out the rest.',
    reserved: 'Another buyer is checking out with this item right now. It may come back in a few minutes.',
    missing: 'This listing was removed.',
    'not-active': "This listing isn't available right now.",
    'seller-setup': "This seller hasn't finished payout setup, so it can't be bought yet.",
    qty: 'Not enough left in stock for the quantity in your cart.',
    own: 'This is your own listing.',
    price: "This listing can't be bought right now.",
  };
  function renderCart() {
    const body = document.getElementById('cartBody');
    const foot = document.getElementById('cartFooter');
    if (!body || !foot) return;
    const list = items();
    if (!list.length) {
      body.innerHTML = `<div class="cart-empty"><div class="cart-empty-ico" aria-hidden="true">${ico('cart')}</div>` +
        '<div class="cart-empty-title">Your cart is empty</div><p>Tap Add to Cart on any listing to buy from several sellers in one checkout.</p>' +
        '<button type="button" class="cart-pill" data-action="close-cart">Browse listings</button></div>';
      foot.innerHTML = '';
      return;
    }
    const q = lastQuote && !lastQuote.error ? lastQuote : null;
    const st = new Map(q ? (q.items || []).map((i) => [i.listingId, i]) : []);
    const groups = new Map();
    for (const x of list) {
      const sid = (st.get(x.id) && st.get(x.id).sellerId) || x.sellerId || 'unknown';
      if (!groups.has(sid)) groups.set(sid, []);
      groups.get(sid).push(x);
    }
    let html = '';
    if (lastQuote && lastQuote.error) html += '<div class="cart-note warn">We couldn\'t check availability just now. Prices and availability are confirmed at checkout.</div>';
    for (const [sid, xs] of groups) {
      const g = q && (q.groups || []).find((y) => y.sellerId === sid);
      html += `<section class="cart-group" aria-label="Items from ${attr(sellerName(sid))}"><div class="cart-group-head">Sold by <strong>${esc(sellerName(sid))}</strong></div>`;
      for (const x of xs) {
        const s = st.get(x.id);
        const bad = s && !s.available;
        const price = (s && s.unitCents) || x.askCents;
        const img = x.photo ? `<img src="${attr(x.photo)}" alt="" loading="lazy" />` : `<span class="cart-thumb-ph" aria-hidden="true">${window.CATEGORY_ICON ? window.CATEGORY_ICON(x.cat) : ''}</span>`;
        html += `<div class="cart-item${bad ? ' unavailable' : ''}">` +
          `<button type="button" class="cart-thumb" data-action="cart-open-item" data-product-id="${attr(x.id)}" aria-label="Open ${attr(x.title)}">${img}</button>` +
          '<div class="cart-item-main">' +
            `<button type="button" class="cart-item-title" data-action="cart-open-item" data-product-id="${attr(x.id)}">${esc(x.title)}</button>` +
            `<div class="cart-item-meta">${x.brand ? esc(x.brand) + ' · ' : ''}${fmt(price)}${x.qty > 1 ? ' × ' + Number(x.qty) : ''}` +
              `${x.priceWas && x.priceWas !== price ? ` <span class="cart-price-was">was ${fmt(x.priceWas)}</span>` : ''}</div>` +
            (bad ? `<div class="cart-item-msg" role="status">${esc(REASON_COPY[s.reason] || s.message || 'This item is not available.')}</div>` : '') +
          '</div>' +
          `<div class="cart-item-side"><div class="cart-item-price">${fmt(price * Math.max(1, x.qty))}</div>` +
          `<button type="button" class="cart-remove" data-action="cart-remove" data-product-id="${attr(x.id)}" aria-label="Remove ${attr(x.title)} from cart">Remove</button></div>` +
        '</div>';
      }
      if (g) {
        const ship = g.shippingPending
          ? (g.shippingCents ? `${fmt(g.shippingCents)} + clubs/bags calculated at checkout` : 'Calculated at checkout')
          : fmt(g.shippingCents);
        const box = g.shippingParts && g.shippingParts.some((p) => p.kind && p.kind.indexOf('combined') === 0) ? ' <span class="cart-ship-note">(small items ship in one box)</span>' : '';
        html += `<div class="cart-group-foot"><span>Items ${fmt(g.itemCents)}</span><span>Shipping ${ship}${box}</span></div>`;
      } else if (!q) {
        html += '<div class="cart-group-foot"><span class="cart-muted">Checking availability…</span></div>';
      }
      html += '</section>';
    }
    body.innerHTML = html;
    // Summary + checkout
    const avail = q ? (q.items || []).filter((i) => i.available).length : list.length;
    const blocked = !!(q && (q.limitError || !avail));
    let sum = '<div class="cart-summary">';
    if (q) {
      sum += `<div class="cart-row"><span>Items (${avail})</span><span>${fmt(q.itemCents)}</span></div>`;
      sum += '<div class="cart-row muted"><span>Buyer fees</span><span>None</span></div>';
      sum += `<div class="cart-row muted"><span>Shipping</span><span>${q.shippingPending ? (q.shippingCents ? fmt(q.shippingCents) + ' + more at checkout' : 'Calculated at checkout') : fmt(q.shippingCents)}</span></div>`;
      sum += `<div class="cart-row total"><span>Total</span><span>${fmt(q.totalCents)}${q.shippingPending ? ' <small>+ shipping</small>' : ''}</span></div>`;
      if (q.limitError) sum += `<div class="cart-note warn">${esc(q.limitError)}</div>`;
      else if (!avail) sum += '<div class="cart-note warn">Nothing in your cart can be bought right now.</div>';
      else if (avail < list.length) sum += `<div class="cart-note">${list.length - avail} item${list.length - avail === 1 ? '' : 's'} above can't be bought right now and won't be included.</div>`;
    } else {
      sum += '<div class="cart-row muted"><span>Checking prices and availability…</span></div>';
    }
    sum += `<button type="button" class="cart-pill cart-checkout-btn" data-action="cart-checkout"${blocked ? ' disabled' : ''}>Checkout${q && avail ? ' · ' + fmt(q.totalCents) + (q.shippingPending ? ' + shipping' : '') : ''}</button>`;
    sum += '<div class="cart-fine">One payment, one order per seller. Each seller ships their items within 5 business days · 7-day dispute window.</div></div>';
    foot.innerHTML = sum;
  }

  // ── Cart checkout ───────────────────────────────────────────────────
  let co = null; // {checkoutId, clientSecret, elements, payment, address, groups, amountCents, shippingPending, canReprice, expiresAtMs, paid, seq, quoted}
  let timer = null;
  const $ = (id) => document.getElementById(id);
  function setErr(m) { const e = $('cartCoErrors'); if (e) e.textContent = m || ''; }
  function payBtn(label, enabled) { const b = $('cartPayBtn'); if (!b) return; b.textContent = label; b.disabled = !enabled; }
  function teardown() {
    if (timer) { clearInterval(timer); timer = null; }
    if (co) {
      try { co.payment && co.payment.unmount(); } catch (_e) {}
      try { co.address && co.address.unmount(); } catch (_e) {}
    }
  }
  function availableItems() {
    const q = lastQuote && !lastQuote.error ? lastQuote : null;
    const ok = q ? new Set((q.items || []).filter((i) => i.available).map((i) => i.listingId)) : null;
    return items().filter((x) => !ok || ok.has(x.id)).map((x) => ({ listingId: x.id, qty: x.qty }));
  }

  let starting = false;
  async function openCartCheckout(opts) {
    if (!applyCartGate()) return;
    const o = opts || {};
    // One start at a time (a sign-in replay and a second tap can't race).
    if (starting) return;
    const want = availableItems();
    if (!want.length) { toast('Nothing in your cart can be bought right now.'); return; }
    closeCart();
    teardown();
    // Re-opening replaces an unpaid checkout: free its holds first.
    if (co && co.checkoutId && !co.paid) callable('releaseCartCheckout', { checkoutId: co.checkoutId }).catch(() => {});
    co = { seq: 0 };
    const mine = co;
    starting = true;
    try { await startCheckout(o, want, mine); } finally { starting = false; }
  }
  async function startCheckout(o, want, mine) {
    const back = $('cartCheckoutBackdrop');
    $('cartCoBody').style.display = '';
    $('cartCoDone').style.display = 'none';
    $('cartCoNotice').innerHTML = '';
    $('cartCoSummary').innerHTML = '<div class="cart-muted">Holding your items…</div>';
    $('cartCoTotals').innerHTML = '';
    $('cartCoAgeRow').style.display = 'none';
    $('cartCoShipRow').style.display = 'none';
    $('cartCoHold').textContent = '';
    $('cart-payment-skeleton').style.display = 'block';
    setErr('');
    payBtn('Loading…', false);
    $('cartPayBtn').dataset.action = 'cart-pay';
    back.classList.add('open');
    ph('cart_checkout_started', { items: want.length });
    let data;
    try {
      const token = await window.CURRENT_USER.getIdToken();
      const res = await fetch(fnUrl('createCartCheckout'), {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ items: want, ageGate: 1, ...(o.age18 ? { age18: true } : {}),
          // Step 2: the same Meta match ids + opt-out Buy now sends (no PII).
          ...(window.metaMatchIds ? window.metaMatchIds() : {}),
          ...((window.tbMetaOptedOut && window.tbMetaOptedOut()) ? { metaOptOut: true } : {}) }),
      });
      data = await res.json().catch(() => ({}));
      if (co !== mine) { if (data && data.checkoutId) callable('releaseCartCheckout', { checkoutId: data.checkoutId }).catch(() => {}); return; }
      if (res.status === 412 && data.error === 'age-required') {
        $('cart-payment-skeleton').style.display = 'none';
        $('cartCoSummary').innerHTML = '';
        $('cartCoAgeRow').style.display = '';
        $('cartCoAge18').checked = false;
        payBtn('Continue', false);
        $('cartPayBtn').dataset.action = 'cart-age-continue';
        return;
      }
      if (!res.ok) {
        $('cart-payment-skeleton').style.display = 'none';
        if (Array.isArray(data.unavailable) && data.unavailable.length) showUnavailable(data.unavailable);
        $('cartCoSummary').innerHTML = '';
        setErr(/verify your email/i.test(data.error || '') ? 'Verify your email to buy. Tap the link we emailed you, then try again.' : (data.error || 'Could not start checkout. Try again.'));
        payBtn('Back to cart', true);
        $('cartPayBtn').dataset.action = 'cart-back-to-cart';
        return;
      }
    } catch (_e) {
      $('cart-payment-skeleton').style.display = 'none';
      setErr('Could not start checkout. Check your connection and try again.');
      payBtn('Try again', true);
      $('cartPayBtn').dataset.action = 'cart-retry';
      return;
    }
    Object.assign(co, { checkoutId: data.checkoutId, clientSecret: data.clientSecret, groups: data.groups, amountCents: data.amountCents,
      itemCents: data.itemCents, shippingCents: data.shippingCents, shippingPending: data.shippingPending, canReprice: data.canReprice,
      expiresAtMs: Date.now() + Math.max(0, Number(data.expiresAtMs || 0) - Date.now()) || Date.now() + 600000,
      items: (data.groups || []).flatMap((g) => g.items.map((i) => i.listingId)) });
    try { sessionStorage.setItem('tb_cart_co', JSON.stringify({ id: co.checkoutId, items: co.items })); } catch (_e) {}
    if (data.unavailable && data.unavailable.length) showUnavailable(data.unavailable);
    renderCoSummary();
    startHoldTimer();
    try {
      const stripe = await window.ensureStripeLoaded();
      if (co !== mine) return; // closed while Stripe loaded
      if (!stripe) throw new Error('Payment failed to load. Try again.');
      co.stripe = stripe;
      co.elements = stripe.elements({ clientSecret: co.clientSecret, appearance: { theme: 'stripe', variables: {
        colorPrimary: '#15803d', colorBackground: '#ffffff', colorText: '#1c1c18', colorDanger: '#c0392b',
        fontFamily: 'DM Sans, system-ui, sans-serif', borderRadius: '10px' } } });
      co.payment = co.elements.create('payment', { layout: { type: 'tabs', defaultCollapsed: false }, wallets: { applePay: 'auto', googlePay: 'auto' } });
      co.payment.mount('#cart-payment-element');
      co.payment.on('change', (ev) => setErr(ev.error ? ev.error.message : ''));
      const name = (window.CURRENT_USER && window.CURRENT_USER.displayName) || '';
      co.address = co.elements.create('address', { mode: 'shipping', allowedCountries: ['US'], defaultValues: name ? { name } : undefined });
      co.address.mount('#cart-address-element');
      co.address.on('change', onAddress);
      $('cartCoShipRow').style.display = '';
      $('cart-payment-skeleton').style.display = 'none';
      if (co.shippingPending) payBtn('Enter address for shipping', false);
      else payBtn('Pay ' + fmt(co.amountCents), true);
    } catch (e) {
      $('cart-payment-skeleton').style.display = 'none';
      setErr((e && e.message) || 'Payment failed to load. Try again.');
      payBtn('Try again', true);
      $('cartPayBtn').dataset.action = 'cart-retry';
    }
  }
  function showUnavailable(list) {
    const titles = new Map(items().map((x) => [x.id, x.title]));
    $('cartCoNotice').innerHTML = '<div class="cart-note warn"><strong>Not included:</strong><ul>' +
      list.map((u) => `<li>${esc(titles.get(u.listingId) || 'An item')}: ${esc(REASON_COPY[u.reason] || u.message || 'not available')}</li>`).join('') +
      '</ul>These stay in your cart.</div>';
  }
  function renderCoSummary() {
    const titles = new Map(items().map((x) => [x.id, x]));
    let h = '';
    for (const g of co.groups || []) {
      h += `<div class="cart-co-group"><div class="cart-co-seller">Sold by <strong>${esc(g.sellerName)}</strong></div>`;
      for (const i of g.items) {
        h += `<div class="cart-row"><span>${esc(i.title)}${i.qty > 1 ? ' × ' + Number(i.qty) : ''}</span><span>${fmt(i.lineCents)}</span></div>`;
      }
      const ship = g.shippingCents == null ? (g.shippingPending ? 'Enter address' : '—') : fmt(g.shippingCents);
      h += `<div class="cart-row muted"><span>Shipping${g.parcels > 1 ? ` (${g.parcels} boxes)` : ''}</span><span>${ship}</span></div></div>`;
      void titles;
    }
    $('cartCoSummary').innerHTML = h;
    const pending = co.shippingPending && !co.quoted;
    $('cartCoTotals').innerHTML =
      `<div class="cart-row"><span>Items</span><span>${fmt(co.itemCents)}</span></div>` +
      '<div class="cart-row muted"><span>Buyer fees</span><span>None</span></div>' +
      `<div class="cart-row muted"><span>Shipping</span><span>${pending ? (co.shippingCents ? fmt(co.shippingCents) + ' + clubs/bags' : 'Enter address') : fmt(co.shippingCents)}</span></div>` +
      `<div class="cart-row total"><span>What you'll pay</span><span>${pending ? fmt(co.itemCents + co.shippingCents) + ' <small>+ shipping</small>' : fmt(co.amountCents)}</span></div>`;
  }
  function startHoldTimer() {
    const tick = () => {
      if (!co || co.paid) return;
      const left = co.expiresAtMs - Date.now();
      const el = $('cartCoHold');
      if (left <= 0) {
        clearInterval(timer); timer = null;
        if (el) el.textContent = 'Your 10-minute hold ended. Close checkout and try again.';
        payBtn('Hold ended', false);
        return;
      }
      const m = Math.floor(left / 60000), s = Math.floor((left % 60000) / 1000);
      if (el) el.textContent = `Your items are held for you for ${m}:${String(s).padStart(2, '0')}.`;
    };
    tick();
    timer = setInterval(tick, 1000);
  }
  async function onAddress(ev) {
    if (!co || !co.canReprice) return;
    const seq = ++co.seq;
    co.quoted = false;
    if (!ev || !ev.complete) {
      if (co.shippingPending) payBtn('Enter address for shipping', false);
      return;
    }
    payBtn('Getting shipping rates…', false);
    setErr('');
    try {
      const d = await callable('updateCartShipping', { checkoutId: co.checkoutId,
        toAddress: { name: (ev.value && ev.value.name) || '', address: (ev.value && ev.value.address) || null } });
      if (!co || seq !== co.seq) return;
      Object.assign(co, { amountCents: d.amountCents, itemCents: d.itemCents, shippingCents: d.shippingCents, groups: d.groups, quoted: true, shippingPending: false });
      renderCoSummary();
      payBtn('Pay ' + fmt(co.amountCents), true);
    } catch (e) {
      if (!co || seq !== co.seq) return;
      const raw = (e && e.message) || '';
      setErr(/internal/i.test(raw) || !raw ? "Couldn't get a shipping rate. Check the address and try again." : raw);
      // Flat-priced carts can still be paid at the flat price.
      if (co.shippingPending) payBtn('Shipping unavailable', false); else payBtn('Pay ' + fmt(co.amountCents), true);
    }
  }

  A['cart-age-continue'] = () => {
    const cb = $('cartCoAge18');
    if (!cb || !cb.checked) { setErr('Please confirm you are 18 or older.'); return; }
    openCartCheckout({ age18: true });
  };
  A['cart-retry'] = () => openCartCheckout();
  A['cart-back-to-cart'] = () => { closeCartCheckout(); openCart(); };
  A['close-cart-checkout'] = () => closeCartCheckout();
  A['cart-done-orders'] = () => { closeCartCheckout(); const f = A['open-orders']; if (typeof f === 'function') f(); };
  A['cart-done-browse'] = () => closeCartCheckout();
  document.addEventListener('change', (ev) => {
    if (ev.target && ev.target.id === 'cartCoAge18') { const b = $('cartPayBtn'); if (b && b.dataset.action === 'cart-age-continue') b.disabled = !ev.target.checked; }
  });

  function closeCartCheckout() {
    const back = $('cartCheckoutBackdrop');
    if (back) back.classList.remove('open');
    teardown();
    // Not paid: cancel the payment and free the holds right away so other
    // buyers aren't locked out for 10 minutes.
    if (co && co.checkoutId && !co.paid) callable('releaseCartCheckout', { checkoutId: co.checkoutId }).catch(() => {});
    co = null;
  }

  A['cart-pay'] = async () => {
    if (!co || !co.stripe || !co.elements) return;
    if (co.shippingPending && !co.quoted) { setErr('Please complete your shipping address so we can price shipping first.'); return; }
    if (Date.now() > co.expiresAtMs) { setErr('Your 10-minute hold ended. Close checkout and try again.'); return; }
    const label = $('cartPayBtn').textContent;
    payBtn('Processing payment…', false);
    setErr('');
    let shipping;
    try {
      const av = await co.address.getValue();
      if (!av || !av.complete) { setErr('Please enter a complete shipping address.'); payBtn(label, true); return; }
      shipping = { name: av.value.name || '', address: av.value.address || null };
    } catch (_e) { setErr('Could not read shipping address. Please try again.'); payBtn(label, true); return; }
    try {
      const { error, paymentIntent } = await co.stripe.confirmPayment({ elements: co.elements, redirect: 'if_required',
        confirmParams: { return_url: 'https://teeboxmarket.com/?cart=complete', shipping } });
      if (error) { setErr(window.friendlyStripeError ? window.friendlyStripeError(error) : (error.message || 'Payment failed.')); payBtn(label, true); return; }
      if (paymentIntent && (paymentIntent.status === 'succeeded' || paymentIntent.status === 'processing')) {
        co.paid = true;
        if (timer) { clearInterval(timer); timer = null; }
        ph('cart_paid', { items: co.items.length, sellers: (co.groups || []).length });
        await showResult(co.checkoutId, co.items, paymentIntent.status === 'processing');
      } else {
        setErr('Payment was not completed. Please try again.');
        payBtn(label, true);
      }
    } catch (e) {
      setErr(window.friendlyStripeError ? window.friendlyStripeError(e) : 'Payment failed. Please try again.');
      payBtn(label, true);
    }
  };

  async function readCheckout(id) {
    const { getFirestore, doc, getDoc } = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-firestore.js');
    const s = await getDoc(doc(getFirestore(), 'checkouts', id));
    return s.exists() ? s.data() : null;
  }
  // After payment the server commits each item (or refunds it if it sold
  // first). Wait up to ~20s for that result and say exactly what happened.
  async function showResult(checkoutId, ids, processing) {
    $('cartCoBody').style.display = 'none';
    const done = $('cartCoDone');
    done.style.display = '';
    done.innerHTML = '<div class="cart-done-title">Payment received</div><p class="cart-muted">Confirming your orders…</p>';
    try { sessionStorage.removeItem('tb_cart_co'); } catch (_e) {}
    let r = null;
    for (let i = 0; i < 14 && !processing; i++) {
      try { const c = await readCheckout(checkoutId); if (c && c.status === 'paid' && c.result) { r = c.result; break; } } catch (_e) {}
      await new Promise((res) => setTimeout(res, 1500));
    }
    const titles = new Map(items().map((x) => [x.id, x.title]));
    // Everything that was in this checkout leaves the cart: bought, or
    // sold to someone else first (refunded). Items that weren't held stay.
    const gone = new Set(ids);
    write(items().filter((x) => !gone.has(x.id)));
    if (window.loadListings) setTimeout(() => { try { window.loadListings(); } catch (_e) {} }, 1500);
    if (!r) {
      done.innerHTML = `<div class="order-confirm-icon" aria-hidden="true">${ico('check')}</div><div class="cart-done-title">${processing ? 'Payment processing' : 'Payment received'}</div>` +
        `<p>${processing ? "Your bank is still confirming the payment. We'll email you when it goes through." : 'Your orders will show up in My Orders in a moment.'}</p>` +
        '<div class="cart-done-actions"><button type="button" class="cart-pill" data-action="cart-done-orders">View Orders</button><button type="button" class="cart-ghost" data-action="cart-done-browse">Keep Browsing</button></div>';
      return;
    }
    const nOk = (r.ok || []).length, nSellers = (r.orders || []).length;
    let h = `<div class="order-confirm-icon" aria-hidden="true">${ico('check')}</div>` +
      `<div class="cart-done-title">${nOk ? 'Order placed' : 'Payment refunded'}</div>`;
    if (nOk) h += `<p>${nOk} item${nOk === 1 ? '' : 's'} from ${nSellers} seller${nSellers === 1 ? '' : 's'}. Each seller ships their part within 5 business days, and you'll get tracking for each package.</p>`;
    if ((r.failed || []).length) {
      h += '<div class="cart-note warn"><strong>Sold before your payment went through:</strong><ul>' +
        r.failed.map((f) => `<li>${esc(titles.get(f.listingId) || 'An item')}</li>`).join('') +
        `</ul>We refunded ${fmt(r.refundCents)} for ${r.failed.length === 1 ? 'it' : 'them'}, including shipping. Refunds usually reach your card in 5–10 business days.</div>`;
    }
    h += '<div class="cart-done-actions"><button type="button" class="cart-pill" data-action="cart-done-orders">View Orders</button><button type="button" class="cart-ghost" data-action="cart-done-browse">Keep Browsing</button></div>';
    done.innerHTML = h;
  }
  // 3-D Secure redirect return (rare: most cards finish on-page).
  try {
    const u = new URL(location.href);
    if (u.searchParams.get('cart') === 'complete') {
      const saved = JSON.parse(sessionStorage.getItem('tb_cart_co') || 'null');
      if (saved && saved.id && Array.isArray(saved.items)) {
        const gone = new Set(saved.items);
        write(items().filter((x) => !gone.has(x.id)));
        sessionStorage.removeItem('tb_cart_co');
        toast('Payment received. Your orders will show up in My Orders shortly.', 'success');
      }
      u.searchParams.delete('cart'); u.searchParams.delete('payment_intent'); u.searchParams.delete('payment_intent_client_secret'); u.searchParams.delete('redirect_status');
      history.replaceState(history.state, '', u.pathname + (u.search || '') + u.hash);
    }
  } catch (_e) {}

  // Card buttons render with the app; mark the in-cart ones once now.
  sync();
  window.tbCartSync = sync;
})();

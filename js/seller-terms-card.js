// My Shop: a card for a seller who has not accepted the Seller Terms (2026-12-31).
// The seller ticks the box and taps Save themselves; the server records the
// time and the terms version (requestSellerVerification). Nothing here ticks
// a box for anyone. Shown only while the account's own record lacks it.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let busy = false;
  function state() { return window.CURRENT_USER && window.SELLER_CONSENT ? window.SELLER_CONSENT : null; }
  function paint() {
    const card = $('sellerTermsCard'); if (!card) return;
    const s = state();
    const show = !!s && !s.ok && !card.dataset.saved;
    card.hidden = !show;
    if (!show) return;
    $('sellerTermsCardAgeRow').hidden = !!s.ageOk;
    $('sellerTermsCardTermsRow').hidden = !!s.termsOk;
    const ok = (s.termsOk || $('sellerTermsCardBox').checked) && (s.ageOk || $('sellerTermsCardAge').checked);
    $('sellerTermsCardSave').disabled = !ok || busy;
  }
  async function save() {
    const s = state(); if (!s || busy) return;
    const terms = s.termsOk || $('sellerTermsCardBox').checked;
    const age = s.ageOk || $('sellerTermsCardAge').checked;
    if (!terms || !age) return;
    const msg = $('sellerTermsCardMsg'); busy = true; paint(); msg.textContent = 'Saving…';
    try {
      const { getFunctions, httpsCallable } = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-functions.js');
      // Only what the seller ticked on this card is sent.
      await httpsCallable(getFunctions(), 'requestSellerVerification')(Object.assign({ termsAgreed: true, source: 'my_shop_card' }, !s.ageOk && age ? { age18: true } : {}));
      window.IS_VERIFIED_SELLER = true;
      if (window.markSellerConsent) window.markSellerConsent();
      $('sellerTermsCard').dataset.saved = '1';
      msg.textContent = '';
      if (window.showToast) window.showToast('Saved. Thanks.', 'success');
    } catch (_e) {
      msg.textContent = 'That didn’t save. Check your connection and try again.';
    } finally { busy = false; paint(); }
  }
  function init() {
    const card = $('sellerTermsCard'); const dash = $('shopDashboard'); if (!card || !dash) return;
    card.addEventListener('change', paint);
    $('sellerTermsCardSave').addEventListener('click', save);
    new MutationObserver(paint).observe(dash, { attributes: true, attributeFilter: ['class', 'style'] });
    // The account record loads after sign-in; repaint when it lands.
    let n = 0; const t = setInterval(() => { paint(); if (++n > 40) clearInterval(t); }, 1500);
    paint();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  window.__sellerTermsCardPaint = paint; // test hook
})();

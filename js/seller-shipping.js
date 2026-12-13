/* Seller-set shipping (2026-12-12): the "What buyers pay for shipping" panel in
 * the seller's Shipping settings. Reads the shop default from the seller's own
 * user doc and saves it through the setShippingTerms function. The server
 * validates everything; this file only shows and sends the choice. */
(function () {
  'use strict';
  const w = typeof window === 'undefined' ? null : window;
  const SDK = 'https://www.gstatic.com/firebasejs/12.12.0/';

  /** "9.90" / "$9.9" / "12" → cents, or NaN. */
  function parseDollars(v) {
    const s = String(v == null ? '' : v).trim().replace(/^\$/, '');
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return NaN;
    return Math.round(Number(s) * 100);
  }
  /** What the form holds → the request for setShippingTerms, or an error message. */
  function readChoice(mode, flatText) {
    if (mode === 'carrier' || mode === 'free') return { scope: 'shop', mode: mode };
    if (mode !== 'flat') return { error: 'Choose one of the three options.' };
    const c = parseDollars(flatText);
    if (!(c >= 100 && c <= 15000)) return { error: 'Enter a flat price from $1 to $150.' };
    return { scope: 'shop', mode: 'flat', flatCents: c };
  }
  const api = { parseDollars, readChoice };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (!w || !w.document) return;
  w.TBSellerShipping = api;

  const $ = (id) => document.getElementById(id);
  const mode = () => { const r = document.querySelector('input[name="shopShipMode"]:checked'); return r ? r.value : ''; };
  function say(text, bad) { const m = $('shopShipMsg'); if (m) { m.textContent = text || ''; m.style.color = bad ? 'var(--red-500)' : 'var(--green-700)'; } }
  function show(t) {
    const m = t && t.mode === 'flat' ? 'flat' : (t && t.mode === 'free' ? 'free' : 'carrier');
    const r = document.querySelector('input[name="shopShipMode"][value="' + m + '"]'); if (r) r.checked = true;
    if (m === 'flat' && Number.isFinite(Number(t.flatCents))) $('shopShipFlat').value = (Number(t.flatCents) / 100).toFixed(2);
  }
  async function load() {
    const panel = $('shopShipPanel'); const u = w.CURRENT_USER;
    if (!panel || !u || !u.uid) return;
    panel.hidden = false; say('');
    try {
      const { getFirestore, doc, getDoc } = await import(SDK + 'firebase-firestore.js');
      const snap = await getDoc(doc(getFirestore(), 'users', u.uid));
      show(snap.exists() ? snap.data().shippingDefault : null);
    } catch (_e) { /* the form still works; saving sets it */ }
  }
  async function save() {
    const btn = $('shopShipSaveBtn'); const req = readChoice(mode(), $('shopShipFlat').value);
    if (req.error) { say(req.error, true); return; }
    btn.disabled = true; say('Saving…');
    try {
      const { getFunctions, httpsCallable } = await import(SDK + 'firebase-functions.js');
      await httpsCallable(getFunctions(), 'setShippingTerms')(req);
      say(req.mode === 'carrier' ? 'Saved. Buyers pay TeeBox shipping.' : (req.mode === 'free' ? 'Saved. Your listings show free shipping.' : 'Saved. Your listings show + $' + (req.flatCents / 100).toFixed(2) + ' shipping.'));
    } catch (e) {
      const m = String(e && e.message || '');
      say(!m || /internal/i.test(m) ? 'Couldn’t save. Try again.' : m, true);
    } finally { btn.disabled = false; }
  }
  function init() {
    const back = $('shippingSettingsBackdrop'); const btn = $('shopShipSaveBtn');
    if (!back || !btn) return;
    btn.addEventListener('click', save);
    $('shopShipFlat').addEventListener('focus', () => { const r = document.querySelector('input[name="shopShipMode"][value="flat"]'); if (r) r.checked = true; });
    let was = false;
    new MutationObserver(() => { const open = back.classList.contains('open'); if (open && !was) load(); was = open; }).observe(back, { attributes: true, attributeFilter: ['class'] });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

// "Do you still have this item?" after a seller's full refund (2026-12-10,
// changed 2026-12-17). An order that never shipped is already back on sale and
// No takes it down; one with a label stays off sale until Yes. Closing this
// changes nothing.
// Called from the refund button's handler in the main app script:
//   window.tbRefundRelist.ask(orderId)
(function () {
  'use strict';
  var el = function (id) { return document.getElementById(id); };
  var current = null;   // order being asked about
  var busy = false;

  function toast(msg, kind) {
    if (window.showToast) window.showToast(msg, kind || 'success');
  }
  function setBusy(on) {
    busy = !!on;
    ['refundRelistYes', 'refundRelistNo'].forEach(function (id) { var b = el(id); if (b) b.disabled = !!on; });
    var y = el('refundRelistYes'); if (y) y.textContent = on === 'yes' ? 'Saving…' : 'Yes, sell it';
  }
  function close() {
    var bd = el('refundRelistBackdrop');
    if (bd) bd.classList.remove('open');
    current = null; setBusy(false);
  }
  function ask(orderId) {
    var bd = el('refundRelistBackdrop');
    if (!bd || !orderId) return;
    current = String(orderId); setBusy(false);
    bd.classList.add('open');
    var no = el('refundRelistNo'); if (no) { try { no.focus(); } catch (_e) {} }
  }
  async function answer(yes) {
    if (!current || busy) return;
    var orderId = current;
    setBusy(yes ? 'yes' : 'no');
    try {
      var m = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-functions.js');
      var res = (await m.httpsCallable(m.getFunctions(), 'refundOrder')({ orderId: orderId, relist: !!yes })).data || {};
      close();
      if (!yes) toast('Okay. The listing is off sale.');
      else if (res.needsShipFrom) toast('Saved. It goes back on sale once you add a ship-from address.');
      else if (res.result === 'relisted') toast('Your item is back on sale.');
      else toast('This listing can’t be put back on sale. Contact support if that looks wrong.', 'error');
      if (yes && typeof window.loadShopData === 'function') { try { await window.loadShopData(); } catch (_e) {} }
    } catch (e) {
      console.error('refund relist answer failed:', e);
      setBusy(false);
      toast(yes ? 'Couldn’t save that. Try again.' : 'Couldn’t take it off sale. Try again, or remove it from your shop.', 'error');
    }
  }

  document.addEventListener('click', function (ev) {
    var bd = el('refundRelistBackdrop');
    if (!bd || !bd.classList.contains('open')) return;
    var t = ev.target;
    if (t === bd) { if (!busy) close(); return; }            // backdrop = no answer = nothing changes
    var b = t.closest ? t.closest('[data-relist]') : null;
    if (!b || !bd.contains(b)) return;
    ev.preventDefault(); ev.stopPropagation();
    var v = b.getAttribute('data-relist');
    if (v === 'yes') answer(true); else if (v === 'no') answer(false); else if (!busy) close();
  }, true);
  document.addEventListener('keydown', function (ev) {
    var bd = el('refundRelistBackdrop');
    if (ev.key === 'Escape' && bd && bd.classList.contains('open') && !busy) close();
  });

  window.tbRefundRelist = { ask: ask, close: close };
})();

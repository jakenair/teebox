// My Shop: "Remove listing" and "Put back" (2026-12-14).
// Takes a listing off sale without deleting it; the server function
// setListingRemoved decides and refuses while a buyer is checking out. The
// table in My Shop calls rowButton() for each row. Loaded after the main app
// script and reuses its globals (SHOP_DATA, renderShopStats, showToast).
(() => {
  const esc = (v) => window.escapeHtml ? window.escapeHtml(String(v)) : String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const busy = new Set();

  // Only what the seller removed can be put back; a TeeBox takedown can't.
  function rowButton(l) {
    const id = esc(l.id);
    const dis = busy.has(String(l.id)) ? ' disabled' : '';
    if (l.status === 'removed') {
      return l.removedReason === 'seller_removed'
        ? `<button type="button" class="renew-btn" data-action="restore-listing" data-listing-id="${id}"${dis}>Put back</button>` : '';
    }
    if (l.status !== 'active' && l.status !== 'pending') return '';
    return `<button type="button" class="shop-remove-btn" data-action="remove-listing" data-listing-id="${id}"${dis}>Remove listing</button>`;
  }

  function redraw() { window.renderShopStats(); window.renderShopTables(); }

  async function set(id, removed) {
    const data = window.SHOP_DATA;
    const row = data && (data.listings || []).find((l) => String(l.id) === String(id));
    if (!row || busy.has(String(id))) return;
    if (removed && !window.confirm(`Remove "${row.title || 'this listing'}" from sale?\n\nBuyers won't see it. Nothing is deleted, and you can put it back from My Shop at any time.`)) return;
    busy.add(String(id)); window.renderShopTables();
    try {
      const { getFunctions, httpsCallable } = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-functions.js');
      await httpsCallable(getFunctions(), 'setListingRemoved')({ listingId: String(id), removed });
      const was = row.status;
      row.status = removed ? 'removed' : 'active';
      if (removed) row.removedReason = 'seller_removed'; else delete row.removedReason;
      const t = data.totals;
      if (t) { if (removed) t[was === 'pending' ? 'pending' : 'active']--; else t.active++; }
      window.showToast(removed ? 'Removed from sale. Use “Put back” to relist it.' : 'Back on sale.');
    } catch (e) {
      console.error('setListingRemoved failed:', e);
      // Server refusals are written for sellers ("This item is in a buyer's checkout…").
      const known = e && /functions\/(failed-precondition|permission-denied)/.test(e.code || '');
      window.showToast(known && e.message ? e.message : 'Could not change the listing. Please try again.');
    } finally {
      busy.delete(String(id)); redraw();
    }
  }

  window.TBShopRemove = { rowButton };
  window.__actions['remove-listing'] = (el) => set(el.dataset.listingId, true);
  window.__actions['restore-listing'] = (el) => set(el.dataset.listingId, false);
})();

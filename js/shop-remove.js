// My Shop row actions (2026-12-14): the trash button, "Put back", and Pin.
// The trash button takes a listing off sale without deleting it; the server
// function setListingRemoved decides and refuses while a buyer is checking
// out. "Delete permanently" lives only in a removed listing's ⋯ menu. The
// table in My Shop calls rowButton() for each row. Loaded after the main app
// script and reuses its globals (SHOP_DATA, renderShopStats, showToast).
(() => {
  const esc = (v) => window.escapeHtml ? window.escapeHtml(String(v)) : String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const busy = new Set();
  const find = (id) => ((window.SHOP_DATA && window.SHOP_DATA.listings) || []).find((l) => String(l.id) === String(id));
  // Which of the headline counts a status belongs to (hidden, flagged and expired have none here).
  const bump = (status, by) => { const t = window.SHOP_DATA.totals; const k = status === 'pending' ? 'pending' : status === 'active' ? 'active' : ''; if (t && k) t[k] += by; };

  // Only what the seller removed can be put back; a TeeBox takedown can't.
  function rowButton(l) {
    const id = esc(l.id);
    const dis = busy.has(String(l.id)) ? ' disabled' : '';
    if (l.status === 'removed') {
      const back = l.removedReason === 'seller_removed'
        ? `<button type="button" class="renew-btn" data-action="restore-listing" data-listing-id="${id}"${dis}>Put back</button> ` : '';
      return `${back}<button type="button" class="listing-delete-btn shop-more-btn" data-action="removed-listing-menu" data-listing-id="${id}" aria-haspopup="menu" aria-expanded="false" aria-label="More options"${dis}>&#8943;</button>`;
    }
    return `<button type="button" class="listing-delete-btn shop-remove-btn" data-action="remove-listing" data-listing-id="${id}" data-tip="Remove" aria-label="Remove"${dis}>${(window.ICONS && window.ICONS.trash) || 'Remove'}</button>`;
  }

  function redraw() { closeMenu(); window.renderShopStats(); window.renderShopTables(); }

  // One server call, and the row updated to match what the server did.
  async function call(row, removed) {
    const { getFunctions, httpsCallable } = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-functions.js');
    const res = await httpsCallable(getFunctions(), 'setListingRemoved')({ listingId: String(row.id), removed });
    const was = row.status || 'active';
    row.status = (res && res.data && res.data.status) || (removed ? 'removed' : 'active');
    if (removed) row.removedReason = 'seller_removed'; else delete row.removedReason;
    if (res && res.data && res.data.needsShipFrom) row.hiddenReason = 'awaiting_ship_from';
    else if (row.status === 'active') delete row.hiddenReason;
    bump(was, -1); bump(row.status, 1);
    return row.status;
  }

  async function set(id, removed) {
    const row = find(id);
    if (!row || busy.has(String(id))) return;
    if (removed && !window.confirm(`Remove "${row.title || 'this listing'}" from sale?\n\nBuyers won't see it. Nothing is deleted, and you can put it back from My Shop at any time.`)) return;
    busy.add(String(id)); window.renderShopTables();
    try {
      const now = await call(row, removed);
      window.showToast(removed ? 'Removed from sale. Use “Put back” to relist it.'
        : now === 'active' ? 'Back on sale.' : row.hiddenReason === 'awaiting_ship_from' ? 'Put back. It goes on sale once you add a ship-from address.' : 'Put back. Buyers can’t see it yet; check its status.');
    } catch (e) {
      console.error('setListingRemoved failed:', e);
      // Server refusals are written for sellers ("This item is in a buyer's checkout…").
      const known = e && /functions\/(failed-precondition|permission-denied)/.test(e.code || '');
      window.showToast(known && e.message ? e.message : 'Could not change the listing. Please try again.');
    } finally {
      busy.delete(String(id)); redraw();
    }
  }

  // "Remove all empty": every listing with no photos, one at a time.
  const isEmpty = (l) => l.status !== 'sold' && l.status !== 'removed' && !(Array.isArray(l.photos) && l.photos.length);
  let bulk = false;
  async function removeEmpty() {
    if (bulk || !window.SHOP_DATA) return;
    const pg = () => window.__shopPaging;
    if (pg() && pg().hasMore) {
      window.showToast('Loading all your listings…');
      try { await window.shopLoadAllListings(); } catch (_e) {}
      if (pg().hasMore) { window.showToast('Could not load every listing. Try again.'); return; }
    }
    const rows = window.SHOP_DATA.listings.filter(isEmpty);
    if (!rows.length) { window.showToast('No listings without photos.'); return; }
    const what = `${rows.length} listing${rows.length === 1 ? '' : 's'}`;
    if (!window.confirm(`Remove ${what} with no photos?\n\nNothing is deleted. You can put each one back from My Shop once it has a photo.`)) return;
    bulk = true; let done = 0;
    window.showToast(`Removing ${what}…`);
    for (const row of rows) {
      try { await call(row, true); done++; } catch (e) { console.warn('remove empty: failed', row.id, e); }
    }
    bulk = false; redraw();
    window.showToast(done === rows.length ? `Removed ${what}.` : `Removed ${done} of ${rows.length}. The rest couldn’t be removed right now.`);
  }

  // ⋯ on a removed row. Fixed to the page, so the table's scroll box can't clip it.
  let menu = null;
  function closeMenu() {
    if (!menu) return;
    const { el, btn } = menu; menu = null;
    el.remove(); btn.setAttribute('aria-expanded', 'false');
  }
  function openMenu(btn) {
    const again = menu && menu.btn === btn;
    closeMenu();
    const l = find(btn.dataset.listingId);
    if (again || !l) return;
    const el = document.createElement('div');
    el.className = 'shop-row-menu'; el.setAttribute('role', 'menu');
    // ask-delete-listing is the existing "This cannot be undone" dialog.
    el.innerHTML = `<button type="button" role="menuitem" data-action="ask-delete-listing" data-listing-id="${esc(l.id)}" data-listing-title="${esc(l.title || 'Untitled')}">Delete permanently</button>`;
    document.body.appendChild(el);
    const r = btn.getBoundingClientRect();
    el.style.left = Math.max(8, Math.min(r.right - el.offsetWidth, window.innerWidth - el.offsetWidth - 8)) + 'px';
    el.style.top = (r.bottom + el.offsetHeight + 12 > window.innerHeight ? r.top - el.offsetHeight - 6 : r.bottom + 6) + 'px';
    btn.setAttribute('aria-expanded', 'true');
    menu = { el, btn, top: r.top };
    el.firstChild.focus({ preventScroll: true });
  }
  document.addEventListener('click', (e) => { if (menu && !menu.btn.contains(e.target)) setTimeout(closeMenu, 0); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menu) { const b = menu.btn; e.stopPropagation(); closeMenu(); b.focus(); } }, true);
  // Only when the row really moved: a tap that ends a scroll still sends one last scroll event.
  window.addEventListener('scroll', () => { if (menu && Math.abs(menu.btn.getBoundingClientRect().top - menu.top) > 4) closeMenu(); }, true);
  window.addEventListener('resize', closeMenu);

  // Long-press shows the trash button's name on touch, and doesn't press it.
  let hold = 0; let held = null;
  document.addEventListener('touchstart', (e) => {
    const b = e.target.closest && e.target.closest('.shop-remove-btn');
    held = null; clearTimeout(hold);
    if (b) hold = setTimeout(() => { held = b; b.classList.add('show-tip'); }, 450);
  }, { passive: true });
  const release = () => { clearTimeout(hold); if (held) { const b = held; setTimeout(() => { b.classList.remove('show-tip'); if (held === b) held = null; }, 900); } };
  document.addEventListener('touchmove', () => clearTimeout(hold), { passive: true });
  document.addEventListener('touchend', release, { passive: true });
  document.addEventListener('touchcancel', release, { passive: true });
  document.addEventListener('contextmenu', (e) => { if (e.target.closest && e.target.closest('.shop-remove-btn')) e.preventDefault(); });

  // Pin saved but never redrew the row, so the button looked dead. Save with
  // the same function as before, then show what is really stored.
  async function pin(el, on) {
    if (el.disabled) return;
    el.disabled = true;
    const uid = window.CURRENT_USER && window.CURRENT_USER.uid;
    try {
      await window.pinListingToProfile(on ? el.dataset.listingId : null);
      const fresh = uid && await window.loadProfile(uid);
      if (fresh && window.SHOP_DATA) window.SHOP_DATA.profile = fresh;
    } catch (e) { console.error('pin refresh failed:', e); }
    if (window.SHOP_DATA) window.renderShopTables();
  }
  const A = window.__actions;
  for (const [name, on] of [['pin-listing', true], ['unpin-listing', false]]) {
    const before = A[name];
    A[name] = function(el, ...rest) {
      return el && el.closest && el.closest('#dashTabActive') ? pin(el, on) : before && before.call(this, el, ...rest);
    };
  }

  window.TBShopRemove = { rowButton, isEmpty };
  A['remove-listing'] = (el) => { if (held !== el) set(el.dataset.listingId, true); };
  A['restore-listing'] = (el) => set(el.dataset.listingId, false);
  A['removed-listing-menu'] = (el) => openMenu(el);
  A['purge-empty-listings'] = () => removeEmpty();
})();

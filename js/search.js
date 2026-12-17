// js/search.js — search and categories over EVERY live listing (2026-12-14).
//
// window.PRODUCTS holds only the newest few hundred listings, so anything
// that filtered it could not find the rest. This asks the searchListings
// function instead. If the server can't answer, every caller falls back to
// window.PRODUCTS, i.e. to how the site worked before.
//
//   TBSearch.fetch({q, cat, brand})  -> Promise<listing[]>   (rejects on failure)
//   TBSearch.open(q)                 -> results page at /?view=browse&q=…
//   TBSearch.feedPool(filter)        -> listings for the home grid, or null
//
// These listings carry what a card needs, not the description, so they never
// go into window.PRODUCTS: opening one reads the live listing.
(function () {
  'use strict';
  const URL_BASE = 'https://us-central1-teebox-market.cloudfunctions.net/searchListings';
  const KEEP_MS = 60 * 1000;
  const TIMEOUT_MS = 8000;
  const cache = new Map(); // key -> {at, promise, items}

  const keyOf = (o) => new URLSearchParams(
    [['q', o.q], ['cat', o.cat && o.cat !== 'all' ? o.cat : ''], ['brand', o.brand]]
      .map(([k, v]) => [k, String(v || '').trim().toLowerCase()]).filter(([, v]) => v)).toString();

  // Server card -> the shape the app's card, filter and ranking code reads.
  function toListing(c) {
    const at = Number(c.createdAt) || 0;
    const out = Object.assign({}, c, {
      name: c.title,
      photos: new Array(Math.max(1, Number(c.photoCount) || 1)).fill(c.photo),
      createdAt: { toDate: () => new Date(at), toMillis: () => at },
    });
    if (c.thumb) out.photoVariants = { 0: c.thumb };
    if (c.mid) out.priceEstimate = { mid: c.mid };
    return out;
  }

  // Tell the server once what was searched for, after typing has stopped for
  // two seconds. Only the words are sent. Our own team's searches are left out.
  const logged = new Set();
  let logTimer = 0;
  function noteSearch(opts) {
    const q = String((opts && opts.q) || '').trim().toLowerCase();
    if (!q) return;
    clearTimeout(logTimer);
    if (q.length < 2 || logged.has(q)) return;
    logTimer = setTimeout(() => {
      if (logged.has(q) || document.querySelector('.tb-team-link')) return;
      logged.add(q);
      fetch(URL_BASE + '?' + keyOf({ q }) + '&log=1', { keepalive: true }).catch(() => { /* only a count */ });
    }, 2000);
  }

  function fetchListings(opts) {
    noteSearch(opts);
    const key = keyOf(opts || {});
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < KEEP_MS) return hit.promise;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    const entry = { at: Date.now(), items: null };
    entry.promise = fetch(URL_BASE + (key ? '?' + key : ''), { signal: ctl.signal })
      .then((r) => { if (!r.ok) throw new Error('search ' + r.status); return r.json(); })
      .then((d) => {
        if (!d || !Array.isArray(d.items)) throw new Error('search: bad answer');
        entry.shops = Array.isArray(d.shops) ? d.shops : [];
        return (entry.items = d.items.map(toListing));
      })
      .catch((e) => { if (cache.get(key) === entry) cache.delete(key); throw e; })
      .finally(() => clearTimeout(timer));
    cache.set(key, entry);
    if (cache.size > 30) cache.delete(cache.keys().next().value);
    return entry.promise;
  }

  // Home grid. With a category, brand, price or condition chosen, the grid
  // must see every listing, not the loaded ones. Returns the full set once it
  // has arrived (and re-draws the grid then); null until then or on failure.
  let feed = { key: null, items: null, failedAt: 0 };
  function feedPool(f) {
    const narrowed = f && ((f.cat && f.cat !== 'all') || f.brand || f.min != null || f.max != null ||
      (f.conditions && f.conditions.size));
    if (!narrowed || f.q) return null;
    const opts = { cat: f.cat, brand: f.brand };
    const key = keyOf(opts);
    if (feed.key !== key) feed = { key, items: null, failedAt: 0, at: 0 };
    const mine = feed;
    const due = !mine.pending && Date.now() - (mine.items ? mine.at : mine.failedAt) > KEEP_MS;
    if (due) {
      mine.pending = true;
      fetchListings(opts).then((items) => {
        mine.pending = false; mine.at = Date.now();
        const first = !mine.items;
        mine.items = items;
        // Only the first arrival redraws: a later refresh must not move
        // cards under a reader's thumb.
        if (first && feed === mine && typeof window.buildProducts === 'function') window.buildProducts();
      }).catch(() => { mine.pending = false; mine.failedAt = Date.now(); });
    }
    return mine.items;
  }

  // Closing the search overlay makes the web router step back over the
  // overlay's own history entry, a moment later. Opening the results before
  // that lands would have their entry eaten instead, so wait for it.
  function openResults(q) {
    if (typeof window.openBrowseSearch !== 'function') return false;
    const key = window.__tbRouter && history.state && history.state.tbKey;
    if (!/(^|\|)search$/.test(key || '')) { window.openBrowseSearch(q); return true; }
    let done = false;
    const go = () => { if (done) return; done = true; window.removeEventListener('popstate', later); window.openBrowseSearch(q); };
    const later = () => setTimeout(go, 0);
    window.addEventListener('popstate', later);
    setTimeout(go, 600);
    return true;
  }

  // Shops whose name contains the search, from the answer already fetched.
  function fetchShops(q) {
    const opts = { q };
    return fetchListings(opts).then(() => (cache.get(keyOf(opts)) || {}).shops || []);
  }

  // The search box's shop and member rows (2026-12-15). Replaces the app
  // script's version, which could only match a name from its first letter:
  // "gimmie" never found "It's a Gimmie 609". Shops with something for sale
  // come from the server and match on any part of the name, above the gear
  // when the search names the shop; everyone else still matches from the
  // start of the name, below the gear.
  const startsWithQuery = window.appendMemberResults;
  function shopRow(s) {
    const av = window.safeImgUrl(s.avatar); const n = Number(s.listings) || 0;
    return `<div class="search-result-item search-member" data-action="open-profile" data-uid="${window.safeAttr(window.safeId(s.id))}" tabindex="0" role="option">` +
      `<div class="search-res-img search-member-avatar">${av ? `<img src="${window.safeAttr(av)}" alt="" loading="lazy" decoding="async" />` : `<span class="search-member-initial">${window.safeText(String(s.name).charAt(0).toUpperCase())}</span>`}</div>` +
      `<div><div class="search-res-name">${window.safeText(s.name)}</div><div class="search-res-cat">${n.toLocaleString()} listing${n === 1 ? '' : 's'}</div></div></div>`;
  }
  if (typeof startsWithQuery === 'function') {
    let seq = 0;
    window.appendMemberResults = async function (results, query) {
      const q = String(query || '').trim(); const mine = ++seq;
      if (q.length < 2) return;
      let shops = [];
      try { shops = await fetchShops(q); } catch (_e) { /* members below still work */ }
      const live = () => mine === seq && results.isConnected && (document.getElementById('searchInput') || {}).value.trim() === q;
      if (!live()) return;
      const blocked = (window.CURRENT_USER && window.MY_BLOCKED_UIDS) || null;
      if (blocked && blocked.size) shops = shops.filter((s) => !blocked.has(s.id));
      // Shops first, at once: the member lookup is slower and must not hold them up.
      results.querySelectorAll('.search-shops').forEach((el) => el.remove());
      const block = (list, top) => {
        if (!list.length) return;
        const w = document.createElement('div'); w.className = 'search-shops';
        w.innerHTML = `<div class="search-members-title"${top ? ' style="border-top:0;margin-top:0"' : ''}>Shops</div>` + list.map(shopRow).join('');
        if (top) results.prepend(w); else results.append(w);
      };
      const named = shops.filter((s) => s.named);
      block(named, true);
      block(shops.filter((s) => !s.named), !named.length && !!results.querySelector('.search-no-matches'));
      if (shops.length) results.style.display = '';
      await startsWithQuery(results, q);
      if (!live() || !shops.length) return;
      // A shop already shown above is not repeated as a member.
      const ids = new Set(shops.map((s) => String(s.id)));
      results.querySelectorAll('.search-members .search-member').forEach((el) => { if (ids.has(el.dataset.uid)) el.remove(); });
      results.querySelectorAll('.search-members').forEach((el) => { if (!el.querySelector('.search-member')) el.remove(); });
    };
  }

  window.TBSearch = {
    fetch: fetchListings,
    shops: fetchShops,
    feedPool,
    open: openResults,
  };
})();

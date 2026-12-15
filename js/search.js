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

  function fetchListings(opts) {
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

  window.TBSearch = {
    fetch: fetchListings,
    feedPool,
    open: openResults,
  };
})();

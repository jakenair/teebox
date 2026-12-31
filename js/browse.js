// js/browse.js — the Browse tab (2026-12-08).
//
// Bottom-nav Browse (and "Browse all categories" in the desktop Shop menu)
// opens #browsePage: a search bar, then 12 category tiles. A tile opens that
// category's results with filters (price, condition, brand, loft, hand,
// flex, shaft material) and a sort, shown as removable chips.
//
// Reuses the app script's pipeline rather than copying it:
//   • applyFilters(list, filter) — the home feed's filter + sort, given this
//     page's own filter object so the home feed's state is never touched;
//   • chipMatches keys for the tiles (driver … wedge, irons = iron-set +
//     single-iron, plus headcovers / shafts-grips / vintage);
//   • renderProductCardHtml + the seller-slot hydrators for the cards;
//   • window.fetchMoreListings for the next page of listings by cursor;
//   • window.__thumbLoader for the lazy thumbnails;
//   • TBGridWindow (js/grid-window.js) to keep a long result list light.
(function () {
  'use strict';
  const A = window.__actions = window.__actions || {};
  const $ = (id) => document.getElementById(id);
  const esc = (s) => window.safeText ? window.safeText(s) : String(s == null ? '' : s);
  const PAGE = 24;

  // Line illustrations, 48px grid, the site's icon stroke (1.6, round caps),
  // forest-green line with one gold ground line. currentColor = green.
  const G = '<path class="bt-ground" d="M9 45.5h30"/>';
  const ART = {
    driver: '<path d="M36.5 3.5 27.6 31.4"/><path d="M27.6 31.4C20 31.3 9.5 34.6 8.7 39.4c-.5 3 2.8 4.4 8.3 4.3 8-.1 15.4-3.4 15.8-8.6.2-2.2-1.6-3.5-5.2-3.7z"/><path d="M14.5 38.6c4.4-.4 9-1.8 12.8-4.1"/>' + G,
    fairway: '<path d="M35.5 4.5 27 33.4"/><path d="M27 33.4c-5.6-.1-13.6 2.2-14.3 5.9-.4 2.2 2 3.3 6 3.3 6 0 11.8-2.2 12.2-5.9.2-2-1.5-3.2-3.9-3.3z"/><path d="M17.5 39.6c3.6-.2 7.2-1.1 10-2.6"/>' + G,
    hybrid: '<path d="M35 4.5 26.4 32.6"/><path d="M26.4 32.6 15.6 36.3c-2.1.7-2.3 5.3.2 5.9l10.6.5c3.4.1 5.6-2 4.8-5.1l-1.2-4.1c-.6-1.3-2-1.6-3.6-.9z"/><path d="M19 39.4h8.6"/>' + G,
    irons: '<path d="M18.5 5 14.7 33.2"/><path d="M14.7 33.2 8.6 35.3l.7 5.2 8.6-1.1z"/><path d="M27 5l-3.4 28.2"/><path d="M23.6 33.2l-6.1 2.1.7 5.2 8.6-1.1z"/><path d="M35.5 5l-3 28.2"/><path d="M32.5 33.2l-6.1 2.1.7 5.2 8.6-1.1z"/>' + G,
    wedge: '<path d="M34.5 4 26.6 30.8"/><path d="M26.6 30.8 14.8 33.4c-1.9.4-2.4 6.9-.2 7.9 2.6 1.1 11.4.8 14.6-1.2 1.4-.9 1.2-3.9-.4-6.6z"/><path d="M17.4 35.9h8.4M17.4 38.5h8.4"/>' + G,
    putter: '<path d="M30.5 4 25.2 33.6"/><path d="M30.5 4l-1.5 8.4"/><rect x="12" y="33.6" width="22" height="7.6" rx="2.4"/><path d="M23 35.6v3.6"/>' + G,
    bags: '<path d="M16.5 19.5h15v19.6a4 4 0 0 1-4 4h-7a4 4 0 0 1-4-4z"/><path d="M16.5 19.5a7.5 3 0 0 1 15 0"/><path d="M20 18V8.5l-2.4-1.4M24 17.2V5l2.4-1.2M28 18V9.5l2.2-1"/><path d="M31.5 23.5c3.2.8 4.4 3.2 4.4 7s-1.2 6.2-4.4 7"/><path d="M20 29h8v6h-8z"/>' + G,
    apparel: '<path d="M18 7.5 24 11l6-3.5 9.5 4.2-3.2 8.3-4-1.2V42h-16.6V18.8l-4 1.2-3.2-8.3z"/><path d="M20.2 8.6 24 14.8l3.8-6.2"/><path d="M24 14.8v6"/><path d="M24 17.4h.01M24 20h.01"/>' + G,
    headcovers: '<circle cx="24" cy="7.5" r="3"/><path d="M24 10.5v4"/><path d="M15 43V25.5a9 9 0 0 1 18 0V43z"/><path d="M15 30.5h18"/><path d="M15 37h18M15 40h18"/>' + G,
    'shafts-grips': '<path d="M33.2 4.2l4.4 1.6-5.4 13.6-4.4-1.6z"/><path d="M33.4 7.7l2.6 1M32.3 10.6l2.6 1M31.2 13.5l2.6 1"/><path d="M30 18.6 16 42.5"/><path d="M15.4 39.8l2.4 1.3"/>' + G,
    accessories: '<circle cx="17" cy="27" r="8"/><path d="M14.6 24.2h.01M18.4 23.6h.01M16.2 27.4h.01M20 27h.01M17.8 30.6h.01"/><path d="M29.5 21h9.5l-3.4 3.2v15.4L34.3 42 33 39.6V24.2z"/>' + G,
    vintage: '<path d="M34 3.5 26.3 28.4"/><path d="M26.9 25.8l2.6 1.1M26.4 27.4l2.6 1.1"/><path d="M26.3 28.4C19.8 28.6 11.4 31.8 10.9 37c-.3 3.4 3 5.2 8.2 5.1 6.9-.2 12.2-3.7 12.5-8.6.2-3.2-1.6-5-5.3-5.1z"/><circle cx="20" cy="36.2" r="2.6"/><path d="M20 36.2h.01"/>' + G,
  };
  const TILES = [
    ['driver', 'Drivers'], ['fairway', 'Fairway Woods'], ['hybrid', 'Hybrids'], ['irons', 'Irons'],
    ['wedge', 'Wedges'], ['putter', 'Putters'], ['bags', 'Bags'], ['apparel', 'Apparel'],
    ['headcovers', 'Headcovers'], ['shafts-grips', 'Shafts & Grips'], ['accessories', 'Accessories'], ['vintage', 'Vintage'],
  ];
  // Link-only categories (2026-12-17, buyer welcome email): not tiles, but
  // valid in ?view=browse&cat=. Bags & Accessories = the Bags tile plus the
  // Accessories tile (which leaves headcovers to their own tile).
  const COMBOS = { 'bags-accessories': ['bags', 'accessories'] };
  const LABEL = Object.assign(Object.fromEntries(TILES), { 'bags-accessories': 'Bags & Accessories' });
  // Friendly plural slugs for links (drivers -> driver). The URL is rewritten
  // to the tile key once open.
  const CAT_ALIAS = { drivers: 'driver', putters: 'putter', wedges: 'wedge', fairways: 'fairway', hybrids: 'hybrid' };
  const catKey = (c) => { const k = String(c || '').toLowerCase(); return CAT_ALIAS[k] || k; };
  // Campaign tags kept on the browse URL, so email / ad clicks stay
  // attributable while the page rewrites its own params.
  const KEEP = /^utm_(source|medium|campaign|term|content)$/;
  // Which spec filters make sense per tile (fields from listing-specs.json:
  // dexterity on every club; flex on all but putters; shaftType on iron sets,
  // single irons and shafts only).
  const SPEC_FILTERS = {
    driver: ['loft', 'hand', 'flex'], fairway: ['loft', 'hand', 'flex'], hybrid: ['loft', 'hand', 'flex'],
    irons: ['hand', 'flex', 'shaft'], wedge: ['loft', 'hand', 'flex'], putter: ['hand'],
    'shafts-grips': ['flex', 'shaft'], vintage: ['hand', 'flex', 'shaft'], all: ['hand', 'flex', 'shaft'],
  };
  const CONDITIONS = [['New with Tags', 'New'], ['Like New', 'Like New'], ['Very Good', 'Very Good'], ['Good', 'Good'], ['Fair', 'Fair']];
  const HANDS = [['RH', 'Right-handed'], ['LH', 'Left-handed']];
  const FLEXES = [['L', 'Ladies'], ['A', 'Senior'], ['R', 'Regular'], ['S', 'Stiff'], ['X', 'X-Stiff'], ['Wedge', 'Wedge']];
  const SHAFTS = [['Steel', 'Steel'], ['Graphite', 'Graphite']];
  const KIND_SET = { cond: 'conditions', hand: 'hands', flex: 'flexes', shaft: 'shafts' };
  const KIND_OPTS = { cond: CONDITIONS, hand: HANDS, flex: FLEXES, shaft: SHAFTS };

  // Category chips over search results (2026-12-17). Each listing from the
  // server carries its kind; a chip gathers one or more kinds. Counts follow
  // the other filters, and a chip with nothing in it is left out.
  const KIND_CHIPS = [
    ['driver', 'Drivers', ['driver']], ['fairway', 'Fairways', ['fairway']], ['hybrid', 'Hybrids', ['hybrid']],
    ['iron-set', 'Iron Sets', ['iron-set']], ['single-iron', 'Single Irons', ['single-iron']],
    ['wedge', 'Wedges', ['wedge']], ['putter', 'Putters', ['putter']],
    ['bag', 'Bags', ['bag']], ['apparel', 'Apparel', ['apparel', 'shoes']], ['balls', 'Balls', ['balls']],
    ['accessories', 'Accessories', ['accessories', 'headcover', 'shaft']],
  ];
  const kindsOf = (k) => (KIND_CHIPS.find(([key]) => key === k) || [])[2] || null;
  const inKind = (p, k) => { const w = kindsOf(k); return !w || w.includes(p.kind || p.specCategory || ''); };

  const blank = (cat, q, kind) => ({ cat: cat || 'all', q: q || null, kind: kind || null, sort: q ? 'best' : 'newest', min: null, max: null, brand: null, loft: null,
    conditions: new Set(), hands: new Set(), flexes: new Set(), shafts: new Set() });

  // Loft (2026-12-11). Listings store specs.loft as text: "10.5°", "56°" or
  // "Other" (vintage / unknown). The menu offers the listing form's lofts for
  // the open category (assets/listing-specs.json: [from, to, step]) plus any
  // other loft a listing there carries, and the match is exact. The app
  // script's applyFilters knows nothing about loft, so this page narrows its
  // result here; every list on this page goes through filtered().
  const loftOf = (p) => {
    const raw = String((p && p.specs && p.specs.loft) == null ? '' : p.specs.loft).trim();
    if (!raw) return '';
    const n = parseFloat(raw);
    return Number.isFinite(n) ? String(n) : (/^other$/i.test(raw) ? 'Other' : '');
  };
  const LOFT_RANGE = { driver: [7, 16, 0.5], fairway: [12, 28, 0.5], hybrid: [16, 34, 0.5], wedge: [40, 64, 1] };
  const loftLabel = (v) => (v === 'Other' ? 'Other' : v + '°');
  const loftOn = (f) => !!f.loft && (SPEC_FILTERS[f.cat] || []).includes('loft');
  // 2026-12-14: results come from the searchListings function (js/search.js),
  // which sees every live listing; window.PRODUCTS holds only the newest few
  // hundred. remote.items is the full set for the open search / category. If
  // the server can't answer (remote.failed), everything below works from
  // window.PRODUCTS page by page, as before.
  let remote = { key: null, items: null, failed: false };
  const pool = () => remote.items || window.PRODUCTS || [];
  function loadRemote() {
    if (!window.TBSearch) { remote = { key: null, items: null, failed: true }; return; }
    const opts = { q: bf.q, cat: bf.q ? 'all' : bf.cat };
    const key = JSON.stringify(opts);
    const mine = remote = { key, items: null, failed: false };
    const done = () => { if (remote === mine && isOpen() && !$('browseResults').hidden) rerender(); };
    window.TBSearch.fetch(opts).then((items) => { mine.items = items; mine.rank = new Map(items.map((p, i) => [String(p.id), i])); }, () => { mine.failed = true; }).then(done);
  }
  const waiting = () => !remote.items && !remote.failed;

  // One key per brand however it is written (2026-12-31): "L.A.B. Golf",
  // "L.A.B", "LAB" and "lab golf" are one brand, as are "RAM" and "Ram".
  // Same rule as the server (functions/lib/listingSearch.js brandKey).
  function brandKey(b) {
    const w = String(b == null ? '' : b).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/['’]/g, '')
      .replace(/(?<![a-z0-9.])[a-z](?:\.[a-z])+(?![a-z0-9])\.?/g, (m) => m.replace(/\./g, '') + ' ')
      .match(/\d+\.\d+|[a-z0-9]+/g) || [];
    if (w.length > 1 && w[w.length - 1] === 'golf') w.pop();
    return w.join('');
  }
  window.tbBrandKey = brandKey; // tests

  function filtered(f) {
    if (typeof window.applyFilters !== 'function') return [];
    // The brand is matched here by its key; the app's own filter compares spellings.
    const brand = f.brand ? brandKey(f.brand) : '';
    if (brand) f = Object.assign({}, f, { brand: null });
    // Chips need the server's answer: only its listings carry a kind.
    const kind = remote.items && f.q ? f.kind : null;
    // The server has already matched the search words.
    if (remote.items && f.q) f = Object.assign({}, f, { q: null });
    if (COMBOS[f.cat] && !f.q) {
      // Each part's exact rule, then the 'all' list (same filters and sort) narrowed to them.
      const ids = new Set(COMBOS[f.cat].flatMap((c) => filtered(Object.assign({}, f, { cat: c }))).map((p) => String(p.id)));
      return filtered(Object.assign({}, f, { cat: 'all' })).filter((p) => ids.has(String(p.id)));
    }
    let out = window.applyFilters(pool(), f);
    // Headcovers have their own tile, so the Accessories tile leaves them out
    // (whatever the Headcovers tile shows, minus nothing else).
    if (f.cat === 'accessories' && !f.q) {
      const hc = new Set(window.applyFilters(pool(), blank('headcovers')).map((p) => String(p.id)));
      if (hc.size) out = out.filter((p) => !hc.has(String(p.id)));
    }
    if (brand) out = out.filter((p) => brandKey(p.brand) === brand);
    if (kind) out = out.filter((p) => inKind(p, kind));
    // Best match is the server's order; applyFilters does not know it.
    if (f.sort === 'best' && remote.rank) out = out.slice().sort((a, b) => remote.rank.get(String(a.id)) - remote.rank.get(String(b.id)));
    return loftOn(f) ? out.filter((p) => loftOf(p) === f.loft) : out;
  }
  let bf = blank('all');
  let list = []; let shown = 0; let fetching = false;
  // Pages of listings (60 each) this page may fetch on its own before asking
  // ("Look further"), so a filter that matches nothing can't walk the whole
  // catalogue in Firestore reads.
  const BUDGET = 6;
  let budget = BUDGET;

  // ── Page open / close ────────────────────────────────────────────────
  const page = () => $('browsePage');
  const isOpen = () => !!(page() && page().classList.contains('open'));
  function setNavActive() {
    document.querySelectorAll('.bottom-nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'search'));
  }
  // ── URL / history ────────────────────────────────────────────────────
  // Browse owns ?view=browse (plus &cat=<tile> or &q=<search> for results),
  // so Back from Browse returns to Home and the URL can be opened directly.
  // One history entry per visit: opening pushes, moving inside replaces,
  // closing from inside the app strips the params in place.
  const BROWSE_STATE = 'tbBrowse';
  const inBrowseEntry = () => !!(history.state && history.state[BROWSE_STATE]);
  function browseUrl() {
    const u = new URLSearchParams();
    u.set('view', 'browse');
    if (!$('browseResults').hidden) {
      if (bf.q) { u.set('q', bf.q); if (bf.kind) u.set('type', bf.kind); } else if (bf.cat) u.set('cat', bf.cat);
    }
    new URLSearchParams(location.search).forEach((v, k) => { if (KEEP.test(k)) u.set(k, v); });
    return location.pathname + '?' + u.toString() + location.hash;
  }
  function syncUrl() {
    if (!isOpen()) return;
    try {
      const st = Object.assign({}, history.state || {}, { [BROWSE_STATE]: 1 });
      if (inBrowseEntry()) history.replaceState(st, '', browseUrl());
      else history.pushState(st, '', browseUrl());
    } catch (_e) {}
  }
  function clearUrl() {
    if (!inBrowseEntry()) return;
    try { history.replaceState(null, '', location.pathname + location.hash); } catch (_e) {}
  }

  function openBrowse() {
    const p = page(); if (!p) return;
    try { window.__closeShopMenu && window.__closeShopMenu(); } catch (_e) {}
    const so = $('searchOverlay'); if (so) so.classList.remove('open');
    if (!isOpen()) {
      p.classList.add('open');
      p.setAttribute('aria-hidden', 'false');
      document.body.classList.add('browse-open');
    }
    showTiles();
    setNavActive();
    syncUrl();
  }
  function closeBrowse(fromHistory) {
    const p = page(); if (!p || !isOpen()) return;
    if (fromHistory !== true) clearUrl();
    closeFilters();
    p.classList.remove('open');
    p.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('browse-open');
    // Home is what shows under Browse. An action that closed Browse on its
    // way to another surface sets its own tab right after this.
    document.querySelectorAll('.bottom-nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'home'));
  }
  window.openBrowse = openBrowse;
  // The search overlay's Enter / "See all": results on their own page and URL.
  window.openBrowseSearch = (q) => { openBrowse(); openCat('all', String(q || '').trim()); };
  window.closeBrowse = closeBrowse;

  function showTiles() {
    $('browseHome').hidden = false;
    $('browseResults').hidden = true;
    $('browseScroll').scrollTop = 0;
  }

  function renderTiles() {
    const host = $('browseTiles');
    if (!host || host.childElementCount) return;
    host.innerHTML = TILES.map(([k, label]) =>
      `<button type="button" class="browse-tile" data-action="browse-open-cat" data-bcat="${k}">` +
      `<svg class="browse-tile-art" viewBox="0 0 48 48" aria-hidden="true" focusable="false">${ART[k]}</svg>` +
      `<span class="browse-tile-label">${esc(label)}</span></button>`).join('');
  }

  // ── Results ──────────────────────────────────────────────────────────
  function openCat(cat, q, kind) {
    bf = blank(cat, q, q && kindsOf(kind) ? kind : null);
    $('browseResTitle').textContent = q ? `“${q}”` : (LABEL[cat] || 'All listings');
    const best = $('browseSort').querySelector('option[value="best"]');
    if (best) best.hidden = best.disabled = !q;
    $('browseSort').value = bf.sort;
    $('browseMin').value = ''; $('browseMax').value = '';
    $('browseHome').hidden = true;
    $('browseResults').hidden = false;
    $('browseScroll').scrollTop = 0;
    loadRemote();
    renderFilterPanel();
    renderResults();
    syncUrl();
  }

  // Base list for the brand menu: this category / search, no other filters.
  function baseList() { return filtered(blank(bf.cat, bf.q, bf.kind)); }

  function pillsHtml(kind) {
    const set = bf[KIND_SET[kind]];
    // "Wedge" flex only exists on wedges (and shows if it's already chosen).
    const opts = KIND_OPTS[kind].filter(([v]) => !(kind === 'flex' && v === 'Wedge' && bf.cat !== 'wedge' && !set.has(v)));
    return opts.map(([v, label]) =>
      `<button type="button" class="condition-pill${set.has(v) ? ' active' : ''}" data-action="browse-toggle" data-kind="${kind}" data-val="${esc(v)}" aria-pressed="${set.has(v)}">${esc(label)}</button>`).join('');
  }

  function renderFilterPanel() {
    const specs = SPEC_FILTERS[bf.cat] || [];
    $('browseCondPills').innerHTML = pillsHtml('cond');
    $('browseHandPills').innerHTML = pillsHtml('hand');
    $('browseFlexPills').innerHTML = pillsHtml('flex');
    $('browseShaftPills').innerHTML = pillsHtml('shaft');
    $('browseGroupHand').hidden = !specs.includes('hand');
    $('browseGroupFlex').hidden = !specs.includes('flex');
    $('browseGroupShaft').hidden = !specs.includes('shaft');
    $('browseGroupLoft').hidden = !specs.includes('loft');
    const base = baseList();
    // Lofts present in this category, low to high, "Other" last.
    // Counts only once every listing is loaded; before that they would be
    // counts of the pages fetched so far.
    const lofts = new Map();
    const range = LOFT_RANGE[bf.cat];
    if (range) { for (let v = range[0]; v <= range[1] + 1e-9; v += range[2]) lofts.set(String(v), 0); lofts.set('Other', 0); }
    if (specs.includes('loft')) base.forEach((p) => { const v = loftOf(p); if (v) lofts.set(v, (lofts.get(v) || 0) + 1); });
    if (loftOn(bf) && !lofts.has(bf.loft)) lofts.set(bf.loft, 0);
    const exact = !moreRemote();
    const loftRows = [...lofts.entries()].sort((a, b) => (a[0] === 'Other') - (b[0] === 'Other') || parseFloat(a[0]) - parseFloat(b[0]));
    $('browseLoft').innerHTML = '<option value="">Any loft</option>' +
      loftRows.map(([v, n]) => `<option value="${esc(v)}"${v === bf.loft ? ' selected' : ''}>${esc(loftLabel(v))}${exact && n ? ` (${n})` : ''}</option>`).join('');
    // Brands present in this category, most listings first.
    // One entry per brand however it is written ("RAM" / "Ram", "LAB" /
    // "L.A.B. Golf"), shown in its most common spelling.
    const groups = new Map();
    base.forEach((p) => {
      const b = String(p.brand || '').trim(); if (!b) return;
      const k = brandKey(b) || b.toLowerCase();
      const g = groups.get(k) || { n: 0, spell: new Map() };
      g.n++; g.spell.set(b, (g.spell.get(b) || 0) + 1); groups.set(k, g);
    });
    const brands = [...groups.values()].map((g) => [[...g.spell.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0], g.n])
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const sameBrand = (a, b) => (brandKey(a) || String(a || '').toLowerCase()) === (brandKey(b) || String(b || '').toLowerCase());
    if (bf.brand && !brands.some(([b]) => sameBrand(b, bf.brand))) brands.unshift([bf.brand, 0]);
    $('browseBrand').innerHTML = '<option value="">Any brand</option>' +
      brands.map(([b, n]) => `<option value="${esc(b)}"${sameBrand(b, bf.brand) ? ' selected' : ''}>${esc(b)}${exact && n ? ` (${n})` : ''}</option>`).join('');
  }

  function money(n) { return '$' + Number(n).toLocaleString(); }
  function activeChips() {
    const chips = [];
    if (bf.min != null || bf.max != null) {
      const label = (bf.min != null && bf.max != null) ? `${money(bf.min)}–${money(bf.max)}`
        : (bf.min != null ? `${money(bf.min)} and up` : `Under ${money(bf.max)}`);
      chips.push(['price', '', label]);
    }
    for (const kind of ['cond', 'hand', 'flex', 'shaft']) {
      const opts = new Map(KIND_OPTS[kind]);
      bf[KIND_SET[kind]].forEach((v) => chips.push([kind, v, kind === 'flex' ? `${opts.get(v) || v} flex` : (kind === 'shaft' ? `${v} shaft` : (opts.get(v) || v))]));
    }
    if (bf.brand) chips.push(['brand', '', bf.brand]);
    if (loftOn(bf)) chips.push(['loft', '', `${loftLabel(bf.loft)} loft`]);
    return chips;
  }

  function renderChips() {
    const chips = activeChips();
    const host = $('browseChips');
    host.hidden = !chips.length;
    host.innerHTML = chips.map(([k, v, label]) =>
      `<button type="button" class="af-chip browse-chip" data-action="browse-chip-x" data-kind="${k}" data-val="${esc(v)}" aria-label="Remove filter ${esc(label)}">${esc(label)}<span class="af-x" aria-hidden="true">×</span></button>`).join('') +
      (chips.length ? '<button type="button" class="browse-clear-all" data-action="browse-clear-all">Clear all</button>' : '');
    const n = chips.length;
    const badge = $('browseFilterCount');
    badge.textContent = String(n); badge.hidden = !n;
  }

  function renderKinds() {
    const host = $('browseKinds'); if (!host) return;
    if (!bf.q || !remote.items) { host.hidden = true; host.innerHTML = ''; return; }
    const all = filtered(Object.assign({}, bf, { kind: null }));
    const rows = KIND_CHIPS.map(([k, label]) => [k, label, all.filter((p) => inKind(p, k)).length])
      .filter(([k, , n]) => n || k === bf.kind);
    host.hidden = !rows.length;
    const left = host.scrollLeft;
    host.innerHTML = rows.map(([k, label, n]) =>
      `<button type="button" class="condition-pill browse-kind${k === bf.kind ? ' active' : ''}" data-action="browse-kind" data-val="${k}" aria-pressed="${k === bf.kind}">${esc(label)} <span class="browse-kind-n">${n.toLocaleString()}</span></button>`).join('');
    host.scrollLeft = left;
  }

  function hydrate(cards) {
    if (typeof window.hydrateGridCards !== 'function' || !cards.length) return;
    const root = { querySelectorAll: (sel) => cards.flatMap((el) => Array.from(el.querySelectorAll(sel))) };
    try { window.hydrateGridCards(root); } catch (_e) {}
  }

  function append(n) {
    const grid = $('browseGrid');
    const to = Math.min(list.length, shown + n);
    if (to > shown && typeof window.renderProductCardHtml === 'function') {
      const tmp = document.createElement('div');
      tmp.innerHTML = list.slice(shown, to).map((p, i) => window.renderProductCardHtml(p, shown + i)).join('');
      const added = Array.from(tmp.children);
      // Only the first page fades in; later pages land below the screen, where
      // the animation only costs restyles mid-scroll (same as the home feed).
      if (shown > 0) added.forEach((c) => { c.style.animation = 'none'; });
      added.forEach((c) => grid.appendChild(c));
      shown = to;
      hydrate(added);
      try { window.__thumbLoader && window.__thumbLoader.scan(); } catch (_e) {}
    }
    updateSentinel();
  }

  const moreRemote = () => !remote.items && window.__feedHasMore === true && typeof window.fetchMoreListings === 'function';
  function updateSentinel() {
    const s = $('browseSentinel');
    const canAuto = shown < list.length || (moreRemote() && budget > 0);
    s.hidden = !canAuto;
    $('browseMore').hidden = canAuto || !moreRemote();
    const total = list.length;
    $('browseResCount').textContent = total ? `${total.toLocaleString()}${moreRemote() ? '+' : ''} listing${total === 1 && !moreRemote() ? '' : 's'}` : '';
    // The observer only fires on a change, so if the sentinel is still in
    // reach after this page landed, keep going.
    if (!s.hidden) requestAnimationFrame(() => { if (sentinelNear()) grow(); });
  }
  function sentinelNear() {
    const s = $('browseSentinel'); const sc = $('browseScroll');
    if (!s || s.hidden || !sc || !isOpen() || $('browseResults').hidden) return false;
    return s.getBoundingClientRect().top - sc.getBoundingClientRect().bottom < 700;
  }

  async function grow() {
    if (fetching || waiting()) return;
    if (shown < list.length) { append(PAGE); return; }
    if (!moreRemote() || budget <= 0) { updateSentinel(); if (!list.length) showEmpty(); return; }
    fetching = true;
    let reorder = false;
    const s = $('browseSentinel'); s.classList.add('loading');
    try {
      // A narrow category can find nothing in one page; fetch a few before
      // giving the scroll back.
      for (let tries = 0; tries < 3 && moreRemote() && budget > 0; tries++) {
        budget--;
        const added = await window.fetchMoreListings();
        if (!(added > 0)) continue;
        const fresh = filtered(bf);
        if (priceSort()) {
          // A price sort has no "later" end: a cheaper match from the next
          // page belongs above cards already shown. Take the full re-sorted
          // list; if the shown part changed, re-render it below.
          const had = new Set(list.map((p) => String(p.id)));
          const gained = fresh.some((p) => !had.has(String(p.id)));
          if (!reorder) reorder = fresh.slice(0, shown).some((p, i) => String(p.id) !== String(list[i] && list[i].id));
          list = fresh;
          // 2.6.8: the budget only counts fetches that found NOTHING. A page
          // that added matches refills it, so scrolling reaches every listing
          // without a "Show more" tap; only a long fruitless run stops to ask.
          if (gained) { budget = BUDGET; break; }
          continue;
        }
        const seen = new Set(list.slice(0, shown).map((p) => String(p.id)));
        const extra = fresh.filter((p) => !seen.has(String(p.id)));
        list = list.slice(0, shown).concat(extra);
        if (extra.length) { budget = BUDGET; break; }
      }
    } catch (_e) { /* the sentinel hides below */ }
    finally { fetching = false; s.classList.remove('loading'); }
    if (list.length) $('browseEmpty').hidden = true;
    if (reorder) { reshow(shown + PAGE); return; }
    append(PAGE);
    if (!list.length && !(moreRemote() && budget > 0)) showEmpty();
  }

  const priceSort = () => bf.sort === 'price-asc' || bf.sort === 'price-desc';
  // Re-render the first n of the (re-sorted) list in place, keeping the
  // scroll offset, so the reader stays where they were in the price order.
  function reshow(n) {
    const sc = $('browseScroll'); const top = sc.scrollTop;
    $('browseGrid').innerHTML = '';
    shown = 0;
    append(n);
    $('browseGrid').querySelectorAll('.product-card').forEach((c) => { c.style.animation = 'none'; });
    sc.scrollTop = top;
    try { window.TBGridWindow && window.TBGridWindow.refillAll && window.TBGridWindow.refillAll(); } catch (_e) {}
  }

  function filtersActive() { return activeChips().length > 0; }
  function showEmpty() {
    const el = $('browseEmpty');
    const what = bf.q ? `“${bf.q}”` : (LABEL[bf.cat] || 'listings');
    el.innerHTML = filtersActive()
      ? '<div class="cat-empty-title">No matches for these filters</div>' +
        '<div class="cat-empty-sub">Try a wider price range, or remove a filter or two.</div>' +
        '<button type="button" class="btn-primary" data-action="browse-clear-all">Clear all filters</button>'
      : `<div class="cat-empty-title">${bf.q ? 'No results for' : 'Nothing in'} ${esc(what)}${bf.q ? '' : ' right now'}</div>` +
        '<div class="cat-empty-sub">New gear lands daily. Check back soon, or look through another category.</div>' +
        '<button type="button" class="btn-primary" data-action="browse-back">All categories</button>';
    el.hidden = false;
  }

  function renderResults() {
    budget = BUDGET;
    renderChips();
    renderKinds();
    if (waiting()) {
      list = []; shown = 0;
      $('browseGrid').innerHTML = '<div class="sk-card"><div class="sk sk-img"></div><div class="sk sk-line short"></div><div class="sk sk-line long"></div><div class="sk sk-line short"></div></div>'.repeat(8);
      $('browseEmpty').hidden = true; $('browseMore').hidden = true; $('browseSentinel').hidden = true;
      $('browseResCount').textContent = '';
      return;
    }
    list = filtered(bf);
    shown = 0;
    $('browseGrid').innerHTML = '';
    $('browseEmpty').hidden = true;
    if (!list.length) {
      if (moreRemote()) { updateSentinel(); grow(); } else { updateSentinel(); showEmpty(); }
      return;
    }
    append(PAGE);
  }

  // ── Filter sheet (phones) / sidebar (desktop) ───────────────────────
  function openFilters() {
    $('browseFilters').classList.add('open');
    $('browseFilterBackdrop').classList.add('open');
    page().classList.add('filters-open');
  }
  function closeFilters() {
    const p = page(); if (p) p.classList.remove('filters-open');
    const f = $('browseFilters'); if (f) f.classList.remove('open');
    const b = $('browseFilterBackdrop'); if (b) b.classList.remove('open');
  }

  function rerender() { renderFilterPanel(); renderResults(); }

  A['open-browse'] = () => openBrowse();
  A['browse-open-cat'] = (el) => openCat(el.dataset.bcat);
  A['browse-back'] = () => { closeFilters(); showTiles(); syncUrl(); };
  A['browse-more'] = () => { budget = BUDGET; $('browseMore').hidden = true; $('browseEmpty').hidden = true; grow(); };
  A['browse-open-filters'] = () => openFilters();
  A['browse-close-filters'] = () => closeFilters();
  A['browse-toggle'] = (el) => {
    const set = bf[KIND_SET[el.dataset.kind]]; if (!set) return;
    const v = el.dataset.val;
    if (set.has(v)) set.delete(v); else set.add(v);
    rerender();
  };
  // One tap filters to a category; tapping it again shows everything.
  A['browse-kind'] = (el) => {
    bf.kind = bf.kind === el.dataset.val ? null : el.dataset.val;
    rerender(); syncUrl();
  };
  A['browse-chip-x'] = (el) => {
    const k = el.dataset.kind, v = el.dataset.val;
    if (k === 'price') { bf.min = null; bf.max = null; $('browseMin').value = ''; $('browseMax').value = ''; }
    else if (k === 'brand') bf.brand = null;
    else if (k === 'loft') bf.loft = null;
    else if (KIND_SET[k]) bf[KIND_SET[k]].delete(v);
    rerender();
  };
  A['browse-clear-all'] = () => {
    const keep = { cat: bf.cat, q: bf.q, kind: bf.kind, sort: bf.sort };
    bf = Object.assign(blank(keep.cat, keep.q, keep.kind), { sort: keep.sort });
    $('browseMin').value = ''; $('browseMax').value = '';
    rerender();
  };

  // Leaving for the home feed closes this page: Home tab, a home category
  // pick (Shop menu / pills), or a search applied to the home grid.
  function wrapClose(name) {
    const orig = A[name];
    if (typeof orig !== 'function') return;
    A[name] = function () { closeBrowse(); return orig.apply(this, arguments); };
  }

  function wire() {
    renderTiles();
    wrapClose('bn-home');
    wrapClose('filter-cat');
    wrapClose('shop-pick');
    // Activity, Profile and Sell open over the app and, when closed, hand the
    // tab bar back to Home. Close Browse first so what is on screen after
    // they close matches the highlighted tab.
    wrapClose('open-activity');
    wrapClose('open-profile-self');
    wrapClose('handle-sell');
    const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 ? n : null; };
    let t = 0;
    const onPrice = () => { clearTimeout(t); t = setTimeout(() => { bf.min = num($('browseMin').value); bf.max = num($('browseMax').value); renderResults(); }, 350); };
    $('browseMin').addEventListener('input', onPrice);
    $('browseMax').addEventListener('input', onPrice);
    $('browseBrand').addEventListener('change', (e) => { bf.brand = e.target.value || null; renderResults(); });
    $('browseLoft').addEventListener('change', (e) => { bf.loft = e.target.value || null; renderResults(); });
    $('browseSort').addEventListener('change', (e) => { bf.sort = e.target.value; renderResults(); });
    $('browseSearchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const q = String($('browseSearchInput').value || '').trim();
      if (!q) return;
      $('browseSearchInput').blur();
      openCat('all', q);
    });
    // Next page as the results end comes into reach (scroller-rooted, so the
    // 700px lookahead is real).
    if ('IntersectionObserver' in window) {
      new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) grow(); },
        { root: $('browseScroll'), rootMargin: '700px 0px' }).observe($('browseSentinel'));
    }
    if (window.TBGridWindow) window.TBGridWindow.attach($('browseGrid'), $('browseScroll'));
    // A search applied to the home grid from the search overlay while this
    // page is open: show the home grid it was applied to.
    const so = $('searchOverlay');
    if (so && 'MutationObserver' in window) {
      let q0 = null, c0 = null, wasOpen = false;
      new MutationObserver(() => {
        const open = so.classList.contains('open');
        const f = window.__filter || {};
        const fq = f.q || null;
        if (open && !wasOpen) { q0 = fq; c0 = f.cat; }
        // A search that opened its results here leaves the home filter alone.
        if (!open && wasOpen && isOpen() && (fq !== q0 || f.cat !== c0)) closeBrowse();
        wasOpen = open;
      }).observe(so, { attributes: true, attributeFilter: ['class'] });
    }
    // The listing feed re-loads (sign-in, refresh): refresh open results.
    window.addEventListener('teebox-listings-loaded', () => { if (isOpen() && !$('browseResults').hidden) rerender(); });
    // Back / Forward across a Browse entry.
    window.addEventListener('popstate', () => {
      const u = new URLSearchParams(location.search);
      if (u.get('view') !== 'browse') { if (isOpen()) closeBrowse(true); return; }
      applyUrl(u);
    });
    // Opened directly at ?view=browse[&cat=…|&q=…].
    const u0 = new URLSearchParams(location.search);
    if (u0.get('view') === 'browse') {
      try { history.replaceState(Object.assign({}, history.state || {}, { [BROWSE_STATE]: 1 }), '', location.href); } catch (_e) {}
      applyUrl(u0);
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $('browseFilters').classList.contains('open')) closeFilters();
    });
  }

  // Show what a ?view=browse URL names, without adding history.
  function applyUrl(u) {
    const cat = catKey(u.get('cat')); const q = (u.get('q') || '').trim();
    const p = page(); if (!p) return;
    if (!isOpen()) {
      try { window.__closeShopMenu && window.__closeShopMenu(); } catch (_e) {}
      p.classList.add('open');
      p.setAttribute('aria-hidden', 'false');
      document.body.classList.add('browse-open');
      showTiles();
    }
    setNavActive();
    const kind = u.get('type') || null;
    if (q) { if (bf.q !== q || (bf.kind || null) !== kind || $('browseResults').hidden) openCat('all', q, kind); }
    else if (cat && (LABEL[cat] || cat === 'all')) { if (bf.cat !== cat || bf.q || $('browseResults').hidden) openCat(cat, null); }
    else if (!$('browseResults').hidden) { closeFilters(); showTiles(); }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();

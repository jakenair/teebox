// js/grid-window.js — keeps long listing grids light (2026-12-08).
//
// The feed appends cards page by page as you scroll (growFeed in the app
// script), so after a long scroll every card ever shown is still in the DOM,
// ~25 nodes each. With 1,200+ listings that is 30,000+ live nodes, and a CSS
// grid lays out every item whenever anything in it changes.
//
// This caps the live grid: whole rows that are more than WINDOW_PX above or
// below the visible area are taken out of the grid and replaced by one
// spacer at that end, sized to exactly the height they took. They come back,
// row by row, before they reach the screen. Nothing is re-rendered: the card
// elements themselves are kept (detached) and put back, so images, hearts and
// seller pills come back as they were, and clicks need no re-wiring (they are
// delegated on data-action).
//
//   • Rows are removed in whole multiples of the column count, so every card
//     keeps its column.
//   • New cards appended by the feed while rows are stashed below are stashed
//     with them (they belong after those rows).
//   • A re-render of the grid (filters, category, reload) clears the stash.
//   • A width change puts everything back and starts over.
//
// Used by the home grid (#productGrid) and the Browse results grid. Grids
// with fewer than MIN_CARDS cards are left alone.
(function () {
  'use strict';
  if (!('MutationObserver' in window)) return;
  const WINDOW_PX = 1600; // rows within ~2 phone screens either side stay
  const HYST = 500;       // extra distance before a row is taken out
  const MIN_CARDS = 72;
  const isCard = (n) => n && n.nodeType === 1 && n.classList.contains('product-card');
  const windows = [];

  function makeWindow(grid, root) {
    const mkSpacer = (k) => {
      const d = document.createElement('div');
      d.className = 'tbw-spacer'; d.dataset.tbw = k; d.setAttribute('aria-hidden', 'true');
      d.style.cssText = 'grid-column:1/-1;height:0;display:none;pointer-events:none;overflow-anchor:none;';
      return d;
    };
    const top = mkSpacer('top'), bot = mkSpacer('bottom');
    let topStack = [], botStack = []; // last element = the row nearest the screen
    let topH = 0, botH = 0, cols = 0, gap = 0, lastRowH = 0, width = 0;
    let selfMut = false, queued = false;

    const liveCards = () => Array.from(grid.children).filter(isCard);
    const stashed = () => topStack.reduce((a, g) => a + g.cards.length, 0) + botStack.reduce((a, g) => a + g.cards.length, 0);
    function measureCols() {
      const cs = getComputedStyle(grid);
      cols = Math.max(1, cs.gridTemplateColumns.split(' ').filter(Boolean).length);
      gap = parseFloat(cs.rowGap) || 0;
      width = grid.clientWidth;
    }
    function setSpacer(sp, h) {
      if (h > 0) { sp.style.display = ''; sp.style.height = Math.max(0, h - gap) + 'px'; }
      else { sp.style.display = 'none'; sp.style.height = '0'; }
    }
    function rowBox(row) {
      let t = Infinity, b = -Infinity;
      row.forEach((c) => { const r = c.getBoundingClientRect(); if (r.top < t) t = r.top; if (r.bottom > b) b = r.bottom; });
      return { top: t, bottom: b, h: b - t + gap };
    }
    // Thumbnails still waiting on the lazy loader when their row was stashed
    // were dropped by it (it skips detached images): hand them back.
    function rescanThumbs(cards) {
      let any = false;
      cards.forEach((c) => c.querySelectorAll('img.thumb-deferred[data-thumb-seen]').forEach((i) => { i.removeAttribute('data-thumb-seen'); any = true; }));
      if (any) { try { window.__thumbLoader && window.__thumbLoader.scan(); } catch (_e) {} }
    }
    function self(fn) { selfMut = true; try { fn(); } finally { mo.takeRecords(); selfMut = false; } }

    // A card's entry animation (cardIn, with a stagger delay) restarts every
    // time the element is re-inserted; it has played once already, so pin it
    // off before the card leaves the grid.
    const park = (c) => { c.style.animation = 'none'; c.remove(); };
    function trimTop(row, box) {
      if (top.parentNode !== grid || grid.firstChild !== top) grid.insertBefore(top, grid.firstChild);
      row.forEach(park);
      topStack.push({ cards: row, h: box.h }); topH += box.h; lastRowH = box.h;
      setSpacer(top, topH);
    }
    function restoreTop() {
      const g = topStack.pop(); topH -= g.h;
      const ref = top.nextSibling;
      g.cards.forEach((c) => grid.insertBefore(c, ref));
      setSpacer(top, topH);
      rescanThumbs(g.cards);
    }
    function trimBot(row, box) {
      if (bot.parentNode !== grid || grid.lastChild !== bot) grid.appendChild(bot);
      row.forEach(park);
      botStack.push({ cards: row, h: box.h }); botH += box.h; lastRowH = box.h;
      setSpacer(bot, botH);
    }
    function restoreBot() {
      const g = botStack.pop(); botH -= g.h;
      g.cards.forEach((c) => grid.insertBefore(c, bot));
      setSpacer(bot, botH);
      rescanThumbs(g.cards);
    }
    function restoreAll() {
      self(() => { while (topStack.length) restoreTop(); while (botStack.length) restoreBot(); });
    }
    function reset() { topStack = []; botStack = []; topH = 0; botH = 0; setSpacer(top, 0); setSpacer(bot, 0); }

    function update() {
      queued = false;
      if (!grid.isConnected || !grid.getClientRects().length) return; // hidden page
      if (!cols || grid.clientWidth !== width) {
        if (cols && (topStack.length || botStack.length)) restoreAll();
        measureCols();
      }
      const live = liveCards();
      if (live.length + stashed() < MIN_CARDS && !topStack.length && !botStack.length) return;
      const rr = root ? root.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const bandTop = rr.top - WINDOW_PX, bandBot = rr.bottom + WINDOW_PX;
      self(() => {
        // Bring back rows whose spacer edge has come into the band.
        while (topStack.length && top.getBoundingClientRect().bottom > bandTop) restoreTop();
        while (botStack.length && bot.getBoundingClientRect().top < bandBot) restoreBot();
        // Take out whole rows well outside it, keeping at least 2 rows live.
        for (;;) {
          const l = liveCards(); if (l.length <= cols * 2) break;
          const row = l.slice(0, cols); const box = rowBox(row);
          if (box.bottom >= bandTop - HYST) break;
          trimTop(row, box);
        }
        for (;;) {
          const l = liveCards(); if (l.length <= cols * 2) break;
          const row = l.slice(Math.floor((l.length - 1) / cols) * cols); const box = rowBox(row);
          if (box.top <= bandBot + HYST) break;
          trimBot(row, box);
        }
      });
    }
    function schedule() { if (!queued) { queued = true; requestAnimationFrame(update); } }

    // Cards appended by the feed land after the bottom spacer. With nothing
    // stashed below, the spacer just moves back to the end; otherwise the new
    // cards join the stash, after everything already in it.
    function adoptAppended() {
      if (bot.parentNode !== grid) return;
      const after = []; for (let n = bot.nextSibling; n; n = n.nextSibling) if (isCard(n)) after.push(n);
      if (!after.length) return;
      self(() => {
        if (!botStack.length) { grid.appendChild(bot); return; }
        const far = botStack[0];
        while (far.cards.length < cols && after.length) far.cards.push(after.shift());
        far.cards.forEach((c) => c.remove());
        const rowH = lastRowH || far.h || 300;
        const rows = [];
        while (after.length) rows.push(after.splice(0, cols));
        rows.forEach((row) => { row.forEach((c) => c.remove()); botStack.unshift({ cards: row, h: rowH }); botH += rowH; });
        setSpacer(bot, botH);
      });
    }

    const mo = new MutationObserver((muts) => {
      if (selfMut) return;
      let removedSpacer = false;
      for (const m of muts) m.removedNodes.forEach((n) => { if (n === top || n === bot) removedSpacer = true; });
      if (removedSpacer || (top.parentNode !== grid && topStack.length) || (bot.parentNode !== grid && botStack.length)) {
        // The grid was re-rendered: the stashed rows belong to the old list.
        if (top.parentNode === grid) top.remove();
        if (bot.parentNode === grid) bot.remove();
        reset();
      } else {
        adoptAppended();
      }
      schedule();
    });
    mo.observe(grid, { childList: true });
    (root || window).addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    schedule();
    return {
      grid,
      refillAll: restoreAll,
      stats: () => ({ id: grid.id, live: liveCards().length, stashed: stashed(), cols, topPx: Math.round(topH), bottomPx: Math.round(botH) }),
    };
  }

  function attach(grid, root) {
    if (!grid || grid.__tbwAttached) return;
    grid.__tbwAttached = true;
    windows.push(makeWindow(grid, root || null));
  }

  window.TBGridWindow = {
    attach,
    // Put every stashed card back (e.g. before code that walks all cards).
    refillAll() { windows.forEach((w) => w.refillAll()); },
    stats() { return windows.map((w) => w.stats()); },
  };

  // #app-scroll is the one page scroller (r171).
  const home = document.getElementById('productGrid');
  if (home) attach(home, document.getElementById('app-scroll'));
})();

// js/grid-window.js — keeps long listing grids light (2026-12-08).
//
// The feed appends cards page by page as you scroll (growFeed in the app
// script), so after a long scroll every card ever shown is still in the DOM,
// ~25 nodes each. With 1,200+ listings that is 30,000+ live nodes, and a CSS
// grid lays out every item whenever anything in it changes.
//
// This caps the live grid to a window of rows around the screen. Rows above
// and below it are taken out and replaced by one spacer at each end, sized to
// exactly the rows they stand for. Nothing is re-rendered: the card elements
// themselves are kept (detached) and put back, so images, hearts and seller
// pills come back as they were, and clicks need no re-wiring (they are
// delegated on data-action).
//
// 2026-12-08 (scroll smoothness): the window moves in CHUNKS of rows and is
// worked out from arithmetic, not from measuring rows:
//   • Every card in a grid row has the same height (fixed photo box, one-line
//     title), so one row height, measured once per width, places every row.
//   • Each frame does all its reads first (two rects), then only writes; the
//     old version measured row after row between DOM moves, which forced a
//     fresh grid layout per row on every scroll frame.
//   • The window only changes when the screen nears its edge, and then by a
//     whole chunk, so most scroll frames do no DOM work at all.
//   • Rows are moved in whole multiples of the column count, so every card
//     keeps its column.
//   • A re-render of the grid (filters, category, reload) starts over.
//   • A width change puts everything back and starts over.
//
// Used by the home grid (#productGrid) and the Browse results grid. Grids
// with fewer than MIN_CARDS cards are left alone.
(function () {
  'use strict';
  if (!('MutationObserver' in window)) return;
  const CHUNK_ROWS = 8;    // the window grows/shrinks by this many rows
  const OVERSCAN_PX = 1400; // keep at least this much live above and below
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
    let all = [];          // every card, in order (live or stashed)
    let start = 0, end = 0; // live cards are all[start .. end)
    let engaged = false, cols = 0, gap = 0, rowH = 0, offset = 0, width = 0;
    let selfMut = false, queued = false;

    const liveCards = () => Array.from(grid.children).filter(isCard);
    function self(fn) { selfMut = true; try { fn(); } finally { mo.takeRecords(); selfMut = false; } }
    function setSpacer(sp, rows) {
      const h = rows * rowH - gap;
      if (rows > 0 && h > 0) { sp.style.display = ''; sp.style.height = h + 'px'; }
      else { sp.style.display = 'none'; sp.style.height = '0'; }
    }
    // Thumbnails still waiting on the lazy loader when their row was stashed
    // were dropped by it (it skips detached images): hand them back.
    function rescanThumbs(cards) {
      let any = false;
      cards.forEach((c) => c.querySelectorAll('img.thumb-deferred[data-thumb-seen]').forEach((i) => { i.removeAttribute('data-thumb-seen'); any = true; }));
      if (any) { try { window.__thumbLoader && window.__thumbLoader.scan(); } catch (_e) {} }
    }
    // A card's entry animation (cardIn, with a stagger delay) restarts every
    // time the element is re-inserted; it has played once already, so pin it
    // off before the card leaves the grid.
    const park = (c) => { c.style.animation = 'none'; c.remove(); };

    // Put every card back and stop windowing (re-measured on the next frame).
    function disengage() {
      if (!engaged) return;
      self(() => {
        const frag = document.createDocumentFragment();
        all.slice(0, start).forEach((c) => frag.appendChild(c));
        if (top.parentNode === grid) grid.insertBefore(frag, top); else grid.insertBefore(frag, grid.firstChild);
        const tail = document.createDocumentFragment();
        all.slice(end).forEach((c) => tail.appendChild(c));
        if (bot.parentNode === grid) grid.insertBefore(tail, bot); else grid.appendChild(tail);
        if (top.parentNode === grid) top.remove();
        if (bot.parentNode === grid) bot.remove();
      });
      rescanThumbs(all);
      engaged = false; all = []; start = 0; end = 0; cols = 0;
    }
    function forget() { // the grid was re-rendered: stashed cards are stale
      if (top.parentNode === grid) top.remove();
      if (bot.parentNode === grid) bot.remove();
      engaged = false; all = []; start = 0; end = 0; cols = 0;
    }

    // Reads only. Returns false when the grid can't be windowed right now.
    function measure() {
      const live = liveCards();
      if (live.length < Math.max(MIN_CARDS, 3)) return false;
      const cs = getComputedStyle(grid);
      cols = Math.max(1, cs.gridTemplateColumns.split(' ').filter(Boolean).length);
      gap = parseFloat(cs.rowGap) || 0;
      width = grid.clientWidth;
      if (live.length < cols * 3) return false;
      const g = grid.getBoundingClientRect();
      const r0 = live[0].getBoundingClientRect(), r1 = live[cols].getBoundingClientRect();
      rowH = r1.top - r0.top;
      offset = r0.top - g.top; // anything before the first card (e.g. a callout)
      if (!(rowH > 20)) return false;
      all = live; start = 0; end = live.length;
      return true;
    }

    function update() {
      queued = false;
      if (!grid.isConnected || !grid.getClientRects().length) return; // hidden page
      if (engaged && grid.clientWidth !== width) disengage();
      if (!engaged) {
        if (!measure()) return;
        engaged = true;
        self(() => { grid.insertBefore(top, all[0]); grid.appendChild(bot); });
        setSpacer(top, 0); setSpacer(bot, 0);
      }
      // ── reads ──
      const rr = root ? root.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const g = grid.getBoundingClientRect();
      const y0 = rr.top - g.top - offset, y1 = rr.bottom - g.top - offset; // screen, in grid rows' space
      const rows = Math.ceil(all.length / cols);
      const liveR0 = start / cols, liveR1 = Math.ceil(end / cols);
      const needR0 = Math.max(0, Math.floor((y0 - OVERSCAN_PX) / rowH));
      const needR1 = Math.min(rows, Math.ceil((y1 + OVERSCAN_PX) / rowH));
      // Inside the live window with margin to spare: nothing to do.
      // (Up to 3 chunks of extra rows on either side are tolerated.)
      if (needR0 >= liveR0 && needR1 <= liveR1 &&
          needR0 - liveR0 < CHUNK_ROWS * 3 && liveR1 - needR1 < CHUNK_ROWS * 3) return;
      // New window, snapped to whole chunks so it changes rarely.
      const r0 = Math.max(0, Math.floor(needR0 / CHUNK_ROWS) * CHUNK_ROWS - CHUNK_ROWS);
      const r1 = Math.min(rows, Math.ceil(needR1 / CHUNK_ROWS) * CHUNK_ROWS + CHUNK_ROWS);
      const s2 = r0 * cols, e2 = Math.min(all.length, r1 * cols);
      if (s2 === start && e2 === end) return;
      // ── writes ──
      const back = [];
      self(() => {
        // Leaving cards.
        for (let i = start; i < Math.min(end, s2); i++) park(all[i]);
        for (let i = Math.max(start, e2); i < end; i++) park(all[i]);
        // Arriving cards, in order, at the right edge.
        if (s2 < start) {
          const f = document.createDocumentFragment();
          for (let i = s2; i < Math.min(start, e2); i++) { f.appendChild(all[i]); back.push(all[i]); }
          grid.insertBefore(f, top.nextSibling);
        }
        if (e2 > end) {
          const f = document.createDocumentFragment();
          for (let i = Math.max(end, s2); i < e2; i++) { f.appendChild(all[i]); back.push(all[i]); }
          grid.insertBefore(f, bot);
        }
        // A jump past the whole old window: nothing overlapped.
        if (s2 >= end || e2 <= start) {
          const f = document.createDocumentFragment();
          for (let i = s2; i < e2; i++) if (!all[i].isConnected) { f.appendChild(all[i]); back.push(all[i]); }
          if (f.childNodes.length) grid.insertBefore(f, bot);
        }
        start = s2; end = e2;
        setSpacer(top, start / cols);
        setSpacer(bot, rows - Math.ceil(end / cols));
      });
      if (back.length) rescanThumbs(back);
    }
    function schedule() { if (!queued) { queued = true; requestAnimationFrame(update); } }

    // Cards appended by the feed land after the bottom spacer: they join the
    // list; if the window doesn't reach the end yet, they wait stashed.
    function adoptAppended() {
      const after = []; for (let n = bot.nextSibling; n; n = n.nextSibling) if (isCard(n)) after.push(n);
      if (!after.length) return;
      const atEnd = end === all.length;
      self(() => {
        all.push(...after);
        if (atEnd) { end = all.length; grid.appendChild(bot); }
        else after.forEach((c) => c.remove());
        setSpacer(bot, Math.ceil(all.length / cols) - Math.ceil(end / cols));
      });
    }

    const mo = new MutationObserver((muts) => {
      if (selfMut) return;
      if (engaged) {
        let removedSpacer = false;
        for (const m of muts) m.removedNodes.forEach((n) => { if (n === top || n === bot) removedSpacer = true; });
        if (removedSpacer || top.parentNode !== grid || bot.parentNode !== grid) forget();
        else adoptAppended();
      }
      schedule();
    });
    mo.observe(grid, { childList: true });
    (root || window).addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    schedule();
    return {
      grid,
      refillAll: disengage,
      stats: () => {
        const live = liveCards().length;
        return { id: grid.id, live, stashed: engaged ? all.length - live : 0, cols, topPx: engaged ? Math.round(Math.max(0, (start / cols) * rowH)) : 0, bottomPx: engaged ? Math.round(Math.max(0, (Math.ceil(all.length / cols) - Math.ceil(end / cols)) * rowH)) : 0 };
      },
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

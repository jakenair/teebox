// My Shop "Run a Sale" bulk price-lowering modal (2026-12-30).
// Loaded after app-main.js and reuses its globals (SHOP_DATA, shopLoadAllListings,
// renderShopStats, renderShopTables, showToast, escapeHtml, CATEGORY_LABEL).
(function () {
  'use strict';

  var PRICE_FLOOR = 5;
  var MAX_PERCENT_OFF = 90;
  var ALERT_THRESHOLD_FRAC = 0.05; // matches onListingPriceUpdate (5%+)
  var PREVIEW_ROW_LIMIT = 30;

  var el = function (id) { return document.getElementById(id); };
  var esc = function (v) {
    if (window.escapeHtml) return window.escapeHtml(String(v == null ? '' : v));
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; });
  };
  var fmtMoney = function (n) {
    var num = Number(n);
    if (!Number.isFinite(num)) return '$0';
    var hasCents = Math.round(num * 100) % 100 !== 0;
    return '$' + num.toLocaleString(undefined, hasCents ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : {});
  };
  var catLabel = function (cat) {
    if (!cat) return 'Other';
    if (typeof window.CATEGORY_LABEL === 'function') {
      var lbl = window.CATEGORY_LABEL(cat);
      if (lbl) return lbl;
    }
    return String(cat).charAt(0).toUpperCase() + String(cat).slice(1);
  };

  function toMillis(v) {
    if (!v) return 0;
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (v instanceof Date) return v.getTime();
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  }

  function isInCheckout(l, nowMs) {
    if (!l) return false;
    var held = l.status === 'pending' || Number(l.quantityReserved || 0) > 0 || !!l.pendingPaymentIntentId;
    if (!held) return false;
    var until = toMillis(l.pendingUntil);
    return until === 0 || until > nowMs;
  }

  function isEligibleActive(l, nowMs) {
    if (!l) return false;
    var status = l.status || 'active';
    if (status !== 'active') return false;
    var expMs = toMillis(l.expiresAt);
    if (expMs > 0 && expMs <= nowMs) return false;
    if (isInCheckout(l, nowMs)) return false;
    var qty = Math.max(1, Number(l.quantity || 1));
    var sold = Math.max(0, Number(l.quantitySold || 0));
    if (sold >= qty) return false;
    var ask = Number(l.ask);
    if (!Number.isFinite(ask) || ask <= 0) return false;
    return true;
  }

  function applyRounding(raw, oldAsk, rounding) {
    if (rounding === '99') {
      var cand = Math.round((Math.floor(raw) + 0.99) * 100) / 100;
      if (cand >= oldAsk) cand = Math.round((Math.floor(raw) - 0.01) * 100) / 100;
      return cand;
    }
    return Math.round(raw);
  }

  function computeLowered(oldAsk, discountType, discountValue, rounding) {
    var cur = Number(oldAsk);
    if (!Number.isFinite(cur) || cur <= PRICE_FLOOR) {
      return { skipped: true, reason: 'at_or_below_floor', oldAsk: cur };
    }
    var raw = discountType === 'percent'
      ? cur * (1 - discountValue / 100)
      : cur - discountValue;
    var rounded = applyRounding(raw, cur, rounding);
    var floored = rounded < PRICE_FLOOR;
    var newAsk = floored ? PRICE_FLOOR : rounded;
    if (!Number.isFinite(newAsk) || newAsk < PRICE_FLOOR || newAsk >= cur) {
      return { skipped: true, reason: 'no_decrease', oldAsk: cur };
    }
    var dropFrac = (cur - newAsk) / cur;
    return {
      skipped: false,
      oldAsk: cur,
      newAsk: newAsk,
      dropPct: Math.round(dropFrac * 1000) / 10,
      floored: floored,
      triggersAlert: dropFrac >= ALERT_THRESHOLD_FRAC
    };
  }

  var state = {
    step: 'config', // 'config' | 'preview'
    scope: 'all', // 'all' | 'selected'
    category: 'all',
    selectedIds: new Set(),
    discountType: 'percent', // 'percent' | 'amount'
    discountValue: 10,
    rounding: 'whole', // 'whole' | '99'
    activeListings: [],
    ineligibleCount: 0,
    shopifyCount: 0,
    busy: false
  };

  function getTargetListings() {
    if (state.scope === 'all') return state.activeListings;
    return state.activeListings.filter(function (l) { return state.selectedIds.has(String(l.id)); });
  }

  function getFilteredList() {
    if (state.category === 'all') return state.activeListings;
    return state.activeListings.filter(function (l) { return (l.cat || 'other') === state.category; });
  }

  function validateDiscount() {
    var v = Number(state.discountValue);
    if (!Number.isFinite(v) || v <= 0) return 'Enter a discount greater than zero.';
    if (state.discountType === 'percent' && v > MAX_PERCENT_OFF) {
      return 'Percentage off cannot exceed ' + MAX_PERCENT_OFF + '%.';
    }
    if (state.discountType === 'amount' && v >= 1000000) {
      return 'Enter a smaller dollar amount.';
    }
    return null;
  }

  function buildPlan() {
    var targets = getTargetListings();
    var discountErr = validateDiscount();
    if (discountErr) {
      return { error: discountErr, affected: [], skippedFloor: 0, skippedNoDrop: 0, flooredCount: 0, alertCount: 0 };
    }
    var affected = [];
    var skippedFloor = 0;
    var skippedNoDrop = 0;
    var flooredCount = 0;
    var alertCount = 0;

    for (var i = 0; i < targets.length; i++) {
      var l = targets[i];
      var c = computeLowered(l.ask, state.discountType, Number(state.discountValue), state.rounding);
      if (c.skipped) {
        if (c.reason === 'at_or_below_floor') skippedFloor++;
        else skippedNoDrop++;
        continue;
      }
      if (c.floored) flooredCount++;
      if (c.triggersAlert) alertCount++;
      affected.push({ listing: l, calc: c });
    }
    return {
      error: null,
      affected: affected,
      skippedFloor: skippedFloor,
      skippedNoDrop: skippedNoDrop,
      flooredCount: flooredCount,
      alertCount: alertCount
    };
  }

  function render() {
    var body = el('runSaleBody');
    if (!body) return;
    if (state.step === 'preview') {
      renderPreview(body);
    } else {
      renderConfig(body);
    }
  }

  function renderConfig(body) {
    var plan = buildPlan();
    var cats = [];
    var catSet = {};
    for (var i = 0; i < state.activeListings.length; i++) {
      var c = state.activeListings[i].cat || 'other';
      if (!catSet[c]) { catSet[c] = true; cats.push(c); }
    }
    cats.sort();

    var pills = state.discountType === 'percent'
      ? [5, 10, 15, 20].map(function (n) {
          var act = Number(state.discountValue) === n ? ' active' : '';
          return '<button type="button" class="sale-pill' + act + '" data-sale-pill="' + n + '">' + n + '%</button>';
        }).join('')
      : [5, 10, 25, 50].map(function (n) {
          var act = Number(state.discountValue) === n ? ' active' : '';
          return '<button type="button" class="sale-pill' + act + '" data-sale-pill="' + n + '">$' + n + '</button>';
        }).join('');

    var selectorHtml = '';
    if (state.scope === 'selected') {
      var filtered = getFilteredList();
      var catOptions = '<option value="all">All categories (' + state.activeListings.length + ')</option>' +
        cats.map(function (cat) {
          var count = state.activeListings.filter(function (l) { return (l.cat || 'other') === cat; }).length;
          var sel = state.category === cat ? ' selected' : '';
          return '<option value="' + esc(cat) + '"' + sel + '>' + esc(catLabel(cat)) + ' (' + count + ')</option>';
        }).join('');

      var rows = filtered.map(function (l) {
        var id = String(l.id);
        var checked = state.selectedIds.has(id) ? ' checked' : '';
        return '<label class="sale-item-row">' +
          '<input type="checkbox" data-sale-item="' + esc(id) + '"' + checked + ' />' +
          '<span class="sale-item-info">' +
            '<span class="sale-item-title">' + esc(l.title || 'Untitled listing') + '</span>' +
            '<span class="sale-item-meta">' + esc(catLabel(l.cat)) + '</span>' +
          '</span>' +
          '<span class="sale-item-price">' + esc(fmtMoney(l.ask)) + '</span>' +
        '</label>';
      }).join('');

      selectorHtml =
        '<div class="sale-picker">' +
          '<div class="sale-picker-bar">' +
            '<select class="sale-cat-select" id="saleCatFilter" aria-label="Filter listings by category">' + catOptions + '</select>' +
            '<div class="sale-picker-actions">' +
              '<button type="button" class="sale-link-btn" data-sale-action="select-shown">Select all</button>' +
              '<button type="button" class="sale-link-btn" data-sale-action="clear-selection">Clear</button>' +
              '<span class="sale-selected-badge">' + state.selectedIds.size + ' selected</span>' +
            '</div>' +
          '</div>' +
          '<div class="sale-item-list">' + (rows || '<div class="sale-empty">No active listings in this category.</div>') + '</div>' +
        '</div>';
    }

    var summaryText = '';
    if (plan.error) {
      summaryText = '<span class="sale-err">' + esc(plan.error) + '</span>';
    } else if (state.scope === 'selected' && state.selectedIds.size === 0) {
      summaryText = 'Select at least one listing to preview your sale.';
    } else if (plan.affected.length === 0) {
      summaryText = 'No selected listings would drop in price with this discount (minimum price is $' + PRICE_FLOOR + ').';
    } else {
      var n = plan.affected.length;
      summaryText = '<strong>' + n + ' listing' + (n === 1 ? '' : 's') + '</strong> will be lowered' +
        (plan.alertCount > 0 ? ' &middot; <strong>' + plan.alertCount + '</strong> qualify for 5%+ buyer price-drop alerts' : '');
    }

    var canPreview = !plan.error && plan.affected.length > 0 && !state.busy;
    var skippedNote = state.ineligibleCount > 0
      ? '<div class="sale-footnote">Sold, pending checkout, removed, hidden, and expired listings (' + state.ineligibleCount + ') are automatically skipped.</div>'
      : '';
    var shopifyNote = state.shopifyCount > 0
      ? '<div class="sale-footnote">Note: ' + state.shopifyCount + ' listing' + (state.shopifyCount === 1 ? '' : 's') + ' synced from Shopify follow Shopify pricing and will be skipped if still linked.</div>'
      : '';

    body.innerHTML =
      '<div class="sale-section">' +
        '<div class="sale-label">Which listings to discount</div>' +
        '<div class="sale-seg" role="tablist" aria-label="Sale scope">' +
          '<button type="button" class="sale-seg-btn' + (state.scope === 'all' ? ' active' : '') + '" data-sale-scope="all">All active listings (' + state.activeListings.length + ')</button>' +
          '<button type="button" class="sale-seg-btn' + (state.scope === 'selected' ? ' active' : '') + '" data-sale-scope="selected">Selected listings</button>' +
        '</div>' +
        selectorHtml +
      '</div>' +

      '<div class="sale-section">' +
        '<div class="sale-label">Discount amount</div>' +
        '<div class="sale-seg" role="tablist" aria-label="Discount type">' +
          '<button type="button" class="sale-seg-btn' + (state.discountType === 'percent' ? ' active' : '') + '" data-sale-type="percent">Percent off (%)</button>' +
          '<button type="button" class="sale-seg-btn' + (state.discountType === 'amount' ? ' active' : '') + '" data-sale-type="amount">Dollar amount ($ off)</button>' +
        '</div>' +
        '<div class="sale-pills">' + pills + '</div>' +
        '<div class="sale-custom-row">' +
          '<label for="saleCustomInput" class="sale-custom-label">' + (state.discountType === 'percent' ? 'Custom % off' : 'Custom $ off') + '</label>' +
          '<div class="sale-input-wrap">' +
            (state.discountType === 'amount' ? '<span class="sale-input-affix">$</span>' : '') +
            '<input id="saleCustomInput" type="number" inputmode="decimal" min="1" ' +
              (state.discountType === 'percent' ? 'max="' + MAX_PERCENT_OFF + '" step="1"' : 'step="1"') +
              ' value="' + esc(state.discountValue) + '" />' +
            (state.discountType === 'percent' ? '<span class="sale-input-affix">%</span>' : '') +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="sale-section">' +
        '<div class="sale-label">Price rounding</div>' +
        '<div class="sale-pills">' +
          '<button type="button" class="sale-pill' + (state.rounding === 'whole' ? ' active' : '') + '" data-sale-round="whole">Nearest whole dollar</button>' +
          '<button type="button" class="sale-pill' + (state.rounding === '99' ? ' active' : '') + '" data-sale-round="99">End in .99</button>' +
        '</div>' +
        '<div class="sale-footnote">Minimum listing price is $' + PRICE_FLOOR + '. Prices only go down.</div>' +
        skippedNote +
        shopifyNote +
      '</div>' +

      '<div class="sale-summary-strip">' + summaryText + '</div>' +
      '<div class="profile-actions">' +
        '<button type="button" class="btn-full ghost" data-sale-action="close">Cancel</button>' +
        '<button type="button" class="btn-full sale-primary-btn" data-sale-action="preview"' + (canPreview ? '' : ' disabled') + '>Preview sale &rarr;</button>' +
      '</div>';
  }

  function renderPreview(body) {
    var plan = buildPlan();
    var affected = plan.affected;
    var n = affected.length;
    var skippedTotal = plan.skippedFloor + plan.skippedNoDrop;
    var discountLabel = state.discountType === 'percent'
      ? Number(state.discountValue) + '% off'
      : fmtMoney(state.discountValue) + ' off';
    var roundLabel = state.rounding === '99' ? 'rounded to .99' : 'rounded to nearest whole dollar';

    var alertBox = plan.alertCount > 0
      ? '<div class="sale-alert-box">' +
          '<strong>Buyer price-drop alerts:</strong> Drops of <strong>5% or more</strong> automatically notify buyers watching those listings (' +
          plan.alertCount + ' of ' + n + ' listing' + (n === 1 ? '' : 's') + ' in this sale).' +
        '</div>'
      : '<div class="sale-alert-box subtle">' +
          '<strong>Buyer price-drop alerts:</strong> Watchlist emails trigger automatically on drops of 5% or more. None of these listings meet the 5% threshold.' +
        '</div>';

    var callouts = [];
    if (plan.flooredCount > 0) {
      callouts.push(plan.flooredCount + ' listing' + (plan.flooredCount === 1 ? '' : 's') + ' capped at the $' + PRICE_FLOOR + ' minimum price.');
    }
    if (skippedTotal > 0) {
      callouts.push(skippedTotal + ' listing' + (skippedTotal === 1 ? '' : 's') + ' skipped (already at $' + PRICE_FLOOR + ' or price wouldn’t drop).');
    }
    var calloutHtml = callouts.length
      ? '<div class="sale-footnote" style="margin-bottom:10px">' + esc(callouts.join(' ')) + '</div>'
      : '';

    var shown = affected.slice(0, PREVIEW_ROW_LIMIT);
    var rowsHtml = shown.map(function (entry) {
      var l = entry.listing;
      var c = entry.calc;
      var floorTag = c.floored ? ' <span class="sale-floor-tag">$' + PRICE_FLOOR + ' min</span>' : '';
      return '<tr>' +
        '<td class="sale-prev-title">' + esc(l.title || 'Untitled listing') + '</td>' +
        '<td class="sale-prev-prices">' +
          '<span class="sale-old-price">' + esc(fmtMoney(c.oldAsk)) + '</span> ' +
          '<span class="sale-arrow">&rarr;</span> ' +
          '<strong class="sale-new-price">' + esc(fmtMoney(c.newAsk)) + '</strong>' +
          floorTag +
        '</td>' +
        '<td class="sale-prev-drop">-' + esc(c.dropPct) + '%</td>' +
      '</tr>';
    }).join('');

    var moreHtml = affected.length > PREVIEW_ROW_LIMIT
      ? '<div class="sale-more-note">&hellip;and ' + (affected.length - PREVIEW_ROW_LIMIT) + ' more listing' + (affected.length - PREVIEW_ROW_LIMIT === 1 ? '' : 's') + '</div>'
      : '';

    body.innerHTML =
      '<div class="sale-preview-head">' +
        '<div class="sale-preview-count">Lower prices on <strong>' + n + ' listing' + (n === 1 ? '' : 's') + '</strong></div>' +
        '<div class="sale-preview-sub">' + esc(discountLabel) + ' &middot; ' + esc(roundLabel) + ' &middot; $' + PRICE_FLOOR + ' minimum</div>' +
      '</div>' +
      alertBox +
      calloutHtml +
      '<div class="sale-preview-wrap">' +
        '<table class="sale-preview-table">' +
          '<thead><tr><th>Listing</th><th>Old &rarr; New</th><th>Drop</th></tr></thead>' +
          '<tbody>' + rowsHtml + '</tbody>' +
        '</table>' +
        moreHtml +
      '</div>' +
      '<div class="profile-actions">' +
        '<button type="button" class="btn-full ghost" data-sale-action="back"' + (state.busy ? ' disabled' : '') + '>&larr; Back</button>' +
        '<button type="button" class="btn-full sale-primary-btn" id="runSaleConfirmBtn" data-sale-action="confirm"' + (state.busy || n === 0 ? ' disabled' : '') + '>' +
          (state.busy ? 'Updating prices…' : 'Lower prices on ' + n + ' listing' + (n === 1 ? '' : 's')) +
        '</button>' +
      '</div>';
  }

  function close() {
    var bd = el('runSaleBackdrop');
    if (bd) bd.classList.remove('open');
    state.busy = false;
  }

  async function open() {
    if (typeof window.requireAuth === 'function' && !window.requireAuth('to run a sale')) return;
    if (!window.SHOP_DATA) return;
    var bd = el('runSaleBackdrop');
    if (!bd) return;

    var pg = window.__shopPaging;
    if (pg && pg.hasMore && typeof window.shopLoadAllListings === 'function') {
      if (window.showToast) window.showToast('Loading all your listings…');
      try { await window.shopLoadAllListings(); } catch (_e) {}
    }

    var all = (window.SHOP_DATA && window.SHOP_DATA.listings) || [];
    var nowMs = Date.now();
    var active = [];
    var ineligible = 0;
    var shopify = 0;
    for (var i = 0; i < all.length; i++) {
      var l = all[i];
      if (isEligibleActive(l, nowMs)) {
        active.push(l);
        if (l.source === 'shopify') shopify++;
      } else {
        ineligible++;
      }
    }

    if (active.length === 0) {
      if (window.showToast) window.showToast('No active listings available to discount right now.');
      return;
    }

    state.step = 'config';
    state.scope = 'all';
    state.category = 'all';
    state.selectedIds = new Set();
    state.discountType = 'percent';
    state.discountValue = 10;
    state.rounding = 'whole';
    state.activeListings = active;
    state.ineligibleCount = ineligible;
    state.shopifyCount = shopify;
    state.busy = false;

    render();
    bd.classList.add('open');
  }

  async function confirmSale() {
    if (state.busy) return;
    var plan = buildPlan();
    if (plan.error || plan.affected.length === 0) return;

    state.busy = true;
    render();

    var payload = {
      scope: state.scope,
      discountType: state.discountType,
      discountValue: Number(state.discountValue),
      rounding: state.rounding
    };
    if (state.scope === 'selected') {
      payload.listingIds = Array.from(state.selectedIds);
    }

    try {
      var m = await import('https://www.gstatic.com/firebasejs/12.12.0/firebase-functions.js');
      var res = await m.httpsCallable(m.getFunctions(), 'bulkLowerListingPrices')(payload);
      var data = (res && res.data) || {};
      var updatedList = Array.isArray(data.updated) ? data.updated : [];

      if (window.SHOP_DATA && Array.isArray(window.SHOP_DATA.listings) && updatedList.length > 0) {
        var byId = {};
        for (var i = 0; i < updatedList.length; i++) byId[String(updatedList[i].id)] = updatedList[i];
        for (var j = 0; j < window.SHOP_DATA.listings.length; j++) {
          var row = window.SHOP_DATA.listings[j];
          var hit = byId[String(row.id)];
          if (hit) {
            row.ask = hit.newAsk;
            row.bid = Math.round(hit.newAsk * 0.9);
            row.requiresAuth = hit.newAsk >= 300;
            if (!row.requiresAuth && row.authReviewState && row.authReviewState !== 'rejected') {
              row.authReviewState = 'na';
            }
          }
        }
      }

      if (typeof window.renderShopStats === 'function') window.renderShopStats();
      if (typeof window.renderShopTables === 'function') window.renderShopTables();
      close();

      var count = Number(data.updatedCount || updatedList.length || 0);
      var alerts = Number(data.alertEligibleCount || 0);
      var skipped = Number(data.skippedCount || 0);
      if (count === 0) {
        if (window.showToast) window.showToast('No listings were updated. Eligible listings may have changed or hit the $' + PRICE_FLOOR + ' minimum.');
      } else {
        var msg = 'Lowered prices on ' + count + ' listing' + (count === 1 ? '' : 's') + '.';
        if (alerts > 0) msg += ' Watchers will be notified on 5%+ drops.';
        if (skipped > 0) msg += ' (' + skipped + ' skipped)';
        if (window.showToast) window.showToast(msg, 'success');
      }
    } catch (e) {
      console.error('bulkLowerListingPrices failed:', e);
      state.busy = false;
      render();
      var known = e && /functions\/(invalid-argument|permission-denied|failed-precondition|unauthenticated)/.test(e.code || '');
      if (window.showToast) {
        window.showToast(known && e.message ? e.message : 'Could not update listing prices. Please try again.', 'error');
      }
    }
  }

  document.addEventListener('click', function (ev) {
    var bd = el('runSaleBackdrop');
    if (!bd || !bd.classList.contains('open')) return;
    if (ev.target === bd) { if (!state.busy) close(); return; }
    var btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
    if (!btn || !bd.contains(btn)) return;

    var scope = btn.getAttribute('data-sale-scope');
    if (scope) {
      state.scope = scope;
      render();
      return;
    }
    var type = btn.getAttribute('data-sale-type');
    if (type) {
      state.discountType = type;
      state.discountValue = type === 'percent' ? 10 : 10;
      render();
      return;
    }
    var pill = btn.getAttribute('data-sale-pill');
    if (pill) {
      state.discountValue = Number(pill);
      render();
      return;
    }
    var round = btn.getAttribute('data-sale-round');
    if (round) {
      state.rounding = round;
      render();
      return;
    }
    var action = btn.getAttribute('data-sale-action');
    if (!action) return;
    if (action === 'close') { if (!state.busy) close(); }
    else if (action === 'preview') { state.step = 'preview'; render(); }
    else if (action === 'back') { state.step = 'config'; render(); }
    else if (action === 'confirm') { confirmSale(); }
    else if (action === 'select-shown') {
      var list = getFilteredList();
      for (var i = 0; i < list.length; i++) state.selectedIds.add(String(list[i].id));
      render();
    } else if (action === 'clear-selection') {
      state.selectedIds.clear();
      render();
    }
  });

  document.addEventListener('change', function (ev) {
    var bd = el('runSaleBackdrop');
    if (!bd || !bd.classList.contains('open') || !bd.contains(ev.target)) return;
    if (ev.target.id === 'saleCatFilter') {
      state.category = ev.target.value || 'all';
      render();
      return;
    }
    var itemId = ev.target.getAttribute && ev.target.getAttribute('data-sale-item');
    if (itemId) {
      if (ev.target.checked) state.selectedIds.add(itemId);
      else state.selectedIds.delete(itemId);
      render();
    }
  });

  document.addEventListener('input', function (ev) {
    var bd = el('runSaleBackdrop');
    if (!bd || !bd.classList.contains('open') || !bd.contains(ev.target)) return;
    if (ev.target.id === 'saleCustomInput') {
      state.discountValue = ev.target.value;
      // Update summary + preview button live without losing input focus
      var plan = buildPlan();
      var strip = bd.querySelector('.sale-summary-strip');
      var previewBtn = bd.querySelector('[data-sale-action="preview"]');
      var pills = bd.querySelectorAll('[data-sale-pill]');
      for (var i = 0; i < pills.length; i++) {
        pills[i].classList.toggle('active', Number(pills[i].getAttribute('data-sale-pill')) === Number(state.discountValue));
      }
      if (strip) {
        if (plan.error) strip.innerHTML = '<span class="sale-err">' + esc(plan.error) + '</span>';
        else if (state.scope === 'selected' && state.selectedIds.size === 0) strip.textContent = 'Select at least one listing to preview your sale.';
        else if (plan.affected.length === 0) strip.textContent = 'No selected listings would drop in price with this discount (minimum price is $' + PRICE_FLOOR + ').';
        else {
          var n = plan.affected.length;
          strip.innerHTML = '<strong>' + n + ' listing' + (n === 1 ? '' : 's') + '</strong> will be lowered' +
            (plan.alertCount > 0 ? ' &middot; <strong>' + plan.alertCount + '</strong> qualify for 5%+ buyer price-drop alerts' : '');
        }
      }
      if (previewBtn) previewBtn.disabled = !!plan.error || plan.affected.length === 0 || state.busy;
    }
  });

  document.addEventListener('keydown', function (ev) {
    var bd = el('runSaleBackdrop');
    if (ev.key === 'Escape' && bd && bd.classList.contains('open') && !state.busy) close();
  });

  window.TBShopSale = { open: open, close: close };
  if (window.__actions) {
    window.__actions['open-run-sale'] = function () { open(); };
  }
})();

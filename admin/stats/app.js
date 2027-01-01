// The Admin section's screens. Loaded by index.html only for team accounts;
// every number comes from a function that checks the caller: statsDashboard
// (Live stats, Daily metrics) or adminTools (the rest, in tools.js).
import { screens } from '/admin/stats/tools.js?v=r511';
import { social } from '/admin/stats/social.js?v=r511';

const el = (tag, props, ...kids) => { const n = Object.assign(document.createElement(tag), props || {}); kids.flat().forEach((k) => k != null && n.append(k)); return n; };
const num = (v) => v == null ? '–' : Number(v).toLocaleString('en-US');
const usd = (c) => c == null ? '' : '$' + (Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v) => v == null ? '–' : (v * 100).toLocaleString('en-US', { maximumFractionDigits: v < 0.1 ? 1 : 0 }) + '%';
const when = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const RANGES = [['today', 'Today'], ['7d', '7 days'], ['30d', '30 days']];
const KIND = { listed: 'Listed', add_to_cart: 'Added to cart', purchased: 'Purchased' };
const REFRESH_MS = 45000;

const tag = (t, grey) => el('span', { className: 'tag' + (grey ? ' grey' : ''), textContent: t });
const tags = (x) => [x.internal === true && tag('internal'), x.refunded && tag('refunded', true), x.outsideUS && tag('outside US', true)].filter(Boolean);
const tile = (k, v, s) => el('div', { className: 'tile' }, el('div', { className: 'k', textContent: k }), el('div', { className: 'v', textContent: v }), el('div', { className: 's', textContent: s || '' }));
const ours = (t) => [t.internal ? `${num(t.internal)} internal` : '', t.outsideUS ? `${num(t.outsideUS)} outside the US left out` : ''].filter(Boolean).join(' · ');

function tiles(t) {
  const p = t.purchases;
  return el('div', { className: 'tiles' },
    tile('Purchases', num(p.count), [usd(p.gmvCents) + ' GMV', ours(p), p.refunded ? `${num(p.refunded)} refunded` : ''].filter(Boolean).join(' · ')),
    tile('Our revenue', usd(t.revenueCents), 'fees, before Stripe costs'),
    tile('Add to carts', num(t.addToCarts.count), ours(t.addToCarts)),
    tile('Checkout starts', num(t.checkouts.count), ours(t.checkouts)),
    tile('Listing views', num(t.views.count), 'our team left out'),
    tile('New listings', num(t.newListings.count), ours(t.newListings)),
    tile('New signups', num(t.signups.count), ours(t.signups)),
    tile('High shipping quotes', num((t.highQuotes || {}).count || 0), (t.highQuotes || {}).count ? `one club, over $18 · ${num(t.highQuotes.listings)} listing${t.highQuotes.listings === 1 ? '' : 's'}` : 'one club, over $18'),
    tile('Conversion rate', pct(t.conversion), 'purchases ÷ checkout starts'));
}

function funnel(t) {
  const steps = [['Listing views', t.views], ['Add to cart', t.addToCarts], ['Checkout started', t.checkouts], ['Payment details entered', t.paymentDetails], ['Purchased', t.purchases]];
  const max = Math.max(1, ...steps.map(([, s]) => s.count));
  return el('section', { className: 'card' }, el('h2', { textContent: 'Funnel' }), steps.map(([name, s], i) => {
    const prev = i ? steps[i - 1][1].count : 0;
    const sub = [prev ? pct(s.count / prev) + ' of the step before' : '', ours(s)].filter(Boolean).join(' · ');
    const fill = el('div', { className: 'fill' + (s.count ? '' : ' none') });
    fill.style.width = (s.count / max * 100) + '%';
    return el('div', { className: 'step', title: `${name}: ${num(s.count)}` }, el('div', { textContent: name }), el('div', { className: 'track' }, fill),
      el('div', { className: 'num' }, num(s.count), el('small', { textContent: sub })));
  }), el('p', { className: 'note', textContent: 'Add to cart is a Buy Now tap, so it opens checkout too. The app reports only the checkout, so each app checkout is counted as an add to cart too. It doesn\'t report payment details yet. ' +
    'Cart and checkout history starts Nov 20, guests Nov 25, payment details Dec 10. Cart and checkout events from before this page existed have no internal label. Carts and checkouts from outside the US are left out of the counts (we only ship in the US); this goes by the browser\'s time zone and started Dec 17.' }));
}

// Daily checkout funnel (2026-12-21): from our own checkout steps
// (statsDashboard view "funnel"), one Central day, ours/test left out unless shown.
const F_STEPS = [['carts', 'Buy Now tapped'], ['opened', 'Checkout opened'], ['formReady', 'Payment form ready'], ['typing', 'Started typing'], ['payTapped', 'Pay tapped'], ['paid', 'Paid']];
const REASON = { card_incomplete: 'Card not filled in', email_incomplete: 'Email missing or wrong', address_incomplete: 'Address not finished', loading: 'Form still loading',
  quoting: 'Shipping still loading', seller_not_ready: 'Seller can\'t take payment', no_switch: 'App refused the switch', no_chrome: 'No Chrome on the phone', banner_no_switch: 'Banner tap didn\'t switch', unknown: 'No reason given' };
const label = (k) => REASON[k] || String(k).replace(/_/g, ' ');
function checkoutFunnel(f, ctl) {
  const max = Math.max(1, ...f.steps.map((s) => s.count));
  const days = Array.from({ length: 14 }, (_, i) => { const d = new Date(f.today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - i); return d.toISOString().slice(0, 10); });
  const pick = el('select', { ariaLabel: 'Day', onchange: () => ctl.day(pick.value) }, days.map((d, i) => el('option', { value: d, selected: d === f.day, textContent: i ? day(d) : 'Today' })));
  const intl = el('label', { className: 'fc-int' }, el('input', { type: 'checkbox', checked: !!f.internal, onchange: (e) => ctl.internal(e.target.checked) }), ' Show our own and test');
  const small = (title, rows, empty) => el('div', { className: 'fc-col' }, el('h3', { textContent: title }),
    rows.length ? el('ul', { className: 'fc-list' }, rows.map(([k, v]) => el('li', null, el('span', { textContent: k }), el('b', { textContent: num(v) })))) : el('p', { className: 'note', textContent: empty }));
  const h = f.handoff;
  return el('section', { className: 'card fc' },
    el('div', { className: 'fc-head' }, el('h2', { textContent: (f.day === f.today ? 'Today\'s' : day(f.day) + ',') + ' checkout funnel' }), pick, intl),
    F_STEPS.map(([k, name], i) => {
      const c = (f.steps.find((s) => s.key === k) || { count: 0 }).count;
      const prev = i ? (f.steps.find((s) => s.key === F_STEPS[i - 1][0]) || { count: 0 }).count : 0;
      const fill = el('div', { className: 'fill' + (c ? '' : ' none') });
      fill.style.width = (c / max * 100) + '%';
      return el('div', { className: 'step' }, el('div', { textContent: name }), el('div', { className: 'track' }, fill),
        el('div', { className: 'num' }, num(c), el('small', { textContent: prev ? pct(c / prev) + ' of the step before' : (k === 'paid' && f.paidCents ? usd(f.paidCents) : '') })));
    }),
    el('div', { className: 'fc-grid' },
      small(`Pay blocked (${num(f.blocked.total)})`, f.blocked.reasons.map((r) => [label(r.key), r.count]), 'None.'),
      small('Where checkout opened', f.surfaces.map((r) => [r.key, r.count]), 'No checkouts.'),
      small('Facebook/Instagram → Chrome', [['Tried', h.attempted], ['Opened in Chrome', h.success], ['“Open in Chrome” shown', h.bannerShown], ['“Open in Chrome” tapped', h.bannerTaps],
        ...h.fallback.map((r) => ['Stayed in app: ' + label(r.key).toLowerCase(), r.count])].filter(([, v], i) => i < 2 || v), 'None.'),
      small('Wallets', [['Google/Apple Pay not offered', f.walletUnavailable]], 'None.')),
    el('p', { className: 'note', textContent: 'From our own checkout events (not PostHog), midnight to midnight Central. Payment form, Pay tapped, Pay blocked, wallets and the Chrome hand-off start Dec 21' +
      ' (r510); before that only carts, checkouts and paid show. A Pay tap that is blocked is still counted as a tap.' + (f.hiddenInternal ? ` ${num(f.hiddenInternal)} of our own or test events left out.` : '') }));
}

const row = (x, kind) => el('li', null,
  el('div', { className: 't' }, kind ? el('span', { className: 'kind ' + x.type, textContent: KIND[x.type] + ' ' }) : null, x.title, ...tags(x),
    el('div', { className: 'm', textContent: when(x.at) + (x.platform === 'ios' ? ' · app' : '') })),
  el('div', { className: 'p', textContent: usd(x.cents) }));
const list = (title, rows, empty, kind) => el('section', { className: 'card' }, el('h2', { textContent: title }),
  rows.length ? el('ul', { className: 'rows' }, rows.map((x) => row(x, kind))) : el('p', { className: 'note', textContent: empty }));

// Live feed: our own and test traffic hidden unless shown (same toggle as the funnel card, 2026-12-21).
let lInt = false;
function liveFeed(d) {
  const sec = list('Live feed', d.feed || [], d.feedHidden ? 'Nothing yet from shoppers.' : 'Nothing yet.', true);
  const intl = el('label', { className: 'fc-int' }, el('input', { type: 'checkbox', checked: lInt, onchange: (e) => { lInt = e.target.checked; window.__tbStatsReload && window.__tbStatsReload(); } }), ' Show our own and test');
  sec.insertBefore(intl, sec.children[1] || null);
  if (!lInt && d.feedHidden) sec.append(el('p', { className: 'note', textContent: `${num(d.feedHidden)} of our own or test hidden.` }));
  return sec;
}

const COLS = [['Day', (d) => d.date], ['GMV', (d) => usd(d.money.gmvCents)], ['Paid, with shipping', (d) => usd(d.money.paidCents)], ['Orders', (d) => num(d.money.orders)], ['Fees', (d) => usd(d.money.feeCents)], ['Refunds', (d) => num(d.money.refunds)],
  ['New listings', (d) => num(d.supply.newListings)], ['Active', (d) => num(d.supply.activeListings)], ['New members', (d) => num(d.demand.newUsers)], ['Views', (d) => num(d.demand.listingViews)],
  ['Conversations', (d) => num(d.demand.conversations)], ['Held', (d) => num(d.health.holdsPending)], ['Late to ship', (d) => num(d.health.ordersUnshippedOver3Days)], ['Reports', (d) => num(d.health.reports)]];
function daily(days) {
  if (!days.length) return [el('p', { className: 'note', textContent: 'No days recorded yet.' })];
  const top = days[0].top || [];
  return [
    el('p', { className: 'note', style: 'margin:0 0 14px', textContent: 'Midnight to midnight, Central time. A new day appears after the 7:00 AM digest. Orders between our own accounts and our own test listings are left out.' }),
    el('div', { className: 'tw', tabIndex: 0 }, el('table', null, el('thead', null, el('tr', null, COLS.map(([h]) => el('th', { scope: 'col', textContent: h })))),
      el('tbody', null, days.map((d) => el('tr', null, COLS.map(([, f]) => el('td', { textContent: f(d) }))))))),
    el('section', { className: 'card' }, el('h2', { textContent: 'Top listings by views, ' + days[0].date }),
      top.length ? el('ol', null, top.map((t) => el('li', null, el('a', { href: '/?listing=' + encodeURIComponent(t.id), textContent: t.title }), ` ${num(t.views)} views, ${usd(t.askCents)}`))) :
        el('p', { className: 'note', textContent: 'No views.' })),
  ];
}

// Shipping costs (2026-12-21): clubs and bags ship flat; TeeBox pays when the
// label costs more. Live labels only; from statsDashboard view "shipping".
const day = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const tbl = (cols, rows) => el('div', { className: 'tw', tabIndex: 0 }, el('table', null, el('thead', null, el('tr', null, cols.map(([h]) => el('th', { scope: 'col', textContent: h })))),
  el('tbody', null, rows.map((r) => el('tr', null, cols.map(([, f]) => el('td', { textContent: f(r) })))))));
function shipping(d) {
  const wk = d.weeks[0] && d.weeks[0].week === d.thisWeek ? d.weeks[0] : null;
  const all = d.weeks.reduce((a, w) => ({ labels: a.labels + w.labels, over: a.over + w.overageCents }), { labels: 0, over: 0 });
  const overOf = (x) => `${num(x.overLabels)} of ${num(x.labels)} over`;
  return [
    el('div', { className: 'tiles' },
      tile('Overage this week', usd(wk ? wk.overageCents : 0), wk ? overOf(wk) : 'no labels yet'),
      tile('Overage, 12 weeks', usd(all.over), `${num(all.labels)} labels`),
      tile('Labels this week', num(wk ? wk.labels : 0), wk ? `${usd(wk.chargedCents)} charged · ${usd(wk.actualCents)} paid` : '')),
    el('section', { className: 'card' }, el('h2', { textContent: 'By week' }), d.weeks.length ? tbl([['Week of', (w) => day(w.week)], ['Labels', (w) => num(w.labels)], ['Buyers paid', (w) => usd(w.chargedCents)],
      ['Labels cost', (w) => usd(w.actualCents)], ['Over', (w) => overOf(w)], ['Overage', (w) => usd(w.overageCents)]], d.weeks) : el('p', { className: 'note', textContent: 'No live labels yet.' })),
    el('section', { className: 'card' }, el('h2', { textContent: 'By box, most overage first' }), d.boxes.length ? tbl([['Box', (b) => b.box], ['Flat rate', (b) => b.flatCents == null ? 'live rate' : usd(b.flatCents)], ['Labels', (b) => num(b.labels)],
      ['Avg label', (b) => usd(Math.round(b.actualCents / b.labels))], ['Highest label', (b) => usd(b.maxActualCents)], ['Over', (b) => overOf(b)], ['Overage', (b) => usd(b.overageCents)]], d.boxes) : el('p', { className: 'note', textContent: 'No live labels yet.' })),
    el('section', { className: 'card' }, el('h2', { textContent: 'Latest labels' }), d.labels.length ? tbl([['Order', (l) => l.orderId], ['When', (l) => when(l.at)], ['Box', (l) => l.box],
      ['Flat rate', (l) => l.flatCents == null ? (l.method || 'live') : usd(l.flatCents)], ['Buyer paid', (l) => usd(l.chargedCents)], ['Label cost', (l) => usd(l.actualCents)], ['Overage', (l) => l.overageCents ? usd(l.overageCents) : '–']], d.labels) : el('p', { className: 'note', textContent: 'No live labels yet.' })),
    el('p', { className: 'note', textContent: 'Live labels from the last 12 weeks, weeks start Monday (Central). Buyer paid includes shipping protection when the item is over $100; the label cost includes its insurance. Overage = label cost minus what the buyer paid, when that is more than zero.' +
      (d.testLabels ? ` ${num(d.testLabels)} test-mode label${d.testLabels === 1 ? '' : 's'} left out.` : '') }),
  ];
}

const TABS = [['stats', 'Live stats'], ['daily', 'Daily metrics'], ['shipping', 'Shipping costs'], ['inventory', 'Inventory'], ['popular', 'Popular'], ['users', 'Users'], ['activity', 'Activity'], ['social', 'Social']];

export function start(call, api, recent, fn) {
  document.title = 'Admin · TeeBox';
  for (const href of ['https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700;900&family=DM+Sans:wght@400;500;600&display=swap', '/admin/stats/app.css?v=r511']) document.head.append(el('link', { rel: 'stylesheet', href }));
  document.documentElement.style.background = '#faf8f3';
  // #users/<id> is one account; the rest are the tabs.
  const where = () => { const [v, id] = location.hash.slice(1).split('/'); return { view: TABS.some(([k]) => k === v) ? v : 'stats', id: v === 'users' && id ? decodeURIComponent(id) : '' }; };
  let { view } = where(), range = 'today', seq = 0, timer = 0, fDay = '', fInt = false;
  const fBox = el('div');
  const fCtl = { day: (d) => { fDay = d; loadFunnel(); }, internal: (on) => { fInt = on; loadFunnel(); } };
  async function loadFunnel() {
    try {
      const f = await call({ view: 'funnel', ...(fDay ? { day: fDay } : {}), internal: fInt });
      if (view === 'stats') fBox.replaceChildren(checkoutFunnel(f, fCtl));
    } catch (_e) { if (!fBox.children.length) fBox.replaceChildren(el('p', { className: 'note', textContent: 'Checkout funnel couldn\'t load.' })); }
  }
  const body = el('div'), stamp = el('span', { className: 'when', role: 'status' });
  const seg = el('div', { className: 'seg', role: 'group', ariaLabel: 'Time range' }, RANGES.map(([k, label]) => el('button', { type: 'button', textContent: label, onclick: () => { range = k; load(); } })));
  const bar = el('div', { className: 'bar' }, seg, stamp);
  const tabs = el('div', { className: 'tabs', role: 'tablist' }, TABS.map(([k, label]) =>
    el('button', { type: 'button', role: 'tab', textContent: label, onclick: () => go(k) })));
  function go(k) {
    const to = k === 'stats' ? location.pathname : '#' + k;
    if (location.hash === (k === 'stats' ? '' : '#' + k)) return show();
    history.pushState(null, '', to); show();
  }
  const more = screens({ el, num, usd, api, go, recent });
  const soc = social({ el, num, usd, fn: fn || (async () => { throw Object.assign(new Error('no fn'), { code: 'functions/not-found' }); }) });
  function show() {
    const w = where(); view = w.view; scrollTo(0, 0);
    document.querySelectorAll('dialog').forEach((d) => d.remove());
    [...tabs.children].forEach((b, i) => { const on = TABS[i][0] === view; b.setAttribute('aria-selected', String(on)); if (on) b.scrollIntoView({ block: 'nearest', inline: 'center' }); });
    body.replaceChildren();
    if (view === 'stats' || view === 'daily') { bar.style.display = ''; load(); return; }
    clearTimeout(timer); const mine = ++seq; bar.style.display = 'none';
    if (view === 'shipping') {
      body.replaceChildren(el('p', { className: 'note', textContent: 'Loading' }));
      call({ view: 'shipping' }).then((d) => { if (mine === seq) body.replaceChildren(...shipping(d)); })
        .catch(() => { if (mine === seq) body.replaceChildren(el('p', { className: 'note', textContent: 'Couldn\'t load. Please reload the page.' })); });
      return;
    }
    if (view === 'social') soc.render(body); else if (w.id) more.user(body, w.id); else more[view](body);
  }
  addEventListener('popstate', show);
  document.body.replaceChildren(
    el('header', null, el('div', { className: 'in' }, el('a', { className: 'logo', href: '/' }, 'Tee', el('span', { textContent: 'Box' })), el('a', { className: 'back', href: '/', textContent: 'Back to TeeBox' }))),
    el('main', { className: 'in' }, el('h1', { textContent: 'Admin' }), tabs, bar, body));

  window.__tbStatsReload = () => load();
  async function load() {
    clearTimeout(timer);
    const mine = ++seq, isDaily = view === 'daily';
    [...seg.children].forEach((b, i) => b.setAttribute('aria-pressed', String(RANGES[i][0] === range)));
    seg.style.display = isDaily ? 'none' : '';
    stamp.className = 'when';
    if (!body.children.length) stamp.textContent = 'Loading';
    try {
      if (!isDaily) loadFunnel();
      const d = await call(isDaily ? { view: 'daily' } : { range, internal: lInt });
      if (mine !== seq) return;
      if (isDaily) body.replaceChildren(...daily(d.days));
      else body.replaceChildren(fBox, tiles(d.totals), funnel(d.totals), el('div', { className: 'two' },
        liveFeed(d), list('Recent orders', d.recentOrders, 'No orders yet.')));
      stamp.textContent = isDaily ? '' : 'Updated ' + new Date().toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', second: '2-digit' }) + ' CT';
    } catch (_e) {
      if (mine !== seq) return;
      stamp.className = 'when bad';
      stamp.textContent = body.children.length ? 'Couldn\'t refresh. These numbers are from the last update.' : 'Couldn\'t load. Please reload the page.';
    }
    if (!isDaily && !document.hidden) timer = setTimeout(load, REFRESH_MS);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(timer); else if (view === 'stats') load(); });
  show();
}

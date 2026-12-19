// The Admin section's screens. Loaded by index.html only for team accounts;
// every number comes from a function that checks the caller: statsDashboard
// (Live stats, Daily metrics) or adminTools (the rest, in tools.js).
import { screens } from '/admin/stats/tools.js?v=r497';
import { social } from '/admin/stats/social.js?v=r497';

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

const row = (x, kind) => el('li', null,
  el('div', { className: 't' }, kind ? el('span', { className: 'kind ' + x.type, textContent: KIND[x.type] + ' ' }) : null, x.title, ...tags(x),
    el('div', { className: 'm', textContent: when(x.at) + (x.platform === 'ios' ? ' · app' : '') })),
  el('div', { className: 'p', textContent: usd(x.cents) }));
const list = (title, rows, empty, kind) => el('section', { className: 'card' }, el('h2', { textContent: title }),
  rows.length ? el('ul', { className: 'rows' }, rows.map((x) => row(x, kind))) : el('p', { className: 'note', textContent: empty }));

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

const TABS = [['stats', 'Live stats'], ['daily', 'Daily metrics'], ['inventory', 'Inventory'], ['popular', 'Popular'], ['users', 'Users'], ['activity', 'Activity'], ['social', 'Social']];

export function start(call, api, recent, fn) {
  document.title = 'Admin · TeeBox';
  for (const href of ['https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700;900&family=DM+Sans:wght@400;500;600&display=swap', '/admin/stats/app.css?v=r497']) document.head.append(el('link', { rel: 'stylesheet', href }));
  document.documentElement.style.background = '#faf8f3';
  // #users/<id> is one account; the rest are the tabs.
  const where = () => { const [v, id] = location.hash.slice(1).split('/'); return { view: TABS.some(([k]) => k === v) ? v : 'stats', id: v === 'users' && id ? decodeURIComponent(id) : '' }; };
  let { view } = where(), range = 'today', seq = 0, timer = 0;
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
    clearTimeout(timer); seq++; bar.style.display = 'none';
    if (view === 'social') soc.render(body); else if (w.id) more.user(body, w.id); else more[view](body);
  }
  addEventListener('popstate', show);
  document.body.replaceChildren(
    el('header', null, el('div', { className: 'in' }, el('a', { className: 'logo', href: '/' }, 'Tee', el('span', { textContent: 'Box' })), el('a', { className: 'back', href: '/', textContent: 'Back to TeeBox' }))),
    el('main', { className: 'in' }, el('h1', { textContent: 'Admin' }), tabs, bar, body));

  async function load() {
    clearTimeout(timer);
    const mine = ++seq, isDaily = view === 'daily';
    [...seg.children].forEach((b, i) => b.setAttribute('aria-pressed', String(RANGES[i][0] === range)));
    seg.style.display = isDaily ? 'none' : '';
    stamp.className = 'when';
    if (!body.children.length) stamp.textContent = 'Loading';
    try {
      const d = await call(isDaily ? { view: 'daily' } : { range });
      if (mine !== seq) return;
      if (isDaily) body.replaceChildren(...daily(d.days));
      else body.replaceChildren(tiles(d.totals), funnel(d.totals), el('div', { className: 'two' },
        list('Live feed', d.feed, 'Nothing yet.', true), list('Recent orders', d.recentOrders, 'No orders yet.')));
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

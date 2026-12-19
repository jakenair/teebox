// Admin → Social. Reads only what socialDashboard returns (saved daily
// snapshots: socialSnapshots / socialPosts / socialAds + TeeBox's own daily
// numbers). Never calls Meta or TikTok from the page. Until the first sync
// (or for TikTok, until API approval) it shows clearly labelled sample data.
const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, a, parent) => { const n = document.createElementNS(NS, tag); for (const k in a) n.setAttribute(k, a[k]); if (parent) parent.append(n); return n; };
const ct = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const md = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const short = (n) => n == null ? '–' : n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K' : Number(n).toLocaleString('en-US');
const pctOf = (a, b) => (b ? (a / b * 100).toFixed(1) + '%' : '–');
const signed = (n) => n == null ? '' : (n >= 0 ? '+' : '−') + Math.abs(n).toLocaleString('en-US');
// Sample data only off the live site (local preview / screenshots).
  const PREVIEW = !/(^|\.)teeboxmarket\.com$/.test(location.hostname) || window.__tbSocialPreview === true;
  const PLAT = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok' };

export function social({ el, num, usd, fn }) {
  const dat = (n, o) => { for (const k in o) n.dataset[k] = o[k]; return n; };
  let bodyRef = null;
  let data = null, range = 30, sortK = 'at', dir = -1, chartTimer = 0, allPosts = false;
  const tip = el('div', { className: 'sx-tip', role: 'status' });

  async function render(body) {
    bodyRef = body;
    body.replaceChildren(el('p', { className: 'note', textContent: 'Loading' }));
    let d = null, why = '';
    try { d = await fn('socialDashboard', { days: 90 }); } catch (e) { why = String((e && e.code) || '').replace('functions/', ''); }
    if (why === 'permission-denied' || why === 'unauthenticated') {
      body.replaceChildren(el('section', { className: 'card first' }, el('h2', { textContent: 'Social is for admins' }),
        el('p', { className: 'note', textContent: 'This tab needs an admin account. Ask Jake if you need it.' })));
      return;
    }
    const hasReal = d && d.platforms && d.platforms.some((p) => p.series && p.series.length);
    if (!hasReal) {
      // Live admin never shows made-up numbers (Jake 2026-12-19): sample data
      // only on a local preview; live shows what's missing and a Sync button.
      if (!PREVIEW) { empty(body, d, why); return; }
      d = Object.assign(sample(), { sampleWhy: d ? 'no sync yet' : why === 'not-found' ? 'not deployed' : 'error', lastError: d && d.lastError, syncedAt: d && d.syncedAt });
    }
    // TikTok: a plain waiting card until its API is approved; no numbers.
    d.platforms = d.platforms.filter((p) => p.id !== 'tiktok');
    delete d.tiktok;
    data = d;
    draw(body);
  }

  function empty(body, d, why) {
    const errs = Object.entries((d && d.lastError) || {}).filter(([, e]) => e);
    body.replaceChildren(
      el('div', { className: 'sx-head' }, el('span', { className: 'when', textContent: d && d.syncedAt ? 'Last synced ' + ct(d.syncedAt) + ' CT' : 'Not synced yet · runs daily at 5:00 AM CT' }), d ? syncBtn(body) : null),
      el('section', { className: 'card first' }, el('h2', { textContent: why ? 'Couldn’t load social numbers' : 'Waiting for the first Meta sync' }),
        el('p', { className: 'note', textContent: why ? 'The social read didn’t answer (' + why + '). Try again in a minute.' : 'Instagram, Facebook and ad numbers appear here after the first sync. Tap Sync now, or it runs by itself at 5:00 AM CT.' }),
        errs.length ? el('div', { className: 'warn' }, el('strong', { textContent: 'Last sync had a problem' }), errs.map(([p, e]) => el('p', { textContent: `${p === 'ads' ? 'Ads' : PLAT[p] || p}: ${e.message}` }))) : null),
      tiktok());
  }

  function draw(body) {
    const d = data;
    const head = el('div', { className: 'sx-head' },
      d.sample ? el('span', { className: 'sx-sample', textContent: 'Sample data' + (d.sampleWhy === 'no sync yet' ? ' · waiting for the first Meta sync' : d.sampleWhy === 'error' ? ' · couldn’t load the real numbers' : ' · preview') }) : null,
      el('span', { className: 'when', textContent: d.syncedAt ? 'Last synced ' + ct(d.syncedAt) + ' CT · daily at 5:00 AM' : 'Not synced yet · runs daily at 5:00 AM CT' }),
      syncBtn(body));
    const errs = Object.entries(d.lastError || {}).filter(([, e]) => e);
    const warn = errs.length ? el('div', { className: 'warn' }, el('strong', { textContent: 'Last sync had a problem' }),
      errs.map(([p, e]) => el('p', { textContent: `${p === 'ads' ? 'Ads' : PLAT[p] || p}: ${e.message}` }))) : null;
    body.replaceChildren(head, warn || '', cards(d), traction(d), ads(d), posts(d), tiktok(), tip);
    requestAnimationFrame(() => { drawCharts(); sizer.disconnect(); body.querySelectorAll('.sx-chart').forEach((n) => sizer.observe(n)); });
  }

  function syncBtn(body) {
    const b = el('button', { type: 'button', className: 'btn small', textContent: 'Sync now' });
    b.onclick = async () => {
      b.disabled = true; b.textContent = 'Syncing…';
      try { await fn('socialSyncNow', {}); await render(body); }
      catch (e) { b.textContent = /resource-exhausted/.test(String(e && e.code)) ? 'Synced recently, try in 10 min' : 'Couldn’t sync'; setTimeout(() => { b.disabled = false; b.textContent = 'Sync now'; }, 4000); }
    };
    return b;
  }

  // ── Platform cards ──
  function cards(d) {
    return el('div', { className: 'sx-cards' }, d.platforms.map((p) => {
      const s = p.series || [], last = s[s.length - 1] || {};
      const at = (n) => s[s.length - 1 - n];
      const g = (n) => { const b = at(Math.min(n, s.length - 1)); return last.followers != null && b && b.followers != null && s.length > 1 ? last.followers - b.followers : null; };
      const sum = (k, n) => s.slice(-n).reduce((a, x) => a + (Number(x[k]) || 0), 0);
      const reach = sum('reach', 30), inter = sum('interactions', 30);
      const spark = dat(el('div', { className: 'sx-spark' }), { key: p.id });
      return el('section', { className: 'card sx-card' + (p.pending ? ' pending' : '') },
        el('div', { className: 'sx-ph' }, el('span', { className: 'sx-dot ' + p.id }), el('div', null, el('h2', { textContent: PLAT[p.id] }), el('div', { className: 'note', textContent: p.handle || '' }))),
        p.pending ? el('span', { className: 'tag', textContent: p.pending }) : null,
        el('div', { className: 'sx-big', textContent: num(last.followers) }), el('div', { className: 'note', textContent: 'followers' }),
        el('dl', { className: 'sx-dl' },
          el('div', null, el('dt', { textContent: '7d growth' }), el('dd', { textContent: signed(g(7)) || '–' })),
          el('div', null, el('dt', { textContent: '30d growth' }), el('dd', { textContent: signed(g(30)) || '–' })),
          el('div', null, el('dt', { textContent: 'Reach 30d' }), el('dd', { textContent: short(reach) })),
          el('div', null, el('dt', { textContent: 'Engagement' }), el('dd', { textContent: pctOf(inter, reach) }))),
        spark);
    }));
  }

  // ── Traction → TeeBox ──
  const SERIES = [['signups', 'Signups', 'var(--green-700)'], ['listings', 'New listings', 'var(--gold-500)'], ['sales', 'Sales', '#8a3b8f'], ['metaSales', 'Sales from IG/FB ads', '#d4572a']];
  let shown = { signups: true, listings: false, sales: true, metaSales: true };
  function traction(d) {
    const toggles = el('div', { className: 'sx-toggles' }, SERIES.map(([k, label, c]) => {
      const b = el('button', { type: 'button', className: 'sx-chip', ariaPressed: String(!!shown[k]) }, el('i', { style: `background:${c}` }), label);
      b.onclick = () => { shown[k] = !shown[k]; b.setAttribute('aria-pressed', String(shown[k])); drawCharts(); };
      return b;
    }));
    return el('section', { className: 'card' },
      el('div', { className: 'sx-row' }, el('h2', { textContent: 'Traction → TeeBox' }), rangeSeg()),
      el('p', { className: 'note', textContent: 'Bars: ad spend per day. Pins: days we posted (height = views). Lines: what happened on TeeBox that day. “Sales from IG/FB ads” = orders that arrived with an Instagram/Facebook ad click (fbclid or utm_source).' + (d.signupsAttributed ? '' : ' Signups aren’t split by source yet.') }),
      toggles, dat(el('div', { className: 'sx-chart' }), { chart: 'traction' }));
  }
  function rangeSeg() {
    return el('div', { className: 'seg', role: 'group', ariaLabel: 'Range' }, [7, 30, 90].map((n) => {
      const b = el('button', { type: 'button', textContent: n + ' days', ariaPressed: String(range === n) });
      b.onclick = () => { range = n; draw(bodyRef); };
      return b;
    }));
  }

  // ── Ads ──
  function ads(d) {
    const days = (d.ads && d.ads.days || []).slice(-range);
    const t = days.reduce((a, x) => ({ spend: a.spend + x.spendCents, clicks: a.clicks + x.clicks, lpv: a.lpv + x.lpv, buys: a.buys + x.purchases, value: a.value + x.valueCents }), { spend: 0, clicks: 0, lpv: 0, buys: 0, value: 0 });
    // Campaign rows are per day (socialAds); add up the chosen range.
    const from = days.length ? days[0].date : '9999';
    const byId = new Map();
    for (const r of (d.ads && d.ads.campaignDays) || []) {
      if (r.date < from) continue;
      const c = byId.get(r.id) || { id: r.id, name: r.name, spendCents: 0, clicks: 0, lpv: 0, purchases: 0, valueCents: 0 };
      for (const k of ['spendCents', 'clicks', 'lpv', 'purchases', 'valueCents']) c[k] += Number(r[k]) || 0;
      byId.set(r.id, c);
    }
    const camps = [...byId.values()].sort((a, b) => b.spendCents - a.spendCents);
    const tile = (k, v, s) => el('div', { className: 'tile' }, el('div', { className: 'k', textContent: k }), el('div', { className: 'v', textContent: v }), el('div', { className: 's', textContent: s || '' }));
    return el('section', { className: 'card' }, el('h2', { textContent: `Meta ads, last ${range} days` }),
      el('div', { className: 'tiles' },
        tile('Spend', usd(t.spend)), tile('Purchases', num(t.buys), usd(t.value) + ' value'),
        tile('ROAS', t.spend ? (t.value / t.spend).toFixed(2) + '×' : '–', 'purchase value ÷ spend'), tile('CPC', t.clicks ? usd(t.spend / t.clicks) : '–', num(t.clicks) + ' clicks · ' + num(t.lpv) + ' landing views')),
      dat(el('div', { className: 'sx-chart short' }), { chart: 'ads' }),
      el('div', { className: 'tw', tabIndex: 0 }, el('table', null,
        el('thead', null, el('tr', null, ['Campaign', 'Spend', 'Clicks', 'CPC', 'Landing views', 'Purchases', 'Value', 'ROAS'].map((h) => el('th', { scope: 'col', textContent: h })))),
        el('tbody', null, camps.length ? camps.map((c) => el('tr', null,
          el('td', { textContent: c.name }), el('td', { textContent: usd(c.spendCents) }), el('td', { textContent: num(c.clicks) }), el('td', { textContent: c.clicks ? usd(c.spendCents / c.clicks) : '–' }),
          el('td', { textContent: num(c.lpv) }), el('td', { textContent: num(c.purchases) }), el('td', { textContent: usd(c.valueCents) }), el('td', { textContent: c.spendCents ? (c.valueCents / c.spendCents).toFixed(2) + '×' : '–' }))) :
          el('tr', null, el('td', { colSpan: 8, textContent: 'No ad spend in this range.' }))))),
      el('p', { className: 'note sx-after', textContent: 'Purchases and value come from our Pixel + Conversions API events as Meta reports them (its attribution, not ours).' }));
  }

  // ── Top posts ──
  const PCOLS = [['views', 'Views'], ['reach', 'Reach'], ['saves', 'Saves'], ['shares', 'Shares'], ['er', 'Engagement']];
  function posts(d) {
    const rows = (d.posts || []).map((p) => Object.assign({ er: p.reach ? (p.likes + p.comments + p.saves + p.shares) / p.reach : 0 }, p));
    rows.sort((a, b) => ((a[sortK] > b[sortK]) - (a[sortK] < b[sortK])) * dir);
    const th = (k, label) => { const b = el('button', { type: 'button', className: 'sort', textContent: label }); b.onclick = () => { if (sortK === k) dir = -dir; else { sortK = k; dir = -1; } const sec = b.closest('section'); sec.replaceWith(posts(data)); };
      return el('th', Object.assign({ scope: 'col' }, sortK === k ? { ariaSort: dir < 0 ? 'descending' : 'ascending' } : {}), b, sortK === k ? (dir < 0 ? ' ↓' : ' ↑') : ''); };
    return el('section', { className: 'card' }, el('h2', { textContent: 'Top posts' }),
      el('div', { className: 'tw', tabIndex: 0 }, el('table', { className: 'sx-posts' },
        el('thead', null, el('tr', null, el('th', { scope: 'col', textContent: 'Post' }), th('at', 'Posted'), PCOLS.map(([k, l]) => th(k, l)))),
        el('tbody', null, rows.slice(0, allPosts ? 200 : 10).map((p) => el('tr', null,
          el('td', null, el('a', { className: 'sx-post', href: p.permalink || '#', target: '_blank', rel: 'noopener' },
            thumb(p), el('span', null, el('b', { textContent: (p.caption || '(no caption)').slice(0, 70) }), el('small', { textContent: PLAT[p.platform] + ' · ' + (p.type || '').toLowerCase() })))),
          el('td', { textContent: md(new Date(p.at).toISOString().slice(0, 10)) }),
          el('td', { textContent: num(p.views) }), el('td', { textContent: num(p.reach) }), el('td', { textContent: num(p.saves) }), el('td', { textContent: num(p.shares) }), el('td', { textContent: pctOf(p.er, 1) })))))),
      rows.length > 10 ? (() => { const b = el('button', { type: 'button', className: 'btn small sx-more', textContent: allPosts ? 'Show top 10' : `Show all ${rows.length}` }); b.onclick = () => { allPosts = !allPosts; b.closest('section').replaceWith(posts(data)); }; return b; })() : null);
  }
  function thumb(p) {
    const box = el('span', { className: 'sx-th' });
    if (p.thumb && /^https:\/\//.test(p.thumb)) box.append(el('img', { src: p.thumb, alt: '', loading: 'lazy' }));
    else box.style.background = p.swatch || '#1f4827';
    return box;
  }

  // ── TikTok: waiting card until the API is approved (no sample numbers) ──
  function tiktok() {
    return el('section', { className: 'card sx-tt' },
      el('div', { className: 'sx-ph' }, el('span', { className: 'sx-dot tiktok' }), el('div', null, el('h2', { textContent: 'TikTok' }), el('div', { className: 'note', textContent: '@teeboxmarketplace' }))),
      el('p', { className: 'sx-wait', textContent: 'Waiting on TikTok API approval' }),
      el('p', { className: 'note', textContent: 'Followers, views and video stats show here once TikTok approves our API access.' }));
  }

  // ── Charts (SVG at the container's width) ──
  function drawCharts() {
    clearTimeout(chartTimer);
    document.querySelectorAll('.sx-spark').forEach((n) => spark(n, (data.platforms.find((p) => p.id === n.dataset.key) || {}).series || []));
    const tr = document.querySelector('[data-chart=traction]'); if (tr) tractionChart(tr);
    const ad = document.querySelector('[data-chart=ads]'); if (ad) adsChart(ad);
    const tt = document.querySelector('[data-chart=tiktok]'); if (tt && data.tiktok) ttChart(tt);
  }
  addEventListener('resize', () => { clearTimeout(chartTimer); chartTimer = setTimeout(drawCharts, 150); });
  // A card that changes width (scrollbar, font load, rotation) redraws its charts at the new width.
  const sizer = new ResizeObserver(() => { clearTimeout(chartTimer); chartTimer = setTimeout(drawCharts, 120); });

  function frame(node, H) {
    node.replaceChildren(); const W = Math.max(280, Math.round(node.getBoundingClientRect().width) || 600); const s = svg('svg', { width: '100%', viewBox: `0 0 ${W} ${H}`, role: 'img' }, node); return { s, W, H };
  }
  function spark(node, series) {
    const v = series.slice(-30).map((x) => x.followers).filter((x) => x != null);
    node.replaceChildren(); const W = 300, H = 44;
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', width: '100%', height: H, 'aria-hidden': 'true' }, node); if (v.length < 2) return;
    const lo = Math.min(...v), hi = Math.max(...v), y = (x) => H - 4 - (hi === lo ? 0.5 : (x - lo) / (hi - lo)) * (H - 8);
    svg('polyline', { points: v.map((x, i) => `${(i / (v.length - 1) * (W - 4) + 2).toFixed(1)},${y(x).toFixed(1)}`).join(' '), fill: 'none', stroke: 'var(--green-600)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }, s);
  }
  function axisDates(s, days, x, H, step) { for (let i = 0; i < days.length; i += step) { const t = svg('text', { x: x(i), y: H - 6, 'text-anchor': 'middle', class: 'sx-ax' }, s); t.textContent = md(days[i].date); } }
  function hover(s, n, x0, bw, H, label) {
    const hl = svg('rect', { y: 0, height: H - 22, width: bw, fill: 'var(--ink)', opacity: 0 }, s);
    s.onpointermove = (e) => { const r = s.getBoundingClientRect(); const i = Math.max(0, Math.min(n - 1, Math.floor((e.clientX - r.left - x0) / bw)));
      hl.setAttribute('x', x0 + i * bw); hl.setAttribute('opacity', 0.05); tip.innerHTML = label(i); tip.style.left = (e.clientX + 12) + 'px'; tip.style.top = (e.clientY + 12 + scrollY) + 'px'; tip.classList.add('on'); };
    s.onpointerleave = () => { hl.setAttribute('opacity', 0); tip.classList.remove('on'); };
  }
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function tractionChart(node) {
    const days = (data.traction || []).slice(-range); const { s, W, H } = frame(node, node.getBoundingClientRect().width < 500 ? 240 : 280); if (!days.length) return;
    const x0 = 36, x1 = W - 44, bw = (x1 - x0) / days.length, x = (i) => x0 + i * bw + bw / 2;
    const maxSpend = Math.max(1, ...days.map((d) => d.adSpendCents || 0)), keys = SERIES.filter(([k]) => shown[k]);
    const maxY = Math.max(4, ...days.flatMap((d) => keys.map(([k]) => d[k] || 0)));
    const ys = (v) => H - 24 - v / maxSpend * (H - 40) * 0.6, yl = (v) => H - 24 - v / maxY * (H - 40);
    for (let k = 0; k <= 4; k++) { const v = Math.round(maxY * k / 4); svg('line', { x1: x0, x2: x1, y1: yl(v), y2: yl(v), class: 'sx-gl' }, s); svg('text', { x: x0 - 6, y: yl(v) + 4, 'text-anchor': 'end', class: 'sx-ax' }, s).textContent = v; }
    days.forEach((d, i) => { if (d.adSpendCents) svg('rect', { x: x0 + i * bw + bw * 0.15, width: bw * 0.7, y: ys(d.adSpendCents), height: H - 24 - ys(d.adSpendCents), fill: 'var(--gold-500)', opacity: 0.28, rx: 2 }, s); });
    const maxViews = Math.max(1, ...days.map((d) => d.postViews || 0));
    days.forEach((d, i) => { if (d.posts) { const top = H - 24 - (d.postViews || 0) / maxViews * (H - 40) * 0.9; svg('line', { x1: x(i), x2: x(i), y1: H - 24, y2: top, stroke: '#1c1c18', 'stroke-width': 1.5, opacity: 0.55 }, s); svg('circle', { cx: x(i), cy: top, r: 3.5, fill: '#1c1c18' }, s); } });
    keys.forEach(([k, , c]) => svg('polyline', { points: days.map((d, i) => `${x(i).toFixed(1)},${yl(d[k] || 0).toFixed(1)}`).join(' '), fill: 'none', stroke: c, 'stroke-width': 2.2, 'stroke-linejoin': 'round' }, s));
    svg('text', { x: x1 + 6, y: 14, class: 'sx-ax' }, s).textContent = usd(maxSpend).replace(/\.00$/, '');
    svg('text', { x: x1 + 6, y: 28, class: 'sx-ax' }, s).textContent = 'spend';
    axisDates(s, days, x, H, range <= 7 ? 1 : range <= 30 ? 7 : 21);
    hover(s, days.length, x0, bw, H, (i) => { const d = days[i]; return `<b>${md(d.date)}</b><br>${SERIES.map(([k, l]) => `${esc(l)}: ${d[k] || 0}`).join('<br>')}<br>Ad spend: ${usd(d.adSpendCents || 0)}` + (d.posts ? `<br>Posted ${d.posts} (${short(d.postViews || 0)} views)` : ''); });
  }
  function adsChart(node) {
    const days = (data.ads && data.ads.days || []).slice(-range); const { s, W, H } = frame(node, 170); if (!days.length) return;
    const x0 = 44, x1 = W - 30, bw = (x1 - x0) / days.length, x = (i) => x0 + i * bw + bw / 2;
    const ms = Math.max(1, ...days.map((d) => d.spendCents)), mp = Math.max(1, ...days.map((d) => d.purchases));
    days.forEach((d, i) => svg('rect', { x: x0 + i * bw + bw * 0.15, width: bw * 0.7, y: H - 24 - d.spendCents / ms * (H - 36), height: d.spendCents / ms * (H - 36), fill: 'var(--green-600)', opacity: 0.8, rx: 2 }, s));
    svg('polyline', { points: days.map((d, i) => `${x(i)},${H - 24 - d.purchases / mp * (H - 36)}`).join(' '), fill: 'none', stroke: 'var(--gold-500)', 'stroke-width': 2.5 }, s);
    svg('text', { x: x0 - 6, y: 14, 'text-anchor': 'end', class: 'sx-ax' }, s).textContent = usd(ms).replace(/\.00$/, '');
    axisDates(s, days, x, H, range <= 7 ? 1 : range <= 30 ? 7 : 21);
    hover(s, days.length, x0, bw, H, (i) => { const d = days[i]; return `<b>${md(d.date)}</b><br>Spend ${usd(d.spendCents)}<br>${d.purchases} purchases · ${usd(d.valueCents)}<br>${d.clicks} clicks`; });
  }
  function ttChart(node) {
    const g = data.tiktok.growth.slice(-30); const { s, W, H } = frame(node, 150);
    const lo = Math.min(...g.map((x) => x.f)), hi = Math.max(...g.map((x) => x.f)), x = (i) => 40 + i * (W - 50) / (g.length - 1), y = (f) => H - 24 - (f - lo) / Math.max(1, hi - lo) * (H - 40);
    svg('polyline', { points: g.map((p, i) => `${x(i)},${y(p.f)}`).join(' '), fill: 'none', stroke: 'var(--green-700)', 'stroke-width': 2.5 }, s);
    svg('text', { x: 34, y: y(hi) + 4, 'text-anchor': 'end', class: 'sx-ax' }, s).textContent = short(hi);
    svg('text', { x: 34, y: y(lo) + 4, 'text-anchor': 'end', class: 'sx-ax' }, s).textContent = short(lo);
    axisDates(s, g.map((p) => ({ date: p.date })), x, H, 10);
  }

  return { render };
}

// ── Sample data (fixed seed, so every screen recording matches) ──
export function sample(nowMs = Date.now()) {
  let seed = 1219; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const day = (ago) => new Date(nowMs - ago * 864e5).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const N = 90, ago = (i) => N - 1 - i;
  const sw = ['#1f4827', '#0b1a0e', '#2d6a3a', '#7a5712', '#3c5444'];
  const ig = [], fb = []; let fi = 1840, ff = 960;
  const postDays = new Set([1, 2, 4, 6, 8, 9, 12, 14, 16, 19, 22, 25, 27, 30, 34, 38, 43, 47, 52, 58, 63, 70, 77, 84]);
  const caps = ['Scotty Cameron Newport 2 under $300', 'What $150 buys you in used drivers', 'Bay Golf just restocked 40 wedges', 'Ping B60 vs Anser: which used putter', 'Sell your bag in 60 seconds', 'Blade vs cavity irons for mid-handicaps',
    'Sunday Nine: today’s grid', 'How TeeBox shipping works', 'TaylorMade Qi10 under retail', 'Range bag essentials under $50', 'Spot a fake putter in 10 seconds', 'Gimmie 609 drop this weekend'];
  const posts = [];
  for (let i = 0; i < N; i++) {
    const a = ago(i), p = postDays.has(a);
    fi += Math.round(4 + rnd() * 7 + (p ? 9 : 0)); ff += Math.round(1 + rnd() * 3);
    const reach = Math.round(900 + rnd() * 700 + (p ? 2400 : 0)), fr = Math.round(300 + rnd() * 260 + (p ? 700 : 0));
    ig.push({ date: day(a), followers: fi, reach, views: Math.round(reach * 1.9), interactions: Math.round(reach * (0.04 + rnd() * 0.03)) });
    fb.push({ date: day(a), followers: ff, reach: fr, views: Math.round(fr * 1.6), interactions: Math.round(fr * (0.02 + rnd() * 0.02)) });
    if (p) {
      const plat = a % 3 === 0 ? 'facebook' : 'instagram', hit = a === 9 || a === 34 ? 4 : 1;
      const v = Math.round((1800 + rnd() * 5200) * hit), r = Math.round(v * 0.62);
      posts.push({ platform: plat, id: 'p' + a, type: plat === 'instagram' ? (a % 2 ? 'REELS' : 'FEED') : 'POST', caption: caps[posts.length % caps.length], permalink: '#', at: nowMs - a * 864e5,
        views: v, reach: r, likes: Math.round(r * (0.05 + rnd() * 0.05)), comments: Math.round(r * 0.006), saves: Math.round(r * (0.01 + rnd() * 0.03)), shares: Math.round(r * (0.004 + rnd() * 0.01)), swatch: sw[posts.length % sw.length] });
    }
  }
  const adDays = [], camps = [['Catalog · putters', 0.38], ['Catalog · drivers', 0.27], ['Sellers · list your gear', 0.2], ['Retargeting · viewed, didn’t buy', 0.15]];
  const traction = [];
  for (let i = 0; i < N; i++) {
    const a = ago(i), on = a < 60, spend = on ? Math.round(1800 + rnd() * 2600) : 0, clicks = on ? Math.round(spend / (55 + rnd() * 40)) : 0;
    const buys = on && rnd() < 0.18 ? 1 : 0;
    adDays.push({ date: day(a), spendCents: spend, impressions: spend * 3, clicks, lpv: Math.round(clicks * 0.7), purchases: buys, valueCents: buys ? Math.round(6000 + rnd() * 14000) : 0 });
    const dp = posts.filter((p) => Math.round((nowMs - p.at) / 864e5) === a), pv = dp.reduce((s, p) => s + p.views, 0);
    const lift = Math.round(pv / 2200);
    traction.push({ date: day(a), posts: dp.length, postViews: pv, adSpendCents: spend, signups: Math.round(3 + rnd() * 4 + lift + (on ? 2 : 0)), listings: Math.round(6 + rnd() * 14),
      sales: Math.round(rnd() * 1.4 + (buys ? 1 : 0)), metaSales: buys });
  }
  // Split each day across campaigns (purchases go to one campaign, weighted).
  const campaignDays = adDays.flatMap((d, di) => camps.map(([name, f], i) => {
    const buyer = d.purchases ? (di % 10 < 4 ? 0 : di % 10 < 7 ? 1 : di % 10 < 9 ? 3 : 2) : -1;
    return { date: d.date, id: 'c' + i, name, spendCents: Math.round(d.spendCents * f), clicks: Math.round(d.clicks * f), lpv: Math.round(d.lpv * f),
      purchases: buyer === i ? d.purchases : 0, valueCents: buyer === i ? d.valueCents : 0 };
  }));
  let tf = 2140; const growth = Array.from({ length: 30 }, (_, i) => ({ date: day(29 - i), f: (tf += Math.round(8 + rnd() * 22)) }));
  const vt = ['3 drivers under $150 that still go', 'Is this Ping B60 worth it?', 'Selling my bag in 60 seconds', 'Mystery wedge unboxing', 'Sunday Nine record: 9/9', 'How TeeBox shipping works'];
  const videos = vt.map((title, i) => { const v = Math.round((1500 + rnd() * 6000) * (i === 1 ? 3 : 1)); return { title, at: nowMs - (2 + i * 4) * 864e5, views: v, likes: Math.round(v * 0.07), comments: Math.round(v * 0.006), shares: Math.round(v * 0.009), swatch: sw[i % sw.length] }; });
  return {
    sample: true, syncedAt: null, signupsAttributed: false,
    platforms: [{ id: 'instagram', handle: '@teeboxmarket', series: ig }, { id: 'facebook', handle: 'TeeBox', series: fb },
      { id: 'tiktok', handle: '@teebox.market', pending: 'API approval pending', series: growth.map((g) => ({ date: g.date, followers: g.f, reach: 0, interactions: 0 })) }],
    posts, ads: { days: adDays, campaignDays }, traction,
    tiktok: { followers: growth[29].f, followers30: growth[29].f - growth[0].f, profileViews: 4572, likes: 26900, growth, videos },
  };
}

// Inventory, Popular, Users and Activity (2026-12-17). Every row and every
// action comes from the adminTools function, which checks the caller itself;
// nothing here decides who may do what.
export function screens({ el, num, usd, api, go, recent }) {
  const money = (d) => '$' + Number(d || 0).toLocaleString('en-US', { minimumFractionDigits: Number(d) % 1 ? 2 : 0, maximumFractionDigits: 2 });
  const day = (ms) => ms ? new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric' }) : '–';
  const stamp = (ms) => ms ? new Date(ms).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '–';
  const LABEL = { live: 'Live', held: 'Held', sold: 'Sold', removed: 'Removed' };
  const CATS = { 'iron-set': 'Iron sets', 'single-iron': 'Single irons', driver: 'Drivers', fairway: 'Fairways', hybrid: 'Hybrids', wedge: 'Wedges', putter: 'Putters', bag: 'Bags', shaft: 'Shafts', shoes: 'Shoes', apparel: 'Apparel', balls: 'Balls', headcover: 'Headcovers', accessories: 'Accessories', other: 'Other' };
  const cat = (c) => CATS[c] || c;
  const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many || one + 's'}`;
  const btn = (text, cls, onclick, label) => el('button', { type: 'button', className: 'btn ' + (cls || ''), textContent: text, onclick, ...(label ? { ariaLabel: label } : {}) });
  const chip = (s) => el('span', { className: 'st ' + s, textContent: LABEL[s] || s });
  const tag = (t) => el('span', { className: 'tag', textContent: t });
  const userLink = (uid, name) => uid ? el('a', { href: '#users/' + encodeURIComponent(uid), textContent: name }) : el('span', { textContent: name });
  const itemLink = (id, title) => el('a', { href: '/?listing=' + encodeURIComponent(id), target: '_blank', rel: 'noopener', textContent: title });
  const photo = (src) => { const b = el('span', { className: 'ph' }); if (/^https:/.test(src || '')) b.append(el('img', { src, alt: '', loading: 'lazy', onerror() { this.remove(); } })); return b; };
  const note = (t) => el('p', { className: 'note', textContent: t });
  const card = (title, ...kids) => el('section', { className: 'card' }, el('h2', { textContent: title }), ...kids);
  // A table that turns into cards on a phone. cols: [heading, cell(row), class, sort key]
  const cells = (cols, r) => cols.map(([h, f, cls]) => { const td = el('td', { className: cls || '' }, f(r)); if (h) td.dataset.l = h; return td; });
  function table(cols, rows, sort) {
    const head = cols.map(([h, , cls, key]) => {
      const th = el('th', { scope: 'col', className: cls || '' });
      if (!key || !sort) { th.textContent = h; return th; }
      const on = sort.sort === key;
      if (on) th.setAttribute('aria-sort', sort.dir === 'asc' ? 'ascending' : 'descending');
      th.append(el('button', { type: 'button', className: 'sort', textContent: h + (on ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''), onclick: () => sort.pick(key) }));
      return th;
    });
    return el('div', { className: 'tw cards', tabIndex: 0 }, el('table', null, el('thead', null, el('tr', null, head)), el('tbody', null, rows.map((r) => el('tr', null, cells(cols, r))))));
  }
  const select = (label, opts, value, onchange) => el('label', { className: 'f' }, el('span', { textContent: label }), el('select', { onchange() { onchange(this.value); } }, opts.map(([v, t]) => el('option', { value: v, textContent: t, selected: v === value }))));
  const input = (label, props, onchange) => el('label', { className: 'f' }, el('span', { textContent: label }), el('input', { ...props, onchange() { onchange(this.value); } }));
  function searchBox(placeholder, value, onquery) {
    let t = 0;
    return el('input', { type: 'search', className: 'q', placeholder, ariaLabel: placeholder, value: value || '', oninput() { clearTimeout(t); t = setTimeout(() => onquery(this.value.trim()), 350); } });
  }
  const pager = (d, onpage) => d.total > d.rows.length ? el('div', { className: 'pager' },
    Object.assign(btn('Previous', '', () => onpage(d.offset - 50)), { disabled: d.offset <= 0 }), el('span', { textContent: `${num(d.offset + 1)} to ${num(d.offset + d.rows.length)} of ${num(d.total)}` }),
    Object.assign(btn('Next', '', () => onpage(d.offset + 50)), { disabled: d.offset + d.rows.length >= d.total })) : el('div', { className: 'pager' }, el('span', { textContent: plural(d.total, 'result') }));

  // ── the confirm step: says what will happen, needs a reason, shows what did ──
  function confirm({ title, lines, yes, danger, run, done }) {
    const reason = el('textarea', { rows: 3, maxLength: 300, required: true, id: 'why' });
    const err = el('p', { className: 'err', role: 'alert' });
    const ok = btn(yes, danger ? 'danger' : 'primary', act);
    const cancel = btn('Cancel', '', () => dlg.close());
    const form = el('div', null, el('h2', { textContent: title }), ...lines.map((l) => typeof l === 'string' ? el('p', { textContent: l }) : l),
      el('label', { className: 'f', htmlFor: 'why' }, el('span', { textContent: 'Reason (required)' })), reason, err, el('div', { className: 'acts' }, cancel, ok));
    const dlg = el('dialog', { onclose: () => dlg.remove(), oncancel(e) { if (ok.disabled) e.preventDefault(); } }, form);
    async function act() {
      const why = reason.value.trim();
      if (why.length < 3) { err.textContent = 'Write a short reason.'; reason.focus(); return; }
      ok.disabled = cancel.disabled = reason.disabled = true; err.textContent = ''; ok.textContent = 'Working…';
      try {
        const out = await run(why, (t) => { ok.textContent = t; });
        const close = btn('Done', 'primary', () => dlg.close());
        form.replaceChildren(el('h2', { textContent: out.title }), ...out.lines.map((l) => typeof l === 'string' ? el('p', { textContent: l }) : l), el('div', { className: 'acts' }, close));
        close.focus(); done();
      } catch (e) {
        ok.disabled = cancel.disabled = reason.disabled = false; ok.textContent = yes;
        err.textContent = /internal|deadline|unavailable/i.test(e.code || '') || !e.message ? 'That didn\'t finish. Check the Activity tab before trying again.' : e.message;
      }
    }
    document.body.append(dlg); dlg.showModal(); reason.focus();
  }
  const failures = (rs) => rs.length ? el('ul', { className: 'fails' }, rs.slice(0, 20).map((r) => el('li', { textContent: `${r.title || 'Listing'}: ${r.why}` }))) : null;
  async function eachHundred(op, ids, reason, say) {
    const all = { results: [], sent: 0, of: 0 };
    for (let i = 0; i < ids.length; i += 100) {
      if (ids.length > 100) say(`${num(i)} of ${num(ids.length)}…`);
      const r = await api({ op, ids: ids.slice(i, i + 100), reason });
      all.results.push(...r.results); if (r.emails) { all.sent += r.emails.sent; all.of += r.emails.of; }
    }
    return all;
  }
  function pull(rows, done) {
    const one = rows.length === 1; const sellers = new Set(rows.map((r) => r.sellerId)).size;
    confirm({ title: one ? 'Pull this listing?' : `Pull ${num(rows.length)} listings?`, yes: one ? 'Pull listing' : `Pull ${num(rows.length)} listings`, danger: true, done,
      lines: [one ? el('p', null, el('strong', { textContent: rows[0].title }), ` by ${rows[0].seller}`) : `From ${plural(sellers, 'seller')}.`,
        'Buyers stop seeing it right away. Nothing is deleted and you can restore it. ' + (sellers === 1 ? 'The seller gets an email with your reason.' : 'Each seller gets one email with your reason.')],
      async run(reason, say) {
        const r = await eachHundred('pull', rows.map((x) => x.id), reason, say);
        const ok = r.results.filter((x) => x.ok); const bad = r.results.filter((x) => !x.ok); const paying = ok.filter((x) => x.paying);
        return { title: ok.length ? `${plural(ok.length, 'listing')} pulled` : 'Nothing was pulled', lines: [
          ok.length ? (r.sent === r.of ? (r.of === 1 ? 'The seller was emailed.' : `${num(r.sent)} sellers were emailed.`) : `${num(r.sent)} of ${num(r.of)} emails went out. The rest have no email address or couldn't be sent.`) : null,
          paying.length ? `A buyer was at checkout for ${plural(paying.length, 'of these', 'of these')}. If they finish paying, the order shows up as usual.` : null, failures(bad)].filter(Boolean) };
      } });
  }
  function restore(rows, done) {
    confirm({ title: rows.length === 1 ? 'Restore this listing?' : `Restore ${num(rows.length)} listings?`, yes: 'Restore', done,
      lines: [rows.length === 1 ? el('p', null, el('strong', { textContent: rows[0].title }), ` by ${rows[0].seller}`) : 'They go back to where they were before.', 'It goes back to where it was before it was pulled. The seller isn\'t emailed.'],
      async run(reason, say) {
        const r = await eachHundred('restore', rows.map((x) => x.id), reason, say); const ok = r.results.filter((x) => x.ok); const held = ok.filter((x) => !x.live);
        return { title: ok.length ? `${plural(ok.length, 'listing')} restored` : 'Nothing was restored', lines: [held.length ? `${plural(held.length, 'listing')} went back to Held, not live.` : null, failures(r.results.filter((x) => !x.ok))].filter(Boolean) };
      } });
  }

  // ── Inventory ────────────────────────────────────────────────────────────
  const inv = { q: '', status: '', seller: '', cat: '', min: '', max: '', featured: false, from: '', to: '', sort: 'date', dir: 'desc', offset: 0 };
  const chosen = new Map();
  let moreFilters = false;
  const listingCols = (done, pickable) => [
    ...(pickable ? [['', (r) => r.canPull || r.canRestore ? el('input', { type: 'checkbox', className: 'pick', ariaLabel: 'Select ' + r.title, checked: chosen.has(r.id), onchange() { this.checked ? chosen.set(r.id, r) : chosen.delete(r.id); pickable(); } }) : '', 'c-pick']] : []),
    ['', (r) => photo(r.photo), 'c-ph'],
    ['Listing', (r) => [itemLink(r.id, r.title), r.test ? tag('test') : '', el('small', { textContent: cat(r.cat) })], 'c-title'],
    ...(pickable ? [['Seller', (r) => [userLink(r.sellerId, r.seller), r.featured ? tag('featured') : ''], 'c-seller']] : []),
    ['Price', (r) => money(r.price), 'num', 'price'], ['Status', (r) => [chip(r.status), r.why ? el('small', { textContent: r.why }) : ''], 'c-status'],
    ['Views 7d', (r) => num(r.v7), 'num', 'v7'], ['Views all', (r) => num(r.vAll), 'num', 'vAll'], ['Saves', (r) => num(r.saves), 'num', 'saves'], ['Chats', (r) => num(r.convs), 'num', 'convs'],
    ['Listed', (r) => day(r.at), 'num', 'date'],
    ['', (r) => r.canPull ? btn('Pull', 'danger small', () => pull([r], done), 'Pull ' + r.title) : r.canRestore ? btn('Restore', 'small', () => restore([r], done), 'Restore ' + r.title) : '', 'c-act']];
  function inventory(body) {
    const out = el('div'); const bulk = el('div', { className: 'bulk', hidden: true }); const bar = el('div');
    const set = (o) => { Object.assign(inv, { offset: 0 }, o); load(); };
    let seq = 0;
    function showBulk() {
      const rows = [...chosen.values()]; const p = rows.filter((r) => r.canPull); const b = rows.filter((r) => r.canRestore);
      bulk.hidden = !rows.length;
      bulk.replaceChildren(el('strong', { textContent: `${num(rows.length)} selected` }), ...(p.length ? [btn(`Pull ${num(p.length)}`, 'danger', () => pull(p, after))] : []),
        ...(b.length ? [btn(`Restore ${num(b.length)}`, '', () => restore(b, after))] : []), btn('Clear', '', () => { chosen.clear(); load(); }));
    }
    const after = () => { chosen.clear(); load(true); };
    async function load(fresh) {
      const mine = ++seq; out.setAttribute('aria-busy', 'true');
      let d;
      try { d = await api({ op: 'inventory', ...inv, ...(fresh ? { fresh: true } : {}) }); } catch (_e) { if (mine === seq) out.replaceChildren(note('Couldn\'t load listings. Please try again.')); return; }
      if (mine !== seq) return;
      out.removeAttribute('aria-busy');
      const total = Object.values(d.counts).reduce((a, b) => a + b, 0);
      const seg = el('div', { className: 'seg', role: 'group', ariaLabel: 'Status' }, [['', 'All', total], ...Object.keys(LABEL).map((k) => [k, LABEL[k], d.counts[k] || 0])].map(([k, t, c]) => {
        const b = el('button', { type: 'button', textContent: `${t} ${num(c)}`, onclick: () => set({ status: k }) }); b.setAttribute('aria-pressed', String(inv.status === k)); return b; }));
      const det = el('details', { open: moreFilters, ontoggle() { moreFilters = this.open; } }, el('summary', { textContent: 'Filters and sorting' }), el('div', { className: 'filters' },
        select('Seller', [['', 'All sellers'], ...d.sellers.map((s) => [s.id, s.name])], inv.seller, (v) => set({ seller: v })),
        select('Category', [['', 'All categories'], ...d.cats.map((c) => [c, cat(c)])], inv.cat, (v) => set({ cat: v })),
        input('Price from', { type: 'number', min: 0, inputMode: 'decimal', value: inv.min }, (v) => set({ min: v })), input('Price to', { type: 'number', min: 0, inputMode: 'decimal', value: inv.max }, (v) => set({ max: v })),
        input('Listed from', { type: 'date', value: inv.from }, (v) => set({ from: v })), input('Listed to', { type: 'date', value: inv.to }, (v) => set({ to: v })),
        select('Sort by', [['date', 'Date listed'], ['v7', 'Views, 7 days'], ['vAll', 'Views, all time'], ['saves', 'Saves'], ['convs', 'Conversations'], ['price', 'Price']], inv.sort, (v) => set({ sort: v })),
        select('Order', [['desc', 'High to low, newest first'], ['asc', 'Low to high, oldest first']], inv.dir, (v) => set({ dir: v })),
        el('label', { className: 'check' }, el('input', { type: 'checkbox', checked: inv.featured, onchange() { set({ featured: this.checked }); } }), 'Featured Shops only'),
        btn('Clear filters', '', () => { Object.assign(inv, { q: '', status: '', seller: '', cat: '', min: '', max: '', featured: false, from: '', to: '', sort: 'date', dir: 'desc' }); box.value = ''; set({}); })));
      bar.replaceChildren(seg, det);
      const pickable = d.rows.filter((r) => r.canPull || r.canRestore);
      const all = el('label', { className: 'check' }, el('input', { type: 'checkbox', checked: pickable.length > 0 && pickable.every((r) => chosen.has(r.id)), onchange() { for (const r of pickable) this.checked ? chosen.set(r.id, r) : chosen.delete(r.id); load(); } }), 'Select all on this page');
      out.replaceChildren(...(d.rows.length ? [pickable.length ? all : '', table(listingCols(after, showBulk), d.rows, { sort: inv.sort, dir: inv.dir, pick: (k) => set({ sort: k, dir: inv.sort === k && inv.dir === 'desc' ? 'asc' : 'desc' }) }),
        pager(d, (o) => { inv.offset = o; load().then(() => scrollTo(0, 0)); })] : [note('No listings match.')]));
      showBulk();
    }
    const box = searchBox('Search title, brand or seller', inv.q, (q) => set({ q }));
    body.replaceChildren(box, bar, out, bulk);
    chosen.clear(); load();
  }

  // ── Popular ──────────────────────────────────────────────────────────────
  let range = '7d';
  function popular(body) {
    const out = el('div'); let seq = 0;
    const seg = el('div', { className: 'seg', role: 'group', ariaLabel: 'Time range' }, [['7d', '7 days'], ['30d', '30 days']].map(([k, t]) => el('button', { type: 'button', textContent: t, onclick: () => { range = k; load(); } })));
    const items = (title, rows, unit, empty, sub) => card(title, ...(sub ? [note(sub)] : []), rows.length ? el('ol', { className: 'rank' }, rows.map((r) => el('li', null, photo(r.photo),
      el('div', { className: 't' }, itemLink(r.id, r.title), el('small', null, userLink(r.sellerId, r.seller), ` · ${money(r.price)}`, r.status === 'live' ? '' : [' · ', chip(r.status)])), el('b', { textContent: plural(r.n, unit) })))) : note(empty));
    const plain = (title, rows, empty, sub) => card(title, ...(sub ? [note(sub)] : []), rows.length ? el('ol', { className: 'rank plain' }, rows.map(([name, val]) => el('li', null, el('div', { className: 't' }, name), el('b', { textContent: val })))) : note(empty));
    async function load() {
      const mine = ++seq; [...seg.children].forEach((b, i) => b.setAttribute('aria-pressed', String((i ? '30d' : '7d') === range)));
      if (!out.children.length) out.replaceChildren(note('Loading'));
      let d; try { d = await api({ op: 'popular', range }); } catch (_e) { if (mine === seq) out.replaceChildren(note('Couldn\'t load this. Please try again.')); return; }
      if (mine !== seq) return;
      const span = range === '7d' ? '7 days' : '30 days'; const s = d.searches;
      out.replaceChildren(el('div', { className: 'two even' },
        items(`Most viewed, ${span}`, d.views.listings, 'viewer', 'No views yet.', 'Each person counts once per listing. Our team is left out.'),
        items('Most saved, all time', d.saves, 'save', 'No saves yet.'),
        items('Most conversations started, all time', d.convs, 'chat', 'No conversations yet.'),
        plain(`Categories by views, ${span}`, d.views.cats.map((c) => [cat(c.cat), plural(c.n, 'view')]), 'No views yet.'),
        plain(`Top sellers by views, ${span}`, d.views.sellers.map((x) => [userLink(x.id, x.name), plural(x.n, 'view')]), 'No views yet.'),
        plain('Top sellers by sales, all time', d.sales.map((x) => [userLink(x.id, x.name), `${plural(x.n, 'sale')}, ${usd(x.cents)}`]), 'No sales yet.', 'Refunded orders are left out.'),
        plain('Most searched, last 7 days', s.top.map((t) => [t.term, `${plural(t.n, 'search', 'searches')}, ${plural(t.results, 'result')}`]), 'No searches counted yet.', 'Counting started when this page shipped.'),
        plain('Searches that found nothing, last 7 days', s.none.map((t) => [t.term, plural(t.n, 'search', 'searches')]), 'None yet.')));
    }
    body.replaceChildren(el('div', { className: 'bar' }, seg), out); load();
  }

  // ── Users ────────────────────────────────────────────────────────────────
  const usr = { q: '', show: '', sort: 'joined', dir: 'desc', offset: 0 };
  const flags = (u) => [u.banned ? tag('banned') : '', u.admin ? tag('admin') : '', u.test ? tag('test') : '', u.blocked && !u.banned ? tag('sign-in off') : ''];
  function users(body) {
    const out = el('div'); let seq = 0; const set = (o) => { Object.assign(usr, { offset: 0 }, o); load(); };
    async function load() {
      const mine = ++seq; if (!out.children.length) out.replaceChildren(note('Loading'));
      let d; try { d = await api({ op: 'users', ...usr }); } catch (_e) { if (mine === seq) out.replaceChildren(note('Couldn\'t load accounts. Please try again.')); return; }
      if (mine !== seq) return;
      out.replaceChildren(...(d.rows.length ? [table([
        ['Name', (u) => [userLink(u.uid, u.name), ...flags(u), u.shop && u.shop !== u.name ? el('small', { textContent: u.shop }) : ''], 'c-title'], ['Email', (u) => u.email || '–', 'c-mail'], ['Joined', (u) => day(u.joined), 'num', 'joined'],
        ['Listings', (u) => num(u.listings), 'num', 'listings'], ['Sold', (u) => num(u.sold), 'num', 'sold'], ['Purchases', (u) => num(u.purchases), 'num', 'purchases'],
        ['Payouts', (u) => u.payouts, 'c-txt'], ['Featured', (u) => u.featured ? 'Yes' : 'No', 'c-txt'], ['Banned', (u) => u.banned ? 'Yes' : 'No', 'c-txt']], d.rows,
      { sort: usr.sort, dir: usr.dir, pick: (k) => set({ sort: k, dir: usr.sort === k && usr.dir === 'desc' ? 'asc' : 'desc' }) }), pager(d, (o) => { usr.offset = o; load().then(() => scrollTo(0, 0)); })] : [note('No accounts match.')]));
    }
    body.replaceChildren(searchBox('Search name, email or shop', usr.q, (q) => set({ q })), el('div', { className: 'filters line' },
      select('Show', [['', 'Everyone'], ['sellers', 'Sellers'], ['buyers', 'Buyers'], ['payouts', 'Payouts on'], ['featured', 'Featured Shops'], ['banned', 'Banned']], usr.show, (v) => set({ show: v })),
      select('Sort by', [['joined', 'Newest'], ['listings', 'Most listings'], ['sold', 'Most sold'], ['purchases', 'Most purchases']], usr.sort, (v) => set({ sort: v, dir: 'desc' }))), out);
    load();
  }

  const ACT = { pull_listing: 'Pulled listing', restore_listing: 'Restored listing', ban_user: 'Banned account', unban_user: 'Unbanned account', feature_shop: 'Made Featured Shop', unfeature_shop: 'Removed from Featured Shops', suspend_user: 'Suspended account',
    take_down_listing: 'Took down listing', auth_review_approve: 'Approved authenticity review', auth_review_reject: 'Rejected authenticity review', release_hold: 'Released held message', reject_hold: 'Rejected held message', release_listing_hold: 'Released held listing', resolve_report: 'Resolved report', refund_order: 'Refunded order',
    store_connected: 'Connected a store', store_disconnected: 'Disconnected a store', store_cap: 'Changed synced listing limit' };
  const actionName = (a) => ACT[a] || a.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const actionItem = (a) => el('li', null, el('div', { className: 't' }, el('strong', { textContent: actionName(a.action) }), a.target ? [': ', a.type === 'user' ? userLink(a.targetId, a.target) : itemLink(a.targetId, a.target)] : '',
    a.reason ? el('div', { textContent: 'Reason: ' + a.reason }) : '', a.before || a.after ? el('div', { className: 'm', textContent: `${a.before || '–'} → ${a.after || '–'}` }) : '', el('div', { className: 'm', textContent: `${a.who} · ${stamp(a.at)}` })));

  // Connected stores (2026-12-17): what's connected, the live limit, and source prices that changed.
  function stores(st, u, again, uid) {
    if (!st || (!st.stores.length && st.capOverride === null)) return null;
    const limit = st.cap === null ? 'No limit (Featured Shop)' : `${num(st.cap)}${st.capOverride === null ? ' (default)' : ''}`;
    const rows = st.stores.map((s) => el('li', null, el('div', { className: 't' }, el('strong', { textContent: `${s.source}: ${s.name}` }), el('div', { className: 'm', textContent: `${s.status === 'active' ? 'Connected' : s.status.replace(/_/g, ' ')} · ${s.started ? 'syncing' : 'not started'}` }))));
    const diffs = st.priceDiffs.map((p) => el('li', null, el('div', { className: 't' }, p.listingId ? itemLink(p.listingId, p.title) : p.title, el('div', { className: 'm', textContent: `${p.source} price now ${usd(Math.round(p.sourcePrice * 100))}` }))));
    const change = st.featured ? null : btn('Change limit', 'small', () => {
      const v = window.prompt(`Live synced listings allowed for ${u.shop || u.name}. Whole number 0 to 10000, or empty for the default (100).`, st.capOverride === null ? '' : String(st.capOverride));
      if (v === null) return;
      const cap = v.trim() === '' ? null : Number(v.trim());
      if (cap !== null && !(Number.isInteger(cap) && cap >= 0 && cap <= 10000)) { window.alert('Use a whole number from 0 to 10000.'); return; }
      confirm({ title: `Set the limit to ${cap === null ? 'the default (100)' : num(cap)}?`, yes: 'Set limit', done: again, lines: ['Listings already live stay up. New synced items stop going live once the limit is reached.'],
        async run(reason) { const r = await api({ op: 'storeCap', uid, cap, reason }); return { title: 'Limit changed', lines: [`${r.before === null ? 'Default' : num(r.before)} → ${r.after === null ? 'Default' : num(r.after)}`] }; } });
    });
    return card(`Connected stores (${num(st.stores.length)})`, el('div', null,
      el('p', { className: 'm', textContent: `Synced listings live: ${num(st.live)} · Limit: ${limit}` }), change,
      rows.length ? el('ul', { className: 'rows' }, rows) : note('No store connected.'),
      diffs.length ? [el('h3', { textContent: 'Source price changed (TeeBox price kept)' }), el('ul', { className: 'rows' }, diffs)] : ''));
  }

  function user(body, uid) {
    const load = async (fresh) => {
      let d; try { d = await api({ op: 'user', uid, ...(fresh ? { fresh: true } : {}) }); } catch (e) { body.replaceChildren(el('a', { href: '#users', className: 'crumb', textContent: 'All users' }), note(/not-found/.test(e.code || '') ? 'That account no longer exists.' : 'Couldn\'t load this account. Please try again.')); return; }
      const u = d.user; const open = [...d.sold, ...d.bought].filter((o) => o.open); const up = d.listings.filter((l) => l.canPull);
      const openList = () => el('ul', { className: 'fails' }, open.map((o) => el('li', { textContent: `${o.title}, ${usd(o.cents)}, ${o.state.toLowerCase()} (${d.sold.includes(o) ? 'they sold it' : 'they bought it'})` })));
      const again = () => load(true);
      const acts = [];
      if (!u.banned && !u.admin) acts.push(btn('Ban account', 'danger', () => confirm({ title: `Ban ${u.name}?`, yes: 'Ban account', danger: true, done: again,
        lines: ['They can\'t sign in, list, buy or message. They get an email with your reason.', up.length ? `${plural(up.length, 'listing')} will come down. Unbanning puts them back.` : 'They have no listings up.',
          ...(open.length ? [el('div', { className: 'warn' }, el('strong', { textContent: `${plural(open.length, 'open order')} won't be touched:` }), openList(), el('p', { textContent: d.sold.some((o) => o.open) ? 'They won\'t be able to sign in to print a label or add tracking, so you\'ll need to follow up.' : 'Follow up with the seller if needed.' }))] : [])],
        async run(reason) { const r = await api({ op: 'ban', uid, reason }); return { title: r.already ? 'This account was already banned' : 'Account banned', lines: [`${plural(r.pulled, 'listing')} came down.`, r.failed ? `${plural(r.failed, 'listing')} couldn't be pulled. Open the account and pull them by hand.` : null,
          r.already ? null : r.emailed ? 'They were emailed.' : 'The email wasn\'t sent. They may have no email address.', r.openOrders ? `${plural(r.openOrders, 'open order')} left as they were. Please check on them.` : null].filter(Boolean) }; } })));
      if (u.banned) acts.push(btn('Unban account', 'primary', () => confirm({ title: `Unban ${u.name}?`, yes: 'Unban account', done: again, lines: ['They can sign in, list, buy and message again. Listings this ban took down go back to where they were. They aren\'t emailed.'],
        async run(reason) { const r = await api({ op: 'unban', uid, reason }); return { title: 'Account unbanned', lines: [`${plural(r.restored, 'listing')} put back.`, r.failed ? `${plural(r.failed, 'listing')} couldn't go back. They're still under Removed.` : null, r.signIn ? null : 'Sign-in was already turned off before this ban, so it stays off.'].filter(Boolean) }; } })));
      if (!u.banned) acts.push(btn(u.featured ? 'Remove from Featured Shops' : 'Make Featured Shop', '', () => confirm({ title: u.featured ? `Remove ${u.shop || u.name} from Featured Shops?` : `Make ${u.shop || u.name} a Featured Shop?`, yes: u.featured ? 'Remove' : 'Make featured', done: again,
        lines: [u.featured ? 'Their logo leaves the Featured Shops band on the home page. Their listings stay up.' : 'They join the Featured Shops band on the home page, at the end. Their name shows until a logo is added.'],
        async run(reason) { await api({ op: 'feature', uid, on: !u.featured, reason }); return { title: u.featured ? 'Removed from Featured Shops' : 'Now a Featured Shop', lines: ['The home page shows this the next time it loads.'] }; } })));
      const fact = (k, v) => el('div', null, el('dt', { textContent: k }), el('dd', null, v));
      const refund = (o) => confirm({ title: 'Refund this order?', yes: `Refund ${usd(o.totalCents)}`, danger: true, done: again,
        lines: [el('p', null, el('strong', { textContent: o.title }), `, ${o.state.toLowerCase()}`), `The buyer gets ${usd(o.totalCents)} back, including shipping. This can't be undone.`,
          'The buyer and the seller are both emailed. If it never shipped, the listing goes back on sale.', ...(recent.ok() ? [] : ['Google will ask you to sign in again first.'])],
        async run(reason, say) {
          if (!recent.ok()) {
            say('Waiting for sign-in…');
            try { await recent.again(); } catch (_e) { throw new Error('You need to sign in again with this same Google account. Nothing was refunded.'); }
            say('Refunding…');
          }
          const r = await api({ op: 'refund', orderId: o.id, reason }); return { title: r.busy ? 'A refund is already running' : r.already ? 'This order was already refunded' : `Refunded ${usd(r.cents)}`, lines: [r.busy ? 'Check this account again in a minute.' : r.relisted ? 'The listing is back on sale.' : 'The listing did not go back on sale.'] };
        } });
      const order = (o) => el('li', { className: o.open ? 'open' : '' }, el('div', { className: 't' }, itemLink(o.listingId, o.title), o.open ? tag('open order') : '', el('div', { className: 'm' }, `${o.state} · ${day(o.at)} · `, userLink(o.otherId, o.other))), el('div', { className: 'p' }, usd(o.cents), o.canRefund ? el('div', null, btn('Refund', 'small', () => refund(o), 'Refund ' + o.title)) : ''));
      const orders = (title, rows, empty) => card(title, rows.length ? el('ul', { className: 'rows' }, rows.map(order)) : note(empty));
      body.replaceChildren(...[el('a', { href: '#users', className: 'crumb', textContent: 'All users' }),
        el('div', { className: 'who' }, el('h2', null, u.name, ...flags(u)), el('div', { className: 'acts' }, acts)),
        u.admin && !u.banned ? note('This is an admin account. Admins can\'t ban each other.') : null,
        u.banned ? el('div', { className: 'warn' }, el('strong', { textContent: `Banned ${day(u.bannedAt)}` }), el('p', { textContent: u.banReason ? 'Reason: ' + u.banReason : 'No reason recorded.' })) : null,
        u.banned && open.length ? el('div', { className: 'warn' }, el('strong', { textContent: `${plural(open.length, 'open order')} to check on:` }), openList()) : null,
        el('dl', { className: 'facts' }, fact('Email', u.email || '–'), fact('Shop', u.shop || '–'), fact('Joined', day(u.joined)), fact('Payouts', u.payouts), fact('Featured Shop', u.featured ? 'Yes' : 'No'), fact('Sold', num(u.sold)), fact('Purchases', num(u.purchases)),
          fact('Profile', el('a', { href: '/?seller=' + encodeURIComponent(uid), target: '_blank', rel: 'noopener', textContent: 'Open shop' }))),
        stores(u.stores, u, again, uid),
        el('div', { className: 'two even' }, orders(`Orders sold (${num(d.sold.length)})`, d.sold, 'Nothing sold yet.'), orders(`Orders bought (${num(d.bought.length)})`, d.bought, 'Nothing bought yet.'),
          card(`Reports against them (${num(d.reports.length)})`, d.reports.length ? el('ul', { className: 'rows' }, d.reports.map((r) => el('li', null, el('div', { className: 't' }, el('strong', { textContent: r.reason || 'No reason given' }), r.details ? el('div', { textContent: r.details }) : '', el('div', { className: 'm', textContent: `${r.type} · ${r.status} · ${day(r.at)}` }))))) : note('None.')),
          card('Admin history', d.history.length ? el('ul', { className: 'rows' }, d.history.map(actionItem)) : note('Nothing yet.'))),
        el('h2', { className: 'gap', textContent: `Listings (${num(d.listings.length)})` }), d.listings.length ? table(listingCols(again), d.listings.slice(0, 100)) : note('No listings.'),
        d.listings.length > 100 ? btn('See all in Inventory', '', () => { Object.assign(inv, { q: '', status: '', seller: uid, cat: '', min: '', max: '', featured: false, from: '', to: '', offset: 0 }); go('inventory'); }) : null].filter(Boolean));
    };
    body.replaceChildren(note('Loading')); load();
  }

  // ── Activity ─────────────────────────────────────────────────────────────
  function activity(body) {
    const ul = el('ul', { className: 'rows' }); const more = btn('Show older', '', () => load()); let last = 0;
    async function load() {
      more.disabled = true;
      try {
        const d = await api({ op: 'activity', before: last || undefined });
        ul.append(...d.rows.map(actionItem)); last = d.rows.length ? d.rows[d.rows.length - 1].at : last; more.hidden = !d.more;
        body.replaceChildren(el('section', { className: 'card first' }, ul.children.length ? ul : note('Nothing yet.')), more);
      } catch (_e) { body.replaceChildren(note('Couldn\'t load activity. Please try again.')); }
      more.disabled = false;
    }
    body.replaceChildren(note('Loading')); load();
  }
  return { inventory, popular, users, user, activity };
}

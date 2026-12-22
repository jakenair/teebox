// feed-rank.js — "For You" home-feed ranking (2026-11-17).
//
// A weighted score per listing, tuned ONLY in js/feed-rank-config.js:
//   score = fresh·freshness + affinity·match + popularity·likes
//           + explore·seededRandom − quality·penalties − seen·exposure
// then a variety pass: caps per seller and per kind of item, and the mix of
// the first 24 cards (cfg.diversity, cfg.top).
//
// Runs entirely on the client over listings the page already loads (the
// whole active catalog), so it adds no request and no server. The pure core
// (rank/score/buildProfile/diversify) is exported for node tests; the browser
// glue below it keeps the per-device signal log, the visit seed and the
// impression/click logging.
//
// Guarantees, whatever the weights:
//   - never the viewer's own listings, sold, sold-out, removed, held or
//     currently-reserved (pending with a live window) listings
//   - stable within a visit: the seed and the buyer profile are frozen for the
//     page load, so re-renders and infinite scroll never reshuffle
(function (root) {
  'use strict';

  const DAY = 86400000;

  // ── tiny helpers ──────────────────────────────────────────────────────
  function toMs(v) {
    if (!v) return 0;
    if (typeof v === 'number') return v;
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (typeof v.seconds === 'number') return v.seconds * 1000;
    if (typeof v === 'string') { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; }
    return 0;
  }
  // 32-bit string hash → [0, 1). Deterministic per (seed, id).
  function hash01(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    return (h1 >>> 0) / 4294967296;
  }
  const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();
  // Category key used for matching: the precise spec category (driver,
  // putter, iron-set …) when the seller picked one, else the broad cat.
  function catKey(p) {
    const sc = lc(p && p.specCategory);
    return (sc && sc !== 'other') ? sc : lc(p && p.cat);
  }
  // The kind of item a buyer would call it, for the variety rules. Sellers
  // leave the club type blank or on "other", so the title is the fallback.
  function groupOf(p) {
    const cat = lc(p && p.cat), sc = lc(p && p.specCategory);
    if (cat && cat !== 'clubs') return cat;
    const read = (t) => /putter/.test(t) ? 'putter' : /wedge/.test(t) ? 'wedge' : /driver/.test(t) ? 'driver'
      : /fairway|hybrid|rescue|\bwood\b/.test(t) ? 'wood' : /iron/.test(t) ? 'iron' : '';
    return (sc && sc !== 'other' && read(sc)) || read(lc(p && (p.title || p.name))) || 'club';
  }
  // On sale, but a buyer tapping it now would be stopped: every unit is in
  // someone's checkout, or it has no price. Stays in the feed, never up top.
  function buyableNow(p) {
    const left = Math.max(1, Number(p.quantity || 1)) - Math.max(0, Number(p.quantitySold || 0)) - Math.max(0, Number(p.quantityReserved || 0));
    return left > 0 && askOf(p) > 0;
  }
  function flexOf(p) { return lc(p && p.specs && p.specs.flex); }
  function askOf(p) { const n = Number(p && p.ask); return Number.isFinite(n) && n > 0 ? n : 0; }

  // ── eligibility (hard rules, not weights) ─────────────────────────────
  function isEligible(p, uid, now) {
    if (!p || p.id == null) return false;
    const st = p.status || 'active';
    if (st !== 'active' && st !== 'pending') return false;
    if (uid && p.sellerId && String(p.sellerId) === String(uid)) return false;
    const qty = Math.max(1, Number(p.quantity || 1));
    if (Math.max(0, Number(p.quantitySold || 0)) >= qty) return false;
    // Reserved for someone's checkout right now. A pending whose window has
    // lapsed is buyable again (the r179 rule) and stays eligible.
    if (st === 'pending') {
      const pu = toMs(p.pendingUntil);
      if (!pu || pu > now) return false;
    }
    return true;
  }

  // ── buyer profile from logged signals ─────────────────────────────────
  // events: [{t, k, cat, sc, brand, ask, flex, q}] — k ∈ view|favorite|
  // message|savedSearch|search|cartAdd. Search events carry only q and are
  // resolved against the catalog (the listings that text would find).
  function buildProfile(events, catalog, now, cfg) {
    const S = cfg.signals || {};
    const hl = Math.max(1, Number(S.signalHalfLifeDays || 21)) * DAY;
    const cat = new Map(), brand = new Map(), flex = new Map();
    let pw = 0, ps = 0, ps2 = 0, n = 0;
    const add = (m, k, w) => { if (k) m.set(k, (m.get(k) || 0) + w); };
    const absorb = (a, w) => {
      add(cat, a.sc && a.sc !== 'other' ? lc(a.sc) : lc(a.cat), w);
      if (a.sc && a.sc !== 'other' && a.cat) add(cat, lc(a.cat), w * 0.4);
      add(brand, lc(a.brand), w);
      add(flex, lc(a.flex), w);
      const ask = Number(a.ask);
      if (Number.isFinite(ask) && ask > 0) { const x = Math.log(ask); pw += w; ps += w * x; ps2 += w * x * x; }
    };
    for (const e of events || []) {
      if (!e || !e.k) continue;
      const base = Number(S[e.k] || 0);
      if (!base) continue;
      const age = Math.max(0, now - Number(e.t || now));
      const w = base * Math.pow(0.5, age / hl);
      if (w < 0.01) continue;
      n++;
      if (e.k === 'search') {
        const q = lc(e.q);
        if (q.length < 2) continue;
        const hits = (catalog || []).filter((p) =>
          (lc(p.brand) + ' ' + lc(p.title || p.name) + ' ' + lc(p.cat) + ' ' + lc(p.specCategory)).includes(q)).slice(0, 8);
        hits.forEach((p) => absorb({cat: p.cat, sc: p.specCategory, brand: p.brand, flex: flexOf(p), ask: p.ask}, w / hits.length));
      } else {
        absorb(e, w);
      }
    }
    if (!n) return null;
    const norm = (m) => {
      let max = 0; m.forEach((v) => { if (v > max) max = v; });
      const out = new Map(); if (max > 0) m.forEach((v, k) => out.set(k, v / max));
      return out;
    };
    let price = null;
    if (pw >= 1.5) {
      const mu = ps / pw;
      const sd = Math.sqrt(Math.max(0, ps2 / pw - mu * mu));
      price = {mu, sd: Math.max(0.35, sd)};
    }
    return {cat: norm(cat), brand: norm(brand), flex: norm(flex), price, events: n};
  }

  function affinity(p, prof, cfg) {
    if (!prof) return 0;
    const A = cfg.affinity || {};
    let num = 0, den = 0;
    if (prof.cat.size) {
      const k = catKey(p);
      const v = Math.max(prof.cat.get(k) || 0, (prof.cat.get(lc(p.cat)) || 0) * 0.6);
      num += (A.category || 0) * v; den += (A.category || 0);
    }
    if (prof.brand.size) { num += (A.brand || 0) * (prof.brand.get(lc(p.brand)) || 0); den += (A.brand || 0); }
    if (prof.price && askOf(p)) {
      const z = (Math.log(askOf(p)) - prof.price.mu) / prof.price.sd;
      num += (A.price || 0) * Math.exp(-0.5 * z * z); den += (A.price || 0);
    }
    if (prof.flex.size && flexOf(p)) { num += (A.flex || 0) * (prof.flex.get(flexOf(p)) || 0); den += (A.flex || 0); }
    return den > 0 ? num / den : 0;
  }

  // Median ask of same brand+category peers, excluding the listing itself.
  // 2.6.8 (scroll smoothness): each group's asks are sorted ONCE; a
  // listing's "others" median is read by index instead of re-filtering and
  // re-sorting the group for every listing (that was O(n·k log k) per rank,
  // and the feed re-ranks on every page it fetches). Same numbers out.
  function peerIndex(items) {
    const g = new Map();
    for (const p of items) {
      const a = askOf(p); if (!a || !lc(p.brand)) continue;
      const k = lc(p.brand) + '|' + catKey(p);
      if (!g.has(k)) g.set(k, {asks: [], own: new Map()});
      const e = g.get(k); e.asks.push(a);
      const id = String(p.id); e.own.set(id, (e.own.get(id) || []).concat(a));
    }
    g.forEach((e) => e.asks.sort((x, y) => x - y));
    return g;
  }
  function peerMedian(p, idx, minPeers) {
    const e = idx.get(lc(p.brand) + '|' + catKey(p));
    if (!e) return 0;
    // "Others" = the group minus every entry carrying this listing's id.
    const mine = e.own.get(String(p.id)) || [];
    const n = e.asks.length - mine.length;
    if (n < minPeers) return 0;
    if (!mine.length) {
      const m = n >> 1;
      return n % 2 ? e.asks[m] : (e.asks[m - 1] + e.asks[m]) / 2;
    }
    // Rare (a listing in its own group): drop its entries, then take the median.
    const others = e.asks.slice(); mine.forEach((a) => others.splice(others.indexOf(a), 1));
    const m = n >> 1;
    return n % 2 ? others[m] : (others[m - 1] + others[m]) / 2;
  }

  function qualityPenalty(p, ctx) {
    const Q = ctx.cfg.quality || {};
    let pen = 0; const why = [];
    if (!lc(p.brand)) { pen += Q.noBrandPenalty || 0; why.push('no-brand'); }
    const O = Q.overpriced || {};
    const est = Number(p.priceEstimate && p.priceEstimate.mid) || peerMedian(p, ctx.peers, O.minPeers || 3);
    if (est > 0 && askOf(p)) {
      const ratio = askOf(p) / est;
      if (ratio > (O.ratio || 1.6)) { pen += Math.min(O.maxPenalty || 1, ratio - (O.ratio || 1.6)); why.push('overpriced'); }
    }
    const ageDays = (ctx.now - toMs(p.createdAt)) / DAY;
    if (ageDays > (Q.staleDays || 45) && !(Number(p.watchlistCount) > 0)) { pen += Q.stalePenalty || 0; why.push('stale'); }
    return {pen, why};
  }

  // 2026-12-22: 0..1, higher = better-looking, better-quality gear (cfg.appeal).
  function appeal(p, cfg) {
    const A = cfg.appeal; if (!A) return 0;
    const S = A.shares || {};
    const condMap = A.condition || {}; const c = lc(p.condition || p.cond);
    const cond = Object.prototype.hasOwnProperty.call(condMap, c) ? Number(condMap[c]) || 0 : 0.3;
    const hay = lc(p.brand) + ' ' + lc(p.title || p.name);
    const brand = (A.brands || []).some((b) => hay.indexOf(b) >= 0) ? 1 : 0;
    const price = Math.min(1, Math.log1p(askOf(p)) / Math.log1p(Math.max(1, A.priceForFull || 500)));
    const nPhotos = Array.isArray(p.photos) ? p.photos.length : (Array.isArray(p.imgs) ? p.imgs.length : (p.img || p.photo ? 1 : 0));
    const photos = Math.min(1, nPhotos / Math.max(1, A.photosForFull || 4));
    return (S.condition || 0) * cond + (S.brand || 0) * brand + (S.price || 0) * price + (S.photos || 0) * photos;
  }

  function score(p, ctx) {
    const cfg = ctx.cfg, W = cfg.weights || {};
    const created = toMs(p.createdAt);
    const ageDays = created ? Math.max(0, (ctx.now - created) / DAY) : 365;
    const fresh = Math.pow(0.5, ageDays / Math.max(0.5, cfg.freshHalfLifeDays || 4));
    const aff = affinity(p, ctx.profile, cfg);
    const likes = Math.max(0, Number(p.watchlistCount || 0));
    const P = cfg.popularity || {}, vs = Math.min(1, Math.max(0, Number(P.viewsShare) || 0));
    const sat = (n, full) => Math.min(1, Math.log1p(Math.max(0, Number(n) || 0)) / Math.log1p(full));
    const pop = (1 - vs) * sat(likes, P.likesForFull || 8) + vs * sat(p.views7d, P.viewsForFull || 12);
    const explore = hash01(String(ctx.seed) + ':' + String(p.id));
    const q = qualityPenalty(p, ctx);
    const E = cfg.exposure || {};
    const seenN = (ctx.seen && ctx.seen[String(p.id)]) || 0;
    const seen = Math.min(E.maxPenalty || 0.8, seenN * (E.perImpression || 0.12));
    const parts = {
      fresh: (W.fresh || 0) * fresh,
      affinity: (W.affinity || 0) * aff,
      popularity: (W.popularity || 0) * pop,
      explore: (W.explore || 0) * explore,
      appeal: (W.appeal || 0) * appeal(p, cfg),
      quality: -(W.quality || 0) * q.pen,
      seen: -(W.seen || 0) * seen,
    };
    const total = parts.fresh + parts.affinity + parts.popularity + parts.explore + parts.appeal + parts.quality + parts.seen;
    return {score: total, parts, why: q.why};
  }

  // Greedy re-rank: walk the scored list, always taking the best remaining
  // listing that breaks no rule in cfg.diversity / cfg.top. When every
  // remaining listing breaks one, take the mildest break.
  // Listings sharing (seller, category, kind, buyable) are equally allowed or
  // blocked at any step, so only the front of each such queue is compared
  // (2.6.8 scroll smoothness: no rescan of the whole pool per card).
  // Discovery slots take the least-seen listing from below `fromRank` instead
  // of the best-scored one, under the same rules.
  function diversify(sorted, cfg, o) {
    const D = cfg.diversity || {}, T = cfg.top || {}, X = cfg.discovery || {};
    const ctx = o || {}, seen = ctx.seen || {}, personal = !!ctx.profile;
    const sW = Math.max(2, D.sellerWindow || 12), gW = Math.max(2, D.window || 6);
    const topN = T.size || 0, caps = T.caps || {}, lead = new Set(T.lead || []), always = new Set(T.alwaysCap || []);
    const from = Math.max(0, X.fromRank || 24);
    const slots = new Set(sorted.length > from && ctx.seed != null ? (X.slots || []) : []);
    const queues = new Map();
    sorted.forEach((p, idx) => {
      const e0 = {s: String(p.sellerId || ''), c: lc(p.cat), g: groupOf(p), ok: buyableNow(p)};
      const k = e0.s + '\u0000' + e0.c + '\u0000' + e0.g + '\u0000' + e0.ok;
      let e = queues.get(k); if (!e) { e = Object.assign(e0, {q: [], h: 0}); queues.set(k, e); }
      e.q.push(idx);
    });
    let live = Array.from(queues.values());
    const out = [], keys = [], used = {};
    const tally = (n, f) => { const m = new Map(); for (let i = Math.max(0, keys.length - n + 1); i < keys.length; i++) { const v = keys[i][f]; m.set(v, (m.get(v) || 0) + 1); } return m; };
    while (out.length < sorted.length) {
      const k = out.length, top = k < topN;
      const nS = tally(sW, 's'), nG = tally(gW, 'g'), nC = tally(gW, 'c');
      const mS = k >= (D.lateFrom || Infinity) ? (D.lateMaxPerSeller || 4) : (D.maxPerSeller || 2);
      // Higher = worse. 0 breaks nothing.
      const broken = (e) => {
        if (top && !e.ok) return 64;
        let v = 0;
        if (top && caps[e.g] && (used[e.g] || 0) >= caps[e.g] && (!personal || always.has(e.g))) v += 32;
        if ((nS.get(e.s) || 0) >= mS) v += 16;
        if ((nC.get(e.c) || 0) >= (D.maxPerCategory || 4)) v += 4;
        if (!personal && (nG.get(e.g) || 0) >= (D.maxPerGroup || 2)) v += 2;
        if (top && !personal && k % 4 !== 3 && !lead.has(e.g)) v += 8;
        return v;
      };
      let best = null, bV = Infinity, bI = Infinity;
      for (const e of live) { const v = broken(e), at = e.q[e.h]; if (v < bV || (v === bV && at < bI)) { best = e; bV = v; bI = at; } }
      let at = bI;
      if (slots.has(k)) {
        let dS = Infinity, dH = Infinity, hit = null;
        for (const e of live) {
          if (broken(e) > bV) continue;
          for (let i = e.h; i < e.q.length; i++) {
            if (e.q[i] < from) continue;
            const id = String(sorted[e.q[i]].id), n = seen[id] || 0;
            if (n > dS) continue;
            const h = hash01(ctx.seed + '#d' + id);
            if (n < dS || h < dH) { dS = n; dH = h; hit = e; at = e.q[i]; }
          }
        }
        if (hit) best = hit; else at = bI;
      }
      if (at === best.q[best.h]) best.h++; else best.q.splice(best.q.indexOf(at, best.h), 1);
      if (best.h >= best.q.length) live = live.filter((e) => e !== best);
      out.push(sorted[at]); keys.push(best);
      if (top) used[best.g] = (used[best.g] || 0) + 1;
    }
    return out;
  }

  /**
   * Rank listings for the home feed.
   * @param {Array} items listings (already filtered by the active chips/price/etc.)
   * @param {{uid?:string, now?:number, seed?:string, profile?:object|null,
   *          seen?:Object<string,number>, cfg?:object, catalog?:Array}} o
   * @return {{list: Array, meta: Map<string,{pos:number,score:number,parts:object}>, mode: string}}
   */
  function rank(items, o) {
    const cfg = o.cfg || root.TB_FEED_CONFIG;
    const now = o.now || Date.now();
    const elig = (items || []).filter((p) => isEligible(p, o.uid, now));
    const ctx = {cfg, now, seed: o.seed || '0', profile: o.uid ? (o.profile || null) : null,
      // Peers = ACTIVE listings only, so the boot paint (active-only query)
      // and the full load (which also holds pending) price-compare alike.
      seen: o.seen || {}, peers: peerIndex((o.catalog || items || []).filter((p) => (p.status || 'active') === 'active'))};
    const scored = elig.map((p) => ({p, s: score(p, ctx)}));
    // Ties (identical scores are rare) break on the seeded hash, never on
    // array order, so the result doesn't depend on how the data arrived.
    scored.forEach((x) => { x.t = hash01(ctx.seed + String(x.p.id)); });
    scored.sort((a, b) => (b.s.score - a.s.score) || (a.t - b.t));
    const list = diversify(scored.map((x) => x.p), cfg, ctx);
    const byId = new Map(scored.map((x) => [String(x.p.id), x.s]));
    const meta = new Map();
    list.forEach((p, i) => { const s = byId.get(String(p.id)); meta.set(String(p.id), {pos: i, score: Math.round(s.score * 1000) / 1000, parts: s.parts}); });
    return {list, meta, mode: ctx.profile ? 'personal' : 'default'};
  }

  const api = {rank, score, buildProfile, diversify, groupOf, buyableNow, isEligible, affinity, hash01, catKey, _toMs: toMs};

  // ── browser glue ──────────────────────────────────────────────────────
  if (typeof root.localStorage !== 'undefined' || typeof root.document !== 'undefined') {
    const LS = {
      get(k, d) { try { const v = root.localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_e) { return d; } },
      set(k, v) { try { root.localStorage.setItem(k, JSON.stringify(v)); } catch (_e) { /* private mode / full */ } },
    };
    const cfg = () => root.TB_FEED_CONFIG || {};
    const UID_KEY = 'tb_feed_uid', SEED_KEY = 'tb_feed_visit', SEEN_KEY = 'tb_feed_seen_v1';
    const sigKey = (uid) => 'tb_feed_sig_v1:' + uid;

    // The signed-in uid as last known on this device, so the boot-time first
    // paint (before Firebase auth restores) ranks exactly like the full load.
    api.setUid = function (uid) {
      try { if (uid) root.localStorage.setItem(UID_KEY, String(uid)); else root.localStorage.removeItem(UID_KEY); } catch (_e) {}
    };
    api.knownUid = function () {
      const u = root.CURRENT_USER && root.CURRENT_USER.uid;
      if (u) return u;
      if (root.__authResolved && !root.CURRENT_USER) return null;
      try { return root.localStorage.getItem(UID_KEY) || null; } catch (_e) { return null; }
    };

    // One seed per visit: kept while the user is active, replaced after
    // visitIdleMinutes of inactivity.
    function visitSeed(now) {
      const idle = (cfg().visitIdleMinutes || 30) * 60000;
      const v = LS.get(SEED_KEY, null);
      if (v && v.seed && now - Number(v.last || 0) < idle) { v.last = now; LS.set(SEED_KEY, v); return v.seed; }
      const seed = Math.floor(Math.random() * 1e9).toString(36) + now.toString(36);
      LS.set(SEED_KEY, {seed, last: now});
      return seed;
    }
    api.touchVisit = function () { const v = LS.get(SEED_KEY, null); if (v) { v.last = Date.now(); LS.set(SEED_KEY, v); } };

    // Cards seen during the visit `seed` don't count yet: a reload must not reshuffle.
    function loadSeen(now, seed) {
      const forget = (cfg().exposure && cfg().exposure.forgetDays || 4) * DAY;
      const raw = LS.get(SEEN_KEY, {});
      const out = {};
      Object.keys(raw || {}).forEach((id) => { const r = raw[id]; const n = r && now - r.t < forget ? (r.v === seed ? r.p || 0 : r.n) : 0; if (n) out[id] = n; });
      return out;
    }

    // Snapshot frozen for this page load (first call wins).
    let snap = null;
    function snapshot(uid, catalog) {
      const now = Date.now();
      if (snap && snap.uid === (uid || null)) return snap;
      const events = uid ? LS.get(sigKey(uid), []) : [];
      const seed = visitSeed(now);
      snap = {uid: uid || null, now, seed, seen: loadSeen(now, seed),
        profile: uid ? buildProfile(events, catalog || [], now, cfg()) : null};
      return snap;
    }

    let lastMeta = new Map(), lastMode = 'default';
    api.rankForHome = function (items, catalog) {
      const uid = api.knownUid();
      const s = snapshot(uid, catalog || items);
      const r = rank(items, {uid, now: s.now, seed: s.seed, profile: s.profile, seen: s.seen, cfg: cfg(), catalog: catalog || items});
      lastMeta = r.meta; lastMode = r.mode;
      return r.list;
    };
    api.metaFor = function (id) { return lastMeta.get(String(id)) || null; };
    api.mode = function () { return lastMode; };
    api.seed = function () { return snap ? snap.seed : null; };
    // r425 pull-to-refresh: a new rotation for this visit. Fresh seed, and
    // the frozen snapshot is dropped so the next rankForHome rebuilds it
    // (same algorithm, same profile inputs, new seeded order).
    api.reseed = function () {
      const now = Date.now();
      LS.set(SEED_KEY, {seed: Math.floor(Math.random() * 1e9).toString(36) + now.toString(36), last: now});
      snap = null;
    };
    // Test hook: drop the frozen snapshot (a new "page load").
    api._resetSnapshot = function () { snap = null; };

    // ── signal log (per signed-in user, this device) ──
    // logSignal('view', listing) / ('favorite', listing) / ('message', listing)
    // / ('cartAdd', listing) / ('search', {q}) / ('savedSearch', {cat, brand, ask})
    api.logSignal = function (kind, x) {
      try {
        const uid = api.knownUid();
        if (!uid || !x) return;
        const S = cfg().signals || {};
        if (!S[kind]) return;
        const e = {t: Date.now(), k: kind};
        if (kind === 'search') { e.q = String(x.q || '').slice(0, 60); if (e.q.trim().length < 2) return; }
        else {
          if (x.sellerId && String(x.sellerId) === String(uid)) return; // own listing says nothing
          e.cat = x.cat || null; e.sc = x.specCategory || x.sc || null; e.brand = x.brand || null;
          e.ask = Number(x.ask) || null; e.flex = (x.specs && x.specs.flex) || x.flex || null;
          if (x.id != null) e.id = String(x.id);
        }
        const key = sigKey(uid);
        const arr = LS.get(key, []);
        // One favorite per listing (hydrating likes from the server re-logs them).
        if (kind === 'favorite' && e.id && arr.some((y) => y.k === 'favorite' && y.id === e.id)) return;
        arr.push(e);
        LS.set(key, arr.slice(-(S.maxEvents || 300)));
      } catch (_e) { /* never throws */ }
    };

    // ── impressions + clicks ──
    // A card counts as seen at >= 50% visible for 600ms, once per page load.
    // Seen counts feed the exposure rule; batches go to PostHog for tuning.
    const seenThisLoad = new Set();
    let queue = [], flushTimer = null;
    function flush(beacon) {
      if (!queue.length) return;
      const items = queue; queue = [];
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      try {
        if (root.posthog && root.posthog.capture) {
          root.posthog.capture('feed_impressions', {
            items, mode: items[0].mode, seed: api.seed(), configVersion: cfg().version, count: items.length, host: root.location && root.location.hostname,
          }, beacon ? {transport: 'sendBeacon'} : undefined);
        }
      } catch (_e) {}
    }
    function noteImpression(id) {
      if (seenThisLoad.has(id)) return;
      seenThisLoad.add(id);
      const now = Date.now();
      const raw = LS.get(SEEN_KEY, {});
      const r = raw[id] || {n: 0}, v = api.seed();
      raw[id] = {n: r.n + 1, t: now, v, p: r.v === v ? r.p || 0 : r.n}; // p = count before this visit
      // Keep the map small: drop the oldest beyond 600 ids.
      const ids = Object.keys(raw);
      if (ids.length > 600) ids.sort((a, b) => raw[a].t - raw[b].t).slice(0, ids.length - 600).forEach((k) => delete raw[k]);
      LS.set(SEEN_KEY, raw);
      const m = api.metaFor(id);
      queue.push({id, pos: m ? m.pos : null, score: m ? m.score : null, mode: root.__feedSortMode || lastMode});
      if (queue.length >= 20) flush(false);
      else if (!flushTimer) flushTimer = setTimeout(() => flush(false), 8000);
    }
    api.observeGrid = function (grid) {
      if (!grid || grid.__feedObserved || !('IntersectionObserver' in root)) return;
      grid.__feedObserved = true;
      const timers = new Map();
      const io = new root.IntersectionObserver((entries) => {
        entries.forEach((en) => {
          const id = en.target.getAttribute('data-product-id');
          if (!id) return;
          if (en.isIntersecting && en.intersectionRatio >= 0.5) {
            if (!timers.has(en.target)) timers.set(en.target, setTimeout(() => { timers.delete(en.target); noteImpression(id); }, 600));
          } else if (timers.has(en.target)) { clearTimeout(timers.get(en.target)); timers.delete(en.target); }
        });
      }, {threshold: [0, 0.5]});
      const watch = (el) => { if (el && el.nodeType === 1 && el.matches('.product-card[data-product-id]') && !el.hasAttribute('data-boot')) io.observe(el); };
      Array.from(grid.children).forEach(watch);
      new root.MutationObserver((muts) => muts.forEach((m) => m.addedNodes.forEach(watch))).observe(grid, {childList: true});
      grid.addEventListener('click', (ev) => {
        const card = ev.target && ev.target.closest && ev.target.closest('.product-card[data-product-id]');
        if (!card || (ev.target.closest('.fav-btn'))) return;
        const id = card.getAttribute('data-product-id');
        const m = api.metaFor(id);
        try {
          root.posthog && root.posthog.capture && root.posthog.capture('feed_click', {
            id, pos: m ? m.pos : null, score: m ? m.score : null, parts: m ? m.parts : null,
            mode: root.__feedSortMode || lastMode, seed: api.seed(), configVersion: cfg().version,
          });
        } catch (_e) {}
      }, true);
      root.addEventListener('pagehide', () => flush(true));
      root.document.addEventListener('visibilitychange', () => { if (root.document.visibilityState === 'hidden') flush(true); });
    };
  }

  root.TBFeedRank = api;
  // Loaded async: if the feed already rendered without us (fell back to
  // Newest), re-render once so For You applies.
  if (root.__feedRankMissed && typeof root.buildProducts === 'function') {
    root.__feedRankMissed = false;
    setTimeout(() => { try { root.buildProducts(); } catch (_e) {} }, 0);
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);

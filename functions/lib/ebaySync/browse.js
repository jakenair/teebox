"use strict";
// Reading a seller's store through eBay's public Browse API (2026-12-17):
//   listSeller   every fixed-price golf listing of one seller, 200 per call
//   getItem      one listing in full
// Official API only, never a web page.
//
// BUDGET: eBay allows 5,000 calls a day for the whole app. The Bay Golf and
// Gimmie sync may use 3,600 of them and the checkout check is never limited,
// so connected stores get their own daily limit and their own counter
// (storeSyncBudget/{Pacific date}). They can't slow down the shops we already
// sync. Raise CALLS_PER_DAY only after eBay raises the app's limit.

const {verdict} = require("../ebayBrowse");

const API = "https://api.ebay.com";
const GOLF = "1513"; // Sporting Goods > Golf
const PAGE = 200;
const MAX_PAGES = 25; // 5,000 listings
const CALLS_PER_DAY = 800;

const dayKey = (now) => new Date(now).toLocaleDateString("en-CA", {timeZone: "America/Los_Angeles"});

/**
 * A client for one run. `left` is what today's limit still allows; every call
 * is counted before it is made. Calls are spaced half a second apart.
 */
async function client(deps) {
  const ref = deps.db.doc(`storeSyncBudget/${dayKey(deps.now())}`);
  const s = await ref.get();
  let left = Math.max(0, (deps.callsPerDay || CALLS_PER_DAY) - Number((s.exists && s.data().calls) || 0));
  let next = 0; let made = 0;

  async function get(path) {
    if (left <= 0) return {status: 0, body: null, why: "daily_limit"};
    left--; made++;
    const wait = Math.max(0, next - deps.now()); next = Math.max(deps.now(), next) + (deps.gapMs == null ? 500 : deps.gapMs);
    if (wait) await deps.sleep(wait);
    try {
      const r = await deps.fetch(API + path, {signal: AbortSignal.timeout(15000),
        headers: {"Authorization": "Bearer " + await deps.appToken(), "X-EBAY-C-MARKETPLACE-ID": "EBAY_US", "Accept": "application/json"}});
      let body = null;
      try { body = await r.json(); } catch (_e) { /* no body */ }
      return {status: r.status, body};
    } catch (_e) { return {status: 0, body: null, why: "ebay_unreachable"}; }
  }

  return {
    left: () => left,
    /** Write today's count. Call once at the end, also after a failure. */
    async settle() {
      if (made) await ref.set({calls: deps.FieldValue.increment(made), day: dayKey(deps.now()), expireAt: deps.at(deps.now() + 30 * 864e5)}, {merge: true});
      made = 0;
    },
    /**
     * All of a seller's fixed-price golf listings. `complete` is false when
     * anything went wrong: then nothing may be taken down because it's missing.
     */
    async listSeller(username) {
      const items = new Map(); let total = null;
      const filter = `sellers:{${username}},buyingOptions:{FIXED_PRICE}`;
      for (let p = 0; p < MAX_PAGES; p++) {
        const r = await get(`/buy/browse/v1/item_summary/search?category_ids=${GOLF}&filter=${encodeURIComponent(filter)}&limit=${PAGE}&offset=${p * PAGE}`);
        if (r.status !== 200 || !r.body) return {items: [...items.values()], total, complete: false, why: r.why || "HTTP " + r.status};
        // eBay drops a filter it can't read and then answers with everyone's items: never trust the filter alone.
        if ((r.body.warnings || []).length) return {items: [], total: null, complete: false, why: "filter_refused"};
        total = Number(r.body.total) || 0;
        const page = r.body.itemSummaries || [];
        for (const x of page) {
          const id = String(x.legacyItemId || (/^v1\|(\d{9,15})\|/.exec(x.itemId || "") || [])[1] || "");
          if (!/^\d{9,15}$/.test(id)) continue;
          if (String((x.seller || {}).username || "").toLowerCase() !== username.toLowerCase()) return {items: [], total: null, complete: false, why: "other_sellers"};
          const n = x.price && x.price.currency === "USD" ? Number(x.price.value) : NaN;
          items.set(id, {itemId: id, title: String(x.title || ""), priceCents: Number.isFinite(n) ? Math.round(n * 100) : null, photo: (x.image || {}).imageUrl || null});
        }
        if ((p + 1) * PAGE >= total || !page.length) {
          // Pages can shift while we read them; a short list is not proof that the rest is gone.
          return {items: [...items.values()], total, complete: items.size >= total, why: items.size >= total ? null : "short"};
        }
      }
      return {items: [...items.values()], total, complete: false, why: "too_many"};
    },
    /** @return {Promise<{state: "ok"|"gone"|"error", why: string, item?: object}>} */
    async getItem(id) {
      const r = await get(`/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(id)}`);
      // 11006: the listing has options (size, flex). It's there, but has no single item to read.
      const code = r.body && r.body.errors && r.body.errors[0] && Number(r.body.errors[0].errorId);
      if (r.status === 400 && code === 11006) return {state: "ok", why: "variations", variations: true};
      if (r.status === 0) return {state: "error", why: r.why};
      const v = verdict(r.status, r.body);
      return {...v, item: r.status === 200 ? r.body : undefined};
    },
  };
}

module.exports = {client, dayKey, CALLS_PER_DAY, PAGE};

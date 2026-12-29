"use strict";
// Stock check for a shop whose listings were imported from its PUBLIC Shopify product list (Blake's Golf Shop,
// 2026-12-23; before this it ran once a day from Jake's Mac). Rules, Jake 12-23:
//   - nothing available in the shop  -> the TeeBox listing comes OFF SALE (status removed, reason
//     seller_sold_elsewhere). It is never marked sold, no email goes out, nothing counts as a sale.
//   - the shop can't be read, its list looks short, or too many items look gone at once -> change nothing, alert.
//   - an item THIS CHECK took off sale that is available again -> back on sale. Never one that sold on TeeBox,
//     that the seller or an admin removed, or that was hidden / held for review when the check took it off.
//   - report only unless opsFlags/<flagDoc>.write === true.
// No money code is touched; checkout is not involved.

const crypto = require("node:crypto");

const STORES = Object.freeze([
  Object.freeze({key: "blake", name: "Blake's Golf Shop", uid: "9Kru2AOD7ldOqHmhGpKQLjhXYCl2",
    store: "https://blakesgolfshop.myshopify.com", ledger: "bulkUploads/blake_shopify_2026-12-21/rows",
    flagDoc: "opsFlags/blakeStockCheck", minProducts: 3000}),
  // 2026-12-28 (Jake): log only. Nothing changes until opsFlags/onintwoStockCheck.write is true.
  // 2026-12-29 (Jake): his limit is 25 a run (a smaller shop), not the default 40.
  Object.freeze({key: "onintwo", name: "On In Two", uid: "xsytteR8c8ZPNAU1f9gDFOyods23",
    store: "https://onintwo.com", ledger: "bulkUploads/onintwo_shopify_2026-12-27/rows",
    flagDoc: "opsFlags/onintwoStockCheck", minProducts: 1000, maxOff: 25}),
  // 2026-12-29 (Jake): log only first. 382 listings loaded 12-29 with no store check (his store refused the Mac).
  // minProducts is a floor until the first log run shows his real product count.
  Object.freeze({key: "sticksngrips", name: "Sticks & Grips", uid: "djKtG7jYaTah9c0M8RBUd66E0xf1",
    store: "https://shop.sticksngrips.com", ledger: "bulkUploads/sticksngrips_shopify_2026-12-29/rows",
    flagDoc: "opsFlags/sticksngripsStockCheck", minProducts: 300, maxOff: 25}),
]);
const OUR_REASON = "seller_sold_elsewhere";
// At most this many listings change in one run, each way. More than that at once is not a normal hour: stop and alert.
const MAX_OFF = 40;
const MAX_BACK = 40;
const PAGE = 250;
const MAX_PAGES = 60;

class StoreUnreachable extends Error {}
const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : Number(t) || 0);
const ledgerId = (handle) => crypto.createHash("sha1").update(String(handle)).digest("hex").slice(0, 24);

/** The shop's public product list -> handle/sku -> anything available? Throws StoreUnreachable. */
async function loadStore(store, getJson) {
  const byHandle = new Map();
  const bySku = new Map();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await getJson(`${store}/products.json?limit=${PAGE}&page=${page}`);
    if (!r || r.status !== 200 || !r.json || !Array.isArray(r.json.products)) {
      throw new StoreUnreachable(`product list page ${page} answered ${r ? r.status : "nothing"}`);
    }
    const ps = r.json.products;
    if (!ps.length) return {byHandle, bySku};
    for (const p of ps) {
      const avail = (p.variants || []).some((v) => v.available === true);
      byHandle.set(p.handle, avail);
      for (const v of p.variants || []) if (v.sku) bySku.set(String(v.sku), bySku.get(String(v.sku)) || v.available === true);
    }
  }
  throw new StoreUnreachable(`product list did not end after ${MAX_PAGES} pages`);
}

/** The product's own page: "available" | "out" | "gone" (404). Throws StoreUnreachable on anything else. */
async function productState(store, handle, getJson) {
  const r = await getJson(`${store}/products/${encodeURIComponent(handle)}.js`);
  if (r && r.status === 404) return "gone";
  if (!r || r.status !== 200 || !r.json) throw new StoreUnreachable(`product page answered ${r ? r.status : "nothing"}`);
  return r.json.available === true ? "available" : "out";
}

/**
 * One run for one shop.
 * deps: {db, FieldValue, vault (lib/listingVault), getJson(url) -> {status, json}, write: boolean, now()}
 * @return {Promise<object>} the report (also what is logged)
 */
async function runStore(S, deps) {
  const {db, FieldValue, vault, getJson} = deps;
  const write = deps.write === true;
  const out = {store: S.key, write, storeProducts: 0, checked: 0, stillForSale: 0, off: [], back: [], skipped: [], stoppedBy: null};
  const {byHandle, bySku} = await loadStore(S.store, getJson);
  out.storeProducts = byHandle.size;
  if (byHandle.size < S.minProducts) {
    out.stoppedBy = `the shop's list has ${byHandle.size} products (expected ${S.minProducts}+); nothing changed`;
    return out;
  }
  const inStore = (l) => {
    const h = l.shopifyHandle;
    const s = l.shopifySku ? String(l.shopifySku) : "";
    if (byHandle.has(h)) return byHandle.get(h) ? "available" : "out";
    if (s && bySku.has(s)) return bySku.get(s) ? "available" : "out";
    return "missing";
  };

  // ── on sale here, nothing available there ──
  const live = await db.collection(vault.PUBLIC).where("sellerId", "==", S.uid).where("status", "in", ["active", "pending"])
      .select("title", "ask", "status", "shopifyHandle", "shopifySku", "importedFrom", "quantitySold", "pendingUntil").get();
  const gone = [];
  for (const d of live.docs) {
    const l = d.data();
    if (l.importedFrom !== "shopify" || !l.shopifyHandle) continue;
    out.checked++;
    const st = inStore(l);
    if (st === "available") { out.stillForSale++; continue; }
    gone.push({d, l, why: st === "out" ? "out of stock on Shopify" : "not in the store list"});
  }
  const confirmed = [];
  for (const g of gone) {
    if (g.why === "not in the store list") {
      const st = await productState(S.store, g.l.shopifyHandle, getJson);
      if (st === "available") { out.stillForSale++; out.skipped.push({listingId: g.d.id, why: "product page still says available"}); continue; }
      g.why = st === "gone" ? "product page gone (404)" : "out of stock on Shopify (product page)";
    }
    confirmed.push(g);
  }

  // ── taken off by this check, available again ──
  const offSnap = await db.collection(vault.VAULT).where("sellerId", "==", S.uid).where("status", "==", "removed")
      .where("removedReason", "==", OUR_REASON).get();
  const backs = [];
  for (const d of offSnap.docs) {
    const l = d.data();
    if (!relistable(l)) continue;
    if (inStore(l) !== "available") continue;
    // the list said so; the product's own page must agree
    if (await productState(S.store, l.shopifyHandle, getJson) !== "available") continue;
    backs.push({d, l});
  }

  const maxOff = Number.isInteger(S.maxOff) && S.maxOff > 0 ? Math.min(S.maxOff, MAX_OFF) : MAX_OFF;
  if (confirmed.length > maxOff) {
    out.stoppedBy = `${confirmed.length} listings look out of stock at once (limit ${maxOff} a run); nothing changed`;
    out.wouldTakeOff = confirmed.slice(0, 60).map((g) => String(g.l.title).slice(0, 60));
    return out;
  }
  if (backs.length > MAX_BACK) {
    out.stoppedBy = `${backs.length} listings look back in stock at once (limit ${MAX_BACK} a run); nothing changed`;
    return out;
  }

  for (const g of confirmed) {
    const ref = db.collection(vault.PUBLIC).doc(g.d.id);
    let did = "would take off sale";
    if (write) {
      did = await vault.withOpen(db, g.d.id, () => db.runTransaction(async (tx) => {
        const cur = (await tx.get(ref)).data();
        if (!cur || cur.unavailable === true || cur.status === "sold" || cur.status === "removed" || Number(cur.quantitySold || 0) > 0) return "already sold or removed, left alone";
        if (cur.status === "pending" && ms(cur.pendingUntil) > deps.now()) return "mid-checkout, left alone";
        tx.update(ref, {status: "removed", removedReason: OUR_REASON, removedAt: FieldValue.serverTimestamp(),
          removedFrom: cur.status || "active", updatedAt: FieldValue.serverTimestamp(),
          shopifyGone: {why: g.why, via: "hourly-check", at: FieldValue.serverTimestamp()}});
        return "taken off sale";
      }), {sellerId: S.uid});
      if (did === "taken off sale") {
        await db.doc(`${S.ledger}/${ledgerId(g.l.shopifyHandle)}`).set({stage: "removed", soldOnShopify: true, soldWhy: g.why,
          removedAt: FieldValue.serverTimestamp()}, {merge: true}).catch(() => {});
      }
    }
    const rec = {listingId: g.d.id, title: String(g.l.title).slice(0, 70), price: g.l.ask, why: g.why, result: did};
    (/left alone/.test(did) ? out.skipped : out.off).push(rec);
  }

  for (const b of backs) {
    const ref = db.collection(vault.PUBLIC).doc(b.d.id);
    let did = "would put back on sale";
    if (write) {
      did = await vault.withOpen(db, b.d.id, () => db.runTransaction(async (tx) => {
        const cur = (await tx.get(ref)).data();
        if (!cur || cur.unavailable === true || !relistable(cur)) return "changed since it was read, left alone";
        tx.update(ref, {status: "active", removedReason: FieldValue.delete(), removedAt: FieldValue.delete(),
          removedFrom: FieldValue.delete(), shopifyGone: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp(),
          stockBack: {via: "hourly-check", at: FieldValue.serverTimestamp(), wasOff: cur.shopifyGone || null}});
        return "put back on sale";
      }), {sellerId: S.uid});
      if (did === "put back on sale") {
        await db.doc(`${S.ledger}/${ledgerId(b.l.shopifyHandle)}`).set({stage: "live", soldOnShopify: false,
          backAt: FieldValue.serverTimestamp()}, {merge: true}).catch(() => {});
      }
    }
    const rec = {listingId: b.d.id, title: String(b.l.title).slice(0, 70), price: b.l.ask, result: did};
    (/left alone/.test(did) ? out.skipped : out.back).push(rec);
  }
  return out;
}

/**
 * May this check put the listing back? Only one IT took off, from on sale, that never sold here.
 * A seller or admin removal has another removedReason (or no shopifyGone); a listing held for review was not
 * "active" when it came off (removedFrom), and one flagged since is no longer status "removed".
 */
function relistable(l) {
  return !!l && l.status === "removed" && l.removedReason === OUR_REASON && l.importedFrom === "shopify" && !!l.shopifyHandle &&
    !!l.shopifyGone && typeof l.shopifyGone.via === "string" && /^(daily-check|hourly-check|manual-check-1223)$/.test(l.shopifyGone.via) &&
    (l.removedFrom === "active" || l.removedFrom === "pending") && !(Number(l.quantitySold || 0) > 0) && !l.soldAt &&
    !l.removedBy; // an admin takedown stamps removedBy (and its own removedReason)
}

module.exports = {STORES, runStore, loadStore, productState, relistable, StoreUnreachable, MAX_OFF, MAX_BACK, OUR_REASON};

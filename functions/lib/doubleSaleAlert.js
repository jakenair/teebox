"use strict";
// Shopify double sale: the emails and ops alerts (2026-12-05; outcome 2026-12-11).
//
// When Shopify sync finds that a unit sold on TeeBox had already sold on the
// seller's Shopify store, lib/shopify/soldSync.js creates
// shopifyDoubleSales/{listingId}_{soldCount}. This module sends:
//   AT DETECTION (shopifyDoubleSaleAlert trigger; reconcile retries unsent ones)
//     1. one email to the founder ops address(es) (the same list opsAlertRelay
//        uses: OPS_ALERT_EMAIL plus the TeeBox mailbox),
//     2. one email to the seller ("please don't ship yet, we're re-checking"),
//     3. one opsAlert;
//   AT THE OUTCOME (shopifyDoubleSaleWorker; reconcile retries)
//     4. one email to the seller and one to ops saying what happened: the buyer
//        was paid back and the order cancelled, a person has to decide, or it
//        was a false alarm;
// each at most once per incident (a field per step on the record, a lease so
// two runs never overlap, and a Resend idempotency key per step).
//
// This file never pays anyone back and never changes an order. It READS orders
// (to name the TeeBox order in the first email) and reads the outcome from the
// incident record (test/unit/noMoneyIntegrations.test.js lists this file).
// The Shopify side is identified by the product as imported (title, product
// id, variant SKU), never by a Shopify order id: the app has no order scope and
// must not ask for one (founder, 2026-12-05).

const LEASE_MS = 2 * 60 * 1000;
const ORDERS_SHOWN = 5;
const SITE = "https://teeboxmarket.com";

const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : (Number(t) || 0));

function shopHandle(shopDomain) {
  const m = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/.exec(String(shopDomain || ""));
  return m ? m[1] : null;
}
function numericGid(gid) {
  const m = /\/(\d{1,20})$/.exec(String(gid || ""));
  return m ? m[1] : null;
}
function money(cents) {
  const c = Number(cents);
  return Number.isFinite(c) && c > 0 ? `$${(c / 100).toFixed(2)}` : "";
}
function when(msValue) {
  if (!msValue) return "";
  return new Date(msValue).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/** Orders for the listing, newest first; read-only. */
async function recentOrders(db, listingId) {
  const q = await db.collection("orders").where("listingId", "==", listingId).get();
  return q.docs.map((d) => {
    const o = d.data() || {};
    return {orderId: d.id, quantity: Number(o.quantity) || 1, amountCents: Number(o.amountCents) || 0, createdAtMs: ms(o.createdAt),
      status: String(o.status || ""), fulfillmentStatus: String(o.fulfillmentStatus || ""), refunded: o.refunded === true,
      livemode: o.livemode === true};
  }).sort((a, b) => b.createdAtMs - a.createdAtMs).slice(0, ORDERS_SHOWN);
}

/**
 * The Shopify product as we stored it at import (shopifyItems/{itemId}), used
 * to fill gaps in an incident record. Read-only. The alert identifies the item
 * on the Shopify side by product title, product id and variant SKU: the app
 * has no order scope, so there is never a Shopify order id (2026-12-05 ruling).
 */
async function importedProduct(db, itemId) {
  if (!itemId) return null;
  const s = await db.doc(`shopifyItems/${itemId}`).get();
  if (!s.exists) return null;
  const it = s.data() || {};
  const snap = it.snapshot || {};
  return {productGid: it.productGid || null, variantGid: it.variantGid || null, productTitle: snap.productTitle || "",
    variantTitle: snap.variantTitle || "", sku: snap.sku || ""};
}

/** Template context for both emails. Pure. `imported` fills fields the record lacks. */
function alertContext(rec, listing, orders, shopName, imported) {
  const imp = imported || {};
  const productGid = rec.productGid || imp.productGid || null;
  const variantGid = rec.variantGid || imp.variantGid || null;
  const productTitle = String(rec.productTitle || imp.productTitle || "").slice(0, 200);
  const variantTitleRaw = String(rec.variantTitle || imp.variantTitle || "").slice(0, 120);
  const variantTitle = variantTitleRaw === "Default Title" ? "" : variantTitleRaw;
  const sku = String(rec.sku || imp.sku || "").slice(0, 80);
  const handle = shopHandle(rec.shopDomain);
  const productNum = numericGid(productGid);
  const title = String((listing && (listing.title || listing.name)) || productTitle || "").slice(0, 200);
  return {
    incidentId: rec.id, listingId: rec.listingId, sellerId: rec.sellerId || "", itemTitle: title,
    listingUrl: rec.listingId ? `${SITE}/listing/${rec.listingId}` : "",
    shopName: shopName || "", shopDomain: rec.shopDomain || "", productTitle, variantTitle, sku,
    shopifyProductId: productNum || "", shopifyVariantId: numericGid(variantGid) || "",
    shopifyProductUrl: handle && productNum ? `https://admin.shopify.com/store/${handle}/products/${productNum}` : "",
    shopifyOrdersUrl: handle ? `https://admin.shopify.com/store/${handle}/orders` : "",
    shortfallUnits: Number(rec.shortfallUnits) || 1, shopifyAvailable: Number(rec.shopifyAvailable) || 0,
    detectedAt: when(rec.detectedAtMs),
    orders: orders.map((o) => ({orderId: o.orderId, quantity: o.quantity, amount: money(o.amountCents), when: when(o.createdAtMs),
      state: [o.status, o.fulfillmentStatus, o.refunded ? "refunded" : "", o.livemode ? "" : "test mode"].filter(Boolean).join(", ")})),
  };
}

async function takeLease(deps, ref, holder) {
  return deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) return null;
    const r = s.data();
    if (r.alertDoneAtMs) return null;
    if (r.alertLease && r.alertLease.holder !== holder && Number(r.alertLease.until) > deps.now()) return null;
    tx.update(ref, {alertLease: {holder, until: deps.now() + LEASE_MS}});
    return r;
  });
}

/**
 * Send whatever this incident's alert still lacks. Safe to repeat.
 * deps: db, now, holder, sendEmail(opts), template (the built ShopifyDoubleSale),
 *   opsRecipients: string[], sellerEmail(uid) -> string|null, opsAlert(sev, title, details), log
 * @return {Promise<"sent"|"partial"|"skipped">}
 */
async function sendDoubleSaleAlert(deps, incidentId) {
  const ref = deps.db.doc(`shopifyDoubleSales/${incidentId}`);
  const holder = deps.holder || "alert";
  const rec0 = await takeLease(deps, ref, holder);
  if (!rec0) return "skipped";
  const rec = {...rec0, id: incidentId};
  const done = {};
  let failed = false;
  const needImported = !(rec.productGid && rec.productTitle && rec.sku);
  const [lsnap, csnap, orders, imported] = await Promise.all([
    rec.listingId ? require("./listingVault").get(deps.db, rec.listingId) : Promise.resolve({exists: false}),
    rec.shopDomain ? deps.db.doc(`shopifyConnections/${rec.shopDomain}`).get() : Promise.resolve({exists: false}),
    rec.listingId ? recentOrders(deps.db, rec.listingId).catch(() => []) : Promise.resolve([]),
    needImported ? importedProduct(deps.db, rec.itemId).catch(() => null) : Promise.resolve(null),
  ]);
  const ctx = alertContext(rec, lsnap.exists ? lsnap.data() : null, orders, csnap.exists ? csnap.data().shopName : "", imported);
  const T = deps.template;

  if (!rec.opsEmailAtMs) {
    const to = (deps.opsRecipients || []).filter(Boolean);
    let ok = to.length > 0;
    for (let n = 0; n < to.length; n++) {
      try {
        await deps.sendEmail({to: to[n], subject: T.subject({...ctx, audience: "ops"}), react: T({...ctx, audience: "ops"}),
          category: "transactional", template: "ShopifyDoubleSale", tags: [{name: "kind", value: "double-sale-ops"}],
          idempotencyKey: `double-sale-ops-${incidentId}-${n}`});
      } catch (e) {
        ok = false;
        if (deps.log) deps.log.error("double sale: ops email failed", {incidentId, error: String((e && e.message) || "unexpected").slice(0, 120)});
      }
    }
    if (ok) done.opsEmailAtMs = deps.now(); else failed = true;
  }

  if (!rec.sellerEmailAtMs) {
    let email = null;
    try { email = rec.sellerId ? await deps.sellerEmail(rec.sellerId) : null; } catch (_e) { email = null; }
    if (!email) {
      done.sellerEmailAtMs = deps.now(); done.sellerEmailSkipped = "no_email";
    } else {
      try {
        await deps.sendEmail({to: email, uid: rec.sellerId, subject: T.subject({...ctx, audience: "seller"}), react: T({...ctx, audience: "seller"}),
          category: "transactional", template: "ShopifyDoubleSale", replyTo: "support@teeboxmarket.com",
          tags: [{name: "kind", value: "double-sale-seller"}], idempotencyKey: `double-sale-seller-${incidentId}`});
        done.sellerEmailAtMs = deps.now();
      } catch (e) {
        failed = true;
        if (deps.log) deps.log.error("double sale: seller email failed", {incidentId, error: String((e && e.message) || "unexpected").slice(0, 120)});
      }
    }
  }

  if (!rec.opsAlertAtMs) {
    // opsAlert never throws (functions/opsAlert.js).
    await deps.opsAlert("critical", "Shopify double sale: item sold on TeeBox and Shopify (re-checking Shopify in a few minutes)", {
      incidentId, listingId: rec.listingId, sellerId: rec.sellerId || null, shopDomain: rec.shopDomain || null,
      teeboxOrders: ctx.orders.map((o) => o.orderId).join(", ") || "none found",
      shopifyProductTitle: ctx.productTitle || null, shopifyProductId: ctx.shopifyProductId || null,
      shopifyVariantSku: ctx.sku || null, shopifyVariantId: ctx.shopifyVariantId || null,
      shortfallUnits: ctx.shortfallUnits, shopifyAvailable: ctx.shopifyAvailable});
    done.opsAlertAtMs = deps.now();
  }

  const complete = !failed && (rec.opsEmailAtMs || done.opsEmailAtMs) && (rec.sellerEmailAtMs || done.sellerEmailAtMs);
  await ref.update({...done, teeboxOrderIds: ctx.orders.map((o) => o.orderId), shopifyProductId: ctx.shopifyProductId || null,
    shopifyVariantSku: ctx.sku || null, alertLease: null,
    ...(complete ? {alertDoneAtMs: deps.now(), status: "alerted"} : {alertAttempts: (Number(rec.alertAttempts) || 0) + 1})});
  return complete ? "sent" : "partial";
}

/**
 * Which outcome message, if any, this incident is ready for. Pure.
 * @return {null|"refunded"|"manual"|"cleared"}
 */
function outcomeStage(rec) {
  if (!rec) return null;
  if (rec.confirmState === "cleared") return "cleared";
  if (rec.confirmState === "unreadable") return "manual";
  if (rec.refundState === "manual_required" || rec.refundState === "refund_failed") return "manual";
  if (rec.refundState === "refunded" && ["done", "not_needed", "failed"].includes(rec.undoState)) return "refunded";
  return null;
}

const MAX_OUTCOME_ATTEMPTS = 10;

/**
 * Tell the seller and ops how the incident ended. Safe to repeat; closes the
 * incident (open: false) once both are sent.
 * @return {Promise<"sent"|"partial"|"skipped">}
 */
async function sendOutcome(deps, incidentId) {
  const ref = deps.db.doc(`shopifyDoubleSales/${incidentId}`);
  const holder = deps.holder || "outcome";
  const rec0 = await deps.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const r = s.exists ? s.data() : null;
    if (!r || r.outcomeDoneAtMs || !outcomeStage(r)) return null;
    if (r.outcomeLease && r.outcomeLease.holder !== holder && Number(r.outcomeLease.until) > deps.now()) return null;
    tx.update(ref, {outcomeLease: {holder, until: deps.now() + LEASE_MS}});
    return r;
  });
  if (!rec0) return "skipped";
  const rec = {...rec0, id: incidentId};
  const stage = outcomeStage(rec);
  const [lsnap, csnap, imported] = await Promise.all([
    rec.listingId ? require("./listingVault").get(deps.db, rec.listingId) : Promise.resolve({exists: false}),
    rec.shopDomain ? deps.db.doc(`shopifyConnections/${rec.shopDomain}`).get() : Promise.resolve({exists: false}),
    importedProduct(deps.db, rec.itemId).catch(() => null),
  ]);
  const paidBack = stage === "refunded";
  const ctx = {...alertContext(rec, lsnap.exists ? lsnap.data() : null, [], csnap.exists ? csnap.data().shopName : "", imported),
    stage, orderId: rec.cancelledOrderId || (rec.teeboxOrderIds || [])[0] || "", amount: paidBack ? money(rec.refundAmountCents) : "",
    units: Number(rec.refundUnits) || Number(rec.shortfallUnits) || 1, undoState: rec.undoState || "", undoUnits: Number(rec.undoUnits) || 0,
    manualReason: rec.manualReason || rec.confirmWhy || (rec.refundState === "refund_failed" ? "refund_failed" : ""),
    paidBackBySeller: rec.refundedBySeller === true};
  const T = deps.template;
  const done = {};
  let failed = false;

  if (!rec.outcomeSellerEmailAtMs) {
    let email = null;
    try { email = rec.sellerId ? await deps.sellerEmail(rec.sellerId) : null; } catch (_e) { email = null; }
    if (!email) { done.outcomeSellerEmailAtMs = deps.now(); done.outcomeSellerEmailSkipped = "no_email"; } else {
      try {
        await deps.sendEmail({to: email, uid: rec.sellerId, subject: T.subject({...ctx, audience: "seller"}), react: T({...ctx, audience: "seller"}),
          category: "transactional", template: "ShopifyDoubleSale", replyTo: "support@teeboxmarket.com",
          tags: [{name: "kind", value: "double-sale-outcome-seller"}], idempotencyKey: `double-sale-outcome-seller-${incidentId}`});
        done.outcomeSellerEmailAtMs = deps.now();
      } catch (e) {
        failed = true;
        if (deps.log) deps.log.error("double sale: seller outcome email failed", {incidentId, error: String((e && e.message) || "unexpected").slice(0, 120)});
      }
    }
  }
  if (!rec.outcomeOpsEmailAtMs) {
    const to = (deps.opsRecipients || []).filter(Boolean);
    let ok = to.length > 0;
    for (let n = 0; n < to.length; n++) {
      try {
        await deps.sendEmail({to: to[n], subject: T.subject({...ctx, audience: "ops"}), react: T({...ctx, audience: "ops"}),
          category: "transactional", template: "ShopifyDoubleSale", tags: [{name: "kind", value: "double-sale-outcome-ops"}],
          idempotencyKey: `double-sale-outcome-ops-${incidentId}-${n}`});
      } catch (e) {
        ok = false;
        if (deps.log) deps.log.error("double sale: ops outcome email failed", {incidentId, error: String((e && e.message) || "unexpected").slice(0, 120)});
      }
    }
    if (ok) done.outcomeOpsEmailAtMs = deps.now(); else failed = true;
  }
  // Shopify could not be read the second time: nobody else has raised this one.
  if (rec.confirmState === "unreadable" && !rec.outcomeOpsAlertAtMs) {
    await deps.opsAlert("critical", "Shopify double sale: could not re-read Shopify, NOT paid back, needs your decision",
        {incidentId, listingId: rec.listingId, shopDomain: rec.shopDomain || null, why: rec.confirmWhy || null});
    done.outcomeOpsAlertAtMs = deps.now();
  }
  if (stage === "refunded" && rec.undoState === "failed" && !rec.outcomeOpsAlertAtMs) {
    await deps.opsAlert("warn", "Shopify double sale: buyer paid back, but the unit could NOT be put back on the seller's Shopify stock",
        {incidentId, listingId: rec.listingId, shopDomain: rec.shopDomain || null, units: ctx.units});
    done.outcomeOpsAlertAtMs = deps.now();
  }
  const attempts = (Number(rec.outcomeAttempts) || 0) + 1;
  const complete = !failed;
  await ref.update({...done, outcomeLease: null, outcomeStage: stage,
    ...(complete ? {outcomeDoneAtMs: deps.now(), open: false} : {outcomeAttempts: attempts, ...(attempts >= MAX_OUTCOME_ATTEMPTS ? {open: false} : {})})});
  return complete ? "sent" : "partial";
}

/** Reconcile sweep: incidents still unsent after a few minutes. Bounded. */
async function sweepUnsent(deps, {olderThanMs = 5 * 60 * 1000, max = 10, maxAttempts = 10} = {}) {
  const q = await deps.db.collection("shopifyDoubleSales").where("status", "==", "detected").get();
  const due = q.docs.filter((d) => Number(d.data().detectedAtMs) < deps.now() - olderThanMs &&
    (Number(d.data().alertAttempts) || 0) < maxAttempts).slice(0, max);
  const out = [];
  for (const d of due) out.push(await sendDoubleSaleAlert(deps, d.id));
  return out;
}

module.exports = {sendDoubleSaleAlert, sendOutcome, outcomeStage, sweepUnsent, alertContext, recentOrders, importedProduct, shopHandle, LEASE_MS};

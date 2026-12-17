"use strict";
// Admin: a seller's connected stores and their live-listing cap (2026-12-17).
const policy = require("./policy");

/** For the Users tab: each connected store, the cap, and synced items whose source price changed. */
async function storeInfo(db, uid) {
  const [e, s, c, f, ei, si] = await Promise.all([db.doc(`ebayConnections/${uid}`).get(), db.collection("shopifyConnections").where("uid", "==", uid).get(),
    db.doc(`storeCaps/${uid}`).get(), db.doc(`featuredShops/${uid}`).get(),
    db.collection("ebayItems").where("uid", "==", uid).where("priceDiffers", "==", true).limit(50).get(),
    db.collection("shopifyItems").where("uid", "==", uid).where("priceDiffers", "==", true).limit(50).get()]);
  const stores = [];
  if (e.exists && e.data().status && e.data().status !== "disconnected") stores.push({source: "eBay", name: e.data().username || "", status: e.data().status, started: e.data().started === true});
  for (const d of s.docs) if (!["disconnected", "uninstalled"].includes(d.data().status)) stores.push({source: "Shopify", name: d.data().shopName || d.id, status: d.data().status, started: d.data().started === true});
  const override = c.exists ? policy.capOverride(c.data().cap) : null;
  const featured = f.exists && f.data().active === true;
  const diff = (d, src) => { const x = d.data(); const m = x.m || x.mapped || {}; return {source: src, title: String(m.title || (x.summary || {}).title || "").slice(0, 120), listingId: x.listingId || null,
    sourcePrice: src === "eBay" ? x.sourcePriceCents / 100 : Number(x.sourcePrice)}; };
  return {stores, cap: policy.capFor({featured, override}), capOverride: override, featured, live: await policy.liveCount(db, uid),
    priceDiffs: [...ei.docs.map((d) => diff(d, "eBay")), ...si.docs.map((d) => diff(d, "Shopify"))]};
}

/** Set (or clear, with null) one seller's cap. `write` is a transaction. */
async function setCap(tx, db, {uid, cap, who, reason, name, serverNow}) {
  if (cap !== null && policy.capOverride(cap) === null) throw Object.assign(new Error(`Choose a whole number from 0 to ${policy.MAX_CAP}.`), {code: "bad_cap"});
  const ref = db.doc(`storeCaps/${uid}`);
  const s = await tx.get(ref);
  const before = s.exists ? policy.capOverride(s.data().cap) : null;
  if (before === cap) throw Object.assign(new Error("That is already the limit."), {code: "same_cap"});
  tx.set(ref, {cap, updatedBy: who.uid, updatedAt: serverNow});
  const label = (v) => (v === null ? `Default (${policy.DEFAULT_CAP})` : String(v));
  tx.set(db.collection("adminActions").doc(), {adminUid: who.uid, adminEmail: who.email, action: "store_cap", targetType: "user", targetId: uid, reason,
    metadata: {name, before: label(before), after: label(cap)}, performedAt: serverNow});
  return {before, after: cap};
}

module.exports = {storeInfo, setCap};

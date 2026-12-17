"use strict";
// Read side of the Admin section's Inventory, Popular, Users and Activity tabs
// (2026-12-17). Everything here is read only. Callers check who is asking
// (adminTools.js). Listings and accounts are small enough to read whole; each
// server instance keeps its copy for a minute, and an action clears it.
const vault = require("./listingVault");
const V = require("./listingViews");
const S = require("./listingSearch");
const D = require("./dailyDigestCore");
const searchLog = require("./searchLog");
const {isTestListingDoc} = require("./testAccounts");

const PAGE = 50;
const TTL = 60e3;
const n = (v) => Number(v) || 0;
const ms = (t) => t && t.toMillis ? t.toMillis() : (Number(t) || 0);
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max || 200);
const TEST_ID = /^(mg_|qa_|pwbuyer_)/;

const memo = new Map();
const clear = () => memo.clear();
async function cached(key, ttl, now, fn) {
  const hit = memo.get(key);
  if (hit && now - hit.at < ttl) return hit.v;
  const v = await fn();
  memo.set(key, {at: now, v});
  return v;
}

const LISTING_FIELDS = ["title", "brand", "cat", "specCategory", "ask", "status", "sellerId", "photos", "photoVariants", "createdAt",
  "viewDays", "watchlistCount", "removedReason", "removedFrom", "removedBy", "hiddenReason", "unavailable", "isTest", "isTestListing",
  "quantity", "quantitySold", ...Array.from({length: 10}, (_, i) => "views_" + i)];

/** live | held | sold | removed */
function bucketOf(status) {
  if (!status || status === "active" || status === "pending") return "live";
  return status === "sold" ? "sold" : status === "removed" ? "removed" : "held";
}

// Why a listing is down or held, in words.
const WHY = {admin_takedown: "Pulled by an admin", admin_ban: "Seller banned", seller_removed: "Removed by the seller", seller_sold_elsewhere: "Sold elsewhere",
  seller_account_deleted: "Seller deleted their account", awaiting_payouts: "Seller hasn't set up payouts", payouts_pending: "Seller hasn't set up payouts",
  awaiting_ship_from: "Waiting for a ship-from address", qa_hold: "Our test listing"};
function whyOf(l) {
  const b = bucketOf(l.status);
  if (b === "removed") return WHY[l.removedReason] || str(l.removedReason, 80) || "Removed";
  if (b !== "held") return "";
  if (l.status === "flagged") return "Waiting for photo review";
  if (l.status === "expired") return "Expired";
  return WHY[l.hiddenReason] || str(l.hiddenReason, 60).replace(/_/g, " ") || "Hidden";
}
/** Only what this page (or a ban from it) took down, and remembers where it was. */
const canRestore = (l) => l.status === "removed" && l.removedBy === "admin" && !!l.removedFrom && ["admin_takedown", "admin_ban"].includes(l.removedReason);
const PULLABLE = ["active", "pending", "hidden", "flagged"];

/** One listing as the page shows it; pure. */
function rowOf(id, l, now) {
  const v0 = (l.photoVariants && l.photoVariants["0"]) || {};
  return {id, title: str(l.title, 140) || "Untitled", brand: str(l.brand, 60), photo: str(v0.w400 || (l.photos || [])[0], 1200),
    sellerId: str(l.sellerId, 128), price: n(l.ask), cat: S.kindOf(l) || str(l.cat, 40) || "other", status: bucketOf(l.status), why: whyOf(l),
    v7: V.sumWindow(l.viewDays, now), vAll: Array.from({length: 10}, (_, i) => n(l["views_" + i])).reduce((a, b) => a + b, 0),
    saves: Math.max(0, n(l.watchlistCount)), convs: 0, at: ms(l.createdAt), test: isTestListingDoc(l, id),
    canPull: PULLABLE.includes(l.status || "active"), canRestore: canRestore(l)};
}

/** Every listing, with seller names, conversations and Featured Shop flags. */
const loadBase = (db, now) => cached("base", TTL, now, async () => {
  const [pub, priv, convs, feat] = await Promise.all([
    db.collection("listings").select(...LISTING_FIELDS).get(), db.collection(vault.VAULT).select(...LISTING_FIELDS).get(),
    db.collection("conversations").select("listingId", "sellerId", "createdAt").get(), db.collection("featuredShops").get()]);
  const docs = (s) => s.docs.map((d) => ({id: d.id, ...d.data()}));
  const rows = vault.mergeRows(docs(pub), docs(priv)).map((l) => rowOf(l.id, l, now));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const c of docs(convs)) { const r = byId.get(String(c.listingId || "")); if (r) r.convs++; }
  const featured = new Map(docs(feat).map((f) => [f.id, f]));
  const ids = [...new Set(rows.map((r) => r.sellerId).filter(Boolean))];
  const names = new Map();
  for (let i = 0; i < ids.length; i += 300) {
    const part = ids.slice(i, i + 300);
    (await db.getAll(...part.map((u) => db.doc(`profiles/${u}`)), {fieldMask: ["displayName"]}))
        .forEach((p) => names.set(p.id, p.exists ? str(p.get("displayName"), 60) : ""));
  }
  for (const r of rows) {
    const f = featured.get(r.sellerId);
    r.featured = !!(f && f.active === true);
    r.seller = str((f && f.displayName) || names.get(r.sellerId), 60) || "No name";
  }
  return {rows, byId, featured, names};
});

const page = (rows, offset) => { const o = Math.max(0, Math.floor(n(offset))); return {total: rows.length, offset: o, rows: rows.slice(o, o + PAGE)}; };
const tally = (rows, f) => rows.reduce((m, r) => { const k = f(r); m[k] = (m[k] || 0) + 1; return m; }, {});
const dayStart = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) ? D.ctMidnight(d) : null;
const SORTS = {v7: (r) => r.v7, vAll: (r) => r.vAll, saves: (r) => r.saves, convs: (r) => r.convs, price: (r) => r.price, date: (r) => r.at};

/** Filter + sort the whole inventory; pure. */
function filterInventory(rows, f) {
  const words = str(f.q, 80).toLowerCase().split(/\s+/).filter(Boolean);
  const from = dayStart(f.from); const to = f.to && dayStart(f.to) != null ? dayStart(D.addDays(f.to, 1)) : null;
  const min = f.min === "" || f.min == null ? null : n(f.min); const max = f.max === "" || f.max == null ? null : n(f.max);
  const hay = (r) => `${r.title} ${r.brand} ${r.seller} ${r.id}`.toLowerCase();
  const base = rows.filter((r) => (!f.seller || r.sellerId === f.seller) && (!f.cat || r.cat === f.cat) && (!f.featured || r.featured) &&
    (min == null || r.price >= min) && (max == null || r.price <= max) && (from == null || r.at >= from) && (to == null || r.at < to) &&
    (!words.length || words.every((w) => hay(r).includes(w))));
  const get = SORTS[f.sort] || SORTS.date; const dir = f.dir === "asc" ? 1 : -1;
  const out = base.filter((r) => !f.status || r.status === f.status).sort((a, b) => dir * (get(a) - get(b)) || b.at - a.at || (a.id < b.id ? -1 : 1));
  return {out, counts: tally(base, (r) => r.status)};
}

async function inventory(db, f, now) {
  const b = await loadBase(db, now);
  const {out, counts} = filterInventory(b.rows, f);
  const sellers = [...new Map(b.rows.filter((r) => r.sellerId).map((r) => [r.sellerId, r.seller])).entries()].map(([id, name]) => ({id, name}))
      .sort((x, y) => x.name.localeCompare(y.name));
  return {...page(out, f.offset), counts, sellers, cats: Object.keys(tally(b.rows, (r) => r.cat)).sort()};
}

// ── orders ───────────────────────────────────────────────────────────────
// Real: live mode, with a seller. (Five test orders from April 2026 have neither.)
const itemCents = (o) => n(o.itemCents != null ? o.itemCents : (o.amountCents != null ? o.amountCents : o.amount));
const isRefunded = (o) => o.status === "refunded" || !!o.refundedAt;
const isReal = (o) => !!o.sellerId && o.livemode !== false && ![o.buyerId, o.sellerId, o.listingId].some((x) => TEST_ID.test(String(x || "")));
/** Paid and not finished: nothing on this page may touch it. */
const isOpen = (o) => isReal(o) && o.livemode === true && o.status === "paid" && !isRefunded(o) && (o.fulfillmentStatus || "") !== "delivered";
const loadOrders = (db, now) => cached("orders", TTL, now, async () => (await db.collection("orders")
    .select("createdAt", "status", "refundedAt", "livemode", "buyerId", "sellerId", "listingId", "receiptEmail", "buyerEmail", "guestCheckout",
        "itemCents", "amountCents", "amount", "shippingCents", "fulfillmentStatus").get()).docs.map((d) => ({id: d.id, ...d.data()})));
const orderState = (o) => isRefunded(o) ? "Refunded" : {delivered: "Delivered", shipped: "On its way"}[o.fulfillmentStatus] || (o.status === "paid" ? "Paid, not shipped" : str(o.status, 30));

// ── accounts ─────────────────────────────────────────────────────────────
const loadAccounts = (db, auth, now) => cached("accounts", TTL, now, async () => {
  const people = [];
  let token;
  do {
    const p = await auth.listUsers(1000, token);
    people.push(...p.users);
    token = p.pageToken;
  } while (token && people.length < 50000);
  const [users, profiles] = await Promise.all([
    db.collection("users").select("displayName", "createdAt", "banned", "banReason", "bannedAt", "banRecord", "stripeAccountId", "stripePayoutsEnabled",
        "stripeChargesEnabled", "reportCount", "claimedUid", "isTestAccount").get(),
    db.collection("profiles").select("displayName").get()]);
  return {people, users: new Map(users.docs.map((d) => [d.id, d.data()])), names: new Map(profiles.docs.map((d) => [d.id, str(d.get("displayName"), 60)]))};
});
const isAdminClaims = (c) => !!c && (c.teamStats === true || c.admin === true);
const payoutOf = (u) => u.stripePayoutsEnabled === true ? "On" : u.stripeAccountId ? "Started, not finished" : "Not set up";

async function accountRows(db, auth, now) {
  const [a, b, orders] = await Promise.all([loadAccounts(db, auth, now), loadBase(db, now), loadOrders(db, now)]);
  const listings = new Map(); const sold = new Map(); const boughtBy = new Map();
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  for (const r of b.rows) if (r.status === "live" || r.status === "held") bump(listings, r.sellerId);
  for (const o of orders) if (isReal(o) && !isRefunded(o)) { bump(sold, String(o.sellerId || "")); bump(boughtBy, String(o.buyerId || "")); if (o.guestCheckout) bump(boughtBy, "@" + str(o.buyerEmail || o.receiptEmail).toLowerCase()); }
  return a.people.map((p) => {
    const u = a.users.get(p.uid) || {}; const f = b.featured.get(p.uid); const email = str(p.email, 200);
    return {uid: p.uid, name: str(p.displayName || u.displayName || a.names.get(p.uid), 60) || "No name", shop: str((f && f.displayName) || a.names.get(p.uid), 60),
      email, joined: Date.parse((p.metadata || {}).creationTime) || ms(u.createdAt), listings: listings.get(p.uid) || 0, sold: sold.get(p.uid) || 0,
      purchases: (boughtBy.get(p.uid) || 0) + (email ? boughtBy.get("@" + email.toLowerCase()) || 0 : 0), payouts: payoutOf(u), featured: !!(f && f.active === true),
      banned: u.banned === true, blocked: p.disabled === true, admin: isAdminClaims(p.customClaims), test: u.isTestAccount === true || TEST_ID.test(p.uid)};
  });
}

/** Filter + sort accounts; pure. */
function filterAccounts(rows, f) {
  const words = str(f.q, 80).toLowerCase().split(/\s+/).filter(Boolean);
  const is = {banned: (r) => r.banned, featured: (r) => r.featured, sellers: (r) => r.listings > 0 || r.sold > 0, buyers: (r) => r.purchases > 0, payouts: (r) => r.payouts === "On"}[f.show];
  const get = {listings: (r) => r.listings, sold: (r) => r.sold, purchases: (r) => r.purchases}[f.sort] || ((r) => r.joined);
  const dir = f.dir === "asc" ? 1 : -1;
  return rows.filter((r) => (!is || is(r)) && (!words.length || words.every((w) => `${r.name} ${r.shop} ${r.email} ${r.uid}`.toLowerCase().includes(w))))
      .sort((a, b) => dir * (get(a) - get(b)) || b.joined - a.joined);
}
const users = async (db, auth, f, now) => page(filterAccounts(await accountRows(db, auth, now), f), f.offset);

async function openOrders(db, uid) {
  const [s, b] = await Promise.all([db.collection("orders").where("sellerId", "==", uid).get(), db.collection("orders").where("buyerId", "==", uid).get()]);
  return [...new Map([...s.docs, ...b.docs].map((d) => [d.id, {id: d.id, ...d.data()}])).values()].filter(isOpen);
}

async function user(db, auth, uid, now) {
  const row = (await accountRows(db, auth, now)).find((r) => r.uid === uid);
  if (!row) return null;
  const [base, all, accounts, reps, acts, acts2] = await Promise.all([loadBase(db, now), loadOrders(db, now), loadAccounts(db, auth, now),
    db.collection("reports").where("targetUid", "==", uid).limit(200).get(), db.collection("adminActions").where("targetId", "==", uid).limit(200).get(),
    db.collection("adminActions").where("metadata.sellerId", "==", uid).limit(500).get()]);
  const nameOf = (id) => /^guest_/.test(id) ? "Guest" : (accounts.names.get(id) || "Deleted account");
  const order = (o, other) => ({id: o.id, title: (base.byId.get(String(o.listingId)) || {title: "Listing no longer available"}).title, listingId: str(o.listingId, 128), cents: itemCents(o),
    shippingCents: n(o.shippingCents), at: ms(o.createdAt), state: orderState(o), open: isOpen(o), totalCents: n(o.amountCents) || Math.round(n(o.amount) * 100), canRefund: o.livemode === true && o.status === "paid" && !isRefunded(o), otherId: /^guest_/.test(String(other || "")) ? "" : str(other, 128), other: nameOf(String(other || ""))});
  const newest = (a, b) => b.at - a.at;
  const u = accounts.users.get(uid) || {};
  const mine = all.filter((o) => isReal(o));
  const mail = row.email.toLowerCase();
  return {user: {...row, banReason: str(u.banReason, 300), bannedAt: ms(u.bannedAt)},
    listings: base.rows.filter((r) => r.sellerId === uid).sort(newest),
    sold: mine.filter((o) => o.sellerId === uid).map((o) => order(o, o.buyerId)).sort(newest),
    bought: mine.filter((o) => o.buyerId === uid || (o.guestCheckout && mail && str(o.buyerEmail || o.receiptEmail).toLowerCase() === mail)).map((o) => order(o, o.sellerId)).sort(newest),
    reports: reps.docs.map((d) => { const r = d.data(); return {reason: str(r.reason, 120), details: str(r.details, 600), type: str(r.targetType, 20), status: str(r.status, 20) || "open", at: ms(r.createdAt)}; }).sort(newest),
    history: [...new Map([...acts.docs, ...acts2.docs].map((d) => [d.id, actionRow(d)])).values()].sort(newest).slice(0, 100)};
}

// ── activity ─────────────────────────────────────────────────────────────
const actionRow = (d) => { const x = d.data(); const m = x.metadata || {}; return {id: d.id, who: str(x.adminEmail, 120) || (x.by === "seller" ? "The seller" : "Not recorded"), action: str(x.action, 60) || "not recorded", type: str(x.targetType, 20),
  targetId: str(x.targetId, 128), target: str(m.title || m.name, 140), sellerId: str(m.sellerId, 128), reason: str(x.reason, 500), before: str(m.before, 120), after: str(m.after, 120),
  note: str(m.summary, 300), at: ms(x.performedAt)}; };
async function activity(db, f, Timestamp) {
  let q = db.collection("adminActions").orderBy("performedAt", "desc");
  if (n(f.before)) q = q.where("performedAt", "<", Timestamp.fromMillis(n(f.before)));
  const s = await q.limit(PAGE + 1).get();
  return {rows: s.docs.slice(0, PAGE).map(actionRow), more: s.size > PAGE};
}

// ── popular ──────────────────────────────────────────────────────────────
const TOP = 25;
const top = (rows, f) => rows.filter((r) => f(r) > 0).sort((a, b) => f(b) - f(a) || b.at - a.at).slice(0, TOP);
const brief = (r, count) => ({id: r.id, title: r.title, photo: r.photo, price: r.price, status: r.status, sellerId: r.sellerId, seller: r.seller, n: count});

/** viewers: [{listingId, uid}] one per person per listing; pure. */
function popularViews(viewers, byId, teamUids) {
  const per = new Map();
  for (const v of viewers) {
    const r = byId.get(String(v.listingId || ""));
    if (!r || r.test || (v.uid && teamUids.has(String(v.uid)))) continue;
    per.set(r.id, (per.get(r.id) || 0) + 1);
  }
  const rows = [...per].map(([id, count]) => ({...byId.get(id), count}));
  const sum = (key) => { const m = new Map(); for (const r of rows) m.set(r[key], (m.get(r[key]) || 0) + r.count); return [...m].sort((a, b) => b[1] - a[1]); };
  return {listings: top(rows, (r) => r.count).map((r) => brief(r, r.count)), cats: sum("cat").map(([cat, count]) => ({cat, n: count})),
    sellers: sum("sellerId").slice(0, TOP).map(([id, count]) => ({id, name: rows.find((r) => r.sellerId === id).seller, n: count}))};
}

async function popular(db, auth, f, now) {
  const days = f.range === "30d" ? 30 : 7;
  const base = await loadBase(db, now);
  const today = D.ctDate(now);
  const [accounts, orders, viewers, terms] = await Promise.all([loadAccounts(db, auth, now), loadOrders(db, now),
    cached("viewers" + days, days === 30 ? 30 * 60e3 : 5 * 60e3, now, async () => (await db.collection("listingViews")
        .where("lastViewedAt", ">=", new Date(D.ctMidnight(D.addDays(today, 1 - days)))).select("listingId", "uid").limit(60000).get()).docs.map((d) => d.data())),
    cached("terms", TTL, now, async () => (await db.collection(searchLog.COLLECTION).where("day", ">=", D.addDays(today, -6)).get()).docs.map((d) => d.data()))]);
  const team = new Set(accounts.people.filter((p) => isAdminClaims(p.customClaims)).map((p) => p.uid));
  const real = base.rows.filter((r) => !r.test);
  const sales = new Map();
  for (const o of orders) {
    if (!isReal(o) || isRefunded(o) || (team.has(o.sellerId) && team.has(o.buyerId))) continue;
    const s = sales.get(o.sellerId) || {n: 0, cents: 0};
    s.n++; s.cents += itemCents(o);
    sales.set(o.sellerId, s);
  }
  return {range: days === 30 ? "30d" : "7d", views: popularViews(viewers, base.byId, team), saves: top(real, (r) => r.saves).map((r) => brief(r, r.saves)),
    convs: top(real, (r) => r.convs).map((r) => brief(r, r.convs)),
    sales: [...sales].map(([id, s]) => ({id, name: (base.featured.get(id) || {}).displayName || accounts.names.get(id) || "Deleted account", ...s})).sort((a, b) => b.n - a.n || b.cents - a.cents).slice(0, TOP),
    searches: searchLog.summarize(terms)};
}

module.exports = {PAGE, PULLABLE, clear, bucketOf, whyOf, canRestore, rowOf, filterInventory, filterAccounts, popularViews, isAdminClaims, isOpen,
  openOrders, inventory, users, user, activity, popular};

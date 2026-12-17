"use strict";
// What the daily activity digest counts, and how it reads (2026-11-23).
// Every query is a one-day range on one field, or a count() (one read per
// 1,000 documents). No collection is read whole. The email and the
// metrics_daily snapshot hold totals and listing titles, never a person's
// name, email or address.
const {isTestListingDoc, isTestUserDoc} = require("./testAccounts");
const metaGate = require("./metaGate");
const vault = require("./listingVault");

const TZ = "America/Chicago";
const TEST_UID = /^(mg_|qa_|pwbuyer_)/;

/** Wall-clock parts of an instant in Central time. */
function ctParts(ms) {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-US", {timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"}).formatToParts(new Date(ms))) p[x.type] = x.value;
  return p;
}
/** "YYYY-MM-DD" of an instant in Central time. */
function ctDate(ms) { const p = ctParts(ms); return `${p.year}-${p.month}-${p.day}`; }
/** Midnight Central at the start of a "YYYY-MM-DD", as epoch ms (DST-safe). */
function ctMidnight(date) {
  const noon = Date.parse(`${date}T12:00:00Z`);
  const guess = Date.parse(`${date}T00:00:00Z`);
  for (const h of [5, 6]) { const ms = guess + h * 36e5; const p = ctParts(ms); if (ctDate(ms) === date && p.hour === "00") return ms; }
  throw new Error("no Central midnight for " + new Date(noon).toISOString());
}
/** The calendar day `n` days from a "YYYY-MM-DD". */
function addDays(date, n) { return new Date(Date.parse(`${date}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10); }
function dayWindow(date) { return {start: new Date(ctMidnight(date)), end: new Date(ctMidnight(addDays(date, 1)))}; }
function isMonday(date) { return new Date(`${date}T12:00:00Z`).getUTCDay() === 1; }

const n = (v) => Number(v) || 0;
/**
 * Team accounts (2026-11-30): ours, not customers. An Auth user is team when
 * the Meta gate calls it internal (config/meta uids and emails, the team
 * domain) or it carries the admin claim. Pure.
 * @param {Array<{uid: string, email: (string|undefined), customClaims: (object|undefined)}>} authUsers
 * @param {object} cfg config/meta
 * @return {{uids: Set<string>, emails: Set<string>, known: (Set<string>|null)}} known = every uid Auth has
 */
function teamFrom(authUsers, cfg) {
  const c = cfg || {};
  const uids = new Set((c.internalUids || []).map(String));
  const emails = new Set((c.internalEmails || []).map((e) => metaGate.canonicalEmail(e)).filter(Boolean));
  for (const u of authUsers || []) {
    const claims = u.customClaims || {};
    if (claims.admin === true || metaGate.isInternalAccount({uid: u.uid, email: u.email, claims}, c)) {
      uids.add(String(u.uid));
      const e = metaGate.canonicalEmail(u.email);
      if (e) emails.add(e);
    }
  }
  return {uids, emails, known: authUsers ? new Set(authUsers.map((u) => String(u.uid))) : null};
}
/** A purchase made by one of us (signed in, or a guest receipt to a team address); pure. */
function teamOrder(o, team) {
  if (!team) return false;
  if (team.uids.has(String(o.buyerId || ""))) return true;
  const e = metaGate.canonicalEmail(o.receiptEmail || o.guestEmail || o.buyerEmail);
  return !!e && (team.emails.has(e) || metaGate.isInternalAccount({email: e}, {}));
}
/**
 * An order the money numbers leave out (2026-12-17): we sold it to ourselves,
 * or it is one of our own test listings (`o.testListing`, set by collect()).
 * A purchase from a real seller counts even when one of us is the buyer; pure.
 */
function ownOrder(o, team) {
  if (o.testListing === true) return true;
  return !!team && team.uids.has(String(o.sellerId || "")) && teamOrder(o, team);
}
/** Real, live-mode orders only, and never our own test orders; pure. */
function moneyFrom(orders, team) {
  const real = orders.filter((o) => o.livemode !== false && !TEST_UID.test(String(o.buyerId || "")) &&
    !TEST_UID.test(String(o.sellerId || "")) && !TEST_UID.test(String(o.listingId || "")) && !ownOrder(o, team));
  const sum = (f) => real.reduce((a, o) => a + n(f(o)), 0);
  const paid = sum((o) => o.amountCents != null ? o.amountCents : o.amount);
  const gmv = sum((o) => o.itemCents != null ? o.itemCents : (o.amountCents != null ? o.amountCents : o.amount));
  return {orders: real.length, gmvCents: gmv, paidCents: paid, shippingCents: sum((o) => o.shippingCents),
    feeCents: sum((o) => o.platformFeeCents), sellerPayoutCents: sum((o) => o.sellerPayoutCents),
    avgOrderCents: real.length ? Math.round(gmv / real.length) : 0};
}

/**
 * @param {object} db Firestore
 * @param {string} date Central day, YYYY-MM-DD
 * @return {Promise<object>} the metrics_daily document (without timestamps)
 */
async function collect(db, date, ctx = {}) {
  const {start, end} = dayWindow(date);
  const chunks = (a, n) => Array.from({length: Math.ceil(a.length / n)}, (_, i) => a.slice(i * n, i * n + n));
  const range = (c, f) => db.collection(c).where(f, ">=", start).where(f, "<", end);
  const count = async (q) => (await q.count().get()).data().count;
  const data = (s) => s.docs.map((d) => ({id: d.id, ...d.data()}));
  const errors = [];
  const safe = async (name, fn, dflt) => { try { return await fn(); } catch (e) { errors.push(`${name}: ${String(e && e.message || e).slice(0, 120)}`); return dflt; } };
  const [orders, refunds, newListings, newUsers, views, conversations, offers, saved, reports, reviews, flagged, holdsNew,
    active, holdsPending, highValueNew, recent, email, activeDocs, hiddenAwaiting, started, aiDrafts, authUsers, metaCfg] = await Promise.all([
    safe("orders", async () => data(await range("orders", "createdAt").get()), []),
    safe("refunds", async () => data(await range("orders", "refundedAt").get()), []),
    // Private listings count with their own details; their placeholders never do.
    safe("listings", async () => vault.mergeRows(...await Promise.all(["listings", vault.VAULT].map(async (c) => data(await range(c, "createdAt")
        .select("cat", "ask", "sellerId", "isTest", "isTestListing", "title", "status", "unavailable").limit(1000).get())))), []),
    safe("users", async () => data(await range("users", "createdAt").select("isTestAccount").limit(2000).get()), []),
    safe("views", async () => data(await range("listingViews", "lastViewedAt").select("listingId", "uid").limit(3000).get()), []),
    safe("conversations", () => count(range("conversations", "createdAt")), null),
    safe("offers", () => count(range("offers", "createdAt")), null),
    safe("savedSearches", () => count(range("savedSearches", "createdAt")), null),
    safe("reports", () => count(range("reports", "createdAt")), null),
    safe("reviews", () => count(range("reviews", "createdAt")), null),
    safe("flagged", () => count(range("flaggedListings", "flaggedAt")), null),
    safe("holds", () => count(range("listingHolds", "createdAt")), null),
    safe("active", () => count(db.collection("listings").where("status", "==", "active")), null),
    safe("holdsPending", () => count(db.collection("listingHolds").where("status", "==", "pending")), null),
    safe("highValueNew", () => count(db.collection("listings").where("authReviewState", "==", "pending").where("status", "==", "active")), null),
    safe("unshipped", async () => data(await db.collection("orders").where("createdAt", ">=", new Date(end.getTime() - 30 * 864e5)).where("createdAt", "<", end)
        .select("status", "createdAt", "shippedAt", "trackingNumber", "livemode", "refundedAt", "buyerId", "sellerId", "listingId", "fulfillmentStatus").get()), []),
    safe("email", async () => { const s = await db.doc(`emailMetrics/${date}`).get(); return s.exists ? s.data() : {}; }, {}),
    safe("activeSellers", async () => data(await db.collection("listings").where("status", "==", "active").select("sellerId", "isTest", "isTestListing").limit(5000).get()), null),
    safe("hiddenAwaiting", async () => {
      const ids = await Promise.all(["listings", vault.VAULT].map(async (c) => (await db.collection(c).where("status", "==", "hidden")
          .where("hiddenReason", "==", "awaiting_payouts").select("status").limit(5000).get()).docs.map((d) => d.id)));
      return new Set(ids.flat()).size;
    }, null),
    // Who opened the sell flow: the web's ListingStarted (capiRelay writes it) and photo drafts from either app.
    safe("listingStarts", async () => { const s = await db.doc(`metrics_events/${date}`).get(); return s.exists ? (s.data().listingStartedUids || []) : []; }, null),
    safe("aiDrafts", async () => data(await range("aiDraftLogs", "at").select("uid").limit(2000).get()).map((d) => d.uid), null),
    safe("auth", async () => {
      if (!ctx.auth) return null;
      const all = [];
      let token;
      do {
        const page = await ctx.auth.listUsers(1000, token);
        for (const u of page.users) all.push({uid: u.uid, email: u.email, customClaims: u.customClaims});
        token = page.pageToken;
      } while (token && all.length < 50000);
      return all;
    }, null),
    safe("metaCfg", async () => { const s = await db.doc("config/meta").get(); return s.exists ? s.data() : {}; }, {}),
  ]);
  const team = teamFrom(authUsers, metaCfg);
  // 2026-11-30: sellers we emailed about payout setup (opsLists/payoutOutreach:
  // {label, uids}) and how many have since finished. Absent doc = no row.
  const outreach = await safe("payoutOutreach", async () => {
    const s = await db.doc("opsLists/payoutOutreach").get();
    const uids = s.exists && Array.isArray(s.data().uids) ? s.data().uids.map(String).slice(0, 300) : [];
    if (!uids.length) return null;
    const snaps = await db.getAll(...uids.map((id) => db.doc(`users/${id}`)), {fieldMask: ["stripeChargesEnabled"]});
    return {label: String(s.data().label || "").slice(0, 40), contacted: uids.length,
      finished: snaps.filter((x) => x.exists && x.get("stripeChargesEnabled") === true).length};
  }, null);
  // Orders on our own listings: was it one of our test listings?
  const ourSales = [...orders, ...refunds].filter((o) => o.listingId && team.uids.has(String(o.sellerId || "")));
  if (ourSales.length) {
    const docs = await safe("ourListings", () => vault.getMany(db, ourSales.map((o) => String(o.listingId))), []);
    docs.forEach((d, i) => { if (d.exists && isTestListingDoc(d.data(), d.id)) ourSales[i].testListing = true; });
  }
  const listings = newListings.filter((l) => !isTestListingDoc(l, l.id));
  // Which sellers can't be paid yet (no charge is ever taken from their buyers).
  const liveReal = activeDocs ? activeDocs.filter((l) => !isTestListingDoc(l, l.id)) : null;
  const sellerIds = [...new Set([...listings, ...(liveReal || [])].map((l) => l.sellerId).filter(Boolean).map(String))];
  const payable = await safe("sellers", async () => {
    const out = new Map();
    for (const part of chunks(sellerIds, 300)) {
      const snaps = await db.getAll(...part.map((id) => db.doc(`users/${id}`)), {fieldMask: ["stripeChargesEnabled"]});
      snaps.forEach((s) => out.set(s.id, s.exists && s.get("stripeChargesEnabled") === true));
    }
    return out;
  }, null);
  const noPay = (l) => payable ? payable.get(String(l.sellerId)) !== true : false;
  const starters = started || aiDrafts ? [...new Set([...(started || []), ...(aiDrafts || [])].map(String))]
      .filter((u) => u && !TEST_UID.test(u) && !team.uids.has(u)) : null;
  const listers = new Set(listings.map((l) => String(l.sellerId)));
  const byCat = {};
  for (const l of listings) byCat[l.cat || "other"] = (byCat[l.cat || "other"] || 0) + 1;
  const realViews = views.filter((v) => !TEST_UID.test(String(v.uid || "")) && !TEST_UID.test(String(v.listingId || "")) &&
    !team.uids.has(String(v.uid || "")));
  const per = {};
  for (const v of realViews) if (v.listingId) per[v.listingId] = (per[v.listingId] || 0) + 1;
  const topIds = Object.entries(per).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 8);
  const topDocs = topIds.length ? await safe("top", () => vault.getMany(db, topIds.map(([id]) => id)), []) : [];
  const top = topDocs.map((d, i) => d.exists ? {id: d.id, title: String(d.data().title || "").slice(0, 80), askCents: Math.round(n(d.data().ask) * 100),
    status: d.data().status || "", views: topIds[i][1]} : null).filter((x) => x && !TEST_UID.test(x.id)).slice(0, 5);
  const now = end.getTime();
  const late = recent.filter((o) => o.livemode !== false && !TEST_UID.test(String(o.sellerId || "")) && !o.shippedAt && !o.trackingNumber &&
    !o.refundedAt && o.status === "paid" && o.createdAt && now - o.createdAt.toMillis() > 3 * 864e5).length;
  return {
    date, tz: TZ,
    money: {...moneyFrom(orders, team), refunds: refunds.filter((o) => o.livemode !== false && !ownOrder(o, team)).length},
    supply: {newListings: listings.length, newNoPayouts: payable ? listings.filter(noPay).length : null,
      liveNoPayouts: payable && liveReal ? liveReal.filter(noPay).length : null, hiddenAwaitingPayouts: hiddenAwaiting,
      payoutOutreach: outreach,
      listingStarts: starters ? starters.length : null, startersWhoListed: starters ? starters.filter((u) => listers.has(u)).length : null,
      byCategory: byCat, askCents: listings.reduce((a, l) => a + Math.round(n(l.ask) * 100), 0),
      sellersListing: new Set(listings.map((l) => l.sellerId)).size, highValue: listings.filter((l) => n(l.ask) >= 300).length, activeListings: active},
    // New members: not test, not team, and still has a login (a deleted account is gone from Auth).
    demand: {newUsers: newUsers.filter((u) => !isTestUserDoc(u) && !TEST_UID.test(u.id) && !team.uids.has(u.id) &&
      (!team.known || team.known.has(u.id))).length, listingViews: realViews.length,
      listingsViewed: Object.keys(per).length, conversations, offers, savedSearches: saved},
    health: {ordersUnshippedOver3Days: late, holdsPending, holdsNew, flagged, reports, reviews, highValueToSee: highValueNew,
      emailsSent: n(email.sent), emailsDelivered: n(email.delivered), emailsBounced: n(email.bounced), emailsComplained: n(email.complained)},
    top, errors,
  };
}

/** True when a day's bounces are worth an alert: 20+ sent and over 5% bounced; pure. */
function bounceAlert(m) {
  const sent = n(m && m.health && m.health.emailsSent);
  const b = n(m && m.health && m.health.emailsBounced);
  return sent >= 20 && b / sent > 0.05;
}

/** Seven snapshots → totals; pure. */
function weekly(days) {
  const s = (f) => days.reduce((a, d) => a + n(f(d)), 0);
  return {days: days.length, orders: s((d) => d.money.orders), gmvCents: s((d) => d.money.gmvCents), feeCents: s((d) => d.money.feeCents),
    newListings: s((d) => d.supply.newListings), newUsers: s((d) => d.demand.newUsers), listingViews: s((d) => d.demand.listingViews),
    conversations: s((d) => d.demand.conversations)};
}

const usd = (c) => "$" + (n(c) / 100).toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2});
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"}[c]));
const num = (v) => v == null ? "not available" : n(v).toLocaleString("en-US");
function niceDate(date) { return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", {timeZone: "UTC", weekday: "long", month: "long", day: "numeric"}); }

/**
 * @param {object} m today's snapshot
 * @param {{prev: (object|null), week: (object|null), lastWeek: (object|null), test: (boolean|undefined), partial: (boolean|undefined)}} x
 * @return {{subject: string, html: string, text: string}}
 */
function render(m, x = {}) {
  const p = x.prev || null;
  const delta = (cur, old) => p == null || cur == null || old == null ? "" : `day before: ${typeof old === "string" ? old : num(old)}`;
  const $d = (cur, old) => p == null ? "" : `day before: ${usd(old)}`;
  const cats = Object.entries(m.supply.byCategory).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
  const sections = [
    ["Money", [["GMV (items sold)", usd(m.money.gmvCents), $d(0, p && p.money.gmvCents)], ["Orders", num(m.money.orders), delta(1, p && p.money.orders)],
      ["Paid by buyers, with shipping", usd(m.money.paidCents), ""], ["TeeBox fees", usd(m.money.feeCents), $d(0, p && p.money.feeCents)],
      ["Average order", usd(m.money.avgOrderCents), ""], ["Refunds", num(m.money.refunds), ""]]],
    ["Supply", [["New listings", num(m.supply.newListings), delta(1, p && p.supply.newListings)],
      ["From sellers without payouts set up", m.supply.newNoPayouts == null ? "not available" : `${num(m.supply.newNoPayouts)} of ${num(m.supply.newListings)}`, ""],
      ["By category", cats || "none", ""], ["Asking total", usd(m.supply.askCents), ""],
      ["Sellers who listed", num(m.supply.sellersListing), ""], ["New at $300 and up", num(m.supply.highValue), ""],
      ["Listings started", m.supply.listingStarts == null ? "not available" : `${num(m.supply.listingStarts)} ${m.supply.listingStarts === 1 ? "person" : "people"}`,
        m.supply.listingStarts ? `${num(m.supply.startersWhoListed)} of them listed` : ""],
      ["Active listings", num(m.supply.activeListings), delta(1, p && p.supply.activeListings)],
      ["Live listings whose seller hasn't set up payouts", num(m.supply.liveNoPayouts), ""],
      ...(m.supply.hiddenAwaitingPayouts ? [["Hidden until the seller sets up payouts", num(m.supply.hiddenAwaitingPayouts), ""]] : []),
      ...(m.supply.payoutOutreach ? [[`Sellers emailed about payouts${m.supply.payoutOutreach.label ? ` (${m.supply.payoutOutreach.label})` : ""} who finished setup`,
        `${num(m.supply.payoutOutreach.finished)} of ${num(m.supply.payoutOutreach.contacted)}`, ""]] : [])]],
    ["Demand", [["New members", num(m.demand.newUsers), delta(1, p && p.demand.newUsers)], ["Listing views", num(m.demand.listingViews), delta(1, p && p.demand.listingViews)],
      ["Listings viewed", num(m.demand.listingsViewed), ""], ["Conversations started", num(m.demand.conversations), delta(1, p && p.demand.conversations)], ["Saved searches", num(m.demand.savedSearches), ""]]],
    ["Health", [["Orders not shipped after 3 days", num(m.health.ordersUnshippedOver3Days), ""], ["Listings waiting for review", num(m.health.holdsPending), ""], ["Photo flags", num(m.health.flagged), ""],
      ["Reports", num(m.health.reports), ""], ["New $300 and up to look at", num(m.health.highValueToSee), ""],
      ["Emails sent (UTC day)", num(m.health.emailsSent), ""], ["Bounced / complaints", `${num(m.health.emailsBounced)} / ${num(m.health.emailsComplained)}`,
        n(m.health.emailsSent) ? `${Math.round(1000 * n(m.health.emailsBounced) / n(m.health.emailsSent)) / 10}% of sent bounced` : ""]]],
  ];
  if (x.week) {
    const w = x.week, l = x.lastWeek || null;
    const vs = (v, f) => l && l.days === 7 ? `week before: ${f(v)}` : "";
    sections.unshift([`Last week (${w.days} of 7 days on record)`, [["GMV", usd(w.gmvCents), vs(l && l.gmvCents, usd)], ["Orders", num(w.orders), vs(l && l.orders, num)], ["TeeBox fees", usd(w.feeCents), vs(l && l.feeCents, usd)],
      ["New listings", num(w.newListings), vs(l && l.newListings, num)], ["New members", num(w.newUsers), vs(l && l.newUsers, num)], ["Listing views", num(w.listingViews), vs(l && l.listingViews, num)]]]);
  }
  const title = niceDate(m.date);
  const subject = `${x.test ? "[TEST] " : ""}TeeBox daily: ${title}`;
  const row = ([k, v, note]) => `<tr><td style="padding:6px 0;border-bottom:1px solid #eee9dc;color:#5d665f">${esc(k)}</td><td style="padding:6px 0;border-bottom:1px solid #eee9dc;text-align:right;font-weight:600">${esc(v)}${note ? `<div style="font-weight:400;font-size:12px;color:#5d665f">${esc(note)}</div>` : ""}</td></tr>`;
  const h = (t) => `<h2 style="font:700 18px Georgia,serif;margin:24px 0 4px;color:#1f4827">${esc(t)}</h2>`;
  const table = (rows) => `<table role="presentation" width="100%" style="border-collapse:collapse;font-size:15px">${rows.map(row).join("")}</table>`;
  const top = m.top.length ? m.top.map((t) => [t.title, `${num(t.views)} view${t.views === 1 ? "" : "s"}`, `${usd(t.askCents)}, ${t.status}`]) : [["No listing views", "", ""]];
  const lede = x.partial ? "Today so far, Central time." : "Midnight to midnight, Central time.";
  const problems = m.errors.length ? `${h("Not collected")}<p style="font-size:14px;color:#a3321f">${m.errors.map(esc).join("<br>")}</p>` : "";
  const html = `<div style="background:#faf8f3;padding:24px 16px;font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#1d2420"><div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e3e0d6;border-radius:14px;padding:24px"><h1 style="font:900 24px Georgia,serif;margin:0">${esc(title)}</h1><p style="margin:4px 0 0;color:#5d665f;font-size:14px">${lede}</p>${sections.map(([t, r]) => h(t) + table(r)).join("")}${h("Top listings by views")}${table(top)}${problems}<p style="margin:24px 0 0;font-size:13px;color:#5d665f"><a href="https://teeboxmarket.com/admin/metrics/" style="color:#1f4827">Past days</a></p></div></div>`;
  const text = [title, lede, ...sections.map(([t, r]) => `\n${t}\n` + r.map(([k, v, note]) => `${k}: ${v}${note ? ` (${note})` : ""}`).join("\n")),
    "\nTop listings by views\n" + top.map((r) => r.filter(Boolean).join(", ")).join("\n"), m.errors.length ? "\nNot collected\n" + m.errors.join("\n") : ""].join("\n");
  return {subject, html, text};
}

module.exports = {teamFrom, teamOrder, ownOrder, bounceAlert,
  TZ, ctDate, ctMidnight, addDays, dayWindow, isMonday, moneyFrom, collect, weekly, render};

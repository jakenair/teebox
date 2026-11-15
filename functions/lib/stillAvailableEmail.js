/**
 * "Still available" marketing email (2026-11-15, Dylan's eBay-style ask).
 * Pure selection logic only: no Firestore, no Resend, no React. The template
 * is emails/lifecycle/StillAvailable.jsx; the CLI is
 * scripts/still-available-email.cjs (dry-run and single test send only,
 * nothing reaches users without Jake's GO).
 *
 * Two versions:
 *   (a) "viewed": a user with listingViews on record gets the listings they
 *       looked at that are STILL active (never their own), newest view first.
 *   (b) "new": everyone else gets 6-8 strong listings created this week.
 */

const SITE = "https://teeboxmarket.com";
const MAX_VIEWED = 6;
const NEW_MIN = 6;
const NEW_MAX = 8;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const ms = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() :
  typeof v === "number" ? v : 0);

/** Same allowlist the Meta feed uses: only our own storage hosts. */
function httpsImage(u) {
  const s = String(u || "");
  return /^https:\/\/(firebasestorage\.googleapis\.com|[a-z0-9-]+\.firebasestorage\.app|storage\.googleapis\.com)\//.test(s) ? s : "";
}

function firstPhoto(l) {
  const p = Array.isArray(l && l.photos) ? l.photos : [];
  for (const x of p) {
    const u = httpsImage(typeof x === "string" ? x : x && x.url);
    if (u) return u;
  }
  return "";
}

function totalViews(l) {
  let v = Number(l.views) || 0;
  for (let i = 0; i < 10; i++) v += Number(l["views_" + i]) || 0;
  return v;
}

/**
 * A listing that may appear in either version: active, priced, has a photo,
 * not a test listing, not from an excluded (test/internal-flagged) seller.
 */
function isShowable(l, excludedSellers) {
  if (!l || !l.id || l.status !== "active" || l.isTest === true) return false;
  if (excludedSellers && l.sellerId && excludedSellers.has(l.sellerId)) return false;
  const ask = Number(l.ask);
  if (!Number.isFinite(ask) || ask <= 0) return false;
  return !!firstPhoto(l);
}

function formatPrice(ask) {
  const n = Number(ask);
  return Number.isInteger(n) ? `$${n.toLocaleString("en-US")}` :
    `$${n.toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
}

function listingUrl(id, version) {
  const q = new URLSearchParams({
    listing: String(id),
    utm_source: "email",
    utm_medium: "email",
    utm_campaign: version === "viewed" ? "still_available" : "new_this_week",
  });
  return `${SITE}/?${q.toString()}`;
}

function toItem(l, version) {
  return {
    id: String(l.id),
    title: String(l.title || "Golf gear").replace(/\s+/g, " ").trim().slice(0, 80),
    price: formatPrice(l.ask),
    imageUrl: firstPhoto(l),
    url: listingUrl(l.id, version),
  };
}

/**
 * Version (a). `views` = the user's listingViews docs ({listingId,
 * lastViewedAt}); `listingsById` = listing docs keyed by id.
 */
function pickViewedItems({uid, views, listingsById, excludedSellers}) {
  const seen = new Set();
  return (views || [])
      .slice()
      .sort((a, b) => ms(b.lastViewedAt) - ms(a.lastViewedAt))
      .map((v) => listingsById[v.listingId])
      .filter((l) => {
        if (!l || seen.has(l.id)) return false;
        seen.add(l.id);
        return l.sellerId !== uid && isShowable(l, excludedSellers);
      })
      .slice(0, MAX_VIEWED)
      .map((l) => toItem(l, "viewed"));
}

/**
 * Version (b): listings created in the last 7 days ranked by
 * watchlist then views; topped up from older active listings when the
 * week is thin so the email always has NEW_MIN items if they exist.
 */
function pickNewThisWeek({listings, excludedSellers, now = Date.now(), excludeSellerUid}) {
  const ok = (listings || []).filter((l) => isShowable(l, excludedSellers) &&
    (!excludeSellerUid || l.sellerId !== excludeSellerUid));
  const score = (l) => (Number(l.watchlistCount) || 0) * 3 + totalViews(l);
  const rank = (a, b) => score(b) - score(a) || ms(b.createdAt) - ms(a.createdAt);
  const fresh = ok.filter((l) => now - ms(l.createdAt) <= WEEK_MS).sort(rank);
  let picked = fresh.slice(0, NEW_MAX);
  if (picked.length < NEW_MIN) {
    const ids = new Set(picked.map((l) => l.id));
    const older = ok.filter((l) => !ids.has(l.id))
        .sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
    picked = picked.concat(older.slice(0, NEW_MIN - picked.length));
  }
  // One seller shouldn't fill the email: max 2 per seller.
  const perSeller = {};
  return picked.filter((l) => (perSeller[l.sellerId] = (perSeller[l.sellerId] || 0) + 1) <= 2)
      .map((l) => toItem(l, "new"));
}

/**
 * Decide the version for one user. Version (a) needs at least one item
 * still available; otherwise the user falls through to (b).
 */
function planForUser({uid, views, listingsById, newItems, excludedSellers}) {
  const viewed = pickViewedItems({uid, views, listingsById, excludedSellers});
  if (viewed.length) return {version: "viewed", items: viewed};
  return {version: "new", items: newItems || []};
}

function subjectFor(version, items) {
  if (version === "viewed") {
    return items.length === 1 ?
      `Still on the rack: ${items[0].title}` :
      `Still on the rack: ${items.length} items you looked at`;
  }
  return "New on TeeBox this week";
}

function previewFor(version, items) {
  return version === "viewed" ?
    "The gear you checked out hasn't sold yet. Take another look." :
    `${items.length} fresh listings from golfers this week.`;
}

/** Mask an email for dry-run logs: j***@g***.com */
function maskEmail(e) {
  const [u, d] = String(e || "").split("@");
  if (!d) return "***";
  const parts = d.split(".");
  return `${u.slice(0, 1)}***@${parts[0].slice(0, 1)}***.${parts.slice(1).join(".")}`;
}

module.exports = {
  pickViewedItems, pickNewThisWeek, planForUser, subjectFor, previewFor,
  isShowable, firstPhoto, formatPrice, listingUrl, maskEmail,
  MAX_VIEWED, NEW_MIN, NEW_MAX,
};

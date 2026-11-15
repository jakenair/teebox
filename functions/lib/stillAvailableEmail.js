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
// Jake 2026-11-15: hand-picked for the 11/16 send (seller's own photos, clear
// brand + model, a range of categories). Any pick no longer showable at send
// time (sold, removed) is dropped and the auto picks below fill the gap.
const NEW_PICKS = [
  "6gWgBBmmLmjhOAXYLqEp", // LAB Golf DF3 putter
  "B2FtN0T6n8rq3Q4y5Kmi", // KRANK Formula Fire driver head
  "NkObaz8CmXPEzgDpgYkY", // Ping s159 60° wedge
  "UFs3egF358FS5PVt2JTK", // Adidas 2025 Ryder Cup Bethpage polo
  "HRkxTGezEj6FCFoZCuJX", // Tommy Hilfiger 2002 US Open Bethpage polo
  "Knwy0zvU7BCgTojs9h8k", // Michael Jordan Celebrity Challenge hat
  "0bkcTXzkrBFHFRZTUaDW", // Titleist Vokey alignment sticks
  "m1ZQWm32yqGm8FsQcfdp", // Srixon limited edition driver headcover
];

// Auto picks must look like a real listing: the seller's own photo (no .webp,
// no eBay "s-l1600" or stock-style file names) and a specific title (3+
// words, not just brand + "collection"/"putter").
function photoName(l) {
  return decodeURIComponent(String(firstPhoto(l) || "").split("?")[0]).split("/").pop().toLowerCase();
}
function strongPhoto(l) {
  const f = photoName(l);
  if (!f || /\.webp$/.test(f) || /s-l\d{3,4}/.test(f)) return false;
  // Camera / phone uploads: IMG_1234.jpg, image.jpg, 1000010959.jpg, 2791.jpg.
  return /(^|_)(img_\d+|image|\d{3,})\.(jpe?g|png|heic)$/.test(f);
}
function strongTitle(l) {
  const t = String(l.title || "").trim();
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length < 3) return false;
  if (/^[^A-Z]*$/.test(t)) return false; // all lower-case: "broad bay golf flag"
  if (/\b(collection|stuff|lot|misc|various)\b/i.test(t) && words.length < 5) return false;
  return true;
}
const catOf = (l) => String(l.cat || "accessories").toLowerCase();

function pickNewThisWeek({listings, excludedSellers, now = Date.now(), excludeSellerUid, picks = NEW_PICKS}) {
  const all = (listings || []).filter((l) => isShowable(l, excludedSellers) &&
    (!excludeSellerUid || l.sellerId !== excludeSellerUid));
  const byId = Object.fromEntries(all.map((l) => [l.id, l]));
  const pinned = (picks || []).map((id) => byId[id]).filter(Boolean);
  if (pinned.length >= NEW_MIN) return pinned.slice(0, NEW_MAX).map((l) => toItem(l, "new"));
  const ok = all.filter((l) => strongPhoto(l) && strongTitle(l) && !pinned.includes(l));
  const score = (l) => (Number(l.watchlistCount) || 0) * 3 + totalViews(l);
  const rank = (a, b) => score(b) - score(a) || ms(b.createdAt) - ms(a.createdAt);
  const fresh = ok.filter((l) => now - ms(l.createdAt) <= WEEK_MS).sort(rank);
  // Fill after the pins, preferring categories not yet in the email.
  const have = new Set(pinned.map(catOf));
  fresh.sort((a, b) => (have.has(catOf(a)) - have.has(catOf(b))) || rank(a, b));
  let picked = pinned.concat(fresh).slice(0, NEW_MAX);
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
  pickViewedItems, pickNewThisWeek, NEW_PICKS, strongPhoto, strongTitle, planForUser, subjectFor, previewFor,
  isShowable, firstPhoto, formatPrice, listingUrl, maskEmail,
  MAX_VIEWED, NEW_MIN, NEW_MAX,
};

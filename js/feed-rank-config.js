// feed-rank-config.js — the ONE file to tune the "For You" home feed.
//
// Every listing gets a score = sum of (weight × component). Each component is
// roughly 0..1, so a weight reads as "how much this matters". Bump `version`
// whenever you change a number: it is logged with every impression/click
// (PostHog feed_impressions / feed_click) so you can compare before/after.
//
// No ML. The math lives in js/feed-rank.js; nothing in there needs editing to
// change how the feed behaves.
window.TB_FEED_CONFIG = {
  version: 'fy3-2026-12-22',

  weights: {
    fresh: 1.0,       // new listings start high and decay (see freshHalfLifeDays)
    affinity: 2.5,    // signed-in only: matches the buyer's categories/brands/price/flex
    popularity: 0.6,  // likes (watchlistCount), log-scaled
    quality: 1.0,     // penalties only: overpriced, stale, no brand (see quality)
    explore: 1.5,     // seeded random: rotates the catalog between visits (was 3.0 before appeal)
    appeal: 4.0,      // 2026-12-22: best-looking, best-quality gear first (see appeal)
    seen: 1.0,        // penalty for listings this device already scrolled past a lot
  },

  // Freshness: 1.0 when just listed, 0.5 after this many days, 0.25 after 2x.
  freshHalfLifeDays: 4,

  // 8+ likes = full like credit. Views only count for viewsShare of the total
  // and stop counting at viewsForFull: most views are people an ad dropped on
  // that listing, so a heavily advertised item must not win on views.
  popularity: { likesForFull: 8, viewsShare: 0.2, viewsForFull: 12 },

  quality: {
    noBrandPenalty: 0.15,
    // Overpriced: ask vs the AI estimate (listing.priceEstimate.mid when we
    // have one) or, failing that, the median ask of >= minPeers active
    // listings with the same brand AND category. Penalty starts above
    // `ratio` and caps at `maxPenalty`.
    overpriced: { ratio: 1.6, maxPenalty: 1.2, minPeers: 3 },
    // Stale: older than staleDays with zero likes.
    staleDays: 45,
    stalePenalty: 0.4,
  },

  // Appeal (2026-12-22, Jake: "the best quality and most attractive items at
  // the top"). 0..1 = condition + premium brand + price tier + photo count.
  // The shares add to 1. A brand counts when the listing's brand or title
  // contains one of `brands` (lower case).
  appeal: {
    shares: { condition: 0.25, brand: 0.25, price: 0.4, photos: 0.1 },
    condition: { 'new with tags': 1, 'new': 1, 'like new': 0.9, 'very good': 0.7, 'good': 0.35, 'fair': 0 },
    priceForFull: 500,   // ask at or above this gets full price credit (log scale)
    photosForFull: 4,
    brands: ['scotty cameron', 'bettinardi', 'l.a.b.', 'lab golf', 'pxg', 'miura', 'titleist', 'taylormade',
      'callaway', 'ping', 'mizuno', 'srixon', 'cobra', 'odyssey', 'toulon', 'evnroll', 'honma', 'epon', 'vokey',
      'cleveland', 'footjoy', 'peter millar', 'holderness', 'vessel', 'sun mountain', 'jones', 'stitch', 'g/fore',
      'malbon', 'greyson', 'rlx', 'ralph lauren', 'travismathew', 'lululemon', 'nike', 'adidas', 'bushnell'],
  },

  // How much each kind of match counts inside `affinity` (normalized 0..1).
  affinity: { category: 1.0, brand: 1.2, price: 0.7, flex: 0.5 },

  // Signals we log on this device (localStorage, per signed-in user). Weight =
  // how strongly one event says "I want this kind of thing". Older events fade
  // with signalHalfLifeDays.
  signals: {
    view: 1, favorite: 3, message: 3, savedSearch: 2, search: 1.5, cartAdd: 3,
    signalHalfLifeDays: 21,
    maxEvents: 300,
  },

  // Diversity, relaxed only when nothing else fits (mildest rule first):
  //   - one seller: at most maxPerSeller in any sellerWindow consecutive cards,
  //     and lateMaxPerSeller once lateFrom cards have been shown
  //   - one kind of item (driver, putter, polo ...): maxPerGroup in any `window`
  //   - one broad category: maxPerCategory in any `window`
  diversity: { sellerWindow: 12, maxPerSeller: 2, lateFrom: 160, lateMaxPerSeller: 4,
    window: 6, maxPerGroup: 2, maxPerCategory: 4 },

  // The first `size` cards: what a visitor decides on. 3 of every 4 go to the
  // lead kinds; caps are the most of one kind allowed. Anything that can't be
  // bought right now never appears here. A signed-in buyer's own taste replaces
  // the lead rule and the caps, except the ones in alwaysCap.
  top: {
    size: 24,
    lead: ['driver', 'wood', 'iron', 'wedge', 'putter'],
    caps: { putter: 4, driver: 4, wood: 4, iron: 5, wedge: 4, apparel: 3, shoes: 2, accessories: 2, headcovers: 1, balls: 1, shafts: 1, bags: 1 },
    alwaysCap: ['putter'],
  },

  // Discovery: these card positions (0 = first card) go to listings that
  // would otherwise rank below `fromRank`, least-seen first, rotating every
  // visit. Guarantees older listings get seen. [] turns it off. The rules
  // (2026-12-22: moved out of the first two rows of five; was [4, 10, 16, 22].)
  // above still apply to them.
  discovery: { slots: [9, 14, 19, 24], fromRank: 24 },

  // Exposure: each time a card is actually seen (>= 50% on screen for 0.6s)
  // it drops on this device from the NEXT visit on, so a returning visitor
  // meets mostly new cards. Forgotten after forgetDays.
  exposure: { perImpression: 1, maxPenalty: 2, forgetDays: 4 },

  // A visit = until 30 min of inactivity; the explore seed changes per visit,
  // never while scrolling.
  visitIdleMinutes: 30,
};

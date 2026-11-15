const test = require("node:test");
const assert = require("node:assert");
const S = require("../../lib/stillAvailableEmail");

const IMG = "https://firebasestorage.googleapis.com/v0/b/x/o/a.jpg";
const L = (id, o = {}) => ({id, status: "active", ask: 50, photos: [IMG], sellerId: "s1", createdAt: Date.now(), ...o});

test("viewed: only still-active, never own, no tests/excluded sellers, deduped, newest first, max 6", () => {
  const byId = {
    a: L("a"), b: L("b", {status: "sold"}), c: L("c", {sellerId: "me"}),
    d: L("d", {isTest: true}), e: L("e", {sellerId: "bad"}), f: L("f", {photos: []}),
    g: L("g", {photos: ["http://evil.example/x.jpg"]}), h: L("h"),
  };
  const views = [{listingId: "a", lastViewedAt: 1}, {listingId: "h", lastViewedAt: 5},
    {listingId: "a", lastViewedAt: 2}, ..."bcdefg".split("").map((x) => ({listingId: x, lastViewedAt: 3})),
    {listingId: "gone", lastViewedAt: 9}];
  const out = S.pickViewedItems({uid: "me", views, listingsById: byId, excludedSellers: new Set(["bad"])});
  assert.deepStrictEqual(out.map((i) => i.id), ["h", "a"]);
  assert.match(out[0].url, /\?listing=h&utm_source=email&utm_medium=email&utm_campaign=still_available$/);
  const many = Object.fromEntries([...Array(10)].map((_, i) => [`x${i}`, L(`x${i}`)]));
  assert.strictEqual(S.pickViewedItems({uid: "me", views: Object.keys(many).map((k) => ({listingId: k})), listingsById: many}).length, 6);
});

test("new: this week ranked by watch/views, max 2 per seller, top-up to 6", () => {
  const now = Date.now(); const old = now - 20 * 864e5;
  const ls = [
    L("w1", {sellerId: "A", watchlistCount: 5}), L("w2", {sellerId: "A", views_3: 40}),
    L("w3", {sellerId: "A", watchlistCount: 9}), L("w4", {sellerId: "B"}),
    L("o1", {sellerId: "C", createdAt: old}), L("o2", {sellerId: "D", createdAt: old - 1}),
    L("o3", {sellerId: "E", createdAt: old - 2}), L("sold", {status: "sold"}),
  ];
  // Auto path (no pins): fixtures get a camera photo and a specific title.
  const cam = "https://firebasestorage.googleapis.com/v0/b/x/o/listings%2Fu%2Fl%2F1_0_IMG_1234.jpg?alt=media";
  ls.forEach((l) => { l.photos = [cam]; l.title = "Scotty Cameron Newport 2 putter"; });
  const out = S.pickNewThisWeek({listings: ls, now, picks: []});
  assert.deepStrictEqual(out.map((i) => i.id), ["w2", "w3", "w4", "o1", "o2"]);
  // Pins win when at least 6 are still showable; a sold pin is dropped.
  const pins = ["w1", "w2", "w3", "w4", "o1", "o2", "sold"];
  assert.deepStrictEqual(S.pickNewThisWeek({listings: ls, now, picks: pins}).map((i) => i.id), ["w1", "w2", "w3", "w4", "o1", "o2"]);
});

test("plan falls back to new when nothing viewed is still available", () => {
  const p = S.planForUser({uid: "u", views: [{listingId: "z"}], listingsById: {}, newItems: [{id: "n"}]});
  assert.strictEqual(p.version, "new");
});

test("subjects, price format, masking", () => {
  assert.strictEqual(S.subjectFor("viewed", [{title: "Scotty Cameron Newport"}]), "Still on the rack: Scotty Cameron Newport");
  assert.strictEqual(S.subjectFor("viewed", [{}, {}, {}]), "Still on the rack: 3 items you looked at");
  assert.strictEqual(S.subjectFor("new", []), "New on TeeBox this week");
  assert.strictEqual(S.formatPrice(1200), "$1,200");
  assert.strictEqual(S.formatPrice(19.5), "$19.50");
  assert.strictEqual(S.maskEmail("jake@gmail.com"), "j***@g***.com");
});

test("new-this-week quality filters (Jake 2026-11-15)", () => {
  const ph = (f) => ({photos: ["https://firebasestorage.googleapis.com/v0/b/x/o/listings%2Fu%2Fl%2F" + f + "?alt=media"]});
  assert.strictEqual(S.strongPhoto(ph("1794660378039_0_IMG_6141.jpg")), true);
  assert.strictEqual(S.strongPhoto(ph("1794640929894_0_1000010959.jpg")), true);
  assert.strictEqual(S.strongPhoto(ph("1794344579531_0_s-l1600.webp")), false);
  assert.strictEqual(S.strongPhoto(ph("1794344579531_0_s-l1600.jpg")), false);
  assert.strictEqual(S.strongPhoto(ph("924809_0_loft-and-lie-grip-33-bunker.jpg")), false);
  assert.strictEqual(S.strongTitle({title: "Adidas Collection"}), false);
  assert.strictEqual(S.strongTitle({title: "Lab putter"}), false);
  assert.strictEqual(S.strongTitle({title: "broad bay golf flag"}), false);
  assert.strictEqual(S.strongTitle({title: "Ping s159 60° Lob Wedge E Grind"}), true);
  assert.strictEqual(S.NEW_PICKS.length, 8);
});

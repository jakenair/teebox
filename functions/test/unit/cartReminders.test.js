"use strict";
const {describe, it} = require("node:test");
const assert = require("assert");
const CR = require("../../lib/cartReminders");
const H = 3600e3;
const now = Date.UTC(2026, 11, 21, 18, 0);
const active = {status: "active", title: "Honma T World TW747 455 Driver 10.5* R", ask: 198, quantity: 1, photos: ["https://x.test/p.jpg"]};

describe("cart reminders v1", () => {
  it("first capture: pending, first email 2 h after", () => {
    const f = CR.capture(null, {email: " Buyer@Example.com ", uid: null, listingId: "abcdef1", source: "guest", now});
    assert.strictEqual(f.email, "buyer@example.com");
    assert.strictEqual(f.emailKey, require("../../lib/bounceHandling").addrKey("buyer@example.com"));
    assert.strictEqual(f.nextMs, now + 2 * H);
    assert.strictEqual(f.sent, 0);
  });
  it("a second open doesn't reset the clock; a new cycle only after 30 days", () => {
    assert.strictEqual(CR.capture({status: "pending", createdMs: now - H}, {email: "a@b.co", listingId: "abcdef1", now}), null);
    assert.strictEqual(CR.capture({status: "done", createdMs: now - 5 * 864e5}, {email: "a@b.co", listingId: "abcdef1", now}), null);
    assert.ok(CR.capture({status: "done", createdMs: now - 31 * 864e5}, {email: "a@b.co", listingId: "abcdef1", now}));
  });
  it("never sends after a purchase, an unsubscribe, or when the item is gone", () => {
    const r = {sent: 0};
    assert.strictEqual(CR.skipReason({r, listing: active, boughtSince: true, now}), "bought");
    assert.strictEqual(CR.skipReason({r, listing: active, optedOut: true, now}), "unsubscribed");
    assert.strictEqual(CR.skipReason({r, listing: null, now}), "listing_gone");
    for (const l of [{...active, status: "sold"}, {...active, status: "pending"}, {...active, hidden: true}, {...active, unavailable: true}, {...active, quantitySold: 1}])
      assert.strictEqual(CR.skipReason({r, listing: l, now}), "listing_unavailable");
    assert.strictEqual(CR.skipReason({r, listing: active, now}), "");
  });
  it("at most one reminder a day per person, at most two per item", () => {
    assert.strictEqual(CR.skipReason({r: {sent: 0}, listing: active, lastSentMs: now - 3 * H, now}), "daily_cap");
    assert.strictEqual(CR.skipReason({r: {sent: 0}, listing: active, lastSentMs: now - 25 * H, now}), "");
    assert.strictEqual(CR.skipReason({r: {sent: 2}, listing: active, now}), "done");
    const a1 = CR.afterSend({sent: 0, createdMs: now - 2 * H}, now);
    assert.strictEqual(a1.nextMs, now - 2 * H + 24 * H);
    assert.deepStrictEqual(CR.afterSend({sent: 1, createdMs: now - 24 * H}, now), {sent: 2, status: "done", lastSentMs: now, nextMs: null});
  });
  it("second email at least 6 h after the first when the first ran late", () => {
    assert.strictEqual(CR.afterSend({sent: 0, createdMs: now - 23 * H}, now).nextMs, now + 6 * H);
  });
  it("email: subject, price + flat shipping, link back, unsubscribe and postal address", () => {
    const c = CR.emailContent({n: 1, listing: active, listingId: "it4ha2x1MSmGUYkavVTN", shipCents: 1000, protCents: 248, unsubUrl: "https://teeboxmarket.com/unsubscribe.html?t=abc", postal: "TeeBox, 1 Main St"});
    assert.strictEqual(c.subject, "Still thinking about the Honma T World TW747 455 Driver 10.5* R?");
    assert.ok(c.html.includes("$198.00 + $10.00 shipping + $2.48 protection = $210.48"), c.text);
    assert.ok(c.url.startsWith("https://teeboxmarket.com/?listing=it4ha2x1MSmGUYkavVTN&checkout=1&utm_source=email&utm_medium=cart_reminder&utm_campaign=r1"));
    assert.ok(c.html.includes("unsubscribe.html?t=abc") && c.text.includes("unsubscribe.html?t=abc"));
    assert.ok(c.html.includes("TeeBox, 1 Main St"));
    const c2 = CR.emailContent({n: 2, listing: {...active, title: "<b>x</b>"}, listingId: "abcdef1", shipCents: null, unsubUrl: "u"});
    assert.ok(c2.subject.startsWith("The <b>x</b> is still"));
    assert.ok(!c2.html.includes("<b>x</b>") && c2.html.includes("&lt;b&gt;x&lt;/b&gt;"));
    assert.ok(c2.html.includes("$198.00 + shipping"));
  });
  it("account opt-outs: explicit no only; never opting in is not a no", () => {
    const O = (u) => CR.accountOptedOut(u, now);
    assert.strictEqual(O(null), false);
    assert.strictEqual(O({}), false);
    // default-off records (unticked at signup, migration) still get reminders
    assert.strictEqual(O({marketingConsent: {granted: false, source: "signup"}, emailPrefs: {abandonedCart: false}}), false);
    assert.strictEqual(O({marketingConsent: {granted: false, source: "migration_default_off"}, emailPrefs: {abandonedCart: false}}), false);
    // explicit no
    assert.strictEqual(O({marketingConsent: {granted: false, source: "prefs_toggle"}}), true);
    assert.strictEqual(O({emailPrefs: {cartReminder: false}}), true);
    assert.strictEqual(O({marketingConsent: {granted: true}, emailPrefs: {abandonedCart: false}}), true);
    assert.strictEqual(O({emailPrefs: {abandonedCart: false}}), true);
    assert.strictEqual(O({emailSuppressed: true}), true);
    assert.strictEqual(O({marketingPausedUntil: now + 3600e3}), true);
    assert.strictEqual(O({marketingPausedUntil: now - 3600e3}), false);
  });
  it("sends from hello@ with replies to the founder, under its own category", () => {
    assert.strictEqual(CR.FROM, "TeeBox <hello@mail.teeboxmarket.com>");
    assert.strictEqual(CR.REPLY_TO, "jakenair@teeboxmarket.com");
    assert.strictEqual(CR.CATEGORY, require("../../lib/email").CATEGORIES.CART_REMINDER);
  });
  it("validates emails", () => {
    assert.ok(CR.validEmail("a.b+c@mail.example.com"));
    for (const e of ["", "nope", "a@b", "a b@c.com", "x@y.c"]) assert.ok(!CR.validEmail(e), e);
  });
});

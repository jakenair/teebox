"use strict";
// 2026-12-21: checkout steps in statsEvents and the Admin daily funnel.
const {describe, it} = require("node:test");
const assert = require("assert");
const SE = require("../../lib/statsEvents");
const {funnel, surface} = require("../../statsDashboard")._internal;
const team = {uids: new Set(["team1"]), emails: new Set()};

describe("checkout steps (statsEvents)", () => {
  it("saves Stat: steps with reason, session, device and in-app browser", () => {
    const b = SE.build({name: "Stat:pay_blocked", eventId: "e1", listingId: "abc123", valueCents: 19800, platform: "web", guest: true, internal: false,
      reason: "card_incomplete", sid: "1234-abcd-5678", device: "android", iab: "Facebook", tz: "America/Chicago"});
    assert.strictEqual(b.doc.type, "pay_blocked");
    assert.strictEqual(b.doc.reason, "card_incomplete");
    assert.strictEqual(b.doc.sid, "1234-abcd-5678");
    assert.strictEqual(b.doc.device, "android");
    assert.strictEqual(b.doc.iab, "Facebook");
    assert.strictEqual(b.doc.outsideUS, false);
  });
  it("drops anything that isn't a clean value", () => {
    const b = SE.build({name: "Stat:fallback_used", eventId: "e2", listingId: "abc123", reason: "DROP TABLE; x", sid: "a b", device: "fridge", iab: "<script>"});
    assert.ok(!("reason" in b.doc) && !("sid" in b.doc) && !("device" in b.doc));
    assert.strictEqual(b.doc.iab, null);
  });
  it("keeps Meta events as they were (no checkout fields)", () => {
    const b = SE.build({name: "AddToCart", eventId: "e3", listingId: "abc123", reason: "x", iab: "Facebook"});
    assert.strictEqual(b.doc.type, "add_to_cart");
    assert.ok(!("iab" in b.doc) && !("reason" in b.doc));
  });
  it("ignores unknown names", () => {
    assert.strictEqual(SE.build({name: "Stat:purchase", eventId: "e4", listingId: "abc123"}), null);
    assert.strictEqual(SE.build({name: "Purchase", eventId: "e4", listingId: "abc123"}), null);
  });
});

describe("daily checkout funnel", () => {
  const ev = [
    {type: "add_to_cart"}, {type: "add_to_cart"}, {type: "add_to_cart", internal: true},
    {type: "checkout_started"}, {type: "checkout_started"},
    {type: "checkout_sheet_shown", iab: "Facebook", device: "android"}, {type: "checkout_sheet_shown", device: "iphone"}, {type: "checkout_sheet_shown", platform: "ios"},
    {type: "payment_form_ready"}, {type: "pay_tapped"},
    {type: "pay_blocked", reason: "card_incomplete"}, {type: "pay_blocked", reason: "card_incomplete"}, {type: "pay_blocked"},
    {type: "handoff_attempted"}, {type: "fallback_used", reason: "no_switch"}, {type: "handoff_banner_shown"}, {type: "wallet_unavailable"},
  ];
  const orders = [{livemode: true, buyerId: "b", sellerId: "s", listingId: "l1", itemCents: 8000}, {livemode: true, buyerId: "team1", sellerId: "s", listingId: "l2", itemCents: 100},
    {livemode: false, buyerId: "b", sellerId: "s", listingId: "l3", itemCents: 5}];
  it("counts each step, ours and test left out", () => {
    const f = funnel({events: ev, orders, team});
    assert.deepStrictEqual(f.steps.map((s) => s.count), [2, 2, 1, 1, 1]);
    assert.strictEqual(f.hiddenInternal, 1);
    assert.strictEqual(f.paidCents, 8000);
  });
  it("shows ours and test when asked", () => {
    const f = funnel({events: ev, orders, team, withInternal: true});
    assert.deepStrictEqual(f.steps.map((s) => s.count), [3, 2, 1, 1, 2]);
  });
  it("ranks Pay-blocked reasons, splits where checkout opened, and the hand-off", () => {
    const f = funnel({events: ev, orders, team});
    assert.deepStrictEqual(f.blocked, {total: 3, reasons: [{key: "card_incomplete", count: 2}, {key: "unknown", count: 1}]});
    assert.deepStrictEqual(f.surfaces.map((x) => x.key).sort(), ["Facebook in-app (Android)", "iOS app", "iPhone browser"]);
    assert.deepStrictEqual(f.handoff, {attempted: 1, success: 0, bannerShown: 1, bannerTaps: 0, fallback: [{key: "no_switch", count: 1}]});
    assert.strictEqual(f.walletUnavailable, 1);
  });
  it("names surfaces", () => {
    assert.strictEqual(surface({device: "desktop"}), "Desktop");
    assert.strictEqual(surface({device: "android"}), "Android browser");
    assert.strictEqual(surface({iab: "Instagram", device: "iphone"}), "Instagram in-app (iPhone)");
  });
});

describe("Live feed: our own and test hidden by default (2026-12-21)", () => {
  const {mergeFeed} = require("../../statsDashboard")._internal;
  it("drops internal rows unless asked", () => {
    const team = {uids: new Set(["t1"]), emails: new Set()};
    const now = Date.UTC(2026, 11, 21, 20);
    const at = (m) => ({toMillis: () => now - m * 60e3});
    const events = [{type: "add_to_cart", listingId: "a", at: at(1), internal: true}, {type: "add_to_cart", listingId: "b", at: at(2), internal: false}];
    const listings = [{id: "L1", title: "x", ask: 10, createdAt: at(3), sellerId: "t1"}, {id: "L2", title: "y", ask: 10, createdAt: at(4), sellerId: "s"}];
    const info = new Map([["a", {title: "A"}], ["b", {title: "B"}]]);
    const all = mergeFeed({listings, orders: [], events, info, team});
    const shown = mergeFeed({listings, orders: [], events, info, team, withInternal: false});
    assert.strictEqual(all.length, 4);
    assert.deepStrictEqual(shown.map((x) => x.title), ["B", "y"]);
  });
});

"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const hc = require("../../lib/shopify/healthCheck");
const {SYNC_TOPICS} = require("../../lib/shopify/shopApi");

const NOW = 1_767_000_000_000;

function healthySnapshot(overrides = {}) {
  return {
    shop: "sticksngrips.myshopify.com",
    cfg: {
      paused: false,
      testShops: ["sticksngrips.myshopify.com"],
      testUids: ["seller_1"],
    },
    app: {
      shopDomain: "sticksngrips.myshopify.com",
      status: "registered",
      expectedUid: "seller_1",
      priceMarkupPct: 5.5,
    },
    connection: {
      shopDomain: "sticksngrips.myshopify.com",
      status: "active",
      uid: "seller_1",
      locationGid: "gid://shopify/Location/999",
      consecutiveAuthFailures: 0,
      reconcilePassAtMs: NOW - 10 * 60 * 1000, // 10m ago
      lastWebhookAt: NOW - 5 * 60 * 1000,
      webhooksCheckedAtMs: NOW - 10 * 60 * 1000,
      webhooksMissing: [],
    },
    listings: [
      {id: "L1", source: "csv", status: "active"},
      {id: "L2", source: "shopify", status: "hidden"},
      {id: "L3", source: "csv", status: "sold"}, // ineligible, ignored
    ],
    linkedListingIds: new Set(["L1", "L2"]),
    items: [
      {id: "sticksngrips_1", state: "live", soldPushPending: false},
    ],
    restockRequests: [],
    doubleSales: [],
    syncLogs: [
      {outcome: "ok", atMs: NOW - 60 * 1000},
    ],
    ...overrides,
  };
}

test("healthy active pilot shop returns PASS and exit code 0", () => {
  const report = hc.evaluateShopHealth(healthySnapshot(), {nowMs: NOW});
  assert.equal(report.status, "PASS");
  assert.equal(report.counts.pass, 5);
  assert.equal(report.counts.warn, 0);
  assert.equal(report.counts.fail, 0);
  assert.equal(hc.exitCodeForReports([report], {strict: false}), 0);
  assert.equal(hc.exitCodeForReports([report], {strict: true}), 0);
  const text = hc.formatTextReport([report]);
  assert.match(text, /sticksngrips\.myshopify\.com \[PASS\]/);
});

test("unlinked CSV listings and 0% markup warning produce WARN (exit 0 default, exit 1 strict)", () => {
  const snap = healthySnapshot({
    app: {shopDomain: "sticksngrips.myshopify.com", status: "registered", expectedUid: "seller_1", priceMarkupPct: 0},
    listings: [
      {id: "L1", source: "csv", status: "active"},
      {id: "L2", source: "csv", status: "hidden"},
    ],
    linkedListingIds: new Set(["L1"]),
  });
  const report = hc.evaluateShopHealth(snap, {nowMs: NOW, warnZeroMarkup: true});
  assert.equal(report.status, "WARN");
  assert.equal(report.checks.find((c) => c.id === "app_connection").status, "WARN");
  assert.equal(report.checks.find((c) => c.id === "catalog_coverage").status, "WARN");
  assert.equal(report.checks.find((c) => c.id === "catalog_coverage").details.unlinkedCsv, 1);
  assert.equal(report.checks.find((c) => c.id === "catalog_coverage").details.hiddenUnlinkedCsv, 1);
  assert.equal(hc.exitCodeForReports([report], {strict: false}), 0);
  assert.equal(hc.exitCodeForReports([report], {strict: true}), 1);
});

test("paused config or unlisted shop fails gate check with exit code 1", () => {
  const pausedReport = hc.evaluateShopHealth(healthySnapshot({cfg: {paused: true, testShops: ["sticksngrips.myshopify.com"], testUids: ["seller_1"]}}), {nowMs: NOW});
  assert.equal(pausedReport.status, "FAIL");
  assert.equal(pausedReport.checks.find((c) => c.id === "gate").status, "FAIL");
  assert.equal(hc.exitCodeForReports([pausedReport]), 1);

  const unlistedReport = hc.evaluateShopHealth(healthySnapshot({cfg: {paused: false, testShops: [], testUids: ["seller_1"]}}), {nowMs: NOW});
  assert.equal(unlistedReport.status, "FAIL");
  assert.equal(unlistedReport.checks.find((c) => c.id === "gate").status, "FAIL");
});

test("disconnected connection or stale reconcile fails app_connection check", () => {
  const disc = hc.evaluateShopHealth(healthySnapshot({
    connection: {...healthySnapshot().connection, status: "needs_reauth"},
  }), {nowMs: NOW});
  assert.equal(disc.status, "FAIL");
  assert.equal(disc.checks.find((c) => c.id === "app_connection").status, "FAIL");

  const stale = hc.evaluateShopHealth(healthySnapshot({
    connection: {...healthySnapshot().connection, reconcilePassAtMs: NOW - 3 * 60 * 60 * 1000},
  }), {nowMs: NOW});
  assert.equal(stale.status, "FAIL");
  assert.match(stale.checks.find((c) => c.id === "app_connection").summary, /stale/);
});

test("missing webhook topic fails webhooks check (stored and live modes)", () => {
  const storedFail = hc.evaluateShopHealth(healthySnapshot({
    connection: {...healthySnapshot().connection, webhooksMissing: ["PRODUCTS_UPDATE"]},
  }), {nowMs: NOW});
  assert.equal(storedFail.checks.find((c) => c.id === "webhooks").status, "FAIL");

  const liveSubs = Object.fromEntries(SYNC_TOPICS.slice(0, 3).map((t) => [t, "gid://shopify/WebhookSubscription/1"]));
  const liveFail = hc.evaluateShopHealth(healthySnapshot({liveSubscriptions: liveSubs}), {nowMs: NOW});
  assert.equal(liveFail.checks.find((c) => c.id === "webhooks").status, "FAIL");
  assert.deepEqual(liveFail.checks.find((c) => c.id === "webhooks").details.missingTopics, [SYNC_TOPICS[3]]);
});

test("open double sale, stuck restock, and high 24h error count fail queues_incidents check", () => {
  const openDs = hc.evaluateShopHealth(healthySnapshot({
    doubleSales: [{id: "L1_1", open: true}],
  }), {nowMs: NOW});
  assert.equal(openDs.status, "FAIL");
  assert.equal(openDs.checks.find((c) => c.id === "queues_incidents").status, "FAIL");

  const stuckRestock = hc.evaluateShopHealth(healthySnapshot({
    restockRequests: [{id: "ord_1", status: "pending", createdAtMs: NOW - 45 * 60 * 1000}],
  }), {nowMs: NOW});
  assert.equal(stuckRestock.status, "FAIL");
  assert.equal(stuckRestock.checks.find((c) => c.id === "queues_incidents").details.stuckRestocks, 1);

  const freshRestock = hc.evaluateShopHealth(healthySnapshot({
    restockRequests: [{id: "ord_2", status: "pending", createdAtMs: NOW - 5 * 60 * 1000}],
  }), {nowMs: NOW});
  assert.equal(freshRestock.status, "WARN");
  assert.equal(freshRestock.checks.find((c) => c.id === "queues_incidents").status, "WARN");

  const manyErrors = hc.evaluateShopHealth(healthySnapshot({
    syncLogs: Array.from({length: 5}, (_, i) => ({outcome: "restock_failed", atMs: NOW - (i + 1) * 1000})),
  }), {nowMs: NOW});
  assert.equal(manyErrors.status, "FAIL");
  assert.equal(manyErrors.checks.find((c) => c.id === "queues_incidents").details.recentErrorCount24h, 5);
});

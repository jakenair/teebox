"use strict";
// Pure per-seller Shopify two-way sync health evaluator.
//
// Evaluates a read-only snapshot of Firestore + optional live Shopify webhook
// state for a shop and returns structured PASS / WARN / FAIL checks:
//   1. gate             Global & pilot gate (SHOPIFY_SYNC_OPEN, config/shopifySync)
//   2. app_connection   shopifyApps + shopifyConnections status, markup, reconcile age
//   3. webhooks         SYNC_TOPICS vs stored webhooksMissing / live subscriptions
//   4. catalog_coverage Active/hidden listings linked vs unlinked source:"csv"
//   5. queues_incidents Restock queue, pending sold pushes, open double sales, 24h logs
//
// Pure: no network, no Firestore. All I/O lives in scripts/shopify-sync-health.cjs.

const config = require("./config");
const {SYNC_TOPICS} = require("./shopApi");
const {markupFromApp} = require("./markup");
const {INELIGIBLE_STATUSES} = require("./csvLinker");

const DEFAULT_RECONCILE_STALE_MS = 60 * 60 * 1000; // 60 minutes (reconcile runs every 15 min)
const DEFAULT_STUCK_RESTOCK_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_LOG_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_LOG_FAIL_THRESHOLD = 5;

const RANK = {PASS: 0, WARN: 1, FAIL: 2};

function worstStatus(statuses) {
  let w = "PASS";
  for (const s of statuses) {
    if ((RANK[s] || 0) > (RANK[w] || 0)) w = s;
  }
  return w;
}

function toMs(v) {
  if (v == null) return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "object" && typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  return 0;
}

function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
}

/** 1. Global & pilot gate check. */
function checkGate({shop, cfg, app, connection}, {flags} = {}) {
  const enabled = config.syncEnabled(flags);
  const open = config.syncOpen(flags);
  const parsed = config.readSyncConfig(cfg);
  const inTestShops = parsed.testShops.includes(shop);
  const uid = (connection && connection.uid) || (app && app.expectedUid) || null;
  const inTestUids = uid ? parsed.testUids.includes(uid) : false;

  const details = {
    syncEnabled: enabled,
    syncOpen: open,
    paused: parsed.paused,
    inTestShops,
    uid,
    inTestUids,
  };

  if (!enabled) {
    return {id: "gate", name: "Global & pilot gate", status: "FAIL", summary: "SHOPIFY_SYNC_ENABLED is false", details};
  }
  if (parsed.paused) {
    return {id: "gate", name: "Global & pilot gate", status: "FAIL", summary: "config/shopifySync.paused is true (writes paused)", details};
  }
  if (!open && !inTestShops) {
    return {id: "gate", name: "Global & pilot gate", status: "FAIL", summary: "SHOPIFY_SYNC_OPEN=false and shop is not in config/shopifySync.testShops", details};
  }
  if (!open && uid && !inTestUids) {
    return {id: "gate", name: "Global & pilot gate", status: "FAIL", summary: `SHOPIFY_SYNC_OPEN=false and uid ${uid} is not in config/shopifySync.testUids`, details};
  }
  const mode = open ? "open to all shops" : "pilot mode (allowlisted)";
  return {id: "gate", name: "Global & pilot gate", status: "PASS", summary: `Unpaused, ${mode}`, details};
}

/** 2. App registry & connection health check. */
function checkAppConnection({shop, app, connection, linkedCount = 0}, {nowMs = Date.now(), reconcileStaleMs = DEFAULT_RECONCILE_STALE_MS, warnZeroMarkup = false} = {}) {
  const pct = markupFromApp(app);
  const appStatus = app ? app.status : "missing";
  const connStatus = connection ? connection.status : "missing";
  const uid = (connection && connection.uid) || null;
  const locationGid = (connection && connection.locationGid) || null;
  const authFailures = Number(connection && connection.consecutiveAuthFailures) || 0;
  const lastReconcileMs = Math.max(
      toMs(connection && connection.reconcilePassAtMs),
      toMs(connection && connection.lastFullSyncAt)
  );
  const lastWebhookMs = toMs(connection && connection.lastWebhookAt);
  const reconcileAgeMs = lastReconcileMs ? Math.max(0, nowMs - lastReconcileMs) : null;

  const details = {
    shop,
    appStatus,
    priceMarkupPct: pct,
    connectionStatus: connStatus,
    uid,
    locationGid,
    blockedReason: (connection && connection.blockedReason) || null,
    consecutiveAuthFailures: authFailures,
    lastReconcileMs: lastReconcileMs || null,
    reconcileAgeMs,
    lastWebhookMs: lastWebhookMs || null,
  };

  const failures = [];
  const warnings = [];

  if (!app) failures.push("shopifyApps doc missing");
  else if (app.status !== "registered") failures.push(`app status is "${app.status}" (expected "registered")`);

  if (!connection) failures.push("shopifyConnections doc missing (app not installed)");
  else {
    if (connection.status !== "active") failures.push(`connection status is "${connection.status}" (expected "active")`);
    if (!uid) failures.push("connection has no claimed uid");
    if (!locationGid) failures.push(`no locationGid (${connection.blockedReason || "unset"})`);
    if (connection.blockedReason) failures.push(`blockedReason=${connection.blockedReason}`);
  }

  if (connection && connection.status === "active") {
    if (reconcileAgeMs != null && reconcileAgeMs > reconcileStaleMs) {
      failures.push(`last reconcile is stale (${formatAge(reconcileAgeMs)} ago > ${formatAge(reconcileStaleMs)})`);
    } else if (reconcileAgeMs == null && linkedCount > 0) {
      failures.push("reconcile has never completed with linked listings present");
    } else if (reconcileAgeMs == null) {
      warnings.push("no completed reconcile recorded yet");
    }
    if (authFailures > 0) warnings.push(`consecutiveAuthFailures=${authFailures}`);
  }

  if (warnZeroMarkup && pct === 0) {
    warnings.push("priceMarkupPct is 0% (sync will copy raw Shopify prices)");
  }

  if (failures.length) {
    return {id: "app_connection", name: "App & connection", status: "FAIL", summary: failures.join("; "), details};
  }
  if (warnings.length) {
    return {id: "app_connection", name: "App & connection", status: "WARN", summary: `${warnings.join("; ")} (markup=${pct}%)`, details};
  }
  const recStr = reconcileAgeMs != null ? `reconcile ${formatAge(reconcileAgeMs)} ago` : "reconcile ok";
  return {id: "app_connection", name: "App & connection", status: "PASS", summary: `active, uid=${uid}, markup=${pct}%, ${recStr}`, details};
}

/** 3. Webhook subscriptions health check. */
function checkWebhooks({connection, liveSubscriptions = null}, {flags} = {}) {
  const webhooksOn = config.syncWebhooksOn(flags);
  const storedMissing = Array.isArray(connection && connection.webhooksMissing) ? connection.webhooksMissing : null;
  const checkedAtMs = toMs(connection && connection.webhooksCheckedAtMs);

  let missing = [];
  let source = "stored";
  if (liveSubscriptions && typeof liveSubscriptions === "object") {
    source = "live";
    missing = SYNC_TOPICS.filter((t) => !liveSubscriptions[t]);
  } else if (storedMissing) {
    missing = storedMissing.filter((t) => SYNC_TOPICS.includes(t));
  }

  const details = {
    syncWebhooksEnabled: webhooksOn,
    expectedTopics: SYNC_TOPICS,
    source,
    checkedAtMs: checkedAtMs || null,
    missingTopics: missing,
    liveSubscriptions: liveSubscriptions || null,
  };

  if (!webhooksOn) {
    return {id: "webhooks", name: "Webhook health", status: "FAIL", summary: "SHOPIFY_SYNC_WEBHOOKS is disabled", details};
  }
  if (missing.length) {
    return {id: "webhooks", name: "Webhook health", status: "FAIL", summary: `Missing webhook topics (${source}): ${missing.join(", ")}`, details};
  }
  if (source === "stored" && !checkedAtMs) {
    return {id: "webhooks", name: "Webhook health", status: "WARN", summary: "Webhook subscriptions have not been verified yet", details};
  }
  return {id: "webhooks", name: "Webhook health", status: "PASS", summary: `All ${SYNC_TOPICS.length} sync topics active (${source})`, details};
}

/** 4. Catalog coverage check (linked vs unlinked CSV listings). */
function checkCatalogCoverage({listings = [], linkedListingIds = new Set()}) {
  let totalEligible = 0;
  let linked = 0;
  let unlinkedCsv = 0;
  let unlinkedOther = 0;
  let hiddenLinked = 0;
  let hiddenUnlinkedCsv = 0;

  for (const l of listings) {
    if (!l || l.unavailable === true) continue;
    const status = String(l.status || "active").toLowerCase();
    if (INELIGIBLE_STATUSES.has(status)) continue;
    totalEligible++;
    const isLinked = linkedListingIds.has(String(l.id));
    const isHidden = status === "hidden";
    const isCsv = String(l.source || "").toLowerCase() === "csv";
    if (isLinked) {
      linked++;
      if (isHidden) hiddenLinked++;
    } else if (isCsv) {
      unlinkedCsv++;
      if (isHidden) hiddenUnlinkedCsv++;
    } else {
      unlinkedOther++;
    }
  }

  const details = {totalEligible, linked, unlinkedCsv, unlinkedOther, hiddenLinked, hiddenUnlinkedCsv};
  if (unlinkedCsv > 0) {
    return {
      id: "catalog_coverage",
      name: "Catalog coverage",
      status: "WARN",
      summary: `${linked} linked, ${unlinkedCsv} unlinked CSV listing${unlinkedCsv === 1 ? "" : "s"} (${hiddenUnlinkedCsv} hidden) — run link-csv-to-shopify.cjs`,
      details,
    };
  }
  if (totalEligible === 0) {
    return {id: "catalog_coverage", name: "Catalog coverage", status: "WARN", summary: "0 active/hidden listings for this seller", details};
  }
  return {
    id: "catalog_coverage",
    name: "Catalog coverage",
    status: "PASS",
    summary: `${linked}/${totalEligible} eligible listings linked (0 unlinked CSV)`,
    details,
  };
}

/** 5. Queue & incident health check (restocks, sold pushes, double sales, 24h logs). */
function checkQueuesAndIncidents(
    {items = [], restockRequests = [], doubleSales = [], syncLogs = []},
    {nowMs = Date.now(), stuckRestockMs = DEFAULT_STUCK_RESTOCK_MS, logWindowMs = DEFAULT_LOG_WINDOW_MS, logFailThreshold = DEFAULT_LOG_FAIL_THRESHOLD} = {}
) {
  const openDoubleSales = doubleSales.filter((d) => d && d.open === true);
  const failedRestocks = restockRequests.filter((r) => r && r.status === "failed");
  const pendingRestocks = restockRequests.filter((r) => r && r.status === "pending");
  const stuckRestocks = pendingRestocks.filter((r) => {
    const t = toMs(r.createdAtMs || r.updatedAtMs || r.createdAt);
    return t > 0 && (nowMs - t) > stuckRestockMs;
  });

  const soldPushPending = items.filter((it) => it && it.soldPushPending === true);
  const soldSyncBlocked = items.filter((it) => it && it.soldSyncBlocked === true);

  const cutoff = nowMs - logWindowMs;
  const recentLogs = syncLogs.filter((l) => l && toMs(l.atMs || l.createdAt) >= cutoff);
  const recentErrors = recentLogs.filter((l) => {
    const outcome = String(l.outcome || "").toLowerCase();
    return Boolean(l.error) || /(fail|error|refused|blocked|retry)/.test(outcome);
  });

  const details = {
    openDoubleSales: openDoubleSales.length,
    failedRestocks: failedRestocks.length,
    pendingRestocks: pendingRestocks.length,
    stuckRestocks: stuckRestocks.length,
    soldPushPending: soldPushPending.length,
    soldSyncBlocked: soldSyncBlocked.length,
    recentLogCount24h: recentLogs.length,
    recentErrorCount24h: recentErrors.length,
  };

  const failures = [];
  const warnings = [];

  if (openDoubleSales.length) failures.push(`${openDoubleSales.length} open double-sale incident${openDoubleSales.length === 1 ? "" : "s"}`);
  if (failedRestocks.length) failures.push(`${failedRestocks.length} failed restock request${failedRestocks.length === 1 ? "" : "s"}`);
  if (stuckRestocks.length) failures.push(`${stuckRestocks.length} stuck restock request${stuckRestocks.length === 1 ? "" : "s"} (>${formatAge(stuckRestockMs)})`);
  if (soldSyncBlocked.length) failures.push(`${soldSyncBlocked.length} sold-sync blocked item${soldSyncBlocked.length === 1 ? "" : "s"}`);
  if (recentErrors.length >= logFailThreshold) failures.push(`${recentErrors.length} sync errors in last 24h`);

  if (pendingRestocks.length > stuckRestocks.length) {
    warnings.push(`${pendingRestocks.length - stuckRestocks.length} pending restock request(s)`);
  }
  if (soldPushPending.length) warnings.push(`${soldPushPending.length} pending sold-sync push(es)`);
  if (recentErrors.length > 0 && recentErrors.length < logFailThreshold) {
    warnings.push(`${recentErrors.length} sync error(s) in last 24h`);
  }

  if (failures.length) {
    return {id: "queues_incidents", name: "Queues & incidents", status: "FAIL", summary: failures.join("; "), details};
  }
  if (warnings.length) {
    return {id: "queues_incidents", name: "Queues & incidents", status: "WARN", summary: warnings.join("; "), details};
  }
  return {
    id: "queues_incidents",
    name: "Queues & incidents",
    status: "PASS",
    summary: `0 open double sales, 0 pending restocks, 0 pending sold pushes, 0 errors (24h)`,
    details,
  };
}

/**
 * Evaluate full sync health for one shop.
 */
function evaluateShopHealth(snapshot, opts = {}) {
  const s = snapshot || {};
  const linkedListingIds = s.linkedListingIds instanceof Set ? s.linkedListingIds : new Set(s.linkedListingIds || []);
  const checks = [
    checkGate(s, opts),
    checkAppConnection({...s, linkedCount: linkedListingIds.size}, opts),
    checkWebhooks(s, opts),
    checkCatalogCoverage({listings: s.listings || [], linkedListingIds}),
    checkQueuesAndIncidents(s, opts),
  ];
  const status = worstStatus(checks.map((c) => c.status));
  const counts = {
    pass: checks.filter((c) => c.status === "PASS").length,
    warn: checks.filter((c) => c.status === "WARN").length,
    fail: checks.filter((c) => c.status === "FAIL").length,
  };
  return {shop: s.shop || "(unknown)", status, checks, counts};
}

/** Process exit code for one or more shop reports. */
function exitCodeForReports(reports, {strict = false} = {}) {
  const list = Array.isArray(reports) ? reports : [reports];
  for (const r of list) {
    if (!r || r.status === "FAIL") return 1;
    if (strict && r.status === "WARN") return 1;
  }
  return 0;
}

/** Human-readable CLI report formatter. */
function formatTextReport(reports) {
  const list = Array.isArray(reports) ? reports : [reports];
  const lines = [];
  for (const r of list) {
    lines.push(`=== ${r.shop} [${r.status}] ===`);
    for (const c of r.checks) {
      lines.push(`  [${c.status.padEnd(4)}] ${c.name}: ${c.summary}`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

module.exports = {
  DEFAULT_RECONCILE_STALE_MS,
  DEFAULT_STUCK_RESTOCK_MS,
  DEFAULT_LOG_WINDOW_MS,
  DEFAULT_LOG_FAIL_THRESHOLD,
  worstStatus,
  checkGate,
  checkAppConnection,
  checkWebhooks,
  checkCatalogCoverage,
  checkQueuesAndIncidents,
  evaluateShopHealth,
  exitCodeForReports,
  formatTextReport,
};

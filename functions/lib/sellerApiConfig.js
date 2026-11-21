"use strict";
// Seller API v1: environment config. Founder decisions 2026-11-20/21.
//
// One codebase serves two environments:
//   live     project teebox-market   keys pk_live_ / sk_conn_live_
//   sandbox  project teebox-sandbox  keys pk_test_ / sk_conn_test_
// Anything else (the emulator's demo-teebox, unit tests) runs as sandbox.
//
// SWITCHING TO THE REAL SANDBOX PROJECT is this one line: the sandbox
// project id. Nothing else names it.
const SANDBOX_PROJECT = "teebox-sandbox";
const LIVE_PROJECT = "teebox-market";

function projectId(env) {
  const e = env || process.env;
  if (e.GCLOUD_PROJECT) return e.GCLOUD_PROJECT;
  try { return JSON.parse(e.FIREBASE_CONFIG || "{}").projectId || ""; } catch (_e) { return ""; }
}

/** Resolve the environment from the project id. Pure (env injectable). */
function resolve(env) {
  const pid = projectId(env);
  const live = pid === LIVE_PROJECT;
  return {
    projectId: pid,
    mode: live ? "live" : "test",
    live,
    sandbox: !live,
    emulator: !live && pid !== SANDBOX_PROJECT,
    bucket: `${pid || "demo-teebox"}.firebasestorage.app`,
    partnerPrefix: live ? "pk_live_" : "pk_test_",
    connectionPrefix: live ? "sk_conn_live_" : "sk_conn_test_",
    baseUrl: live ? "https://api.teeboxmarket.com/v1" : "https://sandbox.api.teeboxmarket.com/v1",
    // The sandbox has no storefront, so its listings carry url: null.
    listingUrlBase: live ? "https://teeboxmarket.com/?listing=" : null,
  };
}

// Limits. Documented on /developers; change both together.
const LIMITS = {
  requestsPerMinute: 120, // per seller connection
  partnerRequestsPerMinute: 1200, // per partner key, all its sellers together
  listPageMax: 100,
  listPageDefault: 50,
  photoUrlsMax: 10,
  idempotencyHours: 24,
  auditDays: 90,
};

module.exports = {resolve, projectId, LIMITS, SANDBOX_PROJECT, LIVE_PROJECT};

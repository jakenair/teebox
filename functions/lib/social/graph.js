/**
 * functions/lib/social/graph.js — read-only Meta Graph API client (v27.0).
 *
 * Every request carries appsecret_proof = HMAC-SHA256(access_token) keyed with
 * the app secret (hex). Usage headers (X-App-Usage, X-Business-Use-Case-Usage)
 * are read on every response: at >= 80 % of any limit, or on a rate-limit error
 * code, the client backs off (exponential, capped) and refuses further calls,
 * so the caller stops that platform early and keeps what it already wrote.
 *
 * The token is only ever placed in the URL; URLs are never logged or put into
 * error messages.
 */
"use strict";
const crypto = require("crypto");

const GRAPH_VERSION = "v27.0";
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const USAGE_THRESHOLD = 80;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_CAP_MS = 30000;
const TIMEOUT_MS = 20000;

class RateLimited extends Error {
  constructor(msg) { super(msg); this.name = "RateLimited"; this.rateLimited = true; }
}
class GraphError extends Error {
  constructor(msg, code, status) { super(msg); this.name = "GraphError"; this.code = code == null ? null : code; this.status = status || 0; }
}

function appsecretProof(token, appSecret) {
  return crypto.createHmac("sha256", String(appSecret)).update(String(token)).digest("hex");
}

/** Full GET URL for a Graph path ("/me/accounts" or "me/accounts"). */
function buildUrl(path, params, token, appSecret) {
  const u = new URL(`${GRAPH_BASE}/${String(path).replace(/^\/+/, "")}`);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    u.searchParams.set(k, Array.isArray(v) ? v.join(",") : typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  u.searchParams.set("access_token", token);
  u.searchParams.set("appsecret_proof", appsecretProof(token, appSecret));
  return u.toString();
}

function isRateLimitCode(code) {
  const c = Number(code);
  return c === 4 || c === 17 || c === 32 || c === 613 || (c >= 80001 && c <= 80014);
}

const USAGE_FIELDS = ["call_count", "total_time", "total_cputime"];

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const k = Object.keys(headers).find((h) => h.toLowerCase() === name);
  return k ? headers[k] : null;
}

function safeJson(s) { try { return s ? JSON.parse(s) : null; } catch (_e) { return null; } }

/**
 * Parse X-App-Usage and X-Business-Use-Case-Usage.
 * @return {null|{app: object|null, buc: object|null, max: number}}
 */
function parseUsage(headers) {
  const app = safeJson(readHeader(headers, "x-app-usage"));
  const bucRaw = safeJson(readHeader(headers, "x-business-use-case-usage"));
  if (!app && !bucRaw) return null;
  let max = 0;
  const pick = (o) => {
    const out = {};
    for (const f of USAGE_FIELDS) {
      const n = Number(o && o[f]);
      if (Number.isFinite(n)) { out[f] = n; if (n > max) max = n; }
    }
    return out;
  };
  const appOut = app ? pick(app) : null;
  let bucOut = null;
  if (bucRaw && typeof bucRaw === "object") {
    bucOut = {};
    for (const entries of Object.values(bucRaw)) {
      for (const e of (Array.isArray(entries) ? entries : [entries])) {
        const p = pick(e);
        for (const [f, n] of Object.entries(p)) bucOut[f] = Math.max(bucOut[f] || 0, n);
      }
    }
  }
  return {app: appOut, buc: bucOut, max};
}

function shouldBackOff(usage) { return !!usage && usage.max >= USAGE_THRESHOLD; }

function backoffMs(n) { return Math.min(BACKOFF_BASE_MS * Math.pow(2, Math.max(0, n)), BACKOFF_CAP_MS); }

/** Strip anything token-shaped out of an error message before it is stored or logged. */
function sanitize(msg) {
  return String(msg || "").replace(/(access_token|appsecret_proof)=[^&\s]+/gi, "$1=[redacted]").replace(/EA[A-Za-z0-9]{20,}/g, "[redacted]").slice(0, 200);
}

/**
 * @param {{fetchImpl: Function, appSecret: string, sleep?: Function, backoff?: {n: number},
 *   onUsage?: Function, timeoutMs?: number}} o
 */
function makeClient(o) {
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const backoff = o.backoff || {n: 0};
  const timeoutMs = o.timeoutMs || TIMEOUT_MS;
  let stopped = false;
  let calls = 0;

  async function trip() {
    const ms = backoffMs(backoff.n);
    backoff.n += 1;
    stopped = true;
    await sleep(ms);
  }

  async function get(path, params, token) {
    if (stopped) throw new RateLimited("stopped after a rate-limit signal");
    if (!token) throw new GraphError(`${path}: no access token`, null, 0);
    const url = buildUrl(path, params, token, o.appSecret);
    calls += 1;
    let res;
    try {
      res = await o.fetchImpl(url, {method: "GET", signal: AbortSignal.timeout(timeoutMs)});
    } catch (e) {
      throw new GraphError(`${path}: ${e && e.name === "TimeoutError" ? "timed out" : "network error"}`, null, 0);
    }
    const usage = parseUsage(res.headers);
    if (usage && o.onUsage) o.onUsage(usage);
    let body = null;
    try { body = await res.json(); } catch (_e) { body = null; }
    const err = body && body.error;
    if (!res.ok || err) {
      const code = err && err.code != null ? Number(err.code) : null;
      if (isRateLimitCode(code) || res.status === 429) {
        await trip();
        throw new RateLimited(`${path}: rate limit (code ${code == null ? res.status : code})`);
      }
      throw new GraphError(`${path}: ${sanitize((err && err.message) || `HTTP ${res.status}`)}`, code, res.status);
    }
    // The data in hand is kept; the NEXT call refuses.
    if (shouldBackOff(usage)) await trip();
    return body || {};
  }

  /**
   * Walk a paged edge by its `after` cursor (rebuilt with our own URL builder,
   * so every page carries appsecret_proof). onPage(rows) returning false stops.
   */
  async function eachPage(path, params, token, onPage, maxPages = 10) {
    let after;
    for (let i = 0; i < maxPages; i++) {
      const body = await get(path, after ? {...params, after} : params, token);
      const rows = Array.isArray(body.data) ? body.data : [];
      const more = await onPage(rows);
      after = body.paging && body.paging.next && body.paging.cursors && body.paging.cursors.after;
      if (more === false || !after || !rows.length) return;
    }
  }

  return {get, eachPage, isStopped: () => stopped, calls: () => calls};
}

module.exports = {GRAPH_VERSION, GRAPH_BASE, USAGE_THRESHOLD, RateLimited, GraphError, appsecretProof, buildUrl,
  isRateLimitCode, parseUsage, shouldBackOff, backoffMs, sanitize, makeClient};

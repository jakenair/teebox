"use strict";
// Can this address's domain receive mail at all? (2026-12-07, bounce fix)
//
// 9 of December's bounces were typo domains. RFC 5321 section 5.1: a domain
// receives mail through its MX hosts; with no MX record, through its own
// A/AAAA address ("implicit MX"). So:
//   MX records present                       -> "ok"
//   a single null MX ("0 .", RFC 7505)        -> "undeliverable"
//   domain does not exist (NXDOMAIN)          -> "undeliverable"
//   no MX, but an A or AAAA record            -> "ok"
//   no MX, no A, no AAAA                      -> "undeliverable"
//   timeout, SERVFAIL, refused, anything else -> "unknown"  (allowed: a flaky
//                                                resolver never blocks mail)
// Reserved test TLDs (.test .invalid .example .localhost, RFC 2606/6761) are
// undeliverable without a lookup. Results are cached per instance.

const dns = require("dns");

const OK = "ok";
const UNDELIVERABLE = "undeliverable";
const UNKNOWN = "unknown";

const TTL_MS = {[OK]: 6 * 60 * 60 * 1000, [UNDELIVERABLE]: 60 * 60 * 1000, [UNKNOWN]: 60 * 1000};
const CACHE_MAX = 5000;
const LOOKUP_TIMEOUT_MS = 2500;

// Big providers we send to every day: no lookup needed.
const KNOWN_OK = new Set(["gmail.com", "googlemail.com", "icloud.com", "me.com", "mac.com", "yahoo.com",
  "outlook.com", "hotmail.com", "live.com", "msn.com", "aol.com", "proton.me", "protonmail.com",
  "privaterelay.appleid.com", "teeboxmarket.com", "mail.teeboxmarket.com", "resend.dev"]);
const RESERVED_TLD = /\.(test|invalid|example|localhost)$/i;

/** Lower-case domain of an address, or "" when there is none; pure. */
function domainOf(email) {
  const s = String(email || "").trim().toLowerCase();
  const at = s.lastIndexOf("@");
  if (at < 1 || at === s.length - 1) return "";
  return s.slice(at + 1).replace(/\.$/, "");
}

/** "ab***@gmail.com": safe for logs and alerts; pure. */
function maskEmail(email) {
  const s = String(email || "").trim();
  const at = s.lastIndexOf("@");
  if (at < 0) return s ? "***" : "";
  return `${s.slice(0, Math.min(2, at))}***@${s.slice(at + 1).toLowerCase()}`;
}

const code = (e) => String((e && e.code) || "");
const NOT_FOUND = new Set(["ENOTFOUND", "NXDOMAIN"]);
const NO_DATA = new Set(["ENODATA"]);

function defaultResolver() {
  const r = new dns.promises.Resolver({timeout: LOOKUP_TIMEOUT_MS, tries: 1});
  return {resolveMx: (d) => r.resolveMx(d), resolve4: (d) => r.resolve4(d), resolve6: (d) => r.resolve6(d)};
}

/**
 * One uncached lookup. Never throws.
 * @param {string} domain
 * @param {{resolveMx: Function, resolve4: Function, resolve6: Function}} resolver
 * @return {Promise<{status: string, why: string}>}
 */
async function lookupDomain(domain, resolver) {
  if (!domain || !domain.includes(".")) return {status: UNDELIVERABLE, why: "no-domain"};
  if (RESERVED_TLD.test(domain)) return {status: UNDELIVERABLE, why: "reserved-tld"};
  if (KNOWN_OK.has(domain)) return {status: OK, why: "known"};
  try {
    const mx = await resolver.resolveMx(domain);
    if (Array.isArray(mx) && mx.length) {
      const real = mx.filter((m) => m && m.exchange && m.exchange !== ".");
      return real.length ? {status: OK, why: "mx"} : {status: UNDELIVERABLE, why: "null-mx"};
    }
  } catch (e) {
    if (NOT_FOUND.has(code(e))) return {status: UNDELIVERABLE, why: "nxdomain"};
    if (!NO_DATA.has(code(e))) return {status: UNKNOWN, why: `mx-${code(e) || "error"}`};
  }
  // No MX: RFC 5321 implicit MX, the domain's own address.
  let unknown = "";
  for (const fam of ["resolve4", "resolve6"]) {
    try {
      const a = await resolver[fam](domain);
      if (Array.isArray(a) && a.length) return {status: OK, why: fam === "resolve4" ? "a" : "aaaa"};
    } catch (e) {
      if (!NOT_FOUND.has(code(e)) && !NO_DATA.has(code(e))) unknown = unknown || `${fam}-${code(e) || "error"}`;
    }
  }
  return unknown ? {status: UNKNOWN, why: unknown} : {status: UNDELIVERABLE, why: "no-mx-no-a"};
}

/**
 * Cached checker. `make()` gives tests their own cache, clock and resolver.
 * @param {{resolver?: object, now?: Function}} [opts]
 * @return {{check: function(string): Promise<{status: string, why: string, domain: string, cached: boolean}>, cache: Map}}
 */
function make(opts = {}) {
  const cache = new Map();
  const now = opts.now || Date.now;
  let resolver = opts.resolver || null;
  async function check(email) {
    const domain = domainOf(email);
    const hit = cache.get(domain);
    if (hit && hit.exp > now()) return {...hit.r, domain, cached: true};
    if (!resolver) resolver = defaultResolver();
    const r = await lookupDomain(domain, resolver);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(domain, {r, exp: now() + TTL_MS[r.status]});
    return {...r, domain, cached: false};
  }
  return {check, cache};
}

const shared = make();

/**
 * users/{uid} fields for a check result: a soft flag, never a block. Unknown
 * writes nothing. Pure.
 * @param {{status: string, why: string}} r
 * @param {*} stamp server timestamp value
 * @return {(object|null)}
 */
function profileFlag(r, stamp) {
  if (!r || r.status === UNKNOWN) return null;
  return r.status === UNDELIVERABLE ?
    {emailDomainOk: false, emailDomainWhy: r.why, emailDomainCheckedAt: stamp} :
    {emailDomainOk: true, emailDomainCheckedAt: stamp};
}

module.exports = {checkEmailDomain: shared.check, make, lookupDomain, domainOf, maskEmail, profileFlag,
  OK, UNDELIVERABLE, UNKNOWN, TTL_MS};

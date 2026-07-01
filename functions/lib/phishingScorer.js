// functions/lib/phishingScorer.js
//
// Behavioral phishing scorer for in-app messages. PURE + dependency-free so it
// is unit-testable with node:test and reusable outside the trigger. It does NOT
// do any I/O — the caller supplies behavioral context (account age, recent
// message volume, the admin-extensible known-bad-domain list).
//
// This complements (does not replace) the existing content/PII moderation in
// moderateMessage + the knownBadDomains hard-block in sendMessage. Those catch
// *known* bad content; this scores *behavioral* phishing patterns that evade a
// static blocklist: steering payment off-platform, urgency pressure, contact
// exfiltration, novel link patterns, and new-account velocity.
//
// NOT YET DEPLOYED — wired via antiPhisher.js; ship per IMPROVEMENT_PASS report.

"use strict";

/** Risk actions, in ascending severity. @enum {string} */
const PHISH_ACTION = {
  ALLOW: "allow", // below flag threshold — nothing written
  FLAG: "flag", // queue for review, message stays delivered
  QUARANTINE: "quarantine", // queue + strong signal; hide pending review
};

// Score thresholds. Tuned conservatively so a single weak signal never
// quarantines; steering + any second signal does.
const FLAG_THRESHOLD = 3;
const QUARANTINE_THRESHOLD = 6;

// Signal weights. Payment-steering is the strongest single phishing tell on a
// marketplace ("pay me on Venmo, skip the app") — it defeats buyer protection.
const WEIGHTS = {
  externalPayment: 5,
  knownBadLink: 6,
  urlShortener: 3,
  externalLink: 2,
  contactExfil: 2,
  urgency: 2,
  newAccountVelocity: 3,
};

// Off-platform payment steering. Word-boundary matched, case-insensitive.
const PAYMENT_PATTERNS = [
  /\bvenmo\b/i, /\bpaypal\b/i, /\bcash\s?app\b/i, /\bzelle\b/i,
  /\bwire\s+transfer\b/i, /\bwestern\s+union\b/i, /\bmoneygram\b/i,
  /\be-?transfer\b/i, /\bgift\s?cards?\b/i, /\bbitcoin\b/i, /\bbtc\b/i,
  /\bcrypto\b/i, /\busdt\b/i, /\beth\b/i,
  /\bpay\s+(?:me\s+)?(?:directly|outside|off[\s-]?app|off[\s-]?platform)\b/i,
  /\b(?:off[\s-]?app|off[\s-]?platform)\b/i,
  /\b(?:skip|avoid|bypass)\s+(?:the\s+)?(?:app|platform|fees?|checkout)\b/i,
  /\bkeep\s+it\s+off\s+the\s+app\b/i,
];

// Urgency / pressure language.
const URGENCY_PATTERNS = [
  /\bact\s+now\b/i, /\blast\s+chance\b/i, /\bhurry\b/i, /\bonly\s+today\b/i,
  /\bbefore\s+it'?s?\s+gone\b/i, /\blimited\s+time\b/i, /\bright\s+now\b/i,
  /\bexpires?\s+(?:today|soon|in)\b/i, /\bdon'?t\s+miss\b/i,
  /\burgent\b/i, /\bimmediately\b/i,
];

// Common link shorteners (novel-link tell even if the domain isn't blocklisted).
const SHORTENERS = [
  "bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "buff.ly", "is.gd",
  "cutt.ly", "rebrand.ly", "shorturl.at", "rb.gy", "linktr.ee",
];

// Bare-domain / URL detector (http(s):// OR bare host.tld). Intentionally broad;
// we only *flag* generic links, we don't block them.
const URL_RE =
  /\b((?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?)\b/gi;
const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i;
// 7+ digit run (loose phone tell), tolerant of spaces/dashes/parens/+.
const PHONE_RE = /(?:\+?\d[\s().-]?){7,}\d/;

/**
 * Extract the registrable-ish host from a matched URL/host token.
 * @param {string} token
 * @returns {string} lowercased host, or "" if not parseable.
 */
function hostOf(token) {
  if (!token) return "";
  let t = String(token).trim().toLowerCase();
  t = t.replace(/^https?:\/\//, "");
  t = t.split("/")[0].split("?")[0].split("#")[0];
  return t;
}

/**
 * Score a message's behavioral phishing risk. Pure — no I/O.
 *
 * @param {string} text Raw message text.
 * @param {object} [ctx] Behavioral context (all optional).
 * @param {number} [ctx.senderAccountAgeMs] Age of the sender account in ms.
 * @param {number} [ctx.senderRecentMsgCount] Sender messages in a recent window.
 * @param {string[]} [ctx.knownBadDomains] Admin-extensible bad-domain list.
 * @returns {{score:number, signals:Array<{type:string,weight:number,match:string}>, action:string}}
 */
function scorePhishingRisk(text, ctx) {
  const out = {score: 0, signals: [], action: PHISH_ACTION.ALLOW};
  const s = (text == null ? "" : String(text));
  if (!s.trim()) return out;
  const c = ctx || {};
  const badDomains = Array.isArray(c.knownBadDomains) ?
    c.knownBadDomains.map((d) => String(d).toLowerCase()) : [];

  const add = (type, weight, match) => {
    out.score += weight;
    out.signals.push({type, weight, match: String(match).slice(0, 80)});
  };

  // 1. Off-platform payment steering (strongest single tell).
  let steered = false;
  for (const re of PAYMENT_PATTERNS) {
    const m = s.match(re);
    if (m) {
      add("external_payment", WEIGHTS.externalPayment, m[0]);
      steered = true;
      break; // one hit is enough; don't stack duplicate payment signals
    }
  }

  // 2. Urgency / pressure.
  for (const re of URGENCY_PATTERNS) {
    const m = s.match(re);
    if (m) {
      add("urgency", WEIGHTS.urgency, m[0]);
      break;
    }
  }

  // 3. Links — known-bad > shortener > generic. Scan all URL-ish tokens.
  const urlMatches = s.match(URL_RE) || [];
  let linkScored = null; // remember strongest single link signal
  for (const tok of urlMatches) {
    const host = hostOf(tok);
    if (!host || host.indexOf(".") === -1) continue;
    if (badDomains.some((d) => host === d || host.endsWith("." + d))) {
      linkScored = ["known_bad_link", WEIGHTS.knownBadLink, host];
      break; // known-bad is terminal
    }
    if (SHORTENERS.includes(host)) {
      if (!linkScored || linkScored[1] < WEIGHTS.urlShortener) {
        linkScored = ["url_shortener", WEIGHTS.urlShortener, host];
      }
    } else if (!linkScored) {
      linkScored = ["external_link", WEIGHTS.externalLink, host];
    }
  }
  if (linkScored) add(linkScored[0], linkScored[1], linkScored[2]);

  // 4. Contact-info exfiltration (moving the conversation off-platform).
  const em = s.match(EMAIL_RE);
  if (em) add("contact_email", WEIGHTS.contactExfil, em[0]);
  else if (PHONE_RE.test(s)) {
    add("contact_phone", WEIGHTS.contactExfil, "phone-like");
  }

  // 5. New-account velocity — a brand-new account blasting messages that ALSO
  // steer payment or drop links is the classic burner-phisher pattern. Only
  // escalate when it co-occurs with a link/payment signal (avoids penalizing
  // a legitimate eager new buyer).
  const ageMs = Number(c.senderAccountAgeMs);
  const recent = Number(c.senderRecentMsgCount);
  const isNew = Number.isFinite(ageMs) && ageMs >= 0 &&
    ageMs < 24 * 60 * 60 * 1000;
  const isBlasting = Number.isFinite(recent) && recent >= 5;
  if (isNew && isBlasting && (steered || linkScored)) {
    add("new_account_velocity", WEIGHTS.newAccountVelocity,
        `age<24h,msgs=${recent}`);
  }

  out.action = out.score >= QUARANTINE_THRESHOLD ? PHISH_ACTION.QUARANTINE :
    out.score >= FLAG_THRESHOLD ? PHISH_ACTION.FLAG : PHISH_ACTION.ALLOW;
  return out;
}

module.exports = {
  scorePhishingRisk,
  PHISH_ACTION,
  FLAG_THRESHOLD,
  QUARANTINE_THRESHOLD,
  WEIGHTS,
  // exported for tests / reuse
  _internal: {hostOf, SHORTENERS, PAYMENT_PATTERNS, URGENCY_PATTERNS},
};

"use strict";
// An eBay description and its item specifics -> short factual text and specs
// (2026-12-17). Same rules as the approved Bay Golf and Gimmie imports:
// shipping, returns, payment, store links and contact details never come over.
const {cleanTitle, hand, flex, loftIn, lengthIn} = require("./titleRules");

const ENT = {amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', ndash: "-", mdash: "-", deg: "°", frac12: "1/2", hellip: "..."};
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
    if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 31 ? String.fromCodePoint(n) : " "; }
    return ENT[e.toLowerCase()] ?? " ";
  });
}

// A sentence/line containing any of these is boilerplate or eBay-only language and is dropped whole.
const DROP = [
  /\bship(ping|s|ped)?\b/i, /\bUSPS\b|\bUPS\b|\bFedEx\b|\bpostage\b|\bpriority mail\b|\bground advantage\b/i, /\breturns?\b|\brefund/i,
  /\bpay(ment|pal)?\b|\binvoice\b/i, /\bbest offer\b|\bor best\b|\bOBO\b/i, /\bauction/i, /\bbid(s|der|ding)?\b/i,
  /\bmy other\b|\bother (items|listings|auctions)\b|\bmy store\b|\bstore\b|\bcheck out\b/i, /\bfeedback\b|\bpositive\b|\bstars?\b/i,
  /\bebay\b/i, /\bcombine[ds]?\b|\bbundle\b/i, /\binternational\b|\bglobal shipping\b|\bcountr(y|ies)\b/i, /\bthanks?\b|\bthank you\b|\bgood luck\b|\bhappy bidding\b/i,
  /\bwatch(ing|list)\b/i, /\bcontact me\b|\bmessage me\b|\bquestions?\b|\bask\b/i, /\bhandling\b|\bbusiness days?\b|\bwithin \d+ days?\b/i,
  /\bsee (all )?(photos|pictures|pics)\b|\bplease (see|look|view)\b|\bpictured\b|\bas shown\b|\bphotos? (are|is) (part|of the actual)/i,
  /\bsales? tax\b|\bnon-?paying\b|\bunpaid\b|\bpick ?up\b|\blocal\b/i,
  // Seller sign-off template (Bay Golf's runs on every listing): greetings, promises, regards, team name.
  /\bhope this (message|note) finds\b|\bthrilled\b|\belect to proceed\b|\bworking diligently\b|\bas timely a manner\b/i,
  /\bshopping experience\b|\btrust in our business\b|\breliable resource\b|\blook forward\b|\bdon'?t hesitate\b|\breach out\b/i,
  /^(kind|best|warm) regards\b|^regards\b|^sincerely\b|^cheers\b|\bexchange team\b|^the [\w' ]{2,40} team\.?$/i,
];
// Phrases cut out of an otherwise factual line (the line itself is kept).
const STRIP = [
  /[,;-]?\s*\b(please\s+)?(see|view|look at|check)\s+(all\s+)?(the\s+)?(photos|pictures|pics|images)(\s+for\s+(details|condition))?\b[.!]*/gi,
];

function cleanDescription(html, {max = 600} = {}) {
  if (!html) return "";
  let s = String(html)
      .replace(/\s*\r?\n\s*/g, " ") // source line wraps are not breaks in HTML
      .replace(/<(script|style|head|title|noscript|iframe)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<\s*(br|\/p|\/div|\/li|\/h\d|\/tr|li|p|div|h\d)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ");
  s = decode(s).replace(/https?:\/\/\S+/gi, " ").replace(/[ \t ]+/g, " ");
  const parts = s.split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9])/).map((x) => x.trim()).filter(Boolean);
  const kept = []; const seen = new Set();
  for (let p of parts) {
    p = p.replace(/^[-*•·\s]+/, "").replace(/\s+/g, " ").trim();
    for (const re of STRIP) p = p.replace(re, "");
    p = p.replace(/[\s,;-]+$/, "").trim();
    if (p.length < 3 || !/[a-z0-9]/i.test(p)) continue;
    if (DROP.some((re) => re.test(p))) continue;
    if (/^[A-Z0-9 .,'"&/-]{4,}$/.test(p) && p.length < 40 && !/\d/.test(p)) continue; // shouty banner headings
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(/[.!?]$/.test(p) ? p : p + ".");
  }
  let out = "";
  for (const k of kept) { if ((out + " " + k).trim().length > max) break; out = (out + " " + k).trim(); }
  return out.replace(/!+/g, ".").replace(/\.\.+/g, ".").replace(/\b(\d{1,2}(?:\.\d)?)\s?\*(?=\s|$|[,.])/g, "$1°");
}

// --- item specifics -> spec fields ---
function flexFrom(v) {
  const s = String(v || "").toLowerCase();
  if (!s) return null;
  if (/x-?stiff|extra stiff|\bx\b|tour x|\btx\b/.test(s)) return /\btx\b|tour x/.test(s) ? "TX" : "X";
  if (/stiff|\bs\b|firm/.test(s)) return "S";
  if (/regular|\br\b/.test(s)) return "R";
  if (/senior|\ba\b|amateur/.test(s)) return "A";
  if (/ladies|women|\bl\b/.test(s)) return "L";
  return null;
}
function handFrom(v) {
  const s = String(v || "").toLowerCase();
  if (/left/.test(s)) return "LH";
  if (/right/.test(s)) return "RH";
  return null;
}
const num = (v) => { const m = /(\d{1,2}(?:\.\d)?)/.exec(String(v || "")); return m ? Number(m[1]) : null; };

const lengthOf = (v) => { const s = String(v || ""); const f = /(\d{2})[\s-]+(\d)\/(\d)/.exec(s); if (f) return Number(f[1]) + f[2] / f[3]; const m = /(\d{1,2}(?:\.\d+)?)/.exec(s); return m ? Number(m[1]) : null; };

/** Spec values from eBay item specifics (lower-cased names), not yet matched to our option lists. */
function specsFromAspects(a, category) {
  const out = {};
  const pick = (...names) => { for (const n of names) if (a[n]) return a[n]; return null; };
  const model = pick("model", "club model", "product line", "series");
  if (model) out.model = model.slice(0, 60);
  const fx = flexFrom(pick("shaft flex", "flex"));
  if (fx) out.flex = category === "shaft" || fx !== "TX" ? fx : "X";
  const h = handFrom(pick("dexterity", "handedness", "hand"));
  if (h) out.dexterity = h;
  const sm = pick("shaft material");
  if (sm && /graphite/i.test(sm)) out.shaftType = "Graphite"; else if (sm && /steel/i.test(sm)) out.shaftType = "Steel";
  const loft = num(pick("loft", "club loft", "loft (degrees)"));
  if (loft != null) out.loftNum = loft;
  const len = lengthOf(pick("length", "club length", "shaft length", "putter length", "item length"));
  if (len != null) out.lengthNum = len;
  const shaft = pick("shaft", "shaft model", "shaft brand");
  if (shaft) out.shaftModel = shaft.slice(0, 60);
  const shape = pick("head shape", "putter head shape", "head type");
  if (shape) out.headStyle = /mid/i.test(shape) ? "Mid-mallet" : /mallet/i.test(shape) ? "Mallet" : /blade/i.test(shape) ? "Blade" : null;
  const clubNum = pick("club number", "iron number");
  if (clubNum) { const m = /\b([1-9]|pw)\b/i.exec(clubNum); if (m) out.ironNumber = m[1].toUpperCase(); }
  const setMakeup = pick("set makeup", "set includes");
  if (setMakeup) { const m = /\b([2-7])\s*-\s*(pw|sw|gw|aw|lw|9)\b/i.exec(setMakeup); if (m) { out.setFrom = m[1]; out.setTo = m[2].toUpperCase(); } }
  const brand = pick("brand");
  if (brand && !/unbranded|does not apply/i.test(brand)) out.brand = brand.slice(0, 60);
  const ct = category === "shaft" ? pick("shaft type", "club type", "type") : pick("club type", "golf club type", "type");
  if (ct) out.clubType = category === "shaft" ? ct.replace(/\s*wood$/i, "").replace(/^fairway$/i, "Fairway") : ct;
  for (const k of Object.keys(out)) if (out[k] == null) delete out[k];
  return out;
}


const TAIL = /^(condition chart|thank(s|\s?you)\b|shipping\s*:|shipping\b.*\b(business day|insured)|return policy|we (have been|ship|take|will|were not)\b|please (check out|read our|visit)\b|as a company|return information|for more return)/i;
const BOILER = /hurricane|\bebay\b|\brefund|\breturns?\b|\bshipp(ed|ing)\b|\bship\b|insured|insurance|feedback|buyers?\b|our (listing|pictures|photos|other|store|item)|questions?\b|\bplease\b|reasonable offer|\boffers?\b|ASAP|holidays|weekends|business day|thank|it'?s a gimmie|condition chart|\bstore\b|per your request|\bwe can\b|let us know|feel free/i;
const MARKETING = /\b(stylish|touch of|reputable|get your hands|buy now|you can be sure|premium|the product is|this is a|this (right|left)[- ]handed|this (head ?cover|club is)|designed specifically|the (arnold|callaway|tommy|titleist|taylormade|vokey|ladies)\b.* (is|features)|white, gold|is a right-handed|the club (is|number)|improve your game|in style|perfect for|perfect (choice|addition)|look no further|looking for|designed (to|for)|crafted|ideal for|great (addition|choice)|take your|elevate your|enhance|whether you|don'?t miss|must[- ]have|high[- ]quality|top[- ]quality|ensur(e|es|ing)|boasts?|experience the|any golfer|golf enthusiast|will help you|sure to)\b/i;
const WEAR = /\b(wear|worn|scratch\w*|scuff\w*|rust\w*|dent\w*|ding\w*|chip(ped|s)?|crack\w*|nick\w*|sky ?mark\w*|bag chatter|blemish\w*|bent|loose|missing|repair\w*|refinish\w*|repaint\w*|re-?groov\w*|re-?shaft\w*|fad(ed|ing)|paint|rattle\w*|glue|torn|tear|stain\w*|discolor\w*|damage\w*|as[- ](is|in))\b/i;
const USEFUL = /\b(grips?|measures?|inches|head ?cover|adapter|bounce|grind|includ\w*|shaft band|original|custom|new|lie|loft|swing ?weight)\b|\d\s*"/i;
const CONTACT = /[\w.+-]+@[\w-]+\.\w+|\(?\b\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b|\b(call|text) (me|us)\b|\b(whatsapp|venmo|zelle|cash ?app|instagram|facebook)\b|\bwww\.|https?:|\.com\b/i;

function lines(html) {
  const s = decode(String(html || "").replace(/<(script|style|head|title|noscript|iframe)[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(/\s+/g, " ")
    .replace(/<\s*(br|\/p|\/div|\/li|\/h\d|\/tr|li|p|div|h\d)\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, " "));
  return s.split("\n").map((x) => cleanTitle(x.replace(/^[\s•✔*·-]+/, ""))).filter((x) => /[a-z0-9]/i.test(x));
}

/** @return {{facts: string[], grades: object, wear: string[], dropped: string[], contact: string[]}} */
function readDescription(html) {
  const out = {facts: [], grades: {}, wear: [], dropped: [], contact: [], prose: []};
  let tail = false; let chart = false;
  for (const l of lines(html)) {
    // His own eBay store link is in the tail of every listing: dropped with the tail, not a contact detail.
    if (CONTACT.test(l) && !/ebay\.com/i.test(l)) out.contact.push(l);
    const g = /^(club|shaft|grip|head|overall)?\s*condition\s*[:(]?\s*\(?(\d(?:\.\d)?)\)?\s*$/i.exec(l);
    if (g) { out.grades[(g[1] || "club").toLowerCase()] = Number(g[2]); continue; }
    if (/^item shows (some )?(signs of )?(heavy |major )?(wear|scratches)|^(golf club )?head covers? are being sold in as/i.test(l)) { out.wear.push(/heavy|major/i.test(l) ? "Shows heavy wear from use" : /^item shows (some )?scratches/i.test(l) ? "Shows some scratches from play" : /^item/i.test(l) ? "Shows some wear from use" : "Sold as is"); continue; }
    if (/^condition chart/i.test(l)) chart = true;
    if (/^\d\.0\s*-/.test(l)) continue; // the chart itself
    if (TAIL.test(l)) { tail = true; continue; }
    if (tail && l.length < 60 && WEAR.test(l) && !BOILER.test(l)) { out.wear.push(l); continue; }
    if (tail) { if (WEAR.test(l) || !tail) out.dropped.push(l); continue; }
    if (/^pre-?owned equipment$|^see (the )?(pictures|photos)/i.test(l)) continue;
    for (const part of l.split(/(?<=[a-z"][.!?])\s+/i)) {
      if (BOILER.test(part) || /^see (the )?(pictures|photos)/i.test(part)) { if (WEAR.test(part)) out.dropped.push(part); continue; }
      if (MARKETING.test(part)) { out.prose.push(part); if (WEAR.test(part)) out.dropped.push(part); continue; }
      if (part.length <= 160) out.facts.push(part.replace(/(\d)" inches/gi, "$1 inches").replace(/[.\s]+$/, "")); else out.dropped.push(part);
    }
  }
  void chart;
  return out;
}

/** Specs the description states outright (short fact lines only). Two different answers = null + listed in `unsure`. */
function specsFromFacts(facts) {
  const seen = {dexterity: new Set(), flex: new Set(), loftNum: new Set(), lengthNum: new Set()};
  for (const l of facts) {
    if (l.length > 90) continue;
    const h = hand(l); if (h) seen.dexterity.add(h);
    if (/flex|shaft|steel|graphite/i.test(l)) { const f = flex(l); if (f) seen.flex.add(f); }
    if (!/bounce|lie\b/i.test(l)) { const n = loftIn(l); if (n != null) seen.loftNum.add(n); }
    const L = lengthIn(l); if (L != null && L >= 20 && L <= 50) seen.lengthNum.add(L);
  }
  const out = {}; const unsure = [];
  for (const [k, v] of Object.entries(seen)) { if (v.size === 1) out[k] = [...v][0]; else if (v.size > 1) unsure.push(k); }
  return {specs: out, unsure};
}

/** Extra sentences worth adding after the generated first sentence. */
function extraText(d, {title = "", max = 420} = {}) {
  const low = title.toLowerCase(); const keep = []; const seen = new Set();
  for (const l of [...d.facts, ...d.wear]) {
    if (!(WEAR.test(l) || USEFUL.test(l))) continue;
    if (low.includes(l.toLowerCase()) || /^(new|original)$/i.test(l)) continue;
    const k = l.toLowerCase(); if (seen.has(k)) continue; seen.add(k); keep.push(l.replace(/^./, (c) => c.toUpperCase()) + ".");
  }
  const g = Object.entries(d.grades).map(([k, v]) => `${k} ${v.toFixed(1)}`);
  if (g.length) keep.push(`Seller's own grade: ${g.join(", ")}.`);
  let s = ""; for (const k of keep) if ((s + " " + k).length <= max) s = (s + " " + k).trim();
  return s;
}
module.exports = {cleanDescription, specsFromAspects, readDescription, specsFromFacts, extraText, CONTACT};

"use strict";
// Reading a golf club out of an eBay listing title (2026-12-17). These are the
// rules the founder approved item by item for the Bay Golf (12-08/09) and
// It's a Gimmie 609 (12-14) imports, with everything about those two shops
// taken out. When a title doesn't say something, nothing is guessed: the item
// is held and the seller is asked.
const {matchOption, SPECS} = require("../listingSchema");

// Emoji, curly inch marks and shouting are cleaned off; the listing title is this same clean copy.
function cleanTitle(s) {
  return String(s).replace(/[\u201C\u201D\u2033]/g, '"').replace(/[\u2018\u2019\u2032]/g, "'").replace(/\u2013|\u2014/g, "-")
    .replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F\u200D]/gu, " ")
    .replace(/\b(free|fast)\s+shipping\b!*/gi, " ").replace(/\b(must see|very nice|nice grip|great swing training club)\b!*/gi, " ").replace(/!+/g, " ")
    .replace(/[\u2022]/g, " ").replace(/\bdegee\b/gi, "").replace(/\bMac Gregor\b/g, "MacGregor").replace(/(\d)\s*\*/g, "$1\u00B0").replace(/\s+z\s*$/, "")
    .replace(/\s+/g, " ").replace(/\s+(,|\.(?!\d))/g, "$1").replace(/[\s,;-]+$/, "").trim();
}

// ---------- brands ----------
const BRANDS = ["TaylorMade", "Taylor Made", "Callaway", "Titleist", "Ping", "Cobra", "King Cobra", "Mizuno", "Cleveland", "Srixon", "Wilson Staff", "Wilson",
  "Ben Hogan", "Hogan", "MacGregor", "Macgregor", "PowerBilt", "HB PowerBilt", "Hillerich & Bradsby", "Spalding", "Tommy Armour", "Tour Edge", "Adams", "Nike", "Odyssey",
  "Scotty Cameron", "PXG", "Bridgestone", "Yonex", "Honma", "Miura", "Bettinardi", "Cobra Golf", "Top Flite", "Top-Flite", "Dunlop", "Ram", "RAM", "Lynx", "Northwestern",
  "Square Two", "Founders Club", "Sub 70", "Pinseeker", "Integra", "Intech", "Knight", "Daiwa", "Louisville", "Lokey", "Izzo", "Bennington", "Slazenger", "Bullet",
  "Snake Eyes", "Burton", "Ron Miller", "Gator Creek", "Thomas Golf", "Warrior", "Q-Roll", "JP Lann", "Grafalloy", "Wishon", "KBS", "UST Mamiya", "UST", "Aldila", "Fujikura",
  "True Temper", "TrueTemper", "NS Pro", "Nippon", "Oban", "Loomis", "Lamkin", "Golf Pride", "Tour Edge", "X Factor", "Hagen", "Walter Hagen", "Jano", "Beauwood", "Raco",
  "VLS", "Bangster", "Competitive Edge", "Controller", "Long Burke", "Personal Model", "Endicott Johnson", "MasterGrip", "Longknockers", "Mangrove Bay", "Knock Out Golf",
  "X9", "Acer", "Zevo", "Orlimar", "Nicklaus", "Golden Bear", "Arnold Palmer", "Sounder", "Teardrop", "Zebra", "Bobby Jones", "Merit", "Kunnan", "Lazer", "Benross", "Pro Select",
  "Pro Line", "Lady Fairway", "Square Two", "Ladies Precept", "Precept", "Maxfli", "Yamaha", "Kasco", "Fourteen", "Epon", "Romaro", "Bridgestone", "Tourstage", "Katana", "Majesty",
  "Cobra", "Snake Eyes", "Carbite", "Ajay", "Pal Joey", "Accuform", "Rife", "See More", "SeeMore", "Never Compromise", "Guerin Rife", "Yes!", "Axis1", "Toulon", "Evnroll",
  "Mitsubishi", "Project X", "Royal Precision", "Rifle", "Harrison", "Browning", "KZG", "Golfsmith", "Acushnet", "Wright & Ditson", "Hillerich & Bradsby", "H&B",
  "Rawlings", "Sting-Ray", "XXIO", "Nickent", "Henry-Griffitts", "Hippo", "Toney Penna", "Sonartec", "Medicus", "Pederson", "Tiger Shark", "Slotline", "John Letters",
  "Jack Nicklaus", "Precise", "Cactus", "Patriot", "Vulcan", "Prince", "Dynacraft", "Wedgewood", "Pinehurst", "Strata", "Arsenal", "Affinity", "Momentus", "Mazel",
  "Head", "Kenneth Smith", "Burke", "Butchart-Nicholls", "Faultless", "Stan Thompson", "Uniroyal", "Ted Williams", "Hurricane", "Synchron", "Axaline", "Cougar", "Condor",
  "Lagshot", "Otey", "LinkLyon", "Power Play", "XPC", "Golfgen", "Piretti", "Hover", "Pure Spin", "Solus", "SSi", "Alien", "Keno", "Toski", "Crown", "Accura", "Vixa"];
const BRAND_CANON = {"Jack Nicklaus": "MacGregor Jack Nicklaus", "H&B": "Hillerich & Bradsby", "Golfgen": "GolfGen", "Taylor Made": "TaylorMade", "Macgregor": "MacGregor", "Top-Flite": "Top Flite", "TrueTemper": "True Temper", "Hogan": "Ben Hogan", "Cobra Golf": "Cobra",
  "HB PowerBilt": "PowerBilt", "RAM": "Ram", "Walter Hagen": "Hagen", "SeeMore": "See More"};
const BR_SORTED = [...new Set(BRANDS)].sort((a, b) => b.length - a.length);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function findBrand(title) {
  let best = null;
  for (const b of BR_SORTED) {
    const m = new RegExp("(^|[^A-Za-z])" + esc(b) + "(?![A-Za-z])", "i").exec(title);
    if (!m || m.index > 12) continue;
    const at = m.index + m[1].length;
    if (!best || at < best.at) best = {brand: BRAND_CANON[b] || b, at, len: b.length, sure: true};
  }
  if (best) return best;
  const w = title.trim().split(/\s+/)[0];
  return {brand: w, at: 0, len: w.length, sure: false};
}

// ---------- spec helpers ----------
function hand(t) {
  if (/\bLH\b|left[- ]?hand(ed)?|\blefty\b/i.test(t)) return "LH";
  if (/\bRH\b|right[- ]?hand(ed)?|\brighty\b/i.test(t)) return "RH";
  return null;
}
function flex(t) {
  if (/\b(x[- ]?stiff|extra[- ]stiff|x[- ]?flex|x100)\b|\bTX\b|\bX\s+(steel|graphite)\b/i.test(t)) return "X";
  if (/\b(stiff|s300|s400|s200|firm|(?<!')s[- ]flex)\b|(?<!')\bS\+?\s+(steel|graphite)\b/i.test(t)) return "S";
  if (/\b(regular|r300|r400|r[- ]flex|reg)\b|\bR\s+(steel|graphite)\b/i.test(t)) return "R";
  if (/\b(senior|amateur|a[- ]flex|a\/l|seniors?)\b|\bA\s+(steel|graphite)\b/i.test(t)) return "A";
  if (/\b(ladies|lady|wom[ae]n'?s|l[- ]flex)\b/i.test(t)) return "L";
  return null;
}
function shaftType(t) {
  if (/graphite/i.test(t)) return "Graphite";
  if (/\bsteel\b|dynamic gold|\bkbs\b|s300|r300|rifle|ns pro|modus|true ?temper/i.test(t)) return "Steel";
  return null;
}
const SHAFT_BRANDS = [["Dynamic Gold", "True Temper"], ["True Temper", "True Temper"], ["TrueTemper", "True Temper"], ["KBS", "KBS"], ["NS Pro", "Nippon"], ["Modus", "Nippon"],
  ["Aldila", "Aldila"], ["Fujikura", "Fujikura"], ["UST", "UST Mamiya"], ["Project X", "Project X"], ["Rifle", "Royal Precision"], ["Grafalloy", "Grafalloy"],
  ["Harrison", "Harrison"], ["Mitsubishi", "Mitsubishi"], ["Graphite Design", "Graphite Design"], ["Apex", "Ben Hogan Apex"], ["Memphis 10", "Memphis 10"]];
function shaftBrand(t) { for (const [k, v] of SHAFT_BRANDS) if (new RegExp("\\b" + esc(k) + "\\b", "i").test(t)) return v; return null; }
function lengthIn(t) {
  const fr = /(\d{2})[\s-]+(\d)\/(\d)\s*(?:"|''|in\b|inch|$)/i.exec(t); if (fr) return Number(fr[1]) + Number(fr[2]) / Number(fr[3]);
  const m = /(\d{2}(?:\.\d{1,2})?)\s*(?:"|''|in\b|inch)/i.exec(t); return m ? Number(m[1]) : null;
}
// A wedge's "58/10", "56/10S", "56°-11" or "58 6T" is loft/bounce: the first number is the loft.
function loftIn(t) {
  const n = loftNum(t); if (n != null) return n;
  const m = /\b(4[6-9]|5\d|6[0-4])\s*[\/]\s*\d{1,2}[A-Z]?\b/.exec(t); return m ? Number(m[1]) : null;
}
function loftNum(t, after) {
  const s = after != null ? t.slice(after) : t;
  const m = /(\d{1,2}(?:\.\d)?)\s*(?:\*|°|deg\b|degrees?\b)/i.exec(s);
  return m ? Number(m[1]) : null;
}
function loftOpt(n, cat) {
  if (n == null) return null;
  const f = SPECS.categories[cat].fields.find((x) => x.k === "loft");
  const half = Math.round(n * 2) / 2;
  return matchOption(String(half) + "°", f.options) || (f.options.includes("Other") ? "Other" : null);
}
const isJunior = (t) => /\bjunior\b|\bjr\.?\b|\bkids?\b|\byouth\b|\bteen\b|\bchild/i.test(t);
const hasHC = (t) => /\bHC'?s?\b|head ?cover|w\/ ?cover\b/i.test(t);

// club type from the title
function clubKind(t) {
  if (/\bhead only\b|\bhead\s*only\b|club head only/i.test(t)) return {kind: "head-only"};
  if (/putter/i.test(t)) return {kind: "putter"};
  if (/\bsand iron\b/i.test(t)) return {kind: "wedge"}; // a sand iron is a sand wedge
  if (/\b(wood set|iron set|hybrid set|set of|\d\s*-\s*(pw|sw|gw|aw|lw|\d)\b|\b\dh?,\s*\dh?\b|\d[wh],\d[wh])/i.test(t) && !/headcover/i.test(t)) return {kind: "set"};
  if (/driving iron|\butility iron\b/i.test(t)) return {kind: "driving-iron"};
  if (/hybrid|rescue|\butility\b/i.test(t)) return {kind: "hybrid"};
  if (/\bdriver\b|\b1[- ]?wood\b|\b1w\b/i.test(t)) return {kind: "driver"};
  if (/wedge/i.test(t) && !/pitching wedge/i.test(t) && !/\bwood\b|fairway/i.test(t)) return {kind: "wedge"};
  if (/\b(\d{1,2}(\.\d)?)[- ]?wood\b|\b(\d{1,2})w\b|fairway|\bfwy\b|spoon|\bbaffy\b|\bbrassie\b/i.test(t)) return {kind: "fairway"};
  if (/chipper/i.test(t)) return {kind: "chipper"};
  if (/pitching wedge|\bPW\b/i.test(t) && !/\d+\s*\*/.test(t)) return {kind: "single-iron", num: "PW"};
  if (/wedge|\b(sw|lw|gw|aw)\b|niblick/i.test(t)) return {kind: "wedge"};
  const m = /\b([1-9])\s*-?\s*iron\b|\biron\s*#?\s*([1-9])\b|\bmashie\s*([1-9])\b|\b([1-9])\s*mashie\b/i.exec(t);
  if (m) return {kind: "single-iron", num: m[1] || m[2] || m[3] || m[4]};
  if (/\biron\b|mashie|cleek|mid[- ]?iron|jigger/i.test(t)) return {kind: "single-iron"};
  return {kind: "unknown"};
}
// model: text between the brand and the first club/spec token
function modelFrom(t, b, stopRe) {
  let s = t.slice(b.at + b.len).trim();
  const stop = stopRe.exec(s);
  if (stop) s = s.slice(0, stop.index);
  s = s.replace(/\b(golf|men'?s|mens|ladies|women'?s|rh|lh|usa|japan|original|genuine)\b/gi, " ").replace(/\s+/g, " ").replace(/^[-,\s]+|[-,\s]+$/g, "").trim();
  // Brand words must not leak into the model ("Carbite Technology ...", "Carbite Inc ...",
  // "Wilson Staff Model ..."), and shaft names are not part of the model ("Fluid Feel" is a Wilson shaft).
  s = s.replace(/^(technology|technologies|inc\.?|co\.?|company|corp\.?|corporation|industries|sports|mfg\.?)\s+/i, "");
  if (/^wilson staff$/i.test(b.brand) || /staff$/i.test(b.brand)) s = s.replace(/^model\s+/i, "");
  s = s.replace(/\s*\bfluid feel\b\s*/gi, " ").replace(/\s+/g, " ").trim();
  return s.slice(0, 60);
}
const CLUB_STOP = /\b(\d{1,2}(\.\d)?\s*[-]?\s*(iron|wood|hybrid|w\b|h\b)|driver|putter|wedge|hybrid|fairway|spoon|rescue|utility|chipper|iron set|wood set|\d{1,2}(\.\d)?\s*(\*|°)|rh|lh|\d{2}(\.\d+)?"|stiff|regular|senior|ladies|steel|graphite|mashie|cleek|sand|lob|gap|pitching)\b/i;

// ---------- short factual description from title + specs + condition only ----------
const FLEX_WORD = {L: "ladies", A: "senior", R: "regular", S: "stiff", X: "extra stiff", Wedge: "wedge"};
const HAND_WORD = {RH: "right-handed", LH: "left-handed"};
function clubPhrase(t, cat, specs, setMakeup) {
  const wood = /\b(\d{1,2})[- ]?wood\b/i.exec(t), hyb = /\b(\d{1,2})\s*(?:-|\s)?(?:hybrid|h\b|rescue)/i.exec(t);
  switch (cat) {
    case "driver": return "driver";
    case "fairway": return wood ? `${wood[1]} wood` : "fairway wood";
    case "hybrid": return hyb ? `${hyb[1]} hybrid` : "hybrid";
    case "single-iron": return specs.ironNumber === "PW" ? "pitching wedge" : specs.ironNumber ? `${specs.ironNumber} iron` : "iron";
    case "wedge": return /\bsand\b|\bSW\b/i.test(t) ? "sand wedge" : /\blob\b|\bLW\b/i.test(t) ? "lob wedge" : /\bgap\b|\bGW\b|\bAW\b/i.test(t) ? "gap wedge" : /chipper/i.test(t) ? "chipper" : "wedge";
    case "putter": return "putter";
    case "iron-set": return `iron set (${setMakeup || [specs.setFrom, specs.setTo].filter(Boolean).join("-")})`;
    default: return null;
  }
}
function describe({title, brand, category, condition, specs = {}, setMakeup, junior}) {
  const t = title;
  const out = [];
  const club = clubPhrase(t, category, specs, setMakeup);
  const model = String(specs.model || "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  const loft = specs.loft && specs.loft !== "Other" ? specs.loft : null;
  if (club) {
    let a = [brand, model, club].filter(Boolean).join(" ");
    const bits = [loft, HAND_WORD[specs.dexterity]].filter(Boolean);
    if (bits.length) a += ", " + bits.join(", ");
    out.push(a + ".");
    const L = lengthIn(t);
    const shaft = [FLEX_WORD[specs.flex] ? FLEX_WORD[specs.flex] + " flex" : null, [specs.shaftBrand, specs.shaftModel].filter(Boolean).join(" ") || null,
      (specs.shaftType || shaftType(t) || "").toLowerCase() || null].filter(Boolean);
    if (category === "putter") { if (specs.headStyle) out.push(`${specs.headStyle} head${L ? `, ${L}" long` : ""}.`); else if (L) out.push(`${L}" long.`); }
    else if (category === "iron-set") {
      // A set's length is per club: only quote it when the title ties it to a club ("5i 38\"").
      const ref = /\b(\d)i\s*(\d{2}(?:\.\d+)?)\s*"/i.exec(t);
      if (shaft.length || ref) out.push(`${shaft.length ? shaft.join(" ").replace(/^./, (c) => c.toUpperCase()) + " shafts" : "Shafts"}${ref ? `, ${ref[1]} iron ${ref[2]}" long` : ""}.`);
    }
    else if (shaft.length || L) out.push(`${shaft.length ? shaft.join(" ").replace(/^./, (c) => c.toUpperCase()) + " shaft" : "Shaft"}${L ? `, ${L}" long` : ""}.`);
  } else {
    // Non-club items: the seller's own title, minus condition chatter, is the factual first sentence.
    const clean = t.replace(/\b(in\s+)?(very\s+)?(nice|great|good|excellent|fair)\s+(used\s+)?condition\b/gi, "")
      .replace(/\b(zippers?|velcro|clips?)\s+works?\b/gi, "").replace(/\b(works|nice|great)\s*$/i, "").replace(/\s+/g, " ").replace(/[\s,;-]+$/, "").trim();
    out.push(clean + ".");
    if (category === "shaft") {
      const bits = [FLEX_WORD[specs.flex] ? FLEX_WORD[specs.flex].replace(/^./, (c) => c.toUpperCase()) + " flex" : null, specs.clubType ? specs.clubType.toLowerCase() + " shaft" : null,
        specs.tipSize ? specs.tipSize + " tip" : null, specs.length ? specs.length + " long" : null].filter(Boolean);
      if (bits.length) out.push(bits.join(", ") + ".");
    }
    if (category === "shoes" && specs.size) out.push(`Size ${specs.size}.`);
  }
  const extras = [];
  if (/\bnew\b[^,.]{0,12}\bgrips?\b/i.test(t)) extras.push(/grips\b/i.test(t) ? "new grips" : "new grip");
  if (club && (hasHC(t) || specs.headcover === "Yes")) extras.push("headcover included"); // clubs only ("W/Cover" on a bag is a rain hood)
  if (junior) extras.push("junior club");
  if (/\bvintage\b/i.test(t)) extras.push("vintage");
  out.push(`Condition: ${condition}${extras.length ? "; " + extras.join(", ") : ""}.`);
  return out.join(" ").replace(/\s+/g, " ").replace(/ ,/g, ",").trim();
}

/** Model text without the brand, loft, bounce or hand words. Empty when nothing is left. */
function tidyModel(model, brand) {
  let s = String(/^(none|n\/?a|unbranded|original)$/i.test(model || "") ? "" : model || "").replace(/\b\d{2}(\.\d)?\s*°.*$/, " ").replace(/\b\d{1,2}\s*\/\s*\d{1,2}[A-Z]?\b/g, " ").replace(/\b(right|left)[- ]hand(ed)?\b/gi, " ").replace(/\s+/g, " ").trim();
  const bw = new Set(String(brand || "").toLowerCase().split(/\s+/)); const w = s.split(" ");
  while (w.length && bw.has(w[0].toLowerCase())) w.shift();
  return w.join(" ").replace(/^[-,\s]+|[-,\s]+$/g, "");
}

module.exports = {cleanTitle, findBrand, hand, flex, shaftType, shaftBrand, lengthIn, loftIn, loftNum, loftOpt, isJunior, hasHC, clubKind, modelFrom, CLUB_STOP, describe, tidyModel};

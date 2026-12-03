"use strict";
// Shopify product description HTML -> plain text for a TeeBox description.
// Small and conservative: it never produces markup, only text. Paragraphs and
// line breaks become new lines, list items become "- " lines, everything else
// is dropped. Characters TeeBox refuses (control and direction-flipping
// characters, see listingSchema.textProblem) are removed.

const NAMED = {amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "-", mdash: "-",
  hellip: "...", rsquo: "'", lsquo: "'", rdquo: "\"", ldquo: "\"", deg: "°", reg: "®", trade: "™", copy: "©",
  frac12: "½", frac14: "¼", frac34: "¾", times: "x", bull: "-", middot: "-"};

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,10});/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return " ";
      return String.fromCodePoint(n);
    }
    const v = NAMED[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

const BLOCK = "p|div|section|article|header|footer|h[1-6]|ul|ol|table|tr|blockquote|pre|dl|dt|dd|figure|figcaption";

/** @param {string} html @return {string} */
function htmlToText(html) {
  if (typeof html !== "string" || !html) return "";
  let s = html.slice(0, 200000);
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style|head|template|noscript|iframe|svg)\b[\s\S]*?<\/\1\s*>/gi, " ");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(/<\/li\s*>/gi, "");
  s = s.replace(new RegExp(`</?(${BLOCK})\\b[^>]*>`, "gi"), "\n");
  s = s.replace(/<(td|th)\b[^>]*>/gi, " ");
  s = s.replace(/<[^>]*>/g, "");
  s = s.replace(/</g, " "); // a stray "<" left by broken markup
  s = decodeEntities(s);
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200B\uFEFF]/g, "");
  s = s.replace(/\r\n?/g, "\n").replace(/[ \t\u00A0]+/g, " ");
  s = s.split("\n").map((l) => l.trim()).join("\n");
  s = s.replace(/\n- *(?=\n|$)/g, ""); // empty list items
  s = s.replace(/\n{3,}/g, "\n\n").trim();
  return s.toWellFormed();
}

module.exports = {htmlToText, decodeEntities};

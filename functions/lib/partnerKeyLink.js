"use strict";
// One-time links that show a partner its key (2026-11-23). The email never
// carries a key, and no key exists until the link is used: it is made at that
// moment and stored only as a hash. The link's token is stored only as a hash
// too, works once, and stops after 7 days. A newer link for the same partner
// and environment replaces the older one.
const crypto = require("crypto");

const TTL_MS = 7 * 864e5;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const hash = (t) => crypto.createHash("sha256").update("partner-key-link:" + t).digest("hex");

/** @return {Promise<string>} the token (goes in the email only) */
async function makeLink(db, FieldValue, {partnerId, mode, nowMs}) {
  const token = crypto.randomBytes(32).toString("base64url");
  const open = await db.collection("apiKeyLinks").where("partnerId", "==", partnerId).where("mode", "==", mode).where("status", "==", "open").get();
  const batch = db.batch();
  open.docs.forEach((d) => batch.update(d.ref, {status: "replaced"}));
  batch.set(db.doc(`apiKeyLinks/${hash(token)}`), {partnerId, mode, status: "open", expiresAtMs: nowMs + TTL_MS, createdAt: FieldValue.serverTimestamp(),
    expireAt: new Date(nowMs + 30 * 864e5)});
  await batch.commit();
  return token;
}

/**
 * Use a link once. `issue` makes the key; if it fails the link opens again.
 * @return {Promise<{partnerId: string, mode: string, key: string}>} throws Error("gone") for any link that can't be used
 */
async function useLink(db, FieldValue, token, nowMs, issue) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) throw new Error("gone");
  const ref = db.doc(`apiKeyLinks/${hash(token)}`);
  const l = await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const x = s.exists ? s.data() : null;
    if (!x || x.status !== "open" || x.expiresAtMs <= nowMs) throw new Error("gone");
    tx.update(ref, {status: "using", usedAt: FieldValue.serverTimestamp()});
    return x;
  });
  let key;
  try {
    ({key} = await issue(l));
  } catch (e) {
    await ref.update({status: "open", usedAt: FieldValue.delete()});
    throw e;
  }
  await ref.update({status: "used", keyLast4: key.slice(-4)});
  return {partnerId: l.partnerId, mode: l.mode, key};
}

function linkEmail({company, contactName, mode, token}) {
  const live = mode === "live";
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"}[c]));
  const url = `https://teeboxmarket.com/developers/key/#${token}`;
  const env = live ? "live" : "sandbox";
  const lines = [`Hi ${contactName || company},`, `${company} is approved for the TeeBox ${env} API.`,
    `Your ${env} key is ready. Open this link and press Show key. It works once, and for 7 days:`, url,
    "Save the key somewhere safe. We can't show it again; if it is lost, reply and we'll make a new one."];
  const docs = [["API docs", "https://teeboxmarket.com/developers/"], ["API terms", "https://teeboxmarket.com/developers/terms/"],
    ...(live ? [] : [["Sandbox agreement", "https://teeboxmarket.com/developers/sandbox-agreement/"]])];
  const text = [...lines, ...docs.map(([k, u]) => `${k}: ${u}`)].join("\n\n");
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d2420">` +
    lines.map((l) => l === url ? `<p style="margin:0 0 14px"><a href="${url}">Show my ${env} key</a></p>` : `<p style="margin:0 0 14px">${esc(l)}</p>`).join("") +
    `<p style="margin:0">${docs.map(([k, u]) => `<a href="${u}">${k}</a>`).join(" &middot; ")}</p></div>`;
  return {subject: live ? "Your TeeBox live API access" : "Your TeeBox sandbox API access", text, html};
}

module.exports = {TTL_MS, makeLink, useLink, linkEmail, _hash: hash};

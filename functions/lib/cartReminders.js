"use strict";
// Cart reminder emails (2026-12-21, v1: no discount, no money-path change).
// A shopper who opened checkout and gave us an email (signed in, or a guest
// who typed a valid one) gets at most two reminders for that item: ~2 hours
// and ~24 hours after checkout opened. Never when they bought anything since,
// the item is gone, the address unsubscribed / bounced / complained, or they
// already had a reminder in the last 24 hours. One doc per address + listing
// in cartReminders/{id} (server-only, rules default deny).
const crypto = require("crypto");

const COLLECTION = "cartReminders";
const OPT_OUTS = "emailOptOuts"; // addr_<hash> → {cartReminder: false}, guest unsubscribes
const CATEGORY = "cartReminder"; // lib/email CATEGORIES.CART_REMINDER
const FROM = "TeeBox <hello@mail.teeboxmarket.com>";
const REPLY_TO = "jakenair@teeboxmarket.com"; // founder 2026-12-21: buyers can reply with questions
const FIRST_MS = 2 * 3600e3;
const SECOND_MS = 24 * 3600e3;
const PER_PERSON_GAP_MS = 24 * 3600e3 - 10 * 60e3; // "1 a day", with slack for the 15-min tick
const REPEAT_AFTER_MS = 30 * 864e5; // the same item can start a new cycle after 30 days
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,24}$/;
const SID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const SESSION_MAX_AGE_MS = 3 * 3600e3; // the checkout must have opened in the last 3 hours
// Abuse limits for the unauthenticated save (founder 2026-12-21).
const LIMITS = {ipHour: {max: 5, windowMs: 3600e3}, emailHour: {max: 5, windowMs: 3600e3}};
const LISTING_RE = /^[A-Za-z0-9_-]{6,64}$/;

const norm = (e) => String(e || "").trim().toLowerCase();
const validEmail = (e) => EMAIL_RE.test(norm(e)) && norm(e).length <= 254;
const addrHash = (e) => crypto.createHash("sha256").update(norm(e)).digest("hex").slice(0, 32);
/** Same key as lib/bounceHandling.addrKey: one key per address. */
const addrKey = (e) => "addr_" + addrHash(e);
const docId = (email, listingId) => crypto.createHash("sha256").update(norm(email) + "|" + String(listingId)).digest("hex").slice(0, 40);

/**
 * Did this tab really open checkout for this listing recently? From our own
 * checkout steps (statsEvents, written by capiRelay from the checkout sheet):
 * "ok", "internal" (our own / test session), or "none"; pure.
 */
function sessionCheck(events, {listingId, now}) {
  const hit = (events || []).filter((e) => e && e.type === "checkout_sheet_shown" && String(e.listingId) === String(listingId) &&
    Number(e.atMs) > now - SESSION_MAX_AGE_MS && Number(e.atMs) <= now + 60e3);
  if (!hit.length) return "none";
  return hit.every((e) => e.internal === true) ? "internal" : "ok";
}

/**
 * What to do with a new capture, given the doc already there (or null); pure.
 * Returns the fields to write, or null to leave it alone.
 */
function capture(prev, {email, uid, listingId, source, now}) {
  if (prev && prev.status === "pending") return null; // timers keep running from the first open
  if (prev && now - Number(prev.createdMs || 0) < REPEAT_AFTER_MS) return null;
  return {emailKey: addrKey(email), email: norm(email), uid: uid || null, listingId: String(listingId), source,
    status: "pending", sent: 0, createdMs: now, nextMs: now + FIRST_MS};
}

/** Why a due reminder must not go, or "" to send; pure. */
function skipReason({r, listing, boughtSince, lastSentMs, optedOut, now}) {
  if (optedOut) return "unsubscribed";
  if (boughtSince) return "bought";
  if (!listing) return "listing_gone";
  if (listing.status !== "active" || listing.hidden || listing.unavailable || listing.isTest || listing.isTestListing) return "listing_unavailable";
  if (Number(listing.quantitySold || 0) >= Math.max(1, Number(listing.quantity || 1))) return "listing_unavailable";
  if (lastSentMs && now - lastSentMs < PER_PERSON_GAP_MS) return "daily_cap";
  if (r.oldCartEmailMs && now - r.oldCartEmailMs < 7 * 864e5) return "old_cart_email"; // the paused watchlist email, if it ever runs again
  if (r.sent >= 2) return "done";
  return "";
}

/**
 * An account that explicitly said no; pure. Not opting in is not a no
 * (founder 2026-12-21): a default-off consent record (signup box unticked,
 * migration) still gets reminders. A no is: marketing switched off in
 * settings, a per-email opt-out of cart emails, a marketing pause, or
 * emailSuppressed.
 */
function accountOptedOut(u, now) {
  if (!u) return false;
  const prefs = u.emailPrefs || {};
  const mc = u.marketingConsent;
  if (u.emailSuppressed === true || prefs[CATEGORY] === false) return true;
  if (mc && mc.granted === false && mc.source === "prefs_toggle") return true;
  // abandonedCart=false is also written by the default-off cascade; it is a
  // real opt-out only when it doesn't come from consent being off.
  if (prefs.abandonedCart === false && (!mc || mc.granted === true)) return true;
  const p = u.marketingPausedUntil;
  const pMs = p && typeof p.toMillis === "function" ? p.toMillis() : (typeof p === "number" ? p : 0);
  return !!(pMs && pMs > now);
}

/** The doc after a reminder went out (or was put off by the daily cap); pure. */
function afterSend(r, now) {
  const sent = Number(r.sent || 0) + 1;
  return sent >= 2 ? {sent, status: "done", lastSentMs: now, nextMs: null} :
    {sent, lastSentMs: now, nextMs: Math.max(Number(r.createdMs) + SECOND_MS, now + 6 * 3600e3)};
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"}[c]));
const usd = (c) => "$" + (c / 100).toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2});
const shortTitle = (t) => { const s = String(t || "your item").replace(/\s+/g, " ").trim(); return s.length > 60 ? s.slice(0, 57).trimEnd() + "…" : s; };

/** Subject, html and text for reminder n (1 or 2); pure. */
function emailContent({n, listing, listingId, shipCents, protCents = 0, unsubUrl, postal = ""}) {
  const title = shortTitle(listing.title);
  const priceCents = Math.round(Number(listing.ask || 0) * 100);
  // The same numbers checkout shows: item + flat shipping (+ protection over $100) = total.
  const prot = Number(protCents) > 0 ? ` + ${usd(protCents)} protection` : "";
  const priceLine = priceCents <= 0 ? "" : shipCents != null ?
    `${usd(priceCents)} + ${usd(shipCents)} shipping${prot} = ${usd(priceCents + shipCents + (Number(protCents) || 0))}` : `${usd(priceCents)} + shipping`;
  // checkout=1: the page opens this item's checkout on arrival (js/checkout-guest.js).
  const url = `https://teeboxmarket.com/?listing=${encodeURIComponent(listingId)}&checkout=1&utm_source=email&utm_medium=cart_reminder&utm_campaign=r${n}`;
  // The original photo (JPEG): the resized copies are WebP, which Outlook can't show.
  const photo = (Array.isArray(listing.photos) ? listing.photos : []).find((u) => /^https:\/\//.test(String(u || "")));
  const subject = n === 1 ? `Still thinking about the ${title}?` : `The ${title} is still available`;
  const lead = n === 1 ? "It's still available. Your checkout is one tap away." : "It's still here, but it's one of a kind. Once it sells, it's gone.";
  const html = `<!DOCTYPE html><html><body style="margin:0;background:#faf8f3;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1a1a1a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#faf8f3"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="padding:20px 24px 0;font:700 20px Georgia,serif;color:#0f3d2e">Tee<span style="color:#1f7a4d">Box</span></td></tr>
<tr><td style="padding:16px 24px 0"><h1 style="margin:0;font-size:21px;line-height:1.3">${esc(subject)}</h1><p style="margin:8px 0 0;font-size:15px;line-height:1.5;color:#444">${esc(lead)}</p></td></tr>
${photo ? `<tr><td style="padding:16px 24px 0"><a href="${esc(url)}"><img src="${esc(photo)}" alt="${esc(title)}" width="432" style="width:100%;max-width:432px;height:auto;border-radius:10px;display:block"></a></td></tr>` : ""}
<tr><td style="padding:14px 24px 0"><div style="font-size:16px;font-weight:600">${esc(listing.title || title)}</div>${priceLine ? `<div style="margin-top:4px;font-size:15px;color:#444">${esc(priceLine)}</div>` : ""}</td></tr>
<tr><td style="padding:18px 24px 6px"><a href="${esc(url)}" style="display:block;text-align:center;background:#1f7a4d;color:#ffffff;text-decoration:none;font-weight:700;font-size:16px;padding:14px 0;border-radius:50px">Finish checkout</a></td></tr>
<tr><td style="padding:14px 24px 22px;font-size:12px;line-height:1.5;color:#777">You're getting this because you started checking out on TeeBox. We send at most two reminders for an item.<br><a href="${esc(unsubUrl)}" style="color:#777">Unsubscribe from cart reminders</a>${postal ? `<br>${esc(postal)}` : ""}</td></tr>
</table></td></tr></table></body></html>`;
  const text = `${subject}\n\n${lead}\n\n${listing.title || title}${priceLine ? "\n" + priceLine : ""}\n\nFinish checkout: ${url}\n\n` +
    `You're getting this because you started checking out on TeeBox. We send at most two reminders for an item.\nUnsubscribe from cart reminders: ${unsubUrl}` + (postal ? `\n${postal}` : "");
  return {subject, html, text, url};
}

module.exports = {SID_RE, SESSION_MAX_AGE_MS, LIMITS, sessionCheck, COLLECTION, OPT_OUTS, CATEGORY, FROM, REPLY_TO, accountOptedOut, FIRST_MS, SECOND_MS, PER_PERSON_GAP_MS, REPEAT_AFTER_MS, LISTING_RE,
  norm, validEmail, addrKey, docId, capture, skipReason, afterSend, emailContent};

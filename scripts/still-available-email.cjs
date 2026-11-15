#!/usr/bin/env node
/**
 * "Still available" email — audience planner + test renderer.
 * READ-ONLY against Firestore/Auth. It never writes and never sends to users.
 *
 *   node scripts/still-available-email.cjs --dry-run
 *       Counts each version (a "viewed" / b "new"), the users skipped and why,
 *       and 5 masked sample recipients per version.
 *
 *   node scripts/still-available-email.cjs --test-to jakenair@teeboxmarket.com [--uid <uid>] --out <dir> [--send-test]
 *       Renders BOTH versions (a from <uid>'s real view history) to
 *       <dir>/{viewed,new}.{html,json}. The json holds to/subject/headers so the
 *       test can be sent to that one address. Only @teeboxmarket.com is allowed.
 *
 *   [--only viewed|new] limits the test render/send to one version.
 *
 *   STILL_AVAILABLE_GO=1 node scripts/still-available-email.cjs --send --schedule-at 2026-11-16T16:00:00Z --ledger <file>
 *       Jake's GO 2026-11-15. One Resend email per eligible user, scheduled
 *       (Resend scheduled_at). Ledger (chmod 600, uid + version + Resend id,
 *       no addresses) is written after every send, so a re-run resumes and
 *       never double-sends a uid. ~2 sends/second.
 *   node scripts/still-available-email.cjs --recheck --ledger <file>
 *       Before the send time: cancels each scheduled email whose user is no
 *       longer eligible (unsubscribed, suppressed, paused, disabled) or whose
 *       items are no longer all active... (version a: if none still active).
 *   node scripts/still-available-email.cjs --cancel --ledger <file>
 *       Cancels every scheduled email in the ledger.
 *
 * Needs `npm run build:emails` in functions/ first. The unsubscribe link is
 * signed with UNSUBSCRIBE_HMAC_SECRET, loaded in-process from Secret Manager
 * and never printed.
 */
const path = require("path");
const fs = require("fs");
const {execFileSync} = require("child_process");
const FN = path.join(__dirname, "..", "functions");
const admin = require(path.join(FN, "node_modules", "firebase-admin"));
const S = require(path.join(FN, "lib", "stillAvailableEmail"));

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

const INTERNAL_UIDS = ["l1Z3m8do75WKVbJm5HBwvCreJtx2", "52BaQ6I3r8XkCfbDN9wAlP2OSsq1",
  "rz4NKLbroeTsmDlKJakKbs21yaB3", "1HRGobBnYpZ4Lvng8PyJaEYTRBg1", "smoke-test-pro-uid"];
const TEST_EMAIL_RE = /@(teeboxtest\.invalid|teeboxqa\.dev)$/i;
const INTERNAL_EMAIL_RE = /@teeboxmarket\.com$/i;
const ms = (v) => (v && v.toMillis ? v.toMillis() : typeof v === "number" ? v : 0);

admin.initializeApp({projectId: "teebox-market"});
const db = admin.firestore();

async function loadWorld() {
  const users = {}; let tok;
  do {
    const r = await admin.auth().listUsers(1000, tok);
    r.users.forEach((u) => { users[u.uid] = u; });
    tok = r.pageToken;
  } while (tok);
  const docs = {};
  (await db.collection("users").get()).forEach((d) => { docs[d.id] = d.data(); });
  const internal = new Set(INTERNAL_UIDS);
  for (const [uid, u] of Object.entries(users)) {
    if (TEST_EMAIL_RE.test(u.email || "") || INTERNAL_EMAIL_RE.test(u.email || "")) internal.add(uid);
  }
  for (const [uid, d] of Object.entries(docs)) if (d.isTestAccount === true) internal.add(uid);
  const suppressed = new Set((await db.collection("emailSuppressions").select().get()).docs.map((d) => d.id));
  const listings = (await db.collection("listings").where("status", "==", "active").get())
      .docs.map((d) => ({id: d.id, ...d.data()}));
  const listingsById = Object.fromEntries(listings.map((l) => [l.id, l]));
  const viewsByUid = {};
  (await db.collection("listingViews").get()).forEach((d) => {
    const x = d.data();
    if (x.uid) (viewsByUid[x.uid] = viewsByUid[x.uid] || []).push(x);
  });
  // Test/flagged sellers never appear (same rule as the Meta feed).
  const excludedSellers = new Set([...internal].filter((u) => docs[u] && docs[u].isTestAccount === true));
  return {users, docs, internal, suppressed, listings, listingsById, viewsByUid, excludedSellers};
}

/** Same gate order as lib/email.js preflightAllowed for category weeklyDigest. */
function skipReason(uid, w) {
  const u = w.users[uid]; const d = w.docs[uid] || {};
  if (w.internal.has(uid)) return "internal";
  if (!u.email) return "no-email";
  if (u.disabled) return "disabled";
  if (w.suppressed.has(uid) || d.emailSuppressed === true) return "suppressed";
  if (!(d.marketingConsent && d.marketingConsent.granted === true)) return "no-marketing-consent";
  if (ms(d.marketingPausedUntil) > Date.now()) return "marketing-paused";
  if ((d.emailPrefs || {}).weeklyDigest === false) return "opted-out-weeklyDigest";
  return "";
}

async function dryRun() {
  const w = await loadWorld();
  const newItems = S.pickNewThisWeek({listings: w.listings, excludedSellers: w.excludedSellers});
  const out = {viewed: 0, new: 0, skipped: {}, newItemsCount: newItems.length, samples: {viewed: [], new: []}};
  for (const uid of Object.keys(w.users)) {
    const why = skipReason(uid, w);
    const plan = S.planForUser({uid, views: w.viewsByUid[uid], listingsById: w.listingsById,
      newItems: newItems.filter((i) => w.listingsById[i.id].sellerId !== uid), excludedSellers: w.excludedSellers});
    const key = `${plan.version}:${why || "send"}`;
    if (why) { out.skipped[key] = (out.skipped[key] || 0) + 1; continue; }
    out[plan.version]++;
    if (out.samples[plan.version].length < 5) {
      out.samples[plan.version].push(`${S.maskEmail(w.users[uid].email)} (${plan.items.length} items)`);
    }
  }
  console.log(JSON.stringify(out, null, 1));
}

async function renderTest(to, uid, outDir) {
  if (!/^[^@\s]+@teeboxmarket\.com$/i.test(to || "")) throw new Error("--test-to must be a @teeboxmarket.com address");
  if (!outDir) throw new Error("--out <dir> required");
  // Real signature on the unsubscribe link; value stays in this process.
  process.env.UNSUBSCRIBE_HMAC_SECRET = execFileSync("gcloud",
      ["secrets", "versions", "access", "latest", "--secret=UNSUBSCRIBE_HMAC_SECRET", "--project=teebox-market"],
      {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim();
  const React = require(path.join(FN, "node_modules", "react"));
  const {render} = require(path.join(FN, "node_modules", "@react-email", "render"));
  const Tpl = require(path.join(FN, "emails-build", "lifecycle", "StillAvailable.js"));
  const {makeUnsubscribeUrl} = require(path.join(FN, "lib", "email"));
  const w = await loadWorld();
  const newItems = S.pickNewThisWeek({listings: w.listings, excludedSellers: w.excludedSellers});
  const viewed = S.pickViewedItems({uid, views: w.viewsByUid[uid], listingsById: w.listingsById, excludedSellers: w.excludedSellers});
  fs.mkdirSync(outDir, {recursive: true});
  for (const [version, items] of [["viewed", viewed], ["new", newItems]]) {
    if (opt("--only") && opt("--only") !== version) continue;
    if (!items.length) { console.log(`${version}: no items, skipped`); continue; }
    const subject = "[TEST] " + S.subjectFor(version, items);
    const html = await render(React.createElement(Tpl, {user: {uid}, version, items, preview: S.previewFor(version, items)}));
    const unsub = makeUnsubscribeUrl({uid, category: "weeklyDigest"});
    fs.writeFileSync(path.join(outDir, `${version}.html`), html, {mode: 0o600});
    fs.writeFileSync(path.join(outDir, `${version}.json`), JSON.stringify({
      to, subject, from: "TeeBox <hello@mail.teeboxmarket.com>",
      headers: {"List-Unsubscribe": `<${unsub}>, <mailto:unsubscribe@mail.teeboxmarket.com?subject=unsubscribe-weeklyDigest>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"},
      items: items.map((i) => i.id),
    }, null, 1), {mode: 0o600});
    console.log(`${version}: ${items.length} items, subject "${subject}"`);
    if (flag("--send-test")) {
      // The one allowed send: this rendered test, to the single @teeboxmarket.com address above.
      const key = execFileSync("gcloud",
          ["secrets", "versions", "access", "latest", "--secret=RESEND_API_KEY", "--project=teebox-market"],
          {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim();
      const {Resend} = require(path.join(FN, "node_modules", "resend"));
      const r = await new Resend(key).emails.send({
        from: "TeeBox <hello@mail.teeboxmarket.com>", to: [to], subject, html,
        text: `${S.subjectFor(version, items)}\n\n` + items.map((i) => `${i.title} - ${i.price}\n${i.url}`).join("\n\n") +
          `\n\nTeeBox Market LLC, 16649 Oak Park Ave, Ste H #1160, Tinley Park, IL 60477, USA\nUnsubscribe: ${unsub}`,
        headers: {"List-Unsubscribe": `<${unsub}>, <mailto:unsubscribe@mail.teeboxmarket.com?subject=unsubscribe-weeklyDigest>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"},
        tags: [{name: "category", value: "weeklyDigest"}, {name: "template", value: "still_available_test"}],
      });
      if (r.error) throw new Error(`Resend: ${r.error.message}`);
      console.log(`${version}: sent test, Resend id ${r.data.id}`);
    }
  }
}

// ── Bulk (GO 2026-11-15) ──────────────────────────────────────────────
function readLedger(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_e) { return {createdAt: new Date().toISOString(), entries: {}}; }
}
function writeLedger(file, L) {
  fs.writeFileSync(file, JSON.stringify(L, null, 1), {mode: 0o600});
  fs.chmodSync(file, 0o600);
}
function resendClient() {
  const key = execFileSync("gcloud",
      ["secrets", "versions", "access", "latest", "--secret=RESEND_API_KEY", "--project=teebox-market"],
      {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim();
  const {Resend} = require(path.join(FN, "node_modules", "resend"));
  return new Resend(key);
}
const sleep = (n) => new Promise((r) => setTimeout(r, n));

async function bulkSchedule(at, ledgerFile) {
  const when = Date.parse(at || "");
  if (!Number.isFinite(when) || when < Date.now() + 10 * 60e3 || when > Date.now() + 30 * 864e5) {
    throw new Error("--schedule-at must be an ISO time 10 min to 30 days ahead");
  }
  if (!ledgerFile) throw new Error("--ledger <file> required");
  process.env.UNSUBSCRIBE_HMAC_SECRET = execFileSync("gcloud",
      ["secrets", "versions", "access", "latest", "--secret=UNSUBSCRIBE_HMAC_SECRET", "--project=teebox-market"],
      {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim();
  const React = require(path.join(FN, "node_modules", "react"));
  const {render} = require(path.join(FN, "node_modules", "@react-email", "render"));
  const Tpl = require(path.join(FN, "emails-build", "lifecycle", "StillAvailable.js"));
  const {makeUnsubscribeUrl} = require(path.join(FN, "lib", "email"));
  const resend = resendClient();
  const w = await loadWorld();
  const newItems = S.pickNewThisWeek({listings: w.listings, excludedSellers: w.excludedSellers});
  const L = readLedger(ledgerFile);
  L.scheduledAt = new Date(when).toISOString();
  L.newItems = newItems.map((i) => i.id);
  const tally = {viewed: 0, new: 0, alreadyInLedger: 0, failed: 0};
  for (const uid of Object.keys(w.users)) {
    if (skipReason(uid, w)) continue;
    if (L.entries[uid]) { tally.alreadyInLedger++; continue; }
    const plan = S.planForUser({uid, views: w.viewsByUid[uid], listingsById: w.listingsById,
      newItems: newItems.filter((i) => w.listingsById[i.id].sellerId !== uid), excludedSellers: w.excludedSellers});
    if (!plan.items.length) continue;
    const subject = S.subjectFor(plan.version, plan.items);
    const html = await render(React.createElement(Tpl, {user: {uid}, version: plan.version, items: plan.items, preview: S.previewFor(plan.version, plan.items)}));
    const unsub = makeUnsubscribeUrl({uid, category: "weeklyDigest"});
    const r = await resend.emails.send({
      from: "TeeBox <hello@mail.teeboxmarket.com>", to: [w.users[uid].email], subject, html,
      text: `${subject}\n\n` + plan.items.map((i) => `${i.title} - ${i.price}\n${i.url}`).join("\n\n") +
        `\n\nTeeBox Market LLC, 16649 Oak Park Ave, Ste H #1160, Tinley Park, IL 60477, USA\nUnsubscribe: ${unsub}`,
      headers: {"List-Unsubscribe": `<${unsub}>, <mailto:unsubscribe@mail.teeboxmarket.com?subject=unsubscribe-weeklyDigest>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"},
      tags: [{name: "category", value: "weeklyDigest"}, {name: "campaign", value: "still_available_2026_11_16"}, {name: "version", value: plan.version}],
      scheduledAt: new Date(when).toISOString(),
    });
    if (r.error) { tally.failed++; console.log(`fail ${uid.slice(0, 6)}: ${r.error.message}`); await sleep(1200); continue; }
    L.entries[uid] = {version: plan.version, id: r.data.id, items: plan.items.map((i) => i.id)};
    writeLedger(ledgerFile, L);
    tally[plan.version]++;
    await sleep(550);
  }
  console.log(JSON.stringify({scheduledFor: L.scheduledAt, ...tally, totalInLedger: Object.keys(L.entries).length}));
}

async function recheck(ledgerFile) {
  const L = readLedger(ledgerFile);
  const w = await loadWorld();
  const resend = resendClient();
  const out = {checked: 0, cancelled: 0, kept: 0, reasons: {}};
  for (const [uid, e] of Object.entries(L.entries)) {
    if (e.cancelled) continue;
    out.checked++;
    let why = w.users[uid] ? skipReason(uid, w) : "account-deleted";
    if (!why && e.version === "viewed" && !e.items.some((id) => w.listingsById[id])) why = "all-items-gone";
    if (!why) { out.kept++; continue; }
    const r = await resend.emails.cancel(e.id);
    if (r.error) { console.log(`cancel failed ${uid.slice(0, 6)}: ${r.error.message}`); continue; }
    e.cancelled = why; out.cancelled++; out.reasons[why] = (out.reasons[why] || 0) + 1;
    writeLedger(ledgerFile, L);
    await sleep(550);
  }
  console.log(JSON.stringify(out));
}

async function cancelAll(ledgerFile) {
  const L = readLedger(ledgerFile);
  const resend = resendClient();
  let n = 0;
  for (const e of Object.values(L.entries)) {
    if (e.cancelled) continue;
    const r = await resend.emails.cancel(e.id);
    if (r.error) { console.log(`cancel failed ${e.id}: ${r.error.message}`); continue; }
    e.cancelled = "manual"; n++;
    writeLedger(ledgerFile, L);
    await sleep(550);
  }
  console.log(`cancelled ${n}`);
}

(async () => {
  if (flag("--send")) {
    if (process.env.STILL_AVAILABLE_GO !== "1") throw new Error("Refusing: bulk send needs Jake's GO (STILL_AVAILABLE_GO=1).");
    return bulkSchedule(opt("--schedule-at"), opt("--ledger"));
  }
  if (flag("--recheck")) return recheck(opt("--ledger"));
  if (flag("--cancel")) return cancelAll(opt("--ledger"));
  if (flag("--dry-run")) return dryRun();
  if (opt("--test-to")) return renderTest(opt("--test-to"), opt("--uid") || INTERNAL_UIDS[0], opt("--out"));
  console.log("usage: --dry-run | --test-to <addr@teeboxmarket.com> [--uid <uid>] --out <dir>");
})().then(() => process.exit(0), (e) => { console.error("ERR", e.message); process.exit(1); });

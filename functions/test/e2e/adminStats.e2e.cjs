// The Admin section, end to end (2026-12-17): real index.html, app-auth.js,
// /admin/stats and the real statsDashboard code in Chromium, against the
// Firestore + Auth EMULATORS. Three people: a team account, a normal user and
// nobody. All numbers are made up. Every outside request is refused except the
// Firebase SDK files and Google Fonts.
// Run: functions/test/e2e/run-admin-stats-e2e.sh (needs Java).
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const {execFileSync} = require("child_process");
for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST"]) if (!process.env[k]) throw new Error(k + " unset, refusing");
const PROJECT = "demo-teebox-guest";
process.env.GCLOUD_PROJECT = PROJECT;
const REPO = path.join(__dirname, "..", "..", "..");
const FN = path.join(REPO, "functions");
const OUT = process.env.E2E_OUT || fs.mkdtempSync(path.join(require("os").tmpdir(), "admin-stats-"));
fs.mkdirSync(OUT, {recursive: true});
const PORT = 8789;

const admin = require(path.join(FN, "node_modules/firebase-admin"));
admin.initializeApp({projectId: PROJECT});
const {statsDashboard, _internal} = require(path.join(FN, "statsDashboard.js"));
const D = require(path.join(FN, "lib/dailyDigestCore.js"));
const db = admin.firestore();
const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 300) : "")); };
const pass = crypto.randomBytes(18).toString("base64url"); // this run only

// ── local server: the site's files, 404.html for anything missing (as GitHub Pages does), and the function ──
const express = require(path.join(FN, "node_modules/express"));
const app = express();
app.use(express.json());
const calls = [];
app.all(`/${PROJECT}/us-central1/:name`, async (req, res) => {
  res.set({"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*"});
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.params.name !== "statsDashboard") return res.json({result: null});
  try {
    const tok = (req.headers.authorization || "").replace(/^Bearer /, "");
    const d = tok ? await admin.auth().verifyIdToken(tok) : null;
    const out = await statsDashboard.run({data: (req.body || {}).data, auth: d ? {uid: d.uid, token: d} : undefined, rawRequest: req});
    calls.push({ok: true, body: JSON.stringify(out)});
    res.json({result: out});
  } catch (e) {
    calls.push({ok: false});
    res.status((e.httpErrorCode && e.httpErrorCode.status) || 500).json({error: {status: (e.httpErrorCode && e.httpErrorCode.canonicalName) || "INTERNAL", message: e.message}});
  }
});
const FS = process.env.FIRESTORE_EMULATOR_HOST;
const AUTH = "http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST;
const LOCAL = "http://127.0.0.1:* ws://127.0.0.1:*";
const TYPES = {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp", ".jpg": "image/jpeg", ".webmanifest": "application/manifest+json"};
const must = (s, a, b) => { if (!s.includes(a)) throw new Error("test anchor missing: " + a.slice(0, 60)); return s.replace(a, b); };
app.get(/.*/, (req, res) => {
  let rel = decodeURIComponent(req.path);
  if (rel.endsWith("/")) rel += "index.html";
  const p = path.join(REPO, rel);
  if (!p.startsWith(REPO + "/") || rel.includes("/.") || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return res.status(404).type("html").send(fs.readFileSync(path.join(REPO, "404.html")));
  let body = fs.readFileSync(p);
  if (rel === "/index.html") {
    body = must(String(body), "connect-src 'self'", "connect-src 'self' " + LOCAL).split("https://firestore.googleapis.com/v1/projects/teebox-market/databases/(default)/documents")
        .join(`http://${FS}/v1/projects/${PROJECT}/databases/(default)/documents`);
  } else if (rel === "/admin/stats/index.html") {
    body = must(String(body), "connect-src 'self'", "connect-src 'self' " + LOCAL);
    body = must(body, "projectId: \"teebox-market\"", `projectId: "${PROJECT}"`);
    body = must(body, "import { initializeAuth,", "import { connectAuthEmulator, initializeAuth,");
    body = must(body, "import { getFunctions,", "import { connectFunctionsEmulator, getFunctions,");
    body = must(body, "let done = false;", `connectAuthEmulator(auth, '${AUTH}', { disableWarnings: true }); connectFunctionsEmulator(fns, '127.0.0.1', ${PORT});
let done = false;`);
  } else if (rel === "/js/app-auth.js") {
    body = must(String(body), "projectId: \"teebox-market\"", `projectId: "${PROJECT}"`).replace("initializeAppCheck(app, {", "(() => {})(app, {");
    body = must(body, "const db = getFirestore(app);", `const db = getFirestore(app);
  await (async () => {
    const { connectAuthEmulator } = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-auth.js");
    const { connectFirestoreEmulator } = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-firestore.js");
    const { connectFunctionsEmulator } = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-functions.js");
    connectAuthEmulator(auth, "${AUTH}", { disableWarnings: true });
    connectFirestoreEmulator(db, "127.0.0.1", ${Number(FS.split(":")[1])});
    connectFunctionsEmulator(getFunctions(app), "127.0.0.1", ${PORT});
  })();`);
  }
  res.type(TYPES[path.extname(p)] || "application/octet-stream").send(body);
});

async function seed() {
  const T = (ms) => admin.firestore.Timestamp.fromMillis(ms);
  const now = Date.now(); const today = D.ctDate(now); const start = D.ctMidnight(today);
  const H = 36e5; const DAY = 864e5;
  const mk = async (email, name) => {
    const u = await admin.auth().createUser({email, password: pass, emailVerified: true, displayName: name});
    await db.doc(`users/${u.uid}`).set({email, displayName: name, createdAt: T(now - 90 * DAY)}); await db.doc(`profiles/${u.uid}`).set({displayName: name});
    return u.uid;
  };
  // The two real addresses, on throwaway emulator accounts, so the real claim script can run.
  const jake = await mk("jakenair@teeboxmarket.com", "Team Test"); await mk("dylanstovall@teeboxmarket.com", "Team Test 2");
  const normal = await mk("golfer@example.test", "Pat Golfer");
  const LIST = path.join(fs.mkdtempSync(path.join(require("os").tmpdir(), "admin-list-")), "team.txt");
  fs.writeFileSync(LIST, "jakenair@teeboxmarket.com\ndylanstovall@teeboxmarket.com\n");
  const claim = (...a) => execFileSync("node", [path.join(FN, "scripts/set-stats-claim.cjs"), "--project", PROJECT, "--list", LIST, ...a], {encoding: "utf8"});
  await admin.auth().setCustomUserClaims(jake, {keepMe: 1});
  claim(); check("claim script: dry run changes nothing", (await admin.auth().getUser(jake)).customClaims.teamStats === undefined);
  claim("--apply"); const c = (await admin.auth().getUser(jake)).customClaims;
  check("claim script: adds the claim, keeps others", c.teamStats === true && c.keepMe === 1);
  await db.doc("config/meta").set({internalUids: [], internalEmails: ["ours@example.test"]});
  const w = db.batch();
  const titles = ["Scotty Cameron Newport 2", "Titleist TSR3 driver", "Vokey SM9 56°", "Ping G430 irons 5-PW", "FootJoy windbreaker", "TaylorMade Stealth 3 wood", "Sun Mountain stand bag", "Callaway Jaws wedge with a much longer title that has to wrap on a phone screen"];
  titles.forEach((title, i) => w.set(db.doc(`listings/listing${i}`), {title, ask: 24 + i * 35, cat: "clubs", sellerId: i === 2 ? jake : "seller" + i, status: "active", photos: [], createdAt: T(i < 4 ? Math.max(start + 1000, now - (i + 1) * H / 8) : now - i * DAY)}));
  const ord = (id, o) => w.set(db.doc(`orders/${id}`), {status: "paid", livemode: true, buyerId: "buyerSECRET", buyerEmail: "buyer.secret@example.test", receiptEmail: "buyer.secret@example.test",
    shipping: {name: "Secret Name", address: {line1: "1 Secret St"}}, sellerId: "seller1", listingId: "listing4", itemCents: 2400, amountCents: 3400, platformFeeCents: 204, ...o});
  ord("pi_1", {createdAt: T(Math.max(start + 500, now - 2 * H / 8))}); ord("pi_2", {listingId: "listing1", itemCents: 5900, platformFeeCents: 502, createdAt: T(now - 3 * DAY)});
  ord("pi_3", {receiptEmail: "ours@example.test", buyerId: "guest_1", createdAt: T(now - 5 * DAY)}); ord("pi_4", {status: "refunded", refundedAt: T(now - 8 * DAY), createdAt: T(now - 9 * DAY)});
  ord("pi_test", {livemode: false, createdAt: T(now)});
  for (let i = 0; i < 30; i++) {
    const at = T(i < 5 ? Math.max(start + 100, now - i * 4e5) : now - (i - 4) * DAY * 0.95); const listingId = "listing" + (i % 8);
    w.set(db.doc(`statsEvents/a${i}`), {type: "add_to_cart", listingId, valueCents: i % 3 ? 2400 : null, platform: "web", guest: true, internal: i > 8 ? null : i === 1, at});
    w.set(db.doc(`statsEvents/c${i}`), {type: "checkout_started", listingId, valueCents: 2400, platform: i % 6 ? "web" : "ios", guest: true, internal: i > 8 ? null : i === 1, at});
    if (i % 7 === 0) w.set(db.doc(`statsEvents/p${i}`), {type: "payment_details", listingId, valueCents: 2400, platform: "web", guest: true, internal: false, at});
  }
  for (let i = 0; i < 60; i++) w.set(db.doc(`listingViews/v${i}`), {listingId: "listing1", ...(i < 6 ? {uid: jake} : {anon: true}), lastViewedAt: T(Math.max(start + 10, now - i * 1000))});
  for (let i = 0; i < 12; i++) w.set(db.doc(`users/new${i}`), {createdAt: T(now - i * 2 * DAY)});
  for (let i = 1; i <= 30; i++) {
    const date = D.addDays(today, -i);
    w.set(db.doc(`metrics_daily/${date}`), {date, money: {gmvCents: i === 3 ? 5900 : 0, orders: i === 3 ? 1 : 0, feeCents: i === 3 ? 502 : 0, refunds: 0}, supply: {newListings: i % 5, activeListings: 1200 + i},
      demand: {newUsers: i % 4, listingViews: 300 + i, conversations: 2}, health: {holdsPending: 1, ordersUnshippedOver3Days: 0, reports: 0}, top: [{id: "listing1", title: titles[1], askCents: 5900, views: 21}]});
  }
  await w.commit();
  for (let i = 0; i < 4; i++) await admin.auth().createUser({uid: "new" + i}); // four sign-ups that still have a login
  return {normal, jake};
}

(async () => {
  const server = app.listen(PORT, "127.0.0.1");
  const ids = await seed();
  // Made-up accounts aren't all in Auth; count signups by the same rule as live.
  const {chromium} = require(path.join(REPO, "node_modules/playwright"));
  const browser = await chromium.launch();
  const BASE = `http://127.0.0.1:${PORT}`;
  const OK = [/^http:\/\/127\.0\.0\.1:/, /^ws:\/\/127\.0\.0\.1:/, /^https:\/\/www\.gstatic\.com\/firebasejs\//, /^https:\/\/fonts\.(googleapis|gstatic)\.com\//, /^data:/, /^blob:/];
  const errors = [];
  async function person(size) {
    const ctx = await browser.newContext({viewport: size, serviceWorkers: "block", deviceScaleFactor: 1});
    const blocked = [];
    await ctx.addInitScript(() => { try { localStorage.setItem("tb_dnsps", "1"); localStorage.setItem("tb_cookie_ok", "1"); } catch (_e) { /* */ } });
    await ctx.route("**/*", (r) => { const u = r.request().url(); if (OK.some((x) => x.test(u))) return r.continue(); blocked.push(new URL(u).hostname); return r.abort(); });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push("page: " + e.message));
    page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) errors.push("csp: " + m.text().slice(0, 200)); });
    await page.goto(BASE + "/404.html");
    const open = await page.evaluate(async () => { const out = []; for (const u of ["https://us-central1-teebox-market.cloudfunctions.net/capiRelay", "https://graph.facebook.com/", "https://api.stripe.com/", "https://x.run.app/", "https://x.on.aws/"]) { try { await fetch(u, {mode: "no-cors"}); out.push(u); } catch (_e) { /* blocked */ } } return out; });
    if (open.length) throw new Error("network block not proven: " + open.join(", "));
    return {ctx, page, blocked};
  }
  const shot = async (page, name, full) => (await page.waitForTimeout(700), page.screenshot({path: path.join(OUT, name + ".png"), fullPage: !!full}));
  const signIn = async (page, email) => {
    await page.goto(BASE + "/", {waitUntil: "domcontentloaded"});
    await page.waitForFunction(() => window.__authResolved === true, null, {timeout: 30000});
    await page.evaluate(async ({email, pass}) => {
      const m = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-auth.js");
      await m.signInWithEmailAndPassword(m.getAuth(), email, pass);
    }, {email, pass});
    await page.waitForFunction(() => !!window.CURRENT_USER, null, {timeout: 20000});
    await page.waitForTimeout(1500);
  };
  const DESK = {width: 1280, height: 860}; const PHONE = {width: 390, height: 844};
  const entries = (page) => page.evaluate(() => ({menu: [...document.querySelectorAll("#userMenu a")].map((a) => a.textContent.trim()).filter((t) => t === "Admin").length,
    drawer: [...document.querySelectorAll(".mobile-nav-link")].filter((a) => /^Admin/.test(a.textContent.trim())).length, any: /admin\/stats/.test(document.body.innerHTML.replace(/<script[\s\S]*?<\/script>/g, ""))}));
  const isNotFound = async (page) => {
    await page.waitForFunction(() => /couldn't find that page/i.test(document.body.innerText), null, {timeout: 20000});
    return page.evaluate(() => ({title: document.title, text: document.body.innerText, href: location.pathname}));
  };
  try {
    for (const [size, tagName] of [[DESK, "desktop"], [PHONE, "phone"]]) {
      const want = await person(size); // what a missing page really looks like on this screen
      await want.page.goto(BASE + "/no-such-page/"); const real404 = await isNotFound(want.page); await shot(want.page, `reference-real-404-${tagName}`); await want.ctx.close();
      // signed out
      const out = await person(size); calls.length = 0;
      await out.page.goto(BASE + "/", {waitUntil: "domcontentloaded"}); await out.page.waitForFunction(() => window.__authResolved === true, null, {timeout: 30000}); await out.page.waitForTimeout(800);
      const e0 = await entries(out.page); check(`signed out (${tagName}): no Admin entry`, !e0.menu && !e0.drawer && !e0.any, e0);
      await out.page.goto(BASE + "/admin/stats/"); const n0 = await isNotFound(out.page); await shot(out.page, `signed-out-${tagName}-url`);
      check(`signed out (${tagName}): same page as a real 404`, n0.text === real404.text && n0.title === real404.title, n0.title);
      check(`signed out (${tagName}): no sign-in prompt or admin wording, function never called`, !/sign in|admin|password/i.test(n0.text) && calls.length === 0);
      await out.ctx.close();

      // normal user
      const norm = await person(size); await signIn(norm.page, "golfer@example.test");
      const e1 = await entries(norm.page); check(`normal user (${tagName}): no Admin entry`, !e1.menu && !e1.drawer && !e1.any, e1);
      if (size === DESK) { await norm.page.evaluate(() => document.getElementById("userMenu").classList.add("open")); await shot(norm.page, "normal-user-desktop-menu"); }
      calls.length = 0; await norm.page.goto(BASE + "/admin/stats/"); const n1 = await isNotFound(norm.page); await shot(norm.page, `normal-user-${tagName}-url`);
      check(`normal user (${tagName}): same page as a real 404`, n1.text === real404.text && n1.title === real404.title && calls.length === 0);
      await norm.ctx.close();

      // team
      const me = await person(size); await signIn(me.page, "jakenair@teeboxmarket.com");
      const e2 = await entries(me.page); check(`team (${tagName}): one Admin entry in the menu and drawer`, e2.menu === 1 && e2.drawer === 1, e2);
      if (size === DESK) await me.page.evaluate(() => document.getElementById("userMenu").classList.add("open"));
      else { await me.page.evaluate(() => { const b = document.querySelector('[data-action="toggle-mobile-nav"], .mobile-menu-btn, .hamburger, [aria-label*="menu" i]'); if (b) b.click(); }); await me.page.waitForTimeout(700); await me.page.evaluate(() => { const a = document.querySelector(".mobile-nav-link.tb-team-link"); if (a) a.scrollIntoView({block: "center"}); }); await me.page.waitForTimeout(300); }
      await shot(me.page, `team-${tagName}-menu`);
      if (size === DESK) await me.page.click("#userMenu .tb-team-link"); else await me.page.evaluate(() => document.querySelector(".mobile-nav-link.tb-team-link").click());
      await me.page.waitForSelector(".tiles", {timeout: 20000}); await me.page.waitForTimeout(800);
      check(`team (${tagName}): the menu entry opens the section with no second sign-in`, new URL(me.page.url()).pathname === "/admin/stats/" && await me.page.title() === "Admin · TeeBox");
      await shot(me.page, `team-${tagName}-today`, true);
      const tiles = () => me.page.evaluate(() => Object.fromEntries([...document.querySelectorAll(".tile")].map((t) => [t.children[0].textContent, [t.children[1].textContent, t.children[2].textContent]])));
      const t1 = await tiles();
      if (size === DESK) {
        check("today: purchases, revenue", t1.Purchases[0] === "1" && t1["Our revenue"][0] === "$2.04", t1);
        check("today: views leave our 6 out of 60", t1["Listing views"][0] === "54", t1["Listing views"]);
        check("today: sign-ups counted only while the account exists", t1["New signups"][0] === "1", t1["New signups"]);
        check("today: one listing is ours", /^[1-4]$/.test(t1["New listings"][0]) && t1["New listings"][1] === "1 internal", t1["New listings"]);
      }
      await me.page.click('.seg button:has-text("30 days")'); await me.page.waitForFunction(() => document.querySelector(".tile .v").textContent === "3", null, {timeout: 15000});
      const t30 = await tiles(); await shot(me.page, `team-${tagName}-30d`, true);
      if (size === DESK) {
        check("30 days: 3 purchases, $107 GMV, 1 ours, 1 refunded", /\$107\.00 GMV · 1 internal · 1 refunded/.test(t30.Purchases[1]), t30.Purchases);
        check("30 days: conversion is purchases over checkout starts", t30["Conversion rate"][0] === "10%" && t30["Checkout starts"][0] === "30", [t30["Conversion rate"], t30["Checkout starts"]]);
        const past = Array.from({length: 29}, (_, i) => 301 + i).reduce((a, b) => a + b, 0) + 54;
        check("30 days: views add up", t30["Listing views"][0] === past.toLocaleString("en-US"), t30["Listing views"]);
        // 2027-01-01: two tests here were written before the page changed and had failed since.
        // (1) They counted every ".step" on the page; since 2026-12-21 the daily checkout
        //     funnel card adds its own steps. Each card is now counted on its own.
        // (2) The live feed has hidden our own and test rows by default since 2026-12-21
        //     ("Show ours" brings them back), so 20 rows and the internal labels only show with it on.
        const card = (title) => me.page.locator("section.card").filter({has: me.page.locator("h2", {hasText: title})}).first();
        const diag = {allSteps: await me.page.locator(".step").count(), funnelSteps: await card(/^Funnel$/).locator(".step").count(),
          feedRows: await me.page.locator(".two ul.rows").first().locator("li").count(), tags: await me.page.locator(".tag").count(),
          feedNote: (await me.page.locator(".two .card").first().innerText()).split("\n").slice(-1)[0].slice(0, 60)};
        check("funnel card has five steps with payment details", diag.funnelSteps === 5 && /Payment details entered/.test(await card(/^Funnel$/).innerText()), diag);
        check("the old count (every step on the page) is more than five: that is why the old test failed", diag.allSteps > 5, diag);
        check("feed: 20 rows at most; our own and test rows are hidden by default and the page says how many", diag.feedRows === 20 && /of our own or test hidden/.test(diag.feedNote), diag);
      }
      await me.page.click('[role="tab"]:has-text("Daily metrics")'); await me.page.waitForSelector("table", {timeout: 15000}); await shot(me.page, `team-${tagName}-daily`);
      if (size === DESK) check("daily metrics folded in: 30 days, 14 columns", (await me.page.locator("tbody tr").count()) === 30 && (await me.page.locator("thead th").count()) === 14);
      const wide = await me.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth); check(`team (${tagName}): no sideways scroll`, wide <= 0, wide);
      if (size === DESK) {
        // signing out of TeeBox closes it
        await me.page.evaluate(async () => { const m = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-auth.js"); await m.signOut(m.getAuth()); });
        await me.page.waitForURL(BASE + "/", {timeout: 15000}); await me.page.goto(BASE + "/admin/stats/"); check("after signing out, the URL is a 404 page again", (await isNotFound(me.page)).text === real404.text);
      }
      await me.ctx.close();
    }
    const sent = calls.filter((c) => c.ok).map((c) => c.body).join("");
    check("nothing personal in any response", sent.length > 100 && !/secret|@|buyerSECRET|seller1|guest_1/i.test(sent) && !sent.includes(ids.jake));

    // straight at the function, past the page
    const url = `http://127.0.0.1:${PORT}/${PROJECT}/us-central1/statsDashboard`;
    const hit = async (token) => { const r = await fetch(url, {method: "POST", headers: {"Content-Type": "application/json", ...(token ? {Authorization: "Bearer " + token} : {})}, body: JSON.stringify({data: {range: "today"}})}); return {status: r.status, body: await r.text()}; };
    const login = async (email) => (await (await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({email, password: pass, returnSecureToken: true})})).json()).idToken;
    const a = await hit(); const b = await hit(await login("golfer@example.test"));
    check("calling the function directly: signed out and normal user both get a plain 404", a.status === 404 && b.status === 404 && a.body === b.body && !/admin|totals/i.test(a.body), a);
    check("calling the function directly: team account gets data", (await hit(await login("dylanstovall@teeboxmarket.com"))).status === 200);

    // reads per load, measured on this sample data
    for (const range of ["today", "7d", "30d"]) { _internal.memo.clear(); const r = await _internal.run({range}, {db, auth: admin.auth()}); const again = await _internal.run({range}, {db, auth: admin.auth()}); console.log(`reads ${range}: first ${r.reads}, repeat within the cache time ${again.reads}`); }
    check("no page errors or security-policy violations", errors.length === 0, errors.slice(0, 5));
  } catch (e) { check("run finished", false, String(e && e.stack || e).slice(0, 900)); console.log("errors", errors.slice(0, 6)); }
  await browser.close(); server.close();
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed. Screenshots: ${OUT}`);
  process.exit(results.every(Boolean) ? 0 : 1);
})();

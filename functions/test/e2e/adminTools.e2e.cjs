// The Admin section's new tabs, end to end (2026-12-17): the real page and the
// real adminTools code in Chromium, against the Firestore + Auth EMULATORS.
// Everyone and everything is made up; emails are captured, never sent.
// Run: functions/test/e2e/run-admin-tools-e2e.sh (needs Java).
const path = require("path"); const fs = require("fs"); const crypto = require("crypto");
for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST"]) if (!process.env[k]) throw new Error(k + " unset, refusing");
const PROJECT = "demo-teebox-guest"; process.env.GCLOUD_PROJECT = PROJECT;
const REPO = path.join(__dirname, "..", "..", ".."); const FN = path.join(REPO, "functions");
const OUT = process.env.E2E_OUT || fs.mkdtempSync(path.join(require("os").tmpdir(), "admin-tools-"));
fs.mkdirSync(OUT, {recursive: true});
const PORT = 8791; const BASE = `http://127.0.0.1:${PORT}`;
const admin = require(path.join(FN, "node_modules/firebase-admin"));
admin.initializeApp({projectId: PROJECT});
const db = admin.firestore(); const auth = admin.auth(); const T = (ms) => admin.firestore.Timestamp.fromMillis(ms);
const {handle} = require(path.join(FN, "adminTools.js"))._internal; const {statsDashboard} = require(path.join(FN, "statsDashboard.js"));
const V = require(path.join(FN, "lib/listingViews.js")); const vault = require(path.join(FN, "lib/listingVault.js")); const D = require(path.join(FN, "lib/dailyDigestCore.js"));
const Notice = require(path.join(FN, "emails-build/transactional/AdminNotice"));
const results = []; const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined && !ok ? "  " + JSON.stringify(detail).slice(0, 500) : "")); };
const pass = crypto.randomBytes(18).toString("base64url"); // this run only
const mails = []; const mail = async (o) => { mails.push(o); return true; };
const refunds = []; const x = {db, auth, mail, refund: async (q, via) => { refunds.push({id: q.data.orderId, by: via.email, reason: via.reason}); return {amountCents: 12345, relisted: true}; }};

const express = require(path.join(FN, "node_modules/express")); const app = express(); app.use(express.json());
app.all(`/${PROJECT}/us-central1/:name`, async (req, res) => {
  res.set({"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*"});
  if (req.method === "OPTIONS") return res.status(204).end();
  try {
    const tok = (req.headers.authorization || "").replace(/^Bearer /, ""); const d = tok ? await auth.verifyIdToken(tok) : null;
    const r = {data: (req.body || {}).data, auth: d ? {uid: d.uid, token: d} : undefined, rawRequest: req};
    res.json({result: req.params.name === "adminTools" ? await handle(r, x) : await statsDashboard.run(r)});
  } catch (e) {
    if (!e.httpErrorCode) console.log("server error", e);
    res.status((e.httpErrorCode && e.httpErrorCode.status) || 500).json({error: {status: (e.httpErrorCode && e.httpErrorCode.canonicalName) || "INTERNAL", message: e.message}});
  }
});
const AUTH = "http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST; const LOCAL = "http://127.0.0.1:*";
const must = (s, a, b) => { if (!s.includes(a)) throw new Error("test anchor missing: " + a.slice(0, 60)); return s.replace(a, b); };
function adminPage() {
  let b = fs.readFileSync(path.join(REPO, "admin/stats/index.html"), "utf8");
  b = must(b, "connect-src 'self'", "connect-src 'self' " + LOCAL); b = must(b, "projectId: \"teebox-market\"", `projectId: "${PROJECT}"`);
  b = must(b, "import { initializeAuth,", "import { connectAuthEmulator, signInWithEmailAndPassword, initializeAuth,"); b = must(b, "import { getFunctions,", "import { connectFunctionsEmulator, getFunctions,");
  b = must(b, "Date.now() - signedInAt < FRESH_MS", "!window.__stale && Date.now() - signedInAt < FRESH_MS"); b = must(b, "await reauthenticateWithPopup(auth.currentUser, new GoogleAuthProvider(), browserPopupRedirectResolver);", "window.__again = (window.__again || 0) + 1; if (window.__deny) throw new Error('closed');");
  return must(b, "let done = false;", `connectAuthEmulator(auth, '${AUTH}', { disableWarnings: true }); connectFunctionsEmulator(fns, '127.0.0.1', ${PORT});
if (window.__signIn) await signInWithEmailAndPassword(auth, window.__signIn[0], window.__signIn[1]);
let done = false;`);
}
const TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"};
app.get(/.*/, (req, res) => {
  let rel = decodeURIComponent(req.path); if (rel.endsWith("/")) rel += "index.html";
  if (rel === "/admin/stats/index.html") return res.type("html").send(adminPage());
  const p = path.join(REPO, rel);
  if (!p.startsWith(REPO + "/") || rel.includes("/.") || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return res.status(404).type("html").send(fs.readFileSync(path.join(REPO, "404.html")));
  res.type(TYPES[path.extname(p)] || "application/octet-stream").send(fs.readFileSync(p));
});
const PHOTO = "https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/test%2F";

async function seed() {
  const now = Date.now(); const DAY = 864e5; const w = db.batch();
  const mk = async (uid, email, name, u = {}, claims) => {
    await auth.createUser({uid, email, password: pass, emailVerified: true, displayName: name}); if (claims) await auth.setCustomUserClaims(uid, claims);
    w.set(db.doc(`users/${uid}`), {displayName: name, createdAt: T(now - 60 * DAY), ...u}); w.set(db.doc(`profiles/${uid}`), {displayName: u.shop || name});
  };
  const ready = {stripeAccountId: "acct_test", stripeChargesEnabled: true, stripePayoutsEnabled: true, shippingFrom: {name: "A", street1: "1 Test St", line1: "1 Test St", city: "Austin", state: "TX", postal_code: "78701", zip: "78701", country: "US", phone: "5125550100"}};
  await mk("me", "me@example.test", "Team One", {}, {teamStats: true}); await mk("other", "other@example.test", "Team Two", ready, {teamStats: true}); await mk("mod", "mod@example.test", "Older Admin", {}, {admin: true});
  await mk("golfer", "golfer@example.test", "Pat Golfer"); await mk("sam", "sam@example.test", "Sam Seller", {...ready, shop: "Fairway Finds"}); await mk("kim", "kim@example.test", "Kim Seller", ready);
  await mk("half", "half@example.test", "Half Setup", {stripeAccountId: "acct_2"}); await mk("old", "old@example.test", "Banned Earlier", {banned: true, banReason: "scam"}); await auth.updateUser("old", {disabled: true});
  w.set(db.doc("featuredShops/sam"), {sellerId: "sam", displayName: "Fairway Finds", logoUrl: PHOTO + "logo.png?alt=media", sortOrder: 3, active: true, updatedBy: "x", updatedAt: T(now)});
  const L = [["Scotty Cameron Newport 2 putter", 295, "putter", "sam"], ["Titleist TSR3 driver 9 degree", 340, "driver", "sam"], ["Vokey SM9 56 wedge", 92.5, "wedge", "sam"], ["Ping G430 irons 5-PW", 780, "iron-set", "kim"], ["FootJoy windbreaker, large", 45, "apparel", "kim"],
    ["Sun Mountain stand bag", 120, "bag", "kim"], ["Callaway Jaws wedge with a much longer title that has to wrap on a small phone screen", 88, "wedge", "kim"], ["TaylorMade Stealth 3 wood", 160, "fairway", "kim"]];
  const doc = (i, o) => ({title: L[i][0], ask: L[i][1], cat: ["apparel"].includes(L[i][2]) ? "apparel" : "clubs", specCategory: L[i][2], brand: L[i][0].split(" ")[0], sellerId: L[i][3], status: "active", photos: [PHOTO + i + ".jpg?alt=media"], quantity: 1, createdAt: T(now - (i + 2) * DAY),
    viewDays: {[V.dayKey(now)]: 9 - i}, views_1: 40 - i * 3, views_4: 5, watchlistCount: i % 3, condition: "Good", desc: "x", ...o});
  L.forEach((_, i) => w.set(db.doc(`listings/item${i}`), doc(i)));
  for (let i = 0; i < 60; i++) w.set(db.doc(`listings/ball${i}`), {...doc(4), title: "Golf balls, dozen " + i, specCategory: "balls", ask: 20, viewDays: {}, watchlistCount: 0, createdAt: T(now - (20 + i) * DAY)});
  w.set(db.doc("listings/held0"), doc(2, {title: "Cleveland wedge on hold", status: "hidden", hiddenReason: "payouts_pending", sellerId: "half"})); w.set(db.doc("listings/held1"), doc(2, {title: "Sam's held wedge", status: "flagged", moderationFlags: {a: 1}}));
  w.set(db.doc("listings/gone0"), doc(1, {title: "Removed before this page", status: "removed", removedReason: "scam: confirmed", sellerId: "old"})); w.set(db.doc("listings/gone1"), doc(1, {title: "Seller removed this", status: "removed", removedReason: "seller_removed", removedFrom: "active"}));
  w.set(db.doc("listings/sold0"), doc(0, {title: "Odyssey putter", status: "sold", quantitySold: 1}));
  const O = (id, o) => w.set(db.doc(`orders/${id}`), {status: "paid", livemode: true, buyerId: "golfer", sellerId: "sam", listingId: "sold0", itemCents: 9500, amountCents: 10500, shippingCents: 1000, platformFeeCents: 800, buyerEmail: "golfer@example.test", createdAt: T(now - 2 * DAY), ...o});
  O("o1", {fulfillmentStatus: "awaiting_seller_shipment"}); O("o2", {fulfillmentStatus: "shipped", buyerId: "guest_" + "a".repeat(28), buyerEmail: "kim@example.test", guestCheckout: true}); O("o3", {fulfillmentStatus: "delivered", createdAt: T(now - 20 * DAY)}); O("o4", {status: "refunded", refundedAt: T(now), sellerId: "kim"});
  for (let i = 0; i < 4; i++) w.set(db.doc(`conversations/c${i}`), {listingId: "item" + (i % 2), sellerId: "sam", buyerId: "golfer", participants: ["sam", "golfer"], createdAt: T(now - i * DAY)});
  for (let i = 0; i < 40; i++) w.set(db.doc(`listingViews/v${i}`), {listingId: "item" + Math.floor(Math.sqrt(i)), anon: true, lastViewedAt: T(now - 1000 * i)}); w.set(db.doc("listingViews/t"), {listingId: "item7", uid: "me", lastViewedAt: T(now)});
  [["taylormade", 14, 77], ["scotty cameron", 9, 5], ["left handed hybrid", 6, 0], ["putter headcover", 4, 12], ["xxio", 2, 0]].forEach(([term, n, r], i) => w.set(db.doc("searchTerms/s" + i), {day: D.ctDate(now), term, n, results: r}));
  w.set(db.doc("reports/r1"), {targetUid: "sam", targetType: "listing", targetId: "item0", reason: "counterfeit", details: "The stamping looks off.", reporterId: "golfer", status: "open", createdAt: T(now - DAY)});
  w.set(db.doc("adminActions/a0"), {adminUid: "mod", adminEmail: "mod@example.test", action: "auth_review_approve", targetType: "listing", targetId: "item0", reason: "", metadata: {sellerId: "sam"}, performedAt: T(now - 5 * DAY)});
  await w.commit(); for (const id of ["held0", "held1", "gone0", "gone1"]) await vault.close(db, id);
}
const get = async (p) => (await db.doc(p).get()).data(); const real = async (id) => (await vault.get(db, id)).data();
const actions = async (a) => (await db.collection("adminActions").where("action", "==", a).get()).docs.map((d) => d.data());

(async () => {
  const server = app.listen(PORT, "127.0.0.1"); await seed(); const ordersBefore = JSON.stringify((await db.collection("orders").get()).docs.map((d) => [d.id, d.data()]));
  const {chromium} = require(path.join(REPO, "node_modules/playwright")); const browser = await chromium.launch(); const errors = [];
  const OK = [/^http:\/\/127\.0\.0\.1:/, /^https:\/\/www\.gstatic\.com\/firebasejs\//, /^https:\/\/fonts\.(googleapis|gstatic)\.com\//, /^data:/];
  const svg = (i) => `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="hsl(${i * 47 + 90},30%,60%)"/></svg>`;
  async function person(email, size) {
    const ctx = await browser.newContext({viewport: size, serviceWorkers: "block", deviceScaleFactor: 2, hasTouch: size.width < 500, isMobile: size.width < 500});
    await ctx.route("**/*", (r) => { const u = r.request().url(); if (OK.some((z) => z.test(u))) return r.continue(); if (u.startsWith(PHOTO)) return r.fulfill({contentType: "image/svg+xml", body: svg(Number((u.match(/%2F(\d)/) || [0, 5])[1]))}); return r.abort(); });
    const page = await ctx.newPage(); page.on("pageerror", (e) => errors.push("page: " + e.message)); page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) errors.push("csp: " + m.text().slice(0, 200)); });
    await page.goto(BASE + "/404.html");
    const open = await page.evaluate(async () => { const out = []; for (const u of ["https://us-central1-teebox-market.cloudfunctions.net/adminTools", "https://us-central1-teebox-market.cloudfunctions.net/capiRelay", "https://graph.facebook.com/", "https://api.stripe.com/", "https://x.run.app/", "https://x.on.aws/"]) { try { await fetch(u, {mode: "no-cors"}); out.push(u); } catch (_e) { /* blocked */ } } return out; });
    if (open.length) throw new Error("network block not proven: " + open.join(", "));
    if (email) await page.addInitScript((c) => { window.__signIn = c; }, [email, pass]);
    return {ctx, page};
  }
  const DESK = {width: 1280, height: 900}; const PHONE = {width: 390, height: 844};
  const shot = async (page, name, full) => { await page.waitForTimeout(500); await page.screenshot({path: path.join(OUT, name + ".png"), fullPage: !!full}); };
  const tab = async (page, name, wait) => { await page.click(`.tabs button:text-is("${name}")`); await page.waitForSelector(wait, {timeout: 20000}); };
  const act = async (page, reason) => { await page.fill("dialog textarea", reason); await page.click("dialog .acts button:last-child"); await page.waitForSelector("dialog button:text-is('Done')", {timeout: 60000}); const t = await page.innerText("dialog"); return t; };
  const doneBtn = async (page) => { await page.click("dialog button:text-is('Done')"); await page.waitForTimeout(700); };
  const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  try {
    // who gets in
    for (const [who, email] of [["signed out", null], ["a normal user", "golfer@example.test"], ["the older admin permission alone", "mod@example.test"]]) {
      const p = await person(email, DESK); await p.page.goto(BASE + "/admin/stats/#inventory"); await p.page.waitForFunction(() => /couldn't find that page/i.test(document.body.innerText), null, {timeout: 20000}); check(`${who}: the normal 404 page`, true); await p.ctx.close();
    }
    for (const op of ["inventory", "users", "pull", "ban", "feature"]) {
      const r = await fetch(`${BASE}/${PROJECT}/us-central1/adminTools`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({data: {op, ids: ["item0"], uid: "sam", reason: "no access"}})}); check(`direct call without sign-in (${op}): not found`, r.status === 404, r.status);
    }
    const me = await person("me@example.test", DESK); const pg = me.page;
    await pg.goto(BASE + "/admin/stats/"); await pg.waitForSelector(".tiles", {timeout: 30000}); check("six tabs", (await pg.locator(".tabs button").allInnerTexts()).join() === "Live stats,Daily metrics,Inventory,Popular,Users,Activity");
    // inventory
    await tab(pg, "Inventory", ".tw.cards tbody tr"); await pg.evaluate(() => { document.querySelector("details").open = true; }); await shot(pg, "desktop-inventory");
    const seg = async () => (await pg.innerText(".seg[aria-label=Status]")).replace(/\s+/g, " "); check("status counts", /All 73 Live 68 Held 2 Sold 1 Removed 2/.test(await seg()), await seg());
    check("50 on a page, next works", await pg.locator("tbody tr").count() === 50); await pg.click("button:text-is('Next')"); await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 23); check("second page has the other 23", true);
    await pg.fill(".q", "wedge"); await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 4, null, {timeout: 8000}); check("search finds live and held wedges", true);
    await pg.fill(".q", ""); await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 50); await pg.evaluate(() => { document.querySelector("details").open = true; });
    await pg.click("th button:has-text('Price')"); await pg.waitForFunction(() => /780/.test(document.querySelector("tbody tr").innerText)); check("sorting by price", true);
    await pg.selectOption(".filters select >> nth=1", "putter"); await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 2); check("category filter", true); await pg.evaluate(() => { document.querySelector("details").open = true; }); await pg.click("button:text-is('Clear filters')"); await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 50);
    // pull one
    await pg.click("button[aria-label='Pull Scotty Cameron Newport 2 putter']"); await pg.click("dialog .acts button:last-child"); check("no reason: refused in the page", /Write a short reason/.test(await pg.innerText("dialog"))); await shot(pg, "desktop-pull-confirm");
    let t = await act(pg, "Photos don't match the description"); check("pull: says it worked and emailed", /1 listing pulled/.test(t) && /emailed/.test(t), t); await shot(pg, "desktop-pull-done"); await doneBtn(pg);
    let l = await real("item0"); const pub = await get("listings/item0"); check("pull: down, private, content kept", l.status === "removed" && l.removedFrom === "active" && l.title === "Scotty Cameron Newport 2 putter" && l.photos.length === 1 && pub.unavailable === true && pub.title === "Unavailable listing" && !pub.photos.length && !pub.ask, {l: l.status, pub});
    check("pull: approved email, to the seller, once", mails.length === 1 && mails[0].uid === "sam" && mails[0].reason === "Photos don't match the description" && mails[0].titles.length === 1);
    const a1 = (await actions("pull_listing"))[0]; check("pull: logged with who, what, why, before and after", a1.adminEmail === "me@example.test" && a1.targetId === "item0" && a1.reason && a1.metadata.before === "Live" && a1.metadata.after === "Removed" && a1.performedAt, a1);
    // restore
    await pg.click(".seg button:has-text('Removed')"); await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 3); check("only what this page pulled offers Restore", await pg.locator("tbody button:text-is('Restore')").count() === 1);
    await pg.click("tbody button:text-is('Restore')"); t = await act(pg, "Seller sent better photos"); check("restore: worked", /1 listing restored/.test(t), t); await doneBtn(pg); l = await get("listings/item0"); check("restore: live again, nothing lost", l.status === "active" && !l.removedReason && !l.removedBy && l.title && l.watchlistCount === 0 && l.views_1 === 40, l.status);
    check("restore of an older removal is refused by the server", (await handle({auth: {uid: "me", token: {teamStats: true, email_verified: true}}, data: {op: "restore", ids: ["gone0", "gone1"], reason: "try it"}}, x)).results.every((r) => !r.ok) && (await real("gone0")).status === "removed");
    // bulk
    await pg.click(".seg button:has-text('Live')"); await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 50); mails.length = 0;
    for (const n of ["Ping G430 irons 5-PW", "Titleist TSR3 driver 9 degree", "FootJoy windbreaker, large"]) await pg.check(`input[aria-label='Select ${n}']`);
    await shot(pg, "desktop-bulk-selected"); await pg.click(".bulk button:has-text('Pull 3')"); t = await act(pg, "Test bulk pull"); check("bulk pull: three down, one email per seller", /3 listings pulled/.test(t) && mails.length === 2 && mails.find((m) => m.uid === "kim").titles.length === 2, {t, mails}); await doneBtn(pg);
    const h = (d) => handle({auth: {uid: "me", token: {teamStats: true, email_verified: true}}, data: d}, x); await h({op: "restore", ids: ["item1", "item3", "item4"], reason: "Undo test"});
    // popular
    await tab(pg, "Popular", ".two.even .card"); await shot(pg, "desktop-popular", true); const pop = await pg.innerText("main"); check("popular: searches, zero results, sellers, our own view left out", /taylormade/.test(pop) && /left handed hybrid/.test(pop) && /Fairway Finds/.test(pop) && !/Stealth 3 wood/.test(await pg.innerText(".two.even .card >> nth=0")));
    // users
    await tab(pg, "Users", "tbody tr"); await shot(pg, "desktop-users"); check("users: everyone listed", await pg.locator("tbody tr").count() === 8); await pg.fill(".q", "fairway finds"); await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 1); check("users: found by shop name", true);
    const rowText = (await pg.innerText("tbody tr")).replace(/\s+/g, " "); check("users: listings, sold, payouts, featured", /sam@example.test/.test(rowText) && / 4 3 0 On Yes No/.test(rowText), rowText);
    await pg.click("tbody a:text-is('Sam Seller')"); await pg.waitForSelector(".facts"); await shot(pg, "desktop-user", true); let ut = await pg.innerText("main"); check("user page: orders, report, history", /Orders sold \(4\)|Orders sold \(3\)/.test(ut) && /counterfeit/.test(ut) && /Approved authenticity review/.test(ut) && /open order/.test(ut));
    // admins protected
    await pg.goto(BASE + "/admin/stats/#users/other"); await pg.waitForSelector(".facts"); check("another admin: no Ban button", await pg.locator("button:text-is('Ban account')").count() === 0);
    for (const uid of ["other", "mod", "me"]) { let m = ""; try { await h({op: "ban", uid, reason: "should fail"}); } catch (e) { m = e.message; } check(`server refuses to ban ${uid}`, /can't ban/.test(m) && !(await get("users/" + uid)).banned && !(await auth.getUser(uid)).disabled, m); }
    // ban
    await pg.goto(BASE + "/admin/stats/#users/sam"); await pg.waitForSelector("button:text-is('Refund')"); check("refund: every paid order has a Refund button, refunded ones don't", await pg.evaluate(() => [...document.querySelectorAll(".rows li")].filter((li) => li.querySelector(".p")).every((li) => /Refunded ·/.test(li.innerText) === !li.querySelector("button"))));
    await pg.locator("button:text-is('Refund')").first().click(); const rt = await pg.innerText("dialog"); check("refund: says the full amount with shipping and who is emailed", /\$105\.00 back, including shipping/.test(rt) && /buyer and the seller are both emailed/.test(rt), rt); await shot(pg, "desktop-refund");
    await pg.click("dialog button:text-matches('^Refund')"); check("refund: needs a reason", refunds.length === 0 && /short reason/.test(await pg.innerText("dialog"))); await pg.fill("#why", "Buyer changed their mind"); await pg.click("dialog button:text-matches('^Refund')"); await pg.waitForSelector("dialog button:text-is('Done')");
    check("refund: runs once, under the signed-in person", refunds.length === 1 && refunds[0].by === "me@example.test" && refunds[0].reason === "Buyer changed their mind", refunds); check("refund: fresh sign-in, no extra prompt", await pg.evaluate(() => !window.__again)); check("refund: result shown", /Refunded \$123\.45/.test(await pg.innerText("dialog"))); await pg.click("dialog button:text-is('Done')");
    await pg.waitForSelector("button:text-is('Refund')"); await pg.evaluate(() => { window.__stale = true; window.__deny = true; }); await pg.locator("button:text-is('Refund')").first().click(); check("refund, old sign-in: says Google will ask again", /sign in again first/.test(await pg.innerText("dialog"))); await shot(pg, "desktop-refund-again");
    await pg.fill("#why", "Buyer asked"); await pg.click("dialog button:text-matches('^Refund')"); await pg.waitForFunction(() => /Nothing was refunded/.test((document.querySelector("dialog") || {}).innerText || "")); check("refund, sign-in closed: nothing refunded", refunds.length === 1);
    await pg.evaluate(() => { window.__deny = false; }); await pg.click("dialog button:text-matches('^Refund')"); await pg.waitForSelector("dialog button:text-is('Done')"); check("refund, signed in again: goes through", refunds.length === 2); await pg.click("dialog button:text-is('Done')");
    mails.length = 0; await pg.goto(BASE + "/admin/stats/#users/sam"); await pg.waitForFunction(() => /Sam Seller/.test((document.querySelector(".who") || {}).innerText || "")); await pg.click("button:text-is('Ban account')"); const warn = await pg.innerText("dialog"); check("ban: warns about the 2 open orders first", /2 open orders won't be touched/.test(warn) && /on its way/.test(warn), warn); await shot(pg, "desktop-ban-confirm");
    t = await act(pg, "Selling counterfeit clubs"); check("ban: result lists what happened", /Account banned/.test(t) && /4 listings came down/.test(t) && /2 open orders left as they were/.test(t), t); await doneBtn(pg); await pg.waitForSelector("button:text-is('Unban account')"); await shot(pg, "desktop-user-banned");
    const su = await auth.getUser("sam"); const sd = await get("users/sam"); check("ban: sign-in off, sessions ended, account marked", su.disabled && sd.banned === true && sd.banReason === "Selling counterfeit clubs" && Date.parse(su.tokensValidAfterTime) > Date.now() - 6e4);
    const si = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=x`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({email: "sam@example.test", password: pass})}); check("ban: they really can't sign in", si.status === 400 && /USER_DISABLED/.test(await si.text()));
    check("ban: every live and held listing down, others' up, seller's own removal untouched", (await Promise.all(["item0", "item1", "item2", "held1"].map(real))).every((r) => r.status === "removed" && r.removedReason === "admin_ban") && (await real("gone1")).removedReason === "seller_removed" && (await get("listings/item3")).status === "active");
    check("ban: Featured Shop off, suspension email sent once", (await get("featuredShops/sam")).active === false && mails.length === 1 && mails[0].kind === "banned" && mails[0].to === "sam@example.test"); check("ban: orders exactly as they were", JSON.stringify((await db.collection("orders").get()).docs.map((d) => [d.id, d.data()])) === ordersBefore);
    check("restoring one listing of a banned seller is refused", /banned/.test((await h({op: "restore", ids: ["item0"], reason: "try it"})).results[0].why));
    // unban
    await pg.click("button:text-is('Unban account')"); t = await act(pg, "Seller proved they're genuine"); check("unban: worked", /4 listings put back/.test(t), t); await doneBtn(pg);
    const back = await Promise.all(["item0", "item1", "item2", "held1"].map(real)); check("unban: each listing back where it was, held stays held", back.slice(0, 3).every((r) => r.status === "active") && back[3].status === "flagged" && (await real("gone1")).status === "removed", back.map((b) => b.status)); check("unban: sign-in on, featured again", !(await auth.getUser("sam")).disabled && (await get("users/sam")).banned === false && (await get("featuredShops/sam")).active === true);
    const uo = await h({op: "unban", uid: "old", reason: "Second look"}); check("unban of an older ban doesn't turn sign-in back on or restore anything", uo.signIn === false && uo.restored === 0 && (await auth.getUser("old")).disabled);
    // featured
    await pg.goto(BASE + "/admin/stats/#users/kim"); await pg.waitForFunction(() => /Kim Seller/.test((document.querySelector(".who") || {}).innerText || "")); await pg.click("button:text-is('Make Featured Shop')"); await act(pg, "Great seller"); await doneBtn(pg); let f = await get("featuredShops/kim"); check("featured: added at the end", f.active && f.sortOrder === 4 && f.displayName === "Kim Seller", f);
    await pg.click("button:text-is('Remove from Featured Shops')"); await act(pg, "Trying it out"); await doneBtn(pg); f = await get("featuredShops/kim"); check("featured: removed, record kept", f && f.active === false);
    // activity
    await tab(pg, "Activity", ".rows li"); await shot(pg, "desktop-activity", true); const at = await pg.innerText("main"); check("activity: every kind of action, with reason and who", ["Pulled listing", "Restored listing", "Banned account", "Unbanned account", "Made Featured Shop", "Removed from Featured Shops"].every((s) => at.includes(s)) && /Reason: Selling counterfeit clubs/.test(at) && /me@example.test/.test(at));
    // losing access works at once, even with the old sign-in
    await auth.setCustomUserClaims("me", {}); let m = ""; try { await h({op: "pull", ids: ["item0"], reason: "after removal"}); } catch (e) { m = e.code; } check("access removed: actions stop at once", m === "not-found" && (await get("listings/item0")).status === "active"); await auth.setCustomUserClaims("me", {teamStats: true}); await me.ctx.close();
    // phone
    const ph = await person("me@example.test", PHONE); const p = ph.page; await p.goto(BASE + "/admin/stats/"); await p.waitForSelector(".tiles", {timeout: 30000});
    for (const [name, wait] of [["Inventory", "tbody tr"], ["Popular", ".two.even .card"], ["Users", "tbody tr"], ["Activity", ".rows li"]]) { await tab(p, name, wait); await shot(p, "phone-" + name.toLowerCase()); check(`phone ${name}: nothing runs off the side`, await wide(p) <= 0, await wide(p)); }
    await tab(p, "Inventory", "tbody tr"); await p.click("summary"); await shot(p, "phone-inventory-filters"); await p.click("summary"); await p.check("input[aria-label='Select Scotty Cameron Newport 2 putter']"); await shot(p, "phone-inventory-selected"); await p.click("button[aria-label='Pull Scotty Cameron Newport 2 putter']"); await shot(p, "phone-pull-confirm"); const small = await p.evaluate(() => [...document.querySelectorAll("dialog button, .tw .btn, .bulk .btn, .tabs button")].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 43).length); check("phone: buttons are big enough to tap", small === 0, small); await act(p, "Phone test"); await shot(p, "phone-pull-done"); await doneBtn(p); check("phone: pull works", (await real("item0")).status === "removed");
    await p.goto(BASE + "/admin/stats/#users/sam"); await p.waitForFunction(() => /Sam Seller/.test((document.querySelector(".who") || {}).innerText || "")); await shot(p, "phone-user", true); check("phone user page: nothing runs off the side", await wide(p) <= 0, await wide(p)); check("phone user page: cards are stacked", await p.evaluate(() => new Set([...document.querySelectorAll(".two.even .card")].map((c) => c.getBoundingClientRect().left)).size === 1)); await p.click("button:text-is('Ban account')"); await shot(p, "phone-ban-confirm");
    // the two emails as sent
    const {render} = require(path.join(FN, "node_modules/@react-email/render")); const ep = await browser.newPage({viewport: {width: 640, height: 620}}); await ep.route("**/*", (r) => r.abort());
    for (const [n, c] of [["email-pulled", {kind: "pulled", titles: ["Scotty Cameron Newport 2 putter"], reason: "Photos don't match the description"}], ["email-pulled-several", {kind: "pulled", titles: ["Ping G430 irons 5-PW", "FootJoy windbreaker, large"], reason: "Photos don't match the description"}], ["email-banned", {kind: "banned", reason: "Selling counterfeit clubs"}]]) { await ep.setContent(await render(Notice(c))); await ep.screenshot({path: path.join(OUT, n + ".png")}); }
    check("no page errors", errors.length === 0, errors);
  } catch (e) { check("run finished: " + e.message.split("\n")[0], false); console.log(e.stack.split("\n").slice(0, 6).join("\n")); }
  console.log(`${results.filter(Boolean).length}/${results.length} passed. Screenshots: ${OUT}`); await browser.close(); server.close(); process.exit(results.every(Boolean) ? 0 : 1);
})();

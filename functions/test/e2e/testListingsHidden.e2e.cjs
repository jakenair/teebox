// Test accounts' listings are created hidden (founder decision 2026-12-05).
// End-to-end against the Firestore/Auth/Storage EMULATORS:
//   A. bulk upload, all four import presets (Shopify, eBay template, eBay
//      report, Generic), 2-row files, through the real bulk-upload.html in
//      Chromium and the real callable code, as a qa_ account; Generic again
//      as a users.isTestAccount account and as a real (control) account.
//   B. the app's Sell form write (client SDK, real rules) by a test account,
//      then the countListingCreate trigger.
//   C. every public surface, run against the emulator's data with the
//      surface's own query: web feed / search (js/app-auth.js), home first
//      paint (index.html REST query), For You (js/feed-rank.js), Meta feed,
//      TikTok catalog, sitemap (function + build script), static listing
//      pages (scripts/generate-listing-pages.mjs).
//   D. clean-up: every doc and user this run made is deleted and re-checked.
// Run: functions/test/e2e/run-hidden-e2e.sh (needs Java). Network: localhost
// plus one public photo (teeboxmarket.com/icon-512.png) for the photo links.
const path = require("path");
const fs = require("fs");
const http = require("http");
const vm = require("vm");
for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST"]) {
  if (!process.env[k]) throw new Error(k + " unset — refusing");
}
process.env.STORAGE_EMULATOR_HOST = process.env.STORAGE_EMULATOR_HOST || "http://" + process.env.FIREBASE_STORAGE_EMULATOR_HOST;
process.env.GCLOUD_PROJECT = "demo-teebox";
process.env.META_FEED_TOKEN = "h10-emulator-only";
for (const k of ["RESEND_API_KEY", "OPS_ALERT_WEBHOOK", "STRIPE_SECRET_KEY"]) delete process.env[k];
const FS_HOST = process.env.FIRESTORE_EMULATOR_HOST;
const AUTH_PORT = process.env.FIREBASE_AUTH_EMULATOR_HOST.split(":").pop();
const STORAGE_PORT = process.env.FIREBASE_STORAGE_EMULATOR_HOST.split(":").pop();
const CALLABLE_PORT = Number(process.env.CALLABLE_PORT || 5099);
const SITE_PORT = Number(process.env.SITE_PORT || 8766);
const OUT = process.env.H10_OUT || fs.mkdtempSync(path.join(require("os").tmpdir(), "hidden-e2e-"));
fs.mkdirSync(OUT, {recursive: true});

// Outbound HTTPS fence: teeboxmarket.com (public photo) and local only.
const blocked = [];
const https = require("https");
const realReq = https.request;
https.request = function(...a) {
  const o = typeof a[0] === "string" || a[0] instanceof URL ? new URL(a[0]) : (a[0] || {});
  const sni = o.servername || o.hostname || o.host || "";
  if (!/^(teeboxmarket\.com|127\.0\.0\.1|localhost)$/.test(String(sni).split(":")[0])) { blocked.push(String(sni)); throw new Error("harness: blocked " + sni); }
  return realReq.apply(this, a);
};
const realFetch = global.fetch;
global.fetch = async (u, o) => { const h = new URL(typeof u === "string" ? u : u.url).hostname;
  if (["127.0.0.1", "localhost"].includes(h)) return realFetch(u, o); blocked.push(h); throw new Error("harness: blocked " + h); };

const REPO = path.join(__dirname, "..", "..", "..");
const FN = path.join(REPO, "functions");
const fns = require(path.join(FN, "index.js"));
const admin = require(path.join(FN, "node_modules/firebase-admin"));
const db = admin.firestore();
const ta = require(path.join(FN, "lib/testAccounts.js"));
const results = [];
const check = (name, ok, detail) => { results.push({name, ok: !!ok}); console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail) : "")); };
const created = {users: [], listings: new Set()};

// ── Callable endpoint emulation: the real handlers via .run() ─────────────
const EMU_STORAGE = `http://127.0.0.1:${STORAGE_PORT}/`;
const callable = http.createServer(async (req, res) => {
  const cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "POST, OPTIONS"};
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  const name = req.url.split("/").pop().split("?")[0];
  let body = ""; for await (const c of req) body += c;
  const send = (status, obj) => { res.writeHead(status, {...cors, "Content-Type": "application/json"}); res.end(JSON.stringify(obj)); };
  try {
    const fn = fns[name];
    if (!fn || !fn.run) return send(404, {error: {status: "NOT_FOUND", message: "no " + name}});
    let authCtx;
    const tok = (req.headers.authorization || "").replace(/^Bearer /, "");
    if (tok) { const d = await admin.auth().verifyIdToken(tok); authCtx = {uid: d.uid, token: d}; }
    let data = (JSON.parse(body || "{}") || {}).data;
    // Emulator download URLs are http://127.0.0.1:<port>/...; production's are
    // https://firebasestorage.googleapis.com/... (which the server requires).
    if (name === "finishBulkListings") data = JSON.parse(JSON.stringify(data).split(EMU_STORAGE).join("https://firebasestorage.googleapis.com/"));
    const out = await fn.run({data, auth: authCtx, rawRequest: req});
    send(200, {result: out === undefined ? null : out});
  } catch (e) {
    const status = (e.httpErrorCode && e.httpErrorCode.status) || 500;
    send(status, {error: {status: (e.httpErrorCode && e.httpErrorCode.canonicalName) || "INTERNAL", message: e.message}});
  }
});

// ── Static site. bulk-upload.html's ?emu=1 hook has the default emulator
// ports written in; this run's ports are swapped in as the page is served.
const TYPES = {".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml"};
const site = http.createServer((req, res) => {
  const p = path.join(REPO, decodeURIComponent(req.url.split("?")[0]));
  if (!p.startsWith(REPO) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, {"Content-Type": TYPES[path.extname(p)] || "application/octet-stream"});
  if (p.endsWith("bulk-upload.html")) {
    return res.end(fs.readFileSync(p, "utf8").replace("127.0.0.1:9099", "127.0.0.1:" + AUTH_PORT)
        .replace('"127.0.0.1", 5099', '"127.0.0.1", ' + CALLABLE_PORT).replace('"127.0.0.1", 9199', '"127.0.0.1", ' + STORAGE_PORT));
  }
  fs.createReadStream(p).pipe(res);
});

// The 2-row files used for the presets (same rows as the 12-05 sandbox run).
const FILES = {
  "qa-shopify.csv": "Handle,Title,Body (HTML),Vendor,Type,Tags,Published,Option1 Name,Option1 Value,Variant SKU,Variant Inventory Qty,Variant Price,Image Src,Image Position,Status\n" +
    "qa-test-driver,QA TEST Titleist TSR3 Driver,<p>QA test only. <b>Do not buy.</b></p>,Titleist,Drivers,,TRUE,Title,Default Title,QA-1,1,299.00,https://teeboxmarket.com/icon-512.png?qa=s1,1,active\n" +
    "qa-test-polo,QA TEST Peter Millar Polo,QA test only,Peter Millar,Apparel,,TRUE,Size,L,QA-2,3,45.50,https://teeboxmarket.com/icon-512.png?qa=s2,1,active\n",
  "qa-ebay-template.csv": "*Action(SiteID=US|Country=US|Currency=USD|Version=1193),*Title,*ConditionID,PicURL,*StartPrice,*Quantity,*Format,C:Brand,*Description\n" +
    "Add,QA TEST Ping G430 Hybrid 4H,4000,https://teeboxmarket.com/icon-512.png?qa=e1,139.00,1,FixedPrice,Ping,QA test only\n" +
    "Add,QA TEST Odyssey White Hot Putter,5000,https://teeboxmarket.com/icon-512.png?qa=e2|https://teeboxmarket.com/icon-512.png?qa=e3,89.99,2,FixedPrice,Odyssey,QA test only\n",
  "qa-ebay-report.csv": "Item number,Title,Available quantity,Format,Current price,Condition\n" +
    "900000000001,QA TEST Callaway Apex Irons 5-PW,1,Fixed price,$549.00,Very Good\n" +
    "900000000002,QA TEST Titleist Vokey SM10 56 Wedge,2,Fixed price,$99.00,Pre-owned - Fair\n",
  "qa-generic.csv": "Item Name,Manufacturer,Asking Price,Qty,Condition,Details,Image 1,Image 2\n" +
    "QA TEST TaylorMade Stealth 3 Wood,TaylorMade,149,1,Good,QA test only,https://teeboxmarket.com/icon-512.png?qa=g1,https://teeboxmarket.com/icon-512.png?qa=g2\n" +
    "QA TEST FootJoy Golf Gloves,FootJoy,25,4,New with Tags,QA test only,https://teeboxmarket.com/icon-512.png?qa=g3,\n",
};

const CONSENTED = {sellerVerified: true, sellerAge18At: 1, sellerTermsVersion: "2026-11-17", stripeChargesEnabled: true,
  shippingFrom: {line1: "1 Test Way", city: "Austin", state: "TX", postal_code: "78701"}};
async function mkUser(uid, email, extra) {
  await admin.auth().createUser({uid, email, password: "qa-pass-123456", emailVerified: true});
  await db.doc("users/" + uid).set({...CONSENTED, displayName: uid, ...(extra || {})});
  created.users.push(uid);
  return {uid, email};
}
const listingsOf = async (uid) => (await db.collection("listings").where("sellerId", "==", uid).get()).docs.map((d) => ({id: d.id, ...d.data()}));
// What production does right after any create: the onCreate trigger.
async function runCreateTrigger(id) {
  const snap = await db.doc("listings/" + id).get();
  await fns.countListingCreate.run({data: snap, params: {listingId: id}});
}

async function uploadPreset(ctx, who, file, presetId) {
  const page = await ctx.newPage();
  await page.setViewportSize({width: 1280, height: 900});
  page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
  await page.goto(`http://127.0.0.1:${SITE_PORT}/bulk-upload.html?emu=1`);
  await page.evaluate(([e]) => window.__emuSignIn(e, "qa-pass-123456"), [who.email]);
  await page.waitForSelector("#app:not(.hidden)");
  if (presetId) await page.selectOption("#preset", presetId);
  fs.writeFileSync(path.join(OUT, file), FILES[file]);
  await page.setInputFiles("#csvInput", path.join(OUT, file));
  // Generic: the column mapper (suggested mapping) appears the first time.
  await page.waitForFunction(() => !document.getElementById("mapCard").classList.contains("hidden") ||
    /ready/.test(document.getElementById("summary").textContent) || /bad/.test(document.getElementById("pickMsg").className + document.getElementById("pickMsg").innerHTML), null, {timeout: 30000});
  if (await page.isVisible("#mapCard")) {
    const mapping = await page.$$eval("#mapGrid select", (ss) => Object.fromEntries(ss.map((s) => [s.dataset.key, s.value])));
    check(`${file}: generic mapper suggested title/brand/price/quantity/condition/photos`, mapping.title === "Item Name" &&
      mapping.price === "Asking Price" && !!mapping.brand && !!mapping.quantity && !!mapping.condition, mapping);
    await page.click("#mapApply");
  }
  await page.waitForFunction(() => /ready/.test(document.getElementById("summary").textContent), null, {timeout: 30000});
  // Fill what the file doesn't carry, the way a seller does with the fill bar:
  // one row at a time (detail fields depend on the row's category).
  const needsOf = () => page.$$eval("#preview tr", (trs) => trs.slice(1).map((tr) => {
    const w = [...tr.querySelectorAll("td.chk span")].map((s) => s.textContent);
    const n = w.find((x) => x.startsWith("Needs info: "));
    return {need: n ? n.slice(12).split(", ") : [], guessed: w.some((x) => /Confirm the suggested category/.test(x))};
  }));
  const settle = () => page.waitForFunction(() => !/Checking/.test(document.getElementById("summary").textContent), null, {timeout: 30000});
  const textValue = (label) => /loft/.test(label) ? "10.5" : /length/.test(label) ? "34" : /weight/.test(label) ? "60" :
    /quantity/.test(label) ? "1" : /brand/.test(label) ? "QA Brand" : "QA";
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    const rowsNow = await needsOf();
    for (let r = 0; r < rowsNow.length; r++) {
      for (const label of (await needsOf())[r].need) {
        if (label === "photos") continue;
        await page.$$eval("#preview tr td.sel input", (bs) => bs.forEach((b) => { if (b.checked) b.click(); }));
        await page.click(`#preview tr:nth-child(${r + 2}) td.sel input`);
        const opt = await page.$$eval("#fillField option", (os, l) => (os.find((o) => o.textContent.trim().toLowerCase() === l) ||
          os.find((o) => o.textContent.trim().toLowerCase().startsWith(l)) || {}).value || "", label);
        if (!opt) continue;
        await page.selectOption("#fillField", opt);
        if (await page.$("select#fillVal")) {
          const v = await page.$$eval("select#fillVal option", (os) => (os.find((o) => o.value) || {}).value);
          await page.selectOption("#fillVal", v);
        } else await page.fill("#fillVal", textValue(label));
        await page.click("#fillBtn");
        await settle();
        changed = true;
      }
    }
    if ((await needsOf()).some((x) => x.guessed)) {
      if (!(await page.isChecked("#selAll"))) await page.click("#selAll");
      await page.click("#confirmCat");
      await settle();
      changed = true;
    }
    if (!changed) break;
  }
  const summary = await page.textContent("#summary");
  const previewText = await page.textContent("#preview");
  await page.screenshot({path: path.join(OUT, `${who.uid}-${file}-preview.png`), fullPage: true});
  let done = "";
  if (!(await page.isDisabled("#goBtn"))) {
    await page.click("#goBtn");
    await page.waitForSelector("#doneRow:not(.hidden)", {timeout: 120000});
    done = await page.textContent("#doneMsg");
    await page.screenshot({path: path.join(OUT, `${who.uid}-${file}-done.png`), fullPage: true});
  }
  await page.close();
  return {summary, previewText, done};
}

(async () => {
  await new Promise((r) => callable.listen(CALLABLE_PORT, "127.0.0.1", r));
  await new Promise((r) => site.listen(SITE_PORT, "127.0.0.1", r));
  const {chromium} = require(path.join(REPO, "node_modules/playwright"));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({bypassCSP: true});
  await ctx.route(/cloudfunctions\.net|\.run\.app|facebook\.|tiktok\.|posthog|google-analytics|googletagmanager/, (r) => r.abort()); // a test never reaches a live function or a pixel

  const qa = await mkUser("qa_h10_seller", "qa-h10-seller@example.test");
  const flagged = await mkUser("h10flaggedSeller", "h10-flagged@example.test", {isTestAccount: true});
  const real = await mkUser("h10realSeller", "h10-real@example.test");

  // ── A. Bulk upload: four presets as the qa_ account ────────────────────
  const runs = {};
  runs.shopify = await uploadPreset(ctx, qa, "qa-shopify.csv");
  runs.ebayTemplate = await uploadPreset(ctx, qa, "qa-ebay-template.csv");
  runs.ebayReport = await uploadPreset(ctx, qa, "qa-ebay-report.csv");
  runs.generic = await uploadPreset(ctx, qa, "qa-generic.csv", "generic");
  for (const [k, v] of Object.entries(runs)) console.log(`  ${k}: summary="${v.summary}" done="${v.done}"`);
  let qaL = await listingsOf(qa.uid);
  qaL.forEach((l) => created.listings.add(l.id));
  for (const l of qaL) await runCreateTrigger(l.id);
  qaL = await listingsOf(qa.uid);
  const t = (s) => qaL.find((l) => l.title.startsWith(s)) || {};
  check("A1 qa_ account: 6 listings created (Shopify 2, eBay template 2, Generic 2); eBay report 0 (no photos in that report)",
      qaL.length === 6 && /Needs info: photos/.test(runs.ebayReport.previewText), qaL.map((l) => l.title));
  check("A2 every qa_ listing is hidden/test_account + isTestListing, and stays so after the create trigger",
      qaL.length > 0 && qaL.every((l) => l.status === "hidden" && l.hiddenReason === "test_account" && l.isTestListing === true && l.source === "csv"),
      qaL.map((l) => [l.title.slice(8, 30), l.status, l.hiddenReason]));
  const sd = t("QA TEST Titleist TSR3 Driver"); const sp = t("QA TEST Peter Millar Polo");
  check("A3 Shopify mapped: vendor->brand, price, qty, HTML body->text, image link fetched",
      sd.brand === "Titleist" && sd.ask === 299 && sd.quantity === 1 && /QA test only\. ?Do not buy\./.test(sd.desc || "") && sd.photos.length === 1 &&
      sp.brand === "Peter Millar" && sp.ask === 45.5 && sp.quantity === 3 && sp.photos.length === 1,
      {driver: [sd.brand, sd.ask, sd.quantity, sd.desc, sd.cat, sd.condition, (sd.photos || []).length], polo: [sp.brand, sp.ask, sp.quantity, sp.cat, sp.condition]});
  const eh = t("QA TEST Ping G430 Hybrid 4H"); const ep = t("QA TEST Odyssey White Hot Putter");
  check("A4 eBay template mapped: C:Brand, StartPrice, Quantity, ConditionID, PicURL (2 links on the putter)",
      eh.brand === "Ping" && eh.ask === 139 && eh.quantity === 1 && !!eh.condition && eh.photos.length === 1 &&
      ep.brand === "Odyssey" && ep.ask === 89.99 && ep.quantity === 2 && ep.photos.length === 2,
      {hybrid: [eh.brand, eh.ask, eh.quantity, eh.condition, eh.cat, eh.specCategory], putter: [ep.brand, ep.ask, ep.quantity, ep.condition, ep.cat, (ep.photos || []).length]});
  check("A5 eBay report mapped in the preview (titles, 549.00 / 99.00, condition) and nothing listed without photos",
      /Callaway Apex Irons/.test(runs.ebayReport.previewText) && /549\.00/.test(runs.ebayReport.previewText) && /99\.00/.test(runs.ebayReport.previewText) && /Very Good/.test(runs.ebayReport.previewText) &&
      !qaL.some((l) => /Callaway|Vokey/.test(l.title)), runs.ebayReport.previewText.slice(0, 400));
  const g3 = t("QA TEST TaylorMade Stealth 3 Wood"); const gg = t("QA TEST FootJoy Golf Gloves");
  check("A6 Generic mapped: Manufacturer->brand, Asking Price, Qty, Condition, Image 1/2",
      g3.brand === "TaylorMade" && g3.ask === 149 && g3.quantity === 1 && g3.condition === "Good" && g3.photos.length === 2 &&
      gg.brand === "FootJoy" && gg.ask === 25 && gg.quantity === 4 && gg.condition === "New with Tags" && gg.photos.length === 1,
      {wood: [g3.brand, g3.ask, g3.quantity, g3.condition, (g3.photos || []).length], gloves: [gg.brand, gg.ask, gg.quantity, gg.condition, (gg.photos || []).length]});

  // Same Generic file: a users.isTestAccount seller (not a qa_ uid), and a real seller (control).
  const ctx2 = await browser.newContext({bypassCSP: true});
  await ctx2.route(/cloudfunctions\.net|\.run\.app|facebook\.|tiktok\.|posthog|google-analytics|googletagmanager/, (r) => r.abort()); // a test never reaches a live function or a pixel
  await uploadPreset(ctx2, flagged, "qa-generic.csv", "generic");
  const ctx3 = await browser.newContext({bypassCSP: true});
  await ctx3.route(/cloudfunctions\.net|\.run\.app|facebook\.|tiktok\.|posthog|google-analytics|googletagmanager/, (r) => r.abort()); // a test never reaches a live function or a pixel
  await uploadPreset(ctx3, real, "qa-generic.csv", "generic");
  for (const u of [flagged, real]) for (const l of await listingsOf(u.uid)) { created.listings.add(l.id); await runCreateTrigger(l.id); }
  const flL = await listingsOf(flagged.uid); const reL = await listingsOf(real.uid);
  check("A7 isTestAccount seller (no qa_ prefix): 2 created, both hidden/test_account",
      flL.length === 2 && flL.every((l) => l.status === "hidden" && l.hiddenReason === "test_account" && l.isTestListing === true), flL.map((l) => l.status));
  check("A8 control: a real seller's same 2 rows are active (nothing else changed)",
      reL.length === 2 && reL.every((l) => l.status === "active" && !("hiddenReason" in l) && !("isTestListing" in l)), reL.map((l) => l.status));

  // ── B. The Sell form's own write (client SDK, real rules) by a test account ──
  const page = await ctx2.newPage();
  await page.goto(`http://127.0.0.1:${SITE_PORT}/bulk-upload.html?emu=1`);
  await page.evaluate(([e]) => window.__emuSignIn(e, "qa-pass-123456"), [flagged.email]);
  await page.waitForSelector("#app:not(.hidden)");
  const S = require(path.join(FN, "lib/listingSchema.js"));
  const v = S.validateListingInput({title: "QA TEST Sell form glove", brand: "FootJoy", category: "apparel", condition: "Good",
    price: "20", specs: {apparelType: "Polo", size: "M"}, photoCount: 1});
  const base = S.buildListingDoc(v.value, {uid: flagged.uid, source: "csv", FieldValue: {serverTimestamp: () => null},
    Timestamp: {fromMillis: (ms) => ms}, nowMs: Date.now()});
  delete base.source; delete base.createdAt;
  const sellId = "h10SellForm" + Date.now();
  created.listings.add(sellId);
  const clientWrite = await page.evaluate(async ([fsHost, id, doc]) => {
    const {getApp} = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-app.js");
    const F = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-firestore.js");
    const fdb = F.getFirestore(getApp());
    const [h, p] = fsHost.split(":"); F.connectFirestoreEmulator(fdb, h, Number(p));
    const ref = F.doc(fdb, "listings", id);
    const out = {};
    try {
      await F.setDoc(ref, {...doc, createdAt: F.serverTimestamp(), expiresAt: F.Timestamp.fromMillis(doc.expiresAt)});
      out.create = "ok";
    } catch (e) { out.create = e.code || e.message; }
    window.__h10 = {F, ref};
    return out;
  }, [FS_HOST, sellId, base]);
  const before = (await db.doc("listings/" + sellId).get()).data() || {};
  await runCreateTrigger(sellId);
  const after = (await db.doc("listings/" + sellId).get()).data() || {};
  check("B1 Sell form create by a test account is accepted by the rules as status active (the app writes active)",
      clientWrite.create === "ok" && before.status === "active", {client: clientWrite.create, before: before.status});
  check("B2 the create trigger hides it at once: hidden/test_account + isTestListing", after.status === "hidden" &&
      after.hiddenReason === "test_account" && after.isTestListing === true, {status: after.status, reason: after.hiddenReason});
  const reTrig = await (async () => { await runCreateTrigger(sellId); return (await db.doc("listings/" + sellId).get()).data(); })();
  check("B3 trigger again: still hidden (the payouts promotion / ship-from hold never publish it)", reTrig.status === "hidden" && reTrig.hiddenReason === "test_account");
  const clientAfter = await page.evaluate(async () => {
    const {F, ref} = window.__h10; const out = {};
    try { await F.updateDoc(ref, {status: "active", updatedAt: F.serverTimestamp()}); out.unhide = "ok"; } catch (e) { out.unhide = e.code; }
    try {
      await F.updateDoc(ref, {photos: ["https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/x.jpg?alt=media"], updatedAt: F.serverTimestamp()});
      out.photos = "ok";
    } catch (e) { out.photos = e.code; }
    return out;
  });
  check("B4 the seller cannot un-hide it from the client (rules deny the status change)", clientAfter.unhide === "permission-denied", clientAfter);
  console.log("  NOTE B5 (rules gap, not a leak): the Sell form's post-create photo patch on a hidden/test_account listing is",
      clientAfter.photos, "- a test account's Sell-form listing keeps no photos unless the rules allow that patch (see report)");
  await page.close();

  // A real-seller listing hidden for a test account but NOT flagged isTestListing:
  // proves each surface drops a hidden listing by its status alone.
  const statusOnlyId = "h10StatusOnly" + Date.now();
  if (!reL.length) throw new Error("control listings missing; surfaces can't be compared");
  const {id: _realId, ...any} = reL[0];
  await db.doc("listings/" + statusOnlyId).set({...any, title: "H10 status-only hidden", status: "hidden", hiddenReason: "test_account"});
  created.listings.add(statusOnlyId);
  const hiddenIds = new Set([...qaL, ...flL].map((l) => l.id).concat([sellId, statusOnlyId]));
  const realIds = new Set(reL.map((l) => l.id));
  const verdict = (name, ids, how) => {
    const leaked = [...ids].filter((id) => hiddenIds.has(id));
    const shown = [...realIds].filter((id) => ids.has(id));
    check(`${name}: 0 of ${hiddenIds.size} hidden listings; real control listings present ${shown.length}/${realIds.size}`,
        leaked.length === 0 && shown.length === realIds.size, {leaked, how});
  };

  // ── C. Surfaces ─────────────────────────────────────────────────────────
  const authSrc = fs.readFileSync(path.join(REPO, "js/app-auth.js"), "utf8");
  const tm = authSrc.match(/window\.__tbIsTestListing = (\(p\) =>[\s\S]*?\);)\n/);
  const sm = authSrc.match(/\.filter\(p => p\.status !== 'expired'[^\n]*'hidden'\)/);
  const box = {window: {}}; vm.runInNewContext(`window.__tbIsTestListing = ${tm[1]}`, box);
  const statusOk = new Function("list", "return list" + sm[0] + ";"); // eslint-disable-line no-new-func
  const feedSnap = await db.collection("listings").orderBy("createdAt", "desc").limit(200).get();
  const products = statusOk(feedSnap.docs.map((d) => ({id: d.id, name: d.data().title, ...d.data()})))
      .filter((p) => !box.window.__tbIsTestListing(p)).filter((p) => Array.isArray(p.photos) && p.photos.length > 0);
  verdict("C1 SEARCH + HOME feed + categories (window.PRODUCTS, js/app-auth.js query+filters)", new Set(products.map((p) => p.id)), "orderBy createdAt desc limit 200 + app-auth filters");
  const statusOnlyRaw = new Set(statusOk(feedSnap.docs.map((d) => ({id: d.id, ...d.data()}))).map((p) => p.id));
  check("C1b status filter ALONE (no test flag check) already drops every hidden listing", [...hiddenIds].every((id) => !statusOnlyRaw.has(id)));

  const html = fs.readFileSync(path.join(REPO, "index.html"), "utf8");
  const fieldsStmt = html.match(/var fields = \['title', 'brand', 'ask'[^\n]*\n[^\n]*\];/)[0];
  const bodyStmt = html.match(/var body = JSON\.stringify\(\{structuredQuery: \{from: \[\{collectionId: 'listings'\}\],[\s\S]*?limit: 300\}\}\);/)[0];
  const ebox = {}; vm.runInNewContext(fieldsStmt + "\n" + bodyStmt + "\nthis.body = body;", ebox);
  const rq = await realFetch(`http://${FS_HOST}/v1/projects/demo-teebox/databases/(default)/documents:runQuery`,
      {method: "POST", headers: {"Content-Type": "application/json", "Authorization": "Bearer owner"}, body: ebox.body});
  const rows = await rq.json();
  const early = new Set(rows.filter((r) => r.document).map((r) => r.document.name.split("/").pop()));
  verdict("C2 HOME first paint (index.html early REST query, run as-is)", early, "status == active");

  const R = require(path.join(REPO, "js/feed-rank.js"));
  const cbox = {window: {}}; vm.runInNewContext(fs.readFileSync(path.join(REPO, "js/feed-rank-config.js"), "utf8"), cbox);
  const allDocs = feedSnap.docs.map((d) => ({id: d.id, ...d.data()}));
  const ranked = R.rank(allDocs, {now: Date.now(), seed: "h10", cfg: cbox.window.TB_FEED_CONFIG, catalog: allDocs});
  verdict("C3 HOME For You (feed-rank.js over the raw catalog, no other filter)", new Set(ranked.list.map((p) => p.id)), "isEligible");

  const resOf = () => { const r = {code: 0, headers: {}, body: ""}; return Object.assign(r, {
    status(c) { r.code = c; return r; }, set(k, v) { r.headers[k] = v; return r; }, setHeader(k, v) { r.headers[k] = v; },
    getHeader(k) { return r.headers[k]; }, type() { return r; }, on() { return r; }, once() { return r; }, end(b) { if (b) r.body = String(b); return r; },
    send(b) { r.body = String(b); return r; }}); };
  const reqOf = (p, q) => ({method: "GET", path: p, url: p, query: q || {}, headers: {}, get: () => ""});
  const meta = resOf(); await fns.metaFeed(reqOf("/", {token: "h10-emulator-only"}), meta);
  const idsIn = (body) => new Set([...hiddenIds, ...realIds].filter((id) => body.includes(id)));
  verdict("C4 META catalog feed (metaFeed handler, emulator data)", idsIn(meta.body), `HTTP ${meta.code}, ${meta.headers["X-TeeBox-Feed-Rows"]} rows`);
  const tk = resOf(); await fns.tiktokCatalog(reqOf("/feeds/tiktok.csv"), tk);
  verdict("C5 TIKTOK catalog (tiktokCatalog handler, emulator data)", idsIn(tk.body), `HTTP ${tk.code}, ${tk.headers["X-TeeBox-Feed-Rows"]} rows`);
  console.log("  NOTE: there is no Google Merchant feed function on main; Google reads the sitemap + static pages (C6, C7).");

  await fns.regenerateSitemap.run({});
  const smx = ((await db.doc("sitemap/latest").get()).data() || {}).xml || "";
  verdict("C6 SITEMAP (regenerateSitemap -> sitemap/latest, served by serveSitemap)", new Set([...smx.matchAll(/listing=([A-Za-z0-9_-]+)/g)].map((m) => m[1])), "status == active");

  const G = await import(path.join(REPO, "scripts/generate-listing-pages.mjs"));
  const gq = await realFetch(`http://${FS_HOST}/v1/projects/demo-teebox/databases/(default)/documents:runQuery`,
      {method: "POST", headers: {"Content-Type": "application/json", "Authorization": "Bearer owner"}, body: JSON.stringify(G.LISTINGS_QUERY)});
  const gAll = G.parseRows(await gq.json());
  const uids = await ta.loadTestUids({db, auth: admin.auth()});
  const gPub = G.publicListings(gAll, (l) => ta.isTestListingDoc(l, l.id) || (l.sellerId && uids.has(l.sellerId)));
  verdict("C7 STATIC listing pages (generate-listing-pages query + filters)", new Set(gPub.map((l) => l.id)), "status IN active,pending,sold");
  const gNoTest = G.publicListings(gAll, () => false);
  check("C7b static pages with the QA filter switched OFF still give no hidden listing a page", gNoTest.every((l) => !hiddenIds.has(l.id)));
  const prev = process.cwd(); process.chdir(REPO);
  const buildXml = G.buildSitemap(gPub); process.chdir(prev);
  verdict("C8 build-time sitemap.xml (generate-listing-pages buildSitemap)", new Set([...buildXml.matchAll(/\/listing\/([A-Za-z0-9_-]+)\//g)].map((m) => m[1])), "active only");

  // ── D. Clean up everything this run made ────────────────────────────────
  for (const id of created.listings) {
    await db.recursiveDelete(db.doc("listings/" + id));
    await db.doc("listingApiOrigin/" + id).delete().catch(() => {});
    await db.doc("bulkPendingPhotos/" + id).delete().catch(() => {});
  }
  for (const uid of created.users) {
    await db.recursiveDelete(db.doc("users/" + uid));
    await admin.auth().deleteUser(uid).catch(() => {});
    for (const c of ["bulkUploads"]) {
      const s = await db.collection(c).where("uid", "==", uid).get().catch(() => ({docs: []}));
      for (const d of s.docs) await db.recursiveDelete(d.ref);
    }
  }
  const [bucket] = [admin.storage().bucket("teebox-market.firebasestorage.app")];
  for (const uid of created.users) await bucket.deleteFiles({prefix: `listings/${uid}/`}).catch(() => {});
  await db.doc("sitemap/latest").delete();
  const leftL = (await Promise.all(created.users.map((u) => listingsOf(u)))).flat().length + (await db.doc("listings/" + statusOnlyId).get()).exists;
  const leftU = (await Promise.all(created.users.map((u) => admin.auth().getUser(u).then(() => 1, () => 0)))).reduce((a, b) => a + b, 0);
  check("D1 clean-up: 0 listings and 0 users left from this run", leftL === 0 && leftU === 0, {listings: leftL, users: leftU});
  fs.writeFileSync(path.join(OUT, "ids.json"), JSON.stringify({users: created.users, listings: [...created.listings]}, null, 1));

  await browser.close();
  callable.close(); site.close();
  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({passed: results.length - failed.length, failed: failed.length, blocked: [...new Set(blocked)], artifacts: OUT}));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR", e && e.stack || e); process.exit(2); });

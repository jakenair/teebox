// End-to-end test of the CSV bulk upload: the real bulk-upload.html in Chromium,
// the real callable code (functions/bulkListings.js + requestSellerVerification),
// Firestore/Auth/Storage EMULATORS. Network fenced to localhost + teeboxmarket.com
// (one public photo link is fetched for real through lib/photoFetch).
// Run: functions/test/e2e/run-bulk-e2e.sh (needs Java).
// Screenshots/fixtures go to a temp dir (printed at the end).
const path = require("path");
const fs = require("fs");
const http = require("http");
const crypto = require("crypto");
for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST"]) if (!process.env[k]) throw new Error(k + " unset — refusing");
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || "127.0.0.1:9199";
process.env.STORAGE_EMULATOR_HOST = process.env.STORAGE_EMULATOR_HOST || "http://127.0.0.1:9199";
process.env.GCLOUD_PROJECT = "demo-teebox";
process.env.ADMIN_ALLOWLIST = "qa-admin@example.test";
for (const k of ["RESEND_API_KEY", "OPS_ALERT_WEBHOOK", "STRIPE_SECRET_KEY"]) delete process.env[k];

const REPO = path.join(__dirname, "..", "..", "..");
const SP = fs.mkdtempSync(path.join(require("os").tmpdir(), "bulk-e2e-"));
const FN = path.join(REPO, "functions");

// Fence outbound HTTPS: only teeboxmarket.com (the public photo-link test) and local.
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

const fns = require(path.join(FN, "index.js"));
const admin = require(path.join(FN, "node_modules/firebase-admin"));
const db = admin.firestore();
const results = [];
const check = (name, ok, detail) => { results.push({name, ok: !!ok}); console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail) : "")); };

// ── Callable endpoint emulation: real handlers via .run() ─────────────────
const EMU_STORAGE = "http://127.0.0.1:9199/";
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
    // Harness shim: the Storage EMULATOR's download URLs are http://127.0.0.1:9199/...;
    // production ones are https://firebasestorage.googleapis.com/... (which the
    // server requires). Map one to the other for finishBulkListings only.
    if (name === "finishBulkListings") data = JSON.parse(JSON.stringify(data).split(EMU_STORAGE).join("https://firebasestorage.googleapis.com/"));
    const out = await fn.run({data, auth: authCtx, rawRequest: req});
    send(200, {result: out === undefined ? null : out});
  } catch (e) {
    const status = (e.httpErrorCode && e.httpErrorCode.status) || 500;
    send(status, {error: {status: (e.httpErrorCode && e.httpErrorCode.canonicalName) || "INTERNAL", message: e.message}});
  }
});

// ── Static server for the site ─────────────────────────────────────────────
const TYPES = {".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml"};
const site = http.createServer((req, res) => {
  const p = path.join(REPO, decodeURIComponent(req.url.split("?")[0]));
  if (!p.startsWith(REPO) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, {"Content-Type": TYPES[path.extname(p)] || "application/octet-stream"}); fs.createReadStream(p).pipe(res);
});

// A seller who confirmed 18+ and the Seller Terms themselves (da7967e) and
// finished payouts (r422), so listings publish.
const CONSENTED = {sellerVerified: true, sellerAge18At: 1, sellerTermsVersion: "2026-11-17", stripeChargesEnabled: true};
async function mkUser(label, extra) {
  const email = `qa-${label}-${Date.now()}@example.test`;
  const u = await admin.auth().createUser({email, password: "qa-pass-123456", emailVerified: true});
  if (extra) await db.doc("users/" + u.uid).set(extra);
  return {uid: u.uid, email};
}
const listingsOf = async (uid) => (await db.collection("listings").where("sellerId", "==", uid).get()).docs.map((d) => ({id: d.id, ...d.data()}));

(async () => {
  await new Promise((r) => callable.listen(5099, "127.0.0.1", r));
  await new Promise((r) => site.listen(8766, "127.0.0.1", r));
  const sharp = require(path.join(FN, "node_modules/sharp"));
  const {zipSync} = require(path.join(REPO, "assets/vendor/fflate-0.8.2.min.js"));
  const jpg = (c) => sharp({create: {width: 900, height: 700, channels: 3, background: c}}).jpeg().toBuffer();
  const files = {};
  for (const n of ["qi10-1.jpg", "qi10-2.jpg", "qi10-3.jpg", "np-1.jpg", "np-2.jpg", "np-3.jpg", "np-4.jpg", "rf-1.jpg", "big-1.jpg", "big-2.jpg"]) {
    files["photos/" + n] = new Uint8Array(await jpg({r: 40 + n.length * 9, g: 90, b: 60}));
  }
  fs.writeFileSync(path.join(SP, "photos.zip"), Buffer.from(zipSync(files)));
  const L = "https://teeboxmarket.com/assets/logos/royal-troon.png";
  const csv = [
    "title,brand,category,browse_category,condition,price,quantity,description,photo_urls,photo_files,spec_model,spec_loft,spec_flex,spec_dexterity,spec_length,spec_headStyle,spec_apparelType,spec_size,spec_itemType",
    "TaylorMade Qi10 Driver 10.5 Stiff,TaylorMade,driver,,like new,289,1,Light crown wear.,,qi10-1.jpg|qi10-2.jpg|qi10-3.jpg,Qi10,10.5,S,RH,,,,,",
    "Scotty Cameron Newport 2 34in,Scotty Cameron,putter,,Very Good,325,,,,np-1.jpg|np-2.jpg|np-3.jpg|np-4.jpg,Newport 2,,,RH,34,blade,,,",
    `Peter Millar Crown Polo L,Peter Millar,apparel,,New with Tags,45,3,"Navy, never worn.",${L},,,,,,,,Polo,L,`,
    "Cheap Balls,Titleist,balls,,Good,3,,,,rf-1.jpg,Pro V1,,,,,,,,",
    "Ping G430 Driver,Ping,driver,,Good,250,,,,rf-1.jpg,,,S,RH,,,,,",
    "Mizuno Pro 245 Irons 4-PW,Mizuno,iron-set,,Very Good,900,,,,big-1.jpg|big-2.jpg,Pro 245,,S,RH,,,,,",
    "Bushnell Rangefinder,Bushnell,other,accessories,Like New,180,,,,rf-1.jpg,,,,,,,,,",
    "Bad link polo,FootJoy,apparel,,Good,30,,,http://127.0.0.1/x.jpg,,,,,,,,Polo,M,",
    "Missing photo file,Callaway,accessories,,Good,20,,,,nope.jpg,,,,,,,,,Towel",
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(SP, "inventory.csv"), csv);

  const {chromium} = require(path.join(REPO, "node_modules/playwright"));
  const browser0 = await chromium.launch();
  // Test only: the page's CSP (correctly) doesn't allow the local emulator ports.
  const ctx = await browser0.newContext({bypassCSP: true});
  await ctx.route(/cloudfunctions\.net|\.run\.app|facebook\.|tiktok\.|posthog|google-analytics|googletagmanager/, (r) => r.abort()); // a test never reaches a live function or a pixel
  const browser = {newPage: (o) => ctx.newPage(o), close: () => browser0.close()};

  // ── Scenario 1: first-time seller, full upload ───────────────────────────
  // r422 list-first: a payment-ready seller publishes; see 1p for one who isn't.
  const s1 = await mkUser("bulk1", {stripeChargesEnabled: true});
  const page = await browser.newPage();
  await page.setViewportSize({width: 1200, height: 900});
  page.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("PAGE CONSOLE", m.text().slice(0, 300)); });
  await page.goto("http://127.0.0.1:8766/bulk-upload.html?emu=1");
  await page.evaluate(([e]) => window.__emuSignIn(e, "qa-pass-123456"), [s1.email]);
  await page.waitForSelector("#app:not(.hidden)");
  await page.waitForFunction(() => document.querySelectorAll("#guide tr").length > 5);
  await page.setInputFiles("#photoInput", path.join(SP, "photos.zip"));
  await page.setInputFiles("#csvInput", path.join(SP, "inventory.csv"));
  await page.waitForSelector("#termsBox:not(.hidden)", {timeout: 20000}).catch(async (e) => {
    console.log("PAGE STATE", JSON.stringify(await page.evaluate(() => ({pick: document.getElementById("pickMsg").textContent, summary: document.getElementById("summary").textContent.slice(0, 200)}))));
    throw e;
  });
  await page.waitForFunction(() => document.querySelectorAll("#sellerTerms h4").length >= 5, null, {timeout: 20000});
  check("1a first-time seller sees the Sell form's Seller Terms (same text)", true,
      await page.$$eval("#sellerTerms h4", (h) => h.slice(0, 2).map((x) => x.textContent)));
  await page.click("#agreeBtn");
  check("1b can't agree without both boxes", /18 or older/.test(await page.textContent("#termsMsg")));
  await page.check("#age18"); await page.check("#terms"); await page.click("#agreeBtn");
  await page.waitForFunction(() => /ready/.test(document.querySelector("#summary").textContent), null, {timeout: 30000});
  await page.screenshot({path: path.join(SP, "e2e-preview.png"), fullPage: true});
  const summary = await page.textContent("#summary");
  check("1c preview: 5 ready, 4 need fixing", /5 ready/.test(summary) && /4 need fixing/.test(summary), summary);
  const cells = await page.$$eval("#preview tr", (trs) => trs.slice(1).map((tr) => tr.lastChild.textContent));
  check("1d per-row errors are specific", /Minimum listing price is \$5/.test(cells[3]) && /Model is required/.test(cells[4]) &&
    /Set from is required/.test(cells[5]) && /not found in your photos: nope\.jpg/.test(cells[8]), cells);
  const sellerDoc = (await db.doc("users/" + s1.uid).get()).data() || {};
  check("1e agreement recorded server-side (requestSellerVerification)", sellerDoc.sellerVerified === true && !!sellerDoc.sellerAge18At);
  await page.click("#goBtn");
  await page.waitForSelector("#doneRow:not(.hidden)", {timeout: 120000});
  await page.screenshot({path: path.join(SP, "e2e-results.png"), fullPage: true});
  const done = await page.textContent("#doneMsg");
  const ls = await listingsOf(s1.uid);
  const by = (t) => ls.find((l) => l.title.startsWith(t));
  check("1f 5 listings created, source csv, nothing for the 4 bad rows", ls.length === 5 && ls.every((l) => l.source === "csv"), ls.map((l) => l.title));
  check("1g driver: live with its 3 zip photos, specs normalised", by("TaylorMade").status === "active" && by("TaylorMade").photos.length === 3 &&
    by("TaylorMade").specs.loft === "10.5°" && by("TaylorMade").condition === "Like New", by("TaylorMade").specs);
  check("1h $325 putter: live with 4 photos, verification flag set", by("Scotty").status === "active" && by("Scotty").photos.length === 4 &&
    by("Scotty").requiresAuth === true && by("Scotty").authReviewState === "pending");
  check("1i public photo LINK fetched through the SSRF-guarded fetcher and attached", by("Peter Millar").status === "active" &&
    by("Peter Millar").photos.length === 1 && /firebasestorage\.googleapis\.com/.test(by("Peter Millar").photos[0]) && by("Peter Millar").quantity === 3);
  check("1j 'other' item uses its browse category", by("Bushnell").cat === "accessories" && by("Bushnell").status === "active");
  check("1k http:// link refused, listing not left live without a photo", by("Bad link").status === "hidden" && by("Bad link").hiddenReason === "needs-a-photo" ||
    (by("Bad link").status === "hidden" && by("Bad link").hiddenReason === "photos_missing"), {status: by("Bad link").status, reason: by("Bad link").hiddenReason});
  const resultsText = await page.textContent("#preview");
  check("1l results show the refused link and links to the live listings", /must start with https/.test(resultsText) && /View listing/.test(resultsText));
  check("1m done message counts", /4 listed and live/.test(done) && /1 created but not live/.test(done), done);
  const rl = (await db.doc(`users/${s1.uid}/rateLimits/bulkListingCreate`).get()).data() || {};
  const appRl = await db.doc(`users/${s1.uid}/rateLimits/listingCreate`).get();
  check("1n bulk quota counted (5 of 25); the Sell form's 10/day counter untouched", rl.count === 5 && rl.cap === 25 && !appRl.exists, {bulk: rl.count});

  // Same file again: rows already listed are skipped (no duplicates).
  const page1b = await browser.newPage();
  await page1b.goto("http://127.0.0.1:8766/bulk-upload.html?emu=1");
  await page1b.evaluate(([e]) => window.__emuSignIn(e, "qa-pass-123456"), [s1.email]);
  await page1b.waitForSelector("#app:not(.hidden)");
  await page1b.setInputFiles("#photoInput", path.join(SP, "photos.zip"));
  await page1b.setInputFiles("#csvInput", path.join(SP, "inventory.csv"));
  await page1b.waitForFunction(() => /ready/.test(document.querySelector("#summary").textContent), null, {timeout: 30000});
  await page1b.click("#goBtn");
  await page1b.waitForSelector("#doneRow:not(.hidden)", {timeout: 120000});
  check("1o re-uploading the same file creates no duplicates", (await listingsOf(s1.uid)).length === 5);

  // ── Scenario 1x: an Excel (.xlsx) file goes through the same checks as CSV ──
  {
    const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const col = (j) => String.fromCharCode(65 + j);
    const head = ["title", "brand", "category", "condition", "price", "quantity", "photo_urls", "spec_apparelType", "spec_size", "spec_model", "spec_ballCount"];
    const strings = []; const si = (v) => { let i = strings.indexOf(v); if (i < 0) i = strings.push(v) - 1; return i; };
    // Shared strings, a number Excel stores imprecisely, an inline string, and a blank row.
    const cell = (r, j, v) => v === "" ? "" : typeof v === "number" ? `<c r="${col(j)}${r}"><v>${v === 44.99 ? "44.990000000000002" : v}</v></c>` :
      v && v.inline ? `<c r="${col(j)}${r}" t="inlineStr"><is><t>${esc(v.inline)}</t></is></c>` : `<c r="${col(j)}${r}" t="s"><v>${si(v)}</v></c>`;
    const data = [head,
      ["Excel Polo & Co <L>", "Peter Millar", "apparel", {inline: "New with Tags"}, 44.99, 2, L, "Polo", "L", "", ""],
      [],
      ["Excel cheap balls", "Titleist", "balls", "Good", 3, "", L, "", "", "Pro V1", 12]];
    const rowsXml = data.map((cells, i) => cells.length ? `<row r="${i + 1}">${cells.map((v, j) => cell(i + 1, j, v)).join("")}</row>` : "").join("");
    const enc = (t) => new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + t);
    const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    fs.writeFileSync(path.join(SP, "inventory.xlsx"), Buffer.from(zipSync({
      "[Content_Types].xml": enc('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
      "xl/workbook.xml": enc(`<workbook xmlns="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Inventory" sheetId="1" r:id="rId7"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": enc('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId7" Type="x" Target="worksheets/inv.xml"/></Relationships>'),
      "xl/worksheets/inv.xml": enc(`<worksheet xmlns="${NS}"><sheetData>${rowsXml}</sheetData></worksheet>`),
      "xl/sharedStrings.xml": enc(`<sst xmlns="${NS}">${strings.map((x) => `<si><t>${esc(x)}</t></si>`).join("")}</sst>`),
    })));
    const px = await browser.newPage();
    px.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
    await px.goto("http://127.0.0.1:8766/bulk-upload.html?emu=1");
    await px.evaluate(([e]) => window.__emuSignIn(e, "qa-pass-123456"), [s1.email]);
    await px.waitForSelector("#app:not(.hidden)");
    await px.setInputFiles("#csvInput", path.join(SP, "inventory.xlsx"));
    await px.waitForFunction(() => document.querySelectorAll("#preview tr").length >= 3, null, {timeout: 30000});
    const xrows = await px.$$eval("#preview tr", (trs) => trs.slice(1).map((tr) => tr.textContent));
    const xlast = await px.$$eval("#preview tr", (trs) => trs.slice(1).map((tr) => tr.lastChild.textContent));
    check("1x Excel: two listings read from the first sheet, blank row skipped", xrows.length === 2, xrows.length);
    check("1x Excel: text, symbols and the typed price come through", /Excel Polo & Co <L>/.test(xrows[0]) && /44\.99/.test(xrows[0]) && !/44\.990000/.test(xrows[0]), xrows[0]);
    check("1x Excel: same per-row rules as CSV", xlast[0] === "Ready" && /Minimum listing price is \$5/.test(xlast[1]), xlast);
    await px.setInputFiles("#csvInput", {name: "old.xls", mimeType: "application/vnd.ms-excel", buffer: Buffer.from("x")});
    await px.waitForFunction(() => /\.xlsx or \.csv/.test(document.getElementById("pickMsg").textContent), null, {timeout: 10000});
    check("1x old .xls is refused with what to do", true);
    await px.close();
  }

  // ── Scenario 2: first 5 rows all flagged -> whole upload held, admin review ─
  const s2 = await mkUser("bulk2", {...CONSENTED});
  const bad = ["title,brand,category,condition,price,photo_urls,spec_apparelType,spec_size"];
  for (let i = 1; i <= 7; i++) bad.push(`Shit polo number ${i},Junk,apparel,Good,25,${L},Polo,M`);
  fs.writeFileSync(path.join(SP, "flagged.csv"), bad.join("\n") + "\n");
  const page2 = await browser.newPage();
  await page2.goto("http://127.0.0.1:8766/bulk-upload.html?emu=1");
  await page2.evaluate(([e]) => window.__emuSignIn(e, "qa-pass-123456"), [s2.email]);
  await page2.waitForSelector("#app:not(.hidden)");
  await page2.setInputFiles("#csvInput", path.join(SP, "flagged.csv"));
  await page2.waitForFunction(() => /7 ready/.test(document.querySelector("#summary").textContent), null, {timeout: 30000});
  await page2.click("#goBtn");
  await page2.waitForSelector("#doneRow:not(.hidden)", {timeout: 120000});
  await page2.screenshot({path: path.join(SP, "e2e-held.png"), fullPage: true});
  const up2 = (await db.collection("bulkUploads").where("sellerId", "==", s2.uid).get()).docs[0];
  const held2 = up2.data();
  check("2a upload held after the first 5 rows were all flagged", held2.status === "held" && held2.flaggedFirst === 5, {status: held2.status});
  check("2b rows 6-7 NOT created", (await listingsOf(s2.uid)).length === 5);
  check("2c seller sees the paused-for-review message", /paused this upload for a quick review/.test(await page2.textContent("#doneMsg")));
  // Admin review: non-admin refused, admin approves.
  const nonAdmin = await fns.reviewBulkUpload.run({data: {uploadId: up2.id, decision: "approve"},
    auth: {uid: s2.uid, token: {email: s2.email, email_verified: true}}}).then(() => "allowed", (e) => e.message);
  check("2d non-admin can't review", nonAdmin === "Admin only", nonAdmin);
  const ad = await mkUser("admin");
  await admin.auth().updateUser(ad.uid, {email: "qa-admin@example.test"});
  const appr = await fns.reviewBulkUpload.run({data: {uploadId: up2.id, decision: "approve"},
    auth: {uid: ad.uid, token: {email: "qa-admin@example.test", email_verified: true, admin: true}}});
  check("2e admin (custom claim, 2026-11-23) approves", appr.status === "approved");
  // An admin-looking email without the claim grants nothing.
  const emailOnly = await fns.reviewBulkUpload.run({data: {uploadId: up2.id, decision: "approve"},
    auth: {uid: ad.uid, token: {email: "qa-admin@example.test", email_verified: true}}}).then(() => "allowed", (e) => e.message);
  check("2e2 an admin email without the claim can't review", emailOnly === "Admin only", emailOnly);
  // Seller re-uploads the same file: the rest are created, no duplicates.
  const page2b = await browser.newPage();
  await page2b.goto("http://127.0.0.1:8766/bulk-upload.html?emu=1");
  await page2b.evaluate(([e]) => window.__emuSignIn(e, "qa-pass-123456"), [s2.email]);
  await page2b.waitForSelector("#app:not(.hidden)");
  await page2b.setInputFiles("#csvInput", path.join(SP, "flagged.csv"));
  await page2b.waitForFunction(() => /7 ready/.test(document.querySelector("#summary").textContent), null, {timeout: 30000});
  await page2b.click("#goBtn");
  await page2b.waitForSelector("#doneRow:not(.hidden)", {timeout: 120000});
  check("2f after approval the remaining 2 rows are created (7 total, no duplicates)", (await listingsOf(s2.uid)).length === 7);

  // ── Scenario 3: daily cap ────────────────────────────────────────────────
  const s3 = await mkUser("bulk3", {...CONSENTED});
  await db.doc(`users/${s3.uid}/rateLimits/bulkListingCreate`).set({count: 24, cap: 25,
    resetAt: admin.firestore.Timestamp.fromMillis(Date.now() + 3600e3)});
  const three = ["title,brand,category,condition,price,photo_urls,spec_apparelType,spec_size"];
  for (let i = 1; i <= 3; i++) three.push(`Callaway polo ${i},Callaway,apparel,Good,25,${L},Polo,M`);
  fs.writeFileSync(path.join(SP, "cap.csv"), three.join("\n") + "\n");
  const page3 = await browser.newPage();
  await page3.goto("http://127.0.0.1:8766/bulk-upload.html?emu=1");
  await page3.evaluate(([e]) => window.__emuSignIn(e, "qa-pass-123456"), [s3.email]);
  await page3.waitForSelector("#app:not(.hidden)");
  await page3.setInputFiles("#csvInput", path.join(SP, "cap.csv"));
  await page3.waitForFunction(() => /3 ready/.test(document.querySelector("#summary").textContent), null, {timeout: 30000});
  await page3.click("#goBtn");
  await page3.waitForSelector("#doneRow:not(.hidden)", {timeout: 120000});
  const capText = await page3.textContent("#preview");
  check("3a daily cap: 1 created, 2 refused with the reset time", (await listingsOf(s3.uid)).length === 1 && (capText.match(/Daily limit of 25 reached/g) || []).length === 2);

  // ── Scenario 4: signed out ──────────────────────────────────────────────
  const ctx4 = await browser0.newContext({bypassCSP: true});
  await ctx4.route(/cloudfunctions\.net|\.run\.app|facebook\.|tiktok\.|posthog|google-analytics|googletagmanager/, (r) => r.abort()); // a test never reaches a live function or a pixel
  const page4 = await ctx4.newPage();
  await page4.goto("http://127.0.0.1:8766/bulk-upload.html?emu=1");
  await page4.waitForSelector("#gate:not(.hidden)");
  check("4a signed-out visitor is asked to sign in", /Sign in first/.test(await page4.textContent("#gate")));

  // ── Scenario 5: the Sell form's 10/day counter (countListingCreate trigger) skips csv/api ──
  const s5 = await mkUser("bulk5", {...CONSENTED});
  const ev = (d) => ({data: {data: () => d, exists: true}, params: {listingId: "x" + Math.random()}});
  await fns.countListingCreate.run(ev({sellerId: s5.uid, source: "csv"}));
  await fns.countListingCreate.run(ev({sellerId: s5.uid, source: "api"}));
  const c1 = await db.doc(`users/${s5.uid}/rateLimits/listingCreate`).get();
  await fns.countListingCreate.run(ev({sellerId: s5.uid}));
  const c2 = (await db.doc(`users/${s5.uid}/rateLimits/listingCreate`).get()).data() || {};
  check("5a Sell form 10/day counter ignores csv/api listings, still counts app listings", !c1.exists && c2.count === 1, {afterCsvApi: c1.exists, afterApp: c2.count});

  await browser.close();
  callable.close(); site.close();
  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({passed: results.length - failed.length, failed: failed.length, blocked: [...new Set(blocked)], artifacts: SP}));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR", e && e.stack || e); process.exit(2); });

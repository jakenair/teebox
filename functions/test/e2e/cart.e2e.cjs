// Cart end-to-end, Stripe STUBBED (no Stripe account, no network to Stripe).
// The real index.html + js/cart.js + js/app-main.js + js/app-auth.js in
// Chromium; the real functions code (cartQuote, createCartCheckout,
// updateCartShipping, releaseCartCheckout, stripeWebhook, refundOrder,
// createPaymentIntent) against Firestore/Auth EMULATORS. Stripe is a local
// recording fake on both sides (server SDK via require.cache, browser
// Stripe.js via a Playwright route). Shippo is a local fake. Every other
// outbound request from the page is aborted.
// Run: functions/test/e2e/run-cart-e2e.sh (needs Java).
const path = require("path");
const fs = require("fs");
const http = require("http");
const Module = require("module");
for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST"]) if (!process.env[k]) throw new Error(k + " unset — refusing");
process.env.GCLOUD_PROJECT = "demo-teebox-cart";
for (const k of ["RESEND_API_KEY", "OPS_ALERT_WEBHOOK", "POSTHOG_API_KEY", "META_CAPI_TOKEN"]) delete process.env[k];
process.env.STRIPE_SECRET_KEY = "sk_test_stub_never_sent";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_stub";
process.env.SHIPPO_API_KEY = "shippo_test_stub_never_sent";

const REPO = path.join(__dirname, "..", "..", "..");
const FN = path.join(REPO, "functions");
const OUT = fs.mkdtempSync(path.join(require("os").tmpdir(), "cart-e2e-"));
const PORT = 8777;

// ── Fake Stripe (server SDK) ───────────────────────────────────────────
const S = {pis: new Map(), calls: [], n: 0};
const rec = (op, args) => { S.calls.push({op, ...args}); };
const fakeStripe = () => ({
  paymentIntents: {
    create: async (p, o) => {
      if (o && o.idempotencyKey && S.pis.has("idem:" + o.idempotencyKey)) return S.pis.get(S.pis.get("idem:" + o.idempotencyKey));
      const id = "pi_stub_" + (++S.n);
      const pi = {id, object: "payment_intent", client_secret: id + "_secret_stub", status: "requires_payment_method", livemode: false, ...JSON.parse(JSON.stringify(p))};
      S.pis.set(id, pi); if (o && o.idempotencyKey) S.pis.set("idem:" + o.idempotencyKey, id);
      rec("pi.create", {id, p}); return pi;
    },
    update: async (id, p) => { const pi = S.pis.get(id); rec("pi.update", {id, p});
      const md = {...pi.metadata}; for (const [k, v] of Object.entries(p.metadata || {})) { if (v === "") delete md[k]; else md[k] = v; }
      Object.assign(pi, p, {metadata: md}); return pi; },
    retrieve: async (id) => { const pi = S.pis.get(id); if (!pi) throw new Error("No such payment_intent " + id); return pi; },
    cancel: async (id) => { const pi = S.pis.get(id); rec("pi.cancel", {id});
      if (!pi) throw new Error("no pi"); if (pi.status === "succeeded") throw new Error("cannot cancel succeeded"); pi.status = "canceled"; return pi; },
  },
  refunds: {create: async (p, o) => { const id = "re_stub_" + (++S.n); rec("refund", {id, p, key: o && o.idempotencyKey}); return {id, status: "succeeded", ...p}; }},
  transfers: {
    create: async (p, o) => { const id = "tr_stub_" + (++S.n); rec("transfer", {id, p, key: o && o.idempotencyKey}); return {id, ...p}; },
    createReversal: async (tid, p, o) => { const id = "trr_stub_" + (++S.n); rec("reversal", {id, transfer: tid, p, key: o && o.idempotencyKey}); return {id, ...p}; },
  },
  charges: {retrieve: async (id) => ({id, transfer: null, payment_method_details: {card: {fingerprint: "fp_stub"}}})},
  accounts: {retrieve: async (id) => ({id, charges_enabled: true})},
  webhooks: {constructEvent: (raw) => JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw)},
});
const stripePath = fs.realpathSync(require.resolve("stripe", {paths: [FN]}));
const m = new Module(stripePath); m.exports = fakeStripe; m.loaded = true; m.filename = stripePath; require.cache[stripePath] = m;

// ── Network fence (server): localhost + a fake Shippo ──────────────────
const realFetch = global.fetch;
const blocked = [];
global.fetch = async (u, o) => {
  const url = new URL(typeof u === "string" ? u : u.url);
  if (["127.0.0.1", "localhost"].includes(url.hostname)) return realFetch(u, o);
  if (url.hostname === "api.goshippo.com" && url.pathname === "/shipments/") {
    const body = JSON.parse(o.body);
    const clubs = body.parcels[0].length === "48";
    S.calls.push({op: "shippo", parcel: body.parcels[0]});
    return new Response(JSON.stringify({rates: [{object_id: "r1", amount: clubs ? "14.20" : "9.80", provider: "USPS",
      servicelevel: {name: "Ground Advantage", token: "usps_ground_advantage"}}]}), {status: 200, headers: {"Content-Type": "application/json"}});
  }
  blocked.push(url.hostname); throw new Error("harness: blocked " + url.hostname);
};

const fns = require(path.join(FN, "index.js"));
const admin = require(path.join(FN, "node_modules/firebase-admin"));
const P = require(path.join(FN, "lib/cartPricing.js"));
const db = admin.firestore();
const results = [];
const check = (name, ok, detail) => { results.push({name, ok: !!ok}); console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail) : "")); };

// ── One local origin: site + functions (callable + onRequest) ──────────
const express = require(path.join(FN, "node_modules/express"));
const app = express();
app.use("/demo-teebox-cart/us-central1/stripeWebhook", express.raw({type: "*/*"}));
app.use(express.json({limit: "2mb"}));
async function deliver(type, obj) {
  const event = {id: "evt_stub_" + (++S.n), object: "event", type, data: {object: obj}, livemode: false, created: Math.floor(Date.now() / 1000)};
  const r = await realFetch(`http://127.0.0.1:${PORT}/demo-teebox-cart/us-central1/stripeWebhook`, {method: "POST",
    headers: {"stripe-signature": "t=1,v1=stub", "Content-Type": "application/json"}, body: JSON.stringify(event)});
  return r.status;
}
// Browser Stripe.js stub calls this to "confirm" the payment: the fake PI
// succeeds and the webhook is delivered exactly like Stripe would.
app.post("/__stub/confirm", async (req, res) => {
  const pi = S.pis.get(req.body.pi);
  if (!pi) return res.status(404).json({error: "no pi"});
  if (pi.status === "canceled") return res.json({error: {type: "invalid_request_error", code: "payment_intent_unexpected_state", message: "This PaymentIntent was canceled."}});
  pi.status = "succeeded"; pi.latest_charge = "ch_stub_" + pi.id; pi.shipping = req.body.shipping || pi.shipping;
  rec("pi.confirm", {id: pi.id, amount: pi.amount});
  const st = await deliver("payment_intent.succeeded", pi);
  res.json({paymentIntent: {id: pi.id, status: "succeeded", amount: pi.amount}, webhook: st});
});
app.all("/demo-teebox-cart/us-central1/:name", async (req, res) => {
  const fn = fns[req.params.name];
  if (!fn) return res.status(404).json({error: "no " + req.params.name});
  if (req.params.name === "stripeWebhook") req.rawBody = req.body;
  if (!fn.run) return fn(req, res); // onRequest: the real express handler
  try {
    let authCtx;
    const tok = (req.headers.authorization || "").replace(/^Bearer /, "");
    if (tok) { const d = await admin.auth().verifyIdToken(tok); authCtx = {uid: d.uid, token: d}; }
    const out = await fn.run({data: (req.body || {}).data, auth: authCtx, rawRequest: req});
    res.json({result: out === undefined ? null : out});
  } catch (e) {
    res.status((e.httpErrorCode && e.httpErrorCode.status) || 500).json({error: {status: (e.httpErrorCode && e.httpErrorCode.canonicalName) || "INTERNAL", message: e.message}});
  }
});
const FS_REST = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/demo-teebox-cart/databases/(default)/documents`;
const TYPES = {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".png": "image/png",
  ".svg": "image/svg+xml", ".webp": "image/webp", ".woff2": "font/woff2", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json"};
app.get(/.*/, (req, res) => {
  const rel = decodeURIComponent(req.path === "/" ? "/index.html" : req.path);
  const p = path.join(REPO, rel);
  if (!p.startsWith(REPO + "/") || rel.includes("/.") || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return res.status(404).end();
  let body = fs.readFileSync(p);
  // Test-only rewrites of the SERVED copy (the files on disk are unchanged):
  // point the app at the emulators and this local origin.
  if (rel === "/index.html") {
    body = String(body)
        .replace("https://us-central1-teebox-market.cloudfunctions.net/createPaymentIntent", `http://127.0.0.1:${PORT}/demo-teebox-cart/us-central1/createPaymentIntent`)
        .split("https://firestore.googleapis.com/v1/projects/teebox-market/databases/(default)/documents").join(FS_REST);
  }
  if (rel === "/js/app-auth.js") {
    // No App Check in the test: its reCAPTCHA can't load behind the fence,
    // and the emulators don't check it anyway.
    const s = String(body).replace('projectId: "teebox-market"', 'projectId: "demo-teebox-cart"')
        .replace("initializeAppCheck(app, {", "(window.__TB_TEST_EMU ? (() => {}) : initializeAppCheck)(app, {");
    const anchor = "const db = getFirestore(app);";
    if (!s.includes(anchor)) throw new Error("app-auth anchor missing");
    body = s.replace(anchor, anchor + `
  await (async () => { const E = window.__TB_TEST_EMU; if (!E) return;
    const { connectAuthEmulator } = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-auth.js");
    const { connectFirestoreEmulator } = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-firestore.js");
    const { connectFunctionsEmulator } = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-functions.js");
    connectAuthEmulator(auth, E.auth, { disableWarnings: true });
    connectFirestoreEmulator(db, "127.0.0.1", E.fsPort);
    connectFunctionsEmulator(getFunctions(app), "127.0.0.1", E.port);
  })();`);
  }
  res.type(TYPES[path.extname(p)] || "application/octet-stream").send(body);
});

// Browser-side Stripe.js stand-in. Address "entered" automatically after
// mount (fires change with complete:true), confirmPayment goes through
// /__stub/confirm. Exposes what it was given for assertions.
const STRIPE_JS = `
window.__stripeStub = { elements: [], confirms: [] };
window.Stripe = function (pk) {
  return {
    elements(opts) {
      const els = { opts, created: [] };
      window.__stripeStub.elements.push(els);
      return {
        create(type, o) {
          const handlers = {};
          const el = { type, o, mounted: null,
            mount(sel) { el.mounted = sel; const host = document.querySelector(sel);
              if (host) host.innerHTML = '<div class="stub-' + type + '" style="border:1px dashed #bbb;border-radius:10px;padding:12px;font:13px system-ui;color:#555">' +
                (type === 'payment' ? 'Card •••• 4242 (Stripe stub)  —  Apple Pay / Google Pay show here on supported devices' : 'QA Buyer, 2 Elm St, Denver, CO 80202 (Stripe stub)') + '</div>';
              if (type === 'address') setTimeout(() => (handlers.change || []).forEach((f) => f({ complete: true, value: el.value })), 300); },
            on(ev, f) { (handlers[ev] = handlers[ev] || []).push(f); },
            unmount() { el.mounted = null; },
            value: { name: 'QA Buyer', address: { line1: '2 Elm St', city: 'Denver', state: 'CO', postal_code: '80202', country: 'US' } },
            async getValue() { return { complete: true, value: el.value }; } };
          els.created.push(el);
          return el;
        } };
    },
    async confirmPayment(args) {
      const cs = args.elements && window.__stripeStub.elements.find((e) => true) ? window.__stripeStub.lastSecret : null;
      const secret = (window.__stripeStub.elements.map((e) => e.opts.clientSecret).filter(Boolean).pop()) || cs;
      const pi = String(secret).split('_secret_')[0];
      window.__stripeStub.confirms.push({ pi, params: args.confirmParams });
      const r = await fetch('/__stub/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pi, shipping: args.confirmParams && args.confirmParams.shipping }) }).then((x) => x.json());
      if (r.error) return { error: r.error };
      return { paymentIntent: r.paymentIntent };
    } };
};`;

async function mkUser(label, extra, profile) {
  const email = `qa-${label}-${Date.now()}@example.test`;
  const u = await admin.auth().createUser({email, password: "qa-pass-123456", emailVerified: true, displayName: "QA " + label});
  await db.doc("users/" + u.uid).set({displayName: "QA " + label, ...(extra || {})});
  if (profile) await db.doc("profiles/" + u.uid).set(profile);
  return {uid: u.uid, email};
}
const FROM = {name: "Shop", street1: "1 Main St", city: "Austin", state: "TX", zip: "78701", country: "US"};
async function mkListing(id, o) {
  await db.doc("listings/" + id).set({status: "active", quantity: 1, quantitySold: 0, condition: "Very Good",
    photos: ["https://firebasestorage.googleapis.com/v0/b/demo-teebox-cart/o/listings%2F" + id + ".jpg?alt=media"],
    createdAt: admin.firestore.Timestamp.fromMillis(Date.now() - Math.floor(Math.random() * 1e5)), ...o});
}

(async () => {
  await new Promise((r) => app.listen(PORT, "127.0.0.1", r));
  const seller = async (label, name, extra) => mkUser(label, {stripeAccountId: "acct_stub_" + label, stripeChargesEnabled: true, stripePayoutsEnabled: true,
    sellerVerified: true, shippingFrom: FROM, ...(extra || {})}, {displayName: name, chargesReady: true});
  const sA = await seller("a", "Alpha Golf"), sB = await seller("b", "Bravo Clubs"), sC = await seller("c", "Charlie Tour");
  const buyer = await mkUser("buyer", {}, {displayName: "QA Buyer"});
  await mkListing("cartPolo", {sellerId: sA.uid, title: "QA Peter Millar Polo", brand: "Peter Millar", cat: "apparel", ask: 40});
  await mkListing("cartCover", {sellerId: sA.uid, title: "QA Driver Headcover", brand: "Scotty Cameron", cat: "headcovers", ask: 25});
  await mkListing("cartRange", {sellerId: sB.uid, title: "QA Bushnell Rangefinder", brand: "Bushnell", cat: "accessories", ask: 50});
  await mkListing("cartDriver", {sellerId: sC.uid, title: "QA TaylorMade Qi10 Driver", brand: "TaylorMade", cat: "clubs", ask: 300});
  await mkListing("cartWillSell", {sellerId: sB.uid, title: "QA Glove (will sell)", brand: "FootJoy", cat: "accessories", ask: 20});
  await mkListing("cartWillHold", {sellerId: sA.uid, title: "QA Towel (will be held)", brand: "Titleist", cat: "accessories", ask: 15});
  await mkListing("cartRace1", {sellerId: sA.uid, title: "QA Hat (race)", brand: "Titleist", cat: "apparel", ask: 30});
  await mkListing("cartRace2", {sellerId: sB.uid, title: "QA Balls (race)", brand: "Titleist", cat: "balls", ask: 45});
  await mkListing("cartPendingOther", {sellerId: sB.uid, title: "QA Putter (in someone's checkout)", brand: "Ping", cat: "clubs", ask: 99, status: "pending",
    pendingBuyer: "someone-else", pendingPaymentIntentId: "pi_other0", pendingUntil: admin.firestore.Timestamp.fromMillis(Date.now() + 9 * 60000)});
  await mkListing("cartBuyNow", {sellerId: sB.uid, title: "QA Buy Now Item", brand: "Ping", cat: "apparel", ask: 60});

  const sharp = require(path.join(FN, "node_modules/sharp"));
  const PHOTOS = {};
  const COLORS = ["#0f3d2e", "#3b3a7a", "#5a3e1b", "#1f4e79", "#7a1f2b", "#2f4f4f", "#c9991e", "#4a4a4a"];
  let ci = 0;
  for (const id of ["cartPolo", "cartCover", "cartRange", "cartDriver", "cartWillSell", "cartWillHold", "cartRace1", "cartRace2", "cartPendingOther", "cartBuyNow", "cartAbandon"]) {
    const t = (await db.doc("listings/" + id).get()).exists ? (await db.doc("listings/" + id).get()).data().title.replace(/^QA /, "").replace(/[<&>]/g, "") : id;
    PHOTOS[id] = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="${COLORS[ci++ % COLORS.length]}"/><text x="300" y="310" font-family="Helvetica" font-size="34" font-weight="700" fill="#fff" text-anchor="middle">${t.slice(0, 26)}</text></svg>`)).jpeg().toBuffer();
  }
  const photoFor = (p) => { const m = /listings%2F([A-Za-z0-9]+)\.jpg/.exec(p); return PHOTOS[m && m[1]] || PHOTOS.cartPolo; };
  const {chromium} = require(path.join(REPO, "node_modules/playwright"));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({bypassCSP: true, viewport: {width: 1280, height: 900}});
  await ctx.addInitScript(({port, auth, fsPort}) => { window.__TB_TEST_EMU = {port, auth, fsPort}; }, {port: PORT, auth: "http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST, fsPort: Number(process.env.FIRESTORE_EMULATOR_HOST.split(":")[1])});
  const aborted = new Set();
  await ctx.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return route.continue();
    if (u.hostname === "js.stripe.com") return route.fulfill({status: 200, contentType: "text/javascript", body: STRIPE_JS});
    if (u.hostname === "firebasestorage.googleapis.com") return route.fulfill({status: 200, contentType: "image/jpeg", body: photoFor(u.pathname)});
    if (u.hostname === "www.gstatic.com" || u.hostname === "fonts.googleapis.com" || u.hostname === "fonts.gstatic.com") return route.continue();
    aborted.add(u.hostname); return route.abort();
  });
  const page = await ctx.newPage();
  global.__page = page;
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const consoleErr = [];
  page.on("console", (msg) => { if (msg.type() === "error") consoleErr.push(msg.text().slice(0, 300)); });
  await page.goto(`http://127.0.0.1:${PORT}/`);
  // First-visit welcome screen: browse as a guest, like a shopper would.
  await page.click('[data-action="welcome-skip"]', {timeout: 15000}).catch(() => {});
  try {
    await page.waitForSelector('.product-card[data-product-id="cartPolo"]', {timeout: 30000});
  } catch (e) {
    await page.screenshot({path: path.join(OUT, "boot-fail.png")});
    console.log("BOOT FAIL", OUT, JSON.stringify({errors, consoleErr: consoleErr.slice(0, 15), aborted: [...aborted]}));
    throw e;
  }
  // 0. Off switch (step 2): no flag, no ?cartco=1 → no cart surface on the
  // page and the server refuses a cart payment for a normal account.
  const off = await page.evaluate(() => {
    const vis = (sel) => [...document.querySelectorAll(sel)].some((e) => getComputedStyle(e).display !== "none" && e.getClientRects().length);
    return {on: document.body.classList.contains("tb-cart-on"), cardBtn: vis(".card-cart-btn"), nav: vis("[data-cart-nav]"),
      cols: getComputedStyle(document.querySelector(".bottom-nav")).gridTemplateColumns.split(" ").length};
  });
  check("0a switch off: no Add to Cart, no cart icon, no tb-cart-on", !off.on && !off.cardBtn && !off.nav, off);
  const idTok = async (email) => (await (await realFetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`,
    {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({email, password: "qa-pass-123456", returnSecureToken: true})})).json()).idToken;
  const offRes = await realFetch(`http://127.0.0.1:${PORT}/demo-teebox-cart/us-central1/createCartCheckout`, {method: "POST",
    headers: {"Content-Type": "application/json", "Authorization": "Bearer " + await idTok(buyer.email)}, body: JSON.stringify({items: [{listingId: "cartPolo", qty: 1}], age18: true})});
  const offPolo = (await db.doc("listings/cartPolo").get()).data();
  check("0b switch off: server refuses a cart checkout (403) and holds nothing", offRes.status === 403 && !offPolo.pendingCheckoutId && offPolo.status === "active", {status: offRes.status});
  await db.doc("config/features").set({cart: true}, {merge: true});
  await page.reload();
  await page.waitForSelector('.product-card[data-product-id="cartPolo"]', {timeout: 30000});
  await page.waitForFunction(() => document.body.classList.contains("tb-cart-on"), null, {timeout: 20000});
  check("0c flag config/features.cart = true turns the cart on", true);

  const shot = (n) => page.screenshot({path: path.join(OUT, n + ".png")});
  // Buttons inside sheets that re-render: click the live element directly.
  const tap = async (sel) => { await page.waitForSelector(sel, {state: "attached"}); await page.waitForFunction((s) => { const b = document.querySelector(s); return b && !b.disabled; }, sel, {timeout: 20000}); await page.$eval(sel, (b) => b.click()); };

  // 1. Guest: Add to Cart on a card; badge; card label; Buy Now untouched.
  const cardBtn = '.product-card[data-product-id="cartPolo"] .card-cart-btn';
  check("1a listing card shows Add to Cart", (await page.textContent(cardBtn)) === "Add to Cart");
  // The feed doesn't show cards held in someone's checkout on page one, so
  // render that listing's card with the app's own card renderer.
  const r1b = await page.evaluate(() => { const p = (window.PRODUCTS || []).find((x) => x.id === "cartPendingOther");
    const q = (window.PRODUCTS || []).find((x) => x.id === "cartRange");
    return {pending: /card-cart-btn/.test(renderProductCardHtml(p, 0)), active: /card-cart-btn/.test(renderProductCardHtml(q, 0))}; });
  check("1b a card in another buyer's checkout gets no Add to Cart (an active one does)", !r1b.pending && r1b.active, r1b);
  await page.click(cardBtn);
  await page.waitForFunction(() => document.querySelector('.ribbon-cart .cart-count').textContent === "1");
  check("1c tapping Add to Cart on a card adds it (badge 1, card says In Cart) without opening the listing",
    (await page.textContent(cardBtn)) === "In Cart" && !(await page.$eval("#detailBackdrop", (e) => e.classList.contains("open"))));
  await shot("1-card-added");

  // 2. Listing sheet: Add to Cart next to Buy Now.
  await page.click('.product-card[data-product-id="cartRange"] .product-img-wrap');
  await page.waitForSelector("#detailBackdrop.open");
  await page.waitForFunction(() => getComputedStyle(document.getElementById("detailAddToCartBtn")).display !== "none", null, {timeout: 10000});
  check("2a listing sheet: Buy Now still says Buy Now, Add to Cart right under it",
    (await page.textContent("#detailBuyNowBtn")).trim() === "Buy Now" && (await page.textContent("#detailAddToCartBtn")) === "Add to Cart");
  await shot("2-detail");
  await page.click("#detailAddToCartBtn");
  await page.waitForFunction(() => document.getElementById("detailAddToCartBtn").textContent.includes("In Your Cart"));
  check("2b detail button flips to 'In Your Cart · View Cart'", true);
  await page.click('#detailBackdrop [data-action="close-detail-direct"], #detailBackdrop .modal-close').catch(() => page.keyboard.press("Escape"));
  await page.evaluate(() => { const b = document.getElementById("detailBackdrop"); if (b.classList.contains("open") && window.__actions["close-detail-direct"]) window.__actions["close-detail-direct"](); });
  for (const id of ["cartCover", "cartDriver", "cartWillSell", "cartWillHold"]) await page.click(`.product-card[data-product-id="${id}"] .card-cart-btn`);
  await page.waitForFunction(() => document.querySelector('.ribbon-cart .cart-count').textContent === "6");
  check("2c six items in the cart, badge 6", true);

  // 3. While in the cart: one sells, one gets held by another buyer.
  await db.doc("listings/cartWillSell").update({status: "sold"});
  await db.doc("listings/cartWillHold").update({status: "pending", pendingBuyer: "someone-else", pendingPaymentIntentId: "pi_other",
    pendingUntil: admin.firestore.Timestamp.fromMillis(Date.now() + 8 * 60000)});
  await page.click(".ribbon-cart");
  await page.waitForSelector("#cartBackdrop.open");
  await page.waitForFunction(() => document.querySelectorAll(".cart-item-msg").length === 2, null, {timeout: 15000});
  const groupsText = await page.$$eval(".cart-group-head", (h) => h.map((x) => x.textContent));
  check("3a cart grouped by seller (Alpha Golf, Bravo Clubs, Charlie Tour)",
    ["Alpha Golf", "Bravo Clubs", "Charlie Tour"].every((n) => groupsText.some((t) => t.includes(n))), groupsText);
  const msgs = await page.$$eval(".cart-item-msg", (e) => e.map((x) => x.textContent));
  check("3b clear messages: sold item and held item", msgs.some((t) => /sold/.test(t)) && msgs.some((t) => /checking out with this item/.test(t)), msgs);
  const foot = await page.$$eval(".cart-group-foot", (e) => e.map((x) => x.textContent));
  check("3c per-seller shipping: Alpha one box $20.00 (flat until address), Bravo $12.00, Charlie calculated at checkout",
    foot.some((t) => /Items \$65\.00/.test(t) && /\$20\.00/.test(t) && /one box/.test(t)) && foot.some((t) => /Items \$50\.00/.test(t) && /\$12\.00/.test(t)) &&
    foot.some((t) => /Items \$300\.00/.test(t) && /Calculated at checkout/.test(t)), foot);
  const sum = await page.textContent(".cart-summary");
  check("3d summary: items $415.00 (unavailable excluded), total + shipping, note about 2 items", /Items \(4\)\$415\.00/.test(sum) && /2 items above/.test(sum), sum.slice(0, 240));
  await shot("3-cart");
  // Remove works
  await page.click('.cart-remove[data-product-id="cartWillSell"]');
  await page.waitForFunction(() => !document.querySelector('.cart-remove[data-product-id="cartWillSell"]'));
  check("3e Remove takes it out of the cart", (await page.textContent(".ribbon-cart .cart-count")) === "5");

  // 4. Checkout as guest → sign-in prompt.
  await tap('[data-action="cart-checkout"]');
  await page.waitForTimeout(700);
  const authOpen = await page.evaluate(() => !!document.querySelector("#authScreen.open, .auth-prompt.open, #authPromptBackdrop.open, [id*=auth].open"));
  check("4a guest checkout asks to sign in", authOpen);
  await page.evaluate(() => { document.querySelectorAll(".open[id*=auth], #authScreen.open").forEach((e) => e.classList.remove("open")); });
  for (let i = 0; i < 3; i++) {
    const err = await page.evaluate(async ([e]) => {
      try { const m = await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-auth.js");
        await m.signInWithEmailAndPassword(m.getAuth(), e, "qa-pass-123456"); return null; } catch (x) { return String(x && x.message); }
    }, [buyer.email]);
    if (!err) break;
    console.log("sign-in retry:", err);
    await page.waitForTimeout(1500);
  }
  await page.waitForFunction(() => !!(window.CURRENT_USER && window.CURRENT_USER.uid), null, {timeout: 15000});
  check("4b cart survives sign-in", (await page.textContent(".ribbon-cart .cart-count")) === "5");

  // 5. Checkout: age gate, holds, one PI (card only), address → carrier rates.
  // Signing in replays the guest's Checkout tap: the sheet opens by itself.
  await page.waitForSelector("#cartCheckoutBackdrop.open", {timeout: 15000});
  check("4c after signing in, checkout continues where the guest left off", true);
  await page.waitForFunction(() => getComputedStyle(document.getElementById("cartCoAgeRow")).display !== "none", null, {timeout: 15000});
  const pb5 = await page.$eval("#cartPayBtn", (b) => ({disabled: b.disabled, text: b.textContent}));
  check("5a first purchase: one-time 18+ confirm, Continue disabled until ticked", pb5.disabled && pb5.text === "Continue", pb5);
  await page.check("#cartCoAge18");
  await tap("#cartPayBtn");
  await page.waitForFunction(() => /^Pay \$/.test(document.getElementById("cartPayBtn").textContent), null, {timeout: 20000});
  const piCreate = S.calls.filter((c) => c.op === "pi.create").pop();
  check("5b ONE PaymentIntent, card only (Apple Pay / Google Pay are card wallets), platform charge, kind=cart",
    JSON.stringify(piCreate.p.payment_method_types) === '["card"]' && !piCreate.p.transfer_data && !piCreate.p.automatic_payment_methods &&
    piCreate.p.metadata.kind === "cart" && S.calls.filter((c) => c.op === "pi.create").length === 1, piCreate.p.payment_method_types);
  const ui = await page.textContent("#cartCoTotals");
  const expectShip = (9.80 * 100 + 50) + 1200 + (1420 + 50); // Alpha box live 9.80+0.50 < $20 flat; Bravo flat $12; driver 14.20+0.50
  const expectTotal = 41500 + expectShip;
  const piNow = S.pis.get(piCreate.id);
  check("5c address entered → shipping re-priced by carrier: Alpha's two small items in one box $10.30, driver $14.70, Bravo $12.00",
    piNow.amount === expectTotal && Number(piNow.metadata.shippingCents) === expectShip && !piNow.metadata.shippingPending, {amount: piNow.amount, expectTotal});
  check("5d what the buyer sees = what the PI charges", ui.includes("$" + (expectTotal / 100).toFixed(2)) &&
    (await page.textContent("#cartPayBtn")) === "Pay $" + (expectTotal / 100).toFixed(2), {ui: ui.slice(0, 200)});
  check("5e the held towel (flagged on the cart page) is not sent to checkout: 4 items in the payment", piCreate.p.metadata.itemCount === "4" &&
    !(await db.doc("listings/cartWillHold").get()).data().pendingCheckoutId, piCreate.p.metadata.itemCount);
  const held = await Promise.all(["cartPolo", "cartCover", "cartRange", "cartDriver"].map(async (id) => (await db.doc("listings/" + id).get()).data()));
  check("5f all 4 items held for this buyer with the PI id (10-minute hold)", held.every((l) => l.pendingBuyer === buyer.uid && l.pendingPaymentIntentId === piCreate.id &&
    Math.abs(l.pendingUntil.toMillis() - Date.now() - 600000) < 60000));
  check("5g hold countdown shown", /held for you for \d+:\d\d/.test(await page.textContent("#cartCoHold")));
  await page.screenshot({path: path.join(OUT, "5-checkout.png"), fullPage: true});

  // 6. Pay → webhook → one order per seller, one transfer per seller.
  await tap("#cartPayBtn");
  await page.waitForFunction(() => /Order placed/.test(document.getElementById("cartCoDone").textContent), null, {timeout: 30000});
  const doneText = await page.textContent("#cartCoDone");
  check("6a buyer sees 'Order placed — 4 items from 3 sellers'", /4 items from 3 sellers/.test(doneText), doneText.slice(0, 120));
  await page.screenshot({path: path.join(OUT, "6-done.png"), fullPage: true});
  const orders = (await db.collection("orders").where("paymentIntentId", "==", piCreate.id).get()).docs.map((d) => ({id: d.id, ...d.data()}));
  const by = Object.fromEntries(orders.map((o) => [o.sellerId, o]));
  check("6b three orders, one per seller, kind cart", orders.length === 3 && by[sA.uid] && by[sB.uid] && by[sC.uid] && orders.every((o) => o.kind === "cart"));
  const transfers = S.calls.filter((c) => c.op === "transfer" && c.p.transfer_group === piNow.metadata.checkoutId);
  const tBy = Object.fromEntries(transfers.map((t) => [t.p.destination, t.p.amount]));
  const fee = (c) => P.feeCents(c);
  check("6c one transfer per seller = their items minus 8.5% (tied to the charge)", transfers.length === 3 &&
    tBy.acct_stub_a === 4000 - fee(4000) + 2500 - fee(2500) && tBy.acct_stub_b === 5000 - fee(5000) && tBy.acct_stub_c === 30000 - fee(30000) &&
    transfers.every((t) => t.p.source_transaction === "ch_stub_" + piCreate.id), tBy);
  const sumT = transfers.reduce((s, t) => s + t.p.amount, 0);
  check("6d money adds up: transfers + TeeBox fees + shipping = charge", sumT + orders.reduce((s, o) => s + o.platformFeeCents + o.shippingCents, 0) === expectTotal);
  const sold = await Promise.all(["cartPolo", "cartCover", "cartRange", "cartDriver"].map(async (id) => (await db.doc("listings/" + id).get()).data().status));
  check("6e all four listings sold", sold.every((x) => x === "sold"), sold);
  check("6f bought items left the cart; the held towel stays", (await page.evaluate(() => JSON.parse(localStorage.getItem("tb_cart_v1")).map((x) => x.id))).join() === "cartWillHold");
  check("6g the buyer's age confirm was recorded", !!(await db.doc("users/" + buyer.uid).get()).data().buyerAge18At);

  // 7. Refund one item: only that seller's transfer is reversed.
  const before = S.calls.length;
  const rr = await fns.refundOrder.run({data: {orderId: by[sA.uid].id, listingId: "cartCover"}, auth: {uid: sA.uid, token: {email: sA.email}}});
  const newCalls = S.calls.slice(before);
  const refund = newCalls.find((c) => c.op === "refund"), rev = newCalls.find((c) => c.op === "reversal");
  check("7a seller refunds ONE cart item: buyer gets $25.00, only Alpha's transfer reversed by $25.00 - fee",
    rr.ok && refund.p.amount === 2500 && rev.transfer === transfers.find((t) => t.p.destination === "acct_stub_a").id && rev.p.amount === 2500 - fee(2500) &&
    newCalls.filter((c) => c.op === "reversal").length === 1, {refund: refund.p.amount, reversal: rev.p.amount});
  const oA = (await db.doc("orders/" + by[sA.uid].id).get()).data();
  check("7b Alpha's order keeps the polo, Bravo/Charlie orders untouched", oA.status === "paid" && oA.items.find((i) => i.listingId === "cartCover").refundedCents === 2500 &&
    (await db.doc("orders/" + by[sB.uid].id).get()).data().status === "paid");

  // 8. Dispute on Bravo's exact order amount → only Bravo is debited.
  const before8 = S.calls.length;
  await deliver("charge.dispute.funds_withdrawn", {id: "dp_stub_1", object: "dispute", payment_intent: piCreate.id, amount: by[sB.uid].amountCents, status: "needs_response"});
  const revs = S.calls.slice(before8).filter((c) => c.op === "reversal");
  check("8a dispute = one seller's order total → only that seller's transfer reversed (their payout)", revs.length === 1 &&
    revs[0].transfer === transfers.find((t) => t.p.destination === "acct_stub_b").id && revs[0].p.amount === 5000 - fee(5000), revs.map((r) => r.p.amount));
  const before8b = S.calls.length;
  await deliver("charge.dispute.funds_withdrawn", {id: "dp_stub_2", object: "dispute", payment_intent: piCreate.id, amount: 777, status: "needs_response"});
  check("8b any other amount → nobody debited automatically (ops decides)", S.calls.slice(before8b).filter((c) => c.op === "reversal").length === 0);

  // 9. Race: an item sells to someone else after checkout starts → refunded, no order for it.
  await tap('[data-action="cart-done-browse"]');
  await page.evaluate(() => { localStorage.setItem("tb_cart_v1", "[]"); window.tbCartSync && window.tbCartSync(); });
  await page.evaluate(() => window.loadListings && window.loadListings());
  await page.waitForSelector('.product-card[data-product-id="cartRace2"] .card-cart-btn', {timeout: 15000});
  await page.click('.product-card[data-product-id="cartRace1"] .card-cart-btn');
  await page.click('.product-card[data-product-id="cartRace2"] .card-cart-btn');
  await page.click(".ribbon-cart");
  await page.waitForFunction(() => /Items \(2\)/.test((document.querySelector(".cart-summary") || {}).textContent || ""), null, {timeout: 15000});
  await tap('[data-action="cart-checkout"]');
  await page.waitForFunction(() => /^Pay \$/.test(document.getElementById("cartPayBtn").textContent), null, {timeout: 20000});
  await db.doc("listings/cartRace2").update({status: "sold", pendingCheckoutId: admin.firestore.FieldValue.delete(), soldTo: "another-buyer"});
  await tap("#cartPayBtn");
  await page.waitForFunction(() => /Sold before your payment/.test(document.getElementById("cartCoDone").textContent), null, {timeout: 30000});
  const raceText = await page.textContent("#cartCoDone");
  check("9a item sold to someone else mid-checkout: buyer told, refunded $57.00 (item + its shipping)", /QA Balls/.test(raceText) && /\$57\.00/.test(raceText), raceText.slice(0, 260));
  const pi9 = S.calls.filter((c) => c.op === "pi.create").pop().id;
  const o9 = (await db.collection("orders").where("paymentIntentId", "==", pi9).get()).docs.map((d) => d.data());
  check("9b only Alpha gets an order + transfer; no order for the sold item", o9.length === 1 && o9[0].sellerId === sA.uid &&
    S.calls.filter((c) => c.op === "transfer" && c.p.metadata && c.p.metadata.checkoutId === S.pis.get(pi9).metadata.checkoutId).length === 1);
  await page.screenshot({path: path.join(OUT, "9-race.png"), fullPage: true});
  await tap('[data-action="cart-done-browse"]');

  // 10. Close checkout without paying → payment cancelled, holds released at once.
  await page.evaluate(() => { localStorage.setItem("tb_cart_v1", "[]"); window.tbCartSync(); });
  await mkListing("cartAbandon", {sellerId: sC.uid, title: "QA Abandon Bag", brand: "Titleist", cat: "apparel", ask: 70});
  await page.evaluate(() => window.loadListings());
  await page.waitForSelector('.product-card[data-product-id="cartAbandon"] .card-cart-btn', {timeout: 15000});
  await page.click('.product-card[data-product-id="cartAbandon"] .card-cart-btn');
  await page.click(".ribbon-cart");
  await page.waitForFunction(() => /Items \(1\)/.test((document.querySelector(".cart-summary") || {}).textContent || ""), null, {timeout: 15000});
  await tap('[data-action="cart-checkout"]');
  await page.waitForFunction(() => /^Pay \$/.test(document.getElementById("cartPayBtn").textContent), null, {timeout: 20000});
  const pi10 = S.calls.filter((c) => c.op === "pi.create").pop().id;
  check("10a item held during checkout", (await db.doc("listings/cartAbandon").get()).data().status === "pending");
  await tap('[data-action="close-cart-checkout"]');
  await new Promise((r) => setTimeout(r, 2500));
  const lAb = (await db.doc("listings/cartAbandon").get()).data();
  check("10b closing checkout cancels the payment and frees the item right away", S.pis.get(pi10).status === "canceled" && lAb.status === "active" && !lAb.pendingBuyer);
  check("10c item stays in the cart after closing checkout", (await page.textContent(".ribbon-cart .cart-count")) === "1");

  // 11. Buy Now unchanged: same destination-charge PaymentIntent as today.
  await page.evaluate(() => window.openDetailModal("cartBuyNow"));
  await page.waitForSelector("#detailBackdrop.open");
  await page.waitForFunction(() => document.getElementById("detailBuyNowBtn").textContent.trim() === "Buy Now");
  const n11 = S.calls.filter((c) => c.op === "pi.create").length;
  await page.click("#detailBuyNowBtn");
  await page.waitForSelector("#checkoutBackdrop.open");
  await page.waitForFunction(() => /^Pay \$/.test(document.getElementById("payBtn").textContent), null, {timeout: 20000});
  const bn = S.calls.filter((c) => c.op === "pi.create")[n11];
  check("11a Buy Now: its own checkout, destination charge to the seller, item + flat shipping, no cart metadata",
    bn && bn.p.transfer_data && bn.p.transfer_data.destination === "acct_stub_b" && bn.p.on_behalf_of === "acct_stub_b" &&
    bn.p.automatic_payment_methods && bn.p.amount === 6000 + 1000 && !bn.p.metadata.kind && bn.p.metadata.listingId === "cartBuyNow",
    bn && {amount: bn.p.amount, dest: bn.p.transfer_data});
  check("11b Buy Now checkout sheet is the original one (cart sheet closed)", !(await page.$eval("#cartCheckoutBackdrop", (e) => e.classList.contains("open"))));
  await page.screenshot({path: path.join(OUT, "11-buynow.png")});
  await page.evaluate(() => window.closeCheckoutDirect());

  // 12. Mobile + app tab bar layout.
  await page.setViewportSize({width: 390, height: 844});
  await page.evaluate(() => { window.__actions["close-detail-direct"] && window.__actions["close-detail-direct"](); window.scrollTo(0, 0); });
  await page.waitForTimeout(400);
  const tab = await page.$('.bottom-nav-item[data-tab="cart"]');
  const tabBox = tab && await tab.boundingBox();
  check("12a mobile tab bar has a Cart tab with the count", !!tabBox && tabBox.y > 700 && (await page.textContent('.bottom-nav-item[data-tab="cart"] .cart-count')) === "1");
  await shot("12-mobile-web");
  await page.evaluate(() => { document.body.classList.add("is-native"); window.applyAppShell && window.applyAppShell(); });
  await page.waitForTimeout(300);
  const tabs = await page.$$eval(".bottom-nav-item", (b) => b.map((x) => x.textContent.replace(/\d+/g, "").trim()));
  check("12b app tab bar layout: Home / Browse / Sell / Cart / Activity / Profile", tabs.join("|") === "Home|Browse|Sell|Cart|Activity|Profile", tabs);
  await shot("12-app-tabbar");
  await page.click('.bottom-nav-item[data-tab="cart"]');
  await page.waitForSelector("#cartBackdrop.open");
  await page.waitForTimeout(800);
  await shot("12-app-cart");

  check("no page errors", errors.length === 0, errors.slice(0, 5));
  check("server made no outbound calls (Stripe + Shippo stubbed)", blocked.length === 0, blocked);
  console.log("browser requests aborted (not needed by the test):", [...aborted].sort().join(", "));
  await browser.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(JSON.stringify({passed: results.length - failed, failed, screenshots: OUT}));
  process.exit(failed ? 1 : 0);
})().catch(async (e) => {
  console.error("HARNESS ERROR", e && e.stack || e);
  try { if (global.__page) { await global.__page.screenshot({path: path.join(OUT, "harness-error.png"), fullPage: true}); console.error("screenshot", OUT); } } catch (_e) {}
  process.exit(2);
});

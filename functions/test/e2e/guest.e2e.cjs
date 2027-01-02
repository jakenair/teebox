// r421 guest checkout + in-app browser + 18+-up-front, end to end.
// Real index.html + js/* in Chromium; real functions code (createPaymentIntent,
// stripeWebhook, claimGuestOrder, markOrderShipped and the order email
// triggers) against Firestore/Auth EMULATORS. Stripe (server + browser) and
// Resend are local recording fakes; every other outbound request is blocked.
// Run: functions/test/e2e/run-guest-e2e.sh (needs Java).
const path = require("path");
const fs = require("fs");
const Module = require("module");
for (const k of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST"]) if (!process.env[k]) throw new Error(k + " unset — refusing");
const PROJECT = "demo-teebox-guest";
process.env.GCLOUD_PROJECT = PROJECT;
for (const k of ["OPS_ALERT_WEBHOOK", "POSTHOG_API_KEY", "META_CAPI_TOKEN"]) delete process.env[k];
process.env.STRIPE_SECRET_KEY = "sk_test_stub_never_sent";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_stub";
process.env.SHIPPO_API_KEY = "shippo_test_stub_never_sent";
process.env.RESEND_API_KEY = "re_stub_never_sent";
process.env.UNSUBSCRIBE_SECRET = "unsub_stub";

const REPO = path.join(__dirname, "..", "..", "..");
const FN = path.join(REPO, "functions");
// The fixture addresses are example.test, which the 2026-12-07 domain check skips.
require(path.join(FN, "lib", "email.js")).__setDomainCheckForTests(null);
const OUT = process.env.GUEST_E2E_OUT || fs.mkdtempSync(path.join(require("os").tmpdir(), "guest-e2e-"));
fs.mkdirSync(OUT, {recursive: true});
const PORT = Number(process.env.E2E_PORT) || 8787;

// ── Fake Stripe (server) ──
const S = {pis: new Map(), calls: [], n: 0};
const fakeStripe = () => ({
  paymentIntents: {
    create: async (p, o) => {
      if (o && o.idempotencyKey && S.pis.has("idem:" + o.idempotencyKey)) return S.pis.get(S.pis.get("idem:" + o.idempotencyKey));
      const id = "pi_stub_" + (++S.n);
      const pi = {id, object: "payment_intent", client_secret: id + "_secret_stub", status: "requires_payment_method", livemode: false, ...JSON.parse(JSON.stringify(p))};
      S.pis.set(id, pi); if (o && o.idempotencyKey) S.pis.set("idem:" + o.idempotencyKey, id);
      S.calls.push({op: "pi.create", id, p}); return pi;
    },
    update: async (id, p) => { const pi = S.pis.get(id); Object.assign(pi, p); return pi; },
    retrieve: async (id) => S.pis.get(id),
    cancel: async (id) => { const pi = S.pis.get(id); pi.status = "canceled"; return pi; },
  },
  charges: {retrieve: async (id) => ({id, transfer: "tr_stub", payment_method_details: {card: {fingerprint: "fp_guest"}}})},
  webhooks: {constructEvent: (raw) => JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw)},
});
const stub = (name, exp) => { const p = fs.realpathSync(require.resolve(name, {paths: [FN]})); const m = new Module(p); m.exports = exp; m.loaded = true; m.filename = p; require.cache[p] = m; };
stub("stripe", fakeStripe);
// ── Fake Resend: records every email ──
const MAIL = [];
class FakeResend { constructor() { this.emails = {send: async (msg) => { MAIL.push(msg); return {data: {id: "em_stub_" + MAIL.length}}; }}; } }
stub("resend", {Resend: FakeResend});

const realFetch = global.fetch;
const WALLET_RATES = {"60448": ["8.39", "10.25"], "98104": ["7.92", "9.12"], "33101": ["9.10", "11.45"]};
global.fetch = async (u, o) => {
  const url = new URL(typeof u === "string" ? u : u.url);
  if (["127.0.0.1", "localhost"].includes(url.hostname)) return realFetch(u, o);
  if (url.hostname === "api.goshippo.com" && url.pathname === "/shipments/") {
    // 2026-12-19: these ZIPs price LOWER without a street (what a wallet sheet
    // gives us, and the ZIP estimate) than with one, like Mokena IL did live.
    let to = {}; try { to = (JSON.parse((o && o.body) || "{}").address_to) || {}; } catch (_e) {}
    const wr = WALLET_RATES[to.zip];
    return new Response(JSON.stringify({rates: [{object_id: "r1", amount: wr ? (to.street1 ? wr[1] : wr[0]) : "14.20", provider: "USPS",
      servicelevel: {name: "Ground Advantage", token: "usps_ground_advantage"}}]}), {status: 200, headers: {"Content-Type": "application/json"}});
  }
  throw new Error("harness: blocked " + url.hostname);
};

const fns = require(path.join(FN, "index.js"));
const admin = require(path.join(FN, "node_modules/firebase-admin"));
const G = require(path.join(FN, "lib/guestCheckout.js"));
const db = admin.firestore();
const results = [];
const check = (name, ok, detail) => { results.push({name, ok: !!ok}); console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 400) : "")); };

const express = require(path.join(FN, "node_modules/express"));
const app = express();
app.use(`/${PROJECT}/us-central1/stripeWebhook`, express.raw({type: "*/*"}));
app.use(express.json({limit: "2mb"}));
let FAKE_IP = "203.0.113.10";
app.use((req, _res, next) => { req.headers["x-forwarded-for"] = req.headers["x-test-ip"] || FAKE_IP; next(); });
async function deliver(type, obj) {
  const event = {id: "evt_stub_" + (++S.n), object: "event", type, data: {object: obj}, livemode: false, created: Math.floor(Date.now() / 1000)};
  const r = await realFetch(`http://127.0.0.1:${PORT}/${PROJECT}/us-central1/stripeWebhook`, {method: "POST",
    headers: {"stripe-signature": "t=1,v1=stub", "Content-Type": "application/json"}, body: JSON.stringify(event)});
  return r.status;
}
app.post("/__stub/confirm", async (req, res) => {
  const pi = S.pis.get(req.body.pi);
  if (!pi) return res.status(404).json({error: {message: "no pi"}});
  // Real Stripe refuses a payment form whose settings differ from the payment
  // (2026-12-16: the fake accepted anything, so a guest form without the
  // seller's account passed here while every real guest card was refused).
  const f = req.body.form;
  if (f) {
    const bad = f.obo !== (pi.on_behalf_of || null) ? `on_behalf_of (${pi.on_behalf_of}) does not match the expected on_behalf_of (${f.obo})` :
      f.amount !== pi.amount ? "amount" : f.currency !== pi.currency ? "currency" :
        JSON.stringify(f.types) !== JSON.stringify(pi.payment_method_types) ? "payment_method_types" : null;
    if (bad) return res.json({error: {type: "invalid_request_error", message: "The provided " + bad}});
  }
  pi.status = "succeeded"; pi.latest_charge = "ch_stub_" + pi.id; pi.shipping = req.body.shipping || pi.shipping;
  const st = await deliver("payment_intent.succeeded", pi);
  res.json({paymentIntent: {id: pi.id, status: "succeeded", amount: pi.amount}, webhook: st});
});
app.all(`/${PROJECT}/us-central1/:name`, async (req, res) => {
  const fn = fns[req.params.name];
  if (!fn) return res.status(404).json({error: "no " + req.params.name});
  if (req.params.name === "stripeWebhook") req.rawBody = req.body;
  if (!fn.run) return fn(req, res);
  const t0 = Date.now(); if (req.params.name === "claimGuestOrder") console.log("SRV claim start", JSON.stringify(req.body).slice(0, 80));
  res.on("finish", () => { if (req.params.name === "claimGuestOrder") console.log("SRV claim end", res.statusCode, Date.now() - t0, "ms"); });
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
const FS_REST = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
const TYPES = {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".png": "image/png",
  ".svg": "image/svg+xml", ".webp": "image/webp", ".woff2": "font/woff2", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json"};
app.get(/.*/, (req, res) => {
  const rel = decodeURIComponent(req.path === "/" ? "/index.html" : req.path);
  const p = path.join(REPO, rel);
  if (!p.startsWith(REPO + "/") || rel.includes("/.") || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return res.status(404).end();
  let body = fs.readFileSync(p);
  if (rel === "/index.html") {
    body = String(body)
        .replace("https://us-central1-teebox-market.cloudfunctions.net/createPaymentIntent", `http://127.0.0.1:${PORT}/${PROJECT}/us-central1/createPaymentIntent`)
        .split("https://firestore.googleapis.com/v1/projects/teebox-market/databases/(default)/documents").join(FS_REST);
  }
  if (rel === "/js/app-auth.js") {
    const s = String(body).replace('projectId: "teebox-market"', `projectId: "${PROJECT}"`)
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

// Browser Stripe.js stand-in (deferred-intent aware). Link Authentication
// element renders a real <input>; typing fires change like Stripe's.
const STRIPE_JS = `
window.__stripeStub = { elements: [], confirms: [], submits: 0 };
window.Stripe = function () {
  return {
    elements(opts) {
      const els = { opts, created: [], updates: [] };
      window.__stripeStub.elements.push(els);
      return {
        __opts: els.opts,
        update(o) { els.updates.push(o); Object.assign(els.opts, o); },
        async submit() { window.__stripeStub.submits++; return {}; },
        create(type, o) {
          const handlers = {};
          const fire = (ev, v) => (handlers[ev] || []).forEach((f) => f(v));
          const el = { type, o, mounted: null,
            mount(sel) { el.mounted = sel; const host = document.querySelector(sel);
              if (!host) return;
              if (type === 'linkAuthentication') {
                host.innerHTML = '<input id="stubEmail" type="email" placeholder="you@example.com" style="width:100%;box-sizing:border-box;border:1px solid #d9d9d9;border-radius:10px;padding:12px;font:15px system-ui">';
                host.querySelector('input').addEventListener('input', (e) => { const v = e.target.value; fire('change', { complete: /.+@.+\\..+/.test(v), value: { email: v } }); });
                return;
              }
              host.innerHTML = '<div class="stub-' + type + '" style="border:1px solid #d9d9d9;border-radius:10px;padding:12px;font:14px system-ui;color:#444">' +
                (type === 'payment' ? 'Card  4242 4242 4242 4242   12/30   123   (Stripe test stub)' : 'Pat Buyer<br>2 Elm St<br>Denver, CO 80202') + '</div>';
              if (type === 'address') { window.__stubFillAddr = () => fire('change', { complete: true, value: el.value }); if (!window.__stubAddrEmpty) setTimeout(window.__stubFillAddr, 300); }
              if (type === 'payment') setTimeout(() => window.__stubLoadError ? fire('loaderror', { error: { type: 'api_error', code: 'stub_load_failed' } }) : fire('ready', {}), 150);
              // The buyer filling the card (2026-12-21: Pay waits for it). __stubCardEmpty leaves it empty;
              // __stubFillCard() fills it later.
              if (type === 'payment') { window.__stubFillCard = () => fire('change', { complete: true }); if (!window.__stubCardEmpty) setTimeout(window.__stubFillCard, 200); } },
            on(ev, f) { (handlers[ev] = handlers[ev] || []).push(f); },
            unmount() { el.mounted = null; },
            value: { name: 'Pat Buyer', address: { line1: '2 Elm St', city: 'Denver', state: 'CO', postal_code: '80202', country: 'US' } },
            async getValue() { return { complete: true, value: el.value }; } };
          els.created.push(el);
          return el;
        } };
    },
    async confirmPayment(args) {
      const secret = args.clientSecret || (window.__stripeStub.elements.map((e) => e.opts.clientSecret).filter(Boolean).pop());
      const pi = String(secret).split('_secret_')[0];
      window.__stripeStub.confirms.push({ pi, params: args.confirmParams, deferred: !!args.clientSecret });
      const r = await fetch('/__stub/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pi, shipping: args.confirmParams && args.confirmParams.shipping,
          form: args.clientSecret ? { obo: args.elements.__opts.onBehalfOf || null, amount: args.elements.__opts.amount, currency: args.elements.__opts.currency, types: args.elements.__opts.paymentMethodTypes || null } : null }) }).then((x) => x.json());
      if (r.error) return { error: r.error };
      return { paymentIntent: r.paymentIntent };
    } };
};`;

async function mkUser(email, extra, profile, opts) {
  const u = await admin.auth().createUser({email, password: "qa-pass-123456", emailVerified: true, displayName: (profile && profile.displayName) || "QA", ...(opts || {})});
  await db.doc("users/" + u.uid).set({displayName: (profile && profile.displayName) || "QA", ...(extra || {})});
  if (profile) await db.doc("profiles/" + u.uid).set(profile);
  return {uid: u.uid, email};
}
async function mkListing(id, o) {
  await db.doc("listings/" + id).set({status: "active", quantity: 1, quantitySold: 0, condition: "Very Good",
    photos: ["https://firebasestorage.googleapis.com/v0/b/x/o/listings%2F" + id + ".jpg?alt=media"],
    createdAt: admin.firestore.Timestamp.fromMillis(Date.now() - Math.floor(Math.random() * 1e5)), ...o});
}
const CPI = `http://127.0.0.1:${PORT}/${PROJECT}/us-central1/createPaymentIntent`;
async function cpi(body, headers) {
  const r = await realFetch(CPI, {method: "POST", headers: {"Content-Type": "application/json", ...(headers || {})}, body: JSON.stringify(body)});
  let j = {}; try { j = await r.json(); } catch (_e) {}
  return {status: r.status, body: j};
}
const triggerCreated = (fn, params, data) => fn.run({params, data: {data: () => data, id: Object.values(params)[0]}});
const triggerUpdated = (fn, params, before, after) => fn.run({params, data: {before: {data: () => before}, after: {data: () => after}}});

(async () => {
  await new Promise((r) => app.listen(PORT, "127.0.0.1", r));
  const FROM = {name: "Shop", street1: "1 Main St", city: "Austin", state: "TX", zip: "78701", country: "US"};
  const seller = await mkUser("seller-ready@example.test", {stripeAccountId: "acct_stub_s", stripeChargesEnabled: true, shippingFrom: FROM}, {displayName: "Ready Golf", chargesReady: true});
  const unready = await mkUser("seller-unready@example.test", {}, {displayName: "Unready Golf"});
  const existing = await mkUser("existing.buyer@example.test", {}, {displayName: "Existing Buyer"});
  await mkListing("gPolo", {sellerId: seller.uid, title: "QA Peter Millar Polo", brand: "Peter Millar", cat: "apparel", ask: 40});
  await mkListing("gHat", {sellerId: seller.uid, title: "QA Titleist Hat", brand: "Titleist", cat: "apparel", ask: 25});
  await mkListing("gDriver", {sellerId: seller.uid, title: "QA TaylorMade Qi10 Driver", brand: "TaylorMade", cat: "clubs", specCategory: "driver", ask: 300});
  await mkListing("gUnready", {sellerId: unready.uid, title: "QA Shirt (seller not set up)", brand: "FootJoy", cat: "apparel", ask: 30});
  await mkListing("gSigned", {sellerId: seller.uid, title: "QA Glove", brand: "FootJoy", cat: "accessories", ask: 20});
  await mkListing("gSigned2", {sellerId: seller.uid, title: "QA Towel", brand: "Titleist", cat: "accessories", ask: 18});

  // ── Server-only money gates (BEFORE the browser) ──
  {
    let r = await cpi({guest: true, quoteOnly: false, listingId: "gUnready", email: "g1@example.test", age18: true, shippingAware: true}, {"x-test-ip": "198.51.100.1"});
    check("gate: guest on non-charges-ready seller → 409", r.status === 409, r);
    const lu = (await db.doc("listings/gUnready").get()).data();
    check("gate: 409 leaves no hold", lu.status === "active" && !lu.pendingBuyer && !(lu.quantityReserved > 0), lu);
    r = await cpi({guest: true, listingId: "gHat", email: "g1@example.test", age18: true, shippingAware: true, quantity: 5}, {"x-test-ip": "198.51.100.1"});
    check("gate: qty clamp (5 of 1) → 409", r.status === 409 && /Only 1 available/.test(r.body.error), r);
    r = await cpi({guest: true, listingId: "gHat", email: "Seller-Ready+alt@Example.test", age18: true, shippingAware: true}, {"x-test-ip": "198.51.100.1"});
    check("gate: self-purchase by seller email (+tag, case) → 400", r.status === 400 && /own listing/.test(r.body.error), r);
    r = await cpi({guest: true, listingId: "gHat", email: "g2@example.test", shippingAware: true}, {"x-test-ip": "198.51.100.1"});
    check("gate: guest without 18+ → 412 age-required", r.status === 412 && r.body.error === "age-required", r);
    r = await cpi({guest: true, listingId: "gHat", email: "not-an-email", age18: true}, {"x-test-ip": "198.51.100.1"});
    check("gate: invalid email → 400", r.status === 400, r);
    r = await cpi({listingId: "gHat"}, {"x-test-ip": "198.51.100.1"});
    check("gate: no auth and not guest → 401 (signed-in path unchanged)", r.status === 401, r);
    r = await cpi({guest: true, listingId: "gHat", offerId: "o1", email: "g3@example.test", age18: true}, {"x-test-ip": "198.51.100.1"});
    check("gate: guests can't pay offers → 400", r.status === 400, r);
    r = await cpi({guest: true, quoteOnly: true, listingId: "gHat", shippingAware: true}, {"x-test-ip": "198.51.100.1"});
    check("quote: no email needed, no hold, no PI", r.status === 200 && r.body.quoteOnly && r.body.itemCents === 2500 && S.calls.filter((c) => c.op === "pi.create").length === 0, r.body);
    const lh = (await db.doc("listings/gHat").get()).data();
    check("quote: listing untouched", lh.status === "active" && !lh.pendingBuyer, {status: lh.status});
    // Rate limit: 5 creates / 10 min per IP. Use an isolated IP and real holds on gDriver-like items would interfere, so use distinct listings.
    for (let i = 0; i < 5; i++) await mkListing("gRl" + i, {sellerId: seller.uid, title: "QA RL " + i, brand: "x", cat: "apparel", ask: 10});
    const st = [];
    for (let i = 0; i < 5; i++) st.push((await cpi({guest: true, listingId: "gRl" + i, email: `rl${i}@example.test`, age18: true, shippingAware: true}, {"x-test-ip": "192.0.2.77"})).status);
    await mkListing("gRl5", {sellerId: seller.uid, title: "QA RL 5", brand: "x", cat: "apparel", ask: 10});
    const sixth = await cpi({guest: true, listingId: "gRl5", email: "rl5@example.test", age18: true, shippingAware: true}, {"x-test-ip": "192.0.2.77"});
    check("abuse: 5 guest checkouts per IP per 10 min, 6th → 429", st.every((s) => s === 200) && sixth.status === 429, {st, sixth: sixth.status});
    const otherIp = await cpi({guest: true, listingId: "gRl5", email: "rl5@example.test", age18: true, shippingAware: true}, {"x-test-ip": "192.0.2.78"});
    check("abuse: other IP unaffected", otherIp.status === 200, otherIp.status);
    const emailSt = [];
    for (let i = 0; i < 6; i++) { await mkListing("gEm" + i, {sellerId: seller.uid, title: "QA EM " + i, brand: "x", cat: "apparel", ask: 10});
      emailSt.push((await cpi({guest: true, listingId: "gEm" + i, email: "same.email@example.test", age18: true, shippingAware: true}, {"x-test-ip": "192.0.2." + (100 + i)})).status); }
    check("abuse: 5 per email per hour across IPs, 6th → 429", emailSt.slice(0, 5).every((s) => s === 200) && emailSt[5] === 429, emailSt);
    const guestPis = S.calls.filter((c) => c.op === "pi.create" && c.p.metadata && c.p.metadata.guest === "1");
    const one = guestPis[0] && guestPis[0].p;
    check("guest PI: card+link types, receipt to guest email, destination charge kept",
        one && JSON.stringify(one.payment_method_types) === '["card","link"]' && !one.automatic_payment_methods &&
        one.receipt_email === "rl0@example.test" && one.transfer_data.destination === "acct_stub_s" && one.on_behalf_of === "acct_stub_s", one && {types: one.payment_method_types, r: one.receipt_email});
    check("guest PI metadata: guest buyer id, no uid", one && G.isGuestBuyerId(one.metadata.buyerId) && one.metadata.buyerEmail === "rl0@example.test", one && one.metadata);
  }

  // ── Browser ──
  const {chromium} = require(path.join(REPO, "node_modules/playwright"));
  const sharp = require(path.join(FN, "node_modules/sharp"));
  const jpg = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#0f3d2e"/><text x="300" y="310" font-family="Helvetica" font-size="40" font-weight="700" fill="#F3ECDB" text-anchor="middle">TeeBox QA</text></svg>`)).jpeg().toBuffer();
  const browser = await chromium.launch();
  async function newCtx(o) {
    const ctx = await browser.newContext({bypassCSP: true, ...(o || {})});
    await ctx.addInitScript(({port, auth, fsPort}) => { window.__TB_TEST_EMU = {port, auth, fsPort}; try { localStorage.setItem("tb_dnsps", "1"); } catch (_e) {} },
        {port: PORT, auth: "http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST, fsPort: Number(process.env.FIRESTORE_EMULATOR_HOST.split(":")[1])});
    const nav = [];
    await ctx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return route.continue();
      if (u.hostname === "js.stripe.com") return route.fulfill({status: 200, contentType: "text/javascript", body: STRIPE_JS});
      if (u.hostname === "firebasestorage.googleapis.com") return route.fulfill({status: 200, contentType: "image/jpeg", body: jpg});
      if (["www.gstatic.com", "fonts.googleapis.com", "fonts.gstatic.com"].includes(u.hostname)) return route.continue();
      nav.push(route.request().url());
      return route.abort();
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    return {ctx, page, errors, nav};
  }
  const M = {viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, deviceScaleFactor: 2};
  const boot = async (page, q) => {
    await page.goto(`http://127.0.0.1:${PORT}/${q || ""}`);
    await page.click('[data-action="welcome-skip"]', {timeout: 6000}).catch(() => {});
    await page.waitForFunction(() => window.__actions && window.__actions["guest-pay"] && window.PRODUCTS && window.PRODUCTS.length > 0, null, {timeout: 30000});
  };
  const shot = (page, n) => page.screenshot({path: path.join(OUT, n + ".png")});

  // ── 2026-12-19 wallet, option A: the sheet shows a ZIP estimate; Pay charges the street-address rate ──
  {
    const W = [["60448", "Mokena", "IL"], ["98104", "Seattle", "WA"], ["33101", "Miami", "FL"]];
    let n = 0;
    for (const [zip, city, state] of W) {
      const id = "gW" + zip;
      await mkListing(id, {sellerId: seller.uid, title: "QA Live-rate item " + zip, brand: "Ping", cat: "other", ask: 80});
      const ip = {"x-test-ip": "198.51.100." + (120 + n++)};
      const [lo, hi] = WALLET_RATES[zip].map((x) => Math.round(Number(x) * 100));
      const full = {name: "Wallet Buyer", address: {line1: "12 Elm St", city, state, postal_code: zip, country: "US"}};
      const card = await cpi({guest: true, quoteOnly: true, listingId: id, shippingAware: true, shipTo: full}, ip);
      check(`wallet ${zip}: control — the full street address prices higher (${hi} vs ${lo})`, card.status === 200 && card.body.shippingCents === hi, card.body);
      const sheet = await cpi({guest: true, quoteOnly: true, walletQuote: true, listingId: id, shippingAware: true,
        shipTo: {address: {city, state, postal_code: zip, country: "US"}}}, ip);
      check(`wallet ${zip}: sheet re-priced for ${city} ${state} and the quote saved`, sheet.status === 200 && sheet.body.shippingCents === lo &&
        sheet.body.amountCents === 8000 + lo && /^wq_[a-f0-9]{24}$/.test(sheet.body.walletQuoteId || ""), sheet.body);
      const pay = await cpi({guest: true, listingId: id, email: `w${zip}@example.test`, age18: true, shippingAware: true, shipTo: full,
        walletQuoteId: sheet.body.walletQuoteId, ageConfirmVersion: "co-2026-12-19"}, ip);
      check(`wallet ${zip}: Pay charges the full street-address rate (${hi}), even when the old sheet quote id is sent — TeeBox absorbs nothing`, pay.status === 200 &&
        pay.body.amountCents === 8000 + hi && pay.body.shippingCents === hi, pay.body);
      if (zip === "60448") {
        await realFetch(`http://127.0.0.1:${PORT}/__stub/confirm`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({pi: pay.body.paymentIntentId})});
        const ow = (await db.doc("orders/" + pay.body.paymentIntentId).get()).data();
        check("wallet order: shipping split is the street-address rate the buyer paid", ow && ow.shippingCarrierCents === hi && ow.shippingParcelKey === "default", ow && {c: ow.shippingCarrierCents});
        const ac = ow && ow.buyerAgeConfirm;
        check("order logs the 18+/Terms confirmation: wording version, text, Pay-tap time", ac && ac.version === "co-2026-12-19" &&
          /18 or older and agree to the Terms/.test(ac.text) && ac.how === "pay_tap" && ac.at && Math.abs(ac.at.toMillis() - Date.now()) < 120000, ac);
      }
    }
    // A saved quote only counts for the place it priced: a different ZIP at Pay → full-address quote.
    await mkListing("gWx", {sellerId: seller.uid, title: "QA Live-rate item X", brand: "Ping", cat: "other", ask: 80});
    const ipx = {"x-test-ip": "198.51.100.130"};
    const sx = await cpi({guest: true, quoteOnly: true, walletQuote: true, listingId: "gWx", shippingAware: true, shipTo: {address: {city: "Mokena", state: "IL", postal_code: "60448", country: "US"}}}, ipx);
    const px = await cpi({guest: true, listingId: "gWx", email: "wx@example.test", age18: true, shippingAware: true, walletQuoteId: sx.body.walletQuoteId,
      shipTo: {name: "Wallet Buyer", address: {line1: "1 Pike St", city: "Seattle", state: "WA", postal_code: "98104", country: "US"}}}, ipx);
    check("wallet: another ZIP at Pay is priced from the real address", px.status === 200 && px.body.shippingCents === 912, px.body);
    await mkListing("gWy", {sellerId: seller.uid, title: "QA Live-rate item Y", brand: "Ping", cat: "other", ask: 80});
    const bad = await cpi({guest: true, quoteOnly: true, walletQuote: true, listingId: "gWy", shippingAware: true, shipTo: {address: {city: "Toronto", state: "ON", postal_code: "M5V", country: "CA"}}}, ipx);
    check("wallet: non-US destination refused in the sheet", bad.status === 400, bad.body);
  }

  // 0. Staged rollout: flag off → no guest path; ?guestco=1 → on for that session
  await db.doc("config/features").set({guestCheckout: false});
  const Z = await newCtx(M);
  await boot(Z.page, "?listing=gPolo");
  await Z.page.waitForSelector("#detailBuyNowBtn", {state: "visible", timeout: 15000});
  await Z.page.waitForTimeout(1500);
  check("rollout: flag off + no param → guest checkout NOT offered", !(await Z.page.evaluate(() => window.tbGuestCheckoutEligible())));
  await Z.page.click("#detailBuyNowBtn");
  await Z.page.waitForTimeout(1500);
  check("rollout: flag off → Buy goes to the sign-in sheet (today's flow)", await Z.page.evaluate(() => document.getElementById("authSheetBackdrop").classList.contains("open")));
  const Zt = await newCtx(M);
  await boot(Zt.page, "?guestco=1&listing=gPolo");
  await Zt.page.waitForTimeout(1500);
  check("rollout: ?guestco=1 → guest checkout on for that session", await Zt.page.evaluate(() => window.tbGuestCheckoutEligible() && sessionStorage.getItem("tb_guestco") === "1"));
  await db.doc("config/features").set({guestCheckout: true});

  // 1. Guest on mobile web: Buy → guest sheet, no sign-up wall, no hold
  const A = await newCtx(M);
  // A device the old staff flag had switched off, on a Test Events link (2026-12-16).
  await A.ctx.addInitScript(() => { try { localStorage.setItem("tb_meta_internal", "1"); } catch (_e) {} });
  await boot(A.page, "?listing=gPolo&utm_source=facebook&utm_campaign=catalog&meta_test=TEST12345");
  await A.page.waitForSelector("#detailBuyNowBtn", {state: "visible", timeout: 15000});
  const piBefore = S.calls.filter((c) => c.op === "pi.create").length;
  await A.page.click("#detailBuyNowBtn");
  await A.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000});
  const authOpen = await A.page.evaluate(() => document.getElementById("authSheetBackdrop").classList.contains("open"));
  check("guest: Buy opens checkout, not the sign-up sheet", !authOpen && await A.page.evaluate(() => document.getElementById("checkoutBackdrop").classList.contains("open")));
  check("guest: email + age rows shown", await A.page.evaluate(() => !document.getElementById("guestCoRows").hidden && document.getElementById("checkoutAgeRow").style.display !== "none"));
  check("guest: opening the sheet creates no PaymentIntent", S.calls.filter((c) => c.op === "pi.create").length === piBefore);
  const lp = (await db.doc("listings/gPolo").get()).data();
  check("guest: opening the sheet holds nothing", lp.status === "active" && !lp.pendingBuyer, {status: lp.status});
  const deferred = await A.page.evaluate(() => { const e = window.__stripeStub.elements.slice(-1)[0]; return e && e.opts; });
  check("guest: deferred Elements (mode payment, card+link, $50 = 40 + 10 apparel ship)", deferred && deferred.mode === "payment" && !deferred.clientSecret && JSON.stringify(deferred.paymentMethodTypes) === '["card","link"]' && deferred.amount === 5000, deferred && {mode: deferred.mode, amount: deferred.amount});
  const payOpts = await A.page.evaluate(() => { const e = window.__stripeStub.elements.filter((x) => x.opts.mode).pop(); const p = e && e.created.find((c) => c.type === "payment"); return p && p.o; });
  // 2026-12-19: guest wallets moved to the Express Checkout button at the top; the card form is card-only.
  check("guest: Link save box is off, card form is card-only (wallets in the express button)", payOpts && payOpts.wallets.link === "never" && payOpts.wallets.applePay === "never" && payOpts.wallets.googlePay === "never", payOpts);
  await A.page.waitForTimeout(500);
  check("guest: Pay waits for email", /Enter your email/.test(await A.page.textContent("#payBtn")));
  await shot(A.page, "F-guest-sheet-390-empty");
  await A.page.fill("#stubEmail", "new.guest@example.test");
  await A.page.waitForTimeout(150);
  // 2026-12-19: no 18+ box — the “By paying, you confirm you're 18 or older and agree to the Terms” line beside Pay.
  check("guest: no 18+ box; the By-paying line with a Terms link sits above Pay", await A.page.evaluate(() => {
    const row = document.getElementById("checkoutAgeRow"); const r = row.getBoundingClientRect(); const b = document.getElementById("payBtn").getBoundingClientRect();
    const a = row.querySelector('a[href="/terms.html"]');
    return !document.getElementById("checkoutAge18Checkbox") && /By paying, you confirm you’re 18 or older and agree to the Terms/.test(row.textContent) && !!a && r.bottom <= b.top + 1 && b.top - r.bottom < 30; }));
  const payLabel = await A.page.textContent("#payBtn");
  check("guest: Pay enabled with server total", payLabel.trim() === "Pay $50.00" && !(await A.page.isDisabled("#payBtn")), payLabel);
  await shot(A.page, "F-guest-sheet-390-ready");
  await A.page.click("#payBtn");
  await A.page.waitForFunction(() => document.getElementById("coDoneBackdrop") && document.getElementById("coDoneBackdrop").classList.contains("open"), null, {timeout: 15000});
  await A.page.waitForTimeout(900);
  await shot(A.page, "F-guest-success-390");
  const gp = S.calls.filter((c) => c.op === "pi.create").slice(-1)[0];
  check("guest pay: PI created at Pay with hold", gp && gp.p.metadata.listingId === "gPolo" && gp.p.amount === 5000, gp && {amount: gp.p.amount});
  const confirm = await A.page.evaluate(() => window.__stripeStub.confirms.slice(-1)[0]);
  check("guest pay: confirmed with the new clientSecret (deferred)", confirm && confirm.deferred && confirm.pi === gp.id, confirm);
  const orderId = gp.id;
  let order = (await db.doc("orders/" + orderId).get()).data();
  check("order: written with buyer email, guest flag, guest buyer id", order && order.buyerEmail === "new.guest@example.test" && order.guestCheckout === true && G.isGuestBuyerId(order.buyerId) && order.status === "paid",
      order && {buyerEmail: order.buyerEmail, buyerId: order.buyerId});
  check("meta: guest checkout passes the test code to the order", gp.p.metadata.capiTestCode === "TEST12345" && order.capiTestCode === "TEST12345", {md: gp.p.metadata.capiTestCode, order: order && order.capiTestCode});
  const fbPurchase = await A.page.evaluate(() => (window.__fbqPending || []).filter((e) => e[1] === "Purchase"));
  check("meta: browser Purchase fires once, staff flag ignored, same id as the server's", fbPurchase.length === 1 && fbPurchase[0][3].eventID === "purchase_" + orderId && fbPurchase[0][2].value === 40, fbPurchase);
  const gSeller = order.sellerId;
  check("seller: sold count goes up at a guest payment", (await db.doc("profiles/" + gSeller).get()).data().salesCount === (await db.collection("orders").where("sellerId", "==", gSeller).where("status", "==", "paid").get()).size);
  check("listing: sold after guest payment", (await db.doc("listings/gPolo").get()).data().status === "sold");
  const successNote = await A.page.textContent("#coDoneBackdrop");
  check("success sheet: receipt emailed to the guest, what happens next, no View Order button", /new\.guest@example\.test/.test(successNote) && /What happens next/.test(successNote) && !(await A.page.$('#coDoneBackdrop [data-action="view-my-orders"]')), successNote.replace(/\s+/g, " ").slice(0, 200));

  // 2. Emails reach the guest (confirmation with claim link, shipped, delivered, dispute)
  MAIL.length = 0;
  await triggerCreated(fns.onOrderCreatedEmail, {orderId}, order);
  const conf = MAIL.find((m) => m.to === "new.guest@example.test" || (Array.isArray(m.to) && m.to.includes("new.guest@example.test")));
  const html = conf && (conf.html || "");
  const claimM = /https:\/\/teeboxmarket\.com\/\?claim=([A-Za-z0-9_-]+)/.exec(html || "");
  check("email: confirmation sent to the guest", !!conf, MAIL.map((m) => ({to: m.to, s: m.subject})));
  check("email: confirmation carries the one-time claim link", !!claimM);
  check("email: seller still gets their order email", MAIL.some((m) => [].concat(m.to).includes("seller-ready@example.test")));
  fs.writeFileSync(path.join(OUT, "F-email-confirmation.html"), html || "");
  const sellerTok = await (async () => { const t = await admin.auth().createCustomToken(seller.uid); const r = await realFetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({token: t, returnSecureToken: true})}); return (await r.json()).idToken; })();
  MAIL.length = 0;
  const shipRes = await realFetch(`http://127.0.0.1:${PORT}/${PROJECT}/us-central1/markOrderShipped`, {method: "POST", headers: {"Content-Type": "application/json", Authorization: "Bearer " + sellerTok},
    body: JSON.stringify({data: {orderId, carrier: "USPS", trackingNumber: "9400100000000000000000"}})});
  check("email: shipped → guest", shipRes.status === 200 && MAIL.some((m) => [].concat(m.to).includes("new.guest@example.test")), {status: shipRes.status, mail: MAIL.map((m) => m.to)});
  order = (await db.doc("orders/" + orderId).get()).data();
  MAIL.length = 0;
  await triggerUpdated(fns.onOrderShippingStatusEmail, {orderId}, order, {...order, shippingStatus: "out_for_delivery"});
  check("email: out for delivery → guest (the buyer's delivery-stage email; prod has no buyer 'delivered' email, neutered r118)", MAIL.some((m) => [].concat(m.to).includes("new.guest@example.test")), MAIL.map((m) => m.to));
  MAIL.length = 0;
  await triggerCreated(fns.onDisputeOpenedEmail, {disputeId: "dsp_1"}, {orderId, reason: "not_as_described"});
  check("email: dispute → guest", MAIL.some((m) => [].concat(m.to).includes("new.guest@example.test")), MAIL.map((m) => m.to));

  // 3. Claim (new email): one tap → account created, order attached, signed in
  const B = await newCtx(M);
  const bLog = [];
  B.page.on("console", (m) => bLog.push(m.type() + ": " + m.text().slice(0, 300)));
  await B.page.addInitScript(() => { const orig = history.replaceState.bind(history);
    history.replaceState = function (s, ti, u) { if (location.search.includes("claim=")) console.warn("[strip] " + u + " :: " + new Error().stack.split("\n").slice(2, 5).join(" | ")); return orig(s, ti, u); };
    window.addEventListener("error", (e) => console.warn("[winerr] " + e.message)); window.addEventListener("unhandledrejection", (e) => console.warn("[rej] " + (e.reason && e.reason.message))); });
  B.page.on("requestfailed", (r) => bLog.push("FAILED " + r.method() + " " + r.url().slice(0, 120) + " :: " + (r.failure() && r.failure().errorText)));
  B.page.on("response", (r) => { if (/claim/i.test(r.url())) bLog.push("RESP " + r.status() + " " + r.url().slice(0, 100)); });
  B.page.on("request", (r) => { if (/claim/i.test(r.url())) bLog.push("REQ " + r.method() + " " + r.url().slice(0, 150)); });
  await B.page.goto(`http://127.0.0.1:${PORT}/?claim=${claimM ? claimM[1] : "x"}`);
  await B.page.waitForFunction(() => window.CURRENT_USER && window.CURRENT_USER.email, null, {timeout: 20000}).catch(() => {});
  const signedAs = await B.page.evaluate(() => window.CURRENT_USER && window.CURRENT_USER.email);
  await B.page.waitForTimeout(2600);
  await shot(B.page, "F-claim-new-390");
  console.log("B console:", JSON.stringify(bLog.filter((l) => /claim|error|Error|toast|warn|FAILED|RESP/i.test(l)).slice(0, 10)));
  console.log("B aborted:", JSON.stringify(B.nav.slice(0, 8)));
  console.log("B toast:", await B.page.evaluate(() => { const t = document.querySelector(".toast, #toast, .tb-toast"); return t ? t.textContent : null; }));
  const newUser = await admin.auth().getUserByEmail("new.guest@example.test").catch(() => null);
  order = (await db.doc("orders/" + orderId).get()).data();
  check("claim (new): account created, email verified, name from shipping", newUser && newUser.emailVerified && newUser.displayName === "Pat Buyer", newUser && {v: newUser.emailVerified, n: newUser.displayName});
  check("claim (new): browser signed in as that account", signedAs === "new.guest@example.test", signedAs);
  check("claim (new): order moved to the account", newUser && order.buyerId === newUser.uid && order.claimedFromGuestId, {buyerId: order.buyerId});
  check("claim (new): url param stripped", !(await B.page.evaluate(() => location.search.includes("claim="))));
  const reuse = await realFetch(`http://127.0.0.1:${PORT}/${PROJECT}/us-central1/claimGuestOrder`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({data: {token: claimM[1]}})});
  check("claim: link is single-use", reuse.status === 400, reuse.status);

  // 4. Claim (existing account): order NOT attached on trust; attached after tap
  const r4 = await cpi({guest: true, listingId: "gDriver", email: "Existing.Buyer@example.test", age18: true, shippingAware: true,
    shipTo: {name: "Existing Buyer", address: {line1: "9 Oak Ave", city: "Denver", state: "CO", postal_code: "80202", country: "US"}}}, {"x-test-ip": "198.51.100.44"});
  // 2026-11-21: $300 item > $100 → shipping protection 1.25% = $3.75 rides the shipping line.
  // 2026-12-24: a driver ships flat ($14, was $10) + protection 1.25% = $3.75.
  check("flat club guest: driver priced at create (300 + 14.00 flat + 3.75 protection)", r4.status === 200 && r4.body.amountCents === 31775 &&
    r4.body.carrierCents === 1400 && r4.body.protectionCents === 375 && r4.body.shippingCents === 1775 && r4.body.shippingMethod === "flat" && !r4.body.shippingPending, r4.body);
  await realFetch(`http://127.0.0.1:${PORT}/__stub/confirm`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({pi: r4.body.paymentIntentId})});
  const o4 = (await db.doc("orders/" + r4.body.paymentIntentId).get()).data();
  check("existing email: order stays on the guest id until the tap", o4 && G.isGuestBuyerId(o4.buyerId) && o4.buyerId !== existing.uid, o4 && o4.buyerId);
  check("order keeps the shipping split + the box the label uses", o4 && o4.shippingCarrierCents === 1400 && o4.shippingProtectionCents === 375 &&
    o4.insuredValueCents === 30000 && o4.shippingParcelKey === "clubs:wood48", o4 && {c: o4.shippingCarrierCents, p: o4.shippingProtectionCents, k: o4.shippingParcelKey});
  MAIL.length = 0;
  await triggerCreated(fns.onOrderCreatedEmail, {orderId: r4.body.paymentIntentId}, o4);
  const m4 = MAIL.find((m) => [].concat(m.to).includes("existing.buyer@example.test"));
  const t4 = m4 && /\?claim=([A-Za-z0-9_-]+)/.exec(m4.html || "");
  const C = await newCtx(M);
  await C.page.goto(`http://127.0.0.1:${PORT}/?claim=${t4 ? t4[1] : "x"}`);
  await C.page.waitForFunction(() => window.CURRENT_USER && window.CURRENT_USER.email, null, {timeout: 20000}).catch(() => {});
  const signed4 = await C.page.evaluate(() => window.CURRENT_USER && window.CURRENT_USER.uid);
  const o4b = (await db.doc("orders/" + r4.body.paymentIntentId).get()).data();
  check("existing email: after the tap the order is on the existing account, signed in as it", o4b.buyerId === existing.uid && signed4 === existing.uid, {buyerId: o4b.buyerId, signed4});
  const users = (await admin.auth().listUsers(1000)).users.filter((u) => u.email === "existing.buyer@example.test");
  check("existing email: no duplicate account", users.length === 1);

  // 5. Signed-in buyer: unchanged except the 18+ box is up front (no refusal)
  const D = await newCtx(M);
  const signedBuyer = await mkUser("signed.buyer@example.test", {}, {displayName: "Signed Buyer"});
  await boot(D.page, "?listing=gSigned&meta_test=TEST12345");
  await D.page.evaluate(async () => { for (let i = 0; i < 50 && !window.__emuSignIn; i++) await new Promise((r) => setTimeout(r, 100)); });
  const tokS = await admin.auth().createCustomToken(signedBuyer.uid);
  await D.page.evaluate(async (t) => { await window.signInWithCustomToken(window.__tbAuthForTest || (await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-auth.js")).getAuth(), t); }, tokS);
  await D.page.waitForFunction(() => window.CURRENT_USER, null, {timeout: 15000});
  await admin.auth().updateUser(signedBuyer.uid, {emailVerified: false});
  const phStub = () => { window.__ph = []; window.posthog = new Proxy({ capture: (n, p) => window.__ph.push([n, p]), get_distinct_id: () => "ph_test" }, { get: (t, k) => (k in t ? t[k] : () => {}) }); };
  await D.page.evaluate(phStub);
  await D.page.evaluate(() => window.openCheckout("gSigned", 1));
  await D.page.waitForFunction(() => { const b = document.getElementById("payBtn"); return b && /^Pay \$/.test(b.textContent) && !b.disabled; }, null, {timeout: 15000});
  const sp = S.calls.filter((c) => c.op === "pi.create").slice(-1)[0];
  check("signed-in, email not verified: payment form loads at once (one PI, real uid)", sp && sp.p.automatic_payment_methods && sp.p.metadata.buyerId === signedBuyer.uid && !sp.p.metadata.guest, sp && sp.p.metadata);
  check("meta: signed-in checkout passes the test code", sp && sp.p.metadata.capiTestCode === "TEST12345", sp && sp.p.metadata.capiTestCode);
  await D.page.waitForTimeout(1200); // the sheet slides in
  const boxAt = await D.page.evaluate(() => { const c = document.querySelector("#checkoutAgeRow .co-consent"), r = c.getBoundingClientRect(), b = document.getElementById("payBtn").getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return {shown: r.width > 0 && !!top && c.contains(top), above: r.bottom <= b.top, gap: Math.round(b.top - r.bottom), inView: r.top >= 0 && r.bottom <= innerHeight,
      banner: (() => { const v = document.getElementById("verifyEmailBanner"); return v ? getComputedStyle(v).display : "none"; })()}; });
  check("By-paying line: on screen, uncovered, right above Pay; verify banner not over checkout", boxAt.shown && boxAt.above && boxAt.gap < 40 && boxAt.inView && boxAt.banner === "none", boxAt);
  check("signed-in PI carries the wording version for the order", sp && sp.p.metadata.ageConfirmVersion === "co-2026-12-19", sp && sp.p.metadata.ageConfirmVersion);
  await shot(D.page, "A3-age-inline-390");
  const c0 = await D.page.evaluate(() => window.__stripeStub.confirms.length);
  await D.page.click("#payBtn");
  await D.page.waitForFunction((n) => window.__stripeStub.confirms.length > n, c0, {timeout: 15000});
  const sd = (await db.doc("users/" + signedBuyer.uid).get()).data();
  check("one tap on Pay: 18+ recorded by the server before payment, no box", !!(sd && sd.buyerAge18At));
  {
    const ev = await D.page.evaluate(() => window.__ph.map(([n, p]) => ({n, path: p.path, device: p.device, app: p.app, listingId: p.listingId})));
    const got = (n) => ev.find((e) => e.n === n);
    check("events (signed-in): sheet shown → payment form ready → Pay tapped, in that order", ["checkout_sheet_shown", "payment_form_ready", "pay_tapped"].every(got) &&
      ev.findIndex((e) => e.n === "checkout_sheet_shown") < ev.findIndex((e) => e.n === "payment_form_ready") && ev.findIndex((e) => e.n === "payment_form_ready") < ev.findIndex((e) => e.n === "pay_tapped"), ev.map((e) => e.n));
    check("events carry device, app/web and the listing id", ["checkout_sheet_shown", "payment_form_ready", "pay_tapped"].every((n) => got(n) && ["android", "iphone", "desktop"].includes(got(n).device) && got(n).app === "web" && got(n).listingId === "gSigned") &&
      got("payment_form_ready").path === "signed_in", ev.filter((e) => /sheet|form|pay_t/.test(e.n)));
  }
  await D.page.waitForTimeout(1500);
  {
    const oq = await db.collection("orders").where("buyerId", "==", signedBuyer.uid).get();
    check("unverified buyer's order exists", oq.size === 1);
    const ac = oq.size && oq.docs[0].data().buyerAgeConfirm;
    check("signed-in order logs the 18+/Terms wording + time", ac && ac.version === "co-2026-12-19" && ac.how === "payment_succeeded" && !!ac.at, ac);
    const od = oq.docs[0]; const m0 = MAIL.length;
    await fns.onOrderCreatedEmail.run({params: {orderId: od.id}, data: {data: () => od.data()}});
    const mine = MAIL.slice(m0).find((m) => [].concat(m.to).includes("signed.buyer@example.test"));
    check("order email asks an unverified buyer to confirm their email", !!mine && /confirm your email/i.test(String(mine.html || mine.text || "")), mine && mine.subject);
  }
  await D.page.evaluate(() => window.closeCheckoutDirect());
  const nPi = S.calls.filter((c) => c.op === "pi.create").length;
  await D.page.evaluate(() => window.openCheckout("gSigned2", 1));
  await D.page.waitForFunction(() => { const b = document.getElementById("payBtn"); return b && /Pay/.test(b.textContent) && !b.disabled; }, null, {timeout: 15000});
  check("signed-in: second purchase still shows the By-paying line (it covers the Terms)", S.calls.filter((c) => c.op === "pi.create").length === nPi + 1 &&
    await D.page.evaluate(() => document.getElementById("checkoutAgeRow").style.display !== "none"));

  // 6. iOS app (is-native): no guest path, sign-up sheet as today
  const E = await newCtx(M);
  await boot(E.page, "?listing=gHat");
  await E.page.evaluate(() => document.body.classList.add("is-native"));
  check("native: guest checkout not eligible", !(await E.page.evaluate(() => window.tbGuestCheckoutEligible())));
  await E.page.click("#detailBuyNowBtn");
  await E.page.waitForTimeout(800);
  check("native: Buy opens the sign-up sheet (today's flow)", await E.page.evaluate(() => document.getElementById("authSheetBackdrop").classList.contains("open")));

  // 7. In-app browsers: Google hidden, Open in Safari/browser with listing + UTMs
  const UAS = {
    Facebook: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22B83 [FBAN/FBIOS;FBAV/490.0.0.39.106;FBBV/650000000;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/18.1;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5;FBRV/0]",
    Instagram: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22B83 Instagram 356.0.0.33.98 (iPhone15,2; iOS 18_1; en_US; en; scale=3.00; 1179x2556; 655093200)",
    Messenger: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22B83 [FBAN/MessengerForiOS;FBAV/482.0.0.53.109;FBBV/640000000;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/18.1]",
    TikTok: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22B83 musical_ly_37.2.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/en Region/US",
    FacebookAndroid: "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0.6668.100 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/485.0.0.70.77;]",
    Safari: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    Chrome: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
  };
  const detected = {};
  const F = await newCtx(M);
  await boot(F.page, "");
  for (const [k, ua] of Object.entries(UAS)) detected[k] = await F.page.evaluate((u) => window.tbIabName(u), ua);
  check("IAB detection on real UA strings", detected.Facebook === "Facebook" && detected.Instagram === "Instagram" && detected.Messenger === "Messenger" &&
    detected.TikTok === "TikTok" && detected.FacebookAndroid === "Facebook" && detected.Safari === null && detected.Chrome === null, detected);
  const I = await newCtx({...M, userAgent: UAS.Instagram});
  await boot(I.page, "?listing=gHat&utm_source=instagram&utm_medium=paid&utm_campaign=catalog_nov");
  await I.page.evaluate(() => window.openAuthSheet("signup", "to make an offer"));
  await I.page.waitForTimeout(900);
  const iab = await I.page.evaluate(() => ({google: document.getElementById("authSheetGoogle").hidden, box: !document.getElementById("authSheetIab").hidden,
    label: document.getElementById("authSheetIabBtnLabel").textContent, msg: document.getElementById("authSheetIabMsg").textContent}));
  check("IAB (Instagram): Google hidden, Open in Safari shown", iab.google && iab.box && iab.label === "Open in Safari", iab);
  await shot(I.page, "A2-iab-instagram-signup-390");
  const link = await I.page.evaluate(() => window.tbCurrentDeepLink());
  check("IAB: link carries listing + UTMs", /\?listing=gHat/.test(link) && /utm_source=instagram/.test(link) && /utm_campaign=catalog_nov/.test(link), link);
  I.nav.length = 0;
  const navP = I.page.waitForEvent("request", {predicate: (r) => /^x-safari-https:\/\/teeboxmarket\.com\/\?listing=gHat/.test(r.url()), timeout: 3000}).then((r) => r.url()).catch(() => null);
  await I.page.evaluate(() => window.tbOpenInBrowser());
  const navUrl = await navP || (await I.page.evaluate(() => location.href));
  check("IAB: Open in Safari navigates to x-safari-https://teeboxmarket.com/?listing=…&utm_…", /x-safari-https:\/\/teeboxmarket\.com\/\?listing=gHat/.test(String(navUrl)) || I.nav.some((u) => /x-safari-https/.test(u)), {navUrl, nav: I.nav.slice(0, 3)});
  const IG = await newCtx({...M, userAgent: UAS.Facebook});
  await boot(IG.page, "?listing=gHat&utm_source=facebook");
  await IG.page.evaluate(() => { window.__ph = []; window.posthog = new Proxy({ capture: (n, p) => window.__ph.push([n, p]), get_distinct_id: () => "ph_test" }, { get: (t, k) => (k in t ? t[k] : () => {}) }); });
  await IG.page.click("#detailBuyNowBtn");
  await IG.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000});
  check("IAB (Facebook): Buy goes to guest checkout with an Apple Pay hint", await IG.page.evaluate(() => !document.getElementById("guestIabHint").hidden));
  await IG.page.waitForTimeout(600);
  {
    const ev = await IG.page.evaluate(() => window.__ph.map(([n, p]) => ({n, path: p.path, device: p.device, app: p.app, iab: p.iab, listingId: p.listingId})));
    const r = ev.find((e) => e.n === "payment_form_ready"); const sh = ev.find((e) => e.n === "checkout_sheet_shown");
    check("events (guest, Facebook app on iPhone): sheet shown + payment form ready, with device/app/in-app browser/listing", !!sh && !!r && r.path === "guest" &&
      r.device === "iphone" && r.app === "web" && r.iab === "Facebook" && r.listingId === "gHat", ev.filter((e) => /sheet|form/.test(e.n)));
  }
  {
    const LE = await newCtx(M);
    await boot(LE.page, "?listing=gHat");
    await LE.page.evaluate(() => { window.__stubLoadError = true; window.__ph = []; window.posthog = new Proxy({ capture: (n, p) => window.__ph.push([n, p]), get_distinct_id: () => "ph_test" }, { get: (t, k) => (k in t ? t[k] : () => {}) }); });
    await LE.page.click("#detailBuyNowBtn");
    await LE.page.waitForTimeout(2500);
    const e = await LE.page.evaluate(() => (window.__ph.find(([n]) => n === "payment_form_error") || [null, null])[1]);
    check("events: a payment form that fails to load logs payment_form_error with the reason and listing", e && e.path === "guest" && e.stage === "load" && e.reason === "stub_load_failed" && e.listingId === "gHat", e);
    await LE.ctx.close();
  }
  // 2026-12-29: checkout is made ready when a guest opens the listing (Stripe
  // + the price, nothing held), and three things are logged that weren't:
  // typing started (which field, never the text), checkout closed (seconds
  // open, form loaded or not). Our own devices log none of it.
  {
    const T = await newCtx(M);
    const quotes = [];
    T.page.on("request", (r) => { if (/createPaymentIntent/.test(r.url()) && r.method() === "POST") { let b = {}; try { b = JSON.parse(r.postData() || "{}"); } catch (_e) {} quotes.push(!!b.quoteOnly); } });
    await boot(T.page, "?listing=gHat");
    await T.page.waitForFunction(() => window.__tbWarmState && window.__tbWarmState().id === "gHat" && window.__tbWarmState().stripe, null, {timeout: 15000}).catch(() => {});
    const before = await T.page.evaluate(() => ({warm: window.__tbWarmState(), open: document.getElementById("checkoutBackdrop").classList.contains("open")}));
    check("ready before Buy: Stripe loaded and one price check sent (quote only) while the guest is still on the listing", before.warm.id === "gHat" && before.warm.stripe && !before.open && quotes.length === 1 && quotes[0] === true, {before, quotes});
    const holds = (await db.doc("listings/gHat").get()).data();
    check("ready before Buy: nothing held on the listing", holds.status === "active" && !holds.pendingPaymentIntentId && !holds.pendingUntil, {status: holds.status});
    await T.page.evaluate(() => {
      window.__stubAddrEmpty = true; window.__stubCardEmpty = true; window.__ev = [];
      const orig = window.tbStatStep;
      window.tbStatStep = function (n, p) { window.__ev.push([n, JSON.stringify(p || {})]); return orig.apply(this, arguments); };
    });
    await T.page.click("#detailBuyNowBtn");
    await T.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000});
    check("ready before Buy: checkout uses that price (no second price check at the tap)", quotes.length === 1, quotes);
    await T.page.waitForTimeout(600);
    const ev = () => T.page.evaluate(() => window.__ev.slice());
    check("typing: nothing logged before the guest types", !(await ev()).some(([n]) => n === "typing_started"), await ev());
    await T.page.fill("#guest-email-element input", "typing.test@example.test");
    await T.page.evaluate(() => { window.__stubFillAddr(); window.__stubFillCard(); });
    await T.page.waitForTimeout(300);
    await T.page.fill("#guest-email-element input", "typing.test2@example.test");
    await T.page.evaluate(() => { window.__stubFillAddr(); window.__stubFillCard(); });
    await T.page.waitForTimeout(300);
    const typed = (await ev()).filter(([n]) => n === "typing_started");
    check("typing: one typing_started each for email, address and card (once per checkout)", JSON.stringify(typed.map(([, p]) => JSON.parse(p).reason).sort()) === JSON.stringify(["address", "card", "email"]), typed);
    check("typing: the events carry the field name only, nothing that was typed", typed.every(([, p]) => JSON.stringify(Object.keys(JSON.parse(p))) === '["reason"]') && !/example\.test|Main St|4242/.test(JSON.stringify(typed)), typed);
    await T.page.waitForTimeout(1100);
    await T.page.evaluate(() => window.closeCheckoutDirect());
    await T.page.waitForTimeout(300);
    const closed = (await ev()).filter(([n]) => n === "checkout_closed").map(([, p]) => JSON.parse(p));
    check("closed: one checkout_closed with the seconds it was open and that the form had loaded", closed.length === 1 && Number.isInteger(closed[0].seconds) && closed[0].seconds >= 1 &&
      closed[0].formLoaded === true && closed[0].reason === "form_loaded" && closed[0].how === "closed", closed);
    // Our own device: marked once with ?tb_own=1, then no checkout events at all.
    await T.page.evaluate(() => { localStorage.setItem("tb_own_device", "1"); window.__ev = []; });
    await T.page.evaluate(() => { const d = document.getElementById("detailBackdrop"); if (!d.classList.contains("open")) (window.openDetailModal || window.openDetail)("gHat"); });
    await T.page.waitForSelector("#detailBuyNowBtn", {state: "visible", timeout: 8000}).catch(() => {});
    await T.page.click("#detailBuyNowBtn").catch(() => {});
    await T.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000}).catch(() => {});
    await T.page.evaluate(() => window.closeCheckoutDirect());
    check("own device: a device marked as ours logs no checkout events", (await ev()).length === 0, await ev());
    check("ready/typing/closed: no page errors", T.errors.length === 0, T.errors);
    await T.ctx.close();
  }
  // 2026-12-21: real price first. Clubs (live rate): no "From" price and no
  // ZIP box; Ship to sits above email and card; the total says "+ shipping"
  // until the address is in, then the exact total, before any card is typed.
  {
    await mkListing("gRealPrice", {sellerId: seller.uid, title: "QA Ping Putter RP", brand: "Ping", cat: "clubs", specCategory: "putter", specs: {headStyle: "Blade"}, ask: 80});
    const RP = await newCtx(M);
    await boot(RP.page, "?listing=gRealPrice");
    await RP.page.evaluate(() => { window.__stubAddrEmpty = true; window.__stubCardEmpty = true; });
    // 2026-01-01: a click the browser didn't get from a person never opens checkout.
    await RP.page.waitForTimeout(1700);
    await RP.page.evaluate(() => { document.getElementById("detailBuyNowBtn").click(); document.querySelectorAll('[data-action="detail-buy-now"]').forEach((b) => b.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}))); });
    await RP.page.waitForTimeout(1500);
    check("real tap only: a scripted click on Buy Now opens nothing", await RP.page.evaluate(() => !document.getElementById("checkoutBackdrop").classList.contains("open") && !(window.__guestCheckoutState && window.__guestCheckoutState())), null);
    await RP.page.click("#detailBuyNowBtn");
    await RP.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000});
    await RP.page.waitForTimeout(1200);
    const pre = await RP.page.evaluate(() => {
      const t = (id) => (document.getElementById(id) || {}).textContent || "";
      const top = (id) => document.getElementById(id).getBoundingClientRect().top;
      const zip = document.getElementById("coTopZip");
      return {ship: t("checkoutShipPrice"), total: t("checkoutTotal"), label: t("checkoutTotalLabel"), from: /From|≈/.test(document.querySelector(".co-sum").textContent),
        zipShown: !!zip && zip.getBoundingClientRect().height > 0, addrAboveEmail: top("checkoutShipRow") < top("guestCoRows"), addrAboveCard: top("checkoutShipRow") < top("coCardLabel"),
        pay: t("payBtn").trim()};
    });
    // 2026-12-21: a blade putter ships flat ($13 since 12-24), so the price shows before any address.
    // 2026-12-29: Email is first, then Ship to, then the card; Pay asks for the email first.
    // 2026-12-31: a far address can cost more, so it reads "from" until the address is priced.
    // 2026-01-01 (founder): never a bare Total without shipping. Before the address it reads
    // "Shipping from $13.00" and "Total before shipping $80.00", and the ZIP box comes first.
    check("real price first: before the address — Shipping from $13.00, the total is labelled 'Total before shipping' ($80.00), ZIP box shown, no ≈, Email above Ship to above card, no amount on Pay yet",
      pre.ship === "from $13.00" && pre.label === "Total before shipping" && pre.total === "$80.00" && !/≈/.test(pre.total + pre.ship) && pre.zipShown && !pre.addrAboveEmail && pre.addrAboveCard && pre.pay === "Enter your email", pre);
    await shot(RP.page, "F-guest-realprice-390-1-before-address");
    // A ZIP alone gives the real shipping and a real Total (the server's price for that ZIP).
    await RP.page.fill("#coTopZipInput", "80202");
    await RP.page.waitForFunction(() => (document.getElementById("checkoutTotalLabel") || {}).textContent === "Total", null, {timeout: 15000}).catch(() => {});
    const zipd = await RP.page.evaluate(() => { const t = (id) => (document.getElementById(id) || {}).textContent || ""; return {shipLabel: t("checkoutShipLabel"), ship: t("checkoutShipPrice"), label: t("checkoutTotalLabel"), total: t("checkoutTotal"), pay: t("payBtn").trim()}; });
    check("real price first: ZIP typed → 'Shipping to 80202' $13.00 and Total $93.00, nothing else typed", zipd.shipLabel === "Shipping to 80202" && zipd.ship === "$13.00" && zipd.label === "Total" && zipd.total === "$93.00", zipd);
    await shot(RP.page, "F-guest-realprice-390-1b-zip");
    await RP.page.evaluate(() => window.__stubFillAddr());
    await RP.page.waitForFunction(() => /^Enter your email · \$/.test((document.getElementById("payBtn") || {}).textContent || ""), null, {timeout: 15000}).catch(() => {});
    const post = await RP.page.evaluate(() => ({ship: document.getElementById("checkoutShipPrice").textContent, total: document.getElementById("checkoutTotal").textContent,
      cardOk: window.__guestCheckoutState().cardOk, pay: document.getElementById("payBtn").textContent.trim()}));
    const shipC = Math.round(Number(post.ship.replace(/[^0-9.]/g, "")) * 100), totC = Math.round(Number(post.total.replace(/[^0-9.]/g, "")) * 100);
    check("real price first: address in → exactly $13.00 / $93.00 with no from, card still empty, Pay still asks for the email", post.ship === "$13.00" && post.total === "$93.00" && shipC === 1300 && totC === 9300 && !post.cardOk && post.pay === "Enter your email · $93.00", post);
    await shot(RP.page, "F-guest-realprice-390-2-after-address");
    await RP.ctx.close();
  }
  // 2026-12-21 C: flat shipping for clubs and bags. The listing says the
  // price, and checkout shows the exact total before any address is typed.
  {
    const C5 = [
      ["cBlade", {title: "QA Scotty Cameron Newport 2", brand: "Titleist", cat: "clubs", specCategory: "putter", specs: {headStyle: "Blade"}, ask: 60}, 1300, "blade putter"],
      ["cMallet", {title: "QA Odyssey Ai-One 2-Ball", brand: "Odyssey", cat: "clubs", specCategory: "putter", specs: {headStyle: "Mallet"}, ask: 150}, 1400, "mallet putter"],
      ["cDriver", {title: "QA Ping G430 Max Driver", brand: "Ping", cat: "clubs", specCategory: "driver", ask: 200}, 1400, "driver"],
      ["cSetIrons", {title: "QA Titleist T200 Irons", brand: "Titleist", cat: "clubs", specCategory: "iron-set", specs: {setFrom: "4", setTo: "PW"}, ask: 350}, 1500, "7-iron set"],
      ["cBagStand", {title: "QA Sun Mountain 4.5 LS Stand Bag", brand: "Sun Mountain", cat: "bags", ask: 90}, 3500, "bag"],
    ];
    for (const [id, l] of C5) await mkListing(id, {sellerId: seller.uid, ...l});
    const usd = (c) => "$" + (c / 100).toFixed(2);
    const UA = {
      iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1",
      android: "Mozilla/5.0 (Linux; Android 15; SM-S948U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36",
    };
    const DEV = [["iphone-390", {...M, userAgent: UA.iphone}], ["android-chrome-390", {...M, userAgent: UA.android}], ["desktop-1280", {viewport: {width: 1280, height: 900}}]];
    let cIp = 0;
    for (const [dev, opts] of DEV) {
      for (const [id, l, flat, what] of C5) {
        const item = Math.round(l.ask * 100);
        const prot = item > 10000 ? Math.ceil(item * 125 / 10000) : 0;
        const total = item + flat + prot;
        // Each run is a different shopper: one address may ask for 40 prices in 10 minutes.
        FAKE_IP = "198.51.100." + (20 + (cIp++ % 200));
        const X = await newCtx(opts);
        await boot(X.page, "?listing=" + id);
        await X.page.waitForFunction(() => /\$\d+\.\d\d shipping/.test((document.getElementById("detailShipNote") || {}).textContent || ""), null, {timeout: 15000}).catch(() => {});
        const note = await X.page.evaluate(() => ((document.getElementById("detailShipNote") || {}).textContent || "").trim());
        const want = "+ shipping from " + usd(flat) + (prot ? " + " + usd(prot) + " protection" : "");
        check(`C ${dev} ${what}: listing says "${want}"`, note.startsWith(want) && !/≈|ZIP/i.test(note), note);
        const bar = await X.page.evaluate(() => ((document.getElementById("detailStickyShip") || {}).textContent || "").trim());
        check(`C ${dev} ${what}: the Buy bar says the same: "${want}"`, bar === want, bar);
        await X.page.waitForTimeout(900); // let the sheet finish opening
        await shot(X.page, `C-${dev}-${id}-1-listing`);
        await X.page.evaluate(() => { window.__stubAddrEmpty = true; window.__stubCardEmpty = true; });
        await X.page.click("#detailBuyNowBtn");
        await X.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000});
        await X.page.waitForFunction(() => /^from \$\d/.test((document.getElementById("checkoutShipPrice") || {}).textContent || ""), null, {timeout: 15000}).catch(() => {});
        const co = await X.page.evaluate(() => ({ship: document.getElementById("checkoutShipPrice").textContent.trim(), total: document.getElementById("checkoutTotal").textContent.trim(),
          label: document.getElementById("checkoutTotalLabel").textContent.trim(), prot: document.getElementById("checkoutProtRow").style.display !== "none" ? document.getElementById("checkoutProtPrice").textContent.trim() : "",
          zipShown: document.getElementById("coTopZip").getBoundingClientRect().height > 0, pay: document.getElementById("payBtn").textContent.trim(), addr: window.__guestCheckoutState().addrComplete}));
        // The Shipping line is the flat rate; protection has its own line (unchanged).
        const itemOnly = total - flat; // 2027-01-01: the item plus the Protection line (everything but shipping)
        check(`C ${dev} ${what}: checkout before any address — Shipping from ${usd(flat)}${prot ? ", Protection " + usd(prot) : ""}, 'Total before shipping' ${usd(itemOnly)}, ZIP box shown, no amount on Pay`,
          co.ship === "from " + usd(flat) && co.prot === (prot ? usd(prot) : "") && co.label === "Total before shipping" && co.total === usd(itemOnly) && co.zipShown && !co.addr && co.pay === "Enter your email", co);
        await X.page.waitForTimeout(900); // let the sheet finish opening
        await shot(X.page, `C-${dev}-${id}-2a-before-zip`);
        // ZIP only: real shipping and a real Total, the same number the address step gives below.
        await X.page.fill("#coTopZipInput", "60602");
        await X.page.waitForFunction(() => (document.getElementById("checkoutTotalLabel") || {}).textContent === "Total", null, {timeout: 15000}).catch(() => {});
        const zp = await X.page.evaluate(() => ({shipLabel: document.getElementById("checkoutShipLabel").textContent.trim(), ship: document.getElementById("checkoutShipPrice").textContent.trim(),
          label: document.getElementById("checkoutTotalLabel").textContent.trim(), total: document.getElementById("checkoutTotal").textContent.trim()}));
        check(`C ${dev} ${what}: ZIP typed → Shipping to 60602 ${usd(flat)}, Total ${usd(total)}`, zp.shipLabel === "Shipping to 60602" && zp.ship === usd(flat) && zp.label === "Total" && zp.total === usd(total), zp);
        // Address in: the exact price, no "from" anywhere.
        await X.page.evaluate(() => window.__stubFillAddr());
        await X.page.waitForFunction(() => /^Enter your email · \$/.test((document.getElementById("payBtn") || {}).textContent || ""), null, {timeout: 15000}).catch(() => {});
        const ex = await X.page.evaluate(() => ({ship: document.getElementById("checkoutShipPrice").textContent.trim(), total: document.getElementById("checkoutTotal").textContent.trim(),
          pay: document.getElementById("payBtn").textContent.trim(), addr: window.__guestCheckoutState().addrComplete}));
        const exL = await X.page.evaluate(() => ({label: document.getElementById("checkoutTotalLabel").textContent.trim(), shipLabel: document.getElementById("checkoutShipLabel").textContent.trim(), zipShown: document.getElementById("coTopZip").getBoundingClientRect().height > 0}));
        check(`C ${dev} ${what}: after the address — exactly ${usd(flat)} shipping and ${usd(total)} total, labelled Total, no from, ZIP box gone`,
          ex.ship === usd(flat) && ex.total === usd(total) && ex.addr && ex.pay === "Enter your email · " + usd(total) && exL.label === "Total" && exL.shipLabel === "Shipping" && !exL.zipShown, Object.assign(ex, exL));
        await X.page.waitForTimeout(900);
        await shot(X.page, `C-${dev}-${id}-2-checkout`);
        check(`C ${dev} ${what}: no page errors`, X.errors.length === 0, X.errors);
        await X.ctx.close();
      }
    }
  }
  FAKE_IP = "203.0.113.77"; // a fresh shopper for the steps below
  // 2026-12-21 small fixes. (a) Sign In while a listing is open goes through
  // the sign-in prompt and reopens the listing once signed in. (b) A link to a
  // listing that no longer exists says so instead of a silent home page.
  {
    const SI = await newCtx({viewport: {width: 1280, height: 900}});
    const siUser = await mkUser("return.buyer@example.test", {}, {displayName: "Return Buyer"});
    await boot(SI.page, "?listing=gHat");
    await SI.page.evaluate(() => { window.__ph = []; window.posthog = new Proxy({ capture: (n, p) => window.__ph.push([n, p]), get_distinct_id: () => "ph_test" }, { get: (t, k) => (k in t ? t[k] : () => {}) }); });
    await SI.page.waitForFunction(() => { const b = document.getElementById("detailBackdrop"), g = document.getElementById("detailGallery"); return b && b.classList.contains("open") && g && g.dataset.listingId === "gHat"; }, null, {timeout: 15000});
    await SI.page.evaluate(() => window.closeDetailModalDirect && window.closeDetailModalDirect());
    await SI.page.waitForTimeout(400);
    await SI.page.click("#navSignInBtn");
    await SI.page.waitForTimeout(500);
    const pr = await SI.page.evaluate(() => ({prompt: document.getElementById("signInPromptBackdrop").classList.contains("open") || document.getElementById("authSheetBackdrop").classList.contains("open"),
      authScreen: !!(document.getElementById("authScreen") && getComputedStyle(document.getElementById("authScreen")).display !== "none" && document.getElementById("authScreen").offsetHeight > 0),
      ev: window.__ph.filter(([n]) => n === "signin_from_listing").map(([, p]) => p.listingId)}));
    check("sign-in from a just-closed listing: the sign-in sheet opens over the page, logged with the listing", pr.prompt && pr.ev[0] === "gHat", pr);
    await shot(SI.page, "F-signin-from-listing-1280");
    await SI.page.evaluate(async () => { for (let i = 0; i < 50 && !window.__emuSignIn; i++) await new Promise((r) => setTimeout(r, 100)); });
    const tok = await admin.auth().createCustomToken(siUser.uid);
    await SI.page.evaluate(async (t) => { await window.signInWithCustomToken(window.__tbAuthForTest || (await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-auth.js")).getAuth(), t); }, tok);
    await SI.page.waitForFunction(() => window.CURRENT_USER, null, {timeout: 15000});
    const back = await SI.page.waitForFunction(() => { const b = document.getElementById("detailBackdrop"), g = document.getElementById("detailGallery"); return b && b.classList.contains("open") && g && g.dataset.listingId === "gHat"; }, null, {timeout: 10000}).then(() => true, () => false);
    check("sign-in from a listing: once signed in, the buyer is back on that listing", back);
    await SI.ctx.close();

    const DL = await newCtx(M);
    await boot(DL.page, "?listing=gGoneDead01");
    const dead = await DL.page.waitForFunction(() => { const n = document.querySelector(".dead-link-note"); return !!n && n.offsetHeight > 0 && /no longer available/.test(n.textContent); }, null, {timeout: 20000}).then(() => true, () => false);
    check("dead listing link: an on-screen 'That listing is no longer available' banner instead of a silent home page", dead);
    await shot(DL.page, "F-dead-link-390");
    const alive = await newCtx(M);
    await boot(alive.page, "?listing=gHat");
    await alive.page.waitForTimeout(8000);
    check("live listing link: no 'no longer available' banner", !(await alive.page.evaluate(() => !!document.querySelector(".dead-link-note"))));
    await DL.ctx.close(); await alive.ctx.close();
  }
  // 2026-12-21: Pay is never a silent no-op. Card left empty: Pay looks
  // disabled and says why; a tap logs pay_blocked (card_incomplete), shows the
  // reason above Pay, and calls no payment server. Filling the card enables Pay.
  {
    const BK = await newCtx(M);
    await boot(BK.page, "?listing=gHat");
    await BK.page.evaluate(() => { window.__stubCardEmpty = true; window.__ph = []; window.posthog = new Proxy({ capture: (n, p) => window.__ph.push([n, p]), get_distinct_id: () => "ph_test" }, { get: (t, k) => (k in t ? t[k] : () => {}) }); });
    let cpiPays = 0;
    BK.page.on("request", (r) => { if (/createPaymentIntent/i.test(r.url()) && r.method() === "POST" && !/quoteOnly/.test(r.postData() || "")) cpiPays++; });
    await BK.page.click("#detailBuyNowBtn");
    await BK.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000});
    await BK.page.fill("#stubEmail", "blocked@example.test");
    await BK.page.waitForTimeout(600);
    // 2026-12-31: a flat box is now price-checked against the address; wait for that to land.
    await BK.page.waitForFunction(() => !/Getting shipping rate/.test(document.getElementById("payBtn").textContent), null, {timeout: 8000});
    const st = await BK.page.evaluate(() => { const b = document.getElementById("payBtn"); return {label: b.textContent.trim(), blocked: b.classList.contains("is-blocked"), aria: b.getAttribute("aria-disabled"), disabled: b.disabled}; });
    check("blocked Pay: card empty → looks disabled, says 'Enter card details · $35.00', still tappable", /^Enter card details · \$35\.00$/.test(st.label) && st.blocked && st.aria === "true" && !st.disabled, st);
    await shot(BK.page, "F-guest-pay-blocked-390-before-tap");
    await BK.page.click("#payBtn", {force: true}); // a real browser delivers taps on aria-disabled; Playwright needs force
    await BK.page.waitForTimeout(400);
    const after = await BK.page.evaluate(() => { const h = document.getElementById("coPayHint"); return {hint: h && !h.hidden ? h.textContent : "", ev: window.__ph.filter(([n]) => n === "pay_tapped" || n === "pay_blocked").map(([n, p]) => ({n, reason: p.reason, method: p.method, wallet: p.wallet, listingId: p.listingId}))}; });
    const pb = after.ev.find((x) => x.n === "pay_blocked");
    check("blocked Pay: tap logs pay_tapped + pay_blocked(card_incomplete, wallet state, listing) and explains it above Pay",
      after.ev.some((x) => x.n === "pay_tapped") && pb && pb.reason === "card_incomplete" && pb.method === "card" && !!pb.wallet && pb.listingId === "gHat" && /card number/.test(after.hint), after);
    await shot(BK.page, "F-guest-pay-blocked-390-after-tap");
    await BK.page.evaluate(() => window.__stubFillCard());
    await BK.page.waitForTimeout(300);
    const ok = await BK.page.evaluate(() => { const b = document.getElementById("payBtn"); const h = document.getElementById("coPayHint"); return {label: b.textContent.trim(), blocked: b.classList.contains("is-blocked"), hintHidden: h.hidden}; });
    check("blocked Pay: filling the card enables Pay with the total and clears the message", /^Pay \$/.test(ok.label) && !ok.blocked && ok.hintHidden, ok);
    check("blocked Pay: no payment was started by the blocked tap", cpiPays === 0, {cpiPays});
    await BK.ctx.close();
  }
  await shot(IG.page, "F-guest-sheet-facebook-iab-390");
  const W = await newCtx({viewport: {width: 1280, height: 900}});
  await boot(W.page, "?listing=gHat");
  await W.page.click("#detailBuyNowBtn");
  await W.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000});
  await W.page.fill("#stubEmail", "desk@example.test");
  await shot(W.page, "F-guest-sheet-1280");

  // 8. Offer email link → checkout on Android Facebook (2026-12-19). The Chrome
  // handoff is guest-only: an offer checkout must stay put (the offer needs the
  // signed-in session, which Chrome doesn't have) and charge the offer price.
  await mkListing("gOffer", {sellerId: seller.uid, title: "QA Alignment Sticks", brand: "Titleist", cat: "accessories", ask: 60});
  const offerBuyer = await mkUser("offer.buyer@example.test", {}, {displayName: "Offer Buyer"});
  await db.doc("offers/offE2E").set({buyerId: offerBuyer.uid, sellerId: seller.uid, listingId: "gOffer", amount: 51, status: "accepted",
    createdAt: admin.firestore.Timestamp.now(), expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() - 3600e3), respondedAt: admin.firestore.Timestamp.now()});
  const O = await newCtx({...M, userAgent: UAS.FacebookAndroid});
  await boot(O.page, "?offer=offE2E");
  await O.page.waitForFunction(() => { const t = document.getElementById("authSheetTitle"); return t && /pay your accepted offer/.test(t.textContent); }, null, {timeout: 15000}).catch(() => {});
  check("offer link, signed out (Android Facebook): asks to log in to pay the offer", await O.page.evaluate(() =>
    document.getElementById("authSheetBackdrop").classList.contains("open") && /Log in to pay your accepted offer/.test(document.getElementById("authSheetTitle").textContent)));
  check("offer link: this browser is handoff-eligible (so staying put is a real decision)", await O.page.evaluate(() => window.tbHandoffEligible && window.tbHandoffEligible()));
  const piO = S.calls.filter((c) => c.op === "pi.create").length;
  await O.page.evaluate(async () => { for (let i = 0; i < 50 && !window.__emuSignIn; i++) await new Promise((r) => setTimeout(r, 100)); });
  const tokO = await admin.auth().createCustomToken(offerBuyer.uid);
  await O.page.evaluate(async (t) => { await window.signInWithCustomToken(window.__tbAuthForTest || (await import("https://www.gstatic.com/firebasejs/12.12.0/firebase-auth.js")).getAuth(), t); }, tokO);
  await O.page.waitForFunction(() => { const b = document.getElementById("payBtn"); return b && /^Pay \$/.test(b.textContent) && !b.disabled; }, null, {timeout: 20000}).catch(() => {});
  const po = S.calls.filter((c) => c.op === "pi.create").slice(piO).slice(-1)[0];
  const oview = await O.page.evaluate(() => ({item: (document.getElementById("checkoutItemPrice") || {}).textContent, pay: (document.getElementById("payBtn") || {}).textContent,
    handoff: window.__tbLastHandoff || null, open: document.getElementById("checkoutBackdrop").classList.contains("open")}));
  check("after sign-in: checkout opens by itself at the offer price ($51), not the $60 ask", oview.open && /\$51\.00/.test(oview.item || ""), oview);
  check("offer checkout on Android Facebook: no Chrome handoff, no intent:// navigation", !oview.handoff && !O.nav.some((u) => /^intent:/.test(u)), {h: oview.handoff, nav: O.nav.filter((u) => /intent/.test(u))});
  check("server: one PI for the offer, $51 + $12 flat shipping, offerId on it, signed-in buyer", po && po.p.amount === 6300 && po.p.metadata.offerId === "offE2E" &&
    po.p.metadata.buyerId === offerBuyer.uid && !po.p.metadata.guest, po && {a: po.p.amount, m: po.p.metadata.offerId});
  const cO = await O.page.evaluate(() => window.__stripeStub.confirms.length);
  await O.page.click("#payBtn");
  await O.page.waitForFunction((n) => window.__stripeStub.confirms.length > n, cO, {timeout: 15000}).catch(() => {});
  await O.page.waitForTimeout(1500);
  const offAfter = (await db.doc("offers/offE2E").get()).data();
  const oo = po ? (await db.doc("orders/" + po.id).get()).data() : null;
  check("paid: order at the offer price and the offer marked used", oo && oo.buyerId === offerBuyer.uid && offAfter.fulfilledOrderId === po.id, {order: !!oo, f: offAfter.fulfilledOrderId});
  await shot(O.page, "O-offer-android-fb-390");

  // 9. F (2026-12-21, changed 2026-12-29): Android Facebook. Buy Now no longer
  // jumps to Chrome by itself; checkout opens here at once with the one-tap
  // "Open in Chrome" card, and every step is logged with a reason.
  const statSpy = async (page) => page.evaluate(() => {
    window.__stat = [];
    const orig = window.tbStatStep;
    window.tbStatStep = function (n, p) { window.__stat.push([n, (p && p.reason) || '']); return orig.apply(this, arguments); };
  });
  const fView = (page) => page.evaluate(() => {
    const card = document.getElementById("coChromeCard"), btn = document.getElementById("coChromeBtn");
    return {open: document.getElementById("checkoutBackdrop").classList.contains("open"), card: !!card && !card.hidden && card.getBoundingClientRect().height > 0,
      title: (document.getElementById("coChromeTitle") || {}).textContent, btn: btn && btn.textContent, href: btn && btn.getAttribute("href"),
      help: !document.getElementById("coChromeHelp").hidden, smallLink: !document.getElementById("guestIabHint").hidden, intent: window.__tbLastHandoff || null, stat: window.__stat || []};
  });
  const HA = await newCtx({...M, userAgent: UAS.FacebookAndroid});
  await boot(HA.page, "?listing=gHat&utm_source=facebook&fbclid=IwAR_test123");
  await statSpy(HA.page);
  check("F: Android Facebook guest is hand-off eligible", await HA.page.evaluate(() => window.tbHandoffEligible()));
  await HA.page.waitForSelector("#detailBuyNowBtn", {state: "visible", timeout: 15000});
  // The intent must be set synchronously in the tap: read it in the same task as the click.
  // 2026-01-01: a real tap (a scripted click no longer opens checkout). Read after it: any intent set by then counts.
  await HA.page.tap("#detailBuyNowBtn");
  const sync = await HA.page.evaluate(() => window.__tbLastHandoff || null);
  check("F: the Buy tap does not jump to Chrome by itself (no intent, no navigation)", !sync && !HA.nav.some((u) => /^intent:/.test(u)), {sync, nav: HA.nav.filter((u) => /^intent:/.test(u))});
  await shot(HA.page, "F9-android-fb-tap-390");
  // No 2.5 s wait any more: the checkout is open well inside 2 s.
  const tOpen = Date.now();
  await HA.page.waitForFunction(() => document.getElementById("checkoutBackdrop").classList.contains("open"), null, {timeout: 12000}).catch(() => {});
  check("F: checkout opens straight away (under 2 s, no reload)", Date.now() - tOpen < 2000, Date.now() - tOpen);
  await HA.page.waitForFunction(() => { const c = document.getElementById("coChromeCard"); return c && !c.hidden; }, null, {timeout: 8000}).catch(() => {});
  await HA.page.waitForTimeout(900);
  const fa = await fView(HA.page);
  check("F: checkout opens here with the Open in Chrome card on top", fa.open && fa.card && fa.btn === "Open in Chrome" && /Google Pay in Chrome/.test(fa.title || ""), fa);
  check("F: card button is a real link to the Chrome intent (the user's own tap), carrying listing + co=1 + fbclid/utm", /^intent:\/\/teeboxmarket\.com\/\?listing=gHat&co=1.*package=com\.android\.chrome;/.test(fa.href || "") &&
    /fbclid=IwAR_test123/.test(fa.href || "") && /utm_source=facebook/.test(fa.href || ""), fa.href);
  check("F: the small grey 'Open in browser' link is replaced by the card", !fa.smallLink);
  check("F: logged handoff_banner_shown only (no handoff_attempted, no fallback_used)", JSON.stringify(fa.stat.filter(([n]) => /^(handoff|fallback)/.test(n))) ===
    JSON.stringify([["handoff_banner_shown", "in_app"]]), fa.stat);
  await HA.page.evaluate(() => document.getElementById("coChromeCard").scrollIntoView({block: "start"}));
  await shot(HA.page, "F9-android-fb-card-390");
  // Tapping the card: the intent link is followed; still here after 2.5 s → help line.
  await HA.page.click("#coChromeBtn");
  await HA.page.waitForTimeout(3000);
  const fb = await fView(HA.page);
  check("F: card tap that doesn't switch shows the ⋮ → Open in Chrome help, logged banner_no_switch", fb.help &&
    fb.stat.some(([n]) => n === "handoff_banner_tap") && fb.stat.some(([n, r]) => n === "fallback_used" && r === "banner_no_switch"), fb.stat);
  await shot(HA.page, "F9-android-fb-card-help-390");
  await HA.page.click("#coChromeHere");
  check("F: 'Pay with card here instead' hides the card, checkout stays", await HA.page.evaluate(() =>
    document.getElementById("coChromeCard").hidden && document.getElementById("checkoutBackdrop").classList.contains("open")));
  // Second Buy tap in the same tab: no second automatic switch, card again.
  await HA.page.evaluate(() => { window.__tbLastHandoff = null; window.closeCheckoutDirect && window.closeCheckoutDirect(); });
  await HA.page.waitForTimeout(600);
  await HA.page.evaluate(() => { const d = document.getElementById("detailBackdrop"); if (!d.classList.contains("open")) (window.openDetailModal || window.openDetail)("gHat"); });
  await HA.page.waitForSelector("#detailBuyNowBtn", {state: "visible", timeout: 8000}).catch(() => {});
  await HA.page.click("#detailBuyNowBtn").catch(() => {});
  await HA.page.waitForFunction(() => { const c = document.getElementById("coChromeCard"); return c && !c.hidden; }, null, {timeout: 12000}).catch(() => {});
  const fc = await fView(HA.page);
  check("F: second Buy tap in the same tab: no second auto switch, the card shows again", fc.open && fc.card && !fc.intent, {open: fc.open, card: fc.card, intent: fc.intent});

  // Chrome not installed: Android loads the fallback URL in the in-app browser.
  const HN = await newCtx({...M, userAgent: UAS.FacebookAndroid});
  await boot(HN.page, "?listing=gHat&co=1&tb_ho=ho_e2enochrome1&tb_ic=ic_gHat_e2e1&tb_ho_fail=1");
  await HN.page.waitForFunction(() => { const c = document.getElementById("coChromeCard"); return c && !c.hidden; }, null, {timeout: 20000}).catch(() => {});
  await HN.page.waitForTimeout(900);
  const hn = await fView(HN.page);
  check("F: no Chrome → checkout opens with 'Open in your browser' (any browser, no Chrome package)", hn.open && hn.card && hn.btn === "Open in your browser" &&
    /^intent:/.test(hn.href || "") && !/package=/.test(hn.href || ""), {btn: hn.btn, href: (hn.href || "").slice(0, 120)});
  await shot(HN.page, "F9-android-fb-nochrome-390");

  // The Chrome tab the hand-off opened: checkout opens by itself, no card.
  const HC = await newCtx({...M, userAgent: UAS.Chrome});
  await HC.ctx.addInitScript(() => {
    window.__stat = [];
    const iv = setInterval(() => { if (typeof window.tbStatStep === "function" && !window.tbStatStep.__spy) {
      const o = window.tbStatStep; window.tbStatStep = function (n, p) { window.__stat.push([n, (p && p.reason) || ""]); return o.apply(this, arguments); }; window.tbStatStep.__spy = 1; clearInterval(iv);
    } }, 5);
  });
  await boot(HC.page, "?listing=gHat&co=1&tb_ho=ho_e2echrome01&tb_ic=ic_gHat_e2e2&fbclid=IwAR_test123");
  await HC.page.waitForFunction(() => document.getElementById("checkoutBackdrop").classList.contains("open"), null, {timeout: 20000}).catch(() => {});
  await HC.page.waitForTimeout(900);
  const fcc = await fView(HC.page);
  check("F: in Chrome the checkout opens by itself, no Chrome card, handoff_success logged", fcc.open && !fcc.card && fcc.stat.some(([n]) => n === "handoff_success"), {open: fcc.open, card: fcc.card, stat: fcc.stat});
  await shot(HC.page, "F9-chrome-landing-390");

  // Chrome landing for a seller who can't take payment: no checkout, the
  // normal "Seller is finishing setup" button (the Buy handler's check, run here).
  const HU = await newCtx({...M, userAgent: UAS.Chrome});
  await boot(HU.page, "?listing=gUnready&co=1&tb_ho=ho_e2eunready1&tb_ic=ic_gUnready_e2e3");
  await HU.page.waitForTimeout(5000);
  const fu = await HU.page.evaluate(() => ({
    open: document.getElementById("checkoutBackdrop").classList.contains("open"),
    btn: (document.getElementById("detailBuyNowBtn") || {}).textContent || "",
    notify: (document.getElementById("detailBuyNowBtn") || {dataset: {}}).dataset.notifySetup === "1",
  }));
  check("F: Chrome landing, seller not ready: no checkout, the normal 'finishing setup' button", !fu.open && fu.notify && /finishing setup/.test(fu.btn), fu);
  await shot(HU.page, "F9-chrome-unready-390");

  // iPhone Facebook: unchanged (Safari link, no Chrome card).
  const HI = await newCtx({...M, userAgent: UAS.Facebook});
  await boot(HI.page, "?listing=gHat");
  await HI.page.click("#detailBuyNowBtn");
  await HI.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000}).catch(() => {});
  const fi = await fView(HI.page);
  check("F: iPhone Facebook: no Chrome card, no intent, Safari link stays", fi.open && !fi.card && !fi.intent && fi.smallLink, fi);
  // Desktop and Android Chrome: never a card.
  const HD = await newCtx({viewport: {width: 1280, height: 900}});
  await boot(HD.page, "?listing=gHat");
  await HD.page.click("#detailBuyNowBtn");
  await HD.page.waitForFunction(() => window.__guestCheckoutState && window.__guestCheckoutState() && window.__guestCheckoutState().mounted, null, {timeout: 15000}).catch(() => {});
  const fd = await fView(HD.page);
  check("F: desktop: no card, no intent", fd.open && !fd.card && !fd.intent, fd);

  const allErr = Object.entries({Z, Zt, A, B, C, D, E, F, I, IG, W, O, HA, HN, HC, HU, HI, HD}).flatMap(([k, x]) => x.errors.map((m) => k + ": " + m)).filter((m) => !/ResizeObserver|Failed to fetch|NetworkError|net::/.test(m));
  check("no page errors", allErr.length === 0, allErr.slice(0, 5));
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed. Screenshots: ${OUT}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error("E2E CRASH", e); process.exit(2); });

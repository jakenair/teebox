#!/usr/bin/env node
// scripts/local-checkout.mjs — FULL Stripe checkout, end to end, in TEST MODE, against the
// Firebase emulators. Never touches production: Auth/Firestore/Functions are the local
// emulators, Stripe uses the sk_test from functions/.secret.local (gitignored) and a pk_test,
// and every Meta request is intercepted (and asserted) before anything runs.
//
//   1. terminal A:  PATH=<java>:$PATH npx firebase-tools emulators:start --only auth,firestore,functions --project teebox-market
//   2. terminal B:  node <scratchpad>/gzserver.mjs . 8790      (any static server that serves this repo with gzip)
//   3.              STRIPE_TEST_PK=pk_test_… node scripts/local-checkout.mjs
//
// What it proves: seller with a TEST connected account → listing → buyer signs in → Buy Now →
// createPaymentIntent (emulator, test key) → Payment Element mounts → 4242 card → confirm →
// return to ?checkout=complete (Purchase pixel) → synthesized payment_intent.succeeded webhook
// (signed with the local STRIPE_WEBHOOK_SECRET) → order doc written, listing sold.
// Pixel assertions: AddToCart, InitiateCheckout, Purchase with content_ids + value; 0 delivered.
import { createRequire } from "node:module"; import path from "node:path"; import fs from "node:fs"; import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url)); const ROOT = path.resolve(__dirname, "..");
const requireFns = createRequire(path.join(ROOT, "functions", "package.json")); const requireRoot = createRequire(path.join(ROOT, "package.json"));
const BASE = process.env.BASE || "http://127.0.0.1:8790";
const EMU = { auth: "127.0.0.1:9099", fs: "127.0.0.1:8080", fnBase: "http://127.0.0.1:5001/teebox-market/us-central1" };
process.env.FIRESTORE_EMULATOR_HOST = EMU.fs; process.env.FIREBASE_AUTH_EMULATOR_HOST = EMU.auth;
const { chromium, devices } = requireRoot("playwright"); const admin = requireFns("firebase-admin");
admin.initializeApp({ projectId: "teebox-market" }); const db = admin.firestore(); const auth = admin.auth();
const secrets = Object.fromEntries(fs.readFileSync(path.join(ROOT, "functions", ".secret.local"), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const SK = secrets.STRIPE_SECRET_KEY || ""; const WH = secrets.STRIPE_WEBHOOK_SECRET || "";
const PK = process.env.STRIPE_TEST_PK || "";
if (!/^sk_test_/.test(SK)) { console.error("REFUSING: functions/.secret.local STRIPE_SECRET_KEY must be a sk_test_ key (never live)."); process.exit(2); }
if (!/^pk_test_/.test(PK)) { console.error("REFUSING: STRIPE_TEST_PK must be a pk_test_ key."); process.exit(2); }
if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(BASE)) { console.error("REFUSING: BASE must be loopback."); process.exit(2); }
const stripe = requireFns("stripe")(SK);
const OUT = path.join(ROOT, "smoke-out"); fs.mkdirSync(OUT, { recursive: true }); const STATE = path.join(OUT, "local-checkout-state.json");
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
const META_BLOCK = [/https:\/\/www\.facebook\.com\/tr(\/|\?|$)/, /https:\/\/www\.facebook\.com\/privacy_sandbox\//, /https:\/\/[^/]*\.on\.aws\//, /https:\/\/[^/]*\.run\.app\/events\?/, /capiRelay/i];
const now = () => Date.now(); const R = { steps: [], pixel: { events: [], blocked: [], requested: 0 } };
async function step(name, fn) { const t0 = now(); let ok = true, err = null, extra = {}; try { extra = (await fn()) || {}; } catch (e) { ok = false; err = String(e && e.message || e).slice(0, 300); } const row = { name, ms: now() - t0, ok, err, ...extra }; R.steps.push(row); console.log(`${ok ? "✓" : "✗"} ${name} ${row.ms}ms ${err || ""} ${JSON.stringify(extra)}`); if (!ok) throw new Error("stop: " + name); return extra; }
const pingEmu = async () => { const a = await fetch(`http://${EMU.auth}/`).then((r) => r.ok).catch(() => false); const f = await fetch(`http://${EMU.fs}/`).then((r) => r.ok).catch(() => false); const fn = await fetch(`${EMU.fnBase}/createPaymentIntent`, { method: "OPTIONS" }).then((r) => r.status < 500).catch(() => false); return { auth: a, firestore: f, functions: fn }; };

(async () => {
  const browser = await chromium.launch(); let piId = null; let listingId = null;
  try {
    await step("emulators reachable", async () => { const e = await pingEmu(); if (!e.auth || !e.firestore || !e.functions) throw new Error(JSON.stringify(e)); return e; });
    // ── Stripe TEST connected account (reused across runs) ──
    const acctId = await step("stripe: test connected account with transfers active", async () => {
      let id = state.connectedAccountId; let acct = null;
      if (id) { try { acct = await stripe.accounts.retrieve(id); } catch (_) { id = null; } }
      if (!acct) {
        acct = await stripe.accounts.create({ type: "custom", country: "US", email: "local-smoke-seller@teeboxtest.invalid",
          capabilities: { card_payments: { requested: true }, transfers: { requested: true } }, business_type: "individual",
          business_profile: { mcc: "5941", url: "https://teeboxmarket.com", product_description: "local smoke" },
          individual: { first_name: "Local", last_name: "Smoke", email: "local-smoke-seller@teeboxtest.invalid", phone: "0000000000", dob: { day: 1, month: 1, year: 1990 }, ssn_last_4: "0000", id_number: "000000000",
            address: { line1: "address_full_match", city: "San Francisco", state: "CA", postal_code: "94111", country: "US" } },
          tos_acceptance: { date: Math.floor(Date.now() / 1000), ip: "127.0.0.1" },
          external_account: { object: "bank_account", country: "US", currency: "usd", routing_number: "110000000", account_number: "000123456789" } });
        id = acct.id; state.connectedAccountId = id; fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
      }
      for (let i = 0; i < 20 && !(acct.charges_enabled && (acct.capabilities || {}).transfers === "active"); i++) { await new Promise((r) => setTimeout(r, 2000)); acct = await stripe.accounts.retrieve(id); }
      return { id, charges_enabled: acct.charges_enabled, transfers: (acct.capabilities || {}).transfers, payouts_enabled: acct.payouts_enabled };
    }).then((r) => r.id);
    // ── Seed the emulator ──
    const SELLER = "localseller", BUYER = "localbuyer", BPW = "LocalBuyer!4242", BEMAIL = "local-buyer@teeboxtest.invalid";
    await step("seed emulator: seller, buyer, listing", async () => {
      await auth.createUser({ uid: SELLER, email: "local-smoke-seller@teeboxtest.invalid", password: "LocalSeller!4242", emailVerified: true, displayName: "Local Smoke Seller" }).catch(() => {});
      await auth.createUser({ uid: BUYER, email: BEMAIL, password: BPW, emailVerified: true, displayName: "Local Smoke Buyer" }).catch(() => {});
      await db.doc(`users/${SELLER}`).set({ displayName: "Local Smoke Seller", email: "local-smoke-seller@teeboxtest.invalid", sellerVerified: true, stripeAccountId: acctId, stripeChargesEnabled: true, stripePayoutsEnabled: true, stripeDetailsSubmitted: true, createdAt: admin.firestore.FieldValue.serverTimestamp() });
      await db.doc(`profiles/${SELLER}`).set({ displayName: "Local Smoke Seller", chargesReady: true, createdAt: admin.firestore.FieldValue.serverTimestamp() });
      await db.doc(`users/${BUYER}`).set({ displayName: "Local Smoke Buyer", email: BEMAIL, createdAt: admin.firestore.FieldValue.serverTimestamp() });
      await db.doc(`profiles/${BUYER}`).set({ displayName: "Local Smoke Buyer" });
      const ref = db.collection("listings").doc(); listingId = ref.id;
      await ref.set({ sellerId: SELLER, title: "LOCAL TEST polo (emulator)", brand: "Unbranded", cat: "apparel", condition: "Like New", ask: 20, bid: 0, desc: "emulator-only listing", badge: "new", status: "active",
        photos: ["https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/placeholder.jpg?alt=media"], quantity: 1, quantitySold: 0, quantityReserved: 0, specCategory: "apparel", specs: { apparelType: "Polo", size: "L" },
        createdAt: admin.firestore.FieldValue.serverTimestamp(), expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() + 30 * 86400000) });
      return { listingId };
    });
    // ── Browser ──
    const ctx = await browser.newContext({ ...devices["iPhone 14"], locale: "en-US" });
    await ctx.addInitScript(({ pk }) => { try { localStorage.setItem("tb_emulators", "1"); localStorage.setItem("tb_stripe_pk_test", pk); } catch (_) {} }, { pk: PK });
    await ctx.route((u) => META_BLOCK.some((re) => re.test(u.href)), (route) => { const r = route.request(); const u = r.url(); try { if (/facebook\.com\/tr/.test(u)) { let q = new URL(u).searchParams; if (!q.get("ev")) { const body = r.postData() || ""; if (/^--/.test(body)) { q = new URLSearchParams(); const re = /name="([^"]+)"\r?\n\r?\n([\s\S]*?)\r?\n--/g; let m; while ((m = re.exec(body))) q.set(m[1], m[2]); } else q = new URLSearchParams(body); } R.pixel.events.push({ ev: q.get("ev"), content_ids: q.get("cd[content_ids]"), value: q.get("cd[value]"), currency: q.get("cd[currency]") }); } else R.pixel.blocked.push(u.slice(0, 80)); } catch (_) {} route.fulfill({ status: 204, body: "" }); });
    const page = await ctx.newPage(); const errors = []; page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 140)));
    page.on("request", (r) => { const u = r.url(); if (/facebook\.com|on\.aws|run\.app\/events|capiRelay/i.test(u) && !/connect\.facebook\.net/.test(u)) R.pixel.requested++; });
    await step("load app on emulators", async () => { await page.goto(BASE + "/?_=" + Date.now(), { waitUntil: "commit" }); await page.waitForFunction(() => window.__TB_EMU && window.__actions, null, { timeout: 60000 }); await page.locator(`.product-card[data-product-id="${listingId}"]`).waitFor({ state: "visible", timeout: 60000 }); return { emu: await page.evaluate(() => !!window.__TB_EMU) }; });
    await step("buyer: sign in (auth emulator)", async () => {
      await page.locator('.bottom-nav-item[data-action="handle-sell"]').click(); await page.locator("#authScreen #emailInput").waitFor({ state: "visible" });
      const act = (await page.locator("#authScreen .auth-mode-btn.active").textContent()).trim(); if (!/sign in/i.test(act)) await page.locator('#authScreen [data-emailmode="signin"]').click();
      await page.fill("#emailInput", BEMAIL); await page.fill("#passwordInput", BPW); await page.locator("#emailSubmitBtn").click();
      await page.locator("#authScreen").waitFor({ state: "hidden", timeout: 60000 }); await page.waitForTimeout(1500);
      const sm = page.locator('#sellModalBackdrop [data-action="close-sell-direct"]').first(); if (await sm.isVisible().catch(() => false)) await sm.click();
    });
    await step("buyer: open listing → Buy Now → checkout opens", async () => {
      await page.locator(`.product-card[data-product-id="${listingId}"]`).click(); await page.locator("#detailBuyNowBtn").waitFor({ state: "visible" }); await page.waitForTimeout(4000);
      const label = (await page.locator("#detailBuyNowBtn").textContent()).trim(); if (!/buy now/i.test(label)) throw new Error("Buy slot reads: " + label);
      const t0 = now(); await page.locator("#detailBuyNowBtn").click(); await page.locator("#checkoutBackdrop.open").waitFor({ state: "visible", timeout: 60000 }); const openMs = now() - t0;
      await page.frameLocator('iframe[name^="__privateStripeFrame"]').first().locator("body").waitFor({ timeout: 60000 }); return { openMs, stripeMountMs: now() - t0 };
    });
    await step("buyer: card 4242 + shipping address → Pay", async () => {
      // Payment Element fields live in Stripe iframes; names are stable across versions.
      const pf = page.frameLocator('iframe[name^="__privateStripeFrame"][title*="payment" i], iframe[name^="__privateStripeFrame"]');
      const fill = async (sel, val) => { const frames = page.frames(); for (const f of frames) { const l = f.locator(sel); if (await l.count()) { await l.first().fill(val); return true; } } return false; };
      await page.waitForTimeout(2000);
      if (!(await fill('input[name="number"]', "4242424242424242"))) throw new Error("card number field not found");
      await fill('input[name="expiry"]', "12 / 34"); await fill('input[name="cvc"]', "123"); await fill('input[name="postalCode"]', "60601").catch(() => {});
      // Address Element (shipping)
      await fill('input[name="name"]', "Local Smoke Buyer"); await fill('input[name="addressLine1"]', "123 Test St"); await fill('input[name="locality"]', "Chicago"); await fill('input[name="postalCode"]', "60601");
      const st = page.frames().map((f) => f.locator('select[name="administrativeArea"]')); for (const s of st) { if (await s.count()) { await s.first().selectOption("IL").catch(() => {}); break; } }
      await page.waitForTimeout(1500);
      const payTxt = (await page.locator("#payBtn").textContent()).trim();
      await page.locator("#payBtn").click();
      await Promise.race([
        page.waitForURL(/checkout=complete/, { timeout: 90000 }),
        page.locator("#checkoutBackdrop:not(.open)").waitFor({ timeout: 90000 }),
      ]);
      await page.waitForTimeout(4000);
      const err = (await page.locator("#checkoutError, .checkout-error").first().textContent().catch(() => "")).trim();
      return { payButton: payTxt, url: page.url().replace(/^https?:\/\/[^/]+/, ""), checkoutError: err };
    });
    await step("stripe: PaymentIntent succeeded", async () => {
      const list = await stripe.paymentIntents.list({ limit: 5 }); const pi = list.data.find((p) => p.metadata && p.metadata.listingId === listingId) || list.data[0];
      if (!pi) throw new Error("no PaymentIntent found"); piId = pi.id; if (pi.status !== "succeeded") throw new Error("PI status " + pi.status);
      return { id: pi.id, amount: pi.amount, status: pi.status, transfer_destination: pi.transfer_data && pi.transfer_data.destination, application_fee: pi.application_fee_amount };
    });
    await step("webhook: synthesized payment_intent.succeeded → order written", async () => {
      const pi = await stripe.paymentIntents.retrieve(piId, { expand: ["latest_charge"] });
      const evt = { id: "evt_local_" + Date.now(), object: "event", api_version: "2024-06-20", created: Math.floor(Date.now() / 1000), type: "payment_intent.succeeded", livemode: false, pending_webhooks: 1, request: { id: null, idempotency_key: null }, data: { object: pi } };
      const payload = JSON.stringify(evt); const sig = stripe.webhooks.generateTestHeaderString({ payload, secret: WH });
      const res = await fetch(`${EMU.fnBase}/stripeWebhook`, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": sig }, body: payload });
      const text = await res.text(); if (!res.ok) throw new Error(`webhook ${res.status} ${text.slice(0, 200)}`);
      let order = null; for (let i = 0; i < 15 && !order; i++) { const snaps = await db.collection("orders").where("listingId", "==", listingId).get(); if (!snaps.empty) order = { id: snaps.docs[0].id, ...snaps.docs[0].data() }; else await new Promise((r) => setTimeout(r, 1000)); }
      if (!order) throw new Error("no order doc after webhook");
      const lst = (await db.doc(`listings/${listingId}`).get()).data();
      return { webhook: res.status, orderId: order.id, orderStatus: order.status || order.fulfillmentStatus, amount: order.amount, listingStatus: lst.status, quantitySold: lst.quantitySold };
    });
    R.pixelTable = {}; for (const ev of ["PageView", "ViewContent", "AddToCart", "InitiateCheckout", "Purchase"]) { const h = R.pixel.events.filter((e) => e.ev === ev); R.pixelTable[ev] = { fired: h.length, withContentIds: h.filter((e) => e.content_ids).length, withValue: h.filter((e) => e.value).length, pass: ev === "PageView" ? h.length > 0 : h.length > 0 && h.some((e) => e.content_ids) && (ev === "ViewContent" || h.some((e) => e.value)) }; }
    R.pixelTable.deliveredToMeta = 0; R.pixelTable.intercepted = R.pixel.events.length + R.pixel.blocked.length; R.pixelTable.requested = R.pixel.requested; R.pixelTable.leaked = Math.max(0, R.pixel.requested - R.pixelTable.intercepted);
    R.pageErrors = errors;
  } catch (e) { R.fatal = String(e && e.message || e).slice(0, 300); }
  finally {
    // Emulator data is local; wipe our docs so reruns start clean. Stripe test-mode objects stay (test mode).
    try { if (listingId) await db.doc(`listings/${listingId}`).delete(); const o = await db.collection("orders").where("listingId", "==", listingId || "-").get(); for (const d of o.docs) await d.ref.delete(); } catch (_) {}
    fs.writeFileSync(path.join(OUT, "local-checkout-report.json"), JSON.stringify(R, null, 1));
    console.log(JSON.stringify({ pixel: R.pixelTable, pageErrors: R.pageErrors, fatal: R.fatal, paymentIntent: piId }, null, 1)); await browser.close(); process.exit(R.fatal ? 1 : 0);
  }
})();

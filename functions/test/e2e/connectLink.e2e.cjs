// createStripeOnboardingLink against Stripe TEST mode + the local emulators. Needs a test key in STRIPE_SECRET_KEY.
// Prints the test onboarding link for a brand-new seller whose display name is a shop name.
"use strict";
const assert = require("node:assert/strict"); const fs = require("node:fs");
const admin = require("firebase-admin"); const key = process.env.STRIPE_SECRET_KEY || "";
if (!key.startsWith("sk_test_") || !process.env.FIRESTORE_EMULATOR_HOST) { console.log("REFUSING: needs a test key and the emulators"); process.exit(2); }
const fns = require("../../index.js"); const db = admin.firestore(); const stripe = require("stripe")(key);
(async () => {
  const uid = "shopname" + Date.now(); const email = `${uid}@example.com`;
  await admin.auth().createUser({uid, email, displayName: "It's a Gimmie 609"});
  await db.doc("users/" + uid).set({displayName: "It's a Gimmie 609", sellerAge18At: new Date()});
  const r = await fns.createStripeOnboardingLink.run({auth: {uid, token: {}}, data: {}, rawRequest: {}});
  const a = await stripe.accounts.retrieve(r.accountId); assert.equal(a.livemode || false, false);
  console.log("NEW name on account:", JSON.stringify([(a.individual || {}).first_name, (a.individual || {}).last_name]), "asks for name:", a.requirements.currently_due.filter((x) => /name/.test(x)).join());
  // the old behaviour, to see what a seller in Stefano's position gets
  const old = await stripe.accounts.create({...require("../../lib/connectOnboarding").accountParams({uid: uid + "o", email: "o" + email, displayName: "It's a Gimmie 609", appUrl: "https://teeboxmarket.com"}), individual: {email: "o" + email, first_name: "It's a Gimmie", last_name: "609"}});
  console.log("OLD name on account:", JSON.stringify([old.individual.first_name, old.individual.last_name]), "asks for name:", old.requirements.currently_due.filter((x) => /name/.test(x)).join() || "no");
  const link = await stripe.accountLinks.create({account: old.id, refresh_url: "https://teeboxmarket.com/?stripe=refresh", return_url: "https://teeboxmarket.com/?stripe=onboarded", type: "account_onboarding", collection_options: {fields: "currently_due"}});
  fs.writeFileSync(process.argv[2], JSON.stringify({newAcct: a.id, newUrl: r.url, oldAcct: old.id, oldUrl: link.url}), {mode: 0o600}); process.exit(0);
})().catch((e) => { console.log("FAILED", e.message.slice(0, 300)); process.exit(1); });

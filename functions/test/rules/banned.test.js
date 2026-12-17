// A banned account can't list or start a chat, even with a sign-in it still holds (2026-12-17).
const {test, before, after} = require("node:test");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {initializeTestEnvironment, assertFails, assertSucceeds} = require("@firebase/rules-unit-testing");
const {doc, setDoc, serverTimestamp} = require("firebase/firestore");

let env;
before(async () => {
  env = await initializeTestEnvironment({projectId: "demo-teebox-banned", firestore: {rules: readFileSync(path.join(__dirname, "..", "..", "..", "firestore.rules"), "utf8")}});
  await env.withSecurityRulesDisabled(async (c) => {
    const d = c.firestore();
    await setDoc(doc(d, "users/fine"), {stripeChargesEnabled: true}); await setDoc(doc(d, "users/unbanned"), {banned: false, stripeChargesEnabled: true});
    await setDoc(doc(d, "users/bad"), {banned: true, stripeChargesEnabled: true}); await setDoc(doc(d, "listings/L1"), {sellerId: "seller", status: "active"});
  });
});
after(async () => { if (env) await env.cleanup(); });
const as = (uid) => env.authenticatedContext(uid, {email: uid + "@example.test", email_verified: true}).firestore();
const listing = (uid, id) => setDoc(doc(as(uid), "listings/" + id), {sellerId: uid, title: "Vokey SM9 56", brand: "Titleist", cat: "clubs", ask: 120, condition: "good", desc: "Lightly used", badge: "new",
  specCategory: "other", specs: {}, photos: [], status: "active", createdAt: serverTimestamp(), expiresAt: new Date(Date.now() + 60 * 864e5), quantity: 1, quantitySold: 0, requiresAuth: false, authReviewState: "na"});
const chat = (uid) => setDoc(doc(as(uid), "conversations/L1_" + uid), {participants: [uid, "seller"], listingId: "L1", buyerId: uid, sellerId: "seller", createdAt: serverTimestamp()});

test("chat: banned is refused; everyone else, with or without a users document, is not", async () => {
  await assertFails(chat("bad"));
  for (const u of ["fine", "unbanned", "nodoc"]) await assertSucceeds(chat(u));
});
test("listing: banned is refused where the same listing is accepted from others", async () => {
  await assertSucceeds(listing("fine", "a1")); await assertSucceeds(listing("unbanned", "a2"));
  await assertFails(listing("bad", "a3"));
});

// referrals: only the code's owner may read it; orders: no cross-user writes;
// config: features is public, everything else is admin-only.
const {test, before, after} = require("node:test");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {initializeTestEnvironment, assertFails, assertSucceeds} = require("@firebase/rules-unit-testing");
const {doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs, query, where} = require("firebase/firestore");

let env;
before(async () => {
  env = await initializeTestEnvironment({projectId: "demo-teebox-referrals",
    firestore: {rules: readFileSync(path.join(__dirname, "..", "..", "..", "firestore.rules"), "utf8")}});
  await env.withSecurityRulesDisabled(async (c) => {
    await setDoc(doc(c.firestore(), "referrals/CODE1"), {userId: "owner", code: "CODE1", usedBy: ["x"]});
    for (const k of ["features", "meta", "messaging", "shopifySync"]) await setDoc(doc(c.firestore(), "config/" + k), {x: 1});
    await setDoc(doc(c.firestore(), "orders/o1"), {buyerId: "buyer", sellerId: "seller", fulfillmentStatus: "awaiting_seller_shipment"});
    await setDoc(doc(c.firestore(), "orders/o2"), {buyerId: "buyer", sellerId: "seller", fulfillmentStatus: "shipped"});
  });
});
after(async () => { if (env) await env.cleanup(); });
const anon = () => env.unauthenticatedContext().firestore();
const as = (uid) => env.authenticatedContext(uid, {email: uid + "@example.test", email_verified: true}).firestore();

test("referrals: signed out can neither list nor open one", async () => {
  await assertFails(getDocs(collection(anon(), "referrals")));
  await assertFails(getDoc(doc(anon(), "referrals/CODE1")));
  await assertFails(getDoc(doc(anon(), "referrals/NOPE")));
});
test("referrals: another member can neither list nor open one", async () => {
  await assertFails(getDocs(collection(as("other"), "referrals")));
  await assertFails(getDoc(doc(as("other"), "referrals/CODE1")));
});
test("referrals: the owner can read their own, and still cannot write", async () => {
  await assertSucceeds(getDoc(doc(as("owner"), "referrals/CODE1")));
  await assertSucceeds(getDocs(query(collection(as("owner"), "referrals"), where("userId", "==", "owner"))));
  await assertFails(updateDoc(doc(as("owner"), "referrals/CODE1"), {usedBy: []}));
  await assertFails(setDoc(doc(as("owner"), "referrals/MINE"), {userId: "owner"}));
});
test("orders: a stranger can't read, ship, deliver, edit or delete someone's order", async () => {
  const s = as("stranger");
  await assertFails(getDoc(doc(s, "orders/o1")));
  await assertFails(updateDoc(doc(s, "orders/o1"), {fulfillmentStatus: "shipped", trackingNumber: "1"}));
  await assertFails(updateDoc(doc(s, "orders/o2"), {fulfillmentStatus: "delivered"}));
  await assertFails(updateDoc(doc(s, "orders/o1"), {buyerId: "stranger"}));
  await assertFails(deleteDoc(doc(s, "orders/o1")));
});
test("orders: buyer and seller can't touch money or owner fields", async () => {
  for (const uid of ["buyer", "seller"]) {
    await assertFails(updateDoc(doc(as(uid), "orders/o1"), {amountCents: 1}));
    await assertFails(updateDoc(doc(as(uid), "orders/o1"), {sellerId: uid + "2"}));
  }
});

test("config: features is public; meta, messaging and shopifySync are admin-only", async () => {
  const adm = env.authenticatedContext("adm", {email: "adm@example.test", email_verified: true, admin: true}).firestore();
  await assertSucceeds(getDoc(doc(anon(), "config/features")));
  await assertSucceeds(getDoc(doc(as("member"), "config/features")));
  for (const k of ["meta", "messaging", "shopifySync"]) {
    await assertFails(getDoc(doc(anon(), "config/" + k)));
    await assertFails(getDoc(doc(as("member"), "config/" + k)));
    await assertSucceeds(getDoc(doc(adm, "config/" + k)));
  }
  await assertFails(getDocs(collection(as("member"), "config")));
  await assertFails(setDoc(doc(as("member"), "config/features"), {x: 2}));
});

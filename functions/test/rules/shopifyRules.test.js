// Shopify sync collections are server-only: nobody, not even an admin or the
// seller who owns the connection, reads or writes them from a client. The
// test lists in config/shopifySync are admin-only. Run with `npm run test:rules`.
const {test, before, after} = require("node:test");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {initializeTestEnvironment, assertFails, assertSucceeds} = require("@firebase/rules-unit-testing");
const {doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs, query, where} = require("firebase/firestore");

const SHOP = "teebox-sync-test.myshopify.com";
const DOCS = {
  [`shopifyApps/${SHOP}`]: {shopDomain: SHOP, status: "registered", expectedUid: "s1"},
  [`shopifyConnections/${SHOP}`]: {shopDomain: SHOP, uid: "s1", status: "active"},
  [`shopifySecrets/${SHOP}`]: {accessTokenEnc: "stk1.x"},
  "shopifyItems/teebox-sync-test_1": {shopDomain: SHOP, uid: "s1"},
  "shopifyLinks/L1": {shopDomain: SHOP, uid: "s1"},
  "shopifyEvents/w1": {shopDomain: SHOP},
  "shopifySyncLog/a": {shopDomain: SHOP, uid: "s1"},
  "shopifyOAuthStates/h": {shop: SHOP},
  "shopifyClaims/h": {shopDomain: SHOP},
  "shopifyImports/i": {shopDomain: SHOP, uid: "s1"},
};

let env;
before(async () => {
  env = await initializeTestEnvironment({projectId: "demo-teebox-shopify-rules",
    firestore: {rules: readFileSync(path.join(__dirname, "..", "..", "..", "firestore.rules"), "utf8")}});
  await env.withSecurityRulesDisabled(async (c) => {
    for (const [p, d] of Object.entries(DOCS)) await setDoc(doc(c.firestore(), p), d);
    await setDoc(doc(c.firestore(), "config/shopifySync"), {paused: false, testUids: ["s1"], testShops: [SHOP]});
    await setDoc(doc(c.firestore(), "config/other"), {x: 1});
  });
});
after(async () => { if (env) await env.cleanup(); });

const anon = () => env.unauthenticatedContext().firestore();
const owner = () => env.authenticatedContext("s1", {email: "s1@example.test", email_verified: true}).firestore();
const admin = () => env.authenticatedContext("adm", {email: "adm@example.test", email_verified: true, admin: true}).firestore();

for (const [who, db] of [["signed out", anon], ["the connection's own seller", owner], ["an admin", admin]]) {
  test(`${who}: every Shopify collection refuses read, list, write and delete`, async () => {
    for (const p of Object.keys(DOCS)) {
      const col = p.split("/")[0];
      await assertFails(getDoc(doc(db(), p)));
      await assertFails(getDocs(collection(db(), col)));
      await assertFails(getDocs(query(collection(db(), col), where("uid", "==", "s1"))));
      await assertFails(setDoc(doc(db(), p), {x: 1}));
      await assertFails(updateDoc(doc(db(), p), {x: 2}));
      await assertFails(deleteDoc(doc(db(), p)));
      await assertFails(setDoc(doc(db(), `${col}/new-${who.length}`), {uid: "s1"}));
    }
  });
}

test("config/shopifySync: admins only; so are the other private config docs (2026-12-15)", async () => {
  await assertFails(getDoc(doc(anon(), "config/shopifySync")));
  await assertFails(getDoc(doc(owner(), "config/shopifySync")));
  await assertSucceeds(getDoc(doc(admin(), "config/shopifySync")));
  await assertFails(setDoc(doc(owner(), "config/shopifySync"), {paused: false, testUids: ["s1", "me"]}));
  await assertFails(getDoc(doc(owner(), "config/other")));
  await assertFails(getDoc(doc(anon(), "config/other")));
});

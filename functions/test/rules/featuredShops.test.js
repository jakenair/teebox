// featuredShops: the public sees active shops only; admins manage everything.
const {test, before, after} = require("node:test");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {initializeTestEnvironment, assertFails, assertSucceeds} = require("@firebase/rules-unit-testing");
const {doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs, query, where, orderBy, serverTimestamp} = require("firebase/firestore");

const LOGO = "https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/featured-shops%2Fs1_1.png?alt=media&token=abc";
const shop = (id, over) => ({sellerId: id, displayName: "Shop " + id, logoUrl: LOGO, sortOrder: 10, active: true,
  updatedAt: serverTimestamp(), updatedBy: "adm", ...over});

let env;
before(async () => {
  env = await initializeTestEnvironment({projectId: "demo-teebox-featured-shops",
    firestore: {rules: readFileSync(path.join(__dirname, "..", "..", "..", "firestore.rules"), "utf8")}});
  await env.withSecurityRulesDisabled(async (c) => {
    await setDoc(doc(c.firestore(), "featuredShops/on"), {...shop("on"), updatedAt: new Date()});
    await setDoc(doc(c.firestore(), "featuredShops/off"), {...shop("off", {active: false}), updatedAt: new Date()});
  });
});
after(async () => { if (env) await env.cleanup(); });

const anon = () => env.unauthenticatedContext().firestore();
const seller = (uid = "on") => env.authenticatedContext(uid, {email: uid + "@example.test", email_verified: true}).firestore();
const admin = () => env.authenticatedContext("adm", {email: "adm@example.test", email_verified: true, admin: true}).firestore();

test("signed out: an active shop can be read", async () => {
  await assertSucceeds(getDoc(doc(anon(), "featuredShops/on")));
});
test("signed out: an inactive shop cannot be read, nor a missing one", async () => {
  await assertFails(getDoc(doc(anon(), "featuredShops/off")));
  await assertFails(getDoc(doc(anon(), "featuredShops/nobody")));
});
test("signed out: a list limited to active shops works, and returns only those", async () => {
  const snap = await assertSucceeds(getDocs(query(collection(anon(), "featuredShops"), where("active", "==", true))));
  if (snap.size !== 1 || snap.docs[0].id !== "on") throw new Error("expected only the active shop, got " + snap.docs.map((d) => d.id));
});
test("signed out: an unconstrained list is refused, and so is asking for inactive shops", async () => {
  await assertFails(getDocs(collection(anon(), "featuredShops")));
  await assertFails(getDocs(query(collection(anon(), "featuredShops"), orderBy("sortOrder"))));
  await assertFails(getDocs(query(collection(anon(), "featuredShops"), where("active", "==", false))));
});
test("a signed-in non-admin reads like the public and cannot write, even their own shop", async () => {
  await assertSucceeds(getDoc(doc(seller(), "featuredShops/on")));
  await assertFails(getDoc(doc(seller("off"), "featuredShops/off")));
  await assertFails(getDocs(collection(seller(), "featuredShops")));
  await assertFails(setDoc(doc(seller("new1"), "featuredShops/new1"), shop("new1", {updatedBy: "new1"})));
  await assertFails(updateDoc(doc(seller(), "featuredShops/on"), {sortOrder: 1, updatedAt: serverTimestamp(), updatedBy: "on"}));
  await assertFails(updateDoc(doc(seller("off"), "featuredShops/off"), {active: true, updatedAt: serverTimestamp(), updatedBy: "off"}));
  await assertFails(deleteDoc(doc(seller(), "featuredShops/on")));
});
test("signed out cannot write", async () => {
  await assertFails(setDoc(doc(anon(), "featuredShops/new2"), shop("new2")));
  await assertFails(deleteDoc(doc(anon(), "featuredShops/on")));
});
test("admin: reads everything, creates, updates, turns off and removes", async () => {
  await assertSucceeds(getDoc(doc(admin(), "featuredShops/off")));
  await assertSucceeds(getDoc(doc(admin(), "featuredShops/nobody")));
  const all = await assertSucceeds(getDocs(collection(admin(), "featuredShops")));
  if (all.size !== 2) throw new Error("admin should list both shops, got " + all.size);
  await assertSucceeds(setDoc(doc(admin(), "featuredShops/s1"), shop("s1")));
  await assertSucceeds(updateDoc(doc(admin(), "featuredShops/s1"), {sortOrder: 20, active: false, updatedAt: serverTimestamp(), updatedBy: "adm"}));
  await assertSucceeds(updateDoc(doc(admin(), "featuredShops/s1"), {displayName: "x".repeat(60), updatedAt: serverTimestamp(), updatedBy: "adm"}));
  await assertSucceeds(deleteDoc(doc(admin(), "featuredShops/s1")));
});
test("admin: a malformed shop is refused", async () => {
  const bad = [
    {displayName: ""},
    {displayName: "x".repeat(61)},
    {displayName: 5},
    {sellerId: "someone-else"},
    {sortOrder: "1"},
    {sortOrder: -1},
    {active: "yes"},
    {logoUrl: ""},
    {logoUrl: "http://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/featured-shops%2Fa.png?alt=media"},
    {logoUrl: "https://example.com/logo.png"},
    {logoUrl: "https://firebasestorage.googleapis.com/v0/b/another-project.firebasestorage.app/o/featured-shops%2Fa.png?alt=media"},
    {logoUrl: "https://firebasestorage.googleapis.com/v0/b/teebox-market.firebasestorage.app/o/avatars%2Fu1%2Fa.png?alt=media"},
    {logoUrl: "javascript:alert(1)"},
    {updatedBy: "not-me"},
    {updatedAt: new Date(0)},
    {extra: true},
  ];
  for (const over of bad) await assertFails(setDoc(doc(admin(), "featuredShops/s2"), shop("s2", over)));
  for (const k of ["sellerId", "displayName", "logoUrl", "sortOrder", "active", "updatedAt", "updatedBy"]) {
    const d = shop("s2"); delete d[k];
    await assertFails(setDoc(doc(admin(), "featuredShops/s2"), d));
  }
  await assertFails(updateDoc(doc(admin(), "featuredShops/on"), {displayName: "", updatedAt: serverTimestamp(), updatedBy: "adm"}));
  await assertFails(updateDoc(doc(admin(), "featuredShops/on"), {sortOrder: 3}));
});

// listingsPrivate: the seller and admins read it, nobody writes it.
// listings: a placeholder can't be changed or deleted by any client.
const {test, before, after} = require("node:test");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {initializeTestEnvironment, assertFails, assertSucceeds} = require("@firebase/rules-unit-testing");
const {doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs, query, where, orderBy, limit} = require("firebase/firestore");

let env;
const AT = new Date("2026-12-01T00:00:00Z");
const PH = {status: "removed", unavailable: true, sellerId: "seller", createdAt: AT, title: "Unavailable listing", photos: []};
const FULL = {status: "hidden", hiddenReason: "awaiting_payouts", sellerId: "seller", createdAt: AT, title: "Putter", photos: [], ask: 100};
before(async () => {
  env = await initializeTestEnvironment({projectId: "demo-teebox-private",
    firestore: {rules: readFileSync(path.join(__dirname, "..", "..", "..", "firestore.rules"), "utf8")}});
  await env.withSecurityRulesDisabled(async (c) => {
    const f = c.firestore();
    await setDoc(doc(f, "listings/p1"), PH); await setDoc(doc(f, "listingsPrivate/p1"), {...FULL, _vault: {at: 1, open: false, leases: {}}});
    await setDoc(doc(f, "listings/full"), FULL); await setDoc(doc(f, "listings/del"), FULL); await setDoc(doc(f, "listings/adm"), FULL);
    await setDoc(doc(f, "listings/oddly"), {...PH, status: "active"}); // even if it said active
  });
});
after(async () => { if (env) await env.cleanup(); });
const anon = () => env.unauthenticatedContext().firestore();
const as = (uid, o = {}) => env.authenticatedContext(uid, {email: uid + "@example.test", email_verified: true, ...o}).firestore();
const adm = () => as("adm", {admin: true});

test("the private record: seller and admin read it; signed out and other members don't", async () => {
  await assertSucceeds(getDoc(doc(as("seller"), "listingsPrivate/p1"))); await assertSucceeds(getDoc(doc(adm(), "listingsPrivate/p1")));
  await assertFails(getDoc(doc(anon(), "listingsPrivate/p1"))); await assertFails(getDoc(doc(as("other"), "listingsPrivate/p1")));
});
test("the private record: lists only with your own sellerId; admins see all", async () => {
  const mine = (f, uid) => query(collection(f, "listingsPrivate"), where("sellerId", "==", uid), orderBy("createdAt", "desc"), limit(100));
  await assertSucceeds(getDocs(mine(as("seller"), "seller"))); await assertSucceeds(getDocs(query(collection(adm(), "listingsPrivate"), limit(10))));
  await assertFails(getDocs(mine(as("other"), "seller"))); await assertFails(getDocs(collection(as("seller"), "listingsPrivate"))); await assertFails(getDocs(mine(anon(), "seller")));
});
test("nobody writes the private record from a client", async () => {
  for (const f of [anon(), as("other"), as("seller"), adm()]) {
    await assertFails(updateDoc(doc(f, "listingsPrivate/p1"), {status: "active"})); await assertFails(deleteDoc(doc(f, "listingsPrivate/p1")));
    await assertFails(setDoc(doc(f, "listingsPrivate/new"), {...FULL}));
  }
});
test("a placeholder is readable by anyone and can't be changed or deleted, by the seller or an admin", async () => {
  await assertSucceeds(getDoc(doc(anon(), "listings/p1")));
  for (const id of ["p1", "oddly"]) for (const f of [as("other"), as("seller"), adm()]) {
    await assertFails(updateDoc(doc(f, "listings/" + id), {status: "active"})); await assertFails(updateDoc(doc(f, "listings/" + id), {updatedAt: new Date()}));
    await assertFails(deleteDoc(doc(f, "listings/" + id)));
  }
});
test("a listing that isn't a placeholder works as before", async () => {
  await assertSucceeds(updateDoc(doc(as("seller"), "listings/full"), {updatedAt: new Date()}));
  await assertSucceeds(updateDoc(doc(adm(), "listings/full"), {status: "active"}));
  await assertSucceeds(deleteDoc(doc(as("seller"), "listings/del"))); await assertSucceeds(deleteDoc(doc(adm(), "listings/adm")));
  await assertFails(setDoc(doc(as("seller"), "listings/mine"), {...FULL, unavailable: true}));
});

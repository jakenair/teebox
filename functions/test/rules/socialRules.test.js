// Admin → Social collections: server-write-only, readable by admins only (2026-12-19).
const {test, before, after} = require("node:test");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {initializeTestEnvironment, assertFails, assertSucceeds} = require("@firebase/rules-unit-testing");
const {doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs} = require("firebase/firestore");

const DOCS = {"socialSnapshots/instagram_2026-12-18": {platform: "instagram", date: "2026-12-18", followers: 10},
  "socialPosts/instagram_1": {platform: "instagram", postId: "1"}, "socialAds/2026-12-18_campaign_9": {date: "2026-12-18", spend: 4},
  "socialSync/state": {lastRunAt: new Date()}, "socialSync/nowLock": {lastAtMs: 1}};
const COLS = ["socialSnapshots", "socialPosts", "socialAds", "socialSync"];

let env;
before(async () => {
  env = await initializeTestEnvironment({projectId: "demo-teebox-social-rules",
    firestore: {rules: readFileSync(path.join(__dirname, "..", "..", "..", "firestore.rules"), "utf8")}});
  await env.withSecurityRulesDisabled(async (c) => { for (const [p, d] of Object.entries(DOCS)) await setDoc(doc(c.firestore(), p), d); });
});
after(async () => { if (env) await env.cleanup(); });

const anon = () => env.unauthenticatedContext().firestore();
const user = () => env.authenticatedContext("u1", {email: "u1@example.test", email_verified: true}).firestore();
const team = () => env.authenticatedContext("t1", {email: "t1@example.test", email_verified: true, teamStats: true}).firestore();
const admin = () => env.authenticatedContext("adm", {email: "adm@example.test", email_verified: true, admin: true}).firestore();

test("signed out: every social doc and list is refused", async () => {
  for (const p of Object.keys(DOCS)) await assertFails(getDoc(doc(anon(), p)));
  for (const c of COLS) await assertFails(getDocs(collection(anon(), c)));
});
test("a signed-in member cannot read, even with the stats-team claim", async () => {
  for (const db of [user(), team()]) {
    for (const p of Object.keys(DOCS)) await assertFails(getDoc(doc(db, p)));
    for (const c of COLS) await assertFails(getDocs(collection(db, c)));
  }
});
test("an admin can read docs and lists", async () => {
  for (const p of Object.keys(DOCS)) await assertSucceeds(getDoc(doc(admin(), p)));
  for (const c of COLS) await assertSucceeds(getDocs(collection(admin(), c)));
});
test("nobody writes from a client, admins included: create, update, delete", async () => {
  for (const db of [anon(), user(), team(), admin()]) {
    for (const c of COLS) await assertFails(setDoc(doc(db, c + "/new"), {x: 1}));
    for (const p of Object.keys(DOCS)) {
      await assertFails(updateDoc(doc(db, p), {x: 1}));
      await assertFails(deleteDoc(doc(db, p)));
    }
  }
});
test("an admin cannot reset the sync-now lock to skip the 10-minute limit", async () => {
  await assertFails(setDoc(doc(admin(), "socialSync/nowLock"), {lastAtMs: 0}));
});

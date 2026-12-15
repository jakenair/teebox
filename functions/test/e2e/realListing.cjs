"use strict";
// A listing buyers can't see is in listingsPrivate (lib/listingVault). Suites
// that check what the server did to one read it here: the real record, and on
// the way proof that the public document shows none of it.
const assert = require("node:assert/strict");
const path = require("node:path");
const V = require(path.join(__dirname, "../../lib/listingVault"));
const FIELDS = ["createdAt", "photos", "sellerId", "status", "title", "unavailable"];

/** The real listing's data, or null. */
async function read(db, id) {
  const pub = await db.doc("listings/" + id).get();
  const real = await V.get(db, id);
  if (real.private) {
    const p = pub.data();
    assert.deepEqual(Object.keys(p).filter((k) => !FIELDS.includes(k)), [], id + ": the placeholder shows more than it may");
    assert.deepEqual([p.status, p.title, p.photos], ["removed", "Unavailable listing", []], id);
  }
  return real.exists ? real.data() : null;
}
/** The snapshot an update trigger gets for a change made while the listing is open. */
const snap = async (db, id) => { const l = await read(db, id); return {exists: !!l, id, data: () => l || undefined, ref: db.doc("listings/" + id)}; };
/** Test set-up: change the real listing. */
const update = (db, id, u) => V.withOpen(db, id, () => db.doc("listings/" + id).update(u));

module.exports = {read, snap, update};

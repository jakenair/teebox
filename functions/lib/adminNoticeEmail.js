"use strict";
// The two emails an action on the Admin page sends: a listing was taken down,
// an account was suspended. Wording approved by the founder 2026-12-17.
const admin = require("firebase-admin");

/**
 * @param {{kind: "pulled"|"banned", uid: string, reason: string, key: string, titles: (string[]|undefined), to: (string|undefined)}} o
 * @return {Promise<boolean>} false when there is no address or it wasn't sent
 */
async function send(o) {
  const {resolveUserEmail} = require("./emailRecipient");
  const to = o.to || (await resolveUserEmail(o.uid, null, (u) => admin.auth().getUser(u))).email;
  if (!to) return false;
  const Tpl = require("../emails-build/transactional/AdminNotice");
  const ctx = {kind: o.kind, titles: o.titles || [], reason: o.reason};
  const r = await require("./email").sendEmail({to, uid: o.uid, subject: Tpl.subject(ctx), react: Tpl(ctx), category: "transactional",
    template: "AdminNotice", idempotencyKey: o.key});
  return !!(r && (r.sent || r.id));
}

module.exports = {send};

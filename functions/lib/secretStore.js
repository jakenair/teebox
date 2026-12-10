"use strict";
// Tiny Secret Manager client (REST, via the function's own service account). Used ONLY for the eBay seller
// refresh token: written once at consent, read by the poll. The value never goes to Firestore or logs.
// The service account needs, on that ONE secret: secretmanager.secretVersionAdder + secretmanager.secretAccessor.
const PROJECT = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "teebox-market";
const BASE = "https://secretmanager.googleapis.com/v1";
let clientP = null;
function client() {
  if (!clientP) {
    const {GoogleAuth} = require("google-auth-library");
    clientP = new GoogleAuth({scopes: ["https://www.googleapis.com/auth/cloud-platform"]}).getClient();
  }
  return clientP;
}
const safe = (e) => new Error("Secret Manager HTTP " + ((e && e.response && e.response.status) || (e && e.code) || "error"));

async function addVersion(name, value) {
  try {
    const c = await client();
    await c.request({url: `${BASE}/projects/${PROJECT}/secrets/${name}:addVersion`, method: "POST", data: {payload: {data: Buffer.from(value, "utf8").toString("base64")}}});
  } catch (e) { throw safe(e); }
}

async function readLatest(name) {
  try {
    const c = await client();
    const r = await c.request({url: `${BASE}/projects/${PROJECT}/secrets/${name}/versions/latest:access`, method: "GET"});
    return Buffer.from(r.data.payload.data, "base64").toString("utf8");
  } catch (e) { throw safe(e); }
}

module.exports = {addVersion, readLatest};

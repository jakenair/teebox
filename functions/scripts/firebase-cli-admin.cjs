"use strict";
// Firebase Admin initialization for local admin CLI scripts.
// Falls back to the local user's Firebase CLI login when default credential
// environment settings are absent. Never logs credentials or rewrites CLI config.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createRequire} = require("node:module");

const REFRESH_MARGIN_MS = 60 * 1000;
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

const isText = (v) => typeof v === "string" && v.length > 0;

/** Find an installed Firebase CLI, including cached npx installs. Never downloads one. */
function loadFirebaseCliClient(env = process.env, home = os.homedir()) {
  const roots = [];
  try {
    roots.push(path.dirname(require.resolve("firebase-tools/package.json", {
      paths: [__dirname, path.join(__dirname, "..", "..")],
    })));
  } catch (_) { /* Not installed locally. */ }

  for (const dir of String(env.PATH || "").split(path.delimiter).filter(Boolean)) {
    try {
      const bin = fs.realpathSync(path.join(dir, "firebase"));
      // Standard npm layouts put the executable in firebase-tools/lib/bin.
      for (let p = path.dirname(bin); p !== path.dirname(p); p = path.dirname(p)) {
        if (path.basename(p) === "firebase-tools") {
          roots.push(p);
          break;
        }
      }
    } catch (_) { /* No CLI in this PATH entry. */ }
  }

  roots.push(
      path.join(home, ".local", "lib", "node_modules", "firebase-tools"),
      path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "firebase-tools"),
      path.join(path.dirname(process.execPath), "node_modules", "firebase-tools"),
      "/usr/local/lib/node_modules/firebase-tools",
      "/usr/lib/node_modules/firebase-tools",
  );
  if (env.APPDATA) roots.push(path.join(env.APPDATA, "npm", "node_modules", "firebase-tools"));

  const cache = env.npm_config_cache || env.NPM_CONFIG_CACHE ||
    path.join(home, process.platform === "win32" ? "AppData/Local/npm-cache" : ".npm");
  const npx = path.join(cache, "_npx");
  try {
    for (const entry of fs.readdirSync(npx).sort()) {
      roots.push(path.join(npx, entry, "node_modules", "firebase-tools"));
    }
  } catch (_) { /* No npx cache. */ }

  for (const root of roots) {
    const apiPath = path.join(root, "lib", "api.js");
    if (!fs.existsSync(apiPath)) continue;
    try {
      const api = require(apiPath);
      const clientId = api.clientId();
      const clientSecret = api.clientSecret();
      if (isText(clientId) && isText(clientSecret)) return {clientId, clientSecret};
    } catch (_) { /* Try another installation without exposing its errors. */ }
  }
  throw new Error("Firebase CLI is required to refresh the saved login. Install firebase-tools or configure GOOGLE_APPLICATION_CREDENTIALS.");
}

function initializeCliFirestore(admin, projectId, deps = {}) {
  const env = deps.env || process.env;
  const now = deps.now || Date.now;
  const fetchFn = deps.fetch || globalThis.fetch;
  const home = deps.home || os.homedir();
  const configPath = path.join(home, ".config", "configstore", "firebase-tools.json");
  const defaultInit = () => {
    admin.initializeApp({projectId});
    return admin.firestore();
  };

  if (env.FIRESTORE_EMULATOR_HOST || env.GOOGLE_APPLICATION_CREDENTIALS) {
    return defaultInit();
  }

  function readTokens() {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      return (config && config.tokens) || null;
    } catch (e) {
      if (e && e.code === "ENOENT") return null;
      // JSON parser errors can contain parts of the file; never expose them.
      throw new Error("Could not read the Firebase CLI configuration.");
    }
  }

  let initial;
  try {
    initial = readTokens();
  } catch (e) {
    console.error("[note] Could not read Firebase CLI configuration; using default credentials.");
    return defaultInit();
  }

  const usable = (t) => t && ((isText(t.access_token) && Number(t.expires_at) > now()) || isText(t.refresh_token));
  if (!usable(initial)) return defaultInit();

  let refreshed = null;
  let pending = null;

  async function obtainToken() {
    const saved = readTokens();
    if (!usable(saved)) {
      throw new Error("Firebase CLI login is missing or expired. Run firebase login --reauth.");
    }

    let current = saved;
    if (refreshed && refreshed.refresh_token === saved.refresh_token &&
        Number(refreshed.expires_at) > Number(saved.expires_at || 0)) {
      current = refreshed;
    }
    const remainingMs = isText(current.access_token) ? Number(current.expires_at) - now() : 0;
    if (remainingMs > REFRESH_MARGIN_MS ||
        (remainingMs >= 1000 && !isText(saved.refresh_token))) {
      return {access_token: current.access_token, expires_in: Math.floor(remainingMs / 1000)};
    }

    if (!isText(saved.refresh_token)) {
      throw new Error("Firebase CLI login is expired. Run firebase login --reauth.");
    }

    let client;
    try {
      client = (deps.loadClient || loadFirebaseCliClient)(env, home);
    } catch (_) {
      throw new Error("Could not load Firebase CLI to refresh the saved login. Install firebase-tools or configure GOOGLE_APPLICATION_CREDENTIALS.");
    }

    try {
      const started = now();
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: saved.refresh_token,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      });
      const res = await fetchFn(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: {"Content-Type": "application/x-www-form-urlencoded"},
        body,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error("refresh rejected");
      const data = await res.json();
      const expiresIn = Number(data && data.expires_in);
      if (!data || !isText(data.access_token) || !Number.isFinite(expiresIn) || expiresIn < 1) {
        throw new Error("invalid refresh response");
      }
      refreshed = {
        access_token: data.access_token,
        expires_at: started + expiresIn * 1000,
        refresh_token: saved.refresh_token,
      };
      return {
        access_token: data.access_token,
        expires_in: Math.max(1, Math.floor((refreshed.expires_at - now()) / 1000)),
      };
    } catch (_) {
      // Do not attach the original error: it may contain request or response data.
      throw new Error("Could not refresh the Firebase CLI login. Run firebase login --reauth.");
    }
  }

  const credential = {
    getAccessToken: async () => {
      if (!pending) {
        pending = obtainToken().finally(() => {
          pending = null;
        });
      }
      const token = await pending;
      return {...token};
    },
  };
  // Firebase Admin Firestore only accepts service-account or default credentials.
  // Use the same underlying Firestore client with an in-memory OAuth adapter.
  const {Firestore} = createRequire(require.resolve("firebase-admin"))("@google-cloud/firestore");
  const {GoogleAuth} = require("google-auth-library");
  const authClient = {
    universeDomain: "googleapis.com",
    async getRequestHeaders() {
      const {access_token} = await credential.getAccessToken();
      return {Authorization: "Bearer " + access_token};
    },
    async getAccessToken() {
      const {access_token} = await credential.getAccessToken();
      return {token: access_token};
    },
  };
  admin.initializeApp({projectId});
  return new Firestore({
    projectId,
    auth: new GoogleAuth({projectId, authClient}),
  });
}

module.exports = {initializeCliFirestore, loadFirebaseCliClient};

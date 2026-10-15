const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const LIB = path.resolve(__dirname, "../../lib/sentry.js");
function fresh(env) {
  delete require.cache[LIB];
  for (const k of Object.keys(require.cache)) if (k.includes("@sentry")) delete require.cache[k];
  if (env === undefined) delete process.env.SENTRY_DSN; else process.env.SENTRY_DSN = env;
  return require(LIB);
}
test("no SENTRY_DSN: wrapFunction returns the handler itself (true no-op)", () => {
  const s = fresh(undefined);
  const h = async () => 1;
  assert.strictEqual(s.wrapFunction("x", "onCall", h), h);
  assert.strictEqual(s.isEnabled(), false);
});
test("PLACEHOLDER DSN counts as missing", () => {
  const s = fresh("https://PLACEHOLDER@sentry.io/1");
  const h = async () => 1;
  assert.strictEqual(s.wrapFunction("x", "onCall", h), h);
});
test("with DSN: errors are captured, flushed and RETHROWN; expected HttpsError is not reported", async () => {
  const calls = {init: 0, captured: [], flushed: 0};
  const fakeId = require.resolve("@sentry/node");
  require.cache[fakeId] = {id: fakeId, filename: fakeId, loaded: true, exports: {
    init: () => { calls.init++; },
    withScope: (fn) => fn({setTag() {}, setUser() {}, setContext() {}}),
    captureException: (e) => calls.captured.push(e.message),
    flush: async () => { calls.flushed++; return true; },
  }};
  delete require.cache[LIB]; process.env.SENTRY_DSN = "https://abc@o1.ingest.sentry.io/1";
  const s = require(LIB);
  const boom = s.wrapFunction("refundOrder", "onCall", async () => { throw new Error("stripe exploded"); });
  await assert.rejects(boom({auth: {uid: "u1"}}), /stripe exploded/);
  assert.deepStrictEqual(calls.captured, ["stripe exploded"]);
  assert.strictEqual(calls.flushed, 1);
  class HttpsError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
  const denied = s.wrapFunction("refundOrder", "onCall", async () => { throw new HttpsError("permission-denied", "nope"); });
  await assert.rejects(denied({auth: {uid: "u1"}}), /nope/);
  assert.strictEqual(calls.captured.length, 1, "expected HttpsError must not be reported");
  const ok = s.wrapFunction("x", "onSchedule", async (ev) => ev.n + 1);
  assert.strictEqual(await ok({n: 1}), 2);
  delete process.env.SENTRY_DSN; delete require.cache[fakeId]; delete require.cache[LIB];
});

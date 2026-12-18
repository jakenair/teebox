"use strict";
// keepalive.yml (2026-12-18): re-enables the scheduled workflows weekly so the
// 60-day inactivity shutoff never stops the 2-hour listing-page refresh.
// It must stay API-only: no checkout, no commit/push, only actions: write.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const y = fs.readFileSync(path.join(__dirname, "..", "..", "..", ".github/workflows/keepalive.yml"), "utf8");
const code = y.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");

test("keepalive.yml: weekly schedule + manual run", () => {
  assert.match(code, /schedule:\s*\n\s*- cron: "41 9 \* \* 1"/);
  assert.match(code, /workflow_dispatch:/);
});

test("keepalive.yml: token can only manage Actions (no contents, no admin)", () => {
  const perms = code.match(/^permissions:\n((?:[ \t]+.+\n)+)/m)[1].trim().split("\n").map((s) => s.trim());
  assert.deepEqual(perms, ["actions: write"]);
});

test("keepalive.yml: never checks out, commits, pushes or touches protection/secrets", () => {
  for (const bad of [/actions\/checkout/, /\bgit\s/, /\bpush\b/, /protection/i, /\/secrets/, /\/branches/, /contents:/]) {
    assert.doesNotMatch(code, bad, String(bad));
  }
  assert.match(code, /actions\/workflows\/\$wf\/enable/);
  assert.match(code, /for wf in pages\.yml keepalive\.yml/);
});

// DR108: cleanup resolves the store the operator configured (D219) and selects only demonstrable test records (D220).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { isTestPollutionPath, planRetention } from "../src/core/retention.js";

const cliRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DAY = 24 * 60 * 60 * 1000;

// Real paths: the CLI refuses a state root reached through a symlink (macOS /var is one), and the expected paths below are compared as strings.
function tmp(prefix: string): string { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

function record(dir: string, id: string, ageDays: number, extra: Record<string, unknown> = {}): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const at = new Date(Date.now() - ageDays * DAY);
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, sessionId: id, taskId: id, id, title: id, workspace: "/home/user/w", messages: [], status: "completed", updatedAt: at.toISOString(), createdAt: at.toISOString(), ...extra }));
  fs.utimesSync(file, at, at);
  return file;
}

const sha = (file: string): string => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

interface Roots { home: string; state: string; defaults: string[]; configured: string[] }

/** An expired session and task under the default home store, and another pair under a separate NEXUS_STATE_DIR. */
function roots(): Roots {
  const home = tmp("nexus-dr108-home-");
  const state = tmp("nexus-dr108-state-");
  const defaults = [record(path.join(home, ".nexus", "sessions"), "home-old-session", 200), record(path.join(home, ".nexus", "tasks"), "home-old-task", 200)];
  const configured = [record(path.join(state, "sessions"), "cfg-old-session", 200), record(path.join(state, "tasks"), "cfg-old-task", 200)];
  return { home, state, defaults, configured };
}

function cli(r: Roots, args: string[], extra: Record<string, string> = {}): { status: number | null; stdout: string; out: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: r.home, XDG_CONFIG_HOME: path.join(r.home, ".config"), NODE_ENV: "test", NEXUS_STATE_DIR: r.state, NEXUS_GC_STARTUP_BUDGET_MS: "60000", ...extra };
  if (!("NEXUS_GC" in extra)) delete env.NEXUS_GC;
  const x = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", ...args], { cwd: cliRoot, encoding: "utf8", timeout: 120_000, env, input: "" });
  return { status: x.status, stdout: x.stdout, out: `${x.stdout}${x.stderr}` };
}

const cleanup = (r: Roots) => { fs.rmSync(r.home, { recursive: true, force: true }); fs.rmSync(r.state, { recursive: true, force: true }); };

describe("DR108 D219: preview, execution and automatic cleanup use the configured store", () => {
  test("gc --dry-run proposes exactly the configured records; gc removes them and leaves the default store byte-identical", { timeout: 240_000 }, () => {
    const r = roots();
    try {
      const before = r.defaults.map(sha);
      const preview = cli(r, ["gc", "--dry-run", "--json"]);
      assert.equal(preview.status, 0, preview.out);
      const proposed = (JSON.parse(preview.stdout).deletedItems as Array<{ primaryFile: string }>).map((i) => i.primaryFile).sort();
      assert.deepEqual(proposed, [...r.configured].sort());
      for (const file of [...r.defaults, ...r.configured]) assert.ok(fs.existsSync(file), "a preview deletes nothing");

      const run = cli(r, ["gc", "--json"]);
      assert.equal(run.status, 0, run.out);
      const removed = (JSON.parse(run.stdout).deletedItems as Array<{ primaryFile: string }>).map((i) => i.primaryFile).sort();
      assert.deepEqual(removed, [...r.configured].sort(), "the removed paths equal the proposed paths");
      for (const file of r.configured) assert.equal(fs.existsSync(file), false);
      assert.deepEqual(r.defaults.map(sha), before, "the default store is untouched");
    } finally { cleanup(r); }
  });

  test("automatic start-up cleanup collects the configured store and leaves the default store alone", { timeout: 240_000 }, () => {
    const r = roots();
    try {
      cli(r, ["repl"], { NEXUS_GC: "auto" });
      for (const file of r.configured) assert.equal(fs.existsSync(file), false, file);
      for (const file of r.defaults) assert.ok(fs.existsSync(file), file);
    } finally { cleanup(r); }
  });

  test("control: without NEXUS_STATE_DIR the home store is collected", { timeout: 240_000 }, () => {
    const r = roots();
    try {
      const run = cli(r, ["gc", "--json"], { NEXUS_STATE_DIR: "" });
      assert.equal(run.status, 0, run.out);
      for (const file of r.defaults) assert.equal(fs.existsSync(file), false, file);
      for (const file of r.configured) assert.ok(fs.existsSync(file), file);
    } finally { cleanup(r); }
  });

  test("the API takes the store from stateDir, and an explicit home keeps its own store", () => {
    const r = roots();
    try {
      const viaState = planRetention({ home: r.home, stateDir: r.state }).reclaimableItems.map((i) => i.primaryFile).sort();
      assert.deepEqual(viaState, [...r.configured].sort());
      const viaHome = planRetention({ home: r.home }).reclaimableItems.map((i) => i.primaryFile).sort();
      assert.deepEqual(viaHome, [...r.defaults].sort());
    } finally { cleanup(r); }
  });
});

describe("DR108 D220: test-pollution selection is limited to demonstrable test records", () => {
  test("path classification: only the exact generated shapes of the test helpers, directly under a temp root", () => {
    const real = ["nexus-app-test-AbC123", "nexus-test-home-AbC123", "nexus-test-shards-x9Y8z7", "nexus-test-pkg-000000", "perm-ws-AbC123", "perm-home-Zz9Yy8"];
    for (const root of new Set(["/tmp", os.tmpdir()])) for (const name of real) assert.equal(isTestPollutionPath(`${root}/${name}`), true, `${root}/${name}`);
    const NEGATIVE = [
      // real-looking project names under the prefixes
      "/tmp/nexus-test-myproject", "/tmp/nexus-test-", "/tmp/nexus-test-workspace", "/tmp/nexus-app-test-", "/tmp/nexus-app-test-myapp",
      "/tmp/nexus-test-home-", "/tmp/nexus-test-real-project", "/tmp/perm-project", "/tmp/perm-", "/tmp/permanent-notes", "/tmp/perm-ws-", "/tmp/perm-wsx-AbC123",
      // wrong suffix length or charset
      "/tmp/nexus-app-test-123", "/tmp/nexus-app-test-AbC1234", "/tmp/perm-ws-AbC123456", "/tmp/nexus-test-home-AbC12!", "/tmp/nexus-test-home-AbC-23", "/tmp/nexus-test-café-🚀",
      // traversal tails and non-normal forms
      "/tmp/perm-ws-abcdef/../../home/u/proj", "/tmp/perm-ws-abcdef/..", "/tmp/x/../perm-ws-AbC123", "/tmp/./perm-ws-AbC123", "/tmp//perm-ws-AbC123", "/tmp/perm-ws-AbC123/.",
      // nested paths and trailing slashes
      "/tmp/perm-ws-AbC123/src", "/tmp/nexus-app-test-AbC123/repo", "/tmp/perm-ws-AbC123/", "/tmp/nexus-test-home-AbC123/",
      // case variants
      "/tmp/Perm-ws-AbC123", "/tmp/PERM-WS-AbC123", "/tmp/NEXUS-TEST-home-AbC123", "/TMP/perm-ws-AbC123",
      // not under a temp root, relative, or hostile
      "/home/user/perm-ws-AbC123", "/tmp/other/nexus-test-home-AbC123", "/var/tmp/x/perm-ws-AbC123", "tmp/perm-ws-AbC123", "perm-ws-AbC123", "./perm-ws-AbC123",
      "/tmp/perm-ws-AbC123\u0000", "/tmp/perm-ws-AbC123\n", "",
    ];
    for (const no of NEGATIVE) assert.equal(isTestPollutionPath(no), false, JSON.stringify(no));
    assert.equal(isTestPollutionPath(undefined), false);
  });

  test("an ordinary project under /tmp/perm-* is not selected; genuine fixtures are; pinned and current controls survive", () => {
    const home = tmp("nexus-dr108-pollution-");
    try {
      const sessions = path.join(home, ".nexus", "sessions");
      const fixtures = [
        record(sessions, "fixture-perm-ws", 1, { workspace: "/tmp/perm-ws-AbC123" }),
        record(sessions, "fixture-app-test", 1, { workspace: "/tmp/nexus-app-test-Zz42Qq" }),
      ];
      const ordinary = [
        record(sessions, "ordinary-perm-project", 1, { workspace: "/tmp/perm-project" }),
        record(sessions, "ordinary-nexus-test-project", 1, { workspace: "/tmp/nexus-test-myproject" }),
        record(sessions, "ordinary-traversal", 1, { workspace: "/tmp/perm-ws-abcdef/../../home/u/proj" }),
        record(sessions, "ordinary-nested", 1, { workspace: "/tmp/nexus-app-test-AbC123/repo" }),
      ];
      const pinned = record(sessions, "pinned-fixture", 1, { workspace: "/tmp/perm-ws-AbC123", pinned: true });
      const current = record(sessions, "current-fixture", 1, { workspace: "/tmp/perm-ws-AbC123" });
      const plan = planRetention({ home, onlyTestPollution: true, currentSessionId: "current-fixture" });
      assert.deepEqual(plan.reclaimableItems.map((i) => i.primaryFile).sort(), [...fixtures].sort());
      for (const file of [...ordinary, pinned, current]) assert.ok(!plan.reclaimableItems.some((i) => i.primaryFile === file), file);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test("the help text names the exact patterns", { timeout: 120_000 }, () => {
    const r = roots();
    try {
      const help = cli(r, ["gc", "--help"]);
      assert.match(help.out, /perm-ws-/);
      assert.match(help.out, /nexus-app-test-/);
    } finally { cleanup(r); }
  });
});

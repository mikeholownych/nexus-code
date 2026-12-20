// DR109: the preview's follow-up command keeps the preview's options, and incomplete cleanup is not reported as success
// (D221, D222). Real CLI against a disposable HOME.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gcIncompleteReasons } from "../src/core/retention.js";
import { acquireFileGuard, releaseFileGuard } from "../src/core/file_guard.js";

const cliRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DAY = 24 * 60 * 60 * 1000;

function record(dir: string, id: string, ageDays: number, workspace = "/home/user/w"): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const at = new Date(Date.now() - ageDays * DAY);
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, sessionId: id, taskId: id, id, title: id, workspace, messages: [], status: "completed", updatedAt: at.toISOString(), createdAt: at.toISOString() }));
  fs.utimesSync(file, at, at);
  return file;
}

interface Fx { home: string; sessions: string; aged5: string; aged200: string; fresh: string; pollution: string }

function fixture(): Fx {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dr109-"));
  const sessions = path.join(home, ".nexus", "sessions");
  return {
    home, sessions,
    aged200: record(sessions, "aged-200", 200),
    aged5: record(sessions, "aged-5", 5),
    fresh: record(sessions, "fresh-1", 1),
    pollution: record(sessions, "pollution-1", 1, "/tmp/nexus-app-test-77/repo"),
  };
}

function gc(fx: { home: string }, args: string[]): { status: number | null; stdout: string; stderr: string; out: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fx.home, XDG_CONFIG_HOME: path.join(fx.home, ".config"), NODE_ENV: "test" };
  delete env.NEXUS_GC; delete env.NEXUS_STATE_DIR;
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "gc", ...args], { cwd: cliRoot, encoding: "utf8", timeout: 120_000, env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` };
}

const plain = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");
const exists = (...files: string[]): boolean[] => files.map((f) => fs.existsSync(f));

describe("DR109 D221: the preview's follow-up command keeps every option", () => {
  const CASES: Array<[string, string[], string[]]> = [
    ["default", ["--dry-run"], []],
    ["restricted", ["--dry-run", "--only-test-pollution", "--max-age-days", "3"], ["--only-test-pollution", "--max-age-days", "3"]],
    ["custom limits", ["--max-size-mb", "1", "--dry-run", "--max-age-days", "3"], ["--max-age-days", "3", "--max-size-mb", "1"]],
    ["test pollution only", ["--only-test-pollution", "--dry-run"], ["--only-test-pollution"]],
  ];
  for (const [label, previewArgs, expectedArgs] of CASES) {
    test(`${label}: the printed command is the preview with only --dry-run removed, and it selects the same records`, { timeout: 240_000 }, () => {
      const fx = fixture();
      try {
        const proposed = (JSON.parse(gc(fx, [...previewArgs, "--json"]).stdout).deletedItems as Array<{ primaryFile: string }>).map((i) => i.primaryFile).sort();
        const preview = gc(fx, previewArgs);
        assert.equal(preview.status, 0, preview.out);
        const match = plain(preview.stdout).match(/Run '(nexus gc[^']*)'/);
        assert.ok(match, preview.stdout);
        assert.equal(match[1], ["nexus gc", ...expectedArgs].join(" "));
        assert.doesNotMatch(match[1], /--dry-run/);
        const before = [fx.aged200, fx.aged5, fx.fresh, fx.pollution];
        assert.deepEqual(exists(...before), [true, true, true, true], "the preview deleted nothing");
        const run = gc(fx, match[1].split(" ").slice(2));
        assert.equal(run.status, 0, run.out);
        const removed = before.filter((f) => !fs.existsSync(f)).sort();
        assert.deepEqual(removed, proposed, "the command removes exactly what the preview proposed");
      } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
    });
  }
});

describe("DR109 D222: busy or skipped cleanup is not reported as success", () => {
  function held<T>(fx: Fx, run: () => T): T {
    const guard = acquireFileGuard(path.join(fx.sessions, ".nexus-state.guard"));
    assert.ok(guard, "the test holds the store guard");
    try { return run(); } finally { releaseFileGuard(guard); }
  }

  test("human output names the skipped store, exits nonzero and keeps every record; a retry after release succeeds", { timeout: 240_000 }, () => {
    const fx = fixture();
    try {
      const busy = held(fx, () => gc(fx, []));
      assert.notEqual(busy.status, 0, busy.out);
      assert.doesNotMatch(plain(busy.stdout), /Garbage Collection Complete/);
      assert.match(plain(busy.out), /busy/i);
      assert.deepEqual(exists(fx.aged200, fx.aged5, fx.fresh), [true, true, true]);
      const retry = gc(fx, []);
      assert.equal(retry.status, 0, retry.out);
      assert.match(plain(retry.stdout), /Garbage Collection Complete/);
      assert.equal(fs.existsSync(fx.aged200), false, "the retry reclaims the record");
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("--json keeps the error list and exits nonzero", { timeout: 240_000 }, () => {
    const fx = fixture();
    try {
      const busy = held(fx, () => gc(fx, ["--json"]));
      assert.notEqual(busy.status, 0, busy.out);
      const parsed = JSON.parse(busy.stdout);
      assert.ok(parsed.errors.length > 0 && /busy/i.test(parsed.errors[0].error));
      assert.equal(parsed.incomplete, true, "the JSON states the run is incomplete");
      assert.ok(Array.isArray(parsed.incompleteReasons) && parsed.incompleteReasons.some((r: string) => /busy/i.test(r)), JSON.stringify(parsed.incompleteReasons));
      assert.equal(fs.existsSync(fx.aged200), true);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("controls: a successful empty plan and a dry run on a busy store exit zero", { timeout: 240_000 }, () => {
    const fx = fixture();
    try {
      const preview = held(fx, () => gc(fx, ["--dry-run"]));
      assert.equal(preview.status, 0, preview.out);
      const empty = gc(fx, ["--max-age-days", "9999"]);
      assert.equal(empty.status, 0, empty.out);
      assert.match(plain(empty.stdout), /Garbage Collection Complete/);
      assert.match(plain(empty.stdout), /Reclaimed: 0 items/);
      const json = JSON.parse(gc(fx, ["--max-age-days", "9999", "--json"]).stdout);
      assert.equal(json.incomplete, false);
      assert.deepEqual(json.incompleteReasons, []);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });
});

describe("DR109 review: what makes a run incomplete", () => {
  const base = { dryRun: false, scannedCount: 0, scannedBytes: 0, deletedCount: 0, deletedBytes: 0, deletedItems: [], byKind: {} as any, errors: [], timedOut: false, durationMs: 1 };
  test("errors and a deadline each make a run incomplete with a reason; a clean run has none", () => {
    assert.deepEqual(gcIncompleteReasons(base), []);
    assert.deepEqual(gcIncompleteReasons({ ...base, timedOut: true }), ["the time budget ran out before every record was considered"]);
    assert.deepEqual(gcIncompleteReasons({ ...base, errors: [{ path: "/s", error: "State store is busy; collection skipped" }] }), ["/s: State store is busy; collection skipped"]);
    assert.equal(gcIncompleteReasons({ ...base, timedOut: true, errors: [{ path: "/s", error: "x" }] }).length, 2);
  });
  test("gc --help documents the exit status", { timeout: 120_000 }, () => {
    const fx = fixture();
    try { assert.match(plain(gc(fx, ["--help"]).stdout), /exits? 1.*(skipped|failed|time budget)/is); } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });
});

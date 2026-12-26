import { test, describe } from "node:test";
import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import mutableFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { SessionManager } from "../src/session.js";
import { CheckpointManager } from "../src/checkpoint.js";
import { FlightRecorder } from "../src/flight.js";
import {
  planRetention,
  runRetentionGc,
  maybeRunDailyGc,
  acknowledgeDailyGc,
  getGcState,
  scanTasks,
  scanSessions,
} from "../src/core/retention.js";
import { exitZero } from "./helpers/expected_errors.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("PLAN-08 PR-8c: Persistence retention, GC, and indexed sessions (REQ-PER-102, DEC-11, ACC-PER-02)", () => {
  test("Session indexing with rebuild-on-miss and performance (1k sessions lists in < 500 ms)", () => {
    const testHome = tmp("session-index-home-");
    const sessionsDir = path.join(testHome, ".nexus", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });

    try {
      const sm = new SessionManager(sessionsDir);
      const indexPath = sm.getIndexPath();

      // Seed 1,000 sessions quickly
      const now = Date.now();
      for (let i = 0; i < 1000; i++) {
        const sessionId = `session-${String(i).padStart(4, "0")}`;
        const filePath = path.join(sessionsDir, `${sessionId}.json`);
        const data = {
          schemaVersion: 1,
          sessionId,
          taskId: sessionId,
          id: sessionId,
          title: `Session ${i}`,
          workspace: `/home/user/project-${i % 10}`,
          workspacePath: `/home/user/project-${i % 10}`,
          messages: [{ role: "user", content: `Hello ${i}` }],
          updatedAt: new Date(now - i * 1000).toISOString(),
          createdAt: new Date(now - i * 1000).toISOString(),
          status: "completed",
        };
        fs.writeFileSync(filePath, JSON.stringify(data));
      }

      // Initial list: builds index.json
      const startBuild = performance.now();
      const list1 = sm.listSessions();
      const buildDuration = performance.now() - startBuild;
      assert.equal(list1.length, 1000);
      assert.ok(fs.existsSync(indexPath), "index.json must be created");

      // Second list: reads from index.json - MUST BE FAST (< 500 ms, target < 50 ms)
      const startCached = performance.now();
      const list2 = sm.listSessions();
      const cachedDuration = performance.now() - startCached;
      assert.equal(list2.length, 1000);
      assert.ok(cachedDuration < 500, `Cached listSessions took ${cachedDuration} ms, must be under 500 ms`);

      // Rebuild on miss: delete index.json
      fs.unlinkSync(indexPath);
      assert.equal(fs.existsSync(indexPath), false);
      const list3 = sm.listSessions();
      assert.equal(list3.length, 1000);
      assert.ok(fs.existsSync(indexPath), "index.json must be rebuilt when missing");
    } finally {
      fs.rmSync(testHome, { recursive: true, force: true });
    }
  });

  test("ACC-PER-02: seed 10k tasks and 2k sessions; gc --dry-run reports and gc brings store under cap", () => {
    const testHome = tmp("gc-scale-home-");
    const nexusDir = path.join(testHome, ".nexus");
    const tasksDir = path.join(nexusDir, "tasks");
    const sessionsDir = path.join(nexusDir, "sessions");
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });

    try {
      const now = Date.now();
      const oldTime = new Date(now - 120 * 24 * 60 * 60 * 1000); // 120 days ago (expired by age)

      // 1. Seed 10,000 tasks
      // 8,000 old (>90 days), 2,000 recent
      for (let i = 0; i < 10000; i++) {
        const taskId = `task-${String(i).padStart(5, "0")}`;
        const filePath = path.join(tasksDir, `${taskId}.json`);
        const isOld = i < 8000;
        const taskData = {
          schemaVersion: 1,
          taskId,
          sessionId: taskId,
          id: taskId,
          workspacePath: isOld && i < 2000 ? `/tmp/nexus-app-test-${i.toString(36).padStart(6, "a")}` : `/home/user/work-${i % 20}`,
          updatedAt: (isOld ? oldTime : new Date()).toISOString(),
        };
        fs.writeFileSync(filePath, JSON.stringify(taskData));
        if (isOld) {
          fs.utimesSync(filePath, oldTime, oldTime);
        }
      }

      // 2. Seed 2,000 sessions (1,500 old, 500 recent, 1 pinned, 1 current)
      for (let i = 0; i < 2000; i++) {
        const sessionId = `session-${String(i).padStart(4, "0")}`;
        const filePath = path.join(sessionsDir, `${sessionId}.json`);
        const isOld = i < 1500;
        const sessionData = {
          schemaVersion: 1,
          sessionId,
          taskId: sessionId,
          id: sessionId,
          title: `Session ${i}`,
          workspace: `/home/user/work-${i % 10}`,
          updatedAt: (isOld ? oldTime : new Date()).toISOString(),
          pinned: i === 10, // session-0010 is pinned!
        };
        fs.writeFileSync(filePath, JSON.stringify(sessionData));
        if (isOld) {
          fs.utimesSync(filePath, oldTime, oldTime);
        }
      }

      // Build session index
      const sm = new SessionManager(sessionsDir);
      sm.rebuildIndex();

      // 3. Dry run: plan retention
      const currentSessionId = "session-0020"; // session-0020 is current
      const plan = planRetention({
        home: testHome,
        currentSessionId,
        maxAgeDays: 90,
        maxSizeBytes: 5 * 1024 * 1024, // 5 MB cap
      });

      assert.equal(plan.totalScannedCount, 12000, "Must scan all 12,000 records");
      assert.ok(plan.reclaimableCount >= 9400, `Expected >= 9400 reclaimable items, got ${plan.reclaimableCount}`);

      // Ensure pinned and current sessions are NOT in reclaimable
      assert.equal(plan.reclaimableItems.some((item) => item.id === "session-0010"), false, "Pinned session must not be reclaimable");
      assert.equal(plan.reclaimableItems.some((item) => item.id === "session-0020"), false, "Current session must not be reclaimable");

      // 4. Test --only-test-pollution dry-run
      const pollutionPlan = planRetention({
        home: testHome,
        onlyTestPollution: true,
      });
      assert.ok(pollutionPlan.reclaimableCount >= 1000, `Expected test pollution items, got ${pollutionPlan.reclaimableCount}`);
      assert.ok(pollutionPlan.reclaimableItems.every((item) => item.testPollution));

      // 5. Execute GC
      const gcResult = runRetentionGc({
        home: testHome,
        currentSessionId,
        maxAgeDays: 90,
        maxSizeBytes: 5 * 1024 * 1024,
      });

      assert.equal(gcResult.dryRun, false);
      assert.ok(gcResult.deletedCount >= 9400, `Deleted count should be >= 9400, got ${gcResult.deletedCount}`);

      // Verify pinned and current survived on disk
      assert.ok(fs.existsSync(path.join(sessionsDir, "session-0010.json")), "Pinned session must survive on disk");
      assert.ok(fs.existsSync(path.join(sessionsDir, "session-0020.json")), "Current session must survive on disk");

      // Verify session listing works cleanly after GC
      const remainingSessions = sm.listSessions();
      assert.ok(remainingSessions.length > 0 && remainingSessions.length <= 600);
      assert.ok(remainingSessions.some((s) => s.id === "session-0010"));
    } finally {
      fs.rmSync(testHome, { recursive: true, force: true });
    }
  });

  test("Checkpoints git ref and snapshot pruning, flights pruning", () => {
    const testHome = tmp("cp-ret-home-");
    const testWs = tmp("cp-ret-ws-");

    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: testWs, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: testWs, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@test.local"], { cwd: testWs, stdio: "ignore" });
      fs.writeFileSync(path.join(testWs, "file.txt"), "hello\n");
      execFileSync("git", ["add", "."], { cwd: testWs, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: testWs, stdio: "ignore" });

      const origHome = process.env.HOME;
      process.env.HOME = testHome;

      try {
        // Create checkpoint
        const cpManager = new CheckpointManager(testWs);
        const cp = cpManager.createCheckpoint("Test Checkpoint");
        assert.ok(cp.id);

        // Verify git ref exists
        const refBefore = execSync(`git rev-parse refs/nexus/checkpoints/${cp.id}`, { cwd: testWs, encoding: "utf8" }).trim();
        assert.ok(refBefore);

        // Record a flight log
        const flightRecorder = new FlightRecorder(testWs);
        flightRecorder.recordTurnStart(1, "test prompt");
        const flightLogPath = flightRecorder.getLogPath();
        assert.ok(fs.existsSync(flightLogPath));

        // Age them out
        const oldTime = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
        const cpJson = path.join(cpManager.getCheckpointDir(), `${cp.id}.json`);
        fs.utimesSync(cpJson, oldTime, oldTime);
        fs.utimesSync(flightLogPath, oldTime, oldTime);

        // Run GC with maxAgeDays 30
        const result = runRetentionGc({
          home: testHome,
          workspace: testWs,
          maxAgeDays: 30,
        });

        assert.ok(result.deletedCount >= 2, "Must delete checkpoint and flight");
        assert.equal(fs.existsSync(cpJson), false, "Checkpoint json must be deleted");
        assert.equal(fs.existsSync(flightLogPath), false, "Flight log must be deleted");

        // Verify git ref was pruned!
        let refExists = true;
        refExists = exitZero(() => execSync(`git rev-parse --verify refs/nexus/checkpoints/${cp.id}`, { cwd: testWs, stdio: "ignore" }), 128);
        assert.equal(refExists, false, "git ref refs/nexus/checkpoints/<id> must be deleted");
      } finally {
        process.env.HOME = origHome;
      }
    } finally {
      fs.rmSync(testHome, { recursive: true, force: true });
      fs.rmSync(testWs, { recursive: true, force: true });
    }
  });

  test("Background daily GC: first-run acknowledgement, NEXUS_GC=auto, and 2s timeout bounding", async () => {
    const testHome = tmp("daily-gc-home-");
    try {
      // 1. Initial state: not acknowledged
      const res1 = await maybeRunDailyGc({ home: testHome });
      assert.equal(res1.status, "needs_acknowledgement");
      assert.ok(res1.notice && res1.notice.includes("automatic daily GC keeps state"));

      // 2. Acknowledge GC
      acknowledgeDailyGc(testHome);
      const state = getGcState(testHome);
      assert.equal(state.acknowledged, true);

      // 3. Run GC
      const res2 = await maybeRunDailyGc({ home: testHome });
      assert.equal(res2.status, "ran");
      assert.ok(res2.summary);
      // The budget bound is asserted on the pass's own record, not on wall-clock time, which a loaded host stretches.
      // With records to scan: an empty home has nothing a deadline could cut off.
      for (const kind of ["sessions", "tasks"]) {
        fs.mkdirSync(path.join(testHome, ".nexus", kind), { recursive: true });
        fs.writeFileSync(path.join(testHome, ".nexus", kind, "invented.json"), "{}");
      }
      const expired = await maybeRunDailyGc({ home: testHome, force: true, deadline: Date.now() - 1 });
      assert.equal(expired.summary?.timedOut, true, "a pass past its deadline stops and says so");

      // 4. Immediate second run: already ran today
      const res3 = await maybeRunDailyGc({ home: testHome });
      assert.equal(res3.status, "already_ran_today");

      // 5. Force run: runs again
      const res4 = await maybeRunDailyGc({ home: testHome, force: true });
      assert.equal(res4.status, "ran");

      // 6. NEXUS_GC=off
      const origEnv = process.env.NEXUS_GC;
      process.env.NEXUS_GC = "off";
      try {
        const res5 = await maybeRunDailyGc({ home: testHome, force: true });
        assert.equal(res5.status, "disabled");
      } finally {
        if (origEnv !== undefined) process.env.NEXUS_GC = origEnv;
        else delete process.env.NEXUS_GC;
      }
    } finally {
      fs.rmSync(testHome, { recursive: true, force: true });
    }
  });

  test("Background daily GC: enforces single end-to-end deadline across planning, identity capture, and execution", async () => {
    const testHome = tmp("deadline-gc-home-");
    try {
      const tasksDir = path.join(testHome, ".nexus", "tasks");
      fs.mkdirSync(tasksDir, { recursive: true, mode: 0o700 });
      const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      for (let i = 0; i < 50; i++) {
        const taskId = `task-deadline-${i}`;
        const primary = path.join(tasksDir, `${taskId}.json`);
        const sidecar = path.join(tasksDir, `${taskId}.messages.jsonl`);
        fs.writeFileSync(primary, JSON.stringify({ schemaVersion: 2, taskId, title: `Task ${i}` }));
        fs.writeFileSync(sidecar, "message line\n");
        fs.utimesSync(primary, oldTime, oldTime);
        fs.utimesSync(sidecar, oldTime, oldTime);
      }

      const start = Date.now();
      const res = runRetentionGc({
        home: testHome,
        deadline: Date.now() - 1,
        maxAgeDays: 30,
      });
      const elapsed = Date.now() - start;

      assert.equal(res.timedOut, true);
      assert.ok(res.durationMs < 500, `durationMs (${res.durationMs}) must stay tightly bounded`);
      assert.ok(elapsed < 1000, `wall clock time (${elapsed}) must not double budget or hang`);
    } finally {
      fs.rmSync(testHome, { recursive: true, force: true });
    }
  });

  test("Planning candidate selection and size cap sorting respects expired deadline", () => {
    const testHome = tmp("deadline-plan-home-");
    try {
      const tasksDir = path.join(testHome, ".nexus", "tasks");
      fs.mkdirSync(tasksDir, { recursive: true, mode: 0o700 });
      for (let i = 0; i < 30; i++) {
        const taskId = `task-plan-${i}`;
        const primary = path.join(tasksDir, `${taskId}.json`);
        fs.writeFileSync(primary, JSON.stringify({ schemaVersion: 2, taskId, title: `Task ${i}` }));
      }

      // Expired deadline before planning Phase A/B
      const plan = planRetention({
        home: testHome,
        maxSizeBytes: 100,
        deadline: Date.now() - 10,
      });

      assert.equal(plan.timedOut, true);
    } finally {
      fs.rmSync(testHome, { recursive: true, force: true });
    }
  });

  test("Background daily GC: persists summary and lastRunAt even when work budget expires", async () => {
    const testHome = tmp("daily-gc-persist-home-");
    try {
      const tasksDir = path.join(testHome, ".nexus", "tasks");
      fs.mkdirSync(tasksDir, { recursive: true, mode: 0o700 });
      const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      for (let i = 0; i < 40; i++) {
        const taskId = `task-daily-${i}`;
        const primary = path.join(tasksDir, `${taskId}.json`);
        fs.writeFileSync(primary, JSON.stringify({ schemaVersion: 2, taskId, title: `Task ${i}` }));
        fs.utimesSync(primary, oldTime, oldTime);
      }

      acknowledgeDailyGc(testHome);
      const res = await maybeRunDailyGc({ home: testHome, deadline: Date.now() - 1 });
      assert.equal(res.status, "ran");
      assert.ok(res.summary);
      assert.equal(res.summary.timedOut, true);

      // Verify summary persistence
      const state = getGcState(testHome);
      assert.ok(state.lastRunAt);
      assert.ok(state.lastRunSummary);
      assert.ok(typeof state.lastRunSummary.durationMs === "number");

      // Next call within 24h respects lastRunAt and does not re-run
      const res2 = await maybeRunDailyGc({ home: testHome });
      assert.equal(res2.status, "already_ran_today");
    } finally {
      fs.rmSync(testHome, { recursive: true, force: true });
    }
  });

  test("Planning: bounded metadata streaming respects deadline and preserves pin protection on large legacy state envelopes", () => {
    const testHome = tmp("large-envelope-home-");
    try {
      const tasksDir = path.join(testHome, ".nexus", "tasks");
      fs.mkdirSync(tasksDir, { recursive: true, mode: 0o700 });
      const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);

      // Create a 2 MB legacy task with inline messages and pinned: true after messages
      const largeTaskId = "task-large-legacy";
      const primary = path.join(tasksDir, `${largeTaskId}.json`);
      const hugeMessages = [{ role: "user", content: "m".repeat(2 * 1024 * 1024) }];
      fs.writeFileSync(primary, JSON.stringify({
        schemaVersion: 1,
        taskId: largeTaskId,
        messages: hugeMessages,
        pinned: true,
        workspace: "/tmp/fake-workspace",
      }));
      fs.utimesSync(primary, oldTime, oldTime);

      // Scan tasks directly: verify pinned status is discovered without buffering entire file or throwing
      const scanRes = scanTasks(tasksDir, false, undefined);
      assert.equal(scanRes.timedOut, false);
      const largeItem = scanRes.items.find((i) => i.id === largeTaskId);
      assert.ok(largeItem, "Large task must be scanned");
      assert.equal(largeItem.pinned, true, "Pinned status must be preserved");

      // Normal plan: verify planRetention accounts for the item and protects it from reclamation
      const plan = planRetention({
        home: testHome,
        maxAgeDays: 30,
      });
      assert.equal(plan.timedOut, false);
      assert.equal(plan.totalScannedCount, 1);
      assert.equal(plan.reclaimableCount, 0, "Pinned item must NOT be reclaimable");
      assert.equal(plan.reclaimableItems.some((i) => i.id === largeTaskId), false, "Pinned item must NOT be reclaimable");

      // Expired deadline: verify planning yields immediately
      const timedOutPlan = planRetention({
        home: testHome,
        deadline: Date.now() - 1,
        maxAgeDays: 30,
      });
      assert.equal(timedOutPlan.timedOut, true, "Must preempt on expired deadline");
    } finally {
      fs.rmSync(testHome, { recursive: true, force: true });
    }
  });
});

test("large escaped JSON metadata keeps pinned records and decodes Unicode workspaces", () => {
  const home = tmp("retention-json-metadata-");
  const directory = path.join(home, ".nexus", "tasks");
  fs.mkdirSync(directory, { recursive: true });
  const workspace = "/tmp/nexus-test-café-🚀";
  const old = new Date(Date.now() - 200 * 86400000);
  try {
    for (const escapedValue of [false, true]) {
      let raw = JSON.stringify({ schemaVersion: 1, taskId: `pinned-${escapedValue}`, pinned: true,
        workspace, messages: [{ role: "user", content: "m".repeat(80000) }] });
      raw = raw.replace('"pinned"', '"\\u0070inned"').replace('"workspace"', '"work\\u0073pace"');
      if (escapedValue) raw = raw.replace("é", "\\u00e9").replace("🚀", "\\ud83d\\ude80");
      const file = path.join(directory, `pinned-${escapedValue}.json`);
      fs.writeFileSync(file, raw); fs.utimesSync(file, old, old);
      assert.equal(JSON.parse(raw).pinned, true);
    }
    const scanned = scanTasks(directory);
    assert.equal(scanned.items.length, 2);
    for (const item of scanned.items) {
      assert.equal(item.pinned, true, "JSON-escaped pinned keys must preserve pin protection");
      assert.equal(item.workspace, workspace, "metadata must decode UTF-8 and JSON escapes exactly");
    }
    const result = runRetentionGc({ home, maxAgeDays: 30, maxSizeBytes: 1, dryRun: false });
    assert.equal(result.deletedCount, 0);
    assert.equal(fs.readdirSync(directory).filter(name => name.endsWith(".json")).length, 2);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("large metadata preserves the ordinary JSON pin value semantics", () => {
  const home = tmp("retention-json-pin-values-");
  try {
    for (const [index, pinned] of [false, true, null, 0, 1, -1, 0.25, "", "yes", [], {}].entries()) {
      const directory = path.join(home, String(index)); fs.mkdirSync(directory);
      const raw = JSON.stringify({ pinned, messages: [{ content: "m".repeat(80000) }] });
      fs.writeFileSync(path.join(directory, "entry.json"), raw);
      assert.equal(scanTasks(directory).items[0].pinned, Boolean(JSON.parse(raw).pinned));
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("large escaped session identity keeps the current session out of retention", () => {
  const home = tmp("retention-json-current-");
  const directory = path.join(home, ".nexus", "sessions");
  fs.mkdirSync(directory, { recursive: true });
  try {
    const raw = JSON.stringify({ schemaVersion: 1, taskId: "record-name", sessionId: "active-session",
      messages: [{ role: "user", content: "m".repeat(80000) }] })
      .replace('"sessionId"', '"\\u0073essionId"').replace('"active-session"', '"active\\u002dsession"');
    const file = path.join(directory, "record-name.json"); fs.writeFileSync(file, raw);
    const old = new Date(Date.now() - 200 * 86400000); fs.utimesSync(file, old, old);
    assert.equal(scanSessions(directory, "active-session").items[0].current, true);
    assert.equal(runRetentionGc({ home, currentSessionId: "active-session", maxAgeDays: 30, maxSizeBytes: 1, dryRun: false }).deletedCount, 0);
    assert.equal(fs.existsSync(file), true);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("metadata reads remain bounded when a small envelope is replaced after stat", () => {
  const home = tmp("retention-json-stat-race-");
  const directory = path.join(home, ".nexus", "tasks"); fs.mkdirSync(directory, { recursive: true });
  const primary = path.join(directory, "raced.json"), replacement = path.join(directory, "replacement.tmp");
  fs.writeFileSync(primary, JSON.stringify({ taskId: "raced", pinned: false }));
  fs.writeFileSync(replacement, JSON.stringify({ taskId: "raced", messages: [{ content: "m".repeat(2 * 1024 * 1024) }], pinned: true }));
  const stat = mutableFs.statSync, read = mutableFs.readFileSync;
  let replaced = false, largestWholeRead = 0;
  try {
    mutableFs.statSync = ((...args: any[]) => {
      const result = (stat as any)(...args);
      if (String(args[0]) === primary && !replaced) { replaced = true; fs.renameSync(replacement, primary); }
      return result;
    }) as typeof mutableFs.statSync;
    mutableFs.readFileSync = ((...args: any[]) => {
      const result = (read as any)(...args);
      if (String(args[0]) === primary) largestWholeRead = Math.max(largestWholeRead, Buffer.byteLength(result));
      return result;
    }) as typeof mutableFs.readFileSync;
    syncBuiltinESMExports();
    const scanned = scanTasks(directory);
    assert.equal(replaced, true, "the replacement must occur after the old file stat");
    assert.equal(scanned.items[0].pinned, true, "the replacement's pin must be read without truncation");
    assert.ok(largestWholeRead <= 64 * 1024, `metadata performed an unbounded ${largestWholeRead}-byte whole-file read after stat`);
  } finally {
    mutableFs.statSync = stat; mutableFs.readFileSync = read; syncBuiltinESMExports();
    fs.rmSync(home, { recursive: true, force: true });
  }
});


// D02: day and MiB limits are whole, non-negative, and cannot overflow once converted. A bad value is rejected before
// anything is planned or deleted, in real and dry-run mode, at the CLI and through the API.
describe("D02: retention limits are validated before planning or deletion", () => {
  const cliRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const DAY = 24 * 60 * 60 * 1000;

  interface Seed { home: string; pinned: string; all: string[] }

  /**
   * Disposable HOME holding every kind of record the planner can delete: sessions (one pinned), a task, a checkpoint with
   * a snapshot, and flight logs, each old (reclaimable at the 90-day default) or recent.
   */
  function seed(): Seed {
    const home = tmp("d02-home-");
    const nexus = path.join(home, ".nexus");
    const all: string[] = [];
    const put = (file: string, body: string, ageDays: number): string => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
      const at = new Date(Date.now() - ageDays * DAY);
      fs.utimesSync(file, at, at);
      all.push(file);
      return file;
    };
    const envelope = (id: string, ageDays: number, pinned = false) => JSON.stringify({
      schemaVersion: 1, sessionId: id, taskId: id, id, title: id, workspace: "/home/user/w",
      updatedAt: new Date(Date.now() - ageDays * DAY).toISOString(), pinned, pad: "x".repeat(2048),
    });
    for (const [id, age] of [["s-old-1", 120], ["s-old-2", 121], ["s-old-3", 122], ["s-new-1", 1], ["s-new-2", 2]] as const) {
      put(path.join(nexus, "sessions", `${id}.json`), envelope(id, age), age);
    }
    const pinned = put(path.join(nexus, "sessions", "s-old-pinned.json"), envelope("s-old-pinned", 200, true), 200);
    put(path.join(nexus, "tasks", "t-old.json"), envelope("t-old", 130), 130);
    put(path.join(nexus, "tasks", "t-new.json"), envelope("t-new", 1), 1);
    const cpDir = path.join(nexus, "checkpoints", "abc123");
    const snapshot = path.join(cpDir, "snapshots", "cp_old");
    put(path.join(snapshot, "file.txt"), "snapshotted bytes\n", 140);
    put(path.join(cpDir, "cp_old.json"), JSON.stringify({ id: "cp_old", name: "old", timestamp: new Date(0).toISOString(), snapshotDir: snapshot }), 140);
    put(path.join(nexus, "flights", "f-old.flightlog"), "old flight\n".repeat(50), 150);
    put(path.join(nexus, "flights", "f-new.flightlog"), "new flight\n".repeat(50), 1);
    return { home, pinned, all };
  }

  /** SHA-256 over every entry under `.nexus` (relative path plus content hash), sorted: any deletion or rewrite changes it. */
  function treeHash(home: string): string {
    const root = path.join(home, ".nexus");
    const lines: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full);
        if (entry.isDirectory()) { lines.push(`d ${rel}`); walk(full); }
        else lines.push(`f ${rel} ${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
      }
    };
    walk(root);
    return crypto.createHash("sha256").update(lines.sort().join("\n")).digest("hex");
  }

  function gc(home: string, ...args: string[]): { status: number | null; stdout: string; stderr: string; out: string } {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "gc", ...args], {
      cwd: cliRoot, encoding: "utf8", timeout: 120_000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NODE_ENV: "test" },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` };
  }

  const BAD_CLI: Array<[string, RegExp]> = [
    ["--max-age-days=-1", /max-age-days/],
    ["--max-age-days=1.5", /max-age-days/],
    ["--max-age-days=12junk", /max-age-days/],
    ["--max-age-days=", /max-age-days/],
    ["--max-age-days=1e3", /max-age-days/],
    ["--max-age-days=99999999999", /max-age-days/],
    ["--max-size-mb=-1", /max-size-mb/],
    ["--max-size-mb=0.5", /max-size-mb/],
    ["--max-size-mb=12junk", /max-size-mb/],
    ["--max-size-mb=", /max-size-mb/],
    ["--max-size-mb=9007199254740991", /max-size-mb/],
  ];

  for (const dryRun of [false, true]) {
    test(`gc ${dryRun ? "--dry-run " : ""}rejects every malformed limit with a nonzero exit and leaves the whole state tree byte-identical`, { timeout: 900_000 }, () => {
      const fx = seed();
      try {
        const before = treeHash(fx.home);
        for (const [flag, message] of BAD_CLI) {
          const r = gc(fx.home, ...(dryRun ? ["--dry-run"] : []), flag);
          assert.notEqual(r.status, 0, `${flag} must exit nonzero:\n${r.out}`);
          assert.match(r.out, message, `${flag} must name the option:\n${r.out}`);
          assert.equal(treeHash(fx.home), before, `${flag} must leave every session, task, checkpoint and flight byte-identical`);
        }
      } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
    });
  }

  test("gc --json prints a parseable error object on stdout, exits 1 and leaves the state tree identical", { timeout: 300_000 }, () => {
    const fx = seed();
    try {
      const before = treeHash(fx.home);
      for (const dryRun of [false, true]) for (const flag of ["--max-age-days=-1", "--max-size-mb=0.5"]) {
        const r = gc(fx.home, "--json", ...(dryRun ? ["--dry-run"] : []), flag);
        assert.equal(r.status, 1, r.out);
        const parsed = JSON.parse(r.stdout);
        assert.equal(typeof parsed.error, "string", r.stdout);
        assert.match(parsed.error, new RegExp(flag.slice(2).split("=")[0]));
        assert.equal(treeHash(fx.home), before);
      }
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("echoed input is quoted, control characters never reach the terminal, and a huge argument is truncated", { timeout: 300_000 }, () => {
    const fx = seed();
    try {
      const before = treeHash(fx.home);
      for (const hostile of ["\u001b[31mred\u009b2J\u001b]0;title\u0007", "A".repeat(10 * 1024)]) {
        for (const json of [false, true]) {
          const r = gc(fx.home, ...(json ? ["--json"] : []), `--max-age-days=${hostile}`);
          assert.equal(r.status, 1, r.out);
          assert.doesNotMatch(r.out, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/, "no control character is echoed");
          assert.ok(r.out.length < 600, `the message must not echo a huge argument in full (${r.out.length} chars)`);
          if (hostile.length > 64) assert.match(r.out, /…/, "a truncated argument is marked with an ellipsis");
          assert.equal(treeHash(fx.home), before);
        }
      }
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("the API rejects invalid day and byte limits before planning or mutation and leaves the whole state tree identical", () => {
    const fx = seed();
    try {
      const before = treeHash(fx.home);
      const bad: unknown[] = [NaN, Infinity, -Infinity, -1, 0.5, 1e300, 2 ** 53, "90", null];
      for (const dryRun of [false, true]) for (const value of bad) {
        for (const key of ["maxAgeDays", "maxSizeBytes"] as const) {
          const options = { home: fx.home, dryRun, [key]: value } as any;
          assert.throws(() => planRetention(options), RangeError, `planRetention ${key}=${String(value)}`);
          assert.throws(() => runRetentionGc(options), RangeError, `runRetentionGc ${key}=${String(value)} dryRun=${dryRun}`);
          assert.equal(treeHash(fx.home), before, `${key}=${String(value)} must leave the state tree identical`);
        }
      }
      assert.throws(() => planRetention({ home: fx.home, maxAgeDays: Number.MAX_SAFE_INTEGER }), RangeError, "days overflow once converted to milliseconds");
      for (const hostile of ["\u001b[2J\u001b[31m", "B".repeat(10 * 1024)]) {
        for (const key of ["maxAgeDays", "maxSizeBytes"] as const) {
          assert.throws(() => planRetention({ home: fx.home, [key]: hostile } as any), (error: Error) => {
            assert.doesNotMatch(error.message, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
            assert.ok(error.message.length < 400, `${error.message.length} chars`);
            return error instanceof RangeError && error.message.startsWith(`Invalid ${key} `);
          });
        }
      }
      assert.equal(treeHash(fx.home), before);
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("controls: defaults, explicit zero, valid limits and pinned/current exclusions across every record kind", () => {
    const fx = seed();
    try {
      const names = (plan: ReturnType<typeof planRetention>) => plan.reclaimableItems.map((i) => `${i.kind}:${i.id}`).sort();
      const oldAll = ["checkpoint:cp_old", "flight:f-old", "session:s-old-1", "session:s-old-2", "session:s-old-3", "task:t-old"];
      assert.deepEqual(names(planRetention({ home: fx.home })), oldAll, "the 90-day default reclaims every unpinned old record");
      assert.deepEqual(names(planRetention({ home: fx.home, maxAgeDays: 160 })), [], "a valid age limit older than every unpinned record reclaims nothing");
      assert.deepEqual(names(planRetention({ home: fx.home, maxAgeDays: 121 })), ["checkpoint:cp_old", "flight:f-old", "session:s-old-2", "session:s-old-3", "task:t-old"], "a valid age limit moves the cutoff");
      const everything = [...oldAll, "flight:f-new", "session:s-new-1", "session:s-new-2", "task:t-new"].sort();
      assert.deepEqual(names(planRetention({ home: fx.home, maxAgeDays: 0 })), everything, "explicit zero days reclaims everything unpinned");
      assert.deepEqual(names(planRetention({ home: fx.home, maxAgeDays: 0, currentSessionId: "s-new-1" })), everything.filter((n) => n !== "session:s-new-1"), "the current session is excluded");
      assert.deepEqual(names(planRetention({ home: fx.home, maxSizeBytes: 0 })), everything, "explicit zero bytes reclaims everything unpinned");
      assert.equal(planRetention({ home: fx.home, maxSizeBytes: 1024 * 1024 * 1024 }).reclaimableCount, oldAll.length, "a generous size cap leaves only the age rule");
    } finally { fs.rmSync(fx.home, { recursive: true, force: true }); }
  });

  test("controls: CLI dry-run previews exactly what a real run on an identical fixture deletes", { timeout: 600_000 }, () => {
    for (const limits of [[], ["--max-age-days=121"], ["--max-age-days=0"], ["--max-size-mb=0"], ["--max-age-days=0", "--max-size-mb=2048"]]) {
      const preview = seed();
      const real = seed();
      try {
        const untouched = treeHash(preview.home);
        const dry = gc(preview.home, "--dry-run", "--json", ...limits);
        assert.equal(dry.status, 0, dry.out);
        const dryJson = JSON.parse(dry.stdout);
        const run = gc(real.home, "--json", ...limits);
        assert.equal(run.status, 0, run.out);
        const runJson = JSON.parse(run.stdout);
        const label = limits.join(" ") || "defaults";
        assert.equal(dryJson.dryRun, true);
        assert.equal(runJson.dryRun, false);
        assert.equal(runJson.deletedCount, dryJson.deletedCount, `${label}: preview and execution agree on count`);
        assert.equal(runJson.deletedBytes, dryJson.deletedBytes, `${label}: preview and execution agree on bytes`);
        assert.deepEqual(runJson.byKind, dryJson.byKind, `${label}: preview and execution agree per kind`);
        assert.ok(dryJson.deletedCount > 0, `${label}: the comparison is not vacuous`);
        assert.equal(treeHash(preview.home), untouched, `${label}: dry-run deletes nothing`);
        assert.equal(fs.existsSync(real.pinned), true, `${label}: pinned survives a real run`);
      } finally {
        fs.rmSync(preview.home, { recursive: true, force: true });
        fs.rmSync(real.home, { recursive: true, force: true });
      }
    }
  });
});

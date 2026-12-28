/**
 * Regression tests for Workstream B (V132-10..14) committed defect remediation:
 * - Finding #3: SessionDiffTracker.buildReviewSnapshot("working") preserves unknownProvenance & externalInterveningEdit.
 * - Finding #4: tools.ts records concurrency baselines on canonical `batch_read` (not `read_files`).
 * - Finding #5: ValidationCommandManager.startCheck() fails closed under active --sandbox and rejects symlinked cwd escape.
 * - Finding #6: ValidationCommandManager.cancelCheck() terminates detached childPgid on SIGKILL escalation.
 * - Finding #7: context_discovery.ts & task_contract.ts use trustedGitArgs, confine to workspace root, and support unborn Git repos.
 * - Finding #9: BrowserDriver.screenshot() rejects symlinked ancestors escaping the workspace jail.
 * - Finding #10: SessionDiffTracker.revertFile() rejects symlinked parent escape when target is absent and restores atomically.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrowserDriver } from "../src/browser.js";
import { describeChange, snapshot } from "../src/file_diff.js";
import { discoverRepositoryContext } from "../src/core/context_discovery.js";
import { SessionDiffTracker } from "../src/core/session_diff.js";
import { computeValidationFingerprint } from "../src/core/task_contract.js";
import { ValidationCommandManager } from "../src/core/validation_commands.js";
import { isAlive } from "./helpers/expected_errors.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@nexus.invalid"]);
  git(dir, ["config", "user.name", "Nexus Test"]);
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "base"]);
}

test("WS-B #3: SessionDiffTracker.buildReviewSnapshot('working') preserves unknown and mixed ownership", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wsb-diff-prov-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const sessionsDir = path.join(root, "sessions");
  makeGitRepo(ws);
  fs.writeFileSync(path.join(ws, "unknown.txt"), "initial\n");
  fs.writeFileSync(path.join(ws, "mixed.txt"), "initial\n");
  git(ws, ["add", "."]);
  git(ws, ["commit", "-qm", "add test files"]);

  const tracker = new SessionDiffTracker(ws, "sess-prov", sessionsDir);
  // 1. Unknown provenance where disk matches lastAfter
  fs.writeFileSync(path.join(ws, "unknown.txt"), "partial-mutation\n");
  tracker.recordUnknownMutation("unknown.txt", "cancelled subagent partial write", "turn-1");

  // 2. Interleaved external edit where disk matches lastAfter
  const mixedAbs = path.join(ws, "mixed.txt");
  const before1 = snapshot(mixedAbs);
  fs.writeFileSync(mixedAbs, "nexus-turn-1\n");
  const after1 = snapshot(mixedAbs);
  tracker.recordEdit({
    turnId: "turn-1",
    callId: "c1",
    tool: "write_file",
    filePath: "mixed.txt",
    before: before1,
    after: after1,
    change: describeChange("mixed.txt", before1, after1)!,
  });
  // External edit between turns
  fs.writeFileSync(mixedAbs, "external-edit\n");
  const before2 = snapshot(mixedAbs);
  fs.writeFileSync(mixedAbs, "nexus-turn-2\n");
  const after2 = snapshot(mixedAbs);
  tracker.recordEdit({
    turnId: "turn-2",
    callId: "c2",
    tool: "write_file",
    filePath: "mixed.txt",
    before: before2,
    after: after2,
    change: describeChange("mixed.txt", before2, after2)!,
  });

  const snap = tracker.buildReviewSnapshot("working");
  const unk = snap.files.find((f) => f.path === "unknown.txt");
  const mix = snap.files.find((f) => f.path === "mixed.txt");

  assert.ok(unk, "unknown.txt must appear in working snapshot");
  assert.equal(unk.ownership, "unknown", "working scope must preserve unknown provenance");
  assert.equal(unk.revertible, false, "unknown provenance file must never be revertible");

  assert.ok(mix, "mixed.txt must appear in working snapshot");
  assert.equal(mix.ownership, "session_with_user_edits", "working scope must preserve externalInterveningEdit");
  assert.equal(mix.conflict, true);
  assert.equal(mix.revertible, false, "mixed-ownership file must never be revertible");
});

test("WS-B #4: tools.ts concurrency baseline check uses canonical 'batch_read' (not 'read_files')", () => {
  const toolsPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src/tools.ts");
  const src = fs.readFileSync(toolsPath, "utf8");
  assert.equal(src.includes('toolName === "read_files"'), false, "stale 'read_files' tool name must not remain");
  assert.equal(src.includes('toolName === "batch_read" && Array.isArray(args.paths)'), true, "canonical 'batch_read' must record concurrency baselines");
});

test("WS-B #5: ValidationCommandManager.startCheck wraps active sandbox requests and rejects symlinked cwd escape", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wsb-val-sandbox-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(ws, "escape-link"));

  const mgr = new ValidationCommandManager({ stateDir });
  let authorizationCalls = 0;
  const allowAll = async () => {
    authorizationCalls++;
    return { allowed: true };
  };

  // Boolean `true` is the public configuration form for `auto`. It must reach the wrapper,
  // and an unavailable/refused sandbox must not fall back to executing on the host.
  const marker = path.join(ws, "sandbox-command-ran");
  const sandboxed = await mgr.startCheck({
    taskId: "t-sandbox",
    workspace: ws,
    command: "printf ran > sandbox-command-ran",
    sandbox: true,
    waitMs: 5_000,
    authorize: allowAll,
  });
  assert.notEqual(sandboxed.record.environmentProfile, undefined);
  assert.match(sandboxed.record.environmentProfile, /sandbox=(auto:denied|bwrap|docker)/);
  assert.ok(["passed", "failed"].includes(sandboxed.record.outcome), `unexpected outcome: ${sandboxed.record.outcome}`);
  if (sandboxed.record.outcome === "passed") {
    assert.equal(fs.readFileSync(marker, "utf8"), "ran");
    assert.equal(authorizationCalls, 1);
  } else {
    assert.equal(fs.existsSync(marker), false, "a denied or failed sandbox must not run the command on the host");
    if (sandboxed.record.environmentProfile.includes("sandbox=auto:denied")) assert.equal(authorizationCalls, 0);
  }

  // Preserve the existing explicit `off` alias for an intentionally unsandboxed check.
  const off = await mgr.startCheck({
    taskId: "t-sandbox-off",
    workspace: ws,
    command: "printf ran > sandbox-off-command-ran",
    sandbox: "off",
    waitMs: 5_000,
    authorize: allowAll,
  });
  assert.equal(off.record.outcome, "passed");
  assert.match(off.record.environmentProfile, /sandbox=none/);
  assert.equal(fs.readFileSync(path.join(ws, "sandbox-off-command-ran"), "utf8"), "ran");

  // Symlinked cwd escaping workspace must be rejected.
  await assert.rejects(
    () =>
      mgr.startCheck({
        taskId: "t-symlink",
        workspace: ws,
        cwd: "escape-link",
        command: "echo should-not-run",
        authorize: allowAll,
      }),
    /symlink outside workspace/i,
  );
});

test("WS-B #6: ValidationCommandManager.cancelCheck kills detached child process group even when SIGTERM is trapped", { timeout: 20_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wsb-val-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(ws, { recursive: true });
  const pidFile = path.join(root, "child.pid");

  const mgr = new ValidationCommandManager({ stateDir });
  const started = await mgr.startCheck({
    taskId: "t-cancel-pgid",
    workspace: ws,
    command: `trap '' TERM; echo $$ > ${JSON.stringify(pidFile)}; sleep 30`,
    authorize: async () => ({ allowed: true }),
    waitMs: 0,
  });

  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(pidFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(fs.existsSync(pidFile), "child process must have started and written its PID");
  const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0);

  const cancelled = await mgr.cancelCheck("t-cancel-pgid", started.record.checkId, { workspace: ws, graceMs: 150 });
  assert.equal(cancelled.record.outcome, "cancelled");

  // Wait briefly for kernel process table teardown, then verify childPid is dead (not orphaned).
  let alive = true;
  const killDeadline = Date.now() + 2_000;
  while (Date.now() < killDeadline) {
    if (!isAlive(childPid)) { alive = false; break; }
        await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(alive, false, `detached child pid ${childPid} must not remain orphaned after cancelCheck`);
});

test("WS-B #7: context_discovery and task_contract confine Git discovery to workspace root and handle unborn repos", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wsb-git-confine-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Subdirectory inside a parent Git repo must NOT inherit parent's Git repositoryId.
  const parentRepo = path.join(root, "parent-repo");
  makeGitRepo(parentRepo);
  const nestedSubdir = path.join(parentRepo, "nested-app");
  fs.mkdirSync(nestedSubdir, { recursive: true });
  fs.writeFileSync(path.join(nestedSubdir, "app.ts"), "export const x = 1;\n");

  const fp = computeValidationFingerprint(nestedSubdir);
  assert.equal(fp.isGit, false, "nested non-root directory must not inherit parent git repo");
  assert.ok(fp.repositoryId.startsWith("dir:"), `expected dir: repositoryId, got ${fp.repositoryId}`);

  const ctx = await discoverRepositoryContext({ workspace: nestedSubdir, query: "app" });
  assert.ok(ctx.context.repositoryId.startsWith("dir:"), `context discovery must not leak parent git repo, got ${ctx.context.repositoryId}`);

  // 2. Unborn Git repo (git init, 0 commits) must still be recognized as isGit: true.
  const unbornRepo = path.join(root, "unborn-repo");
  fs.mkdirSync(unbornRepo, { recursive: true });
  git(unbornRepo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(unbornRepo, "hello.ts"), "export const hello = true;\n");

  const unbornFp = computeValidationFingerprint(unbornRepo);
  assert.equal(unbornFp.isGit, true, "unborn Git repo should be recognized as isGit: true");
  assert.equal(unbornFp.headSha, undefined);

  const unbornCtx = await discoverRepositoryContext({ workspace: unbornRepo, query: "hello" });
  assert.ok(unbornCtx.context.repositoryId.startsWith("git:"), `context discovery should recognize unborn Git repo, got ${unbornCtx.context.repositoryId}`);
});

test("WS-B #9: BrowserDriver.screenshot rejects symlinked parent escaping workspace jail", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wsb-browser-symlink-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(ws, "shots"));

  const driver = new BrowserDriver(ws);
  const res = await driver.screenshot("shots/escape.png");
  assert.equal(res.success, false);
  assert.equal(res.denialReason, "WORKSPACE_CONFINEMENT");
  assert.equal(fs.existsSync(path.join(outside, "escape.png")), false);
});

test("WS-B #10: SessionDiffTracker.revertFile rejects symlinked parent when target is absent", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wsb-revert-symlink-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  const sessionsDir = path.join(root, "sessions");
  makeGitRepo(ws);
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
  const target = path.join(ws, "sub", "file.txt");
  fs.writeFileSync(target, "original\n");

  const tracker = new SessionDiffTracker(ws, "sess-rev", sessionsDir);
  const before = snapshot(target);
  fs.unlinkSync(target);
  const after = snapshot(target);
  tracker.recordEdit({
    turnId: "turn-1",
    callId: "c1",
    tool: "delete_file",
    filePath: "sub/file.txt",
    before,
    after,
    change: describeChange("sub/file.txt", before, after)!,
  });

  // Replace `sub` with a symlink pointing outside the workspace before revert.
  fs.rmdirSync(path.join(ws, "sub"));
  fs.symlinkSync(outside, path.join(ws, "sub"));

  const result = tracker.revertFile("sub/file.txt");
  assert.equal(result.success, false);
  assert.equal(result.code, "WORKSPACE_CONFINEMENT");
  assert.equal(fs.existsSync(path.join(outside, "file.txt")), false);
});

test("WS-B audit #1a: ValidationCommandManager.cancelCheck does not send SIGKILL when process exits cleanly during grace period", { timeout: 20_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wsb-val-clean-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(ws, { recursive: true });

  const mgr = new ValidationCommandManager({ stateDir });
  const started = await mgr.startCheck({
    taskId: "t-cancel-clean",
    workspace: ws,
    command: "sleep 30",
    authorize: async () => ({ allowed: true }),
    waitMs: 0,
  });
  assert.equal(started.record.outcome, "running");

  const signals: Array<{ pid: number; sig: string | number | undefined }> = [];
  const origKill = process.kill.bind(process);
  (process as any).kill = (pid: number, sig?: string | number) => {
    signals.push({ pid, sig });
    return origKill(pid, sig as any);
  };
  try {
    const cancelled = await mgr.cancelCheck("t-cancel-clean", started.record.checkId, { workspace: ws, graceMs: 2_000 });
    assert.equal(cancelled.record.outcome, "cancelled");
  } finally {
    (process as any).kill = origKill;
  }

  const sigkills = signals.filter((s) => s.sig === "SIGKILL");
  assert.deepEqual(sigkills, [], `clean exit during grace period must not send SIGKILL, got ${JSON.stringify(sigkills)}`);
});

test("WS-B: a check that records its result and exits between the receipt read and the liveness read is not unknown", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wsb-val-exit-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const baseDir = path.join(root, "state", "validation-commands");
  const checkDir = path.join(baseDir, "t-race", "chk-race");
  const exitReceiptPath = path.join(checkDir, "exit.json");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(checkDir, { recursive: true });
  fs.writeFileSync(path.join(checkDir, "output.log"), "");
  const startedAt = new Date().toISOString();
  fs.writeFileSync(path.join(checkDir, "record.json"), JSON.stringify({
    checkId: "chk-race",
    taskId: "t-race",
    command: "true",
    cwd: ws,
    environmentProfile: "test",
    startedAt,
    outcome: "running",
    required: true,
    repositoryId: "repo-1",
    worktreePath: ws,
    diffFingerprint: "fp-1",
    stale: false,
    logRef: path.join(checkDir, "output.log"),
    exitReceiptPath,
    attemptNumber: 1,
    processIdentity: { pid: 54321, startTicks: "1000", bootId: "boot-test-1" },
  }));
  // The liveness read is where the race shows: the supervisor has just written its receipt and gone.
  const identityReader = {
    bootId: () => "boot-test-1",
    startTicks: () => {
      fs.writeFileSync(exitReceiptPath, JSON.stringify({
        version: 1, checkId: "chk-race", exitCode: 0, signal: null, timedOut: false, cancelled: false,
        endedAt: startedAt, durationMs: 1, outputSha256: "0".repeat(64),
      }));
      return undefined;
    },
  };
  const mgr = new ValidationCommandManager({ baseDir, identityReader });
  const { record } = mgr.pollCheck("t-race", "chk-race", { workspace: ws });
  assert.equal(record.outcome, "passed");
  assert.equal(record.exitCode, 0);
});

test("WS-B audit #1b: ValidationCommandManager.cancelCheck never signals childPgid <= 1 or a reused child PID", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wsb-val-pgid-guard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(ws, { recursive: true });

  const supervisorPid = 54321;
  const reusedChildPid = 54322;
  let supervisorAlive = true;
  const fakeReader = {
    bootId: () => "boot-test-1",
    startTicks: (pid: number) => {
      if (pid === supervisorPid) return supervisorAlive ? "1000" : undefined;
      if (pid === reusedChildPid) return "9999"; // reused PID with different startTicks
      if (pid === 1) return "1";
      return undefined;
    },
  };

  const baseDir = path.join(stateDir, "validation-commands");
  const mgr = new ValidationCommandManager({ baseDir, identityReader: fakeReader });
  const writeSyntheticCheck = (taskId: string, checkId: string, childPgid: number, withReusedIdentity = false) => {
    const checkDir = path.join(baseDir, taskId, checkId);
    fs.mkdirSync(checkDir, { recursive: true });
    const logRef = path.join(checkDir, "output.log");
    const exitReceiptPath = path.join(checkDir, "exit.json");
    const readyPath = path.join(checkDir, "ready.json");
    fs.writeFileSync(logRef, "");
    fs.writeFileSync(readyPath, JSON.stringify({
      version: 1,
      checkId,
      supervisorPid,
      childPgid,
      startedAt: new Date().toISOString(),
    }));
    const record = {
      checkId,
      taskId,
      command: "sleep 30",
      cwd: ws,
      environmentProfile: "test",
      startedAt: new Date().toISOString(),
      outcome: "running",
      required: true,
      repositoryId: "repo-1",
      worktreePath: ws,
      diffFingerprint: "fp-1",
      stale: false,
      logRef,
      exitReceiptPath,
      attemptNumber: 1,
      processIdentity: { pid: supervisorPid, startTicks: "1000", bootId: "boot-test-1" },
      childPgid,
      ...(withReusedIdentity
        ? { childProcessIdentity: { pid: childPgid, startTicks: "1001", bootId: "boot-test-1" } }
        : {}),
    };
    fs.writeFileSync(path.join(checkDir, "record.json"), JSON.stringify(record, null, 2));
  };

  const signals: Array<{ pid: number; sig: string | number | undefined }> = [];
  const origKill = process.kill.bind(process);
  (process as any).kill = (pid: number, sig?: string | number) => {
    signals.push({ pid, sig });
    if (pid === supervisorPid || pid === -supervisorPid) {
      supervisorAlive = false;
    }
    return true;
  };
  try {
    // 1. childPgid <= 1 must never be signalled
    supervisorAlive = true;
    writeSyntheticCheck("t-guard", "chk-pgid-1", 1);
    await mgr.cancelCheck("t-guard", "chk-pgid-1", { workspace: ws, graceMs: 100 });

    supervisorAlive = true;
    writeSyntheticCheck("t-guard", "chk-pgid-neg", -1);
    await mgr.cancelCheck("t-guard", "chk-pgid-neg", { workspace: ws, graceMs: 100 });

    // 2. Reused child PID (mismatched childProcessIdentity) must never be signalled
    supervisorAlive = true;
    writeSyntheticCheck("t-guard", "chk-reused", reusedChildPid, true);
    await mgr.cancelCheck("t-guard", "chk-reused", { workspace: ws, graceMs: 100 });
  } finally {
    (process as any).kill = origKill;
  }

  for (const forbidden of [0, 1, -1, reusedChildPid, -reusedChildPid]) {
    assert.equal(
      signals.some((s) => s.pid === forbidden),
      false,
      `must never signal pid/pgid ${forbidden}, saw ${JSON.stringify(signals)}`,
    );
  }
});

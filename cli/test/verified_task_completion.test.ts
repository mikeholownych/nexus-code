import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { buildCommandEnvironment } from "../src/command_env.js";
import { wrapSandboxedCommand } from "../src/sandbox.js";

import {
  createLedger,
  applyRequirementUpdates,
  renderPinnedLedger,
  type ObjectiveLedger,
} from "../src/core/objective.js";
import {
  addTaskAssumption,
  addTaskNonGoal,
  assertTaskCompletionInvariants,
  bindCorrectionRerun,
  computeValidationFingerprint,
  completionObligationBlockers,
  deriveTaskCompletionReport,
  formatTaskCompletionReport,
  invalidateValidationChecks,
  reconcileValidationStaleness,
  recordHumanReviewDecision,
  recordTaskDecision,
  recordValidationCheck,
  recordValidationFailureAndPlanCorrection,
  registerPlannedCheck,
  resolveTaskDecision,
  setHumanReviewRequirement,
  setTaskScope,
  TaskCompletionInvariantError,
  validationCommandKey,
  validationExecutionContext,
} from "../src/core/task_contract.js";
import { runWithSandboxCleanupOnFailure, shellCommandForSandboxArgv, ValidationCommandManager } from "../src/core/validation_commands.js";
import { DurableStateManager, CURRENT_STATE_SCHEMA_VERSION } from "../src/core/state.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { SessionDiffTracker } from "../src/core/session_diff.js";
import { describeChange, snapshot } from "../src/file_diff.js";
import { signalIfAlive } from "./helpers/expected_errors.js";

function makeTempGitRepo(prefix = "nexus-v132-tc-"): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@nexus.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Nexus Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const value = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "other.ts"), "export const other = 'a';\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function makeTempStateDir(prefix = "nexus-v132-state-"): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("durable validation keeps sandbox argv boundaries when encoding its shell command", () => {
  const script = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";
  const args = [process.execPath, "-e", script, "profile with spaces", "an apostrophe's path"];
  const command = shellCommandForSandboxArgv(args);
  const result = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify(args.slice(3)));
});

test("failed durable validation setup cleans the sandbox temporary directory", () => {
  let cleaned = 0;
  assert.throws(() => runWithSandboxCleanupOnFailure(() => { cleaned++; }, () => { throw new Error("disk full"); }), /disk full/);
  assert.equal(cleaned, 1);
});

async function waitFor<T>(fn: () => T | Promise<T>, pred: (v: T) => boolean, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 40));
  }
  return last;
}

test("1. Task contract persists across compaction, restart, and provider switch", () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  try {
    const ledger = createLedger("1. Update app value\n2. Verify build passes");
    setTaskScope(ledger, "Update app.ts without touching other.ts");
    addTaskAssumption(ledger, "Node 22+ is available in PATH");
    addTaskNonGoal(ledger, "Do not rewrite unrelated modules");
    const decision = recordTaskDecision(ledger, "Should value default to 2 or 3?", {
      blockingCriteria: ["R1"],
    });
    registerPlannedCheck(ledger, {
      command: "node -e \"console.log('ok')\"",
      required: true,
      criteriaIds: ["R1", "R2"],
      source: "operator",
    });
    setHumanReviewRequirement(ledger, true, "Owner review required before merge");

    // Pinned ledger retains full contract even after compaction drops original message.
    const pinned = renderPinnedLedger(ledger, true);
    assert.match(pinned, /Task scope: Update app\.ts without touching other\.ts/);
    assert.match(pinned, /Assumptions: Node 22\+ is available in PATH/);
    assert.match(pinned, /Non-goals: Do not rewrite unrelated modules/);
    assert.match(pinned, /Open user decisions/);
    assert.match(pinned, new RegExp(`${decision.id}: Should value default to 2 or 3\\?`));
    assert.match(pinned, /Planned validation checks:/);
    assert.match(pinned, /Human review: pending/);

    // Persist through DurableStateManager and recover in a fresh manager (restart / provider switch).
    const wsPath = WorkspacePath.fromSelectedWorkspace(repo.dir);
    const mgr1 = new DurableStateManager({ baseDir: stateDir.dir, workspacePaths: [wsPath] });
    const now = new Date().toISOString();
    mgr1.saveTaskState({
      schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
      taskId: "task-contract-1",
      sessionId: "task-contract-1",
      id: "task-contract-1",
      title: "Contract persistence test",
      workspacePath: repo.dir,
      workspace: repo.dir,
      model: "local-qwen",
      createdAt: now,
      updatedAt: now,
      status: "in_progress",
      activePlan: [],
      milestones: [],
      validationReceipts: [],
      messages: [{ role: "user", content: ledger.objective }],
      objective: ledger,
    });

    const mgr2 = new DurableStateManager({ baseDir: stateDir.dir, workspacePaths: [wsPath] });
    const recovered = mgr2.recoverTaskState("task-contract-1", { expectedWorkspace: repo.dir });
    assert.equal(recovered.success, true);
    const restoredLedger = recovered.state.objective!;
    assert.ok(restoredLedger?.contract);
    assert.equal(restoredLedger.contract.scope, "Update app.ts without touching other.ts");
    assert.deepEqual(restoredLedger.contract.assumptions, ["Node 22+ is available in PATH"]);
    assert.deepEqual(restoredLedger.contract.nonGoals, ["Do not rewrite unrelated modules"]);
    assert.equal(restoredLedger.contract.decisions.length, 1);
    assert.equal(restoredLedger.contract.decisions[0].status, "open");
    assert.equal(restoredLedger.contract.plannedChecks.length, 1);
    assert.equal(restoredLedger.contract.humanReviewRequired, true);
    assert.equal(restoredLedger.contract.humanReviewStatus, "pending");
  } finally {
    repo.cleanup();
    stateDir.cleanup();
  }
});

test("2. Six-state product contract (planned -> in_progress -> blocked -> partially_complete -> validated -> complete) and iron invariants", () => {
  const repo = makeTempGitRepo();
  try {
    const ledger = createLedger("1. Implement feature A\n2. Implement feature B");
    registerPlannedCheck(ledger, {
      id: "chk-main",
      command: "npm test",
      required: true,
      criteriaIds: ["R1", "R2"],
      source: "operator",
    });

    // State 1: PLANNED (no work or checks executed yet)
    const planned = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(planned.status, "planned");
    assert.equal(planned.canClaimComplete, false);
    assert.equal(planned.checks.notRunOrSkipped.length, 1);

    // State 2: IN_PROGRESS (criterion in progress)
    applyRequirementUpdates(ledger, [{ id: "R1", status: "in_progress" }]);
    const inProg = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(inProg.status, "in_progress");
    assert.equal(inProg.canClaimComplete, false);

    // Model prose marking "implemented" WITHOUT fresh bound check MUST NOT complete!
    applyRequirementUpdates(ledger, [
      { id: "R1", status: "implemented", evidence: ["edited app.ts"] },
      { id: "R2", status: "implemented", evidence: ["edited other.ts"] },
    ]);
    const unverifiedReport = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.notEqual(unverifiedReport.status, "complete");
    assert.equal(unverifiedReport.canClaimComplete, false);
    assert.equal(unverifiedReport.criteria[0].status, "implemented_unverified");

    // State 3: BLOCKED (open user decision on R2 while R1 gets scoped passing check)
    const decision = recordTaskDecision(ledger, "Confirm B edge-case behavior", { blockingCriteria: ["R2"] });
    const fp = computeValidationFingerprint(repo.dir);
    recordValidationCheck(ledger, {
      checkId: "chk-r1",
      command: "node test-r1.js",
      cwd: repo.dir,
      environmentProfile: "node=test",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      exitCode: 0,
      outcome: "passed",
      required: false,
      criteriaIds: ["R1"],
      worktreePath: repo.dir,
      diffFingerprint: fp.diffFingerprint,
      stale: false,
      attemptNumber: 1,
    });
    const blocked = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.canClaimComplete, false);
    assert.equal(blocked.criteria[0].status, "completed_with_evidence");
    assert.equal(blocked.criteria[1].status, "blocked");

    // State 4: PARTIALLY_COMPLETE (resolve decision; R1 has valid evidence, R2 is still open)
    resolveTaskDecision(ledger, decision.id, "Use fallback behavior");
    applyRequirementUpdates(ledger, [{ id: "R2", status: "open" }]);
    const partial = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(partial.status, "partially_complete");
    assert.equal(partial.canClaimComplete, false);

    // State 5: VALIDATED (required check passes on exact diff, R2 implemented, but human review still pending)
    setHumanReviewRequirement(ledger, true, "Needs owner sign-off");
    applyRequirementUpdates(ledger, [{ id: "R2", status: "implemented", evidence: ["finished B"] }]);
    recordValidationCheck(ledger, {
      checkId: "chk-run-1",
      plannedCheckId: "chk-main",
      command: "npm test",
      cwd: repo.dir,
      environmentProfile: "node=test",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      exitCode: 0,
      outcome: "passed",
      required: true,
      criteriaIds: ["R1", "R2"],
      worktreePath: repo.dir,
      diffFingerprint: fp.diffFingerprint,
      stale: false,
      attemptNumber: 1,
    });
    const validated = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(validated.status, "validated");
    assert.equal(validated.canClaimComplete, false);
    assert.equal(validated.humanReview.status, "pending");

    // State 6: COMPLETE (human review approved + all required checks passed & fresh + all criteria evidenced)
    recordHumanReviewDecision(ledger, "approved", "LGTM");
    const complete = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(complete.status, "complete");
    assert.equal(complete.canClaimComplete, true);
    const formatted = formatTaskCompletionReport(complete);
    assert.match(formatted, /Task status: COMPLETE/);
    assert.match(formatted, /\[PASSED fresh\]/);

    // Iron invariant check: forging status="complete" with a blocker throws!
    assert.throws(
      () => assertTaskCompletionInvariants({ ...complete, blockers: ["unresolved blocker"] }),
      TaskCompletionInvariantError,
    );
    assert.throws(
      () => assertTaskCompletionInvariants({ ...complete, canClaimComplete: false }),
      TaskCompletionInvariantError,
    );
  } finally {
    repo.cleanup();
  }
});

test("3. External actor edit after validation invalidates stale evidence, preserves unrelated scoped checks, and separates provenance", async () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  try {
    const ledger = createLedger("1. Update app.ts\n2. Keep other.ts clean");
    const appPath = path.join(repo.dir, "app.ts");
    const otherPath = path.join(repo.dir, "other.ts");

    // Nexus edits app.ts and records it in SessionDiffTracker
    const tracker = new SessionDiffTracker(repo.dir, "sess-prov-1", path.join(stateDir.dir, "sessions"));
    const beforeApp = snapshot(appPath);
    fs.writeFileSync(appPath, "export const value = 42;\n", "utf8");
    const afterApp = snapshot(appPath);
    const change = describeChange("app.ts", beforeApp, afterApp)!;
    tracker.recordEdit({ turnId: "t1", callId: "c1", tool: "edit_file", filePath: appPath, before: beforeApp, after: afterApp, change });

    // Record both a repo-wide required check AND a scoped check covering only app.ts
    const fpGlobal = computeValidationFingerprint(repo.dir);
    const fpAppScoped = computeValidationFingerprint(repo.dir, ["app.ts"]);

    recordValidationCheck(ledger, {
      checkId: "chk-global",
      command: "npm test",
      cwd: repo.dir,
      environmentProfile: "node=test",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      exitCode: 0,
      outcome: "passed",
      required: true,
      criteriaIds: ["R1", "R2"],
      worktreePath: repo.dir,
      diffFingerprint: fpGlobal.diffFingerprint,
      stale: false,
      attemptNumber: 1,
    });
    recordValidationCheck(ledger, {
      checkId: "chk-app-only",
      command: "node --check app.ts",
      cwd: repo.dir,
      environmentProfile: "node=test",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      exitCode: 0,
      outcome: "passed",
      required: false,
      criteriaIds: ["R1"],
      worktreePath: repo.dir,
      diffFingerprint: fpAppScoped.diffFingerprint,
      relevantFiles: ["app.ts"],
      relevantFileHashes: fpAppScoped.relevantFileHashes,
      stale: false,
      attemptNumber: 1,
    });

    applyRequirementUpdates(ledger, [
      { id: "R1", status: "implemented", evidence: ["app.ts updated"] },
      { id: "R2", status: "implemented", evidence: ["other.ts untouched"] },
    ]);
    // Mark R1 & R2 verified on current state via DurableStateManager save
    ledger.requirements[0].status = "verified";
    ledger.requirements[0].verifiedBy = { attempt: 1, command: "npm test", inputs: fpGlobal.candidateId, at: new Date().toISOString() };
    ledger.requirements[1].status = "verified";
    ledger.requirements[1].verifiedBy = { attempt: 1, command: "npm test", inputs: fpGlobal.candidateId, at: new Date().toISOString() };

    const beforeExternal = deriveTaskCompletionReport({
      ledger,
      workspace: repo.dir,
      diffSnapshot: tracker.buildReviewSnapshot("working"),
    });
    assert.equal(beforeExternal.status, "complete");
    assert.deepEqual(beforeExternal.changes.nexusChanges, ["app.ts"]);
    assert.deepEqual(beforeExternal.changes.externalChanges, []);

    // Persist task state before external actor arrives
    const wsPath = WorkspacePath.fromSelectedWorkspace(repo.dir);
    const stateMgr = new DurableStateManager({ baseDir: stateDir.dir, workspacePaths: [wsPath] });
    const now = new Date().toISOString();
    stateMgr.saveTaskState({
      schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
      taskId: "task-stale-ext",
      sessionId: "task-stale-ext",
      id: "task-stale-ext",
      title: "Stale invalidation test",
      workspacePath: repo.dir,
      workspace: repo.dir,
      createdAt: now,
      updatedAt: now,
      status: "completed",
      activePlan: [],
      milestones: [],
      candidateId: fpGlobal.candidateId,
      validationReceipts: [],
      messages: [],
      objective: ledger,
    });

    // Another actor modifies other.ts (NOT app.ts!) while Nexus is paused/offline!
    fs.writeFileSync(otherPath, "export const other = 'edited-by-human';\n", "utf8");

    // Restart recovery reconciles staleness without touching the external actor's edit!
    const recovered = stateMgr.recoverTaskState("task-stale-ext", { expectedWorkspace: repo.dir });
    assert.ok(recovered.invalidatedReceiptCount >= 1);
    const recLedger = recovered.state.objective!;
    const globalCheck = recLedger.validationChecks!.find((c) => c.checkId === "chk-global")!;
    const appCheck = recLedger.validationChecks!.find((c) => c.checkId === "chk-app-only")!;

    assert.equal(globalCheck.stale, true, "Repo-wide check MUST become stale when other.ts changed");
    assert.equal(appCheck.stale, false, "Scoped check on app.ts MUST remain valid when only other.ts changed");

    // R1 stays verified (backed by fresh chk-app-only), while R2 is demoted!
    assert.equal(recLedger.requirements[0].status, "verified");
    assert.equal(recLedger.requirements[1].status, "implemented");

    // Report cannot claim complete, separates Nexus changes from external changes, and keeps external edit intact!
    const afterExternal = deriveTaskCompletionReport({
      ledger: recLedger,
      workspace: repo.dir,
      diffSnapshot: tracker.buildReviewSnapshot("working"),
    });
    assert.notEqual(afterExternal.status, "complete");
    assert.equal(afterExternal.canClaimComplete, false);
    assert.equal(afterExternal.checks.stale.length, 1);
    assert.deepEqual(afterExternal.changes.nexusChanges, ["app.ts"]);
    assert.deepEqual(afterExternal.changes.externalChanges, ["other.ts"]);
    assert.equal(fs.readFileSync(otherPath, "utf8"), "export const other = 'edited-by-human';\n");
  } finally {
    repo.cleanup();
    stateDir.cleanup();
  }
});

test("4. Long-running command: start, stream poll, duplicate prevention, secret redaction, and clean cancellation", async () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  try {
    const ledger = createLedger("Run long validation check");
    const mgr = new ValidationCommandManager({ baseDir: path.join(stateDir.dir, "val-cmds") });
    const allowAll = async () => ({ allowed: true });

    const secretToken = "sk-proj-testSecretValue9876543210abcdef9876543210";
    const cmd = `node -e "console.log('STEP_1 token=${secretToken}'); setTimeout(() => console.log('STEP_2'), 5000);"`;

    const started = await mgr.startCheck({
      taskId: "task-long-1",
      workspace: repo.dir,
      command: cmd,
      required: true,
      waitMs: 0,
      ledger,
      authorize: allowAll,
    });
    assert.equal(started.deduplicated, false);
    assert.equal(started.record.outcome, "running");
    assert.ok(started.record.processIdentity?.pid);

    // Attempt duplicate start while still running -> MUST deduplicate, never spawn twice!
    const dup = await mgr.startCheck({
      taskId: "task-long-1",
      workspace: repo.dir,
      command: cmd,
      required: true,
      waitMs: 0,
      ledger,
      authorize: allowAll,
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.record.checkId, started.record.checkId);

    // Poll until STEP_1 appears, verifying incremental offset streaming AND secret redaction
    const polled1 = await waitFor(
      () => mgr.pollCheck("task-long-1", started.record.checkId, { workspace: repo.dir, fromOffset: 0, ledger }),
      (p) => p.chunk.includes("STEP_1"),
    );
    assert.equal(polled1.alive, true);
    assert.equal(polled1.eof, false);
    assert.match(polled1.chunk, /STEP_1/);
    assert.ok(!polled1.chunk.includes(secretToken), "Secret token MUST be redacted from streamed output");

    // Polling from nextOffset returns empty without restarting
    const polled2 = mgr.pollCheck("task-long-1", started.record.checkId, {
      workspace: repo.dir,
      fromOffset: polled1.nextOffset,
      ledger,
    });
    assert.equal(polled2.chunk, "");
    assert.equal(polled2.alive, true);

    // Cancel cleanly -> MUST distinguish `cancelled` from `passed`
    const cancelled = await mgr.cancelCheck("task-long-1", started.record.checkId, {
      workspace: repo.dir,
      graceMs: 2000,
      ledger,
    });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.record.outcome, "cancelled");
    assert.equal(cancelled.record.failureClassification, "cancelled");

    const report = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(report.status, "blocked");
    assert.equal(report.canClaimComplete, false);
    assert.equal(report.checks.cancelledTimedOutUnknown.length, 1);
  } finally {
    repo.cleanup();
    stateDir.cleanup();
  }
});

test("validation sandbox requests never fall back to running on the host", async () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  const outside = path.join(path.dirname(repo.dir), `nexus-v132-sandbox-escape-${process.pid}`);
  fs.rmSync(outside, { force: true });
  try {
    const mgr = new ValidationCommandManager({ baseDir: path.join(stateDir.dir, "val-cmds") });
    const started = await mgr.startCheck({
      taskId: "task-validation-sandbox",
      workspace: repo.dir,
      command: `printf escaped > '${outside}'`,
      sandbox: "bwrap",
      waitMs: 2_000,
      authorize: async () => ({ allowed: true }),
    });

    assert.equal(fs.existsSync(outside), false, "a requested sandbox must confine writes or refuse to run");
    assert.match(started.record.environmentProfile, /sandbox=bwrap/);
    if (started.record.environmentProfile.includes(":denied")) {
      assert.equal(started.record.failureClassification, "policy_denied");
    }
  } finally {
    fs.rmSync(outside, { force: true });
    repo.cleanup();
    stateDir.cleanup();
  }
});

test("forced validation cancellation kills the detached command group if its supervisor is stopped", async () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  const survivorMarker = path.join(repo.dir, "child-survived-cancellation");
  let childPgid: number | undefined;
  try {
    if (process.platform === "darwin") {
      const controlMarker = path.join(repo.dir, "seatbelt-write-control");
      const control = wrapSandboxedCommand(`printf control > '${controlMarker}'`, repo.dir, { mode: "seatbelt", network: false });
      try {
        assert.equal(control.sandboxed, true, control.warning);
        const ran = spawnSync(control.argv![0], control.argv!.slice(1), { cwd: repo.dir, env: buildCommandEnvironment(), encoding: "utf8" });
        assert.equal(ran.status, 0, ran.stderr);
        assert.equal(fs.readFileSync(controlMarker, "utf8"), "control", "Seatbelt allows the uncancelled workspace-write control");
      } finally {
        control.cleanup?.();
        fs.rmSync(controlMarker, { force: true });
      }
    }
    const mgr = new ValidationCommandManager({ baseDir: path.join(stateDir.dir, "val-cmds") });
    const started = await mgr.startCheck({
      taskId: "task-validation-cancel-escalation",
      workspace: repo.dir,
      command: `node -e 'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], "survived"), 800); setInterval(() => {}, 1000)' '${survivorMarker}'`,
      ...(process.platform === "darwin" ? { sandbox: "seatbelt" } : {}),
      authorize: async () => ({ allowed: true }),
    });
    assert.equal(started.record.outcome, "running");
    const readyPath = path.join(path.dirname(started.record.exitReceiptPath!), "ready.json");
    const launchPath = path.join(path.dirname(started.record.exitReceiptPath!), "launch-config.json");
    const launch = JSON.parse(fs.readFileSync(launchPath, "utf8")) as { sandboxCleanupPath?: string };
    if (process.platform === "darwin") {
      assert.match(launch.sandboxCleanupPath ?? "", /^\/private\/tmp\/nexus-sandbox-/);
    }
    const ready = JSON.parse(fs.readFileSync(readyPath, "utf8")) as { childPgid: number };
    childPgid = ready.childPgid;
    assert.ok(childPgid > 1);

    process.kill(started.record.processIdentity!.pid, "SIGSTOP");
    const cancelled = await mgr.cancelCheck("task-validation-cancel-escalation", started.record.checkId, {
      workspace: repo.dir,
      graceMs: 100,
    });
    assert.equal(cancelled.record.outcome, "cancelled");
    if (launch.sandboxCleanupPath) {
      assert.equal(fs.existsSync(launch.sandboxCleanupPath), false, "cancel escalation removes the durable Seatbelt temp directory");
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(fs.existsSync(survivorMarker), false, "a child process must not continue side effects after cancellation returns");
  } finally {
    if (childPgid !== undefined) {
      signalIfAlive(-childPgid, "SIGKILL");
    }
    repo.cleanup();
    stateDir.cleanup();
  }
});

test("5. Worktree mutation DURING validation execution invalidates the passing result immediately", async () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  try {
    const ledger = createLedger("Validate while external edit happens");
    const mgr = new ValidationCommandManager({ baseDir: path.join(stateDir.dir, "val-cmds") });
    const allowAll = async () => ({ allowed: true });

    const started = await mgr.startCheck({
      taskId: "task-mutate-mid",
      workspace: repo.dir,
      command: `node -e "setTimeout(() => { console.log('all tests passed'); process.exit(0); }, 450);"`,
      required: true,
      waitMs: 0,
      ledger,
      authorize: allowAll,
    });
    assert.equal(started.record.outcome, "running");

    // External actor mutates workspace WHILE check is running!
    await new Promise((r) => setTimeout(r, 120));
    fs.writeFileSync(path.join(repo.dir, "app.ts"), "export const value = 999;\n", "utf8");

    // Wait for check to finish and settle
    const finalPoll = await waitFor(
      () => mgr.pollCheck("task-mutate-mid", started.record.checkId, { workspace: repo.dir, ledger }),
      (p) => p.eof,
    );
    assert.equal(finalPoll.record.outcome, "passed");
    assert.equal(finalPoll.record.mutatedDuringRun, true);
    assert.equal(finalPoll.record.stale, true, "Passing check MUST be marked stale when workspace mutated during execution");

    const report = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(report.canClaimComplete, false);
    assert.equal(report.checks.stale.length, 1);
    assert.equal(report.checks.passedFresh.length, 0);
  } finally {
    repo.cleanup();
    stateDir.cleanup();
  }
});

test("6. CLI crash/restart recovery: attaches to live check without duplicating, settles on exit, and blocks blind retry on unknown outcome", async () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  try {
    const valDir = path.join(stateDir.dir, "val-cmds");
    const mgrBeforeCrash = new ValidationCommandManager({ baseDir: valDir });
    const allowAll = async () => ({ allowed: true });
    const counterFile = path.join(repo.dir, ".git", "nexus-test-count");
    const releaseFile = path.join(repo.dir, ".git", "nexus-test-release");
    // Keep the check alive until recovery and deduplication have both observed it.
    fs.writeFileSync(path.join(repo.dir, ".git", "nexus-wait.cjs"), `
      const fs = require("fs");
      fs.appendFileSync(".git/nexus-test-count", "x");
      setInterval(() => { if (fs.existsSync(".git/nexus-test-release")) process.exit(0); }, 50);
      setTimeout(() => process.exit(2), 120000).unref();
    `);
    const cmd = "node .git/nexus-wait.cjs";
    const started = await mgrBeforeCrash.startCheck({
      taskId: "task-crash-1",
      workspace: repo.dir,
      command: cmd,
      required: true,
      waitMs: 0,
      authorize: allowAll,
    });
    assert.equal(started.record.outcome, "running");

    // Simulate CLI restart with a fresh ValidationCommandManager instance while command is still alive
    const mgrAfterRestart = new ValidationCommandManager({ baseDir: valDir });
    const rec1 = await mgrAfterRestart.recoverChecks("task-crash-1", repo.dir);
    assert.deepEqual(rec1.stillRunning, [started.record.checkId]);

    // Attempting to start again after restart MUST deduplicate (still running -> never run twice!)
    const retryAttempt = await mgrAfterRestart.startCheck({
      taskId: "task-crash-1",
      workspace: repo.dir,
      command: cmd,
      required: true,
      waitMs: 0,
      authorize: allowAll,
    });
    assert.equal(retryAttempt.deduplicated, true);
    assert.equal(retryAttempt.record.checkId, started.record.checkId);

    fs.writeFileSync(releaseFile, "continue");

    // Wait for natural completion -> fresh recovery settles it cleanly to `passed`
    const settled = await waitFor(
      () => mgrAfterRestart.recoverChecks("task-crash-1", repo.dir),
      (r) => r.checks.some((c) => c.checkId === started.record.checkId && c.outcome === "passed"),
    );
    assert.equal(settled.checks[0].outcome, "passed");
    assert.equal(settled.checks[0].stale, false);
    assert.equal(fs.readFileSync(counterFile, "utf8"), "x", "Command MUST have executed exactly once");

    // Case B: Unknown outcome (process vanished without writing exit.json)
    const unknownDir = path.join(valDir, "task-unknown-1", "chk-vanished");
    fs.mkdirSync(unknownDir, { recursive: true, mode: 0o700 });
    const fp = computeValidationFingerprint(repo.dir);
    const deadRecord = {
      checkId: "chk-vanished",
      taskId: "task-unknown-1",
      command: "echo safe-retry-target",
      commandKey: validationCommandKey("echo safe-retry-target"),
      executionContextKey: validationExecutionContext("bash", undefined),
      cwd: repo.dir,
      environmentProfile: "node=test",
      startedAt: new Date().toISOString(),
      outcome: "running",
      required: true,
      worktreePath: repo.dir,
      diffFingerprint: fp.diffFingerprint,
      stale: false,
      exitReceiptPath: path.join(unknownDir, "exit.json"),
      processIdentity: { pid: 99999999, startTicks: "12345", bootId: "dead-boot" },
      attemptNumber: 1,
    };
    fs.writeFileSync(path.join(unknownDir, "record.json"), JSON.stringify(deadRecord, null, 2), { mode: 0o600 });

    const recUnknown = await mgrAfterRestart.recoverChecks("task-unknown-1", repo.dir);
    assert.deepEqual(recUnknown.unknown, ["chk-vanished"]);
    assert.equal(recUnknown.checks[0].outcome, "unknown");

    // Blind retry WITHOUT allowRetryAfterUnknown MUST be blocked!
    const blindRetry = await mgrAfterRestart.startCheck({
      taskId: "task-unknown-1",
      workspace: repo.dir,
      command: "echo safe-retry-target",
      required: true,
      waitMs: 1000,
      authorize: allowAll,
    });
    assert.equal(blindRetry.deduplicated, true);
    assert.match(blindRetry.blockedReason ?? "", /UNKNOWN/i);

    // Explicit authorized retry AFTER inspection succeeds cleanly!
    const explicitRetry = await mgrAfterRestart.startCheck({
      taskId: "task-unknown-1",
      workspace: repo.dir,
      command: "echo safe-retry-target",
      required: true,
      waitMs: 3000,
      allowRetryAfterUnknown: true,
      retryCheckId: "chk-vanished",
      authorize: allowAll,
    });
    assert.equal(explicitRetry.deduplicated, false);
    assert.equal(explicitRetry.record.outcome, "passed");
    assert.equal(explicitRetry.record.retryOf, "chk-vanished");
    assert.equal(explicitRetry.record.attemptNumber, 2);
  } finally {
    repo.cleanup();
    stateDir.cleanup();
  }
});

test("7. Policy/read-only enforcement prevents execution without expanding privileges", async () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  try {
    const ledger = createLedger("Validate under read-only policy");
    const mgr = new ValidationCommandManager({ baseDir: path.join(stateDir.dir, "val-cmds") });
    const sentinel = path.join(repo.dir, "should-never-exist.txt");

    const res = await mgr.startCheck({
      taskId: "task-ro-1",
      workspace: repo.dir,
      command: `touch ${JSON.stringify(sentinel)}`,
      required: true,
      ledger,
      authorize: async () => ({ allowed: false, reason: "Read-only mode forbids executing validation commands." }),
    });

    assert.equal(fs.existsSync(sentinel), false, "Denied command MUST never spawn or create side effects");
    assert.equal(res.record.outcome, "failed");
    assert.equal(res.record.failureClassification, "policy_denied");
    assert.equal(ledger.correctionAttempts?.length, 1);
    assert.equal(ledger.correctionAttempts![0].disposition, "user_blocker");

    const report = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(report.status, "blocked");
    assert.equal(report.canClaimComplete, false);
  } finally {
    repo.cleanup();
    stateDir.cleanup();
  }
});

test("8. Failure-to-correction workflow: evidence-linked files, dead-end cap across restarts, and successful fix rerun", async () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  try {
    const ledger = createLedger("1. Fix app.ts export value to equal 2");
    const mgr = new ValidationCommandManager({ baseDir: path.join(stateDir.dir, "val-cmds") });
    const allowAll = async () => ({ allowed: true });
    const testCmd = `node -e "const s = require('fs').readFileSync('app.ts','utf8'); if (!s.includes('= 2')) { console.error('FAIL app.ts: expected 2'); process.exit(1); } console.log('PASS app.ts');"`;

    // Attempt 1: fails on app.ts
    const run1 = await mgr.startCheck({
      taskId: "task-fix-1",
      workspace: repo.dir,
      command: testCmd,
      required: true,
      criteriaIds: ["R1"],
      waitMs: 3000,
      ledger,
      authorize: allowAll,
    });
    assert.equal(run1.record.outcome, "failed");
    assert.equal(run1.record.failureClassification, "candidate_failed");
    assert.equal(ledger.correctionAttempts?.length, 1);
    const fix1 = ledger.correctionAttempts![0];
    assert.equal(fix1.disposition, "bounded_fix");
    assert.deepEqual(fix1.unmetCriteriaIds, ["R1"]);
    assert.ok(fix1.evidenceLinkedFiles.includes("app.ts"), "Must link evidence-backed app.ts");
    assert.ok(!fix1.evidenceLinkedFiles.includes("other.ts"), "Must NOT fabricate link to unrelated other.ts");

    // Re-running identical failing command on unchanged diff is blocked by bounded retry guard!
    const redundant = await mgr.startCheck({
      taskId: "task-fix-1",
      workspace: repo.dir,
      command: testCmd,
      required: true,
      criteriaIds: ["R1"],
      waitMs: 3000,
      ledger,
      authorize: allowAll,
    });
    assert.equal(redundant.deduplicated, true);
    assert.match(redundant.blockedReason ?? "", /already failed deterministically/i);

    // Recording same failure signature on same diff in correction planner classifies as stop_dead_end
    const deadEnd = recordValidationFailureAndPlanCorrection(ledger, run1.record, { workspace: repo.dir });
    assert.equal(deadEnd.disposition, "stop_dead_end");
    assert.equal(deadEnd.result, "dead_end");

    // Now apply a real fix to app.ts and rerun validation -> binds new evidence to new diff!
    fs.writeFileSync(path.join(repo.dir, "app.ts"), "export const value = 2;\n", "utf8");
    invalidateValidationChecks(ledger, "edited app.ts", { changedFiles: ["app.ts"] });

    const run2 = await mgr.startCheck({
      taskId: "task-fix-1",
      workspace: repo.dir,
      command: testCmd,
      required: true,
      criteriaIds: ["R1"],
      waitMs: 3000,
      ledger,
      authorize: allowAll,
    });
    assert.equal(run2.deduplicated, false);
    assert.equal(run2.record.outcome, "passed");
    assert.equal(run2.record.stale, false);
    assert.notEqual(run2.record.diffFingerprint, run1.record.diffFingerprint);

    bindCorrectionRerun(ledger, fix1.attemptId, run2.record, { attemptedFixSummary: "Updated value to 2 in app.ts" });
    assert.equal(fix1.result, "resolved");
    assert.equal(fix1.rerunCheckId, run2.record.checkId);

    applyRequirementUpdates(ledger, [{ id: "R1", status: "implemented", evidence: ["Updated app.ts to 2"] }]);
    const finalReport = deriveTaskCompletionReport({ ledger, workspace: repo.dir });
    assert.equal(finalReport.status, "complete");
    assert.equal(finalReport.canClaimComplete, true);
    assert.equal(finalReport.checks.passedFresh.length, 1);

    // Environment failure (exit 127) classifies immediately as user_blocker, not bounded_fix
    const envLedger = createLedger("Run missing tool");
    const envRun = await mgr.startCheck({
      taskId: "task-env-1",
      workspace: repo.dir,
      command: "nonexistent_nexus_validation_binary_xyz_12345",
      required: true,
      waitMs: 3000,
      ledger: envLedger,
      authorize: allowAll,
    });
    assert.equal(envRun.record.outcome, "failed");
    assert.equal(envRun.record.failureClassification, "environment");
    assert.equal(envLedger.correctionAttempts![0].disposition, "user_blocker");
  } finally {
    repo.cleanup();
    stateDir.cleanup();
  }
});

test("9. End-to-end agent & slash command integration: read-only policy enforcement, /requirements status --json, and /status projection", async () => {
  const repo = makeTempGitRepo();
  const stateDir = makeTempStateDir();
  try {
    const { ApplicationCore } = await import("../src/core/app.js");
    const { routeSlash } = await import("../src/slash/router.js");
    const { CheckpointManager } = await import("../src/checkpoint.js");

    // Test 9a: Read-only agent MUST refuse validation command execution through createValidationCommandAuthorizer
    const roApp = new ApplicationCore({
      workspace: repo.dir,
      endpoint: "http://127.0.0.1:1/v1",
      model: "test-model",
      readOnly: true,
      approvalMode: "read-only",
      maxSteps: 4,
    });
    try {
      const roAgent = roApp.getAgent();
      const roAuth = roAgent.createValidationCommandAuthorizer();
      const decision = await roAuth({
        command: "echo should-not-run",
        cwd: repo.dir,
        workspace: repo.dir,
        shell: "bash",
        timeoutSecs: 10,
        required: true,
      });
      assert.equal(decision.allowed, false);
      assert.match(decision.reason ?? "", /read-only/i);
    } finally {
      roApp.shutdown();
    }

    // Test 9b: Writable agent with objective + /requirements status --json + /status + decision + review
    const app = new ApplicationCore({
      workspace: repo.dir,
      endpoint: "http://127.0.0.1:1/v1",
      model: "test-model",
      approvalMode: "auto",
      maxSteps: 4,
    });
    try {
      const agent = app.getAgent();
      const ledger = createLedger("1. Add helper\n2. Verify build");
      (agent as any).objective = ledger;

      const host = {
        app,
        mode: () => "auto" as const,
        setMode: () => {},
        sessionId: () => "sess-e2e-v132-13",
        setSessionId: () => {},
        checkpoints: () => new CheckpointManager(repo.dir),
        setWorkspace: () => {},
        saveSession: () => {},
        resumeSession: () => ({ ok: true, message: "ok" }),
        history: () => [],
        confirm: () => undefined,
        receipt: () => [],
      };
      const signal = new AbortController().signal;

      const addChk = await routeSlash(host, "requirements", "check add echo verified-ok", signal);
      assert.equal(addChk.kind, "reply");
      assert.equal(addChk.success, true);

      const addDec = await routeSlash(host, "requirements", "decision add Confirm output format?", signal);
      assert.equal(addDec.kind, "reply");
      assert.equal(addDec.success, true);

      // /status reflects BLOCKED because decision D1 is open
      const st = await routeSlash(host, "status", "", signal);
      assert.equal(st.kind, "reply");
      assert.match(st.output, /task\s+BLOCKED/i);

      // /requirements status --json returns valid machine-readable report with canClaimComplete=false
      const jsonRes = await routeSlash(host, "requirements", "status --json", signal);
      assert.equal(jsonRes.kind, "reply");
      const parsed = JSON.parse(jsonRes.output);
      assert.equal(parsed.status, "blocked");
      assert.equal(parsed.canClaimComplete, false);
      assert.equal(parsed.openDecisions.length, 1);

      // Resolve decision via slash command -> no longer blocked by decision
      const resDec = await routeSlash(host, "requirements", "decision resolve D1 Use JSON", signal);
      assert.equal(resDec.kind, "reply");
      assert.equal(resDec.success, true);

      const jsonAfter = await routeSlash(host, "requirements", "status --json", signal);
      assert.equal(jsonAfter.kind, "reply");
      const parsedAfter = JSON.parse(jsonAfter.output);
      assert.equal(parsedAfter.status, "planned");
      assert.equal(parsedAfter.openDecisions.length, 0);
    } finally {
      app.shutdown();
    }
  } finally {
    repo.cleanup();
    stateDir.cleanup();
  }
});

function batch2Check(workspace: string, id: string, overrides: Partial<import("../src/core/task_contract.js").ValidationCheckRecord> = {}): import("../src/core/task_contract.js").ValidationCheckRecord {
  return {
    checkId: id, command: "verify", cwd: workspace, worktreePath: workspace,
    environmentProfile: "test", startedAt: "2026-01-01T00:00:00.000Z",
    outcome: "passed", required: true, stale: false, diffFingerprint: "abc", attemptNumber: 1,
    ...overrides,
  };
}

test("Batch 2: plans allocate unique IDs and preserve required command and directory identity", () => {
  const l = createLedger("1. Feature one\n2. Feature two");
  applyRequirementUpdates(l, [{ id: "R1", status: "implemented", evidence: ["tool"] }]);
  const p = registerPlannedCheck(l, { id: "C2", command: "printf  'a  b'", required: true, source: "operator" });
  const q = registerPlannedCheck(l, { command: "other", required: true, source: "operator" });
  assert.notEqual(p.id, q.id);
  assert.throws(() => registerPlannedCheck(l, { id: p.id, command: "different", required: true, source: "operator" }), /already used/);
  assert.equal(registerPlannedCheck(l, { command: "printf  'a  b'", required: true, source: "operator" }), p);
  recordValidationCheck(l, batch2Check("/example", "optional", { command: "printf  'a  b'", required: false, outcome: "skipped", plannedCheckId: p.id }));
  recordValidationCheck(l, batch2Check("/example", "wrong-dir", { command: "other", cwd: "/example/sub", plannedCheckId: q.id }));
  const report = deriveTaskCompletionReport({ ledger: JSON.parse(JSON.stringify(l)) });
  assert.equal(report.canClaimComplete, false);
  assert.ok(report.checks.notRunOrSkipped.some(c => c.id === p.id && c.required));
  assert.ok(report.checks.notRunOrSkipped.some(c => c.id === q.id && c.required));
});

test("Batch 2: retention preserves unknown obligations and optional outcomes do not violate invariants", () => {
  for (const count of [99, 100, 101, 150]) {
    const l = createLedger("1. Feature one\n2. Feature two");
    for (const r of l.requirements) { r.status = "verified"; }
    recordValidationCheck(l, batch2Check("/example", "unknown", { outcome: "unknown", command: "important" }));
    for (let n = 0; n < count; n++) recordValidationCheck(l, batch2Check("/example", `optional-${n}`, { command: `optional ${n}`, required: false, outcome: "skipped" }));
    recordValidationCheck(l, batch2Check("/example", "control"));
    const restored: ObjectiveLedger = JSON.parse(JSON.stringify(l));
    const report = deriveTaskCompletionReport({ ledger: restored });
    assert.equal(report.canClaimComplete, false);
    assert.ok(report.blockers.some(b => b.includes("unknown")));
  }
  for (const outcome of ["failed", "cancelled", "timed_out", "unknown"] as const) {
    const l = createLedger("1. Feature one\n2. Feature two");
    for (const r of l.requirements) r.status = "verified";
    recordValidationCheck(l, batch2Check("/example", "control"));
    recordValidationCheck(l, batch2Check("/example", "optional", { command: "optional", required: false, outcome }));
    const report = deriveTaskCompletionReport({ ledger: l });
    assert.equal(report.canClaimComplete, outcome !== "unknown");
    assert.doesNotThrow(() => formatTaskCompletionReport(report));
  }
});

test("Batch 2: scoped freshness includes environment and rejects unsupported and escaped files", () => {
  const repo = makeTempGitRepo();
  try {
    fs.writeFileSync(path.join(repo.dir, "..inputs"), "first");
    const scoped = computeValidationFingerprint(repo.dir, ["..inputs"]);
    assert.equal(scoped.available, true);
    assert.equal(computeValidationFingerprint(repo.dir, ["."]).available, false);
    assert.equal(computeValidationFingerprint(repo.dir, ["../outside"]).available, false);
    fs.symlinkSync(os.tmpdir(), path.join(repo.dir, "redirect"));
    assert.equal(computeValidationFingerprint(repo.dir, ["redirect/outside"]).available, false);
    const l = createLedger("Check files");
    recordValidationCheck(l, batch2Check(repo.dir, "scoped", { relevantFiles: ["..inputs"], relevantFileHashes: scoped.relevantFileHashes, diffFingerprint: scoped.diffFingerprint }));
    fs.writeFileSync(path.join(repo.dir, "other.ts"), "changed");
    reconcileValidationStaleness(l, repo.dir);
    assert.equal(l.validationChecks![0].stale, false);
    fs.writeFileSync(path.join(repo.dir, "..inputs"), "second");
    reconcileValidationStaleness(l, repo.dir);
    assert.equal(l.validationChecks![0].stale, true);
    const throwing = { computeCandidateIdentitySync() { throw new Error("scan failed"); } } as any;
    assert.equal(computeValidationFingerprint(repo.dir, undefined, throwing).available, false);
    const second = createLedger("Check files");
    recordValidationCheck(second, batch2Check(repo.dir, "pass", { diffFingerprint: "unavailable" }));
    reconcileValidationStaleness(second, repo.dir, { tracker: throwing });
    assert.equal(second.validationChecks![0].stale, true);
  } finally { repo.cleanup(); }
});

test("Batch 2: review requests reopen approval and decisions use one ID comparison", () => {
  const l = createLedger("Review task");
  recordTaskDecision(l, "first", { id: "d2" });
  resolveTaskDecision(l, "D2", "yes");
  const d = recordTaskDecision(l, "second");
  assert.notEqual(d.id.toLowerCase(), "d2");
  assert.throws(() => recordTaskDecision(l, "different", { id: "D2" }), /already used/);
  resolveTaskDecision(l, d.id, "yes");
  recordHumanReviewDecision(l, "changes_requested", "fix it");
  recordHumanReviewDecision(l, "approved");
  assert.equal(l.contract!.humanReviewNote, undefined);
  assert.equal(l.contract!.reviewHistory![0].note, "fix it");
  setHumanReviewRequirement(l, true);
  setHumanReviewRequirement(l, true);
  assert.equal(l.contract!.humanReviewStatus, "pending");
  assert.equal(l.contract!.humanReviewedAt, undefined);
  assert.notEqual(deriveTaskCompletionReport({ ledger: JSON.parse(JSON.stringify(l)) }).status, "complete");
});

test("Batch 2: correction binding requires a later recorded compatible rerun", () => {
  const l = createLedger("Correct failures");
  const command = "verify " + "x".repeat(700);
  const fail = recordValidationCheck(l, batch2Check("/example", "f", { command, outcome: "failed", failureClassification: "candidate_failed" }));
  const correction = recordValidationFailureAndPlanCorrection(l, fail);
  const unrelated = recordValidationCheck(l, batch2Check("/example", "u", { command: "other" }));
  assert.equal(bindCorrectionRerun(l, correction.attemptId, unrelated), undefined);
  const wrong = recordValidationCheck(l, batch2Check("/example", "w", { command, cwd: "/example/other" }));
  assert.equal(bindCorrectionRerun(l, correction.attemptId, wrong), undefined);
  assert.equal(bindCorrectionRerun(l, correction.attemptId, batch2Check("/example", "unrecorded", { command })), undefined);
  const pass = recordValidationCheck(l, batch2Check("/example", "p", { command }));
  assert.equal(correction.result, "resolved");
  assert.equal(correction.rerunCheckId, pass.checkId);
  assert.equal(bindCorrectionRerun(l, correction.attemptId, pass)?.result, "resolved");
});

test("Batch 2: retry budgets and unresolved corrections survive trimming and reload", () => {
  const l = createLedger("Correct failures");
  const first = recordValidationCheck(l, batch2Check("/example", "first", { outcome: "failed", failureClassification: "environment" }));
  const original = recordValidationFailureAndPlanCorrection(l, first);
  for (let n = 0; n < 55; n++) {
    const c = recordValidationCheck(l, batch2Check("/example", `f-${n}`, { command: `command ${n}`, outcome: "failed", failureClassification: "candidate_failed" }));
    recordValidationFailureAndPlanCorrection(l, c);
    recordValidationCheck(l, batch2Check("/example", `p-${n}`, { command: `command ${n}` }));
  }
  const restored: ObjectiveLedger = JSON.parse(JSON.stringify(l));
  assert.ok(restored.correctionAttempts!.some(a => a.attemptId === original.attemptId && a.result !== "resolved"));
  assert.equal(new Set(restored.correctionAttempts!.map(a => a.attemptId)).size, restored.correctionAttempts!.length);
  assert.ok(deriveTaskCompletionReport({ ledger: restored }).blockers.some(b => b.includes(original.attemptId)));
});

test("Batch 2: polling drains safe UTF-8 pages and recovery validates receipts after restart", async () => {
  const repo = makeTempGitRepo();
  const state = makeTempStateDir();
  try {
    const mgr = new ValidationCommandManager({ baseDir: state.dir });
    const dir = (mgr as any).checkDir("task", "pages") as string;
    fs.mkdirSync(dir, { recursive: true });
    const logRef = path.join(dir, "output.log");
    const content = "a ".repeat(65536) + "🌍\n end ";
    fs.writeFileSync(logRef, content);
    (mgr as any).persistRecord("task", batch2Check(repo.dir, "pages", { outcome: "failed", logRef }));
    const first = mgr.pollCheck("task", "pages");
    const second = mgr.pollCheck("task", "pages", { fromOffset: first.nextOffset });
    const last = mgr.pollCheck("task", "pages", { fromOffset: second.nextOffset });
    assert.equal(first.nextOffset, 65536);
    assert.equal(second.nextOffset, 131072);
    assert.equal(first.eof, false);
    assert.equal(second.eof, false);
    assert.equal(last.eof, true);
    assert.equal(first.chunk + second.chunk + last.chunk, content);
    let offset = second.nextOffset;
    const globe = mgr.pollCheck("task", "pages", { fromOffset: offset, maxBytes: 1 });
    assert.equal(globe.chunk, "🌍");
    assert.ok(globe.nextOffset > offset);
    fs.writeFileSync(logRef, "token=secretvalue\n  \n🌍");
    const safe = mgr.pollCheck("task", "pages", { maxBytes: 100 });
    assert.doesNotMatch(safe.chunk, /secretvalue/);
    assert.match(safe.chunk, /\n  \n🌍$/);

    for (const [id, receipt, expected] of [
      ["mismatch", { version: 1, checkId: "other", exitCode: 0, signal: null, timedOut: false, cancelled: false, endedAt: "2026-01-01T00:00:00Z", durationMs: 1, outputSha256: "a".repeat(64) }, "unknown"],
      ["partial", { exitCode: 0 }, "unknown"],
      ["signal", { version: 1, checkId: "signal", exitCode: null, signal: "SIGTERM", timedOut: false, cancelled: false, endedAt: "2026-01-01T00:00:00Z", durationMs: 1, outputSha256: "a".repeat(64) }, "unknown"],
      ["valid", { version: 1, checkId: "valid", exitCode: 0, signal: null, timedOut: false, cancelled: false, endedAt: "2026-01-01T00:00:00Z", durationMs: 1, outputSha256: "a".repeat(64) }, "passed"],
      ["timeout", { version: 1, checkId: "timeout", exitCode: null, signal: "SIGTERM", timedOut: true, cancelled: false, endedAt: "2026-01-01T00:00:00Z", durationMs: 1, outputSha256: "a".repeat(64) }, "timed_out"],
      ["cancel", { version: 1, checkId: "cancel", exitCode: null, signal: "SIGTERM", timedOut: false, cancelled: true, endedAt: "2026-01-01T00:00:00Z", durationMs: 1, outputSha256: "a".repeat(64) }, "cancelled"],
    ] as const) {
      const checkDir = (mgr as any).checkDir("task", id) as string;
      fs.mkdirSync(checkDir, { recursive: true });
      const exitReceiptPath = path.join(checkDir, "exit.json");
      fs.writeFileSync(exitReceiptPath, JSON.stringify(receipt));
      (mgr as any).persistRecord("task", batch2Check(repo.dir, id, {
        outcome: "running", exitReceiptPath, diffFingerprint: computeValidationFingerprint(repo.dir).diffFingerprint,
      }));
      assert.equal(mgr.pollCheck("task", id).record.outcome, expected);
    }
    const recovered = await new ValidationCommandManager({ baseDir: state.dir }).recoverChecks("task", repo.dir);
    assert.deepEqual(recovered.unknown.sort(), ["mismatch", "partial", "signal"]);
    assert.deepEqual((await mgr.recoverChecks("task", repo.dir)).unknown.sort(), recovered.unknown.sort());
  } finally { repo.cleanup(); state.cleanup(); }
});

test("Batch 2: command identity preserves whitespace and long prefixes", async () => {
  const repo = makeTempGitRepo();
  const state = makeTempStateDir();
  try {
    fs.mkdirSync(path.join(repo.dir, "..inputs"));
    const mgr = new ValidationCommandManager({ baseDir: state.dir });
    const seen: string[] = [];
    const run = (command: string, cwd?: string) => mgr.startCheck({
      taskId: "identity", workspace: repo.dir, command, cwd, waitMs: 3000,
      authorize: req => { seen.push(req.command); return { allowed: false, reason: "fixture" }; },
    });
    const a = "printf 'a  b' # " + "x".repeat(650);
    const b = "printf 'different' # " + "x".repeat(650);
    const one = await run(a);
    const two = await run(b, "..inputs");
    assert.notEqual(one.record.commandKey, two.record.commandKey);
    assert.deepEqual(seen, [a, b]);
  } finally { repo.cleanup(); state.cleanup(); }
});

test("Batch 2: retry budgets are scoped to command and directory after reload", () => {
  const l = createLedger("Check separate directories");
  const failed = (id: string, cwd: string, diff: string) =>
    recordValidationCheck(l, batch2Check("/example", id, { cwd, diffFingerprint: diff, outcome: "failed", failureClassification: "candidate_failed" }));
  const first = recordValidationFailureAndPlanCorrection(l, failed("a", "/example/a", "one"), { maxRetriesPerSignature: 2 });
  const second = recordValidationFailureAndPlanCorrection(l, failed("b", "/example/b", "one"), { maxRetriesPerSignature: 2 });
  assert.equal(first.disposition, "bounded_fix");
  assert.equal(second.disposition, "bounded_fix");
  const restored: ObjectiveLedger = JSON.parse(JSON.stringify(l));
  const next = recordValidationCheck(restored, batch2Check("/example", "c", { cwd: "/example/a", diffFingerprint: "two", outcome: "failed", failureClassification: "candidate_failed" }));
  assert.equal(recordValidationFailureAndPlanCorrection(restored, next, { maxRetriesPerSignature: 2 }).disposition, "bounded_fix");
  const last = recordValidationCheck(restored, batch2Check("/example", "d", { cwd: "/example/a", diffFingerprint: "three", outcome: "failed", failureClassification: "candidate_failed" }));
  assert.equal(recordValidationFailureAndPlanCorrection(restored, last, { maxRetriesPerSignature: 2 }).disposition, "stop_dead_end");
});

test("Batch 2: legacy unknown commands cannot authorize a retry", async () => {
  const repo = makeTempGitRepo();
  const state = makeTempStateDir();
  try {
    const mgr = new ValidationCommandManager({ baseDir: state.dir });
    const legacy = batch2Check(repo.dir, "legacy", { command: "echo test", outcome: "unknown" });
    (mgr as any).persistRecord("task", legacy);
    let authorized = false;
    const result = await mgr.startCheck({ taskId: "task", workspace: repo.dir, command: "echo test",
      allowRetryAfterUnknown: true, retryCheckId: "legacy", authorize: () => { authorized = true; return { allowed: true }; } });
    assert.equal(result.deduplicated, true);
    assert.equal(authorized, false);
  } finally { repo.cleanup(); state.cleanup(); }
});

test("Batch 2: scoped checks become stale when external inputs change", () => {
  const repo = makeTempGitRepo();
  const originalPath = process.env.PATH;
  try {
    const l = createLedger("Check app");
    const fp = computeValidationFingerprint(repo.dir, ["app.ts"]);
    recordValidationCheck(l, batch2Check(repo.dir, "scoped", { relevantFiles: ["app.ts"], diffFingerprint: fp.diffFingerprint, relevantFileHashes: fp.relevantFileHashes }));
    process.env.PATH = (originalPath ?? "") + path.delimiter + "/example/tool-bin";
    reconcileValidationStaleness(l, repo.dir);
    assert.equal(l.validationChecks![0].stale, true);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    repo.cleanup();
  }
});

test("operator registration binds legacy plans without accepting legacy passes", () => {
  const ledger = createLedger("fixture");
  const plan = registerPlannedCheck(ledger, { command: "npm test", required: true, source: "operator" });
  delete plan.commandKey;
  const check = recordValidationCheck(ledger, {
    checkId: "legacy-check", plannedCheckId: plan.id, command: "npm test", cwd: "/fixture",
    worktreePath: "/fixture", environmentProfile: "test", startedAt: new Date().toISOString(),
    outcome: "passed", required: true, diffFingerprint: "fixture",
  });
  delete check.commandKey;
  const rebound = registerPlannedCheck(ledger, { command: "npm test", required: true, source: "operator" });
  assert.ok(rebound.commandKey);
  assert.equal(check.commandKey, rebound.commandKey);
  assert.equal(check.stale, true);
});

test("completion reports unmet hard requirements", () => {
  const ledger = createLedger("fixture");
  ledger.requirements = createLedger("1. preserve boundary").requirements;
  ledger.requirements[0].kind = "constraint";
  assert.ok(completionObligationBlockers({ ledger }).some((issue) => issue.includes("Hard requirement")));
});

test("polling keeps its cursor stable when a later append completes a secret", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-poll-"));
  try {
    const log = path.join(dir, "output.log");
    const reader = Object.create(ValidationCommandManager.prototype) as any;
    fs.writeFileSync(log, "start\nBearer" + "\n".repeat(100));
    const first = reader.readRedactedLogChunk(log, 0, 4096, false);
    fs.appendFileSync(log, "abcdefghijklmno\ndiagnostic\n");
    const second = reader.readRedactedLogChunk(log, first.nextOffset, 4096, true);
    assert.equal(first.chunk + second.chunk, "start\nBearer [REDACTED_TOKEN]\ndiagnostic\n");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test("polling streams past completed credentials without holding the rest of the log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-poll-"));
  try {
    const log = path.join(dir, "output.log");
    const reader = Object.create(ValidationCommandManager.prototype) as any;
    fs.writeFileSync(log, "start\nAuthorization: Bearer abcdefghijklmnop1234\nworking...\nMARKER\n");
    const first = reader.readRedactedLogChunk(log, 0, 4096, false);
    assert.match(first.chunk, /MARKER/);
    assert.doesNotMatch(first.chunk, /abcdefghijklmnop1234/);
    fs.appendFileSync(log, "token=" + " ".repeat(65536) + "x\nnext\n");
    const second = reader.readRedactedLogChunk(log, first.nextOffset, 100000, false);
    assert.match(second.chunk, /next/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test("prefixed credentials and incomplete encrypted keys remain safe across polls", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-poll-"));
  const reader = Object.create(ValidationCommandManager.prototype) as any;
  try {
    for (const prefix of ["xBearer", "xauthorization: basic", "xpassword=", "xapi_key="]) {
      const log = path.join(dir, "output.log");
      fs.writeFileSync(log, "start\n" + prefix + "\n".repeat(100));
      const first = reader.readRedactedLogChunk(log, 0, 4096, false);
      fs.appendFileSync(log, "abcdefghijklmno\ndiagnostic\n");
      const second = reader.readRedactedLogChunk(log, first.nextOffset, 4096, true);
      assert.ok(second.nextOffset >= first.nextOffset, prefix);
      assert.match(first.chunk + second.chunk, /diagnostic/, prefix);
      assert.doesNotMatch(first.chunk + second.chunk, /abcdefghijklmno/, prefix);
    }
    const log = path.join(dir, "pem.log");
    fs.writeFileSync(log, "start\n-----BEGIN ENCRYPTED PRIVATE KEY-----\nQUJDRA==\n");
    const first = reader.readRedactedLogChunk(log, 0, 4096, false);
    const terminal = reader.readRedactedLogChunk(log, 0, 4096, true);
    assert.doesNotMatch(first.chunk + terminal.chunk, /QUJDRA==/);
    fs.appendFileSync(log, "-----END ENCRYPTED PRIVATE KEY-----\ndiagnostic\n");
    const second = reader.readRedactedLogChunk(log, first.nextOffset, 4096, true);
    assert.doesNotMatch(second.chunk, /QUJDRA==/);
    assert.match(second.chunk, /diagnostic/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

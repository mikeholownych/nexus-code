import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  captureVerificationState, goalReceiptDigest, prepareGoalReceipt, recordGoalReceiptUnderSealGuard,
  recordVerification, readReceiptKey,
} from "../src/worktrunk/verification.js";
import { withHunkGoalSealGuard } from "../src/core/hunk_feedback.js";
import { admitVerifiedGoal, captureGoalSnapshot, currentGoalReceipt, goalManifestDigest } from "../src/goal_runtime.js";
import { createGoalRecord, reduceGoalEvent } from "../src/goal_reducer.js";
import { driveOperation, OperationStore } from "../src/core/operation_runner.js";
import { GoalOrchestrator, resolveSessionGoal, sessionGoalAttachment } from "../src/goal.js";
import { SessionManager } from "../src/session.js";
import { defaultTaskStateDir } from "../src/core/state.js";
import { formatSafeSidecarEvent } from "../src/sidecar.js";
import { TeamOrchestrator } from "../src/team.js";
import { createLedger } from "../src/core/objective.js";
import { captureGoalProgressBaseline, createGoalProgressState } from "../src/core/goal_progress.js";
import { projectGoalProgress } from "../src/goal_projection.js";
import type { HarnessConfig } from "../src/types.js";

function fixture(onSetup?: (root: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-proof-"));
  const main = path.join(root, "main"), linked = path.join(root, "linked"), home = path.join(root, "home");
  const isolated = {
    HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, ".local/state"), XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local/share"), NEXUS_STATE_DIR: root,
    NEXUS_HOME: path.join(home, ".nexus"),
  };
  const previous = Object.entries(isolated).map(([key]) => [key, process.env[key]] as const);
  const cleanup = () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    Object.assign(process.env, isolated);
    onSetup?.(root);
    fs.mkdirSync(main); fs.mkdirSync(home);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git(main, "init", "-q"); git(main, "config", "user.name", "Fixture"); git(main, "config", "user.email", "fixture@example.invalid");
    fs.writeFileSync(path.join(main, "file"), "base\n"); git(main, "add", "."); git(main, "commit", "-qm", "base");
    git(main, "worktree", "add", "-q", "-b", "fixture-goal", linked);
    const config: HarnessConfig = { workspace: linked, model: "fixture", endpoint: "http://127.0.0.1:1/v1", maxSteps: 4, temperature: 0, shell: "bash" };
    const id = "goal-12345678-1234-1234-1234-123456789abc";
    const ledger = createLedger("Fix fixture");
    const admission = admitVerifiedGoal({ goalId: id, sessionId: "session-fixture", objective: "Fix fixture", workspace: linked,
      ledger, verify: ["npm test"], bounds: { checkTimeoutMs: 60000 }, maxAllowedTokens: 100000 });
    if (!admission.ok) throw new Error(JSON.stringify(admission.errors));
    const record = createGoalRecord(admission.contract, { driverGeneration: 1 });
    return { root, main, linked, home, git, config, id, ledger, record, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

test("GOAL3 failed setup restores every fixture path", () => {
  const previous = { ...process.env };
  let directory = "";
  assert.throws(() => fixture(root => {
    directory = root;
    for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "NEXUS_STATE_DIR", "NEXUS_HOME"]) {
      assert.ok(process.env[key] === root || process.env[key]?.startsWith(root + path.sep), key);
    }
    throw new Error("setup interrupted");
  }), /setup interrupted/);
  assert.ok(directory && !fs.existsSync(directory));
  assert.deepEqual({ ...process.env }, previous);
});

test("GOAL3 fixture isolates default task and session stores", () => {
  const f = fixture();
  try {
    assert.equal(defaultTaskStateDir(), path.join(f.root, "tasks"), "Goal task store escaped its fixture");
    assert.equal(new SessionManager().getStateManager().getBaseDir(), path.join(f.root, "sessions"));
  } finally { f.cleanup(); }
});

test("GOAL3 authenticates the exact linked worktree receipt and fails closed on drift, replacement and key loss", () => {
  const f = fixture();
  try {
    assert.throws(() => prepareGoalReceipt(f.main, f.home), /linked worktree/);
    prepareGoalReceipt(f.linked, f.home);
    const state = captureVerificationState(f.linked)!;
    const verifier = "goal-v1:" + createHash("sha256").update("manifest").digest("hex");
    assert.equal(recordVerification(f.linked, verifier, state, f.home), false);
    const digest = withHunkGoalSealGuard(f.linked, () => ({
      sealed: true, digest: recordGoalReceiptUnderSealGuard(f.linked, verifier, state, f.home),
    })).digest;
    assert.ok(digest);
    assert.equal(goalReceiptDigest(f.linked, verifier, state, f.home), digest);
    assert.equal(recordVerification(f.linked, "npm test", state, f.home), true);
    assert.equal(recordVerification(f.linked, "npm run check", state, f.home), true);
    assert.equal(goalReceiptDigest(f.linked, verifier, state, f.home), digest, "ordinary verification keeps the goal's receipt");
    assert.equal(goalReceiptDigest(f.main, verifier, state, f.home), undefined);
    assert.equal(goalReceiptDigest(f.linked, verifier + "0", state, f.home), undefined);
    fs.writeFileSync(path.join(f.linked, "file"), "changed\n");
    assert.equal(goalReceiptDigest(f.linked, verifier, state, f.home), undefined);
    f.git(f.linked, "checkout", "--", "file");
    f.git(f.linked, "update-index", "--assume-unchanged", "file");
    fs.writeFileSync(path.join(f.linked, "file"), "hidden\n");
    assert.equal(captureVerificationState(f.linked), undefined);
    f.git(f.linked, "update-index", "--no-assume-unchanged", "file");
    f.git(f.linked, "checkout", "--", "file");
    fs.rmSync(path.join(f.home, ".config", "nexus", "receipt.key"));
    assert.equal(readReceiptKey(f.home), undefined);
    assert.equal(goalReceiptDigest(f.linked, verifier, state, f.home), undefined);
    assert.equal(recordGoalReceiptUnderSealGuard(f.linked, verifier, state, f.home), undefined);
    assert.equal(readReceiptKey(f.home), undefined, "recovery cannot recreate a lost key");
  } finally { f.cleanup(); }
});

test("GOAL3 migrates legacy journals into the operation document with a backup and rejects revision rollback", () => {
  const f = fixture();
  try {
    const store = new OperationStore(f.linked, path.join(f.root, "tasks"));
    const op = new TeamOrchestrator(f.config, { id: f.id, independentReview: true }).plan("full", "Fix fixture");
    store.save(op, f.ledger, f.record);
    const state = store.manager.loadTaskState(f.id, f.linked) as any;
    state.goalJournal = state.operation.goalPayload.journal;
    delete state.operation.goalPayload;
    state.operation.schemaVersion = 26;
    store.manager.saveTaskState(state);
    const old = store.loadGoalJournal(f.id)!;
    const transition = reduceGoalEvent(old, { type: "start_planning", driverGeneration: old.driverGeneration });
    assert.equal(transition.accepted, true);
    store.saveGoalJournal(f.id, transition.record);
    const migrated = store.manager.loadTaskState(f.id, f.linked) as any;
    assert.equal(migrated.operation.schemaVersion, 27);
    assert.equal(migrated.operation.goalPayload.version, 1);
    assert.equal(migrated.goalJournal, undefined);
    assert.equal(store.loadGoalJournal(f.id)?.revision, transition.record.revision);
    assert.throws(() => store.saveGoalJournal(f.id, old), /revision/);
    assert.ok(fs.readdirSync(store.manager.getBaseDir()).some(n => n.includes(".pre-migration-v26")));
  } finally { f.cleanup(); }
});

test("GOAL3 savers hold the state guard from load to publication, so another process cannot save between them", () => {
  const f = fixture();
  try {
    const store = new OperationStore(f.linked, path.join(f.root, "tasks"));
    store.save(new TeamOrchestrator(f.config, { id: f.id, independentReview: true }).plan("full", "Fix fixture"), f.ledger, f.record);
    const guardModule = new URL("../src/core/state_store_guard.ts", import.meta.url).href;
    const probe = () => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `import { tryStateStoreGuard } from ${JSON.stringify(guardModule)}; console.log(tryStateStoreGuard(process.argv[1], () => true).acquired)`,
      store.manager.getBaseDir()], { encoding: "utf8", timeout: 30_000 }).trim();
    assert.equal(probe(), "true", "the guard is free between saves");
    const seen: string[] = [];
    const load = store.manager.loadTaskState.bind(store.manager), save = store.manager.saveTaskState.bind(store.manager);
    store.manager.loadTaskState = (...args) => { seen.push(`load ${probe()}`); return load(...args); };
    store.manager.saveTaskState = (...args) => { seen.push(`save ${probe()}`); return save(...args); };
    const progress = createGoalProgressState(f.id, f.record.contract, captureGoalProgressBaseline(f.linked, f.record.contract, captureGoalSnapshot(f.linked, f.record.contract)), new Date().toISOString());
    for (const saver of [() => store.saveGoalJournal(f.id, f.record), () => store.saveGoalProgress(f.id, progress), () => store.saveGoalSeal(f.id, f.record, f.ledger)]) {
      seen.length = 0;
      saver();
      assert.deepEqual(seen, ["load false", "save false"], String(saver));
    }
  } finally { f.cleanup(); }
});

test("GOAL3 projections disclose only bounded progress and bind manifests to the goal and intent", () => {
  const f = fixture();
  try {
    const projected = projectGoalProgress(f.record, f.linked, "session-fixture", 3);
    assert.equal(projected.gate, "pending");
    assert.equal(projected.sequence, 3);
    assert.equal(JSON.stringify(projected).includes(f.record.contract.objective), false);
    const session = "session_20261223_120000_ab12cd34";
    const wire = formatSafeSidecarEvent({
      type: "session.state", workspace: f.linked, workspace_name: "fixture", model: "fixture",
      mode: "auto", git: null, busy: false, session,
      goal: projectGoalProgress(f.record, f.linked, session, 4),
    });
    assert.equal(wire?.type, "session.state");
    if (wire?.type === "session.state") {
      assert.equal(wire.goal?.session, session);
      assert.equal(wire.goal?.goal, f.id);
      assert.equal(wire.goal?.sequence, 4);
    }
    const candidate = captureGoalSnapshot(f.linked, f.record.contract);
    const bound = { ...f.record, candidate };
    assert.notEqual(goalManifestDigest(bound, "seal-a", f.ledger), goalManifestDigest(bound, "seal-b", f.ledger));
    assert.equal(currentGoalReceipt(f.linked, bound), false);
  } finally { f.cleanup(); }
});

test("GOAL3 restores the same owned goal through session and operation entry and rejects changed routes", async () => {
  const f = fixture();
  try {
    const store = new OperationStore(f.linked);
    const op = new TeamOrchestrator(f.config, { id: f.id, independentReview: true }).plan("full", "Fix fixture");
    store.save(op, f.ledger, f.record);
    const sessions = new SessionManager();
    sessions.linkGoal("session-fixture", f.linked, f.id);
    const session = { id: "session-fixture", activeGoal: { version: 1, id: f.id } };
    assert.equal(resolveSessionGoal(f.config, session)?.contract.goalId, f.id);
    assert.equal(resolveSessionGoal(f.config, { id: session.id })?.contract.goalId, f.id, "recover a missing link by owner");
    assert.equal(sessionGoalAttachment(f.config, session).continueId, f.id);
    assert.throws(() => resolveSessionGoal(f.config, { ...session, id: "other-session" }), /belongs to another session/);
    await assert.rejects(driveOperation(op, { store, entry: "existing", executor: { async run() { throw new Error("unexpected dispatch"); } } }), /goal lifecycle/);
    const changed = new GoalOrchestrator({ ...f.config, model: "changed" }, { store });
    await assert.rejects(changed.resume(f.id), /inference routes changed/);
    assert.equal(store.loadGoalJournal(f.id)?.revision, 0);
  } finally { f.cleanup(); }
});


test("GOAL3 distinguishes ordinary goal-prefixed operations from durable goals", async () => {
  const f = fixture();
  try {
    const store = new OperationStore(f.linked);
    const op = new TeamOrchestrator(f.config, { id: "goal-fixture", independentReview: true }).plan("full", "Ordinary operation");
    store.save(op, f.ledger);
    const result = await driveOperation(op, { store, entry: "existing", signal: AbortSignal.abort(),
      executor: { async run() { throw new Error("unexpected dispatch"); } } });
    assert.equal(result.status, "CANCELLED");
  } finally { f.cleanup(); }
});

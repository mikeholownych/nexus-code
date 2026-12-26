import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BatchOrchestrator } from "../src/batch.js";
import { BatchPlanStore, type BatchPlan } from "../src/batch_plan.js";
import { newOperation, type OperationState } from "../src/core/operation.js";
import {
  OperationGit,
  ensureIntegrationWorktree,
  newOperationGitState,
  planOperationGit,
} from "../src/core/operation_git.js";
import { driveOperation, OperationStore, type WorkUnitExecutor } from "../src/core/operation_runner.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { isolateGitConfig } from "./helpers/isolate_git_config.js";
import { acceptedQualityReview, type QualityReviewerAgentRole } from "./helpers/quality_reviewer_fixture.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsxLoader = pathToFileURL(path.join(cliDir, "node_modules/tsx/dist/loader.mjs")).href;

const fixtureResource: ResourceDescriptor = {
  id: "fixture",
  provider: "fixture",
  endpoint: "http://127.0.0.1:9",
  model: "fixture-model",
  capabilities: ["tools"],
  rank: 0,
};

function makeGitRepo(root: string): string {
  const workspace = path.join(root, "repo");
  fs.mkdirSync(workspace, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  execFileSync("git", ["config", "user.email", "v13201@example.invalid"], { cwd: workspace });
  execFileSync("git", ["config", "user.name", "V132-01 Test"], { cwd: workspace });
  fs.writeFileSync(path.join(workspace, "README.md"), "baseline\n");
  execFileSync("git", ["add", "README.md"], { cwd: workspace });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: workspace });
  return workspace;
}

function runChildScript(
  scriptPath: string,
  env: Record<string, string>,
): Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", tsxLoader, scriptPath], {
      cwd: cliDir,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

test("V132-01: /batch pause survives real child SIGKILL without auto-resume until explicit resume", { timeout: 45_000 }, async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13201-batch-pause-sigkill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const tasksDir = path.join(stateDir, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  const executorCallsLog = path.join(root, "executor-calls.log");
  const opId = "batch-pause-sigkill";

  const childScript = path.join(root, "batch-pause-and-kill.mjs");
  fs.writeFileSync(childScript, `
    import fs from "node:fs";
    import { BatchOrchestrator } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/batch.js")).href)};
    import { newOperation } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation.js")).href)};
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};

    const workspace = process.env.TEST_WORKSPACE;
    const store = new OperationStore(workspace, process.env.TEST_TASKS_DIR, process.env.HOME);
    const resource = { id: "fixture", provider: "fixture", endpoint: "http://127.0.0.1:9", model: "fixture-model", capabilities: ["tools"], rank: 0 };
    const op = newOperation(process.env.TEST_OP_ID, "Batch pause crash recovery", [{ id: "u1", prompt: "do bounded work" }], [resource], Date.now());
    store.save(op);

    const origSave = store.save.bind(store);
    let killed = false;
    store.save = (state, ...rest) => {
      origSave(state, ...rest);
      if (!killed && state.status === "PAUSED") {
        killed = true;
        process.kill(process.pid, "SIGKILL");
      }
    };

    const batch = new BatchOrchestrator(
      { workspace, endpoint: resource.endpoint, model: resource.model, maxSteps: 1, temperature: 0, shell: "bash" },
      {
        store,
        resources: [resource],
        executor: {
          async run() {
            fs.appendFileSync(process.env.TEST_CALLS_LOG, "child-called\\n");
            return { kind: "completed", summary: "must not run during pause", outcome: "NOT_REQUIRED" };
          },
        },
      },
    );
    await batch.pause(op.id);
  `);

  const crashed = await runChildScript(childScript, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    NEXUS_STATE_DIR: stateDir,
    TEST_WORKSPACE: workspace,
    TEST_TASKS_DIR: tasksDir,
    TEST_OP_ID: opId,
    TEST_CALLS_LOG: executorCallsLog,
  });
  assert.equal(crashed.signal, "SIGKILL", `child must die via SIGKILL after PAUSED save\nstderr:\n${crashed.stderr}`);
  assert.equal(fs.existsSync(executorCallsLog), false, "executor must not be called before or during pause");

  // Fresh process / store: listing and status must preserve PAUSED with zero dispatch.
  const freshStore = new OperationStore(workspace, tasksDir, home);
  let resumeCalls = 0;
  const freshBatch = new BatchOrchestrator(
    { workspace, endpoint: fixtureResource.endpoint, model: fixtureResource.model, maxSteps: 1, temperature: 0, shell: "bash" },
    {
      store: freshStore,
      resources: [fixtureResource],
      executor: {
        async run() {
          resumeCalls += 1;
          return { kind: "completed", summary: "completed after explicit resume", outcome: "NOT_REQUIRED" };
        },
      },
    },
  );

  const listed = freshBatch.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, opId);
  assert.equal(listed[0].status, "PAUSED");
  assert.equal(resumeCalls, 0, "listing a crashed paused batch must not dispatch work");

  // Explicit resume runs the unit exactly once and completes.
  const resumed = await freshBatch.resume(opId);
  assert.equal(resumed.status, "COMPLETE");
  assert.equal(resumeCalls, 1, "explicit resume must invoke executor exactly once");
  assert.equal(freshStore.load(opId).status, "COMPLETE");
});

test("V132-01: /batch accepted-plan verifier and draftDigest binding survive admission SIGKILL and explicit resume", { timeout: 45_000 }, async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13201-accepted-plan-sigkill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const tasksDir = path.join(stateDir, "tasks");
  const draftsDir = path.join(root, "drafts");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  setWorkspaceTrusted(workspace, true);
  t.after(() => setWorkspaceTrusted(workspace, false));

  const plan: BatchPlan = {
    version: 1,
    objective: "Accepted plan crash-recovery binding test",
    acceptanceCriteria: ["Worktree check passes"],
    assumptions: ["Git repo is initialized"],
    blockers: [],
    risks: [],
    checks: [
      { id: "worktree-check", command: "git rev-parse --is-inside-work-tree", cwd: ".", expectation: "Exit status zero", timeoutSeconds: 20, required: true },
    ],
    units: [
      {
        id: "inspect",
        title: "Inspect",
        objective: "Inspect the repository without mutating files",
        mode: "read",
        role: "researcher",
        required: true,
        dependsOn: [],
        scope: ["."],
        checks: [],
        acceptanceCriteria: ["Repository inspected"],
        outputs: ["Inspection summary"],
        handoffs: [],
      },
    ],
  };

  const plans = new BatchPlanStore(workspace, draftsDir);
  const draft = plans.create(plan);
  const childCallsLog = path.join(root, "accepted-plan-child-calls.log");

  const childScript = path.join(root, "accepted-plan-admission-kill.mjs");
  fs.writeFileSync(childScript, `
    import fs from "node:fs";
    import { BatchOrchestrator } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/batch.js")).href)};
    import { BatchPlanStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/batch_plan.js")).href)};
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    import { setWorkspaceTrusted } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/workspace_trust.js")).href)};

    const workspace = process.env.TEST_WORKSPACE;
    setWorkspaceTrusted(workspace, true);
    const plans = new BatchPlanStore(workspace, process.env.TEST_DRAFTS_DIR);
    const store = new OperationStore(workspace, process.env.TEST_TASKS_DIR, process.env.HOME);
    const origSave = store.save.bind(store);
    let killed = false;
    store.save = (state, ...rest) => {
      origSave(state, ...rest);
      if (!killed && state.git?.acceptedPlanDigest) {
        killed = true;
        process.kill(process.pid, "SIGKILL");
      }
    };

    const resource = { id: "fixture", provider: "fixture", endpoint: "http://127.0.0.1:9", model: "fixture-model", capabilities: ["tools"], rank: 0 };
    const batch = new BatchOrchestrator(
      {
        workspace,
        endpoint: resource.endpoint,
        model: resource.model,
        maxSteps: 1,
        temperature: 0,
        shell: "bash",
        authoritativeVerifierCommand: "git diff --quiet",
        batchVerifierCommands: ["git rev-parse --is-inside-work-tree"],
      },
      {
        store,
        resources: [resource],
        executor: {
          async run() {
            fs.appendFileSync(process.env.TEST_CALLS_LOG, "child-dispatched\\n");
            return { kind: "completed", summary: "must not run before crash", outcome: "NOT_REQUIRED" };
          },
          integrationPolicy: () => ({
            verifier: "git diff --quiet",
            verificationCommands: ["git rev-parse --is-inside-work-tree"],
          }),
        },
      },
    );
    await batch.runAcceptedPlan(plans, process.env.TEST_DRAFT_ID, process.env.TEST_DRAFT_DIGEST);
  `);

  const crashed = await runChildScript(childScript, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    NEXUS_STATE_DIR: stateDir,
    TEST_WORKSPACE: workspace,
    TEST_TASKS_DIR: tasksDir,
    TEST_DRAFTS_DIR: draftsDir,
    TEST_DRAFT_ID: draft.id,
    TEST_DRAFT_DIGEST: draft.digest,
    TEST_CALLS_LOG: childCallsLog,
  });
  assert.equal(crashed.signal, "SIGKILL", `child must die via SIGKILL after accepted-plan admission save\nstderr:\n${crashed.stderr}`);
  assert.equal(fs.existsSync(childCallsLog), false, "no executor dispatch may happen before admission SIGKILL");

  // Reload from a fresh store and verify exact draftDigest + verifier checks survived on disk.
  const freshStore = new OperationStore(workspace, tasksDir, home);
  const acceptance = plans.readAcceptance(draft.id);
  assert.ok(acceptance, "plan acceptance record must survive admission SIGKILL");
  const persisted = freshStore.load(acceptance.operationId);
  assert.equal(persisted.git?.acceptedPlanDigest, acceptance.digest, "acceptedPlanDigest must be durably persisted before dispatch");
  assert.deepEqual(
    persisted.git?.verificationChecks?.map((c) => c.command),
    ["git rev-parse --is-inside-work-tree"],
    "operator-approved plan verificationChecks must be durably persisted before dispatch",
  );

  // Resume from a fresh orchestrator whose current config has DIFFERENT batchVerifierCommands;
  // the persisted operation's saved binding must still govern execution and completion.
  let resumedRuns = 0;
  const freshBatch = new BatchOrchestrator(
    {
      workspace,
      endpoint: fixtureResource.endpoint,
      model: fixtureResource.model,
      maxSteps: 1,
      temperature: 0,
      shell: "bash",
      authoritativeVerifierCommand: "false",
      batchVerifierCommands: ["echo changed-config-must-not-override"],
    },
    {
      store: freshStore,
      plans,
      resources: [fixtureResource],
      executor: {
        async run() {
          resumedRuns += 1;
          return { kind: "completed", summary: "Inspected cleanly after restart", outcome: "NOT_REQUIRED" };
        },
        integrationPolicy: () => ({
          verificationCommands: ["git rev-parse --is-inside-work-tree"],
        }),
      },
    },
  );

  const resumed = await freshBatch.resume(acceptance.operationId);
  assert.equal(resumed.status, "COMPLETE");
  assert.equal(resumedRuns, 1, "explicit resume must run the accepted-plan unit exactly once");
  assert.equal(resumed.operation.git?.acceptedPlanDigest, acceptance.digest);
  assert.deepEqual(
    resumed.operation.integrations?.[0]?.verificationBinding?.typedChecks?.map((c) => c.status),
    ["PASSED"],
    "original persisted operator-approved check must execute and pass after restart",
  );
});

test("V132-01: pre-merge persistence failure blocks Git integration and never falsely accepts", async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13201-pre-merge-save-fail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const tasksDir = path.join(root, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);

  const store = new OperationStore(workspace, tasksDir, home);
  const state = newOperation(
    "op-pre-merge-save-fail",
    "Fail save at pre-merge quality/integration checkpoint",
    [{ id: "u1", title: "u1", prompt: "write a.txt", acceptanceCriteria: ["a.txt exists"], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } }],
    [fixtureResource],
    Date.now(),
    { maxInferenceCalls: 4, maxTotalTokens: 50_000, maxTotalActiveMs: 120_000, executionBudget: { cpuMilli: 1000, memoryBytes: 1024 } },
  );
  const plan = planOperationGit(workspace, state.id);
  state.git = newOperationGitState(plan);
  state.git.verificationChecks = [{
    id: "check-pre-merge",
    purpose: "Verify candidate",
    command: "git rev-parse --is-inside-work-tree",
    requirement: "required",
    cwd: ".",
    timeoutMs: 15_000,
  }];
  ensureIntegrationWorktree(plan, state.git);
  const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: plan.integrationWorktree, encoding: "utf8" }).trim();

  // Spy on OperationGit.prototype.integrate to verify it is NEVER called if pre-merge save fails.
  const origIntegrate = OperationGit.prototype.integrate;
  let integrateCalls = 0;
  OperationGit.prototype.integrate = async function (...args) {
    integrateCalls += 1;
    return origIntegrate.apply(this, args);
  };
  t.after(() => {
    OperationGit.prototype.integrate = origIntegrate;
  });

  // Inject persistence failure right when pendingIntegration / frozenCandidate is persisted before merge.
  const origSave = store.save.bind(store);
  let injectedFailure = false;
  store.save = (next: OperationState) => {
    const u1Git = next.git?.units?.u1;
    if (!injectedFailure && u1Git?.pendingIntegration) {
      injectedFailure = true;
      throw new Error("ENOSPC: injected pre-merge checkpoint save failure");
    }
    return origSave(next);
  };

  const executor: WorkUnitExecutor = {
    async run(unit, _resource, ctx) {
      if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
        return {
          kind: "completed",
          summary: JSON.stringify(acceptedQualityReview(unit.role as QualityReviewerAgentRole, ctx.qualityReviewBinding!)),
          outcome: "REVIEW_SUBMITTED",
        };
      }
      fs.writeFileSync(path.join(ctx.workspace, "a.txt"), "candidate change\n");
      return { kind: "completed", summary: "wrote a.txt", outcome: "NOT_REQUIRED" };
    },
    integrationPolicy: () => ({ verificationCommands: ["git rev-parse --is-inside-work-tree"] }),
  };

  let threwOrBlocked = false;
  try {
    const settled = await driveOperation(state, { store, entry: "new", executor, workspace });
    assert.notEqual(settled.status, "COMPLETE", "operation must not falsely report COMPLETE after pre-merge save failure");
    threwOrBlocked = true;
  } catch (err: any) {
    assert.match(String(err?.message ?? err), /ENOSPC|pre-merge|persist|save/i);
    threwOrBlocked = true;
  }
  assert.equal(threwOrBlocked, true);
  assert.equal(injectedFailure, true, "injected pre-merge save failure must have triggered");
  assert.equal(integrateCalls, 0, "git.integrate() must NEVER be called when pre-merge persistence fails");

  const headAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: plan.integrationWorktree, encoding: "utf8" }).trim();
  assert.equal(headAfter, headBefore, "integration worktree HEAD must remain untouched");

  const reloaded = new OperationStore(workspace, tasksDir, home).load(state.id);
  assert.notEqual(reloaded.status, "COMPLETE");
  assert.equal((reloaded.integrations ?? []).length, 0, "reloaded operation must record zero integrations");
});

test("V132-01: SIGKILL after git.integrate() and before IntegrationReceipt save reconciles cleanly on restart without re-running work", { timeout: 45_000 }, async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13201-post-merge-receipt-sigkill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const tasksDir = path.join(stateDir, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  const mergedMarker = path.join(root, "merged-before-kill.json");
  const opId = "op-post-merge-receipt-sigkill";

  const childScript = path.join(root, "post-merge-pre-receipt-kill.mjs");
  fs.writeFileSync(childScript, `
    import fs from "node:fs";
    import path from "node:path";
    import { newOperation } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation.js")).href)};
    import { OperationGit, ensureIntegrationWorktree, newOperationGitState, planOperationGit } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_git.js")).href)};
    import { driveOperation, OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    import { acceptedQualityReview } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "test/helpers/quality_reviewer_fixture.js")).href)};

    const workspace = process.env.TEST_WORKSPACE;
    const store = new OperationStore(workspace, process.env.TEST_TASKS_DIR, process.env.HOME);
    const resource = { id: "fixture", provider: "fixture", endpoint: "http://127.0.0.1:9", model: "fixture-model", capabilities: ["tools"], rank: 0 };
    const command = "git rev-parse --is-inside-work-tree";

    const origIntegrate = OperationGit.prototype.integrate;
    OperationGit.prototype.integrate = async function(...args) {
      const outcome = await origIntegrate.apply(this, args);
      if (outcome.kind === "integrated") {
        fs.writeFileSync(process.env.TEST_MERGED_MARKER, JSON.stringify({ integratedCommit: outcome.receipt.integratedCommit }));
        // Kill AFTER Git merge succeeded and BEFORE OperationRunner persists state.integrations receipt.
        process.kill(process.pid, "SIGKILL");
      }
      return outcome;
    };

    const state = newOperation(
      process.env.TEST_OP_ID,
      "Kill after git.integrate() before receipt save",
      [{ id: "u1", title: "u1", prompt: "write post-merge.txt", acceptanceCriteria: ["post-merge.txt exists"], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } }],
      [resource],
      Date.now(),
      { maxInferenceCalls: 8, maxTotalActiveMs: 120_000, executionBudget: { cpuMilli: 1000, memoryBytes: 1024 } },
    );
    const plan = planOperationGit(workspace, state.id);
    state.git = newOperationGitState(plan);
    state.git.verificationChecks = [{
      id: "check-post-merge",
      purpose: "Verify candidate",
      command,
      requirement: "required",
      cwd: ".",
      timeoutMs: 15_000,
    }];
    ensureIntegrationWorktree(plan, state.git);

    const executor = {
      async run(unit, _resource, ctx) {
        if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
          return {
            kind: "completed",
            summary: JSON.stringify(acceptedQualityReview(unit.role, ctx.qualityReviewBinding)),
            outcome: "REVIEW_SUBMITTED",
          };
        }
        fs.writeFileSync(path.join(ctx.workspace, "post-merge.txt"), "merged payload\\n");
        return { kind: "completed", summary: "wrote post-merge.txt", outcome: "NOT_REQUIRED" };
      },
      integrationPolicy: () => ({ verificationCommands: [command] }),
    };

    await driveOperation(state, { store, entry: "new", executor, workspace });
  `);

  const crashed = await runChildScript(childScript, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    NEXUS_STATE_DIR: stateDir,
    TEST_WORKSPACE: workspace,
    TEST_TASKS_DIR: tasksDir,
    TEST_OP_ID: opId,
    TEST_MERGED_MARKER: mergedMarker,
  });
  assert.equal(crashed.signal, "SIGKILL", `child must die via SIGKILL right after git.integrate()\nstderr:\n${crashed.stderr}`);
  assert.equal(fs.existsSync(mergedMarker), true, "git.integrate() must have completed before SIGKILL");

  const freshStore = new OperationStore(workspace, tasksDir, home);
  const persistedBeforeResume = freshStore.load(opId);
  assert.equal((persistedBeforeResume.integrations ?? []).length, 0, "receipt must not be persisted yet before restart recovery");
  assert.notEqual(persistedBeforeResume.status, "COMPLETE", "operation must not be COMPLETE before receipt persistence");

  // Step 1: entry="existing" detects the dead driver and fails closed (BLOCKED/INTERRUPTED) without auto-resuming or re-running work.
  let implReruns = 0;
  let reviewReruns = 0;
  const resumeExecutor: WorkUnitExecutor = {
    async run(unit, _resource, ctx) {
      if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
        reviewReruns += 1;
        return {
          kind: "completed",
          summary: JSON.stringify(acceptedQualityReview(unit.role as QualityReviewerAgentRole, ctx.qualityReviewBinding!)),
          outcome: "REVIEW_SUBMITTED",
        };
      }
      implReruns += 1;
      return { kind: "completed", summary: "must not re-run implementation", outcome: "NOT_REQUIRED" };
    },
    integrationPolicy: () => ({ verificationCommands: ["git rev-parse --is-inside-work-tree"] }),
  };

  // Step 1 (unguarded existing-operation gate): calling `entry: "existing"` without `resumeAfterDecision`
  // on a copy of the crashed state directory triggers reconcileExistingDriver() -> stale-driver BLOCKED/INTERRUPTED
  // with zero dispatches and zero synthesized receipts.
  const staleProbeTasksDir = path.join(root, "stale-probe-tasks");
  fs.cpSync(tasksDir, staleProbeTasksDir, { recursive: true });
  const staleProbeStore = new OperationStore(workspace, staleProbeTasksDir, home);
  const staleBlocked = await driveOperation(staleProbeStore.load(opId), {
    store: staleProbeStore,
    entry: "existing",
    workspace,
    executor: resumeExecutor,
  });
  assert.equal(staleBlocked.status, "BLOCKED", "unguarded entry='existing' after SIGKILL must fail closed at stale-driver gate");
  assert.equal(staleBlocked.blocked?.decisions?.[0]?.cause, "INTERRUPTED");
  assert.equal(implReruns, 0, "stale-driver gate must NOT re-run implementation");
  assert.equal(reviewReruns, 0, "stale-driver gate must NOT re-run quality reviewers");
  assert.equal((staleBlocked.integrations ?? []).length, 0, "stale-driver gate must not synthesize a receipt");

  // Step 2 (production `nexus operation resume` path: entry='existing', resumeAfterDecision=true, prepare):
  // passes reconcileExistingDriver() and reconciles the already-merged branch into COMPLETE with 1 PASSED_POSTHOC receipt.
  const productionResumePrepare = (fresh: OperationState) => {
    if (fresh.status === "CANCELLED") fresh.status = "RUNNING";
    else if (fresh.status === "PAUSED") {
      fresh.status = fresh.wait ? "WAITING" : "RUNNING";
      delete fresh.pauseReason;
    }
  };
  const resumed = await driveOperation(freshStore.load(opId), {
    store: freshStore,
    entry: "existing",
    resumeAfterDecision: true,
    prepare: productionResumePrepare,
    workspace,
    executor: resumeExecutor,
  });

  assert.equal(implReruns, 0, "restart recovery after post-merge/pre-receipt SIGKILL must NOT re-run the implementation unit");
  assert.equal(reviewReruns, 0, "restart recovery must preserve already-settled quality reviews without re-dispatching them");
  assert.equal(resumed.status, "COMPLETE", "explicit recovery should reconcile the already-merged branch into COMPLETE");
  assert.equal((resumed.integrations ?? []).length, 1, "reconciled operation must have exactly one integration receipt");
  assert.equal(resumed.integrations?.[0]?.verification, "PASSED_POSTHOC", "post-merge crash recovery must mark the receipt PASSED_POSTHOC");
  assert.equal(resumed.git?.units?.u1?.pendingIntegration, undefined, "pendingIntegration must be cleared once receipt is durable");

  // Re-driving the completed operation via entry='existing' is idempotent: still 1 receipt, zero reruns.
  const idempotent = await driveOperation(freshStore.load(opId), {
    store: freshStore,
    entry: "existing",
    resumeAfterDecision: true,
    prepare: productionResumePrepare,
    workspace,
    executor: resumeExecutor,
  });
  assert.equal(idempotent.status, "COMPLETE");
  assert.equal((idempotent.integrations ?? []).length, 1);
  assert.equal(implReruns, 0);
  assert.equal(reviewReruns, 0);
});

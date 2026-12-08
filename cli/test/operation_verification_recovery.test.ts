import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AgentWorkUnitExecutor } from "../src/core/operation_runner_execution.js";
import { OperationRunner } from "../src/core/operation_runner.js";
import type { UnitRunContext } from "../src/core/operation_runner.js";
import { newOperation, type WorkUnit } from "../src/core/operation.js";
import { ensureIntegrationWorktree, newOperationGitState, planOperationGit } from "../src/core/operation_git.js";
import { setupSpineHandlersImpl } from "../src/core/spine_handlers.js";
import { buildTurnResultImpl } from "../src/core/run_turn.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import type { TurnResult } from "../src/core/turn.js";
import type { HarnessConfig } from "../src/types.js";

const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-verification-recovery-"));
  run(root, "init", "-q", "-b", "main");
  run(root, "config", "user.name", "Nexus test");
  run(root, "config", "user.email", "nexus-test@example.invalid");
  fs.writeFileSync(path.join(root, "README.md"), "baseline\n");
  run(root, "add", "README.md");
  run(root, "commit", "-qm", "baseline");
  return root;
}

const resource: ResourceDescriptor = {
  id: "local", provider: "http://127.0.0.1:1", endpoint: "http://127.0.0.1:1/v1",
  model: "test-model", capabilities: ["tools"], rank: 0,
};

const unit: WorkUnit = {
  id: "implement", title: "Implement the change", prompt: "Update README.md.",
  role: "implementer", dependsOn: [], requires: {}, status: "RUNNABLE", reroutes: [], runs: 0,
  unknownResumes: 0, modelsUsed: [], acceptanceCriteria: ["README.md contains the requested text."],
};

function fakeAgent(turn: TurnResult, config?: HarnessConfig, onRun?: () => void) {
  return {
    config,
    durable: false,
    role: "implementer",
    unitId: unit.id,
    getTaskId: () => "operation-unit-test-task",
    getMessages: () => [{ role: "system", content: "system" }],
    getObjective: () => undefined,
    getCompletionSummary: () => ({ summary: "The requested text is present." }),
    checkpointDurableState: () => {},
    setProviderRecoveryHooks: () => {},
    estimateTurnAdmission: () => ({ estimatedPromptTokens: 1_000, contextLimit: 32_000, completionReserve: 1_000, toolResponseReserve: 1_000, admissible: true }),
    runTurn: async () => { onRun?.(); return turn; },
    recoverFromTaskState: async () => ({
      success: true,
      state: {},
      obligationRecordPresent: true,
      interrupted: false,
      worktreeStatus: "consistent",
      candidateStatus: "consistent",
      invalidatedReceiptCount: 0,
      reconstructedStateSummary: { milestonesRecovered: 0, planPhasesRecovered: 0, messagesRecovered: 0, ephemeralPidsCleared: true, authorityResurrected: false },
      diagnostics: [],
    }),
    shutdown: () => {},
  } as any;
}

function completedTurn(reason: TurnResult["reason"]): TurnResult {
  return {
    execution: "COMPLETED", outcome: "UNVERIFIED", acceptance: "NOT_REQUESTED", reason,
    detail: "the recovered session baseline is untrusted", modelStop: "TASK_COMPLETED_TOOL", finalOutputComplete: true,
    verification: null, interruption: null, inferenceFailure: null,
    steps: { used: 2, max: 20, limitReached: false }, unverifiedChangesPending: true,
    finishedAt: new Date().toISOString(),
  };
}

const context = (root: string, baseCommit?: string): UnitRunContext => ({
  objective: "Complete the requested change", dependencies: [], workspace: root,
  ...(baseCommit ? { baseCommit } : {}),
  bindAgentTask: () => {}, observeFailure: () => null, observeSuccess: () => {}, shouldYield: () => false,
});

test("isolated operation defers child verification and accepts only the explicit pending-gate result", async (t) => {
  const root = workspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(root, "README.md"), "requested change\n");
  const recoveredUnit = { ...unit, agentTaskId: "recovered-operation-unit" };
  let childConfig: HarnessConfig | undefined;
  const executor = new AgentWorkUnitExecutor({
    baseConfig: { workspace: root, endpoint: resource.endpoint, model: resource.model, authoritativeVerifierCommand: "npm test" } as HarnessConfig,
    createAgent: (config) => {
      childConfig = config;
      return fakeAgent(completedTurn("VERIFICATION_DEFERRED_TO_OPERATION"), config) as any;
    },
  });

  const result = await executor.run(recoveredUnit, resource, context(root, baseCommit));

  assert.equal(childConfig?.operationVerificationOwned, true);
  assert.equal(result.kind, "completed", "the explicit pending-verification result is work output, not acceptance");
  assert.equal(result.outcome, "UNVERIFIED", "the child must not claim the operation's verification as its own");
  assert.equal(result.verification, undefined, "the outer candidate verifier must create the authoritative receipt");
});

test("ordinary unverified completion is still refused even in an isolated operation", async (t) => {
  const root = workspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const executor = new AgentWorkUnitExecutor({
    baseConfig: { workspace: root, endpoint: resource.endpoint, model: resource.model } as HarnessConfig,
    createAgent: () => fakeAgent(completedTurn("VERIFICATION_NOT_RUN")) as any,
  });

  const result = await executor.run(unit, resource, context(root, baseCommit));

  assert.equal(result.kind, "failed", "only the explicit operation-owned deferral can cross the unit boundary");
  assert.match(result.reason ?? "", /unverified|verification/i);
});

test("operation deferral is never enabled for a non-isolated unit", async (t) => {
  const root = workspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recoveredUnit = { ...unit, agentTaskId: "recovered-standalone-unit" };
  let childConfig: HarnessConfig | undefined;
  const executor = new AgentWorkUnitExecutor({
    baseConfig: { workspace: root, endpoint: resource.endpoint, model: resource.model } as HarnessConfig,
    createAgent: (config) => {
      childConfig = config;
      return fakeAgent(completedTurn("VERIFICATION_DEFERRED_TO_OPERATION"), config) as any;
    },
  });

  const result = await executor.run(recoveredUnit, resource, context(root));

  assert.equal(childConfig?.operationVerificationOwned, undefined);
  assert.equal(result.kind, "failed", "a standalone session cannot borrow an operation-level verifier");
});

test("operation-owned task completion skips the child verifier and reports deferral explicitly", async (t) => {
  const root = workspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let completionHandler: ((args: any) => Promise<any>) | undefined;
  const host: any = {
    capabilityRegistry: { listCapabilities: () => [] },
    bridge: {},
    spine: { registerHandler: (name: string, handler: (args: any) => Promise<any>) => { if (name === "task_completed") completionHandler = handler; } },
    config: { workspace: root, authoritativeVerifierCommand: "node -e 'process.exit(19)'", operationVerificationOwned: true },
    depth: 0, role: "implementer", objective: undefined, activeWorktree: undefined, hasPendingModifications: true,
    configuredVerifierGatesCompletion: () => true,
    isReadOnly: () => false,
    isRecordableWorktree: () => false,
    modifiedFiles: new Set(["README.md"]),
    turnVerifierRuns: [],
    turnPersistenceFailures: [],
  };
  setupSpineHandlersImpl.call(host);
  assert.ok(completionHandler);

  const result = await completionHandler!({ summary: "The requested work is ready for the operation gate." });

  assert.equal(result.success, true, "the per-session verifier must not block the operation's pending candidate gate");
  assert.equal(JSON.parse(result.output).verification, "DEFERRED_TO_OPERATION");
});

test("turn result labels operation-deferred work UNVERIFIED instead of VERIFIED or NOT_REQUIRED", () => {
  const host: any = {
    verificationEvidence: null,
    depth: 0,
    objective: undefined,
    config: { operationVerificationOwned: true, authoritativeVerifierCommand: "npm test", maxSteps: 10 },
    hasPendingModifications: true,
    turnCarriedChanges: true,
    turnLatchLifted: false,
    turnRemovedObservations: new Set(),
    turnWorkspaceChanged: () => "yes",
    pendingWindowField: () => ({}),
    turnToolCallSyntax: { native: 0, trailing: 0, structural: 0, invalid: 0, schema: 0 },
    durable: false,
    turnPersistenceFailures: [],
    turnDenials: 0,
    turnVerifierRuns: [],
    completionSummary: { summary: "done" },
  };

  const result = buildTurnResultImpl.call(host, {
    modelStop: "TASK_COMPLETED_TOOL", finalOutputComplete: true, inferenceFailure: null, interruption: null,
    limitReached: false, stepsUsed: 2,
  });

  assert.equal(result.outcome, "UNVERIFIED");
  assert.equal(result.reason, "VERIFICATION_DEFERRED_TO_OPERATION");
  assert.match(result.detail ?? "", /frozen candidate before review or integration/);
});

test("operation-owned no-change completion stays NOT_REQUIRED for the no-op gate", () => {
  const host: any = {
    verificationEvidence: null,
    depth: 0,
    objective: undefined,
    config: { operationVerificationOwned: true, authoritativeVerifierCommand: "npm test", maxSteps: 10 },
    hasPendingModifications: false,
    turnCarriedChanges: false,
    turnLatchLifted: false,
    turnRemovedObservations: new Set(),
    turnWorkspaceChanged: () => "no",
    pendingWindowField: () => ({}),
    turnToolCallSyntax: { native: 0, trailing: 0, structural: 0, invalid: 0, schema: 0 },
    durable: false,
    turnPersistenceFailures: [],
    turnDenials: 0,
    turnVerifierRuns: [],
    completionSummary: { summary: "The requested work is ready." },
  };

  const result = buildTurnResultImpl.call(host, {
    modelStop: "TASK_COMPLETED_TOOL", finalOutputComplete: true, inferenceFailure: null, interruption: null,
    limitReached: false, stepsUsed: 2,
  });

  assert.equal(result.outcome, "NOT_REQUIRED");
  assert.equal(result.unverifiedChangesPending, false);
});

test("plain final text cannot claim verification was deferred to an operation", () => {
  const host: any = {
    verificationEvidence: null,
    depth: 0,
    objective: undefined,
    config: { operationVerificationOwned: true, authoritativeVerifierCommand: "npm test", maxSteps: 10 },
    hasPendingModifications: true,
    turnCarriedChanges: true,
    turnLatchLifted: false,
    turnRemovedObservations: new Set(),
    turnWorkspaceChanged: () => "yes",
    pendingWindowField: () => ({}),
    turnToolCallSyntax: { native: 0, trailing: 0, structural: 0, invalid: 0, schema: 0 },
    durable: false,
    turnPersistenceFailures: [],
    turnDenials: 0,
    turnVerifierRuns: [],
  };

  const result = buildTurnResultImpl.call(host, {
    modelStop: "FINAL_TEXT", finalOutputComplete: true, inferenceFailure: null, interruption: null,
    limitReached: false, stepsUsed: 2,
  });

  assert.equal(result.outcome, "UNVERIFIED");
  assert.equal(result.reason, "VERIFICATION_NOT_RUN", "only an accepted task_completed call may enter the deferred state");
});

test("operation's persisted candidate verifier remains the acceptance gate for deferred child work", async (t) => {
  const root = workspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let childConfig: HarnessConfig | undefined;
  let reviewerDispatches = 0;
  const failingCheck = "node -e \"process.exit(19)\"";
  const state = newOperation("op-deferred-verifier-test", "verify deferred child work", [unit], [resource], Date.now(), {
    maxConcurrentUnits: 1,
    executionBudget: { cpuMilli: 1000, memoryBytes: 1024 },
  });
  state.units[0].agentTaskId = "recovered-operation-unit";
  const plan = planOperationGit(root, state.id);
  state.git = newOperationGitState(plan);
  state.git.verificationChecks = [{
    id: "candidate-required",
    purpose: "Reject this deliberately failing test candidate",
    command: failingCheck,
    requirement: "required",
    cwd: ".",
    timeoutMs: 30_000,
  }];
  ensureIntegrationWorktree(plan, state.git);
  const executor = new AgentWorkUnitExecutor({
    baseConfig: { workspace: root, endpoint: resource.endpoint, model: resource.model, authoritativeVerifierCommand: failingCheck } as HarnessConfig,
    createAgent: (config) => {
      childConfig = config;
      return fakeAgent(completedTurn("VERIFICATION_DEFERRED_TO_OPERATION"), config, () => {
        if (config.operationVerificationOwned && config.workspace) {
          fs.writeFileSync(path.join(config.workspace, "README.md"), "unverified requested change\n");
        }
      }) as any;
    },
  });
  const runner = new OperationRunner(state, {
    executor: {
      integrationPolicy: () => ({ verificationCommands: [failingCheck] }),
      run: async (workUnit, selectedResource, ctx) => {
        if (workUnit.role?.startsWith("quality_")) reviewerDispatches++;
        return executor.run(workUnit, selectedResource, ctx);
      },
    },
    persist: () => {},
    workspace: root,
  });

  const result = await runner.run();

  assert.equal(childConfig?.operationVerificationOwned, true);
  assert.equal(result.status, "BLOCKED", "the parent must block after its required typed check fails");
  assert.equal(reviewerDispatches, 0, "reviewers must not run on a candidate that failed the required check");
  assert.equal(result.integrations?.length ?? 0, 0, "a failed required check must prevent integration");
  assert.equal(result.qualityChanges[0]?.checkRuns.at(-1)?.outcome, "FAILED", JSON.stringify(result.qualityChanges));
});

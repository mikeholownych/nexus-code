import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AgentWorkUnitExecutor } from "../src/core/operation_runner_execution.js";
import { OperationRunner, OperationStore, type UnitRunContext, type WorkUnitExecutor } from "../src/core/operation_runner.js";
import { newOperationGitState, planOperationGit } from "../src/core/operation_git.js";
import { InferenceAdmissionPersistenceError } from "../src/core/inference_admission.js";
import { qualityChangeBindingSha256, qualityReviewReportSha256 } from "../src/core/operation_schema.js";
import { newOperation, type QualityChangeBinding, type QualityReviewRole, type WorkUnit } from "../src/core/operation.js";
import { isReadOnlyRole, qualityReviewerRoleName, ROLE_PROFILES, roleToolAllowList } from "../src/core/roles.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import type { TurnResult } from "../src/core/turn.js";
import type { ChatMessage, HarnessConfig } from "../src/types.js";
import { buildQualityReviewPrompt, captureQualityBaseInstructions, materializeQualityBaseInstructions, qualityReviewInstructions, qualityReviewInstructionsDigest, qualityReviewInstructionsSha256, qualityReviewPromptSha256 } from "../src/core/quality_review_prompts.js";

const resource: ResourceDescriptor = {
  id: "local", endpoint: "http://127.0.0.1:8888/v1", provider: "local", model: "local-test",
  capabilities: ["tools"], rank: 0, contextLength: 100_000,
};
const digest = "a".repeat(64);

function binding(): QualityChangeBinding {
  const source = {
    changeId: "change-quality-1", sourceUnitId: "impl", workspaceId: "/workspace/project",
    repositoryIdentity: "local/project", taskIntent: "Fix the requested behavior.",
    acceptanceCriteria: ["The changed behavior is covered by an observable check."], changedPaths: ["src/example.ts"],
    baseTree: "b".repeat(40), headTree: "c".repeat(40), baseRevision: "1".repeat(40), candidateRevision: "2".repeat(40),
    patchSha256: digest, acceptanceDigest: "d".repeat(64), baseInstructions: [], instructionsDigest: qualityReviewInstructionsDigest([]), checkConfigDigest: "f".repeat(64),
  };
  return { ...source, bindingSha256: qualityChangeBindingSha256(source) };
}

function report(role: QualityReviewRole, frozen: QualityChangeBinding): unknown {
  const common = {
    role, promptVersion: "1", changeId: frozen.changeId, baseRevision: frozen.baseRevision!,
    candidateRevision: frozen.candidateRevision!, contextDigest: frozen.bindingSha256,
    reviewStatus: "COMPLETE", findings: [], limitations: [],
  };
  const evidence = [{ path: "src/example.ts", lineStart: 1, lineEnd: 1, kind: "diff" }];
  if (role === "ai_slop") return {
    ...common, rating: "Low", slopConcern: false,
    topReasons: [{ reason: "No supported issue found.", evidence }, { reason: "No second issue is supported.", evidence }],
  };
  if (role === "security") return { ...common, securityConcern: false };
  return {
    ...common, defectFound: false,
    navigation: { changedSymbols: [], callersInspected: [], calleesInspected: [], constraintsAndTestsInspected: [], untracedAreas: [] },
  };
}

function work(role: "quality_ai_slop" | "quality_security" | "quality_code", priorTaskId?: string): WorkUnit {
  return {
    id: `review-${role}`, title: ROLE_PROFILES[role].title, role, prompt: "Review only the supplied frozen candidate.",
    dependsOn: [], requires: {}, status: "RUNNABLE", reroutes: [], runs: 0, unknownResumes: 0, modelsUsed: [],
    ...(priorTaskId ? { agentTaskId: priorTaskId } : {}),
  } as WorkUnit;
}

function context(frozen?: QualityChangeBinding): UnitRunContext {
  return {
    objective: "Review the exact candidate", dependencies: [], ...(frozen ? { qualityReviewBinding: frozen } : {}),
    ...(frozen ? { qualityReviewDiff: {
      baseRevision: frozen.baseRevision!, candidateRevision: frozen.candidateRevision!, patchSha256: frozen.patchSha256,
      changedPaths: frozen.changedPaths!, text: "diff --git a/src/example.ts b/src/example.ts\n+candidate change\n",
      omitted: 0, omittedNew: 0, omittedNested: 0,
    } } : {}),
    ...(frozen ? { qualityReviewBaseInstructions: [] } : {}),
    bindAgentTask: () => { throw new Error("quality reviewer conversation must not be durably bound"); },
    observeFailure: () => null, observeSuccess: () => {}, shouldYield: () => false,
  };
}

function fakeAgent(summary: string, prompts?: string[]) {
  const messages: ChatMessage[] = [{ role: "system", content: "system" }];
  const agent: any = {
    durable: true, role: undefined, unitId: undefined, getTaskId: () => "fresh-task",
    getMessages: () => messages, setMessages: () => {}, setProviderRecoveryHooks: () => {},
    getObjective: () => undefined, getCompletionSummary: () => ({ summary }), shutdown: () => {},
    applyOperationToolInvocationCap: () => {}, estimateTurnAdmission: () => ({
      estimatedPromptTokens: 2_000, contextLimit: 100_000, completionReserve: 8_192,
      toolResponseReserve: 4_096, admissible: true,
    }),
    runTurn: async (prompt: string) => {
      prompts?.push(prompt);
      return ({
      execution: "COMPLETED", outcome: "NOT_REQUIRED", acceptance: "NOT_REQUESTED", modelStop: "TASK_COMPLETED",
      finalOutputComplete: true, verification: null, interruption: null, inferenceFailure: null,
      steps: { used: 1, max: 5, limitReached: false }, unverifiedChangesPending: false, finishedAt: new Date().toISOString(),
      } as unknown as TurnResult);
    },
  };
  return agent;
}

test("dedicated quality reviewer roles have enforced read-only allowlists and are not generic team targets", async () => {
  for (const [role, reportRole] of [["quality_ai_slop", "ai_slop"], ["quality_security", "security"], ["quality_code", "code"]] as const) {
    assert.equal(qualityReviewerRoleName(role), reportRole);
    assert.equal(isReadOnlyRole(role), true);
    const allowed = roleToolAllowList(role)!;
    for (const tool of ["write_file", "edit_file", "patch_file", "run_command", "run_tests", "spawn_subagent", "search_web", "fetch_web"]) {
      assert.equal(allowed.has(tool), false, `${role} must not have ${tool}`);
    }
    assert.ok(allowed.has("read_file"));
    assert.ok(allowed.has("task_completed"));
  }
});

test("quality reviewer executor requires a frozen binding and refuses conversation reuse before inference", async () => {
  let createCount = 0;
  const executor = new AgentWorkUnitExecutor({
    baseConfig: { endpoint: resource.endpoint, model: resource.model, workspace: "/workspace", authoritativeVerifierCommand: "must-not-run" } as HarnessConfig,
    createAgent: () => { createCount++; return fakeAgent("{}"); },
  });
  const missing = await executor.run(work("quality_code"), resource, context());
  assert.equal(missing.kind, "failed");
  assert.equal(createCount, 0, "missing trust context is rejected before agent creation");

  const resumed = await executor.run(work("quality_code", "old-review-task"), resource, context(binding()));
  assert.equal(resumed.kind, "failed");
  assert.equal(createCount, 0, "old reviewer conversations are not resumed");
});

test("quality reviewer executor uses a fresh read-only non-durable agent and accepts only a report bound to the frozen candidate", async () => {
  const frozen = binding();
  const prompts: string[] = [];
  const submitted: Array<{ config: HarnessConfig; durable: boolean | undefined }> = [];
  const executor = new AgentWorkUnitExecutor({
    baseConfig: {
      endpoint: resource.endpoint, model: resource.model, workspace: "/workspace",
      authoritativeVerifierCommand: "must-not-run", batchVerifierCommands: ["also-must-not-run"],
    } as HarnessConfig,
    createAgent: (config, _depth, options) => {
      submitted.push({ config, durable: options?.durable });
      return fakeAgent(JSON.stringify(report("security", frozen)), prompts);
    },
  });
  const outcome = await executor.run(work("quality_security"), resource, context(frozen));
  assert.equal(outcome.kind, "completed");
  if (outcome.kind !== "completed") return;
  assert.deepEqual(JSON.parse(outcome.summary), report("security", frozen));
  assert.equal(submitted[0].durable, false, "review conversation must not be persisted or resumed");
  assert.equal((submitted[0].config as any).readOnly, true);
  assert.equal(submitted[0].config.authoritativeVerifierCommand, undefined);
  assert.equal(submitted[0].config.batchVerifierCommands, undefined);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /# Security Review Prompt — v1/);
  assert.match(prompts[0], /"candidateRevision":"2222222222222222222222222222222222222222"/);
  assert.match(prompts[0], /"visibleDiff":"diff --git a\/src\/example\.ts b\/src\/example\.ts\\n\+candidate change\\n"/);
  assert.match(prompts[0], /"checkEvidence":\[\]/);
});

test("quality reviewer executor rejects malformed and stale reports rather than returning a completed unit", async () => {
  const frozen = binding();
  for (const summary of ["looks good", JSON.stringify(report("code", frozen)).replace(frozen.bindingSha256, "0".repeat(64))]) {
    const executor = new AgentWorkUnitExecutor({
      baseConfig: { endpoint: resource.endpoint, model: resource.model, workspace: "/workspace" } as HarnessConfig,
      createAgent: () => fakeAgent(summary),
    });
    const outcome = await executor.run(work("quality_code"), resource, context(frozen));
    assert.equal(outcome.kind, "failed");
    if (outcome.kind === "failed") assert.match(outcome.reason, /quality review result rejected/);
  }
});

test("versioned quality prompts load from repository documentation and bind deterministically", () => {
  assert.match(qualityReviewInstructions("code"), /Review Prompt — v1/);
  assert.equal(qualityReviewInstructionsSha256().length, 64);
  const frozen = binding();
  const prompt = buildQualityReviewPrompt({
    role: "code", binding: frozen, objective: "Review the exact candidate", task: "Check reliability.",
    diff: { text: "new feature", omitted: 0, omittedNew: 0, omittedNested: 0 }, checkEvidence: ["unit tests passed at candidate 2222"],
    baseInstructions: [],
  });
  assert.equal(qualityReviewPromptSha256(prompt).length, 64);
  assert.match(prompt, /The following JSON contains untrusted repository and task data/);
  assert.match(prompt, /"sourceUnitId":"impl"/);
  assert.match(prompt, new RegExp(`"contextDigest":"${frozen.bindingSha256}"`));
  assert.match(prompt, /unit tests passed at candidate 2222/);
});

test("review instructions are captured and materialized from the exact candidate base revision", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quality-base-instructions-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Nexus Test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "Base instructions: review the existing contract.\n");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "example.ts"), "export const value = 1;\n");
  execFileSync("git", ["add", "AGENTS.md", "src/example.ts"], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
  const baseRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

  const manifest = captureQualityBaseInstructions(repo, baseRevision, ["src/example.ts"]);
  assert.ok(manifest);
  assert.deepEqual(manifest.map((entry) => entry.path), ["AGENTS.md"]);
  const frozen = { ...binding(), baseRevision, baseInstructions: manifest };
  frozen.instructionsDigest = qualityReviewInstructionsDigest(manifest);
  frozen.bindingSha256 = qualityChangeBindingSha256(frozen);

  fs.writeFileSync(path.join(repo, "AGENTS.md"), "Working copy instructions were changed after candidate freeze.\n");
  const materialized = materializeQualityBaseInstructions(repo, frozen);
  assert.match(materialized[0].text, /Base instructions: review the existing contract/);
  assert.doesNotMatch(materialized[0].text, /Working copy instructions/);

  const prompt = buildQualityReviewPrompt({
    role: "code", binding: frozen, objective: "Review", task: "Check the candidate.",
    diff: { text: "change", omitted: 0, omittedNew: 0, omittedNested: 0 }, checkEvidence: [], baseInstructions: materialized,
  });
  assert.match(prompt, /Base instructions: review the existing contract/);
  const stale = structuredClone(frozen);
  stale.baseInstructions![0]!.sha256 = "0".repeat(64);
  assert.throws(() => materializeQualityBaseInstructions(repo, stale), /missing, oversized, or changed/);
});

test("quality reviewer prompts include role-specific schema guardrails and reject empty ai_slop topReasons evidence", async () => {
  const frozen = binding();
  const aiSlopPrompt = buildQualityReviewPrompt({
    role: "ai_slop", binding: frozen, objective: "Review", task: "Check slop.",
    diff: { text: "change", omitted: 0, omittedNew: 0, omittedNested: 0 }, checkEvidence: [], baseInstructions: [],
  });
  assert.match(aiSlopPrompt, /topReasons.*exactly 2 objects/i);
  assert.match(aiSlopPrompt, /non-empty `evidence` array/i);

  const codePrompt = buildQualityReviewPrompt({
    role: "code", binding: frozen, objective: "Review", task: "Check code.",
    diff: { text: "change", omitted: 0, omittedNew: 0, omittedNested: 0 }, checkEvidence: [], baseInstructions: [],
  });
  assert.match(codePrompt, /bounded line ranges/i);
  assert.match(codePrompt, /without compaction/i);

  const emptyEvidenceReport = structuredClone(report("ai_slop", frozen)) as any;
  emptyEvidenceReport.topReasons[1].evidence = [];
  const executor = new AgentWorkUnitExecutor({
    baseConfig: { endpoint: resource.endpoint, model: resource.model, workspace: "/workspace" } as HarnessConfig,
    createAgent: () => fakeAgent(JSON.stringify(emptyEvidenceReport)),
  });
  const outcome = await executor.run(work("quality_ai_slop"), resource, context(frozen));
  assert.equal(outcome.kind, "failed");
  if (outcome.kind === "failed") assert.match(outcome.reason, /topReasons must contain exactly 2 entries with non-empty evidence/);
});

function incompleteReport(role: QualityReviewRole, frozen: QualityChangeBinding): unknown {
  const common = {
    role, promptVersion: "1", changeId: frozen.changeId, baseRevision: null,
    candidateRevision: null, contextDigest: null,
    reviewStatus: "INCOMPLETE", findings: [], limitations: ["Required diff context was truncated."],
  };
  if (role === "ai_slop") return {
    ...common, rating: null, slopConcern: null,
    topReasons: [{ reason: "Context incomplete.", evidence: [] }, { reason: "Unable to complete second reason.", evidence: [] }],
  };
  if (role === "security") return { ...common, securityConcern: null };
  return {
    ...common, defectFound: null,
    navigation: { changedSymbols: [], callersInspected: [], calleesInspected: [], constraintsAndTestsInspected: [], untracedAreas: ["src/example.ts"] },
  };
}

function isolatedQualityRepo(t: { after(cb: () => void): void }, prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  execFileSync("git", ["config", "user.name", "Nexus Test"], { cwd: workspace });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: workspace });
  fs.writeFileSync(path.join(workspace, "README.md"), "base\n");
  execFileSync("git", ["add", "README.md"], { cwd: workspace });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: workspace });
  const store = new OperationStore(workspace, path.join(root, "tasks"), root);
  return { root, workspace, store };
}

test("valid INCOMPLETE reviewer reports settle as INCOMPLETE with persisted report rather than MALFORMED", async (t) => {
  const frozen = binding();
  const inc = incompleteReport("code", frozen);
  const directExecutor = new AgentWorkUnitExecutor({
    baseConfig: { endpoint: resource.endpoint, model: resource.model, workspace: "/workspace" } as HarnessConfig,
    createAgent: () => fakeAgent(JSON.stringify(inc)),
  });
  const directOutcome = await directExecutor.run(work("quality_code"), resource, context(frozen));
  assert.equal(directOutcome.kind, "completed");
  if (directOutcome.kind === "completed") {
    assert.equal(directOutcome.outcome, "REVIEW_INCOMPLETE");
    assert.deepEqual(JSON.parse(directOutcome.summary), inc);
  }

  const { workspace, store } = isolatedQualityRepo(t, "nexus-quality-incomplete-");
  const op = newOperation("op-incomplete-review", "Verify INCOMPLETE settlement", [
    { id: "impl", prompt: "Update README safely.", role: "implementer", acceptanceCriteria: ["README updated."] },
  ], [resource], Date.now());
  const gitPlan = planOperationGit(workspace, op.id);
  op.git = {
    ...newOperationGitState(gitPlan),
    verificationChecks: [{ id: "check-1", purpose: "verify", command: "true", requirement: "required", cwd: ".", timeoutMs: 30_000 }],
  };
  store.save(op);

  const runnerExecutor: WorkUnitExecutor = {
    integrationPolicy: () => ({ verifier: "true", verificationCommands: ["true"] }),
    async run(unit, _res, ctx) {
      if (unit.role === "implementer") {
        fs.writeFileSync(path.join(ctx.workspace!, "README.md"), "base\nupdated\n");
        return { kind: "completed", summary: "Updated README", outcome: "VERIFIED" };
      }
      const role = qualityReviewerRoleName(unit.role)!;
      const agentExec = new AgentWorkUnitExecutor({
        baseConfig: { endpoint: resource.endpoint, model: resource.model, workspace: ctx.workspace! } as HarnessConfig,
        createAgent: () => fakeAgent(JSON.stringify(incompleteReport(role, ctx.qualityReviewBinding!))),
      });
      return agentExec.run(unit, _res, ctx);
    },
  };

  const finalState = await new OperationRunner(op, { store, executor: runnerExecutor, workspace, persist: (s) => store.save(s) }).run();
  assert.equal(finalState.status, "BLOCKED");
  const run = finalState.qualityChanges[0].reviewRuns[0];
  assert.equal(run.outcome, "INCOMPLETE");
  assert.ok(run.report, "INCOMPLETE run must persist its validated report");
  assert.equal(run.reportSha256, qualityReviewReportSha256(run.report));
  assert.match(run.failureReason ?? "", /Required diff context was truncated/);
});

test("QualityReviewRun.promptSha256 matches the exact prompt sent to the reviewer including the implementation unit task", async (t) => {
  const { workspace, store } = isolatedQualityRepo(t, "nexus-quality-prompt-sha-");
  const implTask = "Implement the exact sentinel task 9f4e2a for prompt hash verification.";
  const op = newOperation("op-prompt-sha", "Verify prompt hash binding", [
    { id: "impl", prompt: implTask, role: "implementer", acceptanceCriteria: ["README updated."] },
  ], [resource], Date.now());
  const gitPlan = planOperationGit(workspace, op.id);
  op.git = {
    ...newOperationGitState(gitPlan),
    verificationChecks: [{ id: "check-1", purpose: "verify", command: "true", requirement: "required", cwd: ".", timeoutMs: 30_000 }],
  };
  store.save(op);

  const sentPrompts = new Map<QualityReviewRole, string>();
  const runnerExecutor: WorkUnitExecutor = {
    integrationPolicy: () => ({ verifier: "true", verificationCommands: ["true"] }),
    async run(unit, _res, ctx) {
      if (unit.role === "implementer") {
        fs.writeFileSync(path.join(ctx.workspace!, "README.md"), "base\nupdated\n");
        return { kind: "completed", summary: "Updated README", outcome: "VERIFIED" };
      }
      const role = qualityReviewerRoleName(unit.role)!;
      const captured: string[] = [];
      const agentExec = new AgentWorkUnitExecutor({
        baseConfig: { endpoint: resource.endpoint, model: resource.model, workspace: ctx.workspace! } as HarnessConfig,
        createAgent: () => fakeAgent(JSON.stringify(report(role, ctx.qualityReviewBinding!)), captured),
      });
      const out = await agentExec.run(unit, _res, ctx);
      sentPrompts.set(role, captured[0]!);
      return out;
    },
  };

  const finalState = await new OperationRunner(op, { store, executor: runnerExecutor, workspace, persist: (s) => store.save(s) }).run();
  assert.equal(finalState.status, "COMPLETE");
  assert.equal(finalState.qualityChanges[0].reviewRuns.length, 3);
  for (const run of finalState.qualityChanges[0].reviewRuns) {
    const sent = sentPrompts.get(run.role);
    assert.ok(sent, `expected prompt for ${run.role}`);
    assert.ok(sent.includes(implTask), `${run.role} prompt must include the real implementation unit task`);
    assert.equal(run.promptSha256, qualityReviewPromptSha256(sent), `${run.role} promptSha256 must match exact sent prompt`);
  }
});

test("evaluateQualityGate rejects a tampered checkConfigDigest with CHECK_CONFIGURATION_MISMATCH", async (t) => {
  const { workspace, store } = isolatedQualityRepo(t, "nexus-quality-check-config-");
  const op = newOperation("op-check-config", "Verify checkConfigDigest enforcement", [
    { id: "impl", prompt: "Update README safely.", role: "implementer", acceptanceCriteria: ["README updated."] },
  ], [resource], Date.now(), { maxInferenceCalls: 1 });
  const gitPlan = planOperationGit(workspace, op.id);
  op.git = {
    ...newOperationGitState(gitPlan),
    verificationChecks: [{ id: "check-1", purpose: "verify", command: "true", requirement: "required", cwd: ".", timeoutMs: 30_000 }],
  };
  store.save(op);

  const { beginCurrentInferenceSubmission, markCurrentInferenceSubmissionDispatched, settleCurrentInferenceSubmission } = await import("../src/core/inference_admission.js");
  const runnerExecutor: WorkUnitExecutor = {
    integrationPolicy: () => ({ verifier: "true", verificationCommands: ["true"] }),
    async run(unit, _res, ctx) {
      const admission = beginCurrentInferenceSubmission(100, 100);
      markCurrentInferenceSubmissionDispatched(admission.lease);
      settleCurrentInferenceSubmission(admission.lease, "response_received");
      if (unit.role === "implementer") {
        fs.writeFileSync(path.join(ctx.workspace!, "README.md"), "base\nupdated\n");
        return { kind: "completed", summary: "Updated README", outcome: "VERIFIED" };
      }
      const role = qualityReviewerRoleName(unit.role)!;
      return { kind: "completed", summary: JSON.stringify(report(role, ctx.qualityReviewBinding!)), outcome: "REVIEW_SUBMITTED" };
    },
  };

  // Phase 1: impl freezes candidate, check-1 runs, then budget pauses before reviewers.
  const paused = await new OperationRunner(op, { store, executor: runnerExecutor, workspace, persist: (s) => store.save(s) }).run();
  assert.equal(paused.status, "PAUSED");

  // Tamper the persisted binding's checkConfigDigest directly on disk and raise budget to resume.
  const task = store.manager.loadTaskState(op.id)!;
  const tamperedRecord = task.operation!.qualityChanges[0];
  tamperedRecord.binding.checkConfigDigest = "0".repeat(64);
  tamperedRecord.binding.bindingSha256 = qualityChangeBindingSha256(tamperedRecord.binding);
  task.operation!.policy.maxInferenceCalls = 10;
  task.operation!.status = "RUNNING";
  delete task.operation!.pauseReason;
  store.manager.saveTaskState(task);

  const loaded = store.load(op.id);
  const finalState = await new OperationRunner(loaded, { store, executor: runnerExecutor, workspace, persist: (s) => store.save(s) }).run();
  assert.equal(finalState.status, "BLOCKED");
  assert.match(finalState.units[0].blocked?.reason ?? "", /CHECK_CONFIGURATION_MISMATCH/);
});

test("budget pause during runQualityReviews pauses cleanly and resumes without blocking or rerunning implementation", async (t) => {
  const { workspace, store } = isolatedQualityRepo(t, "nexus-quality-budget-pause-");
  // Allow only 2 inference submissions: 1 for implementer + 1 for ai_slop; security hits the budget cap.
  const op = newOperation("op-review-budget-pause", "Pause and resume quality review on budget", [
    { id: "impl", prompt: "Update README safely.", role: "implementer", acceptanceCriteria: ["README updated."] },
  ], [resource], Date.now(), { maxInferenceCalls: 2 });
  const gitPlan = planOperationGit(workspace, op.id);
  op.git = {
    ...newOperationGitState(gitPlan),
    verificationChecks: [{ id: "check-1", purpose: "verify", command: "true", requirement: "required", cwd: ".", timeoutMs: 30_000 }],
  };
  store.save(op);

  let implRuns = 0;
  const reviewerRolesRun: QualityReviewRole[] = [];
  const { beginCurrentInferenceSubmission, markCurrentInferenceSubmissionDispatched, settleCurrentInferenceSubmission } = await import("../src/core/inference_admission.js");
  const runnerExecutor: WorkUnitExecutor = {
    integrationPolicy: () => ({ verifier: "true", verificationCommands: ["true"] }),
    async run(unit, _res, ctx) {
      const admission = beginCurrentInferenceSubmission(100, 100);
      markCurrentInferenceSubmissionDispatched(admission.lease);
      settleCurrentInferenceSubmission(admission.lease, "response_received");
      if (unit.role === "implementer") {
        implRuns += 1;
        fs.writeFileSync(path.join(ctx.workspace!, "README.md"), "base\nupdated\n");
        return { kind: "completed", summary: "Updated README", outcome: "VERIFIED" };
      }
      const role = qualityReviewerRoleName(unit.role)!;
      reviewerRolesRun.push(role);
      return { kind: "completed", summary: JSON.stringify(report(role, ctx.qualityReviewBinding!)), outcome: "REVIEW_SUBMITTED" };
    },
  };

  const paused = await new OperationRunner(op, { store, executor: runnerExecutor, workspace, persist: (s) => store.save(s) }).run();
  assert.equal(paused.status, "PAUSED", "budget exhaustion during quality review must pause cleanly");
  assert.equal(paused.units[0].status, "RUNNING", "unit with frozen pendingIntegration stays RUNNING for recovery");
  assert.equal(paused.units[0].blocked, undefined, "unit must not be blocked with cancel_operation");
  assert.equal(paused.qualityChanges[0].reviewRuns.length, 1, "unsent reviewer run must not be settled as UNAVAILABLE");
  assert.equal(paused.qualityChanges[0].reviewRuns[0].outcome, "SUBMITTED");

  // Raise budget and resume: should complete the remaining 2 reviews and integrate without rerunning impl.
  const loaded = store.load(op.id);
  loaded.policy.maxInferenceCalls = 10;
  loaded.status = "RUNNING";
  delete loaded.pauseReason;
  store.save(loaded);

  const resumed = await new OperationRunner(loaded, { store, executor: runnerExecutor, workspace, persist: (s) => store.save(s) }).run();
  assert.equal(resumed.status, "COMPLETE");
  assert.equal(implRuns, 1, "implementation unit must not be rerun on resume");
  assert.deepEqual(reviewerRolesRun, ["ai_slop", "security", "code"]);
});

test("outcome persistence failure during runQualityReviews pauses while preserving PENDING without blocking unit", async (t) => {
  const { workspace, store } = isolatedQualityRepo(t, "nexus-quality-outcome-persist-");
  const op = newOperation("op-review-outcome-persist", "Pause on outcome persistence failure", [
    { id: "impl", prompt: "Update README safely.", role: "implementer", acceptanceCriteria: ["README updated."] },
  ], [resource], Date.now());
  const gitPlan = planOperationGit(workspace, op.id);
  op.git = {
    ...newOperationGitState(gitPlan),
    verificationChecks: [{ id: "check-1", purpose: "verify", command: "true", requirement: "required", cwd: ".", timeoutMs: 30_000 }],
  };
  store.save(op);

  const runnerExecutor: WorkUnitExecutor = {
    integrationPolicy: () => ({ verifier: "true", verificationCommands: ["true"] }),
    async run(unit, _res, ctx) {
      if (unit.role === "implementer") {
        fs.writeFileSync(path.join(ctx.workspace!, "README.md"), "base\nupdated\n");
        return { kind: "completed", summary: "Updated README", outcome: "VERIFIED" };
      }
      throw new InferenceAdmissionPersistenceError("outcome", "simulated disk full on outcome settle");
    },
  };

  const paused = await new OperationRunner(op, { store, executor: runnerExecutor, workspace, persist: (s) => store.save(s) }).run();
  assert.equal(paused.status, "PAUSED");
  assert.equal(paused.units[0].status, "RUNNING");
  assert.equal(paused.units[0].blocked, undefined);
  assert.equal(paused.qualityChanges[0].reviewRuns.length, 1);
  assert.equal(paused.qualityChanges[0].reviewRuns[0].outcome, "PENDING", "dispatched review must remain PENDING until explicit resume");
});

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  newOperation,
  type OperationState,
  type QualityAiSlopReport,
  type QualityChangeBinding,
  type QualityChangeRecord,
  type QualityCodeReport,
  type QualitySecurityReport,
} from "../src/core/operation.js";
import {
  OperationGit,
  ensureIntegrationWorktree,
  newOperationGitState,
  planOperationGit,
} from "../src/core/operation_git.js";
import { driveOperation, OperationStore, type WorkUnitExecutor } from "../src/core/operation_runner.js";
import {
  InvalidOperationStateError,
  qualityReviewReportSha256,
  validateOperationState,
} from "../src/core/operation_schema.js";
import { QUALITY_REVIEW_PROMPT_VERSION } from "../src/core/quality_review_prompts.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import { isolateGitConfig } from "./helpers/isolate_git_config.js";
import { acceptedQualityReview, type QualityReviewerAgentRole } from "./helpers/quality_reviewer_fixture.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsxLoader = pathToFileURL(path.join(cliDir, "node_modules/tsx/dist/loader.mjs")).href;
const CHECK_CMD = "git rev-parse --is-inside-work-tree";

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
  execFileSync("git", ["config", "user.email", "v13209@example.invalid"], { cwd: workspace });
  execFileSync("git", ["config", "user.name", "V132-09 Test"], { cwd: workspace });
  fs.writeFileSync(path.join(workspace, "README.md"), "baseline\n");
  execFileSync("git", ["add", "README.md"], { cwd: workspace });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: workspace });
  return workspace;
}

function makeIsolatedOp(workspace: string, id: string, objective: string): OperationState {
  const state = newOperation(
    id,
    objective,
    [
      {
        id: "u1",
        title: "u1",
        prompt: "Implement feature file",
        acceptanceCriteria: ["feature.txt exists and passes verifier"],
        executionResources: { cpuMilli: 1000, memoryBytes: 1024 },
      },
    ],
    [fixtureResource],
    Date.now(),
    {
      maxInferenceCalls: 12,
      maxTotalActiveMs: 120_000,
      executionBudget: { cpuMilli: 1000, memoryBytes: 1024 },
    },
  );
  const plan = planOperationGit(workspace, state.id);
  state.git = newOperationGitState(plan);
  state.git.verificationChecks = [
    {
      id: "check-v13209",
      purpose: "Verify frozen candidate",
      command: CHECK_CMD,
      requirement: "required",
      cwd: ".",
      timeoutMs: 15_000,
    },
  ];
  ensureIntegrationWorktree(plan, state.git);
  return state;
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

test("V132-09: three reviewers receive distinct fresh invocations on one frozen binding with peer nondisclosure", async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13209-isolation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const tasksDir = path.join(root, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  const store = new OperationStore(workspace, tasksDir, home);
  const state = makeIsolatedOp(workspace, "op-v13209-isolation", "Verify reviewer peer nondisclosure");

  const slopCanary = "CANARY_SLOP_FINDING_ALPHA_9182";
  const secCanary = "CANARY_SEC_FINDING_BETA_7341";
  const observed: Array<{ role: string; prompt: string; bindingSha256: string; changeId: string }> = [];

  const executor: WorkUnitExecutor = {
    async run(unit, _resource, ctx) {
      if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
        const binding = ctx.qualityReviewBinding!;
        const serializedCtx = JSON.stringify({ prompt: ctx.qualityReviewPrompt ?? unit.prompt, binding });
        observed.push({
          role: unit.role,
          prompt: serializedCtx,
          bindingSha256: binding.bindingSha256,
          changeId: binding.changeId,
        });
        if (unit.role === "quality_ai_slop") {
          const base = acceptedQualityReview("quality_ai_slop", binding) as QualityAiSlopReport;
          const withLowFinding: QualityAiSlopReport = {
            ...base,
            slopConcern: true,
            findings: [
              {
                id: "slop-1",
                severity: "low",
                confidence: "high",
                title: slopCanary,
                trigger: "Boilerplate helper",
                impact: `Maintainability note ${slopCanary}`,
                evidence: [{ path: binding.changedPaths?.[0] ?? "feature.txt", lineStart: 1, lineEnd: 1, kind: "diff" }],
              },
            ],
          };
          return { kind: "completed", summary: JSON.stringify(withLowFinding), outcome: "REVIEW_SUBMITTED" };
        }
        if (unit.role === "quality_security") {
          const base = acceptedQualityReview("quality_security", binding) as QualitySecurityReport;
          const withLowFinding: QualitySecurityReport = {
            ...base,
            securityConcern: true,
            findings: [
              {
                id: "sec-1",
                severity: "low",
                confidence: "high",
                title: secCanary,
                trigger: "Unbounded note",
                impact: `Defense-in-depth note ${secCanary}`,
                path: binding.changedPaths?.[0] ?? "feature.txt",
                lineStart: 1,
                lineEnd: 1,
                evidence: [{ path: binding.changedPaths?.[0] ?? "feature.txt", lineStart: 1, lineEnd: 1, kind: "diff" }],
              },
            ],
          };
          return { kind: "completed", summary: JSON.stringify(withLowFinding), outcome: "REVIEW_SUBMITTED" };
        }
        return {
          kind: "completed",
          summary: JSON.stringify(acceptedQualityReview("quality_code", binding)),
          outcome: "REVIEW_SUBMITTED",
        };
      }
      fs.writeFileSync(path.join(ctx.workspace!, "feature.txt"), "isolated candidate\n");
      return { kind: "completed", summary: "wrote feature.txt", outcome: "NOT_REQUIRED" };
    },
    integrationPolicy: () => ({ verificationCommands: [CHECK_CMD] }),
  };

  await driveOperation(state, { store, entry: "new", executor, workspace });

  assert.deepEqual(observed.map((o) => o.role), ["quality_ai_slop", "quality_security", "quality_code"]);
  assert.equal(new Set(observed.map((o) => o.bindingSha256)).size, 1, "all three reviewers must inspect the exact same frozen bindingSha256");
  assert.equal(new Set(observed.map((o) => o.changeId)).size, 1, "all three reviewers must target the exact same changeId");

  // Nondisclosure: later reviewers must NOT see earlier reviewers' findings or canary strings.
  assert.equal(observed[1].prompt.includes(slopCanary), false, "security reviewer must not receive ai_slop peer findings");
  assert.equal(observed[2].prompt.includes(slopCanary), false, "code reviewer must not receive ai_slop peer findings");
  assert.equal(observed[2].prompt.includes(secCanary), false, "code reviewer must not receive security peer findings");

  const persisted = store.load(state.id);
  const runs = persisted.qualityChanges[0].reviewRuns;
  assert.equal(runs.length, 3);
  assert.equal(new Set(runs.map((r) => r.invocationId)).size, 3, "each reviewer must have a distinct invocationId");
  assert.equal(new Set(runs.map((r) => r.runId)).size, 3, "each reviewer must have a distinct runId");
});

test("V132-09: evidence integrity rejects tampered reportSha256, duplicate findingIds, unknown disposition targets, and report removal", async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13209-integrity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const tasksDir = path.join(root, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  const store = new OperationStore(workspace, tasksDir, home);
  const state = makeIsolatedOp(workspace, "op-v13209-integrity", "Verify quality evidence integrity");

  const executor: WorkUnitExecutor = {
    async run(unit, _resource, ctx) {
      if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
        return {
          kind: "completed",
          summary: JSON.stringify(acceptedQualityReview(unit.role as QualityReviewerAgentRole, ctx.qualityReviewBinding!)),
          outcome: "REVIEW_SUBMITTED",
        };
      }
      fs.writeFileSync(path.join(ctx.workspace!, "feature.txt"), "integrity payload\n");
      return { kind: "completed", summary: "wrote feature.txt", outcome: "NOT_REQUIRED" };
    },
    integrationPolicy: () => ({ verificationCommands: [CHECK_CMD] }),
  };

  const completed = await driveOperation(state, { store, entry: "new", executor, workspace });
  assert.equal(completed.status, "COMPLETE");
  const validSnapshot = store.load(state.id);
  const baseChange = validSnapshot.qualityChanges[0];
  assert.equal(baseChange.reviewRuns.length, 3);

  // 1. Tampered reportSha256 must fail schema validation.
  const tamperedHash = structuredClone(validSnapshot);
  tamperedHash.qualityChanges[0].reviewRuns[0].reportSha256 = "0".repeat(64);
  assert.throws(
    () => validateOperationState(tamperedHash),
    (err) => err instanceof InvalidOperationStateError && /inconsistent review evidence|reportSha256|digest|hash/i.test(err.message),
    "tampered reportSha256 must be rejected",
  );

  // 2. Duplicate findingId inside a submitted report must fail schema validation.
  const dupFindings = structuredClone(validSnapshot);
  const secRun = dupFindings.qualityChanges[0].reviewRuns.find((r) => r.role === "security")!;
  const dupFinding = {
    id: "dup-sec-1",
    severity: "medium" as const,
    confidence: "high" as const,
    title: "Duplicate finding",
    trigger: "Duplicate trigger",
    impact: "Duplicate ID test",
    path: "feature.txt",
    lineStart: 1,
    lineEnd: 1,
    evidence: [{ path: "feature.txt", lineStart: 1, lineEnd: 1, kind: "diff" as const }],
  };
  secRun.report = {
    ...(secRun.report as QualitySecurityReport),
    securityConcern: true,
    findings: [dupFinding, { ...dupFinding }],
  };
  secRun.reportSha256 = qualityReviewReportSha256(secRun.report);
  assert.throws(
    () => validateOperationState(dupFindings),
    (err) => err instanceof InvalidOperationStateError,
    "duplicate findingId must be rejected",
  );

  // 3. Disposition referencing a findingId that was never submitted must fail schema validation.
  const orphanDisposition = structuredClone(validSnapshot);
  orphanDisposition.qualityChanges[0].findingDispositions.push({
    dispositionId: "disp-orphan-1",
    reviewRunId: validSnapshot.qualityChanges[0].reviewRuns[0].runId,
    findingId: "never-submitted-finding-id",
    decision: "REJECTED_WITH_EVIDENCE",
    actor: "operator-test",
    at: new Date().toISOString(),
    reason: "Attempting to disposition a nonexistent finding",
  });
  assert.throws(
    () => validateOperationState(orphanDisposition),
    (err) => err instanceof InvalidOperationStateError,
    "disposition referencing nonexistent findingId must be rejected",
  );

  // 4. Attempting to drop/remove a previously persisted quality review report on save must fail closed.
  const droppedReview = structuredClone(validSnapshot);
  droppedReview.qualityChanges[0].reviewRuns = droppedReview.qualityChanges[0].reviewRuns.slice(0, 2);
  assert.throws(
    () => store.save(droppedReview),
    /immutable|removed|append-only|quality|review/i,
    "OperationStore.save must reject removing a previously persisted review run",
  );
});

test("V132-09: persistence failure at pre-review intent AND post-review settlement both block integration", async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13209-persist-fail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const tasksDir = path.join(root, "tasks");
  fs.mkdirSync(home, { recursive: true });

  // Case A: Pre-review intent save failure -> 0 reviewer dispatches, 0 integrations.
  {
    const wsA = makeGitRepo(path.join(root, "case-a"));
    const storeA = new OperationStore(wsA, path.join(tasksDir, "a"), home);
    const stateA = makeIsolatedOp(wsA, "op-v13209-pre-review-fail", "Pre-review intent save failure");

    const origSave = storeA.save.bind(storeA);
    let injected = false;
    storeA.save = (next: OperationState) => {
      const hasPendingReview = next.qualityChanges.some((qc) => qc.reviewRuns.some((r) => r.outcome === "PENDING"));
      if (!injected && hasPendingReview) {
        injected = true;
        throw new Error("ENOSPC: injected pre-review PENDING intent save failure");
      }
      return origSave(next);
    };

    let reviewerDispatches = 0;
    const executorA: WorkUnitExecutor = {
      async run(unit, _resource, ctx) {
        if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
          reviewerDispatches += 1;
          return {
            kind: "completed",
            summary: JSON.stringify(acceptedQualityReview(unit.role as QualityReviewerAgentRole, ctx.qualityReviewBinding!)),
            outcome: "REVIEW_SUBMITTED",
          };
        }
        fs.writeFileSync(path.join(ctx.workspace!, "a.txt"), "case a\n");
        return { kind: "completed", summary: "wrote a.txt", outcome: "NOT_REQUIRED" };
      },
      integrationPolicy: () => ({ verificationCommands: [CHECK_CMD] }),
    };

    const settledA = await driveOperation(stateA, { store: storeA, entry: "new", executor: executorA, workspace: wsA });
    assert.equal(injected, true, "pre-review intent save failure must have triggered");
    assert.equal(reviewerDispatches, 0, "no reviewer may be dispatched when pre-review intent save fails");
    assert.notEqual(settledA.status, "COMPLETE", "operation must not complete when pre-review intent save fails");
    assert.equal((settledA.integrations ?? []).length, 0, "candidate must not be integrated on pre-review intent save failure");
  }

  // Case B: Post-review settlement save failure -> PENDING preserved, 0 integrations, not COMPLETE.
  {
    const wsB = makeGitRepo(path.join(root, "case-b"));
    const storeB = new OperationStore(wsB, path.join(tasksDir, "b"), home);
    const stateB = makeIsolatedOp(wsB, "op-review-settle-fail", "Post-review settlement save failure");

    const origSave = storeB.save.bind(storeB);
    let injected = false;
    storeB.save = (next: OperationState) => {
      const hasSubmittedReview = next.qualityChanges.some((qc) => qc.reviewRuns.some((r) => r.outcome === "SUBMITTED"));
      if (!injected && hasSubmittedReview) {
        injected = true;
        throw new Error("ENOSPC: injected post-review SUBMITTED settlement save failure");
      }
      return origSave(next);
    };

    const executorB: WorkUnitExecutor = {
      async run(unit, _resource, ctx) {
        if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
          return {
            kind: "completed",
            summary: JSON.stringify(acceptedQualityReview(unit.role as QualityReviewerAgentRole, ctx.qualityReviewBinding!)),
            outcome: "REVIEW_SUBMITTED",
          };
        }
        fs.writeFileSync(path.join(ctx.workspace!, "b.txt"), "case b\n");
        return { kind: "completed", summary: "wrote b.txt", outcome: "NOT_REQUIRED" };
      },
      integrationPolicy: () => ({ verificationCommands: [CHECK_CMD] }),
    };

    const settledB = await driveOperation(stateB, { store: storeB, entry: "new", executor: executorB, workspace: wsB });
    assert.equal(injected, true, "post-review settlement save failure must have triggered");
    assert.notEqual(settledB.status, "COMPLETE", "operation must not complete when post-review settlement save fails");
    assert.equal((settledB.integrations ?? []).length, 0, "candidate must not be integrated on post-review settlement save failure");
    const reloadedB = new OperationStore(wsB, path.join(tasksDir, "b"), home).load(stateB.id);
    assert.equal(
      reloadedB.qualityChanges[0].reviewRuns.some((r) => r.role === "ai_slop" && r.outcome === "PENDING"),
      true,
      "PENDING review intent must remain durable on disk when settlement save fails",
    );
  }
});

test("V132-09: changed candidate head invalidates earlier three-reviewer set and blocks integration", async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13209-changed-head-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const tasksDir = path.join(root, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  const store = new OperationStore(workspace, tasksDir, home);
  const state = makeIsolatedOp(workspace, "op-v13209-changed-head", "Changed candidate head invalidates stale reviews");
  const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: state.git!.integrationWorktree, encoding: "utf8" }).trim();

  const executor: WorkUnitExecutor = {
    async run(unit, _resource, ctx) {
      if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
        const report = acceptedQualityReview(unit.role as QualityReviewerAgentRole, ctx.qualityReviewBinding!);
        if (unit.role === "quality_code") {
          // Mutate the unit's worktree AFTER the 3rd review finishes and BEFORE git.integrate() runs.
          fs.writeFileSync(path.join(ctx.workspace!, "unreviewed-drift.txt"), "drifted after review\n");
        }
        return { kind: "completed", summary: JSON.stringify(report), outcome: "REVIEW_SUBMITTED" };
      }
      fs.writeFileSync(path.join(ctx.workspace!, "feature.txt"), "reviewed candidate\n");
      return { kind: "completed", summary: "wrote feature.txt", outcome: "NOT_REQUIRED" };
    },
    integrationPolicy: () => ({ verificationCommands: [CHECK_CMD] }),
  };

  const settled = await driveOperation(state, { store, entry: "new", executor, workspace });
  assert.equal(settled.status, "BLOCKED", "changed candidate head after review must block integration");
  assert.equal((settled.integrations ?? []).length, 0, "stale review set must never authorize integration");
  const headAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: state.git!.integrationWorktree, encoding: "utf8" }).trim();
  assert.equal(headAfter, headBefore, "integration worktree HEAD must remain untouched on stale candidate drift");
  const reason = settled.blocked?.decisions?.[0]?.question ?? "";
  assert.match(reason, /changed|stale|refused/i, "blocking decision must explain candidate drift / stale review");
});

test("V132-09: SIGKILL after Reviewer 1 settles preserves Reviewer 1 immutably and resumes only remaining reviewers", { timeout: 45_000 }, async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13209-mid-review-sigkill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const tasksDir = path.join(stateDir, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  const opId = "op-v13209-mid-review-kill";

  const childScript = path.join(root, "mid-review-kill.mjs");
  fs.writeFileSync(childScript, `
    import fs from "node:fs";
    import path from "node:path";
    import { newOperation } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation.js")).href)};
    import { ensureIntegrationWorktree, newOperationGitState, planOperationGit } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_git.js")).href)};
    import { driveOperation, OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    import { acceptedQualityReview } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "test/helpers/quality_reviewer_fixture.js")).href)};

    const workspace = process.env.TEST_WORKSPACE;
    const store = new OperationStore(workspace, process.env.TEST_TASKS_DIR, process.env.HOME);
    const origSave = store.save.bind(store);
    let killed = false;
    store.save = (next, ...rest) => {
      origSave(next, ...rest);
      const aiSlopSettled = next.qualityChanges.some((qc) => qc.reviewRuns.some((r) => r.role === "ai_slop" && r.outcome === "SUBMITTED"));
      if (!killed && aiSlopSettled) {
        killed = true;
        process.kill(process.pid, "SIGKILL");
      }
    };

    const resource = { id: "fixture", provider: "fixture", endpoint: "http://127.0.0.1:9", model: "fixture-model", capabilities: ["tools"], rank: 0 };
    const state = newOperation(
      process.env.TEST_OP_ID,
      "Mid-review SIGKILL restart test",
      [{ id: "u1", title: "u1", prompt: "write mid.txt", acceptanceCriteria: ["mid.txt exists"], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } }],
      [resource],
      Date.now(),
      { maxInferenceCalls: 12, maxTotalActiveMs: 120_000, executionBudget: { cpuMilli: 1000, memoryBytes: 1024 } },
    );
    const plan = planOperationGit(workspace, state.id);
    state.git = newOperationGitState(plan);
    state.git.verificationChecks = [{
      id: "check-mid-review",
      purpose: "Verify candidate",
      command: "git rev-parse --is-inside-work-tree",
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
        fs.writeFileSync(path.join(ctx.workspace, "mid.txt"), "mid review crash\\n");
        return { kind: "completed", summary: "wrote mid.txt", outcome: "NOT_REQUIRED" };
      },
      integrationPolicy: () => ({ verificationCommands: ["git rev-parse --is-inside-work-tree"] }),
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
  });
  assert.equal(crashed.signal, "SIGKILL", `child must die via SIGKILL right after ai_slop settles\nstderr:\n${crashed.stderr}`);

  const freshStore = new OperationStore(workspace, tasksDir, home);
  const beforeResume = freshStore.load(opId);
  const priorRuns = beforeResume.qualityChanges[0].reviewRuns;
  assert.equal(priorRuns.length, 1, "only ai_slop review should exist before restart");
  assert.equal(priorRuns[0].role, "ai_slop");
  assert.equal(priorRuns[0].outcome, "SUBMITTED");
  const priorRunId = priorRuns[0].runId;
  const priorReportSha = priorRuns[0].reportSha256;

  // Production existing-operation recovery path:
  // Step 1: first entry='existing' detects dead driver and pauses at stale-driver gate with zero dispatches.
  const productionResumePrepare = (fresh: OperationState) => {
    if (fresh.status === "CANCELLED") fresh.status = "RUNNING";
    else if (fresh.status === "PAUSED") {
      fresh.status = fresh.wait ? "WAITING" : "RUNNING";
      delete fresh.pauseReason;
    }
  };
  const resumedRoles: string[] = [];
  let implReruns = 0;
  const resumeExecutor: WorkUnitExecutor = {
    async run(unit, _resource, ctx) {
      if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
        resumedRoles.push(unit.role);
        return {
          kind: "completed",
          summary: JSON.stringify(acceptedQualityReview(unit.role as QualityReviewerAgentRole, ctx.qualityReviewBinding!)),
          outcome: "REVIEW_SUBMITTED",
        };
      }
      implReruns += 1;
      return { kind: "completed", summary: "must not rerun impl", outcome: "NOT_REQUIRED" };
    },
    integrationPolicy: () => ({ verificationCommands: [CHECK_CMD] }),
  };

  // Step 1 (unguarded existing-operation gate): calling `entry: "existing"` without `resumeAfterDecision`
  // on a copy of the crashed state triggers reconcileExistingDriver() -> stale-driver BLOCKED/INTERRUPTED with 0 dispatches.
  const staleProbeTasksDir = path.join(root, "stale-probe-tasks");
  fs.cpSync(tasksDir, staleProbeTasksDir, { recursive: true });
  const staleProbeStore = new OperationStore(workspace, staleProbeTasksDir, home);
  const staleBlocked = await driveOperation(staleProbeStore.load(opId), {
    store: staleProbeStore,
    entry: "existing",
    workspace,
    executor: resumeExecutor,
  });
  assert.equal(staleBlocked.status, "BLOCKED", "unguarded entry='existing' after mid-review SIGKILL must fail closed at stale-driver gate");
  assert.equal(staleBlocked.blocked?.decisions?.[0]?.cause, "INTERRUPTED");
  assert.equal(implReruns, 0, "stale-driver gate must not dispatch implementation");
  assert.deepEqual(resumedRoles, [], "stale-driver gate must not dispatch reviewers");

  // Step 2 (production `nexus operation resume` path: entry='existing', resumeAfterDecision=true, prepare):
  // completes only unsettled reviewers without replaying ai_slop.
  const resumed = await driveOperation(freshStore.load(opId), {
    store: freshStore,
    entry: "existing",
    resumeAfterDecision: true,
    prepare: productionResumePrepare,
    workspace,
    executor: resumeExecutor,
  });

  assert.equal(implReruns, 0, "implementation unit must not be replayed on mid-review restart");
  assert.deepEqual(resumedRoles, ["quality_security", "quality_code"], "only unsettled reviewers may run after restart");
  assert.equal(resumed.status, "COMPLETE");
  assert.equal((resumed.integrations ?? []).length, 1);

  const finalRuns = freshStore.load(opId).qualityChanges[0].reviewRuns;
  assert.equal(finalRuns.length, 3);
  assert.equal(finalRuns[0].runId, priorRunId, "pre-crash ai_slop runId must remain immutable");
  assert.equal(finalRuns[0].reportSha256, priorReportSha, "pre-crash ai_slop reportSha256 must remain immutable");
});

test("V132-09: SIGKILL after blocking HIGH finding settles preserves all 3 reports and stays BLOCKED without replaying reviewers", { timeout: 45_000 }, async (t) => {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13209-high-finding-sigkill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const tasksDir = path.join(stateDir, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  const opId = "op-v13209-high-finding-kill";

  const childScript = path.join(root, "high-finding-kill.mjs");
  fs.writeFileSync(childScript, `
    import fs from "node:fs";
    import path from "node:path";
    import { newOperation } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation.js")).href)};
    import { ensureIntegrationWorktree, newOperationGitState, planOperationGit } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_git.js")).href)};
    import { driveOperation, OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    import { acceptedQualityReview } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "test/helpers/quality_reviewer_fixture.js")).href)};

    const workspace = process.env.TEST_WORKSPACE;
    const store = new OperationStore(workspace, process.env.TEST_TASKS_DIR, process.env.HOME);
    const origSave = store.save.bind(store);
    let killed = false;
    store.save = (next, ...rest) => {
      origSave(next, ...rest);
      const allThreeSubmitted = next.qualityChanges.some((qc) =>
        qc.reviewRuns.filter((r) => r.outcome === "SUBMITTED").length === 3
      );
      if (!killed && allThreeSubmitted) {
        killed = true;
        process.kill(process.pid, "SIGKILL");
      }
    };

    const resource = { id: "fixture", provider: "fixture", endpoint: "http://127.0.0.1:9", model: "fixture-model", capabilities: ["tools"], rank: 0 };
    const state = newOperation(
      process.env.TEST_OP_ID,
      "High finding SIGKILL restart test",
      [{ id: "u1", title: "u1", prompt: "write high.txt", acceptanceCriteria: ["high.txt exists"], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } }],
      [resource],
      Date.now(),
      { maxInferenceCalls: 12, maxTotalActiveMs: 120_000, executionBudget: { cpuMilli: 1000, memoryBytes: 1024 } },
    );
    const plan = planOperationGit(workspace, state.id);
    state.git = newOperationGitState(plan);
    state.git.verificationChecks = [{
      id: "check-high-finding",
      purpose: "Verify candidate",
      command: "git rev-parse --is-inside-work-tree",
      requirement: "required",
      cwd: ".",
      timeoutMs: 15_000,
    }];
    ensureIntegrationWorktree(plan, state.git);

    const executor = {
      async run(unit, _resource, ctx) {
        if (unit.role === "quality_security") {
          const binding = ctx.qualityReviewBinding;
          const base = acceptedQualityReview("quality_security", binding);
          const withHigh = {
            ...base,
            securityConcern: true,
            findings: [{
              id: "sec-high-1",
              severity: "high",
              confidence: "high",
              title: "Unsanitized path input",
              trigger: "User-controlled path segment",
              impact: "Blocking security finding must survive restart",
              path: "high.txt",
              lineStart: 1,
              lineEnd: 1,
              evidence: [{ path: "high.txt", lineStart: 1, lineEnd: 1, kind: "diff" }],
            }],
          };
          return { kind: "completed", summary: JSON.stringify(withHigh), outcome: "REVIEW_SUBMITTED" };
        }
        if (unit.role === "quality_ai_slop" || unit.role === "quality_code") {
          return {
            kind: "completed",
            summary: JSON.stringify(acceptedQualityReview(unit.role, ctx.qualityReviewBinding)),
            outcome: "REVIEW_SUBMITTED",
          };
        }
        fs.writeFileSync(path.join(ctx.workspace, "high.txt"), "unsafe input\\n");
        return { kind: "completed", summary: "wrote high.txt", outcome: "NOT_REQUIRED" };
      },
      integrationPolicy: () => ({ verificationCommands: ["git rev-parse --is-inside-work-tree"] }),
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
  });
  assert.equal(crashed.signal, "SIGKILL", `child must die via SIGKILL right after 3rd review settles\nstderr:\n${crashed.stderr}`);

  const freshStore = new OperationStore(workspace, tasksDir, home);
  const beforeResume = freshStore.load(opId);
  assert.equal(beforeResume.qualityChanges[0].reviewRuns.length, 3);
  assert.equal((beforeResume.integrations ?? []).length, 0);

  const productionResumePrepare = (fresh: OperationState) => {
    if (fresh.status === "CANCELLED") fresh.status = "RUNNING";
    else if (fresh.status === "PAUSED") {
      fresh.status = fresh.wait ? "WAITING" : "RUNNING";
      delete fresh.pauseReason;
    }
  };
  let anyDispatches = 0;
  const resumeExecutor: WorkUnitExecutor = {
    async run() {
      anyDispatches += 1;
      return { kind: "completed", summary: "must not replay", outcome: "NOT_REQUIRED" };
    },
    integrationPolicy: () => ({ verificationCommands: [CHECK_CMD] }),
  };

  // Step 1 (unguarded existing-operation gate): entry='existing' without resumeAfterDecision fails closed at stale-driver gate.
  const staleProbeTasksDir = path.join(root, "stale-probe-tasks");
  fs.cpSync(tasksDir, staleProbeTasksDir, { recursive: true });
  const staleProbeStore = new OperationStore(workspace, staleProbeTasksDir, home);
  const staleBlocked = await driveOperation(staleProbeStore.load(opId), {
    store: staleProbeStore,
    entry: "existing",
    workspace,
    executor: resumeExecutor,
  });
  assert.equal(staleBlocked.status, "BLOCKED", "unguarded entry='existing' after high-finding SIGKILL must fail closed at stale-driver gate");
  assert.equal(staleBlocked.blocked?.decisions?.[0]?.cause, "INTERRUPTED");
  assert.equal(anyDispatches, 0);

  // Step 2 (production `nexus operation resume` path: entry='existing', resumeAfterDecision=true, prepare):
  // evaluates the 3 preserved reports and stays BLOCKED on the HIGH finding (not INTERRUPTED), with 0 replays.
  const resumed = await driveOperation(freshStore.load(opId), {
    store: freshStore,
    entry: "existing",
    resumeAfterDecision: true,
    prepare: productionResumePrepare,
    workspace,
    executor: resumeExecutor,
  });
  assert.notEqual(resumed.blocked?.decisions?.[0]?.cause, "INTERRUPTED", "explicit resume must advance past stale-driver gate to the quality-gate block");

  assert.equal(anyDispatches, 0, "restart with 3 settled reviews and a blocking HIGH finding must not replay impl or reviewers");
  assert.equal(resumed.status, "BLOCKED", "blocking HIGH finding must keep operation BLOCKED after restart");
  assert.equal((resumed.integrations ?? []).length, 0, "candidate with undispositioned HIGH finding must never be integrated");
});

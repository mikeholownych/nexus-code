import { isolateGitConfig } from "./helpers/isolate_git_config.js";
import { acceptedQualityReview, type QualityReviewerAgentRole } from "./helpers/quality_reviewer_fixture.js";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BatchOrchestrator, type BatchRunnerOptions } from "../src/batch.js";
import { BatchPlanStore, validateBatchPlan } from "../src/batch_plan.js";
import { OperationGit } from "../src/core/operation_git.js";
import { driveOperation, OperationStore } from "../src/core/operation_runner.js";
import { recordOperationVerificationWaiver } from "../src/core/operation_verification.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { batchPlanExecution } from "../src/batch_plan_execution.js";
import type { BatchPlan } from "../src/batch_plan.js";

const plan: BatchPlan = {
  version: 1, objective: "Update project documentation", acceptanceCriteria: ["Docs build"],
  assumptions: ["The docs tool is available"], blockers: [], risks: [],
  checks: [{ id: "build", command: "npm test", cwd: ".", expectation: "Exit status zero", timeoutSeconds: 20, required: true }],
  units: [
    {
      id: "inspect", title: "Inspect", objective: "Read the docs", mode: "read",
      role: "researcher", required: true, dependsOn: [], scope: ["docs"], checks: [],
      acceptanceCriteria: ["Identify changes"], outputs: ["Findings"], handoffs: [],
    },
    {
      id: "change", title: "Change", objective: "Update the docs", mode: "write",
      role: "implementer", required: true, dependsOn: ["inspect"], scope: ["docs"],
      checks: [{ id: "build", command: "npm test", cwd: "docs", expectation: "Documentation tests pass", timeoutSeconds: 10, required: true }],
      acceptanceCriteria: ["Documentation builds"], outputs: ["Updated manual"], handoffs: ["inspect"],
    },
  ],
};

test("accepted plans preserve checks, dependency scope and readable acceptance criteria", () => {
  const execution = batchPlanExecution(plan);
  assert.deepEqual(execution.units[1].dependsOn, ["inspect"]);
  assert.deepEqual(execution.units[1].authorizedScope, ["docs"]);
  assert.deepEqual(execution.units.map((unit) => unit.acceptanceCriteria), plan.units.map((unit) => unit.acceptanceCriteria));
  assert.match(execution.units[0].prompt, /docs/);
  assert.match(execution.units[1].prompt, /Documentation builds/);
  assert.match(execution.units[1].prompt, /inspect/);
  assert.deepEqual(execution.verificationChecks.map(({ unitId, cwd, timeoutMs }) => [unitId, cwd, timeoutMs]), [
    [undefined, ".", 20_000], ["change", "docs", 10_000],
  ]);
  assert.equal(new Set(execution.verificationChecks.map((check) => check.id)).size, 2);
});

test("operator-approved checks run through the durable batch runner only once", async (t) => {
  isolateGitConfig(t);
  const root = mkdtempSync(join(tmpdir(), "nexus-approved-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { stdio: "ignore" });
  git("init");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
  setWorkspaceTrusted(workspace, true);
  t.after(() => setWorkspaceTrusted(workspace, false));
  const plans = new BatchPlanStore(workspace, join(root, "drafts"));
  const draft = plans.create({
    ...plan,
    checks: [
      { ...plan.checks[0], command: "git diff --quiet" },
      { ...plan.checks[0], id: "worktree", command: "git rev-parse --is-inside-work-tree" },
    ],
    units: [{ ...plan.units[0], scope: ["."] }],
  });
  const resources = [{ id: "fixture", endpoint: "http://127.0.0.1:1", model: "fixture", provider: "fixture", capabilities: ["tools"] }];
  const config = {
    workspace, endpoint: resources[0].endpoint, model: "fixture", maxSteps: 1,
    temperature: 0, shell: "bash", authoritativeVerifierCommand: "git diff --quiet",
    batchVerifierCommands: ["git rev-parse --is-inside-work-tree"],
  };
  let attempts = 0;
  const options: BatchRunnerOptions = {
    resources,
    store: new OperationStore(workspace, join(root, "operations")),
    executor: {
      async run() {
        attempts++;
        return { kind: "completed", summary: "Inspected the workspace.", outcome: "NOT_REQUIRED" };
      },
      integrationPolicy: () => ({
        verifier: "git diff --quiet",
        verificationCommands: ["git rev-parse --is-inside-work-tree"],
      }),
    },
  };
  const batch = new BatchOrchestrator(config, options);
  await assert.rejects(batch.runAcceptedPlan(plans, draft.id, "0".repeat(64)), /exact displayed/);
  await assert.rejects(new BatchOrchestrator({ ...config, authoritativeVerifierCommand: "false" }, options)
    .runAcceptedPlan(plans, draft.id, draft.digest), /operator-configured/);
  await assert.rejects(new BatchOrchestrator(config, { ...options, resources: [] })
    .runAcceptedPlan(plans, draft.id, draft.digest), /no configured resource meets/);
  assert.equal(batch.list().length, 0);
  assert.equal(attempts, 0);
  const first = await batch.runAcceptedPlan(plans, draft.id, draft.digest);
  assert.equal(first.status, "COMPLETE");
  assert.deepEqual(first.operation.integrations?.[0].verificationBinding?.typedChecks?.map(({ status }) => status), ["PASSED", "PASSED"]);
  assert.equal(first.operation.git?.acceptedPlanDigest, plans.readAcceptance(draft.id)?.digest);
  const repeat = await batch.runAcceptedPlan(plans, draft.id, draft.digest);
  assert.equal(repeat.id, first.id);
  assert.equal(attempts, 1);
  options.store!.manager.deleteTaskState(first.id);
  await assert.rejects(batch.runAcceptedPlan(plans, draft.id, draft.digest), /already admitted.*operation is missing/);
  assert.equal(attempts, 1, "a missing admitted operation must never dispatch a second execution");
});

test("changed-path conditions survive plan normalization and operation mapping", () => {
  const conditional = {
    ...plan.checks[0],
    id: "docs-only",
    when: { changedPaths: ["docs"] },
  };
  const reviewed = validateBatchPlan({ ...plan, checks: [...plan.checks, conditional] }, process.cwd());
  const check = batchPlanExecution(reviewed).verificationChecks[1];
  assert.equal(check.requirement, "conditional");
  assert.deepEqual(check.when, { changedPaths: ["docs"] });
  assert.throws(
    () => validateBatchPlan({ ...plan, checks: [conditional] }, process.cwd()),
    /required final check/,
  );
});

test("parallel plans retain operator-reviewed execution reservations", () => {
  const executionResources = { cpuMilli: 100, memoryBytes: 64 * 1024 * 1024 };
  const execution = { maxConcurrentUnits: 2, executionBudget: { cpuMilli: 200, memoryBytes: 128 * 1024 * 1024 } };
  const candidate = { ...plan, execution, units: plan.units.map((unit) => ({ ...unit, executionResources })) };
  const reviewed = validateBatchPlan(candidate, process.cwd());
  assert.deepEqual(batchPlanExecution(reviewed).policy, execution);
  assert.deepEqual(batchPlanExecution(reviewed).units.map((unit) => unit.executionResources), [executionResources, executionResources]);
  assert.throws(() => validateBatchPlan({ ...candidate, units: plan.units }, process.cwd()), /explicit cpuMilli and memoryBytes/);
});

test("approved parallel write units run in separate worktrees and integrate the verified result", async (t) => {
  isolateGitConfig(t);
  const root = mkdtempSync(join(tmpdir(), "nexus-parallel-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { stdio: "ignore" });
  git("init", "--template=");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(workspace, "README.md"), "Fixture");
  git("add", "README.md");
  git("commit", "-m", "fixture");
  setWorkspaceTrusted(workspace, true);
  t.after(() => setWorkspaceTrusted(workspace, false));

  const command = "test -s README.md";
  const check = { ...plan.checks[0], command };
  const executionResources = { cpuMilli: 100, memoryBytes: 64 * 1024 * 1024 };
  const plans = new BatchPlanStore(workspace, join(root, "drafts"));
  const draft = plans.create({
    ...plan, checks: [check],
    execution: { maxConcurrentUnits: 2, executionBudget: { cpuMilli: 200, memoryBytes: 128 * 1024 * 1024 } },
    units: ["left", "right"].map((id) => ({
      ...plan.units[1],
      id, dependsOn: [], handoffs: [], scope: [`${id}.md`], checks: [check], executionResources,
    })),
  });
  const resources = ["resource-a", "resource-b"].map((id) => ({
    id, endpoint: "http://127.0.0.1:1", model: id, provider: id, capabilities: ["tools"],
  }));
  const config = {
    workspace, endpoint: resources[0].endpoint, model: resources[0].model, maxSteps: 1,
    temperature: 0, shell: "bash", batchVerifierCommands: [command],
  };
  const worktrees = new Set<string>();
  let release!: () => void;
  const both = new Promise<void>((resolve) => { release = resolve; });
  const batch = new BatchOrchestrator(config, {
    resources,
    store: new OperationStore(workspace, join(root, "operations")),
    executor: {
      async run(unit, _resource, context) {
        assert.ok(context.workspace);
        const role = unit.role;
        if (context.qualityReviewBinding && role?.startsWith("quality_")) {
          return {
            kind: "completed",
            summary: JSON.stringify(acceptedQualityReview(role as QualityReviewerAgentRole, context.qualityReviewBinding)),
            outcome: "REVIEW_SUBMITTED",
          };
        }
        worktrees.add(context.workspace);
        if (worktrees.size === 2) release();
        // Bounds only the rendezvous: the rest of the plan takes as long as the host needs.
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([both, new Promise<never>((_resolve, reject) => {
            timer = setTimeout(reject, 30_000, new Error("the second unit never ran beside the first"));
          })]);
        } finally {
          clearTimeout(timer);
        }
        writeFileSync(join(context.workspace, `${unit.id}.md`), `Documentation for ${unit.id}`);
        return { kind: "completed", summary: "Wrote documentation.", outcome: "NOT_REQUIRED" };
      },
      integrationPolicy: () => ({ verificationCommands: [command] }),
    },
  });
  const result = await batch.runAcceptedPlan(plans, draft.id, draft.digest);
  assert.equal(worktrees.size, 2);
  assert.equal(result.status, "COMPLETE", JSON.stringify(result.operation.units.map((unit) => unit.blocked?.decision.question)));
  const integration = result.operation.git!.integrationWorktree;
  for (const file of ["left.md", "right.md"]) {
    assert.equal(existsSync(join(workspace, file)), false);
    assert.equal(existsSync(join(integration, file)), true);
  }
  assert.equal(result.operation.integrations?.at(-1)?.verificationBinding?.typedChecks?.length, 3);
  assert.equal(result.operation.qualityChanges?.length, 2);
  for (const change of result.operation.qualityChanges ?? []) {
    assert.deepEqual(
      change.reviewRuns.map((review) => `${review.role}:${review.outcome}`).sort(),
      ["ai_slop:SUBMITTED", "code:SUBMITTED", "security:SUBMITTED"],
    );
  }
});

test("approved checks preserve bounded material input declarations", () => {
  const check = { ...plan.checks[0], materialInputs: ["tools/python", "fixtures/vendored"] };
  const reviewed = validateBatchPlan({ ...plan, checks: [check] }, process.cwd());
  assert.deepEqual(batchPlanExecution(reviewed).verificationChecks[0].materialInputs, ["fixtures/vendored", "tools/python"]);
  for (const entry of [".", "../outside", ".nexus/state"]) {
    assert.throws(() => validateBatchPlan({ ...plan, checks: [{ ...check, materialInputs: [entry] }] }, process.cwd()), /workspace-relative/);
  }
});

/** Two independent write units whose plan-level check needs both of their files. */
function disjointPlanFixture(t: test.TestContext, finalCommand: string) {
  isolateGitConfig(t);
  const root = mkdtempSync(join(tmpdir(), "nexus-final-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(workspace, "README.md"), "Fixture");
  git("add", "README.md");
  git("commit", "--quiet", "-m", "fixture");
  setWorkspaceTrusted(workspace, true);
  t.after(() => setWorkspaceTrusted(workspace, false));
  const plans = new BatchPlanStore(workspace, join(root, "drafts"));
  const own = (id: string) => ({ ...plan.checks[0], id: `${id}-check`, command: `test -s ${id}.md` });
  const draft = plans.create({
    ...plan, checks: [{ ...plan.checks[0], id: "whole", command: finalCommand }],
    units: ["left", "right"].map((id) => ({ ...plan.units[1], id, dependsOn: [], handoffs: [], scope: [`${id}.md`], checks: [own(id)] })),
  });
  const resource = { id: "fixture", endpoint: "http://127.0.0.1:1", model: "fixture", provider: "fixture", capabilities: ["tools"] };
  const approved = [finalCommand, own("left").command, own("right").command];
  const config = {
    workspace, endpoint: resource.endpoint, model: resource.model, maxSteps: 1,
    temperature: 0, shell: "bash", batchVerifierCommands: approved,
  };
  const dispatched: string[] = [];
  const store = new OperationStore(workspace, join(root, "operations"));
  const options: BatchRunnerOptions = {
    plans, store, resources: [resource],
    executor: {
      async run(unit, _resource, context) {
        if (context.qualityReviewBinding && unit.role?.startsWith("quality_")) {
          return {
            kind: "completed",
            summary: JSON.stringify(acceptedQualityReview(unit.role as QualityReviewerAgentRole, context.qualityReviewBinding)),
            outcome: "REVIEW_SUBMITTED",
          };
        }
        dispatched.push(unit.id);
        writeFileSync(join(context.workspace!, `${unit.id}.md`), `Documentation for ${unit.id}`);
        return { kind: "completed", summary: "Wrote documentation.", outcome: "NOT_REQUIRED" };
      },
      integrationPolicy: () => ({ verificationCommands: approved }),
    },
  };
  return { root, workspace, git, plans, draft, store, options, dispatched, batch: () => new BatchOrchestrator(config, options) };
}

test("a plan-level check runs once on the complete tree and is bound to its exact tip", async (t) => {
  const fixture = disjointPlanFixture(t, "test -s left.md -a -s right.md");
  const result = await fixture.batch().runAcceptedPlan(fixture.plans, fixture.draft.id, fixture.draft.digest);
  assert.equal(result.status, "COMPLETE", JSON.stringify(result.operation.units.map((unit) => unit.blocked?.decision.question)));
  const [first, last] = result.operation.integrations!;
  const finalOnly = result.operation.git!.verificationChecks!.find((check) => check.finalOnly)!;
  assert.equal(finalOnly.command, "test -s left.md -a -s right.md");
  assert.equal(first.verificationBinding?.typedChecks?.some((check) => check.id === finalOnly.id), false, "a partial merge is not judged by the final check");
  const final = last.verificationBinding!;
  assert.equal(final.typedChecks?.length, 3);
  assert.ok(final.typedChecks!.every((check) => check.status === "PASSED"));
  assert.ok(final.typedChecks!.some((check) => check.id === finalOnly.id));
  assert.equal(last.integratedCommit, execFileSync("git", ["-C", result.operation.git!.integrationWorktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
});

test("a failing plan-level check blocks completion, and a resume runs it again without repeating the units", async (t) => {
  const fixture = disjointPlanFixture(t, "git config --get nexus.final-ready");
  const blocked = await fixture.batch().runAcceptedPlan(fixture.plans, fixture.draft.id, fixture.draft.digest);
  assert.notEqual(blocked.status, "COMPLETE");
  assert.match(JSON.stringify(blocked.operation), /final checks did not pass on the integrated tree/);
  assert.equal(blocked.operation.integrations?.length, 2, "both units were merged before the final check ran");
  fixture.git("config", "nexus.final-ready", "yes");
  const resumed = await fixture.batch().resume(blocked.id);
  assert.equal(resumed.status, "COMPLETE", JSON.stringify(resumed.operation.units.map((unit) => unit.blocked?.decision.question)));
  assert.deepEqual([...fixture.dispatched].sort(), ["left", "right"], "each unit ran once");
  assert.equal(resumed.operation.integrations?.at(-1)?.verificationBinding?.typedChecks?.length, 3);
});

test("an operator can waive a failed plan-level check for the exact integrated tree", async (t) => {
  const fixture = disjointPlanFixture(t, "git config --get nexus.final-ready");
  const blocked = await fixture.batch().runAcceptedPlan(fixture.plans, fixture.draft.id, fixture.draft.digest);
  const state = fixture.store.load(blocked.id);
  const candidate = state.git!.retainedVerificationCandidates!.at(-1)!;
  const rejected = state.events.findLast((event) => event.type === "INTEGRATION_REJECTED");
  assert.equal((rejected?.detail?.verificationBinding as { attemptId?: string }).attemptId, candidate.attemptId);
  assert.equal(candidate.commit, state.integrations!.at(-1)!.integratedCommit);
  const waiver = recordOperationVerificationWaiver(state, {
    attemptId: candidate.attemptId, checkId: candidate.checkId, commit: candidate.commit, actor: "operator", reason: "Known fixture failure",
  });
  fixture.store.save(state);
  const resumed = await fixture.batch().resume(blocked.id);
  assert.equal(resumed.status, "COMPLETE", JSON.stringify(resumed.operation.blocked));
  assert.equal(resumed.operation.integrations?.at(-1)?.verificationBinding?.typedChecks?.find((check) => check.id === candidate.checkId)?.waiverId, waiver.id);
});

test("a refused plan admission stays paused and dispatches nothing until the checks pass", async (t) => {
  const fixture = disjointPlanFixture(t, "test -s left.md -a -s right.md");
  const save = fixture.store.save.bind(fixture.store);
  let dirtied = false;
  fixture.store.save = (state, ...rest) => {
    save(state, ...rest);
    if (!dirtied && state.git?.admissionPending) {
      dirtied = true;
      writeFileSync(join(fixture.workspace, "README.md"), "Changed after the plan was accepted");
    }
  };
  await assert.rejects(fixture.batch().runAcceptedPlan(fixture.plans, fixture.draft.id, fixture.draft.digest), /plan acceptance requires a clean worktree/);
  assert.equal(dirtied, true);
  const id = fixture.plans.readAcceptance(fixture.draft.id)!.operationId;
  const refused = fixture.store.load(id);
  assert.equal(refused.status, "PAUSED");
  assert.match(refused.pauseReason ?? "", /^Not started: /);
  await assert.rejects(fixture.batch().resume(id), /plan acceptance requires a clean worktree/, "the base is still changed");
  await assert.rejects(driveOperation(fixture.store.load(id), {
    store: fixture.store, executor: fixture.options.executor!, workspace: fixture.workspace, entry: "existing", resumeAfterDecision: true,
  }), /never admitted.*\/batch resume/);
  assert.equal(fixture.store.load(id).status, "PAUSED");
  assert.deepEqual(fixture.dispatched, []);

  fixture.git("checkout", "--", "README.md");
  const resumed = await fixture.batch().resume(id);
  assert.equal(resumed.status, "COMPLETE", JSON.stringify(resumed.operation.units.map((unit) => unit.blocked?.decision.question)));
  assert.equal(resumed.operation.git?.admissionPending, undefined);
  assert.equal(fixture.plans.hasAdmission(fixture.plans.readAcceptance(fixture.draft.id)!), true);
  assert.deepEqual([...fixture.dispatched].sort(), ["left", "right"]);
});

test("final checks that pass replace the waived label of the receipt they re-check", async (t) => {
  const fixture = disjointPlanFixture(t, "test -s left.md -a -s right.md");
  const { operation } = await fixture.batch().runAcceptedPlan(fixture.plans, fixture.draft.id, fixture.draft.digest);
  const receipts = operation.integrations!;
  const git = new OperationGit({ ...operation.git!, key: operation.git!.integrationBranch.split("/")[1].replace(/^op-/, "") }, operation.git!);
  for (const [definitionBound, label] of [[true, "PASSED"], [false, "PASSED_UNBOUND"]] as const) {
    const last = receipts.at(-1)!;
    last.verification = "WAIVED";
    last.verificationBinding = undefined;
    last.tests = { ...last.tests, definitionBound } as typeof last.tests;
    assert.equal(await git.verifyFinalChecks(receipts, new Set(["left", "right"])), undefined);
    assert.equal(last.verification, label);
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { goalStatus } from "../src/goal.js";
import { createLedger, applyRequirementUpdates } from "../src/core/objective.js";
import { OperationRunner } from "../src/core/operation_runner.js";
import { TeamOrchestrator } from "../src/team.js";
import type { HarnessConfig } from "../src/types.js";

const config: HarnessConfig = {
  endpoint: "http://127.0.0.1:1/v1", model: "fixture", maxSteps: 4,
  temperature: 0, workspace: process.cwd(), shell: "bash",
};

test("goal acceptance rejects explicitly filtered or unbound verification", () => {
  const operation = new TeamOrchestrator(config, { id: "goal-fixture", independentReview: true, resources: [] })
    .plan("full", "Implement the feature");
  operation.status = "COMPLETE";
  for (const unit of operation.units) {
    unit.status = "COMPLETE";
    unit.modelsUsed = unit.id === "review" ? ["reviewer"] : ["implementer"];
    unit.result = {
      summary: unit.id === "review" ? "ACCEPT: evidence checked" : "done",
      completedAt: new Date().toISOString(), resourceId: "fixture", outcome: "COMPLETED",
    };
  }
  const ledger = createLedger("Implement the feature");
  assert.equal(applyRequirementUpdates(ledger, [{ id: "R1", status: "implemented", evidence: ["feature"] }]).ok, true);
  const verifier = operation.units.find(unit => unit.id === "verify")!.result!;
  const base = { command: "npm test", status: "PASSED", hasExecutedTests: true };
  verifier.verification = base;
  assert.equal(goalStatus(operation, ledger).status, "COMPLETE");
  for (const flags of [{ filtered: true }, { isDeliverableBound: false }, { definitionBound: false as const }]) {
    verifier.verification = { ...base, ...flags };
    assert.equal(goalStatus(operation, ledger).status, "BLOCKED");
  }
});

test("reconciling an integrated unit retains the original verification limitations", () => {
  const operation = new TeamOrchestrator(config, { id: "goal-fixture", independentReview: true, resources: [] })
    .plan("full", "Implement the feature");
  const unit = operation.units[0];
  unit.status = "RUNNING";
  const tests = { command: "npm test", status: "PASSED", hasExecutedTests: true, definitionBound: false as const, filtered: true };
  operation.integrations = [{
    unitId: unit.id, branch: "fixture", commit: "a", integratedCommit: "a",
    mergedAt: new Date().toISOString(), files: [], outcome: "COMPLETED", summary: "done",
    verification: "PASSED_UNBOUND", tests,
  }];
  const runner = new OperationRunner(operation, {
    executor: { async run() { throw new Error("recovery must not dispatch"); } }, persist() {},
  });
  (runner as unknown as { reconcileIntegrated(): void }).reconcileIntegrated();
  assert.equal(unit.status, "COMPLETE");
  assert.deepEqual(unit.result?.verification, tests);
});

test("status preserves proposed and accepted scope decisions over older child evidence", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { GoalOrchestrator } = await import("../src/goal.js");
  const { OperationStore } = await import("../src/core/operation_runner.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-scope-"));
  try {
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const store = new OperationStore(workspace, path.join(root, "tasks"));
    const local = { ...config, workspace };
    const operation = new TeamOrchestrator(local, { id: "goal-scope", independentReview: true, resources: [] })
      .plan("full", "Implement the feature");
    operation.status = "BLOCKED";
    const unit = operation.units.find(entry => entry.id === "implement")!;
    unit.role = "implementer";
    unit.agentTaskId = "goal-scope-child";
    store.save(operation);
    const parent = store.manager.loadTaskState(operation.id, workspace);
    parent.objective = createLedger(operation.objective);
    const requirement = parent.objective.requirements[0];
    requirement.status = "descoped";
    requirement.reason = "Operator scope decision";
    const now = new Date().toISOString();
    const child = {
      schemaVersion: 1 as const, taskId: unit.agentTaskId, sessionId: unit.agentTaskId,
      id: unit.agentTaskId, title: "Fixture", workspacePath: workspace, workspace,
      createdAt: now, updatedAt: now, status: "interrupted" as const,
      activePlan: [], milestones: [], validationReceipts: [], messages: [],
      objective: createLedger(operation.objective),
    };
    assert.equal(applyRequirementUpdates(child.objective, [{ id: "R1", status: "implemented", evidence: ["older work"] }]).ok, true);
    store.manager.saveTaskState(child);
    for (const accepted of [false, true]) {
      if (accepted) requirement.operatorAccepted = true;
      store.manager.saveTaskState(parent);
      const view = new GoalOrchestrator(local, { store }).results(operation.id);
      assert.equal(view.ledger?.requirements[0].status, "descoped");
      assert.equal(view.ledger?.requirements[0].operatorAccepted, accepted ? true : undefined);
      assert.equal(store.manager.loadTaskState(operation.id, workspace).objective?.requirements[0].status, "descoped");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a completed scheduler does not present an unaccepted goal as complete", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { GoalOrchestrator } = await import("../src/goal.js");
  const { OperationStore } = await import("../src/core/operation_runner.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-verdict-"));
  try {
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const store = new OperationStore(workspace, path.join(root, "tasks"));
    const local = { ...config, workspace };
    const operation = new TeamOrchestrator(local, { id: "goal-verdict", independentReview: true, resources: [] })
      .plan("full", "Implement the feature");
    operation.status = "COMPLETE";
    store.save(operation);
    const parent = store.manager.loadTaskState(operation.id, workspace);
    parent.objective = createLedger(operation.objective);
    store.manager.saveTaskState(parent);
    const result = new GoalOrchestrator(local, { store }).results(operation.id);
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.operation.status, "BLOCKED");
    assert.equal(result.schedulerStatus, "COMPLETE");
    assert.match(result.reason ?? "", /review/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

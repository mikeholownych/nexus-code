/** P0/P1 remediation: unresolved operations stay durable, block unrelated mutations, and require an operator decision. */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { AgentWorkUnitExecutor } from "../src/core/operation_runner.js";
import { ConvergenceScheduler } from "../src/core/scheduler.js";
import { newOperation, type WorkUnit } from "../src/core/operation.js";
import { ResourceRegistry, type ResourceDescriptor } from "../src/core/resources.js";
import { DurableStateManager, type DurableTaskState } from "../src/core/state.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { argsFingerprint } from "../src/core/operation_identity.js";
import { DEFAULT_CONTINUATION, type HarnessConfig } from "../src/types.js";
import type { UnitRunContext } from "../src/core/operation_runner.js";
import { makeRepo, startGateway } from "./helpers/fixtures.js";

function quiet<T extends AutonomousAgent>(agent: T): T {
  (agent as unknown as { ui: unknown }).ui = new Proxy({}, { get: () => () => {} });
  return agent;
}

function baseState(taskId: string, workspace: string, messages: DurableTaskState["messages"]): DurableTaskState {
  return {
    schemaVersion: 1,
    taskId,
    sessionId: taskId,
    id: taskId,
    title: "Unresolved operation fixture",
    workspacePath: workspace,
    workspace,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    status: "in_progress",
    activePlan: [],
    milestones: [],
    validationReceipts: [],
    messages,
  };
}

function callMessage(id: string, tool: string, args: Record<string, unknown>): DurableTaskState["messages"] {
  return [
    { role: "user", content: "Perform the requested work." },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id, type: "function", function: { name: tool, arguments: JSON.stringify(args) } }],
    },
    { role: "tool", tool_call_id: id, name: tool, content: "Error executing: outcome unknown" },
  ];
}

test("Test C: an in-flight operation recovers as outcomeUnknown true, blocks unrelated mutations, and keeps its record", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-op-durability-c-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const previous = { home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  let repo: string | undefined;
  try {
    repo = makeRepo({ "README.md": "invented repository\n" });
    const stateDir = path.join(home, "tasks");
    const counter = path.join(home, "seed-count.txt");
    const crashedCommand = `echo seed >> '${counter}'`;
    const baseConfig = {
      endpoint: "", model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash",
      approvalMode: "auto", fullAccess: true,
    } as HarnessConfig;
    const makeAgent = (url: string) => {
      const agent = quiet(new AutonomousAgent({ ...baseConfig, endpoint: url }, 1, undefined, { durable: true }));
      const a = agent as any;
      a.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [a.primaryWorkspacePathIdentity] });
      return agent;
    };
    const firstGateway = await startGateway((n) => n === 1
      ? { kind: "tools", calls: [{ name: "run_command", args: { command: crashedCommand } }] }
      : { kind: "text", content: "seed done" });
    const first = makeAgent(firstGateway.url);
    let taskId = "";
    let workspaceIdentity: WorkspacePath | undefined;
    try {
      await first.runTurn("Run the seed command.");
      taskId = first.getTaskId();
      workspaceIdentity = first.getWorkspacePathIdentity();
    } finally {
      first.shutdown();
      await firstGateway.close();
    }
    assert.equal(fs.readFileSync(counter, "utf8"), "seed\n");

    // Simulate SIGKILL after dispatch: the operation journal says in_flight and no result was recorded.
    const manager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [workspaceIdentity!] });
    manager.recordOperationStart(taskId, {
      invocationId: "call_crashed_in_flight",
      seq: 77,
      toolName: "run_command",
      argsSummary: JSON.stringify({ command: crashedCommand }).slice(0, 200),
      argsHash: argsFingerprint("run_command", { command: crashedCommand }),
    });

    const secondGateway = await startGateway((n) => n === 1
      ? { kind: "tools", calls: [{ name: "write_file", args: { path: "unrelated.txt", content: "must not exist\n", overwrite: true } }] }
      : { kind: "text", content: "continued" });
    const resumed = makeAgent(secondGateway.url);
    try {
      const recovered = await resumed.recoverFromTaskState(taskId);
      assert.equal(recovered?.state.currentOperation?.status, "interrupted");
      assert.equal(recovered?.state.currentOperation?.outcomeUnknown, true, "unrecorded crashes are never outcomeUnknown:false");
      await resumed.runTurn("Continue with an unrelated write.", undefined, { resume: true });
      const toolText = secondGateway.requests.flatMap((request: any) => request.messages ?? [])
        .filter((message: any) => message.role === "tool")
        .map((message: any) => String(message.content)).join("\n");
      assert.match(toolText, /prior interrupted operation|durable operation start could not be recorded/i);
      assert.equal(fs.existsSync(path.join(repo, "unrelated.txt")), false, "an unrelated mutation must not run while an operation is unresolved");

      const saved = manager.loadTaskState(taskId);
      assert.equal(saved.currentOperation?.invocationId, "call_crashed_in_flight");
      assert.equal(saved.currentOperation?.status, "interrupted");
      assert.equal(saved.currentOperation?.outcomeUnknown, true);
      assert.ok(saved.operationHistory?.some((entry) => entry.invocationId === "call_crashed_in_flight" && entry.outcomeUnknown === true));
    } finally {
      resumed.shutdown();
      await secondGateway.close();
    }
  } finally {
    if (repo) fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home;
    if (previous.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.xdg;
  }
});

test("Test E/E2: no-effect and approved-retry decisions survive checkpoint and compaction with lineage", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-op-durability-e-"));
  const repo = makeRepo({ "README.md": "invented repository\n" });
  const previous = { home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME };
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  try {
    const stateDir = path.join(home, "tasks");
    const agent = quiet(new AutonomousAgent({
      endpoint: "http://127.0.0.1:1/v1", model: "m", maxSteps: 4, temperature: 0, workspace: repo,
      shell: "bash", approvalMode: "auto", fullAccess: true,
    } as HarnessConfig, 1, undefined, { durable: true }));
    const a = agent as any;
    a.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [a.primaryWorkspacePathIdentity] });
    try {
      const taskId = agent.getTaskId();
      const workspace = agent.getWorkspacePathIdentity();
      const manager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [workspace] });

      // E: operator reconciles an interrupted operation as no-effect.
      const noEffectArgs = { path: "draft.txt", content: "private draft\n" };
      const noEffectState = baseState(taskId, repo, callMessage("call_no_effect", "write_file", noEffectArgs));
      manager.saveTaskState(noEffectState);
      manager.recordOperationStart(taskId, {
        invocationId: "call_no_effect", seq: 1, toolName: "write_file",
        argsHash: argsFingerprint("write_file", noEffectArgs), argsSummary: JSON.stringify(noEffectArgs),
      });
      manager.recoverTaskState(taskId, { expectedWorkspace: repo });
      const reconciled = manager.reconcileOperationNoEffect(taskId, 1, "Inspected the target; no file was created.");
      assert.equal(reconciled.lastNoEffectReconciliation?.seq, 1);
      assert.ok(reconciled.operationHistory?.some((entry) => entry.invocationId === "call_no_effect" && entry.outcomeUnknown === true));
      const noEffectDecision = reconciled.decisionHistory?.find((entry) => entry.type === "no_effect");
      assert.ok(noEffectDecision);
      assert.equal(noEffectDecision.invocationId, "call_no_effect");
      assert.equal(noEffectDecision.seq, 1);
      assert.equal(noEffectDecision.actor, "operator");
      assert.equal(noEffectDecision.reason, "Inspected the target; no file was created.");

      // Checkpoint and compact, then confirm the operator decision and history survive.
      await agent.recoverFromTaskState(taskId);
      agent.checkpointDurableState("after reconciliation");
      assert.equal(manager.loadTaskState(taskId).lastNoEffectReconciliation?.seq, 1);
      assert.ok(manager.loadTaskState(taskId).decisionHistory?.some((entry) => entry.type === "no_effect"));
      const compacted = await agent.compactNow(false);
      assert.equal(compacted.ok, true, compacted.message);
      assert.equal(manager.loadTaskState(taskId).lastNoEffectReconciliation?.seq, 1);
      assert.ok(manager.loadTaskState(taskId).operationHistory?.some((entry) => entry.invocationId === "call_no_effect"));

      // E2: an operator-authorized retry preserves the previous uncertain operation and records retry lineage.
      const retryTask = "task-op-retry-e2";
      const retryArgs = { path: "retry.txt", content: "authorized retry\n" };
      const retryState = baseState(retryTask, repo, callMessage("call_retry_original", "write_file", retryArgs));
      manager.saveTaskState(retryState);
      const retryHash = argsFingerprint("write_file", retryArgs);
      manager.recordOperationStart(retryTask, {
        invocationId: "call_retry_original", seq: 1, toolName: "write_file", argsHash: retryHash,
        argsSummary: JSON.stringify(retryArgs),
      });
      manager.recoverTaskState(retryTask, { expectedWorkspace: repo });
      const authorized = manager.recordOperationStart(retryTask, {
        invocationId: "call_retry_authorized", seq: 2, toolName: "write_file", argsHash: retryHash,
        argsSummary: JSON.stringify(retryArgs),
        retryAuthorization: { actor: "operator", reason: "Operator approved the exact retry." },
      });
      assert.equal(authorized.currentOperation?.invocationId, "call_retry_authorized");
      assert.ok(authorized.operationHistory?.some((entry) => entry.invocationId === "call_retry_original" && entry.status === "interrupted" && entry.outcomeUnknown === true));
      const retryDecision = authorized.decisionHistory?.find((entry) => entry.type === "retry_authorized");
      assert.ok(retryDecision);
      assert.equal(retryDecision.invocationId, "call_retry_original");
      assert.equal(retryDecision.retryOfInvocationId, "call_retry_original");
      assert.equal(retryDecision.seq, 1);
      assert.equal(retryDecision.argsHash, retryHash);
      assert.equal(retryDecision.actor, "operator");

      // Make the retry task the agent's durable task, checkpoint and compact, and verify lineage persists.
      (agent as any).currentTaskId = retryTask;
      (agent as any).unresolvedOperation = authorized.currentOperation;
      (agent as any).messages = retryState.messages;
      agent.checkpointDurableState("after retry authorization");
      const checkpointed = manager.loadTaskState(retryTask);
      assert.equal(checkpointed.currentOperation?.invocationId, "call_retry_authorized");
      assert.ok(checkpointed.decisionHistory?.some((entry) => entry.type === "retry_authorized" && entry.retryOfInvocationId === "call_retry_original"));
      assert.ok(checkpointed.operationHistory?.some((entry) => entry.invocationId === "call_retry_original"));
      await agent.compactNow(false);
      const afterCompact = manager.loadTaskState(retryTask);
      assert.ok(afterCompact.decisionHistory?.some((entry) => entry.type === "retry_authorized"));
      assert.ok(afterCompact.operationHistory?.some((entry) => entry.invocationId === "call_retry_original" && entry.outcomeUnknown === true));
    } finally {
      agent.shutdown();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home;
    if (previous.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.xdg;
  }
});

test("Test F: a second resume after recovery persisted interrupted still blocks with INTERRUPTED and zero side effects", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-op-durability-f-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const previous = { home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  let repo: string | undefined;
  try {
    repo = makeRepo({ "README.md": "invented repository\n" });
    const workspaceIdentity = WorkspacePath.fromSelectedWorkspace(repo);
    const stateDir = path.join(home, "tasks");
    const manager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [workspaceIdentity] });
    const taskId = "task-op-repeat-crash-f";
    const args = { command: "echo should-not-run >> side-effect.txt" };
    manager.saveTaskState(baseState(taskId, repo, callMessage("call_repeated_f", "run_command", args)));
    manager.recordOperationStart(taskId, {
      invocationId: "call_repeated_f", seq: 3, toolName: "run_command",
      argsHash: argsFingerprint("run_command", args), argsSummary: JSON.stringify(args),
    });
    // First recovery persists status "interrupted" with outcomeUnknown true.
    const firstRecovery = manager.recoverTaskState(taskId, { expectedWorkspace: repo });
    assert.equal(firstRecovery.interrupted, true);
    assert.equal(firstRecovery.state.currentOperation?.status, "interrupted");
    assert.equal(firstRecovery.state.currentOperation?.outcomeUnknown, true);
    // A second recovery after a later crash sees an already-interrupted record: interrupted=false, but it is still unresolved.
    const secondRecovery = manager.recoverTaskState(taskId, { expectedWorkspace: repo });
    assert.equal(secondRecovery.interrupted, false);
    assert.equal(secondRecovery.state.currentOperation?.status, "interrupted");
    assert.equal(secondRecovery.state.currentOperation?.outcomeUnknown, true);

    // Scheduler must hold the RUNNING unit for operator authorization instead of marking it RUNNABLE.
    const op = newOperation("op-f", "idempotent retry gate", [{ id: "implement", role: "implementer", prompt: "run the command" }], [], Date.now());
    op.policy.unknownResumeBudget = 5;
    const unit = op.units[0];
    unit.status = "RUNNING";
    unit.agentTaskId = taskId;
    const scheduler = new ConvergenceScheduler(op, new ResourceRegistry(op.resources), () => Date.now());
    scheduler.reconcileInterruptedRuns((candidate) => candidate.agentTaskId === taskId);
    assert.equal(unit.status, "BLOCKED");
    assert.equal(unit.blocked?.decision.cause, "INTERRUPTED");

    // Executor resume also blocks before any model or tool side effect.
    const gateway = await startGateway(() => ({ kind: "text", content: "must not be requested" }));
    const executor = new AgentWorkUnitExecutor({
      baseConfig: {
        endpoint: gateway.url, model: "m", workspace: repo, shell: "bash",
        approvalMode: "auto", fullAccess: true, continuation: { ...DEFAULT_CONTINUATION },
      } as unknown as HarnessConfig,
      createAgent: (config) => {
        const created = quiet(new AutonomousAgent({ ...config, workspace: repo }, 1, undefined, { durable: true }));
        const internals = created as any;
        internals.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [internals.primaryWorkspacePathIdentity] });
        return created;
      },
    });
    try {
      const workUnit = {
        id: "implement", title: "Implement", role: "implementer", prompt: "run the command",
        dependsOn: [], requires: {}, status: "RUNNING", agentTaskId: taskId,
      } as WorkUnit;
      const resource = { id: "r1", model: "m", endpoint: gateway.url, providerId: "compatible", contextLength: 65536 } as ResourceDescriptor;
      const ctx = {
        objective: "run the command", workspace: repo, dependencies: [],
        observeSuccess() {}, observeFailure() {}, shouldYield() { return false; },
        bindAgentTask() {}, messagesSubmitted() {},
      } as unknown as UnitRunContext;
      const result = await executor.run(workUnit, resource, ctx);
      assert.equal(result.kind, "failed");
      assert.equal(result.cause, "INTERRUPTED");
      assert.match(result.question, /may have partially run/);
      assert.equal(gateway.requests.length, 0, "no model request may be sent before the operator decision");
      assert.equal(fs.existsSync(path.join(repo, "side-effect.txt")), false, "no tool side effect may run before the operator decision");
    } finally {
      await gateway.close();
    }
  } finally {
    if (repo) fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home;
    if (previous.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.xdg;
  }
});

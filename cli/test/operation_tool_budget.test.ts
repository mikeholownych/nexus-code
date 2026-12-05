import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { AutonomousAgent } from "../src/agent.js";
import { newOperation } from "../src/core/operation.js";
import { parseToolInvocationCap, setOperationBudget } from "../src/core/operation_budget.js";
import { AgentWorkUnitExecutor, OperationRunner } from "../src/core/operation_runner.js";
import { OperationStore } from "../src/core/operation_runner_persistence.js";
import { MAX_TOOL_INVOCATIONS } from "../src/types.js";
import { makeRepo, startGateway, type Reply } from "./helpers/fixtures.js";

const execFileAsync = promisify(execFile);

const resource = {
  id: "primary",
  provider: "https://provider.invalid",
  endpoint: "https://provider.invalid/v1",
  model: "test-model",
  capabilities: ["tools"],
  rank: 0,
};

test("per-unit tool cap is finite, persists with an audit event, and reaches dispatch context", async (t) => {
  assert.equal(parseToolInvocationCap("1"), 1);
  assert.equal(parseToolInvocationCap(String(MAX_TOOL_INVOCATIONS)), MAX_TOOL_INVOCATIONS);
  for (const bad of ["0", "-1", "1.5", "none", "", String(MAX_TOOL_INVOCATIONS + 1)]) {
    assert.throws(() => parseToolInvocationCap(bad), /--max-tool-invocations-per-unit/);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-tool-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const stateDir = path.join(root, "state");
  const home = path.join(root, "home");
  fs.mkdirSync(workspace);
  fs.mkdirSync(home);
  const store = new OperationStore(workspace, stateDir, home);
  const operation = newOperation("op-tool-budget", "Persist a per-unit cap", [{ id: "unit", prompt: "bounded work" }], [resource], Date.now());
  store.save(operation);

  setOperationBudget(store, operation.id, { maxToolInvocationsPerUnit: 60 }, () => 1_700_000_000_000);
  const reloaded = store.load(operation.id);
  assert.equal(reloaded.policy.maxToolInvocationsPerUnit, 60);
  assert.equal(reloaded.events.at(-1)?.type, "OPERATION_BUDGET_CHANGED");
  assert.equal(reloaded.events.at(-1)?.detail?.previousMaxToolInvocationsPerUnit, null);
  assert.equal(reloaded.events.at(-1)?.detail?.maxToolInvocationsPerUnit, 60);

  let dispatchedCap: number | undefined;
  const runner = new OperationRunner(reloaded, {
    executor: { run: async (_unit, _resource, context) => {
      dispatchedCap = context.maxToolInvocations;
      return { kind: "completed", summary: "bounded work", outcome: "NOT_REQUIRED" };
    } },
    persist: () => undefined,
  });
  await runner.run();
  assert.equal(dispatchedCap, 60);
});

test("raising a persisted objective cap after agent recovery preserves prior tool admissions", async (t) => {
  let request = 0;
  const gateway = await startGateway((): Reply => {
    request += 1;
    if (request === 1) {
      return {
        kind: "tools",
        calls: Array.from({ length: 5 }, (_, i) => ({
          name: "write_file",
          args: { path: `kept-${i + 1}.txt`, content: `write ${i + 1}` },
        })),
      };
    }
    if (request === 2) return { kind: "tools", calls: [{ name: "write_file", args: { path: "after-raise.txt", content: "continued" } }] };
    return { kind: "text", content: "The requested work is complete." };
  });
  const workspace = makeRepo();
  t.after(async () => {
    await gateway.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const config = {
    endpoint: gateway.url,
    model: "m",
    maxSteps: 30,
    maxToolInvocations: 2,
    temperature: 0,
    workspace,
    shell: "bash",
    approvalMode: "auto" as const,
    fullAccess: true,
  };
  const first = new AutonomousAgent(config, 1, undefined, { durable: true });
  (first as any).ui = new Proxy({}, { get: () => () => {} });
  let taskId = "";
  try {
    const stopped = await first.runTurn("Write five distinct files.");
    assert.equal(stopped.reason, "TOOL_INVOCATION_BUDGET_EXHAUSTED");
    assert.equal(first.getObjective()?.execution?.toolInvocations, 2);
    taskId = first.getTaskId();
  } finally {
    first.shutdown();
  }

  const resumed = new AutonomousAgent({ ...config, maxToolInvocations: 5 }, 1, undefined, { durable: true });
  (resumed as any).ui = new Proxy({}, { get: () => () => {} });
  try {
    await resumed.recoverFromTaskState(taskId);
    assert.equal(resumed.getObjective()?.continuation.maxToolInvocations, 2);
    const execution = resumed.getObjective()?.execution;
    assert.ok(execution);
    execution.toolInvocationHistoryComplete = false;
    assert.throws(() => resumed.applyOperationToolInvocationCap(5), /history is incomplete/);
    execution.toolInvocationHistoryComplete = true;

    const stateManager = (resumed as any).stateManager;
    const saveTaskState = stateManager.saveTaskState.bind(stateManager);
    stateManager.saveTaskState = () => { throw new Error("injected durable write failure"); };
    assert.throws(() => resumed.applyOperationToolInvocationCap(5), /injected durable write failure/);
    assert.equal(resumed.getObjective()?.continuation.maxToolInvocations, 2);
    stateManager.saveTaskState = saveTaskState;

    assert.equal(resumed.applyOperationToolInvocationCap(5), true);
    assert.equal(resumed.getObjective()?.continuation.maxToolInvocations, 5);
    assert.equal(resumed.getObjective()?.execution?.toolInvocations, 2);

    const continued = await resumed.runTurn("", undefined, { resume: true });
    assert.notEqual(continued.reason, "TOOL_INVOCATION_BUDGET_EXHAUSTED");
    assert.equal(resumed.getObjective()?.continuation.maxToolInvocations, 5);
    assert.equal(resumed.getObjective()?.execution?.toolInvocations, 3);
    assert.equal(fs.readFileSync(path.join(workspace, "after-raise.txt"), "utf8"), "continued");
    assert.equal(request, 3);
  } finally {
    resumed.shutdown();
  }
});

test("a separate process reloads the operation cap and keeps the objective dispatch count", async (t) => {
  let request = 0;
  const gateway = await startGateway((): Reply => {
    request += 1;
    if (request === 1) {
      return {
        kind: "tools",
        calls: Array.from({ length: 5 }, (_, i) => ({ name: "write_file", args: { path: `process-${i + 1}.txt`, content: `write ${i + 1}` } })),
      };
    }
    if (request === 2) return { kind: "tools", calls: [{ name: "write_file", args: { path: "process-resumed.txt", content: "continued" } }] };
    return { kind: "text", content: "The requested work is complete." };
  });
  const workspace = makeRepo();
  t.after(async () => {
    await gateway.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const agentModule = JSON.stringify(new URL("../src/agent.js", import.meta.url).href);
  const firstRun = `
    import { AutonomousAgent } from ${agentModule};
    const config = { endpoint: process.env.NEXUS_TEST_ENDPOINT, model: "m", maxSteps: 30, maxToolInvocations: 2, temperature: 0, workspace: process.env.NEXUS_TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true };
    const agent = new AutonomousAgent(config, 1, undefined, { durable: true });
    agent.ui = new Proxy({}, { get: () => () => {} });
    try {
      const turn = await agent.runTurn("Write five distinct files.");
      console.log("NEXUS_TEST_RESULT=" + JSON.stringify({ taskId: agent.getTaskId(), reason: turn.reason, used: agent.getObjective()?.execution?.toolInvocations }));
    } finally { agent.shutdown(); }
  `;
  const first = await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", firstRun], {
    cwd: process.cwd(),
    env: { ...process.env, NEXUS_TEST_ENDPOINT: gateway.url, NEXUS_TEST_WORKSPACE: workspace },
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  const firstLine = first.stdout.split("\n").find((line) => line.startsWith("NEXUS_TEST_RESULT="));
  assert.ok(firstLine, first.stdout);
  const saved = JSON.parse(firstLine.slice("NEXUS_TEST_RESULT=".length)) as { taskId: string; reason: string; used: number };
  assert.equal(saved.reason, "TOOL_INVOCATION_BUDGET_EXHAUSTED");
  assert.equal(saved.used, 2);

  const store = new OperationStore(workspace);
  const operation = newOperation("op-tool-budget-process-restart", "Resume with an audited cap", [{ id: "unit", prompt: "Write five distinct files." }], [resource], Date.now());
  operation.units[0].agentTaskId = saved.taskId;
  store.save(operation);
  setOperationBudget(store, operation.id, { maxToolInvocationsPerUnit: 5 });

  const resumeRun = `
    import { AutonomousAgent } from ${agentModule};
    import { OperationStore } from ${JSON.stringify(new URL("../src/core/operation_runner_persistence.js", import.meta.url).href)};
    const workspace = process.env.NEXUS_TEST_WORKSPACE;
    const operation = new OperationStore(workspace).load(process.env.NEXUS_TEST_OPERATION);
    const cap = operation.policy.maxToolInvocationsPerUnit;
    const config = { endpoint: process.env.NEXUS_TEST_ENDPOINT, model: "m", maxSteps: 30, maxToolInvocations: cap, temperature: 0, workspace, shell: "bash", approvalMode: "auto", fullAccess: true };
    const agent = new AutonomousAgent(config, 1, undefined, { durable: true });
    agent.ui = new Proxy({}, { get: () => () => {} });
    try {
      await agent.recoverFromTaskState(process.env.NEXUS_TEST_TASK);
      agent.applyOperationToolInvocationCap(cap);
      const turn = await agent.runTurn("", undefined, { resume: true });
      console.log("NEXUS_TEST_RESULT=" + JSON.stringify({ cap: agent.getObjective()?.continuation.maxToolInvocations, used: agent.getObjective()?.execution?.toolInvocations, reason: turn.reason }));
    } finally { agent.shutdown(); }
  `;
  const second = await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", resumeRun], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NEXUS_TEST_ENDPOINT: gateway.url,
      NEXUS_TEST_WORKSPACE: workspace,
      NEXUS_TEST_TASK: saved.taskId,
      NEXUS_TEST_OPERATION: operation.id,
    },
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  const secondLine = second.stdout.split("\n").find((line) => line.startsWith("NEXUS_TEST_RESULT="));
  assert.ok(secondLine, second.stdout);
  const resumed = JSON.parse(secondLine.slice("NEXUS_TEST_RESULT=".length)) as { cap: number; used: number; reason?: string };
  assert.equal(resumed.cap, 5);
  assert.equal(resumed.used, 3);
  assert.notEqual(resumed.reason, "TOOL_INVOCATION_BUDGET_EXHAUSTED");
  assert.equal(fs.readFileSync(path.join(workspace, "process-resumed.txt"), "utf8"), "continued");
  assert.equal(request, 3);
});

test("raising the saved cap does not bypass inspection after an interrupted side effect", async () => {
  const appliedCaps: number[] = [];
  let modelTurns = 0;
  let boundTask = false;
  const agent = {
    durable: true,
    getTaskId: () => "task-after-unknown-tool",
    recoverFromTaskState: async () => ({
      success: true,
      state: { currentOperation: { toolName: "run_command", status: "interrupted", argsSummary: "deploy" } },
      obligationRecordPresent: true,
      interrupted: true,
      interruptedOperation: { toolName: "run_command", status: "interrupted", argsSummary: "deploy" },
      worktreeStatus: "none",
      candidateStatus: "no_candidate",
      invalidatedReceiptCount: 0,
      reconstructedStateSummary: { milestonesRecovered: 0, planPhasesRecovered: 0, messagesRecovered: 2, ephemeralPidsCleared: false, authorityResurrected: false },
      diagnostics: [],
    }),
    getMessages: () => [{ role: "system", content: "system" }],
    applyOperationToolInvocationCap: (cap: number) => { appliedCaps.push(cap); },
    setProviderRecoveryHooks: () => undefined,
    runTurn: async () => { modelTurns += 1; throw new Error("must not continue before inspection"); },
    shutdown: () => undefined,
  };
  const executor = new AgentWorkUnitExecutor({
    baseConfig: { workspace: "/tmp/workspace", endpoint: "http://127.0.0.1:1", model: "test-model" } as any,
    createAgent: () => agent as any,
  });
  const result = await executor.run({
    id: "unit",
    title: "Deployment",
    prompt: "Deploy the change",
    dependsOn: [],
    requires: {},
    status: "RUNNING",
    reroutes: [],
    runs: 1,
    unknownResumes: 0,
    modelsUsed: [],
    agentTaskId: "task-after-unknown-tool",
  } as any, {
    id: "primary",
    provider: "https://provider.invalid",
    endpoint: "https://provider.invalid/v1",
    model: "test-model",
    capabilities: ["tools"],
    rank: 0,
  } as any, {
    objective: "Deploy safely",
    operationId: "op-tool-budget-unknown",
    maxToolInvocations: 10,
    dependencies: [],
    bindAgentTask: () => { boundTask = true; },
    observeFailure: () => null,
    observeSuccess: () => undefined,
    shouldYield: () => false,
  } as any);

  assert.equal(result.kind, "failed");
  if (result.kind !== "failed") assert.fail("expected inspection gate");
  assert.equal(result.cause, "INTERRUPTED");
  assert.match(result.question, /may have partially run/);
  assert.deepEqual(appliedCaps, [], "the raised cap is not applied before the operator acknowledges the unknown effect");
  assert.equal(modelTurns, 0, "no model turn resumes the work before inspection");
  assert.equal(boundTask, false, "the executor does not bind a new execution before the inspection decision");
});

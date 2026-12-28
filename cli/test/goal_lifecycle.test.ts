import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GoalOrchestrator, goalStatus } from "../src/goal.js";
import { executeGoalCommand } from "../src/goal_command.js";
import { routeSlash } from "../src/slash/router.js";
import { findSlash } from "../src/slash/catalog.js";
import { replReadOnlyAllowed } from "../src/repl.js";
import { applyRequirementUpdates, createLedger } from "../src/core/objective.js";
import { newOperation } from "../src/core/operation.js";
import { beginCurrentInferenceSubmission, markCurrentInferenceSubmissionDispatched, OperationInferenceAdmissionError, settleCurrentInferenceSubmission } from "../src/core/inference_admission.js";
import { OperationStore, currentBootId, type WorkUnitExecutor } from "../src/core/operation_runner.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import type { HarnessConfig } from "../src/types.js";
import { TeamOrchestrator } from "../src/team.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const resource = (id: string, model: string): ResourceDescriptor => ({
  id,
  provider: "fixture",
  endpoint: `http://127.0.0.1:${id === "a" ? 1 : 2}/v1`,
  model,
  capabilities: ["tools"],
  qualifications: ["research", "architecture", "implementation", "verification", "review"],
  maxConcurrentUnits: 1,
  rank: 0,
});

function fixture() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-goal-workspace-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-goal-state-"));
  const config: HarnessConfig = {
    endpoint: "http://127.0.0.1:1/v1",
    model: "model-a",
    maxSteps: 4,
    temperature: 0,
    workspace,
    shell: "bash",
  };
  const store = new OperationStore(workspace, stateDir);
  return {
    workspace,
    stateDir,
    config,
    store,
    resources: [resource("a", "model-a"), resource("b", "model-b")],
    cleanup: () => {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

function acceptingExecutor(): WorkUnitExecutor {
  return {
    async run(unit) {
      return {
        kind: "completed",
        summary: unit.id === "review" ? "ACCEPT: observed the verified candidate" : `${unit.id} complete`,
        outcome: unit.id === "verify" ? "VERIFIED" : "COMPLETED",
        ...(unit.id === "verify" ? { verification: { command: "npm test", status: "PASSED", hasExecutedTests: true } } : {}),
      };
    },
  };
}

test("/goal is registered in the shared sidecar/TUI catalogue and read-only routing is explicit", async () => {
  const f = fixture();
  try {
    assert.equal(findSlash("goal")?.cancellable, true);
    assert.equal(replReadOnlyAllowed("goal", "status"), true);
    assert.equal(replReadOnlyAllowed("goal", "requirements R1"), true);
    assert.equal(replReadOnlyAllowed("goal", "requirements descope goal-1 R1 obsolete"), false);
    assert.equal(replReadOnlyAllowed("goal", "resume"), false);
    const host = { app: { getConfig: () => f.config } } as any;
    const routed = await routeSlash(host, "goal", "list", new AbortController().signal);
    assert.equal(routed.kind, "reply");
    assert.match(routed.output, /No goals/);
    const empty = await executeGoalCommand("", f.config);
    assert.equal(empty.success, false);
    assert.match(empty.output, /Usage: \/goal/);
  } finally {
    f.cleanup();
  }
});

test("a full goal uses the existing team DAG, waits for verification before independent review, and persists its objective ledger", async () => {
  const f = fixture();
  try {
    const orchestrator = new GoalOrchestrator(f.config, {
      store: f.store,
      executor: acceptingExecutor(),
      resources: f.resources,
      maxInProcessWaitMs: 10_000,
    });
    const result = await orchestrator.start("Implement a verified Unicode task: naïve path handling");
    assert.match(result.id, /^goal-/);
    assert.equal(result.operation.units.find((unit) => unit.id === "review")?.dependsOn.includes("verify"), true);
    assert.equal(result.operation.units.find((unit) => unit.id === "review")?.requires.independentOf?.includes("implement"), true);
    assert.equal(result.schedulerStatus, "COMPLETE");
    assert.equal(result.operation.status, "BLOCKED");
    assert.equal(result.status, "BLOCKED", "a successful scheduler outcome alone must not close the goal ledger");
    assert.match(result.reason ?? "", /Requirements remain open/);
    const task = f.store.manager.loadTaskState(result.id, f.workspace);
    assert.equal(task.objective?.objective, "Implement a verified Unicode task: naïve path handling");
    assert.equal(task.objective?.requirements[0]?.status, "open");
  } finally {
    f.cleanup();
  }
});

test("/goal persists the operator inference cap before executor dispatch and pauses at the cap", async () => {
  const f = fixture();
  f.config.operationPolicy = { maxInferenceCalls: 1, maxTotalTokens: 1_000, maxTotalActiveMs: 60_000 };
  let dispatches = 0;
  let denials = 0;
  try {
    const executor: WorkUnitExecutor = {
      async run(unit, _resource, context) {
        const currentGoalId = context.operationId;
        assert.ok(currentGoalId);
        const saved = f.store.load(currentGoalId);
        assert.equal(saved.policy.maxInferenceCalls, 1, "effective submission cap is durable before work dispatch");
        assert.equal(saved.policy.maxTotalTokens, 1_000, "effective token cap is durable before work dispatch");
        assert.equal(saved.policy.maxTotalActiveMs, 60_000, "effective active-time cap is durable before work dispatch");
        let admission;
        try {
          admission = beginCurrentInferenceSubmission(10, 10);
        } catch (error) {
          if (error instanceof OperationInferenceAdmissionError) denials += 1;
          throw error;
        }
        markCurrentInferenceSubmissionDispatched(admission.lease);
        dispatches += 1;
        settleCurrentInferenceSubmission(admission.lease, "response_received");
        try {
          beginCurrentInferenceSubmission(10, 10);
          assert.fail("a second provider request must be denied at the persisted submission cap");
        } catch (error) {
          if (error instanceof OperationInferenceAdmissionError) denials += 1;
          throw error;
        }
      },
    };
    const orchestrator = new GoalOrchestrator(f.config, {
      store: f.store,
      executor,
      resources: f.resources,
      maxInProcessWaitMs: 10_000,
    });
    const result = await orchestrator.start("Exercise the durable goal inference submission cap");
    const saved = f.store.load(result.id);
    assert.equal(dispatches, 1);
    assert.equal(denials, 1);
    assert.equal(saved.inferenceCalls, 1);
    assert.equal(saved.policy.maxInferenceCalls, 1);
    assert.equal(saved.policy.maxTotalTokens, 1_000);
    assert.equal(saved.policy.maxTotalActiveMs, 60_000);
    assert.equal(saved.tokenReservations, 20, "the estimate is reserved before the fake provider dispatch");
    assert.deepEqual(saved.pendingInferenceCalls, []);
    assert.equal(result.status, "PAUSED");
    assert.match(result.reason ?? "", /inference submission budget/i);
  } finally {
    f.cleanup();
  }
});

test("the initial objective ledger and operation publish together before goal work is dispatched", async () => {
  const f = fixture();
  const objective = "Recover the saved goal before beginning work";
  const manager = f.store.manager as any;
  const saveTaskState = manager.saveTaskState.bind(manager);
  let failInitialSave = true;
  let initialStateIncludedLedger = false;
  let executorCalls = 0;
  manager.saveTaskState = (...args: unknown[]) => {
    const task = args[0] as any;
    if (task.title?.startsWith("Operation: ")) {
      initialStateIncludedLedger = task.objective?.objective === objective && task.operation?.objective === objective;
      if (failInitialSave) throw new Error("injected initial goal persistence failure");
    }
    return saveTaskState(...args);
  };
  try {
    const executor: WorkUnitExecutor = {
      async run(unit) {
        executorCalls++;
        assert.equal(initialStateIncludedLedger, true, "the first durable operation record includes its objective ledger");
        const savedGoal = f.store.list().find((operation) => operation.id.startsWith("goal-"));
        assert.ok(savedGoal);
        assert.equal(f.store.manager.loadTaskState(savedGoal.id, f.workspace).objective?.objective, objective);
        return {
          kind: "completed",
          summary: unit.id === "review" ? "ACCEPT: persisted objective evidence" : `${unit.id} complete`,
          outcome: unit.id === "verify" ? "VERIFIED" : "COMPLETED",
          ...(unit.id === "verify" ? { verification: { command: "npm test", status: "PASSED", hasExecutedTests: true } } : {}),
        };
      },
    };
    const orchestrator = new GoalOrchestrator(f.config, {
      store: f.store,
      resources: f.resources,
      executor,
      maxInProcessWaitMs: 10_000,
    });

    await assert.rejects(orchestrator.start(objective), /injected initial goal persistence failure/);
    assert.equal(executorCalls, 0, "failed initial persistence prevents dispatch");
    assert.equal(f.store.list().some((operation) => operation.id.startsWith("goal-")), false, "no half-created goal is visible");

    failInitialSave = false;
    const result = await orchestrator.start(objective);
    assert.equal(initialStateIncludedLedger, true);
    assert.ok(executorCalls > 0);
    assert.equal(result.operation.units.every((unit) => unit.status === "COMPLETE"), true);
    assert.equal(result.status, "BLOCKED", "an atomically saved initial ledger does not close unaccepted requirements");
    assert.match(result.reason ?? "", /Requirements remain open/);
  } finally {
    manager.saveTaskState = saveTaskState;
    f.cleanup();
  }
});

test("a goal survives process death after atomic admission and resumes with its saved policy before provider dispatch", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-goal-admission-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const objective = "Persist the initial goal and effective policy before dispatch";
  const config = {
    endpoint: "",
    model: "fixture-model",
    maxSteps: 1,
    temperature: 0,
    workspace,
    shell: "bash",
    operationPolicy: { maxInferenceCalls: 1, maxTotalTokens: 100_000, maxTotalActiveMs: 600_000 },
  };
  let providerRequests = 0;
  let observedAtDispatch: { id: string; policy: typeof config.operationPolicy; objective?: string } | undefined;
  let observerError: unknown;
  const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404);
      response.end();
      return;
    }
    providerRequests++;
    try {
      const persisted = new OperationStore(workspace, path.join(stateDir, "tasks"), home)
        .list().find((operation) => operation.id.startsWith("goal-"));
      assert.ok(persisted, "the goal record exists before the resumed provider request");
      const task = new OperationStore(workspace, path.join(stateDir, "tasks"), home).manager.loadTaskState(persisted.id, workspace);
      observedAtDispatch = {
        id: persisted.id,
        policy: { ...persisted.policy },
        objective: task.objective?.objective,
      };
    } catch (error) {
      observerError = error;
    }
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "fixture stops after observing resumed goal dispatch", type: "invalid_api_key", code: "invalid_api_key" } }));
  });
  t.after(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  config.endpoint = `http://127.0.0.1:${address.port}/v1`;

  const executeScript = path.join(root, "goal-command.mjs");
  fs.writeFileSync(executeScript, `
    import { executeGoalCommand } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/goal_command.js")).href)};
    const config = JSON.parse(process.env.TEST_GOAL_CONFIG);
    const command = process.env.TEST_GOAL_ACTION === "start"
      ? process.env.TEST_GOAL_OBJECTIVE
      : "resume " + process.env.TEST_GOAL_ID;
    await executeGoalCommand(command, config);
  `);
  const crashPreload = path.join(root, "crash-after-goal-admission.mjs");
  fs.writeFileSync(crashPreload, `
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const save = OperationStore.prototype.save;
    let crashed = false;
    OperationStore.prototype.save = function(state, ...args) {
      const result = save.call(this, state, ...args);
      if (!crashed && state.id.startsWith("goal-") && state.objective === ${JSON.stringify(objective)} && state.activePid === process.pid) {
        crashed = true;
        process.kill(process.pid, "SIGKILL");
      }
      return result;
    };
  `);

  const runGoalProcess = async (action: "start" | "resume", goalId?: string, preload?: string, policy = config.operationPolicy) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(process.execPath, [
      "--import", "tsx",
      ...(preload ? ["--import", preload] : []),
      executeScript,
    ], {
      cwd: cliDir,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        NEXUS_STATE_DIR: stateDir,
        TEST_GOAL_CONFIG: JSON.stringify({ ...config, operationPolicy: policy }),
        TEST_GOAL_ACTION: action,
        TEST_GOAL_OBJECTIVE: objective,
        ...(goalId ? { TEST_GOAL_ID: goalId } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`goal command process exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 30_000);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });
  };

  const interrupted = await runGoalProcess("start", undefined, crashPreload);
  assert.equal(interrupted.signal, "SIGKILL", `goal admission must be durable before the injected crash\nstdout:\n${interrupted.stdout}\nstderr:\n${interrupted.stderr}`);
  assert.equal(providerRequests, 0, "no model request is sent before the initial goal save");

  const store = new OperationStore(workspace, path.join(stateDir, "tasks"), home);
  const admitted = store.list().find((operation) => operation.id.startsWith("goal-"));
  assert.ok(admitted, "the initial goal operation survives process death");
  assert.equal(admitted.objective, objective);
  assert.equal(admitted.policy.maxInferenceCalls, 1);
  assert.equal(admitted.policy.maxTotalTokens, 100_000);
  assert.equal(admitted.policy.maxTotalActiveMs, 600_000);
  assert.equal(store.manager.loadTaskState(admitted.id, workspace).objective?.objective, objective, "the objective ledger is committed with the operation");
  assert.equal(admitted.inferenceCalls, 0);

  const resumed = await runGoalProcess("resume", admitted.id, undefined, { maxInferenceCalls: 3, maxTotalTokens: 300_000, maxTotalActiveMs: 900_000 });
  assert.equal(resumed.signal, null, `explicit goal resume should settle normally\nstdout:\n${resumed.stdout}\nstderr:\n${resumed.stderr}`);
  assert.equal(observerError, undefined, String(observerError));
  assert.equal(providerRequests, 1, "only explicit resume sends a model request after the crash");
  assert.deepEqual(observedAtDispatch, {
    id: admitted.id,
    policy: admitted.policy,
    objective,
  }, "the request boundary reads the atomic goal and original policy after restart");
  const final = store.load(admitted.id);
  assert.notEqual(final.status, "COMPLETE", "the fixture's authentication error cannot become goal completion");
  assert.equal(final.inferenceCalls, 1);
  assert.equal(final.policy.maxInferenceCalls, 1);
});

test("a durably paused goal stays paused after process death and is not auto-resumed", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-goal-pause-restart-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const id = "goal-pause-restart";
  const objective = "Remain paused after a process restart";
  const config = { endpoint: "http://127.0.0.1:1/v1", model: "unused", maxSteps: 1, temperature: 0, workspace, shell: "bash" };
  const store = new OperationStore(workspace, path.join(stateDir, "tasks"), home);
  const operation = new TeamOrchestrator(config, { id, independentReview: true, resources: [] }).plan("full", objective);
  operation.status = "RUNNING";
  const boot = currentBootId();
  if (boot) operation.activeBootId = boot;
  operation.activePid = 99999999;
  operation.activeHost = os.hostname();
  store.save(operation);
  const task = store.manager.loadTaskState(id, workspace);
  task.objective = createLedger(objective);
  store.manager.saveTaskState(task);

  const command = path.join(root, "goal-command.mjs");
  fs.writeFileSync(command, `
    import { GoalOrchestrator } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/goal.js")).href)};
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const config = JSON.parse(process.env.TEST_GOAL_CONFIG);
    const store = new OperationStore(config.workspace, process.env.NEXUS_STATE_DIR + "/tasks", process.env.HOME);
    const calls = process.env.TEST_EXECUTOR_CALLS;
    const executor = { async run() { await import("node:fs").then(({ appendFileSync }) => appendFileSync(calls, "called\\n")); return { kind: "completed", summary: "unexpected execution", outcome: "COMPLETED" }; } };
    const goals = new GoalOrchestrator(config, { store, executor, resources: [] });
    if (process.env.TEST_GOAL_ACTION === "pause") await goals.pause(${JSON.stringify(id)});
    else process.stdout.write(JSON.stringify(goals.list().map((goal) => ({ id: goal.id, status: goal.status, pauseReason: goal.operation.pauseReason }))));
  `);
  const crashPreload = path.join(root, "crash-after-pause-save.mjs");
  fs.writeFileSync(crashPreload, `
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const save = OperationStore.prototype.save;
    let crashed = false;
    OperationStore.prototype.save = function(state, ...args) {
      const result = save.call(this, state, ...args);
      if (!crashed && state.id === ${JSON.stringify(id)} && state.status === "PAUSED" && state.pauseReason?.includes("no longer running")) {
        crashed = true;
        process.kill(process.pid, "SIGKILL");
      }
      return result;
    };
  `);
  const run = async (action: "pause" | "list", preload?: string) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(process.execPath, ["--import", "tsx", ...(preload ? ["--import", preload] : []), command], {
      cwd: cliDir,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), NEXUS_STATE_DIR: stateDir,
        TEST_GOAL_CONFIG: JSON.stringify(config), TEST_GOAL_ACTION: action, TEST_EXECUTOR_CALLS: path.join(root, "executor-calls") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`goal process exceeded 30 seconds\\nstdout:\\n${stdout}\\nstderr:\\n${stderr}`)); }, 30_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    });
  };

  const interrupted = await run("pause", crashPreload);
  assert.equal(interrupted.signal, "SIGKILL", `operator pause must be durable before the injected crash\\nstdout:\\n${interrupted.stdout}\\nstderr:\\n${interrupted.stderr}`);
  const persisted = store.load(id);
  assert.equal(persisted.status, "PAUSED");
  assert.match(persisted.pauseReason ?? "", /no longer running/);

  const restarted = await run("list");
  assert.equal(restarted.signal, null, `listing after restart should settle normally\\nstdout:\\n${restarted.stdout}\\nstderr:\\n${restarted.stderr}`);
  assert.deepEqual(JSON.parse(restarted.stdout), [{ id, status: "PAUSED", pauseReason: persisted.pauseReason }]);
  assert.equal(fs.existsSync(path.join(root, "executor-calls")), false, "a read-only restart/list does not dispatch work or auto-resume the goal");
});

test("a goal completes only with a closed requirement ledger, passing verifier and independent ACCEPT receipt", () => {
  const f = fixture();
  try {
    const team = new TeamOrchestrator(f.config, { id: "goal-accepted", independentReview: true, resources: f.resources });
    const operation = team.plan("full", "Implement the feature");
    operation.status = "COMPLETE";
    for (const unit of operation.units) {
      unit.status = "COMPLETE";
      unit.modelsUsed = unit.id === "review" ? ["model-b"] : ["model-a"];
      unit.result = {
        summary: unit.id === "review" ? "ACCEPT: verifier passed and evidence supports the feature" : `${unit.id} done`,
        completedAt: new Date().toISOString(),
        resourceId: "fixture",
        outcome: "COMPLETED",
        ...(unit.id === "verify" ? { verification: { command: "npm test", status: "PASSED", hasExecutedTests: true } } : {}),
      };
    }
    const ledger = createLedger("Implement the feature");
    const updated = applyRequirementUpdates(ledger, [{ id: "R1", status: "implemented", evidence: ["src/feature.ts changed"] }]);
    assert.equal(updated.ok, true);
    assert.equal(goalStatus(operation, ledger).status, "COMPLETE");

    operation.units.find((unit) => unit.id === "review")!.modelsUsed = ["model-a"];
    assert.equal(goalStatus(operation, ledger).status, "BLOCKED");
  } finally {
    f.cleanup();
  }
});

test("a goal cancelled through GoalOrchestrator stays cancelled after process death", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-goal-cancel-restart-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const id = "goal-cancel-restart";
  const objective = "Remain cancelled after a process restart";
  const config = { endpoint: "http://127.0.0.1:1/v1", model: "unused", maxSteps: 1, temperature: 0, workspace, shell: "bash" };
  const store = new OperationStore(workspace, path.join(stateDir, "tasks"), home);
  const operation = new TeamOrchestrator(config, { id, independentReview: true, resources: [] }).plan("full", objective);
  operation.status = "RUNNING";
  store.save(operation);
  const task = store.manager.loadTaskState(id, workspace);
  task.objective = createLedger(objective);
  store.manager.saveTaskState(task);

  const command = path.join(root, "goal-command.mjs");
  fs.writeFileSync(command, `
    import { GoalOrchestrator } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/goal.js")).href)};
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const config = JSON.parse(process.env.TEST_GOAL_CONFIG);
    const store = new OperationStore(config.workspace, process.env.NEXUS_STATE_DIR + "/tasks", process.env.HOME);
    const goals = new GoalOrchestrator(config, {
      store,
      resources: [],
      executor: { async run() { throw new Error("cancelled goal must not dispatch work"); } },
    });
    if (process.env.TEST_GOAL_ACTION === "cancel") await goals.cancel(${JSON.stringify(id)});
    else if (process.env.TEST_GOAL_ACTION === "resume") await goals.resume(${JSON.stringify(id)});
    else process.stdout.write(JSON.stringify(goals.list().map((goal) => ({ id: goal.id, status: goal.status }))));
  `);
  const crashPreload = path.join(root, "crash-after-cancel-save.mjs");
  fs.writeFileSync(crashPreload, `
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const save = OperationStore.prototype.save;
    let crashed = false;
    OperationStore.prototype.save = function(state, ...args) {
      const result = save.call(this, state, ...args);
      if (!crashed && state.id === ${JSON.stringify(id)} && state.status === "CANCELLED") {
        crashed = true;
        process.kill(process.pid, "SIGKILL");
      }
      return result;
    };
  `);
  const run = async (action: "cancel" | "list" | "resume", preload?: string) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(process.execPath, ["--import", "tsx", ...(preload ? ["--import", preload] : []), command], {
      cwd: cliDir,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        NEXUS_STATE_DIR: stateDir,
        TEST_GOAL_CONFIG: JSON.stringify(config),
        TEST_GOAL_ACTION: action,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`goal ${action} process exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 30_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    });
  };

  const cancelled = await run("cancel", crashPreload);
  assert.equal(cancelled.signal, "SIGKILL", `the process must die immediately after the cancellation save\nstdout:\n${cancelled.stdout}\nstderr:\n${cancelled.stderr}`);
  assert.equal(store.load(id).status, "CANCELLED", "the actual GoalOrchestrator cancellation is durable before process death");

  const listed = await run("list");
  assert.equal(listed.signal, null, `listing after restart should settle normally\nstdout:\n${listed.stdout}\nstderr:\n${listed.stderr}`);
  assert.deepEqual(JSON.parse(listed.stdout), [{ id, status: "CANCELLED" }]);

  const resumed = await run("resume");
  assert.notEqual(resumed.code, 0, "explicit resume must reject a cancelled goal");
  assert.match(resumed.stderr, /was cancelled and cannot be resumed/);
});

test("pause and resume preserve the same goal record and objective ledger", async () => {
  const f = fixture();
  try {
    const operation = newOperation("goal-pause-resume", "Continue safely", [{ id: "work", prompt: "work" }], f.resources, Date.now());
    f.store.save(operation);
    const task = f.store.manager.loadTaskState(operation.id, f.workspace);
    task.objective = createLedger(operation.objective);
    f.store.manager.saveTaskState(task);
    const orchestrator = new GoalOrchestrator(f.config, { store: f.store, executor: acceptingExecutor(), resources: f.resources });
    const paused = await orchestrator.pause(operation.id);
    assert.equal(paused.operation.status, "PAUSED");
    const resumed = await orchestrator.resume(operation.id);
    assert.equal(resumed.schedulerStatus, "COMPLETE");
    assert.equal(resumed.operation.status, "BLOCKED");
    assert.equal(f.store.manager.loadTaskState(operation.id, f.workspace).objective?.objective, operation.objective);
  } finally {
    f.cleanup();
  }
});

test("multiple eligible goals require an explicit id and descoping requires separate operator acceptance", async () => {
  const f = fixture();
  try {
    const first = newOperation("goal-one", "First goal", [{ id: "work", prompt: "work" }], f.resources, Date.now());
    const second = newOperation("goal-two", "Second goal", [{ id: "work", prompt: "work" }], f.resources, Date.now());
    for (const operation of [first, second]) {
      f.store.save(operation);
      const task = f.store.manager.loadTaskState(operation.id, f.workspace);
      task.objective = createLedger(operation.objective);
      f.store.manager.saveTaskState(task);
    }
    const orchestrator = new GoalOrchestrator(f.config, { store: f.store, resources: f.resources });
    assert.throws(() => orchestrator.resolveTarget(), /multiple active goals/);
    await orchestrator.pause("goal-one");
    const proposed = orchestrator.updateDescoping("descope", "R1", "The requirement is obsolete", "goal-one");
    assert.equal(proposed.requirements[0].status, "descoped");
    assert.equal(proposed.requirements[0].operatorAccepted, undefined);
    const accepted = orchestrator.updateDescoping("accept", "R1", undefined, "goal-one");
    assert.equal(accepted.requirements[0].operatorAccepted, true);
  } finally {
    f.cleanup();
  }
});

test("operator acceptance is saved to the selected work-unit requirement ledger", async () => {
  const f = fixture();
  try {
    const store = new OperationStore(f.workspace, path.join(f.stateDir, "tasks"));
    const operation = newOperation("goal-unit-accept", "Implement a verified feature", [{ id: "implement", prompt: "implement" }], f.resources, Date.now());
    operation.status = "BLOCKED";
    const unit = operation.units[0]!;
    unit.role = "implementer";
    unit.agentTaskId = "goal-unit-accept-implementer";
    store.save(operation);

    const parent = store.manager.loadTaskState(operation.id, f.workspace);
    parent.objective = createLedger(operation.objective);
    store.manager.saveTaskState(parent);
    const now = new Date().toISOString();
    const child = {
      schemaVersion: 1 as const,
      taskId: unit.agentTaskId,
      sessionId: unit.agentTaskId,
      id: unit.agentTaskId,
      title: "Goal implementer fixture",
      workspacePath: f.workspace,
      workspace: f.workspace,
      createdAt: now,
      updatedAt: now,
      status: "interrupted" as const,
      activePlan: [],
      milestones: [],
      validationReceipts: [],
      messages: [],
      objective: createLedger(operation.objective),
    };
    assert.equal(applyRequirementUpdates(child.objective, [
      { text: "Inspect the fixture", status: "implemented", evidence: ["read fixture"] },
    ]).ok, true);
    const seeded = applyRequirementUpdates(child.objective, [
      { text: "Constraint: preserve the fixed verifier", kind: "constraint", verifier: "make test", status: "implemented", evidence: ["verifier files unchanged"] },
    ]);
    assert.equal(seeded.ok, true);
    assert.equal(child.objective.requirements[2]?.id, "M2");
    assert.equal(child.objective.requirements[2]?.operatorAccepted, undefined);
    store.manager.saveTaskState(child);
    const orchestrator = new GoalOrchestrator(f.config, { store, executor: acceptingExecutor(), resources: f.resources });
    assert.throws(() => orchestrator.updateUnitRequirementAcceptance("M2", "missing-unit", operation.id), /no work unit/);
    assert.throws(() => orchestrator.updateUnitRequirementAcceptance("M9", unit.id, operation.id), /not eligible for operator acceptance/);
    assert.equal(store.manager.loadTaskState(unit.agentTaskId, f.workspace).objective?.requirements[2]?.operatorAccepted, undefined);

    const previousStateDir = process.env.NEXUS_STATE_DIR;
    process.env.NEXUS_STATE_DIR = f.stateDir;
    try {
      const accepted = await executeGoalCommand(`requirements accept ${operation.id} M2 ${unit.id}`, f.config);
      assert.equal(accepted.success, true, accepted.output);
      assert.match(accepted.output, /Operator acceptance recorded for M2 in work unit implement/);
      const listed = await executeGoalCommand(`requirements ${operation.id} ${unit.id}`, f.config);
      assert.equal(listed.success, true, listed.output);
      assert.match(listed.output, /M2 \[implemented, operator accepted\]/);
      assert.equal(store.manager.loadTaskState(unit.agentTaskId!, f.workspace).objective?.requirements[2]?.operatorAccepted, true);
      assert.equal(store.manager.loadTaskState(operation.id, f.workspace).objective?.requirements.some((requirement) => requirement.id === "M2"), false, "unit acceptance must not alter the parent ledger");
    } finally {
      if (previousStateDir === undefined) delete process.env.NEXUS_STATE_DIR;
      else process.env.NEXUS_STATE_DIR = previousStateDir;
    }
  } finally {
    f.cleanup();
  }
});

test("a stale goal from an earlier host boot resumes paused with a visible reason", async () => {
  const f = fixture();
  try {
    const boot = currentBootId();
    if (!boot) return; // environment cannot prove boot identity
    const team = new TeamOrchestrator(f.config, { id: "goal-stale-boot", independentReview: true, resources: f.resources });
    const operation = team.plan("full", "Resume safely after restart");
    operation.status = "RUNNING";
    operation.activeBootId = "old-boot-id";
    operation.activePid = 99999999;
    operation.activeHost = "old-host";
    f.store.save(operation);
    const task = f.store.manager.loadTaskState(operation.id, f.workspace);
    task.objective = createLedger(operation.objective);
    f.store.manager.saveTaskState(task);

    const orchestrator = new GoalOrchestrator(f.config, { store: f.store, executor: acceptingExecutor(), resources: f.resources });
    const listed = orchestrator.list().find((goal) => goal.id === operation.id);
    assert.equal(listed?.status, "PAUSED");
    assert.match(listed?.reason ?? "", /reboot|another host|no longer running/);

    const resumed = await orchestrator.resume(operation.id);
    // Completion still requires ledger closure/review/verifier; stale pause must not be silently auto-resumed.
    assert.equal(resumed.schedulerStatus, "COMPLETE");
    assert.equal(resumed.operation.status, "BLOCKED");
    assert.equal(resumed.status, "BLOCKED");
    assert.match(resumed.reason ?? "", /Requirements remain open/);
    const saved = f.store.load(operation.id);
    assert.notEqual(saved.activeBootId, "old-boot-id");
    assert.equal(saved.pauseReason, undefined);
  } finally {
    f.cleanup();
  }
});

test("a stale goal from an earlier same-boot process resumes paused with a visible reason", async () => {
  const f = fixture();
  try {
    const boot = currentBootId();
    const team = new TeamOrchestrator(f.config, { id: "goal-stale-pid", independentReview: true, resources: f.resources });
    const operation = team.plan("full", "Resume safely after process restart");
    operation.status = "RUNNING";
    if (boot) operation.activeBootId = boot;
    operation.activePid = 99999999; // dead pid on same host
    operation.activeHost = os.hostname();
    f.store.save(operation);
    const task = f.store.manager.loadTaskState(operation.id, f.workspace);
    task.objective = createLedger(operation.objective);
    f.store.manager.saveTaskState(task);

    const orchestrator = new GoalOrchestrator(f.config, { store: f.store, executor: acceptingExecutor(), resources: f.resources });
    const listed = orchestrator.list().find((goal) => goal.id === operation.id);
    assert.equal(listed?.status, "PAUSED");
    assert.match(listed?.reason ?? "", /no longer running/);

    const resumed = await orchestrator.resume(operation.id);
    assert.equal(resumed.schedulerStatus, "COMPLETE");
    assert.equal(resumed.operation.status, "BLOCKED");
    assert.equal(resumed.status, "BLOCKED");
    assert.match(resumed.reason ?? "", /Requirements remain open/);
    const saved = f.store.load(operation.id);
    assert.equal(saved.pauseReason, undefined);
  } finally {
    f.cleanup();
  }
});

test("goal pauses at a safe boundary when token budget cap is exhausted", async () => {
  const f = fixture();
  try {
    const team = new TeamOrchestrator(f.config, { id: "goal-budget-cap", independentReview: true, resources: f.resources });
    const operation = team.plan("full", "Respect token budgets");
    operation.policy.maxTotalTokens = 100;
    // Simulate prior agent work that already consumed the budget.
    operation.units[0].agentTaskId = "child-budget";
    operation.units[0].runs = 1;
    f.store.save(operation);
    const task = f.store.manager.loadTaskState(operation.id, f.workspace);
    task.objective = createLedger(operation.objective);
    f.store.manager.saveTaskState(task);
    const parentTask = f.store.manager.loadTaskState(operation.id, f.workspace);
    const child = structuredClone(parentTask);
    child.taskId = "child-budget";
    child.sessionId = "child-budget";
    child.id = "child-budget";
    child.tokenStats = { prompt: 60, completion: 50, total: 110, requests: 1, reportedRequests: 1, estimatedRequests: 0 };
    child.messages = [];
    child.createdAt = parentTask.createdAt;
    child.updatedAt = parentTask.updatedAt;
    f.store.manager.saveTaskState(child);

    const orchestrator = new GoalOrchestrator(f.config, { store: f.store, executor: acceptingExecutor(), resources: f.resources });
    const result = await orchestrator.resume(operation.id);
    assert.equal(result.status, "PAUSED");
    assert.match(result.reason ?? "", /token budget exhausted/i);
    assert.match(result.reason ?? "", /110 of 100/);
    assert.equal(result.usage?.maxTotalTokens, 100);
    assert.equal(result.usage?.totalTokens, 110);
    const saved = f.store.load(operation.id);
    assert.equal(saved.status, "PAUSED");
    assert.match(saved.pauseReason ?? "", /maxTotalTokens|token budget/i);
  } finally {
    f.cleanup();
  }
});

test("goal pauses before dispatch when prior child token accounting is unavailable", async () => {
  const f = fixture();
  let executions = 0;
  try {
    const team = new TeamOrchestrator(f.config, { id: "goal-budget-unknown", independentReview: true, resources: f.resources });
    const operation = team.plan("full", "Do not run past an unmeasured token budget");
    operation.policy.maxTotalTokens = 100;
    operation.units[0].agentTaskId = "child-budget-unknown";
    operation.units[0].runs = 1;
    f.store.save(operation);
    const task = f.store.manager.loadTaskState(operation.id, f.workspace);
    task.objective = createLedger(operation.objective);
    f.store.manager.saveTaskState(task);
    const parentTask = f.store.manager.loadTaskState(operation.id, f.workspace);
    const child = structuredClone(parentTask);
    child.taskId = "child-budget-unknown";
    child.sessionId = "child-budget-unknown";
    child.id = "child-budget-unknown";
    delete child.tokenStats;
    child.messages = [];
    child.createdAt = parentTask.createdAt;
    child.updatedAt = parentTask.updatedAt;
    f.store.manager.saveTaskState(child);

    const executor = acceptingExecutor();
    const run = executor.run.bind(executor);
    executor.run = async (unit, resource, context) => {
      executions++;
      return run(unit, resource, context);
    };
    const orchestrator = new GoalOrchestrator(f.config, { store: f.store, executor, resources: f.resources });
    const result = await orchestrator.resume(operation.id);
    assert.equal(result.status, "PAUSED");
    assert.match(result.reason ?? "", /token budget cannot be enforced|child token usage is unavailable/i);
    assert.equal(executions, 0, "no new child work starts while prior token consumption is unknown");
    assert.equal(result.usage?.tokenAccountingComplete, false);
    assert.equal(result.usage?.totalTokens, 0, "unmeasured usage is not fabricated as a positive or complete total");
    const saved = f.store.load(operation.id);
    assert.equal(saved.status, "PAUSED");
    assert.match(saved.pauseReason ?? "", /token usage is unavailable/i);
  } finally {
    f.cleanup();
  }
});

test("PA-3: repeated same-fingerprint unit failures block as NOT_CONVERGING (fingerprint stall, not turn count)", async () => {
  const f = fixture();
  try {
    let calls = 0;
    const executor: WorkUnitExecutor = {
      run: async () => {
        calls++;
        return {
          kind: "failed",
          cause: "EXECUTION_FAILED",
          reason: "same deterministic failure",
          question: "retry?",
          options: [{ label: "retry", action: { kind: "retry" } }],
        };
      },
    };
    const operation = newOperation("g-fp", "obj", [{ id: "u1", prompt: "work" }], f.resources, Date.now(), {
      maxConcurrentUnits: 1,
      maxRunsPerUnit: 10,
      maxStallsPerFingerprint: 3,
    });
    const { OperationRunner } = await import("../src/core/operation_runner.js");
    let runner = new OperationRunner(operation, { executor, persist: (s) => f.store.save(s) });
    let final = await runner.run();
    // Each failure blocks; operator retries - fingerprint count accumulates across retries.
    for (let i = 0; i < 5 && final.units[0].blocked?.decision.cause !== "NOT_CONVERGING"; i++) {
      const decision = final.units[0].blocked?.decision;
      const retry = decision?.options.find((o) => o.action.kind === "retry");
      if (!retry) break;
      runner.scheduler.resolve(decision!.id, retry.id);
      f.store.save(runner.state);
      runner = new OperationRunner(f.store.load(operation.id), { executor, persist: (s) => f.store.save(s) });
      final = await runner.run();
    }
    assert.equal(final.units[0].status, "BLOCKED");
    assert.equal(final.units[0].blocked?.decision.cause, "NOT_CONVERGING");
    assert.match(final.units[0].blocked?.reason ?? "", /fingerprint|stall/i);
    assert.equal(calls, 3, "should stop after fingerprint stall limit, not maxRunsPerUnit");
  } finally {
    f.cleanup();
  }
});

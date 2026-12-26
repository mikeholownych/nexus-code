import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BatchOrchestrator, batchStatus, parseBatchWords, readBatchSpecFile } from "../src/batch.js";
import { routeSlash } from "../src/slash/router.js";
import { findSlash } from "../src/slash/catalog.js";
import { replReadOnlyAllowed } from "../src/repl.js";
import { SidecarServer } from "../src/sidecar.js";
import { ApplicationCore } from "../src/core/app.js";
import { buildConfig } from "../src/config.js";
import { beginCurrentInferenceSubmission, markCurrentInferenceSubmissionDispatched, settleCurrentInferenceSubmission } from "../src/core/inference_admission.js";
import { OperationExistsError, OperationStore, type WorkUnitExecutor } from "../src/core/operation_runner.js";
import { STALE_PAUSE_PREFIX } from "../src/core/driver_identity.js";
import { newOperation } from "../src/core/operation.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import type { HarnessConfig } from "../src/types.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const resource: ResourceDescriptor = {
  id: "fixture",
  provider: "fixture",
  endpoint: "http://127.0.0.1:1/v1",
  model: "fixture-model",
  capabilities: ["tools"],
  rank: 0,
};

function workspaceFixture() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-batch-workspace-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-batch-state-"));
  const config: HarnessConfig = {
    endpoint: resource.endpoint,
    model: resource.model,
    maxSteps: 4,
    temperature: 0,
    workspace,
    shell: "bash",
  };
  return {
    workspace,
    config,
    store: new OperationStore(workspace, stateDir),
    cleanup: () => {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

test("batch argument parsing preserves quoted Unicode and escaped whitespace", () => {
  assert.deepEqual(parseBatchWords("run 'spec files/naïve plan.json'"), ["run", "spec files/naïve plan.json"]);
  assert.deepEqual(parseBatchWords("run spec\\ file.json"), ["run", "spec file.json"]);
  assert.throws(() => parseBatchWords("run 'unfinished"), /unclosed quote/);
  assert.throws(() => parseBatchWords("run trailing\\"), /trailing escape/);
});

test("batch specification file must resolve inside the workspace and parse as the existing operation format", () => {
  const fixture = workspaceFixture();
  try {
    fs.writeFileSync(path.join(fixture.workspace, "batch.json"), JSON.stringify({ objective: "check", units: [{ id: "one", prompt: "check" }] }));
    assert.equal((readBatchSpecFile("batch.json", fixture.workspace) as any).units[0].id, "one");
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-batch-outside-"));
    const outside = path.join(outsideDir, "batch.json");
    fs.writeFileSync(outside, "{}");
    try {
      assert.throws(() => readBatchSpecFile(outside, fixture.workspace), /outside the workspace/);
      fs.symlinkSync(outside, path.join(fixture.workspace, "escape.json"));
      assert.throws(() => readBatchSpecFile("escape.json", fixture.workspace), /outside the workspace/);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    fixture.cleanup();
  }
});

test("batch command is registered for the sidecar/TUI and read-only REPL commands cannot start work", async () => {
  const fixture = workspaceFixture();
  try {
    fs.writeFileSync(path.join(fixture.workspace, "spec.json"), JSON.stringify({ objective: "Inspect", units: [{ id: "read", prompt: "Inspect" }] }));
    const spec = findSlash("batch");
    assert.equal(spec?.cancellable, true);
    assert.equal(replReadOnlyAllowed("batch", "status"), true);
    assert.equal(replReadOnlyAllowed("batch", "validate spec.json"), true);
    assert.equal(replReadOnlyAllowed("batch", "run spec.json"), false);
    const host = { app: { getConfig: () => fixture.config } } as any;
    const result = await routeSlash(host, "batch", "validate spec.json", new AbortController().signal);
    assert.equal(result.kind, "reply");
    assert.equal(result.success, true);
    assert.match(result.output, /Batch specification is valid/);
  } finally {
    fixture.cleanup();
  }
});

test("batch runs sequentially by default and persists the operation record for status and recovery", async () => {
  const fixture = workspaceFixture();
  const calls: string[] = [];
  let active = 0;
  let maxActive = 0;
  const executor: WorkUnitExecutor = {
    async run(unit) {
      calls.push(unit.id);
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return { kind: "completed", summary: `${unit.id} done`, outcome: "NOT_REQUIRED" };
    },
  };
  try {
    const runner = new BatchOrchestrator(fixture.config, { store: fixture.store, executor, resources: [resource] });
    const result = await runner.run({
      id: "sequential",
      objective: "Complete two independent checks",
      units: [
        { id: "first", prompt: "first" },
        { id: "second", prompt: "second" },
      ],
    });
    assert.equal(result.id, "batch-sequential");
    assert.equal(result.status, "COMPLETE");
    assert.equal(maxActive, 1);
    assert.deepEqual(calls, ["first", "second"]);
    assert.equal(fixture.store.load(result.id).status, "COMPLETE");
    assert.equal(runner.results(result.id).status, "COMPLETE");
    assert.equal(batchStatus(result.operation), "COMPLETE");
  } finally {
    fixture.cleanup();
  }
});

test("batch persists configured operation budgets before executor dispatch", async () => {
  const fixture = workspaceFixture();
  fixture.config.operationPolicy = { maxInferenceCalls: 1, maxTotalTokens: 1_000, maxTotalActiveMs: 60_000 };
  let dispatches = 0;
  const executor: WorkUnitExecutor = {
    async run(_unit, _resource, context) {
      assert.ok(context.operationId);
      const saved = fixture.store.load(context.operationId);
      assert.equal(saved.policy.maxInferenceCalls, 1);
      assert.equal(saved.policy.maxTotalTokens, 1_000);
      assert.equal(saved.policy.maxTotalActiveMs, 60_000);
      const admission = beginCurrentInferenceSubmission(10, 10);
      markCurrentInferenceSubmissionDispatched(admission.lease);
      dispatches++;
      settleCurrentInferenceSubmission(admission.lease, "response_received");
      return { kind: "completed", summary: "bounded fixture request settled", outcome: "NOT_REQUIRED" };
    },
  };
  try {
    const runner = new BatchOrchestrator(fixture.config, { store: fixture.store, executor, resources: [resource] });
    const result = await runner.run({
      id: "budgeted",
      objective: "Persist limits before batch work begins",
      units: [{ id: "one", prompt: "one" }],
    });

    const saved = fixture.store.load(result.id);
    assert.equal(dispatches, 1);
    assert.equal(saved.inferenceCalls, 1);
    assert.equal(saved.tokenReservations, 20);
    assert.equal(saved.policy.maxInferenceCalls, 1);
    assert.equal(saved.policy.maxTotalTokens, 1_000);
    assert.equal(saved.policy.maxTotalActiveMs, 60_000);
    assert.equal(result.status, "PAUSED");
    assert.match(saved.pauseReason ?? "", /token budget cannot be enforced because child token usage is unavailable/i);
  } finally {
    fixture.cleanup();
  }
});

test("batch admission survives process death and explicit resume uses its saved policy before provider dispatch", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-batch-admission-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const operationId = "batch-admission-crash";
  const specPath = path.join(workspace, "batch.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: "admission-crash",
    objective: "Keep batch admission and limits across a process restart",
    units: [{ id: "one", prompt: "Perform one bounded check." }],
  }));
  const config: HarnessConfig = {
    endpoint: "",
    model: "fixture-model",
    maxSteps: 1,
    temperature: 0,
    workspace,
    shell: "bash",
    operationPolicy: { maxInferenceCalls: 1, maxTotalTokens: 100_000, maxTotalActiveMs: 600_000 },
  };
  let providerRequests = 0;
  let observedAtDispatch: { id: string; policy: unknown; objective: string; status: string } | undefined;
  let observerError: unknown;
  const store = new OperationStore(workspace, path.join(stateDir, "tasks"), home);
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
      const persisted = store.load(operationId);
      observedAtDispatch = {
        id: persisted.id,
        policy: { ...persisted.policy },
        objective: persisted.objective,
        status: persisted.status,
      };
    } catch (error) {
      observerError = error;
    }
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "fixture stops after observing resumed batch dispatch", type: "invalid_api_key", code: "invalid_api_key" } }));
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

  const executeScript = path.join(root, "batch-command.mjs");
  fs.writeFileSync(executeScript, `
    import { executeBatchCommand } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/batch_command.js")).href)};
    const config = JSON.parse(process.env.TEST_BATCH_CONFIG);
    const command = process.env.TEST_BATCH_ACTION === "start" ? "run batch.json" : "resume " + process.env.TEST_BATCH_ID;
    await executeBatchCommand(command, config);
  `);
  const crashPreload = path.join(root, "crash-after-batch-admission.mjs");
  fs.writeFileSync(crashPreload, `
    import fs from "node:fs";
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const save = OperationStore.prototype.save;
    let crashed = false;
    OperationStore.prototype.save = function(state, ...args) {
      const result = save.call(this, state, ...args);
      fs.appendFileSync(${JSON.stringify(path.join(root, "save-observations.jsonl"))}, JSON.stringify({ id: state.id, status: state.status, activeSinceMs: state.activeSinceMs, activePid: state.activePid, processPid: process.pid }) + "\\n");
      if (!crashed && state.id === ${JSON.stringify(operationId)} && state.status === "RUNNING" && state.activeSinceMs !== undefined && state.activePid === process.pid) {
        crashed = true;
        process.kill(process.pid, "SIGKILL");
      }
      return result;
    };
  `);

  const runBatchProcess = async (action: "start" | "resume", preload?: string, policy = config.operationPolicy) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(process.execPath, ["--import", "tsx", ...(preload ? ["--import", preload] : []), executeScript], {
      cwd: cliDir,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        NEXUS_STATE_DIR: stateDir,
        TEST_BATCH_CONFIG: JSON.stringify({ ...config, operationPolicy: policy }),
        TEST_BATCH_ACTION: action,
        TEST_BATCH_ID: operationId,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`batch command process exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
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

  const interrupted = await runBatchProcess("start", crashPreload);
  const observationsPath = path.join(root, "save-observations.jsonl");
  assert.equal(interrupted.signal, "SIGKILL", `the crash must follow durable batch admission; observations=${fs.existsSync(observationsPath) ? fs.readFileSync(observationsPath, "utf8") : "none"}\nstdout:\n${interrupted.stdout}\nstderr:\n${interrupted.stderr}`);
  assert.equal(providerRequests, 0, "no inference POST occurs before the admission crash");
  const admitted = store.load(operationId);
  assert.equal(admitted.status, "RUNNING");
  assert.equal(admitted.objective, "Keep batch admission and limits across a process restart");
  assert.equal(admitted.inferenceCalls, 0);
  assert.equal(admitted.policy.maxInferenceCalls, 1);
  assert.equal(admitted.policy.maxTotalTokens, 100_000);
  assert.equal(admitted.policy.maxTotalActiveMs, 600_000);

  const resumed = await runBatchProcess("resume", undefined, { maxInferenceCalls: 3, maxTotalTokens: 300_000, maxTotalActiveMs: 900_000 });
  assert.equal(resumed.signal, null, `explicit batch resume should settle normally\nstdout:\n${resumed.stdout}\nstderr:\n${resumed.stderr}`);
  assert.equal(observerError, undefined, String(observerError));
  assert.equal(providerRequests, 1, "only explicit resume dispatches an inference POST after the crash");
  assert.deepEqual(observedAtDispatch, {
    id: operationId,
    policy: admitted.policy,
    objective: admitted.objective,
    status: "RUNNING",
  }, "the provider boundary reads the original durable batch and effective policy");
  const final = store.load(operationId);
  assert.notEqual(final.status, "COMPLETE", "an authentication error cannot become batch completion");
  assert.equal(final.inferenceCalls, 1);
  assert.equal(final.policy.maxInferenceCalls, 1);
});

test("cancelling an active batch preserves its durable cancelled status", async () => {
  const fixture = workspaceFixture();
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const executor: WorkUnitExecutor = {
    async run(_unit, _resource, context) {
      entered();
      await new Promise<void>((resolve) => context.signal?.addEventListener("abort", () => resolve(), { once: true }));
      return { kind: "cancelled" };
    },
  };
  try {
    const runner = new BatchOrchestrator(fixture.config, {
      store: fixture.store,
      executor,
      resources: [resource],
      signal: controller.signal,
    });
    const running = runner.run({ id: "cancel-me", objective: "Wait for cancellation", units: [{ id: "one", prompt: "wait" }] });
    await started;
    controller.abort();
    const result = await running;
    assert.equal(result.status, "CANCELLED");
    assert.equal(fixture.store.load(result.id).status, "CANCELLED");
  } finally {
    fixture.cleanup();
  }
});

test("a batch remains cancelled after process death and resumes only after an explicit command", { timeout: 60_000 }, async () => {
  const fixture = workspaceFixture();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-batch-cancel-home-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-batch-cancel-state-"));
  const store = new OperationStore(fixture.workspace, stateDir, home);
  const id = "batch-cancel-restart";
  const executorCalls = path.join(fixture.workspace, "executor-calls");
  const command = path.join(fixture.workspace, "batch-command.mjs");
  const crashPreload = path.join(fixture.workspace, "crash-after-cancel-save.mjs");
  const operation = newOperation(id, "Remain cancelled across restart", [{ id: "work", prompt: "work" }], [resource], Date.now());
  store.save(operation);
  fs.writeFileSync(command, `
    import { appendFileSync } from "node:fs";
    import { BatchOrchestrator } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/batch.js")).href)};
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const config = JSON.parse(process.env.TEST_BATCH_CONFIG);
    const store = new OperationStore(config.workspace, process.env.TEST_BATCH_STATE, process.env.HOME);
    const executor = { async run() {
      appendFileSync(process.env.TEST_EXECUTOR_CALLS, "called\\n");
      return { kind: "completed", summary: "explicitly resumed", outcome: "NOT_REQUIRED" };
    } };
    const batch = new BatchOrchestrator(config, { store, executor, resources: [JSON.parse(process.env.TEST_BATCH_RESOURCE)] });
    const action = process.env.TEST_BATCH_ACTION;
    if (action === "cancel") await batch.cancel(${JSON.stringify(id)});
    else if (action === "resume") await batch.resume(${JSON.stringify(id)});
    else process.stdout.write(JSON.stringify(batch.list().map((item) => ({ id: item.id, status: item.status }))));
  `);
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
        TEST_BATCH_CONFIG: JSON.stringify(fixture.config),
        TEST_BATCH_STATE: stateDir,
        TEST_BATCH_RESOURCE: JSON.stringify(resource),
        TEST_BATCH_ACTION: action,
        TEST_EXECUTOR_CALLS: executorCalls,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`batch ${action} process exceeded 30 seconds\\nstdout:\\n${stdout}\\nstderr:\\n${stderr}`));
      }, 30_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    });
  };

  try {
    const cancelled = await run("cancel", crashPreload);
    assert.equal(cancelled.signal, "SIGKILL", `the process must stop after the durable cancellation save\\nstdout:\\n${cancelled.stdout}\\nstderr:\\n${cancelled.stderr}`);
    assert.equal(store.load(id).status, "CANCELLED", "cancellation is persisted before process death");

    const listed = await run("list");
    assert.equal(listed.signal, null, `listing after restart should settle normally\\nstdout:\\n${listed.stdout}\\nstderr:\\n${listed.stderr}`);
    assert.deepEqual(JSON.parse(listed.stdout), [{ id, status: "CANCELLED" }]);
    assert.equal(fs.existsSync(executorCalls), false, "restart and listing must not dispatch the cancelled batch");

    const resumed = await run("resume");
    assert.equal(resumed.signal, null, `explicit resume should settle normally\\nstdout:\\n${resumed.stdout}\\nstderr:\\n${resumed.stderr}`);
    assert.equal(resumed.code, 0, `explicit resume should complete the batch\\nstderr:\\n${resumed.stderr}`);
    assert.equal(store.load(id).status, "COMPLETE");
    assert.equal(fs.readFileSync(executorCalls, "utf8"), "called\n", "work runs once, only after explicit resume");
  } finally {
    fixture.cleanup();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("pause is durable and resume continues the same batch", async () => {
  const fixture = workspaceFixture();
  const executor: WorkUnitExecutor = {
    async run() {
      return { kind: "completed", summary: "done", outcome: "NOT_REQUIRED" };
    },
  };
  try {
    const runner = new BatchOrchestrator(fixture.config, { store: fixture.store, executor, resources: [resource] });
    const operation = newOperation("batch-pause-me", "Pause and resume", [{ id: "one", prompt: "work" }], [resource], Date.now());
    fixture.store.save(operation);
    const paused = await runner.pause(operation.id);
    assert.equal(paused.status, "PAUSED");
    assert.equal(fixture.store.load(operation.id).status, "PAUSED");
    const resumed = await runner.resume(operation.id);
    assert.equal(resumed.status, "COMPLETE");
    assert.equal(fixture.store.load(operation.id).status, "COMPLETE");
  } finally {
    fixture.cleanup();
  }
});

test("a paused batch cancels under its operation lock without dispatching work", async () => {
  const fixture = workspaceFixture();
  let runs = 0;
  const executor: WorkUnitExecutor = {
    async run() {
      runs += 1;
      return { kind: "completed", summary: "unexpected", outcome: "NOT_REQUIRED" };
    },
  };
  try {
    const runner = new BatchOrchestrator(fixture.config, { store: fixture.store, executor, resources: [resource] });
    const operation = newOperation("batch-paused-cancel", "Cancel without dispatch", [{ id: "one", prompt: "work" }], [resource], Date.now());
    fixture.store.save(operation);
    await runner.pause(operation.id);

    const cancelled = await runner.cancel(operation.id);
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(fixture.store.load(operation.id).status, "CANCELLED");
    assert.equal((await runner.cancel(operation.id)).status, "CANCELLED");
    assert.equal(runs, 0);
  } finally {
    fixture.cleanup();
  }
});

test("explicit batch resume clears a persisted stale-driver pause before dispatch", async () => {
  const fixture = workspaceFixture();
  let runs = 0;
  const executor: WorkUnitExecutor = {
    async run() {
      runs += 1;
      return { kind: "completed", summary: "recovered", outcome: "NOT_REQUIRED" };
    },
  };
  try {
    const operation = newOperation("batch-stale-resume", "Resume after stale driver review", [{ id: "one", prompt: "work" }], [resource], Date.now());
    operation.status = "PAUSED";
    operation.pauseReason = `${STALE_PAUSE_PREFIX} prior driver stopped; operator reviewed and chose to resume.`;
    fixture.store.save(operation);

    const runner = new BatchOrchestrator(fixture.config, { store: fixture.store, executor, resources: [resource] });
    const resumed = await runner.resume(operation.id);

    assert.equal(resumed.status, "COMPLETE");
    assert.equal(fixture.store.load(operation.id).pauseReason, undefined);
    assert.equal(runs, 1, "the explicit resume should dispatch the pending unit exactly once");
  } finally {
    fixture.cleanup();
  }
});

test("a batch with completed and blocked required work is partial, never complete", () => {
  const fixture = workspaceFixture();
  try {
    const operation = {
      schemaVersion: 2,
      id: "batch-partial",
      objective: "Two required tasks",
      status: "BLOCKED",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      units: [
        { id: "done", title: "Done", prompt: "Done", dependsOn: [], requires: {}, status: "COMPLETE", reroutes: [], runs: 1, unknownResumes: 0, modelsUsed: [], result: { summary: "done", completedAt: new Date(0).toISOString(), resourceId: "fixture", outcome: "NOT_REQUIRED" } },
        { id: "blocked", title: "Blocked", prompt: "Blocked", dependsOn: [], requires: {}, status: "BLOCKED", reroutes: [], runs: 1, unknownResumes: 0, modelsUsed: [], blocked: { since: new Date(0).toISOString(), reason: "verification failed", decision: { id: "blocked#1", unitId: "blocked", cause: "EXECUTION_FAILED", question: "Retry?", options: [] } } },
      ],
      resources: [resource],
      conditions: [],
      events: [],
      policy: { maxWaitMs: 1000, unknownResumeBudget: 0, maxRunsPerUnit: 1, minWaitMs: 1 },
    } as any;
    assert.equal(batchStatus(operation), "PARTIAL");
  } finally {
    fixture.cleanup();
  }
});

test("isolated batch run does not leave an orphaned integration worktree when driveOperation admission fails", async () => {
  const fixture = workspaceFixture();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: fixture.workspace });
    execFileSync("git", ["-c", "user.name=Batch Test", "-c", "user.email=batch@example.invalid", "commit", "--allow-empty", "--quiet", "-m", "base"], { cwd: fixture.workspace });
    fixture.config.authoritativeVerifierCommand = "true";

    // Pre-create an operation with the same id so driveOperation refuses admission under lock.
    const existing = newOperation("batch-dup-isolated", "Already exists", [{ id: "one", prompt: "done" }], [resource], Date.now());
    fixture.store.save(existing);

    const executor: WorkUnitExecutor = {
      async run() {
        throw new Error("executor must not run when admission fails");
      },
    };
    const runner = new BatchOrchestrator(fixture.config, { store: fixture.store, executor, resources: [resource] });
    await assert.rejects(
      () => runner.run({
        id: "batch-dup-isolated",
        objective: "Should fail admission before creating integration worktree",
        git: { isolate: true },
        units: [{ id: "one", prompt: "Implement change", acceptanceCriteria: ["Change is verified."] }],
      }),
      OperationExistsError,
    );

    assert.equal(
      fs.existsSync(path.join(fixture.workspace, ".nexus", "worktrees", "batch-dup-isolated")),
      false,
      "no integration worktree should be created when driveOperation admission fails",
    );
    const branches = execFileSync("git", ["branch", "--list", "nexus/batch-dup-isolated/*"], { cwd: fixture.workspace, encoding: "utf8" }).trim();
    assert.equal(branches, "", "no integration branch should be created when driveOperation admission fails");
  } finally {
    fixture.cleanup();
  }
});

test("a read-only sidecar session inspects batches and never starts, resumes or cancels one", async () => {
  const fixture = workspaceFixture();
  try {
    fs.writeFileSync(path.join(fixture.workspace, "spec.json"), JSON.stringify({ objective: "Inspect", units: [{ id: "read", prompt: "Inspect" }] }));
    const events: any[] = [];
    const server = new SidecarServer({
      app: new ApplicationCore(buildConfig({ workspace: fixture.workspace, model: "test-model", endpoint: "http://127.0.0.1:1/v1", approvalMode: "read-only" })),
      write: (line) => { for (const entry of line.split("\n").filter(Boolean)) events.push(JSON.parse(entry)); },
      mode: "read-only",
    });
    const send = async (id: string, args: string) => {
      await server.handleLine(JSON.stringify({ v: 1, type: "slash", id, command: "batch", args }));
      for (let i = 0; i < 200; i++) {
        const hit = events.find((event) => event.type === "slash.result" && event.id === id);
        if (hit) return hit;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`no result for /batch ${args}`);
    };
    assert.match((await send("s1", "validate spec.json")).output, /Batch specification is valid/);
    assert.doesNotMatch((await send("s2", "list")).output, /disabled/);
    for (const [index, args] of ["run spec.json", "resume batch-1", "cancel batch-1"].entries()) {
      const refused = await send(`r${index}`, args);
      assert.equal(refused.success, false);
      assert.match(refused.output, /disabled while the session is in read-only mode/);
    }
    assert.deepEqual(new OperationStore(fixture.workspace).list(), []);
  } finally {
    fixture.cleanup();
  }
});

import { test } from "node:test";
import { testRemotePolicy } from "./helpers/remote_policy_fixture.js";
import { remotePolicyDigest } from "../src/core/remote_execution_policy.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { newOperation } from "../src/core/operation.js";
import { OperationStore } from "../src/core/operation_runner_persistence.js";
import { RemoteExecutionStore } from "../src/core/remote_execution_store.js";
import { bindRemoteRequest } from "../src/core/remote_execution_binding.js";
import { UnsupportedOperationSchemaError, migrateOperationState } from "../src/core/operation_schema.js";
import { admitVerifiedGoal } from "../src/goal_runtime.js";
import { createGoalRecord, reduceGoalEvent } from "../src/goal_reducer.js";
import { createLedger } from "../src/core/objective.js";
import { makeRepo } from "./helpers/fixtures.js";

for (const [write, kept] of [
  ["intent", { phase: "intent", owner: undefined, cancelRequested: false }],
  ["claim", { phase: "submission_possible", owner: "worker-owner", cancelRequested: false }],
  ["cancel", { phase: "intent", owner: undefined, cancelRequested: true }],
] as const) test(`goal publication cannot erase a concurrent remote ${write}`, async t => {
  const { spawn } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nxe-goal-race-"));
  const workspace = makeRepo();
  const tasks = path.join(root, "tasks");
  const id = "goal-12345678-1234-1234-1234-123456789abc";
  const ledger = createLedger("Fix fixture");
  const admission = admitVerifiedGoal({ goalId: id, sessionId: "session-fixture", objective: "Fix fixture",
    workspace, ledger, verify: ["npm test"], bounds: { checkTimeoutMs: 60000 }, maxAllowedTokens: 100000 });
  assert.ok(admission.ok);
  const record = createGoalRecord(admission.contract, { driverGeneration: 1 });
  const store = new OperationStore(workspace, tasks, root);
  store.save(newOperation(id, "Fix fixture", [{ id: "unit", prompt: "test" }],
    [{ id: "local", provider: "https://example.invalid", endpoint: "https://example.invalid/v1", model: "test", capabilities: ["tools"], rank: 0 }], 1000), ledger, record);
  const binding = bindRemoteRequest({ operationId: "remote-1", attemptId: "attempt-1", leaseEpoch: 1,
    backendId: "backend", endpointId: "endpoint", workerId: "worker", workspaceId: "workspace",
    candidateId: "c".repeat(64), policyDigest: remotePolicyDigest(testRemotePolicy("workspace")),
    profileDigest: "b".repeat(64), tool: "run_command", args: { command: "echo test" }, deadlineMs: 5000 });
  if (write !== "intent") assert.equal(new RemoteExecutionStore(store, id).intent(binding), "created");
  const child = spawn(process.execPath, ["--import", "tsx", new URL("./helpers/goal_remote_write_worker.ts", import.meta.url).pathname,
    workspace, tasks, root, id, JSON.stringify(binding), write], { stdio: "ignore" });
  let finished = false;
  const exit = new Promise<number | null>(resolve => {
    child.once("exit", code => { finished = true; resolve(code); });
    child.once("error", () => { finished = true; resolve(null); });
  });
  t.after(async () => {
    if (!finished) child.kill("SIGTERM");
    await exit;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const wait = async (name: string) => {
    const deadline = Date.now() + 120_000;
    while (!fs.existsSync(path.join(root, name)) && !finished && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(fs.existsSync(path.join(root, name)), `worker barrier ${name}`);
  };
  await wait("ready");
  const load = store.manager.loadTaskState.bind(store.manager);
  let armed = true;
  store.manager.loadTaskState = (...args: Parameters<typeof load>) => {
    const state = load(...args);
    if (armed) {
      armed = false;
      fs.writeFileSync(path.join(root, "go"), "");
      const deadline = Date.now() + 120_000;
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(path.join(root, "decision")) && !fs.existsSync(path.join(root, "failed")) && Date.now() < deadline)
        Atomics.wait(pause, 0, 0, 10);
      const failed = path.join(root, "failed");
      assert.ok(fs.existsSync(path.join(root, "decision")), `worker must attempt the guarded write${fs.existsSync(failed) ? `: ${fs.readFileSync(failed, "utf8")}` : ""}`);
    }
    return state;
  };
  const transition = reduceGoalEvent(record, { type: "start_planning", driverGeneration: record.driverGeneration });
  assert.equal(transition.accepted, true);
  try { store.saveGoalJournal(id, transition.record); }
  finally { store.manager.loadTaskState = load; fs.writeFileSync(path.join(root, "continue"), ""); }
  assert.equal(await exit, 0);
  const row = new RemoteExecutionStore(store, id).read(binding);
  assert.deepEqual({ phase: row?.phase, owner: row?.owner, cancelRequested: row?.cancelRequested }, kept,
    `goal publication must preserve the concurrent ${write}`);
});

import type { ChildProcess } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";

function waitMessage(child: ChildProcess): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("Worker message timed out")), 30_000);
    const onMessage = (message: unknown) => finish(undefined, message);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish(new Error(`Worker exited: ${code ?? signal}`));
    const onError = (error: Error) => finish(error);
    function finish(error?: Error, value?: unknown) {
      clearTimeout(timer);
      child.off("message", onMessage); child.off("exit", onExit); child.off("error", onError);
      if (error) reject(error); else resolve(value);
    }
    child.once("message", onMessage); child.once("exit", onExit); child.once("error", onError);
  });
}

function fixture(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nxe-store-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const store = new OperationStore(workspace, path.join(root, "tasks"), root);
  store.save(newOperation("parent", "Test durable execution", [{ id: "unit", prompt: "Test" }],
    [{ id: "local", provider: "https://example.invalid", endpoint: "https://example.invalid/v1", model: "test", capabilities: ["tools"], rank: 0 }], 1000));
  const request = { operationId: "remote-1", attemptId: "attempt-1", leaseEpoch: 1,
    backendId: "backend", endpointId: "endpoint", workerId: "worker", workspaceId: "workspace",
    candidateId: "c".repeat(64), policyDigest: remotePolicyDigest(testRemotePolicy("workspace")), profileDigest: "b".repeat(64),
    tool: "run_command", args: { command: "echo test" }, deadlineMs: 5000 };
  const binding = bindRemoteRequest(request);
  return { root, workspace, store, binding, request, journal: new RemoteExecutionStore(store, "parent") };
}

test("intent and dispatch ownership survive reopening; missing status cannot steal the claim", t => {
  const f = fixture(t);
  assert.equal(f.journal.intent(f.binding), "created");
  const second = new RemoteExecutionStore(new OperationStore(f.workspace, path.join(f.root, "tasks"), f.root), "parent");
  assert.equal(second.intent(f.binding), "existing");
  assert.equal(second.read(f.binding)?.phase, "intent");
  assert.equal(f.journal.claim(f.binding, "owner-a"), true);
  second.observe(f.binding, undefined);
  assert.equal(second.claim(f.binding, "owner-b"), false);
  assert.equal(second.read(f.binding)?.owner, "owner-a");
  assert.equal(second.read(f.binding)?.reconciliationRequired, true);
});

test("an unrecognized schema 28 without the remote extension is preserved as unsupported", t => {
  const f = fixture(t);
  const file = f.store.manager.getStateFilePath("parent");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.operation.schemaVersion = 28;
  fs.writeFileSync(file, JSON.stringify(raw));
  const before = fs.readFileSync(file);
  assert.throws(() => migrateOperationState(raw.operation), UnsupportedOperationSchemaError);
  assert.throws(() => f.store.load("parent"), UnsupportedOperationSchemaError);
  assert.throws(() => f.store.save(newOperation("parent", "test", [{ id: "unit", prompt: "test" }],
    [{ id: "local", provider: "https://example.invalid", endpoint: "https://example.invalid/v1", model: "test", capabilities: ["tools"], rank: 0 }], 1000)),
    UnsupportedOperationSchemaError);
  assert.deepEqual(fs.readFileSync(file), before);
});

test("observations are monotone and conflicting terminal evidence blocks acceptance", t => {
  const f = fixture(t);
  f.journal.intent(f.binding);
  f.journal.claim(f.binding, "owner-a");
  const status = (state: string) => ({ ...f.binding, state });
  f.journal.observe(f.binding, status("running"));
  f.journal.observe(f.binding, status("completed"));
  f.journal.observe(f.binding, status("running"));
  assert.equal(f.journal.read(f.binding)?.phase, "terminal");
  assert.equal(f.journal.read(f.binding)?.terminal, "completed");
  f.journal.observe(f.binding, status("completed"));
  f.journal.observe(f.binding, status("failed"));
  assert.equal(f.journal.read(f.binding)?.terminal, "completed");
  assert.equal(f.journal.read(f.binding)?.conflict, true);
  assert.equal(f.journal.read(f.binding)?.reconciliationRequired, true);
});

test("changed bindings, stale epochs and unauthorized owners cannot advance state", t => {
  const f = fixture(t);
  f.journal.intent(f.binding);
  f.journal.claim(f.binding, "owner-a");
  assert.equal(f.journal.intent({ ...f.binding, requestHash: "c".repeat(64) }), "conflict");
  assert.throws(() => f.journal.observe(f.binding, { ...f.binding, leaseEpoch: 2, state: "completed" }), { message: "Remote observation binding mismatch" });
  assert.throws(() => f.journal.denyBeforeSubmit(f.binding, "owner-b"), { message: "Dispatch ownership changed" });
  assert.equal(f.journal.read(f.binding)?.phase, "submission_possible");
  f.journal.denyBeforeSubmit(f.binding, "owner-a");
  assert.equal(f.journal.read(f.binding)?.phase, "denied_before_submit");
});

test("failed persistence cannot grant submission ownership", t => {
  const f = fixture(t);
  f.journal.intent(f.binding);
  const save = f.store.save;
  f.store.save = () => { throw new Error("disk failure"); };
  try { assert.throws(() => f.journal.claim(f.binding, "owner-a"), /disk failure/); }
  finally { f.store.save = save; }
  assert.equal(f.journal.read(f.binding)?.phase, "intent");
});

test("dispatch claims sync their durable writes before granting ownership", t => {
  const f = fixture(t);
  f.journal.intent(f.binding);
  const native = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const original = native.fsyncSync;
  let syncs = 0;
  native.fsyncSync = fd => { syncs++; return original(fd); };
  syncBuiltinESMExports();
  try { assert.equal(f.journal.claim(f.binding, "owner-a"), true); }
  finally { native.fsyncSync = original; syncBuiltinESMExports(); }
  assert.ok(syncs > 0, "dispatch claim must sync before transport invocation");
});

test("directory sync failure cannot grant dispatch ownership", t => {
  const f = fixture(t);
  f.journal.intent(f.binding);
  const native = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const original = native.fsyncSync;
  native.fsyncSync = fd => {
    if (native.fstatSync(fd).isDirectory()) throw new Error("directory sync failed");
    return original(fd);
  };
  syncBuiltinESMExports();
  try { assert.throws(() => f.journal.claim(f.binding, "owner-a"), /directory sync failed/); }
  finally { native.fsyncSync = original; syncBuiltinESMExports(); }
});

test("cancellation cannot establish cleanup or overwrite a terminal observation", t => {
  const f = fixture(t);
  f.journal.intent(f.binding);
  f.journal.claim(f.binding, "owner-a");
  f.journal.requestCancel(f.binding);
  assert.equal(f.journal.read(f.binding)?.cancelRequested, true);
  assert.equal(f.journal.read(f.binding)?.phase, "submission_possible");
  f.journal.observe(f.binding, { ...f.binding, state: "completed" });
  f.journal.requestCancel(f.binding);
  assert.equal(f.journal.read(f.binding)?.terminal, "completed");
  assert.equal(f.journal.read(f.binding)?.phase, "terminal");
});

test("ordinary operation saves cannot erase or roll back a durable dispatch claim", t => {
  const f = fixture(t);
  const stale = f.store.load("parent");
  f.journal.intent(f.binding);
  const unclaimed = f.store.load("parent");
  f.journal.claim(f.binding, "owner-a");
  assert.throws(() => f.store.save(stale), /remote execution|newer|schema/i);
  assert.throws(() => f.store.save(unclaimed), /remote execution|schema/i);
  assert.equal(f.journal.read(f.binding)?.phase, "submission_possible");
});

test("competing processes claim once and a killed owner cannot be replayed", async t => {
  const f = fixture(t);
  f.journal.intent(f.binding);
  const { fork } = await import("node:child_process");
  const { once } = await import("node:events");
  const workerPath = new URL("./helpers/remote_execution_store_worker.ts", import.meta.url);
  function worker(owner: string) {
    const child = fork(workerPath, [f.workspace, path.join(f.root, "tasks"), f.root, JSON.stringify(f.binding), owner],
      { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    return child;
  }
  const a = worker("owner-a"), b = worker("owner-b");
  await Promise.all([waitMessage(a), waitMessage(b)]);
  const results = [waitMessage(a), waitMessage(b)];
  a.send("claim"); b.send("claim");
  const messages = (await Promise.all(results)).map(m => m as { claimed: boolean });
  // Exactly one refusal: a worker error is not one.
  assert.deepEqual(messages.map(m => m.claimed).sort(), [false, true], JSON.stringify(messages));
  const winner = messages[0].claimed ? a : b;
  const exited = once(winner, "exit", { signal: AbortSignal.timeout(30_000) });
  winner.kill("SIGKILL");
  await exited;
  const recovered = new RemoteExecutionStore(new OperationStore(f.workspace, path.join(f.root, "tasks"), f.root), "parent");
  assert.equal(recovered.read(f.binding)?.phase, "submission_possible");
  recovered.observe(f.binding, undefined);
  assert.equal(recovered.claim(f.binding, "restart-owner"), false);
  assert.equal(recovered.read(f.binding)?.reconciliationRequired, true);
});

test("a process killed after an external effect resumes by status without resubmission", async t => {
  const f = fixture(t);
  const { fork } = await import("node:child_process");
  const { once } = await import("node:events");
  const { dispatchRemoteRequest, reconcileRemoteExecution } = await import("../src/core/remote_execution_client.js");
  const child = fork(new URL("./helpers/remote_execution_store_worker.ts", import.meta.url),
    [f.workspace, path.join(f.root, "tasks"), f.root, JSON.stringify(f.binding), "crash-owner", JSON.stringify(f.request)],
    { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  await waitMessage(child);
  const effect = waitMessage(child);
  child.send("dispatch-effect");
  assert.deepEqual(await effect, { effect: true });
  const exited = once(child, "exit", { signal: AbortSignal.timeout(30_000) }); child.kill("SIGKILL"); await exited;
  assert.equal(fs.readFileSync(path.join(f.root, "effect"), "utf8"), "submitted\n");
  const recovery = fork(new URL("./helpers/remote_execution_store_worker.ts", import.meta.url),
    [f.workspace, path.join(f.root, "tasks"), f.root, JSON.stringify(f.binding), "recovery-owner", JSON.stringify(f.request)],
    { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { if (recovery.exitCode === null && recovery.signalCode === null) recovery.kill("SIGKILL"); });
  await waitMessage(recovery);
  const recoveredMessage = waitMessage(recovery);
  recovery.send("recover");
  assert.deepEqual(await recoveredMessage, { action: "validate_receipt", submits: 0, queries: 1 });
  recovery.kill("SIGTERM");
  const reopened = new RemoteExecutionStore(new OperationStore(f.workspace, path.join(f.root, "tasks"), f.root), "parent");
  let submits = 0, queries = 0;
  const transport = {
    backendId: "backend", authenticatedEndpoint: "endpoint",
    async discover() { return { version: 1, workerId: "worker", profileDigest: f.request.profileDigest, state: "ready",
      observedAtMs: 1000, expiresAtMs: 2000, capabilities: ["proc_exec"],
      guarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
      available: { cpu: 4, memoryBytes: 4096, storageBytes: 8192, pids: 32 } }; },
    async submit() { submits++; throw new Error("must not resubmit"); },
    async status() { queries++; return { ...f.binding, state: "completed" }; },
  };
  const result = await dispatchRemoteRequest({ request: f.request, approval: { requestHash: f.binding.requestHash, expiresAtMs: 3000 },
    journal: reopened, transport, authorize: async () => true, reserveInvocation: () => true, resolvePolicy: () => testRemotePolicy("workspace"), now: () => 1500,
    discovery: { enabled: true, expectedEndpoint: "endpoint", requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
      resources: { cpu: 1, memoryBytes: 1024, storageBytes: 1024, pids: 2 } } });
  assert.equal(result.action, "validate_receipt");
  assert.equal((await reconcileRemoteExecution(f.binding, transport, reopened)).action, "validate_receipt");
  assert.equal(submits, 0);
  assert.equal(queries, 0);
  assert.equal(reopened.read(f.binding)?.terminal, "completed");
  assert.equal(reopened.read(f.binding)?.reconciliationRequired, true);
});

test("ordinary saves hold the state guard through publication and cannot rewrite remote evidence", async t => {
  const f = fixture(t);
  f.journal.intent(f.binding);
  f.journal.claim(f.binding, "owner-a");
  f.journal.observe(f.binding, { ...f.binding, state: "completed" });
  const edited = f.store.load("parent");
  edited.nxeRemoteExecutions![0].reconciliationRequired = false;
  edited.nxeRemoteExecutions![0].observations = [];
  assert.throws(() => f.store.save(edited), /remote execution/i);
  const { spawnSync } = await import("node:child_process");
  const original = f.store.manager.saveTaskState.bind(f.store.manager);
  const guardModule = new URL("../src/core/state_store_guard.ts", import.meta.url).href;
  let probed = false;
  f.store.manager.saveTaskState = (...args) => {
    const probe = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `import { tryStateStoreGuard } from ${JSON.stringify(guardModule)}; console.log(tryStateStoreGuard(process.argv[1], () => true).acquired)`,
      f.store.manager.getBaseDir()], { encoding: "utf8", timeout: 30000 });
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), "false");
    probed = true;
    return original(...args);
  };
  try { const op = f.store.load("parent"); f.store.save(op); }
  finally { f.store.manager.saveTaskState = original; }
  assert.equal(probed, true);
});

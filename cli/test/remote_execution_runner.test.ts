import "./helpers/leak_guard.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newOperation } from "../src/core/operation.js";
import { driveOperation, OperationStore } from "../src/core/operation_runner.js";
import { RemoteExecutionStore } from "../src/core/remote_execution_store.js";
import type { RemoteBinding } from "../src/core/remote_execution_binding.js";

const resource = { id: "local", provider: "fixture", endpoint: "http://127.0.0.1:9/v1",
  model: "fixture", capabilities: ["tools"], rank: 0 };
const binding: RemoteBinding = { operationId: "remote", attemptId: "attempt", leaseEpoch: 1,
  requestHash: "a".repeat(64), backendId: "backend", endpointId: "endpoint" };

test("the operation driver preserves journal transitions while its driver lock is held", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nxe-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new OperationStore(root, path.join(root, "tasks"), root);
  const journal = new RemoteExecutionStore(store, "parent");
  const state = newOperation("parent", "offline fixture", [{ id: "unit", prompt: "fixture" }], [resource], 1000);
  let entered = false;
  const result = await driveOperation(state, { store, entry: "new", workspace: root, offlineRemoteJournal: true,
    executor: { async run(_unit, _resource, ctx) {
      assert.equal(ctx.operationId, "parent");
      entered = true;
      assert.equal(journal.intent(binding), "created");
      assert.equal(journal.claim(binding, "owner"), true);
      journal.requestCancel(binding);
      return { kind: "cancelled" };
    } } });
  assert.equal(entered, true);
  assert.equal(journal.read(binding)?.cancelRequested, true);
  assert.equal(journal.read(binding)?.phase, "submission_possible");
  assert.notEqual(result.status, "COMPLETE");
  assert.equal(store.load("parent").nxeRemoteExecutions?.[0]?.cancelRequested, true);
});

test("an ordinary resume cannot complete an operation that has remote executions", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nxe-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new OperationStore(root, path.join(root, "tasks"), root);
  for (const remote of [false, true]) {
    const id = remote ? "remote-parent" : "local-parent";
    store.save(newOperation(id, "offline fixture", [{ id: "unit", prompt: "fixture" }], [resource], 1000));
    if (remote) new RemoteExecutionStore(store, id).intent(binding);
    const resumed = driveOperation(store.load(id), { store, entry: "existing", workspace: root,
      executor: { async run() { return { kind: "completed", summary: "local unit finished", outcome: "fixture" }; } } });
    if (remote) await assert.rejects(resumed, /requires independently verified completion/);
    else assert.equal((await resumed).status, "COMPLETE");
    assert.equal(store.load(id).status === "COMPLETE", !remote);
  }
});

test("a cross-process cancellation between the final read and submit requires provider fencing", async t => {
  const { spawn } = await import("node:child_process");
  const { dispatchRemoteRequest } = await import("../src/core/remote_execution_client.js");
  const { bindRemoteRequest } = await import("../src/core/remote_execution_binding.js");
  const { remotePolicyDigest } = await import("../src/core/remote_execution_policy.js");
  const { testRemotePolicy } = await import("./helpers/remote_policy_fixture.js");
  for (const mode of ["tombstone", "no-tombstone"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nxe-race-"));
    const tasks = path.join(root, "tasks");
    const store = new OperationStore(root, tasks, root);
    const journal = new RemoteExecutionStore(store, "parent");
    const policy = testRemotePolicy("workspace");
    const request = { operationId: "remote", attemptId: "attempt", leaseEpoch: 1, backendId: "backend",
      endpointId: "endpoint", workerId: "worker", workspaceId: "workspace", candidateId: policy.candidateId,
      policyDigest: remotePolicyDigest(policy), profileDigest: policy.profileDigest, tool: "run_command",
      args: { command: "echo fixture" }, deadlineMs: 5000 };
    const bound = bindRemoteRequest(request);
    const state = newOperation("parent", "race fixture", [{ id: "unit", prompt: "fixture" }], [resource], 1000);
    let armed = false, raced = false, readsAfterReserve = 0, effects = 0, submissions = 0;
    let barrierError: string | undefined;
    const child = spawn(process.execPath, ["--import", "tsx", new URL("./helpers/remote_cancel_race_worker.ts", import.meta.url).pathname,
      root, tasks, root, JSON.stringify(bound), mode], { stdio: "ignore" });
    let finished = false;
    const exited = new Promise<number | null>(resolve => {
      child.once("exit", code => { finished = true; resolve(code); });
      child.once("error", () => { finished = true; resolve(null); });
    });
    t.after(async () => {
      if (!finished) child.kill("SIGTERM");
      await exited;
      fs.rmSync(root, { recursive: true, force: true });
    });
    const readyDeadline = Date.now() + 120_000;
    while (!fs.existsSync(path.join(root, "ready")) && !finished && Date.now() < readyDeadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(fs.existsSync(path.join(root, "ready")), "cancellation worker must be ready");
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const racingJournal = {
      intent: journal.intent.bind(journal), claim: journal.claim.bind(journal),
      denyBeforeSubmit: journal.denyBeforeSubmit.bind(journal), requestCancel: journal.requestCancel.bind(journal),
      observe: journal.observe.bind(journal),
      read(b: typeof bound) {
        const snapshot = journal.read(b);
        if (armed && ++readsAfterReserve === 2 && !raced) {
          raced = true;
          fs.writeFileSync(path.join(root, "go"), "");
          const deadline = Date.now() + 120_000;
          while (!fs.existsSync(path.join(root, "done"))) {
            if (fs.existsSync(path.join(root, "failed")) || Date.now() >= deadline) {
              barrierError = "cancellation worker failed or timed out";
              throw Error(barrierError);
            }
            Atomics.wait(pause, 0, 0, 10);
          }
        }
        return snapshot;
      },
    };
    let result: unknown;
    const driven = await driveOperation(state, { store, entry: "new", workspace: root, offlineRemoteJournal: true,
      executor: { async run(_unit, _resource, ctx) {
        assert.equal(ctx.operationId, "parent");
        result = await dispatchRemoteRequest({ request, journal: racingJournal,
          approval: { requestHash: bound.requestHash, expiresAtMs: 3000 }, now: () => 1500,
          resolvePolicy: () => policy, authorize: async () => true,
          reserveInvocation: () => { armed = true; return true; },
          discovery: { enabled: true, expectedEndpoint: "endpoint", requiredGuarantees: policyGuarantees(),
            resources: policy.resources },
          transport: { backendId: "backend", authenticatedEndpoint: "endpoint",
            async discover() { return { version: 1, workerId: "worker", profileDigest: policy.profileDigest, state: "ready",
              observedAtMs: 1000, expiresAtMs: 2000, capabilities: ["proc_exec"], guarantees: policyGuarantees(),
              available: { cpu: 4, memoryBytes: 4096, storageBytes: 8192, pids: 32 } }; },
            async submit() { submissions++;
              const marker = path.join(root, "cancelled");
              if (!fs.existsSync(marker) || fs.readFileSync(marker, "utf8") !== bound.requestHash) effects++;
              return undefined;
            },
            async status() { return undefined; },
          } });
        return { kind: "cancelled" };
      } } });
    assert.equal(raced, true);
    assert.equal(barrierError, undefined, "cancellation process must finish before submit");
    assert.equal(await exited, 0, "cancellation process must exit successfully");
    assert.equal(submissions, 1, "the local final read cannot close the distributed race");
    assert.equal(effects, mode === "tombstone" ? 0 : 1, "only provider-side fencing prevents the effect");
    assert.equal((result as { action: string }).action, "stop_unknown");
    assert.equal(journal.read(bound)?.cancelRequested, true);
    assert.notEqual(driven.status, "COMPLETE");
  }
});

function policyGuarantees() { return ["workspace_confinement", "network_policy", "process_cleanup"]; }

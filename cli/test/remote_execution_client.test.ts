import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatchRemoteRequest, reconcileRemoteExecution, type RemoteExecutionTransport, type RemoteIntentJournal } from "../src/core/remote_execution_client.js";
import { bindRemoteRequest, type RemoteBinding } from "../src/core/remote_execution_binding.js";

const request = () => ({
  operationId: "op-1", attemptId: "attempt-1", leaseEpoch: 1, backendId: "backend-a", endpointId: "endpoint-a",
  workerId: "worker-1", workspaceId: "workspace-1", candidateId: "candidate-1",
  policyDigest: "a".repeat(64), profileDigest: "b".repeat(64),
  tool: "run_command", args: { command: "echo hello" }, deadlineMs: 5000,
});
function setup() {
  const intents = new Map<string, RemoteBinding>();
  const journal: RemoteIntentJournal = {
    async recordIntent(binding) {
      const old = intents.get(binding.operationId);
      if (old) return old.requestHash === binding.requestHash ? "existing" : "conflict";
      intents.set(binding.operationId, binding);
      return "created";
    },
    async recordObservation() {},
  };
  let submits = 0;
  let loseReply = false;
  const statuses = new Map<string, unknown>();
  const transport: RemoteExecutionTransport = {
    authenticatedEndpoint: "endpoint-a", backendId: "backend-a", endpointId: "endpoint-a",
    async discover() {
      return { version: 1, workerId: "worker-1", profileDigest: "b".repeat(64), state: "ready",
        observedAtMs: 1000, expiresAtMs: 2000, capabilities: ["proc_exec"],
        guarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
        available: { cpu: 4, memoryBytes: 4096, storageBytes: 8192, pids: 32 } };
    },
    async submit(_request, binding) {
      submits++;
      statuses.set(binding.operationId, { ...binding, state: "running" });
      if (loseReply) throw new Error("reply lost");
      return statuses.get(binding.operationId);
    },
    async status(id) { return statuses.get(id); },
  };
  const req = request();
  const options = {
    transport, journal, request: req, approval: { requestHash: bindRemoteRequest(req).requestHash, expiresAtMs: 3000 },
    authorize: async () => true, now: () => 1500,
    discovery: { enabled: true, expectedEndpoint: "endpoint-a", capability: "proc_exec", nowMs: 1500,
      requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
      resources: { cpu: 1, memoryBytes: 1024, storageBytes: 1024, pids: 2 } },
  };
  return { options, intents, statuses, submits: () => submits, loseReply: () => { loseReply = true; } };
}

test("lost submit reply reconciles the same intent without a second effect", async () => {
  const s = setup();
  s.loseReply();
  assert.equal((await dispatchRemoteRequest(s.options)).action, "poll");
  assert.equal((await dispatchRemoteRequest(s.options)).action, "poll");
  assert.equal(s.submits(), 1);
});

test("a changed request cannot reuse an operation or approval", async () => {
  const s = setup();
  assert.equal((await dispatchRemoteRequest(s.options)).action, "poll");
  const changed = { ...s.options.request, args: { command: "echo changed" } };
  assert.equal((await dispatchRemoteRequest({ ...s.options, request: changed })).action, "denied");
  assert.equal((await dispatchRemoteRequest({ ...s.options, request: changed,
    approval: { requestHash: bindRemoteRequest(changed).requestHash, expiresAtMs: 3000 } })).action, "denied");
  assert.equal(s.submits(), 1);
});

test("denial and journal failure cannot dispatch", async () => {
  const s = setup();
  assert.equal((await dispatchRemoteRequest({ ...s.options, authorize: async () => false })).action, "denied");
  await assert.rejects(dispatchRemoteRequest({ ...s.options, journal: { ...s.options.journal,
    async recordIntent() { throw new Error("disk failed"); } } }));
  assert.equal(s.submits(), 0);
});

test("missing status after a recorded intent stops with unknown effects", async () => {
  const s = setup();
  s.intents.set("op-1", bindRemoteRequest(s.options.request));
  assert.equal((await dispatchRemoteRequest(s.options)).action, "stop_unknown");
  assert.equal(s.submits(), 0);
});

test("authority and expiry are rechecked after durable intent", async () => {
  const s = setup();
  let calls = 0;
  assert.equal((await dispatchRemoteRequest({ ...s.options, authorize: async () => ++calls === 1 })).action, "stop_unknown");
  assert.equal(s.submits(), 0);
  const t = setup();
  let now = 1500;
  const journal = { ...t.options.journal, async recordIntent(binding: RemoteBinding) {
    const result = await t.options.journal.recordIntent(binding);
    now = 3000;
    return result;
  } };
  assert.equal((await dispatchRemoteRequest({ ...t.options, journal, now: () => now })).action, "stop_unknown");
  assert.equal(t.submits(), 0);
});

test("request is snapshotted before asynchronous authority checks", async () => {
  const s = setup();
  const original = bindRemoteRequest(s.options.request);
  const result = await dispatchRemoteRequest({ ...s.options, authorize: async () => {
    s.options.request.args.command = "echo changed";
    return true;
  } });
  assert.equal(result.action, "poll");
  assert.equal(s.intents.get("op-1")?.requestHash, original.requestHash);
});

test("a failed observation write stops without replaying", async () => {
  const s = setup();
  const journal = { ...s.options.journal, async recordObservation() { throw new Error("disk failed"); } };
  assert.equal((await dispatchRemoteRequest({ ...s.options, journal })).action, "stop_unknown");
  assert.equal(s.submits(), 1);
});

test("cyclic and excessively deep arguments fail validation before snapshotting", async () => {
  const s = setup();
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  let deep: Record<string, unknown> = {};
  for (let i = 0; i < 100; i++) deep = { nested: deep };
  for (const args of [cyclic, deep]) {
    await assert.rejects(dispatchRemoteRequest({ ...s.options, request: { ...s.options.request, args } }),
      /Invalid remote request binding/);
  }
  assert.equal(s.submits(), 0);
});

test("read-only reconciliation works after approval expires or discovery is drained", async () => {
  const s = setup();
  const result = await dispatchRemoteRequest(s.options);
  assert.equal(result.action, "poll");
  if (result.action === "denied") throw new Error("expected recorded intent");
  s.options.now = () => 4000;
  s.options.transport.discover = async () => { throw new Error("worker drained"); };
  const recovered = await reconcileRemoteExecution(result.binding, s.options.transport, s.options.journal);
  assert.equal(recovered.action, "poll");
  assert.equal(s.submits(), 1);
});

test("a repointed backend cannot reuse an approval for the original endpoint", async () => {
  const s = setup();
  s.options.transport = { ...s.options.transport, authenticatedEndpoint: "endpoint-b" };
  s.options.discovery.expectedEndpoint = "endpoint-b";
  assert.equal((await dispatchRemoteRequest(s.options)).action, "denied");
  assert.equal(s.submits(), 0);
});

test("cancellation after submission requests cleanup and never replays", async () => {
  const s = setup();
  const controller = new AbortController();
  let cancels = 0;
  const transport: RemoteExecutionTransport = {
    ...s.options.transport,
    async submit(_request, binding) {
      s.statuses.set(binding.operationId, { ...binding, state: "running" });
      controller.abort();
      return new Promise(() => {});
    },
    async cancel() { cancels++; },
  };
  const result = await dispatchRemoteRequest({ ...s.options, transport, signal: controller.signal });
  assert.equal(result.action, "stop_unknown");
  assert.equal(cancels, 1);
});

test("unexpected request fields cannot escape bounded validation", async () => {
  const s = setup();
  const extra: Record<string, unknown> = {};
  extra.self = extra;
  const request = { ...s.options.request, extra };
  await assert.rejects(dispatchRemoteRequest({ ...s.options, request }), /Invalid remote request binding/);
  assert.equal(s.submits(), 0);
});

test("recovery refuses a different endpoint without querying it", async () => {
  const s = setup();
  const binding = bindRemoteRequest(s.options.request);
  let queried = false;
  const transport = { ...s.options.transport, authenticatedEndpoint: "endpoint-b",
    async status() { queried = true; return undefined; } };
  assert.equal((await reconcileRemoteExecution(binding, transport, s.options.journal)).action, "stop_unknown");
  assert.equal(queried, false);
});

test("a transport abort rejection still requests remote cleanup", async () => {
  const s = setup();
  const controller = new AbortController();
  let cancels = 0;
  const transport: RemoteExecutionTransport = { ...s.options.transport,
    async submit(_request, _binding, signal) {
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("transport aborted")), { once: true });
        controller.abort();
      });
    },
    async cancel() { cancels++; },
  };
  assert.equal((await dispatchRemoteRequest({ ...s.options, transport, signal: controller.signal })).action, "stop_unknown");
  assert.equal(cancels, 1);
});

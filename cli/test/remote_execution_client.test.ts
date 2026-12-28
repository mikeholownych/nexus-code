import { test } from "node:test";
import { testRemotePolicy } from "./helpers/remote_policy_fixture.js";
import { remotePolicyDigest } from "../src/core/remote_execution_policy.js";
import assert from "node:assert/strict";
import { dispatchRemoteRequest, reconcileRemoteExecution, type RemoteExecutionTransport, type RemoteIntentJournal } from "../src/core/remote_execution_client.js";
import type { RemoteExecutionRecord } from "../src/core/remote_execution_store.js";
import { assessRemoteRecovery, bindRemoteRequest, type RemoteBinding } from "../src/core/remote_execution_binding.js";

const request = () => ({
  operationId: "op-1", attemptId: "attempt-1", leaseEpoch: 1, backendId: "backend-a", endpointId: "endpoint-a",
  workerId: "worker-1", workspaceId: "workspace-1", candidateId: "c".repeat(64),
  policyDigest: remotePolicyDigest(testRemotePolicy("workspace-1")), profileDigest: "b".repeat(64),
  tool: "run_command", args: { command: "echo hello" }, deadlineMs: 5000,
});
function setup() {
  const intents = new Map<string, RemoteBinding>();
  const rows = new Map<string, RemoteExecutionRecord>();
  const journal: RemoteIntentJournal = {
    intent(binding) {
      const old = intents.get(binding.operationId);
      if (old) return old.requestHash === binding.requestHash ? "existing" : "conflict";
      intents.set(binding.operationId, binding);
      rows.set(binding.operationId, { binding, phase: "intent", cancelRequested: false,
        reconciliationRequired: false, conflict: false, observations: [] });
      return "created";
    },
    read(binding) {
      const row = rows.get(binding.operationId);
      return row ? structuredClone(row) : undefined;
    },
    claim(binding, owner) {
      const row = rows.get(binding.operationId);
      if (!row || row.phase !== "intent" || row.cancelRequested) return false;
      row.owner = owner; row.phase = "submission_possible"; return true;
    },
    denyBeforeSubmit(binding, owner) {
      const row = rows.get(binding.operationId);
      if (!row || row.owner !== owner || row.phase !== "submission_possible") throw new Error("owner");
      row.phase = "denied_before_submit";
    },
    requestCancel(binding) { const row = rows.get(binding.operationId); if (!row || row.cancelRequested || row.phase === "terminal") return false; row.cancelRequested = true; row.reconciliationRequired = true; return row.phase !== "intent"; },
    observe(binding, status) {
      const row = rows.get(binding.operationId);
      if (!row) throw new Error("missing");
      const action = assessRemoteRecovery(binding, status);
      if (action === "stop_unknown") { row.reconciliationRequired = true; return; }
      const state = (status as { state: "accepted" | "running" | "completed" | "failed" }).state;
      if (state === "completed" || state === "failed") { row.phase = "terminal"; row.terminal = state; }
      else row.phase = state;
    },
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
    authorize: async () => true, reserveInvocation: () => true, resolvePolicy: () => testRemotePolicy("workspace-1"), now: () => 1500,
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
    async intent() { throw new Error("disk failed"); } } }), { message: "disk failed" });
  assert.equal(s.submits(), 0);
});

test("an unclaimed recorded intent waits for explicit recovery", async () => {
  const s = setup();
  await s.options.journal.intent(bindRemoteRequest(s.options.request));
  assert.equal((await dispatchRemoteRequest(s.options)).action, "pending_dispatch");
  assert.equal(s.submits(), 0);
});

test("authority and expiry are rechecked after durable intent", async () => {
  const s = setup();
  let calls = 0;
  assert.equal((await dispatchRemoteRequest({ ...s.options, authorize: async () => ++calls === 1 })).action, "denied");
  assert.equal(s.submits(), 0);
  const t = setup();
  let now = 1500;
  const journal = { ...t.options.journal, async intent(binding: RemoteBinding) {
    const result = await t.options.journal.intent(binding);
    now = 3000;
    return result;
  } };
  assert.equal((await dispatchRemoteRequest({ ...t.options, journal, now: () => now })).action, "denied");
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
  const journal = { ...s.options.journal, async observe() { throw new Error("disk failed"); } };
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

test("a competing dispatcher cannot reconcile a persisted intent before submission ownership", async () => {
  const s = setup();
  let release!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const persisted = new Promise<void>(resolve => { entered = resolve; });
  const original = s.options.journal.intent;
  const journal = { ...s.options.journal, async intent(binding: RemoteBinding) {
    const result = await original(binding);
    if (result === "created") { entered(); await paused; }
    return result;
  } };
  let queries = 0;
  const transport = { ...s.options.transport, async status(id: string) {
    queries++; return s.options.transport.status(id, new AbortController().signal);
  } };
  const first = dispatchRemoteRequest({ ...s.options, journal, transport });
  await persisted;
  const second = await dispatchRemoteRequest({ ...s.options, journal, transport });
  release();
  await first;
  assert.equal(queries, 0);
  assert.equal(second.action, "pending_dispatch");
  assert.equal(s.submits(), 1);
});

test("a cancellation during the second authority check is reported as denied, not as another dispatcher", async () => {
  const s = setup();
  const binding = bindRemoteRequest(s.options.request);
  let checks = 0;
  const result = await dispatchRemoteRequest({ ...s.options, authorize: async () => {
    if (++checks === 2) s.options.journal.requestCancel(binding);
    return true;
  } });
  assert.equal(result.action, "denied_before_submit");
  assert.equal(s.submits(), 0);
});

test("a claim refused because another dispatcher owns the operation waits for that dispatcher", async () => {
  const s = setup();
  const binding = bindRemoteRequest(s.options.request);
  let checks = 0;
  const result = await dispatchRemoteRequest({ ...s.options, authorize: async () => {
    if (++checks === 2) assert.equal(await s.options.journal.claim(binding, "other-dispatcher"), true);
    return true;
  } });
  assert.equal(result.action, "pending_dispatch");
  const row = await s.options.journal.read(binding);
  assert.deepEqual([row?.owner, row?.phase], ["other-dispatcher", "submission_possible"]);
  assert.equal(s.submits(), 0);
});

test("cancellation and the deadline release a caller whose authority never answers", async () => {
  for (const [check, action, phase] of [[1, "denied", undefined], [2, "denied", "intent"],
    [3, "denied_before_submit", "denied_before_submit"], [4, "denied_before_submit", "denied_before_submit"]] as const) {
    for (const release of ["cancel", "deadline"] as const) {
      const s = setup();
      const binding = bindRemoteRequest(s.options.request);
      const controller = new AbortController();
      let checks = 0;
      // The request deadline is 5000, so the pending check has 40 ms left.
      const now = () => release === "deadline" && checks === check - 1 && armed ? 4960 : 1500;
      let armed = check === 1;
      const approval = { ...s.options.approval, expiresAtMs: 5000 };
      const result = await dispatchRemoteRequest({ ...s.options, approval, now, signal: controller.signal,
        journal: { ...s.options.journal, async intent(b) { const r = await s.options.journal.intent(b); if (check === 2) armed = true; return r; },
          claim(b, owner) { const r = s.options.journal.claim(b, owner); if (check === 3) armed = true; return r; } },
        reserveInvocation: () => { if (check === 4) armed = true; return true; },
        authorize: async () => {
          if (++checks !== check) return true;
          if (release === "cancel") setImmediate(() => controller.abort());
          return new Promise<boolean>(() => {});
        } });
      assert.equal(result.action, action, `${release} at check ${check}`);
      assert.equal(s.options.journal.read(binding)?.phase, phase);
      assert.equal(checks, check);
      assert.equal(s.submits(), 0);
    }
  }
});

test("a deadline that expires just before submission is a denial, not an unknown effect", async () => {
  const s = setup();
  const binding = bindRemoteRequest(s.options.request);
  let reserved = false, checks = 0, cancels = 0;
  // After the last authority answer the clock is read for discovery and approval, then for the submission time limit.
  let left = Infinity;
  const result = await dispatchRemoteRequest({ ...s.options, approval: { ...s.options.approval, expiresAtMs: 5000 },
    now: () => left-- > 0 ? 1500 : 5000,
    transport: { ...s.options.transport, async cancel() { cancels++; } },
    reserveInvocation: () => { reserved = true; return true; },
    authorize: async () => { checks++; if (reserved) left = 2; return true; } });
  assert.equal(checks, 4);
  assert.equal(result.action, "denied_before_submit");
  assert.equal(s.options.journal.read(binding)?.phase, "denied_before_submit");
  assert.deepEqual([s.submits(), cancels], [0, 0]);
});

test("a failed durable tool budget reservation prevents submission", async () => {
  const s = setup();
  let reservations = 0;
  const result = await dispatchRemoteRequest({ ...s.options, reserveInvocation: () => { reservations++; return false; } });
  assert.equal(result.action, "denied_before_submit");
  assert.equal(reservations, 1);
  assert.equal(s.submits(), 0);
});

test("cancellation persisted during budget reservation prevents submission", async () => {
  const s = setup();
  const binding = bindRemoteRequest(s.options.request);
  const result = await dispatchRemoteRequest({ ...s.options, reserveInvocation: () => {
    s.options.journal.requestCancel(binding);
    return true;
  } });
  assert.equal(result.action, "denied_before_submit");
  assert.equal(s.submits(), 0);
});

test("authority is checked again after a durable budget reservation", async () => {
  const s = setup();
  let current = true;
  const result = await dispatchRemoteRequest({ ...s.options, authorize: async () => current,
    reserveInvocation: () => { current = false; return true; } });
  assert.equal(result.action, "denied_before_submit");
  assert.equal(s.submits(), 0);
});

test("lost cancellation can only be retried with an explicitly idempotent transport", async () => {
  const s = setup();
  const { cancelRemoteExecution } = await import("../src/core/remote_execution_client.js");
  const result = await dispatchRemoteRequest(s.options);
  if (result.action === "denied") throw new Error("missing binding");
  let calls = 0;
  const transport = { ...s.options.transport, cancelIdempotent: true as const,
    async cancel() { if (++calls === 1) throw new Error("response lost"); } };
  await cancelRemoteExecution(result.binding, transport, s.options.journal);
  await cancelRemoteExecution(result.binding, transport, s.options.journal);
  assert.equal(calls, 2);
  assert.equal(s.submits(), 1);
});

test("cancellation never reaches a repointed endpoint after journal persistence", async () => {
  const s = setup();
  const { cancelRemoteExecution } = await import("../src/core/remote_execution_client.js");
  const result = await dispatchRemoteRequest(s.options);
  if (result.action === "denied") throw new Error("missing binding");
  let calls = 0;
  const transport = { ...s.options.transport, async cancel() { calls++; } };
  const journal = { ...s.options.journal, async requestCancel(binding: RemoteBinding) {
    const sent = await s.options.journal.requestCancel(binding);
    transport.authenticatedEndpoint = "other";
    return sent;
  } };
  await cancelRemoteExecution(result.binding, transport, journal);
  assert.equal(calls, 0);
});

test("authority changes during the last journal read prevent submission", async () => {
  const s = setup();
  let current = true, reads = 0;
  const journal = { ...s.options.journal, read(binding: RemoteBinding) {
    if (++reads === 2) current = false;
    return s.options.journal.read(binding) as RemoteExecutionRecord | undefined;
  } };
  const result = await dispatchRemoteRequest({ ...s.options, journal, authorize: async () => current });
  assert.equal(result.action, "denied_before_submit");
  assert.equal(s.submits(), 0);
});

test("cancelling a running operation requests cleanup once without claiming completion", async () => {
  const s = setup();
  const { cancelRemoteExecution } = await import("../src/core/remote_execution_client.js");
  const result = await dispatchRemoteRequest(s.options);
  if (result.action === "denied") throw new Error("missing binding");
  let cancels = 0;
  const transport = { ...s.options.transport, async cancel() { cancels++; } };
  const cancelled = await cancelRemoteExecution(result.binding, transport, s.options.journal);
  assert.equal(cancels, 1);
  assert.equal(cancelled.action, "stop_unknown");
  assert.equal((await cancelRemoteExecution(result.binding, transport, s.options.journal)).action, "stop_unknown");
  assert.equal(cancels, 1);
});

test("transport receives the resolved effective constraints and changed policy is denied", async () => {
  const s = setup();
  let received: unknown;
  const transport = { ...s.options.transport, async submit(request: any, binding: any, signal: AbortSignal, policy?: unknown) {
    received = policy;
    return s.options.transport.submit(request, binding, signal);
  } };
  assert.equal((await dispatchRemoteRequest({ ...s.options, transport })).action, "poll");
  assert.deepEqual(received, s.options.resolvePolicy());
  const changed = { ...s.options.resolvePolicy(), networkOrigins: ["https://example.invalid"] };
  assert.equal((await dispatchRemoteRequest({ ...s.options, resolvePolicy: () => changed })).action, "denied");
  assert.equal(s.submits(), 1);
});

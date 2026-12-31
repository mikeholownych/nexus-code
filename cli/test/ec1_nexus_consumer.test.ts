import "./helpers/leak_guard.js";
import { runObservedScenario } from "./helpers/ec1_observed_scenario.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { makeRepo } from "./helpers/fixtures.js";
import { computeCandidateIdentitySync } from "../src/core/candidate.js";
import { newOperation } from "../src/core/operation.js";
import { OperationStore } from "../src/core/operation_runner_persistence.js";
import { RemoteExecutionStore } from "../src/core/remote_execution_store.js";
import { createRemoteAuthority, remotePolicyDigest, remoteLocalSandboxDigest, reserveRemoteToolInvocation } from "../src/core/remote_execution_authority.js";
import { createLedger } from "../src/core/objective.js";
import { ExecutionTracker } from "../src/core/execution_tracking.js";
import { bindRemoteRequest } from "../src/core/remote_execution_binding.js";
import { dispatchRemoteRequest, cancelRemoteExecution, reconcileRemoteExecution, type RemoteExecutionTransport } from "../src/core/remote_execution_client.js";

function fixture(t: { after(fn: () => void): void }) {
  const repo = makeRepo({ "a.txt": "base\n" });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ec1-consumer-"));
  const agent = new AutonomousAgent({ endpoint: "http://127.0.0.1:9/v1", model: "test", maxSteps: 4,
    temperature: 0, workspace: repo, shell: "bash" });
  agent.setApprovalMode("review");
  // Seed the same durable objective and shared tracker used by a turn.
  const ledger = createLedger("Offline consumer qualification");
  (agent as unknown as { objective: typeof ledger }).objective = ledger;
  agent.checkpointDurableState();
  agent.activeToolInvocationBudget = { tracker: new ExecutionTracker(ledger.execution!), maximum: 1,
    persist: () => { agent.checkpointDurableState(); return true; } };
  t.after(() => { agent.shutdown(); fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); });
  const store = new OperationStore(repo, path.join(root, "tasks"), root);
  store.save(newOperation("parent", "Offline consumer qualification", [{ id: "unit", prompt: "test" }],
    [{ id: "local", provider: "https://example.invalid", endpoint: "https://example.invalid/v1", model: "test", capabilities: ["tools"], rank: 0 }], 1000));
  const reopen = () => new RemoteExecutionStore(new OperationStore(repo, path.join(root, "tasks"), root), "parent");
  const candidateId = computeCandidateIdentitySync(repo, { includeUntracked: true }).candidateId;
  const policy = { workspaceId: "workspace", candidateId, profileDigest: "b".repeat(64),
    actor: "agent" as const, role: agent.role ?? "", readOnly: false, sandbox: remoteLocalSandboxDigest(agent),
    tool: "run_command" as const, resources: { cpu: 1, memoryBytes: 1024, storageBytes: 1024, pids: 2 },
    networkOrigins: [] as string[], artifactRead: [] as string[], artifactWrite: [] as string[],
    maxOutputBytes: 4096, maxArtifactBytes: 4096, deadlineMs: 5000 };
  const request = { operationId: "remote", attemptId: "attempt", leaseEpoch: 1, backendId: "backend",
    endpointId: "endpoint", workerId: "worker", workspaceId: policy.workspaceId, candidateId,
    profileDigest: policy.profileDigest, policyDigest: remotePolicyDigest(policy), tool: "run_command" as const,
    args: { command: "echo test" }, deadlineMs: 5000 };
  let approved = true, submissions = 0, cancellations = 0, loseReply = false, status: unknown;
  const transport: RemoteExecutionTransport = {
    backendId: "backend", authenticatedEndpoint: "endpoint",
    async discover() { return { version: 1, workerId: "worker", profileDigest: policy.profileDigest,
      state: "ready", observedAtMs: 1000, expiresAtMs: 2000, capabilities: ["proc_exec"],
      guarantees: ["workspace_confinement", "network_policy", "process_cleanup"], available: policy.resources }; },
    async submit(_request, binding) {
      submissions++; status = { ...binding, state: "running" };
      if (loseReply) throw Error("lost reply");
      return status;
    },
    async status() { return status; },
    async cancel() { cancellations++; throw Error("lost acknowledgement"); },
  };
  const discovery = { enabled: true, expectedEndpoint: "endpoint",
    requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup"], resources: policy.resources };
  const authorize = createRemoteAuthority({ agent, actor: "agent", currentPolicy: () => policy, onConfirm: async () => approved });
  const options = { request, approval: { requestHash: bindRemoteRequest(request).requestHash, expiresAtMs: 3000 },
    transport, journal: reopen(), discovery, now: () => 1500, reserveInvocation: () => reserveRemoteToolInvocation(agent), resolvePolicy: () => policy, authorize };
  return { repo, options, reopen, budgetCount: () => agent.getStateManager().loadTaskState(agent.getTaskId()).objective?.execution?.toolInvocations, submissions: () => submissions, cancellations: () => cancellations,
    deny: () => { approved = false; }, approve: () => { approved = true; }, loseReply: () => { loseReply = true; } };
}

test("EC1 consumer exercises canonical denial and candidate drift before transport", async t => {
  const f = fixture(t);
  f.deny();
  assert.equal((await dispatchRemoteRequest(f.options)).action, "denied");
  f.approve();
  fs.writeFileSync(path.join(f.repo, "a.txt"), "changed\n");
  assert.equal((await dispatchRemoteRequest(f.options)).action, "denied");
  assert.equal(f.submissions(), 0);
  assert.equal(f.reopen().read(bindRemoteRequest(f.options.request)), undefined);
});

test("EC1 consumer reconciles a lost reply through the actual operation store without resubmitting", async t => {
  const f = fixture(t);
  f.loseReply();
  assert.equal((await dispatchRemoteRequest(f.options)).action, "poll");
  const binding = bindRemoteRequest(f.options.request);
  const reopened = f.reopen();
  assert.equal(reopened.read(binding)?.phase, "running");
  assert.equal((await reconcileRemoteExecution(binding, f.options.transport, reopened)).action, "poll");
  assert.equal((await dispatchRemoteRequest({ ...f.options, journal: reopened })).action, "poll");
  assert.equal(f.submissions(), 1);
  const changed = { ...f.options.request, args: { command: "echo changed" } };
  assert.equal(reopened.intent(bindRemoteRequest(changed)), "conflict");
});

test("EC1 consumer cancellation acknowledgement cannot establish cleanup", async t => {
  const f = fixture(t);
  assert.equal((await dispatchRemoteRequest(f.options)).action, "poll");
  const binding = bindRemoteRequest(f.options.request);
  const result = await cancelRemoteExecution(binding, f.options.transport, f.reopen());
  assert.notEqual(result.action, "validate_receipt");
  const state = f.reopen().read(binding)!;
  assert.equal(state.cancelRequested, true);
  assert.equal(state.reconciliationRequired, true);
  assert.equal(f.cancellations(), 1);
  assert.equal(f.submissions(), 1);
});

test("EC1 asynchronous adapter observes real Nexus cancellation and persisted effects", async t => {
  const f = fixture(t);
  const binding = bindRemoteRequest(f.options.request);
  const result = await runObservedScenario({
    id: "cancel-lost-ack", initialState: null, fault: "lost-ack",
    steps: [
      { operation: "dispatch", input: null, expected: "poll" },
      { operation: "cancel", input: null, expected: "stop_unknown" },
    ],
    finalState: { phase: "running", cancelRequested: true, reconciliationRequired: true },
    effects: { submissions: 1, cancellations: 1 },
  }, async (_id, initial, fault) => {
    assert.equal(initial, null);
    assert.equal(fault, "lost-ack");
    return {
      async invoke(operation) {
        if (operation === "dispatch") return (await dispatchRemoteRequest(f.options)).action;
        if (operation === "cancel") return (await cancelRemoteExecution(binding, f.options.transport, f.reopen())).action;
        throw Error("unsupported operation");
      },
      snapshot() {
        const row = f.reopen().read(binding)!;
        return { state: { phase: row.phase, cancelRequested: row.cancelRequested,
          reconciliationRequired: row.reconciliationRequired },
          effects: { submissions: f.submissions(), cancellations: f.cancellations() } };
      },
      close() {},
    };
  });
  assert.equal(result.status, "PASSED", JSON.stringify(result));
});

test("EC1 consumer cannot dispatch after the durable tool budget is exhausted", async t => {
  const f = fixture(t);
  assert.equal((await dispatchRemoteRequest(f.options)).action, "poll");
  assert.equal(f.budgetCount(), 1);
  const request = { ...f.options.request, operationId: "remote-2", attemptId: "attempt-2" };
  const approval = { ...f.options.approval, requestHash: bindRemoteRequest(request).requestHash };
  const reservations: boolean[] = [];
  const reserveInvocation = () => {
    const reserved = f.options.reserveInvocation();
    reservations.push(reserved);
    return reserved;
  };
  assert.equal((await dispatchRemoteRequest({ ...f.options, request, approval, reserveInvocation })).action, "denied_before_submit");
  assert.deepEqual(reservations, [false], "the budget must refuse the second reservation");
  assert.equal(f.reopen().read(bindRemoteRequest(request))?.phase, "denied_before_submit");
  assert.equal(f.submissions(), 1);
  assert.equal(f.budgetCount(), 1);
});

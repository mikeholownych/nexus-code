import "./helpers/leak_guard.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { newOperation } from "../src/core/operation.js";
import { OperationStore } from "../src/core/operation_runner_persistence.js";
import { RemoteExecutionStore } from "../src/core/remote_execution_store.js";
import { dispatchRemoteRequest, reconcileRemoteExecution, cancelRemoteExecution } from "../src/core/remote_execution_client.js";
import { bindRemoteRequest, matchesRemoteApproval, assessRemoteRecovery } from "../src/core/remote_execution_binding.js";
import { remotePolicyDigest } from "../src/core/remote_execution_policy.js";
import { createRemoteAuthority } from "../src/core/remote_execution_authority.js";
import { testRemotePolicy } from "./helpers/remote_policy_fixture.js";
import { AutonomousAgent } from "../src/agent.js";
import { computeCandidateIdentitySync } from "../src/core/candidate.js";
import { remoteLocalSandboxDigest } from "../src/core/remote_execution_authority.js";
import { makeRepo } from "./helpers/fixtures.js";

type T = { after(fn: () => void): void };
const check = (id: string, actual: unknown, expected: unknown) => assert.deepEqual(actual, expected, "NXE-" + id);
/** The message of the error `fn` throws, or false when it throws none. */
const throws = (fn: () => unknown) => { try { fn(); return false; } catch (error) { return (error as Error).message; } };
const attempt = async (fn: () => Promise<unknown>) => { try { return await fn(); } catch (error) { return (error as Error).message; } };

function fixture(t: T) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nxe-mutant-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new OperationStore(root, path.join(root, "tasks"), root);
  store.save(newOperation("parent", "fixture", [{ id: "unit", prompt: "fixture" }],
    [{ id: "local", provider: "fixture", endpoint: "http://127.0.0.1:9/v1", model: "test", capabilities: ["tools"], rank: 0 }], 1000));
  const journal = new RemoteExecutionStore(store, "parent");
  const policy = testRemotePolicy("workspace");
  const request = { operationId: "remote", attemptId: "attempt", leaseEpoch: 1, backendId: "backend",
    endpointId: "endpoint", workerId: "worker", workspaceId: "workspace", candidateId: policy.candidateId,
    policyDigest: remotePolicyDigest(policy), profileDigest: policy.profileDigest, tool: "run_command",
    args: { command: "echo fixture" }, deadlineMs: 5000 };
  const binding = bindRemoteRequest(request);
  let submits = 0, cancels = 0, reserves = 0;
  const transport = { backendId: "backend", authenticatedEndpoint: "endpoint",
    async discover() { return { version: 1, workerId: "worker", profileDigest: policy.profileDigest, state: "ready",
      observedAtMs: 1000, expiresAtMs: 2000, capabilities: ["proc_exec"],
      guarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
      available: { cpu: 4, memoryBytes: 4096, storageBytes: 8192, pids: 32 } }; },
    async submit() { submits++; return { ...binding, state: "running" }; },
    async status() { return undefined; },
    async cancel() { cancels++; },
  };
  const options = { request, journal, transport, approval: { requestHash: binding.requestHash, expiresAtMs: 3000 },
    resolvePolicy: () => policy, authorize: async () => true, reserveInvocation: () => { reserves++; return true; },
    now: () => 1500, discovery: { enabled: true, expectedEndpoint: "endpoint",
      requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup"], resources: policy.resources } };
  return { root, store, journal, policy, request, binding, transport, options,
    submits: () => submits, cancels: () => cancels, reserves: () => reserves };
}

const scenarios: Record<string, (t: T, id: string) => unknown | Promise<unknown>> = {
  D01(t, id) { const f = fixture(t); f.journal.intent(f.binding); check(id, f.journal.read(f.binding)?.phase, "intent"); },
  async D02(t, id) { const f = fixture(t); f.options.journal = { ...f.journal, intent() { throw Error("disk"); } } as any;
    await attempt(() => dispatchRemoteRequest(f.options)); check(id, f.submits(), 0); },
  async D03(t, id) { const f = fixture(t); const r = await attempt(() => dispatchRemoteRequest(f.options)); check(id, [typeof r === "object" && r.action, f.submits()], ["poll", 1]); },
  D04(t, id) { const f = fixture(t); f.journal.intent(f.binding); const first = f.journal.claim(f.binding, "a");
    let second: unknown; try { second = f.journal.claim(f.binding, "b"); } catch (error) { second = (error as Error).message; }
    check(id, [first, second, f.journal.read(f.binding)?.owner], [true, false, "a"]); },
  D05(t, id) { const f = fixture(t); f.journal.intent(f.binding); f.journal.claim(f.binding, "a");
    const stale = f.store.load("parent").nxeRemoteExecutions!;
    f.journal.observe(f.binding, { ...f.binding, state: "running" });
    const save = f.store.save.bind(f.store);
    f.store.save = op => { op.nxeRemoteExecutions = structuredClone(stale); save(op); };
    try { throws(() => f.journal.observe(f.binding, { ...f.binding, state: "completed" })); }
    finally { f.store.save = save; }
    check(id, f.journal.read(f.binding)?.phase, "running"); },
  D06(t, id) { const f = fixture(t); f.journal.intent(f.binding);
    const native = createRequire(import.meta.url)("node:fs") as typeof fs; const original = native.fsyncSync;
    const synced: string[] = [];
    native.fsyncSync = fd => { const st = native.fstatSync(fd); if (st.isFile()) synced.push(st.dev + ":" + st.ino); return original(fd); };
    syncBuiltinESMExports();
    try { f.journal.claim(f.binding, "a"); } finally { native.fsyncSync = original; syncBuiltinESMExports(); }
    const st = fs.statSync(f.store.manager.getStateFilePath("parent"));
    check(id, synced.includes(st.dev + ":" + st.ino), true); },
  D07(t, id) { const f = fixture(t); f.journal.intent(f.binding);
    const native = createRequire(import.meta.url)("node:fs") as typeof fs; const original = native.fsyncSync;
    native.fsyncSync = fd => { if (native.fstatSync(fd).isDirectory()) throw Error("directory"); return original(fd); }; syncBuiltinESMExports();
    let failed; try { failed = throws(() => f.journal.claim(f.binding, "a")); }
    finally { native.fsyncSync = original; syncBuiltinESMExports(); } check(id, failed, "directory"); },
  D08(t, id) { const f = fixture(t); f.journal.intent(f.binding); f.journal.claim(f.binding, "a");
    f.journal.observe(f.binding, { ...f.binding, state: "completed" });
    const rejected = throws(() => f.journal.observe(f.binding, { ...f.binding, state: "running" }));
    check(id, [rejected, f.journal.read(f.binding)?.phase], [false, "terminal"]); },
  D09(t, id) { const f = fixture(t); f.journal.intent(f.binding); f.journal.claim(f.binding, "a");
    for (const state of ["completed", "failed"]) f.journal.observe(f.binding, { ...f.binding, state });
    check(id, f.journal.read(f.binding)?.conflict, true); },
  async D10(t, id) { const f = fixture(t); f.transport.submit = async () => { throw Error("lost"); };
    const first = await dispatchRemoteRequest(f.options);
    const second = await dispatchRemoteRequest({ ...f.options, resumeUnclaimedIntent: true });
    check(id, [first.action, second.action, f.journal.read(f.binding)?.phase], ["stop_unknown", "stop_unknown", "submission_possible"]); },
  async D11(t, id) { const f = fixture(t);
    f.journal.observe = () => { throw Error("disk"); };
    const result = await dispatchRemoteRequest(f.options);
    check(id, [result.action, f.submits()], ["stop_unknown", 1]); },
  D12(t, id) { const f = fixture(t); f.journal.intent(f.binding);
    const forged = f.store.load("parent"); const row = forged.nxeRemoteExecutions![0];
    forged.nxeRemoteExecutions!.push({ ...row, binding: { ...row.binding, operationId: "forged" } });
    check(id, throws(() => f.store.save(forged)), "Remote execution records require a fenced transition"); },
  A02(t, id) { const f = fixture(t); const changed = bindRemoteRequest({ ...f.request, args: { command: "changed" } });
    check(id, matchesRemoteApproval(changed, f.options.approval, 1500), false); },
  A03(t, id) { const f = fixture(t); check(id, matchesRemoteApproval(f.binding, f.options.approval, 3000), false); },
  async A07(t, id) { const f = fixture(t); const r = await dispatchRemoteRequest({ ...f.options,
    discovery: { ...f.options.discovery, resources: { ...f.policy.resources, cpu: 2 } } });
    check(id, [r.action, f.submits()], ["denied", 0]); },
  async A08(t, id) { const f = fixture(t); const r = await dispatchRemoteRequest(f.options);
    check(id, [r.action, f.reserves()], ["poll", 1]); },
  async A09(t, id) { const f = fixture(t); let checks = 0;
    const r = await dispatchRemoteRequest({ ...f.options, authorize: async () => ++checks < 4 });
    check(id, [r.action, f.submits()], ["denied_before_submit", 0]); },
  async A12(t, id) {
    const f = fixture(t);
    const calls: string[] = [];
    const result = await dispatchRemoteRequest({
      ...f.options,
      discovery: { ...f.options.discovery, enabled: false },
      resolvePolicy: () => { calls.push("policy"); return f.policy; },
      authorize: async () => { calls.push("authorize"); return true; },
      transport: { ...f.transport, discover: async () => { calls.push("discover"); return f.transport.discover(); } },
    });
    check(id, [result, calls, f.reserves(), f.submits(), f.journal.read(f.binding)],
      [{ action: "denied", reason: "disabled" }, [], 0, 0, undefined]);
  },
  R01(t, id) { const f = fixture(t); f.journal.intent(f.binding); f.journal.claim(f.binding, "a");
    f.journal.requestCancel(f.binding); check(id, [f.journal.read(f.binding)?.phase, f.journal.read(f.binding)?.reconciliationRequired], ["submission_possible", true]); },
  async R02(t, id) { const f = fixture(t); f.journal.intent(f.binding); f.journal.claim(f.binding, "a");
    const journal = { ...f.journal, requestCancel(b: typeof f.binding) { const r = f.journal.requestCancel(b);
      f.transport.authenticatedEndpoint = "other"; return r; } } as any;
    // Methods live on the prototype.
    journal.read = f.journal.read.bind(f.journal); journal.observe = f.journal.observe.bind(f.journal);
    await cancelRemoteExecution(f.binding, f.transport, journal); check(id, f.cancels(), 0); },
  async R03(t, id) { const f = fixture(t); let attempts = 0;
    f.transport.submit = async () => { attempts++; throw Error("lost"); };
    await attempt(() => dispatchRemoteRequest(f.options)); await attempt(() => dispatchRemoteRequest({ ...f.options, resumeUnclaimedIntent: true }));
    check(id, attempts, 1); },
  R04(t, id) { const f = fixture(t); f.journal.intent(f.binding); f.journal.requestCancel(f.binding);
    let result: unknown; try { result = f.journal.claim(f.binding, "a"); } catch (error) { result = (error as Error).message; }
    check(id, result, false); },
  R05(t, id) { const f = fixture(t); f.journal.intent(f.binding); f.journal.claim(f.binding, "a");
    check(id, throws(() => f.journal.observe(f.binding, { ...f.binding, leaseEpoch: 2, state: "completed" })), "Remote observation binding mismatch"); },
  async R06(t, id) { const f = fixture(t); f.journal.intent(f.binding); f.journal.claim(f.binding, "a");
    f.journal.observe(f.binding, { ...f.binding, state: "running" });
    const r = await reconcileRemoteExecution(f.binding, f.transport, f.journal);
    check(id, r.action, "stop_unknown"); },
  async E01(t, id) { const f = fixture(t); f.transport.submit = async () => ({ ...f.binding, state: "completed" }) as any;
    const r = await dispatchRemoteRequest(f.options); check(id, r.action, "validate_receipt"); },
  async E02(t, id) { const f = fixture(t); const req = { ...f.request, candidateId: "e".repeat(64) };
    const r = await dispatchRemoteRequest({ ...f.options, request: req, approval: { ...f.options.approval, requestHash: bindRemoteRequest(req).requestHash } });
    check(id, [r.action, f.submits()], ["denied", 0]); },
  async E04(t, id) { const f = fixture(t); f.journal.intent(f.binding); f.journal.claim(f.binding, "a");
    f.journal.observe(f.binding, { ...f.binding, state: "completed" }); f.journal.observe(f.binding, { ...f.binding, state: "failed" });
    const r = await reconcileRemoteExecution(f.binding, f.transport, f.journal); check(id, r.action, "stop_unknown"); },
};

for (const id of ["A01", "A04", "A05", "A06", "A11"]) scenarios[id] = async (t, marker) => {
  const repo = makeRepo({ "a.txt": "base\n" });
  const candidateId = computeCandidateIdentitySync(repo, { includeUntracked: true }).candidateId;
  const agent = new AutonomousAgent({ endpoint: "http://127.0.0.1:9/v1", model: "test", maxSteps: 4,
    temperature: 0, workspace: repo, shell: "bash" });
  t.after(() => { agent.shutdown(); fs.rmSync(repo, { recursive: true, force: true }); });
  agent.setApprovalMode("review");
  const policy = { ...testRemotePolicy("workspace"), candidateId, role: agent.role ?? "", sandbox: remoteLocalSandboxDigest(agent) };
  const request = { operationId: "remote", attemptId: "attempt", leaseEpoch: 1, backendId: "backend", endpointId: "endpoint",
    workerId: "worker", workspaceId: "workspace", candidateId, profileDigest: policy.profileDigest,
    policyDigest: remotePolicyDigest(policy), tool: "run_command", args: { command: "echo test" }, deadlineMs: 5000 };
  const discovery = { enabled: true, expectedEndpoint: "endpoint", authenticatedEndpoint: "endpoint", profileDigest: policy.profileDigest,
    capability: "proc_exec", nowMs: 1500, requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup"], resources: policy.resources };
  let prompts = 0, current = true;
  const cancelled = new AbortController();
  const authorize = createRemoteAuthority({ agent, actor: "agent", currentPolicy: () => policy,
    approvalCurrent: () => current, onConfirm: async () => { prompts++; if (id === "A04") current = false;
      if (id === "A11") cancelled.abort(); return true; } });
  if (id === "A01") {
    const engine = agent.getAuthorityEngine(); const original = engine.admit.bind(engine); let calls = 0;
    engine.admit = async (...args) => ++calls === 1 ? original(...args) : { admitted: false } as any;
  }
  if (id === "A05") policy.networkOrigins.push("https://example.invalid");
  if (id === "A06") fs.writeFileSync(path.join(repo, "a.txt"), "changed\n");
  if (id === "A11") {
    // The answer of a cancelled request is not reused: the next one asks again.
    const late = await authorize(request, bindRemoteRequest(request), discovery, cancelled.signal);
    const next = await authorize(request, bindRemoteRequest(request), discovery);
    check(marker, [late, next, prompts], [false, true, 2]);
    return;
  }
  const allowed = await authorize(request, bindRemoteRequest(request), discovery);
  check(marker, id === "A06" ? [allowed, prompts] : allowed, id === "A06" ? [false, 0] : false);
};

for (const [id, scenario] of Object.entries(scenarios)) test("NXE-" + id, async t => { await scenario(t, id); });

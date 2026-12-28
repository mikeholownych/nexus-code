import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { makeRepo } from "./helpers/fixtures.js";
import { computeCandidateIdentitySync } from "../src/core/candidate.js";
import { bindRemoteRequest } from "../src/core/remote_execution_binding.js";
import { createRemoteAuthority, remotePolicyDigest, reserveRemoteToolInvocation, remoteLocalSandboxDigest } from "../src/core/remote_execution_authority.js";
import { ExecutionTracker } from "../src/core/execution_tracking.js";

test("canonical authority rejects denied, stale and changed policy without executing", async t => {
  const repo = makeRepo({ "a.txt": "base\n" });
  const candidateId = computeCandidateIdentitySync(repo, { includeUntracked: true }).candidateId;
  const agent = new AutonomousAgent({ endpoint: "http://127.0.0.1:9/v1", model: "test", maxSteps: 4,
    temperature: 0, workspace: repo, shell: "bash" });
  t.after(() => { agent.shutdown(); fs.rmSync(repo, { recursive: true, force: true }); });
  agent.setApprovalMode("review");
  const policy = { workspaceId: "workspace", candidateId, profileDigest: "b".repeat(64),
    actor: "agent" as const, role: agent.role ?? "", readOnly: false, sandbox: remoteLocalSandboxDigest(agent),
    tool: "run_command" as const, resources: { cpu: 1, memoryBytes: 1024, storageBytes: 1024, pids: 2 },
    networkOrigins: [] as string[], artifactRead: [] as string[], artifactWrite: [] as string[],
    maxOutputBytes: 4096, maxArtifactBytes: 4096, deadlineMs: 5000 };
  const discovery = { enabled: true, expectedEndpoint: "endpoint", authenticatedEndpoint: "endpoint",
    profileDigest: policy.profileDigest, capability: "proc_exec", nowMs: 1500,
    requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup"], resources: policy.resources };
  const request = { operationId: "remote", attemptId: "attempt", leaseEpoch: 1, backendId: "backend",
    endpointId: "endpoint", workerId: "worker", workspaceId: policy.workspaceId, candidateId,
    profileDigest: policy.profileDigest, policyDigest: remotePolicyDigest(policy), tool: "run_command",
    args: { command: "echo test" }, deadlineMs: 5000 };
  let approved = false;
  const authorize = createRemoteAuthority({ agent, actor: "agent", currentPolicy: () => policy,
    onConfirm: async () => approved });
  const binding = bindRemoteRequest(request);
  assert.equal(await authorize(request, binding, discovery), false);
  approved = true;
  assert.equal(await authorize(request, binding, discovery), true);
  let prompts = 0, approvalCurrent = true;
  const reuse = createRemoteAuthority({ agent, actor: "agent", currentPolicy: () => policy,
    approvalCurrent: () => approvalCurrent, onConfirm: async () => { prompts++; return approvalCurrent; } });
  assert.equal(await reuse(request, binding, discovery), true);
  assert.equal(await reuse(request, binding, discovery), true);
  assert.equal(prompts, 1);
  approvalCurrent = false;
  assert.equal(await reuse(request, binding, discovery), false);
  assert.equal(prompts, 2);
  const controller = new AbortController();
  let settle!: (answer: boolean) => void, started!: () => void, latePrompts = 0, seenSignal: AbortSignal | undefined;
  const promptStarted = new Promise<void>(resolve => { started = resolve; });
  const cancellable = createRemoteAuthority({ agent, actor: "agent", currentPolicy: () => policy,
    approvalCurrent: () => true, onConfirm: async (_tool, _args, signal) => {
      latePrompts++;
      if (latePrompts > 1) return true;
      seenSignal = signal;
      const pending = new Promise<boolean>(resolve => { settle = resolve; });
      started();
      return pending;
    } });
  const pending = cancellable(request, binding, discovery, controller.signal);
  await promptStarted;
  controller.abort();
  settle(true);
  assert.equal(await pending, false, "a late answer cannot authorize a cancelled request");
  assert.equal(seenSignal, controller.signal);
  assert.equal(await cancellable(request, binding, discovery), true);
  assert.equal(latePrompts, 2, "late approval must not enter the approval cache");
  const effective = agent.getEffectiveTools.bind(agent);
  const revoked = createRemoteAuthority({ agent, actor: "agent", currentPolicy: () => policy,
    onConfirm: async () => { agent.getEffectiveTools = () => []; return true; } });
  try { assert.equal(await revoked(request, binding, discovery), false); }
  finally { agent.getEffectiveTools = effective; }
  assert.equal(await authorize(request, binding, { ...discovery, resources: { ...policy.resources, cpu: 2 } }), false);
  const skillRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nxe-skill-"));
  t.after(() => fs.rmSync(skillRoot, { recursive: true, force: true }));
  const skill = path.join(skillRoot, "SKILL.md");
  fs.writeFileSync(skill, "Reviewed instructions");
  const integrity = process.env.NEXUS_SKILL_INTEGRITY;
  process.env.NEXUS_SKILL_INTEGRITY = "live";
  try {
    agent.skillActivations.activate({ skillName: "fixture", sourcePath: skill, sourceClass: "user",
      content: "Reviewed instructions", taskId: "task" });
    assert.equal(await authorize(request, binding, discovery), true);
    const drifted = createRemoteAuthority({ agent, actor: "agent", currentPolicy: () => policy,
      onConfirm: async () => { fs.writeFileSync(skill, "Changed instructions"); return true; } });
    assert.equal(await drifted(request, binding, discovery), false, "the skill changed while the operator decided");
  } finally {
    agent.skillActivations.deactivate();
    if (integrity === undefined) delete process.env.NEXUS_SKILL_INTEGRITY; else process.env.NEXUS_SKILL_INTEGRITY = integrity;
  }
  policy.networkOrigins.push("https://example.invalid");
  assert.equal(await authorize(request, binding, discovery), false);
  policy.networkOrigins.pop();
  fs.writeFileSync(path.join(repo, "a.txt"), "changed\n");
  assert.equal(await authorize(request, binding, discovery), false);
});

test("remote invocation consumes the existing budget once and refuses failed persistence", () => {
  const tracker = ExecutionTracker.fresh();
  let writes = 0;
  const budget = { tracker, maximum: 1, persist: () => { writes++; return true; } };
  const owner = { durable: true, activeToolInvocationBudget: budget, getTaskId: () => "task",
    getStateManager: () => ({ loadTaskState: () => ({ objective: { execution: { toolInvocations: tracker.data.toolInvocations } } }) }) };
  assert.equal(reserveRemoteToolInvocation(owner as any), true);
  assert.equal(reserveRemoteToolInvocation(owner as any), false);
  assert.equal(writes, 1);
  const failed = { tracker: ExecutionTracker.fresh(), maximum: 1, persist: () => false };
  assert.equal(reserveRemoteToolInvocation({ ...owner, activeToolInvocationBudget: failed } as any), false);
  assert.equal(reserveRemoteToolInvocation({ ...owner, durable: false } as any), false);
  assert.equal(reserveRemoteToolInvocation({ ...owner, activeToolInvocationBudget: {
    tracker: ExecutionTracker.fresh(), maximum: 1, persist: () => true,
  }, getStateManager: () => ({ loadTaskState: () => ({ objective: { execution: { toolInvocations: 0 } } }) }) } as any), false);
  assert.equal(reserveRemoteToolInvocation(undefined), false);
});

test("read-only and delegated authority cannot be widened by remote admission", async t => {
  const repo = makeRepo({ "a.txt": "base\n" });
  const candidateId = computeCandidateIdentitySync(repo, { includeUntracked: true }).candidateId;
  const agent = new AutonomousAgent({ endpoint: "http://127.0.0.1:9/v1", model: "test", maxSteps: 4,
    temperature: 0, workspace: repo, shell: "bash", readOnly: true });
  t.after(() => { agent.shutdown(); fs.rmSync(repo, { recursive: true, force: true }); });
  const policy = { workspaceId: "workspace", candidateId, profileDigest: "b".repeat(64),
    actor: "agent" as const, role: agent.role ?? "", readOnly: true, sandbox: remoteLocalSandboxDigest(agent),
    tool: "run_command" as const, resources: { cpu: 1, memoryBytes: 1024, storageBytes: 1024, pids: 2 },
    networkOrigins: [] as string[], artifactRead: [] as string[], artifactWrite: [] as string[],
    maxOutputBytes: 4096, maxArtifactBytes: 4096, deadlineMs: 5000 };
  const discovery = { enabled: true, expectedEndpoint: "endpoint", authenticatedEndpoint: "endpoint",
    profileDigest: policy.profileDigest, capability: "proc_exec", nowMs: 1500,
    requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup", "read_only_workspace"], resources: policy.resources };
  const request = { operationId: "remote", attemptId: "attempt", leaseEpoch: 1, backendId: "backend",
    endpointId: "endpoint", workerId: "worker", workspaceId: "workspace", candidateId,
    profileDigest: policy.profileDigest, policyDigest: remotePolicyDigest(policy), tool: "run_command",
    args: { command: "touch forbidden" }, deadlineMs: 5000 };
  const authorize = createRemoteAuthority({ agent, actor: "agent", currentPolicy: () => policy, onConfirm: async () => true });
  assert.equal(await authorize(request, bindRemoteRequest(request), discovery), false);
  assert.equal(fs.existsSync(path.join(repo, "forbidden")), false);
});

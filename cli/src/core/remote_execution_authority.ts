import { isDeepStrictEqual } from "node:util";
import type { AutonomousAgent } from "../agent.js";
import type { ToolCall } from "../types.js";
import type { ConfirmHandler } from "./agent_support.js";
import { computeCandidateIdentitySync } from "./candidate.js";
import { argsFingerprint } from "./operation_identity.js";
import { admitToolCall, confirmToolCall, decideToolCall, liveSkillIntegrity } from "./tool_pipeline.js";
import { bindRemoteRequest, type RemoteBinding, type RemoteRequest } from "./remote_execution_binding.js";
import type { DiscoveryRequirements } from "./remote_execution_discovery.js";
import { withDurableSync } from "./durable_file.js";

export { remotePolicyDigest, type RemoteExecutionPolicy } from "./remote_execution_policy.js";
import { remotePolicyDigest, type RemoteExecutionPolicy } from "./remote_execution_policy.js";

/** Use the same active objective budget that the local turn or parent owns. */
export function reserveRemoteToolInvocation(agent: AutonomousAgent | undefined): boolean {
  const budget = agent?.activeToolInvocationBudget;
  if (!agent?.durable || !budget) return false;
  try {
    if (budget.tracker.admitToolInvocations(1, budget.maximum) !== 1) return false;
    if (!withDurableSync(() => budget.persist())) return false;
    // A successful progress callback may be a no-op during restoration.
    // Require the active owner's actual durable record to contain the reservation.
    const saved = agent.getStateManager().loadTaskState(agent.getTaskId());
    return agent.activeToolInvocationBudget === budget &&
      saved.objective?.execution?.toolInvocations === budget.tracker.data.toolInvocations;
  } catch { return false; }
}

export function remoteLocalSandboxDigest(agent: AutonomousAgent): string {
  return argsFingerprint("nexus.remote.local-sandbox.v1", {
    setting: agent.getEffectiveSandboxSetting() ?? null, profile: agent.getConfig().sandboxProfile ?? null,
  });
}

/**
 * Offline admission seam. Reuses the same tool admission, decision and
 * confirmation functions as local dispatch. The caller supplies the actual
 * agent and trusted current policy source. No execution is performed here.
 */
export function createRemoteAuthority(options: {
  agent: AutonomousAgent;
  actor: "agent" | "subagent";
  currentPolicy: () => RemoteExecutionPolicy;
  onConfirm?: ConfirmHandler;
  /** The existing approval lifecycle must confirm that a prior decision remains valid. */
  approvalCurrent?: (binding: Readonly<RemoteBinding>) => boolean;
}) {
  let confirmed: { hash: string; requiredHuman: boolean } | undefined;
  return async (request: Readonly<RemoteRequest>, binding: Readonly<RemoteBinding>,
    discovery: Omit<DiscoveryRequirements, "authenticatedEndpoint" | "nowMs" | "capability" | "profileDigest">,
    signal?: AbortSignal): Promise<boolean> => {
    try {
      if (signal?.aborted) return false;
      const { agent, actor } = options;
      const policy = structuredClone(options.currentPolicy());
      const policyHash = remotePolicyDigest(policy);
      const workspace = agent.getActiveWorktree()?.worktreePath ?? agent.getConfig().workspace;
      const matches = () => {
        const p = options.currentPolicy();
        return remotePolicyDigest(p) === policyHash && request.policyDigest === policyHash &&
          isDeepStrictEqual(bindRemoteRequest(request), binding) &&
          agent.getEffectiveTools().some(t => t.function.name === request.tool) &&
          p.actor === actor && p.role === (agent.role ?? "") && p.readOnly === agent.isReadOnly() &&
          p.sandbox === remoteLocalSandboxDigest(agent) && p.tool === request.tool &&
          p.workspaceId === request.workspaceId && p.candidateId === request.candidateId &&
          p.profileDigest === request.profileDigest && request.deadlineMs <= p.deadlineMs &&
          isDeepStrictEqual(p.resources, discovery.resources) &&
          ["workspace_confinement", "network_policy", "process_cleanup",
            ...(p.readOnly ? ["read_only_workspace"] : [])].every(g => discovery.requiredGuarantees.includes(g)) &&
          workspace === (agent.getActiveWorktree()?.worktreePath ?? agent.getConfig().workspace);
      };
      if (!matches() || !agent.getEffectiveTools().some(t => t.function.name === request.tool)) return false;
      const candidateMatches = () => {
        const candidate = computeCandidateIdentitySync(workspace, { includeUntracked: true });
        return candidate.isGit && candidate.candidateId === request.candidateId;
      };
      if (!candidateMatches()) return false;
      const call: ToolCall = { id: request.attemptId, type: "function",
        function: { name: request.tool, arguments: JSON.stringify(request.args) } };
      const admitted = admitToolCall.call(agent, call, 0, actor, request.tool, request.args, false);
      if ("receipt" in admitted || argsFingerprint(request.tool, admitted.args) !== argsFingerprint(request.tool, request.args)) return false;
      const context = { workspaceRoot: workspace, readOnly: agent.isReadOnly(), dryRun: agent.getConfig().dryRun };
      const invocation = { toolName: request.tool, args: admitted.args, actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration" };
      const engine = agent.getAuthorityEngine();
      if (!(await engine.admit(invocation, context)).admitted || !(await engine.confine(invocation, context)).confined) return false;
      if (signal?.aborted) return false;
      const onConfirm: ConfirmHandler | undefined = options.onConfirm && (async (tool, args, _localSignal, decisionOptions) => {
        if (signal?.aborted) throw new Error("Remote authorization cancelled");
        const requiredHuman = Boolean(decisionOptions?.requireOperatorDecision);
        if (confirmed?.hash === binding.requestHash && (!requiredHuman || confirmed.requiredHuman) && options.approvalCurrent?.(binding)) return true;
        const approved = await options.onConfirm!(tool, args, signal, decisionOptions);
        // Throw before confirmToolCall can publish approval or denial side effects.
        if (signal?.aborted) throw new Error("Remote authorization cancelled");
        confirmed = approved ? { hash: binding.requestHash, requiredHuman } : undefined;
        return approved;
      });
      const decision = decideToolCall.call(agent, { call, currentStep: 0, actor, onConfirm,
        toolName: request.tool, args: admitted.args, dispatch: 0, skillAttr: () => ({}), recordReceipt: (r: unknown) => r });
      if ("receipt" in decision) return false;
      const confirmation = await confirmToolCall.call(agent, "ask" in decision ? decision.ask : decision.run);
      if (signal?.aborted || "receipt" in confirmation) return false;
      // Confirmation can await an operator. Check current policy, candidate and active skill again.
      const admittedNow = await engine.admit(invocation, { ...context, readOnly: agent.isReadOnly() });
      const confinedNow = await engine.confine(invocation, { ...context, readOnly: agent.isReadOnly() });
      return !signal?.aborted && admittedNow.admitted && confinedNow.confined && matches() && candidateMatches() &&
        !liveSkillIntegrity(agent).blocked && !agent.getConfig().dryRun && (!confirmed || !options.approvalCurrent || options.approvalCurrent(binding));
    } catch { return false; }
  };
}

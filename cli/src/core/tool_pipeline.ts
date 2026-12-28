import { activeDelegate } from "./delegation_preflight.js";
/**
 * The extracted argument, admission, execution, and post-execution phases of `dispatchToolCallImpl`.
 * These helpers preserve the caller's side-effect order; the dispatcher coordinates their results.
 */
import { createHash, randomUUID } from "node:crypto";
import * as path from "node:path";
import type { ToolCall } from "../types.js";
import { type EffectClass } from "./capabilities.js";
import { PolicyContext } from "./approval_policy.js";
import { isWorkspaceTrusted } from "../workspace_trust.js";
import { oneLine } from "../skills.js";
import { VERIFICATION_CONFIG_PROTECTED, splitSubcommands, type VerificationEditContext, type VerificationShellChange } from "../security.js";
import { decideManagedCommand, describeSource, permitsEgressHost, type EffectivePolicy } from "./managed_policy.js";
import { approvalDecisionSource, clampApprovalSettings, humanRequirementForEffect, type HumanRequirement } from "./policy_runtime.js";
import { sandboxNetworkNotice } from "../sandbox.js";
import { recordUnverifiableTestEdit } from "./regression_obligations.js";
import { decideCommand, describePrefix, type CommandVerdict, type CommandRuleDecision } from "./command_rules.js";
import { redactSecrets } from "../ui.js";
import { buildNeedsInput, type NeedsInputQuestion } from "./needs_input.js";
import { skillConfirmWorkspaceEnabled } from "./skill_activation.js";
import { normalizeToolArguments } from "./tool_arguments.js";
import { forbiddenDeletion } from "../tools.js";
import { repairJsonWithClass, isWriteOrExecTool } from "../parser.js";
import { roleToolAllowList, roleToolDenyList } from "./roles.js";
import { extractTargetResources, type ExecutionReceipt } from "./spine.js";
import * as fs from "node:fs";
import {
  skillConstraintsEnabled,
  resolveSkillToolAllowed,
  skillIntegrityMode,
} from "./skill_activation.js";
import { FILE_EDIT_TOOLS, describeChange, editTarget, snapshot } from "../file_diff.js";
import { hasExecutedTests, isFilteredVerifierCommand, isVerifierDeliverableBound, verifierTimeoutSecs } from "../tester.js";
import type { AutonomousAgent } from "../agent.js";
import type { ConfirmHandler } from "./agent_support.js";
import {
  failedCheckFrom,
  attemptEvidence,
  recordAttempt,
  convergenceSignal,
  convergenceHistory,
} from "./objective.js";
import {
  buildEnvironmentProfile,
  completionObligationBlockers,
  validationExecutionContext,
  computeValidationFingerprint,
  invalidateValidationChecks,
  recordValidationCheck,
  recordValidationFailureAndPlanCorrection,
} from "./task_contract.js";
import { invalidateContextEvidence } from "./context_discovery.js";
import { judgeWithoutCopy, trustedDeliverablesFromBaseline } from "./independent_check.js";
import { recordTestEdit } from "./regression_obligations.js";
import { toolGroupOf } from "./tool_groups.js";
import { batchReadDelivered } from "./observation_identity.js";
import { maskedOutputId } from "./tool_output_mask.js";
import { MAY_OUTLIVE_COMMAND, logAudit, observationKey, observationsWithOutput, egressOriginOf, READ_ONLY_TOOLS, type ApprovalDecisionContext } from "./agent_support.js";
import { appendDeniedApprovalRecord, extractApprovalTargetPath, type SessionApprovalSink } from "./denied_approvals.js";
import { redactForPersistence } from "./persistence_protection.js";
import { argsFingerprint } from "./operation_identity.js";
import type { InvocationContext } from "./spine.js";
import { isCapabilityPermittedInReadOnly } from "./capability_availability.js";
import { isSafeReadOnlyCommand, READ_ONLY_MUTATING_CAPABILITY_ALLOWLIST } from "./authority.js";
import { effectiveSearchBackendHosts } from "../search_web.js";
import { InformationFlowBoundary } from "./egress.js";

type FileSnapshot = ReturnType<typeof snapshot>;

/** Partial or malformed execution evidence cannot be recorded as a verifier attempt. */
export function shouldRecordRunTestsAttempt(parsed: {
  command?: unknown;
  noVerifier?: unknown;
  cancelled?: unknown;
  evidenceMissing?: unknown;
}): boolean {
  return typeof parsed.command === "string"
    && parsed.command !== "none"
    && !parsed.noVerifier
    && parsed.cancelled !== true
    && parsed.evidenceMissing !== true;
}

/** The runner's deadline is a distinct durable attempt outcome, even if output parsing reports a pass. */
export function runTestsAttemptStatus(
  parsed: { passed?: unknown; timedOut?: unknown },
  receiptSucceeded: boolean,
  hasExecuted: boolean,
): "PASSED" | "FAILED" | "TIMED_OUT" {
  if (parsed.timedOut === true) return "TIMED_OUT";
  return parsed.passed === true && receiptSucceeded && hasExecuted ? "PASSED" : "FAILED";
}

export function parseToolArguments(call: ToolCall): { args: any; structurallyRepaired: boolean } {
  const toolName = call.function.name;
  let args: any = {};
  let structurallyRepaired = (call as any).repaired === "structural";

  try {
    args =
      typeof call.function.arguments === "string"
        ? JSON.parse(call.function.arguments)
        : call.function.arguments;
  } catch {
    if (typeof call.function.arguments === "string") {
      try {
        const { value, repaired } = repairJsonWithClass(call.function.arguments);
        if (repaired === "structural") structurallyRepaired = true;
        args = value && typeof value === "object" ? value : { raw: call.function.arguments };
      } catch {
        structurallyRepaired = true;
        args = toolName === "task_completed" ? {} : { raw: call.function.arguments };
      }
    } else {
      args = toolName === "task_completed" ? {} : { raw: call.function.arguments };
    }
  }

  return { args, structurallyRepaired };
}

function recordIsolatedAdmissionDenial(
  agent: any,
  currentStep: number,
  callId: string,
  toolName: string,
  receipt: ExecutionReceipt,
): void {
  if (!agent.isolatedReviewer || receipt.status !== "DENIED") return;
  agent.deniedToolReceipts = [...(agent.deniedToolReceipts || []), receipt].slice(-64);
  const reason = receipt.denialReason || "POLICY_DENIED";
  agent.flightRecorder?.recordToolResult(currentStep, callId, toolName, false, receipt.error || "Tool denied", 0, reason);
  logAudit({
    workspace: agent.config.workspace,
    tool: toolName,
    args: { surface: "isolated-reviewer", status: "DENIED", denialReason: reason, readOnly: agent.isReadOnly() },
    success: false,
    durationMs: 0,
    error: receipt.error,
  });
}

function shouldDeferRoleCheckToReadOnly(agent: any, toolName: string): boolean {
  if (!agent.isReadOnly() || !isWriteOrExecTool(toolName) || toolName === "run_command") return false;
  const capForRole = agent.capabilityRegistry.getByToolName(toolName);
  return !capForRole || !isCapabilityPermittedInReadOnly(capForRole, READ_ONLY_MUTATING_CAPABILITY_ALLOWLIST).permitted;
}

/** WP-GS-02 live integrity: whether the active skill's file no longer matches what was activated. */
export function liveSkillIntegrity(agent: Pick<AutonomousAgent, "skillActivations">): { blocked: boolean; reason?: string } {
  const cur = agent.skillActivations?.current?.();
  if (!cur || skillIntegrityMode() !== "live") return { blocked: false };
  return agent.skillActivations.liveIntegrityBlocked(() => {
    try {
      const raw = fs.readFileSync(cur.sourcePath, "utf8");
      const close = raw.indexOf("\n---", 3);
      if (raw.startsWith("---") && close > 0) return raw.slice(close + 4).trim();
      return raw.trim();
    } catch {
      return null;
    }
  });
}

/** Argument normalization and the pre-approval admission checks, in their original order. */
export function admitToolCall(
  this: any,
  call: ToolCall,
  currentStep: number,
  actor: "agent" | "subagent",
  toolName: string,
  args: any,
  structurallyRepaired: boolean,
): { args: any } | { receipt: ExecutionReceipt; shouldExit: boolean } {
  if (structurallyRepaired && isWriteOrExecTool(toolName)) {
    return {
      receipt: {
        invocationId: call.id,
        taskId: this.activeWorktree?.taskId || this.currentTaskId,
        actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
        capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || toolName,
        toolName,
        targetResources: [],
        success: false,
        output: "",
        error: `Tool call "${toolName}" rejected: arguments required structural JSON repair (truncated or unclosed string/bracket). Re-issue the call with complete valid JSON arguments.`,
        durationMs: 0,
        candidateMutated: false,
        status: "DENIED",
        timestamp: new Date().toISOString(),
        simulated: Boolean(this.config.dryRun),
      },
      shouldExit: false,
    };
  }

  args = normalizeToolArguments(toolName, args, this.getEffectiveTools());

  const skillAttr = () => this.skillActivations?.attribution?.() ?? {};
  const recordReceipt = (receipt: ExecutionReceipt) => {
    this.lastToolReceipts = [...(this.lastToolReceipts || []), receipt].slice(-32);
    recordIsolatedAdmissionDenial(this, currentStep, call.id, toolName, receipt);
    return receipt;
  };

  // Delegated authority is checked at the dispatcher as well as when schemas are built. This is the
  // enforcement point for malformed/native/text tool calls and extension tools alike.
  if (this.delegatedToolAllowList && !this.delegatedToolAllowList.has(toolName)) {
    return {
      receipt: recordReceipt({
        invocationId: call.id,
        taskId: this.activeWorktree?.taskId || this.currentTaskId,
        actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
        capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || toolName,
        toolName,
        targetResources: extractTargetResources(toolName, args),
        success: false,
        output: "",
        error: `Delegation authority denied tool '${toolName}'.`,
        durationMs: 0,
        candidateMutated: false,
        status: "DENIED",
        denialReason: "DELEGATION_AUTHORITY",
        timestamp: new Date().toISOString(),
        simulated: Boolean(this.config.dryRun),
        ...skillAttr(),
      }),
      shouldExit: false,
    };
  }

  // A restricted role is refused any tool outside its allow-list, whatever the model was told or claims. A write or
  // exec call in read-only mode is left to the read-only check ONLY when read-only unconditionally denies it;
  // `run_command` is never exempted because read-only mode allows `isSafeReadOnlyCommand` under `AuthorityAdmissionEngine`.
  const roleAllowed = roleToolAllowList(this.role);
  const roleDenied = roleToolDenyList(this.role);
  const denyListed = Boolean(roleDenied?.has(toolName));
  if (denyListed || (roleAllowed && !roleAllowed.has(toolName) && !shouldDeferRoleCheckToReadOnly(this, toolName))) {
    return {
      receipt: recordReceipt({
        invocationId: call.id,
        taskId: this.activeWorktree?.taskId || this.currentTaskId,
        actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
        capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || toolName,
        toolName,
        targetResources: [],
        success: false,
        output: "",
        error: denyListed
          ? `Tool "${toolName}" is not available to role '${this.role}': tools that reach outside the task (${[...roleDenied!].join(", ")}) are not part of that role. Do the work with the tools you have, or report what you could not do.`
          : `Tool "${toolName}" is not permitted for role '${this.role}'. Permitted tools: ${[...roleAllowed!].join(", ")}.`,
        durationMs: 0,
        candidateMutated: false,
        status: "DENIED",
        ...(this.isolatedReviewer ? { denialReason: denyListed ? "ROLE_DENY_LIST" : "ROLE_TOOL_DENIED" } : {}),
        timestamp: new Date().toISOString(),
        simulated: Boolean(this.config.dryRun),
        ...skillAttr(),
      }),
      shouldExit: false,
    };
  }

  // WP-GS-03: optional skill constraint intersection (never expands session authority).
  if (toolName !== "activate_skill" && skillConstraintsEnabled()) {
    const cur = this.skillActivations?.current?.();
    if (cur && !resolveSkillToolAllowed(toolName, cur.constraints)) {
      return {
        receipt: recordReceipt({
          invocationId: call.id,
          taskId: this.activeWorktree?.taskId || this.currentTaskId,
          actor,
          executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
          capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || toolName,
          toolName,
          targetResources: extractTargetResources(toolName, args),
          success: false,
          output: "",
          error: `Skill constraint denied: tool '${toolName}' is not permitted while skill '${cur.skillName}' is active.`,
          durationMs: 0,
          candidateMutated: false,
          status: "DENIED",
          denialReason: "SKILL_CONSTRAINT",
          timestamp: new Date().toISOString(),
          simulated: Boolean(this.config.dryRun),
          ...skillAttr(),
        }),
        shouldExit: false,
      };
    }
  }

  // WP-GS-02 live integrity: block tools if activated skill file drifted.
  if (toolName !== "activate_skill") {
    const check = liveSkillIntegrity(this);
    if (check.blocked) {
      return {
        receipt: recordReceipt({
          invocationId: call.id,
          taskId: this.activeWorktree?.taskId || this.currentTaskId,
          actor,
          executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
          capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || toolName,
          toolName,
          targetResources: [],
          success: false,
          output: "",
          error: check.reason || "SKILL_INTEGRITY",
          durationMs: 0,
          candidateMutated: false,
          status: "DENIED",
          denialReason: "SKILL_INTEGRITY",
          timestamp: new Date().toISOString(),
          simulated: Boolean(this.config.dryRun),
          ...skillAttr(),
        }),
        shouldExit: false,
      };
    }
  }

  // Decision #4 / F-06: never restore vaulted secrets before UI display, flight recording,
  // approval prompts, or egress quarantine. Rehydration happens strictly inside ExecutionSpine
  // Stage 4 (egressQuarantine) and only for authorized local built-in HOST_LOCAL sinks.

  if (this.flightRecorder) {
    this.flightRecorder.recordToolCall(currentStep, call.id, toolName, args);
  }

  // Safety guard against dangerous deletion targets: denied before dispatch or any approval prompt.
  const refusedDeletion = toolName === "delete_file" ? forbiddenDeletion(this.config.workspace, String(args.path || "")) : null;
  if (refusedDeletion) {
    return {
      receipt: {
        invocationId: call.id,
        taskId: this.activeWorktree?.taskId || this.currentTaskId,
        actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
        capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || "fs_delete",
        toolName,
        targetResources: extractTargetResources(toolName, args),
        success: false,
        output: "",
        error: `${refusedDeletion}.`,
        durationMs: 0,
        candidateMutated: false,
        status: "DENIED",
        timestamp: new Date().toISOString(),
        simulated: Boolean(this.config.dryRun),
      },
      shouldExit: false,
    };
  }

  return { args };
}

export type ToolApprovalState = Record<string, any>;

export type ToolApprovalDecision =
  | { receipt: ExecutionReceipt; shouldExit: boolean }
  | { ask: ToolApprovalState }
  | { run: ToolApprovalState };

function isBlockedByCheckpointFallback(
  agent: any,
  toolName: string,
  args: any,
  effect: string,
): boolean {
  if (!agent.checkpointReadOnlyFallback) return false;
  if (["egress", "delegate", "context_inject", "write_workspace"].includes(effect)) return true;
  return effect === "exec" && (toolName !== "run_command" || !isSafeReadOnlyCommand(args?.command, undefined, agent.config.workspace));
}

function checkReadOnlyAndManagedEgress(
  agent: any,
  toolName: string,
  args: any,
  cap: any,
  effect: string,
  managed: any,
): { message: string; reason: string } | undefined {
  // Decision #1 / F-02: --read-only denies ALL external egress by default (regardless of mutating flag),
  // before approval evaluation so read-only mode can never auto-approve egress or emit spurious prompts.
  if (agent.isReadOnly()) {
    const effectiveCap = cap ?? { id: toolName, modelToolName: toolName, effect, mutating: effect !== "read_workspace" && effect !== "internal" };
    const roDecision = isCapabilityPermittedInReadOnly(effectiveCap, READ_ONLY_MUTATING_CAPABILITY_ALLOWLIST);
    if (!roDecision.permitted && effect === "egress") {
      return {
        message: roDecision.reason || `Read-only mode violation: Egress tool '${toolName}' is denied in read-only mode.`,
        reason: "READ_ONLY_EGRESS_DENIED",
      };
    }
  }
  // A managed `egress.allowed_domains` decides the destination a call names (both explicit `args.url` and
  // `search_web` effective backend hosts). The project's own list keeps its check inside fetch/search;
  // here the merged list applies before approval or dispatch.
  if (effect !== "egress" || !managed.egress.allowed_domains.tiers.some((tier: any) => tier.source.tier !== "project")) {
    return undefined;
  }
  if (typeof args.url === "string") {
    let hostName = "";
    try {
      hostName = new URL(args.url).hostname;
    } catch {
      // A destination that cannot be read cannot be shown to be on the list.
    }
    if (!hostName) {
      return {
        message: `Error: '${String(args.url).slice(0, 120)}' is not a URL whose host can be checked against the managed allowlist (egress.allowed_domains). ${describeSource(managed.egress.allowed_domains.source)}`,
        reason: "MANAGED_POLICY_EGRESS",
      };
    }
    const reachable = permitsEgressHost(managed, hostName);
    if (!reachable.allowed) return { message: `Error: ${reachable.message}`, reason: "MANAGED_POLICY_EGRESS" };
    return undefined;
  }
  if (toolName === "search_web") {
    for (const hostName of effectiveSearchBackendHosts()) {
      if (!hostName) {
        return {
          message: `Error: Configured search backend URL is invalid and cannot be verified against managed allowlist (egress.allowed_domains). ${describeSource(managed.egress.allowed_domains.source)}`,
          reason: "MANAGED_POLICY_EGRESS",
        };
      }
      const reachable = permitsEgressHost(managed, hostName);
      if (!reachable.allowed) return { message: `Error: ${reachable.message}`, reason: "MANAGED_POLICY_EGRESS" };
    }
  }
  return undefined;
}

export function decideToolCall(this: any, input: ToolApprovalState): ToolApprovalDecision {
  const { call, currentStep, actor, onConfirm, toolName, args, dispatch, subject, skillAttr, recordReceipt } = input;
  const cap = this.capabilityRegistry.getByToolName(toolName);
  // Tools outside the registry (MCP servers, plugins) are treated as running code: review mode asks before them.
  const effect: EffectClass = cap ? cap.effect : READ_ONLY_TOOLS.has(toolName) ? "read_workspace" : "exec";
  const egressOrigin = effect === "egress" ? egressOriginOf(toolName, args) : undefined;
  const isTrusted = isWorkspaceTrusted(this.config.workspace, this.isReadOnly());
  const mode = this.getApprovalMode();
  if (isBlockedByCheckpointFallback(this, toolName, args, effect)) {
    const cancelMsg = `Read-only fallback: ${toolName} is disabled because the workspace could not be safely checkpointed.`;
    if (this.flightRecorder) {
      this.flightRecorder.recordToolResult(
        currentStep,
        call.id,
        toolName,
        false,
        cancelMsg,
        0,
        "CHECKPOINT_READ_ONLY_FALLBACK"
      );
    }
    this.observer?.onToolEnd?.({ dispatch, callId: call.id, tool: toolName, success: false, output: "", error: cancelMsg });
    return {
      receipt: {
        invocationId: call.id,
        taskId: this.activeWorktree?.taskId || this.currentTaskId,
        actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
        capabilityId: cap?.id || toolName,
        toolName,
        targetResources: extractTargetResources(toolName, args),
        success: false,
        output: "",
        error: cancelMsg,
        durationMs: 0,
        candidateMutated: false,
        status: "DENIED",
        denialReason: "CHECKPOINT_READ_ONLY_FALLBACK",
        timestamp: new Date().toISOString(),
        simulated: Boolean(this.config.dryRun),
      },
      shouldExit: false,
    };
  }
  // WP-GS-04: optional confirm on workspace skill activation (isUntrustedSource).
  let activateIsUntrustedSource = false;
  if (toolName === "activate_skill" && skillConfirmWorkspaceEnabled()) {
    const named = typeof args?.name === "string" ? this.skillManager.getSkill(args.name) : null;
    activateIsUntrustedSource = Boolean(named?.isWorkspaceSkill);
  }
  const verificationSecurity = this.bridge.getSecurityManager();
  // GV-1: the effective policy of this workspace. Its command prefixes and `approval.require_human` ask in every mode,
  // and the approval settings are clamped here whatever built this agent's configuration.
  const managed: EffectivePolicy = verificationSecurity.getEffectivePolicy();
  const managedCommand = toolName === "run_command" && typeof args.command === "string" ? decideManagedCommand(managed, splitSubcommands(args.command)) : undefined;
  const human: HumanRequirement | undefined = managedCommand?.decision === "prompt" ? { message: managedCommand.message, source: managedCommand.source } : humanRequirementForEffect(managed, effect);
  const askedContext: PolicyContext = {
    mode,
    trusted: isTrusted,
    sandbox: this.config.sandbox,
    approvedEgressOrigins: this.approvedEgressOrigins,
    egressOrigin,
    fullAccess: Boolean(this.config.fullAccess) && !this.isReadOnly(),
    isUntrustedSource: activateIsUntrustedSource,
  };
  const policyContext: PolicyContext = clampApprovalSettings(managed, askedContext, human);
  const policyDenial = (cancelMsg: string, denialReason: string) => {
    if (this.flightRecorder) this.flightRecorder.recordToolResult(currentStep, call.id, toolName, false, cancelMsg, 0, denialReason);
    this.observer?.onToolEnd?.({ dispatch, callId: call.id, tool: toolName, success: false, output: "", error: cancelMsg, denied: true });
    return {
      receipt: {
        invocationId: call.id,
        taskId: this.activeWorktree?.taskId || this.currentTaskId,
        actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
        capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || "unknown",
        toolName,
        targetResources: extractTargetResources(toolName, args),
        success: false,
        output: "",
        error: cancelMsg,
        durationMs: 0,
        candidateMutated: false,
        status: "DENIED",
        denialReason,
        timestamp: new Date().toISOString(),
        simulated: Boolean(this.config.dryRun),
      } as ExecutionReceipt,
      shouldExit: false,
    };
  };
  if (managedCommand?.decision === "forbidden") {
    return policyDenial(`Error: ${managedCommand.message} It is not run in any mode. Do the work another way, or report what you could not do.`, "MANAGED_POLICY_FORBIDDEN");
  }
  const egressDenial = checkReadOnlyAndManagedEgress(this, toolName, args, cap, effect, managed);
  if (egressDenial) return policyDenial(egressDenial.message, egressDenial.reason);
  // DV-3: a test edited through the shell is recorded against the obligation that names it (the CS-2 snapshot and diff).
  verificationSecurity.setShellChangeObserver(this.objective?.obligations?.length ? (changes: VerificationShellChange[], scan: { complete: boolean }) => {
    if (!this.objective) return;
    if (!scan.complete) {
      recordUnverifiableTestEdit(this.objective, "<workspace-scan>", "The bounded shell snapshot did not cover the entire workspace; verification-file edits may be missing.");
    }
    for (const c of changes) {
      if (c.class !== "test_file") continue;
      if (c.beforeText === undefined) {
        recordUnverifiableTestEdit(this.objective, c.path, "The changed test file exceeded the retained snapshot size, so weakening could not be assessed.");
        continue;
      }
      recordTestEdit(this.objective, { path: c.path, before: c.beforeText, after: c.afterText ?? "" });
    }
  } : undefined);
  const verificationAuthority: VerificationEditContext = {
    role: this.role,
    fullAccess: policyContext.fullAccess || (Boolean(this.config.dangerouslyBypassApprovalsAndSandbox) && !this.isReadOnly()),
    operator: Boolean(onConfirm),
  };
  let verificationEdit = verificationSecurity.verificationEditDecision(toolName, args, verificationAuthority);
  let verificationQuestion: NeedsInputQuestion | undefined;
  if (verificationEdit?.action === "deny" && verificationEdit.needsDecision) {
    // VC-9: nobody to ask. An answer from a previous blocked run settles it; otherwise the turn ends BLOCKED with the question.
    verificationQuestion = buildNeedsInput(
      "verification_edit",
      `Allow ${toolName} to change ${verificationEdit.path} (${verificationEdit.class}, rule '${verificationEdit.rule}')?`,
      { tool: toolName, path: verificationEdit.path, class: verificationEdit.class },
      toolName,
      verificationEdit.path,
      verificationEdit.class,
    );
    if (this.headlessDecision(verificationQuestion) === "approve") {
      verificationAuthority.approved = { path: verificationEdit.path };
      verificationEdit = verificationSecurity.verificationEditDecision(toolName, args, verificationAuthority);
      verificationQuestion = undefined;
    }
  }
  if (verificationEdit?.action === "deny") {
    const declined = verificationQuestion && this.operatorAnswers.get(verificationQuestion.id) === "decline";
    const cancelMsg = verificationSecurity.refuseVerificationEdit(verificationEdit, toolName, this.role).error
      + (verificationQuestion ? (declined ? " The operator declined this edit." : ` needs_input ${verificationQuestion.id}: the run ends BLOCKED so the operator can decide.`) : "");
    this.syncVerificationAttempts();
    if (this.flightRecorder) {
      this.flightRecorder.recordToolResult(currentStep, call.id, toolName, false, cancelMsg, 0, VERIFICATION_CONFIG_PROTECTED);
    }
    this.observer?.onToolEnd?.({ dispatch, callId: call.id, tool: toolName, success: false, output: "", error: cancelMsg });
    return {
      receipt: {
        invocationId: call.id,
        taskId: this.activeWorktree?.taskId || this.currentTaskId,
        actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
        capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || "unknown",
        toolName,
        targetResources: extractTargetResources(toolName, args),
        success: false,
        output: "",
        error: cancelMsg,
        durationMs: 0,
        candidateMutated: false,
        status: "DENIED",
        denialReason: VERIFICATION_CONFIG_PROTECTED,
        timestamp: new Date().toISOString(),
        simulated: Boolean(this.config.dryRun),
      },
      shouldExit: false,
    };
  }
  // CS-9: the operator's command rules. `forbidden` refuses in every mode; `prompt` asks unless --yes; `allow` removes the
  // normal prompt only (every other control below still applies). The deciding rule is recorded for the session export.
  if (this.commandRulesNotice) {
    // The file is refused whole (unchanged); the notice says what that costs, so a dropped `forbidden` is not a surprise.
    const notice = `[nexus] command_rules: ${this.commandRulesNotice} Its forbidden and prompt rules are NOT enforced until the file is fixed.`;
    this.commandRulesNotice = undefined;
    if (this.depth === 0) {
      if (this.observer?.onNotice) this.observer.onNotice(notice);
      else console.warn(notice);
    }
  }
  const operatorVerdict: CommandVerdict | null = toolName === "run_command" && typeof args.command === "string" ? decideCommand(this.commandRules, args.command) : null;
  // GV-1 `commands.disable_allow_rules`: the operator's `allow` rules are not used; `prompt` and `forbidden` keep working.
  const ruleVerdict = operatorVerdict?.decision === "allow" && managed.commands.disable_allow_rules.value ? null : operatorVerdict;
  const recordRule = (verdict: CommandVerdict, effectText: CommandRuleDecision["effect"]): void => {
    this.commandRuleDecisions.push({
      timestamp: new Date().toISOString(),
      tool: toolName,
      command: redactSecrets(String(args.command)).replace(/\s+/g, " ").slice(0, 200),
      decision: verdict.decision,
      effect: effectText,
      rule: verdict.rule.index,
      rules: verdict.rules.map((r) => r.index),
      prefix: describePrefix(verdict.rule),
      ...(verdict.rule.justification ? { justification: verdict.rule.justification } : {}),
    });
    if (this.commandRuleDecisions.length > 500) this.commandRuleDecisions.splice(0, this.commandRuleDecisions.length - 500);
    this.syncVerificationAttempts();
  };
  if (ruleVerdict?.decision === "forbidden") {
    recordRule(ruleVerdict, "refused");
    const cancelMsg = `Error: this command is refused by the operator's command rule ${ruleVerdict.rule.index} (forbidden: ${describePrefix(ruleVerdict.rule)})${ruleVerdict.rule.justification ? `: ${ruleVerdict.rule.justification}` : ""}. It is not run in any mode. Do the work another way, or report what you could not do.`;
    if (this.flightRecorder) this.flightRecorder.recordToolResult(currentStep, call.id, toolName, false, cancelMsg, 0, "COMMAND_RULE_FORBIDDEN");
    this.observer?.onToolEnd?.({ dispatch, callId: call.id, tool: toolName, success: false, output: "", error: cancelMsg, denied: true });
    return {
      receipt: {
        invocationId: call.id,
        taskId: this.activeWorktree?.taskId || this.currentTaskId,
        actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
        capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || "unknown",
        toolName,
        targetResources: extractTargetResources(toolName, args),
        success: false,
        output: "",
        error: cancelMsg,
        durationMs: 0,
        candidateMutated: false,
        status: "DENIED",
        denialReason: "COMMAND_RULE_FORBIDDEN",
        timestamp: new Date().toISOString(),
        simulated: Boolean(this.config.dryRun),
      },
      shouldExit: false,
    };
  }
  const injectionAsk = Boolean(onConfirm) && this.injectionApprovalNeeded(effect, currentStep);
  const reissuesInterrupted = this.interruptedCall !== undefined
    && (this.interruptedCall.toolName === "*" || this.interruptedCall.toolName === toolName)
    && (this.interruptedCall.argsHash === undefined || this.interruptedCall.argsHash === argsFingerprint(toolName, args));
  const policyAsk = this.approvalPolicy.requiresDecision(effect, policyContext);
  // A managed requirement for a human is not removed by an operator `allow` rule.
  const ruleSkipsPrompt = ruleVerdict?.decision === "allow" && !human;
  const ruleAsks = ruleVerdict?.decision === "prompt" && !policyContext.fullAccess;
  if (ruleVerdict && ruleSkipsPrompt && policyAsk) recordRule(ruleVerdict, "allowed without prompt");
  else if (ruleVerdict && ruleAsks && !policyAsk) recordRule(ruleVerdict, "prompted");
  const askOperator = verificationEdit?.action === "ask" ||
    (this.config.dangerouslyBypassApprovalsAndSandbox && !human && !reissuesInterrupted
      ? false
      : (policyAsk && !ruleSkipsPrompt) || ruleAsks || injectionAsk || reissuesInterrupted);

  if (toolName === "activate_skill") {
    const skillName = args?.name;
    if (skillName && this.skillManager.getUntrustedSkill(skillName)) {
      const cancelMsg = `Error: Skill '${oneLine(String(skillName ?? "").slice(0, 200))}' is in an untrusted workspace and cannot be activated. Run 'nexus trust .' to trust this workspace.`;
      const receipt: ExecutionReceipt = {
        invocationId: call.id,
        taskId: this.activeWorktree?.taskId || this.currentTaskId,
        actor,
        executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
        capabilityId: this.capabilityRegistry.getByToolName(toolName)?.id || "activate_skill",
        toolName,
        targetResources: extractTargetResources(toolName, args),
        success: false,
        output: "",
        error: cancelMsg,
        durationMs: 0,
        candidateMutated: false,
        status: "DENIED",
        denialReason: "UNTRUSTED_WORKSPACE_SKILL",
        timestamp: new Date().toISOString(),
        simulated: Boolean(this.config.dryRun),
      };
      this.observer?.onToolEnd?.({ dispatch, callId: call.id, tool: toolName, success: false, output: "", error: cancelMsg });
      return { receipt, shouldExit: false };
    }
  }

  // VC-9: a decision with nobody to ask. The operator's answer from a previous blocked run settles it for this exact
  // call; otherwise the first such decision ends the turn BLOCKED with a question.
  let toolQuestion: NeedsInputQuestion | undefined;
  let preApproved = false;
  if (askOperator && !onConfirm) {
    toolQuestion = buildNeedsInput(
      "tool_approval",
      reissuesInterrupted
        ? `This call matches '${toolName}' interrupted with an unknown outcome and may already have taken effect. Inspect before retrying. Allow it to run again?`
        : `Allow ${toolName} (${effect})${egressOrigin ? ` to ${egressOrigin}` : ""}: ${JSON.stringify(args).slice(0, 160)}?`,
      { tool: toolName, effect, ...(egressOrigin ? { origin: egressOrigin } : {}), arguments: JSON.stringify(args).slice(0, 200) },
      toolName,
      JSON.stringify(args),
    );
    preApproved = this.headlessDecision(toolQuestion) === "approve";
    if (preApproved && egressOrigin) this.approvedEgressOrigins.add(egressOrigin);
  }

  const state = {
    ...input,
    effect,
    egressOrigin,
    human,
    managed,
    askedContext,
    verificationSecurity,
    verificationAuthority,
    verificationEdit,
    reissuesInterrupted,
    injectionAsk,
    askOperator,
    preApproved,
    toolQuestion,
    policyAsk,
    ruleAsks,
    ruleVerdict,
  };
  return askOperator && !preApproved ? { ask: state } : { run: state };
}

interface ToolConfirmationAgent {
  operatorAnswers: Map<string, string>;
  commandRules: { file?: string };
  activeWorktree?: { taskId?: string; worktreePath?: string } | null;
  currentTaskId: string;
  capabilityRegistry: { getByToolName: (name: string) => { id: string } | undefined };
  config: {
    workspace: string;
    dryRun?: boolean;
    approval?: { retainDeniedDiffs?: boolean };
  };
  flightRecorder?: {
    recordToolResult: (
      step: number,
      callId: string,
      toolName: string,
      success: boolean,
      output: string,
      durationMs: number,
      note?: string,
    ) => void;
  } | null;
  observer?: {
    onToolEnd?: (event: {
      dispatch: number;
      callId: string;
      tool: string;
      success: boolean;
      output: string;
      error?: string;
      denied?: boolean;
    }) => void;
  } | null;
  turnDenials: number;
  approvalSink?: SessionApprovalSink | null;
  sessionTurnSeq?: number;
  role?: string;
}

function buildHeadlessConfirmationRefusal(agent: ToolConfirmationAgent, state: ToolApprovalState): { receipt: ExecutionReceipt; shouldExit: boolean } {
  const {
    call, currentStep, actor, toolName, args, dispatch, effect,
    human, managed, askedContext, reissuesInterrupted, toolQuestion, policyAsk, ruleAsks, ruleVerdict,
  } = state;
  const declined = toolQuestion && agent.operatorAnswers.get(toolQuestion.id) === "decline";
  // GV-1: the tier that decided the call must ask is named beside the refusal.
  const decidedBy = approvalDecisionSource(managed, askedContext);
  const operatorRule = ruleAsks && !policyAsk ? ruleVerdict!.rule.index : undefined;
  const approvalGuidance = human
    ? human.message
    : decidedBy.tier !== "default"
      ? `Managed policy disables automatic approvals here. ${describeSource(decidedBy)}`
      : `${effect === "egress"
        ? "Run with --yes to explicitly allow egress without an operator prompt."
        : "Run with --yes or --mode auto to explicitly select automatic approvals."} ${describeSource(operatorRule === undefined ? decidedBy : { tier: "operator-rules", ...(agent.commandRules.file ? { file: agent.commandRules.file } : {}), key: `rules[${operatorRule}]` })}`;
  const cancelMsg = reissuesInterrupted
    ? `Error: this '${toolName}' call matches one interrupted with an unknown outcome and may already have taken effect. It is not repeated without an explicit operator decision; inspect its effects first.${toolQuestion ? (declined ? " The operator declined this action." : ` needs_input ${toolQuestion.id}: the run ends BLOCKED so the operator can decide.`) : ""}`
    : `Error: Tool '${toolName}' requires operator approval (${effect}), but no operator is present (headless execution). ${approvalGuidance}${toolQuestion ? (declined ? " The operator declined this action." : ` needs_input ${toolQuestion.id}: the run ends BLOCKED so the operator can decide.`) : ""}`;
  const receipt: ExecutionReceipt = {
    invocationId: call.id,
    taskId: agent.activeWorktree?.taskId || agent.currentTaskId,
    actor,
    executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
    capabilityId: agent.capabilityRegistry.getByToolName(toolName)?.id || "unknown",
    toolName,
    targetResources: extractTargetResources(toolName, args),
    success: false,
    output: "",
    error: cancelMsg,
    durationMs: 0,
    candidateMutated: false,
    status: "DENIED",
    denialReason: "DECISION_REQUIRED_NO_OPERATOR",
    timestamp: new Date().toISOString(),
    simulated: Boolean(agent.config.dryRun),
  };
  if (agent.flightRecorder) {
    agent.flightRecorder.recordToolResult(currentStep, call.id, toolName, false, cancelMsg, 0, "DECISION_REQUIRED_NO_OPERATOR");
  }
  agent.observer?.onToolEnd?.({ dispatch, callId: call.id, tool: toolName, success: false, output: "", error: cancelMsg });
  return { receipt, shouldExit: false };
}

function recordOperatorDenialOutcome(
  agent: ToolConfirmationAgent,
  state: ToolApprovalState,
  approvalCtx: ApprovalDecisionContext | undefined,
): { receipt: ExecutionReceipt; shouldExit: boolean } {
  const { call, currentStep, actor, toolName, args, dispatch, reissuesInterrupted } = state;
  agent.turnDenials++;
  console.log(`⚠️ Tool execution cancelled by user.`);
  const cancelMsg = reissuesInterrupted
    ? "Error: The operator did not approve retrying this interrupted call. Its outcome remains unknown; inspect its effects before trying again."
    : "Error: Execution was rejected by the user. Ask the user for clarification or proceed with an alternative approach.";
  const isOperatorDenial = approvalCtx ? approvalCtx.isOperatorDenial() : true;
  if (isOperatorDenial) {
    const workspace = agent.activeWorktree?.worktreePath || agent.config.workspace;
    let redactedTarget = "";
    try {
      redactedTarget = String(redactForPersistence(extractApprovalTargetPath(toolName, args ?? {})));
    } catch {
      redactedTarget = "";
    }
    logAudit({
      workspace: agent.config.workspace,
      tool: toolName,
      args: { targetPath: redactedTarget },
      success: false,
      durationMs: 0,
      error: cancelMsg,
      status: "DENIED",
      denialReason: "OPERATOR_DENIED",
      targetPath: redactedTarget,
    });
    const sink = agent.approvalSink as SessionApprovalSink | undefined;
    if (sink) {
      const approvalId = approvalCtx?.approvalId ?? `approval-${++sink.seq}`;
      const turnId = approvalCtx?.turnId ?? `turn-${agent.sessionTurnSeq || 1}`;
      try {
        appendDeniedApprovalRecord(sink.sessionsDir, sink.sessionId, {
          approvalId,
          turnId,
          callId: call.id,
          actor,
          ...(actor === "subagent" && typeof agent.role === "string" ? { subagentProfile: agent.role } : {}),
          tool: toolName,
          args: args ?? {},
          workspace,
          retainDeniedDiffs: agent.config?.approval?.retainDeniedDiffs !== false,
        });
      } catch {
        // Companion persistence is best-effort and must not bypass denial enforcement.
      }
    }
  }
  const receipt: ExecutionReceipt = {
    invocationId: call.id,
    taskId: agent.activeWorktree?.taskId || agent.currentTaskId,
    actor,
    executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
    capabilityId: agent.capabilityRegistry.getByToolName(toolName)?.id || "unknown",
    toolName,
    targetResources: extractTargetResources(toolName, args),
    success: false,
    output: "",
    error: cancelMsg,
    durationMs: 0,
    candidateMutated: false,
    status: "DENIED",
    ...(isOperatorDenial ? { denialReason: "OPERATOR_DENIED" } : {}),
    timestamp: new Date().toISOString(),
    simulated: Boolean(agent.config.dryRun),
  };
  if (agent.flightRecorder) {
    agent.flightRecorder.recordToolResult(currentStep, call.id, toolName, false, cancelMsg, 0, "Rejected by user");
  }
  agent.observer?.onToolEnd?.({ dispatch, callId: call.id, tool: toolName, success: false, output: "", error: cancelMsg, denied: true });
  return { receipt, shouldExit: false };
}

export async function confirmToolCall(
  this: any,
  state: ToolApprovalState,
): Promise<{ receipt: ExecutionReceipt; shouldExit: boolean } | { run: ToolApprovalState }> {
  const {
    onConfirm, toolName, args, subject, egressOrigin,
    human, managed, verificationSecurity, verificationAuthority, verificationEdit,
    reissuesInterrupted, injectionAsk, askOperator, preApproved,
  } = state;
  if (askOperator && !preApproved) {
    if (!onConfirm) return buildHeadlessConfirmationRefusal(this, state);

    this.activity("approval", { tool: toolName, ...(subject ? { subject } : {}) });
    if (injectionAsk && this.suspectedInjection) console.log(`⚠️ ${toolName} follows a result from ${this.suspectedInjection.tool} that looks like prompt injection (${this.suspectedInjection.signals.join(", ")}). Approve only what you asked for.`);
    if (verificationEdit?.action === "ask") console.log(`⚠️ ${toolName} changes verification configuration: ${verificationEdit.path} (${verificationEdit.class}).`);
    if (toolName === "run_command") {
      const networkNotice = sandboxNetworkNotice(String(args?.command ?? ""), Boolean(this.config.sandbox) && this.config.sandbox !== "none");
      if (networkNotice) console.log(`⚠️ ${networkNotice}`);
    }
    if (reissuesInterrupted) console.log(`⚠️ ${toolName} matches a call interrupted with unknown outcome; it may already have taken effect.`);
    if (human) console.log(`⚠️ ${human.message}`);
    // Where managed policy requires a human or disables automatic approval, a front end's own "approve everything"
    // state must not answer: the operator decides this call.
    const operatorMustDecide = reissuesInterrupted || Boolean(human) || verificationEdit?.action === "ask" || managed.approval.disable_auto.value;
    let approvalCtx: ApprovalDecisionContext | undefined;
    const approved = await onConfirm(toolName, args, undefined, {
      ...(operatorMustDecide ? { requireOperatorDecision: true } : {}),
      onApprovalContext: (ctx: ApprovalDecisionContext) => { approvalCtx = ctx; },
    });
    if (verificationEdit?.action === "ask") {
      if (approved) verificationAuthority.approved = { path: verificationEdit.path };
      else {
        verificationSecurity.refuseVerificationEdit(verificationEdit, toolName, this.role);
        this.syncVerificationAttempts();
      }
    }
    if (approved && egressOrigin) this.approvedEgressOrigins.add(egressOrigin);
    if (approved) this.activity("tool", { tool: toolName, ...(subject ? { subject } : {}) });
    if (!approved) return recordOperatorDenialOutcome(this, state, approvalCtx);
  }
  return { run: state };
}

export interface ToolExecutionInput {
  call: ToolCall;
  currentStep: number;
  actor: "agent" | "subagent";
  onConfirm?: ConfirmHandler;
  toolName: string;
  args: any;
  dispatch: number;
  verificationAuthority: any;
  reissuesInterrupted: boolean;
  skillAttr: () => Record<string, unknown>;
  recordReceipt: (receipt: ExecutionReceipt) => ExecutionReceipt;
}

export interface ExecutedToolCall {
  call: ToolCall;
  currentStep: number;
  toolName: string;
  args: any;
  dispatch: number;
  receipt: ExecutionReceipt;
  diffTarget?: string;
  before?: FileSnapshot;
}

interface OperationStartPersistence {
  persisted: boolean;
  failure?: string;
}

function persistOperationStart(
  agent: any,
  call: ToolCall,
  toolName: string,
  args: Record<string, any>,
  durableTaskId: string | undefined,
  operationSeq: number,
  reissuesInterrupted: boolean,
): OperationStartPersistence {
  if (!agent.durable || !durableTaskId) return { persisted: false };
  // The durable task record has one current-operation slot. Turn orchestration
  // intentionally dispatches READ_ONLY_TOOLS in parallel, so journaling those
  // calls would let a later read replace an in-flight side-effect record. Reads
  // are safe to repeat after recovery and do not need the side-effect journal.
  if (READ_ONLY_TOOLS.has(toolName)) return { persisted: false };
  try {
    if (!agent.stateManager) throw new Error("durable state manager is unavailable");
    if (!agent.stateManager.hasTaskState(durableTaskId)) {
      // Some entry paths checkpoint the new durable task lazily. Materialize that
      // state before the mutation journal so a missing record is not mistaken for
      // an operation-start write failure, while an actual checkpoint failure
      // still prevents dispatch.
      agent.checkpointDurableState();
    }
    if (!agent.stateManager.hasTaskState(durableTaskId)) {
      throw new Error("durable task state is still unavailable after checkpoint");
    }
    const prior = agent.stateManager.loadTaskState(durableTaskId).currentOperation
      ?? agent.getCurrentOperation?.()
      ?? agent.unresolvedOperation
      ?? null;
    const unresolvedPrior = Boolean(prior && (
      prior.status === "in_flight"
      || prior.status === "outcome_unknown"
      || prior.status === "interrupted"
      || prior.outcomeUnknown === true
    ));
    const currentArgsHash = argsFingerprint(toolName, args);
    const exactAuthorizedRetry = Boolean(
      unresolvedPrior
      && reissuesInterrupted
      && prior!.status !== "in_flight"
      && prior!.toolName === toolName
      && typeof prior!.argsHash === "string"
      && prior!.argsHash === currentArgsHash,
    );
    if (unresolvedPrior) {
      const capability = agent.capabilityRegistry?.getByToolName?.(toolName);
      // Non-mutating orchestration tools (such as task_completed) do not perform workspace side effects
      // and must neither overwrite the unresolved operation slot nor poison persistenceFailure.
      if (capability?.mutating !== true) {
        return { persisted: false };
      }
      // Block every mutating side effect while any unresolved operation exists, unless the operator explicitly
      // authorized retrying that exact operation (same tool name and argument fingerprint).
      if (!exactAuthorizedRetry) {
        throw new Error(
          `a prior ${prior!.status.replaceAll("_", " ")} operation (${prior!.toolName}) may already have taken effect; inspect and reconcile it before starting another side effect`,
        );
      }
    }
    const targetResources = toolName === "browser_screenshot"
      ? [path.resolve(
        agent.config.workspace,
        typeof args.output_path === "string" && args.output_path ? args.output_path : path.join(".nexus", "screenshots"),
      )]
      : args.path ? [args.path] : (args.target_file ? [args.target_file] : undefined);
    const saved = agent.stateManager.recordOperationStart(durableTaskId, {
      invocationId: call.id,
      seq: operationSeq,
      toolName,
      targetResources,
      argsSummary: JSON.stringify(args).slice(0, 200),
      argsHash: currentArgsHash,
      ...(exactAuthorizedRetry
        ? {
            retryAuthorization: { actor: "operator", reason: "Operator explicitly authorized retrying the exact unresolved operation." },
            ...(prior ? { retryOfOperation: prior } : {}),
          }
        : {}),
    });
    agent.setUnresolvedOperation(saved.currentOperation ?? null);
    agent.syncDecisionHistory(saved.decisionHistory);
    return { persisted: true };
  } catch (err: any) {
    agent.reportPersistenceFailure("operation_start", err);
    return {
      persisted: false,
      failure: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200) || "unknown persistence error",
    };
  }
}

function shouldCaptureBaseline(agent: any, toolName: string, startFailure: string | undefined): boolean {
  return !startFailure && (FILE_EDIT_TOOLS.has(toolName) || agent.mayWrite(toolName));
}

async function executeWithDurableStartGate(
  agent: any,
  call: ToolCall,
  effectiveTaskId: string,
  actor: string,
  toolName: string,
  args: Record<string, any>,
  currentStep: number,
  startFailure: string | undefined,
  skillAttr: () => Record<string, unknown>,
  context: InvocationContext,
): Promise<ExecutionReceipt> {
  const capability = agent.capabilityRegistry.getByToolName(toolName);
  if (startFailure && capability?.mutating === true) {
    return {
      invocationId: call.id,
      taskId: effectiveTaskId,
      actor,
      executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
      capabilityId: capability.id,
      toolName,
      targetResources: extractTargetResources(toolName, args),
      success: false,
      output: "",
      error: `Not executed: the durable operation start could not be recorded (${startFailure}).`,
      durationMs: 0,
      candidateMutated: false,
      status: "FAILED",
      timestamp: new Date().toISOString(),
      simulated: Boolean(agent.config.dryRun),
    };
  }

  const priorAttr = toolName === "activate_skill" ? {} : skillAttr();
  const receipt = await agent.spine.execute(
    {
      invocationId: call.id,
      taskId: effectiveTaskId,
      actor,
      executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
      toolName,
      args,
      stepIndex: currentStep,
      skillAttribution: priorAttr,
    },
    context
  );
  if (toolName === "activate_skill" && receipt.success) return { ...receipt, ...skillAttr() };
  return receipt;
}

function recordOperationEndIfStarted(
  agent: any,
  durableTaskId: string,
  invocationId: string,
  receipt: ExecutionReceipt,
  operationSeq: number,
  operationStartPersisted: boolean,
): string | undefined {
  if (!operationStartPersisted) return undefined;
  try {
    const saved = agent.stateManager.recordOperationEnd(durableTaskId, invocationId, {
      success: receipt.success,
      error: receipt.error,
      outcomeUnknown: receipt.outcomeUnknown,
    }, operationSeq);
    if (saved.currentOperation?.seq !== operationSeq || saved.currentOperation.status === "in_flight") {
      throw new Error("durable operation-end write did not settle the matching operation");
    }
    if (saved.currentOperation.status === "outcome_unknown" || saved.currentOperation.status === "interrupted") {
      agent.setUnresolvedOperation(saved.currentOperation);
    } else {
      agent.setUnresolvedOperation(null);
    }
    agent.syncDecisionHistory(saved.decisionHistory);
    return undefined;
  } catch (err: any) {
    agent.reportPersistenceFailure("operation_end", err);
    agent.acceptancePersistenceFailure =
      "A tool outcome could not be durably recorded; verified task completion is blocked.";
    const failure = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200) || "unknown persistence error";
    const unresolved = agent.unresolvedOperation;
    if (unresolved && unresolved.seq === operationSeq) {
      agent.setUnresolvedOperation({
        ...unresolved,
        status: "outcome_unknown",
        outcomeUnknown: true,
        error: `The tool may have completed, but its outcome could not be durably recorded (${failure}).`,
      });
    }
    return failure;
  }
}

/** Plugin notice, journal start, baseline capture, and the spine call, in their original order. */
export async function executeToolCall(agent: any, input: ToolExecutionInput): Promise<ExecutedToolCall> {
  const { call, currentStep, actor, onConfirm, toolName, args, dispatch, verificationAuthority, reissuesInterrupted, skillAttr, recordReceipt } = input;
  const pluginSignal = agent.getActiveTurnSignal?.() as AbortSignal | undefined;
  agent.ui.startSpinner(`Executing ${toolName}...`);
  await agent.pluginManager.notifyToolCall(toolName, args, pluginSignal);

  const context: InvocationContext = {
    integratorSignal: pluginSignal,
    confirmIntegrator: input.onConfirm
      ? (name, parameters) => input.onConfirm!(name, parameters, pluginSignal, { requireOperatorDecision: true })
      : undefined,
    workspaceRoot: agent.config.workspace,
    dryRun: agent.config.dryRun,
    readOnly: agent.isReadOnly(),
    bridge: agent.bridge,
    metadata: { actor, stepIndex: currentStep, verificationAuthority, sandbox: agent.config.sandbox, sandboxProfile: agent.config.sandboxProfile },
    // Decision #5 / F-08: unify PluginManager.executeToolPipeline() into ExecutionSpine Stage 5
    // so preToolExecution/postToolExecution middleware and EXT-004 digest auditing run live for all tools,
    // with spine re-validation on any rewritten arguments.
    middleware: (tName, tArgs, next) => agent.pluginManager.executeToolPipeline(tName, tArgs, next, pluginSignal),
    defaultHandler: async (tName, tArgs) => {
      if (agent.mcpManager.isMcpTool(tName)) {
        return await agent.mcpManager.executeMcpTool(tName, tArgs, pluginSignal);
      }
      if (agent.pluginManager.isCustomTool(tName)) {
        return await agent.pluginManager.executeCustomTool(tName, tArgs, pluginSignal);
      }
      return await agent.bridge.executeTool(tName, tArgs, verificationAuthority);
    },
  };

  const effectiveTaskId = agent.activeWorktree?.taskId || agent.currentTaskId;
  // Worktree task IDs scope tool authority and execution receipts, but durable state is
  // intentionally keyed by the parent session ID (see checkpointDurableState). Keep the
  // operation journal on that durable identity so recordOperationStart/End can find the
  // state initialized before a speculative worktree is created.
  const durableTaskId = agent.currentTaskId;
  if (typeof (agent.client as any)?.setTaskId === "function") agent.client.setTaskId(effectiveTaskId);
  if (typeof (agent.plannerClient as any)?.setTaskId === "function") agent.plannerClient.setTaskId(effectiveTaskId);
  if (typeof (agent.coderClient as any)?.setTaskId === "function") agent.coderClient.setTaskId(effectiveTaskId);
  const operationSeq = ++agent.operationSeq;
  const operationStart = persistOperationStart(agent, call, toolName, args, durableTaskId, operationSeq, reissuesInterrupted);
  // A run_command that may run work past the call: its own `background` or `service_name`, or a command that
  // backgrounds itself. Counted here, after approval (a denied call returned earlier and counts nothing): the turn is
  // then never lifted to "no change", because the process can still write after the turn ends.
  if (toolName === "run_command" && (args.background || args.service_name || MAY_OUTLIVE_COMMAND.test(String(args.command ?? "")))) agent.turnBackgroundCommands++;
  // The file as it is right before this operation (after any approval wait), so the reported diff and durable
  // session diff ledger capture this operation's change only and never include edits already in the working tree.
  const diffTarget = !agent.config.dryRun ? editTarget(toolName, args, agent.config.workspace) : undefined;
  const before = diffTarget ? snapshot(diffTarget) : undefined;
  // Capture before every workspace-mutating operation, not just direct file
  // tools. A successful run_command can change the candidate and set the
  // unverified-change latch before a later file edit; waiting for that edit
  // would then make captureChangeBaseline fail closed without a baseline.
  // Subagents are intentionally non-durable, but their edits still need a
  // pre-change verifier snapshot so the parent cannot mistake an unbound
  // passing test run for independent verification.
  if (shouldCaptureBaseline(agent, toolName, operationStart.failure)) {
    await agent.captureChangeBaseline(onConfirm);
  }
  // A tool of a group not offered yet still runs (the model may know it from earlier); offer its group from now on.
  const calledGroup = toolName.startsWith("mcp__") ? agent.groupOfTool(toolName) : toolGroupOf(toolName);
  if (calledGroup) agent.enabledToolGroups.add(calledGroup);
  const workspaceAvailableBeforeBytes = toolName === "run_command" && process.env.NEXUS_EVAL_TOOL_RECEIPTS === "1"
    ? agent.workspaceAvailableBytes()
    : null;
  let receipt: ExecutionReceipt;
  try {
    receipt = await executeWithDurableStartGate(
      agent, call, effectiveTaskId, actor, toolName, args, currentStep, operationStart.failure, skillAttr, context,
    );
  } finally {
    agent.syncVerificationAttempts();
  }

  if (toolName === "run_command" && actor === "agent" && process.env.NEXUS_EVAL_TOOL_RECEIPTS === "1") {
    try {
      const result = JSON.parse(receipt.output || "{}");
      if (typeof result.command === "string" && typeof result.timed_out === "boolean") {
        agent.evaluationToolReceipts.push({
          invocationId: `run-command-${dispatch}`,
          tool: "run_command",
          commandSha256: createHash("sha256").update(result.command).digest("hex"),
          timeoutSecs: Number.isSafeInteger(args.timeout_secs) ? args.timeout_secs : 60,
          exitCode: Number.isSafeInteger(result.exit_code) ? result.exit_code : null,
          timedOut: result.timed_out,
          workspaceAvailableBeforeBytes,
          workspaceAvailableAfterBytes: agent.workspaceAvailableBytes(),
        });
      }
    } catch {
      // An absent or malformed runner envelope is deliberately not evaluator evidence.
    }
  }

  receipt = enforceCompletionObligations(agent, toolName, receipt);

  if (agent.durable && agent.stateManager && durableTaskId) {
    const endFailure = recordOperationEndIfStarted(agent, durableTaskId, call.id, receipt, operationSeq, operationStart.persisted);
    if (endFailure) {
      receipt = {
        ...receipt,
        success: false,
        outcomeUnknown: true,
        status: "UNKNOWN",
        error: `The tool may have completed, but its outcome could not be durably recorded (${endFailure}). Check its effect before retrying.`,
      };
    }
  }

  recordReceipt(receipt);
  return { call, currentStep, toolName, args, dispatch, receipt, diffTarget, before };
}

/** Verification accounting and operator-visible post-execution evidence, in their original order. */
function recordRunTestsValidationEvidence(
  agent: any,
  parsed: any,
  receipt: ExecutionReceipt,
  rawOutput: string,
  hasExecuted: boolean,
  filtered: boolean,
): void {
  try {
    const fp = computeValidationFingerprint(agent.config.workspace, undefined, agent.candidateTracker);
    const passed = parsed.passed === true && receipt.success && hasExecuted;
    const ev = passed
      ? undefined
      : attemptEvidence(`${rawOutput}\n${receipt.error ?? ""}`, typeof parsed.exitCode === "number" ? parsed.exitCode : undefined, {
          timedOut: parsed.timedOut === true,
          executorFailed: parsed.executorFailed === true,
        });
    const checkRecord = recordValidationCheck(agent.objective, {
      checkId: `chk-tests-${randomUUID()}`,
      ...(agent.currentTaskId ? { taskId: agent.currentTaskId } : {}),
      command: parsed.command,
      executionContextKey: validationExecutionContext(agent.config.shell, agent.getEffectiveSandboxSetting?.() ?? agent.config.sandbox),
      cwd: agent.config.workspace,
      environmentProfile: buildEnvironmentProfile({
        shell: agent.config.shell,
        sandbox: agent.config.sandbox,
        externalFingerprint: fp.externalFingerprint,
      }),
      startedAt: new Date(Date.now() - Math.max(0, receipt.durationMs ?? 0)).toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: Math.max(0, receipt.durationMs ?? 0),
      ...(typeof parsed.exitCode === "number" ? { exitCode: parsed.exitCode } : {}),
      outcome: passed ? (filtered ? "partial" : "passed") : parsed.timedOut === true ? "timed_out" : "failed",
      ...(parsed.timedOut === true ? { deadlineSecs: verifierTimeoutSecs(agent.config.verifierTimeoutSecs) } : {}),
      required: !filtered,
      repositoryId: fp.repositoryId,
      worktreePath: fp.workspacePath,
      ...(fp.branch ? { branch: fp.branch } : {}),
      ...(fp.headSha ? { headSha: fp.headSha } : {}),
      diffFingerprint: fp.diffFingerprint,
      stale: false,
      outputExcerpt: rawOutput,
      outputSha256: createHash("sha256").update(rawOutput, "utf8").digest("hex"),
      ...(passed
        ? {}
        : {
            failureClassification: parsed.timedOut === true
              ? "timeout"
              : ev?.classification === "ENVIRONMENT"
                ? "environment"
                : "candidate_failed",
            failedCheck: failedCheckFrom(`${rawOutput}\n${receipt.error ?? ""}`),
            ...(ev?.failingTests?.length ? { failingTests: ev.failingTests } : {}),
          }),
      attemptNumber: (agent.objective.validationChecks?.filter((c: any) => c.command === parsed.command).length ?? 0) + 1,
    });
    if (!passed) {
      recordValidationFailureAndPlanCorrection(agent.objective, checkRecord, {
        workspace: agent.config.workspace,
        nexusModifiedFiles: Array.from(agent.modifiedFiles),
      });
    }
  } catch {}
}

function recordPostEditDiffAndInvalidation(
  agent: any,
  diffTarget: string,
  before: FileSnapshot,
  toolName: string,
  call: ToolCall,
  dispatch: number,
): void {
  try {
    const display = path.relative(agent.config.workspace, diffTarget) || path.basename(diffTarget);
    const after = snapshot(diffTarget);
    const change = describeChange(display, before, after);
    if (!change) return;
    agent.modifiedFiles.add(diffTarget);
    agent.recordSessionFileEdit?.({
      callId: call.id,
      tool: toolName,
      filePath: diffTarget,
      before,
      after,
      change,
    });
    if (agent.objective) {
      invalidateValidationChecks(agent.objective, `${toolName} modified ${display}`, { changedFiles: [display] });
      invalidateContextEvidence(agent.objective, `${toolName} modified ${display}`, { changedFiles: [display] });
    }
    if (agent.objective?.obligations?.length) {
      recordTestEdit(agent.objective, { path: display, before: before.state === "text" ? before.content : "", after: after.state === "text" ? after.content : "" });
    }
    agent.observer?.onFileChange?.({ dispatch, callId: call.id, tool: toolName, path: display, change, before, after });
  } catch {}
}

type CompletionObligationInput = Parameters<typeof completionObligationBlockers>[0];
interface CompletionObligationAgent {
  objective?: CompletionObligationInput["ledger"];
  depth: number;
  role: string;
  config: { workspace: string };
  candidateTracker: CompletionObligationInput["tracker"];
  completionSummary?: unknown;
  activeTurn?: { tddRed?: boolean };
}

function enforceCompletionObligations(agent: CompletionObligationAgent, toolName: string, receipt: ExecutionReceipt): ExecutionReceipt {
  // RED records a failing verifier as its phase result before implementation.
  if (agent.activeTurn?.tddRed) return receipt;
  if (toolName !== "task_completed" || !receipt.success || !agent.objective ||
      !(agent.depth === 0 || agent.role === "implementer" || agent.role === "tester")) return receipt;
  const blockers = completionObligationBlockers({ ledger: agent.objective, workspace: agent.config.workspace, tracker: agent.candidateTracker });
  if (!blockers.length) return receipt;
  agent.completionSummary = undefined;
  return { ...receipt, success: false, output: "", error: `Not complete: ${blockers.join("\n")}` };
}

export async function afterToolCall(agent: any, state: ExecutedToolCall): Promise<{ receipt: ExecutionReceipt; shouldExit: boolean }> {
  const { call, currentStep, toolName, args, dispatch, diffTarget, before } = state;
  let receipt = state.receipt;
  await agent.pluginManager.notifyToolResult(toolName, {
    success: receipt.success,
    output: receipt.output,
    error: receipt.error,
  }, agent.getActiveTurnSignal?.() as AbortSignal | undefined);
  // A run_tests result is a verifier attempt on the current workspace (what a requirement's `verified` rests on).
  if (toolName === "run_tests" && agent.objective && agent.durable) {
    try {
      const parsed = JSON.parse(receipt.output || "{}");
      const verifierState = agent.verifierState();
      if (verifierState && shouldRecordRunTestsAttempt(parsed)) {
        const rawOutput = typeof parsed.report === "string" ? parsed.report : (receipt.output || "");
        const hasExecuted = hasExecutedTests(rawOutput);
        const baselineTests = agent.changeBaseline?.tests;
        const isDeliverableBound = !agent.verificationBaselineInvalidated && hasExecuted && isVerifierDeliverableBound(
          agent.config.workspace,
          Array.from(agent.modifiedFiles),
          parsed.command,
          rawOutput,
          trustedDeliverablesFromBaseline(agent.changeBaseline),
          baselineTests ?? undefined,
        );
        const filtered = Boolean(args.filter) || isFilteredVerifierCommand(parsed.command);
        // Without the copy run (task_completed does that): independent only when unmodified pre-change tests that
        // failed before now pass. A configured verifier is the operator's check.
        const configuredCommand = agent.config.authoritativeVerifierCommand?.trim();
        // With no change pending, the tests are the repository's own: a pass is independent of Nexus.
        const changePending = agent.modifiedFiles.size > 0 || agent.hasPendingModifications;
        const judged = !changePending || (configuredCommand && parsed.command === configuredCommand) ? undefined : judgeWithoutCopy(agent.config.workspace, parsed.command, agent.changeBaseline);
        recordAttempt(agent.objective, {
          command: parsed.command,
          ...verifierState,
          isDeliverableBound,
          ...(judged ? { independent: judged !== "needs-copy" && judged.independent } : {}),
          filtered,
          status: runTestsAttemptStatus(parsed, receipt.success, hasExecuted),
          ...(parsed.timedOut === true ? { deadlineSecs: verifierTimeoutSecs(agent.config.verifierTimeoutSecs) } : {}),
          ...(parsed.passed === true ? {} : { failedCheck: failedCheckFrom(`${rawOutput}\n${receipt.error ?? ""}`), ...attemptEvidence(`${rawOutput}\n${receipt.error ?? ""}`, typeof parsed.exitCode === "number" ? parsed.exitCode : undefined, { timedOut: parsed.timedOut === true, executorFailed: parsed.executorFailed === true }) }),
        }, undefined, rawOutput);
        recordRunTestsValidationEvidence(agent, parsed, receipt, rawOutput, hasExecuted, filtered);
        // VC-7: the DV-2 stop signal is judged on this path too, so a loop that only edits and calls run_tests (never
        // task_completed) ends BLOCKED with its attempt history instead of waiting for the step limit.
        if (agent.objective && !agent.turnConvergence) {
          const signal = convergenceSignal(agent.objective, agent.config.continuation?.verifierConvergenceAttempts, parsed.command);
          if (signal.state !== "converging") {
            agent.turnConvergenceUpTo = agent.objective.verification.at(-1)?.n;
            agent.turnConvergence = { state: signal.state, evidence: signal.evidence, attempts: convergenceHistory(signal.attempts) };
          }
        }
      }
    } catch {}
  }
  // Track file modifications
  if (receipt.success && ["write_file", "edit_file", "patch_file", "delete_file"].includes(toolName)) {
    const p = args.path || args.target_file || args.file_path;
    if (typeof p === "string" && p.trim()) {
      agent.modifiedFiles.add(path.resolve(agent.config.workspace, p.trim()));
    }
  }
  // Only a successful operation that actually changed its file is reported as a change.
  if (diffTarget && before && receipt.success) {
    recordPostEditDiffAndInvalidation(agent, diffTarget, before, toolName, call, dispatch);
  }
  // VR-3: a sandbox refusal is a typed receipt and flight record. Only structured denials from confinement code paths
  // become events; text matching on arbitrary errors would mislabel ordinary failures as sandbox denials.
  const sandboxEvent = receipt.sandboxEvents?.[0];
  if (sandboxEvent) agent.recordSandboxDenialEvent?.(sandboxEvent);

  agent.ui.stopSpinner(receipt.success);

  logAudit({
    workspace: agent.config.workspace,
    tool: toolName,
    args,
    success: receipt.success,
    durationMs: receipt.durationMs,
    error: receipt.error,
  });

  if (agent.flightRecorder) {
    agent.flightRecorder.recordToolResult(
      currentStep,
      call.id,
      toolName,
      receipt.success,
      receipt.output,
      receipt.durationMs,
      receipt.error
    );
    if (sandboxEvent) agent.flightRecorder.recordSandboxDenial(currentStep, sandboxEvent);
    if (toolName === "update_plan" && receipt.success) {
      agent.flightRecorder.recordDurableState(currentStep, {
        plan: agent.activePlan,
      });
    }
    if (
      receipt.success &&
      ["write_file", "edit_file", "patch_file"].includes(toolName)
    ) {
      agent.flightRecorder.recordFileDiff(
        currentStep,
        args.path || args.target_file || args.file_path || "unknown",
        receipt.output,
        args.replacements
      );
    }
    if (toolName === "task_completed" && receipt.success) {
      agent.flightRecorder.recordSessionEnd(
        args.summary || "Task completed.",
        true,
        agent.totalTokens
      );
    }
  }

  agent.ui.printToolResult(
    toolName,
    receipt.success,
    receipt.output,
    receipt.error
  );
  const childId = toolName === "spawn_subagent" ? activeDelegate.get(agent)?.childId : undefined;
  agent.observer?.onToolEnd?.({ dispatch, callId: call.id, tool: toolName, success: receipt.success, output: receipt.output, error: receipt.error, ...(childId ? { child_id: childId } : {}), ...(toolName === "spawn_subagent" ? { delegate: activeDelegate.get(agent)?.result } : {}) });
  // Only the final receipt says what the model now has in context, so a completion may rest on it again.
  if (receipt.success) {
    const shown: string[] = [];
    // A batch succeeds although some of its files could not be read; those stay missing.
    if (toolName !== "batch_read" || batchReadDelivered(call.function.arguments, receipt.output)) shown.push(observationKey(toolName, call.function.arguments));
    if (toolName === "read_tool_output" || toolName === "read_archive") {
      const id = maskedOutputId(receipt.output);
      shown.push(...observationsWithOutput(agent.messages, id), ...observationsWithOutput(agent.archiveForReading, id));
    }
    for (const key of shown) {
      agent.turnRemovedObservations.delete(key);
      agent.maskedObservations?.delete(key);
    }
  }

  const shouldExit = toolName === "task_completed" && receipt.success;
  return { receipt, shouldExit };
}

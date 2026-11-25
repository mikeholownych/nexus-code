/**
 * MT-2 slice 3: the "approve" stage of approve → sandbox → run → hooks.
 *
 * Encapsulates managed policy, command rules, verification edits, and operator prompts
 * as a single decision procedure. Extracted from `dispatch_tool_call.ts`.
 *
 * The `ToolApproval` class is given a context of agent dependencies (flight recorder,
 * observer, security manager, command rules, approval policy, skill manager, etc.) and
 * decides whether a tool call may run. It returns either an approval (the caller
 * proceeds to execute) or a denial receipt (the caller returns it to the model).
 */

import type { AgentObserver, AgentActivity } from "./agent_support.js";
import type { FlightRecorder } from "../flight.js";
import type { SkillManager } from "../skills.js";
import type { SecurityManager } from "../security.js";
import type { ApprovalPolicy } from "./approval_policy.js";
import type { EffectivePolicy } from "./managed_policy.js";
import type { PolicyContext } from "./approval_policy.js";
import type { HumanRequirement } from "./policy_runtime.js";
import type { CommandRuleDecision, CommandVerdict, RuleDecision } from "./command_rules.js";
import type { ManagedCommandDecision } from "./managed_policy.js";
import type { EffectClass } from "./capabilities.js";
import type { NeedsInputQuestion, NeedsInputOption } from "./needs_input.js";
import type { ExecutionReceipt } from "./spine.js";
import type { VerificationEditContext } from "../security.js";
import type { AgentRole } from "./roles.js";
import { ConfirmHandler } from "./agent_support.js";
import { VERIFICATION_CONFIG_PROTECTED } from "../security.js";
import { describeSource, permitsEgressHost } from "./managed_policy.js";
import { decideCommand, describePrefix } from "./command_rules.js";
import { redactSecrets } from "../ui.js";
import { buildNeedsInput } from "./needs_input.js";
import { approvalDecisionSource } from "./policy_runtime.js";
import { humanRequirementForEffect } from "./policy_runtime.js";
import { extractTargetResources } from "./spine.js";
import { oneLine } from "../skills.js";
import { sandboxNetworkNotice } from "../sandbox.js";
import { argsFingerprint } from "./operation_identity.js";

export interface ToolApprovalContext {
  capabilityId: (toolName: string) => string | undefined;
  flightRecorder?: FlightRecorder;
  observer?: AgentObserver;
  getSecurityManager: () => SecurityManager;
  commandRules: any;
  commandRuleDecisions: CommandRuleDecision[];
  approvalPolicy: ApprovalPolicy;
  askedContext: PolicyContext;
  skillManager: SkillManager;
  approvedEgressOrigins: Set<string>;
  interruptedCall: { toolName: string; argsHash?: string } | undefined;
  suspectedInjection: { step: number; tool: string; signals: string[] } | undefined;
  injectionApprovalNeeded: (effect: EffectClass, currentStep: number) => boolean;
  headlessDecision: (question: NeedsInputQuestion) => NeedsInputOption | "ask" | undefined;
  operatorAnswers: Map<string, NeedsInputOption>;
  incTurnDenials: () => void;
  activity: (kind: AgentActivity["phase"], payload: Record<string, any>) => void;
  sandboxNetworkNotice: (command: string, sandboxed: boolean) => string | undefined;
  syncVerificationAttempts: () => void;
  role?: AgentRole;
  dryRun: boolean;
  depth: number;
}

export interface ToolApprovalResult {
  approved: boolean;
  receipt?: ExecutionReceipt;
  verificationApprovedPath?: string;
  verificationAuthority?: VerificationEditContext;
}

export class ToolApproval {
  constructor(private readonly ctx: ToolApprovalContext) {}

  async approve(
    toolName: string,
    args: Record<string, any>,
    effect: EffectClass,
    policyContext: PolicyContext,
    askedContext: PolicyContext,
    managed: EffectivePolicy,
    human: HumanRequirement | undefined,
    managedCommand: ManagedCommandDecision | null,
    currentStep: number,
    onConfirm: ConfirmHandler | undefined,
    subject: string,
    egressOrigin: string | undefined,
    invocationId: string,
    taskId: string,
    actor: "agent" | "subagent",
    callId: string,
  ): Promise<ToolApprovalResult> {
    return await this.approveInner(
      toolName, args, effect, policyContext, askedContext, managed, human, managedCommand,
      currentStep, onConfirm, subject, egressOrigin, invocationId, taskId, actor, callId,
    );
  }

  private async approveInner(
    toolName: string,
    args: Record<string, any>,
    effect: EffectClass,
    policyContext: PolicyContext,
    askedContext: PolicyContext,
    managed: EffectivePolicy,
    human: HumanRequirement | undefined,
    managedCommand: ManagedCommandDecision | null,
    currentStep: number,
    onConfirm: ConfirmHandler | undefined,
    subject: string,
    egressOrigin: string | undefined,
    invocationId: string,
    taskId: string,
    actor: "agent" | "subagent",
    callId: string,
  ): Promise<ToolApprovalResult> {
    const {
      capabilityId,
      flightRecorder,
      observer,
      getSecurityManager,
      commandRules,
      commandRuleDecisions,
      approvalPolicy,
      skillManager,
      approvedEgressOrigins,
      interruptedCall,
      suspectedInjection,
      injectionApprovalNeeded,
      headlessDecision,
      operatorAnswers,
      incTurnDenials,
      activity,
      sandboxNetworkNotice: sandboxNetworkNoticeFn,
      syncVerificationAttempts,
      role,
      dryRun,
      depth,
    } = this.ctx;

    const denialReceipt = (
      cancelMsg: string,
      denialReason: string,
      extra?: Record<string, any>,
    ): ExecutionReceipt => ({
      invocationId,
      taskId,
      actor,
      executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
      capabilityId: capabilityId(toolName) || "unknown",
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
      simulated: dryRun,
      ...extra,
    });

    const recordDenied = (cancelMsg: string, denialReason: string): ExecutionReceipt => {
      const receipt = denialReceipt(cancelMsg, denialReason);
      if (flightRecorder) {
        flightRecorder.recordToolResult(currentStep, "", toolName, false, cancelMsg, 0, denialReason);
      }
      observer?.onToolEnd?.({ dispatch: 0, callId: "", tool: toolName, success: false, output: "", error: cancelMsg, denied: true });
      return receipt;
    };

    // Managed policy: forbidden refuses in every mode.
    if (managedCommand?.decision === "forbidden") {
      const receipt = recordDenied(
        `Error: ${managedCommand.message} It is not run in any mode. Do the work another way, or report what you could not do.`,
        "MANAGED_POLICY_FORBIDDEN",
      );
      return { approved: false, receipt };
    }

    // Managed egress allowlist.
    if (effect === "egress" && typeof args.url === "string" && managed.egress?.allowed_domains?.tiers.some((tier: any) => tier.source.tier !== "project")) {
      let hostName = "";
      try {
        hostName = new URL(args.url).hostname;
      } catch {}
      if (!hostName) {
        const receipt = recordDenied(
          `Error: '${String(args.url).slice(0, 120)}' is not a URL whose host can be checked against the managed allowlist (egress.allowed_domains). ${describeSource(managed.egress.allowed_domains.source)}`,
          "MANAGED_POLICY_EGRESS",
        );
        return { approved: false, receipt };
      }
      const reachable = permitsEgressHost(managed, hostName);
      if (!reachable.allowed) {
        const receipt = recordDenied(`Error: ${reachable.message}`, "MANAGED_POLICY_EGRESS");
        return { approved: false, receipt };
      }
    }

    // Verification edit decision.
    const verificationSecurity = getSecurityManager();
    const verificationAuthority: VerificationEditContext = { role, fullAccess: policyContext.fullAccess, operator: Boolean(onConfirm) };
    let verificationEdit = verificationSecurity.verificationEditDecision(toolName, args, verificationAuthority);
    let verificationQuestion: NeedsInputQuestion | undefined;
    if (verificationEdit?.action === "deny" && verificationEdit.needsDecision) {
      verificationQuestion = buildNeedsInput(
        "verification_edit",
        `Allow ${toolName} to change ${verificationEdit.path} (${verificationEdit.class}, rule '${verificationEdit.rule}')?`,
        { tool: toolName, path: verificationEdit.path, class: verificationEdit.class },
        toolName,
        JSON.stringify(args),
      );
      if (headlessDecision(verificationQuestion) === "approve") {
        verificationAuthority.approved = { path: verificationEdit.path };
        verificationEdit = verificationSecurity.verificationEditDecision(toolName, args, verificationAuthority);
        verificationQuestion = undefined;
      }
    }
    if (verificationEdit?.action === "deny") {
      const declined = verificationQuestion && operatorAnswers.get(verificationQuestion.id) === "decline";
      const cancelMsg = verificationSecurity.refuseVerificationEdit(verificationEdit, toolName, role).error
        + (verificationQuestion ? (declined ? " The operator declined this edit." : ` needs_input ${verificationQuestion.id}: the run ends BLOCKED so the operator can decide.`) : "");
      syncVerificationAttempts();
      if (flightRecorder) {
        flightRecorder.recordToolResult(currentStep, "", toolName, false, cancelMsg, 0, VERIFICATION_CONFIG_PROTECTED);
      }
      observer?.onToolEnd?.({ dispatch: 0, callId: "", tool: toolName, success: false, output: "", error: cancelMsg });
      const receipt = denialReceipt(cancelMsg, VERIFICATION_CONFIG_PROTECTED);
      return { approved: false, receipt };
    }

    // Command rules.
    const operatorVerdict: CommandVerdict | null =
      toolName === "run_command" && typeof args.command === "string"
        ? decideCommand(commandRules, args.command)
        : null;
    // GV-1 commands.disable_allow_rules: operator `allow` rules are not used; `prompt` and `forbidden` keep working.
    const ruleVerdict = operatorVerdict?.decision === "allow" && managed.commands?.disable_allow_rules.value ? null : operatorVerdict;
    const recordRule = (verdict: CommandVerdict, effectText: "allowed without prompt" | "prompted" | "refused"): void => {
      commandRuleDecisions.push({
        timestamp: new Date().toISOString(),
        tool: toolName,
        command: redactSecrets(String(args.command)).replace(/\s+/g, " ").slice(0, 200),
        decision: verdict.decision,
        effect: effectText,
        rule: verdict.rule.index,
        rules: verdict.rules.map((r: any) => r.index),
        prefix: describePrefix(verdict.rule),
        ...(verdict.rule.justification ? { justification: verdict.rule.justification } : {}),
      });
      if (commandRuleDecisions.length > 500) commandRuleDecisions.splice(0, commandRuleDecisions.length - 500);
      syncVerificationAttempts();
    };
    if (ruleVerdict?.decision === "forbidden") {
      recordRule(ruleVerdict, "refused");
      const receipt = recordDenied(
        `Error: this command is refused by the operator's command rule ${ruleVerdict.rule.index} (forbidden: ${describePrefix(ruleVerdict.rule)})${ruleVerdict.rule.justification ? `: ${ruleVerdict.rule.justification}` : ""}. It is not run in any mode. Do the work another way, or report what you could not do.`,
        "COMMAND_RULE_FORBIDDEN",
      );
      return { approved: false, receipt };
    }
    const injectionAsk = Boolean(onConfirm) && injectionApprovalNeeded(effect, currentStep);
    const reissuesInterrupted = interruptedCall !== undefined
      && (interruptedCall.toolName === "*" || interruptedCall.toolName === toolName)
      && (interruptedCall.argsHash === undefined || interruptedCall.argsHash === argsFingerprint(toolName, args));
    const policyAsk = approvalPolicy.requiresDecision(effect, policyContext);
    // A managed requirement for a human is not removed by an operator `allow` rule.
    const ruleSkipsPrompt = ruleVerdict?.decision === "allow" && !human;
    const ruleAsks = ruleVerdict?.decision === "prompt" && !policyContext.fullAccess;
    if (ruleVerdict && ruleSkipsPrompt && policyAsk) {
      recordRule(ruleVerdict, "allowed without prompt");
    } else if (ruleVerdict && ruleAsks && !policyAsk) {
      recordRule(ruleVerdict, "prompted");
    }
    const askOperator = (policyAsk && !ruleSkipsPrompt)
      || ruleAsks
      || verificationEdit?.action === "ask"
      || injectionAsk
      || reissuesInterrupted;

    // Skill activation: untrusted workspace skill.
    if (toolName === "activate_skill") {
      const skillName = args?.name;
      if (skillName && skillManager.getUntrustedSkill(skillName)) {
        const cancelMsg = `Error: Skill '${oneLine(String(skillName ?? "").slice(0, 200))}' is in an untrusted workspace and cannot be activated. Run 'nexus trust .' to trust this workspace.`;
        const receipt = recordDenied(cancelMsg, "UNTRUSTED_WORKSPACE_SKILL");
        return { approved: false, receipt };
      }
    }

    // Operator approval flow.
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
      preApproved = headlessDecision(toolQuestion) === "approve";
      if (preApproved && egressOrigin) approvedEgressOrigins.add(egressOrigin);
    }

    if (askOperator && !preApproved) {
      if (!onConfirm) {
        const declined = toolQuestion && operatorAnswers.get(toolQuestion.id) === "decline";
        const decidedBy = approvalDecisionSource(managed, askedContext);
        const operatorRule = ruleAsks && !policyAsk ? ruleVerdict!.rule.index : undefined;
        const approvalGuidance = human
          ? human.message
          : decidedBy.tier !== "default"
            ? `Managed policy disables automatic approvals here. ${describeSource(decidedBy)}`
            : `${effect === "egress"
              ? "Run with --yes to explicitly allow egress without an operator prompt."
              : "Run with --yes or --mode auto to explicitly select automatic approvals."} ${describeSource(operatorRule === undefined ? decidedBy : { tier: "operator-rules", ...(commandRules.file ? { file: commandRules.file } : {}), key: `rules[${operatorRule}]` })}`;
        const cancelMsg = reissuesInterrupted
          ? `Error: this '${toolName}' call matches one interrupted with an unknown outcome and may already have taken effect. It is not repeated without an explicit operator decision; inspect its effects first.${toolQuestion ? (declined ? " The operator declined this action." : ` needs_input ${toolQuestion.id}: the run ends BLOCKED so the operator can decide.`) : ""}`
          : `Error: Tool '${toolName}' requires operator approval (${effect}), but no operator is present (headless execution). ${approvalGuidance}${toolQuestion ? (declined ? " The operator declined this action." : ` needs_input ${toolQuestion.id}: the run ends BLOCKED so the operator can decide.`) : ""}`;
        const receipt = recordDenied(cancelMsg, "DECISION_REQUIRED_NO_OPERATOR");
        return { approved: false, receipt };
      }

      activity("approval", { tool: toolName, ...(subject ? { subject } : {}) });
      if (injectionAsk && suspectedInjection) {
        console.log(`⚠️ ${toolName} follows a result from ${suspectedInjection.tool} that looks like prompt injection (${suspectedInjection.signals.join(", ")}). Approve only what you asked for.`);
      }
      if (verificationEdit?.action === "ask") {
        console.log(`⚠️ ${toolName} changes verification configuration: ${verificationEdit.path} (${verificationEdit.class}).`);
      }
      if (toolName === "run_command") {
        const networkNotice = sandboxNetworkNoticeFn(String(args?.command ?? ""), Boolean(dryRun === false));
        if (networkNotice) console.log(`⚠️ ${networkNotice}`);
      }
      if (reissuesInterrupted) console.log(`⚠️ ${toolName} matches a call interrupted with unknown outcome; it may already have taken effect.`);
      if (human) console.log(`⚠️ ${human.message}`);
      const operatorMustDecide = reissuesInterrupted || Boolean(human) || managed.approval?.disable_auto.value;
      const approved = await onConfirm(toolName, args, undefined, operatorMustDecide ? { requireOperatorDecision: true } : undefined);
      if (verificationEdit?.action === "ask") {
        if (approved) verificationAuthority.approved = { path: verificationEdit.path };
        else {
          verificationSecurity.refuseVerificationEdit(verificationEdit, toolName, role);
          syncVerificationAttempts();
        }
      }
      if (approved && egressOrigin) approvedEgressOrigins.add(egressOrigin);
      if (approved) activity("tool", { tool: toolName, ...(subject ? { subject } : {}) });
      if (!approved) {
        incTurnDenials();
        console.log(`⚠️ Tool execution cancelled by user.`);
        const cancelMsg = reissuesInterrupted
          ? "Error: The operator did not approve retrying this interrupted call. Its outcome remains unknown; inspect its effects before trying again."
          : "Error: Execution was rejected by the user. Ask the user for clarification or proceed with an alternative approach.";
        const receipt = denialReceipt(cancelMsg, "Rejected by user");
        if (flightRecorder) {
          flightRecorder.recordToolResult(currentStep, "", toolName, false, cancelMsg, 0, "Rejected by user");
        }
        observer?.onToolEnd?.({ dispatch: 0, callId: "", tool: toolName, success: false, output: "", error: cancelMsg, denied: true });
        return { approved: false, receipt };
      }
    }

    return { approved: true, verificationApprovedPath: verificationAuthority.approved?.path, verificationAuthority };
  }
}

import { randomUUID } from "node:crypto";
import { delegateProfile } from "./specialist_profiles.js";
import { activeDelegate } from "./delegation_preflight.js";
import { ToolCall } from "../types.js";
import { type ExecutionReceipt } from "./spine.js";
import { admitToolCall, afterToolCall, confirmToolCall, decideToolCall, executeToolCall, parseToolArguments } from "./tool_pipeline.js";
import type { ConfirmHandler } from "./agent_support.js";

function toolPresentation(tool: string, args: Record<string, unknown>) {
  if (tool === "spawn_subagent") {
    const profile = delegateProfile(args);
    return { profile, subject: profile };
  }
  return { subject: String(args.path ?? args.file_path ?? args.command ?? args.url ?? args.query ?? "").replace(/\s+/g, " ").slice(0, 120) };
}

/** One id for this spawn. The handler reads the same slot; it does not mint another. */
function delegateChildId(slot: { childId?: string } | undefined): string | undefined {
  if (slot) slot.childId ??= randomUUID();
  return slot?.childId;
}

/** The receipt of an edit that waits until the model has read the rules for the file. */
function heldReceipt(agent: { currentTaskId: string; config: { dryRun?: boolean } }, call: ToolCall, actor: "agent" | "subagent", toolName: string, error: string): ExecutionReceipt {
  return {
    invocationId: call.id, taskId: agent.currentTaskId, actor, toolName,
    executionDomain: actor === "subagent" ? "subagent" : "agent", capabilityId: toolName, targetResources: [],
    status: "BLOCKED", success: false, output: "", error,
    durationMs: 0, candidateMutated: false, simulated: Boolean(agent.config.dryRun), timestamp: new Date().toISOString(),
  };
}

async function denyByPermissionHook(agent: any, decision: any, call: ToolCall, actor: "agent" | "subagent", toolName: string, args: Record<string, any>): Promise<ExecutionReceipt | undefined> {
  if (!("ask" in decision)) return undefined;
  const permission = await agent.dispatchLifecycleEvent("permission-request", toolName, args, undefined, call.id);
  if (permission.admitted) return undefined;
  const error = `Error: permission-request hook denied ${toolName}: ${permission.reason ?? permission.denialReason ?? "denied"}`;
  return {
    invocationId: call.id,
    taskId: agent.activeWorktree?.taskId || agent.currentTaskId,
    actor,
    executionDomain: actor === "subagent" ? "subagent" : "agent_orchestration",
    capabilityId: agent.capabilityRegistry.getByToolName(toolName)?.id || "unknown",
    toolName,
    targetResources: [],
    success: false,
    output: "",
    error,
    durationMs: 0,
    candidateMutated: false,
    status: "DENIED",
    denialReason: permission.denialReason || "HOOK_DENIED",
    timestamp: new Date().toISOString(),
    simulated: Boolean(agent.config.dryRun),
  };
}

async function resolveApproval(agent: any, decision: any, call: ToolCall, actor: "agent" | "subagent", toolName: string, args: Record<string, any>, recordReceipt: (receipt: ExecutionReceipt) => ExecutionReceipt): Promise<any> {
  if ("receipt" in decision) return decision;
  const denied = await denyByPermissionHook(agent, decision, call, actor, toolName, args);
  if (denied) return { receipt: recordReceipt(denied), shouldExit: false };
  return "ask" in decision ? confirmToolCall.call(agent, decision.ask) : decision;
}

export async function dispatchToolCallImpl(this: any, call: ToolCall,
    currentStep: number,
    actor: "agent" | "subagent" = "agent",
    onConfirm?: ConfirmHandler): Promise<{ receipt: ExecutionReceipt; shouldExit: boolean }> {
  const toolName = call.function.name;
  const { args: parsedArgs, structurallyRepaired } = parseToolArguments(call);
  const captureDenied = (outcome: { receipt: ExecutionReceipt; shouldExit: boolean }) => {
    if (this.isolatedReviewer && outcome.receipt?.status === "DENIED") {
      const existing = this.deniedToolReceipts || [];
      if (!existing.includes(outcome.receipt)) {
        this.deniedToolReceipts = [...existing, outcome.receipt].slice(-64);
      }
    }
    return outcome;
  };
  const admitted = admitToolCall.call(this, call, currentStep, actor, toolName, parsedArgs, structurallyRepaired);
  if ("receipt" in admitted) return captureDenied(admitted);
  let args = admitted.args;

  const skillAttr = () => this.skillActivations?.attribution?.() ?? {};
  const recordReceipt = (receipt: ExecutionReceipt) => {
    this.lastToolReceipts = [...(this.lastToolReceipts || []), receipt].slice(-32);
    if (this.isolatedReviewer && receipt.status === "DENIED") {
      this.deniedToolReceipts = [...(this.deniedToolReceipts || []), receipt].slice(-64);
    }
    return receipt;
  };

  const heldForRules = this.editHeldForRules(toolName, args);
  if (heldForRules) return { receipt: recordReceipt(heldReceipt(this, call, actor, toolName, heldForRules)), shouldExit: false };

  this.ui.printToolCall(toolName, args);
  const dispatch = ++this.toolDispatchSeq;
  const delegate = activeDelegate.get(this);
  if (toolName === "spawn_subagent" && delegate) delegate.dispatch = dispatch;
  const { subject, ...metadata } = toolPresentation(toolName, args);
  const childId = toolName === "spawn_subagent" ? delegateChildId(delegate) : undefined;
  this.observer?.onToolStart?.({ dispatch, callId: call.id, tool: toolName, args, ...metadata, ...(childId ? { child_id: childId } : {}) });
  this.activity("tool", { tool: toolName, ...(subject ? { subject } : {}) });

  const decision = decideToolCall.call(this, {
    call, currentStep, actor, onConfirm, toolName, args, dispatch, subject, skillAttr, recordReceipt,
  });
  const approval = await resolveApproval(this, decision, call, actor, toolName, args, recordReceipt);
  if ("receipt" in approval) return captureDenied(approval);
  const state = approval.run;
  const { verificationAuthority, reissuesInterrupted } = state;
  const execution = await executeToolCall(this, {
    call: state.call,
    currentStep: state.currentStep,
    actor: state.actor,
    onConfirm: state.onConfirm,
    toolName: state.toolName,
    args: state.args,
    dispatch: state.dispatch,
    verificationAuthority: state.verificationAuthority,
    reissuesInterrupted: state.reissuesInterrupted,
    skillAttr: state.skillAttr,
    recordReceipt: state.recordReceipt,
  });
  return captureDenied(await afterToolCall(this, execution));
}


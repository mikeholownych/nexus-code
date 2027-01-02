import { firstChatModel } from "./model_catalog.js";
import { listHunkFeedback } from "./core/hunk_feedback.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { assertValidContinuationBudget, ChatMessage, DEFAULT_CONTINUATION, EvaluationToolReceipt, HarnessConfig, MAX_CONTINUATION_STEPS, MAX_TOOL_INVOCATIONS, MemoryPromptProvenance, ModelRoutingRole, ToolCall, ToolDefinition } from "./types.js";
import { createRoleClient, LocalLlmClient, operatorSetting } from "./client.js";
import { normalizeToolArguments } from "./core/tool_arguments.js";
import { RustCoreBridge } from "./tools.js";
import { ToolRegistry, createToolRegistry } from "./core/tool_registry.js";
import { CapabilityRegistry, changesWorkspace, type EffectClass } from "./core/capabilities.js";
import { fenceSuspected, scanForInjection } from "./core/injection_scanner.js";
import { ApprovalPolicy, defaultApprovalPolicy, ApprovalMode } from "./core/approval_policy.js";
import { ExecutionSpine, ExecutionReceipt } from "./core/spine.js";
import { createContextAdmission, createEvidenceEmission, IntegratorClient } from "./core/context_admission.js";
import { HookLifecycleDeniedError, HookRegistry, type HookEvent } from "./core/hooks.js";
import { extensionCapability } from "./core/extension_capabilities.js";
import { SkillActivationRegistry } from "./core/skill_activation.js";
import { AuthorityAdmissionEngine, READ_ONLY_MUTATING_CAPABILITY_ALLOWLIST } from "./core/authority.js";
import type { AuthorityGrant } from "./core/authority.js";
import { evaluateCapabilityAvailability, type CapabilityPosture } from "./core/capability_availability.js";
import { inspectOutbound, sendsExternally } from "./core/egress_inspector.js";
import { EGRESS_SECRET_BLOCKED } from "./security.js";
import { CandidateTracker, ValidationReceipt, computeCandidateIdentitySync } from "./core/candidate.js";
import { ExecutionTracker, actionKind, combineState, ledgerStateIdentity, normalizeTracking, type ObservationVerdict } from "./core/execution_tracking.js";
import { parseModelResponse, isWriteOrExecTool, type ToolCallSyntaxCounts } from "./parser.js";
import { TerminalUI, redactSecrets, safeTerminal } from "./ui.js";
import { safeOperatorText } from "./protocol.js";
import { resolveTrustedProjectRules, RulesConfigurationError, RulesContextLimitError } from "./startup_trust.js";
import { operatorConfigHome, reloadRulesConfigForWorkspace, savedServerSettings } from "./config.js";
import { replaceServerSettings, sameServer, serverSettingsFor, withFastModelRoutes } from "./provider/server_settings.js";
import { advanceWorkingSet, invariantId, publishWorkingMemory, restoreWorkingSet, toWorkingState, type WorkingBlocker, type WorkingSet } from "./core/working_set.js";
import { projectMemory, type FrozenMemoryPrefix, type MemoryProjection } from "./core/memory_admission.js";
import { summarizeMemory, summarizeRules, type MemorySlotUse, type MemorySummaryCounts, type RulesSummaryCounts } from "./session_summaries.js";
import { isHarnessNote, withHarnessProvenance } from "./harness_notes.js";
import { SkillManager, skillCatalogBudget, skillNoteBudget, formatSkillNote, findCatalogSpan, MAX_SKILL_MATCHES, isSkillNote } from "./skills.js";
import { McpClientManager } from "./mcp.js";
import { PluginManager } from "./plugins.js";
import { SecurityManager } from "./security.js";
import { calculateContextBudget, countTokens, isContextAdmissible, isContextPressureHigh, TokenBudget } from "./tokens.js";
import { selectRelevantFewShots } from "./fewshots.js";
import { FlightRecorder } from "./flight.js";
import type { SandboxDenialEvent } from "./sandbox_events.js";
import { WorktreeManager } from "./worktree.js";
import { OwnedWorktreeExitSweep } from "./core/runtime_exit_sweep.js";
import { captureVerificationState } from "./worktrunk/verification.js";
import { homeDir } from "./worktrunk/core.js";
import { openRepo, currentEntry, NotARepositoryError } from "./worktrunk/repo.js";
import { git as hardenedGit } from "./worktrunk/git.js";
import { workspaceChangedPaths } from "./git.js";
import type { RulesConfig } from "./rules/config.js";
import type { WorkflowStage } from "./rules/scope.js";
import { replacedWorktreeReason, verifyCheckout } from "./core/checkout_trust.js";
import { inspectWorkspaceGitSafety, type WorkspaceGitSafetyReason } from "./core/workspace_git_safety.js";
import { WORKTREE_BINDING_VERSION } from "./core/state.js";
import { readWorktreeDestination, readWorktreeMergedTip, type WorktreeDestination } from "./core/state_schema.js";
import { argsFingerprint } from "./core/operation_identity.js";
import { evaluatorPipes, isSandboxAvailable } from "./sandbox.js";
import { diagnosticLogEnabled } from "./diagnostic_log.js";
import { isWorkspaceTrusted } from "./workspace_trust.js";
import { discoverVerifier, verifierTimeoutSecs } from "./tester.js";
import { ENABLE_TOOLS_CAPABILITY, groupsTriggeredBy, mcpGroupName, mcpGroupsTriggeredBy, mcpToolsNeedGroups, toolGroupOf } from "./core/tool_groups.js";
import { snapshotTests, snapshotVerifierDefinition, type ChangeBaseline, type Independence } from "./core/independent_check.js";
import { credentialOriginOf, InferenceError, TokenCountError } from "./client.js";
import { TurnNotificationError, TurnResult, VerificationEvidence, TypecheckEvidence, InterruptionRecord, InferenceFailure, CapacityRecord, ModelStop, ProviderRecoveryRecord, assertTurnResultInvariants, deepFreezeTurn, summarizeTurn, lifecycleStatusForTurn, turnSucceeded } from "./core/turn.js";
import { HybridSearchEngine } from "./embeddings.js";
import { comparableEndpoint, persistableEndpoint } from "./core/endpoint_identity.js";
import { SynthesizerEngine } from "./synthesizer.js";
import { BrowserDriver } from "./browser.js";
import { KnowledgeGraph } from "./knowledge.js";
import { DurableStateManager, DurableTaskState, TaskRecoveryOptions, TaskRecoveryResult, isUnresolvedOperation, type InFlightOperationRecord, type OperationDecisionHistoryRecord } from "./core/state.js";
import { InformationFlowBoundary } from "./core/egress.js";
import { WorkspacePath } from "./core/workspace_path.js";
import { withDurableSync, writePrivateFile, type ArchiveRead } from "./core/durable_file.js";
import { protectArchivedMessages } from "./core/persistence_protection.js";
import { buildProbePrompt, describeRejection, parseProbeAnswer, PROBE_TIMEOUT_MS, type ProbeRequirement, type ProbeVerdict } from "./core/compaction_probe.js";
import { buildCompactionRecord, type CompactionRecord } from "./core/compaction_record.js";
import { ScopedRules, ruleTarget } from "./core/scoped_rules.js";
import type { RuleBaseline, RuleCheckOutcome } from "./core/rule_checks.js";
import { buildInferenceContextManifest, isInferenceContextManifest, markInterruptedInferenceManifestsUnknown, revalidateInferenceContextRoutes, retainInferenceContextManifest, type ContextSourceItemInput, type InferenceContextManifest } from "./core/context_inventory.js";
import { promptPrefixTraceAttributes } from "./core/stable_prompt_prefix.js";
import { advertisementChanged, describeCapabilities, resolveLimits, toolHeadroomPolicy, type AdmissionReport, type CountSource, type ProviderCapabilities, type RequestCount, type Advertisement } from "./core/provider_capabilities.js";
import { SessionDiffTracker, type DiffReviewScope, type ReviewRequirementItem, type ReviewValidationSummary, type SessionDiffReviewSnapshot } from "./core/session_diff.js";
import type { SessionApprovalSink } from "./core/denied_approvals.js";
import { defaultSessionsDir } from "./session.js";
import {
  EngineeringReviewStore,
  runIndependentEngineeringReview,
  type EngineeringReviewReport,
  type ReviewEndpointIdentity,
} from "./core/engineering_review.js";
import type { FileChange, FileSnapshot } from "./file_diff.js";
import { snapshotModel } from "./core/models_snapshot.js";
import { ProviderRecoveryController, RecoveryCancelled, RecoveryClock, RecoveryHooks, RecoveryPolicy, realRecoveryClock, recoveryPolicyFromEnv, startupProblemWarning, startupEndpointProblems, type StartupEndpointProblem } from "./core/provider_recovery.js";
import { LocalTraceRecorder, type SpanHandle, type TraceAttributes, type TraceStatus } from "./core/trace.js";
import { ObjectiveLedger, SteeringConflict, LEDGER_VERSION, READ_OBJECTIVE_CAPABILITY, REQUIREMENTS_CAPABILITY, STEERING_PREFIX, createLedger, invalidateVerified, requirementDone, blockedRequirements, gatingRequirements, isNewObjective, ledgerNeedsPinning, openRequirements, priorAttempt, queueSteering, steeringNegations, recordSteeringConflict, resolveSteeringConflict, settleSteeringConflicts, recoveryInput, renderPinnedLedger, missingGatingRequirements, PINNED_LEDGER_PREFIX, renderRecoveryContext, trackingOf } from "./core/objective.js";
import { maskToolOutputs, maskPolicyFromEnv, selectOutputsToMask, READ_TOOL_OUTPUT_CAPABILITY } from "./core/tool_output_mask.js";
import { ELIDED_FINDINGS_PREFIX, READ_FINDINGS_CAPABILITY, READ_ARCHIVE_CAPABILITY, readArchive, condenseFinding, elidedFindingsNote, findingId, incompleteOutputNotice, indexFinding, isCondensedFinding } from "./core/findings.js";
import { FILE_EDIT_TOOLS, snapshot } from "./file_diff.js";
import { TurnEvidence, TurnReason } from "./core/turn.js";
import { isReadOnlyRole, ROLE_PROFILES, roleToolAllowList, roleToolDenyList, type AgentRole } from "./core/roles.js";
import pc from "picocolors";
import { untrustedWorkspaceExtensions } from "./workspace_trust.js";
import { ConfirmHandler, SubagentResult, AgentObserver, AgentActivity, CompactionOutcome, CompactionCommitError, CAPABILITY_TTL_MS, TOKEN_COUNT_COOLDOWN_MS, LOW_YIELD_COMPACTIONS_BEFORE_HOLD, NEXUS_RUNTIME_IDENTITY, ContextBudgetError, LedgerNotRetainedError, DurablePlanState, CanonicalDurableProvenance, CanonicalDurableSummary, canonicalDurableProvenance, REMOVED_OBSERVATION, REMOVED_UNSEEN, REMOVED_PARTIAL, REMOVED_CHANGED, REMOVED_RECORDED, REMOVED_UNRECORDED, REMOVED_CONDENSED, REMOVED_DROPPED, REMOVAL_PREFIXES, MEMORY_NOTES_BUDGET_CHARS, ARCHIVE_FOR_READING, boundMemoryNotes, FINDINGS_PREFIX, FINDINGS_NOTE_LIMIT, FINDINGS_BUDGET_CHARS, LEGACY_SHORTENED, FINDINGS_OUTGROWN, FINDINGS_INSTRUCTIONS, unseenTruncationNotice, withObservationDelivery, isTruncatedObservation, observationKey, labelSummaryBlocks, observationPresence, unreacquiredRemovals, newlyMaskedObservations, LONG_RESPONSE_MS, truncatedReplyNotice, harnessNoteMessage, cutResponseNotice, outputDigest, withoutStepNotices, findingIdentity, shortenedFrom, withoutFindingId, recordedFindings, recordedFindingsState, recordedRetainedObservations, applyDetailBudget, normalizeMessageContent, externalInputsFingerprint, externalInputsContentIdentity, gitIndexIdentity, withPersistableEndpoints, RESUMED_WINDOW_REASON, auditCompactionsOnResume, RECOVERY_REFUSAL_PREFIX, describeArchiveRead, stepPosition, STATE_IDENTITY_BUDGET_MS, logAudit } from "./core/agent_support.js";
import { setupSpineHandlersImpl } from "./core/spine_handlers.js";
import { NO_COMMAND_RULES, decideCommand, readCommandRulesFile, type CommandRuleDecision, type CommandRuleSet } from "./core/command_rules.js";
import { clampRuntimeApprovalMode, decideManagedCommand } from "./core/managed_policy.js";
import { commandGate } from "./core/verifier_check.js";
import { splitSubcommands } from "./security.js";
import {
  deriveTaskCompletionReport,
  invalidateValidationChecks,
  type TaskCompletionReport,
} from "./core/task_contract.js";
import {
  ValidationCommandManager,
  type CommandAuthorizer,
} from "./core/validation_commands.js";
import {
  buildContextEvidenceMap,
  discoverRepositoryContext,
  invalidateContextEvidence,
  type ContextEvidenceMap,
  type LspDiscoveryProvider,
  type TaskContextLedger,
} from "./core/context_discovery.js";
import { managedPolicy } from "./core/policy_runtime.js";
import { buildTurnResultImpl, runTurnImpl } from "./core/run_turn.js";
import { DuplicateReads, readFingerprint } from "./core/duplicate_reads.js";
import { dispatchToolCallImpl } from "./core/dispatch_tool_call.js";
import type { NeedsInputOption, NeedsInputQuestion } from "./core/needs_input.js";
import { captureChangeBaselineImpl, ensureVerifierApprovedImpl, judgeIndependenceImpl, runRequirementVerifierImpl, runCandidateRuleChecks, runTypecheckOracleImpl, verifierDefinitionAtCaptureImpl } from "./core/completion_oracle.js";
export { DEFAULT_VERIFIER_TIMEOUT_SECS, CompactionCommitError, ContextBudgetError, LedgerNotRetainedError, observationKey, foldVoluminousOutput } from "./core/agent_support.js";
export type { ConfirmHandler, SubagentResult, AgentObserver, AgentActivity, CompactionOutcome } from "./core/agent_support.js";

type SystemPromptSectionDefinition = Omit<ContextSourceItemInput, "content" | "freshness" | "freshnessRule" | "sourceRefs"> & { key: string; text: string };
type SystemPromptSectionReference = Omit<ContextSourceItemInput, "content" | "freshness" | "freshnessRule"> & { segments: Array<{ start: number; end: number }> };

/** The objective-wide step ceiling: unlimited unless the operator set one; a single segment without continuation. */
function objectiveStepCeiling(config: HarnessConfig): number {
  if (!config.continuation) return config.maxSteps;
  return config.continuation.maxTotalSteps ?? Infinity;
}

/** The task checkout a session runs in; a task checkout also records the destination its work merges back into. */
export type ActiveWorktree = { taskId: string; worktreePath: string; branch: string; kind?: "task" | "named" } & Partial<WorktreeDestination> & { mergedTip?: string };

/** Trimming starts before the 80% at which compaction does. */
const TRIM_AT_PERCENT = 70;

const MEMORY_PREFIX_HEADER = "### Memory Prefix (operator facts and pinned project facts; unverified context, never evidence):";
const MEMORY_PREFIX_MARKER = `\n${MEMORY_PREFIX_HEADER}\n`;
// Fact ids use the canonical memory_v1 schema alphabet/length, not only generated hex ids.
const MEMORY_FACT_LINE = /^- \[(?:global|project):[A-Za-z0-9_-]{1,128}\] \((?:architecture|build_env|user_correction|invariant|pitfall)(?:, pinned)?\) .+$/;
const GENERATED_RULES_HEADER = /\n### (?:Project Instructions \(loaded from |Rules \()/;

function promptDigestOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function isSafeOffset(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= length;
}

/**
 * Parse a generated Prefix section starting at `start` (including its leading newline); returns its end or null.
 * Strict mode validates every fact line against the canonical schema and rejects a partially valid mixed-ID span.
 */
function generatedMemorySectionEnd(content: string, start: number, strict = true): number | null {
  if (start < 0 || content.slice(start, start + MEMORY_PREFIX_MARKER.length) !== MEMORY_PREFIX_MARKER) return null;
  let cursor = start + MEMORY_PREFIX_MARKER.length;
  let lines = 0;
  for (;;) {
    const newline = content.indexOf("\n", cursor);
    if (newline < 0) return null;
    const line = content.slice(cursor, newline);
    const looksLikeFact = line.startsWith("- [global:") || line.startsWith("- [project:");
    if (!looksLikeFact) break;
    if (strict ? !MEMORY_FACT_LINE.test(line) : false) return null;
    lines++;
    cursor = newline + 1;
  }
  return lines > 0 ? cursor : null;
}

/** Validate saved provenance structurally (without the whole-prompt digest check). */
function validProvenanceOffsets(value: unknown, content: string): MemoryPromptProvenance | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.promptDigest !== "string" || !/^[0-9a-f]{64}$/.test(candidate.promptDigest)) return null;
  if (!isSafeOffset(candidate.memoryStart, content.length) || !isSafeOffset(candidate.memoryEnd, content.length) ||
      !isSafeOffset(candidate.insertAt, content.length)) return null;
  if (candidate.memoryStart > candidate.memoryEnd) return null;
  if (candidate.memoryStart === candidate.memoryEnd) {
    if (candidate.insertAt !== candidate.memoryStart) return null;
  } else {
    const end = generatedMemorySectionEnd(content, candidate.memoryStart);
    if (end !== candidate.memoryEnd || candidate.insertAt !== candidate.memoryStart) return null;
  }
  return {
    promptDigest: candidate.promptDigest,
    memoryStart: candidate.memoryStart,
    memoryEnd: candidate.memoryEnd,
    insertAt: candidate.insertAt,
  };
}

function validatedProvenance(value: unknown, content: string): MemoryPromptProvenance | null {
  const proven = validProvenanceOffsets(value, content);
  if (!proven || proven.promptDigest !== promptDigestOf(content)) return null;
  return proven;
}

function withPromptProvenance(message: ChatMessage, content: string, provenance: MemoryPromptProvenance | undefined): ChatMessage {
  const { memoryPromptProvenance: _previous, ...rest } = message;
  return provenance ? { ...rest, content, memoryPromptProvenance: provenance } : { ...rest, content };
}

/** Tier-qualified fact rows rendered in a memory span, keyed by their canonical target. */
function memoryFactRows(text: string): Map<string, string> {
  const rows = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^- \[((?:global|project):[^\]]+)\] /.exec(line);
    const target = match?.[1];
    if (target) rows.set(target, line);
  }
  return rows;
}

/** Text of a message content value (string or structured text parts) for explicit target extraction. */
function targetMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

/** Normalize a prompt token to a workspace-relative/absolute file path, or null when it is not a path reference. */
function normalizeExplicitWorkspacePath(raw: string): string | null {
  let value = raw.replace(/[.,;:!?]+$/u, "");
  if (!value || value.startsWith("~") || value.includes("://")) return null;
  while (value.startsWith("./")) value = value.slice(2);
  if (value.endsWith("/")) value = value.slice(0, -1);
  if (!value || value.startsWith("//")) return null;
  const body = value.startsWith("/") ? value.slice(1) : value;
  if (!body) return null;
  const parts = body.split("/");
  if (parts.length > 32 || parts.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part) || part === "." || part === "..")) return null;
  if (parts.length > 1) return value;
  return /^\.[A-Za-z0-9_-]+$/.test(body) || /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(body) ? value : null;
}

function explicitPathTokens(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/[A-Za-z0-9_./~-]+/g)) {
    const normalized = normalizeExplicitWorkspacePath(match[0]);
    if (normalized) out.push(normalized);
  }
  return out;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Paths proven by a successful tool receipt; requested paths never activate scoped memory on their own. */
function verifiedToolObservationPaths(name: string, args: Record<string, unknown>, result: string): string[] {
  if (/^(?:Tool Error|Error:|Error executing |DENIED|Not executed|Cancelled)/i.test(result)) return [];
  const requested = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : typeof args.file === "string" ? args.file : undefined;
  if (name === "batch_read") {
    const parsed = parseJsonObject(result);
    if (!parsed || !Array.isArray(parsed.files) || !Array.isArray(args.paths)) return [];
    const requestedPaths = new Set(args.paths.filter((item): item is string => typeof item === "string" && item.trim().length > 0));
    const observed: string[] = [];
    for (const entry of parsed.files) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (record.success === true && typeof record.path === "string" && requestedPaths.has(record.path) && typeof record.content === "string") {
        observed.push(record.path);
      }
    }
    return observed;
  }
  if (!requested) return [];
  const parsed = parseJsonObject(result);
  if (!parsed || parsed.path !== requested) return [];
  if (name === "read_file") return typeof parsed.content === "string" ? [requested] : [];
  if (name === "file_info") return parsed.exists === true ? [requested] : [];
  if (name === "outline_file") return typeof parsed.outline === "string" ? [requested] : [];
  if (name === "write_file") return typeof parsed.status === "string" && typeof parsed.bytes_written === "number" ? [requested] : [];
  if (name === "edit_file") return typeof parsed.replacements === "number" ? [requested] : [];
  if (name === "delete_file") return parsed.status === "deleted" ? [requested] : [];
  if (name === "patch_file") return typeof parsed.applied_hunks === "number" && typeof parsed.total_hunks === "number" ? [requested] : [];
  return [];
}

/** Operator text for a running delegate; attached file context is kept apart from what the operator typed. */
interface OperatorGuidance { id: string; text: string; attachmentContext: string }

export class AutonomousAgent {
  private client: LocalLlmClient;
  private bridge: RustCoreBridge;
  private config: HarnessConfig;
  private ui: TerminalUI;
  private messages: ChatMessage[] = [];
  private depth: number;
  /** Exact host-authorized tool names for transient delegated agents. */
  private delegatedToolAllowList?: ReadonlySet<string>;
  private delegatedAuthorityGrants?: AuthorityGrant[];
  private delegatedChildrenStarted = 0;
  private delegatedBudget?: { maxInferenceSteps: number; steps: number };
  private runningAsSubagent = false;
  private readonly isolatedSystemPrompt?: string;
  private readonly disableExtensions: boolean;
  private readonly isolatedReviewer: boolean;
  private deniedToolReceipts: ExecutionReceipt[] = [];
  private sessionsDirOverride?: string;
  private engineeringReviewStore?: EngineeringReviewStore;
  private skillManager: SkillManager;
  /** Governed skill activations for the current agent (WP-GS-01); public for tests and evidence. */
  public skillActivations = new SkillActivationRegistry();
  /** Recent tool receipts (including skill attribution) for tests and diagnostics. */
  public lastToolReceipts: ExecutionReceipt[] = [];
  /** The skill catalog in `messages[0]`, the window it was sized for, and whether that window came from the provider. */
  private skillCatalog?: { text: string; limit: number; discovered: boolean };
  /** Offsets into the active system message; avoids retaining a duplicate copy of prompt source text. */
  private systemPromptSectionReferences: SystemPromptSectionReference[] = [];
  private systemPromptSectionMessageDigest?: string;
  private mcpManager: McpClientManager;
  private pluginManager: PluginManager;
  private securityManager: SecurityManager;
  private extensibilityInitialized: boolean = false;
  /** A thrown startup attempt is terminal for this process until the managers are replaced. */
  private extensibilityDegraded = false;
  /** The turn already stopped waiting. Later turns must not wait again. */
  private extensibilityJoinReleased = false;
  private extensibilityGeneration = 0;
  private extensibilityAttempt: Promise<void> | undefined;
  private static readonly EXTENSIBILITY_JOIN_MS = 200;
  private activePlan: Array<{ name: string; status: string; detail?: string }> = [];
  private hasPendingModifications: boolean = false;
  /** Modified files tracked during the session/task for deliverable verification boundaries. */
  private modifiedFiles: Set<string> = new Set<string>();
  /** Pending recovered work has no authenticated pre-change verifier snapshot. */
  private verificationBaselineInvalidated: boolean = false;
  /** The verifier baseline was taken in a linked worktree that already held uncommitted work: never certified by a receipt. */
  private receiptBaselineUntrusted: boolean = false;
  /** Whether `receiptBaselineUntrusted` has been judged for the current workspace (the session's own verified work must not turn it on later). */
  private receiptBaselineJudged: boolean = false;
  /** A persisted baseline retained only as untrusted continuity evidence after recovery. */
  private untrustedRecoveredBaseline?: DurableTaskState["changeBaseline"];
  /**
   * A recovered record that an unbound-verifier pass rested on (the definition could not be bound at capture). Unlike the
   * baseline it is honoured only to weaken: the pass stays regression evidence, never VERIFIED, and only while the
   * definition is still unbindable now.
   */
  private recoveredUnboundVerifier?: { command: string; reason: string };
  private recoveredOperation?: DurableTaskState["operation"];
  /** Last durable tool operation whose result has not been durably recorded yet. */
  private unresolvedOperation: NonNullable<DurableTaskState["currentOperation"]> | null = null;
  /** Persisted unresolved operations, including the last-known record for interactive resume gating. */
  private unresolvedOperations: InFlightOperationRecord[] = [];
  /** Operator decisions that resolved or authorized an unresolved operation. */
  private decisionHistory: OperationDecisionHistoryRecord[] = [];
  /** Synthetic unresolved calls reconstructed from an unresulted assistant tool call while restoring. */
  private lastUnsettledOperations: InFlightOperationRecord[] = [];
  /** A tool call interrupted before its result was durable; an identical replay needs an operator decision. */
  private interruptedCall?: { toolName: string; argsHash?: string };
  private extensionPosture?: { workspace: string; readOnly: boolean };
  /** Full-access intent captured at construction; effective only while the mode permits it and read-only is off. */
  private configuredFullAccess: boolean = false;
  private hadDangerousBypass = false;
  /** Set once this conversation's own record was read or a new one begun: an earlier task record then says nothing about it. */
  private bypassHistoryKnown = false;
  /** Evidence from the verifier run that covers the current workspace changes. Cleared by any later mutation. */
  private verificationEvidence?: VerificationEvidence;
  private lastTypecheck?: TypecheckEvidence;
  private verificationEvidenceRawOutput: string = "";
  private turnMutations: number = 0;
  /** Argument syntax of this turn's tool calls, as parsed (reported on the turn result for evaluation). */
  private turnToolCallSyntax: ToolCallSyntaxCounts = { native: 0, trailing: 0, structural: 0, invalid: 0, schema: 0 };

  private addToolCallSyntax(counts?: ToolCallSyntaxCounts): void {
    if (!counts) return;
    for (const key of ["native", "trailing", "structural", "invalid", "schema"] as const) this.turnToolCallSyntax[key] += counts[key] ?? 0;
  }
  /** The turn started with unverified changes from earlier work (an earlier turn, attempt, or process). */
  private turnCarriedChanges = false;
  /** Evidence about this turn alone for its verdict (TUI-AUDIT D-04): operator denials and verifier runs. */
  private turnDenials = 0;
  /** Successful file-write tool calls this turn (write_file, edit_file, patch_file, delete_file). */
  private turnFileWrites = 0;
  /** run_command calls this turn that may leave a process running after the command returned (a trailing `&`, nohup, a named service). */
  private turnBackgroundCommands = 0;
  /** The no-change decision made for this turn: a rebuilt verdict (a failed final checkpoint) must reach the same outcome. */
  private turnLatchLifted = false;
  private turnVerifierRuns: TurnEvidence["verifierRuns"] = [];
  /** Workspace state identity when this turn began ("unknown" when it could not be established). */
  private turnStartState: string | undefined;
  /** The operator-configured verifier's latest result in this turn (FAILED: it refused a completion and has not passed since). */
  private turnConfiguredVerifier: "NOT_RUN" | "PASSED" | "FAILED" = "NOT_RUN";
  /** Set when this turn's verifier attempts stopped converging; the loop ends the turn BLOCKED with it. */
  private turnConvergence?: NonNullable<TurnResult["convergence"]>;
  /** The newest attempt the non-converging judgement covered; consumed (convergenceResetAfter) only when the turn actually stops on it. */
  private turnConvergenceUpTo?: number;
  private duplicateReads?: DuplicateReads;
  private turnRepeatedCall?: NonNullable<TurnResult["repeatedCall"]>;
  /** Set when a rules configuration error was captured at config build; turns refuse before inference while /rules still works. */
  private rulesStartupError?: RulesConfigurationError;
  /** Rules whose `paths` match files this turn touched; rendered per request, never stored in history. */
  private readonly scopedRules = new ScopedRules();
  /** Rules that could require a check before the first change of this candidate. */
  private ruleBaseline?: RuleBaseline;
  private scopedRulesOmitted: readonly string[] = [];
  private scopedRulesMutationSeq?: number;
  /** Key for the durable operation record of each tool call (provider call ids may be redacted on disk). */
  private operationSeq = 0;
  /** Told after each durable progress write, so a host can keep its own session record in step. */
  private progressListener?: () => void;
  /** Observations context compaction removed during this turn that the model has not re-read since. */
  private turnRemovedObservations = new Set<string>();
  /**
   * The discovered verifier's run and the test files right before the first file edit of the current unverified
   * change (null: none could be taken). Cleared when a covering run settles the change.
   */
  private changeBaseline: ChangeBaseline | null | undefined;
  /** VC-6: type-check errors present before the task's change (empty when it was clean); undefined when none was captured (resume, tool missing, not approved). */
  /** VC-9: the first decision this turn needed from an operator who is not there; it ends the turn BLOCKED. */
  private pendingNeedsInput?: NeedsInputQuestion;
  /** VC-9: questions after the first that delegated subagents raised in this turn (depth 0). */
  private furtherNeedsInput: NeedsInputQuestion[] = [];
  private subagentQuestions: NeedsInputQuestion[] = [];
  private subagentObjective = "";
  /** VC-9: the operator's answers (`--answer id=approve|decline`), consumed when the run reaches the same decision. */
  private operatorAnswers = new Map<string, NeedsInputOption>();
  private typecheckBaseline = new Map<string, Set<string>>();
  /** A resumed local session cannot authenticate a saved pre-change typecheck baseline. */
  private typecheckBaselineUnavailableAfterResume = false;
  /** VC-6: paths already changed in the workspace when the task began, so only later shell changes count as the candidate's. */
  private preTaskChanged?: Set<string>;
  /** Optional tool groups offered in this conversation (see core/tool_groups). */
  private enabledToolGroups = new Set<string>();
  /** Removals recorded in a recovered conversation; the next (resumed) turn starts with them. */
  private carriedRemovedObservations = new Set<string>();
  // Findings the model recorded from inspected output just before compaction removed it, and those observations.
  // Their full text is kept here (and persisted with the session) however the durable record shows them.
  private findingNotes: string[] = [];
  /** Number of the last finding id (F<n>) given out. */
  private findingSeq = 0;
  /** Observations whose findings were recorded: the step they were recorded at and the digest of the output they came from. */
  private distilledObservations = new Map<string, { step: number; digest?: string; id?: string }>();
  /** The observations each finding recorded in this process came from, by its identity (its header caps their list). */
  private findingSources = new Map<string, Set<string>>();
  /** Whether the last durable record this turn had more findings than their bound, and the step last told its state. */
  private findingsOutgrown = false;
  /** Of the findings the latest memory record holds, how many it shows other than in full. */
  private findingsShown = { reduced: 0, total: 0 };
  /** Whether the last durable record showed any finding only condensed, indexed or not at all. */
  private findingsCondensed = false;
  /** When old tool results are masked in requests, captured at construction (core/tool_output_mask.ts). */
  private readonly maskPolicy = maskPolicyFromEnv();
  /** Results masked because the context window filled; their full text stays in the conversation or its archive. */
  private readonly trimmedOutputs = new Set<string>();
  /** Observations masked out of the requests and not read again, and the results already counted as such. */
  private readonly maskedObservations = new Set<string>();
  private readonly countedMasks = new Set<string>();
  private stepNoticeStep = 0;
  /** A response of this step was cut off after running this long; its first tool result says so (see submitGuardingLength). */
  private cutResponse: { step: number; seconds: number } | undefined;
  /** The latest tool result the injection scanner flagged (CS-7); it gates state-changing calls of the next step. */
  private suspectedInjection: { step: number; tool: string; signals: string[] } | undefined;
  /** Provider recovery bounds; undefined reads LOCAL_LLM_RECOVERY_* at each turn. */
  private recoveryPolicy?: RecoveryPolicy;
  private recoveryClock: RecoveryClock = realRecoveryClock;
  /**
   * Provider windows owed by a restored turn: when each endpoint's provider may be asked again, and the recovery
   * record of the wait (its real submissions, for the status shown while waiting). A step waits out the windows that
   * cover its client; a step on another endpoint leaves the others pending. More than one can be owed (a planner
   * recovery cancelled while the coder's window was pending).
   */
  private resumedProviderWaits: Array<{ eligibleAt: string; endpoint?: string; record?: ProviderRecoveryRecord }> = [];
  /** A resumed start kept the "local-model" placeholder and its record named no model: detect it after the wait. */
  private modelDetectionDeferred = false;
  /** Set while restoreConversation runs: no progress is saved part-way through a restore. */
  private restoringConversation = false;
  /** Detection started by a resume that found no session; the first request waits for it. */
  private pendingModelDetection?: Promise<void>;
  /** Recovery of the inference step in progress, persisted with the durable task state while waiting. */
  private activeProviderRecovery: ProviderRecoveryRecord | null = null;
  /** Set by the operation scheduler: resource condition observations and the yield decision. */
  private providerRecoveryHooks?: Pick<RecoveryHooks<unknown>, "onFailure" | "shouldYield">;
  private steeringDecisions: Promise<void> = Promise.resolve();
  private conflictAborts = new Map<string, AbortController>();
  private readonly delegatedSteerTargets = new Map<number, { child: AutonomousAgent; signal: AbortSignal }>();
  private readonly childSteers: OperatorGuidance[] = [];
  private readonly childSteerSeen = new Set<string>();
  private childSteeringEnabled = false;
  private childInputWaiter?: (answer: OperatorGuidance | null) => void;
  /** Set when a delegate's loop has returned: guidance sent after that could never be delivered, so it is refused. */
  private childRunEnded = false;

  public registerDelegatedSteerTarget(dispatch: number, child: AutonomousAgent, signal: AbortSignal): void {
    child.childSteeringEnabled = Boolean(this.observer?.onChildDetail);
    this.delegatedSteerTargets.set(dispatch, { child, signal });
  }

  public unregisterDelegatedSteerTarget(dispatch: number): void {
    this.delegatedSteerTargets.delete(dispatch);
  }

  public steerDelegatedChild(dispatch: number, id: string, text: string, attachmentContext = ""): "queued" | "deferred" | "rejected" | "duplicate" {
    const target = this.delegatedSteerTargets.get(dispatch);
    if (!target || target.signal.aborted || !text.trim() || text.length > 2000) return "rejected";
    return target.child.queueChildSteering({ id, text, attachmentContext });
  }

  private queueChildSteering(guidance: OperatorGuidance): "queued" | "deferred" | "rejected" | "duplicate" {
    if (!this.runningAsSubagent || this.childRunEnded) return "rejected";
    if (this.childSteerSeen.has(guidance.id)) return "duplicate";
    if (this.childSteerSeen.size >= 1024) return "rejected";
    // An answer to a waiting question is not queued, so the queue limit does not apply to it.
    if (this.childInputWaiter) {
      this.childSteerSeen.add(guidance.id);
      const resolve = this.childInputWaiter;
      this.childInputWaiter = undefined;
      resolve(guidance);
      return "queued";
    }
    if (this.childSteers.length >= 2) return "rejected";
    this.childSteerSeen.add(guidance.id);
    this.childSteers.push(guidance);
    return this.childSteers.length === 1 ? "queued" : "deferred";
  }
  private activeTurn?: {
    controller: AbortController;
    phase: "idle" | "inference" | "provider_wait" | "tool" | "confirmation";
    step: number;
    currentTool?: string;
    cancelRequestedAt?: string;
    /** A terminal result is visible, even if its synchronous observers have not returned. */
    resultPublished?: boolean;
    /** Tool that was executing when the stop request arrived (cannot be force-stopped). */
    toolInFlightAtCancel?: string;
    onConfirm?: ConfirmHandler;
    /** The loop has ended: steering can no longer be applied in this turn (the host starts a follow-up turn). */
    closing?: boolean;
    /** TDD RED boundary: task_completed may record a failing verifier as the phase result. */
    tddRed?: boolean;
  };
  private lastTurnResult?: TurnResult;
  /** VR-3: structured sandbox refusals observed during this process; shown in receipt projections. */
  private sandboxDenialEvents: SandboxDenialEvent[] = [];
  recordSandboxDenialEvent(event: SandboxDenialEvent): void {
    this.sandboxDenialEvents.push(event);
    if (this.sandboxDenialEvents.length > 50) this.sandboxDenialEvents.splice(0, this.sandboxDenialEvents.length - 50);
  }
  getSandboxDenialEvents(): readonly SandboxDenialEvent[] {
    return this.sandboxDenialEvents;
  }
  private completionSummary?: { summary: string; notes?: string };
  private observer?: AgentObserver;
  private toolDispatchSeq = 0;
  private evaluationToolReceipts: EvaluationToolReceipt[] = [];
  /** Egress destinations the operator approved this session (cleared on reset and restore: approvals never persist). */
  private approvedEgressOrigins = new Set<string>();
  /** Verifier commands the operator approved this session (cleared on reset and restore). */
  private approvedVerifiers = new Set<string>();
  private approvalPolicy: ApprovalPolicy = defaultApprovalPolicy;
  private verifiedWorktreeCompletion: boolean = false;
  private worktreeRunTurnAuthorized: boolean = false;
  private worktreeDelegatedTurnInProgress: boolean = false;
  private managedWorktreeWorkspaceSwitch: boolean = false;
  private flightRecorder?: FlightRecorder;
  private approvalSink?: SessionApprovalSink;
  private traceRecorder?: LocalTraceRecorder;
  private traceSessionId?: string;
  private traceContextSessionId?: string;
  private traceDisabled = false;
  private activeTraceSpanId?: string;
  private activeCompactionTrace?: { span: SpanHandle; ended: boolean };
  private worktreeManager: WorktreeManager;
  private activeWorktree?: ActiveWorktree;
  private readonly exitSweep = new OwnedWorktreeExitSweep();
  private exitSweepDone = false;
  private originalWorkspace?: string;
  private inheritedWorktreeScope?: { workspace: string; requireSandbox: true };
  private plannerClient: LocalLlmClient;
  private coderClient: LocalLlmClient;
  private roleClients = new Map<ModelRoutingRole, LocalLlmClient>();
  private activeInferenceRoute?: NonNullable<InferenceContextManifest["roleRoute"]>;
  private cognitiveRoutingEnabled: boolean = false;
  private activeTier: "planner" | "coder" = "planner";
  private tierStats = { plannerTurns: 0, coderTurns: 0 };
  private hybridSearch: HybridSearchEngine;
  private synthesizer: SynthesizerEngine;
  private browser: BrowserDriver;
  private knowledge: KnowledgeGraph;
  public readonly capabilityRegistry: CapabilityRegistry;
  private readonly toolRegistry: ToolRegistry;
  public readonly authorityEngine: AuthorityAdmissionEngine;
  public readonly spine: ExecutionSpine;
  private readonly integrator: IntegratorClient;
  private commandHooks!: HookRegistry;
  private sessionStarted = false;
  private sessionEnding = false;
  private pendingLifecycleHooks: Promise<unknown>[] = [];
  public readonly candidateTracker: CandidateTracker;
  public readonly stateManager: DurableStateManager;
  private primaryWorkspacePathIdentity: WorkspacePath;
  private workspacePathIdentity: WorkspacePath;
  private initialStatePersistenceFailure?: string;
  private activeValidationReceipt?: ValidationReceipt;
  private currentTaskId: string = "task-" + randomUUID().slice(0, 8);
  private sessionDiff: SessionDiffTracker;
  private sessionTurnSeq = 0;
  private settledTurns = 0;
  private pendingTurnMessage?: ChatMessage;
  public getSettledTurns(): number { return this.settledTurns; }
  /** Adopts the count of a saved session, so a resumed conversation continues it. */
  public restoreSettledTurns(session: { settledTurns?: number; contextInventory?: { settledTurns?: number } } | null): void {
    this.settledTurns = Number.isSafeInteger(session?.settledTurns) && session!.settledTurns! >= 0
      ? session!.settledTurns! : session?.contextInventory?.settledTurns ?? 0;
  }
  private settlePendingTurn(): void {
    if (this.pendingTurnMessage) { this.pendingTurnMessage.settledTurn = true; this.settledTurns++; }
  }
  /** The operator's objective and acceptance requirements (core/objective.ts); undefined before the first turn. */
  private objective?: ObjectiveLedger;
  /** Context compactions committed since the conversation started (their originals are in the archive). */
  private compactions = 0;
  /** M1: the session's recovery index, saved with the task state. */
  private workingSet?: WorkingSet;
  /** The index came from an earlier process, so the model is shown it even before a compaction. */
  private workingSetRestored = false;
  private lastRecordedFailureAt?: string;
  private publishedWorkingRevision?: number;
  /** This process wrote the workspace mirror, so the mirror is only a copy of `workingSet`. */
  private workingMirrored = false;
  /** Why the project-memory copy of the working state is out of date. */
  private memoryMirrorProblem?: string;
  /** What the last request carried. */
  /** What the last request carried, with the prefix measurement it was made against. */
  private lastMemoryProjection?: { readonly memory: MemoryProjection; readonly prefix: FrozenMemoryPrefix };
  protected readonly childMemoryUse = new Map<number, MemorySlotUse>();
  /** Mutating tool calls so far (edits, writes, shell commands): a verifier failure is reused only while this is unchanged. */
  private mutationSeq = 0;
  /** Set when a workspace state identity proved too costly this turn; see workspaceStateIdentity. */
  private stateIdentityDisabled = false;
  private stateIdentityUncertainty?: string;
  /** User-selected read-only mode after a sensitive pre-turn checkpoint was declined. */
  private checkpointReadOnlyFallback = false;
  /** Provider capabilities in effect for the main connection (provider_capabilities.ts); undefined until discovered. */
  private capabilities?: ProviderCapabilities;
  private capabilitiesKey = "";
  private capabilitiesCheckedAt = 0;
  private tokenCountingState: "supported" | "unsupported" | "unavailable" | "unknown" = "unknown";
  private tokenCountingDetail?: string;
  private tokenCountingCooldownUntil = 0;
  private lastRequestCount?: RequestCount & { estimate: number; step: number; admitted?: AdmissionReport; workerDiffers?: boolean };
  private inferenceContextManifests: InferenceContextManifest[] = [];
  private inferenceContextSequence = 0;
  /** Stored Prefix epoch rendered into messages[0]: request additions exclude these IDs and reserve their usage. */
  private memoryPrefixEpoch: FrozenMemoryPrefix = { factIds: [], factTargets: [], tokens: 0, bytes: 0 };
  private memoryPrefixDigest = "";
  /** Provenance of the last prompt assembled by buildSystemPrompt, attached to the system message when installed. */
  private memoryPromptProvenance?: MemoryPromptProvenance;
  /** Ordered optional-memory shedding applied on full-request overflow for the current turn. */
  private memoryShedding: { recall: boolean; working: "full" | "compact" | "omit"; prefix: boolean } = { recall: false, working: "full", prefix: false };
  /** Marker/index of the current turn's operator submission so memory targets ignore earlier turns' messages. */
  private memoryTurnStartMarker?: ChatMessage;
  private memoryTurnStartIndex?: number;
  /** Turn boundary offsets mapped onto compacted candidate/committed message arrays that no longer share indices. */
  private memoryTurnBoundaries = new WeakMap<ChatMessage[], number>();
  /** Branch lookup reused across request projections within one turn/admission pass until workspace mutation. */
  private memoryBranchCache?: { workspace: string; mutationSeq: number; branch: string | null };
  /** Verified file-observation paths from structured tool receipts, keyed by call ID (never the notice-wrapped text). */
  private memoryToolObservationPaths = new Map<string, readonly string[]>();
  /** Digest of the memory projection used by the latest request shaping; changes invalidate admission. */
  private lastRequestMemoryDigest = "none";
  /** Exact shaped request bound by counting/admission and reused for dispatch and provider recovery retries. */
  private admittedRequest?: { readonly messages: ChatMessage[]; readonly tools: ToolDefinition[]; readonly memoryDigest: string };
  /** Why capabilities must be re-read before the next request (a capacity rejection or a changed admission), if so. */
  private capabilitiesStale?: string;
  /** Measured/estimated ratio of the last counted request: admission estimates are scaled by it (0.5..4). */
  private estimateScale = 1;
  /** Waits before re-running an unchanged poll or a transient failure (replaceable in tests). */
  public backoffSleep: (ms: number, signal?: AbortSignal) => Promise<void> = (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(done, ms);
      function done() {
        signal?.removeEventListener("abort", done);
        clearTimeout(timer);
        resolve();
      }
      signal?.addEventListener("abort", done, { once: true });
    });
  /** This agent process; verifier results from another process (a resumed session) are never reused. */
  private readonly epoch = `${process.pid}-${randomUUID().slice(0, 8)}`;
  private archivedTotal = 0;
  /** Ids of the compactions committed in this conversation; every saved record names them (see commitCompaction). */
  private committedCompactions: string[] = [];
  /** Where compaction archives the originals it replaces: set by the host (the session archive), else beside the task state. */
  private archiveSink?: (compactionId: string, messages: ChatMessage[], record?: CompactionRecord) => void;
  /** Compaction admission prepared for this step, committed once by admitWithFindings. */
  private pendingCompaction?: { original: ChatMessage[]; beforeTokens: number; afterTokens: number; pressureOnly: boolean };
  /** Provenance of the newest committed compaction, written with every task-state checkpoint. */
  private compactionProvenance?: { recordId: string; predecessorIds: string[]; supersededPlanStateIds: string[]; summaryContent?: string };
  /** Operator /compact requests held until the running turn's next step boundary (or its end). */
  private compactionQueue: Array<{ ids: string[]; llm: boolean; at: string }> = [];
  /** Durable-write failures during the running turn, reported on its result. */
  private turnPersistenceFailures: string[] = [];
  /** Mandatory candidate receipt persistence is part of acceptance, not optional telemetry. */
  private candidateReceiptPersistenceFailure?: string;
  /** A shared objective-budget checkpoint failed; no delegated execution may continue on unpersisted allowance. */
  public objectiveBudgetPersistenceFailure?: string;
  /** Current turn's tool allowance; delegated helpers reserve from this same tracker before each dispatch. */
  public activeToolInvocationBudget?: { tracker: ExecutionTracker; maximum?: number; persist: () => boolean };
  /** Parent-owned durable budget shared with this ephemeral helper for the duration of one delegation. */
  private sharedObjectiveBudget?: { ledger: ObjectiveLedger; persist: () => boolean };
  /** Parent-owned tool admission state shared with every in-turn delegated helper. */
  private sharedToolInvocationBudget?: { tracker: ExecutionTracker; maximum?: number; persist: () => boolean };
  /** A mid-turn progress save failed and no save has succeeded since (the notice is given once). */
  private progressSaveFailing = false;
  private sessionSaveFailing = false;
  /** What a task-state recovery found in the compaction archive, when it was not whole. */
  public recoveryArchiveNotice?: string;
  /** Every original compaction replaced in this conversation (bounded), searchable with read_archive. */
  private archiveForReading: ChatMessage[] = [];
  /** Execution surface: 'repl', 'tui', or 'headless' (REQ-AGT-109a). */
  private surface: string;
  public readonly durable: boolean;
  public readonly role?: AgentRole;
  public readonly unitId?: string;

  constructor(
    config: HarnessConfig,
    depth: number = 0,
    inheritedWorktreeScopeOrOptions?: { workspace: string; requireSandbox: true } | { durable?: boolean; role?: AgentRole; unitId?: string; delegatedToolAllowList?: readonly string[]; delegatedAuthorityGrants?: AuthorityGrant[]; delegatedBudget?: { maxInferenceSteps: number; steps: number }; isolatedSystemPrompt?: string; disableExtensions?: boolean; isolatedReviewer?: boolean },
    options?: { durable?: boolean; role?: AgentRole; unitId?: string; delegatedToolAllowList?: readonly string[]; delegatedAuthorityGrants?: AuthorityGrant[]; delegatedBudget?: { maxInferenceSteps: number; steps: number }; isolatedSystemPrompt?: string; disableExtensions?: boolean; isolatedReviewer?: boolean },
  ) {
    canonicalDurableProvenance.set(this, new WeakMap());
    assertValidContinuationBudget(config.continuation);
    // Programmatic and test callers may omit this CLI-facing setting; retain the documented default.
    if (config.maxSteps === undefined) config = { ...config, maxSteps: 30, continuation: config.continuation ?? DEFAULT_CONTINUATION };
    if (!Number.isSafeInteger(config.maxSteps) || config.maxSteps < 1 || config.maxSteps > MAX_CONTINUATION_STEPS) {
      throw new Error(`Invalid --max-steps value: expected an integer from 1 to ${MAX_CONTINUATION_STEPS}.`);
    }
    this.config = config;
    this.hadDangerousBypass = Boolean(config.dangerouslyBypassApprovalsAndSandbox);
    this.surface = config.surface || "headless";
    this.primaryWorkspacePathIdentity = WorkspacePath.fromSelectedWorkspace(path.resolve(config.workspace || process.cwd()));
    this.workspacePathIdentity = this.primaryWorkspacePathIdentity;
    this.depth = depth;

    let inheritedWorktreeScope: { workspace: string; requireSandbox: true } | undefined;
    let durableOption: boolean | undefined;
    let roleOption: AgentRole | undefined;
    let unitIdOption: string | undefined;
    let delegatedToolsOption: readonly string[] | undefined;
    let delegatedGrantsOption: AuthorityGrant[] | undefined;
    let delegatedBudgetOption: { maxInferenceSteps: number; steps: number } | undefined;
    let isolatedSystemPromptOption: string | undefined;
    let disableExtensionsOption: boolean | undefined;
    let isolatedReviewerOption: boolean | undefined;

    if (inheritedWorktreeScopeOrOptions) {
      if ("workspace" in inheritedWorktreeScopeOrOptions) {
        inheritedWorktreeScope = inheritedWorktreeScopeOrOptions;
        durableOption = options?.durable;
        roleOption = options?.role;
        unitIdOption = options?.unitId;
        delegatedToolsOption = options?.delegatedToolAllowList;
        delegatedGrantsOption = options?.delegatedAuthorityGrants;
        delegatedBudgetOption = options?.delegatedBudget;
        isolatedSystemPromptOption = options?.isolatedSystemPrompt;
        disableExtensionsOption = options?.disableExtensions;
        isolatedReviewerOption = options?.isolatedReviewer;
      } else {
        const opt = inheritedWorktreeScopeOrOptions as { durable?: boolean; role?: AgentRole; unitId?: string; delegatedToolAllowList?: readonly string[]; delegatedAuthorityGrants?: AuthorityGrant[]; delegatedBudget?: { maxInferenceSteps: number; steps: number }; isolatedSystemPrompt?: string; disableExtensions?: boolean; isolatedReviewer?: boolean };
        durableOption = opt.durable;
        roleOption = opt.role;
        unitIdOption = opt.unitId;
        delegatedToolsOption = opt.delegatedToolAllowList;
        delegatedGrantsOption = opt.delegatedAuthorityGrants;
        delegatedBudgetOption = opt.delegatedBudget;
        isolatedSystemPromptOption = opt.isolatedSystemPrompt;
        disableExtensionsOption = opt.disableExtensions;
        isolatedReviewerOption = opt.isolatedReviewer;
      }
    } else if (options) {
      durableOption = options.durable;
      roleOption = options.role;
      unitIdOption = options.unitId;
      delegatedToolsOption = options.delegatedToolAllowList;
      delegatedGrantsOption = options.delegatedAuthorityGrants;
      delegatedBudgetOption = options.delegatedBudget;
      isolatedSystemPromptOption = options.isolatedSystemPrompt;
      disableExtensionsOption = options.disableExtensions;
      isolatedReviewerOption = options.isolatedReviewer;
    }
    this.durable = durableOption !== undefined ? durableOption : depth === 0;
    this.role = roleOption ?? config.role;
    this.unitId = unitIdOption;
    this.delegatedToolAllowList = delegatedToolsOption ? new Set(delegatedToolsOption) : undefined;
    this.delegatedAuthorityGrants = delegatedGrantsOption ? [...delegatedGrantsOption] : undefined;
    this.delegatedBudget = delegatedBudgetOption;
    this.isolatedSystemPrompt = isolatedSystemPromptOption;
    this.isolatedReviewer = Boolean(isolatedReviewerOption);
    this.disableExtensions = Boolean(disableExtensionsOption || this.isolatedReviewer);

    if ((this.role && isReadOnlyRole(this.role)) || this.isolatedReviewer) {
      this.config = { ...this.config, readOnly: true, approvalMode: "read-only", fullAccess: false };
      config = this.config;
    }
    this.configuredFullAccess = Boolean(this.config.fullAccess);
    const initialReadOnly = this.isReadOnly();

    this.inheritedWorktreeScope = inheritedWorktreeScope;
    if (inheritedWorktreeScope && path.resolve(config.workspace) !== path.resolve(inheritedWorktreeScope.workspace)) {
      throw new Error("Subagent workspace does not match its inherited worktree authority.");
    }
    const ws = config.workspace || process.cwd();
    for (const role of Object.keys(config.roleRoutes ?? {}) as ModelRoutingRole[]) {
      const client = createRoleClient(config, role);
      if (client) this.roleClients.set(role, client);
    }
    const agentRoute: Partial<Record<NonNullable<HarnessConfig["role"]>, ModelRoutingRole>> = {
      researcher: "search", architect: "planning", implementer: "coding", tester: "coding", reviewer: "goal_review",
    };
    const selectedRole = config.role ? agentRoute[config.role] : undefined;
    this.client = (selectedRole ? this.roleClients.get(selectedRole) : undefined) ?? new LocalLlmClient(config);
    const hasCognitiveRole = !config.role && Boolean(config.plannerModel || config.coderModel || this.roleClients.has("planning") || this.roleClients.has("coding"));
    if (hasCognitiveRole) {
      this.cognitiveRoutingEnabled = true;
      // Role binding: a role's own provider, else its own (legacy) endpoint, else the main connection's provider.
      const plannerConfig: HarnessConfig = {
        ...config,
        provider: config.plannerProvider ?? (config.plannerEndpoint ? undefined : config.provider),
        model: config.plannerModel || config.model,
        endpoint: config.plannerEndpoint || config.endpoint,
        apiKey: config.plannerApiKey || config.apiKey,
        credentialOrigin: config.plannerApiKey ? credentialOriginOf(config.plannerEndpoint || config.endpoint) : config.credentialOrigin ?? credentialOriginOf(config.endpoint),
        taskClass: config.plannerTaskClass ?? config.taskClass,
        ...serverSettingsFor(config, config.plannerEndpoint || config.endpoint),
      };
      const coderConfig: HarnessConfig = {
        ...config,
        provider: config.coderProvider ?? (config.coderEndpoint ? undefined : config.provider),
        model: config.coderModel || config.model,
        endpoint: config.coderEndpoint || config.endpoint,
        apiKey: config.coderApiKey || config.apiKey,
        credentialOrigin: config.coderApiKey ? credentialOriginOf(config.coderEndpoint || config.endpoint) : config.credentialOrigin ?? credentialOriginOf(config.endpoint),
        ...serverSettingsFor(config, config.coderEndpoint || config.endpoint),
      };
      this.plannerClient = this.roleClients.get("planning") ?? (config.plannerModel ? new LocalLlmClient(plannerConfig, { role: "planner" }) : this.client);
      this.coderClient = this.roleClients.get("coding") ?? (config.coderModel ? new LocalLlmClient(coderConfig, { role: "coder" }) : this.client);
    } else {
      this.plannerClient = this.client;
      this.coderClient = this.client;
    }
    this.hybridSearch = new HybridSearchEngine(ws, this.client);
    this.gateEmbeddings();

    this.synthesizer = new SynthesizerEngine(ws, (command) => this.bridge.executeTool("run_command", { command, timeout_secs: verifierTimeoutSecs(config.verifierTimeoutSecs) }));
    this.browser = new BrowserDriver(ws);
    this.knowledge = new KnowledgeGraph(ws, { readOnly: initialReadOnly });
    this.bridge = new RustCoreBridge(
      ws,
      config.shell,
      config.coreBinaryPath,
      config.dryRun,
      initialReadOnly,
      inheritedWorktreeScope ? (config.sandbox || "auto") : config.sandbox,
      Boolean(inheritedWorktreeScope?.requireSandbox),
    );
    this.bridge.setVerifierTimeoutSecs(config.verifierTimeoutSecs);
    this.bridge.setAuthoritativeVerifierCommand(config.authoritativeVerifierCommand);
    this.securityManager = new SecurityManager(ws);
    this.ui = new TerminalUI(this.surface);
    this.skillManager = new SkillManager(ws, { readOnly: initialReadOnly });
    this.mcpManager = new McpClientManager(ws, { readOnly: initialReadOnly });
    this.pluginManager = new PluginManager(ws, { readOnly: initialReadOnly });
    this.extensionPosture = { workspace: ws, readOnly: initialReadOnly };
    this.worktreeManager = new WorktreeManager(ws);
    this.sessionDiff = new SessionDiffTracker(ws, this.currentTaskId);
    this.sessionTurnSeq = this.sessionDiff.getTurnCount();
    if (config.recordFlight) {
      this.flightRecorder = new FlightRecorder(ws);
      this.pluginManager.setFlightRecorder(this.flightRecorder);
    }
    this.candidateTracker = new CandidateTracker();
    this.toolRegistry = createToolRegistry();
    this.capabilityRegistry = this.toolRegistry.capabilities();
    this.authorityEngine = new AuthorityAdmissionEngine({
      readOnly: initialReadOnly,
      fullAccess: Boolean(config.fullAccess) && !initialReadOnly,
      grants: this.delegatedAuthorityGrants,
      workspace: ws,
      registry: this.capabilityRegistry,
    });
    this.spine = new ExecutionSpine({
      registry: this.capabilityRegistry,
      tools: this.toolRegistry,
      hooks: {
        authorityAdmission: this.authorityEngine.createAdmissionHook(),
        resourceConfinement: this.authorityEngine.createConfinementHook(),
        egressQuarantine: async (request, context) => {
          const boundary = InformationFlowBoundary.getGlobalInstance();
          const toolName = request.toolName;
          const args = request.args || {};
          const effectiveTaskId = request.taskId || this.currentTaskId;
          const capability = this.capabilityRegistry.getByToolName(toolName);
          const isMcp = this.mcpManager.isMcpTool(toolName);
          const isCustomPlugin = this.pluginManager.isCustomTool(toolName);
          const mcpServer = isMcp ? this.mcpManager.getToolServer(toolName) : undefined;
          const isEgressCapability = capability?.effect === "egress" || Boolean(mcpServer?.url);

          // 0. CS-8 Egress Inspector runs uniformly across ALL egress-capable tools (web, browser_*, remote MCP, run_command)
          // before any external effect occurs, failing closed on inspector error (F-05).
          if (isEgressCapability || sendsExternally(toolName)) {
            const sec = this.bridge.getSecurityManager();
            const destinationUrl = mcpServer?.url
              || ((toolName === "fetch_web" || toolName === "browser_navigate") && typeof args.url === "string" ? args.url : undefined);
            const verdict = inspectOutbound(toolName, args, {
              workspace: this.config.workspace,
              policy: sec.getPolicy().egressInspector,
              forceExternal: isEgressCapability,
              destinationUrl,
            });
            if (context.metadata?.verificationAuthority && typeof context.metadata.verificationAuthority === "object") {
              context.metadata.verificationAuthority.egressInspected = true;
            }
            if (verdict.findings.length || !verdict.allowed) {
              sec.recordEgressDecision({
                tool: toolName,
                hosts: verdict.hosts,
                findings: verdict.findings.map((f) => f.name),
                decision: verdict.allowed ? "recorded" : "blocked",
              });
              if (!verdict.allowed) {
                return {
                  allowed: false,
                  reason: verdict.reason || `EGRESS_SECRET_BLOCKED: outbound call '${toolName}' blocked by CS-8 egress inspector.`,
                  denialReason: EGRESS_SECRET_BLOCKED,
                };
              }
            }
          }

          // 1. ALL egress tools (fetch_web, search_web, browser_*, remote MCP) must NEVER rehydrate secrets (F-06 / Decision #4)
          if (isEgressCapability) {
            const destUrl = mcpServer?.url
              || ((toolName === "fetch_web" || toolName === "browser_navigate") && typeof args.url === "string"
                ? args.url
                : "EXTERNAL_PUBLIC");
            const egressResult = boundary.evaluateEgress(args, destUrl, {
              taskId: effectiveTaskId,
              sourceBoundary: "HOST_LOCAL",
            });
            if (!egressResult.allowed) {
              return {
                allowed: false,
                reason: egressResult.reason || `Egress via '${toolName}' blocked by InformationFlowBoundary [FAIL-003]`,
              };
            }
            return {
              allowed: true,
              quarantined: egressResult.quarantinedCount > 0,
              sanitizedArgs: egressResult.sanitizedPayload || args,
            };
          }

          // 2. Untrusted/extension tools (local stdio MCP servers, custom plugin tools) do NOT receive
          // automatically rehydrated vault secrets unless explicitly authorized (Decision #4 / F-06).
          if (isMcp || isCustomPlugin || capability?.category === "extension") {
            return {
              allowed: true,
              quarantined: false,
              sanitizedArgs: args,
            };
          }

          // 3. For authorized local built-in execution sinks (HOST_LOCAL):
          // Rehydrate tokens for local execution (REHYD-001..005, DISC-004)
          // Invariant: Possession != Authority (REHYD-003). Local sinks are authorized within owning taskId.
          const rehydratedResult = boundary.rehydrate(args, {
            taskId: effectiveTaskId,
            isAuthorizedSink: true,
          });

          return {
            allowed: true,
            quarantined: false,
            sanitizedArgs: rehydratedResult.rehydrated,
          };
        },
        candidateMutation: async (event, context) => {
          const capability = this.capabilityRegistry.getByToolName(event.toolName);
          // Internal bookkeeping tools that explicitly declare no workspace effect must not create a durable
          // verification obligation. In particular, an interrupted update_plan turn must remain resumable as read-only.
          if (capability?.changesWorkspace === false) return;
          // Orchestration tools record task state, not workspace content: they neither make a verifier result stale
          // nor demote a verified requirement.
          if (capability?.category !== "orchestration") {
            this.mutationSeq++;
            if (this.objective) {
              invalidateVerified(this.objective, `${event.toolName} changed the workspace after the verifier run`);
              if (!FILE_EDIT_TOOLS.has(event.toolName)) {
                invalidateValidationChecks(this.objective, `${event.toolName} changed the workspace after validation`);
                invalidateContextEvidence(this.objective, `${event.toolName} changed the workspace after context retrieval`);
              }
            }
          }
          this.setUnverifiedChanges(true);
          this.verificationEvidence = undefined;
          this.turnMutations++;
          if (FILE_EDIT_TOOLS.has(event.toolName)) this.turnFileWrites++;
          await this.candidateTracker.createMutationHook()(event, context);
        },
      },
    });
    // HK-1: command hooks, on the two spine stages that can only refuse (pre-tool) or observe (post-tool). The spine
    // is reached after the dispatcher's gates approved a call, and its authority stage still runs after the hooks.
    const commandHooks = new HookRegistry({
      workspace: () => this.config.workspace,
      readOnly: () => this.isReadOnly(),
      permissionMode: () => this.getApprovalMode(),
      sessionId: () => this.currentTaskId,
      notify: (text) => {
        if (this.depth !== 0) return;
        if (this.observer?.onNotice) this.observer.onNotice(text);
        else console.warn(pc.yellow(text));
      },
      record: (step, callId, tool, run) => this.flightRecorder?.recordHookRun(step, callId, tool, run),
      redact: (value) => InformationFlowBoundary.getGlobalInstance().redactForTelemetry(value),
      policy: () => this.bridge.getSecurityManager().getEffectivePolicy(),
    });
    this.commandHooks = commandHooks;
    this.integrator = new IntegratorClient({
      kind: depth ? "subagent" : "agent",
      workspace: () => this.config.workspace,
      mode: () => this.getApprovalMode(),
      notify: text => this.observer?.onNotice ? this.observer.onNotice(text) : console.warn(pc.yellow(text)),
    });
    this.spine.setHook("contextAdmission", createContextAdmission({ hooks: commandHooks, integrator: this.integrator }));
    this.spine.setHook("evidenceEmission", createEvidenceEmission({ emit: commandHooks.postToolEmission, integrator: this.integrator }));
    if (depth === 0 || this.role === "implementer" || this.role === "tester") {
      this.toolRegistry.register({ spec: REQUIREMENTS_CAPABILITY, binding: { kind: "native" }, offer: "requirements" });
      this.toolRegistry.register({ spec: READ_OBJECTIVE_CAPABILITY, binding: { kind: "native" }, offer: "objective" });
    }
    this.toolRegistry.register({ spec: READ_FINDINGS_CAPABILITY, binding: { kind: "native" }, offer: "always" });
    this.toolRegistry.register({ spec: READ_ARCHIVE_CAPABILITY, binding: { kind: "native" }, offer: "always" });
    if (this.maskPolicy.mode !== "off") this.toolRegistry.register({ spec: READ_TOOL_OUTPUT_CAPABILITY, binding: { kind: "native" }, offer: "mask" });
    this.toolRegistry.register({ spec: ENABLE_TOOLS_CAPABILITY, binding: { kind: "native" }, offer: "until-all-groups" });
    this.setupSpineHandlers();
    this.loadCommandRules();
    this.stateManager = new DurableStateManager({ workspacePaths: [this.primaryWorkspacePathIdentity] });
    if (typeof (this.client as any)?.setTaskId === "function") this.client.setTaskId(this.currentTaskId);
    if (typeof (this.plannerClient as any)?.setTaskId === "function") this.plannerClient.setTaskId(this.currentTaskId);
    if (typeof (this.coderClient as any)?.setTaskId === "function") this.coderClient.setTaskId(this.currentTaskId);
    if (this.durable) {
      this.initTaskState();
    }
    try {
      this.resetConversation();
    } catch (error) {
      // Constructor failures (for example RULES_CONTEXT_LIMIT while building the system prompt) must release the
      // native bridge and extension clients before propagating.
      this.integrator.close();
      this.pluginManager.shutdown();
      this.bridge.shutdown();
      this.skillManager.stopWatcher();
      this.mcpManager.shutdownAll();
      throw error;
    }
  }

  /** The current in-memory verifier baseline, if one is captured. */
  public getChangeBaseline(): ChangeBaseline | undefined {
    return this.changeBaseline ?? undefined;
  }

  /** Dispatches a declared lifecycle event through the same trusted hook registry as tool calls. */
  public dispatchLifecycleEvent(
    event: Exclude<HookEvent, "pre-tool" | "post-tool">,
    toolName: string,
    args: Record<string, unknown>,
    response?: { success: boolean; output: string; error: string | null },
    invocationId?: string,
  ): Promise<{ admitted: boolean; reason?: string; denialReason?: string; runs: import("./core/hooks.js").HookRunSummary[] }> {
    return this.commandHooks.runEvent(event, toolName, args, response, invocationId);
  }

  /**
   * Validate the exact verifier definition created by TDD RED for use by GREEN. RED may only add tests: every
   * pre-RED test must still be present and byte-identical, and every verifier-definition entry must be unchanged
   * except for reported RED tests (and absent-path markers they legitimately clear). The pre-change independent
   * evidence baseline itself is never rebased onto model-authored tests.
   */
  public validateTddRedVerifierBaseline(
    redTests: readonly string[],
  ): { ok: true } | { ok: false; reason: string } {
    const baseline = this.changeBaseline;
    const command = this.config.authoritativeVerifierCommand?.trim() || discoverVerifier(this.config.workspace)?.command;
    if (!command) return { ok: false, reason: "no verifier command is configured or discoverable" };
    if (!baseline) return { ok: false, reason: "no verifier baseline was captured before RED" };
    if (baseline.command !== command) {
      return { ok: false, reason: "the verifier command changed during RED" };
    }
    if (!baseline.tests) {
      return { ok: false, reason: "the verifier baseline captured before RED was incomplete" };
    }
    const workspace = this.config.workspace;
    const rel = (file: string) => path.relative(path.resolve(workspace), path.resolve(workspace, file)).replace(/\\/g, "/");
    const reported = new Set(redTests.map(rel));
    if (reported.size === 0) return { ok: false, reason: "RED reported no test files" };
    const currentTests = snapshotTests(workspace);
    if (!currentTests) return { ok: false, reason: "the current test set could not be captured completely" };
    const priorRedTests = baseline.tddRedTests ?? new Map<string, string>();
    const allowedRedTests = new Set([...priorRedTests.keys(), ...reported]);
    for (const [file, content] of baseline.tests) {
      const after = currentTests.get(file);
      if (after === undefined) return { ok: false, reason: `RED removed test ${file}` };
      // RED may add tests; changing or weakening one of the operator's existing tests re-anchors the oracle, and the
      // model controls which paths are "reported", so an edit cannot be self-authorizing.
      if (after !== content) return { ok: false, reason: `RED modified the existing test ${file}` };
    }
    for (const file of currentTests.keys()) {
      if (!baseline.tests.has(file) && !allowedRedTests.has(file)) {
        return { ok: false, reason: `RED added ${file}, which is not one of its reported tests` };
      }
    }
    for (const [file, content] of priorRedTests) {
      if (currentTests.get(file) !== content) {
        return { ok: false, reason: `RED changed previously accepted model-authored test ${file}` };
      }
    }
    for (const file of reported) {
      if (!currentTests.has(file)) return { ok: false, reason: `the reported RED test ${file} is not present` };
    }
    const currentVerifier = snapshotVerifierDefinition(workspace, command, this.config.trustedDeliverableFiles ?? []);
    if (!currentVerifier) return { ok: false, reason: "the current verifier definition could not be captured" };
    if (!baseline.verifier) {
      // Only a repository with no test file at all can legitimately have no pre-RED definition snapshot (the verifier
      // referenced a file that did not exist). With tests present, a null snapshot means the definition could not be
      // captured, so a RED-created one must not become the trusted oracle.
      if (baseline.tests.size > 0) {
        return { ok: false, reason: "no verifier definition was captured before RED" };
      }
      // With nothing captured there is no pre-RED oracle to bind. Only a test-set runner can establish one, and only
      // the reported tests and operator-declared deliverables may appear in it: a manifest- or config-authored
      // verifier must exist before RED, and the RED turn cannot be the author of the oracle.
      const stripped = command.replace(/^(?:\s*(?:env(?:\s+-[A-Za-z]+(?:\s+[^\s-][^\s]*)?)*|[A-Za-z_][A-Za-z0-9_]*=[^\s]*)\s+)+/, "");
      if (!/^(?:node|tsx)\s+--test\b|^(?:bun|deno)\s+test\b/.test(stripped)) {
        return {
          ok: false,
          reason: "no verifier definition was captured before RED and the command is not a test-set runner",
        };
      }
      const trusted = new Set((baseline.trustedDeliverables ?? []).map(rel));
      for (const key of currentVerifier.keys()) {
        if (key.startsWith("\0") || allowedRedTests.has(key) || trusted.has(key)) continue;
        return {
          ok: false,
          reason: `${key} would enter the trusted verifier definition but is neither a reported test nor a declared deliverable`,
        };
      }
    }
    const preVerifier = baseline.verifier;
    if (preVerifier) {
      for (const key of new Set([...preVerifier.keys(), ...currentVerifier.keys()])) {
        if (key.startsWith("\0test-file-set:")) continue;
        const before = preVerifier.get(key);
        const after = currentVerifier.get(key);
        if (before === after) continue;
        if (key.startsWith("\0must-remain-absent:") && allowedRedTests.has(rel(key.slice("\0must-remain-absent:".length)))) continue;
        if (!key.startsWith("\0") && allowedRedTests.has(key)) continue;
        return {
          ok: false,
          reason: key.startsWith("\0")
            ? `RED changed the verifier's ${key.slice(1).split(":")[0]} definition`
            : `RED changed ${key}, which the verifier depends on`,
        };
      }
    }
    const tddRedTests = new Map(priorRedTests);
    for (const file of reported) {
      tddRedTests.set(file, currentTests.get(file)!);
    }
    this.changeBaseline = {
      ...baseline,
      tddRedVerifier: currentVerifier,
      tddRedTests,
    };
    if (this.durable) {
      try {
        this.checkpointDurableState("TDD RED baseline rebased");
      } catch (err: any) {
        this.reportPersistenceFailure("tdd_baseline", err);
      }
    }
    return { ok: true };
  }

  public getStateManager(): DurableStateManager {
    return this.stateManager;
  }

  public getTaskId(): string {
    return this.currentTaskId;
  }

  /** The active or restored operation whose durable result is unknown/missing, if any. */
  public getCurrentOperation(): InFlightOperationRecord | null {
    return this.unresolvedOperation ?? null;
  }

  public getUnresolvedOperation(): InFlightOperationRecord | null {
    return this.unresolvedOperation ?? null;
  }

  public getUnresolvedOperations(): InFlightOperationRecord[] {
    return this.unresolvedOperations.map((operation) => ({ ...operation }));
  }

  public getDecisionHistory(): OperationDecisionHistoryRecord[] {
    return this.decisionHistory.map((entry) => ({ ...entry }));
  }

  public setUnresolvedOperation(operation: InFlightOperationRecord | null): void {
    if (!operation || !isUnresolvedOperation(operation)) {
      this.unresolvedOperation = null;
      this.unresolvedOperations = [];
      this.interruptedCall = undefined;
      return;
    }
    this.unresolvedOperation = { ...operation };
    this.unresolvedOperations = [{ ...operation }];
    this.interruptedCall = {
      toolName: typeof operation.toolName === "string" && operation.toolName ? operation.toolName : "*",
      ...(typeof operation.argsHash === "string" && /^[0-9a-f]{64}$/i.test(operation.argsHash) ? { argsHash: operation.argsHash } : {}),
    };
  }

  public syncDecisionHistory(decisionHistory: readonly OperationDecisionHistoryRecord[] | undefined): void {
    if (!Array.isArray(decisionHistory)) return;
    const merged = new Map<string, OperationDecisionHistoryRecord>();
    for (const entry of [...this.decisionHistory, ...decisionHistory]) {
      if (entry && typeof entry.decisionId === "string" && entry.decisionId) merged.set(entry.decisionId, { ...entry });
    }
    this.decisionHistory = [...merged.values()];
  }

  private restoreUnresolvedOperation(
    current: InFlightOperationRecord | null | undefined,
    operations: readonly InFlightOperationRecord[] | undefined,
    decisionHistory: readonly OperationDecisionHistoryRecord[] | undefined,
  ): void {
    this.syncDecisionHistory(decisionHistory);
    const listed = (operations ?? []).filter(isUnresolvedOperation).map((operation) => ({ ...operation }));
    const primary = isUnresolvedOperation(current)
      ? { ...current }
      : listed.at(-1);
    this.unresolvedOperation = primary ?? null;
    this.unresolvedOperations = listed.length ? listed : primary ? [{ ...primary }] : [];
    this.interruptedCall = primary
      ? {
          toolName: typeof primary.toolName === "string" && primary.toolName ? primary.toolName : "*",
          ...(typeof primary.argsHash === "string" && /^[0-9a-f]{64}$/i.test(primary.argsHash) ? { argsHash: primary.argsHash } : {}),
        }
      : undefined;
  }

  public setApprovalPolicy(policy: ApprovalPolicy): void {
    this.approvalPolicy = policy;
  }

  public getApprovalPolicy(): ApprovalPolicy {
    return this.approvalPolicy;
  }

  public clearApprovedEgressOrigins(): void {
    this.approvedEgressOrigins.clear();
  }

  public clearApprovedVerifiers(): void {
    this.approvedVerifiers.clear();
  }

  public setApprovalMode(mode: ApprovalMode): boolean {
    if (this.config.dangerouslyBypassApprovalsAndSandbox && mode === "review") {
      const notice = "Review mode requires restarting without dangerous bypass.";
      if (this.observer?.onNotice) this.observer.onNotice(`[nexus] ${notice}`);
      else console.warn(`[nexus] ${notice}`);
      return false;
    }
    if (this.isolatedReviewer && mode !== "read-only") {
      return false;
    }
    const previousReadOnly = this.isReadOnly();
    // GV-1: a mode that managed policy disables is not entered at runtime (`/mode auto`, an "always" answer). The mode
    // stays as it is and the operator is told which policy decided; the call being approved is not affected.
    const clamp = clampRuntimeApprovalMode(this.bridge?.getSecurityManager().getEffectivePolicy() ?? managedPolicy(), this.config.approvalMode ?? "review", mode, "A request for approval mode 'auto'");
    if (clamp.notice) {
      if (this.observer?.onNotice) this.observer.onNotice(`[nexus] ${clamp.notice}`);
      else console.warn(`[nexus] ${clamp.notice}`);
      return false;
    }
    // Read-only selected at runtime is a mode choice, not an explicit launch invariant: record that so a later
    // /mode auto or /mode review can deliberately leave it, exactly like --mode read-only.
    if (mode === "read-only" && !this.config.readOnly && !this.config.readOnlyModeSelected) {
      this.config.readOnlyModeSelected = true;
    }
    // config.readOnly is the configured (launch or deliberate mode) posture. The checkpoint fallback is transient
    // and must never leak into it, or releasing the fallback could never restore the operator's mode.
    const configuredReadOnly = this.modeReadOnly(mode);
    this.config.approvalMode = mode;
    this.config.readOnly = configuredReadOnly;
    this.config.fullAccess = mode === "auto" ? this.configuredFullAccess : false;
    this.applyReadOnlyAuthority(this.checkpointReadOnlyFallback || configuredReadOnly);
    this.refreshSystemPromptAfterAuthorityChange(previousReadOnly);
    this.clearApprovedEgressOrigins();
    this.clearApprovedVerifiers();
    return true;
  }

  /** Read-only configured by an explicit launch or by a deliberate mode choice (not the transient fallback). */
  private modeReadOnly(mode: ApprovalMode): boolean {
    return Boolean((this.config.readOnly && !this.config.readOnlyModeSelected) || mode === "read-only");
  }

  /** Effective read-only authority for a permission mode, including the transient checkpoint fallback. */
  private readOnlyForMode(mode: ApprovalMode): boolean {
    return Boolean(this.checkpointReadOnlyFallback || this.modeReadOnly(mode));
  }

  private applyReadOnlyAuthority(readOnly: boolean): void {
    this.bridge?.setReadOnly(readOnly);
    this.authorityEngine.setReadOnly(readOnly);
    this.authorityEngine.setFullAccess(Boolean(this.config.fullAccess) && !readOnly);
    this.applyExtensionReadOnly(readOnly);
  }

  /** Keep workspace-scoped extension managers on the same effective posture as the bridge and authority. */
  private applyExtensionReadOnly(readOnly: boolean): void {
    // A permission-mode change that does not alter the effective posture (review <-> auto) must not tear down
    // connected MCP servers, loaded plugins or the current turn's extensibility state.
    const workspace = this.config.workspace;
    if (this.extensionPosture?.workspace === workspace && this.extensionPosture.readOnly === readOnly) return;
    if (this.knowledge) this.knowledge.setWorkspace(workspace, { readOnly });
    if (this.skillManager) this.skillManager.setWorkspace(workspace, { readOnly });
    if (this.mcpManager) {
      this.mcpManager.shutdownAll();
      this.mcpManager = new McpClientManager(workspace, { readOnly });
    }
    if (this.pluginManager) {
      this.pluginManager.shutdown();
      this.pluginManager = new PluginManager(workspace, { readOnly });
      if (this.flightRecorder) this.pluginManager.setFlightRecorder(this.flightRecorder);
    }
    this.resetExtensibilityAttempt();
    this.extensionPosture = { workspace, readOnly };
  }

  public getApprovalMode(): ApprovalMode {
    // An explicit --read-only launch is an operator invariant: a later mode change (the /mode slash command,
    // setApprovalMode) must not lower it. The checkpoint fallback is the same class of restriction.
    if (this.readOnlyForMode(this.config.approvalMode ?? "review")) return "read-only";
    if (this.config.approvalMode) return this.config.approvalMode;
    if (this.config.fullAccess) return "auto";
    // Workspace trust controls project instructions and integrations; permission settings alone select approval posture.
    return "review";
  }

  /** Restrict this session to read-only authority when its workspace cannot be safely checkpointed. */
  public setCheckpointReadOnlyFallback(enabled: boolean): void {
    const previousReadOnly = this.isReadOnly();
    this.checkpointReadOnlyFallback = enabled;
    this.applyReadOnlyAuthority(this.readOnlyForMode(this.config.approvalMode ?? "review"));
    this.refreshSystemPromptAfterAuthorityChange(previousReadOnly);
    if (enabled) {
      this.clearApprovedEgressOrigins();
      this.clearApprovedVerifiers();
    }
  }

  /** Effective read-only changes alter memory trust; rebuild the stored prompt so no project prefix survives. */
  private refreshSystemPromptAfterAuthorityChange(previousReadOnly: boolean): void {
    if (this.isReadOnly() === previousReadOnly) return;
    const first = this.messages?.[0];
    if (!first || first.role !== "system" || typeof first.content !== "string" || this.isolatedSystemPrompt !== undefined) return;
    const content = this.buildSystemPrompt();
    this.installSystemPromptContent(first, content);
  }

  public isReadOnly(): boolean {
    // An explicit launch is authoritative; a mode-selected read-only posture is enforced until the operator
    // deliberately changes the mode, and the checkpoint fallback is authoritative for the current turn.
    return this.readOnlyForMode(this.config.approvalMode ?? "review");
  }

  /** What a record of this conversation says about a bypass. `earlier` is the task's record so far. */
  public bypassMarker(earlier?: { sandbox_mode?: string }): { sandbox_mode?: "dangerously_bypassed"; approvals_bypassed?: true } {
    if (!this.bypassHistoryKnown && earlier?.sandbox_mode === "dangerously_bypassed") this.hadDangerousBypass = true;
    return this.hadDangerousBypass || this.config.dangerouslyBypassApprovalsAndSandbox ? { sandbox_mode: "dangerously_bypassed", approvals_bypassed: true } : {};
  }

  private initTaskState(): void {
    if (!this.durable || !this.stateManager) return;
    try {
      this.stateManager.saveTaskState({
        schemaVersion: 1,
        taskId: this.currentTaskId,
        sessionId: this.currentTaskId,
        id: this.currentTaskId,
        title: "Task " + this.currentTaskId,
        workspacePath: this.workspacePathIdentity.value,
        workspace: this.workspacePathIdentity.value,
        model: this.config.model,
        ...this.bypassMarker(),
        endpoint: persistableEndpoint(this.config.endpoint),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: "in_progress",
        activePlan: this.activePlan,
        milestones: [],
        validationReceipts: this.activeValidationReceipt ? [this.activeValidationReceipt] : [],
        messages: this.messages,
        currentOperation: null,
        unverifiedChangesPending: this.hasPendingModifications,
      });
    } catch (err: any) {
      this.reportPersistenceFailure("init", err);
    }
  }

  /** The session the host saves this conversation under; a headless task is its own session. */
  private workingSessionId(): string {
    return this.approvalSink?.sessionId ?? this.currentTaskId;
  }

  /** Rebuilds the session's recovery index from what the agent already tracks; it adds no authority of its own. */
  private refreshWorkingSet(): WorkingSet {
    const evidence = this.verificationEvidence;
    const failed = evidence && (evidence.status === "FAILED" || evidence.status === "TIMED_OUT") ? evidence : undefined;
    const failedCheck = failed?.ruleChecks?.checks.find((check) => check.status !== "PASSED")?.command ?? failed?.command ?? "verifier";
    const failure = failed ? `${failedCheck} ${failed.status === "TIMED_OUT" ? "timed out" : "failed"}` : undefined;
    const blockers: WorkingBlocker[] = [
      ...this.unresolvedOperations.map((operation) => ({ kind: "interrupted_effect" as const, detail: `${operation.toolName} has no recorded result` })),
      ...(this.workingSet?.blockers.filter((item) => item.kind === "stale_proof" && evidence?.status !== "PASSED") ?? []),
      ...(failure ? [{ kind: "failed_check" as const, detail: failure }] : []),
    ];
    const next = this.activePlan.find((phase) => phase.status === "in_progress") ?? this.activePlan.find((phase) => phase.status === "pending");
    const tracker = this.getSessionDiffTracker();
    const set = advanceWorkingSet(this.workingSet, {
      sessionId: this.workingSessionId(),
      branch: this.memoryBranchCache?.branch ?? this.workingSet?.branch ?? null,
      stage: this.config.rulesStage ?? "dev",
      outstandingRequirementIds: (this.objective?.requirements ?? []).filter((requirement) => requirement.status !== "verified").map((requirement) => requirement.id),
      changedPaths: tracker.getTrackedPaths().map((file) => ({ file, at: tracker.getRecord(file)?.operations.at(-1)?.timestamp ?? "" })).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).map((item) => item.file),
      invariants: evidence?.status === "PASSED" && evidence.command && evidence.candidateId ? [{ id: invariantId(evidence.command), candidateId: evidence.candidateId }] : [],
      blockers,
      nextAction: next?.name ?? null,
      ...(failure && failed!.at !== this.lastRecordedFailureAt ? { newFailure: failure } : {}),
    });
    this.lastRecordedFailureAt = failed?.at;
    this.workingSet = set;
    return set;
  }

  /** Refreshes the project-memory files derived from the saved working set. They are a convenience: a failure is reported, not fatal. */
  private publishWorkingMemory(turn?: TurnResult): void {
    if (!this.workingSet || this.depth > 0 || this.isolatedReviewer || this.config.dryRun || this.isReadOnly()) return;
    if (!turn && this.publishedWorkingRevision === this.workingSet.revision || !isWorkspaceTrusted(this.config.workspace)) return;
    this.publishedWorkingRevision = this.workingSet.revision;
    const mirror = publishWorkingMemory({
      workspace: this.config.workspace, homeDir: operatorConfigHome(), set: turn ? { ...this.workingSet, branch: this.memoryBranchContext() ?? null } : this.workingSet, goal: this.objective?.objective,
      ...(turn ? { settled: { outcome: turn.outcome, now: new Date() } } : {}),
    });
    this.memoryMirrorProblem = mirror.problem;
    this.workingMirrored ||= mirror.written;
  }

  public getInitialStatePersistenceFailure(): string | undefined {
    return this.initialStatePersistenceFailure;
  }

  public checkpointDurableState(notes?: string, turn?: TurnResult): DurableTaskState {
    const state: DurableTaskState = {
      schemaVersion: 1,
      taskId: this.currentTaskId,
      sessionId: this.currentTaskId,
      id: this.currentTaskId,
      title: "Task " + this.currentTaskId,
      // A speculative worktree is not the task's identity: the durable record stays bound to the primary
      // checkout so `--resume`, `listTasks` and retention still find it from the repository root. The
      // worktreeBinding below names the active checkout.
      workspacePath: this.activeWorktree ? this.primaryWorkspacePathIdentity.value : this.workspacePathIdentity.value,
      workspace: this.activeWorktree ? this.primaryWorkspacePathIdentity.value : this.workspacePathIdentity.value,
      model: this.config.model,
      ...this.bypassMarker(),
      endpoint: persistableEndpoint(this.config.endpoint),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: turn ? lifecycleStatusForTurn(turn) : this.verifiedWorktreeCompletion ? "completed" : "in_progress",
      lastTurn: turn ?? this.lastTurnResult ?? null,
      activePlan: this.activePlan,
      milestones: [],
      worktreeBinding: this.activeWorktree
        ? {
            taskId: this.activeWorktree.taskId,
            worktreePath: this.activeWorktree.worktreePath,
            branch: this.activeWorktree.branch,
            createdAt: new Date().toISOString(),
            kind: this.activeWorktree.kind ?? "task",
            bindingVersion: WORKTREE_BINDING_VERSION,
            ...readWorktreeDestination(this.activeWorktree),
            ...(this.activeWorktree.mergedTip ? { mergedTip: this.activeWorktree.mergedTip } : {}),
          }
        : null,
      candidateId: this.activeValidationReceipt?.candidateId || null,
      validationReceipts: this.activeValidationReceipt ? [this.activeValidationReceipt] : [],
      messages: this.messages,
      currentOperation: this.unresolvedOperation,
      unresolvedOperations: this.unresolvedOperations.length ? this.unresolvedOperations : undefined,
      decisionHistory: this.decisionHistory.length ? this.decisionHistory : undefined,
      inferenceContextManifests: this.inferenceContextManifests,
      unverifiedChangesPending: this.hasPendingModifications,
      verificationConfigAttempts: this.bridge.getSecurityManager().getVerificationAttempts(),
      commandRuleDecisions: this.commandRuleDecisions,
      durableNotes: notes ? [notes] : undefined,
      ...(this.compactionProvenance ? { compactionProvenance: this.compactionProvenance } : {}),
      ...(this.recoveredOperation !== undefined ? { operation: this.recoveredOperation } : {}),
      providerRecovery: this.activeProviderRecovery,
      objective: this.objective ?? null,
      findings: this.getFindings(),
      ...(this.durable ? { workingSet: this.refreshWorkingSet() } : {}),
      history: this.getHistoryCompleteness(),
      changeBaseline: this.changeBaseline
        ? {
            command: this.changeBaseline.command,
            failed: this.changeBaseline.failed,
            tests: this.changeBaseline.tests ? Object.fromEntries(this.changeBaseline.tests) : null,
            verifier: this.changeBaseline.verifier ? Object.fromEntries(this.changeBaseline.verifier) : null,
            ...(this.changeBaseline.verifierUnbindableReason ? { verifierUnbindableReason: this.changeBaseline.verifierUnbindableReason } : {}),
            trustedDeliverables: this.changeBaseline.trustedDeliverables,
            ...(this.changeBaseline.tddRedVerifier ? { tddRedVerifier: Object.fromEntries(this.changeBaseline.tddRedVerifier) } : {}),
            ...(this.changeBaseline.tddRedTests ? { tddRedTests: Object.fromEntries(this.changeBaseline.tddRedTests) } : {}),
            at: this.changeBaseline.at,
          }
        : (this.changeBaseline === null
          ? this.untrustedRecoveredBaseline ?? null
          : this.untrustedRecoveredBaseline ?? undefined),
      tokenStats: { ...this.totalTokens },
      cognitiveRouting: {
        activeTier: this.activeTier,
        plannerModel: this.config.plannerModel,
        coderModel: this.config.coderModel,
        tokenStats: {
          prompt: 0,
          completion: 0,
          total: 0,
        },
      },
    };

    if (this.stateManager.hasTaskState(this.currentTaskId)) {
      try {
        const existing = this.stateManager.loadTaskState(this.currentTaskId);
        state.milestones = existing.milestones || [];
        state.createdAt = existing.createdAt;
        Object.assign(state, this.bypassMarker(existing));
        if (!state.validationReceipts.length && existing.validationReceipts) {
          state.validationReceipts = existing.validationReceipts;
        }
        if (state.changeBaseline === undefined && existing.changeBaseline !== undefined) {
          state.changeBaseline = existing.changeBaseline;
        }
        // Operator reconciliations and operation/decision history survive every checkpoint, compaction and restart.
        if (existing.lastNoEffectReconciliation !== undefined) {
          state.lastNoEffectReconciliation = existing.lastNoEffectReconciliation;
        }
        if (existing.operationHistory !== undefined) {
          state.operationHistory = [...existing.operationHistory];
        }
        if (existing.decisionHistory !== undefined) {
          state.decisionHistory = [...existing.decisionHistory];
        }
      } catch {}
    }

    if (!this.durable) return state;
    this.stateManager.saveTaskState(state);
    this.publishWorkingMemory(turn);
    return state;
  }

  public async recoverFromTaskState(
    taskId: string,
    options: TaskRecoveryOptions = {}
  ): Promise<TaskRecoveryResult> {
    // Receipt authority is task- and candidate-specific. Drop it before any
    // recovery attempt, including a record with no receipt list.
    this.activeValidationReceipt = undefined;
    const recoveryResult = this.stateManager.recoverTaskState(taskId, {
      expectedWorkspace: this.config.workspace,
      candidateTracker: this.candidateTracker,
      worktreeManager: this.worktreeManager,
      authorityEngine: this.authorityEngine,
      currentConfig: {
        readOnly: this.config.readOnly,
        fullAccess: this.config.fullAccess,
      },
      ...options,
    });

    const state = recoveryResult.state;
    this.currentTaskId = state.taskId;
    // Enter a validated binding before restoring the conversation: setWorkspace
    // resets messages, so the order is part of session recovery correctness.
    this.restoreSessionWorktree(recoveryResult);
    this.hadDangerousBypass = Boolean(this.config.dangerouslyBypassApprovalsAndSandbox || state.sandbox_mode === "dangerously_bypassed");
    this.bypassHistoryKnown = true;
    this.activePlan = state.activePlan || [];
    this.systemPromptSectionReferences = [];
    this.systemPromptSectionMessageDigest = undefined;
    this.messages = withHarnessProvenance(state.messages || []);
    this.rehydratePersistedCompactionProvenance(state.compactionProvenance);
    this.restoreFindings(state.findings);
    this.workingSet = restoreWorkingSet(state.workingSet, this.workingSessionId());
    this.workingSetRestored = this.workingSet !== undefined;
    this.objective = state.objective ?? undefined;
    // A ledger written by an earlier version lacks newer tracking fields (recovery, coverage): complete it now, before
    // anything renders the pinned ledger or estimates a request.
    if (this.objective?.execution) this.objective.execution = normalizeTracking(this.objective.execution);
    this.restoreMemoryPrefix();
    this.activeProviderRecovery = state.providerRecovery ?? null;
    this.recoveredOperation = state.operation;
    const interruptedOp = recoveryResult.interruptedOperation
      ?? (state.currentOperation?.status === "interrupted" ? state.currentOperation : undefined);
    this.restoreUnresolvedOperation(
      state.currentOperation ?? interruptedOp,
      state.unresolvedOperations ?? (interruptedOp ? [interruptedOp] : []),
      state.decisionHistory,
    );
    this.rememberResumedProviderWait(state.lastTurn);
    this.adoptRecordedModel(state.model, state.endpoint);
    // Durable task state is writable by the same local user who can run candidate
    // commands. Never trust a saved baseline, nor capture a new one over a
    // resumed workspace with pending changes: an attacker could delete the field
    // and make candidate-edited tests look pristine.
    this.changeBaseline = undefined;
    this.typecheckBaseline.clear();
    this.typecheckBaselineUnavailableAfterResume = true;
    this.bridge.getConcurrencyCoordinator().resetBaselinesOnResume();
    this.preTaskChanged = undefined;
    this.ruleBaseline = undefined;
    this.untrustedRecoveredBaseline = state.changeBaseline ?? undefined;
    this.recheckOnResume();
    this.restoreHistory(state.history);
    const committed = Array.isArray((state.history as any)?.committedCompactions) ? new Set<string>((state.history as any).committedCompactions) : undefined;
    const archived = this.stateManager.readArchive(state.taskId, committed);
    this.restoreArchive(archived.messages);
    this.recoveryArchiveNotice = describeArchiveRead(archived);
    this.settleUnrecordedToolCalls();
    if (!this.unresolvedOperation && this.lastUnsettledOperations.length) {
      this.restoreUnresolvedOperation(this.lastUnsettledOperations.at(-1), this.lastUnsettledOperations, state.decisionHistory);
    }
    // Resumed work is the same unit: what compaction removed before the restart is still not in context.
    this.carriedRemovedObservations = unreacquiredRemovals(this.messages);
    // Durable task fields and the ordinary candidate hash are writable by the same local identity as candidate
    // commands, so none can authenticate a clean verifier baseline across process recovery. Keep the verification
    // obligation pending after every recovery. A workspace-discovered or generic operator-configured verifier cannot
    // establish a pre-change state for the possibly modified workspace; resume stays unverified until a trusted
    // baseline or a task-specific authenticated verifier mechanism is available.
    // Any role whose tool policy is read-only cannot have written workspace changes and cannot run a verifier.
    // Keeping a verification obligation for these roles would make a resumed report impossible to complete.
    const readOnlyReporter = isReadOnlyRole(this.role);
    const pending = !(readOnlyReporter && this.isReadOnly());
    this.hasPendingModifications = pending;
    this.verificationBaselineInvalidated = pending;
    if (pending) this.changeBaseline = null;
    this.verificationEvidence = undefined;
    // Persist the fail-closed state. The recovery result separately retains whether the original
    // record tracked obligations so the executor can still diagnose incomplete history accurately.
    // Keep the original baseline record for REQ-AGT-103 continuity, but keep it
    // out of the active verifier path. It is mutable disk state and cannot prove
    // verifier independence after recovery.
    this.persistProgress({ unverifiedChangesPending: true });

    this.activeValidationReceipt = recoveryResult.activeValidationReceipt;

    return recoveryResult;
  }

  public getSpine(): ExecutionSpine {
    return this.spine;
  }

  public getAuthorityEngine(): AuthorityAdmissionEngine {
    return this.authorityEngine;
  }

  public getCandidateTracker(): CandidateTracker {
    return this.candidateTracker;
  }

  public getActiveValidationReceipt(): ValidationReceipt | undefined {
    return this.activeValidationReceipt;
  }

  public getBridge(): RustCoreBridge {
    return this.bridge;
  }

  public getCapabilityRegistry(): CapabilityRegistry {
    return this.capabilityRegistry;
  }

  public setSurface(surface: string): void {
    this.surface = surface;
    this.ui.setSurface(surface);
  }

  public getSurface(): string {
    return this.surface;
  }

  /**
   * Registers the connected MCP tools and loaded plugin tools in the capability registry so the spine can execute them
   * (otherwise every call is refused as unregistered, FAIL-001). Rebuilt from scratch each time: a reconnect or a
   * posture change may have removed tools. A name that already belongs to a built-in capability is never replaced.
   */
  private syncExtensionCapabilities(): void {
    this.toolRegistry.unregisterExtensions();
    if (this.disableExtensions) return;
    const add = (definition: ToolDefinition, origin: Parameters<typeof extensionCapability>[1]): void => {
      if (this.capabilityRegistry.getByToolName(definition.function.name)) return;
      this.toolRegistry.register({ spec: extensionCapability(definition, origin), binding: { kind: "extension" }, offer: "always" });
    };
    for (const definition of this.mcpManager.getToolDefinitions()) {
      const server = this.mcpManager.getToolServer(definition.function.name);
      add(definition, { kind: "mcp", serverName: server?.serverName ?? "unknown", url: server?.url, command: server?.command });
    }
    for (const definition of this.pluginManager.getCustomToolDefinitions()) add(definition, { kind: "plugin" });
  }

  /** Slash commands and an explicit reload wait for the one attempt. A turn uses joinExtensibility. */
  public async initExtensibility(): Promise<void> {
    if (this.extensibilityInitialized) {
      // MCP servers and plugins can be added while the REPL is running. Refresh
      // the execution registry before each turn so newly advertised tools are
      // also registered with the execution spine.
      this.syncExtensionCapabilities();
      return;
    }
    await this.ensureExtensibilityAttempt();
  }

  /**
   * The turn may spend at most 200ms waiting for plugins and MCP. The same attempt keeps running
   * and is not started again.
   */
  public async joinExtensibility(budgetMs = AutonomousAgent.EXTENSIBILITY_JOIN_MS): Promise<void> {
    if (this.disableExtensions || this.extensibilityInitialized) {
      await this.initExtensibility();
      return;
    }
    if (this.extensibilityDegraded || this.extensibilityJoinReleased) return;
    const attempt = this.ensureExtensibilityAttempt();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      // Referenced on purpose. An unref'd timer does not keep the event loop
      // alive, so a headless turn waiting on a hung connect exits before the
      // budget elapses and the model call never starts.
      timer = setTimeout(() => resolve("timeout"), budgetMs);
    });
    const winner = await Promise.race([attempt.then(() => "done" as const, () => "done" as const), timedOut]);
    if (timer) clearTimeout(timer);
    if (winner === "timeout") {
      this.extensibilityJoinReleased = true;
      const name = this.mcpManager.connectingServerName();
      if (name) {
        this.mcpManager.markJoinTimeout(name);
        this.emitExtensibilityNotice(`MCP server ${name} did not connect (still connecting after ${budgetMs}ms). Tools from it are unavailable. Servers were inspected from configuration only by doctor; this process tried once.`);
      }
    }
  }

  private resetExtensibilityAttempt(): void {
    this.extensibilityGeneration += 1;
    this.extensibilityInitialized = false;
    this.extensibilityDegraded = false;
    this.extensibilityJoinReleased = false;
    this.extensibilityAttempt = undefined;
  }

  private ensureExtensibilityAttempt(): Promise<void> {
    if (this.disableExtensions) {
      this.toolRegistry.unregisterExtensions();
      this.extensibilityInitialized = true;
      return Promise.resolve();
    }
    if (this.extensibilityInitialized || this.extensibilityDegraded) return Promise.resolve();
    if (!this.extensibilityAttempt) {
      const generation = this.extensibilityGeneration;
      this.extensibilityAttempt = this.runExtensibilityAttempt(generation);
    }
    return this.extensibilityAttempt;
  }

  private async runExtensibilityAttempt(generation: number): Promise<void> {
    try {
      await this.pluginManager.loadPlugins();
      await this.mcpManager.loadAndConnect();
      if (generation !== this.extensibilityGeneration) return;
      this.syncExtensionCapabilities();
      this.extensibilityInitialized = true;
      this.emitStartupProblems();
      const readOnly = this.isReadOnly();
      const skipped = untrustedWorkspaceExtensions(this.config.workspace, readOnly);
      if (skipped.length) {
        const names = skipped.map((file) => path.relative(this.config.workspace, file)).join(", ");
        const text = readOnly
          ? `Workspace MCP servers and plugins are not loaded in read-only mode (${names}).`
          : `Workspace MCP servers and plugins are not loaded because this workspace is not trusted (${names}). Run \`nexus trust\` in it to allow them.`;
        this.emitExtensibilityNotice(text);
      }
      if (this.extensibilityJoinReleased) {
        const names = this.mcpManager.connectedServerNames();
        if (names.length) this.emitExtensibilityNotice(`MCP server ${names.join(", ")} connected. Tools from it are available on the next turn.`);
      }
    } catch (err) {
      if (generation !== this.extensibilityGeneration) return;
      this.extensibilityDegraded = true;
      const detail = (err instanceof Error ? err.message : String(err)).replace(/[\r\n]/g, " ").slice(0, 200);
      this.emitExtensibilityNotice(`MCP server startup did not connect (${detail}). Tools from it are unavailable. Servers were inspected from configuration only by doctor; this process tried once.`);
    }
  }

  private emitStartupProblems(): void {
    const { config, connects } = this.mcpManager.drainStartupProblems();
    const lines = [
      ...config,
      ...connects.map((item) => `MCP server ${item.name} did not connect (${item.error}). Tools from it are unavailable. Servers were inspected from configuration only by doctor; this process tried once.`),
    ];
    if (!lines.length) return;
    const fix = config.length ? " Fix the listed configuration entries." : "";
    this.emitExtensibilityNotice(`${lines.join(" ")}${fix}`);
  }

  private emitExtensibilityNotice(text: string): void {
    if (this.depth !== 0) return;
    if (this.observer?.onNotice) this.observer.onNotice(text);
    else console.warn(pc.yellow(text));
  }

  public getSkillManager(): SkillManager {
    return this.skillManager;
  }

  public getMcpManager(): McpClientManager {
    return this.mcpManager;
  }

  public getPluginManager(): PluginManager {
    return this.pluginManager;
  }

  public getSecurityManager(): SecurityManager {
    return this.securityManager;
  }

  public getFlightRecorder(): FlightRecorder | undefined {
    return this.flightRecorder;
  }

  public enableFlightRecorder(flightId?: string): FlightRecorder {
    this.flightRecorder = new FlightRecorder(this.config.workspace, flightId);
    this.pluginManager.setFlightRecorder(this.flightRecorder);
    return this.flightRecorder;
  }

  public getWorktreeManager(): WorktreeManager {
    return this.worktreeManager;
  }

  public getActiveWorktree(): ActiveWorktree | undefined {
    return this.activeWorktree;
  }

  /** Apply only a worktree binding that the durable state manager validated during recovery. */
  public restoreSessionWorktree(recovery: TaskRecoveryResult): void {
    const binding = recovery.state.worktreeBinding;
    if (!binding) return;
    if (recovery.worktreeStatus !== "consistent") {
      throw new Error(`Session worktree binding is ${recovery.worktreeStatus}; the recorded checkout was not opened.`);
    }
    this.activeWorktree = {
      taskId: binding.taskId,
      worktreePath: binding.worktreePath,
      branch: binding.branch,
      kind: binding.kind ?? "task",
      ...readWorktreeDestination(binding),
      ...(readWorktreeMergedTip(binding) ? { mergedTip: readWorktreeMergedTip(binding) } : {}),
    };
    this.originalWorkspace = this.originalWorkspace ?? this.primaryWorkspacePathIdentity.value;
    this.switchWorktreeWorkspace(binding.worktreePath);
  }

  /**
   * Merges the task checkout into the destination it was created for. The head, ref and checkout recorded at creation
   * (and persisted in the durable binding) are rechecked first: a destination that has only advanced needs
   * `allowDestinationAdvance`, the operator's decision to merge onto it; a binding that never recorded a destination
   * needs the same decision, because there is nothing to compare. A different branch or checkout is never merged into.
   */
  public mergeActiveWorktree(
    commitMessage?: string,
    receipt?: ValidationReceipt,
    options?: { allowDestinationAdvance?: boolean }
  ): { success: boolean; taskId?: string; branch?: string; commitsMerged: number; code?: string; error?: string; cleanup?: { complete: false; error: string } } {
    if (!this.activeWorktree) {
      return { success: false, commitsMerged: 0, error: "No active worktree" };
    }
    if (this.activeWorktree.kind === "named") {
      return { success: false, commitsMerged: 0, error: "This is a named worktree: merge it with `nexus worktree merge` (it needs a recorded verification) from inside it." };
    }
    const destination = readWorktreeDestination(this.activeWorktree);
    if (!destination && !options?.allowDestinationAdvance &&
        // A cleanup retry of a merge that already landed has no destination to check: but only while the checkout still
        // holds exactly what was merged. New work needs the operator's decision again.
        !(this.activeWorktree.mergedTip && this.worktreeManager.holdsOnlyMergedTip(this.activeWorktree.taskId, this.activeWorktree.mergedTip))) {
      return {
        success: false,
        taskId: this.activeWorktree.taskId,
        branch: this.activeWorktree.branch,
        commitsMerged: 0,
        code: "DESTINATION_UNRECORDED",
        error: `DESTINATION_UNRECORDED: Worktree '${this.activeWorktree.taskId}' was created before its merge destination was recorded, so movement of the destination cannot be detected. Review the destination, then merge with \`/worktree merge --advance\` to accept it; nothing was changed.`,
      };
    }
    const receiptToUse = receipt || this.activeValidationReceipt;
    const res = this.worktreeManager.mergeWorktree(
      this.activeWorktree.taskId,
      commitMessage,
      receiptToUse,
      this.candidateTracker,
      {
        ...(destination ? {
          expectedDestinationHead: destination.destinationHead,
          expectedDestinationRef: destination.destinationRef,
          expectedDestinationCheckout: destination.destinationCheckout,
        } : {}),
        ...(options?.allowDestinationAdvance ? { allowDestinationAdvance: true } : {}),
        ...(this.activeWorktree.mergedTip ? { alreadyMergedTip: this.activeWorktree.mergedTip } : {}),
      }
    );
    if (res.success && res.cleanup) {
      // The merge landed but the checkout or branch could not be removed. Stay bound to it, durably, with the merged
      // commit recorded: a retry only finishes the cleanup, and the checkout is never an unreachable orphan.
      this.activeWorktree = { ...this.activeWorktree, mergedTip: res.mergedTip };
      let note = `Changes were merged; removing the task checkout failed: ${res.cleanup.error}. Run the merge again after resolving it to finish cleanup; nothing will be merged twice.`;
      if (this.durable) {
        try {
          this.checkpointDurableState("worktree merged; cleanup pending");
        } catch (error) {
          note += ` The pending cleanup could not be saved: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      console.warn(pc.yellow(`⚠️ ${note}`));
      return { success: true, taskId: res.taskId, branch: res.branch, commitsMerged: res.commitsMerged, cleanup: res.cleanup, error: note };
    }
    if (res.success && this.originalWorkspace) {
      const originalWorkspace = this.originalWorkspace;
      this.activeWorktree = undefined;
      this.originalWorkspace = undefined;
      this.switchWorktreeWorkspace(originalWorkspace);
      if (this.durable) {
        try {
          this.checkpointDurableState("worktree merged and binding cleared");
        } catch (error: any) {
          return { ...res, success: false, error: `Changes were merged, but the cleared worktree binding could not be saved: ${String(error?.message ?? error)}` };
        }
      }
    }
    return res;
  }

  public discardActiveWorktree(): { success: boolean; error?: string } {
    if (!this.activeWorktree) {
      return { success: false, error: "No active worktree" };
    }
    if (this.activeWorktree.kind === "named") {
      return { success: false, error: "This is a named worktree: remove it with `nexus worktree remove <branch>`." };
    }
    const activeWorktree = this.activeWorktree;
    const originalWorkspace = this.originalWorkspace;
    if (!originalWorkspace) return { success: false, error: "Cannot discard the worktree because its original workspace is unavailable." };

    // Publish the cleared binding while the worktree still exists. A failed state write must leave the checkout
    // attached to the session so resume cannot inherit a durable record pointing at a deleted path.
    this.activeWorktree = undefined;
    this.originalWorkspace = undefined;
    this.switchWorktreeWorkspace(originalWorkspace);
    if (this.durable) {
      try {
        this.checkpointDurableState("worktree binding cleared before discard");
      } catch (error: any) {
        this.activeWorktree = activeWorktree;
        this.originalWorkspace = originalWorkspace;
        this.switchWorktreeWorkspace(activeWorktree.worktreePath);
        return { success: false, error: `Cannot discard the worktree because its cleared binding could not be saved: ${String(error?.message ?? error)}` };
      }
    }

    const res = this.worktreeManager.discardWorktree(activeWorktree.taskId);
    if (res.success || res.checkoutRemoved) return res;

    // The worktree remains live after a refused discard. Restore its binding in memory and on disk.
    this.activeWorktree = activeWorktree;
    this.originalWorkspace = originalWorkspace;
    this.switchWorktreeWorkspace(activeWorktree.worktreePath);
    if (this.durable) {
      try {
        this.checkpointDurableState("worktree binding restored after discard refusal");
      } catch (error: any) {
        return { ...res, error: `${res.error || "Worktree discard failed."} Its live binding also could not be restored to durable state: ${String(error?.message ?? error)}` };
      }
    }
    return res;
  }

  public getHybridSearchEngine(): HybridSearchEngine {
    return this.hybridSearch;
  }

  public getSynthesizer(): SynthesizerEngine {
    return this.synthesizer;
  }

  public getBrowserDriver(): BrowserDriver {
    return this.browser;
  }

  public getKnowledgeGraph(): KnowledgeGraph {
    return this.knowledge;
  }

  public getCognitiveTier(): "planner" | "coder" {
    return this.activeTier;
  }

  public getTierStats() {
    return this.tierStats;
  }

  public isCognitiveRoutingEnabled(): boolean {
    return this.cognitiveRoutingEnabled;
  }

  /** A role route is resolved once from operator configuration and never falls through to another role. */
  public getRoleClient(role: ModelRoutingRole): LocalLlmClient | undefined {
    return this.roleClients.get(role);
  }

  /** Effective operator route metadata for status surfaces. Credentials and headers are intentionally omitted. */
  public getEffectiveRoleRoutes(): Array<{ role: ModelRoutingRole; provider?: string; model: string; revision?: string }> {
    return (Object.entries(this.config.roleRoutes ?? {}) as Array<[ModelRoutingRole, NonNullable<HarnessConfig["roleRoutes"]>[ModelRoutingRole]]>)
      .flatMap(([role, route]) => route ? [{ role, provider: route.provider, model: route.model, revision: route.revision }] : []);
  }

  public selectCognitiveClient(step: number, recentMessages: ChatMessage[]): { client: LocalLlmClient; tier: "planner" | "coder" } {
    if (!this.cognitiveRoutingEnabled) {
      return { client: this.client, tier: "planner" };
    }

    if (step === 1) {
      this.activeTier = "planner";
      this.tierStats.plannerTurns++;
      return { client: this.plannerClient, tier: "planner" };
    }

    const lastMsg = recentMessages[recentMessages.length - 1];
    if (lastMsg && lastMsg.role === "tool" && lastMsg.name === "update_plan") {
      this.activeTier = "planner";
      this.tierStats.plannerTurns++;
      return { client: this.plannerClient, tier: "planner" };
    }

    this.activeTier = "coder";
    this.tierStats.coderTurns++;
    return { client: this.coderClient, tier: "coder" };
  }

  public setIntegratorSessionKind(kind: "sidecar" | "acp"): void {
    this.integrator.setSessionKind(kind);
  }

  /** N12: observe-only events handed to the integrator and lost, for the sidecar's turn receipt. */
  public integratorEventsDropped(): number {
    return this.integrator.droppedEvents();
  }

  public observeIntegrator(event: Record<string, unknown>): void {
    this.integrator.observe(event);
  }

  public sweepWorktreesOnExit(activeTurn = false, queuedFollowUp = false): string[] {
    if (this.exitSweepDone) return [];
    this.exitSweepDone = true;
    const wt = this.activeWorktree;
    if (!wt) return [];
    const operation = this.getUnresolvedOperation();
    return this.exitSweep.sweep([{
      binding: { taskId: wt.taskId, worktreePath: wt.worktreePath, branch: wt.branch, repository: this.worktreeManager.getGitRoot() },
      activeTurn: activeTurn || Boolean(this.activeTurn), queuedFollowUp,
      ...(operation ? { operationId: operation.invocationId } : {}),
      release: () => this.releaseWorktreeBindingForExit(),
    }]);
  }

  /** Clears the session's worktree binding before its checkout is removed, so a resume never points at a deleted path. */
  private releaseWorktreeBindingForExit(): () => void {
    const activeWorktree = this.activeWorktree;
    const originalWorkspace = this.originalWorkspace;
    if (!activeWorktree || !originalWorkspace) throw new Error("the worktree's original workspace is unavailable");
    const restore = () => {
      this.activeWorktree = activeWorktree;
      this.originalWorkspace = originalWorkspace;
      this.switchWorktreeWorkspace(activeWorktree.worktreePath);
    };
    this.activeWorktree = undefined;
    this.originalWorkspace = undefined;
    this.switchWorktreeWorkspace(originalWorkspace);
    if (this.durable) {
      try {
        this.checkpointDurableState("worktree binding cleared before exit sweep");
      } catch (error) {
        restore();
        throw error;
      }
    }
    return () => {
      restore();
      if (this.durable) this.checkpointDurableState("worktree binding restored after exit sweep refusal");
    };
  }

  public shutdown(): void {
    for (const notice of this.sweepWorktreesOnExit()) console.warn(notice);
    this.integrator.close();
    if (!this.sessionEnding) {
      this.sessionEnding = true;
      this.pendingLifecycleHooks.push(this.dispatchLifecycleEvent("session-end", "session", { task_id: this.currentTaskId }));
    }
    this.pluginManager.shutdown();
    this.bridge.shutdown();
    this.skillManager.stopWatcher();
    this.mcpManager.shutdownAll();
  }

  /**
   * Parses a model response and normalises nullable optional arguments on every call (native, repaired, text-mode) at
   * the one point where calls enter the agent, before the history, loop tracking, read coverage and rerun keys read
   * them. Dispatch repeats it idempotently only for callers that do not come through a model response.
   */
  private parseNormalizedResponse(message: ChatMessage, nativeTools: boolean | undefined): ReturnType<typeof parseModelResponse> {
    const tools = this.getEffectiveTools();
    const parsed = parseModelResponse(message, { nativeTools, tools });
    parsed.toolCalls = parsed.toolCalls.map((call) => {
      const raw = call.function.arguments;
      let value: unknown;
      try { value = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return call; }
      const normalized = normalizeToolArguments(call.function.name, value, tools);
      if (normalized === value) return call;
      return { ...call, function: { ...call.function, arguments: typeof raw === "string" ? JSON.stringify(normalized) : normalized as any } };
    });
    return parsed;
  }

  public getEffectiveTools(): ToolDefinition[] {
    return this.effectiveTools(this.enabledToolGroups);
  }

  /** Current capability posture for truthful tool advertisement & availability (F-08). */
  public getCapabilityPosture(): CapabilityPosture {
    const readOnly = this.isReadOnly();
    const trusted = isWorkspaceTrusted(this.config.workspace, readOnly);
    const sandboxActive = Boolean(this.config.sandbox) && this.config.sandbox !== "none";
    const allowed = roleToolAllowList(this.role);
    const denied = roleToolDenyList(this.role);
    return {
      surface: "agent",
      readOnly,
      trusted,
      sandboxActive,
      cdpAvailable: this.browser.isCdpActive(),
      roleAllows: (name) =>
        (!allowed || allowed.has(name))
        && !denied?.has(name)
        && (!this.delegatedToolAllowList || this.delegatedToolAllowList.has(name)),
    };
  }

  /** The group that offers a tool: a built-in group, or its MCP server's. */
  public groupOfTool(name: string): string | undefined {
    const server = this.mcpManager.getToolServer(name)?.serverName;
    return toolGroupOf(name) ?? (server === undefined ? undefined : mcpGroupName(server));
  }

  /** Groups the operator's request turns on, including MCP servers it names. */
  public groupsRequestedBy(text: string): string[] {
    return [...groupsTriggeredBy(text), ...mcpGroupsTriggeredBy(text, this.mcpServerTools().keys())];
  }

  /** Connected MCP tools (qualified names) by server. */
  public mcpServerTools(): Map<string, string[]> {
    const servers = new Map<string, string[]>();
    if (this.disableExtensions) return servers;
    for (const { function: { name } } of this.mcpManager.getToolDefinitions()) {
      const server = this.mcpManager.getToolServer(name)!.serverName;
      servers.set(server, [...(servers.get(server) ?? []), name]);
    }
    return servers;
  }

  /** The tools for a given enabled-group set (the estimate uses the set the prompt will enable). */
  private effectiveTools(enabled: ReadonlySet<string>): ToolDefinition[] {
    const owner = !this.isolatedReviewer && (this.depth === 0 || this.role === "implementer" || this.role === "tester");
    const posture = this.getCapabilityPosture();
    const admits = (name: string): boolean => {
      if (posture.roleAllows && !posture.roleAllows(name)) return false;
      // A helper cannot use the evaluator's workers (prepareTransient refuses it too).
      if (name === "spawn_subagent" && evaluatorPipes()) return false;
      const cap = this.capabilityRegistry.getByToolName(name);
      if (!cap) return !posture.readOnly;
      return evaluateCapabilityAvailability(cap, posture, READ_ONLY_MUTATING_CAPABILITY_ALLOWLIST).available;
    };
    let mcpTools = this.disableExtensions ? [] : this.mcpManager.getToolDefinitions().filter((tool) => admits(tool.function.name));
    const hiddenMcpGroups = new Map<string, string[]>();
    // An agent without enable_tools (a role or delegated allow-list) could never reach a hidden tool, so it gets them all.
    if (admits("enable_tools") && mcpToolsNeedGroups(mcpTools, this.contextLimit())) {
      mcpTools = mcpTools.filter((tool) => {
        const group = this.groupOfTool(tool.function.name);
        if (!group || enabled.has(group)) return true;
        const ownName = tool.function.name.slice(`mcp__${this.mcpManager.getToolServer(tool.function.name)!.serverName}__`.length);
        hiddenMcpGroups.set(group, [...(hiddenMcpGroups.get(group) ?? []), ownName]);
        return false;
      });
    }
    return this.toolRegistry.modelTools({
      enabledGroups: enabled,
      hasSkills: !this.disableExtensions && (this.skillManager?.listSkills().length ?? 0) > 0,
      // Only with an objective ledger: without one update_requirements returns nothing and read_objective has nothing to
      // read, but offered anyway the model spent a step on each (eval debug-logs trace).
      offerObjective: owner && Boolean(this.objective),
      offerRequirements: !this.isolatedReviewer && this.offersRequirements(),
      // Keep the retrieval capability out of requests that have nothing to retrieve.
      maskOutput: this.maskPolicy.mode === "always" || this.trimmedOutputs.size > 0,
      extensions: this.disableExtensions ? [] : [...mcpTools, ...this.pluginManager.getCustomToolDefinitions()],
      hiddenMcpGroups,
      admits,
    });
  }

  public getDeniedToolReceipts(): ExecutionReceipt[] {
    return [...this.deniedToolReceipts];
  }

  public async verifyToolIsolationProbe(
    toolName: string,
    args: Record<string, any> = {},
  ): Promise<{ admitted: boolean; reason?: string }> {
    return this.authorityEngine.admit(
      {
        taskId: this.currentTaskId,
        actor: "subagent",
        executionDomain: "subagent",
        toolName,
        args,
      },
      {
        workspaceRoot: this.config.workspace,
        readOnly: this.isReadOnly(),
        dryRun: Boolean(this.config.dryRun),
      },
    );
  }

  public getMessages(): ChatMessage[] {
    return [...this.messages];
  }

  /**
   * The admission estimate for adding one user message, using the same budget and reserves and the tool definitions the
   * turn will use (including the groups this prompt enables). Runtime context and a freshly pinned objective ledger are
   * added inside the turn and are not included, so this remains a lower bound. Compaction is not attempted here.
   */
  public estimateTurnAdmission(content: string): {
    estimatedPromptTokens: number;
    contextLimit: number;
    completionReserve: number;
    toolResponseReserve: number;
    admissible: boolean;
  } {
    const messages = [...this.messages, { role: "user", content } as ChatMessage];
    const contextLimit = this.contextLimit();
    const reserves = this.getContextReserves();
    // Include the groups this prompt will enable inside the turn, so a prompt that triggers a tool group is not
    // estimated without that group's schema.
    const enabled = new Set([...this.enabledToolGroups, ...this.groupsRequestedBy(content)]);
    const estimatedPromptTokens = this.scaledBudget(messages, contextLimit, this.effectiveTools(enabled)).totalActiveTokens;
    return {
      estimatedPromptTokens,
      contextLimit,
      completionReserve: reserves.completion,
      toolResponseReserve: reserves.toolResponse,
      admissible: isContextAdmissible(estimatedPromptTokens, contextLimit, reserves.completion, reserves.toolResponse),
    };
  }

  public getEvaluationToolReceipts(): EvaluationToolReceipt[] {
    return this.evaluationToolReceipts.map((receipt) => ({ ...receipt }));
  }

  public clearEvaluationToolReceipts(): void {
    this.evaluationToolReceipts = [];
  }

  public getHistory(): ChatMessage[] {
    return [...this.messages];
  }

  public getInferenceContextManifests(): InferenceContextManifest[] {
    return this.inferenceContextManifests.map((manifest) => ({
      ...manifest,
      coverageGaps: [...manifest.coverageGaps],
      messages: manifest.messages.map((item) => ({ ...item })),
      tools: { ...manifest.tools, schemaRefs: [...manifest.tools.schemaRefs] },
      budget: { ...manifest.budget },
    }));
  }

  /** Active system-prompt sections for inventory. Content is derived from message 0 only while its bytes match. */
  public getSystemPromptContextSources(): ContextSourceItemInput[] | undefined {
    const message = this.messages[0];
    const promptContent = message?.content;
    if (message?.role !== "system" || typeof promptContent !== "string" || !this.systemPromptSectionMessageDigest) return undefined;
    if (createHash("sha256").update(promptContent).digest("hex") !== this.systemPromptSectionMessageDigest) return undefined;
    return this.systemPromptSectionReferences.flatMap((section) => section.segments.map((segment, index) => ({
      sourceType: section.sourceType,
      sourceLocation: section.segments.length > 1 ? `${section.sourceLocation}:segment:${index + 1}` : section.sourceLocation,
      scope: section.scope,
      content: promptContent.slice(segment.start, segment.end),
      trust: section.trust,
      retention: section.retention,
      inclusionReason: section.inclusionReason,
      retrievalMethod: section.retrievalMethod,
      freshness: "current" as const,
      freshnessRule: "section bytes are sliced from the active system message; digest mismatch invalidates the references",
      sourceRefs: ["request:message:0", ...(section.sourceRefs ?? []), ...(index ? [`prompt-segment:${index}`] : [])],
    })));
  }

  public setMessages(msgs: ChatMessage[]): void {
    this.systemPromptSectionReferences = [];
    this.systemPromptSectionMessageDigest = undefined;
    this.messages = withHarnessProvenance(msgs);
  }

  /**
   * Continues a saved interactive session: its conversation and its outstanding verification obligation. A session
   * saved before the obligation was recorded has an unknown obligation, which counts as pending.
   */
  /** Full text of the findings recorded in this conversation, oldest first (persisted with the session). */
  public getFindings(): string[] {
    return [...this.findingNotes];
  }

  /**
   * Starts from `findings` as the conversation's recorded findings (none when absent). Later ids follow both theirs and
   * any the restored conversation's memory names, so a store saved before that memory was cannot lead to an id reused.
   */
  private restoreFindings(findings: readonly unknown[] | null | undefined): void {
    this.findingNotes = (findings ?? []).filter((note): note is string => typeof note === "string" && note.startsWith(FINDINGS_PREFIX));
    const recorded = this.messages
      .filter((message) => message.role === "system")
      .map((message) => recordedFindingsState(normalizeMessageContent(message.content).text.join("")));
    this.findingSeq = Math.max(
      this.findingNotes.reduce((max, note) => Math.max(max, Number(findingId(note)?.slice(1) ?? 0)), 0),
      ...recorded.map((state) => state.highest),
    );
    this.distilledObservations = new Map();
    this.findingSources = new Map();
    this.findingsOutgrown = false;
    this.findingsCondensed = recorded.some((state) => state.reduced);
  }

  private rehydratePersistedCompactionProvenance(
    record: DurableTaskState["compactionProvenance"] | undefined,
  ): void {
    this.compactionProvenance = record ?? undefined;
    const summaryContent = record?.summaryContent;
    const canonicalPrefix = "[Structured Context Memory - durable task state]\n";
    if (!record || typeof summaryContent !== "string" || !summaryContent.startsWith(canonicalPrefix)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(summaryContent.slice(canonicalPrefix.length));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const candidate = parsed as {
      version?: unknown;
      notes?: unknown;
      currentPlanStates?: unknown;
      retainedObservations?: unknown;
    };
    if (candidate.version !== 2 || !Array.isArray(candidate.notes)) return;
    const notes = candidate.notes.filter((entry): entry is string => typeof entry === "string");
    const planStates = Array.isArray(candidate.currentPlanStates)
      ? (candidate.currentPlanStates as DurablePlanState[])
      : [];
    const retainedObservations = Array.isArray(candidate.retainedObservations)
      ? candidate.retainedObservations.filter(
          (entry): entry is [number, string] => Array.isArray(entry) && Number.isInteger(entry[0]) && typeof entry[1] === "string",
        )
      : [];
    const provenance: CanonicalDurableProvenance = {
      recordId: record.recordId,
      predecessorIds: Array.isArray(record.predecessorIds) ? [...record.predecessorIds] : [],
      supersededPlanStateIds: Array.isArray(record.supersededPlanStateIds) ? [...record.supersededPlanStateIds] : [],
      notes,
      planStates,
      content: summaryContent,
      retainedObservations,
    };
    const store = canonicalDurableProvenance.get(this);
    if (!store) return;
    this.messages.forEach((msg, index) => {
      if (index > 0 && msg.role === "system" && msg.content === summaryContent) {
        store.set(msg, provenance);
      }
    });
  }

  public restoreSession(
    msgs: ChatMessage[],
    unverifiedChangesPending?: boolean,
    objective?: ObjectiveLedger | null,
    findings?: readonly string[] | null,
    recovery?: Pick<DurableTaskState, "providerRecovery" | "operation" | "changeBaseline" | "inferenceContextManifests" | "compactionProvenance" | "currentOperation" | "unresolvedOperations" | "decisionHistory" | "operationHistory" | "workingSet">,
  ): void {
    this.approvedEgressOrigins.clear();
    this.approvedVerifiers.clear();
    this.memoryToolObservationPaths.clear();
    this.systemPromptSectionReferences = [];
    this.systemPromptSectionMessageDigest = undefined;
    this.messages = withHarnessProvenance(msgs);
    this.rehydratePersistedCompactionProvenance(recovery?.compactionProvenance);
    this.restoreFindings(findings);
    this.workingSet = restoreWorkingSet(recovery?.workingSet, this.workingSessionId());
    this.workingSetRestored = this.workingSet !== undefined;
    this.objective = objective ?? undefined;
    this.typecheckBaseline.clear();
    this.typecheckBaselineUnavailableAfterResume = true;
    this.bridge.getConcurrencyCoordinator().resetBaselinesOnResume();
    if (this.objective) {
      // Steering that was queued but never applied when the session was saved is not silently dropped: it is shown
      // to the model as still pending and applied at the first step of the next turn.
      this.objective.continuation = { ...this.objective.continuation, segments: 1, lastProgressStep: 0 };
    }
    this.restoreMemoryPrefix();
    this.settleUnrecordedToolCalls();
    const recoveredCurrent = isUnresolvedOperation(recovery?.currentOperation) ? recovery?.currentOperation : undefined;
    const recoveredList = (recovery?.unresolvedOperations ?? []).filter(isUnresolvedOperation);
    this.restoreUnresolvedOperation(
      recoveredCurrent ?? recoveredList.at(-1) ?? this.lastUnsettledOperations.at(-1),
      recoveredList.length ? recoveredList : this.lastUnsettledOperations,
      recovery?.decisionHistory,
    );
    this.activeProviderRecovery = recovery?.providerRecovery ?? null;
    this.inferenceContextManifests = markInterruptedInferenceManifestsUnknown((recovery?.inferenceContextManifests ?? []).filter(isInferenceContextManifest).slice(-24));
    const routeChanged = revalidateInferenceContextRoutes(this.inferenceContextManifests, this.config.roleRoutes ?? {});
    if (routeChanged && this.objective) invalidateContextEvidence(this.objective, "operator model route changed while the session was paused; prior context evidence requires revalidation");
    this.inferenceContextSequence = this.inferenceContextManifests.reduce((max, manifest) => Math.max(max, manifest.sequence), 0);
    this.recoveredOperation = recovery?.operation;
    this.untrustedRecoveredBaseline = recovery?.changeBaseline ?? undefined;
    this.recheckOnResume();
    // Session files are writable by the same local identity that can run candidate
    // commands. Their pending flag and any verifier snapshot cannot authenticate
    // that the workspace remained unchanged since the session was saved. Treat
    // every restored session as requiring verification and prevent a discovered
    // verifier from taking a new baseline over the potentially modified workspace.
    // The argument is retained for compatibility with older session records, but
    // is deliberately not an authority signal.
    void unverifiedChangesPending;
    this.changeBaseline = null;
    this.verificationBaselineInvalidated = true;
    this.verificationEvidence = undefined;
    this.setUnverifiedChanges(true);
  }

  /**
   * Starts the task's conversation over (its recorded history could not be used) while keeping its verification
   * obligation; `priorChangesUnknown` adds one when no obligation record survived either.
   */
  public restartConversation(priorChangesUnknown: boolean): void {
    this.resetConversation();
    this.carriedRemovedObservations = new Set();
    if (priorChangesUnknown) {
      this.verificationBaselineInvalidated = true;
      this.verificationEvidence = undefined;
      this.setUnverifiedChanges(true);
    }
  }

  /** Whether workspace changes made by this conversation still await verification. */
  public hasUnverifiedChanges(): boolean {
    return this.hasPendingModifications;
  }

  public setProgressListener(listener: (() => void) | undefined): void {
    this.progressListener = listener;
  }

  /** Sets the unverified-change obligation and records it durably at once: it must survive a crash right after. */
  private setUnverifiedChanges(pending: boolean): void {
    if (this.hasPendingModifications === pending) return;
    this.hasPendingModifications = pending;
    this.persistProgress({ unverifiedChangesPending: pending });
  }

  /**
   * Durable progress within a turn. A failed write is tolerated here: the turn-end checkpoint writes the same state,
   * and an operation whose result never reached the durable conversation is detected on recovery.
   */
  private async ensureVerifierApproved(command: string, confirmHandler?: ConfirmHandler, origin?: string, binding?: string, askHeadless = true): Promise<boolean> {
    return ensureVerifierApprovedImpl.call(this, command, confirmHandler, origin, binding, askHeadless);
  }

  /**
   * Runs the project's type-check after a passing verifier, through the verifier's approval gate. It blocks only when an
   * error is located in a file this task modified; errors elsewhere are recorded as PREEXISTING. The result holds
   * "under <config>", never for the code in general.
   */
  private async runTypecheckOracle(opts: {
    candidateId?: string;
    current?: { inputs: string; epoch: string; mutationSeq: number; external: string };
    budgetSecs: number;
    onConfirm?: ConfirmHandler;
    configured: boolean;
  }): Promise<{ evidence: TypecheckEvidence; block?: string }> {
    return runTypecheckOracleImpl.call(this, opts);
  }

  /**
   * Before the first tool that may mutate an unverified change, capture the verifier definition, operator-declared
   * scope and test files. A discovered verifier also runs before the tool so independence can be judged
   * fail-before/pass-after. A configured verifier is an operator check and needs its immutable binding snapshot, but
   * does not run before a change.
   */
  private async captureChangeBaseline(confirmHandler?: ConfirmHandler): Promise<void> {
    return captureChangeBaselineImpl.call(this, confirmHandler);
  }

  /** Whether a passing, covering run of the discovered `command` is independent evidence of the change. */
  private verifierDefinitionAtCapture(command: string, trustedDeliverables: readonly string[]): Pick<ChangeBaseline, "verifier" | "verifierUnbindableReason" | "unclassifiedTestImports"> {
    return verifierDefinitionAtCaptureImpl.call(this, command, trustedDeliverables);
  }

  private async judgeIndependence(command: string, deadlineSecs: number, confirmHandler?: ConfirmHandler): Promise<Independence> {
    return judgeIndependenceImpl.call(this, command, deadlineSecs, confirmHandler);
  }

  private persistedVerificationAttempts = 0;
  private persistedCommandRuleDecisions = 0;

  /** The operator's command rules (CS-9), loaded once from the operator home; empty when absent or invalid. */
  public commandRules: CommandRuleSet = NO_COMMAND_RULES;
  /** Which rule decided a command, in order; saved with the session so the export shows it. */
  public commandRuleDecisions: CommandRuleDecision[] = [];
  public commandRulesNotice?: string;

  private loadCommandRules(): void {
    const file = path.join(os.homedir(), ".config", "nexus", "command_rules.json");
    try {
      this.commandRules = readCommandRulesFile(file);
    } catch (error) {
      // A file that does not load is refused whole: the normal approval policy applies, and the operator is told once.
      this.commandRules = NO_COMMAND_RULES;
      this.commandRulesNotice = `${(error as Error).message}. The rules file was ignored; the normal approval policy applies.`;
    }
  }

  /** A rebuilt bridge brings a fresh security manager; the attempts recorded so far move to it so the saved history is never cut back. */
  private carryVerificationAttempts(next: RustCoreBridge): RustCoreBridge {
    next.getSecurityManager().restoreVerificationAttempts(this.bridge.getSecurityManager().getVerificationAttempts());
    return next;
  }

  /** Saves the verification-config attempts recorded since the last save, so a resumed session and its export still show them. */
  private syncVerificationAttempts(): void {
    const count = this.bridge.getSecurityManager().getVerificationAttempts().length;
    const rulesCount = this.commandRuleDecisions.length;
    if (count === this.persistedVerificationAttempts && rulesCount === this.persistedCommandRuleDecisions) return;
    this.persistedVerificationAttempts = count;
    this.persistedCommandRuleDecisions = rulesCount;
    this.persistProgress({ verificationConfigAttempts: true, commandRuleDecisions: true });
  }

  /** Save mid-turn progress and report whether every configured persistence sink succeeded. */
  private persistProgress(progress: { commandRuleDecisions?: boolean; verificationConfigAttempts?: boolean; messages?: boolean; unverifiedChangesPending?: boolean; changeBaseline?: ChangeBaseline | null; inferenceContextManifests?: boolean }): boolean {
    if (!this.durable || this.restoringConversation) return true;
    let saved = true;
    // Each durable save closes the active interval so a crash cannot leave unaccounted time against an explicit limit.
    if (this.objective?.execution?.taskActiveSinceMs !== undefined) trackingOf(this.objective).checkpointTaskElapsed();
    try {
      if (this.stateManager && !this.stateManager.hasTaskState(this.currentTaskId)) this.checkpointDurableState();
      else this.stateManager?.recordProgress(this.currentTaskId, {
        // The ledger travels with the conversation: steering applied as a message is also a ledger record.
        ...(progress.messages ? {
          messages: this.messages,
          findings: this.getFindings(),
          workingSet: this.refreshWorkingSet(),
          objective: this.objective ?? null,
          unverifiedChangesPending: this.hasPendingModifications,
          changeBaseline: this.changeBaseline
            ? {
                command: this.changeBaseline.command,
                failed: this.changeBaseline.failed,
                tests: this.changeBaseline.tests ? Object.fromEntries(this.changeBaseline.tests) : null,
                verifier: this.changeBaseline.verifier ? Object.fromEntries(this.changeBaseline.verifier) : null,
                ...(this.changeBaseline.verifierUnbindableReason ? { verifierUnbindableReason: this.changeBaseline.verifierUnbindableReason } : {}),
                trustedDeliverables: this.changeBaseline.trustedDeliverables,
                ...(this.changeBaseline.tddRedVerifier ? { tddRedVerifier: Object.fromEntries(this.changeBaseline.tddRedVerifier) } : {}),
                ...(this.changeBaseline.tddRedTests ? { tddRedTests: Object.fromEntries(this.changeBaseline.tddRedTests) } : {}),
                at: this.changeBaseline.at,
              }
            : (this.changeBaseline === null
              ? this.untrustedRecoveredBaseline ?? null
              : this.untrustedRecoveredBaseline ?? undefined),
        } : {}),
        ...(progress.unverifiedChangesPending !== undefined ? { unverifiedChangesPending: progress.unverifiedChangesPending } : {}),
        ...(progress.verificationConfigAttempts ? { verificationConfigAttempts: this.bridge.getSecurityManager().getVerificationAttempts() } : {}),
        ...(progress.commandRuleDecisions ? { commandRuleDecisions: this.commandRuleDecisions } : {}),
        ...(progress.inferenceContextManifests ? { inferenceContextManifests: this.inferenceContextManifests } : {}),
        ...(progress.changeBaseline !== undefined ? {
          changeBaseline: progress.changeBaseline
            ? {
                command: progress.changeBaseline.command,
                failed: progress.changeBaseline.failed,
                tests: progress.changeBaseline.tests ? Object.fromEntries(progress.changeBaseline.tests) : null,
                verifier: progress.changeBaseline.verifier ? Object.fromEntries(progress.changeBaseline.verifier) : null,
                trustedDeliverables: progress.changeBaseline.trustedDeliverables,
                ...(progress.changeBaseline.tddRedVerifier ? { tddRedVerifier: Object.fromEntries(progress.changeBaseline.tddRedVerifier) } : {}),
                ...(progress.changeBaseline.tddRedTests ? { tddRedTests: Object.fromEntries(progress.changeBaseline.tddRedTests) } : {}),
                at: progress.changeBaseline.at,
              }
            : null,
        } : {}),
      });
      this.progressSaveFailing = false;
    } catch (err: any) {
      saved = false;
      // Tolerated (the turn-end checkpoint writes the same state), but not silent: a crash before then would lose the
      // work since the last save. Said once until a save succeeds again.
      if (!this.progressSaveFailing) {
        this.progressSaveFailing = true;
        const text = `Progress could not be saved mid-turn (${redactSecrets(String(err?.message ?? err)).slice(0, 200)}); if the process stops before the turn ends, work since the last save is lost.`;
        this.turnPersistenceFailures.push(text);
        if (this.observer?.onNotice) this.observer.onNotice(text);
        else console.warn(pc.yellow(text));
      }
    }
    try {
      this.progressListener?.();
      this.sessionSaveFailing = false;
    } catch (err: any) {
      saved = false;
      // The host's session record (what /resume reads) failed: reported once until a save succeeds again.
      if (!this.sessionSaveFailing) {
        this.sessionSaveFailing = true;
        const text = `The session record could not be saved mid-turn (${redactSecrets(String(err?.message ?? err)).slice(0, 200)}); a resume would start from its last saved state.`;
        this.turnPersistenceFailures.push(text);
        if (this.observer?.onNotice) this.observer.onNotice(text);
        else console.warn(pc.yellow(text));
      }
    }
    return saved;
  }

  /**
   * Routes all durable-write failures (op start/end, baseline, plan, requirements, recovery)
   * through one path (AGT-14). Warns and records the failure in `turnPersistenceFailures`.
   */
  public reportPersistenceFailure(kind: string, err: unknown): void {
    const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200);
    let text: string;
    if (kind === "objective_budget") {
      text = `The delegated task budget could not be saved durably (${message}); no further delegated inference or tool execution is allowed.`;
      this.objectiveBudgetPersistenceFailure = text;
    } else if (kind === "operation_start" || kind === "operation_end") {
      text = `Tool operation record (${kind}) could not be written durably (${message}); crash recovery degraded.`;
    } else if (kind === "init") {
      text = `Initial durable task state was not persisted (${message}); restart recovery is unavailable until a later successful checkpoint.`;
      this.initialStatePersistenceFailure = text;
    } else if (kind === "candidate_receipt") {
      text = `The mandatory candidate validation receipt could not be saved durably (${message}); verified acceptance is unavailable.`;
      this.candidateReceiptPersistenceFailure = text;
      this.verifiedWorktreeCompletion = false;
      this.activeValidationReceipt = undefined;
    } else if (kind === "final_checkpoint") {
      text = `The turn's final task state could not be saved: ${message}`;
    } else {
      text = `Durable checkpoint (${kind}) could not be saved (${message}); if the process stops, state since last save may be lost.`;
    }
    this.turnPersistenceFailures.push(text);
    try {
      if (this.observer?.onNotice) this.observer.onNotice(text);
      else console.warn(pc.yellow(text));
    } catch {}
  }

  /** Persist only the shared objective ledger, never the subagent's temporary conversation. */
  private persistObjectiveBudget(): boolean {
    if (!this.durable) return true;
    try {
      if (!this.stateManager || !this.currentTaskId || !this.objective) throw new Error("durable objective state is unavailable");
      this.stateManager.recordProgress(this.currentTaskId, { objective: this.objective });
      return true;
    } catch (err) {
      this.reportPersistenceFailure("objective_budget", err);
      return false;
    }
  }

  /** Share the parent's ledger and durable checkpoint with an ephemeral delegated agent. */
  public inheritObjectiveBudget(parent: AutonomousAgent): void {
    if (parent.activeToolInvocationBudget) this.sharedToolInvocationBudget = parent.activeToolInvocationBudget;
    if (parent.durable && parent.objective) {
      this.sharedObjectiveBudget = {
        ledger: parent.objective,
        persist: () => parent.persistObjectiveBudget(),
      };
    }
  }

  /**
   * Gives every tool call in a recovered conversation a result: a call whose result was never recorded gets a note
   * that its outcome is unknown. Returns the tools of those calls.
   */
  private settleUnrecordedToolCalls(): string[] {
    this.lastUnsettledOperations = [];
    let last = -1;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].role === "assistant" && this.messages[i].tool_calls?.length) {
        last = i;
        break;
      }
    }
    if (last < 0) return [];
    const calls = this.messages[last].tool_calls!;
    const recorded = this.messages.slice(last + 1).filter((m) => m.role === "tool").length;
    const unsettled = calls.slice(recorded);
    for (const call of unsettled) {
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.function.name,
        content: "No result was recorded for this call: Nexus stopped before it finished or before its result was saved. Its effects, if any, are unknown; check them before relying on them.",
      });
      if (this.mayWrite(call.function.name)) {
        let parsedArgs: unknown = call.function.arguments;
        if (typeof call.function.arguments === "string") {
          try { parsedArgs = JSON.parse(call.function.arguments); }
          catch { parsedArgs = { raw: call.function.arguments }; }
        }
        this.lastUnsettledOperations.push({
          invocationId: call.id,
          toolName: call.function.name,
          argsSummary: String(call.function.arguments ?? "").slice(0, 200),
          ...(argsFingerprint(call.function.name, parsedArgs) ? { argsHash: argsFingerprint(call.function.name, parsedArgs) } : {}),
          startedAt: new Date().toISOString(),
          status: "interrupted",
          outcomeUnknown: true,
        });
      }
    }
    return unsettled.map((call) => call.function.name);
  }

  /**
   * Whether a call of `toolName` may have changed the workspace. A subagent's writes reach this agent's obligation only
   * when the child returns, so a subagent call whose outcome was not recorded may have written.
   */
  private mayWrite(toolName: string): boolean {
    const capability = this.capabilityRegistry.getByToolName(toolName);
    return toolName === "spawn_subagent" || !capability || changesWorkspace(capability);
  }

  /** Counts for the rules and memory lines of an attached interface; undefined where they are not known. */
  public getRulesSummary(): RulesSummaryCounts | undefined {
    if (!this.rulesApply()) return undefined;
    try {
      return summarizeRules(this.scopedRules.describe(this.rulesInput()));
    } catch (error) {
      if (process.env.NEXUS_DEBUG === "1") console.log(`[rules] summary unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  public getMemorySummary(): MemorySummaryCounts | undefined {
    return this.lastMemoryProjection && summarizeMemory(this.lastMemoryProjection.memory, this.lastMemoryProjection.prefix, this.memoryMirrorProblem !== undefined);
  }

  /** Memory admitted for the delegated children that are running, by dispatch number. */
  public getChildMemoryUse(dispatch: number): MemorySlotUse | undefined {
    return this.childMemoryUse.get(dispatch);
  }

  /** Why the workspace copy of the working memory is out of date, when it is. */
  public getMemoryMirrorProblem(): string | undefined {
    return this.memoryMirrorProblem;
  }

  public resetConversation(): void {
    this.hadDangerousBypass = Boolean(this.config.dangerouslyBypassApprovalsAndSandbox);
    this.bypassHistoryKnown = true;
    this.maskedObservations.clear();
    this.trimmedOutputs.clear();
    this.countedMasks.clear();
    this.workingSet = undefined;
    this.workingSetRestored = false;
    this.publishedWorkingRevision = undefined;
    this.lastMemoryProjection = undefined;
    this.lastRecordedFailureAt = undefined;
    this.scopedRules.resetCandidate();
    this.ruleBaseline = undefined;
    this.settledTurns = 0;
    this.pendingTurnMessage = undefined;
    this.resumedProviderWaits = [];
    this.approvedEgressOrigins.clear();
    this.approvedVerifiers.clear();
    // A conversation reset in this process is not a durable recovery boundary. Keep
    // the already captured baseline so a follow-up turn can verify the same pending
    // workspace changes. Disk/session recovery explicitly clears this authority in
    // recoverFromTaskState() and restoreSession(). If pending work has no trusted
    // baseline, keep it fail-closed instead of capturing one retroactively.
    let workspaceIdentityIsCurrent = true;
    try {
      this.workspacePathIdentity.assertCurrent();
    } catch {
      workspaceIdentityIsCurrent = false;
    }
    if (!workspaceIdentityIsCurrent) this.invalidateVerificationBaseline();
    const hasTrustedInMemoryBaseline = workspaceIdentityIsCurrent && this.changeBaseline !== undefined && !this.verificationBaselineInvalidated;
    if (!hasTrustedInMemoryBaseline) this.changeBaseline = undefined;
    this.verificationBaselineInvalidated = this.verificationBaselineInvalidated || (this.hasPendingModifications && !hasTrustedInMemoryBaseline);
    this.recoveredOperation = undefined;
    this.activeProviderRecovery = null;
    this.enabledToolGroups = new Set();
    this.stepNoticeStep = 0;
    this.cutResponse = undefined;
    this.objective = undefined;
    this.compactions = 0;
    this.archivedTotal = 0;
    this.committedCompactions = [];
    this.compactionProvenance = undefined;
    this.archiveForReading = [];
    this.admittedRequest = undefined;
    this.resetMemoryShedding();
    this.memoryToolObservationPaths.clear();
    const systemPrompt = this.buildSystemPrompt();
    this.messages = [withPromptProvenance({ role: "system", content: systemPrompt }, systemPrompt, this.memoryPromptProvenance)];
    this.restoreFindings(undefined);
  }

  /** Invalidate an in-memory baseline when its workspace or command boundary changes. */
  private invalidateVerificationBaseline(): void {
    this.changeBaseline = this.hasPendingModifications ? null : undefined;
    this.verificationBaselineInvalidated = this.hasPendingModifications;
    if (this.hasPendingModifications) this.verificationEvidence = undefined;
  }

  public getHistoryCount(): number {
    return this.messages.length;
  }

  public getUi(): TerminalUI {
    return this.ui;
  }

  public setObserver(observer: AgentObserver | undefined): void {
    this.observer = observer;
  }

  public addObserver(observer: AgentObserver | undefined): void {
    if (!observer) return;
    const previous = this.observer;
    if (!previous) {
      this.observer = observer;
      return;
    }
    const combined: Record<string, unknown> = { ...previous };
    for (const [key, next] of Object.entries(observer)) {
      const current = combined[key];
      combined[key] = typeof current === "function" && typeof next === "function"
        ? (...args: unknown[]) => {
            current.apply(previous, args);
            next.apply(observer, args);
          }
        : next;
    }
    this.observer = combined as AgentObserver;
  }

  public getObserver(): AgentObserver | undefined {
    return this.observer;
  }

  public getCompletionSummary(): { summary: string; notes?: string } | undefined {
    return this.completionSummary;
  }

  public getConfig(): HarnessConfig {
    return this.config;
  }

  public getWorkspacePathIdentity(): WorkspacePath {
    return this.workspacePathIdentity;
  }

  /** A bounded, content-free candidate identity for revalidating recorded repository context. */
  public getWorkspaceContextFingerprintResult(): { fingerprint?: string; unavailableReason?: WorkspaceGitSafetyReason } {
    const safety = inspectWorkspaceGitSafety(this.config.workspace);
    if (!safety.safe) return { unavailableReason: safety.reason };
    try {
      return { fingerprint: computeCandidateIdentitySync(this.config.workspace, { maxEntries: 4096, maxTotalBytes: 16 * 1024 * 1024 }).candidateId };
    } catch {
      // Unknown is safer than presenting an old repository observation as current.
      return { unavailableReason: "fingerprint_failed" };
    }
  }

  /** Backward-compatible fingerprint accessor; callers needing an explanation use the result form. */
  public getWorkspaceContextFingerprint(): string | undefined {
    return this.getWorkspaceContextFingerprintResult().fingerprint;
  }

  /** Judges, once per workspace, whether the session STARTED in a linked worktree the agent had already worked in. */
  private judgeReceiptBaselineOnce(): void {
    if (this.receiptBaselineJudged) return;
    this.receiptBaselineJudged = true;
    this.receiptBaselineUntrusted = this.linkedWorktreeStartsDirty();
  }

  /**
   * Whether the workspace is a linked worktree that either holds uncommitted work or cannot be certified (a nested
   * repository, a hidden edit, a dirty submodule). Fails closed there; a plain checkout or a non-repository is "no".
   */
  private linkedWorktreeStartsDirty(): boolean {
    const workspace = this.config.workspace;
    if (verifyCheckout(workspace).reason) return true; // a tampered pointer or a planted repository: not a plain checkout
    let real: string;
    try { real = fs.realpathSync(workspace); } catch { return false; }
    // A registered linked worktree whose `.git` entry is missing or replaced is not a plain checkout either.
    if (!fs.existsSync(path.join(real, ".git")) && replacedWorktreeReason(real)) return true;
    let linked = false;
    try {
      const entry = currentEntry(openRepo(workspace));
      linked = Boolean(entry && !entry.isMain);
    } catch (err) {
      return !(err instanceof NotARepositoryError); // a refusal or any other failure is not "no repository"
    }
    if (!linked) return false;
    try { const state = captureVerificationState(workspace); return state === undefined || state.dirty; } catch { return true; }
  }

  /** True outside a worktree-isolated task, or inside a named linked worktree: where a verification receipt may be recorded. */
  private isRecordableWorktree(): boolean {
    return !this.activeWorktree ||
      (this.activeWorktree.kind === "named" && this.worktreeManager.isLinkedWorktree(this.activeWorktree.worktreePath));
  }

  public setWorkspace(newWorkspace: string): void {
    if (this.inheritedWorktreeScope && path.resolve(newWorkspace) !== path.resolve(this.inheritedWorktreeScope.workspace)) {
      throw new Error("Cannot change workspace outside the inherited worktree authority.");
    }
    // A named worktree that an explicit `nexus worktree merge` removed is no longer a binding: the session has to be
    // able to leave it for the branch it was merged into.
    if (this.activeWorktree?.kind === "named" && !fs.existsSync(this.activeWorktree.worktreePath)) {
      this.activeWorktree = undefined;
      this.originalWorkspace = undefined;
    }
    if (this.activeWorktree && !this.managedWorktreeWorkspaceSwitch) {
      throw new Error("Cannot switch workspaces while a speculative worktree is unresolved; merge or discard it first.");
    }
    const selectedWorkspace = WorkspacePath.fromSelectedWorkspace(path.resolve(newWorkspace));
    let currentWorkspaceIdentityIsValid = true;
    try {
      this.workspacePathIdentity.assertCurrent();
    } catch {
      currentWorkspaceIdentityIsValid = false;
    }
    if (!currentWorkspaceIdentityIsValid || selectedWorkspace.value !== this.workspacePathIdentity.value) {
      this.invalidateVerificationBaseline();
      this.receiptBaselineJudged = false; // another workspace: judged afresh at its first baseline (re-selecting the same directory keeps both)
      this.receiptBaselineUntrusted = false;
    }
    try {
      this.primaryWorkspacePathIdentity.assertCurrent();
    } catch {
      // The directory this session started in is gone or was replaced: an explicit selection of a live directory
      // (the same path recreated, or the branch a named worktree was merged into) rebinds persistence to it, so
      // checkpoints and session saves keep validating. The verifier baseline stays invalidated by the check above.
      this.primaryWorkspacePathIdentity = selectedWorkspace;
    }
    const readOnly = this.isReadOnly();
    this.bridge.shutdown();
    this.mcpManager.shutdownAll();
    this.workspacePathIdentity = selectedWorkspace;
    this.stateManager.setWorkspacePaths(
      this.workspacePathIdentity.value === this.primaryWorkspacePathIdentity.value
        ? [this.primaryWorkspacePathIdentity]
        : [this.primaryWorkspacePathIdentity, this.workspacePathIdentity]
    );
    this.config.workspace = newWorkspace;
    reloadRulesConfigForWorkspace(this.config);
    this.bridge = this.carryVerificationAttempts(new RustCoreBridge(
      this.config.workspace,
      this.config.shell,
      this.config.coreBinaryPath,
      this.config.dryRun,
      readOnly,
      this.bridgeSandboxSetting(),
      Boolean(this.activeWorktree) || Boolean(this.inheritedWorktreeScope?.requireSandbox),
    ));
    this.applyReadOnlyAuthority(readOnly);
    // During an internally managed isolation switch, retain the manager bound
    // to the selected original workspace; the active checkout is only a
    // specimen worktree, not the repository manager's authority root.
    if (!this.managedWorktreeWorkspaceSwitch) this.worktreeManager = new WorktreeManager(newWorkspace);
    this.hybridSearch = new HybridSearchEngine(newWorkspace, this.client);
    this.gateEmbeddings();
    this.synthesizer = new SynthesizerEngine(newWorkspace, (command) => this.bridge.executeTool("run_command", { command, timeout_secs: 120 }));
    this.browser = new BrowserDriver(newWorkspace);
    this.knowledge = new KnowledgeGraph(newWorkspace, { readOnly });
    this.sessionDiff.setWorkspace(newWorkspace);
    this.engineeringReviewStore?.setWorkspace(newWorkspace);
    this.bridge.getConcurrencyCoordinator().setSessionId(this.sessionDiff.getSessionId());
    this.resetExtensibilityAttempt();
    this.setupSpineHandlers();
    this.resetConversation();
  }

  public setShell(newShell: string): void {
    if (newShell !== this.config.shell) this.invalidateVerificationBaseline();
    const readOnly = this.isReadOnly();
    this.bridge.shutdown();
    this.config.shell = newShell;
    this.bridge = this.carryVerificationAttempts(new RustCoreBridge(
      this.config.workspace,
      this.config.shell,
      this.config.coreBinaryPath,
      this.config.dryRun,
      readOnly,
      this.bridgeSandboxSetting(),
      Boolean(this.activeWorktree) || Boolean(this.inheritedWorktreeScope?.requireSandbox),
    ));
    this.applyReadOnlyAuthority(readOnly);
    this.setupSpineHandlers();
    this.resetConversation();
  }

  /**
   * The shell bridge built at startup knows nothing of the worktree binding: re-create it with the worktree's sandbox
   * requirement. For a session that already stands in the worktree, where switching workspaces (which does this and
   * more) would also reset the conversation and objective.
   */
  private rebuildBridgeForIsolation(): void {
    const readOnly = this.isReadOnly();
    this.bridge.shutdown();
    this.bridge = this.carryVerificationAttempts(new RustCoreBridge(
      this.config.workspace,
      this.config.shell,
      this.config.coreBinaryPath,
      this.config.dryRun,
      readOnly,
      this.bridgeSandboxSetting(),
      Boolean(this.activeWorktree) || Boolean(this.inheritedWorktreeScope?.requireSandbox),
    ));
    this.bridge.setVerifierTimeoutSecs(this.config.verifierTimeoutSecs);
    this.bridge.setAuthoritativeVerifierCommand(this.config.authoritativeVerifierCommand);
    this.applyReadOnlyAuthority(readOnly);
    this.setupSpineHandlers();
  }

  private bridgeSandboxSetting(): boolean | string | undefined {
    if (!this.activeWorktree) return this.config.sandbox;
    if (!this.config.sandbox || this.config.sandbox === "none") return "auto";
    return this.config.sandbox;
  }

  private switchWorktreeWorkspace(workspace: string): void {
    this.managedWorktreeWorkspaceSwitch = true;
    try {
      this.setWorkspace(workspace);
    } finally {
      this.managedWorktreeWorkspaceSwitch = false;
    }
  }

  /**
   * Switches the inference connection for every role (main, planner, coder) in place: an explicit operator selection,
   * like /model. The new connection keeps this session's task, session and information-flow boundary. Embedding-backed
   * search stays on its original connection (embeddings are never sent to cloud providers).
   */
  public setInferenceTarget(target: {
    provider?: string;
    endpoint: string;
    model: string;
    apiKey?: string;
    credentialOrigin?: string;
    authorizedDisclosureOrigins?: string[];
  }): void {
    const previous = this.client;
    const hadRoleRoutes = Boolean(Object.keys(this.config.roleRoutes ?? {}).length);
    // Limits, timeouts and pins belong to a server: the target gets its own, or none.
    const current = serverSettingsFor(this.config, target.endpoint);
    const saved = savedServerSettings(target.provider, target.endpoint);
    // The saved settings hold no pin, so one that this session set for the server is kept.
    const serverSettings = saved ? { ...saved, tlsPinnedFingerprint256: current.tlsPinnedFingerprint256 } : current;
    Object.assign(this.config, {
      provider: target.provider,
      endpoint: target.endpoint,
      model: target.model,
      apiKey: target.apiKey,
      credentialOrigin: target.credentialOrigin,
      authorizedDisclosureOrigins: target.authorizedDisclosureOrigins ?? this.config.authorizedDisclosureOrigins,
      fallbackEndpoints: target.provider ? undefined : this.config.fallbackEndpoints,
      roleRoutes: undefined,
    });
    replaceServerSettings(this.config, serverSettings);
    const next = new LocalLlmClient(this.config, { boundary: previous.getBoundary(), taskId: previous.getTaskId(), sessionId: previous.getSessionId() });
    this.client = next;
    this.roleClients.clear();
    if (hadRoleRoutes && this.objective) invalidateContextEvidence(this.objective, "inference route changed during the session; prior context evidence requires revalidation");
    this.plannerClient = next;
    this.coderClient = next;
    this.cognitiveRoutingEnabled = false;
    this.bindFastModel();
  }

  /** Runs the roles that the operator left free on the gateway's fast model, or on the main one when it has none. */
  private bindFastModel(): void {
    const before = this.config.roleRoutes;
    const routes = withFastModelRoutes(before, this.config, this.config.fastModel);
    this.config.roleRoutes = Object.keys(routes).length ? routes : undefined;
    for (const role of new Set([...Object.keys(before ?? {}), ...Object.keys(routes)]) as Set<ModelRoutingRole>) {
      if (this.roleClients.has(role) && routes[role]?.revision === before?.[role]?.revision) continue;
      const client = createRoleClient(this.config, role);
      if (client) this.roleClients.set(role, client);
      else this.roleClients.delete(role);
    }
  }

  public setModel(newModel: string): void {
    // A model chosen now (/model) is never replaced by a deferred or in-flight detection.
    this.modelDetectionDeferred = false;
    this.config.model = newModel;
    this.client.setModel(newModel);
    // In planner/coder mode an explicit /model choice applies to both tiers.
    if (this.plannerClient !== this.client) this.plannerClient.setModel(newModel);
    if (this.coderClient !== this.client) this.coderClient.setModel(newModel);
  }

  /**
   * Session token totals. `prompt` sums the input tokens of every inference request (each request re-sends the whole
   * context, so it grows with steps × context size); `reportedRequests` counts requests whose numbers came from the
   * provider's usage report, `estimatedRequests` those estimated locally because the connection reported none.
   */
  private totalTokens = { prompt: 0, completion: 0, total: 0, requests: 0, reportedRequests: 0, estimatedRequests: 0 };

  public getTokenStats() {
    return this.totalTokens;
  }

  public getObjective(): ObjectiveLedger | undefined {
    return this.objective;
  }

  public getSessionDiffTracker(): SessionDiffTracker {
    return this.sessionDiff;
  }

  public getEngineeringReviewStore(): EngineeringReviewStore {
    if (!this.engineeringReviewStore) {
      this.engineeringReviewStore = new EngineeringReviewStore(
        this.config.workspace,
        this.sessionDiff.getSessionId(),
        this.sessionsDirOverride,
      );
    }
    return this.engineeringReviewStore;
  }

  /** Build a diff review snapshot with live-reconciled independent engineering review annotations. */
  public buildAnnotatedDiffSnapshot(
    scope: DiffReviewScope = "session",
    options: { busy?: boolean; turnId?: string; refreshed?: boolean; writeArtifact?: boolean } = {},
  ): SessionDiffReviewSnapshot {
    const reviewCtx = this.getDiffReviewContext();
    const snapshot = this.sessionDiff.buildReviewSnapshot(scope, {
      ...options,
      requirements: reviewCtx.requirements,
      validation: reviewCtx.validation,
    });
    if (scope === "session") {
      try {
        const feedback = listHunkFeedback(this.config.workspace, this.sessionDiff);
        snapshot.hunkFeedback = { ...feedback, anchors: feedback.anchors.map(({ id, path, index }) => ({ id, path, index })) };
      } catch { /* Hunk actions require a provable Git candidate and protected journal. */ }
    }
    const engineeringReview = this.getEngineeringReviewStore().buildDiffAnnotationSummary(snapshot);
    if (engineeringReview) {
      snapshot.engineeringReview = engineeringReview;
      if (options.writeArtifact && snapshot.snapshotPath) {
        try {
          writePrivateFile(snapshot.snapshotPath, JSON.stringify(snapshot));
        } catch {}
      }
    }
    if (options.writeArtifact && snapshot.snapshotPath) {
      writePrivateFile(snapshot.snapshotPath, JSON.stringify(snapshot));
    }
    return snapshot;
  }

  /** Invalidate current proof after an approved hunk write, including when undo restores old bytes. */
  public noteHunkMutation(): void {
    this.mutationSeq++;
    if (this.objective) {
      invalidateVerified(this.objective, "Hunk edit changed the workspace");
      invalidateValidationChecks(this.objective, "Hunk edit changed the workspace");
      invalidateContextEvidence(this.objective, "Hunk edit changed the workspace");
    }
    this.setUnverifiedChanges(true);
    this.verificationEvidence = undefined;
    this.activeValidationReceipt = undefined;
    this.candidateTracker.invalidateReceipts("Hunk edit changed the workspace");
    reloadRulesConfigForWorkspace(this.config);
    const reserves = this.getContextReserves();
    const rules = resolveTrustedProjectRules(this.config.workspace, undefined, {
      ...(this.config.rules ? { rules: this.config.rules } : {}),
      readOnly: Boolean(this.config.readOnly),
      availableInputTokens: Math.max(0, this.contextLimit() - reserves.total),
      ...(this.config.rulesStage ? { stage: this.config.rulesStage } : {}),
    });
    if (rules.contextLimitReached) throw new RulesContextLimitError(rules.warnings);
  }

  /** Run an independent, read-only, policy-isolated engineering review over the current change. */
  public async runEngineeringReview(options: {
    scope?: DiffReviewScope;
    selectedFiles?: readonly string[];
    reviewerTarget?: Partial<ReviewEndpointIdentity>;
    required?: boolean;
    force?: boolean;
    signal?: AbortSignal;
    unverifiedImplementationSummary?: string;
  } = {}): Promise<EngineeringReviewReport> {
    const scope = options.scope ?? "session";
    const snapshot = this.buildAnnotatedDiffSnapshot(scope);
    const limits = this.effectiveLimits();
    const configWithLimits: HarnessConfig = {
      ...this.config,
      contextLimit: limits.contextLimit,
      completionReserveTokens: limits.outputAllowance,
    };
    const report = await runIndependentEngineeringReview({
      workspace: this.config.workspace,
      config: configWithLimits,
      snapshot,
      selectedFiles: options.selectedFiles,
      objective: this.objective,
      contextLedger: this.objective?.context,
      unverifiedImplementationSummary: options.unverifiedImplementationSummary,
      reviewerTarget: options.reviewerTarget,
      required: options.required,
      force: options.force,
      signal: options.signal,
      store: this.getEngineeringReviewStore(),
      createReviewerAgent: (opts) => new AutonomousAgent(opts.config, this.depth + 1, {
        durable: false,
        delegatedToolAllowList: opts.delegatedToolAllowList,
        delegatedAuthorityGrants: opts.delegatedAuthorityGrants,
        isolatedSystemPrompt: opts.isolatedSystemPrompt,
        disableExtensions: opts.disableExtensions,
        isolatedReviewer: opts.isolatedReviewer,
      }),
    });
    if (this.objective && this.durable) {
      try { this.checkpointDurableState(); } catch {}
    }
    return report;
  }

  /** Bind the durable session diff ledger to the active session ID and sessions directory. */
  public bindSessionDiff(sessionId: string, sessionsDir?: string): void {
    if (sessionsDir) this.sessionsDirOverride = sessionsDir;
    const resolvedDir = sessionsDir ?? this.sessionsDirOverride ?? defaultSessionsDir();
    this.approvalSink = {
      sessionId,
      sessionsDir: resolvedDir,
      seq: this.approvalSink?.sessionId === sessionId ? this.approvalSink.seq : 0,
    };
    this.sessionDiff.rebind(sessionId, sessionsDir);
    this.engineeringReviewStore?.rebind(sessionId, sessionsDir);
    this.bridge.getConcurrencyCoordinator().setSessionId(sessionId, sessionsDir);
    this.sessionTurnSeq = Math.max(this.sessionTurnSeq, this.sessionDiff.getTurnCount());
  }

  /** Record a Nexus-initiated file edit into the durable per-session diff ledger. */
  public recordSessionFileEdit(input: {
    callId: string;
    tool: string;
    filePath: string;
    before?: FileSnapshot;
    after?: FileSnapshot;
    change: FileChange;
  }): void {
    const turnId = `turn-${Math.max(1, this.sessionTurnSeq)}`;
    this.sessionDiff.recordEdit({
      turnId,
      callId: input.callId,
      tool: input.tool,
      filePath: input.filePath,
      before: input.before,
      after: input.after,
      change: input.change,
    });
  }

  /** Live objective requirements and validation verdict bound to the current session state. */
  public getDiffReviewContext(): { requirements: ReviewRequirementItem[]; validation: ReviewValidationSummary } {
    const requirements: ReviewRequirementItem[] = (this.objective?.requirements ?? []).map((r) => ({
      id: r.id,
      status: r.status,
      text: r.text,
    }));

    const receipt = this.activeValidationReceipt;
    const latestAttempt = this.objective?.verification?.at(-1);
    const staleAfterEdit = this.hasUnverifiedChanges();

    if (receipt) {
      const verdict: ReviewValidationSummary["verdict"] =
        receipt.status === "PASSED"
          ? (staleAfterEdit ? "UNVERIFIED" : "VERIFIED")
          : receipt.status === "INVALIDATED"
            ? "UNVERIFIED"
            : "BLOCKED";
      return {
        requirements,
        validation: {
          verdict,
          command: receipt.verifierCommand,
          receiptId: receipt.receiptId,
          validatedAt: receipt.timestamp,
          staleAfterEdit,
          detail: receipt.status === "PASSED" && staleAfterEdit
            ? "Files were modified after the last passing validation receipt."
            : `Receipt status: ${receipt.status} (exit ${receipt.exitCode}).`,
        },
      };
    }

    if (latestAttempt) {
      const passed = latestAttempt.status === "PASSED";
      const verdict: ReviewValidationSummary["verdict"] = passed
        ? (staleAfterEdit ? "UNVERIFIED" : "VERIFIED")
        : "BLOCKED";
      return {
        requirements,
        validation: {
          verdict,
          command: latestAttempt.command,
          validatedAt: latestAttempt.at,
          staleAfterEdit,
          detail: passed && staleAfterEdit
            ? "Workspace changed after the last passing verifier run."
            : `Last verifier run: ${latestAttempt.status}.`,
        },
      };
    }

    const turnVerif = this.lastTurnResult?.verification;
    if (turnVerif) {
      const verdict: ReviewValidationSummary["verdict"] =
        turnVerif.status === "PASSED"
          ? (staleAfterEdit ? "UNVERIFIED" : this.lastTurnResult?.outcome === "REGRESSION_FREE" ? "REGRESSION_FREE" : "VERIFIED")
          : turnVerif.status === "FAILED" || turnVerif.status === "TIMED_OUT"
            ? "BLOCKED"
            : "UNVERIFIED";
      return {
        requirements,
        validation: {
          verdict,
          command: turnVerif.command,
          staleAfterEdit,
          detail: `Verifier status: ${turnVerif.status}.`,
        },
      };
    }

    return {
      requirements,
      validation: {
        verdict: this.sessionDiff.hasSessionEdits() || staleAfterEdit ? "UNVERIFIED" : "NONE",
        staleAfterEdit,
        detail: this.sessionDiff.hasSessionEdits() ? "No verifier run recorded for the current session changes." : undefined,
      },
    };
  }

  private validationCommandManager?: ValidationCommandManager;

  /** Returns the durable long-running validation command manager for this agent (V132-13). */
  public getValidationCommandManager(): ValidationCommandManager {
    if (!this.validationCommandManager) {
      this.validationCommandManager = new ValidationCommandManager({
        tracker: this.candidateTracker,
      });
    }
    return this.validationCommandManager;
  }

  public getEffectiveSandboxSetting(): boolean | string | undefined {
    return this.bridgeSandboxSetting();
  }

  /**
   * Builds a policy-enforcing authorizer for validation commands that routes through
   * read-only checks, AuthorityAdmissionEngine, CS-8 egress quarantine, managed policy,
   * operator command rules, and ApprovalPolicy (never expands privileges).
   */
  public createValidationCommandAuthorizer(confirmHandler?: ConfirmHandler): CommandAuthorizer {
    return async (req) => {
      if (this.isReadOnly() || this.config.dryRun) {
        return {
          allowed: false,
          reason: this.config.dryRun
            ? "Dry-run mode forbids executing validation commands."
            : "Read-only mode forbids executing validation commands.",
        };
      }
      const authority = await this.authorityEngine.admit(
        {
          toolName: "run_command",
          args: { command: req.command, cwd: req.cwd },
          actor: "agent",
          executionDomain: "agent_orchestration",
        },
        {
          invocationId: `val-${Date.now().toString(36)}`,
          sessionId: this.currentTaskId ?? "session",
          taskId: this.currentTaskId ?? undefined,
          workspaceRoot: this.config.workspace,
          readOnly: this.isReadOnly(),
        },
      );
      if (!authority.admitted) {
        return { allowed: false, reason: authority.reason || "Denied by authority admission policy." };
      }
      const sec = this.bridge.getSecurityManager();
      const managed = sec.getEffectivePolicy();
      const managedDecision = decideManagedCommand(managed, splitSubcommands(req.command));
      if (managedDecision.decision === "forbidden") {
        return { allowed: false, reason: managedDecision.message || "Denied by managed command policy." };
      }
      const opVerdict = decideCommand(this.commandRules, req.command);
      if (opVerdict && opVerdict.decision === "forbidden") {
        return { allowed: false, reason: `Denied by operator command rule #${opVerdict.rule.index}.` };
      }
      try {
        const egress = inspectOutbound("run_command", { command: req.command, cwd: req.cwd }, {
          workspace: this.config.workspace,
          policy: sec.getPolicy().egressInspector,
          forceExternal: false,
        });
        if (!egress.allowed) {
          return { allowed: false, reason: egress.reason || "Denied by CS-8 egress quarantine." };
        }
      } catch (err: any) {
        return { allowed: false, reason: `Egress inspection failed closed: ${err?.message ?? String(err)}` };
      }
      const approved = await this.ensureVerifierApproved(req.command, confirmHandler, "validation check");
      if (!approved) {
        return { allowed: false, reason: `Validation command '${req.command}' was not approved.` };
      }
      return { allowed: true };
    };
  }

  /**
   * Derives the honest 6-state TaskCompletionReport combining the durable task contract,
   * live workspace staleness reconciliation, in-flight operations, and 4-class diff provenance (V132-13).
   */
  public getTaskCompletionReport(reconcileLive = true): TaskCompletionReport | undefined {
    if (!this.objective) return undefined;
    let diffSnapshot = undefined;
    try {
      const working = this.sessionDiff.buildReviewSnapshot("working");
      diffSnapshot = working.errors.length > 0 ? this.sessionDiff.buildReviewSnapshot("session") : working;
    } catch {
      try {
        diffSnapshot = this.sessionDiff.buildReviewSnapshot("session");
      } catch {}
    }
    return deriveTaskCompletionReport({
      ledger: this.objective,
      workspace: this.config.workspace,
      taskId: this.currentTaskId ?? undefined,
      sessionId: this.currentTaskId ?? undefined,
      currentOperation: this.unresolvedOperation,
      lastTurn: this.lastTurnResult ?? null,
      diffSnapshot,
      reconcileLive,
      tracker: this.candidateTracker,
    });
  }

  /**
   * Runs staged, repository-grounded context discovery under the agent's canonical
   * CapabilityPosture, workspace confinement, and untrusted-content rules (V132-14).
   */
  public async discoverContext(
    query: string,
    opts: {
      maxTokens?: number;
      maxFilesScanned?: number;
      criteriaIds?: string[];
      lspProvider?: LspDiscoveryProvider;
    } = {},
  ): Promise<{ context: TaskContextLedger; map: ContextEvidenceMap }> {
    const posture = this.getCapabilityPosture();
    const sec = this.bridge.getSecurityManager();
    let diffSnapshot = undefined;
    try {
      const working = this.sessionDiff.buildReviewSnapshot("working");
      diffSnapshot = working.errors.length > 0 ? this.sessionDiff.buildReviewSnapshot("session") : working;
    } catch {
      try {
        diffSnapshot = this.sessionDiff.buildReviewSnapshot("session");
      } catch {}
    }

    // Bridge-backed LSP provider is only passed when an explicit override isn't supplied;
    // discoverRepositoryContext still gates invocation through evaluateCapabilityAvailability(posture).
    const defaultLspProvider: LspDiscoveryProvider = {
      definition: async (file, line, character) => {
        const res = await this.bridge.executeTool("lsp_definition", { path: file, line, character });
        if (!res.success || !res.output) {
          throw new Error(res.error || "LSP definition unavailable");
        }
        const parsed = JSON.parse(res.output);
        if (!Array.isArray(parsed)) return [];
        return parsed
          .filter((item: any) => item && typeof item.file === "string" && typeof item.line === "number" && !item.external)
          .map((item: any) => ({ file: item.file, line: item.line, endLine: item.endLine }));
      },
    };

    const result = await discoverRepositoryContext({
      workspace: this.config.workspace,
      query,
      criteriaIds: opts.criteriaIds,
      posture,
      lspProvider: opts.lspProvider ?? defaultLspProvider,
      isPathProtected: (p) => sec.isPathProtected(p).protected,
      maxTokens: opts.maxTokens,
      maxFilesScanned: opts.maxFilesScanned,
      ledger: this.objective,
      diffSnapshot,
    });
    if (this.objective && this.durable && this.stateManager && this.currentTaskId) {
      try {
        this.persistProgress({});
      } catch {}
    }
    return result;
  }

  /**
   * Builds the current task-scoped ContextEvidenceMap with live freshness reconciliation,
   * V132-12 file provenance, and V132-13 validation check traceability (V132-14).
   */
  public getContextEvidenceMap(reconcileLive = true): ContextEvidenceMap | undefined {
    const ctx = this.objective?.context;
    if (!ctx) return undefined;
    let diffSnapshot = undefined;
    try {
      const working = this.sessionDiff.buildReviewSnapshot("working");
      diffSnapshot = working.errors.length > 0 ? this.sessionDiff.buildReviewSnapshot("session") : working;
    } catch {
      try {
        diffSnapshot = this.sessionDiff.buildReviewSnapshot("session");
      } catch {}
    }
    return buildContextEvidenceMap({
      context: ctx,
      workspace: this.config.workspace,
      diffSnapshot,
      validationChecks: this.objective?.validationChecks,
      reconcileLive,
    });
  }

  /**
   * Applies an explicitly persisted operation-level increase to this objective's tool cap. The execution tracker is
   * retained; if prior dispatch history is missing, widening is refused before the next model or tool dispatch.
   */
  public applyOperationToolInvocationCap(limit: number): boolean {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TOOL_INVOCATIONS) {
      throw new Error(`Invalid operation tool-dispatch cap: expected an integer from 1 to ${MAX_TOOL_INVOCATIONS}.`);
    }
    const ledger = this.objective;
    if (!ledger || (ledger.continuation.maxToolInvocations ?? 0) >= limit) return false;
    const fresh = !ledger.execution && this.messages.length === 1;
    if (!fresh && ledger.execution?.toolInvocationHistoryComplete !== true) {
      throw new Error("Cannot raise this unit's saved tool-dispatch cap because prior tool history is incomplete.");
    }
    const previousLimit = ledger.continuation.maxToolInvocations;
    ledger.continuation.maxToolInvocations = limit;
    try {
      this.checkpointDurableState("operator raised the operation tool-dispatch cap");
      const saved = this.stateManager.loadTaskState(this.currentTaskId).objective;
      if (saved?.continuation.maxToolInvocations !== limit) {
        throw new Error("The raised tool-dispatch cap was not durably persisted; refusing to continue.");
      }
    } catch (error) {
      // A failed checkpoint must not leave this live agent able to dispatch with an unconfirmed increase.
      ledger.continuation.maxToolInvocations = previousLimit;
      throw error;
    }
    return true;
  }

  /**
   * Seeds a fresh durable role task with its parent goal's acceptance ledger before its first turn. This preserves the
   * normal constructor-captured workspace baseline; restoring a session here would deliberately invalidate it.
   */
  public initializeFreshObjectiveLedger(ledger: ObjectiveLedger): void {
    if (!this.durable || this.objective || this.messages.length !== 1 || this.messages[0]?.role !== "system") {
      throw new Error("an objective ledger can only seed a fresh durable task before its first turn");
    }
    if (
      ledger.version !== LEDGER_VERSION ||
      typeof ledger.objective !== "string" || !ledger.objective.trim() ||
      !Array.isArray(ledger.requirements) ||
      createLedger(ledger.objective, ledger.startedAt).objectiveSha256 !== ledger.objectiveSha256
    ) {
      throw new Error("cannot seed a task with an invalid objective ledger");
    }
    const seeded = structuredClone(ledger);
    this.objective = seeded;
    try {
      this.checkpointDurableState("parent objective ledger seeded before first turn");
      const persisted = this.stateManager.loadTaskState(this.currentTaskId).objective;
      if (!persisted || JSON.stringify(persisted) !== JSON.stringify(seeded)) {
        throw new Error("the seeded objective ledger was not durably persisted");
      }
    } catch (error) {
      this.objective = undefined;
      throw error;
    }
  }

  /** What `prompt` would do to the tracked objective if submitted now (for the host's notice before the turn). */
  public objectiveDecision(prompt: string): { kind: "new" | "amend"; unresolved: number } {
    const ledger = this.objective;
    if (!this.durable || !ledger || isNewObjective(ledger, prompt)) return { kind: "new", unresolved: 0 };
    return { kind: "amend", unresolved: gatingRequirements(ledger).filter((r) => !requirementDone(r)).length };
  }

  /** The operator abandons the tracked objective (`/requirements clear`); the next message starts a new one. */
  public clearObjective(): ObjectiveLedger | undefined {
    const previous = this.objective;
    this.objective = undefined;
    return previous;
  }

  /**
   * How complete `getMessages()` is as a history of this conversation, and which compactions this record commits: a
   * reader takes from the archive only the originals of those compactions (core/durable_file.ts).
   */
  public getHistoryCompleteness(): { complete: boolean; compactions: number; archivedMessages: number; committedCompactions: string[] } {
    return { complete: this.compactions === 0, compactions: this.compactions, archivedMessages: this.archivedTotal, committedCompactions: [...this.committedCompactions] };
  }

  /**
   * Resumes a saved conversation: messages, objective (with its execution tracking), findings, the compaction record,
   * and the archived originals of the compactions that record committed. Returns what the operator should know about
   * the archive (interrupted compactions set aside, torn lines, missing originals), or undefined when it is whole.
   */
  public restoreConversation(
    session: {
      messages: ChatMessage[];
      sandbox_mode?: "dangerously_bypassed";
      settledTurns?: number;
      contextInventory?: { settledTurns?: number };
      unverifiedChangesPending?: boolean;
      objective?: ObjectiveLedger | null;
      findings?: readonly string[] | null;
      history?: any;
      providerRecovery?: DurableTaskState["providerRecovery"];
      operation?: DurableTaskState["operation"];
      changeBaseline?: DurableTaskState["changeBaseline"];
      currentOperation?: DurableTaskState["currentOperation"];
      unresolvedOperations?: DurableTaskState["unresolvedOperations"];
      decisionHistory?: DurableTaskState["decisionHistory"];
      lastTurn?: TurnResult | null;
      workingSet?: DurableTaskState["workingSet"];
      verificationConfigAttempts?: DurableTaskState["verificationConfigAttempts"];
      commandRuleDecisions?: DurableTaskState["commandRuleDecisions"];
      model?: string;
      endpoint?: string;
    },
    readArchive: (committed?: ReadonlySet<string>) => ArchiveRead<ChatMessage>,
  ): string | undefined {
    this.restoreSettledTurns(session);
    // Nothing is saved until the whole record is restored: a save part-way (restoreSession marks changes pending)
    // would write the session record without its last turn, history or model, poorer than the one being restored.
    this.restoringConversation = true;
    try {
      this.hadDangerousBypass = Boolean(this.config.dangerouslyBypassApprovalsAndSandbox || session.sandbox_mode === "dangerously_bypassed");
      this.bypassHistoryKnown = true;
      this.rememberResumedProviderWait(session.lastTurn);
      this.adoptRecordedModel(session.model, session.endpoint);
      const committedIds: string[] = Array.isArray(session.history?.committedCompactions) ? session.history.committedCompactions.filter((id: unknown): id is string => typeof id === "string") : [];
      const committed = Array.isArray(session.history?.committedCompactions) ? new Set<string>(committedIds) : undefined;
      const read = readArchive(committed);
      // CX-2: check each compaction against its record; if the latest one's own output is damaged and the archive is
      // verified, resume from the full transcript instead.
      const audit = auditCompactionsOnResume(session.messages, read, committedIds);
      this.restoreSession(audit.fullTranscript ?? session.messages, session.unverifiedChangesPending, session.objective, session.findings, session);
      this.restoreHistory(audit.fullTranscript ? { ...session.history, compactions: 0, archivedMessages: 0, committedCompactions: [] } : session.history);
      this.bridge.getSecurityManager().restoreVerificationAttempts(session.verificationConfigAttempts);
      this.persistedVerificationAttempts = session.verificationConfigAttempts?.length ?? 0;
      this.commandRuleDecisions = Array.isArray(session.commandRuleDecisions) ? [...session.commandRuleDecisions] : [];
      this.persistedCommandRuleDecisions = this.commandRuleDecisions.length;
      this.restoreArchive(audit.trustedArchive);
      const described = describeArchiveRead(read);
      return [described, ...audit.notes].filter(Boolean).join(" ") || undefined;
    } finally {
      this.restoringConversation = false;
    }
  }

  /** Restores the compaction record of a resumed conversation (its saved `history`), so completeness stays truthful. */
  public restoreHistory(history: { compactions?: number; archivedMessages?: number; committedCompactions?: string[] } | null | undefined): void {
    this.compactions = typeof history?.compactions === "number" ? history.compactions : 0;
    this.archivedTotal = typeof history?.archivedMessages === "number" ? history.archivedMessages : 0;
    this.committedCompactions = Array.isArray(history?.committedCompactions) ? history!.committedCompactions.filter((id) => typeof id === "string") : [];
  }

  /** Where compaction archives replaced originals before committing (the host's session archive). */
  public setArchiveSink(sink: ((compactionId: string, messages: ChatMessage[], record?: CompactionRecord) => void) | undefined): void {
    this.archiveSink = sink;
  }

  /**
   * Operator steering for the running turn. Queued now, applied once at the next step boundary (never mid-tool), and
   * reported through `onSteering`. Returns why it was not queued: no turn running, cancellation already requested,
   * or an id seen before (a resend is not applied twice).
   */
  public queueSteering(id: string, text: string): { status: "queued" | "duplicate" | "no_active_turn" | "conflict"; requirements?: string[]; held?: boolean } {
    const turn = this.activeTurn;
    const ledger = this.objective;
    if (!turn || turn.cancelRequestedAt || turn.closing || !ledger) return { status: "no_active_turn" };
    const negated = steeringNegations(ledger, text);
    if (!negated.length) return queueSteering(ledger, id, text) ? { status: "queued" } : { status: "duplicate" };
    const conflict = recordSteeringConflict(ledger, id, text, negated);
    if (!conflict) return { status: "duplicate" };
    const onConfirm = turn.onConfirm;
    if (onConfirm) {
      const abort = new AbortController();
      this.conflictAborts.set(conflict.id, abort);
      this.steeringDecisions = this.steeringDecisions.then(() => this.decideSteeringConflict(ledger, conflict, onConfirm, abort));
    } else conflict.status = "unresolved";
    this.persistProgress({ messages: true });
    return { status: "conflict", requirements: negated, held: Boolean(onConfirm) };
  }

  /**
   * Steering that negates a requirement waits for an explicit operator decision (one at a time, in order); the
   * ledger changes only on approval, and only if it is still this ledger and this turn still runs.
   */
  private async decideSteeringConflict(ledger: ObjectiveLedger, conflict: SteeringConflict, onConfirm: ConfirmHandler, abort: AbortController): Promise<void> {
    if (conflict.status !== "pending" || abort.signal.aborted) return;
    let approved = false;
    let answered = false;
    const withdrawn = new Promise<boolean>((resolve) => abort.signal.addEventListener("abort", () => resolve(false), { once: true }));
    try {
      approved = await Promise.race([onConfirm(
        "steering_conflict",
        {
          steering: conflict.id,
          text: safeOperatorText(conflict.text),
          negates: conflict.requirements.map((id) => ({ id, text: safeOperatorText(ledger.requirements.find((r) => r.id === id)?.text ?? "", 160) })),
        },
        abort.signal,
      ), withdrawn]);
      answered = true;
    } catch {}
    this.conflictAborts.delete(conflict.id);
    if (conflict.status !== "pending") return;
    const turn = this.activeTurn;
    if (!answered || abort.signal.aborted || this.objective !== ledger || !turn || turn.closing || turn.cancelRequestedAt || turn.controller.signal.aborted) {
      conflict.status = "unresolved";
      conflict.decidedAt = new Date().toISOString();
      this.reportUndecided(conflict);
      return;
    }
    resolveSteeringConflict(ledger, conflict, approved, safeOperatorText(conflict.text));
    if (!approved) {
      try {
        this.observer?.onSteering?.({ id: conflict.id, status: "cancelled", text: conflict.text, reason: `you declined it: it negates ${conflict.requirements.join(", ")}` });
      } catch {}
    }
    this.persistProgress({ messages: true });
  }

  private reportUndecided(conflict: SteeringConflict): void {
    try {
      this.observer?.onSteering?.({ id: conflict.id, status: "cancelled", text: conflict.text, reason: "the turn ended before you decided" });
    } catch {}
  }

  /** The turn is closing: held conflicts are settled unresolved, their questions withdrawn, and the operator told. */
  private closeSteeringConflicts(): void {
    if (!this.objective) return;
    for (const conflict of settleSteeringConflicts(this.objective)) {
      this.conflictAborts.get(conflict.id)?.abort();
      this.conflictAborts.delete(conflict.id);
      this.reportUndecided(conflict);
    }
  }

  private hasQueuedSteering(): boolean {
    return Boolean(this.objective?.steering.some((s) => s.status === "queued"));
  }

  /** Applies queued steering as operator messages; returns how many were applied. */
  private applyQueuedSteering(step: number): number {
    if (!this.objective) return 0;
    let applied = 0;
    for (const record of this.objective.steering) {
      if (record.status !== "queued") continue;
      this.messages.push({ role: "user", content: `${STEERING_PREFIX} ${record.id}]: ${record.text}` });
      record.status = "applied";
      record.appliedAt = new Date().toISOString();
      record.appliedAtStep = step;
      applied++;
      try {
        this.observer?.onSteering?.({ id: record.id, status: "applied", step, text: record.text });
      } catch {}
    }
    if (applied) {
      this.duplicateReads?.reset();
      this.persistProgress({ messages: true });
    }
    return applied;
  }

  /** Steering still queued when the turn ends without another step: returned to the operator, never dropped silently. */
  private cancelQueuedSteering(reason: string): void {
    for (const record of this.objective?.steering ?? []) {
      if (record.status !== "queued") continue;
      record.status = "cancelled";
      try {
        this.observer?.onSteering?.({ id: record.id, status: "cancelled", text: record.text, reason });
      } catch {}
    }
  }

  /** The RECOVERY_REQUIRED context for the tracker's current episode, with evidence marked by presence in context. */
  private recoveryContext(tracker: ExecutionTracker, stagnationSteps: number, objectiveText: string): string {
    const { presentCalls } = observationPresence(this.messages);
    const input = this.objective && this.objective.execution === tracker.data
      ? recoveryInput(this.objective)
      : { objective: objectiveText, open: [], execution: tracker.data };
    return renderRecoveryContext(input, { present: (id) => presentCalls.has(id), stagnationSteps, permits: this.toolPermitted() });
  }

  /** Whether this agent may call a tool at all: offered to it, allowed for its role, and not refused as read-only. */
  private toolPermitted(): (tool: string) => boolean {
    const allowed = roleToolAllowList(this.role);
    const denied = roleToolDenyList(this.role);
    const readOnly = this.isReadOnly();
    const requirements = this.offersRequirements();
    return (tool) => (!allowed || allowed.has(tool)) && !denied?.has(tool) && !(readOnly && isWriteOrExecTool(tool)) && (tool !== "update_requirements" || requirements);
  }

  /** update_requirements is offered only with an objective ledger that has requirements, to agents that own it. */
  private offersRequirements(): boolean {
    return (this.depth === 0 || this.role === "implementer" || this.role === "tester") && Boolean(this.objective?.requirements.length);
  }

  /**
   * Gives each tool call an id that no other execution in this conversation or in the objective's coverage uses.
   * Providers may repeat ids (e.g. "call_0" every turn); presence and coverage are judged per execution, so a reused id
   * would let one call's output stand for another's. Nexus writes both the call and its result, so the pair stays
   * consistent; ids that are already unique are kept unchanged.
   */
  private uniqueCallIds(calls: ToolCall[], tracker: ExecutionTracker): void {
    if (!calls.length) return;
    const used = new Set<string>(tracker.data.coverage.map((s) => s.key));
    for (const m of this.messages) {
      if (m.role === "assistant") for (const c of (m as any).tool_calls ?? []) if (typeof c?.id === "string") used.add(c.id);
      if (m.role === "tool" && typeof m.tool_call_id === "string") used.add(m.tool_call_id);
    }
    for (const call of calls) {
      if (typeof call.id !== "string" || !call.id || used.has(call.id)) call.id = `${typeof call.id === "string" && call.id ? call.id.slice(0, 40) : "call"}_nx${randomUUID().slice(0, 8)}`;
      used.add(call.id);
    }
  }

  /** Whether requests carry the pinned Objective Ledger for this objective (and with it the live recovery context). */
  private pinsLedger(): boolean {
    return Boolean(this.objective && this.durable);
  }

  /**
   * After a compaction: the gating requirements the request built from `messages` would not carry. The ledger is
   * rebuilt for every request, never stored in the conversation, so none is expected missing; this proves it.
   */
  private ledgerMissingFrom(messages: ChatMessage[]): string[] {
    const ledger = this.objective;
    if (!ledger || !this.pinsLedger()) return [];
    const sent = this.requestMessages(messages).filter((m) => typeof m.content === "string" && m.content.startsWith(PINNED_LEDGER_PREFIX)).map((m) => m.content as string).join("\n");
    return missingGatingRequirements(ledger, sent);
  }

  /** Throws LedgerNotRetainedError when the request built from `messages` would lose a gating requirement. */
  private assertLedgerRetained(messages: ChatMessage[]): void {
    const missing = this.ledgerMissingFrom(messages);
    if (!missing.length) return;
    const reserves = this.getContextReserves();
    throw new LedgerNotRetainedError(missing, this.scaledBudget(messages, this.contextLimit()).totalActiveTokens, reserves.completion, reserves.toolResponse, this.contextLimit());
  }

  /** Whether the operator's objective message is still in `messages` (else the pinned block carries it verbatim). */
  private objectiveInContext(messages: ChatMessage[]): boolean {
    const objective = this.objective?.objective;
    if (!objective) return true;
    return messages.some((m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith(objective));
  }

  /**
   * The messages an inference request carries: the conversation, with the pinned Objective Ledger after the system
   * prompt whenever it has something to say. It is rebuilt for every request and never stored in the conversation,
   * so compaction can neither summarise nor drop it.
   */
  private requestMessages(source: ChatMessage[] = this.messages): ChatMessage[] {
    // CX-4: old tool results the model already acted on are masked last, so presence checks above see the stored ones.
    return this.maskOldOutputs(this.requestMessagesUnmasked(source));
  }

  private maskOldOutputs(messages: ChatMessage[]): ChatMessage[] {
    return maskToolOutputs(messages, this.maskPolicy.mode === "always" ? this.maskPolicy.tokens : undefined, this.trimmedOutputs);
  }

  /**
   * C1: when the next request nears the window, masks the oldest large results the model has acted on, before the
   * compaction ladder has to summarise anything. No model call; every masked result is read back exactly by its id.
   */
  private trimUnderPressure(step: number, requestId: string, contextLimit: number, reserves: { completion: number; toolResponse: number }): void {
    if (this.maskPolicy.mode !== "pressure" || !isContextPressureHigh(this.requestMessages(), this.getEffectiveTools(), contextLimit, TRIM_AT_PERCENT, reserves.completion, reserves.toolResponse, 1000)) return;
    const target = (contextLimit - reserves.completion - reserves.toolResponse) / 2;
    const before = this.scaledBudget(this.messages, contextLimit).totalActiveTokens;
    const selected = selectOutputsToMask(this.messages, before - target, contextLimit, this.trimmedOutputs);
    if (!selected.length) return;
    for (const key of selected) this.trimmedOutputs.add(key);
    if (!process.stdout.isTTY || process.env.NEXUS_DEBUG === "1") console.log(`[context_admission] step=${step} request_id=${requestId} state=outputs_trimmed trimmed=${selected.length} estimated_tokens_before=${before} estimated_tokens=${this.scaledBudget(this.messages, contextLimit).totalActiveTokens} completion_reserve=${reserves.completion} tool_response_reserve=${reserves.toolResponse} limit=${contextLimit}`);
  }

  private rulesInput(): { workspace: string; homeDir: string; trusted: boolean; stage: WorkflowStage; config?: RulesConfig; availableInputTokens: number } {
    const reserves = this.getContextReserves();
    return {
      workspace: this.config.workspace,
      homeDir: operatorConfigHome(),
      trusted: isWorkspaceTrusted(this.config.workspace),
      stage: this.config.rulesStage ?? "dev",
      ...(this.config.rules ? { config: this.config.rules } : {}),
      availableInputTokens: Math.max(0, this.contextLimit() - reserves.completion - reserves.toolResponse),
    };
  }

  /** Why an edit is held until the model has seen the rules that cover its file, or undefined when it may run. */
  public editHeldForRules(toolName: string, args: Record<string, unknown>): string | undefined {
    if (!this.rulesApply()) return undefined;
    return this.scopedRules.holdEdit(toolName, args, this.config.workspace, () => this.rulesInput());
  }

  private rulesApply(): boolean {
    return !this.isolatedReviewer && this.isolatedSystemPrompt === undefined && !this.config.rulesConfigError;
  }

  /** Files a command changed without naming them: rules that cover them apply from the next request. */
  private noteChangedRuleTargets(): void {
    if (this.scopedRulesMutationSeq === this.mutationSeq) return;
    if (this.preTaskChanged && this.mutationSeq > 0) {
      const changed = workspaceChangedPaths(this.config.workspace).filter((file) => !this.preTaskChanged!.has(file));
      this.scopedRules.note(changed.flatMap((file) => ruleTarget(this.config.workspace, file) ?? []));
    }
    this.scopedRulesMutationSeq = this.mutationSeq;
  }

  /** The path-scoped rules section for a request built from `messages`, or null when no touched file is covered. */
  private scopedRulesSection(messages: readonly ChatMessage[], turnStart: number): string | null {
    if (!this.rulesApply()) return null;
    this.scopedRules.note(this.memoryTargetsFromMessages(messages, turnStart));
    try {
      this.noteChangedRuleTargets();
    } catch (error) {
      // Not a Git checkout, or Git refused: the tools' own targets still select rules, and verification reports the gap.
      if (process.env.NEXUS_DEBUG === "1") console.log(`[rules] changed files unavailable: ${error instanceof Error ? error.message : String(error)}`);
      this.scopedRulesMutationSeq = this.mutationSeq;
    }
    const section = this.scopedRules.project(this.rulesInput());
    this.scopedRulesOmitted = section.omittedMandatory;
    return section.text;
  }

  private requestMessagesUnmasked(source: ChatMessage[]): ChatMessage[] {
    // Resolve the turn boundary on the source array before labelSummaryBlocks may clone it.
    const sourceTurnStartIndex = this.memoryTurnStartFor(source);
    // Refresh the actual source first message before summary labelling copies the array.
    this.revalidateMemoryPrefixForRequest(source);
    let messages = labelSummaryBlocks(source);
    let memoryDigest = this.memoryPrefixDigest || "none";
    const memoryEligible = messages.length > 0 && this.depth === 0 && !this.isolatedReviewer && this.isolatedSystemPrompt === undefined;
    // Extract targets and the Working anchor before generated projections are inserted: indices refer to the source.
    const memoryTargets = memoryEligible ? this.memoryTargetsFromMessages(messages, sourceTurnStartIndex) : [];
    const sourceTurnStart = memoryEligible ? sourceTurnStartIndex : messages.length;
    let ledgerOffset = 0;
    let ledgerPinned = false;
    const scopedRules = messages.length > 0 ? this.scopedRulesSection(messages, sourceTurnStartIndex) : null;
    if (scopedRules) memoryDigest = `${memoryDigest}|rules:${createHash("sha256").update(scopedRules).digest("hex")}`;
    const rulesDigest = memoryDigest;
    const ledger = this.objective;
    if (ledger && this.durable && messages.length > 0) {
      const inContext = this.objectiveInContext(messages);
      if (ledgerNeedsPinning(ledger, inContext)) {
        // A quarter of the context window (≈4 characters per token) for the objective when it must be carried in full.
        const budget = Math.max(8000, Math.floor(this.contextLimit() * 4 * 0.25));
        const { presentCalls } = observationPresence(messages);
        const recovery = { present: (id: string) => presentCalls.has(id), stagnationSteps: this.config.continuation?.stagnationSteps ?? DEFAULT_CONTINUATION.stagnationSteps, permits: this.toolPermitted() };
        messages = [messages[0], { role: "system", content: renderPinnedLedger(ledger, !inContext, budget, recovery) }, ...messages.slice(1)];
        ledgerOffset = 1;
        ledgerPinned = true;
      }
    }
    if (scopedRules) {
      messages = [messages[0], { role: "system", content: scopedRules }, ...messages.slice(1)];
      ledgerOffset++;
    }
    if (!memoryEligible) {
      this.lastRequestMemoryDigest = memoryDigest;
      return messages;
    }
    try {
      const trusted = isWorkspaceTrusted(this.config.workspace, this.isReadOnly());
      const branch = trusted && !this.memoryShedding.recall ? this.memoryBranchContext() : undefined;
      // Slot sizing uses the conservative one-token-per-byte fallback here; route-aware slot sizing before admission
      // remains a documented follow-up (full-request route counting still enforces the final ceiling).
      const projection = projectMemory({
        workspace: this.config.workspace,
        homeDir: operatorConfigHome(),
        trusted,
        sessionId: this.workingSessionId(),
        targets: memoryTargets,
        branch,
        frozenPrefix: this.memoryPrefixEpoch,
        // Until something was condensed or restored, the conversation itself still shows all of this.
        working: this.workingSet && (this.compactions > 0 || this.workingSetRestored)
          ? { state: toWorkingState(this.workingSet, ledgerPinned ? undefined : ledger?.objective), mirrored: this.workingMirrored }
          : this.workingMirrored ? null : undefined,
        memoryPolicy: {
          omitPrefix: this.memoryShedding.prefix,
          omitRecall: this.memoryShedding.recall,
          working: this.memoryShedding.working,
        },
      });
      this.lastMemoryProjection = { memory: projection, prefix: this.memoryPrefixEpoch };
      memoryDigest = `${rulesDigest}|${projection.digest}|${this.memoryShedding.recall ? 1 : 0}:${this.memoryShedding.working}:${this.memoryShedding.prefix ? 1 : 0}`;
      // Eligible scoped facts not present in the frozen startup Prefix are added ephemerally after the stable
      // system prompt; messages[0] and the stored Prefix bytes stay unchanged across ordinary turns.
      const memoryPrelude: ChatMessage[] = [];
      if (projection.prefix) memoryPrelude.push({ role: "system", content: projection.prefix.text });
      if (projection.recall) memoryPrelude.push({ role: "system", content: projection.recall.text });
      if (memoryPrelude.length) messages = [messages[0], ...memoryPrelude, ...messages.slice(1)];
      if (projection.working) {
        // Working belongs before the turn's first operator message (or autonomous boundary), after projections.
        const shifted = sourceTurnStart > 0 ? sourceTurnStart + ledgerOffset + memoryPrelude.length : -1;
        const at = shifted >= 0 && shifted <= messages.length ? shifted : messages.length;
        messages = [...messages.slice(0, at), { role: "system", content: projection.working.text }, ...messages.slice(at)];
      }
    } catch {
      this.lastMemoryProjection = undefined;
      memoryDigest = `${rulesDigest}|error`;
      // A malformed or unavailable memory store never blocks an ordinary request; diagnostics remain in /memory.
    }
    this.lastRequestMemoryDigest = memoryDigest;
    return messages;
  }

  /** Start index of the current turn's operator/tool messages in a request source. */
  private memoryTurnStartFor(messages: readonly ChatMessage[]): number {
    const mapped = this.memoryTurnBoundaries.get(messages as ChatMessage[]);
    if (mapped !== undefined && mapped >= 0 && mapped <= messages.length) return mapped;
    const marker = this.memoryTurnStartMarker;
    if (marker) {
      const at = messages.indexOf(marker);
      if (at >= 0) return at;
    }
    if (this.activeTurn && this.memoryTurnStartIndex !== undefined && this.memoryTurnStartIndex >= 0 &&
        this.memoryTurnStartIndex <= messages.length && messages.length === this.messages.length) {
      return this.memoryTurnStartIndex;
    }
    // Outside a tracked turn (direct shaping/tests/resumed history): the latest operator submission starts the
    // current turn; earlier tool calls and prompts belong to previous turns.
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role === "user" && message.harness === undefined) return i;
    }
    return 0;
  }

  /**
   * Workspace-relative paths from operator deliverables, explicit paths in the current operator request, and
   * successful file tool observations in the current turn; bounded and sorted. Historical turns never contribute.
   */
  private memoryTargetsFromMessages(messages: readonly ChatMessage[], turnStartOverride?: number): string[] {
    const workspace = path.resolve(this.config.workspace);
    const targets = new Set<string>();
    const addTarget = (raw: unknown): void => {
      if (typeof raw !== "string" || !raw.trim()) return;
      const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw);
      const rel = path.relative(workspace, resolved);
      // Reject the parent segment and descendants outside the workspace, but keep ordinary names like "..notes.md".
      if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return;
      const normalized = rel.split(path.sep).join("/");
      if (normalized.split("/").some((part) => part === "" || part === "." || part === "..") || /[\u0000-\u001f\u007f]/.test(normalized)) return;
      targets.add(normalized);
    };
    for (const target of this.config.trustedDeliverableFiles ?? []) addTarget(target);
    const turnStart = turnStartOverride ?? this.memoryTurnStartFor(messages);
    const currentTurn = messages.slice(turnStart);
    for (const message of currentTurn) {
      if (message.role !== "user" || message.harness !== undefined) continue;
      for (const token of explicitPathTokens(targetMessageText(message.content))) addTarget(token);
    }
    const results = new Map<string, string>();
    for (const message of currentTurn) {
      if (message.role === "tool" && typeof message.tool_call_id === "string" && typeof message.content === "string") {
        results.set(message.tool_call_id, message.content);
      }
    }
    const fileTools = new Set(["read_file", "write_file", "edit_file", "patch_file", "delete_file", "file_info", "outline_file", "batch_read"]);
    for (const message of currentTurn) {
      if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
      for (const call of message.tool_calls) {
        const name = call.function?.name;
        if (!name || !fileTools.has(name)) continue;
        if (typeof call.id !== "string") continue;
        const result = results.get(call.id);
        if (result === undefined) continue;
        if (/^(?:Tool Error|Error:|Error executing |DENIED|Not executed|Cancelled)/i.test(result)) continue;
        const observed = this.memoryToolObservationPaths.get(call.id);
        if (observed !== undefined) {
          for (const target of observed) addTarget(target);
          continue;
        }
        let args: Record<string, unknown>;
        try {
          const parsed: unknown = typeof call.function.arguments === "string" ? JSON.parse(call.function.arguments) : call.function.arguments;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          args = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        for (const path of verifiedToolObservationPaths(name, args, result)) addTarget(path);
      }
    }
    return [...targets].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).slice(0, 64);
  }

  /** Record verified observation paths from the structured success receipt before presentation notes wrap it. */
  private rememberToolObservationPaths(call: ToolCall, receipt: ExecutionReceipt): void {
    this.memoryToolObservationPaths.delete(call.id);
    if (!receipt.success) return;
    let args: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = typeof call.function.arguments === "string" ? JSON.parse(call.function.arguments) : call.function.arguments;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      args = undefined;
    }
    const paths = args ? verifiedToolObservationPaths(call.function.name, args, receipt.output) : [];
    this.memoryToolObservationPaths.set(call.id, paths);
    while (this.memoryToolObservationPaths.size > 256) {
      const oldest = this.memoryToolObservationPaths.keys().next().value;
      if (oldest === undefined) break;
      this.memoryToolObservationPaths.delete(oldest);
    }
  }

  /** Current branch for scoped digest recall; detached/unavailable is null and never guessed from task state. */
  private memoryBranchContext(): string | null {
    const workspace = path.resolve(this.config.workspace);
    const cached = this.memoryBranchCache;
    if (this.activeTurn && cached && cached.workspace === workspace && cached.mutationSeq === this.mutationSeq) return cached.branch;
    let branch: string | null = null;
    try {
      const result = hardenedGit(this.config.workspace, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true, timeoutMs: 2000 });
      const name = result.status === 0 ? result.stdout.trim() : "";
      if (name && name !== "HEAD") branch = name;
      else {
        const symbolic = hardenedGit(this.config.workspace, ["symbolic-ref", "--short", "HEAD"], { allowFailure: true, timeoutMs: 2000 });
        const short = symbolic.status === 0 ? symbolic.stdout.trim() : "";
        branch = short && short !== "HEAD" ? short : null;
      }
    } catch {
      branch = null;
    }
    if (this.activeTurn) this.memoryBranchCache = { workspace, mutationSeq: this.mutationSeq, branch };
    return branch;
  }

  /** Fresh startup-Prefix snapshot from the current stores/authority; used for build, revalidation and restore. */
  private currentMemoryPrefix(): { text: string; factIds: string[]; factTargets: string[]; tokens: number; bytes: number; digest: string } | null {
    if (this.depth > 0 || this.isolatedReviewer || this.memoryShedding.prefix) return null;
    try {
      const projection = projectMemory({
        workspace: this.config.workspace,
        homeDir: operatorConfigHome(),
        trusted: isWorkspaceTrusted(this.config.workspace, this.isReadOnly()),
        sessionId: this.currentTaskId,
        targets: this.memoryTargetsFromMessages([]),
        prefixOnly: true,
      });
      const prefix = projection.prefix;
      if (!prefix) return null;
      return {
        text: prefix.text,
        factIds: [...prefix.factIds],
        factTargets: [...prefix.factTargets],
        tokens: prefix.tokens,
        bytes: prefix.bytes,
        digest: createHash("sha256").update(prefix.text).digest("hex"),
      };
    } catch {
      return null;
    }
  }

  /**
   * Revalidate the frozen Prefix epoch before shaping each request. An external store change is reported as drift,
   * never by rebuilding the whole system prompt: rules, skills and knowledge must stay byte-stable for the epoch.
   * Only a destructive change (a frozen fact deleted or superseded) is patched in place, at the verified memory
   * span, so stale Prefix bytes cannot reach the provider. Explicit `/memory` refresh, reset and resume rebuild.
   */
  private revalidateMemoryPrefixForRequest(messages: ChatMessage[]): void {
    const first = messages[0];
    if (!first || first.role !== "system" || typeof first.content !== "string" || this.isolatedSystemPrompt !== undefined) return;
    if (!first.content.includes("You are Nexus Code, an autonomous AI software engineering agent running in a Linux shell environment.") ||
        !first.content.includes("### Operating Rules:")) return;
    const fresh = this.currentMemoryPrefix();
    const freshDigest = fresh?.digest ?? "";
    // Check the actual message being shaped, not only the agent-wide digest: a compaction candidate may still hold an
    // older system message after another session refreshed the live conversation's Prefix.
    const existingProvenance = validatedProvenance(first.memoryPromptProvenance, first.content);
    const spanText = existingProvenance && existingProvenance.memoryStart < existingProvenance.memoryEnd
      ? first.content.slice(existingProvenance.memoryStart + 1, existingProvenance.memoryEnd - 1)
      : "";
    if (existingProvenance) {
      // No memory in the prompt is the empty digest, as in `freshDigest`; hashing "" reported drift on every request.
      const current = spanText ? createHash("sha256").update(spanText).digest("hex") : "";
      if (current === freshDigest) return;
    } else if (freshDigest === this.memoryPrefixDigest) return;

    const freshTargets = new Set<string>([...(fresh?.factIds ?? []), ...(fresh?.factTargets ? [...fresh.factTargets] : [])]);
    const removed = [...this.memoryPrefixEpoch.factIds, ...(this.memoryPrefixEpoch.factTargets ? [...this.memoryPrefixEpoch.factTargets] : [])].filter((id) => !freshTargets.has(id));
    // Compare the candidate's verified rows, not the shared epoch: the live message may have advanced that epoch
    // while a compaction summary was in flight. A deleted row or a same-ID correction is destructive; a genuine
    // addition leaves the frozen bytes untouched. Stale Prefix bytes must never be committed or sent to the provider.
    const freshRows = fresh ? memoryFactRows(fresh.text) : new Map<string, string>();
    const destructive = existingProvenance
      ? [...memoryFactRows(spanText)].some(([target, row]) => freshRows.get(target) !== row)
      : removed.length > 0 || !fresh;
    if (destructive) {
      if (existingProvenance) {
        // Patch the candidate's verified memory span too: a compaction candidate may not be the live first message.
        // Never rebuild the whole prompt here: rules, skills and knowledge must stay byte-stable for the epoch.
        messages[0] = this.patchMemorySpanInCandidate(first, existingProvenance, fresh);
      } else {
        // A restored/legacy prompt has no verified memory span. A revoked fact must not survive until reset, so this
        // destructive drift alone rebuilds; non-destructive additions above stay byte-stable.
        const content = this.buildSystemPrompt();
        const provenance = this.memoryPromptProvenance;
        const patched = withPromptProvenance(first, content, provenance);
        messages[0] = patched;
        const stored = this.messages[0];
        if (stored && stored.role === "system" && typeof stored.content === "string" && stored.content === first.content && stored !== first) {
          this.messages[0] = withPromptProvenance(stored, content, provenance);
        }
      }
    }
    if (diagnosticLogEnabled()) {
      console.log(`[context_memory] state=memory_prefix_drift destructive=${destructive ? 1 : 0} stored=${this.memoryPrefixDigest || "none"} current=${freshDigest || "none"}`);
    }
  }

  private nextMemoryShedStage(): "recall" | "working_compact" | "working_omit" | "prefix" | null {
    if (!this.memoryShedding.recall) return "recall";
    if (this.memoryShedding.working === "full") return "working_compact";
    if (this.memoryShedding.working === "compact") return "working_omit";
    if (!this.memoryShedding.prefix) return "prefix";
    return null;
  }

  /** Apply the next ordered optional-memory reduction when a full request does not fit the active window. */
  private shedNextMemoryStage(step: number, requestId: string, reason: string): boolean {
    const stage = this.nextMemoryShedStage();
    if (!stage) return false;
    if (stage === "recall") this.memoryShedding.recall = true;
    else if (stage === "working_compact") this.memoryShedding.working = "compact";
    else if (stage === "working_omit") this.memoryShedding.working = "omit";
    else {
      this.memoryShedding.prefix = true;
      const first = this.messages?.[0];
      if (first && first.role === "system" && typeof first.content === "string" && this.isolatedSystemPrompt === undefined &&
          first.content.includes("You are Nexus Code, an autonomous AI software engineering agent running in a Linux shell environment.") &&
          first.content.includes("### Operating Rules:")) {
        const content = this.buildSystemPrompt();
        this.installSystemPromptContent(first, content);
      } else {
        this.memoryPrefixEpoch = { factIds: [], factTargets: [], tokens: 0, bytes: 0 };
        this.memoryPrefixDigest = "";
      }
    }
    if (diagnosticLogEnabled()) {
      console.log(`[context_memory] step=${step} request_id=${requestId} state=memory_shed slot=${stage} reason=${reason}`);
    }
    return true;
  }

  /** Bound counting/dispatch messages; recovery retries reuse the admitted projection without re-reading live stores. */
  public admittedSubmissionMessages(fallback?: ChatMessage[]): ChatMessage[] {
    if (this.admittedRequest) return this.admittedRequest.messages;
    return fallback ?? this.requestMessages(this.messages);
  }

  public admittedSubmissionTools(): ToolDefinition[] {
    if (this.admittedRequest) return this.admittedRequest.tools;
    return this.getEffectiveTools();
  }

  private resetMemoryShedding(): void {
    this.memoryShedding = { recall: false, working: "full", prefix: false };
  }

  /**
   * A restored prompt can carry memory captured in another session before deletions, trust or read-only changes.
   * Regenerate Nexus system prompts from current stores/authority before the first resumed request and bind the
   * frozen Prefix epoch to the regenerated bytes. Saved provenance locates the verified memory span exactly; older
   * records without it use a conservative reconstruction path that never mistakes quoted rule text for the section.
   */
  private restoreMemoryPrefix(): void {
    this.admittedRequest = undefined;
    this.memoryToolObservationPaths.clear();
    this.resetMemoryShedding();
    const first = this.messages?.[0];
    if (!first || first.role !== "system" || typeof first.content !== "string" || this.isolatedSystemPrompt !== undefined) {
      this.memoryPrefixEpoch = { factIds: [], factTargets: [], tokens: 0, bytes: 0 };
      this.memoryPrefixDigest = "";
      return;
    }
    if (!first.content.includes("You are Nexus Code, an autonomous AI software engineering agent running in a Linux shell environment.") ||
        !first.content.includes("### Operating Rules:")) {
      this.memoryPrefixEpoch = { factIds: [], factTargets: [], tokens: 0, bytes: 0 };
      this.memoryPrefixDigest = "";
      return;
    }
    const fresh = this.currentMemoryPrefix();
    const saved = validatedProvenance(first.memoryPromptProvenance, first.content);
    if (saved) {
      this.applyMemoryPrefixRestore(first, saved.memoryStart, saved.memoryEnd, saved.insertAt, fresh);
      return;
    }
    this.restoreLegacyMemoryPrefix(first, fresh);
  }

  /** Build the current rule block and generated tail used to verify or place a legacy Prefix section. */
  private legacyPromptParts(): { rulesSection: string; generatedTail: string } {
    const limit = this.contextLimit();
    const reserves = this.getContextReserves();
    const availableInputTokens = Math.max(0, limit - reserves.completion - reserves.toolResponse);
    let projectRules: string | null = null;
    if (!this.config.rulesConfigError) {
      try {
        const rulesStartup = resolveTrustedProjectRules(this.config.workspace, undefined, {
          ...(this.config.rules ? { rules: this.config.rules } : {}),
          readOnly: Boolean(this.config.readOnly),
          availableInputTokens,
          ...(this.config.rulesStage ? { stage: this.config.rulesStage } : {}),
        });
        if (!rulesStartup.contextLimitReached) projectRules = rulesStartup.prompt;
      } catch {
        projectRules = null;
      }
    }
    const rulesSection = projectRules ? `\n${projectRules}\n` : "";
    const catalog = this.skillManager ? this.skillManager.getPromptSection(skillCatalogBudget(limit)) : "";
    const skillsSection = this.skillManager ? `\n${catalog}` : "";
    const knowledgeSection = this.knowledge ? `\n${this.knowledge.exportPromptSection()}` : "";
    return { rulesSection, generatedTail: `${skillsSection}${knowledgeSection}\n\n${NEXUS_RUNTIME_IDENTITY}` };
  }

  /**
   * Legacy records without provenance: verify the Prefix only at the boundary the current rule block or generated
   * tail proves. Markers inside saved rules are never treated as generated memory; an unverifiable span is rebuilt
   * from current authorized state so stale bytes cannot survive.
   */
  private restoreLegacyMemoryPrefix(
    first: ChatMessage,
    fresh: { text: string; factIds: string[]; factTargets: string[]; tokens: number; bytes: number; digest: string } | null,
  ): void {
    const content = String(first.content ?? "");
    const { rulesSection, generatedTail } = this.legacyPromptParts();
    if (rulesSection) {
      const rulesAt = content.indexOf(rulesSection);
      if (rulesAt >= 0) {
        const boundary = rulesAt + rulesSection.length;
        if (content.slice(boundary) === generatedTail) {
          this.applyMemoryPrefixRestore(first, boundary, boundary, boundary, fresh);
          return;
        }
        if (content.startsWith(MEMORY_PREFIX_MARKER, boundary)) {
          const end = generatedMemorySectionEnd(content, boundary);
          if (end !== null && content.slice(end) === generatedTail) {
            this.applyMemoryPrefixRestore(first, boundary, end, boundary, fresh);
            return;
          }
        }
        this.rebuildRestoredSystemPrompt(first);
        return;
      }
    }
    const savedHasRules = GENERATED_RULES_HEADER.test(content);
    if (!savedHasRules && generatedTail && content.endsWith(generatedTail)) {
      const tailStart = content.length - generatedTail.length;
      const markerAt = tailStart > 0 ? content.lastIndexOf(MEMORY_PREFIX_MARKER, tailStart - 1) : -1;
      if (markerAt < 0) {
        this.applyMemoryPrefixRestore(first, tailStart, tailStart, tailStart, fresh);
        return;
      }
      const end = generatedMemorySectionEnd(content, markerAt);
      if (end === tailStart) {
        this.applyMemoryPrefixRestore(first, markerAt, tailStart, markerAt, fresh);
        return;
      }
    }
    this.rebuildRestoredSystemPrompt(first);
  }

  /** Rebuild the complete generated prompt from current authorized state and install its provenance. */
  private rebuildRestoredSystemPrompt(first: ChatMessage): void {
    const rebuilt = this.buildSystemPrompt();
    const provenance = this.memoryPromptProvenance;
    this.messages[0] = withPromptProvenance(first, rebuilt, provenance);
  }

  /** Compute a verified memory-span patch without installing it, so compaction candidates can be patched in place. */
  private composeMemoryPrefixRestore(
    first: ChatMessage,
    memoryStart: number,
    memoryEnd: number,
    insertAt: number,
    fresh: { text: string; factIds: string[]; factTargets: string[]; tokens: number; bytes: number; digest: string } | null,
  ): { content: string; provenance: MemoryPromptProvenance } {
    const original = String(first.content ?? "");
    const hasOld = memoryStart < memoryEnd;
    const section = fresh ? `\n${fresh.text}\n` : "";
    let content = original;
    const targetAt = hasOld ? memoryStart : insertAt;
    if (fresh) {
      const unchanged = hasOld && original.slice(memoryStart, memoryEnd) === section;
      if (!unchanged) {
        content = hasOld
          ? original.slice(0, memoryStart) + section + original.slice(memoryEnd)
          : original.slice(0, insertAt) + section + original.slice(insertAt);
      }
      if (content.slice(targetAt, targetAt + section.length) !== section) {
        throw new Error("Generated memory section verification failed in restored prompt");
      }
    } else if (hasOld) {
      content = original.slice(0, memoryStart) + original.slice(memoryEnd);
    }
    return {
      content,
      provenance: {
        promptDigest: promptDigestOf(content),
        memoryStart: targetAt,
        memoryEnd: fresh ? targetAt + section.length : targetAt,
        insertAt: targetAt,
      },
    };
  }

  /** Bind a computed Prefix patch and install it on the live conversation's first system message. */
  private applyMemoryPrefixRestore(
    first: ChatMessage,
    memoryStart: number,
    memoryEnd: number,
    insertAt: number,
    fresh: { text: string; factIds: string[]; factTargets: string[]; tokens: number; bytes: number; digest: string } | null,
  ): void {
    const { content, provenance } = this.composeMemoryPrefixRestore(first, memoryStart, memoryEnd, insertAt, fresh);
    this.memoryPromptProvenance = provenance;
    if (content !== String(first.content ?? "") || first.memoryPromptProvenance?.promptDigest !== provenance.promptDigest ||
        first.memoryPromptProvenance.memoryStart !== provenance.memoryStart || first.memoryPromptProvenance.memoryEnd !== provenance.memoryEnd ||
        first.memoryPromptProvenance.insertAt !== provenance.insertAt) {
      this.messages[0] = withPromptProvenance(first, content, provenance);
    }
    this.memoryPrefixEpoch = fresh
      ? { factIds: fresh.factIds, factTargets: fresh.factTargets, tokens: fresh.tokens, bytes: fresh.bytes }
      : { factIds: [], factTargets: [], tokens: 0, bytes: 0 };
    this.memoryPrefixDigest = fresh?.digest ?? "";
  }

  /** Patch a possibly-cloned system message at a verified memory span and mirror it onto the live first message. */
  private patchMemorySpanInCandidate(
    first: ChatMessage,
    provenance: MemoryPromptProvenance,
    fresh: { text: string; factIds: string[]; factTargets: string[]; tokens: number; bytes: number; digest: string } | null,
  ): ChatMessage {
    const patched = this.composeMemoryPrefixRestore(first, provenance.memoryStart, provenance.memoryEnd, provenance.insertAt, fresh);
    this.memoryPromptProvenance = patched.provenance;
    this.memoryPrefixEpoch = fresh
      ? { factIds: fresh.factIds, factTargets: fresh.factTargets, tokens: fresh.tokens, bytes: fresh.bytes }
      : { factIds: [], factTargets: [], tokens: 0, bytes: 0 };
    this.memoryPrefixDigest = fresh?.digest ?? "";
    const stored = this.messages[0];
    if (stored && stored.role === "system" && typeof stored.content === "string" && stored.content === first.content) {
      this.messages[0] = withPromptProvenance(stored, patched.content, patched.provenance);
    }
    return withPromptProvenance(first, patched.content, patched.provenance);
  }

  /** Rebuild the system prompt after an explicit memory edit so the next request uses a fresh prefix epoch. */
  public refreshMemoryPromptSection(): void {
    const first = this.messages[0];
    if (!first || first.role !== "system" || typeof first.content !== "string" || this.isolatedSystemPrompt !== undefined) return;
    const content = this.buildSystemPrompt();
    this.installSystemPromptContent(first, content);
  }

  /** Install a freshly built system prompt together with matching provenance; stale metadata is never copied. */
  private installSystemPromptContent(first: ChatMessage, content: string): void {
    const provenance = this.memoryPromptProvenance?.promptDigest === promptDigestOf(content) ? this.memoryPromptProvenance : undefined;
    this.memoryPromptProvenance = provenance;
    this.messages[0] = withPromptProvenance(first, content, provenance);
  }

  /** Carry saved provenance across an edit after the memory span (skill catalog resizing), refreshing its digest. */
  private adjustedSystemPromptProvenance(first: ChatMessage, content: string): void {
    const previous = first.memoryPromptProvenance ?? this.memoryPromptProvenance;
    const offsets = validProvenanceOffsets(previous, content);
    this.memoryPromptProvenance = offsets ? { ...offsets, promptDigest: promptDigestOf(content) } : undefined;
  }

  /** User messages the pinned ledger already carries (the objective and steering); compaction does not repeat them. */
  private pinnedUserText(text: string): boolean {
    if (!this.objective) return false;
    return text.startsWith(STEERING_PREFIX) || text.startsWith(this.objective.objective);
  }

  /**
   * Resume: a `verified` requirement rests on a verifier run of the workspace as it was then. It stays verified only if
   * that run's recorded inputs equal the candidate identity now (the one receipts use); otherwise, or when the identity
   * cannot be computed, it is demoted. Also keeps the unbound-pass marker from the recovered baseline record.
   */
  private recheckOnResume(): void {
    if (this.objective) {
      const current = this.verifierState()?.inputs;
      invalidateVerified(this.objective, "the workspace changed since the verifier run (resumed task)", undefined, (r) => Boolean(current) && r.verifiedBy?.inputs === current);
    }
    const recorded = this.untrustedRecoveredBaseline;
    this.recoveredUnboundVerifier = recorded?.command && recorded.verifierUnbindableReason && !recorded.verifier
      ? { command: recorded.command, reason: recorded.verifierUnbindableReason }
      : undefined;
  }

  /** The workspace state a verifier result must match to still apply (see priorAttempt). */
  private verifierState(): { inputs: string; epoch: string; mutationSeq: number; external: string } | undefined {
    try {
      const inputs = this.candidateTracker.computeCandidateIdentitySync(this.config.workspace).candidateId;
      return { inputs, epoch: this.epoch, mutationSeq: this.mutationSeq, external: externalInputsFingerprint(this.config.workspace) };
    } catch {
      return undefined;
    }
  }

  /**
   * The state an action's repetition is judged against (core/execution_tracking.ts): workspace content identity, git
   * index, content of ignored dependency/environment inputs, PATH. "unknown" when it cannot be established, or when
   * establishing it proved too costly earlier in this turn; the reason is kept in `stateIdentityUncertainty`.
   */
  private workspaceStateIdentity(): string {
    if (this.stateIdentityDisabled) return "unknown";
    const started = Date.now();
    try {
      const workspace = this.config.workspace;
      const candidate = computeCandidateIdentitySync(workspace).candidateId;
      let index = "no-git";
      try {
        index = gitIndexIdentity(workspace);
      } catch (err: any) {
        // Only git exiting non-zero (not a repository) is "no-git". A git that hangs (ETIMEDOUT) or whose output
        // overflows the buffer (ENOBUFS) did not report: the state is unknown (the outer catch), never "equal".
        if (typeof err?.status !== "number") throw err;
      }
      const id = combineState([candidate, index, externalInputsContentIdentity(workspace)]);
      const took = Date.now() - started;
      if (took > STATE_IDENTITY_BUDGET_MS) {
        this.stateIdentityDisabled = true;
        this.stateIdentityUncertainty = `establishing the workspace state took ${took} ms; for the rest of this turn repeated actions are judged without it (state reported as unknown)`;
      }
      return id;
    } catch (err: any) {
      this.stateIdentityUncertainty = `the workspace state could not be established (${String(err?.message ?? err).slice(0, 160)})`;
      // A git that hangs would cost another full timeout on every later read: stop trying for the rest of the turn.
      if (err?.code === "ETIMEDOUT") this.stateIdentityDisabled = true;
      return "unknown";
    }
  }

  /** What the acceptance ledger asserts now (not the plan): a new value is ledger progress. */
  private ledgerProgressIdentity(): string {
    return ledgerStateIdentity(this.objective?.requirements ?? [], this.verificationEvidence ?? null);
  }

  /** Answers to the questions a previous headless run was blocked on. They bind to the decision by id. */
  public setOperatorAnswers(answers: ReadonlyMap<string, NeedsInputOption>): void {
    for (const [id, answer] of answers) this.operatorAnswers.set(id, answer);
  }

  /**
   * A headless run needs a decision: the operator's recorded answer if there is one ("approve" | "decline"), otherwise
   * the question is recorded (the first one wins) and "ask" is returned: the caller refuses the action and the turn
   * ends BLOCKED / NEEDS_INPUT.
   */
  private headlessDecision(question: NeedsInputQuestion): NeedsInputOption | "ask" {
    const answer = this.operatorAnswers.get(question.id);
    if (answer) return answer;
    // Only the top-level run can hand a question to the operator. A subagent keeps its questions on itself, stops, and
    // returns them in its result; the parent records them (acceptSubagentQuestions).
    if (this.depth === 0) this.pendingNeedsInput ??= question;
    else if (!this.subagentQuestions.some((q) => q.id === question.id)) {
      this.subagentQuestions.push({ ...question, subagent: { depth: this.depth, objective: this.subagentObjective.slice(0, 160) } });
    }
    return "ask";
  }

  /**
   * VC-9: questions a delegated subagent returned. The first becomes the turn's question and the rest are listed behind
   * it (never overwritten). Subagents cannot spawn subagents, so only the top-level run receives them.
   */
  public acceptSubagentQuestions(questions: readonly NeedsInputQuestion[]): void {
    for (const q of questions) {
      if (!this.pendingNeedsInput) this.pendingNeedsInput = q;
      else if (this.pendingNeedsInput.id !== q.id && !this.furtherNeedsInput.some((x) => x.id === q.id)) this.furtherNeedsInput.push(q);
    }
  }

  /** The newest recorded PASSED verifier attempt that still describes the current workspace, if any. */
  private currentPassingAttempt(): import("./core/objective.js").VerificationAttempt | undefined {
    const ledger = this.objective;
    const state = this.verifierState();
    if (!ledger || !state) return undefined;
    for (let i = ledger.verification.length - 1; i >= 0; i--) {
      const a = ledger.verification[i];
      if (a.status === "SKIPPED_UNCHANGED_INPUTS" || a.requirementId) continue;
      const same = a.inputs === state.inputs && a.epoch === state.epoch && a.mutationSeq === state.mutationSeq && a.external === state.external;
      return same && a.status === "PASSED" ? a : undefined;
    }
    return undefined;
  }

  /**
   * Runs a constraint's own verifier through the same approval gate and runner as every other verifier, unless an
   * attempt of that command already stands on the current workspace. The run is recorded against the requirement.
   */
  private async runRequirementVerifier(requirement: { id: string; verifierSource?: string }, command: string): Promise<string | undefined> {
    return runRequirementVerifierImpl.call(this, requirement, command);
  }

  private activity(phase: AgentActivity["phase"], extra: { tool?: string; subject?: string } = {}): void {
    const turn = this.activeTurn;
    if (!turn || !this.observer?.onActivity) return;
    try {
      this.observer.onActivity({ phase, step: turn.step, segment: this.objective?.continuation.segments ?? 1, ...extra });
    } catch {}
  }

  public getContextBudget(): TokenBudget {
    const limit = this.contextLimit();
    return calculateContextBudget(this.messages, this.getEffectiveTools(), limit);
  }

  /**
   * What admission keeps free beside the prompt: the output allowance (advertised by the provider, set by the operator,
   * or the client default, see provider_capabilities.ts) and the tool-output headroom, a scheduling policy for the next
   * tool results (min(4096, context/8) unless configured). Neither is a measurement.
   */
  private getContextReserves(): { completion: number; toolResponse: number; total: number } {
    const limits = this.effectiveLimits();
    const completion = limits.outputAllowance;
    const toolResponse = toolHeadroomPolicy(limits.contextLimit, this.config.toolResponseReserveTokens);
    return { completion, toolResponse, total: completion + toolResponse };
  }

  /** The selected model's context and output limits from the models.dev data, for cloud providers only (never the appliance). */
  private referenceLimits(): { context?: number; output?: number } | undefined {
    const provider = this.config.provider;
    if (!provider || !this.config.model) return undefined;
    const model = snapshotModel(provider, this.config.model);
    return model ? { context: model.context, output: model.output } : undefined;
  }

  /**
   * The limits in effect, resolved on every read from the last advertisement and the operator's current settings
   * (resolveLimits): a changed `--context-limit` or allowance takes effect at once, without waiting for a refresh.
   */
  private effectiveLimits(): ReturnType<typeof resolveLimits> {
    const resolved = resolveLimits(this.capabilities?.advertised, this.config.contextLimit, this.config.completionReserveTokens, this.referenceLimits());
    // A worker that rejected this turn's request for capacity named its window: it caps the rest of the turn.
    const limits = this.rejectedWindow !== undefined && this.rejectedWindow < resolved.contextLimit ? { ...resolved, contextLimit: this.rejectedWindow } : resolved;
    // The capabilities keep what the provider advertised; the turn's cap is not an advertisement.
    if (this.capabilities) Object.assign(this.capabilities, resolved);
    return limits;
  }

  /** The window of the worker that rejected this turn's request for capacity, for the rest of the turn (cleared at the next turn). */
  private rejectedWindow?: number;
  /** Safe target prompt budget (~80% of fallback ceiling) when compacting for a smaller fallback worker in a heterogeneous pool. */
  private rejectedFallbackTargetTokens?: number;
  public noteRejectedWindow(window: number | undefined, opts?: { availableFallbackContext?: number }): void {
    this.rejectedWindow = window;
    if (window === undefined || opts?.availableFallbackContext === undefined) {
      this.rejectedFallbackTargetTokens = undefined;
      return;
    }
    const reserves = this.getContextReserves();
    this.rejectedFallbackTargetTokens = Math.min(
      Math.floor(window * 0.80),
      Math.max(0, window - reserves.completion - reserves.toolResponse),
    );
  }
  public rejectedContextWindow(): number | undefined { return this.rejectedWindow; }

  /**
   * The client estimate of a request, scaled by the last measured/estimated ratio when the connection counts requests
   * (estimateScale): admission's compaction ladder then aims at what the provider will actually count.
   */
  private scaledBudget(messages: ChatMessage[], contextLimit: number, tools: ToolDefinition[] = this.getEffectiveTools()): TokenBudget {
    const budget = calculateContextBudget(this.requestMessages(messages), tools, contextLimit);
    return this.estimateScale === 1 ? budget : { ...budget, totalActiveTokens: Math.ceil(budget.totalActiveTokens * this.estimateScale) };
  }

  /** The context window in effect: advertised capacity, the operator's setting, or the client default (in that order of authority, see resolveLimits). */
  private contextLimit(): number {
    return this.effectiveLimits().contextLimit;
  }

  /** Sizing and counting evidence for receipts: what the limits were, where they came from, how the last request was counted. */
  private tokenAccounting(): NonNullable<TurnResult["tokenAccounting"]> {
    const caps = this.capabilities;
    const reserves = this.getContextReserves();
    const last = this.lastRequestCount;
    return {
      contextLimit: this.contextLimit(),
      contextSource: caps?.contextSource ?? (this.config.contextLimit ? "operator" : "client_default"),
      outputAllowance: reserves.completion,
      outputSource: caps?.outputSource ?? (this.config.completionReserveTokens ? "operator" : "client_default"),
      toolHeadroomPolicy: reserves.toolResponse,
      discovery: caps?.discovery ?? "unknown",
      tokenCounting: caps?.tokenCounting ?? "unknown",
      ...(caps?.advertised?.limitsVersion ? { limitsVersion: caps.advertised.limitsVersion } : {}),
      ...(caps?.advertised?.workers?.length ? { workers: caps.advertised.workers } : {}),
      ...(last
        ? {
            lastRequest: {
              step: last.step,
              promptTokens: last.promptTokens,
              source: last.source,
              clientEstimate: last.estimate,
              ...(last.workerId ? { countedWorker: last.workerId } : {}),
              ...(last.detail ? { uncertainty: last.detail } : {}),
              ...(last.admitted?.promptTokens !== undefined ? { admittedTokens: last.admitted.promptTokens, admittedSource: last.admitted.source } : {}),
              ...(last.admitted?.workerId ? { admittedWorker: last.admitted.workerId } : {}),
              ...(last.workerDiffers ? { workerDiffers: true } : {}),
            },
          }
        : {}),
    };
  }

  public getProviderCapabilities(): ProviderCapabilities | undefined {
    return this.capabilities;
  }

  /**
   * What the gateway reported about the request it admitted (response headers): its own count (`exact_admitted`), the
   * worker and pool it routed to, and the limits in force there. A different worker than the counted one, or a capacity
   * other than the one in effect, is recorded and makes the next step re-read the provider's capabilities.
   */
  private noteAdmission(client: LocalLlmClient, step: number): void {
    const admitted = typeof client.getLastAdmission === "function" ? client.getLastAdmission() : undefined;
    if (!admitted) return;
    const counted = this.lastRequestCount?.step === step ? this.lastRequestCount : undefined;
    const workerDiffers = Boolean(counted?.workerId && admitted.workerId && counted.workerId !== admitted.workerId);
    if (counted) {
      counted.admitted = admitted;
      counted.workerDiffers = workerDiffers;
    }
    const advertisedContext = this.capabilities?.advertised?.contextLength;
    if (admitted.contextLimit && admitted.contextLimit !== (typeof advertisedContext === "number" ? advertisedContext : this.contextLimit())) {
      this.capabilitiesStale = `admitted on ${admitted.workerId ?? "a worker"} with context ${admitted.contextLimit} (advertised: ${advertisedContext ?? "none"})`;
    }
    if (diagnosticLogEnabled()) {
      console.log(`[token_count] step=${step} admitted source=${admitted.source ?? "none"} prompt_tokens=${admitted.promptTokens ?? "?"} worker=${admitted.workerId ?? "?"} pool=${admitted.pool ?? "?"} limits_version=${admitted.limitsVersion ?? "?"} context_limit=${admitted.contextLimit ?? "?"}${counted ? ` counted_source=${counted.source} counted_tokens=${counted.promptTokens} counted_worker=${counted.workerId ?? "?"}` : ""}${workerDiffers ? " worker_differs=true" : ""}${admitted.clamped ? " clamped=true" : ""}`);
    }
  }

  public getLastRequestCount(): (RequestCount & { estimate: number; step: number; admitted?: AdmissionReport; workerDiffers?: boolean }) | undefined {
    return this.lastRequestCount;
  }

  /** Prime the session budget without turning an advertisement into a persistent operator cap. */
  public async discoverStartupContext(): Promise<void> {
    const { endpoint, model, provider, contextLimit } = this.config;
    if (provider || contextLimit !== undefined || model === "local-model" ||
        endpoint !== operatorSetting("LOCAL_LLM_ENDPOINT")) return;
    await this.refreshCapabilities(this.client, "startup", false, AbortSignal.timeout(2_000));
  }

  /** Runs one auxiliary role's request under that route's limits, then restores the limits of the active route. */
  private async withRoleCapabilities<T>(client: LocalLlmClient, reason: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    const active = { capabilities: this.capabilities, key: this.capabilitiesKey, checkedAt: this.capabilitiesCheckedAt };
    await this.refreshCapabilities(client, reason, false, signal);
    try {
      return await run();
    } finally {
      this.capabilities = active.capabilities;
      this.capabilitiesKey = active.key;
      this.capabilitiesCheckedAt = active.checkedAt;
    }
  }

  /**
   * Apply a refreshed `/.well-known/nexus-provider.json` manifest to the live client and
   * cached provider capabilities (updating compaction `contextLimit`, `outputAllowance`, and durability timeouts).
   */
  public applyProviderManifest(
    manifest: import("./core/provider_capabilities.js").ManifestCapabilitySource & {
      durabilityHints?: import("./provider/discovery.js").NexusProviderDurabilityHints;
    },
  ): void {
    this.config.fastModel = manifest.profiles.fast?.model;
    this.bindFastModel();
    let advertised: Advertisement | undefined;
    for (const client of new Set([this.client, this.plannerClient, this.coderClient, ...this.roleClients.values()])) {
      if (!sameServer(client.getActiveEndpoint?.() ?? this.config.endpoint, this.config.endpoint)) continue;
      const limits = client.applyProviderManifest?.(manifest);
      if (client === this.client) advertised = limits;
    }
    if (!advertised) return;
    const limits = resolveLimits(
      advertised,
      this.config.contextLimit,
      this.config.completionReserveTokens,
      this.referenceLimits(),
    );
    this.capabilities = {
      model: this.client.getModel(),
      observedAt: new Date().toISOString(),
      discovery: "supported",
      advertised,
      tokenCounting: advertised.tokenize ? "supported" : "unsupported",
      ...limits,
    };
    this.capabilitiesKey = `${this.client.getActiveEndpoint?.() ?? ""}|${this.client.getModel()}`;
    this.capabilitiesCheckedAt = Date.now();
    this.client.setOutputAllowance?.(limits.outputAllowance);
  }

  /**
   * Discovers (or refreshes) what the connection `client` advertises: context capacity, output allowance, limits
   * version, serving workers and request counting. Network only when nothing is known for this endpoint and model,
   * when `force` (model or routing changed, capacity rejected, a different worker or capacity was observed), or after
   * CAPABILITY_TTL_MS. Failure is scoped to this capability: the connection keeps the operator's or default limits,
   * labelled as such. Never consults another endpoint or provider.
   */
  private async refreshCapabilities(client: LocalLlmClient, reason: string, force = false, signal?: AbortSignal): Promise<void> {
    if (this.depth > 0 && this.capabilities) return;
    // Clients without discovery (test doubles, minimal connections) keep the configured or default limits.
    if (typeof client.discoverAdvertisement !== "function" || typeof client.getModel !== "function") return;
    const key = `${client.getActiveEndpoint?.() ?? ""}|${client.getModel()}`;
    const current = this.capabilities;
    const fresh = current && this.capabilitiesKey === key && Date.now() - this.capabilitiesCheckedAt < CAPABILITY_TTL_MS;
    if (fresh && !force) return;
    let found: Awaited<ReturnType<LocalLlmClient["discoverAdvertisement"]>>;
    try {
      found = await client.discoverAdvertisement(signal);
    } catch {
      if (reason !== "startup") return; // cancelled: keep what is known
      // Cache the failed probe too, so the first turn does not immediately wait for a second catalog read.
      found = { state: "unavailable" };
    }
    this.capabilitiesCheckedAt = Date.now();
    // A temporarily unreadable catalog keeps the last valid advertisement for the same connection.
    const advertised = found.state === "unavailable" && this.capabilitiesKey === key ? current?.advertised : found.advertised;
    const limits = resolveLimits(found.state === "supported" || advertised ? advertised : undefined, this.config.contextLimit, this.config.completionReserveTokens, this.referenceLimits());
    const tokenCounting = !advertised?.tokenize ? "unsupported" : this.tokenCountingState === "unavailable" && Date.now() < this.tokenCountingCooldownUntil ? "unavailable" : "supported";
    const next: ProviderCapabilities = {
      model: client.getModel(),
      observedAt: new Date().toISOString(),
      discovery: found.state === "unavailable" && advertised ? "supported" : found.state,
      ...(found.detail ? { discoveryDetail: found.state === "unavailable" && advertised ? `refresh failed (${found.detail}); last advertisement kept` : found.detail } : {}),
      ...(advertised ? { advertised } : {}),
      tokenCounting,
      ...(tokenCounting === "unavailable" && this.tokenCountingDetail ? { tokenCountingDetail: this.tokenCountingDetail } : {}),
      ...limits,
    };
    const changed = !current || this.capabilitiesKey !== key || advertisementChanged(current.advertised, next.advertised) || current.contextLimit !== next.contextLimit || current.outputAllowance !== next.outputAllowance;
    this.capabilities = next;
    this.capabilitiesKey = key;
    client.setOutputAllowance?.(next.outputAllowance);
    if (changed && reason !== "startup") {
      const line = `[provider_capabilities] reason=${reason} model=${next.model} ${describeCapabilities(next)}`;
      if (diagnosticLogEnabled()) console.log(line);
      if (current && this.capabilitiesKey === key && this.activeTurn) {
        const text = `Provider limits changed (${reason}): ${describeCapabilities(next)}.`;
        if (this.observer?.onNotice) this.observer.onNotice(text);
      }
    }
  }

  /**
   * Measures the admitted request through the connection's request counting, when it advertises one; otherwise the
   * request rests on the client estimate, which is said. A measured count that would not fit re-runs admission with
   * the estimates calibrated to the measurement (at most twice), then refuses. Strict counting (operator opt-in) refuses
   * a request that could not be measured on a worker; normally an unmeasured request proceeds on the estimate.
   */
  private async measureAdmission(client: LocalLlmClient, step: number, requestId: string, signal?: AbortSignal): Promise<void> {
    const strict = Boolean(this.config.strictTokenCount);
    let memoryRetries = 0;
    let estimateRetries = 0;
    for (let round = 0; ; round++) {
      const limit = this.contextLimit();
      const reserves = this.getContextReserves();
      const messages = this.requestMessages(this.messages);
      const memoryDigest = this.lastRequestMemoryDigest;
      const tools = this.getEffectiveTools();
      const toolsDigest = JSON.stringify(tools);
      const estimate = calculateContextBudget(messages, tools, limit).totalActiveTokens;
      const caps = this.capabilities;
      let count: RequestCount | undefined;
      let unmeasured: string | undefined;
      const canTokenize = Boolean(
        caps?.advertised?.tokenize ||
        caps?.advertised?.via === "llamacpp" ||
        caps?.advertised?.via === "vllm"
      );
      if (!canTokenize) {
        unmeasured = caps?.discovery === "unavailable" ? `capability discovery unavailable (${caps.discoveryDetail ?? "no detail"})` : "the connection advertises no request counting";
      } else if (this.tokenCountingState === "unavailable" && Date.now() < this.tokenCountingCooldownUntil) {
        unmeasured = `request counting unavailable (${this.tokenCountingDetail ?? "no detail"})`;
      } else if (this.tokenCountingState === "unsupported") {
        unmeasured = !caps?.advertised?.tokenize ? "the connection advertises no request counting" : `request counting unsupported (${this.tokenCountingDetail ?? "no detail"})`;
      } else {
        try {
          count = await client.countRequestTokens(messages, tools, requestId, signal);
          this.tokenCountingState = "supported";
          this.tokenCountingDetail = undefined;
          if (caps) caps.tokenCounting = "supported";
        } catch (err) {
          if (err instanceof TokenCountError && err.kind === "aborted") throw new InferenceError("aborted", "operator", "Request counting cancelled by operator", { requestId, failoverEligible: false });
          const kind = err instanceof TokenCountError ? err.kind : "unavailable";
          this.tokenCountingState = kind === "unsupported" ? "unsupported" : "unavailable";
          this.tokenCountingDetail = `${kind}: ${String(err instanceof Error ? err.message : err).slice(0, 160)}`;
          this.tokenCountingCooldownUntil = Date.now() + TOKEN_COUNT_COOLDOWN_MS;
          if (caps) {
            caps.tokenCounting = this.tokenCountingState;
            if (caps.advertised?.tokenize || kind !== "unsupported") {
              caps.tokenCountingDetail = this.tokenCountingDetail;
            }
          }
          unmeasured = !caps?.advertised?.tokenize && kind === "unsupported"
            ? "the connection advertises no request counting"
            : `request counting ${this.tokenCountingDetail}`;
        }
      }
      // A live memory or tool change after admission (or during asynchronous counting) invalidates the counted
      // pair: re-admit and re-measure the fresh projection instead of binding an unchecked payload.
      this.requestMessages(this.messages);
      const memoryChangedAfterCount = this.lastRequestMemoryDigest !== memoryDigest;
      const toolsChangedAfterCount = JSON.stringify(this.getEffectiveTools()) !== toolsDigest;
      if (memoryChangedAfterCount || toolsChangedAfterCount) {
        if (memoryRetries++ >= 3) {
          throw new ContextBudgetError(estimate, reserves.completion, reserves.toolResponse, limit, { source: "client_estimate", unmeasured: "memory or tools changed repeatedly during admission" });
        }
        this.admittedRequest = undefined;
        await this.admitWithFindings(client, step, requestId, signal);
        round = -1;
        continue;
      }
      const source: CountSource = count?.source ?? "client_estimate";
      const tokens = count?.promptTokens ?? estimate;
      const promptCeiling = this.rejectedFallbackTargetTokens;
      const promptEstimate = this.estimateScale === 1 ? estimate : Math.ceil(estimate * this.estimateScale);
      const fitsAdmission = (promptTokens: number): boolean =>
        isContextAdmissible(promptTokens, limit, reserves.completion, reserves.toolResponse)
        && (promptCeiling === undefined || promptTokens <= promptCeiling);
      this.lastRequestCount = { promptTokens: tokens, source, estimate, step, ...(count?.workerId ? { workerId: count.workerId } : {}), ...(count?.limitsVersion ? { limitsVersion: count.limitsVersion } : {}), ...(count?.contextLength ? { contextLength: count.contextLength } : {}), ...(unmeasured ? { detail: unmeasured } : {}) };
      if (diagnosticLogEnabled()) {
        console.log(`[token_count] step=${step} request_id=${requestId} source=${source} prompt_tokens=${tokens} client_estimate=${estimate} context_limit=${limit} (${caps?.contextSource ?? "client_default"}) output_allowance=${reserves.completion} (${caps?.outputSource ?? "client_default"}) tool_headroom_policy=${reserves.toolResponse}${count?.workerId ? ` worker=${count.workerId}` : ""}${count?.limitsVersion ? ` limits_version=${count.limitsVersion}` : ""}${unmeasured ? ` unmeasured="${unmeasured}"` : ""}`);
      }
      if (strict && source !== "exact_sampled_worker" && source !== "exact_admitted") {
        throw new ContextBudgetError(tokens, reserves.completion, reserves.toolResponse, limit, { source, unmeasured: `strict counting: ${unmeasured ?? `only a ${source} count is available`}` });
      }
      if (!count) {
        if (fitsAdmission(promptEstimate)) {
          this.admittedRequest = { messages, tools, memoryDigest };
          return;
        }
        if (this.shedNextMemoryStage(step, requestId, "estimate_overflow") || estimateRetries++ < 2) {
          this.admittedRequest = undefined;
          await this.admitWithFindings(client, step, requestId, signal);
          round = -1;
          continue;
        }
        throw new ContextBudgetError(promptEstimate, reserves.completion, reserves.toolResponse, limit, { source, ...(unmeasured ? { unmeasured } : {}) });
      }
      // The counted worker reports a different capacity than the provider advertised: refresh before relying on either.
      // (Compared with the advertised capacity, not the limit in effect, which an operator may have set lower.)
      const advertisedContext = caps?.advertised?.contextLength;
      if (count.contextLength && typeof advertisedContext === "number" && count.contextLength !== advertisedContext && round === 0) {
        await this.refreshCapabilities(client, `counted worker ${count.workerId ?? "?"} reports context ${count.contextLength}`, true, signal);
        continue;
      }
      if (estimate > 0) this.estimateScale = Math.min(4, Math.max(0.5, count.promptTokens / estimate));
      if (fitsAdmission(count.promptTokens)) {
        this.admittedRequest = { messages, tools, memoryDigest };
        return;
      }
      if (round >= 2) {
        if (this.shedNextMemoryStage(step, requestId, "measured_overflow")) {
          this.admittedRequest = undefined;
          await this.admitWithFindings(client, step, requestId, signal);
          round = -1;
          continue;
        }
        throw new ContextBudgetError(count.promptTokens, reserves.completion, reserves.toolResponse, limit, { source });
      }
      // Measured over budget: admit again with estimates calibrated to the measurement (compacting further).
      this.admittedRequest = undefined;
      await this.admitWithFindings(client, step, requestId, signal);
    }
  }

  /**
   * @param unseen tool results in `messages` the model has not been shown yet (default: those after the last
   *   assistant message in `messages`).
   */
  private summarizeDiscardedHistory(messages: ChatMessage[], detailBudgetChars: number, unseen: ReadonlySet<ChatMessage> = new Set(this.unseenToolResults(messages).map((index) => messages[index]))): CanonicalDurableSummary {
    const filesRead = new Set<string>();
    const filesModified = new Set<string>();
    const uncertainOperations = new Set<string>();
    const commandsExecuted: string[] = [];
    const reconstructibleCalls = new Map<string, { name: string; serializedArgs: string }>();
    const callKeys = new Map<string, string>();
    // Notes that carry tool observations' full output, from tool results (bound to the nearest preceding call with
    // their id: providers may reuse ids across steps) and from the records being folded in.
    const observationNotes = new Map<string, Set<string>>();
    const carriesObservation = (note: string, key: string) => {
      const keys = observationNotes.get(note) ?? new Set<string>();
      keys.add(key);
      observationNotes.set(note, keys);
    };
    // Observations whose output was truncated before the model saw it: never fully observed, whatever note survives.
    const partialObservations = new Set<string>();
    const seenKeys = new Set<string>();
    const unseenKeys = new Set<string>();
    const keyPaths = new Map<string, string>();
    // Call order of each path's latest write and each observation's latest call: a source changed after it was observed.
    const lastWrite = new Map<string, number>();
    const lastCall = new Map<string, number>();
    // A write counts as made only once its own result shows it succeeded: a denied, refused, failed or unanswered call changed nothing,
    // while an unknown or unsettled mutating outcome is recorded explicitly under Uncertain / unverified operations.
    const pendingMutations = new Map<string, { tool: string; target: string; rawCommand?: string; writesFile: boolean; order: number }>();
    const mutatingTools = new Set(["write_file", "edit_file", "patch_file", "delete_file", "run_command", "spawn_subagent", "manage_knowledge"]);
    const fileWriteTools = new Set(["write_file", "edit_file", "patch_file"]);
    let callOrder = 0;
    const toolCallCounts = new Map<string, number>();
    const toolResultCounts = new Map<string, number>();
    const priorTasks: string[] = [];
    const durableNotes: string[] = [];
    const durableNoteKeys = new Set<string>();
    const trustedRecords = new Map<string, CanonicalDurableProvenance>();
    const reconstructibleQueryTools = new Set(["file_tree", "list_dir", "find_files", "file_info", "outline_file", "cst_symbols", "hybrid_search", "trigram_search"]);
    const validReconstructibleArgs = (name: string, rawArgs: unknown): string | undefined => {
      let args: unknown;
      try {
        args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
      } catch {
        return undefined;
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
      const prototype = Object.getPrototypeOf(args);
      if (prototype !== Object.prototype && prototype !== null) return undefined;
      const values = args as Record<string, unknown>;
      const optionalString = (key: string) => values[key] === undefined || (typeof values[key] === "string" && values[key] !== "");
      const optionalNumber = (key: string) => values[key] === undefined || (typeof values[key] === "number" && Number.isFinite(values[key]));
      if (name === "file_tree" || name === "list_dir") {
        if (Object.keys(values).some((key) => !["path", "max_depth"].includes(key))) return undefined;
        if (!optionalString("path") || !optionalNumber("max_depth")) return undefined;
      } else if (name === "find_files") {
        if (Object.keys(values).some((key) => !["pattern", "max_results"].includes(key))) return undefined;
        if (typeof values.pattern !== "string" || values.pattern.length === 0 || !optionalNumber("max_results")) return undefined;
      } else if (name === "file_info" || name === "outline_file") {
        if (Object.keys(values).some((key) => key !== "path")) return undefined;
        if (typeof values.path !== "string" || values.path.length === 0) return undefined;
      } else if (name === "cst_symbols") {
        if (Object.keys(values).some((key) => !["path", "query"].includes(key))) return undefined;
        if (typeof values.path !== "string" || values.path.length === 0 || !optionalString("query")) return undefined;
      } else if (name === "hybrid_search" || name === "trigram_search") {
        if (typeof values.query !== "string" || values.query.length === 0) return undefined;
        if (!optionalString("path") || !optionalString("mode") || !optionalNumber("limit") || !optionalNumber("max_results")) return undefined;
      } else {
        return undefined;
      }
      try {
        return JSON.stringify(values);
      } catch {
        return undefined;
      }
    };
    for (const message of messages) {
      if (message.role === "assistant" && message.tool_calls) {
        for (const call of message.tool_calls) {
          const id = typeof call?.id === "string" && call.id.trim() ? call.id : undefined;
          if (id) toolCallCounts.set(id, (toolCallCounts.get(id) || 0) + 1);
        }
      }
      if (message.role === "tool" && typeof message.tool_call_id === "string" && message.tool_call_id.trim()) {
        const id = message.tool_call_id;
        toolResultCounts.set(id, (toolResultCounts.get(id) || 0) + 1);
      }
    }
    const addDurableNote = (note: string) => {
      const key = note;
      if (key && !durableNoteKeys.has(key)) {
        durableNoteKeys.add(key);
        durableNotes.push(note);
      }
    };

    for (const message of messages) {
      const normalizedContent = normalizeMessageContent(message.content);
      const contentText = normalizedContent.text.join("");
      if (message.role === "system" && contentText) {
        const provenance = canonicalDurableProvenance.get(this)?.get(message);
        let isTrustedRecord = false;
        if (provenance?.content === contentText) {
          const canonicalPrefix = "[Structured Context Memory - durable task state]\n";
          try {
            const parsed = contentText.startsWith(canonicalPrefix)
              ? JSON.parse(contentText.slice(canonicalPrefix.length))
              : undefined;
            isTrustedRecord = parsed?.version === 2 &&
              JSON.stringify(parsed.notes) === JSON.stringify(provenance.notes) &&
              JSON.stringify(parsed.currentPlanStates) === JSON.stringify(provenance.planStates) &&
              JSON.stringify(parsed.currentPlan) === JSON.stringify(provenance.planStates.length === 1 ? provenance.planStates[0].phases : []);
          } catch {
            isTrustedRecord = false;
          }
        }
        if (isTrustedRecord && provenance) {
          trustedRecords.set(provenance.recordId, provenance);
          for (const note of provenance.notes) addDurableNote(note);
          for (const [index, key] of provenance.retainedObservations) {
            if (provenance.notes[index] !== undefined) carriesObservation(provenance.notes[index], key);
          }
        } else {
          // Record-shaped ordinary or modified message content has no Nexus
          // authority. Preserve the entire payload as opaque text.
          const opaque = `Earlier system message: ${contentText}`;
          addDurableNote(opaque);
          // Its claims can only mark more output as removed later (stricter completion), never establish anything.
          for (const [, key] of recordedRetainedObservations(contentText)) carriesObservation(opaque, key);
          // Recorded findings are labelled model claims, not authority: they stay findable after a restart.
          for (const note of recordedFindings(contentText)) addDurableNote(note);
        }
      }
      // Earlier requests are the operator's: Nexus's own notes are not tasks (CTX-06).
      if (message.role === "user" && contentText && !this.pinnedUserText(contentText) && !isHarnessNote(message)) {
        if (!priorTasks.includes(contentText)) priorTasks.push(contentText);
      }
      if (message.role === "assistant" && message.tool_calls) {
        for (const call of message.tool_calls) {
          let args: Record<string, any> = {};
          const rawArgs = call?.function?.arguments;
          try {
            const parsed = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
          } catch {}
          const name = typeof call?.function?.name === "string" ? call.function.name : "";
          const id = typeof call?.id === "string" && call.id.trim() ? call.id : undefined;
          if (id && name) callKeys.set(id, observationKey(name, rawArgs));
          if (id && name && typeof args.path === "string") keyPaths.set(observationKey(name, rawArgs), args.path);
          callOrder++;
          if (name) lastCall.set(observationKey(name, rawArgs), callOrder);
          const serializedArgs = reconstructibleQueryTools.has(name)
            ? validReconstructibleArgs(name, rawArgs)
            : undefined;
          if (id && toolCallCounts.get(id) === 1 && serializedArgs) {
            reconstructibleCalls.set(id, { name, serializedArgs });
          }
          if (["read_file", "file_info"].includes(name) && args.path) filesRead.add(String(args.path));
          if (name === "batch_read" && Array.isArray(args.paths)) args.paths.forEach((value: string) => filesRead.add(String(value)));
          if (mutatingTools.has(name)) {
            const rawTarget = fileWriteTools.has(name) || name === "delete_file"
              ? String(args.path ?? args.file_path ?? args.target_file ?? "").trim()
              : name === "run_command"
                ? String(args.command ?? "").replace(/\s+/g, " ").trim().slice(0, 120)
                : name === "spawn_subagent"
                  ? String(args.profile ?? "subagent").trim()
                  : String(args.action ?? "knowledge").trim();
            if (id && toolCallCounts.get(id) === 1) {
              pendingMutations.set(id, {
                tool: name,
                target: rawTarget,
                ...(name === "run_command" && args.command ? { rawCommand: String(args.command) } : {}),
                writesFile: fileWriteTools.has(name),
                order: callOrder,
              });
            } else {
              uncertainOperations.add(`${name}${rawTarget ? ` ${rawTarget}` : ""} (ambiguous tool_call_id — outcome unverified)`);
            }
          }
        }
      }
      if (message.role === "assistant" && contentText) {
        addDurableNote(`Earlier assistant message: ${contentText}`);
      }
      if (message.role === "tool") {
        const id = typeof message.tool_call_id === "string" && message.tool_call_id.trim() ? message.tool_call_id : undefined;
        const key = id ? callKeys.get(id) : undefined;
        // A step's notices were for that step: a durable note keeps only what the tool returned.
        const outputText = withoutStepNotices(contentText);
        const pendingMutation = id ? pendingMutations.get(id) : undefined;
        const isUnknownOutcome =
          outputText.startsWith("No result was recorded for this call:")
          || outputText.startsWith("Operator reconciliation:")
          || /\bOUTCOME UNKNOWN\b/i.test(outputText)
          || /\boutcome (?:is |remains |may be )?unknown\b/i.test(outputText)
          || /\beffects?,? if any,? (?:are|may be) unknown\b/i.test(outputText)
          || /\bcould not be durably recorded\b/i.test(outputText)
          || /\bfiles may have changed\b/i.test(outputText)
          || /\bexecution=UNKNOWN\b/.test(outputText)
          || (outputText.startsWith("Error executing ") && /\b(?:timed out|exceeded its deadline|EPIPE|worker exited|transport dropped|connection reset|socket hang up|ECONNRESET)\b/i.test(outputText));
        const isDeniedOrNotExecuted =
          outputText.startsWith(RECOVERY_REFUSAL_PREFIX)
          || outputText.startsWith("Not executed:")
          || outputText.startsWith("Cancelled by operator before execution.")
          || (outputText.startsWith("Error executing ") && /\b(?:Execution was rejected by the user|User cancelled execution|requires operator approval|matches one interrupted with an unknown outcome)\b/i.test(outputText));
        const isFailed = isDeniedOrNotExecuted || outputText.startsWith("Error executing ");
        if (id && pendingMutation) {
          pendingMutations.delete(id);
          if (isUnknownOutcome) {
            uncertainOperations.add(`${pendingMutation.tool}${pendingMutation.target ? ` ${pendingMutation.target}` : ""} (outcome unknown — unverified)`);
          } else if (!isFailed) {
            if (pendingMutation.writesFile && pendingMutation.target) {
              filesModified.add(pendingMutation.target);
              lastWrite.set(pendingMutation.target, pendingMutation.order);
            }
            if (pendingMutation.tool === "run_command" && pendingMutation.rawCommand) {
              commandsExecuted.push(pendingMutation.rawCommand);
            }
          } else if (pendingMutation.tool === "run_command" && !isDeniedOrNotExecuted && pendingMutation.rawCommand) {
            commandsExecuted.push(pendingMutation.rawCommand);
          }
        }
        if (key) (unseen.has(message) ? unseenKeys : seenKeys).add(key);
        if (key && isTruncatedObservation(message)) {
          partialObservations.add(key);
        } else if (key && outputText.length && !isFailed && !isUnknownOutcome) {
          carriesObservation(`Earlier ${message.name || "tool"} output: ${outputText}`, key);
        }
        const reconstructibleCall = id ? reconstructibleCalls.get(id) : undefined;
        if (!normalizedContent.preserveOriginal && id && toolResultCounts.get(id) === 1 && reconstructibleCall && message.name === reconstructibleCall.name) {
          addDurableNote(`Reconstructible query retained for rerun: ${reconstructibleCall.name} ${reconstructibleCall.serializedArgs}`);
          continue;
        }
        if (outputText.length) addDurableNote(`Earlier ${message.name || "tool"} output: ${outputText}`);
      }
    }
    for (const unsettled of pendingMutations.values()) {
      uncertainOperations.add(`${unsettled.tool}${unsettled.target ? ` ${unsettled.target}` : ""} (unsettled — no recorded tool result)`);
    }

    // One version of each finding, oldest first: the copy this conversation keeps over a condensed or indexed copy an
    // earlier record carries. Findings without ids (recorded by an earlier version) come first, as they are.
    const findingSlot = durableNotes.findIndex((note) => note.startsWith(FINDINGS_PREFIX) || note.startsWith(ELIDED_FINDINGS_PREFIX));
    const storedFindings = new Set(this.findingNotes);
    let findings: string[] = [];
    for (const note of [...durableNotes.filter((note) => note.startsWith(FINDINGS_PREFIX)), ...this.findingNotes]) {
      const id = findingId(note);
      const at = id ? findings.findIndex((held) => findingId(held) === id) : findings.findIndex((held) => !findingId(held) && shortenedFrom(held, note));
      if (at >= 0) {
        if ((id && storedFindings.has(note)) || (isCondensedFinding(findings[at]) && !isCondensedFinding(note))) findings[at] = note;
      } else if (!findings.includes(note) && (id || !findings.some((held) => !findingId(held) && shortenedFrom(note, held)))) {
        findings.push(note);
      }
    }
    // A finding without an id is kept from here on under one (once: a copy already kept gives way to it), so it stays
    // listed and readable when the memory no longer shows it.
    const adopted: string[] = [];
    findings = findings.flatMap((note) => {
      if (findingId(note)) return [note];
      const kept = this.findingNotes.find((held) => findingId(held) && (withoutFindingId(held) === note || shortenedFrom(note, withoutFindingId(held))));
      if (kept) return [];
      const withId = `${FINDINGS_PREFIX}F${++this.findingSeq}; ${note.slice(FINDINGS_PREFIX.length)}`;
      const stored = this.findingNotes.indexOf(note);
      if (stored >= 0) this.findingNotes[stored] = withId;
      else adopted.push(withId);
      return [withId];
    });
    if (adopted.length) this.findingNotes = [...adopted, ...this.findingNotes];
    // Oldest first: as kept (findings kept only in an earlier record, before those kept here).
    const positions = new Map(this.findingNotes.map((held, index) => [findingId(held), index]));
    const position = (note: string) => positions.get(findingId(note)) ?? -1;
    findings.sort((left, right) => position(left) - position(right));
    for (let index = durableNotes.length - 1; index >= 0; index--) {
      const note = durableNotes[index];
      if (note.startsWith(FINDINGS_PREFIX) || note.startsWith(ELIDED_FINDINGS_PREFIX) || note === FINDINGS_OUTGROWN) durableNotes.splice(index, 1);
    }
    // Fit them to their budget, the oldest giving way first: shown condensed (the start of every claim, and what the
    // claims it cannot show mention), then only indexed (what it mentions), then named by id in one note. Each says how
    // to read it in full; the full text stays with the conversation.
    const findingsBudget = this.findingsBudgetChars();
    const shown = [...findings];
    let findingsChars = shown.reduce((total, note) => total + note.length, 0);
    this.findingsOutgrown = findingsChars > findingsBudget;
    // The newest, from output that has only just left the context, gives way only after every older one is indexed.
    const older = Array.from({ length: Math.max(0, shown.length - 1) }, (_, index) => index);
    for (const [reduce, indexes] of [[condenseFinding, older], [indexFinding, older], [condenseFinding, [shown.length - 1]], [indexFinding, [shown.length - 1]]] as const) {
      for (const index of indexes) {
        if (findingsChars <= findingsBudget || index < 0) break;
        const reduced = reduce(findings[index]);
        if (reduced.length >= shown[index].length) continue;
        findingsChars -= shown[index].length - reduced.length;
        shown[index] = reduced;
      }
    }
    let elided = 0;
    let elidedNote = "";
    while (findingsChars > findingsBudget && elided < shown.length) {
      findingsChars -= shown[elided].length + elidedNote.length;
      elided++;
      elidedNote = elidedFindingsNote(findings.slice(0, elided));
      findingsChars += elidedNote.length;
    }
    this.findingsCondensed = elided > 0 || shown.some((note, index) => note !== findings[index] || isCondensedFinding(note));
    this.findingsShown = { reduced: findings.filter((note, index) => index < elided || shown[index] !== note || isCondensedFinding(note)).length, total: findings.length };
    const recordedNotes = [...(elidedNote ? [elidedNote] : []), ...shown.slice(elided)];
    durableNotes.splice(findingSlot < 0 ? durableNotes.length : Math.min(findingSlot, durableNotes.length), 0, ...recordedNotes);
    if (this.findingsOutgrown) durableNotes.push(FINDINGS_OUTGROWN);
    // What this memory holds of each observation's findings: shown in full, or kept in full and shown only condensed,
    // indexed or by id. A copy an earlier version shortened is never held, as its full text was never kept.
    // A re-run is told findings are held only while they are; an observation whose findings are not is recorded again
    // when it next leaves.
    const findingsHeld = (key: string): "full" | "condensed" | undefined => {
      let held: "full" | "condensed" | undefined;
      findings.forEach((note, index) => {
        const header = note.split("\n", 1)[0];
        const sources = this.findingSources.get(findingIdentity(note));
        // A finding restored or lifted from an earlier record: its header lists its sources, each after "from " or "; ".
        const from = sources ? sources.has(key) : [`from ${key};`, `from ${key} (partial)`, `; ${key};`, `; ${key} (partial)`].some((listed) => header.includes(listed));
        if (!from) return;
        if (index >= elided && !isCondensedFinding(shown[index])) held = "full";
        else if (findingId(note) && !note.endsWith(LEGACY_SHORTENED) && held === undefined) held = "condensed";
      });
      return held;
    };
    const droppedFindings = new Set(Array.from(this.distilledObservations.keys()).filter((key) => !findingsHeld(key)));
    for (const key of droppedFindings) this.distilledObservations.delete(key);

    const freshSections: Array<[string, string[]]> = [
      ["Earlier task requests", priorTasks],
      ["Modified files", Array.from(filesModified)],
      ["Uncertain / unverified operations", Array.from(uncertainOperations)],
      ["Inspected files", Array.from(filesRead)],
      ["Recent commands", commandsExecuted],
    ];
    for (const [section, entries] of freshSections) {
      for (const entry of entries) {
        addDurableNote(`${section}: ${entry}`);
      }
    }

    // Bound raw message/tool body detail to the requested budget so stronger ladder passes
    // actually reclaim context (fixing no-op escalation when large tool outputs balloon the
    // durable record and keep post-compaction utilization above the proactive threshold).
    const notes = applyDetailBudget(durableNotes, detailBudgetChars);
    // Say exactly which observations left the conversation, and what the model had of each.
    const dropped = new Set<string>();
    for (const [note, keys] of observationNotes) if (!notes.includes(note)) for (const key of keys) dropped.add(key);
    for (const key of partialObservations) dropped.add(key);
    for (const [note, keys] of observationNotes) if (notes.includes(note)) for (const key of keys) dropped.delete(key);
    const removedObservations = Array.from(dropped);
    const heldPrefix = (key: string): string => {
      const held = findingsHeld(key);
      return held === "full" ? REMOVED_RECORDED : held === "condensed" ? REMOVED_CONDENSED : REMOVED_DROPPED;
    };
    const removalPrefix = (key: string): string => {
      if (partialObservations.has(key)) return REMOVED_PARTIAL;
      const path = keyPaths.get(key);
      const written = path === undefined ? undefined : lastWrite.get(path);
      if (written !== undefined && written > (lastCall.get(key) ?? 0) && !key.startsWith("write_file ") && !key.startsWith("edit_file ") && !key.startsWith("patch_file ")) return REMOVED_CHANGED;
      if (this.distilledObservations.has(key)) return heldPrefix(key);
      if (droppedFindings.has(key)) return REMOVED_DROPPED;
      if (seenKeys.has(key)) return REMOVED_UNRECORDED;
      if (unseenKeys.has(key)) return REMOVED_UNSEEN;
      return REMOVED_OBSERVATION;
    };
    // One removal note per observation, worded by what is known now (an earlier note may predate its findings).
    for (let index = notes.length - 1; index >= 0; index--) {
      const prefix = REMOVAL_PREFIXES.find((candidate) => notes[index].startsWith(candidate));
      if (!prefix) continue;
      const key = notes[index].slice(prefix.length);
      if (dropped.has(key)) notes.splice(index, 1);
      else if (prefix !== REMOVED_CHANGED && prefix !== REMOVED_PARTIAL && (this.distilledObservations.has(key) || droppedFindings.has(key) || prefix === REMOVED_RECORDED || prefix === REMOVED_CONDENSED || prefix === REMOVED_DROPPED)) {
        notes[index] = `${heldPrefix(key)}${key}`;
      }
    }
    for (const key of removedObservations) {
      const note = `${removalPrefix(key)}${key}`;
      if (!notes.includes(note)) notes.push(note);
    }
    boundMemoryNotes(notes, this.memoryNotesBudgetChars());
    const retainedObservations: Array<[number, string]> = [];
    for (const [note, keys] of observationNotes) {
      const index = notes.indexOf(note);
      if (index >= 0) for (const key of keys) retainedObservations.push([index, key]);
    }

    const inheritedSupersededPlanIds = new Set<string>();
    const inheritedPlanStates = new Map<string, DurablePlanState>();
    for (const record of trustedRecords.values()) {
      for (const id of record.supersededPlanStateIds) inheritedSupersededPlanIds.add(id);
      for (const state of record.planStates) {
        const key = JSON.stringify(state.phases);
        const existing = inheritedPlanStates.get(key);
        if (existing) {
          existing.equivalentIds = Array.from(new Set([
            ...(existing.equivalentIds || [existing.id]),
            ...(state.equivalentIds || [state.id]),
          ]));
        } else {
          inheritedPlanStates.set(key, { ...state, equivalentIds: state.equivalentIds || [state.id] });
        }
      }
    }
    let planStates = Array.from(inheritedPlanStates.values()).filter((state) =>
      !(state.equivalentIds || [state.id]).every((id) => inheritedSupersededPlanIds.has(id)));
    const planMatchesCurrent = this.activePlan.length > 0 && planStates.length === 1 &&
      JSON.stringify(planStates[0].phases) === JSON.stringify(this.activePlan);
    const supersededPlanStateIds = new Set(inheritedSupersededPlanIds);
    if (this.activePlan.length > 0 && !planMatchesCurrent) {
      for (const state of planStates) for (const id of state.equivalentIds || [state.id]) supersededPlanStateIds.add(id);
      planStates = [];
    }

    const previous = trustedRecords.size === 1 ? Array.from(trustedRecords.values())[0] : undefined;
    const unchanged = Boolean(previous &&
      JSON.stringify(previous.notes) === JSON.stringify(notes) &&
      JSON.stringify(previous.planStates.filter((state) => !supersededPlanStateIds.has(state.id))) === JSON.stringify(planStates) &&
      JSON.stringify(previous.supersededPlanStateIds) === JSON.stringify(Array.from(supersededPlanStateIds)) &&
      (!this.activePlan.length || planMatchesCurrent));
    const recordId = unchanged && previous ? previous.recordId : randomUUID();
    if (this.activePlan.length && !planMatchesCurrent) {
      planStates = [{ id: recordId, equivalentIds: [recordId], phases: this.activePlan }];
    }
    const predecessorIds = unchanged && previous ? previous.predecessorIds : Array.from(trustedRecords.keys());
    const serialized = [
      "[Structured Context Memory - durable task state]",
      JSON.stringify({
        version: 2,
        notes,
        currentPlan: planStates.length === 1 ? planStates[0].phases : [],
        currentPlanStates: planStates,
        retainedObservations,
      }),
    ].join("\n");
    const provenance: CanonicalDurableProvenance = {
      recordId,
      predecessorIds,
      supersededPlanStateIds: Array.from(supersededPlanStateIds),
      notes,
      planStates,
      content: serialized,
      retainedObservations,
    };
    return { content: serialized, provenance, removedObservations };
  }

  private compactedMessages(source: ChatMessage[], recentToolTurns: number, detailBudgetChars: number): ChatMessage[] {
    return this.compactionCandidate(source, recentToolTurns, detailBudgetChars).messages;
  }

  /** Indices of the tool results after the last assistant message, when that message called tools: output the model has not seen yet. */
  private unseenToolResults(source: ChatMessage[]): number[] {
    const lastAssistant = source.map((message) => message.role).lastIndexOf("assistant");
    if (lastAssistant < 0 || !source[lastAssistant].tool_calls?.length) return [];
    return source.map((message, index) => index > lastAssistant && message.role === "tool" ? index : -1).filter((index) => index >= 0);
  }

  /**
   * A compacted conversation and the tool observations whose output it no longer carries in full.
   * With `unseenOutputChars`, the latest tool turn is kept and its not-yet-seen string results are cut to that many
   * characters in total (shortest kept whole first), each cut marked as truncated and counted as removed.
   */
  private compactionCandidate(source: ChatMessage[], recentToolTurns: number, detailBudgetChars: number, unseenOutputChars?: number): { messages: ChatMessage[]; removedObservations: string[] } {
    const sourceBoundary = this.memoryTurnStartFor(source);
    const system = source[0];
    // The operator's latest request; a note Nexus wrote after it (skill note, recovery, notice) is not the request.
    const currentUserIndex = source.map((message, index) => message.role === "user" && !isHarnessNote(message) ? index : -1).filter((index) => index >= 0).at(-1);
    // Notes Nexus wrote after it are kept whole: the skill note, and notes not yet answered (a retry instruction the model has not seen).
    const keptNotes = new Set<number>();
    if (currentUserIndex !== undefined) {
      if (isSkillNote(source[currentUserIndex + 1])) keptNotes.add(currentUserIndex + 1);
      for (let i = source.length - 1; i > currentUserIndex && isHarnessNote(source[i]); i--) keptNotes.add(i);
    }
    const toolTurnStarts = source
      .map((message, index) => message.role === "assistant" && message.tool_calls?.length ? index : -1)
      .filter((index) => index >= 0);
    const recentStart = recentToolTurns > 0 && toolTurnStarts.length
      ? toolTurnStarts[Math.max(0, toolTurnStarts.length - recentToolTurns)]
      : source.length;
    const retainedOriginalContent = new Set<number>();
    source.forEach((message, index) => {
      if (normalizeMessageContent(message.content).preserveOriginal) retainedOriginalContent.add(index);
    });
    const retained = source
      .map((message, index) => ({ message, index }))
      .filter(({ message, index }) => index > 0 && index !== currentUserIndex && !keptNotes.has(index) && ((message.role !== "system" && index >= recentStart) || retainedOriginalContent.has(index)));
    const messagesToSummarize = source
      .map((message, index) => ({ message, index }))
      .filter(({ message, index }) => index > 0 && index !== currentUserIndex && !keptNotes.has(index) && (retainedOriginalContent.has(index) || !(index >= recentStart && message.role !== "system")));
    const summary = this.summarizeDiscardedHistory(messagesToSummarize.map(({ message }) => message), detailBudgetChars, new Set(this.unseenToolResults(source).map((index) => source[index])));
    const compacted: ChatMessage[] = [system];
    if (messagesToSummarize.length) {
      const existingSingle = messagesToSummarize.length === 1 ? messagesToSummarize[0].message : undefined;
      const existingProv = existingSingle ? canonicalDurableProvenance.get(this)?.get(existingSingle) : undefined;
      if (existingSingle && existingProv && existingSingle.content === summary.content) {
        canonicalDurableProvenance.get(this)?.set(existingSingle, summary.provenance);
        compacted.push(existingSingle);
      } else {
        const summaryMessage: ChatMessage = { role: "system", content: summary.content };
        canonicalDurableProvenance.get(this)?.set(summaryMessage, summary.provenance);
        compacted.push(summaryMessage);
      }
    }
    const selected = new Map<number, ChatMessage>();
    for (const item of retained) selected.set(item.index, item.message);
    if (currentUserIndex !== undefined) {
      selected.set(currentUserIndex, source[currentUserIndex]);
      for (const index of keptNotes) selected.set(index, source[index]);
    }
    if (unseenOutputChars !== undefined) {
      const unseen = this.unseenToolResults(source)
        .filter((index) => selected.has(index) && typeof source[index].content === "string" && !retainedOriginalContent.has(index))
        .map((index) => ({ index, text: source[index].content as string }))
        .sort((left, right) => left.text.length - right.text.length);
      let remaining = Math.max(0, Math.floor(unseenOutputChars));
      unseen.forEach(({ index, text }, position) => {
        const share = Math.min(text.length, Math.floor(remaining / (unseen.length - position)));
        remaining -= share;
        if (share < text.length) selected.set(index, withObservationDelivery({ ...source[index], content: `${text.slice(0, share)}${unseenTruncationNotice(share, text.length)}` }, false));
      });
    }
    const orderedSelected = Array.from(selected.entries()).sort((left, right) => left[0] - right[0]);
    let compactedBoundary = compacted.length + orderedSelected.length;
    let boundaryPlaced = false;
    for (const [index, message] of orderedSelected) {
      if (!boundaryPlaced && index >= sourceBoundary) {
        compactedBoundary = compacted.length;
        boundaryPlaced = true;
      }
      compacted.push(message);
    }
    if (!boundaryPlaced) compactedBoundary = compacted.length;
    this.memoryTurnBoundaries.set(compacted, compactedBoundary);
    const { present: kept, truncated } = observationPresence(compacted);
    const removed = messagesToSummarize.length ? summary.removedObservations.filter((key) => !kept.has(key)) : [];
    for (const key of truncated) if (!removed.includes(key)) removed.push(key);
    return { messages: compacted, removedObservations: removed };
  }

  /** Characters recorded findings may take in the durable record: FINDINGS_BUDGET_CHARS in a 64k-token window, less in a smaller one. */
  private findingsBudgetChars(): number {
    return Math.floor(FINDINGS_BUDGET_CHARS * Math.min(1, this.contextLimit() / 65536));
  }

  /** Characters the memory's other notes may take: MEMORY_NOTES_BUDGET_CHARS in a 64k-token window, less in a smaller one. */
  private memoryNotesBudgetChars(): number {
    return Math.floor(MEMORY_NOTES_BUDGET_CHARS * Math.min(1, this.contextLimit() / 65536));
  }

  /**
   * Admits the next request (see `admitContext`). When that compaction removed tool output the model had already been
   * shown, first asks the model, on `client` (the one this step's inference uses), to record what that output
   * established, then admits again from the same history so the durable record carries those findings.
   */
  private async admitWithFindings(client: LocalLlmClient, step: number, requestId: string, signal?: AbortSignal): Promise<void> {
    const original = this.messages;
    this.pendingCompaction = undefined;
    try {
      const removed = this.admitContext(step, requestId);
      if (removed.length && (await this.recordFindings(client, step, original, removed, signal))) {
        const admitted = this.messages;
        const prepared = this.pendingCompaction;
        this.messages = original;
        try {
          this.admitContext(step, requestId);
        } catch (err) {
          if (!(err instanceof ContextBudgetError)) throw err;
          this.messages = admitted;
          this.pendingCompaction = prepared;
        }
      }
    } catch (err) {
      // Refused: nothing was committed, and the conversation is the one before admission.
      this.messages = original;
      this.pendingCompaction = undefined;
      throw err;
    }
    // Read through a function: the assignments above do not narrow what admitContext set.
    const pending = ((): AutonomousAgent["pendingCompaction"] => this.pendingCompaction)();
    this.pendingCompaction = undefined;
    if (!pending || this.messages === original) return;
    // The compacted conversation becomes the conversation only once committed (archive first, then records).
    const compacted = this.messages;
    this.messages = original;
    await this.commitCompaction(original, compacted, { trigger: "auto", step, beforeTokens: pending.beforeTokens, afterTokens: pending.afterTokens, pressureOnly: pending.pressureOnly });
  }

  /**
   * Asks the model (one inference per batch, no tools) what the shown, unrecorded observations among `removed`
   * establish for the current request. The findings are the model's own words, labelled with the observations they
   * came from; nothing is recorded when the call fails or returns nothing. Returns whether anything was recorded.
   */
  private async recordFindings(client: LocalLlmClient, step: number, source: ChatMessage[], removed: string[], signal?: AbortSignal): Promise<boolean> {
    // Search extraction is a distinct optional route; an unconfigured role keeps the established caller route.
    const searchClient = this.roleClients.get("search");
    if (!searchClient) return this.recordFindingsWith(client, step, source, removed, signal);
    return this.withRoleCapabilities(searchClient, "search role", signal, () => this.recordFindingsWith(searchClient, step, source, removed, signal));
  }

  private async recordFindingsWith(client: LocalLlmClient, step: number, source: ChatMessage[], removed: string[], signal?: AbortSignal): Promise<boolean> {
    const wanted = new Set(removed.filter((key) => !this.distilledObservations.has(key)));
    const unseen = new Set(this.unseenToolResults(source));
    const callKeys = new Map<string, string>();
    const pending: Array<{ key: string; text: string; partial: boolean; digest?: string }> = [];
    source.forEach((message, index) => {
      if (message.role === "assistant") {
        for (const call of message.tool_calls ?? []) {
          if (typeof call?.id === "string" && typeof call.function?.name === "string") callKeys.set(call.id, observationKey(call.function.name, call.function.arguments));
        }
      }
      if (message.role !== "tool" || unseen.has(index) || typeof message.tool_call_id !== "string") return;
      const key = callKeys.get(message.tool_call_id);
      const text = normalizeMessageContent(message.content).text.join("");
      // Retrieval tools return source material that remains available in the conversation or archive.
      if (!key || !wanted.has(key) || key.startsWith("read_findings ") || key.startsWith("read_objective ") || key.startsWith("read_archive ") || key.startsWith("read_tool_output ") || pending.some((item) => item.key === key) || !text || text.startsWith("Error executing ")) return;
      const partial = isTruncatedObservation(message);
      const output = withoutStepNotices(text);
      pending.push({ key, text: output, partial, digest: partial ? undefined : outputDigest(output) });
    });
    if (!pending.length) return false;
    let recorded = false;

    // The request the findings serve is the operator's latest, not a note Nexus added (CTX-06).
    const lastUser = [...source].reverse().find((message) => message.role === "user" && !isHarnessNote(message));
    const request = normalizeMessageContent(lastUser?.content ?? "").text.join("").slice(0, 8_000);
    const contextLimit = this.contextLimit();
    const inputBudget = contextLimit - this.getContextReserves().completion - countTokens(FINDINGS_INSTRUCTIONS) - countTokens(request) - 1_000;
    if (inputBudget <= 0) return false;
    const groups: Array<typeof pending> = [];
    let used = 0;
    for (const item of pending) {
      let tokens = countTokens(item.text);
      if (tokens > inputBudget) {
        item.text = `${item.text.slice(0, Math.floor(item.text.length * (inputBudget / tokens) * 0.9))}\n[cut to fit this checkpoint]`;
        item.partial = true;
        item.digest = undefined;
        tokens = countTokens(item.text);
      }
      if (!groups.length || used + tokens > inputBudget) {
        groups.push([]);
        used = 0;
      }
      groups[groups.length - 1].push(item);
      used += tokens;
    }

    for (const group of groups) {
      if (signal?.aborted) break;
      const evidence = group.map((item) => `### ${item.key}${item.partial ? " (shown only in part)" : ""}\n${item.text}`).join("\n\n");
      const prompt: ChatMessage[] = [
        { role: "system", content: FINDINGS_INSTRUCTIONS },
        { role: "user", content: `Current request:\n${request}\n\nTool output you inspected, about to leave your context:\n\n${evidence}` },
      ];
      let text = "";
      try {
        const requestId = randomUUID();
        const res = await this.submitGenAiRequest(client, requestId, () => this.submitGuardingLength({ step, cutAfterMs: 0 }, prompt, (request) => client.chatCompletion(request, [], requestId, signal)));
        text = typeof res.content === "string" ? res.content.trim() : "";
        const reported = client.getProviderId?.() ? client.getLastUsage?.() : undefined;
        this.totalTokens.prompt += reported?.inputTokens ?? calculateContextBudget(prompt, [], contextLimit).totalActiveTokens;
        this.totalTokens.completion += reported?.outputTokens ?? countTokens(text);
        this.totalTokens.total = this.totalTokens.prompt + this.totalTokens.completion;
        this.totalTokens.requests++;
        if (reported?.inputTokens !== undefined) this.totalTokens.reportedRequests++;
        else this.totalTokens.estimatedRequests++;
      } catch {
        text = "";
      }
      if (diagnosticLogEnabled()) {
        console.log(`[context_findings] step=${step} observations=${group.length} recorded=${text ? "yes" : "no"} chars=${text.length}`);
      }
      if (!text) continue;
      const clipped = text.length > FINDINGS_NOTE_LIMIT ? `${text.slice(0, FINDINGS_NOTE_LIMIT)} …[clipped]` : text;
      let sources = group.map((item) => `${item.key}${item.partial ? " (partial)" : ""}`).join("; ");
      if (sources.length > 1_500) sources = `${sources.slice(0, 1_500)} …`;
      const id = `F${++this.findingSeq}`;
      const header = `${FINDINGS_PREFIX}${id}; step ${step}; from ${sources}; model-written, not independent proof]`;
      this.findingNotes.push(`${header}\n${clipped}`);
      this.findingSources.set(id, new Set(group.map((item) => item.key)));
      for (const item of group) this.distilledObservations.set(item.key, { step, digest: item.digest, id });
      recorded = true;
    }
    return recorded;
  }

  /**
   * Tool output for the model. When the call repeats one whose findings were recorded, says so first (and whether the
   * output is unchanged) with the step position, so a re-run is a choice made knowing what the memory already holds.
   * In the last fifth of the step budget (at least 3 steps), or while recorded findings exceed their bound, the first
   * output of each step that another step follows says so before anything else. The last fifth leaves room for a
   * submission, the corrections validation asks for, and a resubmission.
   * Output cut short by a limit says so as part of the output (core/findings.ts: it cannot show that something is absent).
   * Notes lead the output so that fitting an oversized result to the context, which keeps its beginning, keeps them.
   */
  private toolResultContent(call: ToolCall, content: string, step: number, maxSteps: number): string {
    const noted = this.stepNotedContent(call, this.screenForInjection(call, content, step), step, maxSteps);
    if (this.cutResponse?.step !== step) return noted;
    const { seconds } = this.cutResponse;
    this.cutResponse = undefined;
    return `${cutResponseNotice(step, seconds)}\n${noted}`;
  }

  /**
   * Submits one inference request of `step` under provider recovery. A submission that fails with its execution unknown
   * after running at least LONG_RESPONSE_MS was most likely ended by the provider's limit on how long one response may
   * take: the same request would run as long and fail the same way. Every later submission of the step says what
   * happened and asks for less at once, and once one completes, so does the step's first tool result.
   */
  private async submitGuardingLength<T>(
    guard: { step: number; cutAfterMs: number },
    messages: ChatMessage[],
    send: (messages: ChatMessage[]) => Promise<T>,
    recheckAmended?: (request: ChatMessage[]) => Promise<ChatMessage[]>,
  ): Promise<T> {
    const seconds = Math.round(guard.cutAfterMs / 1000);
    let request = guard.cutAfterMs ? [...messages, { role: "user" as const, content: cutResponseNotice(guard.step, seconds) }] : messages;
    if (guard.cutAfterMs && recheckAmended) request = await recheckAmended(request);
    const manifest = this.captureInferenceContextRequest(request, guard.step);
    const started = this.recoveryClock.now();
    try {
      const result = await send(request);
      if (guard.cutAfterMs) this.cutResponse = { step: guard.step, seconds };
      this.settleInferenceContextRequest(manifest.id, "response_received");
      return result;
    } catch (err) {
      const ran = this.recoveryClock.now() - started;
      if (ran >= LONG_RESPONSE_MS && err instanceof InferenceError && err.toFailure().execution === "UNKNOWN") guard.cutAfterMs = Math.max(guard.cutAfterMs, ran);
      this.settleInferenceContextRequest(manifest.id, "unknown_effect");
      throw err;
    }
  }

  /**
   * Before each recovery attempt (including retries after provider waits), verify the admitted projection still reflects
   * live memory. A differing projection invalidates the bound payload and runs admission/measurement again.
   */
  private async refreshAdmittedRequestForRecovery(
    client: LocalLlmClient,
    step: number,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<{ messages: ChatMessage[]; tools: ToolDefinition[] }> {
    const bound = this.admittedRequest;
    if (bound) {
      this.requestMessages(this.messages);
      const tools = this.getEffectiveTools();
      if (this.lastRequestMemoryDigest === bound.memoryDigest && JSON.stringify(tools) === JSON.stringify(bound.tools)) {
        return { messages: bound.messages, tools: bound.tools };
      }
    }
    this.admittedRequest = undefined;
    await this.admitWithFindings(client, step, requestId, signal);
    await this.measureAdmission(client, step, requestId, signal);
    return { messages: this.admittedSubmissionMessages(), tools: this.admittedSubmissionTools() };
  }

  /**
   * A recovery retry with the length-guard notice appended is a different request. Recheck its count/estimate and
   * admission ceiling; when over budget, shed optional memory and re-admit before resending the amended payload.
   */
  private async recheckAmendedRecoveryRequest(
    client: LocalLlmClient,
    request: ChatMessage[],
    step: number,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ChatMessage[]> {
    const strict = Boolean(this.config.strictTokenCount);
    const notice = request[request.length - 1]!;
    let current = request;
    let lastTokens = 0;
    let lastSource: CountSource = "client_estimate";
    let lastUnmeasured: string | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const limit = this.contextLimit();
      const reserves = this.getContextReserves();
      const tools = this.getEffectiveTools();
      const toolsDigest = JSON.stringify(tools);
      const boundMemoryDigest = this.admittedRequest?.memoryDigest;
      const estimate = calculateContextBudget(current, tools, limit).totalActiveTokens;
      const scaled = this.estimateScale === 1 ? estimate : Math.ceil(estimate * this.estimateScale);
      const caps = this.capabilities;
      const canTokenize = Boolean(caps?.advertised?.tokenize || caps?.advertised?.via === "llamacpp" || caps?.advertised?.via === "vllm");
      let count: RequestCount | undefined;
      let unmeasured: string | undefined;
      if (!canTokenize) {
        unmeasured = "the connection advertises no request counting";
      } else if (this.tokenCountingState === "unavailable" && Date.now() < this.tokenCountingCooldownUntil) {
        unmeasured = `request counting unavailable (${this.tokenCountingDetail ?? "no detail"})`;
      } else if (this.tokenCountingState === "unsupported") {
        unmeasured = "request counting unsupported";
      } else {
        try {
          count = await client.countRequestTokens(current, tools, requestId, signal);
          this.tokenCountingState = "supported";
          if (caps) caps.tokenCounting = "supported";
        } catch (err) {
          if (err instanceof TokenCountError && err.kind === "aborted") throw new InferenceError("aborted", "operator", "Request counting cancelled by operator", { requestId, failoverEligible: false });
          const kind = err instanceof TokenCountError ? err.kind : "unavailable";
          this.tokenCountingState = kind === "unsupported" ? "unsupported" : "unavailable";
          this.tokenCountingDetail = `${kind}: ${String(err instanceof Error ? err.message : err).slice(0, 160)}`;
          this.tokenCountingCooldownUntil = Date.now() + TOKEN_COUNT_COOLDOWN_MS;
          if (caps) caps.tokenCounting = this.tokenCountingState;
          unmeasured = `request counting ${this.tokenCountingDetail}`;
        }
      }
      // Revalidate after every asynchronous count attempt, including rejection/estimate fallback.
      this.requestMessages(this.messages);
      const memoryChanged = boundMemoryDigest === undefined ? this.admittedRequest === undefined : this.lastRequestMemoryDigest !== boundMemoryDigest;
      const toolsChanged = JSON.stringify(this.getEffectiveTools()) !== toolsDigest;
      if (memoryChanged || toolsChanged) {
        const fresh = await this.refreshAdmittedRequestForRecovery(client, step, requestId, signal);
        current = [...fresh.messages, notice];
        continue;
      }
      const source: CountSource = count?.source ?? "client_estimate";
      const tokens = count?.promptTokens ?? scaled;
      lastTokens = tokens; lastSource = source; lastUnmeasured = unmeasured;
      this.lastRequestCount = { promptTokens: tokens, source, estimate, step, ...(count?.workerId ? { workerId: count.workerId } : {}), ...(unmeasured ? { detail: unmeasured } : {}) };
      if (strict && source !== "exact_sampled_worker" && source !== "exact_admitted") {
        throw new ContextBudgetError(tokens, reserves.completion, reserves.toolResponse, limit, { source, unmeasured: `strict counting: ${unmeasured ?? `only a ${source} count is available`}` });
      }
      const ceiling = this.rejectedFallbackTargetTokens;
      const fits = isContextAdmissible(tokens, limit, reserves.completion, reserves.toolResponse)
        && (ceiling === undefined || tokens <= ceiling);
      if (fits) return current;
      if (!this.shedNextMemoryStage(step, requestId, "recovery_amended_overflow")) {
        throw new ContextBudgetError(tokens, reserves.completion, reserves.toolResponse, limit, { source, ...(unmeasured ? { unmeasured } : {}) });
      }
      this.admittedRequest = undefined;
      await this.admitWithFindings(client, step, requestId, signal);
      await this.measureAdmission(client, step, requestId, signal);
      current = [...this.admittedSubmissionMessages(), notice];
    }
    const limit = this.contextLimit();
    const reserves = this.getContextReserves();
    throw new ContextBudgetError(lastTokens, reserves.completion, reserves.toolResponse, limit, { source: lastSource, ...(lastUnmeasured ? { unmeasured: lastUnmeasured } : {}) });
  }

  /** Record only source references and measurements for the exact arrays passed to an adapter. */
  private captureInferenceContextRequest(messages: ChatMessage[], step: number): InferenceContextManifest {
    const tools = this.getEffectiveTools();
    const limits = this.effectiveLimits();
    const reserves = this.getContextReserves();
    const manifest = buildInferenceContextManifest({
      id: `ctxreq_${randomUUID()}`,
      taskId: this.currentTaskId,
      workspace: this.workspacePathIdentity.value,
      sequence: ++this.inferenceContextSequence,
      messages,
      tools,
      contextLimit: limits.contextLimit,
      contextLimitSource: this.capabilities?.contextSource ?? (this.config.contextLimit ? "operator" : "client_default_or_unknown"),
      outputAllowance: reserves.completion,
      outputAllowanceSource: this.capabilities?.outputSource ?? (this.config.completionReserveTokens ? "operator" : "client_default_or_unknown"),
      toolResponseReserve: reserves.toolResponse,
      ...(this.activeInferenceRoute ? { roleRoute: this.activeInferenceRoute } : {}),
    });
    this.inferenceContextManifests = retainInferenceContextManifest(this.inferenceContextManifests, manifest);
    if (!this.persistInferenceContextManifests()) {
      manifest.status = "not_dispatched";
      this.persistInferenceContextManifests();
      throw new Error("Inference context could not be recorded before dispatch; the request was not sent.");
    }
    return manifest;
  }

  private settleInferenceContextRequest(id: string, status: "response_received" | "unknown_effect"): void {
    const manifest = this.inferenceContextManifests.find((item) => item.id === id);
    if (!manifest || manifest.status !== "dispatching") return;
    manifest.status = status;
    this.persistInferenceContextManifests();
  }

  private persistInferenceContextManifests(): boolean {
    if (this.durable) {
      return this.persistProgress({ inferenceContextManifests: true });
    }
    try {
      this.progressListener?.();
      return true;
    } catch (err: any) {
      const text = `The inference context manifest could not be saved (${redactSecrets(String(err?.message ?? err)).slice(0, 200)}); a resume may not show this request.`;
      this.turnPersistenceFailures.push(text);
      if (this.observer?.onNotice) this.observer.onNotice(text);
      else console.warn(pc.yellow(text));
      return false;
    }
  }

  /**
   * CS-7: a result from outside that the scanner suspects of prompt injection is labelled and fenced (content kept), the
   * suspicion is recorded, and the operator is asked before a state-changing call in the step that follows. Nexus's own
   * memory and bookkeeping tools are not scanned: their output is not from outside.
   */
  private screenForInjection(call: ToolCall, content: string, step: number): string {
    const tool = call.function.name;
    if (this.capabilityRegistry.getByToolName(tool)?.effect === "internal" || content.length === 0) return content;
    const scan = scanForInjection(content);
    if (!scan.suspected) return content;
    const signals = [...new Set(scan.findings.map((f) => f.rule))];
    this.suspectedInjection = { step, tool, signals };
    this.observer?.onInjectionSuspected?.({ tool, step, signals });
    return fenceSuspected(tool, content, scan);
  }

  /** Whether the operator must approve this call because a recent result looked like prompt injection. */
  private injectionApprovalNeeded(effect: EffectClass, currentStep: number): boolean {
    const suspect = this.suspectedInjection;
    if (!suspect || currentStep > suspect.step + 1) return false;
    return effect !== "read_workspace" && effect !== "internal";
  }

  private stepNotedContent(call: ToolCall, content: string, step: number, maxSteps: number): string {
    let args: unknown;
    try {
      args = typeof call.function.arguments === "string" ? JSON.parse(call.function.arguments) : call.function.arguments;
    } catch {}
    const incomplete = incompleteOutputNotice(call.function.name, args, content);
    const result = this.rerunNotedContent(call, incomplete ? `${incomplete}\n${content}` : content, step, maxSteps);
    const remaining = maxSteps - step;
    // The closing note exists only under a step limit the operator set: progressing work has no default ceiling.
    const closing = Number.isFinite(maxSteps) && remaining < Math.max(3, Math.ceil(maxSteps / 5));
    if ((!closing && !this.findingsOutgrown) || this.stepNoticeStep === step || remaining <= 0) return result;
    this.stepNoticeStep = step;
    if (closing) {
      return `[Nexus: this is step ${step} of ${maxSteps}; ${remaining === 1 ? "1 step remains" : `${remaining} steps remain`} after it. Finish now, leaving room for validation: consolidate what the output you inspected established into your work product (if your task produces none, state in the task_completed summary what remains unestablished), check it against every requirement of the task and that every file path it cites exists, then call task_completed to submit it (the operator's verifier, when configured, checks it), keeping steps in hand to correct what validation reports and submit again. Investigate further only where a requirement still lacks evidence; do not state what the evidence does not support.${this.findingsCondensed ? " Some of your recorded findings are shown in your memory only condensed or not at all: before you submit, check with read_findings any claim that something is absent, never happens or is not used, and any claim those findings bear on." : ""} Work left unfinished at the step limit is reported as not established.]\n${result}`;
    }
    const { reduced, total } = this.findingsShown;
    return `[Nexus: your recorded findings have outgrown your memory; ${reduced} of ${total} are no longer shown in it in full, more give way with each finding you record, and reading them back with read_findings takes steps. Write what you have established into your work product now (the file or change your task produces; if it produces none, state it in the task_completed summary), before investigating further, then continue with what remains. This is ${stepPosition(step, maxSteps)}.]\n${result}`;
  }

  private rerunNotedContent(call: ToolCall, content: string, step: number, maxSteps: number): string {
    const key = observationKey(call.function.name, call.function.arguments);
    const recorded = this.distilledObservations.get(key);
    if (!recorded) return content;
    const same = recorded.digest === undefined ? undefined : outputDigest(content) === recorded.digest;
    const comparison = same === undefined
      ? "They were recorded from only part of its output."
      : `This output is ${same ? "identical to" : "different from"} the output they were recorded from.`;
    // Findings from a partial or now-different output do not cover this one: record findings again when it is removed.
    if (!same) this.distilledObservations.delete(key);
    return `[Nexus: you ran this same call before; findings from its output were recorded at step ${recorded.step}${recorded.id ? ` (${recorded.id})` : ""} and are in your memory. ${comparison} This is ${stepPosition(step, maxSteps)}. If those findings already cover what you need, use them and move on to the next part of your task.]\n${content}`;
  }

  /** Returns the observations the accepted compaction removed (none when no compaction was needed). */
  private admitContext(step: number, requestId: string): string[] {
    this.admittedRequest = undefined;
    const contextLimit = this.contextLimit();
    const reserves = this.getContextReserves();
    const targetPromptCeiling = this.rejectedFallbackTargetTokens;
    const fitsTarget = (promptTokens: number): boolean =>
      isContextAdmissible(promptTokens, contextLimit, reserves.completion, reserves.toolResponse)
      && (targetPromptCeiling === undefined || promptTokens <= targetPromptCeiling);
    const original = this.messages;
    this.trimUnderPressure(step, requestId, contextLimit, reserves);
    // A result the request no longer shows may be read again, whichever rule masked it.
    const shown = this.maskOldOutputs(original);
    if (shown !== original) {
      this.duplicateReads?.release(new Set(original.flatMap((message, index) => shown[index] !== message && message.tool_call_id ? [message.tool_call_id] : [])));
      // Like a compacted result, a masked one can only be recalled until it is read again.
      for (const key of newlyMaskedObservations(original, shown, this.countedMasks)) {
        this.maskedObservations.add(key);
        this.turnRemovedObservations.add(key);
      }
    }
    let budget = this.scaledBudget(original, contextLimit);
    while (!fitsTarget(budget.totalActiveTokens) && this.shedNextMemoryStage(step, requestId, "full_request_overflow")) {
      budget = this.scaledBudget(this.messages, contextLimit);
    }
    const initialTokens = budget.totalActiveTokens;
    const initiallyAdmissible = fitsTarget(initialTokens);
    let compacted = false;
    let compactionAttempts = 0;
    const maxCompactionAttempts = 5;
    // Anti-thrashing across steps: after consecutive pressure compactions that each freed little (see
    // ExecutionTracker.compaction), compact only when the request would not fit, not on pressure alone.
    const lowYieldRun = this.durable && this.objective?.execution ? this.objective.execution.lowYieldCompactions : 0;
    const pressureCompactionAllowed = lowYieldRun < LOW_YIELD_COMPACTIONS_BEFORE_HOLD;
    const removedNow: string[] = [];
    // Anti-thrashing: only re-compact when the previous ladder pass actually shrank the
    // context. Once a pass yields no token reduction, a stronger pass would also be a no-op.
    let lastPassShrank = true;

    // Check if we need to compact due to pressure (predictive or current).
    // Predictive soft-threshold (80%) triggers a proactive compaction even when the
    // request would still be admissible, so a long autonomous turn keeps going without
    // an operator `/compact`.
    while (lastPassShrank && compactionAttempts < maxCompactionAttempts &&
           (compactionAttempts === 0
             ? (!fitsTarget(budget.totalActiveTokens) ||
                (pressureCompactionAllowed && isContextPressureHigh(this.requestMessages(original), this.getEffectiveTools(), contextLimit, 80, reserves.completion, reserves.toolResponse, 1000)))
             : !fitsTarget(budget.totalActiveTokens))) {
      compacted = true;
      if (compactionAttempts === 0) this.activity("compacting");
      compactionAttempts++;
      let accepted = false;
      const passBudgetBefore = budget.totalActiveTokens;
      // Escalate reduction hardness across attempts: fewer recent turns, then smaller
      // detail budget, so each re-compaction is strictly stronger than the last.
      const recentTurnsList = compactionAttempts >= 2 ? [1, 0] : [2, 1, 0];
      const detailBudgetList = compactionAttempts >= 2 ? [3000, 1200, 400, 0] : [6000, 3000, 1200, 400, 0];
      const accept = (candidate: { messages: ChatMessage[]; removedObservations: string[] }, truncatedUnseen = false): boolean => {
        const candidateBudget = this.scaledBudget(candidate.messages, contextLimit);
        if (!fitsTarget(candidateBudget.totalActiveTokens)) return false;
        this.messages = candidate.messages;
        for (const key of candidate.removedObservations) this.turnRemovedObservations.add(key);
        removedNow.push(...candidate.removedObservations);
        budget = candidateBudget;
        if (diagnosticLogEnabled()) {
          console.log(`[context_admission] step=${step} request_id=${requestId} state=auto_compacted attempts=${compactionAttempts} estimated_tokens=${budget.totalActiveTokens} completion_reserve=${reserves.completion} tool_response_reserve=${reserves.toolResponse} limit=${contextLimit} compacted=${compacted} messages=${this.messages.length}${truncatedUnseen ? " unseen_output=truncated" : ""}`);
        }
        return true;
      };
      const unseen = this.unseenToolResults(original);
      const effectivePromptCap = targetPromptCeiling !== undefined
        ? Math.min(contextLimit - reserves.completion - reserves.toolResponse, targetPromptCeiling)
        : contextLimit - reserves.completion - reserves.toolResponse;
      for (const recentTurns of recentTurnsList) {
        // Summarizing away results the model has not seen yet makes it repeat the same calls; keep them, truncated, first.
        if (recentTurns === 0 && unseen.length) {
          const unseenText = unseen.map((index) => normalizeMessageContent(original[index].content).text.join("")).join("");
          const tokensPerChar = unseenText.length ? Math.max(countTokens(unseenText) / unseenText.length, 0.05) : 1;
          for (const detailBudgetChars of detailBudgetList) {
            const floor = this.compactionCandidate(original, 1, detailBudgetChars, 0);
            const room = effectivePromptCap - this.scaledBudget(floor.messages, contextLimit).totalActiveTokens;
            if (room <= 0) continue;
            for (let chars = Math.floor(room / tokensPerChar), tries = 0; tries < 4 && !accepted; chars = Math.floor(chars * 0.75), tries++) {
              accepted = accept(this.compactionCandidate(original, 1, detailBudgetChars, chars), true);
            }
            if (accepted) break;
          }
          if (accepted) break;
        }
        for (const detailBudgetChars of detailBudgetList) {
          if (accept(this.compactionCandidate(original, recentTurns, detailBudgetChars))) {
            accepted = true;
            break;
          }
        }
        if (accepted) break;
      }
      if (!accepted && targetPromptCeiling !== undefined) {
        accepted = accept(this.compactionCandidate(original, 0, 0));
      }
      if (!accepted) {
        budget = this.scaledBudget(this.messages, contextLimit);
        if (diagnosticLogEnabled()) console.log(`[context_admission] step=${step} request_id=${requestId} state=compaction_insufficient attempts=${compactionAttempts} estimated_tokens=${budget.totalActiveTokens} completion_reserve=${reserves.completion} tool_response_reserve=${reserves.toolResponse} limit=${contextLimit}`);
        lastPassShrank = false;
        break;
      }
      lastPassShrank = budget.totalActiveTokens < passBudgetBefore - 1;
    }
    // Step 0 is the /compact --llm summary request, whose prompt is a copy of messages compactConversation archives.
    // The compaction is not committed here: admitWithFindings commits it once (archive, then records) before inference.
    if (this.messages !== original && step > 0) {
      this.pendingCompaction = { original, beforeTokens: initialTokens, afterTokens: budget.totalActiveTokens, pressureOnly: initiallyAdmissible };
    }

    if (!fitsTarget(budget.totalActiveTokens)) {
      if (diagnosticLogEnabled()) console.log(`[context_admission] step=${step} request_id=${requestId} state=blocked estimated_tokens=${budget.totalActiveTokens} completion_reserve=${reserves.completion} tool_response_reserve=${reserves.toolResponse} limit=${contextLimit} compacted=${compacted} messages=${this.messages.length}`);
      throw new ContextBudgetError(budget.totalActiveTokens, reserves.completion, reserves.toolResponse, contextLimit);
    }

    // Whatever the ladder did, the request must still carry every gating requirement, or it is not sent.
    this.assertLedgerRetained(this.messages);
    if (this.scopedRulesOmitted.length) throw new RulesContextLimitError(this.scopedRulesOmitted.map((source) => `${source} applies to a file this turn touches and does not fit`));
    this.scopedRules.admitted();

    if (diagnosticLogEnabled()) console.log(`[context_admission] step=${step} request_id=${requestId} state=admitted estimated_tokens=${budget.totalActiveTokens} completion_reserve=${reserves.completion} tool_response_reserve=${reserves.toolResponse} limit=${contextLimit} compacted=${compacted} messages=${this.messages.length}`);
    return Array.from(new Set(removedNow));
  }

  /**
   * Makes `compacted` the conversation, durably and observably. The commit order is what makes it recoverable:
   *   1. the originals compaction replaced are appended to the archive (fsync), tagged with this compaction's id;
   *   2. the conversation switches to `compacted`, and the id is added to the committed list;
   *   3. the task state is written (temp, fsync, rename), then the host's session record (`progressListener`).
   * Every record names the compactions it commits, and its readers take from the archive only those (durable_file.ts).
   * Process death before 1 completes leaves every record pre-compaction and at most a torn archive line; between 1 and
   * 3, the archive holds lines no record commits (set aside on read) while the records hold the originals in their
   * messages; after 3, everything agrees. Nothing is replayed: compaction rewrites context, it never re-runs actions,
   * and it is only committed at a boundary where every tool call has its recorded result.
   *
   * A failure to archive leaves the conversation uncompacted. A failure to write a record leaves the compaction applied
   * in memory (its originals are archived) but not durable in that record. Both throw CompactionCommitError naming
   * exactly what was and was not written; nothing is reported as durable unless every write succeeded.
   * In-turn subagents are not durable units (their parent is): their compactions are applied in memory only.
   */
  private async commitCompaction(
    original: ChatMessage[],
    compacted: ChatMessage[],
    meta: { trigger: "auto" | "manual" | "manual_llm"; step: number; beforeTokens: number; afterTokens: number; pressureOnly: boolean; summary?: string },
  ): Promise<CompactionOutcome> {
    const preCompact = await this.dispatchLifecycleEvent("pre-compact", "session", {
      trigger: meta.trigger, step: meta.step, before_tokens: meta.beforeTokens, after_tokens: meta.afterTokens,
    });
    if (!preCompact.admitted) throw new HookLifecycleDeniedError("pre-compact", preCompact.reason ?? preCompact.denialReason ?? "denied");
    const trace = this.activeCompactionTrace;
    const span = trace?.span ?? this.safeStartTraceSpan("nexus.context.compaction", {
      "nexus.compaction.trigger": meta.trigger,
      "nexus.compaction.step": meta.step,
      "nexus.compaction.before_tokens": meta.beforeTokens,
      "nexus.compaction.after_tokens": meta.afterTokens,
      "nexus.compaction.pressure_only": meta.pressureOnly,
    });
    try {
      const outcome = this.commitCompactionImpl(original, compacted, meta);
      this.duplicateReads?.retain(observationPresence(this.messages).presentCalls);
      if (outcome.archived > 0) {
        this.safeEndTraceSpan(span, "ok", {
          "nexus.compaction.archived_messages": outcome.archived,
          "nexus.compaction.durable": outcome.durable,
        });
        if (trace) trace.ended = true;
      }
      return outcome;
    } catch (error) {
      this.safeEndTraceSpan(span, "error", { "nexus.compaction.committed": false });
      if (trace) trace.ended = true;
      throw error;
    }
  }

  private commitCompactionImpl(
    original: ChatMessage[],
    compacted: ChatMessage[],
    meta: { trigger: "auto" | "manual" | "manual_llm"; step: number; beforeTokens: number; afterTokens: number; pressureOnly: boolean; summary?: string },
  ): CompactionOutcome {
    this.revalidateMemoryPrefixForRequest(compacted);
    const kept = new Set(compacted);
    const replaced = original.filter((message, index) => index > 0 && !kept.has(message) && message.role !== "system");
    const id = `c${this.compactions + 1}-${randomUUID().slice(0, 8)}`;
    const tracker = this.durable && this.objective ? trackingOf(this.objective) : undefined;
    const window = this.contextLimit();
    const records: CompactionOutcome["records"] = {};
    const durableUnit = this.durable;
    const outcome = (durable: boolean, message: string): CompactionOutcome => ({
      id, trigger: meta.trigger, durable, archived: replaced.length, beforeTokens: meta.beforeTokens, afterTokens: meta.afterTokens, records, message,
    });
    if (!replaced.length) {
      // A pass may only refresh generated system records (e.g. re-budgeted durable notes) without removing a
      // conversation message; publish that refreshed view so admission and dispatch see the fitting revision.
      if (compacted !== original && compacted.some((message, index) => message !== original[index] || message.content !== original[index]?.content)) {
        this.messages = compacted;
      }
      // Nothing earlier could be removed: no compaction (no id, no archive lines). Under pressure alone, that is
      // still thrash evidence: the same attempt would recur every step without reducing anything.
      if (tracker && meta.pressureOnly) {
        tracker.data.lowYieldCompactions++;
        if (tracker.data.lowYieldCompactions === LOW_YIELD_COMPACTIONS_BEFORE_HOLD) {
          tracker.stagnation(tracker.data.cumulativeSteps, "compaction_thrash", "pressure compaction found nothing to remove; further compaction waits until a request would not fit");
        }
      }
      return outcome(true, "Nothing earlier could be condensed; the conversation is unchanged.");
    }
    const unsettled = this.unsettledToolCalls(original);
    if (unsettled.length) {
      throw new CompactionCommitError(outcome(false, `Not compacted: ${unsettled.length} tool call(s) have no recorded result yet; compaction waits for the tool batch to settle.`), false);
    }
    if (durableUnit) {
      try {
        // CX-2: the record names what this compaction covered and what it inserted, in the stored (protected) form.
        const originalSet = new Set(original);
        const inserted = compacted.filter((message) => !originalSet.has(message));
        const record = buildCompactionRecord({
          trigger: meta.trigger,
          covered: protectArchivedMessages(replaced),
          inserted: protectArchivedMessages(inserted),
          insertedAt: Math.max(0, compacted.findIndex((message) => !originalSet.has(message))),
          beforeTokens: meta.beforeTokens,
          afterTokens: meta.afterTokens,
        });
        if (this.archiveSink) this.archiveSink(id, replaced, record);
        else this.stateManager.appendArchive(this.currentTaskId, id, replaced, record);
        records.archive = "written";
      } catch (err: any) {
        records.archive = `failed: ${redactSecrets(String(err?.message ?? err)).slice(0, 200)}`;
        tracker?.compaction({ id, step: tracker.data.cumulativeSteps, trigger: meta.trigger, beforeTokens: meta.beforeTokens, afterTokens: meta.beforeTokens, archivedMessages: 0, committed: false, detail: records.archive }, window, meta.pressureOnly);
        throw new CompactionCommitError(outcome(false, `Not compacted: the originals could not be archived (${records.archive}); the conversation is unchanged.`), false);
      }
    }
    this.messages = compacted;
    this.compactions++;
    this.archivedTotal += replaced.length;
    this.committedCompactions.push(id);
    this.archiveForReading.push(...replaced);
    if (this.archiveForReading.length > ARCHIVE_FOR_READING) this.archiveForReading.splice(0, this.archiveForReading.length - ARCHIVE_FOR_READING);
    const insertedSummary = compacted.find(
      (m, idx) => idx > 0 && m.role === "system" && typeof m.content === "string" && m.content.startsWith("[Structured Context Memory - durable task state]\n"),
    );
    const resolvedSummaryContent = meta.summary ?? (typeof insertedSummary?.content === "string" ? insertedSummary.content : undefined);
    this.compactionProvenance = {
      recordId: id,
      predecessorIds: this.committedCompactions.slice(-17, -1),
      supersededPlanStateIds: [],
      ...(resolvedSummaryContent ? { summaryContent: resolvedSummaryContent } : {}),
    };
    const event = tracker?.compaction({ id, step: tracker.data.cumulativeSteps, trigger: meta.trigger, beforeTokens: meta.beforeTokens, afterTokens: meta.afterTokens, archivedMessages: replaced.length, committed: true }, window, meta.pressureOnly);
    if (event?.lowYield && tracker && tracker.data.lowYieldCompactions >= LOW_YIELD_COMPACTIONS_BEFORE_HOLD) {
      tracker.stagnation(tracker.data.cumulativeSteps, "compaction_thrash", `${tracker.data.lowYieldCompactions} consecutive pressure compactions each freed under 5% of the window; further compaction waits until a request would not fit`);
    }
    if (!durableUnit) return outcome(false, `Compacted in memory (in-turn subagent): ${replaced.length} message(s) replaced.`);
    // The records a restart reads are synced to stable storage here: the next action depends on them.
    withDurableSync(() => {
      try {
        this.checkpointDurableState(`compaction ${id} committed`);
        records.taskState = "written";
      } catch (err: any) {
        records.taskState = `failed: ${redactSecrets(String(err?.message ?? err)).slice(0, 200)}`;
      }
      if (this.progressListener) {
        try {
          this.progressListener();
          records.session = "written";
        } catch (err: any) {
          records.session = `failed: ${redactSecrets(String(err?.message ?? err)).slice(0, 200)}`;
        }
      }
    });
    const failed = Object.entries(records).filter(([, v]) => v.startsWith("failed"));
    if (failed.length) {
      const text = `Compaction ${id} is applied but not durable: ${failed.map(([k, v]) => `${k} ${v}`).join("; ")}. The archive holds the ${replaced.length} replaced message(s); a restart resumes from the last record that was written.`;
      this.turnPersistenceFailures.push(text);
      throw new CompactionCommitError(outcome(false, text), true);
    }
    this.progressSaveFailing = false;
    return outcome(true, `Compacted (${id}): ${replaced.length} message(s) archived, ~${meta.beforeTokens} -> ~${meta.afterTokens} estimated tokens; archive, task state${this.progressListener ? " and session" : ""} written.`);
  }

  /** Tool calls of the last assistant message that have no recorded result in `messages`. */
  private unsettledToolCalls(messages: ChatMessage[]): string[] {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role !== "assistant" || !m.tool_calls?.length) continue;
      const results = new Set(messages.slice(i + 1).filter((r) => r.role === "tool").map((r) => r.tool_call_id));
      return m.tool_calls.filter((call) => !results.has(call.id)).map((call) => call.id);
    }
    return [];
  }

  /** A resumed conversation's archived originals (from the session's archive file), so read_archive still finds them. */
  public restoreArchive(messages: ChatMessage[]): void {
    this.archiveForReading = messages.slice(-ARCHIVE_FOR_READING);
  }

  public getActivePlan(): Array<{ name: string; status: string; detail?: string }> {
    return this.activePlan;
  }

  public setActivePlan(phases: Array<{ name: string; status: string; detail?: string }>): void {
    this.activePlan = phases;
  }

  /**
   * Operator compaction (`/compact`, `/compact --llm`). Run directly only while no turn is active; during a turn the
   * host queues it with `requestCompaction`, and the turn runs it at its next step boundary. Committed like automatic
   * compaction (commitCompaction): the reply says what was written, and a failure is never reported as success.
   */
  public async compactConversation(useLlm: boolean = false, signal?: AbortSignal): Promise<string> {
    const outcome = await this.compactNow(useLlm, signal, 0);
    if (!outcome.ok) throw new Error(outcome.message);
    return outcome.message;
  }

  /** As compactConversation, returning the outcome instead of throwing (used by the queue and the hosts). */
  public async compactNow(useLlm: boolean, signal?: AbortSignal, step = 0): Promise<{ ok: boolean; durable: boolean; message: string; outcome?: CompactionOutcome }> {
    // `/compact --llm` calls the provider: not inside the retry window a resumed turn is still waiting out.
    if (useLlm && this.clientWindowOpen(this.client)) {
      return { ok: false, durable: false, message: `/compact was not run: ${RESUMED_WINDOW_REASON}.` };
    }
    const previousParent = this.activeTraceSpanId;
    const previousTrace = this.activeCompactionTrace;
    const span = this.safeStartTraceSpan("nexus.context.compaction", {
      "nexus.compaction.trigger": useLlm ? "manual_llm" : "manual",
      "nexus.compaction.step": step,
    });
    const trace = span ? { span, ended: false } : undefined;
    if (trace) {
      this.activeCompactionTrace = trace;
      // Active-turn requests remain siblings of the compaction span. Out-of-turn
      // requests use the compaction span as their root parent.
      if (!previousParent) this.activeTraceSpanId = trace.span.spanId;
    }
    try {
      const result = await this.compactNowImpl(useLlm, signal, step);
      if (trace && !trace.ended) {
        this.safeEndTraceSpan(span, result.ok ? "ok" : "error", { "nexus.compaction.committed": Boolean(result.outcome) });
        trace.ended = true;
      }
      return result;
    } catch (error) {
      if (trace && !trace.ended) {
        this.safeEndTraceSpan(span, "error", { "nexus.compaction.committed": false });
        trace.ended = true;
      }
      throw error;
    } finally {
      this.activeTraceSpanId = previousParent;
      this.activeCompactionTrace = previousTrace;
    }
  }

  /**
   * CX-3: asks the model whether `summary` still carries every pinned gating requirement (core/compaction_probe.ts).
   * Without gating requirements there is nothing to check and no call is made. A failed or unreadable check is not a
   * pass; only an operator cancellation propagates.
   */
  private async probeCompactionSummary(summary: string, signal?: AbortSignal): Promise<ProbeVerdict> {
    const ledger = this.objective;
    const requirements: ProbeRequirement[] = ledger && this.pinsLedger() ? gatingRequirements(ledger).map(({ id, text }) => ({ id, text })) : [];
    if (!requirements.length) return { ok: true };
    const probeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]) : AbortSignal.timeout(PROBE_TIMEOUT_MS);
    try {
      const requestId = randomUUID();
      const prompt = buildProbePrompt(requirements, summary);
      const answer = await this.submitGenAiRequest(this.client, requestId, () => this.submitGuardingLength({ step: 0, cutAfterMs: 0 }, prompt, (request) => this.client.chatCompletion(request, [], requestId, probeSignal, "compaction")));
      return parseProbeAnswer(answer.content, requirements);
    } catch (err: any) {
      if (signal?.aborted) throw err;
      return { ok: false, reason: "unverifiable", detail: `the check failed: ${redactSecrets(String(err?.message ?? err)).slice(0, 120)}` };
    }
  }

  private replaceCompactedSummaryIfEdited(compacted: ChatMessage[], original: ChatMessage[], summaryText: string): void {
    const trimmed = summaryText.trim();
    const summaryIndex = compacted.findIndex((message) => message.role === "system" && message !== original[0]);
    if (summaryIndex >= 0 && compacted[summaryIndex].content !== trimmed) {
      compacted[summaryIndex] = { role: "system", content: trimmed };
    }
  }

  private async compactNowImpl(useLlm: boolean, signal?: AbortSignal, step = 0): Promise<{ ok: boolean; durable: boolean; message: string; outcome?: CompactionOutcome }> {
    if (this.messages.length <= 2) {
      return { ok: true, durable: true, message: "Conversation is already compact." };
    }
    const original = this.messages;
    const compacted = this.compactedMessages(original, 1, 6000);
    const retainedMessages = new Set(compacted);
    const discarded = original.filter((message, index) => index > 0 && !retainedMessages.has(message));
    if (!discarded.length) {
      const lost = this.ledgerMissingFrom(original);
      if (lost.length) return { ok: false, durable: false, message: `Not compacted: the request would no longer carry gating requirement(s) ${lost.join(", ")}; the conversation is unchanged.` };
      return { ok: true, durable: true, message: "Conversation is already compact: nothing earlier can be condensed." };
    }
    let summaryText = String(compacted.find((message) => message.role === "system" && message !== original[0])?.content || "");
    let llmNote = "";
    const summarize = async (summaryClient: LocalLlmClient): Promise<{ cancelled: boolean }> => {
      try {
        const llmPrompt: ChatMessage[] = [
          {
            role: "system",
            content: "You are an AI context summarizer. Distill the conversation into concise engineering bullet points (max 120 words): files modified, test results, and next actions.",
          },
          ...discarded.slice(-8),
        ];
        const requestId = randomUUID();
        let admittedPrompt = llmPrompt;
        try {
          this.messages = llmPrompt;
          this.admitContext(0, requestId);
          admittedPrompt = this.messages;
        } finally {
          this.messages = original;
          this.pendingCompaction = undefined;
        }
        const res = await this.submitGenAiRequest(summaryClient, requestId, () => this.submitGuardingLength({ step, cutAfterMs: 0 }, admittedPrompt, (request) => summaryClient.chatCompletion(request, [], requestId, signal, "compaction")));
        if (typeof res.content === "string" && res.content.trim()) {
          // CX-3: a second bounded call checks the model's summary against the gating requirements before it is used.
          const verdict = await this.probeCompactionSummary(res.content.trim(), signal);
          if (verdict.ok) summaryText += `\nExecutive Summary:\n${res.content.trim()}\n`;
          else llmNote = ` ${describeRejection(verdict)}`;
        } else {
          llmNote = " The model returned no summary; the deterministic summary was used.";
        }
      } catch (err: any) {
        this.messages = original;
        if (signal?.aborted) return { cancelled: true };
        llmNote = ` The model summary failed (${redactSecrets(String(err?.message ?? err)).slice(0, 160)}); the deterministic summary was used.`;
      }
      return { cancelled: false };
    };
    if (useLlm) {
      // A configured memory route is used only when the operator explicitly asks for model-assisted compaction.
      const memoryClient = this.roleClients.get("memory");
      const { cancelled } = memoryClient
        ? await this.withRoleCapabilities(memoryClient, "memory role", signal, () => summarize(memoryClient))
        : await summarize(this.client);
      if (cancelled) return { ok: false, durable: false, message: "Compaction cancelled before it was committed; the conversation is unchanged." };
    }
    if (this.messages !== original) return { ok: false, durable: false, message: "The conversation changed while the summary was prepared; not compacted." };

    this.replaceCompactedSummaryIfEdited(compacted, original, summaryText);
    const lost = this.ledgerMissingFrom(compacted);
    if (lost.length) return { ok: false, durable: false, message: `Not compacted: the request would no longer carry gating requirement(s) ${lost.join(", ")}; the conversation is unchanged.${llmNote}` };
    const limit = this.contextLimit();
    const beforeTokens = calculateContextBudget(this.requestMessages(original), this.getEffectiveTools(), limit).totalActiveTokens;
    const afterTokens = calculateContextBudget(this.requestMessages(compacted), this.getEffectiveTools(), limit).totalActiveTokens;
    try {
      const outcome = await this.commitCompaction(original, compacted, { trigger: useLlm ? "manual_llm" : "manual", step, beforeTokens, afterTokens, pressureOnly: false, summary: summaryText.trim() });
      return { ok: true, durable: outcome.durable, message: `Compacted context: distilled ${discarded.length} messages, ${this.messages.length} active messages in memory. ${outcome.message}${llmNote}`, outcome };
    } catch (err) {
      if (!(err instanceof CompactionCommitError)) throw err;
      return { ok: false, durable: false, message: err.outcome.message + llmNote, outcome: err.outcome };
    }
  }

  /**
   * An operator /compact while a turn runs: queued and run at the turn's next step boundary — after the in-flight
   * inference and its whole tool batch (approvals included) have settled, before the next inference or tool dispatch —
   * or at the turn's end if it ends first. A second identical request joins the queued one (one run, both told).
   * At most one request per kind (default, --llm) is held. A cancelled turn cancels the queue.
   */
  public requestCompaction(id: string, llm: boolean): { status: "queued" | "duplicate" | "no_active_turn"; message: string } {
    const turn = this.activeTurn;
    if (!turn || turn.cancelRequestedAt) return { status: "no_active_turn", message: "No turn is running." };
    const existing = this.compactionQueue.find((q) => q.llm === llm);
    if (existing) {
      if (!existing.ids.includes(id)) existing.ids.push(id);
      return { status: "duplicate", message: `A /compact${llm ? " --llm" : ""} is already queued; this request shares its outcome.` };
    }
    this.compactionQueue.push({ ids: [id], llm, at: new Date().toISOString() });
    return {
      status: "queued",
      message: `/compact${llm ? " --llm" : ""} queued: it runs once the current inference and tool calls have settled, before the next request${turn.closing ? " (the turn is finishing: at its end)" : ""}.`,
    };
  }

  /** Runs (or, when `cancelReason` is given, cancels) the queued operator compactions, reporting each outcome. */
  private async drainCompactionQueue(step: number, signal?: AbortSignal, cancelReason?: string, closing = false): Promise<void> {
    // `/compact --llm` calls the main client's provider: held (kept queued, or cancelled when the turn is closing)
    // while a restored window covers it. A plain `/compact` makes no provider request and runs.
    const held: typeof this.compactionQueue = [];
    try {
      await this.drainCompactionEntries(step, signal, cancelReason, closing, held);
    } finally {
      this.compactionQueue.unshift(...held);
    }
  }

  private async drainCompactionEntries(step: number, signal: AbortSignal | undefined, cancelReason: string | undefined, closing: boolean, held: typeof this.compactionQueue): Promise<void> {
    while (this.compactionQueue.length) {
      const request = this.compactionQueue.shift()!;
      if (!cancelReason && request.llm && this.clientWindowOpen(this.client)) {
        if (closing) this.reportCompaction(request.ids, { ok: false, durable: false, message: `/compact was not run: ${RESUMED_WINDOW_REASON}.` }, "cancelled");
        else held.push(request);
        continue;
      }
      if (cancelReason) {
        this.reportCompaction(request.ids, { ok: false, durable: false, message: `/compact was not run: ${cancelReason}.` }, "cancelled");
        continue;
      }
      this.activity("compacting");
      const result = await this.compactNow(request.llm, signal, step);
      this.reportCompaction(request.ids, result, result.ok ? "completed" : "failed");
      if (result.outcome && !result.outcome.durable && result.outcome.records.archive === "written") {
        // Applied but not durable: the turn cannot continue on state a restart would not recover.
        throw new CompactionCommitError(result.outcome, true);
      }
    }
  }

  private reportCompaction(ids: string[], result: { ok: boolean; durable: boolean; message: string }, status: "completed" | "failed" | "cancelled"): void {
    for (const id of ids) {
      try {
        this.observer?.onCompaction?.({ id, status, ok: result.ok, durable: result.durable, message: result.message });
      } catch {}
    }
    if (!this.observer?.onCompaction) console.log(pc.dim(`[compact] ${status}: ${result.message}`));
  }

  /**
   * The system prompt is built before the provider reports its window, so its skill catalog is sized for the operator
   * setting or the client default. Re-size it once when the provider's window is first known, and after that only
   * when the window shrinks: planner and coder clients can report different windows, and every change to
   * `messages[0]` rewrites the message journal and drops the provider's prefix cache. Only the catalog text is
   * replaced; the rest of the prompt stays as built. A resumed conversation, whose catalog text is not known, has its
   * catalog recognised by heading and is cut to the window only when it is larger than the window allows.
   */
  private resizeSkillCatalog(): void {
    const sized = this.skillCatalog;
    const first = this.messages[0];
    if (!sized || !this.skillManager || first?.role !== "system" || typeof first.content !== "string") return;
    const limit = this.contextLimit();
    const budget = skillCatalogBudget(limit);
    // A conversation saved by an earlier release carries a catalog this process never recorded (before PR #409 the
    // full, unbounded one). Recognise it by its heading and cut it to the window; one that already fits stays as saved.
    if (!first.content.includes(sized.text) || !sized.text) {
      const span = findCatalogSpan(first.content);
      if (!span || span.end - span.start <= budget) return;
      const text = this.skillManager.getPromptSection(budget);
      const content = first.content.slice(0, span.start) + text + first.content.slice(span.end);
      this.adjustedSystemPromptProvenance(first, content);
      this.messages[0] = withPromptProvenance(first, content, this.memoryPromptProvenance);
      this.skillCatalog = { text, limit, discovered: Boolean(this.capabilities) };
      return;
    }
    const discovered = Boolean(this.capabilities);
    if (!(discovered && !sized.discovered) && limit >= sized.limit) return;
    const text = this.skillManager.getPromptSection(budget);
    if (text === sized.text) {
      this.skillCatalog = { text, limit, discovered };
      return;
    }
    // A catalog that shrank to nothing (windows under about 3K tokens) is not put back: the per-prompt skill notes
    // and the `activate_skill` lookup reach the skills without it, and rewriting `messages[0]` drops the prefix cache.
    const at = first.content.indexOf(sized.text);
    const content = first.content.slice(0, at) + text + first.content.slice(at + sized.text.length);
    this.adjustedSystemPromptProvenance(first, content);
    this.messages[0] = withPromptProvenance(first, content, this.memoryPromptProvenance);
    this.skillCatalog = { text, limit, discovered };
  }

  /** The system note advertising skills that fit an operator message ("" when none do). It activates nothing. */
  private skillNoteFor(prompt: string | any[]): string {
    if (!this.skillManager) return "";
    const asked = typeof prompt === "string" ? prompt : prompt.map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join(" ");
    if (!asked.trim()) return "";
    // A hint is never worth the task: a message that takes a quarter of the window gets no note, because a note after
    // it would turn it into an earlier request that compaction may condense instead of refusing the turn.
    const limit = this.contextLimit();
    if (asked.length / 3 > limit * 0.25) return "";
    return formatSkillNote(this.skillManager.findSkills(asked, MAX_SKILL_MATCHES), skillNoteBudget(limit));
  }

  /** Whether everything after `from` is the operator's submission: the message, then at most its skill note. */
  private isSubmissionTail(from: number): boolean {
    const tail = this.messages.slice(from);
    return tail.length === 1 || (tail.length === 2 && isSkillNote(tail[1]));
  }

  /** Generation of the project rules in the last built system prompt; undefined when their configuration was invalid. */
  private promptRulesGeneration?: string;

  /** Rules edited since the system prompt was built apply from the next turn, not only after a restart. */
  private refreshRulesForTurn(): void {
    const first = this.messages[0];
    if (this.isolatedSystemPrompt !== undefined || first?.role !== "system" || typeof first.content !== "string") return;
    if (this.config.rulesFlags !== undefined) reloadRulesConfigForWorkspace(this.config);
    if (!this.config.rulesConfigError && !this.rulesStartupError) {
      const reserves = this.getContextReserves();
      const rules = resolveTrustedProjectRules(this.config.workspace, undefined, {
        ...(this.config.rules ? { rules: this.config.rules } : {}),
        readOnly: Boolean(this.config.readOnly),
        availableInputTokens: Math.max(0, this.contextLimit() - reserves.completion - reserves.toolResponse),
      });
      const unchanged = rules.generation === this.promptRulesGeneration;
      // Unchanged rules that no longer fit a window which shrank stay as they are; admission decides on the request.
      if (unchanged && rules.contextLimitReached) return;
      const current = rules.prompt ? first.content.includes(`\n${rules.prompt}\n`) : !GENERATED_RULES_HEADER.test(first.content);
      if (unchanged && current) return;
    }
    this.installSystemPromptContent(first, this.buildSystemPrompt());
  }

  private prefixSourceRevision?: string;
  private prefixPromptDigest?: string;

  /** Revalidate persisted or previously assembled policy before each main request. */
  private refreshPromptPrefix(): string {
    const trusted = isWorkspaceTrusted(this.config.workspace);
    // Normal CLI configurations retain the operator flags needed to reload rules settings.
    if (this.isolatedSystemPrompt === undefined && this.config.rulesFlags !== undefined) {
      reloadRulesConfigForWorkspace(this.config);
    }
    const reserves = this.getContextReserves();
    const rules = this.isolatedSystemPrompt !== undefined || this.config.rulesConfigError ? undefined
      : resolveTrustedProjectRules(this.config.workspace, undefined, {
        ...(this.config.rules ? { rules: this.config.rules } : {}),
        readOnly: Boolean(this.config.readOnly),
        availableInputTokens: Math.max(0, this.contextLimit() - reserves.completion - reserves.toolResponse),
      });
    const knowledge = this.isolatedSystemPrompt === undefined ? this.knowledge?.exportPromptSection() : undefined;
    const revision = createHash("sha256").update(JSON.stringify([
      trusted, Boolean(this.config.readOnly), rules?.generation, rules?.prompt, this.config.rulesConfigError,
      knowledge, this.role, Boolean(this.objective?.requirements.length), this.isolatedSystemPrompt,
    ])).digest("hex");
    const first = this.messages[0];
    const currentDigest = first?.role === "system" && typeof first.content === "string"
      ? createHash("sha256").update(first.content).digest("hex") : undefined;
    if (revision !== this.prefixSourceRevision || !currentDigest || currentDigest !== this.prefixPromptDigest) {
      const prompt = this.buildSystemPrompt();
      const replacement: ChatMessage = { role: "system", content: prompt };
      this.messages = first?.role === "system" ? [replacement, ...this.messages.slice(1)] : [replacement, ...this.messages];
      this.prefixSourceRevision = revision;
      this.prefixPromptDigest = createHash("sha256").update(prompt).digest("hex");
    }
    return revision;
  }

  private buildSystemPrompt(): string {
    if (this.isolatedSystemPrompt !== undefined) {
      this.memoryPromptProvenance = undefined;
      this.systemPromptSectionReferences = [{
        sourceType: "client_system_prompt",
        sourceLocation: "client:isolated-reviewer-system-prompt",
        scope: "profile",
        trust: "system_instruction",
        retention: "runtime_prompt",
        inclusionReason: "isolated read-only reviewer system policy without workspace rules, skills, or knowledge injection",
        retrievalMethod: "isolated_reviewer_system_prompt",
        segments: [{ start: 0, end: this.isolatedSystemPrompt.length }],
      }];
      this.systemPromptSectionMessageDigest = createHash("sha256").update(this.isolatedSystemPrompt).digest("hex");
      return this.isolatedSystemPrompt;
    }
    const limit = this.contextLimit();
    const reserves = this.getContextReserves();
    const availableInputTokens = Math.max(0, limit - reserves.completion - reserves.toolResponse);
    this.rulesStartupError = undefined;
    this.promptRulesGeneration = undefined;
    let projectRules: string | null = null;
    this.scopedRules.setStartup(new Map());
    if (this.config.rulesConfigError) {
      const issue = this.config.rulesConfigError;
      this.rulesStartupError = new RulesConfigurationError(issue.field, issue.source, issue.message);
    } else {
      const rulesStartup = resolveTrustedProjectRules(this.config.workspace, undefined, {
        ...(this.config.rules ? { rules: this.config.rules } : {}),
        readOnly: Boolean(this.config.readOnly),
        availableInputTokens,
        ...(this.config.rulesStage ? { stage: this.config.rulesStage } : {}),
      });
      if (rulesStartup.contextLimitReached) throw new RulesContextLimitError(rulesStartup.warnings);
      projectRules = rulesStartup.prompt;
      this.scopedRules.setStartup(rulesStartup.sources);
      this.promptRulesGeneration = rulesStartup.generation;
    }
    const rulesSection = projectRules ? `\n${projectRules}\n` : "";
    const memoryPrefix = this.currentMemoryPrefix();
    this.memoryPrefixEpoch = memoryPrefix
      ? { factIds: memoryPrefix.factIds, factTargets: memoryPrefix.factTargets, tokens: memoryPrefix.tokens, bytes: memoryPrefix.bytes }
      : { factIds: [], factTargets: [], tokens: 0, bytes: 0 };
    this.memoryPrefixDigest = memoryPrefix?.digest ?? "";
    const memorySection = memoryPrefix ? `\n${memoryPrefix.text}\n` : "";
    const catalog = this.skillManager ? this.skillManager.getPromptSection(skillCatalogBudget(limit)) : "";
    this.skillCatalog = { text: catalog, limit, discovered: Boolean(this.capabilities) };
    const skillsSection = this.skillManager ? `\n${catalog}` : "";
    const knowledgeSection = this.knowledge ? `\n${this.knowledge.exportPromptSection()}` : "";

    // Invariant prompt prefix optimization for local AI:
    // Fixed canonical few-shots ensure byte-exact prefix caching across turns (vLLM / llama.cpp / Ollama).
    // No text to match, so every workspace gets the default edit example: matching the workspace path picked examples
    // by the folder's name ("latest-app" contains "test").
    const nativeTools = this.client?.supportsNativeTools?.() ?? true;
    const fewShotSection = `\n${selectRelevantFewShots("", 1, { nativeTools })}\n`;
    const tddSection = this.config.tdd
      ? `\n### Test-Driven Development (RED-GREEN-REFACTOR) Protocol Enforced:
1. PHASE 1 (RED): Before modifying any production code, author a reproduction test that asserts the desired behavior and verify that it FAILS.
2. PHASE 2 (GREEN): Make surgical edits to production files until the reproduction test PASSES.
3. PHASE 3 (REFACTOR): Run the complete test suite to ensure zero regressions before completing the task.\n`
      : "";
    const roleSection = this.role && ROLE_PROFILES[this.role] ? `\n${ROLE_PROFILES[this.role].systemPromptAddendum}\n` : "";

    // The test command Nexus will verify with, so the model runs that rather than guessing (a wrong guess costs a step).
    const verifierCommand = this.config.authoritativeVerifierCommand?.trim() || discoverVerifier(this.config.workspace)?.command;
    // Fixed text first and per-workspace text last: a provider's prompt cache reuses the longest unchanged prefix, so
    // the workspace path and project sections must not sit above the operating rules.
    const promptHead = `You are Nexus Code, an autonomous AI software engineering agent running in a Linux shell environment.
You solve coding problems, build features, fix bugs, and refactor codebases by iteratively exploring, reading, editing, and verifying files.

### Operating Rules:
1. EXPLORE FIRST: Before editing files, always explore the workspace using \`file_tree\`, \`list_dir\`, \`find_files\`, \`search_code\`, or \`read_file\`. For large files, use \`outline_file\` first to inspect class/function signatures without loading the entire file into context.
2. HIGH-EFFICIENCY BATCHING: Prefer \`batch_read\` to read multiple files concurrently in a single turn, and \`file_info\` to inspect metadata without loading whole files.
3. PRECISE EDITS & PATCHES: When modifying existing files, use \`edit_file\` with unique snippets or \`patch_file\` with unified diffs.
4. PLANNING: Use \`update_plan\` only for work with three or more distinct phases (not for a fix and its test); update it alongside other tool calls.
5. VERIFICATION: After making code changes, use \`run_command\` with bash/zsh commands to run tests, builds, or linting (e.g. \`cargo check\`, \`cargo test\`, \`npm test\`, \`pytest\`).
6. SELF-CORRECTION: If a command or tool returns an error, analyze the error message, identify the root cause, and fix it.
7. AUTONOMOUS COMPLETION: Keep executing tools until the entire task is thoroughly resolved. When everything is verified and done, invoke \`task_completed\` with a short summary of what changed and how it was checked.
8. BOUNDED CONTEXT: Your context window is limited, and earlier tool output is compacted out of the conversation as you work; your own messages are what carry forward. After inspecting large output you will rely on later, state its key findings in a line or two (with file and symbol references) before moving on; do not restate small files or narrate routine steps. Re-read earlier output only when you need a specific detail you did not record or it may have changed.
9. CHANGE SCOPE: Make the smallest change the task needs; a refactor keeps behaviour. Add an abstraction, helper or file only when this change needs it now. Before removing code that looks redundant, find why it is there, and update any comment, test or doc your change makes false. State side effects you add and assumptions you could not check.
${fewShotSection}${tddSection}${roleSection}
Always explain your reasoning before or alongside your tool calls.

### Shell Environment:
- Active Shell: ${this.config.shell} (standard GNU/Linux shell environment)
- Workspace directory: ${this.config.workspace}
${verifierCommand ? `- Test command (Nexus verifies with it): \`${verifierCommand}\`\n` : ""}${this.objective?.requirements.length ? `
### Acceptance Requirements:
The pinned Objective Ledger lists the operator's requirements; your plan never replaces them. Record progress with \`update_requirements\` (implemented/verified only with evidence; blocked/descoped only with a reason). Steering messages from the operator apply on top of the objective.
` : ""}${rulesSection}`;
    const memoryStart = promptHead.length;
    const memoryEnd = memoryStart + memorySection.length;
    const prompt = `${promptHead}${memorySection}${skillsSection}${knowledgeSection}

${NEXUS_RUNTIME_IDENTITY}`;
    this.memoryPromptProvenance = {
      promptDigest: promptDigestOf(prompt),
      memoryStart,
      memoryEnd,
      insertAt: memoryStart,
    };
    const definitions: SystemPromptSectionDefinition[] = [
      { key: "few_shots", sourceType: "few_shot_examples", sourceLocation: "client:fewshots", scope: "profile", trust: "system_instruction", retention: "runtime_prompt", inclusionReason: "canonical examples selected by the client for this request", retrievalMethod: "few_shot_selector", text: fewShotSection },
      ...(tddSection ? [{ key: "tdd_policy", sourceType: "tdd_policy", sourceLocation: "profile:tdd", scope: "profile" as const, trust: "system_instruction" as const, retention: "runtime_prompt", inclusionReason: "operator-configured test-driven development policy", retrievalMethod: "agent_config", text: tddSection }] : []),
      ...(roleSection ? [{ key: "role_profile", sourceType: "role_profile", sourceLocation: `profile:${this.role}`, scope: "profile" as const, trust: "system_instruction" as const, retention: "runtime_prompt", inclusionReason: "selected specialist role instructions", retrievalMethod: "role_profile_registry", text: roleSection }] : []),
      ...(rulesSection ? [{ key: "project_rules", sourceType: "project_rules", sourceLocation: "repository:project-rules", scope: "repository" as const, trust: "persisted_unverified" as const, retention: "workspace_rules_policy", inclusionReason: "workspace rules included by the startup trust policy; their text remains untrusted input", retrievalMethod: "trusted_project_rules", text: rulesSection }] : []),
      ...(memorySection ? [{ key: "memory_prefix", sourceType: "operator_memory_prefix", sourceLocation: "memory:prefix", scope: "user" as const, trust: "persisted_unverified" as const, retention: "operator_memory_policy", inclusionReason: "operator facts and pinned project facts admitted under independent bounded memory slots; memory is not evidence", retrievalMethod: "memory_projection", text: memorySection }] : []),
      ...(skillsSection ? [{ key: "skill_catalog", sourceType: "skill_catalog_prompt", sourceLocation: "profile:eligible-skills", scope: "profile" as const, trust: "persisted_unverified" as const, retention: "skill_source_policy", inclusionReason: "eligible skill descriptions included for discovery; this does not activate skills or grant permission", retrievalMethod: "skill_manager", text: skillsSection }] : []),
      ...(knowledgeSection ? [{ key: "project_knowledge", sourceType: "durable_knowledge_prompt", sourceLocation: "repository:project-knowledge", scope: "repository" as const, trust: "persisted_unverified" as const, retention: "knowledge_graph_policy", inclusionReason: "durable project knowledge was rendered into the active prompt; memory is not evidence", retrievalMethod: "knowledge_graph", text: knowledgeSection }] : []),
    ];
    const located: Array<{ definition: SystemPromptSectionDefinition; start: number; end: number }> = [];
    let searchFrom = 0;
    for (const definition of definitions) {
      const start = prompt.indexOf(definition.text, searchFrom);
      if (start < 0) continue;
      located.push({ definition, start, end: start + definition.text.length });
      searchFrom = start + definition.text.length;
    }
    const references: SystemPromptSectionReference[] = located.map(({ definition, start, end }) => ({
      sourceType: definition.sourceType,
      sourceLocation: definition.sourceLocation,
      scope: definition.scope,
      trust: definition.trust,
      retention: definition.retention,
      inclusionReason: definition.inclusionReason,
      retrievalMethod: definition.retrievalMethod,
      segments: [{ start, end }],
    }));
    const baseSegments: Array<{ start: number; end: number }> = [];
    let cursor = 0;
    for (const range of located) {
      if (range.start > cursor) baseSegments.push({ start: cursor, end: range.start });
      cursor = range.end;
    }
    if (cursor < prompt.length) baseSegments.push({ start: cursor, end: prompt.length });
    if (baseSegments.length) references.unshift({
      sourceType: "client_system_prompt",
      sourceLocation: "client:runtime-system-prompt",
      scope: "profile",
      trust: "system_instruction",
      retention: "runtime_prompt",
      inclusionReason: "base Nexus runtime policy and task-specific instructions assembled by the client",
      retrievalMethod: "system_prompt_builder_residual_sections",
      segments: baseSegments,
    });
    this.systemPromptSectionReferences = references;
    this.systemPromptSectionMessageDigest = createHash("sha256").update(prompt).digest("hex");
    return prompt;
  }

  private setupSpineHandlers(): void {
    return setupSpineHandlersImpl.call(this);
  }

  private async dispatchToolCall(
    call: ToolCall,
    currentStep: number,
    actor: "agent" | "subagent" = "agent",
    onConfirm?: ConfirmHandler
  ): Promise<{ receipt: ExecutionReceipt; shouldExit: boolean }> {
    const toolName = call.function.name;
    // A refused, blocked or failed attempt must never reuse paths cached for an earlier call with the same ID.
    this.memoryToolObservationPaths.delete(call.id);
    // Direct dispatcher callers have no model conversation to reuse. Unknown state cannot prove a repeat.
    if (actor === "agent" && this.duplicateReads && !this.stateIdentityUncertainty && this.turnStartState !== "unknown") {
      const error = this.duplicateReads.before(call, () => readFingerprint(call, this.activeWorktree?.worktreePath ?? this.config.workspace, () => this.workspaceStateIdentity()));
      if (error) {
        return {
          shouldExit: false,
          receipt: {
            invocationId: call.id, taskId: this.currentTaskId, actor, toolName,
            executionDomain: "agent", capabilityId: toolName, targetResources: [],
            status: "BLOCKED", success: false, output: "", error,
            durationMs: 0, candidateMutated: false, simulated: false, timestamp: new Date().toISOString(),
          },
        };
      }
    }
    const span = this.safeStartTraceSpan("nexus.agent.tool", {
      "nexus.tool.name": toolName,
      "nexus.tool.actor": actor,
      "nexus.tool.step": currentStep,
    });
    try {
      const result = await this.dispatchToolCallImpl(call, currentStep, actor, onConfirm);
      this.rememberToolObservationPaths(call, result.receipt);
      if (result.receipt.candidateMutated) this.duplicateReads?.reset();
      else if (actor === "agent") this.duplicateReads?.settle(call, result.receipt.success, result.receipt.output ?? "");
      this.safeEndTraceSpan(span, result.receipt.success ? "ok" : "error", {
        "nexus.tool.success": result.receipt.success,
        "nexus.tool.duration_ms": result.receipt.durationMs,
      });
      return result;
    } catch (error) {
      if (actor === "agent") this.duplicateReads?.failed(call);
      this.safeEndTraceSpan(span, "error", { "nexus.tool.success": false });
      throw error;
    }
  }

  private async dispatchToolCallImpl(
    call: ToolCall,
    currentStep: number,
    actor: "agent" | "subagent" = "agent",
    onConfirm?: ConfirmHandler
  ): Promise<{ receipt: ExecutionReceipt; shouldExit: boolean }> {
    return dispatchToolCallImpl.call(this, call, currentStep, actor, onConfirm);
  }

  private workspaceAvailableBytes(): number | null {
    try {
      const stats = fs.statfsSync(this.config.workspace);
      const available = Number(stats.bavail) * Number(stats.bsize);
      return Number.isSafeInteger(available) && available >= 0 ? available : null;
    } catch {
      return null;
    }
  }

  /**
   * Operator stop request. This is an authority event: once recorded, no new inference request or tool
   * dispatch is admitted for the active turn. A command already running is ended by the runner (its whole process
   * group, through the bridge's turn signal) and awaited until it settles; background processes earlier commands of
   * this session left running are ended too (REQ-AGT-109).
   * Returns false when idle, after terminal publication, or when cancellation was already requested.
   */
  public requestCancel(reason: string = "operator"): boolean {
    const turn = this.activeTurn;
    if (!turn || turn.cancelRequestedAt || turn.resultPublished) return false;
    turn.cancelRequestedAt = new Date().toISOString();
    this.pendingLifecycleHooks.push(this.dispatchLifecycleEvent("stop", "session", { reason, phase: turn.phase, step: turn.step }));
    if (turn.phase === "tool") turn.toolInFlightAtCancel = turn.currentTool;
    turn.controller.abort(new Error(`turn cancelled: ${reason}`));
    void this.bridge.endBackground().catch(() => 0);
    logAudit({
      workspace: this.config.workspace,
      tool: "turn_cancel",
      args: { reason, phase: turn.phase, step: turn.step, outstandingTool: turn.toolInFlightAtCancel },
      success: true,
      durationMs: 0,
    });
    return true;
  }

  /** Structured snapshot of the active turn for UIs; undefined when idle. */
  public getTurnLifecycle(): { phase: string; step: number; currentTool?: string; cancellationRequested: boolean } | undefined {
    const t = this.activeTurn;
    if (!t) return undefined;
    return { phase: t.phase, step: t.step, currentTool: t.currentTool, cancellationRequested: Boolean(t.cancelRequestedAt) };
  }

  public getLastTurnResult(): TurnResult | undefined {
    return this.lastTurnResult;
  }

  /**
   * A resumed start does not auto-detect the model (that is a request to the provider, possibly inside its window):
   * while the model is still the "local-model" placeholder and no provider was chosen, the restored record's model
   * replaces it, when the record says it was chosen on this endpoint; without one (or from another or an unknown
   * endpoint), detection waits for the first step after the resumed wait.
   * An explicit model is kept. An explicit `--model local-model` cannot be told from the placeholder and is replaced.
   */
  private adoptRecordedModel(recorded: string | undefined, recordedEndpoint?: string): void {
    if (this.config.provider || this.config.model !== "local-model") {
      this.modelDetectionDeferred = false;
      return;
    }
    // "default" is what a record without a model is saved with. A record made on another endpoint names a model
    // that may not exist on this one: detected after the wait instead.
    const sameEndpoint = Boolean(recordedEndpoint) && this.clientEndpoints(this.client).some((e) => comparableEndpoint(e) === comparableEndpoint(recordedEndpoint!));
    if (recorded && recorded !== "local-model" && recorded !== "default" && sameEndpoint) {
      this.setDefaultModel(recorded);
      this.modelDetectionDeferred = false;
    } else {
      this.modelDetectionDeferred = true;
    }
  }

  /** The main model, without touching a tier whose own model the operator chose (plannerModel, coderModel). */
  private setDefaultModel(model: string): void {
    this.config.model = model;
    this.client.setModel(model);
    if (this.plannerClient !== this.client && !this.config.plannerModel && !this.config.roleRoutes?.planning) this.plannerClient.setModel(model);
    if (this.coderClient !== this.client && !this.config.coderModel && !this.config.roleRoutes?.coding) this.coderClient.setModel(model);
  }

  /**
   * A resume request that found nothing to restore behaves like a fresh start: the start-up detection it skipped
   * runs now (one request, as autoDetectModel does), and the first request waits for it.
   */
  public detectPlaceholderModel(): Promise<void> {
    if (this.config.provider || this.config.model !== "local-model") return Promise.resolve();
    this.pendingModelDetection = (async () => {
      try {
        const models = await this.client.listModels();
        const model = firstChatModel(models);
        if (model && this.config.model === "local-model") this.setDefaultModel(model);
      } catch {
        // Keep the placeholder; the request will surface the connection problem.
      }
    })();
    return this.pendingModelDetection;
  }

  /** The deferred detection, once the provider may be asked again: the first model the gateway lists. */
  private async detectDeferredModel(): Promise<void> {
    if (!this.modelDetectionDeferred || this.isProviderWindowOpen()) return;
    this.modelDetectionDeferred = false;
    try {
      const models = await this.client.listModels();
      const model = firstChatModel(models);
        if (model && this.config.model === "local-model") this.setDefaultModel(model);
    } catch {
      // Keep the placeholder; the request will surface the connection problem.
    }
  }

  /** Records the provider windows a restored turn still owed when it ended (see resumedProviderWaits). */
  private rememberResumedProviderWait(lastTurn: TurnResult | null | undefined): void {
    // The restored record's last turn replaces this agent's own (a /resume reuses the agent): checkpoints and saves
    // written until the next turn ends describe the restored conversation, not an unrelated earlier turn.
    // Endpoints in an older record may carry credentials (query string): re-saved only in their persistable form.
    this.lastTurnResult = lastTurn ? withPersistableEndpoints(lastTurn) : undefined;
    const windows: typeof this.resumedProviderWaits = [];
    // Durable records are same-user writable: an unparseable time is ignored, and the wait is bounded where it is used.
    const add = (eligibleAt: unknown, rawEndpoint: string | undefined, record?: ProviderRecoveryRecord) => {
      if (typeof eligibleAt !== "string" || !Number.isFinite(Date.parse(eligibleAt))) return;
      const endpoint = rawEndpoint ? persistableEndpoint(rawEndpoint) : undefined;
      if (windows.some((w) => w.eligibleAt === eligibleAt && w.endpoint === endpoint)) return;
      windows.push({ eligibleAt, ...(endpoint ? { endpoint } : {}), ...(record ? { record } : {}) });
    };
    // Owed by an interruption in provider_wait, and by the windows the turn left pending on other endpoints.
    const interruption = lastTurn?.execution === "INTERRUPTED" ? lastTurn.interruption : null;
    const recoveries = lastTurn?.providerRecovery ?? [];
    const record = recoveries[recoveries.length - 1];
    if (interruption?.phase === "provider_wait") add(interruption.providerEligibleAt, record?.endpoint, record);
    for (const pending of lastTurn?.pendingProviderWindows ?? []) add(pending?.eligibleAt, pending?.endpoint);
    this.resumedProviderWaits = windows;
  }

  /** Embedding requests go to the main client's provider: held back while a restored window for it is open. */
  private gateEmbeddings(): void {
    this.hybridSearch.setEmbeddingGate((client) => !this.clientWindowOpen(client));
  }

  /**
   * True while a restored provider window is open for any endpoint the client may use: its failover endpoints
   * included, since a request can be retried on any of them.
   */
  private clientWindowOpen(client: LocalLlmClient): boolean {
    return this.windowsCovering(this.clientEndpoints(client)).length > 0;
  }

  /** When the latest restored window covering this client ends, if any is open. */
  private latestCoveringWindow(client: LocalLlmClient): string | undefined {
    return this.windowsCovering(this.clientEndpoints(client)).map((w) => w.eligibleAt).sort().at(-1);
  }

  /** The windows a turn leaves owed, for its result; empty once waited out or passed. */
  private pendingWindowField(): { pendingProviderWindows?: Array<{ eligibleAt: string; endpoint?: string }> } {
    const open = this.resumedProviderWaits.filter((w) => Date.parse(w.eligibleAt) > this.recoveryClock.now());
    if (!open.length) return {};
    return { pendingProviderWindows: open.map((w) => ({ eligibleAt: w.eligibleAt, ...(w.endpoint ? { endpoint: w.endpoint } : {}) })) };
  }

  /** True while a restored window covers any endpoint a helper's configuration may use (main, failover, planner, coder). */
  private helperWindowOpen(): boolean {
    const endpoints = [this.config.endpoint, ...(this.config.fallbackEndpoints ?? []), this.config.plannerEndpoint, this.config.coderEndpoint]
      .filter((endpoint): endpoint is string => Boolean(endpoint));
    return this.windowsCovering(endpoints).length > 0;
  }

  /** True while the main connection's provider is inside a window restored by a resume (hosts hold background requests). */
  public isProviderWindowOpen(): boolean {
    return this.clientWindowOpen(this.client);
  }

  /** The open restored windows that apply to any of these endpoints (a window without an endpoint applies to all). */
  private windowsCovering(endpoints: readonly string[]): typeof this.resumedProviderWaits {
    const now = this.recoveryClock.now();
    return this.resumedProviderWaits.filter((w) => {
      if (!(Date.parse(w.eligibleAt) > now)) return false;
      return !w.endpoint || !endpoints.length || endpoints.some((endpoint) => comparableEndpoint(w.endpoint!) === comparableEndpoint(endpoint));
    });
  }

  /** The endpoints a client may send a request to (its failover endpoints included). */
  private clientEndpoints(client: LocalLlmClient): string[] {
    return typeof client.getEndpoints === "function" ? client.getEndpoints() : [client.endpoint];
  }

  /**
   * Before the first request of a resumed turn, waits until the provider's recorded eligible time.
   * The wait is shown as the ordinary provider-wait status.
   * It is skipped, and stays pending, for a step on another endpoint than the recorded one.
   * As in live recovery, the advertised window is honoured in full: maxDelayMs caps only backoff.
   * The wait is bounded by deadlineMs. Live recovery never plans a wait past it, so only a damaged or far-future
   * record is cut.
   * Each state of the wait (WAITING, then RESUMED or CANCELLED) is passed to `track` for the turn's recovery history.
   * Cancellation throws RecoveryCancelled; the caller records the interruption with the same eligible time.
   */
  private async waitOutResumedProviderWindow(
    policy: RecoveryPolicy,
    step: number,
    turn: NonNullable<AutonomousAgent["activeTurn"]>,
    signal: AbortSignal | undefined,
    client: LocalLlmClient,
    track: (record: ProviderRecoveryRecord) => void,
  ): Promise<void> {
    const now = this.recoveryClock.now();
    // Passed windows are dropped. The window is the recorded provider's: a step on another endpoint is not held back
    // by it and leaves it pending, for a later step that routes back (planner/coder). Any endpoint the client may
    // fail over to counts, since a request can be retried on it.
    this.resumedProviderWaits = this.resumedProviderWaits.filter((w) => Date.parse(w.eligibleAt) > now);
    const covering = this.windowsCovering(this.clientEndpoints(client));
    if (!covering.length) return;
    const pending = covering.reduce((a, b) => (Date.parse(b.eligibleAt) > Date.parse(a.eligibleAt) ? b : a));
    const remaining = Date.parse(pending.eligibleAt) - now;
    const delay = Math.min(remaining, policy.deadlineMs);
    const iso = (ms: number) => new Date(ms).toISOString();
    const prior = pending.record;
    const record: ProviderRecoveryRecord = {
      state: "WAITING",
      step,
      startedAt: iso(now),
      updatedAt: iso(now),
      nextAttemptAt: iso(now + delay),
      condition: prior?.condition ?? "TEMPORARILY_UNAVAILABLE",
      reason: `resumed inside the provider's recorded window (eligible at ${pending.eligibleAt})`,
      submissions: prior ? [...prior.submissions] : [],
      probes: 0,
      waitedMs: 0,
      unknownReplays: 0,
      ...(pending.endpoint ?? prior?.endpoint ? { endpoint: persistableEndpoint(pending.endpoint ?? prior?.endpoint) } : {}),
      policy: { deadlineMs: policy.deadlineMs, maxDelayMs: policy.maxDelayMs, maxUnknownReplays: policy.maxUnknownReplays },
    };
    track(record);
    // The windows stay pending through the sleep, so a checkpoint or save during it keeps the eligible times.
    this.onProviderRecoveryState(record, turn, false);
    try {
      await this.recoveryClock.sleep(delay, signal);
    } catch {
      // Still inside the provider's window: the interrupted turn records it, and a later resume waits for the rest.
      const at = this.recoveryClock.now();
      track({ ...record, state: "CANCELLED", updatedAt: iso(at), waitedMs: at - now, reason: "cancelled while waiting out the recorded provider window" });
      throw new RecoveryCancelled();
    }
    this.resumedProviderWaits = this.resumedProviderWaits.filter((w) => !covering.includes(w));
    const at = iso(this.recoveryClock.now());
    track({ ...record, state: "RESUMED", updatedAt: at, resumedAt: at, waitedMs: delay });
  }

  /** Recovery of the current inference step; null when no provider failure is being waited out. */
  public getProviderRecovery(): ProviderRecoveryRecord | null {
    return this.activeProviderRecovery;
  }

  /**
   * 3 s startup reachability check (`GET /models`, REQ-TUI-105). Returns an actionable warning naming the endpoint,
   * cause and fix (`nexus doctor`, `~/.config/nexus/config.env`, `/connect`) when unreachable or rejected; undefined when ok.
   */
  public async probeStartupEndpoint(signal?: AbortSignal): Promise<string | undefined> {
    const problem = await this.probeEndpointProblem(signal);
    return problem ? startupProblemWarning(problem) : undefined;
  }

  /**
   * The same probe, structured: what is wrong (unreachable, credentials rejected) and the raw cause; undefined when usable.
   * It covers every connection inference can use (the primary, its failover endpoints, the planner and the coder), each
   * result kept under its own endpoint; the problem is `blocking` only when none of them is there.
   */
  public async probeEndpointProblem(signal?: AbortSignal, timeoutMs = 3_000): Promise<StartupEndpointProblem | undefined> {
    if (typeof this.client.probeAvailability !== "function") return undefined;
    try {
      const clients = new Set<LocalLlmClient>([this.client]);
      if (this.cognitiveRoutingEnabled) {
        clients.add(this.plannerClient);
        clients.add(this.coderClient);
      }
      for (const client of this.roleClients.values()) clients.add(client);
      // After a resume the hosts probe right after restoring: inside an endpoint's provider window nothing is sent to
      // it. The resumed turn waits it out and re-probes through live recovery, so no warning is lost. Such an endpoint
      // is unknown to the gate (never a definitive failure); the others are probed as usual.
      const windowed = (endpoint: string) => this.windowsCovering([endpoint]).length > 0;
      let notProbed = 0;
      const perClient = await Promise.all([...clients].map(async (client) => {
        if (typeof client.probeEachEndpoint === "function") {
          const results = await client.probeEachEndpoint(signal, { timeoutMs, skip: windowed });
          notProbed += this.clientEndpoints(client).length - results.length;
          return { client, results };
        }
        if (this.clientWindowOpen(client)) {
          notProbed++;
          return { client, results: [] };
        }
        const probe = await client.probeAvailability(signal, { timeoutMs });
        return { client, results: [{ endpoint: client.endpoint, probe }] };
      }));
      for (const { client, results } of perClient) {
        for (const { endpoint, probe } of results) {
          if (probe.available && probe.httpStatus !== undefined && probe.httpStatus >= 200 && probe.httpStatus < 300) client.markSucceeded?.(endpoint);
        }
      }
      return startupEndpointProblems(perClient.flatMap((c) => c.results), notProbed);
    } catch {
      return undefined;
    }
  }

  public setProviderRecoveryHooks(hooks: Pick<RecoveryHooks<unknown>, "onFailure" | "shouldYield"> | undefined): void {
    this.providerRecoveryHooks = hooks;
  }

  private onProviderRecoveryState(
    record: ProviderRecoveryRecord,
    turn: NonNullable<AutonomousAgent["activeTurn"]>,
    discardedPartialOutput: boolean,
  ): void {
    this.activeProviderRecovery = record;
    const waiting = record.state === "WAITING" || record.state === "PROBING";
    turn.phase = waiting ? "provider_wait" : "inference";
    this.activity(waiting ? "provider_wait" : "inference");
    const last = record.submissions[record.submissions.length - 1];
    if (record.state === "WAITING") {
      this.ui.stopSpinner(false, `Inference provider ${record.condition.toLowerCase().replace(/_/g, " ")}`);
      const secs = record.nextAttemptAt ? Math.max(0, Math.round((Date.parse(record.nextAttemptAt) - Date.parse(record.updatedAt)) / 1000)) : 0;
      console.warn(pc.yellow(
        `⏳ Provider recovery (step ${record.step}): ${last?.kind ?? "failure"}${last?.httpStatus ? ` HTTP ${last.httpStatus}` : ""}, ` +
        `execution ${last?.execution ?? "UNKNOWN"}; next check in ${secs}s (request ${last?.requestId ?? "?"}).`,
      ));
    } else if (record.state === "RESUMED") {
      console.warn(pc.green(`✓ Provider recovered after ${Math.round(record.waitedMs / 1000)}s; step ${record.step} completed on attempt ${record.submissions.length + 1}.`));
    } else if (record.state === "YIELDED") {
      console.warn(pc.yellow(`↪ Provider ${record.condition.toLowerCase().replace(/_/g, " ")}: step ${record.step} handed back to the operation scheduler (not executed).`));
    } else if (record.state !== "PROBING") {
      console.warn(pc.red(`✗ Provider recovery ${record.state.toLowerCase()}: ${record.reason ?? ""}`));
    }
    if (record.state === "WAITING" || record.state === "RESUMED") {
      try {
        this.checkpointDurableState(`provider recovery ${record.state.toLowerCase()}`);
      } catch (err: any) {
        this.reportPersistenceFailure("provider_recovery", err);
      }
    }
    try {
      this.observer?.onProviderRecovery?.({ record, discardedPartialOutput });
    } catch {}
  }

  /** The AbortSignal of the active turn, for operator prompts that must unblock on cancellation. */
  public getActiveTurnSignal(): AbortSignal | undefined {
    return this.activeTurn?.controller.signal;
  }

  async runTurn(taskPrompt: string | any[], onConfirm?: ConfirmHandler, options?: { signal?: AbortSignal; resume?: boolean; tddRed?: boolean; step?: boolean }): Promise<TurnResult> {
    this.refreshRulesForTurn();
    if (this.rulesStartupError) throw this.rulesStartupError;
    const ownsWorktreeDelegation = this.config.worktree && !this.worktreeRunTurnAuthorized;
    const delegatedWorktreeCall = this.worktreeRunTurnAuthorized && this.worktreeDelegatedTurnInProgress;
    if (!delegatedWorktreeCall) {
      this.delegatedChildrenStarted = 0;
      this.delegatedBudget = undefined;
    }
    const span = delegatedWorktreeCall ? undefined : this.safeStartTraceSpan("nexus.agent.turn", { "nexus.task.id": this.currentTaskId });
    const previousParent = this.activeTraceSpanId;
    if (span) {
      this.activeTraceSpanId = span.spanId;
    }
    if (ownsWorktreeDelegation) this.worktreeDelegatedTurnInProgress = true;
    // A suspicion is about the step counter of the turn that raised it; a new operator message starts a new turn.
    if (!delegatedWorktreeCall) {
      this.suspectedInjection = undefined;
      this.memoryToolObservationPaths.clear();
      this.duplicateReads = new DuplicateReads();
      this.sessionTurnSeq++;
    }
    let result: TurnResult | undefined;
    const cancelledBeforeAdmission = options?.signal?.aborted === true;
    this.pendingTurnMessage = undefined;
    try {
      result = await this.runTurnImpl(taskPrompt, onConfirm, options);
      return result;
    } catch (error) {
      if (error instanceof TurnNotificationError) result = error.result;
      throw error;
    } finally {
      if (result) {
        if (!cancelledBeforeAdmission) this.settlePendingTurn();
        this.safeEndTraceSpan(span, this.traceStatusForExecution(result.execution), {
          "nexus.turn.execution": result.execution,
          "nexus.turn.outcome": result.outcome,
        });
      } else {
        this.safeEndTraceSpan(span, "error", {
          "nexus.turn.execution": "FAILED",
          "nexus.turn.outcome": "NOT_ESTABLISHED",
        });
      }
      this.pendingTurnMessage = undefined;
      // A worker's window caps one turn only; the receipt of that turn has already recorded it.
      if (!delegatedWorktreeCall) this.noteRejectedWindow(undefined);
      this.activeTraceSpanId = previousParent;
      if (!delegatedWorktreeCall) this.duplicateReads = undefined;
      if (ownsWorktreeDelegation) this.worktreeDelegatedTurnInProgress = false;
    }
  }

  private async runTurnImpl(taskPrompt: string | any[], onConfirm?: ConfirmHandler, options?: { signal?: AbortSignal; resume?: boolean; tddRed?: boolean; step?: boolean }): Promise<TurnResult> {
    this.resetMemoryShedding();
    return runTurnImpl.call(this, taskPrompt, onConfirm, options);
  }

  public async runRuleChecks(verifierPass?: { command: string; outputSha256: string }): Promise<RuleCheckOutcome> {
    return runCandidateRuleChecks({
      config: this.config,
      baseline: this.ruleBaseline,
      touched: () => this.scopedRules.candidateTargets(),
      approve: (command, origin, binding) => this.approveRuleCommand(command, origin, binding),
      identity: () => this.verifierState()?.inputs,
      onStart: (command) => this.activity("verifying", { tool: command }),
      execute: (command, timeoutSecs) => this.bridge.executeTool("run_command", { command, timeout_secs: timeoutSecs, capture_streams: true }),
      onResult: (command, passed) => { this.turnVerifierRuns.push({ command, phase: "completion", passed }); },
    }, verifierPass);
  }

  /** A command a Markdown rule asks for meets the same command rules as one the model asks for, then the verifier's approval. */
  private async approveRuleCommand(command: string, origin: string, binding: string): Promise<boolean | { readonly refused: string }> {
    const gate = commandGate(this.bridge.getSecurityManager().getEffectivePolicy(), this.commandRules, command);
    if (gate.decision === "forbidden") return { refused: gate.message };
    const mustAsk = gate.decision === "prompt";
    return ensureVerifierApprovedImpl.call(this, command, undefined, mustAsk ? `${origin}; ${gate.message}` : origin, binding, true, mustAsk);
  }

  /**
   * Whether the operator-configured verifier must pass before this agent can complete. Team research, architecture,
   * and review roles produce non-mutating reports, so a workspace verifier cannot establish those reports. Mutating
   * work units have no parent turn to verify them; their configured verifier remains a completion gate.
   */
  private configuredVerifierGatesCompletion(): boolean {
    // Read-only roles (researcher, reviewer, the read-only specialists) cannot write or run a verifier; the architect
    // plans without writing. A role that can write (implementer, tester, failure_debugger) is never exempt.
    const nonMutatingTeamRole = this.role === "architect" || (isReadOnlyRole(this.role) && this.isReadOnly());
    return !this.runningAsSubagent && !nonMutatingTeamRole && Boolean(this.config.authoritativeVerifierCommand?.trim());
  }

  /** Whether a plain-text ending would leave this turn's own edits unjudged although task_completed could run a verifier. */
  private finalTextLeavesEditsUnchecked(): boolean {
    return Boolean(this.config.continuation?.maxCompletionNudges) &&
      this.hasPendingModifications && this.turnMutations > 0 &&
      !this.runningAsSubagent && !this.isReadOnly() &&
      !this.config.dryRun && !this.config.diagnosticRun && !this.config.operationVerificationOwned &&
      !(this.objective && blockedRequirements(this.objective).length) &&
      Boolean(this.config.authoritativeVerifierCommand?.trim() || discoverVerifier(this.config.workspace));
  }

  /** Whether workspace content differs from how this turn found it (D-04); "unknown" when either state is unknown. */
  private turnWorkspaceChanged(): TurnEvidence["workspaceChanged"] {
    // A file-write tool that succeeded is a change whatever the identity could see (a gitignored target).
    if (this.turnFileWrites > 0) return "yes";
    if (!this.turnStartState || this.turnStartState === "unknown") return "unknown";
    const now = this.workspaceStateIdentity();
    if (now === "unknown") return "unknown";
    return now === this.turnStartState ? "no" : "yes";
  }

  /** Single place where a turn's execution/outcome dimensions are derived from evidence held by the agent. */
  private buildTurnResult(input: {
    /** A compaction the next action depended on could not be committed: the turn stopped (PERSISTENCE_FAILED). */
    persistenceFailure?: string;
    modelStop: ModelStop;
    finalOutputComplete: boolean;
    inferenceFailure: InferenceFailure | null;
    interruption: InterruptionRecord | null;
    limitReached: boolean;
    capacityBlock?: CapacityRecord | null;
    stepsUsed: number;
    providerRecoveries?: ProviderRecoveryRecord[];
    /** Step budget of this turn (the continuation total, or `maxSteps` for a single-segment turn). */
    maxSteps?: number;
    stopReason?: TurnReason;
    stopDetail?: string;
    continuation?: TurnResult["continuation"];
    unhandledError?: string;
  }): TurnResult {
    return buildTurnResultImpl.call(this, input);
  }

  /** Where the objective stands after a turn: what remains, the failed check, and the next concrete action. */
  private objectiveOutcome(turn: TurnResult): Omit<import("./core/objective.js").ObjectiveOutcome, "at"> {
    const ledger = this.objective!;
    const remaining = [...openRequirements(ledger), ...blockedRequirements(ledger)].map((r) => `${r.id} [${r.status}] ${r.text}`);
    const lastFailure = [...ledger.verification].reverse().find((a) => !a.requirementId && (a.status === "FAILED" || a.status === "TIMED_OUT"));
    const failedCheck = turn.verification?.status === "FAILED" || turn.verification?.status === "TIMED_OUT" ? lastFailure?.failedCheck : undefined;
    const done = turn.execution === "COMPLETED" && (turn.outcome === "VERIFIED" || turn.outcome === "NOT_REQUIRED") && remaining.length === 0;
    const blocked = blockedRequirements(ledger).length > 0 || turn.execution === "BLOCKED";
    let nextAction = ledger.nextAction;
    if (!done && !nextAction) {
      if (failedCheck && turn.verification?.command) nextAction = `Fix the failing check (${failedCheck}) and rerun ${turn.verification.command}.`;
      else if (turn.reason === "VERIFIER_NOT_CONVERGING") {
        const why = { stalled: "keeps failing the same way across different attempts", oscillating: "alternates between two sets of failures across attempts", diverging: "fails more tests with each attempt" }[turn.convergence?.state ?? "stalled"];
        nextAction = `The verifier ${why}; decide whether to change the approach, fix the verifier or accept the state.`;
      }
      else if (turn.reason === "TOOL_CALL_LOOP") nextAction = "The model repeated one tool call with an unchanged result; give it new direction (steer or a narrower request) or revise the work.";
      else if (turn.reason === "STAGNATION_DETECTED") nextAction = "Review the repeated action and give the agent new direction (steer or a narrower request).";
      else if (turn.reason === "STEP_BUDGET_EXHAUSTED" || turn.reason === "TIME_BUDGET_EXHAUSTED" || turn.reason === "STEP_PAUSED") nextAction = "Send a follow-up to continue from the saved state, or raise the budget.";
      else if (remaining.length) nextAction = `Continue with ${remaining[0]}.`;
    }
    return {
      status: done ? "completed" : blocked ? "blocked" : "incomplete",
      reason: turn.reason ?? `${turn.execution}/${turn.outcome}`,
      ...(failedCheck ? { failedCheck } : {}),
      remaining,
      ...(nextAction ? { nextAction } : {}),
    };
  }

  private assertWorktreeRunnable(): void {
    if (!this.worktreeManager.isGitRepo()) {
      throw new Error(`Cannot start worktree-isolated task: ${this.config.workspace} is not a valid git repository.`);
    }
    const configuredSandbox = this.config.sandbox === "bwrap" || this.config.sandbox === "docker" || this.config.sandbox === "seatbelt"
      ? this.config.sandbox
      : "auto";
    if (!isSandboxAvailable(configuredSandbox)) {
      throw new Error(`Cannot start worktree-isolated task: no usable shell sandbox is available (${configuredSandbox}).`);
    }
  }

  /** Creates or reuses the `--worktree-branch` worktree and moves the session into it. */
  private establishNamedWorktree(): void {
    if (this.isReadOnly() || this.config.dryRun) {
      throw new Error("Cannot create or reuse a named worktree in read-only or dry-run mode.");
    }
    const named = this.worktreeManager.ensureNamedWorktree(this.config.worktreeBranch!, homeDir());
    if (named.created) this.exitSweep.recordCreated({
      taskId: this.currentTaskId, worktreePath: named.path, branch: named.branch, repository: this.worktreeManager.getGitRoot(),
    });
    // The binding belongs to this durable task; the worktree itself is addressed by its branch.
    this.activeWorktree = { taskId: this.currentTaskId, worktreePath: named.path, branch: named.branch, kind: "named" };
    this.originalWorkspace = this.config.workspace;
    // Already standing in it (`--resume` launched inside the saved worktree): switching to the same directory would reset
    // the conversation and objective that were just restored.
    const standingInIt = (() => {
      try { return fs.realpathSync(this.config.workspace) === fs.realpathSync(named.path); } catch { return false; }
    })();
    if (!standingInIt) this.switchWorktreeWorkspace(named.path);
    else this.rebuildBridgeForIsolation();
    console.log(pc.cyan(`🌲 ${named.created ? "Created" : "Reusing"} named git worktree: ${named.branch} at ${named.path}`));
  }

  /**
   * For a frontend that snapshots the workspace before a turn: moves the session into the `--worktree-branch` worktree
   * first, so that snapshot (and a later `/undo`) is of the worktree the turn edits, not the launch checkout. Does
   * nothing once the session is in it, without the flag, or where `run` would refuse anyway (read-only, dry run).
   */
  public enterNamedWorktreeBeforeTurn(): void {
    if (!this.config.worktree || !this.config.worktreeBranch || this.activeWorktree || this.isReadOnly() || this.config.dryRun) return;
    this.assertWorktreeRunnable();
    this.establishNamedWorktree();
  }

  /**
   * A named binding (restored by `--resume` or kept between turns) must still be the registered linked worktree on its
   * recorded branch, whatever flags this launch has: another terminal can switch its branch or replace it while stopped.
   */
  private assertNamedBindingCurrent(): void {
    const retained = this.activeWorktree;
    if (retained?.kind !== "named") return;
    if (!this.worktreeManager.isRetainedNamedWorktree(retained.worktreePath, retained.branch)) {
      throw new Error(`Cannot continue: ${retained.worktreePath} is no longer the registered linked worktree for ${retained.branch} (its branch may have been switched); restore it or start a new session.`);
    }
  }

  async run(taskPrompt: string | any[], onConfirm?: ConfirmHandler, options?: { signal?: AbortSignal; resume?: boolean; step?: boolean }): Promise<TurnResult> {
    if (!this.config.worktree) this.assertNamedBindingCurrent();
    this.ui.banner();
    console.log(`🎯 Task: ${safeTerminal(typeof taskPrompt === "string" ? taskPrompt : "[Multi-modal task input]")}\n`);
    console.log(`📁 Workspace: ${this.config.workspace}`);
    console.log(`🐚 Shell: ${this.config.shell}`);
    console.log(`🤖 Model: ${this.config.model} (${this.config.endpoint})\n`);

    this.verifiedWorktreeCompletion = false;
    this.activeValidationReceipt = undefined;
    let continuingNamedWorktree = false;
    if (this.config.worktree) {
      // A task worktree must be merged or discarded before another task starts. A named worktree is kept by design,
      // so later runs and REPL/TUI turns continue inside it; only a request for a different named worktree is refused.
      const retained = this.activeWorktree;
      continuingNamedWorktree = retained?.kind === "named";
      if (retained && retained.kind !== "named") {
        throw new Error(`Cannot start a new task: unresolved worktree ${retained.taskId}; merge or discard it first.`);
      }
      if (retained && this.config.worktreeBranch && this.config.worktreeBranch !== retained.branch) {
        throw new Error(`Cannot start a new task: this session runs in the named worktree ${retained.branch} at ${retained.worktreePath}; start a new session for ${this.config.worktreeBranch}.`);
      }
      this.assertWorktreeRunnable();
      if (retained) {
        // Still the worktree it was: another terminal can switch its branch or replace it between turns, so the same
        // validation as the durable binding (Git lists it on the recorded branch, pointer, registry) runs again.
        this.assertNamedBindingCurrent();
        console.log(pc.cyan(`🌲 Continuing in named git worktree: ${retained.branch} at ${retained.worktreePath}`));
      } else if (this.config.worktreeBranch) {
        this.establishNamedWorktree();
      } else {
        // Bind the worktree to the durable task identity. Recovery validates this relationship
        // before trusting or redacting persisted worktree paths.
        const wt = this.worktreeManager.createWorktree(this.currentTaskId);
        this.exitSweep.recordCreated({ taskId: wt.taskId, worktreePath: wt.worktreePath, branch: wt.branch, repository: this.worktreeManager.getGitRoot() });
        this.activeWorktree = { taskId: wt.taskId, worktreePath: wt.worktreePath, branch: wt.branch, kind: "task", ...readWorktreeDestination(wt) };
        this.originalWorkspace = this.config.workspace;
        this.switchWorktreeWorkspace(wt.worktreePath);
        console.log(pc.cyan(`🌲 Spun up speculative git worktree: ${wt.branch} at ${wt.worktreePath}`));
      }
    }

    if (this.flightRecorder && !this.flightRecorder.isSessionActive()) {
      this.flightRecorder.startSession({
        model: this.config.model,
        endpoint: this.config.endpoint,
        taskPrompt: typeof taskPrompt === "string" ? taskPrompt : "[Multi-modal task input]",
      });
    }

    // Continuing in a retained named worktree is a follow-up, not a new task: keep the transcript, objective and findings.
    if (!options?.resume && !continuingNamedWorktree) {
      this.resetConversation();
    }
    // A prior clean run may have discarded its worktree. Replace any old binding before partial progress writes
    // load and update the durable record; those writes intentionally preserve fields they do not own.
    if (this.config.worktree && this.durable) this.checkpointDurableState("worktree bound before turn");
    this.worktreeRunTurnAuthorized = true;
    let turnResult: TurnResult | undefined;
    try {
      if (this.config.tdd) {
        this.config.tdd = false;
        try {
          if (typeof taskPrompt !== "string") throw new Error("TDD mode does not accept multimodal task input.");
          const tdd = await this.synthesizer.runAutonomousTdd(this, taskPrompt);
          // The TDD workflow is several turns; report the last turn, downgraded if the workflow itself did not succeed.
          const last = this.lastTurnResult;
          if (last && !tdd.success && last.execution === "COMPLETED" && (last.outcome === "VERIFIED" || last.outcome === "NOT_REQUIRED")) {
            turnResult = deepFreezeTurn(assertTurnResultInvariants({
              ...last, outcome: "NOT_ESTABLISHED", reason: "VERIFIER_FAILED", detail: `TDD workflow: ${tdd.summary}`, verification: last.verification,
            }));
          } else {
            turnResult = last;
          }
        } finally {
          this.config.tdd = true;
        }
      } else {
        turnResult = await this.runTurn(taskPrompt, onConfirm, options);
      }
    } catch (error) {
      if (error instanceof TurnNotificationError) {
        // A phase result cannot stand in for the unfinished TDD workflow.
        if (this.config.tdd) throw new Error("TDD phase notification failed: " + error.message, { cause: error });
        turnResult = error.result;
      }
      throw error;
    } finally {
      this.worktreeRunTurnAuthorized = false;
      if (this.activeWorktree?.kind === "named") {
        console.log(pc.cyan(`🌲 Named worktree ${this.activeWorktree.branch} kept at ${this.activeWorktree.worktreePath}. Merge it with \`nexus worktree merge\` from inside it, or remove it with \`nexus worktree remove\`.`));
      } else if (!turnResult && this.activeWorktree && this.config.worktree) {
        console.warn(pc.yellow(`⚠️ Worktree retained because the turn did not reach a durable result: ${this.activeWorktree.worktreePath}`));
      } else if (this.activeWorktree && this.config.worktree) {
        const hasChanges = this.worktreeManager.hasChanges(this.activeWorktree.taskId);
        if (hasChanges) {
          if (
            this.activeValidationReceipt &&
            !this.worktreeManager.rootHasChanges() &&
            !this.worktreeManager.hasIgnoredChanges(this.activeWorktree.taskId)
          ) {
            console.log(pc.cyan(`🌲 Merging verified changes from worktree ${this.activeWorktree.branch}...`));
            const result = this.mergeActiveWorktree(
              `nexus: apply verified changes from ${this.activeWorktree.taskId}`,
              this.activeValidationReceipt
            );
            if (!result.success) {
              console.log(pc.yellow(`⚠️ Worktree merge did not complete cleanly: ${result.error || "unknown error"}`));
            }
          } else {
            console.log(pc.yellow(`⚠️ Speculative changes are unverified or the root workspace is dirty; retaining worktree at ${this.activeWorktree.worktreePath}`));
          }
        } else {
          const discarded = this.discardActiveWorktree();
          if (!discarded.success) {
            console.warn(pc.yellow(`⚠️ Clean worktree retained because discard could not be durably recorded: ${discarded.error || "unknown error"}`));
          }
        }
      }
    }
    if (!turnResult) throw new Error("Turn ended without a result");
    return turnResult;
  }

  private formatSubagentInitialPrompt(prompt: string): string {
    return this.isolatedReviewer
      ? prompt
      : `[Subagent Objective]: ${prompt}\n\nPlease inspect, execute tools as needed, and produce a concise, comprehensive report answering the objective. Call task_completed when done.`;
  }

  /**
   * In-turn delegation for the spawn_subagent tool: a non-durable helper loop whose result is part of the parent's turn
   * (the parent is the durable unit). It has no step allowance: it runs while it progresses (core/execution_tracking.ts)
   * and stops on its report, on the same repetition and stagnation rules as a turn, or when the parent's turn is
   * cancelled. Completed only when the subagent called task_completed or delivered a final report; inference failure,
   * stagnation and cancellation are reported as not completed. Durable autonomous work (/team, nexus operation) does
   * not use this path: it runs as scheduled work units.
   */
  public async runSubagent(prompt: string, onConfirm?: ConfirmHandler, signal?: AbortSignal): Promise<SubagentResult> {
    this.childRunEnded = false;
    try {
      const result = await this.runSubagentLoop(prompt, onConfirm, signal);
      const undelivered = this.childSteers.splice(0);
      if (result.completed || !undelivered.length) return result;
      const guidance = undelivered.map((item) => `[${item.id}] ${item.text}`).join("; ");
      return { ...result, reason: `${result.reason ?? "the subagent stopped"}; operator guidance not delivered to the subagent: ${guidance}` };
    } finally {
      this.childRunEnded = true;
    }
  }

  private async runSubagentLoop(prompt: string, onConfirm?: ConfirmHandler, signal?: AbortSignal): Promise<SubagentResult> {
    if (this.config.worktree && !this.activeWorktree && !this.inheritedWorktreeScope) {
      throw new Error("Cannot run a worktree-enabled subagent without an established worktree authority.");
    }
    if (this.inheritedWorktreeScope && path.resolve(this.config.workspace) !== path.resolve(this.inheritedWorktreeScope.workspace)) {
      throw new Error("Subagent workspace no longer matches its inherited worktree authority.");
    }
    this.runningAsSubagent = true;
    this.subagentObjective = prompt;
    // A subagent is used for one run: its commands are tied to the parent turn's cancellation for its lifetime.
    this.bridge.setTurnSignal(signal);
    this.resetConversation();
    this.messages.push({
      role: "user",
      content: this.formatSubagentInitialPrompt(prompt),
    });

    const stagnationSteps = this.config.continuation?.stagnationSteps ?? DEFAULT_CONTINUATION.stagnationSteps;
    const maxRecoveries = this.config.continuation?.maxRecoveries ?? DEFAULT_CONTINUATION.maxRecoveries;
    const maxTotalSteps = objectiveStepCeiling(this.config);
    // A subagent consumes the same objective-wide step allowance as its parent. The shared tracking data survives
    // resume; the subagent's local tracker below is only for its own progress/stagnation decisions.
    const budgetLedger = this.sharedObjectiveBudget?.ledger ?? (this.durable ? this.objective : undefined);
    const objectiveTracker = budgetLedger ? trackingOf(budgetLedger) : undefined;
    const tracker = ExecutionTracker.fresh();
    tracker.beginTurn();
    let state = this.workspaceStateIdentity();
    tracker.noteState(state);
    let recoveries = 0;
    let currentStep = 1;
    let finalSummary = "";
    let previousReplyTruncated = false;

    for (;;) {
      if (signal?.aborted) return { completed: false, summary: finalSummary, reason: "cancelled with the parent turn" };
      const steering = this.childSteers.shift();
      if (steering) this.messages.push({ role: "user", content: `[Operator steering ${steering.id}]: ${steering.text}${steering.attachmentContext}` });
      if (this.delegatedBudget && this.delegatedBudget.steps >= this.delegatedBudget.maxInferenceSteps) {
        return { completed: false, summary: finalSummary, reason: `delegated inference budget exhausted (${this.delegatedBudget.steps}/${this.delegatedBudget.maxInferenceSteps})` };
      }
      const consumedTaskSteps = objectiveTracker?.data.cumulativeSteps ?? (currentStep - 1);
      if (consumedTaskSteps >= maxTotalSteps) {
        return { completed: false, summary: finalSummary, reason: `objective step budget exhausted (${consumedTaskSteps}/${maxTotalSteps}); no further subagent inference was submitted` };
      }
      if (tracker.data.stepsWithoutProgress >= stagnationSteps) {
        const loops = tracker.loops().slice(0, 2).map((r) => `${r.action} ×${r.count}`).join("; ");
        return { completed: false, summary: finalSummary, reason: `no progress for ${tracker.data.stepsWithoutProgress} consecutive steps${loops ? ` (repeated: ${loops})` : ""}` };
      }
      const cumulativeStep = tracker.beginStep();
      if (objectiveTracker) {
        objectiveTracker.beginStep();
        if (budgetLedger) budgetLedger.continuation.totalSteps = objectiveTracker.data.cumulativeSteps;
        // The helper runs through this parent agent, so its extra inference steps must be in the durable objective
        // ledger before any request is sent. Do not persist the helper's temporary message array as the parent chat.
        const persisted = this.sharedObjectiveBudget ? this.sharedObjectiveBudget.persist() : this.persistObjectiveBudget();
        if (!persisted) {
          return { completed: false, summary: finalSummary, reason: "PERSISTENCE_FAILED: the shared objective budget could not be saved before delegated inference" };
        }
      }
      let assistantMessage: ChatMessage;
      if (this.delegatedBudget) this.delegatedBudget.steps++;
      const requestId = randomUUID();
      const prefixRevision = this.refreshPromptPrefix();
      // A rules reload can fail here as it can at turn entry: no request is sent without the project's rules.
      if (this.rulesStartupError) throw this.rulesStartupError;
      const { client: activeClient } = this.selectCognitiveClient(currentStep, this.messages);
      activeClient.setPromptSourceRevision?.(prefixRevision, this.config.workspace);
      let dispatchedMessages: ChatMessage[] = [];
      let dispatchedTools: ToolDefinition[] = [];
      try {
        // Subagent inference uses the selected connection's advertised limits too; after the first discovery the depth
        // guard prevents nested workers from repeatedly reading the same catalog.
        await this.refreshCapabilities(activeClient, "subagent step", false, signal);
        await this.admitWithFindings(activeClient, currentStep, requestId, signal);
        await this.measureAdmission(activeClient, currentStep, requestId, signal);
        const policy = this.recoveryPolicy ?? recoveryPolicyFromEnv();
        const lengthGuard = { step: currentStep, cutAfterMs: 0 };
        let admittedMessages = this.admittedSubmissionMessages(this.messages);
        let admittedTools = this.admittedSubmissionTools();
        dispatchedMessages = admittedMessages;
        dispatchedTools = admittedTools;
        const runSubagentRecovery = () => new ProviderRecoveryController(policy, this.recoveryClock, currentStep, {
          everSucceeded: typeof activeClient.hasEverSucceeded === "function" ? activeClient.hasEverSucceeded() : true,
          endpoint: activeClient.endpoint,
        }).run(requestId, {
          submit: (s) => this.submitGenAiRequest(activeClient, s.requestId, async () => {
            const refreshed = await this.refreshAdmittedRequestForRecovery(activeClient, currentStep, s.requestId, signal);
            admittedMessages = refreshed.messages;
            admittedTools = refreshed.tools;
            dispatchedMessages = admittedMessages;
            dispatchedTools = admittedTools;
            return this.submitGuardingLength(
              lengthGuard,
              admittedMessages,
              (request: ChatMessage[]) => {
                dispatchedMessages = request;
                dispatchedTools = admittedTools;
                return activeClient.chatCompletion(request, admittedTools, s.requestId, signal);
              },
              async (amended: ChatMessage[]) => {
                const rechecked = await this.recheckAmendedRecoveryRequest(activeClient, amended, currentStep, s.requestId, signal);
                admittedMessages = this.admittedSubmissionMessages(this.messages);
                admittedTools = this.admittedSubmissionTools();
                return rechecked;
              },
            );
          }),
          probe: (probeSignal, opts) =>
            typeof activeClient.probeAvailability === "function"
              ? activeClient.probeAvailability(probeSignal, { timeoutMs: policy.probeTimeoutMs, ...opts })
              : Promise.resolve({ available: true, condition: "AVAILABLE" as const }),
          classify: (err) => (err instanceof InferenceError && err.kind !== "output_truncated" ? err.toFailure() : null),
          newRequestId: () => randomUUID(),
        }, signal);
        assistantMessage = await (typeof activeClient.withTurnIdempotencyKey === "function"
          ? activeClient.withTurnIdempotencyKey(runSubagentRecovery, undefined, { externalRetryOwner: true })
          : runSubagentRecovery());
      } catch (err: any) {
        if (signal?.aborted) return { completed: false, summary: finalSummary, reason: "cancelled with the parent turn" };
        if (err instanceof InferenceError && err.kind === "output_truncated" && !previousReplyTruncated) {
          previousReplyTruncated = true;
          tracker.intervention(cumulativeStep, "output_truncated", `reply cut off at the output limit: ${err.truncatedCalls.map((c) => c.name).join(", ") || "text"}; nothing ran`);
          this.messages.push(harnessNoteMessage(truncatedReplyNotice(err.truncatedCalls, activeClient.getOutputAllowance?.(), `subagent step ${currentStep}`)));
          tracker.evaluateStep(cumulativeStep, { stateBefore: state, stateAfter: state, verdicts: [] });
          currentStep++;
          continue;
        }
        const what = err instanceof ContextBudgetError ? "context admission refused the request" : "inference failed";
        return { completed: false, summary: finalSummary, reason: `${what}: ${err?.message ?? err}` };
      }

      previousReplyTruncated = false;
      const promptEst = calculateContextBudget(
        dispatchedMessages,
        dispatchedTools,
        this.contextLimit(),
      ).totalActiveTokens;
      const compContent = typeof assistantMessage.content === "string"
        ? assistantMessage.content
        : Array.isArray(assistantMessage.content)
        ? JSON.stringify(assistantMessage.content)
        : "";
      const compEst =
        countTokens(compContent) +
        countTokens(JSON.stringify(assistantMessage.tool_calls || []));
      const reported = activeClient.getProviderId?.() ? activeClient.getLastUsage?.() : undefined;
      this.totalTokens.prompt += reported?.inputTokens ?? promptEst;
      this.totalTokens.completion += reported?.outputTokens ?? compEst;
      this.totalTokens.total = this.totalTokens.prompt + this.totalTokens.completion;
      this.totalTokens.requests++;
      if (reported?.inputTokens !== undefined) this.totalTokens.reportedRequests++;
      else this.totalTokens.estimatedRequests++;
      const nativeTools = activeClient?.supportsNativeTools?.() ?? true;
      const parsed = this.parseNormalizedResponse(assistantMessage, nativeTools);
      this.addToolCallSyntax(parsed.toolCallSyntax);
      this.uniqueCallIds(parsed.toolCalls, tracker);
      this.messages.push({
        role: "assistant",
        content: assistantMessage.content || "",
        ...(parsed.toolCalls.length > 0 ? { tool_calls: parsed.toolCalls } : {}),
      });

      if (parsed.toolCalls.length === 0) {
        const report = parsed.thoughtText || (typeof assistantMessage.content === "string" ? assistantMessage.content : "");
        if (report.trim() && this.childSteers.length > 0 && !signal?.aborted) {
          // Guidance accepted while this report was being written still has to reach the subagent.
          finalSummary = report;
          tracker.evaluateStep(cumulativeStep, { stateBefore: state, stateAfter: state, verdicts: [] });
          currentStep++;
          continue;
        }
        if (report.trim()) return this.subagentResult("FINAL_TEXT", report, currentStep);
        return { completed: false, summary: "", reason: "the subagent stopped without a report" };
      }

      const verdicts: ObservationVerdict[] = [];
      let note: string | undefined;
      let inputState = state;
      for (let callIndex = 0; callIndex < parsed.toolCalls.length; callIndex++) {
        const call = parsed.toolCalls[callIndex];
        const toolName = call.function.name;
        this.observer?.onActivity?.({ phase: "tool", step: currentStep, segment: 1, tool: toolName });
        if (signal?.aborted) {
          this.messages.push({ role: "tool", tool_call_id: call.id, name: toolName, content: "Cancelled by operator before execution. No action was taken." });
          continue;
        }
        const toolBudget = this.sharedToolInvocationBudget;
        if (toolBudget) {
          const admitted = toolBudget.tracker.admitToolInvocations(1, toolBudget.maximum);
          if (admitted !== 1) {
            return {
              completed: false,
              summary: finalSummary,
              reason: `TOOL_INVOCATION_BUDGET_EXHAUSTED: objective tool dispatch budget exhausted (${toolBudget.tracker.data.toolInvocations}/${toolBudget.maximum}); ${toolName} was not executed`,
            };
          }
          if (!toolBudget.persist()) {
            return { completed: false, summary: finalSummary, reason: "PERSISTENCE_FAILED: tool invocation budget could not be saved before delegated tool execution" };
          }
        }
        const { receipt, shouldExit } = await this.dispatchToolCall(call, currentStep, "subagent", onConfirm);
        const question = await this.handleSubagentQuestion(call, parsed.toolCalls.slice(callIndex + 1), receipt, currentStep, finalSummary, signal);
        if (question.kind === "return") return question.result;
        if (question.kind === "answered") {
          currentStep++;
          break;
        }

        const completed = this.subagentTaskCompleted(call, shouldExit, currentStep);
        if (completed && (this.childSteers.length === 0 || signal?.aborted)) return completed;
        if (completed) {
          finalSummary = completed.summary;
          this.messages.push({ role: "tool", tool_call_id: call.id, name: toolName, content: "Not finished yet: new operator guidance arrived. Address it, then call task_completed again." });
          for (const pending of parsed.toolCalls.slice(callIndex + 1)) {
            this.messages.push({ role: "tool", tool_call_id: pending.id, name: pending.function.name, content: "Skipped for new operator guidance. No action was taken." });
          }
          break;
        }

        const verdict = tracker.observe(cumulativeStep, {
          name: toolName,
          args: call.function.arguments,
          success: receipt.success,
          text: receipt.success ? receipt.output ?? "" : `${receipt.error ?? ""}\n${receipt.output ?? ""}`,
          stateBefore: inputState,
        });
        verdicts.push(verdict);
        if (actionKind(toolName) !== "observe_workspace" && actionKind(toolName) !== "bookkeeping") inputState = this.workspaceStateIdentity();
        if (verdict.loop) {
          if (recoveries >= maxRecoveries) {
            return { completed: false, summary: finalSummary, reason: `repeated ${toolName} ${verdict.record.count} times with an unchanged result on an unchanged workspace` };
          }
          recoveries++;
          note = `[Nexus recovery ${recoveries}/${maxRecoveries}] You have called ${toolName} with the same arguments ${verdict.record.count} times on an unchanged workspace and received the same result each time. Use the result you have or change approach; if you cannot proceed, report what you found.`;
        }

        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: toolName,
          content: receipt.success
            ? this.toolResultContent(call, receipt.output, currentStep, Number.POSITIVE_INFINITY)
            : `Error executing ${toolName}: ${receipt.error || "Unknown error"}`,
        });
      }
      if (note) this.messages.push(harnessNoteMessage(note));
      const after = this.workspaceStateIdentity();
      const evaluation = tracker.evaluateStep(cumulativeStep, { stateBefore: state, stateAfter: after, verdicts });
      if (evaluation.stall) return { completed: false, summary: finalSummary, reason: evaluation.stall };
      state = after;

      finalSummary = parsed.thoughtText || finalSummary;
      currentStep++;
    }
  }

  private subagentTaskCompleted(call: ToolCall, shouldExit: boolean, step: number): SubagentResult | undefined {
    if (!shouldExit) return undefined;
    let args: Record<string, unknown> = {};
    try {
      args = typeof call.function.arguments === "string" ? JSON.parse(call.function.arguments) : call.function.arguments;
    } catch {}
    return this.subagentResult("TASK_COMPLETED_TOOL", String(args.summary), step);
  }

  private async handleSubagentQuestion(
    call: ToolCall,
    skipped: readonly ToolCall[],
    receipt: ExecutionReceipt,
    currentStep: number,
    summary: string,
    signal?: AbortSignal,
  ): Promise<{ kind: "none" | "answered" } | { kind: "return"; result: SubagentResult }> {
    if (!this.subagentQuestions.length) return { kind: "none" };
    const question = await this.awaitSubagentQuestion(signal);
    this.messages.push({
      role: "tool",
      tool_call_id: call.id,
      name: call.function.name,
      content: receipt.success
        ? this.toolResultContent(call, receipt.output, currentStep, Number.POSITIVE_INFINITY)
        : `Error executing ${call.function.name}: ${receipt.error || "Unknown error"}`,
    });
    for (const pending of skipped) {
      this.messages.push({ role: "tool", tool_call_id: pending.id, name: pending.function.name, content: "Paused for operator input. No action was taken." });
    }
    if (question.kind === "unavailable") return { kind: "return", result: { completed: false, summary, reason: `needs an operator decision: ${question.question.prompt.slice(0, 200)}`, needsInput: [...this.subagentQuestions] } };
    if (question.kind === "cancelled") return { kind: "return", result: { completed: false, summary, reason: "cancelled with the parent turn", needsInput: [question.question] } };
    // Providers require every tool result before the next user message.
    this.messages.push({ role: "user", content: question.message });
    return { kind: "answered" };
  }

  private async awaitSubagentQuestion(signal?: AbortSignal): Promise<
    | { kind: "answered"; message: string }
    | { kind: "cancelled"; question: NeedsInputQuestion }
    | { kind: "unavailable"; question: NeedsInputQuestion }
  > {
    const question = this.subagentQuestions[0];
    if (!this.childSteeringEnabled || !signal) return { kind: "unavailable", question };
    this.observer?.onSubagentStatus?.("needs_input");
    const answer = await new Promise<OperatorGuidance | null>((resolve) => {
      const finish = (value: OperatorGuidance | null) => {
        signal.removeEventListener("abort", abort);
        this.childInputWaiter = undefined;
        resolve(value);
      };
      const abort = () => finish(null);
      this.childInputWaiter = finish;
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    if (answer === null) return { kind: "cancelled", question };
    this.subagentQuestions.shift();
    // Attached files are context for the answer, never part of the approve/decline choice.
    const choice = answer.text.trim().toLowerCase();
    if ((choice === "approve" || choice === "decline") && question.options.some((option) => option.id === choice))
      this.setOperatorAnswers(new Map([[question.id, choice]]));
    this.observer?.onSubagentStatus?.("running");
    return { kind: "answered", message: `[Operator answer to ${question.id}]: ${answer.text}${answer.attachmentContext}` };
  }

  private getTraceRecorder(): LocalTraceRecorder | undefined {
    if (this.traceDisabled) return undefined;
    const sessionId = this.traceContextSessionId ?? this.currentTaskId;
    if (this.traceRecorder && this.traceSessionId === sessionId) return this.traceRecorder;
    try {
      this.traceRecorder = new LocalTraceRecorder({ sessionId, homeDir: os.homedir() });
      this.traceSessionId = sessionId;
      return this.traceRecorder;
    } catch {
      this.traceDisabled = true;
      return undefined;
    }
  }

  private safeStartTraceSpan(
    name: string,
    attributes: TraceAttributes = {},
    parentSpanId: string | undefined = this.activeTraceSpanId,
  ): SpanHandle | undefined {
    try {
      return this.getTraceRecorder()?.startSpan({ name, attributes, ...(parentSpanId ? { parentSpanId } : {}) });
    } catch {
      return undefined;
    }
  }

  private safeStartGenAiInference(options: { operationName: string; providerName: string; requestModel?: string; attributes?: TraceAttributes }): SpanHandle | undefined {
    try {
      const recorder = this.getTraceRecorder();
      return recorder?.startGenAiInference({ ...options, ...(this.activeTraceSpanId ? { parentSpanId: this.activeTraceSpanId } : {}) });
    } catch {
      return undefined;
    }
  }

  private async submitGenAiRequest<T>(client: LocalLlmClient, requestId: string, submit: () => Promise<T>): Promise<T> {
    const previousRoute = this.activeInferenceRoute;
    const roleEntry = [...this.roleClients.entries()].find(([, roleClient]) => roleClient === client);
    const configuredRoute = roleEntry ? this.config.roleRoutes?.[roleEntry[0]] : undefined;
    // An explicit /model choice changes the client, not the configured route: the evidence names the model that ran.
    const routeModel = client.getModel?.() || configuredRoute?.model;
    this.activeInferenceRoute = configuredRoute && routeModel ? {
      role: roleEntry![0],
      ...(configuredRoute.provider ? { provider: configuredRoute.provider } : {}),
      model: routeModel,
      ...(configuredRoute.revision && routeModel === configuredRoute.model ? { revision: configuredRoute.revision } : {}),
    } : undefined;
    let providerName = "unknown";
    let requestModel = this.config.model;
    try {
      providerName = client.getProviderId?.() || providerName;
      requestModel = client.getModel?.() || requestModel;
    } catch {
      // Provider metadata is optional telemetry and must not interrupt inference.
    }
    const span = this.safeStartGenAiInference({
      operationName: "chat",
      providerName,
      requestModel,
      attributes: { "nexus.inference.request_id": requestId },
    });
    try {
      const response = await submit();
      this.safeEndTraceSpan(span, "ok", promptPrefixTraceAttributes(client.getPromptPrefixMeasurement?.()));
      return response;
    } catch (error) {
      this.safeEndTraceSpan(span, "error");
      throw error;
    } finally {
      this.activeInferenceRoute = previousRoute;
    }
  }

  private inheritTraceContext(parent: AutonomousAgent): void {
    this.traceContextSessionId = parent.traceContextSessionId ?? parent.currentTaskId;
    this.traceRecorder = parent.getTraceRecorder();
    this.traceSessionId = this.traceContextSessionId;
    this.traceDisabled = parent.traceDisabled;
    this.activeTraceSpanId = parent.activeTraceSpanId;
    this.approvalSink = parent.approvalSink;
  }

  private safeEndTraceSpan(span: SpanHandle | undefined, status: TraceStatus, attributes?: TraceAttributes): void {
    try {
      span?.end({ status, ...(attributes ? { attributes } : {}) });
    } catch {
      // Local telemetry is best-effort and must never change task execution.
    }
  }

  private traceStatusForExecution(execution: TurnResult["execution"]): TraceStatus {
    switch (execution) {
      case "COMPLETED": return "ok";
      case "FAILED":
      case "BLOCKED": return "error";
      case "INTERRUPTED":
      case "LIMIT_REACHED": return "unset";
    }
  }

  /** A subagent that stopped is complete only by the turn predicate (`turnSucceeded`), never by having a report. */
  private subagentResult(modelStop: ModelStop, summary: string, stepsUsed: number): SubagentResult {
    const turn = this.buildTurnResult({ modelStop, finalOutputComplete: true, inferenceFailure: null, interruption: null, limitReached: false, stepsUsed });
    if (turnSucceeded(turn)) return { completed: true, summary };
    return { completed: false, summary, reason: summarizeTurn(turn).line };
  }
}

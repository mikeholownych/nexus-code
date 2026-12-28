import type { OperationVerificationCheck, RetainedVerificationCandidate, VerificationWaiver } from "./operation_verification.js";
/**
 * Convergence scheduling: an operation is a set of work units with dependencies, driven toward its objective.
 *
 * A resource becoming unavailable is not the work becoming unavailable. When a resource condition changes the
 * scheduler reroutes to a qualified alternate if one is eligible, otherwise parks the affected unit and continues
 * other eligible work; the operation waits only when no productive work remains, and blocks only when no safe
 * autonomous transition exists, in which case it asks for one concrete decision.
 *
 * The scheduler is pure decision logic over durable state; the OperationRunner owns time, execution and
 * persistence. Provider recovery stays beneath it: the recovery controller decides how one inference step survives
 * a failure; the scheduler decides what to work on next.
 *
 * Lifecycle (the one model for durable autonomous work; `nexus operation` and `/team` both use it):
 *
 *   unit COMPLETE              its turn completed with an established result: turnSucceeded(TurnResult), the same
 *                              predicate as `nexus run` exit 0 (VERIFIED, or NOT_REQUIRED). UNVERIFIED work is not
 *                              complete. A function returning is not completion.
 *   unit PARKED                a qualified resource will be eligible again at a known time; nothing is held.
 *   unit WAITING_ON_DEPENDENCY a dependency is not COMPLETE (a BLOCKED dependency keeps it here: it never runs on
 *                              unfinished inputs). The one exception is a failure_debugger, whose input is the
 *                              failure itself: a dependency BLOCKED on a run whose verifier did not pass (its
 *                              `failedRun`) counts as satisfied for that role only, and only in an isolated operation (`state.git.isolate`): a
 *                              non-isolated operation has no snapshot, so the debugger keeps waiting. A debugger that has COMPLETED
 *                              is not run again if that dependency is later retried and fails a second time; the
 *                              operator adds or retries a debugger unit for the new failure. A debugger works on
 *                              exactly one failed candidate: with two or more failed dependencies it is BLOCKED
 *                              before any checkout is made. Its snapshot is bound to that dependency's failed run
 *                              (`failedRun.at`); a retry after a newer failure discards the old checkout.
 *   unit BLOCKED               no safe autonomous transition: terminal execution failure, unknown execution with
 *                              its replay budget spent, an interrupted tool, or no qualified resource. Carries one
 *                              structured decision; only an applied operator decision moves it on.
 *   operation RUNNING          (active) some unit is runnable or running.
 *   operation WAITING          nothing can run now and some required work is parked on a known time.
 *   operation BLOCKED          nothing can run or wait; required work needs a decision.
 *   operation COMPLETE         every required unit is COMPLETE (advisory units are reported, never awaited).
 *   operation CANCELLED        the operator stopped it; units and their history are preserved.
 *
 * There is no separate FAILED state: a failed unit is BLOCKED on a decision (retry, revise, reassign, stop), and
 * environmental conditions are never failures (they park or reroute).
 *
 * Boundary: an interactive turn (REPL, TUI sidecar, `nexus run`) stays a direct runTurn — one turn, whose
 * TurnResult is the outcome, with provider recovery and context admission inside it. Work that has dependencies,
 * must outlive a resource becoming unavailable, may wait, or must resume after a restart is an operation.
 * spawn_subagent is in-turn delegation: its result is a tool result of the parent's (durable) turn.
 */
import type { AgentRole } from "./roles.js";
import { isSpecialistRole, specialistInputsProblem } from "./specialist_profiles.js";
import { redactForPersistence } from "./persistence_protection.js";
import type { ResourceConditionRecord, ResourceDescriptor, ResourceRegistry, WorkRequirements } from "./resources.js";
import type { InferenceFailure } from "./turn.js";
import { REVISION_MARKER } from "./scheduler.js";
import { CURRENT_OPERATION_SCHEMA_VERSION, REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION, validateOperationPolicy, validateResourceSlots } from "./operation_schema.js";
import type { RemoteExecutionRecord } from "./remote_execution_store.js";
import type { BoundaryRules } from "./boundary_rules.js";
export { ConvergenceScheduler, DecisionRejected, isRequired } from "./scheduler.js";
export {
  CURRENT_OPERATION_SCHEMA_VERSION,
  LEGACY_OPERATION_SCHEMA_VERSION,
  MAX_CONCURRENT_UNITS,
  InvalidOperationStateError,
  UnsupportedOperationSchemaError,
  effectiveConcurrency,
  migrateOperationState,
  validateOperationState,
  validateResourceSlots,
} from "./operation_schema.js";

export type WorkUnitStatus = "RUNNABLE" | "RUNNING" | "PARKED" | "WAITING_ON_DEPENDENCY" | "COMPLETE" | "BLOCKED";
export type OperationStatus = "RUNNING" | "WAITING" | "BLOCKED" | "PAUSED" | "COMPLETE" | "CANCELLED";

/** The task a unit was given before any operator revision (its conversation began with this). */
export function unitBaseTask(prompt: string): string {
  const at = prompt.indexOf(REVISION_MARKER);
  return at < 0 ? prompt : prompt.slice(0, at);
}

/** What applying a decision option does. Every option Nexus offers is one of these; nothing else is accepted. */
export type DecisionAction =
  /**
   * Run the unit again from its history; where execution was unknown this authorizes the replay. `restart` starts it
   * over from its authorized task when its history cannot be recovered (its verification obligation is kept).
   */
  | { kind: "retry"; clearResources?: string[]; restart?: boolean }
  /** Restart the wait bound and keep waiting for the parked resources. */
  | { kind: "keep_waiting" }
  /** Run the unit on this resource, accepting the listed unmet requirements (never the trust boundary). */
  | { kind: "assign"; resourceId: string; overriding: string[] }
  /** Append the operator's note to the unit's task and run it again. */
  | { kind: "revise" }
  /** Replace the unit's task with the operator's note (the only way to shrink a prompt) and run it again. */
  | { kind: "replace_task" }
  /** Merge the operator's note, a JSON object of named strings, into the unit's `inputs` and run it again. */
  | { kind: "set_inputs" }
  /** Remove this unit's context budget and run it again (the resource limit still applies). */
  | { kind: "lift_context_budget" }
  /** Re-evaluate the quality gate and resume only a durably frozen integration; never reruns implementation work. */
  | { kind: "resume_integration" }
  /** Drop an advisory unit (required units cannot be dropped: the objective would be unmet). */
  | { kind: "drop" }
  | { kind: "cancel_operation" }
  | { kind: "accept_no_change" };

export interface DecisionOption {
  id: string;
  label: string;
  action: DecisionAction;
}

export type BlockCause =
  | "EXECUTION_FAILED"
  | "MERGE_CONFLICT"
  | "INTEGRATION_FAILED"
  | "CONTEXT_BUDGET"
  | "EXECUTION_UNKNOWN"
  | "INTERRUPTED"
  | "NO_QUALIFIED_RESOURCE"
  | "RESOURCE_NEEDS_OPERATOR"
  | "WAIT_BOUND"
  | "RUN_BUDGET"
  | "NOT_CONVERGING";

/** The smallest decision that unblocks progress, with the concrete options Nexus can act on. */
export interface EscalationDecision {
  id: string;
  unitId: string;
  cause: BlockCause;
  question: string;
  options: DecisionOption[];
}

export interface AppliedDecision {
  decisionId: string;
  optionId: string;
  label: string;
  action: DecisionAction;
  note?: string;
  at: string;
}

export interface WorkUnit {
  id: string;
  title: string;
  role?: AgentRole;
  prompt: string;
  dependsOn: string[];
  requires: WorkRequirements;
  /** False for advisory work: reported, run when possible, never awaited for completion. */
  required?: boolean;
  /** X-Task-Class routing hint for this unit (used when the resource has none of its own). */
  taskClass?: string;
  /** Operator-declared execution reservation for safe parallel admission. */
  executionResources?: ExecutionResourceRequest;
  status: WorkUnitStatus;
  /** Resource the unit last ran on (its conversation continues from there). */
  assignment?: { resourceId: string; model: string; since: string };
  /** Operator-authorized assignment that replaces requirement matching for this unit. */
  override?: { resourceId: string; overriding: string[]; decisionId: string };
  /** Durable task state holding the unit's conversation, for resumption without live model context. */
  agentTaskId?: string;
  parked?: { since: string; reason: string; resourceIds: string[]; wakeAt?: string };
  blocked?: { since: string; reason: string; decision: EscalationDecision };
  /** A decision applied since the unit last ran, told to the unit when it resumes. */
  pendingDecision?: { label: string; note?: string; restart?: boolean };
  decisions?: AppliedDecision[];
  dropped?: boolean;
  result?: {
    summary: string;
    completedAt: string;
    resourceId: string;
    outcome: string;
    overriding?: string[];
    /** The verifier run behind the outcome, kept so dependent review units see it where nothing was integrated. */
    verification?: UnitVerificationReceipt;
  };
  /**
   * The verifier run behind the unit's latest failure, present only while that failure is its last outcome: a
   * dependent failure_debugger of an isolated operation is given it as evidence while the unit waits on the operator.
   */
  failedRun?: { at: string; reason: string; summary: string; verification: UnitVerificationReceipt };
  reroutes: Array<{ at: string; from: string; to: string; reason: string }>;
  runs: number;
  /** `runs` when the operator last authorized more attempts (the run budget counts from here). */
  runsBase?: number;
  /** Executions started whose inference outcome was never received (process ended mid-run). */
  unknownResumes: number;
  modelsUsed: string[];
  /**
   * Operator cap on this unit's prompt context, in tokens. The resource's advertised capacity still applies; a unit
   * whose start prompt cannot fit this budget is blocked before any inference.
   */
  contextBudget?: number;
  /** Operator-declared paths a reviewed change may touch; a reviewer's evidence package carries it, and a diff outside it is rejected. */
  authorizedScope?: string[];
  /** Declared, testable outcomes used as frozen acceptance context for independent review. */
  acceptanceCriteria?: string[];
  /** Operator-declared assumptions that remain unverified and must be considered by a review unit. */
  unresolvedAssumptions?: string[];
  /** Named inputs the unit's role contract requires (specialists); enforced before the unit starts. */
  inputs?: Record<string, string>;
  /** Hash of the effective inputs last submitted in this unit's conversation; a resume repeats them only on change. */
  renderedInputsHash?: string;
  /** Results the executor refused (for example a specialist output that failed its contract), most recent last. */
  rejectedOutputs?: StoredRejectedOutput[];
  /** Consecutive failures by stable fingerprint. Used for PA-3 stall detection; not turn count. */
  failureStalls?: Record<string, { count: number; lastAt: string; reason: string }>;
  /** What the unit's start prompt was estimated to need, and the budget it was checked against. */
  context?: {
    estimatedPromptTokens: number;
    budgetTokens: number;
    contextLimit: number;
    at: string;
    /** Which bound decided the check. Absent on records written before v1.1. */
    source?: "agent-estimate" | "operator-budget" | "role-ceiling";
  };
}

export type OperationEventType =
  | "RESOURCE_INELIGIBLE"
  | "RESOURCE_ELIGIBLE"
  | "WORK_STARTED"
  | "WORK_COMPLETED"
  | "WORK_REROUTED"
  | "WORK_PARKED"
  | "WORK_RESUMED"
  | "WORK_BLOCKED"
  | "WORK_ADMISSION_DENIED"
  | "CONTINUING_INDEPENDENT_WORK"
  | "OPERATION_WAITING"
  | "OPERATION_RESUMED"
  | "OPERATION_BLOCKED"
  | "OPERATION_COMPLETED"
  | "OPERATION_PAUSED"
  | "OPERATION_BUDGET_CHANGED"
  | "OPERATION_CANCELLED"
  | "DECISION_APPLIED"
  | "CONCURRENCY_LIMIT"
  | "INTEGRATION_QUEUED"
  | "VERIFICATION_STARTED"
  | "VERIFICATION_WAIVED"
  | "INTEGRATION_SKIPPED"
  | "OPERATION_MESSAGE"
  | "OPERATION_MESSAGE_DROPPED"
  | "CHECKPOINT_RESTORED"
  | "WORK_INTEGRATED"
  | "INTEGRATION_REJECTED"
  | "QUALITY_REVIEW_STARTED"
  | "QUALITY_REVIEW_SUBMITTED"
  | "QUALITY_REVIEW_FAILED"
  | "QUALITY_REVIEW_BLOCKED"
  | "WORKTREE_RETAINED";

export interface OperationEvent {
  type: OperationEventType;
  at: string;
  /** What it means, for the operator. */
  message: string;
  unitId?: string;
  resourceId?: string;
  detail?: Record<string, unknown>;
}

export interface OperationPolicy {
  /** How long the operation may wait with nothing runnable before asking for a decision. */
  maxWaitMs?: number;
  /** Executions restarted after their outcome was lost; matches the UNKNOWN inference replay bound. */
  unknownResumeBudget: number;
  /** Runs of one unit before the scheduler stops retrying it. */
  maxRunsPerUnit?: number;
  /** Total work unit starts across all resources and resumes. */
  maxAgentRuns?: number;
  /** Consecutive failures with the same fingerprint before the scheduler treats the unit as stalled (not turn count). */
  maxStallsPerFingerprint?: number;
  /** Floor between WAITING wake-ups. */
  minWaitMs: number;
  /**
   * Units that may run at once. Absent means 1, which is the v1.0.0 behaviour: exactly one unit in flight.
   * Bounded by `MAX_CONCURRENT_UNITS` and by the number of eligible resource slots (see `operation_schema`).
   */
  maxConcurrentUnits?: number;
  /** Operator-declared aggregate reservations for parallel work; these are admission weights, not OS-enforced quotas. */
  executionBudget?: ExecutionResourceRequest;
  /**
   * Optional cap on rolled-up token usage (reported + estimated) and request estimates reserved before provider
   * dispatch. Estimates are not provider-reported usage; the operation also checks actual persisted usage on completion.
   */
  maxTotalTokens?: number;
  /** Explicit operation-level override for each unit's objective-wide tool-dispatch ceiling. */
  maxToolInvocationsPerUnit?: number;
  /** Maximum active wall time across this operation's durable runs, including all concurrently executing units. */
  maxTotalActiveMs?: number;
  /** Maximum provider submissions across all durable units, retries and resumes in this operation. */
  maxInferenceCalls?: number;
}

/** Explicit execution reservation. Missing values are unknown, never inferred from provider or model identity. */
export interface ExecutionResourceRequest {
  /** Requested CPU reservation in millicores (1000 = one core). */
  cpuMilli: number;
  /** Requested memory reservation in bytes. */
  memoryBytes: number;
}

export const DEFAULT_OPERATION_POLICY: OperationPolicy = {
  unknownResumeBudget: 2,
  maxStallsPerFingerprint: 3,
  minWaitMs: 1_000,
};

/** Exact content identity captured before review. The commit identifies content; callers still re-check it before merge. */
export interface FrozenOperationCandidate {
  unitId: string;
  baseRevision: string;
  candidateRevision: string;
  baseTree: string;
  candidateTree: string;
  changedPaths: string[];
  patchSha256: string;
}

/** One unit's worktree/branch in an isolated operation. */
export interface OperationGitUnit {
  branch: string;
  worktree: string;
  /** Integration tip the branch was created from. */
  baseCommit: string;
  /** Integration tip after the unit was merged (absent until it is). */
  integratedCommit?: string;
  /**
   * The unit whose uncommitted candidate this branch was snapshotted from (a failure_debugger on a dependency BLOCKED
   * on a failed verifier run). That candidate is unverified, so this branch is diagnostic and never integrated.
   */
  snapshotOf?: string;
  /** The `failedRun.at` of the dependency run this snapshot was taken from; a newer failure takes a fresh snapshot. */
  snapshotRun?: string;
  /** Durable owner identity for the worktree/unit while it is active or retained. */
  ownerId?: string;
  /** Exact candidate identity saved before the runner queues integration. */
  frozenCandidate?: FrozenOperationCandidate;
  /** Completed executor result saved with the candidate so a restart can integrate without rerunning the unit. */
  pendingIntegration?: {
    summary: string;
    outcome: string;
    verification?: UnitVerificationReceipt;
  };
}

/** Opt-in Git isolation for an operation (`spec.git.isolate`). */
export interface OperationGitState {
  isolate: true;
  /** Persisted invariant: isolated changed candidates cannot infer gate applicability from model-authored criteria/evidence. */
  qualityGateRequired: true;
  repoRoot: string;
  baseRef: string;
  baseCommit: string;
  integrationBranch: string;
  integrationWorktree: string;
  baseDir: string;
  units: Record<string, OperationGitUnit>;
  /** Operator verifiers pinned for the operation: each runs on every merged tree. Only ever added to (PA-2). */
  integrationVerifiers?: string[];
  /** Operator-accepted definitions for the isolated candidate. */
  verificationChecks?: OperationVerificationCheck[];
  /** Explicit owner adoption of a current verifier policy for a legacy operation that had no typed checks. */
  verificationPolicyAdoption?: {
    source: "current-operator-policy";
    adoptedAt: string;
    actor: string;
    reason: string;
    checkIds: string[];
    recoveryDecisions: Array<{ unitId: string; decisionId: string; optionId: string }>;
  };
  acceptedPlanDigest?: string;
  /** The accepted plan has not passed its admission checks yet; nothing may run until it does. */
  admissionPending?: true;
  /** The most recent declared-check failure retained per integrating unit. */
  retainedVerificationCandidates?: RetainedVerificationCandidate[];
  /** Deliberate operator exceptions tied to exact failed candidates. */
  verificationWaivers?: VerificationWaiver[];
}

/** A durable snapshot of a unit's conversation, restorable by the operator. */
export interface ContextCheckpointFile {
  name: "task" | "messages" | "history";
  bytes: number;
  sha256: string;
}

export interface ContextCheckpoint {
  unitId: string;
  name: string;
  at: string;
  taskId: string;
  messages: number;
  bytes: number;
  /** SHA-256 of the task state (also the bundle's name); restore refuses a checkpoint that no longer matches. */
  sha256: string;
  /** The copied task state and journals with their own hashes. */
  files: ContextCheckpointFile[];
}

/** A typed message between units, or from the operator. Advisory context only: never verification evidence. */
export type OperationMessageKind = "request" | "observation" | "artifact" | "verdict";

export interface OperationMessage {
  /** Stable id, monotonic within the operation (`msg-1`, `msg-2`, …). */
  id: string;
  at: string;
  /** Sending unit id, or `operator`. */
  from: string;
  /** Recipient unit id, or `*` for the whole operation. */
  to: string;
  kind: OperationMessageKind;
  /** Bounded, operator-readable text. Control characters are rejected at write time, not stripped. */
  body: string;
  /** Pointers the recipient can read itself. Never content. */
  refs?: Array<{ kind: "file" | "receipt" | "unit" | "checkpoint"; ref: string }>;
  /** Set when the first unit's prompt included this message. */
  deliveredAt?: string;
  /** Every unit that has received this message. `to: "*"` means each unit once, not the first unit only. */
  deliveredTo?: string[];
}

/**
 * One verifier command run on a merged tree at integration (PA-2). Written by the runner from the processes it ran
 * itself; nothing a unit says or writes sets one.
 */
export interface MergedCheck {
  command: string;
  /** Whose verifier this is: unit ids, or `operator` for a verifier pinned for the operation. */
  owners: string[];
  /** ENVIRONMENT: a command, sandbox, or evidence capture could not be completed. */
  status: "PASSED" | "FAILED" | "ENVIRONMENT" | "TIMED_OUT" | "CANCELLED";
  /** The same command on the tree before the merge, run only after a failure to decide whether the merge caused it. */
  baseline?: "PASSED" | "FAILED";
  /** The bounded output capture was incomplete. */
  outputTruncated?: true;
  /** The engine that confined the run; absent when the session has no sandbox configured. */
  sandbox?: "bwrap" | "docker" | "seatbelt";
}

export const MAX_VERIFICATION_OUTPUT_PREVIEW = 2048;

/** Bounded verifier capture bound to an integration worktree and its exact committed candidate. */
export interface MergedCheckRun {
  command: string;
  startedAt: string;
  completedAt: string;
  timeoutMs: number;
  exitCode: number | null;
  outputSha256: string;
  outputTruncated: boolean;
  /** Redacted tail for operator export. The digest covers captured output before this projection. */
  outputPreview?: string;
  outputPreviewOmitted?: true;
}

export interface TypedCheckOutcome {
  id: string;
  definitionSha256: string;
  status: MergedCheck["status"] | "SKIPPED" | "WAIVED";
  waiverId?: string;
  run?: MergedCheckRun;
  detail?: string;
}

export interface IntegrationVerificationIntent {
  attemptId: string;
  commit: string;
  worktree: string;
  materialInputsSha256: string;
  checks: Array<{ id: string; definitionSha256: string; applicable: boolean }>;
}

export interface IntegrationVerificationBinding {
  attemptId?: string;
  /** Bounded physical inputs at verification time. Absent on legacy receipts. */
  materialInputsSha256?: string;
  commit: string;
  worktree: string;
  runs: MergedCheckRun[];
  typedChecks?: TypedCheckOutcome[];
}

/** What was integrated, and the evidence the merge was accepted with. */
export interface IntegrationReceipt {
  unitId: string;
  branch: string;
  commit: string;
  integratedCommit: string;
  mergedAt: string;
  files: string[];
  outcome: string;
  summary: string;
  verification: "PASSED" | "PASSED_POSTHOC" | "PASSED_UNBOUND" | "PASSED_POSTHOC_UNBOUND" | "NOT_RUN" | "ALREADY_INTEGRATED" | "ALREADY_MERGED" | "NO_CHANGES" | "WAIVED";
  /** Content-addressed view of the merged unit's tree; absent when the worktree was already gone. */
  candidate?: { digest: string; scope: "tree" | "commit" };
  /** The unit's executed verifier, copied verbatim from its result; absent when the unit produced none. */
  tests?: UnitVerificationReceipt;
  /** 1-based merge order within the operation, assigned by the runner. */
  sequence?: number;
  /** Durable owner identity for the unit/worktree that produced this integration. */
  ownerId?: string;
  /** Every verifier run on the merged tree before this receipt was written, in the order run (PA-2). */
  mergedChecks?: MergedCheck[];
  /** Present for captured runs. Older receipts are readable without this binding. */
  verificationBinding?: IntegrationVerificationBinding;
}

export type QualityCheckOutcome = "PENDING" | "PASSED" | "FAILED" | "SKIPPED" | "UNAVAILABLE" | "NOT_APPLICABLE" | "TIMED_OUT" | "CANCELLED" | "ERROR" | "UNKNOWN";
export type QualityReviewOutcome = "PENDING" | "SUBMITTED" | "INCOMPLETE" | "LEGACY_UNBOUND" | "UNAVAILABLE" | "FAILED" | "TIMED_OUT" | "CANCELLED" | "MALFORMED" | "ERROR" | "UNKNOWN";
export type QualityDisposition = "UNRESOLVED" | "FIXED" | "ACCEPTED_WITH_RATIONALE" | "REJECTED_WITH_REASON";
export type QualityDeliveryOutcome = "PENDING" | "DELIVERED" | "FAILED";

export interface QualityBaseInstruction {
  path: string;
  sha256: string;
  /** Digest of the secret-redacted text actually shown to reviewers. */
  visibleSha256: string;
}

/** Immutable source identity to which all quality evidence for one candidate is bound. */
export interface QualityChangeBinding {
  changeId: string;
  /** Operation work unit whose candidate commit and diff this quality record reviews. */
  sourceUnitId?: string;
  workspaceId: string;
  /** Sanitized host/namespace/repository identity, without credentials or transport query data. */
  repositoryIdentity?: string;
  /** Frozen task goal and acceptance criteria supplied to each reviewer. */
  taskIntent?: string;
  acceptanceCriteria?: string[];
  /** Exact repository-relative paths included in the frozen candidate diff. */
  changedPaths?: string[];
  /** Hashes of applicable AGENTS.md files read from baseRevision; undefined means legacy/unbound. */
  baseInstructions?: QualityBaseInstruction[];
  baseTree: string;
  headTree: string;
  /** Commit identities are required for a complete reviewer report; absent only on pre-v17 records. */
  baseRevision?: string;
  candidateRevision?: string;
  patchSha256: string;
  acceptanceDigest: string;
  instructionsDigest: string;
  checkConfigDigest: string;
  bindingSha256: string;
}

export interface QualityCheckRun {
  runId: string;
  checkId: string;
  required: boolean;
  applicability: "APPLICABLE" | "NOT_APPLICABLE";
  applicabilityReason?: string;
  command: string;
  workingDirectory: string;
  configurationSha256: string;
  tool: string;
  toolVersion: string;
  startedAt: string;
  completedAt?: string;
  outcome: QualityCheckOutcome;
  exitCode?: number | null;
  outputSha256?: string;
  failureReason?: string;
}

export type QualityReviewerRole = "ai_slop" | "security" | "code";
export type QualityConfidence = "low" | "medium" | "high";
export type QualityReviewEvidenceKind = "diff" | "source" | "test" | "supplied_check";
export interface QualityReviewEvidence {
  path: string;
  lineStart: number;
  lineEnd: number;
  kind: QualityReviewEvidenceKind;
}
export interface QualityReviewFinding {
  id: string;
  title: string;
  severity?: "critical" | "high" | "medium" | "low";
  confidence?: QualityConfidence;
  trigger?: string;
  impact?: string;
  /** Security and Code reports identify their primary changed-code location here. */
  path?: string;
  lineStart?: number;
  lineEnd?: number;
  evidence: QualityReviewEvidence[];
}
export interface QualityReviewTopReason {
  reason: string;
  evidence: QualityReviewEvidence[];
}
export interface QualityReviewNavigation {
  changedSymbols: string[];
  callersInspected: string[];
  calleesInspected: string[];
  constraintsAndTestsInspected: string[];
  untracedAreas: string[];
}
interface QualityReviewReportBase {
  role: QualityReviewerRole;
  promptVersion: string;
  changeId: string;
  baseRevision: string | null;
  candidateRevision: string | null;
  contextDigest: string | null;
  reviewStatus: "COMPLETE" | "INCOMPLETE";
  findings: QualityReviewFinding[];
  limitations: string[];
}
export interface QualityAiSlopReport extends QualityReviewReportBase {
  role: "ai_slop";
  rating: "Low" | "Medium" | "Large" | null;
  slopConcern: boolean | null;
  topReasons: [QualityReviewTopReason, QualityReviewTopReason];
}
export interface QualitySecurityReport extends QualityReviewReportBase {
  role: "security";
  securityConcern: boolean | null;
}
export interface QualityCodeReport extends QualityReviewReportBase {
  role: "code";
  defectFound: boolean | null;
  navigation: QualityReviewNavigation;
}
export type QualityReviewerReport = QualityAiSlopReport | QualitySecurityReport | QualityCodeReport;
export interface LegacyQualityFinding {
  findingId: string;
  summary: string;
  sourceLocation?: string;
  trigger?: string;
  impact?: string;
  severity?: "critical" | "high" | "medium" | "low";
  confidence?: number;
}
export interface LegacyQualityReviewEvidence {
  legacyReportSha256?: string;
  signal?: boolean;
  slopRating?: "Low" | "Medium" | "Large";
  findings: LegacyQualityFinding[];
  /** Structured v17 reports preserved for history after their incomplete context binding is retired. */
  structuredReport?: QualityReviewerReport;
}

export interface QualityReviewRun {
  runId: string;
  role: QualityReviewerRole;
  invocationId: string;
  provider: string;
  model: string;
  promptSha256: string;
  instructionsSha256: string;
  bindingSha256: string;
  startedAt: string;
  completedAt?: string;
  outcome: QualityReviewOutcome;
  report?: QualityReviewerReport;
  reportSha256?: string;
  /** Pre-v17 summaries lack the canonical reviewer output and can never satisfy eligibility. */
  legacy?: LegacyQualityReviewEvidence;
  failureReason?: string;
}

export interface QualityFindingDisposition {
  dispositionId: string;
  reviewRunId: string;
  findingId: string;
  decision: QualityDisposition;
  actor: string;
  reason: string;
  at: string;
  replacementReviewRunId?: string;
}

export interface QualityDeliveryAttempt {
  attemptId: string;
  evidenceKind: "check" | "finding";
  evidenceId: string;
  targetUnitId: string;
  attemptedAt: string;
  outcome: QualityDeliveryOutcome;
  failureReason?: string;
}

/** Per-change quality evidence. Eligibility is derived from this record and is never persisted as a pass flag. */
export interface QualityChangeRecord {
  formatVersion: 1;
  binding: QualityChangeBinding;
  checkRuns: QualityCheckRun[];
  reviewRuns: QualityReviewRun[];
  findingDispositions: QualityFindingDisposition[];
  deliveryAttempts: QualityDeliveryAttempt[];
}

/** Versioned goal state lives in the operation document and shares its driver lock. */
export interface DurableGoalPayload {
  version: 1;
  journal: import("../goal_reducer.js").GoalRecord;
  progress: import("./goal_progress.js").GoalProgressState | null;
}

export interface DurableOperationState {
  /** Operation document version; see `operation_schema.ts`. Independent of the task-store envelope version. */
  schemaVersion: typeof CURRENT_OPERATION_SCHEMA_VERSION | typeof REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION;
  /** Present only on operations that use the fenced remote execution journal. */
  nxeRemoteExecutions?: RemoteExecutionRecord[];
  id: string;
  objective: string;
  goalPayload?: DurableGoalPayload;
  status: OperationStatus;
  createdAt: string;
  updatedAt: string;
  units: WorkUnit[];
  resources: ResourceDescriptor[];
  /** Whether model metadata discovery was explicitly enabled for this operation. Absent in older records. */
  discoverCatalog?: boolean;
  conditions: ResourceConditionRecord[];
  wait?: { since: string; wakeAt: string; reason: string; parkedUnits: string[] };
  blocked?: { since: string; decisions: EscalationDecision[] };
  events: OperationEvent[];
  policy: OperationPolicy;
  decisions?: AppliedDecision[];
  /** Present only for an isolated operation; absent keeps the original in-place behaviour. */
  git?: OperationGitState;
  /** SI-5: operator-declared boundary rules the review gate checks on each candidate diff (core/boundary_rules.ts). Absent: no boundary check. */
  boundaries?: BoundaryRules;
  /**
   * Non-isolated operations in a Git checkout: HEAD when the operation first ran. A review unit diffs against it, so
   * work a unit committed is still part of the candidate. Isolated operations use `git.baseCommit` instead.
   */
  startCommit?: string;
  /** Accepted unit integrations, oldest first. */
  integrations?: IntegrationReceipt[];
  /** Per-candidate quality records, oldest first; merge eligibility is derived, never stored as a mutable flag. */
  qualityChanges: QualityChangeRecord[];
  /** Operator-created conversation snapshots, oldest first. */
  contextCheckpoints?: ContextCheckpoint[];
  /** Typed inter-unit messages, oldest first; bounded (see `operation_messages.ts`). */
  messages?: OperationMessage[];
  /** Highest message id ever issued. Kept so a pruned id is never reused (events cite message ids). */
  messageSeq?: number;
  /** Host boot identity of the process last driving this operation; a different boot means an earlier process left it active. */
  activeBootId?: string;
  /** PID of the process last driving this operation on activeHost; used to detect same-boot process restarts. */
  activePid?: number;
  /** Hostname of the process last driving this operation. */
  activeHost?: string;
  /** Kernel start time (`/proc/<pid>/stat` field 22) of that process: tells it from a later process given the same pid. Absent in records from builds before PA-3 identity; those read as unknown identity. */
  activeStartTicks?: string;
  /** Active wall time already charged to this operation, checkpointed during each durable save. */
  activeElapsedMs: number;
  /** False for migrated records whose prior active intervals cannot be reconstructed exactly. */
  activeElapsedHistoryComplete: boolean;
  /** Provider requests admitted across all durable units before dispatch. */
  inferenceCalls: number;
  /** Provider requests dispatched without an observed response. */
  inferenceOutcomeUnknowns: number;
  /** Admitted request numbers currently crossing the provider boundary. */
  pendingInferenceCalls: number[];
  /** False on migrated records whose pre-upgrade provider requests cannot be counted exactly. */
  historyKnown: boolean;
  /** Cumulative request-token estimate reserved before provider dispatch; not provider-reported usage. */
  tokenReservations?: number;
  /** Timestamp of the current driver interval; retained so a crash is conservatively charged on resume. */
  activeSinceMs?: number;
  /** Operator-visible reason the operation was paused (stale recovery, explicit pause, etc.). */
  pauseReason?: string;
  /**
   * Present when a detached job drives the operation (BG-1): no operator was at a front end, so no call was approved
   * by a person. Set when the operation is created and never removed. Absent on every attended operation.
   */
  origin?: OperationOrigin;
}

export interface OperationOrigin {
  kind: "job";
  jobId: string;
  scheduleId?: string;
  unattended: true;
}

/** An option before it is numbered into a decision. */
export interface OptionSpec {
  label: string;
  action: DecisionAction;
}

/** A unit result the executor refused, kept verbatim (bounded) so the operator can see what the model said. */
export interface RejectedOutput {
  raw: string;
  reason: string;
}

/** A rejected output as the unit stores it. */
export interface StoredRejectedOutput extends RejectedOutput {
  at: string;
  truncated?: boolean;
}

/** Bounded verifier facts carried between operation roles; candidate identity prevents cross-tree evidence reuse. */
export interface UnitVerificationReceipt {
  command: string;
  status: string;
  hasExecutedTests: boolean;
  definitionBound?: false;
  candidateId?: string;
  isDeliverableBound?: boolean;
  filtered?: boolean;
  frozenCandidateRelationship?: "bound" | "stale_mismatch" | "not_established";
}

/** The longest rejected output kept on a unit; the rest is cut and the record says so. */
export const MAX_REJECTED_OUTPUT_CHARS = 65_536;
/** How many rejected outputs a unit keeps (the most recent). */
export const MAX_REJECTED_OUTPUTS = 5;

export interface BlockSpec {
  cause: BlockCause;
  reason: string;
  question: string;
  options: OptionSpec[];
  /** Also offer assigning the unit to each other resource it may use (the scheduler knows which). */
  offerReassign?: boolean;
}

export type UnitRunResult =
  | {
      kind: "completed";
      summary: string;
      outcome: string;
      /** The verifier that produced the unit's outcome, for the integration check on the merged tree. */
      verification?: UnitVerificationReceipt;
    }
  /** The resource could not take the work and nothing executed (or the condition is recorded at resource scope). */
  | { kind: "resource_unavailable"; failure: InferenceFailure; condition: ResourceConditionRecord }
  /** Inference may have executed and its bounded replays are spent: never resubmitted elsewhere automatically. */
  | { kind: "execution_unknown"; failure: InferenceFailure }
  /** The operation-wide inference gate refused before provider dispatch; no external effect occurred. */
  | { kind: "admission_denied"; reason: string; failure: "budget_exhausted" | "token_budget_exhausted" | "history_unknown" | "persistence_failed" }
  | ({ kind: "failed" } & BlockSpec & {
      rejectedOutput?: RejectedOutput;
      /** The attempt ran a verifier that did not pass: kept on the unit for a dependent failure_debugger. */
      failedRun?: { summary: string; verification: { command: string; status: string; hasExecutedTests: boolean; definitionBound?: false } };
    })
  | { kind: "cancelled" };

export type Decision =
  | { kind: "run"; assignments: Assignment[] }
  | { kind: "wait"; wakeAt: number; reason: string; parked: string[] }
  | { kind: "complete" }
  | { kind: "blocked"; decisions: EscalationDecision[] };

/** One unit, the resource it may run on now, and why it moved off its previous resource. */
export interface Assignment {
  unit: WorkUnit;
  resource: ResourceDescriptor;
  reroutedFrom?: { resourceId: string; reason: string };
}

/** An operator decision Nexus will not apply (stale, not offered, or outside the unit's authority). */
export interface WorkUnitSpec {
  id: string;
  title?: string;
  role?: AgentRole;
  prompt: string;
  dependsOn?: string[];
  requires?: WorkRequirements;
  required?: boolean;
  taskClass?: string;
  /** Required for every unit when maxConcurrentUnits > 1; not observed runtime usage. */
  executionResources?: ExecutionResourceRequest;
  /** Operator cap on this unit's prompt context, in tokens. */
  contextBudget?: number;
  /** Paths (files or directories) a reviewed change may touch; absent declares no scope. */
  authorizedScope?: string[];
  /** Declared, testable outcomes used as frozen acceptance context for independent review. */
  acceptanceCriteria?: string[];
  /** Assumptions the reviewer must treat as unverified when assessing the candidate. */
  unresolvedAssumptions?: string[];
  /** Named inputs for a specialist role's contract (see SPECIALIST_CONTRACTS[role].inputRequirements). */
  inputs?: Record<string, string>;
}

/** Validate bounded operator-authored assumptions carried to an independent reviewer. */
export function unresolvedAssumptionsProblem(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length > 32 || value.some((a) => typeof a !== "string" || a.length > 1000)) {
    return "unresolvedAssumptions must contain at most 32 strings of at most 1000 characters";
  }
  return undefined;
}

/** Bound acceptance context so reviews use explicit outcomes instead of criteria inferred from model-written summaries. */
export function acceptanceCriteriaProblem(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32
      || value.some((criterion) => typeof criterion !== "string" || !criterion.trim() || criterion.length > 2000)) {
    return "acceptanceCriteria must contain 1 to 32 non-empty strings of at most 2000 characters";
  }
  return undefined;
}

/** A unit's declared scope as repository-relative path prefixes ("*" alone matches everything); anything else is refused. */
function normalizeScope(unitId: string, scope: unknown): string[] {
  if (!Array.isArray(scope) || scope.length === 0 || scope.some((p) => typeof p !== "string")) {
    throw new Error(`Work unit '${unitId}': authorizedScope must be a non-empty array of paths`);
  }
  return (scope as string[]).map((raw) => {
    const p = raw.trim().replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "").replace(/\/{2,}/g, "/");
    const why =
      !p || p === "." ? "is empty (use \"*\" for the whole repository)"
      : p === "*" ? ""
      : /^(?:\/|[A-Za-z]:)/.test(p) ? "must be relative to the repository"
      : p.split(/[\\/]/).includes("..") ? "must not contain '..'"
      : /[*?[]/.test(p) ? "must not contain glob characters (a path prefix, or \"*\" alone)"
      : "";
    if (why) throw new Error(`Work unit '${unitId}': authorizedScope entry ${JSON.stringify(raw)} ${why}`);
    return p;
  });
}

export function newOperation(
  id: string,
  objective: string,
  units: WorkUnitSpec[],
  resources: ResourceDescriptor[],
  now: number,
  policy: Partial<OperationPolicy> = {},
  bootId?: string,
): DurableOperationState {
  const ids = new Set<string>();
  for (const u of units) {
    if (!u.id || ids.has(u.id)) throw new Error(`Work unit ids must be unique and non-empty (got '${u.id}')`);
    ids.add(u.id);
  }
  const byId = new Map(units.map((u) => [u.id, u]));
  for (const u of units) {
    if (u.contextBudget !== undefined && (!Number.isInteger(u.contextBudget) || u.contextBudget <= 0)) {
      throw new Error(`Work unit '${u.id}': contextBudget must be a positive integer number of tokens`);
    }
    if (u.authorizedScope !== undefined) normalizeScope(u.id, u.authorizedScope);
    if (u.acceptanceCriteria !== undefined) {
      const problem = acceptanceCriteriaProblem(u.acceptanceCriteria);
      if (problem) throw new Error(`Work unit '${u.id}': ${problem}`);
    }
    if (u.unresolvedAssumptions !== undefined) {
      const problem = unresolvedAssumptionsProblem(u.unresolvedAssumptions);
      if (problem) throw new Error(`Work unit '${u.id}': ${problem}`);
    }
    if (u.inputs !== undefined) {
      const problem = specialistInputsProblem(u.inputs);
      if (problem) throw new Error(`Work unit '${u.id}': ${problem}`);
    }
    for (const d of u.dependsOn ?? []) {
      if (!ids.has(d)) throw new Error(`Work unit '${u.id}' depends on unknown unit '${d}'`);
      if (u.required !== false && byId.get(d)!.required === false) {
        throw new Error(`Required work unit '${u.id}' depends on advisory unit '${d}'; mark '${d}' required or drop the dependency`);
      }
    }
    for (const d of u.requires?.independentOf ?? []) if (!ids.has(d)) throw new Error(`Work unit '${u.id}' is independent of unknown unit '${d}'`);
  }
  if (!units.some((u) => u.required !== false)) throw new Error("An operation needs at least one required work unit");
  assertAcyclic(units);
  const dependenciesOf = (unitId: string, seen = new Set<string>()): Set<string> => {
    const unit = byId.get(unitId);
    if (!unit) return seen;
    for (const dependency of unit.dependsOn ?? []) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      dependenciesOf(dependency, seen);
    }
    return seen;
  };
  for (const unit of units) for (const source of unit.requires?.independentOf ?? []) {
    if (source === unit.id || dependenciesOf(source).has(unit.id)) {
      throw new Error(`Work unit '${unit.id}' cannot be an independentOf source dependency of '${source}' because that creates a scheduling cycle`);
    }
  }
  validateOperationPolicy(policy);
  validateResourceSlots(resources);
  const at = new Date(now).toISOString();
  return {
    schemaVersion: CURRENT_OPERATION_SCHEMA_VERSION,
    id,
    objective,
    status: "RUNNING",
    createdAt: at,
    updatedAt: at,
    ...(bootId ? { activeBootId: bootId } : {}),
    activeElapsedMs: 0,
    activeElapsedHistoryComplete: true,
    inferenceCalls: 0,
    inferenceOutcomeUnknowns: 0,
    pendingInferenceCalls: [],
    historyKnown: true,
    tokenReservations: 0,
    units: units.map((u) => ({
      id: u.id,
      title: u.title ?? u.id,
      ...(u.role ? { role: u.role } : {}),
      prompt: u.prompt,
      dependsOn: u.dependsOn ?? [],
      requires: u.requires ?? {},
      ...(u.required === false ? { required: false } : {}),
      ...(u.taskClass ? { taskClass: u.taskClass } : {}),
      ...(u.executionResources ? { executionResources: { ...u.executionResources } } : {}),
      ...(u.contextBudget !== undefined ? { contextBudget: u.contextBudget } : {}),
      ...(u.authorizedScope ? { authorizedScope: normalizeScope(u.id, u.authorizedScope) } : {}),
      ...(u.acceptanceCriteria ? { acceptanceCriteria: redactForPersistence([...u.acceptanceCriteria]) } : {}),
      ...(u.unresolvedAssumptions ? { unresolvedAssumptions: redactForPersistence([...u.unresolvedAssumptions]) } : {}),
      // A specialist unit always records its inputs (possibly none): a unit with no `inputs` field predates input
      // enforcement and is grandfathered by the executor.
      ...(u.inputs !== undefined || isSpecialistRole(u.role) ? { inputs: redactForPersistence({ ...(u.inputs ?? {}) }) } : {}),
      status: "WAITING_ON_DEPENDENCY",
      reroutes: [],
      runs: 0,
      unknownResumes: 0,
      modelsUsed: [],
    })),
    resources: resources.map((r) => ({ ...r })),
    conditions: [],
    events: [],
    qualityChanges: [],
    policy: { ...DEFAULT_OPERATION_POLICY, ...policy },
  };
}

function assertAcyclic(units: WorkUnitSpec[]): void {
  const deps = new Map(units.map((u) => [u.id, u.dependsOn ?? []]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string, path: string[]): void => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new Error(`Work unit dependency cycle: ${[...path, id].join(" -> ")}`);
    state.set(id, 1);
    for (const d of deps.get(id) ?? []) visit(d, [...path, id]);
    state.set(id, 2);
  };
  for (const u of units) visit(u.id, []);
}

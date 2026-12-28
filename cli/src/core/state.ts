/**
 * Durable Task State Persistence & Milestone Recovery (WP-07, INC-08, PERS-001..PERS-004)
 *
 * Implements authoritative durable milestone task recovery and interrupted-state detection.
 * Distinguishes durable authoritative state from reconstructible runtime state, stale state
 * requiring revalidation, and ephemeral handles.
 */

import type { WorkingSet } from "./working_set.js";
import type { ProviderRecoveryRecord, TurnResult } from "./turn.js";
import type { DurableOperationState } from "./operation.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import { ChatMessage } from "../types.js";
import {
  CandidateIdentity,
  ValidationReceipt,
  CandidateTracker,
} from "./candidate.js";
import { AuthorityAdmissionEngine } from "./authority.js";
import { WorktreeManager } from "../worktree.js";
import { isManagedWorktreePath, isNamedWorktreePath, redactForPersistence, redactTaskStateForPersistence } from "./persistence_protection.js";
import type { ObjectiveLedger } from "./objective.js";
import { reconcileValidationStaleness } from "./task_contract.js";
import { reconcileContextFreshness } from "./context_discovery.js";
import { WorkspacePath } from "./workspace_path.js";
import { writeFileDurably, writePrivateFile, appendLinesDurably, readArchiveLines, type ArchiveRead, ensurePrivateDir, fsyncDirectoryDurably } from "./durable_file.js";
import { protectArchivedMessages } from "./persistence_protection.js";
import { updateTaskMessages, readTaskMessages, TaskMessageLogError, type TaskMessageCursor } from "./task_message_log.js";
import { withStateStoreGuard } from "./state_store_guard.js";
import { argsFingerprint } from "./operation_identity.js";
import type { VerificationConfigAttempt } from "../security.js";
import type { CommandRuleDecision } from "./command_rules.js";
import type { ContextInventorySnapshot, InferenceContextManifest } from "./context_inventory.js";

import { CURRENT_STATE_SCHEMA_VERSION, WORKTREE_BINDING_VERSION, durableLoopStateProblem, normalizeWorktreeBinding, type DurableLoopState } from "./state_schema.js";
export { CURRENT_STATE_SCHEMA_VERSION, WORKTREE_BINDING_VERSION } from "./state_schema.js";

interface StoredTaskRecord {
  filePath: string;
  content: Buffer;
  parsed: Record<string, any>;
  version: number;
}

export type TaskLifecycleStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "interrupted";

const TASK_LIFECYCLE_STATUSES = new Set<TaskLifecycleStatus>([
  "pending",
  "in_progress",
  "completed",
  "failed",
  "interrupted",
]);
const PLAN_PHASE_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);

export type OperationLifecycleStatus =
  | "not_started"
  | "in_flight"
  | "completed"
  | "failed"
  | "outcome_unknown"
  | "interrupted";

export interface DurablePlanPhase {
  name: string;
  status: "pending" | "in_progress" | "completed" | "failed" | string;
  detail?: string;
}

export interface DurableMilestoneRecord {
  milestoneId: string;
  name: string;
  reachedAt: string;
  phaseIndex?: number;
  evidenceSummary?: string;
  candidateId?: string;
}

export interface InFlightOperationRecord {
  invocationId: string;
  /** Nexus-assigned key for matching the end to the start: the provider's invocationId may be redacted on disk. */
  seq?: number;
  toolName: string;
  targetResources?: string[];
  argsSummary?: string;
  /** sha256 of tool name and canonical arguments; absent in records written before reissue detection existed. */
  argsHash?: string;
  startedAt: string;
  completedAt?: string;
  status: OperationLifecycleStatus;
  /** The operation may have taken effect, but the executor did not provide a trustworthy result. */
  outcomeUnknown?: boolean;
  error?: string;
}

export interface NoEffectReconciliationRecord {
  invocationId: string;
  seq: number;
  toolName: string;
  argsHash?: string;
  reason: string;
  reconciledAt: string;
}

export type OperationDecisionType = "no_effect" | "retry_authorized" | "continue" | "abandon";

/** Append-only record of an operator decision that reconciled or authorized an unresolved operation. */
export interface OperationDecisionHistoryRecord {
  decisionId: string;
  type: OperationDecisionType;
  actor: string;
  reason: string;
  invocationId: string;
  seq: number;
  toolName: string;
  argsHash?: string;
  retryOfInvocationId?: string;
  decidedAt: string;
}

export function isUnresolvedOperation(operation: InFlightOperationRecord | null | undefined): operation is InFlightOperationRecord {
  return Boolean(operation && (
    operation.status === "in_flight"
    || operation.status === "outcome_unknown"
    || operation.status === "interrupted"
    || operation.outcomeUnknown === true
  ));
}

function operationHistoryKey(operation: InFlightOperationRecord): string {
  return `${operation.invocationId}:${operation.seq ?? ""}`;
}

function appendOperationHistory(state: DurableTaskState, operation: InFlightOperationRecord): void {
  const history = state.operationHistory ?? [];
  const key = operationHistoryKey(operation);
  if (history.some((entry) => operationHistoryKey(entry) === key)) return;
  state.operationHistory = [...history, { ...operation, ...(operation.targetResources ? { targetResources: [...operation.targetResources] } : {}) }];
}

function appendDecisionHistory(state: DurableTaskState, decision: OperationDecisionHistoryRecord): void {
  state.decisionHistory = [...(state.decisionHistory ?? []), decision];
}

function recordNoEffectToolResult(messages: ChatMessage[], operation: InFlightOperationRecord, reason: string): boolean {
  if (!operation.argsHash) return false;
  let matchedCall: { id: string; name: string } | undefined;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.tool_calls ?? []) {
      const name = call?.function?.name;
      if (typeof call?.id !== "string" || !call.id || typeof name !== "string" || name !== operation.toolName) continue;
      const rawArgs = call.function.arguments;
      let args: unknown = rawArgs;
      if (typeof rawArgs === "string") {
        try { args = JSON.parse(rawArgs); }
        catch { args = { raw: rawArgs }; }
      }
      if (argsFingerprint(name, args) === operation.argsHash) matchedCall = { id: call.id, name };
    }
  }
  if (!matchedCall) return false;
  const content = `Operator reconciliation: the operator inspected this call and reports that it had no effect. Nexus did not independently verify that claim. Reason recorded by the operator: ${reason}`;
  const existing = messages.find((message) => message.role === "tool" && message.tool_call_id === matchedCall!.id);
  if (existing && existing.role === "tool") existing.content = content;
  else messages.push({ role: "tool", tool_call_id: matchedCall.id, name: matchedCall.name, content });
  return true;
}

export interface DurableWorktreeBinding {
  taskId: string;
  worktreePath: string;
  branch: string;
  createdAt: string;
  /**
   * "task": the ephemeral `nexus/<taskId>` worktree of `--worktree`. "named": a user-named worktree from
   * `--worktree-branch`, validated against Git's worktree list and the registry. Absent in records written before
   * this field existed; loading migrates those to "task".
   */
  kind?: "task" | "named";
  bindingVersion?: number;
}

export interface DurableCognitiveRouting {
  activeTier?: "planner" | "coder" | string;
  plannerModel?: string;
  coderModel?: string;
  tokenStats?: {
    prompt: number;
    completion: number;
    total: number;
  };
}

export interface CompactionProvenanceRecord {
  recordId: string;
  predecessorIds: string[];
  supersededPlanStateIds: string[];
  summaryContent?: string;
}

export interface DurableTaskState {
  sandbox_mode?: "dangerously_bypassed";
  approvals_bypassed?: boolean;
  schemaVersion: number;
  taskId: string;
  sessionId: string;
  id: string; // Compatibility alias for sessionId / taskId
  title: string;
  workspacePath: string;
  workspace: string; // Compatibility alias for workspacePath
  model?: string;
  /** The inference endpoint the model was chosen on (a resume without --model adopts the model only on the same one). */
  endpoint?: string;
  createdAt: string;
  updatedAt: string;
  status: TaskLifecycleStatus;

  // Retention: pinned sessions are never pruned by GC (REQ-PER-102, DEC-11)
  pinned?: boolean;

  // Authoritative task milestones (PERS-001)
  activePlan: DurablePlanPhase[];
  milestones: DurableMilestoneRecord[];

  // Worktree binding (PERS-004)
  worktreeBinding?: DurableWorktreeBinding | null;

  // Candidate & validation binding (WP-04, PERS-003, PERS-004)
  candidateId?: string | null;
  candidateIdentity?: CandidateIdentity | null;
  validationReceipts: ValidationReceipt[];

  // Authoritative result of the most recent turn (execution / outcome / acceptance dimensions)
  lastTurn?: TurnResult | null;

  // In-flight operation tracking for interrupted-state detection (PERS-002, F-07). Cleared once the operation's
  // result is part of the durable conversation; a record still present at recovery means the result was not saved.
  currentOperation?: InFlightOperationRecord | null;

  /** Most recent operator-confirmed no-effect reconciliation for an unresolved tool operation. */
  lastNoEffectReconciliation?: NoEffectReconciliationRecord | null;
  /** Persisted unresolved operations for interactive resume and replay gating. */
  unresolvedOperations?: InFlightOperationRecord[];
  /** Append-only history of prior operation records kept after reconciliation or an authorized retry. */
  operationHistory?: InFlightOperationRecord[];
  /** Append-only operator decisions for unresolved operations (no-effect, retry, continue, abandon). */
  decisionHistory?: OperationDecisionHistoryRecord[];

  // Workspace changes this task made that no verifier has established yet. Recorded when the change happens and
  // restored on every resume, so a later attempt that changes nothing cannot finish as NOT_REQUIRED.
  unverifiedChangesPending?: boolean;

  // Inference step waiting out a temporary provider failure (no tool or history change happens while waiting)
  providerRecovery?: ProviderRecoveryRecord | null;

  // Convergence-scheduled operation: work units, resource conditions and the wake condition while waiting
  operation?: DurableOperationState;

  // Context & conversation memory
  messages: ChatMessage[];
  /** Content-free, optional context provenance snapshot. Missing legacy values reconstruct as partial/unknown. */
  contextInventory?: ContextInventorySnapshot;
  /** Bounded, content-free records of the exact message/tool arrays sent to inference adapters. */
  inferenceContextManifests?: InferenceContextManifest[];
  durableNotes?: string[];
  compactionProvenance?: CompactionProvenanceRecord | null;

  // Reconstructible cognitive routing stats
  cognitiveRouting?: DurableCognitiveRouting;
  tokenStats?: {
    prompt: number;
    completion: number;
    total: number;
    /** Inference requests counted, and how many totals came from provider usage reports rather than estimates. */
    requests?: number;
    reportedRequests?: number;
    estimatedRequests?: number;
  };

  // The operator's objective, acceptance requirements, steering and verifier attempts (core/objective.ts)
  objective?: ObjectiveLedger | null;

  /** Bounded `/loop` controller state; child work remains in the existing operation records. */
  loop?: DurableLoopState | null;

  /** The bounded recovery index of the session (core/working_set.ts); rebuilt at every save. */
  workingSet?: WorkingSet;

  // Full text of the findings the model recorded from inspected output (core/findings.ts); the durable record in
  // `messages` may show them only condensed or by id.
  findings?: string[];

  // Agent edits (and shell commands that appear to write) to tests, CI and build configuration, with how each was decided
  verificationConfigAttempts?: VerificationConfigAttempt[];

  // Shell commands an operator command rule (CS-9) allowed without a prompt, prompted for, or refused, with the deciding rule
  commandRuleDecisions?: CommandRuleDecision[];

  // How complete `messages` is as a history: context compaction replaces earlier messages with summaries, and the
  // replaced originals are archived beside the task state (see SessionManager.appendArchivedHistory).
  history?: {
    complete: boolean;
    compactions: number;
    archivedMessages: number;
  };

  /** RD-6: set on a session made by forking another: where it came from. Informational; nothing resumes from it. */
  forkedFrom?: { sessionId: string; atMessage: number; at: string; sourceBypass?: true };

  // Pre-change test baseline for independent verifier judgements (REQ-AGT-103)
  changeBaseline?: {
    command: string;
    failed: boolean;
    tests: Record<string, string> | null;
    verifier?: Record<string, string> | null;
    verifierUnbindableReason?: string;
    trustedDeliverables?: string[];
    tddRedVerifier?: Record<string, string>;
    tddRedTests?: Record<string, string>;
    at: string;
  } | null;
}

// -------------------------------------------------------------
// Typed Exceptions (Fail-Closed)
// -------------------------------------------------------------

export class TaskStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskStateError";
  }
}

export class TaskStateNotFoundError extends TaskStateError {
  constructor(taskId: string, filePath: string) {
    super(`Task state not found for task ID '${taskId}' at path: ${filePath}`);
    this.name = "TaskStateNotFoundError";
  }
}

export class TaskStateReadError extends TaskStateError {
  constructor(taskId: string, message: string) {
    super(`Failed to read task state for '${taskId}': ${message}`);
    this.name = "TaskStateReadError";
  }
}

export class TaskStateWriteError extends TaskStateError {
  constructor(taskId: string, message: string) {
    super(`Failed to write task state for '${taskId}': ${message}`);
    this.name = "TaskStateWriteError";
  }
}

export class CorruptStateError extends TaskStateError {
  public readonly quarantinedPath?: string;
  constructor(taskId: string, reason: string, quarantinedPath?: string) {
    super(`Corrupt state for task ID '${taskId}': ${reason}${quarantinedPath ? ` (quarantined to ${quarantinedPath})` : ""}`);
    this.name = "CorruptStateError";
    this.quarantinedPath = quarantinedPath;
  }
}

export class UnsupportedSchemaVersionError extends TaskStateError {
  public readonly version: number;
  public readonly maxSupported: number;
  constructor(version: number, maxSupported: number = CURRENT_STATE_SCHEMA_VERSION, kind: "schema" | "binding" = "schema") {
    super(kind === "binding"
      ? `Worktree binding was created by a newer Nexus (binding version ${version}); upgrade to load this state. (Highest supported binding version is ${maxSupported})`
      : `State was created by a newer Nexus (schema ${version}); upgrade to load this state. (Highest supported version is ${maxSupported})`);
    this.name = "UnsupportedSchemaVersionError";
    this.version = version;
    this.maxSupported = maxSupported;
  }
}

export class TaskIdentityMismatchError extends TaskStateError {
  constructor(expectedTaskId: string, actualTaskId: string) {
    super(`Task identity mismatch: expected '${expectedTaskId}', found '${actualTaskId}'.`);
    this.name = "TaskIdentityMismatchError";
  }
}

export class WorkspaceIdentityMismatchError extends TaskStateError {
  constructor(expectedWorkspace: string, actualWorkspace: string) {
    super(`Workspace identity mismatch: expected '${expectedWorkspace}', found '${actualWorkspace}'.`);
    this.name = "WorkspaceIdentityMismatchError";
  }
}

// -------------------------------------------------------------
// Recovery Contract
// -------------------------------------------------------------

export interface TaskRecoveryOptions {
  expectedWorkspace?: string;
  workspacePaths?: WorkspacePath[];
  candidateTracker?: CandidateTracker;
  worktreeManager?: WorktreeManager;
  authorityEngine?: AuthorityAdmissionEngine;
  currentConfig?: {
    readOnly?: boolean;
    fullAccess?: boolean;
  };
  revalidateCandidate?: boolean;
}

export interface TaskRecoveryResult {
  success: boolean;
  state: DurableTaskState;
  /** Whether the pre-recovery record contained an obligation field; descriptive only, never a trust signal. */
  obligationRecordPresent: boolean;
  interrupted: boolean;
  interruptedOperation?: InFlightOperationRecord;
  worktreeStatus: "consistent" | "missing" | "detached" | "none";
  candidateStatus: "consistent" | "mutated_offline" | "missing_workspace" | "no_candidate";
  invalidatedReceiptCount: number;
  /** A receipt that still applies to the candidate found on disk after reconciliation. */
  activeValidationReceipt?: ValidationReceipt;
  reconstructedStateSummary: {
    milestonesRecovered: number;
    planPhasesRecovered: number;
    messagesRecovered: number;
    ephemeralPidsCleared: boolean;
    authorityResurrected: false;
  };
  diagnostics: string[];
}

/** True only for durable task/session envelope files, excluding indexes and companion review metadata. */
export function isTaskStateRecordFile(file: string): boolean {
  return file.endsWith(".json") && file !== "index.json" && !file.startsWith(".corrupt-") &&
    !file.endsWith(".diff-ledger.json") && !file.endsWith(".review-snapshot.json") && !file.endsWith(".review-ledger.json");
}

// -------------------------------------------------------------
// DurableStateManager
// -------------------------------------------------------------

export interface DurableStateManagerOptions {
  baseDir?: string;
  workspacePaths?: WorkspacePath[];
}

/** Where durable task state is written unless a directory is given. */
export function defaultTaskStateDir(): string {
  if (process.env.NEXUS_STATE_DIR) {
    return path.join(process.env.NEXUS_STATE_DIR, "tasks");
  }
  return path.join(os.homedir(), ".nexus", "tasks");
}

export class DurableStateManager {
  private readonly baseDir: string;
  private workspacePaths: WorkspacePath[];

  constructor(options: DurableStateManagerOptions = {}) {
    const baseDir = options.baseDir || defaultTaskStateDir();
    this.workspacePaths = options.workspacePaths || [];
    ensurePrivateDir(baseDir);
    this.baseDir = fs.realpathSync(baseDir);
  }

  public getBaseDir(): string {
    return this.baseDir;
  }

  public setWorkspacePaths(workspacePaths: WorkspacePath[]): void {
    this.workspacePaths = [...workspacePaths];
  }

  public getStateFilePath(taskId: string): string {
    const cleanId = taskId.replace(/\.json$/, "");
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(cleanId) || cleanId === "." || cleanId === "..") {
      throw new TaskStateReadError("unknown", "Task identity is not a safe persistence name");
    }
    return path.join(this.baseDir, `${cleanId}.json`);
  }

  public getMessageLogFilePath(taskId: string): string {
    return this.getStateFilePath(taskId).replace(/\.json$/, ".messages.jsonl");
  }

  /** Nested operation version for the store's preflight, read under the same restore/transaction barrier as other reads. */
  public readRawOperationSchemaVersion(taskId: string): unknown {
    return withStateStoreGuard(this.baseDir, () => {
      try {
        const raw = JSON.parse(fs.readFileSync(this.getStateFilePath(taskId), "utf8"));
        return raw?.operation?.schemaVersion;
      } catch {
        return undefined;
      }
    });
  }

  /** Read the atomic progress envelope without trusting a schema or a sidecar path from disk. */
  private readStoredRecord(taskId: string, missingAllowed = false): StoredTaskRecord | null {
    const filePath = this.getStateFilePath(taskId);
    let content: Buffer;
    try { content = fs.readFileSync(filePath); }
    catch (error: any) {
      if (error.code === "ENOENT") {
        if (missingAllowed) return null;
        throw new TaskStateNotFoundError(taskId, filePath);
      }
      throw new TaskStateReadError(taskId, error.message);
    }
    let parsed: any;
    try { parsed = JSON.parse(content.toString("utf8")); }
    catch {
      throw new CorruptStateError(taskId, "JSON parse error", this.quarantineFile(filePath));
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CorruptStateError(taskId, "State file does not contain a JSON object", this.quarantineFile(filePath));
    }
    const version = parsed.schemaVersion ?? 0;
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new CorruptStateError(taskId, "Invalid state schema version", this.quarantineFile(filePath));
    }
    if (version > CURRENT_STATE_SCHEMA_VERSION) throw new UnsupportedSchemaVersionError(version);
    // A newer binding can change or omit the current kind discriminator.
    // Check its version before interpreting the shape, including when a stale
    // writer supplies a replacement without the original binding.
    const bindingVersion = parsed.worktreeBinding?.bindingVersion;
    if (Number.isSafeInteger(bindingVersion) && bindingVersion > WORKTREE_BINDING_VERSION) {
      throw new UnsupportedSchemaVersionError(bindingVersion, WORKTREE_BINDING_VERSION, "binding");
    }
    if (version < 2 && parsed.messages !== undefined && parsed.messages !== null && !Array.isArray(parsed.messages)) {
      throw new CorruptStateError(taskId, "Legacy conversation is not an array", this.quarantineFile(filePath));
    }
    return { filePath, content, parsed, version };
  }

  private storedMessages(taskId: string, record: StoredTaskRecord): ChatMessage[] {
    if (record.version < 2) {
      if (Array.isArray(record.parsed.messages)) return record.parsed.messages;
      // Version 1 requires an explicit conversation array. Absence is damage,
      // not an empty conversation that an interactive resume may start over.
      if (record.version === 1) throw new CorruptStateError(taskId, "Schema 1 state has no conversation array", this.quarantineFile(record.filePath));
      return [];
    }
    const log = this.getMessageLogFilePath(taskId);
    try {
      if (!Object.hasOwn(record.parsed, "messageLog") || Object.hasOwn(record.parsed, "messages")) {
        throw new TaskMessageLogError("corrupt", "Schema 2 progress must reference a separate message log");
      }
      return readTaskMessages(log, record.parsed.taskId, record.parsed.messageLog);
    } catch (error) {
      if (error instanceof TaskMessageLogError) {
        return this.messageRecoveryError(taskId, record, error);
      }
      throw new TaskStateReadError(taskId, `Failed to read message journal: ${(error as any)?.message ?? String(error)}`);
    }
  }

  private messageRecoveryError(taskId: string, record: StoredTaskRecord, error: unknown): never {
    const log = this.getMessageLogFilePath(taskId);
    if (error instanceof TaskMessageLogError && error.kind === "future") {
      throw new UnsupportedSchemaVersionError(error.version ?? CURRENT_STATE_SCHEMA_VERSION + 1);
    }
    // Preserve both components for investigation. Never silently resume with
    // an empty conversation when a committed message record is unavailable.
    if (fs.existsSync(log)) this.quarantineFile(log);
    throw new CorruptStateError(taskId, "Committed message log is corrupt or unavailable", this.quarantineFile(record.filePath));
  }

  /** A complete private backup must exist durably before a legacy envelope can be replaced. */
  private backupBeforeMigration(record: StoredTaskRecord): void {
    if (record.version >= CURRENT_STATE_SCHEMA_VERSION) return;
    const backup = `${record.filePath}.pre-migration-v${record.version}`;
    const syncDirectory = () => {
      const directory = fs.openSync(path.dirname(backup), "r");
      try { fs.fsyncSync(directory); }
      catch (error: any) { if (!["EINVAL", "ENOTSUP"].includes(error.code)) throw error; }
      finally { fs.closeSync(directory); }
    };
    const verifyExisting = () => {
      const stat = fs.lstatSync(backup);
      if (!stat.isFile()) {
        throw new TaskStateWriteError("unknown", "A different or redirected pre-migration backup already exists");
      }
      const fd = fs.openSync(backup, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || !fs.readFileSync(fd).equals(record.content)) {
          throw new TaskStateWriteError("unknown", "A different or redirected pre-migration backup already exists");
        }
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    };
    if (fs.existsSync(backup)) { verifyExisting(); syncDirectory(); return; }
    const temporary = `${backup}.${randomUUID()}.tmp`;
    try {
      writePrivateFile(temporary, record.content, { durable: true });
      try { fs.linkSync(temporary, backup); }
      catch (error: any) { if (error.code !== "EEXIST") throw error; verifyExisting(); }
      syncDirectory();
    } finally {
      try { fs.unlinkSync(temporary); } catch (error: any) { if (error.code !== "ENOENT") throw error; }
    }
  }

  /** Archive of the originals compaction replaced in this task's conversation (redacted JSON lines beside the state). */
  public archivePath(taskId: string): string {
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(taskId)) throw new Error("Task identity is not a safe persistence name");
    return path.join(this.baseDir, `${taskId}.history.jsonl`);
  }

  /** Appends one compaction's originals, durably, before any record names that compaction as committed. */
  public appendArchive(taskId: string, compactionId: string, messages: ChatMessage[], record?: unknown): void {
    withStateStoreGuard(this.baseDir, () => {
      const at = new Date().toISOString();
      appendLinesDurably(this.archivePath(taskId), protectArchivedMessages(messages).map((message, index) => JSON.stringify({ archivedAt: at, compactionId, ...(index === 0 && record !== undefined ? { record } : {}), message })));
    });
  }

  public readArchive(taskId: string, committed?: ReadonlySet<string>): ArchiveRead<ChatMessage> {
    return withStateStoreGuard(this.baseDir, () => readArchiveLines<ChatMessage>(this.archivePath(taskId), committed));
  }

  public hasTaskState(taskId: string): boolean {
    return fs.existsSync(this.getStateFilePath(taskId));
  }

  public deleteTaskState(taskId: string): boolean {
    return withStateStoreGuard(this.baseDir, () => this.deleteTaskStateLocked(taskId));
  }

  private deleteTaskStateLocked(taskId: string): boolean {
    const filePath = this.getStateFilePath(taskId);
    const primaryName = path.basename(filePath);
    const identity = primaryName.replace(/\.json$/, "");
    const backupPrefix = `${primaryName}.pre-migration-v`;
    const companionNames = fs.readdirSync(this.baseDir).filter(name =>
      name === `${identity}.messages.jsonl` || name === `${identity}.history.jsonl` ||
      name === `${identity}.approvals.jsonl` || name === `${identity}.diff-ledger.json` ||
      name === `${identity}.review-snapshot.json` || name === `${identity}.review-ledger.json` ||
      (name.startsWith(backupPrefix) && /^(0|[1-9]\d*)$/.test(name.slice(backupPrefix.length)))
    );
    // The per-operation diff directory is a companion too: removed with the record, never followed through a link.
    const diffsDirName = `${identity}.diffs`;
    const diffsDirPath = path.join(this.baseDir, diffsDirName);
    let hasDiffsDir = false;
    try {
      hasDiffsDir = fs.lstatSync(diffsDirPath).isDirectory();
    } catch {}
    const hasPrimary = fs.existsSync(filePath);
    if (!hasPrimary && companionNames.length === 0 && !hasDiffsDir) return false;

    // Verify directory syncing is available before changing the record. If the
    // primary is already absent, make that state durable before removing logs.
    fsyncDirectoryDurably(this.baseDir);
    let deleted = false;
    if (hasPrimary) {
      fs.unlinkSync(filePath);
      deleted = true;
      // A crash may leave either the primary or its companions, but never a
      // live primary whose message/history data was already removed.
      fsyncDirectoryDurably(this.baseDir);
    }
    for (const name of companionNames) {
      try {
        fs.unlinkSync(path.join(this.baseDir, name));
        deleted = true;
      } catch (error: any) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (hasDiffsDir) {
      fs.rmSync(diffsDirPath, { recursive: true, force: true });
      deleted = true;
    }
    if ((companionNames.length > 0 || hasDiffsDir) && deleted) fsyncDirectoryDurably(this.baseDir);
    return deleted;
  }

  /**
   * Atomically saves task state to disk using write-to-temp and atomic rename.
   * Prevents partially written or corrupted state from being seen on disk (PERS-001, PERS-003).
   */
  public saveTaskState(state: DurableTaskState, workspacePaths: WorkspacePath[] = this.workspacePaths, options: { historical?: boolean } = {}): void {
    withStateStoreGuard(this.baseDir, () => this.saveTaskStateLocked(state, workspacePaths, options));
  }

  private saveTaskStateLocked(state: DurableTaskState, workspacePaths: WorkspacePath[], options: { historical?: boolean } = {}): DurableTaskState {
    if (!state.taskId) {
      throw new TaskStateWriteError("unknown", "Missing required taskId");
    }
    if (state.schemaVersion !== undefined && (!Number.isSafeInteger(state.schemaVersion) || state.schemaVersion < 0)) {
      throw new TaskStateWriteError("unknown", "Invalid state schema version");
    }

    if (state.worktreeBinding) {
      // The same rules as loadTaskState applies (state_schema.ts), so a record this build writes is one it can read.
      const problem = normalizeWorktreeBinding(state.worktreeBinding);
      if (problem?.problem === "unsupported") throw new UnsupportedSchemaVersionError(problem.version, WORKTREE_BINDING_VERSION, "binding");
      if (problem) throw new TaskStateWriteError(state.taskId, problem.reason);
    }
    state.updatedAt = new Date().toISOString();
    if (state.schemaVersion > CURRENT_STATE_SCHEMA_VERSION) throw new UnsupportedSchemaVersionError(state.schemaVersion);
    const lifecycleProblem = taskLifecycleProblem(state);
    if (lifecycleProblem) throw new TaskStateWriteError(state.taskId, lifecycleProblem);
    state.schemaVersion = CURRENT_STATE_SCHEMA_VERSION;
    // Maintain compatibility aliases
    state.id = state.sessionId || state.taskId;
    state.workspace = state.workspacePath;

    let protectedState: DurableTaskState;
    let safeTaskId: string;
    let protectionPhase = "classification";
    let changedIdentityFields: string[] = [];
    try {
      const authorizedPaths = this.authorizeWorkspacePaths(workspacePaths);
      protectedState = redactTaskStateForPersistence(state, authorizedPaths, options);
      protectionPhase = "identity validation";
      changedIdentityFields = (["taskId", "sessionId", "id", "workspacePath"] as const).filter(
        (field) => protectedState[field] !== state[field]
      );
      if (protectedState.worktreeBinding?.worktreePath !== state.worktreeBinding?.worktreePath) {
        changedIdentityFields.push("worktreeBinding.worktreePath");
      }
      if (changedIdentityFields.length > 0) {
        throw new Error("Sensitive data intersects a durable state identity field");
      }
      if (!/^[A-Za-z0-9._-]{1,160}$/.test(state.taskId) || state.taskId === "." || state.taskId === "..") {
        throw new Error("Task identity is not a safe persistence name");
      }
      safeTaskId = state.taskId;
      protectionPhase = "serialization";
      if (!Array.isArray(protectedState.messages)) throw new Error("Task messages must be an array");
      if (JSON.stringify(protectedState) === undefined) throw new Error("Task state is not JSON serializable");
    } catch {
      const conflict = changedIdentityFields.length > 0 ? ` (${changedIdentityFields.join(", ")})` : "";
      throw new TaskStateWriteError("unknown", `Sensitive-data protection or ${protectionPhase} failed${conflict}`);
    }

    const targetPath = this.getStateFilePath(safeTaskId);

    try {
      const previous = this.readStoredRecord(safeTaskId, true);
      if (previous?.parsed.taskId && previous.parsed.taskId !== safeTaskId) {
        throw new TaskIdentityMismatchError(safeTaskId, previous.parsed.taskId);
      }
      if (previous) {
        const previousState = this.migrateIfLegacy(previous.parsed, safeTaskId);
        const previousProblem = taskLifecycleProblem(previousState);
        if (previousProblem) throw new CorruptStateError(safeTaskId, previousProblem, this.quarantineFile(previous.filePath));
      }
      if (previous) this.backupBeforeMigration(previous);
      const parent: TaskMessageCursor | null = previous?.version === 2 ? previous.parsed.messageLog : null;
      let messageLog: TaskMessageCursor | null;
      try {
        if (previous?.version === 2 && (!Object.hasOwn(previous.parsed, "messageLog") || Object.hasOwn(previous.parsed, "messages"))) {
          throw new TaskMessageLogError("corrupt", "Schema 2 progress must reference a separate message log");
        }
        messageLog = updateTaskMessages(this.getMessageLogFilePath(safeTaskId), safeTaskId, parent, protectedState.messages);
      } catch (error) {
        if (error instanceof TaskMessageLogError && previous) this.messageRecoveryError(safeTaskId, previous, error);
        throw error;
      }
      const { messages: _messages, ...progress } = protectedState;
      const serialized = JSON.stringify({ ...progress, messageLog }, null, 2);
      // The append is synced first. Death before this publication leaves the
      // prior cursor authoritative; the unpublished branch remains recoverable.
      // Temp file, fsync, atomic rename, directory fsync: the previous or the new complete state, durably.
      writeFileDurably(targetPath, serialized);
      return protectedState;
    } catch (err: any) {
      if (err instanceof TaskStateError) throw err;
      throw new TaskStateWriteError(safeTaskId, `filesystem persistence failed (${String(err?.code ?? err?.message ?? err).slice(0, 80)})`);
    }
  }

  /**
   * Loads task state from disk with strict integrity, versioning, and identity verification.
   * Fails closed on missing file, malformed JSON, unsupported schema, or identity mismatch.
   */
  public loadTaskState(
    taskId: string,
    expectedWorkspace?: string,
    workspacePaths: WorkspacePath[] = this.workspacePaths,
  ): DurableTaskState {
    return withStateStoreGuard(this.baseDir, () => this.loadTaskStateLocked(taskId, expectedWorkspace, workspacePaths));
  }

  /**
   * Read only the numeric usage summary from a durable task record. Operation
   * rollups may reference tasks saved from an isolated unit worktree, so they
   * must not load the workspace-bound conversation using the operation's root
   * workspace identity. This deliberately exposes no workspace, message, or
   * prompt content; schema and task identity checks still apply.
   */
  public loadTokenStats(taskId: string, expectedWorkspace: string): { total: number; requests?: number; reportedRequests?: number } | undefined {
    return withStateStoreGuard(this.baseDir, () => {
      const record = this.readStoredRecord(taskId)!;
      const state = this.migrateIfLegacy(record.parsed, taskId);
      if (state.taskId !== taskId && state.sessionId !== taskId) {
        throw new TaskIdentityMismatchError(taskId, state.taskId);
      }
      const expected = path.resolve(expectedWorkspace);
      const actual = path.resolve(state.workspacePath);
      if (expected !== actual) throw new WorkspaceIdentityMismatchError(expected, actual);
      const stats = state.tokenStats;
      if (!stats || typeof stats !== "object" || Array.isArray(stats)) return undefined;
      return {
        total: stats.total,
        ...(stats.requests !== undefined ? { requests: stats.requests } : {}),
        ...(stats.reportedRequests !== undefined ? { reportedRequests: stats.reportedRequests } : {}),
      };
    });
  }

  private loadTaskStateLocked(taskId: string, expectedWorkspace: string | undefined, workspacePaths: WorkspacePath[], protectOnLoad = true): DurableTaskState {
    const record = this.readStoredRecord(taskId)!;
    // Schema version check (fails closed on unsupported future versions) is performed before reading any messages.
    // Migrate legacy session file if necessary with pre-migration backup; publication below creates the backup first.
    const state: DurableTaskState = this.migrateIfLegacy(record.parsed, taskId);
    this.normalizeWorktreeBinding(state, taskId, record);

    // Verify task identity binding
    if (state.taskId && taskId && state.taskId !== taskId && state.sessionId !== taskId) {
      throw new TaskIdentityMismatchError(taskId, state.taskId);
    }
    // The compatibility id may name the task in older records. Reject unrelated
    // identities before exposing the canonical session id to any restore surface.
    if (!state.sessionId || (state.id !== state.sessionId && state.id !== state.taskId)) {
      throw new TaskIdentityMismatchError(state.sessionId || taskId, String(state.id));
    }
    state.id = state.sessionId;
    const lifecycleProblem = taskLifecycleProblem(state);
    if (lifecycleProblem) throw new CorruptStateError(taskId, lifecycleProblem, this.quarantineFile(record.filePath));

    // Verify workspace binding if expectedWorkspace provided
    let selectedPaths = workspacePaths;
    let normalizedLegacyWorkspace = false;
    if (expectedWorkspace && state.workspacePath) {
      const expectedIdentity = WorkspacePath.fromSelectedWorkspace(path.resolve(expectedWorkspace));
      const normExpected = expectedIdentity.value;
      const normActual = path.resolve(state.workspacePath);
      if (normExpected !== normActual) {
        // Earlier builds recorded the active speculative worktree as the task's workspace identity.
        // Normalise such a record only when its own binding proves the expected root owns that exact
        // managed worktree; every other mismatch stays fail-closed. The load path persists the
        // normalised record below (workspacePath changes are protected identity fields).
        const binding = state.worktreeBinding;
        const bindingPath = binding?.worktreePath ? path.resolve(binding.worktreePath) : undefined;
        if (
          state.taskId !== taskId ||
          bindingPath !== normActual ||
          !binding ||
          !(isManagedWorktreePath(expectedIdentity, normActual, taskId, binding) || isNamedWorktreePath(expectedIdentity, normActual, binding))
        ) {
          throw new WorkspaceIdentityMismatchError(normExpected, normActual);
        }
        state.workspacePath = normExpected;
        state.workspace = normExpected;
        normalizedLegacyWorkspace = true;
      }
      selectedPaths = [...workspacePaths, expectedIdentity];
    }

    state.messages = this.storedMessages(taskId, record);
    // Internal synchronous read-modify-save transactions classify the complete
    // state once, after mutation and before publication/return. Public recovery
    // reads always protect here, including migration of older plaintext state.
    if (!protectOnLoad) return state;
    try {
      selectedPaths = this.authorizeWorkspacePaths(selectedPaths);
      const protectedState = redactTaskStateForPersistence(state, selectedPaths, { historical: true });
      const changedIdentityFields: string[] = (["taskId", "sessionId", "id", "workspacePath"] as const).filter(
        (field) => protectedState[field] !== state[field]
      );
      if (protectedState.worktreeBinding?.worktreePath !== state.worktreeBinding?.worktreePath) {
        changedIdentityFields.push("worktreeBinding.worktreePath");
      }
      if (changedIdentityFields.length > 0) {
        throw new TaskStateReadError(taskId, "Sensitive data intersects durable state identity");
      }
      if (record.version < CURRENT_STATE_SCHEMA_VERSION || normalizedLegacyWorkspace || JSON.stringify(protectedState) !== JSON.stringify(state)) {
        // Migrate older plaintext state on disk before reporting a successful load.
        this.saveTaskState(protectedState, selectedPaths, { historical: true });
        return protectedState;
      }
    } catch (error) {
      if (error instanceof TaskStateError) throw error;
      throw new TaskStateReadError(taskId, "Sensitive-data protection failed during state recovery");
    }

    return state;
  }

  private authorizeWorkspacePaths(requested: readonly WorkspacePath[]): WorkspacePath[] {
    for (const identity of requested) {
      identity.assertCurrent();
      if (!this.workspacePaths.some((configured) => {
        configured.assertCurrent();
        return configured.matches(identity.value);
      })) {
        throw new Error("Workspace identity is not selected by this state manager");
      }
    }
    return [...requested];
  }

  /**
   * Records the start of an execution operation atomically before execution starts.
   * Interrupted operations during a crash will retain status 'in_flight' to be caught on recovery.
   */
  public recordOperationStart(
    taskId: string,
    operation: {
      invocationId: string;
      seq?: number;
      toolName: string;
      targetResources?: string[];
      argsSummary?: string;
      argsHash?: string;
      /** Present only when an operator explicitly authorized retrying this exact unresolved operation. */
      retryAuthorization?: { actor?: string; reason?: string; decisionId?: string };
      retryOfOperation?: InFlightOperationRecord;
    }
  ): DurableTaskState {
    return withStateStoreGuard(this.baseDir, () => {
      const state = this.loadTaskStateLocked(taskId, undefined, this.workspacePaths, false);
      const prior = state.currentOperation ?? operation.retryOfOperation;
      if (prior && isUnresolvedOperation(prior)) {
        appendOperationHistory(state, prior);
        if (operation.retryAuthorization) {
          appendDecisionHistory(state, {
            decisionId: operation.retryAuthorization.decisionId ?? `decision-${randomUUID()}`,
            type: "retry_authorized",
            actor: operation.retryAuthorization.actor ?? "operator",
            reason: operation.retryAuthorization.reason ?? "Operator approved retrying the exact unresolved operation.",
            invocationId: prior.invocationId,
            seq: prior.seq ?? operation.seq ?? 0,
            toolName: prior.toolName,
            ...(prior.argsHash ? { argsHash: prior.argsHash } : {}),
            retryOfInvocationId: prior.invocationId,
            decidedAt: new Date().toISOString(),
          });
        }
      }
      state.currentOperation = {
        invocationId: operation.invocationId,
        ...(operation.seq !== undefined ? { seq: operation.seq } : {}),
        toolName: operation.toolName,
        targetResources: operation.targetResources,
        argsSummary: operation.argsSummary,
        ...(operation.argsHash ? { argsHash: operation.argsHash } : {}),
        startedAt: new Date().toISOString(),
        status: "in_flight",
      };
      state.unresolvedOperations = [{ ...state.currentOperation }];
      state.status = "in_progress";
      return this.saveTaskStateLocked(state, this.workspacePaths);
    });
  }

  /** Appends an operator decision about an unresolved operation without clearing or rewriting its history. */
  public recordOperationDecision(
    taskId: string,
    decision: Omit<OperationDecisionHistoryRecord, "decidedAt"> & { decidedAt?: string }
  ): DurableTaskState {
    return withStateStoreGuard(this.baseDir, () => {
      const state = this.loadTaskStateLocked(taskId, undefined, this.workspacePaths, false);
      if (state.currentOperation && isUnresolvedOperation(state.currentOperation)) {
        appendOperationHistory(state, state.currentOperation);
      }
      appendDecisionHistory(state, {
        ...decision,
        reason: decision.reason.slice(0, 500),
        decidedAt: decision.decidedAt ?? new Date().toISOString(),
      });
      return this.saveTaskStateLocked(state, this.workspacePaths);
    });
  }

  /**
   * Records the completion or failure of an operation atomically.
   */
  public recordOperationEnd(
    taskId: string,
    invocationId: string,
    result: { success: boolean; error?: string; outcomeUnknown?: boolean },
    seq?: number
  ): DurableTaskState {
    return withStateStoreGuard(this.baseDir, () => {
      const state = this.loadTaskStateLocked(taskId, undefined, this.workspacePaths, false);
      const op = state.currentOperation;
      if (op && (seq !== undefined && op.seq !== undefined ? op.seq === seq : op.invocationId === invocationId)) {
        op.status = result.outcomeUnknown ? "outcome_unknown" : result.success ? "completed" : "failed";
        op.completedAt = new Date().toISOString();
        if (result.outcomeUnknown) op.outcomeUnknown = true;
        op.error = result.error;
        state.unresolvedOperations = isUnresolvedOperation(op) ? [{ ...op }] : [];
      }
      return this.saveTaskStateLocked(state, this.workspacePaths);
    });
  }

  /**
   * Clears one unresolved side-effect marker only after the operator confirms it had no effect.
   * The sequence check and durable write happen under the state-store guard so a concurrent operation cannot be cleared.
   */
  public reconcileOperationNoEffect(taskId: string, seq: number, reason: string, expectedWorkspace?: string): DurableTaskState {
    const note = reason.trim();
    if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error("operation sequence must be a positive integer");
    if (!note || note.length > 500) throw new Error("reconciliation reason must contain 1 to 500 characters");
    return withStateStoreGuard(this.baseDir, () => {
      const state = this.loadTaskStateLocked(taskId, expectedWorkspace, this.workspacePaths, false);
      const op = state.currentOperation;
      if (!op || op.seq !== seq) throw new Error("the task does not have the requested unresolved operation sequence");
      if (!["outcome_unknown", "interrupted"].includes(op.status)) {
        throw new Error(`operation ${seq} is ${op.status}; only unknown or interrupted outcomes can be reconciled`);
      }
      if (!op.argsHash || !recordNoEffectToolResult(state.messages, op, note)) {
        throw new Error("cannot safely bind reconciliation to the unresolved tool call; its saved call or argument fingerprint is unavailable");
      }
      appendOperationHistory(state, op);
      const decidedAt = new Date().toISOString();
      state.lastNoEffectReconciliation = {
        invocationId: op.invocationId,
        seq: op.seq,
        toolName: op.toolName,
        ...(op.argsHash ? { argsHash: op.argsHash } : {}),
        reason: note,
        reconciledAt: decidedAt,
      };
      appendDecisionHistory(state, {
        decisionId: `decision-${randomUUID()}`,
        type: "no_effect",
        actor: "operator",
        reason: note,
        invocationId: op.invocationId,
        seq: op.seq,
        toolName: op.toolName,
        ...(op.argsHash ? { argsHash: op.argsHash } : {}),
        decidedAt,
      });
      state.currentOperation = null;
      state.unresolvedOperations = [];
      if (state.status === "interrupted") state.status = "in_progress";
      return this.saveTaskStateLocked(state, this.workspacePaths);
    });
  }

  /**
   * Durably records a task's progress within a turn: the conversation so far (with the findings its memory names)
   * and/or its unverified-change obligation. Once the conversation holds a settled operation's result, the operation
   * record is cleared; an in-flight record is kept so recovery still detects it.
   */
  public recordProgress(
    taskId: string,
    progress: {
      messages?: ChatMessage[];
      findings?: string[];
      objective?: ObjectiveLedger | null;
      workingSet?: WorkingSet;
      unverifiedChangesPending?: boolean;
      verificationConfigAttempts?: VerificationConfigAttempt[];
      commandRuleDecisions?: CommandRuleDecision[];
      changeBaseline?: { command: string; failed: boolean; tests: Record<string, string> | null; verifier?: Record<string, string> | null; verifierUnbindableReason?: string; trustedDeliverables?: string[]; tddRedVerifier?: Record<string, string>; tddRedTests?: Record<string, string>; at: string } | null;
    }
  ): DurableTaskState {
    return withStateStoreGuard(this.baseDir, () => {
      const state = this.loadTaskStateLocked(taskId, undefined, this.workspacePaths, false);
      if (progress.messages) {
        state.messages = progress.messages;
        // Keep an unknown/interrupted side effect until an explicitly approved retry replaces it. Clearing it just
        // because the error receipt reached the conversation would make a resumed agent forget the replay gate.
        if (state.currentOperation && !["in_flight", "outcome_unknown", "interrupted"].includes(state.currentOperation.status)) {
          state.currentOperation = null;
        }
      }
      if (progress.workingSet) state.workingSet = progress.workingSet;
      if (progress.findings) state.findings = progress.findings;
      if (progress.objective !== undefined) state.objective = progress.objective;
      if (progress.unverifiedChangesPending !== undefined) state.unverifiedChangesPending = progress.unverifiedChangesPending;
      if (progress.verificationConfigAttempts) state.verificationConfigAttempts = progress.verificationConfigAttempts;
      if (progress.commandRuleDecisions) state.commandRuleDecisions = progress.commandRuleDecisions;
      if (progress.changeBaseline !== undefined) state.changeBaseline = progress.changeBaseline;
      return this.saveTaskStateLocked(state, this.workspacePaths);
    });
  }

  /**
   * Durably commits an authoritative task milestone after milestone prerequisites are met.
   */
  public recordMilestone(
    taskId: string,
    milestone: {
      name: string;
      phaseIndex?: number;
      evidenceSummary?: string;
      candidateId?: string;
    }
  ): DurableTaskState {
    return withStateStoreGuard(this.baseDir, () => this.recordMilestoneLocked(taskId, milestone));
  }

  private recordMilestoneLocked(
    taskId: string,
    milestone: { name: string; phaseIndex?: number; evidenceSummary?: string; candidateId?: string }
  ): DurableTaskState {
    const state = this.loadTaskState(taskId);
    if (
      milestone.phaseIndex !== undefined &&
      state.activePlan &&
      state.activePlan[milestone.phaseIndex]
    ) {
      state.activePlan[milestone.phaseIndex].status = "completed";
      if (milestone.evidenceSummary) {
        state.activePlan[milestone.phaseIndex].detail = milestone.evidenceSummary;
      }
    }

    if (!state.milestones) {
      state.milestones = [];
    }

    state.milestones.push({
      milestoneId: randomUUID(),
      name: milestone.name,
      reachedAt: new Date().toISOString(),
      phaseIndex: milestone.phaseIndex,
      evidenceSummary: milestone.evidenceSummary,
      candidateId: milestone.candidateId || state.candidateId || undefined,
    });

    this.saveTaskState(state);
    return state;
  }

  /**
   * Durably associates candidate identity and validation receipts with the task.
   */
  public recordCandidateAndReceipt(
    taskId: string,
    update: {
      candidateId: string;
      candidateIdentity?: CandidateIdentity | null;
      receipt: ValidationReceipt;
    }
  ): DurableTaskState {
    return withStateStoreGuard(this.baseDir, () => this.recordCandidateAndReceiptLocked(taskId, update));
  }

  private recordCandidateAndReceiptLocked(
    taskId: string,
    update: { candidateId: string; candidateIdentity?: CandidateIdentity | null; receipt: ValidationReceipt }
  ): DurableTaskState {
    const state = this.loadTaskState(taskId);
    state.candidateId = update.candidateId;
    if (update.candidateIdentity !== undefined) {
      state.candidateIdentity = update.candidateIdentity;
    }

    if (!state.validationReceipts) {
      state.validationReceipts = [];
    }

    // Replace existing receipt with same receiptId or append
    const idx = state.validationReceipts.findIndex((r) => r.receiptId === update.receipt.receiptId);
    if (idx >= 0) {
      state.validationReceipts[idx] = update.receipt;
    } else {
      state.validationReceipts.push(update.receipt);
    }

    this.saveTaskState(state);
    return state;
  }

  /**
   * Performs authoritative task state recovery after restart or interruption.
   *
   * 1. Detects and marks interrupted in-flight operations (PERS-002, F-07).
   * 2. Sanitizes ephemeral runtime handles (no PID resurrection).
   * 3. Verifies worktree existence and binding (PERS-004).
   * 4. Recomputes actual candidate identity from disk and invalidates stale receipts if modified offline (PERS-003, CAND-002).
   * 5. Enforces current execution authority invariants (no authority resurrection).
   * 6. Reconciles and atomically persists recovered state.
   */
  public recoverTaskState(
    taskId: string,
    options: TaskRecoveryOptions = {}
  ): TaskRecoveryResult {
    return withStateStoreGuard(this.baseDir, () => this.recoverTaskStateLocked(taskId, options));
  }

  private recoverTaskStateLocked(taskId: string, options: TaskRecoveryOptions): TaskRecoveryResult {
    let recoveryWorkspacePaths = options.workspacePaths || this.workspacePaths;
    if (recoveryWorkspacePaths.length === 0 && options.expectedWorkspace) {
      recoveryWorkspacePaths = [WorkspacePath.fromSelectedWorkspace(path.resolve(options.expectedWorkspace))];
    }
    const state = this.loadTaskState(
      taskId,
      options.expectedWorkspace,
      recoveryWorkspacePaths,
    );
    // Keep the original schema fact separate from the mutable state object. Recovery callers may
    // conservatively persist an obligation before deciding whether the old conversation was usable.
    const obligationRecordPresent = state.unverifiedChangesPending !== undefined;
    const diagnostics: string[] = [];

    let interrupted = false;
    let interruptedOp: InFlightOperationRecord | undefined;

    // 1. In-flight operation detection (PERS-002, F-07). A finished operation whose record was never cleared did not
    //    get its result into the durable conversation either: the history is partial, so it is treated the same way.
    const op = state.currentOperation;
    if (op && (op.status === "in_flight" || op.status === "completed" || op.status === "failed" || op.status === "outcome_unknown")) {
      interrupted = true;
      const priorStatus = op.status;
      // A persisted operation without a saved result is never a proven no-op, regardless of prior status.
      op.outcomeUnknown = true;
      op.error = priorStatus === "in_flight"
        ? "Operation was interrupted by process termination or crash; its outcome is unknown."
        : priorStatus === "outcome_unknown"
          ? "Operation outcome was unknown and its result was not recorded before the process stopped."
          : `Operation ${priorStatus === "failed" ? "failed" : "finished"}, but its result was not recorded before the process stopped.`;
      op.status = "interrupted";
      appendOperationHistory(state, op);
      state.unresolvedOperations = [{ ...op }];
      interruptedOp = { ...op };
      state.status = "interrupted";
      diagnostics.push(
        `Interrupted in-flight operation detected: tool '${op.toolName}' (invocation: ${op.invocationId}). Marked as interrupted.`
      );
    }

    // 2. Ephemeral handle cleanup (PERS-002)
    // Subprocess PIDs, pipes, and handles are never resurrected as live.
    // Cognitive routing structures and client instances remain runtime-reconstructible.

    // 3. Worktree binding verification (PERS-004)
    let worktreeStatus: "consistent" | "missing" | "detached" | "none" = "none";
    if (state.worktreeBinding) {
      const wtPath = state.worktreeBinding.worktreePath;
      if (!fs.existsSync(wtPath)) {
        worktreeStatus = "missing";
        diagnostics.push(`Recorded worktree path does not exist on disk: ${wtPath}`);
      } else {
        worktreeStatus = "consistent";
      }
    }

    // 4. Candidate revalidation against actual disk state (PERS-003, PERS-004, CAND-002)
    let candidateStatus: "consistent" | "mutated_offline" | "missing_workspace" | "no_candidate" = "no_candidate";
    let invalidatedReceiptCount = 0;

    const shouldRevalidate = options.revalidateCandidate !== false;
    const effectiveWs = state.worktreeBinding?.worktreePath || state.workspacePath;

    if (shouldRevalidate && state.candidateId) {
      if (!effectiveWs || !fs.existsSync(effectiveWs)) {
        candidateStatus = "missing_workspace";
        diagnostics.push(`Effective workspace path '${effectiveWs}' is inaccessible for candidate revalidation.`);
      } else {
        const tracker = options.candidateTracker || new CandidateTracker();
        try {
          const diskCandidate = tracker.computeCandidateIdentitySync(effectiveWs);
          if (diskCandidate.candidateId !== state.candidateId) {
            candidateStatus = "mutated_offline";
            diagnostics.push(
              `Candidate workspace was mutated while offline. Persisted candidateId: '${state.candidateId}', disk candidateId: '${diskCandidate.candidateId}'.`
            );

            // Invalidate any previously PASSED receipts (CAND-002, PERS-003)
            for (const receipt of state.validationReceipts) {
              if (receipt.status === "PASSED") {
                receipt.status = "INVALIDATED";
                receipt.invalidationReason = `Candidate workspace was mutated while offline (recovered: ${state.candidateId}, actual: ${diskCandidate.candidateId})`;
                invalidatedReceiptCount++;
              }
            }
          } else {
            candidateStatus = "consistent";
            // Check material validation dependencies if any
            for (const receipt of state.validationReceipts) {
              if (receipt.status === "PASSED" && receipt.materialDependencies && receipt.materialDependencies.length > 0) {
                const decision = tracker.isCandidateValidForMergeSync(effectiveWs, receipt);
                if (!decision.valid) {
                  receipt.status = "INVALIDATED";
                  receipt.invalidationReason = decision.reason || "Material validation dependency changed while offline";
                  invalidatedReceiptCount++;
                  diagnostics.push(`Material dependency changed while offline: ${receipt.invalidationReason}`);
                } else if (decision.unverifiableDependencies?.length) {
                  diagnostics.push(`Receipt ${receipt.receiptId} kept: could not re-read ${decision.unverifiableDependencies.join(", ")}.`);
                }
              }
            }
          }
        } catch (err: any) {
          candidateStatus = "missing_workspace";
          diagnostics.push(`Failed to compute candidate identity on disk: ${err.message}`);
        }
      }
    }

    // 4b. Reconcile durable objective validation checks & verified criteria against live disk state (V132-13).
    // Offline or concurrent external edits must invalidate stale passing checks and demote verified criteria.
    if (shouldRevalidate && state.objective && effectiveWs && fs.existsSync(effectiveWs)) {
      try {
        const tracker = options.candidateTracker || new CandidateTracker();
        const reconciled = reconcileValidationStaleness(state.objective, effectiveWs, { tracker });
        if (reconciled.invalidatedCheckIds.length > 0) {
          invalidatedReceiptCount += reconciled.invalidatedCheckIds.length;
          diagnostics.push(
            `Invalidated ${reconciled.invalidatedCheckIds.length} stale validation check(s) after offline workspace change: ${reconciled.invalidatedCheckIds.join(", ")}.`,
          );
        }
        if (reconciled.demotedCriteria.length > 0) {
          diagnostics.push(
            `Demoted ${reconciled.demotedCriteria.length} verified acceptance criterion/criteria after offline workspace change: ${reconciled.demotedCriteria.join(", ")}.`,
          );
        }
        // V132-14: reconcile persisted task context evidence freshness against live files, branch, and workspace identity.
        const ctxReconciled = reconcileContextFreshness(state.objective, effectiveWs);
        if (ctxReconciled.invalidatedIds.length > 0) {
          diagnostics.push(
            `Marked ${ctxReconciled.invalidatedIds.length} repository context evidence item(s) stale after offline/branch change: ${ctxReconciled.invalidatedIds.slice(0, 8).join(", ")}.`,
          );
        }
      } catch (err: any) {
        diagnostics.push(`Could not reconcile objective validation staleness on disk: ${err?.message ?? String(err)}`);
      }
    }

    // 5. Authority Invariance: Historical authority is NOT resurrected.
    // Live execution is governed strictly by current runtime configuration.

    // 6. Persist the reconciled state atomically
    // A recovered record may describe a worktree that has since been removed (an inactive binding): persisting the
    // reconciled state must not require that worktree to still be registered.
    this.saveTaskState(state, recoveryWorkspacePaths, { historical: true });

    // Keep historical receipts in the envelope, but expose only a passing receipt
    // that names the candidate successfully reconciled against the effective workspace.
    const activeValidationReceipt = candidateStatus === "consistent"
      ? [...state.validationReceipts].reverse().find(receipt => receipt.status === "PASSED" && receipt.candidateId === state.candidateId)
      : undefined;

    return {
      success: true,
      state,
      obligationRecordPresent,
      interrupted,
      interruptedOperation: interruptedOp,
      worktreeStatus,
      candidateStatus,
      invalidatedReceiptCount,
      ...(activeValidationReceipt ? { activeValidationReceipt } : {}),
      reconstructedStateSummary: {
        milestonesRecovered: (state.milestones || []).length,
        planPhasesRecovered: (state.activePlan || []).length,
        messagesRecovered: (state.messages || []).length,
        ephemeralPidsCleared: true,
        authorityResurrected: false,
      },
      diagnostics,
    };
  }

  /**
   * Lists all persisted tasks, optionally filtered by workspace.
   */
  public listTasks(options?: { workspace?: string }): Array<{
    taskId: string;
    sessionId: string;
    title: string;
    updatedAt: string;
    workspacePath: string;
    status: TaskLifecycleStatus;
    milestoneCount: number;
    mtime: number;
  }> {
    if (!fs.existsSync(this.baseDir)) return [];
    return withStateStoreGuard(this.baseDir, () => this.listTasksLocked(options));
  }

  private listTasksLocked(options?: { workspace?: string }): Array<{
    taskId: string;
    sessionId: string;
    title: string;
    updatedAt: string;
    workspacePath: string;
    status: TaskLifecycleStatus;
    milestoneCount: number;
    mtime: number;
  }> {
    const files = fs.readdirSync(this.baseDir).filter(isTaskStateRecordFile);
    const results: Array<{
      taskId: string;
      sessionId: string;
      title: string;
      updatedAt: string;
      workspacePath: string;
      status: TaskLifecycleStatus;
      milestoneCount: number;
      mtime: number;
    }> = [];

    for (const file of files) {
      const fullPath = path.join(this.baseDir, file);
      const cleanId = file.replace(/\.json$/, "");
      try {
        const stat = fs.statSync(fullPath);
        const content = fs.readFileSync(fullPath, "utf-8");
        const data = JSON.parse(content);
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          throw new CorruptStateError(cleanId, "State file does not contain a JSON object", this.quarantineFile(fullPath));
        }
        results.push({
          taskId: data.taskId || data.id || cleanId,
          sessionId: data.sessionId || data.id || cleanId,
          title: data.title || "Untitled Task",
          updatedAt: data.updatedAt || stat.mtime.toISOString(),
          workspacePath: data.workspacePath || data.workspace || "~",
          status: data.status || "pending",
          milestoneCount: Array.isArray(data.milestones) ? data.milestones.length : 0,
          mtime: stat.mtimeMs,
        });
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new CorruptStateError(cleanId, "JSON parse error", this.quarantineFile(fullPath));
        }
        throw error;
      }
    }

    results.sort((a, b) => {
      const timeA = new Date(a.updatedAt).getTime();
      const timeB = new Date(b.updatedAt).getTime();
      if (!Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA !== timeB) {
        return timeB - timeA;
      }
      return b.mtime - a.mtime;
    });

    if (options?.workspace) {
      const targetWorkspace = path.resolve(options.workspace);
      return results.filter((t) => {
        try {
          return path.resolve(t.workspacePath) === targetWorkspace;
        } catch {
          return t.workspacePath === options.workspace;
        }
      });
    }

    return results;
  }

  /**
   * Quarantines a corrupt state file by renaming it to .corrupt-<timestamp> (REQ-PER-104).
   * Corrupt state is never deleted.
   */
  public quarantineFile(filePath: string): string {
    const timestamp = Date.now();
    const quarantinePath = `${filePath}.corrupt-${timestamp}`;
    try {
      if (fs.existsSync(filePath)) {
        fs.renameSync(filePath, quarantinePath);
      }
      return quarantinePath;
    } catch {
      return filePath;
    }
  }

  /**
   * Migrates and validates the worktree binding with the shared rules in state_schema.ts: records without `kind` are
   * task bindings (version 1); corruption quarantines the file; a newer binding version fails closed.
   */
  private normalizeWorktreeBinding(state: DurableTaskState, taskId: string, record: StoredTaskRecord): void {
    if (!state.worktreeBinding) return;
    const problem = normalizeWorktreeBinding(state.worktreeBinding);
    if (!problem) return;
    if (problem.problem === "unsupported") throw new UnsupportedSchemaVersionError(problem.version, WORKTREE_BINDING_VERSION, "binding");
    throw new CorruptStateError(taskId, problem.reason, this.quarantineFile(record.filePath));
  }

  /**
   * Safely migrates legacy session files (schemaVersion 0 or undefined) into the complete DurableTaskState envelope.
   * Forward-only migration with a pre-migration backup copy (REQ-PER-106).
   */
  private migrateIfLegacy(raw: any, fallbackId: string): DurableTaskState {
    const { messageLog: _messageLog, ...fields } = raw;
    if (raw.taskId && raw.schemaVersion >= 1) {
      // Preserve every v1 envelope field; rebuilding only the legacy subset
      // would discard objectives, findings, operation state and recovery data.
      return { ...fields, schemaVersion: CURRENT_STATE_SCHEMA_VERSION } as DurableTaskState;
    }

    const taskId = raw.taskId || raw.id || fallbackId;
    const sessionId = raw.sessionId || raw.id || fallbackId;
    const workspacePath = raw.workspacePath || raw.workspace || process.cwd();

    const migrated: DurableTaskState = {
      ...fields,
      schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
      taskId,
      sessionId,
      id: sessionId,
      title: raw.title || "Migrated Task",
      workspacePath,
      workspace: workspacePath,
      model: raw.model || "default",
      createdAt: raw.createdAt || new Date().toISOString(),
      updatedAt: raw.updatedAt || new Date().toISOString(),
      status: raw.status || "completed",
      activePlan: Array.isArray(raw.activePlan) ? raw.activePlan : [],
      milestones: Array.isArray(raw.milestones) ? raw.milestones : [],
      worktreeBinding: raw.worktreeBinding || null,
      candidateId: raw.candidateId || null,
      candidateIdentity: raw.candidateIdentity || null,
      validationReceipts: Array.isArray(raw.validationReceipts) ? raw.validationReceipts : [],
      currentOperation: raw.currentOperation || null,
      messages: Array.isArray(raw.messages) ? raw.messages : [],
      durableNotes: Array.isArray(raw.durableNotes) ? raw.durableNotes : undefined,
      compactionProvenance: raw.compactionProvenance || null,
      cognitiveRouting: raw.cognitiveRouting || undefined,
      tokenStats: raw.tokenStats || undefined,
    };

    return migrated;
  }
}

function taskLifecycleProblem(state: DurableTaskState): string | undefined {
  // OperationStore keeps its separate operation lifecycle in the same durable envelope.
  if (state.operation === undefined && !TASK_LIFECYCLE_STATUSES.has(state.status)) {
    return `Task has an invalid lifecycle status (${String(state.status)})`;
  }
  if (state.activePlan !== undefined) {
    if (!Array.isArray(state.activePlan)) return "Task activePlan is not an array";
    for (let index = 0; index < state.activePlan.length; index++) {
      const phase = state.activePlan[index];
      if (!phase || typeof phase !== "object" || !PLAN_PHASE_STATUSES.has(phase.status)) {
        return `Task activePlan[${index}] has an invalid status (${String(phase?.status)})`;
      }
    }
  }
  if (state.loop !== undefined && state.loop !== null) {
    const problem = durableLoopStateProblem(state.loop);
    if (problem) return problem;
  }
  return undefined;
}

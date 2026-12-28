/** Durable operation storage and per-operation process locks. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { credentialStorageHome } from "../client.js";
import { AccountIdentityError, createOperationAccountIdentity, isLegacyCredentialFingerprint, type OperationAccountIdentity } from "./account_identity.js";
import type { DurableOperationState, QualityChangeRecord } from "./operation.js";
import { assertRecognizedRemoteSchema, CURRENT_OPERATION_SCHEMA_VERSION, REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION, hasFrozenQualityReviewContext, InvalidOperationStateError, LEGACY_OPERATION_SCHEMA_VERSION, migrateOperationState, needsMigrationBackup, UnsupportedOperationSchemaError, validateOperationState } from "./operation_schema.js";
import { assertRemoteExecutionEvolution, isRemoteExecutionTransition } from "./remote_execution_store.js";
import { qualityReviewerRoleName } from "./roles.js";
import { writePrivateFile } from "./durable_file.js";
import { CURRENT_STATE_SCHEMA_VERSION, DurableStateManager, type DurableTaskState, UnsupportedSchemaVersionError } from "./state.js";
import { WorkspacePath } from "./workspace_path.js";
import { reportOperationDiagnostic, type OperationDiagnosticHandler } from "./operation_runner_diagnostics.js";
import { acquireFileGuard, releaseFileGuard, type FileGuard } from "./file_guard.js";
import { withStateStoreGuard } from "./state_store_guard.js";
import { redactTaskStateForPersistence } from "./persistence_protection.js";
import { processRunning, processStartTicks } from "./process_identity.js";
import { validateGoalRecord, type GoalRecord } from "../goal_reducer.js";
import { validateGoalProgressState, type GoalProgressState } from "./goal_progress.js";

/** Older builds wrote goal journals beside the operation. Read them until the first migrated write. */
type LegacyGoalFields = DurableTaskState & { goalJournal?: GoalRecord | null; goalProgress?: GoalProgressState | null };

function readGoalJournalField(state: DurableTaskState): GoalRecord | null {
  const payload = state.operation?.goalPayload;
  if (payload !== undefined) {
    if (!payload || payload.version !== 1 || !payload.journal || !Object.hasOwn(payload, "progress")) throw new Error("Invalid goal payload");
    return payload.journal;
  }
  return (state as LegacyGoalFields).goalJournal ?? null;
}

function readGoalProgressField(state: DurableTaskState): GoalProgressState | null {
  if (state.operation?.goalPayload !== undefined) {
    readGoalJournalField(state);
    return state.operation.goalPayload.progress;
  }
  return (state as LegacyGoalFields).goalProgress ?? null;
}

function writeGoalFields(state: DurableTaskState, journal: GoalRecord | null, progress: GoalProgressState | null): void {
  if (!state.operation) throw new Error("Goal state requires an operation document");
  if (journal) state.operation = { ...state.operation, goalPayload: { version: 1, journal, progress } };
  else delete state.operation.goalPayload;
  delete (state as LegacyGoalFields).goalJournal;
  delete (state as LegacyGoalFields).goalProgress;
}

function writeGoalJournalField(state: DurableTaskState, journal: GoalRecord | null): void {
  writeGoalFields(state, journal, readGoalProgressField(state));
}

function writeGoalProgressField(state: DurableTaskState, progress: GoalProgressState | null): void {
  writeGoalFields(state, readGoalJournalField(state), progress);
}

// ---------------------------------------------------------------- persistence

const LIFECYCLE: Record<DurableOperationState["status"], DurableTaskState["status"]> = {
  RUNNING: "in_progress",
  WAITING: "in_progress",
  BLOCKED: "in_progress",
  PAUSED: "in_progress",
  COMPLETE: "completed",
  CANCELLED: "interrupted",
};

export type QualityChangeEvidenceAppend = {
  checkRuns?: QualityChangeRecord["checkRuns"];
  reviewRuns?: QualityChangeRecord["reviewRuns"];
  findingDispositions?: QualityChangeRecord["findingDispositions"];
  deliveryAttempts?: QualityChangeRecord["deliveryAttempts"];
};

function qualityAppendIdentity(kind: keyof QualityChangeEvidenceAppend, value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${kind} evidence item.`);
  const record = value as Record<string, unknown>;
  const id = kind === "findingDispositions" ? record.dispositionId
    : kind === "deliveryAttempts" ? record.attemptId : record.runId;
  if (typeof id !== "string" || !id) throw new Error(`Invalid ${kind} evidence identity.`);
  return id;
}

function isPendingReviewSettlement(before: unknown, after: unknown): boolean {
  if (!before || typeof before !== "object" || Array.isArray(before)
      || !after || typeof after !== "object" || Array.isArray(after)) return false;
  const prior = before as Record<string, unknown>;
  const next = after as Record<string, unknown>;
  if (prior.outcome !== "PENDING" || typeof next.outcome !== "string" || next.outcome === "PENDING") return false;
  const immutableFields = ["runId", "role", "invocationId", "provider", "model", "promptSha256", "instructionsSha256", "bindingSha256", "startedAt"];
  const pendingFields = [...immutableFields, "outcome"];
  const allowedFields = new Set([...pendingFields, "completedAt", "report", "reportSha256", "legacy", "failureReason"]);
  if (Object.keys(prior).length !== pendingFields.length || pendingFields.some((field) => !(field in prior))
      || Object.keys(next).some((field) => !allowedFields.has(field))) return false;
  if (immutableFields.some((field) => !isDeepStrictEqual(prior[field], next[field]))) return false;
  return !("completedAt" in prior) && !("report" in prior) && !("reportSha256" in prior)
    && !("legacy" in prior) && !("failureReason" in prior);
}

function isPendingQualityCheckSettlement(before: unknown, after: unknown): boolean {
  if (!before || typeof before !== "object" || Array.isArray(before)
      || !after || typeof after !== "object" || Array.isArray(after)) return false;
  const prior = before as Record<string, unknown>;
  const next = after as Record<string, unknown>;
  if (prior.outcome !== "PENDING" || typeof next.outcome !== "string" || next.outcome === "PENDING") return false;
  const immutableFields = ["runId", "checkId", "required", "applicability", "applicabilityReason", "command", "workingDirectory", "configurationSha256", "tool", "toolVersion", "startedAt"];
  const pendingFields = immutableFields.filter((field) => field in prior).concat("outcome");
  const allowedFields = new Set([...pendingFields, "completedAt", "exitCode", "outputSha256", "failureReason"]);
  if (Object.keys(prior).length !== pendingFields.length || pendingFields.some((field) => !(field in prior))
      || Object.keys(next).some((field) => !allowedFields.has(field))) return false;
  if (immutableFields.some((field) => !isDeepStrictEqual(prior[field], next[field]))) return false;
  return !("completedAt" in prior) && !("exitCode" in prior) && !("outputSha256" in prior) && !("failureReason" in prior);
}

function isAppendOnlyValue(key: typeof QUALITY_EVIDENCE_COLLECTIONS[number], before: unknown, after: unknown): boolean {
  return isDeepStrictEqual(before, after)
    || (key === "checkRuns" && isPendingQualityCheckSettlement(before, after))
    || (key === "reviewRuns" && isPendingReviewSettlement(before, after));
}

const QUALITY_EVIDENCE_COLLECTIONS = ["checkRuns", "reviewRuns", "findingDispositions", "deliveryAttempts"] as const;

/**
 * Quality evidence is append-only within an operation snapshot. This is an
 * accidental-rewrite guard, not tamper evidence: callers that can replace the
 * entire state file remain outside the store's trust boundary.
 */
function assertQualityEvidenceAppendOnly(existing: DurableOperationState, next: DurableOperationState): void {
  if (existing.git?.verificationChecks !== undefined
      && !isDeepStrictEqual(existing.git.verificationChecks, next.git?.verificationChecks)) {
    throw new Error("An operation's accepted verification checks cannot be changed or removed.");
  }
  if (existing.git?.verificationPolicyAdoption !== undefined
      && !isDeepStrictEqual(existing.git.verificationPolicyAdoption, next.git?.verificationPolicyAdoption)) {
    throw new Error("An operation's verifier policy adoption record cannot be changed or removed.");
  }
  const nextById = new Map(next.qualityChanges.map((change) => [change.binding.changeId, change]));
  for (const prior of existing.qualityChanges) {
    const current = nextById.get(prior.binding.changeId);
    if (!current) throw new Error(`Quality change '${prior.binding.changeId}' cannot be removed from an operation.`);
    if (!isDeepStrictEqual(current.binding, prior.binding) || current.formatVersion !== prior.formatVersion) {
      throw new Error(`Quality change '${prior.binding.changeId}' binding cannot be rewritten.`);
    }
    for (const key of QUALITY_EVIDENCE_COLLECTIONS) {
      const before = prior[key] as unknown[];
      const after = current[key] as unknown[];
      if (after.length < before.length || before.some((item, index) => !isAppendOnlyValue(key, item, after[index]))) {
        throw new Error(`Quality change '${prior.binding.changeId}' ${key} must be append-only.`);
      }
    }
  }
}

/** Operations are durable tasks: the same atomic, workspace-bound task store that turn recovery uses. */
export class OperationStore {
  private readonly onDiagnostic?: OperationDiagnosticHandler;
  readonly manager: DurableStateManager;
  private readonly workspace: WorkspacePath;
  private readonly accountIdentityHome: string;

  /** `baseDir` defaults to the task store turn recovery uses (~/.nexus/tasks). */
  constructor(workspace: string, baseDir?: string, accountIdentityHome = credentialStorageHome(), onDiagnostic?: OperationDiagnosticHandler) {
    this.onDiagnostic = onDiagnostic;
    this.workspace = WorkspacePath.fromSelectedWorkspace(path.resolve(workspace));
    this.manager = new DurableStateManager({ ...(baseDir ? { baseDir } : {}), workspacePaths: [this.workspace] });
    this.accountIdentityHome = accountIdentityHome;
  }

  private preflightFutureVersion(id: string): void {
    withStateStoreGuard(this.manager.getBaseDir(), () => {
      const version = this.manager.readRawOperationSchemaVersion(id);
      if (typeof version === "number" && Number.isInteger(version) && version > REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION) {
        throw new UnsupportedOperationSchemaError(version);
      }
      if (version === REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION) {
        const raw = JSON.parse(fs.readFileSync(this.manager.getStateFilePath(id), "utf8"));
        assertRecognizedRemoteSchema(raw.operation);
      }
    });
  }

  has(id: string): boolean {
    return this.manager.hasTaskState(id);
  }

  save(
    op: DurableOperationState,
    objective?: NonNullable<DurableTaskState["objective"]>,
    goalJournal?: GoalRecord | null,
    goalProgress?: GoalProgressState | null,
  ): void {
    // Validate the previous revision and publish under the same store guard.
    // A concurrent save must not pass validation against an older snapshot.
    withStateStoreGuard(this.manager.getBaseDir(), () => this.saveLocked(op, objective, goalJournal, goalProgress));
  }

  /** Synchronous journal transactions share the publication guard with driver saves. */
  remoteTransaction<T>(work: () => T): T {
    return withStateStoreGuard(this.manager.getBaseDir(), work);
  }

  /** The driver owns scheduler fields. Remote transitions own their journal fields. */
  saveDriverProgress(op: DurableOperationState): void {
    this.remoteTransaction(() => {
      const current = this.load(op.id);
      if (current.nxeRemoteExecutions) {
        op.schemaVersion = 28;
        op.nxeRemoteExecutions = structuredClone(current.nxeRemoteExecutions);
      }
      this.save(op);
    });
  }

  private saveLocked(
    op: DurableOperationState,
    objective?: NonNullable<DurableTaskState["objective"]>,
    goalJournal?: GoalRecord | null,
    goalProgress?: GoalProgressState | null,
  ): void {
    const remoteTransition = isRemoteExecutionTransition(op);
    this.preflightFutureVersion(op.id);
    validateOperationState(op);
    // This holds for every writer: an ordinary resume can open a record that has remote executions.
    if (op.status === "COMPLETE" && op.nxeRemoteExecutions?.length)
      throw new Error("Remote execution requires independently verified completion");
    op = migrateLegacyAccountIdentities(op, createOperationAccountIdentity(this.accountIdentityHome));
    const existing = this.manager.hasTaskState(op.id) ? this.manager.loadTaskState(op.id) : undefined;
    let journal = existing ? readGoalJournalField(existing) : null;
    if (goalJournal !== undefined) {
      if (goalJournal === null) journal = null;
      else {
        const validated = validateGoalRecord(goalJournal);
        if (!validated.ok) throw new Error(`Invalid goal journal for '${op.id}': ${validated.errors[0]?.message ?? "validation failed"}`);
        journal = validated.record;
      }
    }
    let progress = existing ? readGoalProgressField(existing) : null;
    if (goalProgress !== undefined) {
      if (goalProgress === null) progress = null;
      else {
        const validated = validateGoalProgressState(goalProgress);
        if (!validated.ok) throw new Error(`Invalid goal progress for '${op.id}': ${validated.reason}`);
        progress = validated.state;
      }
    }
    // A newer operation document is never overwritten by an older build. Writing over it would destroy the only copy
    // a later build can read, which is exactly what the load gate refuses to do.
    const onDisk = existing?.operation?.schemaVersion;
    if (typeof onDisk === "number" && onDisk > REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION) throw new UnsupportedOperationSchemaError(onDisk);
    if (existing?.operation) {
      // Compare current schema shapes so an additive migration does not look
      // like evidence removal or rewriting.
      assertQualityEvidenceAppendOnly(migrateOperationState(existing.operation), op);
      if (onDisk === REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION && op.schemaVersion !== REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION) {
        throw new Error("Remote execution schema cannot be downgraded");
      }
      assertRemoteExecutionEvolution(migrateOperationState(existing.operation), op, remoteTransition);
    }
    // A v1.0.0 operation document is upgraded by this write. Keep the record this build cannot re-create, once,
    // before the first v2 write, so an operator can diff or restore it. The envelope's own migration backup is a
    // different file and a different concern.
    if (existing?.operation && (needsMigrationBackup(onDisk) || onDisk !== op.schemaVersion)) {
      this.backupBeforeMigration(op.id, typeof onDisk === "number" ? onDisk : LEGACY_OPERATION_SCHEMA_VERSION);
    }
    const state: DurableTaskState = {
      schemaVersion: 1,
      taskId: op.id,
      sessionId: op.id,
      id: op.id,
      title: `Operation: ${op.objective.slice(0, 80)}`,
      workspacePath: this.workspace.value,
      workspace: this.workspace.value,
      createdAt: existing?.createdAt ?? op.createdAt,
      updatedAt: op.updatedAt,
      status: LIFECYCLE[op.status],
      activePlan: op.units.map((u) => ({ name: u.title, status: u.status === "COMPLETE" ? "completed" : u.status === "RUNNING" ? "in_progress" : "pending", detail: u.status })),
      milestones: existing?.milestones ?? [],
      // Goals keep their immutable objective and requirement ledger in this same durable task record.
      // Operation transitions must not erase it when the operation snapshot is rewritten.
      objective: objective ?? existing?.objective ?? null,
      validationReceipts: [],
      messages: [],
      currentOperation: null,
      operation: { ...op },
    };
    writeGoalFields(state, journal, progress);
    this.manager.saveTaskState(state, [this.workspace]);
  }

  private migrateGoalDocument(state: DurableTaskState): void {
    if (!state.operation) throw new Error("Goal state requires an operation document");
    const version = state.operation.schemaVersion;
    if (needsMigrationBackup(version)) {
      this.backupBeforeMigration(state.taskId, version ?? LEGACY_OPERATION_SCHEMA_VERSION);
      state.operation = migrateOperationState(state.operation);
    }
  }

  /** The durable GOAL1 journal for an operation, or undefined for a legacy goal. A corrupt journal fails closed. */
  loadGoalJournal(id: string): GoalRecord | undefined {
    const state = this.manager.loadTaskState(id, this.workspace.value, [this.workspace]);
    const raw = readGoalJournalField(state);
    if (raw === null) return undefined;
    const validated = validateGoalRecord(raw);
    if (!validated.ok) throw new Error(`Goal ${id} journal is invalid: ${validated.errors[0]?.path ?? ""} ${validated.errors[0]?.message ?? "validation failed"}`.trim());
    return validated.record;
  }

  /** Persist one validated reducer transition. Callers hold the operation lock (or are the only initial writer). */
  saveGoalJournal(id: string, journal: GoalRecord): GoalRecord {
    const validated = validateGoalRecord(journal);
    if (!validated.ok) throw new Error(`Refusing to persist invalid goal journal for '${id}': ${validated.errors[0]?.path ?? ""} ${validated.errors[0]?.message ?? "validation failed"}`.trim());
    // A remote transition may be saved between this load and save by another process.
    return this.remoteTransaction(() => {
      const state = this.manager.loadTaskState(id, this.workspace.value, [this.workspace]);
      this.migrateGoalDocument(state);
      const previous = readGoalJournalField(state);
      if (previous && (previous.contract.goalId !== id || previous.contract.planDigest !== validated.record.contract.planDigest
          || validated.record.revision < previous.revision
          || (validated.record.revision === previous.revision && !isDeepStrictEqual(previous, validated.record))))
        throw new Error("Goal journal identity or revision changed");
      writeGoalJournalField(state, validated.record);
      this.manager.saveTaskState(state, [this.workspace]);
      return validated.record;
    });
  }

  /** The durable GOAL2 progress state for an operation, or undefined for a legacy goal. A corrupt state fails closed. */
  loadGoalProgress(id: string): GoalProgressState | undefined {
    const state = this.manager.loadTaskState(id, this.workspace.value, [this.workspace]);
    const raw = readGoalProgressField(state);
    if (raw === null) return undefined;
    const validated = validateGoalProgressState(raw);
    if (!validated.ok) throw new Error(`Goal ${id} progress state is invalid: ${validated.reason}`);
    return validated.state;
  }

  /** Persist one validated GOAL2 progress transition. Callers hold the operation lock. */
  saveGoalProgress(id: string, progress: GoalProgressState): GoalProgressState {
    const validated = validateGoalProgressState(progress);
    if (!validated.ok) throw new Error(`Refusing to persist invalid goal progress for '${id}': ${validated.reason}`);
    // A remote transition may be saved between this load and save by another process.
    return this.remoteTransaction(() => {
      const state = this.manager.loadTaskState(id, this.workspace.value, [this.workspace]);
      this.migrateGoalDocument(state);
      if (validated.state.goalId !== id) throw new Error("Goal progress identity mismatch");
      writeGoalProgressField(state, validated.state);
      this.manager.saveTaskState(state, [this.workspace]);
      return validated.state;
    });
  }

  /** Atomically publish the sealed journal with the updated objective ledger in one task-state write. */
  saveGoalSeal(id: string, journal: GoalRecord, objective: NonNullable<DurableTaskState["objective"]>): GoalRecord {
    const validated = validateGoalRecord(journal);
    if (!validated.ok) throw new Error(`Refusing to persist invalid goal seal for '${id}': ${validated.errors[0]?.path ?? ""} ${validated.errors[0]?.message ?? "validation failed"}`.trim());
    // A remote transition may be saved between this load and save by another process.
    return this.remoteTransaction(() => {
      const state = this.manager.loadTaskState(id, this.workspace.value, [this.workspace]);
      state.objective = objective;
      this.migrateGoalDocument(state);
      const previous = readGoalJournalField(state);
      if (previous && (previous.contract.goalId !== id || previous.contract.planDigest !== validated.record.contract.planDigest
          || validated.record.revision < previous.revision
          || (validated.record.revision === previous.revision && !isDeepStrictEqual(previous, validated.record))))
        throw new Error("Goal journal identity or revision changed");
      writeGoalJournalField(state, validated.record);
      this.manager.saveTaskState(state, [this.workspace]);
      return validated.record;
    });
  }

  /**
   * Create one per-change quality record under the operation lock. Repeating the same write is safe; reusing a
   * change ID for different evidence fails closed. The operation file remains a snapshot, not a tamper-evident log.
   */
  createQualityChange(operationId: string, record: QualityChangeRecord): QualityChangeRecord {
    if (!hasFrozenQualityReviewContext(record.binding)) {
      throw new Error(`Quality change '${record.binding.changeId}' requires a complete frozen repository review context.`);
    }
    const release = this.acquire(operationId);
    try {
      const operation = this.load(operationId);
      const existing = operation.qualityChanges.find((candidate) => candidate.binding.changeId === record.binding.changeId);
      if (existing) {
        if (!isDeepStrictEqual(existing, record)) throw new Error(`Quality change '${record.binding.changeId}' already exists with different evidence.`);
        return existing;
      }
      const sourceUnit = operation.units.find((unit) => unit.id === record.binding.sourceUnitId);
      const criteriaMatchSource = Boolean(sourceUnit
        && qualityReviewerRoleName(sourceUnit.role) === undefined
        && sourceUnit.acceptanceCriteria?.length
        && sourceUnit.acceptanceCriteria.length === record.binding.acceptanceCriteria?.length
        && sourceUnit.acceptanceCriteria.every((criterion, index) => criterion === record.binding.acceptanceCriteria?.[index]));
      if (!criteriaMatchSource) {
        throw new Error(`Quality change '${record.binding.changeId}' acceptance criteria must match the declared criteria on its non-review source unit.`);
      }
      operation.qualityChanges.push(record);
      this.save(operation);
      const persisted = this.load(operationId).qualityChanges.find((candidate) => candidate.binding.changeId === record.binding.changeId);
      if (!persisted || !isDeepStrictEqual(persisted, record)) throw new Error(`Quality change '${record.binding.changeId}' did not persist exactly.`);
      return persisted;
    } finally {
      release();
    }
  }

  /**
   * Append evidence without allowing an existing item or binding to be rewritten. Exact retries are idempotent,
   * while an identity collision with different content is rejected. The operation lock coordinates this API with
   * execution paths that hold the same lock; direct callers of `save()` and external edits remain outside this
   * guarantee, and the underlying operation file is still a rewriteable snapshot.
   */
  appendQualityChangeEvidence(operationId: string, changeId: string, additions: QualityChangeEvidenceAppend): QualityChangeRecord {
    const release = this.acquire(operationId);
    try {
      const operation = this.load(operationId);
      const change = operation.qualityChanges.find((candidate) => candidate.binding.changeId === changeId);
      if (!change) throw new Error(`Quality change '${changeId}' does not exist.`);
      const keys = ["checkRuns", "reviewRuns", "findingDispositions", "deliveryAttempts"] as const;
      if (!keys.some((key) => (additions[key]?.length ?? 0) > 0)) throw new Error("At least one quality evidence item is required.");

      let changed = false;
      for (const key of keys) {
        const current = change[key] as unknown[];
        for (const item of additions[key] ?? []) {
          const id = qualityAppendIdentity(key, item);
          const sameKind = current.find((candidate) => qualityAppendIdentity(key, candidate) === id);
          const otherRun = key === "checkRuns"
            ? change.reviewRuns.find((candidate) => candidate.runId === id)
            : key === "reviewRuns" ? change.checkRuns.find((candidate) => candidate.runId === id) : undefined;
          const existing = sameKind ?? otherRun;
          if (existing) {
            if (!isDeepStrictEqual(existing, item)) {
              if (!(key === "reviewRuns" && isPendingReviewSettlement(existing, item))
                  && !(key === "checkRuns" && isPendingQualityCheckSettlement(existing, item))) {
                throw new Error(`Quality evidence identity '${id}' already exists with different content.`);
              }
              const index = current.indexOf(existing);
              current[index] = item;
              changed = true;
            }
            continue;
          }
          current.push(item);
          changed = true;
        }
      }
      if (!changed) return change;
      this.save(operation);
      const persisted = this.load(operationId).qualityChanges.find((candidate) => candidate.binding.changeId === changeId);
      if (!persisted || keys.some((key) => (additions[key] ?? []).some((item) => {
        const id = qualityAppendIdentity(key, item);
        return !(persisted[key] as unknown[]).some((candidate) => qualityAppendIdentity(key, candidate) === id && isDeepStrictEqual(candidate, item));
      }))) throw new Error(`Quality evidence append for '${changeId}' did not persist exactly.`);
      return persisted;
    } finally {
      release();
    }
  }

  load(id: string): DurableOperationState {
    this.preflightFutureVersion(id);
    const state = this.manager.loadTaskState(id, this.workspace.value, [this.workspace]);
    if (!state.operation) throw new Error(`Task ${id} is not an operation`);
    let migrated: DurableOperationState;
    try {
      migrated = migrateOperationState(state.operation);
    } catch (error) {
      if (!(error instanceof InvalidOperationStateError)) throw error;
      // Structurally invalid is the operation-document analogue of an unparseable envelope: quarantine it and report
      // where it went, rather than leaving a record that will keep failing every later load.
      const quarantined = this.manager.quarantineFile(this.manager.getStateFilePath(id));
      throw new Error(`Operation ${id} is invalid: ${error.message} (quarantined to ${quarantined})`);
    }
    return migrateLegacyAccountIdentities(migrated, createOperationAccountIdentity(this.accountIdentityHome));
  }

  /** Replay-only read: migrate and protect in memory under the store guard, never publish or quarantine the record. */
  loadForReplay(id: string): DurableOperationState {
    return withStateStoreGuard(this.manager.getBaseDir(), () => {
      const raw = JSON.parse(fs.readFileSync(this.manager.getStateFilePath(id), "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Task ${id} is invalid`);
      const version = raw.schemaVersion ?? 0;
      if (typeof version === "number" && Number.isInteger(version) && version > CURRENT_STATE_SCHEMA_VERSION) {
        throw new UnsupportedSchemaVersionError(version);
      }
      if (!raw.operation) throw new Error(`Task ${id} is not an operation`);
      const opVersion = raw.operation.schemaVersion;
      if (typeof opVersion === "number" && Number.isInteger(opVersion) && opVersion > REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION) {
        throw new UnsupportedOperationSchemaError(opVersion);
      }
      const protectedRecord = redactTaskStateForPersistence(raw as DurableTaskState, [this.workspace]);
      return migrateOperationState(protectedRecord.operation);
    });
  }

  /** Replay-only listing with the same no-publication guarantee as loadForReplay. */
  listForReplay(): DurableOperationState[] {
    const ids = withStateStoreGuard(this.manager.getBaseDir(), () =>
      fs.readdirSync(this.manager.getBaseDir())
        .filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -".json".length)),
    );
    const out: DurableOperationState[] = [];
    for (const id of ids) {
      try {
        out.push(this.loadForReplay(id));
      } catch (error) {
        if (error instanceof UnsupportedOperationSchemaError || error instanceof UnsupportedSchemaVersionError) throw error;
      }
    }
    return out;
  }

  /** Status/export callers migrate legacy IDs on disk only when they can hold the operation lock. */
  loadForInspection(id: string): DurableOperationState {
    let release: (() => void) | undefined;
    try {
      release = this.acquire(id);
    } catch (error) {
      if (!(error instanceof OperationLockedError)) throw error;
    }
    try {
      const operation = this.load(id);
      if (release) this.save(operation);
      return operation;
    } finally {
      release?.();
    }
  }

  list(): DurableOperationState[] {
    const out: DurableOperationState[] = [];
    for (const t of this.manager.listTasks()) {
      if (!t.title.startsWith("Operation: ")) continue;
      try {
        out.push(this.load(t.taskId));
      } catch (error) {
        // A record from a newer build is a real condition the operator must see, not a record to skip silently.
        if (error instanceof AccountIdentityError || error instanceof UnsupportedOperationSchemaError) throw error;
      }
    }
    return out;
  }

  /** Status/export listing persists each legacy migration only when its operation lock is available. */
  listForInspection(): DurableOperationState[] {
    const out: DurableOperationState[] = [];
    for (const task of this.manager.listTasks()) {
      if (!task.title.startsWith("Operation: ")) continue;
      try {
        out.push(this.loadForInspection(task.taskId));
      } catch (error) {
        if (error instanceof AccountIdentityError || error instanceof UnsupportedOperationSchemaError) throw error;
      }
    }
    return out;
  }

  /**
   * One driver per operation: a second process resuming it would execute its units twice. The lock names the
   * holder's pid; a lock whose holder on this host is gone is stale and taken over, and so is an unreadable lock
   * untouched for OPERATION_LOCK_UNREADABLE_GRACE_MS (its holder died mid-write). Takeover is serialised through a
   * kernel-owned guard and unlinks only the file that was judged stale, so two resumers cannot both take it.
   * Returns the release function.
   * Assumptions: the unreadable-lock rule compares the lock file's mtime with this process's clock, so it holds on one
   * host and one filesystem (NFS, or clock skew beyond the grace, can take a live lock over early). The stale takeover
   * depends on the native kernel `flock` binding; if locking is unavailable, stale recovery fails closed with a manual-removal message.
   */
  acquire(id: string): () => void {
    const lockPath = path.join(this.manager.getBaseDir(), `${id}.lock`);
    // The start time tells this holder from a later process that was given the same pid.
    const create = () => fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString(), startTicks: processStartTicks(process.pid) }), { flag: "wx" });
    const locked = (holder: { pid?: number; host?: string }) =>
      new OperationLockedError(`Operation ${id} is already being driven by pid ${holder.pid ?? "?"} on ${holder.host ?? "?"} (lock ${lockPath}).`);
    try {
      create();
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      const judged = this.judgeLock(lockPath);
      if (!judged.stale) throw locked(judged.holder);
      let guard: FileGuard | null;
      try {
        guard = acquireFileGuard(`${lockPath}.reclaim`, { label: "Operation lock reclaim guard" });
      } catch (guardError) {
        throw new OperationLockedError(`Operation ${id} has a stale lock at ${lockPath} that cannot be taken over safely here (${(guardError as Error).message}); remove it by hand once no nexus command is using this workspace.`);
      }
      if (!guard) throw locked(judged.holder);
      try {
        operationLockSeams.afterStaleCheck?.();
        const now = this.judgeLock(lockPath, false);
        if (!now.stale || now.ino !== judged.ino || now.mtimeNs !== judged.mtimeNs) throw locked(now.holder);
        fs.unlinkSync(lockPath);
        try {
          create();
        } catch (createError: any) {
          if (createError?.code === "EEXIST") throw locked({});
          throw createError;
        }
      } finally {
        releaseFileGuard(guard);
      }
    }
    return () => {
      try {
        if (JSON.parse(fs.readFileSync(lockPath, "utf-8")).pid === process.pid) fs.rmSync(lockPath, { force: true });
      } catch {
        reportOperationDiagnostic(this.onDiagnostic, "persistence", "lock_release_failed");
      }
    };
  }

  private judgeLock(lockPath: string, report = true): { stale: boolean; holder: { pid?: number; host?: string; at?: string; startTicks?: string }; ino?: bigint; mtimeNs?: bigint } {
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(lockPath, { bigint: true });
    } catch {
      return { stale: false, holder: {} };
    }
    let holder: { pid?: number; host?: string; at?: string; startTicks?: string } | undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
      if (parsed && typeof parsed === "object") holder = parsed;
    } catch {
      if (report) reportOperationDiagnostic(this.onDiagnostic, "persistence", "lock_read_failed");
    }
    const identity = { ino: stat.ino, mtimeNs: stat.mtimeNs };
    if (!holder) return { stale: Date.now() - Number(stat.mtimeNs / 1_000_000n) > OPERATION_LOCK_UNREADABLE_GRACE_MS, holder: {}, ...identity };
    // A lock written before this host last booted is stale even if its pid has since been reused.
    const beforeBoot = holder.at !== undefined && Date.parse(holder.at) < Date.now() - os.uptime() * 1000;
    // A live pid whose start time differs from the recorded one is another process: the holder is gone. A lock
    // without a start time (an older build wrote it), or a host where it cannot be read, is judged on the pid alone.
    const startedNow = holder.pid !== undefined && typeof holder.startTicks === "string" ? processStartTicks(holder.pid) : undefined;
    const reused = startedNow !== undefined && startedNow !== holder.startTicks;
    const stale = holder.host === os.hostname() && (beforeBoot || holder.pid === undefined || !processAlive(holder.pid) || reused);
    return { stale, holder, ...identity };
  }

  /** Returns the live lock holder for an operation, or undefined when there is no readable live lock by another process. */
  activeLock(id: string): { pid?: number; host?: string; at?: string } | undefined {
    const lockPath = path.join(this.manager.getBaseDir(), `${id}.lock`);
    const judged = this.judgeLock(lockPath, false);
    if (judged.stale || judged.holder.pid === undefined) return undefined;
    if (judged.holder.pid === process.pid) return undefined;
    return judged.holder;
  }

  /** Most recently updated operation in this workspace that can resume after restart. */
  /** The newest operation that was waiting or running. A paused one is released only when it is named. */
  latestResumable(): DurableOperationState | undefined {
    return this.list().find((op) => {
      if (op.status !== "WAITING" && op.status !== "RUNNING") return false;
      const journal = this.loadGoalJournal(op.id);
      return !journal || journal.status === "ACTIVE" || journal.status === "WAITING";
    });
  }

  /**
   * Keeps the record this build is about to upgrade, once. Refuses to overwrite an existing copy whose bytes differ:
   * an earlier migration already produced it, and silently replacing it would destroy the only v1 evidence.
   */
  private backupBeforeMigration(id: string, fromVersion: unknown): void {
    const record = path.join(this.manager.getBaseDir(), `${id}.json`);
    const backup = `${record}.pre-migration-v${String(fromVersion)}`;
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(record);
    } catch (error: any) {
      // The record was just read to decide this backup was needed; its absence is a real problem, not a reason to skip.
      throw new Error(`Operation ${id}: cannot read ${record} to keep a pre-migration copy (${String(error?.message ?? error)})`);
    }
    if (fs.existsSync(backup)) {
      const existing = fs.readFileSync(backup);
      if (!existing.equals(bytes)) {
        throw new Error(
          `Operation ${id}: cannot migrate the operation record because ${backup} already exists with different content. ` +
            `Move it aside to continue, or restore it to read the record with the build that wrote it.`,
        );
      }
      return;
    }
    writePrivateFile(backup, bytes, { durable: true, mode: 0o600 });
  }
}

const OPERATION_LOCK_UNREADABLE_GRACE_MS = 30_000;

/** Test seam: runs between judging a lock stale and taking it over. Not an extension point. */
export const operationLockSeams: { afterStaleCheck?: () => void } = {};

export class OperationLockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationLockedError";
  }
}

/** Re-key legacy short hashes without changing which resources share an account-scoped condition. */
export function migrateLegacyAccountIdentities(
  operation: DurableOperationState,
  identity: OperationAccountIdentity,
): DurableOperationState {
  // Schema-1 records do not retain whether an old 12-hex account value came
  // from the CLI label or the former credential hash. Preserve explicitly
  // marked labels; migrate unmarked 12-hex values as legacy credential IDs.
  const explicitAccounts = new Set(
    operation.resources.filter((resource) => resource.accountIdentitySource === "explicit" && resource.account).map((resource) => resource.account!),
  );
  const explicitAccountConditionKeys = new Set(
    operation.resources
      .filter((resource) => resource.accountIdentitySource === "explicit" && resource.account)
      .map((resource) => `${resource.provider}|account|${resource.account}`),
  );
  const migrated = new Map<string, string>();
  const replacement = (value: string): string => {
    if (explicitAccounts.has(value) || !isLegacyCredentialFingerprint(value)) return value;
    let mapped = migrated.get(value);
    if (!mapped) {
      mapped = identity.migrateLegacy(value, operation.id);
      migrated.set(value, mapped);
    }
    return mapped;
  };

  for (const resource of operation.resources) {
    if (resource.account) resource.account = replacement(resource.account);
  }
  for (const condition of operation.conditions) {
    if (condition.scope !== "account") continue;
    // Account labels are arbitrary strings and may themselves contain `|account|`; preserve the full key for
    // explicitly labeled resources instead of parsing the final delimiter as a structural boundary.
    if (explicitAccountConditionKeys.has(condition.key)) continue;
    const marker = "|account|";
    const markerAt = condition.key.lastIndexOf(marker);
    if (markerAt < 0) continue;
    const oldAccount = condition.key.slice(markerAt + marker.length);
    const newAccount = replacement(oldAccount);
    if (newAccount !== oldAccount) condition.key = `${condition.key.slice(0, markerAt + marker.length)}${newAccount}`;
  }
  return operation;
}

const processAlive = processRunning;

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomBytes } from "node:crypto";
import { ChatMessage } from "./types.js";
import {
  DurableTaskState,
  DurableStateManager,
  TaskRecoveryOptions,
  TaskRecoveryResult,
  CURRENT_STATE_SCHEMA_VERSION,
  WORKTREE_BINDING_VERSION,
  CorruptStateError,
  TaskStateReadError,
  UnsupportedSchemaVersionError,
  isTaskStateRecordFile,
} from "./core/state.js";
import { readWorktreeDestination, type WorktreeDestination } from "./core/state_schema.js";
import { withStateStoreGuard } from "./core/state_store_guard.js";
import { isValidSessionPersistenceId, readDeniedApprovalRecords, type DeniedApprovalRecord } from "./core/denied_approvals.js";
import { WorkspacePath } from "./core/workspace_path.js";
import { isManagedWorktreePath, isNamedWorktreePath, protectArchivedMessages } from "./core/persistence_protection.js";
import { auditCompaction, insertedBlockPresent, isCompactionRecord } from "./core/compaction_record.js";
import { appendLinesDurably, readArchiveLines, type ArchiveRead, ensurePrivateDir, writePrivateFile } from "./core/durable_file.js";
import { DEFAULT_RETENTION_MAX_SIZE_BYTES } from "./core/retention.js";
import { persistableEndpoint } from "./core/endpoint_identity.js";
import { WorktreeManager } from "./worktree.js";
import { buildSessionContextInventory, isContextInventorySnapshot, isInferenceContextManifest, markInterruptedInferenceManifestsUnknown, markPersistedContextFreshnessUnknown } from "./core/context_inventory.js";

const MAX_SESSION_ARCHIVE_SCAN_ENTRIES = 100_000;

function safeMtime(file: string): number | undefined {
  try { return fs.statSync(file).mtimeMs; } catch { return undefined; }
}

// Re-export core state primitives
export * from "./core/state.js";

export class AmbiguousSessionResumeError extends Error {
  public readonly prefix: string;
  public readonly candidates: string[];
  constructor(prefix: string, candidates: string[]) {
    super(`Ambiguous session ID prefix '${prefix}'. Matches: ${candidates.join(", ")}`);
    this.name = "AmbiguousSessionResumeError";
    this.prefix = prefix;
    this.candidates = candidates;
  }
}

export class SessionIdentityMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionIdentityMismatchError";
  }
}


/**
 * Upgraded SessionData envelope conforming to DurableTaskState (PERS-001..PERS-004).
 */
export interface SessionData extends DurableTaskState {
  activeGoal?: { version: 1; id: string };
  id: string;
  workspace: string;
  model: string;
  sandbox_mode?: "dangerously_bypassed";
  approvals_bypassed?: boolean;
  sessionAttachments?: Record<string, string>;
  settledTurns?: number;
}

export interface SessionIndexEntry {
  id: string;
  cleanId: string;
  title: string;
  updatedAt: string;
  workspace: string;
  messageCount: number;
  mtime: number;
  pinned?: boolean;
}

export interface SessionIndexData {
  version: 1;
  updatedAt: string;
  sessions: Record<string, SessionIndexEntry>;
}

/** Where interactive sessions are saved unless a directory is given. */
export function defaultSessionsDir(): string {  if (process.env.NEXUS_STATE_DIR) {
    return path.join(process.env.NEXUS_STATE_DIR, "sessions");
  }
  return path.join(os.homedir(), ".nexus", "sessions");
}

/** Cryptographically unpredictable base36 suffix; the length stays inside the
 *  egress classifier's session-id whitelist (session_\d{8}_\d{6}_[a-z0-9]{1,8}). */
function randomBase36Suffix(length: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let suffix = "";
  while (suffix.length < length) {
    for (const byte of randomBytes(length)) {
      // Rejection sampling keeps the base-36 mapping unbiased (36 * 7 = 252).
      if (byte >= 252) continue;
      if (suffix.length < length) suffix += alphabet[byte % 36];
    }
  }
  return suffix;
}

/**
 * The longest prefix of the first `n` messages that is a run of complete tool exchanges, checked from the first
 * message: the prefix stops before the first call left without all its results and before a result that answers
 * no call. A partial fork cuts here, because it cannot tell which later messages build on the broken exchange.
 */
function completeExchangePrefix(messages: ChatMessage[], n: number): number {
  const pending = new Set<string>();
  let end = 0;
  for (let i = 0; i < n; i++) {
    const message = messages[i];
    if (message.role === "tool") {
      if (!message.tool_call_id || !pending.delete(message.tool_call_id)) break;
    } else {
      if (pending.size) break;
      if (message.role === "assistant" && message.tool_calls) {
        for (const call of message.tool_calls) {
          if (typeof call?.id !== "string" || !call.id || pending.has(call.id)) return end;
          pending.add(call.id);
        }
      }
    }
    if (!pending.size) end = i + 1;
  }
  return end;
}

/**
 * A whole fork keeps the source as it is, as before: it drops only an unanswered exchange at the very end, which a
 * provider would reject. A call cancelled earlier and followed by later turns stays, as it does in the source.
 */
function trimUnansweredTail(messages: ChatMessage[]): number {
  let end = messages.length;
  while (end > 0) {
    let owner = end - 1;
    while (owner > 0 && messages[owner].role === "tool") owner--;
    const head = messages[owner];
    const calls = head.role === "assistant" ? head.tool_calls ?? [] : [];
    const answered = new Set(messages.slice(owner + 1, end).filter((x) => x.role === "tool").map((x) => x.tool_call_id));
    if (calls.every((c) => answered.has(c.id))) return end;
    end = owner;
  }
  return end;
}

function forkCompactionIds(history?: SessionData["history"] & { committedCompactions?: unknown }): string[] {
  for (const count of [history?.compactions, history?.archivedMessages]) {
    if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) {
      throw new Error("Cannot fork with invalid compaction history counts.");
    }
  }
  const ids = history?.committedCompactions;
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || !ids.every(id => typeof id === "string" && id.length) || new Set(ids).size !== ids.length) {
    throw new Error("Cannot fork with invalid committed compaction IDs.");
  }
  return ids;
}

function retainedCompactions(committed: string[], read: ArchiveRead<ChatMessage>, messages: ChatMessage[], whole: boolean): string[] {
  if (read.missingCompactions.length || read.unreadableLines) {
    throw new Error("Cannot fork with missing or unreadable compaction archive data.");
  }
  return committed.filter((c) => {
    const group = read.byCompaction?.get(c);
    if (!group) throw new Error("Cannot fork without the committed compaction archive.");
    const { record } = group;
    // Older archives lack a summary witness. They can be copied intact,
    // but a partial fork cannot prove which originals precede the cut.
    if (whole && record === undefined) return true;
    if (!isCompactionRecord(record) || auditCompaction(c, record, group.messages).status !== "ok") {
      throw new Error("Cannot verify the compaction archive for this fork.");
    }
    const block = record.inserted;
    if (whole && block === null) return true;
    if (!block || !Number.isSafeInteger(block.at) || block.at < 0 ||
        !Number.isSafeInteger(block.count) || block.count < 1 ||
        typeof block.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(block.sha256)) {
      throw new Error("Cannot determine the compaction summary boundary for this fork.");
    }
    return insertedBlockPresent(record, messages);
  });
}

/** The stored creation time, pin and lineage, each dropped when malformed so it never outranks a writer's good value. */
function wellFormedIdentity(record: DurableTaskState): DurableTaskState {
  const clean = { ...record } as SessionData;
  const isDate = (value: unknown) => typeof value === "string" && !Number.isNaN(Date.parse(value));
  if (!isDate(clean.createdAt)) delete (clean as Partial<SessionData>).createdAt;
  if (typeof clean.pinned !== "boolean") delete clean.pinned;
  const from = clean.forkedFrom;
  if (!(from && typeof from === "object" && typeof from.sessionId === "string" && from.sessionId.trim() &&
      Number.isSafeInteger(from.atMessage) && from.atMessage >= 1 && isDate(from.at))) delete clean.forkedFrom;
  return clean;
}

export class SessionManager {
  private static reservedPersistenceId(id: string): boolean {
    const clean = id.replace(/\.json$/, "");
    return clean === "index" || id.endsWith(".json") ||
      clean.endsWith(".diff-ledger") || clean.endsWith(".review-snapshot") || clean.endsWith(".review-ledger");
  }

  private static isSessionRecordFile(file: string): boolean {
    return isTaskStateRecordFile(file);
  }

  private sessionsDir: string;
  private stateManager: DurableStateManager;
  private readonly selectedWorkspace: (() => WorkspacePath) | undefined;
  private readonly maxArchivedHistoryBytes: number;

  constructor(customDir?: string, selectedWorkspace?: () => WorkspacePath, options: { maxArchivedHistoryBytes?: number } = {}) {
    this.sessionsDir = customDir || defaultSessionsDir();
    this.selectedWorkspace = selectedWorkspace;
    this.maxArchivedHistoryBytes = options.maxArchivedHistoryBytes ?? DEFAULT_RETENTION_MAX_SIZE_BYTES;
    if (!Number.isSafeInteger(this.maxArchivedHistoryBytes) || this.maxArchivedHistoryBytes < 0 || this.maxArchivedHistoryBytes > DEFAULT_RETENTION_MAX_SIZE_BYTES) {
      throw new Error(`Session archive byte limit must be an integer from 0 to ${DEFAULT_RETENTION_MAX_SIZE_BYTES}.`);
    }
    ensurePrivateDir(this.sessionsDir);
    this.stateManager = new DurableStateManager({ baseDir: this.sessionsDir });
    this.sessionsDir = this.stateManager.getBaseDir();
  }

  public getStateManager(): DurableStateManager {
    return this.stateManager;
  }

  public generateSessionId(): string {
    const d = new Date();
    const pad = (n: number) => n.toString().padStart(2, "0");
    const timestamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return `session_${timestamp}_${randomBase36Suffix(8)}`;
  }

  /**
   * Atomically saves session data conforming to the DurableTaskState envelope.
   */
  public saveSession(session: Partial<SessionData> & { id: string }, workspacePath?: WorkspacePath): void {
    return withStateStoreGuard(this.sessionsDir, () => this.saveSessionLocked(session, workspacePath));
  }

  /** Check ownership before admitting a goal, so a mismatch cannot leave an orphan operation. */
  public assertGoalWorkspace(id: string, workspace: string): void {
    withStateStoreGuard(this.sessionsDir, () => {
      const existing = this.loadSessionLocked(id);
      if (existing && path.resolve(existing.workspace) !== path.resolve(workspace)) throw new Error("Goal session workspace mismatch");
    });
  }

  /** Link an operation to its owning conversation. Forks deliberately omit this reference. */
  public linkGoal(id: string, workspace: string, goalId: string): void {
    withStateStoreGuard(this.sessionsDir, () => {
      const existing = this.loadSessionLocked(id);
      if (existing && path.resolve(existing.workspace) !== path.resolve(workspace)) throw new Error("Goal session workspace mismatch");
      this.saveSessionLocked(
        { ...(existing ?? {}), id, workspace, activeGoal: { version: 1, id: goalId } },
        undefined,
        WorkspacePath.fromSelectedWorkspace(workspace),
      );
    });
  }

  private saveSessionLocked(
    session: Partial<SessionData> & { id: string },
    workspacePath?: WorkspacePath,
    forkWorkspaceIdentity?: WorkspacePath,
  ): void {
    const selectedWorkspace = forkWorkspaceIdentity ?? this.currentSelectedWorkspace();
    if (workspacePath && (!selectedWorkspace || !selectedWorkspace.matches(workspacePath.value))) {
      throw new Error("Session workspace identity is not selected by the application");
    }
    const taskId = session.taskId || session.id;
    const sessionId = session.sessionId || session.id;
    if (SessionManager.reservedPersistenceId(session.id) || SessionManager.reservedPersistenceId(taskId)) {
      throw new Error(`Session id '${session.id}' conflicts with a reserved state metadata file`);
    }
    const workspace = session.workspace || session.workspacePath || process.cwd();
    // The same identity rule as loading: a record may name the main checkout while its worktree binding points at
    // the selected one. An unrelated checkout is refused here, before anything is read or written.
    const recordWorkspace = forkWorkspaceIdentity ?? this.workspacePathFromSessionFile(taskId);
    const identities = [selectedWorkspace, recordWorkspace].filter((identity, index, all): identity is WorkspacePath =>
      identity !== undefined && all.indexOf(identity) === index);
    if (selectedWorkspace) this.stateManager.setWorkspacePaths(identities);
    let previous: DurableTaskState | undefined;
    if (this.stateManager.hasTaskState(taskId)) {
      previous = wellFormedIdentity(this.stateManager.loadTaskState(taskId, undefined, selectedWorkspace ? identities : undefined));
    }
    // Facts about the session itself outlive writers: a writer's new creation time or empty pin does not replace them.
    const pinned = typeof session.pinned === "boolean" ? session.pinned : previous?.pinned;
    const forkedFrom = session.forkedFrom ?? previous?.forkedFrom;
    const now = new Date().toISOString();

    const activeGoal = session.activeGoal ?? (previous as SessionData | undefined)?.activeGoal;
    const fullState: SessionData = {
      ...(previous ?? {} as DurableTaskState),
      ...session,
      activeGoal: activeGoal?.version === 1 && /^goal-[a-f0-9-]+$/.test(activeGoal.id) ? activeGoal : undefined,
      schemaVersion: session.schemaVersion || previous?.schemaVersion || CURRENT_STATE_SCHEMA_VERSION,
      taskId,
      sessionId,
      id: sessionId,
      title: session.title || previous?.title || "Active Session",
      workspacePath: workspace,
      workspace,
      model: session.model || "default",
      ...((session.sandbox_mode === "dangerously_bypassed" || previous?.sandbox_mode === "dangerously_bypassed") ? { sandbox_mode: "dangerously_bypassed" as const, approvals_bypassed: true } : {}),
      ...(Number.isSafeInteger(session.settledTurns) && session.settledTurns! >= 0 ? { settledTurns: session.settledTurns } : {}),
      ...(session.sessionAttachments ? { sessionAttachments: Object.fromEntries(
        Object.entries(session.sessionAttachments).filter(([id, value]) =>
          /^[A-Za-z0-9_-]{1,128}$/.test(id) && typeof value === "string" && Buffer.byteLength(value) <= 65536
        ).slice(0, 256),
      ) } : {}),
      ...(session.endpoint ? { endpoint: persistableEndpoint(session.endpoint) } : {}),
      createdAt: previous?.createdAt || session.createdAt || now,
      updatedAt: now,
      status: session.status || previous?.status || "in_progress",
      activePlan: session.activePlan ?? previous?.activePlan ?? [],
      milestones: session.milestones ?? previous?.milestones ?? [],
      worktreeBinding: session.worktreeBinding !== undefined ? session.worktreeBinding : previous?.worktreeBinding ?? null,
      candidateId: session.candidateId !== undefined ? session.candidateId : previous?.candidateId ?? null,
      candidateIdentity: session.candidateIdentity !== undefined ? session.candidateIdentity : previous?.candidateIdentity ?? null,
      validationReceipts: session.validationReceipts ?? previous?.validationReceipts ?? [],
      currentOperation: session.currentOperation !== undefined ? session.currentOperation : previous?.currentOperation ?? null,
      ...(session.unresolvedOperations !== undefined ? { unresolvedOperations: session.unresolvedOperations } : previous?.unresolvedOperations !== undefined ? { unresolvedOperations: previous.unresolvedOperations } : {}),
      ...(session.decisionHistory !== undefined ? { decisionHistory: session.decisionHistory } : previous?.decisionHistory !== undefined ? { decisionHistory: previous.decisionHistory } : {}),
      ...(session.operationHistory !== undefined ? { operationHistory: session.operationHistory } : previous?.operationHistory !== undefined ? { operationHistory: previous.operationHistory } : {}),
      // Present-or-absent, not defaulted: an explicit null is a recorded "none", and absence must not invent a value.
      ...(session.providerRecovery !== undefined ? { providerRecovery: session.providerRecovery } : {}),
      ...(session.operation !== undefined ? { operation: session.operation } : {}),
      ...(session.changeBaseline !== undefined ? { changeBaseline: session.changeBaseline } : {}),
      messages: session.messages ?? previous?.messages ?? [],
      contextInventory: isContextInventorySnapshot(session.contextInventory) &&
          (!session.contextInventory.sessionId || session.contextInventory.sessionId === sessionId) &&
          (!session.contextInventory.workspace || path.resolve(session.contextInventory.workspace) === path.resolve(workspace))
        ? session.contextInventory
        : buildSessionContextInventory({ ...session, id: sessionId, taskId, sessionId, workspace, messages: session.messages || [] }),
      ...(Array.isArray(session.inferenceContextManifests)
        ? { inferenceContextManifests: session.inferenceContextManifests.filter(isInferenceContextManifest).slice(-24).map((manifest) => ({ ...manifest, sessionId })) }
        : {}),
      ...(pinned !== undefined ? { pinned } : {}),
      ...(session.unverifiedChangesPending !== undefined ? { unverifiedChangesPending: session.unverifiedChangesPending } : {}),
      durableNotes: session.durableNotes ?? previous?.durableNotes,
      compactionProvenance: session.compactionProvenance ?? previous?.compactionProvenance,
      cognitiveRouting: session.cognitiveRouting ?? previous?.cognitiveRouting,
      tokenStats: session.tokenStats ?? previous?.tokenStats,
      ...(session.lastTurn !== undefined ? { lastTurn: session.lastTurn } : {}),
      ...(session.objective !== undefined ? { objective: session.objective } : {}),
      ...(session.findings !== undefined ? { findings: session.findings } : {}),
      ...(session.workingSet !== undefined ? { workingSet: session.workingSet } : {}),
      ...(session.verificationConfigAttempts !== undefined ? { verificationConfigAttempts: session.verificationConfigAttempts } : {}),
      ...(session.commandRuleDecisions !== undefined ? { commandRuleDecisions: session.commandRuleDecisions } : {}),
      ...(session.history !== undefined ? { history: session.history } : {}),
      ...(forkedFrom !== undefined ? { forkedFrom } : {}),
    };

    this.stateManager.saveTaskState(fullState, identities);
    const committed = this.stateManager.loadTaskState(taskId, undefined, identities);
    this.updateIndexEntry({
      id: sessionId,
      cleanId: taskId.replace(/\.json$/, ""),
      title: committed.title || "Active Session",
      updatedAt: committed.updatedAt || new Date().toISOString(),
      workspace,
      messageCount: committed.messages.length,
      mtime: Date.now(),
      pinned: Boolean(committed.pinned),
    });
  }

  /**
   * Resolves a session ID by exact match or unique prefix (REQ-PER-104).
   * Throws AmbiguousSessionResumeError if a prefix matches multiple sessions.
   * Returns null if no matching session is found.
   */
  public resolveResumeId(prefix: string): string | null {
    return withStateStoreGuard(this.sessionsDir, () => this.resolveResumeIdLocked(prefix));
  }

  private resolveResumeIdLocked(prefix: string): string | null {
    const cleanId = prefix.replace(/\.json$/, "");
    if (!cleanId) return null;
    if (SessionManager.reservedPersistenceId(cleanId)) return null;

    if (!fs.existsSync(this.sessionsDir)) return null;

    // Resolve aliases from live envelopes. One physical record gets one vote,
    // even when its task, session and compatibility IDs all match the prefix.
    const matches = new Map<string, boolean>();
    for (const file of fs.readdirSync(this.sessionsDir)) {
      if (!SessionManager.isSessionRecordFile(file)) continue;
      const physicalId = file.slice(0, -".json".length);
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(path.join(this.sessionsDir, file), "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        raw = parsed as Record<string, unknown>;
      } catch {
        if (physicalId === cleanId || physicalId.startsWith(cleanId)) matches.set(physicalId, physicalId === cleanId);
        continue;
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const aliases = new Set([physicalId, raw.taskId, raw.sessionId, raw.id]
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .map(value => value.replace(/\.json$/, "")));
      const exact = aliases.has(cleanId);
      if (exact || [...aliases].some(alias => alias.startsWith(cleanId))) {
        matches.set(physicalId, exact);
      }
    }
    const exact = [...matches].filter(([, isExact]) => isExact).map(([physicalId]) => physicalId);
    if (exact.length === 1) return exact[0];
    const candidateList = [...matches.keys()].sort();
    if (candidateList.length === 1) {
      return candidateList[0];
    }
    if (candidateList.length > 1) {
      throw new AmbiguousSessionResumeError(cleanId, candidateList);
    }
    return null;
  }

  /**
   * Loads session with strict integrity and schema validation, migrating legacy session files if needed.
   */
  public loadSession(sessionId: string): SessionData | null {
    return withStateStoreGuard(this.sessionsDir, () => this.loadSessionLocked(sessionId));
  }

  private loadSessionLocked(sessionId: string): SessionData | null {
    const cleanId = sessionId.replace(/\.json$/, "");
    const targetId = this.resolveResumeId(cleanId);
    if (!targetId) {
      return null;
    }

    try {
      const workspacePath = this.workspacePathFromSessionFile(targetId);
      const state = this.stateManager.loadTaskState(
        targetId,
        undefined,
        workspacePath ? [workspacePath] : undefined
      );
      const session = state as SessionData;
      if (session.inferenceContextManifests !== undefined) {
        if (!Array.isArray(session.inferenceContextManifests) || session.inferenceContextManifests.length > 24 || !session.inferenceContextManifests.every(isInferenceContextManifest)) delete session.inferenceContextManifests;
        else session.inferenceContextManifests = markInterruptedInferenceManifestsUnknown(session.inferenceContextManifests);
      }
      // The inventory is diagnostic metadata, never execution authority. Ignore malformed or future-shaped optional
      // inventories without changing the backward-compatible session or promoting reconstructed facts to current.
      if (session.contextInventory !== undefined && !isContextInventorySnapshot(session.contextInventory)) delete session.contextInventory;
      else if (session.contextInventory) session.contextInventory = markPersistedContextFreshnessUnknown(session.contextInventory);
      return session;
    } catch (err: any) {
      if (
        err instanceof CorruptStateError ||
        err instanceof TaskStateReadError ||
        err instanceof UnsupportedSchemaVersionError ||
        err instanceof SessionIdentityMismatchError ||
        err instanceof AmbiguousSessionResumeError
      ) {
        throw err;
      }
      return null;
    }
  }

  /**
   * Recovers a session, validating candidate state on disk and detecting interrupted operations.
   */
  /** Recover the same identity that was loaded before any surface changes its active session. */
  public recoverLoadedSession(session: SessionData, options: TaskRecoveryOptions): TaskRecoveryResult {
    if (!Array.isArray(session.messages)) throw new Error(`Session ${session.id} is unreadable: it has no message list.`);
    const recovery = this.recoverSession(session.id, options);
    if (!recovery) throw new Error(`Session ${session.id} could not be recovered from its durable state.`);
    if (recovery.state.sessionId !== session.id || recovery.state.taskId !== session.taskId) {
      throw new SessionIdentityMismatchError("The recovered session identity differs from the loaded record.");
    }
    if (session.worktreeBinding && !recovery.state.worktreeBinding) {
      throw new Error(`Session ${session.id} records a worktree binding that its durable state does not contain.`);
    }
    return recovery;
  }

  public recoverSession(
    sessionId: string,
    options?: TaskRecoveryOptions
  ): TaskRecoveryResult | null {
    return withStateStoreGuard(this.sessionsDir, () => this.recoverSessionLocked(sessionId, options));
  }

  private recoverSessionLocked(
    sessionId: string,
    options?: TaskRecoveryOptions
  ): TaskRecoveryResult | null {
    const cleanId = sessionId.replace(/\.json$/, "");
    const targetId = this.resolveResumeId(cleanId);
    if (!targetId) {
      return null;
    }

    try {
      const workspacePath = this.workspacePathFromSessionFile(targetId);
      return this.stateManager.recoverTaskState(targetId, {
        ...options,
        workspacePaths: options?.workspacePaths ?? (workspacePath ? [workspacePath] : undefined),
      });
    } catch (err: any) {
      if (
        err instanceof CorruptStateError ||
        err instanceof TaskStateReadError ||
        err instanceof UnsupportedSchemaVersionError ||
        err instanceof SessionIdentityMismatchError ||
        err instanceof AmbiguousSessionResumeError
      ) {
        throw err;
      }
      return null;
    }
  }

  /**
   * RD-6: forks a saved session into a new id holding its conversation up to `atMessage` (default: all of it). The
   * source is only read. A fork of the whole conversation keeps all of it except an unanswered tool exchange at the
   * end; a partial cut backs up to the last complete tool exchange before the first broken one. `requested` is the
   * point asked for, so a caller can tell the operator when `atMessage` is earlier. Compactions whose summary is still in the
   * kept conversation keep their record and archive lines (copied verbatim, so resume's audit still verifies them);
   * a compaction whose summary the cut removed is left out, rather than letting resume "undo" it into history the
   * operator did not choose. A bound source gets a new isolated worktree at the same branch and workspace snapshot.
   * The objective ledger is carried only by a fork of the whole conversation: it describes the source's later state,
   * which a truncated fork never reached.
   */
  public forkSession(sourceId: string, options: { atMessage?: number; newId?: string } = {}): {
    id: string; sourceId: string; atMessage: number; requested: number; compactions: number; worktreePath?: string; branch?: string;
  } {
    return withStateStoreGuard(this.sessionsDir, () => {
      const source = this.loadSession(sourceId);
      if (!source) throw new Error(`Session not found: ${sourceId}`);
      const total = source.messages.length;
      const asked = options.atMessage ?? total;
      if (!Number.isInteger(asked) || asked < 1 || asked > total) throw new Error(`The fork point must be a whole number between 1 and ${total}.`);
      const atMessage = asked === total ? trimUnansweredTail(source.messages) : completeExchangePrefix(source.messages, asked);
      if (!atMessage) throw new Error("Cannot fork before the first complete tool exchange.");
      const whole = atMessage === total;
      const messages = source.messages.slice(0, atMessage);
      const id = options.newId ?? this.generateSessionId();
      if (!/^[A-Za-z0-9._-]{1,160}$/.test(id) || id === "." || id === "..") throw new Error("The new session id is not a safe persistence name.");
      if (this.stateManager.hasTaskState(id) || fs.existsSync(this.archivedHistoryPath(id))) throw new Error(`Session ${id} already exists.`);

      let forkWorktree: { manager: WorktreeManager; taskId: string; worktreePath: string; branch: string; createdAt: string; destination?: WorktreeDestination } | undefined;
      const committed = forkCompactionIds(source.history);
      const read = this.readArchivedHistory(source.id, new Set(committed));
      const kept = retainedCompactions(committed, read, messages, whole);
      const legacyCount = Math.max(0, (source.history?.compactions ?? 0) - committed.length);
      if ((!whole && legacyCount > 0) || ((legacyCount || source.history?.archivedMessages) && !read.messages.length)) {
        throw new Error("Cannot establish the legacy compaction archive boundary.");
      }
      const compactions = kept.length + legacyCount;
      // The archive goes first: a record never names a compaction whose originals are not already on disk.
      const keep = new Set(kept);
      const lines: string[] = [];
      let archivedMessages = 0;
      const raw = read.messages.length ? fs.readFileSync(this.archivedHistoryPath(source.id), "utf8") : "";
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        const parsed: { compactionId?: string } = JSON.parse(line);
        if (!whole && parsed.compactionId === undefined) {
          throw new Error("Cannot determine a partial fork boundary for an untagged archive.");
        }
        if (parsed.compactionId !== undefined && !keep.has(parsed.compactionId)) continue;
        lines.push(line);
        archivedMessages++;
      }
      const history = { complete: compactions === 0 && !archivedMessages, compactions, archivedMessages, committedCompactions: kept };
      const at = new Date().toISOString();
      const archivePath = this.archivedHistoryPath(id);
      if (lines.length) this.assertSessionArchiveCapacity(lines);
      try {
        if (source.worktreeBinding) {
          const manager = new WorktreeManager(source.worktreeBinding.worktreePath);
          // The fork merges where its source merges: the destination recorded in the source binding, which a source
          // written before destinations were recorded does not have.
          const destination = readWorktreeDestination(source.worktreeBinding);
          const created = manager.createSessionForkWorktree(source.worktreeBinding, id, destination);
          forkWorktree = { manager, taskId: created.taskId, worktreePath: created.worktreePath, branch: created.branch, createdAt: new Date().toISOString(), ...(destination ? { destination } : {}) };
        }
        if (lines.length) appendLinesDurably(archivePath, lines);
        this.saveSessionLocked({
          id,
          title: `Fork of ${source.title || "session"}`.slice(0, 120),
          workspace: source.workspace,
          model: source.model,
          ...(source.endpoint ? { endpoint: source.endpoint } : {}),
          messages,
          settledTurns: whole ? (source.settledTurns ?? source.contextInventory?.settledTurns ?? 0)
            : messages.filter(message => message.role === "user" && message.settledTurn === true).length,
          ...(forkWorktree ? { worktreeBinding: {
            taskId: forkWorktree.taskId,
            worktreePath: forkWorktree.worktreePath,
            branch: forkWorktree.branch,
            createdAt: forkWorktree.createdAt,
            kind: "task" as const,
            bindingVersion: WORKTREE_BINDING_VERSION,
            ...forkWorktree.destination,
          } } : {}),
          history,
          ...(source.findings !== undefined ? { findings: source.findings } : {}),
          ...(source.durableNotes !== undefined ? { durableNotes: source.durableNotes } : {}),
          ...(source.activePlan ? { activePlan: source.activePlan } : {}),
          ...(whole && source.objective !== undefined ? { objective: source.objective } : {}),
          forkedFrom: { sessionId: source.id, atMessage, at,
            ...(source.sandbox_mode === "dangerously_bypassed" || source.forkedFrom?.sourceBypass ? { sourceBypass: true as const } : {}) },
        }, undefined, forkWorktree ? WorkspacePath.fromSelectedWorkspace(forkWorktree.manager.getGitRoot()) : undefined);
      } catch (err) {
        if (this.stateManager.hasTaskState(id)) {
          throw new Error(`Fork ${id} was durably saved but could not be fully indexed; its workspace is preserved. ${err instanceof Error ? err.message : String(err)}`);
        }
        try { fs.rmSync(archivePath, { force: true }); } catch {}
        if (forkWorktree) {
          const removed = forkWorktree.manager.discardWorktree(forkWorktree.taskId);
          if (!removed.success) throw new Error(`Fork could not be saved and its worktree cleanup failed: ${removed.error || "unknown error"}`);
        }
        throw err;
      }
      return {
        id, sourceId: source.id, atMessage, requested: asked, compactions,
        ...(forkWorktree ? { worktreePath: forkWorktree.worktreePath, branch: forkWorktree.branch } : {}),
      };
    });
  }

  /** Archive of messages context compaction replaced in this session (redacted JSON lines beside the record). */
  public archivedHistoryPath(sessionId: string): string {
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(sessionId)) throw new Error("Session identity is not a safe persistence name");
    return path.join(this.sessionsDir, `${sessionId}.history.jsonl`);
  }

  /** Where the complete diff of one file operation in this session is kept (redacted; mode 0600). */
  public operationDiffPath(sessionId: string, name: string): string {
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(sessionId) || !/^[A-Za-z0-9._-]{1,160}$/.test(name)) {
      throw new Error("Session identity is not a safe persistence name");
    }
    return path.join(this.sessionsDir, `${sessionId}.diffs`, `${name}.diff`);
  }

  /**
   * Appends the originals one compaction replaced, durably (fsync), tagged with the compaction's id. Written before any
   * record names the compaction as committed (see core/durable_file.ts).
   */
  public appendArchivedHistory(sessionId: string, messages: ChatMessage[], compactionId?: string, record?: unknown): void {
    if (!messages.length) return;
    withStateStoreGuard(this.sessionsDir, () => {
      const at = new Date().toISOString();
      const lines = protectArchivedMessages(messages).map((message, index) => JSON.stringify({ archivedAt: at, ...(compactionId ? { compactionId } : {}), ...(index === 0 && record !== undefined ? { record } : {}), message }));
      const archivePath = this.archivedHistoryPath(sessionId);
      this.assertSessionArchiveCapacity(lines);
      appendLinesDurably(archivePath, lines);
    });
  }

  /** Enforces the existing 2 GiB retained-state target over session history archives, without pruning recovery data. */
  private assertSessionArchiveCapacity(lines: string[]): void {
    if (lines.length === 0) return;

    let directory: fs.Dir;
    try {
      directory = fs.opendirSync(this.sessionsDir);
    } catch (error) {
      throw new Error(`Session history archive capacity could not be checked; no archive data was written. ${error instanceof Error ? error.message : String(error)}`);
    }

    let entries = 0;
    let currentBytes = 0;
    try {
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        entries++;
        if (entries > MAX_SESSION_ARCHIVE_SCAN_ENTRIES) {
          throw new Error(`Session history archive directory exceeds the ${MAX_SESSION_ARCHIVE_SCAN_ENTRIES}-entry safety bound; no archive data was written.`);
        }
        if (!entry.name.endsWith(".history.jsonl")) continue;
        const file = path.join(this.sessionsDir, entry.name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          throw new Error(`Session history archive '${entry.name}' is not a regular file; no archive data was written.`);
        }
        currentBytes += stat.size;
        if (!Number.isSafeInteger(currentBytes) || currentBytes > this.maxArchivedHistoryBytes) {
          throw new Error(`Session history archives already exceed the ${this.maxArchivedHistoryBytes}-byte limit; no archive data was written.`);
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Session history archive")) throw error;
      throw new Error(`Session history archive capacity could not be checked; no archive data was written. ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      directory.closeSync();
    }

    const additionalBytes = Buffer.byteLength(`${lines.join("\n")}\n`);
    if (additionalBytes > this.maxArchivedHistoryBytes - currentBytes) {
      throw new Error(`Session history archive limit (${this.maxArchivedHistoryBytes} bytes) would be exceeded; no archive data was written, so compaction or fork was not committed.`);
    }
  }

  /**
   * The archived originals, oldest first; empty when there is no archive. Unreadable lines are counted, not hidden.
   * With `committed` (the compaction ids the session record names), lines of compactions the record never committed are
   * set aside and counted, and committed compactions with no line are listed as missing.
   */
  public readArchivedHistory(sessionId: string, committed?: ReadonlySet<string>): ArchiveRead<ChatMessage> {
    return withStateStoreGuard(this.sessionsDir, () => readArchiveLines<ChatMessage>(this.archivedHistoryPath(sessionId), committed));
  }

  public getLatestSession(): SessionData | null {
    if (!fs.existsSync(this.sessionsDir)) return null;
    const selected = this.currentSelectedWorkspace();
    let previousIndex: SessionIndexData | undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(this.getIndexPath(), "utf8"));
      if (raw?.version === 1 && raw.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)) previousIndex = raw;
    } catch {}
    const index = this.rebuildIndex();
    const files = fs.readdirSync(this.sessionsDir)
      .filter(SessionManager.isSessionRecordFile)
      .map(file => ({ file, physicalId: file.slice(0, -".json".length), mtime: safeMtime(path.join(this.sessionsDir, file)) }))
      .filter(entry => entry.mtime !== undefined)
      .sort((a, b) => b.mtime! - a.mtime!);
    for (const entry of files) {
      let workspace: unknown;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(this.sessionsDir, entry.file), "utf8"));
        workspace = raw?.workspacePath ?? raw?.workspace;
      } catch {
        workspace = index.sessions[entry.physicalId]?.workspace ?? previousIndex?.sessions?.[entry.physicalId]?.workspace;
        if (!selected || (typeof workspace === "string" && selected.matches(workspace))) {
          return this.loadSession(entry.physicalId);
        }
        continue;
      }
      if (selected && (typeof workspace !== "string" || !selected.matches(workspace))) continue;
      return this.loadSession(entry.physicalId);
    }
    return null;
  }

  public getSessionsDir(): string {
    return this.sessionsDir;
  }

  /** Denied-approval records (`<id>.approvals.jsonl`): bounded, redacted, empty when none or unreadable. */
  public readDeniedApprovals(sessionId: string): DeniedApprovalRecord[] {
    return readDeniedApprovalRecords(this.sessionsDir, sessionId);
  }

  /**
   * Removes one session: its record and every companion (messages, history archive, approvals, diff ledger, review
   * files, `.diffs/`), then its index entry. The id must be a safe persistence name; nothing outside the store is touched.
   * Returns false when nothing of that session existed.
   */
  public deleteSession(sessionId: string): boolean {
    if (!isValidSessionPersistenceId(sessionId)) throw new Error("Session identity is not a safe persistence name");
    return withStateStoreGuard(this.sessionsDir, () => {
      const deleted = this.stateManager.deleteTaskState(sessionId);
      try {
        const indexPath = this.getIndexPath();
        if (fs.existsSync(indexPath)) {
          const raw = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
          if (raw && raw.version === 1 && raw.sessions && typeof raw.sessions === "object" && sessionId in raw.sessions) {
            delete raw.sessions[sessionId];
            raw.updatedAt = new Date().toISOString();
            writePrivateFile(indexPath, JSON.stringify(raw, null, 2));
          }
        }
      } catch {
        // A stale index entry is rebuilt from the files on the next listing.
      }
      return deleted;
    });
  }

  public getIndexPath(): string {
    return path.join(this.sessionsDir, "index.json");
  }

  private updateIndexEntry(entry: {
    id: string;
    cleanId: string;
    title: string;
    updatedAt: string;
    workspace: string;
    messageCount: number;
    mtime: number;
    pinned?: boolean;
  }): void {
    try {
      const indexPath = this.getIndexPath();
      let index: SessionIndexData | null = null;
      if (fs.existsSync(indexPath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
          if (raw && raw.version === 1 && typeof raw.sessions === "object") {
            index = raw as SessionIndexData;
          }
        } catch {}
      }
      if (!index) {
        index = { version: 1, updatedAt: new Date().toISOString(), sessions: {} };
      }
      index.sessions[entry.cleanId] = entry;
      index.updatedAt = new Date().toISOString();
      writePrivateFile(indexPath, JSON.stringify(index, null, 2));
    } catch {
      // index update failure should not break session save
    }
  }

  public rebuildIndex(): SessionIndexData {
    return withStateStoreGuard(this.sessionsDir, () => this.rebuildIndexLocked());
  }

  private rebuildIndexLocked(): SessionIndexData {
    const indexPath = this.getIndexPath();
    const index: SessionIndexData = {
      version: 1,
      updatedAt: new Date().toISOString(),
      sessions: {},
    };

    if (!fs.existsSync(this.sessionsDir)) return index;

    const files = fs.readdirSync(this.sessionsDir);
    for (const file of files) {
      if (!SessionManager.isSessionRecordFile(file)) continue;
      const cleanId = file.replace(/\.json$/, "");
      const fullPath = path.join(this.sessionsDir, file);
      try {
        const stat = fs.statSync(fullPath);
        const content = fs.readFileSync(fullPath, "utf-8");
        const data = JSON.parse(content);
        index.sessions[cleanId] = {
          id: data.sessionId || data.taskId || data.id || cleanId,
          cleanId,
          title: data.title || "Untitled Session",
          updatedAt: data.updatedAt || stat.mtime.toISOString(),
          workspace: data.workspacePath || data.workspace || "~",
          messageCount: data.schemaVersion === 2 ? (data.messageLog?.count ?? 0) : (Array.isArray(data.messages) ? data.messages.length : 0),
          mtime: stat.mtimeMs,
          pinned: Boolean(data.pinned),
        };
      } catch {
        // ignore corrupted files in index
      }
    }

    try {
      writePrivateFile(indexPath, JSON.stringify(index, null, 2));
    } catch {}

    return index;
  }

  public listSessions(): Array<{
    id: string;
    title: string;
    updatedAt: string;
    workspace: string;
    messageCount: number;
    pinned?: boolean;
  }> {
    return withStateStoreGuard(this.sessionsDir, () => this.listSessionsLocked());
  }

  private listSessionsLocked(): Array<{
    id: string;
    title: string;
    updatedAt: string;
    workspace: string;
    messageCount: number;
    pinned?: boolean;
  }> {
    if (!fs.existsSync(this.sessionsDir)) return [];

    const indexPath = this.getIndexPath();
    let index: SessionIndexData | null = null;

    if (fs.existsSync(indexPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
        if (raw && raw.version === 1 && raw.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions) &&
            Object.values(raw.sessions as Record<string, unknown>).every((entry: unknown) => entry !== null && typeof entry === "object" &&
              "id" in entry && typeof entry.id === "string" && "cleanId" in entry && typeof entry.cleanId === "string" && "mtime" in entry && Number.isFinite(entry.mtime))) {
          index = raw as SessionIndexData;
        }
      } catch {
        index = null; // Rebuild on miss/corrupt
      }
    }

    const files = fs.readdirSync(this.sessionsDir);
    const sessionFiles = new Set<string>();
    for (const f of files) {
      if (SessionManager.isSessionRecordFile(f)) {
        sessionFiles.add(f);
      }
    }

    if (!index) {
      index = this.rebuildIndex();
    } else {
      let dirty = false;
      // Remove deleted
      for (const key of Object.keys(index.sessions)) {
        if (!sessionFiles.has(`${key}.json`)) {
          delete index.sessions[key];
          dirty = true;
        }
      }
      // Check for new or updated files
      for (const file of sessionFiles) {
        const cleanId = file.replace(/\.json$/, "");
        const existing = index.sessions[cleanId];
        const fullPath = path.join(this.sessionsDir, file);
        try {
          const stat = fs.statSync(fullPath);
          if (!existing || stat.mtimeMs !== existing.mtime) {
            const content = fs.readFileSync(fullPath, "utf-8");
            const data = JSON.parse(content);
            index.sessions[cleanId] = {
              id: data.sessionId || data.taskId || data.id || cleanId,
              cleanId,
              title: data.title || "Untitled Session",
              updatedAt: data.updatedAt || stat.mtime.toISOString(),
              workspace: data.workspacePath || data.workspace || "~",
              messageCount: data.schemaVersion === 2 ? (data.messageLog?.count ?? 0) : (Array.isArray(data.messages) ? data.messages.length : 0),
              mtime: stat.mtimeMs,
              pinned: Boolean(data.pinned),
            };
            dirty = true;
          }
        } catch {
          if (existing) {
            delete index.sessions[cleanId];
            dirty = true;
          }
        }
      }

      if (dirty) {
        try {
          index.updatedAt = new Date().toISOString();
          writePrivateFile(indexPath, JSON.stringify(index, null, 2));
        } catch {}
      }
    }

    const sessionList: SessionIndexEntry[] = Object.values(index.sessions);
    return sessionList
      .sort((a, b) => b.mtime - a.mtime)
      .map(({ mtime, cleanId, ...rest }) => rest);
  }

  private workspacePathFromSessionFile(taskId: string): WorkspacePath | undefined {
    const selected = this.currentSelectedWorkspace();
    if (!selected) return undefined;
    selected.assertCurrent();
    const filePath = this.stateManager.getStateFilePath(taskId);
    if (!fs.existsSync(filePath)) return selected;
    let raw: any;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return selected;
    }
    const value = raw?.workspacePath || raw?.workspace;
    if (typeof value !== "string") throw new SessionIdentityMismatchError("Session record has no workspace identity");
    if (selected.matches(value) && (!raw?.workspacePath || raw.workspacePath === selected.value) &&
        (!raw?.workspace || raw.workspace === selected.value)) {
      this.stateManager.setWorkspacePaths([selected]);
      return selected;
    }

    // A session can be opened from another checkout of the same repository. Accept that only when its durable
    // worktree binding proves a live Nexus-managed checkout owned by this repository's main checkout.
    const binding = raw?.worktreeBinding;
    if (binding && typeof binding.worktreePath === "string" && typeof raw?.taskId === "string") {
      const manager = new WorktreeManager(selected.value);
      const repository = WorkspacePath.fromSelectedWorkspace(manager.getGitRoot());
      const validBinding = isManagedWorktreePath(repository, binding.worktreePath, raw.taskId, binding)
        || isNamedWorktreePath(repository, binding.worktreePath, binding);
      if (repository.matches(value) && (!raw?.workspacePath || raw.workspacePath === value)
          && (!raw?.workspace || raw.workspace === value) && validBinding) {
        this.stateManager.setWorkspacePaths([selected, repository]);
        return repository;
      }
    }
    throw new SessionIdentityMismatchError("Session workspace does not match the application's selected workspace or a valid bound worktree in that repository");
  }

  private currentSelectedWorkspace(): WorkspacePath | undefined {
    return this.selectedWorkspace?.();
  }
}

/** Select the newest conversation belonging to the selected workspace. */
export function latestWorkspaceSessionId(sessions: Pick<SessionManager, "listSessions">, workspace: string): string | undefined {
  return sessions.listSessions().find(session => path.resolve(session.workspace) === path.resolve(workspace))?.id;
}

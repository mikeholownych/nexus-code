import { OperationStore } from "./core/operation_runner.js";
import { latestWorkspaceSessionId } from "./session.js";
import { projectGoalProgress, type GoalProgressSnapshot } from "./goal_projection.js";
import { SnapshotCounter, type MemorySummary, type RulesSummary } from "./session_summaries.js";
import { sessionGoalAttachment } from "./goal.js";
import type { GoalRecord } from "./goal_reducer.js";
import type { GoalProgressState } from "./core/goal_progress.js";
import type { DeniedApprovalRecord } from "./core/denied_approvals.js";
import { delegateInputLabels } from "./core/specialist_profiles.js";
import { ChildDetailStream, childKey, type ChildKey, type ChildKind } from "./core/child_detail_stream.js";
import { isReadOnlyWorktreeArgs } from "./worktrunk/command.js";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import { inspectGateAsync } from "./worktrunk/gate_async.js";
import { forIntegrator } from "./core/context_admission.js";
import * as path from "node:path";
import * as readline from "node:readline";
import { format as formatDiagnostic } from "node:util";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import type { AgentObserver } from "./agent.js";
import type { StartupEndpointProblem } from "./core/provider_recovery.js";
import { autoDetectModel, buildConfig, loadEnvironment, operatorConfigLoadError, providerKey } from "./config.js";
import { withDurableSync, writePrivateFile } from "./core/durable_file.js";
import { auditCompactionsOnResume, type ApprovalDecisionContext } from "./core/agent_support.js";
import { auditCompaction, fullTranscript, isCompactionRecord } from "./core/compaction_record.js";
import { isNexusDirPermissive } from "./doctor.js";
import { ApplicationCore, createAdmittedApplicationCore } from "./core/app.js";
import { redactForPersistence, redactPathForOutput, SensitivePersistenceError } from "./core/persistence_protection.js";
import { TurnNotificationError, TurnResult, failedTurnFromError, lifecycleStatusForTurn, summarizeTurn } from "./core/turn.js";
import { getGitInfo } from "./git.js";
import { redactSecrets, redactSecretPatterns } from "./ui.js";
import { approvalReview } from "./approval_review.js";
import { DENIED_BY_OPERATOR, EvidenceLedger, LastTurn, MAX_DETAIL, MAX_DIFF_DETAIL, MAX_EVIDENCE, ReceiptSection, receiptSections, redactedJson } from "./evidence.js";
import { countDiffLines, previewDiff, visibleControls } from "./file_diff.js";
import type { ChatMessage, ApprovalMode } from "./types.js";
import { isWorkspaceTrusted } from "./workspace_trust.js";
import type { ValidationReceipt } from "./core/candidate.js";
import { UsageLedger, type TurnUsageReceipt } from "./usage.js";
import type { TurnUsage } from "./protocol.js";

/** A receipt is attributable only to this turn's own passing verification and still-valid candidate. */
export function bindTurnReceiptId(receipt: ValidationReceipt | null, turn: TurnResult): string | undefined {
  if (
    !receipt ||
    receipt.status !== "PASSED" ||
    typeof receipt.receiptId !== "string" ||
    receipt.receiptId.length === 0 ||
    receipt.invalidationReason !== undefined ||
    receipt.invalidatedAt !== undefined ||
    turn.outcome !== "VERIFIED" ||
    turn.verification?.status !== "PASSED" ||
    !turn.verification.candidateId ||
    receipt.candidateId !== turn.verification.candidateId
  ) return undefined;
  return receipt.receiptId;
}

/** Sum complete provider-reported fields for one turn; ambiguous requests suppress the aggregate. */
export function sumTurnUsage(receipts: readonly TurnUsageReceipt[]): TurnUsage | undefined {
  if (receipts.length === 0 || receipts.some((receipt) => receipt.usageConfidence !== "provider" || receipt.usage === undefined)) {
    return undefined;
  }
  const reports = receipts.map((receipt) => receipt.usage!);
  const result: TurnUsage = {};
  for (const field of ["inputTokens", "outputTokens"] as const) {
    const values = reports.map((report) => report[field]);
    if (values.every((value): value is number => typeof value === "number" && Number.isFinite(value))) {
      result[field] = values.reduce((sum, value) => sum + value, 0);
    }
  }
  if (receipts.every((receipt) => receipt.costConfidence === "provider-reported")) {
    const values = reports.map((report) => report.costUsd);
    if (values.every((value): value is number => typeof value === "number" && Number.isFinite(value))) {
      result.costUsd = values.reduce((sum, value) => sum + value, 0);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** Bounded ACP history replay: pages stay small and complete transcripts never exceed this connection budget. */
const HISTORY_PAGE_TARGET_BYTES = 32 * 1024;
const HISTORY_PAGE_MAX_BYTES = 64 * 1024;
const HISTORY_REPLAY_MAX_BYTES = 32 * 1024 * 1024;
const HISTORY_REPLAY_MAX_PAGES = SIDECAR_MAX_HISTORY_PAGES;
/** The terminal history panel keeps its established recent window; ACP opts into complete paged replay. */
const HISTORY_ENTRIES = 60;
const HISTORY_CHARS = 4000;
type CheckpointChoice = "read_only" | "without_checkpoint" | "retry" | "allow_sensitive" | "cancel" | "other";

export function readOnlySlashAllowed(command: string, args: string): boolean {
  const spec = findSlash(command);
  const name = spec?.name ?? command.trim().replace(/^\//, "").toLowerCase();
  const value = args.trim().toLowerCase();
  if (["help", "status", "tokens", "git", "checkpoints", "audit", "receipt", "details", "sessions", "exit", "mode", "clear", "history", "skills"].includes(name)) return true;
  if (name === "diff") return !/^revert(?:\s|$)/.test(value);
  if (name === "review" || name === "rules") return true;
  if (name === "init") return value === "--preview";
  if (name === "memory") return !value || /^(?:list|show|prune\s+--dry-run)(?:\s|$)/.test(value) || /(?:^|\s)--dry-run(?:\s|$)/.test(value);
  if (secondaryWorkflowReadOnlyAllowed(name, value)) return true;
  if (name === "checkpoint") return value === "diff" || value.startsWith("diff ");
  if (name === "worktree") return isReadOnlyWorktreeArgs(value);
  if (name === "knowledge") return !value || /^(?:suggestions|show-suggestion|show-source|audit)(?:\s|$)/.test(value);
  if (name === "plan" || name === "requirements") return !value;
  if (name === "skill") return !value || !/^(init)(?:\s|$)/.test(value);
  if (name === "theme") return !value;
  if (name === "context") return /^(?:inspect(?:\s+--json)?|maturity(?:\s+--json)?|map(?:\s+--json)?|discover(?:\s+.+)?)$/.test(value);
  return false;
}
import {
  DIFF_PREVIEW_CHARS,
  HistoryEntry,
  DIFF_PREVIEW_LINES,
  MAX_PASTE,
  MAX_SLASH_OUTPUT,
  MAX_SUMMARY,
  TOOL_PREVIEW_LINES,
  MAX_TEXT_FIELD,
  PROTOCOL_VERSION,
  SIDECAR_MAX_HISTORY_PAGES,
  PROTOCOL_MIN,
  PROTOCOL_MAX,
  SIDECAR_CAPABILITIES,
  EXPERIMENTAL_FEATURES,
  SteerStatus,
  ProtocolError,
  SidecarCommand,
  SidecarEvent,
  capText,
  encodeEvent,
  parseCommand,
  projectTurn,
  providerRecoveryStatus,
  noProviderNotice,
  noProviderRefusal,
  shellTitle,
  toolSubject,
  toolSummary,
  type ToolSummary,
} from "./protocol.js";
import { OSC52_MAX_BYTES } from "./clipboard.js";
import { SlashHost, SlashOutcome, SlashSpec, errorText, findSlash, secondaryWorkflowReadOnlyAllowed, slashCatalog } from "./slash/catalog.js";
import { routeSlash } from "./slash/router.js";
import { sessionFiles, surfaceFacts } from "./surface_facts.js";
import { buildCatalog } from "./model_catalog.js";
import { cancelLocalEndpointSetup, clearLocalEndpointSetup, connectWithKey, disconnect, prepareLocalEndpoint, selectModel, startSignIn } from "./provider_connect.js";
import { originOf } from "./providers.js";
import { explicitOverrideMessage, refreshSavedProviderManifestAtStart, runAutoDiscoveryHandshake } from "./provider/handshake.js";
import type { DiscoveryWaterfallOptions, TofuPromptContext } from "./provider/discovery.js";
import { isHarnessNote, withHarnessProvenance } from "./harness_notes.js";
import { persistableEndpoint } from "./core/endpoint_identity.js";
import { clampAlwaysApproval } from "./core/managed_policy.js";
import { SessionSocketServer, listeningLine } from "./session_socket.js";
import { AmbiguousSessionResumeError, SessionIdentityMismatchError, type SessionData } from "./session.js";
import { realpathAllowingMissing, socketRuntimeDir, socketRuntimeDirPath } from "./core/socket_files.js";
import { hideDirectoryFromSandbox, isPathWithin, sandboxPostureInputFromConfig, sandboxStartupRefusal } from "./sandbox.js";
import { describeSandboxPosture, sandboxPostureText } from "./sandbox_profile.js";
import { verifyFlightLog } from "./flight.js";

/** The two forms of a line whose content depends on what each socket client negotiated. */
export interface SocketLines { readonly plain: string; readonly negotiated: string }

export interface SidecarOptions {
  sessionKind?: "sidecar" | "acp";
  app: ApplicationCore;
  /** Receives complete protocol lines (each ends with "\n"). */
  write: (line: string, controllerOnly?: boolean, socketLines?: SocketLines) => void;
  /** Whether a socket client that negotiated is attached: it receives goal, rules and memory even if the stdio parent never negotiates. */
  negotiatedClientAttached?: () => boolean;
  mode?: ApprovalMode;
  onShutdown?: () => void;
  /** Session to continue: an id, or "latest". */
  resume?: string;
  /** ACP session/load requires the complete retained transcript, not the terminal's recent-history window. */
  fullHistoryReplay?: boolean;
  /** Prompt history file; defaults to ~/.nexus_history. */
  historyFile?: string;
  /** Experimental features this sidecar offers; defaults to EXPERIMENTAL_FEATURES (tests inject a list). */
  experimentalFeatures?: readonly string[];
  /** Where auto-discovery looks for servers, in place of the local network and the usual ports. */
  discovery?: Pick<DiscoveryWaterfallOptions, "mdns" | "disableMdns" | "localhostCandidates">;
}

/** Drives one ApplicationCore from protocol commands and reports its activity as protocol events. */
export class SidecarServer {
  private readonly app: ApplicationCore;
  private readonly write: NonNullable<SidecarOptions["write"]>;
  private readonly negotiatedClientAttached: () => boolean;
  private readonly onShutdown: () => void;
  private mode: ApprovalMode;
  private alwaysApprove = false;
  private activeTurn?: Promise<void>;
  private turnAbort?: AbortController;
  private sideQuestionAbort?: AbortController;
  private pendingApproval?: {
    requireOperatorDecision: boolean;
    id: string;
    tool: string;
    markOperatorDeclined: () => void;
    settle: (approved: boolean) => void;
    event: SidecarEvent;
  };
  /** Approvals are asked one at a time: a second request waits for the open one instead of replacing it. */
  private approvalTail: Promise<unknown> = Promise.resolve();
  /** The last approval was settled by the operator's Deny, not by a cancel or a shutdown. */
  private operatorDeclined = false;
  private pendingCheckpointChoice?: { id: string; choices: readonly CheckpointChoice[]; settle: (choice: CheckpointChoice) => void };
  private approvalSeq = 0;
  private shutdownPromise?: Promise<void>;
  private readonly resume?: string;
  private readonly fullHistoryReplay: boolean;
  private readonly history: string[];
  private sessionId: string;
  private goalSnapshot: GoalProgressSnapshot | null = null;
  private readonly rulesCounter = new SnapshotCounter();
  private readonly memoryCounter = new SnapshotCounter();
  private goalSequence = 0;
  private goalPublishTimer?: ReturnType<typeof setTimeout>;
  private pendingGoalContinue?: { id: string; session: string };
  private goalRecord?: GoalRecord;
  /** When this session record was first created: fixed for the life of the id, so `updatedAt` alone advances on later saves. */
  private sessionCreatedAt?: string = new Date().toISOString();
  /** The running slash command; undefined for prompt turns and for commands that became turns. */
  private activeSpec?: SlashSpec;
  private readonly evidence = new EvidenceLedger();
  private readonly childStream = new ChildDetailStream();
  private readonly childSubscriptions = new Set<string>();
  private readonly childTargets = new Map<string, number>();
  private readonly childIds = new Map<string, number>();
  private readonly childStableIds = new Map<number, string>();
  private readonly sessionAttachments = new Map<string, string>();
  private readonly steeringMessages = new Map<string, { text: string; attachment_ids?: string[] }>();
  /** Evidence id → the complete diff written for that call (outlives the in-memory record). */
  private readonly diffFiles = new Map<string, string>();
  /** Evidence id → callId for operator-denied calls (outlives in-memory EvidenceLedger eviction). */
  private readonly deniedCallIds = new Map<string, string>();
  private lastTurn: LastTurn | null = null;
  /** Steering ids already received: a resend is acknowledged, never applied twice. */
  private readonly steerSeen = new Set<string>();
  /** Steering that arrived as a turn was finishing: it starts a follow-up turn once that turn ends. */
  private followUps: Array<{ id: string; text: string; attachment_ids?: string[] }> = [];
  private readonly turnCheckpoints = new Map<string, { id: string; turnId: string }>();
  /** /compact requests made while a command (not an agent turn) ran: run as their own job when it finishes. */
  private pendingCompactions: Array<{ ids: string[]; llm: boolean }> = [];
  /** Title of the session record (the latest turn's prompt), kept by saves made outside a turn. */
  private sessionTitle?: string;
  private readonly startupProbeAbort = new AbortController();
  private readonly discovery: SidecarOptions["discovery"];
  /** Why start-up found no usable provider (D-07); cleared when a later probe succeeds. A prompt re-checks it before a turn starts. */
  private providerProblem?: StartupEndpointProblem;
  /** The start-up probe in flight (at most 3 s); a prompt waits for it so it is gated like any later one. */
  private startupProbe: Promise<void> = Promise.resolve();
  /** Experimental features this sidecar offers, sorted. */
  private readonly experimentalOffered: readonly string[];
  /** What `initialize` settled for this connection; undefined until one succeeds (a client need not send it). */
  private negotiated?: { protocol: number; experimental: readonly string[] };
  /** A valid initialize request found no common version; block commands until a compatible retry or shutdown. */
  private unsupportedProtocol?: string;
  /** A protocol resume failed after restoration began; refuse new turns until a complete resume succeeds. */
  private resumeRecoveryRequired = false;

  constructor(options: SidecarOptions) {
    this.app = options.app;
    this.write = options.write;
    this.negotiatedClientAttached = options.negotiatedClientAttached ?? (() => false);
    const config = this.app.getConfig();
    this.mode = options.mode ?? config.approvalMode ?? (config.readOnly ? "read-only" : config.fullAccess ? "auto" : "review");
    this.app.getAgent().setIntegratorSessionKind?.(options.sessionKind ?? "sidecar");
    this.app.getAgent().setApprovalMode(this.mode);
    this.onShutdown = options.onShutdown ?? (() => {});
    this.resume = options.resume;
    this.discovery = options.discovery;
    this.fullHistoryReplay = options.fullHistoryReplay ?? false;
    this.sessionId = this.app.getSessionManager().generateSessionId();
    this.app.getAgent().bindSessionDiff(this.sessionId, this.app.getSessionManager().getSessionsDir());
    // Compaction archives the originals beside the current session before the session names it as committed.
    this.app.getAgent().setArchiveSink((compactionId, messages, record) => this.app.getSessionManager().appendArchivedHistory(this.sessionId, messages, compactionId, record));
    // Outside a turn (an operator /compact), a commit still writes this session's record.
    this.app.getAgent().setProgressListener(() => this.saveSession(this.sessionTitle));
    this.history = loadPromptHistory(options.historyFile ?? path.join(os.homedir(), ".nexus_history"));
    this.experimentalOffered = [...new Set(options.experimentalFeatures ?? EXPERIMENTAL_FEATURES)].sort();
  }

  private helloEvent(): SidecarEvent {
    return {
      type: "hello", protocol: PROTOCOL_VERSION, pid: process.pid, commands: slashCatalog(),
      protocol_min: PROTOCOL_MIN, protocol_max: PROTOCOL_MAX, capabilities: [...SIDECAR_CAPABILITIES], experimental: [...this.experimentalOffered],
    };
  }

  /** What a client attaching over the socket (PF-3) is shown first: `hello`, the current state, and for a controller the open approval again. */
  attachSnapshot(): { common: string[]; controller: string[] } {
    const lines = (events: Array<SidecarEvent | undefined>): string[] => events.flatMap((event) => {
      const safe = event && formatSafeSidecarEvent(event);
      return safe ? [encodeEvent(safe)] : [];
    });
    const state = this.sessionStateEvent();
    return { common: lines([this.helloEvent(), plainState(state)]), controller: lines([this.pendingApproval?.event]) };
  }

  socketMayDriveTurns(): boolean {
    return this.app.getAgent().getApprovalMode() !== "auto" && !this.alwaysApprove;
  }

  start(): void {
    this.emit(this.helloEvent());
    let resumed: { ok: boolean; message: string } | undefined;
    try {
      resumed = this.resume ? this.resumeSession(this.resume) : undefined;
    } catch (err) {
      resumed = { ok: false, message: `Could not resume ${this.resume ?? "latest"}: ${errorText(err)}` };
    }
    // A failed requested resume remains blocked instead of silently creating a replacement conversation.
    if (this.resume && !resumed?.ok) this.resumeRecoveryRequired = true;
    this.emitSessionState();
    if (resumed) this.emit({ type: "notice", text: resumed.message });
    if (isNexusDirPermissive()) {
      this.emit({ type: "notice", text: "your Nexus state is readable by other users; run `nexus doctor --fix`" });
    }
    this.startupProbe = this.app.getAgent().probeEndpointProblem(this.startupProbeAbort.signal).then((problem) => {
      if (problem && !this.shutdownPromise) {
        // Only "nothing answers" gates prompts. A rejection on /models is a warning: the chat path refreshes tokens and
        // may accept a key the model list refuses, so the turn is left to decide.
        if (problem.blocking) this.providerProblem = problem;
        this.emit({ type: "notice", ...noProviderNotice(problem) });
      }
    }).catch(() => {});
    void refreshSavedProviderManifestAtStart(this.app.getAgent(), {}, (text) => {
      if (!this.shutdownPromise) this.emit({ type: "notice", text });
    }).then((refreshed) => {
      if (refreshed && !this.shutdownPromise) this.emitSessionState();
    });
  }

  /** Resolves once no turn is running. */
  async idle(): Promise<void> {
    while (this.activeTurn) await this.activeTurn;
  }

  async handleLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let command: SidecarCommand;
    try {
      command = parseCommand(line);
    } catch (err) {
      const id = err instanceof ProtocolError ? err.id : undefined;
      this.emit({ type: "error", ...(id ? { id } : {}), code: "BAD_REQUEST", message: (err as Error).message });
      return;
    }
    if (this.unsupportedProtocol && command.type !== "initialize" && command.type !== "shutdown") {
      this.emit({
        type: "error",
        id: "id" in command ? command.id : undefined,
        code: "UNSUPPORTED_PROTOCOL",
        message: this.unsupportedProtocol,
      });
      return;
    }
    switch (command.type) {
      case "initialize":
        this.initialize(command.id, command.protocol_min ?? PROTOCOL_VERSION, command.protocol_max ?? PROTOCOL_VERSION, command.experimental === true);
        return;
      case "prompt.submit":
        if (this.resumeRecoveryRequired) {
          this.emit({ type: "error", id: command.id, code: "INTERNAL", message: "Session restoration was incomplete; resume a valid session before starting another turn." });
          return;
        }
        this.submit(command.id, command.text);
        return;
      case "session.resume":
        if (!this.requireExperimental("session.resume", command.id)) return;
        if (this.activeTurn) {
          this.emit({ type: "error", id: command.id, code: "BUSY", message: "A turn is active; session.resume is unavailable until it finishes." });
          return;
        }
        this.resumeProtocolSession(command.id, command.session);
        return;
      case "gate.status": {
        const workspace = this.app.getConfig().workspace;
        if (!workspace || path.resolve(command.cwd) !== path.resolve(workspace)) {
          this.emit({ type: "error", id: command.id, code: "NOT_PERMITTED", message: "Gate status requires the active workspace." });
          return;
        }
        // Off the event loop: the inspection runs Git synchronously and a large checkout must not freeze a streaming turn.
        inspectGateAsync(workspace, command.branch).then(({ waiver, ...status }) => {
          this.emit({ type: "gate.status.result", id: command.id, status,
            ...(waiver ? {waiver: {...waiver, reason: redactThenCap(waiver.reason, 256)}} : {}) });
        }, () => {
          this.emit({ type: "error", id: command.id, code: "INTERNAL", message: "Cannot inspect worktree verification." });
        });
        return;
      }
      case "receipt.verify":
        if (!this.requireExperimental("receipt.verify", command.id)) return;
        if (this.activeTurn) {
          this.emit({ type: "error", id: command.id, code: "BUSY", message: "A turn is active; receipt.verify is unavailable until it finishes." });
          return;
        }
        try {
          const recorder = this.app.getAgent().getFlightRecorder();
          if (!recorder) throw new Error("current session has no flight recorder");
          this.emit({ type: "receipt.verify.result", id: command.id, verdict: verifyFlightLog(recorder.getLogPath()) });
        } catch {
          this.emit({ type: "error", id: command.id, code: "INTERNAL", message: "The current session flight log is missing or unreadable; its integrity was not verified." });
        }
        return;
      case "steer":
        if (this.resumeRecoveryRequired) {
          this.emit({ type: "error", id: command.id, code: "INTERNAL", message: "Session restoration was incomplete; resume a valid session before starting another turn." });
          return;
        }
        this.steer(command.id, command.text, command.attachment_ids);
        return;
      case "attachment.store":
        if ((!this.sessionAttachments.has(command.attachment_id) && this.sessionAttachments.size >= 256) ||
            (this.sessionAttachments.has(command.attachment_id) && this.sessionAttachments.get(command.attachment_id) !== command.text)) {
          this.emit({ type: "error", id: command.id, code: "BAD_REQUEST", message: "Attachment store is full or the id already names different content." });
          return;
        }
        this.sessionAttachments.set(command.attachment_id, command.text);
        this.emit({ type: "attachment.stored", id: command.id, attachment_id: command.attachment_id });
        return;
      case "child.steer": {
        const ids = command.attachment_ids;
        const dispatch = command.child_id ? this.childIds.get(command.child_id)
          : command.key?.session === this.sessionId ? this.childTargets.get(childKey(command.key)) : undefined;
        const context = this.attachmentContext(ids);
        const status = dispatch === undefined || context === undefined
          ? "rejected" : this.app.getAgent().steerDelegatedChild(dispatch, command.id, command.text, context);
        this.emit({ type: "steer.ack", id: command.id, status,
          ...(command.child_id ? { child_id: command.child_id } : {}),
          message: status === "rejected" ? "Child steering was not accepted; your message is back in the composer." : "Child steering " + status + ".",
          ...(status === "rejected" ? { text: command.text, ...(ids?.length ? { attachment_ids: ids } : {}) } : {}) });
        return;
      }
      case "cancel":
        this.cancel();
        return;
      case "approve":
        this.resolveApproval(command.id, true, command.always);
        return;
      case "deny":
        this.resolveApproval(command.id, false, false);
        return;
      case "answer":
        // Bound to the decision by id; consumed when a turn reaches it (an unresolved steering conflict: at the next
        // turn's start). An id no turn asked about is simply never consumed.
        this.app.getAgent().setOperatorAnswers(new Map([[command.question, command.option]]));
        this.emit({ type: "notice", text: `Answer recorded for question ${command.question}: ${command.option}. It applies when the next turn reaches that decision.` });
        return;
      case "checkpoint.choice":
        this.resolveCheckpointChoice(command.id, command.choice);
        return;
      case "slash":
        if (this.resumeRecoveryRequired) {
          this.emit({ type: "error", id: command.id, code: "INTERNAL", message: "Session restoration was incomplete; resume a valid session before starting another turn." });
          return;
        }
        this.slash(command.id, command.command, command.args);
        return;
      case "child.subscribe":
      case "child.unsubscribe": {
        const key = command.key;
        const id = childKey(key);
        if (command.type === "child.unsubscribe") {
          this.childSubscriptions.delete(id);
          return;
        }
        const snapshot = key.session === this.sessionId ? this.childStream.snapshot(key) : undefined;
        if (!snapshot) {
          this.emit({ type: "error", id: "child:" + key.child, code: "NOT_FOUND", message: "Child detail is unavailable for this session." });
          return;
        }
        this.childSubscriptions.add(id);
        if (this.childSubscriptions.size > 256) this.childSubscriptions.delete(this.childSubscriptions.values().next().value!);
        this.emit({ type: "child.snapshot", snapshot });
        return;
      }
      case "tool.detail":
      case "receipt":
        try {
          if (command.type === "tool.detail") this.toolDetail(command.id, command.evidence);
          else this.emit({ type: "receipt", id: command.id, sections: this.receipt() });
        } catch (err) {
          const message = errorText(err);
          this.emit({ type: "error", id: command.id, code: "INTERNAL", message });
        }
        return;
      case "models.list":
        if (this.app.getAgent().getApprovalMode() === "read-only") {
          this.emit({ type: "error", id: command.id, code: "BUSY", message: "Provider discovery is disabled while the session is in read-only mode." });
          return;
        }
        void this.modelsList(command.id);
        return;
      case "model.select":
        if (this.app.getAgent().getApprovalMode() === "read-only") {
          this.emit({ type: "error", id: command.id, code: "BUSY", message: "Model changes are disabled while the session is in read-only mode." });
          return;
        }
        this.modelSelect(command.id, command.provider, command.model);
        return;
      case "provider.connect":
        if (this.app.getAgent().getApprovalMode() === "read-only") {
          this.emit({ type: "provider.result", id: command.id, provider: command.provider, success: false, message: "Provider connections are disabled while the session is in read-only mode." });
          return;
        }
        void this.providerConnect(command.id, command.provider, command.method, command.key, command.endpoint);
        return;
      case "provider.cancel":
        this.modelLists.get(command.id)?.abort();
        this.signIns.get(command.id)?.cancel();
        this.signIns.delete(command.id);
        this.endpointSetups.get(command.id)?.abort();
        cancelLocalEndpointSetup(command.id);
        return;
      case "provider.local-cancel":
        clearLocalEndpointSetup(command.id);
        return;
      case "provider.disconnect": {
        if (this.app.getAgent().getApprovalMode() === "read-only") {
          this.emit({ type: "provider.result", id: command.id, provider: command.provider, success: false, message: "Provider changes are disabled while the session is in read-only mode." });
          return;
        }
        const r = disconnect(command.provider);
        this.emit({ type: "provider.result", id: command.id, provider: command.provider, success: r.ok, message: r.message });
        return;
      }
      case "shutdown":
        await this.shutdown();
        return;
    }
  }

  /**
   * Negotiation for this connection. It only records connection state, so it is answered at any time, a running turn
   * included. Rule: a connection negotiates once. After an `initialized` answer every later `initialize` is refused
   * with BAD_REQUEST, because a version or an experimental set that changed mid-connection would leave both sides
   * unsure which rules a message in flight was written under. An `initialize` refused with UNSUPPORTED_PROTOCOL
   * settled nothing, so the client may send another; the sidecar keeps serving either way.
   */
  private initialize(id: string, clientMin: number, clientMax: number, experimental: boolean): void {
    if (this.negotiated) {
      this.emit({ type: "error", id, code: "BAD_REQUEST", message: `initialize was already answered on this connection (protocol ${this.negotiated.protocol}); a connection negotiates once.` });
      return;
    }
    const protocol = Math.min(clientMax, PROTOCOL_MAX);
    if (protocol < Math.max(clientMin, PROTOCOL_MIN)) {
      this.unsupportedProtocol = `No common protocol version: the client speaks ${clientMin} to ${clientMax}, this sidecar speaks ${PROTOCOL_MIN} to ${PROTOCOL_MAX}.`;
      this.emit({
        type: "error", id, code: "UNSUPPORTED_PROTOCOL",
        message: this.unsupportedProtocol,
      });
      return;
    }
    this.negotiated = { protocol, experimental: experimental ? this.experimentalOffered : [] };
    this.unsupportedProtocol = undefined;
    this.emit({ type: "initialized", id, protocol, capabilities: [...SIDECAR_CAPABILITIES], experimental: [...this.negotiated.experimental] });
    this.emitSessionState();
    this.continueAttachedGoal();
  }

  /**
   * The gate every experimental feature's handler calls first: true when this connection enabled `name` (it sent
   * `initialize` with `experimental: true` and this sidecar offers `name`). Otherwise it answers `id` with
   * EXPERIMENTAL_DISABLED and returns false, and the handler does nothing.
   */
  requireExperimental(name: string, id?: string): boolean {
    if (this.negotiated?.experimental.includes(name)) return true;
    const message = this.experimentalOffered.includes(name)
      ? `${name} is experimental: send initialize with experimental: true before using it.`
      : `${name} is not an experimental feature this sidecar offers.`;
    this.emit({ type: "error", ...(id ? { id } : {}), code: "EXPERIMENTAL_DISABLED", message });
    return false;
  }

  /** Sign-ins in progress, by request id (provider.cancel stops one). */
  private signIns = new Map<string, { cancel(): void }>();

  /** Model-list fetches in flight, by request id: a new list, provider.cancel or shutdown stops them. */
  private modelLists = new Map<string, AbortController>();

  /** Endpoint setups in progress, by request id: provider.cancel stops one, its open question included. */
  private endpointSetups = new Map<string, AbortController>();
  /** The search for a server that is in progress. A second one could replace what the first saved before the session moves to it. */
  private discoverySetup?: AbortController;
  /** Moves to another server that wait for the running turn to end, oldest first. */
  private readonly pendingMoves = new Set<() => void>();

  private async modelsList(id: string): Promise<void> {
    // Only the newest list matters: the picker that asked for an older one is gone.
    for (const older of this.modelLists.values()) older.abort();
    const controller = new AbortController();
    this.modelLists.set(id, controller);
    try {
      const catalog = await buildCatalog(this.app.getConfig(), { signal: controller.signal });
      if (!controller.signal.aborted) this.emit({ type: "models.catalog", id, ...catalog });
    } catch (err) {
      if (!controller.signal.aborted) this.emit({ type: "error", id, code: "INTERNAL", message: errorText(err) });
    } finally {
      if (this.modelLists.get(id) === controller) this.modelLists.delete(id);
    }
  }

  /** Switching models between turns is the operator's choice; during a turn it is refused like any command. */
  private modelSelect(id: string, provider: string, model: string): void {
    if (this.rejectBusy(id)) return;
    const r = selectModel(this.app.getAgent(), this.app.getConfig(), { provider, model }, id);
    if (!r.ok && provider === "appliance") clearLocalEndpointSetup(id);
    this.emit({ type: "model.result", id, success: r.ok, message: r.message });
    if (r.ok) this.emitSessionState();
  }

  private async promptTofuInSidecar(id: string, ctx: TofuPromptContext, signal: AbortSignal): Promise<boolean> {
    return this.requestApproval(
      `provider-tofu-${id}`,
      signal,
      DELIBERATE_APPROVAL,
      {
        action: ctx.prompt,
        host: ctx.hostPort,
        fingerprint: `SHA256:${ctx.fingerprint256}`,
      },
      true,
    );
  }

  private async providerConnect(id: string, provider: string, method: string, key?: string, endpoint?: string): Promise<void> {
    const result = (success: boolean, message: string) =>
      this.emit({ type: "provider.result", id, provider: provider, success, message: message });
    if (this.endpointSetups.has(id)) { // a cancel names a setup by its id; no result here, which would seem to end the first one
      this.emit({ type: "error", id, code: "BAD_REQUEST", message: `A connection request with id ${id} is not finished. Use another id.` });
      return;
    }
    if (method === "auto-discover" && this.discoverySetup) {
      result(false, "Another search for a server is not finished. Answer its question, wait until the current turn ends, or cancel it.");
      return;
    }
    const setup = new AbortController();
    if (method === "auto-discover") this.discoverySetup = setup;
    this.endpointSetups.set(id, setup);
    const signal = AbortSignal.any([setup.signal, this.startupProbeAbort.signal]);
    try {
      if (method === "auto-discover") {
        const discovered = await runAutoDiscoveryHandshake({
          ...this.discovery,
          ignoreSavedConfig: true,
          persistPlainLocalhost: true,
          signal,
          callbacks: {
            onPromptTrust: (ctx) => this.promptTofuInSidecar(id, ctx, signal),
            onPromptUse: (request) =>
              this.requestApproval(`provider-use-${id}`, signal, DELIBERATE_APPROVAL, { action: request.prompt, host: request.origin }, true),
            ...(key ? { onPromptApiKey: async () => key } : {}),
          },
        });
        if (discovered.status === "configured") {
          const { providerId, endpoint, model, displayName } = discovered;
          const adopted = await this.adoptEndpoint(displayName, { provider: providerId, endpoint, model, apiKey: providerKey(providerId) }, signal);
          result(adopted, adopted ? `${displayName} connected (${model}).` : notAdopted(displayName));
          return;
        }
        if (discovered.status === "configured_localhost") {
          const { displayName, endpoint, model = "local-model" } = discovered.local;
          const adopted = await this.adoptEndpoint(displayName, { endpoint, model }, signal);
          result(adopted, adopted ? `${displayName} connected (${model}).` : notAdopted(displayName));
          return;
        }
        const msg =
          "message" in discovered
            ? discovered.message
            : discovered.status === "explicit_override"
            ? explicitOverrideMessage(discovered.source)
            : discovered.status === "untrusted_tls"
              ? `TLS certificate at ${discovered.hostPort} was not trusted.`
              : "No LAN or localhost inference provider was discovered.";
        result(false, msg);
        return;
      }
      if (provider === "appliance" && method === "local-endpoint") {
        if (!endpoint) {
          result(false, "An endpoint URL is required.");
          return;
        }
        const prepared = await prepareLocalEndpoint(
          this.app.getConfig(),
          endpoint,
          key ?? "",
          id,
          (ctx) => this.promptTofuInSidecar(id, ctx, signal),
        );
        if (!prepared.cancelled) result(prepared.ok, prepared.message);
        return;
      }
      if (method === "api-key") {
        const r = await connectWithKey(this.app.getConfig(), provider, key ?? "");
        result(r.ok, r.message);
        return;
      }
      if (endpoint !== undefined) {
        result(false, "Endpoint URLs are only accepted for local endpoint setup.");
        return;
      }
      const signIn = await startSignIn(this.app.getConfig(), provider, method);
      this.signIns.set(id, signIn);
      this.emit({
        type: "provider.auth",
        id,
        provider,
        url: signIn.prompt.url,
        ...(signIn.prompt.userCode ? { user_code: signIn.prompt.userCode } : {}),
        instructions: signIn.prompt.instructions,
      });
      const r = await signIn.done;
      this.signIns.delete(id);
      result(r.ok, r.message);
    } catch (err) {
      this.signIns.delete(id);
      result(false, String((err as Error).message ?? err));
    } finally {
      this.endpointSetups.delete(id);
      if (this.discoverySetup === setup) this.discoverySetup = undefined;
    }
  }

  /**
   * Moves the session to an endpoint the operator just accepted: they allowed task content to go there. A running turn
   * keeps the server it started with, so the move waits for it. Returns false when the setup is cancelled before that.
   */
  private adoptEndpoint(name: string, target: EndpointTarget, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!this.activeTurn) {
      this.moveToEndpoint(target);
      return Promise.resolve(true);
    }
    this.emit({ type: "notice", text: `${name} is saved. This session moves to it when the current turn ends.` });
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => {
        this.pendingMoves.delete(move);
        resolve(false);
      };
      const move = () => {
        signal.removeEventListener("abort", onAbort);
        try {
          this.moveToEndpoint(target);
          resolve(true);
        } catch (err) {
          reject(err);
        }
      };
      this.pendingMoves.add(move);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private moveToEndpoint(target: EndpointTarget): void {
    const origin = originOf(target.endpoint);
    this.app.getAgent().setInferenceTarget({
      ...target,
      ...(target.apiKey && origin ? { credentialOrigin: origin } : {}),
      authorizedDisclosureOrigins: [...new Set([...(this.app.getConfig().authorizedDisclosureOrigins ?? []), ...(origin ? [origin] : [])])],
    });
    this.emitSessionState();
  }

  private steerAck(id: string, status: SteerStatus, message: string, text?: string, attachment_ids?: string[]): void {
    this.emit({ type: "steer.ack", id, status, message, ...(text !== undefined ? { text: text } : {}),
      ...(attachment_ids?.length ? { attachment_ids } : {}) });
  }

  private attachmentContext(ids?: string[]): string | undefined {
    if (!ids?.length) return "";
    if (ids.some(id => !this.sessionAttachments.has(id))) return;
    return ids.map(id => `\n\n[Attachment ${id}]\n${this.sessionAttachments.get(id)}`).join("");
  }

  /**
   * Operator steering while work runs. Held by the agent and applied at its next step boundary; if the turn is already
   * finishing it starts a follow-up turn; if nothing is running it starts a turn. Never applied twice, never dropped
   * without telling the client (which then gets the text back).
   */
  private steer(id: string, text: string, attachment_ids?: string[]): void {
    const context = this.attachmentContext(attachment_ids);
    if (context === undefined) {
      this.steerAck(id, "rejected", "Unknown attachment; your message is back in the composer.", text, attachment_ids);
      return;
    }
    // Seen by this process, or recorded in the session's objective ledger (applied before a restart and resume).
    if (this.steerSeen.has(id) || this.app.getAgent().getObjective()?.steering.some((s) => s.id === id) || this.app.getAgent().getObjective()?.steeringConflicts?.some((c) => c.id === id)) {
      this.steerAck(id, "duplicate", "Already received; it is not applied again.");
      return;
    }
    this.steerSeen.add(id);
    if (this.shutdownPromise) {
      this.steerAck(id, "rejected", "The sidecar is shutting down; your message was not applied.", text, attachment_ids);
      return;
    }
    if (!this.activeTurn) {
      this.runJob(id, undefined, (signal) =>
        this.gatedTurn(id, text + context, signal, {
          admitted: () => {
            this.history.push(text.trim());
            this.steerAck(id, "applied", "Nothing was running, so your message started a new turn.");
          },
          refused: (message) => this.steerAck(id, "cancelled", `${message} Your message is back in the composer.`, text, attachment_ids),
        }),
      );
      return;
    }
    if (this.activeSpec) {
      const name = this.activeSpec.name === "!" ? "!" : `/${this.activeSpec.name}`;
      this.steerAck(id, "rejected", `${name} is running, and steering applies to agent turns; your message is back in the composer.`, text, attachment_ids);
      return;
    }
    // Messages already waiting for their own turn come first: a later one never overtakes them.
    if (this.followUps.length) {
      this.followUps.push({ id, text, attachment_ids });
      this.steerAck(id, "deferred", "The turn is finishing; your message runs as its own follow-up turn once the turns before it have ended.");
      return;
    }
    this.steeringMessages.set(id, { text, attachment_ids });
    const queued = this.app.getAgent().queueSteering(id, text + context);
    if (queued.status === "queued") {
      this.history.push(text.trim());
      this.steerAck(id, "queued", "Steering queued; the agent applies it at its next step.");
      return;
    }
    if (queued.status === "duplicate") {
      this.steerAck(id, "duplicate", "Already received; it is not applied again.");
      return;
    }
    if (queued.status === "conflict") {
      const negates = (queued.requirements ?? []).join(", ");
      if (queued.held) this.steerAck(id, "held", `Held: this would drop ${negates}. Nothing changed; decide on the approval prompt.`);
      else {
        this.steeringMessages.delete(id);
        this.steerAck(id, "rejected", `This would drop ${negates}, which needs your decision, and none could be asked; the conflict is recorded and nothing changed. Your message is back in the composer.`, text, attachment_ids);
      }
      return;
    }
    if (queued.status === "no_active_turn") {
      this.steeringMessages.delete(id);
      this.followUps.push({ id, text, attachment_ids });
      this.steerAck(id, "deferred", "The turn is finishing; your message runs as its own follow-up turn once the turns before it have ended.");
      return;
    }
    const unhandled: never = queued.status;
    throw new Error(`unhandled steering status ${String(unhandled)}`);
  }

  /**
   * Runs the oldest deferred message as its own follow-up turn under its own id. Later ones wait: when this turn
   * ends the settle path starts the next, so each message is a separate user message and a separate turn, in the
   * order sent, never joined into one (D-18).
   */
  private startFollowUp(): void {
    const next = this.followUps.shift()!;
    this.runJob(next.id, undefined, (signal) =>
      this.gatedTurn(next.id, next.text + (this.attachmentContext(next.attachment_ids) ?? ""), signal, {
        admitted: () => {
          this.history.push(next.text.trim());
          this.steerAck(next.id, "applied", "Applied as a follow-up turn.");
        },
        refused: (message) => {
          // The messages behind it would be refused too: return them now, in order, rather than probing again for each.
          for (const f of [next, ...this.followUps.splice(0)]) this.steerAck(f.id, "cancelled", `${message} Your message is back in the composer.`, f.text, f.attachment_ids);
        },
      }),
    );
  }

  private cancel(): void {
    this.returnFollowUps();
    this.dropPendingCompactions("cancelled with the running work");
    const spec = this.activeSpec;
    if (this.activeTurn && spec && !spec.cancellable) {
      const name = spec.name === "!" ? "!" : `/${spec.name}`;
      this.emit({ type: "notice", text: `${name} cannot be cancelled; it finishes on its own.` });
      return;
    }
    this.turnAbort?.abort(new Error("operator cancel"));
  }

  private returnFollowUps(): void {
    for (const f of this.followUps.splice(0)) this.steerAck(f.id, "cancelled", "Cancelled before it could start; your message is back in the composer.", f.text, f.attachment_ids);
  }

  /** Reports BUSY for `id` when a turn or command is running or the sidecar is shutting down. */
  private rejectBusy(id: string): boolean {
    if (!this.shutdownPromise && !this.activeTurn) return false;
    const message = this.shutdownPromise ? "The sidecar is shutting down." : "A turn or command is running; cancel it or wait for its result.";
    this.emit({ type: "error", id, code: "BUSY", message });
    return true;
  }

  /**
   * /compact while a turn or command runs. During an agent turn the agent holds it until the turn's next step boundary
   * (after the in-flight inference and its tool batch, approvals included, have settled) or the turn's end. While another
   * command runs, it waits here and runs as its own job afterwards. Each request is acknowledged now (notice) and gets
   * its outcome later (slash.result for its id). A duplicate shares the queued request's outcome; at most one request
   * per kind (default, --llm) waits; cancellation and shutdown end waiting requests with that outcome.
   */
  private queueCompaction(id: string, llm: boolean): void {
    const queued = this.app.getAgent().requestCompaction(id, llm);
    if (queued.status !== "no_active_turn") {
      this.emit({ type: "notice", text: queued.message });
      return;
    }
    const existing = this.pendingCompactions.find((p) => p.llm === llm);
    if (existing) {
      existing.ids.push(id);
      this.emit({ type: "notice", text: `A /compact${llm ? " --llm" : ""} is already waiting; this request shares its outcome.` });
      return;
    }
    this.pendingCompactions.push({ ids: [id], llm });
    this.emit({ type: "notice", text: `/compact${llm ? " --llm" : ""} queued: it runs when the current command finishes.` });
  }

  private compactionResult(ids: string[], ok: boolean, message: string): void {
    for (const id of ids) this.emit({ type: "slash.result", id, command: "compact", success: ok, output: message });
  }

  /** Ends waiting /compact requests that will not run. */
  private dropPendingCompactions(reason: string): void {
    for (const p of this.pendingCompactions) this.compactionResult(p.ids, false, `/compact was not run: ${reason}.`);
    this.pendingCompactions = [];
  }

  /** Runs one turn or command as the session's only activity. Busy is reported before `body` starts. */
  private runJob(id: string, spec: SlashSpec | undefined, body: (signal: AbortSignal) => Promise<void>): void {
    const abort = new AbortController();
    this.turnAbort = abort;
    this.activeSpec = spec;
    let settle!: () => void;
    this.activeTurn = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.emitSessionState();
    void body(abort.signal)
      .catch((err) => this.emit({ type: "error", id, code: "INTERNAL", message: errorText(err) }))
      .finally(() => {
        // Before anything else can start: the next turn, a queued one too, runs on the server that was chosen.
        for (const move of [...this.pendingMoves]) move();
        this.pendingMoves.clear();
        this.activeTurn = undefined;
        this.turnAbort = undefined;
        this.activeSpec = undefined;
        // Queued /compact runs before anything else starts, without an idle state in between.
        if (this.pendingCompactions.length && !this.shutdownPromise) {
          const pending = this.pendingCompactions;
          this.pendingCompactions = [];
          settle();
          this.runJob(pending[0].ids[0], findSlash("compact"), async (signal) => {
            for (const p of pending) {
              if (signal.aborted || this.shutdownPromise) {
                this.compactionResult(p.ids, false, "/compact was not run: cancelled.");
                continue;
              }
              try {
                const result = await this.app.getAgent().compactNow(p.llm, signal);
                this.compactionResult(p.ids, result.ok, result.message);
              } catch (error) {
                this.compactionResult(p.ids, false, errorText(error));
              }
            }
          });
          return;
        }
        if (this.pendingCompactions.length) this.dropPendingCompactions("the sidecar is shutting down");
        // Deferred steering starts its turn without an idle state in between, so nothing can slip into the gap.
        if (this.followUps.length && !this.shutdownPromise) {
          settle();
          this.startFollowUp();
          return;
        }
        this.emitSessionState();
        settle();
        if (this.pendingGoalContinue && this.negotiated && !this.shutdownPromise)
          queueMicrotask(() => this.continueAttachedGoal());
      });
  }

  private submit(id: string, text: string): void {
    if (this.rejectBusy(id)) return;
    this.runJob(id, undefined, (signal) =>
      this.gatedTurn(id, text, signal, {
        admitted: () => this.history.push(text.trim()),
        refused: (message) => this.emit({ type: "error", id, code: "NO_PROVIDER", message }),
      }),
    );
  }

  /**
   * The one way a prompt, a steer that starts a turn and a follow-up start a turn. When start-up found nothing answering,
   * it waits for that probe, asks again (the operator may have connected a provider or started a server since) and
   * refuses with the reason rather than entering a retry loop. A cancelled probe says nothing about the provider: the
   * gate stays and the turn does not run.
   */
  private async gatedTurn(
    id: string,
    text: string | any[],
    signal: AbortSignal,
    hooks: { admitted?: () => void; refused: (message: string) => void },
    turnArgs?: { title?: string; checkpoint?: string; step?: boolean },
  ): Promise<void> {
    // Cancelled while the gate was checking: the message is reported back (never silently dropped), not run.
    const cancelled = "Cancelled before it was sent.";
    await this.startupProbe;
    // With no known problem a cancel is the turn's own business (it reports INTERRUPTED); only the gate reports it here.
    if (this.providerProblem) {
      const problem = await this.app.getAgent().probeEndpointProblem(signal);
      if (signal.aborted) return hooks.refused(cancelled);
      this.providerProblem = problem?.blocking ? problem : undefined;
      if (this.providerProblem) {
        hooks.refused(noProviderRefusal(this.providerProblem));
        return;
      }
    }
    hooks.admitted?.();
    await this.turn(id, text, turnArgs?.title ?? String(text), turnArgs?.checkpoint ?? `Turn: ${String(text).slice(0, 30)}`, signal, turnArgs?.step);
  }

  private observerFor(turnId: string, durable = false): AgentObserver {
    const open = new Map<number, string>();
    const children = new Map<number, ChildKey>();
    const childProfiles = new Map<number, string>();
    const refusals = new Set<number>();
    // The evidence ledger is a sink of its own, so its copy of the tool name is sanitized before it is stored; the events carry the raw name.
    return {
      onChildDetail: ({ dispatch, kind, text }) => {
        const key = children.get(dispatch);
        if (key && key.session === this.sessionId) {
          this.appendChildDetail(key, kind, text);
          if (kind === "status" && (text === "running" || text === "needs_input"))
            this.emit({ type: "child.status", key, ...(this.childStableIds.get(dispatch) ? { child_id: this.childStableIds.get(dispatch) } : {}), profile: childProfiles.get(dispatch) ?? "delegate", status: text });
          if (this.anyNegotiated() && kind === "status" && text === "running") this.emitSessionState();
        }
      },
      onAssistantDelta: (delta) => this.emit({ type: "assistant.delta", turn_id: turnId, text: delta }),
      onToolStart: ({ dispatch, callId, tool: rawTool, args, child_id: childId }) => {
        const tool = rawTool;
        const subject = toolSubject(args, rawTool);
        const detail = tool === "spawn_subagent" ? delegateInputLabels(subject, args.inputs, durable) : args;
        const evidence = this.evidence.start(turnId, redactThenCap(rawTool, 200), subject, detail);
        open.set(dispatch, evidence);
        if (tool === "spawn_subagent" && [this.sessionId, callId, evidence].every(v => v.length > 0 && Buffer.byteLength(v) <= 160)) {
          children.set(dispatch, { session: this.sessionId, parent: callId, child: evidence });
          this.childTargets.set(childKey(children.get(dispatch)!), dispatch);
          childProfiles.set(dispatch, subject);
          if (childId) { this.childIds.set(childId, dispatch); this.childStableIds.set(dispatch, childId); }
        }
        this.emit({ type: "tool.start", turn_id: turnId, call_id: callId, tool, subject, evidence, ...(childId ? { child_id: childId } : {}), ...(tool === "spawn_subagent" ? { profile: subject } : {}), ...(tool === "run_command" ? { display_title: shellTitle(args) } : {}) });
      },
      onToolEnd: ({ dispatch, callId, tool: rawTool, success, output, error, denied, delegate }) => {
        const tool = rawTool;
        const refused = delegate?.outcome === "invalid" || delegate?.outcome === "not_started";
        if (refused && refusals.has(dispatch)) return;
        if (refused) refusals.add(dispatch);
        const evidence = open.get(dispatch) ?? (refused ? this.evidence.start(turnId, tool, delegate.profile, {}) : "");
        if (tool === "spawn_subagent" && !evidence) return;
        open.delete(dispatch);
        const child = children.get(dispatch);
        if (child) {
          const stableChildId = this.childStableIds.get(dispatch);
          this.childTargets.delete(childKey(child));
          childProfiles.delete(dispatch);
          for (const [id, target] of this.childIds) if (target === dispatch) this.childIds.delete(id);
          this.childStableIds.delete(dispatch);
          const outcome = delegate?.outcome ?? (success ? "completed" : "failed");
          const status = outcome === "invalid" || outcome === "not_started" || outcome === "denied" ? "blocked" : outcome;
          this.appendChildDetail(child, "status", status);
          this.emit({ type: "child.status", key: child, ...(stableChildId ? { child_id: stableChildId } : {}), profile: delegate?.profile ?? "delegate", status });
          this.childStream.finish(child);
          if (this.anyNegotiated()) this.emitSessionState();
        }
        const declined = denied === true && this.operatorDeclined;
        if (denied === true) this.operatorDeclined = false;
        this.evidence.end(evidence, success, output, error, declined);
        if (declined && evidence) {
          this.deniedCallIds.set(evidence, callId);
          const deniedRecord = this.readDeniedApprovalsFor(this.sessionId).find((entry) => entry.callId === callId);
          if (deniedRecord?.proposedDiffPreview) {
            this.evidence.attachDiff(evidence, deniedRecord.proposedDiffPreview);
          }
        }
        const record = this.evidence.get(evidence);
        if (record && tool === "spawn_subagent") {
          record.delegate = delegate ?? {profile: record.subject, outcome: declined ? "denied" : success ? "completed" : "failed"};
          record.durationMs = record.delegate.duration_ms ?? null;
        }
        // A denial is the operator's own decision: say so in a sentence, not the model-facing text.
        const summary: ToolSummary = declined ? { summary: DENIED_BY_OPERATOR, lines: 1 } : toolSummary(success, output, error);
        this.emit({
          type: "tool.end", turn_id: turnId, call_id: callId, tool, success, evidence,
          ...summary,
          ...record?.delegate,
          ...((this.evidence.get(evidence)?.output.length ?? 0) > MAX_DETAIL ? { detail_capped: true } : {}),
          ...(declined ? { denied: true as const } : {}),
        });
        if (success && tool === "update_plan") this.emit(this.sessionStateEvent());
      },
      onProviderRecovery: ({ record, discardedPartialOutput }) => {
        const status = providerRecoveryStatus(record, discardedPartialOutput);
        if (status) this.emit({ type: "notice", ...status });
      },
      onStreamStall: ({ stalled, silentSecs }) =>
        this.emit({ type: "stream.stall", turn_id: turnId, stalled, silent_secs: silentSecs }),
      onActivity: ({ phase, step, segment, tool, subject }) =>
        this.emit({
          type: "activity",
          turn_id: turnId,
          phase,
          step,
          segment,
          ...this.budget(),
          ...(tool ? { tool: tool } : {}),
          ...(tool === "spawn_subagent" ? {profile: subject || "profile unavailable"} : {}),
          ...(subject ? { subject: subject } : {}),
        }),
      onFileChange: ({ dispatch, callId, path: file, change }) => {
        const checkpoint = this.turnCheckpoints.get(turnId);
        if (checkpoint) {
          try { this.app.getCheckpointManager().recordTurnPaths(checkpoint.id, checkpoint.turnId, [file]); }
          catch (error) { this.emit({ type: "notice", text: `Could not record the turn checkpoint path: ${errorText(error)}` }); }
        }
        const evidence = open.get(dispatch) ?? "";
        const safe = formatSafeSidecarText(change.diff);
        const fullPath = this.keepOperationDiff(evidence, callId, safe);
        this.evidence.attachDiff(evidence, safe, fullPath);
        const { preview, truncated, totalLines } = previewDiff(safe, DIFF_PREVIEW_LINES, DIFF_PREVIEW_CHARS);
        this.emit({
          type: "file.diff",
          turn_id: turnId,
          call_id: callId,
          evidence,
          path: file,
          kind: change.kind,
          added: change.added,
          removed: change.removed,
          preview,
          truncated,
          total_lines: totalLines,
          diff_lines: countDiffLines(safe),
          hunks: change.hunks ?? 0,
          ...(fullPath ? { full_path: fullPath } : {}),
          ...(change.note ? { note: change.note } : {}),
        });
      },
      onContinuation: ({ kind, n, max, detail }) => {
        const text =
          kind === "requirements"
            ? `Requirements still open (${redactThenCap(detail, 120)}): Nexus asked the agent to continue (${n} of ${max}).`
            : `The agent repeated ${redactThenCap(detail, 200)} with an unchanged result: Nexus told it to change approach (${n} of ${max}).`;
        this.emit({ type: "notice", text: text });
      },
      onNotice: (text) => this.emit({ type: "notice", text: text }),
      onCompaction: ({ id, ok, message }) => this.compactionResult([id], ok, message),
      onSteering: ({ id, status, step, text, reason }) => {
        const original = this.steeringMessages.get(id);
        this.steeringMessages.delete(id);
        if (status === "applied") this.steerAck(id, "applied", `Applied at step ${step}.`);
        else this.steerAck(id, "cancelled", `Not applied: ${reason ?? "the turn ended first"}. Your message is back in the composer.`, original?.text ?? text, original?.attachment_ids);
      },
    };
  }

  private appendChildDetail(key: ChildKey, kind: ChildKind, text: string): void {
    if (key.session !== this.sessionId) return;
    // The first gate and input details arrive before "running"; only a call refused before it started leaves no history.
    if (!this.childStream.has(key) && kind === "status" && text !== "running" && text !== "needs_input") return;
    const event = this.childStream.append(key, kind, text);
    if (event && this.childSubscriptions.has(childKey(key))) this.emit({ type: "child.detail", event });
  }

  /** The running turn's budget as the client shows it: total steps (across segments) and the time limit. */
  private budget(): { max_steps?: number; max_minutes?: number } {
    const config = this.app.getConfig();
    const continuation = config.continuation;
    // Only limits the operator set are shown as limits; an unbounded budget sends none (the client shows "step N").
    if (!continuation) return { max_steps: config.maxSteps };
    return {
      ...(Number.isFinite(continuation.maxTotalSteps) ? { max_steps: continuation.maxTotalSteps } : {}),
      ...(Number.isFinite(continuation.maxTurnMinutes) ? { max_minutes: Math.ceil(continuation.maxTurnMinutes!) } : {}),
    } as { max_steps?: number; max_minutes?: number };
  }

  private confirmFor(turnId: string, signal: AbortSignal) {
    return (
      tool: string,
      args: Record<string, unknown>,
      question?: AbortSignal,
      options?: { requireOperatorDecision?: boolean; onApprovalContext?: (ctx: ApprovalDecisionContext) => void },
    ) => {
      const requireOperatorDecision = options?.requireOperatorDecision === true;
      if (!requireOperatorDecision && this.alwaysApprove && tool !== DELIBERATE_APPROVAL) return Promise.resolve(true);
      return this.requestApproval(
        turnId,
        question ? AbortSignal.any([signal, question]) : signal,
        tool,
        args,
        requireOperatorDecision,
        options?.onApprovalContext,
      );
    };
  }

  /** One agent turn: checkpoint, run, save the session, report the result. `step`: one cycle of the unfinished objective. */
  private async turn(turnId: string, prompt: string | any[], label: string, checkpoint: string, signal: AbortSignal, step = false): Promise<void> {
    const agent = this.app.getAgent();
    let allowSensitiveCheckpoint = false;
    try {
      agent.enterNamedWorktreeBeforeTurn(); // the snapshot is of the worktree the turn edits
    } catch (err) {
      this.emit({ type: "error", id: turnId, code: "INTERNAL", message: formatSafeSidecarText(errorText(err)) });
      return;
    }
    if (this.app.getConfig().readOnly) {
      // Read-only turns cannot change the workspace, so a workspace rollback snapshot is unnecessary.
      agent.setCheckpointReadOnlyFallback(false);
    } else {
      let checkpointReady = false;
      while (!checkpointReady) {
        try {
          const checkpointTurn = randomUUID();
          const savedCheckpoint = this.app.getCheckpointManager().createCheckpoint(
            checkpoint,
            { turnId: checkpointTurn, ...(allowSensitiveCheckpoint ? { allowSensitive: true } : {}) },
          );
          this.turnCheckpoints.set(turnId, { id: savedCheckpoint.id, turnId: checkpointTurn });
          const previousApprovalMode = agent.getApprovalMode();
          agent.setCheckpointReadOnlyFallback(false);
          if (agent.getApprovalMode() !== previousApprovalMode) this.emitSessionState();
          checkpointReady = true;
        } catch (err) {
          const sensitiveContentBlocked = err instanceof SensitivePersistenceError;
          const failure = capText(
            formatSafeSidecarText(errorText(err))
              .replace(/\s+/g, " ")
              .trim()
              .replace(/;\s*no checkpoint was written\.?$/i, ""),
            100,
          );
          const message = sensitiveContentBlocked
            ? undefined
            : `Checkpoint failed: ${failure}. No checkpoint was written. Choose 1 read-only, 2 continue without a rollback checkpoint, 3 retry checkpoint normally, 4 cancel this turn, or 5 re-enter the instruction.`;
          const choices: readonly CheckpointChoice[] = sensitiveContentBlocked
            ? ["read_only", "without_checkpoint", "allow_sensitive", "cancel", "other"]
            : ["read_only", "without_checkpoint", "retry", "cancel", "other"];
          const choice = await this.requestCheckpointChoice(turnId, signal, message, choices);
          if (choice === "cancel" || choice === "other") {
            const message = choice === "other"
              ? "This turn was not started. Enter a different instruction in the composer."
              : "This turn was cancelled before it started.";
            this.emit({ type: "error", id: turnId, code: "INTERNAL", message });
            return;
          }
          if (choice === "read_only") {
            agent.setCheckpointReadOnlyFallback(true);
            this.emit({ type: "notice", text: "Continuing this turn in read-only mode as requested. Workspace changes, unsafe commands, external actions, and delegation are disabled." });
            this.emitSessionState();
            checkpointReady = true;
          } else if (choice === "without_checkpoint") {
            const previousApprovalMode = agent.getApprovalMode();
            agent.setCheckpointReadOnlyFallback(false);
            if (agent.getApprovalMode() !== previousApprovalMode) this.emitSessionState();
            this.emit({ type: "notice", text: "Continuing in the current mode without a rollback checkpoint, as requested." });
            checkpointReady = true;
          } else if (choice === "retry") {
            this.emit({ type: "notice", text: "Retrying checkpoint without changing sensitive-persistence settings. The turn remains paused until the retry succeeds or you choose another option." });
          } else if (choice === "allow_sensitive") {
            allowSensitiveCheckpoint = true;
            this.emit({ type: "notice", text: "Retrying checkpoint with sensitive persistence allowed, as requested; this may persist sensitive workspace content. The turn will wait until the retry succeeds or you choose another option." });
          }
        }
      }
    }
    if (typeof prompt === "string" && !step) {
      const decision = agent.objectiveDecision(prompt);
      if (decision.kind === "amend") {
        this.emit({
          type: "notice",
          text: `This message continues the unfinished objective (${decision.unresolved} unresolved requirement${decision.unresolved === 1 ? "" : "s"}); its numbered items, if any, are added to it. /requirements clear starts a new objective.`,
        });
      }
    }
    agent.setObserver(this.observerFor(turnId));
    this.sessionTitle = label;
    // Work done so far, and changes still awaiting verification, survive the process ending mid-turn.
    agent.setProgressListener(() => this.saveSession(label));
    const droppedStart = agent.integratorEventsDropped();
    let turn: TurnResult;
    let notificationFailed = false;
    let receipts: TurnUsageReceipt[];
    try {
      const measured = await UsageLedger.global().withTurnUsage(async () => {
        try {
          return await agent.runTurn(prompt, this.confirmFor(turnId, signal), step ? { signal, step: true, resume: true } : { signal });
        } catch (err) {
          notificationFailed = err instanceof TurnNotificationError;
          return failedTurnFromError(err, this.budget().max_steps, agent.hasUnverifiedChanges());
        }
      });
      turn = measured.value;
      receipts = measured.receipts;
    } finally {
      agent.setObserver(undefined);
      this.turnCheckpoints.delete(turnId);
      agent.setProgressListener(() => this.saveSession(this.sessionTitle));
    }
    let saved: boolean;
    try {
      saved = withDurableSync(() => this.saveSession(label, turn));
    } catch (err) {
      saved = false;
      this.emit({ type: "notice", text: `The session could not be saved: ${errorText(err)}` });
    }
    const { heading, line } = summarizeTurn(turn);
    const projected = projectTurn(turn);
    this.lastTurn = { heading, turn: projected };
    const summary = turn.execution === "COMPLETED" ? agent.getCompletionSummary() : undefined;
    let receiptId: string | undefined;
    try {
      receiptId = bindTurnReceiptId(this.app.getActiveValidationReceipt(), turn);
    } catch {
      // A receipt lookup failure must not stop or mislabel a completed turn.
    }
    const usage = sumTurnUsage(receipts);
    const dropped = agent.integratorEventsDropped() - droppedStart;
    agent.observeIntegrator({ kind: "turn.result", turn_id: turnId, heading: forIntegrator(heading), line: forIntegrator(line), execution: projected.execution });
    this.emit({
      type: "turn.result",
      turn_id: turnId,
      heading: heading,
      line: line,
      turn: projected,
      model_summary: summary
        ? { summary: summary.summary, ...(summary.notes ? { notes: summary.notes } : {}) }
        : null,
      saved,
      ...(receiptId !== undefined ? { receipt_id: receiptId } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(dropped > 0 ? { integrator_events_dropped: dropped } : {}),
    });
    if (notificationFailed) this.emit({ type: "notice", text: "Turn notification failed." });
  }

  private requestApproval(
    turnId: string,
    signal: AbortSignal,
    tool: string,
    args: Record<string, unknown>,
    requireOperatorDecision = false,
    onApprovalContext?: (ctx: ApprovalDecisionContext) => void,
  ): Promise<boolean> {
    if (!requireOperatorDecision && this.alwaysApprove && tool !== DELIBERATE_APPROVAL) return Promise.resolve(true);
    const queued = this.approvalTail.then(() => this.openApproval(turnId, signal, tool, args, requireOperatorDecision, onApprovalContext));
    this.approvalTail = queued.catch(() => {});
    // A cancel also answers a question that still waits for another one. openApproval does not open it then.
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => resolve(false);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      queued.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  private openApproval(
    turnId: string,
    signal: AbortSignal,
    tool: string,
    args: Record<string, unknown>,
    requireOperatorDecision = false,
    onApprovalContext?: (ctx: ApprovalDecisionContext) => void,
  ): Promise<boolean> {
    if (tool !== DELIBERATE_APPROVAL) this.operatorDeclined = false;
    if (!requireOperatorDecision && this.alwaysApprove && tool !== DELIBERATE_APPROVAL) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);
    const id = `approval-${++this.approvalSeq}`;
    let declinedByOperator = false;
    onApprovalContext?.({
      approvalId: id,
      turnId,
      isOperatorDenial: () => declinedByOperator,
    });
    return new Promise<boolean>((resolve) => {
      const onAbort = () => settle(false);
      const settle = (approved: boolean) => {
        signal.removeEventListener("abort", onAbort);
        this.pendingApproval = undefined;
        resolve(approved);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const request: SidecarEvent = {
        type: "approval.request",
        id,
        turn_id: turnId,
        tool,
        subject: toolSubject(args, tool),
        preview: redactedJson(args),
        review: approvalReview(tool, args, this.app.getConfig().workspace),
      };
      this.pendingApproval = {
        requireOperatorDecision,
        id,
        tool,
        markOperatorDeclined: () => { declinedByOperator = true; },
        settle,
        event: request,
      };
      this.emit(request);
    });
  }

  private resolveApproval(id: string, approved: boolean, always: boolean): void {
    const pending = this.pendingApproval;
    if (!pending || pending.id !== id) {
      this.emit({ type: "error", id, code: "NO_PENDING_APPROVAL", message: `No pending approval with id ${id}.` });
      return;
    }
    if (approved && always && pending.tool !== DELIBERATE_APPROVAL && !this.mayRememberAlways()) always = false;
    if (pending.requireOperatorDecision) always = false;
    if (approved && always && pending.tool !== DELIBERATE_APPROVAL) {
      this.alwaysApprove = true;
      this.mode = "auto";
      this.app.getAgent().setApprovalMode("auto");
      this.emitSessionState();
    }
    // Only the operator's own Deny says "denied by you"; a cancelled turn or a shutdown settles the approval as false too.
    if (pending.tool !== DELIBERATE_APPROVAL) {
      this.operatorDeclined = !approved;
      if (!approved) pending.markOperatorDeclined();
    }
    pending.settle(approved);
  }

  /**
   * GV-1: whether an "always" answer may switch this session to approving without asking. Under
   * `approval.disable_auto` it may not: the client's answer approves the one call it was given for, the mode and this
   * server's own approve-everything state stay as they are, and the operator is told which policy decided. Decided
   * here, so no client can remember the answer on the operator's behalf.
   */
  private mayRememberAlways(): boolean {
    const clamp = clampAlwaysApproval(this.app.getAgent().getBridge().getSecurityManager().getEffectivePolicy());
    if (clamp.notice) this.emit({ type: "notice", text: clamp.notice });
    return clamp.remember;
  }

  private requestCheckpointChoice(
    turnId: string,
    signal: AbortSignal,
    message = "Sensitive content blocked the checkpoint. Choose 1 read-only, 2 continue without a rollback checkpoint, 3 create a checkpoint anyway (may persist sensitive content), 4 cancel this turn, or 5 re-enter the instruction.",
    choices: readonly CheckpointChoice[] = ["read_only", "without_checkpoint", "allow_sensitive", "cancel", "other"],
  ): Promise<CheckpointChoice> {
    if (signal.aborted) return Promise.resolve("cancel");
    const id = `checkpoint-choice-${++this.approvalSeq}`;
    return new Promise((resolve) => {
      const settle = (choice: CheckpointChoice) => {
        signal.removeEventListener("abort", onAbort);
        this.pendingCheckpointChoice = undefined;
        resolve(choice);
      };
      const onAbort = () => settle("cancel");
      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingCheckpointChoice = { id, choices, settle };
      this.emit({
        type: "checkpoint.choice.request",
        id,
        turn_id: turnId,
        message,
      });
    });
  }

  private resolveCheckpointChoice(id: string, choice: CheckpointChoice): void {
    const pending = this.pendingCheckpointChoice;
    if (!pending || pending.id !== id) {
      this.emit({ type: "error", id, code: "NOT_FOUND", message: `No pending checkpoint choice with id ${id}.` });
      return;
    }
    if (!pending.choices.includes(choice)) {
      this.emit({ type: "error", id, code: "BAD_REQUEST", message: "That choice is not available for this checkpoint failure." });
      return;
    }
    pending.settle(choice);
  }

  private slash(id: string, command: string, args: string): void {
    if (this.app.getAgent().getApprovalMode() === "read-only" && !readOnlySlashAllowed(command, args)) {
      this.emit({
        type: "slash.result",
        id,
        command: command.trim().replace(/^\//, "").toLowerCase(),
        success: false,
        output: "This command is disabled while the session is in read-only mode.",
      });
      return;
    }
    // /compact while work runs is queued, never refused or run concurrently: see queueCompaction.
    if (command.trim().replace(/^\//, "").toLowerCase() === "compact" && this.activeTurn && !this.shutdownPromise) {
      this.queueCompaction(id, args.split(/\s+/).includes("--llm"));
      return;
    }
    const name = findSlash(command)?.name;
    if (name === "btw" && (this.sideQuestionAbort || this.activeSpec?.name === "btw")) {
      this.emit({ type: "error", id, code: "BUSY", message: "A side question is already running." });
      return;
    }
    if (this.activeTurn && !this.shutdownPromise && name === "btw") {
      const controller = new AbortController();
      this.sideQuestionAbort = controller;
      void this.busySafeSlash(id, command, args, controller.signal).finally(() => {
        this.sideQuestionAbort = undefined;
      });
      return;
    }
    // Read-only diagnostics run beside a turn: they touch no conversation or workspace state the turn uses.
    if (this.activeTurn && !this.shutdownPromise && busySafe(command, args)) {
      void this.busySafeSlash(id, command, args);
      return;
    }
    if (this.rejectBusy(id)) return;
    this.runJob(id, findSlash(command), async (signal) => {
      const agent = this.app.getAgent();
      agent.setObserver(this.observerFor(id));
      let outcome: SlashOutcome;
      try {
        outcome = await routeSlash(this.slashHost(id), command, args, signal);
      } finally {
        agent.setObserver(undefined);
      }
      if (outcome.kind === "turn") {
        this.activeSpec = undefined;
        await this.gatedTurn(
          id,
          outcome.prompt,
          signal,
          {
            admitted: () => this.emit({ type: "slash.result", id, command: outcome.command, success: true, output: "", prompt: outcome.label }),
            refused: (message) => this.emit({ type: "error", id, code: "NO_PROVIDER", message }),
          },
          { title: outcome.title ?? outcome.label, checkpoint: outcome.checkpoint, step: outcome.step },
        );
        return;
      }
      if (outcome.command === "clear" && outcome.success) this.lastTurn = null;
      this.emit({
        type: "slash.result",
        id,
        command: outcome.command,
        success: outcome.success,
        // A diff keeps what the files say: control characters are made visible rather than removed.
        output: outcome.output,
        ...(outcome.format ? { format: outcome.format } : {}),
        ...(outcome.composer !== undefined ? { composer: outcome.composer } : {}),
        ...(outcome.clipboard !== undefined ? { clipboard: outcome.clipboard } : {}),
      });
    });
  }

  private async busySafeSlash(id: string, command: string, args: string, signal = new AbortController().signal): Promise<void> {
    try {
      const outcome = await routeSlash(this.slashHost(id), command, args, signal);
      if (outcome.kind !== "reply") throw new Error(`/${command} cannot start a turn while another is running`);
      this.emit({
        type: "slash.result",
        id,
        command: outcome.command,
        success: outcome.success,
        output: outcome.output,
        ...(outcome.clipboard !== undefined ? { clipboard: outcome.clipboard } : {}),
      });
    } catch (err) {
      this.emit({ type: "error", id, code: "INTERNAL", message: errorText(err) });
    }
  }

  private slashHost(id: string): SlashHost {
    const observer = this.observerFor(id, true);
    const units = new Map<string,number>();
    let sequence = 0;
    return {
      onGoalProgress: record => this.publishGoalProgress(record),
      onDelegate: ({unitId,profile,result,reason,detail}) => {
        if (detail) {
          const dispatch = units.get(unitId);
          if (dispatch !== undefined) observer.onChildDetail?.({ dispatch, ...detail });
          return;
        }
        const dispatch = units.get(unitId) ?? ++sequence;
        const identity = {dispatch,callId:"team-" + dispatch,tool:"spawn_subagent"};
        if (!result) {
          units.set(unitId,dispatch);
          observer.onToolStart?.({...identity,profile,args:{profile}});
          observer.onActivity?.({phase:"tool",step:dispatch,segment:1,tool:identity.tool,subject:profile});
          return;
        }
        units.delete(unitId);
        const success = result.outcome === "completed";
        observer.onToolEnd?.({...identity,success,output:success ? reason ?? "" : "",error:success ? undefined : reason,delegate:result});
      },
      app: this.app,
      mode: () => this.app.getAgent().getApprovalMode(),
      setMode: (mode) => {
        const agent = this.app.getAgent();
        if (!agent.setApprovalMode(mode as ApprovalMode)) return false;
        this.mode = agent.getApprovalMode();
        if (this.mode !== "auto") this.alwaysApprove = false;
        this.emitSessionState();
        return true;
      },
      sessionId: () => this.sessionId,
      setSessionId: (sessionId) => {
        clearTimeout(this.goalPublishTimer);
        this.goalPublishTimer = undefined;
        this.childStream.clear();
        this.childSubscriptions.clear();
        this.sessionId = sessionId;
        this.pendingGoalContinue = undefined;
        this.goalRecord = undefined;
        this.goalSnapshot = null;
        // A new id is a new record: it is stamped when it is first saved.
        this.sessionCreatedAt = undefined;
        this.app.getAgent().bindSessionDiff(sessionId, this.app.getSessionManager().getSessionsDir());
      },
      checkpoints: () => this.app.getCheckpointManager(),
      setWorkspace: (dir) => {
        if (path.resolve(dir) === path.resolve(this.app.getConfig().workspace)) return;
        this.saveSession("Snapshot");
        this.setWorkspace(dir);
        this.sessionId = this.app.getSessionManager().generateSessionId();
        this.app.getAgent().bindSessionDiff(this.sessionId, this.app.getSessionManager().getSessionsDir());
        this.saveSession("Workspace changed");
      },
      saveSession: (title) => this.saveSession(title),
      resumeSession: (sessionId) => this.resumeSession(sessionId),
      history: () => this.history,
      confirm: (signal) => this.confirmFor(id, signal),
      requestApproval: (tool, args, signal) => this.requestApproval(id, signal, tool, args),
      receipt: () => this.receipt(),
      isBusy: () => Boolean(this.app.getAgent().getTurnLifecycle()),
    };
  }

  /**
   * Writes an operation's complete (already redacted) diff beside the saved session, so it can be reviewed whole
   * after the in-memory record is cut to MAX_DIFF_DETAIL or dropped with the oldest records. Returns its path, or
   * undefined when it could not be written (the in-memory record is then the only copy, and says so).
   */
  private keepOperationDiff(evidence: string, callId: string, diff: string): string | undefined {
    if (!diff) return undefined;
    try {
      const name = `${evidence}-${callId}`.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 160);
      const file = this.app.getSessionManager().operationDiffPath(this.sessionId, name);
      writePrivateFile(file, diff.endsWith("\n") ? diff : `${diff}\n`);
      this.diffFiles.set(evidence, file);
      return file;
    } catch {
      return undefined;
    }
  }

  private toolDetail(id: string, evidence: string): void {
    const record = this.evidence.get(evidence);
    const kept = this.diffFiles.get(evidence);
    if (!record && kept) {
      // The record was dropped with the oldest; the complete diff is still on disk.
      let diff = "";
      try {
        diff = fs.readFileSync(kept, "utf8").replace(/\n$/, "");
      } catch {}
      if (diff) {
        this.observeDetail(evidence, "", "succeeded", "", "");
        this.emit({
          type: "tool.detail",
          id,
          evidence,
          tool: "",
          subject: "",
          status: "succeeded",
          args: "(not kept: only the latest " + MAX_EVIDENCE + " tool calls keep their arguments and output)",
          output: "",
          duration_ms: null,
          diff: diff,
          diff_chars: diff.length,
          diff_path: kept,
        });
        return;
      }
    }
    if (!record) {
      const mappedCallId = this.deniedCallIds.get(evidence);
      const denied = this.readDeniedApprovalsFor(this.sessionId).find(
        (entry) => entry.approvalId === evidence || entry.callId === evidence || (mappedCallId !== undefined && entry.callId === mappedCallId),
      );
      if (denied) {
        const argsSummary = JSON.stringify({
          targetPath: denied.targetPath,
          decision: denied.decision,
          approvalId: denied.approvalId,
          actor: denied.actor,
          ...(denied.subagentProfile ? { subagentProfile: denied.subagentProfile } : {}),
          ...(denied.beforeSha256 ? { beforeSha256: denied.beforeSha256 } : {}),
        }, null, 2);
        this.observeDetail(evidence, denied.tool, "denied", argsSummary, DENIED_BY_OPERATOR);
        this.emit({
          type: "tool.detail",
          id,
          evidence,
          ...(denied.subagentProfile ? { profile: denied.subagentProfile } : {}),
          tool: denied.tool,
          subject: denied.targetPath,
          status: "denied",
          args: argsSummary,
          output: DENIED_BY_OPERATOR,
          duration_ms: null,
          ...(denied.proposedDiffPreview !== undefined
            ? { diff: denied.proposedDiffPreview, diff_chars: denied.proposedDiffPreview.length }
            : {}),
        });
        return;
      }
      const message = `No record of tool call ${evidence}; only the latest ${MAX_EVIDENCE} are kept.`;
      this.emit({ type: "error", id, code: "NOT_FOUND", message });
      return;
    }
    this.observeDetail(evidence, record.tool, record.status, record.args, record.output);
    this.emit({
      type: "tool.detail",
      id,
      evidence,
      tool: record.tool,
      subject: record.subject,
      status: record.status,
      ...record.delegate,
      args: record.args,
      output: record.output,
      duration_ms: record.durationMs,
      ...(record.diff ? { diff: record.diff, diff_chars: record.diffChars ?? record.diff.length } : {}),
      ...(record.diffPath ? { diff_path: record.diffPath } : {}),
    });
  }

  /** N12: the same evidence a client asked to see, capped at 4 KiB per field. The integrator redacts nothing itself. */
  private observeDetail(evidence: string, tool: string, status: string, args: string, output: string): void {
    this.app.getAgent().observeIntegrator({ kind: "tool.detail", evidence, tool, status, args: forIntegrator(args), output: forIntegrator(output) });
  }

  private receipt(): ReceiptSection[] {
    return receiptSections(this.lastTurn, this.app.getActiveValidationReceipt() ?? null, this.app.getAgent().getObjective(), this.app.getAgent().getSandboxDenialEvents());
  }

  private setWorkspace(dir: string): void {
    if (path.resolve(dir) !== path.resolve(this.app.getConfig().workspace)) {
      this.pendingGoalContinue = undefined;
      this.goalRecord = undefined;
      this.goalSnapshot = null;
    }
    this.app.getAgent().setWorkspace(dir);
    this.app.getConfig().workspace = dir; // the app's checkpoint manager follows the workspace
  }

  /** Same record the REPL saves after each turn. Skipped (false) while the conversation holds only the system prompt; true once written. */
  private saveSession(title?: string, turn?: TurnResult): boolean {
    const agent = this.app.getAgent();
    const messages = agent.getMessages();
    if (messages.length <= 1) return false;
    const config = this.app.getConfig();
    const now = new Date().toISOString();
    const manager = this.app.getSessionManager();
    if (!this.sessionCreatedAt) {
      try {
        const existing = manager.loadSession(this.sessionId);
        if (existing?.id === this.sessionId && typeof existing.createdAt === "string" && !Number.isNaN(Date.parse(existing.createdAt))) {
          this.sessionCreatedAt = existing.createdAt;
        }
      } catch {}
    }
    this.sessionCreatedAt ??= now;
    // Originals compaction replaced are archived beside the session by the agent's archive sink before this record
    // (which names the committed compactions in `history`) is written.
    const receipt = this.app.getActiveValidationReceipt();
    const lastTurn = turn ?? agent.getLastTurnResult();
    // The recovery fields live in the agent's durable checkpoint; the session record replaces the whole task record.
    const durableState = this.app.getTaskState();
    const decisionMap = new Map<string, NonNullable<typeof durableState.decisionHistory>[number]>();
    for (const entry of [...(durableState.decisionHistory ?? []), ...(agent.getDecisionHistory?.() ?? [])]) {
      if (entry?.decisionId) decisionMap.set(entry.decisionId, entry);
    }
    const decisionHistory = [...decisionMap.values()];
    const rawCurrent = agent.getCurrentOperation?.() ?? durableState.currentOperation ?? null;
    const resolvedByHistory = rawCurrent ? decisionHistory.some((entry) =>
      entry && (entry.invocationId === rawCurrent.invocationId || entry.retryOfInvocationId === rawCurrent.invocationId)
      && (entry.type === "no_effect" || entry.type === "retry_authorized" || entry.type === "abandon")) : false;
    const currentOperation = resolvedByHistory ? (durableState.currentOperation ?? null) : rawCurrent;
    const agentUnresolved = resolvedByHistory
      ? (durableState.unresolvedOperations ?? []).filter((entry) => entry.invocationId !== rawCurrent?.invocationId)
      : agent.getUnresolvedOperations?.() ?? [];
    manager.saveSession(
      {
        id: this.sessionId,
        title: title ? title.slice(0, 60).replace(/\n/g, " ") : "Active Session",
        createdAt: this.sessionCreatedAt,
        updatedAt: now,
        workspace: config.workspace,
        model: config.model,
        ...agent.bypassMarker(durableState),
        endpoint: persistableEndpoint(config.endpoint),
        messages,
        settledTurns: agent.getSettledTurns(),
        sessionAttachments: Object.fromEntries(this.sessionAttachments),
        ...(typeof agent.getInferenceContextManifests === "function" ? { inferenceContextManifests: agent.getInferenceContextManifests() } : {}),
        unverifiedChangesPending: agent.hasUnverifiedChanges(),
        tokenStats: agent.getTokenStats(),
        // The authoritative task state, not only the conversation: plan, milestones, receipts, objective and history.
        activePlan: agent.getActivePlan(),
        milestones: agentMilestones(agent),
        validationReceipts: receipt ? [receipt] : [],
        objective: agent.getObjective() ?? null,
        findings: agent.getFindings(),
        ...(durableState.workingSet ? { workingSet: durableState.workingSet } : {}),
        history: agent.getHistoryCompleteness(),
        providerRecovery: durableState.providerRecovery,
        operation: durableState.operation,
        changeBaseline: durableState.changeBaseline,
        compactionProvenance: durableState.compactionProvenance,
        currentOperation,
        unresolvedOperations: agentUnresolved.length ? agentUnresolved : (durableState.unresolvedOperations ?? (currentOperation ? [currentOperation] : [])),
        decisionHistory: decisionHistory.length ? decisionHistory : durableState.decisionHistory,
        operationHistory: durableState.operationHistory,
        ...(turn ? { status: lifecycleStatusForTurn(turn) } : {}),
        ...(lastTurn ? { lastTurn } : {}),
      },
      agent.getWorkspacePathIdentity(),
    );
    return true;
  }

  private readDeniedApprovalsFor(sessionId: string): DeniedApprovalRecord[] {
    const manager = this.app.getSessionManager() as { readDeniedApprovals?: (id: string) => DeniedApprovalRecord[] };
    return typeof manager.readDeniedApprovals === "function" ? manager.readDeniedApprovals(sessionId) : [];
  }

  private resumeSession(id?: string, protocolRequestId?: string, preloadedSession?: SessionData): { ok: boolean; message: string } {
    const manager = this.app.getSessionManager();
    let session: SessionData | null;
    try {
      session = preloadedSession ?? (!id || id === "latest" ? manager.getLatestSession() : manager.loadSession(id));
    } catch (err: unknown) {
      return { ok: false, message: errorText(err) };
    }
    if (!session) return { ok: false, message: `Session not found: ${id || "latest"}` };
    if (!Array.isArray(session.messages)) return { ok: false, message: `Session ${session.id} is unreadable: it has no message list.` };
    if (protocolRequestId && session.workspace && path.resolve(session.workspace) !== path.resolve(this.app.getConfig().workspace ?? process.cwd())) {
      return { ok: false, message: "The requested session belongs to a different workspace." };
    }
    const agent = this.app.getAgent();
    const recovery = manager.recoverLoadedSession(session, {
      expectedWorkspace: this.app.getConfig().workspace,
      workspacePaths: [agent.getWorkspacePathIdentity()],
      candidateTracker: agent.getCandidateTracker(),
      worktreeManager: agent.getWorktreeManager(),
      authorityEngine: agent.getAuthorityEngine(),
      currentConfig: { readOnly: this.app.getConfig().readOnly, fullAccess: this.app.getConfig().fullAccess },
    });
    if (recovery.state.worktreeBinding) agent.restoreSessionWorktree(recovery);
    else if (session.workspace && fs.existsSync(session.workspace)) this.setWorkspace(session.workspace);
    else return { ok: false, message: `Session workspace is unavailable: ${session.workspace || "unknown"}` };
    // The id changes together with the conversation, so a save after a partial restore never overwrites the previous session's record.
    this.childStream.clear();
    this.childSubscriptions.clear();
    this.childTargets.clear();
    this.childIds.clear();
    this.childStableIds.clear();
    this.sessionAttachments.clear();
    for (const [id, text] of Object.entries(session.sessionAttachments ?? {})) {
      if (/^[A-Za-z0-9_-]{1,128}$/.test(id) && typeof text === "string" && Buffer.byteLength(text) <= 65536 && this.sessionAttachments.size < 256)
        this.sessionAttachments.set(id, text);
    }
    this.sessionId = session.id;
    this.pendingGoalContinue = undefined;
    this.goalRecord = undefined;
    clearTimeout(this.goalPublishTimer);
    this.goalPublishTimer = undefined;
    this.goalSnapshot = null;
    try {
      const attached = sessionGoalAttachment(this.app.getConfig(), session);
      this.pendingGoalContinue = attached.continueId ? { id: attached.continueId, session: session.id } : undefined;
      if (attached.record) this.publishGoalProgress(attached.record);
      if (attached.message) this.emit({ type: "notice", text: attached.message });
    } catch (error) { this.emit({ type: "notice", text: `Goal recovery: ${errorText(error)}` }); }
    this.sessionCreatedAt = typeof session.createdAt === "string" && !Number.isNaN(Date.parse(session.createdAt)) ? session.createdAt : undefined;
    this.app.getAgent().bindSessionDiff(session.id, manager.getSessionsDir());
    // What compaction replaced stays searchable after a resume (read_archive): only compactions this record committed.
    const sessionHistory = session.history as (typeof session.history & { committedCompactions?: unknown[] }) | undefined;
    const committedCompactions = Array.isArray(sessionHistory?.committedCompactions)
      ? sessionHistory.committedCompactions.filter((value: unknown): value is string => typeof value === "string")
      : [];
    let archiveRead: ReturnType<typeof manager.readArchivedHistory> | undefined;
    const archiveNotice = this.app.getAgent().restoreConversation(session, (committed) => {
      archiveRead = manager.readArchivedHistory(session.id, this.fullHistoryReplay ? new Set(committedCompactions) : committed);
      return archiveRead;
    });
    if (archiveNotice) this.emit({ type: "notice", text: archiveNotice });
    if (Array.isArray(session.activePlan)) this.app.getAgent().setActivePlan(session.activePlan);
    this.lastTurn = null;
    if (this.fullHistoryReplay) {
      const archive = archiveRead ?? manager.readArchivedHistory(session.id, new Set(committedCompactions));
      const audit = auditCompactionsOnResume(session.messages, archive, committedCompactions);
      const groups = archive.byCompaction;
      const invalidCommitted = committedCompactions.some((id) => {
        const group = groups?.get(id);
        return !group || !isCompactionRecord(group.record) || auditCompaction(id, group.record, group.messages).status !== "ok";
      });
      const unboundArchive = committedCompactions.length === 0 && archive.messages.length > 0;
      const expectedArchived = sessionHistory?.archivedMessages;
      const archiveCountMismatch = typeof expectedArchived === "number"
        ? expectedArchived !== archive.messages.length
        : archive.messages.length > 0;
      if (archive.unreadableLines || archive.missingCompactions.length || invalidCommitted || unboundArchive || archiveCountMismatch) {
        if (protocolRequestId) this.emit({ type: "session.resumed", id: protocolRequestId, session: session.id });
        this.emit({ type: "history", session: session.id, total: 0, page: 0, pages: 0, messages: [], error: "Retained session history is incomplete or failed integrity checks." });
      } else {
        const transcript = fullTranscript(this.app.getAgent().getMessages(), audit.trustedArchive);
        if (protocolRequestId) this.emit({ type: "session.resumed", id: protocolRequestId, session: session.id });
        this.emitHistory(session.id, withHarnessProvenance(transcript), session.lastTurn, true);
      }
    } else {
      if (protocolRequestId) this.emit({ type: "session.resumed", id: protocolRequestId, session: session.id });
      this.emitHistory(session.id, withHarnessProvenance(session.messages), session.lastTurn);
    }
    // The count of the conversation is in the history header shown just before; this names the session.
    return { ok: true, message: `Resumed session ${session.id}.` };
  }

  private resumeProtocolSession(requestId: string, sessionId: string): void {
    const manager = this.app.getSessionManager();
    let session: SessionData | null;
    try {
      session = manager.loadSession(sessionId);
    } catch (err) {
      if (err instanceof AmbiguousSessionResumeError) {
        this.emit({ type: "error", id: requestId, code: "NOT_FOUND", message: `Session id is ambiguous: ${sessionId}` });
      } else if (err instanceof SessionIdentityMismatchError) {
        this.emit({ type: "error", id: requestId, code: "NOT_PERMITTED", message: errorText(err) });
      } else {
        this.emit({ type: "error", id: requestId, code: "INTERNAL", message: `Could not read session ${sessionId}: ${errorText(err)}` });
      }
      return;
    }
    if (!session) {
      this.emit({ type: "error", id: requestId, code: "NOT_FOUND", message: `Session not found: ${sessionId}` });
      return;
    }
    if (session.id !== sessionId || !Array.isArray(session.messages)) {
      this.emit({ type: "error", id: requestId, code: session.id !== sessionId ? "NOT_FOUND" : "INTERNAL", message: "The requested session record is invalid or unreadable." });
      return;
    }
    try {
      const result = this.resumeSession(sessionId, requestId, session);
      if (!result.ok) {
        this.emit({ type: "error", id: requestId, code: /different workspace/.test(result.message) ? "NOT_PERMITTED" : "INTERNAL", message: result.message });
        return;
      }
      this.resumeRecoveryRequired = false;
      if (this.negotiated) queueMicrotask(() => this.continueAttachedGoal());
      this.emitSessionState();
    } catch (err) {
      this.resumeRecoveryRequired = true;
      this.emit({ type: "error", id: requestId, code: "INTERNAL", message: errorText(err) });
    }
  }

  /**
   * The resumed conversation for the client to show, in order: operator prompts, steering, the agent's replies, the
   * tools it called (name and subject), their recorded results, and the last turn's outcome. Nexus's own
   * prompts (continuation, recovery) and the runtime context appended to prompts are left out; text is redacted and
   * bounded. ACP opts into complete, paged replay; terminal clients receive the established recent window.
   */
  private emitHistory(sessionId: string, messages: ChatMessage[], lastTurn?: TurnResult | null, complete = false): void {
    const text = (m: ChatMessage) => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("") : "");
    const replayableContent = (content: ChatMessage["content"]) => content == null || typeof content === "string" ||
      (Array.isArray(content) && content.every((part: any) => part && part.type === "text" && typeof part.text === "string"));
    const deniedByCallId = new Map(
      this.readDeniedApprovalsFor(sessionId).map((record) => [record.callId, record]),
    );
    const entries: HistoryEntry[] = [];
    const historyToolIds = new Map<string, string>();
    let toolSequence = 0;
    let unpairedToolResult = false;
    let unrepresentableContent = false;
    for (const m of messages) {
      if (complete && (m.role === "user" || m.role === "assistant" || m.role === "tool") && !replayableContent(m.content)) unrepresentableContent = true;
      const body = text(m);
      const replay = (m as ChatMessage & { nexusReplay?: { origin?: string; contextSuffix?: string; status?: string } }).nexusReplay;
      if (m.role === "user") {
        if ((!complete && !body.trim()) || isHarnessNote(m)) continue;
        let typed = body;
        if (replay?.origin === "user" && replay.contextSuffix) {
          if (typed.endsWith(replay.contextSuffix)) typed = typed.slice(0, -replay.contextSuffix.length);
          else unrepresentableContent = true;
        }
        const marker = /^\[Operator steering [^\]\r\n]+\]: /.exec(typed);
        if (replay?.origin === "steering" && marker) entries.push({ role: "steering", text: typed.slice(marker[0].length) });
        else {
          if (replay?.origin === "steering") unrepresentableContent = true;
          entries.push({ role: "user", text: typed });
        }
      } else if (m.role === "assistant") {
        if (complete ? body.length > 0 : body.trim()) entries.push({ role: "assistant", text: body });
        for (const call of m.tool_calls ?? []) {
          let args: Record<string, unknown> = {};
          try {
            const parsed: unknown = JSON.parse(call.function.arguments || "{}");
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
          } catch {}
          const toolCallId = `hist-${++toolSequence}`;
          if (historyToolIds.has(call.id)) unpairedToolResult = true;
          historyToolIds.set(call.id, toolCallId);
          const deniedRecord = deniedByCallId.get(call.id);
          const wasDenied = Boolean(deniedRecord);
          const fullSubject = args.path ?? args.file_path ?? args.command ?? args.url ?? args.query ?? args.name;
          const subject = complete ? (typeof fullSubject === "string" ? fullSubject : call.function.arguments) : toolSubject(args, call.function.name);
          const entry: HistoryEntry = { role: "tool", tool: call.function.name, text: subject };
          if (call.function.name === "run_command") entry.display_title = shellTitle(args);
          if (deniedRecord?.approvalId) entry.approvalId = deniedRecord.approvalId;
          if (complete) {
            Object.assign(entry, { toolCallId, status: "pending" as const });
          } else if (wasDenied) {
            entry.status = "denied";
          }
          entries.push(entry);
        }
      } else if (m.role === "tool" && complete) {
        const rawCallId = typeof m.tool_call_id === "string" ? m.tool_call_id : undefined;
        const toolCallId = rawCallId ? historyToolIds.get(rawCallId) : undefined;
        if (!toolCallId) {
          unpairedToolResult = true;
          continue;
        }
        const deniedRecord = rawCallId ? deniedByCallId.get(rawCallId) : undefined;
        historyToolIds.delete(rawCallId!);
        const status = replay?.status ?? (deniedRecord ? "denied" : undefined);
        if (status !== "completed" && status !== "failed" && status !== "denied") unrepresentableContent = true;
        entries.push({
          role: "tool_result",
          toolCallId,
          status: status === "completed" || status === "denied" ? status : "failed",
          ...(status === "denied" && deniedRecord?.approvalId ? { approvalId: deniedRecord.approvalId } : {}),
          text: body,
        });
      }
    }
    const conversation = entries.filter((entry) => entry.role !== "tool" && entry.role !== "tool_result" && entry.role !== "outcome").length;
    const unresolvedToolCall = complete && historyToolIds.size > 0;
    if (complete && (unpairedToolResult || unresolvedToolCall || unrepresentableContent)) {
      this.emit({ type: "history", session: sessionId, total: conversation, page: 0, pages: 0, messages: [], error: "Retained session history cannot be replayed faithfully." });
      return;
    }
    if (lastTurn) {
      const { heading, line } = summarizeTurn(lastTurn);
      entries.push({ role: "outcome", heading: heading, text: line, turn: projectTurn(lastTurn) });
    }
    if (!complete) {
      this.emit({ type: "history", session: sessionId, total: conversation, messages: entries.slice(-HISTORY_ENTRIES) });
      return;
    }
    const pages: HistoryEntry[][] = [];
    let current: HistoryEntry[] = [];
    const eventFor = (page: number, count: number, pageMessages: HistoryEntry[]): SidecarEvent => ({
      type: "history", session: sessionId, total: conversation, page, pages: count, messages: pageMessages,
    });
    for (const entry of entries) {
      const candidate = [...current, entry];
      const candidateEvent = formatSafeSidecarEvent(eventFor(pages.length, HISTORY_REPLAY_MAX_PAGES, candidate));
      const bytes = candidateEvent ? Buffer.byteLength(encodeEvent(candidateEvent)) : HISTORY_PAGE_MAX_BYTES + 1;
      if (bytes > HISTORY_PAGE_TARGET_BYTES && current.length) {
        pages.push(current);
        current = [entry];
      } else {
        current = candidate;
      }
      const single = formatSafeSidecarEvent(eventFor(pages.length, HISTORY_REPLAY_MAX_PAGES, current));
      if (!single || Buffer.byteLength(encodeEvent(single)) > HISTORY_PAGE_MAX_BYTES) {
        this.emit({ type: "history", session: sessionId, total: conversation, page: 0, pages: 0, messages: [], error: "Retained session history exceeds the safe replay page size." });
        return;
      }
    }
    if (current.length || pages.length === 0) pages.push(current);
    if (pages.length > HISTORY_REPLAY_MAX_PAGES) {
      this.emit({ type: "history", session: sessionId, total: conversation, page: 0, pages: 0, messages: [], error: "Retained session history exceeds the safe replay page count." });
      return;
    }
    const totalBytes = pages.reduce((sum, page, index) => {
      const safe = formatSafeSidecarEvent(eventFor(index, pages.length, page));
      return sum + (safe ? Buffer.byteLength(encodeEvent(safe)) : HISTORY_REPLAY_MAX_BYTES + 1);
    }, 0);
    if (totalBytes > HISTORY_REPLAY_MAX_BYTES) {
      this.emit({ type: "history", session: sessionId, total: conversation, page: 0, pages: 0, messages: [], error: "Retained session history exceeds the safe replay size." });
      return;
    }
    pages.forEach((page, index) => this.emit(eventFor(index, pages.length, page)));
  }

  private shutdown(): Promise<void> {
    for (const signIn of this.signIns.values()) signIn.cancel();
    this.signIns.clear();
    for (const list of this.modelLists.values()) list.abort();
    this.shutdownPromise ??= (async () => {
      clearTimeout(this.goalPublishTimer);
      this.goalPublishTimer = undefined;
      this.startupProbeAbort.abort();
      if (this.activeTurn || this.followUps.length) {
        for (const text of this.app.getAgent().sweepWorktreesOnExit(Boolean(this.activeTurn), this.followUps.length > 0))
          this.emit({ type: "notice", text });
      }
      this.returnFollowUps();
      this.dropPendingCompactions("the sidecar is shutting down");
      this.sideQuestionAbort?.abort(new Error("sidecar shutdown"));
      this.turnAbort?.abort(new Error("sidecar shutdown"));
      await this.idle();
      for (const text of this.app.getAgent().sweepWorktreesOnExit())
        this.emit({ type: "notice", text });
      this.app.shutdown();
      this.onShutdown();
    })();
    return this.shutdownPromise;
  }

  private continueAttachedGoal(): void {
    if (this.activeTurn || this.shutdownPromise || !this.negotiated) return;
    const pending = this.pendingGoalContinue;
    this.pendingGoalContinue = undefined;
    if (!pending || pending.session !== this.sessionId || this.app.getConfig().readOnly ||
        this.app.getAgent().getApprovalMode() === "read-only") return;
    this.slash(`goal-recovery-${pending.id}`, "goal", `resume ${pending.id}`);
  }

  private projectGoal(record: GoalRecord, sequence: number): GoalProgressSnapshot {
    const workspace = this.app.getConfig().workspace;
    let progress: GoalProgressState | undefined;
    // The snapshot is still valid without the progress details, so an unreadable progress record only omits them.
    try { progress = new OperationStore(workspace).loadGoalProgress(record.contract.goalId); } catch {}
    return projectGoalProgress(record, workspace, this.sessionId, sequence, progress);
  }

  private publishGoalProgress(record: GoalRecord): void {
    if (record.contract.sessionId !== this.sessionId) return;
    this.goalRecord = record;
    this.goalSnapshot = this.projectGoal(record, ++this.goalSequence);
    if (!this.anyNegotiated()) return;
    if (record.status !== "ACTIVE") {
      clearTimeout(this.goalPublishTimer);
      this.goalPublishTimer = undefined;
      this.emitSessionState();
    } else if (!this.goalPublishTimer) {
      this.goalPublishTimer = setTimeout(() => {
        this.goalPublishTimer = undefined;
        this.emitSessionState();
      }, 100);
    }
  }

  private emitSessionState(): void {
    this.emit(this.sessionStateEvent());
  }

  private rulesSummary(agent: ReturnType<ApplicationCore["getAgent"]>): RulesSummary | null {
    const counts = agent.getRulesSummary?.();
    return counts ? { session: this.sessionId, sequence: this.rulesCounter.next([this.sessionId, counts]), ...counts } : null;
  }

  private memorySummary(agent: ReturnType<ApplicationCore["getAgent"]>): MemorySummary | null {
    const counts = agent.getMemorySummary?.();
    if (!counts) return null;
    // The child the client is watching, else the one started last.
    const running = [...this.childStableIds].reverse();
    const watched = new Set([...this.childTargets].filter(([key]) => this.childSubscriptions.has(key)).map(([, dispatch]) => dispatch));
    const child = running.find(([dispatch]) => watched.has(dispatch)) ?? running[0];
    const use = child && agent.getChildMemoryUse?.(child[0]);
    const subagent = child && use ? { child_id: child[1], ...use } : null;
    return { session_id: this.sessionId, revision: this.memoryCounter.next([this.sessionId, counts, subagent]), ...counts, subagent };
  }

  private sessionStateEvent(): SidecarEvent {
    const config = this.app.getConfig();
    const agent = this.app.getAgent();
    const facts = surfaceFacts(this.app, this.sessionId, agent);
    const changes = this.activeTurn ? undefined : sessionFiles(agent, this.sessionId, config.workspace);
    const git = getGitInfo(config.workspace);
    const trusted = isWorkspaceTrusted(config.workspace, Boolean(config.readOnly));
    // SB-1: the one describer, as /status and `nexus doctor` use it.
    const sandboxInput = sandboxPostureInputFromConfig(config);
    if (this.goalRecord?.status === "SETTLED" && this.goalSnapshot) {
      const refreshed = this.projectGoal(this.goalRecord, this.goalSequence + 1);
      if (refreshed.gate !== this.goalSnapshot.gate) {
        this.goalSequence++;
        this.goalSnapshot = refreshed;
      }
    }
    return {
      type: "session.state",
      settled_turns: agent.getSettledTurns(),
      workspace: config.workspace,
      workspace_name: path.basename(config.workspace),
      gate_status: true,
      ...(this.goalSnapshot ? { goal: this.goalSnapshot } : {}),
      ...(this.anyNegotiated() ? { rules: this.rulesSummary(agent), memory: this.memorySummary(agent) } : {}),
      ...(changes ? {session_files: {...changes, files: changes.files.map(file => ({
        ...file, path: redactThenCap(file.path, 512),
      }))}} : {}),
      plan: agent.getActivePlan().slice(0, 32)
        .filter(item => ["completed", "pending", "in_progress", "failed"].includes(item.status))
        .map(item => ({ name: redactThenCap(item.name, 160), status: item.status })),
      model: facts.model,
      mode: facts.mode,
      git: git.isRepo ? { branch: git.branch, dirty: git.dirtyCount } : null,
      busy: Boolean(this.activeTurn),
      session: facts.session,
      read_only: facts.read_only,
      context_tokens: facts.context_tokens,
      context_limit: facts.context_limit,
      endpoint_kind: facts.endpoint_kind,
      ...(agent.getEffectiveRoleRoutes?.().length ? { role_routes: agent.getEffectiveRoleRoutes() } : {}),
      posture: {
        mode: facts.mode,
        sandbox: config.dangerouslyBypassApprovalsAndSandbox ? "dangerously_bypassed" : sandboxPostureText(sandboxInput),
        trusted,
        profile: describeSandboxPosture(sandboxInput).profile,
        ...(config.dangerouslyBypassApprovalsAndSandbox ? { sandbox_mode: "dangerously_bypassed" as const, approvals_bypassed: true } : {}),
      },
    };
  }

  private emit(event: SidecarEvent): void {
    const safe = formatSafeSidecarEvent(event);
    if (!safe) return;
    // The stdio parent and each socket client negotiate separately, and each gets only what it negotiated.
    if (event.type === "session.state") {
      const plain = formatSafeSidecarEvent(plainState(event));
      if (!plain) return;
      const lines = { plain: encodeEvent(plain), negotiated: encodeEvent(safe) };
      return this.write(this.negotiated ? lines.negotiated : lines.plain, false, lines);
    }
    this.write(encodeEvent(safe), event.type === "child.detail" || event.type === "child.snapshot" ||
      (event.type === "error" && event.id?.startsWith("child:") === true));
  }

  private anyNegotiated(): boolean {
    return this.negotiated !== undefined || this.negotiatedClientAttached();
  }

  /** The current state with its goal, rules and memory, for a socket client that has just negotiated. */
  negotiatedStateLine(): string | undefined {
    const safe = formatSafeSidecarEvent(this.sessionStateEvent());
    return safe ? encodeEvent(safe) : undefined;
  }
}

/** The state without the snapshots only a client that negotiated may be sent. */
const plainState = (event: SidecarEvent): SidecarEvent =>
  event.type === "session.state" ? { ...event, goal: undefined, rules: undefined, memory: undefined } : event;

interface EndpointTarget {
  provider?: string;
  endpoint: string;
  model: string;
  apiKey?: string;
}

const notAdopted = (name: string): string => `${name} is saved, but the setup was cancelled, so this session stays on its server.`;

/** Commands that may run while a turn is in progress: read-only diagnosis and live diff inspection. */
function busySafe(command: string, args: string): boolean {
  const name = command.trim().replace(/^\//, "").toLowerCase();
  if (name === "rules") return true;
  if (name === "memory") {
    const value = args.trim().toLowerCase();
    return value === "" || /^(?:list|show)(?:\s|$)/.test(value);
  }
  if (name === "doctor") return !args.split(/\s+/).includes("--fix");
  if (name === "diff") {
    const first = args.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    // Never revert files while a turn is mutating the workspace; inspection and review-marking are safe.
    return first !== "revert";
  }
  return false;
}

/** Serialize a diagnostic only after the canonical credential classifier has sanitized it. */
export function formatSafeSidecarDiagnostic(args: readonly unknown[]): string {
  try {
    const serialized = formatDiagnostic(...args);
    // Canonical sanitizer failure suppresses the complete diagnostic; never fall through to raw text.
    return redactSecrets(redactForPersistence(serialized));
  } catch {
    return "[diagnostic suppressed: credential sanitization failed]";
  }
}

export function formatSafeSidecarStdoutSummary(chunk: string | Uint8Array): string {
  const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
  // Chunks may split a credential across calls. Keep content out of debug logs entirely.
  return `[sidecar debug] stdout chunk suppressed (${bytes} bytes)\n`;
}

export { formatSafeSidecarText } from "./safe_text.js";
import { formatSafeSidecarText } from "./safe_text.js";

/**
 * For a limit that applies to a fragment inside a larger sentence (so it cannot be a field limit): redact the full
 * fragment first, then cut. The sentence is still sanitized once more as part of its event.
 */
export function redactThenCap(value: string, max: number): string {
  return capText(formatSafeSidecarText(value), max);
}

/** Event fields holding filesystem paths: redacted per path component, not as prose (see redactPathForOutput). */
const PATH_FIELDS: Partial<Record<SidecarEvent["type"], readonly string[]>> = {
  "session.state": ["workspace", "workspace_name"],
  "file.diff": ["path", "full_path"],
  "tool.detail": ["diff_path"],
};

/**
 * Characters kept per free-text string field (text from the model, a tool, the operator or a provider). Applied after
 * redaction, so a cut can never split a credential. Each limit is at least the cap the field's producer already
 * applies, and a value the producer already cut with `capText` keeps its own `…[truncated N chars]` count (see
 * limitEventFields), so this changes nothing that is sent today; it bounds the field if a producer stops capping. Event types not
 * listed are structured or bounded elsewhere (paths: PATH_FIELDS; history: HISTORY_LIMITS); the coverage test in
 * test/sidecar_projection.test.ts classifies every protocol event type.
 */
export const FIELD_LIMITS: Partial<Record<SidecarEvent["type"], Readonly<Record<string, number>>>> = {
  "session.resumed": { id: 160, session: 160 },
  "assistant.delta": { text: 64_000 },
  "steer.ack": { message: MAX_TEXT_FIELD, text: 64_000 },
  "file.diff": { path: 400, preview: 2 * DIFF_PREVIEW_CHARS, note: MAX_TEXT_FIELD },
  activity: { tool: 200, subject: 200 },
  "tool.start": { tool: 200, subject: MAX_TEXT_FIELD },
  // summary: protocol toolSummary caps at MAX_SUMMARY; preview: TOOL_PREVIEW_LINES rows of at most 400 characters.
  "tool.end": { tool: 200, summary: MAX_SUMMARY, preview: TOOL_PREVIEW_LINES * 401 },
  "tool.detail": { tool: 200, subject: MAX_TEXT_FIELD, args: MAX_DETAIL, output: MAX_DETAIL, diff: MAX_DIFF_DETAIL },
  "approval.request": { tool: 200, subject: MAX_TEXT_FIELD, preview: MAX_TEXT_FIELD },
  "checkpoint.choice.request": { message: MAX_TEXT_FIELD },
  "turn.result": { heading: MAX_TEXT_FIELD, line: MAX_TEXT_FIELD },
  "slash.result": { output: MAX_SLASH_OUTPUT, prompt: MAX_TEXT_FIELD, composer: MAX_PASTE, clipboard: OSC52_MAX_BYTES },
  notice: { text: MAX_TEXT_FIELD, detail: MAX_TEXT_FIELD },
  error: { message: MAX_TEXT_FIELD },
  "provider.auth": { instructions: MAX_TEXT_FIELD },
  "provider.result": { message: MAX_TEXT_FIELD },
  "model.result": { message: MAX_TEXT_FIELD },
};

/** Characters kept of a resumed conversation's entries: tool names and subjects are short, messages are bounded. */
/** Approvals that change what the operator asked for: never covered by a blanket approval, always an explicit decision. */
const DELIBERATE_APPROVAL = "steering_conflict";

const HISTORY_LIMITS = { toolName: 80, toolSubject: 200, text: HISTORY_CHARS } as const;

/** Longest `…[truncated N chars]` marker capText appends after the kept text. */
const CAP_MARKER_ROOM = 40;
const CAP_MARKER = /…\[truncated \d+ chars\]$/;

function limitEventFields(event: any): void {
  for (const [field, max] of Object.entries(FIELD_LIMITS[event.type as SidecarEvent["type"]] ?? {})) {
    const value = event[field];
    if (typeof value !== "string") continue;
    if (event.type === "slash.result" && field === "output" && event.format === "diff" && value.length > max) {
      const newline = value.lastIndexOf("\n", max - 1);
      event[field] = value.slice(0, newline > 0 ? newline + 1 : max);
      event.format = "diff_truncated";
      continue;
    }
    // Already cut to this limit by its producer: keep the producer's count of what was dropped. A model- or tool-supplied
    // text that fakes the marker only spoofs that count; the skip is bounded, since the value is at most max + CAP_MARKER_ROOM.
    if (value.length <= max + CAP_MARKER_ROOM && CAP_MARKER.test(value)) continue;
    event[field] = capText(value, max);
  }
  if (event.type === "history" && event.pages === undefined) {
    for (const entry of event.messages as HistoryEntry[]) {
      if (typeof entry.approvalId === "string") entry.approvalId = capText(entry.approvalId, 160);
      if (entry.role === "outcome") continue;
      if (entry.role === "tool") {
        if (typeof entry.tool === "string") entry.tool = capText(entry.tool, HISTORY_LIMITS.toolName);
        entry.text = capText(entry.text, HISTORY_LIMITS.toolSubject);
      } else {
        entry.text = capText(entry.text, HISTORY_LIMITS.text);
      }
    }
  }
}

/** Every string in the value, made safe for the protocol: literal credential patterns removed, controls made visible. */
function finishStrings<T>(value: T): T {
  if (typeof value === "string") return visibleControls(redactSecretPatterns(value)) as T;
  if (Array.isArray(value)) return value.map(finishStrings) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, finishStrings(nested)])) as T;
  }
  return value;
}

/**
 * The single sanitizing stage for protocol events. call sites hand over full, raw text; this redacts it once (the
 * canonical classifier over the whole structure, so keys and nested projected records are covered, plus the literal
 * patterns and terminal-control handling), treats path fields component-wise so generated directory names are not
 * mistaken for credentials, and only then cuts each field to its limit. Fails closed: if classification throws the
 * event is dropped, never serialized half-sanitized.
 */
export function formatSafeSidecarEvent(event: SidecarEvent): SidecarEvent | undefined {
  try {
    const staged: any = { ...event };
    const paths: Record<string, string> = {};
    for (const field of PATH_FIELDS[event.type] ?? []) {
      if (typeof staged[field] !== "string") continue;
      paths[field] = visibleControls(redactSecretPatterns(redactPathForOutput(staged[field])));
      staged[field] = "[NEXUS_PATH]";
    }
    const safe: any = finishStrings(redactForPersistence(staged));
    Object.assign(safe, paths);
    limitEventFields(safe);
    return safe as SidecarEvent;
  } catch {
    return undefined;
  }
}

/** Milestones the agent recorded in its own durable task state (update_plan completions); empty when unreadable. */
function agentMilestones(agent: ReturnType<ApplicationCore["getAgent"]>): any[] {
  try {
    const manager = agent.getStateManager();
    return manager.hasTaskState(agent.getTaskId()) ? manager.loadTaskState(agent.getTaskId()).milestones ?? [] : [];
  } catch {
    return [];
  }
}

/** Prompt history from the REPL's file, redacted; empty when the file is missing or unreadable. */
function loadPromptHistory(file: string): string[] {
  try {
    return redactForPersistence(fs.readFileSync(file, "utf-8"))
      .split("\n")
      .filter((line) => line.trim());
  } catch {
    return [];
  }
}

/** Options shared by the packaged sidecar entry point; exported so option parsing is testable without spawning. */
export function createSidecarProgram(): Command {
  return new Command()
    .allowExcessArguments(true) // as the nexus CLI: commander 13+ would otherwise reject extra arguments the sidecar always ignored
    .name("nexus-sidecar")
    .option("-e, --endpoint <url>", "Local LLM endpoint")
    .option("-m, --model <name>", "Model name")
    .option("-w, --workspace <path>", "Workspace directory")
    .option("-s, --max-steps <number>", "Steps per segment (continuation checkpoints there instead of stopping)")
    .option("--continue", "Resume the latest session")
    .option("--max-turns <number>", "Opt-in objective step limit")
    .option("--time-limit <minutes>", "Opt-in active invocation limit")
    .option("--max-task-minutes <number>", "Opt-in cumulative execution limit")
    .option("--max-tool-invocations <number>", "Opt-in objective tool limit")
    .option("--max-inference-submissions <number>", "Opt-in objective inference limit")
    .option("--max-total-steps <number>", "Continuation: an explicit total-step limit for one turn (default: none; progressing work continues)")
    .option("--strict-token-count", "Refuse a request the connection could not count on a worker (default: proceed on the labelled estimate)")
    .option("--max-turn-minutes <number>", "Continuation: an explicit wall-clock limit for one turn in minutes (default: none)")
    .option("--stagnation-steps <number>", "Continuation: stop after this many steps without progress (default 12)")
    .option("--no-continuation", "End a turn at --max-steps instead of continuing while it makes progress")
    .option("-t, --temperature <number>", "Model temperature")
    .option("--shell <type>", "Shell for commands", "bash")
    .option("--fallback <urls>", "Comma-separated fallback LLM endpoints")
    .option("--context-limit <tokens>", "Model context window limit in tokens")
    .option("--rules-max-bytes <bytes>", "Maximum rendered Markdown rules bytes (1-262144; default 32768)")
    .option("--rules-max-tokens <tokens>", "Maximum estimated Markdown rules tokens (1-32768; default 4096)")
    .option("--stage <stage>", "Workflow stage for Markdown rules: dev, test or release (default: dev)")
    .option("--dry-run", "Simulate file modifications without writing changes to disk")
    .option("--read-only", "Reject all mutating tool executions and commands")
    .option("--sandbox [mode]", "Isolate command execution using bubblewrap or Docker")
    .option("--sandbox-network", "With --sandbox: let sandboxed commands and the sandboxed native worker use the network (off by default)")
    .option("--worktree", "Isolate execution inside an ephemeral git worktree")
    .option("--worktree-branch <name>", "Run inside the named git worktree for this branch (created if missing); kept after the run, merge it with `nexus worktree merge`")
    .option("--authoritative-verifier <command>", "Trusted command that must pass before any task completion; its success may authorize automatic worktree merge")
    .option("--deliverable-file <path>", "Operator-declared workspace-relative product file used for VERIFIED binding (repeatable)", (value: string, previous: string[] = []) => [...previous, value], [])
    .option("--record-flight", "Record execution into an append-only .flightlog")
    .option("--planner-model <name>", "Deep reasoning model for planning")
    .option("--planner-endpoint <url>", "Inference endpoint for the planner model")
    .option("--coder-model <name>", "Model for code implementation")
    .option("--coder-endpoint <url>", "Inference endpoint for the coder model")
    .option("--dangerously-bypass-approvals-and-sandbox", "DANGER: run without sandbox or approval prompts")
    .option("--dangerously-skip-permissions", "Alias for --dangerously-bypass-approvals-and-sandbox")
    .option("--approve", "Require operator approval before edits and shell commands")
    .option("-y, --yes", "Run non-interactively without approval prompts (forces auto mode)")
    .option("--mode <mode>", "Execution mode: auto, review, or read-only (default: review; folder trust does not change it)")
    .option("-r, --resume [id]", "Resume a saved session (the latest when no id is given)")
    .option("--listen", "Also accept clients on a private unix socket; the socket path is printed as one stdout line and the token is in a 0600 descriptor file. Stdio stays the owner. Refused under auto approval");
}

/**
 * Process entry point. Stdout is reserved for protocol lines: the real writer is captured first, then every
 * other stdout write (agent banners, spinners, console.log) is dropped, or sent to stderr with NEXUS_DEBUG=1.
 */
async function main(argv: string[]): Promise<void> {
  const protocolWrite = process.stdout.write.bind(process.stdout);
  const debug = process.env.NEXUS_DEBUG === "1";
  const toStderr = (...args: unknown[]): void => {
    if (debug) process.stderr.write(`${formatSafeSidecarDiagnostic(args)}\n`);
  };

  const program = createSidecarProgram().parse(argv);

  // Commander help is ordinary CLI output, before protocol-only stdout
  // handling begins. Parsing help and metadata invocations is read-only: do
  // it before restore recovery, then hold a lifetime lease before any normal
  // startup state is read or used. The packaged TUI may launch this entry
  // point directly, without passing through index.ts.
  (process.stdout as any).write = (chunk: unknown, encoding?: unknown, cb?: unknown): boolean => {
    if (debug && (typeof chunk === "string" || chunk instanceof Uint8Array)) {
      process.stderr.write(formatSafeSidecarStdoutSummary(chunk));
    }
    const done = typeof encoding === "function" ? encoding : cb;
    if (typeof done === "function") (done as () => void)();
    return true;
  };
  console.log = toStderr;
  console.info = toStderr;
  console.warn = toStderr;
  console.debug = toStderr;
  console.error = (...args: unknown[]) => process.stderr.write(`${formatSafeSidecarDiagnostic(args)}\n`);
  const home = process.env.HOME || os.homedir();
  const { acquireClientLease, releaseClientLease } = await import("./core/client_lease.js");
  const { hasPendingStateRestore, recoverPendingStateRestore } = await import("./core/state_restore.js");
  if (hasPendingStateRestore(home) && !recoverPendingStateRestore(home)) {
    throw new Error("Pending state restore could not be recovered; no state was admitted");
  }
  const lease = acquireClientLease(home);
  process.once("exit", () => releaseClientLease(lease));
  loadEnvironment();
  const configLoadError = operatorConfigLoadError();
  if (configLoadError) throw new Error(`Configuration error: ${configLoadError.message}`);
  const options = program.opts();
  if (options.continue && options.resume !== undefined) throw new Error("--continue and --resume are mutually exclusive");
  if (options.continue) options.resume ??= true;
  const dangerousBypass = options.dangerouslyBypassApprovalsAndSandbox === true || options.dangerouslySkipPermissions === true;
  const configured = buildConfig(options, { dangerousBypass });
  if (dangerousBypass) console.error("WARNING: DANGEROUS BYPASS active. Approvals and sandboxing are disabled.");
  const sandboxRefusal = sandboxStartupRefusal(configured.sandbox ?? "auto");
  if (sandboxRefusal) throw new Error(sandboxRefusal);
  const config = await autoDetectModel(configured, { resuming: Boolean(options.resume) });
  config.surface = "tui";
  const app = createAdmittedApplicationCore(config, { homeDir: home });
  if (!options.resume) await app.getAgent().discoverStartupContext();
  let hub: SessionSocketServer | undefined;
  const server = new SidecarServer({
    app,
    mode: config.approvalMode,
    resume: options.continue ? (latestWorkspaceSessionId(app.getSessionManager(), config.workspace) ?? "__no_workspace_session__") : typeof options.resume === "string" ? options.resume : options.resume ? "latest" : undefined,
    write: (line, controllerOnly, socketLines) => {
      protocolWrite(line);
      hub?.broadcast(socketLines?.plain ?? line, controllerOnly, socketLines?.negotiated ?? line);
    },
    negotiatedClientAttached: () => hub?.hasNegotiatedClient() ?? false,
    onShutdown: () => {
      hub?.closeSync();
      process.exit(0);
    },
  });

  const report = (err: unknown) => process.stderr.write(`nexus sidecar: ${formatSafeSidecarDiagnostic([err])}\n`);
  if (options.listen) {
    // A socket client must never reach a session that approves everything: refuse before anything is bound.
    if (app.getAgent().getApprovalMode() === "auto") throw new Error("--listen is refused under auto approval (-y, --mode auto); use review or read-only");
    // The model can read and write the workspace, so a token kept there is no secret from it. Decided before the
    // directory is created, so a refusal leaves nothing behind.
    const planned = socketRuntimeDirPath();
    if (isPathWithin(realpathAllowingMissing(planned), fs.realpathSync(config.workspace))) throw new Error(`--listen is refused: the socket directory ${planned} is inside the workspace`);
    const dir = socketRuntimeDir();
    // Under --sandbox no command may see the descriptor, wherever XDG_RUNTIME_DIR points.
    hideDirectoryFromSandbox(dir);
    hub = new SessionSocketServer({ session: server, dir, onError: report });
  }
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    server.handleLine(line).catch(report);
  });
  const requestShutdown = () => {
    server.handleLine(JSON.stringify({ v: PROTOCOL_VERSION, type: "shutdown" })).catch(report);
  };
  input.on("close", requestShutdown);
  process.stdout.on("error", requestShutdown);
  server.start();
  if (hub) {
    process.once("exit", () => hub?.closeSync());
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, requestShutdown);
    protocolWrite(listeningLine(await hub.listen()));
  }
}

/** True when argv[1] names this module, comparing real paths so a symlinked launcher still counts. */
function isEntryPoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return fs.realpathSync(path.resolve(argv1)) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  main(process.argv).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`nexus sidecar failed to start: ${formatSafeSidecarText(message)}\n`);
    process.exit(1);
  });
}

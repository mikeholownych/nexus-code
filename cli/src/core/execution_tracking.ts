import { isDuplicateRejection } from "./duplicate_message.js";
import { createHash } from "node:crypto";
import { covered, mergeIntervals, overlaps, readRequests, type ReadCoverage } from "./observation_identity.js";

/**
 * Objective-scoped execution tracking: how many steps the work has taken (also used by configured continuation
 * budgets), what counted as progress, which actions recurred without it, what failed, and what Nexus did about it.
 * It lives in the objective ledger, so compaction (which rewrites the conversation only), follow-up turns on the same
 * objective (which amend the ledger) and restart (which restores the ledger) all keep it. A new objective starts a new
 * ledger and so new tracking; `/requirements clear` and `/clear` reset it explicitly.
 *
 * Progress is judged from three identities, never from tool-call equality alone:
 * - action identity: tool name and canonical arguments (key order, whitespace and call ids do not matter);
 * - outcome identity: success and the output with volatile tokens (timestamps, durations, uuids, addresses, request
 *   ids, temporary paths) normalized away, so a changed clock in the output is not new information;
 * - state identity: the workspace's content identity (candidate identity: HEAD plus content of changed and untracked
 *   files), the git index, the content of dependency/environment inputs git ignores, and the PATH. Content, not
 *   mtimes: rewriting a file with identical content changes nothing. When it cannot be established it is "unknown"
 *   and every judgement that depends on it says so instead of asserting the state is unchanged.
 *
 * A step progressed when it reached a workspace state not seen before on this objective, observed something new (an
 * action/outcome/state triple not seen before, from an action that observes rather than mutates), changed the
 * acceptance ledger to a state not seen before, or applied operator input. Plan edits, re-formatted arguments, new
 * tool-call ids, re-writing identical content and returning to an earlier state are not progress.
 *
 * Storage is bounded. Repetition records that show a recurrence (count >= 2) are never evicted for a single-count
 * record; seen-sets are kept as 16-hex digests (MAX_SEEN each), oldest first out, with the number evicted recorded.
 * A loop must recur on the same triple, so it is caught by its repetition record however long the objective runs.
 */

export const TRACKING_VERSION = 1;

/** The third identical action/outcome on an unchanged state is a demonstrated loop (two can be a legitimate re-check). */
export const REPEAT_THRESHOLD = 3;
const MAX_REPETITIONS = 256;
const MAX_SEEN = 4096;
const MAX_EVENTS = 64;
const MAX_FAILED = 64;
const MAX_INTERVENTIONS = 128;
const MAX_COMPACTIONS = 128;
const MAX_COVERAGE = 512;
const MAX_EQUIVALENTS = 128;
const MAX_RECOVERY_EVENTS = 64;

/** Backoff before re-running an unchanged poll or a transient failure: doubles from 1 s, capped at 30 s. */
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;

export type OutcomeClass = "success" | "transient_failure" | "deterministic_failure";
/**
 * How an action relates to state. `observe_workspace`: its result is determined by the workspace state (reading files),
 * so repeating it on an unchanged state cannot yield anything new. `external`: its result may depend on state outside
 * the workspace (commands, network), so an unchanged repeat is a poll. `mutate`: it changes the workspace; its progress
 * is the state it reaches. `bookkeeping`: plan notes and similar, never progress.
 */
export type ActionKind = "observe_workspace" | "external" | "mutate" | "bookkeeping";

export interface RepetitionRecord {
  /** Digest of action, outcome and input state. */
  key: string;
  /** Readable action: tool and subject, clipped. */
  action: string;
  /** Digest of the action identity alone (tool and canonical arguments). */
  actionId: string;
  actionKind: ActionKind;
  outcomeClass: OutcomeClass;
  /** Input state identity, or "unknown". */
  state: string;
  count: number;
  /**
   * Occurrences that re-acquired output compaction had removed from the model's context: not repetition (the model
   * no longer had the result), but evidence of context thrash when it recurs.
   */
  reacquired?: number;
  firstStep: number;
  lastStep: number;
  /** Clipped normalized outcome, kept as evidence. */
  outcome: string;
}

export interface TrackingEvent {
  step: number;
  at: string;
  kind: string;
  detail: string;
}

export interface CompactionEvent {
  id: string;
  step: number;
  at: string;
  trigger: "auto" | "manual" | "manual_llm";
  beforeTokens: number;
  afterTokens: number;
  archivedMessages: number;
  committed: boolean;
  /** Pressure-triggered compaction that freed less than the low-yield ratio of the window. */
  lowYield?: boolean;
  detail?: string;
}

/**
 * Lines of a workspace file an executed read returned, on the workspace state it ran on. `key` is the observation key
 * of the call that returned them (the agent's `observationKey`), so whether that output is still in the conversation
 * can be checked against the conversation itself. No file content is kept: only a 16-hex digest of it.
 */
export interface CoverageSegment {
  path: string;
  start: number;
  end: number;
  total?: number;
  fingerprint: string;
  state: string;
  /** Tool call id of the read that returned these lines: presence is judged for that call's output only. */
  key: string;
  step: number;
  /** The file's own signature when it was read (observation_identity.fileSignature). */
  sig?: string;
}

/** Re-reads of lines already observed on the same state, per file: the semantic counterpart of a repetition record. */
export interface EquivalenceRecord {
  path: string;
  state: string;
  /**
   * The exact lines re-obtained. A loop is the same lines obtained again and again (through any interface), not
   * different slices of a file already read: those are redundant (not progress) but not repetition.
   */
  start?: number;
  end?: number;
  /** Re-observations of these lines while the earlier output was still in the conversation. */
  count: number;
  firstStep: number;
  lastStep: number;
  /** Clipped readable action of the latest equivalent call (arguments only, never file content). */
  action: string;
}

/**
 * Recovery from demonstrated non-progress (see `ExecutionTracker.recordUnproductive`):
 * normal -> advisory (a recovery note) -> constrained (equivalent observations are refused before they run) -> normal
 * on evidence-backed progress, or the turn stops (recovery exhausted). Lives in the ledger with the rest of tracking,
 * so compaction cannot remove it and resume restores it; operator input starts it over.
 */
export type RecoveryStage = "normal" | "advisory" | "constrained";

export interface RecoveryState {
  stage: RecoveryStage;
  /** Recovery episodes on this objective (each begins with non_progress_detected). */
  episode: number;
  /** Recovery notes issued since the last operator input (a later episode resumes from this count). */
  notes: number;
  /** Equivalent observations refused in the current episode. */
  denials: number;
  /** Denials allowed per episode before recovery is exhausted (fixed when the episode is constrained). */
  allowedDenials: number;
  enteredStep?: number;
  /** Workspace state identity the episode concerns (refusals apply only while the workspace is still in it). */
  state?: string;
  /** Readable action that triggered the current episode. */
  trigger?: string;
  /** Step of the last escalation: several unproductive calls in one batch are one event, not several. */
  lastEscalationStep?: number;
  /** Correlated recovery evidence: non_progress_detected, recovery_advisory_issued, recovery_constrained, ... */
  events: TrackingEvent[];
}

export interface ExecutionTracking {
  version: number;
  /** Steps charged to this objective across turns and in-turn delegated agents. */
  cumulativeSteps: number;
  /** Tool dispatcher admissions since this field was introduced; this is a lower bound for upgraded legacy tasks. */
  toolInvocations: number;
  /** False when the record predates tool invocation accounting or its counter was malformed. */
  toolInvocationHistoryComplete: boolean;
  /** Inference submissions admitted since this field was introduced; lower bound for upgraded legacy tasks. */
  inferenceSubmissions: number;
  /** Provider submissions whose outcome could not be observed after dispatch. */
  inferenceOutcomeUnknowns: number;
  /** Dispatched submissions without an observed outcome; reconciled as unknown after interruption. */
  pendingInferenceSubmissions: number[];
  /** False when the record predates inference submission accounting or its counter was malformed. */
  inferenceSubmissionHistoryComplete: boolean;
  /** Fixed objective-wide ceiling; absent on legacy objectives until their first request is reserved. */
  maxInferenceSubmissions?: number;
  /** Known cumulative execution time in milliseconds; legacy records are conservatively estimated from objective.startedAt. */
  taskElapsedMs: number;
  /** False when the legacy objective start time was missing or malformed and prior elapsed time is unknown. */
  taskElapsedHistoryComplete: boolean;
  /** Epoch milliseconds when the current objective execution interval began; kept while the process is interrupted. */
  taskActiveSinceMs?: number;
  /** Fixed objective-wide cumulative execution-time ceiling; lowering on resume takes effect, raising does not renew it. */
  maxTaskElapsedMs?: number;
  turns: number;
  /** Consecutive steps without progress, across turns; operator input resets it. */
  stepsWithoutProgress: number;
  lastProgressStep: number;
  repetitions: RepetitionRecord[];
  progress: TrackingEvent[];
  stagnation: TrackingEvent[];
  failedApproaches: TrackingEvent[];
  interventions: TrackingEvent[];
  compactions: CompactionEvent[];
  /** Consecutive pressure compactions that yielded little (thrashing evidence; reset by a useful one). */
  lowYieldCompactions: number;
  seenStates: string[];
  seenObservations: string[];
  seenLedgerStates: string[];
  coverage: CoverageSegment[];
  equivalents: EquivalenceRecord[];
  recovery: RecoveryState;
  evicted: { states: number; observations: number; ledgerStates: number; repetitions: number; events: number; coverage: number };
}

function createRecovery(): RecoveryState {
  return { stage: "normal", episode: 0, notes: 0, denials: 0, allowedDenials: 0, events: [] };
}

export function createTracking(): ExecutionTracking {
  return {
    version: TRACKING_VERSION,
    cumulativeSteps: 0,
    toolInvocations: 0,
    toolInvocationHistoryComplete: true,
    inferenceSubmissions: 0,
    inferenceOutcomeUnknowns: 0,
    pendingInferenceSubmissions: [],
    inferenceSubmissionHistoryComplete: true,
    taskElapsedMs: 0,
    taskElapsedHistoryComplete: true,
    turns: 0,
    stepsWithoutProgress: 0,
    lastProgressStep: 0,
    repetitions: [],
    progress: [],
    stagnation: [],
    failedApproaches: [],
    interventions: [],
    compactions: [],
    lowYieldCompactions: 0,
    seenStates: [],
    seenObservations: [],
    seenLedgerStates: [],
    coverage: [],
    equivalents: [],
    recovery: createRecovery(),
    evicted: { states: 0, observations: 0, ledgerStates: 0, repetitions: 0, events: 0, coverage: 0 },
  };
}

/**
 * Fills, in place, fields a tracking record written by an earlier version lacks (restored ledgers), and returns the
 * same object: every holder (the running turn's tracker, compaction, the ledger) must share one record.
 */
export function normalizeTracking(raw: unknown): ExecutionTracking {
  if (!raw || typeof raw !== "object") {
    const tracking = createTracking();
    tracking.toolInvocationHistoryComplete = false;
    tracking.inferenceSubmissionHistoryComplete = false;
    return tracking;
  }
  const t = raw as Record<string, any>;
  const hasValidToolCount = Number.isSafeInteger(t.toolInvocations) && t.toolInvocations >= 0;
  const hasToolHistoryFlag = typeof t.toolInvocationHistoryComplete === "boolean";
  const hasInferenceCountField = Object.hasOwn(t, "inferenceSubmissions");
  const hasValidInferenceCount = Number.isSafeInteger(t.inferenceSubmissions) && t.inferenceSubmissions >= 0;
  const hasInferenceHistoryFlag = typeof t.inferenceSubmissionHistoryComplete === "boolean";
  const hasValidInferenceOutcomeUnknowns = Number.isSafeInteger(t.inferenceOutcomeUnknowns) && t.inferenceOutcomeUnknowns >= 0;
  const rawPendingInferenceSubmissions = t.pendingInferenceSubmissions;
  const hasPendingInferenceState = Object.hasOwn(t, "pendingInferenceSubmissions") || Object.hasOwn(t, "pendingInferenceSubmission");
  const hasValidPendingInferenceSubmissions = Array.isArray(rawPendingInferenceSubmissions) &&
    rawPendingInferenceSubmissions.every((submission: unknown) => Number.isSafeInteger(submission) && (submission as number) >= 1 &&
      (!hasValidInferenceCount || (submission as number) <= t.inferenceSubmissions)) &&
    new Set(rawPendingInferenceSubmissions).size === rawPendingInferenceSubmissions.length;
  const hasValidLegacyPendingInferenceSubmission = Number.isSafeInteger(t.pendingInferenceSubmission) && t.pendingInferenceSubmission >= 1 &&
    (!hasValidInferenceCount || t.pendingInferenceSubmission <= t.inferenceSubmissions);
  const hasValidInferenceLimit = t.maxInferenceSubmissions === undefined || (Number.isSafeInteger(t.maxInferenceSubmissions) && t.maxInferenceSubmissions >= 1);
  const hasTaskElapsedField = Object.hasOwn(t, "taskElapsedMs");
  const hasValidTaskElapsed = Number.isSafeInteger(t.taskElapsedMs) && t.taskElapsedMs >= 0;
  const hasTaskElapsedHistoryFlag = typeof t.taskElapsedHistoryComplete === "boolean";
  const hasValidTaskActiveSince = t.taskActiveSinceMs === undefined || (Number.isSafeInteger(t.taskActiveSinceMs) && t.taskActiveSinceMs >= 0);
  const hasValidTaskLimit = t.maxTaskElapsedMs === undefined || (Number.isSafeInteger(t.maxTaskElapsedMs) && t.maxTaskElapsedMs >= 1);
  const base = createTracking() as unknown as Record<string, any>;
  for (const [key, value] of Object.entries(base)) {
    if (Array.isArray(value)) {
      if (!Array.isArray(t[key])) t[key] = [];
    } else if (typeof value === "number") {
      if (typeof t[key] !== "number" || !Number.isFinite(t[key])) t[key] = value;
    } else if (typeof value === "boolean") {
      if (typeof t[key] !== "boolean") t[key] = value;
    } else if (key === "evicted") {
      t[key] = { ...value, ...(t[key] && typeof t[key] === "object" ? t[key] : {}) };
    } else if (key === "recovery") {
      const r = t[key] && typeof t[key] === "object" ? t[key] : {};
      const fresh = createRecovery() as unknown as Record<string, any>;
      for (const [k, v] of Object.entries(fresh)) {
        if (Array.isArray(v)) {
          if (!Array.isArray(r[k])) r[k] = [];
        } else if (typeof v === "number") {
          if (typeof r[k] !== "number" || !Number.isFinite(r[k])) r[k] = v;
        } else if (k === "stage" && !["normal", "advisory", "constrained"].includes(r[k])) {
          r[k] = v;
        }
      }
      t[key] = r;
    }
  }
  t.toolInvocations = hasValidToolCount ? t.toolInvocations : 0;
  t.toolInvocationHistoryComplete = hasValidToolCount && hasToolHistoryFlag ? t.toolInvocationHistoryComplete : false;
  t.inferenceSubmissions = hasValidInferenceCount ? t.inferenceSubmissions : (hasInferenceCountField ? -1 : 0);
  t.inferenceSubmissionHistoryComplete = hasValidInferenceCount && hasInferenceHistoryFlag ? t.inferenceSubmissionHistoryComplete : false;
  t.inferenceOutcomeUnknowns = hasValidInferenceOutcomeUnknowns ? t.inferenceOutcomeUnknowns : 0;
  if (hasValidPendingInferenceSubmissions) {
    t.pendingInferenceSubmissions = rawPendingInferenceSubmissions;
  } else if (hasValidLegacyPendingInferenceSubmission) {
    t.pendingInferenceSubmissions = [t.pendingInferenceSubmission];
  } else if (hasPendingInferenceState) {
    t.pendingInferenceSubmissions = [hasValidInferenceCount ? Math.max(1, t.inferenceSubmissions) : 1];
    t.inferenceSubmissionHistoryComplete = false;
  }
  delete t.pendingInferenceSubmission;
  t.maxInferenceSubmissions = hasValidInferenceLimit ? t.maxInferenceSubmissions : -1;
  t.taskElapsedMs = hasValidTaskElapsed ? t.taskElapsedMs : (hasTaskElapsedField ? -1 : 0);
  t.taskElapsedHistoryComplete = hasValidTaskElapsed && hasTaskElapsedField && hasTaskElapsedHistoryFlag ? t.taskElapsedHistoryComplete : false;
  t.taskActiveSinceMs = hasValidTaskActiveSince ? t.taskActiveSinceMs : -1;
  t.maxTaskElapsedMs = hasValidTaskLimit ? t.maxTaskElapsedMs : -1;
  return t as ExecutionTracking;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, canonical((value as any)[k])]));
  }
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  return value;
}

/** Tool name and canonical arguments: the same request however it is formatted or whatever its call id. */
export function actionIdentity(name: string, args: unknown): string {
  let parsed: unknown = args;
  if (typeof args === "string") {
    try {
      parsed = JSON.parse(args || "{}");
    } catch {
      parsed = args.replace(/\s+/g, " ").trim();
    }
  }
  return `${name}\u0000${JSON.stringify(canonical(parsed ?? {}))}`;
}

const VOLATILE: Array<[RegExp, string]> = [
  // Timing fields of structured tool output (run_command reports duration_ms on every run).
  [/"(duration|elapsed|took|time|wall)(_ms|_secs?|_s|_ns|_us)?"\s*:\s*-?[\d.]+(e[+-]?\d+)?/gi, '"$1$2": <dur>'],
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<ts>"],
  [/\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),? +(?:\d{1,2} +)?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* +\d{1,2}[^\n]{0,24}?\d{2}:\d{2}:\d{2}[^\n]{0,12}/g, "<date>"],
  [/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, "<time>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\b(request|req|trace|span|correlation)[-_ ]?id["']?\s*[:=]\s*["']?[\w.-]+/gi, "$1_id=<id>"],
  [/\b0x[0-9a-f]{6,}\b/gi, "<addr>"],
  [/\bpid[ =:]+\d+\b/gi, "pid <n>"],
  [/\/tmp\/[\w.-]+/g, "/tmp/<tmp>"],
  // CS-11: patterns below are anchored to a context word or a unit, never to a bare number: a blanket digit replacement
  // would merge line 12 with line 40 and "3 failed" with "2 failed". test/fixtures/volatile_text_corpus.json measures them.
  [/\b\d+h\d+m(?:\d+s)?\b|\b\d+m\d+(?:\.\d+)?s\b/g, "<dur>"],
  [/\bduration_ms:?\s+-?[\d.]+/gi, "duration_ms <dur>"],
  [/\b\d+(?:\.\d+)?\s?(?:ms|msecs?|milliseconds?|µs|us|ns|s|sec|secs|seconds|m|min|mins|minutes)\b/g, "<dur>"],
  [/\b\d{10,13}\b/g, "<epoch>"],
  // Retry counters: "attempt 3 of 5", "Retry 2/5", "try 2", "Retry(total=4", "after 3 attempts", "failed 17 times".
  [/\b(attempts?|tries|try|retry|retries)\b(\s*[#:=(]?\s*)\d+(?:\s*(?:of|\/)\s*\d+)?\)?/gi, "$1 <n>"],
  [/\bRetry\(total=\d+/g, "Retry(total=<n>"],
  [/\b\d+\s+(attempts?|retries|tries)\b/gi, "<n> $1"],
  [/\b(failed|retried|tried|attempted)\s+\d+\s+times?\b/gi, "$1 <n> times"],
  // Incrementing request/poll numbers.
  // "request"/"req" only with an explicit counter marker: a bare "request 404" is an HTTP status, which is the failure.
  [/\b(request|req)\s*(?:#|no\.?\s*)\d+\b/gi, "$1 <n>"],
  [/\b(request|req)\s+\d+(?=\s+(?:to|for|of)\b)/gi, "$1 <n>"],
  [/\b(poll|ping|heartbeat|iteration|tick)\s*(?:#|no\.?\s*)?\d+\b/gi, "$1 <n>"],
  // Job, build and run identifiers.
  [/\b(job|build|run|task|session|pipeline|deployment|deploy|batch|txn|transaction)[-_ ]?(?:id|no|number)\b["']?\s*[:=#]?\s*["']?[\w.-]*\d[\w.-]*/gi, "$1_id=<id>"],
  [/\b(job|build|run|pipeline)\s*#\d+/gi, "$1 #<n>"],
  // Ephemeral ports (32768+) after a host or the word "port"; a fixed port such as 3000 or 8080 is part of the failure.
  [/(\blocalhost|\b\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]):(?:3[2-9]\d{3}|[45]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5])\b/gi, "$1:<port>"],
  [/\bport\s+(?:3[2-9]\d{3}|[45]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5])\b/gi, "port <port>"],
  // Temporary directories: macOS per-user folders, /var/tmp, pytest run counters, mkdtemp names that carry a digit.
  [/\/(?:private\/)?var\/folders\/[\w.-]+\/[\w.-]+\/[TC0]\b/g, "/var/folders/<tmp>"],
  [/\/var\/tmp\/[\w.-]+/g, "/var/tmp/<tmp>"],
  [/\bpytest-\d+\b/g, "pytest-<n>"],
  [/(?<=[\s/'"=:(])(?:tmp|temp)[-_.]?(?=[a-z0-9]*\d)[a-z0-9]{5,}\b/gi, "<tmpname>"],
  // Content and artifact hashes: cargo's deps/foo-<16 hex>, webpack's name.<hash>.js.
  [/(\/(?:deps|build|\.fingerprint)\/[\w.]+)-[0-9a-f]{16}\b/g, "$1-<hash>"],
  [/\b([\w-]+)\.[0-9a-f]{8,}\.(js|mjs|css|map)\b/g, "$1.<hash>.$2"],
  // Progress counters: "Downloading x 45%", and counts after a transfer verb ("processed 142 files"). A "[2/5]" step index is
  // NOT normalised: a build that reaches step 2 got further than one that stopped at step 1, which is progress, not a repeat.
  [/\b(download(?:ing|ed)?|upload(?:ing|ed)?|progress|loading|fetching|extracting)\b([^\n\d]{0,40})\d{1,3}(?:\.\d+)?%/gi, "$1$2<pct>"],
  [/\b(processed|scanned|downloaded|received|transferred|indexed|fetched)\s+\d+/gi, "$1 <n>"],
  [/\bprocess\s+\d{3,}\b/gi, "process <n>"],
];

/** Output with timestamps, durations, ids, addresses and temporary paths normalized away. */
export function normalizeOutcomeText(text: string): string {
  let out = text.replace(/\r\n/g, "\n");
  for (const [pattern, replacement] of VOLATILE) out = out.replace(pattern, replacement);
  return out.replace(/[ \t]+/g, " ").trim();
}

const TRANSIENT = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|timed? ?out|temporar(?:il)?y unavailable|service unavailable|too many requests|rate[- ]limit(?:ed)?|connection (?:reset|refused|closed)|network is unreachable|could not resolve host|try again|HTTP\/\d(?:\.\d)? (?:429|502|503|504)|\b(?:429|502|503|504) (?:Too Many|Bad Gateway|Service Unavailable|Gateway Time))/i;

/**
 * A tool that ran but reports a command's failure in its output (run_command answers `success` with a JSON body
 * carrying `exit_code` and `timed_out`): the command's own result decides success, not the tool's.
 * Pipe and PTY both use `exit_code: null` for a signal. That is a failure unless the run timed out.
 */
export function commandResult(success: boolean, text: string): { success: boolean; timedOut: boolean } {
  if (!success || !text.trimStart().startsWith("{")) return { success, timedOut: false };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "exit_code" in parsed) {
      const code = parsed.exit_code;
      if (code === null || typeof code === "number") {
        const timedOut = parsed.timed_out === true;
        return { success: typeof code === "number" && code === 0 && !timedOut, timedOut };
      }
    }
  } catch {}
  return { success, timedOut: false };
}

export function classifyOutcome(success: boolean, text: string, timedOut = false): OutcomeClass {
  if (success) return "success";
  return timedOut || TRANSIENT.test(text) ? "transient_failure" : "deterministic_failure";
}

export function outcomeIdentity(success: boolean, text: string): string {
  return digest(`${success ? "ok" : "fail"}\u0000${normalizeOutcomeText(text)}`);
}

const WORKSPACE_OBSERVERS = new Set([
  "read_file", "batch_read", "list_dir", "file_tree", "find_files", "search_code", "outline_file", "file_info",
  "read_findings", "read_objective", "read_archive", "read_tool_output", "git_status", "git_diff", "git_log", "semantic_search",
  "hybrid_search", "symbol_search", "lsp_definition", "lsp_references", "lsp_hover", "lsp_diagnostics",
  // A completion attempt's verdict is determined by the workspace: resubmitting on an unchanged one cannot change it.
  "task_completed",
]);
const BOOKKEEPING = new Set(["update_plan", "update_requirements", "enable_tools"]);
const MUTATORS = new Set(["write_file", "edit_file", "patch_file", "delete_file", "move_file", "create_dir", "apply_patch", "multi_edit", "write_workspace"]);

export function actionKind(name: string): ActionKind {
  if (BOOKKEEPING.has(name)) return "bookkeeping";
  if (MUTATORS.has(name)) return "mutate";
  if (WORKSPACE_OBSERVERS.has(name)) return "observe_workspace";
  return "external";
}

/** Backoff before re-running an unchanged poll or a transient failure that has occurred `count` times. */
export function backoffMs(count: number): number {
  if (count < 1) return 0;
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (count - 1));
}

function pushBounded<T>(list: T[], item: T, max: number, onEvict?: (n: number) => void): void {
  list.push(item);
  if (list.length > max) {
    const n = list.length - max;
    list.splice(0, n);
    onEvict?.(n);
  }
}

function addSeen(list: string[], value: string, onEvict: (n: number) => void): boolean {
  if (list.includes(value)) return false;
  pushBounded(list, value, MAX_SEEN, onEvict);
  return true;
}

export interface Observation {
  name: string;
  args: unknown;
  success: boolean;
  /** Output on success, error text otherwise (before Nexus adds notes to it). */
  text: string;
  timedOut?: boolean;
  /** State identity before the call ran; "unknown" when it could not be established. */
  stateBefore: string;
  /** Compaction had removed this call's earlier output from context: running it again re-acquires it. */
  reacquire?: boolean;
  /** How the action relates to state, when the caller knows better than the tool name (a recognised shell read). */
  kind?: ActionKind;
  /** File lines the call actually returned (observation_identity.readCoverage), for semantic equivalence. */
  coverage?: ReadCoverage[];
  /** The tool call id, so a later equivalent can be checked against this call's own output in the conversation. */
  callId?: string;
  /** Whether an earlier call's output is still in the conversation in full (by tool call id). */
  present?: (callId: string) => boolean;
}

/**
 * What an executed observation contributed. OBSERVATION_* for reads (by line coverage when known, else by identity),
 * ARTIFACT_MODIFIED for a successful mutation, VALIDATION_* for test runs, NO_PROGRESS for bookkeeping and failures
 * that reveal nothing new. A model's statement is never an input: only executed calls and their results are.
 */
export type ProgressClass =
  | "OBSERVATION_NEW"
  | "OBSERVATION_DUPLICATE"
  | "OBSERVATION_OVERLAPPING"
  | "ARTIFACT_MODIFIED"
  | "VALIDATION_PASSED"
  | "VALIDATION_FAILED"
  | "NO_PROGRESS";

export interface ObservationVerdict {
  key: string;
  record: RepetitionRecord;
  /** The triple was seen before (on a known state): no new information. */
  repeat: boolean;
  /** New information from an observing action. */
  informative: boolean;
  /** Third (or later) recurrence of a deterministic action/outcome on a known unchanged state. */
  loop: boolean;
  /** Recurrence of an external action's unchanged result, or of a transient failure: waits, not a loop. */
  poll: boolean;
  stateUnknown: boolean;
  /** Re-acquisition of output compaction removed (never a loop); `thrash` once it has recurred REPEAT_THRESHOLD - 1 times. */
  reacquired: boolean;
  thrash: boolean;
  /** What the call contributed; DUPLICATE observations are never informative (see `informative`). */
  classification: ProgressClass;
  outcomeDigest?: string;
  /** Third (or later) observation of the same lines of a file on a known unchanged state: a semantic loop. */
  equivalentLoop: boolean;
  /** The record of these exact lines re-obtained on this state (set when the observation was equivalent); see `equivalentLoop`. */
  equivalence?: EquivalenceRecord;
}

/** Why a call must not run during constrained recovery, and the earlier observations that already answered it. */
export interface RecoveryDenial {
  reason: string;
  /** Earlier observations whose output is still in the conversation and covers the request. */
  coveredBy: CoverageSegment[];
  /** Readable action that was refused. */
  action: string;
}

export interface StepEvaluation {
  stall?: string;
  progressed: boolean;
  reasons: string[];
  stateUnknown: boolean;
}

/** Mutable view over the ledger's tracking record. */
const PROCESS_STARTED_AT_MS = Date.now();

/** Consecutive identical deterministic failures, without progress, that end a turn. */
export const SAME_FAILURE_STALL_ATTEMPTS = 3;

export class ExecutionTracker {
  private previousFailure?: string;
  private failureStreak = 0;
  private previousMutation?: string;
  constructor(public readonly data: ExecutionTracking, private readonly clock: () => string = () => new Date().toISOString()) {}

  static fresh(): ExecutionTracker {
    return new ExecutionTracker(createTracking());
  }

  private event(list: TrackingEvent[], max: number, step: number, kind: string, detail: string): void {
    pushBounded(list, { step, at: this.clock(), kind, detail: clip(detail, 400) }, max, (n) => (this.data.evicted.events += n));
  }

  beginTurn(): void {
    this.data.turns++;
  }

  /**
   * Resume from recorded execution only. A stale open interval includes unknown downtime.
   */
  beginTaskElapsedBudget(maximumMs: number, nowMs = Date.now(), objectiveStartedAt?: string): number {
    if (!Number.isSafeInteger(maximumMs) || maximumMs < 1 || !Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new Error("Task elapsed budget requires a positive safe-integer limit and timestamp.");
    }
    if (!Number.isSafeInteger(this.data.taskElapsedMs) || this.data.taskElapsedMs < 0) {
      throw new Error("Persisted task elapsed time is invalid; refusing to execute the objective.");
    }
    const savedLimit = this.data.maxTaskElapsedMs;
    if (savedLimit !== undefined && (!Number.isSafeInteger(savedLimit) || savedLimit < 1)) {
      throw new Error("Persisted task elapsed budget is invalid; refusing to execute the objective.");
    }
    const effectiveLimit = savedLimit === undefined ? maximumMs : Math.min(savedLimit, maximumMs);
    const elapsed = this.data.taskElapsedMs;
    if (this.data.taskActiveSinceMs !== undefined) this.data.taskElapsedHistoryComplete = false;
    this.data.maxTaskElapsedMs = effectiveLimit;
    this.data.taskActiveSinceMs = nowMs;
    return Math.max(0, effectiveLimit - elapsed);
  }

  /**
   * Folds the open active interval into the elapsed total and restarts it. Called at each durable save, so a crash loses
   * at most the time since the last save while downtime between processes is still never charged. A clock that moved
   * backwards charges nothing here; `finishTaskElapsedBudget` and `remainingTaskElapsedBudget` still fail closed.
   */
  checkpointTaskElapsed(nowMs = Date.now(), openedNotBeforeMs = PROCESS_STARTED_AT_MS): void {
    const since = this.data.taskActiveSinceMs;
    if (since === undefined || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(since) || nowMs <= since) return;
    // An interval opened by an earlier process spans unknown downtime; only beginTaskElapsedBudget may replace it.
    if (since < openedNotBeforeMs) return;
    this.data.taskElapsedMs += nowMs - since;
    this.data.taskActiveSinceMs = nowMs;
  }

  /** Closes and accounts the current interval before the final durable checkpoint. */
  finishTaskElapsedBudget(nowMs = Date.now()): number {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(this.data.taskElapsedMs) || this.data.taskElapsedMs < 0) {
      throw new Error("Task elapsed accounting state is invalid.");
    }
    if (this.data.taskActiveSinceMs !== undefined) {
      if (!Number.isSafeInteger(this.data.taskActiveSinceMs) || this.data.taskActiveSinceMs < 0) {
        throw new Error("Persisted active task interval is invalid.");
      }
      if (nowMs < this.data.taskActiveSinceMs) {
        this.data.taskElapsedMs = this.data.maxTaskElapsedMs ?? this.data.taskElapsedMs;
        this.data.taskElapsedHistoryComplete = false;
      } else {
        this.data.taskElapsedMs += nowMs - this.data.taskActiveSinceMs;
      }
      this.data.taskActiveSinceMs = undefined;
    }
    if (!Number.isSafeInteger(this.data.taskElapsedMs)) throw new Error("Task elapsed time exceeded safe accounting bounds.");
    return this.data.taskElapsedMs;
  }

  /** Remaining wall-clock age, including the currently open interval. */
  remainingTaskElapsedBudget(nowMs = Date.now()): number {
    const maximum = this.data.maxTaskElapsedMs;
    if (typeof maximum !== "number" || !Number.isSafeInteger(maximum) || maximum < 1 || !Number.isSafeInteger(this.data.taskElapsedMs) || this.data.taskElapsedMs < 0) {
      throw new Error("Task elapsed budget is unavailable or invalid.");
    }
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("Task elapsed budget timestamp is invalid.");
    if (this.data.taskActiveSinceMs !== undefined && nowMs < this.data.taskActiveSinceMs) return 0;
    const active = this.data.taskActiveSinceMs === undefined ? 0 : nowMs - this.data.taskActiveSinceMs;
    return Math.max(0, maximum - this.data.taskElapsedMs - active);
  }

  beginStep(): number {
    return ++this.data.cumulativeSteps;
  }

  /** Reserve a bounded number of dispatcher admissions before they can cause an effect. */
  admitToolInvocations(requested: number, maximum = Number.MAX_SAFE_INTEGER): number {
    if (!Number.isSafeInteger(requested) || requested < 0 || !Number.isSafeInteger(maximum) || maximum < 0) {
      throw new Error("Tool invocation admission requires non-negative safe integer counts.");
    }
    const admitted = Math.min(requested, Math.max(0, maximum - this.data.toolInvocations));
    this.data.toolInvocations += admitted;
    return admitted;
  }

  /** Reserve inference requests before sending them; the count includes retries, not availability probes. */
  admitInferenceSubmissions(requested: number, maximum = Number.MAX_SAFE_INTEGER): number {
    if (!Number.isSafeInteger(requested) || requested < 0 || !Number.isSafeInteger(maximum) || maximum < 0) {
      throw new Error("Inference submission admission requires non-negative safe integer counts.");
    }
    const admitted = Math.min(requested, Math.max(0, maximum - this.data.inferenceSubmissions));
    this.data.inferenceSubmissions += admitted;
    return admitted;
  }

  /** Records that a reserved provider request crossed the network boundary. */
  markInferenceSubmissionDispatched(submission: number): void {
    if (!Number.isSafeInteger(submission) || submission < 1 || submission > this.data.inferenceSubmissions) {
      throw new Error("Cannot mark an inference submission dispatched before it is reserved.");
    }
    if (!this.data.pendingInferenceSubmissions.includes(submission)) this.data.pendingInferenceSubmissions.push(submission);
  }

  /** Settle a dispatched request, retaining a count when its provider outcome could not be observed. */
  settleInferenceSubmission(submission: number, outcome: "response_received" | "unknown" | "not_dispatched"): void {
    if (!this.data.pendingInferenceSubmissions.includes(submission)) return;
    this.data.pendingInferenceSubmissions = this.data.pendingInferenceSubmissions.filter((pending) => pending !== submission);
    if (outcome === "unknown") this.data.inferenceOutcomeUnknowns += 1;
  }

  /** A persisted dispatched request left behind by a stopped process has an unknown provider outcome. */
  reconcileInterruptedInferenceSubmission(): boolean {
    if (this.data.pendingInferenceSubmissions.length === 0) return false;
    this.data.inferenceOutcomeUnknowns += this.data.pendingInferenceSubmissions.length;
    this.data.pendingInferenceSubmissions = [];
    return true;
  }

  /** Records a single tool result; the verdict says whether it was new, a poll, or part of a demonstrated loop. */
  observe(step: number, o: Observation): ObservationVerdict {
    const kind = o.kind ?? actionKind(o.name);
    const command = commandResult(o.success, o.text);
    const outcomeClass = classifyOutcome(command.success, o.text, o.timedOut || command.timedOut);
    const action = actionIdentity(o.name, o.args);
    const outcome = outcomeIdentity(command.success, o.text);
    const stateUnknown = o.stateBefore === "unknown";
    const actionId = digest(action);
    // The guard points to an existing observation. Count its reuse without adding fresh coverage.
    const reused = !o.success && isDuplicateRejection(o.text, "observation")
      ? this.priorRun(o.name, o.args, o.stateBefore) : undefined;
    const key = reused?.key ?? digest(`${action}\u0000${outcome}\u0000${o.stateBefore}`);
    let record = this.data.repetitions.find((r) => r.key === key);
    const seenBefore = !stateUnknown && this.data.seenObservations.includes(key);
    if (!record) {
      record = {
        key,
        action: clip(`${o.name} ${typeof o.args === "string" ? o.args : JSON.stringify(o.args ?? {})}`.replace(/\s+/g, " "), 160),
        actionId,
        actionKind: kind,
        outcomeClass,
        state: o.stateBefore,
        // Seen before but its record was evicted: the recurrence still counts.
        count: seenBefore ? 1 : 0,
        firstStep: step,
        lastStep: step,
        outcome: clip(normalizeOutcomeText(o.text), 240),
      };
      this.insertRepetition(record);
    }
    record.count++;
    record.lastStep = step;
    const reacquired = Boolean(o.reacquire) && record.count > 1;
    if (reacquired) record.reacquired = (record.reacquired ?? 0) + 1;
    if (!stateUnknown) addSeen(this.data.seenObservations, key, (n) => (this.data.evicted.observations += n));
    // On an unknown state no recurrence can be shown to share its input: it is recorded, never judged a repeat.
    const repeat = record.count > 1 && !stateUnknown;
    // Line coverage judges reads across interfaces and argument spellings; it is recorded only for known states.
    let classification: ProgressClass | undefined;
    let equivalentLoop = false;
    let equivalence: EquivalenceRecord | undefined;
    const coverage = command.success && !stateUnknown && o.coverage?.length ? o.coverage : undefined;
    if (coverage) {
      const judged = this.judgeCoverage(coverage, o.stateBefore, o.present);
      classification = judged.covered ? "OBSERVATION_DUPLICATE" : judged.overlapping ? "OBSERVATION_OVERLAPPING" : "OBSERVATION_NEW";
      if (judged.covered && judged.inContext && !o.reacquire) {
        for (const c of coverage) {
          const r = this.noteEquivalent(step, c, o.stateBefore, record.action);
          if (!equivalence || r.count > equivalence.count) equivalence = r;
        }
        equivalentLoop = (equivalence?.count ?? 0) >= REPEAT_THRESHOLD - 1;
        this.recoveryEvent(step, "observation_equivalent", `${record.action}: lines already observed on this unchanged workspace and still in the conversation (${coverage.map((c) => `${c.path}:${c.start}-${c.end}`).join(", ")}; ×${equivalence?.count ?? 1})`);
      }
      if (o.callId) for (const c of coverage) this.addCoverage({ ...c, state: o.stateBefore, key: o.callId, step });
    }
    const informative = record.count === 1 && kind !== "bookkeeping" && kind !== "mutate" && outcomeClass !== "transient_failure" && classification !== "OBSERVATION_DUPLICATE";
    if (!classification) {
      if (kind === "mutate") classification = outcomeClass === "success" ? "ARTIFACT_MODIFIED" : "NO_PROGRESS";
      else if (o.name === "run_tests") classification = outcomeClass === "success" ? "VALIDATION_PASSED" : "VALIDATION_FAILED";
      else if (informative) classification = "OBSERVATION_NEW";
      else if (repeat) classification = "OBSERVATION_DUPLICATE";
      else classification = "NO_PROGRESS";
    }
    const poll = repeat && !reacquired && !stateUnknown && (outcomeClass === "transient_failure" || (kind === "external" && outcomeClass === "success"));
    // Only occurrences the model made while it still had the result count toward a loop.
    const loop = repeat && !reacquired && !stateUnknown && !poll && kind !== "bookkeeping" && record.count - (record.reacquired ?? 0) >= REPEAT_THRESHOLD;
    const thrash = reacquired && (record.reacquired ?? 0) >= REPEAT_THRESHOLD - 1;
    if (outcomeClass === "deterministic_failure" && record.count === 1) {
      this.event(this.data.failedApproaches, MAX_FAILED, step, o.name, `${record.action} -> ${record.outcome}`);
    }
    return { key, record, outcomeDigest: outcome, repeat, informative, loop, poll, stateUnknown, reacquired, thrash, classification, equivalentLoop, equivalence };
  }

  /**
   * Whether every returned range was already observed on `state` (and, separately, by output that is still in the
   * conversation). A range whose text differs from an earlier read of exactly the same lines on the "same" state is
   * new: the state identity missed a change, and the content decides.
   */
  private judgeCoverage(coverage: ReadCoverage[], state: string, present?: (callId: string) => boolean): { covered: boolean; inContext: boolean; overlapping: boolean } {
    let all = true;
    let inContext = true;
    let overlapping = false;
    for (const c of coverage) {
      // Only reads of this same version of the file count: the state identity does not cover ignored files.
      const prior = this.data.coverage.filter((s) => s.path === c.path && s.state === state && c.sig !== undefined && s.sig === c.sig);
      const contradicted = prior.some((s) => s.start === c.start && s.end === c.end && s.fingerprint !== c.fingerprint);
      if (!prior.length || contradicted) {
        all = false;
        inContext = false;
        continue;
      }
      const spans = prior.map((s): [number, number] => [s.start, s.end]);
      const live = prior.filter((s) => present?.(s.key)).map((s): [number, number] => [s.start, s.end]);
      const isEmpty = c.end < c.start;
      const priorEmpty = prior.some((s) => s.total === 0);
      if (isEmpty ? !priorEmpty : !covered(spans, c.start, c.end)) all = false;
      if (isEmpty ? !prior.some((s) => s.total === 0 && present?.(s.key)) : !covered(live, c.start, c.end)) inContext = false;
      if (!isEmpty && overlaps(spans, c.start, c.end)) overlapping = true;
    }
    return { covered: all, inContext: all && inContext, overlapping };
  }

  private addCoverage(segment: CoverageSegment): void {
    const list = this.data.coverage;
    const same = list.findIndex((s) => s.path === segment.path && s.state === segment.state && s.start === segment.start && s.end === segment.end && s.key === segment.key);
    if (same >= 0) list.splice(same, 1);
    pushBounded(list, segment, MAX_COVERAGE, (n) => (this.data.evicted.coverage += n));
  }

  private noteEquivalent(step: number, c: ReadCoverage, state: string, action: string): EquivalenceRecord {
    let record = this.data.equivalents.find((r) => r.path === c.path && r.state === state && r.start === c.start && r.end === c.end);
    if (!record) {
      record = { path: c.path, state, start: c.start, end: c.end, count: 0, firstStep: step, lastStep: step, action };
      pushBounded(this.data.equivalents, record, MAX_EQUIVALENTS);
    }
    record.count++;
    record.lastStep = step;
    record.action = action;
    return record;
  }

  private recoveryEvent(step: number, kind: string, detail: string): void {
    const r = this.data.recovery;
    pushBounded(r.events, { step, at: this.clock(), kind, detail: clip(`episode ${r.episode} [${r.stage}] ${detail}`, 400) }, MAX_RECOVERY_EVENTS, (n) => (this.data.evicted.events += n));
  }

  /** The recovery stage now. */
  get recoveryStage(): RecoveryStage {
    return this.data.recovery.stage;
  }

  /**
   * Demonstrated non-progress (a loop or a semantic loop that executed) and what recovery does about it:
   * the first notes are advisory; the note that reaches `maxRecoveries` constrains (equivalent observations are refused
   * from then on); an unproductive observation that still executes while constrained exhausts recovery. With
   * `maxRecoveries` 0 the first one exhausts it. `allowedDenials` is fixed when the episode becomes constrained.
   */
  recordUnproductive(step: number, action: string, state: string, maxRecoveries: number, allowedDenials: number): { outcome: "advisory" | "constrained" | "exhausted"; note: number; sameStep?: boolean } {
    const r = this.data.recovery;
    r.state = state;
    // The model has not yet seen this step's note: a second unproductive call in the same batch does not escalate.
    if (r.lastEscalationStep === step && r.stage !== "normal") {
      return { outcome: r.stage === "constrained" ? "constrained" : "advisory", note: r.notes, sameStep: true };
    }
    r.lastEscalationStep = step;
    if (r.stage === "normal") {
      r.episode++;
      r.denials = 0;
      r.enteredStep = step;
      r.trigger = action;
      this.recoveryEvent(step, "non_progress_detected", `${action} repeated with no new information on an unchanged workspace`);
    }
    if (r.stage === "constrained" || maxRecoveries <= 0) {
      this.recoveryEvent(step, "recovery_exhausted", `${action} executed again with no new information after ${r.notes} recovery note(s)${r.stage === "constrained" ? " while constrained" : ""}`);
      return { outcome: "exhausted", note: r.notes };
    }
    // A later episode on the same objective, its notes already spent, is constrained at once (no further advisory).
    const repeatOffender = r.notes >= maxRecoveries;
    if (!repeatOffender) r.notes++;
    if (repeatOffender || r.notes >= maxRecoveries) {
      const from = r.stage;
      r.stage = "constrained";
      r.allowedDenials = Math.max(1, allowedDenials);
      this.recoveryEvent(step, "recovery_constrained", `${from} -> constrained after ${action}; equivalent observations are refused before they run (${r.allowedDenials} refusal(s) allowed)`);
      return { outcome: "constrained", note: r.notes };
    }
    r.stage = "advisory";
    this.recoveryEvent(step, "recovery_advisory_issued", `note ${r.notes}/${maxRecoveries} after ${action}`);
    return { outcome: "advisory", note: r.notes };
  }

  /**
   * Whether a call must be refused before it runs: only while constrained, only on a known state, and only when its
   * answer is already in the conversation — every line it would read was returned on this same state by an
   * observation whose output is still present in full (any read interface), or it is an exact repeat of another
   * observing call whose output is still present. Anything that cannot be judged before it runs is allowed.
   */
  recoveryDenial(
    step: number,
    name: string,
    args: unknown,
    state: string,
    workspace: string,
    present: (callId: string) => boolean,
    signature: (path: string) => string | undefined,
  ): RecoveryDenial | undefined {
    const r = this.data.recovery;
    if (r.stage !== "constrained" || state === "unknown") return undefined;
    // The step that constrained recovery has not delivered its note yet: nothing is refused before the model sees it.
    if (r.lastEscalationStep === step) return undefined;
    const action = clip(`${name} ${typeof args === "string" ? args : JSON.stringify(args ?? {})}`.replace(/\s+/g, " "), 160);
    const requests = readRequests(name, args, workspace);
    if (requests) {
      const coveredBy: CoverageSegment[] = [];
      for (const req of requests) {
        const sig = signature(req.path);
        if (!sig) return undefined;
        const prior = this.data.coverage.filter((s) => s.path === req.path && s.state === state && s.sig === sig);
        const live = prior.filter((s) => present(s.key));
        const total = prior.find((s) => typeof s.total === "number")?.total;
        const end = req.end === undefined ? total : total === undefined ? req.end : Math.min(req.end, total);
        if (end === undefined || !live.length) return undefined;
        const spans = live.map((s): [number, number] => [s.start, s.end]);
        if (end < req.start ? total !== 0 : !covered(spans, req.start, end)) return undefined;
        coveredBy.push(...live.filter((s) => s.end >= req.start && s.start <= end));
      }
      return { action, coveredBy, reason: "every line it would read was already returned on this unchanged workspace, and that output is still in this conversation" };
    }
    // Nothing else is refused: other observing tools (file_info, list_dir, search, LSP, semantic index) depend on what
    // the workspace state identity does not cover (ignored files, a language server, an index), so their answer
    // cannot be shown to be in the conversation already. Their repeats are still loops: one that runs while
    // constrained exhausts recovery (recordUnproductive).
    return undefined;
  }

  /** Records a refused call; true when the episode's refusals are exhausted (the turn must stop). */
  recordDenial(step: number, denial: RecoveryDenial): boolean {
    const r = this.data.recovery;
    r.denials++;
    this.recoveryEvent(step, "tool_execution_denied", `${denial.action}: not executed; ${denial.reason} (${r.denials}/${r.allowedDenials})`);
    if (r.denials > r.allowedDenials) {
      this.recoveryEvent(step, "recovery_exhausted", `${r.denials - 1} refusal(s) used and another equivalent observation was attempted`);
      return true;
    }
    return false;
  }

  /** Evidence-backed progress ends a recovery episode. Refusals never count as progress (they produce no verdict). */
  private recoveryProgress(step: number, reasons: string[]): void {
    const r = this.data.recovery;
    if (r.stage === "normal") return;
    this.recoveryEvent(step, "recovery_progress_detected", reasons.join("; "));
    const from = r.stage;
    r.stage = "normal";
    r.denials = 0;
    r.enteredStep = undefined;
    r.trigger = undefined;
    r.state = undefined;
    this.recoveryEvent(step, "recovery_completed", `${from} -> normal`);
  }

  /** Repeated lines per file on `state` (newest first). */
  equivalentsOn(state: string): EquivalenceRecord[] {
    return this.data.equivalents.filter((r) => r.state === state && r.count > 0).sort((a, b) => b.lastStep - a.lastStep);
  }

  /** Lines observed per file on `state`, merged: what the work already has. */
  observedOn(state: string): Array<{ path: string; ranges: Array<[number, number]>; total?: number; steps: number[]; fingerprints: string[]; keys: string[] }> {
    const byPath = new Map<string, CoverageSegment[]>();
    for (const s of this.data.coverage) if (s.state === state) byPath.set(s.path, [...(byPath.get(s.path) ?? []), s]);
    return [...byPath.entries()].map(([p, segs]) => ({
      path: p,
      ranges: mergeIntervals(segs.map((s): [number, number] => [s.start, s.end])),
      total: segs.find((s) => typeof s.total === "number")?.total,
      steps: [...new Set(segs.map((s) => s.step))].sort((a, b) => a - b),
      fingerprints: [...new Set(segs.map((s) => s.fingerprint))],
      keys: segs.map((s) => s.key),
    }));
  }

  /** Keeps records that show recurrence; evicts the oldest single-count record first. */
  private insertRepetition(record: RepetitionRecord): void {
    const list = this.data.repetitions;
    list.push(record);
    while (list.length > MAX_REPETITIONS) {
      const single = list.findIndex((r) => r.count <= 1 && r !== record);
      list.splice(single >= 0 ? single : 0, 1);
      this.data.evicted.repetitions++;
    }
  }

  /**
   * The repetition record a call would add to, if it were re-run now on `state` with the same outcome as last time:
   * used to wait before re-running an unchanged poll or a transient failure.
   */
  priorRun(name: string, args: unknown, state: string): RepetitionRecord | undefined {
    if (state === "unknown") return undefined;
    const actionId = digest(actionIdentity(name, args));
    return this.data.repetitions.filter((r) => r.state === state && r.actionId === actionId).sort((a, b) => b.lastStep - a.lastStep)[0];
  }

  /** Judges a finished step. */
  evaluateStep(step: number, input: {
    stateBefore: string;
    stateAfter: string;
    verdicts: ObservationVerdict[];
    ledgerState?: string;
    operatorInput?: boolean;
  }): StepEvaluation {
    const reasons: string[] = [];
    const stateUnknown = input.stateAfter === "unknown" || input.stateBefore === "unknown";
    if (input.stateAfter !== "unknown") {
      const isNew = addSeen(this.data.seenStates, input.stateAfter, (n) => (this.data.evicted.states += n));
      if (isNew && input.stateAfter !== input.stateBefore && input.stateBefore !== "") reasons.push("workspace reached a new state");
    }
    if (input.verdicts.some((v) => v.informative)) reasons.push("new information observed");
    if (input.ledgerState && addSeen(this.data.seenLedgerStates, input.ledgerState, (n) => (this.data.evicted.ledgerStates += n)) && this.data.seenLedgerStates.length > 1) {
      reasons.push("acceptance ledger changed");
    }
    if (input.operatorInput) reasons.push("operator input applied");
    if (stateUnknown) {
      const distinctMutation = input.verdicts.some((v) => {
        if (v.record.actionKind !== "mutate" || v.record.outcomeClass !== "success") return false;
        if (v.record.count > 1) return false;
        return !this.data.repetitions.some((r) => r !== v.record && r.actionId === v.record.actionId);
      });
      if (distinctMutation) reasons.push("distinct workspace mutation on unknown state");
    }
    const progressed = reasons.length > 0;
    if (progressed) {
      this.data.stepsWithoutProgress = 0;
      this.data.lastProgressStep = step;
      this.event(this.data.progress, MAX_EVENTS, step, "progress", reasons.join("; "));
      this.recoveryProgress(step, reasons);
    } else {
      this.data.stepsWithoutProgress++;
    }
    // Compare consecutive failed attempts independently of argument spelling. Never
    // infer a stall from two reads, transient failures, or a new candidate.
    const failures = input.verdicts.filter(v => v.record.outcomeClass === "deterministic_failure");
    const failure = failures.length ? digest(JSON.stringify(failures.map(v => v.outcomeDigest ?? v.record.outcome).sort())) : undefined;
    const mutation = !stateUnknown && input.verdicts.some(v => v.record.actionKind === "mutate")
      ? input.stateAfter : undefined;
    const advancing = input.operatorInput || reasons.some(reason => reason !== "new information observed")
      || input.verdicts.some(v => v.informative && v.record.outcomeClass === "success");
    let stall: string | undefined;
    // Two identical failures are a legitimate re-check, as for repeated calls; the third without progress is a stall.
    this.failureStreak = failure && failure === this.previousFailure && !advancing ? this.failureStreak + 1 : failure ? 1 : 0;
    if (!advancing && failure && this.failureStreak >= SAME_FAILURE_STALL_ATTEMPTS) {
      stall = "same normalized failure on consecutive attempts";
      this.failureStreak = 0; // each recovery note gets its own full window of attempts
    }
    if (!advancing && mutation && mutation === this.previousMutation) stall = "repeated mutation reached the same workspace fingerprint";
    this.previousFailure = input.operatorInput ? undefined : failure;
    this.previousMutation = input.operatorInput ? undefined : mutation;
    return { progressed, reasons, stateUnknown, ...(stall ? { stall } : {}) };
  }

  /** Seeds the ledger-state set without counting it as progress (the state at the start of a turn). */
  noteLedgerState(ledgerState: string): void {
    addSeen(this.data.seenLedgerStates, ledgerState, (n) => (this.data.evicted.ledgerStates += n));
  }

  noteState(state: string): void {
    if (state !== "unknown") addSeen(this.data.seenStates, state, (n) => (this.data.evicted.states += n));
  }

  /** Operator input (a follow-up turn or steering) is new information: the no-progress run starts over. */
  operatorInput(step: number, detail: string): void {
    this.data.stepsWithoutProgress = 0;
    this.event(this.data.progress, MAX_EVENTS, step, "operator_input", detail);
    // Operator input is new direction: recovery starts over, notes included.
    this.recoveryProgress(step, ["operator input applied"]);
    this.data.recovery.notes = 0;
  }

  stagnation(step: number, kind: string, detail: string): void {
    this.event(this.data.stagnation, MAX_EVENTS, step, kind, detail);
  }

  intervention(step: number, kind: string, detail: string): void {
    this.event(this.data.interventions, MAX_INTERVENTIONS, step, kind, detail);
  }

  /**
   * Records a compaction. A pressure-triggered compaction (the request still fit) that freed less than
   * `lowYieldRatio` of the window is low-yield; consecutive low-yield compactions are thrashing evidence.
   */
  compaction(event: Omit<CompactionEvent, "at" | "lowYield">, window: number, pressureOnly: boolean, lowYieldRatio = 0.05): CompactionEvent {
    const freed = event.beforeTokens - event.afterTokens;
    const lowYield = pressureOnly && freed < window * lowYieldRatio;
    const record: CompactionEvent = { ...event, at: this.clock(), ...(lowYield ? { lowYield } : {}) };
    pushBounded(this.data.compactions, record, MAX_COMPACTIONS, (n) => (this.data.evicted.events += n));
    if (event.committed) this.data.lowYieldCompactions = lowYield ? this.data.lowYieldCompactions + 1 : 0;
    return record;
  }

  /** Demonstrated loops (count >= threshold on a known state, re-acquisitions excluded), newest first. */
  loops(): RepetitionRecord[] {
    return this.data.repetitions.filter((r) => r.count - (r.reacquired ?? 0) >= REPEAT_THRESHOLD && r.state !== "unknown").sort((a, b) => b.lastStep - a.lastStep);
  }

  /** Observations re-acquired after compaction removed them, most often first: context-thrash evidence. */
  reacquisitions(): RepetitionRecord[] {
    return this.data.repetitions.filter((r) => (r.reacquired ?? 0) > 0).sort((a, b) => (b.reacquired ?? 0) - (a.reacquired ?? 0));
  }

  /** One-line summary for the pinned ledger and receipts. */
  summary(): string {
    const d = this.data;
    const loops = this.loops();
    const toolCount = d.toolInvocationHistoryComplete ? `${d.toolInvocations} tool dispatches` : `at least ${d.toolInvocations} tool dispatches (earlier count unknown)`;
    const parts = [`${d.cumulativeSteps} steps over ${d.turns} turn(s)`, toolCount];
    if (d.stepsWithoutProgress) parts.push(`${d.stepsWithoutProgress} step(s) since the last progress`);
    if (loops.length) parts.push(`repeated without progress: ${loops.slice(0, 3).map((r) => `${r.action} ×${r.count}`).join("; ")}`);
    if (d.failedApproaches.length) parts.push(`${d.failedApproaches.length} failed approach(es) recorded`);
    if (d.compactions.length) parts.push(`${d.compactions.filter((c) => c.committed).length} compaction(s)`);
    return parts.join("; ");
  }
}

/** Digest of what the acceptance ledger asserts (statuses and evidence), excluding the plan and the next-action note. */
export function ledgerStateIdentity(requirements: Array<{ id: string; status: string; evidence: string[] }>, verification?: { status?: string; candidateId?: string } | null): string {
  return digest(JSON.stringify([requirements.map((r) => [r.id, r.status, [...r.evidence].sort()]), verification?.status ?? null, verification?.candidateId ?? null]));
}

/** Digest combining the parts of a state identity; any unknown part makes the whole unknown. */
export function combineState(parts: Array<string | undefined>): string {
  if (parts.some((p) => p === undefined || p === "unknown")) return "unknown";
  return digest(parts.join("\u0000"));
}

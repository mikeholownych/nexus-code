/**
 * GOAL2 deterministic progress fingerprints, stall decisions and prompt projection.
 *
 * This module is pure with respect to its decisions: attempts are compared by versioned, length-prefixed SHA-256
 * records of the candidate, base-to-candidate delta and normalized failure evidence. Git snapshot capture is read-only
 * (it never writes the user's index). Prompt projection archives original attempt evidence through the existing
 * protected task archive before publishing a bounded projection.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import type { GoalContract, GoalCandidateSnapshot, GoalCheckKind, GoalBounds } from "../goal_reducer.js";
import type { GoalCheckEvidence } from "../goal_check_evidence.js";
import { countTokens } from "../tokens.js";
import { redactSecrets } from "../ui.js";
import { hasDirtySubmodule, hiddenModificationReason } from "../worktrunk/verification.js";
import type { ChatMessage } from "../types.js";

export const GOAL_PROGRESS_SCHEMA_VERSION = 1;
export const GOAL_PROJECTION_VERSION = 1;
export const GOAL_PROGRESS_MAX_ATTEMPTS = 8;
export const GOAL_DIAGNOSTICS_MAX_TOKENS = 4096;
export const GOAL_DIAGNOSTICS_BUDGET_RATIO = 0.15;

export type GoalProgressReason =
  | "STALLED_DIFF"
  | "STALLED_ERROR"
  | "THRASH"
  | "INPUT_CHANGED"
  | "EVIDENCE_INCOMPLETE"
  | "CONTEXT_LIMIT"
  | "ARCHIVE_FAILED";

export type GoalProgressAction = "retry" | "pause" | "block";

export interface GoalProgressCandidate {
  schemaVersion: typeof GOAL_PROGRESS_SCHEMA_VERSION;
  repoId: string;
  branch: string;
  head: string;
  tree: string;
  indexDigest: string;
  materialHash: string;
  candidateId: string;
  candidateDigest: string;
  scopeRevision: number;
  ledgerRevision: number;
  planDigest: string;
  verifierPlanDigest: string;
  worktreeRoot: string;
}

export interface GoalProgressDeltaEntry {
  path: string;
  oldMode: string;
  newMode: string;
  oldBlob: string;
  newBlob: string;
  status: string;
}

export interface GoalProgressDelta {
  schemaVersion: typeof GOAL_PROGRESS_SCHEMA_VERSION;
  baseTree: string;
  candidateTree: string;
  indexDigest: string;
  entries: GoalProgressDeltaEntry[];
  changedPaths: string[];
  digest: string;
}

export interface GoalFailureSignature {
  schemaVersion: typeof GOAL_PROGRESS_SCHEMA_VERSION;
  checkId: string;
  checkKind: GoalCheckKind;
  exitClass: string;
  signal: string | null;
  failureKind: string;
  diagnosticCodes: string[];
  paths: string[];
  failingTests: string[];
  messageLines: string[];
  confidence: "structured" | "bounded-text" | "incomplete";
  digest: string;
}

export interface GoalProgressAttempt {
  schemaVersion: typeof GOAL_PROGRESS_SCHEMA_VERSION;
  attemptId: string;
  turn: number;
  settledAtRevision: number | null;
  candidate: GoalProgressCandidate;
  delta: GoalProgressDelta;
  deltaDigest: string;
  failure: GoalFailureSignature;
  failureDigest: string;
  passingRequiredChecks: string[];
  failedRequiredChecks: string[];
  executed: number | null;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  checkDefinitionsDigest: string;
  finishLineDigest: string;
  evidenceDigests: string[];
  changedPaths: string[];
  summary: string;
  repairable: boolean;
  progress: boolean;
  recordedAt: string;
}

export interface GoalPromptProjectionArchiveRef {
  attemptId: string;
  archiveId: string;
  messageCount: number;
  digest: string;
}

export interface GoalPromptProjectionOlderCause {
  failureDigest: string;
  summary: string;
  firstAttemptId: string;
  latestAttemptId: string;
  count: number;
  resolved: boolean;
}

export interface GoalPromptProjection {
  schemaVersion: typeof GOAL_PROGRESS_SCHEMA_VERSION;
  projectionVersion: typeof GOAL_PROJECTION_VERSION;
  id: string;
  sourceAttemptIds: string[];
  archiveReferences: GoalPromptProjectionArchiveRef[];
  beforeTokens: number;
  afterTokens: number;
  tokenBound: number;
  contextCapacityTokens: number;
  diagnosticsAllowanceTokens: number;
  pruningReason: string;
  prompt: string;
  latestAttemptId: string | null;
  olderCauses: GoalPromptProjectionOlderCause[];
  recomputedForModel: string | null;
  createdAt: string;
}

export interface GoalProgressState {
  schemaVersion: typeof GOAL_PROGRESS_SCHEMA_VERSION;
  goalId: string;
  baseline: { candidate: GoalProgressCandidate; delta: GoalProgressDelta; finishLineDigest: string } | null;
  finishLineDigest: string | null;
  checkDefinitionsDigest: string;
  attempts: GoalProgressAttempt[];
  status: "ACTIVE" | "PAUSED" | "BLOCKED";
  reason: GoalProgressReason | null;
  reasons: GoalProgressReason[];
  detail: string | null;
  pairedAttemptIds: string[];
  changedPaths: string[];
  normalizedSignature: string | null;
  nextChoice: string | null;
  budget: GoalProgressBudgetBalance | null;
  retryAuthorized: boolean;
  retryDecision: string | null;
  correctiveInstruction: string | null;
  projection: GoalPromptProjection | null;
  updatedAt: string;
}

export interface GoalProgressDecision {
  action: GoalProgressAction;
  reasons: GoalProgressReason[];
  primary: GoalProgressReason | null;
  progress: boolean;
  pairedAttemptIds: string[];
  changedPaths: string[];
  normalizedSignature: string | null;
  detail: string;
  nextChoice: string;
}

// ------------------------------------------------------------------ canonical records

function canonical(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value instanceof Uint8Array) return JSON.stringify(Buffer.from(value).toString("base64"));
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Versioned, length-prefixed SHA-256 over a canonical record. */
export function goalProgressDigest(version: string, value: unknown): string {
  const body = canonical(value);
  return createHash("sha256").update(`${version}\u0000${Buffer.byteLength(body, "utf8")}\u0000${body}`, "utf8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  return typeof record[key] === "string" ? record[key] as string : undefined;
}

function numField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function shaHex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function safeId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,159}$/.test(value);
}

function compareText(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

// ------------------------------------------------------------------ Git fingerprints

function gitBuffer(workspace: string, args: readonly string[]): Buffer {
  try {
    return execFileSync("git", ["-c", "core.fsmonitor=false", "-C", workspace, ...args], {
      encoding: "buffer",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    throw new Error(`goal fingerprint cannot certify Git evidence: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function splitNulUtf8(buffer: Buffer): string[] {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts = buffer.toString("latin1").split("\0");
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  return parts.map((part) => {
    try {
      return decoder.decode(Buffer.from(part, "latin1"));
    } catch {
      throw new Error("goal fingerprint path is not valid UTF-8");
    }
  });
}

/** Separate index identity: mode, blob id, stage and exact path of every index entry. */
export function captureGoalIndexDigest(workspace: string): string {
  const entries = splitNulUtf8(gitBuffer(workspace, ["ls-files", "-s", "-z"])).map((line) => {
    const tab = line.indexOf("\t");
    if (tab <= 0) throw new Error("goal fingerprint received an invalid index entry");
    const [mode, blob, stage] = line.slice(0, tab).split(" ");
    if (!mode || !blob || !stage) throw new Error("goal fingerprint received an invalid index entry");
    return { path: line.slice(tab + 1), mode, blob, stage: Number(stage) };
  }).sort((left, right) => compareText(left.path, right.path) || left.stage - right.stage);
  return goalProgressDigest("goal-index-v1", entries);
}

export function goalVerifierPlanDigest(contract: Pick<GoalContract, "checks">): string {
  return goalProgressDigest("goal-verifier-plan-v1", contract.checks.map((check) => ({
    id: check.id,
    kind: check.kind,
    command: check.command,
    cwd: check.cwd,
    requirement: check.requirement,
    requirementIds: check.requirementIds,
    timeoutMs: check.timeoutMs,
    authority: check.authority,
    profileDigest: check.profileDigest,
    definitionDigest: check.definitionDigest,
  })));
}

export function goalFinishLineDigest(contract: Pick<GoalContract, "objectiveSha256" | "planDigest" | "checks" | "requirements" | "review">): string {
  return goalProgressDigest("goal-finish-line-v1", {
    objectiveSha256: contract.objectiveSha256,
    planDigest: contract.planDigest,
    verifierPlanDigest: goalVerifierPlanDigest(contract),
    requirements: contract.requirements.map((requirement) => ({
      id: requirement.id,
      kind: requirement.kind,
      evidenceClass: requirement.evidenceClass,
      checkIds: [...requirement.checkIds].sort(),
    })),
    review: contract.review,
  });
}

/** Refuse a candidate whose Git state hides edits or holds dirty submodule content. */
export function assertGoalProgressCertifiable(workspace: string): void {
  if (hasDirtySubmodule(workspace)) throw new Error("goal candidate cannot be certified: an initialised submodule holds uncommitted content");
  const hidden = hiddenModificationReason(workspace);
  if (hidden) throw new Error(`goal candidate cannot be certified: ${hidden}`);
}

export function buildGoalProgressCandidate(
  workspace: string,
  contract: Pick<GoalContract, "planDigest" | "checks">,
  snapshot: Pick<GoalCandidateSnapshot, "repoId" | "branch" | "head" | "tree" | "materialHash" | "scopeRevision" | "worktreeRoot">,
  ledgerRevision: number,
): GoalProgressCandidate {
  if (!Number.isSafeInteger(ledgerRevision) || ledgerRevision < 0) throw new Error("goal ledger revision must be a non-negative integer");
  assertGoalProgressCertifiable(workspace);
  const indexDigest = captureGoalIndexDigest(workspace);
  const verifierPlanDigest = goalVerifierPlanDigest(contract);
  const candidateDigest = goalProgressDigest("goal-candidate-v1", {
    repoId: snapshot.repoId,
    branch: snapshot.branch,
    head: snapshot.head,
    tree: snapshot.tree,
    indexDigest,
    materialHash: snapshot.materialHash,
    worktreeRoot: snapshot.worktreeRoot,
    scopeRevision: snapshot.scopeRevision,
    ledgerRevision,
    planDigest: contract.planDigest,
    verifierPlanDigest,
  });
  return {
    schemaVersion: GOAL_PROGRESS_SCHEMA_VERSION,
    repoId: snapshot.repoId,
    branch: snapshot.branch,
    head: snapshot.head,
    tree: snapshot.tree,
    indexDigest,
    materialHash: snapshot.materialHash,
    // Keep derived ids below the 20-character high-entropy token threshold used by persistence redaction.
    candidateId: `cand-${candidateDigest.slice(0, 12)}`,
    candidateDigest,
    scopeRevision: snapshot.scopeRevision,
    ledgerRevision,
    planDigest: contract.planDigest,
    verifierPlanDigest,
    worktreeRoot: snapshot.worktreeRoot,
  };
}

/** Base-to-candidate delta with rename heuristics disabled, exact path bytes, modes and blob ids. */
export function computeGoalProgressDelta(
  workspace: string,
  base: Pick<GoalProgressCandidate, "tree">,
  candidate: Pick<GoalProgressCandidate, "tree" | "indexDigest">,
): GoalProgressDelta {
  const entries: GoalProgressDeltaEntry[] = [];
  if (base.tree !== candidate.tree) {
    const tokens = splitNulUtf8(gitBuffer(workspace, [
      "diff-tree", "--no-renames", "-r", "-z", "--raw", "--no-abbrev", base.tree, candidate.tree,
    ]));
    if (tokens.length % 2 !== 0) throw new Error("goal fingerprint received an incomplete raw tree diff");
    for (let index = 0; index < tokens.length; index += 2) {
      const meta = tokens[index];
      const filePath = tokens[index + 1];
      if (!meta.startsWith(":") || filePath === undefined) throw new Error("goal fingerprint received a malformed raw tree diff");
      const parts = meta.slice(1).split(" ");
      if (parts.length !== 5) throw new Error("goal fingerprint received a malformed raw tree diff");
      const [oldMode, newMode, oldBlob, newBlob, status] = parts;
      entries.push({ path: filePath, oldMode, newMode, oldBlob, newBlob, status });
    }
  }
  entries.sort((left, right) => compareText(left.path, right.path));
  const changedPaths = [...new Set(entries.map((entry) => entry.path))].sort(compareText);
  const digest = goalProgressDigest("goal-delta-v1", {
    baseTree: base.tree,
    candidateTree: candidate.tree,
    entries: entries.map((entry) => [entry.path, entry.oldMode, entry.newMode, entry.oldBlob, entry.newBlob, entry.status]),
  });
  return {
    schemaVersion: GOAL_PROGRESS_SCHEMA_VERSION,
    baseTree: base.tree,
    candidateTree: candidate.tree,
    indexDigest: candidate.indexDigest,
    entries,
    changedPaths,
    digest,
  };
}

export function captureGoalProgressBaseline(
  workspace: string,
  contract: GoalContract,
  snapshot: Pick<GoalCandidateSnapshot, "repoId" | "branch" | "head" | "tree" | "materialHash" | "scopeRevision" | "worktreeRoot">,
  ledgerRevision = 0,
): { candidate: GoalProgressCandidate; delta: GoalProgressDelta; finishLineDigest: string } {
  const candidate = buildGoalProgressCandidate(workspace, contract, snapshot, ledgerRevision);
  const delta = computeGoalProgressDelta(workspace, candidate, candidate);
  return { candidate, delta, finishLineDigest: goalFinishLineDigest(contract) };
}

// ------------------------------------------------------------------ failure signatures

function stripAnsi(value: string): string {
  return value
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

/** Normalize noisy diagnostic output without erasing meaningful numbers, assertions or error codes. */
export function normalizeGoalDiagnosticText(text: string, workspaceRoot?: string): string[] {
  let normalized = stripAnsi(text).replace(/\r\n?/g, "\n");
  // Replace complete temporary roots first, including the common roots themselves, so a root such as `/tmp`
  // cannot strip only the prefix and leave differing generated child directories behind.
  normalized = normalized
    .replace(/\/(?:private\/)?var\/folders\/[A-Za-z0-9_./-]+/g, "<ROOT>")
    .replace(/\/tmp\/[A-Za-z0-9_./-]+/g, "<ROOT>");
  const roots = new Set<string>();
  const addRoot = (value: string | undefined): void => {
    if (!value || value.length <= 1) return;
    if (value === "/tmp" || value === "/var/tmp" || value === "/var" || value === "/private/var") return;
    roots.add(value);
  };
  addRoot(workspaceRoot);
  if (workspaceRoot) {
    try { addRoot(fs.realpathSync(workspaceRoot)); } catch { /* current path only */ }
  }
  try { addRoot(os.tmpdir()); } catch { /* no tmp dir */ }
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    normalized = normalized.replaceAll(root, "<ROOT>");
  }
  normalized = normalized
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z)?\b/g, "<TIME>")
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<TIME>")
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|us|µs|ns|s|sec|secs|seconds?|m|min|minutes?)\b/gi, "<DURATION>")
    .replace(/\b(pid|process id)[:= ]+\d+\b/gi, "$1 <PID>")
    .replace(/[ \t]+/g, " ");
  const lines: string[] = [];
  for (const raw of normalized.split("\n")) {
    const line = redactSecrets(raw).trim();
    if (!line) continue;
    if (lines[lines.length - 1] === line) continue;
    lines.push(line.slice(0, 500));
    if (lines.length >= 80) break;
  }
  return lines;
}

function extractDiagnosticCodes(lines: readonly string[]): string[] {
  const codes = new Set<string>();
  for (const line of lines) {
    for (const match of line.matchAll(/\b(?:TS\d{3,5}|E[A-Z0-9_]{2,}|ERR_[A-Z0-9_]+|error\[[A-Z0-9]+\]|ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT)\b/g)) {
      codes.add(match[0]);
    }
  }
  return [...codes].sort(compareText);
}

function extractDiagnosticPaths(lines: readonly string[]): string[] {
  const paths = new Set<string>();
  for (const line of lines) {
    for (const match of line.matchAll(/(?:<ROOT>\/)?([A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)+)(?::\d+(?::\d+)?)?/g)) {
      const candidate = match[1]!.replace(/^\.\//, "").replace(/^<ROOT>\//, "");
      if (!candidate || candidate.startsWith(":") || candidate.includes("::")) continue;
      if (candidate.split("/").some((part) => part === ".git" || part === ".nexus" || part === "..")) continue;
      if (!/[./]/.test(candidate)) continue;
      if (candidate.length > 300) continue;
      paths.add(candidate);
    }
  }
  return [...paths].sort(compareText);
}

function extractFailingTests(lines: readonly string[]): string[] {
  const tests = new Set<string>();
  for (const line of lines) {
    const patterns = [
      /^(?:not ok)\s+\d+\s+-\s+(.+?)(?:\s+#.*)?$/,
      /^(?:✖|×)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?$/,
      /^FAIL\s+(.+)$/,
      /^❯\s+(.+)$/,
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(line);
      if (match && match[1]) {
        const name = match[1].trim();
        if (name && !/^\d+$/.test(name)) tests.add(name);
        break;
      }
    }
  }
  return [...tests].sort(compareText);
}

export interface GoalFailureSignatureInput {
  checkId: string;
  checkKind?: GoalCheckKind;
  exitCode: number | null;
  signal: string | null;
  timedOut?: boolean;
  cancelled?: boolean;
  spawnError?: string | null;
  failureKind: string;
  evidence?: GoalCheckEvidence | null;
  stdoutExcerpt?: string;
  stderrExcerpt?: string;
  failingTests?: readonly string[];
  workspaceRoot?: string;
}

export function buildGoalFailureSignature(input: GoalFailureSignatureInput): GoalFailureSignature {
  const evidence = input.evidence ?? null;
  const processInfo = evidence?.process;
  const exitCode = input.exitCode ?? processInfo?.exitCode ?? null;
  const signal = input.signal ?? processInfo?.signal ?? null;
  const timedOut = input.timedOut ?? processInfo?.timedOut ?? false;
  const cancelled = input.cancelled ?? processInfo?.cancelled ?? false;
  const spawnError = input.spawnError ?? processInfo?.spawnError ?? null;
  const failureKind = input.failureKind || evidence?.verdict.failureKind || "UNKNOWN";
  const exitClass = spawnError ? "spawn_error" : timedOut ? "timeout" : cancelled ? "cancelled"
    : signal ? `signal:${signal}` : exitCode === null ? "unknown_exit" : `exit:${exitCode}`;
  const excerpts: string[] = [];
  if (input.stdoutExcerpt) excerpts.push(input.stdoutExcerpt);
  if (input.stderrExcerpt) excerpts.push(input.stderrExcerpt);
  if (evidence) {
    for (const stream of [evidence.streams.stdout, evidence.streams.stderr]) {
      if (stream.redactedHead) excerpts.push(stream.redactedHead);
      if (stream.redactedTail && stream.redactedTail !== stream.redactedHead) excerpts.push(stream.redactedTail);
    }
  }
  const lines = normalizeGoalDiagnosticText(excerpts.join("\n"), input.workspaceRoot);
  const testsFromInput = [...new Set((input.failingTests ?? []).map((name) => redactSecrets(String(name)).trim()).filter(Boolean))];
  const tests = [...new Set([...testsFromInput, ...extractFailingTests(lines)])].sort(compareText).slice(0, 64);
  const diagnosticCodes = extractDiagnosticCodes(lines).slice(0, 32);
  const paths = extractDiagnosticPaths(lines).slice(0, 64);
  const messageLines = lines.slice(0, 32).map((line) => line.slice(0, 300));
  const countsKnown = evidence !== null && evidence.verdict.executed !== null && evidence.verdict.failed !== null
    && evidence.verdict.passed !== null && evidence.verdict.skipped !== null;
  const hasDiagnostic = tests.length > 0 || diagnosticCodes.length > 0 || paths.length > 0 || messageLines.length > 0;
  const confidence: GoalFailureSignature["confidence"] = !hasDiagnostic
    ? "incomplete"
    : countsKnown || tests.length > 0 ? "structured" : "bounded-text";
  const digest = goalProgressDigest("goal-failure-v1", {
    checkId: input.checkId,
    checkKind: input.checkKind ?? "test",
    exitClass,
    signal,
    failureKind,
    diagnosticCodes,
    paths,
    failingTests: tests,
    messageLines,
    confidence,
  });
  return {
    schemaVersion: GOAL_PROGRESS_SCHEMA_VERSION,
    checkId: input.checkId,
    checkKind: input.checkKind ?? "test",
    exitClass,
    signal,
    failureKind,
    diagnosticCodes,
    paths,
    failingTests: tests,
    messageLines,
    confidence,
    digest,
  };
}

// ------------------------------------------------------------------ progress evaluation

export interface GoalProgressBudgetBalance {
  turnsUsed: number;
  maxTurns: number | null;
  activeMs: number;
  timeoutMs: number | null;
  tokensUsed: number;
  maxTokens: number | null;
}

export interface GoalAttemptFingerprintInput {
  attemptId: string;
  turn: number;
  settledAtRevision: number | null;
  workspace: string;
  contract: GoalContract;
  candidateSnapshot: Pick<GoalCandidateSnapshot, "repoId" | "branch" | "head" | "tree" | "materialHash" | "scopeRevision" | "worktreeRoot">;
  ledgerRevision: number;
  baseline: Pick<GoalProgressCandidate, "tree" | "worktreeRoot">;
  failure: GoalFailureSignature;
  passingRequiredChecks: readonly string[];
  failedRequiredChecks: readonly string[];
  executed: number | null;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  evidenceDigests: readonly string[];
  summary: string;
  repairable?: boolean;
  recordedAt: string;
}

export function buildGoalAttemptFingerprint(input: GoalAttemptFingerprintInput): GoalProgressAttempt {
  const candidate = buildGoalProgressCandidate(input.workspace, input.contract, input.candidateSnapshot, input.ledgerRevision);
  const delta = computeGoalProgressDelta(input.workspace, input.baseline, candidate);
  return {
    schemaVersion: GOAL_PROGRESS_SCHEMA_VERSION,
    attemptId: input.attemptId,
    turn: input.turn,
    settledAtRevision: input.settledAtRevision,
    candidate,
    delta,
    deltaDigest: delta.digest,
    failure: input.failure,
    failureDigest: input.failure.digest,
    passingRequiredChecks: [...input.passingRequiredChecks].sort(compareText),
    failedRequiredChecks: [...input.failedRequiredChecks].sort(compareText),
    executed: input.executed,
    passed: input.passed,
    failed: input.failed,
    skipped: input.skipped,
    checkDefinitionsDigest: goalVerifierPlanDigest(input.contract),
    finishLineDigest: goalFinishLineDigest(input.contract),
    evidenceDigests: [...input.evidenceDigests],
    changedPaths: [...delta.changedPaths],
    summary: input.summary.slice(0, 500),
    repairable: input.repairable ?? (input.failure.failureKind === "PRODUCT_FAILURE" && input.failure.confidence !== "incomplete"),
    progress: false,
    recordedAt: input.recordedAt,
  };
}

function subsetOf(left: readonly string[], right: readonly string[]): boolean {
  const set = new Set(right);
  return left.every((item) => set.has(item));
}

/** Progress is strictly more covered work or a strictly smaller failure set at no reduced coverage. */
export function goalAttemptProgressed(previous: GoalProgressAttempt, current: GoalProgressAttempt): boolean {
  if (previous.finishLineDigest !== current.finishLineDigest) return false;
  if (previous.checkDefinitionsDigest !== current.checkDefinitionsDigest) return false;
  if (current.failure.confidence === "incomplete" || previous.failure.confidence === "incomplete") return false;
  const passedGrew = current.passingRequiredChecks.length > previous.passingRequiredChecks.length
    && previous.passingRequiredChecks.every((check) => current.passingRequiredChecks.includes(check));
  if (passedGrew) return true;
  if (previous.failed !== null && current.failed !== null && previous.executed !== null && current.executed !== null
      && previous.skipped !== null && current.skipped !== null && current.failed < previous.failed
      && current.executed >= previous.executed && current.skipped <= previous.skipped) {
    if (previous.failure.failingTests.length > 0 && current.failure.failingTests.length > 0) {
      return subsetOf(current.failure.failingTests, previous.failure.failingTests)
        && current.failure.failingTests.length < previous.failure.failingTests.length;
    }
    return true;
  }
  if (previous.failure.failingTests.length > 0 && current.failure.failingTests.length > 0
      && subsetOf(current.failure.failingTests, previous.failure.failingTests)
      && current.failure.failingTests.length < previous.failure.failingTests.length
      && current.executed !== null && previous.executed !== null && current.executed >= previous.executed
      && (current.skipped ?? 0) <= (previous.skipped ?? 0)) {
    return true;
  }
  return false;
}

export function createGoalProgressState(
  goalId: string,
  contract: GoalContract,
  baseline: { candidate: GoalProgressCandidate; delta: GoalProgressDelta; finishLineDigest: string },
  recordedAt: string,
): GoalProgressState {
  return {
    schemaVersion: GOAL_PROGRESS_SCHEMA_VERSION,
    goalId,
    baseline,
    finishLineDigest: baseline.finishLineDigest,
    checkDefinitionsDigest: goalVerifierPlanDigest(contract),
    attempts: [],
    status: "ACTIVE",
    reason: null,
    reasons: [],
    detail: null,
    pairedAttemptIds: [],
    changedPaths: [],
    normalizedSignature: null,
    nextChoice: null,
    budget: null,
    retryAuthorized: false,
    retryDecision: null,
    correctiveInstruction: null,
    projection: null,
    updatedAt: recordedAt,
  };
}

export interface EvaluateGoalProgressInput {
  state: GoalProgressState;
  attempt: GoalProgressAttempt;
  budget?: GoalProgressBudgetBalance;
  recordedAt: string;
}

export function evaluateGoalProgress(input: EvaluateGoalProgressInput): { state: GoalProgressState; decision: GoalProgressDecision } {
  const { state, attempt, budget, recordedAt } = input;
  const balanceRecord = budget ?? state.budget ?? null;
  const finishLine = state.finishLineDigest;
  if (!state.baseline) {
    const reasons: GoalProgressReason[] = ["INPUT_CHANGED"];
    const decision: GoalProgressDecision = {
      action: "block", reasons, primary: "INPUT_CHANGED", progress: false, pairedAttemptIds: [attempt.attemptId],
      changedPaths: attempt.changedPaths, normalizedSignature: attempt.failureDigest,
      detail: "baseline is missing; reconcile the goal record before more inference",
      nextChoice: "Reconcile the goal baseline and explicitly retry with a new baseline.",
    };
    return {
      state: { ...state, status: "BLOCKED", reason: "INPUT_CHANGED", reasons, detail: decision.detail, pairedAttemptIds: decision.pairedAttemptIds,
        changedPaths: decision.changedPaths, normalizedSignature: decision.normalizedSignature, nextChoice: decision.nextChoice,
        budget: balanceRecord, retryAuthorized: false, retryDecision: null, updatedAt: recordedAt },
      decision,
    };
  }
  const baseline = state.baseline.candidate;
  const candidateDrift = attempt.candidate.repoId !== baseline.repoId
    || attempt.candidate.worktreeRoot !== baseline.worktreeRoot
    || attempt.candidate.head !== baseline.head
    || attempt.candidate.branch !== baseline.branch
    || attempt.candidate.planDigest !== baseline.planDigest
    || attempt.candidate.verifierPlanDigest !== baseline.verifierPlanDigest
    || attempt.candidate.scopeRevision !== baseline.scopeRevision;
  if (finishLine !== attempt.finishLineDigest || attempt.delta.baseTree !== baseline.tree || candidateDrift) {
    const reasons: GoalProgressReason[] = ["INPUT_CHANGED"];
    const detail = `finish line or baseline changed (expected ${finishLine?.slice(0, 12) ?? "none"}, got ${attempt.finishLineDigest.slice(0, 12)}; baseline tree ${baseline.tree.slice(0, 12)}, head ${baseline.head.slice(0, 12)}${candidateDrift ? ` -> ${attempt.candidate.head.slice(0, 12)}` : ""})`;
    const decision: GoalProgressDecision = {
      action: "block", reasons, primary: "INPUT_CHANGED", progress: false, pairedAttemptIds: [attempt.attemptId],
      changedPaths: attempt.changedPaths, normalizedSignature: attempt.failureDigest, detail,
      nextChoice: "Reconcile the changed baseline, oracle or scope; start a new goal or apply an explicit retry with a new baseline.",
    };
    return {
      state: { ...state, status: "BLOCKED", reason: "INPUT_CHANGED", reasons, detail, pairedAttemptIds: decision.pairedAttemptIds,
        changedPaths: decision.changedPaths, normalizedSignature: decision.normalizedSignature, nextChoice: decision.nextChoice,
        budget: balanceRecord, retryAuthorized: false, retryDecision: null, updatedAt: recordedAt },
      decision,
    };
  }
  const prior = state.attempts;
  const previous = prior[prior.length - 1];
  const progressed = previous ? goalAttemptProgressed(previous, attempt) : false;
  const recordedAttempt: GoalProgressAttempt = { ...attempt, progress: progressed };
  const attempts = [...prior, recordedAttempt].slice(-GOAL_PROGRESS_MAX_ATTEMPTS);
  const reasons: GoalProgressReason[] = [];
  let thrashAttemptId: string | undefined;
  if (recordedAttempt.failure.confidence === "incomplete" || !recordedAttempt.repairable) {
    reasons.push("EVIDENCE_INCOMPLETE");
  } else if (previous) {
    if (!progressed && recordedAttempt.deltaDigest === previous.deltaDigest) reasons.push("STALLED_DIFF");
    if (!progressed && recordedAttempt.failureDigest === previous.failureDigest) reasons.push("STALLED_ERROR");
    for (let index = prior.length - 2; index >= 0; index--) {
      const earlier = prior[index];
      if (earlier.deltaDigest !== recordedAttempt.deltaDigest || earlier.failureDigest !== recordedAttempt.failureDigest) continue;
      const since = [...prior.slice(index + 1), recordedAttempt];
      if (since.every((entry) => !entry.progress)) {
        thrashAttemptId = earlier.attemptId;
        if (!reasons.includes("THRASH")) reasons.push("THRASH");
        break;
      }
    }
  }
  const pairedAttemptIds = thrashAttemptId
    ? [thrashAttemptId, recordedAttempt.attemptId]
    : previous ? [previous.attemptId, recordedAttempt.attemptId] : [recordedAttempt.attemptId];
  const changedPaths = [...recordedAttempt.changedPaths];
  if (reasons.length > 0) {
    const primary = reasons.includes("THRASH") ? "THRASH" : reasons.includes("STALLED_ERROR") ? "STALLED_ERROR"
      : reasons.includes("STALLED_DIFF") ? "STALLED_DIFF" : reasons[0]!;
    const isBlock = primary === "INPUT_CHANGED";
    const status: GoalProgressState["status"] = isBlock ? "BLOCKED" : "PAUSED";
    const detail = primary === "EVIDENCE_INCOMPLETE"
      ? `failure evidence is incomplete or not a repairable failed assertion (${recordedAttempt.failure.failureKind}); comparisons cannot authorize another attempt`
      : `attempts ${pairedAttemptIds.join(" -> ")} did not make progress (${reasons.join(", ")}); latest failure ${recordedAttempt.failureDigest.slice(0, 12)}, delta ${recordedAttempt.deltaDigest.slice(0, 12)}`;
    const nextChoice = "Record a corrective instruction, an explicit operator retry, or a reviewed input change with a new baseline before one more attempt.";
    const decision: GoalProgressDecision = {
      action: isBlock ? "block" : "pause", reasons, primary, progress: progressed, pairedAttemptIds, changedPaths,
      normalizedSignature: recordedAttempt.failureDigest, detail, nextChoice,
    };
    return {
      state: {
        ...state, attempts, status, reason: primary, reasons, detail, pairedAttemptIds, changedPaths,
        normalizedSignature: recordedAttempt.failureDigest, nextChoice, budget: balanceRecord, retryAuthorized: false, retryDecision: null,
        updatedAt: recordedAt,
      },
      decision,
    };
  }
  const balance = budget
    ? ` Budget: turns ${budget.turnsUsed}/${budget.maxTurns ?? "unlimited"}, active ${budget.activeMs}/${budget.timeoutMs ?? "unlimited"}ms, tokens ${budget.tokensUsed}/${budget.maxTokens ?? "unlimited"}.`
    : "";
  const detail = previous
    ? progressed ? `attempt ${recordedAttempt.turn} progressed; retry permitted within budget.${balance}`
      : `attempt ${recordedAttempt.turn} failed with a distinct non-repeating fingerprint; retry permitted within budget.${balance}`
    : `first actionable failure; baseline saved and one bounded retry permitted.${balance}`;
  const nextChoice = "Retry implementation with the bounded failure projection, then rerun deterministic verification.";
  const decision: GoalProgressDecision = {
    action: "retry", reasons: [], primary: null, progress: progressed, pairedAttemptIds, changedPaths,
    normalizedSignature: recordedAttempt.failureDigest, detail, nextChoice,
  };
  return {
    state: {
      ...state, attempts, status: "ACTIVE", reason: null, reasons: [], detail, pairedAttemptIds, changedPaths,
      normalizedSignature: recordedAttempt.failureDigest, nextChoice, budget: balanceRecord, retryAuthorized: true,
      retryDecision: `attempt ${recordedAttempt.turn}`, updatedAt: recordedAt,
    },
    decision,
  };
}

// ------------------------------------------------------------------ projection and archive

export interface GoalProjectionRequirement { id: string; text: string; kind?: string }

export interface GoalProjectionBuildInput {
  state: GoalProgressState;
  contract: GoalContract;
  requirements: readonly GoalProjectionRequirement[];
  limits: Pick<GoalBounds, "maxTurns" | "maxTokens" | "timeoutMs" | "checkTimeoutMs"> & { turnsUsed: number; activeMs: number; tokensUsed?: number };
  contextCapacityTokens: number;
  completionReserveTokens: number;
  toolResponseReserveTokens: number;
  model?: string | null;
  archiveReferences: readonly GoalPromptProjectionArchiveRef[];
  recordedAt: string;
}

export type GoalProjectionBuildResult =
  | { ok: true; projection: GoalPromptProjection }
  | { ok: false; reason: "CONTEXT_LIMIT"; detail: string; beforeTokens: number; afterTokens: number; tokenBound: number };

function trimToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return "";
  if (countTokens(text) <= maxTokens) return text;
  const suffix = "…";
  if (countTokens(suffix) > maxTokens) return "";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (countTokens(`${text.slice(0, mid)}${suffix}`) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return low > 0 ? `${text.slice(0, low)}${suffix}` : "";
}

function mandatoryProjectionText(
  state: GoalProgressState,
  contract: GoalContract,
  input: GoalProjectionBuildInput,
  archiveRefs: readonly GoalPromptProjectionArchiveRef[],
): string {
  const requirementLines = input.requirements.map((requirement) => `- ${requirement.id}${requirement.kind ? ` [${requirement.kind}]` : ""}: ${requirement.text}`);
  const checkLines = contract.checks.map((check) => `- ${check.id} [${check.kind}/${check.requirement}/${check.authority}${check.profileDigest ? `:${check.profileDigest.slice(0, 8)}` : ""}] ${check.cwd === "." ? "" : `${check.cwd}: `}${check.command} (${check.timeoutMs}ms, ${check.requirementIds.join(",")})`);
  const latestCandidate = state.attempts[state.attempts.length - 1]?.candidate ?? state.baseline?.candidate;
  const refs = archiveRefs.map((ref) => `${ref.attemptId}:${ref.archiveId}`).join(", ") || "none";
  const activeCorrective = state.retryDecision?.startsWith("corrective:") && state.correctiveInstruction
    ? [`Operator corrective instruction: ${state.correctiveInstruction}`]
    : [];
  return [
    `[Nexus goal projection v${GOAL_PROJECTION_VERSION}]`,
    `Objective (immutable): ${contract.objective}`,
    ...activeCorrective,
    `Worktree: ${latestCandidate ? `${latestCandidate.repoId}@${latestCandidate.branch} head ${latestCandidate.head} tree ${latestCandidate.tree}` : "unknown"} candidate ${latestCandidate?.candidateDigest ?? "unknown"}`,
    `Effective verifier plan (${contract.planDigest}):`,
    ...checkLines,
    "Requirements:",
    ...(requirementLines.length ? requirementLines : ["- none"]),
    `Limits: turns ${input.limits.turnsUsed}/${input.limits.maxTurns ?? "unlimited"}, tokens ${input.limits.tokensUsed ?? 0}/${input.limits.maxTokens ?? "unlimited"}, active ${input.limits.activeMs}/${input.limits.timeoutMs ?? "unlimited"}ms, check-timeout ${input.limits.checkTimeoutMs}ms`,
    `Trusted evidence archive: ${refs}`,
  ].join("\n");
}

function latestFailureText(attempt: GoalProgressAttempt | undefined, archiveRef: GoalPromptProjectionArchiveRef | undefined, tokenBound: number): string {
  if (!attempt) return "Latest failure: none";
  const failure = attempt.failure;
  const lines = [
    `Latest failure attempt ${attempt.attemptId} (turn ${attempt.turn}, check ${failure.checkId}): ${failure.failureKind} ${failure.exitClass}${failure.signal ? ` ${failure.signal}` : ""}`,
    `Signature ${failure.digest} | delta ${attempt.deltaDigest} | changed paths: ${attempt.changedPaths.join(", ") || "none"}`,
    `Evidence digests: ${attempt.evidenceDigests.join(", ") || "none"} | archive: ${archiveRef?.archiveId ?? "pending"}`,
    ...(failure.failingTests.length ? [`Failing tests: ${failure.failingTests.join("; ")}`] : []),
    ...(failure.paths.length ? [`Locations: ${failure.paths.join(", ")}`] : []),
    ...(failure.diagnosticCodes.length ? [`Codes: ${failure.diagnosticCodes.join(", ")}`] : []),
    "Diagnostics:",
    ...failure.messageLines,
  ];
  return trimToTokens(lines.join("\n"), Math.max(0, tokenBound));
}

function olderCauseRows(attempts: readonly GoalProgressAttempt[], latestId: string | null): GoalPromptProjectionOlderCause[] {
  const byDigest = new Map<string, { first: GoalProgressAttempt; latest: GoalProgressAttempt; count: number; latestIndex: number; resolved: boolean }>();
  const latestIndex = attempts.length - 1;
  attempts.forEach((attempt, index) => {
    if (attempt.attemptId === latestId) return;
    const existing = byDigest.get(attempt.failureDigest);
    if (existing) {
      existing.latest = attempt;
      existing.count++;
      existing.latestIndex = index;
    } else {
      byDigest.set(attempt.failureDigest, { first: attempt, latest: attempt, count: 1, latestIndex: index, resolved: false });
    }
  });
  return [...byDigest.entries()].map(([digest, entry]) => {
    const resolved = entry.latestIndex < latestIndex && attempts.slice(entry.latestIndex + 1).some((attempt) => attempt.progress);
    return {
      failureDigest: digest,
      summary: `${entry.first.failure.failureKind} ${entry.first.failure.checkId}: ${entry.first.failure.failingTests.slice(0, 3).join("; ") || entry.first.failure.messageLines[0]?.slice(0, 120) || "diagnostic archived"}`,
      firstAttemptId: entry.first.attemptId,
      latestAttemptId: entry.latest.attemptId,
      count: entry.count,
      resolved,
    };
  });
}

export function buildGoalPromptProjection(input: GoalProjectionBuildInput): GoalProjectionBuildResult {
  const { state, contract } = input;
  const capacity = input.contextCapacityTokens;
  const reserves = Math.max(0, input.completionReserveTokens) + Math.max(0, input.toolResponseReserveTokens);
  const available = capacity - reserves;
  const attempts = state.attempts;
  const latest = attempts[attempts.length - 1];
  const refsById = new Map(input.archiveReferences.map((ref) => [ref.attemptId, ref]));
  const base = mandatoryProjectionText(state, contract, input, input.archiveReferences);
  const fullDiagnostics = attempts.map((attempt) => latestFailureText(attempt, refsById.get(attempt.attemptId), Number.MAX_SAFE_INTEGER)).join("\n");
  const beforeTokens = countTokens(`${base}\n${fullDiagnostics}\n${olderCauseRows(attempts, latest?.attemptId ?? null).map((row) => row.summary).join("\n")}`);
  if (available <= 0) {
    const detail = `context capacity ${capacity} tokens cannot cover completion reserve ${input.completionReserveTokens} and tool envelope reserve ${input.toolResponseReserveTokens}`;
    const afterTokens = countTokens(base);
    return { ok: false, reason: "CONTEXT_LIMIT", detail, beforeTokens, afterTokens, tokenBound: available };
  }
  const allowance = Math.min(GOAL_DIAGNOSTICS_MAX_TOKENS, Math.floor(available * GOAL_DIAGNOSTICS_BUDGET_RATIO));
  const baseTokens = countTokens(base);
  if (baseTokens > available) {
    const detail = `mandatory projection content (${baseTokens} tokens) exceeds the ${available}-token input capacity`;
    return { ok: false, reason: "CONTEXT_LIMIT", detail, beforeTokens: Math.max(beforeTokens, baseTokens), afterTokens: baseTokens, tokenBound: available };
  }
  const maxDiagnosticsTokens = Math.min(allowance, available - baseTokens);
  const latestSection = latestFailureText(latest, latest ? refsById.get(latest.attemptId) : undefined, maxDiagnosticsTokens);
  const latestTokens = countTokens(latestSection);
  const remainingForOlder = Math.max(0, maxDiagnosticsTokens - latestTokens);
  const rows = olderCauseRows(attempts, latest?.attemptId ?? null);
  const olderLines: string[] = [];
  let usedOlder = 0;
  for (const row of rows.slice(0, GOAL_PROGRESS_MAX_ATTEMPTS)) {
    const line = `- ${row.failureDigest.slice(0, 12)} ${row.firstAttemptId}..${row.latestAttemptId} x${row.count} ${row.resolved ? "resolved" : "open"}: ${row.summary}`;
    const tokens = countTokens(line);
    if (usedOlder + tokens > remainingForOlder) break;
    olderLines.push(line);
    usedOlder += tokens;
  }
  const olderSection = olderLines.length ? `\nOlder distinct causes:\n${olderLines.join("\n")}` : "";
  const prompt = `${base}\n${latestSection}${olderSection}`;
  const afterTokens = countTokens(prompt);
  if (afterTokens > available) {
    return { ok: false, reason: "CONTEXT_LIMIT", detail: `projected prompt (${afterTokens} tokens) exceeds input capacity ${available}`, beforeTokens, afterTokens, tokenBound: available };
  }
  const sourceAttemptIds = attempts.map((attempt) => attempt.attemptId);
  const archiveReferences = sourceAttemptIds.map((attemptId) => refsById.get(attemptId)).filter((ref): ref is GoalPromptProjectionArchiveRef => Boolean(ref));
  const id = goalProgressDigest("goal-projection-v1", {
    projectionVersion: GOAL_PROJECTION_VERSION,
    sourceAttemptIds,
    archiveReferences: archiveReferences.map((ref) => [ref.attemptId, ref.archiveId, ref.messageCount, ref.digest]),
  });
  const pruningReason = `projection v${GOAL_PROJECTION_VERSION}: mandatory objective/plan/requirements pinned; latest failure kept first within ${maxDiagnosticsTokens} diagnostic tokens; ${rows.length - olderLines.length} older cause(s) archived and omitted from prompt; superseded diagnostics remain in archived evidence`;
  return {
    ok: true,
    projection: {
      schemaVersion: GOAL_PROGRESS_SCHEMA_VERSION,
      projectionVersion: GOAL_PROJECTION_VERSION,
      id,
      sourceAttemptIds,
      archiveReferences,
      beforeTokens,
      afterTokens,
      tokenBound: available,
      contextCapacityTokens: capacity,
      diagnosticsAllowanceTokens: allowance,
      pruningReason,
      prompt,
      latestAttemptId: latest?.attemptId ?? null,
      olderCauses: rows,
      recomputedForModel: input.model ?? null,
      createdAt: input.recordedAt,
    },
  };
}

export interface GoalArchiveManager {
  readArchive(taskId: string, committed?: ReadonlySet<string>): {
    messages: ChatMessage[];
    unreadableLines: number;
    missingCompactions: string[];
    byCompaction?: Map<string, { messages: ChatMessage[]; record?: unknown }>;
  };
  appendArchive(taskId: string, compactionId: string, messages: ChatMessage[], record?: unknown): void;
}

export interface GoalAttemptArchiveRecord {
  kind: "goal-attempt-archive";
  schemaVersion: typeof GOAL_PROGRESS_SCHEMA_VERSION;
  projectionVersion: typeof GOAL_PROJECTION_VERSION;
  attemptId: string;
  failureDigest: string;
  deltaDigest: string;
  candidateDigest: string;
  evidenceDigests: string[];
  changedPaths: string[];
  messageCount: number;
  digest: string;
}

export function goalAttemptArchiveId(attemptId: string): string {
  return `goal-attempt-${attemptId}`;
}

function archiveFallbackMessages(attempt: GoalProgressAttempt): ChatMessage[] {
  const payload = {
    kind: "goal-attempt-evidence",
    schemaVersion: GOAL_PROGRESS_SCHEMA_VERSION,
    attemptId: attempt.attemptId,
    turn: attempt.turn,
    summary: attempt.summary,
    candidateDigest: attempt.candidate.candidateDigest,
    deltaDigest: attempt.deltaDigest,
    changedPaths: attempt.changedPaths,
    failure: attempt.failure,
    evidenceDigests: attempt.evidenceDigests,
  };
  return [
    { role: "user", content: `Goal attempt ${attempt.attemptId} failed deterministic check ${attempt.failure.checkId}; recover the original diagnostic evidence from this archive.` },
    { role: "assistant", content: JSON.stringify(payload) },
  ];
}

export function archiveGoalAttemptEvidence(
  manager: GoalArchiveManager,
  goalId: string,
  attempt: GoalProgressAttempt,
  originalMessages?: readonly ChatMessage[],
): GoalPromptProjectionArchiveRef {
  const archiveId = goalAttemptArchiveId(attempt.attemptId);
  const messages: ChatMessage[] = originalMessages && originalMessages.length ? originalMessages.map((message) => ({ ...message })) : archiveFallbackMessages(attempt);
  const digest = goalProgressDigest("goal-attempt-archive-v1", { attemptId: attempt.attemptId, failureDigest: attempt.failureDigest, deltaDigest: attempt.deltaDigest, messages });
  const existing = manager.readArchive(goalId, new Set([archiveId]));
  if (existing.unreadableLines > 0) throw new Error(`goal archive has ${existing.unreadableLines} unreadable line(s); refusing to append over a torn archive`);
  const already = existing.byCompaction?.get(archiveId);
  if (already) {
    const existingRecord = isRecord(already.record) ? already.record : undefined;
    if (!existingRecord || existingRecord.kind !== "goal-attempt-archive" || existingRecord.attemptId !== attempt.attemptId) {
      throw new Error(`goal archive record for ${archiveId} is missing or belongs to another attempt`);
    }
    const storedDigest = goalProgressDigest("goal-attempt-archive-v1", {
      attemptId: attempt.attemptId,
      failureDigest: attempt.failureDigest,
      deltaDigest: attempt.deltaDigest,
      messages: already.messages,
    });
    if (already.messages.length !== messages.length && !(originalMessages === undefined && already.messages.length > 0)) {
      throw new Error(`goal archive entry ${archiveId} has ${already.messages.length} message(s), expected ${messages.length}`);
    }
    if (existingRecord.failureDigest !== attempt.failureDigest || existingRecord.deltaDigest !== attempt.deltaDigest || storedDigest !== existingRecord.digest) {
      throw new Error(`goal archive entry ${archiveId} does not match its recorded digest`);
    }
    return { attemptId: attempt.attemptId, archiveId, messageCount: already.messages.length, digest: existingRecord.digest };
  }
  const record: GoalAttemptArchiveRecord = {
    kind: "goal-attempt-archive",
    schemaVersion: GOAL_PROGRESS_SCHEMA_VERSION,
    projectionVersion: GOAL_PROJECTION_VERSION,
    attemptId: attempt.attemptId,
    failureDigest: attempt.failureDigest,
    deltaDigest: attempt.deltaDigest,
    candidateDigest: attempt.candidate.candidateDigest,
    evidenceDigests: attempt.evidenceDigests,
    changedPaths: attempt.changedPaths.map((item) => redactSecrets(item)),
    messageCount: messages.length,
    digest,
  };
  manager.appendArchive(goalId, archiveId, messages, record);
  const readBack = manager.readArchive(goalId, new Set([archiveId]));
  const group = readBack.byCompaction?.get(archiveId);
  if (!group || readBack.missingCompactions.length > 0 || readBack.unreadableLines > 0 || group.messages.length !== messages.length) {
    throw new Error(`goal archive entry ${archiveId} could not be verified after durable write`);
  }
  const storedRecord = isRecord(group.record) ? group.record : undefined;
  if (!storedRecord || storedRecord.kind !== "goal-attempt-archive" || storedRecord.attemptId !== attempt.attemptId || storedRecord.digest !== digest) {
    throw new Error(`goal archive record for ${archiveId} is missing or altered`);
  }
  return { attemptId: attempt.attemptId, archiveId, messageCount: group.messages.length, digest };
}

export interface GoalProjectionPreparationInput extends GoalProjectionBuildInput {
  manager: GoalArchiveManager;
  goalId: string;
  originalMessagesByAttempt?: ReadonlyMap<string, readonly ChatMessage[]>;
}

export type GoalProjectionPreparationResult =
  | { ok: true; projection: GoalPromptProjection; archiveReferences: GoalPromptProjectionArchiveRef[] }
  | { ok: false; reason: "CONTEXT_LIMIT" | "ARCHIVE_FAILED"; detail: string; beforeTokens: number; afterTokens: number; tokenBound: number };

/** Archive any attempt evidence not yet archived, then build the bounded projection. Prior projection is untouched on failure. */
export function prepareGoalPromptProjection(input: GoalProjectionPreparationInput): GoalProjectionPreparationResult {
  const refs = new Map<string, GoalPromptProjectionArchiveRef>();
  for (const ref of input.state.projection?.archiveReferences ?? []) refs.set(ref.attemptId, ref);
  for (const ref of input.archiveReferences) refs.set(ref.attemptId, ref);
  try {
    for (const attempt of input.state.attempts) {
      const existing = refs.get(attempt.attemptId);
      if (existing) continue;
      refs.set(attempt.attemptId, archiveGoalAttemptEvidence(input.manager, input.goalId, attempt, input.originalMessagesByAttempt?.get(attempt.attemptId)));
    }
  } catch (error) {
    return {
      ok: false,
      reason: "ARCHIVE_FAILED",
      detail: error instanceof Error ? error.message : String(error),
      beforeTokens: input.state.projection?.beforeTokens ?? 0,
      afterTokens: input.state.projection?.afterTokens ?? 0,
      tokenBound: Math.max(0, input.contextCapacityTokens - input.completionReserveTokens - input.toolResponseReserveTokens),
    };
  }
  const archiveReferences = [...refs.values()];
  const built = buildGoalPromptProjection({ ...input, archiveReferences });
  if (!built.ok) return built;
  return { ok: true, projection: built.projection, archiveReferences };
}

// ------------------------------------------------------------------ state validation

export interface GoalProgressValidation {
  ok: true;
  state: GoalProgressState;
}
export interface GoalProgressValidationFailure {
  ok: false;
  reason: string;
}

function invalidCandidateReason(value: unknown): string | null {
  if (!isRecord(value)) return "candidate must be an object";
  if (value.schemaVersion !== GOAL_PROGRESS_SCHEMA_VERSION) return "schemaVersion is invalid";
  if (!safeId(value.repoId)) return "repoId is invalid";
  if (typeof value.branch !== "string" || value.branch.length === 0) return "branch is invalid";
  if (typeof value.head !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.head)) return "head is invalid";
  if (typeof value.tree !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.tree)) return "tree is invalid";
  if (!shaHex(value.indexDigest)) return "indexDigest is invalid";
  if (!shaHex(value.materialHash)) return "materialHash is invalid";
  if (!safeId(value.candidateId)) return "candidateId is invalid";
  if (!shaHex(value.candidateDigest)) return "candidateDigest is invalid";
  if (numField(value, "scopeRevision") === undefined) return "scopeRevision is invalid";
  if (numField(value, "ledgerRevision") === undefined) return "ledgerRevision is invalid";
  if (!shaHex(value.planDigest)) return "planDigest is invalid";
  if (!shaHex(value.verifierPlanDigest)) return "verifierPlanDigest is invalid";
  if (typeof value.worktreeRoot !== "string" || !value.worktreeRoot.startsWith("/")) return "worktreeRoot is invalid";
  return null;
}

function validCandidate(value: unknown): value is GoalProgressCandidate {
  return invalidCandidateReason(value) === null;
}
function validDelta(value: unknown): value is GoalProgressDelta {
  if (!isRecord(value)) return false;
  return value.schemaVersion === GOAL_PROGRESS_SCHEMA_VERSION
    && typeof value.baseTree === "string" && typeof value.candidateTree === "string"
    && shaHex(value.indexDigest) && shaHex(value.digest)
    && Array.isArray(value.entries) && value.entries.every((entry) => isRecord(entry)
      && typeof entry.path === "string" && typeof entry.oldMode === "string" && typeof entry.newMode === "string"
      && typeof entry.oldBlob === "string" && typeof entry.newBlob === "string" && typeof entry.status === "string")
    && Array.isArray(value.changedPaths) && value.changedPaths.every((item) => typeof item === "string");
}

function validFailure(value: unknown): value is GoalFailureSignature {
  if (!isRecord(value)) return false;
  const strings = (items: unknown): items is string[] => Array.isArray(items) && items.every((item) => typeof item === "string");
  return value.schemaVersion === GOAL_PROGRESS_SCHEMA_VERSION
    && typeof value.checkId === "string" && typeof value.exitClass === "string"
    && (value.signal === null || typeof value.signal === "string")
    && typeof value.failureKind === "string"
    && strings(value.diagnosticCodes) && strings(value.paths) && strings(value.failingTests) && strings(value.messageLines)
    && (value.confidence === "structured" || value.confidence === "bounded-text" || value.confidence === "incomplete")
    && shaHex(value.digest);
}

function invalidAttemptReason(value: unknown): string | null {
  if (!isRecord(value)) return "attempt must be an object";
  if (value.schemaVersion !== GOAL_PROGRESS_SCHEMA_VERSION) return "schemaVersion is invalid";
  if (!safeId(value.attemptId)) return "attemptId is invalid";
  if (numField(value, "turn") === undefined) return "turn is invalid";
  if (value.settledAtRevision !== null && numField(value, "settledAtRevision") === undefined) return "settledAtRevision is invalid";
  const candidateReason = invalidCandidateReason(value.candidate);
  if (candidateReason) return `candidate is invalid: ${candidateReason}`;
  if (!validDelta(value.delta)) return "delta is invalid";
  if (!shaHex(value.deltaDigest)) return "deltaDigest is invalid";
  if (!validFailure(value.failure)) return "failure is invalid";
  if (!shaHex(value.failureDigest)) return "failureDigest is invalid";
  if (!Array.isArray(value.passingRequiredChecks) || !value.passingRequiredChecks.every((item) => typeof item === "string")) return "passingRequiredChecks are invalid";
  if (!Array.isArray(value.failedRequiredChecks) || !value.failedRequiredChecks.every((item) => typeof item === "string")) return "failedRequiredChecks are invalid";
  const nullableCount = (field: unknown): boolean => field === null || numField({ field }, "field") !== undefined;
  if (!nullableCount(value.executed)) return "executed is invalid";
  if (!nullableCount(value.passed)) return "passed is invalid";
  if (!nullableCount(value.failed)) return "failed is invalid";
  if (!nullableCount(value.skipped)) return "skipped is invalid";
  if (!shaHex(value.checkDefinitionsDigest)) return "checkDefinitionsDigest is invalid";
  if (!shaHex(value.finishLineDigest)) return "finishLineDigest is invalid";
  if (!Array.isArray(value.evidenceDigests) || !value.evidenceDigests.every(shaHex)) return "evidenceDigests are invalid";
  if (!Array.isArray(value.changedPaths) || !value.changedPaths.every((item) => typeof item === "string")) return "changedPaths are invalid";
  if (typeof value.summary !== "string") return "summary is invalid";
  if (typeof value.repairable !== "boolean") return "repairable is invalid";
  if (typeof value.progress !== "boolean") return "progress is invalid";
  if (typeof value.recordedAt !== "string") return "recordedAt is invalid";
  return null;
}

function validAttempt(value: unknown): value is GoalProgressAttempt {
  return invalidAttemptReason(value) === null;
}
function validProjection(value: unknown): value is GoalPromptProjection {
  if (!isRecord(value)) return false;
  const refOk = (ref: unknown): boolean => isRecord(ref) && typeof ref.attemptId === "string" && typeof ref.archiveId === "string"
    && numField(ref, "messageCount") !== undefined && shaHex(ref.digest);
  const rowOk = (row: unknown): boolean => isRecord(row) && typeof row.failureDigest === "string" && typeof row.summary === "string"
    && typeof row.firstAttemptId === "string" && typeof row.latestAttemptId === "string" && numField(row, "count") !== undefined && typeof row.resolved === "boolean";
  return value.schemaVersion === GOAL_PROGRESS_SCHEMA_VERSION && value.projectionVersion === GOAL_PROJECTION_VERSION
    && shaHex(value.id) && Array.isArray(value.sourceAttemptIds) && value.sourceAttemptIds.every((id) => typeof id === "string")
    && Array.isArray(value.archiveReferences) && value.archiveReferences.every(refOk)
    && numField(value, "beforeTokens") !== undefined && numField(value, "afterTokens") !== undefined
    && numField(value, "tokenBound") !== undefined && numField(value, "contextCapacityTokens") !== undefined
    && numField(value, "diagnosticsAllowanceTokens") !== undefined
    && typeof value.pruningReason === "string" && typeof value.prompt === "string"
    && (value.latestAttemptId === null || typeof value.latestAttemptId === "string")
    && Array.isArray(value.olderCauses) && value.olderCauses.every(rowOk)
    && (value.recomputedForModel === null || typeof value.recomputedForModel === "string")
    && typeof value.createdAt === "string";
}

const PROGRESS_REASONS: readonly GoalProgressReason[] = ["STALLED_DIFF", "STALLED_ERROR", "THRASH", "INPUT_CHANGED", "EVIDENCE_INCOMPLETE", "CONTEXT_LIMIT", "ARCHIVE_FAILED"];

export function validateGoalProgressState(value: unknown): GoalProgressValidation | GoalProgressValidationFailure {
  if (!isRecord(value)) return { ok: false, reason: "progress state must be an object" };
  if (value.schemaVersion !== GOAL_PROGRESS_SCHEMA_VERSION) return { ok: false, reason: "unsupported progress state schema version" };
  if (typeof value.goalId !== "string" || !value.goalId.startsWith("goal-")) return { ok: false, reason: "progress goalId is invalid" };
  if (value.baseline !== null && !(isRecord(value.baseline) && validCandidate(value.baseline.candidate) && validDelta(value.baseline.delta) && shaHex(value.baseline.finishLineDigest))) {
    return { ok: false, reason: "progress baseline is invalid" };
  }
  if (value.finishLineDigest !== null && !shaHex(value.finishLineDigest)) return { ok: false, reason: "progress finishLineDigest is invalid" };
  if (!shaHex(value.checkDefinitionsDigest)) return { ok: false, reason: "progress checkDefinitionsDigest is invalid" };
  if (!Array.isArray(value.attempts) || value.attempts.length > GOAL_PROGRESS_MAX_ATTEMPTS) return { ok: false, reason: "progress attempts are invalid" };
  for (const [index, attempt] of value.attempts.entries()) {
    const reason = invalidAttemptReason(attempt);
    if (reason) return { ok: false, reason: `progress attempt ${index} is invalid: ${reason}` };
  }
  if (value.status !== "ACTIVE" && value.status !== "PAUSED" && value.status !== "BLOCKED") return { ok: false, reason: "progress status is invalid" };
  if (value.reason !== null && !PROGRESS_REASONS.includes(value.reason as GoalProgressReason)) return { ok: false, reason: "progress reason is invalid" };
  if (!Array.isArray(value.reasons) || !value.reasons.every((reason) => PROGRESS_REASONS.includes(reason as GoalProgressReason))) return { ok: false, reason: "progress reasons are invalid" };
  if (value.detail !== null && typeof value.detail !== "string") return { ok: false, reason: "progress detail is invalid" };
  if (!Array.isArray(value.pairedAttemptIds) || !value.pairedAttemptIds.every((id) => typeof id === "string")) return { ok: false, reason: "progress pairedAttemptIds are invalid" };
  if (!Array.isArray(value.changedPaths) || !value.changedPaths.every((item) => typeof item === "string")) return { ok: false, reason: "progress changedPaths are invalid" };
  if (value.normalizedSignature !== null && !shaHex(value.normalizedSignature)) return { ok: false, reason: "progress normalizedSignature is invalid" };
  if (value.nextChoice !== null && typeof value.nextChoice !== "string") return { ok: false, reason: "progress nextChoice is invalid" };
  if (value.budget !== null) {
    if (!isRecord(value.budget)
        || numField(value.budget, "turnsUsed") === undefined || numField(value.budget, "activeMs") === undefined || numField(value.budget, "tokensUsed") === undefined
        || (value.budget.maxTurns !== null && numField(value.budget, "maxTurns") === undefined)
        || (value.budget.timeoutMs !== null && numField(value.budget, "timeoutMs") === undefined)
        || (value.budget.maxTokens !== null && numField(value.budget, "maxTokens") === undefined)
        || Object.keys(value.budget).some((key) => !["turnsUsed", "maxTurns", "activeMs", "timeoutMs", "tokensUsed", "maxTokens"].includes(key))) {
      return { ok: false, reason: "progress budget is invalid" };
    }
  }
  if (typeof value.retryAuthorized !== "boolean") return { ok: false, reason: "progress retryAuthorized is invalid" };
  if (value.retryDecision !== null && typeof value.retryDecision !== "string") return { ok: false, reason: "progress retryDecision is invalid" };
  if (value.correctiveInstruction !== null && typeof value.correctiveInstruction !== "string") return { ok: false, reason: "progress correctiveInstruction is invalid" };
  if (value.projection !== null && !validProjection(value.projection)) return { ok: false, reason: "progress projection is invalid" };
  if (typeof value.updatedAt !== "string") return { ok: false, reason: "progress updatedAt is invalid" };
  return { ok: true, state: value as unknown as GoalProgressState };
}

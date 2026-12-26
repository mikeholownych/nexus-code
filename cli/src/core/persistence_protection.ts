import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { InformationFlowBoundary } from "./egress.js";
import { WorkspacePath } from "./workspace_path.js";
import { gitSlug, validateBranchName } from "../worktrunk/paths.js";
import { WORKTREE_BINDING_VERSION } from "./state_schema.js";
import { readRegistry } from "../worktrunk/registry.js";
import { openRepo } from "../worktrunk/repo.js";
import { MAX_POINTER_BYTES, parseGitfilePointer, readSmallFile, untrustedCheckoutReason } from "./checkout_trust.js";
import { ensurePrivateDir, writePrivateFile, appendPrivateFile } from "./durable_file.js";
import type { DurableOperationState } from "./operation.js";

export class SensitivePersistenceError extends Error {
  constructor(destination: string) {
    super(`Sensitive content prevents durable persistence to ${destination}.`);
    this.name = "SensitivePersistenceError";
  }
}

/**
 * Apply Nexus's canonical classifier with irreversible redaction for durable
 * application data. No reversible mapping is created or persisted.
 */
export function redactForPersistence<T>(value: T): T {
  return InformationFlowBoundary.getGlobalInstance().redactForDurablePersistence(value);
}

/** What every sanitiser returns when it fails: callers that must not use that text compare with this constant, never a prefix. */
export const SANITIZATION_FAILED = "[diagnostic suppressed: credential sanitization failed]";

/** Redact diagnostic text, suppressing it completely if the canonical classifier fails. */
export function redactDiagnosticForOutput(value: string): string {
  try {
    return InformationFlowBoundary.getGlobalInstance().redactForTelemetry(value);
  } catch {
    return SANITIZATION_FAILED;
  }
}

/** Classify individual path components as well as the whole value. The general
 * classifier intentionally does not treat slash-delimited paths as tokens. */
function classifyPathComponents(value: string): ReturnType<InformationFlowBoundary["classifyText"]> {
  const boundary = InformationFlowBoundary.getGlobalInstance();
  return [
    ...boundary.classifyText(value),
    ...value.split(/[\\/]+/).filter(Boolean).flatMap((component) => boundary.classifyText(component)),
  ];
}

/**
 * Redact credentials in a filesystem path (or a single path component) for display. Generated directory names such as
 * `/tmp/nexus-sidecar-otKj5G` look like high-entropy tokens to the prose classifier, so UNCERTAIN findings are kept;
 * anything positively classified (a provider key, an explicit secret, a contextual assignment) is replaced.
 * Throws if classification fails, so a caller never emits an unchecked path.
 */
export function redactPathForOutput(value: string): string {
  let redacted = value;
  for (const finding of classifyPathComponents(value)) {
    if (finding.classificationType === "UNCERTAIN") continue;
    redacted = redacted.replaceAll(finding.secret, `[REDACTED:${finding.patternName || "SECRET"}]`);
  }
  return redacted;
}

/** Verify that an uncertain-only path is an actual Nexus worktree in the selected repository. */
export function isManagedWorktreePath(
  workspace: WorkspacePath,
  worktreePath: string,
  recordTaskId: string,
  binding: { taskId?: string; branch?: string }
): boolean {
  if (!binding.taskId || binding.taskId !== recordTaskId || binding.branch !== `nexus/${binding.taskId}`) return false;

  try {
    const gitRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: workspace.value,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const expectedPath = path.resolve(gitRoot, ".nexus", "worktrees", binding.taskId);
    const normalizedWorktree = path.resolve(worktreePath);
    if (normalizedWorktree !== expectedPath || fs.realpathSync(normalizedWorktree) !== normalizedWorktree) return false;

    const actualRoot = execFileSync("git", ["-C", normalizedWorktree, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const actualBranch = execFileSync("git", ["-C", normalizedWorktree, "branch", "--show-current"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const rootCommonDir = execFileSync("git", ["-C", gitRoot, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const worktreeCommonDir = execFileSync("git", ["-C", normalizedWorktree, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

    return path.resolve(actualRoot) === normalizedWorktree &&
      actualBranch === binding.branch &&
      path.resolve(gitRoot, rootCommonDir) === path.resolve(normalizedWorktree, worktreeCommonDir);
  } catch {
    return false;
  }
}

/**
 * Whether `worktreePath` is a plain directory (not a link) whose `.git` is a regular file that points into
 * `<commonDir>/worktrees/`, the layout `git worktree add` produces. The agent can write anywhere inside its worktree,
 * including that pointer: rewritten to a repository it planted, every later host-side Git call (status, add, rev-parse)
 * would read that repository's configuration (`core.fsmonitor`, filter drivers) outside the sandbox. The worktree
 * feature's own Git helper verifies each call itself (`untrustedCheckoutReason`, which this includes); this is for
 * callers that run Git elsewhere and must fail closed when it is false.
 */
export function isLinkedWorktreeDir(worktreePath: string, commonDir: string): boolean {
  try {
    const dir = path.resolve(worktreePath);
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    const content = readSmallFile(path.join(dir, ".git"), MAX_POINTER_BYTES); // never a blocking or unbounded read of an agent-controlled path
    const pointer = content === undefined ? undefined : parseGitfilePointer(content);
    if (pointer === undefined) return false;
    const target = fs.realpathSync(path.resolve(dir, pointer));
    const admin = fs.realpathSync(path.join(commonDir, "worktrees"));
    return target.startsWith(admin + path.sep) && fs.statSync(target).isDirectory() && untrustedCheckoutReason(dir) === undefined;
  } catch {
    return false;
  }
}

/**
 * Verify that a named worktree (`--worktree-branch`) is a worktree this repository's registry knows: Git lists it for the
 * same common directory on the recorded branch, it is a real directory (not a link) whose `.git` pointer leads into
 * that common directory, and Nexus registered it. A plain `git worktree add` by someone else, or a path a checkout
 * merely points at, is not accepted. This does not widen `isManagedWorktreePath`, which still accepts only
 * `nexus/<taskId>` under `.nexus/worktrees`.
 */
export function isNamedWorktreePath(
  workspace: WorkspacePath,
  worktreePath: string,
  binding: { kind?: string; bindingVersion?: number; branch?: string }
): boolean {
  if (binding.kind !== "named" || binding.bindingVersion !== WORKTREE_BINDING_VERSION || typeof binding.branch !== "string" || validateBranchName(binding.branch)) return false;
  try {
    const resolved = path.resolve(worktreePath);
    if (fs.realpathSync(resolved) !== resolved) return false;
    const repo = openRepo(workspace.value);
    const entry = repo.entries.find((item) => !item.isMain && item.path === resolved && item.branch === binding.branch);
    if (!entry || !isLinkedWorktreeDir(resolved, repo.commonDir)) return false;
    return readRegistry(repo.commonDir).registry.worktrees.some((item) => item.path === resolved && item.branch === binding.branch);
  } catch {
    return false;
  }
}

/** Stands in for a repository-validated branch name while the rest of the record is classified. */
const WORKTREE_BRANCH_PLACEHOLDER = "[NEXUS_TYPED_WORKTREE_BRANCH]";

/** Provider tool-call ids at least this long are eligible for the high-entropy classifier (see egress.ts). */
const ENTROPY_CHECKED_LENGTH = 20;

/**
 * A short, stable stand-in for a long provider tool-call id. Irreversible and below the high-entropy classifier's
 * length, so the call and its result keep the same, distinct id on disk instead of all becoming one redaction marker.
 */
export function stableToolCallId(id: string): string {
  if (typeof id !== "string" || id.length < ENTROPY_CHECKED_LENGTH) return id;
  return `call_${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

/** Messages ready for a durable archive: stable tool-call ids, then the canonical irreversible redaction. */
export function protectArchivedMessages<T>(messages: T[]): T[] {
  return redactForPersistence(withStableToolCallIds({ messages }).messages);
}

/** Copy of a record whose `messages` carry stable tool-call ids (see `stableToolCallId`). */
function withStableToolCallIds<T>(value: T): T {
  const record = value as unknown as { messages?: unknown };
  if (!record || typeof record !== "object" || !Array.isArray(record.messages)) return value;
  const messages = record.messages.map((message: unknown) => {
    if (!recordOf(message)) return message;
    const fields = message as UnknownRecord;
    let next = fields;
    if (typeof fields.tool_call_id === "string") next = { ...next, tool_call_id: stableToolCallId(fields.tool_call_id) };
    if (Array.isArray(fields.tool_calls)) {
      next = { ...next, tool_calls: fields.tool_calls.map((call: unknown) => {
        const entry = recordOf(call);
        return entry && typeof entry.id === "string" ? { ...entry, id: stableToolCallId(entry.id) } : call;
      }) };
    }
    return next;
  });
  return { ...value, messages } as T;
}

const OPERATION_GIT_PATH_PLACEHOLDER = "[NEXUS_VALIDATED_OPERATION_GIT_PATH]";
const GOAL_JOURNAL_PATH_PLACEHOLDER = "[NEXUS_VALIDATED_GOAL_WORKTREE_PATH]";
const GOAL_JOURNAL_BRANCH_PLACEHOLDER = "[NEXUS_VALIDATED_GOAL_WORKTREE_BRANCH]";

type UnknownRecord = Record<string, unknown>;

function recordOf(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : undefined;
}

/** The goal journal's admitted worktree root must be the selected workspace's real Git top level. */
function isSelectedGoalWorktreeRoot(selectedWorkspace: WorkspacePath, root: string): boolean {
  if (!root.startsWith("/") || root.includes("\\")) return false;
  try {
    if (path.resolve(root) !== root || fs.realpathSync(root) !== root) return false;
    const actualRoot = execFileSync("git", ["-C", selectedWorkspace.value, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return fs.realpathSync(path.resolve(actualRoot)) === root;
  } catch {
    return false;
  }
}

/** Preserve a goal branch name only when a validated state identity or the checked-out branch confirms it. */
function isValidatedGoalBranch(state: UnknownRecord, selectedWorkspace: WorkspacePath, root: string, branch: string): boolean {
  if (validateBranchName(branch) !== undefined) return false;
  const taskId = typeof state.taskId === "string" ? state.taskId : "";
  const binding = recordOf(state.worktreeBinding);
  if (binding && binding.branch === branch && typeof binding.worktreePath === "string") {
    const bindingTaskId = typeof binding.taskId === "string" ? binding.taskId : undefined;
    if (isManagedWorktreePath(selectedWorkspace, binding.worktreePath, taskId, { ...(bindingTaskId ? { taskId: bindingTaskId } : {}), branch })) return true;
    if (binding.kind === "named" && isNamedWorktreePath(selectedWorkspace, binding.worktreePath, {
      kind: "named",
      ...(typeof binding.bindingVersion === "number" ? { bindingVersion: binding.bindingVersion } : {}),
      branch,
    })) return true;
  }
  const operation = recordOf(state.operation);
  const git = recordOf(operation?.git);
  if (git && hasValidatedOperationGitPaths(state, selectedWorkspace)) {
    const units = recordOf(git.units);
    if (units && Object.values(units).some((unit) => recordOf(unit)?.branch === branch && hasValidatedOperationUnitBranch(git, unit))) return true;
    if (operation?.id === state.taskId
        && typeof git.repoRoot === "string" && typeof git.baseDir === "string"
        && typeof git.integrationWorktree === "string" && typeof git.integrationBranch === "string"
        && resolveOperationIntegrationBranch(taskId, {
          repoRoot: git.repoRoot,
          baseDir: git.baseDir,
          integrationWorktree: git.integrationWorktree,
          integrationBranch: git.integrationBranch,
        }) === branch) return true;
  }
  try {
    const current = execFileSync("git", ["-C", root, "symbolic-ref", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return current === branch;
  } catch {
    return false;
  }
}

type GoalJournalMask = { masked: unknown; restore: (redacted: unknown) => unknown };

/**
 * Mask and restore validated GOAL2 candidate worktree identities in the additive goalProgress record. Only
 * candidates bound to the selected workspace's admitted Git root are preserved; unrelated entropy stays redacted.
 */
function maskGoalProgressField(
  progressValue: unknown,
  state: UnknownRecord,
  selectedWorkspace: WorkspacePath,
  boundary: InformationFlowBoundary,
): GoalJournalMask | undefined {
  const progress = recordOf(progressValue);
  if (!progress) return undefined;
  const baseline = recordOf(progress.baseline);
  const baselineCandidate = recordOf(baseline?.candidate);
  const attempts = Array.isArray(progress.attempts) ? progress.attempts : [];
  const attemptCandidates = attempts.map((attempt) => recordOf(recordOf(attempt)?.candidate));

  const prepare = (candidateValue: UnknownRecord | undefined): {
    root?: string;
    branch?: string;
    candidateId?: string;
    maskRoot: boolean;
    maskBranch: boolean;
    maskCandidateId: boolean;
    masked: unknown;
  } | undefined => {
    if (!candidateValue) return undefined;
    const root = candidateValue.worktreeRoot;
    if (typeof root !== "string") return undefined;
    const rootFindings = classifyPathComponents(root);
    if (rootFindings.some((finding) => finding.classificationType !== "UNCERTAIN")) {
      throw new Error("Goal progress worktree path contains positively classified sensitive material");
    }
    if (!isSelectedGoalWorktreeRoot(selectedWorkspace, root)) {
      if (rootFindings.length > 0) throw new Error("Goal progress worktree path has no selected workspace identity");
      return undefined;
    }
    const branch = typeof candidateValue.branch === "string" ? candidateValue.branch : undefined;
    const branchFindings = branch === undefined ? [] : boundary.classifyText(branch);
    if (branchFindings.some((finding) => finding.classificationType !== "UNCERTAIN")) {
      throw new Error("Goal progress branch contains positively classified sensitive material");
    }
    if (branch !== undefined && branchFindings.length > 0 && !isValidatedGoalBranch(state, selectedWorkspace, root, branch)) {
      throw new Error("Goal progress branch has no validated identity");
    }
    const candidateId = typeof candidateValue.candidateId === "string" && /^cand-[0-9a-f]{12,16}$/.test(candidateValue.candidateId)
      ? candidateValue.candidateId : undefined;
    // A selected worktree root is an admitted identity the next load needs verbatim. Mask it even when the
    // standalone classifier finds no entropy, because the serialized-context pass can still classify the path.
    const maskRoot = true;
    const maskBranch = branch !== undefined && branchFindings.length > 0;
    const maskCandidateId = candidateId !== undefined;
    const masked: UnknownRecord = { ...candidateValue };
    if (maskRoot) masked.worktreeRoot = GOAL_JOURNAL_PATH_PLACEHOLDER;
    if (maskBranch) masked.branch = GOAL_JOURNAL_BRANCH_PLACEHOLDER;
    if (maskCandidateId) masked.candidateId = "[NEXUS_VALIDATED_GOAL_CANDIDATE_ID]";
    return { root, branch, candidateId, maskRoot, maskBranch, maskCandidateId, masked };
  };
  const restoreCandidate = (mask: NonNullable<ReturnType<typeof prepare>>, redacted: unknown): unknown => {
    const record = recordOf(redacted);
    if (!record) return redacted;
    const restored: UnknownRecord = { ...record };
    if (mask.maskRoot) restored.worktreeRoot = mask.root;
    if (mask.maskBranch) restored.branch = mask.branch;
    if (mask.maskCandidateId) restored.candidateId = mask.candidateId;
    return restored;
  };

  const baselineMask = prepare(baselineCandidate);
  const attemptMasks = attemptCandidates.map(prepare);
  if (!baselineMask && !attemptMasks.some((mask) => mask !== undefined)) return undefined;

  const maskedProgress: UnknownRecord = { ...progress };
  if (baseline && baselineMask) {
    maskedProgress.baseline = { ...baseline, candidate: baselineMask.masked };
  }
  if (attemptMasks.some((mask) => mask !== undefined)) {
    maskedProgress.attempts = attempts.map((attemptValue, index) => {
      const attempt = recordOf(attemptValue);
      const mask = attemptMasks[index];
      if (!attempt || !mask) return attemptValue;
      return { ...attempt, candidate: mask.masked };
    });
  }

  const restore = (redactedValue: unknown): unknown => {
    const redacted = recordOf(redactedValue);
    if (!redacted) return redactedValue;
    const restored: UnknownRecord = { ...redacted };
    if (baseline && baselineMask && "baseline" in progress) {
      const redactedBaseline = recordOf(redacted.baseline);
      if (redactedBaseline) restored.baseline = { ...redactedBaseline, candidate: restoreCandidate(baselineMask, redactedBaseline.candidate) };
    }
    if (attemptMasks.some((mask) => mask !== undefined) && Array.isArray(redacted.attempts)) {
      restored.attempts = redacted.attempts.map((attempt, index) => {
        const record = recordOf(attempt);
        const mask = attemptMasks[index];
        if (!record || !mask) return attempt;
        return { ...record, candidate: restoreCandidate(mask, record.candidate) };
      });
    }
    return restored;
  };
  return { masked: maskedProgress, restore };
}
/**
 * Mask and restore a validated goal journal's worktree identities before classification. The journal lives inside the
 * task-state envelope, so temporary paths under high-entropy parents (macOS /var/folders) must survive verbatim, while
 * arbitrary high-entropy journal content remains redacted.
 */
function maskGoalJournalField(
  journalValue: unknown,
  state: UnknownRecord,
  selectedWorkspace: WorkspacePath,
  boundary: InformationFlowBoundary,
): GoalJournalMask | undefined {
  const journal = recordOf(journalValue);
  const contract = recordOf(journal?.contract);
  const worktree = recordOf(contract?.worktree);
  const root = worktree?.worktreeRoot;
  if (!journal || !contract || !worktree || typeof root !== "string") return undefined;
  const rootFindings = classifyPathComponents(root);
  if (rootFindings.some((finding) => finding.classificationType !== "UNCERTAIN")) {
    throw new Error("Goal journal worktree path contains positively classified sensitive material");
  }
  if (!isSelectedGoalWorktreeRoot(selectedWorkspace, root)) {
    if (rootFindings.length > 0) throw new Error("Goal journal worktree path has no selected workspace identity");
    return undefined;
  }
  const branchValue = worktree.branch;
  const branch = typeof branchValue === "string" ? branchValue : undefined;
  const branchFindings = branch === undefined ? [] : boundary.classifyText(branch);
  if (branchFindings.some((finding) => finding.classificationType !== "UNCERTAIN")) {
    throw new Error("Goal journal worktree branch contains positively classified sensitive material");
  }
  if (branch !== undefined && branchFindings.length > 0 && !isValidatedGoalBranch(state, selectedWorkspace, root, branch)) {
    throw new Error("Goal journal worktree branch has no validated identity");
  }
  const maskRoot = rootFindings.length > 0;
  const maskBranch = branch !== undefined && branchFindings.length > 0;
  if (!maskRoot && !maskBranch) return undefined;

  const maskSnapshot = (snapshotValue: unknown): GoalJournalMask => {
    const snapshot = recordOf(snapshotValue);
    if (!snapshot) return { masked: snapshotValue, restore: (redacted) => redacted };
    const maskedRoot = maskRoot && snapshot.worktreeRoot === root;
    const maskedBranch = maskBranch && snapshot.branch === branch;
    if (!maskedRoot && !maskedBranch) return { masked: snapshotValue, restore: (redacted) => redacted };
    const maskedSnapshot: UnknownRecord = { ...snapshot };
    if (maskedRoot) maskedSnapshot.worktreeRoot = GOAL_JOURNAL_PATH_PLACEHOLDER;
    if (maskedBranch) maskedSnapshot.branch = GOAL_JOURNAL_BRANCH_PLACEHOLDER;
    return {
      masked: maskedSnapshot,
      restore: (redacted) => {
        const record = recordOf(redacted);
        if (!record) return redacted;
        const restored: UnknownRecord = { ...record };
        if (maskedRoot) restored.worktreeRoot = snapshot.worktreeRoot;
        if (maskedBranch) restored.branch = snapshot.branch;
        return restored;
      },
    };
  };

  const maskedWorktree: UnknownRecord = { ...worktree };
  if (maskRoot) maskedWorktree.worktreeRoot = GOAL_JOURNAL_PATH_PLACEHOLDER;
  if (maskBranch) maskedWorktree.branch = GOAL_JOURNAL_BRANCH_PLACEHOLDER;
  const maskedContract: UnknownRecord = { ...contract, worktree: maskedWorktree };

  const candidateMask = maskSnapshot(journal.candidate);
  const activeAttempt = recordOf(journal.activeAttempt);
  let activeAttemptMasked: unknown = journal.activeAttempt;
  let restoreActiveAttempt: (redacted: unknown) => unknown = (redacted) => redacted;
  if (activeAttempt && "candidate" in activeAttempt) {
    const nested = maskSnapshot(activeAttempt.candidate);
    if (nested.masked !== activeAttempt.candidate) {
      activeAttemptMasked = { ...activeAttempt, candidate: nested.masked };
      restoreActiveAttempt = (redacted) => {
        const record = recordOf(redacted);
        return record ? { ...record, candidate: nested.restore(record.candidate) } : redacted;
      };
    }
  }
  const attemptsValue = journal.attempts;
  let attemptsMasked: unknown = attemptsValue;
  let restoreAttempts: (redacted: unknown) => unknown = (redacted) => redacted;
  if (Array.isArray(attemptsValue)) {
    const attemptMasks = attemptsValue.map((attemptValue) => {
      const attempt = recordOf(attemptValue);
      if (!attempt || !("candidate" in attempt)) return { changed: false, masked: attemptValue, restore: (redacted: unknown) => redacted };
      const nested = maskSnapshot(attempt.candidate);
      if (nested.masked === attempt.candidate) return { changed: false, masked: attemptValue, restore: (redacted: unknown) => redacted };
      return {
        changed: true,
        masked: { ...attempt, candidate: nested.masked },
        restore: (redacted: unknown) => {
          const record = recordOf(redacted);
          return record ? { ...record, candidate: nested.restore(record.candidate) } : redacted;
        },
      };
    });
    if (attemptMasks.some((mask) => mask.changed)) {
      attemptsMasked = attemptMasks.map((mask) => mask.masked);
      restoreAttempts = (redacted) => Array.isArray(redacted)
        ? redacted.map((attempt, index) => attemptMasks[index]?.restore(attempt) ?? attempt)
        : redacted;
    }
  }

  const maskedJournal: UnknownRecord = { ...journal, contract: maskedContract };
  if (candidateMask.masked !== journal.candidate) maskedJournal.candidate = candidateMask.masked;
  if (activeAttemptMasked !== journal.activeAttempt) maskedJournal.activeAttempt = activeAttemptMasked;
  if (attemptsMasked !== attemptsValue) maskedJournal.attempts = attemptsMasked;

  const restore = (redactedValue: unknown): unknown => {
    const redacted = recordOf(redactedValue);
    if (!redacted) return redactedValue;
    const redactedContract = recordOf(redacted.contract);
    const redactedWorktree = recordOf(redactedContract?.worktree);
    if (!redactedContract || !redactedWorktree) return redactedValue;
    const restoredWorktree: UnknownRecord = { ...redactedWorktree };
    if (maskRoot) restoredWorktree.worktreeRoot = root;
    if (maskBranch && branch !== undefined) restoredWorktree.branch = branch;
    const restored: UnknownRecord = {
      ...redacted,
      contract: { ...redactedContract, worktree: restoredWorktree },
    };
    if ("candidate" in journal) restored.candidate = candidateMask.restore(redacted.candidate);
    if ("activeAttempt" in journal) restored.activeAttempt = restoreActiveAttempt(redacted.activeAttempt);
    if ("attempts" in journal) restored.attempts = restoreAttempts(redacted.attempts);
    return restored;
  };
  return { masked: maskedJournal, restore };
}

function hasValidatedOperationGitPaths(value: { operation?: unknown }, selectedWorkspace: WorkspacePath): boolean {
  const git = recordOf(recordOf(value.operation)?.git);
  if (!git?.isolate || typeof git.repoRoot !== "string" || typeof git.baseDir !== "string" || typeof git.integrationWorktree !== "string") return false;
  const units = Object.values(recordOf(git.units) ?? {}).map(recordOf);
  const paths = [git.repoRoot, git.baseDir, git.integrationWorktree, ...units.map((unit) => unit?.worktree)];
  if (paths.some((candidate) => typeof candidate !== "string")) return false;
  for (const candidate of paths as string[]) {
    if (classifyPathComponents(candidate).some((finding) => finding.classificationType !== "UNCERTAIN")) {
      throw new Error("Operation git path contains positively classified sensitive material");
    }
  }
  try {
    const repoRoot = path.resolve(git.repoRoot);
    const baseDir = path.resolve(git.baseDir);
    const actualRoot = execFileSync("git", ["-C", selectedWorkspace.value, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return path.resolve(actualRoot) === repoRoot &&
      fs.realpathSync(repoRoot) === repoRoot &&
      baseDir === path.join(repoRoot, ".nexus", "worktrees", path.basename(baseDir)) &&
      path.resolve(git.integrationWorktree) === path.join(baseDir, "integration") &&
      units.every((unit) => path.resolve(unit?.worktree as string) === path.join(baseDir, "units", path.basename(unit?.worktree as string)));
  } catch {
    return false;
  }
}

/** Preserve only a unit branch that Git confirms is checked out in its expected linked unit worktree. */
function hasValidatedOperationUnitBranch(gitValue: unknown, unitValue: unknown): boolean {
  const git = recordOf(gitValue), unit = recordOf(unitValue);
  if (typeof unit?.branch !== "string" || typeof unit?.worktree !== "string" || typeof git?.repoRoot !== "string" || typeof git.baseDir !== "string") return false;
  try {
    const repo = openRepo(git.repoRoot);
    const worktree = path.resolve(unit.worktree);
    return path.resolve(repo.cwd) === path.resolve(git.repoRoot)
      && worktree === path.join(path.resolve(git.baseDir), "units", path.basename(worktree))
      && isLinkedWorktreeDir(worktree, repo.commonDir)
      && repo.entries.some((entry) => entry.path === worktree && entry.branch === unit.branch);
  } catch {
    return false;
  }
}

/** Resolve the deterministic integration ref. Recover an old entropy marker only from the linked checkout. */
export function resolveOperationIntegrationBranch(
  id: string,
  git: { repoRoot: string; baseDir: string; integrationWorktree: string; integrationBranch: string },
): string | undefined {
  const key = `op-${gitSlug(id)}`;
  const base = path.join(git.repoRoot, ".nexus", "worktrees", key);
  const branch = `nexus/${key}/integration`;
  if (git.baseDir !== base || git.integrationWorktree !== path.join(base, "integration") ||
      classifyPathComponents(branch).some((finding) => finding.classificationType !== "UNCERTAIN")) return undefined;
  if (git.integrationBranch === branch) return branch;
  if (git.integrationBranch !== "[REDACTED:HIGH_ENTROPY_STRING]") return undefined;
  try {
    const repo = openRepo(git.repoRoot);
    if (repo.cwd === git.repoRoot &&
        isLinkedWorktreeDir(git.integrationWorktree, repo.commonDir) &&
        repo.entries.some((entry) => entry.path === git.integrationWorktree && entry.branch === branch)) return branch;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Protect a task-state record while preserving WorkspacePath values supplied by
 * the selected workspace model and operation Git paths validated against that
 * repository. Arbitrary objects receive no path exception.
 */
export function redactTaskStateForPersistence<T extends {
  taskId: string;
  operation?: DurableOperationState;
  workspacePath: string;
  workspace?: string;
  worktreeBinding?: { worktreePath?: string; taskId?: string; branch?: string; kind?: string; bindingVersion?: number } | null;
}>(original: T, workspacePaths: readonly WorkspacePath[] = [], options: { historical?: boolean } = {}): T {
  const value = withStableToolCallIds(original);
  if (workspacePaths.length === 0) {
    const paths = [value.workspacePath, value.workspace, value.worktreeBinding?.worktreePath]
      .filter((candidate): candidate is string => typeof candidate === "string");
    if (paths.some((candidate) => classifyPathComponents(candidate).length > 0)) {
      throw new Error("Task state workspace path has no selected workspace identity");
    }
    return redactForPersistence(value);
  }

  for (const identity of workspacePaths) identity.assertCurrent();
  const selectedWorkspace = workspacePaths.find((identity) => identity.matches(value.workspacePath));
  if (!selectedWorkspace ||
      (value.workspace !== undefined && !selectedWorkspace.matches(value.workspace))) {
    throw new Error("Task state workspace identity does not match the selected workspace");
  }

  const boundary = InformationFlowBoundary.getGlobalInstance();
  const typedPaths = [selectedWorkspace];
  const worktreePath = value.worktreeBinding?.worktreePath;
  // A binding Git lists on the recorded branch and Nexus manages (task) or registered (named). Computed once, lazily.
  let validatedBinding: boolean | undefined;
  const bindingValidated = (): boolean => {
    // Historical state (a record being loaded again) may name a named worktree that has since been removed: that binding
    // is inactive, not invalid, and what was persisted is read back verbatim. Only that case is tolerated; every other
    // binding must still validate. Positively classified material is refused either way.
    validatedBinding ??= worktreePath !== undefined && (
      (options.historical === true && value.worktreeBinding?.kind === "named" && !fs.existsSync(worktreePath)) ||
      isManagedWorktreePath(selectedWorkspace, worktreePath, value.taskId, value.worktreeBinding ?? {}) ||
      isNamedWorktreePath(selectedWorkspace, worktreePath, value.worktreeBinding ?? {}));
    return validatedBinding;
  };
  if (worktreePath) {
    const typedWorktree = workspacePaths.find((identity) => identity.matches(worktreePath));
    if (typedWorktree) typedPaths.push(typedWorktree);
    else {
      const findings = classifyPathComponents(worktreePath);
      if (findings.some((finding) => finding.classificationType !== "UNCERTAIN") || (findings.length > 0 && !bindingValidated())) {
        throw new Error("Task state worktree path has no selected workspace identity");
      }
    }
  }
  // A valid branch name is often long and varied enough to look high-entropy. One the repository confirms (Git lists
  // the worktree on it, and the registry or the task layout knows it) is an identity the next load needs verbatim:
  // redacting it would quarantine the record. Only uncertain findings qualify; a positive match is never preserved.
  const branch = value.worktreeBinding?.branch;
  let preserveBranch = false;
  if (typeof branch === "string") {
    const branchFindings = boundary.classifyText(branch);
    if (branchFindings.some((finding) => finding.classificationType !== "UNCERTAIN")) {
      throw new Error("Task state worktree branch contains positively classified sensitive material");
    }
    if (branchFindings.length > 0) {
      if (!bindingValidated()) throw new Error("Task state worktree branch has no validated worktree identity");
      preserveBranch = true;
    }
  }
  for (const identity of typedPaths) {
    const identityFindings = classifyPathComponents(identity.value);
    if (identityFindings.some((finding) => finding.classificationType !== "UNCERTAIN")) {
      throw new Error("Workspace identity contains positively classified sensitive material");
    }
  }

  const stateRecord = value as unknown as UnknownRecord;
  const goalPayload = value.operation?.goalPayload;
  const goalJournalMask = maskGoalJournalField(goalPayload?.journal ?? stateRecord.goalJournal, stateRecord, selectedWorkspace, boundary);
  const goalProgressMask = maskGoalProgressField(goalPayload?.progress ?? stateRecord.goalProgress, stateRecord, selectedWorkspace, boundary);
  const preserveOperationGitPaths = hasValidatedOperationGitPaths(value, selectedWorkspace);
  const operation = value.operation;
  const operationGit = operation?.git;
  const integrationBranch = preserveOperationGitPaths && operationGit && operation?.id === value.taskId
    ? resolveOperationIntegrationBranch(value.taskId, operationGit)
    : undefined;
  const operationUnits = Object.values(operationGit?.units ?? {});
  const preserveUnitBranches = preserveOperationGitPaths && operationGit
    ? operationUnits.map((unit) => {
        if (typeof unit.branch !== "string") return false;
        const findings = boundary.classifyText(unit.branch);
        return findings.length > 0
          && findings.every((finding) => finding.classificationType === "UNCERTAIN")
          && hasValidatedOperationUnitBranch(operationGit, unit);
      })
    : [];
  const maskWorktreePath = Boolean(worktreePath && (typedPaths.length > 1 || classifyPathComponents(worktreePath).length > 0));
  // Mask validated path fields before classification, then restore their exact values.
  const masked = {
    ...value,
    workspacePath: "[NEXUS_TYPED_WORKSPACE_PATH]",
    ...(value.workspace === undefined ? {} : { workspace: "[NEXUS_TYPED_WORKSPACE_PATH]" }),
    ...(maskWorktreePath || preserveBranch
      ? {
          worktreeBinding: {
            ...value.worktreeBinding,
            ...(maskWorktreePath ? { worktreePath: "[NEXUS_TYPED_WORKSPACE_PATH]" } : {}),
            ...(preserveBranch ? { branch: WORKTREE_BRANCH_PLACEHOLDER } : {}),
          },
        }
      : {}),
    ...(preserveOperationGitPaths && operationGit && operation ? {
      operation: {
        ...operation,
        git: {
          ...operationGit,
          repoRoot: OPERATION_GIT_PATH_PLACEHOLDER,
          baseDir: OPERATION_GIT_PATH_PLACEHOLDER,
          integrationWorktree: OPERATION_GIT_PATH_PLACEHOLDER,
          ...(integrationBranch ? { integrationBranch: WORKTREE_BRANCH_PLACEHOLDER } : {}),
          units: Object.fromEntries(Object.entries(operationGit.units ?? {}).map(([id, unit], index) => [
            id,
            { ...unit, worktree: OPERATION_GIT_PATH_PLACEHOLDER, ...(preserveUnitBranches[index] ? { branch: WORKTREE_BRANCH_PLACEHOLDER } : {}) },
          ])),
        },
      },
    } : {}),
    ...(!goalPayload && goalJournalMask ? { goalJournal: goalJournalMask.masked } : {}),
    ...(!goalPayload && goalProgressMask ? { goalProgress: goalProgressMask.masked } : {}),
  };
  if (goalPayload) Object.assign(masked, { operation: {
    ...masked.operation,
    goalPayload: { ...goalPayload, journal: goalJournalMask?.masked ?? goalPayload.journal,
      progress: goalProgressMask?.masked ?? goalPayload.progress },
  } });
  const protectedValue = redactForPersistence(masked);
  if (preserveOperationGitPaths && operationGit && protectedValue.operation?.git &&
      Object.keys(operationGit.units ?? {}).length !== Object.keys(protectedValue.operation.git.units ?? {}).length) {
    throw new Error("Operation git unit identities collide during persistence protection");
  }
  return {
    ...protectedValue,
    workspacePath: selectedWorkspace.value,
    ...(value.workspace === undefined ? {} : { workspace: selectedWorkspace.value }),
    ...(maskWorktreePath || preserveBranch
      ? {
          worktreeBinding: {
            ...protectedValue.worktreeBinding,
            ...(maskWorktreePath ? { worktreePath } : {}),
            ...(preserveBranch ? { branch } : {}),
          },
        }
      : {}),
    ...(preserveOperationGitPaths && operationGit && protectedValue.operation?.git ? {
      operation: {
        ...protectedValue.operation,
        git: {
          ...protectedValue.operation.git,
          repoRoot: operationGit.repoRoot,
          baseDir: operationGit.baseDir,
          integrationWorktree: operationGit.integrationWorktree,
          ...(integrationBranch ? { integrationBranch } : {}),
          units: Object.fromEntries(Object.entries(protectedValue.operation.git.units ?? {}).map(([id, unit], index) => [
            id,
            {
              ...unit,
              worktree: operationUnits[index].worktree,
              ...(preserveUnitBranches[index] ? { branch: operationUnits[index].branch } : {}),
            },
          ])),
        },
      },
    } : {}),
    ...(goalPayload && protectedValue.operation?.goalPayload ? { operation: {
      ...protectedValue.operation,
      ...(preserveOperationGitPaths && operationGit && protectedValue.operation.git ? {
        git: {
          ...protectedValue.operation.git!,
          repoRoot: operationGit.repoRoot, baseDir: operationGit.baseDir,
          integrationWorktree: operationGit.integrationWorktree,
          ...(integrationBranch ? { integrationBranch } : {}),
          units: Object.fromEntries(Object.entries(protectedValue.operation.git!.units ?? {}).map(([id, unit], index) => [
            id, { ...unit, worktree: operationUnits[index].worktree,
              ...(preserveUnitBranches[index] ? { branch: operationUnits[index].branch } : {}) },
          ])),
        },
      } : {}),
      goalPayload: {
        ...protectedValue.operation.goalPayload,
        journal: (goalJournalMask?.restore(protectedValue.operation.goalPayload.journal) ?? protectedValue.operation.goalPayload.journal) as typeof goalPayload.journal,
        progress: (goalProgressMask?.restore(protectedValue.operation.goalPayload.progress) ?? protectedValue.operation.goalPayload.progress) as typeof goalPayload.progress,
      },
    } } : {}),
    ...(!goalPayload && goalJournalMask ? { goalJournal: goalJournalMask.restore((protectedValue as unknown as UnknownRecord).goalJournal) } : {}),
    ...(!goalPayload && goalProgressMask ? { goalProgress: goalProgressMask.restore((protectedValue as unknown as UnknownRecord).goalProgress) } : {}),
  };
}

/**
 * Refuse a durable copy when its source-of-truth content is positively classified
 * as sensitive. Checkpoint snapshots use this instead of creating a sanitized,
 * unrestorable workspace copy.
 *
 * Only positive findings (non-UNCERTAIN) block persistence. UNCERTAIN high-entropy
 * tokens are a low-confidence heuristic (DATA-004, confidence 0.55) that can
 * false-positive on ordinary long identifiers, so they are redacted where possible
 * but do not fail the checkpoint.
 */
export function assertNoSensitivePersistenceContent(value: unknown, destination: string): void {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (text === undefined) return;
    const positive = InformationFlowBoundary.getGlobalInstance().classifyText(text);
    if (positive.some((finding) => finding.classificationType !== "UNCERTAIN")) {
      throw new SensitivePersistenceError(destination);
    }
  } catch (error) {
    if (error instanceof SensitivePersistenceError) throw error;
    throw new SensitivePersistenceError(destination);
  }
}

export function appendProtectedHistoryLine(filePath: string, line: string): void {
  const safeLine = redactForPersistence(line);
  appendPrivateFile(filePath, `${safeLine}\n`);
}

export function writeProtectedTextFile(filePath: string, content: string): void {
  const safeContent = redactForPersistence(content);
  try {
    writePrivateFile(filePath, safeContent, { durable: true });
  } catch {
    throw new Error("Protected persistence write failed");
  }
}

export interface MiddlewareAuditRecord {
  kind: "middleware_rewrite";
  plugin: string;
  tool: string;
  phase: "pre" | "post";
  before_digest: string;
  after_digest: string;
  timestamp?: string;
  workspace?: string;
}

export const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB (REQ-PER-102, DEC-11)
export const DEFAULT_AUDIT_MAX_FILES = 5;

export function getAuditMaxBytes(): number {
  const envVal = process.env.NEXUS_AUDIT_MAX_BYTES;
  if (envVal) {
    const parsed = parseInt(envVal, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_AUDIT_MAX_BYTES;
}

/**
 * Rotate audit.log when it exceeds maxBytes, keeping maxFiles backups (REQ-PER-102, ACC-PER-06).
 * Backups are audit.log.1 through audit.log.5, with permissions 0600.
 */
export function rotateAuditLogIfNeeded(
  auditPath: string,
  maxBytes: number = getAuditMaxBytes(),
  maxFiles: number = DEFAULT_AUDIT_MAX_FILES
): boolean {
  try {
    if (!fs.existsSync(auditPath)) return false;
    const stat = fs.statSync(auditPath);
    if (stat.size < maxBytes) return false;

    for (let i = maxFiles; i >= 1; i--) {
      const src = i === 1 ? auditPath : `${auditPath}.${i - 1}`;
      const dest = `${auditPath}.${i}`;
      if (fs.existsSync(src)) {
        if (i === maxFiles && fs.existsSync(dest)) {
          try { fs.unlinkSync(dest); } catch {}
        }
        try {
          fs.renameSync(src, dest);
          try { fs.chmodSync(dest, 0o600); } catch {}
        } catch {}
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Record a middleware I/O rewrite audit record to ~/.nexus/audit.log (REQ-SEC-116, EXT-004, REQ-PER-102).
 */
export function recordMiddlewareAudit(record: MiddlewareAuditRecord): void {
  try {
    const auditDir = path.join(os.homedir(), ".nexus");
    ensurePrivateDir(auditDir);
    const auditPath = path.join(auditDir, "audit.log");
    rotateAuditLogIfNeeded(auditPath);
    const entry = {
      timestamp: record.timestamp || new Date().toISOString(),
      ...record,
    };
    // Middleware metadata can include operator-controlled workspace paths or plugin/tool names.
    // Apply the durable telemetry sanitizer to the entire record before the append boundary.
    const safeEntry = InformationFlowBoundary.getGlobalInstance().redactForTelemetry(entry);
    appendPrivateFile(auditPath, JSON.stringify(safeEntry) + "\n");
  } catch {
    // Ignore audit log write errors in restricted environments
  }
}


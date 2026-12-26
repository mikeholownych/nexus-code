/**
 * Git-aware isolated operations: every unit runs on its own worktree/branch created from the operation's integration
 * tip, and a completed unit is committed and merged into an operation integration worktree before the scheduler sees it
 * as complete. The operator's checkout is never touched, and nothing here runs when the operation did not opt in
 * (`state.git` absent).
 *
 * Integration is the only place the operation writes Git history. It is idempotent: a recorded receipt, or a branch
 * whose tip is already an ancestor of the integration branch, is recognised on resume, so a crash between the merge and
 * the persisted transition does not merge twice. A textual conflict aborts the merge, leaves both branches intact, and
 * returns a decision for the operator. A mechanically clean merge whose merged tree fails the unit's verifier is reset
 * and reported as an integration failure.
 *
 * PA-2: the merged tree is checked with every verifier that already holds on the integration branch (the operator's,
 * and each earlier unit's), not only the integrating unit's own. A unit whose merge breaks one of them is refused and
 * the branch is put back; so is a unit that changes verification files earlier integrated work brought in.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { gitSlug } from "../worktrunk/paths.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { trustedGitArgs } from "../git.js";
import { ensureGitExclude } from "./git_exclude.js";
import { GIT_SAFE, attributesTree, driverRefusal, safeGitEnv, snapshotSupport } from "./specialist_inputs.js";
import { buildVerifierEnvironment, environmentHint, hasExecutedTests, runCancellableVerifierShell, verifierTimeoutSecs } from "../tester.js";
import { sandboxNetworkEnabled } from "../sandbox.js";
import { SecurityManager } from "../security.js";
import { printable } from "../worktrunk/git.js";
import { sandboxedVerifierCommand, usableSandboxEngine } from "./verify.js";
import { formatDiagnosticForOutput } from "../ui.js";
import { verificationMaterialDigest, verificationWorkingDirectory } from "./operation_verification_material.js";
import type { CandidateIdentity, FileCandidateEntry } from "./candidate.js";
import {
  MAX_INTEGRATION_CHECKS, isWaivableCheckFailure, matchingVerificationWaiver, operationVerificationApplies, operationVerificationDefinitionDigest, type OperationVerificationCheck,
} from "./operation_verification.js";
import { MAX_VERIFICATION_OUTPUT_PREVIEW } from "./operation.js";
import { redactForPersistence } from "./persistence_protection.js";
import type {
  FrozenOperationCandidate,
  IntegrationReceipt,
  IntegrationVerificationBinding,
  IntegrationVerificationIntent,
  QualityCheckRun,
  MergedCheck,
  MergedCheckRun,
  TypedCheckOutcome,
  OperationGitState,
  OperationGitUnit,
  UnitRunResult,
  UnitVerificationReceipt,
  WorkUnit,
} from "./operation.js";

const GIT_TIMEOUT_MS = 300_000;

/** Test commands cannot pass an acceptance gate without output proving that tests actually ran. */
function isTestRunnerCommand(command: string): boolean {
  return /(?:^|[\s;&|])(?:(?:\S*\/)?node(?:\.exe)?(?:@\d+(?:\.\d+)?)?\s+(?:\S+\s+)*--test\b|(?:npm|pnpm|yarn|bun)\s+(?:--prefix\s+\S+\s+)?(?:run\s+)?test(?:[:\s]|$)|(?:make(?:\s+-C\s+\S+)?\s+test|cargo\s+test|go\s+test|python\d?(?:\.\d+)?\s+-m\s+(?:pytest|unittest)(?:\s+discover)?\b)|(?:\S*\/)?pytest\b|(?:npx\s+)?(?:jest|vitest|mocha)\b)/i.test(command);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS }).trim();
}

function gitResult(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS });
    return { ok: true, stdout, stderr: "" };
  } catch (error: any) {
    return { ok: false, stdout: String(error?.stdout ?? ""), stderr: String(error?.stderr ?? error?.message ?? "") };
  }
}

function nulPaths(output: string): string[] {
  return output.split("\0").filter((file) => file.length > 0).sort();
}

export { gitSlug } from "../worktrunk/paths.js";

/**
 * Drop the registration of one checkout of ours whose directory is gone, so it can be added again. Never `git worktree
 * prune`: that also drops every other checkout that is only away for a moment (a moved folder, an unmounted volume).
 */
function forgetMissingWorktree(repoRoot: string, worktree: string): void {
  if (!fs.existsSync(worktree)) gitResult(repoRoot, ["worktree", "remove", "--force", worktree]);
}

/** Whether `worktree` is itself (not a folder inside) a linked checkout of the repository at `repoRoot`. Throws when Git cannot say. */
function isLinkedCheckoutOf(repoRoot: string, worktree: string): boolean {
  const commonDir = (cwd: string, pin: string[]) =>
    fs.realpathSync(git(cwd, [...pin, "rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const pin = trustedGitArgs(worktree);
  const top = fs.realpathSync(git(worktree, [...pin, "rev-parse", "--show-toplevel"]));
  return top === fs.realpathSync(worktree) && commonDir(worktree, pin) === commonDir(repoRoot, []);
}

/** Why the integration path is not this repository's checkout of the operation branch; undefined when it is. */
function integrationCheckoutProblem(plan: OperationGitPlan): string | undefined {
  try {
    const worktree = plan.integrationWorktree;
    if (!isLinkedCheckoutOf(plan.repoRoot, worktree)) {
      return "the integration worktree is not a linked checkout of the operation's repository";
    }
    const pin = trustedGitArgs(worktree);
    const head = gitResult(worktree, [...pin, "symbolic-ref", "--quiet", "HEAD"]);
    if (head.stdout.trim() !== `refs/heads/${plan.integrationBranch}`) {
      return `the integration worktree is not on the integration branch ${plan.integrationBranch}; check that branch out there again`;
    }
    if (!gitResult(worktree, [...pin, "--no-replace-objects", "merge-base", "--is-ancestor", plan.baseCommit, "HEAD"]).ok) {
      return "the integration branch no longer contains the operation's base commit; restore the branch";
    }
    return undefined;
  } catch (error) {
    return `the integration worktree cannot be used: ${error instanceof Error ? error.message : String(error)}`;
  }
}

interface IntegrationPublicationJournal { version: 1; branch: string; before: string; next: string }

function publicationJournalPath(plan: OperationGitPlan): string {
  return path.join(plan.baseDir, "integration-publication.json");
}

function syncDirectory(directory: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(directory, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && ["EACCES", "EISDIR", "EINVAL", "ENOTSUP", "EOPNOTSUPP", "EPERM"].includes(code ?? "")) {
      throw new Error(`directory durability sync is unsupported on this Windows filesystem: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writePublicationJournal(plan: OperationGitPlan, journal: IntegrationPublicationJournal): void {
  fs.mkdirSync(plan.baseDir, { recursive: true, mode: 0o700 });
  const target = publicationJournalPath(plan);
  const temporary = `${target}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(journal)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, target);
    syncDirectory(plan.baseDir);
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

function clearPublicationJournal(plan: OperationGitPlan): void {
  try { fs.unlinkSync(publicationJournalPath(plan)); syncDirectory(plan.baseDir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function readPublicationJournal(plan: OperationGitPlan): IntegrationPublicationJournal | undefined {
  let source: string;
  try { source = fs.readFileSync(publicationJournalPath(plan), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new Error("the integration publication journal is unreadable; preserve it for operator recovery"); }
  if (!value || typeof value !== "object" || (value as IntegrationPublicationJournal).version !== 1 ||
      (value as IntegrationPublicationJournal).branch !== plan.integrationBranch ||
      !/^[a-f0-9]{40,64}$/.test((value as IntegrationPublicationJournal).before) ||
      !/^[a-f0-9]{40,64}$/.test((value as IntegrationPublicationJournal).next)) {
    throw new Error("the integration publication journal is invalid; preserve it for operator recovery");
  }
  return value as IntegrationPublicationJournal;
}

function headFile(worktree: string): string {
  const pin = trustedGitArgs(worktree);
  return git(worktree, [...pin, "rev-parse", "--path-format=absolute", "--git-path", "HEAD"]);
}

function removeStaleHeadLock(worktree: string): void {
  const lock = `${headFile(worktree)}.lock`;
  if (!fs.existsSync(lock)) return;
  let owner: unknown;
  try { owner = JSON.parse(fs.readFileSync(lock, "utf8")); } catch { throw new Error("the integration checkout has an unreadable HEAD lock; preserve it for operator recovery"); }
  const pid = owner && typeof owner === "object" ? (owner as { pid?: unknown }).pid : undefined;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) throw new Error("the integration checkout has an invalid HEAD lock; preserve it for operator recovery");
  try { process.kill(pid, 0); throw new Error("the integration checkout is locked by an active publication"); }
  catch (error) {
    if (error instanceof Error && error.message.includes("active publication")) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  fs.unlinkSync(lock);
}

function acquireHeadLock(worktree: string): () => void {
  const lock = `${headFile(worktree)}.lock`;
  const fd = fs.openSync(lock, "wx", 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid })}\n`); fs.fsyncSync(fd); }
  catch (error) { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch {} throw error; }
  return () => { try { fs.closeSync(fd); } finally { try { fs.unlinkSync(lock); } catch {} } };
}

function recoverInterruptedPublication(plan: OperationGitPlan): void {
  const journal = readPublicationJournal(plan);
  if (!journal) return;
  const release = acquireHeadLock(plan.integrationWorktree);
  try {
    const ref = `refs/heads/${plan.integrationBranch}`;
    const tip = gitResult(plan.repoRoot, [...trustedGitArgs(plan.repoRoot), "rev-parse", "--verify", `${ref}^{commit}`]);
    if (!tip.ok) throw new Error("the integration publication ref is unavailable; preserve its journal for operator recovery");
    const current = tip.stdout.trim();
    if (current === journal.before) { clearPublicationJournal(plan); return; }
    if (current !== journal.next) throw new Error("the integration publication changed unexpectedly; preserve its journal for operator recovery");
    const branch = gitResult(plan.integrationWorktree, [...trustedGitArgs(plan.integrationWorktree), "symbolic-ref", "--quiet", "HEAD"]);
    const indexTree = gitResult(plan.integrationWorktree, [...trustedGitArgs(plan.integrationWorktree), "write-tree"]);
    const beforeTree = gitResult(plan.repoRoot, [...trustedGitArgs(plan.repoRoot), "rev-parse", "--verify", `${journal.before}^{tree}`]);
    const nextTree = gitResult(plan.repoRoot, [...trustedGitArgs(plan.repoRoot), "rev-parse", "--verify", `${journal.next}^{tree}`]);
    const worktreeClean = gitResult(plan.integrationWorktree, [...trustedGitArgs(plan.integrationWorktree), "diff", "--quiet"]);
    const untracked = gitResult(plan.integrationWorktree, [...trustedGitArgs(plan.integrationWorktree), "ls-files", "--others", "--exclude-standard"]);
    const isOwned = branch.ok && branch.stdout.trim() === ref;
    const isBefore = indexTree.ok && beforeTree.ok && indexTree.stdout.trim() === beforeTree.stdout.trim();
    const isNext = indexTree.ok && nextTree.ok && indexTree.stdout.trim() === nextTree.stdout.trim();
    if (isOwned && worktreeClean.ok && untracked.ok && !untracked.stdout.trim() && isNext) {
      clearPublicationJournal(plan);
      return;
    }
    if (isOwned && worktreeClean.ok && untracked.ok && !untracked.stdout.trim() && isBefore) {
      const synced = gitResult(plan.integrationWorktree, [...trustedGitArgs(plan.integrationWorktree), "read-tree", "-m", "-u", journal.before, journal.next]);
      if (synced.ok) { clearPublicationJournal(plan); return; }
    }
    const rolledBack = gitResult(plan.repoRoot, [...trustedGitArgs(plan.repoRoot), "-c", `core.hooksPath=${path.join(plan.baseDir, "hooks")}`, "update-ref", ref, journal.before, journal.next]);
    if (!rolledBack.ok) throw new Error("an interrupted publication could not be safely reconciled; preserve its journal and worktree");
    clearPublicationJournal(plan);
  } finally { release(); }
}

export interface OperationGitPlan {
  key: string;
  repoRoot: string;
  baseRef: string;
  baseCommit: string;
  integrationBranch: string;
  integrationWorktree: string;
  baseDir: string;
}

/** Where the operation's worktrees live, and what it integrates into. Reads Git; writes nothing. */
export function planOperationGit(workspace: string, operationId: string, baseRef = "HEAD"): OperationGitPlan {
  let repoRoot: string;
  try {
    repoRoot = git(workspace, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new Error(`git isolation needs a Git repository (${workspace} is not one)`);
  }
  let baseCommit: string;
  try {
    baseCommit = git(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  } catch {
    throw new Error(`git isolation base '${baseRef}' does not name a commit`);
  }
  const key = gitSlug(operationId);
  const baseDir = path.join(repoRoot, ".nexus", "worktrees", `op-${key}`);
  return {
    key,
    repoRoot,
    baseRef,
    baseCommit,
    integrationBranch: `nexus/op-${key}/integration`,
    integrationWorktree: path.join(baseDir, "integration"),
    baseDir,
  };
}

/** Fresh persisted state for a newly planned isolated operation. */
export function newOperationGitState(plan: OperationGitPlan): OperationGitState {
  return {
    isolate: true,
    // Isolated candidates are never allowed to infer away the pre-merge quality gate.
    qualityGateRequired: true,
    repoRoot: plan.repoRoot,
    baseRef: plan.baseRef,
    baseCommit: plan.baseCommit,
    integrationBranch: plan.integrationBranch,
    integrationWorktree: plan.integrationWorktree,
    baseDir: plan.baseDir,
    units: {},
  };
}

/** Distinct verifier commands one merge may run (D-PA2-3). A larger set is refused whole, never cut short. */
export { MAX_INTEGRATION_CHECKS } from "./operation_verification.js";

/** `conflictWith`: the integrated units whose work the refused unit collides with, when that is known. */
export type IntegrateResult =
  | { kind: "integrated" | "nothing"; receipt: IntegrationReceipt }
  | { kind: "conflict"; files: string[]; tip: string; conflictWith?: string[] }
  | { kind: "failed"; reason: string; checks?: MergedCheck[]; verificationBinding?: IntegrationVerificationBinding; conflictWith?: string[] };

/** What the runner observed about the unit it is integrating; omitted fields are omitted from the receipt. */
export interface IntegrationEvidence {
  sequence?: number;
  candidate?: { digest: string; scope: "tree" | "commit" };
  /** Optional exact candidate binding established before checks/reviews; any drift refuses integration. */
  frozenCandidate?: FrozenOperationCandidate;
  tests?: UnitVerificationReceipt;
  /** The operation's receipts so far: their verifiers are re-run on the merged tree. Never copied onto the receipt. */
  integrated?: readonly IntegrationReceipt[];
  signal?: AbortSignal;
}

function sameFrozenCandidate(expected: FrozenOperationCandidate, actual: FrozenOperationCandidate): boolean {
  return expected.unitId === actual.unitId
    && expected.baseRevision === actual.baseRevision
    && expected.candidateRevision === actual.candidateRevision
    && expected.baseTree === actual.baseTree
    && expected.candidateTree === actual.candidateTree
    && expected.patchSha256 === actual.patchSha256
    && expected.changedPaths.length === actual.changedPaths.length
    && expected.changedPaths.every((file, index) => file === actual.changedPaths[index]);
}

function evidenceFields(evidence: IntegrationEvidence): Pick<IntegrationReceipt, "sequence" | "candidate" | "tests"> {
  return {
    ...(evidence.sequence !== undefined ? { sequence: evidence.sequence } : {}),
    ...(evidence.candidate ? { candidate: evidence.candidate } : {}),
    ...(evidence.tests ? { tests: evidence.tests } : {}),
  };
}

/**
 * Create the integration worktree/branch if it is not there yet. Recovery reuses an existing checkout; a worktree that
 * exists while its branch is gone, or vice versa, is a broken pair and fails closed.
 */
export function ensureIntegrationWorktree(plan: OperationGitPlan, state: OperationGitState, options: { hasHistory?: boolean } = {}): void {
  if (fs.existsSync(plan.integrationWorktree)) {
    try {
      if (!isLinkedCheckoutOf(plan.repoRoot, plan.integrationWorktree)) throw new Error("it is not a linked checkout of the operation's repository");
      removeStaleHeadLock(plan.integrationWorktree);
    } catch (error) {
      throw new Error(`the integration worktree cannot be used: ${error instanceof Error ? error.message : String(error)}`);
    }
    recoverInterruptedPublication(plan);
  }
  const branchExists = gitResult(plan.repoRoot, ["rev-parse", "--verify", `refs/heads/${plan.integrationBranch}`]).ok;
  const worktreeExists = fs.existsSync(plan.integrationWorktree);
  if (branchExists && worktreeExists) {
    const problem = integrationCheckoutProblem(plan);
    if (problem) throw new Error(problem);
    return;
  }
  if (branchExists && !gitResult(plan.repoRoot, ["merge-base", "--is-ancestor", plan.baseCommit, `refs/heads/${plan.integrationBranch}`]).ok) {
    // The checkout is about to be recreated from this branch: it must still be this operation's.
    throw new Error("the integration branch no longer contains the operation's base commit; restore the branch");
  }
  if (!branchExists && worktreeExists) {
    throw new Error("the integration worktree exists but its branch is gone; restore the branch or remove the worktree");
  }
  if (!branchExists && !worktreeExists && options.hasHistory) {
    // Recreating from baseCommit would silently drop every integrated unit; only the operator can restore it.
    throw new Error(
      "the integration branch and worktree are gone but this operation already integrated work; restore the branch or start a new operation",
    );
  }
  ensureGitExclude(plan.repoRoot);
  fs.mkdirSync(plan.baseDir, { recursive: true });
  // A missing worktree with the branch still present is repaired in place (the branch is the source of truth).
  forgetMissingWorktree(plan.repoRoot, plan.integrationWorktree);
  const added = branchExists
    ? gitResult(plan.repoRoot, ["worktree", "add", plan.integrationWorktree, plan.integrationBranch])
    : gitResult(plan.repoRoot, ["worktree", "add", "-b", plan.integrationBranch, plan.integrationWorktree, plan.baseCommit]);
  if (!added.ok) throw new Error(`cannot create the integration worktree: ${added.stderr.trim() || "git worktree add failed"}`);
  removeStaleHeadLock(plan.integrationWorktree);
  recoverInterruptedPublication(plan);
}

/** Remove an integration worktree/branch created for an operation that could not start. */
export function discardIntegrationWorktree(plan: OperationGitPlan): void {
  if (fs.existsSync(plan.integrationWorktree)) {
    gitResult(plan.repoRoot, ["worktree", "remove", "--force", plan.integrationWorktree]);
  }
  gitResult(plan.repoRoot, ["branch", "-D", plan.integrationBranch]);
}

export interface UnitGitPreparation {
  workspace: string;
  branch: string;
  /** True when an existing worktree was reused (resume/retry). */
  reused: boolean;
  /** True when a stale diagnostic snapshot was discarded for a fresh one: a conversation about the old one is void. */
  snapshotReplaced?: boolean;
}

export class OperationGit {
  /** Empty directory used as `core.hooksPath` for mechanical integration commits/merges. */
  private readonly hooksDir: string;
  /**
   * The integration worktree's verified Git directory, taken before each merge. Checks run unit-written code in that
   * worktree, so its `.git` pointer is not re-read afterwards: a rewritten one must not choose the repository (and the
   * hooks and filters) host-side Git uses.
   */
  private pin: string[] = [];
  private classifier: SecurityManager | undefined;

  /**
   * `sandbox` is the session's setting (`config.sandbox`). When it names an engine, merged-tree checks run in that
   * box and a box that cannot be built fails the integration; unset, they run as the units' own commands did.
   */
  constructor(
    private readonly plan: OperationGitPlan,
    private readonly state: OperationGitState,
    private readonly options: {
      verifyTimeoutSecs?: number;
      sandbox?: boolean | string;
      integrations?: () => readonly IntegrationReceipt[];
      onVerificationStart?: (unitId: string, intent: IntegrationVerificationIntent) => void;
    } = {},
  ) {
    this.hooksDir = path.join(plan.baseDir, "no-hooks");
  }

  private inIntegration(args: string[]): { ok: boolean; stdout: string; stderr: string } {
    return gitResult(this.plan.integrationWorktree, [...this.pin, "--no-replace-objects", ...args]);
  }

  /** Returns the exact paths contributed by a proven merge commit containing `candidate` as its second parent. */
  private pathsForIntegratedCandidate(candidate: string): string[] | undefined {
    const history = this.inIntegration(["log", "--first-parent", "--merges", "--format=%H"]);
    if (!history.ok) return undefined;
    for (const mergeCommit of history.stdout.split(/\r?\n/).filter(Boolean)) {
      const parents = this.inIntegration(["rev-list", "--parents", "-n", "1", mergeCommit]);
      if (!parents.ok) return undefined;
      const fields = parents.stdout.trim().split(/\s+/);
      if (fields.length !== 3 || fields[2] !== candidate) continue;
      const paths = this.inIntegration(["diff", "--no-renames", "--name-only", "-z", fields[1], mergeCommit]);
      return paths.ok ? nulPaths(paths.stdout) : undefined;
    }
    return undefined;
  }

  /**
   * Commit and identify the exact unit candidate for downstream review/check evidence. This does not make the
   * worktree immutable: consumers must use the returned commit or re-check its digest before accepting later work.
   */
  freezeCandidate(unitId: string): FrozenOperationCandidate {
    const entry = this.state.units[unitId];
    if (!entry || !fs.existsSync(entry.worktree)) throw new Error(`unit ${unitId}'s worktree is not available to freeze`);
    const { pin, commit: candidateRevision } = this.commitUnitCandidate(unitId, `${unitId} candidate`);

    const run = (args: string[], raw = false): string => {
      const output = execFileSync("git", [...pin, ...GIT_SAFE, ...args], {
        cwd: entry.worktree,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS,
        env: safeGitEnv(undefined),
        maxBuffer: 256 * 1024 * 1024,
      });
      return raw ? output : output.trim();
    };
    const parents = run(["rev-list", "--parents", "-n", "1", candidateRevision]).split(/\s+/);
    const baseRevision = candidateRevision === entry.baseCommit ? candidateRevision : parents[1];
    if (!baseRevision || (candidateRevision !== entry.baseCommit && parents.length !== 2)) {
      throw new Error(`unit ${unitId}'s candidate must have exactly one parent`);
    }
    if (candidateRevision !== entry.baseCommit) run(["merge-base", "--is-ancestor", entry.baseCommit, candidateRevision]);
    const baseTree = run(["rev-parse", "--verify", `${baseRevision}^{tree}`]);
    const candidateTree = run(["rev-parse", "--verify", `${candidateRevision}^{tree}`]);
    const pathsRaw = run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", baseRevision, candidateRevision], true);
    const changedPaths = nulPaths(pathsRaw);
    const patch = execFileSync("git", [...pin, ...GIT_SAFE, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", baseRevision, candidateRevision], {
      cwd: entry.worktree,
      encoding: "buffer",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
      env: safeGitEnv(undefined),
      maxBuffer: 256 * 1024 * 1024,
    });
    // This commit pins the reviewed content identity, but the agent can continue editing its worktree afterwards.
    return {
      unitId,
      baseRevision,
      candidateRevision,
      baseTree,
      candidateTree,
      changedPaths,
      patchSha256: createHash("sha256").update(patch).digest("hex"),
    };
  }

  /**
   * Compare a previously verified filesystem manifest with the immutable tree that was actually frozen. This reads
   * Git objects, not the now-mutable unit worktree, so a writer racing the snapshot cannot make a stale receipt appear
   * bound to the new commit.
   */
  candidateMatchesFrozenTree(candidate: FrozenOperationCandidate, expected: CandidateIdentity): boolean {
    const entry = this.state.units[candidate.unitId];
    if (!entry || expected.rootBaseSha !== candidate.baseRevision) return false;
    const pin = trustedGitArgs(entry.worktree);
    const runBuffer = (args: string[]): Buffer => execFileSync("git", [...pin, ...GIT_SAFE, ...args], {
      cwd: entry.worktree,
      encoding: "buffer",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
      env: safeGitEnv(undefined),
      maxBuffer: 256 * 1024 * 1024,
    });
    const decodePath = (bytes: Buffer): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const inManagedState = (value: string): boolean => value === ".nexus" || value.startsWith(".nexus/");
    const expectedEntries = [...expected.trackedChanges, ...expected.untrackedFiles]
      .filter((file) => !inManagedState(file.path))
      .map(({ path: filePath, mode, contentHash, size }) => ({ path: filePath, mode, contentHash, size }))
      .sort((left, right) => left.path.localeCompare(right.path));
    const raw = runBuffer(["diff", "--raw", "-z", "--no-renames", candidate.baseRevision, candidate.candidateRevision]);
    const tokens = raw.toString("binary").split("\0");
    const actualEntries: Array<Omit<FileCandidateEntry, "status">> = [];
    for (let index = 0; index < tokens.length;) {
      const header = tokens[index++];
      if (!header) continue;
      const pathToken = tokens[index++];
      if (pathToken === undefined) return false;
      const fields = header.replace(/^:/, "").split(" ");
      if (fields.length !== 5) return false;
      const newMode = fields[1];
      const newObject = fields[3];
      const filePath = decodePath(Buffer.from(pathToken, "binary"));
      if (inManagedState(filePath)) continue;
      if (newMode === "000000") {
        actualEntries.push({
          path: filePath,
          mode: "000000",
          contentHash: "0".repeat(64),
          size: 0,
        });
        continue;
      }
      if (!newObject || newObject === "0".repeat(newObject.length)) return false;
      const content = runBuffer(["cat-file", "blob", newObject]);
      actualEntries.push({
        path: filePath,
        mode: newMode,
        contentHash: createHash("sha256").update(content).digest("hex"),
        size: content.byteLength,
      });
    }
    actualEntries.sort((left, right) => left.path.localeCompare(right.path));
    if (JSON.stringify(actualEntries) !== JSON.stringify(expectedEntries)) return false;

    return true;
  }

  /** Execute one trusted typed check in a disposable worktree pinned to the frozen unit candidate. */
  async runFrozenCandidateCheck(
    pending: QualityCheckRun,
    candidate: FrozenOperationCandidate,
    definition: OperationVerificationCheck,
    signal?: AbortSignal,
  ): Promise<QualityCheckRun> {
    const root = this.qualityCheckWorktreePath(pending.runId);
    let outcome: QualityCheckRun | undefined;
    let setupFailure: string | undefined;
    let acquired = false;
    try {
      fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });
      if (fs.existsSync(root)) throw new Error("candidate-check worktree path already exists");
      const added = this.inIntegration(["worktree", "add", "--detach", root, candidate.candidateRevision]);
      if (!added.ok) throw new Error(`could not create frozen candidate worktree: ${added.stderr.trim()}`);
      acquired = true;
      const tree = this.candidateWorktreeTree(root);
      if (tree !== candidate.candidateTree) throw new Error("candidate worktree tree does not match the frozen candidate digest");
      const trackedBefore = gitResult(root, ["status", "--porcelain", "--untracked-files=no"]);
      if (!trackedBefore.ok || trackedBefore.stdout) throw new Error("candidate worktree has tracked changes before verification");
      const materialBefore = verificationMaterialDigest(root, [definition]);
      const verified = await this.verifyMerged(definition.command, definition, signal, root, "frozen candidate");
      const materialAfter = verificationMaterialDigest(root, [definition]);
      if (materialAfter !== materialBefore) throw new Error("verification changed a bound material input");
      const trackedAfter = gitResult(root, ["status", "--porcelain", "--untracked-files=no"]);
      if (!trackedAfter.ok || trackedAfter.stdout) throw new Error("verification changed tracked candidate files or index state");
      if (this.candidateWorktreeTree(root) !== candidate.candidateTree) throw new Error("verification changed the frozen candidate commit tree");
      const outcomeName: QualityCheckRun["outcome"] = verified.ok ? "PASSED"
        : verified.status === "TIMED_OUT" ? "TIMED_OUT"
          : verified.status === "CANCELLED" ? "CANCELLED"
            : verified.status === "ENVIRONMENT" ? "UNAVAILABLE" : "FAILED";
      outcome = {
        ...pending,
        completedAt: new Date().toISOString(),
        outcome: outcomeName,
        ...(verified.run?.exitCode !== undefined ? { exitCode: verified.run.exitCode } : {}),
        ...(verified.run?.outputSha256 ? { outputSha256: verified.run.outputSha256 } : {}),
        ...(!verified.ok ? { failureReason: (verified.reason ?? `verification ${verified.status}`).slice(0, 2048) } : {}),
      };
    } catch (error: any) {
      setupFailure = String(error?.message ?? error).slice(0, 2048);
      outcome = {
        ...pending,
        completedAt: new Date().toISOString(),
        outcome: signal?.aborted ? "CANCELLED" : "ERROR",
        failureReason: setupFailure,
      };
    } finally {
      try {
        if (acquired) this.removeOwnedQualityCheckWorktree(pending.runId, candidate.candidateRevision);
      } catch (error: any) {
        outcome = {
          ...(outcome ?? pending),
          ...(outcome?.outcome === "PENDING" ? { completedAt: new Date().toISOString() } : {}),
          outcome: signal?.aborted ? "CANCELLED" : "ERROR",
          failureReason: `candidate-check worktree cleanup failed: ${String(error?.message ?? error)}`.slice(0, 2048),
        };
      }
    }
    return outcome ?? {
      ...pending,
      completedAt: new Date().toISOString(),
      outcome: "ERROR",
      failureReason: setupFailure ?? "candidate check returned no terminal result",
    };
  }

  /** Remove an interrupted candidate-check worktree derived from its persisted attempt ID. */
  removeQualityCheckWorktree(runId: string): void {
    if (!/^[a-f0-9-]{36}$/i.test(runId)) throw new Error("invalid candidate-check attempt ID");
    const root = this.qualityCheckWorktreePath(runId);
    if (fs.existsSync(root)) {
      const stat = fs.lstatSync(root);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("candidate-check path is not a real directory");
      const removed = this.inIntegration(["worktree", "remove", "--force", root]);
      if (!removed.ok) throw new Error(`could not unregister candidate-check worktree: ${removed.stderr.trim()}`);
    }
    forgetMissingWorktree(this.plan.repoRoot, root);
  }

  private removeOwnedQualityCheckWorktree(runId: string, expectedCommit: string): void {
    const root = this.qualityCheckWorktreePath(runId);
    if (!fs.existsSync(root)) return;
    const stat = fs.lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(root) !== root) {
      throw new Error("candidate-check worktree ownership is ambiguous; inspect it before cleanup");
    }
    const top = gitResult(root, ["rev-parse", "--show-toplevel"]);
    const head = gitResult(root, ["rev-parse", "--verify", "HEAD"]);
    const registrations = this.inIntegration(["worktree", "list", "--porcelain"]);
    const registered = registrations.ok && registrations.stdout.split(/\r?\n/).some((line) => line === `worktree ${root}`);
    if (!top.ok || top.stdout.trim() !== root || !head.ok || head.stdout.trim() !== expectedCommit || !registered) {
      throw new Error("candidate-check worktree changed ownership during verification; inspect it before cleanup");
    }
    const removed = this.inIntegration(["worktree", "remove", "--force", root]);
    if (!removed.ok) throw new Error(`could not unregister owned candidate-check worktree: ${removed.stderr.trim()}`);
  }

  private qualityCheckWorktreePath(runId: string): string {
    return path.join(this.plan.baseDir, "quality-checks", runId);
  }

  private candidateWorktreeTree(worktree: string): string {
    const pin = trustedGitArgs(worktree);
    return execFileSync("git", [...pin, ...GIT_SAFE, "--no-replace-objects", "rev-parse", "--verify", "HEAD^{tree}"], {
      cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS,
      env: safeGitEnv(undefined), maxBuffer: 1024 * 1024,
    }).trim();
  }

  /** Return the complete, secret-filtered patch for the exact frozen candidate; oversized input fails closed. */
  qualityReviewDiff(unitId: string, expected: FrozenOperationCandidate): {
    baseRevision: string; candidateRevision: string; patchSha256: string; changedPaths: string[];
    text: string; omitted: number; omittedNew: number; omittedNested: number;
  } {
    const actual = this.freezeCandidate(unitId);
    if (!sameFrozenCandidate(expected, actual)) {
      throw new Error(`unit ${unitId}'s candidate changed after its quality evidence was frozen`);
    }
    const entry = this.state.units[unitId];
    if (!entry) throw new Error(`unit ${unitId} has no worktree recorded for quality review`);
    const pin = trustedGitArgs(entry.worktree);
    const patch = execFileSync("git", [...pin, ...GIT_SAFE, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", actual.baseRevision, actual.candidateRevision], {
      cwd: entry.worktree,
      encoding: "buffer",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
      env: safeGitEnv(undefined),
      maxBuffer: 2 * 1024 * 1024,
    });
    if (createHash("sha256").update(patch).digest("hex") !== actual.patchSha256) {
      throw new Error(`unit ${unitId}'s candidate patch no longer matches its frozen digest`);
    }
    if (patch.length > 256 * 1024) throw new Error(`unit ${unitId}'s complete candidate diff exceeds the 256 KiB reviewer context bound`);
    const rawText = patch.toString("utf8");
    if (!Buffer.from(rawText, "utf8").equals(patch)) throw new Error(`unit ${unitId}'s candidate diff is not valid UTF-8 text`);
    const text = redactForPersistence(rawText);
    if (typeof text !== "string" || !text.trim()) throw new Error(`unit ${unitId}'s candidate diff is empty or could not be safely filtered`);
    return {
      baseRevision: actual.baseRevision,
      candidateRevision: actual.candidateRevision,
      patchSha256: actual.patchSha256,
      changedPaths: [...actual.changedPaths],
      text,
      omitted: 0,
      omittedNew: 0,
      omittedNested: 0,
    };
  }

  /** Commit a unit worktree using the same mechanical, no-hook policy for freeze and integration. */
  private commitUnitCandidate(unitId: string, title: string): { pin: string[]; commit: string } {
    const entry = this.state.units[unitId];
    if (!entry || !fs.existsSync(entry.worktree)) throw new Error(`unit ${unitId}'s worktree is not available`);
    const pin = trustedGitArgs(entry.worktree);
    const safeRun = (args: string[], raw = false): string => {
      const output = execFileSync("git", [...pin, ...GIT_SAFE, ...args], {
        cwd: entry.worktree,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS,
        env: safeGitEnv(undefined),
        maxBuffer: 256 * 1024 * 1024,
      });
      return raw ? output : output.trim();
    };
    const branch = safeRun(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branch !== entry.branch) throw new Error(`unit ${unitId}'s worktree is not on its recorded branch ${entry.branch}`);
    const dirty = safeRun(["status", "--porcelain"]);
    if (!dirty) return { pin, commit: safeRun(["rev-parse", "--verify", "HEAD"]) };

    const listed = safeRun(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], true);
    if (listed.split("\0").some((file) => file.endsWith("/"))) {
      throw new Error(`cannot freeze ${unitId}: an untracked nested Git repository is outside the candidate snapshot boundary`);
    }
    const base = safeRun(["rev-parse", "--verify", "HEAD"]);
    // This path uses the same attribute-stripped private-index snapshot as diagnostic review. It never runs a clean
    // filter, fsmonitor, diff driver or hook supplied by the unit's worktree; unsupported Git states fail closed.
    const candidate = this.snapshotCandidate(unitId, `review candidate for ${title}`);
    const parents = safeRun(["rev-list", "--parents", "-n", "1", candidate]).split(/\s+/);
    if (parents.length !== 2 || parents[0] !== candidate || parents[1] !== base) {
      throw new Error(`cannot freeze ${unitId}: candidate snapshot does not descend from its current HEAD`);
    }
    const branchRef = safeRun(["symbolic-ref", "--quiet", "HEAD"]);
    if (branchRef !== `refs/heads/${entry.branch}`) throw new Error(`unit ${unitId}'s worktree branch reference changed while freezing`);
    // Compare-and-swap prevents a concurrent writer from moving the branch between snapshot and ref update.
    safeRun(["update-ref", branchRef, candidate, base]);
    safeRun(["reset", "--mixed", candidate]);
    if (safeRun(["status", "--porcelain"])) {
      throw new Error(`cannot freeze ${unitId}: candidate worktree did not become clean after snapshotting`);
    }
    return { pin, commit: candidate };
  }

  currentTip(): string {
    return git(this.plan.repoRoot, ["--no-replace-objects", "rev-parse", "--verify", `refs/heads/${this.plan.integrationBranch}^{commit}`]);
  }

  /**
   * Receipts whose integrated commit is no longer an ancestor of the integration tip: the branch was rewritten or
   * rewound in place. The operation must stop rather than continue on a tree that silently lost accepted work.
   */
  historyProblems(receipts: readonly IntegrationReceipt[]): Array<{ unitId: string; integratedCommit: string }> {
    const problems: Array<{ unitId: string; integratedCommit: string }> = [];
    for (const receipt of receipts) {
      const reachable = receipt.integratedCommit &&
        this.inIntegration(["merge-base", "--is-ancestor", receipt.integratedCommit, "HEAD"]).ok;
      if (!reachable) problems.push({ unitId: receipt.unitId, integratedCommit: receipt.integratedCommit });
    }
    return problems;
  }

  completionVerificationProblem(receipts: readonly IntegrationReceipt[], requiredUnitIds?: ReadonlySet<string>): string | undefined {
    const required = this.state.integrationVerifiers ?? [];
    const definitions = this.state.verificationChecks ?? [];
    if (!required.length && !definitions.length) return undefined;
    try {
      this.pin = trustedGitArgs(this.plan.integrationWorktree);
      const tip = this.currentTip();
      const completed = new Set(receipts.map((receipt) => receipt.unitId));
      if (definitions.some((check) => check.requirement !== "advisory" && check.unitId && !completed.has(check.unitId)
        && (!requiredUnitIds || requiredUnitIds.has(check.unitId)))) {
        return "There is no passing verifier evidence for a required unit on the current integration candidate.";
      }
      const checks = this.activeVerificationChecks(receipts);
      if (!required.length && !checks.length) return undefined;
      const changed = this.verificationChangedPaths(checks, tip);
      if (!changed) return "The changed paths for the required checks could not be established.";
      const applicable = checks.filter((check) => operationVerificationApplies(check, changed));
      const materialInputsSha256 = checks.length ? verificationMaterialDigest(this.plan.integrationWorktree, applicable) : undefined;
      const hasProof = receipts.some((receipt) => {
        const proof = receipt.verificationBinding;
        return receipt.integratedCommit === tip && proof?.commit === tip && proof.worktree === this.plan.integrationWorktree
          && (materialInputsSha256 === undefined || proof.materialInputsSha256 === materialInputsSha256)
          && required.every((command) =>
            receipt.mergedChecks?.some((check) => check.command === command && check.status === "PASSED" && check.owners.includes("operator"))
            && proof.runs.some((run) => run.command === command && run.exitCode === 0 && !run.outputTruncated))
          && checks.every((check) => proof.typedChecks?.some((result) =>
            result.id === check.id && result.definitionSha256 === operationVerificationDefinitionDigest(check)
            && (!operationVerificationApplies(check, changed) ? result.status === "SKIPPED"
              : check.requirement === "advisory" ? result.status !== "SKIPPED"
                : result.status === "WAIVED" ? result.waiverId === matchingVerificationWaiver(this.state.verificationWaivers, result, proof)?.id && Boolean(result.waiverId)
                : result.status === "PASSED" && result.run?.command === check.command
                  && result.run.exitCode === 0 && !result.run.outputTruncated && result.run.timeoutMs <= check.timeoutMs)));
      });
      if (!hasProof) {
        if (materialInputsSha256 && receipts.some((receipt) =>
          receipt.integratedCommit === tip && receipt.verificationBinding?.materialInputsSha256 !== materialInputsSha256)) {
          return "Verification material inputs changed or the previous evidence did not bind them.";
        }
        return "There is no passing verifier evidence for the current integration candidate and required checks.";
      }
      return this.integrationIntegrity(tip, tip).reason;
    } catch {
      return "The integration worktree could not be read to confirm its verification evidence.";
    }
  }

  private activeVerificationChecks(receipts: readonly IntegrationReceipt[], integrating?: string): OperationVerificationCheck[] {
    const units = new Set(receipts.map((receipt) => receipt.unitId));
    if (integrating !== undefined) units.add(integrating);
    return (this.state.verificationChecks ?? []).filter((check) => !check.unitId || units.has(check.unitId));
  }

  private verificationCandidateRef(unitId: string): string {
    return `refs/nexus/verification/${this.plan.key}/${gitSlug(unitId)}`;
  }

  private retainFailedVerification(unitId: string, baseTip: string, unitCommit: string, binding: IntegrationVerificationBinding): string {
    const failed = binding.typedChecks?.at(-1);
    const definition = this.state.verificationChecks?.find((check) => check.id === failed?.id);
    if (!binding.attemptId || !isWaivableCheckFailure(failed) || !definition || definition.requirement === "advisory") return "";
    const ref = this.verificationCandidateRef(unitId);
    let mechanical: string[];
    try { mechanical = this.mechanicalGitConfig(); }
    catch { return "\nCould not retain the failed candidate because hook suppression could not be established."; }
    if (!this.inIntegration([...mechanical, "update-ref", ref, binding.commit]).ok) return "\nCould not retain the failed candidate for operator review.";
    this.state.retainedVerificationCandidates = [
      ...(this.state.retainedVerificationCandidates ?? []).filter((candidate) => candidate.unitId !== unitId),
      {
        attemptId: binding.attemptId, commit: binding.commit, worktree: binding.worktree, baseTip, unitCommit, unitId,
        ...(binding.materialInputsSha256 ? { materialInputsSha256: binding.materialInputsSha256 } : {}),
        checkId: failed.id, definitionSha256: failed.definitionSha256,
      },
    ];
    return `\nRetained candidate ${binding.commit} from attempt ${binding.attemptId} (check '${failed.id}').`;
  }

  /** Reapply only a retained, reviewed merge of the same two commits. A changed parent requires fresh checks. */
  private waivedMergeCandidate(unitId: string, baseTip: string, unitCommit: string): string | undefined {
    const possible = this.state.verificationWaivers?.filter((waiver) =>
      waiver.unitId === unitId && waiver.baseTip === baseTip && waiver.unitCommit === unitCommit && waiver.commit !== baseTip);
    if (!possible?.length) return undefined;
    const ref = this.inIntegration(["rev-parse", "--verify", this.verificationCandidateRef(unitId)]);
    if (!ref.ok) return undefined;
    const candidate = ref.stdout.trim();
    if (!possible.some((waiver) => waiver.commit === candidate)) return undefined;
    const parents = this.inIntegration(["rev-list", "--parents", "-n", "1", candidate, "--"]);
    if (!parents.ok || parents.stdout.trim() !== `${candidate} ${baseTip} ${unitCommit}`) return undefined;
    return candidate;
  }

  private verificationChangedPaths(checks: readonly OperationVerificationCheck[], tip: string): string[] | undefined {
    if (!checks.some((check) => check.requirement === "conditional")) return [];
    const diff = this.inIntegration(["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", this.plan.baseCommit, tip, "--"]);
    return diff.ok ? diff.stdout.split("\0").filter(Boolean) : undefined;
  }

  /**
   * Give the unit a worktree branched from the integration tip. A recorded worktree is reused so a retry or a resume
   * continues on the same files; an operator restart throws the old worktree and branch away first.
   */
  prepareUnit(unit: WorkUnit, options: { restart?: boolean; snapshotOf?: string; snapshotRun?: string; ownerId?: string } = {}): UnitGitPreparation {
    const problem = integrationCheckoutProblem(this.plan);
    if (problem) throw new Error(problem);
    const recorded = this.state.units[unit.id];
    const branch = recorded?.branch ?? `nexus/op-${this.plan.key}/${gitSlug(unit.id)}`;
    const worktree = recorded?.worktree ?? path.join(this.plan.baseDir, "units", gitSlug(unit.id));
    const ownerId = options.ownerId ?? recorded?.ownerId;

    // A snapshot belongs to one failed run of its dependency. When the dependency has failed again since, the old
    // checkout shows a candidate that no longer exists: discard it (it is diagnostic and never integrated).
    const staleSnapshot = Boolean(recorded && options.snapshotOf
      && (recorded.snapshotOf !== options.snapshotOf || recorded.snapshotRun !== options.snapshotRun));
    const restart = Boolean((options.restart || staleSnapshot) && recorded);
    // A restart onto a fresh snapshot builds it first: when it cannot be built the old worktree and branch are still there.
    let snapshot = restart && options.snapshotOf ? this.snapshotCandidate(options.snapshotOf) : undefined;
    let restartBranch = branch;
    if (restart) {
      // Restart is destructive. Validate the current path before removing it: the recorded unit can have been
      // switched to an operator-owned branch or replaced with an unrelated directory since the state was saved.
      if (fs.existsSync(recorded!.worktree)) {
        const stat = fs.lstatSync(recorded!.worktree);
        let linked = false;
        try { linked = isLinkedCheckoutOf(this.plan.repoRoot, recorded!.worktree); } catch { /* unreadable counts as foreign */ }
        const head = linked
          ? gitResult(recorded!.worktree, [...trustedGitArgs(recorded!.worktree), "symbolic-ref", "--quiet", "HEAD"])
          : undefined;
        if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(recorded!.worktree) !== recorded!.worktree || !linked || !head?.ok || head.stdout.trim() !== `refs/heads/${recorded!.branch}`) {
          throw new Error(`unit ${unit.id}'s recorded worktree at ${recorded!.worktree} no longer matches its recorded checkout; restart refused to preserve it`);
        }
      }
      // The worktree may be gone while its registration survives; drop that before deleting the branch, or `branch -D`
      // refuses and the restart silently resumes the old work.
      this.removeWorktree(recorded!.worktree);
      forgetMissingWorktree(this.plan.repoRoot, recorded!.worktree);
      gitResult(this.plan.repoRoot, ["branch", "-D", recorded!.branch]);
    }

    if (fs.existsSync(worktree) && !restart) {
      const existing = this.state.units[unit.id];
      if (!existing) {
        // Also the outcome of an interrupted creation: only the operator can say what is in there, so nothing adopts it.
        throw new Error(`worktree ${worktree} exists but is not recorded for unit ${unit.id}; inspect it, remove it with git worktree remove, then retry`);
      }
      if (!this.isUsableWorktree(worktree)) {
        throw new Error(
          `unit ${unit.id}'s worktree at ${worktree} has a missing or corrupted Git gitdir; restart the unit from the integration tip or restore its Git metadata`,
        );
      }
      // Refused before the executor gets the path: integration would only notice after edits landed on the other branch.
      let linked = false;
      try { linked = isLinkedCheckoutOf(this.plan.repoRoot, worktree); } catch { /* unreadable counts as foreign */ }
      if (!linked) {
        throw new Error(`unit ${unit.id}'s worktree at ${worktree} is not a linked checkout of the operation's repository; inspect it, remove it with git worktree remove, then retry`);
      }
      const head = gitResult(worktree, [...trustedGitArgs(worktree), "symbolic-ref", "--quiet", "HEAD"]);
      if (head.stdout.trim() !== `refs/heads/${existing.branch}`) {
        throw new Error(`unit ${unit.id}'s worktree at ${worktree} is not on its recorded branch ${existing.branch}; check that branch out there again`);
      }
      if (ownerId) this.state.units[unit.id] = { ...existing, ownerId };
      return { workspace: worktree, branch: existing.branch, reused: true };
    }
    if (fs.existsSync(worktree) && restart) gitResult(this.plan.repoRoot, ["worktree", "remove", "--force", worktree]);

    const exists = (name: string) => gitResult(this.plan.repoRoot, ["rev-parse", "--verify", `refs/heads/${name}`]).ok;
    let branchExists = exists(branch);
    if (!recorded && branchExists) {
      // A name alone is not ownership: an unrecorded branch may hold anything, so it is left as it is.
      let next = 2;
      while (exists(`${branch}-${next}`)) next++;
      restartBranch = `${branch}-${next}`;
      branchExists = false;
    } else if (restart && branchExists) {
      // Still checked out elsewhere: a restart must start from the tip, so use a fresh branch rather than resume it.
      restartBranch = `${branch}-${gitSlug(`${unit.id}-${Date.now()}`)}`;
      branchExists = false;
    }
    // A failure_debugger on a failed dependency starts from that dependency's candidate, which was never integrated.
    snapshot ??= !branchExists && options.snapshotOf ? this.snapshotCandidate(options.snapshotOf) : undefined;
    const startPoint = snapshot ?? this.currentTip();
    const add = () => branchExists
      ? gitResult(this.plan.repoRoot, ["worktree", "add", worktree, restartBranch])
      : gitResult(this.plan.repoRoot, ["worktree", "add", "-b", restartBranch, worktree, startPoint]);
    // A worktree directory that disappeared outside Nexus leaves a registration behind; drop it, then add.
    forgetMissingWorktree(this.plan.repoRoot, worktree);
    const added = add();
    if (!added.ok) throw new Error(`cannot create a worktree for ${unit.id}: ${added.stderr.trim() || "git worktree add failed"}`);

    const baseCommit = branchExists
      ? gitResult(this.plan.repoRoot, ["merge-base", this.plan.integrationBranch, restartBranch]).stdout.trim() || this.currentTip()
      : startPoint;
    const snapshotOf = snapshot ? options.snapshotOf : branchExists ? recorded?.snapshotOf : undefined;
    const snapshotRun = snapshot ? options.snapshotRun : branchExists ? recorded?.snapshotRun : undefined;
    // Only now is the old record replaced; a failed add leaves the previous entry intact so a retry can restart.
    this.state.units[unit.id] = {
      branch: restartBranch, worktree, baseCommit,
      ...(snapshotOf ? { snapshotOf } : {}), ...(snapshotRun ? { snapshotRun } : {}),
      ...(ownerId ? { ownerId } : {}),
    };
    return { workspace: worktree, branch: restartBranch, reused: false, ...(staleSnapshot && snapshot ? { snapshotReplaced: true } : {}) };
  }

  /**
   * Commit the unit's working tree, merge its branch into the integration branch, and re-run its verifier on the merged
   * tree before the receipt is recorded. A conflict aborts the merge; a verification failure resets it.
   */
  /**
   * Merges a completed unit's branch into the operation branch. `evidence` is supplied by the runner: the merge
   * order and the candidate/tests the unit was accepted with. Direct callers (tests) may omit it; the receipt then
   * honestly omits the fields rather than inventing them.
   */
  async integrate(
    unit: WorkUnit,
    result: Extract<UnitRunResult, { kind: "completed" }>,
    evidence: IntegrationEvidence = {},
  ): Promise<IntegrateResult> {
    const { signal } = evidence;
    if (signal?.aborted) return { kind: "failed", reason: "integration cancelled before verification" };
    const entry = this.state.units[unit.id];
    if (!entry) return { kind: "failed", reason: `unit ${unit.id} has no worktree recorded` };
    if (this.state.retainedVerificationCandidates) {
      this.state.retainedVerificationCandidates = this.state.retainedVerificationCandidates.filter((candidate) => candidate.unitId !== unit.id);
    }
    if (entry.integratedCommit) {
      return {
        kind: "nothing",
        receipt: {
          unitId: unit.id,
          branch: entry.branch,
          commit: entry.integratedCommit,
          integratedCommit: entry.integratedCommit,
          mergedAt: new Date().toISOString(),
          files: [],
          outcome: result.outcome,
          summary: result.summary,
          verification: "ALREADY_INTEGRATED",
          ...evidenceFields(evidence),
        },
      };
    }
    // Before anything reads or moves the integration HEAD: a switched checkout would receive (and could be reset by) this merge.
    const checkoutProblem = integrationCheckoutProblem(this.plan);
    if (checkoutProblem) return { kind: "failed", reason: `${checkoutProblem}; nothing was merged` };
    const worktreeMissing = !fs.existsSync(entry.worktree);
    const recoveredCommit = worktreeMissing ? this.mergedUnitCommit(entry) : undefined;
    if (worktreeMissing && !recoveredCommit) {
      return { kind: "failed", reason: `unit ${unit.id}'s worktree is missing (${entry.worktree})` };
    }

    // The unit's model owned this worktree: host-side Git runs against its verified Git directory or not at all.
    let unitPin: string[] = [];
    let frozenCommit: string | undefined;
    if (!worktreeMissing) {
      try {
        if (evidence.frozenCandidate) {
          const candidate = this.freezeCandidate(unit.id);
          if (!sameFrozenCandidate(evidence.frozenCandidate, candidate)) {
            return { kind: "failed", reason: `unit ${unit.id}'s candidate changed after its quality evidence was frozen; the review is stale and integration was refused` };
          }
          unitPin = trustedGitArgs(entry.worktree);
          frozenCommit = candidate.candidateRevision;
        } else {
          const candidate = this.commitUnitCandidate(unit.id, unit.title);
          unitPin = candidate.pin;
          frozenCommit = candidate.commit;
        }
      } catch (error: any) {
        return { kind: "failed", reason: `unit ${unit.id}'s worktree cannot be integrated: ${error?.message ?? error}` };
      }
    }
    const commit = recoveredCommit ?? frozenCommit!;
    const noChanges = commit === entry.baseCommit;

    try {
      this.pin = trustedGitArgs(this.plan.integrationWorktree);
    } catch (error: any) {
      return { kind: "failed", reason: `the integration worktree cannot be used: ${error?.message ?? error}` };
    }
    const tip = this.currentTip();
    const earlier = (evidence.integrated ?? this.options.integrations?.() ?? []).filter((receipt) => receipt.unitId !== unit.id);
    const checks = this.integrationChecks(unit, result, earlier);
    const typedChecks = this.activeVerificationChecks(earlier, unit.id);
    const hasChecks = checks.length > 0 || typedChecks.length > 0;
    const tooMany = checks.length + typedChecks.length > MAX_INTEGRATION_CHECKS
      ? `the merged tree would need ${checks.length + typedChecks.length} distinct verifier commands (the limit is ${MAX_INTEGRATION_CHECKS}) and none may be skipped; ` +
        "give the operation one --authoritative-verifier that covers its units"
      : undefined;
    // A branch already contained in the integration tip (crash after the merge) is recorded, not merged twice.
    if (noChanges || this.inIntegration(["merge-base", "--is-ancestor", commit, "HEAD"]).ok) {
      // The merge happened before a crash. The merged tree can no longer be reset safely, so the verifiers are a
      // post-hoc check: a failure is reported for the operator, not silently recorded as verified.
      const inPlace = noChanges ? "" : " (the merge is already in place; inspect and retry or stop)";
      if (tooMany) return { kind: "failed", reason: `${tooMany}${inPlace}` };
      // The tree before the merge is known only while that merge is still the tip.
      const before = !noChanges && this.inIntegration(["rev-parse", "--verify", "HEAD^2"]).stdout.trim() === commit
        ? this.inIntegration(["rev-parse", "--verify", "HEAD^1"]).stdout.trim()
        : undefined;
      const recoveredFiles = noChanges ? [] : this.pathsForIntegratedCandidate(commit);
      if (recoveredFiles === undefined) {
        return { kind: "failed", reason: "the candidate is present in integration history, but its merge boundary cannot be proven; inspect the integration history before resuming" };
      }
      const takeover = before ? this.verificationTakeover(unit, before, tip, earlier) : undefined;
      if (takeover) return { kind: "failed", ...takeover, reason: `${takeover.reason}${inPlace}` };
      if (hasChecks) {
        const clean = this.integrationIntegrity(commit, tip);
        if (!clean.ok) return { kind: "failed", reason: `${clean.reason}${inPlace}` };
      }
      const posthoc = hasChecks ? await this.runChecks(checks, typedChecks, unit.id, commit, tip, signal) : undefined;
      const integrity = posthoc ? this.integrationIntegrity(commit, tip) : undefined;
      if (posthoc && (posthoc.integrityFailure || (integrity && !integrity.ok))) {
        const reason = posthoc.integrityFailure ?? integrity?.reason ?? "integration verification changed the integration history";
        const restoration = this.restoreIntegration(tip);
        return {
          kind: "failed", reason: restoration ? `${reason}; ${restoration}` : reason, checks: posthoc.ran,
          ...(posthoc.binding.typedChecks ? { verificationBinding: posthoc.binding } : {}),
        };
      }
      if (posthoc) this.cleanIntegrationWorktree();
      if (posthoc?.failed || posthoc?.typedFailure) {
        // Do not record this as integrated: a retry must re-check the merged tree (and may add the missing work).
        const retained = posthoc.typedFailure && !signal?.aborted ? this.retainFailedVerification(unit.id, tip, commit, posthoc.binding) : "";
        return {
          kind: "failed", reason: `${posthoc.typedFailure ?? posthoc.failed?.detail}${inPlace}${retained}`, checks: posthoc.ran,
          ...(posthoc.binding.typedChecks ? { verificationBinding: posthoc.binding } : {}),
        };
      }
      this.state.units[unit.id] = { ...entry, integratedCommit: tip };
      return {
        kind: "nothing",
        receipt: {
          unitId: unit.id,
          branch: entry.branch,
          commit,
          integratedCommit: tip,
          mergedAt: new Date().toISOString(),
          files: recoveredFiles,
          outcome: result.outcome,
          summary: result.summary,
          verification: posthoc
            ? (posthoc.binding.typedChecks?.some((check) => check.status === "WAIVED") ? "WAIVED"
              : result.verification?.definitionBound === false ? "PASSED_POSTHOC_UNBOUND" : "PASSED_POSTHOC")
            : noChanges ? "NO_CHANGES" : "ALREADY_MERGED",
          ...(entry.ownerId ? { ownerId: entry.ownerId } : {}),
          ...evidenceFields(evidence),
          ...(posthoc ? {
            mergedChecks: posthoc.ran,
            verificationBinding: posthoc.binding,
          } : {}),
        },
      };
    }

    this.abortStaleMerge();
    if (this.inIntegration(["status", "--porcelain"]).stdout.trim()) {
      return { kind: "failed", reason: "the integration worktree has uncommitted changes; clean it before integrating" };
    }
    if (tooMany) return { kind: "failed", reason: `${tooMany}; nothing was merged` };

    // Build the merge away from the recorded checkout. The checkout is mutable; it must not decide which ref receives
    // the publication or be used as the compare-and-swap target.
    const waived = this.waivedMergeCandidate(unit.id, tip, commit);
    const prepared = waived ? { commit: waived } : this.prepareIntegrationMerge(tip, commit, unit);
    if ("conflict" in prepared) {
      const conflictWith = earlier.filter((receipt) => prepared.conflict.some((file) => receipt.files?.includes(file))).map((receipt) => receipt.unitId);
      return { kind: "conflict", files: prepared.conflict, tip, ...(conflictWith.length ? { conflictWith } : {}) };
    }
    if ("error" in prepared) return { kind: "failed", reason: prepared.error };
    const mergedTip = prepared.commit;
    const publishProblem = this.publishIntegrationCommit(tip, mergedTip);
    if (publishProblem) return { kind: "failed", reason: publishProblem };

    const advanceProblem = this.integrationAdvanceProblem(tip);
    if (advanceProblem) return { kind: "failed", reason: advanceProblem };
    const takeover = this.verificationTakeover(unit, tip, mergedTip, earlier);
    if (takeover) {
      // Before any check runs: a check would be judging its own rewritten tests.
      const restoration = this.restoreIntegration(tip);
      return { kind: "failed", ...takeover, reason: restoration ? `${takeover.reason}; ${restoration}` : takeover.reason };
    }
    const verification = hasChecks ? await this.runChecks(checks, typedChecks, unit.id, commit, mergedTip, signal) : undefined;
    const integrity = verification ? this.integrationIntegrity(commit, mergedTip) : undefined;
    if (verification && (verification.failed || verification.typedFailure || verification.integrityFailure || (integrity && !integrity.ok))) {
      // The merge is mechanically clean but the merged tree does not pass a verifier: undo it.
      const restoration = this.restoreIntegration(tip);
      const undone = !restoration && integrity?.ok && verification.failed && !signal?.aborted ? await this.attribute(unit, verification.failed, tip, commit, earlier, signal) : undefined;
      const reason = undone?.reason ?? verification.integrityFailure ?? integrity?.reason ?? verification.typedFailure ?? verification.failed?.detail ?? "integration verification failed";
      const retained = !restoration && integrity?.ok && verification.typedFailure && !signal?.aborted
        ? this.retainFailedVerification(unit.id, tip, commit, verification.binding) : "";
      return {
        kind: "failed",
        reason: restoration ? `${reason}; ${restoration}` : reason + retained,
        checks: verification.ran,
        ...(verification.binding.typedChecks ? { verificationBinding: verification.binding } : {}),
        ...(undone?.conflictWith ? { conflictWith: undone.conflictWith } : {}),
      };
    }
    if (verification) this.cleanIntegrationWorktree();

    const integratedCommit = this.currentTip();
    const changed = gitResult(this.plan.repoRoot, ["diff", "--no-renames", "--name-only", "-z", tip, integratedCommit]);
    if (!changed.ok) return { kind: "failed", reason: `integration succeeded but changed paths could not be recorded: ${changed.stderr.trim() || "Git path query failed"}` };
    const files = nulPaths(changed.stdout);
    const receipt: IntegrationReceipt = {
      unitId: unit.id,
      branch: entry.branch,
      commit,
      integratedCommit,
      mergedAt: new Date().toISOString(),
      files,
      outcome: result.outcome,
      summary: result.summary,
      verification: verification
        ? (verification.binding.typedChecks?.some((check) => check.status === "WAIVED") ? "WAIVED"
          : result.verification?.definitionBound === false ? "PASSED_UNBOUND" : "PASSED")
        : "NOT_RUN",
      ...(entry.ownerId ? { ownerId: entry.ownerId } : {}),
      ...evidenceFields(evidence),
      ...(verification ? {
        mergedChecks: verification.ran,
        verificationBinding: verification.binding,
      } : {}),
    };
    this.state.units[unit.id] = { ...entry, integratedCommit };
    return { kind: "integrated", receipt };
  }

  /** Prepare an exact two-parent merge commit in a detached scratch checkout, leaving the operation checkout untouched. */
  private prepareIntegrationMerge(
    before: string,
    candidate: string,
    unit: WorkUnit,
  ): { commit: string } | { conflict: string[] } | { error: string } {
    const scratch = path.join(this.plan.baseDir, `.merge-${randomUUID()}`);
    const repoPin = trustedGitArgs(this.plan.repoRoot);
    let mechanical: string[];
    try { mechanical = this.mechanicalGitConfig(); }
    catch (error) { return { error: `could not establish hook-free Git configuration: ${error instanceof Error ? error.message : String(error)}` }; }
    const added = gitResult(this.plan.repoRoot, [...repoPin, ...mechanical, "worktree", "add", "--detach", scratch, before]);
    if (!added.ok) {
      const cleaned = gitResult(this.plan.repoRoot, [...repoPin, ...mechanical, "worktree", "remove", "--force", scratch]);
      // A failed add can precede registration; never prune unrelated, temporarily missing checkouts here.
      void cleaned;
      return { error: `could not prepare an isolated merge checkout: ${added.stderr.trim() || "git worktree add failed"}` };
    }
    let result: { commit: string } | { conflict: string[] } | { error: string };
    try {
      const scratchPin = trustedGitArgs(scratch);
      const merged = gitResult(scratch, [...scratchPin, ...mechanical, "--no-replace-objects", "merge", "--no-ff", "--no-verify", "-m", `nexus: integrate ${unit.id} — ${unit.title}`, candidate]);
      if (!merged.ok) {
        const unmerged = gitResult(scratch, [...scratchPin, "--no-replace-objects", "diff", "--name-only", "--diff-filter=U", "-z"]);
        const conflicted = unmerged.ok ? nulPaths(unmerged.stdout) : [];
        if (conflicted.length) {
          const aborted = gitResult(scratch, [...scratchPin, ...mechanical, "--no-replace-objects", "merge", "--abort"]);
          result = aborted.ok
            ? { conflict: conflicted }
            : { error: `merge conflicts were found but the scratch merge could not be aborted: ${aborted.stderr.trim()}` };
        } else {
          result = { error: `Git merge failed without unmerged index entries. Resolve the infrastructure or lock error, then resume. ${merged.stderr.trim()}`.trim() };
        }
      } else {
        const commit = gitResult(scratch, [...scratchPin, "--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}"]);
        const parents = commit.ok ? gitResult(scratch, [...scratchPin, "--no-replace-objects", "rev-list", "--parents", "-n", "1", commit.stdout.trim()]) : undefined;
        if (!commit?.ok || !parents?.ok || parents.stdout.trim() !== `${commit.stdout.trim()} ${before} ${candidate}`) {
          result = { error: "the isolated merge did not produce the expected two-parent commit" };
        } else result = { commit: commit.stdout.trim() };
      }
    } catch (error) {
      result = { error: `the isolated merge could not be inspected: ${error instanceof Error ? error.message : String(error)}` };
    }
    const removed = gitResult(this.plan.repoRoot, [...repoPin, ...mechanical, "worktree", "remove", "--force", scratch]);
    if (!removed.ok) return { error: `could not remove the isolated merge checkout: ${removed.stderr.trim() || "git worktree remove failed"}` };
    return result;
  }

  /** Publish only to the recorded integration ref, with the observed tip as the atomic expected-old value. */
  private publishIntegrationCommit(before: string, next: string): string | undefined {
    let release: (() => void) | undefined;
    try { release = acquireHeadLock(this.plan.integrationWorktree); }
    catch { return "the integration checkout is being changed by another Git operation; nothing was published"; }
    try { return this.publishIntegrationCommitWithCheckoutLock(before, next); }
    finally { release(); }
  }

  private publishIntegrationCommitWithCheckoutLock(before: string, next: string): string | undefined {
    const checkoutProblem = integrationCheckoutProblem(this.plan);
    if (checkoutProblem) return `${checkoutProblem}; nothing was published`;
    const head = this.inIntegration(["rev-parse", "--verify", "HEAD^{commit}"]);
    if (!head.ok || head.stdout.trim() !== before) return "the integration checkout moved before publication; nothing was published";
    const initialStatus = this.inIntegration(["status", "--porcelain", "--untracked-files=all"]);
    if (!initialStatus.ok || initialStatus.stdout.trim()) return "the integration checkout changed before publication; nothing was published";
    const ref = `refs/heads/${this.plan.integrationBranch}`;
    if (this.currentTip() !== before) return "the integration ref moved before publication; nothing was published";
    let mechanical: string[];
    try { mechanical = this.mechanicalGitConfig(); }
    catch (error) { return `could not establish hook-free Git configuration: ${error instanceof Error ? error.message : String(error)}`; }
    const repoPin = trustedGitArgs(this.plan.repoRoot);
    try { writePublicationJournal(this.plan, { version: 1, branch: this.plan.integrationBranch, before, next }); }
    catch (error) { return `the integration publication could not be journaled: ${error instanceof Error ? error.message : String(error)}`; }
    const updated = gitResult(this.plan.repoRoot, [...repoPin, ...mechanical, "update-ref", ref, next, before]);
    if (!updated.ok) {
      if (this.currentTip() === before) clearPublicationJournal(this.plan);
      return `the integration ref could not be advanced atomically: ${updated.stderr.trim() || "expected-old-tip update failed"}`;
    }

    // A checkout can be changed while update-ref runs. In that case, roll back only if this exact publication is still
    // the ref tip; never reset or clean the now-foreign worktree.
    const changedCheckout = integrationCheckoutProblem(this.plan);
    if (changedCheckout) {
      const rolledBack = gitResult(this.plan.repoRoot, [...repoPin, ...mechanical, "update-ref", ref, before, next]);
      return rolledBack.ok
        ? `${changedCheckout}; the atomic publication was rolled back and no receipt was recorded`
        : `${changedCheckout}; the published integration ref could not be rolled back safely`;
    }
    const headAfterPublish = this.inIntegration(["rev-parse", "--verify", "HEAD^{commit}"]);
    if (!headAfterPublish.ok || headAfterPublish.stdout.trim() !== next) {
      const rolledBack = gitResult(this.plan.repoRoot, [...repoPin, ...mechanical, "update-ref", ref, before, next]);
      return rolledBack.ok
        ? "the integration checkout moved during publication; the ref was rolled back and no receipt was recorded"
        : "the integration checkout moved during publication and the ref could not be rolled back safely";
    }
    const synchronized = this.inIntegration(["read-tree", "-m", "-u", before, next]);
    if (!synchronized.ok) {
      const rolledBack = gitResult(this.plan.repoRoot, [...repoPin, ...mechanical, "update-ref", ref, before, next]);
      if (rolledBack.ok) clearPublicationJournal(this.plan);
      return rolledBack.ok
        ? `the integration worktree could not be synchronized without overwriting local changes; publication was rolled back: ${synchronized.stderr.trim()}`
        : `the integration worktree could not be synchronized and the ref could not be rolled back safely: ${synchronized.stderr.trim()}`;
    }
    const finalStatus = this.inIntegration(["status", "--porcelain", "--untracked-files=all"]);
    if (!finalStatus.ok || finalStatus.stdout.trim()) {
      const restored = this.inIntegration(["read-tree", "-m", "-u", next, before]);
      const rolledBack = restored.ok && gitResult(this.plan.repoRoot, [...repoPin, ...mechanical, "update-ref", ref, before, next]).ok;
      if (rolledBack) clearPublicationJournal(this.plan);
      return "the integration checkout acquired local changes during publication; the merge was refused and those changes were preserved";
    }
    clearPublicationJournal(this.plan);
    return undefined;
  }

  /**
   * A commit of `unitId`'s worktree as it stands on top of its HEAD: everything in that unit's index (including files
   * force-added past .gitignore), their worktree edits and deletions, and untracked non-ignored files. Built in a
   * private copy of the unit's index so that unit's index, branch and files are untouched. Throws when it cannot be built:
   * a debugger must not silently fall back to a tree without the failure it is meant to reproduce.
   */
  private snapshotCandidate(unitId: string, purpose = "failure debugging"): string {
    const entry = this.state.units[unitId];
    if (!entry || !fs.existsSync(entry.worktree)) throw new Error(`unit ${unitId}'s worktree is not available to snapshot`);
    // Host-side git runs only where the checkout is trusted: the unit's model owns this worktree and may have replaced
    // its `.git` pointer or planted a repository in it. Refused (throws) before anything is read or copied.
    const pin = trustedGitArgs(entry.worktree);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-candidate-snapshot-"));
    // Pinned like the candidate diff: nothing the (model-written) worktree configures may run here. No inherited GIT_*,
    // no fsmonitor or hooks, and attributes from a stripped copy of the worktree's own .gitattributes (filter and diff
    // drivers removed, text/eol kept), so no clean filter runs; a driver assigned through $GIT_DIR/info/attributes
    // refuses the snapshot instead of being run.
    let attrs: ReturnType<typeof attributesTree>;
    // `raw` keeps the output verbatim (NUL-separated listings: a path may start or end with whitespace); scalar results
    // are trimmed.
    const run = (args: string[], options: { input?: string; ownIndex?: boolean; raw?: boolean } = {}) => {
      const out = execFileSync("git", [...pin, ...GIT_SAFE, ...args], {
        cwd: entry.worktree, encoding: "utf8", stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS,
        env: safeGitEnv(options.ownIndex ? undefined : path.join(scratch, "index"), attrs), maxBuffer: 256 * 1024 * 1024,
        ...(options.input === undefined ? {} : { input: options.input }),
      });
      return options.raw ? out : out.trim();
    };
    try {
      // Only a repository state the predicate covers is snapshotted (no sparse checkout, assume-unchanged or skip-worktree
      // flags, gitlinks, unresolved merge, unreliable modes); anything else is refused with its reason, never guessed at.
      const support = snapshotSupport((args) => run(args, { ownIndex: true, raw: true }), entry.worktree);
      if ("unsupported" in support) throw new Error(`the failing candidate cannot be snapshotted: ${support.unsupported}; fix that state in the unit's worktree and retry, or stop`);
      const ownIndex = run(["rev-parse", "--path-format=absolute", "--git-path", "index"], { ownIndex: true, raw: true }).replace(/\n$/, "");
      try {
        fs.copyFileSync(ownIndex, path.join(scratch, "index"));
      } catch (err: any) {
        // Only a repository without an index yet (nothing staged) starts from HEAD; any other failure would silently drop the unit's staged state.
        if (err?.code !== "ENOENT") throw err;
        run(["read-tree", "HEAD"]);
      }
      const listed = run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { raw: true }).split("\0").filter(Boolean);
      // A directory entry (trailing slash) is an untracked nested git repository, which `git add` refuses or embeds: skipped, as in the candidate diff.
      const nested = listed.filter((p) => p.endsWith("/"));
      const files = listed.filter((p) => !p.endsWith("/"));
      // The worktree's own .gitattributes without filter and diff assignments, as for the candidate diff, so text/eol
      // normalization applies to the snapshot exactly as it would to the tester's own commit.
      attrs = attributesTree(entry.worktree, scratch, files, pin);
      const refusal = driverRefusal((args, input) => run(args, { input, raw: true }), files);
      if (refusal) throw new Error(refusal);
      // Re-hash existing tracked files instead of trusting cached stat data: copying the index after an edit makes it
      // newer than the worktree file, so Git can treat a same-size rewrite as clean. Missing paths are left for the
      // ordinary add below, which records deletions without --renormalize trying to stat them.
      const tracked = run(["ls-files", "-z", "--cached"], { raw: true }).split("\0").filter(Boolean);
      const presentTracked = tracked.filter((file) => {
        try { return !fs.lstatSync(path.join(entry.worktree, file)).isDirectory(); }
        catch (error: any) { if (error?.code === "ENOENT") return false; throw error; }
      });
      if (presentTracked.length) {
        const pathspecs = presentTracked.map((file) => `:(literal)${file}`).join("\0") + "\0";
        run(["add", "--renormalize", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: pathspecs });
      }
      run(["add", "-A", "--", ".", ...nested.map((p) => `:(exclude,literal)${p.slice(0, -1)}`)]);
      const tree = run(["write-tree"]);
      const commit = run([...this.mechanicalGitConfig(), "commit-tree", tree, "-p", "HEAD", "-m", `nexus: snapshot of ${unitId}'s candidate for ${purpose}`]);
      // Git reuses an object it finds in the private attribute store (an alternate) instead of writing its own copy, so
      // the snapshot would depend on a store removed below: pack everything the commit adds (alternate objects included)
      // into the repository first.
      if (attrs) {
        const objects = run(["rev-parse", "--path-format=absolute", "--git-path", "objects"], { ownIndex: true });
        run(["pack-objects", "--revs", "--quiet", path.join(objects, "pack", "pack")], { input: `${commit}\n^HEAD\n`, ownIndex: true });
      }
      return commit;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Whether the unit's branch is a diagnostic snapshot of another unit's unverified candidate (never integrated). */
  isSnapshotUnit(unitId: string): boolean {
    return this.state.units[unitId]?.snapshotOf !== undefined;
  }

  /** Remove a completed unit's clean worktree (its branch and receipt stay). */
  disposeUnit(unitId: string): void {
    const entry = this.state.units[unitId];
    if (entry) this.removeWorktree(entry.worktree, true);
  }

  /**
   * Unit worktrees that were deliberately kept instead of removed, with the reason. The operator is told about them:
   * a retained worktree holds uncommitted or ignored work, so silently keeping it would hide work and silently
   * removing it would destroy it.
   */
  preservedWorktrees(unitIds?: string[]): Array<{ unitId: string; worktree: string; reason: "dirty" | "ignored" }> {
    const out: Array<{ unitId: string; worktree: string; reason: "dirty" | "ignored" }> = [];
    for (const [unitId, entry] of Object.entries(this.state.units)) {
      if (unitIds && !unitIds.includes(unitId)) continue;
      if (!fs.existsSync(entry.worktree)) continue;
      const status = gitResult(entry.worktree, ["status", "--porcelain", "--ignored"]);
      if (!status.ok) out.push({ unitId, worktree: entry.worktree, reason: "dirty" });
      else if (status.stdout.trim()) {
        const tracked = gitResult(entry.worktree, ["status", "--porcelain"]);
        out.push({ unitId, worktree: entry.worktree, reason: tracked.stdout.trim() ? "dirty" : "ignored" });
      }
    }
    return out;
  }

  /** True only when the unit worktree directory and its own `.git` entry exist AND resolve as a valid Git worktree. */
  private isUsableWorktree(worktree: string): boolean {
    if (!fs.existsSync(worktree) || !fs.existsSync(path.join(worktree, ".git"))) return false;
    const probe = gitResult(worktree, ["rev-parse", "--is-inside-work-tree"]);
    return probe.ok && probe.stdout.trim() === "true";
  }

  /** A missing or gitdir-corrupted worktree is recoverable only when its retained branch is already merged. */
  canRecoverMissingWorktree(unitId: string): boolean {
    const entry = this.state.units[unitId];
    return Boolean(
      entry && entry.integratedCommit === undefined && !this.isUsableWorktree(entry.worktree) && this.mergedUnitCommit(entry),
    );
  }

  /** Integrity check at runner start: an unmerged missing or gitdir-corrupted worktree fails closed instead of rerunning blind. */
  missingWorktrees(): Array<{ unitId: string; worktree: string }> {
    return Object.entries(this.state.units)
      .filter(([, entry]) =>
        entry.integratedCommit === undefined && !this.isUsableWorktree(entry.worktree) && !this.mergedUnitCommit(entry))
      .map(([unitId, entry]) => ({ unitId, worktree: entry.worktree }));
  }

  /** Drop clean remaining unit worktrees; branches, dirty files and the integration worktree stay. */
  disposeAllUnits(preserveUnitIds: readonly string[] = []): void {
    const preserve = new Set(preserveUnitIds);
    for (const [unitId, entry] of Object.entries(this.state.units)) {
      if (!preserve.has(unitId)) this.removeWorktree(entry.worktree, true);
    }
  }

  unitState(unitId: string): OperationGitUnit | undefined {
    return this.state.units[unitId];
  }

  /** Fixed author, no signing and no hooks (pre or post): integration must not depend on the operator's Git config. */
  private mechanicalGitConfig(): string[] {
    const base = ["-c", "user.name=Nexus", "-c", "user.email=nexus@localhost", "-c", "commit.gpgsign=false"];
    try {
      fs.mkdirSync(this.hooksDir, { recursive: true });
      return [...base, "-c", `core.hooksPath=${this.hooksDir}`];
    } catch (error) {
      throw new Error(`could not create the hook-suppression directory: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  private abortStaleMerge(): void {
    try {
      const gitDirPath = git(this.plan.integrationWorktree, [...this.pin, "rev-parse", "--git-dir"]);
      const gitDir = path.isAbsolute(gitDirPath) ? gitDirPath : path.resolve(this.plan.integrationWorktree, gitDirPath);
      if (fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
        this.inIntegration(["merge", "--abort"]);
      }
    } catch {
      // No readable git dir: the merge command below reports the real problem.
    }
  }

  /** Remove what a verifier may have written on top of the merge; the merge commit itself is untouched. */
  private cleanIntegrationWorktree(): void {
    this.inIntegration(["reset", "--hard", "HEAD"]);
    this.inIntegration(["clean", "-fd"]);
  }

  private integrationIntegrity(commit: string, expectedTip: string): { ok: boolean; reason?: string } {
    const branch = this.inIntegration(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!branch.ok || branch.stdout.trim() !== this.plan.integrationBranch) {
      return { ok: false, reason: "integration verification moved the worktree off the integration branch" };
    }
    const head = this.inIntegration(["rev-parse", "HEAD"]);
    if (!head.ok || head.stdout.trim() !== expectedTip) {
      return { ok: false, reason: "integration verification changed the integration tip; it was rewritten or rewound" };
    }
    if (!this.inIntegration(["merge-base", "--is-ancestor", commit, "HEAD"]).ok) {
      return { ok: false, reason: "integration branch no longer contains the unit commit; it was rewritten or rewound" };
    }
    // A verifier must observe the exact tree that will be accepted. A passing command that leaves tracked, staged, or
    // untracked changes behind must not be followed by cleanup and a receipt for the different committed tree.
    const status = this.inIntegration(["status", "--porcelain", "--untracked-files=all"]);
    if (!status.ok) {
      return { ok: false, reason: "could not verify the integration worktree after verification" };
    }
    if (status.stdout.trim()) {
      return { ok: false, reason: "integration verification changed the integration worktree" };
    }
    return { ok: true };
  }

  /** After a merge Git called successful: the integration branch itself, not another ref or the index, must hold the new tip. */
  private integrationAdvanceProblem(before: string): string | undefined {
    const problem = integrationCheckoutProblem(this.plan);
    if (problem) return `${problem}; the merge did not land on the integration branch`;
    const branch = gitResult(this.plan.repoRoot, ["rev-parse", "--verify", `refs/heads/${this.plan.integrationBranch}^{commit}`]).stdout.trim();
    if (!branch || branch === before || branch !== this.currentTip()) {
      return "the integration branch did not advance to the merge (a squash or other inherited merge setting, or a concurrent change); inspect the integration worktree";
    }
    return undefined;
  }

  private restoreIntegration(commit: string): string | undefined {
    const restored = this.inIntegration([
      "checkout", "--force", "-B", this.plan.integrationBranch, commit,
    ]);
    if (!restored.ok) return `could not restore the integration branch: ${restored.stderr.trim() || "git checkout failed"}`;
    const cleaned = this.inIntegration(["clean", "-fd"]);
    if (!cleaned.ok) return `could not clean the restored integration worktree: ${cleaned.stderr.trim() || "git clean failed"}`;
    return undefined;
  }

  private mergedUnitCommit(entry: OperationGitUnit): string | undefined {
    const resolved = gitResult(this.plan.repoRoot, ["rev-parse", "--verify", `refs/heads/${entry.branch}^{commit}`]);
    const commit = resolved.stdout.trim();
    if (!resolved.ok || !commit || commit === entry.baseCommit) return undefined;
    return this.inIntegration(["merge-base", "--is-ancestor", commit, "HEAD"]).ok
      ? commit
      : undefined;
  }

  private removeWorktree(worktree: string, preserveIfNotClean = false): void {
    if (!fs.existsSync(worktree)) return;
    if (preserveIfNotClean) {
      const status = gitResult(worktree, ["status", "--porcelain", "--ignored"]);
      if (!status.ok || status.stdout.trim()) return;
    }
    gitResult(this.plan.repoRoot, ["worktree", "remove", "--force", worktree]);
  }

  /**
   * The verifiers the merged tree must pass, de-duplicated by exact command with their owners merged: the operator's
   * pinned ones, the integrating unit's own (its evidence already proved it executed tests), then every earlier
   * receipt's in merge order.
   */
  private integrationChecks(
    unit: WorkUnit,
    result: Extract<UnitRunResult, { kind: "completed" }>,
    earlier: readonly IntegrationReceipt[],
  ): Array<{ command: string; owners: string[] }> {
    const checks = new Map<string, string[]>();
    const add = (command: string | undefined, owner: string) => {
      if (!command) return;
      const owners = checks.get(command) ?? [];
      if (!owners.includes(owner)) owners.push(owner);
      checks.set(command, owners);
    };
    for (const command of this.state.integrationVerifiers ?? []) add(command, "operator");
    if (result.verification?.status === "PASSED" && result.verification.hasExecutedTests) add(result.verification.command, unit.id);
    for (const receipt of [...earlier].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))) {
      if (receipt.tests?.status === "PASSED" && receipt.tests.hasExecutedTests) add(receipt.tests.command, receipt.unitId);
    }
    return [...checks].map(([command, owners]) => ({ command, owners }));
  }

  /** Run the checks in order on the tree the integration worktree holds; stop at the first that does not pass. */
  private async runChecks(
    checks: ReadonlyArray<{ command: string; owners: string[] }>,
    definitions: readonly OperationVerificationCheck[],
    unitId: string,
    commit: string,
    expectedTip: string,
    signal?: AbortSignal,
  ): Promise<{
    ran: MergedCheck[];
    binding: IntegrationVerificationBinding;
    failed?: { check: MergedCheck; detail: string };
    typedFailure?: string;
    integrityFailure?: string;
  }> {
    const ran: MergedCheck[] = [];
    const binding: IntegrationVerificationBinding = { commit: expectedTip, worktree: this.plan.integrationWorktree, runs: [] };
    const changed = this.verificationChangedPaths(definitions, expectedTip);
    if (!changed) return { ran, binding, typedFailure: "could not establish the changed paths for conditional verification" };
    const applicable = definitions.filter((check) => operationVerificationApplies(check, changed));
    const currentMaterial = () => verificationMaterialDigest(binding.worktree, applicable);
    if (definitions.length) {
      try {
        binding.materialInputsSha256 = currentMaterial();
      } catch (error) {
        return { ran, binding, typedFailure: `could not bind verification material inputs: ${formatDiagnosticForOutput(error)}` };
      }
    }
    const materialProblem = (): string | undefined => {
      if (!binding.materialInputsSha256) return undefined;
      try {
        return currentMaterial() === binding.materialInputsSha256 ? undefined : "verification changed a bound material input";
      } catch (error) {
        return `could not recheck verification material inputs: ${formatDiagnosticForOutput(error)}`;
      }
    };
    for (const { command, owners } of checks) {
      const outcome = await this.verifyMerged(command, undefined, signal);
      const check: MergedCheck = {
        command, owners, status: outcome.status,
        ...(outcome.sandbox ? { sandbox: outcome.sandbox } : {}),
        ...(outcome.outputTruncated ? { outputTruncated: true } : {}),
      };
      ran.push(check);
      if (outcome.run) binding.runs.push(outcome.run);
      const changedMaterial = materialProblem();
      if (changedMaterial) return { ran, binding, integrityFailure: changedMaterial };
      if (!outcome.ok) return { ran, binding, failed: { check, detail: outcome.reason ?? "integration verification failed" } };
      const integrity = this.integrationIntegrity(commit, expectedTip);
      if (!integrity.ok) return { ran, binding, integrityFailure: integrity.reason ?? "integration verification changed the integration history" };
    }
    if (!binding.materialInputsSha256) return { ran, binding };
    const typedChecks: TypedCheckOutcome[] = [];
    binding.typedChecks = typedChecks;
    const attemptId = randomUUID();
    const planned = definitions.map((definition) => ({
      id: definition.id,
      definitionSha256: operationVerificationDefinitionDigest(definition),
      applicable: operationVerificationApplies(definition, changed),
    }));
    try {
      this.options.onVerificationStart?.(unitId, {
        attemptId, commit: expectedTip, worktree: binding.worktree, checks: planned, materialInputsSha256: binding.materialInputsSha256,
      });
    } catch {
      return { ran, binding, typedFailure: "could not persist verification intent; no typed check was started" };
    }
    binding.attemptId = attemptId;
    for (const [index, definition] of definitions.entries()) {
      const { id, definitionSha256, applicable } = planned[index];
      const identity = { id, definitionSha256 };
      if (!applicable) {
        typedChecks.push({ ...identity, status: "SKIPPED" });
        continue;
      }
      const waiver = matchingVerificationWaiver(this.state.verificationWaivers, identity, binding);
      if (waiver) {
        typedChecks.push({ ...identity, status: "WAIVED", waiverId: waiver.id });
        continue;
      }
      let outcome: Awaited<ReturnType<OperationGit["verifyMerged"]>>;
      try {
        outcome = await this.verifyMerged(definition.command, definition, signal);
      } catch {
        outcome = { ok: false, status: "ENVIRONMENT", reason: "the verifier process or its output capture could not be completed" };
      }
      const detail = outcome.reason ? formatDiagnosticForOutput(outcome.reason).slice(0, 512) : undefined;
      const changedMaterial = materialProblem();
      const diagnostic = (changedMaterial ?? detail)?.slice(0, 512);
      typedChecks.push({
        ...identity, status: changedMaterial ? "ENVIRONMENT" : outcome.status,
        ...(outcome.run ? { run: outcome.run } : {}), ...(diagnostic ? { detail: diagnostic } : {}),
      });
      if (changedMaterial) return { ran, binding, integrityFailure: changedMaterial };
      const integrity = this.integrationIntegrity(commit, expectedTip);
      if (!integrity.ok) return { ran, binding, integrityFailure: integrity.reason ?? "integration verification changed the integration worktree" };
      if (!outcome.ok && (definition.requirement !== "advisory" || outcome.status === "CANCELLED")) {
        return { ran, binding, typedFailure: `required check '${definition.id}' failed: ${detail ?? outcome.status}` };
      }
    }
    if (signal?.aborted) return { ran, binding, typedFailure: "integration verification was cancelled" };
    const changedMaterial = materialProblem();
    return changedMaterial ? { ran, binding, integrityFailure: changedMaterial } : { ran, binding };
  }

  /** One verifier command in the merged tree or an isolated candidate worktree, using the session's sandbox policy. */
  private async verifyMerged(command: string, definition?: OperationVerificationCheck, signal?: AbortSignal,
    root = this.plan.integrationWorktree, verificationTarget = "merged tree"): Promise<{
    ok: boolean; reason?: string; status: MergedCheck["status"]; sandbox?: "bwrap" | "docker" | "seatbelt"; outputTruncated?: true; run?: MergedCheckRun;
  }> {
    if (signal?.aborted) return { ok: false, status: "CANCELLED", reason: `verification was cancelled on the ${verificationTarget}` };
    const verificationKind = verificationTarget === "merged tree" ? "integration verification" : "candidate verification";
    const deadlineMs = Math.min((this.options.verifyTimeoutSecs ?? verifierTimeoutSecs()) * 1000, definition?.timeoutMs ?? Infinity);
    const directory = verificationWorkingDirectory(root, definition?.cwd ?? ".");
    if (!directory) return { ok: false, status: "ENVIRONMENT", reason: `verification cwd is unavailable or resolves through a symlink in the ${verificationTarget}` };
    // A named commit must refer to its physical object during both integration and the check.
    const verifierEnvironment = { ...buildVerifierEnvironment(), GIT_NO_REPLACE_OBJECTS: "1" };
    const asked = this.options.sandbox === true ? "auto" : this.options.sandbox;
    let line = command;
    let engine: "bwrap" | "docker" | "seatbelt" | undefined;
    let containerName: string | undefined;
    let cleanupSandbox: (() => void) | undefined;
    let seccompFd: number | undefined;
    if (asked && asked !== "none") {
      engine = asked === "auto" || asked === "bwrap" || asked === "docker" || asked === "seatbelt" ? usableSandboxEngine(asked) : undefined;
      const unavailable = (why: string) => ({
        ok: false,
        status: "ENVIRONMENT" as const,
        reason: `${verificationKind} could not run on the ${verificationTarget}: ${command}\n${why}, so the check was not run`,
      });
      if (!engine) return unavailable(`the session's sandbox (${asked}) cannot confine a command on this host`);
      containerName = engine === "docker" ? `nexus-verification-${randomUUID()}` : undefined;
      const sandboxCommand = directory === root ? command : "cd '" + directory.replaceAll("'", "'\\''") + "' && " + command;
      const confined = sandboxedVerifierCommand(
        sandboxCommand, root,
        { engine, network: sandboxNetworkEnabled(), scratch: this.plan.baseDir, readOnlyDirs: [] },
        { containerName, environment: verifierEnvironment },
      );
      if ("unavailable" in confined) return unavailable(`the ${engine} sandbox could not be built (${confined.unavailable})`);
      line = confined.command;
      cleanupSandbox = confined.cleanup;
      seccompFd = confined.seccompFd;
    }
    const startedAt = new Date().toISOString();
    let process: Awaited<ReturnType<typeof runCancellableVerifierShell>>;
    try {
      process = await runCancellableVerifierShell(line, {
        cwd: directory, timeoutMs: deadlineMs, env: verifierEnvironment, signal, dockerContainerName: containerName,
        maxCombinedOutputBytes: 4 * 1024 * 1024,
        ...(seccompFd === undefined ? {} : { seccompFd }),
      });
    } finally {
      cleanupSandbox?.();
    }
    const output = [process.error, process.stdout, process.stderr].filter(Boolean).join("\n");
    const rendered = formatDiagnosticForOutput(output).trim();
    const run: MergedCheckRun = {
      command,
      startedAt,
      completedAt: new Date().toISOString(),
      timeoutMs: deadlineMs,
      exitCode: process.status,
      outputSha256: createHash("sha256").update(output).digest("hex"),
      outputTruncated: Boolean(process.outputTruncated),
      outputPreview: rendered.slice(-MAX_VERIFICATION_OUTPUT_PREVIEW),
      ...(rendered.length > MAX_VERIFICATION_OUTPUT_PREVIEW ? { outputPreviewOmitted: true as const } : {}),
    };
    const capture = { run, ...(engine ? { sandbox: engine } : {}), ...(process.outputTruncated ? { outputTruncated: true as const } : {}) };
    if (process.cancelled || signal?.aborted) {
      return { ok: false, status: "CANCELLED", ...capture, reason: "integration verification was cancelled" };
    }
    if (process.outputTruncated && !process.timedOut) {
      return {
        ok: false,
        status: "ENVIRONMENT",
        ...capture,
        reason: `${verificationKind} could not retain its evidence on the ${verificationTarget} (output truncated): ${command}`,
      };
    }
    if (!process.timedOut && !process.error && process.status === 0) {
      if (isTestRunnerCommand(command) && !hasExecutedTests(output)) {
        return { ok: false, status: "FAILED", ...capture, reason: `test verifier completed successfully but did not establish that any tests executed: ${command}` };
      }
      return { ok: true, status: "PASSED", ...capture };
    }
    const tail = run.outputPreview!.split("\n").slice(-6).join("\n");
    if (!process.timedOut && (process.status === 126 || process.status === 127)) {
      return {
        ok: false,
        status: "ENVIRONMENT",
        ...capture,
        reason: `${verificationKind} could not run on the ${verificationTarget} (exit ${process.status}): ${command}\n${environmentHint()}` + (tail ? `\n${tail}` : ""),
      };
    }
    return {
      ok: false,
      status: process.timedOut ? "TIMED_OUT" : "FAILED",
      ...capture,
      reason:
        `${verificationKind} failed on the ${verificationTarget}: ${command}${process.timedOut ? " (timed out)" : ""}` +
        (tail ? `\n${tail}` : ""),
    };
  }

  /**
   * Whose failure is it? Called with the integration branch back on the pre-merge tip. A check owned only by the
   * integrating unit passed in that unit's worktree, so what broke it is integrated work the unit never saw: those
   * units are named (none: the failure is the unit's own). Any other check held when its owner integrated, so it is
   * run once more on the tree without the merge: passing there, the merge broke it; failing there too, the branch (or
   * its environment) was already broken and the unit is not blamed, though it still cannot be verified and is not
   * integrated.
   */
  private async attribute(
    unit: WorkUnit,
    failed: { check: MergedCheck; detail: string },
    tip: string,
    commit: string,
    earlier: readonly IntegrationReceipt[],
    signal?: AbortSignal,
  ): Promise<{ reason: string; conflictWith?: string[] }> {
    const { check, detail } = failed;
    const others = check.owners.filter((owner) => owner !== unit.id);
    if (check.status === "ENVIRONMENT") return { reason: detail };
    if (others.length === 0) {
      const unseen = earlier
        .filter((receipt) => !/^[0-9a-f]{40,64}$/.test(receipt.integratedCommit)
          || !gitResult(this.plan.repoRoot, ["merge-base", "--is-ancestor", receipt.integratedCommit, commit]).ok)
        .map((receipt) => receipt.unitId);
      if (!unseen.length) return { reason: detail };
      const [head, ...tail] = detail.split("\n");
      return {
        reason: [`${head}; it passed in ${unit.id}'s own worktree, which lacks the integrated work of ${unseen.join(", ")}`, ...tail].join("\n"),
        conflictWith: unseen,
      };
    }
    check.baseline = (await this.verifyMerged(check.command, undefined, signal)).ok ? "PASSED" : "FAILED";
    // Whatever the baseline run wrote or moved is dropped again.
    const restoration = this.restoreIntegration(tip);
    const left = restoration ? `; ${restoration}` : "";
    if (check.baseline === "FAILED") {
      return {
        reason: `the integration branch already fails \`${check.command}\` before ${unit.id} was merged (environment or unstable verifier); not attributed to ${unit.id}${left}`,
      };
    }
    const units = others.filter((owner) => owner !== "operator");
    const tail = detail.split("\n").slice(1).join("\n");
    return {
      reason:
        `merging ${unit.id} breaks the verifier of ${others.map((owner) => (owner === "operator" ? "the operator" : owner)).join(", ")} ` +
        `(\`${check.command}\`) on the merged tree; it passes without ${unit.id}${left}` + (tail ? `\n${tail}` : ""),
      ...(units.length ? { conflictWith: units } : {}),
    };
  }

  /**
   * A merge that changes verification files (tests, test configuration, verifier scripts: the classifier the agent's
   * edit gate uses) which earlier integrated work added or changed is refused: the unit could otherwise weaken another
   * unit's test and then pass that unit's check. Both file lists come from Git objects in the operator's repository,
   * NUL-separated, with nothing the merged tree configures in effect. Undefined when the merge takes nothing over.
   */
  private verificationTakeover(
    unit: WorkUnit,
    tip: string,
    mergedTip: string,
    earlier: readonly IntegrationReceipt[],
  ): { reason: string; conflictWith?: string[] } | undefined {
    let taken: string[];
    try {
      const names = (from: string, to: string) => execFileSync("git", [...GIT_SAFE, "diff", "--name-only", "-z", "--no-renames", from, to], {
        cwd: this.plan.repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS,
        env: safeGitEnv(undefined), maxBuffer: 256 * 1024 * 1024,
      }).split("\0").filter(Boolean);
      const held = new Set(names(this.plan.baseCommit, tip));
      // The operator's checkout decides what counts as a verification file, not a tree a unit wrote.
      this.classifier ??= new SecurityManager(this.plan.repoRoot, { notify: () => {} });
      taken = held.size ? names(tip, mergedTip).filter((rel) => held.has(rel) && this.classifier!.classifyVerificationPath(rel) !== null) : [];
    } catch (error: any) {
      // An unreadable diff must not read as "no verification file changed".
      return { reason: `cannot list the files merging ${unit.id} changes: ${printable(String(error?.message ?? error)).slice(0, 300)}` };
    }
    if (!taken.length) return undefined;
    const conflictWith = earlier.filter((receipt) => taken.some((rel) => receipt.files?.includes(rel))).map((receipt) => receipt.unitId);
    const shown = taken.slice(0, 5).map((rel) => printable(rel)).join(", ") + (taken.length > 5 ? ` and ${taken.length - 5} more` : "");
    return {
      reason: `${unit.id} changes verification files integrated by ${conflictWith.length ? conflictWith.join(", ") : "earlier units"}: ${shown}`,
      ...(conflictWith.length ? { conflictWith } : {}),
    };
  }
}

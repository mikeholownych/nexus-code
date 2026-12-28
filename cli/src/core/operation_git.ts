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

/** Spelled out on every inspection: `status.showUntrackedFiles=no` must not turn a new file into a clean worktree. */
const STATUS_UNTRACKED = ["status", "--porcelain", "--untracked-files=normal"];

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

const OWN_LOCK = /^nexus publish pid (\d+)\n$/;

/** Creates a Git lock file. One left by a Nexus process that no longer runs is taken over; Git's own are never touched. */
function takeGitLock(lock: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, `nexus publish pid ${process.pid}\n`, { flag: "wx" });
      return true;
    } catch {
      try {
        const owner = OWN_LOCK.exec(fs.readFileSync(lock, "utf8"));
        if (!owner) return false;
        process.kill(Number(owner[1]), 0);
        return false;
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
        fs.rmSync(lock, { force: true });
      }
    }
  }
  return false;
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

/** Why the final checks did not pass, with the evidence of what ran when any of it ran. */
export interface FinalCheckFailure {
  reason: string;
  unitId?: string;
  checks?: MergedCheck[];
  binding?: IntegrationVerificationBinding;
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
    const entry = this.unitState(unitId);
    if (!entry || !fs.existsSync(entry.worktree)) throw new Error(`unit ${unitId}'s worktree is not available to freeze`);
    const { pin, commit: candidateRevision } = this.commitUnitCandidate(unitId, `${unitId} candidate`);

    const run = (args: string[]): string => execFileSync("git", [...pin, ...GIT_SAFE, ...args], {
      cwd: entry.worktree,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
      env: safeGitEnv(undefined),
      maxBuffer: 256 * 1024 * 1024,
    }).trim();
    const parents = run(["rev-list", "--parents", "-n", "1", candidateRevision]).split(/\s+/);
    // A resolved merge (#1573) has no one parent to measure from: it is measured from where integration would start.
    const baseRevision = candidateRevision === entry.baseCommit ? candidateRevision
      : parents.length > 2 ? this.integrationBase(unitId, candidateRevision) : parents[1];
    if (!baseRevision) throw new Error(`unit ${unitId}'s candidate has no parent`);
    if (candidateRevision !== entry.baseCommit) run(["merge-base", "--is-ancestor", entry.baseCommit, candidateRevision]);
    // This commit pins the reviewed content identity, but the agent can continue editing its worktree afterwards.
    return this.candidateRange(unitId, pin, baseRevision, candidateRevision);
  }

  /** Everything integrating the frozen commit would bring in; `freezeCandidate` identifies the last snapshot only. */
  reviewCandidate(frozen: FrozenOperationCandidate): FrozenOperationCandidate {
    const entry = this.unitState(frozen.unitId);
    if (!entry) throw new Error(`unit ${frozen.unitId} has no worktree recorded for quality review`);
    // A debugger snapshot starts from another unit's unintegrated candidate and is never integrated.
    const base = entry.snapshotOf ? entry.baseCommit : this.integrationBase(frozen.unitId, frozen.candidateRevision);
    if (base === frozen.baseRevision) return frozen;
    return this.candidateRange(frozen.unitId, trustedGitArgs(entry.worktree), base, frozen.candidateRevision);
  }

  /**
   * The starting point of the three-way merge that integrates `candidate`: its merge base with the integration branch
   * as it stood without it, so the answer is the same before and after integration.
   */
  private integrationBase(unitId: string, candidate: string): string {
    const run = (args: string[]) => gitResult(this.plan.repoRoot, ["--no-replace-objects", ...args]);
    const history = run(["rev-list", "--first-parent", `refs/heads/${this.plan.integrationBranch}`, "--"]);
    const tips = history.stdout.split("\n").filter(Boolean);
    if (!history.ok) throw new Error(`the integration branch ${this.plan.integrationBranch} cannot be read; restore it, then retry`);
    if (tips.includes(candidate)) return candidate;
    const before = tips.find((tip) => !run(["merge-base", "--is-ancestor", candidate, tip]).ok);
    const bases = before ? run(["merge-base", "--all", before, candidate]).stdout.split("\n").filter(Boolean) : [];
    if (bases.length !== 1) {
      throw new Error(`unit ${unitId}'s branch and ${this.plan.integrationBranch} have ${bases.length ? "more than one" : "no"} common starting point, so what integrating it changes cannot be shown; stop the operation and rerun the unit from the current integration tip`);
    }
    return bases[0]!;
  }

  private candidateRange(unitId: string, pin: string[], baseRevision: string, candidateRevision: string): FrozenOperationCandidate {
    const cwd = this.unitState(unitId)!.worktree;
    const run = (args: string[]): Buffer => execFileSync("git", [...pin, ...GIT_SAFE, ...args], {
      cwd, encoding: "buffer", stdio: ["ignore", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS,
      env: safeGitEnv(undefined), maxBuffer: 256 * 1024 * 1024,
    });
    const tree = (revision: string) => run(["rev-parse", "--verify", `${revision}^{tree}`]).toString("utf8").trim();
    const paths = run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", baseRevision, candidateRevision]);
    const patch = run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", baseRevision, candidateRevision]);
    return {
      unitId,
      baseRevision,
      candidateRevision,
      baseTree: tree(baseRevision),
      candidateTree: tree(candidateRevision),
      changedPaths: nulPaths(paths.toString("utf8")),
      patchSha256: createHash("sha256").update(patch).digest("hex"),
    };
  }

  /**
   * Compare a previously verified filesystem manifest with the immutable tree that was actually frozen. This reads
   * Git objects, not the now-mutable unit worktree, so a writer racing the snapshot cannot make a stale receipt appear
   * bound to the new commit.
   */
  candidateMatchesFrozenTree(candidate: FrozenOperationCandidate, expected: CandidateIdentity): boolean {
    const entry = this.unitState(candidate.unitId);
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
      const trackedBefore = this.candidateWorktreeStatus(root);
      if (!trackedBefore.ok || trackedBefore.stdout) throw new Error("candidate worktree has tracked changes before verification");
      const materialBefore = verificationMaterialDigest(root, [definition]);
      const verified = await this.verifyMerged(definition.command, definition, signal, root, "frozen candidate");
      const materialAfter = verificationMaterialDigest(root, [definition]);
      if (materialAfter !== materialBefore) throw new Error("verification changed a bound material input");
      const trackedAfter = this.candidateWorktreeStatus(root);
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

  /**
   * Tracked changes in a check worktree. The check that ran there is the candidate's own code: it may have pointed `.git`
   * at a repository whose settings name a program, so the checkout is verified again (throws) each time, never remembered.
   */
  private candidateWorktreeStatus(worktree: string): ReturnType<typeof gitResult> {
    return gitResult(worktree, [...trustedGitArgs(worktree), ...GIT_SAFE, "status", "--porcelain", "--untracked-files=no"]);
  }

  /** Return the complete, secret-filtered patch for the exact frozen candidate; oversized input fails closed. */
  qualityReviewDiff(unitId: string, expected: FrozenOperationCandidate): {
    baseRevision: string; candidateRevision: string; patchSha256: string; changedPaths: string[];
    text: string; omitted: number; omittedNew: number; omittedNested: number;
  } {
    const actual = this.freezeCandidate(unitId);
    // Either the snapshot or the whole unit delta may be reviewed; the diff returned is the one that was named.
    const reviewed = [actual, this.reviewCandidate(actual)].find((candidate) => sameFrozenCandidate(expected, candidate));
    if (!reviewed) {
      throw new Error(`unit ${unitId}'s candidate changed after its quality evidence was frozen`);
    }
    const entry = this.unitState(unitId);
    if (!entry) throw new Error(`unit ${unitId} has no worktree recorded for quality review`);
    const pin = trustedGitArgs(entry.worktree);
    const patch = execFileSync("git", [...pin, ...GIT_SAFE, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", reviewed.baseRevision, reviewed.candidateRevision], {
      cwd: entry.worktree,
      encoding: "buffer",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
      env: safeGitEnv(undefined),
      maxBuffer: 2 * 1024 * 1024,
    });
    if (createHash("sha256").update(patch).digest("hex") !== reviewed.patchSha256) {
      throw new Error(`unit ${unitId}'s candidate patch no longer matches its frozen digest`);
    }
    if (patch.length > 256 * 1024) throw new Error(`unit ${unitId}'s complete candidate diff exceeds the 256 KiB reviewer context bound`);
    const rawText = patch.toString("utf8");
    if (!Buffer.from(rawText, "utf8").equals(patch)) throw new Error(`unit ${unitId}'s candidate diff is not valid UTF-8 text`);
    const text = redactForPersistence(rawText);
    if (typeof text !== "string" || !text.trim()) throw new Error(`unit ${unitId}'s candidate diff is empty or could not be safely filtered`);
    return {
      baseRevision: reviewed.baseRevision,
      candidateRevision: reviewed.candidateRevision,
      patchSha256: reviewed.patchSha256,
      changedPaths: [...reviewed.changedPaths],
      text,
      omitted: 0,
      omittedNew: 0,
      omittedNested: 0,
    };
  }

  /** Commit a unit worktree using the same mechanical, no-hook policy for freeze and integration. */
  private commitUnitCandidate(unitId: string, title: string): { pin: string[]; commit: string } {
    const entry = this.unitState(unitId);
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
    const dirty = safeRun(STATUS_UNTRACKED);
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
    if (safeRun(STATUS_UNTRACKED)) {
      throw new Error(`cannot freeze ${unitId}: candidate worktree did not become clean after snapshotting`);
    }
    return { pin, commit: candidate };
  }

  currentTip(): string {
    return git(this.plan.integrationWorktree, [...this.pin, "--no-replace-objects", "rev-parse", "HEAD"]);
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
    return (this.state.verificationChecks ?? []).filter((check) =>
      (!check.unitId || units.has(check.unitId)) && !(integrating !== undefined && check.finalOnly));
  }

  /**
   * Runs the final-only checks, with every other check of the operation, on the complete integrated tree and binds the
   * result to the receipt of its tip. Does nothing when that tip already has the evidence, so a restart repeats only what is missing.
   */
  async verifyFinalChecks(receipts: readonly IntegrationReceipt[], requiredUnitIds: ReadonlySet<string>, signal?: AbortSignal): Promise<FinalCheckFailure | undefined> {
    if (!this.state.verificationChecks?.some((check) => check.finalOnly)) return undefined;
    if (!this.completionVerificationProblem(receipts, requiredUnitIds)) return undefined;
    try {
      this.pin = trustedGitArgs(this.plan.integrationWorktree);
      const tip = this.currentTip();
      const receipt = [...receipts].reverse().find((entry) => entry.integratedCommit === tip);
      const before = this.integrationIntegrity(tip, tip);
      // Without a receipt for a clean tip there is nothing to bind to; the completion check reports why.
      if (!receipt || !before.ok) return undefined;
      const operator = (this.state.integrationVerifiers ?? []).map((command) => ({ command, owners: ["operator"] }));
      const outcome = await this.runChecks(operator, this.activeVerificationChecks(receipts), receipt.unitId, tip, tip, signal);
      const after = this.integrationIntegrity(tip, tip);
      const problem = outcome.integrityFailure ?? (after.ok ? undefined : after.reason) ?? outcome.typedFailure ?? outcome.failed?.detail;
      if (problem) {
        const restoration = this.restoreIntegration(tip);
        const retained = !restoration && after.ok && outcome.typedFailure && !signal?.aborted
          ? this.retainFailedVerification(receipt.unitId, tip, receipt.commit, outcome.binding) : "";
        return {
          reason: `The final checks did not pass on the integrated tree: ${problem}${restoration ? `; ${restoration}` : ""}.${retained}`,
          unitId: receipt.unitId, checks: outcome.ran, binding: outcome.binding,
        };
      }
      this.cleanIntegrationWorktree();
      const rerun = new Set(operator.map((check) => check.command));
      receipt.mergedChecks = [...(receipt.mergedChecks ?? []).filter((check) => !rerun.has(check.command)), ...outcome.ran];
      receipt.verificationBinding = {
        ...outcome.binding,
        runs: [...(receipt.verificationBinding?.runs ?? []).filter((run) => !rerun.has(run.command)), ...outcome.binding.runs],
      };
      if (outcome.binding.typedChecks?.some((check) => check.status === "WAIVED")) receipt.verification = "WAIVED";
      // The checks an operator waived earlier passed this time.
      else if (receipt.verification === "WAIVED") receipt.verification = receipt.tests?.definitionBound === false ? "PASSED_UNBOUND" : "PASSED";
      return undefined;
    } catch (error) {
      return { reason: `The final checks could not run on the integrated tree: ${formatDiagnosticForOutput(error)}.` };
    }
  }

  private verificationCandidateRef(unitId: string): string {
    return `refs/nexus/verification/${this.plan.key}/${gitSlug(unitId)}`;
  }

  private retainFailedVerification(unitId: string, baseTip: string, unitCommit: string, binding: IntegrationVerificationBinding): string {
    const failed = binding.typedChecks?.at(-1);
    const definition = this.state.verificationChecks?.find((check) => check.id === failed?.id);
    if (!binding.attemptId || !isWaivableCheckFailure(failed) || !definition || definition.requirement === "advisory") return "";
    const ref = this.verificationCandidateRef(unitId);
    if (!this.inIntegration([...this.mechanicalGitConfig(), "update-ref", ref, binding.commit]).ok) return "\nCould not retain the failed candidate for operator review.";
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
    // Assigning this key sets the map's prototype instead of an entry, so the record would be lost.
    if (unit.id === "__proto__") throw new Error("unit ID '__proto__' is not supported; rename the unit");
    const problem = integrationCheckoutProblem(this.plan);
    if (problem) throw new Error(problem);
    const recorded = this.unitState(unit.id);
    const branch = recorded?.branch ?? `nexus/op-${this.plan.key}/${gitSlug(unit.id)}`;
    const worktree = recorded?.worktree ?? path.join(this.plan.baseDir, "units", gitSlug(unit.id));
    const ownerId = options.ownerId ?? recorded?.ownerId;

    // A snapshot belongs to one failed run of its dependency. When the dependency has failed again since, the old
    // checkout shows a candidate that no longer exists: discard it (it is diagnostic and never integrated).
    const staleSnapshot = Boolean(recorded && options.snapshotOf
      && (recorded.snapshotOf !== options.snapshotOf || recorded.snapshotRun !== options.snapshotRun));
    const restart = Boolean((options.restart || staleSnapshot) && recorded);
    // A restart discards the unit's own checkout only. A readable one that was switched, or belongs elsewhere, holds
    // someone else's work (D443). A missing or broken one is what restarting repairs.
    if (restart && this.isUsableWorktree(recorded!.worktree)) this.assertUnitCheckout(unit.id, recorded!);
    // A restart onto a fresh snapshot builds it first: when it cannot be built the old worktree and branch are still there.
    let snapshot = restart && options.snapshotOf ? this.snapshotCandidate(options.snapshotOf) : undefined;
    let restartBranch = branch;
    if (restart) {
      // The worktree may be gone while its registration survives; drop that before deleting the branch, or `branch -D`
      // refuses and the restart silently resumes the old work.
      this.removeWorktree(recorded!.worktree);
      forgetMissingWorktree(this.plan.repoRoot, recorded!.worktree);
      gitResult(this.plan.repoRoot, ["branch", "-D", recorded!.branch]);
    }

    if (fs.existsSync(worktree) && !restart) {
      const existing = this.unitState(unit.id);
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
      this.assertUnitCheckout(unit.id, { ...existing, worktree });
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

  /** Throws unless the path is this repository's linked checkout of the unit's recorded branch. */
  private assertUnitCheckout(unitId: string, entry: Pick<OperationGitUnit, "worktree" | "branch">): void {
    const { worktree, branch } = entry;
    let linked = false;
    try { linked = isLinkedCheckoutOf(this.plan.repoRoot, worktree); } catch { /* unreadable counts as foreign */ }
    if (!linked) {
      throw new Error(`unit ${unitId}'s worktree at ${worktree} is not a linked checkout of the operation's repository; inspect it, remove it with git worktree remove, then retry`);
    }
    const head = gitResult(worktree, [...trustedGitArgs(worktree), "symbolic-ref", "--quiet", "HEAD"]);
    if (head.stdout.trim() !== `refs/heads/${branch}`) {
      throw new Error(`unit ${unitId}'s worktree at ${worktree} is not on its recorded branch ${branch}; its files were left as they are. Commit or move anything you need, check that branch out there again, then retry`);
    }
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
    const entry = this.unitState(unit.id);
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
    const dirty = this.inIntegration(STATUS_UNTRACKED);
    if (!dirty.ok) return { kind: "failed", reason: "the integration worktree could not be inspected; nothing was merged" };
    if (dirty.stdout.trim()) {
      return { kind: "failed", reason: "the integration worktree has uncommitted changes; clean it before integrating" };
    }
    if (tooMany) return { kind: "failed", reason: `${tooMany}; nothing was merged` };

    // Integration is mechanical: no commit hooks or signing, because the merged tree is re-verified instead. The unit's
    // own commit uses the same settings so a signing prompt cannot hang a headless operation.
    const waived = this.waivedMergeCandidate(unit.id, tip, commit);
    // Merge the exact commit captured above, not a movable branch name. A concurrent writer must not replace
    // the candidate between the commit and merge steps.
    const merge = waived ? { commit: waived } : this.mergeAside(tip, commit, `nexus: integrate ${unit.id} — ${unit.title}`);
    if ("reason" in merge) return { kind: "failed", reason: merge.reason };
    if ("conflicted" in merge) {
      const conflictWith = earlier.filter((receipt) => merge.conflicted.some((file) => receipt.files?.includes(file))).map((receipt) => receipt.unitId);
      return { kind: "conflict", files: merge.conflicted, tip, ...(conflictWith.length ? { conflictWith } : {}) };
    }
    // The checkout was verified earlier, before checks and status reads ran: confirm it again, on the expected tip, at the write.
    const target = integrationCheckoutProblem(this.plan) ?? (this.currentTip() === tip ? undefined : "the integration tip moved");
    if (target) return { kind: "failed", reason: `${target}; nothing was merged` };
    const unpublished = this.publishMerge(tip, merge.commit);
    if (unpublished) {
      if (unpublished.collision) {
        return { kind: "failed", reason: `the merge would overwrite local files in the integration worktree; move them and retry (nothing was merged)\n${unpublished.reason}` };
      }
      return { kind: "failed", reason: waived ? "the retained waived candidate could not be restored exactly" : unpublished.reason };
    }

    const advanceProblem = this.integrationAdvanceProblem(tip, merge.commit);
    if (advanceProblem) return { kind: "failed", reason: advanceProblem };
    const mergedTip = this.currentTip();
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

  /**
   * A commit of `unitId`'s worktree as it stands on top of its HEAD: everything in that unit's index (including files
   * force-added past .gitignore), their worktree edits and deletions, and untracked non-ignored files. Built in a
   * private copy of the unit's index so that unit's index, branch and files are untouched. Throws when it cannot be built:
   * a debugger must not silently fall back to a tree without the failure it is meant to reproduce.
   */
  private snapshotCandidate(unitId: string, purpose = "failure debugging"): string {
    const entry = this.unitState(unitId);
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
    return this.unitState(unitId)?.snapshotOf !== undefined;
  }

  /** Remove a completed unit's clean worktree (its branch and receipt stay). */
  disposeUnit(unitId: string): void {
    const entry = this.unitState(unitId);
    if (entry) this.removeWorktree(entry.worktree, true);
  }

  /**
   * Unit worktrees that were deliberately kept instead of removed, with the reason. The operator is told about them:
   * a retained worktree holds uncommitted or ignored work, so silently keeping it would hide work and silently
   * removing it would destroy it.
   */
  preservedWorktrees(unitIds?: string[]): Array<{ unitId: string; worktree: string; reason: "dirty" | "ignored"; detail?: string }> {
    const out: Array<{ unitId: string; worktree: string; reason: "dirty" | "ignored"; detail?: string }> = [];
    for (const [unitId, entry] of Object.entries(this.state.units)) {
      if (unitIds && !unitIds.includes(unitId)) continue;
      if (!fs.existsSync(entry.worktree)) continue;
      const status = this.unitStatus(entry.worktree, ["--ignored"]);
      if ("unverified" in status) out.push({ unitId, worktree: entry.worktree, reason: "dirty", detail: status.unverified });
      else if (status.text.trim()) {
        const tracked = this.unitStatus(entry.worktree);
        out.push({ unitId, worktree: entry.worktree, reason: "unverified" in tracked || tracked.text.trim() ? "dirty" : "ignored" });
      }
    }
    return out;
  }

  /**
   * `git status` of a unit's worktree, read the way every other host-side read of it is: against its verified Git
   * directory, with nothing its model wrote (config, fsmonitor, hooks, attributes) able to run. `unverified` says why
   * it cannot be trusted, which callers treat as "keep it": an unreadable checkout is never assumed clean, and neither
   * is one holding a file whose clean filter this read does not run (the edit could look unchanged without it).
   */
  private unitStatus(worktree: string, extra: string[] = []): { text: string } | { unverified: string } {
    try {
      const pin = trustedGitArgs(worktree);
      const read = (args: string[], env: NodeJS.ProcessEnv, input?: string) => execFileSync("git", [...pin, ...GIT_SAFE, ...args], {
        cwd: worktree, encoding: "utf8", stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS,
        env, maxBuffer: 64 * 1024 * 1024, ...(input === undefined ? {} : { input }),
      });
      // `check-attr` and `config` only read; unlike `safeGitEnv` they must see the attributes and config Git would apply.
      const plain = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
      const files = read(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], safeGitEnv(undefined));
      const attributes = files ? read(["check-attr", "-z", "--stdin", "filter"], plain, files).split("\0") : [];
      const filtered = new Map<string, string>();
      for (let i = 0; i + 2 < attributes.length; i += 3) {
        if (!["unspecified", "unset", "set"].includes(attributes[i + 2]!)) filtered.set(attributes[i + 2]!, attributes[i]!);
      }
      for (const [name, file] of filtered) {
        const configured = ["clean", "process"].some((key) => {
          try { return read(["config", "--get", `filter.${name}.${key}`], plain).trim() !== ""; }
          catch (error: unknown) {
            if ((error as { status?: number }).status === 1) return false;
            throw error;
          }
        });
        if (configured) {
          return { unverified: `the '${printable(name)}' filter applies to ${printable(file).slice(0, 80)}, so edits cannot be ruled out without running it; check git status there, then remove it with git worktree remove` };
        }
      }
      return { text: read([...STATUS_UNTRACKED, ...extra], safeGitEnv(undefined)) };
    } catch (error: unknown) {
      return { unverified: `its Git state cannot be read safely (${printable(error instanceof Error ? error.message : String(error)).slice(0, 200)}); inspect it, then remove it with git worktree remove` };
    }
  }

  /** True only when the unit worktree directory and its own `.git` entry exist AND resolve as a valid Git worktree. */
  private isUsableWorktree(worktree: string): boolean {
    if (!fs.existsSync(worktree) || !fs.existsSync(path.join(worktree, ".git"))) return false;
    try {
      const probe = gitResult(worktree, [...trustedGitArgs(worktree), ...GIT_SAFE, "rev-parse", "--is-inside-work-tree"]);
      return probe.ok && probe.stdout.trim() === "true";
    } catch {
      return false; // a Git directory that cannot be pinned (missing, corrupted, or pointing elsewhere) is not usable
    }
  }

  /** A missing or gitdir-corrupted worktree is recoverable only when its retained branch is already merged. */
  canRecoverMissingWorktree(unitId: string): boolean {
    const entry = this.unitState(unitId);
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

  /** Own entries only: an ID such as `constructor` must not read an inherited member as a record. */
  unitState(unitId: string): OperationGitUnit | undefined {
    return Object.hasOwn(this.state.units, unitId) ? this.state.units[unitId] : undefined;
  }

  /** Fixed author, no signing and no hooks (pre or post): integration must not depend on the operator's Git config. */
  private mechanicalGitConfig(): string[] {
    const base = ["-c", "user.name=Nexus", "-c", "user.email=nexus@localhost", "-c", "commit.gpgsign=false"];
    try {
      fs.mkdirSync(this.hooksDir, { recursive: true });
      return [...base, "-c", `core.hooksPath=${this.hooksDir}`];
    } catch {
      // Without a usable hooks directory, `--no-verify` still skips pre-commit/commit-msg; post-* hooks may run.
      return base;
    }
  }

  /**
   * Moves the integration branch from `tip` to `commit`, and its checkout with it (D442, D446). Nothing is written
   * through the checkout's HEAD, which could be switched between any check and a `git merge`: Git's own index.lock and
   * HEAD.lock are held so it cannot be switched meanwhile, the files are fast-forwarded (the only merge that honours
   * --no-overwrite-ignore) from a private Git directory whose HEAD is detached, and the branch then moves by
   * compare-and-swap. Returns why nothing was published.
   */
  private publishMerge(tip: string, commit: string): { reason: string; collision?: boolean } | undefined {
    const held: string[] = [];
    let staging: string | undefined;
    const why = (stderr: string) => printable(stderr.trim()).slice(0, 1000);
    try {
      const gitDir = git(this.plan.integrationWorktree, [...this.pin, "rev-parse", "--absolute-git-dir"]);
      const common = git(this.plan.integrationWorktree, [...this.pin, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
      for (const name of ["index.lock", "HEAD.lock"]) {
        const lock = path.join(gitDir, name);
        if (!takeGitLock(lock)) {
          return { reason: `another Git command is using the integration worktree; nothing was merged. Retry, or remove ${lock} if no Git process is running` };
        }
        held.push(lock);
      }
      const problem = integrationCheckoutProblem(this.plan) ?? (this.currentTip() === tip ? undefined : "the integration tip moved");
      if (problem) return { reason: `${problem}; nothing was merged. Retry once the checkout is back on the integration branch` };

      const own = fs.mkdtempSync(path.join(gitDir, "nexus-publish-"));
      staging = own;
      for (const entry of fs.readdirSync(gitDir)) {
        if (entry.endsWith(".lock") || entry.startsWith("nexus-publish-") || ["HEAD", "commondir", "logs"].includes(entry)) continue;
        fs.cpSync(path.join(gitDir, entry), path.join(own, entry), { recursive: true, preserveTimestamps: true });
      }
      fs.writeFileSync(path.join(own, "HEAD"), `${tip}\n`);
      fs.writeFileSync(path.join(own, "commondir"), `${common}\n`);
      const config = [...this.mechanicalGitConfig(), "-c", "core.splitIndex=false"];
      const detached = (args: string[]) => this.inIntegration(["--git-dir", own, "--work-tree", this.plan.integrationWorktree, ...config, ...args]);
      const restore = (reason: string) => ({
        reason: detached(["read-tree", "-m", "-u", commit, tip]).ok
          ? reason
          : `${reason}; the integration worktree still holds the merged files, inspect it before resuming`,
      });

      const forwarded = detached(["merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", "--no-verify", commit]);
      if (!forwarded.ok) {
        const collision = /would be overwritten|would lose untracked/i.test(forwarded.stderr);
        if (collision) return { reason: why(forwarded.stderr), collision };
        // Git can stop after writing some of the files; the next integration would then refuse them without saying where they came from.
        const left = detached(STATUS_UNTRACKED);
        const partial = !left.ok
          ? "; the integration worktree could not be inspected, check it before resuming"
          : left.stdout.trim() ? `; the integration worktree holds partly written files, clean it before resuming:\n${why(left.stdout)}` : "";
        return { reason: `the integration branch moved or could not be advanced while the merge was applied; retry (nothing was merged)\n${why(forwarded.stderr)}${partial}` };
      }
      if (detached(["rev-parse", "HEAD"]).stdout.trim() !== commit) {
        return restore("the integration branch did not advance to the merge (a squash or other inherited merge setting); nothing was published");
      }
      const moved = gitResult(this.plan.repoRoot, [...config, "update-ref", "-m", "nexus: integrate", `refs/heads/${this.plan.integrationBranch}`, commit, tip]);
      if (!moved.ok) return restore(`the integration branch moved or could not be advanced while the merge was applied; retry (nothing was merged)\n${why(moved.stderr)}`);
      // The private index describes the merged tree: install it through the lock already held.
      fs.renameSync(path.join(own, "index"), held[0]!);
      fs.renameSync(held[0]!, path.join(gitDir, "index"));
      held.shift();
      return undefined;
    } catch (error: unknown) {
      return { reason: `the merge could not be applied to the integration worktree; inspect it before resuming: ${why(error instanceof Error ? error.message : String(error))}` };
    } finally {
      if (staging) fs.rmSync(staging, { recursive: true, force: true });
      for (const lock of held) fs.rmSync(lock, { force: true });
    }
  }

  /** The merge commit of `commit` into `tip`, made in a disposable checkout so the integration worktree is not written. */
  private mergeAside(tip: string, commit: string, message: string): { commit: string } | { conflicted: string[] } | { reason: string } {
    const root = path.join(this.plan.baseDir, "merges", randomUUID());
    const config = this.mechanicalGitConfig();
    fs.mkdirSync(path.dirname(root), { recursive: true });
    const added = this.inIntegration([...config, "worktree", "add", "--detach", root, tip]);
    if (!added.ok) return { reason: `could not create a checkout to merge in: ${added.stderr.trim()}` };
    try {
      const run = [...trustedGitArgs(root), "--no-replace-objects"];
      const merged = gitResult(root, [...run, ...config, "merge", "--no-ff", "--no-squash", "--no-verify", "-m", message, commit]);
      if (merged.ok) return { commit: git(root, [...run, "rev-parse", "HEAD"]) };
      const unmerged = gitResult(root, [...run, "diff", "--name-only", "--diff-filter=U", "-z"]);
      if (!unmerged.ok) return { reason: `Git merge failed and conflict paths could not be inspected: ${merged.stderr.trim() || unmerged.stderr.trim()}` };
      const conflicted = nulPaths(unmerged.stdout);
      if (!conflicted.length) {
        return { reason: `Git merge failed without unmerged index entries. Resolve the infrastructure or lock error, then resume. ${merged.stderr.trim()}`.trim() };
      }
      return { conflicted };
    } finally {
      this.inIntegration(["worktree", "remove", "--force", root]);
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
  private integrationAdvanceProblem(before: string, expected?: string): string | undefined {
    const problem = integrationCheckoutProblem(this.plan);
    if (problem) return `${problem}; the merge did not land on the integration branch`;
    const branch = gitResult(this.plan.repoRoot, ["rev-parse", "--verify", `refs/heads/${this.plan.integrationBranch}^{commit}`]).stdout.trim();
    if (!branch || branch === before || branch !== this.currentTip() || (expected && branch !== expected)) {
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
      const status = this.unitStatus(worktree, ["--ignored"]);
      if ("unverified" in status || status.text.trim()) return;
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

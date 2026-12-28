import { tmpdir } from "node:os";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  CandidateTracker,
  ValidationReceipt,
  CandidateIdentity,
} from "./core/candidate.js";
import { untrustedCheckoutReason } from "./core/checkout_trust.js";
import { ensureGitExclude } from "./core/git_exclude.js";
import { isLinkedWorktreeDir, isNamedWorktreePath } from "./core/persistence_protection.js";
import { WORKTREE_BINDING_VERSION, type WorktreeDestination } from "./core/state_schema.js";
import { WorkspacePath } from "./core/workspace_path.js";
import { ensureWorktree } from "./worktrunk/core.js";
import { openRepo } from "./worktrunk/repo.js";
import { git as pinnedGit, gitBytes, nestedRepositoryReason, printable } from "./worktrunk/git.js";
import { validateBranchName } from "./worktrunk/paths.js";
import { withGitMutationGuard } from "./core/git_coordination.js";
export { ensureGitExclude };

export interface WorktreeInfo {
  taskId: string;
  path: string;
  branch: string;
  headSha: string;
  isLocked?: boolean;
  isDetached?: boolean;
}

export interface WorktreeCreateResult extends Partial<WorktreeDestination> {
  taskId: string;
  worktreePath: string;
  branch: string;
  created: boolean;
  /** HEAD SHA of the start point the worktree branched from. */
  baseHead?: string;
  // destinationHead, destinationRef and destinationCheckout: where the task will be merged, captured at creation and
  // rechecked at every merge. For a fork they are the source task's destination, not the source checkout.
}

export interface WorktreeMergeResult {
  success: boolean;
  taskId: string;
  branch: string;
  commitsMerged: number;
  conflict?: boolean;
  code?: string;
  conflictingFiles?: string[];
  expectedDestinationHead?: string;
  currentDestinationHead?: string;
  expectedDestinationRef?: string;
  currentDestinationRef?: string;
  /** Set when the merge is complete but removing the task checkout or branch failed: the merge must not be repeated. */
  cleanup?: { complete: false; error: string };
  /** The commit the destination received; pass it back as `alreadyMergedTip` to finish a cleanup that failed. */
  mergedTip?: string;
  patchSummary?: string;
  error?: string;
}

/**
 * Ephemeral Git Worktree Sandboxing Engine
 * Isolates speculative task executions in temporary worktrees under .nexus/worktrees/<task-id>
 * so uncommitted developer changes are never dirtied or corrupted.
 */
export class WorktreeManager {
  private workspace: string;
  /** Storage anchor: the main checkout, where `.nexus/worktrees/` and the git exclude live. */
  private gitRoot: string;
  /** The checkout the session runs in: tasks start from its HEAD and merge back into its branch. */
  private checkoutRoot: string;

  constructor(workspace: string) {
    this.workspace = path.resolve(workspace);
    this.checkoutRoot = this.resolveCheckoutRoot();
    this.gitRoot = this.resolveGitRoot();
  }

  /** The top level of the checkout that contains the workspace (a linked worktree stays itself). */
  private resolveCheckoutRoot(): string {
    try {
      return execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: this.workspace,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return this.workspace;
    }
  }

  /**
   * The main checkout, found from the git common dir so that a manager created inside a linked worktree (including
   * one of its own `.nexus/worktrees/<id>` directories) still stores its worktrees with the repository that owns them.
   * Git operations that depend on "the current branch" use checkoutRoot instead.
   *
   * Known limit: this needs the common dir to be `<main checkout>/.git`. With `git init --separate-git-dir` (or any
   * other layout) Git records no way back from the git directory to the main checkout, and `git worktree list` itself
   * names the git directory, so the manager anchors on the checkout it runs in. `nexus worktree` refuses such
   * repositories (docs/WORKTREES.md).
   */
  private resolveGitRoot(): string {
    try {
      const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd: this.workspace,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (path.basename(common) === ".git") return fs.realpathSync(path.dirname(common));
    } catch {
      // fall through to the checkout root
    }
    return this.checkoutRoot;
  }

  public isGitRepo(): boolean {
    try {
      const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd: this.workspace,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return out === "true";
    } catch {
      return false;
    }
  }

  private ensureGitExclude(): void {
    if (!this.isGitRepo()) return;
    // Nexus stores worktree state under the repository root, even when the
    // selected workspace is a subdirectory within that repository.
    ensureGitExclude(this.gitRoot);
  }

  public getWorktreesBaseDir(): string {
    return path.join(this.gitRoot, ".nexus", "worktrees");
  }

  /** The main checkout that owns this repository's worktree registry and `.nexus/worktrees` directory. */
  public getGitRoot(): string {
    return this.gitRoot;
  }

  /** The ref the originating checkout is on: `refs/heads/<name>`, or `HEAD` when it is detached. */
  private currentDestinationRef(): string {
    const ref = pinnedGit(this.checkoutRoot, ["symbolic-ref", "--quiet", "HEAD"], { allowFailure: true });
    return ref.status === 0 ? ref.stdout.trim() : "HEAD";
  }

  /** The head, ref and path of the checkout task work merges back into, or undefined when it has no commit yet. */
  public captureDestination(): WorktreeDestination | undefined {
    try {
      return {
        destinationHead: pinnedGit(this.checkoutRoot, ["rev-parse", "--verify", "HEAD"]).stdout.trim(),
        destinationRef: this.currentDestinationRef(),
        destinationCheckout: fs.realpathSync(this.checkoutRoot),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Spawns an isolated ephemeral worktree with a dedicated speculative branch.
   */
  public createWorktree(taskId: string = `task-${randomUUID().slice(0, 8)}`, startPoint: string = "HEAD"): WorktreeCreateResult {
    if (!this.isGitRepo()) {
      throw new Error(`Cannot create worktree: ${this.workspace} is not a valid git repository.`);
    }

    const untrusted = untrustedCheckoutReason(this.checkoutRoot); // a new worktree runs the repository's filters and hooks
    if (untrusted) throw new Error(`Cannot create worktree: ${this.checkoutRoot} is not a trusted checkout (${printable(untrusted)}).`);

    // Starting a Nexus session is read-only with respect to Git metadata. Enforce
    // the exclusion immediately before creating workspace state, where failure
    // can safely stop that write without preventing the CLI from starting.
    this.ensureGitExclude();
    const baseDir = this.getWorktreesBaseDir();
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true });
    }

    const worktreePath = path.join(baseDir, taskId);
    const branch = `nexus/${taskId}`;

    if (fs.existsSync(worktreePath)) {
      throw new Error(`Worktree directory already exists at ${worktreePath}`);
    }

    try {
      const destination = this.captureDestination();
      let baseHead: string | undefined;
      try {
        baseHead = pinnedGit(this.checkoutRoot, ["rev-parse", "--verify", startPoint || "HEAD"]).stdout.trim() || undefined;
      } catch {}
      // Add worktree branching from startPoint (default HEAD): HEAD is the originating checkout's, not the main one's
      execFileSync("git", ["worktree", "add", "-b", branch, worktreePath, startPoint || "HEAD"], {
        cwd: this.checkoutRoot,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      });

      return {
        taskId,
        worktreePath,
        branch,
        created: true,
        ...(baseHead ? { baseHead } : {}),
        ...(destination ?? {}),
      };
    } catch (err: any) {
      throw new Error(`Failed to create git worktree: ${err.stderr || err.message}`);
    }
  }

  /**
   * Creates an independent session-fork checkout from the source worktree's branch and working state.
   * Tracked staged/unstaged edits and non-ignored untracked files are copied; ignored output is left behind.
   */
  public createSessionForkWorktree(source: { worktreePath: string; branch: string }, forkId: string, destination?: WorktreeDestination): WorktreeCreateResult {
    const branchProblem = validateBranchName(source.branch);
    if (branchProblem) throw new Error(`Cannot fork worktree: the saved source branch is invalid (${branchProblem}).`);
    if (!this.isLinkedWorktree(source.worktreePath)) {
      throw new Error("Cannot fork worktree: the saved source is not a linked worktree of this repository.");
    }
    const planted = nestedRepositoryReason(source.worktreePath);
    if (planted) throw new Error(`Cannot fork worktree: ${planted}.`);
    const actualBranch = pinnedGit(source.worktreePath, ["branch", "--show-current"]).stdout.trim();
    if (actualBranch !== source.branch) {
      throw new Error(`Cannot fork worktree: it is now on ${actualBranch || "a detached HEAD"}, not the saved branch ${source.branch}.`);
    }
    const forkTaskId = forkId;
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(forkTaskId) || forkTaskId === "." || forkTaskId === "..") {
      throw new Error("Cannot fork worktree: the new session id is not a safe worktree name.");
    }

    // Capture the content before creating the sibling checkout. No stash, index update, or source-side write is used.
    const maxPatchBytes = MAX_FORK_SNAPSHOT_BYTES;
    // Git can emit arbitrary bytes even for a text hunk. Keep intent entries
    // out of the staged patch and restore them separately after applying both patches.
    const diff = [
      "diff", "--binary", "--no-textconv", "--no-ext-diff", "--no-renames", "--ita-invisible-in-index",
      "--no-color", "--src-prefix=a/", "--dst-prefix=b/",
    ];
    const staged = gitBytes(source.worktreePath, [...diff, "--cached", "HEAD"], { maxBuffer: maxPatchBytes }).stdout;
    const unstaged = gitBytes(source.worktreePath, diff, { maxBuffer: maxPatchBytes }).stdout;
    const trackedBytes = staged.length + unstaged.length;
    if (trackedBytes > MAX_FORK_SNAPSHOT_BYTES) {
      throw new Error(`Cannot fork worktree: tracked changes exceed the ${MAX_FORK_SNAPSHOT_BYTES} byte snapshot limit; commit or reduce them before forking.`);
    }
    // With rename detection disabled, additions in the index-to-worktree
    // diff are intent-to-add entries. Ordinary untracked files are absent.
    // Latin-1 is a reversible byte mapping, including non-UTF-8 pathnames.
    // Raw records contain one NUL-separated path each with --no-renames.
    const intentModes = new Map<string, string>();
    const readModes = (visible: boolean) => {
      const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--raw", "-z",
        ...(visible ? ["--ita-visible-in-index"] : ["--ita-invisible-in-index", "--diff-filter=A"])];
      const records = gitBytes(source.worktreePath, args, { maxBuffer: maxPatchBytes }).stdout.toString("latin1").split("\0");
      for (let i = 0; i < records.length - 1; i += 2) {
        const header = records[i];
        const name = records[i + 1];
        if (!name || !/^:[0-7]{6} [0-7]{6} /.test(header)) throw new Error("Invalid raw fork diff");
        // An unchanged empty intent file vanishes from the visible diff.
        // Otherwise take its index mode, even if its on-disk type changed.
        if (!visible) intentModes.set(name, header.slice(8, 14));
        else if (intentModes.has(name)) intentModes.set(name, header.slice(1, 7));
      }
    };
    readModes(false);
    if (intentModes.size) readModes(true);
    const untracked = pinnedGit(source.worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"], { maxBuffer: maxPatchBytes }).stdout;
    const created = this.createWorktree(forkTaskId, actualBranch);
    try {
      // Applying only to the index leaves the checkout at HEAD. The unstaged diff is based on the staged tree,
      // so overlapping staged and unstaged edits would then fail to apply to the stale worktree. Keep index and
      // worktree aligned before applying the unstaged patch.
      if (staged.length) gitBytes(created.worktreePath, ["apply", "--index", "--binary", "--whitespace=nowarn", "-"], { input: staged, maxBuffer: maxPatchBytes });
      if (unstaged.length) gitBytes(created.worktreePath, ["apply", "--binary", "--whitespace=nowarn", "-"], { input: unstaged, maxBuffer: maxPatchBytes });
      if (intentModes.size) {
        // add -N takes the mode from disk. Supply a private worktree of
        // placeholders so later chmod or type changes stay unstaged.
        const modes = fs.mkdtempSync(path.join(tmpdir(), "nexus-intent-"));
        try {
          for (const [name, mode] of intentModes) {
            if (path.isAbsolute(name) || name.split("/").some(p => !p || p === "." || p === "..") ||
                (process.platform === "win32" && /[\\:]/.test(name))) throw new Error("Invalid intent path");
            const raw = Buffer.from(name, "latin1");
            const target = process.platform === "win32"
              ? path.join(modes, new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw))
              : Buffer.concat([Buffer.from(modes + "/"), raw]);
            const parent = typeof target === "string" ? path.dirname(target) : target.subarray(0, target.lastIndexOf(47));
            fs.mkdirSync(parent, { recursive: true });
            if (mode === "120000") fs.symlinkSync("placeholder", target);
            else if (mode === "100644" || mode === "100755") {
              fs.writeFileSync(target, "", { flag: "wx" });
              fs.chmodSync(target, mode === "100755" ? 0o755 : 0o644);
            } else throw new Error("Unsupported intent entry mode");
          }
          const intent = Buffer.from([...intentModes.keys()].join("\0") + "\0", "latin1");
          gitBytes(created.worktreePath, [
            "--work-tree", modes, "-c", "core.fileMode=true", "--literal-pathspecs",
            "add", "-N", "-f", "--pathspec-from-file=-", "--pathspec-file-nul",
          ], { input: intent, maxBuffer: maxPatchBytes });
        } finally {
          fs.rmSync(modes, { recursive: true, force: true });
        }
      }
      copyForkUntrackedFiles(source.worktreePath, created.worktreePath, untracked, trackedBytes);
      // The fork merges where its source merges. The checkout it was copied from is not a destination.
      const { destinationHead: _head, destinationRef: _ref, destinationCheckout: _checkout, ...fork } = created;
      return { ...fork, ...(destination ?? {}) };
    } catch (err) {
      const cleanup = this.discardWorktree(forkTaskId);
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot fork worktree: the independent checkout could not be prepared${cleanup.success ? "" : ` and cleanup failed (${cleanup.error || "unknown error"})`}. ${detail}`);
    }
  }

  /**
   * Lists all active Nexus speculative worktrees.
   */
  public listWorktrees(): WorktreeInfo[] {
    if (!this.isGitRepo()) return [];

    try {
      const base = this.getWorktreesBaseDir();
      return openRepo(this.gitRoot).entries
        .filter(entry => !entry.isMain && path.dirname(entry.path) === base)
        .map(entry => ({
          taskId: path.basename(entry.path),
          path: entry.path,
          branch: entry.branch ?? (entry.detached ? "(detached)" : "(unknown)"),
          headSha: entry.head,
          isLocked: entry.locked,
          isDetached: entry.detached,
        }));
    } catch {
      return [];
    }
  }

  /** Returns whether a speculative worktree contains changes or commits to verify. */
  public hasChanges(taskId: string): boolean {
    return this.hasChangesAt(path.join(this.getWorktreesBaseDir(), taskId), `nexus/${taskId}`, this.checkoutRoot);
  }

  /**
   * Whether a run's bound worktree holds work to verify. A task worktree forks the checkout the run was launched from,
   * so its commits are counted against that checkout (`hasChanges`); a named worktree is compared with the primary
   * checkout.
   */
  public bindingHasChanges(binding: { taskId: string; worktreePath: string; branch: string; kind?: "task" | "named" }): boolean {
    return binding.kind === "named" ? this.hasChangesAt(binding.worktreePath, binding.branch) : this.hasChanges(binding.taskId);
  }

  /**
   * The named worktree for `branch` (`run --worktree-branch`): reused when it exists, created from the default branch
   * otherwise. A branch checked out in the primary checkout is refused (running there would not be isolated and
   * `nexus worktree merge` refuses the primary checkout), and the result is accepted only when it passes the same
   * validation the durable binding uses: Git lists it on that branch, its `.git` pointer leads into this repository,
   * and the registry holds it.
   */
  public ensureNamedWorktree(branch: string, home: string): { branch: string; path: string; created: boolean } {
    const repo = openRepo(this.gitRoot);
    const checkedOut = repo.entries.find((entry) => entry.branch === branch);
    if (checkedOut?.isMain) {
      throw new Error(`--worktree-branch ${branch}: that branch is checked out in the primary checkout (${checkedOut.path}); a named worktree must be a separate linked worktree.`);
    }
    const named = ensureWorktree({ cwd: this.gitRoot, home, readOnly: false }, branch);
    const binding = { kind: "named", bindingVersion: WORKTREE_BINDING_VERSION, branch: named.branch };
    if (!isNamedWorktreePath(WorkspacePath.fromSelectedWorkspace(this.gitRoot), named.path, binding)) {
      throw new Error(`Named worktree ${named.branch} at ${named.path} is not a registered linked worktree of this repository; inspect it with \`nexus worktree list\`.`);
    }
    return named;
  }

  /** Whether `worktreePath` is still the registered linked worktree of this repository checked out on `branch`. */
  public isRetainedNamedWorktree(worktreePath: string, branch: string): boolean {
    return isNamedWorktreePath(WorkspacePath.fromSelectedWorkspace(this.gitRoot), worktreePath, { kind: "named", bindingVersion: WORKTREE_BINDING_VERSION, branch });
  }

  /** The repository's common Git directory (resolved), where linked worktrees keep their administrative directories. */
  private gitCommonDir(): string {
    return fs.realpathSync(pinnedGit(this.gitRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim());
  }

  /** Whether the directory is a linked worktree of this repository whose `.git` pointer still leads into it. */
  public isLinkedWorktree(worktreePath: string): boolean {
    try {
      return isLinkedWorktreeDir(worktreePath, this.gitCommonDir());
    } catch {
      return false;
    }
  }

  /**
   * Whether the worktree at `worktreePath` holds work the primary checkout lacks: uncommitted, untracked or ignored
   * output (Nexus's own `.nexus/` state excepted), or commits on `branch` ahead of `baseRoot`'s HEAD (default: the primary checkout, never the launching worktree;
   * task worktrees pass the checkout they merge back into). `branch` is resolved as a branch, never as a same-named tag.
   * Missing or mismatched bindings must be retained. Git runs with the worktree feature's pinned flags, and only after the
   * worktree's `.git` pointer has been verified; an unreadable or unverifiable worktree counts as changed, because
   * it is not safe to merge or complete as verified.
   */
  public hasChangesAt(worktreePath: string, branch: string, baseRoot: string = this.gitRoot): boolean {
    try {
      if (!this.isLinkedWorktree(worktreePath)) return true;
      // A detached HEAD can be clean while holding the only copy of a commit.
      const ref = pinnedGit(worktreePath, ["symbolic-ref", "HEAD"]).stdout.replace(/\n$/, "");
      if (ref !== `refs/heads/${branch}`) return true;
      if (nestedRepositoryReason(worktreePath)) return true; // Git would read a planted nested repository's configuration for status
      const status = pinnedGit(worktreePath, ["status", "--porcelain", "--ignored=matching", "--untracked-files=all"]).stdout;
      const dirty = status
        .split("\n")
        .map((line) => line.trim())
        .some((line) => line.length > 0 && !/^(!!|\?\?) \.nexus(\/|$)/.test(line));
      if (dirty) return true;
      const ahead = pinnedGit(baseRoot, ["rev-list", "--count", "--end-of-options", `HEAD..refs/heads/${branch}`]).stdout.trim();
      return ahead !== "0";
    } catch {
      // An unreadable worktree is not safe to merge as verified.
      return true;
    }
  }

  /**
   * Why Git must not be run in the task worktree, or undefined when it is the registered linked worktree of this
   * repository. The agent can write the worktree and its `.git` pointer, so a replaced pointer, a planted nested
   * repository or any other `.git` the agent could have authored (configuration with `core.fsmonitor`, hooks) is refused
   * before any Git command reads it.
   */
  private untrustedWorktreeReason(worktreePath: string): string | undefined {
    try {
      if (!this.isLinkedWorktree(worktreePath)) return `${worktreePath} is not a linked worktree of this repository`;
      return nestedRepositoryReason(worktreePath);
    } catch (err: any) {
      return `${worktreePath} could not be verified: ${err?.message ?? err}`;
    }
  }

  /** Ignored task output is still a task effect and must not be silently discarded by merge. */
  public hasIgnoredChanges(taskId: string): boolean {
    const worktreePath = path.join(this.getWorktreesBaseDir(), taskId);
    if (!fs.existsSync(worktreePath)) return false;
    try {
      if (this.untrustedWorktreeReason(worktreePath)) return true; // unverifiable output is not safe to discard
      return pinnedGit(worktreePath, ["status", "--porcelain", "--ignored=matching", "--untracked-files=all"]).stdout
        .split("\n")
        .map((l) => l.trim())
        .some((line) => line.startsWith("!! ") && !line.startsWith("!! .nexus/") && line !== "!! .nexus");
    } catch {
      return true;
    }
  }

  /** The Git operation (merge, cherry-pick, revert, rebase) already in progress in the originating checkout, if any. */
  private operationInProgress(): string | undefined {
    for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
      const file = pinnedGit(this.checkoutRoot, ["rev-parse", "--path-format=absolute", "--git-path", name]).stdout.trim();
      if (fs.existsSync(file)) return name;
    }
    return undefined;
  }

  /**
   * Paths the task adds or changes that would land on something the destination holds outside Git: an ignored file at
   * the path, ignored content under it, or an ignored file where the task needs a directory. Git replaces ignored files
   * silently, and `rootHasChanges` does not see them. Unrelated ignored output is not a collision.
   */
  private ignoredCollisions(tip: string): string[] {
    const base = pinnedGit(this.checkoutRoot, ["merge-base", "HEAD", tip]).stdout.trim();
    const changed = pinnedGit(this.checkoutRoot, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--diff-filter=ACMRT", base, tip]).stdout
      .split("\0").filter(Boolean);
    if (!changed.length) return [];
    const tracked = new Set(pinnedGit(this.checkoutRoot, ["ls-tree", "-r", "-z", "--name-only", "HEAD"], { maxBuffer: 256 * 1024 * 1024 }).stdout.split("\0").filter(Boolean));
    const present = (relative: string): fs.Stats | undefined => {
      try { return fs.lstatSync(path.join(this.checkoutRoot, relative)); } catch { return undefined; }
    };
    const collisions: string[] = [];
    for (const file of changed) {
      const parts = file.split("/");
      const blocked = parts.slice(0, -1).some((_, i) => {
        const ancestor = parts.slice(0, i + 1).join("/");
        const stat = present(ancestor);
        return stat !== undefined && !stat.isDirectory() && !tracked.has(ancestor);
      });
      if (blocked || (!tracked.has(file) && present(file) !== undefined)) collisions.push(file);
    }
    return collisions;
  }

  /** Dirty developer state prevents an automatic merge from disturbing the originating checkout. */
  public rootHasChanges(): boolean {
    try {
      return pinnedGit(this.checkoutRoot, ["status", "--porcelain"]).stdout.trim().length > 0;
    } catch {
      return true;
    }
  }

  /**
   * Commits verified changes in the worktree and merges them back into the active branch.
   * Gated by CAND-001..CAND-004 validation receipts and clean root checks.
   */
  public mergeWorktree(
    taskId: string,
    commitMessage: string = `nexus: apply verified speculative changes from ${taskId}`,
    validationReceipt?: ValidationReceipt,
    candidateTracker?: CandidateTracker,
    options?: {
      requireValidation?: boolean;
      /** Destination HEAD SHA captured when worktree/patch was created; detects destination movement (V132-12). */
      expectedDestinationHead?: string;
      /** The ref (`refs/heads/<name>` or `HEAD`) and checkout the destination was on when the task was created. */
      expectedDestinationRef?: string;
      expectedDestinationCheckout?: string;
      /** The `mergedTip` of an earlier merge whose cleanup failed: when the destination still contains it, only cleanup is retried. */
      alreadyMergedTip?: string;
      /** Set true only when explicitly opting to merge onto a moved destination (still aborts cleanly on conflict). */
      allowDestinationAdvance?: boolean;
      locksDir?: string;
    }
  ): WorktreeMergeResult {
    const worktreePath = path.join(this.getWorktreesBaseDir(), taskId);
    const branch = `nexus/${taskId}`;

    const mergedTip = options?.alreadyMergedTip && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(options.alreadyMergedTip) ? options.alreadyMergedTip : undefined;
    if (!fs.existsSync(worktreePath) && mergedTip) {
      // The checkout was removed after the merge landed and only the branch is left: finish that and nothing else.
      const finished = this.finishMergedCleanup(taskId, mergedTip);
      if (finished) return finished;
    }
    if (!fs.existsSync(worktreePath)) {
      return {
        success: false,
        taskId,
        branch,
        commitsMerged: 0,
        error: `Worktree path ${worktreePath} does not exist.`,
      };
    }

    // The agent can write this worktree, `.git` pointer included: no Git command (candidate identity and validation
    // included) runs in it until the pointer is verified, and every command after that is pinned (worktrunk/git.ts).
    const untrusted = this.untrustedWorktreeReason(worktreePath);
    if (untrusted) {
      return {
        success: false,
        taskId,
        branch,
        commitsMerged: 0,
        error: `Refusing to merge ${taskId}: the worktree is not a trusted linked worktree of this repository (${printable(untrusted)}).`,
      };
    }

    // CAND-004: Refuse merge if ignored output exists in worktree
    if (this.hasIgnoredChanges(taskId)) {
      return {
        success: false,
        taskId,
        branch,
        commitsMerged: 0,
        error: "CAND-004: Ignored worktree output exists; resolve or explicitly discard it before merging.",
      };
    }

    // CAND-004: Refuse merge if target root workspace has uncommitted/dirty state
    if (this.rootHasChanges()) {
      return {
        success: false,
        taskId,
        branch,
        commitsMerged: 0,
        error: "CAND-004: Target root workspace contains uncommitted modifications or is dirty.",
      };
    }

    // CAND-001..CAND-003: If validation is required or receipt/tracker is provided, enforce validation receipt
    const requireValidation =
      options?.requireValidation ??
      (validationReceipt !== undefined || candidateTracker !== undefined);

    if (requireValidation) {
      if (!validationReceipt) {
        return {
          success: false,
          taskId,
          branch,
          commitsMerged: 0,
          error: "CAND-003: No authoritative validation receipt provided for candidate worktree merge.",
        };
      }

      if (validationReceipt.status !== "PASSED") {
        return {
          success: false,
          taskId,
          branch,
          commitsMerged: 0,
          error: `CAND-003: Validation receipt status is ${validationReceipt.status}: ${validationReceipt.invalidationReason || "receipt is not in PASSED state"}`,
        };
      }

      const tracker = candidateTracker || new CandidateTracker();
      const decision = tracker.isCandidateValidForMergeSync(worktreePath, validationReceipt);
      if (!decision.valid) {
        return {
          success: false,
          taskId,
          branch,
          commitsMerged: 0,
          error: decision.reason || "CAND-003: Candidate identity at merge does not match validated candidate.",
        };
      }
    }

    try {
      return withGitMutationGuard(this.gitRoot, () => {
        // An operation the operator started is theirs: never merge into it, and never abort it.
        const inProgress = this.operationInProgress();
        if (inProgress) {
          return {
            success: false,
            taskId,
            branch,
            commitsMerged: 0,
            code: "OPERATION_IN_PROGRESS",
            error: `OPERATION_IN_PROGRESS: The destination checkout has a Git operation in progress (${inProgress}). Finish or abort it yourself, then merge again; nothing was changed.`,
          };
        }
        // A merge that already landed and only failed to clean up is finished, never repeated: but only while the
        // checkout still holds exactly what was merged. Anything added since is new work, never discarded unseen.
        if (mergedTip) {
          const finished = this.finishMergedCleanup(taskId, mergedTip);
          if (finished) return finished;
        }
        // 1. Re-check destination HEAD movement before mutating destination refs (V132-12)
        const currentDestinationHead = pinnedGit(this.checkoutRoot, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
        // The same commit on another branch, a detached head or another checkout is another destination. Moving to a
        // new destination is never an advance the operator can accept: restore the recorded one.
        const currentDestinationRef = this.currentDestinationRef();
        const currentDestinationCheckout = fs.realpathSync(this.checkoutRoot);
        if ((options?.expectedDestinationRef && options.expectedDestinationRef !== currentDestinationRef) ||
            (options?.expectedDestinationCheckout && options.expectedDestinationCheckout !== currentDestinationCheckout)) {
          return {
            success: false,
            conflict: true,
            code: "DESTINATION_REF_CHANGED",
            taskId,
            branch,
            commitsMerged: 0,
            ...(options.expectedDestinationHead ? { expectedDestinationHead: options.expectedDestinationHead } : {}),
            currentDestinationHead,
            ...(options.expectedDestinationRef ? { expectedDestinationRef: options.expectedDestinationRef } : {}),
            currentDestinationRef,
            error: `DESTINATION_REF_CHANGED: Worktree '${taskId}' was created to merge into ${printable(options.expectedDestinationRef ?? "its recorded checkout")}${options.expectedDestinationCheckout && options.expectedDestinationCheckout !== currentDestinationCheckout ? ` in ${printable(options.expectedDestinationCheckout)}` : ""}, but the destination is now ${printable(currentDestinationRef)} in ${printable(currentDestinationCheckout)}. Restore the recorded destination before merging; nothing was changed.`,
          };
        }
        if (options?.expectedDestinationHead && currentDestinationHead !== options.expectedDestinationHead && !options.allowDestinationAdvance) {
          // A preview must include untracked files without publishing objects or
          // disturbing the original index. Movement remains decisive if preview fails.
          let patchSummary = "";
          try {
            patchSummary = prepareTaskMerge(worktreePath, branch, currentDestinationHead).patchSummary;
          } catch {}
          return {
            success: false,
            conflict: true,
            code: "DESTINATION_MOVED",
            taskId,
            branch,
            commitsMerged: 0,
            expectedDestinationHead: options.expectedDestinationHead,
            currentDestinationHead,
            ...(patchSummary ? { patchSummary } : {}),
            error: `DESTINATION_MOVED: Destination branch HEAD moved from ${options.expectedDestinationHead.slice(0, 12)} to ${currentDestinationHead.slice(0, 12)} since worktree '${taskId}' was created. Review the patch and rebase or re-verify before merging, or accept the new head with \`/worktree merge --advance\`.`,
          };
        }

        const { tip, patchSummary } = prepareTaskMerge(worktreePath, branch, currentDestinationHead, commitMessage);
        const collisions = this.ignoredCollisions(tip);
        if (collisions.length) {
          const shown = collisions.slice(0, 10).map(printable).join(", ");
          return {
            success: false,
            taskId,
            branch,
            commitsMerged: 0,
            code: "IGNORED_COLLISION",
            error: `IGNORED_COLLISION: The task tracks ${collisions.length} path(s) where the destination holds ignored files (${shown}${collisions.length > 10 ? ", ..." : ""}). Move or remove them in the destination, or drop them from the task, then merge again; neither copy was changed.`,
          };
        }
        const countOut = pinnedGit(this.checkoutRoot, ["rev-list", "--count", "--end-of-options", `HEAD..${tip}`]).stdout.trim();
        const commitCount = Number(countOut);
        if (!countOut || !Number.isSafeInteger(commitCount) || commitCount < 0) throw new Error("Cannot count task commits.");

        // 2. Merge the prepared commit into the active branch of the originating checkout.
        // On textual conflict, ALWAYS abort the merge so the user's checkout is NEVER left stuck in MERGING state!
        if (commitCount > 0) {
          try {
            pinnedGit(this.checkoutRoot, ["merge", "--no-ff", "-m", commitMessage, "--end-of-options", tip]);
          } catch (mergeErr: any) {
            // A MERGE_HEAD is ours only when it names the commit this attempt merged. Anything else is an operation the
            // operator started in the meantime: leave it exactly as it is.
            const mergeHeadFile = pinnedGit(this.checkoutRoot, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"]).stdout.trim();
            const mergeHead = fs.existsSync(mergeHeadFile) ? fs.readFileSync(mergeHeadFile, "utf8").trim() : undefined;
            if (mergeHead !== undefined && mergeHead !== tip) {
              return {
                success: false,
                code: "OPERATION_IN_PROGRESS",
                taskId,
                branch,
                commitsMerged: 0,
                error: `OPERATION_IN_PROGRESS: A merge you started appeared in the destination checkout while '${branch}' was being merged. It was left as it is; finish or abort it yourself, then merge again. Worktree '${worktreePath}' was preserved.`,
              };
            }
            const started = mergeHead !== undefined;
            if (!started) {
              return {
                success: false,
                code: "MERGE_FAILED",
                taskId,
                branch,
                commitsMerged: 0,
                error: `MERGE_FAILED: Merging '${branch}' failed before it changed the destination: ${printable(String(mergeErr?.stderr || mergeErr?.message || mergeErr)).trim()}. Worktree '${worktreePath}' was preserved.`,
              };
            }
            let conflictingFiles: string[] = [];
            try {
              const cf = pinnedGit(this.checkoutRoot, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim();
              if (cf) conflictingFiles = cf.split("\n").map((s) => s.trim()).filter(Boolean);
            } catch {}
            const abort = pinnedGit(this.checkoutRoot, ["merge", "--abort"], { allowFailure: true });
            const aborted = abort.status === 0 && !fs.existsSync(pinnedGit(this.checkoutRoot, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"]).stdout.trim());
            if (!aborted) {
              return {
                success: false,
                ...(conflictingFiles.length ? { conflict: true, conflictingFiles } : {}),
                code: "MERGE_ABORT_FAILED",
                taskId,
                branch,
                commitsMerged: 0,
                error: `MERGE_ABORT_FAILED: Merging '${branch}' stopped${conflictingFiles.length ? ` with conflicts in: ${printable(conflictingFiles.join(", "))}` : ""} and the merge could not be aborted (${printable(abort.stderr.trim() || "MERGE_HEAD remains")}). The destination checkout may be mid-merge: inspect it and run \`git merge --abort\` yourself. Worktree '${worktreePath}' was preserved.`,
              };
            }
            if (!conflictingFiles.length) {
              return {
                success: false,
                code: "MERGE_FAILED",
                taskId,
                branch,
                commitsMerged: 0,
                error: `MERGE_FAILED: Merging '${branch}' stopped without a conflict (${printable(String(mergeErr?.stderr || mergeErr?.message || mergeErr)).trim()}); the merge was aborted. Worktree '${worktreePath}' was preserved.`,
              };
            }
            return {
              success: false,
              conflict: true,
              code: "MERGE_CONFLICT",
              taskId,
              branch,
              commitsMerged: 0,
              conflictingFiles,
              ...(options?.expectedDestinationHead ? { expectedDestinationHead: options.expectedDestinationHead } : {}),
              ...(currentDestinationHead ? { currentDestinationHead } : {}),
              ...(patchSummary ? { patchSummary } : {}),
              error: `MERGE_CONFLICT: Merging '${branch}' conflicted in: ${conflictingFiles.join(", ")}. Merge aborted cleanly; destination checkout is untouched and worktree '${worktreePath}' was preserved for resolution.`,
            };
          }
        }

        // 3. Remove worktree and delete branch only once the prepared task commit is part of the destination.
        const included = pinnedGit(this.checkoutRoot, ["merge-base", "--is-ancestor", tip, "HEAD"], { allowFailure: true });
        if (included.status !== 0) {
          return {
            success: false,
            code: "MERGE_NOT_INCLUDED",
            taskId,
            branch,
            commitsMerged: 0,
            error: `MERGE_NOT_INCLUDED: The task commit ${tip.slice(0, 12)} is not part of the destination after the merge; worktree '${worktreePath}' and branch '${branch}' were preserved.`,
          };
        }
        // The merge is done whatever happens next: a failed cleanup is reported next to it, never as its failure.
        const cleanup = this.discardWorktree(taskId);

        return {
          success: true,
          taskId,
          branch,
          commitsMerged: commitCount,
          ...(cleanup.success ? {} : { mergedTip: tip, cleanup: { complete: false as const, error: cleanup.error || "cleanup failed" } }),
          ...(patchSummary ? { patchSummary } : {}),
        };
      }, { locksDir: options?.locksDir });
    } catch (err: any) {
      return {
        success: false,
        taskId,
        branch,
        commitsMerged: 0,
        ...(err?.code ? { code: String(err.code) } : {}),
        error: err.stderr || err.message,
      };
    }
  }

  /**
   * What is left of a merge that already landed: `gone` (only the branch may remain), `same` (the checkout holds exactly
   * the merged tree, in its files and in its own index), `changed` (the files differ from it: new work), `staged` (the
   * files match but the checkout's index holds something else), or `unmerged` (the tip is not in the destination).
   */
  private mergedState(taskId: string, tip: string): "gone" | "same" | "changed" | "staged" | "unmerged" {
    const worktreePath = path.join(this.getWorktreesBaseDir(), taskId);
    const branch = `nexus/${taskId}`;
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tip)) return "unmerged";
    if (pinnedGit(this.checkoutRoot, ["merge-base", "--is-ancestor", tip, "HEAD"], { allowFailure: true }).status !== 0) return "unmerged";
    if (!fs.existsSync(worktreePath)) return "gone";
    if (this.untrustedWorktreeReason(worktreePath)) return "changed";
    let held: string;
    try {
      held = prepareTaskMerge(worktreePath, branch, pinnedGit(this.checkoutRoot, ["rev-parse", "--verify", "HEAD"]).stdout.trim()).tree;
    } catch {
      return "changed";
    }
    const tipTree = pinnedGit(this.checkoutRoot, ["rev-parse", "--verify", `${tip}^{tree}`]).stdout.trim();
    if (held !== tipTree) return "changed";
    // The snapshot above stages everything in a private copy; the checkout's own index must hold nothing the merge did
    // not take: every path where it differs from the merged tree must still match the task branch's own head.
    const differing = (against: string): Set<string> | undefined => {
      const out = pinnedGit(worktreePath, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--end-of-options", against], { allowFailure: true });
      return out.status === 0 ? new Set(out.stdout.split("\0").filter(Boolean)) : undefined;
    };
    const fromTip = differing(tipTree);
    const fromHead = differing("HEAD");
    if (!fromTip || !fromHead) return "staged";
    for (const file of fromTip) if (fromHead.has(file)) return "staged";
    return "same";
  }

  /** True when a cleanup retry for `tip` would discard nothing the merge did not take. */
  public holdsOnlyMergedTip(taskId: string, tip: string): boolean {
    const state = this.mergedState(taskId, tip);
    return state === "same" || state === "gone";
  }

  /**
   * Finishes the cleanup of a merge that already landed. Returns undefined when the checkout holds new work (the caller
   * treats that as a new merge); a refusal keeps the checkout and branch exactly as they are.
   */
  private finishMergedCleanup(taskId: string, tip: string): WorktreeMergeResult | undefined {
    const branch = `nexus/${taskId}`;
    const state = this.mergedState(taskId, tip);
    if (state === "unmerged" || state === "changed") return undefined;
    const refuse = (code: string, error: string): WorktreeMergeResult => ({ success: false, code, taskId, branch, commitsMerged: 0, error: `${code}: ${error}` });
    if (state === "staged") {
      return refuse("CHECKOUT_INDEX_CHANGED", `The index of worktree '${taskId}' holds changes the merge did not take. Commit or unstage them, then merge again; nothing was removed.`);
    }
    let cleanup: { success: boolean; error?: string };
    if (state === "same") {
      cleanup = this.discardWorktree(taskId);
    } else {
      const head = pinnedGit(this.gitRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFailure: true });
      if (head.status === 0) {
        // The branch may have moved since the merge: delete it only while everything on it is in the destination.
        if (pinnedGit(this.checkoutRoot, ["merge-base", "--is-ancestor", head.stdout.trim(), "HEAD"], { allowFailure: true }).status !== 0) {
          return refuse("BRANCH_NOT_MERGED", `Branch '${branch}' holds commits that are not in the destination, so it was kept. Merge or delete it yourself.`);
        }
        try {
          pinnedGit(this.gitRoot, ["branch", "-D", "--", branch]);
        } catch (err) {
          return { success: true, taskId, branch, commitsMerged: 0, mergedTip: tip, cleanup: { complete: false as const, error: `Deleting branch ${printable(branch)} failed: ${String(err)}` } };
        }
      }
      cleanup = { success: true };
    }
    return {
      success: true,
      taskId,
      branch,
      commitsMerged: 0,
      ...(cleanup.success ? {} : { mergedTip: tip, cleanup: { complete: false as const, error: cleanup.error || "cleanup failed" } }),
    };
  }

  /**
   * Completely destroys an ephemeral worktree without affecting the main working tree.
   */
  public discardWorktree(taskId: string): { success: boolean; error?: string; checkoutRemoved?: true } {
    const worktreePath = path.join(this.getWorktreesBaseDir(), taskId);
    const branch = `nexus/${taskId}`;

    try {
      const entry = openRepo(this.gitRoot).entries.find(item => item.path === worktreePath);
      if (!entry || entry.isMain || entry.branch !== branch || !this.isLinkedWorktree(worktreePath)) {
        return { success: false, error: `Cannot discard: expected a registered task checkout on ${printable(branch)}.` };
      }

      // A single --force permits dirty task files but respects Git's worktree lock.
      // Never bypass a refusal or prune unrelated, temporarily unavailable checkouts.
      pinnedGit(this.gitRoot, ["worktree", "remove", "--force", "--end-of-options", worktreePath]);
      try {
        pinnedGit(this.gitRoot, ["branch", "-D", "--", branch]);
      } catch (err) {
        return {
          success: false,
          checkoutRemoved: true,
          error: `Task checkout removed, but deleting branch ${printable(branch)} failed: ${String(err)}`,
        };
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Computes candidate identity for a given worktree task.
   */
  public getCandidateIdentity(taskId: string, tracker?: CandidateTracker): CandidateIdentity {
    const worktreePath = path.join(this.getWorktreesBaseDir(), taskId);
    const t = tracker || new CandidateTracker();
    return t.computeCandidateIdentitySync(worktreePath);
  }
}

/**
 * Prepare the exact working tree using a private copy of the task index.
 * The new commit becomes reachable through the destination merge. Until
 * that succeeds, neither the task branch nor its index needs to change.
 * Omitting the message requests a read-only destination-drift preview.
 */
function prepareTaskMerge(dir: string, branch: string, destination: string, message?: string): { tip: string; patchSummary: string; tree: string } {
  const ref = pinnedGit(dir, ["symbolic-ref", "--quiet", "HEAD"]).stdout.trim();
  if (ref !== `refs/heads/${branch}`) throw new Error("The task worktree is no longer on its original branch.");
  const head = pinnedGit(dir, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  const base = pinnedGit(dir, ["merge-base", destination, head]).stdout.trim();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-task-merge-"));
  try {
    const env: Record<string, string> = { GIT_INDEX_FILE: path.join(scratch, "index") };
    if (message === undefined) {
      const objects = pinnedGit(dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).stdout.trimEnd();
      env.GIT_OBJECT_DIRECTORY = path.join(scratch, "objects");
      fs.mkdirSync(env.GIT_OBJECT_DIRECTORY);
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects);
    }
    const index = pinnedGit(dir, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).stdout.trimEnd();
    // Stat before the copy: the timestamp must describe the bytes copied, never a later rewrite of the index.
    const indexStat = fs.statSync(index);
    fs.copyFileSync(index, env.GIT_INDEX_FILE, fs.constants.COPYFILE_EXCL);
    // Git trusts a file's recorded stat data only when the file is older than the index. A copy stamped "now" would
    // make an edit that shares the recorded timestamp (same size, same clock tick) look unchanged and drop it from the
    // commit. Keep the original timestamp, rounded down so ties still count as ties.
    const indexTime = (indexStat.mtimeMs - 2) / 1000;
    fs.utimesSync(env.GIT_INDEX_FILE, indexTime, indexTime);
    const run = (args: string[]) => pinnedGit(dir, args, { env }).stdout.trim();
    const dirty = run(["status", "--porcelain"]).length > 0;
    if (dirty) run(["add", "-A"]);
    const tree = run(["write-tree"]);
    const patchSummary = run(["diff", "--stat", "--end-of-options", base, tree]);
    if (message === undefined || !dirty) return { tip: head, patchSummary, tree };
    if (!message.trim()) throw new Error("Cannot prepare a task commit with an empty message.");
    if (tree === run(["rev-parse", "HEAD^{tree}"])) {
      throw new Error("No working changes to commit. Resolve the staged task changes before merging.");
    }
    // commit-tree needs an explicit -S even when commit.gpgSign is set.
    const signing = pinnedGit(dir, ["config", "--bool", "--get", "commit.gpgSign"], { allowFailure: true });
    if (signing.status !== 0 && signing.status !== 1) throw new Error("Cannot read task commit signing policy.");
    const sign = signing.stdout.trim() === "true" ? ["-S"] : [];
    const tip = run(["commit-tree", tree, "-p", head, ...sign, "-m", message]);
    return { tip, patchSummary, tree };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

const MAX_FORK_UNTRACKED_FILES = 2_000;
const MAX_FORK_SNAPSHOT_BYTES = 64 * 1024 * 1024;

/** Copy only Git-reported, non-ignored untracked leaf files without following source or destination links. */
function copyForkUntrackedFiles(sourceRoot: string, targetRoot: string, nulList: string, trackedBytes = 0): void {
  const files = nulList.split("\0").filter(Boolean);
  if (files.length > MAX_FORK_UNTRACKED_FILES) {
    throw new Error(`more than ${MAX_FORK_UNTRACKED_FILES} untracked files would need copying; commit, ignore, or reduce them before forking`);
  }
  let bytes = trackedBytes;
  for (const relative of files) {
    if (relative.includes("\uFFFD") || path.isAbsolute(relative) || relative.split("/").some((part) => part === ".." || part === "." || part === "")) {
      throw new Error("an untracked path cannot be copied safely");
    }
    const source = path.resolve(sourceRoot, relative);
    const target = path.resolve(targetRoot, relative);
    const sourceRelative = path.relative(sourceRoot, source);
    const targetRelative = path.relative(targetRoot, target);
    if (sourceRelative.startsWith(`..${path.sep}`) || sourceRelative === ".." || path.isAbsolute(sourceRelative)
      || targetRelative.startsWith(`..${path.sep}`) || targetRelative === ".." || path.isAbsolute(targetRelative)) {
      throw new Error("an untracked path resolves outside its worktree");
    }

    const sourceStat = fs.lstatSync(source);
    if (!sourceStat.isFile() && !sourceStat.isSymbolicLink()) {
      throw new Error(`untracked path ${relative} is not a regular file or symlink`);
    }
    const linkTarget = sourceStat.isSymbolicLink() ? fs.readlinkSync(source, { encoding: "buffer" }) : undefined;
    bytes += linkTarget?.length ?? sourceStat.size;
    if (bytes > MAX_FORK_SNAPSHOT_BYTES) {
      throw new Error(`the tracked and untracked workspace snapshot exceeds the ${MAX_FORK_SNAPSHOT_BYTES} byte fork limit; commit, ignore, or reduce files before forking`);
    }

    const parts = relative.split("/");
    let parent = targetRoot;
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part);
      try {
        const st = fs.lstatSync(parent);
        if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`destination parent for ${relative} is not a plain directory`);
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err;
        fs.mkdirSync(parent, { mode: 0o700 });
      }
    }
    if (fs.existsSync(target) || (() => { try { fs.lstatSync(target); return true; } catch { return false; } })()) {
      throw new Error(`untracked path ${relative} already exists in the fork checkout`);
    }
    if (linkTarget) {
      fs.symlinkSync(linkTarget, target);
    } else {
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(target, sourceStat.mode & 0o777);
    }
  }
}

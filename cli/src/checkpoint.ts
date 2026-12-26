import * as fs from "node:fs";
import { echoInput } from "./core/echo_input.js";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { envWithoutConfiguredHooks } from "./core/git_hook_guard.js";
import { nestedRepositoryReason, printable, UntrustedCheckoutError } from "./worktrunk/git.js";
import crypto from "node:crypto";
import {
  assertNoSensitivePersistenceContent,
  redactDiagnosticForOutput,
  redactForPersistence,
  SensitivePersistenceError,
} from "./core/persistence_protection.js";
import { createExclusivePrivateDir, ensurePrivateDir, fsyncDirectoryDurably, writePrivateFile } from "./core/durable_file.js";

interface SnapshotEntry {
  kind: "file" | "symlink";
  sha256: string;
}

interface SnapshotManifest {
  entries: Record<string, SnapshotEntry>;
  git?: { source: "head" | "stash"; worktree: string; index: string };
}

export interface CheckpointInfo {
  schemaVersion?: 1;
  snapshotManifest?: SnapshotManifest;
  id: string;
  name: string;
  timestamp: string;
  workspace?: string;
  gitRef?: string;
  snapshotDir?: string;
  allowSensitive?: boolean;
  untrackedFiles?: string[];
  untrackedFileModes?: Record<string, number>;
  files?: Array<{ path: string; content: string }>;
  /** Present together on checkpoints owned by a turn. An empty list owns no paths. */
  turnId?: string;
  turnPaths?: string[];
}

function validTurnPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes(String.fromCharCode(0)) &&
    !value.includes(String.fromCharCode(92)) && !value.startsWith("/") && !/^[A-Za-z]:/.test(value) &&
    path.posix.normalize(value) === value && value !== "." && value !== ".." &&
    !value.startsWith("../") && !value.split("/").includes(".git");
}

function gitNulEntries(output: Buffer): Buffer[] {
  const entries: Buffer[] = [];
  let start = 0;
  for (let end = output.indexOf(0); end !== -1; end = output.indexOf(0, start)) {
    if (end > start) entries.push(output.subarray(start, end));
    start = end + 1;
  }
  if (start < output.length) entries.push(output.subarray(start));
  for (const entry of entries) {
    const decoded = entry.toString("utf8");
    if (!Buffer.from(decoded, "utf8").equals(entry)) {
      throw new GitPathEncodingError();
    }
  }
  return entries;
}

function isGitPathIgnored(workspace: string, relativePath: string, env?: NodeJS.ProcessEnv): boolean {
  const escapedPathspec = `./${relativePath.replace(/[\\*?\[\]]/g, (character) => `\\${character}`)}`;
  try {
    execFileSync("git", ["-c", "core.fsmonitor=false", "check-ignore", "--no-index", "-q", "--", escapedPathspec], {
      cwd: workspace,
      stdio: "ignore",
      env,
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException & { status?: number })?.status === 1) return false;
    throw error;
  }
}

function stripGitLineEnding(value: string): string {
  return value.endsWith("\n") ? value.slice(0, -1) : value;
}

class GitPathEncodingError extends Error {
  constructor() {
    super("Checkpoint cannot safely process Git paths that are not valid UTF-8");
    this.name = "GitPathEncodingError";
  }
}

const NESTED_GIT_REPOSITORY_ERROR = "Checkpoint destination parent is a nested Git repository";

function lstatOrAbsent(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

class GitIndexLockError extends Error {
  constructor() {
    super("Git index lock exists; check for an active Git operation before deciding whether the lock is stale.");
    this.name = "GitIndexLockError";
  }
}

class GitIndexLockCheckError extends Error {
  constructor() {
    super("Could not inspect the Git index lock; checkpoint creation stopped without changing Git state.");
    this.name = "GitIndexLockCheckError";
  }
}

export const DEFAULT_CHECKPOINT_KEEP = 20;

export type PruneKeepArgs = { ok: true; keep: number | undefined } | { ok: false; error: string };

/** Whether `value` is a count `pruneCheckpoints` may act on: a non-negative safe integer. */
export function isValidPruneKeep(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Parse the words after `/checkpoint prune`. No word means "use the default"; a word must be a whole number of
 * checkpoints to keep, and nothing else is accepted, so a typo can never be read as "keep none".
 */
export function parsePruneKeepArgs(args: readonly string[]): PruneKeepArgs {
  const usage = "Usage: /checkpoint prune [keep-count]";
  if (args.length > 1) return { ok: false, error: `Invalid arguments: expected at most one keep count, got ${args.length}: ${echoInput(args.join(" "))}. ${usage}` };
  if (args.length === 0) return { ok: true, keep: undefined };
  const keep = /^\d+$/.test(args[0]) ? Number(args[0]) : NaN;
  if (!isValidPruneKeep(keep)) {
    return { ok: false, error: `Invalid keep count ${echoInput(args[0])}: expected a whole number from 0 to ${Number.MAX_SAFE_INTEGER}. ${usage}` };
  }
  return { ok: true, keep };
}

export class CheckpointManager {
  private workspace: string;
  private checkpointDir: string;
  private isGit: boolean = false;
  private repositoryRootCache: string | undefined;
  private workspacePrefixCache: string | undefined;
  /** Set only while restore runs Git, so inspection commands use the same hook suppression as the mutation. */
  private hookSuppression?: NodeJS.ProcessEnv;

  constructor(workspace: string) {
    this.workspace = path.resolve(workspace);
    const hash = crypto.createHash("sha256").update(this.workspace).digest("hex").slice(0, 12);
    this.checkpointDir = path.join(os.homedir(), ".nexus", "checkpoints", hash);
    ensurePrivateDir(this.checkpointDir);
    this.checkGit();
  }

  private checkGit(): void {
    try {
      execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: this.workspace, stdio: "ignore" });
      this.isGit = true;
    } catch {
      this.isGit = false;
    }
  }

  private gitRoot(): string {
    if (!this.repositoryRootCache) {
      this.repositoryRootCache = fs.realpathSync(stripGitLineEnding(execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: this.workspace,
        encoding: "utf8",
      })));
    }
    return this.repositoryRootCache;
  }

  private gitWorkspacePrefix(): string {
    if (this.workspacePrefixCache === undefined) {
      const prefix = stripGitLineEnding(execFileSync("git", ["rev-parse", "--show-prefix"], {
        cwd: this.workspace,
        encoding: "utf8",
      }));
      this.workspacePrefixCache = prefix.replace(/\\/g, "/");
    }
    return this.workspacePrefixCache;
  }

  private workspaceRelativeGitPath(gitPath: string): string | undefined {
    const prefix = this.gitWorkspacePrefix();
    if (!prefix) return gitPath;
    return gitPath.startsWith(prefix) ? gitPath.slice(prefix.length) : undefined;
  }

  private captureUntrackedFileModes(relativePaths: string[], sourceRoot: string): Record<string, number> {
    const modes: Record<string, number> = Object.create(null);
    for (const relativePath of relativePaths) {
      const stat = fs.lstatSync(path.join(sourceRoot, relativePath));
      if (stat.isFile()) modes[relativePath] = stat.mode & 0o777;
    }
    return modes;
  }

  private assertNoActiveGitOperation(): void {
    const markers = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"];
    for (const marker of markers) {
      const gitPath = stripGitLineEnding(execFileSync("git", ["rev-parse", "--git-path", marker], {
        cwd: this.workspace,
        encoding: "utf8",
        env: this.hookSuppression,
      }));
      const absolutePath = path.isAbsolute(gitPath) ? gitPath : path.resolve(this.workspace, gitPath);
      if (lstatOrAbsent(absolutePath)) {
        throw new Error("Checkpoint cannot restore while Git operation state is present; workspace was not changed");
      }
    }
  }

  private assertNoIgnoredAddedPaths(relativePaths: string[]): void {
    for (const relativePath of relativePaths) {
      const target = lstatOrAbsent(path.join(this.workspace, relativePath));
      // removeTrackedDeletions never removes a directory target, preserving
      // ignored descendants while the checkpoint's file deletion remains absent.
      if (target?.isDirectory() && !target.isSymbolicLink()) continue;
      // restore's tracked-deletion cleanup deliberately skips targets beneath
      // a missing, non-directory, or symlinked parent. Git check-ignore cannot
      // inspect such a path reliably (and may follow external links), so there
      // is no ignored target that this restore could remove in that case.
      let parent = this.workspace;
      let blocked = false;
      for (const component of relativePath.split("/").slice(0, -1)) {
        parent = path.join(parent, component);
        const stat = lstatOrAbsent(parent);
        if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      let ignored: boolean;
      try {
        ignored = isGitPathIgnored(this.workspace, relativePath, this.hookSuppression);
      } catch {
        throw new Error("Checkpoint could not verify whether a staged addition is ignored; workspace was not changed");
      }
      if (ignored) throw new Error("Checkpoint restore refuses to remove a staged addition ignored by current Git rules (untracked collision); workspace was not changed");
    }
  }

  private snapshotTrees(ref: string, source: "head" | "stash"): NonNullable<SnapshotManifest["git"]> {
    // A clean HEAD can itself be a merge. Only stash create assigns index
    // semantics to the second parent.
    const specs = [`${ref}^{tree}`];
    if (source === "stash") specs.push(`${ref}^2^{tree}`);
    const [worktree, index = worktree] = execFileSync("git", ["rev-parse", ...specs], {
      cwd: this.workspace, encoding: "utf8", env: this.hookSuppression,
    }).trim().split(/\r?\n/);
    return { source, worktree, index };
  }

  private restoreGitIndex(gitRef: string, hookGuardEnv: NodeJS.ProcessEnv): void {
    const prefix = this.gitWorkspacePrefix();
    const repositoryRoot = this.gitRoot();
    if (!prefix) {
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "read-tree", gitRef], {
        cwd: repositoryRoot,
        stdio: "ignore",
        env: hookGuardEnv,
      });
      return;
    }

    // Build the checkpoint index separately, then replace only entries owned
    // by this workspace in the real index. A whole-tree read-tree would also
    // reset staged changes belonging to sibling workspaces in the repository.
    const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-index-"));
    try {
      const targetIndex = path.join(temporaryDir, "index");
      const targetEnv = { ...hookGuardEnv, GIT_INDEX_FILE: targetIndex };
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "read-tree", gitRef], {
        cwd: repositoryRoot,
        stdio: "ignore",
        env: targetEnv,
      });

      const workspacePathspec = prefix ? [`:(top,literal)${prefix.slice(0, -1)}`] : [];
      const indexPaths = ["-c", "core.fsmonitor=false", "ls-files", "--stage", "-z", "--full-name", ...(workspacePathspec.length ? ["--", ...workspacePathspec] : [])];
      const targetEntries = execFileSync("git", indexPaths, {
        cwd: repositoryRoot,
        env: targetEnv,
        maxBuffer: 64 * 1024 * 1024,
      });
      const currentEntries = execFileSync("git", indexPaths, {
        cwd: repositoryRoot,
        env: hookGuardEnv,
        maxBuffer: 64 * 1024 * 1024,
      });
      const prefixBytes = Buffer.from(prefix);
      const parseEntries = (entries: Buffer): Array<{ metadata: Buffer; filePath: Buffer }> =>
        entries.toString("binary").split("\0").filter(Boolean).map((entry) => {
          const separator = entry.indexOf("\t");
          if (separator < 0) throw new Error("Git returned a malformed index entry");
          return {
            metadata: Buffer.from(entry.slice(0, separator), "binary"),
            filePath: Buffer.from(entry.slice(separator + 1), "binary"),
          };
        });
      const inWorkspace = (filePath: Buffer): boolean => filePath.subarray(0, prefixBytes.length).equals(prefixBytes);
      const target = parseEntries(targetEntries).filter(({ filePath }) => inWorkspace(filePath));
      const current = parseEntries(currentEntries).filter(({ filePath }) => inWorkspace(filePath));
      const indexInfo: Buffer[] = [];

      for (const { metadata, filePath } of current) {
        const [, objectId, stage] = metadata.toString("ascii").split(" ");
        if (!objectId || !stage) throw new Error("Git returned an incomplete index entry");
        indexInfo.push(Buffer.from(`0 ${"0".repeat(objectId.length)} ${stage}\t`, "ascii"), filePath, Buffer.from("\0"));
      }
      for (const { metadata, filePath } of target) {
        indexInfo.push(metadata, Buffer.from("\t"), filePath, Buffer.from("\0"));
      }

      if (indexInfo.length > 0) {
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "update-index", "-z", "--index-info"], {
          cwd: repositoryRoot,
          input: Buffer.concat(indexInfo),
          stdio: ["pipe", "ignore", "pipe"],
          env: hookGuardEnv,
        });
      }
    } finally {
      fs.rmSync(temporaryDir, { recursive: true, force: true });
    }
  }

  private gitIndexLockExists(): boolean {
    let lockPath: string;
    try {
      lockPath = execFileSync("git", ["rev-parse", "--git-path", "index.lock"], {
        cwd: this.workspace,
        encoding: "utf-8",
      });
      lockPath = stripGitLineEnding(lockPath);
    } catch {
      throw new GitIndexLockCheckError();
    }
    if (!lockPath) throw new GitIndexLockCheckError();

    const absoluteLockPath = path.isAbsolute(lockPath) ? lockPath : path.resolve(this.workspace, lockPath);
    try {
      // lstat observes dangling symlinks too. Any directory entry at Git's lock
      // path can prevent Git from creating its lock, so it must stop checkpointing.
      fs.lstatSync(absoluteLockPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new GitIndexLockCheckError();
    }
  }

  private assertGitIndexUnlocked(): void {
    if (this.gitIndexLockExists()) throw new GitIndexLockError();
  }

  private copyDirFiltered(src: string, dest: string, allowSensitive = false): void {
    ensurePrivateDir(dest);
    const ignored = new Set(["node_modules", ".git", "target", "dist", ".nexus", ".next", ".cache"]);
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      if (ignored.has(entry.name)) continue;
      if (!allowSensitive) assertNoSensitivePersistenceContent(entry.name, "checkpoint");
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        this.copyDirFiltered(srcPath, destPath, allowSensitive);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(srcPath);
        if (!allowSensitive) assertNoSensitivePersistenceContent(content.toString("utf8"), "checkpoint");
        writePrivateFile(destPath, content);
      }
    }
  }

  private assertGitChangesSafe(allowSensitive: boolean): void {
    const gitRoot = this.gitRoot();
    const changedPaths = gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "diff", "--no-renames", "--name-only", "-z", "HEAD"], {
      cwd: gitRoot,
      encoding: "buffer",
    })).map((entry) => entry.toString("utf8")).flatMap((gitPath) => {
      const relativePath = this.workspaceRelativeGitPath(gitPath);
      return relativePath ? [relativePath] : [];
    });
    const changedPathByRootPath = new Map(changedPaths.map((relativePath) => [
      Buffer.from(`${this.gitWorkspacePrefix()}${relativePath}`, "utf8").toString("hex"),
      relativePath,
    ]));
    const indexEntriesByPath = new Map<string, Array<{ mode: string; objectId: string; stage: string }>>();
    const rawIndex = execFileSync("git", ["-c", "core.fsmonitor=false", "ls-files", "--stage", "--full-name", "-z"], {
      cwd: gitRoot,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
    });
    for (const entry of gitNulEntries(rawIndex)) {
      const tab = entry.indexOf("\t");
      if (tab < 0) throw new Error("Checkpoint could not verify protected Git index state");
      const relativePath = changedPathByRootPath.get(entry.subarray(tab + 1).toString("hex"));
      if (relativePath === undefined) continue;
      const [mode, objectId, stage] = entry.subarray(0, tab).toString("ascii").split(" ");
      const existing = indexEntriesByPath.get(relativePath) ?? [];
      existing.push({ mode, objectId, stage });
      indexEntriesByPath.set(relativePath, existing);
    }
    for (const relativePath of changedPaths) {
      if (!allowSensitive) this.assertSnapshotTextSafe(relativePath);
      const indexEntries = indexEntriesByPath.get(relativePath) ?? [];
      if (indexEntries.length === 0) continue;
      if (indexEntries.length !== 1 || indexEntries[0].stage !== "0") {
        throw new Error("Checkpoint could not verify protected Git index state");
      }
      const { mode, objectId } = indexEntries[0];
      const indexed = execFileSync("git", ["-c", "core.fsmonitor=false", "cat-file", "blob", objectId], {
        cwd: gitRoot,
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (!allowSensitive) {
        if (mode === "120000") this.assertSnapshotTextSafe(indexed.toString("utf8"));
        else assertNoSensitivePersistenceContent(indexed.toString("utf8"), "checkpoint");
      }

      const worktreePath = path.join(this.workspace, relativePath);
      let ancestor = this.workspace;
      let unsafeParent = false;
      for (const component of relativePath.split("/").slice(0, -1)) {
        ancestor = path.join(ancestor, component);
        const parentStat = lstatOrAbsent(ancestor);
        if (!parentStat || !parentStat.isDirectory() || parentStat.isSymbolicLink()) {
          unsafeParent = true;
          break;
        }
      }
      if (unsafeParent) continue;
      const stat = lstatOrAbsent(worktreePath);
      if (stat?.isSymbolicLink()) {
        if (!allowSensitive) this.assertSnapshotTextSafe(fs.readlinkSync(worktreePath));
      } else if (stat?.isFile()) {
        if (!allowSensitive) assertNoSensitivePersistenceContent(fs.readFileSync(worktreePath, "utf8"), "checkpoint");
      }
    }
  }

  private gitUntrackedPaths(includeIgnored = false): string[] {
    const paths = gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "ls-files", "--others", "--full-name", ...(includeIgnored ? [] : ["--exclude-standard"]), "-z"], {
      cwd: this.workspace,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      env: this.hookSuppression,
    })).map((entry) => entry.toString("utf8"));
    return paths.flatMap((gitPath) => {
      const relativePath = this.workspaceRelativeGitPath(gitPath);
      return relativePath ? [relativePath] : [];
    });
  }

  private assertSnapshotTextSafe(value: string): void {
    assertNoSensitivePersistenceContent(value, "checkpoint");
    for (const component of value.split(/[\\/]/)) assertNoSensitivePersistenceContent(component, "checkpoint");
  }

  private assertUntrackedEntriesSafe(relativePaths: string[], sourceRoot: string, allowSensitive: boolean): void {
    for (const relativePath of relativePaths) {
      const sourcePath = path.join(sourceRoot, relativePath);
      const stat = fs.lstatSync(sourcePath);
      if (!allowSensitive) this.assertSnapshotTextSafe(relativePath);
      if (stat.isSymbolicLink()) {
        if (!allowSensitive) this.assertSnapshotTextSafe(fs.readlinkSync(sourcePath));
      } else if (stat.isFile()) {
        if (!allowSensitive) assertNoSensitivePersistenceContent(fs.readFileSync(sourcePath, "utf8"), "checkpoint");
      } else {
        throw new Error("Checkpoint untracked entries must be regular files or symbolic links");
      }
    }
  }

  private assertNoNestedGitRepositoryAncestors(
    relativePaths: string[],
    targetRoot: string,
    allowExternalSymlinkAncestors = false,
  ): void {
    const root = fs.realpathSync(targetRoot);
    for (const relativePath of relativePaths) {
      const destination = path.resolve(root, relativePath);
      const relativeDestination = path.relative(root, destination);
      if (!relativeDestination || relativeDestination === ".." || relativeDestination.startsWith(`..${path.sep}`) || path.isAbsolute(relativeDestination)) {
        throw new Error("Checkpoint destination path escapes the workspace");
      }
      const relativeParent = path.dirname(relativeDestination);
      const parentComponents = relativeParent === "." ? [] : relativeParent.split(path.sep);
      const destinationStat = lstatOrAbsent(destination);
      // A directory at the exact destination can itself be a repository, for
      // example when an untracked checkpoint file was replaced by a bare repo.
      // Include that leaf only when it is currently a directory; ordinary file
      // destinations still need only their parents checked.
      const components = destinationStat?.isDirectory()
        ? [...parentComponents, path.basename(relativeDestination)]
        : parentComponents;
      let parent = root;
      for (const component of components) {
        parent = path.join(parent, component);
        const stat = lstatOrAbsent(parent);
        if (!stat) break;
        if (stat.isSymbolicLink()) {
          if (allowExternalSymlinkAncestors) {
            try {
              const resolvedParent = fs.realpathSync(parent);
              if (resolvedParent !== root && !resolvedParent.startsWith(root + path.sep)) break;
            } catch {
              // Deletion cleanup already skips dangling or inaccessible parents.
              break;
            }
          }
          throw new Error("Checkpoint destination parent is a symbolic link");
        }
        if (!stat.isDirectory()) break;
        const dotGit = lstatOrAbsent(path.join(parent, ".git"));
        const bareHead = lstatOrAbsent(path.join(parent, "HEAD"));
        const bareConfig = lstatOrAbsent(path.join(parent, "config"));
        const bareObjects = lstatOrAbsent(path.join(parent, "objects"));
        const bareRefs = lstatOrAbsent(path.join(parent, "refs"));
        if (dotGit) {
          throw new Error("Checkpoint destination parent is a nested Git repository");
        }

        // Probe a private, bounded snapshot instead of asking Git to inspect
        // the destination. The destination config may be a FIFO, may change
        // during inspection, or may include an external file. Ordinary source
        // directories named `HEAD`, `config`, `objects`, or `refs` remain
        // valid unless Git recognizes their safe snapshot as a repository.
        if (bareHead && (bareConfig || bareObjects || bareRefs)) {
          const nestedRepositoryError = NESTED_GIT_REPOSITORY_ERROR;
          if (!bareHead.isFile() || !bareConfig?.isFile() || bareHead.size > 4096 || bareConfig.size > 1024 * 1024) {
            throw new Error(nestedRepositoryError);
          }
          if ((bareObjects && !bareObjects.isDirectory()) || (bareRefs && !bareRefs.isDirectory())) {
            throw new Error(nestedRepositoryError);
          }

          const readBoundedRegularFile = (filePath: string, expected: fs.Stats, maxBytes: number): Buffer => {
            const noFollow = fs.constants.O_NOFOLLOW ?? 0;
            const nonBlocking = fs.constants.O_NONBLOCK ?? 0;
            const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow | nonBlocking);
            try {
              const opened = fs.fstatSync(fd);
              if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size > maxBytes) {
                throw new Error(nestedRepositoryError);
              }
              const content = Buffer.alloc(opened.size);
              let offset = 0;
              while (offset < content.length) {
                const count = fs.readSync(fd, content, offset, content.length - offset, offset);
                if (count === 0) throw new Error(nestedRepositoryError);
                offset += count;
              }
              const afterRead = fs.fstatSync(fd);
              if (afterRead.size !== opened.size || afterRead.mtimeMs !== opened.mtimeMs) {
                throw new Error(nestedRepositoryError);
              }
              return content;
            } finally {
              fs.closeSync(fd);
            }
          };

          let headSnapshot: Buffer;
          let configSnapshot: Buffer;
          try {
            headSnapshot = readBoundedRegularFile(path.join(parent, "HEAD"), bareHead, 4096);
            configSnapshot = readBoundedRegularFile(path.join(parent, "config"), bareConfig, 1024 * 1024);
          } catch {
            throw new Error(nestedRepositoryError);
          }
          const configText = configSnapshot.toString("utf8");
          if (/^\s*\[\s*include(?:\s|\]|if(?:\s|\]))/im.test(configText)) {
            throw new Error(nestedRepositoryError);
          }

          const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-git-probe-"));
          try {
            const probeConfig = path.join(probeRoot, "config");
            writePrivateFile(path.join(probeRoot, "HEAD"), headSnapshot, { mode: 0o600 });
            writePrivateFile(probeConfig, configSnapshot, { mode: 0o600 });
            ensurePrivateDir(path.join(probeRoot, "objects"));
            ensurePrivateDir(path.join(probeRoot, "refs"));

            const gitProbeEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
            for (const key of Object.keys(gitProbeEnv)) {
              if (key.startsWith("GIT_") && key !== "GIT_CONFIG_NOSYSTEM" && key !== "GIT_CONFIG_GLOBAL") delete gitProbeEnv[key];
            }
            try {
              const discoveredGitDir = stripGitLineEnding(execFileSync("git", ["-C", probeRoot, "rev-parse", "--absolute-git-dir"], {
                cwd: root,
                encoding: "utf8",
                env: gitProbeEnv,
                maxBuffer: 1024 * 1024,
                timeout: 2000,
                stdio: ["ignore", "pipe", "ignore"],
              }));
              if (fs.realpathSync(discoveredGitDir) === fs.realpathSync(probeRoot)) {
                throw new Error(nestedRepositoryError);
              }
            } catch (error) {
              if (error instanceof Error && error.message === nestedRepositoryError) throw error;
              const status = (error as NodeJS.ErrnoException & { status?: number })?.status;
              if (status !== 128) throw new Error("Checkpoint could not verify nested Git repository state");
            }

            try {
              const configuredBare = execFileSync("git", ["config", "--no-includes", "--file", probeConfig, "--type=bool", "--get", "core.bare"], {
                cwd: root,
                encoding: "utf8",
                env: gitProbeEnv,
                maxBuffer: 1024 * 1024,
                timeout: 2000,
                stdio: ["ignore", "pipe", "ignore"],
              }).trim();
              if (configuredBare === "true") throw new Error(nestedRepositoryError);
            } catch (error) {
              if (error instanceof Error && error.message === nestedRepositoryError) throw error;
              const status = (error as NodeJS.ErrnoException & { status?: number })?.status;
              if (status !== 1) throw new Error("Checkpoint destination has an invalid Git configuration");
            }
          } finally {
            fs.rmSync(probeRoot, { recursive: true, force: true });
          }
        }
      }
    }
  }

  private assertUntrackedDestinationSafe(relativePaths: string[], targetRoot: string): void {
    this.assertNoNestedGitRepositoryAncestors(relativePaths, targetRoot);
    const root = fs.realpathSync(targetRoot);
    for (const relativePath of relativePaths) {
      const destination = path.resolve(root, relativePath);
      const relativeDestination = path.relative(root, destination);
      const relativeParent = path.dirname(relativeDestination);
      let parent = root;
      for (const component of relativeParent === "." ? [] : relativeParent.split(path.sep)) {
        parent = path.join(parent, component);
        const stat = lstatOrAbsent(parent);
        if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
          throw new Error("Checkpoint destination parent is not a real directory");
        }
      }
    }
  }

  private copyUntrackedEntries(
    relativePaths: string[],
    sourceRoot: string,
    targetRoot: string,
    allowSensitive: boolean,
    restoreModes?: Record<string, number>,
  ): void {
    ensurePrivateDir(targetRoot);
    for (const relativePath of relativePaths) {
      const sourcePath = path.join(sourceRoot, relativePath);
      const targetPath = path.join(targetRoot, relativePath);
      this.assertUntrackedDestinationSafe([relativePath], targetRoot);
      ensurePrivateDir(path.dirname(targetPath));
      this.assertUntrackedDestinationSafe([relativePath], targetRoot);
      const stat = fs.lstatSync(sourcePath);
      if (stat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(sourcePath);
        if (!allowSensitive) this.assertSnapshotTextSafe(linkTarget);
        if (lstatOrAbsent(targetPath)) fs.rmSync(targetPath, { force: true });
        fs.symlinkSync(linkTarget, targetPath);
      } else if (stat.isFile()) {
        const content = fs.readFileSync(sourcePath);
        if (!allowSensitive) assertNoSensitivePersistenceContent(content.toString("utf8"), "checkpoint");
        writePrivateFile(targetPath, content);
        const mode = restoreModes?.[relativePath];
        if (mode !== undefined) fs.chmodSync(targetPath, mode & 0o777);
      } else {
        throw new Error("Checkpoint untracked entries must be regular files or symbolic links");
      }
    }
  }

  private snapshotEntries(paths: string[], root: string): SnapshotManifest["entries"] {
    const entries: SnapshotManifest["entries"] = Object.create(null);
    for (const name of paths) {
      const file = path.join(root, name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error("Unexpected checkpoint snapshot type");
      const kind = stat.isFile() ? "file" : "symlink";
      const bytes = kind === "file" ? fs.readFileSync(file) : fs.readlinkSync(file, { encoding: "buffer" });
      entries[name] = { kind, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
    }
    return entries;
  }

  private assertUntrackedSnapshotSafe(relativePaths: string[], snapshotDir: string, allowSensitive: boolean, manifest?: SnapshotManifest): void {
    const root = fs.realpathSync(snapshotDir);
    for (const relativePath of relativePaths) {
      const parent = fs.realpathSync(path.dirname(path.join(root, relativePath)));
      if (parent !== root && !parent.startsWith(root + path.sep)) throw new Error("Checkpoint snapshot path escapes its root");
    }
    this.assertUntrackedEntriesSafe(relativePaths, root, allowSensitive);
    if (manifest) {
      const actual = this.snapshotEntries(relativePaths, root);
      for (const name of relativePaths) {
        const saved = manifest.entries[name];
        if (saved.kind !== actual[name].kind || saved.sha256 !== actual[name].sha256)
          throw new Error("Checkpoint snapshot integrity mismatch");
      }
    }
  }

  private assertLegacyUntrackedRestoreSafe(gitRef: string): void {
    const checkoutPaths = gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "ls-tree", "-r", "--name-only", "--full-tree", "-z", gitRef], {
      cwd: this.workspace,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      env: this.hookSuppression,
    })).map((entry) => entry.toString("utf8")).flatMap((gitPath) => {
      const relativePath = this.workspaceRelativeGitPath(gitPath);
      return relativePath ? [relativePath] : [];
    });
    const deletedPaths = gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "diff", "--no-renames", "--name-only", "--diff-filter=D", "-z", "HEAD", gitRef], {
      cwd: this.workspace,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      env: this.hookSuppression,
    })).map((entry) => entry.toString("utf8")).flatMap((gitPath) => {
      const relativePath = this.workspaceRelativeGitPath(gitPath);
      return relativePath ? [relativePath] : [];
    });
    const mutationPaths = new Set([...checkoutPaths, ...deletedPaths]);
    if (this.gitUntrackedPaths(true).some((relativePath) => {
      for (let candidate = relativePath; candidate && candidate !== "."; candidate = path.posix.dirname(candidate)) {
        if (mutationPaths.has(candidate)) return true;
      }
      return false;
    })) {
      throw new Error("Checkpoint legacy restore would overwrite or delete an uncaptured untracked file");
    }
  }

  private removeTrackedDeletions(gitRef: string, addedPaths: string[] = []): void {
    const deletedPaths = this.gitRefDeletedPaths(gitRef);
    const workspaceRoot = fs.realpathSync(this.workspace);
    for (const relativePath of new Set([...deletedPaths, ...addedPaths])) {
      const targetPath = path.join(workspaceRoot, relativePath);
      const relativeTarget = path.relative(workspaceRoot, targetPath);
      if (!relativeTarget || relativeTarget === ".." || relativeTarget.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTarget)) continue;
      let parent = workspaceRoot;
      let blocked = false;
      for (const component of path.dirname(relativeTarget).split(path.sep).filter((part) => part && part !== ".")) {
        parent = path.join(parent, component);
        const parentStat = lstatOrAbsent(parent);
        if (!parentStat || !parentStat.isDirectory() || parentStat.isSymbolicLink()) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      try {
        if (lstatOrAbsent(targetPath)?.isDirectory()) continue;
        fs.rmSync(targetPath, { force: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
    }
  }

  private gitRefDeletedPaths(gitRef: string): string[] {
    const paths = gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "diff", "--no-renames", "--name-only", "--diff-filter=D", "-z", "HEAD", gitRef], {
      cwd: this.gitRoot(),
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      env: this.hookSuppression,
    }));
    const decodedPaths = paths.map((entry) => entry.toString("utf8"));
    return decodedPaths.flatMap((gitPath) => {
      const relativePath = this.workspaceRelativeGitPath(gitPath);
      return relativePath ? [relativePath] : [];
    });
  }

  private trackedPathsAddedSince(gitRef: string): string[] {
    const root = this.gitRoot();
    const committed = gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "diff", "--no-renames", "--name-only", "--diff-filter=A", "-z", gitRef, "HEAD"], {
      cwd: root,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      env: this.hookSuppression,
    })).map((entry) => entry.toString("utf8")).flatMap((gitPath) => {
      const relativePath = this.workspaceRelativeGitPath(gitPath);
      return relativePath ? [relativePath] : [];
    });
    const staged = gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "diff-index", "--cached", "--no-renames", "--name-only", "--diff-filter=A", "-z", gitRef], {
      cwd: root,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      env: this.hookSuppression,
    })).map((entry) => entry.toString("utf8")).flatMap((gitPath) => {
      const relativePath = this.workspaceRelativeGitPath(gitPath);
      return relativePath ? [relativePath] : [];
    });
    return [...new Set([...committed, ...staged])];
  }

  private workspaceSnapshotPaths(root: string): string[] {
    const ignored = new Set(["node_modules", ".git", "target", "dist", ".nexus", ".next", ".cache"]);
    const paths: string[] = [];
    const visit = (directory: string, relative: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (ignored.has(entry.name)) continue;
        const entryPath = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) visit(path.join(directory, entry.name), entryPath);
        else if (entry.isFile() || entry.isSymbolicLink()) paths.push(entryPath);
      }
    };
    visit(root, "");
    return paths;
  }

  private workspaceSnapshotDirectories(root: string): string[] {
    const ignored = new Set(["node_modules", ".git", "target", "dist", ".nexus", ".next", ".cache"]);
    const paths: string[] = [];
    const visit = (directory: string, relative: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (ignored.has(entry.name) || !entry.isDirectory()) continue;
        const entryPath = relative ? `${relative}/${entry.name}` : entry.name;
        paths.push(entryPath);
        visit(path.join(directory, entry.name), entryPath);
      }
    };
    visit(root, "");
    return paths;
  }

  private directoryHasCleanupPreservedEntries(directory: string): boolean {
    const ignored = new Set(["node_modules", ".git", "target", "dist", ".nexus", ".next", ".cache"]);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (ignored.has(entry.name)) return true;
      if (entry.isDirectory()) {
        if (this.directoryHasCleanupPreservedEntries(path.join(directory, entry.name))) return true;
      } else if (!entry.isFile() && !entry.isSymbolicLink()) {
        return true;
      }
    }
    return false;
  }

  private assertSnapshotTargetsReplaceable(relativePaths: string[]): void {
    for (const relativePath of relativePaths) {
      const targetPath = path.join(this.workspace, relativePath);
      const stat = lstatOrAbsent(targetPath);
      if (stat?.isDirectory() && this.directoryHasCleanupPreservedEntries(targetPath)) {
        throw new Error("Checkpoint snapshot target directory contains entries preserved by cleanup");
      }
    }
  }

  private assertGitSnapshotTargetsReplaceable(relativePaths: string[], gitRef: string): void {
    const directoryTargets = relativePaths.filter((relativePath) =>
      lstatOrAbsent(path.join(this.workspace, relativePath))?.isDirectory(),
    );
    // Checkout can change which files clean -fd may remove even without
    // a directory obstruction. Check the current rules before any mutation.
    const changedPaths = gitNulEntries(execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "diff", "--no-renames", "--name-only", "-z", gitRef, "--", "."], {
      cwd: this.workspace,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      env: this.hookSuppression,
    })).map((entry) => entry.toString("utf8"));
    if (changedPaths.some((relativePath) => path.basename(relativePath) === ".gitignore")) {
      throw new Error("Checkpoint Git ignore rules differ from the current worktree");
    }

    // An ignored file can occupy a path removed from the index after capture.
    // Ask Git for ignored *untracked* entries so ordinary tracked edits remain
    // restorable even when an exclude pattern now matches their names.
    const ignored = new Set(gitNulEntries(execFileSync("git", [
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "ls-files", "--others", "--ignored",
      "--exclude-standard", "--directory", "-z", "--", ".",
    ], { cwd: this.workspace, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, env: this.hookSuppression }))
      .map(entry => entry.toString("utf8").replace(/\/$/, "")));
    for (const target of relativePaths) {
      for (let part = target; part && part !== "."; part = path.posix.dirname(part)) {
        if (ignored.has(part)) throw new Error("Checkpoint restore refuses an ignored untracked collision at the destination; workspace was not changed");
      }
      if (ignored.has(".")) throw new Error("Checkpoint restore refuses an ignored workspace root as a collision ancestor; workspace was not changed");
    }

    for (const relativePath of directoryTargets) {
      // A clean preview can be empty when the directory path is also tracked in the index,
      // even though ordinary untracked children beneath it are removable.
      if (this.directoryContainsOnlyGitCleanRemovableEntries(relativePath)
        && this.gitTrackedDescendantPaths(relativePath).length === 0) {
        continue;
      }
      if (!this.directoryContainsOnlyTrackedRemovableEntries(relativePath)) {
        throw new Error("Checkpoint snapshot target directory contains entries preserved by Git clean");
      }
    }
  }

  /** Tracked file entries that checkout-index may recreate from this checkpoint tree. Gitlinks are not blobs. */
  private gitRefBlobPaths(gitRef: string): string[] {
    const entries = gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "ls-tree", "-r", "-z", "--full-tree", gitRef], {
      cwd: this.workspace,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      env: this.hookSuppression,
    }));

    const paths: string[] = [];
    for (const rawEntry of entries) {
      const entry = rawEntry.toString("utf8");
      const separator = entry.indexOf("\t");
      if (separator < 0) throw new Error("Could not parse checkpoint Git tree entry");
      const objectType = entry.slice(0, separator).split(" ")[1];
      if (objectType === "blob") {
        const relativePath = this.workspaceRelativeGitPath(entry.slice(separator + 1));
        if (relativePath) paths.push(relativePath);
      }
    }
    return paths;
  }

  private directoryContainsOnlyGitCleanRemovableEntries(relativePath: string): boolean {
    const root = path.join(this.workspace, relativePath);
    const visit = (directory: string, relative: string): boolean => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.name === ".git") return false;
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          try {
            if (isGitPathIgnored(this.workspace, `${relativePath}/${child}`, this.hookSuppression)) return false;
          } catch {
            return false;
          }
          if (!visit(fullPath, child)) return false;
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          try {
            if (isGitPathIgnored(this.workspace, `${relativePath}/${child}`, this.hookSuppression)) return false;
          } catch {
            return false;
          }
        } else {
          return false;
        }
      }
      return true;
    };
    return visit(root, "");
  }

  private gitTrackedDescendantPaths(relativePath: string): string[] {
    const rootRelativePath = `${this.gitWorkspacePrefix()}${relativePath}`;
    return gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "ls-files", "--cached", "--full-name", "-z", "--", `:(top,literal)${rootRelativePath}`], {
      cwd: this.gitRoot(),
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      env: this.hookSuppression,
    })).map((entry) => entry.toString("utf8")).flatMap((gitPath) => {
      const workspacePath = this.workspaceRelativeGitPath(gitPath);
      return workspacePath?.startsWith(`${relativePath}/`) ? [workspacePath] : [];
    });
  }

  private directoryContainsOnlyTrackedRemovableEntries(relativePath: string): boolean {
    const root = path.join(this.workspace, relativePath);
    const diskEntries: string[] = [];
    const visit = (directory: string, relative: string): boolean => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        const fullPath = path.join(directory, entry.name);
        if (entry.name === ".git") return false;
        if (entry.isDirectory()) {
      try {
        if (isGitPathIgnored(this.workspace, `${relativePath}/${child}`, this.hookSuppression)) return false;
      } catch {
        return false;
      }
          if (!visit(fullPath, child)) return false;
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          diskEntries.push(`${relativePath}/${child}`);
        } else {
          return false;
        }
      }
      return true;
    };

    if (!visit(root, "")) return false;
    if (diskEntries.length === 0) return false;
    const trackedEntries = this.gitTrackedDescendantPaths(relativePath);
    const tracked = new Set(trackedEntries);
    if (diskEntries.length !== tracked.size || diskEntries.some((entry) => !tracked.has(entry))) return false;

    for (const entry of diskEntries) {
      try {
        if (isGitPathIgnored(this.workspace, entry, this.hookSuppression)) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  private removeNonSnapshotEntries(snapshotFiles: string[]): void {
    const retained = new Set(snapshotFiles);
    const ignored = new Set(["node_modules", ".git", "target", "dist", ".nexus", ".next", ".cache"]);
    const visit = (directory: string, relative: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (ignored.has(entry.name)) continue;
        const entryPath = relative ? `${relative}/${entry.name}` : entry.name;
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          visit(fullPath, entryPath);
          if (fs.readdirSync(fullPath).length === 0 && ![...retained].some((file) => file.startsWith(entryPath + "/"))) {
            fs.rmdirSync(fullPath);
          }
        } else if ((entry.isFile() || entry.isSymbolicLink()) && !retained.has(entryPath)) {
          fs.rmSync(fullPath, { force: true });
        }
      }
    };
    visit(this.workspace, "");
  }

  /** The reason the workspace is a worktree host-side Git must not run in (a planted `.git` pointer or nested repository), or undefined. */
  private untrustedReason(): string | undefined {
    if (!this.isGit) return undefined;
    try {
      const reason = nestedRepositoryReason(this.workspace);
      return reason === undefined ? undefined : printable(reason); // the reason can carry agent-chosen path bytes
    } catch (err) {
      if (err instanceof UntrustedCheckoutError) return err.message;
      throw err; // git missing, a read error: not a verdict about the worktree
    }
  }

  public createCheckpoint(name?: string, options: { allowSensitive?: boolean; turnId?: string } = {}): CheckpointInfo {
    if (options.turnId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(options.turnId))
      throw new Error("Invalid checkpoint turn ID");
    const untrusted = this.untrustedReason();
    if (untrusted) throw new Error(`Checkpoint refused: ${this.workspace} is not a trusted worktree (${untrusted}); no checkpoint was written`);
    const allowSensitive = options.allowSensitive === true;
    const rand = Math.random().toString(36).slice(2, 6);
    const id = `cp_${Date.now()}_${rand}`;
    const targetFile = path.join(this.checkpointDir, `${id}.json`);
    if (lstatOrAbsent(targetFile)) throw new Error("Checkpoint ID already exists; retry with a fresh ID");
    const desc = redactForPersistence(name || `Checkpoint at ${new Date().toLocaleTimeString()}`);
    const timestamp = new Date().toISOString();

    const snapshotManifest: SnapshotManifest = { entries: Object.create(null) };
    let gitRef: string | undefined;
    let snapshotDir: string | undefined;
    let untrackedPaths: string[] = [];
    let untrackedFileModes: Record<string, number> = {};

    if (this.isGit) {
      try {
        this.assertGitIndexUnlocked();
        this.assertGitChangesSafe(allowSensitive);
        untrackedPaths = this.gitUntrackedPaths();
        this.assertUntrackedEntriesSafe(untrackedPaths, this.workspace, allowSensitive);
        untrackedFileModes = this.captureUntrackedFileModes(untrackedPaths, this.workspace);
        // Create an untracked + tracked git stash commit without modifying working tree
        // Clean/smudge filter drivers (filter.* selected through .gitattributes) can still run external
        // programs here and during restore; Git offers no single override for them, and refusing to
        // checkpoint whenever a filter is configured would break Git LFS. Recorded as a known limitation
        // in docs/reviews/evidence/v1/DEFECT-CHECKPOINT-GIT-HOOKS-20261026/README.md.
        // Config-declared hooks (Git 2.54+) ignore core.hooksPath; disable the events these
        // commands can raise while keeping traditional hooks off with the argv override.
        const hookGuardEnv = envWithoutConfiguredHooks(this.workspace, ["reference-transaction", "post-index-change"]);
        const stashCommit = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "stash", "create"], { cwd: this.workspace, encoding: "utf-8", env: hookGuardEnv }).trim();
        const captured = stashCommit || execFileSync("git", ["rev-parse", "HEAD"], { cwd: this.workspace, encoding: "utf-8" }).trim();
        snapshotManifest.git = this.snapshotTrees(captured, stashCommit ? "stash" : "head");
        // Catch a Git operation that began during validation or stash creation.
        // This is a point-in-time guard; Git exposes no atomic lock spanning
        // stash creation and publication of this separate checkpoint ref.
        this.assertGitIndexUnlocked();
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", `refs/nexus/checkpoints/${id}`, captured, ""], {
          cwd: this.workspace,
          stdio: "ignore",
          env: hookGuardEnv,
        });
        gitRef = captured;
      } catch (error) {
        if (
          error instanceof SensitivePersistenceError ||
          error instanceof GitIndexLockError ||
          error instanceof GitIndexLockCheckError ||
          error instanceof GitPathEncodingError
        ) throw error;
        if (this.gitIndexLockExists()) throw new GitIndexLockError();
        throw new Error("Checkpoint could not verify protected Git state; no checkpoint was written");
      }
    }

    if (!this.isGit) {
      // Refuse a sensitive tree before creating a snapshot directory. A later
      // rollback would remove the snapshot id and still leave `snapshots/`.
      untrackedPaths = this.workspaceSnapshotPaths(this.workspace);
      this.assertUntrackedEntriesSafe(untrackedPaths, this.workspace, allowSensitive);
      untrackedFileModes = this.captureUntrackedFileModes(untrackedPaths, this.workspace);
    }

    try {
      if (untrackedPaths.length > 0 || !gitRef) {
        const parent = path.join(this.checkpointDir, "snapshots");
        ensurePrivateDir(parent);
        const snapTarget = path.join(parent, id);
        // Own the directory before populating it or considering it for rollback.
        createExclusivePrivateDir(snapTarget);
        snapshotDir = snapTarget;
        this.copyUntrackedEntries(untrackedPaths, this.workspace, snapTarget, allowSensitive);
        snapshotManifest.entries = this.snapshotEntries(untrackedPaths, snapTarget);
      }

      const checkpoint: CheckpointInfo = {
        schemaVersion: 1,
        snapshotManifest,
        id,
        name: desc,
        timestamp,
        workspace: this.workspace,
        gitRef,
        snapshotDir,
        ...(allowSensitive ? { allowSensitive: true } : {}),
        untrackedFiles: untrackedPaths,
        untrackedFileModes,
        ...(options.turnId !== undefined ? { turnId: options.turnId, turnPaths: [] } : {}),
      };
      writePrivateFile(targetFile, JSON.stringify(checkpoint, null, 2), { durable: true });
      // The private writer's directory sync is best effort. Confirm the rename
      // before reporting durable publication to the caller.
      fsyncDirectoryDurably(this.checkpointDir);
      return checkpoint;
    } catch (error) {
      // A writer may fail after the atomic rename. Never tear down resources
      // behind a visible record or one whose publication cannot be determined.
      if (lstatOrAbsent(targetFile))
        throw new Error(`Checkpoint ${id} was published but durability is uncertain. Inspect it before retrying.`, { cause: error });
      const failures: string[] = [];
      if (snapshotDir) {
        try { fs.rmSync(snapshotDir, { recursive: true, force: true }); }
        catch { failures.push("snapshot"); }
      }
      if (gitRef) {
        try {
          execFileSync("git", ["-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", "-d", `refs/nexus/checkpoints/${id}`, gitRef], {
            cwd: this.workspace,
            stdio: "ignore",
            env: envWithoutConfiguredHooks(this.workspace, ["reference-transaction"]),
          });
        } catch { failures.push("Git ref"); }
      }
      if (failures.length)
        throw new Error(`Checkpoint ${id} failed before publication. Inspect the remaining ${failures.join(" and ")}.`, { cause: error });
      throw error;
    }
  }

  public getCheckpointDir(): string {
    return this.checkpointDir;
  }

  public getWorkspace(): string {
    return this.workspace;
  }

  public listCheckpoints(): CheckpointInfo[] {
    if (!fs.existsSync(this.checkpointDir)) return [];
    const files = fs.readdirSync(this.checkpointDir).filter((f) => f.endsWith(".json"));
    const list: CheckpointInfo[] = [];
    for (const f of files) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.checkpointDir, f), "utf-8"));
        const checkpoint = this.validatedCheckpoint(parsed);
        // The record must be the one its filename names; otherwise a planted file could cause
        // prune to delete another checkpoint's JSON/snapshot.
        if (checkpoint && checkpoint.id === f.replace(/\.json$/, "")) list.push(checkpoint);
      } catch {
        // Ignore corrupt checkpoint files
      }
    }
    return list.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  /**
   * Checkpoint JSON is local state, but it is still data: a malformed or edited file must not crash
   * lookups, make Git run shell text, or point prune/restore at an arbitrary directory.
   */
  private validatedCheckpoint(raw: any): CheckpointInfo | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (typeof raw.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw.id)) return null;
    if (typeof raw.name !== "string" || typeof raw.timestamp !== "string") return null;
    // The name and timestamp are printed by the checkpoint commands; state-file text must not
    // inject terminal escapes.
    const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
    const name = raw.name.replace(control, "");
    const timestamp = raw.timestamp.replace(control, "");
    const checkpoint: CheckpointInfo = { id: raw.id, name, timestamp };
    if (raw.turnId !== undefined || raw.turnPaths !== undefined) {
      if (typeof raw.turnId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw.turnId) ||
          !Array.isArray(raw.turnPaths) || !raw.turnPaths.every(validTurnPath)) return null;
      checkpoint.turnId = raw.turnId;
      checkpoint.turnPaths = [...new Set<string>(raw.turnPaths)];
    }
    if (typeof raw.workspace === "string") checkpoint.workspace = raw.workspace;
    if (typeof raw.gitRef === "string" && /^[0-9a-f]{7,64}$/i.test(raw.gitRef)) checkpoint.gitRef = raw.gitRef;
    const snapshotDir = this.confinedSnapshotDir(raw.id, raw.snapshotDir);
    if (snapshotDir) checkpoint.snapshotDir = snapshotDir;
    if (raw.allowSensitive === true) checkpoint.allowSensitive = true;
    if (raw.untrackedFiles !== undefined) {
      if (!Array.isArray(raw.untrackedFiles) || !raw.untrackedFiles.every((entry: any) =>
        typeof entry === "string" && entry.length > 0 && !entry.includes("\0") && !entry.startsWith("/") &&
        !/^[A-Za-z]:/.test(entry) && path.posix.normalize(entry) === entry && entry !== ".." &&
        !entry.startsWith("../") && !entry.split("/").includes(".git"),
      )) return null;
      checkpoint.untrackedFiles = [...new Set<string>(raw.untrackedFiles)];
    }
    if (raw.untrackedFileModes !== undefined) {
      if (!raw.untrackedFileModes || typeof raw.untrackedFileModes !== "object" || Array.isArray(raw.untrackedFileModes)) return null;
      const modes: Record<string, number> = Object.create(null);
      for (const [filePath, mode] of Object.entries(raw.untrackedFileModes)) {
        if (!checkpoint.untrackedFiles?.includes(filePath) || !Number.isInteger(mode) || (mode as number) < 0 || (mode as number) > 0o777) return null;
        modes[filePath] = mode as number;
      }
      checkpoint.untrackedFileModes = modes;
    }
    if (raw.schemaVersion !== undefined || raw.snapshotManifest !== undefined) {
      const manifest = raw.snapshotManifest;
      if (raw.schemaVersion !== 1 || !checkpoint.untrackedFiles || !manifest ||
          !manifest.entries || typeof manifest.entries !== "object" || Array.isArray(manifest.entries) ||
          Object.keys(manifest.entries).length !== checkpoint.untrackedFiles.length) return null;
      for (const name of checkpoint.untrackedFiles) {
        if (!Object.hasOwn(manifest.entries, name)) return null;
        const entry = manifest.entries[name];
        if (!entry || !["file", "symlink"].includes(entry.kind) ||
            typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) return null;
      }
      const trees = manifest.git;
      if (checkpoint.gitRef) {
        if (!trees || !["head", "stash"].includes(trees.source) ||
            ![trees.worktree, trees.index].every(id => typeof id === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id))) return null;
      } else if (trees !== undefined) return null;
      checkpoint.schemaVersion = 1;
      checkpoint.snapshotManifest = manifest;
    }
    if (Array.isArray(raw.files)) checkpoint.files = raw.files;
    return checkpoint;
  }

  /** A snapshot is usable only when it resolves under this checkpoint's own snapshots/<id>. */
  private confinedSnapshotDir(id: string, value: unknown): string | undefined {
    if (typeof value !== "string" || !path.isAbsolute(value)) return undefined;
    try {
      const snapshots = path.join(this.checkpointDir, "snapshots");
      const stat = fs.lstatSync(snapshots);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
      const root = fs.realpathSync(snapshots);
      const expected = path.join(root, id);
      const real = fs.realpathSync(value);
      return real === expected || real.startsWith(expected + path.sep) ? real : undefined;
    } catch {
      return undefined;
    }
  }

  public getCheckpoint(id: string): CheckpointInfo | null {
    const list = this.listCheckpoints();
    if (list.length === 0) return null;
    const cleanId = id.trim().toLowerCase();
    if (!cleanId) return null;
    const exact = list.find(cp => cp.id.toLowerCase() === cleanId);
    if (exact) return exact;
    const matches = list.filter(cp =>
      cp.id.toLowerCase().includes(cleanId) || cp.name.toLowerCase().includes(cleanId)
    );
    return matches.length === 1 ? matches[0] : null;
  }

  private compareSnapshotFiles(before: CheckpointInfo, after?: CheckpointInfo): string {
    const saved = before.snapshotManifest?.entries;
    if (!saved || (after && !after.snapshotManifest))
      return "Incomplete comparison: a legacy checkpoint lacks file digests or separate staging information.\n";
    const current = after?.snapshotManifest?.entries;
    const paths = current ? Object.keys(current) : this.isGit ? this.gitUntrackedPaths() : this.workspaceSnapshotPaths(this.workspace);
    const present = new Set(paths);
    const lines: string[] = [];
    let remaining = 64 * 1024 * 1024;
    for (const name of [...new Set([...Object.keys(saved), ...paths])].sort()) {
      const previous = Object.hasOwn(saved, name) ? saved[name] : undefined;
      let change: string;
      if (!previous) change = "added";
      else if (!present.has(name)) change = "removed";
      else {
        let next: SnapshotEntry;
        let mode: number | undefined;
        if (current) {
          next = current[name];
          mode = after?.untrackedFileModes?.[name];
        } else {
          const file = path.join(this.workspace, name);
          const stat = fs.lstatSync(file);
          remaining -= stat.size;
          if (remaining < 0) {
            lines.push("Incomplete comparison: file content exceeded the 64 MiB comparison limit.");
            break;
          }
          next = this.snapshotEntries([name], this.workspace)[name];
          if (stat.isFile()) mode = stat.mode & 0o777;
        }
        if (previous.kind !== next.kind) change = "type changed";
        else if (previous.sha256 !== next.sha256) change = "modified";
        else if (previous.kind === "file" && (mode === undefined || before.untrackedFileModes?.[name] === undefined))
          change = "incomplete comparison of mode";
        else if (before.untrackedFileModes?.[name] !== mode) change = "mode changed";
        else continue;
      }
      lines.push(`Snapshot ${change}: ${redactDiagnosticForOutput(printable(name))}`);
      if (lines.length === 1000) {
        lines.push("Incomplete comparison: snapshot change list limited to 1000 entries.");
        break;
      }
    }
    return lines.length ? lines.join("\n") + "\n" : "";
  }

  public getDiff(checkpointId: string, baseCheckpointId?: string): { success: boolean; diff: string; error?: string } {
    const untrusted = this.untrustedReason();
    if (untrusted) return { success: false, diff: "", error: `${this.workspace} is not a trusted worktree (${untrusted})` };
    const target = this.getCheckpoint(checkpointId);
    if (!target) return { success: false, diff: "", error: `Checkpoint '${checkpointId}' not found.` };
    const base = baseCheckpointId === undefined ? undefined : this.getCheckpoint(baseCheckpointId);
    if (base === null) return { success: false, diff: "", error: `Base checkpoint '${baseCheckpointId}' not found.` };
    if (Boolean(target.gitRef) !== this.isGit || (base && Boolean(base.gitRef) !== this.isGit))
      return { success: false, diff: "", error: "Checkpoint and workspace use different repository modes." };

    try {
      let tracked = "";
      if (target.gitRef) {
        const refs = base?.gitRef ? [base.gitRef, target.gitRef] : [target.gitRef];
        const diffEnv = envWithoutConfiguredHooks(this.workspace, ["reference-transaction", "post-index-change"]);
        tracked = execFileSync("git", [
          "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", ...refs, "--", ".",
        ], { cwd: this.workspace, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, env: diffEnv });
      }
      const index = target.snapshotManifest?.git?.index;
      const baseIndex = base?.snapshotManifest?.git?.index;
      if (index && (!base || baseIndex)) {
        const refs = baseIndex ? [baseIndex, index] : ["--cached", index];
        const stagedEnv = envWithoutConfiguredHooks(this.workspace, ["reference-transaction", "post-index-change"]);
        const staged = execFileSync("git", [
          "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv",
          "--no-renames", "--name-status", ...refs, "--", ".",
        ], { cwd: this.workspace, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, env: stagedEnv });
        if (staged) tracked += "Staging changes:\n" + redactDiagnosticForOutput(staged);
      }
      const snapshot = base ? this.compareSnapshotFiles(base, target) : this.compareSnapshotFiles(target);
      return { success: true, diff: tracked + snapshot };
    } catch {
      return { success: false, diff: "", error: "Incomplete comparison: unable to read Git or snapshot files." };
    }
  }

  public pruneCheckpoints(keepCount: number = DEFAULT_CHECKPOINT_KEEP): { prunedCount: number; retainedCount: number; failedIds: string[]; message: string } {
    if (!isValidPruneKeep(keepCount)) {
      throw new RangeError(`Invalid keep count ${echoInput(keepCount)}: expected a whole number from 0 to ${Number.MAX_SAFE_INTEGER}.`);
    }
    const checkpoints = this.listCheckpoints();
    if (checkpoints.length <= keepCount) {
      return { prunedCount: 0, retainedCount: checkpoints.length, failedIds: [], message: `No pruning needed (${checkpoints.length} checkpoints <= limit of ${keepCount}).` };
    }

    this.checkGit();
    const failedIds: string[] = [];
    const toPrune = checkpoints.slice(keepCount);
    let count = 0;
    const failures: string[] = [];

    for (const cp of toPrune) {
      let deletedRefTarget: string | undefined;
      let hookEnv: NodeJS.ProcessEnv | undefined;
      const ref = cp.gitRef ? `refs/nexus/checkpoints/${cp.id}` : undefined;
      try {
        const jsonPath = path.join(this.checkpointDir, `${cp.id}.json`);
        if (ref && cp.gitRef) {
          if (!this.isGit) throw new Error("Git repository unavailable, retry when it is restored");
          const untrusted = this.untrustedReason();
          if (untrusted) throw new Error(`Untrusted Git repository (${untrusted})`);
          // Resolve hook suppression before mutating checkpoint state. Git 2.54 cannot
          // suppress every configured hook without a discovery race, so retain the record.
          hookEnv = envWithoutConfiguredHooks(this.workspace, ["reference-transaction"]);
          let exists = true;
          try {
            execFileSync("git", ["show-ref", "--verify", "--quiet", ref], {
              cwd: this.workspace, env: hookEnv, stdio: "ignore",
            });
          } catch (error: any) {
            if (error?.status !== 1) throw error;
            exists = false; // A prior attempt may already have removed it.
          }
          if (exists) {
            // Compare with the captured object inside Git's ref transaction.
            // A freshly observed value could already belong to somebody else.
            try {
              execFileSync("git", ["-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", "-d", ref, cp.gitRef], {
                cwd: this.workspace, stdio: "ignore", env: hookEnv,
              });
              deletedRefTarget = cp.gitRef;
            } catch {
              throw new Error("Git ref conflict: the checkpoint ref changed or could not be locked");
            }
          }
        }

        try {
          // Keep the record as the cleanup inventory until all dependencies
          // have been removed. A missing snapshot on retry is already clean.
          if (cp.snapshotDir) fs.rmSync(cp.snapshotDir, { recursive: true, force: true });
          fs.unlinkSync(jsonPath);
        } catch (error) {
          if (deletedRefTarget && ref && hookEnv) {
            try {
              execFileSync("git", ["-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", ref, deletedRefTarget, "0".repeat(deletedRefTarget.length)], {
                cwd: this.workspace,
                stdio: "ignore",
                env: hookEnv,
              });
            } catch (restoreError: any) {
              throw new Error(`${error instanceof Error ? error.message : String(error)}; checkpoint ref restoration failed: ${restoreError?.message || String(restoreError)}`);
            }
          }
          throw error;
        }
        count++;
      } catch (error: any) {
        failedIds.push(cp.id);
        failures.push(`${cp.id}: ${error?.message || String(error)}`);
      }
    }

    const retainedCount = checkpoints.length - count;
    const message = `Pruned ${count} old checkpoints (retained ${retainedCount}).`;
    return {
      prunedCount: count,
      retainedCount,
      failedIds,
      message: failures.length === 0 ? message : `${message} ${failures.length} checkpoint(s) could not be pruned: ${failures.join("; ")}`,
    };
  }

  public rollbackLast(): { success: boolean; message: string } {
    const checkpoints = this.listCheckpoints();
    if (checkpoints.length === 0) {
      return { success: false, message: "No checkpoints available to roll back to." };
    }
    const target = checkpoints[0];
    return this.restore(target.id);
  }

  /** Add paths observed by the owning turn after successful mutations. */
  public recordTurnPaths(id: string, turnId: string, paths: readonly string[]): void {
    const checkpoint = this.getCheckpoint(id);
    if (!checkpoint || checkpoint.id !== id || checkpoint.turnId !== turnId || !checkpoint.turnPaths ||
        checkpoint.workspace !== this.workspace || !paths.every(validTurnPath)) {
      throw new Error("Invalid checkpoint turn ownership or paths");
    }
    checkpoint.turnPaths = [...new Set([...checkpoint.turnPaths, ...paths])];
    writePrivateFile(path.join(this.checkpointDir, `${id}.json`), JSON.stringify(checkpoint, null, 2), { durable: true });
    fsyncDirectoryDurably(this.checkpointDir);
  }

  private restoreTurnCheckpoint(cp: CheckpointInfo, warning: string): { success: boolean; message: string } {
    const paths = cp.turnPaths!;
    if (cp.workspace !== this.workspace) throw new Error("Checkpoint belongs to another workspace");
    this.assertUntrackedDestinationSafe(paths, this.workspace);
    if (paths.some(name => paths.some(other => other.startsWith(name + "/"))))
      throw new Error("Scoped restore refuses a path that is also a parent directory of another path");
    for (const name of paths) {
      if (lstatOrAbsent(path.join(this.workspace, name))?.isDirectory())
        throw new Error("Scoped restore refuses to replace a directory");
    }
    const savedUntracked = paths.filter(name => cp.untrackedFiles?.includes(name));
    if (savedUntracked.length) {
      if (!cp.snapshotDir) throw new Error("Checkpoint is missing its untracked snapshot");
      this.assertUntrackedSnapshotSafe(savedUntracked, cp.snapshotDir, cp.allowSensitive === true, cp.snapshotManifest);
    }
    if (this.isGit && cp.gitRef) {
      this.assertNoActiveGitOperation();
      this.assertGitIndexUnlocked();
      const env = envWithoutConfiguredHooks(this.workspace, ["reference-transaction", "post-index-change"]);
      const trees = cp.snapshotManifest?.git;
      if (!trees) throw new Error("Scoped checkpoint has no verified Git trees");
      const actual = this.snapshotTrees(cp.gitRef, trees.source);
      if (actual.worktree !== trees.worktree || actual.index !== trees.index)
        throw new Error("Checkpoint Git tree integrity mismatch");
      const worktreePaths = new Set(this.gitRefBlobPaths(trees.worktree));
      const indexPaths = new Set(this.gitRefBlobPaths(trees.index));
      const current = gitNulEntries(execFileSync("git", ["-c", "core.fsmonitor=false", "ls-files", "-z"], {
        cwd: this.workspace, env, maxBuffer: 64 * 1024 * 1024,
      })).map(entry => entry.toString("utf8"));
      if (paths.some(name => [...worktreePaths, ...indexPaths, ...current].some(other => other.startsWith(name + "/"))))
        throw new Error("Scoped restore refuses a directory pathspec");
      const currentSet = new Set(current);
      for (const name of paths) {
        // Restoring an earlier path can turn a parent into a symlink or a file, so check again right before each change.
        this.assertUntrackedDestinationSafe([name], this.workspace);
        const git = (source: string, mode: "--worktree" | "--staged") =>
          execFileSync("git", ["--literal-pathspecs", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
            "restore", `--source=${source}`, mode, "--", name], { cwd: this.workspace, env, stdio: "ignore" });
        if (worktreePaths.has(name)) git(trees.worktree, "--worktree");
        else if (lstatOrAbsent(path.join(this.workspace, name))) fs.rmSync(path.join(this.workspace, name), { force: true });
        if (indexPaths.has(name) || currentSet.has(name)) git(trees.index, "--staged");
      }
    } else {
      for (const name of paths) {
        this.assertUntrackedDestinationSafe([name], this.workspace);
        if (lstatOrAbsent(path.join(this.workspace, name))) fs.rmSync(path.join(this.workspace, name), { force: true });
      }
    }
    if (savedUntracked.length)
      this.copyUntrackedEntries(savedUntracked, cp.snapshotDir!, this.workspace, cp.allowSensitive === true, cp.untrackedFileModes);
    return { success: true, message: `Restored paths owned by turn ${cp.turnId} from checkpoint '${cp.name}' (${cp.id})${warning}. Files changed by shell commands or outside the turn were not touched.` };
  }

  public restore(id: string): { success: boolean; message: string } {
    // The manager can outlive a git init or the removal of repository metadata.
    this.checkGit();
    this.repositoryRootCache = undefined;
    this.workspacePrefixCache = undefined;
    const untrusted = this.untrustedReason();
    if (untrusted) return { success: false, message: `Rollback refused: ${this.workspace} is not a trusted worktree (${untrusted}); the workspace was not changed` };
    const cp = this.getCheckpoint(id);
    if (!cp) {
      return { success: false, message: `Checkpoint '${id}' not found.` };
    }
    if (!cp.gitRef && this.isGit) {
      return { success: false, message: "Rollback refused: a plain directory checkpoint cannot replace a Git workspace; workspace was not changed" };
    }
    if (cp.gitRef && !this.isGit) {
      return { success: false, message: `Rollback failed: checkpoint '${cp.id}' requires its Git repository metadata; workspace was not changed` };
    }

    const warning = cp.snapshotManifest ? "" : " (legacy checkpoint, integrity unverified)";
    try {
      if (cp.turnId !== undefined && cp.turnPaths !== undefined) return this.restoreTurnCheckpoint(cp, warning);
      if (this.isGit && cp.gitRef) {
        const hookGuardEnv = envWithoutConfiguredHooks(this.workspace, ["reference-transaction", "post-index-change"]);
        this.hookSuppression = hookGuardEnv;
        try {
        const trees = cp.snapshotManifest?.git;
        if (trees) {
          const actual = this.snapshotTrees(cp.gitRef, trees.source);
          if (trees.worktree !== actual.worktree || trees.index !== actual.index)
            throw new Error("Checkpoint Git tree integrity mismatch; workspace was not changed");
        }
        const postCheckpointAdditions = this.trackedPathsAddedSince(cp.gitRef);
        const deletedPaths = this.gitRefDeletedPaths(cp.gitRef);
        const checkoutPaths = this.gitRefBlobPaths(cp.gitRef);
        const writePaths = [...new Set([...checkoutPaths, ...(cp.untrackedFiles ?? [])])];
        const removalPaths = [...new Set([...deletedPaths, ...postCheckpointAdditions])];
        if (cp.untrackedFiles !== undefined && cp.untrackedFiles.length > 0) {
          if (!cp.snapshotDir) return { success: false, message: `Rollback failed: checkpoint '${cp.id}' is missing its untracked snapshot; workspace was not changed` };
          try {
            this.assertUntrackedSnapshotSafe(cp.untrackedFiles, cp.snapshotDir, cp.allowSensitive === true, cp.snapshotManifest);
            this.assertUntrackedDestinationSafe(cp.untrackedFiles, this.workspace);
          } catch (error) {
            if (error instanceof Error && error.message === NESTED_GIT_REPOSITORY_ERROR) {
              return { success: false, message: `Rollback failed: checkpoint '${cp.id}' has a destination in a nested Git repository; workspace was not changed` };
            }
            return { success: false, message: `Rollback failed: checkpoint '${cp.id}' has an unsafe untracked snapshot, integrity failure or unsafe destination; workspace was not changed` };
          }
        }
        // Validate every path that restore may write or remove before read-tree
        // mutates the outer index. Tracked deletions are destructive too: they
        // must not cross into nested repositories in the current worktree.
        this.assertNoNestedGitRepositoryAncestors(writePaths, this.workspace);
        // Tracked deletion cleanup intentionally leaves targets behind when a
        // parent symlink resolves outside the workspace. Preserve that behavior
        // while still rejecting a nested repository reachable within the tree.
        this.assertNoNestedGitRepositoryAncestors(removalPaths, this.workspace, true);
        // Ignore matching may fail when Git encounters an embedded repository.
        // Reject unsafe nested-repository destinations first for a precise,
        // deterministic failure before any index or worktree mutation.
        this.assertNoIgnoredAddedPaths(postCheckpointAdditions);
        if (cp.untrackedFiles !== undefined) {
          const replacementTargets = [...new Set([...cp.untrackedFiles, ...checkoutPaths])];
          this.assertGitSnapshotTargetsReplaceable(replacementTargets, cp.gitRef);
        }
        if (cp.untrackedFiles === undefined) this.assertLegacyUntrackedRestoreSafe(cp.gitRef);
        this.assertNoActiveGitOperation();
        this.restoreGitIndex(cp.gitRef, hookGuardEnv);
        // Remove checkpoint-deleted paths while their current ancestors are still
        // present. Installing checkpoint symlinks first could redirect deletion
        // through an in-workspace link into unrelated ignored data.
        this.removeTrackedDeletions(cp.gitRef, postCheckpointAdditions);
        // Use literal index paths from the checkpoint tree. checkout-index does
        // not accept directory pathspecs, and an all-index checkout would overwrite
        // sibling worktree content in repositories with nested workspaces.
        if (checkoutPaths.length > 0) {
          const checkoutInput = Buffer.from(checkoutPaths.map((filePath) => `${filePath}\0`).join(""), "utf8");
          execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "checkout-index", "-f", "-q", "-z", "--stdin"], {
            cwd: this.workspace,
            input: checkoutInput,
            stdio: ["pipe", "ignore", "ignore"],
            env: hookGuardEnv,
          });
        }
        if (cp.untrackedFiles !== undefined) {
          execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "clean", "-fd"], { cwd: this.workspace, stdio: "ignore", env: hookGuardEnv });
          if (cp.untrackedFiles.length > 0) {
            this.copyUntrackedEntries(cp.untrackedFiles, cp.snapshotDir!, this.workspace, cp.allowSensitive === true, cp.untrackedFileModes);
          }
          // Clean and checkout use the saved working tree. Restore
          // staging last so an unstaged deletion stays absent on disk.
          if (trees && trees.index !== trees.worktree) this.restoreGitIndex(trees.index, hookGuardEnv);
          return { success: true, message: `Restored workspace to checkpoint '${cp.name}' (${cp.id})${warning}` };
        }
        return { success: true, message: `Restored tracked workspace to checkpoint '${cp.name}' (${cp.id}); legacy untracked files were not captured and were left unchanged${warning}` };
        } finally {
          this.hookSuppression = undefined;
        }
      }

      if (cp.snapshotDir && cp.untrackedFiles !== undefined) {
        try {
          this.assertUntrackedSnapshotSafe(cp.untrackedFiles, cp.snapshotDir, cp.allowSensitive === true, cp.snapshotManifest);
          this.assertUntrackedDestinationSafe([...cp.untrackedFiles, ...this.workspaceSnapshotPaths(this.workspace)], this.workspace);
          this.assertSnapshotTargetsReplaceable(cp.untrackedFiles);
        } catch {
          return { success: false, message: `Rollback failed: checkpoint '${cp.id}' has an incomplete or unsafe snapshot, integrity failure or unsafe destination; workspace was not changed` };
        }
        this.removeNonSnapshotEntries(cp.untrackedFiles);
        this.copyUntrackedEntries(cp.untrackedFiles, cp.snapshotDir, this.workspace, cp.allowSensitive === true, cp.untrackedFileModes);
        return { success: true, message: `Restored workspace files from snapshot '${cp.name}' (${cp.id})${warning}` };
      }

      if (cp.snapshotDir && fs.existsSync(cp.snapshotDir)) {
        const snapshotFiles = this.workspaceSnapshotPaths(cp.snapshotDir);
        const snapshotDirectories = this.workspaceSnapshotDirectories(cp.snapshotDir);
        this.assertUntrackedSnapshotSafe(snapshotFiles, cp.snapshotDir, cp.allowSensitive === true);
        if (!cp.allowSensitive) {
          for (const relativePath of snapshotDirectories) this.assertSnapshotTextSafe(relativePath);
        }
        this.assertUntrackedDestinationSafe([...snapshotFiles, ...snapshotDirectories], this.workspace);
        this.copyDirFiltered(cp.snapshotDir, this.workspace, cp.allowSensitive === true);
        return { success: true, message: `Restored workspace files from legacy snapshot '${cp.name}' (${cp.id}); other entries were left unchanged${warning}` };
      }

      return { success: false, message: `Cannot restore checkpoint: no valid snapshot recorded.` };
    } catch (err: any) {
      return { success: false, message: `Rollback failed: ${err.message}` };
    }
  }
}

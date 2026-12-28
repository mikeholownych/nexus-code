/**
 * Shared Git Coordination & Drift Protection (V132-12).
 *
 * Provides:
 * - Short per-repository kernel-owned `flock` critical sections (`withGitMutationGuard`)
 *   stored in private state space (never inside the repository working tree or `.git/`),
 *   serializing concurrent Nexus Git index/ref mutations without blocking independent reads.
 * - `captureGitStateFingerprint()` capturing exact `HEAD` SHA, active branch, and `.git/index`
 *   SHA-256 so staging, commit, and worktree integration detect concurrent Git mutations.
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireFileGuard, releaseFileGuard, type FileLockProvider } from "./file_guard.js";
import { ensurePrivateDir } from "./durable_file.js";
import { trustedGitArgs } from "../git.js";
import { defaultSessionsDir } from "../session.js";

export interface GitStateFingerprint {
  repoRoot: string;
  gitDir: string;
  headSha: string | null;
  branch: string | null;
  indexSha256: string | null;
  capturedAt: string;
}

export class GitLockContentionError extends Error {
  public readonly code = "GIT_LOCK_CONTENTION";
  constructor(message: string) {
    super(message);
    this.name = "GitLockContentionError";
  }
}

function resolveGitDir(workspace: string): { repoRoot: string; gitDir: string } {
  const pin = trustedGitArgs(workspace);
  const repoRoot = execFileSync("git", [...pin, "rev-parse", "--show-toplevel"], {
    cwd: workspace,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const rawGitDir = execFileSync("git", [...pin, "rev-parse", "--git-dir"], {
    cwd: workspace,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(workspace, rawGitDir);
  return { repoRoot, gitDir };
}

/** Captures current `HEAD` SHA, branch name, and `.git/index` content hash (read-only). */
export function captureGitStateFingerprint(workspace: string): GitStateFingerprint {
  const pin = trustedGitArgs(workspace);
  const { repoRoot, gitDir } = resolveGitDir(workspace);

  const headRes = spawnSync("git", [...pin, "rev-parse", "--verify", "--quiet", "HEAD"], {
    cwd: workspace,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const headSha = headRes.status === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : null;

  const branchRes = spawnSync("git", [...pin, "symbolic-ref", "--short", "-q", "HEAD"], {
    cwd: workspace,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const branch = branchRes.status === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;

  let indexSha256: string | null = null;
  const indexPath = path.join(gitDir, "index");
  if (fs.existsSync(indexPath)) {
    try {
      indexSha256 = createHash("sha256").update(fs.readFileSync(indexPath)).digest("hex");
    } catch {
      indexSha256 = null;
    }
  }

  return {
    repoRoot,
    gitDir,
    headSha,
    branch,
    indexSha256,
    capturedAt: new Date().toISOString(),
  };
}

/**
 * Verifies that `HEAD` and (optionally) `.git/index` have not drifted from an expected fingerprint.
 */
export function detectGitStateDrift(
  current: GitStateFingerprint,
  expected: { expectedHead?: string | null; expectedIndexSha256?: string | null; expectedBranch?: string | null },
): { drifted: false } | { drifted: true; code: "CONFLICT_HEAD_MOVED" | "CONFLICT_BRANCH_CHANGED" | "CONFLICT_INDEX_CHANGED"; message: string } {
  if (expected.expectedBranch !== undefined && current.branch !== expected.expectedBranch) {
    return {
      drifted: true,
      code: "CONFLICT_BRANCH_CHANGED",
      message: `CONFLICT_BRANCH_CHANGED: Active Git branch changed (expected '${expected.expectedBranch ?? "detached"}', current '${current.branch ?? "detached"}'). Refused Git mutation to protect concurrent work.`,
    };
  }
  if (expected.expectedHead !== undefined && current.headSha !== expected.expectedHead) {
    return {
      drifted: true,
      code: "CONFLICT_HEAD_MOVED",
      message: `CONFLICT_HEAD_MOVED: Repository HEAD moved since snapshot (expected ${expected.expectedHead?.slice(0, 12) ?? "unborn"}, current ${current.headSha?.slice(0, 12) ?? "unborn"}). Refresh state before retrying.`,
    };
  }
  if (expected.expectedIndexSha256 !== undefined && current.indexSha256 !== expected.expectedIndexSha256) {
    return {
      drifted: true,
      code: "CONFLICT_INDEX_CHANGED",
      message: `CONFLICT_INDEX_CHANGED: Git staging index was modified concurrently by another actor. Inspect \`/git\` before retrying.`,
    };
  }
  return { drifted: false };
}

/**
 * Executes a short Nexus Git index/ref mutation critical section under a per-repository kernel flock
 * stored in private state space (`<sessionsDir>/git-locks/<repoHash>.lock`), never inside the workspace.
 */
export function withGitMutationGuard<T>(
  workspace: string,
  fn: () => T,
  options: { waitMs?: number; locksDir?: string; lock?: FileLockProvider } = {},
): T {
  const locksDir = options.locksDir || path.join(defaultSessionsDir(), "git-locks");
  const common = execFileSync("git", [...trustedGitArgs(workspace), "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: workspace,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!common) throw new Error("Git common directory could not be resolved");
  const keySource = fs.realpathSync(common);
  const hash = createHash("sha256").update(keySource).digest("hex").slice(0, 24);
  ensurePrivateDir(locksDir);
  const lockPath = path.join(locksDir, `${hash}.lock`);
  // Synchronous waits block cancellation on the interactive event loop.
  const waitMs = options.waitMs ?? 0;
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 50) {
    throw new Error("Git mutation guard wait must be between 0 and 50 ms");
  }
  const guard = acquireFileGuard(lockPath, { label: "Git mutation guard", waitMs, lock: options.lock });
  if (!guard) {
    throw new GitLockContentionError(
      "GIT_LOCK_CONTENTION: Another Nexus Git index/ref mutation is in progress for this repository; retry shortly.",
    );
  }
  try {
    return fn();
  } finally {
    releaseFileGuard(guard);
  }
}

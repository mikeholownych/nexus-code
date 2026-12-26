import { withHunkSealGuard } from "./core/hunk_feedback.js";
import type { SessionDiffTracker } from "./core/session_diff.js";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import * as path from "node:path";
import { PATHSPEC_MODE_ENV, verifyCheckout } from "./core/checkout_trust.js";
import { nestedRepositoryReason, UntrustedCheckoutError } from "./worktrunk/git.js";
import * as fs from "node:fs";
import { expandImports } from "./project_rules.js";
import { fenceSuspected, scanForInjection } from "./core/injection_scanner.js";
import { isWorkspaceTrusted } from "./workspace_trust.js";
import { captureGitStateFingerprint, detectGitStateDrift, withGitMutationGuard } from "./core/git_coordination.js";

export interface GitInfo {
  isRepo: boolean;
  branch: string;
  dirtyCount: number;
  formattedBadge: string;
  /** Set when Git was refused (a worktree the sandboxed agent could have tampered with), so the cause is not mistaken for "not a repository". */
  refusal?: string;
}

/**
 * Nexus's own state directories: the workspace's `.nexus` and the repository root's. Status reads the whole repository
 * without them, and commitChanges unstages and excludes exactly the same set, so the header, the model's [Git Status]
 * line, /git and /commit agree and Nexus's receipts never count as, or get committed with, a user change.
 * A file the user deliberately tracks under `.nexus/` is therefore not reported or committed by Nexus either.
 */
const NEXUS_STATE = [".nexus", ":(top).nexus"];
const NEXUS_STATE_EXCLUDED = [":(exclude).nexus", ":(exclude).nexus/**", ":(top,exclude).nexus", ":(top,exclude).nexus/**"];
const WITHOUT_NEXUS_STATE = ["--", ":/", ...NEXUS_STATE_EXCLUDED];

/** The environment for git calls that pass the pathspecs above: an inherited pathspec mode would make them literal. */
function pathspecEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of PATHSPEC_MODE_ENV) delete env[key];
  return env;
}

/**
 * Host-side Git must not run in a worktree whose `.git` (or a nested repository) the sandboxed agent could have planted.
 * Returns the `--git-dir`/`--work-tree` pair to run Git against (empty for a plain repository), so a pointer rewritten
 * after this check is not re-read.
 */
export function trustedGitArgs(workspace: string): string[] {
  const checkout = verifyCheckout(workspace);
  const reason = checkout.reason ?? (checkout.gitDir ? nestedRepositoryReason(workspace) : undefined); // and any repository planted below it
  if (reason) throw new UntrustedCheckoutError(workspace, reason, []);
  return checkout.gitDir ? ["--git-dir", checkout.gitDir, "--work-tree", checkout.workTree!] : [];
}

/** `git status` in `format` for the workspace's repository, without Nexus state. Throws when git fails. */
export function workspaceStatus(workspace: string, format: "--porcelain" | "--short", pin: string[] = trustedGitArgs(workspace)): string {
  return execFileSync("git", [...pin, "status", format, ...WITHOUT_NEXUS_STATE], {
    cwd: workspace,
    env: pathspecEnv(),
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * Absolute paths the workspace's repository reports as changed (modified, added, deleted, renamed, untracked), whoever
 * changed them: an edit tool, a shell command or a formatter. Throws when git fails (not a repository, refused checkout).
 */
export function workspaceChangedPaths(workspace: string): string[] {
  const out = execFileSync("git", [...trustedGitArgs(workspace), "-c", "core.quotepath=off", "status", "--porcelain=v1", "-z", "--untracked-files=all", ...WITHOUT_NEXUS_STATE], {
    cwd: workspace,
    env: pathspecEnv(),
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  const top = execFileSync("git", [...trustedGitArgs(workspace), "rev-parse", "--show-toplevel"], { cwd: workspace, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const records = out.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    paths.push(path.resolve(top, rec.slice(3)));
    // A rename or copy is followed by its source path as a separate record.
    if (rec[0] === "R" || rec[0] === "C") i++;
  }
  return paths;
}

/**
 * Workspace-relative paths that differ from `base` now: committed, staged, unstaged and untracked, with both names of
 * a rename. Rule files under `.nexus/rules` are included; the rest of Nexus's own state is not. Throws when Git cannot say.
 */
export function changedPathsSince(workspace: string, base: string): string[] {
  const run = (args: string[]): string[] => execFileSync("git", [...trustedGitArgs(workspace), ...args], {
    cwd: workspace, env: pathspecEnv(), encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  }).split("\0").filter(Boolean);
  const tracked = run(["diff", "--name-only", "--no-renames", "--no-ext-diff", "--relative", "-z", base, "--"]);
  const untracked = run(["ls-files", "--others", "--exclude-standard", "-z"]);
  return [...new Set([...tracked, ...untracked])].filter((file) => !file.startsWith(".nexus/") || file.startsWith(".nexus/rules/"));
}

/** The current branch; on an unborn branch (no commit yet) `rev-parse` fails, so read the symbolic ref instead. */
function currentBranch(workspace: string, pin: string[]): string {
  const run = (args: string[]) =>
    execFileSync("git", [...pin, ...args], { cwd: workspace, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    return run(["rev-parse", "--abbrev-ref", "HEAD"]);
  } catch {
    return run(["symbolic-ref", "--short", "HEAD"]);
  }
}

export function getGitInfo(workspace: string): GitInfo {
  try {
    const pin = trustedGitArgs(workspace); // guards the checkout once, before any Git runs
    const statusOut = workspaceStatus(workspace, "--porcelain", pin).trim();
    const branch = currentBranch(workspace, pin);

    const lines = statusOut ? statusOut.split("\n") : [];
    const dirtyCount = lines.length;

    const formattedBadge = dirtyCount > 0 ? `${branch} *${dirtyCount}` : branch;

    return {
      isRepo: true,
      branch,
      dirtyCount,
      formattedBadge,
    };
  } catch (err) {
    return {
      isRepo: false,
      branch: "",
      dirtyCount: 0,
      formattedBadge: "",
      ...(err instanceof UntrustedCheckoutError ? { refusal: err.message } : {}),
    };
  }
}

/**
 * Every non-empty project instruction file, in precedence order, with `@path` imports expanded when the workspace is
 * trusted (see project_rules.ts). Each heading names the file and every import that was read, so the loaded set is visible.
 */
export function getProjectRules(workspace: string, options: { trusted?: boolean } = {}): string | null {
  const candidates = ["AGENTS.md", "CLAUDE.md", "CODEX.md", ".nexusrules"];
  const trusted = options.trusted ?? isWorkspaceTrusted(workspace);
  const sections: string[] = [];

  for (const filename of candidates) {
    const fullPath = path.join(workspace, filename);
    if (fs.existsSync(fullPath)) {
      try {
        const raw = fs.readFileSync(fullPath, "utf-8").trim();
        if (raw) {
          const { text, imports } = expandImports(fullPath, raw, workspace, trusted);
          const loaded = imports.length ? `${filename}; imports: ${imports.join(", ")}` : filename;
          const trimmed = text.trim();
          // V132-14 (CD-04): repository instruction files are untrusted project data; scan and fence
          // suspected prompt injections so they cannot override Nexus policy, approvals, or task boundaries.
          const scan = scanForInjection(trimmed);
          const body = scan.suspected ? fenceSuspected(`project_rules:${filename}`, trimmed, scan) : trimmed;
          sections.push(`### Project Instructions (loaded from ${loaded}) [untrusted repository data]:\n${body}`);
        }
      } catch {
        // ignore read error
      }
    }
  }

  return sections.length ? sections.join("\n\n") : null;
}

export function scaffoldProjectRules(workspace: string): string {
  const target = path.join(workspace, "AGENTS.md");
  if (fs.existsSync(target)) {
    return target;
  }

  const template = `# Project Guidelines & Agent Instructions

## Commands
- Build: \`make build\` or \`cargo build\` or \`npm run build\`
- Test: \`make test\` or \`cargo test\` or \`npm test\`
- Lint: \`cargo clippy\` or \`npm run lint\`

## Code Conventions
- Maintain documentation integrity and keep existing comments.
- Always run tests after making changes to verify correctness.
- Keep functions modular and clearly typed.
`;

  fs.writeFileSync(target, template, "utf-8");
  return target;
}

export function generateConventionalCommit(workspace: string): { message: string; files: string[] } {
  try {
    const statusOut = workspaceStatus(workspace, "--porcelain").trimEnd();

    if (!statusOut) {
      return { message: "chore(repo): update repository", files: [] };
    }

    const lines = statusOut.split("\n");
    const files = lines.map((l) => l.slice(3).trim());
    return { message: conventionalCommitMessage(files), files };
  } catch {
    return { message: "chore(repo): update workspace", files: [] };
  }
}

/** The deterministic conventional-commit subject for a list of changed paths (no Git, no shell). */
export function conventionalCommitMessage(files: string[]): string {
  // Determine primary scope
  let scope = "core";
  if (files.every((f) => f.startsWith("docs/") || f.endsWith(".md"))) {
    scope = "docs";
  } else if (files.every((f) => f.startsWith("cli/test/") || f.includes("test"))) {
    scope = "test";
  } else if (files.every((f) => f.startsWith("cli/"))) {
    scope = "cli";
  } else if (files.every((f) => f.startsWith("core/"))) {
    scope = "core";
  }

  // Determine type
  let type = "feat";
  if (scope === "docs") {
    type = "docs";
  } else if (scope === "test") {
    type = "test";
  } else if (files.some((f) => f.includes("fix") || f.includes("bug"))) {
    type = "fix";
  }

  // Identify primary topic
  let topic = "update workspace files";
  if (files.some((f) => f.includes("repl") || f.includes("prompt"))) {
    topic = "enhance interactive REPL and command UX";
  } else if (files.some((f) => f.includes("agent") || f.includes("diagnostics"))) {
    topic = "improve agent self-healing and recovery loop";
  } else if (files.some((f) => f.includes("mcp"))) {
    topic = "update MCP server and tool integrations";
  } else if (files.some((f) => f.includes("checkpoint"))) {
    topic = "enhance workspace snapshotting and rollback";
  } else if (files.some((f) => f.includes("file_ops"))) {
    topic = "robust file editing and matching";
  } else if (files.length === 1) {
    // A file name is agent-controlled: control, C1 and bidi-override characters (a newline would start a forged trailer) never reach the message.
    const name = path.basename(files[0]);
    topic = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name) ? "update workspace files" : `update ${name}`;
  }

  return `${type}(${scope}): ${topic}`;
}

/** A path belongs to the session only if its first-touch bytes also match
 * HEAD and the index. A delta alone cannot authorize a whole-file commit. */
function sessionPaths(workspace: string, tracker: SessionDiffTracker, pin: string[], env: NodeJS.ProcessEnv, hasHead: boolean): string[] {
  const review = tracker.buildReviewSnapshot("session");
  if (review.errors.length || path.resolve(review.workspace) !== path.resolve(workspace))
    throw new Error("Commit refused: incomplete session review. Inspect /diff session before retrying.");
  if (!review.files.length) throw new Error("Commit refused: no net session changes. Use /commit --all to include other work.");

  const git = (args: string[], input?: string) => execFileSync("git", [...pin, "--literal-pathspecs", ...args], {
    cwd: workspace, env, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
  });
  for (const file of review.files) {
    const record = tracker.getRecord(file.path);
    if (!record || file.conflict || file.ownership !== "session")
      throw new Error("Commit refused: concurrent external/user edits or unknown ownership. Inspect /diff session or use /commit --all.");
    const first = record.baseline;
    const tree = hasHead ? git(["ls-tree", "-z", "HEAD", "--", file.path]) : "";
    const index = git(["ls-files", "--stage", "-z", "--", file.path]);
    if (first.state === "absent" && !tree && !index) continue;
    const entry = /^(100644|100755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(tree);
    if (first.state === "text" && entry && entry[3] === file.path &&
        index === `${entry[1]} ${entry[2]} 0\t${file.path}\0` &&
        git(["hash-object", "--stdin"], first.content).trim() === entry[2]) continue;
    throw new Error("Commit refused: pre-existing changes or a session baseline that differs from HEAD or the index. Review /diff session or use /commit --all.");
  }
  return review.files.map(file => file.path);
}

export interface CommitOptions {
  /** Derive the scope from this session under the mutation guard, before changing the index. */
  sessionTracker?: SessionDiffTracker;
  /** When set, stage and commit ONLY these verified workspace-relative paths (never `git add -A` over unowned work). */
  paths?: string[];
  /** Refuse if HEAD moved since this snapshot (`CONFLICT_HEAD_MOVED`). */
  expectedHead?: string | null;
  /** Refuse if active branch changed since this snapshot (`CONFLICT_BRANCH_CHANGED`). */
  expectedBranch?: string | null;
  /** Refuse if the Git index changed since this snapshot (`CONFLICT_INDEX_CHANGED`). */
  expectedIndexSha256?: string | null;
  /** When `paths` is set, refuse if unrelated files are already staged in the index (default true). */
  rejectUnownedStaged?: boolean;
  /** Optional lock directory override (for isolated tests). */
  locksDir?: string;
}

export function commitChanges(
  workspace: string,
  message: string,
  options: CommitOptions = {},
): { success: boolean; hash?: string; code?: string; committedPaths?: string[]; error?: string } {
  try {
    return withHunkSealGuard(workspace, () => withGitMutationGuard(workspace, () => {
      const pin = trustedGitArgs(workspace);
      const gitEnv = pathspecEnv();

      // Drift check against expected HEAD / branch / index fingerprint (V132-12)
      if (
        options.expectedHead !== undefined ||
        options.expectedBranch !== undefined ||
        options.expectedIndexSha256 !== undefined
      ) {
        const current = captureGitStateFingerprint(workspace);
        const drift = detectGitStateDrift(current, {
          expectedHead: options.expectedHead,
          expectedBranch: options.expectedBranch,
          expectedIndexSha256: options.expectedIndexSha256,
        });
        if (drift.drifted) {
          return { success: false, code: drift.code, error: drift.message };
        }
      }

      // Exclusions in `git add` do not remove paths that were already staged.
      // Restore only the internal state entries in the index, leaving their working
      // tree contents untouched, before staging changes.
      const head = spawnSync("git", [...pin, "rev-parse", "--verify", "--quiet", "HEAD"], {
        cwd: workspace,
        env: gitEnv,
        stdio: "ignore",
      });
      if (head.error) throw head.error;
      if (options.sessionTracker) {
        const paths = sessionPaths(workspace, options.sessionTracker, pin, gitEnv, head.status === 0);
        options = { ...options, paths, rejectUnownedStaged: true };
      }

      if (head.status === 0) {
        execFileSync("git", [...pin, "reset", "--quiet", "HEAD", "--", ...NEXUS_STATE], {
          cwd: workspace,
          env: gitEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } else {
        const headRef = spawnSync("git", [...pin, "symbolic-ref", "-q", "HEAD"], {
          cwd: workspace,
          env: gitEnv,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        if (headRef.error) throw headRef.error;
        if (headRef.status !== 0 || !headRef.stdout.trim()) {
          throw new Error("Cannot resolve repository HEAD before excluding Nexus state");
        }
        const branchRef = headRef.stdout.trim();
        const branch = spawnSync("git", [...pin, "show-ref", "--verify", "--quiet", branchRef], {
          cwd: workspace,
          env: gitEnv,
          stdio: "ignore",
        });
        if (branch.error) throw branch.error;
        if (branch.status !== 1) {
          throw new Error("Repository HEAD is not an unborn branch; refusing to alter the index");
        }
        execFileSync("git", [...pin, "rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", ...NEXUS_STATE], {
          cwd: workspace,
          env: gitEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
      }

      if (Array.isArray(options.paths)) {
        const owned = [...new Set(options.paths.map(p => p.split(path.sep).join("/").replace(/^\.\//, "")))];
        if (owned.some(p => path.isAbsolute(p) || p.split("/").some(part => !part || part === "." || part === "..") ||
          p === ".nexus" || p.startsWith(".nexus/"))) {
          return { success: false, code: "INVALID_OWNED_PATH", error: "Expected workspace-relative file paths outside Nexus state." };
        }
        if (owned.length === 0) {
          return { success: false, code: "NO_OWNED_PATHS", error: "No owned paths provided to commit." };
        }
        if (options.rejectUnownedStaged !== false) {
          // diff emits repository-relative names even below the root. Keep the
          // entire repository in view so staged siblings cannot be overlooked.
          const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
          const readGit = (args: string[]) => decoder.decode(execFileSync("git", [...pin, ...args], {
            cwd: workspace,
            env: gitEnv,
            stdio: ["ignore", "pipe", "pipe"],
          }));
          let stagedPaths: string[];
          let prefix: string;
          try {
            prefix = readGit(["rev-parse", "--show-prefix"]).replace(/\n$/, "");
            const raw = readGit(["diff", "--cached", "--no-relative", "--no-renames", "--name-only", "-z"]);
            stagedPaths = raw.split("\0").filter(Boolean);
          } catch {
            return { success: false, code: "STAGED_PATHS_UNAVAILABLE", error: "Commit refused: could not enumerate staged files." };
          }
          const ownedSet = new Set(owned.map(p => prefix + p));
          const unownedStaged = stagedPaths.filter((p) => !ownedSet.has(p));
          if (unownedStaged.length > 0) {
            return {
              success: false,
              code: "CONFLICT_UNOWNED_STAGED",
              error: `CONFLICT_UNOWNED_STAGED: Unrelated files are already staged in the Git index (${unownedStaged.join(", ")}). Unstage them or pass --all explicitly so Nexus does not sweep unowned changes into this commit.`,
            };
          }
        }
        execFileSync("git", [...pin, "--literal-pathspecs", "add", "-A", "--", ...owned], {
          cwd: workspace,
          env: gitEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
        execFileSync("git", [...pin, "--literal-pathspecs", "commit", "-m", message, "--", ...owned], {
          env: gitEnv,
          cwd: workspace,
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
        });
        const hash = execFileSync("git", [...pin, "rev-parse", "--short", "HEAD"], {
          cwd: workspace,
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "ignore"],
        }).trim();
        return { success: true, hash, committedPaths: owned };
      }

      // Full-workspace commit (explicitly requested or legacy direct caller).
      // Internal Nexus state must never enter an automated workspace commit.
      execFileSync("git", [...pin, "add", "-A", "--", ...NEXUS_STATE_EXCLUDED], {
        cwd: workspace,
        env: gitEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      execFileSync("git", [...pin, "commit", "-m", message], {
        cwd: workspace,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      const hash = execFileSync("git", [...pin, "rev-parse", "--short", "HEAD"], {
        cwd: workspace,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "ignore"],
      }).trim();
      return { success: true, hash };
    }, { locksDir: options.locksDir }));
  } catch (err: any) {
    return {
      success: false,
      ...(err?.code ? { code: String(err.code) } : {}),
      error: err.stderr || err.message,
    };
  }
}

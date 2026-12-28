/**
 * The one place the worktree feature runs Git.
 *
 * Every call pins the configuration that could otherwise turn a repository into code execution or change what a
 * result means: no replace objects, no hooks (`core.hooksPath` plus the Git 2.54+ configured-hook switch), no
 * fsmonitor, no external transport helpers, no inherited repository-selecting environment. Refs and paths that
 * come from a user are passed after `--end-of-options`; callers also validate them first (see paths.ts), so a
 * name such as `--upload-pack=...` is refused before it reaches Git.
 *
 * Trust boundary: the agent's sandbox can write its worktree, `.git` pointer and nested repositories included, so
 * `git()` first refuses a checkout whose `.git` leads anywhere the agent could have planted (`untrustedCheckoutReason`),
 * and then runs Git against the VERIFIED git directory (`--git-dir`/`--work-tree`), so a pointer rewritten after the
 * check is never re-read. Past that, `.git/config`, the user's and the system's Git configuration are trusted as Git trusts them. Hooks,
 * fsmonitor and external transports are pinned off because a checkout can reach them, but a `filter.<name>.clean`
 * command configured in that trusted configuration still runs when `git status` compares content; `.gitattributes`
 * can only name a filter, never define its command.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { envWithoutConfiguredHooks } from "../core/git_hook_guard.js";
import { MAX_POINTER_BYTES, PATHSPEC_MODE_ENV, parseGitfilePointer, parseSubmoduleStatus, programSettingReason, readSmallFile, redirectReason, untrustedCheckoutReason, verifyCheckout } from "../core/checkout_trust.js";
export { parseSubmoduleStatus, untrustedCheckoutReason };
import { redactSecrets } from "../ui.js";

/** Hook events Nexus-initiated worktree commands must never fire. */
export const SUPPRESSED_HOOK_EVENTS = [
  "post-checkout", "pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-merge",
  "pre-merge-commit", "pre-rebase", "post-rewrite", "reference-transaction", "post-index-change", "pre-auto-gc",
] as const;

export const PINNED_GIT_FLAGS: readonly string[] = [
  "--no-replace-objects",
  "--no-optional-locks",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "protocol.ext.allow=never",
  "-c", "submodule.recurse=false",
  "-c", "core.quotePath=false",
];

/** Variables that would redirect Git at another repository, object store, diff driver or ref namespace, or change how pathspecs are read. */
export const SCRUBBED_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_EXTERNAL_DIFF", "GIT_REPLACE_REF_BASE", "GIT_PAGER", "GIT_SSH_COMMAND",
  "GIT_ASKPASS", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES",
  ...PATHSPEC_MODE_ENV,
];

export class GitError extends Error {
  constructor(message: string, readonly status: number | null, readonly args: readonly string[]) {
    super(message);
    this.name = "GitError";
  }
}

/**
 * Text that may carry bytes from the agent's worktree (a path, Git's own error line) shown with control, C1, bidi and
 * line-separator characters escaped, never raw: they would otherwise reach the operator's terminal as escape sequences.
 */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A checkout (or a repository nested in one) whose Git directory the sandboxed agent could have planted. */
export class UntrustedCheckoutError extends GitError {
  constructor(cwd: string, reason: string, args: readonly string[]) {
    super(`refusing to run Git in ${printable(cwd)}: it is not a trusted worktree of this repository (${printable(reason)})`, null, args);
    this.name = "UntrustedCheckoutError";
  }
}

export interface GitResult { status: number | null; stdout: string; stderr: string; timedOut: boolean }

export interface GitOptions {
  /** Milliseconds before the child is killed (default 30 s). */
  timeoutMs?: number;
  /** Do not throw on a non-zero exit. */
  allowFailure?: boolean;
  /** Extra environment (applied after scrubbing); never the repository selectors. */
  env?: Record<string, string>;
  maxBuffer?: number;
  /** Text for the child's standard input (for `--stdin` forms). */
  input?: string;
}

/** Submodule levels `nestedRepositoryReason` walks before refusing rather than guessing. */
const MAX_SUBMODULE_DEPTH = 4;
/** Entries read in untracked directories while looking for a planted repository, and the size of a file listing. */
const MAX_UNTRACKED_ENTRIES_SCANNED = 100_000;
const LISTING_BUFFER = 256 * 1024 * 1024;

/**
 * Whether a repository the agent could have planted sits below `dir`: a gitlink in the index or an untracked directory
 * holding a `.git`. Git itself descends into submodules when it reports status, reading their configuration, so this
 * runs before every status. Undefined when `dir` is not an agent-writable checkout or nothing is wrong.
 */
export function nestedRepositoryReason(dir: string, depth = 0): string | undefined {
  const own = verifyCheckout(dir);
  if (own.reason) return own.reason;
  if (!own.gitDir) return plantedSubmoduleReason(dir);
  if (depth > MAX_SUBMODULE_DEPTH) return `submodules are nested more than ${MAX_SUBMODULE_DEPTH} levels deep below ${dir}`;
  const candidates = new Set<string>();
  // Large trees: the listings can be long, and one that does not fit is a refusal, not a pass.
  const listing = (args: string[]) => git(dir, args, { maxBuffer: LISTING_BUFFER }).stdout.split("\0");
  // Paths are decoded as UTF-8: bytes that are not valid become U+FFFD and name nothing on disk, so a gitlink or a
  // directory with such a name could hide a planted repository from this check while Git still descends into it. Those
  // are refused, not skipped; an ordinary file with such a name is fine.
  const undecodable = (name: string) => name.includes("\uFFFD");
  for (const entry of listing(["ls-files", "-s", "-z"])) {
    const tab = entry.indexOf("\t"); // the path follows the first tab and may itself contain any character, a newline included
    if (tab <= 0 || !/^160000 [0-9a-f]+ \d$/.test(entry.slice(0, tab))) continue; // only a gitlink can hide a repository
    if (undecodable(entry)) return `a submodule path below ${dir} is not valid UTF-8; it cannot be checked for a planted repository`;
    candidates.add(entry.slice(tab + 1));
  }
  // `--directory` keeps the listing short; Git collapses an untracked directory into one `dir/` entry, so a repository
  // planted anywhere below it is looked for on disk, within a budget.
  let budget = MAX_UNTRACKED_ENTRIES_SCANNED;
  // Git never reads a repository inside an ignored directory (`node_modules`) when it reports status: not scanned, not counted.
  const ignored = new Set(listing(["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"]).filter((entry) => entry.endsWith("/")).map((entry) => path.join(dir, entry.slice(0, -1))));
  for (const entry of listing(["ls-files", "-o", "--exclude-standard", "--directory", "-z"])) {
    if (!entry.endsWith("/")) continue; // an ordinary untracked file, whatever its name, hides nothing
    if (undecodable(entry)) return `an untracked directory below ${dir} is not valid UTF-8; it cannot be checked for a planted repository`;
    const found = gitDirectoriesBelow(path.join(dir, entry), budget, ignored);
    if (found === undefined) return `more than ${MAX_UNTRACKED_ENTRIES_SCANNED} entries sit in untracked directories below ${dir}; none can be checked for a planted repository`;
    if (found.undecodable !== undefined) return `a path below ${dir} is not valid UTF-8; it cannot be checked for a planted repository`;
    budget -= found.scanned;
    for (const repo of found.repos) candidates.add(path.relative(dir, repo));
  }
  for (const rel of candidates) {
    const sub = path.join(dir, rel);
    try { fs.lstatSync(path.join(sub, ".git")); } catch { continue; } // an ordinary directory, or a submodule not initialised here
    const reason = nestedRepositoryReason(sub, depth + 1); // a planted repository can sit below a legitimate submodule too
    if (reason) return reason;
  }
  return undefined;
}

/** The file type of a submodule in an index entry's mode. Git goes by the type and ignores what the other bits say. */
const GITLINK_TYPE = 0o160000;
const FILE_TYPE = 0o170000;
/** Several million files; Git reads the index whole. */
const MAX_INDEX_BYTES = 512 * 1024 * 1024;

/**
 * The same question for an ordinary repository. Git runs in a submodule's own directory, with that repository's
 * configuration, when it reports status or stages, and a sandboxed command can put a repository of its own in the index.
 * Git itself lists the entries: reading the index here could miss one that Git sees.
 */
function plantedSubmoduleReason(dir: string, depth = 0): string | undefined {
  let root = path.resolve(dir);
  while (!fs.existsSync(path.join(root, ".git"))) {
    if (path.dirname(root) === root) return undefined;
    root = path.dirname(root);
  }
  const gitDir = fs.realpathSync(path.resolve(root, resolveGitDir(root)));
  const indexes = fs.readdirSync(gitDir).filter((name) => name === "index" || name.startsWith("sharedindex."));
  if (indexes.length === 0) return undefined;
  for (const name of indexes) {
    const stat = fs.lstatSync(path.join(gitDir, name), { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.size > MAX_INDEX_BYTES)) return `${path.join(gitDir, name)} is not a plain file of at most ${MAX_INDEX_BYTES} bytes`;
  }
  if (depth > MAX_SUBMODULE_DEPTH) return `submodules are nested more than ${MAX_SUBMODULE_DEPTH} levels deep below ${dir}`;
  const listed = spawnSync("git", [...PINNED_GIT_FLAGS, "ls-files", "-s", "-z"], { cwd: root, env: baseEnv(), timeout: 30_000, maxBuffer: LISTING_BUFFER });
  if (listed.status !== 0) return `the submodules of ${root} could not be listed`;
  for (const entry of listed.stdout.toString("utf8").split("\0")) {
    if ((Number.parseInt(entry, 8) & FILE_TYPE) !== GITLINK_TYPE) continue;
    if (entry.includes("\uFFFD")) return `a submodule path below ${root} is not valid UTF-8; it cannot be checked for a planted repository`;
    const sub = path.join(root, entry.slice(entry.indexOf("\t") + 1));
    if (!fs.lstatSync(path.join(sub, ".git"), { throwIfNoEntry: false })) continue; // not initialised here
    let subGitDir: string;
    try { subGitDir = fs.realpathSync(path.resolve(sub, resolveGitDir(sub))); } catch { return `${path.join(sub, ".git")} could not be verified`; }
    const redirect = redirectReason(subGitDir);
    if (redirect) return redirect;
    // The one hook that reporting a submodule's status can run; the others, which git-lfs also installs, need a command there.
    const hook = path.join(subGitDir, "hooks", "post-index-change");
    if (fs.lstatSync(hook, { throwIfNoEntry: false })) return `the submodule ${sub} has the Git hook ${hook}`;
    const reason = programSettingReason(subGitDir) ?? plantedSubmoduleReason(sub, depth + 1);
    if (reason) return reason;
  }
  return undefined;
}

/** The Git directory `<root>/.git` is or points to. Throws when it is neither a directory nor a plain pointer. */
function resolveGitDir(root: string): string {
  const dotGit = path.join(root, ".git");
  if (fs.lstatSync(dotGit).isDirectory()) return dotGit;
  const content = readSmallFile(dotGit, MAX_POINTER_BYTES);
  const target = content === undefined ? undefined : parseGitfilePointer(content);
  if (target === undefined) throw new Error(`${dotGit} is not a plain pointer file`);
  return target;
}

/** Directories at or below `root` that hold a `.git`, and how many entries were read; undefined when `budget` runs out. */
function gitDirectoriesBelow(root: string, budget: number, skip: ReadonlySet<string>): { repos: string[]; scanned: number; undecodable?: string } | undefined {
  const repos: string[] = [];
  const pending = [root];
  let scanned = 0;
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let names: fs.Dirent[];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of names) {
      if (++scanned > budget) return undefined;
      if (entry.isDirectory() && entry.name.includes("\uFFFD")) return { repos, scanned, undecodable: path.join(dir, entry.name) };
      if (entry.name === ".git") repos.push(dir);
      else if (entry.isDirectory() && !skip.has(path.join(dir, entry.name))) pending.push(path.join(dir, entry.name));
    }
  }
  return { repos, scanned };
}

let hookEnvCache: { key: string; env: NodeJS.ProcessEnv } | undefined;

function baseEnv(): NodeJS.ProcessEnv {
  // Computed per process-environment value: envWithoutConfiguredHooks spawns `git --version`.
  // PATH counts: pinHostGit changes it, and the old value could still find a program in the workspace.
  const key = JSON.stringify([process.env.PATH, process.env.GIT_CONFIG_PARAMETERS]);
  if (!hookEnvCache || hookEnvCache.key !== key) {
    hookEnvCache = { key, env: envWithoutConfiguredHooks(process.cwd(), SUPPRESSED_HOOK_EVENTS) };
  }
  const env: NodeJS.ProcessEnv = { ...hookEnvCache.env };
  for (const name of SCRUBBED_ENV) delete env[name];
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  env.LANGUAGE = "C";
  return env;
}

export function git(cwd: string, args: readonly string[], options: GitOptions = {}): GitResult {
  const result = gitBytes(cwd, args, options);
  return { ...result, stdout: result.stdout.toString("utf8") };
}

/** Use the same checkout verification, configuration and byte bounds for patches as for text commands. */
export function gitBytes(
  cwd: string,
  args: readonly string[],
  options: Omit<GitOptions, "input"> & { input?: string | Buffer } = {},
): Omit<GitResult, "stdout"> & { stdout: Buffer } {
  const checkout = verifyCheckout(cwd);
  if (checkout.reason) throw new UntrustedCheckoutError(cwd, checkout.reason, args);
  const pin = checkout.gitDir ? ["--git-dir", checkout.gitDir, "--work-tree", checkout.workTree!] : [];
  const result = spawnSync("git", [...PINNED_GIT_FLAGS, ...pin, ...args], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    input: options.input ?? "",
    env: { ...baseEnv(), ...(options.env ?? {}) },
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
  });
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const out = { status: result.status, stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr?.toString("utf8") ?? "", timedOut };
  if (result.error && !timedOut) throw new GitError(`git could not run: ${(result.error as Error).message}`, null, args);
  if (!options.allowFailure && (timedOut || result.status !== 0)) {
    const detail = timedOut ? "timed out" : printable(redactSecrets(out.stderr.trim().split("\n")[0] ?? "").slice(0, 300));
    throw new GitError(`git ${args[0] ?? ""} failed: ${detail || `exit ${result.status}`}`, result.status, args);
  }
  return out;
}

/** `git ...` stdout, trimmed of one trailing newline. */
export function gitOut(cwd: string, args: readonly string[], options: GitOptions = {}): string {
  return git(cwd, args, options).stdout.replace(/\n$/, "");
}

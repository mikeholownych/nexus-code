/**
 * Which checkouts the host may run Git in. The agent's sandbox can write its worktree (its `.git` pointer and nested
 * repositories included) but nothing outside it, and Git reads the configuration of whatever repository `.git` leads
 * to, so a planted one is a way to run a command on the host. Pure file-system checks, shared by the worktree Git helper
 * (`worktrunk/git.ts`), the session's own Git helpers and the checkpoint manager; no dependency on any of them.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

/** Variables that change how Git reads pathspecs; an inherited one would turn a `:(top)` magic pathspec literal or case-insensitive. */
export const PATHSPEC_MODE_ENV: readonly string[] = ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"];

/**
 * The path in a `.git` pointer file, read the way Git reads it: the content must start with `gitdir: `, only the
 * trailing line break is dropped, and nothing else is trimmed. A guard that trimmed would resolve a different directory
 * than Git does for `gitdir: x ` and could be shown a harmless one; such a pointer is refused instead.
 */
export function parseGitfilePointer(content: string): string | undefined {
  if (!content.startsWith("gitdir: ")) return undefined;
  const target = content.slice("gitdir: ".length).replace(/\r?\n$/, "");
  if (target === "" || target !== target.trim() || /[\0\r\n]/.test(target)) return undefined;
  return target;
}

/**
 * The text of a small regular file, or undefined. The agent controls these paths: a FIFO would block the host's
 * synchronous read for ever, a link to `/dev/zero` or a huge sparse file would exhaust memory. Nothing is opened unless
 * `lstat` says it is a plain file of at most `maxBytes`, and it is opened non-blocking without following links.
 */
export function readSmallFile(file: string, maxBytes: number): string | undefined {
  return readPlainFile(file, maxBytes)?.toString("utf8");
}

/** The bytes of such a file (see `readSmallFile`), or undefined. */
export function readPlainFile(file: string, maxBytes: number): Buffer | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return undefined;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size > maxBytes) return undefined;
      const bytes = Buffer.allocUnsafe(opened.size + 1); // one more than expected: filling it means the file is growing
      let length = 0;
      for (let read = -1; read !== 0 && length < bytes.length; length += read) read = fs.readSync(fd, bytes, length, bytes.length - length, null);
      return length > opened.size ? undefined : bytes.subarray(0, length);
    } finally { fs.closeSync(fd); }
  } catch { return undefined; }
}

export const MAX_POINTER_BYTES = 4096;
const MAX_CONFIG_BYTES = 1024 * 1024;

/** Repositories this process has opened and their linked worktrees (from `git worktree list`, run where the operator is). */
const knownCommonDirs = new Set<string>();
const knownLinkedWorktrees = new Set<string>();
export function rememberRepository(commonDir: string, linkedWorktrees: readonly string[]): void {
  knownCommonDirs.add(commonDir);
  for (const dir of linkedWorktrees) {
    try { knownLinkedWorktrees.add(fs.realpathSync(dir)); } catch { /* gone: nothing to run Git in */ }
  }
}

/**
 * Whether `root`, which has a `.git` DIRECTORY, is really a linked worktree whose `.git` FILE the agent replaced: it is
 * a linked worktree of a repository this process opened, or it is registered (with its `.git` file) in an enclosing
 * repository's or an opened repository's worktree registry. A registry entry that cannot be read is skipped on its own,
 * never ending the scan of the others.
 */
export function replacedWorktreeReason(root: string): string | undefined {
  if (knownLinkedWorktrees.has(root)) return `${root} is a linked worktree whose .git file was replaced by a repository`;
  const registries = new Set<string>(Array.from(knownCommonDirs, (common) => path.join(common, "worktrees")));
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    registries.add(path.join(dir, ".git", "worktrees"));
    if (path.dirname(dir) === dir) break;
  }
  // The sibling layout (`<repo>.<branch>` beside `<repo>`) puts the main repository next to the worktree, not above it.
  // Its name is a prefix of this one, up to a dot, so it is looked up directly: listing the parent costs as much as the
  // parent is large, on every call, and finds nothing when the parent cannot be read.
  const parent = path.dirname(root);
  const name = path.basename(root);
  for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
    const main = name.slice(0, dot);
    if (main !== "" && main !== "." && main !== "..") registries.add(path.join(parent, main, ".git", "worktrees"));
  }
  for (const registry of registries) {
    let names: string[];
    try { names = fs.readdirSync(registry); } catch { continue; } // no registry here
    for (const name of names) {
      try {
        const recorded = readSmallFile(path.join(registry, name, "gitdir"), MAX_POINTER_BYTES)?.trim();
        if (recorded === undefined) continue;
        if (path.basename(recorded) === ".git" && fs.realpathSync(path.dirname(path.resolve(registry, name, recorded))) === root) {
          return `${root} is a linked worktree registered in ${path.dirname(path.dirname(registry))} whose .git file was replaced by a repository`;
        }
      } catch { /* a stale entry (its directory was deleted by hand) */ }
    }
  }
  return undefined;
}

/**
 * The agent runs in a sandbox that can write its worktree, `.git` pointer file and any nested repository included, but
 * nothing outside it. Git reads the configuration of whatever repository `.git` leads to; a planted one can carry
 * commands (`filter.*.clean`, `commit.gpgsign` with `gpg.program`) that would run on the host. A checkout is trusted only
 * when every `.git` file on the way up is a plain pointer to a Git directory OUTSIDE the outermost linked worktree
 * (outside what the agent can write) that points back at it (`gitdir` of a `<common>/worktrees/<name>` entry, or
 * `core.worktree` of a separate or submodule Git directory), and no repository with a real `.git` directory sits inside
 * a linked worktree. `gitDir`/`workTree` are the verified pair for the nearest `.git` file: Git is then run against them
 * directly, so a pointer rewritten after this check is not re-read.
 */
export function verifyCheckout(cwd: string): { reason?: string; gitDir?: string; workTree?: string } {
  let start: string;
  try { start = fs.realpathSync(cwd); } catch { return {}; }
  const files: string[] = [];
  const directories: string[] = [];
  for (let dir = start; ; dir = path.dirname(dir)) {
    try {
      if (fs.lstatSync(path.join(dir, ".git")).isDirectory()) directories.push(dir); else files.push(dir);
    } catch { /* no .git here */ }
    if (path.dirname(dir) === dir) break;
  }
  // The agent-writable boundary is the outermost LINKED worktree (its `.git` leads to `<common>/worktrees/<name>`). A
  // `.git` file above it (a bare-repository layout `project/.git` -> `.bare`) is the operator's, not the agent's.
  const isLinkedRoot = (root: string): boolean => {
    try {
      const content = readSmallFile(path.join(root, ".git"), MAX_POINTER_BYTES);
      const target = content === undefined ? undefined : parseGitfilePointer(content);
      return target !== undefined && path.basename(path.dirname(fs.realpathSync(path.resolve(root, target)))) === "worktrees";
    } catch { return false; }
  };
  const outer = [...files].reverse().find(isLinkedRoot) ?? files[files.length - 1];
  if (!outer) {
    // A plain repository (or none). But a registered linked worktree whose `.git` file the agent replaced by a repository
    // looks exactly like one: the main repository's worktree registry says it is not.
    for (const root of directories) {
      const replaced = replacedWorktreeReason(root);
      if (replaced) return { reason: replaced };
    }
    if (directories[0] !== undefined) {
      const reason = plainRepositoryReason(directories[0]);
      if (reason) return { reason };
    }
    // A registered linked worktree whose `.git` was DELETED has no `.git` at all: Git would find the enclosing repository
    // and act on it. Every directory between here and that repository is a candidate root.
    for (let dir = start; dir !== directories[0] && path.dirname(dir) !== dir; dir = path.dirname(dir)) {
      const missing = replacedWorktreeReason(dir);
      if (missing) return { reason: missing.replace("whose .git file was replaced by a repository", "whose .git file is missing") };
    }
    return {};
  }
  const planted = directories.find((dir) => inside(outer, dir));
  if (planted) return { reason: `${planted} is a repository nested inside the linked worktree ${outer}` };
  let pinned: { gitDir: string; workTree: string } | undefined;
  for (const root of files.filter((candidate) => inside(outer, candidate))) {
    const dotGit = path.join(root, ".git");
    try {
      const content = readSmallFile(dotGit, MAX_POINTER_BYTES);
      if (content === undefined) return { reason: `${dotGit} is not a plain pointer file` };
      const target = parseGitfilePointer(content);
      if (target === undefined) return { reason: `${dotGit} is not a well-formed gitdir pointer` };
      const admin = fs.realpathSync(path.resolve(root, target));
      if (inside(outer, admin)) return { reason: `${dotGit} leads into a repository inside the worktree itself` };
      let pointsBack = false;
      if (path.basename(path.dirname(admin)) === "worktrees") {
        const common = fs.realpathSync(path.dirname(path.dirname(admin)));
        if (inside(outer, common)) return { reason: `${dotGit} leads into a repository inside the worktree itself` };
        const back = readSmallFile(path.join(admin, "gitdir"), MAX_POINTER_BYTES)?.trim();
        pointsBack = back !== undefined && fs.realpathSync(path.resolve(admin, back)) === path.join(root, ".git");
      } else {
        const configured = /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(readSmallFile(path.join(admin, "config"), MAX_CONFIG_BYTES) ?? "");
        pointsBack = configured !== null && fs.realpathSync(path.resolve(admin, configured[1])) === root;
      }
      if (!pointsBack) return { reason: `the Git directory behind ${dotGit} does not point back at it` };
      pinned ??= { gitDir: admin, workTree: root };
    } catch {
      return { reason: `${dotGit} could not be verified` };
    }
  }
  return pinned ?? {};
}

/**
 * Keys whose value Git (or git-lfs) runs, and conditional includes: whether Git reads one depends on the branch or the
 * directory it runs in, so what it holds cannot be judged here. `core.fsmonitor` may also be a boolean, which runs nothing.
 */
const PROGRAM_KEYS = `^(${[
  "includeif\\..*\\.path",
  "hook\\..*\\.command",
  "filter\\..*\\.(clean|smudge|process)",
  "core\\.(fsmonitor|hookspath|sshcommand|gitproxy|askpass|alternaterefscommand)",
  "diff\\.external", "diff\\..*\\.(command|textconv)", "merge\\..*\\.driver",
  "gpg\\.(.*\\.)?(program|defaultkeycommand)", "credential\\.(.*\\.)?helper",
  "remote\\..*\\.(uploadpack|receivepack|vcs)", "protocol\\.(ext\\.)?allow", "submodule\\..*\\.update",
  "lfs\\.(customtransfer\\..*\\.path|extension\\..*\\.(clean|smudge))",
].join("|")})$`;
/** What `git lfs install` writes: it names the operator's own git-lfs, not a program of the repository's. */
const GIT_LFS_SETTINGS: Readonly<Record<string, string>> = {
  "filter.lfs.clean": "git-lfs clean -- %f", "filter.lfs.smudge": "git-lfs smudge -- %f", "filter.lfs.process": "git-lfs filter-process",
};

/**
 * The setting in a repository's own configuration (included files and `config.worktree` too) that names a program, or
 * undefined. For repositories a sandboxed command could have written; reading a file with `git config --file` runs nothing.
 */
export function programSettingReason(gitDir: string): string | undefined {
  for (const name of ["config", "config.worktree"]) {
    const file = path.join(gitDir, name);
    if (!fs.existsSync(file)) continue;
    if (readSmallFile(file, MAX_CONFIG_BYTES) === undefined) return `${file} is not a plain file`;
    let listed: string;
    try {
      listed = execFileSync("git", ["config", "--file", file, "--includes", "-z", "--get-regexp", PROGRAM_KEYS],
        { cwd: path.parse(file).root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 });
    } catch (error) {
      if ((error as { status?: number }).status === 1) continue; // no such key
      return `${file} could not be read`;
    }
    for (const entry of listed.split("\0").filter(Boolean)) {
      const at = entry.indexOf("\n");
      const key = at < 0 ? entry : entry.slice(0, at);
      const value = at < 0 ? "true" : entry.slice(at + 1);
      if (value === "" || GIT_LFS_SETTINGS[key] === value) continue;
      if (key.startsWith("submodule.") && !value.startsWith("!")) continue; // a mode such as "rebase", not a command
      if (key === "core.fsmonitor" && /^(true|false|yes|no|on|off|0|1)$/i.test(value)) continue;
      if (key.startsWith("includeif.")) return `${file} includes ${value} only under a condition, so what it sets cannot be checked`;
      return `${file} sets ${key}, which names a program for Git to run`;
    }
  }
  return undefined;
}

/**
 * Why Git would not read the settings in `gitDir`, the directory of an ordinary repository or a submodule. Git writes
 * `commondir` only for a linked worktree; elsewhere it replaces the configuration, unless it names the directory itself,
 * as the one that holds its place for the sandbox does (git_settings_lock.ts).
 */
export function redirectReason(gitDir: string): string | undefined {
  const file = path.join(gitDir, "commondir");
  if (!fs.lstatSync(file, { throwIfNoEntry: false }) || readSmallFile(file, MAX_POINTER_BYTES) === ".\n") return undefined;
  return `${file} redirects the repository's configuration`;
}

/** Whether each workspace (by its real path) had a repository before any sandboxed command of this process ran there. */
const repositoryAtStart = new Map<string, boolean>();
/** Record it now, before the first sandboxed command; later calls change nothing. */
export function rememberRepositoryPresence(workspace: string): void {
  if (!fs.existsSync(workspace)) return; // no sandboxed command can start there yet
  const root = fs.realpathSync(workspace);
  if (!repositoryAtStart.has(root)) repositoryAtStart.set(root, fs.existsSync(path.join(root, ".git")));
}

/**
 * Why the repository with a real `.git` directory at `root` is not one to run Git in. Its settings are read-only to
 * sandboxed commands (git_settings_lock.ts), which leaves what a command can still add beside them.
 */
function plainRepositoryReason(root: string): string | undefined {
  const gitDir = path.join(root, ".git");
  const redirect = redirectReason(gitDir);
  if (redirect) return redirect;
  if (repositoryAtStart.get(root) === false) {
    const setting = programSettingReason(gitDir);
    if (setting) return `the repository was created during this session and ${setting}`;
    const hooks = path.join(gitDir, "hooks");
    const hook = fs.existsSync(hooks) ? fs.readdirSync(hooks).find((name) => !name.endsWith(".sample")) : undefined;
    if (hook) return `the repository was created during this session and has the Git hook ${path.join(hooks, hook)}`;
  }
  return undefined;
}

/** `git submodule status` lines as {path, initialised}; a path may contain spaces. */
export function parseSubmoduleStatus(listing: string): Array<{ path: string; initialised: boolean }> {
  const found: Array<{ path: string; initialised: boolean }> = [];
  for (const line of listing.split("\n")) {
    const match = /^(.)[0-9a-f]{40,64} (.*?)(?: \(.*\))?$/.exec(line);
    if (match) found.push({ path: match[2], initialised: match[1] !== "-" });
  }
  return found;
}

/** The reason `cwd` is not a trusted checkout (see `verifyCheckout`), or undefined. */
export function untrustedCheckoutReason(cwd: string): string | undefined {
  return verifyCheckout(cwd).reason;
}

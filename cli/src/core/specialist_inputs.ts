/**
 * Shared rules for text that becomes a unit's input: which workspace paths may never be read into it, how the
 * candidate diff is built without them, and the credential redaction applied before it is persisted or prompted.
 */
import type { InputContext } from "./operation_runner.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { SecurityManager } from "../security.js";
import { MAX_SPECIALIST_INPUT_CHARS } from "./specialist_profiles.js";
import { redactForPersistence } from "./persistence_protection.js";
import { trustedGitArgs } from "../git.js";
import { verifyCheckout } from "./checkout_trust.js";
import { UntrustedCheckoutError } from "../worktrunk/git.js";

/**
 * Whether a workspace-relative path is off limits as input text: protected by the workspace security policy (the one
 * read_file applies), or inside Nexus's own state directory (`.nexus`, compared case-insensitively because the
 * filesystem may be).
 */
export function inputPathProtection(security: SecurityManager, relative: string): string | undefined {
  const segments = relative.split(/[\\/]/).map((segment) => segment.toLowerCase());
  if (segments.includes(".nexus")) return "inside .nexus";
  const check = security.isPathProtected(relative);
  return check.protected ? (check.reason ?? "protected by the security policy") : undefined;
}

/**
 * Global options for every git call that reads the workspace for a prompt. Rendering is pinned, and nothing the
 * repository configures may run in this process: no fsmonitor hook, no hooks, no replace objects, no system or
 * per-user attributes, no automatic gc. Clean/smudge filters are kept out by the attribute source below.
 */
export const GIT_SAFE = [
  "--no-replace-objects",
  "-c", "core.quotepath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.external=", "-c", "core.pager=cat",
  "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null", "-c", "core.untrackedCache=false",
  "-c", "gc.auto=0", "-c", "maintenance.auto=false",
];
/** Git's empty tree: as GIT_ATTR_SOURCE (where git supports it) it means the worktree's .gitattributes assign no attribute. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * The environment for those calls: inherited GIT_* variables (GIT_DIR, GIT_INDEX_FILE, GIT_CONFIG_PARAMETERS, ...)
 * are dropped, system config and system attributes are ignored, replace objects are off, and attributes come from
 * a tree of the worktree's own .gitattributes files with every filter and diff assignment removed (the empty tree when
 * there are none), so `text`/`eol` normalization still applies but no driver does. `$GIT_DIR/info/attributes` still
 * applies (and where git does not support GIT_ATTR_SOURCE so do the worktree's .gitattributes), so a filter or diff driver assigned that
 * way is refused before any command could invoke it.
 */
export function safeGitEnv(indexFile: string | undefined, attrs?: { tree: string; objects: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  return {
    ...env, ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}), GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ATTR_SOURCE: attrs?.tree ?? EMPTY_TREE, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1",
    ...(attrs ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: attrs.objects } : {}),
  };
}

/** Drops every `filter` and `diff` assignment (and unset/unspecify forms) from .gitattributes text, macros included. */
export function withoutDrivers(text: string): string {
  return text.split("\n").map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const head = /^("(?:[^"\\]|\\.)*"|\S+)(\s+|$)/.exec(trimmed);
    if (!head) return line;
    const rest = trimmed.slice(head[0].length).split(/\s+/).filter(Boolean);
    return [head[1], ...rest.filter((token) => !/^[-!]?(filter|diff)(=|$)/.test(token))].join(" ");
  }).join("\n");
}
const MAX_ATTRIBUTES_BYTES = 1024 * 1024;
/**
 * The first path, among every list used to build a pathspec, whose name is not valid UTF-8: the base tree (a path
 * deleted since the base is only there), the index and the untracked files. Output is decoded as text, so such a name
 * becomes another one that no literal pathspec matches and its change would be silently missing. `run` is a pinned
 * git call against the repository's own index.
 */
export function undecodablePath(run: (args: string[]) => string, commit: string): string | undefined {
  for (const args of [["ls-tree", "-r", "-z", "--name-only", commit], ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]]) {
    const found = run(args).split("\0").find((p) => p.includes("\uFFFD"));
    if (found !== undefined) return found;
  }
  return undefined;
}

export type SnapshotSupport = { ok: true } | { unsupported: string };

/**
 * The repository states the candidate diff and the debugger snapshot are built for, as one finite predicate over the
 * unit's own index and configuration. Inside it the scratch index (base tree, or a copy of the real index) plus the
 * worktree is a faithful picture of the candidate: every index entry is a plain stage-0 file or symlink whose
 * worktree state git actually checks, and file modes and symlinks are real on the filesystem. Outside it the answer
 * would depend on flags that tell git not to look at the worktree (assume-unchanged, skip-worktree, sparse checkout),
 * on modes the filesystem cannot report (`core.filemode=false`, `core.symlinks=false`), on case folding, on gitlinks
 * (submodules: the diff shows only the pointer), or on an unresolved merge, so it is refused with a reason instead of
 * a guess. Also refused: a workspace that is a subdirectory of its repository (attributes and protected-file
 * listings would be relative to it), a SHA-256 repository, and a `filter=` attribute in any worktree .gitattributes
 * (a clean/smudge filter, such as LFS or git-crypt, makes every filtered file differ from its index blob). Not
 * refused, and covered by tests: detached HEAD, linked worktrees, untracked and ignored files, intent-to-add entries,
 * renames and copies, symlinks, a merge or cherry-pick in progress once resolved in the index. Known gaps, not
 * refused: a `-diff` attribute can make the diff exceed its size limit (reported as too large); `GIT_*` config
 * variables are dropped, so the predicate reads the files' configuration only.
 * `run` is a pinned git call against the repository's own index (never written); `root` is the workspace.
 */
export function snapshotSupport(run: (args: string[]) => string, root: string, base?: string): SnapshotSupport {
  const config = new Map<string, string>();
  try {
    for (const line of run(["config", "--type=bool", "--get-regexp", "^core\\.(filemode|symlinks|ignorecase|sparsecheckout)$"]).split("\n")) {
      const [key, value] = line.split(" ");
      if (key) config.set(key.toLowerCase(), value);
    }
  } catch (err: any) {
    if (err?.status !== 1) throw err; // 1 = none of them is set: every default is inside the domain
  }
  const refuse = (what: string, fix: string): SnapshotSupport => ({ unsupported: `${what}; ${fix}` });
  if (run(["rev-parse", "--show-prefix"]).trim()) return refuse("the workspace is a subdirectory of its repository", "run from the repository root");
  // Any answer other than sha1 or sha256 (the flag echoed back, or not understood) means git cannot report the object
  // format; an error that is not "not understood" (a timeout, a permission error, a corrupt repository) is no answer at all.
  let format = "";
  try { format = run(["rev-parse", "--show-object-format"]).trim(); } catch (err: any) {
    if (!/ambiguous argument|unknown option|unknown revision/i.test(String(err?.stderr ?? ""))) throw err;
  }
  if (format !== "sha1" && format !== "sha256") return refuse("git cannot report this repository's object format", "upgrade git or check the repository");
  if (format !== "sha1") return refuse(`the repository uses the ${format} object format, which is not supported`, "no workaround");
  if (config.get("core.filemode") === "false") return refuse("core.filemode is false, so file modes are not read from disk", "set core.filemode=true");
  if (config.get("core.symlinks") === "false") return refuse("core.symlinks is false, so symlinks are checked out as files", "set core.symlinks=true");
  if (config.get("core.ignorecase") === "true") return refuse("core.ignorecase is true (a case-insensitive filesystem), so paths cannot be matched exactly", "no workaround");
  if (config.get("core.sparsecheckout") === "true") return refuse("a sparse checkout is enabled", "run `git sparse-checkout disable`");
  const unmerged = new Set<string>();
  for (const entry of run(["ls-files", "-s", "-z"]).split("\0")) {
    const m = /^(\d{6}) [0-9a-f]+ (\d)\t([\s\S]*)$/.exec(entry);
    if (!m) continue;
    if (m[1] === "160000") return refuse(`${m[3].slice(0, 80)} is a submodule (gitlink): only its pointer would be shown, not its content`, "no workaround");
    if (m[2] !== "0") unmerged.add(m[3]);
  }
  if (unmerged.size) return refuse(`${unmerged.size} path(s) have unresolved merge conflicts (for example ${[...unmerged][0].slice(0, 80)})`, "resolve them");
  for (const entry of run(["ls-files", "-v", "-z", "--cached"]).split("\0")) {
    if (!entry || entry[0] === "H") continue;
    const tag = entry[0];
    const file = entry.slice(2).slice(0, 80);
    if (tag === "S" || tag === "s") return refuse(`${file} is marked skip-worktree (sparse checkout), so git does not look at its worktree state`, "run `git update-index --no-skip-worktree`");
    if (tag >= "a" && tag <= "z") return refuse(`${file} is marked assume-unchanged, so git does not look at its worktree state`, "run `git update-index --no-assume-unchanged`");
    return refuse(`${file} has index state '${tag}' that is not supported`, "no workaround");
  }
  let commit: string;
  try { commit = run(["rev-parse", "--verify", "--end-of-options", `${base ?? "HEAD"}^{commit}`]).trim(); } catch { return refuse("the base commit cannot be resolved", "check the operation's recorded base"); }
  const mangled = undecodablePath(run, commit);
  if (mangled !== undefined) return refuse(`a path (${JSON.stringify(mangled.slice(0, 60))}) is not valid UTF-8 text`, "rename it");
  const everything = run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0");
  for (const file of everything.filter((p) => p && !p.endsWith("/") && path.posix.basename(p) === ".gitattributes")) {
    let text = "";
    try {
      const full = path.join(root, file);
      const st = fs.lstatSync(full);
      if (!st.isFile()) continue;
      if (st.size > MAX_ATTRIBUTES_BYTES) return refuse(`${file.slice(0, 80)} is larger than ${MAX_ATTRIBUTES_BYTES} bytes, so its attributes cannot be applied`, "shrink it");
      text = fs.readFileSync(full, "utf8");
    } catch (err: any) {
      if (err?.code === "ENOENT") continue; // listed but deleted from the worktree: nothing to apply
      return refuse(`${file.slice(0, 80)} could not be read`, "fix its permissions");
    }
    if (/(^|\s)filter=/m.test(text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n"))) return refuse(`${file.slice(0, 80)} assigns a clean/smudge filter, so worktree content differs from the index by design`, "no workaround");
  }
  return { ok: true };
}

/** How every diff the host runs for a prompt is rendered: no colour, no external diff, no textconv. */
const DIFF_RENDER = ["--no-color", "--no-ext-diff", "--no-textconv"];
const DIFF_FLAGS = [...DIFF_RENDER, "--no-renames", "--relative"];
const MAX_DIFF_PATHS = 2_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
/** Path listings scale with the repository, not the change, so they get room for very large repositories. */
const LISTING_MAX_BUFFER = 256 * 1024 * 1024;
/** Paths per `check-attr` call, so its output stays small whatever the repository's size. */
const ATTR_BATCH = 1_000;

/**
 * Refuses (returns why) when a filter or diff driver still applies to any of `files` under the pinned attribute
 * source, which only `$GIT_DIR/info/attributes` (or a worktree .gitattributes where git does not support GIT_ATTR_SOURCE) can still assign.
 * `run` is a pinned git call that takes stdin. Batched so a repository's size never becomes a failure.
 */
export function driverRefusal(run: (args: string[], input: string) => string, files: string[]): string | undefined {
  for (let start = 0; start < files.length; start += ATTR_BATCH) {
    const batch = files.slice(start, start + ATTR_BATCH);
    const checked = run(["check-attr", "-z", "--stdin", "filter", "diff"], `${batch.join("\0")}\0`).split("\0");
    for (let i = 0; i + 2 < checked.length; i += 3) {
      const [file, name, value] = [checked[i], checked[i + 1], checked[i + 2]];
      const safe = value === "unspecified" || value === "unset" || (name === "diff" && value === "set");
      if (!safe) return `a ${name} driver ('${value}') applies to ${file.slice(0, 80)} outside the worktree's .gitattributes; it is not run`;
    }
  }
  return undefined;
}

/** Ignored trees (node_modules, build output) scale with the repository, not the change: about 6 s per 90k files. */
const IGNORED_LISTING_TIMEOUT_MS = 180_000;
const SOURCE_FILE_MAX = 4 * 1024 * 1024;
const SOURCE_TOTAL_MAX = 64 * 1024 * 1024;
const ADDED_FILE_MAX = 16 * 1024 * 1024;
const SIGNIFICANT_LINE_MIN = 8;

/**
 * Opens a regular file under `root` for reading, narrowing (not closing: Node has no `openat`) the window between a check and the read: the directory
 * must resolve inside `root`, the file is opened without following a final link (and without blocking on a FIFO), and
 * the descriptor itself must be a regular file. "gone" when it does not exist; "cannot" for anything else (a link, a
 * special file, a parent swapped for a link (checked on the descriptor itself on Linux), any error). The caller reads from and closes `fd`.
 */
export function openRegular(root: string, relative: string, realpath: (p: string) => string = fs.realpathSync): { fd: number; size: number } | "gone" | "cannot" {
  let fd: number | undefined;
  try {
    const full = path.join(root, relative);
    const realRoot = realpath(root);
    const realDir = realpath(path.dirname(full));
    if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) return "cannot";
    fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) { fs.closeSync(fd); return "cannot"; }
    // A parent directory swapped for a link after the check above is followed by `open`: ask the kernel where the
    // descriptor really points. On Linux (the only v1 platform) a failed lookup fails closed; elsewhere the window stays narrowed.
    if (process.platform === "linux") {
      let resolved: string;
      try { resolved = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { fs.closeSync(fd); return "cannot"; }
      if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) { fs.closeSync(fd); return "cannot"; }
    }
    return { fd, size: st.size };
  } catch (err: any) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    return err?.code === "ENOENT" ? "gone" : "cannot";
  }
}

/**
 * The content of the protected files present in the workspace (tracked, untracked or ignored), for recognising a new
 * file that carries it. A new file is carried when it equals a protected file exactly (whatever its size) or shares a
 * significant line with one: a trimmed, non-comment line of at least 8 characters. Files inside `.nexus` take part by
 * exact content only (their lines are structural). When the sources cannot all be read within the limits, every new
 * file counts as carried: nothing is kept because it could not be compared.
 */
function protectedContent(sources: Array<{ root: string; file: string }>): { carriedBy(dir: string, relative: string): boolean } {
  const hashes = new Set<string>();
  const lines = new Set<string>();
  let complete = true;
  let total = 0;
  for (const { root, file } of sources) {
    const structural = file.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".nexus");
    // A name that is not valid UTF-8 was mangled by decoding: it cannot be found on disk, so it cannot be compared.
    if (file.includes("\uFFFD")) { complete = false; continue; }
    const opened = openRegular(root, file);
    // Gone from disk: nothing to copy from it (a deleted protected path is a protected change, handled by the caller).
    if (opened === "gone") continue;
    if (opened === "cannot") {
      // Nexus's own state is compared by exact content only and is not a credential source: a link there is left out.
      // Any other protected path that cannot be read as a regular file (a link whose target would be read through, a
      // special file, a directory in its place, an error) cannot be compared: nothing new is kept because of it.
      if (!structural) complete = false;
      continue;
    }
    let data: Buffer;
    try {
      const size = opened.size;
      // A large `.nexus` file (a flight log) is not a credential source: it is left out instead of failing every new file closed.
      if (structural && size > SOURCE_FILE_MAX) continue;
      if (!structural) total += size;
      if (size > SOURCE_FILE_MAX || total > SOURCE_TOTAL_MAX) { complete = false; continue; }
      data = fs.readFileSync(opened.fd);
    } catch { complete = false; continue; } finally { fs.closeSync(opened.fd); }
    hashes.add(createHash("sha256").update(data).digest("hex"));
    if (structural) continue;
    for (const line of significantLines(data)) lines.add(line);
  }
  return {
    carriedBy(dir: string, relative: string): boolean {
      if (!complete) return true;
      if (hashes.size === 0 && lines.size === 0) return false;
      // Anything that is not a regular file is not read, and not shown either: a link to a directory is followed by `git diff --no-index`.
      const opened = openRegular(dir, relative);
      if (typeof opened === "string") return true;
      let data: Buffer;
      try {
        if (opened.size > ADDED_FILE_MAX) return true;
        data = fs.readFileSync(opened.fd);
      } catch { return true; } finally { fs.closeSync(opened.fd); }
      if (hashes.has(createHash("sha256").update(data).digest("hex"))) return true;
      for (const line of significantLines(data)) if (lines.has(line)) return true;
      return false;
    },
  };
}

function significantLines(data: Buffer): string[] {
  return data.toString("latin1").split("\n").map((l) => l.trim())
    .filter((l) => l.length >= SIGNIFICANT_LINE_MIN && !l.startsWith("#") && !l.startsWith("//") && /[A-Za-z0-9]/.test(l));
}

/**
 * The attribute source for a diff: the worktree's .gitattributes files with filter and diff assignments removed, as a
 * tree in a private object directory (nothing is written to the repository). Undefined when there are none.
 */
export function attributesTree(root: string, scratch: string, files: string[], pin: string[]): { tree: string; objects: string } | undefined {
  const sources = files.filter((f) => path.posix.basename(f) === ".gitattributes").flatMap((f) => {
    try {
      const full = path.join(root, f);
      const st = fs.lstatSync(full);
      return st.isFile() && st.size <= MAX_ATTRIBUTES_BYTES ? [{ file: f, text: withoutDrivers(fs.readFileSync(full, "utf8")) }] : [];
    } catch { return []; }
  });
  if (!sources.length) return undefined;
  const objects = path.join(scratch, "attr-objects");
  fs.mkdirSync(objects);
  const env = { ...safeGitEnv(path.join(scratch, "attr-index")), GIT_OBJECT_DIRECTORY: objects };
  const run = (args: string[], input?: string) => execFileSync("git", [...pin, ...GIT_SAFE, ...args], { cwd: root, env, encoding: "utf8", stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: 30_000, ...(input === undefined ? {} : { input }) });
  const entries = sources.map(({ file, text }) => `100644 ${run(["hash-object", "-w", "--stdin"], text).trim()}\t${file}\0`);
  run(["update-index", "--add", "-z", "--index-info"], entries.join(""));
  return { tree: run(["write-tree"]).trim(), objects };
}

export interface CandidateDiff { base: string; diff: string; omitted: number; omittedNew: number; omittedNested: number }
/** A refusal because the repository state is outside the supported domain (as opposed to a git failure). */
export type CandidateDiffError = { error: string; unsupported?: string };

/**
 * The candidate diff against `base` (HEAD when absent), for every unit that is shown one: review units and the
 * security reviewer. No repository-configured command runs while it is built (see GIT_SAFE and safeGitEnv); a
 * filter or diff driver that would still apply makes it fail. It is built from the changed paths and never from parsing diff text: the changed paths come from
 * NUL-separated git output with rendering options pinned, the protected ones (the read_file policy, `.nexus`) are
 * removed, and the diff is then requested for the remaining paths only (literal pathspecs), so a protected file cannot
 * appear in it whatever the repository's diff settings. A rename or copy with either side protected drops both sides
 * (the body of a file renamed out of a protected path is still its content).
 *
 * Untracked files are compared through a scratch index (the base tree plus intent-to-add entries for every untracked
 * file, never the repository's own index), so git's rename detection pairs an unstaged move of a protected file with
 * its new name instead of showing that name as an unrelated new file. Rename and copy detection stop at git's
 * similarity threshold (and `--find-copies-harder` makes an untouched tracked protected file a copy source), so when
 * any protected path changed (moved, deleted, edited or added), every added file is omitted too and counted in
 * `omittedNew`: a protected file moved and rewritten, or one whose lines were copied out, may otherwise reach the diff
 * as an innocent new file. Independently of git's heuristics, an added file is omitted (and counted the same way) when
 * it equals a protected file present in the workspace, tracked, untracked or ignored, or shares a significant line
 * with one (see `protectedContent`); that covers `cp .env notes.txt` and a partial copy of any size.
 * Limits of that comparison, where credential redaction is the only guard: lines pasted from a protected file into a
 * file that already existed at the base (modified files are not line-compared); any re-formatting of a protected
 * file's lines (quoting, a changed separator, values only, re-encoding), because a line matches only exactly once
 * trimmed and is at least 8 characters; and a protected file whose lines are all shorter than that, which is caught
 * only by an exact whole-file match. The trade-off is over-omission: a new file sharing a common line (such as
 * NODE_ENV=development) with any protected file in the workspace, an ignored `.env*` included, is omitted and noted.
 * The pass listing ignored files takes up to IGNORED_LISTING_TIMEOUT_MS (about 6 s per 90k ignored files); a tree too
 * large for it fails closed with an error rather than being trusted.
 * Any git failure or an unmanageable path count returns an error: nothing is ever kept because it could not be
 * classified.
 */
export function candidateDiff(workspace: string, base: string | undefined, policyWorkspace?: string, trackedOnly = false): CandidateDiff | CandidateDiffError {
  const root = path.resolve(workspace);
  let scratch: string | undefined;
  let attrs: { tree: string; objects: string } | undefined;
  let pin: string[] = [];
  // `ownIndex` reads the repository's own index (never written: only listed); everything else uses the scratch index.
  const git = (args: string[], options: { okExit?: number[]; input?: string; maxBuffer?: number; ownIndex?: boolean; timeoutMs?: number } = {}): string => {
    try {
      return execFileSync("git", [...pin, ...GIT_SAFE, ...args], {
        cwd: root, env: safeGitEnv(options.ownIndex ? undefined : path.join(scratch!, "index"), attrs), encoding: "utf8", stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        timeout: options.timeoutMs ?? 30_000, maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER, ...(options.input === undefined ? {} : { input: options.input }),
      });
    } catch (err: any) {
      if (typeof err?.status === "number" && options.okExit?.includes(err.status) && typeof err.stdout === "string") return err.stdout;
      throw err;
    }
  };
  try {
    // Host-side git runs only where the checkout is trusted (the agent may have replaced `.git` or planted a repository),
    // and then against the verified git dir and work tree.
    pin = trustedGitArgs(root);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-candidate-index-"));
    // The policy is the operator's (their workspace), not whatever a unit's own worktree holds: an untracked
    // .nexus-security.json never reaches a worktree.
    const security = new SecurityManager(policyWorkspace ?? root);
    // A base read from persisted JSON is resolved as a commit before use: a value shaped like an option is refused.
    const support = snapshotSupport((args) => git(args, { ownIndex: true, maxBuffer: LISTING_MAX_BUFFER }), root, base);
    if ("unsupported" in support) return { error: `automatic inputs are not available for this repository state: ${support.unsupported}; give the unit explicit inputs instead`, unsupported: support.unsupported };
    const commit = git(["rev-parse", "--verify", "--end-of-options", `${base ?? "HEAD"}^{commit}`]).trim();
    git(["read-tree", "--end-of-options", commit]);
    const listing = (args: string[], ownIndex = false, timeoutMs?: number) => git(["ls-files", "-z", ...args], { maxBuffer: LISTING_MAX_BUFFER, ownIndex, timeoutMs }).split("\0").filter(Boolean);
    // New paths: untracked files git does not ignore, plus files tracked now but not at the base (a force-added file
    // can match .gitignore and still be part of the candidate).
    const atBase = new Set(listing([]));
    // A path tracked since the base but already removed from disk is a deletion against nothing: it has no content to
    // show, and git would reject it as a pathspec.
    const onDisk = (p: string) => { try { fs.lstatSync(path.join(root, p)); return true; } catch { return false; } };
    const ownIndex = new Set(listing([], true));
    // Untracked, non-ignored entries, listed once. A directory entry (trailing slash) is an untracked nested git
    // repository, which `git add` refuses: it is skipped and counted rather than failing every review.
    const others = trackedOnly ? [] : listing(["--others", "--exclude-standard"]);
    const omittedNested = others.filter((p) => p.endsWith("/")).length;
    const untracked = others.filter((p) => !p.endsWith("/"));
    attrs = attributesTree(root, scratch, [...new Set([...untracked, ...ownIndex])], pin);
    // A path tracked at the base but removed from the real index (`git rm --cached`) is part of the candidate as a
    // deletion even when the file stays on disk: force it out of the scratch index too (its entry can match neither HEAD nor the worktree), and never re-add it as new.
    const removed = [...atBase].filter((p) => !ownIndex.has(p));
    if (removed.length) {
      git(["--literal-pathspecs", "rm", "--cached", "--force", "--quiet", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: `${removed.join("\0")}\0` });
    }
    const removedSet = new Set(removed);
    const added = new Set([
      ...untracked.filter((p) => !removedSet.has(p)),
      ...[...ownIndex].filter((p) => !atBase.has(p) && onDisk(p)),
    ]);
    if (added.size) {
      git(["--literal-pathspecs", "add", "--force", "--intent-to-add", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: `${[...added].join("\0")}\0` });
    }
    // Comparing worktree content runs a path's clean filter, so before any diff every path is checked for a filter or
    // diff driver the stripped attribute source did not neutralise ($GIT_DIR/info/attributes, or a worktree
    // .gitattributes where git does not support GIT_ATTR_SOURCE); one that applies is refused, never run. The check is batched so the
    // repository's size never turns into a failure.
    const refusal = driverRefusal((args, input) => git(args, { input }), listing([]));
    if (refusal) return { error: refusal };
    // name-status with rename detection (no limit on the exhaustive pass), only to learn which paths belong together.
    const tokens = git(["diff", "--name-status", "-z", "-M", "-C", "--find-copies-harder", "-l0", "--relative", "--no-ext-diff", "--no-textconv", "--end-of-options", commit, "--"], { maxBuffer: LISTING_MAX_BUFFER }).split("\0");
    const groups: Array<{ status: string; paths: string[] }> = [];
    for (let i = 0; i < tokens.length; ) {
      const status = tokens[i++];
      if (!status) continue;
      const count = status[0] === "R" || status[0] === "C" ? 2 : 1;
      const paths = tokens.slice(i, i + count);
      i += count;
      if (paths.length !== count || paths.some((p) => !p)) return { error: "git reported a changed path that could not be read" };
      groups.push({ status, paths });
    }
    if (groups.length > MAX_DIFF_PATHS) return { error: `the change touches more than ${MAX_DIFF_PATHS} paths; scope it with explicit inputs` };
    const isProtected = (group: { paths: string[] }) => group.paths.some((p) => inputPathProtection(security, p) !== undefined);
    const protectedChanged = groups.some(isProtected);
    // Git's copy detection stops at its similarity threshold and never sees an ignored protected file, so an added file
    // is also compared with the content of every protected file present in the workspace.
    const sources = protectedMatcher((args, timeoutMs) => git(args, { maxBuffer: LISTING_MAX_BUFFER, timeoutMs }), root, policyWorkspace, security, [...atBase, ...ownIndex, ...untracked]);
    let omitted = 0;
    let omittedNew = 0;
    const allowed: string[] = [];
    for (const group of groups) {
      if (isProtected(group)) omitted++;
      // A copy or rename is a new file too: its destination is compared with the protected content like an added file.
      else if ("ACR".includes(group.status[0]) && ((group.status[0] === "A" && protectedChanged) || sources.carriedBy(root, group.paths[group.paths.length - 1]))) omittedNew++;
      else allowed.push(...group.paths);
    }
    const diff = allowed.length ? git(["diff", ...DIFF_FLAGS, "--end-of-options", commit, "--", ...allowed.map((p) => `:(literal)${p}`)]) : "";
    return { base: commit, diff, omitted, omittedNew, omittedNested };
  } catch (err: any) {
    if (err instanceof UntrustedCheckoutError) return { error: `automatic inputs are not available: ${err.message}` };
    if (err?.code === "ENOBUFS" || /ENOBUFS/.test(String(err?.message))) {
      return { error: `the candidate diff is too large to show (over ${GIT_MAX_BUFFER / (1024 * 1024)} MiB); scope it with explicit inputs` };
    }
    return { error: `git could not produce the diff (${String(err?.message ?? err).split("\n")[0].slice(0, 120)})` };
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The comparison of new files with the protected files present in the workspace: tracked, untracked and ignored (listed
 * through `git`, a pinned call in the workspace), plus the operator's own when the unit runs in another worktree. A
 * failure (timeout, buffer) propagates: the comparison is never silently skipped.
 */
function protectedMatcher(git: (args: string[], timeoutMs?: number) => string, root: string, policyWorkspace: string | undefined, security: SecurityManager, known: Iterable<string>): ReturnType<typeof protectedContent> {
  const ignored = git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard"], IGNORED_LISTING_TIMEOUT_MS).split("\0").filter((p) => p && !p.endsWith("/"));
  const protectedSources = [...new Set([...known, ...ignored])]
    .filter((p) => inputPathProtection(security, p) !== undefined).map((file) => ({ root, file }));
  // A unit's worktree lacks the operator's untracked and ignored secrets (.env), so those are compared too.
  if (path.resolve(policyWorkspace ?? root) !== root) {
    const operator = path.resolve(policyWorkspace!);
    // The operator's own checkout is not agent-writable: it is pinned like any checkout, but a repository nested in it (an untracked clone) is normal there.
    const operatorCheckout = verifyCheckout(operator);
    if (operatorCheckout.reason) throw new UntrustedCheckoutError(operator, operatorCheckout.reason, []);
    const operatorPin = operatorCheckout.gitDir ? ["--git-dir", operatorCheckout.gitDir, "--work-tree", operatorCheckout.workTree!] : [];
    for (const extra of [[], ["--ignored"]]) {
      const listed = execFileSync("git", [...operatorPin, ...GIT_SAFE, "ls-files", "-z", "--cached", "--others", ...extra, "--exclude-standard"], {
        cwd: operator, env: safeGitEnv(undefined), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: IGNORED_LISTING_TIMEOUT_MS, maxBuffer: LISTING_MAX_BUFFER,
      }).split("\0").filter((p) => p && !p.endsWith("/") && inputPathProtection(security, p) !== undefined);
      for (const file of listed) protectedSources.push({ root: operator, file });
    }
  }
  return protectedContent(protectedSources);
}

/**
 * Submodule pointer changes (gitlinks) from `git diff-index --cached --raw -z` output, as the "Subproject commit" hunks
 * git itself prints. They come from the real index, so no submodule directory (agent-writable) is ever opened by git;
 * a submodule's working-tree dirtiness is not part of the candidate. A path the policy protects is left out.
 */
export function gitlinkHunks(raw: string, allowed: (file: string) => boolean): { text: string; omitted: number } {
  const fields = raw.split("\0");
  let text = "";
  let omitted = 0;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(fields[i]);
    if (!meta) continue;
    const [, oldMode, newMode, oldSha, newSha, status] = meta;
    if (oldMode !== "160000" && newMode !== "160000") continue;
    // A file replaced by a submodule: the diff against the private index already prints that hunk (as the deletion plus the new gitlink).
    if (status === "T" && oldMode !== "160000") continue;
    const file = fields[i + 1];
    if (!allowed(file)) { omitted++; continue; }
    const before = oldMode === "160000";
    const after = newMode === "160000";
    text += `diff --git a/${file} b/${file}\n`;
    if (!before) text += `new file mode 160000\nindex 0000000..${newSha.slice(0, 7)}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+Subproject commit ${newSha}\n`;
    else if (!after) text += `deleted file mode 160000\nindex ${oldSha.slice(0, 7)}..0000000\n--- a/${file}\n+++ /dev/null\n@@ -1 +0,0 @@\n-Subproject commit ${oldSha}\n`;
    else text += `index ${oldSha.slice(0, 7)}..${newSha.slice(0, 7)} 160000\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-Subproject commit ${oldSha}\n+Subproject commit ${newSha}\n`;
  }
  return { text, omitted };
}

/**
 * A plain candidate diff for review units when the repository state is outside the supported domain: `git diff <commit>`
 * through a private index that holds the base tree minus the real index's staged removals (so no index flag can hide a
 * file), `--no-renames`, plus the untracked files. The guards that do not depend on the domain still apply: the checkout
 * is verified and pinned, no driver runs, every path source (base tree, index, untracked) must be valid UTF-8 or it
 * returns an error, protected paths are left out, and a new file is omitted when it carries protected content or when
 * a protected source cannot be compared. It can be wrong where the predicate refuses (a sparse checkout shows its absent
 * files as deleted, an LFS pointer differs from its content), which is why the reviewer is told it is a plain diff.
 */
export function plainCandidateDiff(workspace: string, base: string | undefined, policyWorkspace?: string): CandidateDiff | { error: string } {
  const root = path.resolve(workspace);
  let scratch: string | undefined;
  try {
    const pin = trustedGitArgs(root);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-plain-index-"));
    const env = safeGitEnv(path.join(scratch, "index"));
    const ownEnv = safeGitEnv(undefined);
    const git = (args: string[], options: { okExit?: number[]; timeoutMs?: number; maxBuffer?: number; ownIndex?: boolean; input?: string } = {}): string => {
      try {
        return execFileSync("git", [...pin, ...GIT_SAFE, ...args], { cwd: root, env: options.ownIndex ? ownEnv : env, encoding: "utf8", stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: options.timeoutMs ?? 30_000, maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER, ...(options.input === undefined ? {} : { input: options.input }) });
      } catch (err: any) {
        if (typeof err?.status === "number" && options.okExit?.includes(err.status) && typeof err.stdout === "string") return err.stdout;
        throw err;
      }
    };
    const security = new SecurityManager(policyWorkspace ?? root);
    const commit = git(["rev-parse", "--verify", "--end-of-options", `${base ?? "HEAD"}^{commit}`]).trim();
    // The base tree in a private index: no flag of the real index (skip-worktree, assume-unchanged) can hide a file.
    git(["read-tree", "--end-of-options", commit]);
    // A path the real index no longer holds (`git rm --cached`, the file may stay on disk, ignored) is a deletion of the
    // candidate: take it out of the private index too, so the comparison with the base tree still reports it.
    const stagedRaw = git(["diff-index", "--cached", "--raw", "-z", "--relative", "--no-renames", commit], { ownIndex: true, maxBuffer: LISTING_MAX_BUFFER });
    const staged = stagedRaw.split("\0");
    const stagedRemovals: string[] = [];
    for (let i = 0; i + 1 < staged.length; i += 2) {
      const meta = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(staged[i]);
      // A deletion, or a submodule replaced by a file (then the file is shown as new content, not hidden behind the gitlink).
      if (meta && (meta[3] === "D" || (meta[3] === "T" && meta[1] === "160000"))) stagedRemovals.push(staged[i + 1]);
    }
    if (stagedRemovals.length) git(["update-index", "--force-remove", "-z", "--stdin"], { input: `${stagedRemovals.join("\0")}\0` });
    const mangled = undecodablePath((args) => git(args, { ownIndex: true, maxBuffer: LISTING_MAX_BUFFER }), commit);
    if (mangled !== undefined) return { error: `a path (${JSON.stringify(mangled.slice(0, 60))}) is not valid UTF-8 text and cannot be shown; rename it` };
    // No content is compared (no clean filter can run) before every path is known to have no driver.
    const driverCheck = (files: string[]) => driverRefusal((args, input) => execFileSync("git", [...pin, ...GIT_SAFE, ...args], { cwd: root, env, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], timeout: 30_000, maxBuffer: GIT_MAX_BUFFER }), files);
    const others = git(["ls-files", "-z", "--others", "--exclude-standard"], { maxBuffer: LISTING_MAX_BUFFER }).split("\0").filter(Boolean);
    const listed = [...git(["ls-files", "-z", "--cached"], { maxBuffer: LISTING_MAX_BUFFER }).split("\0"), ...others].filter((p) => p && !p.endsWith("/"));
    const early = driverCheck(listed);
    if (early) return { error: early };
    const tracked = git(["diff", "--name-only", "-z", ...DIFF_RENDER, "--ignore-submodules=all", "--relative", "--no-renames", "--end-of-options", commit, "--"], { maxBuffer: LISTING_MAX_BUFFER }).split("\0").filter(Boolean);
    const omittedNested = others.filter((p) => p.endsWith("/")).length;
    const untracked = others.filter((p) => !p.endsWith("/"));
    if (tracked.length + untracked.length > MAX_DIFF_PATHS) return { error: `the change touches more than ${MAX_DIFF_PATHS} paths; scope it with explicit inputs` };
    const allowedTracked = tracked.filter((p) => inputPathProtection(security, p) === undefined);
    const sources = protectedMatcher((args, timeoutMs) => git(args, { maxBuffer: LISTING_MAX_BUFFER, timeoutMs }), root, policyWorkspace, security, [...listed, ...tracked, ...untracked]);
    let omitted = tracked.length - allowedTracked.length;
    let omittedNew = 0;
    const allowedNew: string[] = [];
    // As in the main builder: once any protected path changed (a protected file moved leaves no source on disk), no new file is shown.
    const protectedChanged = allowedTracked.length !== tracked.length;
    for (const file of untracked) {
      if (inputPathProtection(security, file) !== undefined) omitted++;
      else if (protectedChanged || sources.carriedBy(root, file)) omittedNew++;
      else allowedNew.push(file);
    }
    let diff = allowedTracked.length ? git(["diff", ...DIFF_RENDER, "--no-renames", "--ignore-submodules=all", "--relative", "--end-of-options", commit, "--", ...allowedTracked.map((p) => `:(literal)${p}`)]) : "";
    for (const file of allowedNew) diff += git(["diff", ...DIFF_RENDER, "--no-index", "--", "/dev/null", file], { okExit: [1] });
    // `--ignore-submodules=all` above keeps git out of the submodules' directories; their pointer changes come from the real index.
    const pointers = gitlinkHunks(stagedRaw, (f) => inputPathProtection(security, f) === undefined);
    diff += pointers.text;
    omitted += pointers.omitted;
    return { base: commit, diff, omitted, omittedNew, omittedNested };
  } catch (err: any) {
    if (err instanceof UntrustedCheckoutError) return { error: `automatic inputs are not available: ${err.message}` };
    if (err?.code === "ENOBUFS" || /ENOBUFS/.test(String(err?.message))) return { error: `the candidate diff is too large to show (over ${GIT_MAX_BUFFER / (1024 * 1024)} MiB)` };
    return { error: `git could not produce the diff (${String(err?.message ?? err).split("\n")[0].slice(0, 120)})` };
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Credential-redacted and bounded to the input limit, with a marker when cut. */
export function boundedRedactedInput(text: string): string {
  const redacted = redactForPersistence(text);
  return redacted.length > MAX_SPECIALIST_INPUT_CHARS ? `${redacted.slice(0, MAX_SPECIALIST_INPUT_CHARS - 16)}\n[truncated]` : redacted;
}

/** Derive the same bounded failure evidence during batch admission and direct execution. */
export function debuggerInputs(supplied: Record<string, string>, ctx: InputContext, configuredVerifier?: string) {
  const collected: Record<string, string> = {};
  const why: Record<string, string> = {};
  const failed = ctx.dependencies.filter((d) => d.verification && d.verification.status !== "PASSED");
  if (supplied.failure_log === undefined) {
    if (failed.length) {
      collected.failure_log = boundedRedactedInput(failed.map((d) => `${d.title}: verifier \`${d.verification!.command}\` status ${d.verification!.status}${d.verification!.hasExecutedTests ? "" : " (no tests executed)"}\n${d.summary}`).join("\n\n"));
    } else why.failure_log = "no dependency in this operation ran a verifier that did not pass";
  }
  // The source label describes the collected command only, so neither is derived when the caller supplied the
  // command. Only the operator-configured verifier is a command the operation declared; a dependency's recorded
  // command may have been chosen by a model, so it is passed on labelled as untrusted.
  if (supplied.reproduction_command === undefined) {
    const command = configuredVerifier ?? failed[0]?.verification?.command;
    if (command) {
      collected.reproduction_command = boundedRedactedInput(command);
      collected.reproduction_command_source = configuredVerifier
        ? "operator-configured verifier"
        : "untrusted: recorded by an earlier unit's run, not declared by the operator; confirm it is safe before running it";
    } else why.reproduction_command = "no verifier command is recorded for this operation";
  }
  return { inputs: { ...collected, ...supplied }, why };
}

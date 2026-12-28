/*
 * Reference coding (XERJ, read-only inspiration; nothing copied):
 * - Terms: "instruction discovery AGENTS.md", "nested hints walk parent directories git root", prefixes opencode, goose.
 * - opencode packages/core/src/config/plugin/instruction.ts:55 builds <dir>/AGENTS.md per directory; its docs load the
 *   global file, then every ancestor file, nearest last. Adopted: one AGENTS.md per directory, outer-to-inner order.
 * - goose crates/goose/src/hints/load_hints.rs:198 (get_local_directories) walks cwd up to the git root, then reverses
 *   it for outer-first order. Adopted: outer-first order. Rejected: the walk-up to a Git root (we stop at the trust
 *   root) and best-effort read errors (we fail closed with a diagnostic code).
 * - Local only: the injected read-only fs adapter, lstat identity recheck, byte-order sort and fixed limits come from
 *   docs/RULES_SYSTEM_V1_4_2.md section 2.
 */
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as path from "node:path";

export type RuleTier = "global" | "project" | "subpath" | "local";

export interface RuleFileStat {
  dev: number | bigint;
  ino: number | bigint;
  size: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Read-only filesystem adapter. `readFile` must open without following symlinks and return the opened file's stat. */
export interface RuleFs {
  lstat(p: string): RuleFileStat;
  readdir(p: string): string[];
  readFile(p: string, maxBytes: number): { bytes: Uint8Array; stat: RuleFileStat };
  /** Canonical path; when provided, every read must stay under the canonical root or home. */
  realpath?(p: string): string;
}

export interface RuleSource {
  readonly id: string;
  readonly tier: RuleTier;
  readonly priority: number;
  readonly relPath: string;
  readonly scopeRoot: string;
  /** Targets this source applies to; empty for sources that apply to every target. */
  readonly targets: readonly string[];
  readonly bytes: number;
  readonly digest: string;
  readonly text: string;
  readonly diagnostics: readonly string[];
}

export interface RuleSkip {
  readonly relPath: string;
  readonly code: string;
  /** Present when the skip corresponds to a specific discovered source that failed before inclusion. */
  readonly id?: string;
  readonly tier?: RuleTier;
  readonly scopeRoot?: string;
  readonly priority?: number;
}

export interface RuleDiscovery {
  readonly sources: readonly RuleSource[];
  readonly skipped: readonly RuleSkip[];
  readonly warnings: readonly string[];
  readonly complete: boolean;
}

export interface DiscoverInput {
  workspaceRoot: string;
  homeDir: string;
  targets: readonly string[];
  instructionFiles?: readonly string[];
  fs?: RuleFs;
  isIgnoredLocal?: (relPath: string) => boolean | undefined;
  allowLocalOutsideGit?: boolean;
  /** When false, only operator-global sources are read; project files stay untouched until trusted. */
  trusted?: boolean;
}

export const RULE_LIMITS = Object.freeze({
  modulesPerTier: 256,
  ancestorLevels: 64,
  sourceBytes: 64 * 1024,
  totalBytes: 4 * 1024 * 1024,
});

export const LEGACY_INSTRUCTION_FILES: readonly string[] = ["AGENTS.md", "CLAUDE.md", "CODEX.md", ".nexusrules"];
const TIER_BASE: Record<RuleTier, number> = { global: 1000, project: 2000, subpath: 3000, local: 4000 };
const LOCAL_FILE = "AGENTS.local.md";

const DENY_EXACT = new Set([".ssh", ".aws", ".gnupg", ".git", ".kube", ".docker", ".netrc", ".npmrc", ".pypirc", ".git-credentials", "nexus-claims", "auth.json"]);
// Names are matched lower-cased. `token` counts only as a whole word (`my-token.md`, `tokens/`), so `tokenizer.md` still imports.
const DENY_NAME: readonly RegExp[] = [/^\.env(\..+)?$/, /\.env$/, /\.(pem|key|p12|pfx|jks)$/, /^id_(rsa|dsa|ecdsa|ed25519)/, /credentials/, /secret/, /(^|[-_.])tokens?([-_.]|$)/, /keychain/];

/** Credential, operation-state and key material; matched per path component, case-insensitively. */
export function isDeniedRulePath(rel: string): boolean {
  const parts = rel.toLowerCase().split("/");
  const named = parts.some((p) => DENY_EXACT.has(p) || DENY_NAME.some((re) => re.test(p)));
  return named || parts.some((p, i) => p === ".nexus" && parts[i + 1] === "state");
}

export const nodeRuleFs: RuleFs = {
  lstat: (p) => nodeFs.lstatSync(p),
  readdir: (p) => nodeFs.readdirSync(p),
  realpath: (p) => nodeFs.realpathSync(p),
  readFile(p, maxBytes) {
    const fd = nodeFs.openSync(p, nodeFs.constants.O_RDONLY | nodeFs.constants.O_NOFOLLOW | nodeFs.constants.O_NONBLOCK);
    try {
      const stat = nodeFs.fstatSync(fd);
      if (!stat.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTREG" });
      const buf = Buffer.alloc(maxBytes + 1);
      let n = 0;
      for (let r = 1; r > 0 && n < buf.length; n += r) r = nodeFs.readSync(fd, buf, n, buf.length - n, null);
      return { bytes: buf.subarray(0, n), stat };
    } finally {
      nodeFs.closeSync(fd);
    }
  },
};

interface Draft extends Omit<RuleSource, "targets" | "diagnostics"> {}
type Outcome = "included" | "empty" | "absent" | "failed";
interface Spec { tier: RuleTier; rel: string; abs: string; scopeRoot: string; priority: number }

interface Ctx {
  readonly fs: RuleFs;
  readonly root: string;
  readonly home: string;
  readonly input: DiscoverInput;
  readonly names: readonly string[];
  readonly firstOnly: boolean;
  readonly drafts: Draft[];
  readonly skipped: RuleSkip[];
  readonly warnings: string[];
  readonly ordinals: Record<RuleTier, number>;
  complete: boolean;
  bytesRead: number;
  budgetReported: boolean;
}

const byteCompare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const isAbsent = (e: unknown): boolean => errCode(e) === "ENOENT" || errCode(e) === "ENOTDIR";

interface SkipSource { readonly tier: RuleTier; readonly scopeRoot: string; readonly priority: number; readonly rel?: string }

function note(ctx: Ctx, relPath: string, code: string, fatal = true, source?: SkipSource): void {
  ctx.skipped.push(source
    ? { relPath, code, id: `${source.tier}:${source.rel ?? relPath}`, tier: source.tier, scopeRoot: source.scopeRoot, priority: source.priority }
    : { relPath, code });
  if (fatal) ctx.complete = false;
}

export function validInstructionFiles(list: readonly string[]): boolean {
  const fold = (n: string): string => n.normalize("NFC").toLowerCase();
  if (list.length < 1 || list.length > 8 || list[0] !== "AGENTS.md" || new Set(list.map(fold)).size !== list.length) return false;
  return list.every((n) => {
    const len = Buffer.byteLength(n);
    if (len < 1 || len > 128 || fold(n) === fold(LOCAL_FILE) || n === "." || n === "..") return false;
    if (isDeniedRulePath(n)) return false;
    return !/[\\/*?[\]{}!\0]/.test(n) && !n.includes("..");
  });
}

/** Workspace-relative POSIX path, or null when it is absolute, escapes the root, or is malformed. */
function normalizeTarget(raw: string): string | null {
  if (!raw || raw.includes("\0") || raw.includes("\\") || path.posix.isAbsolute(raw)) return null;
  const norm = path.posix.normalize(raw);
  if (norm === ".." || norm.startsWith("../")) return null;
  return norm === "." ? null : norm;
}

function classify(ctx: Ctx, s: Spec, e: unknown): Outcome {
  if (isAbsent(e)) return "absent";
  note(ctx, s.rel, "RULE_UNREADABLE", true, s);
  return "failed";
}

function readChecked(ctx: Ctx, s: Spec, before: RuleFileStat): Outcome | Uint8Array {
  let got: { bytes: Uint8Array; stat: RuleFileStat };
  try {
    got = ctx.fs.readFile(s.abs, RULE_LIMITS.sourceBytes);
  } catch (e) {
    const code = errCode(e);
    note(ctx, s.rel, code === "ELOOP" ? "RULE_SYMLINK_REJECTED" : code === "ENOTREG" ? "RULE_NOT_REGULAR" : "RULE_UNREADABLE", true, s);
    return "failed";
  }
  const same = got.stat.dev === before.dev && got.stat.ino === before.ino && got.stat.size === before.size;
  if (!same || got.bytes.length !== before.size) {
    note(ctx, s.rel, "RULE_IDENTITY_CHANGED", true, s);
    return "failed";
  }
  ctx.bytesRead += got.bytes.length;
  return got.bytes;
}

function precheck(ctx: Ctx, s: Spec): RuleFileStat | Outcome {
  let st: RuleFileStat;
  try {
    st = ctx.fs.lstat(s.abs);
  } catch (e) {
    return classify(ctx, s, e);
  }
  const reject = (code: string): Outcome => (note(ctx, s.rel, code, true, s), "failed");
  if (st.isSymbolicLink()) return reject("RULE_SYMLINK_REJECTED");
  if (!st.isFile()) return reject("RULE_NOT_REGULAR");
  if (st.size > RULE_LIMITS.sourceBytes) return reject("RULE_SOURCE_OVERSIZE");
  if (ctx.bytesRead + st.size > RULE_LIMITS.totalBytes) {
    if (!ctx.budgetReported) note(ctx, s.rel, "RULES_TOTAL_BYTES_EXCEEDED", true, s);
    ctx.budgetReported = true;
    return "failed";
  }
  return st;
}

type Containment = "ok" | "escape" | "unreadable";

/**
 * Whether the file's real parent directory is the canonical base or beneath it. Without a `realpath` the resolver cannot
 * prove containment, so it refuses rather than trusting the per-component lstat checks, which a swap can race.
 */
function containment(ctx: Ctx, s: Spec): Containment {
  const realpath = ctx.fs.realpath;
  if (!realpath) return "escape";
  try {
    const base = realpath.call(ctx.fs, s.tier === "global" ? ctx.home : ctx.root);
    const dir = realpath.call(ctx.fs, path.dirname(s.abs));
    return dir === base || dir.startsWith(base.endsWith("/") ? base : `${base}/`) ? "ok" : "escape";
  } catch {
    return "unreadable";
  }
}

function refuse(ctx: Ctx, s: Spec, why: Containment): Outcome {
  note(ctx, s.rel, why === "escape" ? "RULE_PATH_ESCAPE" : "RULE_UNREADABLE", true, s);
  return "failed";
}

function loadFile(ctx: Ctx, s: Spec): Outcome {
  const st = precheck(ctx, s);
  if (typeof st === "string") return st;
  const before = containment(ctx, s);
  if (before !== "ok") return refuse(ctx, s, before);
  const bytes = readChecked(ctx, s, st);
  if (typeof bytes === "string") return bytes;
  // A parent swapped for a link between the check and the open is caught here, and the bytes are discarded.
  const after = containment(ctx, s);
  if (after !== "ok") {
    ctx.bytesRead -= bytes.length;
    return refuse(ctx, s, after);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    note(ctx, s.rel, "RULE_INVALID_UTF8", true, s);
    return "failed";
  }
  if (!text.trim()) {
    note(ctx, s.rel, "RULE_SOURCE_EMPTY", false);
    return "empty";
  }
  ctx.drafts.push({
    id: `${s.tier}:${s.rel}`, tier: s.tier, priority: s.priority, relPath: s.rel, scopeRoot: s.scopeRoot,
    bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex"), text,
  });
  return "included";
}

function spec(ctx: Ctx, tier: RuleTier, rel: string, scopeRoot: string, depth = 0): Spec {
  const home = tier === "global";
  const priority = TIER_BASE[tier] + (tier === "subpath" ? depth : ctx.ordinals[tier]++);
  return { tier, rel, scopeRoot, priority, abs: path.join(home ? ctx.home : ctx.root, rel) };
}

const join = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

function loadPrimary(ctx: Ctx, tier: RuleTier, dir: string, names: readonly string[], firstOnly: boolean): void {
  const scopeRoot = tier === "global" ? "~" : dir || ".";
  const depth = dir ? dir.split("/").length : 0;
  for (const name of names) {
    const out = loadFile(ctx, spec(ctx, tier, join(dir, name), scopeRoot, depth));
    if (firstOnly && (out === "included" || out === "failed")) return;
  }
}

function checkDir(ctx: Ctx, tier: RuleTier, rel: string): boolean {
  const abs = path.join(tier === "global" ? ctx.home : ctx.root, rel);
  try {
    const st = ctx.fs.lstat(abs);
    if (st.isSymbolicLink()) return (note(ctx, rel, "RULE_SYMLINK_REJECTED"), false);
    if (!st.isDirectory()) return (note(ctx, rel, "RULE_NOT_DIRECTORY"), false);
    return true;
  } catch (e) {
    if (!isAbsent(e)) note(ctx, rel, "RULE_UNREADABLE");
    return false;
  }
}

function listModules(ctx: Ctx, tier: RuleTier, dirRel: string): string[] | null {
  try {
    const abs = path.join(tier === "global" ? ctx.home : ctx.root, dirRel);
    const names = ctx.fs.readdir(abs).filter((n) => n.length > 3 && n.endsWith(".md"));
    if (names.length > RULE_LIMITS.modulesPerTier) return (note(ctx, dirRel, "RULES_MODULE_LIMIT"), null);
    return names.sort(byteCompare);
  } catch (e) {
    if (!isAbsent(e)) note(ctx, dirRel, "RULE_UNREADABLE");
    return null;
  }
}

function loadModules(ctx: Ctx, tier: RuleTier): void {
  if (!checkDir(ctx, tier, ".nexus") || !checkDir(ctx, tier, ".nexus/rules")) return;
  const names = listModules(ctx, tier, ".nexus/rules");
  const scopeRoot = tier === "global" ? "~" : ".";
  for (const n of names ?? []) loadFile(ctx, spec(ctx, tier, `.nexus/rules/${n}`, scopeRoot));
}

function loadLocal(ctx: Ctx): void {
  try {
    ctx.fs.lstat(path.join(ctx.root, LOCAL_FILE));
  } catch (e) {
    if (isAbsent(e)) return;
  }
  let ignored: boolean | undefined;
  try {
    ignored = ctx.input.isIgnoredLocal?.(LOCAL_FILE);
  } catch {
    note(ctx, LOCAL_FILE, "RULE_LOCAL_CHECK_FAILED");
    return;
  }
  const optIn = ignored === undefined && ctx.input.allowLocalOutsideGit === true;
  if (ignored === true || optIn) {
    loadFile(ctx, spec(ctx, "local", LOCAL_FILE, "."));
    return;
  }
  note(ctx, LOCAL_FILE, ignored === undefined ? "RULE_LOCAL_OUTSIDE_GIT" : "RULE_LOCAL_NOT_IGNORED", false);
  ctx.warnings.push(
    ignored === undefined
      ? `${LOCAL_FILE} skipped: not inside a Git repository and no operator opt-in`
      : `${LOCAL_FILE} skipped: tracked or not ignored by Git`,
  );
}

/** Loads the subpath sources for the validated targets; returns the targets that were accepted. */
function loadSubpaths(ctx: Ctx, targets: readonly string[]): string[] {
  const valid = new Set<string>();
  const walked = new Map<string, boolean>();
  for (const raw of targets) {
    const t = normalizeTarget(raw);
    if (t === null) {
      note(ctx, path.posix.isAbsolute(raw) ? "<absolute>" : raw, "RULE_TARGET_OUTSIDE_ROOT");
      continue;
    }
    valid.add(t);
    walkTarget(ctx, t, walked);
  }
  return [...valid].sort(byteCompare);
}

function walkTarget(ctx: Ctx, target: string, walked: Map<string, boolean>): void {
  const dirPath = target.endsWith("/") ? target.slice(0, -1) : path.posix.dirname(target);
  const parts = dirPath === "." ? [] : dirPath.split("/");
  if (parts.length > RULE_LIMITS.ancestorLevels) return note(ctx, target, "RULES_DEPTH_LIMIT");
  let dir = "";
  for (const part of parts) {
    dir = join(dir, part);
    if (!walkDir(ctx, dir, walked)) return;
  }
}

function walkDir(ctx: Ctx, dir: string, walked: Map<string, boolean>): boolean {
  const known = walked.get(dir);
  if (known !== undefined) return known;
  const ok = checkDir(ctx, "subpath", dir);
  walked.set(dir, ok);
  if (ok) loadPrimary(ctx, "subpath", dir, ctx.input.instructionFiles ?? ["AGENTS.md"], ctx.input.instructionFiles !== undefined);
  return ok;
}

const within = (target: string, scopeRoot: string): boolean =>
  scopeRoot === "." || scopeRoot === "~" || target.startsWith(`${scopeRoot}/`);

function finalize(ctx: Ctx, targets: readonly string[]): RuleDiscovery {
  const ordered = [...ctx.drafts].sort((a, b) => a.priority - b.priority || byteCompare(a.id, b.id));
  const sources = ordered.map((d) =>
    Object.freeze({
      ...d,
      targets: Object.freeze(d.tier === "subpath" ? targets.filter((t) => within(t, d.scopeRoot)) : []),
      diagnostics: Object.freeze([] as string[]),
    }),
  );
  return Object.freeze({
    sources: Object.freeze(sources),
    skipped: Object.freeze(ctx.skipped.map((s) => Object.freeze(s))),
    warnings: Object.freeze([...ctx.warnings]),
    complete: ctx.complete,
  });
}

function makeCtx(input: DiscoverInput, complete: boolean): Ctx {
  const list = input.instructionFiles;
  return {
    fs: input.fs ?? nodeRuleFs, root: input.workspaceRoot, home: input.homeDir, input,
    names: list ?? LEGACY_INSTRUCTION_FILES, firstOnly: list !== undefined,
    drafts: [], skipped: [], warnings: [], ordinals: { global: 0, project: 0, subpath: 0, local: 0 },
    complete, bytesRead: 0, budgetReported: false,
  };
}

/** Pure, read-only discovery of rule sources for one workspace root. Never walks above `workspaceRoot`. */
export function discoverRuleSources(input: DiscoverInput): RuleDiscovery {
  const ctx = makeCtx(input, true);
  if (input.instructionFiles !== undefined && !validInstructionFiles(input.instructionFiles)) {
    note(ctx, "instruction_files", "RULES_CONFIG_INVALID");
    return finalize(ctx, []);
  }
  if (!path.isAbsolute(input.workspaceRoot) || !path.isAbsolute(input.homeDir)) {
    note(ctx, "roots", "RULES_CONFIG_INVALID");
    return finalize(ctx, []);
  }
  if (checkDir(ctx, "global", ".nexus")) {
    loadPrimary(ctx, "global", ".nexus", ["AGENTS.md"], false);
    loadModules(ctx, "global");
  }
  if (input.trusted === false) return finalize(ctx, []);
  loadPrimary(ctx, "project", "", ctx.names, ctx.firstOnly);
  loadModules(ctx, "project");
  const targets = loadSubpaths(ctx, input.targets);
  loadLocal(ctx);
  return finalize(ctx, targets);
}

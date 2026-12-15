/*
 * Reference coding (XERJ, read-only inspiration; nothing copied):
 * - Terms: "load_hints import_files visited", "read_referenced_files", "instruction file reference resolve", prefixes goose, opencode.
 * - goose crates/goose/src/hints/import_files.rs:533 read_referenced_files(file, import_boundary, visited, depth, ...)
 *   threads a visited set, a depth counter and an import boundary through a recursive expansion; also validates canonical
 *   parents and sanitizes reference paths. Adopted: boundary + visited + depth as explicit state, canonical-parent check.
 *   Rejected: gitignore filtering and best-effort silent skips (we report a code per refusal).
 * - opencode: no @import expansion found in the instruction loader (it concatenates per-directory AGENTS.md), nothing adopted.
 * - Local: cli/src/project_rules.ts keeps the @path token, depth 5, fence and inline-code behaviour; discovery.ts supplies
 *   the RuleFs adapter, size limit and fail-closed realpath containment. Stack vs seen sets split cycles from diamonds.
 */
import { createHash } from "node:crypto";
import * as path from "node:path";
import { MAX_IMPORT_DEPTH } from "../project_rules.js";
import { RULE_LIMITS, type RuleFileStat, type RuleFs, type RuleTier } from "./discovery.js";

export interface ImportBudget { maxFiles: number; maxTotalBytes: number }
export interface ExpandInput {
  text: string;
  sourceRel: string;
  tier: RuleTier;
  authorizedRoot: string;
  globalRulesDir: string;
  fs: RuleFs;
  maxDepth?: number;
  budget?: Partial<ImportBudget>;
  required?: boolean;
}
export interface ImportRecord { readonly relPath: string; readonly digest: string; readonly bytes: number; readonly depth: number }
export interface RefusedImport { readonly ref: string; readonly code: string; readonly chain?: readonly string[] }
export interface ExpandResult {
  readonly text: string;
  readonly imports: readonly ImportRecord[];
  readonly refused: readonly RefusedImport[];
  readonly complete: boolean;
}

export const IMPORT_BUDGET: Readonly<ImportBudget> = Object.freeze({ maxFiles: 64, maxTotalBytes: 1024 * 1024 });

/** `@path` token, identical to the legacy expander so both agree on what is an import. Linear: no nested quantifiers. */
const IMPORT_TOKEN = /(^|[\s(])@([A-Za-z0-9_.\-/~]+)/g;
const FRONT_MATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
const FRONT_MATTER_OPEN = /^---[ \t]*(?:\r?\n|$)/;
const SCOPED_KEY = /^["']?paths["']?[ \t]*:/m;
const DENY_EXACT = new Set([".ssh", ".aws", ".gnupg", ".git", ".kube", ".docker", ".netrc", ".npmrc", ".pypirc", ".git-credentials", "nexus-claims", "auth.json"]);
// Names are matched lower-cased. `token` counts only as a whole word (`my-token.md`, `tokens/`), so `tokenizer.md` still imports.
const DENY_NAME: readonly RegExp[] = [/^\.env(\..+)?$/, /\.env$/, /\.(pem|key|p12|pfx|jks)$/, /^id_(rsa|dsa|ecdsa|ed25519)/, /credentials/, /secret/, /(^|[-_.])tokens?([-_.]|$)/, /keychain/];

interface Fail { readonly code: string; readonly fatal: boolean; readonly chain?: readonly string[] }
interface Loaded { text: string; bytes: number; digest: string }
interface Run {
  readonly fs: RuleFs;
  readonly tier: RuleTier;
  readonly base: string;
  readonly maxDepth: number;
  readonly budget: ImportBudget;
  readonly required: boolean;
  readonly imports: ImportRecord[];
  readonly refused: RefusedImport[];
  readonly seen: Set<string>;
  /** Imports that failed after a read: repeated references short-circuit instead of re-reading the file. */
  readonly failed: Map<string, Fail>;
  readonly stack: string[];
  bytes: number;
  complete: boolean;
}

const fail = (code: string, fatal = false, chain?: readonly string[]): Fail => ({ code, fatal, chain });
const isFail = (x: unknown): x is Fail => typeof x === "object" && x !== null && "code" in x;
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const isAbsent = (e: unknown): boolean => errCode(e) === "ENOENT" || errCode(e) === "ENOTDIR";

/** Credential, operation-state and key material; matched per path component, case-insensitively. */
function isDenied(rel: string): boolean {
  const parts = rel.toLowerCase().split("/");
  const named = parts.some((p) => DENY_EXACT.has(p) || DENY_NAME.some((re) => re.test(p)));
  return named || parts.some((p, i) => p === ".nexus" && parts[i + 1] === "state");
}

function resolveRef(run: Run, importerRel: string, ref: string): string | Fail {
  if (ref.includes("\\") || ref.includes("\0")) return fail("RULE_IMPORT_INVALID");
  if (ref.startsWith("~")) return fail("RULE_IMPORT_ABSOLUTE");
  let rel: string;
  if (path.posix.isAbsolute(ref)) {
    if (run.tier !== "global") return fail("RULE_IMPORT_ABSOLUTE");
    rel = path.posix.relative(run.base, path.posix.normalize(ref));
  } else {
    rel = path.posix.join(path.posix.dirname(importerRel), ref);
  }
  rel = path.posix.normalize(rel);
  return rel === "." || rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel) ? fail("RULE_IMPORT_ESCAPE") : rel;
}

/** lstat every component under the base; the final stat is returned. Links anywhere on the path are refused. */
function walk(run: Run, parts: readonly string[]): RuleFileStat | Fail {
  let st: RuleFileStat | undefined;
  for (let i = 0; i < parts.length; i++) {
    try {
      st = run.fs.lstat(path.join(run.base, ...parts.slice(0, i + 1)));
    } catch (e) {
      return isAbsent(e) ? fail("RULE_IMPORT_MISSING") : fail("RULE_IMPORT_UNREADABLE", true);
    }
    if (st.isSymbolicLink()) return fail("RULE_IMPORT_SYMLINK");
    if (i < parts.length - 1 && !st.isDirectory()) return fail("RULE_IMPORT_MISSING");
  }
  return st ?? fail("RULE_IMPORT_MISSING");
}

const underBase = (real: string, base: string): boolean => real === base || real.startsWith(base.endsWith("/") ? base : `${base}/`);

/** The file's directory and the file itself must canonicalise to the canonical base or beneath it. */
function contained(run: Run, abs: string): Fail | null {
  const realpath = run.fs.realpath;
  if (!realpath) return fail("RULE_IMPORT_ESCAPE");
  try {
    const base = realpath.call(run.fs, run.base);
    const ok = [path.dirname(abs), abs].every((p) => underBase(realpath.call(run.fs, p), base));
    return ok ? null : fail("RULE_IMPORT_ESCAPE");
  } catch {
    return fail("RULE_IMPORT_UNREADABLE", true);
  }
}

function readVerified(run: Run, abs: string, before: RuleFileStat): Uint8Array | Fail {
  let got: { bytes: Uint8Array; stat: RuleFileStat };
  try {
    got = run.fs.readFile(abs, RULE_LIMITS.sourceBytes);
  } catch (e) {
    const code = errCode(e);
    if (code === "ELOOP") return fail("RULE_IMPORT_SYMLINK");
    if (code === "ENOTREG") return fail("RULE_IMPORT_NOT_REGULAR");
    return isAbsent(e) ? fail("RULE_IMPORT_MISSING") : fail("RULE_IMPORT_UNREADABLE", true);
  }
  const same = got.stat.dev === before.dev && got.stat.ino === before.ino && got.stat.size === before.size;
  return same && got.bytes.length === before.size ? got.bytes : fail("RULE_IMPORT_IDENTITY_CHANGED", true);
}

function precheck(run: Run, st: RuleFileStat): Fail | null {
  if (!st.isFile()) return fail("RULE_IMPORT_NOT_REGULAR");
  if (st.size > RULE_LIMITS.sourceBytes) return fail("RULE_IMPORT_OVERSIZE");
  if (run.imports.length >= run.budget.maxFiles) return fail("RULE_IMPORT_LIMIT_FILES", true);
  if (run.bytes + st.size > run.budget.maxTotalBytes) return fail("RULE_IMPORT_LIMIT_BYTES", true);
  return null;
}

function isModulePath(run: Run, rel: string): boolean {
  const parts = rel.split("/");
  return parts.some((p, i) => p === ".nexus" && parts[i + 1] === "rules") || (run.tier === "global" && parts[0] === "rules");
}

/** Splits leading YAML front matter off; the metadata is only ever inspected for a selector, never interpreted. */
function splitFrontMatter(text: string): { body: string; meta: string | null } {
  const plain = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const m = FRONT_MATTER.exec(plain);
  return m ? { body: plain.slice(m[0].length), meta: m[1] ?? "" } : { body: plain, meta: null };
}

function loadFile(run: Run, rel: string): Loaded | Fail {
  const parts = rel.split("/").filter(Boolean);
  const abs = path.join(run.base, ...parts);
  const st = walk(run, parts);
  if (isFail(st)) return st;
  const blocked = precheck(run, st) ?? contained(run, abs);
  if (blocked) return blocked;
  const bytes = readVerified(run, abs, st);
  if (isFail(bytes)) return bytes;
  // A parent swapped for a link between the check and the open is caught here and the bytes are discarded.
  const after = contained(run, abs);
  if (after) return after;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail("RULE_IMPORT_INVALID_UTF8");
  }
  const { body, meta } = splitFrontMatter(text);
  if (meta === null && FRONT_MATTER_OPEN.test(text.replace(/^\uFEFF/, "")) && isModulePath(run, rel)) return fail("RULE_IMPORT_INVALID");
  if (meta !== null && SCOPED_KEY.test(meta) && isModulePath(run, rel)) return fail("RULE_IMPORT_SCOPED_MODULE");
  return { text: body, bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") };
}

function importOne(run: Run, importerRel: string, ref: string, depth: number): string | Fail {
  const rel = resolveRef(run, importerRel, ref);
  if (isFail(rel)) return rel;
  if (isDenied(rel)) return fail("RULE_IMPORT_DENIED");
  const loop = run.stack.indexOf(rel);
  if (loop >= 0) return fail("RULE_IMPORT_CYCLE", false, [...run.stack.slice(loop), rel]);
  if (run.seen.has(rel)) return "";
  if (depth >= run.maxDepth) return fail("RULE_IMPORT_DEPTH");
  const known = run.failed.get(rel);
  if (known) return known;
  const loaded = loadFile(run, rel);
  if (isFail(loaded)) {
    run.failed.set(rel, loaded);
    return loaded;
  }
  run.seen.add(rel);
  run.bytes += loaded.bytes;
  run.imports.push({ relPath: rel, digest: loaded.digest, bytes: loaded.bytes, depth: depth + 1 });
  run.stack.push(rel);
  const out = expandText(run, loaded.text.trim(), rel, depth + 1).trim();
  run.stack.pop();
  return out;
}

/** Most refusals kept per expansion; a hostile file of bad references must not grow the result without bound. */
const MAX_REFUSALS = 64;

/** A token is a deliberate path only when it says so: prose such as `@scope/pkg` or `@1.2.3` is not a missing import. */
function looksLikePath(ref: string): boolean {
  return /^\.{0,2}\//.test(ref) || /\.md$/i.test(ref);
}

function record(run: Run, ref: string, f: Fail): void {
  if (run.refused.length >= MAX_REFUSALS) {
    if (run.refused.length === MAX_REFUSALS) run.refused.push({ ref: "<more>", code: "RULE_IMPORT_REFUSALS_TRUNCATED" });
    run.complete = false;
    return;
  }
  const shown = ref.startsWith("~") || path.posix.isAbsolute(ref) ? "<absolute>" : ref;
  run.refused.push(f.chain ? { ref: shown, code: f.code, chain: f.chain } : { ref: shown, code: f.code });
  if (f.fatal || (f.code === "RULE_IMPORT_MISSING" && run.required && looksLikePath(ref))) run.complete = false;
}

function expandSegment(run: Run, segment: string, importerRel: string, depth: number): string {
  return segment.replace(IMPORT_TOKEN, (match: string, lead: string, raw: string) => {
    const ref = raw.replace(/[.,;:]+$/, "");
    if (!ref.includes(".") && !ref.includes("/")) return match;
    const out = importOne(run, importerRel, ref, depth);
    if (!isFail(out)) return lead + out + raw.slice(ref.length);
    record(run, ref, out);
    return match;
  });
}

/** Fenced code blocks and inline code are never scanned. Even-indexed segments are outside backticks. */
function expandText(run: Run, text: string, importerRel: string, depth: number): string {
  let inFence = false;
  const lines = text.split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    return line.split("`").map((seg, i) => (i % 2 === 1 ? seg : expandSegment(run, seg, importerRel, depth))).join("`");
  });
  return lines.join("\n");
}

function deepFreeze(r: ExpandResult): ExpandResult {
  for (const list of [r.imports, r.refused]) for (const item of list) Object.freeze(item);
  for (const x of r.refused) if (x.chain) Object.freeze(x.chain);
  Object.freeze(r.imports);
  Object.freeze(r.refused);
  return Object.freeze(r);
}

function configValid(input: ExpandInput): boolean {
  const rel = path.posix.normalize(input.sourceRel);
  const relOk = !path.posix.isAbsolute(input.sourceRel) && rel !== ".." && !rel.startsWith("../") && rel !== ".";
  return relOk && path.isAbsolute(input.authorizedRoot) && path.isAbsolute(input.globalRulesDir);
}

/**
 * Pure, read-only expansion of `@path` imports in one discovered rule source. `sourceRel` is relative to `authorizedRoot`
 * (or to `globalRulesDir` for the global tier). Anything that cannot be imported stays as literal text and is reported.
 * Policy refusals leave `complete` true; limits, unreadable files and identity changes make it false, as does a missing
 * import when `required` is set.
 */
export function expandImports(input: ExpandInput): ExpandResult {
  if (!configValid(input)) {
    return deepFreeze({ text: input.text, imports: [], refused: [{ ref: "<config>", code: "RULE_IMPORT_CONFIG_INVALID" }], complete: false });
  }
  const sourceRel = path.posix.normalize(input.sourceRel);
  const maxDepth = Number.isInteger(input.maxDepth) && (input.maxDepth as number) >= 0 ? (input.maxDepth as number) : MAX_IMPORT_DEPTH;
  const run: Run = {
    fs: input.fs, tier: input.tier, base: input.tier === "global" ? input.globalRulesDir : input.authorizedRoot, maxDepth,
    budget: { ...IMPORT_BUDGET, ...input.budget }, required: input.required === true,
    imports: [], refused: [], seen: new Set(), failed: new Map(), stack: [sourceRel], bytes: 0, complete: true,
  };
  const text = expandText(run, input.text, sourceRel, 0);
  return deepFreeze({ text, imports: run.imports, refused: run.refused, complete: run.complete });
}

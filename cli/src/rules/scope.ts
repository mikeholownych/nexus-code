/*
 * Reference coding (XERJ, read-only inspiration; nothing copied):
 * - Terms: "glob path matching double star", "frontmatter yaml parse", "scoped rules paths frontmatter"; prefixes
 *   opencode, goose (no rerank).
 * - goose crates/goose-agent/src/skills/discovery.rs:39 parse_frontmatter splits on "---" and hands the block to a
 *   full YAML library. Rejected: a later horizontal rule would be read as metadata, and a full YAML loader accepts
 *   anchors, tags, implicit types and merge keys that this spec forbids. Adopted only the idea of returning
 *   (metadata, stripped body).
 * - opencode returned nothing relevant for scoped rules or globs. The matcher (component-wise DP, iterative
 *   star backtracking, no regex) and the restricted YAML subset come from docs/RULES_SYSTEM_V1_4_2.md section 3.
 */

export type RuleStage = "dev" | "test" | "release" | "always";
export type WorkflowStage = "dev" | "test" | "release";

export interface RuleHeader {
  readonly paths?: readonly string[];
  readonly stage: RuleStage;
  readonly verify?: readonly string[];
}

export type ParsedHeader =
  | { readonly ok: true; readonly header: RuleHeader; readonly body: string; readonly hasHeader: boolean }
  | { readonly ok: false; readonly code: string; readonly line: number; readonly reason: string };

export const HEADER_LIMITS = Object.freeze({
  paths: 64,
  pathBytes: 512,
  verify: 16,
  commandBytes: 4096,
});

const STAGES: readonly string[] = ["dev", "test", "release", "always"];
const KEYS: readonly string[] = ["paths", "stage", "verify"];

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.values(v).forEach(deepFreeze);
    Object.freeze(v);
  }
  return v;
}

const byteCompare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const byteLen = (s: string): number => Buffer.byteLength(s, "utf8");
const CONTROL = new RegExp(`[\\u0000-\\u001f\\u007f\\u0085${String.fromCharCode(0x2028, 0x2029)}]`);

// ---------------------------------------------------------------- header parsing

class HeaderError extends Error {
  constructor(readonly code: string, readonly line: number, reason: string) {
    super(reason);
  }
}

const fail = (code: string, line: number, reason: string): never => {
  throw new HeaderError(`RULE_HEADER_${code}`, line, reason);
};

interface Item { readonly v: string; readonly line: number }
interface Entry { readonly key: string; readonly line: number; seq: boolean; block: boolean; items: Item[] }

/** Plain scalars that YAML would resolve to a non-string. */
const IMPLICIT_WORDS = new Set(["null", "~", "true", "false", "yes", "no", "on", "off", ".inf", ".nan", "-.inf", "+.inf"]);
const IMPLICIT_NUMBER = /^[-+]?(?:0x[0-9a-f_]+|0o?[0-7_]+|\d[\d_]*(?:\.\d*)?(?:e[-+]?\d+)?|\.\d+(?:e[-+]?\d+)?)$/i;
const IMPLICIT_DATE = /^\d{4}-\d\d-\d\d/;

function isImplicit(s: string): boolean {
  return IMPLICIT_WORDS.has(s.toLowerCase()) || IMPLICIT_NUMBER.test(s) || IMPLICIT_DATE.test(s);
}

const ESCAPES: Record<string, string> = { "\\": "\\", '"': '"', "/": "/", n: "\n", t: "\t", r: "\r", "0": "\u0000" };

function readDouble(s: string, n: number): { value: string; end: number } {
  let out = "";
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (c === '"') return { value: out, end: i + 1 };
    if (c !== "\\") { out += c; continue; }
    const e = ESCAPES[s[++i] ?? ""];
    if (e === undefined) fail("SYNTAX", n, "unsupported escape sequence in quoted string");
    out += e;
  }
  return fail("SYNTAX", n, "unterminated double-quoted string");
}

function readSingle(s: string, n: number): { value: string; end: number } {
  let out = "";
  for (let i = 1; i < s.length; i++) {
    if (s[i] !== "'") { out += s[i]; continue; }
    if (s[i + 1] !== "'") return { value: out, end: i + 1 };
    out += "'";
    i++;
  }
  return fail("SYNTAX", n, "unterminated single-quoted string");
}

function readQuoted(s: string, n: number): string {
  const r = s[0] === '"' ? readDouble(s, n) : readSingle(s, n);
  if (s.slice(r.end).trim() !== "") fail("SYNTAX", n, "unexpected text after quoted string");
  return r.value;
}

function plainScalar(s: string, n: number, flow: boolean): string {
  if (s.startsWith("#")) fail("SYNTAX", n, "a value that starts with # is a YAML comment; quote it");
  if (/\s#/.test(s)) fail("SYNTAX", n, "trailing comments are not supported");
  if (/:(\s|$)/.test(s) || /^-(\s|$)/.test(s)) fail("NESTED", n, "nested mappings and sequences are not supported");
  if (flow && /[[\]{}]/.test(s)) fail("NESTED", n, "nested collections are not supported");
  if (s.startsWith("<<")) fail("MERGE_KEY", n, "merge keys are not supported");
  if (isImplicit(s)) fail("IMPLICIT", n, "implicit numbers, booleans and nulls are not supported; quote the value");
  return s;
}

const LEAD_ERRORS: Record<string, [string, string]> = {
  "&": ["ANCHOR", "anchors are not supported"],
  "*": ["ALIAS", "aliases are not supported"],
  "!": ["TAG", "tags are not supported"],
  "[": ["NESTED", "nested collections are not supported"],
  "{": ["NESTED", "nested mappings are not supported"],
  "|": ["SYNTAX", "block scalars are not supported"],
  ">": ["SYNTAX", "block scalars are not supported"],
  "%": ["SYNTAX", "reserved indicator"],
  "@": ["SYNTAX", "reserved indicator"],
  "`": ["SYNTAX", "reserved indicator"],
};

function scalar(s: string, n: number, flow: boolean): string {
  if (s === "") return fail("SYNTAX", n, "empty value");
  const lead = LEAD_ERRORS[s[0]];
  if (lead) return fail(lead[0], n, lead[1]);
  return s[0] === '"' || s[0] === "'" ? readQuoted(s, n) : plainScalar(s, n, flow);
}

function splitFlow(inner: string, n: number): string[] {
  const toks: string[] = [];
  let cur = "";
  let q = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (q) {
      cur += c;
      if (q === '"' && c === "\\") cur += inner[++i] ?? "";
      else if (c === q && q === "'" && inner[i + 1] === "'") cur += inner[++i];
      else if (c === q) q = "";
    } else if (c === "," ) { toks.push(cur); cur = ""; }
    else { if ((c === '"' || c === "'") && cur.trim() === "") q = c; cur += c; }
  }
  if (q) fail("SYNTAX", n, "unterminated quoted string in flow sequence");
  return toks.concat(cur);
}

function flowSequence(s: string, n: number): Item[] {
  if (!s.endsWith("]")) fail("SYNTAX", n, "unterminated flow sequence");
  const inner = s.slice(1, -1);
  if (inner.trim() === "") return [];
  return splitFlow(inner, n).map((t) => ({ v: scalar(t.trim(), n, true), line: n }));
}

function checkLine(raw: string, n: number): string {
  const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  if (line.includes("\t")) fail("TAB", n, "tabs are not allowed in a rule header");
  if (CONTROL.test(line)) fail("CONTROL_CHAR", n, "control characters are not allowed in a rule header");
  return line;
}

const KEY_LINE = /^([A-Za-z_<][A-Za-z0-9_<-]*):(?: (.*))?$/;
const ITEM_LINE = /^\s*-(?:\s+(.*))?$/;

function startEntry(m: RegExpExecArray, n: number, seen: Map<string, Entry>): Entry {
  const key = m[1];
  if (key === "<<") fail("MERGE_KEY", n, "merge keys are not supported");
  if (!KEYS.includes(key)) fail("UNKNOWN_KEY", n, `unknown key "${key}"; allowed keys are paths, stage and verify`);
  if (seen.has(key)) fail("DUPLICATE_KEY", n, `duplicate key "${key}"`);
  const rest = (m[2] ?? "").trim();
  const entry: Entry = { key, line: n, seq: false, block: rest === "", items: [] };
  if (rest.startsWith("[")) {
    entry.seq = true;
    entry.items = flowSequence(rest, n);
  } else if (rest !== "") entry.items = [{ v: scalar(rest, n, false), line: n }];
  else entry.seq = true;
  seen.set(key, entry);
  return entry;
}

function classifyLine(line: string, n: number): void {
  if (/^(---|\.\.\.)(\s|$)/.test(line)) fail("MULTI_DOC", n, "multiple documents are not supported");
  if (/^\s/.test(line)) fail("NESTED", n, "unexpected indentation; nested mappings are not supported");
  const lead = LEAD_ERRORS[line[0]];
  if (lead && lead[0] !== "NESTED") fail(lead[0], n, lead[1]);
  fail("SYNTAX", n, "expected `key: value`");
}

function addItem(cur: Entry | null, text: string | undefined, n: number): void {
  if (!cur || !cur.block) fail("SYNTAX", n, "unexpected sequence item");
  if (text === undefined || text.trim() === "") fail("IMPLICIT", n, "null sequence items are not supported");
  cur!.items.push({ v: scalar(text!.trim(), n, false), line: n });
}

function parseEntries(lines: readonly string[], firstLine: number): Map<string, Entry> {
  const seen = new Map<string, Entry>();
  let cur: Entry | null = null;
  lines.forEach((raw, i) => {
    const n = firstLine + i;
    const line = checkLine(raw, n);
    if (line.trim() === "" || line.trimStart().startsWith("#")) return;
    const key = KEY_LINE.exec(line);
    if (key) { cur = startEntry(key, n, seen); return; }
    const item = ITEM_LINE.exec(line);
    if (item && !/^(---|\.\.\.)/.test(line)) { addItem(cur, item[1], n); return; }
    classifyLine(line, n);
  });
  for (const e of seen.values()) if (e.block && e.items.length === 0) fail("IMPLICIT", e.line, `"${e.key}" has an empty (null) value`);
  return seen;
}

// ---------------------------------------------------------------- field validation

function checkString(s: string, line: number, code: string, what: string): void {
  if (CONTROL.test(s)) fail(code, line, `${what} contains a control character`);
}

/** Returns a reason when `glob` is not a supported pattern, else null. */
function globError(glob: string): string | null {
  if (glob === "") return "empty path";
  if (byteLen(glob) > HEADER_LIMITS.pathBytes) return `path longer than ${HEADER_LIMITS.pathBytes} bytes`;
  if (CONTROL.test(glob)) return "path contains a control character";
  if (glob.startsWith("/") || /^[A-Za-z]:/.test(glob)) return "absolute paths are not allowed";
  if (glob.includes("\\")) return "backslashes are not allowed";
  if (glob.startsWith("!")) return "negation is not supported";
  if (/[[\]{}()]/.test(glob)) return "unsupported glob syntax; only *, ? and whole-component ** are allowed";
  for (const c of glob.split("/")) {
    if (c === "") return "empty path component";
    if (c === "..") return "parent traversal is not allowed";
    if (c === ".") return "'.' components are not allowed";
    if (c.includes("**") && c !== "**") return "** must be a whole path component";
  }
  return null;
}

function validatePaths(e: Entry): string[] {
  if (!e.seq) fail("TYPE", e.line, "paths must be a sequence");
  if (e.items.length === 0) fail("PATHS", e.line, "paths must not be empty");
  if (e.items.length > HEADER_LIMITS.paths) fail("PATHS", e.line, `paths has more than ${HEADER_LIMITS.paths} entries`);
  return e.items.map((it) => {
    const err = globError(it.v);
    if (err) fail("PATHS", it.line, err);
    return it.v;
  });
}

function validateStage(e: Entry): string {
  if (e.seq) fail("TYPE", e.line, "stage must be a single string");
  const v = e.items[0].v;
  if (!STAGES.includes(v)) fail("STAGE", e.line, "stage must be one of dev, test, release, always");
  return v;
}

function validateVerify(e: Entry, stage: string): string[] {
  if (!e.seq) fail("TYPE", e.line, "verify must be a sequence");
  if (stage !== "test" && stage !== "release") fail("VERIFY_STAGE", e.line, "verify is only valid when stage is test or release");
  if (e.items.length === 0) fail("VERIFY", e.line, "verify must not be empty");
  if (e.items.length > HEADER_LIMITS.verify) fail("VERIFY", e.line, `verify has more than ${HEADER_LIMITS.verify} entries`);
  return e.items.map((it) => {
    if (it.v.trim() === "") fail("VERIFY", it.line, "blank verify command");
    if (byteLen(it.v) > HEADER_LIMITS.commandBytes) fail("VERIFY", it.line, `command longer than ${HEADER_LIMITS.commandBytes} bytes`);
    checkString(it.v, it.line, "VERIFY", "command");
    if (/\{\{|\$\{|\$\(/.test(it.v)) fail("VERIFY", it.line, "dynamic templating is not allowed in verify commands");
    return it.v;
  });
}

function buildHeader(entries: Map<string, Entry>): RuleHeader {
  const p = entries.get("paths");
  const s = entries.get("stage");
  const v = entries.get("verify");
  const paths = p ? validatePaths(p) : undefined;
  const stage = (s ? validateStage(s) : "always") as RuleStage;
  const verify = v ? validateVerify(v, stage) : undefined;
  return { ...(paths ? { paths } : {}), stage, ...(verify ? { verify } : {}) };
}

/** A filename safe to show: workspace-relative, forward slashes, never absolute or traversing. */
function safeName(relPath: string): string {
  const p = relPath.replace(/\\/g, "/");
  const bad = p.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(p) || p.split("/").includes("..") || CONTROL.test(p);
  return bad ? Array.from(p.split("/").pop() || "").filter((c) => !CONTROL.test(c)).join("") || "rule" : p;
}

function splitHeader(text: string): { lines: string[]; close: number } | null {
  const src = text.startsWith("﻿") ? text.slice(1) : text;
  const lines = src.split("\n");
  const first = lines[0].endsWith("\r") ? lines[0].slice(0, -1) : lines[0];
  if (first !== "---") {
    if (/^---[^-]/.test(first)) fail("DELIMITER", 1, "malformed opening delimiter");
    return null;
  }
  const close = lines.findIndex((l, i) => i > 0 && (l === "---" || l === "---\r"));
  if (close < 0) fail("UNCLOSED", 1, "rule header is not closed by a matching --- line");
  return { lines, close };
}

export function parseRuleHeader(text: string, relPath: string): ParsedHeader {
  try {
    const split = splitHeader(text);
    if (!split) return deepFreeze({ ok: true, header: { stage: "always" }, body: text, hasHeader: false });
    const entries = parseEntries(split.lines.slice(1, split.close), 2);
    const header = buildHeader(entries);
    const body = split.lines.slice(split.close + 1).join("\n");
    return deepFreeze({ ok: true, header, body, hasHeader: true });
  } catch (e) {
    if (!(e instanceof HeaderError)) throw e;
    return deepFreeze({ ok: false, code: e.code, line: e.line, reason: `${safeName(relPath)}: ${e.message}` });
  }
}

// ---------------------------------------------------------------- glob matching

/** `*` and `?` within one component; iterative with a single backtrack point, so O(n*m) worst case. */
function matchComponent(pat: string, s: string): boolean {
  if (!pat.includes("*") && !pat.includes("?")) return pat === s;
  const p = Array.from(pat);
  const x = Array.from(s);
  let pi = 0, xi = 0, star = -1, mark = 0;
  while (xi < x.length) {
    if (p[pi] === "*") { star = pi++; mark = xi; }
    else if (pi < p.length && (p[pi] === "?" || p[pi] === x[xi])) { pi++; xi++; }
    else if (star >= 0) { pi = star + 1; xi = ++mark; }
    else return false;
  }
  while (p[pi] === "*") pi++;
  return pi === p.length;
}

/** Component DP; `**` matches zero or more components, but a trailing `**` needs at least one. */
function matchComponents(g: readonly string[], t: readonly string[]): boolean {
  let next: boolean[] = Array.from({ length: t.length + 1 }, (_, j) => j === t.length);
  for (let i = g.length - 1; i >= 0; i--) {
    const row: boolean[] = new Array(t.length + 1).fill(false);
    const last = i === g.length - 1;
    for (let j = t.length; j >= 0; j--) {
      if (g[i] === "**") row[j] = last ? j < t.length && (next[j + 1] || row[j + 1]) : next[j] || (j < t.length && row[j + 1]);
      else row[j] = j < t.length && next[j + 1] && matchComponent(g[i], t[j]);
    }
    next = row;
  }
  return next[0];
}

function targetOk(target: string): boolean {
  if (target === "" || target.startsWith("/") || target.includes("\\")) return false;
  return target.split("/").every((c) => c !== "" && c !== ".." && c !== ".");
}

export function matchRulePath(glob: string, target: string): boolean {
  if (globError(glob) !== null || !targetOk(target)) return false;
  return matchComponents(glob.split("/"), target.split("/"));
}

// ---------------------------------------------------------------- selection

export interface InvalidHeaderInfo { readonly code: string; readonly line: number; readonly reason: string }

export interface RuleScopeSource {
  readonly id: string;
  readonly relPath: string;
  readonly scopeRoot: string;
  readonly priority: number;
  readonly header?: RuleHeader;
  readonly invalid?: InvalidHeaderInfo;
}

export interface SelectInput {
  readonly sources: readonly RuleScopeSource[];
  readonly targets: readonly string[];
  readonly stage: WorkflowStage;
}

export interface RuleSelection {
  readonly active: readonly string[];
  readonly skipped: ReadonlyArray<{ readonly id: string; readonly reason: "stage" | "paths" | "ancestor" }>;
  readonly invalid: ReadonlyArray<{ readonly id: string; readonly code: string; readonly line: number }>;
  readonly invalidTargets: readonly string[];
  readonly blocksCertification: boolean;
  readonly obligations: ReadonlyArray<{ readonly sourceId: string; readonly command: string }>;
}

/** A `--stage` value; anything else is an operator error, never a silent fall back to fewer obligations. */
export function parseWorkflowStage(value: unknown): WorkflowStage {
  if (value === "dev" || value === "test" || value === "release") return value;
  throw new Error(`--stage must be dev, test or release (got ${JSON.stringify(value)})`);
}

const STAGE_INCLUDES: Record<WorkflowStage, readonly RuleStage[]> = {
  dev: ["dev", "always"],
  test: ["test", "always"],
  release: ["test", "release", "always"],
};

const stripSlash = (t: string): string => (t.length > 1 && t.endsWith("/") ? t.slice(0, -1) : t);

const canonicalRoot = (root: string): boolean => root === "." || targetOk(root);

function within(target: string, root: string): boolean {
  return root === "." || root === "~" || target === root || target.startsWith(`${root}/`);
}

/** Skip reason for a valid header, or null when the source is active. */
function skipReason(h: RuleHeader, s: RuleScopeSource, input: SelectInput): "stage" | "paths" | "ancestor" | null {
  if (!STAGE_INCLUDES[input.stage].includes(h.stage)) return "stage";
  const inScope = input.targets.map(stripSlash).filter(targetOk).filter((t) => within(t, s.scopeRoot));
  if (s.scopeRoot !== "." && s.scopeRoot !== "~" && inScope.length === 0) return "ancestor";
  if (!h.paths) return null;
  return inScope.some((t) => h.paths!.some((g) => matchRulePath(g, t))) ? null : "paths";
}

const bySource = (a: RuleScopeSource, b: RuleScopeSource): number => a.priority - b.priority || byteCompare(a.id, b.id);

export function selectActiveRules(input: SelectInput): RuleSelection {
  const active: string[] = [];
  const skipped: Array<{ id: string; reason: "stage" | "paths" | "ancestor" }> = [];
  const invalid: Array<{ id: string; code: string; line: number }> = [];
  const obligations: Array<{ sourceId: string; command: string }> = [];
  const invalidTargets = input.targets.filter((t) => !targetOk(stripSlash(t)));
  for (const s of [...input.sources].sort(bySource)) {
    if (!s.invalid && !canonicalRoot(s.scopeRoot)) {
      invalid.push({ id: s.id, code: "RULE_SCOPE_ROOT", line: 0 });
      continue;
    }
    if (s.invalid || !s.header) {
      invalid.push({ id: s.id, code: s.invalid?.code ?? "RULE_HEADER_MISSING", line: s.invalid?.line ?? 0 });
      continue;
    }
    const reason = skipReason(s.header, s, input);
    if (reason) { skipped.push({ id: s.id, reason }); continue; }
    active.push(s.id);
    for (const command of s.header.verify ?? []) obligations.push({ sourceId: s.id, command });
  }
  const blocksCertification = invalid.length > 0 || invalidTargets.length > 0;
  return deepFreeze({ active, skipped, invalid, invalidTargets, blocksCertification, obligations });
}

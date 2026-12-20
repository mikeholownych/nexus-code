import { createHash } from "node:crypto";

/*
 * Reference coding (XERJ, read-only inspiration; nothing copied):
 * - Terms: "verification result test report counts evidence", "exit_code aggregated_output truncated stdout stderr exec
 *   command end", "test report passed failed skipped counts parse"; prefixes goose, opencode, codex (no rerank).
 * - codex: the command-execution thread item (CommandExecutionThreadItem) carries one aggregated_output string and an
 *   optional exit code. Rejected: merged streams and a bare optional exit are exactly what the spec forbids (separate
 *   stdout/stderr, null exit never read as zero). Adopted only the idea of a typed per-command record.
 * - goose and opencode returned nothing relevant (provider catalogs, a Playwright reporter). Structure follows
 *   cli/src/core/operation_verification.ts (versioned schema const, definition digest) and cli/src/rules/scope.ts
 *   (pure module, deep freeze); validation is a closed schema walk that never descends into unknown keys.
 */

export const GOAL_CHECK_EVIDENCE_SCHEMA = 1;

export type EvidenceStatus = "PASSED" | "FAILED" | "INCOMPLETE";
export type FailureKind =
  | "PRODUCT_FAILURE" | "SETUP_ERROR" | "TIMEOUT" | "CANCELLED" | "SIGNAL" | "SPAWN_ERROR"
  | "UNKNOWN_EXIT" | "STALE_CANDIDATE" | "EVIDENCE_INCOMPLETE" | "POLICY_REFUSAL";

export interface StreamEvidence {
  readonly byteCount: number;
  readonly sha256: string;
  readonly redactedHead: string;
  readonly redactedTail: string;
  /** The head/tail excerpt does not cover the whole stream (gapBytes are the bytes in between). */
  readonly truncated: boolean;
  /** Bytes were dropped before hashing or report parsing, so any report derived from the stream is untrusted. */
  readonly captureTruncated: boolean;
  readonly decodeError: boolean;
  readonly gapBytes: number;
}

export interface GoalCheckEvidence {
  readonly identity: {
    readonly schema: 1;
    readonly goalId: string;
    readonly sessionId: string;
    readonly attemptId: string;
    readonly turn: number;
    readonly ordinal: number;
    readonly checkId: string;
    readonly requirementIds: readonly string[];
    readonly planDigest: string;
    readonly definitionDigest: string;
    readonly display: string;
    readonly cwd: string;
    readonly executor: string;
    readonly policyDigest: string;
  };
  readonly candidate: {
    readonly repoId: string;
    readonly branch: string;
    readonly head: string;
    readonly treeBefore: string;
    readonly treeAfter: string;
    readonly materialHashBefore: string;
    readonly materialHashAfter: string;
    readonly candidateId: string;
    readonly scopeRevision: number;
  };
  readonly process: {
    readonly intentId: string;
    readonly startUtc: string;
    readonly endUtc: string;
    readonly monotonicMs: number;
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly timedOut: boolean;
    readonly cancelled: boolean;
    readonly spawnError: string | null;
    readonly enforcement: "enforced" | "unenforced";
    readonly cleanup: "complete" | "incomplete" | "failed";
  };
  readonly streams: { readonly stdout: StreamEvidence; readonly stderr: StreamEvidence };
  readonly verdict: {
    readonly status: EvidenceStatus;
    readonly failureKind: FailureKind | null;
    readonly executed: number | null;
    readonly passed: number | null;
    readonly failed: number | null;
    readonly skipped: number | null;
    readonly filtering: boolean | null;
    readonly definitionBound: boolean;
    readonly deliverableBound: boolean;
    readonly diagnosticSignature: string | null;
  };
}

export interface ValidationError { readonly path: string; readonly code: string }
export type ValidationResult =
  | { readonly ok: true; readonly evidence: GoalCheckEvidence }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

// ------------------------------------------------------------------ limits

const MAX_ERRORS = 100;
const MAX_REQUIREMENT_IDS = 64;
const MAX_ID_BYTES = 128;
const EXCERPT_BYTES = 8192;
const bytes = (v: string): number => Buffer.byteLength(v, "utf8");
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const SIGNAL_RE = /^SIG[A-Z0-9]{1,16}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const CONTROL = /[\u0000-\u001f\u007f]/;
export const FAILURE_KINDS: readonly string[] = Object.freeze([
  "PRODUCT_FAILURE", "SETUP_ERROR", "TIMEOUT", "CANCELLED", "SIGNAL", "SPAWN_ERROR",
  "UNKNOWN_EXIT", "STALE_CANDIDATE", "EVIDENCE_INCOMPLETE", "POLICY_REFUSAL",
]);

// ------------------------------------------------------------------ validation infrastructure

interface Ctx { errors: ValidationError[]; seen: Set<string>; stack: Set<object> }
type Leaf = (c: Ctx, v: unknown, p: string) => unknown;
type Post = (c: Ctx, o: Record<string, unknown>, p: string) => void;

function err(c: Ctx, path: string, code: string): void {
  const key = `${path}\u0000${code}`;
  if (c.errors.length >= MAX_ERRORS || c.seen.has(key)) return;
  c.seen.add(key);
  c.errors.push({ path, code });
}
function bad(c: Ctx, p: string, code: string): undefined {
  err(c, p, code);
  return undefined;
}
const join = (p: string, k: string): string => (p ? `${p}.${k}` : k);

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.values(v).forEach(deepFreeze);
    Object.freeze(v);
  }
  return v;
}

function plainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Reflect.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function readKeys(c: Ctx, o: Record<string, unknown>, p: string, spec: Readonly<Record<string, Leaf>>, post?: Post): Record<string, unknown> {
  for (const k of Reflect.ownKeys(o)) {
    if (typeof k === "symbol" || !Object.hasOwn(spec, k)) err(c, join(p, "*"), "UNKNOWN_KEY");
  }
  const out: Record<string, unknown> = {};
  let complete = true;
  for (const [k, leaf] of Object.entries(spec)) {
    const d = Object.getOwnPropertyDescriptor(o, k);
    const path = join(p, k);
    const value = !d ? bad(c, path, "MISSING_KEY") : "value" in d ? leaf(c, d.value, path) : bad(c, path, "WRONG_TYPE");
    if (value === undefined) complete = false;
    else out[k] = value;
  }
  if (complete && post) post(c, out, p);
  return out;
}

function group(spec: Readonly<Record<string, Leaf>>, post?: Post): Leaf {
  return (c, v, p) => {
    if (!plainObject(v)) return bad(c, p, "WRONG_TYPE");
    if (c.stack.has(v)) return bad(c, p, "CYCLIC");
    c.stack.add(v);
    try {
      return readKeys(c, v, p, spec, post);
    } finally {
      c.stack.delete(v);
    }
  };
}

// ------------------------------------------------------------------ leaves

const bool: Leaf = (c, v, p) => (typeof v === "boolean" ? v : bad(c, p, "WRONG_TYPE"));
const nullable = (leaf: Leaf): Leaf => (c, v, p) => (v === null ? null : leaf(c, v, p));

const int = (min: number): Leaf => (c, v, p) => {
  if (typeof v !== "number" || !Number.isFinite(v)) return bad(c, p, "WRONG_TYPE");
  return Number.isSafeInteger(v) && v >= min && !Object.is(v, -0) ? v : bad(c, p, "OUT_OF_RANGE");
};

const pattern = (re: RegExp, max: number, code: string): Leaf => (c, v, p) => {
  if (typeof v !== "string") return bad(c, p, "WRONG_TYPE");
  return v.length <= max && re.test(v) ? v : bad(c, p, code);
};
const id: Leaf = pattern(ID_RE, MAX_ID_BYTES, "BAD_ID");
const sha256: Leaf = pattern(SHA256_RE, 64, "BAD_HEX");
const gitId: Leaf = pattern(GIT_ID_RE, 64, "BAD_HEX");

const oneOf = (...vals: readonly unknown[]): Leaf => (c, v, p) => (vals.includes(v) ? v : bad(c, p, "BAD_ENUM"));

interface TextOpts { readonly max: number; readonly min?: number; readonly control?: boolean }
const text = ({ max, min = 0, control = false }: TextOpts): Leaf => (c, v, p) => {
  if (typeof v !== "string") return bad(c, p, "WRONG_TYPE");
  // UTF-16 length never exceeds the UTF-8 byte length, so this rejects huge strings without scanning them.
  if (v.length > max || Buffer.byteLength(v, "utf8") > max) return bad(c, p, "TOO_LONG");
  if (v.length < min) return bad(c, p, "TOO_SHORT");
  if (LONE_SURROGATE.test(v) || (control && CONTROL.test(v))) return bad(c, p, "BAD_STRING");
  return v;
};

const utc: Leaf = (c, v, p) => {
  if (typeof v !== "string") return bad(c, p, "WRONG_TYPE");
  if (v.length > 24 || !UTC_RE.test(v)) return bad(c, p, "BAD_TIMESTAMP");
  const ms = Date.parse(v);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== v.slice(0, 19) ? bad(c, p, "BAD_TIMESTAMP") : v;
};

const requirementIds: Leaf = (c, v, p) => {
  if (!Array.isArray(v)) return bad(c, p, "WRONG_TYPE");
  if (v.length > MAX_REQUIREMENT_IDS) return bad(c, p, "TOO_MANY");
  if (Object.keys(v).length !== v.length) return bad(c, p, "HOLE");
  const out: string[] = [];
  let ok = true;
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    const path = `${p}[${i}]`;
    const value = d && "value" in d ? id(c, d.value, path) : bad(c, path, "WRONG_TYPE");
    if (typeof value !== "string") ok = false;
    else if (out.includes(value)) ok = bad(c, path, "DUPLICATE") ?? false;
    else out.push(value);
  }
  return ok ? out : undefined;
};

// ------------------------------------------------------------------ schema

const streamPost: Post = (c, o, p) => {
  const missing = (o["byteCount"] as number) - bytes(o["redactedHead"] as string) - bytes(o["redactedTail"] as string);
  const empty = o["sha256"] === EMPTY_SHA256;
  const truncated = o["truncated"] === true;
  const consistent =
    missing >= 0 && (o["byteCount"] === 0) === empty && (missing === 0 || truncated) && o["gapBytes"] === (truncated ? missing : 0);
  if (!consistent) err(c, p, "STREAM_INCONSISTENT");
};

const verdictPost: Post = (c, o, p) => {
  if ((o["status"] === "PASSED") !== (o["failureKind"] === null)) err(c, p, "VERDICT_INCONSISTENT");
};

const processPost: Post = (c, o, p) => {
  if (Date.parse(o["endUtc"] as string) < Date.parse(o["startUtc"] as string)) err(c, join(p, "endUtc"), "TIME_ORDER");
};

const STREAM = group({
  byteCount: int(0), sha256, redactedHead: text({ max: EXCERPT_BYTES }), redactedTail: text({ max: EXCERPT_BYTES }),
  truncated: bool, captureTruncated: bool, decodeError: bool, gapBytes: int(0),
}, streamPost);

const SCHEMA: Readonly<Record<string, Leaf>> = {
  identity: group({
    schema: oneOf(GOAL_CHECK_EVIDENCE_SCHEMA), goalId: id, sessionId: id, attemptId: id, turn: int(0), ordinal: int(0), checkId: id,
    requirementIds, planDigest: sha256, definitionDigest: sha256, display: text({ max: 4096, control: true }),
    cwd: text({ max: 4096, min: 1, control: true }), executor: id, policyDigest: sha256,
  }),
  candidate: group({
    repoId: id, branch: text({ max: 256, min: 1, control: true }), head: gitId, treeBefore: gitId, treeAfter: gitId,
    materialHashBefore: sha256, materialHashAfter: sha256, candidateId: id, scopeRevision: int(0),
  }),
  process: group({
    intentId: id, startUtc: utc, endUtc: utc, monotonicMs: int(0), exitCode: nullable(int(Number.MIN_SAFE_INTEGER)),
    signal: nullable(pattern(SIGNAL_RE, 24, "BAD_ID")), timedOut: bool, cancelled: bool,
    spawnError: nullable(text({ max: 512, min: 1, control: true })),
    enforcement: oneOf("enforced", "unenforced"), cleanup: oneOf("complete", "incomplete", "failed"),
  }, processPost),
  streams: group({ stdout: STREAM, stderr: STREAM }),
  verdict: group({
    status: oneOf("PASSED", "FAILED", "INCOMPLETE"), failureKind: nullable(oneOf(...FAILURE_KINDS)),
    executed: nullable(int(0)), passed: nullable(int(0)), failed: nullable(int(0)), skipped: nullable(int(0)),
    filtering: nullable(bool), definitionBound: bool, deliverableBound: bool, diagnosticSignature: nullable(sha256),
  }, verdictPost),
};
const ROOT = group(SCHEMA);

export function validateGoalCheckEvidence(value: unknown): ValidationResult {
  const c: Ctx = { errors: [], seen: new Set(), stack: new Set() };
  let out: unknown;
  try {
    out = ROOT(c, value, "");
  } catch {
    c.errors.push({ path: "", code: "UNREADABLE" });
  }
  if (c.errors.length === 0 && out !== undefined) return deepFreeze({ ok: true as const, evidence: out as GoalCheckEvidence });
  if (c.errors.length === 0) err(c, "", "INVALID");
  return deepFreeze({ ok: false as const, errors: c.errors });
}

// ------------------------------------------------------------------ qualification

export type CheckKind = "test" | "build" | "lint";
export interface GoalCheckDefinitionFields {
  readonly id: string;
  readonly kind: CheckKind;
  readonly command: string;
  readonly cwd: string;
  readonly requirement: "required" | "advisory";
  readonly requirementIds: readonly string[];
  readonly timeoutMs: number;
  readonly authority: "operator" | "approved-profile";
  readonly profileDigest: string | null;
}

/** Canonical versioned digest of the frozen check definition; shared with the GOAL1 admission reducer. */
export function goalCheckDefinitionDigest(fields: GoalCheckDefinitionFields): string {
  return createHash("sha256").update(JSON.stringify([
    "goal-check-definition-v1",
    fields.id,
    fields.kind,
    fields.command,
    fields.cwd,
    fields.requirement,
    [...fields.requirementIds].sort(),
    fields.timeoutMs,
    fields.authority,
    fields.profileDigest,
  ])).digest("hex");
}

export interface CheckExpectation {
  readonly kind: CheckKind;
  readonly definitionDigest: string;
  readonly currentTreeHash: string;
  readonly currentMaterialHash: string;
  readonly candidateId: string;
  readonly requirementIds: readonly string[];
  readonly scopeRevision: number;
  readonly goalId: string;
  readonly attemptId: string;
  readonly planDigest: string;
  readonly policyDigest: string;
  readonly repoId: string;
  readonly head: string;
  /** Absolute, normalized, no ".." or "." segments, no trailing slash (except "/"). */
  readonly worktreeRoot: string;
  /** Maximum skipped tests tolerated for kind "test". Default 0. */
  readonly maxSkipped?: number;
  /** Optional identity bindings: when present, qualification requires exact equality and a replayed definition digest. */
  readonly checkId?: string;
  readonly cwd?: string;
  readonly display?: string;
  readonly branch?: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly definition?: GoalCheckDefinitionFields;
}
export interface Qualification {
  readonly qualified: boolean;
  readonly reasons: readonly string[];
  /** True only for a qualified "test" check: build and lint never discharge a test obligation. */
  readonly satisfiesTestObligation: boolean;
}

export const QUALIFICATION_REASONS: readonly string[] = Object.freeze([
  "ATTEMPT_MISMATCH", "BRANCH_MISMATCH", "CANCELLED", "CANDIDATE_MISMATCH", "CHECK_ID_MISMATCH", "CLEANUP_INCOMPLETE",
  "COUNTS_MISSING", "COUNT_INCONSISTENT", "CWD_MISMATCH", "CWD_OUTSIDE_WORKTREE", "DECODE_ERROR", "DEFINITION_DRIFT",
  "DEFINITION_DIGEST_MISMATCH", "DEFINITION_UNBOUND", "DELIVERABLE_CHANGED", "DELIVERABLE_UNBOUND", "DISPLAY_MISMATCH",
  "ENFORCEMENT_NOT_APPLIED", "EXIT_NONZERO", "EXIT_UNKNOWN", "EXPECTATION_INVALID", "FAILURE_KIND_PRESENT", "FILTERED",
  "FILTERING_UNKNOWN", "GOAL_MISMATCH", "HEAD_MISMATCH", "INVALID_EVIDENCE", "MATERIAL_CHANGED", "MATERIAL_STALE",
  "NOOP_COMMAND", "NO_EVIDENCE", "NO_PASSING_TESTS", "PLAN_MISMATCH", "POLICY_MISMATCH", "REPO_MISMATCH",
  "REQUIREMENT_UNCOVERED", "SCOPE_MISMATCH", "SESSION_MISMATCH", "SIGNALED", "SKIPPED_OVER_POLICY", "SPAWN_ERROR",
  "STALE_TREE", "STATUS_NOT_PASSED", "TESTS_FAILED", "TIMED_OUT", "TRUNCATED_REPORT", "TURN_MISMATCH",
]);

interface Expect {
  readonly kind: CheckKind;
  readonly definitionDigest: string;
  readonly currentTreeHash: string;
  readonly currentMaterialHash: string;
  readonly candidateId: string;
  readonly requirementIds: readonly string[];
  readonly scopeRevision: number;
  readonly goalId: string;
  readonly attemptId: string;
  readonly planDigest: string;
  readonly policyDigest: string;
  readonly repoId: string;
  readonly head: string;
  readonly worktreeRoot: string;
  readonly maxSkipped: number;
  readonly checkId?: string;
  readonly cwd?: string;
  readonly display?: string;
  readonly branch?: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly definition?: GoalCheckDefinitionFields;
}

const EXPECTATION_KEYS = [
  "kind", "definitionDigest", "currentTreeHash", "currentMaterialHash", "candidateId", "requirementIds", "scopeRevision",
  "goalId", "attemptId", "planDigest", "policyDigest", "repoId", "head", "worktreeRoot", "maxSkipped",
  "checkId", "cwd", "display", "branch", "sessionId", "turn", "definition",
] as const;

/** Reads each known own data property exactly once; an accessor makes the whole object untrusted. */
function dataFields(raw: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!plainObject(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(raw, k);
    if (!d) continue;
    if (!("value" in d)) return undefined;
    out[k] = d.value;
  }
  return out;
}

/** Copies 1..64 well-formed ids out of a dense array of data properties; the caller's array is never read again. */
function copyIds(v: unknown): string[] | undefined {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_REQUIREMENT_IDS || Object.keys(v).length !== v.length) return undefined;
  const out: string[] = [];
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (!d || !("value" in d) || typeof d.value !== "string" || !ID_RE.test(d.value)) return undefined;
    out.push(d.value);
  }
  return out;
}

/** Absolute, "/"-separated, no empty, "." or ".." segment, no backslash, no trailing slash except the root itself. */
function normalizedAbsolute(v: string): boolean {
  if (v.length > 4096 || !v.startsWith("/") || v.includes("\\") || CONTROL.test(v)) return false;
  return v === "/" || v.slice(1).split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function insideWorktree(cwd: string, root: string): boolean {
  if (!normalizedAbsolute(cwd)) return false;
  return cwd === root || root === "/" || cwd.startsWith(`${root}/`);
}

const isString = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);

const DEFINITION_COMMAND_CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;
const DEFINITION_CWD_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function safeDefinitionCwd(value: unknown): value is string {
  if (value === ".") return true;
  if (typeof value !== "string" || value.length > 512 || /[\\:]/.test(value) || DEFINITION_CWD_CONTROL.test(value)) return false;
  return value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".." && part !== ".git" && part !== ".nexus");
}

function copyDefinition(raw: unknown): GoalCheckDefinitionFields | undefined {
  if (!plainObject(raw)) return undefined;
  const f = dataFields(raw, ["id", "kind", "command", "cwd", "requirement", "requirementIds", "timeoutMs", "authority", "profileDigest"]);
  if (!f) return undefined;
  const ids = copyIds(f["requirementIds"]);
  if (!isString(f["id"], ID_RE) || ids === undefined) return undefined;
  if (f["kind"] !== "test" && f["kind"] !== "build" && f["kind"] !== "lint") return undefined;
  if (typeof f["command"] !== "string" || !f["command"].trim() || Buffer.byteLength(f["command"], "utf8") > 4096 || DEFINITION_COMMAND_CONTROL.test(f["command"])) return undefined;
  if (!safeDefinitionCwd(f["cwd"])) return undefined;
  if (f["requirement"] !== "required" && f["requirement"] !== "advisory") return undefined;
  if (!isCount(f["timeoutMs"]) || f["timeoutMs"] < 1 || f["timeoutMs"] > 3_600_000) return undefined;
  if (f["authority"] !== "operator" && f["authority"] !== "approved-profile") return undefined;
  if (f["authority"] === "approved-profile" && !isString(f["profileDigest"], SHA256_RE)) return undefined;
  if (f["authority"] === "operator" && f["profileDigest"] !== null) return undefined;
  return {
    id: f["id"],
    kind: f["kind"],
    command: f["command"],
    cwd: f["cwd"],
    requirement: f["requirement"],
    requirementIds: ids,
    timeoutMs: f["timeoutMs"],
    authority: f["authority"],
    profileDigest: f["profileDigest"] as string | null,
  };
}

function parseExpectation(raw: unknown): Expect | undefined {
  const f = dataFields(raw, EXPECTATION_KEYS);
  if (!f) return undefined;
  const ids = copyIds(f["requirementIds"]);
  const maxSkipped = "maxSkipped" in f ? f["maxSkipped"] : 0;
  const optional: { checkId?: string; cwd?: string; display?: string; branch?: string; sessionId?: string; turn?: number; definition?: GoalCheckDefinitionFields } = {};
  if ("checkId" in f) { if (!isString(f["checkId"], ID_RE)) return undefined; optional.checkId = f["checkId"]; }
  if ("cwd" in f) { if (typeof f["cwd"] !== "string" || !f["cwd"] || f["cwd"].length > 4096) return undefined; optional.cwd = f["cwd"]; }
  if ("display" in f) { if (typeof f["display"] !== "string" || f["display"].length > 4096) return undefined; optional.display = f["display"]; }
  if ("branch" in f) { if (typeof f["branch"] !== "string" || !f["branch"] || f["branch"].length > 256) return undefined; optional.branch = f["branch"]; }
  if ("sessionId" in f) { if (!isString(f["sessionId"], ID_RE)) return undefined; optional.sessionId = f["sessionId"]; }
  if ("turn" in f) { if (!isCount(f["turn"])) return undefined; optional.turn = f["turn"]; }
  if ("definition" in f) {
    const definition = copyDefinition(f["definition"]);
    if (!definition) return undefined;
    optional.definition = definition;
  }
  const valid =
    (f["kind"] === "test" || f["kind"] === "build" || f["kind"] === "lint") && ids !== undefined
    && isString(f["definitionDigest"], SHA256_RE) && isString(f["currentMaterialHash"], SHA256_RE)
    && isString(f["planDigest"], SHA256_RE) && isString(f["policyDigest"], SHA256_RE)
    && isString(f["currentTreeHash"], GIT_ID_RE) && isString(f["head"], GIT_ID_RE)
    && isString(f["candidateId"], ID_RE) && isString(f["goalId"], ID_RE) && isString(f["attemptId"], ID_RE)
    && isString(f["repoId"], ID_RE) && isCount(f["scopeRevision"]) && isCount(maxSkipped)
    && typeof f["worktreeRoot"] === "string" && normalizedAbsolute(f["worktreeRoot"]);
  return valid ? ({ ...f, ...optional, requirementIds: ids, maxSkipped } as unknown as Expect) : undefined;
}

function processReasons(e: GoalCheckEvidence): string[] {
  const p = e.process;
  const out: string[] = [];
  if (p.exitCode === null) out.push("EXIT_UNKNOWN");
  else if (p.exitCode !== 0) out.push("EXIT_NONZERO");
  if (p.signal !== null) out.push("SIGNALED");
  if (p.timedOut) out.push("TIMED_OUT");
  if (p.cancelled) out.push("CANCELLED");
  if (p.spawnError !== null) out.push("SPAWN_ERROR");
  if (p.cleanup !== "complete") out.push("CLEANUP_INCOMPLETE");
  if (p.enforcement !== "enforced") out.push("ENFORCEMENT_NOT_APPLIED");
  if (e.verdict.status !== "PASSED") out.push("STATUS_NOT_PASSED");
  if (e.verdict.failureKind !== null) out.push("FAILURE_KIND_PRESENT");
  if (e.streams.stdout.decodeError || e.streams.stderr.decodeError) out.push("DECODE_ERROR");
  if (e.identity.display.trim() === "") out.push("NOOP_COMMAND");
  return out;
}

function bindingReasons(e: GoalCheckEvidence, x: Expect): string[] {
  const { identity: i, candidate: k, verdict: v } = e;
  const checks: Array<readonly [boolean, string]> = [
    [i.definitionDigest !== x.definitionDigest, "DEFINITION_DRIFT"],
    [k.treeAfter !== x.currentTreeHash, "STALE_TREE"],
    [k.treeBefore !== k.treeAfter, "DELIVERABLE_CHANGED"],
    [k.materialHashBefore !== k.materialHashAfter, "MATERIAL_CHANGED"],
    [k.materialHashAfter !== x.currentMaterialHash, "MATERIAL_STALE"],
    [k.candidateId !== x.candidateId, "CANDIDATE_MISMATCH"],
    [k.scopeRevision !== x.scopeRevision, "SCOPE_MISMATCH"],
    [i.goalId !== x.goalId, "GOAL_MISMATCH"],
    [i.attemptId !== x.attemptId, "ATTEMPT_MISMATCH"],
    [i.planDigest !== x.planDigest, "PLAN_MISMATCH"],
    [i.policyDigest !== x.policyDigest, "POLICY_MISMATCH"],
    [k.repoId !== x.repoId, "REPO_MISMATCH"],
    [k.head !== x.head, "HEAD_MISMATCH"],
    [x.branch !== undefined && k.branch !== x.branch, "BRANCH_MISMATCH"],
    [x.sessionId !== undefined && i.sessionId !== x.sessionId, "SESSION_MISMATCH"],
    [x.turn !== undefined && i.turn !== x.turn, "TURN_MISMATCH"],
    [x.checkId !== undefined && i.checkId !== x.checkId, "CHECK_ID_MISMATCH"],
    [x.cwd !== undefined && i.cwd !== x.cwd, "CWD_MISMATCH"],
    [x.display !== undefined && i.display !== x.display, "DISPLAY_MISMATCH"],
    [!insideWorktree(i.cwd, x.worktreeRoot), "CWD_OUTSIDE_WORKTREE"],
    [!x.requirementIds.every((r) => i.requirementIds.includes(r)), "REQUIREMENT_UNCOVERED"],
    [!v.definitionBound, "DEFINITION_UNBOUND"],
    [!v.deliverableBound, "DELIVERABLE_UNBOUND"],
  ];
  if (x.definition) {
    const expectedDigest = goalCheckDefinitionDigest(x.definition);
    checks.push([expectedDigest !== x.definitionDigest || expectedDigest !== i.definitionDigest, "DEFINITION_DIGEST_MISMATCH"]);
    checks.push([i.checkId !== x.definition.id, "CHECK_ID_MISMATCH"]);
    if (x.kind !== x.definition.kind) checks.push([true, "DEFINITION_DRIFT"]);
    const expectedIds = x.definition.requirementIds;
    if (expectedIds.length !== i.requirementIds.length || !expectedIds.every((r) => i.requirementIds.includes(r))) checks.push([true, "REQUIREMENT_UNCOVERED"]);
  }
  return checks.filter(([hit]) => hit).map(([, code]) => code);
}

function countReasons(v: GoalCheckEvidence["verdict"], maxSkipped: number): string[] {
  const { executed, passed, failed, skipped } = v;
  if (executed === null || passed === null || failed === null || skipped === null) return ["COUNTS_MISSING"];
  const out: string[] = [];
  if (executed === 0) out.push("NOOP_COMMAND");
  if (passed + failed + skipped !== executed) out.push("COUNT_INCONSISTENT");
  if (failed > 0) out.push("TESTS_FAILED");
  if (executed > 0 && passed === 0) out.push("NO_PASSING_TESTS");
  if (skipped > maxSkipped) out.push("SKIPPED_OVER_POLICY");
  return out;
}

function testReasons(e: GoalCheckEvidence, x: Expect): string[] {
  const out = countReasons(e.verdict, x.maxSkipped);
  if (e.streams.stdout.captureTruncated || e.streams.stderr.captureTruncated) out.push("TRUNCATED_REPORT");
  if (e.verdict.filtering === true) out.push("FILTERED");
  else if (e.verdict.filtering === null) out.push("FILTERING_UNKNOWN");
  return out;
}

function evidenceReasons(evidence: unknown): { reasons: string[]; evidence?: GoalCheckEvidence } {
  if (evidence === undefined || evidence === null) return { reasons: ["NO_EVIDENCE"] };
  const v = validateGoalCheckEvidence(evidence);
  return v.ok ? { reasons: [], evidence: v.evidence } : { reasons: ["INVALID_EVIDENCE"] };
}

export function qualifyCheck(evidence: GoalCheckEvidence | null | undefined, expectation: CheckExpectation): Qualification {
  let x: Expect | undefined;
  try {
    x = parseExpectation(expectation);
  } catch {
    x = undefined;
  }
  const found = evidenceReasons(evidence);
  const reasons = new Set(found.reasons);
  if (!x) reasons.add("EXPECTATION_INVALID");
  if (x && found.evidence) {
    const rules = [...processReasons(found.evidence), ...bindingReasons(found.evidence, x)];
    if (x.kind === "test") rules.push(...testReasons(found.evidence, x));
    rules.forEach((r) => reasons.add(r));
  }
  const qualified = reasons.size === 0;
  return deepFreeze({ qualified, reasons: [...reasons].sort(), satisfiesTestObligation: qualified && x?.kind === "test" });
}

// ------------------------------------------------------------------ serial plan

export type PlanOutcome = "PASSED" | "FAILED" | "INCOMPLETE" | "NOT_RUN";
export interface PlanItem {
  readonly ordinal: number;
  readonly checkId: string;
  readonly requirement: "required" | "advisory";
  readonly outcome: PlanOutcome;
}
export interface PlanViolation { readonly index: number; readonly code: string }
export interface SerialPlanResult {
  readonly verdict: "PASSED" | "FAILED" | "INCOMPLETE";
  /** Index of the first required check that did not pass (FAILED or INCOMPLETE), else null. */
  readonly firstFailureIndex: number | null;
  readonly valid: boolean;
  readonly violations: readonly PlanViolation[];
}

export const SERIAL_PLAN_VIOLATIONS: readonly string[] = Object.freeze([
  "BAD_INPUT", "BAD_ITEM", "DUPLICATE_CHECK_ID", "EMPTY_PLAN", "NOT_RUN_WITHOUT_FAILURE", "NO_REQUIRED_CHECK",
  "ORDINAL_DUPLICATE", "ORDINAL_GAP", "ORDINAL_INVALID", "ORDINAL_OUT_OF_ORDER", "RAN_AFTER_FAILURE", "TOO_MANY_CHECKS",
]);

const MAX_PLAN_CHECKS = 256;
const OUTCOMES: readonly unknown[] = ["PASSED", "FAILED", "INCOMPLETE", "NOT_RUN"];

interface PlanState {
  expected: number;
  readonly ordinals: Set<number>;
  readonly ids: Set<string>;
  readonly violations: PlanViolation[];
  stop: { index: number; outcome: PlanOutcome } | null;
  requiredSeen: number;
}

/** Copies the four known fields out of data properties; accessors and foreign shapes are bad items. */
function readItem(raw: unknown): PlanItem | undefined {
  const f = dataFields(raw, ["ordinal", "checkId", "requirement", "outcome"]);
  if (!f) return undefined;
  const { ordinal, checkId, requirement, outcome } = f;
  const ok =
    typeof ordinal === "number" && typeof checkId === "string" && ID_RE.test(checkId)
    && (requirement === "required" || requirement === "advisory") && OUTCOMES.includes(outcome);
  return ok ? { ordinal, checkId, requirement, outcome } as PlanItem : undefined;
}

function checkOrdinal(s: PlanState, item: PlanItem, index: number): void {
  const flag = (code: string) => s.violations.push({ index, code });
  const n = item.ordinal;
  if (!Number.isSafeInteger(n) || n < 0 || Object.is(n, -0)) return void flag("ORDINAL_INVALID");
  if (s.ordinals.has(n)) return void flag("ORDINAL_DUPLICATE");
  if (n < s.expected) flag("ORDINAL_OUT_OF_ORDER");
  else if (n > s.expected) flag("ORDINAL_GAP");
  s.ordinals.add(n);
  s.expected = Math.max(s.expected, n + 1);
}

function checkOutcome(s: PlanState, item: PlanItem, index: number): void {
  if (item.requirement === "advisory") return;
  s.requiredSeen++;
  if (s.stop) {
    if (item.outcome !== "NOT_RUN") s.violations.push({ index, code: "RAN_AFTER_FAILURE" });
  } else if (item.outcome === "FAILED" || item.outcome === "INCOMPLETE") {
    s.stop = { index, outcome: item.outcome };
  } else if (item.outcome === "NOT_RUN") {
    s.violations.push({ index, code: "NOT_RUN_WITHOUT_FAILURE" });
  }
}

function planFailure(code: string): SerialPlanResult {
  return deepFreeze({ verdict: "INCOMPLETE" as const, firstFailureIndex: null, valid: false, violations: [{ index: -1, code }] });
}

const STRUCTURAL = new Set([
  "BAD_ITEM", "ORDINAL_GAP", "ORDINAL_DUPLICATE", "DUPLICATE_CHECK_ID", "ORDINAL_OUT_OF_ORDER", "ORDINAL_INVALID",
]);

/** A malformed plan up to and including the stopping check cannot establish that this check was the first failure. */
function stopIsTrustworthy(s: PlanState, stop: { index: number }): boolean {
  return !s.violations.some((v) => STRUCTURAL.has(v.code) && v.index <= stop.index);
}

function planVerdict(s: PlanState): SerialPlanResult["verdict"] {
  if (s.stop) return s.stop.outcome === "FAILED" && stopIsTrustworthy(s, s.stop) ? "FAILED" : "INCOMPLETE";
  if (s.violations.length > 0) return "INCOMPLETE";
  if (s.requiredSeen === 0) {
    s.violations.push({ index: -1, code: "NO_REQUIRED_CHECK" });
    return "INCOMPLETE";
  }
  return "PASSED";
}

export function compareSerialPlan(results: readonly PlanItem[]): SerialPlanResult {
  const raw: unknown = results;
  if (!Array.isArray(raw)) return planFailure("BAD_INPUT");
  if (raw.length === 0) return planFailure("EMPTY_PLAN");
  if (raw.length > MAX_PLAN_CHECKS) return planFailure("TOO_MANY_CHECKS");
  const s: PlanState = { expected: 0, ordinals: new Set(), ids: new Set(), violations: [], stop: null, requiredSeen: 0 };
  try {
    for (let index = 0; index < raw.length; index++) {
      const item = readItem(raw[index]);
      if (!item) {
        s.violations.push({ index, code: "BAD_ITEM" });
        continue;
      }
      if (s.ids.has(item.checkId)) s.violations.push({ index, code: "DUPLICATE_CHECK_ID" });
      s.ids.add(item.checkId);
      checkOrdinal(s, item, index);
      checkOutcome(s, item, index);
    }
  } catch {
    return planFailure("BAD_INPUT");
  }
  const verdict = planVerdict(s);
  return deepFreeze({ verdict, firstFailureIndex: s.stop?.index ?? null, valid: s.violations.length === 0, violations: s.violations });
}

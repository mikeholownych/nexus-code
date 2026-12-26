/** memory_v1 wire validation only. A decoded record confers no trust or admission rights. */
const limits = { user: 4096, project: 16384, working: 4096, digest: 1536, candidate: 2048 } as const;
export type MemoryKind = keyof typeof limits;

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("invalid memory record");
}
/** Format/bidi controls and Unicode tag characters are never legitimate memory text; ZWJ/ZWNJ are allowed joiners. */
export function containsHiddenFormat(value: string): boolean {
  return /[\p{Cf}\u{E0000}-\u{E007F}]/u.test(value.replace(/[\u200C\u200D]/gu, ""));
}
function text(value: unknown): string {
  // Match Rust str::trim and char::is_control, including C1. Reject lone UTF-16 surrogates and hidden formatting.
  check(typeof value === "string" && value.length <= limits.project &&
    /\P{White_Space}/u.test(value) && !/[\p{Cc}\p{Cs}]/u.test(value) && !containsHiddenFormat(value));
  return value;
}
function statement(value: unknown): string {
  const s = text(value);
  check([...s].length <= 400);
  return s;
}
function id(value: unknown): string {
  const s = text(value);
  check(/^[A-Za-z0-9_-]{1,128}$/.test(s));
  return s;
}
function session(value: unknown): string {
  const s = id(value);
  check(!/^(CON|NUL|AUX|PRN|COM[1-9]|LPT[1-9])$/i.test(s));
  return s;
}
function timestamp(value: unknown): string {
  const s = text(value);
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s));
  const ms = Date.parse(s);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === s);
  return s;
}
function relative(value: unknown): string {
  const s = text(value);
  check(!s.includes("\\") && !/^[a-z]:/i.test(s) &&
    s.split("/").every(part => part !== "" && part !== "." && part !== ".."));
  return s;
}
function glob(value: unknown): string {
  const s = relative(value);
  check(Buffer.byteLength(s) <= 512 && !s.startsWith("!") && !/[\u2028\u2029[\]{}()]/u.test(s) &&
    s.split("/").every(part => part === "**" || !part.includes("**")));
  return s;
}
function list(parse: typeof text, max: number = limits.project, unique = true) {
  return (value: unknown): string[] => {
    check(Array.isArray(value) && value.length <= max);
    const result: string[] = [];
    let bytes = 0;
    for (let i = 0; i < value.length; i++) {
      const item = parse(value[i]);
      bytes += Buffer.byteLength(item);
      check(bytes <= limits.project);
      result.push(item);
    }
    check(!unique || new Set(result).size === result.length);
    return result;
  };
}
function scopes(value: unknown): string[] {
  const paths = list(glob, 64)(value);
  for (let i = 1; i < paths.length; i++) {
    check(Buffer.compare(Buffer.from(paths[i - 1]), Buffer.from(paths[i])) < 0);
  }
  return paths;
}
function uint(value: unknown): number {
  check(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff);
  return value;
}
function confidence(value: unknown): number {
  check(typeof value === "number" && value >= 0 && value <= 1);
  return value;
}
function boolean(value: unknown): boolean {
  check(typeof value === "boolean");
  return value;
}
function choice<T extends string>(...allowed: T[]) {
  return (value: unknown): T => {
    check(typeof value === "string" && allowed.some(item => item === value));
    return value as T;
  };
}
const nullable = (parse: typeof text) => (value: unknown) => value === null ? null : parse(value);
const category = choice("architecture", "build_env", "user_correction", "invariant", "pitfall");

// Construct fresh objects in the Serde declaration order, independent of the caller's key order.
function record<S extends Record<string, (value: unknown) => unknown>>(schema: S) {
  const keys = Object.keys(schema);
  return (input: unknown): { [K in keyof S]: ReturnType<S[K]> } => {
    check(input !== null && typeof input === "object" && !Array.isArray(input));
    check(Object.keys(input).length === keys.length);
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      check(Object.hasOwn(input, key));
      out[key] = schema[key]((input as Record<string, unknown>)[key]);
    }
    return out as { [K in keyof S]: ReturnType<S[K]> };
  };
}
const fact = record({
  id, category, scope_paths: scopes, statement, source: choice("user_explicit", "verified_fix", "subagent_distilled"),
  confidence, pinned: boolean, tokens: uint, created_at: timestamp, last_used_at: timestamp,
  use_count: uint, supersedes: nullable(id),
});
const working = record({
  session_id: session, active_goal: nullable(text), modified_files: list(relative, 15),
  verified_invariants: list(id), failed_attempts: list(text, 5, false), next_step: nullable(text), tokens: uint,
});
const digestFields = {
  session_id: session, timestamp, branch: nullable(text), summary: text,
  touched_paths: list(relative), promoted_fact_ids: list(id), tokens: uint,
};
const legacyDigest = record(digestFields);
const boundDigest = record({ ...digestFields, store_id: (value: unknown) => {
  const s = text(value);
  check(/^[a-f0-9]{64}$/.test(s));
  return s;
} });
const digest = (input: unknown): ReturnType<typeof legacyDigest> & { store_id?: string } => {
  if (input !== null && typeof input === "object" && !Array.isArray(input) && Object.hasOwn(input, "store_id")) {
    return boundDigest(input);
  }
  return legacyDigest(input);
};
const candidate = record({
  child_id: id, attempt_id: id, snapshot_id: id, category, scope_paths: scopes,
  statement, evidence_ref: text, confidence,
});

export type MemoryFact = ReturnType<typeof fact>;
export type WorkingState = ReturnType<typeof working>;
export type SessionDigest = ReturnType<typeof digest>;
export type MemoryCandidate = ReturnType<typeof candidate>;
export interface MemoryRecords {
  user: MemoryFact[];
  project: MemoryFact[];
  working: WorkingState;
  digest: SessionDigest;
  candidate: MemoryCandidate;
}

export function encodeMemory<K extends MemoryKind>(kind: K, value: MemoryRecords[K]): Buffer {
  const cap = limits[kind];
  check(typeof cap === "number");
  if (kind === "project" || kind === "user") {
    check(Array.isArray(value) && value.length <= cap);
    const seen = new Set<string>();
    const lines: Buffer[] = [];
    let size = 0;
    for (const input of value) {
      const item = fact(input);
      check(item.created_at <= item.last_used_at && item.supersedes !== item.id && !seen.has(item.id));
      check(kind !== "user" || item.source === "user_explicit");
      seen.add(item.id);
      const line = Buffer.from(JSON.stringify(item) + "\n");
      size += line.length;
      check(size <= cap);
      lines.push(line);
    }
    return Buffer.concat(lines, size);
  }
  const item = kind === "working" ? working(value) : kind === "digest" ? digest(value) : candidate(value);
  const bytes = Buffer.from(JSON.stringify(item) + "\n");
  check(bytes.length <= cap);
  return bytes;
}

export function decodeMemory<K extends MemoryKind>(kind: K, bytes: Uint8Array): MemoryRecords[K] {
  check(bytes instanceof Uint8Array && bytes.byteLength <= limits[kind]);
  const wire = Buffer.from(bytes);
  let parsed: MemoryRecords[K];
  try {
    const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(wire);
    if (kind === "user" || kind === "project") {
      check(!source || source.endsWith("\n"));
      parsed = (source ? source.slice(0, -1).split("\n").map(line => JSON.parse(line)) : []) as MemoryRecords[K];
    } else {
      parsed = JSON.parse(source);
    }
  } catch {
    // Native parse diagnostics can include private record contents.
    throw new Error("invalid memory record");
  }
  // Validation plus byte equality rejects repeated keys, noncanonical numbers, BOM and extra whitespace.
  check(encodeMemory(kind, parsed).equals(wire));
  return parsed;
}

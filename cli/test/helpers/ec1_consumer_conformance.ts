import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validateAgainstJsonSchema } from "../../src/core/json_schema.js";

// Local test inventory identifiers. These are not EC-1 messages or error codes.
export const REQUIRED_SCENARIOS = [
  "version-incompatible", "required-feature-unknown", "unauthorized",
  "stale-capability", "resource-policy-mismatch", "same-key-duplicate",
  "changed-key-payload", "lost-submit-reply", "worker-restart",
  "expired-lease", "stale-lease", "cancel-before-submit",
  "cancel-during-admission", "lost-cancel-ack", "cancel-restart",
  "stale-cancel", "duplicate-cancel", "cancel-after-completion",
  "retention-unknown", "receipt-tamper", "wrong-candidate",
  "cross-session-artifact", "read-only-violation", "output-truncation",
] as const;

type RecordValue = Record<string, unknown>;
type Result = { status: "PASSED" | "FAILED" | "BLOCKED"; reason?: string };
type Bundle = {
  manifestBytes: Uint8Array;
  files: ReadonlyMap<string, Uint8Array>;
  pin: { repository: string; revision: string; sha256: string };
};
type Adapters = {
  encodeCanonical?: (value: unknown) => Uint8Array;
  openScenario?: (id: string, initialState: unknown, fault: unknown) => {
    invoke: (operation: string, input: unknown) => unknown;
    snapshot: () => { state: unknown; effects: unknown };
    close: () => void;
  };
};

class Unsupported extends Error {}
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const record = (v: unknown): v is RecordValue =>
  v !== null && typeof v === "object" && !Array.isArray(v);
function demand(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid or mismatched fixture bundle");
}
function keys(value: unknown, allowed: string[]): asserts value is RecordValue {
  demand(record(value) && Object.keys(value).every(k => allowed.includes(k)));
}
const hexDigest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const identifier = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(v);
const safePath = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 200 && /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.json$/.test(v);

// JSON.parse accepts duplicate keys. Reject them in pinned fixture data so
// different parsers cannot disagree about the meaning of a case.
function parseJson(data: Uint8Array): unknown {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(data);
  const value: unknown = JSON.parse(source, (_key, item: unknown) => {
    if (typeof item === "number") {
      demand(Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item)));
    }
    return item;
  });
  const tokens = source.match(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:]+/g) ?? [];
  let i = 0;
  function scan(depth: number): void {
    demand(depth <= 64 && i < tokens.length);
    const token = tokens[i++];
    // A nonzero JSON number must not silently underflow to zero.
    if (/^-?[0-9]/.test(token) && Number(token) === 0) {
      demand(!/[1-9]/.test(token.split(/[eE]/, 1)[0]));
    }
    if (token === "{") {
      const seen = new Set<string>();
      if (tokens[i] === "}") { i++; return; }
      for (;;) {
        const key: unknown = JSON.parse(tokens[i++]);
        demand(typeof key === "string" && !seen.has(key) && tokens[i++] === ":");
        seen.add(key);
        scan(depth + 1);
        if (tokens[i++] === "}") return;
      }
    }
    if (token === "[") {
      if (tokens[i] === "]") { i++; return; }
      for (;;) {
        scan(depth + 1);
        if (tokens[i++] === "]") return;
      }
    }
  }
  scan(0);
  demand(i === tokens.length);
  return value;
}

// The existing tool validator supports a subset of JSON Schema. Admit only
// keywords whose semantics it enforces here. Other schemas need a separately
// qualified validator before a real contract can pass.
function supportedSchema(schema: unknown, depth = 0): void {
  if (depth > 16 || !record(schema) || typeof schema.type !== "string") throw new Unsupported();
  const type = schema.type;
  const allowed = type === "object" ? ["type", "properties", "required", "additionalProperties"]
    : type === "array" ? ["type", "items", "minItems", "maxItems"]
    : type === "integer" || type === "number" ? ["type", "minimum", "maximum"]
    : type === "string" || type === "boolean" ? ["type"] : undefined;
  if (!allowed || Object.keys(schema).some(k => !allowed.includes(k))) throw new Unsupported();
  if (type === "object") {
    if (!record(schema.properties) || typeof schema.additionalProperties !== "boolean" ||
        !Array.isArray(schema.required) || new Set(schema.required).size !== schema.required.length) throw new Unsupported();
    for (const key of Object.keys(schema.properties)) {
      if (key in Object.prototype || key === "prototype") throw new Unsupported();
      supportedSchema(schema.properties[key], depth + 1);
    }
    if (schema.required.some(k => typeof k !== "string" || !Object.hasOwn(schema.properties as object, k))) throw new Unsupported();
  }
  if (type === "array") {
    supportedSchema(schema.items, depth + 1);
    for (const k of ["minItems", "maxItems"]) {
      if (schema[k] !== undefined && (!Number.isSafeInteger(schema[k]) || (schema[k] as number) < 0)) throw new Unsupported();
    }
  }
  if (type === "integer" || type === "number") {
    for (const k of ["minimum", "maximum"]) {
      if (schema[k] !== undefined && (typeof schema[k] !== "number" || !Number.isFinite(schema[k]))) throw new Unsupported();
    }
  }
}

/** Offline fixture tooling only. The caller supplies an independently approved
 * pin and adapters. This function never establishes provider qualification. */
export function checkConsumerBundle(bundle: Bundle, adapters: Adapters): Result {
  try {
    demand(/^[a-z0-9.-]+\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/.test(bundle.pin.repository) &&
      /^[a-f0-9]{40}$/.test(bundle.pin.revision) && hexDigest(bundle.pin.sha256));
    demand(bundle.manifestBytes.byteLength <= 1024 * 1024);
    const manifestBytes = Buffer.from(bundle.manifestBytes);
    demand(hash(manifestBytes) === bundle.pin.sha256);
    const manifest = parseJson(manifestBytes);
    keys(manifest, ["format", "repository", "revision", "files"]);
    demand(manifest.format === "nexus.ec1-consumer-fixtures.v1" && manifest.repository === bundle.pin.repository &&
      manifest.revision === bundle.pin.revision);
    demand(Array.isArray(manifest.files) && manifest.files.length > 0 && manifest.files.length <= 128);
    demand(bundle.files.size === manifest.files.length);
    const documents = new Map<string, { kind: string; value: unknown }>();
    let total = 0;
    // Authenticate the whole inventory before interpreting any fixture.
    const entries: Array<{ path: string; kind: string; bytes: Uint8Array }> = [];
    const paths = new Set<string>();
    for (const item of manifest.files) {
      keys(item, ["path", "sha256", "kind"]);
      demand(safePath(item.path) && hexDigest(item.sha256) &&
        typeof item.kind === "string" && ["schema", "cases", "vectors", "scenarios"].includes(item.kind));
      demand(!paths.has(item.path));
      paths.add(item.path);
      const source = bundle.files.get(item.path);
      demand(source && source.byteLength <= 1024 * 1024);
      const bytes = Buffer.from(source);
      demand(hash(bytes) === item.sha256);
      total += bytes.byteLength;
      demand(total <= 8 * 1024 * 1024);
      entries.push({ path: item.path, kind: item.kind, bytes });
    }
    for (const entry of entries) documents.set(entry.path, { kind: entry.kind, value: parseJson(entry.bytes) });
    const schemas = new Map<string, unknown>();
    for (const [path, doc] of documents) {
      if (doc.kind === "schema") {
        supportedSchema(doc.value);
        schemas.set(path, doc.value);
      }
    }
    demand(schemas.size > 0);
    function collection(kind: string): unknown[] {
      const matches = [...documents.values()].filter(d => d.kind === kind);
      demand(matches.length === 1 && Array.isArray(matches[0].value));
      return matches[0].value;
    }
    const cases = collection("cases");
    const vectors = collection("vectors");
    const scenarios = collection("scenarios");
    const caseIds = new Set<string>();
    const coverage = new Map<string, Set<boolean>>();
    for (const c of cases) {
      keys(c, ["id", "schema", "value", "valid"]);
      demand(identifier(c.id) && !caseIds.has(c.id) && typeof c.schema === "string" &&
        schemas.has(c.schema) && typeof c.valid === "boolean" && Object.hasOwn(c, "value"));
      caseIds.add(c.id);
      const actual = validateAgainstJsonSchema(schemas.get(c.schema), c.value).valid;
      demand(actual === c.valid);
      const outcomes = coverage.get(c.schema) ?? new Set<boolean>();
      outcomes.add(actual);
      coverage.set(c.schema, outcomes);
    }
    const vectorIds = new Set<string>();
    for (const v of vectors) {
      keys(v, ["id", "value", "utf8Hex", "sha256"]);
      demand(identifier(v.id) && !vectorIds.has(v.id) && Object.hasOwn(v, "value") &&
        typeof v.utf8Hex === "string" && /^(?:[a-f0-9]{2})+$/.test(v.utf8Hex) && hexDigest(v.sha256));
      vectorIds.add(v.id);
      demand(hash(Buffer.from(v.utf8Hex, "hex")) === v.sha256);
    }
    const scenarioIds = new Set<string>();
    for (const s of scenarios) {
      keys(s, ["id", "initialState", "fault", "steps", "finalState", "effects"]);
      demand(identifier(s.id) && !scenarioIds.has(s.id) && Object.hasOwn(s, "initialState") &&
        Object.hasOwn(s, "fault") && Object.hasOwn(s, "finalState") && Object.hasOwn(s, "effects") &&
        Array.isArray(s.steps) && s.steps.length > 0 && s.steps.length <= 64);
      for (const step of s.steps) {
        keys(step, ["operation", "input", "expected"]);
        demand(identifier(step.operation) && Object.hasOwn(step, "input") && Object.hasOwn(step, "expected"));
      }
      scenarioIds.add(s.id);
    }
    if ([...schemas.keys()].some(k => coverage.get(k)?.size !== 2) || !vectors.length ||
        REQUIRED_SCENARIOS.some(id => !scenarioIds.has(id)) ||
        [...scenarioIds].some(id => !(REQUIRED_SCENARIOS as readonly string[]).includes(id)) ||
        !adapters.encodeCanonical || !adapters.openScenario) throw new Unsupported();
    for (const v of vectors as RecordValue[]) {
      const actual = adapters.encodeCanonical(v.value);
      demand(actual instanceof Uint8Array && Buffer.from(actual).toString("hex") === v.utf8Hex);
    }
    for (const s of scenarios as RecordValue[]) {
      const session = adapters.openScenario(s.id as string, structuredClone(s.initialState), structuredClone(s.fault));
      try {
        for (const step of s.steps as RecordValue[]) {
          const response = session.invoke(step.operation as string, structuredClone(step.input));
          demand(isDeepStrictEqual(response, step.expected));
        }
        const observed = session.snapshot();
        demand(isDeepStrictEqual(observed.state, s.finalState) && isDeepStrictEqual(observed.effects, s.effects));
      } finally {
        session.close();
      }
    }
    return { status: "PASSED" };
  } catch (error) {
    return error instanceof Unsupported
      ? { status: "BLOCKED", reason: "Unsupported schema or incomplete conformance coverage" }
      : { status: "FAILED", reason: "Invalid bundle or conformance mismatch" };
  }
}

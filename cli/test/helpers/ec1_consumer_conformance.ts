import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import { compileConsumerSchemas } from "./ec1_schema_dialect.js";
import { runObservedScenario, type ObservedScenario, type OpenObservedSession } from "./ec1_observed_scenario.js";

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
type Result = { status: "PASSED" | "FAILED" | "BLOCKED"; reason?: string; cleanupReason?: string };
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
class AsyncCleanupUnsupported extends Unsupported {}
class AsyncResponseUnsupported extends Unsupported {}
// Observers receive fixed codes only. Never publish adapter values or rejection details.
const lateFailure = channel("nexus.ec1.late_failure");
function reportLateFailure(stage: "open" | "close" | "late_close" | "response", error: unknown): void {
  // Brand checks do not invoke untrusted getters or inspect the rejection message.
  const suffix = types.isNativeError(error) ? "rejected" : "rejected_non_error";
  lateFailure.publish(`${stage}_${suffix}`);
}
function requireSynchronous(value: unknown, onLateValue?: (value: unknown) => unknown): void {
  if (value !== null && (typeof value === "object" || typeof value === "function") &&
      typeof (value as { then?: unknown }).then === "function") {
    if (onLateValue) {
      void Promise.resolve(value).then(onLateValue, (error) => reportLateFailure("open", error))
        .catch((error) => reportLateFailure("late_close", error));
    } else {
      void Promise.resolve(value).catch((error) => reportLateFailure("response", error));
    }
    throw new AsyncResponseUnsupported();
  }
}
function closeUnexpectedSession(opened: unknown): unknown {
  if (opened !== null && (typeof opened === "object" || typeof opened === "function") &&
      typeof (opened as { close?: unknown }).close === "function")
    return (opened as { close: () => unknown }).close();
  return undefined;
}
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

// Local fixture policy requires decimal values to round-trip through the
// shortest binary64 representation. JCS itself permits numeric rounding.
function decimalIdentity(token: string): string {
  const [mantissa, exponent = "0"] = token.toLowerCase().split("e");
  const negative = mantissa.startsWith("-");
  const [whole, fraction = ""] = (negative ? mantissa.slice(1) : mantissa).split(".");
  let digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const trailing = digits.length - digits.replace(/0+$/, "").length;
  digits = digits.slice(0, digits.length - trailing);
  const scale = Number(exponent) - fraction.length + trailing;
  demand(Number.isSafeInteger(scale));
  return (negative ? "-" : "") + digits + "e" + scale;
}

// JSON.parse accepts duplicate keys. Reject them in pinned fixture data so
// different parsers cannot disagree about the meaning of a case.
export function parseFixtureJson(data: Uint8Array): unknown {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(data);
  const value: unknown = JSON.parse(source, (_key, item: unknown) => {
    if (typeof item === "string") demand(item.isWellFormed());
    if (typeof item === "number") {
      demand(Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item)));
    }
    demand(_key.isWellFormed());
    return item;
  });
  const tokens = source.match(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:]+/g) ?? [];
  let i = 0;
  function scan(depth: number): void {
    demand(depth <= 64 && i < tokens.length);
    const token = tokens[i++];
    if (/^-?[0-9]/.test(token)) {
      demand(decimalIdentity(token) === decimalIdentity(String(Number(token))));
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

// Structural validation is shared by synchronous synthetic tests and the
// bounded asynchronous observer. Neither path establishes provider qualification.
function prepareConsumerBundle(bundle: Bundle, adapters: Pick<Adapters, "encodeCanonical">): RecordValue[] {
    demand(/^[a-z0-9.-]+\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/.test(bundle.pin.repository) &&
      /^[a-f0-9]{40}$/.test(bundle.pin.revision) && hexDigest(bundle.pin.sha256));
    demand(bundle.manifestBytes.byteLength <= 1024 * 1024);
    const manifestBytes = Buffer.from(bundle.manifestBytes);
    demand(hash(manifestBytes) === bundle.pin.sha256);
    const manifest = parseFixtureJson(manifestBytes);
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
    for (const entry of entries) documents.set(entry.path, { kind: entry.kind, value: parseFixtureJson(entry.bytes) });
    const schemas = new Map<string, unknown>();
    for (const [path, doc] of documents) {
      if (doc.kind === "schema") {
        schemas.set(path, doc.value);
      }
    }
    demand(schemas.size > 0);
    let validators: ReturnType<typeof compileConsumerSchemas>;
    try { validators = compileConsumerSchemas(schemas); }
    catch { throw new Unsupported(); }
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
      const actual = Boolean(validators.get(c.schema)!(c.value));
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
        !adapters.encodeCanonical) throw new Unsupported();
    for (const v of vectors as RecordValue[]) {
      const actual = adapters.encodeCanonical(v.value);
      requireSynchronous(actual);
      demand(actual instanceof Uint8Array && Buffer.from(actual).toString("hex") === v.utf8Hex);
    }
    return scenarios as RecordValue[];
}

function bundleFailure(error: unknown): Result {
    if (error instanceof AsyncCleanupUnsupported) return { status: "BLOCKED", reason: "async_cleanup_unsupported" };
    if (error instanceof AsyncResponseUnsupported) return { status: "BLOCKED", reason: "async_response_unsupported" };
    return error instanceof Unsupported
      ? { status: "BLOCKED", reason: "Unsupported schema or incomplete conformance coverage" }
      : { status: "FAILED", reason: "Invalid bundle or conformance mismatch" };
}

/** Offline fixture tooling only. Synthetic adapters qualify the harness alone.
 * Use checkConsumerBundleAsync for adapters that return promises. */
export function checkConsumerBundle(bundle: Bundle, adapters: Adapters): Result {
  try {
    if (!adapters.openScenario) throw new Unsupported();
    const scenarios = prepareConsumerBundle(bundle, adapters);
    for (const s of scenarios as RecordValue[]) {
      const session = adapters.openScenario(s.id as string, structuredClone(s.initialState), structuredClone(s.fault));
      requireSynchronous(session, closeUnexpectedSession);
      let failure: unknown;
      let failed = false;
      try {
        for (const step of s.steps as RecordValue[]) {
          const response = session.invoke(step.operation as string, structuredClone(step.input));
          requireSynchronous(response);
          demand(isDeepStrictEqual(response, step.expected));
        }
        const observed = session.snapshot();
        requireSynchronous(observed);
        demand(isDeepStrictEqual(observed.state, s.finalState) && isDeepStrictEqual(observed.effects, s.effects));
      } catch (error) { failed = true; failure = error; }
      let cleanupReason: string | undefined;
      try {
        const cleanup: unknown = session.close();
        if (cleanup !== null && (typeof cleanup === "object" || typeof cleanup === "function") &&
            typeof (cleanup as { then?: unknown }).then === "function") {
          // Observe a rejection even though this synchronous API cannot await it.
          void Promise.resolve(cleanup).catch((error) => reportLateFailure("close", error));
          cleanupReason = "async_cleanup_unsupported";
        }
      } catch (error) { cleanupReason = error instanceof Error ? "cleanup_failed" : "cleanup_non_error"; }
      if (failed) return { ...bundleFailure(failure), ...(cleanupReason ? { cleanupReason } : {}) };
      if (cleanupReason === "async_cleanup_unsupported") throw new AsyncCleanupUnsupported();
      if (cleanupReason) return { status: "BLOCKED", reason: cleanupReason };
    }
    return { status: "PASSED" };
  } catch (error) { return bundleFailure(error); }
}

export async function checkConsumerBundleAsync(bundle: Bundle, adapters: {
  encodeCanonical?: Adapters["encodeCanonical"];
  openScenario?: OpenObservedSession;
}, timeoutMs = 30_000): Promise<Result> {
  try {
    if (!adapters.openScenario) throw new Unsupported();
    const scenarios = prepareConsumerBundle(bundle, adapters);
    for (const scenario of scenarios) {
      const result = await runObservedScenario(scenario as unknown as ObservedScenario, adapters.openScenario, timeoutMs);
      if (result.status !== "PASSED") return result;
    }
    return { status: "PASSED" };
  } catch (error) { return bundleFailure(error); }
}

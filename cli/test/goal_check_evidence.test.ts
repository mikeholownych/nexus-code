import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FAILURE_KINDS,
  GOAL_CHECK_EVIDENCE_SCHEMA,
  QUALIFICATION_REASONS,
  SERIAL_PLAN_VIOLATIONS,
  compareSerialPlan,
  qualifyCheck,
  validateGoalCheckEvidence,
} from "../src/goal_check_evidence.js";

const H = (c: string) => c.repeat(64);
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const TREE = "a".repeat(40);

type Json = Record<string, any>;

function good(): Json {
  const stream = (n: number) => ({
    byteCount: n, sha256: n === 0 ? EMPTY_SHA : H("c"), redactedHead: n ? "ok" : "", redactedTail: n ? "done" : "",
    truncated: false, captureTruncated: false, decodeError: false, gapBytes: 0,
  });
  return {
    identity: {
      schema: 1, goalId: "goal-1", sessionId: "sess-1", attemptId: "att-1", turn: 1, ordinal: 0, checkId: "unit",
      requirementIds: ["R1", "R2"], planDigest: H("1"), definitionDigest: H("2"), display: "npm test", cwd: "/work/tree",
      executor: "sandbox:bwrap", policyDigest: H("3"),
    },
    candidate: {
      repoId: "repo-1", branch: "feature/x", head: TREE, treeBefore: "b".repeat(40), treeAfter: "b".repeat(40),
      materialHashBefore: H("4"), materialHashAfter: H("4"), candidateId: "cand-1", scopeRevision: 3,
    },
    process: {
      intentId: "intent-1", startUtc: "2026-12-15T10:00:00.000Z", endUtc: "2026-12-15T10:00:05.000Z", monotonicMs: 5000,
      exitCode: 0, signal: null, timedOut: false, cancelled: false, spawnError: null, enforcement: "enforced", cleanup: "complete",
    },
    streams: { stdout: stream(6), stderr: stream(0) },
    verdict: {
      status: "PASSED", failureKind: null, executed: 10, passed: 10, failed: 0, skipped: 0, filtering: false,
      definitionBound: true, deliverableBound: true, diagnosticSignature: null,
    },
  };
}
const clone = (v: unknown): Json => JSON.parse(JSON.stringify(v));
function setAt(obj: Json, path: string[], value: unknown): Json {
  let cur: any = obj;
  for (const k of path.slice(0, -1)) cur = cur[k];
  cur[path[path.length - 1]!] = value;
  return obj;
}
function delAt(obj: Json, path: string[]): Json {
  let cur: any = obj;
  for (const k of path.slice(0, -1)) cur = cur[k];
  delete cur[path[path.length - 1]!];
  return obj;
}
function leaves(obj: unknown, prefix: string[] = []): string[][] {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return [prefix];
  return Object.entries(obj).flatMap(([k, v]) => leaves(v, [...prefix, k]));
}
function deepFrozen(v: unknown): boolean {
  if (v === null || typeof v !== "object") return true;
  return Object.isFrozen(v) && Object.values(v).every(deepFrozen);
}
const errs = (v: unknown) => {
  const r = validateGoalCheckEvidence(v);
  assert.equal(r.ok, false, "expected rejection");
  return r.errors as Array<{ path: string; code: string }>;
};
const has = (e: Array<{ path: string; code: string }>, path: string, code: string) =>
  e.some((x) => x.path === path && x.code === code);

const bytes = (s: string) => Buffer.byteLength(s, "utf8");
/** Recompute byteCount/truncated/gapBytes so a mutated excerpt stays internally consistent. */
function fit(e: Json): Json {
  for (const s of [e.streams.stdout, e.streams.stderr]) {
    const used = bytes(s.redactedHead) + bytes(s.redactedTail);
    if (s.byteCount < used) s.byteCount = used;
    if (s.byteCount > 0 && s.sha256 === EMPTY_SHA) s.sha256 = H("c");
    s.truncated = s.byteCount > used;
    s.gapBytes = s.byteCount - used;
  }
  return e;
}

const baseX = () => ({
  kind: "test" as "test" | "build" | "lint",
  definitionDigest: H("2"),
  currentTreeHash: "b".repeat(40),
  candidateId: "cand-1",
  requirementIds: ["R1"],
  currentMaterialHash: H("4"),
  scopeRevision: 3,
  goalId: "goal-1",
  attemptId: "att-1",
  planDigest: H("1"),
  policyDigest: H("3"),
  repoId: "repo-1",
  head: TREE,
  worktreeRoot: "/work/tree",
});
const q = (e: unknown, x: Record<string, unknown> = baseX()) => qualifyCheck(e as never, x as never);

describe("validateGoalCheckEvidence: accept", () => {
  it("accepts a complete record and returns a deeply frozen fresh copy", () => {
    const input = good();
    const r = validateGoalCheckEvidence(input);
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.deepEqual(r.evidence, input);
    assert.ok(deepFrozen(r.evidence));
    assert.notEqual(r.evidence.identity, input.identity);
    assert.equal(Object.isFrozen(input), false);
    assert.equal(GOAL_CHECK_EVIDENCE_SCHEMA, 1);
  });
  it("accepts null-valued optional fields and a 64-hex head (sha256 repos)", () => {
    const e = good();
    e.candidate.head = H("d");
    e.verdict.executed = e.verdict.passed = e.verdict.failed = e.verdict.skipped = e.verdict.filtering = null;
    e.verdict.diagnosticSignature = H("9");
    assert.equal(validateGoalCheckEvidence(e).ok, true);
  });
  it("accepts an unknown exit (null) and fractional-second UTC", () => {
    const e = good();
    e.process.exitCode = null;
    e.process.startUtc = "2026-12-15T10:00:00Z";
    e.process.endUtc = "2026-12-15T10:00:00Z";
    assert.equal(validateGoalCheckEvidence(e).ok, true);
  });
  it("accepts exitCode 0 with a signal: that is a qualification matter, not a schema error", () => {
    const e = good();
    e.process.signal = "SIGKILL";
    e.process.timedOut = true;
    assert.equal(validateGoalCheckEvidence(e).ok, true);
  });
  it("is deterministic", () => {
    assert.deepEqual(validateGoalCheckEvidence(good()), validateGoalCheckEvidence(good()));
  });
});

describe("validateGoalCheckEvidence: generated rejection rows", () => {
  const all = leaves(good());
  for (const p of all) {
    it(`missing ${p.join(".")}`, () => {
      assert.ok(has(errs(delAt(good(), p)), p.join("."), "MISSING_KEY"));
    });
    it(`wrong type object at ${p.join(".")}`, () => {
      const e = errs(setAt(good(), p, {}));
      assert.ok(e.some((x) => x.path === p.join(".")), JSON.stringify(e));
    });
  }
  for (const group of ["identity", "candidate", "process", "streams", "verdict", "streams.stdout", "streams.stderr", ""]) {
    it(`unknown key under ${group || "root"}`, () => {
      const e = good();
      setAt(e, [...group.split(".").filter(Boolean), "extra"], 1);
      assert.ok(has(errs(e), group ? `${group}.*` : "*", "UNKNOWN_KEY"));
    });
  }
});

describe("validateGoalCheckEvidence: handcrafted rejection rows", () => {
  const rows: Array<[string, (e: Json) => unknown, string, string]> = [
    ["schema version 2", (e) => setAt(e, ["identity", "schema"], 2), "identity.schema", "BAD_ENUM"],
    ["uppercase hex", (e) => setAt(e, ["identity", "planDigest"], H("A")), "identity.planDigest", "BAD_HEX"],
    ["63-char hex", (e) => setAt(e, ["identity", "planDigest"], "a".repeat(63)), "identity.planDigest", "BAD_HEX"],
    ["65-char hex", (e) => setAt(e, ["identity", "policyDigest"], "a".repeat(65)), "identity.policyDigest", "BAD_HEX"],
    ["non-hex digest", (e) => setAt(e, ["identity", "definitionDigest"], "g".repeat(64)), "identity.definitionDigest", "BAD_HEX"],
    ["41-char head", (e) => setAt(e, ["candidate", "head"], "a".repeat(41)), "candidate.head", "BAD_HEX"],
    ["short treeAfter", (e) => setAt(e, ["candidate", "treeAfter"], "abc"), "candidate.treeAfter", "BAD_HEX"],
    ["sha256 on stream is 63", (e) => setAt(e, ["streams", "stdout", "sha256"], "a".repeat(63)), "streams.stdout.sha256", "BAD_HEX"],
    ["display N+1", (e) => setAt(e, ["identity", "display"], "a".repeat(4097)), "identity.display", "TOO_LONG"],
    ["display N+1 bytes via 2-byte chars", (e) => setAt(e, ["identity", "display"], "é".repeat(2049)), "identity.display", "TOO_LONG"],
    ["cwd N+1", (e) => setAt(e, ["identity", "cwd"], "a".repeat(4097)), "identity.cwd", "TOO_LONG"],
    ["empty cwd", (e) => setAt(e, ["identity", "cwd"], ""), "identity.cwd", "TOO_SHORT"],
    ["branch N+1", (e) => setAt(e, ["candidate", "branch"], "a".repeat(257)), "candidate.branch", "TOO_LONG"],
    ["head excerpt N+1", (e) => setAt(e, ["streams", "stdout", "redactedHead"], "a".repeat(8193)), "streams.stdout.redactedHead", "TOO_LONG"],
    ["tail excerpt N+1 on stderr only", (e) => setAt(e, ["streams", "stderr", "redactedTail"], "a".repeat(8193)), "streams.stderr.redactedTail", "TOO_LONG"],
    ["tail excerpt N+1 bytes via 3-byte chars", (e) => setAt(e, ["streams", "stdout", "redactedTail"], "€".repeat(2731)), "streams.stdout.redactedTail", "TOO_LONG"],
    ["65 requirement ids", (e) => setAt(e, ["identity", "requirementIds"], Array.from({ length: 65 }, (_, i) => `R${i}`)), "identity.requirementIds", "TOO_MANY"],
    ["requirement id 129 bytes", (e) => setAt(e, ["identity", "requirementIds"], ["a".repeat(129)]), "identity.requirementIds[0]", "BAD_ID"],
    ["requirement id non-string", (e) => setAt(e, ["identity", "requirementIds"], [1]), "identity.requirementIds[0]", "WRONG_TYPE"],
    ["requirementIds not array", (e) => setAt(e, ["identity", "requirementIds"], "R1"), "identity.requirementIds", "WRONG_TYPE"],
    ["duplicate requirement ids", (e) => setAt(e, ["identity", "requirementIds"], ["R1", "R1"]), "identity.requirementIds[1]", "DUPLICATE"],
    ["id with space", (e) => setAt(e, ["identity", "goalId"], "a b"), "identity.goalId", "BAD_ID"],
    ["control char in display", (e) => setAt(e, ["identity", "display"], "a\nb"), "identity.display", "BAD_STRING"],
    ["lone surrogate in excerpt", (e) => setAt(e, ["streams", "stdout", "redactedHead"], "a\ud800"), "streams.stdout.redactedHead", "BAD_STRING"],
    ["NaN byteCount", (e) => setAt(e, ["streams", "stdout", "byteCount"], NaN), "streams.stdout.byteCount", "WRONG_TYPE"],
    ["Infinity monotonic", (e) => setAt(e, ["process", "monotonicMs"], Infinity), "process.monotonicMs", "WRONG_TYPE"],
    ["negative byteCount", (e) => setAt(e, ["streams", "stdout", "byteCount"], -1), "streams.stdout.byteCount", "OUT_OF_RANGE"],
    ["unsafe integer", (e) => setAt(e, ["streams", "stdout", "byteCount"], 2 ** 53), "streams.stdout.byteCount", "OUT_OF_RANGE"],
    ["fractional turn", (e) => setAt(e, ["identity", "turn"], 1.5), "identity.turn", "OUT_OF_RANGE"],
    ["NaN exitCode", (e) => setAt(e, ["process", "exitCode"], NaN), "process.exitCode", "WRONG_TYPE"],
    ["string exitCode", (e) => setAt(e, ["process", "exitCode"], "0"), "process.exitCode", "WRONG_TYPE"],
    ["fractional exitCode", (e) => setAt(e, ["process", "exitCode"], 0.5), "process.exitCode", "OUT_OF_RANGE"],
    ["negative scopeRevision", (e) => setAt(e, ["candidate", "scopeRevision"], -1), "candidate.scopeRevision", "OUT_OF_RANGE"],
    ["negative count", (e) => setAt(e, ["verdict", "passed"], -1), "verdict.passed", "OUT_OF_RANGE"],
    ["end before start", (e) => setAt(e, ["process", "endUtc"], "2026-12-15T09:59:59.999Z"), "process.endUtc", "TIME_ORDER"],
    ["timestamp with offset", (e) => setAt(e, ["process", "startUtc"], "2026-12-15T10:00:00+00:00"), "process.startUtc", "BAD_TIMESTAMP"],
    ["timestamp without zone", (e) => setAt(e, ["process", "startUtc"], "2026-12-15T10:00:00"), "process.startUtc", "BAD_TIMESTAMP"],
    ["date only", (e) => setAt(e, ["process", "endUtc"], "2026-12-15"), "process.endUtc", "BAD_TIMESTAMP"],
    ["month 13", (e) => setAt(e, ["process", "startUtc"], "2026-13-15T10:00:00Z"), "process.startUtc", "BAD_TIMESTAMP"],
    ["Feb 30", (e) => setAt(e, ["process", "startUtc"], "2026-02-30T10:00:00Z"), "process.startUtc", "BAD_TIMESTAMP"],
    ["bad enum cleanup", (e) => setAt(e, ["process", "cleanup"], "maybe"), "process.cleanup", "BAD_ENUM"],
    ["bad enum enforcement", (e) => setAt(e, ["process", "enforcement"], "x"), "process.enforcement", "BAD_ENUM"],
    ["bad enum status", (e) => setAt(e, ["verdict", "status"], "NOT_RUN"), "verdict.status", "BAD_ENUM"],
    ["bad failureKind", (e) => setAt(e, ["verdict", "failureKind"], "oops"), "verdict.failureKind", "BAD_ENUM"],
    ["lowercase signal", (e) => setAt(e, ["process", "signal"], "sigkill"), "process.signal", "BAD_ID"],
    ["empty spawnError", (e) => setAt(e, ["process", "spawnError"], ""), "process.spawnError", "TOO_SHORT"],
    ["gap greater than byteCount", (e) => setAt(e, ["streams", "stdout", "gapBytes"], 7), "streams.stdout", "STREAM_INCONSISTENT"],
    ["gap without truncated", (e) => setAt(e, ["streams", "stdout", "gapBytes"], 5), "streams.stdout", "STREAM_INCONSISTENT"],
    ["empty stream with non-empty hash", (e) => setAt(e, ["streams", "stderr", "sha256"], H("c")), "streams.stderr", "STREAM_INCONSISTENT"],
    ["empty stream with excerpt", (e) => setAt(e, ["streams", "stderr", "redactedHead"], "x"), "streams.stderr", "STREAM_INCONSISTENT"],
    ["negative zero byteCount", (e) => setAt(e, ["streams", "stdout", "byteCount"], -0), "streams.stdout.byteCount", "OUT_OF_RANGE"],
    ["negative zero turn", (e) => setAt(e, ["identity", "turn"], -0), "identity.turn", "OUT_OF_RANGE"],
    ["negative zero exitCode", (e) => setAt(e, ["process", "exitCode"], -0), "process.exitCode", "OUT_OF_RANGE"],
    ["negative zero scopeRevision", (e) => setAt(e, ["candidate", "scopeRevision"], -0), "candidate.scopeRevision", "OUT_OF_RANGE"],
    ["PASSED with a failureKind", (e) => setAt(e, ["verdict", "failureKind"], "PRODUCT_FAILURE"), "verdict", "VERDICT_INCONSISTENT"],
    ["FAILED without a failureKind", (e) => setAt(e, ["verdict", "status"], "FAILED"), "verdict", "VERDICT_INCONSISTENT"],
    ["INCOMPLETE without a failureKind", (e) => setAt(e, ["verdict", "status"], "INCOMPLETE"), "verdict", "VERDICT_INCONSISTENT"],
    ["excerpt larger than byteCount", (e) => setAt(e, ["streams", "stdout", "redactedHead"], "okok"), "streams.stdout", "STREAM_INCONSISTENT"],
    ["byteCount beyond excerpt but truncated false", (e) => setAt(e, ["streams", "stdout", "byteCount"], 7), "streams.stdout", "STREAM_INCONSISTENT"],
    ["truncated with a wrong gap (too small)", (e) => Object.assign(e.streams.stdout, { byteCount: 20, truncated: true, gapBytes: 13 }), "streams.stdout", "STREAM_INCONSISTENT"],
    ["truncated with a wrong gap (too large)", (e) => Object.assign(e.streams.stdout, { byteCount: 20, truncated: true, gapBytes: 15 }), "streams.stdout", "STREAM_INCONSISTENT"],
    ["truncated with zero gap while bytes are missing", (e) => Object.assign(e.streams.stdout, { byteCount: 20, truncated: true, gapBytes: 0 }), "streams.stdout", "STREAM_INCONSISTENT"],
    ["captureTruncated as string", (e) => setAt(e, ["streams", "stdout", "captureTruncated"], "no"), "streams.stdout.captureTruncated", "WRONG_TYPE"],
    ["boolean as string", (e) => setAt(e, ["process", "timedOut"], "false"), "process.timedOut", "WRONG_TYPE"],
    ["filtering as number", (e) => setAt(e, ["verdict", "filtering"], 0), "verdict.filtering", "WRONG_TYPE"],
    ["bad diagnostic signature", (e) => setAt(e, ["verdict", "diagnosticSignature"], "nope"), "verdict.diagnosticSignature", "BAD_HEX"],
  ];
  for (const [name, mutate, path, code] of rows) {
    it(`rejects ${name}`, () => {
      const e = good();
      mutate(e);
      const out = errs(e);
      assert.ok(has(out, path, code), `${path} ${code} in ${JSON.stringify(out)}`);
    });
  }
  it("stdout and stderr are validated independently", () => {
    const e = good();
    setAt(e, ["streams", "stdout", "byteCount"], -1);
    setAt(e, ["streams", "stderr", "byteCount"], -1);
    const out = errs(e);
    assert.ok(has(out, "streams.stdout.byteCount", "OUT_OF_RANGE"));
    assert.ok(has(out, "streams.stderr.byteCount", "OUT_OF_RANGE"));
  });
  it("collects several independent errors", () => {
    const e = good();
    setAt(e, ["identity", "goalId"], "bad id");
    setAt(e, ["candidate", "head"], "zz");
    assert.ok(errs(e).length >= 2);
  });
});

describe("validateGoalCheckEvidence: caps N-1 / N / N+1", () => {
  const cases: Array<[string, string[], number]> = [
    ["display", ["identity", "display"], 4096],
    ["cwd", ["identity", "cwd"], 4096],
    ["branch", ["candidate", "branch"], 256],
    ["head excerpt", ["streams", "stdout", "redactedHead"], 8192],
    ["tail excerpt", ["streams", "stderr", "redactedTail"], 8192],
  ];
  for (const [name, path, cap] of cases) {
    it(`${name}: N-1 and N accepted, N+1 rejected`, () => {
      const stderrOnly = path[1] === "stderr";
      for (const n of [cap - 1, cap]) {
        const e = good();
        setAt(e, path, "a".repeat(n));
        fit(e);
        assert.equal(validateGoalCheckEvidence(e).ok, true, `${name} ${n} ${stderrOnly}`);
      }
      const over = good();
      setAt(over, path, "a".repeat(cap + 1));
      fit(over);
      assert.equal(validateGoalCheckEvidence(over).ok, false);
    });
  }
  it("requirementIds: 63, 64 accepted; 65 rejected; entry 127, 128 accepted", () => {
    for (const n of [63, 64]) {
      const e = good();
      setAt(e, ["identity", "requirementIds"], Array.from({ length: n }, (_, i) => `R${i}`));
      assert.equal(validateGoalCheckEvidence(e).ok, true);
    }
    for (const n of [127, 128]) {
      const e = good();
      setAt(e, ["identity", "requirementIds"], ["a".repeat(n)]);
      assert.equal(validateGoalCheckEvidence(e).ok, true);
    }
  });
});

describe("validateGoalCheckEvidence: hostile input", () => {
  it("rejects non-object roots without throwing", () => {
    for (const v of [undefined, null, 1, "x", true, [], [good()], () => 0, Symbol("s"), 10n, new Map(), new Date()]) {
      const out = errs(v);
      assert.ok(out.length > 0);
    }
  });
  it("rejects prototype-pollution keys at every level and leaves Object.prototype clean", () => {
    for (const group of ["", "identity", "candidate", "process", "streams", "verdict", "streams.stdout", "streams.stderr"]) {
      for (const key of ["__proto__", "constructor", "prototype"]) {
        const e = good();
        let target: any = e;
        for (const k of group.split(".").filter(Boolean)) target = target[k];
        Object.defineProperty(target, key, { value: JSON.parse('{"polluted":true}'), enumerable: true, configurable: true, writable: true });
        const out = errs(e);
        assert.ok(out.some((x) => x.code === "UNKNOWN_KEY"), `${group}/${key}`);
      }
    }
    assert.equal(({} as any).polluted, undefined);
  });
  it("rejects an own __proto__ property built via defineProperty", () => {
    const e = good();
    Object.defineProperty(e, "__proto__", { value: { x: 1 }, enumerable: true, configurable: true });
    assert.ok(errs(e).some((x) => x.code === "UNKNOWN_KEY"));
  });
  it("rejects cyclic input without recursion trouble", () => {
    const e = good();
    e.identity = e;
    assert.ok(errs(e).some((x) => x.code === "CYCLIC"));
    const f = good();
    f.streams.stdout = f.streams;
    assert.equal(validateGoalCheckEvidence(f).ok, false);
    const g = good();
    g.identity.requirementIds = [g];
    assert.equal(validateGoalCheckEvidence(g).ok, false);
  });
  it("does not flag a shared (non-cyclic) reference as a cycle", () => {
    const e = good();
    e.streams.stderr = e.streams.stdout;
    assert.equal(validateGoalCheckEvidence(e).ok, true);
  });
  it("rejects arrays with holes and arrays with extra properties", () => {
    const e = good();
    // eslint-disable-next-line no-sparse-arrays
    e.identity.requirementIds = ["R1", , "R3"] as unknown as string[];
    assert.ok(has(errs(e), "identity.requirementIds", "HOLE"));
    const f = good();
    const arr: any = ["R1"];
    arr.extra = 1;
    f.identity.requirementIds = arr;
    assert.ok(has(errs(f), "identity.requirementIds", "HOLE"));
  });
  it("rejects accessors, class instances, symbol keys and throwing proxies", () => {
    const a = good();
    Object.defineProperty(a.identity, "goalId", { get() { throw new Error("boom"); }, enumerable: true });
    assert.equal(validateGoalCheckEvidence(a).ok, false);
    class Foo { x = 1 }
    const b = good();
    b.identity = new Foo();
    assert.equal(validateGoalCheckEvidence(b).ok, false);
    const c = good();
    c[Symbol("s")] = 1;
    assert.ok(errs(c).some((x) => x.code === "UNKNOWN_KEY"));
    const d = new Proxy({}, { ownKeys() { throw new Error("trap"); }, getPrototypeOf() { throw new Error("trap"); } });
    assert.equal(validateGoalCheckEvidence(d).ok, false);
  });
  it("never echoes input values or keys in errors", () => {
    const SECRET = "SECRET-VALUE-9f3a";
    const e = good();
    e.identity.goalId = `${SECRET} bad id`;
    e.identity.planDigest = SECRET;
    e.candidate.branch = SECRET.repeat(100);
    e.process.exitCode = SECRET;
    e.process.startUtc = SECRET;
    e.streams.stdout.byteCount = SECRET;
    e.verdict.status = SECRET;
    e.verdict[SECRET] = SECRET;
    e[SECRET] = SECRET;
    e.identity.requirementIds = [SECRET + " x"];
    const out = errs(e);
    assert.equal(JSON.stringify(out).includes("SECRET"), false);
    assert.ok(out.every((x) => Object.keys(x).sort().join() === "code,path"));
  });
  it("handles pathological inputs within a time bound", () => {
    // Build the hostile inputs first: allocating two 50 MB strings, a 20-million-slot array and a 200,000-deep chain
    // is test setup, and on a slow CPU it alone can use the whole budget. Only the validator is timed.
    const huge = good();
    huge.identity.display = "x".repeat(50_000_000);
    huge.streams.stdout.redactedHead = "y".repeat(50_000_000);
    const big = good();
    big.identity.requirementIds = new Array(20_000_000);
    const deep: any = {};
    let cur = deep;
    for (let i = 0; i < 200_000; i++) { cur.n = {}; cur = cur.n; }
    const nested = good();
    nested.verdict.status = deep;
    nested.extra = deep;
    const t0 = Date.now();
    assert.ok(has(errs(huge), "identity.display", "TOO_LONG"));
    assert.ok(has(errs(big), "identity.requirementIds", "TOO_MANY"));
    assert.equal(validateGoalCheckEvidence(nested).ok, false);
    const took = Date.now() - t0;
    assert.ok(took < 2000, `took ${took}ms`);
  });
  it("caps the number of errors reported", () => {
    const e: Json = {};
    for (let i = 0; i < 10_000; i++) e[`k${i}`] = i;
    assert.ok(errs(e).length <= 100);
  });
});

describe("qualifyCheck: accept and rejection matrix", () => {
  it("all-good test check qualifies and satisfies the test obligation", () => {
    const r = q(good());
    assert.deepEqual(r, { qualified: true, reasons: [], satisfiesTestObligation: true });
    assert.ok(deepFrozen(r));
  });
  it("is deterministic", () => {
    assert.deepEqual(q(good()), q(good()));
  });

  type Row = [string, string[], (e: Json, x: Json) => void];
  const rows: Row[] = [
    ["EXIT_NONZERO", ["EXIT_NONZERO"], (e) => { e.process.exitCode = 1; }],
    ["EXIT_UNKNOWN", ["EXIT_UNKNOWN"], (e) => { e.process.exitCode = null; }],
    ["SIGNALED", ["SIGNALED"], (e) => { e.process.signal = "SIGSEGV"; }],
    ["TIMED_OUT", ["TIMED_OUT"], (e) => { e.process.timedOut = true; }],
    ["CANCELLED", ["CANCELLED"], (e) => { e.process.cancelled = true; }],
    ["SPAWN_ERROR", ["SPAWN_ERROR"], (e) => { e.process.spawnError = "ENOENT"; }],
    ["CLEANUP_INCOMPLETE", ["CLEANUP_INCOMPLETE"], (e) => { e.process.cleanup = "incomplete"; }],
    ["CLEANUP_INCOMPLETE (failed)", ["CLEANUP_INCOMPLETE"], (e) => { e.process.cleanup = "failed"; }],
    ["ENFORCEMENT_NOT_APPLIED", ["ENFORCEMENT_NOT_APPLIED"], (e) => { e.process.enforcement = "unenforced"; }],
    ["STATUS_NOT_PASSED + FAILURE_KIND_PRESENT", ["FAILURE_KIND_PRESENT", "STATUS_NOT_PASSED"], (e) => { e.verdict.status = "FAILED"; e.verdict.failureKind = "PRODUCT_FAILURE"; }],
    ["DECODE_ERROR stdout", ["DECODE_ERROR"], (e) => { e.streams.stdout.decodeError = true; }],
    ["DECODE_ERROR stderr", ["DECODE_ERROR"], (e) => { e.streams.stderr.decodeError = true; }],
    ["DEFINITION_DRIFT", ["DEFINITION_DRIFT"], (_e, x) => { x.definitionDigest = H("f"); }],
    ["STALE_TREE", ["STALE_TREE"], (_e, x) => { x.currentTreeHash = "c".repeat(40); }],
    ["DELIVERABLE_CHANGED", ["DELIVERABLE_CHANGED"], (e) => { e.candidate.treeBefore = "d".repeat(40); }],
    ["MATERIAL_CHANGED", ["MATERIAL_CHANGED"], (e) => { e.candidate.materialHashBefore = H("5"); }],
    ["MATERIAL_STALE", ["MATERIAL_STALE"], (_e, x) => { x.currentMaterialHash = H("6"); }],
    ["SCOPE_MISMATCH", ["SCOPE_MISMATCH"], (_e, x) => { x.scopeRevision = 4; }],
    ["GOAL_MISMATCH", ["GOAL_MISMATCH"], (_e, x) => { x.goalId = "goal-2"; }],
    ["ATTEMPT_MISMATCH", ["ATTEMPT_MISMATCH"], (_e, x) => { x.attemptId = "att-2"; }],
    ["PLAN_MISMATCH", ["PLAN_MISMATCH"], (_e, x) => { x.planDigest = H("7"); }],
    ["POLICY_MISMATCH", ["POLICY_MISMATCH"], (_e, x) => { x.policyDigest = H("7"); }],
    ["REPO_MISMATCH", ["REPO_MISMATCH"], (_e, x) => { x.repoId = "repo-2"; }],
    ["HEAD_MISMATCH", ["HEAD_MISMATCH"], (_e, x) => { x.head = "f".repeat(40); }],
    ["CWD_OUTSIDE_WORKTREE sibling prefix", ["CWD_OUTSIDE_WORKTREE"], (e) => { e.identity.cwd = "/work/tree-evil"; }],
    ["CWD_OUTSIDE_WORKTREE parent", ["CWD_OUTSIDE_WORKTREE"], (e) => { e.identity.cwd = "/work"; }],
    ["CWD_OUTSIDE_WORKTREE dot-dot", ["CWD_OUTSIDE_WORKTREE"], (e) => { e.identity.cwd = "/work/tree/../other"; }],
    ["CWD_OUTSIDE_WORKTREE dot segment", ["CWD_OUTSIDE_WORKTREE"], (e) => { e.identity.cwd = "/work/tree/./sub"; }],
    ["CWD_OUTSIDE_WORKTREE backslash", ["CWD_OUTSIDE_WORKTREE"], (e) => { e.identity.cwd = "/work/tree\\sub"; }],
    ["CWD_OUTSIDE_WORKTREE relative", ["CWD_OUTSIDE_WORKTREE"], (e) => { e.identity.cwd = "work/tree"; }],
    ["CWD_OUTSIDE_WORKTREE trailing slash", ["CWD_OUTSIDE_WORKTREE"], (e) => { e.identity.cwd = "/work/tree/"; }],
    ["CWD_OUTSIDE_WORKTREE empty segment", ["CWD_OUTSIDE_WORKTREE"], (e) => { e.identity.cwd = "/work//tree"; }],
    ["CANDIDATE_MISMATCH", ["CANDIDATE_MISMATCH"], (_e, x) => { x.candidateId = "cand-2"; }],
    ["REQUIREMENT_UNCOVERED", ["REQUIREMENT_UNCOVERED"], (_e, x) => { x.requirementIds = ["R1", "R9"]; }],
    ["DEFINITION_UNBOUND", ["DEFINITION_UNBOUND"], (e) => { e.verdict.definitionBound = false; }],
    ["DELIVERABLE_UNBOUND", ["DELIVERABLE_UNBOUND"], (e) => { e.verdict.deliverableBound = false; }],
    ["NOOP_COMMAND empty display", ["NOOP_COMMAND"], (e) => { e.identity.display = "   "; }],
    ["NOOP_COMMAND executed 0", ["NOOP_COMMAND"], (e) => { e.verdict.executed = 0; e.verdict.passed = 0; e.verdict.skipped = 0; }],
    ["COUNTS_MISSING executed", ["COUNTS_MISSING"], (e) => { e.verdict.executed = null; }],
    ["COUNTS_MISSING failed", ["COUNTS_MISSING"], (e) => { e.verdict.failed = null; }],
    ["TESTS_FAILED", ["TESTS_FAILED"], (e) => { e.verdict.failed = 1; e.verdict.passed = 9; }],
    ["COUNT_INCONSISTENT passed+failed+skipped != executed (failed only)", ["COUNT_INCONSISTENT", "TESTS_FAILED"], (e) => { e.verdict.failed = 1; }],
    ["NO_PASSING_TESTS and partition: executed 3 passed 0", ["COUNT_INCONSISTENT", "NO_PASSING_TESTS"], (e) => { e.verdict.executed = 3; e.verdict.passed = 0; }],
    ["COUNT_INCONSISTENT executed 10 passed 1", ["COUNT_INCONSISTENT"], (e) => { e.verdict.passed = 1; }],
    ["NO_PASSING_TESTS executed 5 skipped 5", ["NO_PASSING_TESTS"], (e, x) => { Object.assign(e.verdict, { executed: 5, passed: 0, skipped: 5 }); x.maxSkipped = 5; }],
    ["FILTERED", ["FILTERED"], (e) => { e.verdict.filtering = true; }],
    ["FILTERING_UNKNOWN", ["FILTERING_UNKNOWN"], (e) => { e.verdict.filtering = null; }],
    ["COUNT_INCONSISTENT", ["COUNT_INCONSISTENT"], (e, x) => { e.verdict.passed = 10; e.verdict.skipped = 1; x.maxSkipped = 5; }],
    ["SKIPPED_OVER_POLICY default 0", ["SKIPPED_OVER_POLICY"], (e) => { e.verdict.passed = 9; e.verdict.skipped = 1; }],
    ["TRUNCATED_REPORT stdout (captureTruncated)", ["TRUNCATED_REPORT"], (e) => { e.streams.stdout.captureTruncated = true; }],
    ["TRUNCATED_REPORT stderr (captureTruncated)", ["TRUNCATED_REPORT"], (e) => { e.streams.stderr.captureTruncated = true; }],
  ];
  for (const [name, expected, mutate] of rows) {
    it(`rejects ${name}`, () => {
      const e = good();
      const x = baseX() as Json;
      mutate(e, x);
      const r = q(e, x);
      assert.equal(r.qualified, false);
      assert.deepEqual(r.reasons, expected);
      assert.equal(r.satisfiesTestObligation, false);
    });
  }
});

describe("qualifyCheck: non-evidence and bad expectation", () => {
  it("undefined, null and junk evidence never pass", () => {
    for (const v of [undefined, null, 0, "ok", [], {}]) {
      const r = q(v);
      assert.equal(r.qualified, false);
      assert.equal(r.satisfiesTestObligation, false);
      assert.ok(r.reasons.includes(v === undefined || v === null ? "NO_EVIDENCE" : "INVALID_EVIDENCE"), String(v));
    }
  });
  it("schema-invalid evidence reports INVALID_EVIDENCE only", () => {
    const e = good();
    e.process.exitCode = NaN;
    assert.deepEqual(q(e).reasons, ["INVALID_EVIDENCE"]);
  });
  it("bad expectations report EXPECTATION_INVALID without throwing", () => {
    const bads: unknown[] = [undefined, null, 1, {}, { ...baseX(), kind: "other" }, { ...baseX(), definitionDigest: "x" },
      { ...baseX(), currentTreeHash: 5 }, { ...baseX(), requirementIds: "R1" }, { ...baseX(), maxSkipped: -1 },
      { ...baseX(), maxSkipped: 1.5 }, { ...baseX(), maxSkipped: -0 }, { ...baseX(), candidateId: "" },
      { ...baseX(), requirementIds: [] }, { ...baseX(), scopeRevision: -0 }, { ...baseX(), scopeRevision: 1.5 },
      { ...baseX(), head: "abc" }, { ...baseX(), currentMaterialHash: "abc" }, { ...baseX(), planDigest: H("A") },
      ...["/work/tree/", "work/tree", "", "/a/../b", "/a/./b", "/a//b", "/a\\b", "/..", "/a/.."].map((worktreeRoot) => ({ ...baseX(), worktreeRoot })),
      ...["currentMaterialHash", "scopeRevision", "goalId", "attemptId", "planDigest", "policyDigest", "repoId", "head", "worktreeRoot"]
        .map((k) => { const x: Json = baseX(); delete x[k]; return x; })];
    for (const x of bads) {
      const r = qualifyCheck(good() as never, x as never);
      assert.equal(r.qualified, false);
      assert.ok(r.reasons.includes("EXPECTATION_INVALID"), JSON.stringify(x));
    }
  });
  it("reports every applicable reason, sorted and unique", () => {
    const e = good();
    e.process.exitCode = 1;
    e.process.signal = "SIGKILL";
    e.process.timedOut = true;
    e.process.cancelled = true;
    e.verdict.failed = 2;
    e.verdict.passed = 8;
    const r = q(e, { ...baseX(), maxSkipped: 1 });
    assert.deepEqual(r.reasons, ["CANCELLED", "EXIT_NONZERO", "SIGNALED", "TESTS_FAILED", "TIMED_OUT"]);
    assert.deepEqual([...r.reasons], [...r.reasons].sort());
    assert.equal(new Set(r.reasons).size, r.reasons.length);
  });
  it("exit 0 alone is not sufficient", () => {
    const e = good();
    e.verdict.deliverableBound = false;
    e.verdict.definitionBound = false;
    e.verdict.executed = 0;
    e.verdict.passed = 0;
    e.verdict.skipped = 0;
    const r = q(e);
    assert.equal(r.qualified, false);
    assert.ok(r.reasons.includes("NOOP_COMMAND"));
  });
  it("null exit code never counts as zero", () => {
    const e = good();
    e.process.exitCode = null;
    assert.deepEqual(q(e).reasons, ["EXIT_UNKNOWN"]);
  });
  it("covers every exported reason code in this suite", () => {
    const seen = new Set<string>();
    const note = (r: { reasons: readonly string[] }) => r.reasons.forEach((c) => seen.add(c));
    note(q(undefined));
    note(q({}));
    note(qualifyCheck(good() as never, undefined as never));
    const mk = (f: (e: Json, x: Json) => void) => { const e = good(); const x = { ...baseX(), maxSkipped: 1 } as Json; f(e, x); note(q(e, x)); };
    mk((e) => { e.process.exitCode = 1; });
    mk((e) => { e.process.exitCode = null; });
    mk((e) => { e.process.signal = "SIGINT"; });
    mk((e) => { e.process.timedOut = true; });
    mk((e) => { e.process.cancelled = true; });
    mk((e) => { e.process.spawnError = "x"; });
    mk((e) => { e.process.cleanup = "incomplete"; });
    mk((e) => { e.process.enforcement = "unenforced"; });
    mk((e) => { e.verdict.status = "FAILED"; e.verdict.failureKind = "TIMEOUT"; });
    mk((e) => { e.streams.stdout.decodeError = true; });
    mk((_e, x) => { x.currentMaterialHash = H("6"); });
    mk((_e, x) => { x.scopeRevision = 9; });
    mk((_e, x) => { x.goalId = "g2"; });
    mk((_e, x) => { x.attemptId = "a2"; });
    mk((_e, x) => { x.planDigest = H("8"); });
    mk((_e, x) => { x.policyDigest = H("8"); });
    mk((_e, x) => { x.repoId = "r2"; });
    mk((_e, x) => { x.head = "e".repeat(40); });
    mk((e) => { e.identity.cwd = "/work/tree-evil"; });
    mk((e) => { Object.assign(e.verdict, { executed: 5, passed: 0, skipped: 0 }); });
    mk((_e, x) => { x.definitionDigest = H("f"); });
    mk((_e, x) => { x.currentTreeHash = "c".repeat(40); });
    mk((e) => { e.candidate.treeBefore = "d".repeat(40); });
    mk((e) => { e.candidate.materialHashBefore = H("5"); });
    mk((_e, x) => { x.candidateId = "z"; });
    mk((_e, x) => { x.requirementIds = ["R9"]; });
    mk((e) => { e.verdict.definitionBound = false; });
    mk((e) => { e.verdict.deliverableBound = false; });
    mk((e) => { e.identity.display = ""; });
    mk((e) => { e.verdict.executed = null; });
    mk((e) => { e.verdict.failed = 1; });
    mk((e) => { e.verdict.filtering = true; });
    mk((e) => { e.verdict.filtering = null; });
    mk((e) => { e.verdict.passed = 10; e.verdict.skipped = 1; });
    mk((e, x) => { x.maxSkipped = 0; e.verdict.passed = 9; e.verdict.skipped = 1; });
    mk((e) => { e.streams.stdout.captureTruncated = true; });
    mk((_e, x) => { x.branch = "other"; });
    mk((_e, x) => { x.checkId = "other"; });
    mk((_e, x) => { x.cwd = "/work/tree/sub"; });
    mk((_e, x) => { x.display = "other"; });
    mk((_e, x) => { x.sessionId = "sess-2"; });
    mk((_e, x) => { x.turn = 2; });
    mk((_e, x) => {
      x.definition = {
        id: "unit", kind: "test", command: "npm test", cwd: ".", requirement: "required",
        requirementIds: ["R1"], timeoutMs: 300000, authority: "operator", profileDigest: null,
      };
    });
    assert.deepEqual([...seen].sort(), [...QUALIFICATION_REASONS].sort());
  });
});

describe("qualifyCheck: test vs build/lint semantics", () => {
  for (const kind of ["build", "lint"] as const) {
    it(`${kind} qualifies on exit 0 but never satisfies a test obligation`, () => {
      const e = good();
      e.verdict.executed = null; e.verdict.passed = null; e.verdict.failed = null; e.verdict.skipped = null; e.verdict.filtering = null;
      const r = q(e, { ...baseX(), kind });
      assert.deepEqual(r, { qualified: true, reasons: [], satisfiesTestObligation: false });
    });
    it(`${kind} ignores truncation and counts but still needs exit 0 and a non-empty command`, () => {
      const e = good();
      e.streams.stdout.captureTruncated = true;
      e.verdict.failed = 5;
      assert.equal(q(e, { ...baseX(), kind }).qualified, true);
      e.identity.display = "";
      assert.deepEqual(q(e, { ...baseX(), kind }).reasons, ["NOOP_COMMAND"]);
      e.identity.display = "make";
      e.process.exitCode = 2;
      assert.deepEqual(q(e, { ...baseX(), kind }).reasons, ["EXIT_NONZERO"]);
    });
    it(`${kind} still enforces stale tree, drift and coverage`, () => {
      const r = q(good(), { ...baseX(), kind, currentTreeHash: "e".repeat(40), definitionDigest: H("e"), requirementIds: ["R7"] });
      assert.deepEqual(r.reasons, ["DEFINITION_DRIFT", "REQUIREMENT_UNCOVERED", "STALE_TREE"]);
    });
  }
  it("a test check with maxSkipped 1 and one skip qualifies", () => {
    const e = good();
    e.verdict.passed = 9; e.verdict.skipped = 1;
    const r = q(e, { ...baseX(), maxSkipped: 1 });
    assert.equal(r.qualified, true);
    assert.equal(r.satisfiesTestObligation, true);
  });
  it("skipped at the policy boundary: N accepted, N+1 rejected", () => {
    const e = good();
    e.verdict.skipped = 2; e.verdict.passed = 8;
    assert.equal(q(e, { ...baseX(), maxSkipped: 2 }).qualified, true);
    assert.deepEqual(q(e, { ...baseX(), maxSkipped: 1 }).reasons, ["SKIPPED_OVER_POLICY"]);
  });
  it("requirement coverage is a subset check; extra evidence ids are fine", () => {
    const e = good();
    assert.equal(q(e, { ...baseX(), maxSkipped: 1, requirementIds: ["R1", "R2"] }).qualified, true);
    assert.ok(q(e, { ...baseX(), maxSkipped: 1, requirementIds: [] }).reasons.includes("EXPECTATION_INVALID"));
    assert.deepEqual(q(e, { ...baseX(), maxSkipped: 1, requirementIds: ["R1", "R2", "R3"] }).reasons, ["REQUIREMENT_UNCOVERED"]);
  });
  it("does not mutate its inputs", () => {
    const e = good();
    const x = { ...baseX(), maxSkipped: 1 };
    const before = JSON.stringify([e, x]);
    q(e, x);
    assert.equal(JSON.stringify([e, x]), before);
  });
});

describe("compareSerialPlan", () => {
  type Item = { ordinal: number; checkId: string; requirement: "required" | "advisory"; outcome: string };
  const it_ = (ordinal: number, outcome: string, requirement: "required" | "advisory" = "required"): Item =>
    ({ ordinal, checkId: `c${ordinal}`, requirement, outcome });
  const codes = (r: { violations: readonly { code: string }[] }) => r.violations.map((v) => v.code).sort();

  const rows: Array<[string, unknown, string, number | null, boolean, string[]]> = [
    ["all passed", [it_(0, "PASSED"), it_(1, "PASSED"), it_(2, "PASSED")], "PASSED", null, true, []],
    ["single pass", [it_(0, "PASSED")], "PASSED", null, true, []],
    ["first fails, rest not run", [it_(0, "FAILED"), it_(1, "NOT_RUN"), it_(2, "NOT_RUN")], "FAILED", 0, true, []],
    ["middle fails, rest not run", [it_(0, "PASSED"), it_(1, "FAILED"), it_(2, "NOT_RUN")], "FAILED", 1, true, []],
    ["last fails", [it_(0, "PASSED"), it_(1, "PASSED"), it_(2, "FAILED")], "FAILED", 2, true, []],
    ["later PASSED after failure", [it_(0, "FAILED"), it_(1, "PASSED")], "FAILED", 0, false, ["RAN_AFTER_FAILURE"]],
    ["later FAILED after failure", [it_(0, "FAILED"), it_(1, "FAILED")], "FAILED", 0, false, ["RAN_AFTER_FAILURE"]],
    ["two later ran after failure", [it_(0, "PASSED"), it_(1, "FAILED"), it_(2, "PASSED"), it_(3, "PASSED")], "FAILED", 1, false, ["RAN_AFTER_FAILURE", "RAN_AFTER_FAILURE"]],
    ["advisory failure does not block", [it_(0, "FAILED", "advisory"), it_(1, "PASSED")], "PASSED", null, true, []],
    ["advisory failure does not stop later required", [it_(0, "PASSED"), it_(1, "FAILED", "advisory"), it_(2, "PASSED")], "PASSED", null, true, []],
    ["advisory after required failure is not constrained", [it_(0, "FAILED"), it_(1, "PASSED", "advisory"), it_(2, "NOT_RUN")], "FAILED", 0, true, []],
    ["required INCOMPLETE stops the plan", [it_(0, "PASSED"), it_(1, "INCOMPLETE"), it_(2, "NOT_RUN")], "INCOMPLETE", 1, true, []],
    ["required after INCOMPLETE ran", [it_(0, "INCOMPLETE"), it_(1, "PASSED")], "INCOMPLETE", 0, false, ["RAN_AFTER_FAILURE"]],
    ["NOT_RUN required with no prior failure", [it_(0, "PASSED"), it_(1, "NOT_RUN")], "INCOMPLETE", null, false, ["NOT_RUN_WITHOUT_FAILURE"]],
    ["advisory NOT_RUN without failure is fine", [it_(0, "PASSED"), it_(1, "NOT_RUN", "advisory")], "PASSED", null, true, []],
    ["duplicate ordinal", [it_(0, "PASSED"), { ...it_(0, "PASSED"), checkId: "other" }], "INCOMPLETE", null, false, ["ORDINAL_DUPLICATE"]],
    ["out of order", [it_(0, "PASSED"), it_(2, "PASSED"), it_(1, "PASSED")], "INCOMPLETE", null, false, ["ORDINAL_GAP", "ORDINAL_OUT_OF_ORDER"]],
    ["gap in ordinals", [it_(0, "PASSED"), it_(2, "PASSED")], "INCOMPLETE", null, false, ["ORDINAL_GAP"]],
    ["does not start at zero", [it_(1, "PASSED")], "INCOMPLETE", null, false, ["ORDINAL_GAP"]],
    ["negative ordinal", [{ ...it_(0, "PASSED"), ordinal: -1 }], "INCOMPLETE", null, false, ["ORDINAL_INVALID"]],
    ["fractional ordinal", [{ ...it_(0, "PASSED"), ordinal: 0.5 }], "INCOMPLETE", null, false, ["ORDINAL_INVALID"]],
    ["duplicate check id", [it_(0, "PASSED"), { ...it_(1, "PASSED"), checkId: "c0" }], "INCOMPLETE", null, false, ["DUPLICATE_CHECK_ID"]],
    ["unknown outcome", [{ ...it_(0, "PASSED"), outcome: "MAYBE" }], "INCOMPLETE", null, false, ["BAD_ITEM"]],
    ["unknown requirement", [{ ...it_(0, "PASSED"), requirement: "optional" }], "INCOMPLETE", null, false, ["BAD_ITEM"]],
    ["non-object item", [null], "INCOMPLETE", null, false, ["BAD_ITEM"]],
    ["advisory only never proves", [it_(0, "PASSED", "advisory")], "INCOMPLETE", null, false, ["NO_REQUIRED_CHECK"]],
    ["empty plan", [], "INCOMPLETE", null, false, ["EMPTY_PLAN"]],
    ["not an array", { 0: it_(0, "PASSED") }, "INCOMPLETE", null, false, ["BAD_INPUT"]],
    ["failure plus gap still reports failure", [it_(0, "FAILED"), it_(2, "NOT_RUN")], "FAILED", 0, false, ["ORDINAL_GAP"]],
  ];
  for (const [name, input, verdict, first, valid, violations] of rows) {
    it(name, () => {
      const r = compareSerialPlan(input as never);
      assert.equal(r.verdict, verdict);
      assert.equal(r.firstFailureIndex, first);
      assert.equal(r.valid, valid);
      assert.deepEqual(codes(r), [...violations].sort());
      assert.ok(deepFrozen(r));
    });
  }
  it("a PASSED verdict is never produced alongside violations", () => {
    for (const [, input, verdict, , valid] of rows) {
      const r = compareSerialPlan(input as never);
      if (!valid && r.firstFailureIndex === null) assert.notEqual(r.verdict, "PASSED");
      assert.equal(r.valid, r.violations.length === 0);
      void verdict;
    }
  });
  it("violations carry the item index and every code is exported", () => {
    const r = compareSerialPlan([it_(0, "FAILED"), it_(1, "PASSED")] as never);
    assert.deepEqual(r.violations, [{ index: 1, code: "RAN_AFTER_FAILURE" }]);
    for (const [, input] of rows) for (const v of compareSerialPlan(input as never).violations) {
      assert.ok(SERIAL_PLAN_VIOLATIONS.includes(v.code), v.code);
    }
  });
  it("rejects absurdly long plans without iterating", () => {
    const r = compareSerialPlan(new Array(1_000_000) as never);
    assert.equal(r.valid, false);
    assert.equal(r.verdict, "INCOMPLETE");
    assert.ok(codes(r).includes("TOO_MANY_CHECKS"));
  });
  it("does not mutate input and is deterministic", () => {
    const plan = [it_(0, "PASSED"), it_(1, "FAILED"), it_(2, "NOT_RUN")];
    const before = JSON.stringify(plan);
    assert.deepEqual(compareSerialPlan(plan as never), compareSerialPlan(plan as never));
    assert.equal(JSON.stringify(plan), before);
  });
});

describe("verdict.failureKind", () => {
  for (const kind of FAILURE_KINDS) {
    it(`${kind} on an otherwise clean record is schema-valid and never qualifies`, () => {
      const e = good();
      e.verdict.status = "FAILED";
      e.verdict.failureKind = kind;
      assert.equal(validateGoalCheckEvidence(e).ok, true);
      assert.deepEqual(q(e).reasons, ["FAILURE_KIND_PRESENT", "STATUS_NOT_PASSED"]);
      e.verdict.status = "INCOMPLETE";
      assert.deepEqual(q(e).reasons, ["FAILURE_KIND_PRESENT", "STATUS_NOT_PASSED"]);
    });
  }
  it("exports the closed failure-kind list", () => {
    assert.ok(Object.isFrozen(FAILURE_KINDS));
    assert.ok(FAILURE_KINDS.length >= 10);
  });
});

describe("stream accounting and captureTruncated", () => {
  const big = (over: Json = {}): Json => {
    const e = good();
    Object.assign(e.streams.stdout, {
      byteCount: 20_000, redactedHead: "a".repeat(8192), redactedTail: "b".repeat(8192), truncated: true, gapBytes: 3616, ...over,
    });
    return e;
  };
  it("a large but fully captured run (excerpt truncated) qualifies", () => {
    const e = big();
    assert.equal(validateGoalCheckEvidence(e).ok, true);
    assert.deepEqual(q(e), { qualified: true, reasons: [], satisfiesTestObligation: true });
  });
  it("captureTruncated rejects a test check but not build or lint", () => {
    const e = big({ captureTruncated: true });
    assert.deepEqual(q(e).reasons, ["TRUNCATED_REPORT"]);
    assert.equal(q(e, { ...baseX(), kind: "build" }).qualified, true);
  });
  it("excerpt truncation alone never produces TRUNCATED_REPORT", () => {
    assert.equal(q(big()).reasons.includes("TRUNCATED_REPORT"), false);
  });
  it("gap must be exactly byteCount minus excerpt bytes: N-1 and N+1 rejected", () => {
    assert.equal(validateGoalCheckEvidence(big({ gapBytes: 3615 })).ok, false);
    assert.equal(validateGoalCheckEvidence(big({ gapBytes: 3617 })).ok, false);
    assert.equal(validateGoalCheckEvidence(big({ gapBytes: 3616 })).ok, true);
  });
  it("truncated must be true when excerpt does not cover the stream", () => {
    assert.ok(has(errs(big({ truncated: false, gapBytes: 0 })), "streams.stdout", "STREAM_INCONSISTENT"));
  });
  it("excerpt bytes are counted in UTF-8, not UTF-16 units", () => {
    const e = good();
    Object.assign(e.streams.stdout, { byteCount: 2, redactedHead: "\u00e9", redactedTail: "", truncated: false, gapBytes: 0 });
    assert.equal(validateGoalCheckEvidence(e).ok, true);
    e.streams.stdout.byteCount = 1;
    assert.equal(validateGoalCheckEvidence(e).ok, false);
    e.streams.stdout.byteCount = 3;
    assert.equal(validateGoalCheckEvidence(e).ok, false);
    Object.assign(e.streams.stdout, { truncated: true, gapBytes: 1 });
    assert.equal(validateGoalCheckEvidence(e).ok, true);
  });
  it("truncated true with no missing bytes (gap 0) is allowed", () => {
    const e = good();
    e.streams.stdout.truncated = true;
    assert.equal(validateGoalCheckEvidence(e).ok, true);
  });
  it("captureTruncated implies nothing about the excerpt", () => {
    const e = good();
    e.streams.stdout.captureTruncated = true;
    assert.equal(validateGoalCheckEvidence(e).ok, true);
  });
});

describe("qualifyCheck: current-state binding", () => {
  it("accepts a cwd that is a path-segment descendant of the worktree", () => {
    const e = good();
    e.identity.cwd = "/work/tree/pkg/sub";
    assert.equal(q(e).qualified, true);
    e.identity.cwd = "/work/tree";
    assert.equal(q(e).qualified, true);
  });
  it("root worktree contains every absolute normalized path", () => {
    const e = good();
    e.identity.cwd = "/anything/at/all";
    assert.equal(q(e, { ...baseX(), worktreeRoot: "/" }).qualified, true);
    e.identity.cwd = "/";
    assert.equal(q(e, { ...baseX(), worktreeRoot: "/" }).qualified, true);
  });
  it("each binding field is independent and reported together", () => {
    const x = { ...baseX(), goalId: "g2", attemptId: "a2", planDigest: H("8"), policyDigest: H("8"), repoId: "r2", head: "e".repeat(40) };
    assert.deepEqual(q(good(), x).reasons, ["ATTEMPT_MISMATCH", "GOAL_MISMATCH", "HEAD_MISMATCH", "PLAN_MISMATCH", "POLICY_MISMATCH", "REPO_MISMATCH"]);
  });
  it("binding applies to build and lint too", () => {
    for (const kind of ["build", "lint"] as const) {
      assert.deepEqual(q(good(), { ...baseX(), kind, scopeRevision: 9, currentMaterialHash: H("6") }).reasons, ["MATERIAL_STALE", "SCOPE_MISMATCH"]);
    }
  });
});

describe("qualifyCheck: expectation is copied, not trusted", () => {
  it("rejects a sparse requirementIds array", () => {
    // eslint-disable-next-line no-sparse-arrays
    const ids = ["R1", , "R2"] as unknown as string[];
    assert.ok(q(good(), { ...baseX(), requirementIds: ids }).reasons.includes("EXPECTATION_INVALID"));
  });
  it("rejects an accessor array element without invoking it", () => {
    let reads = 0;
    const ids = ["R1"];
    Object.defineProperty(ids, 0, { get() { reads++; return "R1"; }, enumerable: true, configurable: true });
    assert.ok(q(good(), { ...baseX(), requirementIds: ids }).reasons.includes("EXPECTATION_INVALID"));
    assert.equal(reads, 0);
  });
  it("rejects an accessor expectation field without invoking it", () => {
    let reads = 0;
    const x = baseX() as Json;
    Object.defineProperty(x, "goalId", { get() { reads++; return "goal-1"; }, enumerable: true, configurable: true });
    assert.ok(q(good(), x).reasons.includes("EXPECTATION_INVALID"));
    assert.equal(reads, 0);
  });
  it("reads each caller-owned value once and ignores later mutation", () => {
    const ids = ["R1"];
    const x = { ...baseX(), requirementIds: ids };
    const proxied = new Proxy(ids, { get(t, k, r) { if (k === "length" || k === "0") { return Reflect.get(t, k, r); } return Reflect.get(t, k, r); } });
    assert.equal(q(good(), { ...x, requirementIds: proxied }).qualified, true);
    ids[0] = "R9";
    assert.equal(q(good(), x).reasons.includes("REQUIREMENT_UNCOVERED"), true);
  });
});

describe("compareSerialPlan: structural violations at or before the first failure", () => {
  const mk = (ordinal: number, outcome: string, checkId = `c${ordinal}`) => ({ ordinal, checkId, requirement: "required", outcome });
  const rows: Array<[string, unknown[], string]> = [
    ["BAD_ITEM before failure", [null, mk(0, "FAILED")], "BAD_ITEM"],
    ["ORDINAL_GAP at the failing item", [mk(0, "PASSED"), mk(2, "FAILED")], "ORDINAL_GAP"],
    ["ORDINAL_GAP before the failing item", [mk(0, "PASSED"), mk(2, "PASSED"), mk(3, "FAILED")], "ORDINAL_GAP"],
    ["ORDINAL_DUPLICATE at the failing item", [mk(0, "PASSED"), mk(0, "FAILED", "other")], "ORDINAL_DUPLICATE"],
    ["DUPLICATE_CHECK_ID at the failing item", [mk(0, "PASSED"), mk(1, "FAILED", "c0")], "DUPLICATE_CHECK_ID"],
    ["ORDINAL_OUT_OF_ORDER at the failing item", [mk(0, "PASSED"), mk(2, "PASSED"), mk(1, "FAILED")], "ORDINAL_OUT_OF_ORDER"],
    ["ORDINAL_INVALID at the failing item", [mk(-1, "FAILED")], "ORDINAL_INVALID"],
    ["negative zero ordinal", [mk(-0, "FAILED")], "ORDINAL_INVALID"],
    ["INCOMPLETE stop with a gap", [mk(0, "PASSED"), mk(2, "INCOMPLETE")], "ORDINAL_GAP"],
  ];
  for (const [name, plan, code] of rows) {
    it(`${name} gives INCOMPLETE, never FAILED`, () => {
      const r = compareSerialPlan(plan as never);
      assert.equal(r.verdict, "INCOMPLETE");
      assert.equal(r.valid, false);
      assert.ok(r.violations.some((v) => v.code === code), JSON.stringify(r.violations));
    });
  }
  it("a structural violation after the failure keeps FAILED", () => {
    const r = compareSerialPlan([mk(0, "FAILED"), mk(2, "NOT_RUN")] as never);
    assert.equal(r.verdict, "FAILED");
    assert.equal(r.valid, false);
  });
  it("RAN_AFTER_FAILURE alone keeps FAILED", () => {
    assert.equal(compareSerialPlan([mk(0, "FAILED"), mk(1, "PASSED")] as never).verdict, "FAILED");
  });
  it("copies plan items and refuses accessors without invoking them", () => {
    let reads = 0;
    const item = { ordinal: 0, checkId: "c0", requirement: "required", outcome: "PASSED" };
    Object.defineProperty(item, "outcome", { get() { reads++; return "PASSED"; }, enumerable: true, configurable: true });
    const r = compareSerialPlan([item] as never);
    assert.equal(r.verdict, "INCOMPLETE");
    assert.ok(r.violations.some((v) => v.code === "BAD_ITEM"));
    assert.equal(reads, 0);
  });
  it("treats a hole in the plan as a bad item", () => {
    // eslint-disable-next-line no-sparse-arrays
    const r = compareSerialPlan([mk(0, "PASSED"), , mk(2, "PASSED")] as never);
    assert.ok(r.violations.some((v) => v.code === "BAD_ITEM" && v.index === 1));
  });
});

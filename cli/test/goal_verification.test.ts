import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  executeGoalCheck,
  runGoalVerificationPlan,
  type GoalCheckDefinition,
  type GoalCheckTarget,
  type GoalVerificationPlanContext,
  type GoalVerificationSnapshot,
} from "../src/goal_verification.js";
import { goalCheckDefinitionDigest, qualifyCheck, validateGoalCheckEvidence, type CheckExpectation } from "../src/goal_check_evidence.js";
import type { ExecutionResult } from "../src/types.js";

const H = (c: string) => c.repeat(64);
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const TREE = "b".repeat(40);
const HEAD = "a".repeat(40);
const MARKER = (omitted: number) => `\n\n... [TRUNCATED ${omitted} BYTES] ...\n\n`;

const nodeReport = (tests = 2, pass = 2, fail = 0, skipped = 0, cancelled = 0, todo = 0) =>
  `ℹ tests ${tests}\nℹ suites 1\nℹ pass ${pass}\nℹ fail ${fail}\nℹ cancelled ${cancelled}\nℹ skipped ${skipped}\nℹ todo ${todo}\nℹ duration_ms 12.3\n`;

const sha = (s: string) => s ? createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex") : EMPTY_SHA;

function capture(text: string, overrides: Record<string, unknown> = {}) {
  const bytes = Buffer.from(text, "utf8");
  return {
    byte_count: bytes.length,
    sha256: sha(text),
    end: "eof",
    capture_truncated: false,
    omitted_bytes: 0,
    marker_offset: null,
    decode_error: false,
    ...overrides,
  };
}

function rawResult(stdout: string, stderr = "", overrides: Record<string, any> = {}) {
  const { stdoutCapture, stderrCapture, clamp_notice, ...top } = overrides;
  return {
    command: "npm test",
    shell: "bash",
    exit_code: 0,
    stdout,
    stderr,
    duration_ms: 1250,
    timed_out: false,
    cancelled: false,
    streams: {
      stdout: stdoutCapture ?? capture(stdout),
      stderr: stderrCapture ?? capture(stderr),
      ...(clamp_notice ? { clamp_notice } : {}),
    },
    ...top,
  };
}

function ok(raw: unknown): ExecutionResult {
  return { success: true, output: JSON.stringify(raw) };
}

const snapshot = (patch: Partial<GoalVerificationSnapshot> = {}): GoalVerificationSnapshot => ({
  repoId: "repo-1",
  branch: "feature/goal",
  head: HEAD,
  tree: TREE,
  materialHash: H("4"),
  candidateId: "cand-1",
  scopeRevision: 2,
  worktreeRoot: "/work/tree",
  ...patch,
});

const check = (patch: Partial<GoalCheckDefinition> = {}): GoalCheckDefinition => ({
  id: "check-unit",
  requirement: "required",
  kind: "test",
  command: "npm test",
  cwd: ".",
  timeoutMs: 300_000,
  requirementIds: ["R1"],
  definitionDigest: H("2"),
  ...patch,
});

const target = (patch: Partial<GoalCheckTarget> = {}): GoalCheckTarget => ({
  goalId: "goal-1",
  sessionId: "sess-1",
  attemptId: "att-1",
  turn: 1,
  ordinal: 0,
  planDigest: H("1"),
  policyDigest: H("3"),
  executor: "rust-worker",
  enforcement: "enforced",
  definitionBound: true,
  expected: snapshot(),
  now: () => Date.parse("2026-12-19T12:00:05.000Z"),
  ...patch,
});

async function exec(
  raw: unknown,
  options: {
    check?: GoalCheckDefinition;
    target?: GoalCheckTarget;
    before?: GoalVerificationSnapshot;
    after?: GoalVerificationSnapshot;
    result?: ExecutionResult;
  } = {},
) {
  const before = options.before ?? snapshot();
  const after = options.after ?? before;
  const calls: unknown[] = [];
  const observations: string[] = [];
  let n = 0;
  const res = await executeGoalCheck({
    check: options.check ?? check(),
    target: options.target ?? target(),
    observe: async () => {
      observations.push("observe");
      return n++ === 0 ? before : after;
    },
    runCommand: async (request) => {
      calls.push(request);
      observations.push("command");
      return options.result ?? ok(raw);
    },
  });
  return { res, calls, observations };
}

const reasons = (r: { qualification: { reasons: readonly string[] } }) => [...r.qualification.reasons];
const hasReason = (r: { qualification: { reasons: readonly string[] } }, code: string) => reasons(r).includes(code);
const validEvidence = (r: { evidence: any }) => {
  assert.ok(r.evidence, "expected evidence");
  const v = validateGoalCheckEvidence(r.evidence);
  assert.equal(v.ok, true, JSON.stringify(v));
};

describe("executeGoalCheck: capture contract and qualification", () => {
  it("accepts a complete passing test capture and preserves raw stream accounting", async () => {
    const stdout = `running tests\n${nodeReport()}`;
    const stderr = "warning: synthetic fixture\n";
    const raw = rawResult(stdout, stderr, { exit_code: 0 });
    const out = await exec(raw);
    validEvidence(out.res);
    assert.equal(out.res.outcome, "PASSED");
    assert.equal(out.res.qualification.qualified, true, JSON.stringify(out.res.qualification));
    assert.equal(out.res.qualification.satisfiesTestObligation, true);
    assert.equal(out.res.adapterFailure, null);
    assert.deepEqual(out.calls, [{ command: "npm test", timeout_secs: 300, capture_streams: true }]);
    assert.deepEqual(out.observations, ["observe", "command", "observe"], "observe once before and once after the command");
    const ev = out.res.evidence!;
    assert.equal(ev.identity.display, "npm test");
    assert.equal(ev.identity.cwd, "/work/tree");
    assert.equal(ev.identity.executor, "rust-worker");
    assert.equal(ev.identity.ordinal, 0);
    assert.equal(ev.process.exitCode, 0);
    assert.equal(ev.process.signal, null);
    assert.equal(ev.process.monotonicMs, 1250);
    assert.equal(ev.process.startUtc, "2026-12-19T12:00:03.750Z");
    assert.equal(ev.process.endUtc, "2026-12-19T12:00:05.000Z");
    assert.equal(ev.process.enforcement, "enforced");
    assert.equal(ev.process.cleanup, "complete");
    assert.equal(ev.streams.stdout.byteCount, Buffer.byteLength(stdout));
    assert.equal(ev.streams.stdout.sha256, sha(stdout));
    assert.equal(ev.streams.stdout.redactedHead, stdout);
    assert.equal(ev.streams.stdout.truncated, false);
    assert.equal(ev.streams.stdout.gapBytes, 0);
    assert.equal(ev.streams.stderr.sha256, sha(stderr));
    assert.deepEqual(ev.verdict, {
      status: "PASSED",
      failureKind: null,
      executed: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      filtering: false,
      definitionBound: true,
      deliverableBound: true,
      diagnosticSignature: null,
    });
  });

  it("keeps exit 0 with no test report unqualified and records the exact zero exit", async () => {
    const out = await exec(rawResult("ok, nothing ran\n"));
    validEvidence(out.res);
    assert.equal(out.res.outcome, "INCOMPLETE");
    assert.equal(out.res.qualification.qualified, false);
    assert.equal(hasReason(out.res, "COUNTS_MISSING"), true);
    assert.equal(hasReason(out.res, "STATUS_NOT_PASSED"), true);
    assert.equal(out.res.evidence!.process.exitCode, 0);
    assert.equal(out.res.evidence!.verdict.status, "INCOMPLETE");
    assert.equal(out.res.evidence!.verdict.failureKind, "EVIDENCE_INCOMPLETE");
    assert.equal(out.res.evidence!.verdict.executed, null);
  });

  it("treats a zero-test report as unqualified even when the command exits 0", async () => {
    const out = await exec(rawResult(nodeReport(0, 0, 0, 0, 0, 0)));
    validEvidence(out.res);
    assert.equal(out.res.outcome, "INCOMPLETE");
    assert.equal(out.res.qualification.qualified, false);
    assert.equal(hasReason(out.res, "NOOP_COMMAND"), true);
    assert.equal(hasReason(out.res, "COUNTS_MISSING"), false);
    assert.equal(out.res.evidence!.verdict.status, "INCOMPLETE");
    assert.equal(out.res.evidence!.verdict.executed, 0);
  });

  it("does not let empty Node test files count as executed tests through reporter wrappers", async () => {
    const emptySpec = "✔ empty.test.mjs (1.234ms)\n" + nodeReport(1, 1, 0, 0, 0, 0);
    const empty = await exec(rawResult(emptySpec));
    validEvidence(empty.res);
    assert.equal(empty.res.outcome, "INCOMPLETE");
    assert.equal(empty.res.qualification.qualified, false);
    assert.equal(empty.res.evidence!.verdict.executed, 0);
    assert.equal(empty.res.evidence!.verdict.passed, 0);
    assert.equal(hasReason(empty.res, "NOOP_COMMAND"), true);

    const mixedSpec = "✔ empty.test.mjs (1.234ms)\n✔ real test (0.500ms)\n" + nodeReport(2, 2, 0, 0, 0, 0);
    const mixed = await exec(rawResult(mixedSpec));
    validEvidence(mixed.res);
    assert.equal(mixed.res.outcome, "PASSED");
    assert.equal(mixed.res.evidence!.verdict.executed, 1);
    assert.equal(mixed.res.evidence!.verdict.passed, 1);

    const emptyTap = "1..1\nok 1 - /fixture/empty.test.mjs\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.0\n";
    const tap = await exec(rawResult(emptyTap));
    validEvidence(tap.res);
    assert.equal(tap.res.outcome, "INCOMPLETE");
    assert.equal(tap.res.evidence!.verdict.executed, 0);

    const spacedSpec = "✔ test dir/empty.test.js (88.181899ms)\n" + nodeReport(1, 1, 0, 0, 0, 0);
    const spaced = await exec(rawResult(spacedSpec));
    validEvidence(spaced.res);
    assert.equal(spaced.res.outcome, "INCOMPLETE");
    assert.equal(spaced.res.evidence!.verdict.executed, 0);

    const spacedTap = "1..1\nok 1 - test dir/empty.test.js\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.0\n";
    const tapSpaced = await exec(rawResult(spacedTap));
    validEvidence(tapSpaced.res);
    assert.equal(tapSpaced.res.outcome, "INCOMPLETE");
    assert.equal(tapSpaced.res.evidence!.verdict.executed, 0);

    const acrossStreams = await exec(rawResult("✔ empty.test.mjs (1.0ms)\n", nodeReport(1, 1, 0, 0, 0, 0)));
    validEvidence(acrossStreams.res);
    assert.equal(acrossStreams.res.outcome, "INCOMPLETE");
    assert.equal(acrossStreams.res.evidence!.verdict.executed, 0);
  });

  it("classifies a nonzero exit as a reproducible product failure with exact counts", async () => {
    const raw = rawResult(`not ok\n${nodeReport(3, 1, 2, 0, 0, 0)}`, "", { exit_code: 1 });
    const out = await exec(raw);
    validEvidence(out.res);
    assert.equal(out.res.outcome, "FAILED");
    assert.equal(out.res.qualification.qualified, false);
    assert.equal(hasReason(out.res, "EXIT_NONZERO"), true);
    assert.equal(hasReason(out.res, "TESTS_FAILED"), true);
    assert.equal(out.res.evidence!.verdict.status, "FAILED");
    assert.equal(out.res.evidence!.verdict.failureKind, "PRODUCT_FAILURE");
    assert.equal(out.res.evidence!.verdict.executed, 3);
    assert.equal(out.res.evidence!.verdict.passed, 1);
    assert.equal(out.res.evidence!.verdict.failed, 2);
  });

  it("preserves a Unix signal separately from exit 143 and maps it to a signal name", async () => {
    const raw = rawResult("", "", { exit_code: null, signal: 15 });
    const out = await exec(raw);
    validEvidence(out.res);
    assert.equal(out.res.outcome, "INCOMPLETE");
    assert.equal(out.res.evidence!.process.exitCode, null);
    assert.equal(out.res.evidence!.process.signal, "SIGTERM");
    assert.equal(out.res.evidence!.verdict.status, "FAILED");
    assert.equal(out.res.evidence!.verdict.failureKind, "SIGNAL");
    assert.equal(hasReason(out.res, "SIGNALED"), true);
    assert.equal(hasReason(out.res, "EXIT_UNKNOWN"), true);

    const literal = await exec(rawResult("", "", { exit_code: 143, signal: null }));
    validEvidence(literal.res);
    assert.equal(literal.res.evidence!.process.exitCode, 143);
    assert.equal(literal.res.evidence!.process.signal, null);
    assert.equal(hasReason(literal.res, "SIGNALED"), false);
    assert.equal(hasReason(literal.res, "EXIT_NONZERO"), true);
  });

  it("records timeout and incomplete cleanup without inventing an exit or counts", async () => {
    const raw = rawResult("partial output\n", "", { exit_code: null, timed_out: true });
    const out = await exec(raw);
    validEvidence(out.res);
    assert.equal(out.res.outcome, "INCOMPLETE");
    assert.equal(out.res.evidence!.process.timedOut, true);
    assert.equal(out.res.evidence!.process.cleanup, "incomplete");
    assert.equal(out.res.evidence!.verdict.status, "FAILED");
    assert.equal(out.res.evidence!.verdict.failureKind, "TIMEOUT");
    assert.equal(hasReason(out.res, "TIMED_OUT"), true);
    assert.equal(hasReason(out.res, "CLEANUP_INCOMPLETE"), true);
  });

  it("scans an adversarial summary line in bounded time (no cubic vitest-summary regex)", async () => {
    // A 16 KB whitespace run after "Tests" made the old summary pattern cubic: 4000 spaces took about 38 s.
    const hostile = ` ✓ test/a.test.ts\nTests${" ".repeat(16_000)}x\n`;
    const started = Date.now();
    const out = await exec(rawResult(hostile), { check: check({ command: "vitest run" }) });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `the report scan took ${elapsed} ms`);
    assert.equal(out.res.qualification.qualified, false);
    const real = await exec(rawResult(" ✓ test/a.test.ts\n Tests  2 passed (2)\n"), { check: check({ command: "vitest run" }) });
    assert.equal(real.res.qualification.qualified, true, JSON.stringify(real.res.qualification));
  });

  it("parses Node 22 TAP and common runner summaries with policy skipped counts", async () => {
    const tap = "1..2\n# tests 2\n# suites 1\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 12.3\n";
    const tapOut = await exec(rawResult(tap));
    validEvidence(tapOut.res);
    assert.equal(tapOut.res.qualification.qualified, true, JSON.stringify(tapOut.res.qualification));
    assert.equal(tapOut.res.evidence!.verdict.executed, 2);

    const cargo = "running 5 tests\ntest result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.20s\n";
    const cargoOut = await exec(rawResult(cargo), { check: check({ command: "cargo test --locked" }) });
    validEvidence(cargoOut.res);
    assert.equal(cargoOut.res.qualification.qualified, true, JSON.stringify(cargoOut.res.qualification));
    assert.equal(cargoOut.res.evidence!.verdict.executed, 5);

    const pytest = "==== 3 passed, 1 skipped in 0.42s ====\n";
    const pytestOut = await exec(rawResult(pytest), {
      check: check({ command: "pytest" }),
      target: target({ maxSkipped: 1 }),
    });
    validEvidence(pytestOut.res);
    assert.equal(pytestOut.res.qualification.qualified, true, JSON.stringify(pytestOut.res.qualification));
    assert.equal(pytestOut.res.evidence!.verdict.executed, 4);
    assert.equal(pytestOut.res.evidence!.verdict.passed, 3);
    assert.equal(pytestOut.res.evidence!.verdict.skipped, 1);

    const go = "--- PASS: TestOne (0.00s)\n--- PASS: TestTwo (0.01s)\nok\tfixture\t0.02s\n";
    const goOut = await exec(rawResult(go), { check: check({ command: "go test -v ./..." }) });
    validEvidence(goOut.res);
    assert.equal(goOut.res.qualification.qualified, true, JSON.stringify(goOut.res.qualification));
    assert.equal(goOut.res.evidence!.verdict.executed, 2);

    const jest = "PASS test/a.test.ts\nTests:       3 passed, 3 total\n";
    const jestOut = await exec(rawResult(jest), { check: check({ command: "jest" }) });
    validEvidence(jestOut.res);
    assert.equal(jestOut.res.qualification.qualified, true, JSON.stringify(jestOut.res.qualification));
    assert.equal(jestOut.res.evidence!.verdict.executed, 3);

    const vitest = " ✓ test/a.test.ts\n Tests  2 passed (2)\n";
    const vitestOut = await exec(rawResult(vitest), { check: check({ command: "vitest run" }) });
    validEvidence(vitestOut.res);
    assert.equal(vitestOut.res.qualification.qualified, true, JSON.stringify(vitestOut.res.qualification));
    assert.equal(vitestOut.res.evidence!.verdict.executed, 2);

    const unittest = "test_a ... ok\ntest_b ... skipped 'reason'\n\nRan 2 tests in 0.001s\n\nOK (skipped=1)\n";
    const unittestOut = await exec(rawResult(unittest), {
      check: check({ command: "python3 -m unittest" }),
      target: target({ maxSkipped: 1 }),
    });
    validEvidence(unittestOut.res);
    assert.equal(unittestOut.res.qualification.qualified, true, JSON.stringify(unittestOut.res.qualification));
    assert.equal(unittestOut.res.evidence!.verdict.executed, 2);
    assert.equal(unittestOut.res.evidence!.verdict.skipped, 1);

    const mocha = "  3 passing (12ms)\n";
    const mochaOut = await exec(rawResult(mocha), { check: check({ command: "mocha" }) });
    validEvidence(mochaOut.res);
    assert.equal(mochaOut.res.qualification.qualified, true, JSON.stringify(mochaOut.res.qualification));
    assert.equal(mochaOut.res.evidence!.verdict.executed, 3);

    const incidental = await exec(rawResult("3 passing checks\n"), { check: check({ command: "mocha" }) });
    validEvidence(incidental.res);
    assert.equal(incidental.res.qualification.qualified, false);
    assert.equal(incidental.res.evidence!.verdict.executed, null);
    assert.equal(incidental.res.outcome, "INCOMPLETE");
  });

  it("records cancellation, unknown exit and unenforced execution as unqualified incomplete outcomes", async () => {
    const cancelled = await exec(rawResult(nodeReport(), "", { exit_code: null, cancelled: true }));
    validEvidence(cancelled.res);
    assert.equal(cancelled.res.outcome, "INCOMPLETE");
    assert.equal(cancelled.res.evidence!.verdict.failureKind, "CANCELLED");
    assert.equal(cancelled.res.evidence!.process.cleanup, "incomplete");
    assert.equal(hasReason(cancelled.res, "CANCELLED"), true);

    const unknown = await exec(rawResult("", "", { exit_code: null, signal: null }));
    validEvidence(unknown.res);
    assert.equal(unknown.res.outcome, "INCOMPLETE");
    assert.equal(unknown.res.evidence!.verdict.failureKind, "UNKNOWN_EXIT");
    assert.equal(hasReason(unknown.res, "EXIT_UNKNOWN"), true);

    const unenforced = await exec(rawResult(nodeReport()), { target: target({ enforcement: "unenforced" }) });
    validEvidence(unenforced.res);
    assert.equal(unenforced.res.outcome, "INCOMPLETE");
    assert.equal(unenforced.res.evidence!.process.enforcement, "unenforced");
    assert.equal(hasReason(unenforced.res, "ENFORCEMENT_NOT_APPLIED"), true);
  });

  it("rejects a non-EOF pipe end and never parses the observed prefix as a report", async () => {
    const stdout = nodeReport();
    const cap = capture(stdout, { end: "drain_timeout", capture_truncated: true });
    const out = await exec(rawResult(stdout, "", { stdoutCapture: cap }));
    validEvidence(out.res);
    assert.equal(out.res.outcome, "INCOMPLETE");
    assert.equal(out.res.evidence!.streams.stdout.captureTruncated, true);
    assert.equal(out.res.evidence!.verdict.status, "INCOMPLETE");
    assert.equal(out.res.evidence!.verdict.failureKind, "EVIDENCE_INCOMPLETE");
    assert.equal(out.res.evidence!.verdict.executed, null);
    assert.equal(hasReason(out.res, "TRUNCATED_REPORT"), true);
    assert.equal(out.res.evidence!.streams.stdout.sha256, sha(stdout));
  });

  it("binds expected identity fields and replays the definition digest during qualification", async () => {
    const definition = {
      id: "check-unit", kind: "test" as const, command: "npm test", cwd: ".", requirement: "required" as const,
      requirementIds: ["R1"], timeoutMs: 300_000, authority: "operator" as const, profileDigest: null,
    };
    const digest = goalCheckDefinitionDigest(definition);
    const out = await exec(rawResult(nodeReport()), {
      check: check({ definitionDigest: digest, authority: "operator", profileDigest: null }),
    });
    validEvidence(out.res);
    assert.equal(out.res.qualification.qualified, true, JSON.stringify(out.res.qualification));
    const expectation: CheckExpectation = {
      kind: "test", definitionDigest: digest, currentTreeHash: TREE, currentMaterialHash: H("4"), candidateId: "cand-1",
      requirementIds: ["R1"], scopeRevision: 2, goalId: "goal-1", attemptId: "att-1", planDigest: H("1"), policyDigest: H("3"),
      repoId: "repo-1", head: HEAD, worktreeRoot: "/work/tree", checkId: "check-unit", cwd: "/work/tree", display: "npm test",
      branch: "feature/goal", sessionId: "sess-1", turn: 1, definition,
    };
    type MutableEvidence = { identity: { checkId: string; cwd: string; display: string; definitionDigest: string }; candidate: { branch: string } };
    const mutated = JSON.parse(JSON.stringify(out.res.evidence)) as MutableEvidence;
    mutated.identity.checkId = "other-check";
    mutated.identity.cwd = "/work/tree/sub";
    mutated.identity.display = "other";
    mutated.candidate.branch = "other-branch";
    const verdict = qualifyCheck(mutated as never, expectation);
    assert.equal(verdict.qualified, false);
    for (const code of ["CHECK_ID_MISMATCH", "CWD_MISMATCH", "DISPLAY_MISMATCH", "BRANCH_MISMATCH"]) {
      assert.equal(verdict.reasons.includes(code), true, code);
    }
    const changedDigest = JSON.parse(JSON.stringify(out.res.evidence)) as MutableEvidence;
    changedDigest.identity.definitionDigest = H("9");
    const digestVerdict = qualifyCheck(changedDigest as never, expectation);
    assert.equal(digestVerdict.qualified, false);
    assert.equal(digestVerdict.reasons.includes("DEFINITION_DIGEST_MISMATCH"), true);
  });

  it("rejects complete captures whose count or digest does not describe the captured bytes", async () => {
    const stdout = nodeReport();
    const badCount = await exec(rawResult(stdout, "", {
      stdoutCapture: capture(stdout, { byte_count: 1, sha256: H("a") }),
    }));
    assert.equal(badCount.res.evidence, null);
    assert.equal(badCount.res.adapterFailure, "INVALID_CAPTURE");
    assert.equal(badCount.res.outcome, "INCOMPLETE");

    const badDigest = await exec(rawResult(stdout, "", {
      stdoutCapture: capture(stdout, { sha256: H("a") }),
    }));
    assert.equal(badDigest.res.evidence, null);
    assert.equal(badDigest.res.adapterFailure, "INVALID_CAPTURE");
  });

  it("strips the bridge's outer timeout clamp notice before parsing the runner JSON", async () => {
    const notice = "[Notice: timeout_secs clamped from 3600 to 1800 (NEXUS_MAX_TOOL_TIMEOUT_SECS)]\n";
    const out = await exec({}, {
      check: check({ timeoutMs: 3_600_000 }),
      result: { success: true, output: notice + JSON.stringify(rawResult(nodeReport(1, 1, 0, 0, 0, 0))) },
    });
    validEvidence(out.res);
    assert.equal(out.res.qualification.qualified, true, JSON.stringify(out.res.qualification));
    assert.equal(out.res.evidence!.streams.stdout.redactedHead.includes("Notice: timeout_secs"), false);
    assert.deepEqual(out.calls, [{ command: "npm test", timeout_secs: 3600, capture_streams: true }]);
  });

  it("folds bridge cancellation and timeout flags into a successful runner result", async () => {
    const raw = JSON.stringify(rawResult(nodeReport()));
    const cancelled = await exec({}, { result: { success: true, output: raw, cancelled: true } });
    validEvidence(cancelled.res);
    assert.equal(cancelled.res.outcome, "INCOMPLETE");
    assert.equal(cancelled.res.evidence!.process.cancelled, true);
    assert.equal(cancelled.res.evidence!.verdict.failureKind, "CANCELLED");
    assert.equal(hasReason(cancelled.res, "CANCELLED"), true);

    const timedOut = await exec({}, { result: { success: true, output: raw, timedOut: true } });
    validEvidence(timedOut.res);
    assert.equal(timedOut.res.outcome, "INCOMPLETE");
    assert.equal(timedOut.res.evidence!.process.timedOut, true);
    assert.equal(timedOut.res.evidence!.process.cleanup, "incomplete");
    assert.equal(timedOut.res.evidence!.verdict.failureKind, "TIMEOUT");
    assert.equal(hasReason(timedOut.res, "TIMED_OUT"), true);

    const unknown = await exec({}, { result: { success: true, output: raw, outcomeUnknown: true } });
    assert.equal(unknown.res.evidence, null);
    assert.equal(unknown.res.adapterFailure, "TRANSPORT_FAILURE");
  });

  it("returns invalid metadata instead of throwing on an out-of-range duration timestamp", async () => {
    const out = await exec(rawResult("", "", { duration_ms: 9_000_000_000_000_000 }));
    assert.equal(out.res.evidence, null);
    assert.equal(out.res.adapterFailure, "INVALID_RESULT");
    assert.equal(out.res.outcome, "INCOMPLETE");
    assert.equal(out.res.qualification.qualified, false);
  });

  it("requires streams metadata and fabricates no evidence when it is missing", async () => {
    const raw: any = rawResult("ok\n");
    delete raw.streams;
    const out = await exec(raw);
    assert.equal(out.res.evidence, null);
    assert.equal(out.res.adapterFailure, "STREAMS_MISSING");
    assert.equal(out.res.outcome, "INCOMPLETE");
    assert.equal(out.res.qualification.qualified, false);
    assert.deepEqual(reasons(out.res), ["NO_EVIDENCE"]);
    assert.equal(out.calls.length, 1);
  });

  it("rejects malformed capture metadata and transport failures with distinct adapter failures", async () => {
    const badCapture = capture("ok\n", { sha256: "not-a-digest" });
    const bad = await exec(rawResult("ok\n", "", { stdoutCapture: badCapture }));
    assert.equal(bad.res.evidence, null);
    assert.equal(bad.res.adapterFailure, "INVALID_CAPTURE");

    const malformed = await exec({}, { result: { success: true, output: "not json" } });
    assert.equal(malformed.res.evidence, null);
    assert.equal(malformed.res.adapterFailure, "INVALID_RESULT");

    const denied = await exec({}, { result: { success: false, output: "", error: "read-only denial", denialReason: "READ_ONLY_DENIED" } });
    assert.equal(denied.res.evidence, null);
    assert.equal(denied.res.adapterFailure, "POLICY_REFUSAL");

    const spawn = await exec({}, { result: { success: false, output: "", error: "Failed to execute 'npm test' via bash: ENOENT" } });
    assert.equal(spawn.res.evidence, null);
    assert.equal(spawn.res.adapterFailure, "SPAWN_ERROR");

    const transport = await exec({}, { result: { success: false, output: "", error: "RPC worker stopped", outcomeUnknown: true } });
    assert.equal(transport.res.evidence, null);
    assert.equal(transport.res.adapterFailure, "TRANSPORT_FAILURE");
  });

  it("rejects a marker offset that does not match the runner's truncation marker", async () => {
    const fullHead = "head\n";
    const fullTail = "tail\n";
    const display = `${fullHead}wrong marker${fullTail}`;
    const cap = capture(display, {
      byte_count: 100_000,
      sha256: H("a"),
      omitted_bytes: 50_000,
      marker_offset: Buffer.byteLength(fullHead),
    });
    const out = await exec(rawResult(display, "", { stdoutCapture: cap }));
    assert.equal(out.res.evidence, null);
    assert.equal(out.res.adapterFailure, "MARKER_MISMATCH");
  });

  it("rejects a marker of the right length whose omitted-byte count disagrees with the capture", async () => {
    // Same width as the true marker (8000 vs 8001), so only the byte comparison can tell them apart.
    const head = "head\n";
    const tail = "tail\n";
    const display = `${head}${MARKER(8_000)}${tail}`;
    const cap = capture(display, {
      byte_count: 16_000,
      sha256: H("a"),
      omitted_bytes: 8_001,
      marker_offset: Buffer.byteLength(head),
    });
    const out = await exec(rawResult(display, "", { stdoutCapture: cap }));
    assert.equal(out.res.evidence, null);
    assert.equal(out.res.adapterFailure, "MARKER_MISMATCH");
  });

  it("handles huge split streams: exact counts, capped redacted excerpts, marker exclusion and a tail report", async () => {
    const secret = "sk-Qx7Km2Vb9LrTz4Wd8Ns3Hc6Yp1Jf5Ge0UaXo2RtBq9";
    const report = "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.20s\n";
    const head = secret + "\n" + "x".repeat(16_000 - secret.length - 1);
    const tail = "y".repeat(16_000 - report.length - 1) + "\n" + report;
    const omitted = 8_000;
    const display = head + MARKER(omitted) + tail;
    const byteCount = 16_000 + omitted + 16_000;
    const cap = capture(display, {
      byte_count: byteCount,
      sha256: H("a"),
      omitted_bytes: omitted,
      marker_offset: Buffer.byteLength(head),
    });
    const out = await exec(rawResult(display, "", { stdoutCapture: cap }), {
      check: check({ command: "cargo test --locked" }),
    });
    validEvidence(out.res);
    assert.equal(out.res.qualification.qualified, true, JSON.stringify(out.res.qualification));
    assert.equal(out.res.evidence!.streams.stdout.byteCount, byteCount);
    assert.equal(out.res.evidence!.streams.stdout.sha256, H("a"));
    const s = out.res.evidence!.streams.stdout;
    assert.equal(s.captureTruncated, false);
    assert.equal(s.truncated, true);
    assert.ok(Buffer.byteLength(s.redactedHead) <= 8192);
    assert.ok(Buffer.byteLength(s.redactedTail) <= 8192);
    assert.equal(s.gapBytes, byteCount - Buffer.byteLength(s.redactedHead) - Buffer.byteLength(s.redactedTail));
    assert.equal(s.redactedHead.includes(secret), false);
    assert.equal(s.redactedTail.includes(secret), false);
    assert.equal(s.redactedHead.includes("TRUNCATED"), false);
    assert.equal(s.redactedTail.includes("TRUNCATED"), false);
    assert.equal(out.res.evidence!.verdict.executed, 2);
    assert.equal(out.res.evidence!.verdict.passed, 2);
  });

  it("redacts a secret crossing the 8 KiB excerpt split before splitting the stream", async () => {
    const secret = "sk-" + "A".repeat(30);
    const stdout = "x".repeat(8182) + secret + "y".repeat(200) + "\n" + nodeReport();
    const out = await exec(rawResult(stdout));
    validEvidence(out.res);
    assert.equal(out.res.qualification.qualified, true, JSON.stringify(out.res.qualification));
    const stream = out.res.evidence!.streams.stdout;
    assert.equal(stream.redactedHead.includes("sk-AAAA"), false);
    assert.equal(stream.redactedTail.includes("sk-AAAA"), false);
    assert.equal((stream.redactedHead + stream.redactedTail).includes(secret), false);
    assert.equal((stream.redactedHead + stream.redactedTail).includes("sk-"), false);
  });

  it("fails closed when a display gap can hide Node wrapper passes from the summary", async () => {
    const wrapper = "✔ empty.test.js (1.000ms)\n";
    const head = wrapper.repeat(100) + "x".repeat(16_000 - wrapper.length * 100);
    const summary = nodeReport(1020, 1020, 0, 0, 0, 0);
    let tail = wrapper.repeat(100) + summary;
    tail += "z".repeat(16_000 - Buffer.byteLength(tail));
    const display = head + MARKER(1_000) + tail;
    const cap = capture(display, {
      byte_count: 33_000,
      sha256: H("a"),
      omitted_bytes: 1_000,
      marker_offset: Buffer.byteLength(head),
    });
    const out = await exec(rawResult(display, "", { stdoutCapture: cap }));
    validEvidence(out.res);
    assert.equal(out.res.qualification.qualified, false);
    assert.equal(out.res.evidence!.verdict.executed, null);
    assert.equal(out.res.evidence!.verdict.status, "INCOMPLETE");
    assert.equal(out.res.outcome, "INCOMPLETE");
  });

  it("never parses a report across a display gap or across stdout and stderr", async () => {
    const partialHead = "ℹ tests 2\nℹ suites 1";
    const head = "x".repeat(16_000 - Buffer.byteLength(partialHead) - 1) + "\n" + partialHead;
    const tailPrefix = "ℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1.0\n";
    const tail = tailPrefix + "y".repeat(16_000 - Buffer.byteLength(tailPrefix));
    const display = head + MARKER(1_000) + tail;
    const cap = capture(display, {
      byte_count: 33_000,
      sha256: H("a"),
      omitted_bytes: 1_000,
      marker_offset: Buffer.byteLength(head),
    });
    const gapped = await exec(rawResult(display, "", { stdoutCapture: cap }));
    validEvidence(gapped.res);
    assert.equal(gapped.res.qualification.qualified, false);
    assert.equal(gapped.res.evidence!.verdict.executed, null);
    assert.equal(gapped.res.outcome, "INCOMPLETE");

    const acrossStreams = await exec(rawResult(
      "ℹ tests 1\nℹ suites 1",
      "ℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1.0\n",
    ));
    validEvidence(acrossStreams.res);
    assert.equal(acrossStreams.res.qualification.qualified, false);
    assert.equal(acrossStreams.res.evidence!.verdict.executed, null);
    assert.equal(acrossStreams.res.outcome, "INCOMPLETE");
  });

  it("excludes clamp notices from evidence and report parsing", async () => {
    const notice = "[Notice: timeout_secs clamped from 7200 to 1800 (NEXUS_MAX_TOOL_TIMEOUT_SECS)]\n";
    const raw = rawResult(nodeReport(1, 1, 0, 0, 0, 0), "", {
      clamp_notice: notice,
      stdoutCapture: capture(notice + nodeReport(1, 1, 0, 0, 0, 0)),
    });
    // Even if an older worker leaves the notice in stdout, the consumer excludes it.
    raw.stdout = notice + nodeReport(1, 1, 0, 0, 0, 0);
    const out = await exec(raw);
    validEvidence(out.res);
    assert.equal(out.res.qualification.qualified, true, JSON.stringify(out.res.qualification));
    assert.equal(out.res.evidence!.streams.stdout.redactedHead.startsWith(notice), false);
    assert.equal(out.res.evidence!.verdict.executed, 1);
  });

  it("preserves decode errors and refuses incomplete evidence", async () => {
    const cap = capture("bad \uFFFD bytes\n", { decode_error: true, sha256: H("b") });
    const out = await exec(rawResult("bad \uFFFD bytes\n", "", { stdoutCapture: cap }));
    validEvidence(out.res);
    assert.equal(out.res.outcome, "INCOMPLETE");
    assert.equal(out.res.evidence!.streams.stdout.decodeError, true);
    assert.equal(out.res.evidence!.verdict.status, "INCOMPLETE");
    assert.equal(out.res.evidence!.verdict.failureKind, "EVIDENCE_INCOMPLETE");
    assert.equal(hasReason(out.res, "DECODE_ERROR"), true);
  });

  it("refuses a filtered test command even when its report passes", async () => {
    const out = await exec(rawResult(nodeReport(1, 1, 0, 0, 0, 0)), {
      check: check({ command: "node --test test/one.test.ts" }),
    });
    validEvidence(out.res);
    assert.equal(out.res.qualification.qualified, false);
    assert.equal(hasReason(out.res, "FILTERED"), true);
    assert.equal(out.res.evidence!.verdict.filtering, true);
    assert.equal(out.res.outcome, "INCOMPLETE");
  });

  it("lets a build check pass without test counts but never satisfy a test obligation", async () => {
    const build = await exec(rawResult("compiled\n"), { check: check({ id: "build", kind: "build", command: "npm run build" }) });
    validEvidence(build.res);
    assert.equal(build.res.qualification.qualified, true, JSON.stringify(build.res.qualification));
    assert.equal(build.res.qualification.satisfiesTestObligation, false);
    assert.equal(build.res.evidence!.verdict.executed, null);
    assert.equal(build.res.evidence!.verdict.filtering, null);
    assert.equal(build.res.outcome, "PASSED");
  });

  it("records a failing binding flag and snapshot drift as unqualified evidence", async () => {
    const unbound = await exec(rawResult(nodeReport()), { target: target({ definitionBound: false }) });
    validEvidence(unbound.res);
    assert.equal(unbound.res.qualification.qualified, false);
    assert.equal(hasReason(unbound.res, "DEFINITION_UNBOUND"), true);
    assert.equal(unbound.res.outcome, "INCOMPLETE");

    const deliverable = await exec(rawResult(nodeReport()), { target: target({ deliverableBound: false }) });
    assert.equal(hasReason(deliverable.res, "DELIVERABLE_UNBOUND"), true);

    const drift = await exec(rawResult(nodeReport()), { after: snapshot({ tree: "c".repeat(40) }) });
    validEvidence(drift.res);
    assert.equal(drift.res.qualification.qualified, false);
    assert.equal(drift.res.evidence!.verdict.deliverableBound, false);
    assert.equal(hasReason(drift.res, "DELIVERABLE_CHANGED"), true);
    assert.equal(hasReason(drift.res, "STALE_TREE"), true);
    assert.equal(drift.res.outcome, "INCOMPLETE");

    const material = await exec(rawResult(nodeReport()), { after: snapshot({ materialHash: H("5") }) });
    assert.equal(hasReason(material.res, "MATERIAL_CHANGED"), true);
    assert.equal(material.res.outcome, "INCOMPLETE");

    const expectedMismatch = await exec(rawResult(nodeReport()), {
      before: snapshot({ head: "d".repeat(40), candidateId: "cand-2" }),
      after: snapshot({ head: "d".repeat(40), candidateId: "cand-2" }),
    });
    validEvidence(expectedMismatch.res);
    assert.equal(hasReason(expectedMismatch.res, "HEAD_MISMATCH"), true);
    assert.equal(hasReason(expectedMismatch.res, "CANDIDATE_MISMATCH"), true);
    assert.equal(expectedMismatch.res.qualification.qualified, false);
  });

  it("maps context identity and expectation mismatches into qualification reasons", async () => {
    const out = await exec(rawResult(nodeReport()), {
      target: target({ goalId: "goal-2", attemptId: "att-2", planDigest: H("9"), policyDigest: H("8") }),
    });
    validEvidence(out.res);
    assert.equal(out.res.qualification.qualified, true, "expectation is built from the same target fields");

    const mismatched = await exec(rawResult(nodeReport()), {
      target: target({ expected: snapshot({ scopeRevision: 3, repoId: "repo-2", worktreeRoot: "/work/other" }) }),
    });
    validEvidence(mismatched.res);
    assert.equal(mismatched.res.qualification.qualified, false);
    assert.equal(hasReason(mismatched.res, "SCOPE_MISMATCH"), true);
    assert.equal(hasReason(mismatched.res, "REPO_MISMATCH"), true);
    assert.equal(hasReason(mismatched.res, "DELIVERABLE_UNBOUND"), true);
  });

  it("rejects an invalid check definition before observing or invoking the command", async () => {
    let calls = 0;
    await assert.rejects(async () => {
      await executeGoalCheck({
        check: check({ command: "  " }),
        target: target(),
        observe: async () => snapshot(),
        runCommand: async () => { calls++; return ok(rawResult(nodeReport())); },
      });
    }, /command/);
    assert.equal(calls, 0);

    let unsafeObserves = 0;
    let unsafeCalls = 0;
    await assert.rejects(async () => {
      await executeGoalCheck({
        check: check({ cwd: "../outside" }),
        target: target(),
        observe: async () => { unsafeObserves++; return snapshot(); },
        runCommand: async () => { unsafeCalls++; return ok(rawResult(nodeReport())); },
      });
    }, /cwd/);
    assert.equal(unsafeObserves, 0);
    assert.equal(unsafeCalls, 0);

    let longCalls = 0;
    await assert.rejects(async () => {
      await executeGoalCheck({
        check: check({ command: "é".repeat(2100) }),
        target: target(),
        observe: async () => snapshot(),
        runCommand: async () => { longCalls++; return ok(rawResult(nodeReport())); },
      });
    }, /command/);
    assert.equal(longCalls, 0);
  });

  it("executes a standalone advisory check while plan validation still requires a required check", async () => {
    const out = await exec(rawResult(nodeReport()), { check: check({ requirement: "advisory" }) });
    validEvidence(out.res);
    assert.equal(out.res.outcome, "PASSED");
    assert.equal(out.res.qualification.qualified, true, JSON.stringify(out.res.qualification));
  });
});

describe("runGoalVerificationPlan: serial deterministic checks", () => {
  const planContext = (patch: Partial<GoalVerificationPlanContext> = {}): GoalVerificationPlanContext => ({
    goalId: "goal-1",
    sessionId: "sess-1",
    attemptId: "att-1",
    turn: 1,
    planDigest: H("1"),
    policyDigest: H("3"),
    executor: "rust-worker",
    enforcement: "enforced",
    definitionBound: true,
    expected: snapshot(),
    now: () => Date.parse("2026-12-19T12:00:05.000Z"),
    ...patch,
  });

  it("stops at the first required failure, marks later checks NOT_RUN and calls no evaluator", async () => {
    const checks = [
      check({ id: "first", command: "npm test" }),
      check({ id: "second", command: "npm run build", kind: "build" }),
      check({ id: "third", command: "npm run lint", kind: "lint" }),
      check({ id: "advisory", command: "npm audit", requirement: "advisory" }),
    ];
    const invoked: string[] = [];
    let observes = 0;
    const plan = await runGoalVerificationPlan({
      checks,
      context: planContext(),
      observe: async () => { observes++; return snapshot(); },
      runCommand: async (request) => {
        invoked.push(request.command);
        if (request.command === "npm run build") return ok(rawResult("build failed\n", "", { exit_code: 2 }));
        return ok(rawResult(nodeReport()));
      },
    });
    assert.deepEqual(invoked, ["npm test", "npm run build"]);
    assert.equal(observes, 4, "two observations per executed check only");
    assert.equal(plan.commandCalls, 2);
    assert.deepEqual(plan.entries.map((e) => [e.checkId, e.outcome]), [
      ["first", "PASSED"],
      ["second", "FAILED"],
      ["third", "NOT_RUN"],
      ["advisory", "NOT_RUN"],
    ]);
    assert.equal(plan.entries[2]!.result, null);
    assert.equal(plan.entries[3]!.result, null);
    assert.deepEqual(plan.items.map((i) => [i.ordinal, i.checkId, i.requirement, i.outcome]), [
      [0, "first", "required", "PASSED"],
      [1, "second", "required", "FAILED"],
      [2, "third", "required", "NOT_RUN"],
      [3, "advisory", "advisory", "NOT_RUN"],
    ]);
    assert.equal(plan.plan.verdict, "FAILED");
    assert.equal(plan.plan.firstFailureIndex, 1);
    assert.equal(plan.plan.valid, true, JSON.stringify(plan.plan.violations));
  });

  it("continues after an advisory failure and lets later required passes determine the verdict", async () => {
    const invoked: string[] = [];
    const plan = await runGoalVerificationPlan({
      checks: [
        check({ id: "advisory", command: "npm audit", requirement: "advisory" }),
        check({ id: "required", command: "npm test" }),
      ],
      context: planContext(),
      observe: async () => snapshot(),
      runCommand: async (request) => {
        invoked.push(request.command);
        if (request.command === "npm audit") return ok(rawResult("audit failed\n", "", { exit_code: 1 }));
        return ok(rawResult(nodeReport()));
      },
    });
    assert.deepEqual(invoked, ["npm audit", "npm test"]);
    assert.equal(plan.entries[0]!.outcome, "FAILED");
    assert.equal(plan.entries[1]!.outcome, "PASSED");
    assert.equal(plan.plan.verdict, "PASSED");
    assert.equal(plan.plan.firstFailureIndex, null);
    assert.equal(plan.plan.valid, true, JSON.stringify(plan.plan.violations));
  });

  it("stops as INCOMPLETE on a timed-out required check and never runs later checks", async () => {
    const invoked: string[] = [];
    const plan = await runGoalVerificationPlan({
      checks: [
        check({ id: "slow", command: "npm test", timeoutMs: 5_001 }),
        check({ id: "later", command: "npm run build", kind: "build" }),
      ],
      context: planContext(),
      observe: async () => snapshot(),
      runCommand: async (request) => {
        invoked.push(request.command);
        return ok(rawResult("partial\n", "", { exit_code: null, timed_out: true }));
      },
    });
    assert.deepEqual(invoked, ["npm test"]);
    assert.equal(plan.entries[0]!.outcome, "INCOMPLETE");
    assert.equal(plan.entries[1]!.outcome, "NOT_RUN");
    assert.equal(plan.plan.verdict, "INCOMPLETE");
    assert.equal(plan.plan.firstFailureIndex, 0);
    assert.equal(plan.entries[0]!.result!.qualification.qualified, false);
  });

  it("runs multiple required checks in order and reports the combined pass", async () => {
    const invoked: string[] = [];
    const plan = await runGoalVerificationPlan({
      checks: [
        check({ id: "tests", command: "npm test" }),
        check({ id: "build", command: "npm run build", kind: "build" }),
      ],
      context: planContext(),
      observe: async () => snapshot(),
      runCommand: async (request) => {
        invoked.push(request.command);
        return ok(rawResult(request.command === "npm test" ? nodeReport() : "built\n"));
      },
    });
    assert.deepEqual(invoked, ["npm test", "npm run build"]);
    assert.deepEqual(plan.entries.map((e) => e.outcome), ["PASSED", "PASSED"]);
    assert.equal(plan.plan.verdict, "PASSED");
    assert.equal(plan.plan.valid, true);
    assert.equal(plan.entries[1]!.result!.qualification.satisfiesTestObligation, false);
  });

  it("rejects invalid plans before any observation or command", async () => {
    for (const checks of [
      [],
      [check({ id: "only-advisory", requirement: "advisory" })],
      [check({ id: "dup" }), check({ id: "dup" })],
    ]) {
      let calls = 0;
      let observes = 0;
      await assert.rejects(async () => {
        await runGoalVerificationPlan({
          checks,
          context: planContext(),
          observe: async () => { observes++; return snapshot(); },
          runCommand: async () => { calls++; return ok(rawResult(nodeReport())); },
        });
      }, /plan|check|required|duplicate/i);
      assert.equal(calls, 0);
      assert.equal(observes, 0);
    }
  });
});

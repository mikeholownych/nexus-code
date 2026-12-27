import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  GOAL_DEFAULT_CHECK_TIMEOUT_MS,
  GOAL_MAX_CHECK_TIMEOUT_MS,
  GOAL_MAX_TIMEOUT_MS,
  admitGoalContract,
  createGoalRecord,
  goalCheckDefinitionDigest,
  goalContractDigest,
  projectGoal,
  reduceGoalEvent,
  validateGoalRecord,
  type GoalAdmissionInput,
  type GoalContract,
  type GoalEvent,
  type GoalRecord,
} from "../src/goal_reducer.js";
import { parseGoalCommandLine } from "../src/goal_options.js";
import { runGoalVerificationPlan } from "../src/goal_verification.js";
import type { GoalRunCommandRequest } from "../src/goal_verification.js";
import type { ExecutionResult } from "../src/types.js";

const H = (c: string) => c.repeat(64);
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);
const CAND_TREE = "c".repeat(40);

const candidate = (patch: Record<string, unknown> = {}) => ({
  repoId: "repo-1",
  branch: "feature/goal",
  head: HEAD,
  tree: CAND_TREE,
  materialHash: H("4"),
  candidateId: "cand-1",
  scopeRevision: 1,
  worktreeRoot: "/work/tree",
  ...patch,
});

function input(patch: Partial<GoalAdmissionInput> = {}): GoalAdmissionInput {
  return {
    goalId: "goal-1",
    sessionId: "sess-1",
    objective: "Fix the parser and preserve documented API behavior",
    worktree: { worktreeRoot: "/work/tree", repoId: "repo-1", branch: "feature/goal", head: HEAD, tree: TREE },
    maxAllowedTokens: 200_000,
    checks: [{
      id: "tests",
      kind: "test",
      command: "npm test",
      cwd: ".",
      requirement: "required",
      requirementIds: ["R1"],
      authority: "operator",
    }],
    requirements: [{ id: "R1" }],
    review: { independentRequired: true },
    ...patch,
  };
}

function contract(patch: Partial<GoalAdmissionInput> = {}): GoalContract {
  const result = admitGoalContract(input(patch));
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.contract;
}

function newRecord(patch: Partial<GoalAdmissionInput> = {}, driverGeneration = 1): GoalRecord {
  return createGoalRecord(contract(patch), { driverGeneration });
}

const toEvent = (record: GoalRecord, body: Record<string, unknown>): GoalEvent =>
  ({ driverGeneration: record.driverGeneration, ...body }) as unknown as GoalEvent;
const reduce = (record: GoalRecord, body: Record<string, unknown>) => reduceGoalEvent(record, toEvent(record, body));
const step = (record: GoalRecord, body: Record<string, unknown>): GoalRecord => {
  const result = reduce(record, body);
  assert.equal(result.accepted, true, `${String(body["type"])} rejected: ${result.reason}`);
  return result.record;
};
const rejected = (record: GoalRecord, body: Record<string, unknown>, reason: string) => {
  const result = reduce(record, body);
  assert.equal(result.accepted, false, `${String(body["type"])} should reject`);
  assert.equal(result.reason, reason);
  return result.record;
};

const started = (record: GoalRecord): GoalRecord => step(record, { type: "start_planning" });
const reserved = (record: GoalRecord, attemptId = "att-1"): GoalRecord =>
  step(record, { type: "reserve_attempt", attemptId });
const candidateSettled = (record: GoalRecord, attemptId = "att-1", snap = candidate()): GoalRecord => {
  let current = reserved(record, attemptId);
  current = step(current, { type: "dispatch_attempt" });
  return step(current, { type: "settle_attempt", outcome: "candidate", candidate: snap });
};
const checkPassed = (record: GoalRecord, evidence = [H("e")]): GoalRecord =>
  step(record, {
    type: "record_check_result",
    planDigest: record.contract.planDigest,
    candidateId: "cand-1",
    outcome: "PASSED",
    evidenceDigests: evidence,
  });
const checkFailed = (record: GoalRecord): GoalRecord =>
  step(record, {
    type: "record_check_result",
    planDigest: record.contract.planDigest,
    candidateId: "cand-1",
    outcome: "FAILED",
    evidenceDigests: [],
    failureKind: "PRODUCT_FAILURE",
  });
const reviewPassed = (record: GoalRecord, decisionId?: string): GoalRecord =>
  step(record, { type: "record_review", candidateId: "cand-1", verdict: "PASS", digest: H("d"), ...(decisionId ? { decisionId } : {}) });
const toReadyForReview = (): GoalRecord => checkPassed(candidateSettled(started(newRecord())));
const toReadyForSeal = (): GoalRecord => reviewPassed(toReadyForReview());
const sealed = (): GoalRecord => {
  let current = toReadyForSeal();
  current = step(current, { type: "prepare_seal", intentId: "seal-1", manifestDigest: H("f") });
  return step(current, { type: "commit_seal", intentId: "seal-1", receiptDigest: H("9") });
};
const errorCodes = (result: { ok: false; errors: Array<{ code: string }> }) => result.errors.map((e) => e.code);

describe("admitGoalContract: strict authority, paths, coverage and bounds", () => {
  it("admits a valid contract with stable digests and freezes the result", () => {
    const result = admitGoalContract(input());
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const c = result.contract;
    assert.equal(c.schema, 1);
    assert.equal(c.planDigest, goalContractDigest(c));
    assert.equal(c.objectiveSha256, createHash("sha256").update(c.objective).digest("hex"));
    assert.equal(c.checks.length, 1);
    assert.equal(c.checks[0]!.definitionDigest, goalCheckDefinitionDigest({
      id: "tests", kind: "test", command: "npm test", cwd: ".", requirement: "required",
      requirementIds: ["R1"], timeoutMs: GOAL_DEFAULT_CHECK_TIMEOUT_MS, authority: "operator", profileDigest: null,
    }));
    assert.deepEqual(c.requirements, [{ id: "R1", kind: "feature", evidenceClass: "check", checkIds: ["tests"] }]);
    assert.equal(Object.isFrozen(c), true);
    assert.equal(Object.isFrozen(c.checks[0]), true);
    assert.deepEqual(admitGoalContract(input()), result, "admission is deterministic");
  });

  it("changes plan digest when a check definition or bound changes and keeps definition digests bound to fields", () => {
    const base = contract();
    const changed = contract({ checks: [{ ...input().checks[0]!, command: "npm run test:unit" }] });
    assert.notEqual(base.planDigest, changed.planDigest);
    assert.notEqual(base.checks[0]!.definitionDigest, changed.checks[0]!.definitionDigest);
    const bounded = contract({ bounds: { maxTurns: 3, maxTokens: 5000, timeoutMs: 60_000, checkTimeoutMs: 120_000 } });
    assert.deepEqual(bounded.bounds, { maxTurns: 3, maxTokens: 5000, timeoutMs: 60_000, checkTimeoutMs: 60_000 });
    assert.equal(bounded.checks[0]!.timeoutMs, 60_000);
    const clipped = contract({ bounds: { checkTimeoutMs: 2_000 } });
    assert.equal(clipped.checks[0]!.timeoutMs, 2_000);
    const explicit = contract({
      bounds: { checkTimeoutMs: 10_000 },
      checks: [{ ...input().checks[0]!, timeoutMs: 3_000 }],
    });
    assert.equal(explicit.checks[0]!.timeoutMs, 3_000);
  });

  it("admits a hard requirement covered by an operator check and a profile check and creates a valid record", () => {
    const admitted = admitGoalContract(input({
      checks: [
        { ...input().checks[0]!, id: "operator", requirementIds: ["R1"], authority: "operator" },
        { id: "profile", kind: "build", command: "npm run build", cwd: ".", requirement: "required", requirementIds: ["R1"], authority: "approved-profile", profileDigest: H("8") },
      ],
      requirements: [{ id: "R1", kind: "constraint" }],
    }));
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    if (!admitted.ok) return;
    assert.deepEqual(admitted.contract.requirements[0]!.checkIds, ["operator", "profile"]);
    const record = createGoalRecord(admitted.contract, { driverGeneration: 1 });
    assert.equal(validateGoalRecord(record).ok, true);
  });

  it("maps requirement coverage: operator-bound hard checks, review coverage and machine-only approval", () => {
    const withReview = contract({
      checks: [{ ...input().checks[0]!, requirementIds: ["R1"] }],
      requirements: [{ id: "R1" }, { id: "R2" }],
    });
    assert.equal(withReview.requirements.find((r) => r.id === "R2")?.evidenceClass, "review");

    const hard = contract({
      checks: [
        { ...input().checks[0]!, id: "hard", requirementIds: ["R2"] },
        { id: "profile", kind: "build", command: "npm run build", cwd: ".", requirement: "required", requirementIds: ["R1"], authority: "approved-profile", profileDigest: H("8") },
      ],
      requirements: [{ id: "R1" }, { id: "R2", kind: "constraint" }],
    });
    assert.equal(hard.requirements.find((r) => r.id === "R2")?.evidenceClass, "check");
    assert.deepEqual(hard.requirements.find((r) => r.id === "R2")?.checkIds, ["hard"]);

    const machineOnly = contract({
      requirements: [{ id: "R1" }],
      review: { independentRequired: false, machineOnlyApproval: { approvedBy: "release-owner", approvalDigest: H("7") } },
    });
    assert.equal(machineOnly.review.independentRequired, false);
    assert.equal(machineOnly.review.approvalDigest, H("7"));
    assert.equal(machineOnly.checks[0]!.authority, "operator");
  });

  it("rejects malformed objective, identity, worktree paths and bounds", () => {
    const bad = admitGoalContract(input({
      goalId: "team-1",
      sessionId: "bad id",
      objective: "",
      worktree: { worktreeRoot: "/work/../etc", repoId: "repo bad", branch: "", head: "short", tree: "zz" },
      bounds: { maxTurns: 0, maxTokens: 300_000, timeoutMs: GOAL_MAX_TIMEOUT_MS + 1, checkTimeoutMs: GOAL_MAX_CHECK_TIMEOUT_MS + 1 },
    }));
    assert.equal(bad.ok, false);
    if (bad.ok) return;
    const codes = new Set(errorCodes(bad));
    for (const code of ["INVALID_GOAL_ID", "INVALID_SESSION_ID", "OBJECTIVE_EMPTY", "INVALID_PATH", "INVALID_REPO", "INVALID_BRANCH", "INVALID_HEAD", "INVALID_TREE", "INVALID_BOUND", "BOUND_EXCEEDS_POLICY"]) {
      assert.equal(codes.has(code), true, code);
    }
    const long = admitGoalContract(input({ objective: "x".repeat(24_001) }));
    assert.equal(long.ok, false);
    if (!long.ok) assert.ok(errorCodes(long).includes("OBJECTIVE_TOO_LONG"));
    const nul = admitGoalContract(input({ objective: "ok\0bad" }));
    assert.equal(nul.ok, false);
    if (!nul.ok) assert.ok(errorCodes(nul).includes("INVALID_OBJECTIVE"));
    const unknown = admitGoalContract({ ...input(), extra: true } as unknown as GoalAdmissionInput);
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.ok(errorCodes(unknown).includes("UNKNOWN_KEY"));
    const rootEscape = admitGoalContract(input({ worktree: { ...input().worktree, worktreeRoot: "/" } }));
    assert.equal(rootEscape.ok, true, "root is an absolute normalized path");
  });

  it("rejects malformed check definitions, inline secrets, unsafe cwd and bad authority", () => {
    const bad = admitGoalContract(input({
      checks: [
        { ...input().checks[0]!, id: "dup", command: "npm test" },
        { ...input().checks[0]!, id: "dup", command: "npm test" },
        { id: "secret", kind: "test", command: "curl -H 'Authorization: Bearer sk-Qx7Km2Vb9LrTz4Wd8Ns3Hc6Yp1Jf5Ge0UaXo2RtBq9'", cwd: ".", requirement: "required", requirementIds: ["R1"], authority: "operator" },
        { id: "escape", kind: "test", command: "npm test", cwd: "../outside", requirement: "required", requirementIds: ["R1"], authority: "operator" },
        { id: "private", kind: "test", command: "npm test", cwd: ".nexus", requirement: "required", requirementIds: ["R1"], authority: "operator" },
        { id: "profile", kind: "build", command: "npm run build", cwd: "sub/dir", requirement: "advisory", requirementIds: ["R1", "R1"], authority: "approved-profile" },
        { id: "badtime", kind: "lint", command: "npm run lint", cwd: ".", requirement: "advisory", requirementIds: ["R9"], timeoutMs: 0, authority: "operator", profileDigest: H("1") },
      ],
    }));
    assert.equal(bad.ok, false);
    if (bad.ok) return;
    const codes = new Set(errorCodes(bad));
    for (const code of ["DUPLICATE_CHECK_ID", "SECRET_IN_COMMAND", "INVALID_CWD", "INVALID_REQUIREMENT_IDS", "UNKNOWN_REQUIREMENT_ID", "INVALID_TIMEOUT", "PROFILE_DIGEST_REQUIRED", "UNEXPECTED_PROFILE_DIGEST"]) {
      assert.equal(codes.has(code), true, code);
    }
    const empty = admitGoalContract(input({ checks: [] }));
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.ok(errorCodes(empty).includes("INVALID_CHECKS"));
    const advisoryOnly = admitGoalContract(input({ checks: [{ ...input().checks[0]!, requirement: "advisory" }] }));
    assert.equal(advisoryOnly.ok, false);
    if (!advisoryOnly.ok) assert.ok(errorCodes(advisoryOnly).includes("NO_REQUIRED_CHECK"));
    const tooLongCommand = admitGoalContract(input({ checks: [{ ...input().checks[0]!, command: "x".repeat(4097) }] }));
    assert.equal(tooLongCommand.ok, false);
    if (!tooLongCommand.ok) assert.ok(errorCodes(tooLongCommand).includes("INVALID_COMMAND"));
    const multibyte = admitGoalContract(input({ checks: [{ ...input().checks[0]!, command: "é".repeat(2100) }] }));
    assert.equal(multibyte.ok, false);
    if (!multibyte.ok) assert.ok(errorCodes(multibyte).includes("INVALID_COMMAND"));
  });

  it("rejects uncovered requirements, hard requirements without operator checks and missing machine-only approval", () => {
    const hardProfile = admitGoalContract(input({
      requirements: [{ id: "R1", kind: "invariant" }],
      checks: [{ ...input().checks[0]!, authority: "approved-profile", profileDigest: H("8") }],
    }));
    assert.equal(hardProfile.ok, false);
    if (!hardProfile.ok) assert.ok(errorCodes(hardProfile).includes("HARD_REQUIREMENT_UNBOUND"));
    const uncovered = admitGoalContract(input({
      requirements: [{ id: "R1" }, { id: "R2" }],
      review: { independentRequired: false, machineOnlyApproval: { approvedBy: "release-owner", approvalDigest: H("7") } },
    }));
    assert.equal(uncovered.ok, false);
    if (!uncovered.ok) assert.ok(errorCodes(uncovered).includes("UNCOVERED_REQUIREMENT"));
    const noApproval = admitGoalContract(input({ review: { independentRequired: false } }));
    assert.equal(noApproval.ok, false);
    if (!noApproval.ok) assert.ok(errorCodes(noApproval).includes("MACHINE_ONLY_APPROVAL_REQUIRED"));
    const duplicateRequirement = admitGoalContract(input({ requirements: [{ id: "R1" }, { id: "R1" }] }));
    assert.equal(duplicateRequirement.ok, false);
    if (!duplicateRequirement.ok) assert.ok(errorCodes(duplicateRequirement).includes("DUPLICATE_REQUIREMENT_ID"));
    const noRequirements = admitGoalContract(input({ requirements: [] }));
    assert.equal(noRequirements.ok, false);
    if (!noRequirements.ok) assert.ok(errorCodes(noRequirements).includes("INVALID_REQUIREMENTS"));
  });
});

describe("record creation, validation and reducer invariants", () => {
  it("creates a frozen ADMIT record that validates and rejects corruption or unsupported versions", () => {
    const record = newRecord();
    assert.equal(record.phase, "ADMIT");
    assert.equal(record.status, "ACTIVE");
    assert.equal(record.revision, 0);
    assert.equal(Object.isFrozen(record), true);
    assert.equal(validateGoalRecord(record).ok, true);
    const roundTrip = JSON.parse(JSON.stringify(record)) as unknown;
    assert.deepEqual(validateGoalRecord(roundTrip), { ok: true, record: structuredClone(roundTrip) });
    const withExtra = { ...JSON.parse(JSON.stringify(record)), extra: true };
    assert.equal(validateGoalRecord(withExtra).ok, false);
    const wrongVersion = { ...JSON.parse(JSON.stringify(record)), schemaVersion: 2 };
    assert.equal(validateGoalRecord(wrongVersion).ok, false);
    const tampered = JSON.parse(JSON.stringify(record));
    tampered.contract.planDigest = H("0");
    const badDigest = validateGoalRecord(tampered);
    assert.equal(badDigest.ok, false);
    if (!badDigest.ok) assert.match(badDigest.errors[0]!.message, /planDigest/);
    const badStatus = JSON.parse(JSON.stringify(record));
    badStatus.status = "CANCELLED";
    assert.equal(validateGoalRecord(badStatus).ok, false);
    assert.equal(projectGoal(record).goalStatus, "RUNNING");
    assert.equal(projectGoal(record).phase, "ADMIT");
  });

  it("starts in ADMIT and enforces phases, stale drivers and invalid events without mutating input", () => {
    const record = newRecord();
    rejected(record, { type: "dispatch_attempt" }, "INVALID_PHASE");
    rejected(record, { type: "record_check_result", planDigest: record.contract.planDigest, candidateId: "cand-1", outcome: "PASSED", evidenceDigests: [H("e")] }, "INVALID_PHASE");
    const planning = step(record, { type: "start_planning" });
    assert.equal(planning.phase, "PLAN");
    assert.equal(planning.revision, 1);
    assert.equal(record.phase, "ADMIT", "input record is not mutated");
    const stale = reduceGoalEvent(planning, { type: "start_planning", driverGeneration: 2 });
    assert.deepEqual([stale.accepted, stale.reason], [false, "STALE_DRIVER"]);
    assert.deepEqual(stale.record, planning);
    const malformed = reduceGoalEvent(planning, { type: "nope", driverGeneration: 1 } as unknown as GoalEvent);
    assert.deepEqual([malformed.accepted, malformed.reason], [false, "INVALID_EVENT"]);
    assert.equal(Object.isFrozen(planning), true);
  });

  it("walks a full independent-review goal through CHECK, EVALUATE, SEAL and SETTLED", () => {
    let record = started(newRecord());
    record = reserved(record);
    assert.equal(record.phase, "IMPLEMENT");
    assert.equal(record.turnsUsed, 1);
    assert.equal(record.activeAttempt?.status, "RESERVED");
    assert.equal(record.activeAttempt?.dispatchIntent, false);
    record = step(record, { type: "dispatch_attempt" });
    assert.equal(record.activeAttempt?.status, "DISPATCHED");
    assert.equal(record.activeAttempt?.dispatchIntent, true);
    record = step(record, { type: "settle_attempt", outcome: "candidate", candidate: candidate() });
    assert.equal(record.phase, "CHECK");
    assert.equal(record.activeAttempt, null);
    assert.equal(record.candidate?.candidateId, "cand-1");
    record = checkPassed(record);
    assert.equal(record.phase, "EVALUATE");
    assert.equal(record.review.state, "PENDING");
    rejected(record, { type: "prepare_seal", intentId: "seal-1", manifestDigest: H("f") }, "REVIEW_NOT_PASSED");
    record = reviewPassed(record);
    assert.equal(record.review.state, "PASSED");
    record = step(record, { type: "prepare_seal", intentId: "seal-1", manifestDigest: H("f") });
    assert.equal(record.phase, "SEAL");
    assert.equal(record.seal?.receiptDigest, null);
    rejected(record, { type: "commit_seal", intentId: "seal-other", receiptDigest: H("9") }, "SEAL_INTENT_MISMATCH");
    record = step(record, { type: "commit_seal", intentId: "seal-1", receiptDigest: H("9") });
    assert.equal(record.phase, "SETTLED");
    assert.equal(record.status, "SETTLED");
    assert.equal(record.seal?.sealedAtRevision, record.revision);
    assert.equal(validateGoalRecord(record).ok, true);
    assert.deepEqual(projectGoal(record), { goalStatus: "COMPLETE", schedulerStatus: "SETTLED", phase: "SETTLED", reason: null });
    rejected(record, { type: "pause" }, "SETTLED");
    rejected(record, { type: "cancel" }, "SETTLED");
  });

  it("supports an approved machine-only plan with zero review calls", () => {
    const machine = newRecord({ review: { independentRequired: false, machineOnlyApproval: { approvedBy: "release-owner", approvalDigest: H("7") } } });
    let record = checkPassed(candidateSettled(started(machine)));
    assert.equal(record.review.state, "NOT_REQUIRED");
    rejected(record, { type: "record_review", candidateId: "cand-1", verdict: "PASS", digest: H("d") }, "REVIEW_NOT_REQUIRED");
    record = step(record, { type: "prepare_seal", intentId: "seal-2", manifestDigest: H("f") });
    record = step(record, { type: "commit_seal", intentId: "seal-2", receiptDigest: H("9") });
    assert.equal(projectGoal(record).goalStatus, "COMPLETE");
  });

  it("reconciles already-reserved inference while paused, waiting or blocked", () => {
    let paused = started(newRecord({ bounds: { maxTokens: 100 } }));
    paused = step(paused, { type: "reserve_inference", requestId: "req-1", tokens: 60 });
    const limit = reduce(paused, { type: "reserve_inference", requestId: "req-2", tokens: 50 });
    assert.deepEqual([limit.accepted, limit.reason], [false, "TOKEN_LIMIT"]);
    paused = limit.record;
    assert.equal(paused.status, "PAUSED");
    const reconciled = step(paused, { type: "reconcile_inference", requestId: "req-1", usage: { kind: "reported", tokens: 25 } });
    assert.equal(reconciled.status, "PAUSED");
    assert.equal(reconciled.pause?.reason, "TOKEN_LIMIT");
    assert.deepEqual([reconciled.usage.reportedTokens, reconciled.usage.reservedTokens], [25, 0]);
    assert.equal(validateGoalRecord(reconciled).ok, true);

    let operatorPaused = started(newRecord());
    operatorPaused = step(operatorPaused, { type: "reserve_inference", requestId: "req-1", tokens: 10 });
    operatorPaused = step(operatorPaused, { type: "pause", detail: "operator break" });
    operatorPaused = step(operatorPaused, { type: "reconcile_inference", requestId: "req-1", usage: { kind: "reported", tokens: 7 } });
    assert.equal(operatorPaused.status, "PAUSED");
    assert.equal(operatorPaused.usage.reportedTokens, 7);

    let waiting = started(newRecord());
    waiting = step(waiting, { type: "reserve_inference", requestId: "req-1", tokens: 10 });
    waiting = step(waiting, { type: "wait", reason: "capacity", wakeAt: "2026-12-20T12:00:00.000Z" });
    waiting = step(waiting, { type: "reconcile_inference", requestId: "req-1", usage: { kind: "unknown" } });
    assert.equal(waiting.status, "WAITING");
    assert.equal(waiting.usage.reserved["req-1"]?.unknown, true);
  });

  it("enforces policy limits and check requirement IDs in record and contract validation", () => {
    const record = started(newRecord({ bounds: { maxTokens: 100 } }));
    const unbounded = JSON.parse(JSON.stringify(record));
    unbounded.limits.maxTokens = null;
    assert.equal(validateGoalRecord(unbounded).ok, false);
    const overPolicy = JSON.parse(JSON.stringify(record));
    overPolicy.limits.maxTokens = 300_000;
    assert.equal(validateGoalRecord(overPolicy).ok, false);
    const amended = step(record, { type: "amend_budget", authorizedBy: "owner", maxTokens: 150 });
    const badAmendment = JSON.parse(JSON.stringify(amended));
    badAmendment.budgetAmendments[0].next.maxTokens = 1_000_000;
    assert.equal(validateGoalRecord(badAmendment).ok, false);
    const badContract = JSON.parse(JSON.stringify(record.contract));
    badContract.checks[0].requirementIds = ["R1", "R1"];
    badContract.planDigest = goalContractDigest(badContract);
    const contractCheck = validateGoalRecord({ ...JSON.parse(JSON.stringify(record)), contract: badContract });
    assert.equal(contractCheck.ok, false);
  });

  it("rejects duplicate attempt ids and active-attempt reuse", () => {
    let record = started(newRecord());
    record = reserved(record, "att-1");
    rejected(record, { type: "reserve_attempt", attemptId: "att-2" }, "ACTIVE_ATTEMPT");
    record = step(record, { type: "dispatch_attempt" });
    record = step(record, { type: "settle_attempt", outcome: "candidate", candidate: candidate() });
    record = checkFailed(record);
    rejected(record, { type: "reserve_attempt", attemptId: "att-1" }, "INVALID_PHASE");
    record = step(record, { type: "request_retry" });
    rejected(record, { type: "reserve_attempt", attemptId: "att-1" }, "DUPLICATE_ATTEMPT");
  });

  it("does not let a failed or interrupted child declare success and preserves immutable attempt evidence", () => {
    for (const outcome of ["failed", "interrupted"] as const) {
      let record = started(newRecord());
      record = reserved(record, "att-1");
      record = step(record, { type: "dispatch_attempt" });
      record = step(record, { type: "settle_attempt", outcome, summaryDigest: H("a") });
      assert.equal(record.phase, "EVALUATE");
      assert.equal(record.candidate, null);
      assert.equal(record.attempts[0]!.status, outcome === "failed" ? "FAILED" : "INTERRUPTED");
      assert.equal(record.attempts[0]!.candidate, null);
      assert.equal(record.attempts[0]!.summaryDigest, H("a"));
      rejected(record, { type: "prepare_seal", intentId: "seal-1", manifestDigest: H("f") }, "NO_CANDIDATE");
      record = step(record, { type: "request_retry" });
      assert.equal(record.phase, "IMPLEMENT");
      assert.equal(record.attempts.length, 1, "historical attempt remains immutable");
      assert.equal(record.review.state, "NOT_STARTED");
    }
    rejected(newRecord(), { type: "settle_attempt", outcome: "failed" }, "INVALID_PHASE");
    let wrong = started(newRecord());
    wrong = reserved(wrong);
    rejected(wrong, { type: "settle_attempt", outcome: "candidate" }, "INVALID_EVENT");
    rejected(wrong, { type: "settle_attempt", outcome: "failed", candidate: candidate() }, "INVALID_EVENT");
  });

  it("validates check evidence binding and failure kinds", () => {
    const ready = candidateSettled(started(newRecord()));
    rejected(ready, { type: "record_check_result", planDigest: H("0"), candidateId: "cand-1", outcome: "PASSED", evidenceDigests: [H("e")] }, "PLAN_MISMATCH");
    rejected(ready, { type: "record_check_result", planDigest: ready.contract.planDigest, candidateId: "cand-2", outcome: "PASSED", evidenceDigests: [H("e")] }, "CANDIDATE_MISMATCH");
    rejected(ready, { type: "record_check_result", planDigest: ready.contract.planDigest, candidateId: "cand-1", outcome: "PASSED", evidenceDigests: [] }, "EVIDENCE_REQUIRED");
    rejected(ready, { type: "record_check_result", planDigest: ready.contract.planDigest, candidateId: "cand-1", outcome: "PASSED", evidenceDigests: [H("e")], failureKind: "PRODUCT_FAILURE" }, "FAILURE_KIND_ON_PASS");
    rejected(ready, { type: "record_check_result", planDigest: ready.contract.planDigest, candidateId: "cand-1", outcome: "FAILED", evidenceDigests: [] }, "FAILURE_KIND_REQUIRED");
    rejected(ready, { type: "record_check_result", planDigest: ready.contract.planDigest, candidateId: "cand-1", outcome: "NOT_RUN", evidenceDigests: [] }, "INVALID_EVENT");
  });

  it("handles review PASS, FAIL, INSUFFICIENT and resolve_block", () => {
    const ready = toReadyForReview();
    rejected(ready, { type: "record_review", candidateId: "cand-2", verdict: "PASS", digest: H("d") }, "CANDIDATE_MISMATCH");
    const fail = step(ready, { type: "record_review", candidateId: "cand-1", verdict: "FAIL", digest: H("d") });
    assert.equal(fail.review.state, "FAILED");
    assert.equal(fail.phase, "EVALUATE");
    rejected(fail, { type: "record_review", candidateId: "cand-1", verdict: "PASS", digest: H("d") }, "REVIEW_ALREADY_DECIDED");
    const retry = step(fail, { type: "request_retry" });
    assert.equal(retry.phase, "IMPLEMENT");
    assert.equal(retry.candidate, null);
    assert.equal(retry.lastCheck, null);
    assert.equal(retry.review.state, "NOT_STARTED");

    rejected(ready, { type: "record_review", candidateId: "cand-1", verdict: "INSUFFICIENT", digest: H("d") }, "DECISION_REQUIRED");
    const blocked = step(ready, { type: "record_review", candidateId: "cand-1", verdict: "INSUFFICIENT", digest: H("d"), decisionId: "dec-1" });
    assert.equal(blocked.status, "BLOCKED");
    assert.equal(blocked.review.state, "BLOCKED");
    assert.equal(projectGoal(blocked).goalStatus, "BLOCKED");
    assert.equal(projectGoal(blocked).reason, "REVIEW_INSUFFICIENT");
    rejected(blocked, { type: "request_retry" }, "INVALID_PHASE");
    rejected(blocked, { type: "resolve_block", decisionId: "dec-2", action: "retry" }, "DECISION_MISMATCH");
    const resumed = step(blocked, { type: "resolve_block", decisionId: "dec-1", action: "resume" });
    assert.equal(resumed.status, "ACTIVE");
    assert.equal(resumed.pendingDecision, null);
    assert.equal(resumed.review.state, "PENDING", "resolving an insufficient review reopens the review decision");
    const reviewedAgain = step(resumed, { type: "record_review", candidateId: "cand-1", verdict: "PASS", digest: H("e") });
    assert.equal(reviewedAgain.review.state, "PASSED");
    const retried = step(blocked, { type: "resolve_block", decisionId: "dec-1", action: "retry" });
    assert.equal(retried.phase, "IMPLEMENT");
    assert.equal(retried.candidate, null);
    assert.equal(retried.lastCheck, null);
  });

  it("binds the candidate to the admitted repository, branch and worktree before check and seal", () => {
    let record = started(newRecord());
    record = reserved(record);
    record = step(record, { type: "dispatch_attempt" });
    for (const bad of [
      candidate({ repoId: "other-repo" }),
      candidate({ branch: "other-branch" }),
      candidate({ worktreeRoot: "/other/tree" }),
    ]) {
      const result = reduce(record, { type: "settle_attempt", outcome: "candidate", candidate: bad });
      assert.deepEqual([result.accepted, result.reason], [false, "CANDIDATE_BINDING_MISMATCH"]);
    }
    const good = step(record, { type: "settle_attempt", outcome: "candidate", candidate: candidate() });
    const tampered = JSON.parse(JSON.stringify(good));
    tampered.candidate.repoId = "other-repo";
    assert.equal(validateGoalRecord(tampered).ok, false);
  });

  it("rejects outcomes for a reserved attempt with no dispatch intent", () => {
    let record = started(newRecord());
    record = reserved(record);
    rejected(record, { type: "settle_attempt", outcome: "candidate", candidate: candidate() }, "NOT_DISPATCHED");
    rejected(record, { type: "settle_attempt", outcome: "failed" }, "NOT_DISPATCHED");
  });

  it("rejects prototype-named request ids without poisoning reservations and keeps record validation consistent", () => {
    const record = started(newRecord());
    for (const requestId of ["constructor", "toString", "valueOf"]) {
      const result = reduce(record, { type: "reconcile_inference", requestId, usage: { kind: "unknown" } });
      assert.deepEqual([result.accepted, result.reason], [false, "NOT_RESERVED"]);
      assert.equal(validateGoalRecord(result.record).ok, true);
    }
    rejected(record, { type: "record_check_result", planDigest: record.contract.planDigest, candidateId: "cand-1", outcome: "PASSED", evidenceDigests: [H("e")], failureKind: "" }, "INVALID_EVENT");
    rejected(record, { type: "pause", detail: "" }, "INVALID_EVENT");
    let blockedCap = started(newRecord({ bounds: { maxTurns: 1 } }));
    blockedCap = candidateSettled(blockedCap);
    blockedCap = checkFailed(blockedCap);
    blockedCap = step(blockedCap, { type: "request_retry" });
    blockedCap = reduce(blockedCap, { type: "reserve_attempt", attemptId: "att-2" }).record;
    assert.equal(blockedCap.pause?.reason, "TURN_LIMIT");
    rejected(blockedCap, { type: "block", decisionId: "d1", reason: "try to bypass" }, "NOT_ACTIVE");
  });

  it("rejects tampered check/review proof fields and corrupt attempt/amendment records", () => {
    const ready = toReadyForSeal();
    const noEvidence = JSON.parse(JSON.stringify(ready));
    noEvidence.lastCheck.evidenceDigests = [];
    assert.equal(validateGoalRecord(noEvidence).ok, false);
    const noReviewDigest = JSON.parse(JSON.stringify(ready));
    noReviewDigest.review.verdictDigest = null;
    assert.equal(validateGoalRecord(noReviewDigest).ok, false);
    const noVerdict = JSON.parse(JSON.stringify(ready));
    noVerdict.review.state = "PASSED";
    noVerdict.review.verdictDigest = null;
    assert.equal(validateGoalRecord(noVerdict).ok, false);
    const badPlan = JSON.parse(JSON.stringify(ready));
    badPlan.lastCheck.planDigest = H("0");
    assert.equal(validateGoalRecord(badPlan).ok, false);
    const nullFailure = JSON.parse(JSON.stringify(checkFailed(candidateSettled(started(newRecord())))));
    nullFailure.lastCheck.failureKind = null;
    assert.equal(validateGoalRecord(nullFailure).ok, false);
    const badAmendment = JSON.parse(JSON.stringify(step(started(newRecord()), { type: "amend_budget", authorizedBy: "owner", maxTurns: 3 })));
    badAmendment.budgetAmendments[0].next.maxTurns = -1;
    assert.equal(validateGoalRecord(badAmendment).ok, false);
    const badAttempts = JSON.parse(JSON.stringify(checkFailed(candidateSettled(started(newRecord())))));
    badAttempts.attempts[0].status = "DISPATCHED";
    assert.equal(validateGoalRecord(badAttempts).ok, false);
    const badTurns = JSON.parse(JSON.stringify(checkFailed(candidateSettled(started(newRecord())))));
    badTurns.turnsUsed = 9;
    assert.equal(validateGoalRecord(badTurns).ok, false);
  });

  it("matches the /goal parser on tab and control characters and rejects policy-exceeding amendments", () => {
    const parsed = parseGoalCommandLine('--verify "a\tb" -- go', { maxTotalTokens: 200_000 });
    assert.equal(parsed.kind, "start");
    if (parsed.kind !== "start") return;
    const admitted = admitGoalContract(input({
      objective: parsed.objective,
      checks: [{ id: "tests", kind: "test", command: parsed.options.verify![0]!, cwd: ".", requirement: "required", requirementIds: ["R1"], authority: "operator" }],
    }));
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const control = admitGoalContract(input({
      checks: [{ id: "tests", kind: "test", command: "a\u2028b", cwd: ".", requirement: "required", requirementIds: ["R1"], authority: "operator" }],
    }));
    assert.equal(control.ok, false);
    if (!control.ok) assert.ok(errorCodes(control).includes("INVALID_COMMAND"));
  });
});

describe("budget breakers and reservations", () => {
  it("enforces maxTurns at N-1, N and N+1 and requires an audited amendment", () => {
    let record = started(newRecord({ bounds: { maxTurns: 2 } }));
    record = candidateSettled(record, "att-1");
    record = checkFailed(record);
    record = step(record, { type: "request_retry" });
    record = candidateSettled(record, "att-2");
    record = checkFailed(record);
    record = step(record, { type: "request_retry" });
    assert.equal(record.turnsUsed, 2);
    const refused = reduce(record, { type: "reserve_attempt", attemptId: "att-3" });
    assert.equal(refused.accepted, false);
    assert.equal(refused.reason, "TURN_LIMIT");
    assert.equal(refused.record.turnsUsed, 2);
    assert.equal(refused.record.status, "PAUSED");
    assert.equal(refused.record.pause?.reason, "TURN_LIMIT");
    assert.equal(projectGoal(refused.record).goalStatus, "PAUSED");
    rejected(refused.record, { type: "resume" }, "CAP_REQUIRES_AMENDMENT");
    rejected(refused.record, { type: "reserve_attempt", attemptId: "att-3" }, "NOT_ACTIVE");
    const same = step(refused.record, { type: "amend_budget", authorizedBy: "release-owner", maxTurns: 2 });
    assert.equal(same.status, "PAUSED", "an amendment to the same cap does not clear the exhausted limit");
    const amended = step(refused.record, { type: "amend_budget", authorizedBy: "release-owner", note: "extra repair turn", maxTurns: 3 });
    assert.equal(amended.status, "ACTIVE");
    assert.equal(amended.pause, null);
    assert.deepEqual(amended.budgetAmendments.map((a) => [a.previous.maxTurns, a.next.maxTurns, a.authorizedBy]), [[2, 3, "release-owner"]]);
    const next = step(amended, { type: "reserve_attempt", attemptId: "att-3" });
    assert.equal(next.turnsUsed, 3);
  });

  it("reserves tokens atomically at the boundary, keeps reported and estimated usage distinct and charges unknown replies until reconciled", () => {
    let record = started(newRecord({ bounds: { maxTokens: 100 } }));
    record = step(record, { type: "reserve_inference", requestId: "req-1", tokens: 60 });
    record = step(record, { type: "reserve_inference", requestId: "req-2", tokens: 40 });
    assert.equal(record.usage.reservedTokens, 100);
    rejected(record, { type: "reserve_inference", requestId: "req-1", tokens: 1 }, "DUPLICATE_REQUEST");
    record = step(record, { type: "reconcile_inference", requestId: "req-1", usage: { kind: "reported", tokens: 30 } });
    assert.deepEqual([record.usage.reportedTokens, record.usage.estimatedTokens, record.usage.reservedTokens], [30, 0, 40]);
    record = step(record, { type: "reserve_inference", requestId: "req-3", tokens: 30 });
    assert.equal(record.usage.reservedTokens, 70, "exact equality at the cap is reserved");
    const refused = reduce(record, { type: "reserve_inference", requestId: "req-4", tokens: 1 });
    assert.deepEqual([refused.accepted, refused.reason, refused.record.status, refused.record.usage.reservedTokens], [false, "TOKEN_LIMIT", "PAUSED", 70]);
    assert.equal(refused.record.usage.inferenceRequests, 3);
    rejected(refused.record, { type: "resume" }, "CAP_REQUIRES_AMENDMENT");
    const amended = step(refused.record, { type: "amend_budget", authorizedBy: "release-owner", maxTokens: 101 });
    assert.equal(amended.status, "ACTIVE");
    assert.deepEqual([amended.usage.reportedTokens, amended.usage.reservedTokens], [30, 70]);

    let unknown = started(newRecord({ bounds: { maxTokens: 100 } }));
    unknown = step(unknown, { type: "reserve_inference", requestId: "u-1", tokens: 20 });
    unknown = step(unknown, { type: "reconcile_inference", requestId: "u-1", usage: { kind: "unknown" } });
    assert.equal(unknown.usage.reservedTokens, 20);
    assert.equal(unknown.usage.reserved["u-1"]?.unknown, true);
    unknown = step(unknown, { type: "reconcile_inference", requestId: "u-1", usage: { kind: "estimated", tokens: 15 } });
    assert.deepEqual([unknown.usage.estimatedTokens, unknown.usage.reportedTokens, unknown.usage.reservedTokens, unknown.usage.reconciledRequestIds.length], [15, 0, 0, 1]);
    rejected(unknown, { type: "reconcile_inference", requestId: "u-1", usage: { kind: "reported", tokens: 5 } }, "ALREADY_RECONCILED");
    rejected(unknown, { type: "reconcile_inference", requestId: "u-x", usage: { kind: "reported", tokens: 5 } }, "NOT_RESERVED");
  });

  it("records actual overage without erasing counters and pauses TOKEN_LIMIT", () => {
    let record = started(newRecord({ bounds: { maxTokens: 100 } }));
    record = step(record, { type: "reserve_inference", requestId: "req-1", tokens: 50 });
    const result = reduce(record, { type: "reconcile_inference", requestId: "req-1", usage: { kind: "reported", tokens: 101 } });
    assert.equal(result.accepted, true);
    assert.equal(result.reason, "TOKEN_LIMIT");
    assert.equal(result.record.status, "PAUSED");
    assert.equal(result.record.pause?.reason, "TOKEN_LIMIT");
    assert.deepEqual([result.record.usage.reportedTokens, result.record.usage.reservedTokens], [101, 0]);
    rejected(result.record, { type: "reserve_inference", requestId: "req-2", tokens: 1 }, "NOT_ACTIVE");
    rejected(result.record, { type: "amend_budget", authorizedBy: "release-owner", maxTokens: 100 }, "BUDGET_BELOW_USAGE");
  });

  it("enforces the active-time deadline at the boundary, rejects late seals and allows an audited extension", () => {
    let record = started(newRecord({ bounds: { timeoutMs: 1_000 } }));
    record = step(record, { type: "record_active_time", deltaMs: 999 });
    assert.equal(record.activeMs, 999);
    assert.equal(record.status, "ACTIVE");
    record = step(record, { type: "record_active_time", deltaMs: 1 });
    assert.equal(record.activeMs, 1_000);
    assert.equal(record.status, "PAUSED");
    assert.equal(record.pause?.reason, "DEADLINE");
    assert.equal(projectGoal(record).reason, "DEADLINE");
    rejected(record, { type: "reserve_inference", requestId: "req-1", tokens: 5 }, "NOT_ACTIVE");
    rejected(record, { type: "resume" }, "CAP_REQUIRES_AMENDMENT");
    rejected(record, { type: "amend_budget", authorizedBy: "release-owner", timeoutMs: 1_000 }, "BUDGET_BELOW_USAGE");
    rejected(record, { type: "amend_budget", authorizedBy: "release-owner", timeoutMs: 999 }, "BUDGET_BELOW_USAGE");
    const extended = step(record, { type: "amend_budget", authorizedBy: "release-owner", timeoutMs: 2_000 });
    assert.equal(extended.status, "ACTIVE");
    assert.equal(extended.activeMs, 1_000);

    let late = started(newRecord({ bounds: { timeoutMs: 5_000 } }));
    late = candidateSettled(late);
    late = checkPassed(late);
    late = reviewPassed(late);
    late = step(late, { type: "record_active_time", deltaMs: 4_000 });
    late = step(late, { type: "prepare_seal", intentId: "seal-late", manifestDigest: H("f") });
    late = step(late, { type: "record_active_time", deltaMs: 1_000 });
    assert.equal(late.status, "PAUSED");
    rejected(late, { type: "commit_seal", intentId: "seal-late", receiptDigest: H("9") }, "INVALID_PHASE");
    assert.notEqual(projectGoal(late).goalStatus, "COMPLETE");
    const extendedLate = step(late, { type: "amend_budget", authorizedBy: "release-owner", timeoutMs: 6_000 });
    const sealedLate = step(extendedLate, { type: "commit_seal", intentId: "seal-late", receiptDigest: H("9") });
    assert.equal(projectGoal(sealedLate).goalStatus, "COMPLETE");
  });

  it("is unbounded when no timeout, turn or token cap is configured", () => {
    let record = started(newRecord());
    record = step(record, { type: "record_active_time", deltaMs: 10_000_000 });
    assert.equal(record.status, "ACTIVE");
    assert.equal(record.activeMs, 10_000_000);
    record = step(record, { type: "reserve_attempt", attemptId: "att-1" });
    record = step(record, { type: "dispatch_attempt" });
    record = step(record, { type: "settle_attempt", outcome: "candidate", candidate: candidate() });
    assert.equal(record.turnsUsed, 1);
  });

  it("requires settled accounting before prepare_seal", () => {
    let record = toReadyForSeal();
    record = step(record, { type: "reserve_inference", requestId: "eval-1", tokens: 12 });
    rejected(record, { type: "prepare_seal", intentId: "seal-1", manifestDigest: H("f") }, "ACCOUNTING_UNSETTLED");
    record = step(record, { type: "reconcile_inference", requestId: "eval-1", usage: { kind: "reported", tokens: 7 } });
    record = step(record, { type: "prepare_seal", intentId: "seal-1", manifestDigest: H("f") });
    assert.equal(record.phase, "SEAL");
  });
});

describe("pause, wait, block, cancel and budget audit", () => {
  it("pauses and resumes an operator pause while cap pauses need an amendment", () => {
    let record = started(newRecord());
    record = step(record, { type: "pause", detail: "operator break" });
    assert.equal(record.status, "PAUSED");
    assert.equal(record.pause?.reason, "OPERATOR_PAUSE");
    assert.equal(projectGoal(record).goalStatus, "PAUSED");
    rejected(record, { type: "pause" }, "NOT_ACTIVE");
    rejected(record, { type: "reserve_inference", requestId: "req-1", tokens: 1 }, "NOT_ACTIVE");
    rejected(record, { type: "record_active_time", deltaMs: 1 }, "NOT_ACTIVE");
    record = step(record, { type: "resume" });
    assert.equal(record.status, "ACTIVE");
    rejected(record, { type: "resume" }, "NOT_PAUSED");
  });

  it("waits until the declared wake time and rejects active work while waiting", () => {
    let record = started(newRecord());
    record = step(record, { type: "wait", reason: "provider capacity", wakeAt: "2026-12-20T10:00:00.000Z" });
    assert.equal(record.status, "WAITING");
    assert.equal(projectGoal(record).goalStatus, "WAITING");
    rejected(record, { type: "reserve_inference", requestId: "req-1", tokens: 1 }, "NOT_ACTIVE");
    rejected(record, { type: "wake", nowUtc: "2026-12-20T09:59:59.999Z" }, "WAIT_NOT_DUE");
    record = step(record, { type: "wake", nowUtc: "2026-12-20T10:00:00.000Z" });
    assert.equal(record.status, "ACTIVE");
    assert.equal(record.wait, null);
  });

  it("blocks on a decision, resolves only the exact decision and cancels terminally", () => {
    let record = started(newRecord());
    record = step(record, { type: "block", decisionId: "dec-1", reason: "input changed" });
    assert.equal(record.status, "BLOCKED");
    assert.equal(projectGoal(record).goalStatus, "BLOCKED");
    rejected(record, { type: "resolve_block", decisionId: "dec-2", action: "resume" }, "DECISION_MISMATCH");
    rejected(record, { type: "reserve_inference", requestId: "req-1", tokens: 1 }, "NOT_ACTIVE");
    record = step(record, { type: "resolve_block", decisionId: "dec-1", action: "resume" });
    assert.equal(record.status, "ACTIVE");
    record = step(record, { type: "cancel", actor: "operator", reason: "stop" });
    assert.equal(record.status, "CANCELLED");
    assert.equal(projectGoal(record).goalStatus, "CANCELLED");
    for (const body of [{ type: "start_planning" }, { type: "resume" }, { type: "cancel" }, { type: "amend_budget", authorizedBy: "owner", maxTurns: 2 }]) {
      rejected(record, body, "CANCELLED");
    }
    rejected(sealed(), { type: "cancel" }, "SETTLED");
  });

  it("validates budget amendment input and never clears an amendment-ineligible pause", () => {
    let record = started(newRecord({ bounds: { maxTurns: 1 } }));
    record = candidateSettled(record);
    record = checkFailed(record);
    record = step(record, { type: "request_retry" });
    const paused = reduce(record, { type: "reserve_attempt", attemptId: "att-2" }).record;
    assert.equal(paused.pause?.reason, "TURN_LIMIT");
    rejected(paused, { type: "amend_budget", authorizedBy: "" }, "INVALID_EVENT");
    rejected(paused, { type: "amend_budget", authorizedBy: "owner" }, "INVALID_EVENT");
    rejected(paused, { type: "amend_budget", authorizedBy: "owner", maxTurns: 0 }, "INVALID_EVENT");
    const sameCap = step(paused, { type: "amend_budget", authorizedBy: "owner", maxTurns: 1 });
    assert.equal(sameCap.status, "PAUSED", "recording the same exhausted cap is audited but does not resume");
    const active = started(newRecord());
    const amended = step(active, { type: "amend_budget", authorizedBy: " release-owner ", note: "  raise cap  ", maxTurns: 4, maxTokens: 500, timeoutMs: 10_000 });
    assert.deepEqual(amended.limits, { maxTurns: 4, maxTokens: 500, timeoutMs: 10_000, checkTimeoutMs: GOAL_DEFAULT_CHECK_TIMEOUT_MS });
    assert.equal(amended.budgetAmendments[0]!.authorizedBy, "release-owner");
    assert.equal(amended.budgetAmendments[0]!.note, "raise cap");
    rejected(active, { type: "amend_budget", authorizedBy: "owner", checkTimeoutMs: 1_000 }, "INVALID_EVENT");
    rejected(active, { type: "amend_budget", authorizedBy: "owner", maxTokens: 1_000_000_000 }, "BOUND_EXCEEDS_POLICY");
    const noPolicy = started(newRecord({ maxAllowedTokens: undefined }));
    const raised = step(noPolicy, { type: "amend_budget", authorizedBy: "owner", maxTokens: 1_000_000_000 });
    assert.equal(raised.limits.maxTokens, 1_000_000_000);
    assert.equal(raised.contract.policyMaxTokens, null);
  });

  it("rejects duplicate/invalid events and preserves the input record", () => {
    const record = started(newRecord());
    const before = JSON.stringify(record);
    for (const body of [
      { type: "start_planning" },
      { type: "reserve_attempt", attemptId: "bad id" },
      { type: "reserve_inference", requestId: "req-1", tokens: 0 },
      { type: "record_active_time", deltaMs: -1 },
      { type: "wait", reason: "", wakeAt: "not-a-time" },
      { type: "wake", nowUtc: "2026-12-20T10:00:00.000Z" },
    ]) {
      const result = reduce(record, body);
      assert.equal(result.accepted, false, String(body["type"]));
      assert.equal(JSON.stringify(record), before);
    }
  });
});

describe("integration with goal options and the deterministic verification plan", () => {
  it("builds an admitted contract from the existing /goal option parser", () => {
    const parsed = parseGoalCommandLine(
      '--verify "npm test" --verify "npm run build" --check-timeout 2m --max-turns 2 --max-tokens 5000 --timeout 1h -- Fix parser',
      { maxTotalTokens: 200_000 },
    );
    assert.equal(parsed.kind, "start");
    if (parsed.kind !== "start") return;
    const admitted = admitGoalContract(input({
      objective: parsed.objective,
      bounds: {
        maxTurns: parsed.options.maxTurns,
        maxTokens: parsed.options.maxTokens,
        timeoutMs: parsed.options.timeoutMs,
        checkTimeoutMs: parsed.options.checkTimeoutMs,
      },
      checks: parsed.options.verify!.map((command, index) => ({
        id: index === 0 ? "tests" : "build",
        kind: index === 0 ? "test" : "build",
        command,
        cwd: ".",
        requirement: "required",
        requirementIds: ["R1"],
        authority: "operator",
      })),
    }));
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    if (!admitted.ok) return;
    assert.equal(admitted.contract.objective, "Fix parser");
    assert.deepEqual(admitted.contract.checks.map((c) => [c.id, c.command, c.kind, c.timeoutMs]), [
      ["tests", "npm test", "test", 120_000],
      ["build", "npm run build", "build", 120_000],
    ]);
    assert.deepEqual(admitted.contract.bounds, { maxTurns: 2, maxTokens: 5000, timeoutMs: 3_600_000, checkTimeoutMs: 120_000 });
  });

  it("feeds a deterministic verification plan and its evidence into the reducer, retrying only on failure", async () => {
    const contractValue = contract({
      checks: [{ id: "tests", kind: "test", command: "npm test", cwd: ".", requirement: "required", requirementIds: ["R1"], authority: "operator" }],
    });
    const report = "ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n";
    const cap = (text: string) => {
      const bytes = Buffer.from(text, "utf8");
      return {
        byte_count: bytes.length,
        sha256: bytes.length ? createHash("sha256").update(bytes).digest("hex") : EMPTY_SHA,
        end: "eof",
        capture_truncated: false,
        omitted_bytes: 0,
        marker_offset: null,
        decode_error: false,
      };
    };
    const result = (stdout: string, exitCode: number): ExecutionResult => ({
      success: true,
      output: JSON.stringify({
        command: "npm test", shell: "bash", exit_code: exitCode, stdout, stderr: "", duration_ms: 10,
        timed_out: false, cancelled: false, streams: { stdout: cap(stdout), stderr: cap("") },
      }),
    });
    const snap = {
      repoId: "repo-1", branch: "feature/goal", head: HEAD, tree: CAND_TREE, materialHash: H("4"), candidateId: "cand-1", scopeRevision: 1, worktreeRoot: "/work/tree",
    };
    const run = async (exitCode: number, stdout: string) => runGoalVerificationPlan({
      checks: contractValue.checks.map((c) => ({
        id: c.id, requirement: c.requirement, kind: c.kind, command: c.command, cwd: c.cwd, timeoutMs: c.timeoutMs,
        requirementIds: c.requirementIds, definitionDigest: c.definitionDigest,
        authority: c.authority, profileDigest: c.profileDigest,
      })),
      context: {
        goalId: contractValue.goalId, sessionId: contractValue.sessionId, attemptId: "att-1", turn: 1,
        planDigest: contractValue.planDigest, policyDigest: H("3"), executor: "fixture", enforcement: "enforced",
        definitionBound: true, expected: snap, now: () => Date.parse("2026-12-20T10:00:00.000Z"),
      },
      observe: async () => snap,
      runCommand: async (request: GoalRunCommandRequest) => result(request.command === "npm test" ? stdout : "", exitCode),
    });

    const passingPlan = await run(0, report);
    assert.equal(passingPlan.plan.verdict, "PASSED");
    assert.equal(passingPlan.commandCalls, 1);
    const passingEvidence = passingPlan.entries[0]!.result!.evidence!;
    const evidenceDigest = createHash("sha256").update(JSON.stringify(passingEvidence)).digest("hex");
    let record = candidateSettled(started(newRecord()), "att-1");
    record = step(record, {
      type: "record_check_result", planDigest: contractValue.planDigest, candidateId: "cand-1",
      outcome: "PASSED", evidenceDigests: [evidenceDigest],
    });
    assert.equal(record.review.state, "PENDING");
    const passedAgain = await run(0, report);
    assert.equal(passedAgain.plan.verdict, "PASSED");

    const failingPlan = await run(1, "ℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 1\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n");
    assert.equal(failingPlan.plan.verdict, "FAILED");
    assert.equal(failingPlan.entries[0]!.result!.outcome, "FAILED");
    let failing = candidateSettled(started(newRecord()), "att-1");
    failing = step(failing, {
      type: "record_check_result", planDigest: contractValue.planDigest, candidateId: "cand-1",
      outcome: "FAILED", evidenceDigests: [createHash("sha256").update(JSON.stringify(failingPlan.entries[0]!.result!.evidence)).digest("hex")],
      failureKind: "PRODUCT_FAILURE",
    });
    failing = step(failing, { type: "request_retry" });
    assert.equal(failing.phase, "IMPLEMENT");
    assert.equal(failing.candidate, null);
  });
});


it("rebaselining discards old proof and refuses an in flight attempt", () => {
  const reviewed = toReadyForSeal();
  const reset = step(reviewed, { type: "rebaseline" });
  assert.equal(reset.phase, "IMPLEMENT");
  assert.equal(reset.candidate, null);
  assert.equal(reset.lastCheck, null);
  assert.equal(reset.review.state, "NOT_STARTED");
  assert.equal(reset.seal, null);
  const active = step(reserved(started(newRecord())), { type: "dispatch_attempt" });
  rejected(active, { type: "rebaseline" }, "REBASELINE_NOT_SAFE");
});

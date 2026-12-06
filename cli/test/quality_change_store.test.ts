import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { newOperation, type QualityChangeRecord } from "../src/core/operation.js";
import { OperationStore } from "../src/core/operation_runner.js";
import { qualityChangeBindingSha256, qualityReviewReportSha256 } from "../src/core/operation_schema.js";
import { qualityReviewInstructionsDigest } from "../src/core/quality_review_prompts.js";

const now = Date.parse("2026-12-05T18:00:00.000Z");
const digest = "a".repeat(64);

function operation() {
  return newOperation("quality-store", "Exercise quality evidence appends", [{ id: "impl", prompt: "Implement", role: "implementer", acceptanceCriteria: ["The relevant behavior is verified."] }], [
    { id: "local", provider: "https://api.test", endpoint: "https://api.test/v1", model: "test", capabilities: ["tools"], rank: 0 },
  ], now);
}

function change(): QualityChangeRecord {
  const binding = {
    changeId: "change-1", sourceUnitId: "impl", workspaceId: "/workspace/project", baseTree: "b".repeat(40), headTree: "c".repeat(40),
    repositoryIdentity: "github.com/mikeholownych/nexus-code", taskIntent: "Implement the requested change safely.",
    acceptanceCriteria: ["The relevant behavior is verified."], changedPaths: ["src/file.ts"],
    baseRevision: "1".repeat(40), candidateRevision: "2".repeat(40),
    patchSha256: digest, acceptanceDigest: "d".repeat(64), baseInstructions: [], instructionsDigest: qualityReviewInstructionsDigest([]), checkConfigDigest: "f".repeat(64),
  };
  return {
    formatVersion: 1,
    binding: { ...binding, bindingSha256: qualityChangeBindingSha256(binding) },
    checkRuns: [], reviewRuns: [], findingDispositions: [], deliveryAttempts: [],
  };
}

function check(outcome: "PENDING" | "PASSED" = "PENDING") {
  return {
    runId: "run-1", checkId: "unit", required: true, applicability: "APPLICABLE" as const,
    command: "npm test", workingDirectory: ".", configurationSha256: digest, tool: "node", toolVersion: "24",
    startedAt: new Date(now).toISOString(), outcome,
    ...(outcome === "PASSED" ? { completedAt: new Date(now + 1000).toISOString(), exitCode: 0, outputSha256: digest } : {}),
  };
}

function withStore(t: { after(callback: () => void): void }, run: (store: OperationStore, opId: string, dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OperationStore(dir, path.join(dir, "tasks"), dir);
  const op = operation();
  store.save(op);
  run(store, op.id, dir);
}

test("quality change creation is operation-locked, idempotent, and read back exactly", (t) => {
  withStore(t, (store, opId) => {
    const record = change();
    assert.deepEqual(store.createQualityChange(opId, record), record);
    assert.deepEqual(store.createQualityChange(opId, record), record, "same creation retry should not duplicate the record");

    const conflict = change();
    conflict.binding.headTree = "9".repeat(40);
    conflict.binding.bindingSha256 = qualityChangeBindingSha256(conflict.binding);
    assert.throws(() => store.createQualityChange(opId, conflict), /already exists with different evidence/);
    assert.deepEqual(store.load(opId).qualityChanges, [record]);
  });
});

test("quality change creation refuses records without frozen reviewer context", (t) => {
  withStore(t, (store, opId) => {
    const record = change();
    delete record.binding.sourceUnitId;
    assert.throws(() => store.createQualityChange(opId, record), /complete frozen repository review context/);
    assert.deepEqual(store.load(opId).qualityChanges, []);
  });
});

test("quality change creation refuses criteria that differ from its source unit", (t) => {
  withStore(t, (store, opId) => {
    const record = change();
    record.binding.acceptanceCriteria = ["A criterion not declared on the source unit."];
    record.binding.acceptanceDigest = "9".repeat(64);
    record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);

    assert.throws(() => store.createQualityChange(opId, record), /must match the declared criteria on its non-review source unit/);
    assert.deepEqual(store.load(opId).qualityChanges, []);
  });
});

test("quality evidence append preserves the binding, is idempotent after lost acknowledgement, and rejects replacement", (t) => {
  withStore(t, (store, opId) => {
    const record = change();
    store.createQualityChange(opId, record);
    const first = check("PASSED");
    const report = {
      role: "security" as const, promptVersion: "1", changeId: "change-1", baseRevision: record.binding.baseRevision!,
      candidateRevision: record.binding.candidateRevision!, contextDigest: record.binding.bindingSha256, reviewStatus: "COMPLETE" as const,
      securityConcern: true, limitations: [], findings: [{
        id: "finding-1", title: "Potential issue", path: "src/a.ts", lineStart: 4, lineEnd: 4,
        trigger: "Untrusted input", impact: "Incorrect response", severity: "medium" as const, confidence: "high" as const,
        evidence: [{ path: "src/a.ts", lineStart: 4, lineEnd: 4, kind: "diff" as const }],
      }],
    };
    const review = {
      runId: "review-1", role: "security" as const, invocationId: "invocation-1", provider: "local", model: "test",
      promptSha256: digest, instructionsSha256: digest, bindingSha256: record.binding.bindingSha256,
      startedAt: new Date(now).toISOString(), completedAt: new Date(now + 1000).toISOString(), outcome: "SUBMITTED" as const,
      report, reportSha256: qualityReviewReportSha256(report),
    };
    const disposition = {
      dispositionId: "disposition-1", reviewRunId: review.runId, findingId: "finding-1", decision: "UNRESOLVED" as const,
      actor: "operator", reason: "Needs review", at: new Date(now + 2000).toISOString(),
    };
    const delivery = {
      attemptId: "delivery-1", evidenceKind: "check" as const, evidenceId: first.runId, targetUnitId: "impl",
      attemptedAt: new Date(now + 3000).toISOString(), outcome: "DELIVERED" as const,
    };

    const saved = store.appendQualityChangeEvidence(opId, "change-1", { checkRuns: [first] });
    assert.deepEqual(saved.checkRuns, [first]);
    assert.deepEqual(store.appendQualityChangeEvidence(opId, "change-1", { checkRuns: [first] }).checkRuns, [first]);

    const remaining = { reviewRuns: [review], findingDispositions: [disposition], deliveryAttempts: [delivery] };
    const appended = store.appendQualityChangeEvidence(opId, "change-1", remaining);
    assert.deepEqual(appended.reviewRuns, [review]);
    assert.deepEqual(appended.findingDispositions, [disposition]);
    assert.deepEqual(appended.deliveryAttempts, [delivery]);
    assert.deepEqual(store.appendQualityChangeEvidence(opId, "change-1", remaining), appended);

    assert.throws(() => store.appendQualityChangeEvidence(opId, "change-1", { checkRuns: [{ ...first, outputSha256: "b".repeat(64) }] }), /already exists with different content/);
    assert.throws(() => store.appendQualityChangeEvidence(opId, "change-1", { checkRuns: [] }), /At least one/);
    assert.deepEqual(store.load(opId).qualityChanges[0].checkRuns, [first]);
  });
});

test("pending reviewer attempts can settle once and remain immutable afterward", (t) => {
  withStore(t, (store, opId, dir) => {
    store.createQualityChange(opId, change());
    const pending = {
      runId: "review-pending", role: "security" as const, invocationId: "review-invocation", provider: "local", model: "test",
      promptSha256: digest, instructionsSha256: digest, bindingSha256: change().binding.bindingSha256,
      startedAt: new Date(now).toISOString(), outcome: "PENDING" as const,
    };
    store.appendQualityChangeEvidence(opId, "change-1", { reviewRuns: [pending] });
    const reopenedStore = new OperationStore(dir, path.join(dir, "tasks"), dir);
    assert.equal(reopenedStore.load(opId).qualityChanges[0]?.reviewRuns[0]?.outcome, "PENDING",
      "reopening the durable store must not turn an uncertain attempt into success or retry it");

    const settled = { ...pending, completedAt: new Date(now + 1000).toISOString(), outcome: "UNKNOWN" as const, failureReason: "Provider outcome was not observed after dispatch." };
    const result = reopenedStore.appendQualityChangeEvidence(opId, "change-1", { reviewRuns: [settled] });
    assert.deepEqual(result.reviewRuns, [settled]);
    assert.deepEqual(reopenedStore.appendQualityChangeEvidence(opId, "change-1", { reviewRuns: [settled] }).reviewRuns, [settled]);

    const rewritten = { ...settled, failureReason: "Different terminal explanation." };
    assert.throws(() => reopenedStore.appendQualityChangeEvidence(opId, "change-1", { reviewRuns: [rewritten] }), /already exists with different content/);
    assert.deepEqual(reopenedStore.load(opId).qualityChanges[0].reviewRuns, [settled]);
  });
});

test("pending candidate-check attempts settle once and reject later rewrites", (t) => {
  withStore(t, (store, opId) => {
    store.createQualityChange(opId, change());
    const pending = { ...check(), runId: "check-pending", outcome: "PENDING" as const };
    store.appendQualityChangeEvidence(opId, "change-1", { checkRuns: [pending] });
    const settled = { ...pending, completedAt: new Date(now + 1000).toISOString(), outcome: "UNKNOWN" as const,
      failureReason: "The command outcome was not observed after interruption." };
    assert.deepEqual(store.appendQualityChangeEvidence(opId, "change-1", { checkRuns: [settled] }).checkRuns, [settled]);
    assert.deepEqual(store.appendQualityChangeEvidence(opId, "change-1", { checkRuns: [settled] }).checkRuns, [settled]);
    assert.throws(() => store.appendQualityChangeEvidence(opId, "change-1", {
      checkRuns: [{ ...settled, failureReason: "A rewritten outcome." }],
    }), /already exists with different content/);
  });
});

test("a process killed after persisting a pending review leaves an explicit unresolved attempt", (t) => {
  withStore(t, (store, opId, dir) => {
    store.createQualityChange(opId, change());
    const script = `
      import { OperationStore } from ${JSON.stringify(path.resolve("src/core/operation_runner.js"))};
      const dir = ${JSON.stringify(dir)};
      const opId = ${JSON.stringify(opId)};
      const now = ${JSON.stringify(new Date(now).toISOString())};
      const digest = ${JSON.stringify(digest)};
      const store = new OperationStore(dir, dir + "/tasks", dir);
      store.appendQualityChangeEvidence(opId, "change-1", { reviewRuns: [{
        runId: "review-crash", role: "code", invocationId: "review-crash-invocation", provider: "local", model: "test",
        promptSha256: digest, instructionsSha256: digest, bindingSha256: store.load(opId).qualityChanges[0].binding.bindingSha256,
        startedAt: now, outcome: "PENDING",
      }] });
      process.kill(process.pid, "SIGKILL");
    `;
    const home = path.join(dir, "child-home");
    fs.mkdirSync(home, { recursive: true });
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(), encoding: "utf8", env: { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") },
    });
    assert.equal(child.signal, "SIGKILL", `child should terminate after the persisted checkpoint; stderr=${child.stderr}`);

    const reopened = new OperationStore(dir, path.join(dir, "tasks"), dir);
    const pending = reopened.load(opId).qualityChanges[0]?.reviewRuns[0];
    assert.equal(pending?.runId, "review-crash");
    assert.equal(pending?.outcome, "PENDING", "restart must not infer that dispatch succeeded or replay it");
    const settled = {
      ...pending!, completedAt: new Date(now + 1000).toISOString(), outcome: "UNKNOWN" as const,
      failureReason: "Provider outcome was not observed after process termination.",
    };
    assert.deepEqual(reopened.appendQualityChangeEvidence(opId, "change-1", { reviewRuns: [settled] }).reviewRuns, [settled]);
  });
});

test("operation snapshots cannot rewrite or remove persisted quality evidence", (t) => {
  withStore(t, (store, opId) => {
    const record = change();
    store.createQualityChange(opId, record);
    store.appendQualityChangeEvidence(opId, "change-1", { checkRuns: [check("PASSED")] });

    const rewritten = store.load(opId);
    rewritten.qualityChanges[0].checkRuns[0] = { ...check("PASSED"), outputSha256: "b".repeat(64) };
    assert.throws(() => store.save(rewritten), /checkRuns must be append-only/);

    const removed = store.load(opId);
    removed.qualityChanges = [];
    assert.throws(() => store.save(removed), /cannot be removed/);

    const rebound = store.load(opId);
    const binding = { ...rebound.qualityChanges[0].binding, taskIntent: "A different task intent." };
    delete (binding as Partial<typeof binding>).bindingSha256;
    rebound.qualityChanges[0].binding = {
      ...binding,
      bindingSha256: qualityChangeBindingSha256(binding),
    };
    assert.throws(() => store.save(rebound), /binding cannot be rewritten/);
    assert.deepEqual(store.load(opId).qualityChanges, [{ ...record, checkRuns: [check("PASSED")] }]);
  });
});

test("quality evidence appends fail when another Nexus process owns the operation", (t) => {
  withStore(t, (store, opId) => {
    store.createQualityChange(opId, change());
    const release = store.acquire(opId);
    try {
      assert.throws(() => store.appendQualityChangeEvidence(opId, "change-1", { checkRuns: [check()] }), /already being driven/);
    } finally {
      release();
    }
    assert.deepEqual(store.load(opId).qualityChanges[0].checkRuns, []);
  });
});

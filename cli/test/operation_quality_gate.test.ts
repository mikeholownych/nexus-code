import assert from "node:assert/strict";
import { test } from "node:test";
import { newOperation, type DurableOperationState, type WorkUnit } from "../src/core/operation.js";
import { OperationRunner } from "../src/core/operation_runner.js";

const resource = {
  id: "primary",
  provider: "https://provider.invalid",
  endpoint: "https://provider.invalid/v1",
  model: "test-model",
  capabilities: ["tools"],
  rank: 0,
};

const NOW = Date.parse("2026-10-31T12:00:00.000Z");

function makeRunner(
  qualityChanges: DurableOperationState["qualityChanges"],
  qualityGate = true,
): { runner: OperationRunner; state: DurableOperationState; unit: WorkUnit } {
  const state = newOperation("op-quality", "quality gate objective", [{ id: "unit", title: "unit", prompt: "do work" }], [resource], NOW);
  if (qualityChanges === undefined) delete state.qualityChanges;
  else state.qualityChanges = qualityChanges;
  const runner = new OperationRunner(state, {
    executor: {
      refresh: async () => {},
      run: async () => ({ kind: "completed", summary: "done", outcome: "NOT_REQUIRED" }),
    },
    persist: () => undefined,
    qualityGate,
  });
  return { runner, state, unit: state.units[0] as WorkUnit };
}

const candidate = { digest: "abc123def4567890", scope: "tree" as const };

function completeReviews(): DurableOperationState["qualityChanges"] {
  return [
    {
      changeId: "unit",
      candidateDigest: candidate.digest,
      createdAt: "2026-10-31T12:00:00.000Z",
      reviewRuns: [
        { role: "ai-slop", invocationId: "inv-1", verdict: "no_findings_in_reviewed_scope" },
        { role: "security", invocationId: "inv-2", verdict: "findings" },
        { role: "code", invocationId: "inv-3", verdict: "no_findings_in_reviewed_scope" },
      ],
      status: "complete",
    },
  ];
}

test("quality gate is not consulted when disabled", () => {
  const { runner, unit } = makeRunner(completeReviews(), false);
  const gate = (runner as any).assertQualityGate(unit, candidate);
  assert.equal(gate.blocked, false);
});

test("quality gate blocks when there is no candidate digest", () => {
  const { runner, unit } = makeRunner(completeReviews());
  const gate = (runner as any).assertQualityGate(unit, undefined);
  assert.equal(gate.blocked, true);
  assert.ok(gate.reason!.includes("no candidate digest"));
});

test("quality gate does not block when quality evidence is absent (operation not subject to V132-09 review)", () => {
  const { runner, unit } = makeRunner(undefined);
  const gate = (runner as any).assertQualityGate(unit, candidate);
  assert.equal(gate.blocked, false);
});

test("quality gate does not block when quality evidence is empty", () => {
  const { runner, unit } = makeRunner([]);
  const gate = (runner as any).assertQualityGate(unit, candidate);
  assert.equal(gate.blocked, false);
});

test("quality gate blocks when evidence is incomplete", () => {
  const { runner, unit } = makeRunner([{ ...completeReviews()[0]!, status: "incomplete" }]);
  const gate = (runner as any).assertQualityGate(unit, candidate);
  assert.equal(gate.blocked, true);
  assert.ok(gate.reason!.includes("is incomplete"));
});

test("quality gate blocks when fewer than three roles report", () => {
  const change = completeReviews()[0]!;
  change.reviewRuns = change.reviewRuns.slice(0, 2);
  const { runner, unit } = makeRunner([change]);
  const gate = (runner as any).assertQualityGate(unit, candidate);
  assert.equal(gate.blocked, true);
  assert.ok(gate.reason!.includes("2 of 3 required independent review roles"));
});

test("quality gate blocks when any review could not complete", () => {
  const change = completeReviews()[0]!;
  change.reviewRuns[1].verdict = "unable_to_review";
  const { runner, unit } = makeRunner([change]);
  const gate = (runner as any).assertQualityGate(unit, candidate);
  assert.equal(gate.blocked, true);
  assert.ok(gate.reason!.includes("could not complete"));
});

test("quality gate permits integration when three roles report complete non-unable verdicts", () => {
  const { runner, unit } = makeRunner(completeReviews());
  const gate = (runner as any).assertQualityGate(unit, candidate);
  assert.equal(gate.blocked, false);
});

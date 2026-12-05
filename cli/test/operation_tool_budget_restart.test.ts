import assert from "node:assert/strict";
import test from "node:test";
import type { TurnResult } from "../src/core/turn.js";
import { toolInvocationBudgetExhaustedResult } from "../src/core/operation_runner_execution.js";

function limitedTurn(reason: string): TurnResult {
  return {
    execution: "LIMIT_REACHED",
    outcome: "NOT_ESTABLISHED",
    acceptance: "NOT_REQUESTED",
    reason: reason as TurnResult["reason"],
    detail: "tool invocation budget exhausted (40/40 dispatcher admissions); shell was not executed",
    modelStop: "NONE",
    finalOutputComplete: false,
    verification: null,
    interruption: null,
    inferenceFailure: null,
    steps: { used: 11, max: 500, limitReached: true },
    unverifiedChangesPending: false,
    finishedAt: "2026-12-05T00:00:00.000Z",
    continuation: {
      segments: 1,
      segmentSteps: 11,
      stepsWithoutProgress: 0,
      toolInvocations: 40,
      maxToolInvocations: 40,
      toolInvocationHistoryComplete: true,
    },
  };
}

test("tool invocation exhaustion explains how to raise the saved cap before retry", () => {
  const result = toolInvocationBudgetExhaustedResult({ title: "Codebase researcher" }, limitedTurn("TOOL_INVOCATION_BUDGET_EXHAUSTED"), "op-test");

  assert.equal(result?.kind, "failed");
  if (result?.kind !== "failed") assert.fail("expected an operator decision");
  assert.equal(result.cause, "EXECUTION_FAILED");
  assert.match(result.reason, /tool invocation budget exhausted \(40\/40\)/);
  assert.match(result.question, /denied tool was not executed/);
  assert.match(result.question, /nexus operation budget op-test --max-tool-invocations-per-unit <n>/);
  assert.match(result.question, /greater than 40/);
  assert.match(result.question, /Consumed dispatch count is preserved/i);
  assert.match(result.question, /remain unverified/);
  assert.deepEqual(result.options.map((option) => option.action), [{ kind: "retry" }, { kind: "cancel_operation" }]);
  assert.doesNotMatch(result.options[0].label, /restart this unit/i);
});

test("ordinary step exhaustion keeps the existing continuation decision", () => {
  assert.equal(toolInvocationBudgetExhaustedResult({ title: "Codebase researcher" }, limitedTurn("STEP_BUDGET_EXHAUSTED")), undefined);
});

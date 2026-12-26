import { test } from "node:test";
import assert from "node:assert/strict";
import { attemptEvidence, createLedger, priorAttempt, recordAttempt } from "../src/core/objective.js";
import { runTestsAttemptStatus, shouldRecordRunTestsAttempt } from "../src/core/tool_pipeline.js";

const same = { inputs: "inputs", epoch: "epoch", mutationSeq: 1, external: "external" };

test("run_tests partial or malformed execution output is not recorded as a candidate attempt", () => {
  assert.equal(shouldRecordRunTestsAttempt({ command: "npm test", report: "not ok 1 - partial", cancelled: true }), false);
  assert.equal(shouldRecordRunTestsAttempt({ command: "npm test", report: "not ok 1 - partial", evidenceMissing: true }), false);
  assert.equal(shouldRecordRunTestsAttempt({ command: "npm test", passed: false, report: "not ok 1 - real failure" }), true);
  assert.equal(shouldRecordRunTestsAttempt({ command: "none", noVerifier: true }), false);
});

test("run_tests timeout remains TIMED_OUT in the ledger across reload", () => {
  const status = runTestsAttemptStatus({ passed: true, timedOut: true }, true, true);
  const ledger = createLedger("objective");
  recordAttempt(ledger, {
    command: "npm test",
    ...same,
    status,
    ...attemptEvidence("# tests 1\n# pass 1\n# fail 0\n", undefined, { timedOut: true }),
  });
  const reloaded = JSON.parse(JSON.stringify(ledger));
  assert.equal(priorAttempt(reloaded, "npm test", same)?.status, "TIMED_OUT");
  assert.equal(priorAttempt(reloaded, "npm test", same)?.classification, undefined);
  assert.equal(runTestsAttemptStatus({ passed: true, timedOut: false }, true, true), "PASSED");
});

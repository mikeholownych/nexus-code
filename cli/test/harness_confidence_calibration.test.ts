import test from "node:test";
import assert from "node:assert/strict";
import { composeDecision } from "../src/core/harness/compose.js";
import { compareProbes } from "../src/core/harness/compare.js";
import { buildPromotionReport, renderPromotionReportMd } from "../src/core/harness/report.js";
import type { ScorecardEntry } from "../src/core/harness/types.js";

function entry(overrides: Partial<ScorecardEntry>): ScorecardEntry {
  return {
    candidateId: "hcand_1",
    caseId: "c1",
    dimension: "correctness",
    label: "deterministic",
    baseValue: false,
    candidateValue: true,
    verdict: "better",
    confidence: 0.95,
    evidenceIds: ["p1"],
    ...overrides,
  };
}

test("composeDecision reduces evidence support when advisory risks are present", () => {
  const decision = composeDecision("hcand_1", [
    entry({}),
    entry({ dimension: "latency", label: "deterministic", baseValue: 10, candidateValue: 20, verdict: "worse", confidence: 0.9 }),
    entry({ dimension: "behavioral_quality", label: "advisory", baseValue: "no-risk-signals", candidateValue: "risk-signals", verdict: "worse", confidence: 0.35, advisoryReason: "advisory only" }),
  ]);
  assert.equal(decision.recommendation, "review");
  assert.ok(decision.reasons.some((r) => r.includes("evidence support=")));
  const m = decision.reasons[0].match(/evidence support=([0-9.]+)/);
  assert.ok(m, "evidence support should be reported");
  const conf = Number(m![1]);
  assert.ok(conf < 0.95, `expected calibrated confidence < 0.95, got ${conf}`);
  assert.ok(decision.reasons.some((r) => /advisory risks observed/i.test(r)));
});

test("composeDecision rejects when no deterministic improvement and advisory-only better is present", () => {
  const decision = composeDecision("hcand_1", [
    entry({ verdict: "same", baseValue: true, candidateValue: true, confidence: 0.9 }),
    entry({ dimension: "behavioral_quality", label: "advisory", baseValue: "risk-signals", candidateValue: "no-risk-signals", verdict: "better", confidence: 0.35 }),
  ]);
  assert.equal(decision.recommendation, "reject");
  assert.ok(decision.reasons.some((r) => /advisory-only improvements/i.test(r)));
});

test("repeated advisory entries cannot change the penalty for the same case", () => {
  const baseline = [entry({}), entry({ caseId: "c2" })];
  const risk = entry({ dimension: "behavioral_quality", label: "advisory", verdict: "worse" });
  const same = entry({ dimension: "behavioral_quality", label: "advisory", verdict: "same" });
  const confidence = (scorecard: ScorecardEntry[]) => composeDecision("hcand_1", scorecard).reasons[0];
  assert.equal(confidence([...baseline, risk]), confidence([...baseline, risk, risk, same, same]));
  assert.notEqual(confidence(baseline), confidence([...baseline, risk]));
});

test("missing baseline verifier evidence stays unknown and cannot lower candidate confidence", () => {
  const candidate: any = {
    id: "p1", caseId: "c1", status: "SUCCEEDED",
    metrics: { verifierPass: false, wallClockMs: 100, tokens: 0, toolErrors: 0, score: 0 },
    artifacts: {}, observations: [],
  };
  const scorecard = compareProbes([], [candidate], "hcand_1");
  const correctness = scorecard.find((item) => item.dimension === "correctness");

  assert.ok(correctness);
  assert.equal(correctness.verdict, "unknown");
  assert.equal(correctness.confidence, 0);
  assert.ok(scorecard.every((item) => item.verdict === "unknown" && item.confidence === 0));
  const decision = composeDecision("hcand_1", scorecard);
  assert.equal(decision.recommendation, "review");
  assert.match(decision.reasons[0], /no deterministic correctness evidence/);
});

test("blocked probes provide no confidence for a deterministic comparison", () => {
  const baseline: any = {
    id: "b1", caseId: "c1", status: "BLOCKED",
    metrics: { verifierPass: false, wallClockMs: 100, tokens: 0, toolErrors: 0, score: 0 },
    artifacts: {}, observations: [],
  };
  const candidate: any = {
    id: "p1", caseId: "c1", status: "SUCCEEDED",
    metrics: { verifierPass: true, wallClockMs: 100, tokens: 0, toolErrors: 0, score: 1 },
    artifacts: {}, observations: [],
  };
  const correctness = compareProbes([baseline], [candidate], "hcand_1")
    .find((item) => item.dimension === "correctness");

  assert.ok(correctness);
  assert.equal(correctness.verdict, "unknown");
  assert.equal(correctness.confidence, 0);
});

test("paired verifier confidence is capped by the weaker probe support", () => {
  const probe = (id: string, candidateId: string, confidence: number | null) => ({
    id, caseId: "c1", candidateId, status: "SUCCEEDED",
    metrics: { verifierPass: true, wallClockMs: 100, tokens: 0, toolErrors: 0, score: 1, confidence },
    artifacts: {}, observations: [],
  });
  const scorecard = compareProbes(
    [probe("b1", "base", 0.9) as any],
    [probe("p1", "hcand_1", 0.2) as any],
    "hcand_1",
  );
  const correctness = scorecard.find((item) => item.dimension === "correctness");

  assert.ok(correctness);
  assert.equal(correctness.confidence, 0.2);
});

test("confidence summaries do not impute missing scores or claim probability calibration", () => {
  const scorecard = [entry({ confidence: undefined }), entry({ caseId: "c2", confidence: 0.9 })];
  const decision = composeDecision("hcand_1", scorecard);
  const report = buildPromotionReport({
    id: "hprom_1", runId: "hir_1", baseHarnessId: "hbase_1", candidateId: "hcand_1", decision, scorecard,
  });
  const rendered = renderPromotionReportMd(report);

  assert.match(decision.reasons[0], /evidence support=0\.45/);
  assert.match(rendered, /avg support=0\.45/);
  assert.match(rendered, /not empirically calibrated probabilities/);
  assert.match(rendered, /Missing confidence contributes zero support/);
});

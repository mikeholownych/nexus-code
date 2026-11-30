import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HarnessOrchestrator } from "../src/core/harness/orchestrator.js";
import { beginCurrentInferenceSubmission } from "../src/core/inference_admission.js";
import { HarnessStore } from "../src/core/harness/store.js";
import { judgeRubric } from "../src/core/harness/rubric_judge.js";
import type { ProbeResult } from "../src/core/harness/types.js";

test("task suite references, thresholds, and model rubric scores reach the report as advisory evidence", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-rubric-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = path.join(root, "base");
  fs.mkdirSync(base);
  fs.writeFileSync(path.join(base, "artifact.txt"), "fixture");
  const suite = path.join(root, "suite.json");
  fs.writeFileSync(suite, JSON.stringify({
    schemaVersion: 1,
    id: "suite",
    cases: [{
      id: "case1",
      description: "Artifact case with a rubric",
      prompt: "Check the artifact",
      expected: { artifactPath: "artifact.txt", rubricRef: "rubrics/foo.md", rubricPrompt: "Rate the supplied artifact evidence.", rubricCriteria: [{ metric: "toolErrors", maximum: 0 }] },
    }],
  }));
  const store = new HarnessStore({ rootDir: path.join(root, "state") });
  const orchestrator = new HarnessOrchestrator(store);
  const run = await orchestrator.init({ taskSuitePath: suite, basePath: base, store, maxTokens: 7 });
  let citedProbeIds: string[] = [];
  const result = await orchestrator.run(run.id, { store, mock: true, rubricRequest: async (contract, input) => {
    assert.match(contract, /advisory/);
    assert.equal(beginCurrentInferenceSubmission(3, 10).outputTokenLimit, 4);
    assert.equal(store.loadRun(run.id).actualUsage.tokenReservations, 7);
    const parsed = JSON.parse(input);
    assert.equal(parsed.rubric, "Rate the supplied artifact evidence.");
    citedProbeIds = [parsed.baseline.id, parsed.candidate.id];
    return {
      baseline: 1,
      candidate: 3,
      rationale: "Candidate met the artifact criterion with fewer tool errors.",
      evidenceIds: citedProbeIds,
    };
  } });
  assert.equal(result.status, "COMPLETED");
  const report = store.loadReport(run.id);
  assert.ok(report);
  const entries = report.scorecard;
  const rubric = entries.find((e) => e.dimension === "behavioral_quality" && String(e.advisoryReason ?? "").includes("rubric referenced"));
  assert.ok(rubric, "expected rubric advisory entry");
  assert.equal(rubric.candidateValue, "rubrics/foo.md");
  assert.equal(rubric.evidenceIds.length, 2);
  assert.equal(rubric.label, "advisory");
  assert.equal(rubric.verdict, "unknown");
  assert.ok((rubric.confidence ?? 1) < 0.5);
  assert.match(String(rubric.advisoryReason), /non-authoritative|advisory only/i);
  const criterion = entries.find((e) => e.advisoryReason?.includes("criterion toolErrors <= 0"));
  assert.ok(criterion);
  assert.equal(criterion.label, "advisory");
  assert.equal(criterion.baseValue, 0);
  assert.equal(criterion.candidateValue, 0);
  assert.equal(criterion.verdict, "same");
  assert.deepEqual(criterion.evidenceIds, rubric.evidenceIds);
  const model = entries.find((entry) => entry.advisoryReason?.includes("model rubric judgment"));
  assert.ok(model);
  assert.equal(model.label, "advisory");
  assert.equal(model.verdict, "better");
  assert.deepEqual(model.evidenceIds, rubric.evidenceIds);
  assert.match(model.advisoryReason ?? "", /Candidate met the artifact criterion/);
  assert.deepEqual(model.evidenceIds, citedProbeIds);
  assert.match(fs.readFileSync(store.reportMdPath(run.id), "utf8"), /Candidate met the artifact criterion/);
  assert.equal(report.changes.some((change) => change.recommendation === "apply"), false);
});

function probe(id: string, candidateId: string): ProbeResult {
  return {
    schemaVersion: 1,
    id,
    runId: "run-rubric-unit",
    candidateId,
    caseId: "case1",
    status: "SUCCEEDED",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:01.000Z",
    metrics: { wallClockMs: 10, tokens: 0, toolErrors: 0, verifierPass: null },
    artifacts: {},
    observations: ["artifact found"],
  };
}

test("model rubric judgment requires a bounded rationale and citations to both supplied probes", async () => {
  const baseline = probe("probe-baseline", "base");
  const candidate = probe("probe-candidate", "candidate-1");
  let sentInput: { baseline?: { id?: string }; candidate?: { id?: string } } | undefined;
  const entry = await judgeRubric("Check the artifact.", baseline, candidate, async (contract, input) => {
    assert.match(contract, /rationale/i);
    sentInput = JSON.parse(input) as typeof sentInput;
    return {
      baseline: 1,
      candidate: 3,
      rationale: "The candidate produced the required artifact and had fewer tool errors.",
      evidenceIds: [baseline.id, candidate.id],
    };
  }, new AbortController().signal);

  assert.equal(sentInput?.baseline.id, baseline.id);
  assert.equal(sentInput?.candidate.id, candidate.id);
  assert.equal(entry.verdict, "better");
  assert.match(entry.advisoryReason ?? "", /required artifact and had fewer tool errors/);
  assert.deepEqual(entry.evidenceIds, [baseline.id, candidate.id]);
});

test("malformed or unsupported model rubric explanations yield unknown evidence", async () => {
  const baseline = probe("probe-baseline", "base");
  const candidate = probe("probe-candidate", "candidate-1");
  const invalidResponses = [
    { baseline: 1, candidate: 3, evidenceIds: [baseline.id, candidate.id] },
    { baseline: 1, candidate: 3, rationale: "Score only.", evidenceIds: [baseline.id] },
    { baseline: 1, candidate: 3, rationale: "Unsupported citation.", evidenceIds: [baseline.id, "probe-not-provided"] },
    { baseline: 1, candidate: 3, rationale: "x".repeat(401), evidenceIds: [baseline.id, candidate.id] },
  ];

  for (const response of invalidResponses) {
    const entry = await judgeRubric("Check the artifact.", baseline, candidate, async () => response, new AbortController().signal);
    assert.equal(entry.verdict, "unknown");
    assert.equal(entry.baseValue, null);
    assert.equal(entry.candidateValue, null);
    assert.equal(entry.confidence, 0);
  }
});

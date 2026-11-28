import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HarnessOrchestrator } from "../src/core/harness/orchestrator.js";
import { beginCurrentInferenceSubmission } from "../src/core/inference_admission.js";
import { HarnessStore } from "../src/core/harness/store.js";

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
  const result = await orchestrator.run(run.id, { store, mock: true, rubricRequest: async (contract, input) => {
    assert.match(contract, /advisory/);
    assert.equal(beginCurrentInferenceSubmission(3, 10).outputTokenLimit, 4);
    assert.equal(store.loadRun(run.id).actualUsage.tokenReservations, 7);
    assert.equal(JSON.parse(input).rubric, "Rate the supplied artifact evidence.");
    return { baseline: 1, candidate: 3 };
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
  assert.equal(report.changes.some((change) => change.recommendation === "apply"), false);
});

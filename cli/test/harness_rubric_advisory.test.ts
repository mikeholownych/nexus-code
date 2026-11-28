import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HarnessOrchestrator } from "../src/core/harness/orchestrator.js";
import { HarnessStore } from "../src/core/harness/store.js";

test("task suite rubric reference reaches the report as advisory evidence", async (t) => {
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
      expected: { artifactPath: "artifact.txt", rubricRef: "rubrics/foo.md", rubricCriteria: [{ metric: "toolErrors", maximum: 0 }] },
    }],
  }));
  const store = new HarnessStore({ rootDir: path.join(root, "state") });
  const orchestrator = new HarnessOrchestrator(store);
  const run = await orchestrator.init({ taskSuitePath: suite, basePath: base, store });
  const result = await orchestrator.run(run.id, { store, mock: true });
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
});

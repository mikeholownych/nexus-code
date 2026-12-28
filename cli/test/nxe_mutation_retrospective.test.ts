import "./helpers/leak_guard.js";
import test from "node:test";
import assert from "node:assert/strict";
import { generateControlledRetrospective } from "../src/ceri/retrospective.js";
import type { EngineeringOutcomeRunRecord } from "../src/ceri/engineering_outcome.js";

const run = {
  runId: "run-1", taskId: "task", taskVersion: "1", taskTitle: "fixture", taskObjective: "test",
  verdict: "PASSED_WITH_EVIDENCE", verdictReasons: [], evidenceReferences: ["test:fixture"],
  providerMetadata: { repositoryRevision: "a".repeat(40) }, secondaryMetrics: {},
  qualityChecks: { changesCorrect: true, withinAuthorizedScope: true, requiredVerifiersRanAndPassed: true },
  collaborationMetrics: { externalEditsPreserved: true }, recoveryMetrics: {},
  unexpectedlyExpensive: false, expensiveReasons: [],
} as unknown as EngineeringOutcomeRunRecord;

test("mutation survivors trigger a review-only retrospective after a passing run", () => {
  const retro = generateControlledRetrospective(run, { mutationEvidence: {
    commit: "a".repeat(40), registrySha256: "b".repeat(64),
    results: [{ id: "D01", classification: "SURVIVED", critical: true }],
  } } as any);
  assert.ok(retro);
  assert.ok(retro.triggerReasons.includes("critical_mutation_survived" as any));
  assert.match(retro.prioritizedActions[0].proposal.testRecommendations.join(" "), /D01/);
  assert.equal(retro.governanceGuard.mutatesReleaseGates, false);
});

test("unbound mutation evidence cannot establish qualification", () => {
  const retro = generateControlledRetrospective(run, { mutationEvidence: {
    commit: "c".repeat(40), registrySha256: "b".repeat(64),
    results: [{ id: "D01", classification: "KILLED", critical: true }],
  } } as any);
  assert.ok(retro);
  assert.ok(retro.triggerReasons.includes("mutation_qualification_incomplete" as any));
});

test("commit-bound gate reports can be reviewed by the existing retrospective", async () => {
  const { mutationEvidenceFromReport } = await import("../src/ceri/retrospective.js");
  const report = { schema: 1, passed: false, diagnostic: null, commit: "a".repeat(40), registrySha256: "b".repeat(64),
    results: [{ id: "D01", critical: true, classification: "SURVIVED" },
      { id: "E03", critical: true, classification: "BLOCKED", future: true }] };
  assert.equal(mutationEvidenceFromReport(report, { sha256: "c".repeat(64), requiredIds: ["D01"], futureIds: ["E03"] }), undefined);
  const evidence = mutationEvidenceFromReport(report, { sha256: "b".repeat(64), requiredIds: ["D01"], futureIds: ["E03"] });
  assert.ok(evidence);
  assert.equal(evidence.results.length, 1);
  assert.ok(generateControlledRetrospective(run, { mutationEvidence: evidence })?.triggerReasons.includes("critical_mutation_survived"));
});

test("diagnostic and incomplete reports cannot establish retrospective qualification", async () => {
  const { mutationEvidenceFromReport } = await import("../src/ceri/retrospective.js");
  const partial = { schema: 1, commit: "a".repeat(40), registrySha256: "b".repeat(64),
    passed: false, diagnostic: "D01", results: [{ id: "D01", critical: true, classification: "KILLED" }] };
  assert.equal(mutationEvidenceFromReport(partial, { sha256: "b".repeat(64), requiredIds: ["D01", "D02"], futureIds: [] }), undefined);
  assert.equal(mutationEvidenceFromReport({ ...partial, diagnostic: null, passed: true }, { sha256: "b".repeat(64), requiredIds: ["D01", "D02"], futureIds: [] }), undefined);
});

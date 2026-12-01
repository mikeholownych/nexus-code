import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateHarnessManifest, validateHirRun, validateHirTaskSuite, validateProbeResult, validatePromotionReport } from "../src/core/harness/schema.js";

describe("harness schema", () => {
  it("accepts a valid manifest", () => {
    const manifest = {
      schemaVersion: 1,
      id: "harn_123",
      createdAt: "2026-11-26T00:00:00.000Z",
      source: { kind: "path", ref: "/tmp/base" },
      components: [{ kind: "system_prompt", path: "SYSTEM.md", contentHash: "abc", bytes: 10, mutable: true }],
    };
    assert.equal(validateHarnessManifest(manifest).ok, true);
  });

  it("rejects path escape in manifest component", () => {
    const manifest = {
      schemaVersion: 1,
      id: "harn_123",
      createdAt: "2026-11-26T00:00:00.000Z",
      source: { kind: "path", ref: "/tmp/base" },
      components: [{ kind: "system_prompt", path: "../escape.md", contentHash: "abc", bytes: 10, mutable: true }],
    };
    const res = validateHarnessManifest(manifest);
    assert.equal(res.ok, false);
  });

  it("accepts a valid task suite", () => {
    const suite = {
      schemaVersion: 1,
      id: "suite_1",
      cases: [{ id: "case1", description: "d", prompt: "p" }],
    };
    assert.equal(validateHirTaskSuite(suite).ok, true);
  });

  it("rejects duplicate case ids", () => {
    const suite = {
      schemaVersion: 1,
      id: "suite_1",
      cases: [{ id: "case1", description: "d", prompt: "p" }, { id: "case1", description: "d2", prompt: "p2" }],
    };
    assert.equal(validateHirTaskSuite(suite).ok, false);
  });

  it("accepts a valid run", () => {
    const run = {
      schemaVersion: 1,
      id: "hir_123",
      status: "CREATED",
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
      baseHarnessId: "harn_123",
      taskSuiteRef: "suite_1",
      budgets: { maxRounds: 1, maxCandidatesPerRound: 2, maxProbes: 4, maxWallClockMs: 60000, maxProbeWallClockMs: 30000, maxConcurrentProbes: 1 },
      policy: { allowLiveProfileMutation: false, allowRepoMutation: false, allowNetwork: false, redactSecrets: true, approvalModePinned: "pinned" },
      rounds: [],
      candidateIds: [],
      probeIds: [],
      evidenceIds: [],
      actualUsage: { probes: 0, wallClockMs: 0, tokens: 0 },
    };
    assert.equal(validateHirRun(run).ok, true);
  });

  it("rejects run with live mutation allowed", () => {
    const run = {
      schemaVersion: 1,
      id: "hir_123",
      status: "CREATED",
      createdAt: "2026-11-26T00:00:00.000Z",
      updatedAt: "2026-11-26T00:00:00.000Z",
      baseHarnessId: "harn_123",
      taskSuiteRef: "suite_1",
      budgets: { maxRounds: 1, maxCandidatesPerRound: 2, maxProbes: 4, maxWallClockMs: 60000, maxProbeWallClockMs: 30000, maxConcurrentProbes: 1 },
      policy: { allowLiveProfileMutation: true, allowRepoMutation: false, allowNetwork: false, redactSecrets: true, approvalModePinned: "pinned" },
      rounds: [],
      candidateIds: [],
      probeIds: [],
      evidenceIds: [],
      actualUsage: { probes: 0, wallClockMs: 0, tokens: 0 },
    };
    assert.equal(validateHirRun(run).ok, false);
  });

  it("rejects non-finite or out-of-range scorecard confidence", () => {
    const report = (confidence: unknown) => ({
      schemaVersion: 1,
      id: "hprom_123",
      runId: "hir_123",
      baseHarnessId: "harn_123",
      status: "READY_FOR_REVIEW",
      createdAt: "2026-11-26T00:00:00.000Z",
      changes: [],
      scorecard: [{
        candidateId: "hcand_123",
        caseId: "case1",
        dimension: "correctness",
        label: "deterministic",
        baseValue: false,
        candidateValue: true,
        verdict: "better",
        confidence,
        evidenceIds: ["hprobe_123"],
      }],
      applyInstructions: [],
      nonPromotable: [],
      noApplyWarning: "Review only; no automatic promotion.",
    });

    assert.equal(validatePromotionReport(report(0)).ok, true);
    assert.equal(validatePromotionReport(report(1)).ok, true);
    for (const invalid of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, null]) {
      assert.equal(validatePromotionReport(report(invalid)).ok, false, `accepted confidence ${String(invalid)}`);
    }
  });

  it("rejects invalid confidence support on probe results", () => {
    const probe = (confidence: unknown) => ({
      schemaVersion: 1,
      id: "hprobe_123",
      runId: "hir_123",
      candidateId: "hcand_123",
      caseId: "case1",
      status: "SUCCEEDED",
      startedAt: "2026-11-26T00:00:00.000Z",
      endedAt: "2026-11-26T00:00:01.000Z",
      metrics: { wallClockMs: 1000, tokens: 0, toolErrors: 0, verifierPass: true, confidence },
      artifacts: {},
      observations: [],
    });

    assert.equal(validateProbeResult(probe(0)).ok, true);
    assert.equal(validateProbeResult(probe(1)).ok, true);
    assert.equal(validateProbeResult(probe(null)).ok, true);
    for (const invalid of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
      assert.equal(validateProbeResult(probe(invalid)).ok, false, `accepted confidence ${String(invalid)}`);
    }
  });
});

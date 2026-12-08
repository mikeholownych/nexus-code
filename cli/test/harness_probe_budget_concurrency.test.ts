import { setTimeout as delay } from "node:timers/promises";
import { beginCurrentInferenceSubmission, currentInferenceOutputTokenLimitRequired } from "../src/core/inference_admission.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HarnessOrchestrator } from "../src/core/harness/orchestrator.js";
import { HarnessStore } from "../src/core/harness/store.js";
import type { ProbeAdapter, ProbeInput } from "../src/core/harness/probe_adapter.js";
import type { HarnessImprovementRun, ProbeResult } from "../src/core/harness/types.js";

interface Fixture {
  root: string;
  base: string;
  store: HarnessStore;
  run: HarnessImprovementRun;
}

async function fixture(maxProbes: number, initialUsage = 0): Promise<Fixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hir-probe-budget-"));
  const base = path.join(root, "base");
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, "SYSTEM.md"), "base\n");
  fs.writeFileSync(path.join(base, "artifact.txt"), "ok\n");
  const suitePath = path.join(root, "suite.json");
  fs.writeFileSync(suitePath, JSON.stringify({
    schemaVersion: 1,
    id: "suite",
    cases: [1, 2, 3, 4].map((n) => ({ id: `case${n}`, description: `case ${n}`, prompt: "probe" })),
  }));
  const store = new HarnessStore({ rootDir: path.join(root, "state") });
  const orchestrator = new HarnessOrchestrator(store);
  const run = await orchestrator.init({ taskSuitePath: suitePath, basePath: base, store, maxProbes });
  run.budgets.maxConcurrentProbes = 4;
  run.actualUsage.probes = initialUsage;
  store.saveRun(run);
  return { root, base, store, run };
}

class CountingAdapter implements ProbeAdapter {
  readonly calls: ProbeInput[] = [];
  readonly persistedProbeCounts: number[] = [];
  active = 0;
  peak = 0;

  async run(input: ProbeInput): Promise<ProbeResult> {
    this.calls.push(input);
    this.persistedProbeCounts.push(input.store?.loadRun(input.runId).actualUsage.probes ?? -1);
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    this.active--;
    const at = new Date().toISOString();
    return {
      schemaVersion: 1,
      id: `probe-${this.calls.length}-${input.candidateId}-${input.case.id}`,
      runId: input.runId,
      candidateId: input.candidateId,
      caseId: input.case.id,
      status: "SUCCEEDED",
      startedAt: at,
      endedAt: at,
      metrics: { wallClockMs: 20, tokens: 0, toolErrors: 0, verifierPass: null },
      artifacts: {},
      observations: [],
    };
  }
}

describe("HIR concurrent probe budget reservations", () => {
  it("does not dispatch more probes than a nearly exhausted run budget", async () => {
    const f = await fixture(2);
    const adapter = new CountingAdapter();
    const result = await new HarnessOrchestrator(f.store).run(f.run.id, { store: f.store, adapter, candidatePath: f.base });

    assert.equal(adapter.calls.length, 2);
    assert.equal(adapter.peak, 2);
    assert.equal(result.actualUsage.probes, 2);
    assert.equal(result.status, "BLOCKED");
  });

  it("never dispatches more baseline and candidate probes than the run-wide budget", async () => {
    const f = await fixture(6);
    const adapter = new CountingAdapter();
    const result = await new HarnessOrchestrator(f.store).run(f.run.id, { store: f.store, adapter, candidatePath: f.base });

    assert.ok(adapter.peak > 1, "configured bounded concurrency should be exercised");
    assert.ok(adapter.peak <= 4, `peak ${adapter.peak} exceeded configured concurrency 4`);
    assert.ok(adapter.calls.length <= 6, `dispatched ${adapter.calls.length} probes with maxProbes=6`);
    assert.ok(result.actualUsage.probes <= 6, `recorded ${result.actualUsage.probes} probes with maxProbes=6`);
    assert.ok(adapter.persistedProbeCounts.every((count) => count >= 1 && count <= 6), "each adapter call must observe its durable reservation");
    assert.equal(f.store.loadRun(f.run.id).actualUsage.probes, result.actualUsage.probes);
    assert.equal(result.status, "BLOCKED");
  });

  it("resumes near exhaustion using only the remaining probe allowance", async () => {
    const f = await fixture(6, 5);
    const adapter = new CountingAdapter();
    const result = await new HarnessOrchestrator(f.store).run(f.run.id, { store: f.store, adapter, candidatePath: f.base });

    assert.equal(adapter.calls.length, 1);
    assert.equal(result.actualUsage.probes, 6);
    assert.equal(f.store.loadRun(f.run.id).actualUsage.probes, 6);
    assert.equal(result.status, "BLOCKED");
  });


  it("reserves a run-wide inference budget before dispatch and blocks incomplete results", async () => {
    const f = await fixture(8);
    f.run.budgets.maxTokens = 7;
    f.run.budgets.maxConcurrentProbes = 1;
    f.store.saveRun(f.run);
    const allowances: number[] = [];
    class InferenceAdapter extends CountingAdapter {
      override async run(input: ProbeInput): Promise<ProbeResult> {
        assert.equal(currentInferenceOutputTokenLimitRequired(), true);
        const admission = beginCurrentInferenceSubmission(3, 10);
        allowances.push(admission.outputTokenLimit!);
        assert.equal(f.store.loadRun(f.run.id).actualUsage.tokenReservations, 7);
        return super.run(input);
      }
    }
    const result = await new HarnessOrchestrator(f.store).run(f.run.id, { store: f.store, adapter: new InferenceAdapter() });
    assert.deepEqual(allowances, [4]);
    assert.equal(result.status, "BLOCKED");
    assert.match(result.reason ?? "", /token budget/);
    assert.equal(result.promotionReportId, undefined);
  });

  it("aborts proposal generation when the remaining run budget expires", async (t) => {
    const f = await fixture(16);
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
    f.run.budgets.maxRounds = 2;
    // Leave headroom for setup and the first round on slower/contended CI
    // workers; the proposal itself must still outlast the remaining budget.
    f.run.budgets.maxWallClockMs = 5000;
    f.store.saveRun(f.run);
    let proposalSignal: AbortSignal | undefined;
    const result = await new HarnessOrchestrator(f.store).run(f.run.id, {
      store: f.store, mock: true,
      proposalAdapter: {
        async propose({ signal }) {
          proposalSignal = signal;
          await delay(6000, undefined, { signal });
          return [];
        },
      },
    });
    assert.equal(proposalSignal?.aborted, true);
    assert.equal(result.status, "BLOCKED");
    assert.match(result.reason ?? "", /wall-clock budget exhausted/);
    assert.equal(result.promotionReportId, undefined);
  });

  it("caps probe time by the remaining run budget and blocks a late final result", async (t) => {
    const f = await fixture(8);
    f.run.budgets.maxConcurrentProbes = 1;
    f.run.actualUsage.wallClockMs = f.run.budgets.maxWallClockMs - 1000;
    f.store.saveRun(f.run);

    let clock = Date.now();
    t.mock.method(Date, "now", () => clock);
    class LateAdapter extends CountingAdapter {
      override async run(input: ProbeInput): Promise<ProbeResult> {
        const result = await super.run(input);
        if (input.candidateId !== "base" && input.case.id === "case4") clock += 1001;
        return result;
      }
    }

    const adapter = new LateAdapter();
    const result = await new HarnessOrchestrator(f.store).run(f.run.id, { store: f.store, adapter, candidatePath: f.base });

    assert.equal(adapter.calls.length, 8);
    assert.ok(adapter.calls.every((call) => call.timeoutMs === 1000));
    assert.equal(result.status, "BLOCKED");
    assert.match(result.reason ?? "", /wall-clock budget exhausted/);
    assert.equal(result.promotionReportId, undefined);
  });

  it("accepts the configured concurrency ceiling and rejects larger values", async () => {
    const f = await fixture(4);
    const invalid = f.store.loadRun(f.run.id);
    invalid.budgets.maxConcurrentProbes = 5;
    assert.throws(() => f.store.saveRun(invalid), /invalid budgets\.maxConcurrentProbes/);
  });

  it("keeps the run lock until an aborted parallel probe settles", async (t) => {
    const f = await fixture(8);
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const adapter = new CountingAdapter();
    const drive = new HarnessOrchestrator(f.store);
    const running = drive.run(f.run.id, {
      store: f.store,
      adapter: { async run(input) {
        if (input.case.id === "case1") {
          await entered.promise;
          throw new Error("parallel probe failed");
        }
        input.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
        entered.resolve();
        await release.promise;
        return adapter.run(input);
      } },
    });
    const rejected = assert.rejects(running, /parallel probe failed/);
    try {
      await aborted.promise;
      await assert.rejects(drive.run(f.run.id, { store: f.store, mock: true }), /already being driven/);
    } finally {
      release.resolve();
    }
    await rejected;
    assert.equal(f.store.loadReport(f.run.id), undefined);
  });

  it("persists completed sibling probes and their usage when a parallel probe fails", async (t) => {
    const f = await fixture(8);
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
    f.run.budgets.maxConcurrentProbes = 2;
    f.store.saveRun(f.run);

    const candidateSiblingStarted = Promise.withResolvers<void>();
    const candidateSiblingAborted = Promise.withResolvers<void>();
    let completedSiblingId = "";
    const adapter: ProbeAdapter = {
      async run(input) {
        const at = new Date().toISOString();
        if (input.candidateId !== "base" && input.case.id === "case1") {
          await candidateSiblingStarted.promise;
          throw new Error("candidate probe failed");
        }
        if (input.candidateId !== "base" && input.case.id === "case2") {
          input.signal?.addEventListener("abort", () => candidateSiblingAborted.resolve(), { once: true });
          candidateSiblingStarted.resolve();
          await candidateSiblingAborted.promise;
        }
        const probeId = `probe-${input.candidateId}-${input.case.id}`;
        if (input.candidateId !== "base" && input.case.id === "case2") completedSiblingId = probeId;
        return {
          schemaVersion: 1,
          id: probeId,
          runId: input.runId,
          candidateId: input.candidateId,
          caseId: input.case.id,
          status: "SUCCEEDED",
          startedAt: at,
          endedAt: at,
          metrics: { wallClockMs: 1, tokens: input.candidateId === "base" ? 2 : 13, toolErrors: 0, verifierPass: null },
          artifacts: {},
          observations: [],
        };
      },
    };

    await assert.rejects(
      new HarnessOrchestrator(f.store).run(f.run.id, { store: f.store, adapter, candidatePath: f.base }),
      /candidate probe failed/,
    );

    const saved = f.store.loadRun(f.run.id);
    assert.equal(saved.status, "FAILED");
    assert.equal(saved.rounds[0].status, "FAILED");
    assert.match(saved.reason ?? "", /Parallel probe batch failed: candidate probe failed/);
    assert.equal(saved.actualUsage.probes, 4, "all dispatched probes remain counted by their durable reservations");
    assert.equal(saved.actualUsage.tokens, 17, "usage includes both baselines and the completed candidate sibling");
    assert.ok(saved.probeIds.includes(completedSiblingId), "completed candidate sibling is referenced by the run");
    assert.equal(f.store.loadProbe(completedSiblingId).metrics.tokens, 13);
    assert.equal(f.store.loadReport(f.run.id), undefined);
  });

  it("does not dispatch when persisting a probe reservation fails", async () => {
    const f = await fixture(4);
    const adapter = new CountingAdapter();
    const saveRun = f.store.saveRun.bind(f.store);
    f.store.saveRun = (run) => {
      if (run.actualUsage.probes > 0) throw new Error("injected reservation persistence failure");
      saveRun(run);
    };

    await assert.rejects(
      new HarnessOrchestrator(f.store).run(f.run.id, { store: f.store, adapter, candidatePath: f.base }),
      /injected reservation persistence failure/,
    );
    assert.equal(adapter.calls.length, 0);
  });
});

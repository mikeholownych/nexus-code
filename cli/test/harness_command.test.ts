import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalLlmClient } from "../src/client.js";
import { executeHarnessSlashCommand } from "../src/harness_command.js";

describe("/harness slash command", () => {
  it("returns usage on empty args", async () => {
    const res = await executeHarnessSlashCommand("", {} as any, new AbortController().signal);
    assert.equal(res.success, false);
    assert.match(res.output, /Usage: \/harness/);
  });

  it("init/run/report flow works", async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hir-slash-"));
    const base = path.join(tmp, "base");
    fs.mkdirSync(base);
    fs.writeFileSync(path.join(base, "artifact.txt"), "ok\n");
    const suite = path.join(tmp, "suite.json");
    fs.writeFileSync(suite, JSON.stringify({ schemaVersion: 1, id: "s", cases: [{ id: "c1", description: "d", prompt: "p", expected: { artifactPath: "artifact.txt", rubricPrompt: "Rate the artifact evidence." } }] }));
    const old = process.env.NEXUS_STATE_DIR;
    process.env.NEXUS_STATE_DIR = path.join(tmp, "state");
    try {
      const init = await executeHarnessSlashCommand(`init --task-suite ${suite} --base ${base} --max-tokens 10000 --max-wall-clock-ms 50000 --max-probe-wall-clock-ms 12000 --max-concurrent-probes 2`, {} as any, new AbortController().signal);
      assert.equal(init.success, true, init.output);
      const run = JSON.parse(init.output);
      assert.equal(run.budgets.maxTokens, 10000);
      assert.equal(run.budgets.maxWallClockMs, 50000);
      assert.equal(run.budgets.maxProbeWallClockMs, 12000);
      assert.equal(run.budgets.maxConcurrentProbes, 2);
      const invalid = await executeHarnessSlashCommand(`init --task-suite ${suite} --base ${base} --max-tokens --mock`, {} as any, new AbortController().signal);
      assert.equal(invalid.success, false);
      assert.match(invalid.output, /--max-tokens requires a positive integer/);
      const judge = t.mock.method(LocalLlmClient.prototype, "chatCompletion", async (messages) => {
        const input = JSON.parse(messages[1]?.content ?? "{}");
        assert.equal(input.rubric, "Rate the artifact evidence.");
        assert.equal(typeof input.baseline?.id, "string");
        assert.equal(typeof input.candidate?.id, "string");
        return {
          role: "assistant",
          content: JSON.stringify({
            baseline: 2,
            candidate: 3,
            rationale: "The candidate probe provides stronger artifact evidence.",
            evidenceIds: [input.baseline.id, input.candidate.id],
          }),
        };
      });
      const config = { workspace: base, model: "fixture", endpoint: "http://127.0.0.1:1/v1" } as any;
      const ran = await executeHarnessSlashCommand(`run ${run.id} --mock --nexus-judge`, config, new AbortController().signal);
      assert.equal(judge.mock.calls.length, 1);
      assert.deepEqual(judge.mock.calls[0].arguments[1], []);
      assert.equal(ran.success, true, ran.output);
      const report = await executeHarnessSlashCommand(`report ${run.id}`, {} as any, new AbortController().signal);
      assert.equal(report.success, true, report.output);
      assert.match(report.output, /does not apply/i);
      const judgment = JSON.parse(report.output).scorecard.find((entry: { advisoryReason?: string }) =>
        entry.advisoryReason?.includes("model rubric judgment"));
      assert.equal(judgment?.label, "advisory");
      assert.equal(judgment?.verdict, "better");
      const preview = await executeHarnessSlashCommand(`apply-preview ${run.id}`, {} as any, new AbortController().signal);
      assert.equal(preview.success, true, preview.output);
      assert.match(JSON.parse(preview.output).noApplyWarning, /review-only/);

      const blockedInit = await executeHarnessSlashCommand(`init --task-suite ${suite} --base ${base}`, {} as any, new AbortController().signal);
      const blockedRun = JSON.parse(blockedInit.output);
      const blocked = await executeHarnessSlashCommand(`run ${blockedRun.id}`, {} as any, new AbortController().signal);
      assert.equal(blocked.success, false);
      assert.equal(JSON.parse(blocked.output).status, "BLOCKED");
    } finally {
      if (old === undefined) delete process.env.NEXUS_STATE_DIR;
      else process.env.NEXUS_STATE_DIR = old;
    }
  });
});

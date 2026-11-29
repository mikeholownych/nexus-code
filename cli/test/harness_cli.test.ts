import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { Command } from "commander";
import { HarnessOrchestrator } from "../src/core/harness/orchestrator.js";
import { registerHarnessCommands, withJsonStdout } from "../src/harness_cli.js";

function cliBin() { return path.resolve("dist/index.js"); }

function mk() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hir-cli-"));
  const base = path.join(tmp, "base");
  fs.mkdirSync(base); fs.writeFileSync(path.join(base, "SYSTEM.md"), "base\n"); fs.writeFileSync(path.join(base, "artifact.txt"), "ok\n");
  const suite = path.join(tmp, "suite.json");
  fs.writeFileSync(suite, JSON.stringify({ schemaVersion: 1, id: "suite1", cases: [{ id: "c1", description: "d", prompt: "p", expected: { artifactPath: "artifact.txt" } }] }));
  const state = path.join(tmp, "state");
  return { tmp, base, suite, state };
}

describe("nexus harness CLI", () => {
  it("uses the local Nexus connection for probes and proposals with credentials bound to their origin", async (t) => {
    const { tmp, state } = mk();
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const endpoint = "http://127.0.0.1:12345/v1";
    for (const [key, value] of Object.entries({
      LOCAL_LLM_ENDPOINT: endpoint, LOCAL_LLM_MODEL: "fixture-model",
      LOCAL_LLM_API_KEY: "fixture-credential", LOCAL_LLM_CREDENTIAL_ORIGIN: endpoint,
    })) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    }
    const run = t.mock.method(HarnessOrchestrator.prototype, "run", async () => ({ status: "COMPLETED" }));
    const program = new Command();
    registerHarnessCommands(program);
    await program.parseAsync(["harness", "run", "run", "--state-dir", state,
      "--nexus-agent", "--nexus-propose", "--nexus-propose-endpoint", "http://127.0.0.1:12346/v1", "--json"], { from: "user" });
    const [, options] = run.mock.calls[0].arguments;
    assert.equal(options.nexusAgentConfig.endpoint, endpoint);
    assert.equal(options.nexusAgentConfig.model, "fixture-model");
    assert.equal(options.nexusAgentConfig.credentialOrigin, "http://127.0.0.1:12345");
    assert.equal(options.nexusProposalConfig.endpoint, "http://127.0.0.1:12346/v1");
    assert.equal(options.nexusProposalConfig.credentialOrigin, options.nexusAgentConfig.credentialOrigin);
  });

  it("keeps incidental run output on stderr and restores stdout for the JSON result", async () => {
    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const capture = (chunks: string[]) => (chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
      done?.();
      return true;
    };
    const stdoutSpy = capture(stdoutChunks) as any;
    process.stdout.write = stdoutSpy;
    process.stderr.write = capture(stderrChunks) as any;

    try {
      const result = await withJsonStdout(true, async () => {
        console.log("agent progress");
        return { status: "COMPLETED" };
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);

      assert.equal(stderrChunks.join(""), "agent progress\n");
      assert.deepEqual(JSON.parse(stdoutChunks.join("")), result);
      assert.equal(process.stdout.write, stdoutSpy);
    } finally {
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
    }
  });

  it("init/status/show/report/cancel work with --json", () => {
    const { base, suite, state } = mk();
    const init = spawnSync(process.execPath, [cliBin(), "harness", "init", "--task-suite", suite, "--base", base, "--state-dir", state, "--max-wall-clock-ms", "45000", "--max-probe-wall-clock-ms", "12000", "--max-concurrent-probes", "2", "--max-tokens", "10000", "--json"], { encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr + init.stdout);
    const run = JSON.parse(init.stdout);
    assert.equal(run.status, "CREATED");
    assert.equal(run.budgets.maxWallClockMs, 45000);
    assert.equal(run.budgets.maxProbeWallClockMs, 12000);
    assert.equal(run.budgets.maxConcurrentProbes, 2);
    assert.equal(run.budgets.maxTokens, 10000);

    const status = spawnSync(process.execPath, [cliBin(), "harness", "status", run.id, "--state-dir", state, "--json"], { encoding: "utf8" });
    assert.equal(status.status, 0, status.stderr);
    const s = JSON.parse(status.stdout);
    assert.equal(s.liveMutation, false);

    const ran = spawnSync(process.execPath, [cliBin(), "harness", "run", run.id, "--mock", "--state-dir", state, "--json"], { encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr + ran.stdout);
    const done = JSON.parse(ran.stdout);
    assert.equal(done.status, "COMPLETED");

    const report = spawnSync(process.execPath, [cliBin(), "harness", "report", run.id, "--state-dir", state, "--json"], { encoding: "utf8" });
    assert.equal(report.status, 0, report.stderr + report.stdout);
    const r = JSON.parse(report.stdout);
    assert.match(r.noApplyWarning, /does not apply/i);

    const show = spawnSync(process.execPath, [cliBin(), "harness", "show", run.id, "--state-dir", state, "--json"], { encoding: "utf8" });
    assert.equal(show.status, 0, show.stderr);
    const shown = JSON.parse(show.stdout);
    assert.equal(shown.liveMutation, false);
    assert.ok(shown.report);

    const cancelInit = spawnSync(process.execPath, [cliBin(), "harness", "init", "--task-suite", suite, "--base", base, "--state-dir", state, "--json"], { encoding: "utf8" });
    const run2 = JSON.parse(cancelInit.stdout);
    const cancel = spawnSync(process.execPath, [cliBin(), "harness", "cancel", run2.id, "--state-dir", state, "--json"], { encoding: "utf8" });
    assert.equal(cancel.status, 0, cancel.stderr + cancel.stdout);
    assert.equal(JSON.parse(cancel.stdout).status, "CANCELLED");

    const blockedInit = spawnSync(process.execPath, [cliBin(), "harness", "init", "--task-suite", suite, "--base", base, "--state-dir", state, "--json"], { encoding: "utf8" });
    assert.equal(blockedInit.status, 0, blockedInit.stderr + blockedInit.stdout);
    const blockedId = JSON.parse(blockedInit.stdout).id;
    const blockedRun = spawnSync(process.execPath, [cliBin(), "harness", "run", blockedId, "--state-dir", state, "--json"], { encoding: "utf8" });
    assert.equal(blockedRun.status, 1, blockedRun.stderr + blockedRun.stdout);
    assert.equal(JSON.parse(blockedRun.stdout).status, "BLOCKED");
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
test("retrospective command uses complete pinned gate evidence and rejects diagnostics", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-retro-test-"));
  try {
    const rows = JSON.parse(fs.readFileSync(path.join(here, "registry.json"), "utf8"));
    const digest = fs.readFileSync(path.join(here, "registry.sha256"), "utf8").trim();
    const commit = "a".repeat(40);
    const report = { schema: 1, commit, registrySha256: digest, diagnostic: null, passed: false,
      results: rows.map(r => ({ id: r.id, critical: true, classification: r.status === "future" ? "BLOCKED" :
        r.id === "D01" ? "SURVIVED" : "KILLED", ...(r.status === "future" ? { future: true } : {}) })) };
    const run = { runId: "run-1", taskId: "task", taskVersion: "1", taskTitle: "fixture", taskObjective: "test",
      verdict: "PASSED_WITH_EVIDENCE", verdictReasons: [], evidenceReferences: [], providerMetadata: { repositoryRevision: commit, dirtyWorktree: false },
      secondaryMetrics: {}, qualityChecks: {}, collaborationMetrics: {}, recoveryMetrics: {}, unexpectedlyExpensive: false };
    const reportFile = path.join(temp, "report.json"), runsFile = path.join(temp, "runs.json");
    fs.writeFileSync(reportFile, JSON.stringify(report)); fs.writeFileSync(runsFile, JSON.stringify([run]));
    const invoke = () => spawnSync(process.execPath, ["--import", "tsx", "../scripts/mutation/retrospective.mjs", reportFile, runsFile],
      { cwd: path.join(here, "../../cli"), encoding: "utf8", env: { ...process.env, HOME: temp, XDG_CONFIG_HOME: temp, XDG_CACHE_HOME: temp } });
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(result.stdout)[0].triggerReasons.includes("critical_mutation_survived"));
    fs.writeFileSync(runsFile, JSON.stringify([{ ...run, providerMetadata: { repositoryRevision: commit } }]));
    assert.equal(invoke().status, 2);
    fs.writeFileSync(runsFile, JSON.stringify([run]));
    fs.writeFileSync(reportFile, JSON.stringify({ ...report, diagnostic: "D01" }));
    assert.equal(invoke().status, 2);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

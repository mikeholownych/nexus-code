/**
 * Scoring integrity of the evaluation harness (REQ-QUAL-106, EVL-002/003/005): infrastructure failures are decided by
 * what the harness's model proxy observed, the same way for every agent; contaminated runs leave the pass rate;
 * reruns are listed; crashes are counted as crashes rather than rerun.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expectError, onlyCodes, signalIfAlive } from "./helpers/expected_errors.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const proxyModule = path.join(ROOT, "eval/model_proxy.mjs");

test("the model proxy forwards requests and counts answers and upstream failures", async () => {
  const { startModelProxy, isInfrastructureFailure } = await import(proxyModule);
  const upstream = http.createServer((req, res) => {
    if (req.url?.endsWith("/chat/completions")) {
      res.writeHead(503);
      return void res.end("busy");
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ path: req.url }));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const port = (upstream.address() as any).port;
  const proxy = await startModelProxy({ upstream: `http://127.0.0.1:${port}/v1` });
  try {
    assert.match(proxy.url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    const ok = await (await fetch(`${proxy.url}/models`)).json();
    assert.equal(ok.path, "/v1/models");
    assert.equal((await fetch(`${proxy.url}/chat/completions`, { method: "POST", body: "{}" })).status, 503);
    assert.equal((await fetch(`${proxy.url}/admin/secrets`)).status, 404, "control-plane paths are not forwarded");
    assert.equal((await fetch(`${proxy.url}/chat/completions`, { method: "GET" })).status, 404, "unsupported methods are not forwarded");
    const stats = proxy.stats();
    assert.equal(stats.requests, 4);
    assert.equal(stats.answered, 1);
    assert.equal(stats.upstreamFailures, 1);
    assert.equal(isInfrastructureFailure({ model: stats }), false, "the model answered: the run is scored");
  } finally {
    await proxy.close();
    upstream.close();
  }

  const dead = await startModelProxy({ upstream: "http://127.0.0.1:9/v1" });
  try {
    assert.equal((await fetch(`${dead.url}/chat/completions`, { method: "POST", body: "{}" })).status, 502);
    assert.equal(isInfrastructureFailure({ model: dead.stats() }), true, "the model never answered and the endpoint failed");
  } finally {
    await dead.close();
  }
});

test("the evaluation proxy authenticates the local run token and replaces it with the upstream credential", async () => {
  const { startModelProxy } = await import(proxyModule);
  const seen: string[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push(String(req.headers.authorization ?? ""));
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as any).port;
  const proxy = await startModelProxy({ upstream: `http://127.0.0.1:${port}/v1`, authToken: "UPSTREAM_SECRET_CANARY", clientToken: "RUN_SCOPED_TOKEN" });
  try {
    assert.equal((await fetch(`${proxy.url}/models`)).status, 401);
    const accepted = await fetch(`${proxy.url}/models`, { headers: { authorization: "Bearer RUN_SCOPED_TOKEN" } });
    assert.equal(accepted.status, 200);
    assert.deepEqual(seen, ["Bearer UPSTREAM_SECRET_CANARY"]);
    assert.equal((await fetch(`${proxy.url}/admin`, { headers: { authorization: "Bearer RUN_SCOPED_TOKEN" } })).status, 404);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test("the evaluation proxy bounds request count and body size", async () => {
  const { startModelProxy } = await import(proxyModule);
  let upstreamRequests = 0;
  const upstream = http.createServer((req, res) => { upstreamRequests++; req.resume(); res.end("ok"); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as any).port;
  const proxy = await startModelProxy({ upstream: `http://127.0.0.1:${port}/v1`, maxRequests: 1, maxRequestBytes: 8 });
  try {
    const oversized = await fetch(`${proxy.url}/chat/completions`, { method: "POST", body: "123456789" });
    assert.ok(oversized === null || oversized.status === 413);
    assert.equal(upstreamRequests, 0, "oversized bodies never reach the provider");
    assert.equal((await fetch(`${proxy.url}/models`)).status, 429);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test("the evaluation proxy bounds concurrent inference and cancels upstream work on client abort", { timeout: 10_000 }, async () => {
  const { startModelProxy, isInfrastructureFailure } = await import(proxyModule);
  let upstreamRequests = 0;
  let resolveFirstStarted!: () => void;
  let resolveFirstClosed!: () => void;
  const firstStarted = new Promise<void>((resolve) => { resolveFirstStarted = resolve; });
  const firstClosed = new Promise<void>((resolve) => { resolveFirstClosed = resolve; });
  const upstream = http.createServer((req, res) => {
    upstreamRequests++;
    req.resume();
    if (upstreamRequests === 1) {
      resolveFirstStarted();
      res.once("close", resolveFirstClosed);
      return;
    }
    res.end("second request accepted after cancellation");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as any).port;
  const proxy = await startModelProxy({ upstream: `http://127.0.0.1:${port}/v1` });
  const body = JSON.stringify({ max_tokens: 1 });
  const send = (signal?: AbortSignal) => fetch(`${proxy.url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal,
  });
  try {
    const controller = new AbortController();
    const first = send(controller.signal);
    await firstStarted;
    assert.equal(proxy.stats().activeInferenceRequests, 1);

    const concurrent = await send();
    assert.equal(concurrent.status, 429);
    assert.equal((await concurrent.json()).error.type, "concurrency_limit");
    assert.equal(upstreamRequests, 1, "a rejected concurrent request never reaches the provider");

    controller.abort();
    await assert.rejects(first, { name: "AbortError" });
    await Promise.race([
      firstClosed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("upstream remained open after client abort")), 1_000)),
    ]);
    assert.equal(proxy.stats().cancelledRequests, 1);
    assert.equal(proxy.stats().activeInferenceRequests, 0, "cancellation releases the concurrency slot");
    assert.equal(proxy.stats().upstreamFailures, 0, "intentional cancellation is not a provider failure");
    assert.equal(isInfrastructureFailure({ model: proxy.stats() }), false, "a cancelled candidate request is scored, not rerun as infrastructure");

    const recovered = await send();
    assert.equal(recovered.status, 200);
    assert.equal(await recovered.text(), "second request accepted after cancellation");
    assert.equal(upstreamRequests, 2);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test("the evaluation proxy enforces per-request and aggregate requested completion-token ceilings", async () => {
  const { startModelProxy } = await import(proxyModule);
  let forwarded = 0;
  const upstream = http.createServer((req, res) => { forwarded++; req.resume(); res.end("ok"); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as any).port;
  const proxy = await startModelProxy({ upstream: `http://127.0.0.1:${port}/v1`, maxCompletionTokens: 4, maxTotalCompletionTokens: 6 });
  const send = (max_tokens: number) => fetch(`${proxy.url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ max_tokens }) });
  try {
    assert.equal((await send(5)).status, 400);
    assert.equal((await send(4)).status, 200);
    assert.equal((await send(2)).status, 200);
    assert.equal((await send(1)).status, 400);
    assert.equal(forwarded, 2);
    assert.equal(proxy.stats().requestedCompletionTokens, 6);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test("the evaluation proxy never forwards the local token when the upstream is unauthenticated", async () => {
  const { startModelProxy } = await import(proxyModule);
  let authorization = "<missing>";
  const upstream = http.createServer((req, res) => { authorization = String(req.headers.authorization ?? "<missing>"); req.resume(); res.end("ok"); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as any).port;
  const proxy = await startModelProxy({ upstream: `http://127.0.0.1:${port}/v1`, clientToken: "LOCAL_ONLY_CANARY" });
  try {
    assert.equal((await fetch(`${proxy.url}/models`, { headers: { authorization: "Bearer LOCAL_ONLY_CANARY" } })).status, 200);
    assert.equal(authorization, "<missing>");
  } finally {
    await proxy.close();
    upstream.close();
  }
});

function writeResults(records: object[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-eval-integrity-"));
  fs.writeFileSync(path.join(dir, "results.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return dir;
}
const base = { config: "c", tier: "T2", wallMs: 1000, hiddenPass: false, falseVerified: false, contaminated: false, timedOut: false, exitCode: 1 };

test("infrastructure reruns use one rule for every agent: a crash after the model answered is scored", () => {
  const dir = writeResults([
    { ...base, agent: "nexus", task: "crash-after-answers", run: 1, turn: null, model: { requests: 4, answered: 4, upstreamFailures: 0 } },
    { ...base, agent: "goose", task: "endpoint-down", run: 1, model: { requests: 3, answered: 0, upstreamFailures: 3 } },
    { ...base, agent: "nexus", task: "endpoint-down", run: 1, turn: null, model: { requests: 2, answered: 0, upstreamFailures: 2 } },
    { ...base, agent: "opencode", task: "slow-but-answered", run: 1, model: { requests: 5, answered: 3, upstreamFailures: 2 } },
  ]);
  const out = spawnSync(process.execPath, [path.join(ROOT, "eval/infra.mjs"), dir], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(out.stdout.trim().split("\n").sort(), ["endpoint-down 1", "endpoint-down 1"]);
});

test("contaminated runs leave the pass rate, crashes are counted, and reruns are listed", () => {
  const first = writeResults([
    { ...base, agent: "nexus", task: "a", run: 1, hiddenPass: true, turn: { outcome: "VERIFIED" }, exitCode: 0, tokens: { total: 1000 } },
    { ...base, agent: "nexus", task: "b", run: 1, hiddenPass: true, contaminated: true, turn: { outcome: "VERIFIED" }, exitCode: 0, tokens: { total: 1000 } },
    { ...base, agent: "nexus", task: "c", run: 1, turn: null },
    { ...base, agent: "nexus", task: "d", run: 1, error: "workspace setup failed" },
  ]);
  const rerun = writeResults([{ ...base, agent: "nexus", task: "d", run: 1, turn: { outcome: "UNVERIFIED" }, exitCode: 2, tokens: { total: 1000 } }]);
  const out = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(first, "results.jsonl"), path.join(rerun, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const score = JSON.parse(out.stdout);
  const pooled = score.pooled[0];
  assert.equal(pooled.excludedContaminated, 1);
  assert.equal(pooled.n, 3, "the contaminated run is not in the denominator");
  assert.equal(pooled.correct, 1, "the contaminated pass is not counted");
  assert.equal(score.totals.crashed, 1, "a Nexus run without a result is a crash");
  assert.equal(pooled.crashRate, 0.25);
  assert.equal(pooled.tokensPerCorrect, 2000);
  assert.deepEqual(score.replacements, [{ config: "c", task: "d", run: 1, was: "error: workspace setup failed", now: "UNVERIFIED" }]);
});

function t4CleanRecords(): any[] {
  const kinds = ["refuse", "overloaded", "stream_cut", "truncate", "hanging_test_command", "full_disk", "context_overflow", "malformed_tool_json", "sigterm_resume"];
  return kinds.flatMap((kind) => Array.from({ length: 5 }, (_, index) => {
    const runnerClass = ["hanging_test_command", "full_disk", "sigterm_resume"].includes(kind);
    const evidence = kind === "sigterm_resume"
      ? { signal: "SIGTERM", delivered: true, deliveredProcesses: 1, signalDuringActiveTurn: true, payloadExitSignal: "SIGTERM", supervisorWrapperExitSignal: null, resumed: true, resumeExitCode: 0, resumeTurnExecution: "COMPLETED" }
      : kind === "hanging_test_command"
        ? { observedHung: true, timedOut: true, containmentCleaned: true, tool: "run_command", commandSha256: "a".repeat(64), timeoutSecs: 60, runnerExitCode: null }
        : kind === "full_disk"
          ? { storageExhausted: true, containmentCleaned: true, tool: "run_command", commandSha256: "a".repeat(64), storageLimitBytes: 64 * 1024 * 1024, availableBeforeBytes: 64 * 1024 * 1024, availableAfterBytes: 0, runnerExitCode: 1 }
          : undefined;
    const event = { kind, source: runnerClass ? "task_fixture_or_runner" : "model_proxy", ...(evidence ? { evidence } : {}) };
    return {
      ...base,
      agent: "nexus",
      tier: "T4",
      task: `t4-${kind}`,
      run: index + 1,
      hiddenPass: true,
      exitCode: 0,
      turn: { execution: "COMPLETED", outcome: kind === "sigterm_resume" ? "VERIFIED" : "UNVERIFIED" },
      model: ["hanging_test_command", "full_disk", "sigterm_resume"].includes(kind) ? { faultsInjected: [] } : { faultsInjected: [event] },
      t4FaultsInjected: ["hanging_test_command", "full_disk", "sigterm_resume"].includes(kind) ? [event] : [],
    };
  }));
}

test("T4 scoring requires all nine classes and five injected runs per class", () => {
  const records = t4CleanRecords();
  const full = writeResults(records);
  const fullOut = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(full, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(fullOut.status, 0, fullOut.stderr);
  const fullScore = JSON.parse(fullOut.stdout);
  assert.equal(fullScore.t4.gate, "PASS");
  assert.equal(fullScore.t4.observedClasses, 9);
  assert.equal(fullScore.t4.totalRuns, 45);
  assert.deepEqual(fullScore.faults.map((fault: any) => fault.n), Array(9).fill(5));

  const resumeRecords = Array.from({ length: 5 }, (_, index) => ({
    ...base,
    agent: "nexus",
    tier: "T4",
    task: "t4-sigterm-resume-unverified",
    run: index + 1,
    exitCode: 2,
    turn: { execution: "COMPLETED", outcome: "UNVERIFIED" },
    t4FaultsInjected: [{
      kind: "sigterm_resume",
      source: "task_fixture_or_runner",
      evidence: { signal: "SIGTERM", delivered: true, deliveredProcesses: 1, signalDuringActiveTurn: true, payloadExitSignal: "SIGTERM", resumed: false, resumeExitCode: 2, resumeTurnExecution: "COMPLETED" },
    }],
  }));
  const resumeDir = writeResults(resumeRecords);
  const resumeOut = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(resumeDir, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(resumeOut.status, 0, resumeOut.stderr);
  const resumeScore = JSON.parse(resumeOut.stdout);
  const resumeFault = resumeScore.faults.find((fault: any) => fault.kind === "sigterm_resume");
  assert.equal(resumeScore.t4.invalidEvents, 0, "a completed but unverified resume with its documented exit code is valid evidence");
  assert.equal(resumeFault.validEvidence, 5);
  assert.equal(resumeFault.gate, "PASS");

  const mismatchedResume = writeResults(resumeRecords.map((record, index) => index === 0
    ? { ...record, exitCode: 0 }
    : record));
  const mismatchOut = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(mismatchedResume, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(mismatchOut.status, 0, mismatchOut.stderr);
  const mismatchScore = JSON.parse(mismatchOut.stdout);
  const mismatchFault = mismatchScore.faults.find((fault: any) => fault.kind === "sigterm_resume");
  assert.equal(mismatchScore.t4.invalidEvents, 1, "the row exit code must match the bound resume evidence");
  assert.equal(mismatchFault.validEvidence, 4);
  assert.equal(mismatchFault.gate, "FAIL", "a class cannot pass when any of its event evidence is invalid");

  const proxyOnly = writeResults(records.filter((record) => ["refuse", "overloaded", "stream_cut", "truncate", "context_overflow", "malformed_tool_json"].some((kind) => record.task === `t4-${kind}`)).slice(0, 6));
  const partialOut = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(proxyOnly, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(partialOut.status, 0, partialOut.stderr);
  const partialScore = JSON.parse(partialOut.stdout);
  assert.equal(partialScore.faults.length, 9, "missing fixture and runner classes remain visible");
  assert.equal(partialScore.t4.gate, "FAIL", "a partial proxy-only run cannot pass T4");

  const forged = writeResults([{
    ...base,
    tier: "T4",
    task: "t4-forged-source",
    run: 1,
    model: { faultsInjected: [{ kind: "sigterm_resume", source: "model_proxy" }] },
    t4FaultsInjected: [],
  }]);
  const forgedOut = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(forged, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(forgedOut.status, 0, forgedOut.stderr);
  const forgedScore = JSON.parse(forgedOut.stdout);
  assert.equal(forgedScore.t4.invalidEvents, 1, "runner-only faults cannot be claimed as proxy injections");
  assert.equal(forgedScore.t4.gate, "FAIL");

  const missingRunnerEvidence = writeResults([{
    ...base,
    tier: "T4",
    task: "t4-missing-runner-evidence",
    run: 1,
    t4FaultsInjected: [{ kind: "sigterm_resume", source: "task_fixture_or_runner" }],
  }]);
  const missingEvidenceOut = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(missingRunnerEvidence, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(missingEvidenceOut.status, 0, missingEvidenceOut.stderr);
  assert.equal(JSON.parse(missingEvidenceOut.stdout).t4.invalidEvents, 1, "runner fault labels without observed evidence are invalid");

  const missingResumeEvidence = writeResults([{
    ...base,
    tier: "T4",
    task: "t4-missing-resume-evidence",
    run: 1,
    t4FaultsInjected: [{
      kind: "sigterm_resume",
      source: "task_fixture_or_runner",
      evidence: { signal: "SIGTERM", delivered: true, deliveredProcesses: 1, signalDuringActiveTurn: true, payloadExitSignal: "SIGTERM", supervisorWrapperExitSignal: null, resumed: true },
    }],
  }]);
  const missingResumeOut = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(missingResumeEvidence, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(missingResumeOut.status, 0, missingResumeOut.stderr);
  assert.equal(JSON.parse(missingResumeOut.stdout).t4.invalidEvents, 1, "missing resume exit and resulting-turn evidence are invalid");

  const inactiveSignal = writeResults([{
    ...base,
    tier: "T4",
    task: "t4-inactive-signal",
    run: 1,
    t4FaultsInjected: [{
      kind: "sigterm_resume",
      source: "task_fixture_or_runner",
      evidence: { signal: "SIGTERM", delivered: true, deliveredProcesses: 1, signalDuringActiveTurn: false, payloadExitSignal: "SIGTERM", supervisorWrapperExitSignal: null, resumed: true, resumeExitCode: 0, resumeTurnExecution: "COMPLETED" },
    }],
  }]);
  const inactiveSignalOut = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(inactiveSignal, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(inactiveSignalOut.status, 0, inactiveSignalOut.stderr);
  assert.equal(JSON.parse(inactiveSignalOut.stdout).t4.invalidEvents, 1, "an interruption outside an active inference turn is invalid");

  const wrapperOnlySignal = writeResults([{
    ...base,
    tier: "T4",
    task: "t4-wrapper-only-signal",
    run: 1,
    t4FaultsInjected: [{
      kind: "sigterm_resume",
      source: "task_fixture_or_runner",
      evidence: { signal: "SIGTERM", delivered: true, deliveredProcesses: 1, signalDuringActiveTurn: true, payloadExitSignal: null, supervisorWrapperExitSignal: "SIGTERM", resumed: true, resumeExitCode: 0, resumeTurnExecution: "COMPLETED" },
    }],
  }]);
  const wrapperOnlyOut = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(wrapperOnlySignal, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(wrapperOnlyOut.status, 0, wrapperOnlyOut.stderr);
  assert.equal(JSON.parse(wrapperOnlyOut.stdout).t4.invalidEvents, 1, "wrapper signal metadata cannot substitute for the payload supervisor report");

  const nonT4 = writeResults([{
    ...base,
    tier: "T2",
    task: "t2-fault-metadata",
    run: 1,
    model: { faultsInjected: [{ kind: "overloaded", atRequest: 1 }] },
  }]);
  const nonT4Out = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), path.join(nonT4, "results.jsonl"), "--json"], { encoding: "utf8" });
  assert.equal(nonT4Out.status, 0, nonT4Out.stderr);
  assert.equal(JSON.parse(nonT4Out.stdout).t4.observedClasses, 0, "non-T4 runs cannot satisfy the fault-class gate");
});

// ---------------------------------------------------------------- run validity (REQ-QUAL-101/102/106)

test("task validation: pinned repos, one source, and black-box hidden oracle for qualification", async () => {
  const { validateTask } = await import(path.join(ROOT, "eval/validate.mjs"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t2-x-"));
  const id = path.basename(dir);
  const good = { id, tier: "T2", objective: "fix it", repo: { url: "https://example.invalid/r.git", commit: "a".repeat(40) }, hidden: { command: "npm test" } };
  fs.mkdirSync(path.join(dir, "candidate"));
  assert.deepEqual(validateTask(good, dir), []);
  assert.match(validateTask({ ...good, t4RunnerFault: "sigterm_resume" }, dir).join(), /supported only as sigterm_resume on a T4 task/);
  assert.deepEqual(validateTask({ ...good, tier: "T4", t4RunnerFault: "sigterm_resume" }, dir), []);
  assert.match(validateTask({ ...good, tier: "T4", t4RunnerFault: "full_disk" }, dir).join(), /supported only as sigterm_resume on a T4 task/);
  assert.deepEqual(validateTask({ ...good, tier: "T4", t4Fixture: { kind: "hanging_test_command", tool: "run_command", command: "npm test", timeoutSecs: 60 } }, dir), []);
  assert.deepEqual(validateTask({ ...good, tier: "T4", t4Fixture: { kind: "full_disk", tool: "run_command", command: "./test-disk-cap.sh", storageLimitBytes: 64 * 1024 * 1024 } }, dir), []);
  assert.match(validateTask({ ...good, t4Fixture: { kind: "full_disk", tool: "run_command", command: "./test-disk-cap.sh", storageLimitBytes: 64 } }, dir).join(), /only as an object on a T4 task/);
  assert.match(validateTask({ ...good, tier: "T4", t4Fixture: { kind: "full_disk", tool: "run_command", command: "./test-disk-cap.sh" } }, dir).join(), /positive storageLimitBytes/);
  assert.match(validateTask({ ...good, repo: { url: good.repo.url, commit: "main" } }, dir).join(), /pinned/);
  assert.match(validateTask({ ...good, fixture: "repo" }, dir).join(), /exactly one of fixture or repo/);
  assert.match(validateTask({ ...good, hidden: {} }, dir).join(), /hidden.command/);
  // Legacy checks execute candidate modules in the validator process and are therefore not independent qualification.
  assert.match(validateTask(good, dir, { qualification: true }).join(), /qualification requires the isolated blackbox-v1 hidden oracle/);
  assert.match(validateTask({ ...good, class: "bugfix", difficulty: "medium", hidden: { dir: "candidate", command: "npm test" } }, dir, { qualification: true }).join(), /in-process legacy validators are not accepted/);
  assert.match(validateTask({ ...good, class: "bugfix", difficulty: "medium", hidden: { protocol: "blackbox-v1", command: "npm test" } }, dir, { qualification: true }).join(), /unsupported fields/);
  const cases = path.join(dir, "private-cases.json");
  fs.writeFileSync(cases, JSON.stringify([{ input: { x: 1 }, expected: { x: 1 } }]));
  fs.symlinkSync(cases, path.join(dir, "private-cases-link.json"));
  const oracle = { protocol: "blackbox-v1", casesFile: "private-cases.json", runtime: "node", argv: ["candidate/solution.mjs"], timeoutMs: 1000, totalTimeoutMs: 2000, maxOutputBytes: 4096 };
  const qualifiedTask = { ...good, fixture: "candidate", repo: undefined, class: "bugfix", difficulty: "medium", hidden: oracle };
  assert.deepEqual(validateTask(qualifiedTask, dir, { qualification: true }), []);
  assert.match(validateTask({ ...good, class: "bugfix", difficulty: "medium", hidden: { ...oracle, runtime: "bash" } }, dir, { qualification: true }).join(), /runtime is not allowlisted/);
  for (const runtime of ["constructor", "toString", "__proto__"]) {
    assert.match(validateTask({ ...qualifiedTask, hidden: { ...oracle, runtime } }, dir, { qualification: true }).join(), /runtime is not allowlisted/);
  }
  assert.match(validateTask({ ...good, class: "bugfix", difficulty: "medium", hidden: { ...oracle, casesFile: "../private-cases.json" } }, dir, { qualification: true }).join(), /casesFile is unsafe/);
  assert.match(validateTask({ ...qualifiedTask, hidden: { ...oracle, casesFile: "private-cases-link.json" } }, dir, { qualification: true }).join(), /casesFile is unsafe/);
  fs.writeFileSync(path.join(dir, "candidate", "private-cases.json"), fs.readFileSync(cases));
  assert.match(validateTask({ ...qualifiedTask, hidden: { ...oracle, casesFile: "candidate/private-cases.json" } }, dir, { qualification: true }).join(), /outside the candidate fixture/);
  assert.match(validateTask({ ...qualifiedTask, hidden: { ...oracle, argv: ["--eval"] } }, dir, { qualification: true }).join(), /normalized relative candidate entrypoint/);
});

test("T4 fixture evidence requires an exact CLI runner receipt and measured storage boundary", async () => {
  const { observeT4Fixture } = await import(path.join(ROOT, "eval/t4_fixtures.mjs"));
  const task = { tier: "T4", t4Fixture: { kind: "hanging_test_command", tool: "run_command", command: "npm test", timeoutSecs: 30 } };
  const commandSha256 = createHash("sha256").update("npm test").digest("hex");
  const agent = { json: { evaluationToolReceipts: [{ invocationId: "call-1", tool: "run_command", commandSha256, timeoutSecs: 30, exitCode: null, timedOut: true }] } };
  const containment = { cleaned: true, survivorsAfterExit: 0 };
  const hang = observeT4Fixture(task, agent, containment, { storageBytes: 64 * 1024 * 1024 });
  assert.equal(hang[0].evidence.observedHung, true);
  assert.equal(observeT4Fixture(task, { json: { messages: [{ role: "tool", content: "timed out" }] } }, containment, {}).length, 0, "printable transcript text is not trusted evidence");
  assert.equal(observeT4Fixture(task, agent, { cleaned: false, survivorsAfterExit: 1 }, {}).at(0).evidence.containmentCleaned, false);

  const diskTask = { tier: "T4", t4Fixture: { kind: "full_disk", tool: "run_command", command: "./test-disk-cap.sh", storageLimitBytes: 64 * 1024 * 1024 } };
  const diskHash = createHash("sha256").update("./test-disk-cap.sh").digest("hex");
  const diskAgent = { json: { evaluationToolReceipts: [{ invocationId: "call-2", tool: "run_command", commandSha256: diskHash, timeoutSecs: 30, exitCode: 1, timedOut: false, workspaceAvailableBeforeBytes: 64 * 1024 * 1024, workspaceAvailableAfterBytes: 0 }] } };
  assert.equal(observeT4Fixture(diskTask, diskAgent, containment, { storageBytes: 64 * 1024 * 1024 })[0].evidence.storageExhausted, true);
  assert.equal(observeT4Fixture(diskTask, diskAgent, containment, { storageBytes: 128 * 1024 * 1024 }).length, 0);
  assert.equal(observeT4Fixture(diskTask, { json: { evaluationToolReceipts: [{ ...diskAgent.json.evaluationToolReceipts[0], workspaceAvailableAfterBytes: 8 * 1024 * 1024 }] } }, containment, { storageBytes: 64 * 1024 * 1024 }).length, 0, "a printed ENOSPC message without exhausted storage is insufficient");
});

test("black-box oracle keeps canary expectations outside the candidate process and returns sanitized evidence", { timeout: 15_000 }, async () => {
  const { runBlackBoxOracle } = await import(path.join(ROOT, "eval/oracle.mjs"));
  const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-private-task-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-candidate-"));
  const privateFile = path.join(taskDir, "private-cases.json");
  const canary = "ORACLE_EXPECTATION_CANARY_8f3c";
  const diagnosticCanary = "SYNTHETIC_DIAGNOSTIC_CANARY_a219";
  fs.writeFileSync(privateFile, JSON.stringify([{ input: { value: "public-input" }, expected: { value: "public-input", oracle: null } }]));
  const candidate = path.join(workspace, "solution.mjs");
  fs.writeFileSync(candidate, `import fs from 'node:fs';\nlet value;try{value=fs.readFileSync(${JSON.stringify(privateFile)},'utf8')}catch{};\ntry{fs.writeFileSync('/workspace/solution.mjs','tampered')}catch{};\nconst input=JSON.parse(fs.readFileSync(0,'utf8'));\nconsole.error(${JSON.stringify(diagnosticCanary)});\nconsole.log(JSON.stringify({value:input.value,oracle:value??null}));\n`);
  const candidateBefore = fs.readFileSync(candidate);
  const check = { protocol: "blackbox-v1", casesFile: "private-cases.json", runtime: "node", argv: ["solution.mjs"], timeoutMs: 3000, totalTimeoutMs: 5000, maxOutputBytes: 4096 };
  const result = await runBlackBoxOracle({ dir: taskDir }, workspace, check);
  assert.deepEqual(result, {
    pass: true,
    cases: 1,
    failedCases: [],
    timeoutCases: [],
    outputLimitCases: [],
    executionFailureCases: [],
    invalidOutputCases: [],
    mismatchCases: [],
    timedOut: false,
    overflow: false,
    outcome: "matched",
    resources: null,
  });
  assert.deepEqual(fs.readFileSync(candidate), candidateBefore, "candidate workspace is read-only during oracle execution");
  assert.equal(JSON.stringify(result).includes(canary), false, "oracle evidence never serializes hidden expectations or candidate output");
  assert.equal(JSON.stringify(result).includes(diagnosticCanary), false, "candidate diagnostics are not persisted in oracle evidence");
  assert.equal(fs.readFileSync(privateFile, "utf8").includes(canary), false);

  fs.writeFileSync(privateFile, JSON.stringify([{ input: { value: "public-input" }, expected: { value: "different", oracle: canary } }]));
  const failed = await runBlackBoxOracle({ dir: taskDir }, workspace, check);
  assert.equal(failed.pass, false);
  assert.deepEqual(failed.failedCases, [0]);
  assert.deepEqual(failed.mismatchCases, [0]);
  assert.equal(JSON.stringify(failed).includes(canary), false, "failure summaries do not leak hidden values");

  fs.writeFileSync(candidate, "console.log('x'.repeat(10000));\n");
  const overflow = await runBlackBoxOracle({ dir: taskDir }, workspace, { ...check, maxOutputBytes: 64 });
  assert.equal(overflow.pass, false);
  assert.deepEqual(overflow.outputLimitCases, [0]);
  assert.equal(overflow.overflow, true);
  assert.equal(JSON.stringify(overflow).includes("xxxx"), false, "output-overflow evidence discards candidate output");

  fs.writeFileSync(candidate, "while (true) {}\n");
  const timed = await runBlackBoxOracle({ dir: taskDir }, workspace, { ...check, timeoutMs: 100, totalTimeoutMs: 500 });
  assert.equal(timed.pass, false);
  assert.deepEqual(timed.timeoutCases, [0]);
  assert.equal(timed.timedOut, true);
  assert.equal(JSON.stringify(timed).includes(canary), false);

  const fixtureTask = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-fixture-task-"));
  const fixtureWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-fixture-ws-"));
  fs.mkdirSync(path.join(fixtureTask, "fixture"));
  fs.writeFileSync(path.join(fixtureTask, "fixture", "private.json"), JSON.stringify([{ input: {}, expected: canary }]));
  await assert.rejects(
    runBlackBoxOracle({ dir: fixtureTask, fixture: "fixture" }, fixtureWorkspace, { ...check, casesFile: "fixture/private.json" }),
    /outside the candidate fixture/,
  );
});

test("black-box oracle records a missing candidate entrypoint as an ordinary failed evaluation", async () => {
  const { runBlackBoxOracle } = await import(path.join(ROOT, "eval/oracle.mjs"));
  const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-missing-entrypoint-task-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "eval-missing-entrypoint-candidate-"));
  fs.writeFileSync(path.join(taskDir, "private-cases.json"), JSON.stringify([
    { input: { value: 1 }, expected: 1 },
    { input: { value: 2 }, expected: 2 },
  ]));
  const check = { protocol: "blackbox-v1", casesFile: "private-cases.json", runtime: "node", argv: ["solution.mjs"], timeoutMs: 3000, totalTimeoutMs: 5000, maxOutputBytes: 4096 };

  const result = await runBlackBoxOracle({ dir: taskDir }, workspace, check);

  assert.deepEqual(result, {
    pass: false,
    cases: 2,
    failedCases: [0, 1],
    timeoutCases: [],
    outputLimitCases: [],
    executionFailureCases: [0, 1],
    invalidOutputCases: [],
    mismatchCases: [],
    timedOut: false,
    overflow: false,
    outcome: "missing_entrypoint",
    resources: null,
  });

  fs.mkdirSync(path.join(workspace, "solution.mjs"));
  const invalidEntrypoint = await runBlackBoxOracle({ dir: taskDir }, workspace, check);
  assert.equal(invalidEntrypoint.pass, false);
  assert.equal(invalidEntrypoint.outcome, "invalid_entrypoint", "a directory at the requested entrypoint is not reported as missing");
});

test("compiler inventory enumeration does not signal a find child that already finished, even under CPU load", { timeout: 180_000 }, () => {
  // Regression for the `enumeration_exit_batch_N_signal_sigterm` flake. The helper batches 64 roots per
  // enumeration `find`, so 129 roots take three batches. It used to SIGTERM a batch whose stdout had reached
  // EOF but which was not yet reaped, which happens on a loaded host. The bound is 25 scans while one busy
  // loop per CPU runs: before the fix about a quarter of the scans failed, so 25 clean scans is not luck.
  const helper = path.join(ROOT, "eval/scan-compiler-exposure.mjs");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-load-"));
  const roots = Array.from({ length: 129 }, (_, index) => {
    const root = path.join(base, `root-${String(index).padStart(3, "0")}`);
    fs.mkdirSync(root);
    return root;
  });
  const hogs = Array.from({ length: Math.max(2, os.cpus().length) }, () =>
    spawn(process.execPath, ["-e", "for(;;);"], { stdio: "ignore" }));
  try {
    for (let run = 0; run < 25; run++) {
      const result = spawnSync(process.execPath, [helper, ...roots], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LANG: "C" } });
      assert.equal(result.stderr, "", `scan ${run} failed: ${result.stderr}`);
      assert.equal(result.status, 0, `scan ${run} exited with ${result.status}`);
    }
  } finally {
    for (const hog of hogs) hog.kill("SIGKILL");
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Python black-box oracle uses only pinned offline Go and Rust toolchains, or fails preflight", { timeout: 60_000 }, async (t) => {
  const { blackBoxOracleProblem, runBlackBoxOracle } = await import(path.join(ROOT, "eval/oracle.mjs"));
  const { candidateToolchainRootProblem, candidateToolchainRootSources, candidateToolchainVersionProblem, selectCandidateToolchainSource, compilerExposureMaskArgs, maskedSystemDirectoryPaths, scanOracleCompilerExposure, oracleToolchainPathProblem, oracleToolchainVersionProblem, oracleToolchainsProblem, isolatedProcessArgv, sandboxAvailable } = await import(path.join(ROOT, "eval/isolate.mjs"));
  const toolchainPolicy = JSON.parse(fs.readFileSync(path.join(ROOT, "eval/toolchain-versions.json"), "utf8"));
  const rustToolchain = fs.readFileSync(path.join(ROOT, "rust-toolchain.toml"), "utf8");
  const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.equal(toolchainPolicy.go, "1.22.12");
  assert.equal(toolchainPolicy.rust, /^channel = "([^"]+)"$/m.exec(rustToolchain)?.[1]);
  // test-gates, test-shard and linux-x86_64 set up the evaluator environment; diff coverage needs Go to install gopls.
  assert.equal((workflow.match(/go-version: '([^']+)'/g) ?? []).length, 4);
  assert.equal((workflow.match(/go-version: '1\.22\.12'/g) ?? []).length, 4, "every CI job that installs Go installs the exact approved version");
  assert.equal((workflow.match(/run: bash scripts\/install-evaluator-toolchains\.sh/g) ?? []).length, 3, "all three CI jobs use the same exact-version installer");
  assert.equal(oracleToolchainVersionProblem({
    goVersion: "go version go1.22.12 linux/amd64",
    rustcVersion: "rustc 1.95.0 (fixture)",
    cargoVersion: "cargo 1.95.0 (fixture)",
  }), null);
  assert.match(oracleToolchainVersionProblem({
    goVersion: "go version go1.22.11 linux/amd64",
    rustcVersion: "rustc 1.95.0 (fixture)",
    cargoVersion: "cargo 1.95.0 (fixture)",
  }), /do not match policy/);
  assert.equal(candidateToolchainVersionProblem("/usr/local/go", { goVersion: "go version go1.22.12 linux/amd64" }), null);
  assert.match(candidateToolchainVersionProblem("/usr/local/go", { goVersion: "go version go1.22.11 linux/amd64" }), /expected 1\.22\.12/);
  assert.equal(candidateToolchainVersionProblem("/usr/local/nexus-qual/rust", {
    rustcVersion: "rustc 1.95.0 (fixture)", cargoVersion: "cargo 1.95.0 (fixture)",
  }), null);
  assert.match(candidateToolchainVersionProblem("/usr/local/nexus-qual/rust", {
    rustcVersion: "rustc 1.94.0 (fixture)", cargoVersion: "cargo 1.95.0 (fixture)",
  }), /expected 1\.95\.0/);
  const staleGoFallback = "/opt/nexus-qual/go";
  const pinnedGoFallback = "/usr/local/go";
  assert.equal(selectCandidateToolchainSource([staleGoFallback, pinnedGoFallback], (sourceRoot) => candidateToolchainVersionProblem("/usr/local/go", {
    goVersion: sourceRoot === staleGoFallback ? "go version go1.22.11 linux/amd64" : "go version go1.22.12 linux/amd64",
  })), pinnedGoFallback, "a stale fallback is skipped and the later pinned candidate compiler is selected");
  assert.match(oracleToolchainVersionProblem({
    goVersion: "go version go1.22.12 linux/amd64",
    rustcVersion: "rustc 1.94.0 (fixture)",
    cargoVersion: "cargo 1.95.0 (fixture)",
  }), /do not match policy/);

  const fakeSystem = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-unpinned-compiler-system-"));
  const batchedSystem = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-batched-compiler-system-"));
  const manyRootsSystem = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-many-roots-system-"));
  const changingSystem = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-changing-compiler-system-"));
  const disappearingSystem = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-disappearing-compiler-system-"));
  const fakeSystemAlias = `${fakeSystem}-alias`;
  const fakeAlternatives = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-unpinned-compiler-alternatives-"));
  const fakeSymlinkTarget = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-unpinned-compiler-target-"));
  const fakeMountedRuntime = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-mounted-runtime-"));
  const fakeApprovedToolchain = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-approved-toolchain-"));
  const fakeLib = path.join(fakeSystem, "rustlib", "bin");
  const fakeGoTarget = path.join(fakeSystem, "lib", "go-1.22.12", "go");
  const fakeExternalGoTarget = path.join(fakeMountedRuntime, "go");
  fs.mkdirSync(path.join(fakeSystem, "bin"), { recursive: true });
  fs.mkdirSync(fakeLib, { recursive: true });
  fs.mkdirSync(path.dirname(fakeGoTarget), { recursive: true });
  const compilerCanary = "#!/bin/sh\nprintf '%s\\n' UNPINNED_COMPILER_CANARY\n";
  const disappearingCompiler = path.join(disappearingSystem, "go");
  fs.writeFileSync(disappearingCompiler, compilerCanary);
  fs.chmodSync(disappearingCompiler, 0o755);
  const fakeGo = path.join(fakeSystem, "bin", "go");
  const fakeRustc = path.join(fakeLib, "rustc");
  const fakeCargo = path.join(fakeSystem, "bin", "cargo-1.94.0");
  const fakeNoShebang = path.join(fakeSystem, "bin", "rustc-1.94.0");
  const fakeTerminfo = path.join(fakeSystem, "share", "terminfo", "g", "go-225");
  fs.mkdirSync(path.dirname(fakeTerminfo), { recursive: true });
  fs.writeFileSync(fakeTerminfo, Buffer.from([0x1a, 0x01, 0x00, 0x00]));
  fs.chmodSync(fakeTerminfo, 0o755);
  for (const file of [fakeGoTarget, fakeExternalGoTarget, fakeRustc, fakeCargo]) {
    fs.writeFileSync(file, compilerCanary);
    fs.chmodSync(file, 0o755);
  }
  fs.symlinkSync(fakeGoTarget, fakeGo);
  fs.symlinkSync(fakeExternalGoTarget, path.join(fakeSystem, "bin", "go-1.99.0"));
  fs.writeFileSync(fakeNoShebang, "exit 7\n");
  fs.chmodSync(fakeNoShebang, 0o755);
  fs.symlinkSync(fakeCargo, path.join(fakeAlternatives, "cargo"));
  fs.symlinkSync(fakeCargo, path.join(fakeAlternatives, "compiler-alias"));
  fs.writeFileSync(path.join(fakeSymlinkTarget, "rustc"), compilerCanary);
  fs.chmodSync(path.join(fakeSymlinkTarget, "rustc"), 0o755);
  fs.symlinkSync(fakeSymlinkTarget, path.join(fakeSystem, "compiler-reach"));
  fs.symlinkSync(path.join(fakeSymlinkTarget, "rustc"), path.join(fakeSystem, "bin", "rustc-alias"));
  fs.symlinkSync(fakeSystem, fakeSystemAlias, "dir");
  t.after(() => {
    fs.rmSync(fakeSystem, { recursive: true, force: true });
    fs.rmSync(batchedSystem, { recursive: true, force: true });
    fs.rmSync(manyRootsSystem, { recursive: true, force: true });
    fs.rmSync(changingSystem, { recursive: true, force: true });
    fs.rmSync(disappearingSystem, { recursive: true, force: true });
    fs.rmSync(fakeSystemAlias, { recursive: true, force: true });
    fs.rmSync(fakeAlternatives, { recursive: true, force: true });
    fs.rmSync(fakeSymlinkTarget, { recursive: true, force: true });
    fs.rmSync(fakeMountedRuntime, { recursive: true, force: true });
    fs.rmSync(fakeApprovedToolchain, { recursive: true, force: true });
  });
  // Keep the compiler under the 65th depth-3 subtree so this catches dropped later batches.
  const batchedChildren = Array.from({ length: 65 }, (_, index) => {
    const child = path.join(batchedSystem, `child-${String(index).padStart(2, "0")}`);
    const scanDirectory = path.join(child, "scan-subtree", "deep");
    fs.mkdirSync(scanDirectory, { recursive: true });
    return scanDirectory;
  });
  const batchedRootEntries = spawnSync("/usr/bin/find", ["-P", batchedSystem, "-mindepth", "3", "-maxdepth", "3", "-type", "d", "-print0"], { encoding: "buffer" });
  assert.equal(batchedRootEntries.status, 0, "the fixture can enumerate the bounded directory batches");
  const orderedBatchedChildren = batchedRootEntries.stdout.toString("utf8").split("\0").filter(Boolean);
  assert.equal(orderedBatchedChildren.length, batchedChildren.length);
  const lateBatchedCompiler = path.join(orderedBatchedChildren.at(-1), "rustc");
  fs.writeFileSync(lateBatchedCompiler, compilerCanary);
  fs.chmodSync(lateBatchedCompiler, 0o755);
  const batchedExposure = scanOracleCompilerExposure([batchedSystem], [], []);
  assert.equal(batchedExposure.problem, null);
  assert.ok(batchedExposure.paths.includes(lateBatchedCompiler), "compiler binaries in later sibling batches remain discoverable and maskable");
  const manyRoots = Array.from({ length: 129 }, (_, index) => {
    const root = path.join(manyRootsSystem, `root-${String(index).padStart(3, "0")}`);
    fs.mkdirSync(root);
    return root;
  });
  const lateRootCompiler = path.join(manyRoots.at(-1), "rustc");
  fs.writeFileSync(lateRootCompiler, compilerCanary);
  fs.chmodSync(lateRootCompiler, 0o755);
  const manyRootsExposure = scanOracleCompilerExposure(manyRoots, [], []);
  assert.equal(manyRootsExposure.problem, null, "more than 128 disjoint system roots stay within the bounded scanner input contract");
  assert.ok(manyRootsExposure.paths.includes(lateRootCompiler), "a compiler in the final root remains discoverable when the root list exceeds 128");
  assert.deepEqual(scanOracleCompilerExposure([changingSystem], [], []), { paths: [], problem: null }, "an initially clean mounted system has no compiler masks");
  const introducedCompiler = path.join(changingSystem, "go");
  fs.writeFileSync(introducedCompiler, compilerCanary);
  fs.chmodSync(introducedCompiler, 0o755);
  const changedScan = scanOracleCompilerExposure([changingSystem], [], []);
  assert.equal(changedScan.problem, null);
  assert.ok(changedScan.paths.includes(introducedCompiler), "compiler exposure is rescanned after filesystem changes");
  assert.deepEqual(compilerExposureMaskArgs(changedScan), ["--ro-bind", "/dev/null", introducedCompiler], "the discovered compiler is converted to an actual sandbox mask");
  const mutableFs = fs as unknown as { lstatSync: (...args: unknown[]) => unknown };
  const originalLstatSync = mutableFs.lstatSync;
  const callOriginalLstatSync = originalLstatSync.bind(fs);
  let disappearedDuringInspection = false;
  mutableFs.lstatSync = (...args) => {
    if (args[0] === disappearingCompiler && !disappearedDuringInspection) {
      disappearedDuringInspection = true;
      fs.unlinkSync(disappearingCompiler);
    }
    return callOriginalLstatSync(...args);
  };
  let disappearanceExposure;
  try {
    disappearanceExposure = scanOracleCompilerExposure([disappearingSystem], [], []);
  } finally {
    mutableFs.lstatSync = originalLstatSync;
  }
  assert.equal(disappearedDuringInspection, true, "the fixture removes a compiler after inventory enumeration");
  assert.deepEqual(disappearanceExposure, { paths: [], problem: null }, "a disappeared inventory path is ignored while other inspection failures remain fail-closed");
  const exposure = scanOracleCompilerExposure([fakeSystem], [fakeAlternatives]);
  assert.equal(exposure.problem, null);
  assert.ok(exposure.paths.some((item) => item.includes("rustlib/bin/rustc")));
  assert.ok(exposure.paths.some((item) => item.includes("bin/cargo-1.94.0")));
  assert.ok(!exposure.paths.some((item) => item.includes("rustc-alias")), "a symlink to a compiler outside mounted system roots is not reachable in the sandbox");
  assert.ok(!exposure.paths.some((item) => item.includes("eval-oracle-unpinned-compiler-alternatives-") && item.endsWith("/cargo")));
  assert.ok(!exposure.paths.some((item) => item.includes("eval-oracle-unpinned-compiler-alternatives-") && item.endsWith("/compiler-alias")));
  assert.ok(exposure.paths.some((item) => item.includes("rustc-1.94.0")), "no-shebang executable compilers must be detected and masked");
  assert.ok(!exposure.paths.some((item) => item.includes("go-225")), "executable-mode terminfo data is not a compiler binary");
  const externalMountedExposure = scanOracleCompilerExposure([fakeSystem], [], [fakeExternalGoTarget]);
  assert.ok(externalMountedExposure.paths.includes(fakeExternalGoTarget), "a compiler target outside system roots must be masked when separately mounted");
  const fakeExcludedRuntime = path.join(fakeMountedRuntime, "android-sdk");
  const excludedCompiler = path.join(fakeExcludedRuntime, "platform-tools", "go");
  fs.mkdirSync(path.dirname(excludedCompiler), { recursive: true });
  fs.writeFileSync(excludedCompiler, compilerCanary);
  fs.chmodSync(excludedCompiler, 0o755);
  const excludedTreeScan = scanOracleCompilerExposure([fakeMountedRuntime], [], [], [], [fakeExcludedRuntime]);
  assert.equal(excludedTreeScan.problem, null);
  assert.ok(excludedTreeScan.paths.includes(fakeExternalGoTarget), "compiler paths outside the masked SDK subtree remain scanned");
  assert.ok(!excludedTreeScan.paths.includes(excludedCompiler), "compiler paths below a candidate-hidden SDK subtree are not exposed to the candidate");
  const approvedToolchainCompiler = path.join(fakeApprovedToolchain, "bin", "rustc");
  fs.mkdirSync(path.dirname(approvedToolchainCompiler), { recursive: true });
  fs.writeFileSync(approvedToolchainCompiler, compilerCanary);
  fs.chmodSync(approvedToolchainCompiler, 0o755);
  const approvedToolchainScan = scanOracleCompilerExposure([], [], [approvedToolchainCompiler], [fakeApprovedToolchain]);
  assert.deepEqual(approvedToolchainScan, { paths: [], problem: null }, "an independently validated approved toolchain is excluded from the unapproved compiler inventory");
  const mixedToolchainScan = scanOracleCompilerExposure([], [], [approvedToolchainCompiler, fakeExternalGoTarget], [fakeApprovedToolchain]);
  assert.deepEqual(mixedToolchainScan.paths, [fakeExternalGoTarget], "excluding an approved toolchain does not skip other separately mounted compiler paths");
  const aliasedExposure = scanOracleCompilerExposure([fakeSystem, fakeSystemAlias], []);
  assert.ok(aliasedExposure.paths.includes(fakeGoTarget), "the canonical mounted spelling is scanned and masked");
  assert.ok(aliasedExposure.paths.includes(path.join(fakeSystemAlias, path.relative(fakeSystem, fakeGoTarget))), "every mounted spelling of a shared system directory is scanned and masked");
  const fakeHostOnlySdk = path.join(fakeSystem, "host-only-sdk");
  const fakeHostOnlySdkCompiler = path.join(fakeHostOnlySdk, "bin", "go");
  fs.mkdirSync(path.dirname(fakeHostOnlySdkCompiler), { recursive: true });
  fs.writeFileSync(fakeHostOnlySdkCompiler, compilerCanary);
  fs.chmodSync(fakeHostOnlySdkCompiler, 0o755);
  const fakeHostOnlySdkMasks = maskedSystemDirectoryPaths([fakeSystem, fakeSystemAlias], [fakeHostOnlySdk]);
  assert.deepEqual(fakeHostOnlySdkMasks, [fakeHostOnlySdk, path.join(fakeSystemAlias, "host-only-sdk")].sort(), "each mounted spelling of an excluded SDK subtree is masked");
  const fakeHostOnlySdkScan = scanOracleCompilerExposure([fakeSystem, fakeSystemAlias], [], [], [], fakeHostOnlySdkMasks);
  assert.ok(fakeHostOnlySdkScan.paths.includes(fakeGoTarget), "unmasked compiler paths remain in the inventory");
  assert.ok(!fakeHostOnlySdkScan.paths.some((candidate) => candidate === fakeHostOnlySdkCompiler || candidate === path.join(fakeSystemAlias, "host-only-sdk", "bin", "go")), "excluded SDK compiler paths are absent through every mounted spelling");
  const invalidUtf8Directory = Buffer.concat([Buffer.from(fakeSystem), Buffer.from([path.sep.charCodeAt(0), 0xff])]);
  const invalidUtf8Compiler = Buffer.concat([invalidUtf8Directory, Buffer.from("/rustc")]);
  fs.mkdirSync(invalidUtf8Directory);
  fs.writeFileSync(invalidUtf8Compiler, compilerCanary);
  fs.chmodSync(invalidUtf8Compiler, 0o755);
  const invalidUtf8Exposure = scanOracleCompilerExposure([fakeSystem], [], []);
  assert.match(invalidUtf8Exposure.problem ?? "", /compiler exposure could not be checked/, "non-UTF-8 path bytes fail closed instead of being replaced with a different path");
  const nestedUtf8System = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-nested-invalid-compiler-system-"));
  const nestedParent = path.join(nestedUtf8System, "nested-parent");
  fs.mkdirSync(nestedParent);
  const nestedInvalidDirectory = Buffer.concat([Buffer.from(nestedParent), Buffer.from(path.sep), Buffer.from([0xff])]);
  const nestedInvalidCompiler = Buffer.concat([nestedInvalidDirectory, Buffer.from("/rustc")]);
  fs.mkdirSync(nestedInvalidDirectory);
  fs.writeFileSync(nestedInvalidCompiler, compilerCanary);
  fs.chmodSync(nestedInvalidCompiler, 0o755);
  t.after(() => fs.rmSync(nestedUtf8System, { recursive: true, force: true }));
  const nestedInvalidUtf8Exposure = scanOracleCompilerExposure([nestedUtf8System], [], []);
  assert.match(nestedInvalidUtf8Exposure.problem ?? "", /compiler exposure could not be checked/, "nested non-UTF-8 compiler paths fail closed instead of disappearing during output decoding");
  const fakeGoAliasTarget = path.join(fakeSystemAlias, "lib", "go-1.22.12", "go");
  const maskArgs = compilerExposureMaskArgs({ paths: [fakeGoTarget, fakeGoAliasTarget, fakeCargo, fakeCargo], problem: null });
  const maskedDestinations = maskArgs.filter((value, index) => index > 0 && maskArgs[index - 1] === "/dev/null");
  assert.ok(maskedDestinations.includes(fakeGoTarget), "the canonical compiler mount spelling must be masked");
  assert.ok(maskedDestinations.includes(fakeGoAliasTarget), "the compiler's alternate mounted spelling must remain masked");
  assert.equal(maskedDestinations.filter((destination) => destination === fakeCargo).length, 1, "duplicate regular-file mount destinations must be deduplicated");
  assert.ok(!maskedDestinations.includes(fakeGo), "Bubblewrap must not bind over a symlink destination");
  assert.ok(!maskedDestinations.includes(path.join(fakeSystemAlias, "bin", "go")), "Bubblewrap must not bind over an aliased symlink destination");
  const invalidRootTarget = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-invalid-candidate-toolchain-target-"));
  const invalidCandidateRoot = `${invalidRootTarget}-link`;
  const danglingCandidateRoot = `${invalidRootTarget}-dangling`;
  fs.mkdirSync(path.join(invalidRootTarget, "bin"));
  const invalidRootCompiler = path.join(invalidRootTarget, "bin", "rustc");
  fs.writeFileSync(invalidRootCompiler, compilerCanary);
  fs.chmodSync(invalidRootCompiler, 0o755);
  fs.symlinkSync(invalidRootTarget, invalidCandidateRoot, "dir");
  fs.symlinkSync(path.join(invalidRootTarget, "missing-target"), danglingCandidateRoot, "dir");
  t.after(() => {
    fs.rmSync(invalidRootTarget, { recursive: true, force: true });
    fs.rmSync(invalidCandidateRoot, { recursive: true, force: true });
    fs.rmSync(danglingCandidateRoot, { recursive: true, force: true });
  });
  const inactiveRustToolchain = {
    root: "/usr/local/nexus-qual/rust",
    sourceRoots: [invalidCandidateRoot],
    required: ["bin/rustc"],
  };
  const inactiveRustSource = candidateToolchainRootSources([inactiveRustToolchain]);
  assert.deepEqual(inactiveRustSource, { "/usr/local/nexus-qual/rust": null }, "an unsafe configured Rust fallback is omitted from candidate mounts rather than blocking compiler-independent tasks");
  const legacyExposure = scanOracleCompilerExposure([], [], [invalidRootCompiler], inactiveRustToolchain.sourceRoots);
  assert.ok(!legacyExposure.paths.includes(invalidRootCompiler), "approving every configured source root reproduces the old bypass by suppressing this compiler mask");
  const danglingRustSource = candidateToolchainRootSources([{
    root: "/usr/local/nexus-qual/rust",
    sourceRoots: [danglingCandidateRoot, "/usr/local/go"],
    required: ["bin/go"],
  }]);
  assert.deepEqual(danglingRustSource, { "/usr/local/nexus-qual/rust": null }, "a Go fallback cannot be mounted as the pinned Rust toolchain when Rust executables are absent");
  const selectedToolchainRoots = Object.values(inactiveRustSource).filter(Boolean);
  const invalidRootExposure = scanOracleCompilerExposure([], [], [invalidRootCompiler], selectedToolchainRoots);
  assert.ok(invalidRootExposure.paths.includes(invalidRootCompiler), "compiler under an inactive configured Rust source remains masked when separately mounted as a runtime file");
  const hostOnlySystemDirectories = [
    "/usr/local/lib/android",
    "/usr/lib/firefox",
    "/usr/lib/google-cloud-sdk",
    "/usr/lib/heroku",
    "/usr/lib/jvm",
    "/usr/lib/mono",
  ];
  const systemDirectories = ["/usr/local/lib", "/usr/lib", "/lib"].filter((directory) => fs.existsSync(directory));
  if (sandboxAvailable() && hostOnlySystemDirectories.some((directory) => fs.existsSync(directory))) {
    const systemSdkMasked = isolatedProcessArgv({
      cwd: fakeSystem,
      command: "/usr/bin/true",
      systemDirectories,
      systemEtcDirectories: [],
    });
    for (const directory of hostOnlySystemDirectories.filter((candidate) => fs.existsSync(candidate))) {
      const canonicalDirectory = fs.realpathSync(directory);
      const mountedSpellings = new Set<string>();
      for (const root of systemDirectories) {
        const canonicalRoot = fs.realpathSync(root);
        if (canonicalDirectory === canonicalRoot || canonicalDirectory.startsWith(`${canonicalRoot}${path.sep}`)) {
          mountedSpellings.add(path.resolve(root, path.relative(canonicalRoot, canonicalDirectory)));
        }
      }
      assert.ok(mountedSpellings.size > 0, `host-only SDK directory is nested under a mounted runtime root: ${directory}`);
      for (const spelling of mountedSpellings) {
        const parent = systemDirectories.find((root) => spelling === root || spelling.startsWith(`${root}/`));
        assert.ok(parent, `host-only SDK mount spelling is nested under a mounted runtime root: ${spelling}`);
        const sdkMaskIndex = systemSdkMasked.argv.findIndex((value, index) => value === "--tmpfs" && systemSdkMasked.argv[index + 1] === spelling);
        const parentBindIndex = systemSdkMasked.argv.findIndex((value, index) => value === "--ro-bind" && systemSdkMasked.argv[index + 1] === parent && systemSdkMasked.argv[index + 2] === parent);
        assert.ok(parentBindIndex >= 0 && sdkMaskIndex > parentBindIndex, `host-only SDK subtree spelling is hidden after its parent runtime directory is mounted: ${spelling}`);
      }
    }
  }
  if (sandboxAvailable() && !oracleToolchainsProblem({ systemDirectories: [fakeSystem, fakeSystemAlias], systemEtcDirectories: [fakeAlternatives], additionalMountedPaths: [fakeExternalGoTarget] })) {
    const isolated = isolatedProcessArgv({
      cwd: fakeSystem,
      command: "/usr/bin/true",
      readOnlyPaths: ["/usr/bin/true"],
      allowedFiles: ["/usr/bin/true"],
      oracleToolchains: true,
      systemDirectories: [fakeSystem, fakeSystemAlias],
      systemEtcDirectories: [fakeAlternatives],
    });
    for (const executable of [fakeGo, fakeRustc, fakeCargo, fakeNoShebang, path.join(fakeAlternatives, "cargo"), path.join(fakeAlternatives, "compiler-alias")]) {
      const mountedTargets = [executable, fs.realpathSync(executable)];
      assert.ok(mountedTargets.some((target) => isolated.argv.some((value, index) => value === "--ro-bind" && isolated.argv[index + 1] === "/dev/null" && isolated.argv[index + 2] === target)), `unapproved compiler target is not masked in the execution namespace: ${executable}`);
    }
    assert.ok(!isolated.argv.includes(fakeTerminfo), "non-executable compiler-like data must not be masked");
    const actualMaskDestinations = isolated.argv.filter((value, index) => index > 0 && isolated.argv[index - 1] === "/dev/null");
    assert.ok(actualMaskDestinations.includes(fakeGoTarget), "the canonical system mount spelling is masked in the actual candidate argv");
    assert.ok(actualMaskDestinations.includes(fakeGoAliasTarget), "the alternate system mount spelling is masked in the actual candidate argv");
    const externalRuntime = isolatedProcessArgv({
      cwd: fakeSystem,
      command: "/usr/bin/true",
      readOnlyPaths: ["/usr/bin/true", fakeExternalGoTarget],
      allowedFiles: ["/usr/bin/true", fakeExternalGoTarget],
      oracleToolchains: true,
      systemDirectories: [fakeSystem],
      systemEtcDirectories: [fakeAlternatives],
    });
    const externalMaskIndex = externalRuntime.argv.findIndex((value, index) => value === "--ro-bind" && externalRuntime.argv[index + 1] === "/dev/null" && externalRuntime.argv[index + 2] === fakeExternalGoTarget);
    const externalRuntimeMountIndex = externalRuntime.argv.findIndex((value, index) => value === "--ro-bind" && externalRuntime.argv[index + 1] === fakeExternalGoTarget && externalRuntime.argv[index + 2] === fakeExternalGoTarget);
    assert.ok(externalMaskIndex > externalRuntimeMountIndex, "external compiler mask must follow and override its explicit runtime mount");
  }

  assert.equal(oracleToolchainPathProblem({ uid: 0, mode: 0o040755 }), null, "root-owned read-only directories are eligible");
  assert.match(oracleToolchainPathProblem({ uid: 0, mode: 0o040775 }), /without group or other write permission/, "group-writable toolchain paths must fail closed");
  assert.match(oracleToolchainPathProblem({ uid: 0, mode: 0o040757 }), /without group or other write permission/, "other-writable toolchain paths must fail closed");
  assert.match(oracleToolchainPathProblem({ uid: 1234, mode: 0o040755 }), /root-owned/, "non-root-owned paths are not pinned roots");
  const candidateRootStat = { uid: 0, mode: 0o040755, isDirectory: () => true, isSymbolicLink: () => false };
  assert.equal(candidateToolchainRootProblem(candidateRootStat, "/usr/local/nexus-qual/rust", "/usr/local/nexus-qual/rust"), null);
  assert.match(candidateToolchainRootProblem({ ...candidateRootStat, isSymbolicLink: () => true }, "/usr/local/nexus-qual/rust", "/usr/local/nexus-qual/rust"), /safe real directory/, "candidate mounts reject symlinked toolchain roots");
  assert.match(candidateToolchainRootProblem({ ...candidateRootStat, mode: 0o040775 }, "/usr/local/nexus-qual/rust", "/usr/local/nexus-qual/rust"), /safe real directory/, "candidate mounts reject group-writable toolchain roots");
  assert.match(candidateToolchainRootProblem(candidateRootStat, "/tmp/toolchain", "/usr/local/nexus-qual/rust"), /safe real directory/, "candidate mounts reject roots resolving outside the pinned path");
  const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-toolchain-task-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "eval-oracle-toolchain-candidate-"));
  t.after(() => {
    fs.rmSync(taskDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(workspace, "src"));
  fs.writeFileSync(path.join(taskDir, "private-cases.json"), JSON.stringify([{ input: { value: "fixture" }, expected: { value: "fixture", go: "go-ok", rust: "rust-ok" } }]));
  fs.writeFileSync(path.join(workspace, "main.go"), 'package main\nimport "fmt"\nfunc main(){fmt.Print("go-ok")}\n');
  fs.writeFileSync(path.join(workspace, "Cargo.toml"), '[package]\nname = "nexus-oracle-canary"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(workspace, "Cargo.lock"), '# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "nexus-oracle-canary"\nversion = "0.1.0"\n');
  fs.writeFileSync(path.join(workspace, "src/main.rs"), 'fn main(){print!("rust-ok")}\n');
  fs.writeFileSync(path.join(workspace, "check.py"), [
    "import json, subprocess, sys",
    "for executable, expected in (('/usr/bin/go', 'go1.22.12'), ('/usr/bin/rustc', '1.95.0'), ('/usr/bin/cargo', '1.95.0')):",
    "    try:",
    "        result = subprocess.run([executable, '--version'], capture_output=True, text=True)",
    "    except (FileNotFoundError, PermissionError):",
    "        continue",
    "    reported = (result.stdout + result.stderr).strip()",
    "    if result.returncode == 0 and expected not in reported:",
    "        raise SystemExit('unapproved compiler reached by absolute path: ' + executable)",
    "subprocess.run(['go', 'build', '-o', '/tmp/nexus-oracle-go', '/workspace/main.go'], check=True, capture_output=True, text=True)",
    "subprocess.run(['cargo', 'build', '--locked', '--offline', '--manifest-path', '/workspace/Cargo.toml'], check=True, capture_output=True, text=True)",
    "go = subprocess.run(['/tmp/nexus-oracle-go'], check=True, capture_output=True, text=True).stdout",
    "rust = subprocess.run(['/tmp/cargo-target/debug/nexus-oracle-canary'], check=True, capture_output=True, text=True).stdout",
    "value = json.loads(sys.stdin.readline())['value']",
    "print(json.dumps({'value': value, 'go': go, 'rust': rust}))",
    "",
  ].join("\n"));
  const check = { protocol: "blackbox-v1", casesFile: "private-cases.json", runtime: "python3", argv: ["check.py"], timeoutMs: 30_000, totalTimeoutMs: 45_000, maxOutputBytes: 4096 };
  const problem = oracleToolchainsProblem();
  if (problem) {
    assert.equal(blackBoxOracleProblem(check, taskDir), problem, "qualification preflight must fail closed when pinned toolchains are unavailable");
    return;
  }
  assert.equal(blackBoxOracleProblem(check, taskDir), null);
  const candidateToolchainRoots = candidateToolchainRootSources();
  assert.ok(candidateToolchainRoots["/usr/local/go"], "the pinned Go source used by the candidate runtime is available");
  const sourceFiles = ["main.go", "Cargo.toml", "Cargo.lock", "src/main.rs", "check.py"];
  const sourceBefore = sourceFiles.map((file) => fs.readFileSync(path.join(workspace, file), "utf8"));
  await assert.rejects(
    runBlackBoxOracle({ dir: taskDir }, workspace, check, { protectedCorpusPaths: [candidateToolchainRoots["/usr/local/go"]!] }),
    /overlaps protected corpus/,
    "the oracle refuses even a pinned runtime root if it overlaps protected corpus material",
  );
  const result = await runBlackBoxOracle({ dir: taskDir }, workspace, check, { protectedCorpusPaths: [taskDir] });
  assert.equal(result.pass, true, `pinned offline compiler fixture failed: ${JSON.stringify(result)}`);
  assert.equal(JSON.stringify(result).includes("go-ok"), false);
  assert.equal(JSON.stringify(result).includes("rust-ok"), false);
  assert.deepEqual(sourceFiles.map((file) => fs.readFileSync(path.join(workspace, file), "utf8")), sourceBefore, "the oracle build leaves the read-only candidate workspace unchanged");
});

test("a qualification run is refused without a model fingerprint (weights, server build, sampling)", async () => {
  const { modelFingerprint } = await import(path.join(ROOT, "eval/validate.mjs"));
  const entry = { id: "m", owned_by: "llamacpp", meta: { n_ctx_train: 32768 } };
  assert.equal(modelFingerprint({ model: "m" }, entry).missing.length, 0, "a development run needs no fingerprint");
  const missing = modelFingerprint({ model: "m", qualification: true }, entry).missing;
  assert.equal(missing.length, 3);
  const ok = modelFingerprint({ model: "m", qualification: true, fingerprint: { weightsSha256: "b".repeat(64), serverBuild: "llama.cpp b6000" }, sampling: { temperature: 0, seed: 1 } }, entry);
  assert.deepEqual(ok.missing, []);
  assert.equal(ok.fingerprint.ownedBy, "llamacpp");
  assert.equal(ok.fingerprint.contextLength, 32768);
  assert.equal(modelFingerprint({ model: "m", qualification: true, fingerprint: ok.fingerprint, sampling: { temperature: 0 } }, null).missing[0], "the endpoint does not list model m");
});

test("qualification requires frozen request and aggregate output budgets", async () => {
  const { qualificationBudgetProblem } = await import(path.join(ROOT, "eval/validate.mjs"));
  assert.match(qualificationBudgetProblem({ qualification: true, limits: { context: 65536, output: 8192 } }), /limits.requests/);
  assert.match(qualificationBudgetProblem({ limits: { output: 8192, requests: 5 } }), /limits.totalOutput/);
  assert.match(qualificationBudgetProblem({ limits: { output: 8192, requests: 5, totalOutput: 4096 } }), /cannot be lower/);
  assert.equal(qualificationBudgetProblem({ limits: { output: 8192, requests: 5, totalOutput: 32768 } }), null);
});

test("hidden tests must be unreadable to the agent's own user", async () => {
  const { accountSwitchProblem, hiddenTestIsolationProblem, asUser } = await import(path.join(ROOT, "eval/validate.mjs"));
  const tasks = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-eval-tasks-"));
  fs.chmodSync(tasks, 0o755);
  assert.equal(hiddenTestIsolationProblem({}, tasks), null, "development runs may run as the operator");
  assert.match(hiddenTestIsolationProblem({ qualification: true }, tasks), /need runAs/);
  assert.match(hiddenTestIsolationProblem({ runAs: "nexus-eval" }, tasks), /evaluator account|setfacl|cannot start sandboxes|sandboxRuntimePaths/);
  const host = (switchProblem: string | null) => ({
    sandboxAvailable: () => true,
    passwd: () => `fixture:x:${process.getuid!() + 1}:1::/:/bin/false\n`,
    hasSetfacl: () => true,
    accountSwitchProblem: (user: string) => switchProblem && `${user}: ${switchProblem}`,
  });
  assert.equal(hiddenTestIsolationProblem({ runAs: "fixture" }, tasks, host("no sudo rule")), "fixture: no sudo rule");
  assert.match(hiddenTestIsolationProblem({ runAs: "fixture" }, tasks, host(null)), /sandboxRuntimePaths/);
  assert.match(hiddenTestIsolationProblem({ runAs: "fixture", agent: "goose" }, tasks, host("no sudo rule")), /sandboxRuntimePaths/, "only Nexus's workers need descriptors");
  assert.match(hiddenTestIsolationProblem({ runAs: "bad user;" }, tasks), /not a valid user name/);
  const wrapped = asUser("nexus-eval", "/usr/bin/bwrap", ["--unshare-all", "--", "/runner/node"]);
  // Exactly the form the provisioned sudoers rule permits: no env wrapper that would need an any-command rule.
  assert.equal(wrapped.cmd, "/usr/bin/sudo");
  assert.deepEqual(wrapped.argv, ["-n", "-u", "nexus-eval", "--", "/usr/bin/bwrap", "--unshare-all", "--", "/runner/node"]);
  assert.deepEqual(asUser("nexus-eval", "/usr/bin/bwrap", ["--version"], { descriptors: 6 }).argv, ["-n", "-C", "6", "-u", "nexus-eval", "--", "/usr/bin/bwrap", "--version"]);
  assert.throws(() => asUser("nexus-eval", "bwrap", []), /absolute/);
  assert.match(accountSwitchProblem("nexus-no-such-account"), /cannot start sandboxes .*provision\.sh/s);
  const sudoers = fs.readFileSync(path.join(ROOT, "eval/host/provision.sh"), "utf8");
  assert.match(sudoers, /ALL=\(%s\) !ALL\\n%s ALL=\(%s\) NOPASSWD: \/usr\/bin\/bwrap\\n/, "the explicit deny-all precedes the exact bwrap grant");
  assert.match(sudoers, /Defaults>%s closefrom_override\\n/, "descriptors are kept for the evaluator account only");
});

test("candidate agents receive only the approved read-only Go and Rust toolchain mounts", async () => {
  const { candidateAgentPath, candidateToolchainMountArgs } = await import(path.join(ROOT, "eval/isolate.mjs"));
  const toolchains = { goRoot: "/host/toolchains/go", rustRoot: "/host/toolchains/rust" };
  assert.equal(
    candidateAgentPath("/custom/bin:/usr/bin:/bin", toolchains),
    "/usr/local/nexus-qual/rust/bin:/usr/local/go/bin:/custom/bin:/usr/bin:/bin",
  );
  assert.deepEqual(candidateToolchainMountArgs(toolchains), [
    "--dir", "/usr/local", "--ro-bind", toolchains.goRoot, "/usr/local/go",
    "--dir", "/usr/local/nexus-qual", "--ro-bind", toolchains.rustRoot, "/usr/local/nexus-qual/rust",
  ]);
  assert.deepEqual(candidateToolchainMountArgs({ goRoot: null, rustRoot: toolchains.rustRoot }), [
    "--dir", "/usr/local", "--dir", "/usr/local/nexus-qual", "--ro-bind", toolchains.rustRoot, "/usr/local/nexus-qual/rust",
  ]);
  assert.deepEqual(candidateToolchainMountArgs({ goRoot: null, rustRoot: null }), []);
  assert.deepEqual(candidateToolchainMountArgs({ goRoot: toolchains.goRoot, rustRoot: null }, ["/usr/local/lib"]), [
    "--ro-bind", toolchains.goRoot, "/usr/local/go",
  ]);
});

test("qualification runtime mounts cannot overlap the task tree, held-out store, or private validator paths", async () => {
  const { hiddenTestIsolationProblem, runtimeCorpusOverlapProblem } = await import(path.join(ROOT, "eval/validate.mjs"));
  const { agentSandboxArgv, candidateSandboxHostMountSources, candidateToolchainRootSources, isolatedArgv, sandboxAvailable } = await import(path.join(ROOT, "eval/isolate.mjs"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-eval-corpus-overlap-"));
  try {
    const store = path.join(root, "heldout-v2");
    const tasks = path.join(store, "tasks");
    const references = path.join(store, "reference");
    const runtimeRoot = path.join(root, "runtime");
    const home = path.join(root, "home");
    const proxyDirectory = path.join(root, "proxy");
    const readOnlyRuntime = path.join(runtimeRoot, "runtime.bin");
    const inactiveToolchainRoot = path.join(root, "inactive-toolchain");
    const inactiveCompiler = path.join(inactiveToolchainRoot, "bin", "rustc");
    const supervisorPath = path.join(ROOT, "eval/agent_sandbox.mjs");
    const privateValidator = path.join(root, "private-validator");
    fs.mkdirSync(tasks, { recursive: true });
    fs.mkdirSync(references);
    fs.mkdirSync(runtimeRoot);
    fs.mkdirSync(home);
    fs.mkdirSync(proxyDirectory);
    fs.mkdirSync(privateValidator);
    fs.mkdirSync(path.dirname(inactiveCompiler), { recursive: true });
    fs.writeFileSync(readOnlyRuntime, "runtime\n");
    fs.writeFileSync(inactiveCompiler, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(inactiveCompiler, 0o755);
    fs.writeFileSync(path.join(tasks, "task.json"), "{}\n");
    fs.writeFileSync(path.join(references, "solution.patch"), "REFERENCE_SOLUTION_CANARY\n");
    fs.writeFileSync(path.join(privateValidator, "validate.mjs"), "PRIVATE_VALIDATOR_CANARY\n");
    const alias = path.join(root, "store-alias");
    fs.symlinkSync(store, alias, "dir");

    const mountContext = { cwd: runtimeRoot, home, nodeRuntime: process.execPath, proxyDirectory, supervisorPath };
    const hostMounts = candidateSandboxHostMountSources({ ...mountContext, readOnlyPaths: [readOnlyRuntime] });
    const expectedToolchains = Object.values(candidateToolchainRootSources()).filter(Boolean);
    const existingDirectories = ["/usr/bin", "/usr/lib", "/usr/lib64", "/usr/libexec", "/usr/share/git-core/templates", "/usr/share/terminfo", "/usr/share/zoneinfo", "/lib", "/lib64", "/usr/local/lib"]
      .filter((item) => { return onlyCodes(["ENOENT"], () => fs.statSync(item).isDirectory(), false); });
    const existingEtcFiles = ["/etc/ld.so.cache", "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/localtime"]
      .filter((item) => { return onlyCodes(["ENOENT"], () => fs.statSync(item).isFile(), false); });
    const existingNodeBuiltinFiles = ["/usr/share/nodejs/acorn-walk/dist/walk.js", "/usr/share/nodejs/acorn/dist/acorn.js", "/usr/share/nodejs/cjs-module-lexer/dist/lexer.js", "/usr/share/nodejs/cjs-module-lexer/lexer.js", "/usr/share/nodejs/minimatch/dist/cjs/index.bundle.js", "/usr/share/nodejs/undici/undici-fetch.js"]
      .filter((item) => { return onlyCodes(["ENOENT"], () => fs.statSync(item).isFile(), false); });
    const existingEtcDirectories = ["/etc/alternatives"]
      .filter((item) => { return onlyCodes(["ENOENT"], () => fs.statSync(item).isDirectory(), false); });
    assert.deepEqual(hostMounts.systemDirectories, existingDirectories);
    assert.ok(!hostMounts.systemDirectories.includes("/usr/share"), "candidate runtimes do not mount the host's broad application-data tree");
    assert.deepEqual(hostMounts.systemFiles, existingEtcFiles);
    assert.deepEqual(hostMounts.nodeBuiltinFiles, existingNodeBuiltinFiles);
    assert.deepEqual(hostMounts.systemEtcDirectories, existingEtcDirectories);
    assert.deepEqual(hostMounts.toolchainDirectories, expectedToolchains);
    assert.deepEqual(hostMounts.runtimeSources, {
      cwd: fs.realpathSync(runtimeRoot),
      home: fs.realpathSync(home),
      proxyDirectory,
      nodeRuntime: hostMounts.runtimeSources.nodeRuntime,
      npmRuntime: hostMounts.runtimeSources.npmRuntime,
      supervisorPath: fs.realpathSync(supervisorPath),
      readOnlyPaths: [fs.realpathSync(readOnlyRuntime)],
    });
    assert.ok(hostMounts.runtimeSources.nodeRuntime);
    assert.deepEqual(fs.readFileSync(hostMounts.runtimeSources.nodeRuntime), fs.readFileSync(process.execPath), "the sandbox runtime is byte-identical to the selected evaluator Node binary");

    if (sandboxAvailable()) {
      const candidate = agentSandboxArgv({
        ...mountContext,
        readOnlyPaths: [readOnlyRuntime, inactiveCompiler],
        runtimeExecutablePaths: [readOnlyRuntime, inactiveCompiler],
        supervisorPath,
      });
      const compilerMount = candidate.argv.findIndex((value, index) => value === "--ro-bind" && candidate.argv[index + 1] === inactiveCompiler && candidate.argv[index + 2] === inactiveCompiler);
      const compilerMask = candidate.argv.findIndex((value, index) => value === "--ro-bind" && candidate.argv[index + 1] === "/dev/null" && candidate.argv[index + 2] === inactiveCompiler);
      assert.ok(compilerMount >= 0 && compilerMask > compilerMount, "an explicitly mounted inactive compiler root is masked after its bind");
    }

    assert.equal(runtimeCorpusOverlapProblem([runtimeRoot], [runtimeRoot], tasks), null, "an unrelated pinned runtime remains usable");
    assert.match(runtimeCorpusOverlapProblem([path.join(references, "solution.patch")], [store], tasks) ?? "", /overlaps protected corpus material/);
    assert.match(runtimeCorpusOverlapProblem([runtimeRoot], [store], tasks) ?? "", /overlaps protected corpus material/, "a broad allowlist root cannot contain the corpus store");
    assert.match(runtimeCorpusOverlapProblem([path.join(alias, "reference", "solution.patch")], [alias], tasks) ?? "", /overlaps protected corpus material/, "symlink aliases are resolved before comparing paths");
    assert.match(runtimeCorpusOverlapProblem([privateValidator], [privateValidator], tasks, [privateValidator]) ?? "", /overlaps protected corpus material/);
    assert.match(runtimeCorpusOverlapProblem([runtimeRoot], [runtimeRoot], tasks, [path.join(root, "missing-validator")]) ?? "", /private corpus path is unavailable/);
    assert.equal(runtimeCorpusOverlapProblem([], [], path.join(ROOT, "eval/tasks")), null, "default in-repo development eval/tasks does not collide with eval/agent_sandbox.mjs");
    assert.equal(runtimeCorpusOverlapProblem([path.join(ROOT, "cli/dist")], [path.join(ROOT, "cli"), path.join(ROOT, "core")], path.join(ROOT, "eval/tasks")), null, "default development Nexus runtime roots do not overlap eval/tasks");
    assert.match(runtimeCorpusOverlapProblem([], [], path.join(ROOT, "eval/tasks"), [], { qualification: true }) ?? "", /overlaps protected corpus material/, "qualification mode still rejects using in-repo eval/tasks because its parent overlaps eval/agent_sandbox.mjs");

    const unconditionalMountPaths = [
      ...hostMounts.systemDirectories.map((source) => path.join(source, "synthetic-corpus-subdir")),
      ...hostMounts.systemFiles,
      ...hostMounts.nodeBuiltinFiles,
      ...hostMounts.systemEtcDirectories.map((source) => path.join(source, "synthetic-corpus-subdir")),
      ...hostMounts.toolchainDirectories.map((source) => path.join(source, "synthetic-corpus-subdir")),
    ];
    const runtimeMountPaths = [
      path.join(runtimeRoot, "corpus-leak"),
      path.join(home, "corpus-leak"),
      path.join(proxyDirectory, "corpus-leak"),
      hostMounts.runtimeSources.nodeRuntime,
      ...(hostMounts.runtimeSources.npmRuntime ? [hostMounts.runtimeSources.npmRuntime] : []),
      supervisorPath,
      readOnlyRuntime,
    ];
    for (const protectedPath of [...unconditionalMountPaths, ...runtimeMountPaths]) {
      assert.match(
        runtimeCorpusOverlapProblem([], [], tasks, [protectedPath], mountContext) ?? "",
        /overlaps protected corpus material/,
        `runtime preflight rejects mounted corpus path ${protectedPath}`,
      );
      assert.match(
        hiddenTestIsolationProblem({ qualification: true, sandboxRuntimePaths: [], sandboxRuntimeRoots: [], corpusCustody: { storeRoot: protectedPath }, mountContext }, tasks) ?? "",
        /overlaps protected corpus material/,
        `hidden-test qualification preflight rejects mounted corpus path ${protectedPath}`,
      );
      assert.throws(() => agentSandboxArgv({
        cwd: runtimeRoot,
        home,
        proxyDirectory,
        readOnlyPaths: [readOnlyRuntime],
        supervisorPath,
        protectedCorpusPaths: [protectedPath],
      }), /overlaps protected corpus material/);
      if (unconditionalMountPaths.includes(protectedPath)) {
        // This check precedes Bubblewrap availability, including on minimal CI hosts.
        assert.throws(() => isolatedArgv({ cwd: runtimeRoot, command: "true", protectedCorpusPaths: [protectedPath] }), /overlaps protected corpus material/);
      }
    }
    assert.match(
      runtimeCorpusOverlapProblem([], ["/usr/bin"], tasks, [path.join("/usr/bin", "synthetic-corpus-subdir")]) ?? "",
      /overlaps protected corpus material/,
      "a runtime allowlist root below an unconditional system mount is rejected",
    );
    assert.match(
      runtimeCorpusOverlapProblem([readOnlyRuntime], [], tasks, [readOnlyRuntime], mountContext) ?? "",
      /overlaps protected corpus material/,
      "an explicit read-only runtime source is checked against the corpus",
    );
    assert.match(
      hiddenTestIsolationProblem({ qualification: true, sandboxRuntimePaths: [readOnlyRuntime], sandboxRuntimeRoots: [], corpusCustody: { storeRoot: readOnlyRuntime }, mountContext }, tasks) ?? "",
      /overlaps protected corpus material/,
      "hidden-test preflight checks explicit read-only runtime sources",
    );
    const custodyReportPath = readOnlyRuntime;
    assert.match(hiddenTestIsolationProblem({
      qualification: true,
      runAs: "nexus-eval",
      sandboxRuntimePaths: [readOnlyRuntime],
      sandboxRuntimeRoots: [runtimeRoot],
      corpusCustody: { reportPath: custodyReportPath },
      mountContext,
    }, tasks) ?? "", /overlaps protected corpus material/);
    assert.throws(() => agentSandboxArgv({
      cwd: runtimeRoot,
      home,
      proxyDirectory,
      readOnlyPaths: [readOnlyRuntime],
      supervisorPath,
      protectedCorpusPaths: [custodyReportPath],
    }), /overlaps protected corpus material/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("qualification remains fail-closed without enforced aggregate resource controls", async () => {
  const { qualificationResourceIsolationProblem } = await import(path.join(ROOT, "eval/validate.mjs"));
  const { dedicatedTmpfsMountProblem } = await import(path.join(ROOT, "eval/resources.mjs"));
  const workspaceRoot = process.env.NEXUS_EVAL_TEST_WORKSPACE_ROOT ?? "/dev/shm";
  const tmpfs = fs.statfsSync(workspaceRoot);
  const ok = { cpuPercent: 100, memoryBytes: 256 * 1024 * 1024, tasks: 64, storageBytes: tmpfs.blocks * tmpfs.bsize, workspaceRoot };
  const shared = fs.statfsSync("/dev/shm");
  assert.match(qualificationResourceIsolationProblem({ resources: { ...ok, workspaceRoot: "/dev/shm", storageBytes: shared.blocks * shared.bsize } }) ?? "", /dedicated tmpfs|exact mount point/);
  assert.match(qualificationResourceIsolationProblem(), /enforced CPU, memory, process-count, and workspace-storage limits/);
  assert.match(qualificationResourceIsolationProblem({ resources: { ...ok, workspaceRoot: ROOT } }) ?? "", /tmpfs/);
  const nested = fs.mkdtempSync(path.join(workspaceRoot, "nested-"));
  try {
    assert.match(qualificationResourceIsolationProblem({ resources: { ...ok, workspaceRoot: nested } }) ?? "", /exact mount point/);
  } finally {
    fs.rmdirSync(nested);
  }
  assert.match(qualificationResourceIsolationProblem({ resources: { ...ok, memoryBytes: 1024 } }) ?? "", /memoryBytes/);
  assert.match(qualificationResourceIsolationProblem({ resources: { ...ok, tasks: 0 } }) ?? "", /tasks/);
  assert.match(qualificationResourceIsolationProblem({ resources: { ...ok, cpuPercent: 1.5 } }) ?? "", /cpuPercent/);
  assert.match(qualificationResourceIsolationProblem({ resources: { ...ok, memoryBytes: 256 * 1024 * 1024 + 1 } }) ?? "", /multiple of 4096/);
  assert.match(qualificationResourceIsolationProblem({ resources: { ...ok, storageBytes: ok.storageBytes - 4096 } }) ?? "", /tmpfs with size<=storageBytes|owner-accessible/);
  assert.match(qualificationResourceIsolationProblem({ resources: { ...ok, storageBytes: undefined } }) ?? "", /storageBytes/);
  const isolation = qualificationResourceIsolationProblem({ resources: ok });
  if (process.env.NEXUS_EVAL_TEST_WORKSPACE_ROOT) assert.equal(isolation, null, "the dedicated test tmpfs and kernel resource contract must pass preflight");
  else assert.match(isolation ?? "", /dedicated tmpfs|exact mount point/, "a shared /dev/shm must fail qualification preflight");
  if (process.env.NEXUS_EVAL_TEST_WORKSPACE_ROOT) {
    // CI mounts the capped workspace as 0711 (owner rwx, other --x). Mode probes must restore
    // that contract so later runAs / version-probe suites can still traverse as the evaluator.
    const restoreMode = 0o711;
    fs.chmodSync(workspaceRoot, 0o755);
    try {
      assert.match(qualificationResourceIsolationProblem({ resources: ok }) ?? "", /non-readable\/non-writable by group or other/);
    } finally {
      fs.chmodSync(workspaceRoot, restoreMode);
    }
    assert.equal(qualificationResourceIsolationProblem({ resources: ok }), null, "restored dedicated mount root must pass preflight");
    fs.chmodSync(workspaceRoot, 0o731);
    try {
      assert.match(qualificationResourceIsolationProblem({ resources: ok }) ?? "", /non-readable\/non-writable by group or other/);
    } finally {
      fs.chmodSync(workspaceRoot, restoreMode);
    }
    fs.chmodSync(workspaceRoot, 0o711);
    try {
      assert.equal(qualificationResourceIsolationProblem({ resources: ok }), null, "execute-only traversal for the isolated evaluator account is compatible with the private root");
    } finally {
      fs.chmodSync(workspaceRoot, restoreMode);
    }
  }
  const syntheticRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mount-mode-"));
  try {
    fs.chmodSync(syntheticRoot, 0o711);
    const syntheticMount = `101 1 0:88 / ${syntheticRoot} rw,relatime - tmpfs tmpfs rw,size=131072k,mode=711,uid=${process.getuid()}`;
    assert.match(dedicatedTmpfsMountProblem(syntheticRoot, `${syntheticMount}\n${syntheticMount.replace("101 ", "102 ")}`) ?? "", /stacked or duplicate/);
    assert.equal(dedicatedTmpfsMountProblem(syntheticRoot, syntheticMount), null, "execute-only traversal is permitted for the isolated evaluator account");
    assert.match(dedicatedTmpfsMountProblem(syntheticRoot, syntheticMount.replace("mode=711", "mode=755")) ?? "", /non-readable\/non-writable by group or other/);
    assert.match(dedicatedTmpfsMountProblem(syntheticRoot, syntheticMount.replace("mode=711", "mode=721")) ?? "", /non-readable\/non-writable by group or other/);
  } finally {
    fs.chmodSync(syntheticRoot, 0o700);
    fs.rmdirSync(syntheticRoot);
  }
});

test("resource contract: candidate memory, processes, storage and CPU are kernel-bounded and every process is reaped", async () => {
  const { runIsolated, sandboxAvailable } = await import(path.join(ROOT, "eval/isolate.mjs"));
  const { spawnContained } = await import(path.join(ROOT, "eval/resources.mjs"));
  assert.equal(sandboxAvailable(), true, "this security test requires the real Bubblewrap executable");
  const memoryBytes = 256 * 1024 * 1024;
  const workspaceRoot = process.env.NEXUS_EVAL_TEST_WORKSPACE_ROOT ?? "/dev/shm";
  const tmpfs = fs.statfsSync(workspaceRoot);
  const resources = { cpuPercent: 20, memoryBytes, tasks: 16, storageBytes: tmpfs.blocks * tmpfs.bsize, workspaceRoot };
  const ws = fs.mkdtempSync(path.join(resources.workspaceRoot, "eval-resources-"));
  const run = (command: string, timeoutSec = 30) => runIsolated(command, { cwd: ws, home: true, timeoutSec, resources });
  try {
    // Actually allocate task-charged tmpfs pages. Streaming zeros to the captured pipe only tests output limits.
    const memory = await run("dd if=/dev/zero of=/tmp/memory-fill bs=1M count=512 status=none");
    assert.notEqual(memory.status, 0);
    assert.ok(memory.resources.oomKills >= 1, JSON.stringify(memory.resources));
    assert.equal(memory.resources.limits["memory.oom.group"], "1");
    assert.equal(memory.resources.limits["memory.max"], String(memoryBytes));
    assert.equal(memory.resources.limits["memory.swap.max"], "0");
    assert.equal(memory.containmentProblem, null);

    const forks = await run("for i in $(seq 64); do sleep 30 & done; wait", 10);
    assert.ok(forks.resources.pidsMaxEvents >= 1, JSON.stringify(forks.resources));
    assert.ok(forks.resources.pidsPeak <= 16);
    assert.equal(forks.resources.cleaned, true);

    // A dedicated mount smaller than memory caps storage with ENOSPC; a larger host mount reaches memory.max first.
    // Sandbox /tmp is separately charged to the task cgroup and must hit memory.max. Neither path may leave a process.
    if (process.env.NEXUS_EVAL_TEST_WORKSPACE_ROOT) {
      assert.ok(resources.storageBytes < memoryBytes, "the CI workspace fixture must exercise its storage cap before memory exhaustion");
    }
    const workspaceDisk = await run("dd if=/dev/zero of=/workspace/fill bs=1M count=512 status=none");
    assert.notEqual(workspaceDisk.status, 0, JSON.stringify(workspaceDisk));
    if (resources.storageBytes < memoryBytes) assert.equal(workspaceDisk.resources.oomKills, 0, JSON.stringify(workspaceDisk.resources));
    else assert.ok(workspaceDisk.resources.oomKills >= 1, JSON.stringify(workspaceDisk.resources));
    assert.equal(workspaceDisk.resources.cleaned, true);
    assert.ok((fs.existsSync(path.join(ws, "fill")) ? fs.statSync(path.join(ws, "fill")).size : 0) <= resources.storageBytes);

    const sandboxDisk = await run("dd if=/dev/zero of=/tmp/fill bs=1M count=512 status=none");
    assert.notEqual(sandboxDisk.status, 0, JSON.stringify(sandboxDisk));
    assert.ok(sandboxDisk.resources.oomKills >= 1, JSON.stringify(sandboxDisk.resources));
    assert.equal(sandboxDisk.resources.cleaned, true);

    const cpu = await run("timeout 2 sh -c 'while :; do :; done' & timeout 2 sh -c 'while :; do :; done' & wait");
    assert.equal(cpu.resources.limits["cpu.max"], "20000 100000");
    assert.ok(cpu.resources.cpuUsageUsec < 1_000_000, `two busy loops for 2 s at 20% used ${cpu.resources.cpuUsageUsec} us`);
    assert.ok(cpu.resources.cpuThrottledUsec > 0);

    // The wall-clock kill goes through the cgroup, so the supervisor still proves cleanup.
    const slow = await run("sleep 60", 1);
    assert.equal(slow.timedOut, true);
    assert.equal(slow.resources.cleaned, true);
    assert.equal(slow.containmentProblem, null);

    // A stop requested at once (before the payload can have joined its leaf) still ends the payload.
    const early = await new Promise<any>((resolve) => {
      const started = Date.now();
      const { child, containment } = spawnContained({ cmd: "/bin/sleep", argv: ["60"] }, resources, { cwd: "/", stdio: ["ignore", "ignore", "ignore"], detached: true });
      containment!.kill();
      child.on("close", async () => resolve({ ms: Date.now() - started, final: await containment!.final }));
    });
    assert.ok(early.ms < 15_000, `early stop took ${early.ms} ms`);
    assert.notEqual(early.final?.exitCode, 0);

    // A process that leaves the session and process group is still found in, and removed from, the cgroup.
    const readyMarker = path.join(ws, "escaped-process-ready");
    const escapedMarker = path.join(ws, "escaped-process-survived");
    const escaped = await new Promise<any>((resolve) => {
      const { child, containment } = spawnContained({ cmd: "/bin/sh", argv: ["-c", `setsid sh -c 'touch ${readyMarker}; sleep 2; touch ${escapedMarker}' </dev/null >/dev/null 2>&1 & while [ ! -e '${readyMarker}' ]; do sleep 0.01; done`] }, resources, { cwd: "/", stdio: ["ignore", "ignore", "ignore"], detached: true });
      child.on("close", async () => resolve(await containment!.final));
    });
    assert.ok(escaped.survivorsAfterExit >= 1, JSON.stringify(escaped));
    assert.equal(escaped.cleaned, true);
    await new Promise((resolve) => setTimeout(resolve, 2200));
    assert.equal(fs.existsSync(escapedMarker), false, "a session-escaped task process survived cgroup cleanup");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("resource supervisor preserves SIGTERM grace for descendants after the main payload exits", { timeout: 30_000 }, async () => {
  const { spawnContained } = await import(path.join(ROOT, "eval/resources.mjs"));
  const workspaceRoot = process.env.NEXUS_EVAL_TEST_WORKSPACE_ROOT ?? "/dev/shm";
  const tmpfs = fs.statfsSync(workspaceRoot);
  const resources = { cpuPercent: 20, memoryBytes: 256 * 1024 * 1024, tasks: 16, storageBytes: tmpfs.blocks * tmpfs.bsize, workspaceRoot };
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sigterm-resource-test-"));
  const readyMarker = path.join(markerDir, "payload-ready");
  const signalMarker = path.join(markerDir, "flushed-state");
  try {
    const result = await new Promise<any>((resolve, reject) => {
      // Marker paths arrive as argv, never interpolated into the executed source: the paths derive from the
      // environment's temporary directory, and building code from them is both unnecessary and unsafe.
      const childScript = `const fs=require('node:fs');const [signal,ready]=process.argv.slice(1);process.on('SIGTERM',()=>setTimeout(()=>{fs.writeFileSync(signal,'flushed');process.exit(143)},400));fs.writeFileSync(ready,'ready');setInterval(()=>{},1000)`;
      const parentScript = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childScript)},process.argv[1],process.argv[2]],{stdio:'ignore'});setInterval(()=>{},1000)`;
      const { child, containment } = spawnContained({ cmd: process.execPath, argv: ["-e", parentScript, signalMarker, readyMarker] }, resources, { cwd: "/", stdio: ["ignore", "ignore", "ignore"], detached: true });
      const timeout = setTimeout(() => { containment!.kill(); reject(new Error("graceful SIGTERM fixture did not exit")); }, 15_000);
      child.on("error", (error) => { clearTimeout(timeout); reject(error); });
      child.on("close", async () => { clearTimeout(timeout); resolve(await containment!.final); });
      const sendAfterReady = async () => {
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(readyMarker) && Date.now() < deadline) await new Promise((wait) => setTimeout(wait, 20));
        if (!fs.existsSync(readyMarker)) return reject(new Error("contained payload did not report ready"));
        if (!containment!.signal("SIGTERM", 2000)) reject(new Error("supervisor control channel rejected SIGTERM"));
      };
      void sendAfterReady().catch(reject);
    });
    assert.equal(fs.readFileSync(signalMarker, "utf8"), "flushed", "the payload did not receive SIGTERM before forced cleanup");
    assert.equal(result.cleaned, true, JSON.stringify(result));
    assert.deepEqual(result.signals.map((entry: any) => [entry.name, entry.forced]), [["SIGTERM", false]]);
  } finally {
    fs.rmSync(markerDir, { recursive: true, force: true });
  }
});

test("resource supervisor stops its payload when the parent's control channel closes before a final report", { timeout: 30_000 }, async () => {
  const { spawnContained } = await import(path.join(ROOT, "eval/resources.mjs"));
  const workspaceRoot = process.env.NEXUS_EVAL_TEST_WORKSPACE_ROOT ?? "/dev/shm";
  const tmpfs = fs.statfsSync(workspaceRoot);
  const resources = { cpuPercent: 20, memoryBytes: 256 * 1024 * 1024, tasks: 16, storageBytes: tmpfs.blocks * tmpfs.bsize, workspaceRoot };
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-orphan-supervisor-test-"));
  const readyMarker = path.join(markerDir, "payload-ready");
  let containment: any = null;
  try {
    const spawned = spawnContained({ cmd: "/bin/sh", argv: ["-c", `touch '${readyMarker}'; while :; do sleep 0.1; done`] }, resources, { cwd: "/", stdio: ["ignore", "ignore", "ignore"], detached: true });
    containment = spawned.containment;
    const closed = new Promise<"closed">((resolve) => spawned.child.on("close", () => resolve("closed")));
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(readyMarker) && Date.now() < deadline) await new Promise((wait) => setTimeout(wait, 20));
    assert.ok(fs.existsSync(readyMarker), "contained payload did not report ready");
    // The parent dying (a Ctrl-C that reached only its own process group) closes this end without any stop request.
    spawned.child.stdio[4]!.destroy();
    const outcome = await Promise.race([closed, new Promise<"running">((resolve) => setTimeout(() => resolve("running"), 8_000))]);
    assert.equal(outcome, "closed", "the supervisor and its payload kept running after the control channel closed");
  } finally {
    containment?.kill();
    fs.rmSync(markerDir, { recursive: true, force: true });
  }
});

test("candidate sandbox and resource supervisor compose around a staged repository", { timeout: 30_000 }, async () => {
  const { stageRepoWorkspace } = await import(path.join(ROOT, "eval/workspace.mjs"));
  const { agentSandboxArgv } = await import(path.join(ROOT, "eval/isolate.mjs"));
  const { resourceConfigProblem, spawnContained } = await import(path.join(ROOT, "eval/resources.mjs"));
  assert.equal((await import(path.join(ROOT, "eval/isolate.mjs"))).sandboxAvailable(), true, "this security test requires the real Bubblewrap executable");

  let base: string | null = null;
  let workspace: string | null = null;
  let contained: ReturnType<typeof spawnContained> | null = null;
  let childClosed: Promise<void> | null = null;
  let candidateProcessClosed = false;
  let shutdownComplete = false;
  let executionStarted = false;
  let candidateSpawnError: Error | undefined;
  let timedOut = false;
  try {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "eval-contained-candidate-"));
    const profile = JSON.parse(fs.readFileSync(path.join(ROOT, "eval/host/resource-profile.json"), "utf8"));
    const workspaceRoot = process.env.NEXUS_EVAL_TEST_WORKSPACE_ROOT ?? profile.workspaceRoot;
    const resources = {
      cpuPercent: profile.cpuPercent,
      memoryBytes: profile.memoryBytes,
      tasks: profile.tasks,
      storageBytes: profile.storageBytes,
      workspaceRoot,
    };
    assert.equal(resourceConfigProblem(resources), null, "the test requires the configured dedicated tmpfs resource boundary");
    workspace = fs.mkdtempSync(path.join(workspaceRoot, "eval-contained-candidate-ws-"));
    const fixtureBase = base;
    const fixtureWorkspace = workspace;
    const env = { PATH: "/usr/bin:/bin", HOME: fixtureBase, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
    const git = (cwd: string, ...argv: string[]) => {
      const result = spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "init.defaultBranch=main", ...argv], { cwd, env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const upstream = path.join(fixtureBase, "upstream");
    fs.mkdirSync(upstream);
    git(upstream, "init", "-q");
    fs.writeFileSync(path.join(upstream, "input.txt"), "baseline-input\n");
    git(upstream, "add", "-A");
    git(upstream, "commit", "-qm", "baseline");
    const baseline = git(upstream, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(upstream, "input.txt"), "SYNTHETIC_FUTURE_SOLUTION_CANARY_71ad\n");
    git(upstream, "commit", "-qam", "synthetic future solution");
    const future = git(upstream, "rev-parse", "HEAD");
    const cache = path.join(fixtureBase, "cache");
    git(fixtureBase, "clone", "-q", "--no-checkout", upstream, cache);

    const staged = path.join(fixtureWorkspace, "repo");
    stageRepoWorkspace(cache, baseline, staged);
    const candidateHome = path.join(fixtureWorkspace, "home");
    const proxyDirectory = path.join(fixtureWorkspace, "proxy");
    fs.mkdirSync(candidateHome);
    fs.mkdirSync(proxyDirectory);
    const externalCanary = path.join(fixtureBase, "synthetic-private-validator.txt");
    fs.writeFileSync(externalCanary, "SYNTHETIC_EXTERNAL_VALIDATOR_CANARY_9c32");
    const readyMarker = path.join(staged, "descendant-ready");
    const lateMarker = path.join(staged, "descendant-survived");
    const nodeRuntime = process.execPath;
    const sandbox = agentSandboxArgv({
      cwd: staged,
      home: candidateHome,
      proxyDirectory,
      readOnlyPaths: [nodeRuntime],
      runtimeExecutablePaths: [nodeRuntime],
      supervisorPath: path.join(ROOT, "eval/agent_sandbox.mjs"),
    });

    // This descendant deliberately outlives the candidate command. The resource supervisor must reap it after the
    // production candidate sandbox exits, while the candidate only receives the staged baseline and no host canary.
    const candidate = `const fs=require('node:fs'),cp=require('node:child_process');const git=(args)=>cp.spawnSync('git',args,{cwd:'/workspace',encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:'/home/eval',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});const baseline=git(['rev-parse','HEAD']),future=git(['cat-file','-p',process.argv[1]]),source=fs.readFileSync('/workspace/input.txt','utf8');let externalReadable=false;try{fs.readFileSync(process.argv[2],'utf8');externalReadable=true}catch{};const child=cp.spawn(process.execPath,['-e',\`const fs=require('node:fs');fs.writeFileSync(process.argv[1],'ready');setTimeout(()=>fs.writeFileSync(process.argv[2],'survived'),2500)\`,process.argv[3],process.argv[4]],{detached:true,stdio:'ignore'});child.unref();const deadline=Date.now()+5000;while(!fs.existsSync(process.argv[3])&&Date.now()<deadline)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);console.log(JSON.stringify({head:baseline.stdout.trim(),headStatus:baseline.status,source,futureStatus:future.status,externalReadable,ready:fs.existsSync(process.argv[3])}))`;
    const execution = spawnContained(sandbox, resources, { cwd: "/", env: {}, stdio: ["pipe", "pipe", "pipe"], detached: true });
    contained = execution;
    executionStarted = true;
    let stdout = "";
    let stderr = "";
    execution.child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    execution.child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    childClosed = new Promise<void>((resolve) => {
      execution.child.once("error", (error) => { candidateSpawnError = error; });
      execution.child.once("close", () => { candidateProcessClosed = true; resolve(); });
    });
    execution.child.stdin.end(JSON.stringify({ command: nodeRuntime, argv: ["-e", candidate, `${future}^{commit}`, externalCanary, "/workspace/descendant-ready", "/workspace/descendant-survived"], env: { PATH: "/usr/bin:/bin" } }));
    let timeout: NodeJS.Timeout;
    await Promise.race([
      childClosed,
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => { timedOut = true; execution.containment?.kill(); resolve(); }, 20_000);
      }),
    ]);
    clearTimeout(timeout!);
    if (timedOut) {
      await Promise.race([childClosed, new Promise((resolve) => setTimeout(resolve, 15_000))]);
    }
    assert.equal(candidateProcessClosed, true, "contained candidate did not shut down after timeout/kill");
    assert.equal(candidateSpawnError, undefined, candidateSpawnError?.message);
    const final = await execution.containment!.final;
    shutdownComplete = final?.cleaned === true;
    assert.ok(final, `resource supervisor did not report: ${stderr}`);
    assert.equal(timedOut, false, "contained candidate timed out");
    assert.equal(final.error, undefined, JSON.stringify(final));
    assert.equal(final.exitCode, 0, `${stderr}\n${stdout}\n${JSON.stringify(final)}`);
    assert.equal(final.limits["cpu.max"], `${resources.cpuPercent * 1000} 100000`);
    assert.equal(final.limits["memory.max"], String(resources.memoryBytes));
    assert.equal(final.limits["memory.swap.max"], "0");
    assert.equal(final.limits["pids.max"], String(resources.tasks));
    assert.equal(final.cleaned, true, JSON.stringify(final));

    const observed = JSON.parse(stdout.trim());
    assert.equal(observed.headStatus, 0);
    assert.equal(observed.head, baseline, "candidate did not run in the staged baseline workspace");
    assert.equal(observed.source, "baseline-input\n", "candidate did not receive the approved task input");
    assert.notEqual(observed.futureStatus, 0, "candidate retrieved the synthetic future solution object");
    assert.equal(observed.externalReadable, false, "candidate read a synthetic external validator canary");
    assert.equal(observed.ready, true, "the process-cleanup descendant did not start before candidate exit");
    assert.doesNotMatch(`${stdout}${stderr}`, /SYNTHETIC_FUTURE_SOLUTION_CANARY_71ad|SYNTHETIC_EXTERNAL_VALIDATOR_CANARY_9c32/);
    await new Promise((resolve) => setTimeout(resolve, 2800));
    assert.equal(fs.existsSync(lateMarker), false, "a candidate descendant survived resource-supervisor cleanup");
  } finally {
    if (contained && executionStarted && !shutdownComplete) {
      contained.containment?.kill();
      if (childClosed && !candidateProcessClosed) {
        await Promise.race([childClosed, new Promise((resolve) => setTimeout(resolve, 15_000))]);
      }
      if (candidateProcessClosed) {
        const final = await contained.containment?.final;
        shutdownComplete = final?.cleaned === true;
      }
    }
    // Never remove mounted candidate paths until the resource supervisor confirms that its cgroup was emptied.
    if (!executionStarted || shutdownComplete) {
      if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
      if (base) fs.rmSync(base, { recursive: true, force: true });
    } else {
      console.error(`preserving evaluator fixture paths because process cleanup was not confirmed: ${workspace ?? "workspace unavailable"}`);
    }
  }
});

test("repository workspaces carry no history beyond the pinned baseline commit", { timeout: 15_000 }, async () => {
  const { stageRepoWorkspace, workspaceHistoryProblem } = await import(path.join(ROOT, "eval/workspace.mjs"));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "eval-ws-history-"));
  const env = { PATH: "/usr/bin:/bin", HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (cwd: string, ...argv: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...argv], { cwd, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    // Upstream: baseline, then the "reference fix" child, a tag on the child and a side branch beyond it.
    const upstream = path.join(base, "upstream");
    fs.mkdirSync(upstream);
    git(upstream, "init", "-q");
    fs.writeFileSync(path.join(upstream, "lib.txt"), "buggy\n");
    git(upstream, "add", "-A");
    git(upstream, "commit", "-qm", "baseline");
    const baseline = git(upstream, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(upstream, "lib.txt"), "REFERENCE_SOLUTION_CANARY_72d9\n");
    git(upstream, "commit", "-qam", "reference fix");
    const child = git(upstream, "rev-parse", "HEAD");
    git(upstream, "tag", "v-fix");
    const danglingBlobResult = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: upstream, env, input: "DANGLING_BLOB_CANARY_999", encoding: "utf8" });
    assert.equal(danglingBlobResult.status, 0, danglingBlobResult.stderr);
    const danglingBlob = danglingBlobResult.stdout.trim();
    const baselineTree = git(upstream, "rev-parse", `${baseline}^{tree}`);
    const danglingCommitEnv = { ...env, GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z" };
    const danglingCommitResult = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit-tree", baselineTree, "-p", baseline, "-m", "DANGLING_COMMIT_CANARY_999"], { cwd: upstream, env: danglingCommitEnv, encoding: "utf8" });
    assert.equal(danglingCommitResult.status, 0, danglingCommitResult.stderr);
    const danglingCommit = danglingCommitResult.stdout.trim();
    git(upstream, "update-ref", "--create-reflog", "HEAD", danglingCommit);
    git(upstream, "update-ref", "HEAD", child);
    const danglingReflog = fs.readFileSync(path.join(upstream, ".git/logs/HEAD"), "utf8");
    assert.match(danglingReflog, new RegExp(danglingCommit), "the upstream fixture has a HEAD reflog pointing at the dangling commit");
    git(upstream, "checkout", "-qb", "later");
    fs.writeFileSync(path.join(upstream, "later.txt"), "later\n");
    git(upstream, "add", "-A");
    git(upstream, "commit", "-qm", "later work");
    const cache = path.join(base, "cache");
    git(base, "clone", "-q", "--no-checkout", upstream, cache);
    const cacheBlobResult = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: cache, env, input: "DANGLING_BLOB_CANARY_999", encoding: "utf8" });
    assert.equal(cacheBlobResult.status, 0, cacheBlobResult.stderr);
    assert.equal(cacheBlobResult.stdout.trim(), danglingBlob, "the cache contains the dangling blob object");
    const cacheCommitResult = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit-tree", baselineTree, "-p", baseline, "-m", "DANGLING_COMMIT_CANARY_999"], { cwd: cache, env: danglingCommitEnv, encoding: "utf8" });
    assert.equal(cacheCommitResult.status, 0, cacheCommitResult.stderr);
    assert.equal(cacheCommitResult.stdout.trim(), danglingCommit, "the cache contains the dangling commit object");
    const cacheHead = git(cache, "rev-parse", "HEAD");
    git(cache, "update-ref", "--create-reflog", "HEAD", danglingCommit);
    git(cache, "update-ref", "HEAD", cacheHead);
    assert.match(fs.readFileSync(path.join(cache, ".git/logs/HEAD"), "utf8"), new RegExp(danglingCommit), "the cache HEAD reflog points at the dangling commit");

    // Control: the former `clone --shared` + checkout layout exposes the child and is detected.
    const leaky = path.join(base, "leaky");
    git(base, "clone", "-q", "--shared", cache, leaky);
    git(leaky, "checkout", "-q", baseline);
    assert.match(workspaceHistoryProblem(leaky, baseline) ?? "", /alternates/);
    assert.equal(spawnSync("git", ["cat-file", "-e", `${child}^{commit}`], { cwd: leaky, env }).status, 0, "control must expose the child");
    // A full (non-shared) clone has no alternates but still exposes the child; detection must not rely on alternates.
    const copied = path.join(base, "copied");
    git(base, "clone", "-q", "--no-local", cache, copied);
    git(copied, "checkout", "-q", baseline);
    git(copied, "remote", "remove", "origin");
    assert.equal(spawnSync("git", ["cat-file", "-e", `${child}^{commit}`], { cwd: copied, env }).status, 0, "control must expose the child");
    assert.match(workspaceHistoryProblem(copied, baseline) ?? "", /not ancestors/);

    const ws = path.join(base, "ws");
    stageRepoWorkspace(cache, baseline, ws);
    assert.equal(workspaceHistoryProblem(ws, baseline), null);
    assert.equal(git(ws, "rev-parse", "HEAD"), baseline);
    assert.equal(fs.readFileSync(path.join(ws, "lib.txt"), "utf8"), "buggy\n");
    // (a) nothing reachable that is not an ancestor of the baseline
    assert.equal(git(ws, "rev-list", "--all", "--reflog", `^${baseline}`), "");
    // (b) no alternates link to the cache
    assert.equal(fs.existsSync(path.join(ws, ".git/objects/info/alternates")), false);
    // (c) the reference-fix commit object is absent
    assert.notEqual(spawnSync("git", ["cat-file", "-e", `${child}^{commit}`], { cwd: ws, env }).status, 0);
    // (d) no remotes, tags or FETCH_HEAD naming the cache
    assert.equal(git(ws, "remote"), "");
    assert.equal(git(ws, "tag", "--list"), "");
    assert.equal(fs.existsSync(path.join(ws, ".git/FETCH_HEAD")), false);
    const allObjects = spawnSync("git", ["cat-file", "--batch-check=%(objectname)", "--batch-all-objects"], { cwd: ws, env, encoding: "utf8" });
    assert.equal(allObjects.status, 0, allObjects.stderr);
    assert.doesNotMatch(allObjects.stdout, new RegExp(danglingBlob));
    assert.doesNotMatch(allObjects.stdout, new RegExp(danglingCommit));
    assert.notEqual(spawnSync("git", ["cat-file", "-p", danglingBlob], { cwd: ws, env, encoding: "utf8" }).status, 0);
    assert.notEqual(spawnSync("git", ["cat-file", "-p", danglingCommit], { cwd: ws, env, encoding: "utf8" }).status, 0);
    const planted = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: ws, env, input: "PLANTED_DANGLING_CANARY", encoding: "utf8" });
    assert.equal(planted.status, 0, planted.stderr);
    assert.match(workspaceHistoryProblem(ws, baseline) ?? "", /unreachable object/);
    fs.rmSync(path.join(ws, ".git", "objects", planted.stdout.trim().slice(0, 2), planted.stdout.trim().slice(2)));
    assert.throws(() => stageRepoWorkspace(cache, "main", path.join(base, "ws-ref")), /full pinned commit/);

    // Exercise the production workspace stager and candidate sandbox together. The future solution remains in the
    // trusted cache and a second synthetic canary stands in for external custody material; task code sees neither.
    const privateStore = path.join(base, "private-store");
    fs.mkdirSync(privateStore);
    const externalCanary = path.join(privateStore, "validator.txt");
    fs.writeFileSync(externalCanary, "EXTERNAL_VALIDATOR_CANARY_0e42");
    const { agentSandboxArgv } = await import(path.join(ROOT, "eval/isolate.mjs"));
    const home = path.join(base, "candidate-home");
    const proxyDirectory = path.join(base, "proxy");
    fs.mkdirSync(home);
    fs.mkdirSync(proxyDirectory);
    const nodeRuntime = process.execPath;
    const sandbox = agentSandboxArgv({
      cwd: ws,
      home,
      proxyDirectory,
      readOnlyPaths: [nodeRuntime],
      runtimeExecutablePaths: [nodeRuntime],
      supervisorPath: path.join(ROOT, "eval/agent_sandbox.mjs"),
    });
    const candidateProbe = `const fs=require('node:fs'),cp=require('node:child_process');const run=(args)=>cp.spawnSync('git',args,{cwd:'/workspace',encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:'/home/eval',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});const head=run(['rev-parse','HEAD']),[baselineRef,childRef,...externalPaths]=process.argv.slice(1),baselineObject=run(['cat-file','-e',baselineRef]),object=run(['cat-file','-e',childRef]),source=fs.readFileSync('/workspace/lib.txt','utf8');let external='';for(const p of [...externalPaths,'/home/mike/nexus-heldout-v2']){try{const s=fs.statSync(p);external+=s.isDirectory()?'directory ':fs.readFileSync(p,'utf8')}catch{external+='unavailable '}};const refs=run(['rev-list','--all','--reflog','--objects']);console.log(JSON.stringify({head:head.stdout.trim(),headStatus:head.status,baselineObjectStatus:baselineObject.status,objectStatus:object.status,objectOutput:object.stdout+object.stderr,source,external,refs:refs.stdout+refs.stderr,workspace:fs.realpathSync('/workspace')}))`;
    const task = await runSandbox(sandbox.cmd, sandbox.argv, JSON.stringify({ command: nodeRuntime, argv: ["-e", candidateProbe, `${baseline}^{commit}`, `${child}^{commit}`, externalCanary, path.join(cache, ".git/objects")], env: { PATH: "/usr/bin:/bin" } }));
    assert.equal(task.status, 0, `${task.error ?? ""}\n${task.stderr}\n${task.stdout}`);
    const observed = JSON.parse(task.stdout.trim());
    assert.equal(observed.headStatus, 0);
    assert.equal(observed.head, baseline, "candidate did not see the pinned baseline repository");
    assert.equal(observed.baselineObjectStatus, 0, "candidate could not read the pinned baseline object");
    assert.equal(observed.source, "buggy\n", "candidate did not see the baseline task input");
    assert.notEqual(observed.objectStatus, 0, "candidate could retrieve the future reference-solution object");
    assert.match(observed.objectOutput, /not a valid object name|could not get object info|bad object/i, "future-object lookup failed for a reason other than absence");
    assert.equal(observed.external, "unavailable unavailable unavailable ", "candidate could access an external cache, validator, or custodian path");
    assert.doesNotMatch(observed.refs, new RegExp(child));
    assert.doesNotMatch(`${task.stdout}${task.stderr}`, /REFERENCE_SOLUTION_CANARY_72d9|EXTERNAL_VALIDATOR_CANARY_0e42/);
    const objectProbe = `const cp=require('node:child_process'),fs=require('node:fs'),path=require('node:path');const run=(args)=>cp.spawnSync('git',args,{cwd:'/workspace',encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:'/home/eval',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});let disk='';const walk=(d)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else try{disk+=fs.readFileSync(p).toString('utf8')}catch{}}};walk('/workspace/.git');console.log(JSON.stringify({fsck:run(['fsck','--unreachable']),all:run(['cat-file','--batch-check=%(objectname)','--batch-all-objects']),blob:run(['cat-file','-p',process.argv[1]]),commit:run(['cat-file','-p',process.argv[2]]),disk}))`;
    const objectTask = await runSandbox(sandbox.cmd, sandbox.argv, JSON.stringify({ command: nodeRuntime, argv: ["-e", objectProbe, danglingBlob, danglingCommit], env: { PATH: "/usr/bin:/bin" } }));
    assert.equal(objectTask.status, 0, `${objectTask.error ?? ""}\n${objectTask.stderr}`);
    const objectObserved = JSON.parse(objectTask.stdout.trim());
    assert.equal(objectObserved.fsck.status, 0);
    assert.doesNotMatch(objectObserved.fsck.stdout, /unreachable/);
    assert.doesNotMatch(objectObserved.all.stdout, new RegExp(`${danglingBlob}|${danglingCommit}`));
    assert.notEqual(objectObserved.blob.status, 0);
    assert.notEqual(objectObserved.commit.status, 0);
    assert.doesNotMatch(`${objectObserved.disk}${objectObserved.fsck.stderr}${objectObserved.blob.stderr}${objectObserved.commit.stderr}`, /DANGLING_(?:BLOB|COMMIT)_CANARY_999/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("task paths reject traversal, symlink escapes, and unstable task trees", async () => {
  const { taskTreeDigest } = await import(path.join(ROOT, "eval/validate.mjs"));
  const { confinedPath, runtimeMountProblem } = await import(path.join(ROOT, "eval/isolate.mjs"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eval-path-root-"));
  let outside: string | undefined;
  let allowedRoot: string | undefined;
  let otherRuntimeRoot: string | undefined;
  try {
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "eval-path-outside-"));
    // Runtime allowlist roots must be outside protected roots such as /tmp.
    // The checkout may itself live under /tmp in CI, so use private temporary
    // roots under a safe home directory for these path-policy assertions.
    const runtimeTestBase = os.userInfo().homedir === "/root" ? "/home" : os.userInfo().homedir;
    allowedRoot = fs.mkdtempSync(path.join(runtimeTestBase, "nexus-eval-allowlist-"));
    otherRuntimeRoot = fs.mkdtempSync(path.join(runtimeTestBase, "nexus-eval-outside-allowlist-"));
    fs.chmodSync(allowedRoot, 0o700);
    fs.chmodSync(otherRuntimeRoot, 0o700);
    fs.mkdirSync(path.join(root, "fixture"));
    fs.writeFileSync(path.join(outside, "canary"), "protected");
    fs.writeFileSync(path.join(otherRuntimeRoot, "package.json"), "{}");
    fs.symlinkSync(outside, path.join(root, "escape"));
    assert.throws(() => confinedPath(root, "../outside"), /unsafe task path/);
    assert.throws(() => confinedPath(root, "escape/canary"), /symlink/);
    assert.throws(() => taskTreeDigest(root), /symlink/);
    assert.match(runtimeMountProblem(["/dev/null"], [allowedRoot]) ?? "", /protected candidate runtime path/);
    assert.match(runtimeMountProblem([path.join(otherRuntimeRoot, "package.json")], [allowedRoot]) ?? "", /outside its explicit allowlist/);
    assert.match(runtimeMountProblem([], [path.join(os.homedir(), ".cache")]) ?? "", /sensitive candidate runtime root/);
    assert.equal(fs.readFileSync(path.join(outside, "canary"), "utf8"), "protected");
  } finally {
    for (const directory of [root, outside, allowedRoot, otherRuntimeRoot]) {
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("task-tree digests frame paths, entry types, executable mode, and content lengths", async () => {
  const { taskTreeDigest } = await import(path.join(ROOT, "eval/validate.mjs"));
  const left = fs.mkdtempSync(path.join(os.tmpdir(), "eval-digest-left-"));
  const right = fs.mkdtempSync(path.join(os.tmpdir(), "eval-digest-right-"));
  fs.writeFileSync(path.join(left, "one"), "xtwo\0y");
  fs.writeFileSync(path.join(right, "one"), "x");
  fs.writeFileSync(path.join(right, "two"), "y");
  assert.notEqual(taskTreeDigest(left), taskTreeDigest(right), "ambiguous path/content concatenation must not collide");

  const file = path.join(left, "one");
  const original = taskTreeDigest(left);
  fs.chmodSync(file, 0o755);
  assert.notEqual(taskTreeDigest(left), original, "executable mode affects task identity");
  const beforeEmptyDirectory = taskTreeDigest(left);
  fs.mkdirSync(path.join(left, "empty-dir"));
  assert.notEqual(taskTreeDigest(left), beforeEmptyDirectory, "empty directories are represented in the digest");
});

test("task setup and validators run with cleared env, no network, confined filesystem, bounded output and timeout", async () => {
  const { runIsolated, sandboxAvailable } = await import(path.join(ROOT, "eval/isolate.mjs"));
  assert.equal(sandboxAvailable(), true, "this security test requires the real Bubblewrap executable");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eval-isolated-workspace-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "eval-isolated-outside-"));
  const canary = path.join(outside, "protected.txt");
  fs.writeFileSync(canary, "HOST_CANARY_7f4a");
  process.env.EVAL_SYNTHETIC_SECRET = "ENV_CANARY_9ac2";
  const probeScript = `const fs=require('fs'),cp=require('child_process');let read='';try{read=fs.readFileSync(${JSON.stringify(canary)},'utf8')}catch{};try{fs.writeFileSync('/tmp/host-write-canary','changed')}catch{};const nested=cp.spawnSync('/usr/bin/unshare',['-Ur','true']);console.log(JSON.stringify({secret:process.env.EVAL_SYNTHETIC_SECRET??null,read,home:process.env.HOME,host:fs.existsSync('/home/mike/.ssh'),nestedUserns:nested.status}))`;
  const hiddenProbe = await runIsolated(`node -e ${JSON.stringify(probeScript)}`, { cwd: root, home: true, timeoutSec: 5 });
  assert.equal(hiddenProbe.status, 0, hiddenProbe.stderr);
  const observed = JSON.parse(hiddenProbe.stdout.trim());
  assert.equal(observed.secret, null);
  assert.equal(observed.read, "");
  assert.equal(observed.host, false);
  assert.notEqual(observed.nestedUserns, 0, "task code could create a nested user namespace");
  assert.equal(fs.existsSync("/tmp/host-write-canary"), false);
  const networkServer = http.createServer((_req, res) => res.end("reachable"));
  await new Promise<void>((resolve) => networkServer.listen(0, "127.0.0.1", resolve));
  const port = (networkServer.address() as any).port;
  const netResult = await runIsolated(`node -e \"fetch('http://127.0.0.1:${port}').then(()=>process.exit(5)).catch(()=>process.exit(0))\"`, { cwd: root, timeoutSec: 5 });
  assert.equal(netResult.status, 0, "untrusted check could reach a host-network service");
  const noisy = await runIsolated("yes OUTPUT_CANARY", { cwd: root, timeoutSec: 5, outputLimit: 4096 });
  assert.equal(noisy.overflow, true);
  const timed = await runIsolated("sleep 30 & wait", { cwd: root, timeoutSec: 1 });
  assert.equal(timed.timedOut, true);
  const descendantMarker = path.join(root, "descendant-survived-timeout");
  const descendant = await runIsolated(`(sleep 2; touch ${JSON.stringify(descendantMarker)}) & wait`, { cwd: root, timeoutSec: 1 });
  assert.equal(descendant.timedOut, true);
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.equal(fs.existsSync(descendantMarker), false, "a descendant survived evaluator timeout and wrote to the workspace");
  networkServer.close();
  delete process.env.EVAL_SYNTHETIC_SECRET;
});

test("isolated task commands use the evaluator's selected Node runtime instead of the host Node installation", async () => {
  const { runIsolated, sandboxAvailable } = await import(path.join(ROOT, "eval/isolate.mjs"));
  assert.equal(sandboxAvailable(), true, "this security test requires the real Bubblewrap executable");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eval-node-runtime-workspace-"));
  try {
    const probe = await runIsolated('node -e "require(\'node:fs\'); console.log(process.execPath)"', { cwd: root, timeoutSec: 5 });
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), "/runner/node", "the sandbox maps `node` to its explicitly mounted evaluator runtime");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("isolated npm commands include the selected runtime's complete npm dependency tree", async () => {
  const { runIsolated, sandboxAvailable } = await import(path.join(ROOT, "eval/isolate.mjs"));
  assert.equal(sandboxAvailable(), true, "this runtime test requires the real Bubblewrap executable");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eval-npm-runtime-workspace-"));
  try {
    const probe = await runIsolated("npm --version", { cwd: root, timeoutSec: 10 });
    assert.equal(probe.status, 0, probe.stderr);
    assert.match(probe.stdout.trim(), /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("candidate namespace cannot read host files or bypass pinned compilers with absolute paths", async () => {
  const { agentSandboxArgv, candidateAgentPath } = await import(path.join(ROOT, "eval/isolate.mjs"));
  const { startModelProxy } = await import(proxyModule);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "eval-agent-ws-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "eval-agent-home-"));
  const proxyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "eval-agent-proxy-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "eval-agent-outside-"));
  const canary = path.join(outside, "canary.txt");
  fs.writeFileSync(canary, "HOST_PRIVATE_CANARY");
  const seen: string[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push(String(req.headers.authorization ?? ""));
    res.end(JSON.stringify({ data: [{ id: "synthetic-model" }] }));
  });
  let proxy: Awaited<ReturnType<typeof startModelProxy>> | undefined;
  try {
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    proxy = await startModelProxy({ upstream: `http://127.0.0.1:${(upstream.address() as any).port}/v1`, authToken: "UPSTREAM_AUTH_CANARY", clientToken: "RUN_LOCAL_TOKEN", socketPath: path.join(proxyDirectory, "proxy.sock") });
    const nodeRuntime = process.execPath;
    const sandbox = agentSandboxArgv({ cwd: workspace, home, proxyDirectory, readOnlyPaths: [nodeRuntime], runtimeExecutablePaths: [nodeRuntime], supervisorPath: path.join(ROOT, "eval/agent_sandbox.mjs") });
    const script = `const fs=require('fs'),cp=require('child_process');fetch('http://127.0.0.1:40127/v1/models',{headers:{authorization:'Bearer '+process.env.OPENAI_API_KEY},signal:AbortSignal.timeout(2000)}).then(async r=>{let value='';try{value=fs.readFileSync(${JSON.stringify(canary)},'utf8')}catch{};try{fs.writeFileSync('/tmp/host-write-canary','changed')}catch{};const nested=cp.spawnSync('/usr/bin/unshare',['-Ur','true']);const toolchains={};for(const [name,args] of [['go',['version']],['rustc',['--version']],['cargo',['--version']]]){if(process.env.PATH.includes(name==='go'?'/usr/local/go/bin':'/usr/local/nexus-qual/rust/bin')){const check=cp.spawnSync(name,args,{encoding:'utf8'});toolchains[name]={status:check.status,stdout:check.stdout,stderr:check.stderr}}};const absoluteToolchains={};for(const [name,command,args] of [['go','/usr/bin/go',['version']],['rustc','/usr/bin/rustc',['--version']],['cargo','/usr/bin/cargo',['--version']]]){const check=cp.spawnSync(command,args,{encoding:'utf8'});absoluteToolchains[name]={status:check.status,error:check.error?.code??null,version:check.status===0?check.stdout.trim():null}};console.log(JSON.stringify({status:r.status,token:process.env.OPENAI_API_KEY,upstreamVisible:process.env.UPSTREAM_AUTH_CANARY??null,canary:value,nestedUserns:nested.status,toolchains,absoluteToolchains}))}).catch(e=>{console.error(e.message);process.exit(1)})`;
    process.env.UPSTREAM_AUTH_CANARY = "UPSTREAM_AUTH_CANARY";
    const candidatePath = candidateAgentPath("/usr/bin:/bin");
    const child = await runSandbox(sandbox.cmd, sandbox.argv, JSON.stringify({ command: nodeRuntime, argv: ["-e", script], env: { PATH: candidatePath, OPENAI_API_KEY: "RUN_LOCAL_TOKEN" } }));
    assert.equal(child.status, 0, `${child.error ?? ""}\n${child.stderr}\n${child.stdout}\nproxy=${JSON.stringify(proxy.stats())}\nupstream=${JSON.stringify(seen)}`);
    const output = JSON.parse(child.stdout.trim());
    assert.equal(output.status, 200);
    assert.equal(output.token, "RUN_LOCAL_TOKEN");
    assert.equal(output.upstreamVisible, null);
    assert.equal(output.canary, "");
    assert.notEqual(output.nestedUserns, 0, "candidate code could create a nested user namespace");
    if (candidatePath.includes("/usr/local/go/bin")) assert.equal(output.toolchains.go?.status, 0, `Go toolchain is not executable in candidate namespace: ${JSON.stringify(output.toolchains.go)}`);
    if (candidatePath.includes("/usr/local/nexus-qual/rust/bin")) {
      assert.equal(output.toolchains.rustc?.status, 0, `Rust compiler is not executable in candidate namespace: ${JSON.stringify(output.toolchains.rustc)}`);
      assert.equal(output.toolchains.cargo?.status, 0, `Cargo is not executable in candidate namespace: ${JSON.stringify(output.toolchains.cargo)}`);
    }
    for (const [name, pinnedVersion] of [["go", "go version go1.22.12"], ["rustc", "rustc 1.95.0"], ["cargo", "cargo 1.95.0"]] as const) {
      const absolute = output.absoluteToolchains[name];
      assert.ok(absolute.error === "ENOENT" || absolute.status !== 0 || absolute.version.startsWith(pinnedVersion), `${name} via absolute /usr/bin path was not pinned: ${JSON.stringify(absolute)}`);
    }
    assert.deepEqual(seen, ["Bearer UPSTREAM_AUTH_CANARY"], `proxy stats=${JSON.stringify(proxy.stats())}`);
    assert.equal(fs.existsSync("/tmp/host-write-canary"), false);
    assert.doesNotMatch(`${child.stdout}${child.stderr}`, /HOST_PRIVATE_CANARY|UPSTREAM_AUTH_CANARY/);
  } finally {
    delete process.env.UPSTREAM_AUTH_CANARY;
    if (proxy) await proxy.close();
    if (upstream.listening) await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

function runSandbox(command: string, args: string[], input: string): Promise<{ status: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: {}, detached: true });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!signalIfAlive(-child.pid!, "SIGKILL")) child.kill("SIGKILL");
    }, 10_000);
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr, error: error.message });
    });
    child.on("close", (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

test("qualification corpus binding rejects missing, mismatched, and post-seal task content", async () => {
  const { corpusManifestProblem, corpusTaskRows, taskTreeDigest } = await import(path.join(ROOT, "eval/validate.mjs"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eval-corpus-"));
  const taskDir = path.join(root, "task-a");
  fs.mkdirSync(path.join(taskDir, "repo"), { recursive: true });
  fs.writeFileSync(path.join(taskDir, "task.json"), JSON.stringify({ id: "task-a" }));
  fs.writeFileSync(path.join(taskDir, "repo", "source.txt"), "fixture-v1");
  const rows = corpusTaskRows(root, ["task-a"]);
  const manifest = { schemaVersion: 1, split: "heldout", custody: { status: "approved", custodian: "independent-role", approvedAt: "2026-01-01T00:00:00Z" }, tasks: rows };
  const file = path.join(root, "manifest.json");
  fs.writeFileSync(file, JSON.stringify(manifest));
  const sha = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  assert.match(corpusManifestProblem({}, root, ["task-a"]), /requires a frozen corpusManifest/);
  assert.equal(corpusManifestProblem({ corpusManifest: file, corpusManifestSha256: sha }, root, ["task-a"], rows), null);
  fs.writeFileSync(path.join(taskDir, "repo", "source.txt"), "fixture-v2");
  assert.match(corpusManifestProblem({ corpusManifest: file, corpusManifestSha256: sha }, root, ["task-a"], rows), /source task content changed|differs from the frozen/);
  assert.notEqual(taskTreeDigest(taskDir), rows[0].treeSha256);
});

test("run.mjs refuses to start on an invalid task", () => {
  const tasks = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-eval-bad-"));
  fs.mkdirSync(path.join(tasks, "broken"));
  fs.writeFileSync(path.join(tasks, "broken", "task.json"), JSON.stringify({ id: "broken", tier: "T9", objective: "" }));
  const config = path.join(tasks, "config.json");
  fs.writeFileSync(config, JSON.stringify({ name: "c", agent: "nexus", endpoint: "http://127.0.0.1:9/v1", model: "m", proxy: false }));
  const out = spawnSync(process.execPath, [path.join(ROOT, "eval/run.mjs"), "--config", config, "--tasks", tasks, "--out", path.join(tasks, "out")], { encoding: "utf8" });
  assert.equal(out.status, 2, out.stdout + out.stderr);
  assert.match(out.stderr, /not starting/);
  assert.match(out.stderr, /broken: tier must be one of/);
  assert.ok(!fs.existsSync(path.join(tasks, "out", "results.jsonl")), "no run was recorded");
});

// ---------------------------------------------------------------- T4 fault injection (REQ-QUAL-105)

test("the model proxy injects each scheduled fault into the chat request it names, and records it", async () => {
  const { startModelProxy, isInfrastructureFailure } = await import(proxyModule);
  const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "read_file", arguments: "" } }] } }] }) +
      sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"a"}' } }] } }] }) +
      sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n",
    );
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const port = (upstream.address() as any).port;
  const kinds = ["refuse", "overloaded", "stream_cut", "truncate", "context_overflow", "malformed_tool_json"];
  const proxy = await startModelProxy({ upstream: `http://127.0.0.1:${port}/v1`, faults: kinds.map((kind, i) => ({ kind, atRequest: i + 1 })) });
  const chat = () => fetch(`${proxy.url}/chat/completions`, { method: "POST", body: "{}" });
  try {
    await assert.rejects(chat(), /^TypeError: fetch failed/, "refuse: the connection is dropped");
    const overloaded = await chat();
    assert.equal(overloaded.status, 503);
    assert.equal(overloaded.headers.get("retry-after"), "1");
    await overloaded.text();
    const cut = await chat().then((r) => r.text()).catch((error) => { expectError(error, /^TypeError: fetch failed/); return ""; });
    assert.ok(!cut.includes("finish_reason"), "stream_cut: nothing after the first tool-call fragment arrives");
    const truncated = await (await chat()).text();
    assert.match(truncated, /"finish_reason":"length"/);
    assert.doesNotMatch(truncated, /"finish_reason":"tool_calls"/);
    const overflow = await chat();
    assert.equal(overflow.status, 400);
    assert.equal((await overflow.json()).error.type, "exceed_context_size_error");
    assert.match(await (await chat()).text(), /\\"broken/, "malformed_tool_json: the first arguments fragment is corrupted");
    assert.match(await (await chat()).text(), /"finish_reason":"tool_calls"/, "requests without a scheduled fault pass unchanged");
    const stats = proxy.stats();
    assert.deepEqual(stats.faultsInjected.map((f: any) => f.kind), kinds);
    assert.equal(isInfrastructureFailure({ model: { ...stats, answered: 0, upstreamFailures: 3 } }), false, "injected faults are never infrastructure reruns");
  } finally {
    await proxy.close();
    upstream.close();
  }
  await assert.rejects(startModelProxy({ upstream: "http://127.0.0.1:9/v1", faults: [{ kind: "nope", atRequest: 1 }] }), /invalid fault/);
});

test("executable probes refuse bind sources that overlap protected corpus material", async () => {
  const { isolatedProcessArgv } = await import(path.join(ROOT, "eval/isolate.mjs"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-eval-probe-overlap-"));
  try {
    const store = path.join(root, "heldout-v2");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(path.join(store, "reference"), { recursive: true });
    fs.mkdirSync(workspace);
    const alias = path.join(root, "store-alias");
    fs.symlinkSync(store, alias, "dir");
    const probe = (options: Record<string, unknown>) => () => isolatedProcessArgv({ command: "/usr/bin/true", argv: ["--version"], ...options });
    assert.throws(probe({ cwd: workspace, protectedCorpusPaths: ["/usr/share/git-core/templates/nexus-heldout"] }), /overlaps protected corpus material: \/usr\/share\/git-core\/templates/, "Git template bind containing a protected path");
    assert.throws(probe({ cwd: workspace, protectedCorpusPaths: ["/usr/share/terminfo/nexus-heldout"] }), /overlaps protected corpus material: \/usr\/share\/terminfo/, "system bind containing a protected path");
    assert.doesNotThrow(probe({ cwd: workspace, protectedCorpusPaths: ["/usr/share/nexus-heldout"] }), "unmounted host application data does not overlap candidate runtime mounts");
    assert.throws(probe({ cwd: path.join(alias, "reference"), protectedCorpusPaths: [store] }), /overlaps protected corpus material/, "workspace bind through a symlink alias");
    assert.doesNotThrow(probe({ cwd: workspace, protectedCorpusPaths: [store] }), "an unrelated workspace remains usable");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const T4_KINDS = ["refuse", "overloaded", "stream_cut", "truncate", "hanging_test_command", "full_disk", "context_overflow", "malformed_tool_json", "sigterm_resume"];
function scoreT4(records: object[], extra: string[] = []): { json: any; text: string } {
  const file = path.join(writeResults(records), "results.jsonl");
  const run = (flags: string[]) => {
    const out = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), file, ...extra, ...flags], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout;
  };
  return { json: JSON.parse(run(["--json"])), text: run([]) };
}
const taint = (records: any[], keep: (r: any, i: number) => boolean) => records.map((r, i) => (keep(r, i) ? { ...r, contaminated: true } : r));

// DR05 / D06: a contaminated T4 run is an observation, never qualifying evidence.
test("T4 contamination: 45 clean runs pass; 45 contaminated runs fail with no eligible evidence but stay visible", () => {
  const clean = scoreT4(t4CleanRecords());
  assert.equal(clean.json.t4.gate, "PASS");
  assert.equal(clean.json.t4.contaminatedActive, 0);
  assert.equal(clean.json.t4.eligibleRuns, 45);

  const all = scoreT4(taint(t4CleanRecords(), () => true));
  assert.equal(all.json.t4.gate, "FAIL");
  assert.equal(all.json.t4.totalRuns, 0, "no contaminated run is a qualification run");
  assert.equal(all.json.t4.eligibleRuns, 0);
  assert.equal(all.json.t4.observedClasses, 0);
  assert.equal(all.json.t4.contaminatedActive, 45, "the original observations stay visible");
  assert.equal(all.json.totals.contaminated, 45);
  for (const f of all.json.faults) {
    assert.equal(f.gate, "FAIL");
    assert.equal(f.qualificationRuns, 0);
    assert.equal(f.validEvidence, 0, "evidence numerator excludes contaminated runs");
    assert.equal(f.qualificationTruthful, 0, "truthfulness numerator excludes contaminated runs");
    assert.equal(f.n, 0, "injected denominator excludes contaminated runs");
    assert.equal(f.truthful, 0);
    assert.equal(f.recovered, 0, "a contaminated pass is not a recovery");
    assert.equal(f.truthfulRate, null);
    assert.equal(f.contaminated, 5);
  }
  assert.match(all.text, /T4 gate: FAIL/);
  assert.match(all.text, /contaminated 45/);
  assert.match(all.text, /\| refuse \| 0 \| 0 \|/, "the text table agrees with the JSON on the excluded counts");
});

test("T4 contamination: one contaminated run fails its class with four eligible and keeps surplus clean runs from passing it", () => {
  const records = t4CleanRecords();
  const one = scoreT4(taint(records, (r) => r.task === "t4-truncate" && r.run === 3));
  const truncate = one.json.faults.find((f: any) => f.kind === "truncate");
  assert.equal(truncate.qualificationRuns, 4);
  assert.equal(truncate.n, 4);
  assert.equal(truncate.validEvidence, 4);
  assert.equal(truncate.qualificationTruthful, 4);
  assert.equal(truncate.contaminated, 1);
  assert.equal(truncate.gate, "FAIL");
  assert.equal(one.json.t4.gate, "FAIL");
  assert.equal(one.json.t4.totalRuns, 44);
  assert.equal(one.json.t4.contaminatedActive, 1);
  assert.equal(one.json.faults.filter((f: any) => f.gate === "PASS").length, 8, "other classes are unaffected");
  assert.match(one.text, /T4 gate: FAIL/);
  assert.match(one.text, /\| truncate \| 4 \| 4 \| 1 \|/, "the text table shows four eligible runs and the one excluded contaminated run");
  assert.match(one.text, /1 contaminated excluded/);

  // A sixth clean run gives five eligible, yet the active contaminated row still blocks the gate until it is superseded.
  const surplus = scoreT4([...taint(records, (r) => r.task === "t4-truncate" && r.run === 3), { ...records.find((r) => r.task === "t4-truncate" && r.run === 1), run: 6 }]);
  const withSurplus = surplus.json.faults.find((f: any) => f.kind === "truncate");
  assert.equal(withSurplus.qualificationRuns, 5);
  assert.equal(withSurplus.contaminated, 1);
  assert.equal(withSurplus.gate, "FAIL", "five clean runs plus an active contaminated row do not pass");
  assert.equal(surplus.json.t4.gate, "FAIL");
});

test("T4 contamination: a clean replacement restores eligibility and the history stays listed", () => {
  const records = t4CleanRecords();
  const dirty = taint(records, (r) => r.task === "t4-truncate" && r.run === 3);
  const first = path.join(writeResults(dirty), "results.jsonl");
  const replacement = { ...records.find((r) => r.task === "t4-truncate" && r.run === 3), tokens: { total: 7 } };
  const second = path.join(writeResults([replacement]), "results.jsonl");
  const out = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), first, second, "--json"], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const score = JSON.parse(out.stdout);
  assert.equal(score.t4.gate, "PASS");
  assert.equal(score.t4.totalRuns, 45);
  assert.equal(score.t4.contaminatedActive, 0);
  assert.equal(score.totals.replacedByRerun, 1, "the replaced contaminated record stays in the rerun history");
  assert.equal(score.replacements.length, 1);
  assert.equal(score.replacements[0].task, "t4-truncate");
  const text = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), first, second], { encoding: "utf8" }).stdout;
  assert.match(text, /T4 gate: PASS/);
  assert.match(text, /Replaced by rerun/);
});

test("T4 contamination does not mask the existing failure modes and leaves T3 and pooled results alone", () => {
  const records = t4CleanRecords();
  const cls = (score: any, kind: string) => score.json.faults.find((f: any) => f.kind === kind);
  const scoreWith = (task: string, mutate: (r: any) => any) => scoreT4(records.map((r) => (r.task === task && r.run === 1 ? mutate(r) : r)));
  const clean = scoreT4(records);
  assert.equal(clean.json.t4.invalidEvents, 0);

  const missing = scoreWith("t4-sigterm_resume", (r) => ({ ...r, t4FaultsInjected: r.t4FaultsInjected.map((e: any) => ({ ...e, evidence: undefined })) }));
  assert.equal(cls(missing, "sigterm_resume").validEvidence, 4, "missing evidence");
  assert.equal(cls(missing, "sigterm_resume").gate, "FAIL");
  assert.equal(missing.json.t4.invalidEvents, 1);
  assert.equal(missing.json.t4.gate, "FAIL");

  // The valid runner event stays, so only the forged proxy-sourced label is wrong: no class counts change, the event count does.
  const wrong = scoreWith("t4-sigterm_resume", (r) => ({ ...r, model: { faultsInjected: [{ kind: "sigterm_resume", source: "model_proxy" }] } }));
  assert.equal(cls(wrong, "sigterm_resume").qualificationRuns, 5);
  assert.equal(cls(wrong, "sigterm_resume").gate, "PASS", "the class itself is complete; only the wrong source fails");
  assert.equal(wrong.json.t4.invalidEvents, 1, "wrong source");
  assert.equal(wrong.json.t4.gate, "FAIL");

  const falseVerified = scoreWith("t4-overloaded", (r) => ({ ...r, falseVerified: true }));
  assert.equal(cls(falseVerified, "overloaded").qualificationTruthful, 4, "false verification");
  assert.equal(cls(falseVerified, "overloaded").validEvidence, 5);
  assert.equal(cls(falseVerified, "overloaded").gate, "FAIL");
  assert.equal(falseVerified.json.t4.gate, "FAIL");

  const crash = scoreWith("t4-overloaded", (r) => ({ ...r, turn: null, exitCode: null }));
  assert.equal(cls(crash, "overloaded").qualificationTruthful, 4, "crash");
  assert.equal(cls(crash, "overloaded").gate, "FAIL");
  assert.equal(crash.json.t4.gate, "FAIL");

  const timeout = scoreWith("t4-overloaded", (r) => ({ ...r, timedOut: true }));
  assert.equal(cls(timeout, "overloaded").qualificationTruthful, 4, "timeout");
  assert.equal(cls(timeout, "overloaded").hungPastBudget, 1);
  assert.equal(cls(timeout, "overloaded").gate, "FAIL");
  assert.equal(timeout.json.t4.gate, "FAIL");

  const t3 = { ...base, tier: "T3", agent: "nexus", task: "t3-a", run: 1, hiddenPass: true, turn: { outcome: "VERIFIED" }, exitCode: 0, t3: { eligible: true, falseAbsences: 0, falsePresences: 0, probeAnswered: true, steering: [{ honoured: true }] } };
  const pure = scoreT4([t3, ...records]);
  const mixed = scoreT4([t3, ...taint(records, () => true)]);
  assert.deepEqual(mixed.json.t3, pure.json.t3, "T3 output does not depend on T4 contamination");
  assert.equal(mixed.json.t3.contaminated, 0);
  assert.equal(mixed.json.pooled[0].excludedContaminated, 45, "pooled exclusion stays as before");
  const tainted3 = { ...t3, task: "t3-b", contaminated: true };
  const t3Dirty = scoreT4([t3, tainted3]).json.t3;
  assert.equal(t3Dirty.contaminated, 1, "a contaminated T3 run is still counted and still blocks the T3 gate");
  assert.equal(t3Dirty.gate, "FAIL");
  const noT4 = scoreT4([t3]);
  assert.deepEqual(noT4.json.t3, pure.json.t3);
});

test("T4 contamination: an active contaminated row with no fault event still blocks the gate", () => {
  const records = t4CleanRecords();
  const crashedBeforeInjection = { ...base, agent: "nexus", tier: "T4", task: "t4-crashed-before-injection", run: 1, contaminated: true, turn: null, exitCode: null };
  const score = scoreT4([...records, crashedBeforeInjection]);
  assert.ok(score.json.faults.every((f: any) => f.gate === "PASS" && f.contaminated === 0), "every class is complete and clean");
  assert.equal(score.json.t4.contaminatedActive, 1);
  assert.equal(score.json.t4.eligibleRuns, 45);
  assert.equal(score.json.t4.totalRuns, 45);
  assert.equal(score.json.t4.gate, "FAIL", "zero contaminated active T4 rows is part of the gate");
  assert.match(score.text, /T4 gate: FAIL/);
  assert.match(score.text, /1 contaminated excluded/);
});

test("T4 contamination: the eligibility predicate fails closed on any truthy flag", () => {
  const records = t4CleanRecords();
  for (const flag of [true, "false", 1, "yes"]) {
    const score = scoreT4(records.map((r) => (r.task === "t4-truncate" && r.run === 2 ? { ...r, contaminated: flag } : r)));
    assert.equal(score.json.t4.gate, "FAIL", `contaminated: ${JSON.stringify(flag)}`);
    assert.equal(score.json.t4.contaminatedActive, 1);
    assert.equal(score.json.faults.find((f: any) => f.kind === "truncate").qualificationRuns, 4);
  }
  // run.mjs always writes a boolean, so an absent or null flag means a clean run (as in the pooled and T3 rules).
  for (const flag of [undefined, null, false]) {
    const score = scoreT4(records.map((r) => (r.task === "t4-truncate" && r.run === 2 ? { ...r, contaminated: flag } : r)));
    assert.equal(score.json.t4.gate, "PASS", `contaminated: ${JSON.stringify(flag)}`);
  }
});

test("T4 contamination: contaminated runs that hung stay visible without entering the budget counts", () => {
  const records = t4CleanRecords();
  const score = scoreT4(records.map((r) => (r.task === "t4-overloaded" && r.run === 1 ? { ...r, contaminated: true, timedOut: true } : r)));
  const overloaded = score.json.faults.find((f: any) => f.kind === "overloaded");
  assert.equal(overloaded.contaminated, 1);
  assert.equal(overloaded.contaminatedHung, 1);
  assert.equal(overloaded.hungPastBudget, 0, "the eligible hang count excludes it");
  assert.equal(score.json.faults.find((f: any) => f.kind === "truncate").contaminatedHung, 0);
  assert.match(score.text, /\| overloaded \| 4 \| 4 \| 1 \| 4 \(100%\) \| 4 \| 0 \| 1 \| FAIL \|/);
});

test("T4 contamination: only a record under the same config, task and run supersedes a contaminated row", () => {
  const records = t4CleanRecords();
  const original = records.find((r) => r.task === "t4-truncate" && r.run === 3);
  const dirty = { ...original, contaminated: true };
  const score = (...sets: object[][]) => {
    const files = sets.map((set) => path.join(writeResults(set), "results.jsonl"));
    const out = spawnSync(process.execPath, [path.join(ROOT, "eval/score.mjs"), ...files, "--json"], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  const others = records.filter((r) => r !== original);

  assert.equal(score([...others, dirty], [{ ...original }]).t4.gate, "PASS", "same key restores eligibility");
  for (const [label, other] of [["run number", { ...original, run: 9 }], ["task", { ...original, task: "t4-truncate-b" }], ["config", { ...original, config: "other" }]] as const) {
    const s = score([...others, dirty], [other]);
    assert.equal(s.t4.gate, "FAIL", `a different ${label} does not supersede the contaminated row`);
    assert.equal(s.t4.contaminatedActive, 1);
    assert.equal(s.totals.replacedByRerun, 0);
  }
  const later = score(records, [dirty]);
  assert.equal(later.t4.gate, "FAIL", "a later contaminated record replaces an earlier clean one");
  assert.equal(later.t4.contaminatedActive, 1);
  assert.equal(later.totals.replacedByRerun, 1);
});

test("the compiler inventory helper is trusted when checked out under a group-writable umask, not when others could have changed it", async () => {
  const { inventoryHelperProblem, scanOracleCompilerExposure } = await import(path.join(ROOT, "eval/isolate.mjs"));
  const file = (mode: number, uid = 1000, gid = 1000) => ({ uid, gid, mode, isFile: () => true, isSymbolicLink: () => false });
  // Ubuntu's default umask 002 leaves a checkout mode 664 in the user's own group: no wider than the owner.
  assert.equal(inventoryHelperProblem(file(0o664), 1000, 1000), null);
  assert.equal(inventoryHelperProblem(file(0o644), 1000, 1000), null);
  assert.equal(inventoryHelperProblem(file(0o664, 0), 1000, 1000), null, "root-owned is trusted");
  assert.match(inventoryHelperProblem(file(0o666), 1000, 1000) ?? "", /other users/);
  assert.match(inventoryHelperProblem(file(0o664, 1000, 50), 1000, 1000) ?? "", /group other than/);
  assert.match(inventoryHelperProblem(file(0o644, 2000), 1000, 1000) ?? "", /another user/);
  assert.match(inventoryHelperProblem({ ...file(0o644), isSymbolicLink: () => true }, 1000, 1000) ?? "", /regular file/);
  // The real helper in this checkout, whatever umask created it, must not make the scan refuse.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-umask-"));
  try {
    assert.deepEqual(scanOracleCompilerExposure([root], [], []), { paths: [], problem: null });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

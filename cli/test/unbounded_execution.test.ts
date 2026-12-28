import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildConfig, continuationBudget } from "../src/config.js";
import { configSources } from "../src/doctor.js";
import { delegationRuntimeLimits } from "../src/core/delegation_contract.js";
import { ExecutionTracker, normalizeTracking } from "../src/core/execution_tracking.js";
import { migrateOperationState } from "../src/core/operation_schema.js";
import { newOperation } from "../src/core/operation.js";
import { OperationRunner } from "../src/core/operation_runner.js";
import { DEFAULT_JOB_BUDGETS } from "../src/core/runner_store.js";
import { TeamOrchestrator } from "../src/team.js";

const resources = [{ id: "primary", provider: "https://provider.invalid", endpoint: "https://provider.invalid/v1", model: "test-model", capabilities: ["tools"], rank: 0 }];

test("standard, delegated, detached and full goal plans have no implicit execution cap", () => {
  const config = buildConfig({});
  assert.equal(config.maxSteps, 30);
  assert.ok(config.continuation);
  for (const key of ["maxTotalSteps", "maxTurnMinutes", "maxTaskMinutes", "maxToolInvocations", "maxInferenceSubmissions"] as const) {
    assert.equal(config.continuation[key], undefined, key);
  }
  assert.equal(delegationRuntimeLimits().maxDurationMs, undefined);
  assert.equal(delegationRuntimeLimits().maxInferenceSteps, undefined);
  assert.deepEqual(DEFAULT_JOB_BUDGETS, {});
  const state = new TeamOrchestrator(config, { resources, independentReview: true }).plan("full", "Fix a test");
  assert.equal(state.policy.maxTotalActiveMs, undefined);
  assert.equal(state.policy.maxRunsPerUnit, undefined);
  assert.equal(state.policy.maxAgentRuns, undefined);
  assert.equal(state.policy.maxInferenceCalls, undefined);
  state.inferenceCalls = 10_001;
  assert.equal(migrateOperationState(JSON.parse(JSON.stringify(state))).inferenceCalls, 10_001);
});

test("operator TOML opts in, CLI overrides, and invalid limits are rejected", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-limits-"));
  const previous = process.env.HOME;
  try {
    process.env.HOME = home;
    const dir = path.join(home, ".config", "nexus");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "nexus.toml"), "[execution]\nmax_turns = 4\ntime_limit = 2\nmax_task_minutes = 30\n");
    const config = buildConfig({});
    assert.equal(config.continuation?.maxTotalSteps, 4);
    assert.equal(config.continuation?.maxTaskMinutes, 30);
    assert.equal(config.operationPolicy?.maxTotalActiveMs, 120_000);
    const override = buildConfig({ maxTurns: "3", timeLimit: "1" });
    assert.equal(override.continuation?.maxTurnMinutes, 1);
    assert.equal(override.operationPolicy?.maxAgentRuns, 3);
    assert.throws(() => continuationBudget({ maxTurns: "0" }), /step budget/);
    assert.throws(() => continuationBudget({ timeLimit: "NaN" }), /time budget/);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("operation-wide turn opt-in pauses before the next unit, including after reload", { timeout: 10_000 }, async () => {
  const state = newOperation("op-turn-cap", "Two steps", [{ id: "a", prompt: "plan" }, { id: "b", prompt: "execute", dependsOn: ["a"] }], resources, Date.now(), { maxAgentRuns: 1 });
  let calls = 0;
  const runner = new OperationRunner(JSON.parse(JSON.stringify(state)), {
    executor: { run: async () => { calls++; return { kind: "completed", summary: "done", outcome: "NOT_REQUIRED" }; } },
    persist: () => {},
  });
  const result = await runner.run();
  assert.equal(calls, 1);
  assert.equal(result.status, "PAUSED");
  assert.match(result.pauseReason ?? "", /turn limit/);
});

test("normalized failure repeats stop across argument changes, fresh workspace progress resets the guard", () => {
  const tracker = ExecutionTracker.fresh();
  const attempt = (step: number, stateAfter: string) => {
    const verdict = tracker.observe(step, { name: "run_command", args: JSON.stringify({ command: "check " + step }), success: false, text: "build failed in " + step + "ms", stateBefore: "A" });
    return tracker.evaluateStep(step, { stateBefore: "A", stateAfter, verdicts: [verdict] });
  };
  assert.equal(attempt(1, "A").stall, undefined);
  assert.equal(attempt(2, "A").stall, undefined, "two identical failures are a legitimate re-check");
  assert.match(attempt(3, "A").stall ?? "", /normalized failure/);
  assert.equal(attempt(4, "A").stall, undefined, "after a stall the count restarts, so the recovery ladder gets a full window per note");
  assert.equal(attempt(5, "A").stall, undefined);
  assert.match(attempt(6, "A").stall ?? "", /normalized failure/);
  assert.equal(attempt(7, "B").stall, undefined, "fresh workspace progress resets the guard");
  assert.equal(attempt(8, "B").stall, undefined);
});

test("operator environment limits stay explicit opt-ins, below flags, and NEXUS_CONTINUATION=0 disables continuation", () => {
  const keys = ["NEXUS_MAX_TOTAL_STEPS", "NEXUS_MAX_TURN_MINUTES", "NEXUS_MAX_TASK_MINUTES", "NEXUS_CONTINUATION"] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-env-limits-"));
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = home;
    for (const key of keys) delete process.env[key];
    process.env.NEXUS_MAX_TOTAL_STEPS = "3";
    process.env.NEXUS_MAX_TURN_MINUTES = "60";
    process.env.NEXUS_MAX_TASK_MINUTES = "90";
    const fromEnv = continuationBudget({});
    assert.equal(fromEnv?.maxTotalSteps, 3);
    assert.equal(fromEnv?.maxTurnMinutes, 60);
    assert.equal(fromEnv?.maxTaskMinutes, 90);
    assert.equal(continuationBudget({ maxTotalSteps: 5 })?.maxTotalSteps, 5, "a flag outranks the environment");
    process.env.NEXUS_MAX_TOTAL_STEPS = "0";
    assert.throws(() => continuationBudget({}), /positive/, "an invalid operator limit is reported, not ignored");
    process.env.NEXUS_MAX_TOTAL_STEPS = "3";
    process.env.NEXUS_CONTINUATION = "0";
    assert.equal(continuationBudget({}), undefined);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test("an explicit task time limit cannot be evaded by repeatedly killing the process between checkpoints", () => {
  let data = ExecutionTracker.fresh().data;
  let now = 1_000;
  let remaining = Number.POSITIVE_INFINITY;
  let cycles = 0;
  while (remaining > 0 && cycles < 20) {
    const tracker = new ExecutionTracker(normalizeTracking(JSON.parse(JSON.stringify(data))));
    remaining = tracker.beginTaskElapsedBudget(10_000, now);
    if (remaining === 0) break;
    now += 3_000;
    tracker.checkpointTaskElapsed(now, 0); // a durable save while the work runs
    data = tracker.data; // then SIGKILL: the interval is left open
    now += 600_000; // downtime is never charged
    cycles += 1;
  }
  assert.equal(remaining, 0, "the limit trips after the checkpointed active time adds up");
  assert.equal(cycles, 4);
});

test("a symlinked nexus.toml is honoured, and a bad key names the file", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-toml-link-"));
  const previous = process.env.HOME;
  try {
    process.env.HOME = home;
    const dir = path.join(home, ".config", "nexus");
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(home, "dotfiles-nexus.toml");
    fs.writeFileSync(target, "[execution]\nmax_turns = 7\n");
    fs.symlinkSync(target, path.join(dir, "nexus.toml"));
    assert.equal(continuationBudget({})?.maxTotalSteps, 7);
    fs.writeFileSync(target, "[execution]\nmax_turn = 7\n");
    assert.throws(() => continuationBudget({}), (error: Error) => /max_turn/.test(error.message) && error.message.includes(path.join(dir, "nexus.toml")));
    fs.writeFileSync(target, "[execution\nmax_turns = ");
    assert.throws(() => continuationBudget({}), (error: Error) => error.message.includes(path.join(dir, "nexus.toml")));
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("stall tolerance per fingerprint keeps its historical default of 3", () => {
  const state = new TeamOrchestrator(buildConfig({}), { resources, independentReview: true }).plan("full", "Fix a test");
  assert.equal(state.policy.maxStallsPerFingerprint, 3);
});

test("migrating a pre-1.4.2 operation drops the old default caps and keeps operator-chosen ones", () => {
  const plan = () => JSON.parse(JSON.stringify(new TeamOrchestrator(buildConfig({}), { resources, independentReview: true }).plan("full", "Fix a test")));
  const legacyDefaults = { maxWaitMs: 12 * 60 * 60_000, maxRunsPerUnit: 25, maxTotalActiveMs: 4_320 * 60_000, maxInferenceCalls: 1_000, maxStallsPerFingerprint: 3, minWaitMs: 1_000, unknownResumeBudget: 2 };
  const old = plan();
  old.schemaVersion = 25;
  old.policy = { ...legacyDefaults };
  const migrated = migrateOperationState(old);
  for (const key of ["maxWaitMs", "maxRunsPerUnit", "maxTotalActiveMs", "maxInferenceCalls"] as const) assert.equal(migrated.policy[key], undefined, key);
  assert.equal(migrated.policy.maxStallsPerFingerprint, 3);
  assert.equal(migrated.policy.minWaitMs, 1_000);

  const chosen = plan();
  chosen.schemaVersion = 25;
  chosen.policy = { ...legacyDefaults, maxInferenceCalls: 500, maxTotalActiveMs: 60_000 };
  const kept = migrateOperationState(chosen);
  assert.equal(kept.policy.maxInferenceCalls, 500);
  assert.equal(kept.policy.maxTotalActiveMs, 60_000);
});

test("a checkpoint never charges an interval opened by a previous process", () => {
  const tracker = ExecutionTracker.fresh();
  tracker.beginTaskElapsedBudget(60_000, 1_000);
  const stale = new ExecutionTracker(normalizeTracking(JSON.parse(JSON.stringify(tracker.data))));
  stale.checkpointTaskElapsed(2 * 60 * 60_000); // two hours of downtime, default "opened by this process" bound
  assert.equal(stale.data.taskElapsedMs, 0);
  assert.equal(stale.data.taskActiveSinceMs, 1_000, "the stale marker is left for beginTaskElapsedBudget to replace");
});

test("doctor does not credit a working-directory .env for operator-only limits and attributes the new flags", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-doctor-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-doctor-cwd-"));
  const previousCwd = process.cwd();
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = home;
    fs.writeFileSync(path.join(cwd, ".env"), "NEXUS_MAX_TOTAL_STEPS=9\nNEXUS_MAX_TURN_MINUTES=9\n");
    process.chdir(cwd);
    const sources = Object.fromEntries(configSources(buildConfig({}), {}, home).map((row) => [row.key, row.source]));
    assert.doesNotMatch(sources.NEXUS_MAX_TOTAL_STEPS, /working-directory/);
    assert.doesNotMatch(sources.NEXUS_MAX_TURN_MINUTES, /working-directory/);
    const flagged = Object.fromEntries(configSources(buildConfig({ maxTurns: "3", timeLimit: "2" }), { maxTurns: "3", timeLimit: "2" }, home).map((row) => [row.key, row.source]));
    assert.equal(flagged.NEXUS_MAX_TOTAL_STEPS, "command-line flag");
    assert.equal(flagged.NEXUS_MAX_TURN_MINUTES, "command-line flag");
  } finally {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("a command-line turn limit never raises a stricter operator operation cap", () => {
  const previous = process.env.NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS;
  try {
    process.env.NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS = "60000";
    assert.equal(buildConfig({ maxTurns: "3", timeLimit: "10" }).operationPolicy?.maxTotalActiveMs, 60_000, "a looser flag cannot raise the cap");
    assert.equal(buildConfig({ maxTurns: "3", timeLimit: "0.5" }).operationPolicy?.maxTotalActiveMs, 30_000, "a tighter flag still applies");
    assert.equal(buildConfig({}).operationPolicy?.maxTotalActiveMs, 60_000, "no flag leaves the operator cap");
  } finally {
    if (previous === undefined) delete process.env.NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS;
    else process.env.NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS = previous;
  }
});

test("a dangling nexus.toml link is an error, not a silent absence of limits", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-toml-dangling-"));
  const previous = process.env.HOME;
  try {
    process.env.HOME = home;
    const dir = path.join(home, ".config", "nexus");
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(path.join(home, "missing-dotfile.toml"), path.join(dir, "nexus.toml"));
    assert.throws(() => continuationBudget({}), (error: Error) => error.message.includes(path.join(dir, "nexus.toml")));
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

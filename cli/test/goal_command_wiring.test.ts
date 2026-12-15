import assert from "node:assert/strict";
import test from "node:test";
import { executeGoalCommand, type GoalCommandDeps } from "../src/goal_command.js";
import { GOAL_USAGE } from "../src/goal_options.js";
import type { HarnessConfig } from "../src/types.js";

interface Probe {
  constructed: HarnessConfig[];
  started: string[];
  calls: Array<{ method: string; args: unknown[] }>;
  deps: GoalCommandDeps;
}

function goalResult(objective: string) {
  return { id: "goal-x", status: "COMPLETE", operation: { objective, units: [] }, reason: undefined, usage: undefined } as never;
}

function probe(): Probe {
  const p: Probe = { constructed: [], started: [], calls: [], deps: {} as GoalCommandDeps };
  p.deps = {
    createOrchestrator: (config) => {
      p.constructed.push(config);
      const record = (method: string) => (...args: unknown[]) => { p.calls.push({ method, args }); return goalResult(method); };
      return {
        start: async (objective: string) => { p.started.push(objective); return goalResult(objective); },
        list: () => { p.calls.push({ method: "list", args: [] }); return []; },
        results: record("results"),
        pause: async (...a: unknown[]) => record("pause")(...a),
        resume: async (...a: unknown[]) => record("resume")(...a),
        cancel: async (...a: unknown[]) => record("cancel")(...a),
      } as never;
    },
  };
  return p;
}

function baseConfig(patch: Partial<HarnessConfig> = {}): HarnessConfig {
  return { workspace: "/nonexistent-goal-wiring", shell: "bash", maxSteps: 4, temperature: 0, ...patch } as HarnessConfig;
}

test("a bare objective starts unchanged with an untouched config", async () => {
  const p = probe();
  const config = baseConfig();
  const out = await executeGoalCommand("  fix the parser  ", config, undefined, undefined, p.deps);
  assert.equal(out.success, true);
  assert.deepEqual(p.started, ["fix the parser"]);
  assert.equal(p.constructed[0], config, "no flag means the very same config object");
});

test("--max-turns and --time-limit keep their legacy effect", async () => {
  const p = probe();
  await executeGoalCommand("--max-turns 2 --time-limit 7.5 -- fix it", baseConfig(), undefined, undefined, p.deps);
  assert.deepEqual(p.started, ["fix it"]);
  const c = p.constructed[0];
  assert.equal(c.operationPolicy?.maxAgentRuns, 2);
  assert.equal(c.continuation?.maxTotalSteps, 2);
  assert.equal(c.continuation?.maxTurnMinutes, 7.5);
  assert.equal(c.operationPolicy?.maxTotalActiveMs, 450_000);
});

test("an invalid continuation budget still fails through assertValidContinuationBudget without starting", async () => {
  const p = probe();
  const out = await executeGoalCommand("--max-turns 5 do", baseConfig({ continuation: { maxToolInvocations: 0 } }), undefined, undefined, p.deps);
  assert.equal(out.success, false);
  assert.match(out.output, /Invalid tool invocation budget/);
  assert.equal(p.constructed.length, 0);
});

test("--max-tokens sets the cap when none is configured and only tightens a configured one", async () => {
  let p = probe();
  await executeGoalCommand("--max-tokens 5000 -- go", baseConfig(), undefined, undefined, p.deps);
  assert.equal(p.constructed[0].operationPolicy?.maxTotalTokens, 5000);

  p = probe();
  await executeGoalCommand("--max-tokens 5000 -- go", baseConfig({ operationPolicy: { maxTotalTokens: 1000 } }), undefined, undefined, p.deps);
  assert.equal(p.constructed[0].operationPolicy?.maxTotalTokens, 1000, "never raises an operator cap");

  p = probe();
  await executeGoalCommand("--max-tokens 400 -- go", baseConfig({ operationPolicy: { maxTotalTokens: 1000 } }), undefined, undefined, p.deps);
  assert.equal(p.constructed[0].operationPolicy?.maxTotalTokens, 400);
});

test("--timeout maps to maxTotalActiveMs and never loosens a stricter operator cap", async () => {
  let p = probe();
  await executeGoalCommand("--timeout 30m -- go", baseConfig(), undefined, undefined, p.deps);
  assert.equal(p.constructed[0].operationPolicy?.maxTotalActiveMs, 1_800_000);
  assert.equal(p.constructed[0].continuation?.maxTurnMinutes, 30);

  p = probe();
  await executeGoalCommand("--timeout 30m -- go", baseConfig({ operationPolicy: { maxTotalActiveMs: 600_000 }, continuation: { maxTurnMinutes: 10 } }), undefined, undefined, p.deps);
  assert.equal(p.constructed[0].operationPolicy?.maxTotalActiveMs, 600_000);
  assert.equal(p.constructed[0].continuation?.maxTurnMinutes, 10);

  p = probe();
  await executeGoalCommand("--timeout 5m -- go", baseConfig({ operationPolicy: { maxTotalActiveMs: 600_000 }, continuation: { maxTurnMinutes: 10 } }), undefined, undefined, p.deps);
  assert.equal(p.constructed[0].operationPolicy?.maxTotalActiveMs, 300_000, "the flag wins when it is stricter");
  assert.equal(p.constructed[0].continuation?.maxTurnMinutes, 5);
});

test("--verify and --check-timeout are rejected honestly and never start a goal", async () => {
  for (const line of ['--verify "npm test" -- go', "--check-timeout 3m -- go", '--verify x --max-turns 2 -- go']) {
    const p = probe();
    const out = await executeGoalCommand(line, baseConfig(), undefined, undefined, p.deps);
    assert.equal(out.success, false, line);
    assert.match(out.output, /--verify and --check-timeout are not yet supported/, line);
    assert.equal(p.constructed.length, 0, line);
    assert.equal(p.started.length, 0, line);
  }
});

test("usage lists every option and the separator, for the empty command and the shared constant", async () => {
  const p = probe();
  const out = await executeGoalCommand("   ", baseConfig(), undefined, undefined, p.deps);
  assert.equal(out.success, false);
  assert.equal(out.output, GOAL_USAGE);
  for (const token of ["--verify", "--max-turns", "--max-tokens", "--timeout", "--check-timeout", "--time-limit", "[--]"]) {
    assert.ok(out.output.includes(token), token);
  }
  assert.equal(p.constructed.length, 0);
});

test("subcommand arity messages are unchanged and never construct an orchestrator", async () => {
  const table: Array<[string, string]> = [
    ["list extra", "Usage: /goal list"],
    ["status a b", "Usage: /goal status [id]"],
    ["evidence a b", "Usage: /goal evidence [id]"],
    ["show", "Usage: /goal show <id>"],
    ["show a b", "Usage: /goal show <id>"],
    ["pause a b", "Usage: /goal pause [id]"],
    ["resume a b", "Usage: /goal resume [id]"],
    ["cancel a b", "Usage: /goal cancel [id]"],
    ["requirements a b c", "Usage: /goal requirements [goal-id [unit-id]]"],
    ["requirements accept g", "Usage: /goal requirements accept <goal-id> <requirement-id> [<unit-id>]"],
    ["requirements descope g r", "Usage: /goal requirements descope <goal-id> <requirement-id> <reason>"],
  ];
  for (const [line, message] of table) {
    const p = probe();
    const out = await executeGoalCommand(line, baseConfig(), undefined, undefined, p.deps);
    assert.deepEqual(out, { success: false, output: message }, line);
    assert.equal(p.constructed.length, 0, line);
  }
});

test("subcommands dispatch with their operands", async () => {
  let p = probe();
  const listed = await executeGoalCommand("list", baseConfig(), undefined, undefined, p.deps);
  assert.deepEqual(listed, { success: true, output: "No goals in this workspace." });
  p = probe();
  await executeGoalCommand("status goal-1", baseConfig(), undefined, undefined, p.deps);
  assert.deepEqual(p.calls.map((c) => [c.method, c.args]), [["results", ["goal-1"]]]);
  p = probe();
  await executeGoalCommand("CANCEL goal-2", baseConfig(), undefined, undefined, p.deps);
  assert.deepEqual(p.calls.map((c) => [c.method, c.args]), [["cancel", ["goal-2"]]]);
});

test("flags before a subcommand error, and `--` makes the word an objective", async () => {
  let p = probe();
  const out = await executeGoalCommand("--max-turns 3 status x", baseConfig(), undefined, undefined, p.deps);
  assert.equal(out.success, false);
  assert.match(out.output, /Options cannot be combined with \/goal status/);
  assert.equal(p.constructed.length, 0);
  p = probe();
  await executeGoalCommand("--max-turns 3 -- status x", baseConfig(), undefined, undefined, p.deps);
  assert.deepEqual(p.started, ["status x"]);
});

test("parser errors surface as failures and never start a goal", async () => {
  for (const line of ["--wat x", "--max-turns", "--max-turns 0 go", "--timeout 5 go", "--max-turns 2 --max-turns 3 go"]) {
    const p = probe();
    const out = await executeGoalCommand(line, baseConfig(), undefined, undefined, p.deps);
    assert.equal(out.success, false, line);
    assert.match(out.output, /--wat|requires a value|must be|only once|positive integer|Unknown|Expected/i, line);
    assert.equal(p.constructed.length, 0, line);
  }
});

test("review: an explicit --check-timeout equal to the default is still refused", async () => {
  for (const line of ["--check-timeout 5m -- go", "--check-timeout 300s -- go", "--check-timeout=5m --max-turns 2 go"]) {
    const p = probe();
    const out = await executeGoalCommand(line, baseConfig(), undefined, undefined, p.deps);
    assert.equal(out.success, false, line);
    assert.match(out.output, /not yet supported/, line);
    assert.equal(p.constructed.length, 0, line);
  }
});

test("review: a mistyped subcommand with a flag never starts a goal", async () => {
  for (const line of ["--timeout 5m cancel g1", "--max-tokens 9 pause g", "--timeout 1h status"]) {
    const p = probe();
    const out = await executeGoalCommand(line, baseConfig(), undefined, undefined, p.deps);
    assert.equal(out.success, false, line);
    assert.equal(p.started.length, 0, line);
    assert.equal(p.constructed.length, 0, line);
  }
});

test("review: --timeout never leaves a per-turn cap looser than the total cap", async () => {
  const p = probe();
  await executeGoalCommand("--timeout 30m -- go", baseConfig({ operationPolicy: { maxTotalActiveMs: 600_000 } }), undefined, undefined, p.deps);
  assert.equal(p.constructed[0].operationPolicy?.maxTotalActiveMs, 600_000);
  assert.equal(p.constructed[0].continuation?.maxTurnMinutes, 10, "derived from the binding total, not the looser flag");
  const q = probe();
  await executeGoalCommand("--timeout 90s -- go", baseConfig(), undefined, undefined, q.deps);
  assert.equal(q.constructed[0].operationPolicy?.maxTotalActiveMs, 90_000);
  assert.equal(q.constructed[0].continuation?.maxTurnMinutes, 1.5);
});

test("review: usage marks the options that are parsed but not yet runnable", () => {
  assert.match(GOAL_USAGE, /--verify[^\n]*not yet supported|not yet supported[^\n]*--verify/i);
});

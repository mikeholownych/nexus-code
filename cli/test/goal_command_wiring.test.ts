import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { executeGoalCommand, type GoalCommandDeps } from "../src/goal_command.js";
import { GOAL_USAGE, type GoalStartOptions } from "../src/goal_options.js";
import { GoalOrchestrator, type GoalRunnerOptions } from "../src/goal.js";
import { OperationStore, type WorkUnitExecutor } from "../src/core/operation_runner.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import { projectGoal, type GoalRecord } from "../src/goal_reducer.js";
import { processStartTicks } from "../src/core/process_identity.js";
import { InformationFlowBoundary } from "../src/core/egress.js";
import { staleDriver } from "../src/core/driver_identity.js";
import { verificationMaterialDigest } from "../src/core/operation_verification_material.js";
import { TeamOrchestrator } from "../src/team.js";
import type { GoalRunCommandRequest } from "../src/goal_verification.js";
import type { ExecutionResult, HarnessConfig } from "../src/types.js";

interface Probe {
  constructed: HarnessConfig[];
  started: string[];
  startOptions: Array<GoalStartOptions | undefined>;
  calls: Array<{ method: string; args: unknown[] }>;
  deps: GoalCommandDeps;
}

function goalResult(objective: string) {
  return { id: "goal-x", status: "COMPLETE", operation: { objective, units: [] }, reason: undefined, usage: undefined } as never;
}

function probe(): Probe {
  const p: Probe = { constructed: [], started: [], startOptions: [], calls: [], deps: {} as GoalCommandDeps };
  p.deps = {
    createOrchestrator: (config) => {
      p.constructed.push(config);
      const record = (method: string) => (...args: unknown[]) => { p.calls.push({ method, args }); return goalResult(method); };
      return {
        start: async (objective: string, options?: GoalStartOptions) => { p.started.push(objective); p.startOptions.push(options); return goalResult(objective); },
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

test("--verify and --check-timeout are forwarded to the goal orchestrator", async () => {
  const p = probe();
  const out = await executeGoalCommand('--verify "npm test" --verify "npm run build" --check-timeout 2m --max-turns 2 -- fix it', baseConfig(), undefined, undefined, p.deps);
  assert.equal(out.success, true);
  assert.deepEqual(p.started, ["fix it"]);
  assert.deepEqual(p.startOptions[0], {
    verify: ["npm test", "npm run build"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true, maxTurns: 2,
  });
  assert.equal(p.constructed[0].operationPolicy?.maxAgentRuns, 2);
});

test("--check-timeout without --verify is still refused honestly and never starts a goal", async () => {
  for (const line of ["--check-timeout 3m -- go", "--check-timeout 5m -- go"]) {
    const p = probe();
    const out = await executeGoalCommand(line, baseConfig(), undefined, undefined, p.deps);
    assert.equal(out.success, false, line);
    assert.match(out.output, /--check-timeout requires at least one --verify/, line);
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

test("review: an explicit --check-timeout equal to the default is still refused without --verify", async () => {
  for (const line of ["--check-timeout 5m -- go", "--check-timeout 300s -- go", "--check-timeout=5m --max-turns 2 go"]) {
    const p = probe();
    const out = await executeGoalCommand(line, baseConfig(), undefined, undefined, p.deps);
    assert.equal(out.success, false, line);
    assert.match(out.output, /--check-timeout requires at least one --verify/, line);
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

test("review: usage documents verified goals and the check-timeout prerequisite", () => {
  assert.match(GOAL_USAGE, /--verify <command>/);
  assert.match(GOAL_USAGE, /--check-timeout requires at least one --verify/);
  assert.doesNotMatch(GOAL_USAGE, /not yet supported/i);
});

// ---------------------------------------------------------------- GOAL1 live wiring

const H = (c: string) => c.repeat(64);
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const nodeReport = (passed: number, failed = 0) =>
  `ℹ tests ${passed + failed}\nℹ suites 0\nℹ pass ${passed}\nℹ fail ${failed}\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n`;

const HIGH_ENTROPY_PARENT = "aZ7mK2pQ9x-V4nR8cT1yB6hW3";

function makeGoalRepo(parent: string = os.tmpdir()): string {
  const repo = fs.mkdtempSync(path.join(parent, "nexus-goal-wiring-repo-"));
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "fixture"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
  return repo;
}

function capture(text: string) {
  const bytes = Buffer.from(text, "utf8");
  return {
    byte_count: bytes.length,
    sha256: bytes.length ? createHash("sha256").update(bytes).digest("hex") : EMPTY_SHA,
    end: "eof",
    capture_truncated: false,
    omitted_bytes: 0,
    marker_offset: null,
    decode_error: false,
  };
}

function commandResult(stdout: string, exitCode: number, timedOut = false): ExecutionResult {
  return {
    success: true,
    output: JSON.stringify({
      command: "npm test",
      shell: "bash",
      exit_code: timedOut ? null : exitCode,
      stdout,
      stderr: "",
      duration_ms: 5,
      timed_out: timedOut,
      cancelled: false,
      streams: { stdout: capture(stdout), stderr: capture("") },
    }),
  };
}

const resource = (id: string, model: string, rank: number): ResourceDescriptor => ({
  id,
  provider: "fixture",
  endpoint: `http://127.0.0.1:${id === "a" ? 1 : 2}/v1`,
  model,
  capabilities: ["tools"],
  qualifications: ["research", "architecture", "implementation", "verification", "review"],
  maxConcurrentUnits: 1,
  rank,
});

function wiringFixture(options: { highEntropyParent?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-goal-wiring-"));
  const parent = options.highEntropyParent ? path.join(root, HIGH_ENTROPY_PARENT) : os.tmpdir();
  if (options.highEntropyParent) fs.mkdirSync(parent);
  const workspace = makeGoalRepo(parent);
  const stateDir = path.join(root, "tasks");
  const config: HarnessConfig = {
    endpoint: "http://127.0.0.1:1/v1", model: "model-a", maxSteps: 4, temperature: 0,
    workspace, shell: "bash", sandbox: "bwrap",
  };
  const store = new OperationStore(workspace, stateDir);
  const resources = [resource("a", "model-a", 0), resource("b", "model-b", 1)];
  return {
    workspace, store, config, resources,
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    },
  };
}

function wiringExecutor(
  workspace: string,
  onImplement: (ctx: { operationId: string }) => Promise<void> | void = () => {},
  options: { reviewModels?: (implementModel: string) => string[]; failReview?: boolean; throwImplement?: string; clearImplementerModels?: boolean } = {},
) {
  const calls: string[] = [];
  const implementModels: string[] = [];
  const executor: WorkUnitExecutor = {
    async run(unit, resource, ctx) {
      calls.push(unit.id);
      if (unit.id === "implement") {
        implementModels.push(resource.model);
        await onImplement(ctx);
        if (options.throwImplement) throw new Error(options.throwImplement);
        fs.writeFileSync(path.join(workspace, "base.txt"), `changed-${calls.length}\n`);
        if (options.clearImplementerModels) unit.modelsUsed = [];
        return { kind: "completed", summary: "implemented the change", outcome: "COMPLETED" };
      }
      if (unit.id === "verify") throw new Error("model verifier must not run for a verified goal");
      if (unit.id === "review") {
        if (options.reviewModels) unit.modelsUsed = options.reviewModels(implementModels[implementModels.length - 1] ?? "model-a");
        if (options.failReview) return { kind: "failed", cause: "EXECUTION_FAILED", reason: "review rejected", question: "retry?", options: [{ label: "retry", action: { kind: "retry" } }] };
        return { kind: "completed", summary: "ACCEPT: verified candidate", outcome: "VERIFIED" };
      }
      return { kind: "completed", summary: `${unit.id} complete`, outcome: "COMPLETED" };
    },
  };
  return { calls, implementModels, executor };
}

function orchestratorOptions(f: ReturnType<typeof wiringFixture>, executor: WorkUnitExecutor, runCommand: (request: GoalRunCommandRequest) => Promise<ExecutionResult>, extra: Partial<GoalRunnerOptions> = {}): GoalRunnerOptions {
  return { store: f.store, executor, resources: f.resources, maxInProcessWaitMs: 10_000, runCommand, ...extra };
}

test("GOAL1 live wiring: --verify runs the deterministic plan, journals before dispatch, gates independent review and seals COMPLETE", async () => {
  const f = wiringFixture();
  const requests: GoalRunCommandRequest[] = [];
  const runCommand = async (request: GoalRunCommandRequest) => {
    requests.push(request);
    return commandResult(nodeReport(1), 0);
  };
  const journalSeen: Array<{ phase: string; status: string; dispatchIntent: boolean | undefined }> = [];
  const { calls, executor } = wiringExecutor(f.workspace, (ctx) => {
    const saved = f.store.loadGoalJournal(ctx.operationId);
    assert.ok(saved, "journal is durable before implementation dispatch");
    assert.equal(saved.phase, "IMPLEMENT");
    assert.equal(saved.status, "ACTIVE");
    assert.equal(saved.turnsUsed, 1);
    assert.equal(saved.activeAttempt?.status, "DISPATCHED");
    assert.equal(saved.activeAttempt?.dispatchIntent, true);
    journalSeen.push({ phase: saved.phase, status: saved.status, dispatchIntent: saved.activeAttempt?.dispatchIntent });
  });
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, runCommand));
    const result = await orchestrator.start("Implement the verified feature", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    const units = result.operation.units.map((unit) => `${unit.id}:${unit.status}:${unit.blocked?.reason ?? unit.result?.summary ?? ""}`).join(" | ");
    assert.equal(result.status, "COMPLETE", `${result.reason ?? ""} | ${units} | journal=${result.journal?.phase}/${result.journal?.status}/${result.journal?.activeAttempt?.status ?? "-"}`);
    assert.equal(result.journal?.phase, "SETTLED");
    assert.equal(result.journal?.status, "SETTLED");
    assert.equal(projectGoal(result.journal!).goalStatus, "COMPLETE");
    assert.equal(result.ledger?.requirements.every((requirement) => requirement.status === "verified"), true);
    assert.deepEqual(journalSeen, [{ phase: "IMPLEMENT", status: "ACTIVE", dispatchIntent: true }]);
    assert.equal(calls.includes("verify"), false, "model verify unit is never evaluated");
    assert.equal(calls.includes("review"), true, "independent review ran after deterministic checks");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.command, "npm test");
    assert.equal(requests[0]!.timeout_secs, 120, "check timeout flag bounds each deterministic command");
    assert.equal(requests[0]!.capture_streams, true);
    const persisted = f.store.loadGoalJournal(result.id)!;
    assert.equal(persisted.lastCheck?.outcome, "PASSED");
    assert.equal(persisted.review.state, "PASSED");
    assert.equal(persisted.seal?.receiptDigest?.length, 64);
  } finally {
    f.cleanup();
  }
});

test("GOAL1 live wiring: high-entropy workspace roots survive journal persistence protection", async () => {
  const f = wiringFixture({ highEntropyParent: true });
  const { executor } = wiringExecutor(f.workspace);
  try {
    assert.ok(InformationFlowBoundary.getGlobalInstance().classifyText(HIGH_ENTROPY_PARENT).length > 0,
      "fixture parent is classified as high entropy");
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => commandResult(nodeReport(1), 0)));
    const result = await orchestrator.start("Keep the verified journal under a high-entropy root", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "COMPLETE", result.reason);
    const root = fs.realpathSync(f.workspace);
    assert.equal(result.journal?.contract.worktree.worktreeRoot, root);
    const onDisk = fs.readFileSync(path.join(f.store.manager.getBaseDir(), `${result.id}.json`), "utf8");
    assert.ok(onDisk.includes(HIGH_ENTROPY_PARENT), "validated worktree root is persisted verbatim");
    const reloaded = f.store.loadGoalJournal(result.id);
    assert.equal(reloaded?.contract.worktree.worktreeRoot, root);
    assert.equal(reloaded?.candidate?.worktreeRoot, root);
    assert.equal(reloaded?.attempts[0]?.candidate?.worktreeRoot, root);
  } finally {
    f.cleanup();
  }
});

test("driver identity: a fresh plan carrying this process's unproven admission stamp is still undriven", () => {
  const f = wiringFixture();
  try {
    const operation = new TeamOrchestrator(f.config, {
      id: "goal-unproven-admission", independentReview: true, resources: f.resources,
    }).plan("full", "Check admission driver identity");
    operation.status = "RUNNING";
    operation.activePid = process.pid;
    operation.activeHost = os.hostname();
    assert.equal(staleDriver(operation), undefined, "no unit has run yet, so admission may start its first driver");
    operation.units[0].runs = 1;
    assert.equal(staleDriver(operation)?.cause, "identity_unknown", "once work started, an unproven driver identity is stale");
  } finally {
    f.cleanup();
  }
});

test("verification material digest: path fallback matches Linux descriptor traversal", () => {
  const f = wiringFixture();
  try {
    fs.mkdirSync(path.join(f.workspace, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(f.workspace, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    fs.symlinkSync("index.js", path.join(f.workspace, "node_modules", "pkg", "link.js"));
    fs.writeFileSync(path.join(f.workspace, "package.json"), "{\"name\":\"fixture\"}\n");
    const checks = [{ id: "check-1", purpose: "check-1", command: "npm test", requirement: "required" as const, cwd: ".", timeoutMs: 120_000 }];
    const descriptor = verificationMaterialDigest(f.workspace, checks);
    assert.equal(verificationMaterialDigest(f.workspace, checks, { forcePathTraversal: true }), descriptor);
    assert.match(descriptor, /^[0-9a-f]{64}$/);
  } finally {
    f.cleanup();
  }
});

test("GOAL1 live wiring: failed deterministic checks stop before review and never seal", async () => {
  const f = wiringFixture();
  const { calls, executor } = wiringExecutor(f.workspace);
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => commandResult(nodeReport(0, 1), 1)));
    const result = await orchestrator.start("Reject a failed deterministic check", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.notEqual(result.status, "COMPLETE");
    assert.equal(result.journal?.lastCheck?.outcome, "FAILED");
    assert.equal(result.journal?.review.state, "NOT_STARTED");
    assert.equal(result.journal?.seal, null);
    assert.equal(calls.includes("verify"), false, "model verify is never evaluated");
    assert.equal(calls.includes("review"), false, "review has zero evaluator calls after a failed check");
  } finally {
    f.cleanup();
  }
});

test("GOAL1 live wiring: checks that time out with --check-timeout block review and seal", async () => {
  const f = wiringFixture();
  const requests: GoalRunCommandRequest[] = [];
  const { calls, executor } = wiringExecutor(f.workspace);
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async (request) => {
      requests.push(request);
      return commandResult("partial output\n", 1, true);
    }));
    const result = await orchestrator.start("Reject a timed out deterministic check", {
      verify: ["npm test"], checkTimeoutMs: 90_000, checkTimeoutExplicit: true,
    });
    assert.equal(requests[0]!.timeout_secs, 90);
    assert.notEqual(result.status, "COMPLETE");
    assert.equal(result.journal?.lastCheck?.outcome, "INCOMPLETE");
    assert.equal(result.journal?.lastCheck?.failureKind, "TIMEOUT");
    assert.equal(result.journal?.seal, null);
    assert.equal(calls.includes("review"), false);
  } finally {
    f.cleanup();
  }
});

test("GOAL1 live wiring: a non-independent reviewer blocks the journal before seal", async () => {
  const f = wiringFixture();
  const { calls, executor } = wiringExecutor(f.workspace, () => {}, { reviewModels: (implementModel) => [implementModel] });
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => commandResult(nodeReport(1), 0)));
    const result = await orchestrator.start("Require an independent reviewer", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "BLOCKED");
    assert.match(result.reason ?? "", /GOAL1 journal: .*independent|GOAL1 journal: REVIEW_INSUFFICIENT/i);
    assert.equal(result.journal?.status, "BLOCKED");
    assert.equal(result.journal?.review.state, "BLOCKED");
    assert.equal(result.journal?.pendingDecision?.reason, "REVIEW_INSUFFICIENT");
    assert.equal(result.journal?.seal, null);
    assert.equal(result.journal?.lastCheck?.outcome, "PASSED");
    assert.equal(calls.includes("review"), true);
  } finally {
    f.cleanup();
  }
});

test("GOAL1 live wiring: coverage and authority admission reject hard requirements before dispatch", async () => {
  const f = wiringFixture();
  const { calls, executor } = wiringExecutor(f.workspace);
  try {
    const objective = "1. Invariant: Keep API stable [verify: npm test]\n2. Add the feature";
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => commandResult(nodeReport(1), 0)));
    await assert.rejects(
      orchestrator.start(objective, { verify: ["npm run build"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true }),
      /HARD_REQUIREMENT_UNBOUND|CHECK_COVERS_NO_REQUIREMENT/,
    );
    assert.deepEqual(calls, []);
    assert.equal(f.store.list().some((operation) => operation.id.startsWith("goal-")), false);

    const profileOrchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => commandResult(nodeReport(1), 0), {
      verificationAuthority: "approved-profile", verificationProfileDigest: H("8"),
    }));
    await assert.rejects(
      profileOrchestrator.start(objective, { verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true }),
      /HARD_REQUIREMENT_UNBOUND/,
    );
    assert.deepEqual(calls, []);
  } finally {
    f.cleanup();
  }
});

test("GOAL1 live wiring: no inner dispatch occurs when the dispatch journal write fails, and the reserved attempt survives", async () => {
  const f = wiringFixture();
  const { calls, executor } = wiringExecutor(f.workspace);
  const original = f.store.saveGoalJournal.bind(f.store);
  let intercepted = false;
  let operationId = "";
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => commandResult(nodeReport(1), 0)));
    f.store.saveGoalJournal = (id, journal) => {
      if (journal.activeAttempt?.status === "DISPATCHED") {
        intercepted = true;
        operationId = id;
        throw new Error("simulated journal failure before dispatch");
      }
      return original(id, journal);
    };
    const result = await orchestrator.start("Protect dispatch with a durable journal", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(intercepted, true);
    assert.equal(calls.includes("implement"), false, "implementation must not run before dispatch intent is durable");
    assert.notEqual(result.status, "COMPLETE");
    const saved = f.store.loadGoalJournal(operationId);
    assert.equal(saved?.turnsUsed, 1, "reserved attempt record is not lost");
    assert.equal(saved?.activeAttempt?.status, "RESERVED");
    assert.equal(saved?.activeAttempt?.dispatchIntent, false);
  } finally {
    f.store.saveGoalJournal = original;
    f.cleanup();
  }
});

test("GOAL1 live wiring: a dispatched attempt without a durable outcome is reconciled on resume, never redispatched", async () => {
  const f = wiringFixture();
  const seen: GoalRecord[] = [];
  const { calls, executor } = wiringExecutor(f.workspace, (ctx) => {
    const saved = f.store.loadGoalJournal(ctx.operationId);
    assert.equal(saved?.activeAttempt?.status, "DISPATCHED");
    seen.push(saved!);
  }, { throwImplement: "simulated process death after dispatch" });
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => commandResult(nodeReport(1), 0)));
    const result = await orchestrator.start("Recover a dispatched attempt without an outcome", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(seen.length, 1);
    assert.equal(result.journal?.activeAttempt?.status, "DISPATCHED", "dispatched attempt stays in the durable journal");
    assert.notEqual(result.status, "COMPLETE");

    const resumedCalls: string[] = [];
    const resumedExecutor: WorkUnitExecutor = {
      async run(unit) { resumedCalls.push(unit.id); return { kind: "completed", summary: "should not run", outcome: "COMPLETED" }; },
    };
    const resumedOrchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, resumedExecutor, async () => commandResult(nodeReport(1), 0)));
    // While another live driver holds the lock, resume returns a read-only view and never mutates the journal.
    const holder = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    try {
      assert.ok(holder.pid);
      const lockPath = path.join(f.store.manager.getBaseDir(), `${result.id}.lock`);
      fs.writeFileSync(lockPath, JSON.stringify({
        pid: holder.pid, host: os.hostname(), at: new Date().toISOString(), startTicks: processStartTicks(holder.pid),
      }));
      const locked = await resumedOrchestrator.resume(result.id);
      assert.match(locked.reason ?? "", /Driven by pid .*read-only view/);
      assert.equal(locked.journal?.status, "ACTIVE");
      assert.equal(locked.journal?.pendingDecision, null);
      assert.equal(locked.journal?.activeAttempt?.status, "DISPATCHED");
      fs.unlinkSync(lockPath);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) {
        const exited = new Promise<void>((resolve) => holder.once("exit", () => resolve()));
        holder.kill("SIGKILL");
        await exited;
      }
    }
    const resumed = await resumedOrchestrator.resume(result.id);
    assert.equal(resumed.status, "BLOCKED");
    assert.match(resumed.reason ?? "", /GOAL1 journal: .*dispatched without a durable outcome/i);
    assert.equal(resumed.journal?.status, "BLOCKED");
    assert.equal(resumed.journal?.pendingDecision?.reason.includes("dispatched without a durable outcome"), true);
    assert.equal(resumed.journal?.pendingDecision?.decisionId, "reconcile-turn-1", "decision id stays stable and below the persistence entropy threshold");
    assert.equal(resumed.journal?.activeAttempt?.status, "DISPATCHED");
    assert.deepEqual(resumedCalls, [], "an uncertain dispatched attempt is not blindly repeated");
  } finally {
    f.cleanup();
  }
});

test("GOAL1 live wiring: empty implementer model identity fails closed as non-independent", async () => {
  const f = wiringFixture();
  const { executor } = wiringExecutor(f.workspace, () => {}, { clearImplementerModels: true });
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => commandResult(nodeReport(1), 0)));
    const result = await orchestrator.start("Fail closed without implementer model identity", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.journal?.review.state, "BLOCKED");
    assert.equal(result.journal?.pendingDecision?.reason, "REVIEW_INSUFFICIENT");
    assert.equal(result.journal?.seal, null);
  } finally {
    f.cleanup();
  }
});

test("GOAL1 live wiring: a failed atomic seal write leaves requirements unpromoted and the journal unsealed", async () => {
  const f = wiringFixture();
  const { executor } = wiringExecutor(f.workspace);
  const original = f.store.saveGoalSeal.bind(f.store);
  let attempted = false;
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => commandResult(nodeReport(1), 0)));
    f.store.saveGoalSeal = () => {
      attempted = true;
      throw new Error("simulated atomic seal failure");
    };
    const result = await orchestrator.start("Do not promote requirements before seal commits", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(attempted, true);
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.journal?.phase, "EVALUATE");
    assert.equal(result.journal?.status, "ACTIVE");
    assert.equal(result.journal?.seal, null);
    const persisted = f.store.manager.loadTaskState(result.id, f.workspace);
    assert.equal(persisted.objective?.requirements.every((requirement) => requirement.status === "open"), true, "no requirement is promoted without a committed seal");
    const persistedJournal = f.store.loadGoalJournal(result.id);
    assert.equal(persistedJournal?.phase, "EVALUATE");
    assert.equal(persistedJournal?.seal, null);
  } finally {
    f.store.saveGoalSeal = original;
    f.cleanup();
  }
});

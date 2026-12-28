import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultSessionsDir } from "../src/session.js";
import { executeGoalCommand, type GoalCommandDeps } from "../src/goal_command.js";
import { GOAL_USAGE, type GoalStartOptions } from "../src/goal_options.js";
import { GoalOrchestrator, type GoalRunnerOptions } from "../src/goal.js";
import { OperationStore, type WorkUnitExecutor } from "../src/core/operation_runner.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import type { InferenceFailure } from "../src/core/turn.js";
import { projectGoal, type GoalContract, type GoalRecord } from "../src/goal_reducer.js";
import { processStartTicks } from "../src/core/process_identity.js";
import { InformationFlowBoundary } from "../src/core/egress.js";
import { staleDriver } from "../src/core/driver_identity.js";
import { verificationMaterialDigest } from "../src/core/operation_verification_material.js";
import { TeamOrchestrator } from "../src/team.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { createLedger } from "../src/core/objective.js";
import { readRegistry, updateRegistry } from "../src/worktrunk/registry.js";
import { authenticatedProof } from "../src/worktrunk/verification.js";
import { admitVerifiedGoal, captureGoalSnapshot, currentGoalReceipt } from "../src/goal_runtime.js";
import {
  normalizeGoalDiagnosticText,
  buildGoalFailureSignature,
  buildGoalProgressCandidate,
  captureGoalProgressBaseline,
  computeGoalProgressDelta,
  createGoalProgressState,
  evaluateGoalProgress,
  prepareGoalPromptProjection,
  type GoalFailureSignature,
  type GoalProgressAttempt,
  type GoalProgressCandidate,
  type GoalProgressDelta,
  type GoalProgressState,
} from "../src/core/goal_progress.js";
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
    ["resume a b", "Usage: /goal resume [id] [--retry | --rebaseline]"],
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
  for (const [line, args] of [
    ["resume goal-3", ["goal-3", {}]],
    ["resume goal-3 --retry", ["goal-3", { retry: true }]],
    ["resume --rebaseline goal-3", ["goal-3", { rebaseline: true }]],
    ["resume --retry", [undefined, { retry: true }]],
  ] as const) {
    p = probe();
    await executeGoalCommand(line, baseConfig(), undefined, undefined, p.deps);
    assert.deepEqual(p.calls.map((c) => [c.method, c.args]), [["resume", args]], line);
  }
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
  const linked = repo + "-linked";
  execFileSync("git", ["worktree", "add", "-q", "-b", "fixture-goal", linked], { cwd: repo });
  return linked;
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
      fs.rmSync(workspace.slice(0, -"-linked".length), { recursive: true, force: true });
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
  const journalDir = path.join(defaultSessionsDir(), "hunk-feedback");
  fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  const journalPath = path.join(journalDir, createHash("sha256").update(fs.realpathSync(f.workspace)).digest("hex") + ".json");
  fs.writeFileSync(journalPath, JSON.stringify({ version: 1, workspace: fs.realpathSync(f.workspace), feedback: [], edits: [], epoch: "fixture-epoch" }), { mode: 0o600 });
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
    assert.ok(result.ledger);
    assert.equal(currentGoalReceipt(f.workspace, persisted, result.ledger), true);
    const changedLedger = structuredClone(result.ledger);
    changedLedger.requirements[0]!.text += " changed";
    assert.equal(currentGoalReceipt(f.workspace, persisted, changedLedger), false, "changed scope cannot reuse the signed receipt");
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as { qualifiedEpoch?: string };
    assert.equal(journal.qualifiedEpoch, "fixture-epoch");
    delete journal.qualifiedEpoch; // Simulate a crash after the seal was persisted.
    fs.writeFileSync(journalPath, JSON.stringify(journal));
    assert.equal(currentGoalReceipt(f.workspace, persisted, result.ledger), false);
    const file = path.join(f.workspace, "base.txt");
    const exact = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "changed after seal\n");
    const status = () => executeGoalCommand(`status ${result.id}`, f.config, undefined, undefined, { createOrchestrator: () => orchestrator });
    const drifted = await status();
    assert.equal(drifted.success, false, "a completed goal whose receipt no longer matches is not reported as success");
    assert.match(drifted.output, /Historical completion is recorded/);
    await orchestrator.resume(result.id);
    assert.equal(JSON.parse(fs.readFileSync(journalPath, "utf8")).qualifiedEpoch, undefined, "drift cannot qualify");
    fs.writeFileSync(file, exact);
    const callCount = calls.length;
    await orchestrator.resume(result.id);
    assert.equal(calls.length, callCount, "recovery must not redispatch");
    assert.equal(currentGoalReceipt(f.workspace, persisted, result.ledger), true);
    assert.equal((await status()).success, true);
  } finally {
    fs.rmSync(journalPath, { force: true });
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

/** A committed rule in the goal's worktree that requires a check for base.txt, in a workspace whose rules are trusted. */
function addGoalRule(workspace: string): string {
  const file = path.join(workspace, ".nexus", "rules", "20-tests.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "---\npaths: [\"base.txt\"]\nstage: test\nverify: [\"npm run lint\"]\n---\nLint every change.\n");
  execFileSync("git", ["add", "-f", "."], { cwd: workspace });
  execFileSync("git", ["commit", "-qm", "rules"], { cwd: workspace });
  setWorkspaceTrusted(workspace, true);
  return file;
}

test("RULES3 goal: a rule's check runs after the operator's checks and its proof is signed into the seal", async () => {
  const f = wiringFixture();
  try {
    const rule = addGoalRule(f.workspace);
    const requests: string[] = [];
    const { executor } = wiringExecutor(f.workspace);
    const result = await new GoalOrchestrator({ ...f.config, approvalMode: "auto" }, orchestratorOptions(f, executor, async (request) => {
      requests.push(request.command);
      return commandResult(nodeReport(1), 0);
    })).start("Change the base file", { verify: ["npm test"], maxTurns: 1 });
    assert.equal(result.status, "COMPLETE", result.reason);
    assert.deepEqual(requests, ["npm test", "npm run lint"]);
    const record = f.store.loadGoalJournal(result.id)!;
    const proof = () => authenticatedProof(f.workspace)?.checks.map((check) => [check.command, check.obligations.length]);
    assert.deepEqual(proof(), [["npm test", 1], ["npm run lint", 1]], "the proof lists the check only the rule asked for");
    assert.match(record.lastCheck?.rules ?? "", /^rules-v1:test:/);
    assert.equal(currentGoalReceipt(f.workspace, record, result.ledger), true);
    const forged = structuredClone(record);
    delete forged.lastCheck!.rules;
    assert.equal(currentGoalReceipt(f.workspace, forged, result.ledger), false, "the proof cannot be removed from the journal");
    // An ignored local rule leaves the Git tree unchanged and still makes the proof out of date.
    fs.appendFileSync(path.join(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: f.workspace, encoding: "utf8" }).trim(), "info", "exclude"), "\n90-local.md\n");
    const local = path.join(path.dirname(rule), "90-local.md");
    fs.writeFileSync(local, "---\nverify: [\"npm run extra\"]\n---\nExtra.\n");
    assert.equal(currentGoalReceipt(f.workspace, record, result.ledger), false);
    fs.rmSync(local);
    assert.equal(currentGoalReceipt(f.workspace, record, result.ledger), true);
  } finally { f.cleanup(); }
});

test("RULES3 goal: a failing or unapproved rule check never reaches review or a seal", async () => {
  for (const approvalMode of ["auto", "review"] as const) {
    const f = wiringFixture();
    try {
      addGoalRule(f.workspace);
      const requests: string[] = [];
      const { calls, executor } = wiringExecutor(f.workspace);
      const result = await new GoalOrchestrator({ ...f.config, approvalMode }, orchestratorOptions(f, executor, async (request) => {
        requests.push(request.command);
        return request.command === "npm test" ? commandResult(nodeReport(1), 0) : commandResult("lint error", 1);
      })).start("Change the base file", { verify: ["npm test"] });
      assert.notEqual(result.status, "COMPLETE");
      assert.equal(calls.includes("review"), false);
      const record = f.store.loadGoalJournal(result.id)!;
      assert.equal(record.seal, null);
      assert.equal(record.lastCheck?.outcome, approvalMode === "auto" ? "FAILED" : "INCOMPLETE");
      assert.deepEqual(requests.slice(0, 2), approvalMode === "auto" ? ["npm test", "npm run lint"] : [], "an unapproved command never runs");
      if (approvalMode === "review") assert.equal(record.lastCheck?.failureKind, "RULE_CHECK_UNAPPROVED");
    } finally { f.cleanup(); }
  }
});

test("RULES3 goal: a command rule that forbids or asks about a rule's command stops it in auto mode", async () => {
  const previousHome = process.env.HOME;
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-goal-home-")));
  const file = path.join(home, ".config/nexus/command_rules.json");
  process.env.HOME = home;
  try {
    for (const decision of ["forbidden", "prompt"]) {
      const f = wiringFixture();
      try {
        addGoalRule(f.workspace);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ version: 1, rules: [{ prefix: ["npm", "run", "lint"], decision, match: ["npm run lint"] }] }));
        const requests: string[] = [];
        const { executor } = wiringExecutor(f.workspace);
        const result = await new GoalOrchestrator({ ...f.config, approvalMode: "auto" }, orchestratorOptions(f, executor, async (request) => {
          requests.push(request.command);
          return commandResult(nodeReport(1), 0);
        })).start("Change the base file", { verify: ["npm test"], maxTurns: 1 });
        assert.notEqual(result.status, "COMPLETE");
        assert.deepEqual(requests, []);
        assert.equal(f.store.loadGoalJournal(result.id)!.lastCheck?.failureKind, "RULE_CHECK_UNAPPROVED");
      } finally { f.cleanup(); }
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("RULES3 goal: naming the rule's command with --verify is the operator's approval, and removing the rule blocks", async () => {
  for (const removeRule of [false, true]) {
    const f = wiringFixture();
    try {
      const rule = addGoalRule(f.workspace);
      const requests: string[] = [];
      const { executor } = wiringExecutor(f.workspace, () => { if (removeRule) fs.rmSync(rule); });
      const result = await new GoalOrchestrator({ ...f.config, approvalMode: "review" }, orchestratorOptions(f, executor, async (request) => {
        requests.push(request.command);
        return commandResult(nodeReport(1), 0);
      })).start("Change the base file", { verify: ["npm test", "npm run lint"] });
      if (removeRule) {
        assert.notEqual(result.status, "COMPLETE");
        assert.equal(f.store.loadGoalJournal(result.id)!.lastCheck?.failureKind, "RULE_PLAN_CHANGED");
        assert.deepEqual(requests, []);
      } else {
        assert.equal(result.status, "COMPLETE", result.reason);
        assert.deepEqual(requests, ["npm test", "npm run lint"], "one run answers both");
        assert.deepEqual(authenticatedProof(f.workspace)?.checks.map((check) => [check.command, check.obligations.length]), [["npm test", 1], ["npm run lint", 2]]);
      }
    } finally { f.cleanup(); }
  }
});

test("RULES3 goal: a resumed goal cannot pass after its last rule with a check was removed", async () => {
  for (const removed of ["before", "after"] as const) {
    const f = wiringFixture();
    try {
      const rule = addGoalRule(f.workspace);
      const config = { ...f.config, approvalMode: "auto" as const };
      const first = programmableGoalExecutor(f.workspace, () => fs.writeFileSync(path.join(f.workspace, "base.txt"), "same-content\n"));
      const stalled = await new GoalOrchestrator(config, orchestratorOptions(f, first.executor, async () => commandResult(nodeReport(0, 1), 1)))
        .start("Change the base file", { verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true });
      assert.equal(stalled.status, "PAUSED", stalled.reason);
      if (removed === "before") fs.rmSync(rule);
      const requests: string[] = [];
      // A new process has no record of the rules the goal started with.
      const second = programmableGoalExecutor(f.workspace, () => {
        fs.writeFileSync(path.join(f.workspace, "base.txt"), "fixed-content\n");
        fs.rmSync(rule, { force: true });
      });
      const resumed = await new GoalOrchestrator(config, orchestratorOptions(f, second.executor, async (request) => {
        requests.push(request.command);
        return commandResult(nodeReport(1), 0);
      })).resume(stalled.id, { correctiveInstruction: "use the fixed content" });
      assert.notEqual(second.attempts(), 0, `nothing was dispatched: ${resumed.status} ${resumed.reason ?? ""}`);
      assert.notEqual(resumed.status, "COMPLETE");
      const record = f.store.loadGoalJournal(stalled.id)!;
      assert.equal(record.lastCheck?.failureKind, "RULE_PLAN_CHANGED");
      assert.equal(record.seal, null);
      assert.deepEqual(requests, []);
    } finally { f.cleanup(); }
  }
});

test("GOAL1 live wiring: resuming an operator-paused verified goal dispatches the remaining work", async () => {
  const f = wiringFixture();
  const runCommand = async () => commandResult(nodeReport(1), 0);
  // Every connection is down, so the goal parks before implementation and can be paused.
  const offline: WorkUnitExecutor = {
    async run(_unit, _resource, ctx) {
      const failure: InferenceFailure = {
        kind: "network_error", origin: "transport", message: "fetch failed (cause: ECONNREFUSED)", condition: "TEMPORARILY_UNAVAILABLE", execution: "NOT_EXECUTED",
      };
      const condition = ctx.observeFailure(failure);
      assert.ok(condition);
      return { kind: "resource_unavailable", failure, condition };
    },
  };
  try {
    const started = await new GoalOrchestrator(f.config, orchestratorOptions(f, offline, runCommand, { maxInProcessWaitMs: 0 }))
      .start("Implement the verified feature", { verify: ["npm test"], checkTimeoutMs: 120_000 });
    const paused = await new GoalOrchestrator(f.config, orchestratorOptions(f, offline, runCommand)).pause(started.id);
    assert.equal(paused.status, "PAUSED", paused.reason);
    assert.equal(f.store.load(started.id).status, "PAUSED");
    const second = wiringExecutor(f.workspace);
    const resumed = await new GoalOrchestrator(f.config, orchestratorOptions(f, second.executor, runCommand)).resume(started.id);
    assert.notEqual(second.calls.length, 0, `nothing was dispatched: ${resumed.status} ${resumed.reason ?? ""}`);
    assert.notEqual(resumed.operation.status, "PAUSED");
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
  const { executor, calls } = wiringExecutor(f.workspace);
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
    assert.equal(result.journal?.phase, "SEAL");
    assert.equal(result.journal?.status, "ACTIVE");
    assert.ok(result.journal?.seal?.intentId);
    assert.equal(result.journal?.seal?.receiptDigest, null, "the durable intent has no committed receipt");
    const persisted = f.store.manager.loadTaskState(result.id, f.workspace);
    assert.equal(persisted.objective?.requirements.every((requirement) => requirement.status === "open"), true, "no requirement is promoted without a committed seal");
    const persistedJournal = f.store.loadGoalJournal(result.id);
    assert.equal(persistedJournal?.phase, "SEAL");
    assert.equal(persistedJournal?.seal?.receiptDigest, null);
    const priorCalls = [...calls];
    f.store.saveGoalSeal = original;
    const recovered = await orchestrator.resume(result.id);
    assert.equal(recovered.status, "COMPLETE", recovered.reason);
    assert.equal(recovered.journal?.seal?.intentId, persistedJournal?.seal?.intentId);
    assert.deepEqual(calls, priorCalls, "recovery authenticates the existing receipt without redispatch");
  } finally {
    f.store.saveGoalSeal = original;
    f.cleanup();
  }
});

test("GOAL1 live wiring: a receipt published after a restart still says that the checks ran without the sandbox", async () => {
  const f = wiringFixture();
  const { executor } = wiringExecutor(f.workspace);
  const original = f.store.saveGoalSeal.bind(f.store);
  const options = orchestratorOptions(f, executor, async () => commandResult(nodeReport(1), 0));
  const commonDir = path.resolve(f.workspace, execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: f.workspace, encoding: "utf8" }).trim());
  try {
    f.store.saveGoalSeal = () => { throw new Error("simulated crash before the seal"); };
    const first = await new GoalOrchestrator({ ...f.config, dangerouslyBypassApprovalsAndSandbox: true }, options).start("Checks run on the host", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(first.journal?.phase, "SEAL");
    assert.equal(first.journal?.lastCheck?.dangerousBypass, true);
    updateRegistry(commonDir, (registry) => { registry.verifications = []; }); // the crash came before the receipt
    f.store.saveGoalSeal = original;
    const recovered = await new GoalOrchestrator(f.config, options).resume(first.id);
    assert.equal(recovered.status, "COMPLETE", recovered.reason);
    const receipts = readRegistry(commonDir).registry.verifications ?? [];
    assert.deepEqual(receipts.map((receipt) => [receipt.sandbox_mode, receipt.approvals_bypassed]), [["dangerously_bypassed", true]]);
  } finally {
    f.store.saveGoalSeal = original;
    f.cleanup();
  }
});

// ---------------------------------------------------------------- GOAL2 progress, stalls and projection

function progressContract(workspace: string): GoalContract {
  const objective = "GOAL2 progress fixture";
  const ledger = createLedger(objective, new Date(0).toISOString());
  const admitted = admitVerifiedGoal({
    goalId: "goal-progress-fixture",
    sessionId: "session-progress-fixture",
    objective,
    workspace,
    ledger,
    verify: ["npm test"],
    bounds: { maxTurns: 10, maxTokens: null, timeoutMs: null, checkTimeoutMs: 120_000 },
    maxAllowedTokens: 100_000,
  });
  if (!admitted.ok) throw new Error(admitted.errors.map((error) => `${error.code}: ${error.message}`).join("; "));
  return admitted.contract;
}

function programmableGoalExecutor(
  workspace: string,
  onImplement: (attempt: number, unit: Parameters<WorkUnitExecutor["run"]>[0]) => void,
  prompts: string[] = [],
): { executor: WorkUnitExecutor; attempts: () => number } {
  let implementAttempts = 0;
  const executor: WorkUnitExecutor = {
    async run(unit) {
      if (unit.id === "implement") {
        implementAttempts++;
        prompts.push(unit.prompt);
        onImplement(implementAttempts, unit);
        return { kind: "completed", summary: `implementation attempt ${implementAttempts}`, outcome: "COMPLETED" };
      }
      if (unit.id === "verify") throw new Error("model verifier must not run for a verified goal");
      if (unit.id === "review") return { kind: "completed", summary: "ACCEPT: verified candidate", outcome: "VERIFIED" };
      return { kind: "completed", summary: `${unit.id} complete`, outcome: "COMPLETED" };
    },
  };
  return { executor, attempts: () => implementAttempts };
}

function syntheticAttempt(
  state: GoalProgressState,
  baseline: GoalProgressState["baseline"],
  attemptId: string,
  turn: number,
  deltaDigest: string,
  failure: GoalFailureSignature,
  overrides: Partial<Pick<GoalProgressAttempt, "executed" | "passed" | "failed" | "skipped" | "finishLineDigest" | "passingRequiredChecks" | "failedRequiredChecks" | "repairable" | "changedPaths">> = {},
): GoalProgressAttempt {
  if (!baseline) throw new Error("synthetic attempt requires baseline");
  const delta: GoalProgressDelta = {
    schemaVersion: 1,
    baseTree: baseline.candidate.tree,
    candidateTree: baseline.candidate.tree,
    indexDigest: baseline.candidate.indexDigest,
    entries: [],
    changedPaths: overrides.changedPaths ?? [],
    digest: deltaDigest,
  };
  return {
    schemaVersion: 1,
    attemptId,
    turn,
    settledAtRevision: turn,
    candidate: baseline.candidate,
    delta,
    deltaDigest,
    failure,
    failureDigest: failure.digest,
    passingRequiredChecks: overrides.passingRequiredChecks ?? [],
    failedRequiredChecks: overrides.failedRequiredChecks ?? ["check-1"],
    executed: overrides.executed ?? 1,
    passed: overrides.passed ?? 0,
    failed: overrides.failed ?? 1,
    skipped: overrides.skipped ?? 0,
    checkDefinitionsDigest: state.checkDefinitionsDigest,
    finishLineDigest: overrides.finishLineDigest ?? state.finishLineDigest!,
    evidenceDigests: [],
    changedPaths: overrides.changedPaths ?? [],
    summary: `synthetic failure ${attemptId}`,
    repairable: overrides.repairable ?? true,
    progress: false,
    recordedAt: new Date(0).toISOString(),
  };
}

test("GOAL2 fingerprints: delta is exact, binary/mode/symlink aware, and staging drift changes identity", () => {
  const f = wiringFixture();
  try {
    const contract = progressContract(f.workspace);
    const baselineSnapshot = captureGoalSnapshot(f.workspace, contract);
    const baseline = captureGoalProgressBaseline(f.workspace, contract, baselineSnapshot, 0);
    fs.writeFileSync(path.join(f.workspace, "base.txt"), "changed one\n");
    fs.mkdirSync(path.join(f.workspace, "src"));
    fs.writeFileSync(path.join(f.workspace, "src", "a.ts"), "export const value = 42;\n");
    fs.writeFileSync(path.join(f.workspace, "bin.dat"), Buffer.from([0, 1, 2, 255]));
    fs.symlinkSync("base.txt", path.join(f.workspace, "link.txt"));
    const snapshot1 = captureGoalSnapshot(f.workspace, contract);
    const candidate1 = buildGoalProgressCandidate(f.workspace, contract, snapshot1, 1);
    assert.match(candidate1.candidateId, /^cand-[0-9a-f]{12}$/, "derived candidate ids stay below the redaction entropy token length");
    const delta1 = computeGoalProgressDelta(f.workspace, baseline.candidate, candidate1);
    assert.deepEqual([...delta1.changedPaths].sort(), ["base.txt", "bin.dat", "link.txt", "src/a.ts"]);
    assert.equal(delta1.entries.some((entry) => entry.path === "bin.dat" && entry.newBlob.length >= 40), true, "binary blob is part of the delta");
    assert.equal(delta1.entries.some((entry) => entry.path === "link.txt" && entry.newMode === "120000"), true, "symlink mode and target blob are recorded");
    assert.equal(delta1.entries.every((entry) => entry.status.length >= 1), true);
    assert.notEqual(computeGoalProgressDelta(f.workspace, baseline.candidate, baseline.candidate).digest, delta1.digest);
    const sameTreeAgain = buildGoalProgressCandidate(f.workspace, contract, captureGoalSnapshot(f.workspace, contract), 2);
    assert.notEqual(sameTreeAgain.candidateDigest, candidate1.candidateDigest, "ledger/plan revision is part of the candidate identity");
    execFileSync("git", ["add", "base.txt"], { cwd: f.workspace });
    const snapshot2 = captureGoalSnapshot(f.workspace, contract);
    const candidate2 = buildGoalProgressCandidate(f.workspace, contract, snapshot2, 1);
    assert.equal(candidate2.tree, candidate1.tree, "staging the same working content does not change the working tree");
    assert.notEqual(candidate2.indexDigest, candidate1.indexDigest, "index identity detects staging drift");
    assert.notEqual(candidate2.candidateDigest, candidate1.candidateDigest, "staging drift changes the candidate identity");
    const delta2 = computeGoalProgressDelta(f.workspace, baseline.candidate, candidate2);
    assert.notEqual(delta2.indexDigest, delta1.indexDigest, "delta carries the separate index identity");
    assert.equal(delta2.digest, delta1.digest, "staging the same content leaves the tested tree delta unchanged");
    const contract2 = { ...contract, checks: contract.checks.map((check) => ({ ...check, command: "npm test -- --changed" })) };
    assert.notEqual(buildGoalProgressCandidate(f.workspace, contract2, snapshot2, 1).verifierPlanDigest, candidate2.verifierPlanDigest);
  } finally {
    f.cleanup();
  }
});

test("GOAL2 fingerprints: a hidden modification makes the candidate uncertifiable", () => {
  const f = wiringFixture();
  try {
    const contract = progressContract(f.workspace);
    execFileSync("git", ["update-index", "--assume-unchanged", "base.txt"], { cwd: f.workspace });
    fs.writeFileSync(path.join(f.workspace, "base.txt"), "hidden change\n");
    assert.throws(() => captureGoalSnapshot(f.workspace, contract), /not a certifiable linked checkout/);
  } finally {
    f.cleanup();
  }
});

test("GOAL2 fingerprints: failure normalization ignores noise, preserves assertions and fails closed on empty evidence", () => {
  const common = "not ok 1 - parser handles 42 cases\nsrc/parser.ts:12:5 error TS2322: expected 42 got 41\nat 2026-12-20T04:00:00.000Z pid 1234 duration 12.3ms\n";
  const a = buildGoalFailureSignature({
    checkId: "check-1", checkKind: "test", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE",
    stdoutExcerpt: `\x1b[31m${common}noise /tmp/build-one/cache/file.o:9\x1b[0m`, workspaceRoot: "/tmp/build-one",
  });
  const b = buildGoalFailureSignature({
    checkId: "check-1", checkKind: "test", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE",
    stdoutExcerpt: `\x1b[0m${common}noise /tmp/build-two/cache/file.o:9\x1b[0m`, workspaceRoot: "/tmp/build-two",
  });
  const different = buildGoalFailureSignature({
    checkId: "check-1", checkKind: "test", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE",
    stdoutExcerpt: common.replace("expected 42 got 41", "expected 43 got 41"), workspaceRoot: "/tmp/build-one",
  });
  assert.equal(a.digest, b.digest, "timestamps, pids, durations and temporary roots do not change the signature");
  assert.notEqual(a.digest, different.digest, "meaningful assertion numbers are preserved");
  assert.deepEqual(a.failingTests, ["parser handles 42 cases"]);
  assert.equal(a.diagnosticCodes.includes("TS2322"), true);
  assert.equal(a.paths.includes("src/parser.ts"), true);
  assert.notEqual(a.confidence, "incomplete");
  const empty = buildGoalFailureSignature({
    checkId: "check-1", checkKind: "test", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE", stdoutExcerpt: "\x1b[0m\n", workspaceRoot: "/tmp/build-one",
  });
  assert.equal(empty.confidence, "incomplete", "two empty signatures are never equated as a repeat");
  const genericTmp = normalizeGoalDiagnosticText("noise one /tmp/build-1/cache.o\nnoise two /tmp/build-2/cache.o", "/tmp");
  assert.deepEqual(genericTmp, ["noise one <ROOT>", "noise two <ROOT>"], "a generic /tmp root does not leave generated child paths behind");
});

test("GOAL2 stall rules: repeat, A/B/A, progress and input changes produce deterministic decisions", () => {
  const f = wiringFixture();
  try {
    const contract = progressContract(f.workspace);
    const baseline = captureGoalProgressBaseline(f.workspace, contract, captureGoalSnapshot(f.workspace, contract), 0);
    const state0 = createGoalProgressState("goal-progress-fixture", contract, baseline, new Date(0).toISOString());
    const failA = buildGoalFailureSignature({ checkId: "check-1", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE", stdoutExcerpt: "not ok 1 - fail A\n" });
    const failB = buildGoalFailureSignature({ checkId: "check-1", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE", stdoutExcerpt: "not ok 1 - fail B\n" });
    const first = evaluateGoalProgress({ state: state0, attempt: syntheticAttempt(state0, baseline, "att-1", 1, H("1"), failA), recordedAt: "2026-12-20T00:00:00.000Z" });
    assert.equal(first.decision.action, "retry");
    assert.equal(first.state.retryAuthorized, true);
    const repeat = evaluateGoalProgress({ state: first.state, attempt: syntheticAttempt(first.state, baseline, "att-2", 2, H("1"), failA), recordedAt: "2026-12-20T00:00:01.000Z" });
    assert.equal(repeat.decision.action, "pause");
    assert.equal(repeat.state.status, "PAUSED");
    assert.equal(repeat.state.reason, "STALLED_ERROR");
    assert.deepEqual([...(repeat.decision.reasons)].sort(), ["STALLED_DIFF", "STALLED_ERROR"]);
    assert.equal(repeat.state.retryAuthorized, false);
    const sameDeltaDifferentError = evaluateGoalProgress({ state: first.state, attempt: syntheticAttempt(first.state, baseline, "att-2", 2, H("1"), failB), recordedAt: "2026-12-20T00:00:01.000Z" });
    assert.deepEqual(sameDeltaDifferentError.decision.reasons, ["STALLED_DIFF"]);
    const changedDeltaSameError = evaluateGoalProgress({ state: first.state, attempt: syntheticAttempt(first.state, baseline, "att-2", 2, H("2"), failA), recordedAt: "2026-12-20T00:00:01.000Z" });
    assert.deepEqual(changedDeltaSameError.decision.reasons, ["STALLED_ERROR"]);
    const a = evaluateGoalProgress({ state: state0, attempt: syntheticAttempt(state0, baseline, "att-1", 1, H("a"), failA), recordedAt: "2026-12-20T00:00:00.000Z" });
    const b = evaluateGoalProgress({ state: a.state, attempt: syntheticAttempt(a.state, baseline, "att-2", 2, H("b"), failB), recordedAt: "2026-12-20T00:00:01.000Z" });
    assert.equal(b.decision.action, "retry", "distinct A/B failures are not a repeat yet");
    const aba = evaluateGoalProgress({ state: b.state, attempt: syntheticAttempt(b.state, baseline, "att-3", 3, H("a"), failA), recordedAt: "2026-12-20T00:00:02.000Z" });
    assert.equal(aba.decision.action, "pause");
    assert.equal(aba.decision.primary, "THRASH");
    assert.equal(aba.state.reason, "THRASH");
    const fail3 = buildGoalFailureSignature({ checkId: "check-1", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE", stdoutExcerpt: "✖ testA\n✖ testB\n✖ testC\n" });
    const fail2 = buildGoalFailureSignature({ checkId: "check-1", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE", stdoutExcerpt: "✖ testA\n✖ testB\n" });
    const fewer1 = evaluateGoalProgress({
      state: state0,
      attempt: syntheticAttempt(state0, baseline, "att-1", 1, H("1"), fail3, { executed: 4, passed: 1, failed: 3, skipped: 0 }),
      recordedAt: "2026-12-20T00:00:00.000Z",
    });
    const fewer2 = evaluateGoalProgress({
      state: fewer1.state,
      attempt: syntheticAttempt(fewer1.state, baseline, "att-2", 2, H("2"), fail2, { executed: 4, passed: 2, failed: 2, skipped: 0 }),
      recordedAt: "2026-12-20T00:00:01.000Z",
    });
    assert.equal(fewer2.decision.action, "retry");
    assert.equal(fewer2.decision.progress, true);
    assert.equal(fewer2.state.attempts.at(-1)?.progress, true);
    const fewerCoverage = evaluateGoalProgress({
      state: fewer1.state,
      attempt: syntheticAttempt(fewer1.state, baseline, "att-coverage", 2, H("coverage"), fail2, { executed: 3, passed: 1, failed: 2, skipped: 0 }),
      recordedAt: "2026-12-20T00:00:01.000Z",
    });
    assert.equal(fewerCoverage.decision.progress, false, "fewer failures with reduced executed coverage is not progress");
    assert.equal(fewerCoverage.decision.action, "retry");
    const incomplete = buildGoalFailureSignature({ checkId: "check-1", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE", stdoutExcerpt: "" });
    const pauseEvidence = evaluateGoalProgress({ state: state0, attempt: syntheticAttempt(state0, baseline, "att-1", 1, H("1"), incomplete, { repairable: false }), recordedAt: "2026-12-20T00:00:00.000Z" });
    assert.equal(pauseEvidence.decision.action, "pause");
    assert.equal(pauseEvidence.state.reason, "EVIDENCE_INCOMPLETE");
    assert.equal(pauseEvidence.state.retryAuthorized, false);
    const changed = evaluateGoalProgress({ state: state0, attempt: syntheticAttempt(state0, baseline, "att-1", 1, H("1"), failA, { finishLineDigest: H("f") }), recordedAt: "2026-12-20T00:00:00.000Z" });
    assert.equal(changed.decision.action, "block");
    assert.equal(changed.state.reason, "INPUT_CHANGED");
    let rolling = state0;
    for (let index = 1; index <= 10; index++) {
      rolling = evaluateGoalProgress({
        state: rolling,
        attempt: syntheticAttempt(rolling, baseline, `att-${index}`, index, H(String(index + 10)), failA, { failedRequiredChecks: [String(index)] }),
        recordedAt: `2026-12-20T00:00:${String(index).padStart(2, "0")}.000Z`,
      }).state;
    }
    assert.equal(rolling.attempts.length, 8, "cycle history keeps the last eight comparable attempts");
    assert.deepEqual(rolling.attempts.map((attempt) => attempt.attemptId), ["att-3", "att-4", "att-5", "att-6", "att-7", "att-8", "att-9", "att-10"]);
  } finally {
    f.cleanup();
  }
});

test("GOAL2 live: a failed check retries with a bounded projection, archives the original attempt and seals COMPLETE", async () => {
  const f = wiringFixture();
  const prompts: string[] = [];
  const { executor, attempts } = programmableGoalExecutor(f.workspace, (attempt) => {
    fs.writeFileSync(path.join(f.workspace, "base.txt"), `attempt-${attempt}\n`);
  }, prompts);
  const hugeFailure = `✖ compiler keeps 42 assertions\n${"error TS2322: expected 42 got 41 in src/parser.ts:12\n".repeat(1500)}${nodeReport(0, 1)}`;
  let verifyCalls = 0;
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => {
      verifyCalls++;
      return verifyCalls === 1 ? commandResult(hugeFailure, 1) : commandResult(nodeReport(1), 0);
    }));
    const result = await orchestrator.start("Retry a failing deterministic check with bounded diagnostics", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "COMPLETE", result.reason);
    assert.equal(verifyCalls, 2);
    assert.equal(attempts(), 2);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0], "Retry a failing deterministic check with bounded diagnostics");
    assert.match(prompts[1], /\[Nexus goal projection v1\]/);
    assert.match(prompts[1], /Latest failure attempt/);
    assert.match(prompts[1], /TS2322/);
    assert.match(prompts[1], /compiler keeps 42 assertions/);
    assert.ok(prompts[1].length < hugeFailure.length, "superseded compiler output is omitted from the next prompt");
    const progress = result.progress;
    assert.ok(progress?.projection, "projection committed after the duplicate-free archive");
    assert.ok(progress.projection.afterTokens <= progress.projection.tokenBound);
    assert.equal(progress.projection.sourceAttemptIds.length, 1);
    assert.equal(progress.projection.archiveReferences.length, 1);
    const ref = progress.projection.archiveReferences[0]!;
    const archived = f.store.manager.readArchive(result.id, new Set([ref.archiveId]));
    assert.equal(archived.missingCompactions.length, 0);
    assert.equal(archived.unreadableLines, 0);
    assert.equal(archived.byCompaction?.get(ref.archiveId)?.messages.length, 2, "the original attempt evidence is recoverable from the protected archive");
    assert.match(JSON.stringify(archived.messages), /TS2322/);
    const repeated = prepareGoalPromptProjection({
      state: progress,
      contract: result.journal!.contract,
      requirements: [{ id: "R1", text: "keep the parser contract" }],
      limits: { maxTurns: 10, maxTokens: null, timeoutMs: null, checkTimeoutMs: 120_000, turnsUsed: 1, activeMs: 0 },
      contextCapacityTokens: 65536,
      completionReserveTokens: 8192,
      toolResponseReserveTokens: 4096,
      archiveReferences: [],
      recordedAt: "2026-12-20T00:00:01.000Z",
      manager: f.store.manager,
      goalId: result.id,
    });
    assert.equal(repeated.ok, true);
    if (repeated.ok) {
      assert.equal(repeated.projection.id, progress.projection.id, "repeated projection is keyed by attempt id");
      const reread = f.store.manager.readArchive(result.id);
      assert.equal(reread.byCompaction?.size, 1, "repeated preparation does not append duplicate archive entries or summaries");
    }
  } finally {
    f.cleanup();
  }
});

test("GOAL2 live: auto-retry continues in the same process when the host cannot prove a driver start time", async () => {
  const f = wiringFixture();
  const { executor, attempts } = programmableGoalExecutor(f.workspace, (attempt) => {
    fs.writeFileSync(path.join(f.workspace, "base.txt"), `unproven-host-${attempt}\n`);
  });
  let verifyCalls = 0;
  const originalSave = f.store.save.bind(f.store);
  f.store.save = (operation, objective, journal, progress) => {
    delete operation.activeBootId;
    delete operation.activeStartTicks;
    return originalSave(operation, objective, journal, progress);
  };
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => {
      verifyCalls++;
      return verifyCalls === 1 ? commandResult(`not ok 1 - first failure\n${nodeReport(0, 1)}`, 1) : commandResult(nodeReport(1), 0);
    }));
    const result = await orchestrator.start("Retry on a host without process start proof", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "COMPLETE", result.reason);
    assert.equal(attempts(), 2);
    assert.equal(verifyCalls, 2);
  } finally {
    f.store.save = originalSave;
    f.cleanup();
  }
});

test("GOAL2 live: the second identical nonprogress attempt pauses with no further dispatch and resume honours explicit authorization", async () => {
  const f = wiringFixture();
  const prompts: string[] = [];
  const { executor, attempts } = programmableGoalExecutor(f.workspace, (attempt) => {
    // Keep the content a different byte length from the base file: a same-size rewrite inside one filesystem
    // timestamp tick can match Git's stat cache, making the strict snapshot report a hidden modification.
    fs.writeFileSync(path.join(f.workspace, "base.txt"), attempt <= 2 ? "same-content\n" : "fixed-content\n");
  }, prompts);
  let pass = false;
  let verifyCalls = 0;
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => {
      verifyCalls++;
      const noisy = `not ok 1 - same failure\nat 2026-12-20T05:0${verifyCalls}:00.000Z pid ${4000 + verifyCalls} duration ${verifyCalls}.5ms\nnoise /tmp/build-${verifyCalls}/cache.o\n${nodeReport(0, 1)}`;
      return pass ? commandResult(nodeReport(1), 0) : commandResult(noisy, 1);
    }));
    const result = await orchestrator.start("Pause an identical repeated failure", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "PAUSED", result.reason);
    assert.match(result.reason ?? "", /STALLED_ERROR/);
    assert.match(result.reason ?? "", /STALLED_DIFF/);
    assert.equal(attempts(), 2, "no third implementation dispatch after the stall");
    assert.equal(verifyCalls, 2);
    assert.equal(result.progress?.attempts.length, 2);
    assert.equal(result.progress?.pairedAttemptIds.length, 2);
    assert.equal(result.operation.status, "PAUSED", "nested operation status matches the projected progress pause");
    const archiveBefore = f.store.manager.readArchive(result.id).byCompaction?.size ?? 0;
    const unchanged = await orchestrator.resume(result.id);
    assert.equal(unchanged.status, "PAUSED");
    assert.match(unchanged.reason ?? "", /STALLED_ERROR/);
    assert.equal(attempts(), 2, "ordinary resume of an unchanged stall returns the same pause without dispatch");
    const noAuthorization = await orchestrator.resume(result.id, { retry: false });
    assert.equal(noAuthorization.status, "PAUSED");
    assert.equal(attempts(), 2);
    pass = true;
    const resumed = await orchestrator.resume(result.id, { correctiveInstruction: "use the fixed implementation path" });
    assert.equal(resumed.status, "COMPLETE", resumed.reason);
    assert.equal(attempts(), 3);
    assert.equal(verifyCalls, 3);
    assert.equal(prompts.length, 3);
    assert.match(prompts[2] ?? "", /Operator corrective instruction: use the fixed implementation path/);
    assert.match(resumed.progress?.correctiveInstruction ?? "", /fixed implementation path/);
    assert.equal(resumed.progress?.projection?.sourceAttemptIds.length, 2);
    assert.equal(new Set(resumed.progress?.projection?.sourceAttemptIds ?? []).size, 2, "no duplicate source attempt summaries");
    const archiveAfter = f.store.manager.readArchive(result.id);
    assert.equal(archiveAfter.byCompaction?.size, 2);
    assert.ok((archiveAfter.byCompaction?.size ?? 0) >= archiveBefore);
  } finally {
    f.cleanup();
  }
});

test("GOAL2 live: an A/B/A pair pauses as THRASH before a fourth attempt", async () => {
  const f = wiringFixture();
  const { executor, attempts } = programmableGoalExecutor(f.workspace, (attempt) => {
    fs.writeFileSync(path.join(f.workspace, "base.txt"), attempt === 2 ? "variant-b\n" : "variant-a\n");
  });
  let verifyCalls = 0;
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => {
      verifyCalls++;
      const label = verifyCalls === 2 ? "fail B" : "fail A";
      return commandResult(`not ok 1 - ${label}\n${nodeReport(0, 1)}`, 1);
    }));
    const result = await orchestrator.start("Detect an A/B/A failure cycle", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "PAUSED", result.reason);
    assert.match(result.reason ?? "", /THRASH/);
    assert.equal(attempts(), 3);
    assert.equal(verifyCalls, 3);
    assert.equal(result.progress?.reason, "THRASH");
    const ids = result.progress?.attempts.map((attempt) => attempt.attemptId) ?? [];
    assert.equal(ids.length, 3);
    assert.deepEqual(result.progress?.pairedAttemptIds, [ids[0], ids[2]], "the repeated A attempts are paired");
  } finally {
    f.cleanup();
  }
});

test("GOAL2 live: an archive failure pauses with the prior projection intact and no next dispatch", async () => {
  const f = wiringFixture();
  const prompts: string[] = [];
  const { executor, attempts } = programmableGoalExecutor(f.workspace, (attempt) => {
    fs.writeFileSync(path.join(f.workspace, "base.txt"), `attempt-${attempt}\n`);
  }, prompts);
  let verifyCalls = 0;
  const originalAppend = f.store.manager.appendArchive.bind(f.store.manager);
  let archiveCalls = 0;
  try {
    f.store.manager.appendArchive = (taskId, compactionId, messages, record) => {
      archiveCalls++;
      if (archiveCalls === 2) throw new Error("simulated archive disk full");
      originalAppend(taskId, compactionId, messages, record);
    };
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => {
      verifyCalls++;
      return commandResult(`not ok 1 - failure ${verifyCalls}\n${nodeReport(0, 1)}`, 1);
    }));
    const result = await orchestrator.start("Pause when archiving an attempt fails", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "PAUSED", result.reason);
    assert.match(result.reason ?? "", /ARCHIVE_FAILED/);
    assert.equal(attempts(), 2, "the failed archive blocks the third attempt");
    assert.equal(verifyCalls, 2);
    assert.equal(archiveCalls, 2);
    assert.equal(result.progress?.reason, "ARCHIVE_FAILED");
    assert.equal(result.progress?.attempts.length, 2);
    assert.deepEqual(result.progress?.projection?.sourceAttemptIds.length, 1, "the prior projection remains intact");
    assert.equal(f.store.manager.readArchive(result.id).byCompaction?.size, 1, "the archived evidence from before the failed write remains readable");
  } finally {
    f.store.manager.appendArchive = originalAppend;
    f.cleanup();
  }
});

test("GOAL2 live: incomplete or non-repairable evidence pauses immediately without another dispatch", async () => {
  const f = wiringFixture();
  const { executor, attempts } = programmableGoalExecutor(f.workspace, () => {
    fs.writeFileSync(path.join(f.workspace, "base.txt"), "changed\n");
  });
  let verifyCalls = 0;
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => {
      verifyCalls++;
      return commandResult("partial output without a report\n", 1, true);
    }));
    const result = await orchestrator.start("Pause on incomplete failure evidence", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "PAUSED", result.reason);
    assert.match(result.reason ?? "", /EVIDENCE_INCOMPLETE/);
    assert.equal(attempts(), 1);
    assert.equal(verifyCalls, 1);
    assert.equal(result.progress?.retryAuthorized, false);
    const unchanged = await orchestrator.resume(result.id);
    assert.equal(unchanged.status, "PAUSED");
    assert.match(unchanged.reason ?? "", /EVIDENCE_INCOMPLETE/);
    assert.equal(attempts(), 1, "plain resume of an incomplete-evidence pause does not dispatch");
    const explicit = await orchestrator.resume(result.id, { retry: true });
    assert.equal(explicit.status, "PAUSED");
    assert.match(explicit.reason ?? "", /EVIDENCE_INCOMPLETE/);
    assert.equal(attempts(), 2, "explicit retry authorizes one more attempt");
    assert.equal(verifyCalls, 2);
  } finally {
    f.cleanup();
  }
});

test("GOAL2 live: fewer failures at equal coverage is progress and permits the next retry", async () => {
  const f = wiringFixture();
  const { executor, attempts } = programmableGoalExecutor(f.workspace, (attempt) => {
    fs.writeFileSync(path.join(f.workspace, "base.txt"), `progress-${attempt}\n`);
  });
  let verifyCalls = 0;
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => {
      verifyCalls++;
      if (verifyCalls === 1) return commandResult(`✖ testA\n✖ testB\n✖ testC\n${nodeReport(1, 3)}`, 1);
      if (verifyCalls === 2) return commandResult(`✖ testA\n✖ testB\n${nodeReport(2, 2)}`, 1);
      return commandResult(nodeReport(4), 0);
    }));
    const result = await orchestrator.start("Continue when the failing set shrinks at equal coverage", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true, maxTurns: 4,
    });
    assert.equal(result.status, "COMPLETE", result.reason);
    assert.equal(attempts(), 3);
    assert.equal(verifyCalls, 3);
    assert.deepEqual(result.progress?.attempts.map((attempt) => attempt.progress), [false, true]);
  } finally {
    f.cleanup();
  }
});

test("GOAL2 live: a changed HEAD blocks INPUT_CHANGED and only a reviewed rebaseline authorizes another attempt", async () => {
  const f = wiringFixture();
  const { executor, attempts } = programmableGoalExecutor(f.workspace, (attempt) => {
    // Keep each attempt a different byte length: a same-size rewrite within one timestamp tick can match Git's stat cache.
    fs.writeFileSync(path.join(f.workspace, "base.txt"), attempt === 1 ? "input-change-first\n" : "input-change-second-longer\n");
    if (attempt === 1) {
      execFileSync("git", ["add", "-A"], { cwd: f.workspace });
      execFileSync("git", ["commit", "-qm", "implementation commit during attempt"], { cwd: f.workspace });
    }
  });
  let pass = false;
  let verifyCalls = 0;
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => {
      verifyCalls++;
      return pass ? commandResult(nodeReport(1), 0) : commandResult(`not ok 1 - first attempt failed\n${nodeReport(0, 1)}`, 1);
    }));
    const result = await orchestrator.start("Block when the candidate HEAD changes outside baseline", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "BLOCKED", result.reason);
    assert.match(result.reason ?? "", /INPUT_CHANGED/);
    assert.equal(attempts(), 1);
    assert.equal(verifyCalls, 1);
    const plain = await orchestrator.resume(result.id);
    assert.equal(plain.status, "BLOCKED");
    assert.equal(attempts(), 1, "plain resume does not accept a changed baseline");
    const retryOnly = await orchestrator.resume(result.id, { retry: true });
    assert.equal(retryOnly.status, "BLOCKED");
    assert.equal(attempts(), 1, "retry without a new baseline does not dispatch");
    const correctiveOnly = await orchestrator.resume(result.id, { correctiveInstruction: "use another branch" });
    assert.equal(correctiveOnly.status, "BLOCKED");
    assert.equal(attempts(), 1, "corrective text alone does not accept a changed baseline");
    pass = true;
    const rebaselined = await orchestrator.resume(result.id, { rebaseline: true });
    assert.equal(rebaselined.status, "COMPLETE", rebaselined.reason);
    assert.equal(attempts(), 2);
    assert.equal(verifyCalls, 2);
  } finally {
    f.cleanup();
  }
});

test("GOAL2 projection: smaller resumed model recomputes under a tighter bound while archive pairing stays idempotent", () => {
  const f = wiringFixture();
  try {
    const contract = progressContract(f.workspace);
    const baseline = captureGoalProgressBaseline(f.workspace, contract, captureGoalSnapshot(f.workspace, contract), 0);
    const state0 = createGoalProgressState("goal-progress-fixture", contract, baseline, new Date(0).toISOString());
    const largeDiagnostic = `✖ long compiler failure\n${Array.from({ length: 80 }, (_, index) => `src/module${index}.ts:${index + 1}:5 error TS2322: expected ${index} got ${index + 1}`).join("\n")}\n`;
    const failure = buildGoalFailureSignature({
      checkId: "check-1", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE", stdoutExcerpt: largeDiagnostic, workspaceRoot: f.workspace,
    });
    const evaluated = evaluateGoalProgress({
      state: state0,
      attempt: syntheticAttempt(state0, baseline, "att-1", 1, H("1"), failure),
      recordedAt: "2026-12-20T00:00:00.000Z",
    });
    const originalMessages = [
      { role: "assistant" as const, content: "", tool_calls: [{ id: "call-1", type: "function" as const, function: { name: "read_file", arguments: "{\"path\":\"src/module0.ts\"}" } }] },
      { role: "tool" as const, tool_call_id: "call-1", name: "read_file", content: "observed source line 1\nobserved source line 2\n" },
    ];
    const originalMessagesByAttempt = new Map<string, readonly typeof originalMessages[number][]>([["att-1", originalMessages]]);
    const large = prepareGoalPromptProjection({
      state: evaluated.state,
      contract,
      requirements: [{ id: "R1", text: "preserve parser behavior" }],
      limits: { maxTurns: 10, maxTokens: null, timeoutMs: null, checkTimeoutMs: 120_000, turnsUsed: 1, activeMs: 0 },
      contextCapacityTokens: 65536,
      completionReserveTokens: 8192,
      toolResponseReserveTokens: 4096,
      model: "large-model",
      archiveReferences: [],
      recordedAt: "2026-12-20T00:00:01.000Z",
      manager: f.store.manager,
      goalId: "goal-projection-model-size",
      originalMessagesByAttempt,
    });
    assert.equal(large.ok, true);
    if (!large.ok) return;
    assert.equal(large.projection.recomputedForModel, "large-model");
    assert.equal(large.projection.olderCauses.length, 0);
    const archived = f.store.manager.readArchive("goal-projection-model-size", new Set([large.archiveReferences[0]!.archiveId]));
    assert.deepEqual(archived.byCompaction?.get(large.archiveReferences[0]!.archiveId)?.messages, originalMessages, "the original paired tool request/result group is recoverable verbatim");
    const smaller = prepareGoalPromptProjection({
      state: { ...evaluated.state, projection: large.projection },
      contract,
      requirements: [{ id: "R1", text: "preserve parser behavior" }],
      limits: { maxTurns: 10, maxTokens: null, timeoutMs: null, checkTimeoutMs: 120_000, turnsUsed: 1, activeMs: 0 },
      contextCapacityTokens: 32_000,
      completionReserveTokens: 8192,
      toolResponseReserveTokens: 4096,
      model: "small-model",
      archiveReferences: [],
      recordedAt: "2026-12-20T00:00:02.000Z",
      manager: f.store.manager,
      goalId: "goal-projection-model-size",
      originalMessagesByAttempt,
    });
    assert.equal(smaller.ok, true);
    if (!smaller.ok) return;
    assert.equal(smaller.projection.recomputedForModel, "small-model");
    assert.equal(smaller.projection.id, large.projection.id, "projection identity stays keyed by source attempts");
    assert.ok(smaller.projection.tokenBound < large.projection.tokenBound);
    assert.ok(smaller.projection.afterTokens <= smaller.projection.tokenBound);
    assert.ok(smaller.projection.diagnosticsAllowanceTokens < large.projection.diagnosticsAllowanceTokens);
    assert.equal(f.store.manager.readArchive("goal-projection-model-size").byCompaction?.size, 1, "recomputation never duplicates archive entries");
    const restored = prepareGoalPromptProjection({
      state: { ...evaluated.state, projection: null },
      contract,
      requirements: [{ id: "R1", text: "preserve parser behavior" }],
      limits: { maxTurns: 10, maxTokens: null, timeoutMs: null, checkTimeoutMs: 120_000, turnsUsed: 1, activeMs: 0 },
      contextCapacityTokens: 65_536,
      completionReserveTokens: 8192,
      toolResponseReserveTokens: 4096,
      model: "restored-model",
      archiveReferences: [],
      recordedAt: "2026-12-20T00:00:02.500Z",
      manager: f.store.manager,
      goalId: "goal-projection-model-size",
    });
    assert.equal(restored.ok, true, "a restore that finds the durable archive entry but no projection reuses it");
    if (restored.ok) {
      assert.equal(restored.archiveReferences[0]?.archiveId, large.archiveReferences[0]?.archiveId);
      assert.equal(restored.archiveReferences[0]?.digest, large.archiveReferences[0]?.digest);
      assert.equal(restored.projection.recomputedForModel, "restored-model");
    }
    assert.equal(f.store.manager.readArchive("goal-projection-model-size").byCompaction?.size, 1, "restore does not append a duplicate archive entry");
    const tooSmall = prepareGoalPromptProjection({
      state: { ...evaluated.state, projection: large.projection },
      contract,
      requirements: [{ id: "R1", text: "preserve parser behavior" }],
      limits: { maxTurns: 10, maxTokens: null, timeoutMs: null, checkTimeoutMs: 120_000, turnsUsed: 1, activeMs: 0 },
      contextCapacityTokens: 1_000,
      completionReserveTokens: 500,
      toolResponseReserveTokens: 450,
      model: "tiny-model",
      archiveReferences: [],
      recordedAt: "2026-12-20T00:00:03.000Z",
      manager: f.store.manager,
      goalId: "goal-projection-model-size",
      originalMessagesByAttempt,
    });
    assert.equal(tooSmall.ok, false);
    if (!tooSmall.ok) assert.equal(tooSmall.reason, "CONTEXT_LIMIT");
  } finally {
    f.cleanup();
  }
});

test("GOAL2 projection: two distinct compiler failures keep the latest bounded and summarize the older cause", () => {
  const f = wiringFixture();
  try {
    const contract = progressContract(f.workspace);
    const baseline = captureGoalProgressBaseline(f.workspace, contract, captureGoalSnapshot(f.workspace, contract), 0);
    const state0 = createGoalProgressState("goal-projection-two-causes", contract, baseline, new Date(0).toISOString());
    const repeatedA = `src/parser.ts:12:5 error TS2322: expected A got B ${"supercalifragilistic ".repeat(400)}`;
    const repeatedB = `src/parser.ts:44:9 error TS2345: expected B got C ${"antidisestablishment ".repeat(400)}`;
    const failA = buildGoalFailureSignature({ checkId: "check-1", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE", stdoutExcerpt: `not ok 1 - compiler failure A\n${repeatedA}`, workspaceRoot: f.workspace });
    const failB = buildGoalFailureSignature({ checkId: "check-1", exitCode: 1, signal: null, failureKind: "PRODUCT_FAILURE", stdoutExcerpt: `not ok 1 - compiler failure B\n${repeatedB}`, workspaceRoot: f.workspace });
    const first = evaluateGoalProgress({ state: state0, attempt: syntheticAttempt(state0, baseline, "att-a", 1, H("a"), failA), recordedAt: "2026-12-20T00:00:00.000Z" });
    const second = evaluateGoalProgress({ state: first.state, attempt: syntheticAttempt(first.state, baseline, "att-b", 2, H("b"), failB), recordedAt: "2026-12-20T00:00:01.000Z" });
    assert.equal(second.decision.action, "retry");
    const prepared = prepareGoalPromptProjection({
      state: second.state,
      contract,
      requirements: [{ id: "R1", text: "fix the parser" }],
      limits: { maxTurns: 10, maxTokens: null, timeoutMs: null, checkTimeoutMs: 120_000, turnsUsed: 2, activeMs: 0 },
      contextCapacityTokens: 8192,
      completionReserveTokens: 512,
      toolResponseReserveTokens: 512,
      model: "model-a",
      archiveReferences: [],
      recordedAt: "2026-12-20T00:00:02.000Z",
      manager: f.store.manager,
      goalId: "goal-projection-two-causes",
    });
    assert.equal(prepared.ok, true);
    if (!prepared.ok) return;
    assert.match(prepared.projection.prompt, /compiler failure B/);
    assert.match(prepared.projection.prompt, /compiler failure A/, "the older distinct cause is summarized");
    assert.ok(prepared.projection.prompt.length < repeatedA.length + repeatedB.length, "superseded compiler dumps are omitted from the prompt");
    assert.equal(prepared.projection.olderCauses.length, 1);
    assert.equal(prepared.projection.olderCauses[0]?.firstAttemptId, "att-a");
    assert.equal(prepared.projection.olderCauses[0]?.resolved, false);
    assert.ok(prepared.projection.afterTokens <= prepared.projection.tokenBound);
    assert.equal(f.store.manager.readArchive("goal-projection-two-causes").byCompaction?.size, 2);
  } finally {
    f.cleanup();
  }
});

test("GOAL2 live: mandatory projection content that cannot fit the context capacity pauses CONTEXT_LIMIT before retrying", async () => {
  const f = wiringFixture();
  const { executor, attempts } = programmableGoalExecutor(f.workspace, () => {
    fs.writeFileSync(path.join(f.workspace, "base.txt"), "changed\n");
  });
  f.config.contextLimit = 1_000;
  let verifyCalls = 0;
  try {
    const orchestrator = new GoalOrchestrator(f.config, orchestratorOptions(f, executor, async () => {
      verifyCalls++;
      return commandResult(`not ok 1 - over budget\n${nodeReport(0, 1)}`, 1);
    }));
    const result = await orchestrator.start("Pause when mandatory context cannot fit", {
      verify: ["npm test"], checkTimeoutMs: 120_000, checkTimeoutExplicit: true,
    });
    assert.equal(result.status, "PAUSED", result.reason);
    assert.match(result.reason ?? "", /CONTEXT_LIMIT/);
    assert.equal(attempts(), 1, "no second attempt when the mandatory projection cannot fit");
    assert.equal(verifyCalls, 1);
    assert.equal(result.progress?.projection, null);
  } finally {
    f.cleanup();
  }
});

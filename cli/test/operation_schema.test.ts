import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { OperationStore } from "../src/core/operation_runner.js";
import { ConvergenceScheduler } from "../src/core/scheduler.js";
import { ResourceRegistry } from "../src/core/resources.js";
import { newOperation, type DurableOperationState } from "../src/core/operation.js";
import {
  CURRENT_OPERATION_SCHEMA_VERSION,
  InvalidOperationStateError,
  UnsupportedOperationSchemaError,
  effectiveConcurrency,
  migrateOperationState,
  validateOperationState,
} from "../src/core/operation_schema.js";
import { validateOperationSpec, OperationSpecError } from "../src/operation_cli.js";
import { buildOperationView, renderOperationView } from "../src/operation_view.js";
import type { ResourceDescriptor } from "../src/core/resources.js";

const NOW = Date.parse("2026-10-31T12:00:00.000Z");
const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("operation declaration bounds unresolved reviewer assumptions and durable validation rejects malformed state", () => {
  const base = newOperation("assumptions", "review", [{ id: "review", prompt: "review", unresolvedAssumptions: ["legacy behavior is intentional"] }], [resource("primary")], NOW);
  assert.deepEqual(base.units[0].unresolvedAssumptions, ["legacy behavior is intentional"]);
  assert.throws(() => newOperation("too-many", "review", [{ id: "review", prompt: "review", unresolvedAssumptions: Array.from({ length: 33 }, () => "assumption") }], [resource("primary")], NOW), /unresolvedAssumptions/);
  const corrupted = structuredClone(base);
  corrupted.units[0].unresolvedAssumptions = [1] as unknown as string[];
  assert.throws(() => validateOperationState(corrupted), /unresolvedAssumptions/);
});

test("operation declarations retain bounded acceptance criteria", () => {
  const criteria = ["The command exits successfully for an empty input.", "The result is persisted across restart."];
  const base = newOperation("acceptance-criteria", "implement a durable command", [{ id: "work", prompt: "implement", acceptanceCriteria: criteria }], [resource("primary")], NOW);
  assert.deepEqual(base.units[0].acceptanceCriteria, criteria);
  const malformed = structuredClone(base);
  malformed.units[0].acceptanceCriteria = [" "];
  assert.throws(() => validateOperationState(malformed), /acceptanceCriteria/);
  assert.throws(() => newOperation("too-many-criteria", "implement", [{ id: "work", prompt: "implement", acceptanceCriteria: Array.from({ length: 33 }, (_, i) => `criterion ${i}`) }], [resource("primary")], NOW), /acceptanceCriteria/);
});

test("v19 migration preserves legacy operations without inventing criteria or candidate checkpoints", () => {
  const legacy = JSON.parse(JSON.stringify(newOperation("v19-operation", "legacy operation", [{ id: "work", prompt: "work" }], [resource("primary")], NOW))) as any;
  legacy.schemaVersion = 19;

  const migrated = migrateOperationState(legacy);

  assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  assert.equal(migrated.units[0].acceptanceCriteria, undefined);
  assert.equal(migrated.git, undefined);
});

test("v20 migration does not invent a completed result for an existing frozen candidate", () => {
  const legacy = JSON.parse(JSON.stringify(newOperation("v20-operation", "candidate only", [{ id: "work", prompt: "work" }], [resource("primary")], NOW))) as any;
  legacy.schemaVersion = 20;
  legacy.git = {
    isolate: true, repoRoot: "/repo", baseRef: "HEAD", baseCommit: "1".repeat(40),
    integrationBranch: "nexus/op-test/integration", integrationWorktree: "/repo/.nexus/worktrees/op-test/integration",
    baseDir: "/repo/.nexus/worktrees/op-test", units: { work: {
      branch: "nexus/op-test/work", worktree: "/repo/.nexus/worktrees/op-test/units/work", baseCommit: "1".repeat(40),
      frozenCandidate: { unitId: "work", baseRevision: "1".repeat(40), candidateRevision: "2".repeat(40), baseTree: "3".repeat(40), candidateTree: "4".repeat(40), changedPaths: ["src/file.ts"], patchSha256: "a".repeat(64) },
    } },
  };

  const migrated = migrateOperationState(legacy);
  assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  assert.equal(migrated.git!.qualityGateRequired, true, "legacy isolated operations fail closed into the quality gate");
  assert.equal(migrated.git!.units.work.frozenCandidate!.unitId, "work");
  assert.equal(migrated.git!.units.work.pendingIntegration, undefined);
});

test("durable Git candidate checkpoints validate exact revisions, paths, and digest", () => {
  const state = newOperation("frozen-candidate-schema", "capture a candidate", [{ id: "work", prompt: "work" }], [resource("primary")], NOW);
  const revision = "1".repeat(40);
  const candidate = {
    unitId: "work", baseRevision: revision, candidateRevision: "2".repeat(40),
    baseTree: "3".repeat(40), candidateTree: "4".repeat(40), changedPaths: ["src/file.ts"], patchSha256: "a".repeat(64),
  };
  state.git = {
    isolate: true, qualityGateRequired: true, repoRoot: "/repo", baseRef: "HEAD", baseCommit: revision,
    integrationBranch: "nexus/op-test/integration", integrationWorktree: "/repo/.nexus/worktrees/op-test/integration",
    baseDir: "/repo/.nexus/worktrees/op-test", units: { work: { branch: "nexus/op-test/work", worktree: "/repo/.nexus/worktrees/op-test/units/work", baseCommit: revision, frozenCandidate: candidate } },
  };
  state.git.units.work.pendingIntegration = { summary: "done", outcome: "PASSED" };
  assert.doesNotThrow(() => validateOperationState(state));

  state.git.units.work.pendingIntegration = { summary: "done", outcome: "PASSED" };
  delete state.git.units.work.frozenCandidate;
  assert.throws(() => validateOperationState(state), /pendingIntegration without a frozenCandidate/);
  state.git.units.work.frozenCandidate = candidate;
  state.git.units.work.pendingIntegration = { summary: "done", outcome: "PASSED", verification: { command: "test", status: "PASSED", hasExecutedTests: true, candidateId: "not-a-digest" } };
  assert.throws(() => validateOperationState(state), /invalid pendingIntegration result/);

  state.git.units.work.pendingIntegration = undefined;
  state.git.units.work.frozenCandidate!.changedPaths = ["../outside.ts"];
  assert.throws(() => validateOperationState(state), /invalid frozenCandidate/);
});

function resource(id: string, overrides: Partial<ResourceDescriptor> = {}): ResourceDescriptor {
  return { id, provider: "https://api.test", endpoint: "https://api.test/v1", model: `model-${id}`, capabilities: ["tools"], rank: 0, ...overrides };
}

function state(): DurableOperationState {
  return newOperation(
    "op-schema",
    "Exercise the operation schema",
    [
      { id: "impl", prompt: "Implement it", role: "implementer" },
      { id: "test", prompt: "Test it", role: "tester", dependsOn: ["impl"] },
    ],
    [resource("primary"), resource("secondary", { rank: 1 })],
    NOW,
  );
}

/** The v1.0.0 document shape: current fields removed, schemaVersion 1. */
function asV1Document(op: DurableOperationState): any {
  const raw: any = JSON.parse(JSON.stringify(op));
  raw.schemaVersion = 1;
  delete raw.messages;
  delete raw.policy.maxConcurrentUnits;
  for (const unit of raw.units) delete unit.contextBudget;
  for (const r of raw.resources) delete r.maxConcurrentUnits;
  return raw;
}

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v11-schema-"));
}

test("a v1 operation document migrates by adding the schema version and nothing else", () => {
  const v1 = asV1Document(state());
  const before = JSON.parse(JSON.stringify(v1));
  const migrated = migrateOperationState(v1);

  assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  assert.deepEqual({ ...migrated, schemaVersion: 1 }, before, "the migration changed more than the schema version");
  assert.deepEqual(v1, before, "the migration mutated its input");
  assert.equal(migrated.messages, undefined, "the migration must not materialise optional collections");
  assert.equal(migrated.policy.maxConcurrentUnits, undefined, "an unset limit must stay unset so v1 schedules as before");
});

test("a v6 operation migrates to v7 without inventing stall state", () => {
  const v6 = JSON.parse(JSON.stringify(state())) as any;
  v6.schemaVersion = 6;
  delete v6.policy.maxStallsPerFingerprint;
  for (const unit of v6.units) delete unit.failureStalls;
  const before = JSON.parse(JSON.stringify(v6));

  const migrated = migrateOperationState(v6);

  assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  assert.deepEqual({ ...migrated, schemaVersion: 6 }, before, "v6 migration must preserve fields and add only the new schema version");
  assert.ok(migrated.units.every((unit) => unit.failureStalls === undefined), "migration must not invent prior failures");
});

test("a v10 operation gains empty provider-outcome accounting without inventing past outcomes", () => {
  const v10 = JSON.parse(JSON.stringify(state())) as any;
  v10.schemaVersion = 10;
  delete v10.inferenceOutcomeUnknowns;
  delete v10.pendingInferenceCalls;

  const migrated = migrateOperationState(v10);

  assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  assert.equal(migrated.inferenceOutcomeUnknowns, 0);
  assert.deepEqual(migrated.pendingInferenceCalls, []);
  assert.equal(migrated.inferenceCalls, v10.inferenceCalls, "migration preserves request accounting without claiming earlier unknown outcomes");
});

test("the migrated state schedules exactly as the v1 state did", () => {
  const v1 = asV1Document(state());
  const migrated = migrateOperationState(v1);
  assert.deepEqual(
    migrated.units.map((u) => ({ id: u.id, dependsOn: u.dependsOn, status: u.status })),
    (v1.units as Array<{ id: string; dependsOn: string[]; status: string }>).map((u) => ({ id: u.id, dependsOn: u.dependsOn, status: u.status })),
  );
  assert.equal(effectiveConcurrency(migrated), 1);

  // The criterion is about scheduling, not shape: run the real scheduler over both and compare the due-sets.
  const decide = (op: DurableOperationState) => {
    const clock = { now: () => NOW };
    const scheduler = new ConvergenceScheduler(op, new ResourceRegistry(op.resources, op.conditions, clock), clock.now);
    const decision = scheduler.decide();
    assert.equal(decision.kind, "run");
    return decision.kind === "run" ? decision.assignments.map((a) => [a.unit.id, a.resource.id]) : [];
  };
  assert.deepEqual(decide(migrated), decide(asV1Document(state()) as DurableOperationState));
});

test("a record from a newer build is refused, not quarantined", (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OperationStore(dir, path.join(dir, "tasks"), dir);
  const op = state();
  store.save(op);
  const file = store.manager.getStateFilePath(op.id);

  // Simulate a record written by a later build.
  const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  raw.operation.schemaVersion = CURRENT_OPERATION_SCHEMA_VERSION + 1;
  fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });

  assert.throws(() => store.load(op.id), UnsupportedOperationSchemaError);
  // Every load path must agree; a status listing must not silently drop the operation either.
  assert.throws(() => store.loadForInspection(op.id), UnsupportedOperationSchemaError);
  assert.throws(() => store.list(), UnsupportedOperationSchemaError);
  assert.ok(fs.existsSync(file), "a newer record must stay readable, not be renamed away");
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".corrupt-")), []);
});

test("a non-integer or impossible version is an invalid record, not a newer one", () => {
  for (const version of ["2", 1.5, -1, null]) {
    assert.throws(() => migrateOperationState({ ...asV1Document(state()), schemaVersion: version }), InvalidOperationStateError, String(version));
  }
});

test("structural invariants name the field and the unit", () => {
  const base = state();
  const cases: Array<[string, (op: DurableOperationState) => void, RegExp]> = [
    ["operation status", (op) => { (op as any).status = "FINISHED"; }, /invalid status \(FINISHED\)/],
    ["unit status", (op) => { (op.units[0] as any).status = "DONE"; }, /unit 'impl' has an invalid status \(DONE\)/],
    ["applied decision action", (op) => { (op as any).decisions = [{ action: { kind: "execute_shell" } }]; }, /unknown decision action \(execute_shell\)/],
    ["offered decision action", (op) => { (op.units[0] as any).blocked = { decision: { options: [{ action: { kind: "execute_shell" } }] } }; }, /unknown decision action \(execute_shell\)/],
    ["duplicate id", (op) => { op.units[1].id = op.units[0].id; }, /duplicate work unit id 'impl'/],
    ["unknown dependency", (op) => { op.units[1].dependsOn = ["nope"]; }, /depends on unknown unit 'nope'/],
    ["zero budget", (op) => { op.units[0].contextBudget = 0; }, /unit 'impl' has an invalid contextBudget/],
    ["bad policy limit", (op) => { op.policy.maxConcurrentUnits = 0; }, /policy.maxConcurrentUnits must be an integer from 1 to 64/],
    ["bad stall policy", (op) => { op.policy.maxStallsPerFingerprint = 0; }, /policy.maxStallsPerFingerprint must be a safe integer/],
    ["malformed persisted stall counter", (op) => { (op.units[0] as any).failureStalls = { "cause|reason:x": { count: "bad", lastAt: "2026-10-31T12:00:00.000Z", reason: "failure" } }; }, /failureStalls\['cause\|reason:x'\] is invalid/],
    ["persisted stall counter beyond policy", (op) => { (op.units[0] as any).failureStalls = { "cause|reason:x": { count: 4, lastAt: "2026-10-31T12:00:00.000Z", reason: "failure" } }; }, /failureStalls\['cause\|reason:x'\] is invalid/],
    ["bad resource slot", (op) => { op.resources[0].maxConcurrentUnits = 99; }, /resource 'primary'.maxConcurrentUnits/],
    ["bad receipt", (op) => { op.integrations = [{ unitId: "impl" } as any]; }, /missing its unitId or integratedCommit/],
    ["truncated passing merged check", (op) => {
      op.integrations = [{
        unitId: "impl", integratedCommit: "commit",
        mergedChecks: [{ command: "npm test", owners: ["operator"], status: "PASSED", outputTruncated: true }],
      } as any];
    }, /invalid files, tests or mergedChecks/],
  ];
  for (const [label, mutate, expected] of cases) {
    const op = JSON.parse(JSON.stringify(base)) as DurableOperationState;
    mutate(op);
    assert.throws(() => validateOperationState(op), expected, label);
  }
});

test("current isolated operation records require an explicit quality-gate policy", () => {
  const op = state();
  op.git = {
    isolate: true, qualityGateRequired: true, repoRoot: "/repo", baseRef: "HEAD", baseCommit: "1".repeat(40),
    integrationBranch: "nexus/op-test/integration", integrationWorktree: "/repo/.nexus/worktrees/op-test/integration",
    baseDir: "/repo/.nexus/worktrees/op-test", units: {},
  };
  assert.doesNotThrow(() => validateOperationState(op));
  delete (op.git as any).qualityGateRequired;
  assert.throws(() => validateOperationState(op), /qualityGateRequired=true/);
  (op.git as any).qualityGateRequired = false;
  assert.throws(() => validateOperationState(op), /qualityGateRequired=true/);
});

test("operation store refuses invalid lifecycle state before persisting it", (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OperationStore(dir, path.join(dir, "tasks"), dir);
  const op = state();
  (op.units[0] as any).status = "DONE";

  assert.throws(() => store.save(op), InvalidOperationStateError);
  assert.equal(store.has(op.id), false, "invalid operation state must never become a durable unreadable record");
});

test("operation store quarantines an invalid persisted unit status on load", (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OperationStore(dir, path.join(dir, "tasks"), dir);
  const op = state();
  store.save(op);
  const file = store.manager.getStateFilePath(op.id);
  const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  raw.operation.units[0].status = "DONE";
  fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });

  assert.throws(() => store.load(op.id), /invalid status \(DONE\).*quarantined to/);
  assert.ok(!fs.existsSync(file), "invalid operation state must not remain live after failed load");
});

test("a resource slot count out of range is refused at creation, so the record can always be reloaded", (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const value of [0, 65, 1.5]) {
    assert.throws(
      () => newOperation("op", "o", [{ id: "u1", prompt: "x" }], [resource("r1", { maxConcurrentUnits: value })], NOW),
      /resource 'r1'.maxConcurrentUnits must be an integer from 1 to 64/,
    );
  }
  // A value the spec validator refuses must never reach the store; if it did, every later load would fail.
  assert.throws(() => validateOperationSpec({ objective: "o", units: [{ id: "u1", prompt: "x" }], resources: [{ id: "r1", endpoint: "https://a.test", model: "m", maxConcurrentUnits: 0 }] }), OperationSpecError);
});

test("newOperation rejects an out-of-range concurrency and accepts a valid one", () => {
  const spec = [{ id: "u1", prompt: "do it" }];
  for (const value of [0, -1, 1.5, 65, 1000]) {
    assert.throws(() => newOperation("op", "o", spec, [resource("r")], NOW, { maxConcurrentUnits: value }), /maxConcurrentUnits/);
  }
  assert.equal(newOperation("op", "o", spec, [resource("r")], NOW, { maxConcurrentUnits: 2, executionBudget: { cpuMilli: 2000, memoryBytes: 2048 } }).policy.maxConcurrentUnits, 2);
});

test("parallel specs require valid aggregate and per-unit reservations", () => {
  const base = {
    objective: "parallel work",
    git: { isolate: true },
    policy: { maxConcurrentUnits: 2, executionBudget: { cpuMilli: 1000, memoryBytes: 1024 } },
    units: [{ id: "a", prompt: "a", executionResources: { cpuMilli: 600, memoryBytes: 512 } }, { id: "b", prompt: "b", executionResources: { cpuMilli: 600, memoryBytes: 512 } }],
  };
  assert.throws(() => validateOperationSpec({ ...base, units: [{ ...base.units[0] }, { id: "b", prompt: "b" }] }), /requires work unit 'b'.executionResources/);
  assert.throws(() => validateOperationSpec({ ...base, policy: { ...base.policy, executionBudget: { cpuMilli: 500, memoryBytes: 1024 } } }), /exceed policy.executionBudget/);
  assert.throws(() => validateOperationSpec({ ...base, policy: { ...base.policy, executionBudget: { cpuMilli: 0, memoryBytes: 1024 } } }), /cpuMilli must be a positive safe integer/);
});

test("the store keeps a byte-identical pre-migration copy before the first v2 write", (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseDir = path.join(dir, "tasks");
  const store = new OperationStore(dir, baseDir, dir);
  const op = state();
  store.save(op);
  const file = store.manager.getStateFilePath(op.id);

  const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  raw.operation = asV1Document({ ...op, id: op.id });
  const v1Bytes = Buffer.from(JSON.stringify(raw));
  fs.writeFileSync(file, v1Bytes, { mode: 0o600 });

  const loaded = store.load(op.id);
  assert.equal(loaded.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  store.save(loaded);

  const backup = `${file}.pre-migration-v1`;
  assert.ok(fs.existsSync(backup), "a pre-migration copy must exist");
  assert.deepEqual(fs.readFileSync(backup), v1Bytes, "the copy must be the exact record that was migrated");

  // A second save must not replace the backup with the migrated bytes.
  store.save(store.load(op.id));
  assert.deepEqual(fs.readFileSync(backup), v1Bytes);
});

test("an existing pre-migration copy with different content fails the save closed", (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OperationStore(dir, path.join(dir, "tasks"), dir);
  const op = state();
  store.save(op);
  const file = store.manager.getStateFilePath(op.id);
  const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  raw.operation = asV1Document({ ...op, id: op.id });
  fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
  fs.writeFileSync(`${file}.pre-migration-v1`, "not the record", { mode: 0o600 });

  assert.throws(() => store.save(store.load(op.id)), /already exists with different content/);
  assert.equal(fs.readFileSync(`${file}.pre-migration-v1`, "utf-8"), "not the record");
});

test("the spec validator rejects publish, unknown keys and a bad limit with an actionable message", () => {
  const valid = {
    objective: "Ship it",
    git: { isolate: true },
    policy: { maxConcurrentUnits: 2, executionBudget: { cpuMilli: 1000, memoryBytes: 1024 } },
    units: [{ id: "u1", prompt: "do it", role: "implementer", executionResources: { cpuMilli: 500, memoryBytes: 512 }, requires: { independentOf: [] }, unresolvedAssumptions: ["existing callers depend on this behavior"], acceptanceCriteria: ["Existing callers retain their behavior."] }],
    resources: [{ id: "r1", endpoint: "https://api.test", model: "m" }],
  };
  assert.doesNotThrow(() => validateOperationSpec(valid));
  assert.doesNotThrow(() => validateOperationSpec(JSON.parse(JSON.stringify(valid))));

  const cases: Array<[unknown, RegExp]> = [
    [{ ...valid, git: { isolate: true, publish: "pr" } }, /git\.publish is not supported in this version/],
    [{ ...valid, units: [{ id: "u1", prompt: "x", depends: ["u2"] }] }, /unknown unit 'u1' key 'depends' \(did you mean 'dependsOn'\?\)/],
    [{ ...valid, unitz: [] }, /unknown spec key 'unitz'/],
    [{ ...valid, policy: { maxConcurrent: 2 } }, /unknown policy key 'maxConcurrent'/],
    [{ ...valid, policy: { maxConcurrentUnits: 0 } }, /must be an integer from 1 to 64/],
    [{ ...valid, units: [{ id: "u1", prompt: "x", role: "wizard" }] }, /unknown role 'wizard'/],
    [{ ...valid, units: [{ id: "u1", prompt: "x", unresolvedAssumptions: [1] }] }, /unresolvedAssumptions/],
    [{ ...valid, units: [{ id: "u1", prompt: "x", acceptanceCriteria: [] }] }, /acceptanceCriteria/],
    [{ ...valid, units: [{ id: "u1", prompt: "x", requires: { minContexts: 1 } }] }, /unknown unit 'u1' requires key 'minContexts'/],
    [{ ...valid, units: [] }, /non-empty 'units' array/],
    [{ ...valid, resources: [{ id: "r1", endpoint: "https://api.test", model: "m", maxConcurrentUnits: 99 }] }, /resource 'r1'.maxConcurrentUnits must be an integer from 1 to 64/],
    [{ ...valid, objective: "  " }, /non-empty 'objective'/],
  ];
  for (const [spec, expected] of cases) {
    assert.throws(() => validateOperationSpec(spec), expected);
  }
});

test("the CLI refuses a spec with git.publish before creating an operation", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v11-spec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  const stateDir = path.join(root, "state");
  const specPath = path.join(root, "op.json");
  fs.writeFileSync(
    specPath,
    JSON.stringify({ objective: "Ship it", git: { isolate: true, publish: "pr" }, units: [{ id: "u1", prompt: "do it" }] }),
  );

  let status = 0;
  let stderr = "";
  try {
    execFileSync(process.execPath, ["--import", "tsx", path.join(cliDir, "src/index.ts"), "operation", "run", specPath, "-w", workspace], {
      cwd: cliDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config"), NEXUS_STATE_DIR: stateDir, NO_COLOR: "1" },
    });
  } catch (error: any) {
    status = Number(error?.status ?? -1);
    stderr = String(error?.stderr ?? "");
  }
  assert.equal(status, 2, stderr);
  assert.match(stderr, /git\.publish is not supported in this version/);
  assert.deepEqual(fs.existsSync(path.join(stateDir, "tasks")) ? fs.readdirSync(path.join(stateDir, "tasks")) : [], []);
});

test("a tampered status renders as visible control pictures, never as an escape sequence", () => {
  const op = state();
  const hostile = `\u001b]52;c;${Buffer.from("evil").toString("base64")}\u0007`;
  op.status = hostile as any;
  op.units[0].status = hostile as any;
  const rendered = renderOperationView(buildOperationView(op), { width: 200 });
  assert.doesNotMatch(rendered, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
  assert.match(rendered, /␛/);
});

test("ACC-V11-SCHEMA-04: an invalid operation document is quarantined on load, never silently skipped", (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OperationStore(dir, path.join(dir, "tasks"), dir);
  const op = state();
  store.save(op);
  const file = store.manager.getStateFilePath(op.id);
  const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  raw.operation.units[0].contextBudget = 0;
  fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });

  assert.throws(() => store.load(op.id), /is invalid: .*contextBudget.*quarantined to/);
  assert.equal(fs.existsSync(file), false, "the invalid record must be moved aside");
  assert.equal(fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".corrupt-")).length, 1);
});

test("a real v1.0.0 record captured from the v1.0.0 tag loads, migrates and schedules identically", (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  const baseDir = path.join(dir, "tasks");
  fs.mkdirSync(baseDir, { recursive: true });

  // Produced by running the v1.0.0 tag's own OperationStore (see the fixture's README); the only edit is the
  // embedded workspace path, which the store binds a record to.
  const fixturePath = path.join(cliDir, "test", "fixtures", "operation-v1.json");
  const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf-8"));
  assert.equal(fixture.operation.schemaVersion, 1, "the fixture must be a v1.0.0 operation document");
  assert.equal(fixture.messages, undefined, "a v1.0.0 envelope has no v2 message array");
  fixture.workspacePath = workspace;
  fixture.workspace = workspace;
  const file = path.join(baseDir, `${fixture.taskId}.json`);
  const bytes = Buffer.from(JSON.stringify(fixture));
  fs.writeFileSync(file, bytes, { mode: 0o600 });

  const store = new OperationStore(workspace, baseDir, dir);
  const loaded = store.load(fixture.taskId);
  assert.equal(loaded.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  assert.equal(loaded.id, "op-v100-fixture");
  assert.deepEqual(loaded.units.map((u) => u.id), ["impl", "test"]);
  assert.equal(loaded.units[0].status, "COMPLETE", "the recorded status survives the migration");
  assert.equal(loaded.units[1].dependsOn[0], "impl");
  assert.equal(loaded.policy.maxConcurrentUnits, undefined, "a v1.0.0 operation has no concurrency limit");
  assert.equal(effectiveConcurrency(loaded), 1);

  store.save(loaded);
  assert.deepEqual(fs.readFileSync(`${file}.pre-migration-v1`), bytes, "the copy is the exact v1.0.0 record");
  const decide = (op: DurableOperationState) => {
    const clock = { now: () => NOW };
    const decision = new ConvergenceScheduler(op, new ResourceRegistry(op.resources, op.conditions, clock), clock.now).decide();
    return decision.kind === "run" ? decision.assignments.map((a) => [a.unit.id, a.resource.id]) : decision.kind;
  };
  assert.deepEqual(decide(loaded), [["test", "primary"]], "the migrated record schedules its runnable unit on the preferred resource");
});


test("GOAL3 schema 26 retains explicitly selected caps equal to old defaults", () => {
  const caps = { maxWaitMs: 12 * 60 * 60_000, maxRunsPerUnit: 25, maxTotalActiveMs: 4_320 * 60_000, maxInferenceCalls: 1000 };
  const original = { ...state(), schemaVersion: 26, policy: { ...state().policy, ...caps } };
  const migrated = migrateOperationState(original);
  for (const key of Object.keys(caps) as Array<keyof typeof caps>) assert.equal(migrated.policy[key], caps[key]);
  assert.deepEqual(original.policy, { ...state().policy, ...caps });
});

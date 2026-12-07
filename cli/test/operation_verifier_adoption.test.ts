import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { newOperation } from "../src/core/operation.js";
import { newOperationGitState, planOperationGit } from "../src/core/operation_git.js";
import { OperationStore } from "../src/core/operation_runner.js";
import { CURRENT_OPERATION_SCHEMA_VERSION, qualityChangeBindingSha256, validateOperationState } from "../src/core/operation_schema.js";
import { adoptCurrentVerifierPolicy } from "../src/operation_cli.js";
import { qualityReviewInstructionsDigest } from "../src/core/quality_review_prompts.js";
import { applyOperatorDecision } from "../src/core/operation_runner.js";
import type { HarnessConfig } from "../src/types.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function legacyIsolatedOperation(root: string, id: string, blockedCandidate = false) {
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  execFileSync("git", ["init", "--quiet"], { cwd: workspace });
  execFileSync("git", ["-c", "user.name=Verifier Adoption Test", "-c", "user.email=verifier-adoption@example.invalid", "commit", "--allow-empty", "--quiet", "-m", "base"], { cwd: workspace });
  const stateDir = path.join(root, "state");
  const store = new OperationStore(workspace, path.join(stateDir, "tasks"));
  const state = newOperation(id, "Resume a legacy isolated operation safely", [{ id: "edit", prompt: "Make the requested change.", acceptanceCriteria: ["The requested file is present."] }], [
    { id: "fixture", provider: "fixture", endpoint: "http://127.0.0.1:1/v1", model: "fixture-model", capabilities: ["tools"], rank: 0 },
  ], Date.now());
  state.git = newOperationGitState(planOperationGit(workspace, id));
  if (blockedCandidate) {
    const unit = state.units[0];
    const at = new Date().toISOString();
    const baseRevision = state.git.baseCommit;
    const candidateRevision = "2".repeat(40);
    const baseTree = "3".repeat(40);
    const candidateTree = "4".repeat(40);
    const patchSha256 = "a".repeat(64);
    const decision = {
      id: "edit#1", unitId: "edit" as const, cause: "INTEGRATION_FAILED" as const,
      question: "The candidate is blocked because its verifier policy is missing.",
      options: [{ id: "1", label: "stop the operation", action: { kind: "cancel_operation" as const } }],
    };
    unit.status = "BLOCKED";
    unit.blocked = { since: at, reason: "no mandatory trusted typed verification checks are configured", decision };
    state.status = "BLOCKED";
    state.blocked = { since: at, decisions: [structuredClone(decision)] };
    state.git.units.edit = {
      branch: `nexus/${id}/edit`, worktree: path.join(workspace, ".nexus", "worktrees", id, "edit"), baseCommit: state.git.baseCommit,
      frozenCandidate: { unitId: "edit", baseRevision, candidateRevision, baseTree, candidateTree, changedPaths: ["README.md"], patchSha256 },
      pendingIntegration: { summary: "The implementation unit completed.", outcome: "IMPLEMENTED" },
    };
    const binding = {
      changeId: "change-1", sourceUnitId: "edit", workspaceId: createHash("sha256").update(path.resolve(workspace)).digest("hex"), baseTree, headTree: candidateTree,
      repositoryIdentity: "github.com/example/nexus", taskIntent: "Make the requested change safely.",
      acceptanceCriteria: ["The requested file is present."], changedPaths: ["README.md"],
      baseRevision, candidateRevision, patchSha256, acceptanceDigest: "b".repeat(64), baseInstructions: [],
      instructionsDigest: qualityReviewInstructionsDigest([]), checkConfigDigest: "c".repeat(64),
    };
    state.qualityChanges.push({
      formatVersion: 1, binding: { ...binding, bindingSha256: qualityChangeBindingSha256(binding) },
      checkRuns: [], reviewRuns: [], findingDispositions: [], deliveryAttempts: [],
    });
  } else {
    state.status = "PAUSED";
    state.pauseReason = "Legacy operation needs a verifier policy.";
  }
  store.save(state);

  // Simulate an operation written by v24, before current verifier admission.
  const task = store.manager.loadTaskState(id);
  assert.ok(task?.operation);
  if (blockedCandidate) assert.equal(qualityChangeBindingSha256(task.operation.qualityChanges[0].binding), task.operation.qualityChanges[0].binding.bindingSha256, "the production-shaped hashed workspace identity remains intact before migration");
  task.operation.schemaVersion = CURRENT_OPERATION_SCHEMA_VERSION - 1;
  delete task.operation.git?.verificationChecks;
  delete task.operation.git?.verificationPolicyAdoption;
  store.manager.saveTaskState(task);
  if (blockedCandidate) {
    const migratedRecord = store.manager.loadTaskState(id)?.operation?.qualityChanges[0];
    assert.ok(migratedRecord);
    assert.equal(qualityChangeBindingSha256(migratedRecord.binding), migratedRecord.binding.bindingSha256, "the legacy write must preserve the bound quality fields");
  }
  return { workspace, stateDir, store };
}

test("operator can explicitly adopt current verifiers for a legacy operation without resuming it", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-verifier-policy-adoption-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = "legacy-verifier-adoption";
  const { workspace, stateDir, store } = legacyIsolatedOperation(root, id);
  const server = http.createServer((_request, response) => {
    response.writeHead(500);
    response.end("unexpected provider request");
  });
  t.after(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  let requests = 0;
  server.on("request", () => { requests++; });
  let stdout = "";
  let stderr = "";
  const child = spawn(process.execPath, [
    "--import", "tsx", path.join(cliDir, "src/index.ts"),
    "--authoritative-verifier", "npm test", "operation", "adopt-verifier-policy", id,
    "--reason", "Resume only after adding the release test suite as a fresh candidate check.",
    "--workspace", workspace, "--endpoint", `http://127.0.0.1:${address.port}/v1`, "--model", "fixture-model",
  ], {
    cwd: cliDir,
    env: {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, ".config"),
      NEXUS_STATE_DIR: stateDir,
      NEXUS_TRUST_WORKSPACE: "1",
      NO_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`policy adoption command exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 30_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });

  assert.equal(result.signal, null, stderr);
  assert.equal(result.code, 0, `stdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stdout, /No work was resumed/);
  assert.equal(requests, 0, "adoption must not dispatch a model request");
  // Recovery after process loss must use the durable record, not the writer's in-memory copy.
  const recoveredStore = new OperationStore(workspace, path.join(stateDir, "tasks"));
  const saved = recoveredStore.load(id);
  assert.equal(saved.status, "PAUSED", "adoption is a persistence step; resume remains an explicit operator action");
  assert.deepEqual(saved.git?.verificationChecks, [{
    id: "nexus-operator-adopted-1", purpose: "Run the operator-configured verifier on the frozen candidate",
    command: "npm test", requirement: "required", cwd: ".", timeoutMs: 300_000,
  }]);
  const adoption = saved.git?.verificationPolicyAdoption;
  assert.ok(adoption);
  assert.deepEqual(adoption, {
    source: "current-operator-policy",
    adoptedAt: adoption.adoptedAt,
    actor: os.userInfo().username,
    reason: "Resume only after adding the release test suite as a fresh candidate check.",
    checkIds: ["nexus-operator-adopted-1"],
    recoveryDecisions: [],
  });
  assert.ok(fs.existsSync(`${store.manager.getStateFilePath(id)}.pre-migration-v${CURRENT_OPERATION_SCHEMA_VERSION - 1}`), "the original v24 operation must be preserved before the v25 adoption write");
  const invalidAdoption = structuredClone(saved);
  invalidAdoption.git!.verificationPolicyAdoption!.checkIds = ["missing-check"];
  assert.throws(() => validateOperationState(invalidAdoption), /invalid git.verificationPolicyAdoption/);

  const changedChecks = structuredClone(saved);
  changedChecks.git!.verificationChecks![0].command = "echo bypass";
  assert.throws(() => store.save(changedChecks), /accepted verification checks cannot be changed/);
  const changedAdoption = structuredClone(saved);
  changedAdoption.git!.verificationPolicyAdoption!.reason = "rewritten";
  assert.throws(() => store.save(changedAdoption), /adoption record cannot be changed/);
});

test("adoption offers an explicit frozen-candidate re-evaluation without retrying implementation", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-verifier-policy-adoption-frozen-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = "legacy-frozen-candidate";
  const { workspace, stateDir, store } = legacyIsolatedOperation(root, id, true);
  const config = { authoritativeVerifierCommand: "npm test" } as Pick<HarnessConfig, "authoritativeVerifierCommand" | "batchVerifierCommands">;

  const adopted = adoptCurrentVerifierPolicy(store, id, config, "Re-run verification on the preserved candidate.", "operator");
  assert.equal(adopted.status, "BLOCKED", "adoption records a next step but does not run it");
  assert.deepEqual(adopted.git?.verificationPolicyAdoption?.recoveryDecisions, [{
    unitId: "edit", decisionId: "edit#1", optionId: "adopted-verifier-1",
  }]);
  assert.ok(adopted.units[0].blocked?.decision.options.some((option) => option.id === "1" && option.action.kind === "cancel_operation"), "the existing stop choice remains available");
  assert.ok(adopted.units[0].blocked?.decision.options.some((option) => option.id === "adopted-verifier-1" && option.action.kind === "resume_integration"));

  // Simulate a restart between policy adoption and the operator's explicit recovery decision.
  const recoveredStore = new OperationStore(workspace, path.join(stateDir, "tasks"));
  const recovered = recoveredStore.load(id);
  assert.deepEqual(recovered.git?.verificationPolicyAdoption, adopted.git?.verificationPolicyAdoption);
  assert.deepEqual(recovered.units[0].blocked?.decision, adopted.units[0].blocked?.decision);
  const resumed = applyOperatorDecision(recoveredStore, id, "edit#1", "adopted-verifier-1");
  assert.equal(resumed.status, "RUNNING");
  assert.equal(resumed.units[0].status, "RUNNING");
  assert.equal(resumed.git?.units.edit.pendingIntegration?.summary, "The implementation unit completed.", "the operation retains the frozen result instead of authorizing another implementation turn");
  assert.deepEqual(resumed.git?.verificationPolicyAdoption?.recoveryDecisions, adopted.git?.verificationPolicyAdoption?.recoveryDecisions);
});

test("legacy verifier adoption refuses absent policy and save failure leaves execution unstarted", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-verifier-policy-adoption-failure-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { store } = legacyIsolatedOperation(root, "legacy-policy-failure");
  const absentPolicy = { authoritativeVerifierCommand: undefined, batchVerifierCommands: undefined } as Pick<HarnessConfig, "authoritativeVerifierCommand" | "batchVerifierCommands">;
  assert.throws(() => adoptCurrentVerifierPolicy(store, "legacy-policy-failure", absentPolicy, "repair the legacy gate"), /operator-configured verifier/);

  const configured = { authoritativeVerifierCommand: "npm test" } as Pick<HarnessConfig, "authoritativeVerifierCommand" | "batchVerifierCommands">;
  const originalSave = store.save.bind(store);
  store.save = (() => { throw new Error("injected durable-store failure"); }) as typeof store.save;
  assert.throws(() => adoptCurrentVerifierPolicy(store, "legacy-policy-failure", configured, "repair the legacy gate", "operator", () => 1_796_700_000_000), /injected durable-store failure/);
  store.save = originalSave;
  assert.equal(store.load("legacy-policy-failure").git?.verificationChecks, undefined);
  assert.equal(store.load("legacy-policy-failure").status, "PAUSED");

  const readbackFixture = legacyIsolatedOperation(root, "legacy-policy-readback-failure");
  const originalLoad = readbackFixture.store.load.bind(readbackFixture.store);
  let loadCount = 0;
  readbackFixture.store.load = ((id: string) => {
    loadCount++;
    if (loadCount === 2) throw new Error("injected read-back failure");
    return originalLoad(id);
  }) as typeof readbackFixture.store.load;
  assert.throws(() => adoptCurrentVerifierPolicy(readbackFixture.store, "legacy-policy-readback-failure", configured, "repair the legacy gate", "operator", () => 1_796_700_000_000), /durable outcome may be unknown/);
  readbackFixture.store.load = originalLoad;
  assert.deepEqual(readbackFixture.store.load("legacy-policy-readback-failure").git?.verificationChecks?.map((check) => check.command), ["npm test"]);
  assert.equal(readbackFixture.store.load("legacy-policy-readback-failure").status, "PAUSED", "a confirmed write still does not schedule or resume work");
});

/**
 * V132-01 acceptance closure tests:
 * 1. /team admission SIGKILL + resume policy readback (preserves original caps across changed env).
 * 2. Policy-readback mismatch negative test (aborts before dispatch with 0 provider POSTs).
 * 3. Pause/cancel SIGKILL transitions for /goal, /batch, and detached jobs (no auto-resume of uncertain work).
 * 4. Post-verifier-completion / pre-receipt persistence SIGKILL (candidate not falsely accepted or merged).
 * 5. Directory-fsync durability-scope characterization (fsyncDirectoryDurably fail-closed vs writeFileDurably atomic rename).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  driveOperation,
  OperationPolicyReadbackMismatchError,
  OperationStore,
} from "../src/core/operation_runner.js";
import { newOperation, type DurableOperationState } from "../src/core/operation.js";
import {
  fsyncDirectoryDurably,
  withDurableSync,
  writeFileDurably,
} from "../src/core/durable_file.js";
import { TeamOrchestrator } from "../src/team.js";
import type { HarnessConfig } from "../src/types.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeGitRepo(root: string): string {
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  git(workspace, ["init", "-q", "-b", "main"]);
  git(workspace, ["config", "user.email", "test@nexus.invalid"]);
  git(workspace, ["config", "user.name", "Nexus Test"]);
  fs.writeFileSync(path.join(workspace, "base.txt"), "base\n");
  git(workspace, ["add", "."]);
  git(workspace, ["commit", "-qm", "base"]);
  return workspace;
}

async function runChildScript(
  scriptPath: string,
  env: Record<string, string | undefined>,
  preload?: string,
  timeoutMs = 30_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const child = spawn(
    process.execPath,
    ["--import", "tsx", ...(preload ? ["--import", preload] : []), scriptPath],
    {
      cwd: cliDir,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child exceeded ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

test("V132-01: /team admission survives SIGKILL and resumes with saved policy caps before provider dispatch", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13201-team-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);

  let providerRequests = 0;
  let observedPolicy: DurableOperationState["policy"] | undefined;
  const store = new OperationStore(workspace, path.join(stateDir, "tasks"), home);

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();
      return;
    }
    providerRequests++;
    const persisted = store.load("team-admission-crash");
    observedPolicy = { ...persisted.policy };
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "stop after observing resumed team policy", type: "invalid_api_key" } }));
  });
  t.after(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const config: HarnessConfig = {
    endpoint: `http://127.0.0.1:${addr.port}/v1`,
    model: "fixture-model",
    maxSteps: 1,
    temperature: 0,
    workspace,
    shell: "bash",
    operationPolicy: { maxInferenceCalls: 2, maxTotalTokens: 75_000, maxTotalActiveMs: 300_000 },
  };

  const scriptPath = path.join(root, "run-team.mjs");
  fs.writeFileSync(scriptPath, `
    import { TeamOrchestrator } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/team.js")).href)};
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const config = JSON.parse(process.env.TEST_TEAM_CONFIG);
    const store = new OperationStore(config.workspace, process.env.TEST_TASKS_DIR, process.env.HOME);
    const team = new TeamOrchestrator(config, { id: "team-admission-crash", store });
    if (process.env.TEST_ACTION === "start") {
      await team.run("researcher", "Inspect base.txt under bounded team caps");
    } else {
      await team.drive(store.load("team-admission-crash"), { entry: "existing" });
    }
  `);

  const crashPreload = path.join(root, "crash-team-admission.mjs");
  fs.writeFileSync(crashPreload, `
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const origSave = OperationStore.prototype.save;
    let killed = false;
    OperationStore.prototype.save = function(state, ...args) {
      const res = origSave.call(this, state, ...args);
      if (!killed && state.id === "team-admission-crash") {
        killed = true;
        process.kill(process.pid, "SIGKILL");
      }
      return res;
    };
  `);

  const baseEnv = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    NEXUS_STATE_DIR: stateDir,
    TEST_TASKS_DIR: path.join(stateDir, "tasks"),
  };

  const crashed = await runChildScript(
    scriptPath,
    { ...baseEnv, TEST_ACTION: "start", TEST_TEAM_CONFIG: JSON.stringify(config) },
    crashPreload,
  );
  assert.equal(crashed.signal, "SIGKILL", `expected SIGKILL after /team admission\nstderr:\n${crashed.stderr}`);
  assert.equal(providerRequests, 0, "zero provider POSTs may occur before /team admission crash");

  const admitted = store.load("team-admission-crash");
  assert.equal(admitted.policy.maxInferenceCalls, 2);
  assert.equal(admitted.policy.maxTotalTokens, 75_000);
  assert.equal(admitted.policy.maxTotalActiveMs, 300_000);
  assert.equal(admitted.activePid, undefined, "initial /team admission record must be unowned");

  // Resume with a much larger environment policy; saved policy must still govern dispatch.
  const largerConfig = {
    ...config,
    operationPolicy: { maxInferenceCalls: 99, maxTotalTokens: 999_999, maxTotalActiveMs: 9_999_999 },
  };
  await runChildScript(
    scriptPath,
    { ...baseEnv, TEST_ACTION: "resume", TEST_TEAM_CONFIG: JSON.stringify(largerConfig) },
  );
  assert.equal(providerRequests, 1, "resumed /team should dispatch exactly one provider request");
  assert.equal(observedPolicy?.maxInferenceCalls, 2);
  assert.equal(observedPolicy?.maxTotalTokens, 75_000);
  assert.equal(observedPolicy?.maxTotalActiveMs, 300_000);
});

test("V132-01: policy-readback mismatch aborts before dispatch with zero provider requests", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13201-policy-mismatch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = makeGitRepo(root);
  const store = new OperationStore(workspace, path.join(root, "tasks"), path.join(root, "home"));

  let executorCalls = 0;
  let prepareCalls = 0;
  const origLoad = store.load.bind(store);
  store.load = (id: string) => {
    const loaded = origLoad(id);
    // Simulate persisted storage returning a silently widened/corrupted cap on readback.
    return {
      ...loaded,
      policy: {
        ...loaded.policy,
        maxInferenceCalls: loaded.policy.maxInferenceCalls + 10,
        maxTotalTokens: undefined,
      },
    };
  };

  const state = newOperation(
    "op-policy-mismatch",
    "Abort if readback policy differs from requested caps",
    [{ id: "u1", title: "u1", prompt: "do work" }],
    [{ id: "r1", provider: "http://127.0.0.1:9", endpoint: "http://127.0.0.1:9/v1", model: "m", capabilities: ["tools"], rank: 0 }],
    Date.now(),
    { maxInferenceCalls: 5, maxTotalTokens: 50_000, maxTotalActiveMs: 120_000 },
  );

  await assert.rejects(
    () =>
      driveOperation(state, {
        store,
        entry: "new",
        workspace,
        prepare: () => { prepareCalls++; },
        executor: {
          run: async () => {
            executorCalls++;
            return { kind: "completed", summary: "should not run", outcome: "NOT_REQUIRED" };
          },
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof OperationPolicyReadbackMismatchError, `expected OperationPolicyReadbackMismatchError, got ${String(err)}`);
      assert.match(err.message, /maxInferenceCalls/);
      assert.match(err.message, /maxTotalTokens/);
      return true;
    },
  );
  assert.equal(prepareCalls, 0, "prepare must not run after a policy-readback mismatch");
  assert.equal(executorCalls, 0, "zero provider/executor dispatches may occur after a policy-readback mismatch");
});

test("V132-01: SIGKILL during pause/cancel persistence on goal, batch, and detached-job operations never auto-resumes", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13201-pause-cancel-sigkill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const tasksDir = path.join(stateDir, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  const store = new OperationStore(workspace, tasksDir, home);

  const cases: Array<{ id: string; targetStatus: "PAUSED" | "CANCELLED"; label: string }> = [
    { id: "goal-pause-sigkill", targetStatus: "PAUSED", label: "/goal pause" },
    { id: "batch-cancel-sigkill", targetStatus: "CANCELLED", label: "/batch cancel" },
    { id: "job-pause-sigkill", targetStatus: "PAUSED", label: "detached-job pause" },
  ];

  const transitionScript = path.join(root, "transition-and-sigkill.mjs");
  fs.writeFileSync(transitionScript, `
    import { newOperation } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation.js")).href)};
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const store = new OperationStore(process.env.TEST_WORKSPACE, process.env.TEST_TASKS_DIR, process.env.HOME);
    const id = process.env.TEST_OP_ID;
    const targetStatus = process.env.TEST_TARGET_STATUS;
    const state = newOperation(
      id,
      "Pause/cancel SIGKILL transition " + id,
      [{ id: "u1", title: "u1", prompt: "bounded work" }],
      [{ id: "r1", provider: "http://127.0.0.1:9", endpoint: "http://127.0.0.1:9/v1", model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 2, maxTotalTokens: 50_000, maxTotalActiveMs: 120_000 },
    );
    state.status = "RUNNING";
    state.activePid = process.pid;
    state.activeStartedAt = new Date().toISOString();
    store.save(state);
    // Transition to PAUSED or CANCELLED and immediately SIGKILL before clean process teardown/clearDriver.
    state.status = targetStatus;
    if (targetStatus === "PAUSED") state.pauseReason = "Paused by operator before SIGKILL";
    store.save(state);
    process.kill(process.pid, "SIGKILL");
  `);

  for (const c of cases) {
    const res = await runChildScript(transitionScript, {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      NEXUS_STATE_DIR: stateDir,
      TEST_WORKSPACE: workspace,
      TEST_TASKS_DIR: tasksDir,
      TEST_OP_ID: c.id,
      TEST_TARGET_STATUS: c.targetStatus,
    });
    assert.equal(res.signal, "SIGKILL", `${c.label} child must die via SIGKILL`);

    let executorCalls = 0;
    const afterRestart = await driveOperation(store.load(c.id), {
      store,
      entry: "existing",
      goalDriver: c.id.startsWith("goal-"),
      workspace,
      goalDriver: true,
      executor: {
        run: async () => {
          executorCalls++;
          return { kind: "completed", summary: "must not auto-resume", outcome: "NOT_REQUIRED" };
        },
      },
    });
    assert.equal(executorCalls, 0, `${c.label} must not dispatch work after SIGKILL during ${c.targetStatus}`);
    assert.equal(afterRestart.status, c.targetStatus, `${c.label} must remain ${c.targetStatus} on restart`);
  }
});

test("V132-01: SIGKILL after candidate verifier exits 0 and before receipt persistence never falsely accepts or merges", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13201-post-verifier-sigkill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const tasksDir = path.join(stateDir, "tasks");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeGitRepo(root);
  const verifierMarker = path.join(root, "verifier-ran.marker");

  const scriptPath = path.join(root, "post-verifier-crash.mjs");
  fs.writeFileSync(scriptPath, `
    import fs from "node:fs";
    import path from "node:path";
    import { newOperation } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation.js")).href)};
    import { OperationGit, ensureIntegrationWorktree, newOperationGitState, planOperationGit } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_git.js")).href)};
    import { driveOperation, OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const workspace = process.env.TEST_WORKSPACE;
    const marker = process.env.TEST_VERIFIER_MARKER;
    const store = new OperationStore(workspace, process.env.TEST_TASKS_DIR, process.env.HOME);
    const command = "git show --check --oneline HEAD";
    const origCheck = OperationGit.prototype.runFrozenCandidateCheck;
    OperationGit.prototype.runFrozenCandidateCheck = async function(...args) {
      const result = await origCheck.apply(this, args);
      if (result.outcome === "PASSED" && result.exitCode === 0) {
        fs.writeFileSync(marker, JSON.stringify({ outcome: result.outcome, exitCode: result.exitCode }));
        // Kill AFTER verifier command exited 0 and BEFORE OperationRunner persists the PASSED receipt.
        process.kill(process.pid, "SIGKILL");
      }
      return result;
    };
    const state = newOperation(
      "op-post-verifier-crash",
      "Kill after verifier exit 0 before receipt save",
      [{ id: "u1", title: "u1", prompt: "write u1.txt", acceptanceCriteria: ["u1.txt exists"], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } }],
      [{ id: "r1", provider: "http://127.0.0.1:9", endpoint: "http://127.0.0.1:9/v1", model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 4, maxTotalTokens: 50_000, maxTotalActiveMs: 120_000, executionBudget: { cpuMilli: 1000, memoryBytes: 1024 } },
    );
    const plan = planOperationGit(workspace, state.id);
    state.git = newOperationGitState(plan);
    state.git.verificationChecks = [{
      id: "candidate-marker-check",
      purpose: "Verify frozen candidate cleanly",
      command,
      requirement: "required",
      cwd: ".",
      timeoutMs: 15_000,
    }];
    ensureIntegrationWorktree(plan, state.git);
    const executor = {
      run: async (unit, _resource, ctx) => {
        fs.writeFileSync(path.join(ctx.workspace, "u1.txt"), "hello\\n");
        return { kind: "completed", summary: "wrote u1.txt", outcome: "NOT_REQUIRED" };
      },
      integrationPolicy: () => ({ verificationCommands: [command] }),
    };
    await driveOperation(state, { store, entry: "new", executor, workspace });
  `);

  const crashed = await runChildScript(scriptPath, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    NEXUS_STATE_DIR: stateDir,
    TEST_WORKSPACE: workspace,
    TEST_TASKS_DIR: tasksDir,
    TEST_VERIFIER_MARKER: verifierMarker,
  });
  assert.equal(crashed.signal, "SIGKILL", `expected SIGKILL before PASSED receipt save\nstderr:\n${crashed.stderr}`);
  assert.equal(fs.existsSync(verifierMarker), true, "verifier command must have executed and exited 0 before SIGKILL");

  const store = new OperationStore(workspace, tasksDir, home);
  const persisted = store.load("op-post-verifier-crash");
  assert.equal((persisted.integrations ?? []).length, 0, "candidate must NOT be integrated when receipt save was interrupted");
  const checkRuns = persisted.qualityChanges.flatMap((qc) => qc.checkRuns);
  assert.equal(checkRuns.some((r) => r.outcome === "PASSED"), false, "unpersisted PASSED check must not appear as passed on disk");
  assert.equal(checkRuns.some((r) => r.checkId === "candidate-marker-check" && r.outcome === "PENDING"), true, "check intent must remain PENDING on disk");
  assert.equal(fs.existsSync(path.join(persisted.git!.integrationWorktree, "u1.txt")), false, "integration worktree must remain untouched");
});

test("V132-01: durability scope — fsyncDirectoryDurably propagates failures while writeFileDurably preserves atomic rename", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13201-durability-scope-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // fsyncDirectoryDurably must fail closed when the directory cannot be opened/synced.
  const missingDir = path.join(root, "does-not-exist");
  assert.throws(() => fsyncDirectoryDurably(missingDir), /ENOENT/);

  // writeFileDurably inside withDurableSync atomically replaces the file via temp+rename without leaving temp files behind.
  const target = path.join(root, "state.json");
  withDurableSync(() => writeFileDurably(target, JSON.stringify({ step: 1 })));
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { step: 1 });
  withDurableSync(() => writeFileDurably(target, JSON.stringify({ step: 2 })));
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { step: 2 });
  assert.deepEqual(fs.readdirSync(root), ["state.json"], "no orphaned temp files after atomic rename");
});

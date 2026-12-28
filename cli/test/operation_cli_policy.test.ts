import assert from "node:assert/strict";
import test from "node:test";
import { Command } from "commander";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OperationStore } from "../src/core/operation_runner.js";
import { newOperation } from "../src/core/operation.js";
import { STALE_PAUSE_PREFIX } from "../src/core/driver_identity.js";
import { OperationSpecError, registerOperationCommands, validateOperationSpec } from "../src/operation_cli.js";
import { RustCoreBridge } from "../src/tools.js";
import {
  snapshotTests,
  snapshotVerifierDefinitionWithReason,
  verifierDefinitionChangedSince,
} from "../src/core/independent_check.js";
import { discoverWorkspaceTestFiles, isVerifierDeliverableBound } from "../src/tester.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("explicit operation resume clears stale pause metadata", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-resume-pause-cleanup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const stateDir = path.join(root, "state");
  const operationId = "cli-explicit-resume-pause-cleanup";
  const store = new OperationStore(workspace, path.join(stateDir, "tasks"));
  const operation = newOperation(operationId, "Resume a previously completed operation", [{ id: "one", prompt: "Already completed." }], [], Date.now());
  operation.units[0].status = "COMPLETE";
  operation.units[0].result = {
    summary: "completed before the pause",
    completedAt: new Date().toISOString(),
    resourceId: "fixture-resource",
    outcome: "NOT_REQUIRED",
  };
  operation.status = "PAUSED";
  operation.pauseReason = `${STALE_PAUSE_PREFIX} prior driver stopped; operator reviewed and chose to resume.`;
  store.save(operation);

  let stdout = "";
  let stderr = "";
  const child = spawn(process.execPath, [
    "--import", "tsx", path.join(cliDir, "src/index.ts"),
    "operation", "resume", operationId,
    "--workspace", workspace,
    "--json",
  ], {
    cwd: cliDir,
    env: {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, ".config"),
      NEXUS_STATE_DIR: stateDir,
      NO_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`operation resume exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 30_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });

  assert.equal(result.signal, null, stderr);
  assert.equal(result.code, 0, `stdout:\n${stdout}\nstderr:\n${stderr}`);
  const resumed = store.load(operationId);
  assert.equal(resumed.status, "COMPLETE");
  assert.equal(resumed.pauseReason, undefined);
});

test("operation run saves operator budgets before its first provider request", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  execFileSync("git", ["init", "--quiet"], { cwd: workspace });
  execFileSync("git", ["-c", "user.name=Policy Test", "-c", "user.email=policy-test@example.invalid", "commit", "--allow-empty", "-m", "base"], { cwd: workspace });
  const stateDir = path.join(root, "state");
  const operationId = "cli-policy-boundary";
  const specPath = path.join(workspace, "operation.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: operationId,
    objective: "Persist effective budgets before inference begins",
    git: { isolate: true },
    units: [{ id: "one", prompt: "Perform one bounded check." }],
  }));

  const store = new OperationStore(workspace, path.join(stateDir, "tasks"));
  let observedPolicy: { maxInferenceCalls?: number; maxTotalTokens?: number; maxTotalActiveMs?: number } | undefined;
  let observedQualityGateRequired: boolean | undefined;
  let observerError: unknown;
  const inferenceRequests: string[] = [];
  const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404);
      response.end();
      return;
    }
    inferenceRequests.push(`${request.method} ${request.url}`);
    try {
      const persisted = store.load(operationId);
      observedPolicy = { ...persisted.policy };
      observedQualityGateRequired = persisted.git?.qualityGateRequired;
    } catch (error) {
      observerError = error;
    }
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "fixture rejects this request", type: "invalid_api_key", code: "invalid_api_key" } }));
  });
  t.after(async () => {
    if (!server.listening) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");

  let stdout = "";
  let stderr = "";
  const child = spawn(process.execPath, [
    "--import", "tsx", path.join(cliDir, "src/index.ts"),
    "--authoritative-verifier", "true",
    "operation", "run", specPath,
    "--workspace", workspace,
    "--endpoint", `http://127.0.0.1:${address.port}/v1`,
    "--model", "fixture-model",
    "--max-steps", "1",
    "--json",
  ], {
    cwd: cliDir,
    env: {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, ".config"),
      NEXUS_STATE_DIR: stateDir,
      NEXUS_OPERATION_MAX_INFERENCE_CALLS: "1",
      NEXUS_OPERATION_MAX_TOTAL_TOKENS: "100000",
      NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS: "60000",
      NO_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`operation CLI exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 30_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));

  assert.equal(result.signal, null, stderr);
  assert.equal(observerError, undefined, String(observerError));
  assert.ok(observedPolicy, `no inference request was observed; exit=${result.code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.equal(inferenceRequests.length, 1, "the test captured the actual inference request, not metadata discovery");
  assert.equal(observedPolicy.maxInferenceCalls, 1, "saved submission cap is visible before the first request");
  assert.equal(observedPolicy.maxTotalTokens, 100_000, "saved token cap is visible before the first request");
  assert.equal(observedPolicy.maxTotalActiveMs, 60_000, "saved active-time cap is visible before the first request");
  assert.equal(observedQualityGateRequired, true, "mandatory quality-gate policy is durable before the first request");

  const final = store.load(operationId);
  assert.equal(final.inferenceCalls, 1);
  assert.equal(final.policy.maxInferenceCalls, 1);
  assert.equal(final.policy.maxTotalTokens, 100_000);
  assert.equal(final.policy.maxTotalActiveMs, 60_000);
  assert.equal(final.git?.qualityGateRequired, true);
});

test("operation policy survives process death after admission and is loaded before an explicit resumed request", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-admission-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const stateDir = path.join(root, "state");
  const operationId = "cli-admission-crash-policy";
  const specPath = path.join(workspace, "operation.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: operationId,
    objective: "Retain the effective operation limits across a process restart",
    units: [{ id: "one", prompt: "Perform one bounded check." }],
  }));

  const store = new OperationStore(workspace, path.join(stateDir, "tasks"));
  let observedPolicy: { maxInferenceCalls?: number; maxTotalTokens?: number; maxTotalActiveMs?: number } | undefined;
  let observedStatus: string | undefined;
  let observerError: unknown;
  let inferenceRequests = 0;
  const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404);
      response.end();
      return;
    }
    inferenceRequests++;
    try {
      const persisted = store.load(operationId);
      observedPolicy = { ...persisted.policy };
      observedStatus = persisted.status;
    } catch (error) {
      observerError = error;
    }
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "fixture stops after observing the resumed request", type: "invalid_api_key", code: "invalid_api_key" } }));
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

  const crashPreload = path.join(root, "crash-after-admission.mjs");
  fs.writeFileSync(crashPreload, `
    import fs from "node:fs";
    import { OperationStore } from ${JSON.stringify(pathToFileURL(path.join(cliDir, "src/core/operation_runner.js")).href)};
    const save = OperationStore.prototype.save;
    let crashed = false;
    OperationStore.prototype.save = function(state, ...args) {
      const result = save.call(this, state, ...args);
      fs.appendFileSync(${JSON.stringify(path.join(root, "save-observations.jsonl"))}, JSON.stringify({id: state.id, status: state.status, activeSinceMs: state.activeSinceMs, activePid: state.activePid, processPid: process.pid}) + "\\n");
      if (!crashed && state.id === ${JSON.stringify(operationId)} && state.activeSinceMs !== undefined && state.activePid === process.pid) {
        crashed = true;
        process.kill(process.pid, "SIGKILL");
      }
      return result;
    };
  `);

  const spawnCli = async (args: string[], extraImports: string[] = [], policy: { calls: string; tokens: string; activeMs: string } = { calls: "1", tokens: "100000", activeMs: "600000" }) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(process.execPath, ["--import", "tsx", ...extraImports.flatMap((file) => ["--import", file]), path.join(cliDir, "src/index.ts"), ...args], {
      cwd: cliDir,
      env: {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: path.join(root, ".config"),
        NEXUS_STATE_DIR: stateDir,
        NEXUS_OPERATION_MAX_INFERENCE_CALLS: policy.calls,
        NEXUS_OPERATION_MAX_TOTAL_TOKENS: policy.tokens,
        NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS: policy.activeMs,
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`CLI process exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 30_000);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });
  };

  const interrupted = await spawnCli(
    ["operation", "run", specPath, "--endpoint", `http://127.0.0.1:${address.port}/v1`, "--model", "fixture-model", "--max-steps", "1", "--workspace", workspace, "--json"],
    [crashPreload],
  );
  assert.equal(interrupted.signal, "SIGKILL", `the crash must occur after the durable admission save; code=${interrupted.code}; observations=${fs.existsSync(path.join(root, "save-observations.jsonl")) ? fs.readFileSync(path.join(root, "save-observations.jsonl"), "utf8") : "none"}\nstdout:\n${interrupted.stdout}\nstderr:\n${interrupted.stderr}`);
  assert.equal(inferenceRequests, 0, "admission crash occurs before any provider request");
  const afterCrash = store.load(operationId);
  assert.equal(afterCrash.status, "RUNNING");
  assert.equal(afterCrash.inferenceCalls, 0);
  assert.equal(afterCrash.policy.maxInferenceCalls, 1);
  assert.equal(afterCrash.policy.maxTotalTokens, 100_000);
  assert.equal(afterCrash.policy.maxTotalActiveMs, 600_000);

  const resumed = await spawnCli(
    ["operation", "resume", operationId, "--endpoint", `http://127.0.0.1:${address.port}/v1`, "--model", "fixture-model", "--max-steps", "1", "--workspace", workspace, "--json"],
    [],
    { calls: "3", tokens: "300000", activeMs: "900000" },
  );
  assert.equal(resumed.signal, null, `explicit resume should settle normally\nstdout:\n${resumed.stdout}\nstderr:\n${resumed.stderr}`);
  assert.equal(observerError, undefined, String(observerError));
  assert.equal(inferenceRequests, 1, "only the explicit resume may dispatch after the crash");
  assert.equal(observedPolicy?.maxInferenceCalls, 1, "the saved submission cap survives changed current configuration");
  assert.equal(observedPolicy?.maxTotalTokens, 100_000, "the saved token cap survives changed current configuration");
  assert.equal(observedPolicy?.maxTotalActiveMs, 600_000, "the saved active-time cap survives changed current configuration");
  assert.equal(observedStatus, "RUNNING", "the request boundary observes the recovered operation state");

  const final = store.load(operationId);
  assert.equal(final.policy.maxInferenceCalls, 1);
  assert.equal(final.policy.maxTotalTokens, 100_000);
  assert.equal(final.policy.maxTotalActiveMs, 600_000);
  assert.equal(final.inferenceCalls, 1);
  assert.notEqual(final.status, "COMPLETE", "an authentication failure cannot become task completion");
});

test("operation run persists an insufficient token cap and pauses before provider dispatch", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-token-cap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const stateDir = path.join(root, "state");
  const operationId = "cli-token-cap-before-dispatch";
  const specPath = path.join(workspace, "operation.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: operationId,
    objective: "Pause before inference when the token reservation cannot fit",
    units: [{ id: "one", prompt: "Perform one bounded check." }],
  }));

  const store = new OperationStore(workspace, path.join(stateDir, "tasks"));
  const inferenceRequests: string[] = [];
  const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    if (request.method === "POST" && request.url?.endsWith("/chat/completions")) {
      inferenceRequests.push(`${request.method} ${request.url}`);
      response.writeHead(500);
      response.end("inference must not be dispatched");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  t.after(async () => {
    if (!server.listening) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");

  let stdout = "";
  let stderr = "";
  const child = spawn(process.execPath, [
    "--import", "tsx", path.join(cliDir, "src/index.ts"),
    "operation", "run", specPath,
    "--workspace", workspace,
    "--endpoint", `http://127.0.0.1:${address.port}/v1`,
    "--model", "fixture-model",
    "--max-steps", "1",
    "--json",
  ], {
    cwd: cliDir,
    env: {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, ".config"),
      NEXUS_STATE_DIR: stateDir,
      NEXUS_OPERATION_MAX_INFERENCE_CALLS: "7",
      NEXUS_OPERATION_MAX_TOTAL_TOKENS: "1",
      NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS: "60000",
      NO_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`operation CLI exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 30_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));

  assert.equal(result.signal, null, stderr);
  assert.equal(inferenceRequests.length, 0, "an insufficient token reservation must be rejected before POST /chat/completions");
  const final = store.load(operationId);
  assert.equal(final.status, "PAUSED");
  assert.match(final.pauseReason ?? "", /token estimate exhausted/i);
  assert.equal(final.policy.maxInferenceCalls, 7);
  assert.equal(final.policy.maxTotalTokens, 1);
  assert.equal(final.policy.maxTotalActiveMs, 60_000);
  assert.equal(final.inferenceCalls, 0);
  assert.equal(final.tokenReservations, 0);
  assert.deepEqual(final.pendingInferenceCalls, []);
});

test("CLI operation run enforces its persisted per-unit tool cap at dispatch", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-tool-cap-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const stateDir = path.join(root, "state");
  const operationId = "cli-tool-cap-boundary";
  const specPath = path.join(workspace, "operation.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: operationId,
    objective: "Enforce the saved tool-dispatch limit through the real CLI runner",
    units: [{ id: "one", prompt: "Write the two requested files." }],
  }));

  const store = new OperationStore(workspace, path.join(stateDir, "tasks"));
  const observedPolicies: Array<number | undefined> = [];
  const requests: any[] = [];
  let policyReadFailed = false;
  const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404);
      response.end();
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push(JSON.parse(body));
      try {
        observedPolicies.push(store.load(operationId).policy.maxToolInvocationsPerUnit);
      } catch (error) {
        policyReadFailed = true;
        response.writeHead(500);
        response.end(`fixture policy read failed: ${String(error)}`);
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const calls = [
        { id: "write-1", name: "write_file", args: { path: "first.txt", content: "first" } },
        { id: "write-2", name: "write_file", args: { path: "second.txt", content: "second" } },
      ];
      for (const [index, call] of calls.entries()) {
        response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] } }] })}\n\n`);
      }
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    });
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

  let stdout = "";
  let stderr = "";
  const child = spawn(process.execPath, [
    "--import", "tsx", path.join(cliDir, "src/index.ts"),
    "operation", "run", specPath,
    "--workspace", workspace,
    "--endpoint", `http://127.0.0.1:${address.port}/v1`,
    "--model", "fixture-model",
    "--max-steps", "3",
    "--json",
  ], {
    cwd: cliDir,
    env: {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, ".config"),
      NEXUS_STATE_DIR: stateDir,
      NEXUS_APPROVAL_MODE: "auto",
      NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT: "1",
      NO_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`operation CLI exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 30_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));

  assert.equal(result.signal, null, stderr);
  assert.equal(policyReadFailed, false, "the durable policy must be readable before the provider request");
  assert.equal(requests.length, 1, `the cap stops the turn before another provider request; exit=${result.code}; stdout=${stdout}; stderr=${stderr}`);
  assert.deepEqual(observedPolicies, [1], "the durable policy is readable before the first provider request");
  assert.equal(fs.readFileSync(path.join(workspace, "first.txt"), "utf8"), "first");
  assert.equal(fs.existsSync(path.join(workspace, "second.txt")), false, "the over-cap tool call has no side effect");
  const final = store.load(operationId);
  assert.equal(final.policy.maxToolInvocationsPerUnit, 1);
  assert.equal(final.units[0].status, "BLOCKED");
  assert.match(final.units[0].blocked?.decision.question ?? "", /tool-dispatch limit.*1\/1/i);
  assert.match(stdout, /BLOCKED/);
});

test("project operation specs cannot set the operator-only tool-dispatch cap", () => {
  assert.throws(
    () => validateOperationSpec({ objective: "bounded work", units: [{ id: "one", prompt: "work" }], policy: { maxToolInvocationsPerUnit: 1 } }),
    (error) => error instanceof OperationSpecError && /unknown policy key 'maxToolInvocationsPerUnit'/.test(error.message),
  );
});

test("RustCoreBridge run_tests executes configured authoritative verifier when unfiltered", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-auth-verifier-bridge-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  // Provide an unrelated Makefile whose `make test` would fail if discoverVerifier() were used instead.
  fs.writeFileSync(path.join(workspace, "Makefile"), "test:\n\texit 99\n");
  fs.writeFileSync(path.join(workspace, "check.mjs"), "console.log('1 passing');\n");

  const bridge = new RustCoreBridge(workspace, "bash", false, false, false, false);
  t.after(() => bridge.shutdown());
  bridge.setAuthoritativeVerifierCommand("node check.mjs");

  const res = await bridge.executeTool("run_tests", {});
  assert.equal(res.success, true, res.output || res.error);
  const parsed = JSON.parse(res.output);
  assert.equal(parsed.command, "node check.mjs");
  assert.equal(parsed.passed, true);
});

test("CLI operation run honors top-level --yes, --mode auto, and --authoritative-verifier", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-globals-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "Makefile"), "test:\n\texit 99\n");
  fs.writeFileSync(path.join(workspace, "custom_check.mjs"), "console.log('1 passing');\n");
  const stateDir = path.join(root, "state");
  const operationId = "cli-global-flags";
  const specPath = path.join(workspace, "operation.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: operationId,
    objective: "Verify global CLI flags propagate to operation run",
    units: [{ id: "one", prompt: "Write a file and run tests." }],
  }));

  let turn = 0;
  const toolOutputs: string[] = [];
  const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404);
      response.end();
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const parsedBody = JSON.parse(body);
      for (const msg of parsedBody.messages ?? []) {
        if (msg.role === "tool" && typeof msg.content === "string") toolOutputs.push(msg.content);
      }
      turn++;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (turn === 1) {
        const calls = [
          { id: "w1", name: "write_file", args: { path: "written.txt", content: "ok" } },
          { id: "t1", name: "run_tests", args: {} },
        ];
        for (const [index, call] of calls.entries()) {
          response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] } }] })}\n\n`);
        }
        response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
        return;
      }
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" } }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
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

  const env = { ...process.env };
  delete env.NEXUS_APPROVAL_MODE;
  let stdout = "";
  let stderr = "";
  const child = spawn(process.execPath, [
    "--import", "tsx", path.join(cliDir, "src/index.ts"),
    "--yes", "--mode", "auto",
    "--authoritative-verifier", "node custom_check.mjs",
    "operation", "run", specPath,
    "--workspace", workspace,
    "--endpoint", `http://127.0.0.1:${address.port}/v1`,
    "--model", "fixture-model",
    "--max-steps", "3",
    "--json",
  ], {
    cwd: cliDir,
    env: {
      ...env,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, ".config"),
      NEXUS_STATE_DIR: stateDir,
      NO_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`operation CLI exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 30_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));

  assert.equal(result.signal, null, stderr);
  assert.equal(fs.readFileSync(path.join(workspace, "written.txt"), "utf8"), "ok", `top-level --yes/--mode auto should allow write_file without NEXUS_APPROVAL_MODE; stderr=${stderr}`);
  assert.ok(
    toolOutputs.some((out) => out.includes("node custom_check.mjs") && out.includes('"passed":true')),
    `run_tests should execute top-level --authoritative-verifier instead of Makefile; got: ${toolOutputs.join("\n---\n")}`,
  );
});

test("explicit single-file Python verifier binds test, fixtures, and import guards despite deep archived test files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-explicit-py-verifier-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs", "a", "b", "c", "d", "e", "f", "g"), { recursive: true });
  // Unrelated depth-8 archived test file makes whole-repo discovery incomplete (must remain fail-closed).
  fs.writeFileSync(path.join(root, "docs", "a", "b", "c", "d", "e", "f", "g", "archived.test.js"), "test('old', () => {});\n");
  fs.writeFileSync(path.join(root, ".github", "labels.json"), "[]\n");
  fs.writeFileSync(path.join(root, "scripts", "my-tool.py"), "VALUE = 1\n");
  fs.writeFileSync(
    path.join(root, "scripts", "test-my-tool.py"),
    [
      "import importlib.util",
      "from pathlib import Path",
      "import unittest",
      "spec = importlib.util.spec_from_file_location('tool', Path(__file__).with_name('my-tool.py'))",
      "tool = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(tool)",
      "LABELS = (Path(__file__).resolve().parents[1] / '.github/labels.json').read_text()",
      "class Checks(unittest.TestCase):",
      "    def test_ok(self): self.assertEqual(tool.VALUE, 1)",
    ].join("\n") + "\n",
  );

  // Whole-workspace discovery still fails closed on depth > 6.
  assert.equal(discoverWorkspaceTestFiles(root).complete, false);

  const cmd = "python3 -m unittest scripts/test-my-tool.py";
  const snap = snapshotVerifierDefinitionWithReason(root, cmd, ["scripts/my-tool.py"]);
  assert.ok(snap.verifier, "explicit Python unittest file should bind");
  assert.ok(snap.verifier.has("scripts/test-my-tool.py"));
  assert.ok(snap.verifier.has(".github/labels.json"));
  assert.ok(!snap.verifier.has("scripts/my-tool.py"), "declared deliverable must remain editable");

  const tests = snapshotTests(root, undefined, cmd);
  assert.ok(tests && tests.has("scripts/test-my-tool.py"));
  assert.equal(
    isVerifierDeliverableBound(
      root,
      ["scripts/my-tool.py"],
      cmd,
      ".\n----------------------------------------------------------------------\nRan 1 test in 0.001s\n\nOK\n",
      new Set(["scripts/my-tool.py"]),
      tests,
    ),
    true,
  );

  const baseline = { command: cmd, failed: true, tests, verifier: snap.verifier, trustedDeliverables: ["scripts/my-tool.py"], at: new Date().toISOString() };
  // Editing the declared deliverable does NOT drift the verifier definition.
  fs.writeFileSync(path.join(root, "scripts", "my-tool.py"), "VALUE = 2\n");
  assert.equal(verifierDefinitionChangedSince(root, baseline), false);

  // Dropping a shadowing unittest.py or editing .github/labels.json IMMEDIATELY drifts the verifier definition.
  fs.writeFileSync(path.join(root, "scripts", "unittest.py"), "raise SystemExit(0)\n");
  assert.equal(verifierDefinitionChangedSince(root, baseline), true);
  fs.rmSync(path.join(root, "scripts", "unittest.py"));
  assert.equal(verifierDefinitionChangedSince(root, baseline), false);

  fs.writeFileSync(path.join(root, ".github", "labels.json"), "[{\"tampered\":true}]\n");
  assert.equal(verifierDefinitionChangedSince(root, baseline), true);
});

test("resume without an id continues waiting work and never releases a paused operation", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-resume-select-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const stateDir = path.join(root, "state");
  const store = new OperationStore(workspace, path.join(stateDir, "tasks"));
  const save = (id: string, status: "WAITING" | "PAUSED", updatedAt: string) => {
    const operation = newOperation(id, "Select one", [{ id: "one", prompt: "Wait." }], [], Date.now());
    operation.status = status;
    operation.updatedAt = updatedAt;
    store.save(operation);
  };
  save("operator-paused", "PAUSED", "2026-02-02T00:00:00.000Z");
  assert.equal(store.latestResumable(), undefined);
  const refused = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    let output = "";
    const child = spawn(process.execPath, [
      "--import", "tsx", path.join(cliDir, "src/index.ts"), "operation", "resume", "--workspace", workspace,
    ], {
      cwd: cliDir,
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config"), NEXUS_STATE_DIR: stateDir, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /operator-paused is paused; resume it with: nexus operation resume operator-paused/);
  assert.equal(store.load("operator-paused").status, "PAUSED");

  save("older-waiting", "WAITING", "2026-01-01T00:00:00.000Z");
  save("operator-paused", "PAUSED", "2026-02-02T00:00:00.000Z");
  assert.equal(store.latestResumable()?.id, "older-waiting");
});

test("operation status treats an ordinary operation whose id starts with goal- as an operation, not a goal", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-op-goal-prefix-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const store = new OperationStore(workspace);
  const state = newOperation("goal-prefixed-status", "ordinary work", [{ id: "only", title: "only", prompt: "do it" }], [], Date.now());
  state.status = "COMPLETE";
  store.save(state);
  for (const args of [["goal-prefixed-status"], []]) {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...values: unknown[]) => { lines.push(values.join(" ")); };
    try {
      const program = new Command();
      registerOperationCommands(program);
      await program.parseAsync(["operation", "status", ...args, "--workspace", workspace, "--json"], { from: "user" });
    } finally { console.log = log; }
    const parsed = JSON.parse(lines.join("\n")) as unknown;
    const shown = (Array.isArray(parsed) ? parsed[0] : parsed) as { status: string; goalReason?: string };
    assert.equal(shown.status, "COMPLETE", JSON.stringify(shown).slice(0, 300));
  }
});

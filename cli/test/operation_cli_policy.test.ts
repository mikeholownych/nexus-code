import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { OperationStore } from "../src/core/operation_runner.js";
import { OperationSpecError, validateOperationSpec } from "../src/operation_cli.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("operation run saves operator budgets before its first provider request", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const stateDir = path.join(root, "state");
  const operationId = "cli-policy-boundary";
  const specPath = path.join(workspace, "operation.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: operationId,
    objective: "Persist effective budgets before inference begins",
    units: [{ id: "one", prompt: "Perform one bounded check." }],
  }));

  const store = new OperationStore(workspace, path.join(stateDir, "tasks"));
  let observedPolicy: { maxInferenceCalls?: number; maxTotalTokens?: number; maxTotalActiveMs?: number } | undefined;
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
      observedPolicy = { ...store.load(operationId).policy };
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

  const final = store.load(operationId);
  assert.equal(final.inferenceCalls, 1);
  assert.equal(final.policy.maxInferenceCalls, 1);
  assert.equal(final.policy.maxTotalTokens, 100_000);
  assert.equal(final.policy.maxTotalActiveMs, 60_000);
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
        response.writeHead(500);
        response.end(String(error));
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

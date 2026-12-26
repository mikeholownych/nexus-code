import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BatchOrchestrator } from "../src/batch.js";
import { OperationStore, type WorkUnitExecutor } from "../src/core/operation_runner.js";
import type { OperationVerificationCheck } from "../src/core/operation_verification.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import type { HarnessConfig } from "../src/types.js";
import { expectCode } from "./helpers/expected_errors.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const resource: ResourceDescriptor = {
  id: "fixture", provider: "fixture", endpoint: "http://127.0.0.1:1/v1", model: "fixture-model",
  capabilities: ["tools"], rank: 0,
};

function gitWorkspace(root: string): string {
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const git = (args: string[]) => execFileSync("git", args, { cwd: workspace, stdio: "ignore" });
  git(["init", "--quiet"]);
  git(["config", "user.name", "Verifier Admission Test"]);
  git(["config", "user.email", "verifier-admission@example.invalid"]);
  fs.writeFileSync(path.join(workspace, "README.md"), "fixture\n");
  git(["add", "README.md"]);
  git(["commit", "--quiet", "-m", "base"]);
  return workspace;
}

test("isolated batch refuses before dispatch or worktree creation without an operator verifier", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-isolated-batch-verifier-required-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = gitWorkspace(root);
  const store = new OperationStore(workspace, path.join(root, "state"));
  const config: HarnessConfig = {
    endpoint: resource.endpoint, model: resource.model, maxSteps: 1, temperature: 0,
    workspace, shell: "bash",
  };
  let dispatches = 0;
  const executor: WorkUnitExecutor = {
    async run() {
      dispatches++;
      return { kind: "completed", summary: "unexpected dispatch", outcome: "NOT_REQUIRED" };
    },
  };
  const batch = new BatchOrchestrator(config, { store, executor, resources: [resource] });

  await assert.rejects(batch.run({
    id: "no-verifier", objective: "Edit an isolated candidate", git: { isolate: true },
    units: [{ id: "edit", prompt: "Make a small change.", acceptanceCriteria: ["The change is present."] }],
  }), /isolated operations require an operator-configured verifier/);

  assert.equal(dispatches, 0);
  assert.deepEqual(store.list(), []);
  assert.equal(fs.existsSync(path.join(workspace, ".nexus", "worktrees")), false);
});

test("isolated batch persists and runs the configured verifier on its frozen candidate", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-isolated-batch-verifier-bound-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = gitWorkspace(root);
  fs.writeFileSync(path.join(workspace, "verify.mjs"), "import { existsSync } from 'node:fs'; process.exit(existsSync('candidate.txt') ? 0 : 1);\n");
  execFileSync("git", ["add", "verify.mjs"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["commit", "--quiet", "-m", "add verifier"], { cwd: workspace, stdio: "ignore" });
  const store = new OperationStore(workspace, path.join(root, "state"));
  const config: HarnessConfig = {
    endpoint: resource.endpoint, model: resource.model, maxSteps: 1, temperature: 0,
    workspace, shell: "bash", batchVerifierCommands: ["node verify.mjs"],
  };
  let savedPolicyAtDispatch: OperationVerificationCheck[] | undefined;
  const executor: WorkUnitExecutor = {
    async run(_unit, _resource, context) {
      savedPolicyAtDispatch = store.list().find((operation) => operation.id === context.operationId)?.git?.verificationChecks;
      assert.ok(context.workspace, `isolated executor context omitted its workspace for ${context.operationId}`);
      fs.writeFileSync(path.join(context.workspace, "candidate.txt"), "present\n");
      return { kind: "completed", summary: "Created the candidate file.", outcome: "IMPLEMENTED" };
    },
    integrationPolicy: () => ({ verificationCommands: ["node verify.mjs"] }),
  };
  const batch = new BatchOrchestrator(config, { store, executor, resources: [resource] });

  const result = await batch.run({
    id: "configured-verifier", objective: "Create a verified isolated candidate", git: { isolate: true },
    units: [{ id: "edit", prompt: "Create candidate.txt.", acceptanceCriteria: ["candidate.txt exists."] }],
  });

  assert.deepEqual(savedPolicyAtDispatch, [{
    id: "nexus-operator-verifier", purpose: "Run the operator-configured verifier on the frozen candidate",
    command: "node verify.mjs", requirement: "required", cwd: ".", timeoutMs: 300_000,
  }]);
  const saved = store.load(result.id);
  assert.equal(saved.git?.qualityGateRequired, true);
  assert.equal(saved.qualityChanges[0]?.checkRuns[0]?.outcome, "PASSED");
  assert.equal(saved.qualityChanges[0]?.checkRuns[0]?.command, "node verify.mjs");
  assert.equal(result.status, "BLOCKED", "review remains a separate gate and is unavailable with this single fixture resource");
});

test("CLI refuses isolated operation before provider dispatch or worktree creation without a verifier", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-cli-verifier-required-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = gitWorkspace(root);
  const stateDir = path.join(root, "state");
  const specPath = path.join(workspace, "operation.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: "cli-no-verifier", objective: "Run isolated work without a trusted verifier",
    git: { isolate: true }, units: [{ id: "edit", prompt: "Make a small change." }],
  }));
  let requests = 0;
  const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    requests++;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n");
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
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config"), NEXUS_STATE_DIR: stateDir, NO_COLOR: "1" };
  delete env.NEXUS_APPROVAL_MODE;
  const child = spawn(process.execPath, [
    "--import", "tsx", path.join(cliDir, "src/index.ts"), "operation", "run", specPath,
    "--workspace", workspace, "--endpoint", `http://127.0.0.1:${address.port}/v1`, "--model", "fixture-model", "--json",
  ], { cwd: cliDir, env, stdio: ["ignore", "pipe", "pipe"] });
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

  assert.equal(result.signal, null, stderr);
  assert.equal(result.code, 2, `stdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stderr + stdout, /isolated operations require an operator-configured verifier/);
  assert.equal(requests, 0, "provider dispatch must not begin before the missing verifier is reported");
  assert.equal(fs.existsSync(path.join(workspace, ".nexus", "worktrees")), false);
  assert.equal(fs.existsSync(path.join(stateDir, "tasks", "cli-no-verifier.json")), false);
});

test("CLI persists its configured verifier before dispatch and keeps unverified work blocked", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operation-cli-verifier-bound-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = gitWorkspace(root);
  const stateDir = path.join(root, "state");
  const operationId = "cli-configured-verifier";
  const specPath = path.join(workspace, "operation.json");
  fs.writeFileSync(specPath, JSON.stringify({
    id: operationId, objective: "Create and verify an isolated candidate", git: { isolate: true },
    units: [{ id: "edit", prompt: "Create candidate.txt.", acceptanceCriteria: ["candidate.txt exists."] }],
  }));
  const store = new OperationStore(workspace, path.join(stateDir, "tasks"));
  const observedChecks: Array<OperationVerificationCheck[] | undefined> = [];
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
    try { observedChecks.push(store.load(operationId).git?.verificationChecks); }
    catch (error) { expectCode(error, "ENOENT"); observedChecks.push(undefined); }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "No change is needed." } }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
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
    "--yes", "--mode", "auto", "--authoritative-verifier", "test -f candidate.txt",
    "operation", "run", specPath, "--workspace", workspace,
    "--endpoint", `http://127.0.0.1:${address.port}/v1`, "--model", "fixture-model", "--json",
  ], {
    cwd: cliDir,
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config"), NEXUS_STATE_DIR: stateDir, NO_COLOR: "1", NEXUS_APPROVAL_MODE: "auto" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`operation CLI exceeded 30 seconds\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 30_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });

  assert.equal(exit.signal, null, stderr);
  assert.ok(observedChecks.length >= 1, "the provider should receive the persisted operation only after admission");
  assert.deepEqual(observedChecks[0], [{
    id: "nexus-operator-verifier", purpose: "Run the operator-configured verifier on the frozen candidate",
    command: "test -f candidate.txt", requirement: "required", cwd: ".", timeoutMs: 300_000,
  }]);
  const saved = store.load(operationId);
  assert.equal(saved.git?.qualityGateRequired, true);
  assert.deepEqual(saved.git?.verificationChecks, observedChecks[0]);
  assert.equal(saved.status, "BLOCKED");
  assert.match(saved.units[0].blocked?.reason ?? "", /VERIFICATION_NOT_RUN/);
  assert.equal(exit.code, 2, `stdout:\n${stdout}\nstderr:\n${stderr}`);
});

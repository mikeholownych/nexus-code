import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AutonomousAgent } from "../src/agent.js";
import {
  newOperation,
  type DurableOperationState,
  type OperationEvent,
  type UnitRunResult,
  type WorkUnitSpec,
} from "../src/core/operation.js";
import {
  createContextCheckpoint,
  restoreContextCheckpoint,
} from "../src/core/operation_checkpoints.js";
import {
  ensureIntegrationWorktree,
  newOperationGitState,
  OperationGit,
  planOperationGit,
} from "../src/core/operation_git.js";
import {
  AgentWorkUnitExecutor,
  driveOperation,
  OperationRunner,
  OperationStore,
  type WorkUnitExecutor,
} from "../src/core/operation_runner.js";
import type { ResourceDescriptor } from "../src/core/resources.js";
import { DurableStateManager } from "../src/core/state.js";
import type { HarnessConfig } from "../src/types.js";
import { makeRepo } from "./helpers/fixtures.js";

const cliRoot = fileURLToPath(new URL("..", import.meta.url));
const tsxLoader = fileURLToPath(new URL("../node_modules/tsx/dist/esm/index.mjs", import.meta.url));

type Reply =
  | { kind: "read"; file: string }
  | { kind: "done"; summary?: string }
  | { kind: "hold" };

interface AgentGateway {
  url: string;
  requests: any[];
  reads: string[];
  held: number;
  close(): Promise<void>;
}

async function agentGateway(script: (body: any) => Reply): Promise<AgentGateway> {
  const sockets = new Set<import("node:net").Socket>();
  const gw: AgentGateway = {
    url: "",
    requests: [],
    reads: [],
    held: 0,
    close: async () => {},
  };
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end('{"data":[{"id":"m"}]}');
      return;
    }
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body: any = {};
      try { body = JSON.parse(raw); } catch {}
      gw.requests.push(body);
      const reply = script(body);
      if (reply.kind === "hold") {
        gw.held++;
        return;
      }
      const call = reply.kind === "read"
        ? { name: "read_file", args: { path: reply.file } }
        : { name: "task_completed", args: { summary: reply.summary ?? "done" } };
      if (reply.kind === "read") gw.reads.push(reply.file);
      const toolCall = {
        index: 0,
        id: `call_${gw.requests.length}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      };
      if (!body.stream) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          choices: [{
            index: 0,
            message: { role: "assistant", content: null, tool_calls: [toolCall] },
            finish_reason: "tool_calls",
          }],
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: "tool_calls" }] })}\n\n` +
        "data: [DONE]\n\n",
      );
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  gw.url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1`;
  gw.close = async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return gw;
}

const messagesText = (body: any): string =>
  (body.messages ?? []).map((message: any) =>
    typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""),
  ).join("\n");

const isResume = (body: any): boolean => {
  const users = (body.messages ?? []).filter((message: any) => message.role === "user");
  return String(users.at(-1)?.content ?? "").startsWith("[Work unit resumed");
};

function realExecutor(config: HarnessConfig, stateDir: string): AgentWorkUnitExecutor {
  return new AgentWorkUnitExecutor({
    baseConfig: config,
    createAgent: (agentConfig, depth, opts) => {
      const agent = new AutonomousAgent(agentConfig, depth, undefined, opts);
      const internal = agent as any;
      internal.stateManager = new DurableStateManager({
        baseDir: stateDir,
        workspacePaths: [internal.primaryWorkspacePathIdentity],
      });
      internal.ui = new Proxy({}, { get: () => () => {} });
      return agent;
    },
  });
}

function resource(id: string, endpoint: string): ResourceDescriptor {
  return {
    id,
    provider: new URL(endpoint).origin,
    endpoint,
    model: "m",
    capabilities: ["tools"],
    rank: 0,
  };
}

function agentConfig(endpoint: string, workspace: string, maxSteps = 6): HarnessConfig {
  return {
    endpoint,
    model: "m",
    maxSteps,
    temperature: 0,
    workspace,
    shell: "bash",
    approvalMode: "auto",
    fullAccess: true,
    batchVerifierCommands: ["git show --check --oneline HEAD"],
  };
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs: number, description: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${description}${lastError ? `: ${String(lastError)}` : ""}`);
}

interface ChildHandle {
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output(): string;
}

function childRunner(script: string, env: NodeJS.ProcessEnv): ChildHandle {
  const child = spawn(process.execPath, ["--import", tsxLoader, "--input-type=module", "--eval", script], {
    cwd: cliRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return { child, exited, output: () => output };
}

async function stopChild(handle: ChildHandle): Promise<void> {
  if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill("SIGKILL");
  await Promise.race([
    handle.exited.catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref()),
  ]);
}

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, ".state"),
    NEXUS_STATE_DIR: path.join(home, ".nexus"),
    NEXUS_APPROVAL_MODE: "auto",
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function unitSpecs(ids: string[]): WorkUnitSpec[] {
  return ids.map((id) => ({ id, title: id, prompt: `Complete ${id}`, acceptanceCriteria: [`${id} produces the requested observable behavior.`], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } }));
}

const REQUIRED_CANDIDATE_CHECK = "git show --check --oneline HEAD";

function isolatedGitState(workspace: string, id: string, units: WorkUnitSpec[]): DurableOperationState {
  const state = newOperation(id, "release acceptance", units, [resource("primary", "http://127.0.0.1:9/v1")], Date.now(), { maxConcurrentUnits: 2, executionBudget: { cpuMilli: 2000, memoryBytes: 2048 } });
  const plan = planOperationGit(workspace, id);
  state.git = newOperationGitState(plan);
  state.git.verificationChecks = [{
    id: "candidate-whitespace",
    purpose: "Reject whitespace errors in the frozen candidate",
    command: REQUIRED_CANDIDATE_CHECK,
    requirement: "required",
    cwd: ".",
    timeoutMs: 30_000,
  }];
  ensureIntegrationWorktree(plan, state.git);
  return state;
}

const writingExecutor: WorkUnitExecutor = {
  integrationPolicy: () => ({ verificationCommands: [REQUIRED_CANDIDATE_CHECK] }),
  async run(unit, _resource, ctx): Promise<UnitRunResult> {
    const reviewerRole = unit.role === "quality_ai_slop" ? "ai_slop"
      : unit.role === "quality_security" ? "security"
        : unit.role === "quality_code" ? "code" : undefined;
    if (reviewerRole && ctx.qualityReviewBinding) {
      const binding = ctx.qualityReviewBinding;
      const evidence = [{ path: binding.changedPaths?.[0] ?? "u1.txt", lineStart: 1, lineEnd: 1, kind: "diff" }];
      const common = {
        role: reviewerRole, promptVersion: "1", changeId: binding.changeId,
        baseRevision: binding.baseRevision, candidateRevision: binding.candidateRevision,
        contextDigest: binding.bindingSha256, reviewStatus: "COMPLETE", findings: [], limitations: [],
      };
      const report = reviewerRole === "ai_slop" ? {
        ...common, rating: "Low", slopConcern: false,
        topReasons: [{ reason: "No supported concern found.", evidence }, { reason: "No second concern is supported.", evidence }],
      } : reviewerRole === "security" ? { ...common, securityConcern: false } : {
        ...common, defectFound: false,
        navigation: { changedSymbols: [], callersInspected: [], calleesInspected: [], constraintsAndTestsInspected: [], untracedAreas: [] },
      };
      return { kind: "completed", summary: JSON.stringify(report), outcome: "REVIEW_SUBMITTED" };
    }
    fs.writeFileSync(path.join(ctx.workspace!, `${unit.id}.txt`), `${unit.id}\n`);
    return { kind: "completed", summary: `${unit.id} done`, outcome: "NOT_REQUIRED" };
  },
};

function taskMessages(store: OperationStore, taskId: string): any[] {
  return store.manager.loadTaskState(taskId).messages as any[];
}

function readResults(messages: any[]): any[] {
  const readCalls = new Set(messages.flatMap((message) =>
    message.role === "assistant"
      ? (message.tool_calls ?? []).filter((call: any) => call.function?.name === "read_file").map((call: any) => call.id)
      : [],
  ));
  return messages.filter((message) => message.role === "tool" && readCalls.has(message.tool_call_id));
}

test("ACC-V11-MAO-07: killing a real two-unit runner preserves one tool result per unit and resumes each once", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v11-mao07-"));
  const workspace = makeRepo({ "a.txt": "alpha\n", "b.txt": "bravo\n" });
  const stateDir = path.join(root, "tasks");
  const gw = await agentGateway((body) => {
    if (isResume(body)) return { kind: "done", summary: "resumed without repeating reads" };
    if ((body.messages ?? []).some((message: any) => message.role === "tool")) return { kind: "hold" };
    return { kind: "read", file: messagesText(body).includes("Complete a") ? "a.txt" : "b.txt" };
  });
  const env = {
    ...isolatedEnv(root),
    RELEASE_ENDPOINT: gw.url,
    RELEASE_WORKSPACE: workspace,
    RELEASE_STATE_DIR: stateDir,
  };
  const script = `
    import { AutonomousAgent } from "./src/agent.ts";
    import { newOperation } from "./src/core/operation.ts";
    import { AgentWorkUnitExecutor, driveOperation, OperationStore } from "./src/core/operation_runner.ts";
    import { DurableStateManager } from "./src/core/state.ts";
    const workspace = process.env.RELEASE_WORKSPACE;
    const stateDir = process.env.RELEASE_STATE_DIR;
    const endpoint = process.env.RELEASE_ENDPOINT;
    const origin = new URL(endpoint).origin;
    // These workers model distinct inference resources. The shared admission layer keys the serving resource by
    // provider, endpoint and model, so the fixture must give each slot a distinct model identity.
    const resources = ["r1", "r2"].map((id) => ({ id, provider: origin, endpoint, model: "m-" + id, capabilities: ["tools"], rank: 0 }));
    const store = new OperationStore(workspace, stateDir);
    const executor = new AgentWorkUnitExecutor({
      baseConfig: { endpoint, model: "m", maxSteps: 6, temperature: 0, workspace, shell: "bash", approvalMode: "auto", fullAccess: true },
      createAgent: (config, depth, opts) => {
        const agent = new AutonomousAgent(config, depth, undefined, opts);
        agent.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [agent.primaryWorkspacePathIdentity] });
        agent.ui = new Proxy({}, { get: () => () => {} });
        return agent;
      },
    });
    const state = newOperation("op-mao07", "crash recovery", [
      { id: "a", title: "a", prompt: "Complete a", executionResources: { cpuMilli: 1000, memoryBytes: 1024 } },
      { id: "b", title: "b", prompt: "Complete b", executionResources: { cpuMilli: 1000, memoryBytes: 1024 } },
    ], resources, Date.now(), { maxConcurrentUnits: 2, executionBudget: { cpuMilli: 2000, memoryBytes: 2048 } });
    await driveOperation(state, { store, executor });
    process.exit(4);
  `;
  const handle = childRunner(script, env);
  t.after(async () => {
    await stopChild(handle);
    await gw.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const store = new OperationStore(workspace, stateDir, env.HOME);
  await waitUntil(() => gw.held === 2, 20_000, `both units to finish one read and block in inference\n${handle.output()}`);
  const crashed = store.load("op-mao07");
  assert.deepEqual(crashed.units.map((unit) => unit.status), ["RUNNING", "RUNNING"]);
  assert.deepEqual(gw.reads.sort(), ["a.txt", "b.txt"]);
  for (const unit of crashed.units) assert.equal(readResults(taskMessages(store, unit.agentTaskId!)).length, 1);

  handle.child.kill("SIGKILL");
  const exit = await Promise.race([
    handle.exited,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("runner did not die after SIGKILL")), 5_000)),
  ]);
  assert.equal(exit.signal, "SIGKILL", handle.output());

  const resumed = await driveOperation(store.load("op-mao07"), {
    store,
    executor: realExecutor(agentConfig(gw.url, workspace), stateDir),
  });
  assert.equal(resumed.status, "BLOCKED", "recovery keeps the resumed turns fail-closed without a verifier");
  for (const unit of resumed.units) assert.match(unit.blocked?.reason ?? "", /UNVERIFIED/);
  assert.deepEqual(resumed.units.map((unit) => unit.unknownResumes), [1, 1]);
  assert.deepEqual(gw.reads.sort(), ["a.txt", "b.txt"], "resume must not issue either read again");
  for (const unit of resumed.units) {
    const messages = taskMessages(store, unit.agentTaskId!);
    assert.equal(readResults(messages).length, 1, `${unit.id} has exactly one durable read result`);
    assert.equal(messages.filter((message) => message.role === "user" && String(message.content).startsWith("[Work unit resumed")).length, 1);
  }
});

test("ACC-V11-GIT-02: a crash after integration enqueue and before merge resumes to exactly one receipt", async (t) => {
  const root = path.join(os.tmpdir(), `nexus-v11-git02-${process.pid}`);
  fs.mkdirSync(root);
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  git(workspace, ["init", "-q", "-b", "main"]);
  git(workspace, ["config", "user.email", "t@t.invalid"]);
  git(workspace, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(workspace, "base.txt"), "base\n");
  git(workspace, ["add", "."]);
  git(workspace, ["commit", "-qm", "base"]);
  const stateDir = path.join(root, "tasks");
  const env = {
    ...isolatedEnv(root),
    RELEASE_WORKSPACE: workspace,
    RELEASE_STATE_DIR: stateDir,
  };
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    import { newOperation } from "./src/core/operation.ts";
    import { ensureIntegrationWorktree, newOperationGitState, planOperationGit } from "./src/core/operation_git.ts";
    import { driveOperation, OperationStore } from "./src/core/operation_runner.ts";
    const workspace = process.env.RELEASE_WORKSPACE;
    const store = new OperationStore(workspace, process.env.RELEASE_STATE_DIR);
    const state = newOperation("op-git02", "queued crash", [
      { id: "u1", title: "u1", prompt: "u1", acceptanceCriteria: ["u1 writes its requested result."], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } },
      { id: "u2", title: "u2", prompt: "u2", acceptanceCriteria: ["u2 writes its requested result."], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } },
    ], ["r1", "r2"].map((id) => ({ id, provider: "http://127.0.0.1:9", endpoint: "http://127.0.0.1:9/" + id + "/v1", model: "m", capabilities: ["tools"], rank: 0 })), Date.now(), { maxConcurrentUnits: 2, executionBudget: { cpuMilli: 2000, memoryBytes: 2048 } });
    const plan = planOperationGit(workspace, state.id);
    state.git = newOperationGitState(plan);
    state.git.verificationChecks = [{ id: "candidate-whitespace", purpose: "Reject whitespace errors in the frozen candidate", command: "git show --check --oneline HEAD", requirement: "required", cwd: ".", timeoutMs: 30000 }];
    ensureIntegrationWorktree(plan, state.git);
    const executor = { run: async (unit, _resource, ctx) => {
      if (unit.id === "u1") await new Promise(() => {});
      const role = unit.role === "quality_ai_slop" ? "ai_slop" : unit.role === "quality_security" ? "security" : unit.role === "quality_code" ? "code" : undefined;
      if (role && ctx.qualityReviewBinding) {
        const binding = ctx.qualityReviewBinding;
        const evidence = [{ path: binding.changedPaths?.[0] ?? "u2.txt", lineStart: 1, lineEnd: 1, kind: "diff" }];
        const common = { role, promptVersion: "1", changeId: binding.changeId, baseRevision: binding.baseRevision, candidateRevision: binding.candidateRevision, contextDigest: binding.bindingSha256, reviewStatus: "COMPLETE", findings: [], limitations: [] };
        const report = role === "ai_slop" ? { ...common, rating: "Low", slopConcern: false, topReasons: [{ reason: "No supported concern.", evidence }, { reason: "No second concern.", evidence }] }
          : role === "security" ? { ...common, securityConcern: false }
            : { ...common, defectFound: false, navigation: { changedSymbols: [], callersInspected: [], calleesInspected: [], constraintsAndTestsInspected: [], untracedAreas: [] } };
        return { kind: "completed", summary: JSON.stringify(report), outcome: "REVIEW_SUBMITTED" };
      }
      fs.writeFileSync(path.join(ctx.workspace, unit.id + ".txt"), unit.id + "\\n");
      return { kind: "completed", summary: unit.id + " done", outcome: "NOT_REQUIRED" };
    }, integrationPolicy: () => ({ verificationCommands: ["git show --check --oneline HEAD"] }) };
    await driveOperation(state, { store, executor, onEvent: (event) => {
      if (event.type === "INTEGRATION_QUEUED" && event.unitId === "u2") process.kill(process.pid, "SIGKILL");
    } });
    process.exit(4);
  `;
  const handle = childRunner(script, env);
  t.after(async () => {
    await stopChild(handle);
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const exit = await Promise.race([
    handle.exited,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`queued-crash child did not exit\n${handle.output()}`)), 20_000)),
  ]);
  assert.equal(exit.signal, "SIGKILL", handle.output());

  const store = new OperationStore(workspace, stateDir, env.HOME);
  const crashed = store.load("op-git02");
  assert.equal(crashed.units.find((unit) => unit.id === "u2")!.status, "RUNNING");
  assert.equal(crashed.git!.units.u2.frozenCandidate?.unitId, "u2", "the exact unit candidate must be checkpointed before the queue event");
  assert.deepEqual(crashed.git!.units.u2.pendingIntegration, { summary: "u2 done", outcome: "NOT_REQUIRED" }, "the completed executor result must be checkpointed with its candidate");
  assert.equal(crashed.git!.units.u2.frozenCandidate?.candidateRevision, git(crashed.git!.units.u2.worktree, ["rev-parse", "HEAD"]));
  assert.equal(crashed.qualityChanges.length, 1, "the candidate quality record must be saved with its frozen identity");
  assert.equal(crashed.qualityChanges[0].binding.candidateRevision, crashed.git!.units.u2.frozenCandidate!.candidateRevision);
  assert.equal((crashed.integrations ?? []).filter((receipt) => receipt.unitId === "u2").length, 0);
  assert.equal(fs.existsSync(path.join(crashed.git!.integrationWorktree, "u2.txt")), false);
  assert.equal(git(workspace, ["rev-parse", "--verify", `refs/heads/${crashed.git!.integrationBranch}`]).length, 40);
  ensureIntegrationWorktree(planOperationGit(workspace, "op-git02"), crashed.git!);

  // Crash at the second durability edge: Git has merged the candidate, but the runner has not yet saved its receipt.
  const postMergeScript = `
    import { OperationGit } from "./src/core/operation_git.ts";
    import { driveOperation, OperationStore } from "./src/core/operation_runner.ts";
    const workspace = process.env.RELEASE_WORKSPACE;
    const store = new OperationStore(workspace, process.env.RELEASE_STATE_DIR);
    const integrate = OperationGit.prototype.integrate;
    OperationGit.prototype.integrate = async function(unit, result, evidence) {
      const outcome = await integrate.call(this, unit, result, evidence);
      if (unit.id === "u2" && outcome.kind !== "failed") process.kill(process.pid, "SIGKILL");
      return outcome;
    };
    const executor = { run: async (unit, _resource, ctx) => {
      if (unit.id === "u2") throw new Error("completed unit must not be rerun");
      const role = unit.role === "quality_ai_slop" ? "ai_slop" : unit.role === "quality_security" ? "security" : unit.role === "quality_code" ? "code" : undefined;
      if (role && ctx.qualityReviewBinding) {
        const binding = ctx.qualityReviewBinding;
        const evidence = [{ path: binding.changedPaths?.[0] ?? "u2.txt", lineStart: 1, lineEnd: 1, kind: "diff" }];
        const common = { role, promptVersion: "1", changeId: binding.changeId, baseRevision: binding.baseRevision, candidateRevision: binding.candidateRevision, contextDigest: binding.bindingSha256, reviewStatus: "COMPLETE", findings: [], limitations: [] };
        const report = role === "ai_slop" ? { ...common, rating: "Low", slopConcern: false, topReasons: [{ reason: "No supported concern.", evidence }, { reason: "No second concern.", evidence }] }
          : role === "security" ? { ...common, securityConcern: false }
            : { ...common, defectFound: false, navigation: { changedSymbols: [], callersInspected: [], calleesInspected: [], constraintsAndTestsInspected: [], untracedAreas: [] } };
        return { kind: "completed", summary: JSON.stringify(report), outcome: "REVIEW_SUBMITTED" };
      }
      return { kind: "failed", cause: "EXECUTION_FAILED", reason: "u1 is intentionally not resumed", question: "Stop?", options: [{ label: "stop", action: { kind: "cancel_operation" } }] };
    }, integrationPolicy: () => ({ verificationCommands: ["git show --check --oneline HEAD"] }) };
    await driveOperation(store.load("op-git02"), { store, executor });
    process.exit(4);
  `;
  const postMerge = childRunner(postMergeScript, env);
  const postMergeExit = await Promise.race([
    postMerge.exited,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`post-merge crash child did not exit\n${postMerge.output()}`)), 20_000)),
  ]);
  assert.equal(postMergeExit.signal, "SIGKILL", postMerge.output());

  const afterMergeCrash = store.load("op-git02");
  assert.equal((afterMergeCrash.integrations ?? []).filter((receipt) => receipt.unitId === "u2").length, 0, "the receipt is not durable at this crash point");
  assert.equal(git(afterMergeCrash.git!.integrationWorktree, ["show", "HEAD:u2.txt"]), "u2", "the candidate commit is already on the integration branch");

  const recoveryExecutor: WorkUnitExecutor = {
    ...writingExecutor,
    run: async (unit, resource, ctx) => {
      assert.notEqual(unit.id, "u2", "a completed unit must be integrated from its durable result, not rerun");
      return writingExecutor.run(unit, resource, ctx);
    },
  };
  const resumed = await driveOperation(store.load("op-git02"), { store, executor: recoveryExecutor });
  assert.equal(resumed.status, "COMPLETE", JSON.stringify({
    blocked: resumed.blocked,
    branch: crashed.git!.integrationBranch,
    gitState: crashed.git,
    branches: git(workspace, ["branch", "--list"]),
    worktrees: git(workspace, ["worktree", "list", "--porcelain"]),
  }));
  assert.equal(resumed.integrations!.filter((receipt) => receipt.unitId === "u2").length, 1);
  assert.equal(resumed.git!.units.u2.pendingIntegration, undefined);
  assert.equal(resumed.events.filter((event) => event.type === "WORK_INTEGRATED" && event.unitId === "u2").length, 1);
  assert.equal(git(crashed.git!.integrationWorktree, ["show", "HEAD:u2.txt"]), "u2");
  const tip = git(crashed.git!.integrationWorktree, ["rev-parse", "HEAD"]);

  await driveOperation(store.load("op-git02"), { store, executor: recoveryExecutor });
  const final = store.load("op-git02");
  assert.equal(final.integrations!.filter((receipt) => receipt.unitId === "u2").length, 1);
  assert.equal(git(final.git!.integrationWorktree, ["rev-parse", "HEAD"]), tip);
});

test("ACC-V11-GIT-04: cancellation between enqueue and drain skips integration and leaves the branch unmerged", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v11-git04-"));
  const workspace = makeRepo();
  const stateDir = path.join(root, "tasks");
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new OperationStore(workspace, stateDir, path.join(root, "home"));
  const state = isolatedGitState(workspace, "op-git04", unitSpecs(["u1"]));
  store.save(state);
  const integrationTip = git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]);
  const controller = new AbortController();
  let cancelledAtQueue = false;
  let runner: OperationRunner;
  runner = new OperationRunner(state, {
    executor: writingExecutor,
    persist: (current) => store.save(current),
    onEvent: (event: OperationEvent) => {
      if (event.type !== "INTEGRATION_QUEUED" || event.unitId !== "u1") return;
      cancelledAtQueue = true;
      controller.abort();
    },
  });

  await runner.run(controller.signal);

  assert.equal(cancelledAtQueue, true);
  assert.equal(state.status, "CANCELLED");
  const skipped = state.events.filter((event) => event.type === "INTEGRATION_SKIPPED" && event.unitId === "u1");
  assert.equal(skipped.length, 1);
  assert.deepEqual(skipped[0].detail, { reason: "cancelled" });
  assert.equal((state.integrations ?? []).filter((receipt) => receipt.unitId === "u1").length, 0);
  assert.equal(state.events.some((event) => event.type === "WORK_INTEGRATED" && event.unitId === "u1"), false);
  assert.equal(git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]), integrationTip);
  assert.equal(fs.existsSync(path.join(state.git!.integrationWorktree, "u1.txt")), false);
});

test("runner freezes a completed candidate before queueing integration and refuses queue-time drift", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-freeze-queue-"));
  const workspace = makeRepo();
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = isolatedGitState(workspace, "op-quality-freeze-queue", unitSpecs(["u1"]));
  const initialTip = git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]);
  let mutatedAtQueue = false;
  const runner = new OperationRunner(state, {
    executor: writingExecutor,
    persist: () => undefined,
    onEvent: (event) => {
      if (event.type !== "INTEGRATION_QUEUED" || event.unitId !== "u1") return;
      const worktree = state.git!.units.u1.worktree;
      fs.appendFileSync(path.join(worktree, "u1.txt"), "late change after completion\n");
      mutatedAtQueue = true;
    },
  });

  await runner.run();

  assert.equal(mutatedAtQueue, true);
  assert.equal(git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]), initialTip, "queue-time edits must not enter the integration branch");
  assert.equal((state.integrations ?? []).some((receipt) => receipt.unitId === "u1"), false);
  const rejected = state.events.find((event) => event.type === "WORK_BLOCKED" && event.unitId === "u1");
  assert.match(String(rejected?.detail?.reason ?? ""), /candidate changed after its quality evidence was frozen/);
  assert.match(fs.readFileSync(path.join(state.git!.units.u1.worktree, "u1.txt"), "utf8"), /late change after completion/);
});

test("runner does not queue integration when the frozen-candidate checkpoint cannot be saved", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-freeze-save-"));
  const workspace = makeRepo();
  const stateDir = path.join(root, "tasks");
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new OperationStore(workspace, stateDir, path.join(root, "home"));
  const state = isolatedGitState(workspace, "op-quality-freeze-save", unitSpecs(["u1"]));
  store.save(state);
  const initialTip = git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]);
  let failCheckpoint = true;
  const events: OperationEvent[] = [];
  const runner = new OperationRunner(state, {
    executor: writingExecutor,
    persist: (current) => {
      if (failCheckpoint && current.git?.units.u1?.frozenCandidate) {
        failCheckpoint = false;
        throw new Error("candidate checkpoint storage unavailable");
      }
      store.save(current);
    },
    onEvent: (event) => events.push(event),
  });

  await runner.run();

  assert.equal(events.some((event) => event.type === "INTEGRATION_QUEUED" && event.unitId === "u1"), false);
  assert.equal(git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]), initialTip);
  assert.equal(store.load(state.id).git!.units.u1.frozenCandidate, undefined, "failed checkpoint must not be silently persisted by a later state save");
  assert.equal(store.load(state.id).qualityChanges.length, 0, "a failed checkpoint must not leave behind an unbound quality record");
});

test("quality reviewer attempts are durable before dispatch and all three bound reports gate integration", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-review-durable-"));
  const workspace = makeRepo();
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = isolatedGitState(workspace, "op-quality-review-durable", unitSpecs(["u1"]));
  const persisted: DurableOperationState[] = [];
  const dispatchedRoles: string[] = [];
  let runner: OperationRunner;
  runner = new OperationRunner(state, {
    executor: {
      ...writingExecutor,
      run: async (unit, selectedResource, ctx) => {
        const role = unit.role === "quality_ai_slop" ? "ai_slop" : unit.role === "quality_security" ? "security" : unit.role === "quality_code" ? "code" : undefined;
        if (!role) return writingExecutor.run(unit, selectedResource, ctx);
        const record = state.qualityChanges.find((item) => item.binding.sourceUnitId === "u1")!;
        assert.equal(record.checkRuns.at(-1)?.outcome, "PASSED", "candidate check must settle before reviewer dispatch");
        assert.ok(persisted.some((snapshot) => snapshot.qualityChanges.some((item) => item.checkRuns.some((run) => run.runId === record.checkRuns.at(-1)?.runId && run.outcome === "PASSED"))), "terminal candidate-check evidence must be persisted before reviewer dispatch");
        const pending = record.reviewRuns.find((run) => run.role === role && run.outcome === "PENDING");
        assert.ok(pending, `${role} intent must be saved before reviewer dispatch`);
        assert.ok(persisted.some((snapshot) => snapshot.qualityChanges.some((item) => item.reviewRuns.some((run) => run.runId === pending.runId && run.outcome === "PENDING"))), `${role} PENDING state must be visible in durable snapshots before dispatch`);
        dispatchedRoles.push(role);
        return writingExecutor.run(unit, selectedResource, ctx);
      },
    },
    persist: (current) => { persisted.push(structuredClone(current)); },
  });

  await runner.run();

  assert.deepEqual(dispatchedRoles, ["ai_slop", "security", "code"]);
  assert.equal((state.integrations ?? []).filter((receipt) => receipt.unitId === "u1").length, 1);
  const record = state.qualityChanges.find((item) => item.binding.sourceUnitId === "u1")!;
  assert.deepEqual(record.reviewRuns.map((run) => run.outcome), ["SUBMITTED", "SUBMITTED", "SUBMITTED"]);
  assert.equal(new Set(record.reviewRuns.map((run) => run.invocationId)).size, 3);
});

test("required quality gate cannot be skipped by omitting model-authored acceptance criteria", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-gate-policy-required-"));
  const workspace = makeRepo();
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = isolatedGitState(workspace, "op-quality-gate-no-criteria", [
    { id: "u1", title: "u1", prompt: "write a changed file", executionResources: { cpuMilli: 1000, memoryBytes: 1024 } },
  ]);
  const store = new OperationStore(workspace, path.join(root, "tasks"), root);
  const runner = new OperationRunner(state, { executor: writingExecutor, persist: (current) => store.save(current) });

  await runner.run();

  assert.equal(state.git!.qualityGateRequired, true);
  assert.equal(state.status, "BLOCKED");
  assert.equal(state.integrations?.length ?? 0, 0, "missing acceptance criteria must not skip the merge gate");
  const record = state.qualityChanges.find((item) => item.binding.sourceUnitId === "u1");
  assert.ok(record, "the changed candidate should still receive its frozen quality record");
  assert.equal(record.binding.acceptanceCriteria, undefined);
  assert.equal(record.checkRuns.at(-1)?.outcome, "PASSED", "configured candidate checks run before context failure is reported");
  assert.equal(record.reviewRuns.length, 0, "reviewers are not dispatched without complete trusted review context");
  assert.match(state.units.find((unit) => unit.id === "u1")?.blocked?.decision.question ?? "", /acceptance criteria.*missing/i);
});

test("durable operation policy cannot be downgraded after creation", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-gate-policy-downgrade-"));
  const workspace = makeRepo();
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = isolatedGitState(workspace, "op-quality-gate-policy-immutable", [
    { id: "u1", title: "u1", prompt: "write a changed file", acceptanceCriteria: ["u1 writes its requested result."], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } },
  ]);
  const store = new OperationStore(workspace, path.join(root, "tasks"), root);
  store.save(state);
  (state.git as any).qualityGateRequired = false;
  assert.throws(() => store.save(state), /qualityGateRequired=true/);
});

test("a failing frozen-candidate check blocks reviewers and integration", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-candidate-check-failure-"));
  const workspace = makeRepo();
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = isolatedGitState(workspace, "op-candidate-check-failure", unitSpecs(["u1"]));
  const before = git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]);
  const failedCommand = "exit 19";
  state.git!.verificationChecks = [{
    id: "candidate-reject",
    purpose: "Reject the candidate in this regression test",
    command: failedCommand,
    requirement: "required",
    cwd: ".",
    timeoutMs: 30_000,
  }];
  let reviewerDispatches = 0;
  const executor: WorkUnitExecutor = {
    ...writingExecutor,
    integrationPolicy: () => ({ verificationCommands: [failedCommand] }),
    run: async (unit, selectedResource, ctx) => {
      if (unit.role?.startsWith("quality_")) reviewerDispatches++;
      return writingExecutor.run(unit, selectedResource, ctx);
    },
  };
  const persisted: DurableOperationState[] = [];
  const runner = new OperationRunner(state, { executor, persist: (current) => persisted.push(structuredClone(current)) });

  const result = await runner.run();

  assert.equal(result.status, "BLOCKED");
  assert.equal(reviewerDispatches, 0, "review inference must not start after a failed required check");
  assert.equal(git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]), before, "the failed candidate must not be integrated");
  const record = state.qualityChanges.find((item) => item.binding.sourceUnitId === "u1")!;
  assert.equal(record.checkRuns.length, 1);
  assert.equal(record.checkRuns[0]!.outcome, "FAILED");
  assert.equal(record.checkRuns[0]!.exitCode, 19);
  assert.ok(persisted.some((snapshot) => snapshot.qualityChanges.some((item) => item.checkRuns.some((run) => run.runId === record.checkRuns[0]!.runId && run.outcome === "FAILED"))), "failed check result must be durable");
});

test("process death after candidate-check intent settles UNKNOWN without redispatch", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-candidate-check-crash-"));
  const workspace = makeRepo();
  const stateDir = path.join(root, "tasks");
  const marker = path.join(root, "candidate-check-dispatches.txt");
  const env = { ...isolatedEnv(root), CHECK_WORKSPACE: workspace, CHECK_STATE_DIR: stateDir, CHECK_MARKER: marker };
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    import { newOperation } from "./src/core/operation.ts";
    import { OperationGit, ensureIntegrationWorktree, newOperationGitState, planOperationGit } from "./src/core/operation_git.ts";
    import { driveOperation, OperationStore } from "./src/core/operation_runner.ts";
    const workspace = process.env.CHECK_WORKSPACE;
    const marker = process.env.CHECK_MARKER;
    const store = new OperationStore(workspace, process.env.CHECK_STATE_DIR);
    const command = "git show --check --oneline HEAD";
    const state = newOperation("op-candidate-check-crash", "candidate check crash", [
      { id: "u1", title: "u1", prompt: "u1", acceptanceCriteria: ["u1 writes its requested result."], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } },
    ], [{ id: "r1", provider: "http://127.0.0.1:9", endpoint: "http://127.0.0.1:9/v1", model: "m", capabilities: ["tools"], rank: 0 }], Date.now(), { executionBudget: { cpuMilli: 1000, memoryBytes: 1024 } });
    const plan = planOperationGit(workspace, state.id);
    state.git = newOperationGitState(plan);
    state.git.verificationChecks = [{ id: "candidate-whitespace", purpose: "Reject whitespace errors in the frozen candidate", command, requirement: "required", cwd: ".", timeoutMs: 30000 }];
    ensureIntegrationWorktree(plan, state.git);
    OperationGit.prototype.runFrozenCandidateCheck = async function() {
      fs.appendFileSync(marker, "dispatch\\n");
      process.kill(process.pid, "SIGKILL");
      throw new Error("unreachable");
    };
    await driveOperation(state, { store, executor: {
      integrationPolicy: () => ({ verificationCommands: [command] }),
      run: async (unit, _resource, ctx) => {
        fs.writeFileSync(path.join(ctx.workspace, unit.id + ".txt"), "u1\\n");
        return { kind: "completed", summary: "u1 complete", outcome: "NOT_REQUIRED" };
      },
    } });
    process.exit(4);
  `;
  const child = childRunner(script, env);
  const exit = await Promise.race([
    child.exited,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`candidate-check crash child did not exit\\n${child.output()}`)), 15_000)),
  ]);
  assert.equal(exit.signal, "SIGKILL", child.output());

  const store = new OperationStore(workspace, stateDir, env.HOME);
  const crashed = store.load("op-candidate-check-crash");
  const record = crashed.qualityChanges.find((item) => item.binding.sourceUnitId === "u1")!;
  assert.equal(record.checkRuns.length, 1);
  assert.equal(record.checkRuns[0]!.outcome, "PENDING", "crash must leave the durable intent unresolved");
  assert.equal(fs.readFileSync(marker, "utf8").trim().split(/\r?\n/).length, 1);

  const resumed = await driveOperation(crashed, { store, entry: "existing", resumeAfterDecision: true, executor: {
    integrationPolicy: () => ({ verificationCommands: ["git show --check --oneline HEAD"] }),
    run: async () => { throw new Error("implementation and pending candidate check must not be replayed"); },
  } });
  assert.equal(resumed.status, "BLOCKED");
  assert.equal(store.load("op-candidate-check-crash").qualityChanges[0]!.checkRuns[0]!.outcome, "UNKNOWN");
  assert.equal(fs.readFileSync(marker, "utf8").trim().split(/\r?\n/).length, 1, "resume must not dispatch the command a second time");
  assert.equal(fs.existsSync(path.join(crashed.git!.baseDir, "quality-checks", record.checkRuns[0]!.runId)), false,
    "recovery cleans the abandoned check worktree before blocking");
});

test("process death after durable reviewer intent blocks recovery without replaying the review", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-review-crash-"));
  const workspace = makeRepo();
  const stateDir = path.join(root, "tasks");
  const env = { ...isolatedEnv(root), REVIEW_WORKSPACE: workspace, REVIEW_STATE_DIR: stateDir };
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    import { newOperation } from "./src/core/operation.ts";
    import { ensureIntegrationWorktree, newOperationGitState, planOperationGit } from "./src/core/operation_git.ts";
    import { driveOperation, OperationStore } from "./src/core/operation_runner.ts";
    const workspace = process.env.REVIEW_WORKSPACE;
    const store = new OperationStore(workspace, process.env.REVIEW_STATE_DIR);
    const state = newOperation("op-quality-review-crash", "review crash", [
      { id: "u1", title: "u1", prompt: "u1", acceptanceCriteria: ["u1 writes its requested result."], executionResources: { cpuMilli: 1000, memoryBytes: 1024 } },
    ], [{ id: "r1", provider: "http://127.0.0.1:9", endpoint: "http://127.0.0.1:9/v1", model: "m", capabilities: ["tools"], rank: 0 }], Date.now(), { executionBudget: { cpuMilli: 1000, memoryBytes: 1024 } });
    const plan = planOperationGit(workspace, state.id);
    state.git = newOperationGitState(plan);
    state.git.verificationChecks = [{ id: "candidate-whitespace", purpose: "Reject whitespace errors in the frozen candidate", command: "git show --check --oneline HEAD", requirement: "required", cwd: ".", timeoutMs: 30000 }];
    ensureIntegrationWorktree(plan, state.git);
    await driveOperation(state, { store, executor: { run: async (unit, _resource, ctx) => {
      if (unit.role?.startsWith("quality_")) process.kill(process.pid, "SIGKILL");
      fs.writeFileSync(path.join(ctx.workspace, unit.id + ".txt"), "u1\\n");
      return { kind: "completed", summary: "u1 complete", outcome: "NOT_REQUIRED" };
    }, integrationPolicy: () => ({ verificationCommands: ["git show --check --oneline HEAD"] }) } });
    process.exit(4);
  `;
  const child = childRunner(script, env);
  const exit = await Promise.race([
    child.exited,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`review-crash child did not exit\\n${child.output()}`)), 15_000)),
  ]);
  assert.equal(exit.signal, "SIGKILL", child.output());

  const store = new OperationStore(workspace, stateDir, env.HOME);
  const crashed = store.load("op-quality-review-crash");
  const record = crashed.qualityChanges.find((item) => item.binding.sourceUnitId === "u1")!;
  assert.equal(record.reviewRuns.length, 1);
  assert.equal(record.reviewRuns[0]!.outcome, "PENDING");
  const failedSettlement = structuredClone(crashed);
  let failedSettlementDispatches = 0;
  const failedSettlementRunner = new OperationRunner(failedSettlement, {
    executor: { run: async () => { failedSettlementDispatches++; throw new Error("review must not be replayed"); } },
    persist: (current) => {
      if (current.qualityChanges.some((change) => change.reviewRuns.some((run) => run.outcome === "UNKNOWN"))) {
        throw new Error("quality review settlement storage unavailable");
      }
    },
  });
  await failedSettlementRunner.run();
  assert.equal(failedSettlementDispatches, 0);
  assert.equal(failedSettlement.qualityChanges[0]!.reviewRuns[0]!.outcome, "PENDING",
    "a failed UNKNOWN checkpoint must preserve the conservative durable PENDING state in memory");

  let reviewerDispatches = 0;
  const resumed = await driveOperation(crashed, {
    store,
    executor: { run: async (unit) => {
      if (unit.role?.startsWith("quality_")) reviewerDispatches++;
      throw new Error("completed source work or pending reviewer must not be replayed");
    } },
    entry: "existing",
  });
  assert.equal(resumed.status, "BLOCKED", resumed.pauseReason);
  assert.equal(reviewerDispatches, 0);
  const recoveredReview = store.load("op-quality-review-crash").qualityChanges[0]!.reviewRuns[0]!;
  assert.equal(recoveredReview.outcome, "UNKNOWN");
  assert.match(recoveredReview.failureReason ?? "", /process ended before the reviewer result was durably observed/);
  assert.equal((resumed.integrations ?? []).some((receipt) => receipt.unitId === "u1"), false);
});

test("malformed quality reviewer output settles evidence and blocks the merge", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-review-malformed-"));
  const workspace = makeRepo();
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = isolatedGitState(workspace, "op-quality-review-malformed", unitSpecs(["u1"]));
  const before = git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]);
  const runner = new OperationRunner(state, {
    executor: {
      ...writingExecutor,
      run: async (unit, selectedResource, ctx) => {
        if (unit.role === "quality_ai_slop") return { kind: "completed", summary: "looks fine", outcome: "REVIEW_SUBMITTED" };
        return writingExecutor.run(unit, selectedResource, ctx);
      },
    },
    persist: () => undefined,
  });

  const result = await runner.run();

  assert.equal(result.status, "BLOCKED");
  assert.equal(git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]), before);
  assert.equal((state.integrations ?? []).some((receipt) => receipt.unitId === "u1"), false);
  const actions = state.units.find((unit) => unit.id === "u1")!.blocked!.decision.options.map((option) => option.action.kind);
  assert.ok(actions.length > 0 && actions.every((action) => action === "cancel_operation"), "malformed reviewer output has no safe replay path");
  assert.match(state.units.find((unit) => unit.id === "u1")!.blocked!.decision.question, /cannot be safely repaired by replaying the reviewer/);
  const record = state.qualityChanges.find((item) => item.binding.sourceUnitId === "u1")!;
  assert.equal(record.reviewRuns.length, 1);
  assert.equal(record.reviewRuns[0]!.outcome, "MALFORMED");
  assert.ok(state.events.some((event) => event.type === "QUALITY_REVIEW_BLOCKED" && event.unitId === "u1"));
});

test("dedicated quality reviewer results cannot be frozen or integrated as code candidates", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-reviewer-no-merge-"));
  const workspace = makeRepo();
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = isolatedGitState(workspace, "op-quality-reviewer-no-merge", [{
    id: "review-security", title: "Security review", role: "quality_security", prompt: "Review the frozen candidate",
  }]);
  const integrationTip = git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]);
  let executorCalls = 0;
  const runner = new OperationRunner(state, {
    executor: {
      ...writingExecutor,
      run: async (unit, _resource, ctx) => {
        executorCalls++;
        fs.writeFileSync(path.join(ctx.workspace!, "review-output.txt"), "should never be treated as implementation");
        return { kind: "completed", summary: "security review report", outcome: "REVIEW_SUBMITTED" };
      },
    },
    persist: () => undefined,
  });

  await runner.run();

  assert.equal(executorCalls, 1);
  assert.equal(git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]), integrationTip);
  assert.equal((state.integrations ?? []).some((receipt) => receipt.unitId === "review-security"), false);
  assert.equal(state.git!.units["review-security"]!.frozenCandidate, undefined);
  assert.equal(state.qualityChanges.length, 0);
  assert.deepEqual(
    state.events.filter((event) => event.type === "INTEGRATION_SKIPPED" && event.unitId === "review-security").map((event) => event.detail),
    [{ reason: "quality_review_evidence_not_linked" }],
  );
  assert.equal(state.units.find((unit) => unit.id === "review-security")?.status, "BLOCKED");
});

test("operation runner refuses a quality review before agent creation when frozen change context is not wired", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-reviewer-missing-context-"));
  const workspace = makeRepo();
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = isolatedGitState(workspace, "op-quality-reviewer-missing-context", [{
    id: "review-security", title: "Security review", role: "quality_security", prompt: "Review the frozen candidate",
  }]);
  const integrationTip = git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]);
  let agentCreations = 0;
  const executor = new AgentWorkUnitExecutor({
    baseConfig: agentConfig("http://127.0.0.1:9/v1", workspace),
    createAgent: () => { agentCreations++; throw new Error("agent must not be created without frozen review context"); },
  });
  const runner = new OperationRunner(state, { executor, persist: () => undefined });

  await runner.run();

  assert.equal(agentCreations, 0, "missing frozen context must fail before inference or agent construction");
  assert.equal(git(state.git!.integrationWorktree, ["rev-parse", "HEAD"]), integrationTip);
  assert.equal((state.integrations ?? []).some((receipt) => receipt.unitId === "review-security"), false);
  assert.equal(state.git!.units["review-security"]!.frozenCandidate, undefined);
  assert.equal(state.units.find((unit) => unit.id === "review-security")?.status, "BLOCKED");
});

test("ACC-V11-CTX-04: checkpoint restore then resume fails closed as UNVERIFIED", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v11-ctx04-"));
  const workspace = makeRepo({ "a.txt": "alpha\n" });
  const stateDir = path.join(root, "tasks");
  const gw = await agentGateway((body) => isResume(body)
    ? { kind: "done", summary: "continued restored context" }
    : { kind: "read", file: "a.txt" });
  t.after(async () => {
    await gw.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new OperationStore(workspace, stateDir, path.join(root, "home"));
  const executor = realExecutor(agentConfig(gw.url, workspace, 1), stateDir);
  const initial = newOperation(
    "op-ctx04",
    "checkpoint verification",
    [{ id: "u1", title: "u1", prompt: "Read a.txt and continue" }],
    [resource("primary", gw.url)],
    Date.now(),
  );

  const blocked = await driveOperation(initial, { store, executor });
  assert.equal(blocked.status, "BLOCKED");
  assert.match(blocked.units[0].blocked?.reason ?? "", /step limit/);
  createContextCheckpoint(store.manager, blocked, "u1", "before-resume");
  store.save(blocked);

  const restored = store.load("op-ctx04");
  restoreContextCheckpoint(store.manager, restored, "u1", "before-resume");
  store.save(restored);
  const resumed = await driveOperation(store.load("op-ctx04"), { store, executor });

  assert.equal(resumed.status, "BLOCKED");
  assert.notEqual(resumed.units[0].status, "COMPLETE");
  assert.match(resumed.units[0].blocked?.reason ?? "", /UNVERIFIED/);
  const task = store.manager.loadTaskState(resumed.units[0].agentTaskId!);
  assert.equal(task.lastTurn?.outcome, "UNVERIFIED");
  assert.equal(task.unverifiedChangesPending, true);
  assert.notEqual(task.lastTurn?.outcome, "VERIFIED");
  assert.equal(gw.requests.some((body) => isResume(body)), true, "the restored conversation drove a real resume turn");
});

test("unit verifier candidateId is host-bound to the frozen candidate and rejects stale mismatch", async (t) => {
  const { computeCandidateIdentitySync } = await import("../src/core/candidate.js");
  const workspace = makeRepo({ "src.txt": "base\n" });
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  // Case 1: matching pre-freeze candidateId -> relationshipToFrozenCandidate=bound
  const boundState = isolatedGitState(workspace, "op-unit-verifier-bound", unitSpecs(["u1"]));
  const seenEvidence: string[] = [];
  const boundRunner = new OperationRunner(boundState, {
    executor: {
      ...writingExecutor,
      run: async (unit, selectedResource, ctx) => {
        if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
          seenEvidence.push(...(ctx.qualityReviewCheckEvidence ?? []));
          return writingExecutor.run(unit, selectedResource, ctx);
        }
        const out = await writingExecutor.run(unit, selectedResource, ctx);
        if (out.kind === "completed") {
          const digest = computeCandidateIdentitySync(ctx.workspace!).candidateId;
          return {
            ...out,
            verification: { command: REQUIRED_CANDIDATE_CHECK, status: "PASSED", hasExecutedTests: true, candidateId: digest, isDeliverableBound: true },
          };
        }
        return out;
      },
    },
    persist: () => undefined,
  });
  const boundResult = await boundRunner.run();
  assert.equal(boundResult.status, "COMPLETE", `bound operation failed: ${JSON.stringify(boundState.units[0]?.blocked)}`);
  assert.ok(seenEvidence.some((line) => line.includes("relationshipToFrozenCandidate=bound")), "matching pre-freeze digest must bind unit verifier");

  // Case 2: mismatched candidateId (stale verification) -> fails closed before review/integration
  const staleState = isolatedGitState(workspace, "op-unit-verifier-stale", unitSpecs(["u1"]));
  const before = git(staleState.git!.integrationWorktree, ["rev-parse", "HEAD"]);
  let reviewerDispatched = false;
  const staleRunner = new OperationRunner(staleState, {
    executor: {
      ...writingExecutor,
      run: async (unit, selectedResource, ctx) => {
        if (unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") {
          reviewerDispatched = true;
          return writingExecutor.run(unit, selectedResource, ctx);
        }
        const out = await writingExecutor.run(unit, selectedResource, ctx);
        if (out.kind === "completed") {
          return {
            ...out,
            verification: { command: "test-cmd", status: "PASSED", hasExecutedTests: true, candidateId: "0".repeat(64), isDeliverableBound: true },
          };
        }
        return out;
      },
    },
    persist: () => undefined,
  });
  const staleResult = await staleRunner.run();
  assert.equal(staleResult.status, "BLOCKED");
  assert.equal(reviewerDispatched, false, "stale unit verifier mismatch must block before dispatching reviewers");
  assert.equal(git(staleState.git!.integrationWorktree, ["rev-parse", "HEAD"]), before);
  assert.match(staleState.units[0]!.blocked?.reason ?? "", /stale verification/);
});

test("unit verifier receipt is rejected when the worktree changes between identity capture and freeze", async (t) => {
  const { computeCandidateIdentitySync } = await import("../src/core/candidate.js");
  const workspace = makeRepo({ "src.txt": "base\n" });
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const state = isolatedGitState(workspace, "op-unit-verifier-freeze-race", unitSpecs(["u1"]));
  const originalFreeze = OperationGit.prototype.freezeCandidate;
  let injected = false;
  let reviewerDispatched = false;
  let verifiedCandidateId: string | undefined;
  OperationGit.prototype.freezeCandidate = function (unitId) {
    if (unitId === "u1" && !injected) {
      const worktree = this.unitState(unitId)?.worktree;
      assert.ok(worktree, "unit worktree should exist at freeze boundary");
      fs.writeFileSync(path.join(worktree, "u1.txt"), "changed after verifier identity capture\n");
      injected = true;
    }
    return originalFreeze.call(this, unitId);
  };
  t.after(() => { OperationGit.prototype.freezeCandidate = originalFreeze; });

  const runner = new OperationRunner(state, {
    executor: {
      ...writingExecutor,
      run: async (unit, selectedResource, ctx) => {
        if (["quality_ai_slop", "quality_security", "quality_code"].includes(unit.role)) reviewerDispatched = true;
        const result = await writingExecutor.run(unit, selectedResource, ctx);
        if (result.kind !== "completed" || unit.role === "quality_ai_slop" || unit.role === "quality_security" || unit.role === "quality_code") return result;
        const candidateId = computeCandidateIdentitySync(ctx.workspace!).candidateId;
        verifiedCandidateId = candidateId;
        return {
          ...result,
          verification: { command: REQUIRED_CANDIDATE_CHECK, status: "PASSED", hasExecutedTests: true, candidateId, isDeliverableBound: true },
        };
      },
    },
    persist: () => undefined,
  });

  const result = await runner.run();
  assert.equal(injected, true, "the deterministic race was injected at the actual freeze boundary");
  assert.equal(result.status, "BLOCKED", `candidate mismatch must stop before reviewer or integration dispatch: ${JSON.stringify(state.units[0]?.blocked)}`);
  assert.equal(reviewerDispatched, false);
  assert.match(state.units[0]!.blocked?.reason ?? "", /candidate|verification/i);
  const frozen = state.git!.units.u1!.frozenCandidate;
  assert.ok(frozen, "the attempted frozen candidate should remain available for diagnosis");
  assert.ok(verifiedCandidateId);
  assert.equal(state.git!.units.u1!.pendingIntegration?.verification?.candidateId, verifiedCandidateId);
  assert.equal(state.git!.units.u1!.pendingIntegration?.verification?.frozenCandidateRelationship, "stale_mismatch");
  assert.equal(git(state.git!.units.u1!.worktree, ["show", `${frozen.candidateRevision}:u1.txt`]), "changed after verifier identity capture");
});

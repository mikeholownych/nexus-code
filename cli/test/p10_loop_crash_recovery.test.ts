import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./helpers/leak_guard.js";
import { LoopOrchestrator } from "../src/loop.js";
import { OperationStore } from "../src/core/operation_runner.js";
import { makeRepo } from "./helpers/fixtures.js";
import type { HarnessConfig } from "../src/types.js";

const cliRoot = fileURLToPath(new URL("..", import.meta.url));
const tsxLoader = fileURLToPath(new URL("../node_modules/tsx/dist/esm/index.mjs", import.meta.url));

const DRIVER = `
  import fs from "node:fs";
  import path from "node:path";
  import { LoopOrchestrator } from "./src/loop.ts";
  import { OperationStore } from "./src/core/operation_runner.ts";
  const { MODE: mode, WORKSPACE: workspace, STATE_DIR: stateDir, MARKER: marker, RESUME_MARKER: resumeMarker, RESULT: resultPath, LOOP_ID: loopId } = process.env;
  const config = { endpoint: "http://127.0.0.1:9001/v1", model: "model-a", maxSteps: 4, temperature: 0, workspace, shell: "bash" };
  const resources = ["a", "b"].map((id, rank) => ({ id, provider: "fixture", endpoint: "http://127.0.0.1:" + (9001 + rank) + "/v1", model: "model-" + id, capabilities: ["tools"], qualifications: ["research", "architecture", "implementation", "verification", "review"], maxConcurrentUnits: 1, rank }));
  const store = new OperationStore(workspace, stateDir);
  const executor = {
    async run(unit) {
      fs.appendFileSync(path.join(workspace, "crash-effect.txt"), mode + ":" + unit.id + "\\n");
      if (mode === "start") {
        fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, unitId: unit.id }));
        await new Promise(() => { setInterval(() => {}, 1_000); });
      }
      if (mode === "resume") fs.writeFileSync(resumeMarker, JSON.stringify({ pid: process.pid, unitId: unit.id }));
      return {
        kind: "completed",
        summary: unit.id === "review" ? "ACCEPT: independent evidence review passed" : unit.id + " complete",
        outcome: unit.id === "verify" ? "VERIFIED" : "COMPLETED",
        ...(unit.id === "verify" ? { verification: { command: "npm test", status: "PASSED", hasExecutedTests: true } } : {}),
      };
    },
  };
  if (mode === "complete-child") {
    const saveOperation = store.save.bind(store);
    store.save = (operation, ...args) => {
      const result = saveOperation(operation, ...args);
      if (operation.status === "COMPLETE" && operation.id.endsWith("-i001")) {
        fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, operationId: operation.id }));
        // The child operation is durable; hold before the loop parent can settle that child.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
      }
      return result;
    };
  }
  const loops = new LoopOrchestrator(config, { store, executor, resources, maxInProcessWaitMs: 10_000 });
  const result = mode === "start" || mode === "complete-child"
    ? await loops.start("Crash during a running child must not replay it", { condition: { kind: "verification", command: "npm test" }, maxIterations: 1, maxDurationMs: 60_000 })
    : await loops.resume(loopId);
  fs.writeFileSync(resultPath, JSON.stringify(result));
`;

interface ChildRun {
  process: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output(): string;
}

function runDriver(env: NodeJS.ProcessEnv): ChildRun {
  const child = spawn(process.execPath, ["--import", tsxLoader, "--input-type=module", "--eval", DRIVER], { cwd: cliRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk; });
  child.stderr?.on("data", (chunk) => { output += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return { process: child, exited, output: () => output };
}

async function waitFor(check: () => boolean, description: string, timeoutMs = 15_000, output?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}${output ? `\n${output()}` : ""}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForExit(child: ChildRun, description: string, timeoutMs = 30_000) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      child.exited,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}\n${child.output()}`)), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("V132-01: a real process kill during loop child execution becomes UNKNOWN_EFFECT without replay", { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-loop-crash-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeRepo({ "README.md": "base\n" });
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const marker = path.join(root, "running.json");
  const resumeMarker = path.join(root, "replayed.json");
  const resultPath = path.join(root, "resume-result.json");
  const config: HarnessConfig = { endpoint: "http://127.0.0.1:9001/v1", model: "model-a", maxSteps: 4, temperature: 0, workspace, shell: "bash" };
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, ".state"),
    NEXUS_STATE_DIR: path.join(home, ".nexus"),
    WORKSPACE: workspace,
    STATE_DIR: stateDir,
    MARKER: marker,
    RESUME_MARKER: resumeMarker,
    RESULT: resultPath,
  };

  let running: ChildRun | undefined;
  let resumed: ChildRun | undefined;
  try {
    running = runDriver({ ...baseEnv, MODE: "start" });
    await waitFor(() => fs.existsSync(marker), "the first child executor dispatch", 15_000, () => running!.output());
    const markerRecord = JSON.parse(fs.readFileSync(marker, "utf8"));
    const probe = new LoopOrchestrator(config, { store: new OperationStore(workspace, stateDir) });
    const loop = probe.list()[0];
    assert.ok(loop);
    const childId = loop.state.currentOperationId;
    assert.ok(childId, "loop checkpointed its child ID before the executor started");
    const before = new OperationStore(workspace, stateDir).load(childId);
    assert.equal(before.units.find((unit) => unit.id === markerRecord.unitId)?.status, "RUNNING");

    running.process.kill("SIGKILL");
    const killed = await waitForExit(running, "the killed loop process");
    assert.equal(killed.signal, "SIGKILL");

    resumed = runDriver({ ...baseEnv, MODE: "resume", LOOP_ID: loop.id });
    const resumedExit = await waitForExit(resumed, "loop recovery after process death");
    assert.equal(resumedExit.code, 0, resumed.output());
    assert.equal(fs.existsSync(resumeMarker), false, "recovery must not replay the RUNNING work unit");
    assert.equal(fs.readFileSync(path.join(workspace, "crash-effect.txt"), "utf8").trim().split("\n").length, 1, "the workspace side effect remains single after recovery");
    const recovered = JSON.parse(fs.readFileSync(resultPath, "utf8"));
    assert.equal(recovered.status, "UNKNOWN_EFFECT");
    assert.equal(recovered.state.currentOperationId, childId);
    assert.equal(recovered.state.iterations[0].status, "UNKNOWN_EFFECT");
    assert.match(recovered.state.reason, /interrupted process; no automatic replay was attempted/i);
    assert.equal(new OperationStore(workspace, stateDir).load(childId).units.find((unit) => unit.id === markerRecord.unitId)?.status, "RUNNING");
  } finally {
    for (const child of [resumed, running]) {
      if (child && child.process.exitCode === null && child.process.signalCode === null) child.process.kill("SIGKILL");
    }
    for (const child of [resumed, running]) {
      if (child) await child.exited.catch(() => undefined);
    }
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("V132-01: a real process kill after child completion recovers parent settlement without rerunning work", { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-loop-settlement-crash-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const workspace = makeRepo({ "README.md": "base\n" });
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const marker = path.join(root, "settlement-boundary.json");
  const resumeMarker = path.join(root, "replayed-after-settlement-crash.json");
  const resultPath = path.join(root, "resume-result.json");
  const config: HarnessConfig = { endpoint: "http://127.0.0.1:9001/v1", model: "model-a", maxSteps: 4, temperature: 0, workspace, shell: "bash" };
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, ".state"),
    NEXUS_STATE_DIR: path.join(home, ".nexus"),
    WORKSPACE: workspace,
    STATE_DIR: stateDir,
    MARKER: marker,
    RESUME_MARKER: resumeMarker,
    RESULT: resultPath,
  };
  let running: ChildRun | undefined;
  let resumed: ChildRun | undefined;
  try {
    running = runDriver({ ...baseEnv, MODE: "complete-child" });
    await waitFor(() => fs.existsSync(marker), "the completed child before parent settlement", 15_000, () => running!.output());
    const loop = new LoopOrchestrator(config, { store: new OperationStore(workspace, stateDir) }).list()[0];
    assert.ok(loop);
    const childId = loop.state.currentOperationId;
    assert.ok(childId, "parent retains its child identity until settlement is durable");
    const store = new OperationStore(workspace, stateDir);
    assert.equal(store.load(childId).status, "COMPLETE", "the child result is durable before the parent checkpoint");
    assert.equal(loop.state.iterations[0]?.status, "RUNNING", "the parent still records its previous durable state");
    const effectCountBeforeKill = fs.readFileSync(path.join(workspace, "crash-effect.txt"), "utf8").trim().split("\n").length;

    running.process.kill("SIGKILL");
    const killed = await waitForExit(running, "the killed loop process at parent settlement");
    assert.equal(killed.signal, "SIGKILL");

    resumed = runDriver({ ...baseEnv, MODE: "resume", LOOP_ID: loop.id });
    const resumedExit = await waitForExit(resumed, "loop parent settlement recovery after process death");
    assert.equal(resumedExit.code, 0, resumed.output());
    assert.equal(fs.existsSync(resumeMarker), false, "recovery consumes the saved child result without rerunning work");
    assert.equal(fs.readFileSync(path.join(workspace, "crash-effect.txt"), "utf8").trim().split("\n").length, effectCountBeforeKill, "recovery does not repeat the completed child's workspace effects");
    const recovered = JSON.parse(fs.readFileSync(resultPath, "utf8"));
    assert.equal(recovered.status, "COMPLETE");
    assert.equal(recovered.state.iterations.length, 1);
    assert.equal(recovered.state.iterations[0].operationId, childId);
    assert.equal(recovered.state.iterations[0].status, "COMPLETE");
    assert.equal(new OperationStore(workspace, stateDir).load(childId).status, "COMPLETE");
  } finally {
    for (const child of [resumed, running]) {
      if (child && child.process.exitCode === null && child.process.signalCode === null) child.process.kill("SIGKILL");
    }
    for (const child of [resumed, running]) {
      if (child) await child.exited.catch(() => undefined);
    }
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

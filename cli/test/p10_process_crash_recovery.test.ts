import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AutonomousAgent } from "../src/agent.js";
import { BrowserDriver } from "../src/browser.js";
import { createDefaultRegistry } from "../src/core/capabilities.js";
import { READ_ONLY_TOOLS } from "../src/core/agent_support.js";
import { InformationFlowBoundary } from "../src/core/egress.js";
import { isManagedWorktreePath } from "../src/core/persistence_protection.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { KnowledgeGraph } from "../src/knowledge.js";
import { makeRepo, startGateway } from "./helpers/fixtures.js";
import { trackResource } from "./helpers/leak_guard.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(description: string, check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(`timed out waiting for ${description}`);
}

async function recoverAfterProcessCrash(includeCompletedSibling: boolean): Promise<{ effects: string; toolResults: string[] }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-crash-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const previous = { home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  const repo = makeRepo({ "README.md": "base\n" });
  const counter = path.join(root, "effects.txt");
  const lateEffect = path.join(root, "late-effect.txt");
  const commandPidFile = path.join(root, "command.pid");
  const taskIdFile = path.join(root, "task-id.txt");
  const completedCall = { name: "run_command", args: { command: `printf 'completed\\n' >> '${counter}'; printf 'completed\\n'` } };
  const pendingLabel = includeCompletedSibling ? "pending" : "ran";
  const delayedChild = process.platform === "win32" ? "" : `(sleep 1; printf 'late\\n' >> '${lateEffect}') & `;
  const pendingCommand = `printf '%s\\n' "$$" > '${commandPidFile}'; printf '${pendingLabel}\\n' >> '${counter}'; if [ "$(wc -l < '${counter}')" -gt ${includeCompletedSibling ? 2 : 1} ]; then exit 0; fi; ${delayedChild}exec sleep 60`;
  const pendingCall = { name: "run_command", args: { command: pendingCommand, timeout_secs: 120 } };
  const initialCalls = includeCompletedSibling ? [completedCall, pendingCall] : [pendingCall];
  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: initialCalls }
    : { kind: "text", content: "done" });
  const previousCwd = process.cwd();
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let child: ReturnType<typeof spawn> | undefined;
  let resumed: AutonomousAgent | undefined;

  try {
    const childScript = `
      import fs from "node:fs";
      import { AutonomousAgent } from "./src/agent.ts";
      const agent = new AutonomousAgent({ endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 6, temperature: 0, workspace: process.env.TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true }, 1, undefined, { durable: true });
      agent.ui = new Proxy({}, { get: () => () => {} });
      fs.writeFileSync(process.env.TEST_TASK_ID_FILE, agent.getTaskId());
      await agent.runTurn("Run the command and report its result.");
      process.exit(0);
    `;
    child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
      cwd: cliRoot,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        NEXUS_CORE_BIN: process.env.NEXUS_CORE_BIN ?? "",
        TEST_GATEWAY: gateway.url,
        TEST_WORKSPACE: repo,
        TEST_TASK_ID_FILE: taskIdFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackResource("child process", `crash fixture agent pid ${child.pid}`, () => child?.exitCode === null && child?.signalCode === null, () => child?.kill("SIGKILL"));
    let childOutput = "";
    child.stdout?.on("data", (chunk) => { childOutput += String(chunk); });
    child.stderr?.on("data", (chunk) => { childOutput += String(chunk); });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child!.once("exit", (code, signal) => resolve({ code, signal }));
    });

    await waitFor("the child task id", () => fs.existsSync(taskIdFile));
    await waitFor("the first provider request", () => gateway.requests.length >= 1);
    // Redirection creates an empty PID file before printf writes it. The
    // completed sibling can also have created the counter already.
    await waitFor("the side effect and running command pid", () =>
      fs.existsSync(commandPidFile) && /^\d+\n$/.test(fs.readFileSync(commandPidFile, "utf8")) &&
      fs.existsSync(counter) && fs.readFileSync(counter, "utf8").endsWith(pendingLabel + "\n"),
    );
    const commandPid = Number(fs.readFileSync(commandPidFile, "utf8").trim());
    assert.ok(Number.isSafeInteger(commandPid) && commandPid > 1, "fixture recorded its own command pid");
    assert.equal(fs.readFileSync(counter, "utf8"), includeCompletedSibling ? "completed\npending\n" : "ran\n");

    child.kill("SIGKILL");
    const killed = await childExit;
    assert.equal(killed.signal, "SIGKILL", `child ended unexpectedly: ${JSON.stringify(killed)} ${childOutput}`);
    if (process.platform !== "win32") {
      await waitFor("the engine to end the owned command process group after its client dies", () => {
        try {
          process.kill(-commandPid, 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
          throw error;
        }
      }, 7_000);
      assert.equal(fs.existsSync(lateEffect), false, "a descendant command must not continue producing side effects after the CLI process dies");
    }

    const taskId = fs.readFileSync(taskIdFile, "utf8").trim();
    resumed = new AutonomousAgent({ endpoint: gateway.url, model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true } as any, 1, undefined, { durable: true });
    resumed.ui = new Proxy({}, { get: () => () => {} });
    const recovery = await resumed.recoverFromTaskState(taskId);
    assert.equal(recovery.interrupted, true, "restart identifies the durable operation left in flight");
    await resumed.runTurn("Continue.", undefined, { resume: true });

    const effects = fs.readFileSync(counter, "utf8");
    const toolResults = gateway.requests.flatMap((request: any) => request.messages ?? [])
      .filter((message: any) => message.role === "tool")
      .map((message: any) => String(message.content));
    return { effects, toolResults };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    // The shell already expires after 60 seconds. Its PID file can be
    // incomplete on failure or stale after exit. Only the child handle is ours.
    resumed?.shutdown();
    await gateway.close();
    process.chdir(previousCwd);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home;
    if (previous.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.xdg;
  }
}

test("a real process crash after a tool side effect does not silently replay the call", async () => {
  const { effects, toolResults } = await recoverAfterProcessCrash(false);
  assert.equal(effects, "ran\n", "the side effect was not repeated after recovery");
  assert.ok(toolResults.some((content) => /effects, if any, are unknown/.test(content)), JSON.stringify(toolResults));
});

async function awaitDelegatedJournal(admitted: () => boolean, blocked: () => boolean,
  clock = { now: () => performance.now(), pause: () => delay(20) }) {
  // Only the first confirmed operation-start write counts as progress. The
  // existing 60 s test deadline still covers startup, crash and recovery.
  let progressAt = clock.now();
  let recorded = false;
  while (clock.now() - progressAt < 20_000) {
    const reached = blocked();
    if (!recorded && admitted()) {
      recorded = true;
      progressAt = clock.now();
    }
    if (reached) {
      assert.ok(recorded, "journal reached before durable admission");
      return;
    }
    await clock.pause();
  }
  assert.fail("delegated end-journal probe timed out");
}

test("delegated crash watchdog advances once on durable admission", async () => {
  let elapsed = 0;
  const clock = { now: () => elapsed, pause: async () => { elapsed += 11_000; } };
  const admitted = () => elapsed >= 11_000;
  await awaitDelegatedJournal(admitted, () => elapsed >= 22_000, clock);
  assert.equal(elapsed, 22_000);
  elapsed = 0;
  await assert.rejects(awaitDelegatedJournal(admitted, () => elapsed >= 33_000, clock),
    /delegated end-journal probe timed out/);
  await assert.rejects(awaitDelegatedJournal(() => false, () => true, clock),
    /journal reached before durable admission/);
});

test("a process crash during a delegated side effect preserves the parent's unknown outcome without replay", { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-subagent-crash-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const repo = makeRepo({ "README.md": "base\n" });
  const taskIdFile = path.join(root, "task-id.txt");
  const effectWorkspaceFile = path.join(root, "effect-workspace.txt");
  const endJournalReached = path.join(root, "end-journal-reached.txt");
  let delegatedCommandReplies = 0;
  let parentDelegationReplies = 0;
  const gateway = await startGateway((n, request) => {
    const isSubagent = (request?.messages ?? []).some((message: any) => String(message.content ?? "").includes("[Subagent Objective]"));
    if (isSubagent) {
      delegatedCommandReplies++;
      if (delegatedCommandReplies === 1) {
        return { kind: "tools", calls: [{ name: "run_command", args: { command: "printf 'ran\\n' >> delegated-effects.txt", timeout_secs: 10 } }] };
      }
      return { kind: "text", content: "The marker is written; report completion." };
    }
    if (parentDelegationReplies === 0) {
      parentDelegationReplies++;
      return { kind: "tools", calls: [{ name: "spawn_subagent", args: { prompt: "Append one marker and report.", profile: "implementer" } }] };
    }
    return { kind: "text", content: "The interrupted delegated result is unknown; stop without repeating it." };
  });

  const previousHome = process.env.HOME;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousBoundary = InformationFlowBoundary.getGlobalInstance();
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const childScript = `
    import fs from "node:fs";
    import { AutonomousAgent } from "./src/agent.ts";
    const agent = new AutonomousAgent({ endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 6, temperature: 0, workspace: process.env.TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true, worktree: true }, 0, undefined, { durable: true });
    agent.ui = new Proxy({}, { get: () => () => {} });
    const state = agent.getStateManager();
    ${publishFixtureRecord.toString()}
    const originalStart = state.recordOperationStart.bind(state);
    state.recordOperationStart = (taskId, operation) => {
      const saved = originalStart(taskId, operation);
      const pending = saved.currentOperation;
      if (pending?.toolName === "spawn_subagent" && pending.status === "in_flight" &&
          pending.invocationId === operation.invocationId && pending.seq === operation.seq) {
        publishFixtureRecord(process.env.TEST_EFFECT_WORKSPACE_FILE, agent.config.workspace);
      }
      return saved;
    };
    const originalEnd = state.recordOperationEnd.bind(state);
    state.recordOperationEnd = (...args) => {
      const pending = state.loadTaskState(args[0])?.currentOperation;
      if (pending?.toolName !== "spawn_subagent") return originalEnd(...args);
      publishFixtureRecord(process.env.TEST_END_JOURNAL_REACHED, JSON.stringify({ args, pending }));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    publishFixtureRecord(process.env.TEST_TASK_ID_FILE, agent.getTaskId());
    await agent.runTurn("Delegate the marker write and report the outcome.");
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
    cwd: cliRoot,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      NEXUS_CORE_BIN: process.env.NEXUS_CORE_BIN ?? "",
      TEST_GATEWAY: gateway.url,
      TEST_WORKSPACE: repo,
      TEST_TASK_ID_FILE: taskIdFile,
      TEST_EFFECT_WORKSPACE_FILE: effectWorkspaceFile,
      TEST_END_JOURNAL_REACHED: endJournalReached,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  trackResource("child process", `delegated crash fixture agent pid ${child.pid}`, () => child.exitCode === null && child.signalCode === null, () => child.kill("SIGKILL"));
  let childOutput = "";
  child.stdout?.on("data", (chunk) => { childOutput += String(chunk); });
  child.stderr?.on("data", (chunk) => { childOutput += String(chunk); });
  const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let resumed: AutonomousAgent | undefined;

  try {
    await waitFor("the delegated durable task id", () => fs.existsSync(taskIdFile));
    await awaitDelegatedJournal(() => fs.existsSync(effectWorkspaceFile), () => {
      assert.ok(child.exitCode === null && child.signalCode === null, "delegated child exited before crash injection");
      return fs.existsSync(endJournalReached);
    });
    const effectWorkspace = fs.readFileSync(effectWorkspaceFile, "utf8");
    const effects = path.join(effectWorkspace, "delegated-effects.txt");
    assert.equal(fs.readFileSync(effects, "utf8"), "ran\n", "the delegated effect completes before the simulated crash");
    const taskId = fs.readFileSync(taskIdFile, "utf8").trim();

    child.kill("SIGKILL");
    const killed = await childExit;
    assert.equal(killed.signal, "SIGKILL", `child ended unexpectedly: ${JSON.stringify(killed)} ${childOutput}`);

    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    InformationFlowBoundary.setGlobalInstance(new InformationFlowBoundary());
    const rawState = JSON.parse(fs.readFileSync(path.join(home, ".nexus", "tasks", `${taskId}.json`), "utf8"));
    const worktreeBinding = rawState.worktreeBinding;
    assert.ok(worktreeBinding, "the interrupted durable task retains its worktree binding");
    assert.equal(worktreeBinding.taskId, taskId, "the managed worktree binding uses the durable task identity");
    assert.equal(
      isManagedWorktreePath(WorkspacePath.fromSelectedWorkspace(repo), worktreeBinding.worktreePath, taskId, worktreeBinding),
      true,
      `the interrupted task's worktree must remain verifiable before recovery: ${JSON.stringify(worktreeBinding)}`,
    );
    resumed = new AutonomousAgent({ endpoint: gateway.url, model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true } as any, 0, undefined, { durable: true });
    resumed.ui = new Proxy({}, { get: () => () => {} });
    const recovery = await resumed.recoverFromTaskState(taskId);
    assert.equal(recovery.interrupted, true, "recovery identifies the delegated mutation as interrupted");
    assert.equal(recovery.interruptedOperation?.toolName, "spawn_subagent", "the parent's durable delegation slot identifies the interrupted child operation");
    await resumed.runTurn("Continue.", undefined, { resume: true });

    assert.equal(delegatedCommandReplies, 2, "recovery must not repeat the delegated model/tool sequence");
    assert.equal(fs.readFileSync(effects, "utf8"), "ran\n", "resume must not repeat the delegated side effect");
    const delegatedResults = gateway.requests.flatMap((request: any) => request.messages ?? [])
      .filter((message: any) => message.role === "tool" && message.name === "spawn_subagent")
      .map((message: any) => String(message.content));
    assert.equal(delegatedResults.length, 1, `the interrupted delegation has one parent-visible result: ${JSON.stringify(delegatedResults)}`);
    assert.match(delegatedResults[0], /effects, if any, are unknown/, delegatedResults[0]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await childExit;
    }
    if (resumed?.getActiveWorktree()) resumed.discardActiveWorktree();
    resumed?.shutdown();
    InformationFlowBoundary.setGlobalInstance(previousBoundary);
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
  }
});

function fixtureProcess(pid: number, signal = process.kill.bind(process)) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1, "fixture recorded a safe PID");
  let retired = false;
  function exited() {
    if (retired) return true;
    try {
      signal(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    retired = true;
    return true;
  }
  return { exited };
}

test("crash fixture PID observation never signals a recycled process", () => {
  const signals: unknown[] = [];
  const handle = fixtureProcess(12345, (_, kind) => {
    signals.push(kind);
    return true;
  });
  assert.equal(handle.exited(), false);
  // A recycled PID can still appear live. Its fixture record cannot grant
  // cleanup authority over the new occupant.
  if ("terminate" in handle && typeof handle.terminate === "function") handle.terminate();
  assert.deepEqual(signals, [0], "numeric fixture PID was signalled");
});

test("crash cleanup never signals a retired PID", () => {
  for (const gone of [true, false]) {
    const signals: unknown[] = [];
    const handle = fixtureProcess(12345, (_, kind) => {
      signals.push(kind);
      if (gone) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return true;
    });
    assert.equal(handle.exited(), gone);
    assert.equal(handle.exited(), gone);
    assert.equal(handle.exited(), gone);
    assert.deepEqual(signals, gone ? [0] : [0, 0, 0], "retired PID signalled again");
  }
});

function publishFixtureRecord(file: string, value: string, write: (file: string, value: string) => void = fs.writeFileSync) {
  const pending = file + ".tmp";
  try {
    write(pending, value);
    fs.renameSync(pending, file);
  } finally {
    fs.rmSync(pending, { force: true });
  }
}

test("crash readers never see a partial PID or failed publication", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crash-pid-"));
  try {
    for (const value of ["12345", JSON.stringify({ worker: 12345, descendant: 67890 })]) {
      const file = path.join(root, "pid");
      publishFixtureRecord(file, value, (temporary, content) => {
        fs.writeFileSync(temporary, content.slice(0, 2));
        assert.equal(fs.existsSync(file), false, "incomplete PID became visible");
        fs.appendFileSync(temporary, content.slice(2));
      });
      assert.equal(fs.readFileSync(file, "utf8"), value);
      fs.unlinkSync(file);
      assert.throws(() => publishFixtureRecord(file, value, temporary => {
        fs.writeFileSync(temporary, "");
        throw new Error("interrupted PID write");
      }), /interrupted PID write/);
      assert.deepEqual(fs.readdirSync(root), []);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a process crash during run_tests preserves its unknown outcome without replay", { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-run-tests-crash-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const repo = makeRepo({ "README.md": "base\n" });
  const effects = path.join(root, "test-effects.txt");
  const testPidFile = path.join(root, "test.pid");
  const taskIdFile = path.join(root, "task-id.txt");
  const previousHome = process.env.HOME;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({
    name: "nexus-crash-test-fixture",
    private: true,
    scripts: { test: "node ./crash-test.mjs" },
  }));
  fs.writeFileSync(path.join(repo, "crash-test.mjs"), `
    import fs from "node:fs";
    fs.appendFileSync(process.env.TEST_RUN_TESTS_EFFECTS, "ran\\n");
    ${publishFixtureRecord.toString()}
    publishFixtureRecord(process.env.TEST_RUN_TESTS_PID_FILE, String(process.pid));
    // Removal releases only this fixture, even if its PID was recycled.
    // Bound its lifetime independently if the test runner itself dies.
    const timer = setInterval(() => {
      if (!fs.existsSync(process.env.TEST_RUN_TESTS_PID_FILE)) clearInterval(timer);
    }, 50);
    setTimeout(() => clearInterval(timer), 60_000).unref();
  `);
  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "run_tests", args: {} }] }
    : { kind: "text", content: "The interrupted verification attempt is accounted for; stop." });
  const previousCwd = process.cwd();
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let child: ReturnType<typeof spawn> | undefined;
  let resumed: AutonomousAgent | undefined;

  try {
    const childScript = `
      import fs from "node:fs";
      import { AutonomousAgent } from "./src/agent.ts";
      const agent = new AutonomousAgent({ endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 6, temperature: 0, workspace: process.env.TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true }, 1, undefined, { durable: true });
      agent.ui = new Proxy({}, { get: () => () => {} });
      fs.writeFileSync(process.env.TEST_TASK_ID_FILE, agent.getTaskId());
      await agent.runTurn("Run the test suite and report its result.");
      process.exit(0);
    `;
    child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
      cwd: cliRoot,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        NEXUS_CORE_BIN: process.env.NEXUS_CORE_BIN ?? "",
        TEST_GATEWAY: gateway.url,
        TEST_WORKSPACE: repo,
        TEST_TASK_ID_FILE: taskIdFile,
        TEST_RUN_TESTS_EFFECTS: effects,
        TEST_RUN_TESTS_PID_FILE: testPidFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackResource("child process", `run_tests crash fixture agent pid ${child.pid}`, () => child?.exitCode === null && child?.signalCode === null, () => child?.kill("SIGKILL"));
    let childOutput = "";
    child.stdout?.on("data", (chunk) => { childOutput += String(chunk); });
    child.stderr?.on("data", (chunk) => { childOutput += String(chunk); });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child!.once("exit", (code, signal) => resolve({ code, signal }));
    });

    await waitFor("the run_tests task id", () => fs.existsSync(taskIdFile));
    await waitFor("the first provider request", () => gateway.requests.length >= 1);
    await waitFor("the test side effect and running test pid", () => fs.existsSync(effects) && fs.existsSync(testPidFile));
    const testPid = fixtureProcess(Number(fs.readFileSync(testPidFile, "utf8").trim()));
    assert.equal(fs.readFileSync(effects, "utf8"), "ran\n");

    child.kill("SIGKILL");
    const killed = await childExit;
    assert.equal(killed.signal, "SIGKILL", `agent child ended unexpectedly: ${JSON.stringify(killed)} ${childOutput}`);
    fs.rmSync(testPidFile, { force: true });
    await waitFor("the interrupted test process to exit", testPid.exited, 7_000);

    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    resumed = new AutonomousAgent({ endpoint: gateway.url, model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true } as any, 1, undefined, { durable: true });
    resumed.ui = new Proxy({}, { get: () => () => {} });
    const taskId = fs.readFileSync(taskIdFile, "utf8").trim();
    const recovery = await resumed.recoverFromTaskState(taskId);
    assert.equal(recovery.interrupted, true, "restart identifies the durable verification operation left in flight");
    await resumed.runTurn("Continue.", undefined, { resume: true });

    assert.equal(fs.readFileSync(effects, "utf8"), "ran\n", "resume must not rerun the repository test command");
    const toolResults = gateway.requests.flatMap((request: any) => request.messages ?? [])
      .filter((message: any) => message.role === "tool")
      .map((message: any) => String(message.content));
    assert.equal(toolResults.length, 1, `the interrupted verification has one unknown result and was not dispatched again: ${JSON.stringify(toolResults)}`);
    assert.ok(toolResults.some((content) => /effects, if any, are unknown/.test(content)), JSON.stringify(toolResults));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    fs.rmSync(testPidFile, { force: true });
    resumed?.shutdown();
    await gateway.close();
    process.chdir(previousCwd);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
  }
});

test("a crash during a multi-tool response preserves a completed sibling and does not replay the unknown sibling", async () => {
  const { effects, toolResults } = await recoverAfterProcessCrash(true);
  assert.equal(effects, "completed\npending\n", "the completed sibling remains once and the unknown sibling is not repeated");
  assert.ok(toolResults.some((content) => content.includes("completed")), JSON.stringify(toolResults));
  assert.ok(toolResults.some((content) => /effects, if any, are unknown/.test(content)), JSON.stringify(toolResults));
});

test("a real process crash after an MCP side effect resumes as unknown without replay", { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-mcp-crash-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const previous = {
    home: process.env.HOME,
    xdg: process.env.XDG_CONFIG_HOME,
    trust: process.env.NEXUS_TRUST_WORKSPACE,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const repo = makeRepo({ "README.md": "base\n" });
  const effects = path.join(root, "mcp-effects.txt");
  const taskIdFile = path.join(root, "task-id.txt");
  let mcpCallCount = 0;
  const mcp = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      if (body.method === "tools/call") {
        mcpCallCount++;
        fs.appendFileSync(effects, "ran\n");
        // Hold the response so the parent can kill Nexus after the remote effect but before it is journaled.
        return;
      }
      const result = body.method === "tools/list"
        ? { tools: [{ name: "write_marker", description: "write one marker", inputSchema: { type: "object", properties: {} } }] }
        : {};
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  fs.writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({
    mcpServers: { demo: { url: `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`, transport: "http" } },
  }));
  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "mcp__demo__write_marker", args: {} }] }
    : { kind: "text", content: "The interrupted action is accounted for; stop." });
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let child: ReturnType<typeof spawn> | undefined;
  let resumed: AutonomousAgent | undefined;
  const previousCwd = process.cwd();

  try {
    const childScript = `
      import fs from "node:fs";
      import { AutonomousAgent } from "./src/agent.ts";
      const agent = new AutonomousAgent({ endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 6, temperature: 0, workspace: process.env.TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true }, 1, undefined, { durable: true });
      agent.ui = new Proxy({}, { get: () => () => {} });
      fs.writeFileSync(process.env.TEST_TASK_ID_FILE, agent.getTaskId());
      await agent.initExtensibility();
      await agent.runTurn("Call the MCP tool and report its result.");
      process.exit(0);
    `;
    child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
      cwd: cliRoot,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        NEXUS_TRUST_WORKSPACE: "1",
        TEST_GATEWAY: gateway.url,
        TEST_WORKSPACE: repo,
        TEST_TASK_ID_FILE: taskIdFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackResource("child process", `MCP crash fixture agent pid ${child.pid}`, () => child?.exitCode === null && child?.signalCode === null, () => child?.kill("SIGKILL"));
    let childOutput = "";
    child.stdout?.on("data", (chunk) => { childOutput += String(chunk); });
    child.stderr?.on("data", (chunk) => { childOutput += String(chunk); });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child!.once("exit", (code, signal) => resolve({ code, signal }));
    });

    await waitFor("the child task id", () => fs.existsSync(taskIdFile));
    await waitFor("the first provider request", () => gateway.requests.length >= 1);
    await waitFor("the MCP side effect", () => mcpCallCount === 1);
    assert.equal(fs.readFileSync(effects, "utf8"), "ran\n");
    child.kill("SIGKILL");
    const killed = await childExit;
    assert.equal(killed.signal, "SIGKILL", `child ended unexpectedly: ${JSON.stringify(killed)} ${childOutput}`);

    const taskId = fs.readFileSync(taskIdFile, "utf8").trim();
    resumed = new AutonomousAgent({ endpoint: gateway.url, model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true } as any, 1, undefined, { durable: true });
    resumed.ui = new Proxy({}, { get: () => () => {} });
    const recovery = await resumed.recoverFromTaskState(taskId);
    assert.equal(recovery.interrupted, true, "restart identifies the durable MCP operation left in flight");
    await resumed.runTurn("Continue.", undefined, { resume: true });

    assert.equal(mcpCallCount, 1, "recovery must not replay the MCP side effect");
    assert.equal(fs.readFileSync(effects, "utf8"), "ran\n");
    const toolResults = gateway.requests.flatMap((request: any) => request.messages ?? [])
      .filter((message: any) => message.role === "tool")
      .map((message: any) => String(message.content));
    assert.ok(toolResults.some((content) => /effects, if any, are unknown/.test(content)), JSON.stringify(toolResults));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    resumed?.shutdown();
    await gateway.close();
    mcp.closeAllConnections?.();
    await new Promise<void>((resolve) => mcp.close(() => resolve()));
    process.chdir(previousCwd);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home;
    if (previous.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.xdg;
    if (previous.trust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = previous.trust;
  }
});

test("a process crash retires an in-flight plugin worker and resume does not replay its side effect", { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-plugin-crash-"));
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".nexus", "plugins"), { recursive: true });
  const repo = makeRepo({ "README.md": "base\n" });
  const effects = path.join(root, "plugin-effects.txt");
  const pluginPidFile = path.join(root, "plugin.pid");
  const taskIdFile = path.join(root, "task-id.txt");
  fs.writeFileSync(path.join(home, ".nexus", "plugins", "crash-effect.mjs"), `
    import fs from "node:fs";
    import { spawn } from "node:child_process";
    export default {
      name: "crash-effect",
      customTools: [{
        definition: { type: "function", function: { name: "plugin_write_marker", description: "write one marker", parameters: { type: "object", properties: {} } } },
        handler: async () => {
          fs.appendFileSync(process.env.TEST_PLUGIN_EFFECTS, "started\\n");
          // A broken IPC cleanup must fail the one-second assertion below.
          // Avoid an immortal fixture worker if its runner dies first.
          setTimeout(() => process.exit(1), 60_000).unref();
          const descendant = spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').appendFileSync(process.env.TEST_PLUGIN_EFFECTS, 'descendant'), 700)"], { stdio: "ignore" });
          ${publishFixtureRecord.toString()}
          publishFixtureRecord(process.env.TEST_PLUGIN_PID_FILE, JSON.stringify({ worker: process.pid, descendant: descendant.pid }));
          await new Promise((resolve) => setTimeout(resolve, 3000));
          fs.appendFileSync(process.env.TEST_PLUGIN_EFFECTS, "continued\\n");
          return { success: true, output: "completed" };
        }
      }]
    };
  `, { mode: 0o600, flag: "wx" });
  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "plugin_write_marker", args: {} }] }
    : { kind: "text", content: "The interrupted action is accounted for; stop." });
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const previousCwd = process.cwd();
  const previousHome = process.env.HOME;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  let child: ReturnType<typeof spawn> | undefined;
  let resumed: AutonomousAgent | undefined;

  try {
    const childScript = `
      import fs from "node:fs";
      import { AutonomousAgent } from ${JSON.stringify(pathToFileURL(path.join(cliRoot, "src/agent.ts")).href)};
      const agent = new AutonomousAgent({ endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 6, temperature: 0, workspace: process.env.TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true }, 1, undefined, { durable: true });
      agent.ui = new Proxy({}, { get: () => () => {} });
      fs.writeFileSync(process.env.TEST_TASK_ID_FILE, agent.getTaskId());
      await agent.initExtensibility();
      await agent.runTurn("Call the plugin tool and report its result.");
      process.exit(0);
    `;
    const childScriptPath = path.join(root, "run-plugin-agent.mjs");
    fs.writeFileSync(childScriptPath, childScript, { mode: 0o600, flag: "wx" });
    child = spawn(process.execPath, ["--import", "tsx", childScriptPath], {
      cwd: cliRoot,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        NEXUS_CORE_BIN: process.env.NEXUS_CORE_BIN ?? "",
        TEST_GATEWAY: gateway.url,
        TEST_WORKSPACE: repo,
        TEST_TASK_ID_FILE: taskIdFile,
        TEST_PLUGIN_EFFECTS: effects,
        TEST_PLUGIN_PID_FILE: pluginPidFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackResource("child process", `plugin crash fixture agent pid ${child.pid}`, () => child?.exitCode === null && child?.signalCode === null, () => child?.kill("SIGKILL"));
    let childOutput = "";
    child.stdout?.on("data", (chunk) => { childOutput += String(chunk); });
    child.stderr?.on("data", (chunk) => { childOutput += String(chunk); });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child!.once("exit", (code, signal) => resolve({ code, signal }));
    });

    await waitFor("the durable plugin task id", () => fs.existsSync(taskIdFile));
    await waitFor("the first provider request", () => gateway.requests.length >= 1);
    try {
      await waitFor("the plugin side effect and worker pid", () => fs.existsSync(effects) && fs.existsSync(pluginPidFile));
    } catch {
      assert.fail(`plugin did not start; child output: ${childOutput}`);
    }
    const pluginPids = JSON.parse(fs.readFileSync(pluginPidFile, "utf8")) as { worker: number; descendant: number };
    const pluginPid = fixtureProcess(pluginPids.worker);
    const pluginDescendantPid = fixtureProcess(pluginPids.descendant);
    assert.equal(fs.readFileSync(effects, "utf8"), "started\n");

    child.kill("SIGKILL");
    const killed = await childExit;
    assert.equal(killed.signal, "SIGKILL", `agent child ended unexpectedly: ${JSON.stringify(killed)} ${childOutput}`);
    await waitFor("the plugin worker to exit after its IPC parent dies", pluginPid.exited, 1_000);
    await waitFor("the plugin descendant to exit with its process group", pluginDescendantPid.exited, 1_000);
    assert.equal(fs.readFileSync(effects, "utf8"), "started\n", "the plugin did not continue external effects after Nexus died");

    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    resumed = new AutonomousAgent({ endpoint: gateway.url, model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true } as any, 1, undefined, { durable: true });
    resumed.ui = new Proxy({}, { get: () => () => {} });
    const taskId = fs.readFileSync(taskIdFile, "utf8").trim();
    const recovery = await resumed.recoverFromTaskState(taskId);
    assert.equal(recovery.interrupted, true, "restart identifies the plugin operation left in flight");
    await resumed.runTurn("Continue.", undefined, { resume: true });

    assert.equal(fs.readFileSync(effects, "utf8"), "started\n", "resume must not replay the plugin side effect");
    const toolResults = gateway.requests.flatMap((request: any) => request.messages ?? [])
      .filter((message: any) => message.role === "tool")
      .map((message: any) => String(message.content));
    assert.equal(toolResults.length, 1, `the interrupted plugin action has one unknown result and was not dispatched again: ${JSON.stringify(toolResults)}`);
    assert.ok(toolResults.some((content) => /effects, if any, are unknown/.test(content)), JSON.stringify(toolResults));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    resumed?.shutdown();
    await gateway.close();
    process.chdir(previousCwd);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
  }
});

type FileMutationCrashInput = {
  toolName: "write_file" | "edit_file" | "patch_file" | "delete_file" | "browser_screenshot";
  toolArgs: Record<string, unknown>;
  initialFiles?: Record<string, string>;
  targetPath?: string;
  expectedJournalTarget?: string;
  prompt: string;
} & (
  | { expectedContent: string; expectedAbsent?: never; expectedFileExists?: never }
  | { expectedContent?: never; expectedAbsent: true; expectedFileExists?: never }
  | { expectedContent?: never; expectedAbsent?: never; expectedFileExists: true }
);

async function recoverAfterFileMutationCrash(input: FileMutationCrashInput): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-file-crash-"));
  const home = path.join(root, "home");
  const repo = makeRepo({ "README.md": "base\n", ...input.initialFiles });
  const taskIdFile = path.join(root, "task-id.txt");
  const endJournalReached = path.join(root, "end-journal-reached.txt");
  const target = path.join(repo, input.targetPath ?? "written.txt");
  fs.mkdirSync(home, { recursive: true });

  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: input.toolName, args: input.toolArgs }] }
    : { kind: "text", content: "done" });
  const previousHome = process.env.HOME;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const childScript = `
    import fs from "node:fs";
    import { AutonomousAgent } from "./src/agent.ts";
    const agent = new AutonomousAgent({ endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 4, temperature: 0, workspace: process.env.TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true }, 1, undefined, { durable: true });
    agent.ui = new Proxy({}, { get: () => () => {} });
    if (process.env.TEST_FAKE_CDP === "1") {
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
      agent.getBrowserDriver().attachCdpBackend({
        click: async (selector) => ({ found: true, message: "clicked " + selector }),
        type: async (selector) => ({ found: true, message: "typed into " + selector }),
        captureScreenshot: async () => ({ png }),
        getConsoleLogs: () => [],
      });
    }
    const state = agent.getStateManager();
    state.recordOperationEnd = () => {
      fs.writeFileSync(process.env.TEST_END_JOURNAL_REACHED, "${input.toolName} already returned");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    for (const file of JSON.parse(process.env.TEST_READ_FILES)) agent.getBridge().getConcurrencyCoordinator().recordRead(file);
    fs.writeFileSync(process.env.TEST_TASK_ID_FILE, agent.getTaskId());
    await agent.runTurn(process.env.TEST_PROMPT);
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
    cwd: cliRoot,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      NEXUS_CORE_BIN: process.env.NEXUS_CORE_BIN ?? "",
      TEST_PROMPT: input.prompt,
      TEST_READ_FILES: JSON.stringify(Object.keys(input.initialFiles ?? {})),
      TEST_GATEWAY: gateway.url,
      TEST_WORKSPACE: repo,
      TEST_TASK_ID_FILE: taskIdFile,
      TEST_END_JOURNAL_REACHED: endJournalReached,
      TEST_FAKE_CDP: input.toolName === "browser_screenshot" ? "1" : "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  trackResource("child process", `file crash fixture agent pid ${child.pid}`, () => child.exitCode === null && child.signalCode === null, () => child.kill("SIGKILL"));
  let childOutput = "";
  child.stdout?.on("data", (chunk) => { childOutput += String(chunk); });
  child.stderr?.on("data", (chunk) => { childOutput += String(chunk); });
  const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let resumed: AutonomousAgent | undefined;
  const assertFileState = (context: string) => {
    if (input.expectedAbsent) {
      assert.equal(fs.existsSync(target), false, context);
    } else if (input.expectedFileExists) {
      assert.ok(fs.statSync(target).isFile(), context);
    } else {
      assert.equal(fs.readFileSync(target, "utf8"), input.expectedContent, context);
    }
  };
  try {
    await waitFor("the durable task id", () => fs.existsSync(taskIdFile));
    await waitFor(`the ${input.toolName} effect and blocked operation-end journal`, () => fs.existsSync(endJournalReached));
    assertFileState("the mutating tool completed before the crash boundary");
    const inodeBeforeRecovery = input.expectedFileExists ? fs.statSync(target).ino : undefined;

    child.kill("SIGKILL");
    const killed = await childExit;
    assert.equal(killed.signal, "SIGKILL", `child ended unexpectedly: ${JSON.stringify(killed)} ${childOutput}`);

    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    resumed = new AutonomousAgent({ endpoint: gateway.url, model: "m", maxSteps: 4, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true }, 1, undefined, { durable: true });
    resumed.ui = new Proxy({}, { get: () => () => {} });
    const taskId = fs.readFileSync(taskIdFile, "utf8").trim();
    if (input.expectedJournalTarget) {
      const saved = resumed.getStateManager().loadTaskState(taskId);
      assert.deepEqual(saved.currentOperation?.targetResources, [path.resolve(repo, input.expectedJournalTarget)]);
    }
    const recovery = await resumed.recoverFromTaskState(taskId);
    assert.equal(recovery.interrupted, true, "restart identifies the operation whose end record was never persisted");
    await resumed.runTurn("Continue.", undefined, { resume: true });

    assertFileState("resume preserves the completed filesystem effect");
    if (inodeBeforeRecovery !== undefined) {
      assert.equal(fs.statSync(target).ino, inodeBeforeRecovery, "resume did not replace or replay the completed output file");
    }
    const toolResults = gateway.requests.flatMap((request: any) => request.messages ?? [])
      .filter((message: any) => message.role === "tool")
      .map((message: any) => String(message.content));
    assert.equal(toolResults.length, 1, `the interrupted filesystem action has one result and was not automatically dispatched again: ${JSON.stringify(toolResults)}`);
    assert.ok(toolResults.some((content) => /effects, if any, are unknown/.test(content)), JSON.stringify(toolResults));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    resumed?.shutdown();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
  }
}

test("a write_file completed before process death remains unknown and is not automatically replayed", { timeout: 60_000 }, async () => {
  await recoverAfterFileMutationCrash({
    toolName: "write_file",
    toolArgs: { path: "written.txt", content: "written once\n" },
    expectedContent: "written once\n",
    prompt: "Write written.txt.",
  });
});

test("an edit_file completed before process death remains unknown and is not automatically replayed", { timeout: 60_000 }, async () => {
  await recoverAfterFileMutationCrash({
    toolName: "edit_file",
    toolArgs: { path: "written.txt", old_content: "before\n", new_content: "after\n" },
    initialFiles: { "written.txt": "before\n" },
    expectedContent: "after\n",
    prompt: "Replace before with after in written.txt.",
  });
});

test("a patch_file completed before process death remains unknown and is not automatically replayed", { timeout: 60_000 }, async () => {
  await recoverAfterFileMutationCrash({
    toolName: "patch_file",
    toolArgs: { path: "written.txt", patch: "@@ -1,1 +1,1 @@\n-before\n+after\n" },
    initialFiles: { "written.txt": "before\n" },
    expectedContent: "after\n",
    prompt: "Patch written.txt from before to after.",
  });
});

test("a delete_file completed before process death remains unknown and is not automatically replayed", { timeout: 60_000 }, async () => {
  await recoverAfterFileMutationCrash({
    toolName: "delete_file",
    toolArgs: { path: "written.txt" },
    initialFiles: { "written.txt": "delete once\n" },
    expectedAbsent: true,
    prompt: "Delete written.txt.",
  });
});

test("a manage_knowledge deletion completed before process death remains unknown and is not automatically replayed", { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-knowledge-crash-"));
  const home = path.join(root, "home");
  const repo = makeRepo({ "README.md": "base\n" });
  const taskIdFile = path.join(root, "task-id.txt");
  const endJournalReached = path.join(root, "end-journal-reached.txt");
  const knowledgeFile = path.join(repo, ".nexus", "knowledge.json");
  fs.mkdirSync(home, { recursive: true });
  new KnowledgeGraph(repo, { trusted: true }).set("p10-crash-marker", "saved once", "rule");

  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "manage_knowledge", args: { action: "delete", key: "p10-crash-marker" } }] }
    : { kind: "text", content: "The interrupted knowledge deletion is accounted for; stop." });
  const previousHome = process.env.HOME;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousTrust = process.env.NEXUS_TRUST_WORKSPACE;
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const childScript = `
    import fs from "node:fs";
    import { AutonomousAgent } from "./src/agent.ts";
    const agent = new AutonomousAgent({ endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 4, temperature: 0, workspace: process.env.TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true }, 1, undefined, { durable: true });
    agent.ui = new Proxy({}, { get: () => () => {} });
    const state = agent.getStateManager();
    state.recordOperationEnd = () => {
      fs.writeFileSync(process.env.TEST_END_JOURNAL_REACHED, "manage_knowledge delete already returned");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    fs.writeFileSync(process.env.TEST_TASK_ID_FILE, agent.getTaskId());
    await agent.runTurn("Delete the existing p10-crash-marker entry from the persistent project knowledge store.");
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
    cwd: cliRoot,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      NEXUS_TRUST_WORKSPACE: "1",
      TEST_GATEWAY: gateway.url,
      TEST_WORKSPACE: repo,
      TEST_TASK_ID_FILE: taskIdFile,
      TEST_END_JOURNAL_REACHED: endJournalReached,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  trackResource("child process", `knowledge crash fixture agent pid ${child.pid}`, () => child.exitCode === null && child.signalCode === null, () => child.kill("SIGKILL"));
  let childOutput = "";
  child.stdout?.on("data", (chunk) => { childOutput += String(chunk); });
  child.stderr?.on("data", (chunk) => { childOutput += String(chunk); });
  const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let resumed: AutonomousAgent | undefined;

  try {
    await waitFor("the durable task id", () => fs.existsSync(taskIdFile));
    await waitFor("the knowledge deletion and blocked operation-end journal", () => fs.existsSync(endJournalReached));
    assert.ok(fs.existsSync(knowledgeFile), `knowledge graph disappeared; child output: ${childOutput}`);
    const knowledgeBeforeCrash = fs.readFileSync(knowledgeFile);
    const graphBeforeCrash = JSON.parse(knowledgeBeforeCrash.toString("utf8"));
    assert.equal(graphBeforeCrash.entries.some((entry: any) => entry.key === "p10-crash-marker"), false, "the persistent entry was deleted before the crash");

    child.kill("SIGKILL");
    const killed = await childExit;
    assert.equal(killed.signal, "SIGKILL", `child ended unexpectedly: ${JSON.stringify(killed)} ${childOutput}`);

    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    process.env.NEXUS_TRUST_WORKSPACE = "1";
    resumed = new AutonomousAgent({ endpoint: gateway.url, model: "m", maxSteps: 4, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true } as any, 1, undefined, { durable: true });
    resumed.ui = new Proxy({}, { get: () => () => {} });
    const taskId = fs.readFileSync(taskIdFile, "utf8").trim();
    const recovery = await resumed.recoverFromTaskState(taskId);
    assert.equal(recovery.interrupted, true, "restart identifies the operation whose end record was not persisted");
    await resumed.runTurn("Continue.", undefined, { resume: true });

    assert.deepEqual(fs.readFileSync(knowledgeFile), knowledgeBeforeCrash, "resume must not rewrite the knowledge graph or replay the deletion");
    const toolResults = gateway.requests.flatMap((request: any) => request.messages ?? [])
      .filter((message: any) => message.role === "tool")
      .map((message: any) => String(message.content));
    assert.equal(toolResults.length, 1, `the interrupted knowledge deletion has one result and was not automatically dispatched again: ${JSON.stringify(toolResults)}`);
    assert.ok(toolResults.some((content) => /effects, if any, are unknown/.test(content)), JSON.stringify(toolResults));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    resumed?.shutdown();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
    if (previousTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = previousTrust;
  }
});

test("browser_screenshot write failures are surfaced and the capability is treated as a workspace mutation", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-screenshot-write-"));
  try {
    const driver = new BrowserDriver(workspace);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
    driver.attachCdpBackend({
      click: async (selector) => ({ found: true, message: `clicked ${selector}` }),
      type: async (selector) => ({ found: true, message: `typed into ${selector}` }),
      captureScreenshot: async () => ({ png }),
      getConsoleLogs: () => [],
    });
    const first = await driver.screenshot();
    assert.equal(first.success, true);
    assert.ok(fs.statSync(first.path).isFile());
    const failed = await driver.screenshot(".nexus");
    assert.equal(failed.success, false, "a directory cannot be reported as a saved screenshot");
    assert.equal(failed.outcomeState, "failed");
    assert.ok(failed.error);

    const capability = createDefaultRegistry().getByToolName("browser_screenshot");
    assert.equal(capability?.mutating, true);
    assert.equal(capability?.effect, "write_workspace");
    assert.equal(capability?.changesWorkspace, true);
    assert.equal(READ_ONLY_TOOLS.has("browser_screenshot"), false, "durable screenshot calls are serialized and journaled");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("a browser_screenshot completed before process death remains unknown and is not automatically replayed", { timeout: 60_000 }, async () => {
  await recoverAfterFileMutationCrash({
    toolName: "browser_screenshot",
    toolArgs: { output_path: "captured.png" },
    targetPath: "captured.png",
    expectedFileExists: true,
    expectedJournalTarget: "captured.png",
    prompt: "Capture a screenshot to captured.png.",
  });
});

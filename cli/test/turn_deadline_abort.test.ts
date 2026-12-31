import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { TurnResult } from "../src/core/turn.js";
import { ExecutionTracker } from "../src/core/execution_tracking.js";
import { AutonomousAgent } from "../src/agent.js";
import { DEFAULT_CONTINUATION, type HarnessConfig } from "../src/types.js";
import "./helpers/leak_guard.js";
import { makeRepo, startGateway } from "./helpers/fixtures.js";

test("the active turn deadline aborts pending inference and reports budget exhaustion", { timeout: 20_000 }, async () => {
  const gateway = await startGateway(() => ({ kind: "text", content: "too late", chunks: Array.from({ length: 200 }, () => ""), gapMs: 50 }));
  const workspace = makeRepo();
  const config: HarnessConfig = {
    endpoint: gateway.url,
    model: "m",
    maxSteps: 2,
    continuation: { ...DEFAULT_CONTINUATION, maxTurnMinutes: 1 / 60 },
    temperature: 0,
    workspace,
    shell: "bash",
    approvalMode: "auto",
    fullAccess: true,
  };
  const agent = new AutonomousAgent(config);
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  const started = Date.now();
  try {
    const result = await agent.runTurn("Wait for the slow provider.");
    assert.equal(result.execution, "LIMIT_REACHED");
    assert.equal(result.reason, "TIME_BUDGET_EXHAUSTED");
    assert.match(result.detail ?? "", /operator time limit/);
    assert.equal(result.interruption, null);
    assert.equal(gateway.requests.length, 1);
    assert.ok(Date.now() - started < 3_000, `the deadline must abort the in-flight request, not wait for its response: ${Date.now() - started}ms ${JSON.stringify(result)}`);
  } finally {
    agent.shutdown();
    await gateway.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("the active turn deadline cancels a running shell tool without a later side effect", { timeout: 20_000 }, async (t) => {
  const gateway = await startGateway(() => ({
    kind: "tools",
    calls: [{ name: "run_command", args: { command: "trap 'printf terminated > deadline-stopped.txt; exit 143' TERM; printf ready > deadline-ready.txt; sleep 5; printf late > deadline-side-effect.txt", timeout_secs: 30 } }],
  }));
  const workspace = makeRepo();
  const config: HarnessConfig = {
    endpoint: gateway.url,
    model: "m",
    maxSteps: 2,
    // Allow the command worker to finish its handshake and enter the shell.
    continuation: { ...DEFAULT_CONTINUATION, maxTurnMinutes: 2 / 60 },
    temperature: 0,
    workspace,
    shell: "bash",
    approvalMode: "auto",
    fullAccess: true,
  };
  const agent = new AutonomousAgent(config);
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  // Session hooks and extension discovery run before the active time budget.
  // beginTurn follows timer installation synchronously, before dispatch.
  const invoked = Date.now();
  let started = 0;
  const begin = ExecutionTracker.prototype.beginTurn;
  t.mock.method(ExecutionTracker.prototype, "beginTurn", function (this: ExecutionTracker) {
    assert.equal(started, 0, "the active deadline must not restart");
    started = Date.now();
    begin.call(this);
  });
  let requested = 0;
  const acknowledgements: boolean[] = [];
  const cancel = agent.requestCancel.bind(agent);
  t.mock.method(agent, "requestCancel", (reason?: string) => {
    requested = Date.now();
    const accepted = cancel(reason);
    acknowledgements.push(accepted);
    // Repeat after abort delivery, while the real command group is settling.
    queueMicrotask(() => acknowledgements.push(cancel("duplicate during cleanup")));
    return accepted;
  });
  try {
    const result = await agent.runTurn("Run the slow shell command.");
    const returned = Date.now();
    const ready = fs.statSync(`${workspace}/deadline-ready.txt`, { throwIfNoEntry: false });
    const timing = `setup=${started - invoked}ms shell=${ready ? ready.mtimeMs - started : "absent"}ms request=${requested - started}ms result=${returned - started}ms`;
    assert.ok(started && requested >= started, `missing active deadline cancellation: ${timing}`);
    assert.ok(ready, `shell never reported readiness: ${timing}`);
    assert.deepEqual(acknowledgements, [true, false], "deadline cancellation was not acknowledged exactly once");
    assert.equal(result.execution, "LIMIT_REACHED");
    assert.equal(result.reason, "TIME_BUDGET_EXHAUSTED");
    // The shell exits on TERM. The worker keeps its group identity through the
    // two-second escalation window so descendants cannot outlive cancellation.
    const stopped = `${workspace}/deadline-stopped.txt`;
    assert.ok(fs.existsSync(stopped), `shell did not acknowledge TERM: ${timing}`);
    assert.equal(fs.readFileSync(stopped, "utf8"), "terminated");
    const terminationMs = fs.statSync(stopped).mtimeMs - started;
    assert.ok(terminationMs >= 0 && terminationMs < 3_000, `late shell termination: ${terminationMs} ms, ${timing}`);
    assert.ok(returned - started < 5_000, `cleanup exceeded the cancellation grace and scheduling margin: ${timing}`);
    assert.equal(agent.requestCancel("duplicate after completion"), false);
    assert.equal(agent.getTurnLifecycle(), undefined);
    assert.equal(agent.getLastTurnResult(), result);
    const saved = agent.getStateManager().loadTaskState(agent.getTaskId());
    assert.equal(saved.lastTurn?.reason, "TIME_BUDGET_EXHAUSTED");
    // Observe past the shell's own sleep even if dispatch used part of the budget.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 5_500 - (Date.now() - ready.mtimeMs))));
    assert.equal(fs.existsSync(`${workspace}/deadline-side-effect.txt`), false, "the cancelled command must not write after the turn ended");
  } finally {
    agent.shutdown();
    await gateway.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("a normally completed turn clears its active deadline timer", { timeout: 20_000 }, async () => {
  const gateway = await startGateway(() => ({ kind: "text", content: "done" }));
  const workspace = makeRepo();
  const config: HarnessConfig = {
    endpoint: gateway.url,
    model: "m",
    maxSteps: 2,
    continuation: { ...DEFAULT_CONTINUATION, maxTurnMinutes: 1 },
    temperature: 0,
    workspace,
    shell: "bash",
    approvalMode: "auto",
    fullAccess: true,
  };
  const agent = new AutonomousAgent(config);
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  try {
    const result = await agent.runTurn("Finish normally.");
    assert.equal(result.execution, "COMPLETED");
    assert.equal(result.outcome, "NOT_REQUIRED");
    assert.equal(gateway.requests.length, 1);
  } finally {
    agent.shutdown();
    await gateway.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

async function terminalFixture(t: TestContext, command?: string) {
  const gateway = await startGateway((n) => command && n === 1
    ? { kind: "tools", calls: [{ name: "run_command", args: { command, timeout_secs: 30 } }] }
    : { kind: "text", content: "done" });
  const workspace = makeRepo();
  const agent = new AutonomousAgent({
    endpoint: gateway.url, model: "m", maxSteps: 2, temperature: 0, workspace, shell: "bash",
    approvalMode: "auto", fullAccess: true,
  });
  t.after(async () => {
    agent.shutdown();
    await gateway.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  return { agent, gateway, workspace };
}

test("a pre-cancelled turn admits no provider request and stays interrupted", { timeout: 20_000 }, async (t) => {
  const { agent, gateway } = await terminalFixture(t);
  const result = await agent.runTurn("Do not start.", undefined, { signal: AbortSignal.abort() });
  assert.equal(gateway.requests.length, 0, "a cancelled turn reached the provider");
  assert.equal(result.execution, "INTERRUPTED");
  assert.equal(agent.requestCancel("late duplicate"), false);
  assert.equal(agent.getLastTurnResult(), result);
  const saved = agent.getStateManager().loadTaskState(agent.getTaskId());
  assert.equal(saved.lastTurn?.execution, "INTERRUPTED");
});

test("terminal publication closes cancellation admission before notifying the UI", { timeout: 20_000 }, async (t) => {
  const { agent } = await terminalFixture(t);
  const acknowledgements: boolean[] = [];
  t.mock.method(agent.getUi(), "turnSummary", () => {
    acknowledgements.push(agent.requestCancel("after terminal publication"));
  });
  const result = await agent.runTurn("Finish normally.");
  assert.equal(result.execution, "COMPLETED");
  assert.deepEqual(acknowledgements, [false], "terminal result admitted a new cancellation");
  assert.equal(agent.requestCancel("after return"), false);
  assert.equal(agent.getTurnLifecycle(), undefined);
  assert.equal(agent.getLastTurnResult(), result);
  assert.equal(agent.getStateManager().loadTaskState(agent.getTaskId()).lastTurn?.execution, "COMPLETED");
});

test("a failed terminal notification cannot replace a durable interruption", { timeout: 20_000 }, async (t) => {
  const { agent } = await terminalFixture(t);
  const notifications: string[] = [];
  t.mock.method(agent.getUi(), "turnSummary", (result: TurnResult) => {
    notifications.push(result.execution);
    throw new Error("terminal output unavailable");
  });
  await assert.rejects(agent.runTurn("Do not start.", undefined, { signal: AbortSignal.abort() }), /terminal output unavailable/);
  assert.deepEqual(notifications, ["INTERRUPTED"], "notification failure republished the terminal result");
  assert.equal(agent.getLastTurnResult()?.execution, "INTERRUPTED");
  assert.equal(agent.getStateManager().loadTaskState(agent.getTaskId()).lastTurn?.execution, "INTERRUPTED");
  assert.equal(agent.getTurnLifecycle(), undefined);
});

test("operator cancellation reaches a ready shell and stays terminal", { timeout: 20_000 }, async (t) => {
  // Exercise cancellation independently of how much of an active deadline the
  // provider and worker handshake consume. The trap is installed before ready.
  const { agent, gateway, workspace } = await terminalFixture(t,
    "trap 'printf stopped > stopped; exit 143' TERM; printf ready > ready; sleep 3; printf late > late");
  const turn = agent.runTurn("Run the shell command.");
  const limit = performance.now() + 10_000;
  while (!fs.existsSync(`${workspace}/ready`) && performance.now() < limit) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const ready = fs.existsSync(`${workspace}/ready`) && !fs.existsSync(`${workspace}/late`);
  const accepted = agent.requestCancel("stop running command");
  const lifecycle = agent.getTurnLifecycle();
  const result = await turn;
  assert.ok(ready, "the running shell did not establish the cancellation precondition");
  assert.ok(accepted);
  assert.equal(lifecycle?.cancellationRequested, true);
  assert.equal(lifecycle?.currentTool, "run_command");
  assert.equal(fs.existsSync(`${workspace}/late`), false, "shell produced a late effect after the cancellation request");
  assert.equal(fs.readFileSync(`${workspace}/stopped`, "utf8"), "stopped");
  assert.equal(result.execution, "INTERRUPTED");
  assert.equal(result.interruption?.outstandingToolSettled, true);
  assert.equal(gateway.requests.length, 1);
  assert.equal(agent.getStateManager().loadTaskState(agent.getTaskId()).lastTurn?.execution, "INTERRUPTED");
});

test("notification errors preserve the published task and session", async (t) => {
  const { ApplicationCore } = await import("../src/core/app.js");
  const gateway = await startGateway(() => ({ kind: "text", content: "done" }));
  t.after(() => gateway.close());
  for (const aborted of [false, true]) {
    const workspace = makeRepo();
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const app = new ApplicationCore({ endpoint: gateway.url, model: "m", maxSteps: 2,
      temperature: 0, workspace, shell: "bash", approvalMode: "auto", sandbox: "auto" });
    const agent = app.getAgent();
    t.after(() => agent.shutdown());
    t.mock.method(agent.getUi(), "turnSummary", () => { throw new Error("terminal output unavailable"); });
    const output = await app.runTask("Finish now", { signal: aborted ? AbortSignal.abort() : undefined });
    const expected = aborted ? "INTERRUPTED" : "COMPLETED";
    assert.equal(agent.getLastTurnResult()?.execution, expected);
    assert.equal(output.turn?.execution, expected, "lost published task");
    assert.equal(app.getTaskState().lastTurn?.execution, expected);
    assert.equal(app.getSessionManager().loadSession(agent.getTaskId())?.lastTurn?.execution, expected);
    assert.equal(agent.getSettledTurns(), aborted ? 0 : 1, "lost published settlement");
  }
});

test("sidecar reports a notification failure separately from the terminal result", async (t) => {
  const { ApplicationCore } = await import("../src/core/app.js");
  const { SidecarServer } = await import("../src/sidecar.js");
  const gateway = await startGateway(() => ({ kind: "text", content: "done" }));
  t.after(() => gateway.close());
  const workspace = makeRepo();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const app = new ApplicationCore({ endpoint: gateway.url, model: "m", maxSteps: 2,
    temperature: 0, workspace, shell: "bash", approvalMode: "auto", sandbox: "auto" });
  t.after(() => app.shutdown());
  const events: { type: string; text?: string; turn?: { execution: string } }[] = [];
  const server = new SidecarServer({ app, mode: "auto", write: line => events.push(JSON.parse(line)),
    historyFile: workspace + "/history" });
  server.start();
  const fault = t.mock.method(app.getAgent().getUi(), "turnSummary", () => { throw Error("private notification error"); });
  await server.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "turn", text: "finish" }));
  await server.idle();
  assert.equal(fault.mock.callCount(), 1);
  assert.deepEqual(events.filter(e => e.type === "turn.result").map(e => e.turn?.execution), ["COMPLETED"]);
  assert.equal(app.getTaskState().lastTurn?.execution, "COMPLETED");
  assert.doesNotMatch(JSON.stringify(events), /private notification error/);
  assert.equal(events.filter(e => e.type === "notice" && e.text === "Turn notification failed.").length, 1,
    "lost notification failure notice");
});

for (const mode of ["worktree", "tdd"] as const) {
  test(`notification failure respects the ${mode} task boundary`, async t => {
    const { ApplicationCore } = await import("../src/core/app.js");
    const gateway = await startGateway(() => ({ kind: "text", content: "done" }));
    const workspace = makeRepo();
    const app = new ApplicationCore({ endpoint: gateway.url, model: "m", maxSteps: 2,
      temperature: 0, workspace, shell: "bash", approvalMode: "auto", sandbox: "auto", [mode]: true });
    const agent = app.getAgent();
    t.after(async () => {
      app.shutdown();
      await gateway.close();
      fs.rmSync(workspace, { recursive: true, force: true });
    });
    if (mode === "tdd") {
      // Isolate workflow admission from the verifier. Even a successful GREEN
      // result must not authorize success if the regression phase never ran.
      const { assertTurnResultInvariants } = await import("../src/core/turn.js");
      const build = (agent as any).buildTurnResult.bind(agent);
      t.mock.method(agent as any, "buildTurnResult", (...args: unknown[]) => assertTurnResultInvariants({
        ...build(...args), execution: "COMPLETED", outcome: "VERIFIED", reason: undefined,
        unverifiedChangesPending: false, verification: { command: "fixture", status: "PASSED", exitSuccess: true },
      }));
    }
    const verify = t.mock.method(agent.getSynthesizer(), "verifyRefactorPhase", async () => ({ success: true }));
    const summaries: string[] = [];
    t.mock.method(agent.getUi(), "turnSummary", (result: TurnResult) => {
      summaries.push(result.execution);
      if (summaries.length === (mode === "tdd" ? 2 : 1)) throw Error("notice failed");
    });
    const result = await app.runTask("Finish now", {});
    assert.equal(verify.mock.callCount(), 0);
    assert.match(result.error ?? "", /notice failed/);
    if (mode === "worktree") {
      assert.deepEqual(summaries, ["COMPLETED"]);
      assert.equal(result.turn?.execution, "COMPLETED");
      assert.equal(!!agent.getActiveWorktree(), false, "published worktree was retained");
    } else {
      assert.deepEqual(summaries, ["COMPLETED", "COMPLETED"]);
      assert.equal(result.turn?.execution, "FAILED", "unfinished TDD phase promoted");
      assert.equal(result.success, false);
      assert.notEqual(result.exitCode, 0);
      assert.equal(app.getTaskState().lastTurn?.execution, "FAILED");
    }
  });
}

test("notification failure discards a clean worktree at settlement", async t => {
  // The end-to-end worktree case above covers sandbox admission. Exercise the
  // finalizer independently in namespaces where root-owned tools appear unmapped.
  const { ApplicationCore } = await import("../src/core/app.js");
  const gateway = await startGateway(() => ({ kind: "text", content: "done" }));
  const workspace = makeRepo();
  const app = new ApplicationCore({ endpoint: gateway.url, model: "m", maxSteps: 2,
    temperature: 0, workspace, shell: "bash", approvalMode: "auto", sandbox: "auto" });
  const agent = app.getAgent();
  t.after(async () => {
    app.shutdown();
    await gateway.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  let checkout: string | undefined;
  t.mock.method(agent.getUi(), "turnSummary", () => {
    const wt = (agent as any).worktreeManager.createWorktree(agent.getTaskId());
    checkout = wt.worktreePath;
    assert.ok(checkout && fs.existsSync(checkout));
    agent.getConfig().worktree = true;
    (agent as any).activeWorktree = { ...wt, kind: "task" };
    (agent as any).originalWorkspace = workspace;
    throw Error("notice failed");
  });
  const result = await app.runTask("Finish now", {});
  assert.match(result.error ?? "", /notice failed/);
  assert.equal(result.turn?.execution, "COMPLETED");
  assert.ok(checkout);
  assert.equal(fs.existsSync(checkout), false, "published worktree was retained");
  assert.equal(!!agent.getActiveWorktree(), false);
});

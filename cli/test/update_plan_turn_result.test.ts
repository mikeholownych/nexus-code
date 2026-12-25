import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { unreacquiredRemovals } from "../src/core/agent_support.js";
import { ApplicationCore } from "../src/core/app.js";
import { AutonomousAgent } from "../src/agent.js";
import { SidecarServer } from "../src/sidecar.js";
import { DEFAULT_CONTINUATION, HarnessConfig } from "../src/types.js";
import { startGateway, makeRepo, makeHome, Reply } from "./helpers/fixtures.js";

test("a plan-only turn completes with no verification obligation", async () => {
  const replies: Reply[] = [
    { kind: "tools", calls: [{ name: "update_plan", args: { phases: [{ name: "phase one", status: "in_progress" }] } }] },
    { kind: "text", content: "Plan updated." },
  ];
  const gw = await startGateway((n) => replies[Math.min(n - 1, replies.length - 1)]);
  const repo = makeRepo();
  const home = makeHome();
  const previousHome = process.env.HOME;
  const previousContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  process.env.HOME = home;
  const app = new ApplicationCore({ endpoint: gw.url, model: "m", maxSteps: 4, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true, continuation: { ...DEFAULT_CONTINUATION } } as HarnessConfig);
  const events: any[] = [];
  const server = new SidecarServer({ app, mode: "auto", write: (line) => events.push(JSON.parse(line)), historyFile: path.join(home, "h") });
  server.start();
  try {
    await server.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "t1", text: "Update the plan only; do not change workspace files." }));
    await server.idle();
    const toolEnd = events.find((event) => event.type === "tool.end" && event.turn_id === "t1" && event.tool === "update_plan");
    assert.ok(toolEnd, "update_plan must complete on the submitted turn");
    assert.equal(toolEnd.success, true);
    const assistantText = events.filter((event) => event.type === "assistant.delta" && event.turn_id === "t1").map((event) => event.text).join("");
    assert.equal(assistantText, "Plan updated.");
    const result = events.find((event) => event.type === "turn.result" && event.turn_id === "t1");
    assert.ok(result, "turn.result must be emitted");
    assert.equal(result.turn.execution, "COMPLETED");
    assert.equal(result.turn.outcome, "NOT_REQUIRED");
    assert.equal(result.turn.unverifiedChangesPending, false);
  } finally {
    await server.handleLine(JSON.stringify({ v: 1, type: "cancel" }));
    await server.idle();
    app.shutdown();
    await gw.close();
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousContext === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = previousContext;
  }
});

test("an interrupted durable researcher plan update does not become carried workspace changes", async () => {
  const replies: Reply[] = [
    { kind: "tools", calls: [{ name: "update_plan", args: { phases: [{ name: "inspect", status: "in_progress" }] } }] },
    { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Research complete; workspace unchanged." } }] },
  ];
  const gw = await startGateway((n) => replies[Math.min(n - 1, replies.length - 1)]);
  const repo = makeRepo();
  const home = makeHome();
  const previousHome = process.env.HOME;
  const previousContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  process.env.HOME = home;
  const config = { endpoint: gw.url, model: "m", maxSteps: 4, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true, continuation: { ...DEFAULT_CONTINUATION } } as HarnessConfig;
  const options = { durable: true, role: "researcher" as const, unitId: "research-plan" };
  const first = new AutonomousAgent(config, 1, undefined, options);
  let resumed: AutonomousAgent | undefined;
  try {
    const firstTurn = await first.runTurn("Plan the read-only investigation, then stop after one step.", undefined, { step: true });
    assert.equal(firstTurn.unverifiedChangesPending, false);
    const saved = first.getStateManager().loadTaskState(first.getTaskId());
    assert.equal(saved.unverifiedChangesPending, false, "the durable checkpoint must not store workspace-verification debt");

    resumed = new AutonomousAgent(config, 1, undefined, options);
    await resumed.recoverFromTaskState(first.getTaskId());
    assert.equal(resumed.hasUnverifiedChanges(), false, "recovery must not restore workspace-verification debt from update_plan");

    const restored = (resumed as unknown as { messages: Parameters<typeof unreacquiredRemovals>[0] }).messages;
    assert.equal(unreacquiredRemovals(restored).size, 0, "the complete plan receipt was retained");
    assert.ok(restored.some(m => m.role === "tool" && m.name === "update_plan" &&
      (m as { observationComplete?: boolean }).observationComplete === true));
    const completed = await resumed.runTurn("Finish the read-only research task.", undefined, { resume: true, step: true });
    assert.equal(completed.outcome, "NOT_REQUIRED");
    assert.equal(completed.unverifiedChangesPending, false, "no workspace changes were carried");
    const workspaceFiles = fs.readdirSync(repo).filter((entry) => entry !== ".git");
    assert.deepEqual(workspaceFiles, ["base.txt"], "read-only researcher leaves the workspace unchanged");
  } finally {
    first.shutdown();
    resumed?.shutdown();
    await gw.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousContext === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = previousContext;
  }
});

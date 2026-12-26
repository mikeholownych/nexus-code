/**
 * Continuation past the per-segment step limit, bounded stopping, acceptance requirements, verifier attempts and
 * steering at the agent layer. Every scenario runs the real agent loop against a deterministic local gateway.
 *
 * Evidence session: nexus-session-session_20261011_162349_6lvu.json — the objective ended at step 30 (STEP LIMIT
 * REACHED), the operator had to type "continue", the original request survived only as a truncatable compaction note,
 * and task_completed re-ran the same failing `make test` twice on unchanged inputs.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { DEFAULT_CONTINUATION, HarnessConfig, MAX_CONTINUATION_MINUTES, MAX_CONTINUATION_STEPS, MAX_TOOL_INVOCATIONS } from "../src/types.js";
import { continuationBudget, toolInvocationLimit } from "../src/config.js";
import { startGateway, makeRepo, Reply } from "./helpers/fixtures.js";
import { createLedger, seedRequirements, applyRequirementUpdates, isNewObjective, failedCheckFrom, renderPinnedLedger, acceptDescoping, requirementDone, readObjective, invalidateVerified, queueSteering, amendObjective, trackingOf } from "../src/core/objective.js";
import { stableToolCallId, redactTaskStateForPersistence } from "../src/core/persistence_protection.js";
import { SessionManager } from "../src/session.js";
import { WorkspacePath } from "../src/core/workspace_path.js";

import { requirementRows as require_rows } from "../src/core/objective.js";
const quiet = (agent: AutonomousAgent) => {
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  return agent;
};
const cfg = (endpoint: string, workspace: string, o: Partial<HarnessConfig> = {}): HarnessConfig => ({
  endpoint,
  model: "m",
  maxSteps: 30,
  temperature: 0,
  workspace,
  shell: "bash",
  approvalMode: "auto",
  fullAccess: true,
  ...o,
});
const write = (name: string, content = `${name}\n`): Reply => ({ kind: "tools", calls: [{ name: "write_file", args: { path: name, content } }] });
const read = (name: string): Reply => ({ kind: "tools", calls: [{ name: "read_file", args: { path: name } }] });
const text = (content: string): Reply => ({ kind: "text", content });
/** Resolves once the agent's turn is running inference (extension start-up can delay it). */
async function inferring(agent: AutonomousAgent, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (agent.getTurnLifecycle()?.phase !== "inference") {
    if (Date.now() > deadline) throw new Error("the turn never reached inference");
    await new Promise((r) => setTimeout(r, 5));
  }
}
const userMessages = (body: any) => (body.messages as any[]).filter((m) => m.role === "user").map((m) => String(m.content));
const systemText = (body: any) => (body.messages as any[]).filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");

describe("a plain-text ending that leaves edits unchecked", () => {
  const pkg = JSON.stringify({ name: "demo", type: "module", main: "./add.js", scripts: { test: "env -u NODE_TEST_CONTEXT node --test" } });
  const source = "export const add = (a, b) => a - b;\n";
  const testFile = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "./add.js";\ntest("adds", () => assert.equal(add(2, 3), 5));\n';
  const rewrite = (content: string): Reply => ({ kind: "tools", calls: [{ name: "write_file", args: { path: "add.js", content, overwrite: true } }] });
  const fix = rewrite(source.replace("a - b", "a + b"));
  const complete: Reply = { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Fixed add." } }] };
  const NOTE = "[Nexus: this turn changed the workspace and no verifier has checked the result";

  async function run(replies: Reply[], files: Record<string, string>, o: Partial<HarnessConfig> = {}) {
    // An existing file must be read before it is changed, so every scenario starts with that read (not counted below).
    const script = [read("add.js"), ...replies];
    const gw = await startGateway((n) => script[Math.min(n, script.length) - 1]);
    const repo = makeRepo(files);
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION }, ...o })));
    try {
      const turn = await agent.runTurn("Fix add.");
      const notes = userMessages(gw.requests[gw.requests.length - 1]).filter((m) => m.startsWith(NOTE)).length;
      return { turn, notes, requests: gw.requests.length - 1 };
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }
  const files = { "package.json": pkg, "add.js": source, "add.test.js": testFile };

  for (const o of [{}, { authoritativeVerifierCommand: "npm test" }]) {
    test(`the model is asked once and its completion runs the ${"authoritativeVerifierCommand" in o ? "configured" : "discovered"} verifier`, { timeout: 60_000 }, async () => {
      const { turn, notes, requests } = await run([fix, text("Fixed add."), complete], files, o);
      assert.equal(notes, 1);
      assert.equal(requests, 3);
      assert.equal(turn.modelStop, "TASK_COMPLETED_TOOL");
      assert.equal(turn.verification?.status, "PASSED");
      assert.equal(turn.verification?.command, "npm test");
      assert.equal(turn.outcome, "REGRESSION_FREE");
    });
  }

  test("a model that answers with text again is not asked twice and nothing is claimed", { timeout: 60_000 }, async () => {
    const { turn, notes, requests } = await run([fix, text("Should I also fix sub?")], files);
    assert.equal(notes, 1);
    assert.equal(requests, 3);
    assert.equal(turn.modelStop, "FINAL_TEXT");
    assert.equal(turn.outcome, "UNVERIFIED");
    assert.equal(turn.reason, "VERIFICATION_NOT_RUN");
  });

  test("a wrong fix is refused by the verifier and the refusal's text ending is final", { timeout: 60_000 }, async () => {
    const { turn, notes, requests } = await run([rewrite(source.replace("a - b", "a * b")), text("Fixed add."), complete, text("The tests still fail.")], files);
    assert.equal(notes, 1);
    assert.equal(requests, 4);
    assert.equal(turn.outcome, "NOT_ESTABLISHED");
    assert.equal(turn.reason, "VERIFIER_FAILED");
  });

  for (const [name, replies, tree, o] of [
    ["the turn changed nothing", [read("add.test.js"), text("It subtracts.")], files, {}],
    ["no verifier exists", [fix, text("Fixed add.")], { "add.js": source }, {}],
    ["task_completed was already refused", [rewrite("export const add = () => 0;\n"), complete, text("The tests still fail.")], files, {}],
    ["the operator turned continuation notes off", [fix, text("Fixed add.")], files, { continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 } }],
    ["no step is left", [fix, text("Fixed add.")], files, { continuation: { ...DEFAULT_CONTINUATION, maxTotalSteps: 3 } }],
  ] as Array<[string, Reply[], Record<string, string>, Partial<HarnessConfig>]>) {
    test(`the model is not asked when ${name}`, { timeout: 60_000 }, async () => {
      const { notes, requests, turn } = await run(replies, tree, o);
      assert.equal(notes, 0);
      assert.equal(requests, replies.length);
      assert.equal(turn.modelStop, "FINAL_TEXT");
    });
  }
});

describe("continuation beyond the per-segment step limit", () => {
  test("automatic continuation has no default step or invocation time ceilings", () => {
    assert.equal(DEFAULT_CONTINUATION.maxTotalSteps, undefined);
    assert.equal(DEFAULT_CONTINUATION.maxTurnMinutes, undefined);
    assert.equal(DEFAULT_CONTINUATION.maxToolInvocations, undefined);
  });

  test("tool invocation ceilings are opt-in, accept operator overrides, and stay hard bounded", () => {
    const saved = process.env.NEXUS_MAX_TOOL_INVOCATIONS;
    delete process.env.NEXUS_MAX_TOOL_INVOCATIONS;
    try {
      assert.equal(toolInvocationLimit({}), undefined);
      assert.equal(toolInvocationLimit({ maxToolInvocations: "12" }), 12);
      assert.equal(continuationBudget({ maxToolInvocations: "8" })!.maxToolInvocations, 8);
      assert.throws(() => toolInvocationLimit({ maxToolInvocations: String(MAX_TOOL_INVOCATIONS + 1) }), /maximum is 10000/);
      assert.throws(() => toolInvocationLimit({ maxToolInvocations: "1.5" }), /positive integer/);
    } finally {
      if (saved !== undefined) process.env.NEXUS_MAX_TOOL_INVOCATIONS = saved;
    }
  });

  test("a burst of distinct writes stops at the objective tool budget and resume cannot raise it", { timeout: 60_000 }, async () => {
    let request = 0;
    const gw = await startGateway(() => {
      request++;
      if (request === 1) {
        return {
          kind: "tools",
          calls: Array.from({ length: 5 }, (_, i) => ({
            name: "write_file",
            args: { path: `budget-${i + 1}.txt`, content: `write ${i + 1}` },
          })),
        };
      }
      return write("budget-after-resume.txt");
    });
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, {
      continuation: undefined,
      maxToolInvocations: 2,
    })));
    try {
      const first = await agent.runTurn("Write several distinct files.");
      assert.equal(first.execution, "LIMIT_REACHED");
      assert.equal(first.reason, "TOOL_INVOCATION_BUDGET_EXHAUSTED");
      assert.match(first.detail ?? "", /2\/2 dispatcher admissions/);
      assert.deepEqual(fs.readdirSync(repo).filter((name) => name.startsWith("budget-")).sort(), ["budget-1.txt", "budget-2.txt"]);
      assert.equal(agent.getObjective()!.execution!.toolInvocations, 2);
      assert.equal(agent.getObjective()!.continuation.maxToolInvocations, 2);

      (agent as any).config.maxToolInvocations = 5;
      const resumed = await agent.runTurn("", undefined, { resume: true });
      assert.equal(resumed.execution, "LIMIT_REACHED");
      assert.equal(resumed.reason, "TOOL_INVOCATION_BUDGET_EXHAUSTED");
      assert.equal(gw.requests.length, 2, "resume may inspect state but cannot dispatch beyond the persisted ceiling");
      assert.deepEqual(fs.readdirSync(repo).filter((name) => name.startsWith("budget-")).sort(), ["budget-1.txt", "budget-2.txt"]);
      assert.equal(agent.getObjective()!.execution!.toolInvocations, 2);
      assert.equal(agent.getObjective()!.continuation.maxToolInvocations, 2, "a later flag cannot renew an exhausted objective");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("legacy objective continuation counts are not reset when the execution tracker is missing or stale", () => {
    const ledger = createLedger("Continue the existing task.");
    ledger.continuation.totalSteps = 17;
    delete ledger.execution;
    assert.equal(trackingOf(ledger).data.cumulativeSteps, 17);
    assert.equal(trackingOf(ledger).data.toolInvocationHistoryComplete, false);

    ledger.execution!.cumulativeSteps = 9;
    assert.equal(trackingOf(ledger).data.cumulativeSteps, 17);
  });

  test("direct agent construction rejects step or time limits above the hard ceilings", () => {
    const repo = makeRepo();
    try {
      assert.throws(
        () => new AutonomousAgent(cfg("http://127.0.0.1:9/v1", repo, { continuation: { ...DEFAULT_CONTINUATION, maxTotalSteps: MAX_CONTINUATION_STEPS + 1 } })),
        /expected an integer from 1 to 5000/,
      );
      assert.throws(
        () => new AutonomousAgent(cfg("http://127.0.0.1:9/v1", repo, { continuation: { ...DEFAULT_CONTINUATION, maxTurnMinutes: MAX_CONTINUATION_MINUTES + 1 } })),
        /expected a finite value from 1 second to 4320 minutes/,
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a progressing task runs past 30 steps without the operator typing continue", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) => (n <= 34 ? write(`f${n}.txt`) : text("All files written.")));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      const turn = await agent.runTurn("Write files f1.txt through f34.txt, one per step.");
      assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
      assert.equal(turn.steps.used, 35);
      assert.equal(turn.steps.limitReached, false);
      assert.equal(turn.continuation?.segments, 2, "step 31 begins the second segment");
      assert.equal(gw.requests.length, 35);
      assert.ok(fs.existsSync(path.join(repo, "f34.txt")));
      // No "continue" was typed or injected: the only user message is the operator's own.
      const last = gw.requests[34] as any;
      assert.deepEqual(userMessages(last).map((m) => m.split("\n")[0]), ["Write files f1.txt through f34.txt, one per step."]);
      assert.match(systemText(last), /Continuation: segment 2 of this turn/);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("without a continuation budget the same task still ends at the segment limit (legacy single-segment turn)", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) => (n <= 34 ? write(`f${n}.txt`) : text("done")));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    try {
      const turn = await agent.runTurn("Write files f1.txt through f34.txt, one per step.");
      assert.equal(turn.execution, "LIMIT_REACHED");
      assert.equal(turn.reason, "STEP_LIMIT_REACHED");
      assert.equal(gw.requests.length, 30);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a stuck task stops boundedly: recovery notes, then STAGNATION_DETECTED", { timeout: 60_000 }, async () => {
    const gw = await startGateway(() => read("base.txt"));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION, stagnationSteps: 50, maxRecoveries: 2 } })));
    try {
      const turn = await agent.runTurn("Inspect base.txt.");
      assert.equal(turn.execution, "LIMIT_REACHED");
      assert.equal(turn.reason, "STAGNATION_DETECTED");
      // v1.1.2: after the second note recovery is constrained; the repeats are refused before they run, and the turn
      // stops when the refusals are used up.
      assert.match(turn.detail ?? "", /recovery exhausted after 2 recovery notes: \d+ equivalent observation\(s\) refused on an unchanged workspace/);
      const refused = agent.getMessages().filter((m: any) => m.role === "tool" && String(m.content).startsWith("[Nexus refused: not executed]"));
      assert.ok(refused.length >= 2, `refused repeats: ${refused.length}`);
      assert.ok(gw.requests.length <= 10, `bounded: ${gw.requests.length} requests`);
      const notes = userMessages(gw.requests[gw.requests.length - 1]).filter((m) => m.startsWith("[Nexus recovery"));
      assert.equal(notes.length, 2, "two bounded recovery notes before stopping");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("no progress for the configured window ends the turn with STAGNATION_DETECTED", { timeout: 60_000 }, async () => {
    // Alternating reads of two unchanging files: never the same call three times in a row, never new information.
    const gw = await startGateway((n) => read(n % 2 ? "base.txt" : "other.txt"));
    const repo = makeRepo({ "other.txt": "other\n" });
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION, stagnationSteps: 4, maxRecoveries: 10 } })));
    try {
      const turn = await agent.runTurn("Inspect the two files.");
      assert.equal(turn.reason, "STAGNATION_DETECTED", JSON.stringify(turn));
      assert.match(turn.detail ?? "", /4 consecutive steps without progress/);
      assert.ok(gw.requests.length <= 8, `bounded: ${gw.requests.length}`);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the total step budget ends a long task with STEP_BUDGET_EXHAUSTED and its segment count", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) => write(`g${n}.txt`));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { maxSteps: 5, continuation: { ...DEFAULT_CONTINUATION, maxTotalSteps: 12 } })));
    try {
      const turn = await agent.runTurn("Keep writing files.");
      assert.equal(turn.execution, "LIMIT_REACHED");
      assert.equal(turn.reason, "STEP_BUDGET_EXHAUSTED");
      assert.equal(turn.steps.used, 12);
      assert.equal(turn.steps.max, 12);
      assert.equal(turn.continuation?.segments, 3);
      assert.equal(gw.requests.length, 12);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the total step budget is shared by durable resume instead of resetting per invocation", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) => write(`resume-${n}.txt`));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, {
      maxSteps: 30,
      continuation: { ...DEFAULT_CONTINUATION, maxTotalSteps: 2 },
    })));
    try {
      const first = await agent.runTurn("Keep writing distinct files.");
      assert.equal(first.reason, "STEP_BUDGET_EXHAUSTED");
      assert.equal(first.steps.used, 2);
      assert.equal(gw.requests.length, 2);

      const resumed = await agent.runTurn("", undefined, { resume: true });
      assert.equal(resumed.execution, "LIMIT_REACHED");
      assert.equal(resumed.reason, "STEP_BUDGET_EXHAUSTED");
      assert.equal(gw.requests.length, 2, "resume at an exhausted budget submits no new inference request");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("an unlimited helper crosses a one-step checkpoint and returns control to its parent", { timeout: 60_000 }, async () => {
    let child = 0;
    const gw = await startGateway((_n, body) => {
      if ((body.messages as any[]).some(message => String(message.content).includes("[Subagent Objective]"))) {
        return ++child === 1 ? write("helper.txt") : text("Helper finished.");
      }
      if (child) return text("Done.");
      return { kind: "tools", calls: [{ name: "spawn_subagent", args: { prompt: "write one file", profile: "implementer" } }] };
    });
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { worktree: true, maxSteps: 1, continuation: continuationBudget({}) })));
    try {
      const turn = await agent.runTurn("Delegate one file write.");
      assert.equal(child, 2, JSON.stringify(turn));
      assert.equal(turn.execution, "COMPLETED");
      assert.equal(turn.steps.max, undefined);
      assert.equal(turn.steps.limitReached, false);
    } finally {
      if (agent.getActiveWorktree()) agent.discardActiveWorktree();
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("an explicit invocation time limit interrupts a pending response", { timeout: 30_000 }, async () => {
    const gw = await startGateway(() => ({ kind: "text", content: "Too late", delayMs: 4000 }));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: continuationBudget({ timeLimit: "0.025" }) })));
    try {
      const turn = await agent.runTurn("Wait for the response.");
      assert.equal(turn.reason, "TIME_BUDGET_EXHAUSTED", JSON.stringify(turn));
      assert.match(turn.detail ?? "", /operator time limit/);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a delegated helper consumes only the parent's remaining durable steps", { timeout: 60_000 }, async () => {
    let writes = 0;
    const gw = await startGateway((_n, body) => {
      const subagent = (body.messages as any[]).some((message) => typeof message.content === "string" && message.content.includes("[Subagent Objective]"));
      if (!subagent) return { kind: "tools", calls: [{ name: "spawn_subagent", args: { prompt: "write until stopped", profile: "implementer" } }] };
      return write(`shared-${++writes}.txt`);
    });
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, {
      worktree: true,
      continuation: { ...DEFAULT_CONTINUATION, maxTotalSteps: 3 },
    })));
    try {
      const turn = await agent.runTurn("Delegate an open-ended sequence of writes.");
      assert.equal(turn.execution, "LIMIT_REACHED");
      assert.equal(turn.reason, "STEP_BUDGET_EXHAUSTED");
      assert.equal(turn.steps.used, 3);
      assert.equal(agent.getObjective()!.execution!.cumulativeSteps, 3);
      assert.equal(gw.requests.length, 3, "one parent request and exactly two delegated requests consumed the budget");
      assert.equal(writes, 2);
      const workspace = agent.getActiveWorktree()?.worktreePath ?? repo;
      assert.ok(fs.existsSync(path.join(workspace, "shared-1.txt")));
      assert.ok(fs.existsSync(path.join(workspace, "shared-2.txt")));
    } finally {
      if (agent.getActiveWorktree()) agent.discardActiveWorktree();
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a delegated inference is not sent when saving its shared budget fails", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) => n === 1
      ? { kind: "tools", calls: [{ name: "spawn_subagent", args: { prompt: "write a child file" } }] }
      : text("parent must not get another request"));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, {
      continuation: { ...DEFAULT_CONTINUATION, maxTotalSteps: 2 },
    })));
    const stateManager = (agent as any).stateManager;
    const recordProgress = stateManager.recordProgress.bind(stateManager);
    let injected = false;
    stateManager.recordProgress = (taskId: string, progress: any) => {
      if (!injected && progress.objective?.execution?.cumulativeSteps === 2) {
        injected = true;
        throw new Error("simulated objective budget disk failure");
      }
      return recordProgress(taskId, progress);
    };
    try {
      const turn = await agent.runTurn("Delegate one write.");
      assert.equal(injected, true, "the child step budget checkpoint was attempted");
      assert.equal(turn.execution, "FAILED");
      assert.equal(turn.reason, "PERSISTENCE_FAILED");
      assert.equal(gw.requests.length, 1, "only the parent request ran; no child inference or parent retry was submitted");
      assert.ok(turn.persistence?.failures.some((failure: string) => /simulated objective budget disk failure/.test(failure)));
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a failed durable budget checkpoint prevents the next inference request", { timeout: 60_000 }, async () => {
    const gw = await startGateway(() => write("must-not-run.txt"));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, {
      continuation: { ...DEFAULT_CONTINUATION, maxTotalSteps: 2 },
    })));
    const stateManager = (agent as any).stateManager;
    stateManager.recordProgress = () => { throw new Error("simulated durable store failure"); };
    try {
      const turn = await agent.runTurn("Write the requested file.");
      assert.equal(turn.execution, "FAILED");
      assert.equal(turn.reason, "PERSISTENCE_FAILED");
      assert.equal(gw.requests.length, 0, "no inference is submitted after the budget checkpoint fails");
      assert.ok(turn.persistence?.failures.some((failure: string) => /simulated durable store failure/.test(failure)));
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a model response exceeding the tool fan-out ceiling executes none of its calls", { timeout: 60_000 }, async () => {
    const batch = Array.from({ length: 17 }, (_, i) => ({
      name: "write_file",
      args: { path: `fanout-${i}.txt`, content: `write ${i}` },
    }));
    const gw = await startGateway((n) => n === 1 ? { kind: "tools", calls: batch } : text("The oversized batch was rejected."));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo)));
    try {
      const turn = await agent.runTurn("Write a small set of files.");
      assert.equal(turn.execution, "COMPLETED");
      assert.equal(gw.requests.length, 2);
      for (let i = 0; i < batch.length; i++) assert.equal(fs.existsSync(path.join(repo, `fanout-${i}.txt`)), false);
      assert.ok(agent.getMessages().some((message) => String(message.content ?? "").includes("none were executed")));
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("an in-process conversation reset preserves trusted verifier state, while changing workspace invalidates it", () => {
    const repo = makeRepo();
    const otherWorkspace = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg("http://127.0.0.1:9/v1", repo)));
    const baseline = { command: "npm test", failed: true, tests: new Map([['test/a.test.js', "test('a')"]]), verifier: { files: new Map() }, trustedDeliverables: ["src/a.js"], at: new Date().toISOString() };
    try {
      (agent as any).hasPendingModifications = true;
      (agent as any).changeBaseline = baseline;
      (agent as any).verificationBaselineInvalidated = false;
      agent.resetConversation();
      assert.equal((agent as any).changeBaseline, baseline, "same-process conversation reset retains the pre-change snapshot");
      assert.equal((agent as any).verificationBaselineInvalidated, false);
      assert.equal(agent.hasUnverifiedChanges(), true);

      agent.setWorkspace(otherWorkspace);
      assert.notEqual((agent as any).changeBaseline, baseline, "switching workspace cannot reuse the prior baseline");
      assert.equal((agent as any).verificationBaselineInvalidated, true);
      assert.equal(agent.hasUnverifiedChanges(), true, "the pending obligation remains fail-closed");
    } finally {
      agent.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(otherWorkspace, { recursive: true, force: true });
    }
  });

  test("replacing a workspace at the same lexical path invalidates its verifier baseline", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-workspace-replacement-"));
    const repo = path.join(parent, "repo");
    const movedRepo = path.join(parent, "repo-original");
    fs.mkdirSync(repo);
    const agent = quiet(new AutonomousAgent(cfg("http://127.0.0.1:9/v1", repo)));
    const baseline = { command: "npm test", failed: true, tests: new Map([["test/a.test.js", "test('a')"]]), verifier: { files: new Map() }, trustedDeliverables: ["src/a.js"], at: new Date().toISOString() };
    try {
      (agent as any).hasPendingModifications = true;
      (agent as any).changeBaseline = baseline;
      (agent as any).verificationBaselineInvalidated = false;

      fs.renameSync(repo, movedRepo);
      fs.mkdirSync(repo);
      agent.setWorkspace(repo);

      assert.notEqual((agent as any).changeBaseline, baseline, "a different directory at the same configured path cannot reuse the old baseline");
      assert.equal((agent as any).verificationBaselineInvalidated, true);
      assert.equal(agent.hasUnverifiedChanges(), true, "the pending obligation remains fail-closed");
      assert.doesNotThrow(() => (agent as any).primaryWorkspacePathIdentity.assertCurrent(), "explicit reselection rebinds persistence to the replacement directory");
    } finally {
      agent.shutdown();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test("an ordinary run rejects a trusted baseline after same-path workspace replacement", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-run-workspace-replacement-"));
    const repo = path.join(parent, "repo");
    const movedRepo = path.join(parent, "repo-original");
    fs.mkdirSync(repo);
    const gw = await startGateway(() => ({ kind: "tools", calls: [{ name: "task_completed", args: { summary: "done" } }] }));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo), 0, { durable: false }));
    const baseline = { command: "npm test", failed: true, tests: new Map([["test/a.test.js", "test('a')"]]), verifier: { files: new Map() }, trustedDeliverables: ["src/a.js"], at: new Date().toISOString() };
    try {
      (agent as any).hasPendingModifications = true;
      (agent as any).changeBaseline = baseline;
      (agent as any).verificationBaselineInvalidated = false;
      fs.renameSync(repo, movedRepo);
      fs.mkdirSync(repo);

      const result = await agent.run("continue pending work");

      assert.notEqual((agent as any).changeBaseline, baseline, "run reset must not carry the prior directory's snapshot");
      assert.equal((agent as any).verificationBaselineInvalidated, true);
      assert.equal(agent.hasUnverifiedChanges(), true);
      assert.notEqual(result.outcome, "VERIFIED", "replacement workspace cannot inherit a trusted verifier result");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test("cancellation still stops a continued turn between steps", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) => ({ ...write(`c${n}.txt`), delayMs: 40 }));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { maxSteps: 3, continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      const pending = agent.runTurn("Keep writing files.");
      // Cancel once the turn is in its second segment (maxSteps 3), whatever the machine's speed.
      while (gw.requests.length <= 4) await new Promise((r) => setTimeout(r, 10));
      agent.requestCancel("test");
      const turn = await pending;
      assert.equal(turn.execution, "INTERRUPTED");
      assert.ok(gw.requests.length > 3, "it had continued past the first segment before the cancel");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

const OBJECTIVE = `Add input validation to the importer.

Requirements:
1. Reject rows with an empty name.
2. Reject negative quantities.
3. Report the line number of every rejected row.`;

describe("acceptance requirements stay authoritative over the plan", () => {
  test("seeding, explicit scope changes and evidence rules", () => {
    assert.deepEqual(seedRequirements(OBJECTIVE).map((r) => r.id), ["R1", "R2", "R3"]);
    assert.equal(seedRequirements("fix the typo in README").length, 1);
    const nested = "Do this:\n1. First\n   1. sub-step\n   2. sub-step\n2. Second";
    assert.deepEqual(seedRequirements(nested).map((r) => r.text), ["First", "Second"]);
    const ledger = createLedger(OBJECTIVE);
    let r = applyRequirementUpdates(ledger, [{ id: "R1", status: "implemented" }]);
    assert.equal(r.ok, false, "implemented needs evidence");
    r = applyRequirementUpdates(ledger, [{ id: "R2", status: "descoped" }]);
    assert.equal(r.ok, false, "descoping needs a reason");
    r = applyRequirementUpdates(ledger, [{ id: "R2", status: "descoped", note: "operator said negatives are allowed" }, { id: "R1", status: "implemented", evidence: ["src/importer.ts"] }]);
    assert.equal(r.ok, true, r.errors.join(";"));
    assert.equal(ledger.scopeChanges.length, 1);
    assert.equal(ledger.scopeChanges[0].reason, "operator said negatives are allowed");
    r = applyRequirementUpdates(ledger, [{ id: "R3", text: "Something smaller" }]);
    assert.equal(r.ok, false, "operator requirement text cannot be reworded");
    assert.equal(isNewObjective(ledger, "continue"), false, "a short follow-up amends an unresolved objective");
    assert.equal(isNewObjective(ledger, "1. a\n2. b"), false, "an unfinished structured objective is never replaced implicitly");
    assert.equal(isNewObjective(ledger, "x".repeat(5000)), false, "not by a long follow-up either");
    assert.equal(isNewObjective(createLedger("fix the typo"), "now the other typo"), true, "single requests do not chain");
    const closed = createLedger(OBJECTIVE);
    closed.outcome = { status: "completed", reason: "VERIFIED", remaining: [], at: "" };
    assert.equal(isNewObjective(closed, "thanks, now tidy up"), true, "a completed objective is replaced");
    assert.equal(failedCheckFrom("ok 1\nnot ok 2 - rejects empty\n# fail 1"), "not ok 2 - rejects empty");
  });

  test("a completed plan cannot end the task while requirements are open; nudges are bounded", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) =>
      n === 1
        ? { kind: "tools", calls: [{ name: "update_plan", args: { phases: [{ name: "Validate input", status: "completed" }] } }] }
        : n === 2
          ? { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Validation added." } }] }
          : text("All done."),
    );
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      const turn = await agent.runTurn(OBJECTIVE);
      assert.equal(turn.execution, "COMPLETED");
      assert.equal(turn.outcome, "NOT_ESTABLISHED");
      assert.equal(turn.reason, "REQUIREMENTS_INCOMPLETE");
      assert.equal(turn.objective?.status, "incomplete");
      assert.equal(turn.objective?.remaining.length, 3);
      const pinned = systemText(gw.requests[0]);
      assert.match(pinned, /R1 \[open\] Reject rows with an empty name\./);
      assert.match(pinned, /the plan never replaces these/);
      // task_completed was refused with the open requirements listed.
      const third = gw.requests[2] as any;
      const refusal = third.messages.find((m: any) => m.role === "tool" && m.name === "task_completed");
      assert.match(refusal.content, /Not complete: the operator's acceptance requirements are not all done/);
      // Two bounded continuation nudges, then the honest stop.
      const nudges = userMessages(gw.requests[gw.requests.length - 1]).filter((m) => m.startsWith("[Nexus continuation"));
      assert.equal(nudges.length, DEFAULT_CONTINUATION.maxCompletionNudges);
      assert.equal(gw.requests.length, 5);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("requirements recorded with evidence let the task complete; blocked ones are reported, not hidden", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) =>
      n === 1
        ? {
            kind: "tools",
            calls: [{
              name: "update_requirements",
              args: {
                requirements: [
                  { id: "R1", status: "implemented", evidence: ["importer.ts: empty-name check"] },
                  { id: "R2", status: "implemented", evidence: ["importer.ts: quantity check"] },
                  { id: "R3", status: "blocked", note: "line numbers are not available from the parser" },
                ],
                next_action: "Ask the operator whether a parser change is in scope.",
              },
            }],
          }
        : n === 2
          ? { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Done except R3." } }] }
          : text("R3 is blocked: the parser does not expose line numbers."),
    );
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      const turn = await agent.runTurn(OBJECTIVE);
      assert.equal(turn.reason, "REQUIREMENTS_INCOMPLETE");
      assert.equal(turn.objective?.status, "blocked", JSON.stringify({ objective: turn.objective, ledger: agent.getObjective()?.requirements }));
      assert.deepEqual(turn.objective?.remaining, ["R3 [blocked] Report the line number of every rejected row. (line numbers are not available from the parser)"]);
      assert.equal(turn.objective?.nextAction, "Ask the operator whether a parser change is in scope.");
      const ledger = agent.getObjective()!;
      assert.equal(ledger.outcome?.status, "blocked");
      assert.equal(ledger.scopeChanges[0].to, "blocked");
      assert.equal(gw.requests.length, 3, "a blocked requirement is not nudged");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the objective stays pinned verbatim after compaction drops the original message", { timeout: 60_000 }, async () => {
    const big = "x".repeat(9000);
    const gw = await startGateway((n) => (n <= 8 ? { ...write(`big${n}.txt`, `${big}${n}\n`), delayMs: n === 1 ? 300 : 0 } : text("stopping here")));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { contextLimit: 40_000, continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 } })));
    const logs = console.log;
    console.log = () => {};
    try {
      const pending = agent.runTurn(OBJECTIVE);
      // Steering becomes the latest user message, so compaction keeps it and summarises the original request.
      await inferring(agent);
      assert.equal(agent.queueSteering("s1", "Also keep the old CSV format working.").status, "queued");
      await pending;
      const later = gw.requests.slice(3) as any[];
      const verbatim = later.find((body) => systemText(body).includes("Operator objective (verbatim"));
      assert.ok(verbatim, "a later request pinned the objective verbatim");
      assert.ok(systemText(verbatim).includes(OBJECTIVE), "the full objective text, not a truncated note");
      assert.ok(!systemText(verbatim).includes(`Earlier task requests: ${OBJECTIVE.split("\n")[0]}`), "not repeated as a compaction note");
      assert.match(systemText(verbatim), /s1 \[applied at step \d+\] Also keep the old CSV format working\./);
      assert.ok(agent.getHistoryCompleteness().compactions > 0);
      assert.equal(agent.getHistoryCompleteness().complete, false);
      const archived = (agent as any).stateManager.readArchive(agent.getTaskId(), new Set(agent.getHistoryCompleteness().committedCompactions));
      assert.ok(archived.messages.length > 0, "replaced originals are archived durably beside the task state");
      assert.deepEqual(archived.missingCompactions, [], "every committed compaction has its originals");
    } finally {
      console.log = logs;
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("steering survives a crash mid-turn", () => {
  test("steering applied mid-turn is saved with the conversation, so a crash before the next checkpoint cannot lose it", { timeout: 60_000 }, async () => {
    const listDir: Reply = { kind: "tools", calls: [{ name: "list_dir", args: { path: "." } }] };
    let agent: AutonomousAgent;
    let atNextRequest: any;
    const gw = await startGateway((n) => {
      // What a crash at this point would leave: the durable state as of the request after steering was applied.
      if (n === 2) atNextRequest = JSON.parse(JSON.stringify((agent as any).stateManager.loadTaskState((agent as any).currentTaskId)));
      return n === 1 ? { ...listDir, delayMs: 300 } : n === 2 ? listDir : text("stopping here");
    });
    const repo = makeRepo();
    agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 } })));
    try {
      const pending = agent.runTurn(OBJECTIVE);
      await inferring(agent);
      assert.equal(agent.queueSteering("s1", "STEER-CRASH: keep the old CSV format working.").status, "queued");
      await pending;
      assert.ok(atNextRequest, "the durable state was read at the request after steering");
      assert.ok(atNextRequest.messages.some((m: any) => String(m.content).includes("STEER-CRASH")), "the steering message is in the saved conversation");
      const record = atNextRequest.objective?.steering?.find((s: any) => s.id === "s1");
      assert.equal(record?.status, "applied", `the saved ledger records the steering as applied: ${JSON.stringify(atNextRequest.objective?.steering)}`);
      // After a resume, once compaction removes the message, the pinned ledger still carries it.
      assert.match(renderPinnedLedger(atNextRequest.objective, true), /s1 \[applied at step \d+\] STEER-CRASH: keep the old CSV format working\./);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("the objective survives detailed follow-ups and stays complete in context", () => {
  test("long and numbered follow-ups after an incomplete turn amend the objective; nothing asked earlier is lost", { timeout: 60_000 }, async () => {
    const gw = await startGateway(() => text("stopping"));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 } })));
    try {
      await agent.runTurn(OBJECTIVE);
      const correction = `Correction to the importer task — please also handle these:\n1. Trim whitespace in names before the empty check.\n2. Log rejected rows to rejects.csv.\n${"Context paragraph explaining the CSV format in detail. ".repeat(20)}`;
      assert.ok(correction.length > 400);
      assert.equal(agent.objectiveDecision(correction).kind, "amend");
      await agent.runTurn(correction);
      const ledger = agent.getObjective()!;
      assert.equal(ledger.objective, OBJECTIVE, "the original objective is kept");
      assert.deepEqual(ledger.requirements.map((r) => r.id), ["R1", "R2", "R3", "R4", "R5"]);
      assert.equal(ledger.requirements[3].text, "Trim whitespace in names before the empty check.");
      assert.ok(ledger.requirements.slice(0, 3).every((r) => r.status === "open"), "earlier requirements are untouched");
      assert.equal(ledger.amendments.length, 1);
      const pinned = systemText(gw.requests.at(-1));
      assert.match(pinned, /R2 \[open\] Reject negative quantities\./);
      assert.match(pinned, /R5 \[open\] Log rejected rows to rejects\.csv\./);
      // Replacement is explicit.
      agent.clearObjective();
      await agent.runTurn("Unrelated: rename the CLI flag.");
      assert.equal(agent.getObjective()!.objective, "Unrelated: rename the CLI flag.");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("operator steering and follow-ups are pinned verbatim — the oldest, the longest and multi-line ones included", () => {
    const ledger = createLedger("Build the importer.");
    const multiline = "STEER-CODE: name the helper like this:\n\n    def parse_row(line):\n        return line.split(\"\\t\")\n\nand nothing else.";
    const long = `STEER-LONG: use the vendor's date format everywhere. ${"Keep timestamps in UTC; ".repeat(60)}STEER-LONG-END`;
    queueSteering(ledger, "s-first", "STEER-FIRST: never touch the legacy/ folder.", "2026-10-13T00:00:00.000Z");
    for (let i = 2; i <= 13; i++) queueSteering(ledger, `s${i}`, `Steering ${i}.`, `2026-10-13T00:00:${String(i).padStart(2, "0")}.000Z`);
    queueSteering(ledger, "s-code", multiline, "2026-10-13T00:01:00.000Z");
    queueSteering(ledger, "s-long", long, "2026-10-13T00:02:00.000Z");
    amendObjective(ledger, "AMEND-FIRST: also support TSV.", "2026-10-12T23:00:00.000Z");
    for (let i = 2; i <= 10; i++) amendObjective(ledger, `Follow-up ${i}.`, `2026-10-12T23:00:${String(i).padStart(2, "0")}.000Z`);
    const amendLong = `AMEND-LONG: also log skipped rows. ${"Each with its row number; ".repeat(40)}AMEND-LONG-END`;
    amendObjective(ledger, amendLong, "2026-10-12T23:30:00.000Z");
    const pinned = renderPinnedLedger(ledger, false);
    for (const text of ["STEER-FIRST: never touch the legacy/ folder.", multiline, long, "AMEND-FIRST: also support TSV.", amendLong]) {
      assert.ok(pinned.includes(text), `pinned verbatim: ${text.slice(0, 40)}`);
    }
    assert.ok(!/not shown for space/i.test(pinned), "everything fits; nothing is deferred");
  });

  test("operator steering beyond the pinned budget is named, the newest kept in full, and read_objective returns it verbatim", () => {
    const ledger = createLedger("Build the importer.");
    const big = (tag: string) => `${tag}-START ${"x".repeat(5000)} ${tag}-END`;
    amendObjective(ledger, big("AMD"), "2026-10-13T00:00:00.000Z");
    queueSteering(ledger, "s-old", big("OLD"), "2026-10-13T00:01:00.000Z");
    queueSteering(ledger, "s-mid", big("MID"), "2026-10-13T00:02:00.000Z");
    queueSteering(ledger, "s-new", big("NEW"), "2026-10-13T00:03:00.000Z");
    const pinned = renderPinnedLedger(ledger, false);
    assert.ok(pinned.includes(big("NEW")) && pinned.includes(big("MID")), "the newest operator messages are pinned in full");
    assert.ok(!pinned.includes("OLD-END") && !pinned.includes("AMD-END"), "older ones are not cut to fit");
    assert.match(pinned, /s-old .*not shown for space.*read_objective/i);
    assert.match(pinned, /A1 .*not shown for space.*read_objective/i);
    assert.equal(readObjective(ledger, { steering: "s-old" }).text.split("\n").slice(1).join("\n"), big("OLD"));
    assert.equal(readObjective(ledger, { amendment: "A1" }).text.split("\n").slice(1).join("\n"), big("AMD"));
    const unknown = readObjective(ledger, { steering: "nope" });
    assert.equal(unknown.ok, false);
    assert.match(unknown.text, /s-old, s-mid, s-new/);
    assert.equal(readObjective(ledger, { amendment: "A9" }).ok, false);
  });

  test("a long objective keeps every unresolved requirement's full wording in context, and read_objective returns the rest verbatim", { timeout: 60_000 }, async () => {
    const filler = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `   ${tag} detail line ${i}: keep the current behaviour for case ${i}.`).join("\n");
    const longObjective = [
      "Rework the import pipeline.",
      "",
      "1. Stream large files instead of loading them whole.",
      filler("R1", 450),
      "2. Validate every row before writing it.",
      filler("R2", 300),
      "   ACCEPTANCE-R2-FINAL: a row with a negative quantity must be rejected with code E_NEG and logged.",
      "3. Keep the public API unchanged.",
    ].join("\n");
    const ledger = createLedger(longObjective);
    assert.ok(ledger.requirements[1].detail!.endsWith("logged."), "a requirement keeps its complete body, nested lines included");
    const budget = 40_000;
    assert.ok(longObjective.length > budget, `objective ${longObjective.length} chars exceeds the ${budget}-char budget`);
    // All three unresolved: R1's body fills the budget, so R2 is named for retrieval rather than truncated silently.
    let pinned = renderPinnedLedger(ledger, true, budget);
    assert.match(pinned, /Not shown here for space \(unresolved; fetch with read_objective before working on them\): R2/);
    assert.ok(!pinned.includes("ACCEPTANCE-R2-FINAL") || pinned.includes("Full text of R2"));
    assert.match(readObjective(ledger, { requirement: "R2" }).text, /ACCEPTANCE-R2-FINAL: a row with a negative quantity must be rejected with code E_NEG and logged\./);
    const tail = readObjective(ledger, { offset: longObjective.length - 200, length: 200 }).text;
    assert.ok(tail.endsWith("3. Keep the public API unchanged."));
    // Once R1 is done, R2's complete wording is carried in context — the acceptance detail at its very end included.
    applyRequirementUpdates(ledger, [{ id: "R1", status: "implemented", evidence: ["stream.ts"] }]);
    pinned = renderPinnedLedger(ledger, true, budget);
    assert.ok(pinned.includes("ACCEPTANCE-R2-FINAL: a row with a negative quantity must be rejected with code E_NEG and logged."));
    assert.ok(!pinned.includes("R1 detail line 449"), "a resolved requirement's body is not repeated");

    // Through the agent: the original message is not in the conversation (compacted away), so the ledger carries it.
    const gw = await startGateway((n) => (n === 1 ? { kind: "tools", calls: [{ name: "read_objective", args: { requirement: "R2" } }] } : text("stopping")));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { contextLimit: 40_000, continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 } })));
    try {
      agent.restoreSession([{ role: "system", content: "system prompt" }], false, createLedger(longObjective));
      await agent.runTurn("continue");
      assert.match(systemText(gw.requests[0]), /Not shown here for space .*: R2/);
      const tool = (gw.requests[1] as any).messages.find((m: any) => m.role === "tool" && m.name === "read_objective");
      assert.match(tool.content, /ACCEPTANCE-R2-FINAL/);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("verified means a recorded passing verifier run on the current workspace", () => {
  test("verified without a current pass is refused; after a passing run_tests it binds that run; a later change demotes it", { timeout: 60_000 }, async () => {
    const repo = makeRepo({
      "importer.mjs": 'export function imported() { return false; }\n',
      "test/importer.test.mjs": [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { imported } from "../importer.mjs";',
        'test("importer works", () => assert.equal(imported(), true));',
        "",
      ].join("\n"),
      Makefile: ".PHONY: test\ntest:\n\t@env -u NODE_TEST_CONTEXT node --test test/importer.test.mjs\n",
    });
    const script = (n: number): Reply =>
      n === 1
        ? { kind: "tools", calls: [{ name: "update_requirements", args: { requirements: [{ id: "R1", status: "verified", evidence: ["I checked it"] }] } }] }
        : n === 2
          ? { kind: "tools", calls: [{ name: "read_file", args: { path: "importer.mjs" } }, { name: "write_file", args: { path: "importer.mjs", content: "export function imported() { return true; }\n", overwrite: true } }] }
          : n === 3
            ? { kind: "tools", calls: [{ name: "run_tests", args: {} }] }
            : n === 4
              ? { kind: "tools", calls: [{ name: "update_requirements", args: { requirements: [{ id: "R1", status: "verified", evidence: ["importer.mjs"] }] } }] }
            : n === 5
              ? write("later-change.txt")
              : text("stopping");
    const gw = await startGateway(script);
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, {
      authoritativeVerifierCommand: "make test",
      trustedDeliverableFiles: ["importer.mjs"],
      continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 },
    })));
    try {
      await agent.runTurn(OBJECTIVE);
      const refusal = (gw.requests[1] as any).messages.filter((m: any) => m.role === "tool" && m.name === "update_requirements").at(-1);
      assert.match(refusal.content, /verified needs a passing verifier run on the current workspace/);
      const ledger = agent.getObjective()!;
      const pass = ledger.verification.find((a) => a.status === "PASSED");
      assert.ok(pass, "run_tests recorded a verifier attempt");
      const r1 = ledger.requirements[0];
      assert.equal(r1.status, "implemented", "the later write demoted it");
      assert.match(r1.note ?? "", /verification invalidated: write_file changed the workspace after the verifier run \(was verifier #\d+\)/);
      assert.ok(r1.evidence.some((e) => e.startsWith(`verifier #${pass!.n}: `)), "the bound receipt stays in the evidence trail");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("receipt rows distinguish model-reported implementation from bound verification", () => {
    const ledger = createLedger(OBJECTIVE);
    applyRequirementUpdates(ledger, [{ id: "R1", status: "implemented", evidence: ["a.ts"] }]);
    const pass = { n: 4, command: "make test", inputs: "abcdef1234567890", status: "PASSED" as const, at: "t" };
    applyRequirementUpdates(ledger, [{ id: "R2", status: "verified", evidence: ["b.ts"] }], undefined, undefined, pass);
    const rows = Object.fromEntries(require_rows(ledger));
    assert.match(rows.R1, /^IMPLEMENTED \(model-reported\)/);
    assert.match(rows.R2, /^VERIFIED \(verifier #4 make test passed on abcdef123456\)/);
    assert.deepEqual(invalidateVerified(ledger, "edit"), ["R2"]);
  });
});

describe("verifier attempts are remembered against their inputs", () => {
  test("an unchanged failing verifier is not rerun; a change reruns it, but no declared scope stays regression-only", { timeout: 60_000 }, async () => {
    const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-verifier-runs-")), "runs.log");
    const repo = makeRepo({ Makefile: `test:\n\techo run >> ${counter}\n\ttest -f fixed.txt || (echo "FAIL fixed.txt missing"; exit 1)\n\t@echo "ℹ tests 1"\n` });
    const gw = await startGateway((n) =>
      n === 1
        ? write("change.txt")
        : n === 2 || n === 3
          ? { kind: "tools", calls: [{ name: "task_completed", args: { summary: "done" } }] }
          : n === 4
            ? write("fixed.txt")
            : n === 5
              ? { kind: "tools", calls: [{ name: "task_completed", args: { summary: "fixed" } }] }
              : text("done"),
    );
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      const turn = await agent.runTurn("Make the build pass.");
      const runs = fs.readFileSync(counter, "utf8").trim().split("\n").length;
      // The run before the first edit (fail-before evidence), attempt 1, and the rerun after the change; attempt 2 on
      // unchanged inputs was not run.
      assert.equal(runs, 3, "attempt 2 on unchanged inputs was not run; the change reran it");
      const attempts = agent.getObjective()!.verification;
      assert.deepEqual(attempts.map((a) => a.status), ["FAILED", "SKIPPED_UNCHANGED_INPUTS", "PASSED"]);
      assert.equal(attempts[0].inputs, attempts[1].inputs);
      assert.notEqual(attempts[1].inputs, attempts[2].inputs);
      assert.match(attempts[0].failedCheck ?? "", /FAIL fixed\.txt missing/);
      const skipped = (gw.requests[3] as any).messages.filter((m: any) => m.role === "tool" && m.name === "task_completed").at(-1);
      assert.match(skipped.content, /already failed on these exact workspace inputs/);
      assert.match(skipped.content, /Failed check: FAIL fixed\.txt missing/);
      assert.equal(turn.outcome, "REGRESSION_FREE", "a passing verifier without an operator-declared deliverable binding is not VERIFIED");
      assert.equal(agent.hasUnverifiedChanges(), true, "passing tests do not clear the undeclared deliverable obligation");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(path.dirname(counter), { recursive: true, force: true });
    }
  });

  test("a verifier that keeps failing ends with the failed check, remaining work and next action", { timeout: 60_000 }, async () => {
    const repo = makeRepo({ Makefile: `test:\n\t@echo "not ok 1 - parser rejects empty file"; exit 1\n` });
    const gw = await startGateway((n) => (n === 1 ? write("change.txt") : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "done" } }] }));
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION, maxRecoveries: 1 } })));
    try {
      const turn = await agent.runTurn("Make the build pass.");
      assert.equal(turn.execution, "LIMIT_REACHED");
      assert.equal(turn.reason, "STAGNATION_DETECTED");
      assert.ok(gw.requests.length <= 10, `bounded: ${gw.requests.length}`);
      const outcome = agent.getObjective()!.outcome!;
      assert.equal(outcome.status, "incomplete");
      assert.equal(outcome.failedCheck, "not ok 1 - parser rejects empty file");
      assert.match(outcome.nextAction ?? "", /Fix the failing check \(not ok 1 - parser rejects empty file\) and rerun make test|Review the repeated action/);
      assert.equal(turn.verification?.status, "FAILED", "the gate stayed closed");
      const runs = agent.getObjective()!.verification.filter((a) => a.status === "FAILED").length;
      assert.equal(runs, 1, "the expensive verifier ran once");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("a reused verifier failure never blocks a legitimate rerun", () => {
  const done = (summary = "done"): Reply => ({ kind: "tools", calls: [{ name: "task_completed", args: { summary } }] });
  const failingMake = (counter: string, needs: string) => ({
    Makefile: `test:\n\techo run >> ${counter}\n\ttest -e ${needs} || (echo "FAIL ${needs} missing"; exit 1)\n`,
  });
  const runs = (counter: string) => (fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").trim().split("\n").length : 0);

  test("an untracked file created outside Nexus changes the inputs, so the verifier reruns", { timeout: 60_000 }, async () => {
    const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-runs-")), "runs");
    const repo = makeRepo(failingMake(counter, "fixed.txt"));
    const gw = await startGateway((n) => {
      if (n === 3) fs.writeFileSync(path.join(repo, "fixed.txt"), "operator\n"); // the operator, not a tool
      return n === 1 ? write("change.txt") : n <= 3 ? done() : text("ok");
    });
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      await agent.runTurn("Make the build pass.");
      assert.deepEqual(agent.getObjective()!.verification.map((a) => a.status), ["FAILED", "PASSED"]);
      assert.equal(runs(counter), 3, "the run before the first edit, then both attempts");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a git-ignored dependency installed outside Nexus changes the external fingerprint, so the verifier reruns", { timeout: 60_000 }, async () => {
    const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-runs-")), "runs");
    const repo = makeRepo({ ".gitignore": "node_modules/\n", ...failingMake(counter, "fixed.txt") });
    const gw = await startGateway((n) => {
      if (n === 3) {
        fs.mkdirSync(path.join(repo, "node_modules/dep"), { recursive: true });
        fs.writeFileSync(path.join(repo, "node_modules/.package-lock.json"), "{}");
      }
      return n === 1 ? write("change.txt") : n <= 3 ? done() : text("ok");
    });
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      await agent.runTurn("Make the build pass.");
      const attempts = agent.getObjective()!.verification;
      assert.equal(attempts[0].inputs, attempts[1].inputs, "git-ignored files are not part of the workspace identity");
      assert.notEqual(attempts[0].external, attempts[1].external, "the ignored dependency install changes external verifier inputs");
      assert.deepEqual(attempts.map((a) => a.status), ["FAILED", "FAILED"], "the verifier reruns and records its still-failing result");
      assert.equal(runs(counter), 3, "baseline, first attempt, and rerun after the dependency marker changed");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a mutating command between attempts (here: a file outside the workspace) reruns the verifier", { timeout: 60_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-outside-"));
    const counter = path.join(dir, "runs");
    const marker = path.join(dir, "installed");
    const repo = makeRepo(failingMake(counter, marker));
    const gw = await startGateway((n) =>
      n === 1 ? write("change.txt") : n === 2 ? done() : n === 3 ? { kind: "tools", calls: [{ name: "run_command", args: { command: `touch ${marker}` } }] } : n === 4 ? done() : text("ok"),
    );
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      await agent.runTurn("Make the build pass.");
      const attempts = agent.getObjective()!.verification;
      assert.equal(attempts[0].inputs, attempts[1].inputs, "the workspace itself did not change");
      assert.deepEqual(attempts.map((a) => a.status), ["FAILED", "PASSED"]);
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a failure recorded by another process is not reused as trusted verification after session recovery", { timeout: 60_000 }, async () => {
    const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-runs-")), "runs");
    const repo = makeRepo(failingMake(counter, "never.txt"));
    const allDone: Reply = {
      kind: "tools",
      calls: [{ name: "update_requirements", args: { requirements: ["R1", "R2", "R3"].map((id) => ({ id, status: "implemented", evidence: ["importer.ts"] })) } }],
    };
    const gw = await startGateway((n) => (n === 1 ? allDone : n === 2 ? write("change.txt") : n === 3 ? done() : text("stopping")));
    const first = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 } })));
    let ledger;
    let messages;
    try {
      await first.runTurn(OBJECTIVE);
      ledger = structuredClone(first.getObjective()!);
      messages = first.getMessages();
    } finally {
      first.shutdown();
    }
    const gw2 = await startGateway((n) => (n === 1 ? done() : text("stopping")));
    const second = quiet(new AutonomousAgent(cfg(gw2.url, repo, { continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 } })));
    try {
      second.restoreSession(messages!, true, ledger);
      const resumed = await second.runTurn("continue");
      const attempts = second.getObjective()!.verification;
      assert.deepEqual(attempts.map((a) => a.status), ["FAILED"], "the earlier failure remains evidence, but an unauthenticated recovery cannot add a trusted attempt");
      assert.notEqual(resumed.outcome, "VERIFIED", "restoring mutable session state cannot restore verification authority");
      assert.equal(second.hasUnverifiedChanges(), true, "recovered work stays pending until an operator-reviewed baseline is established");
      // The first process's baseline run and its own attempt; the resumed process must not run a generic verifier on an
      // unauthenticated workspace and promote its result.
      assert.equal(runs(counter), 2, "recovery blocked the untrusted verifier run");
    } finally {
      second.shutdown();
      await gw.close();
      await gw2.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("only the operator can reduce the scope", () => {
  test("an operator requirement the agent descopes stays unresolved until the operator accepts it", { timeout: 60_000 }, async () => {
    const script = (n: number): Reply =>
      n === 1
        ? {
            kind: "tools",
            calls: [{
              name: "update_requirements",
              args: {
                requirements: [
                  { id: "R1", status: "implemented", evidence: ["importer.ts"] },
                  { id: "R2", status: "descoped", note: "negatives are probably fine" },
                  { id: "R3", status: "implemented", evidence: ["importer.ts"] },
                  { text: "Refactor the parser helper", status: "descoped", note: "not needed" },
                ],
              },
            }],
          }
        : n === 2
          ? { kind: "tools", calls: [{ name: "task_completed", args: { summary: "done" } }] }
          : n === 3
            ? text("Stopping: R2 needs your decision.")
            : n === 4
              ? { kind: "tools", calls: [{ name: "task_completed", args: { summary: "done" } }] }
              : text("done");
    const gw = await startGateway(script);
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      const first = await agent.runTurn(OBJECTIVE);
      assert.equal(first.reason, "REQUIREMENTS_INCOMPLETE");
      assert.equal(first.objective?.status, "blocked");
      assert.deepEqual(first.objective?.remaining, ["R2 [descoped, needs operator acceptance] Reject negative quantities. (negatives are probably fine)"]);
      const refusal = (gw.requests[2] as any).messages.filter((m: any) => m.role === "tool" && m.name === "task_completed").at(-1);
      assert.match(refusal.content, /Blocked:\n  R2 \[descoped\]/);
      const ledger = agent.getObjective()!;
      assert.equal(requirementDone(ledger.requirements.find((r) => r.id === "M1")!), true, "the agent's own sub-requirement may be descoped");
      // The operator's decision (what `/requirements accept R2` does), then a short follow-up turn.
      assert.deepEqual(acceptDescoping(ledger, ["R2", "R9"]), { accepted: ["R2"], refused: ["R9"] });
      const second = await agent.runTurn("go ahead");
      assert.notEqual(second.reason, "REQUIREMENTS_INCOMPLETE", JSON.stringify(second));
      assert.equal(second.objective?.status, "completed");
      assert.equal(ledger.scopeChanges.at(-1)?.reason, "accepted by the operator");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a later status change by the agent withdraws the operator's acceptance", () => {
    const ledger = createLedger(OBJECTIVE);
    applyRequirementUpdates(ledger, [{ id: "R2", status: "descoped", note: "x" }]);
    acceptDescoping(ledger, ["R2"]);
    assert.equal(requirementDone(ledger.requirements[1]), true);
    applyRequirementUpdates(ledger, [{ id: "R2", status: "open" }]);
    applyRequirementUpdates(ledger, [{ id: "R2", status: "descoped", note: "again" }]);
    assert.equal(requirementDone(ledger.requirements[1]), false);
  });
});

describe("steering during active work", () => {
  test("steering queued during inference is applied once at the next step and acknowledged", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) => (n === 1 ? { ...read("base.txt"), delayMs: 300 } : n === 2 ? write("tabs.txt") : text("done")));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    const acks: any[] = [];
    agent.setObserver({ onSteering: (e) => acks.push(e) });
    try {
      const pending = agent.runTurn("Tidy the files.");
      await inferring(agent);
      assert.equal(agent.queueSteering("s1", "Use tabs, not spaces.").status, "queued");
      assert.equal(agent.queueSteering("s1", "Use tabs, not spaces.").status, "duplicate");
      await pending;
      assert.deepEqual(acks.map((a) => [a.id, a.status, a.step]), [["s1", "applied", 2]]);
      const second = userMessages(gw.requests[1]);
      assert.equal(second.filter((m) => m === "[Operator steering s1]: Use tabs, not spaces.").length, 1);
      const third = userMessages(gw.requests[2]);
      assert.equal(third.filter((m) => m.startsWith("[Operator steering s1]")).length, 1, "applied exactly once");
      assert.equal(agent.queueSteering("s2", "late").status, "no_active_turn");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("steering arriving as the model gives its final answer keeps the turn going", { timeout: 60_000 }, async () => {
    const gw = await startGateway((n) => (n === 1 ? { ...text("Finished."), delayMs: 300 } : n === 2 ? write("readme.txt") : text("Done with the README too.")));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      const pending = agent.runTurn("Say when you are finished.");
      await inferring(agent);
      agent.queueSteering("s1", "Also add a README.");
      const turn = await pending;
      assert.equal(gw.requests.length, 3);
      assert.ok(fs.existsSync(path.join(repo, "readme.txt")));
      assert.equal(turn.execution, "COMPLETED");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("steering queued when the session was saved is applied once on the first step after resume", { timeout: 60_000 }, async () => {
    const gw = await startGateway(() => text("done"));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    try {
      const ledger = createLedger(OBJECTIVE);
      ledger.steering.push({ id: "s9", text: "Keep the CSV header.", receivedAt: "", status: "queued" });
      agent.restoreSession([{ role: "system", content: "s" }, { role: "user", content: OBJECTIVE }], false, ledger);
      await agent.runTurn("continue");
      const users = userMessages(gw.requests[0]);
      assert.equal(users.filter((m) => m === "[Operator steering s9]: Keep the CSV header.").length, 1);
      assert.equal(agent.getObjective()!.steering[0].status, "applied");
      assert.equal(agent.getObjective()!.amendments.at(-1)?.text, "continue", "a short follow-up amends the unresolved objective");
      assert.match(systemText(gw.requests[0]), /R1 \[open\]/, "the original requirements are still pinned");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("steering pending when the turn is cancelled is returned, not applied or lost", { timeout: 60_000 }, async () => {
    const gw = await startGateway(() => ({ ...read("base.txt"), delayMs: 400 }));
    const repo = makeRepo();
    const agent = quiet(new AutonomousAgent(cfg(gw.url, repo, { continuation: { ...DEFAULT_CONTINUATION } })));
    const acks: any[] = [];
    agent.setObserver({ onSteering: (e) => acks.push(e) });
    try {
      const pending = agent.runTurn("Look around.");
      await inferring(agent);
      agent.queueSteering("s1", "Stop and summarise instead.");
      agent.requestCancel("test");
      const turn = await pending;
      assert.equal(turn.execution, "INTERRUPTED");
      assert.deepEqual(acks.map((a) => [a.id, a.status, a.text]), [["s1", "cancelled", "Stop and summarise instead."]]);
      assert.equal(agent.getObjective()!.steering[0].status, "cancelled");
    } finally {
      agent.shutdown();
      await gw.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("durable state keeps tool-call relationships through redaction", () => {
  test("long provider ids become distinct stable ids instead of one redaction marker", () => {
    const ids = ["call_kq9ZtR2mXv8LbN4pQs7WyE1uJd", "call_Hx3VnB7cM0aZ5rT9yK2wP6eLqU", "fc_0f9e8d7c6b5a4938271605f4e3d2c1b0a9"];
    const state = {
      schemaVersion: 1, taskId: "t1", sessionId: "t1", id: "t1", title: "t", workspacePath: os.tmpdir(), workspace: os.tmpdir(),
      createdAt: "", updatedAt: "", status: "in_progress", activePlan: [], milestones: [], validationReceipts: [],
      messages: [
        { role: "assistant", content: "", tool_calls: ids.map((id) => ({ id, type: "function", function: { name: "read_file", arguments: "{}" } })) },
        ...ids.map((id) => ({ role: "tool", tool_call_id: id, name: "read_file", content: "ok" })),
      ],
    } as any;
    const saved = redactTaskStateForPersistence(state);
    const callIds = saved.messages[0].tool_calls.map((c: any) => c.id);
    const resultIds = saved.messages.slice(1).map((m: any) => m.tool_call_id);
    assert.equal(new Set(callIds).size, 3, `distinct: ${callIds}`);
    assert.deepEqual(resultIds, callIds, "each result still names its call");
    assert.ok(callIds.every((id: string) => !id.includes("REDACTED")));
    assert.equal(stableToolCallId(ids[0]), callIds[0], "stable across saves");
    assert.equal(stableToolCallId(callIds[0]), callIds[0], "idempotent");
    assert.equal(stableToolCallId("call_0"), "call_0", "short ids are untouched");
  });

  test("a saved session round-trips its objective, steering and history completeness", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sess-"));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ws-"));
    try {
      const identity = WorkspacePath.fromSelectedWorkspace(ws);
      const manager = new SessionManager(dir, () => identity);
      const ledger = createLedger(OBJECTIVE);
      ledger.steering.push({ id: "s1", text: "keep CSV", receivedAt: "", status: "queued" });
      manager.saveSession({ id: "session_x", workspace: ws, messages: [{ role: "system", content: "s" }, { role: "user", content: OBJECTIVE }], objective: ledger, history: { complete: false, compactions: 1, archivedMessages: 2 } } as any, identity);
      manager.appendArchivedHistory("session_x", [{ role: "user", content: "old" }, { role: "assistant", content: "older" }]);
      const loaded = manager.loadSession("session_x")!;
      assert.equal(loaded.objective?.requirements.length, 3);
      assert.equal(loaded.objective?.steering[0].status, "queued");
      assert.equal(loaded.history?.compactions, 1);
      assert.equal(manager.readArchivedHistory("session_x").messages.length, 2);
      assert.match(renderPinnedLedger(loaded.objective!, true), /s1 \[queued\] keep CSV/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

test("Batch 2: rejected updates leave each entry unchanged while valid siblings commit", () => {
  const l = createLedger("1. Preserve operator text\n2. Implement second feature");
  const before = structuredClone(l.requirements[0]);
  const changes = structuredClone(l.scopeChanges);
  const result = applyRequirementUpdates(l, [
    { id: "R1", text: "Changed operator text", status: "implemented", evidence: ["claim"] },
    { text: "new blocker", status: "blocked" },
    { id: "R2", status: "implemented", evidence: ["changed"] },
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(l.requirements[0], before);
  assert.equal(l.requirements.length, 2);
  assert.deepEqual(l.scopeChanges, changes);
  assert.equal(l.requirements[1].status, "implemented");
  const restored: typeof l = JSON.parse(JSON.stringify(l));
  assert.deepEqual(restored.requirements[0], before);
});

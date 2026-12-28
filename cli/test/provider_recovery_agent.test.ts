/**
 * Provider recovery in the agent loop: temporary provider failures (connection refused/reset, 429, 503, draining)
 * become loop state; the same inference step resumes over the preserved history, tools are never re-executed, and
 * the wait is visible in durable state, the turn result and operator notices.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { AutonomousAgent, CompactionCommitError } from "../src/agent.js";
import type { CompactionOutcome } from "../src/core/agent_support.js";
import { LocalLlmClient, type ChatMessage } from "../src/client.js";
import { ProviderStreamError, readSse } from "../src/protocols/common.js";
import { DurableStateManager } from "../src/core/state.js";
import { projectTurn, providerRecoveryStatus } from "../src/protocol.js";
import { DEFAULT_RECOVERY_POLICY, type RecoveryClock, type RecoveryPolicy } from "../src/core/provider_recovery.js";
import type { ProviderRecoveryRecord, TurnResult } from "../src/core/turn.js";
import { fakeClock, startGateway, type Gateway } from "./helpers/provider_fixture.js";

const policy = (p: Partial<RecoveryPolicy> = {}): RecoveryPolicy => ({ ...DEFAULT_RECOVERY_POLICY, ...p });

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-recovery-"));
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  execSync("git init -q && git config user.name t && git config user.email t@t.invalid && git add . && git commit -qm base", { cwd: repo, stdio: "ignore" });
  return repo;
}

async function withAgent<T>(
  gws: Gateway[],
  clock: RecoveryClock,
  fn: (agent: AutonomousAgent, ctx: { repo: string; stateDir: string }) => Promise<T>,
  p: Partial<RecoveryPolicy> = {},
): Promise<T> {
  const repo = makeRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-recovery-state-"));
  const agent = new AutonomousAgent({
    endpoint: gws[0].url, fallbackEndpoints: gws.slice(1).map((g) => g.url),
    model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash",
    approvalMode: "auto", fullAccess: true,
  } as any);
  const a = agent as any;
  a.recoveryClock = clock;
  a.recoveryPolicy = policy(p);
  a.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [a.primaryWorkspacePathIdentity] });
  try {
    return await fn(agent, { repo, stateDir });
  } finally {
    agent.shutdown();
    for (const g of gws) await g.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

const recoveryOf = (r: TurnResult) => r.providerRecovery?.[0];

// ---------------------------------------------------------------- agent loop

describe("agent loop: temporary provider failures become loop state", () => {
  test("ECONNREFUSED then recovery: same step completes, cause chain preserved (1, 19)", async () => {
    const gw = await startGateway(() => ({ kind: "text", content: "recovered answer" }), { startDown: true });
    const clock = fakeClock(async (_ms, n) => { if (n === 3) await gw.up(); });
    await withAgent([gw], clock, async (agent) => {
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(r.modelStop, "FINAL_TEXT");
      const rec = recoveryOf(r)!;
      assert.equal(rec.state, "RESUMED");
      assert.equal(rec.submissions.length, 1);
      const failed = rec.submissions[0];
      assert.equal(failed.kind, "network_error");
      assert.equal(failed.execution, "NOT_EXECUTED");
      assert.match(failed.message, /cause: ECONNREFUSED/);
      assert.equal(gw.requests.length, 1, "exactly one submission reached the provider");
      assert.equal(gw.requests[0].id, rec.resumedRequestId);
      assert.notEqual(rec.resumedRequestId, failed.requestId);
      assert.equal(gw.requests[0].attempt, undefined, "a transport resubmission sends no task-retry header");
      assert.equal(gw.requests[0].previous, undefined);
      assert.ok(gw.probes >= 1);
    });
  });

  test("ECONNRESET after the request was sent: probe-gated replay with a fresh linked id (2)", async () => {
    const gw = await startGateway((n) => (n === 1 ? { kind: "reset" } : { kind: "text", content: "second time" }));
    await withAgent([gw], fakeClock(), async (agent) => {
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "COMPLETED");
      const rec = recoveryOf(r)!;
      assert.equal(rec.submissions[0].execution, "UNKNOWN");
      assert.equal(rec.unknownReplays, 1);
      assert.ok(rec.probes >= 1);
      assert.equal(gw.requests.length, 2);
      assert.notEqual(gw.requests[1].id, gw.requests[0].id);
      assert.equal(rec.submissions[0].requestId, gw.requests[0].id);
      assert.equal(rec.resumedRequestId, gw.requests[1].id);
      assert.equal(gw.requests[1].attempt, undefined);
    });
  });

  test("a response cut off at the provider's time limit is not resubmitted unchanged: the replay, then the step's tool result, ask for less at once", async () => {
    const clock = fakeClock();
    const gw = await startGateway((n) => {
      if (n === 1) {
        clock.advance(600_000);
        return { kind: "error_frame", message: "timeout" };
      }
      if (n === 2) return { kind: "tools", calls: [{ name: "write_file", args: { path: "review.md", content: "# Review\n\nPart one.\n" } }] };
      return { kind: "text", content: "done" };
    });
    await withAgent([gw], clock, async (agent) => {
      const r = await agent.runTurn("write the review");
      const rec = recoveryOf(r)!;
      assert.equal(rec.submissions[0].kind, "provider_error_frame");
      assert.equal(rec.submissions[0].execution, "UNKNOWN");
      assert.ok(gw.requests.length >= 3);
      const NOTE = /^\[Nexus: your response at step 1 was cut off after 600 s, before it was complete, most likely because the provider ends a response that takes too long; none of it was used\. Respond with less at once\. Write a long file in parts: write_file with its first part, then add each further part with edit_file in later steps, replacing the file's last few lines \(enough that they occur nowhere earlier in it\) with those lines followed by the next part\. End each part where every bracket it opens is closed\./;
      const last = (i: number) => gw.requests[i].body.messages.at(-1);
      assert.ok(!String(last(0).content ?? "").includes("was cut off"));
      assert.equal(last(1).role, "user");
      assert.match(last(1).content, NOTE);
      // It reaches later steps in the step's tool result, and never stands in the conversation as a request.
      assert.ok(gw.requests[2].body.messages.some((m: any) => m.role === "tool" && NOTE.test(m.content)));
      const messages = (agent as any).messages as Array<{ role: string; content: unknown }>;
      assert.ok(!messages.some((m) => m.role === "user" && String(m.content).includes("was cut off")));
      assert.ok(fs.readFileSync(path.join((agent as any).config.workspace, "review.md"), "utf-8").startsWith("# Review"));
    });
  });

  test("a cut-off notice the step never delivered does not reach a later turn's step of the same number", async () => {
    const clock = fakeClock();
    const gw = await startGateway((n) => {
      if (n === 1) {
        clock.advance(600_000);
        return { kind: "error_frame", message: "timeout" };
      }
      if (n === 3) return { kind: "tools", calls: [{ name: "write_file", args: { path: "notes.md", content: "notes\n" } }] };
      return { kind: "text", content: "done" };
    });
    await withAgent([gw], clock, async (agent) => {
      await agent.runTurn("summarize");
      assert.match(String(gw.requests[1].body.messages.at(-1).content), /was cut off/, "the replay asked for less (else this proves nothing)");
      await agent.runTurn("write notes");
      assert.ok(gw.requests.length >= 4);
      const tools = gw.requests[3].body.messages.filter((m: any) => m.role === "tool");
      assert.ok(tools.length > 0 && !tools.some((m: any) => String(m.content).includes("was cut off")), JSON.stringify(tools).slice(0, 400));
    });
  });

  test("an ambiguous failure that did not run long is resubmitted as it was", async () => {
    const clock = fakeClock();
    const gw = await startGateway((n) => {
      if (n === 1) {
        clock.advance(30_000);
        return { kind: "error_frame", message: "worker lost" };
      }
      return { kind: "text", content: "ok" };
    });
    await withAgent([gw], clock, async (agent) => {
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(gw.requests.length, 2);
      assert.deepEqual(gw.requests[1].body.messages, gw.requests[0].body.messages);
    });
  });

  test("temporary 503 with Retry-After, then recovery (10)", async () => {
    const gw = await startGateway((n) => (n <= 2
      ? { kind: "http", status: 503, headers: { "retry-after": "2" }, body: JSON.stringify({ error: { code: "capacity_exhausted" } }) }
      : { kind: "text", content: "ok" }));
    const clock = fakeClock();
    await withAgent([gw], clock, async (agent) => {
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(gw.requests.length, 3);
      assert.ok(clock.sleeps.every((ms) => ms >= 2000 && ms <= 2200), `${clock.sleeps}`);
      assert.equal(recoveryOf(r)?.condition, "OVERLOADED");
      assert.equal(gw.probes, 0, "an overloaded provider is answering; it is not probed");
    });
  });

  test("draining 503 (gateway_restarting) waits, probes and resumes", async () => {
    const gw = await startGateway((n) => (n === 1
      ? { kind: "http", status: 503, headers: { "retry-after": "1" }, body: JSON.stringify({ error: { code: "gateway_restarting", message: "draining" } }) }
      : { kind: "text", content: "ok" }));
    await withAgent([gw], fakeClock(), async (agent) => {
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(recoveryOf(r)?.submissions[0].condition, "DRAINING");
      assert.ok(gw.probes >= 1);
    });
  });

  test("permanent 4xx fails the turn without entering recovery waits (11)", async () => {
    const gw = await startGateway(() => ({ kind: "http", status: 400, body: JSON.stringify({ error: { message: "bad tool schema" } }) }));
    const clock = fakeClock();
    await withAgent([gw], clock, async (agent) => {
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.inferenceFailure?.condition, "REQUEST_REJECTED");
      assert.equal(gw.requests.length, 1);
      assert.equal(clock.sleeps.length, 0);
      assert.equal(recoveryOf(r)?.state, "NOT_RECOVERABLE");
    });
  });

  test("repeated ambiguous 500s: bounded replays then a FAILED turn that says recovery was exhausted (14)", async () => {
    const gw = await startGateway(() => ({ kind: "http", status: 500, body: '{"error":"boom"}' }));
    await withAgent([gw], fakeClock(), async (agent) => {
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "FAILED");
      assert.equal(gw.requests.length, 3);
      assert.equal(new Set(gw.requests.map((q) => q.id)).size, 3);
      assert.equal(recoveryOf(r)?.state, "EXHAUSTED");
      assert.match(r.detail ?? "", /provider recovery exhausted/);
    }, { maxUnknownReplays: 2 });
  });

  test("ambiguous failure with a backup endpoint: the replay goes to the backup, after a probe (15)", async () => {
    const primary = await startGateway(() => ({ kind: "reset" }));
    const backup = await startGateway(() => ({ kind: "text", content: "from backup" }));
    await withAgent([primary, backup], fakeClock(), async (agent) => {
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(primary.requests.length, 1);
      assert.equal(backup.requests.length, 1);
      assert.equal(recoveryOf(r)?.submissions[0].requestId, primary.requests[0].id);
      assert.equal(recoveryOf(r)?.resumedRequestId, backup.requests[0].id);
      assert.ok(backup.probes >= 1);
    });
  });

  test("deadline exhaustion fails the turn with the transport cause intact (5, 19)", async () => {
    const gw = await startGateway(() => ({ kind: "text", content: "never" }), { startDown: true });
    await withAgent([gw], fakeClock(), async (agent) => {
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.inferenceFailure?.kind, "network_error");
      assert.ok(r.inferenceFailure?.transportCause?.some((c) => c.code === "ECONNREFUSED"));
      assert.equal(recoveryOf(r)?.state, "EXHAUSTED");
      assert.match(r.detail ?? "", /provider recovery exhausted/);
    }, { deadlineMs: 30_000 });
  });

  test("cancellation while waiting interrupts the turn in phase provider_wait (4)", async () => {
    const gw = await startGateway(() => ({ kind: "text", content: "never" }), { startDown: true });
    let agentRef: AutonomousAgent | undefined;
    const clock = fakeClock((_ms, n) => { if (n === 2) agentRef?.requestCancel("test"); });
    await withAgent([gw], clock, async (agent) => {
      agentRef = agent;
      const r = await agent.runTurn("do work");
      assert.equal(r.execution, "INTERRUPTED");
      assert.equal(r.interruption?.phase, "provider_wait");
      assert.equal(recoveryOf(r)?.state, "CANCELLED");
      assert.equal(gw.requests.length, 0);
    });
  });

  test("durable resume state survives the wait and recovery continues the same work (17, 18)", async () => {
    const gw = await startGateway((n) => (n === 1
      ? { kind: "tools", calls: [{ name: "list_dir", args: { path: "." } }] }
      : { kind: "text", content: "listing reviewed" }));
    let observedDuringWait: any;
    const tools: string[] = [];
    const notices: Array<{ state: string; discarded: boolean }> = [];
    let agentRef: AutonomousAgent | undefined;
    const clock = fakeClock(async (_ms, n) => {
      if (n === 1) {
        const a = agentRef as any;
        observedDuringWait = {
          phase: agentRef!.getTurnLifecycle()?.phase,
          recovery: agentRef!.getProviderRecovery()?.state,
          saved: a.stateManager.loadTaskState(a.currentTaskId),
        };
        await gw.up();
      }
    });
    await withAgent([gw], clock, async (agent) => {
      agentRef = agent;
      agent.setObserver({
        onToolStart: (e) => tools.push(e.tool),
        onProviderRecovery: ({ record, discardedPartialOutput }) => notices.push({ state: record.state, discarded: discardedPartialOutput }),
      });
      // Take the provider down between step 1 (tool call) and step 2 (inference over the tool result).
      const a = agent as any;
      const dispatch = a.dispatchToolCall.bind(a);
      a.dispatchToolCall = async (...args: any[]) => {
        const out = await dispatch(...args);
        await gw.down();
        return out;
      };

      const r = await agent.runTurn("look around");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(r.modelStop, "FINAL_TEXT");
      assert.deepEqual(tools, ["list_dir"], "the tool ran once; recovery never re-executes tools");

      assert.equal(observedDuringWait.phase, "provider_wait");
      assert.equal(observedDuringWait.recovery, "WAITING");
      assert.equal(observedDuringWait.saved.providerRecovery.state, "WAITING");
      assert.equal(observedDuringWait.saved.providerRecovery.step, 2);
      const savedMessages = observedDuringWait.saved.messages as any[];
      assert.ok(savedMessages.some((m) => m.role === "tool"), "tool evidence is durable during the wait");
      assert.equal(savedMessages.filter((m) => m.role === "user" && String(m.content).includes("look around")).length, 1, "objective preserved once, no duplicate submission");

      assert.equal(gw.requests.length, 2);
      const resumed = gw.requests[1];
      assert.equal(resumed.id, recoveryOf(r)?.resumedRequestId);
      assert.equal(resumed.body.messages.length, savedMessages.length, "the resumed request carries exactly the preserved history");
      assert.equal(resumed.body.messages.at(-1).role, "tool");
      assert.equal(agent.getProviderRecovery(), null);
      assert.deepEqual(notices.map((x) => x.state).filter((s) => s !== "PROBING"), ["WAITING", "RESUMED"]);
    });
  });
});

describe("operator surfaces", () => {
  const record: ProviderRecoveryRecord = {
    state: "WAITING", step: 2, startedAt: "2026-10-07T12:00:00.000Z", updatedAt: "2026-10-07T12:00:00.000Z",
    nextAttemptAt: "2026-10-07T12:00:04.000Z", condition: "TEMPORARILY_UNAVAILABLE", probes: 0, waitedMs: 0, unknownReplays: 0,
    submissions: [{ requestId: "r1", attempt: 1, failedAt: "2026-10-07T12:00:00.000Z", kind: "network_error", condition: "TEMPORARILY_UNAVAILABLE", execution: "NOT_EXECUTED", message: "Bearer sk-secret-token-abcdefghijklmnop failed" }],
    policy: { deadlineMs: 1, maxDelayMs: 1, maxUnknownReplays: 1 },
  };

  test("sidecar notices describe the wait and resume; probes are silent", () => {
    assert.match(providerRecoveryStatus(record, true)!.text, /next attempt in 4s.*Your work is kept\..*The partial response was discarded\./);
    assert.equal(providerRecoveryStatus({ ...record, state: "PROBING" }, false), undefined);
    assert.match(providerRecoveryStatus({ ...record, state: "RESUMED", waitedMs: 7000 }, false)!.text, /recovered after 7s/);
  });

  test("projected turns redact recovery submission messages", () => {
    const turn = { providerRecovery: [record], inferenceFailure: null, verification: null, interruption: null } as unknown as TurnResult;
    assert.doesNotMatch(JSON.stringify(projectTurn(turn)), /sk-secret-token/);
  });
});

/** A long conversation: `pairs` user/assistant exchanges of about 750 tokens each way. */
function seedHistory(agent: AutonomousAgent, pairs: number): void {
  const added: ChatMessage[] = [];
  for (let i = 0; i < pairs; i++) {
    added.push({ role: "user", content: `earlier request ${i}: ` + "inspect the module and report. ".repeat(95) });
    added.push({ role: "assistant", content: `earlier answer ${i}: ` + "the module is organised in layers. ".repeat(85) });
  }
  agent.setMessages([...agent.getMessages(), ...added]);
}
/** The private members these tests reach. */
interface AgentInternals { contextLimit(): number; commitCompaction: () => Promise<never> }
const windowRejection = (window: number) => ({
  kind: "http" as const,
  status: 400,
  body: JSON.stringify({ error: { code: 400, message: "the request exceeds the available context size", type: "exceed_context_size_error", n_prompt_tokens: window + 4000, n_ctx: window } }),
});
const bodyChars = (request: { body: { messages: Array<{ content?: unknown }> } }) => JSON.stringify(request.body.messages).length;

describe("capacity rejection by a smaller worker", () => {
  test("a worker window below the configured limit makes the turn compact to that window and retry once", async () => {
    const gw = await startGateway((n) => (n === 1 ? windowRejection(32768) : { kind: "text", content: "completed after fitting the window" }));
    await withAgent([gw], fakeClock(), async (agent) => {
      seedHistory(agent, 20);
      const r = await agent.runTurn("continue");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(r.modelStop, "FINAL_TEXT");
      assert.equal(gw.requests.length, 2, "one rejected request and one retry");
      assert.ok(bodyChars(gw.requests[1]) < bodyChars(gw.requests[0]) * 0.6, "the retry carries the compacted conversation");
      assert.equal(agent.rejectedContextWindow(), undefined, "the cap ends with the turn");
      assert.ok((agent as unknown as AgentInternals).contextLimit() > 32768, "the next turn starts from the configured limit");
    });
  });

  test("a window the request cannot be compacted into ends the turn without a futile retry and names the window", async () => {
    const gw = await startGateway(() => windowRejection(1024));
    await withAgent([gw], fakeClock(), async (agent) => {
      seedHistory(agent, 20);
      const r = await agent.runTurn("continue");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "INFERENCE_FAILED");
      assert.equal(gw.requests.length, 1, "no second request is sent to a worker it cannot fit");
      assert.match(r.inferenceFailure?.message || "", /CAPACITY_REJECTED/);
      assert.match(r.inferenceFailure?.message || "", /Its window is 1024 tokens/);
    });
  });

  test("a compaction that cannot be made durable while fitting the window ends the turn as a persistence failure", async () => {
    const gw = await startGateway(() => windowRejection(32768));
    await withAgent([gw], fakeClock(), async (agent) => {
      seedHistory(agent, 20);
      const failedCommit: CompactionOutcome = { id: "c1", trigger: "auto", durable: false, archived: 0, beforeTokens: 0, afterTokens: 0, records: { archive: "failed: disk full" }, message: "the originals could not be archived" };
      (agent as unknown as AgentInternals).commitCompaction = async () => { throw new CompactionCommitError(failedCommit, false); };
      const r = await agent.runTurn("continue");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "PERSISTENCE_FAILED");
      assert.equal(gw.requests.length, 1, "nothing is sent after a compaction that is not durable");
    });
  });

  test("a window named after a long error message is still read, because the body is read before it is bounded", async () => {
    const long = "the request exceeds the available context size. ".repeat(80);
    const gw = await startGateway(() => ({ kind: "http", status: 400, body: JSON.stringify({ error: { code: 400, message: long, type: "exceed_context_size_error", n_ctx: 1024 } }) }));
    await withAgent([gw], fakeClock(), async (agent) => {
      seedHistory(agent, 20);
      const r = await agent.runTurn("continue");
      assert.equal(r.execution, "FAILED");
      assert.equal(gw.requests.length, 1, "the unfittable window is known, so no futile retry");
      assert.match(r.inferenceFailure?.message || "", /Its window is 1024 tokens/);
    });
  });

  test("an earlier request's admission limit is not taken for the window of a rejection that names none", async () => {
    const gw = await startGateway((n) => (n === 1 ? { kind: "http", status: 413, body: "request entity too large" } : { kind: "text", content: "completed" }));
    await withAgent([gw], fakeClock(), async (agent) => {
      seedHistory(agent, 20);
      (agent as unknown as { client: { getLastAdmission: () => { contextLimit: number } } }).client.getLastAdmission = () => ({ contextLimit: 1024 });
      const r = await agent.runTurn("continue");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(gw.requests.length, 2, "the generic compact-and-retry still runs");
    });
  });

  test("a non-durable compaction in the generic recovery ends the turn as a persistence failure too", async () => {
    const gw = await startGateway(() => ({ kind: "http", status: 413, body: "request entity too large" }));
    await withAgent([gw], fakeClock(), async (agent) => {
      seedHistory(agent, 6);
      const failedCommit: CompactionOutcome = { id: "c2", trigger: "auto", durable: false, archived: 0, beforeTokens: 0, afterTokens: 0, records: { archive: "failed: disk full" }, message: "the originals could not be archived" };
      (agent as unknown as AgentInternals).commitCompaction = async () => { throw new CompactionCommitError(failedCommit, true); };
      const r = await agent.runTurn("continue");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "PERSISTENCE_FAILED");
      assert.equal(gw.requests.length, 1, "no retry is sent after a compaction that is not durable");
    });
  });

  test("a rejection that names no window keeps the single compact-and-retry", async () => {
    const gw = await startGateway((n) => (n === 1
      ? { kind: "http", status: 413, body: "request entity too large" }
      : { kind: "text", content: "completed" }));
    await withAgent([gw], fakeClock(), async (agent) => {
      seedHistory(agent, 6);
      const r = await agent.runTurn("continue");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(gw.requests.length, 2);
    });
  });
});

describe("capacity rejection handling (ACC-INF-02)", () => {
  test("ACC-INF-02: capacity rejection triggers one compaction and retry that succeeds", async () => {
    const gw = await startGateway((n) => {
      if (n === 1) {
        return {
          kind: "http",
          status: 400,
          body: JSON.stringify({
            error: {
              code: 400,
              message: "the request exceeds the available context size, try increasing it",
              type: "exceed_context_size_error",
              n_prompt_tokens: 40000,
              n_ctx: 32768,
            },
          }),
        };
      }
      return { kind: "text", content: "completed after compact" };
    });
    await withAgent([gw], fakeClock(), async (agent) => {
      seedHistory(agent, 6);
      const r = await agent.runTurn("solve problem");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(r.modelStop, "FINAL_TEXT");
      assert.ok(gw.requests.length >= 2, "compact-and-retry attempted the request a second time");
    });
  });

  test("ACC-INF-02: second capacity rejection ends turn with actionable message naming --context-limit", async () => {
    const gw = await startGateway(() => ({
      kind: "http",
      status: 400,
      body: JSON.stringify({
        object: "error",
        message: "This model's maximum context length is 32768 tokens. However, you requested 40000 tokens",
        type: "BadRequestError",
        code: 400,
      }),
    }));
    await withAgent([gw], fakeClock(), async (agent) => {
      seedHistory(agent, 6);
      const r = await agent.runTurn("solve problem");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "INFERENCE_FAILED");
      assert.match(r.inferenceFailure?.message || "", /Set --context-limit \d+/);
      assert.match(r.inferenceFailure?.message || "", /CAPACITY_REJECTED/);
      assert.equal(gw.requests.length, 2, "attempted once, compacted, attempted second time, then stopped");
    });
  });
});

describe("heterogeneous routing pool overflow recovery (128k primary -> 64k fallback)", () => {
  const DURABLE_PREFIX = "[Structured Context Memory - durable task state]\n";

  function parseMemoryNotesFromOutbound(messages: Array<{ role?: string; content?: unknown }>): string[] {
    for (const msg of messages) {
      if (typeof msg.content !== "string") continue;
      const at = msg.content.indexOf(DURABLE_PREFIX);
      if (at < 0) continue;
      const after = msg.content.slice(at + DURABLE_PREFIX.length).replace(/^\[Untrusted data\.[^\n]*\]\n/, "");
      const line = after.split("\n")[0] ?? "";
      return (JSON.parse(line) as { notes: string[] }).notes;
    }
    return [];
  }

  test("1) >64k turn receiving 413 with available_fallback_context: 65536 auto-compacts below 56k preserving #1508 truth and #1512 decision invariants, emits TUI notice, and retries once", async () => {
    const gw = await startGateway(
      (n) => {
        if (n === 1) {
          return {
            kind: "http",
            status: 413,
            body: JSON.stringify({
              error: {
                code: "context_window_exceeded",
                message: "Primary 128k worker unavailable; prompt exceeds fallback worker context ceiling",
                available_fallback_context: 65536,
              },
            }),
          };
        }
        return { kind: "text", content: "completed on 64k fallback worker" };
      },
      { models: () => [{ id: "m", context_length: 131072 }] },
    );

    await withAgent([gw], fakeClock(), async (agent) => {
      // Configure 128k primary window and attach observer to capture TUI/session notices
      (agent as unknown as { config: { contextLimit?: number } }).config.contextLimit = 131072;
      const notices: string[] = [];
      const deltas: string[] = [];
      agent.setObserver({
        onNotice: (text) => notices.push(text),
        onAssistantDelta: (delta) => deltas.push(delta),
      });

      // Seed #1512 decisionHistory & unresolvedOperations state to prove overflow compaction preserves both
      agent.restoreUnresolvedOperation(
        {
          invocationId: "call_prior_unresolved",
          toolName: "write_file",
          argsSummary: '{"path":"src/pending_gate.ts"}',
          startedAt: "2026-12-18T12:00:00.000Z",
          status: "outcome_unknown",
          outcomeUnknown: true,
        },
        undefined,
        [{
          decisionId: "dec_prior_1",
          invocationId: "call_prior_reconciled",
          toolName: "edit_file",
          type: "no_effect",
          decidedAt: "2026-12-18T11:59:00.000Z",
          reason: "operator verified untouched",
        }],
      );

      // Seed >64k token history (~74k tokens) including executed, denied, and unknown-outcome mutations (#1508 truth gate)
      const truthHistory: ChatMessage[] = [
        { role: "user", content: "Apply tariff updates across the ledger." },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call_ok_1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "src/applied_tariff.ts", content: "export const v = 1;\n" }) } },
            { id: "call_denied_2", type: "function", function: { name: "edit_file", arguments: JSON.stringify({ path: "src/denied_tariff.ts", old_content: "a", new_content: "b" }) } },
            { id: "call_unknown_3", type: "function", function: { name: "edit_file", arguments: JSON.stringify({ path: "src/uncertain_tariff.ts", old_content: "a", new_content: "b" }) } },
          ],
        },
        { role: "tool", tool_call_id: "call_ok_1", name: "write_file", content: '{"success":true,"path":"src/applied_tariff.ts"}' },
        { role: "tool", tool_call_id: "call_denied_2", name: "edit_file", content: "Error executing edit_file: Error: Execution was rejected by the user." },
        { role: "tool", tool_call_id: "call_unknown_3", name: "edit_file", content: "Error executing edit_file: OUTCOME UNKNOWN: worker exited with EPIPE after dispatch" },
        { role: "assistant", content: "Processed initial tariff batch." },
      ];
      agent.setMessages([...agent.getMessages(), ...truthHistory]);
      seedHistory(agent, 48); // pushes active prompt tokens well above 65,536 (~76k+ tokens)

      const { calculateContextBudget } = await import("../src/tokens.js");
      const beforeTokens = calculateContextBudget(agent.getMessages(), [], 131072).totalActiveTokens;
      assert.ok(beforeTokens > 65536, `expected initial history > 64k tokens, got ${beforeTokens}`);

      const r = await agent.runTurn("Summarize the current tariff posture.");
      assert.equal(r.execution, "COMPLETED");
      assert.equal(r.modelStop, "FINAL_TEXT");
      assert.equal(gw.requests.length, 2, "expected 1 initial 413 and 1 compacted retry");

      // Verify compacted retry prompt tokens respect the 80% fallback target (floor(65536 * 0.80) = 52,428)
      const retryTokens = calculateContextBudget(gw.requests[1].body.messages, gw.requests[1].body.tools ?? [], 65536).totalActiveTokens;
      assert.ok(retryTokens <= 52_428 && retryTokens < 56_000, `expected retry tokens within the 52,428 target, got ${retryTokens}`);

      // Verify #1508 Compaction Truth Gate invariants in outbound retry request
      const notes = parseMemoryNotesFromOutbound(gw.requests[1].body.messages);
      assert.deepEqual(
        notes.filter((n) => n.startsWith("Modified files: ")),
        ["Modified files: src/applied_tariff.ts"],
        "denied and unknown-outcome files must never be promoted to Modified files",
      );
      assert.deepEqual(
        notes.filter((n) => n.startsWith("Uncertain / unverified operations: ")),
        ["Uncertain / unverified operations: edit_file src/uncertain_tariff.ts (outcome unknown — unverified)"],
        "unknown-outcome mutation must remain explicitly marked uncertain",
      );

      // Verify #1512 decisionHistory & unresolvedOperations survived overflow compaction intact
      assert.equal(agent.getUnresolvedOperations().length, 1);
      assert.equal(agent.getUnresolvedOperations()[0].invocationId, "call_prior_unresolved");
      assert.equal(agent.getDecisionHistory().length, 1);
      assert.equal(agent.getDecisionHistory()[0].decisionId, "dec_prior_1");

      // Verify clear TUI/session notice
      assert.ok(
        notices.some((n) => /Context compacted to fit 64k fallback worker; retrying turn/i.test(n)),
        `expected TUI fallback compaction notice, got: ${JSON.stringify(notices)}`,
      );
    });
  });

  test("1b) unrecoverable single-turn overflow (single prompt + reserved output exceeds 64k fallback ceiling) fails immediately without futile retry", async () => {
    const gw = await startGateway(
      () => ({
        kind: "http",
        status: 413,
        body: JSON.stringify({
          error: {
            code: "context_window_exceeded",
            message: "Prompt exceeds fallback worker ceiling",
            available_fallback_context: 65536,
          },
        }),
      }),
      { models: () => [{ id: "m", context_length: 131072 }] },
    );

    await withAgent([gw], fakeClock(), async (agent) => {
      (agent as unknown as { config: { contextLimit?: number } }).config.contextLimit = 131072;
      // Single-turn prompt of ~63.5k BPE tokens: fits 128k primary admission, but even with zero history, prompt + reserved output > 65536
      const hugeSingleTurnPrompt = "analyze ledger row data: " + "alpha beta gamma delta epsilon ".repeat(11500);
      const r = await agent.runTurn(hugeSingleTurnPrompt);
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "INFERENCE_FAILED");
      assert.equal(gw.requests.length, 1, "unrecoverable single-turn overflow must not send a futile retry");
      assert.match(r.inferenceFailure?.message || "", /65536/);
    });
  });

  test("2) repeated overflow after compaction (max_overflow_compaction_retries = 1) fails cleanly after one retry without looping", async () => {
    const gw = await startGateway(
      () => ({
        kind: "http",
        status: 413,
        body: JSON.stringify({
          error: {
            code: "context_window_exceeded",
            message: "Fallback worker rejected prompt: context window exceeded",
            available_fallback_context: 65536,
          },
        }),
      }),
      { models: () => [{ id: "m", context_length: 131072 }] },
    );

    await withAgent([gw], fakeClock(), async (agent) => {
      (agent as unknown as { config: { contextLimit?: number } }).config.contextLimit = 131072;
      seedHistory(agent, 48);
      const r = await agent.runTurn("Continue analysis.");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "INFERENCE_FAILED");
      assert.equal(gw.requests.length, 2, "must attempt at most 1 overflow compaction retry (2 total requests)");
      assert.equal(agent.getHistoryCompleteness().compactions, 1, "must not loop compacting repeatedly");
      assert.match(r.inferenceFailure?.message || "", /CAPACITY_REJECTED/);
    });
  });

  test("3) partial stream already started refuses silent retry and surfaces the error cleanly", async () => {
    const gw = await startGateway(
      () => ({
        kind: "error_frame",
        partialText: "Inspecting tariff table...",
        code: "context_window_exceeded",
        type: "context_length_exceeded",
        message: "Stream aborted: prompt + generation exceeded fallback context window",
        extra: { available_fallback_context: 65536 },
      }),
      { models: () => [{ id: "m", context_length: 131072 }] },
    );

    await withAgent([gw], fakeClock(), async (agent) => {
      (agent as unknown as { config: { contextLimit?: number } }).config.contextLimit = 131072;
      const streamedDeltas: string[] = [];
      const notices: string[] = [];
      agent.setObserver({
        onAssistantDelta: (d) => streamedDeltas.push(d),
        onNotice: (n) => notices.push(n),
      });
      seedHistory(agent, 48);

      const r = await agent.runTurn("Stream analysis.");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "INFERENCE_FAILED");
      assert.ok(streamedDeltas.join("").includes("Inspecting tariff table..."), "partial tokens were emitted before error");
      assert.equal(gw.requests.length, 1, "must NEVER silently auto-retry after partial assistant output started");
      assert.equal(agent.getHistoryCompleteness().compactions, 0, "must not silently compact after partial output");
      assert.equal(notices.some((n) => /retrying turn/i.test(n)), false);
    });
  });

  test("4) overflow on step 2 after a tool execution already ran in the turn refuses silent turn retry", async () => {
    const gw = await startGateway(
      (n) => {
        if (n === 1) {
          return { kind: "tools", calls: [{ name: "read_file", args: { path: "base.txt" } }] };
        }
        return {
          kind: "http",
          status: 413,
          body: JSON.stringify({
            error: {
              code: "context_window_exceeded",
              message: "Fallback worker context window exceeded",
              available_fallback_context: 65536,
            },
          }),
        };
      },
      { models: () => [{ id: "m", context_length: 131072 }] },
    );

    await withAgent([gw], fakeClock(), async (agent) => {
      (agent as unknown as { config: { contextLimit?: number } }).config.contextLimit = 131072;
      seedHistory(agent, 48);
      const r = await agent.runTurn("Read base.txt and continue.");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "INFERENCE_FAILED");
      assert.equal(gw.requests.length, 2, "step 1 tool call + step 2 413 with zero silent retry after tool execution started");
    });
  });

  test("5) output streamed before a recovery wait still blocks later capacity-overflow compaction", async () => {
    const gw = await startGateway(
      (n) => n === 1
        ? { kind: "error_frame", partialText: "Partial answer before the outage", message: "temporary upstream failure" }
        : {
            kind: "http",
            status: 413,
            body: JSON.stringify({
              error: {
                code: "context_window_exceeded",
                message: "Fallback worker context window exceeded",
                available_fallback_context: 65536,
              },
            }),
          },
      { models: () => [{ id: "m", context_length: 131072 }] },
    );

    await withAgent([gw], fakeClock(), async (agent) => {
      (agent as unknown as { config: { contextLimit?: number } }).config.contextLimit = 131072;
      const deltas: string[] = [];
      const notices: string[] = [];
      agent.setObserver({
        onAssistantDelta: (delta) => deltas.push(delta),
        onNotice: (notice) => notices.push(notice),
      });
      seedHistory(agent, 48);
      const r = await agent.runTurn("Continue analysis.");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "INFERENCE_FAILED");
      assert.ok(deltas.join("").includes("Partial answer before the outage"));
      assert.equal(gw.requests.length, 2, "one streamed attempt plus the recovery resubmission; no silent capacity retry after output streamed");
      assert.equal(agent.getHistoryCompleteness().compactions, 0, "must not compact after output had streamed earlier in the turn");
      assert.equal(notices.some((notice) => /retrying turn/i.test(notice)), false);
    });
  });

  test("6) named-window capacity rejection with nothing to compact does not claim a fit or resend the same request", async () => {
    const gw = await startGateway(() => windowRejection(32768), { models: () => [{ id: "m", context_length: 131072 }] });

    await withAgent([gw], fakeClock(), async (agent) => {
      (agent as unknown as { config: { contextLimit?: number } }).config.contextLimit = 131072;
      const notices: string[] = [];
      agent.setObserver({ onNotice: (notice) => notices.push(notice) });
      const r = await agent.runTurn("solve problem");
      assert.equal(r.execution, "FAILED");
      assert.equal(r.reason, "INFERENCE_FAILED");
      assert.equal(gw.requests.length, 1, "an unchanged request must not be resent with a fit notice");
      assert.equal(notices.some((notice) => /Context compacted to fit/i.test(notice)), false);
      assert.match(r.inferenceFailure?.message || "", /Its window is 32768 tokens/);
    });
  });
});

test("DR25 only the worker's explicit window caps one retry and informs final guidance", async () => {
  const observed: number[] = [];
  let limit = () => 0;
  const gw = await startGateway(n => {
    observed.push(limit());
    if (n > 2) return { kind: "text", content: "next turn" };
    return {
      kind: "http", status: 400,
      body: "context length (51000) exceeds the available context size (32,768 tokens)",
    };
  });
  await withAgent([gw], fakeClock(), async agent => {
    limit = () => (agent as unknown as AgentInternals).contextLimit();
    const configured = limit();
    assert.ok(configured > 32768);
    seedHistory(agent, 20);
    const result = await agent.runTurn("continue");
    assert.deepEqual(observed, [configured, 32768]);
    assert.equal(result.execution, "FAILED");
    assert.match(result.inferenceFailure?.message ?? "", /Its window is 32768 tokens/);
    assert.match(result.inferenceFailure?.message ?? "", /Set --context-limit 32768/);
    assert.equal(agent.rejectedContextWindow(), undefined);
    assert.equal(limit(), configured);
    const next = await agent.runTurn("next");
    assert.equal(next.execution, "COMPLETED");
    assert.deepEqual(observed, [configured, 32768, configured]);
  });
});

test("an error frame drains the remaining response before a recovery replay reuses the connection", async () => {
  let requests = 0;
  let abortObserved = false;
  let settleError: (() => void) | undefined;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests++;
      if (requests % 2 === 1) {
        let finished = false;
        abortObserved = false;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ error: { message: "temporary upstream failure" } })}\n\n`);
        const timer = setTimeout(() => {
          if (!res.destroyed) res.end("data: [DONE]\n\n");
        }, 10);
        const settle = () => {
          const resolve = settleError;
          settleError = undefined;
          resolve?.();
        };
        res.on("finish", () => {
          finished = true;
          settle();
        });
        res.on("close", () => {
          clearTimeout(timer);
          if (!finished) abortObserved = true;
          settle();
        });
        return;
      }
      if (abortObserved) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const client = new LocalLlmClient({ model: "m", endpoint: `http://127.0.0.1:${port}/v1`, apiKey: "k" } as any);
  try {
    for (let iteration = 0; iteration < 50; iteration++) {
      const errorSettled = new Promise<void>((resolve) => { settleError = resolve; });
      await assert.rejects(
        client.chatCompletionStream([{ role: "user", content: "hello" }], [], undefined, `error-${iteration}`),
        /temporary upstream failure/,
        `iteration ${iteration}: the injected error frame is the failure`,
      );
      await errorSettled;
      const answer = await client.chatCompletionStream([{ role: "user", content: "again" }], [], undefined, `replay-${iteration}`);
      assert.equal(answer.content, "done", `iteration ${iteration}: the replay completes on the drained connection`);
      assert.equal(abortObserved, false, `iteration ${iteration}: the error frame must not cancel the in-flight response`);
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("an SSE provider error drains the final frame instead of canceling the response body", async () => {
  const encoder = new TextEncoder();
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (pulls === 1) controller.enqueue(encoder.encode('data: {"error":"temporary upstream failure"}\n\n'));
      else {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    readSse(body, (_event, raw) => {
      const payload = JSON.parse(raw);
      if (payload.error) throw new ProviderStreamError(payload.error, undefined, "", false);
    }),
    /temporary upstream failure/,
  );
  assert.equal(pulls, 2, "the response body was read to EOF after the error event");
  assert.equal(cancelled, false, "a provider error does not cancel the connection mid-response");
});

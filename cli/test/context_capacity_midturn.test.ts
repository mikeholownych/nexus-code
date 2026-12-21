/** D4 (continued): admission refused after earlier steps of the turn already ran; see context_capacity.test.ts for the contract. */
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AutonomousAgent, ContextBudgetError } from "../src/agent.js";
import type { HarnessConfig } from "../src/types.js";
import { DEFAULT_RECOVERY_POLICY } from "../src/core/provider_recovery.js";
import { fakeClock, startGateway } from "./helpers/provider_fixture.js";
import { ApplicationCore } from "../src/core/app.js";
import { exitCodeForTurn } from "../src/core/turn.js";
import { gateway, repo, mute, roles } from "./helpers/capacity_fixture.js";

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => fn();

describe("D4 context capacity after earlier steps ran", () => {
  afterEach(() => new Promise((r) => setTimeout(r, 100)));
  test("rejected after earlier steps ran: existing evidence kept, retries stay idempotent, no model call after the block", async () => {
    // A completed earlier turn leaves evidence (suat*). A later turn whose prompt alone exceeds
    // the budget is refused fail-closed before any inference, and retries stay idempotent.
    const gw = await gateway((n) => (n === 1 ? { tool: { name: "read_file", args: { path: "notes.txt" } } } : { text: "unexpected" }));
    const ws = repo({ "notes.txt": "ordinary notes ".repeat(800) });
    const agent = mute(new AutonomousAgent({ endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0, workspace: ws, shell: "bash", contextLimit: 30000 } as unknown as HarnessConfig));
    try {
      const r1 = await quiet(() => agent.runTurn("read the notes file"));
      assert.equal(r1.execution, "COMPLETED");
      assert.equal(gw.requests, 2);
      const kept = roles(agent);
      assert.ok(kept.includes("u") && kept.includes("a") && kept.includes("t"), "user message, assistant tool call and tool evidence are all preserved");
      const huge = "blocking-payload ".repeat(Math.ceil(300_000 / 17)); // ~300k chars exceeds the budget even after the strongest compaction
      for (let i = 0; i < 2; i++) {
        const r = await quiet(() => agent.runTurn(`retry the same objective ${huge}`));
        assert.equal(r.execution, "BLOCKED");
        assert.equal(r.reason, "CONTEXT_CAPACITY_EXCEEDED");
        assert.equal(r.capacity!.modelCalled, false, "the retry itself sent nothing");
        assert.equal(r.capacity!.pendingMessageRetained, false);
        assert.equal(roles(agent), kept, "retry did not append another user message");
      }
      assert.equal(gw.requests, 2, "no request after the completed read turn");
    } finally {
      agent.shutdown(); await gw.close(); fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("recovery admission refusal returns the structured capacity result and keeps prior tool evidence", async () => {
    const gw = await gateway((n) => (n === 1 ? { tool: { name: "read_file", args: { path: "notes.txt" } } } : { text: "unexpected" }));
    const ws = repo({ "notes.txt": "ordinary notes" });
    const agent = mute(new AutonomousAgent({ endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0, workspace: ws, shell: "bash", contextLimit: 30000 } as unknown as HarnessConfig));
    try {
      const internals = agent as unknown as {
        refreshAdmittedRequestForRecovery: (...args: unknown[]) => Promise<unknown>;
      };
      const original = internals.refreshAdmittedRequestForRecovery.bind(agent);
      let refreshCalls = 0;
      internals.refreshAdmittedRequestForRecovery = async (...args: unknown[]) => {
        refreshCalls++;
        if (refreshCalls >= 2) {
          throw new ContextBudgetError(29000, 1000, 1000, 30000, { source: "client_estimate" });
        }
        return original(...args);
      };
      const result = await quiet(() => agent.runTurn("read the notes file"));
      assert.equal(result.execution, "BLOCKED");
      assert.equal(result.reason, "CONTEXT_CAPACITY_EXCEEDED");
      assert.equal(result.capacity?.modelCalled, true);
      assert.equal(result.capacity?.pendingMessageRetained, true);
      assert.ok(roles(agent).includes("u") && roles(agent).includes("a") && roles(agent).includes("t"), "prior conversation and tool evidence stay in history");
      assert.equal(gw.requests, 1, "the refused recovery submission was not sent");
    } finally {
      agent.shutdown(); await gw.close(); fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("capacity refusal after an in-step provider send retains the submission and reports the prior call", async () => {
    for (const [label, reply] of [
      ["partial stream", { kind: "error_frame" as const, partialText: "partial answer before the outage", message: "temporary upstream failure" }],
      ["503", { kind: "http" as const, status: 503, headers: { "retry-after": "1" }, body: JSON.stringify({ error: { code: "capacity_exhausted" } }) }],
    ]) {
      const gw = await startGateway(() => reply);
      const ws = repo();
      const agent = mute(new AutonomousAgent({ endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0, workspace: ws, shell: "bash", approvalMode: "auto", fullAccess: true } as unknown as HarnessConfig));
      try {
        const internals = agent as unknown as {
          recoveryClock: unknown;
          recoveryPolicy: unknown;
          refreshAdmittedRequestForRecovery: (...args: unknown[]) => Promise<unknown>;
        };
        internals.recoveryClock = fakeClock();
        internals.recoveryPolicy = { ...DEFAULT_RECOVERY_POLICY };
        const original = internals.refreshAdmittedRequestForRecovery.bind(agent);
        let refreshCalls = 0;
        internals.refreshAdmittedRequestForRecovery = async (...args: unknown[]) => {
          refreshCalls++;
          if (refreshCalls >= 2) throw new ContextBudgetError(29000, 1000, 1000, 30000, { source: "client_estimate" });
          return original(...args);
        };
        const result = await quiet(() => agent.runTurn("do the work"));
        assert.equal(result.execution, "BLOCKED", `${label}: bounded block`);
        assert.equal(result.reason, "CONTEXT_CAPACITY_EXCEEDED", `${label}: capacity reason`);
        assert.equal(result.capacity?.modelCalled, true, `${label}: prior dispatch is reported`);
        assert.equal(result.capacity?.pendingMessageRetained, true, `${label}: submission retained after send`);
        assert.ok(roles(agent).includes("u"), `${label}: operator message stays in history`);
        assert.equal(gw.requests.length, 1, `${label}: only the first attempt reached the provider`);
      } finally {
        agent.shutdown(); await gw.close(); fs.rmSync(ws, { recursive: true, force: true });
      }
    }
  });
});

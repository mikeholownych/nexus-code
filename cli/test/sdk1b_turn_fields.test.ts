import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SidecarServer } from "../src/sidecar.js";
import { UsageLedger, type InferenceReceipt } from "../src/usage.js";

const report = {
  inputTokens: 100,
  outputTokens: 20,
  costUsd: 0.005,
};

function providerReceipt(requestId: string, usage = report): InferenceReceipt {
  return {
    at: "2026-12-09T00:00:00.000Z",
    requestId,
    role: "agent",
    providerId: "fake-provider",
    selectedModel: "fake-model",
    endpointOrigin: "http://127.0.0.1",
    protocol: "openai-compatible",
    disclosure: "cloud",
    outcome: "completed",
    usage,
    usageConfidence: "provider",
    costConfidence: "provider-reported",
  };
}

function validationReceipt(candidateId: string) {
  return {
    receiptId: "receipt-for-turn",
    candidateId,
    verifierCommand: "npm test",
    exitCode: 0,
    stdoutHash: "a".repeat(64),
    timestamp: "2026-12-09T00:00:00.000Z",
    status: "PASSED" as const,
    materialDependencies: [],
  };
}

async function runSidecarTurn(options: {
  turn: Record<string, any>;
  receipt?: ReturnType<typeof validationReceipt> | null;
  duringTurn?: () => void;
}): Promise<{ events: any[]; server: SidecarServer; cleanup: () => void }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sdk1b-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const events: any[] = [];
  const agent = {
    setApprovalMode() {},
    bindSessionDiff() {},
    setArchiveSink() {},
    setProgressListener() {},
    enterNamedWorktreeBeforeTurn() {},
    setCheckpointReadOnlyFallback() {},
    setObserver() {},
    objectiveDecision() { return { kind: "new", unresolved: 0 }; },
    async runTurn() {
      options.duringTurn?.();
      return options.turn;
    },
    hasUnverifiedChanges() { return false; },
    getMessages() { return []; },
    getCompletionSummary() { return undefined; },
    getObjective() { return undefined; },
    getSandboxDenialEvents() { return []; },
    getApprovalMode() { return "read-only"; },
  };
  const receipt = options.receipt ?? null;
  const app = {
    getConfig() { return { readOnly: true, fullAccess: false, approvalMode: "read-only", workspace: home, maxSteps: 1 }; },
    getAgent() { return agent; },
    getActiveValidationReceipt() { return receipt; },
    getSessionManager() { return { generateSessionId() { return "session-1"; }, getSessionsDir() { return home; } }; },
  };
  const server = new SidecarServer({ app: app as any, write: (line) => events.push(JSON.parse(line)), historyFile: path.join(home, "history") });
  await (server as any).turn("turn-1", "test prompt", "test", "checkpoint", new AbortController().signal, true);
  return {
    events,
    server,
    cleanup() {
      UsageLedger.resetGlobal();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

function verifiedTurn(candidateId: string) {
  return {
    execution: "COMPLETED",
    outcome: "VERIFIED",
    modelStop: "FINAL_TEXT",
    finalOutputComplete: true,
    verification: { status: "PASSED", candidateId, command: "npm test", at: "2026-12-09T00:00:00.000Z" },
    interruption: null,
    inferenceFailure: null,
    steps: { used: 1, max: 1, limitReached: false },
    unverifiedChangesPending: false,
    finishedAt: "2026-12-09T00:00:00.000Z",
  };
}

test("verified turn.result receipt_id matches the receipt command for that same turn", async () => {
  UsageLedger.resetGlobal();
  const candidateId = "candidate-turn-1";
  const result = await runSidecarTurn({ turn: verifiedTurn(candidateId), receipt: validationReceipt(candidateId) });
  try {
    const turnResult = result.events.find((event) => event.type === "turn.result");
    await result.server.handleLine(JSON.stringify({ v: 1, type: "receipt", id: "receipt-query" }));
    const receiptEvent = result.events.find((event) => event.type === "receipt" && event.id === "receipt-query");
    const validation = receiptEvent.sections.find((section: any) => section.title === "Validation receipt");
    assert.equal(turnResult.receipt_id, validation.rows.find(([label]: string[]) => label === "receipt")?.[1]);
    assert.equal(turnResult.receipt_id, "receipt-for-turn");
  } finally {
    result.cleanup();
  }
});

test("turn.result omits receipt_id for unverified, failed, invalidated, or mismatched receipts", async () => {
  const candidateId = "candidate-turn-1";
  const cases = [
    { turn: { ...verifiedTurn(candidateId), outcome: "UNVERIFIED" }, receipt: validationReceipt(candidateId) },
    { turn: { ...verifiedTurn(candidateId), verification: { ...verifiedTurn(candidateId).verification, status: "FAILED" } }, receipt: validationReceipt(candidateId) },
    { turn: verifiedTurn(candidateId), receipt: { ...validationReceipt(candidateId), status: "INVALIDATED" as const, invalidationReason: "candidate changed" } },
    { turn: verifiedTurn(candidateId), receipt: { ...validationReceipt(candidateId), invalidatedAt: "2026-12-09T00:01:00.000Z" } },
    { turn: verifiedTurn(candidateId), receipt: { ...validationReceipt(candidateId), receiptId: "" } },
    { turn: verifiedTurn(candidateId), receipt: validationReceipt("earlier-candidate") },
  ];
  for (const scenario of cases) {
    UsageLedger.resetGlobal();
    const result = await runSidecarTurn(scenario);
    try {
      const turnResult = result.events.find((event) => event.type === "turn.result");
      assert.equal(turnResult.receipt_id, undefined);
    } finally {
      result.cleanup();
    }
  }
});

test("turn.result omits receipt_id when no validation receipt is active", async () => {
  UsageLedger.resetGlobal();
  const result = await runSidecarTurn({ turn: verifiedTurn("candidate-turn-1"), receipt: null });
  try {
    const turnResult = result.events.find((event) => event.type === "turn.result");
    assert.equal(turnResult.receipt_id, undefined);
  } finally {
    result.cleanup();
  }
});

test("turn.result.usage carries the fake provider receipts recorded during that turn", async () => {
  UsageLedger.resetGlobal();
  const result = await runSidecarTurn({
    turn: verifiedTurn("candidate-turn-1"),
    duringTurn() {
      UsageLedger.global().record(providerReceipt("request-1"));
      UsageLedger.global().record(providerReceipt("request-2", { inputTokens: 40, outputTokens: 8, costUsd: 0.002 }));
    },
  });
  try {
    const turnResult = result.events.find((event) => event.type === "turn.result");
    assert.deepEqual(turnResult.usage, {
      inputTokens: 140,
      outputTokens: 28,
      costUsd: 0.007,
    });
  } finally {
    result.cleanup();
  }
});

test("turn.result omits usage if an uncertain request has no usage object", async () => {
  UsageLedger.resetGlobal();
  const result = await runSidecarTurn({
    turn: verifiedTurn("candidate-turn-1"),
    duringTurn() {
      UsageLedger.global().record(providerReceipt("request-provider"));
      UsageLedger.global().record({
        ...providerReceipt("request-uncertain"),
        outcome: "failed",
        usage: undefined,
        usageConfidence: "uncertain",
        costConfidence: "unknown",
      });
    },
  });
  try {
    const turnResult = result.events.find((event) => event.type === "turn.result");
    assert.equal(turnResult.usage, undefined, "an incomplete window must not look like an exact sum");
  } finally {
    result.cleanup();
  }
});

test("turn.result omits costUsd when a provider receipt has unknown cost", async () => {
  UsageLedger.resetGlobal();
  const result = await runSidecarTurn({
    turn: verifiedTurn("candidate-turn-1"),
    duringTurn() {
      UsageLedger.global().record(providerReceipt("request-priced"));
      UsageLedger.global().record({
        ...providerReceipt("request-unpriced", { inputTokens: 40, outputTokens: 8 }),
        costConfidence: "unknown",
      });
    },
  });
  try {
    const turnResult = result.events.find((event) => event.type === "turn.result");
    assert.deepEqual(turnResult.usage, { inputTokens: 140, outputTokens: 28 });
  } finally {
    result.cleanup();
  }
});

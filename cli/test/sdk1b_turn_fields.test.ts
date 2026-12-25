import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer } from "../src/sidecar.js";
import { UsageLedger, type InferenceReceipt } from "../src/usage.js";
import { DEFAULT_CONTINUATION, HarnessConfig } from "../src/types.js";
import { makeHome, makeRepo } from "./helpers/fixtures.js";
import { trackResource } from "./helpers/leak_guard.js";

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
    integratorEventsDropped() { return 0; },
    observeIntegrator() {},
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

async function startUsageGateway(): Promise<{ url: string; readonly requests: number; close: () => Promise<void> }> {
  let requests = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
      return;
    }
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.statusCode = 404;
        res.end("{}");
        return;
      }
      requests++;
      const body = JSON.parse(raw);
      const usage = requests === 1
        ? { prompt_tokens: 11, completion_tokens: 2, cost: 0.001 }
        : { prompt_tokens: 7, completion_tokens: 3, cost: 0.002 };
      const toolCall = {
        id: "fake-update-plan",
        type: "function",
        function: {
          name: "update_plan",
          arguments: JSON.stringify({ phases: [{ name: "phase one", status: "in_progress" }] }),
        },
      };
      const message = requests === 1
        ? { role: "assistant", content: null, tool_calls: [toolCall] }
        : { role: "assistant", content: "Plan updated." };
      if (body.stream) {
        const streamEvent = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";
        const delta = requests === 1
          ? { tool_calls: [{ index: 0, ...toolCall }] }
          : { content: "Plan updated." };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          streamEvent({ id: "fake-" + requests, model: "fake-model", choices: [{ index: 0, delta }] }) +
          streamEvent({ choices: [{ index: 0, delta: {}, finish_reason: requests === 1 ? "tool_calls" : "stop" }] }) +
          streamEvent({ id: "fake-" + requests, model: "fake-model", choices: [], usage }) +
          "data: [DONE]\n\n",
        );
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        id: "fake-" + requests,
        model: "fake-model",
        choices: [{ message, finish_reason: requests === 1 ? "tool_calls" : "stop" }],
        usage,
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const close = async () => new Promise<void>((resolve) => server.close(() => resolve()));
  trackResource("gateway", "SDK-1b fake provider on port " + address.port, () => server.listening, close);
  return { url: "http://127.0.0.1:" + address.port + "/v1", get requests() { return requests; }, close };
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

test("turn.result.usage sums usage recorded by the fake provider client path", async () => {
  UsageLedger.resetGlobal();
  const gateway = await startUsageGateway();
  const repo = makeRepo();
  const home = makeHome();
  const previousHome = process.env.HOME;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousContext = process.env.NODE_TEST_CONTEXT;
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  delete process.env.NODE_TEST_CONTEXT;
  let app: ApplicationCore | undefined;
  let sidecar: SidecarServer | undefined;
  const events: any[] = [];
  try {
    app = new ApplicationCore({
      endpoint: gateway.url,
      model: "fake-model",
      maxSteps: 4,
      temperature: 0,
      workspace: repo,
      shell: "bash",
      approvalMode: "auto",
      fullAccess: true,
      continuation: { ...DEFAULT_CONTINUATION },
    } as HarnessConfig);
    sidecar = new SidecarServer({ app, mode: "auto", write: (line) => events.push(JSON.parse(line)), historyFile: path.join(home, "history") });
    sidecar.start();
    await sidecar.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "fake-provider-turn", text: "Update the plan only; do not change workspace files." }));
    await sidecar.idle();
    const turnResult = events.find((event) => event.type === "turn.result" && event.turn_id === "fake-provider-turn");
    assert.ok(turnResult, "the fake-provider turn must emit turn.result");
    assert.equal(gateway.requests, 2, "both scripted inference requests must reach the fake provider");
    assert.deepEqual(turnResult.usage, { inputTokens: 18, outputTokens: 5, costUsd: 0.003 });
    assert.deepEqual(
      UsageLedger.global().all().map(({ usage }) => usage),
      [
        { inputTokens: 11, outputTokens: 2, costUsd: 0.001 },
        { inputTokens: 7, outputTokens: 3, costUsd: 0.002 },
      ],
      "the sidecar total must equal the two provider receipts recorded by the normal client path",
    );
  } finally {
    if (sidecar) {
      await sidecar.handleLine(JSON.stringify({ v: 1, type: "cancel" }));
      await sidecar.idle();
    }
    app?.shutdown();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    if (previousContext === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = previousContext;
    UsageLedger.resetGlobal();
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

test("turn usage follows async ownership through overlapping work and receipt opt out", async () => {
  const ledger = new UsageLedger();
  const old = process.env.NEXUS_RECEIPTS;
  process.env.NEXUS_RECEIPTS = "0";
  try {
    for (const reverse of [false, true]) {
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const first = ledger.withTurnUsage(async () => {
        if (reverse) await gate;
        ledger.record(providerReceipt("first", { inputTokens: 10, outputTokens: 1, costUsd: 0 }));
        if (!reverse) await gate;
        ledger.record(providerReceipt("delegate", { inputTokens: 2, outputTokens: 1, costUsd: 0 }));
      });
      const second = ledger.withTurnUsage(async () => {
        ledger.record(providerReceipt("second", { inputTokens: 50, outputTokens: 1, costUsd: 0 }));
      });
      ledger.record(providerReceipt("unrelated"));
      release();
      const [a, b] = await Promise.all([first, second]);
      assert.deepEqual(a.receipts.map(r => r.usage?.inputTokens), [10, 2]);
      assert.deepEqual(b.receipts.map(r => r.usage?.inputTokens), [50]);
      assert.ok([...a.receipts, ...b.receipts].every(r => !("requestId" in r)));
    }
    assert.equal(ledger.all().length, 0);
  } finally {
    if (old === undefined) delete process.env.NEXUS_RECEIPTS; else process.env.NEXUS_RECEIPTS = old;
  }
});

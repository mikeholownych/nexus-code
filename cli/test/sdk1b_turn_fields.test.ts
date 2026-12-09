import "./helpers/leak_guard.js";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApplicationCore } from "../src/core/app.js";
import { UsageLedger, type InferenceReceipt, type UsageReport } from "../src/usage.js";
import { SidecarOptions, SidecarServer } from "../src/sidecar.js";
import { sumTurnUsage } from "../src/sidecar.js";
import { slashCatalog } from "../src/slash/catalog.js";
import { startGateway, makeRepo, makeHome, Reply } from "./helpers/fixtures.js";

interface Rig {
  server: SidecarServer;
  events: any[];
  app: ApplicationCore;
  send(msg: Record<string, unknown>): Promise<void>;
}

async function withSidecar(
  script: (n: number) => Reply,
  mode: "auto" | "review",
  fn: (rig: Rig) => Promise<void>,
  setup?: (app: ApplicationCore) => Partial<SidecarOptions>,
): Promise<void> {
  const gw = await startGateway(script);
  const repo = makeRepo();
  const home = makeHome();
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const app = new ApplicationCore({ endpoint: gw.url, model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash", approvalMode: mode, fullAccess: mode === "auto" } as any);
  const events: any[] = [];
  const server = new SidecarServer({ app, mode, write: (line) => events.push(JSON.parse(line)), ...setup?.(app) });
  server.start();
  try {
    await fn({ server, events, app, send: (msg) => server.handleLine(JSON.stringify({ v: 1, ...msg })) });
  } finally {
    await server.handleLine(JSON.stringify({ v: 1, type: "cancel" }));
    await server.idle();
    app.shutdown();
    await gw.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const readOnlyTurn = (n: number): Reply => n === 1
  ? { kind: "tools", calls: [{ name: "list_dir", args: { path: "." } }] }
  : { kind: "text", content: "There is one file." };

/** A minimal cloud receipt whose usage came straight from the provider. */
function providerReceipt(requestId: string, usage: UsageReport): InferenceReceipt {
  return {
    at: "2026-12-09T00:00:00.000Z",
    requestId,
    role: "tool-call",
    providerId: "openrouter",
    selectedModel: "m",
    endpointOrigin: "https://openrouter.example.com",
    protocol: "openai-chat",
    disclosure: "cloud",
    origin_class: "cloud",
    outcome: "completed",
    usage,
    usageConfidence: "provider",
    costConfidence: "provider-reported",
  };
}

/** A receipt whose usage did not come straight from the provider (usageConfidence "uncertain"). */
function uncertainReceipt(requestId: string, usage: UsageReport): InferenceReceipt {
  return { ...providerReceipt(requestId, usage), usageConfidence: "uncertain" };
}

describe("turn.result carries receipt_id and usage (SDK-1b)", () => {
  test("receipt_id is absent when there is no active validation receipt (fail closed)", async () => {
    await withSidecar(readOnlyTurn, "auto", async ({ events, send }) => {
      await send({ type: "prompt.submit", id: "t1", text: "what is here?" });
      await serverIdle(events);
      const result = events.find((e) => e.type === "turn.result");
      assert.ok(result, "a turn.result is emitted");
      assert.equal(result.receipt_id, undefined, "no active receipt means no receipt_id on the wire");
    });
  });

  test("usage is absent when the turn made no provider-reported usage", async () => {
    await withSidecar(readOnlyTurn, "auto", async ({ events, send }) => {
      await send({ type: "prompt.submit", id: "t1", text: "what is here?" });
      await serverIdle(events);
      const result = events.find((e) => e.type === "turn.result");
      assert.ok(result);
      assert.equal(result.usage, undefined, "a local turn with no reported usage carries no usage field");
    });
  });

  test("receipt_id binds to this turn's candidate only, not an earlier receipt", async () => {
    await withSidecar(readOnlyTurn, "auto", async ({ events, app, send }) => {
      // An active receipt that belongs to an earlier turn (candidateId does not match this turn's verification).
      (app.getAgent() as any).activeValidationReceipt = {
        receiptId: "earlier-receipt",
        candidateId: "earlier-candidate",
        verifierCommand: "npm test",
        exitCode: 0,
        stdoutHash: "x",
        timestamp: "2026-12-09T00:00:00.000Z",
        status: "PASSED",
      } as any;
      await send({ type: "prompt.submit", id: "t1", text: "what is here?" });
      await serverIdle(events);
      const result = events.find((e) => e.type === "turn.result");
      assert.ok(result);
      assert.equal(result.receipt_id, undefined, "a receipt bound to another candidate is not attributed to this turn");
    });
  });

  test("receipt_id is absent when the active receipt is FAILED or INVALIDATED (not valid evidence)", async () => {
    await withSidecar(readOnlyTurn, "auto", async ({ events, app, send }) => {
      // An active receipt bound to this turn's candidate but not PASSED must not be reported as receipt_id.
      (app.getAgent() as any).activeValidationReceipt = {
        receiptId: "failed-receipt",
        candidateId: "turn-candidate",
        verifierCommand: "npm test",
        exitCode: 1,
        stdoutHash: "x",
        timestamp: "2026-12-09T00:00:00.000Z",
        status: "FAILED",
      } as any;
      await send({ type: "prompt.submit", id: "t1", text: "what is here?" });
      await serverIdle(events);
      const result = events.find((e) => e.type === "turn.result");
      assert.ok(result);
      assert.equal(result.receipt_id, undefined, "a FAILED/INVALIDATED receipt is not valid evidence for this turn");
    });
  });
});

/** Wait until the sidecar is idle (a turn.result or an error has arrived). */
async function serverIdle(events: any[]): Promise<void> {
  while (!events.some((e) => e.type === "turn.result" || e.type === "error")) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("sumTurnUsage (SDK-1b)", () => {
  test("absent when the window holds no receipts", () => {
    assert.equal(sumTurnUsage([]), undefined);
  });

  test("absent when no receipt in the window reported usage", () => {
    const receipts = [
      { ...providerReceipt("r1", {}), usage: undefined },
      { ...providerReceipt("r2", {}), usage: undefined },
    ];
    assert.equal(sumTurnUsage(receipts), undefined);
  });

  test("sums provider-reported usage across the window", () => {
    const receipts = [
      providerReceipt("r1", { inputTokens: 10, outputTokens: 4, costUsd: 0.001 }),
      providerReceipt("r2", { inputTokens: 5, outputTokens: 6, costUsd: 0.002 }),
    ];
    assert.deepEqual(sumTurnUsage(receipts), { inputTokens: 15, outputTokens: 10, costUsd: 0.003 });
  });

  test("omits usage when any request in the window did not report straight from the provider", () => {
    const receipts = [
      providerReceipt("r1", { inputTokens: 10, costUsd: 0.001 }),
      uncertainReceipt("r2", { outputTokens: 3 }),
    ];
    assert.equal(sumTurnUsage(receipts), undefined);
  });

  test("omits usage when an uncertain-confidence receipt reports no usage (no undercount)", () => {
    // A provider-reported receipt plus an uncertain receipt that contributed no tokens must still be absent:
    // the uncertain request may have had usage that was never observed, so a partial sum must not look exact.
    const receipts = [
      providerReceipt("r1", { inputTokens: 10, costUsd: 0.001 }),
      uncertainReceipt("r2", {}),
    ];
    assert.equal(sumTurnUsage(receipts), undefined);
  });

  test("a local receipt (no usage) does not itself add tokens but still counts as non-provider", () => {
    const receipts = [providerReceipt("r1", { inputTokens: 10 }), uncertainReceipt("r2", {})];
    assert.equal(sumTurnUsage(receipts), undefined);
  });

  test("isolates windows: receipts recorded before the start index are ignored", () => {
    UsageLedger.resetGlobal();
    UsageLedger.global().record(providerReceipt("old", { inputTokens: 999, costUsd: 999 }), "/w");
    UsageLedger.global().record(providerReceipt("new", { inputTokens: 3, costUsd: 0.01 }), "/w");
    const all = UsageLedger.global().all();
    // The ledger holds the old receipt plus the turn window; slicing off the pre-turn prefix leaves the turn's.
    assert.deepEqual(sumTurnUsage(all.slice(1)), { inputTokens: 3, costUsd: 0.01 });
    UsageLedger.resetGlobal();
  });
});

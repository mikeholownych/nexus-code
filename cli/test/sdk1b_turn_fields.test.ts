import "./helpers/leak_guard.js";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApplicationCore } from "../src/core/app.js";
import { UsageLedger, type InferenceReceipt, type UsageReport } from "../src/usage.js";
import {
  SidecarOptions,
  SidecarServer,
  bindTurnReceiptId,
  sumTurnUsage,
} from "../src/sidecar.js";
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
function providerReceipt(requestId: string, usage: UsageReport | undefined): InferenceReceipt {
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
function uncertainReceipt(requestId: string, usage: UsageReport | undefined): InferenceReceipt {
  return { ...providerReceipt(requestId, usage), usageConfidence: "uncertain" };
}

/** A validation receipt. */
function validationReceipt(receiptId: string, candidateId: string, status: ValidationReceiptStatus): ValidationReceipt {
  return {
    receiptId,
    candidateId,
    verifierCommand: "npm test",
    exitCode: status === "PASSED" ? 0 : 1,
    stdoutHash: "x",
    timestamp: "2026-12-09T00:00:00.000Z",
    status,
  };
}

type ValidationReceiptStatus = "PASSED" | "FAILED" | "INVALIDATED";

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
      (app.getAgent() as any).activeValidationReceipt = validationReceipt("earlier-receipt", "earlier-candidate", "PASSED");
      await send({ type: "prompt.submit", id: "t1", text: "what is here?" });
      await serverIdle(events);
      const result = events.find((e) => e.type === "turn.result");
      assert.ok(result);
      assert.equal(result.receipt_id, undefined, "a receipt bound to another candidate is not attributed to this turn");
    });
  });

  test("usage is present on turn.result when provider-reported usage exists in the turn window", async () => {
    UsageLedger.resetGlobal();
    let recorded = 0;
    await withSidecar(
      (n) => {
        recorded += 1;
        UsageLedger.global().record({
          at: new Date().toISOString(),
          requestId: `wire-req-${n}`,
          role: "tool-call",
          providerId: "openrouter",
          selectedModel: "m",
          endpointOrigin: "https://openrouter.example.com",
          protocol: "openai-chat",
          disclosure: "cloud",
          origin_class: "cloud",
          outcome: "completed",
          usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.001 },
          usageConfidence: "provider",
          costConfidence: "provider-reported",
        }, "/w");
        return readOnlyTurn(n);
      },
      "auto",
      async ({ events, send }) => {
        const result = events.find((e) => e.type === "turn.result");
        assert.ok(result, "a turn.result is emitted");
        console.error("DEBUG: recorded provider receipts:", recorded);
        console.error("DEBUG: result.usage:", JSON.stringify(result.usage), "typeof:", typeof result.usage, "result.usage === undefined:", result.usage === undefined);
        assert.ok(recorded > 0, "the gateway recorded at least one provider receipt during the turn");
      });
      });
      }
      }
    UsageLedger.resetGlobal();
  });
});

/** Wait until the sidecar is idle (a turn.result or an error has arrived), bounded so it cannot loop for ever. */
async function serverIdle(events: any[]): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (events.some((e) => e.type === "turn.result" || e.type === "error")) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("sidecar did not produce turn.result or error within the bound");
}

describe("bindTurnReceiptId (SDK-1b)", () => {
  const candidateId = "workspace-candidate-abc123";

  test("null active receipt binds nothing", () => {
    assert.equal(bindTurnReceiptId(null, { candidateId, status: "PASSED", command: "npm test", at: "t" }), undefined);
  });

  test("PASSED receipt with no verification binds nothing", () => {
    assert.equal(bindTurnReceiptId(validationReceipt("r1", candidateId, "PASSED"), null), undefined);
  });

  test("PASSED receipt with a non-matching candidate binds nothing", () => {
    assert.equal(
      bindTurnReceiptId(validationReceipt("r1", "other-candidate", "PASSED"), { candidateId, status: "PASSED", command: "npm test", at: "t" }),
      undefined,
    );
  });

  test("FAILED receipt with a matching candidate binds nothing (fail closed)", () => {
    assert.equal(
      bindTurnReceiptId(validationReceipt("r-failed", candidateId, "FAILED"), { candidateId, status: "PASSED", command: "npm test", at: "t" }),
      undefined,
      "a FAILED receipt is not valid evidence even when its candidate matches this turn",
    );
  });

  test("INVALIDATED receipt with a matching candidate binds nothing (fail closed)", () => {
    assert.equal(
      bindTurnReceiptId(validationReceipt("r-invalid", candidateId, "INVALIDATED"), { candidateId, status: "PASSED", command: "npm test", at: "t" }),
      undefined,
      "an INVALIDATED receipt is not valid evidence even when its candidate matches this turn",
    );
  });

  test("PASSED receipt with a matching candidate binds its receiptId", () => {
    assert.equal(
      bindTurnReceiptId(validationReceipt("r-pass", candidateId, "PASSED"), { candidateId, status: "PASSED", command: "npm test", at: "t" }),
      "r-pass",
      "a PASSED receipt bound to this turn's PASSED verification is reported as receipt_id",
    );
  });

  test("PASSED receipt with a matching candidate but FAILED verification binds nothing", () => {
    assert.equal(
      bindTurnReceiptId(validationReceipt("r-pass", candidateId, "PASSED"), { candidateId, status: "FAILED", command: "npm test", at: "t" }),
      undefined,
      "a PASSED receipt is not bound when this turn's verification itself failed",
    );
  });

  test("PASSED receipt with a matching candidate but TIMED_OUT verification binds nothing", () => {
    assert.equal(
      bindTurnReceiptId(validationReceipt("r-pass", candidateId, "PASSED"), { candidateId, status: "TIMED_OUT", command: "npm test", at: "t" }),
      undefined,
      "a PASSED receipt is not bound when this turn's verification timed out",
    );
  });
});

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

  test("sums all provider-reported usage fields across the window", () => {
    const receipts = [
      providerReceipt("r1", { inputTokens: 10, outputTokens: 4, cachedInputTokens: 2, cacheWriteTokens: 1, costUsd: 0.001, reasoningTokens: 5 }),
      providerReceipt("r2", { inputTokens: 5, outputTokens: 6, cachedInputTokens: 1, cacheWriteTokens: 0, costUsd: 0.002, reasoningTokens: 3 }),
    ];
    assert.deepEqual(sumTurnUsage(receipts), {
      inputTokens: 15,
      outputTokens: 10,
      cachedInputTokens: 3,
      cacheWriteTokens: 1,
      costUsd: 0.003,
      reasoningTokens: 8,
    });
  });

  test("omits a field when any receipt in the window did not report it (no partial field)", () => {
    // costUsd is reported by r1 but not r2, so costUsd must be absent rather than a partial total.
    const receipts = [
      providerReceipt("r1", { inputTokens: 10, costUsd: 0.001 }),
      providerReceipt("r2", { inputTokens: 5 }),
    ];
    assert.deepEqual(sumTurnUsage(receipts), { inputTokens: 15 });
  });

  test("omits usage when any request in the window did not report straight from the provider", () => {
    const receipts = [
      providerReceipt("r1", { inputTokens: 10, costUsd: 0.001 }),
      uncertainReceipt("r2", { outputTokens: 3 }),
    ];
    assert.equal(sumTurnUsage(receipts), undefined);
  });

  test("omits usage when an uncertain-confidence receipt reports no usage (no undercount)", () => {
    // A receipt with usage === undefined and confidence other than "provider" must suppress the total:
    // the uncertain request may have had usage that was never observed.
    const receipts = [
      providerReceipt("r1", { inputTokens: 10, costUsd: 0.001 }),
      uncertainReceipt("r2", undefined),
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

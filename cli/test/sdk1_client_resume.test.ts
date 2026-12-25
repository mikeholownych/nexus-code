import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SidecarClient, type SidecarChild, type SpawnSidecarOptions } from "../src/sidecar_client.js";
import { createNexusClientWithSpawner, NexusClient, NexusClientError } from "../src/nexus_client.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixture(options: { experimental?: boolean; experimentalFeatures?: string[] } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const process_ = new EventEmitter();
  let buffered = "";
  const sent: Record<string, unknown>[] = [];
  const child = {
    pid: 4001,
    stdin,
    stdout,
    stderr,
    kill: () => true,
    once: (name: string, listener: (...args: any[]) => void) => process_.once(name, listener),
  } as unknown as SidecarChild;
  const sidecar = new SidecarClient(child);
  const say = async (event: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify({ v: 1, ...event })}\n`);
    await tick();
  };
  stdin.on("data", (chunk) => {
    buffered += chunk.toString();
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (!line) continue;
      const command = JSON.parse(line) as Record<string, unknown>;
      sent.push(command);
      if (command.type === "initialize") {
        void say({
          type: "initialized",
          id: command.id,
          protocol: 1,
          capabilities: [],
          experimental: command.experimental === true ? (options.experimentalFeatures ?? ["receipt.verify", "session.resume"]) : [],
        });
      }
      if (command.type === "shutdown") setImmediate(() => process_.emit("exit", 0, null));
    }
  });
  const client: NexusClient = createNexusClientWithSpawner(
    { workspace: "/w", ...options },
    async (_spawnOptions: SpawnSidecarOptions) => {
      await say({ type: "hello", protocol: 1, pid: 4001, commands: [] });
      return sidecar;
    },
  );
  return { client, sent, say };
}

const resultEvent = (id: string, extra: Record<string, unknown> = {}) => ({
  type: "turn.result",
  id,
  turn_id: id,
  heading: "Done",
  line: "verified result",
  saved: true,
  model_summary: null,
  turn: { execution: "COMPLETED", outcome: "VERIFIED" },
  ...extra,
});

test("runTask maps receipt_id and usage, and uses null when no receipt was issued", async () => {
  const withFields = fixture();
  await withFields.client.connect();
  const first = withFields.client.runTask("verify this turn");
  await tick();
  const prompt = withFields.sent.find((command) => command.type === "prompt.submit");
  assert.ok(prompt);
  await withFields.say(resultEvent(String(prompt.id), {
    receipt_id: "receipt-7",
    usage: { inputTokens: 12, outputTokens: 5, costUsd: 0.002 },
  }));
  assert.deepEqual(await first, {
    execution: "COMPLETED",
    outcome: "VERIFIED",
    finalResponse: "verified result",
    turnId: prompt.id,
    receiptId: "receipt-7",
    deliverableFiles: [],
    usage: { inputTokens: 12, outputTokens: 5, costUsd: 0.002 },
  });
  await withFields.client.close();

  const withoutReceipt = fixture();
  await withoutReceipt.client.connect();
  const second = withoutReceipt.client.runTask("no receipt");
  await tick();
  const secondPrompt = withoutReceipt.sent.find((command) => command.type === "prompt.submit");
  assert.ok(secondPrompt);
  await withoutReceipt.say(resultEvent(String(secondPrompt.id)));
  const result = await second;
  assert.equal(result.receiptId, null);
  assert.equal("usage" in result, false);
  await withoutReceipt.client.close();
});

test("resumeSession negotiates experimental support and resumes the requested session", async () => {
  const f = fixture({ experimental: true });
  await f.client.connect();
  const initialize = f.sent.find((command) => command.type === "initialize");
  assert.equal(initialize?.experimental, true);

  const resumed = f.client.resumeSession("session-7");
  await tick();
  const request = f.sent.find((command) => command.type === "session.resume");
  assert.deepEqual(request, { v: 1, type: "session.resume", id: request?.id, session: "session-7" });
  await f.say({ type: "session.resumed", id: request?.id, session: "session-7" });
  await resumed;
  assert.equal(f.sent.filter((command) => command.type === "prompt.submit").length, 0);
  await f.client.close();
});

test("resumeSession without experimental negotiation fails closed without sending the command", async () => {
  const f = fixture();
  await f.client.connect();
  assert.equal(f.sent.find((command) => command.type === "initialize")?.experimental, undefined);
  await assert.rejects(f.client.resumeSession("session-7"), (error: unknown) =>
    error instanceof NexusClientError && error.code === "EXPERIMENTAL_DISABLED");
  assert.equal(f.sent.some((command) => command.type === "session.resume"), false);
  await f.client.close();
});

test("resumeSession fails closed when the sidecar does not advertise it", async () => {
  const f = fixture({ experimental: true, experimentalFeatures: ["receipt.verify"] });
  await f.client.connect();
  const pending = f.client.resumeSession("session-7");
  const rejected = assert.rejects(pending, (error: unknown) => error instanceof NexusClientError && error.code === "EXPERIMENTAL_DISABLED");
  await tick();
  const request = f.sent.find((command) => command.type === "session.resume");
  if (request) await f.say({ type: "error", id: request.id, code: "EXPERIMENTAL_DISABLED", message: "not advertised" });
  await rejected;
  assert.equal(request, undefined);
  await f.client.close();
});

test("resumeSession propagates NOT_FOUND and refuses while a turn is active", async () => {
  const f = fixture({ experimental: true });
  await f.client.connect();
  const running = f.client.runTask("active turn");
  await tick();
  const prompt = f.sent.find((command) => command.type === "prompt.submit");
  assert.ok(prompt);
  await assert.rejects(f.client.resumeSession("session-7"), (error: unknown) =>
    error instanceof NexusClientError && error.code === "BUSY");
  assert.equal(f.sent.some((command) => command.type === "session.resume"), false);

  await f.say(resultEvent(String(prompt.id)));
  await running;
  const missing = f.client.resumeSession("unknown-session");
  await tick();
  const request = f.sent.find((command) => command.type === "session.resume");
  assert.ok(request);
  const rejected = assert.rejects(missing, (error: unknown) =>
    error instanceof NexusClientError && error.code === "NOT_FOUND");
  await f.say({ type: "error", id: request.id, code: "NOT_FOUND", message: "Session not found" });
  await rejected;
  await f.client.close();
});

test("receipt returns the sidecar evidence event unchanged and rejects while a turn is active", async () => {
  const f = fixture();
  await f.client.connect();
  const running = f.client.runTask("active turn");
  await tick();
  await assert.rejects(f.client.receipt(), (error: unknown) =>
    error instanceof NexusClientError && error.code === "BUSY");
  assert.equal(f.sent.some((command) => command.type === "receipt"), false);

  const prompt = f.sent.find((command) => command.type === "prompt.submit");
  assert.ok(prompt);
  await f.say(resultEvent(String(prompt.id)));
  await running;

  const read = f.client.receipt();
  await tick();
  const command = f.sent.find((entry) => entry.type === "receipt");
  assert.ok(command);
  const event = { v: 1, type: "receipt", id: command.id, sections: [] };
  await f.say(event);
  assert.deepEqual(await read, event);
  await f.client.close();
});

test("verifyReceiptChain is argumentless, experimental, and returns only the sidecar verdict", async () => {
  const f = fixture({ experimental: true });
  await f.client.connect();
  const pending = f.client.verifyReceiptChain();
  await tick();
  const command = f.sent.find((entry) => entry.type === "receipt.verify");
  assert.ok(command);
  assert.deepEqual(command, { v: 1, type: "receipt.verify", id: command.id });
  const verdict = { status: "intact", records: 0 } as const;
  await f.say({ type: "receipt.verify.result", id: command.id, verdict });
  assert.deepEqual(await pending, verdict);
  await f.client.close();
});

test("verifyReceiptChain fails closed when the sidecar does not advertise it", async () => {
  const f = fixture({ experimental: true, experimentalFeatures: ["session.resume"] });
  await f.client.connect();
  const pending = f.client.verifyReceiptChain();
  const rejected = assert.rejects(pending, (error: unknown) => error instanceof NexusClientError && error.code === "EXPERIMENTAL_DISABLED");
  await tick();
  const request = f.sent.find((command) => command.type === "receipt.verify");
  if (request) await f.say({ type: "error", id: request.id, code: "EXPERIMENTAL_DISABLED", message: "not advertised" });
  await rejected;
  assert.equal(request, undefined);
  await f.client.close();
});

test("verifyReceiptChain fails closed without experimental negotiation and rejects during a turn", async () => {
  const disabled = fixture();
  await disabled.client.connect();
  await assert.rejects(disabled.client.verifyReceiptChain(), (error: unknown) =>
    error instanceof NexusClientError && error.code === "EXPERIMENTAL_DISABLED");
  assert.equal(disabled.sent.some((command) => command.type === "receipt.verify"), false);
  await disabled.client.close();

  const busy = fixture({ experimental: true });
  await busy.client.connect();
  const running = busy.client.runTask("active turn");
  await tick();
  await assert.rejects(busy.client.verifyReceiptChain(), (error: unknown) =>
    error instanceof NexusClientError && error.code === "BUSY");
  assert.equal(busy.sent.some((command) => command.type === "receipt.verify"), false);
  const prompt = busy.sent.find((command) => command.type === "prompt.submit");
  assert.ok(prompt);
  await busy.say(resultEvent(String(prompt.id)));
  await running;
  await busy.client.close();
});

test("resume requires the exact identity and blocks turns until a successful retry", async () => {
  for (const session of [undefined, "other", "wanted-extra"]) {
    const f = fixture({ experimental: true });
    await f.client.connect();
    const pending = f.client.resumeSession("wanted");
    const rejected = assert.rejects(pending, (e: unknown) => e instanceof NexusClientError && e.code === "PROTOCOL_ERROR");
    await tick();
    const request = f.sent.find(c => c.type === "session.resume")!;
    await f.say({ type: "session.resumed", id: request.id, session });
    await rejected;
    await assert.rejects(f.client.runTask("unsafe"), (e: unknown) => e instanceof NexusClientError && e.code === "PROTOCOL_ERROR");
    assert.equal(f.sent.some(c => c.type === "prompt.submit"), false);
    const retry = f.client.resumeSession("wanted");
    await tick();
    const last = f.sent.filter(c => c.type === "session.resume").at(-1)!;
    await f.say({ type: "session.resumed", id: last.id, session: "wanted" });
    await retry;
    await f.client.close();
  }
});

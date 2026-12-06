import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { LocalLlmClient } from "../src/client.js";
import { setOperatorProviders, type WireProtocol } from "../src/providers.js";
import { encodeFrame } from "../src/protocols/aws_eventstream.js";

async function within<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const sse = (data: unknown, event?: string) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
const bedrockFrame = (name: string, payload: unknown) => encodeFrame(
  { ":event-type": name, ":message-type": "event" },
  JSON.stringify(payload),
);

const cancellationFixtures: Array<{ name: string; protocol: WireProtocol; contentType: string; firstChunk: string | Buffer }> = [
  {
    name: "OpenAI Chat Completions",
    protocol: "openai-chat",
    contentType: "text/event-stream",
    firstChunk: sse({ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] }),
  },
  {
    name: "OpenAI Responses",
    protocol: "openai-responses",
    contentType: "text/event-stream",
    firstChunk: sse({ type: "response.output_text.delta", output_index: 0, delta: "partial" }, "response.output_text.delta"),
  },
  {
    name: "Anthropic Messages",
    protocol: "anthropic-messages",
    contentType: "text/event-stream",
    firstChunk: sse({ type: "message_start", message: { id: "m1", model: "cancel-model", usage: { input_tokens: 1, output_tokens: 0 } } }, "message_start")
      + sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start")
      + sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }, "content_block_delta"),
  },
  {
    name: "Gemini GenerateContent",
    protocol: "gemini-generate-content",
    contentType: "text/event-stream",
    firstChunk: sse({ candidates: [{ content: { parts: [{ text: "partial" }] } }] }),
  },
  {
    name: "Bedrock Converse",
    protocol: "bedrock-converse",
    contentType: "application/vnd.amazon.eventstream",
    firstChunk: Buffer.concat([
      bedrockFrame("contentBlockStart", { contentBlockIndex: 0, start: {} }),
      bedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "partial" } }),
    ]),
  },
];

for (const fixture of cancellationFixtures) test(`${fixture.name}: operator cancellation after partial output aborts without replay`, async () => {
  let requests = 0;
  let responseClosedResolve!: () => void;
  const responseClosed = new Promise<void>((resolve) => { responseClosedResolve = resolve; });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests += 1;
      res.writeHead(200, { "content-type": fixture.contentType });
      res.flushHeaders();
      res.on("close", responseClosedResolve);
      res.write(fixture.firstChunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const controller = new AbortController();
  const savedAws = {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    region: process.env.AWS_REGION,
  };
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-cancel-"));
  let tokenResolve!: () => void;
  const tokenReceived = new Promise<void>((resolve) => { tokenResolve = resolve; });

  try {
    if (fixture.protocol === "bedrock-converse") {
      process.env.AWS_ACCESS_KEY_ID = "AKIDCANCELTEST";
      process.env.AWS_SECRET_ACCESS_KEY = "cancel-test-secret";
      process.env.AWS_REGION = "us-east-1";
    }
    setOperatorProviders([{
      id: "cancel-fixture",
      label: "Cancellation fixture",
      protocol: fixture.protocol,
      auth: fixture.protocol === "bedrock-converse" ? "sigv4" : "none",
      baseUrl: `http://127.0.0.1:${address.port}`,
      usage: "native",
      methods: [],
    }]);
    const client = new LocalLlmClient({
      endpoint: `http://127.0.0.1:${address.port}/v1`,
      provider: "cancel-fixture",
      model: "cancel-model",
      workspace,
      maxSteps: 1,
    } as any, { diagnosticHandler: () => {} });
    const completion = client.chatCompletionStream(
      [{ role: "user", content: "stream until cancelled" }],
      [],
      () => tokenResolve(),
      "provider-cancel-conformance",
      controller.signal,
    );
    await within(tokenReceived, 2_000, "stream did not produce its first token");
    controller.abort(new Error("operator cancelled the in-progress turn"));

    await assert.rejects(completion, (error: any) => {
      assert.equal(error.kind, "aborted");
      assert.equal(error.origin, "operator");
      assert.equal(error.requestId, "provider-cancel-conformance");
      assert.equal(error.partialText, "partial");
      return true;
    });
    await within(responseClosed, 2_000, "provider response stayed open after cancellation");
    assert.equal(requests, 1, "a partially delivered provider request must not be replayed");
  } finally {
    controller.abort();
    setOperatorProviders([]);
    for (const [name, value] of [
      ["AWS_ACCESS_KEY_ID", savedAws.accessKeyId],
      ["AWS_SECRET_ACCESS_KEY", savedAws.secretAccessKey],
      ["AWS_REGION", savedAws.region],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

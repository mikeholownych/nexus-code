import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { LocalLlmClient } from "../src/client.js";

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

test("operator cancellation after partial stream output aborts the response without replay", async () => {
  let requests = 0;
  let responseClosedResolve!: () => void;
  const responseClosed = new Promise<void>((resolve) => { responseClosedResolve = resolve; });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] })}\n\n`);
      res.on("close", responseClosedResolve);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const controller = new AbortController();
  let tokenResolve!: () => void;
  const tokenReceived = new Promise<void>((resolve) => { tokenResolve = resolve; });
  const client = new LocalLlmClient({
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    model: "cancel-test",
    workspace: "/tmp",
    maxSteps: 1,
  } as any);

  try {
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
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

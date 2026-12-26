import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { InferenceError, LocalLlmClient } from "../src/client.js";
import { activateInferenceSubmissionAdmissionScope, InferenceAdmissionPersistenceError, withInferenceSubmissionAdmissionScope } from "../src/core/inference_admission.js";
import { newOperation } from "../src/core/operation.js";
import { driveOperation, OperationRunner } from "../src/core/operation_runner.js";
import { OperationStore } from "../src/core/operation_runner_persistence.js";
import { SharedResourceAdmission } from "../src/core/shared_resource_admission.js";
import { staleDriver } from "../src/core/driver_identity.js";
import { setOperatorProviders } from "../src/providers.js";
import { encodeFrame } from "../src/protocols/aws_eventstream.js";
import { expectCode, expectError } from "./helpers/expected_errors.js";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;
interface Seen { id?: string; stream: boolean; url?: string; remotePort?: number }

async function withServer<T>(handler: Handler, fn: (base: string, seen: Seen[]) => Promise<T>): Promise<T> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const authorization = req.headers.authorization ?? "";
      const authenticated = authorization.startsWith("Bearer ") || authorization.startsWith("AWS4-HMAC-SHA256 ");
      if (req.method !== "POST" || !authenticated) {
        res.writeHead(404);
        res.end();
        return;
      }
      seen.push({ id: req.headers["x-request-id"] as string, stream: !!JSON.parse(body || "{}").stream, url: req.url, remotePort: req.socket.remotePort });
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

const client = (base: string, extra: Record<string, unknown> = {}) => new LocalLlmClient({ model: "m", endpoint: base, apiKey: "k", ...extra } as any);
const msgs = [{ role: "user" as const, content: "x" }];
const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const text = (s: string) => frame({ choices: [{ index: 0, delta: { content: s } }] });
const finish = (r = "stop") => frame({ choices: [{ index: 0, delta: {}, finish_reason: r }] });
const sseHead = (res: http.ServerResponse) => res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
function respondToChatRequest(res: http.ServerResponse, body: string, content: string): void {
  if (JSON.parse(body).stream) {
    sseHead(res);
    res.end(text(content) + finish() + "data: [DONE]\n\n");
  } else {
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] }));
  }
}

async function writeSlowly(res: http.ServerResponse, parts: (string | Buffer)[], gapMs: number): Promise<void> {
  for (const p of parts) {
    res.write(p);
    if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
  }
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe("inference transport: success paths", () => {
  test("non-streaming completion", async () => {
    await withServer(
      (_q, res) => res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] })),
      async (base) => assert.equal((await client(base).chatCompletion(msgs, [])).content, "hello"),
    );
  });

  test("SSE split at arbitrary byte boundaries (mid-prefix, mid-JSON, mid-UTF-8, CRLF, heartbeats, event lines) assembles exactly", async () => {
    const wire = Buffer.from(
      ": keepalive\r\n\r\n" +
        "event: message\r\n" + text("héllo ").replace(/\n/g, "\r\n") +
        text("wörld ✓ 日本") +
        ": ping\n\n" +
        finish() +
        "data: [DONE]\n\n",
      "utf8",
    );
    const pieces: Buffer[] = [];
    for (let i = 0; i < wire.length; i += 3) pieces.push(wire.subarray(i, i + 3));
    await withServer(
      (_q, res) => {
        sseHead(res);
        void writeSlowly(res, pieces, 1).then(() => res.end());
      },
      async (base) => {
        const tokens: string[] = [];
        const m = await client(base).chatCompletionStream(msgs, [], (t) => tokens.push(t));
        assert.equal(m.content, "héllo wörld ✓ 日本");
        assert.equal(tokens.join(""), "héllo wörld ✓ 日本");
      },
    );
  });

  test("tool-call argument deltas fragmented across frames and writes assemble into one call", async () => {
    const wire =
      frame({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_file", arguments: "" } }] } }] }) +
      frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] }) +
      frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"AGENTS.md"}' } }] } }] }) +
      finish("tool_calls") + "data: [DONE]\n\n";
    await withServer(
      (_q, res) => {
        sseHead(res);
        void writeSlowly(res, wire.match(/[\s\S]{1,7}/g)!, 0).then(() => res.end());
      },
      async (base) => {
        const m = await client(base).chatCompletionStream(msgs, [], () => {});
        assert.deepEqual(m.tool_calls?.map((t) => [t.id, t.function.name, t.function.arguments]), [["c1", "read_file", '{"path":"AGENTS.md"}']]);
      },
    );
  });

  test("long stream (5000 frames) is received completely", async () => {
    await withServer(
      (_q, res) => {
        sseHead(res);
        let out = "";
        for (let i = 0; i < 5000; i++) out += text("ab");
        res.end(out + finish() + "data: [DONE]\n\n");
      },
      async (base) => assert.equal((await client(base).chatCompletionStream(msgs, [], () => {})).content?.length, 10000),
    );
  });

  test("delayed chunks within the request timeout complete normally", async () => {
    await withServer(
      (_q, res) => {
        sseHead(res);
        void writeSlowly(res, [text("a"), text("b"), text("c"), finish(), "data: [DONE]\n\n"], 150).then(() => res.end());
      },
      async (base) => assert.equal((await client(base).chatCompletionStream(msgs, [], () => {})).content, "abc"),
    );
  });

  test("keep-alive connections are reused for sequential non-streaming requests", async () => {
    await withServer(
      (_q, res) => res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })),
      async (base, seen) => {
        const c = client(base);
        for (let i = 0; i < 6; i++) assert.equal((await c.chatCompletion(msgs, [])).content, "ok");
        assert.equal(seen.length, 6);
        // undici may open a second socket before the first is released back to its pool; it never opens one per request.
        assert.ok(new Set(seen.map((s) => s.remotePort)).size <= 2, JSON.stringify(seen.map((s) => s.remotePort)));
      },
    );
  });

  test("server closing the socket after [DONE] is a clean completion", async () => {
    await withServer(
      (_q, res) => {
        sseHead(res);
        res.write(text("done") + finish() + "data: [DONE]\n\n");
        setTimeout(() => res.socket?.destroy(), 20);
      },
      async (base) => {
        const outcomes: string[] = [];
        await withInferenceSubmissionAdmissionScope(async (scope) => {
          activateInferenceSubmissionAdmissionScope(scope, () => undefined, {
            reserve: () => 1,
            markDispatched: () => {},
            settle: (_reservation, outcome) => outcomes.push(outcome),
          });
          assert.equal((await client(base).chatCompletionStream(msgs, [], () => {})).content, "done");
        });
        assert.deepEqual(outcomes, ["response_received"]);
      },
    );
  });

  test("the request timeout is per request: sequential requests each get a fresh budget", async () => {
    const prev = process.env.LOCAL_LLM_TIMEOUT_MS;
    process.env.LOCAL_LLM_TIMEOUT_MS = "500";
    try {
      await withServer(
        (_q, res) => {
          sseHead(res);
          void writeSlowly(res, [text("x"), finish(), "data: [DONE]\n\n"], 120).then(() => res.end());
        },
        async (base) => {
          const c = client(base);
          const ac = new AbortController();
          for (let i = 0; i < 4; i++) assert.equal((await c.chatCompletionStream(msgs, [], () => {}, `r${i}`, ac.signal)).content, "x");
        },
      );
    } finally {
      if (prev === undefined) delete process.env.LOCAL_LLM_TIMEOUT_MS;
      else process.env.LOCAL_LLM_TIMEOUT_MS = prev;
    }
  });
});

describe("inference transport: failures are classified, keep their cause, and are not resent", () => {
  test("HTTP 400 is a client http_error, not failed over", async () => {
    await withServer(
      (_q, res) => { res.writeHead(400); res.end('{"error":{"message":"bad request"}}'); },
      async (base, seen) => {
        await withServer(
          (_q, res) => res.end("{}"),
          async (backup, backupSeen) => {
            await assert.rejects(() => client(base, { fallbackEndpoints: [backup] }).chatCompletionStream(msgs, [], () => {}), (e: any) =>
              e.kind === "http_error" && e.origin === "client" && e.httpStatus === 400);
            assert.equal(seen.length, 1);
            assert.equal(backupSeen.length, 0);
          },
        );
      },
    );
  });

  test("HTTP 429 is a provider http_error with the status, sent once", async () => {
    await withServer(
      (_q, res) => { res.writeHead(429, { "Retry-After": "3" }); res.end('{"error":{"message":"busy"}}'); },
      async (base, seen) => {
        await assert.rejects(() => client(base).chatCompletionStream(msgs, [], () => {}), (e: any) =>
          e.kind === "http_error" && e.origin === "provider" && e.httpStatus === 429);
        assert.equal(seen.length, 1);
      },
    );
  });

  test("premature termination after partial output is stream_interrupted with its cause, partial text not returned", async () => {
    await withServer(
      (_q, res) => {
        // Force a detectable short body: with a close-delimited/chunked response, both Node 20 and 24
        // expose a peer reset as ordinary EOF and the client correctly reports stream_incomplete.
        res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close", "Content-Length": "1024" });
        res.write(text("partial "));
        setTimeout(() => res.socket?.resetAndDestroy(), 50);
      },
      async (base, seen) => {
        await assert.rejects(() => client(base).chatCompletionStream(msgs, [], () => {}, "rid-pt"), (e: any) => {
          assert.ok(e instanceof InferenceError);
          assert.equal(e.kind, "stream_interrupted");
          assert.equal(e.partialText, "partial ");
          assert.ok(e.transportCause.length > 0, "cause chain preserved");
          assert.deepEqual(e.toFailure().transportCause, e.transportCause);
          return true;
        });
        assert.equal(seen.length, 1);
      },
    );
  });

  test("connection refused is network_error naming ECONNREFUSED; the request is not resent as non-streaming", async () => {
    const port = await freePort();
    const calls: boolean[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((url: any, init: any) => { calls.push(!!JSON.parse(init.body).stream); return realFetch(url, init); }) as any;
    try {
      await assert.rejects(() => client(`http://127.0.0.1:${port}`).chatCompletionStream(msgs, [], () => {}, "rid-cr"), (e: any) => {
        assert.equal(e.kind, "network_error");
        assert.equal(e.origin, "transport");
        assert.equal(e.requestId, "rid-cr");
        assert.equal(e.transportCause[0].code, "ECONNREFUSED");
        assert.equal(e.transportCause[0].syscall, "connect");
        assert.match(e.message, /fetch failed \(cause: ECONNREFUSED/);
        return true;
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(calls, [true], "exactly one streaming attempt, no silent non-streaming resend");
  });

  test("connection accepted then reset before any response (gateway exiting) is network_error with ECONNRESET, sent once", async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((s) => {
      let firstBytes = "";
      s.on("data", (chunk) => {
        firstBytes += chunk.toString("latin1");
        if (firstBytes.startsWith("POST ") && !sockets.includes(s)) sockets.push(s);
      });
      s.on("error", (error) => expectCode(error, "ECONNRESET", "EPIPE"));
      setTimeout(() => s.resetAndDestroy(), 100);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await assert.rejects(() => client(base).chatCompletionStream(msgs, [], () => {}, "rid-rst"), (e: any) => {
        assert.equal(e.kind, "network_error");
        assert.ok(e.transportCause.some((c: any) => c.code === "ECONNRESET" || c.code === "UND_ERR_SOCKET"), JSON.stringify(e.transportCause));
        return true;
      });
      assert.equal(sockets.length, 1, "no second connection for a resend");
    } finally {
      server.close();
    }
  });

  test("operator abort before the response is 'aborted' with no transport cause", async () => {
    await withServer(
      () => {},
      async (base) => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 100);
        await assert.rejects(() => client(base).chatCompletionStream(msgs, [], () => {}, "rid-ab", ac.signal), (e: any) =>
          e.kind === "aborted" && e.origin === "operator" && e.transportCause.length === 0);
      },
    );
  });
});

test("a non-streaming response body timeout is durably unknown after headers arrive", async (t) => {
  const savedTimeout = process.env.LOCAL_LLM_TIMEOUT_MS;
  process.env.LOCAL_LLM_TIMEOUT_MS = "300";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-chat-body-timeout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    await withServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.write('{"choices":');
    }, async (base, seen) => {
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      const state = newOperation(
        "op-chat-body-timeout",
        "Classify an incomplete provider response body",
        [{ id: "unit", prompt: "one bounded request" }],
        [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
        Date.now(),
        { maxInferenceCalls: 1 },
      );
      let failure: unknown;
      const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
        executor: {
          run: async () => {
            try {
              await client(base).chatCompletion(msgs, []);
              return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
            } catch (error) {
              failure = error;
              return { kind: "failed", cause: "EXECUTION_FAILED", reason: "provider response body timed out", question: "The provider response was incomplete.", options: [] };
            }
          },
        },
        persist: (saved) => store.save(saved),
      });
      const result = await runner.run();
      const durable = store.load(state.id);
      assert.ok(failure instanceof InferenceError, "the timeout remains a typed inference failure");
      assert.equal((failure as InferenceError).kind, "timeout");
      assert.notEqual(result.status, "COMPLETE", "headers alone cannot complete an inference step");
      assert.equal(seen.length, 1, "an incomplete response body is not replayed");
      assert.equal(durable.inferenceCalls, 1, "the admitted request remains charged");
      assert.equal(durable.inferenceOutcomeUnknowns, 1, "the incomplete post-dispatch response is durably unknown");
      assert.deepEqual(durable.pendingInferenceCalls, [], "the unknown outcome is settled, not left pending");
    });
  } finally {
    if (savedTimeout === undefined) delete process.env.LOCAL_LLM_TIMEOUT_MS; else process.env.LOCAL_LLM_TIMEOUT_MS = savedTimeout;
  }
});

test("request token counting stops reading a stalled body when its caller cancels", async () => {
  const realFetch = globalThis.fetch;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({ start: (controller) => { bodyController = controller; } }))) as any;
  const abort = new AbortController();
  try {
    const pending = client("http://127.0.0.1:1/v1").countRequestTokens(msgs, [], "token-count-cancel", abort.signal);
    setTimeout(() => abort.abort(new Error("operator cancelled token counting")), 20);
    const outcome = await Promise.race([
      pending.then((value) => ({ kind: "resolved" as const, value }), (error) => ({ kind: "rejected" as const, error })),
      new Promise<{ kind: "hung" }>((resolve) => setTimeout(() => resolve({ kind: "hung" }), 250)),
    ]);
    assert.notEqual(outcome.kind, "hung", "a stalled metadata response must not outlive caller cancellation");
    assert.equal(outcome.kind, "rejected");
    if (outcome.kind === "rejected") assert.equal((outcome.error as any).kind, "aborted");
  } finally {
    bodyController?.error(new Error("test cleanup"));
    globalThis.fetch = realFetch;
  }
});

test("embedding response body reads stop at the metadata deadline", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = AbortSignal.timeout;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let status = 200;
  globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({ start: (controller) => { bodyController = controller; } }), { status })) as any;
  AbortSignal.timeout = ((ms: number) => realTimeout.call(AbortSignal, Math.min(ms, 20))) as typeof AbortSignal.timeout;
  try {
    for (status of [200, 503]) {
      bodyController = undefined;
      const pending = client("http://127.0.0.1:1/v1").generateEmbedding("small test input");
      const outcome = await Promise.race([
        pending.then((value) => ({ kind: "resolved" as const, value }), (error) => ({ kind: "rejected" as const, error })),
        new Promise<{ kind: "hung" }>((resolve) => setTimeout(() => resolve({ kind: "hung" }), 250)),
      ]);
      assert.notEqual(outcome.kind, "hung", `HTTP ${status}: a stalled embedding body must not outlive the metadata deadline`);
      assert.equal(outcome.kind, "rejected", `HTTP ${status}: incomplete embedding responses cannot succeed`);
      bodyController?.error(new Error("test cleanup"));
    }
  } finally {
    globalThis.fetch = realFetch;
    AbortSignal.timeout = realTimeout;
  }
});

test("native non-streaming response body timeouts are durably unknown across supported adapters", async (t) => {
  const savedTimeout = process.env.LOCAL_LLM_TIMEOUT_MS;
  const savedAws = {
    id: process.env.AWS_ACCESS_KEY_ID,
    key: process.env.AWS_SECRET_ACCESS_KEY,
    region: process.env.AWS_REGION,
  };
  process.env.LOCAL_LLM_TIMEOUT_MS = "300";
  process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
  process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
  process.env.AWS_REGION = "us-east-1";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-native-body-timeout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const adapters = [
      { id: "timeout-openai-responses", protocol: "openai-responses", auth: "bearer" },
      { id: "timeout-anthropic-messages", protocol: "anthropic-messages", auth: "bearer" },
      { id: "timeout-gemini", protocol: "gemini-generate-content", auth: "bearer" },
      { id: "timeout-bedrock-native", protocol: "bedrock-converse", auth: "sigv4" },
    ] as const;
    await withServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.write('{"partial":');
    }, async (base, seen) => {
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      for (const [index, adapter] of adapters.entries()) {
        setOperatorProviders([{
          id: adapter.id,
          label: `${adapter.protocol} timeout fixture`,
          protocol: adapter.protocol,
          auth: adapter.auth,
          baseUrl: base,
          usage: "native",
          methods: [],
        }]);
        const state = newOperation(
          `op-native-body-timeout-${index}`,
          `Classify an incomplete ${adapter.protocol} response body`,
          [{ id: "unit", prompt: "one bounded request" }],
          [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
          Date.now(),
          { maxInferenceCalls: 1 },
        );
        let failure: unknown;
        const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
          executor: {
            run: async () => {
              try {
                await client(base, { provider: adapter.id, apiKey: "fixture-key" }).chatCompletion(msgs, []);
                return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
              } catch (error) {
                failure = error;
                return { kind: "failed", cause: "EXECUTION_FAILED", reason: "native provider response body timed out", question: "The native provider response was incomplete.", options: [] };
              }
            },
          },
          persist: (saved) => store.save(saved),
        });
        const requestCount = seen.length;
        const result = await runner.run();
        const durable = store.load(state.id);
        assert.ok(failure instanceof InferenceError, `${adapter.protocol}: timeout remains a typed inference failure`);
        assert.equal((failure as InferenceError).kind, "timeout", `${adapter.protocol}: partial body ends in timeout`);
        assert.equal((failure as InferenceError).execution, "UNKNOWN", `${adapter.protocol}: post-dispatch outcome is unknown`);
        assert.notEqual(result.status, "COMPLETE", `${adapter.protocol}: headers alone cannot complete an inference step`);
        assert.equal(seen.length - requestCount, 1, `${adapter.protocol}: incomplete response is not replayed`);
        assert.equal(durable.inferenceCalls, 1, `${adapter.protocol}: admitted request remains charged`);
        assert.equal(durable.inferenceOutcomeUnknowns, 1, `${adapter.protocol}: incomplete post-dispatch response is durably unknown`);
        assert.deepEqual(durable.pendingInferenceCalls, [], `${adapter.protocol}: unknown outcome is settled, not left pending`);
      }
      setOperatorProviders([]);
    });
  } finally {
    setOperatorProviders([]);
    if (savedTimeout === undefined) delete process.env.LOCAL_LLM_TIMEOUT_MS; else process.env.LOCAL_LLM_TIMEOUT_MS = savedTimeout;
    if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
    if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
    if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
  }
});

test("malformed native non-streaming HTTP 200 bodies stay incomplete and durably unknown", async (t) => {
  const savedAws = {
    id: process.env.AWS_ACCESS_KEY_ID,
    key: process.env.AWS_SECRET_ACCESS_KEY,
    region: process.env.AWS_REGION,
  };
  process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
  process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
  process.env.AWS_REGION = "us-east-1";
  const adapters = [
    { id: "malformed-openai-responses", protocol: "openai-responses", auth: "bearer" },
    { id: "malformed-anthropic-messages", protocol: "anthropic-messages", auth: "bearer" },
    { id: "malformed-gemini", protocol: "gemini-generate-content", auth: "bearer" },
    { id: "malformed-bedrock", protocol: "bedrock-converse", auth: "sigv4" },
  ] as const;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-native-malformed-body-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    await withServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end("{not valid JSON");
    }, async (base, seen) => {
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      for (const [index, adapter] of adapters.entries()) {
        setOperatorProviders([{
          id: adapter.id,
          label: `${adapter.protocol} malformed-response fixture`,
          protocol: adapter.protocol,
          auth: adapter.auth,
          baseUrl: base,
          usage: "native",
          methods: [],
        }]);
        const state = newOperation(
          `op-native-malformed-body-${index}`,
          `Reject malformed ${adapter.protocol} response JSON`,
          [{ id: "unit", prompt: "one bounded request" }],
          [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
          Date.now(),
          { maxInferenceCalls: 1 },
        );
        let failure: unknown;
        const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
          executor: {
            run: async () => {
              try {
                const response = await client(base, { provider: adapter.id, apiKey: "fixture-key" }).chatCompletion(msgs, []);
                return { kind: "completed", summary: response.content ?? "", outcome: "NOT_REQUIRED" };
              } catch (error) {
                failure = error;
                return { kind: "failed", cause: "EXECUTION_FAILED", reason: "native provider returned malformed JSON", question: "The provider response could not be parsed.", options: [] };
              }
            },
          },
          persist: (saved) => store.save(saved),
        });
        const before = seen.length;
        const result = await runner.run();
        const durable = store.load(state.id);
        assert.ok(failure instanceof InferenceError, `${adapter.protocol}: malformed body remains typed`);
        assert.equal((failure as InferenceError).kind, "malformed_event", `${adapter.protocol}: invalid JSON is provider output failure`);
        assert.equal((failure as InferenceError).execution, "UNKNOWN", `${adapter.protocol}: provider execution outcome is unknown`);
        assert.equal((failure as InferenceError).failoverEligible, false, `${adapter.protocol}: malformed output is not replayed`);
        assert.notEqual(result.status, "COMPLETE", `${adapter.protocol}: malformed output cannot complete the operation`);
        assert.equal(seen.length - before, 1, `${adapter.protocol}: exactly one provider request is sent`);
        assert.equal(durable.inferenceCalls, 1, `${adapter.protocol}: admitted submission remains charged`);
        assert.equal(durable.inferenceOutcomeUnknowns, 1, `${adapter.protocol}: malformed response is durably unknown`);
        assert.deepEqual(durable.pendingInferenceCalls, [], `${adapter.protocol}: no reservation remains pending`);
      }
    });
  } finally {
    setOperatorProviders([]);
    if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
    if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
    if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
  }
});

test("native malformed-response settlement stays pending until recovery after persistence failure", async (t) => {
  const savedAws = {
    id: process.env.AWS_ACCESS_KEY_ID,
    key: process.env.AWS_SECRET_ACCESS_KEY,
    region: process.env.AWS_REGION,
  };
  process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
  process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
  process.env.AWS_REGION = "us-east-1";
  const adapters = [
    { id: "settlement-openai-responses", protocol: "openai-responses", auth: "bearer" },
    { id: "settlement-anthropic-messages", protocol: "anthropic-messages", auth: "bearer" },
    { id: "settlement-gemini", protocol: "gemini-generate-content", auth: "bearer" },
    { id: "settlement-bedrock", protocol: "bedrock-converse", auth: "sigv4" },
  ] as const;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-native-malformed-settlement-fail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let providerResponded = false;
  try {
    await withServer((_req, res) => {
      providerResponded = true;
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end("{not valid JSON");
    }, async (primary, primarySeen) => {
      await withServer((_req, res, body) => {
        respondToChatRequest(res, body, "fallback must not receive an unsettled request");
      }, async (fallback, fallbackSeen) => {
        const workspace = path.join(root, "workspace");
        const stateDir = path.join(root, "state");
        const home = path.join(root, "home");
        fs.mkdirSync(workspace);
        fs.mkdirSync(home);
        const store = new OperationStore(workspace, stateDir, home);

        for (const [index, adapter] of adapters.entries()) {
          providerResponded = false;
          setOperatorProviders([{
            id: adapter.id,
            label: `${adapter.protocol} malformed-settlement fixture`,
            protocol: adapter.protocol,
            auth: adapter.auth,
            baseUrl: primary,
            usage: "native",
            methods: [],
          }]);
          const state = newOperation(
            `op-native-malformed-settlement-${index}`,
            `Keep malformed ${adapter.protocol} response settlement recoverable`,
            [{ id: "unit", prompt: "one bounded request" }],
            [{ id: "provider", provider: "https://provider.invalid", endpoint: primary, model: "m", capabilities: ["tools"], rank: 0 }],
            Date.now(),
            { maxInferenceCalls: 1 },
          );
          store.save(state);
          let settlementFailureInjected = false;
          const primaryStart = primarySeen.length;
          const fallbackStart = fallbackSeen.length;
          const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
            executor: {
              run: async () => {
                try {
                  const response = await client(primary, {
                    provider: adapter.id,
                    apiKey: "fixture-key",
                    fallbackEndpoints: [fallback],
                  }).chatCompletion(msgs, []);
                  return { kind: "completed", summary: response.content ?? "", outcome: "NOT_REQUIRED" };
                } catch (error) {
                  if (error instanceof InferenceAdmissionPersistenceError) throw error;
                  if (error instanceof InferenceError) {
                    return { kind: "failed", cause: "EXECUTION_FAILED", reason: "native provider returned malformed JSON", question: "The provider response could not be parsed.", options: [] };
                  }
                  throw error;
                }
              },
            },
            persist: (saved) => {
              if (!settlementFailureInjected && providerResponded && saved.inferenceCalls === 1 && saved.pendingInferenceCalls?.length === 0) {
                settlementFailureInjected = true;
                throw new Error(`injected ${adapter.protocol} malformed-response settlement persistence failure`);
              }
              store.save(saved);
            },
          });

          const result = await runner.run();
          assert.equal(settlementFailureInjected, true, `${adapter.protocol}: settlement save failure was injected`);
          assert.equal(primarySeen.length - primaryStart, 1, `${adapter.protocol}: the malformed provider response was received once`);
          assert.equal(fallbackSeen.length - fallbackStart, 0, `${adapter.protocol}: uncertain response settlement cannot fail over`);
          assert.notEqual(result.status, "COMPLETE", `${adapter.protocol}: failed settlement cannot complete the operation`);
          const durable = store.load(state.id);
          assert.equal(durable.inferenceCalls, 1, `${adapter.protocol}: the dispatched request remains charged`);
          assert.deepEqual(durable.pendingInferenceCalls, [1], `${adapter.protocol}: the failed settlement keeps the durable dispatch marker`);
          assert.equal(durable.inferenceOutcomeUnknowns, 0, `${adapter.protocol}: uncertainty is not claimed before its persistence succeeds`);
          assert.equal(durable.status, "PAUSED", `${adapter.protocol}: the failed settlement pauses the operation`);

          let executorCalled = false;
          let prepared = false;
          const recovered = await driveOperation(durable, {
            store,
            entry: "existing",
            resumeAfterDecision: true,
            executor: { run: async () => { executorCalled = true; throw new Error("recovery must not replay the native provider request"); } },
            prepare: () => { prepared = true; throw new Error("recovery must reconcile before preparing the unit"); },
          });
          assert.equal(executorCalled, false, `${adapter.protocol}: recovery reconciles before execution`);
          assert.equal(prepared, false, `${adapter.protocol}: recovery does not prepare before reconciliation`);
          assert.equal(recovered.inferenceCalls, 1, `${adapter.protocol}: recovery keeps the request charged`);
          assert.equal(recovered.inferenceOutcomeUnknowns, 1, `${adapter.protocol}: recovery records the unknown outcome`);
          assert.deepEqual(recovered.pendingInferenceCalls, [], `${adapter.protocol}: recovery clears pending only after recording unknown`);
          assert.notEqual(recovered.status, "COMPLETE", `${adapter.protocol}: recovery cannot convert the malformed result into success`);
          assert.equal(primarySeen.length - primaryStart, 1, `${adapter.protocol}: recovery sends no duplicate provider request`);
        }
      });
    });
  } finally {
    setOperatorProviders([]);
    if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
    if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
    if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
  }
});

test("HTTP failure settlement follows provider execution classification across chat and native paths", async (t) => {
  const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
  process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
  process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
  process.env.AWS_REGION = "us-east-1";
  const modes = ["chat", "chat-stream", "native", "native-stream"] as const;
  try {
    for (const mode of modes) for (const { status, expectedExecution, expectedUnknowns } of [
      { status: 400, expectedExecution: "NOT_EXECUTED", expectedUnknowns: 0 },
      { status: 429, expectedExecution: "NOT_EXECUTED", expectedUnknowns: 0 },
      { status: 500, expectedExecution: "UNKNOWN", expectedUnknowns: 1 },
    ] as const) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `nexus-${mode}-http-${status}-`));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      await withServer((_req, res) => {
        res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ error: { message: "fixture rejection" } }));
      }, async (base, seen) => {
        if (mode.startsWith("native")) {
          setOperatorProviders([{ id: "bedrock-status", label: "Bedrock status fixture", protocol: "bedrock-converse", auth: "sigv4", baseUrl: base, usage: "native", methods: [] }]);
        }
        const workspace = path.join(root, "workspace");
        const stateDir = path.join(root, "state");
        const home = path.join(root, "home");
        fs.mkdirSync(workspace);
        fs.mkdirSync(home);
        const store = new OperationStore(workspace, stateDir, home);
        const state = newOperation(
          `op-${mode}-http-${status}`,
          "Classify an HTTP provider failure",
          [{ id: "unit", prompt: "one bounded request" }],
          [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
          Date.now(),
          { maxInferenceCalls: 1 },
        );
        let failure: unknown;
        const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
          executor: {
            run: async () => {
              try {
                const llm = client(base, mode.startsWith("native") ? { provider: "bedrock-status" } : {});
                if (mode.endsWith("stream")) await llm.chatCompletionStream(msgs, [], () => {});
                else await llm.chatCompletion(msgs, []);
                return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
              } catch (error) {
                failure = error;
                return { kind: "failed", cause: "EXECUTION_FAILED", reason: "provider returned an HTTP error", question: "The provider rejected or failed the request.", options: [] };
              }
            },
          },
          persist: (saved) => store.save(saved),
        });
        const result = await runner.run();
        const durable = store.load(state.id);
        assert.ok(failure instanceof InferenceError, `${mode} HTTP ${status} should remain a typed inference failure`);
        assert.equal((failure as InferenceError).execution, expectedExecution);
        assert.notEqual(result.status, "COMPLETE");
        assert.equal(seen.length, 1, `${mode} HTTP ${status} must not trigger replay`);
        assert.equal(durable.inferenceCalls, 1, `${mode} HTTP ${status} keeps the conservative admission charge`);
        assert.equal(durable.inferenceOutcomeUnknowns, expectedUnknowns, `${mode} HTTP ${status} settlement follows its execution classification`);
        assert.deepEqual(durable.pendingInferenceCalls, []);
        setOperatorProviders([]);
      });
    }
  } finally {
    setOperatorProviders([]);
    if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
    if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
    if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
  }
});

test("a local chat endpoint finish_reason=error cannot complete a durable operation", async (t) => {
  for (const streaming of [false, true]) {
    const mode = streaming ? "stream" : "chat";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `nexus-local-finish-error-${mode}-`));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    await withServer((_req, res, body) => {
      if (JSON.parse(body).stream) {
        sseHead(res);
        res.end(frame({ choices: [{ index: 0, delta: { content: "backend failed" }, finish_reason: "error" }] }) + "data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "backend failed" }, finish_reason: "error" }] }));
      }
    }, async (base, seen) => {
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      const state = newOperation(
        `op-local-finish-error-${mode}`,
        "Reject a provider-reported failed completion",
        [{ id: "unit", prompt: "one bounded request" }],
        [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
        Date.now(),
        { maxInferenceCalls: 1 },
      );
      let failure: unknown;
      const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
        executor: {
          run: async () => {
            try {
              const llm = client(base);
              if (streaming) await llm.chatCompletionStream(msgs, [], () => {});
              else await llm.chatCompletion(msgs, []);
              return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
            } catch (error) {
              failure = error;
              return { kind: "failed", cause: "EXECUTION_FAILED", reason: "provider returned finish_reason=error", question: "The provider reported a failed completion.", options: [] };
            }
          },
        },
        persist: (saved) => store.save(saved),
      });
      const result = await runner.run();
      const durable = store.load(state.id);
      assert.ok(failure instanceof InferenceError, "the provider failure must remain typed");
      assert.equal((failure as InferenceError).kind, "provider_error_frame");
      assert.notEqual(result.status, "COMPLETE", "a provider-reported error is not a successful answer");
      assert.equal(seen.length, 1, "the completed error response is not replayed");
      assert.equal(durable.inferenceCalls, 1, "the admitted request remains charged");
      assert.equal(durable.inferenceOutcomeUnknowns, 0, "a complete provider error response is not an unknown transport outcome");
      assert.deepEqual(durable.pendingInferenceCalls, []);
    });
  }
});

test("DNS failures settle as NOT_EXECUTED in chat, stream, and native dispatch", async (t) => {
  // RFC 2606 reserves .invalid, so these requests cannot reach a provider even when external DNS is enabled.
  const endpoint = "https://nexus-v132-dns-probe.invalid/v1";
  const resource = {
    id: "dns-provider",
    provider: endpoint,
    endpoint,
    model: "m",
    capabilities: ["tools"],
    rank: 0,
  };
  const run = async (id: string, request: () => Promise<unknown>) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dns-admission-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workspace = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    fs.mkdirSync(workspace);
    fs.mkdirSync(home);
    const store = new OperationStore(workspace, stateDir, home);
    const state = newOperation(`op-${id}`, "Classify provider DNS failures", [{ id: "unit", prompt: "one bounded request" }], [resource], Date.now(), { maxInferenceCalls: 1 });
    let failure: unknown;
    const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
      executor: {
        run: async () => {
          try {
            await request();
            return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
          } catch (error) {
            failure = error;
            throw error;
          }
        },
      },
      persist: (saved) => store.save(saved),
    });
    await runner.run();
    const durable = store.load(state.id);
    assert.ok(failure instanceof InferenceError, `${id} should preserve a typed transport failure`);
    assert.equal((failure as InferenceError).execution, "NOT_EXECUTED", `${id} should prove DNS failed before dispatch`);
    assert.equal(durable.inferenceCalls, 1, `${id} keeps the conservative admission charge`);
    assert.equal(durable.inferenceOutcomeUnknowns, 0, `${id} must not create a false unknown outcome`);
    assert.deepEqual(durable.pendingInferenceCalls, [], `${id} must settle the pending reservation`);
  };

  await run("dns-chat", () => client(endpoint).chatCompletion(msgs, []));
  await run("dns-stream", () => client(endpoint).chatCompletionStream(msgs, [], () => {}));

  const saved = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
  process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
  process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
  process.env.AWS_REGION = "us-east-1";
  setOperatorProviders([{ id: "bedrock-dns", label: "Bedrock DNS fixture", protocol: "bedrock-converse", auth: "sigv4", baseUrl: endpoint, usage: "native", methods: [] }]);
  try {
    await run("dns-native", () => client(endpoint, { provider: "bedrock-dns" }).chatCompletionStream(msgs, [], () => {}));
  } finally {
    setOperatorProviders([]);
    for (const [key, value] of [["AWS_ACCESS_KEY_ID", saved.id], ["AWS_SECRET_ACCESS_KEY", saved.key], ["AWS_REGION", saved.region]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

const haveOpenssl = spawnSync("openssl", ["version"]).status === 0;

describe("inference transport: TLS with a private trust root", { skip: !haveOpenssl && "openssl not available" }, () => {
  let dir = "";
  let server: https.Server;
  let base = "";
  let receivedHttpRequests = 0;

  test("setup: private CA, server certificate for 127.0.0.1, HTTPS SSE server", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tls-"));
    const o = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
    o(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=Nexus Test Root", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"]);
    o(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=127.0.0.1"]);
    fs.writeFileSync(path.join(dir, "ext.cnf"), "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
    o(["x509", "-req", "-in", "srv.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.crt", "-days", "2", "-extfile", "ext.cnf"]);
    server = https.createServer({ key: fs.readFileSync(path.join(dir, "srv.key")), cert: fs.readFileSync(path.join(dir, "srv.crt")) }, (req, res) => {
      receivedHttpRequests++;
      req.resume();
      req.on("end", () => {
        if (req.method === "GET" && req.url?.endsWith("/models")) {
          res.end(JSON.stringify({ data: [{ id: "m" }] }));
        } else {
          sseHead(res);
          res.end(text("over tls") + finish() + "data: [DONE]\n\n");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  test("ACC-INF-09: certificate from an untrusted root is rejected as PERMANENT_FAILURE with NODE_EXTRA_CA_CERTS hint and is not retried", async () => {
    const { ProviderRecoveryController, DEFAULT_RECOVERY_POLICY } = await import("../src/core/provider_recovery.js");
    const { fakeClock } = await import("./helpers/provider_fixture.js");
    const clock = fakeClock();
    let attempts = 0;
    const controller = new ProviderRecoveryController(DEFAULT_RECOVERY_POLICY, clock, 1);
    await assert.rejects(
      () =>
        controller.run("rid-tls", {
          submit: async () => {
            attempts++;
            return client(base).chatCompletionStream(msgs, [], () => {});
          },
          probe: async () => ({ available: true, condition: "AVAILABLE" }),
          classify: (e: any) => (typeof e?.toFailure === "function" ? e.toFailure() : null),
          newRequestId: () => "rid-tls-2",
        }),
      (e: any) => {
        assert.equal(e.kind, "network_error");
        assert.equal(e.condition, "PERMANENT_FAILURE");
        assert.equal(e.execution, "NOT_EXECUTED");
        assert.match(e.message, /NODE_EXTRA_CA_CERTS/);
        assert.match(e.message, /config\.env/);
        assert.ok(e.transportCause.some((c: any) => /CERT|SIGNATURE|ISSUER/.test(c.code ?? "")), JSON.stringify(e.transportCause));
        return true;
      },
    );
    assert.equal(attempts, 1, "TLS verification failure must not be retried");
    assert.equal(controller.record?.state, "NOT_RECOVERABLE");
  });

  test("typed TLS NOT_EXECUTED failures do not become durable unknowns in chat, stream, or native dispatch", async (t) => {
    const resource = {
      id: "tls-provider",
      provider: "https://127.0.0.1",
      endpoint: base,
      model: "m",
      capabilities: ["tools"],
      rank: 0,
    };
    const assertNoUnknown = async (id: string, request: () => Promise<unknown>) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tls-admission-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      const state = newOperation(
        `op-${id}`,
        "Classify provider transport outcomes",
        [{ id: "unit", prompt: "one bounded request" }],
        [resource],
        Date.now(),
        { maxInferenceCalls: 1 },
      );
      const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
        executor: {
          run: async () => {
            await request();
            return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
          },
        },
        persist: (saved) => store.save(saved),
      });
      const result = await runner.run();
      const durable = store.load(state.id);
      return {
        id,
        calls: durable.inferenceCalls,
        unknowns: durable.inferenceOutcomeUnknowns,
        pending: durable.pendingInferenceCalls,
      };
    };

    const outcomes = [];
    outcomes.push(await assertNoUnknown("tls-chat", () => client(base).chatCompletion(msgs, [])));
    outcomes.push(await assertNoUnknown("tls-stream", () => client(base).chatCompletionStream(msgs, [], () => {})));

    const saved = {
      id: process.env.AWS_ACCESS_KEY_ID,
      key: process.env.AWS_SECRET_ACCESS_KEY,
      region: process.env.AWS_REGION,
    };
    process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
    process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
    process.env.AWS_REGION = "us-east-1";
    setOperatorProviders([{ id: "bedrock", label: "Bedrock", protocol: "bedrock-converse", auth: "sigv4", baseUrl: base, usage: "native", methods: [] }]);
    try {
      const native = client(base, { provider: "bedrock" });
      outcomes.push(await assertNoUnknown("tls-native", () => native.chatCompletionStream(msgs, [], () => {})));
    } finally {
      setOperatorProviders([]);
      for (const [key, value] of [["AWS_ACCESS_KEY_ID", saved.id], ["AWS_SECRET_ACCESS_KEY", saved.key], ["AWS_REGION", saved.region]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    assert.deepEqual(outcomes, ["tls-chat", "tls-stream", "tls-native"].map((id) => ({
      id,
      calls: 1,
      unknowns: 0,
      pending: [],
    })));
    assert.equal(receivedHttpRequests, 0, "TLS verification rejected each connection before any HTTP request reached the server");
  });

  test("the same server succeeds when the root is trusted through NODE_EXTRA_CA_CERTS (how Nexus is deployed)", async () => {
    const script = `import { LocalLlmClient } from ${JSON.stringify(path.resolve("src/client.ts"))};
const c = new LocalLlmClient({ model: "m", endpoint: ${JSON.stringify(base)}, apiKey: "k" });
const m = await c.chatCompletionStream([{ role: "user", content: "x" }], [], () => {});
process.stdout.write(String(m.content));`;
    // The HTTPS server lives in this process, so the child must run without blocking our event loop.
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(dir, "ca.crt") },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const status = await new Promise<number | null>((r) => child.on("exit", r));
    assert.equal(status, 0, stderr);
    assert.equal(stdout, "over tls");
  });

  test("the npm launcher rejects an unconfigured private CA and loads the configured CA before Node starts", async (t) => {
    const launcher = path.resolve("bin/nexus.js");
    const runModels = async (home: string) => {
      const child = spawn(process.execPath, [launcher, "models", "--endpoint", `${base}/v1`, "--api-key", "local"], {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, ".config"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      const status = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      return { status, stdout, stderr };
    };

    const untrustedHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-npm-bin-no-ca-home-"));
    t.after(() => fs.rmSync(untrustedHome, { recursive: true, force: true }));
    const beforeUntrusted = receivedHttpRequests;
    const untrusted = await runModels(untrustedHome);
    // The CLI intentionally reports fetch failure without exposing Node's low-level TLS error.
    // This HTTPS fixture only records a request after TLS completes, so no request proves rejection.
    assert.match(`${untrusted.stdout}\n${untrusted.stderr}`, /Error: fetch failed/);
    assert.equal(receivedHttpRequests, beforeUntrusted, "TLS rejection happens before the server receives an HTTP request");

    const trustedHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-npm-bin-ca-home-"));
    t.after(() => fs.rmSync(trustedHome, { recursive: true, force: true }));
    const configDir = path.join(trustedHome, ".config", "nexus");
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(configDir, "config.env"), [
      `NODE_EXTRA_CA_CERTS=${path.join(dir, "ca.crt")}`,
      "",
    ].join("\n"), { mode: 0o600 });
    const beforeTrusted = receivedHttpRequests;
    const trusted = await runModels(trustedHome);
    assert.equal(trusted.status, 0, `npm bin models command failed with configured CA: ${trusted.stdout}\n${trusted.stderr}`);
    assert.match(trusted.stdout, /Available Models \(1\)/, `status ${trusted.status}: ${trusted.stdout}\n${trusted.stderr}`);
    assert.match(trusted.stdout, /\bm\b/, trusted.stdout);
    assert.ok(receivedHttpRequests > beforeTrusted, "the npm launcher established TLS and reached the local endpoint");
  });

  test("harness.sh rejects an unconfigured private CA and loads a tilde path before Node starts", async (t) => {
    const launcher = path.resolve("..", "harness.sh");
    const runModels = async (home: string) => {
      const child = spawn("bash", [launcher, "models", "--endpoint", `${base}/v1`, "--api-key", "local"], {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, ".config"),
          NODE_EXEC: process.execPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      const status = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      return { status, stdout, stderr };
    };

    const untrustedHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-harness-no-ca-home-"));
    t.after(() => fs.rmSync(untrustedHome, { recursive: true, force: true }));
    const beforeUntrusted = receivedHttpRequests;
    const untrusted = await runModels(untrustedHome);
    assert.match(`${untrusted.stdout}\n${untrusted.stderr}`, /Error: fetch failed/);
    assert.equal(receivedHttpRequests, beforeUntrusted, "harness.sh must fail TLS before the endpoint receives an HTTP request");

    const trustedHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-harness-ca-home-"));
    t.after(() => fs.rmSync(trustedHome, { recursive: true, force: true }));
    fs.copyFileSync(path.join(dir, "ca.crt"), path.join(trustedHome, "nexus-ca.crt"));
    const configDir = path.join(trustedHome, ".config", "nexus");
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(configDir, "config.env"), "NODE_EXTRA_CA_CERTS=~/nexus-ca.crt\n", { mode: 0o600 });
    const beforeTrusted = receivedHttpRequests;
    const trusted = await runModels(trustedHome);
    assert.equal(trusted.status, 0, `harness.sh models command failed with configured CA: ${trusted.stdout}\n${trusted.stderr}`);
    assert.match(trusted.stdout, /Available Models \(1\)/, `status ${trusted.status}: ${trusted.stdout}\n${trusted.stderr}`);
    assert.match(trusted.stdout, /\bm\b/, trusted.stdout);
    assert.ok(receivedHttpRequests > beforeTrusted, "harness.sh loaded the private CA before Node started and reached the endpoint");
  });

  test("ACC-INF-09: doctor validates NODE_EXTRA_CA_CERTS in ~/.config/nexus/config.env", async () => {
    const { runDoctor } = await import("../src/doctor.js");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ca-home-"));
    try {
      const cfgDir = path.join(home, ".config/nexus");
      fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(cfgDir, "config.env"), `NODE_EXTRA_CA_CERTS=${path.join(dir, "ca.crt")}\n`, { mode: 0o600 });
      const reportOk = await runDoctor({ home });
      const findingOk = reportOk.findings.find((f) => f.id === "config.custom_ca");
      assert.ok(findingOk, "config.custom_ca finding must be present");
      assert.equal(findingOk.status, "pass", findingOk.explanation);

      // Invalid PEM content fails validation
      const badPem = path.join(dir, "bad.crt");
      fs.writeFileSync(badPem, "not a pem certificate\n");
      fs.writeFileSync(path.join(cfgDir, "config.env"), `NODE_EXTRA_CA_CERTS=${badPem}\n`, { mode: 0o600 });
      const reportBad = await runDoctor({ home });
      const findingBad = reportBad.findings.find((f) => f.id === "config.custom_ca");
      assert.ok(findingBad);
      assert.equal(findingBad.status, "fail");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("teardown", async () => {
    server?.closeAllConnections?.();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
});

test("a response lost after provider dispatch remains a durable unknown outcome", async (t) => {
  await withServer(
    (_req, res) => {
      sseHead(res);
      res.write(text("partial response"));
      res.destroy();
    },
    async (base, seen) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-response-loss-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      const state = newOperation(
        "op-lost-provider-response",
        "Retain uncertain provider outcome",
        [{ id: "unit", prompt: "one bounded request" }],
        [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
        Date.now(),
        { maxInferenceCalls: 1 },
      );
      const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
        executor: {
          run: async () => {
            await client(base).chatCompletionStream(msgs, [], () => {});
            return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
          },
        },
        persist: (saved) => store.save(saved),
      });
      const result = await runner.run();
      const durable = store.load(state.id);
      assert.equal(seen.length, 1, "the server accepted the request before losing the response");
      assert.equal(durable.inferenceCalls, 1, "the request reservation stays charged");
      assert.equal(durable.inferenceOutcomeUnknowns, 1, "a post-dispatch loss remains unknown");
      assert.deepEqual(durable.pendingInferenceCalls, []);
    },
  );
});

test("a failed durable response settlement does not fail over or replay a provider request", async (t) => {
  let primaryResponded = false;
  let settlementFailureInjected = false;
  let primaryReplyType: "complete" | "malformed" = "complete";
  await withServer((_req, res, body) => {
    primaryResponded = true;
    if (primaryReplyType === "malformed") {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end("{not valid JSON");
    } else {
      respondToChatRequest(res, body, "primary completed");
    }
  }, async (primary, primarySeen) => {
    await withServer((_req, res, body) => {
      respondToChatRequest(res, body, "fallback completed");
    }, async (fallback, fallbackSeen) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-settlement-failover-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      for (const mode of ["chat", "stream", "malformed"] as const) {
        primaryResponded = false;
        settlementFailureInjected = false;
        primaryReplyType = mode === "malformed" ? "malformed" : "complete";
        const state = newOperation(
          `op-settlement-failover-${mode}`,
          "Do not replay a settled provider request",
          [{ id: "unit", prompt: "one bounded request" }],
          [{ id: "provider", provider: "https://provider.invalid", endpoint: primary, model: "m", capabilities: ["tools"], rank: 0 }],
          Date.now(),
          { maxInferenceCalls: 2 },
        );
        const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
          executor: {
            run: async () => {
              const llm = client(primary, { fallbackEndpoints: [fallback] });
              const answer = mode === "chat"
                ? await llm.chatCompletion(msgs, [])
                : mode === "stream"
                  ? await llm.chatCompletionStream(msgs, [], () => {})
                  : await llm.chatCompletion(msgs, []);
              return { kind: "completed", summary: answer.content ?? "", outcome: "NOT_REQUIRED" };
            },
          },
          persist: (saved) => {
            if (!settlementFailureInjected && primaryResponded && saved.inferenceCalls === 1 && saved.pendingInferenceCalls?.length === 0) {
              settlementFailureInjected = true;
              throw new Error("injected durable response-settlement failure");
            }
            store.save(saved);
          },
        });

        const primaryStart = primarySeen.length;
        const fallbackStart = fallbackSeen.length;
        const result = await runner.run();
        assert.equal(settlementFailureInjected, true, `${mode}: the response-settlement persistence failure was exercised`);
        assert.equal(primarySeen.length - primaryStart, 1, `${mode}: the primary provider completed one request`);
        assert.equal(fallbackSeen.length - fallbackStart, 0, `${mode}: persistence failure after response must not trigger a second provider request`);
        assert.notEqual(result.status, "COMPLETE", `${mode}: failed request settlement must not be accepted as completed work`);
        const durable = store.load(state.id);
        assert.equal(durable.inferenceCalls, 1, `${mode}: only the primary request was durably admitted`);
        assert.deepEqual(
          durable.pendingInferenceCalls,
          [1],
          `${mode}: a response whose settlement was not persisted must remain pending for recovery`,
        );
        assert.equal(
          durable.inferenceOutcomeUnknowns,
          0,
          `${mode}: the outcome is not durably unknown until recovery records that fact`,
        );
        assert.equal(durable.status, "PAUSED", `${mode}: a failed settlement must stop the operation`);

        let prepared = false;
        const recovered = await driveOperation(durable, {
          store,
          executor: { run: async () => { throw new Error("recovery must not dispatch before reconciliation"); } },
          entry: "existing",
          resumeAfterDecision: true,
          prepare: () => { prepared = true; },
        });
        assert.equal(recovered.status, "PAUSED", `${mode}: first resume only records the uncertain outcome`);
        assert.deepEqual(recovered.pendingInferenceCalls, [], `${mode}: recovery clears the pending marker only after recording uncertainty`);
        assert.equal(recovered.inferenceOutcomeUnknowns, 1, `${mode}: recovery records the uncertain provider outcome`);
        assert.equal(recovered.inferenceCalls, 1, `${mode}: recovery keeps the dispatched request charged`);
        assert.equal(prepared, false, `${mode}: no unit preparation or replay occurs during reconciliation`);
        assert.equal(primarySeen.length - primaryStart, 1, `${mode}: reconciliation does not repeat the provider request`);
      }
    });
  });
});

test("malformed non-streaming HTTP 200 response is reported as provider output and never replayed", async (t) => {
  await withServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
    res.end("{not valid JSON");
  }, async (primary, primarySeen) => {
    await withServer((_req, res, body) => {
      respondToChatRequest(res, body, "fallback must not be used");
    }, async (fallback, fallbackSeen) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-malformed-chat-body-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      const state = newOperation(
        "op-malformed-chat-body",
        "Keep a malformed provider response incomplete",
        [{ id: "unit", prompt: "one bounded request" }],
        [{ id: "provider", provider: "https://provider.invalid", endpoint: primary, model: "m", capabilities: ["tools"], rank: 0 }],
        Date.now(),
        { maxInferenceCalls: 2 },
      );
      let failure: unknown;
      const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
        executor: {
          run: async () => {
            try {
              const response = await client(primary, { fallbackEndpoints: [fallback] }).chatCompletion(msgs, []);
              return { kind: "completed", summary: response.content ?? "", outcome: "NOT_REQUIRED" };
            } catch (err) {
              failure = err;
              throw err;
            }
          },
        },
        persist: (saved) => store.save(saved),
      });

      const result = await runner.run();
      assert.ok(failure instanceof InferenceError);
      assert.equal(failure.kind, "malformed_event");
      assert.equal(failure.condition, "PERMANENT_FAILURE");
      assert.equal(failure.execution, "UNKNOWN", "a complete HTTP response with an invalid body is not a successful answer");
      assert.equal(failure.failoverEligible, false, "malformed provider output must not be retried on another endpoint");
      assert.equal(primarySeen.length, 1, "the malformed HTTP 200 came from one provider request");
      assert.equal(fallbackSeen.length, 0, "the malformed response must not trigger provider failover");
      assert.notEqual(result.status, "COMPLETE", "the operation cannot accept malformed provider output as a completed task");

      const durable = store.load(state.id);
      assert.equal(durable.inferenceCalls, 1, "the admitted request remains charged");
      assert.equal(durable.inferenceOutcomeUnknowns, 1, "the provider executed a request whose output cannot be interpreted");
      assert.deepEqual(durable.pendingInferenceCalls, []);
    });
  });
});

test("a failed durable dispatch marker sends no provider request and does not fail over", async (t) => {
  await withServer((_req, res, body) => {
    respondToChatRequest(res, body, "should not reach primary");
  }, async (primary, primarySeen) => {
    await withServer((_req, res, body) => {
      respondToChatRequest(res, body, "should not reach fallback");
    }, async (fallback, fallbackSeen) => {
      for (const mode of ["chat", "stream"] as const) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dispatch-marker-failure-"));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const workspace = path.join(root, "workspace");
        const stateDir = path.join(root, "state");
        const home = path.join(root, "home");
        fs.mkdirSync(workspace);
        fs.mkdirSync(home);
        const store = new OperationStore(workspace, stateDir, home);
        const state = newOperation(
          `op-dispatch-marker-${mode}`,
          "Do not dispatch without a durable marker",
          [{ id: "unit", prompt: "one bounded request" }],
          [{ id: "provider", provider: "https://provider.invalid", endpoint: primary, model: "m", capabilities: ["tools"], rank: 0 }],
          Date.now(),
          { maxInferenceCalls: 1 },
        );
        let injected = false;
        const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
          executor: {
            run: async () => {
              const llm = client(primary, { fallbackEndpoints: [fallback] });
              const answer = mode === "chat"
                ? await llm.chatCompletion(msgs, [])
                : await llm.chatCompletionStream(msgs, [], () => {});
              return { kind: "completed", summary: answer.content ?? "", outcome: "NOT_REQUIRED" };
            },
          },
          persist: (saved) => {
            if (!injected && saved.pendingInferenceCalls?.includes(1)) {
              injected = true;
              throw new Error("injected durable dispatch-marker failure");
            }
            store.save(saved);
          },
        });

        const primaryStart = primarySeen.length;
        const fallbackStart = fallbackSeen.length;
        const result = await runner.run();
        assert.equal(injected, true, `${mode}: the dispatch-marker save failure was exercised`);
        assert.equal(primarySeen.length - primaryStart, 0, `${mode}: no primary request is sent without a durable dispatch marker`);
        assert.equal(fallbackSeen.length - fallbackStart, 0, `${mode}: the failure cannot trigger provider failover`);
        assert.notEqual(result.status, "COMPLETE", `${mode}: work cannot complete after dispatch admission failed`);
        const durable = store.load(state.id);
        assert.equal(durable.inferenceCalls, 1, `${mode}: the admission remains charged`);
        assert.equal(durable.inferenceOutcomeUnknowns, 0, `${mode}: a pre-dispatch failure is not an unknown provider outcome`);
        assert.deepEqual(durable.pendingInferenceCalls, [], `${mode}: the unsent request has no pending reservation`);
        assert.equal(durable.units[0]?.status, "RUNNABLE", `${mode}: a request that was not dispatched remains safe to retry after operator resume`);
      }
    });
  });
});

test("a failed native dispatch-marker save sends no provider request", async (t) => {
  const nativeResponse = (_req: http.IncomingMessage, res: http.ServerResponse) => res.end(JSON.stringify({
    id: "msg-dispatch-marker",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text: "must not be dispatched" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  await withServer(nativeResponse, async (primary, primarySeen) => {
    await withServer(nativeResponse, async (fallback, fallbackSeen) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-native-dispatch-marker-failure-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      const state = newOperation(
        "op-native-dispatch-marker-failure",
        "Do not dispatch native request without a durable marker",
        [{ id: "unit", prompt: "one bounded native request" }],
        [{ id: "provider", provider: "https://provider.invalid", endpoint: primary, model: "m", capabilities: ["tools"], rank: 0 }],
        Date.now(),
        { maxInferenceCalls: 1 },
      );
      store.save(state);
      setOperatorProviders([{
        id: "test-anthropic-native-dispatch-marker",
        label: "Anthropic test fixture",
        protocol: "anthropic-messages",
        auth: "none",
        baseUrl: primary,
        usage: "native",
        methods: [],
      }]);
      let injected = false;
      try {
        const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
          executor: { run: async () => {
            const answer = await client(primary, {
              provider: "test-anthropic-native-dispatch-marker",
              fallbackEndpoints: [fallback],
            }).chatCompletion(msgs, []);
            return { kind: "completed", summary: answer.content, outcome: "NOT_REQUIRED" };
          } },
          persist: (saved) => {
            if (!injected && saved.pendingInferenceCalls?.includes(1)) {
              injected = true;
              throw new Error("injected native dispatch-marker persistence failure");
            }
            store.save(saved);
          },
        });
        const result = await runner.run();
        assert.equal(injected, true, "the native dispatch-marker save failure was exercised");
        assert.equal(primarySeen.length, 0, "the primary native provider is not contacted without a durable dispatch marker");
        assert.equal(fallbackSeen.length, 0, "pre-dispatch persistence failure cannot trigger native provider failover");
        assert.notEqual(result.status, "COMPLETE", "native work cannot complete after dispatch admission failed");
        const durable = store.load(state.id);
        assert.equal(durable.inferenceCalls, 1, "the reserved submission stays charged");
        assert.equal(durable.inferenceOutcomeUnknowns, 0, "failure before dispatch is not an unknown provider outcome");
        assert.deepEqual(durable.pendingInferenceCalls, [], "the request remains safely undispatched");
        assert.equal(durable.units[0]?.status, "RUNNABLE", "the request can be retried after operator resume");
      } finally {
        setOperatorProviders([]);
      }
    });
  });
});

test("a process crash after provider response before durable settlement recovers as unknown without replay", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-settlement-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const providerResponseMarker = path.join(root, "provider-response-received");
  const settlementMarker = path.join(root, "settlement-reached");
  await withServer((_req, res, body) => {
    fs.writeFileSync(providerResponseMarker, "server accepted request before responding");
    respondToChatRequest(res, body, "provider answered before the crash");
  }, async (base, seen) => {
    const workspace = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    fs.mkdirSync(workspace);
    fs.mkdirSync(home);
    const store = new OperationStore(workspace, stateDir, home);
    const state = newOperation(
      "op-provider-settlement-crash",
      "Recover an unpersisted provider response",
      [{ id: "unit", prompt: "one bounded request" }],
      [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 2 },
    );
    store.save(state);

    const script = `
      import fs from "node:fs";
      import { LocalLlmClient } from "./src/client.js";
      import { driveOperation, OperationStore } from "./src/core/operation_runner.js";
      const store = new OperationStore(process.env.TEST_WORKSPACE, process.env.TEST_STATE_DIR, process.env.TEST_HOME);
      const state = store.load("op-provider-settlement-crash");
      const originalSave = store.save.bind(store);
      store.save = (saved) => {
        if (fs.existsSync(process.env.TEST_PROVIDER_RESPONSE_MARKER) && saved.inferenceCalls === 1 && saved.pendingInferenceCalls?.length === 0) {
          fs.writeFileSync(process.env.TEST_SETTLEMENT_MARKER, "response received; settlement save not yet attempted");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        originalSave(saved);
      };
      await driveOperation(state, {
        store,
        entry: "existing",
        executor: { run: async () => {
          await new LocalLlmClient({ endpoint: process.env.TEST_GATEWAY, model: "m", apiKey: "test-key" })
            .chatCompletion([{ role: "user", content: "request" }], []);
          return { kind: "completed", summary: "unexpectedly reached unit completion", outcome: "NOT_REQUIRED" };
        } },
      });
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        TEST_GATEWAY: base,
        TEST_WORKSPACE: workspace,
        TEST_STATE_DIR: stateDir,
        TEST_HOME: home,
        TEST_PROVIDER_RESPONSE_MARKER: providerResponseMarker,
        TEST_SETTLEMENT_MARKER: settlementMarker,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let childOutput = "";
    child.stdout.on("data", (chunk) => { childOutput += String(chunk); });
    child.stderr.on("data", (chunk) => { childOutput += String(chunk); });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });

    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(settlementMarker) && child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(fs.existsSync(settlementMarker), `child did not reach the response-settlement barrier: ${childOutput}`);
    assert.equal(seen.length, 1, "the provider returned one complete response before the crash");
    child.kill("SIGKILL");
    const exited = await childExit;
    assert.equal(exited.signal, "SIGKILL");

    const crashedState = store.load(state.id);
    assert.equal(crashedState.activePid, child.pid, "the durable record names the killed child as its driver");
    assert.equal(crashedState.status, "RUNNING");
    assert.equal(crashedState.units[0].status, "RUNNING");
    assert.deepEqual(crashedState.pendingInferenceCalls, [1], "the pre-crash durable record still identifies the dispatched request");
    assert.ok(staleDriver(crashedState), `the terminated child must be recognized as stale: ${JSON.stringify({ pid: crashedState.activePid, host: crashedState.activeHost, boot: crashedState.activeBootId, ticks: crashedState.activeStartTicks })}`);
    let resumedExecutions = 0;
    const recovered = await driveOperation(crashedState, {
      store,
      entry: "existing",
      executor: { run: async () => {
        resumedExecutions++;
        return { kind: "completed", summary: "must not replay", outcome: "NOT_REQUIRED" };
      } },
    });
    assert.equal(resumedExecutions, 0, `recovery pauses for reconciliation before rerunning the unit: ${JSON.stringify({ status: crashedState.status, pauseReason: crashedState.pauseReason, activePid: crashedState.activePid, activeHost: crashedState.activeHost, activeBootId: crashedState.activeBootId, activeStartTicks: crashedState.activeStartTicks, units: crashedState.units.map((unit) => ({ id: unit.id, status: unit.status, runs: unit.runs })) })}`);
    assert.equal(seen.length, 1, "recovery does not send a duplicate provider request");
    assert.equal(recovered.inferenceOutcomeUnknowns, 1);
    assert.deepEqual(recovered.pendingInferenceCalls, []);
    assert.equal(recovered.status, "BLOCKED");
    assert.match(recovered.pauseReason ?? "", /provider request outcome.*unknown/i);
  });
});

test("a process crash while the provider response is in flight recovers as unknown without replay", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-inflight-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dispatchMarker = path.join(root, "dispatch-marker-persisted");
  const providerAcceptedMarker = path.join(root, "provider-accepted-request");
  await withServer((_req, _res) => {
    fs.writeFileSync(providerAcceptedMarker, "provider accepted request; response intentionally withheld");
    // Keep the response open until the test kills the client process.
  }, async (base, seen) => {
    const workspace = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    fs.mkdirSync(workspace);
    fs.mkdirSync(home);
    const store = new OperationStore(workspace, stateDir, home);
    const state = newOperation(
      "op-provider-inflight-crash",
      "Recover a provider request interrupted in flight",
      [{ id: "unit", prompt: "one bounded request" }],
      [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 2 },
    );
    store.save(state);

    const script = `
      import fs from "node:fs";
      import { LocalLlmClient } from "./src/client.js";
      import { driveOperation, OperationStore } from "./src/core/operation_runner.js";
      const store = new OperationStore(process.env.TEST_WORKSPACE, process.env.TEST_STATE_DIR, process.env.TEST_HOME);
      const state = store.load("op-provider-inflight-crash");
      const originalSave = store.save.bind(store);
      store.save = (saved) => {
        originalSave(saved);
        if (saved.pendingInferenceCalls?.includes(1)) {
          fs.writeFileSync(process.env.TEST_DISPATCH_MARKER, "dispatch intent durably saved");
        }
      };
      await driveOperation(state, {
        store,
        entry: "existing",
        executor: { run: async () => {
          await new LocalLlmClient({ endpoint: process.env.TEST_GATEWAY, model: "m", apiKey: "test-key" })
            .chatCompletion([{ role: "user", content: "request" }], []);
          return { kind: "completed", summary: "unexpectedly reached unit completion", outcome: "NOT_REQUIRED" };
        } },
      });
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        TEST_GATEWAY: base,
        TEST_WORKSPACE: workspace,
        TEST_STATE_DIR: stateDir,
        TEST_HOME: home,
        TEST_DISPATCH_MARKER: dispatchMarker,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let childOutput = "";
    child.stdout.on("data", (chunk) => { childOutput += String(chunk); });
    child.stderr.on("data", (chunk) => { childOutput += String(chunk); });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });

    const deadline = Date.now() + 15_000;
    while ((!fs.existsSync(dispatchMarker) || !fs.existsSync(providerAcceptedMarker)) && child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(fs.existsSync(dispatchMarker), `child did not persist the dispatch marker: ${childOutput}`);
    assert.ok(fs.existsSync(providerAcceptedMarker), `provider did not accept the request: ${childOutput}`);
    assert.equal(seen.length, 1, "the provider accepted exactly one request and withheld its response");
    child.kill("SIGKILL");
    const exited = await childExit;
    assert.equal(exited.signal, "SIGKILL");

    const crashedState = store.load(state.id);
    assert.equal(crashedState.activePid, child.pid, "the durable record names the killed child as its driver");
    assert.equal(crashedState.status, "RUNNING");
    assert.deepEqual(crashedState.pendingInferenceCalls, [1], "the pre-crash durable record identifies the in-flight request");
    assert.ok(staleDriver(crashedState), "the terminated child must be recognized as stale");
    let resumedExecutions = 0;
    const recovered = await driveOperation(crashedState, {
      store,
      entry: "existing",
      executor: { run: async () => {
        resumedExecutions++;
        return { kind: "completed", summary: "must not replay", outcome: "NOT_REQUIRED" };
      } },
    });
    assert.equal(resumedExecutions, 0, "recovery blocks before rerunning work with an unknown provider outcome");
    assert.equal(seen.length, 1, "recovery does not send a duplicate provider request");
    assert.equal(recovered.inferenceOutcomeUnknowns, 1);
    assert.deepEqual(recovered.pendingInferenceCalls, []);
    assert.equal(recovered.status, "BLOCKED");
    assert.match(recovered.pauseReason ?? "", /provider request outcome.*unknown/i);
  });
});

test("a process crash after partial SSE output recovers as unknown without accepting or replaying it", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-partial-sse-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const providerAcceptedMarker = path.join(root, "provider-accepted-request");
  const partialReceivedMarker = path.join(root, "partial-output-received");
  await withServer((_req, res) => {
    fs.writeFileSync(providerAcceptedMarker, "provider accepted streamed request");
    sseHead(res);
    res.write(text("partial output before crash"));
  }, async (base, seen) => {
    const workspace = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    fs.mkdirSync(workspace);
    fs.mkdirSync(home);
    const store = new OperationStore(workspace, stateDir, home);
    const state = newOperation(
      "op-provider-partial-sse-crash",
      "Recover a streamed response interrupted after partial output",
      [{ id: "unit", prompt: "one bounded streamed request" }],
      [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 2 },
    );
    store.save(state);

    const script = `
      import fs from "node:fs";
      import { LocalLlmClient } from "./src/client.js";
      import { driveOperation, OperationStore } from "./src/core/operation_runner.js";
      const store = new OperationStore(process.env.TEST_WORKSPACE, process.env.TEST_STATE_DIR, process.env.TEST_HOME);
      const state = store.load("op-provider-partial-sse-crash");
      await driveOperation(state, {
        store,
        entry: "existing",
        executor: { run: async () => {
          await new LocalLlmClient({ endpoint: process.env.TEST_GATEWAY, model: "m", apiKey: "test-key" })
            .chatCompletionStream([{ role: "user", content: "request" }], [], (chunk) => {
              fs.writeFileSync(process.env.TEST_PARTIAL_MARKER, chunk);
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
            });
          return { kind: "completed", summary: "unexpectedly reached unit completion", outcome: "NOT_REQUIRED" };
        } },
      });
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        TEST_GATEWAY: base,
        TEST_WORKSPACE: workspace,
        TEST_STATE_DIR: stateDir,
        TEST_HOME: home,
        TEST_PARTIAL_MARKER: partialReceivedMarker,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let childOutput = "";
    child.stdout.on("data", (chunk) => { childOutput += String(chunk); });
    child.stderr.on("data", (chunk) => { childOutput += String(chunk); });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });

    const deadline = Date.now() + 30_000;
    while ((!fs.existsSync(providerAcceptedMarker) || !fs.existsSync(partialReceivedMarker)) && child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(fs.existsSync(providerAcceptedMarker), `provider did not receive the streamed request: ${childOutput}`);
    assert.ok(fs.existsSync(partialReceivedMarker), `client did not consume partial SSE output after provider acceptance: ${childOutput}`);
    assert.equal(fs.readFileSync(partialReceivedMarker, "utf8"), "partial output before crash");
    assert.equal(seen.length, 1, "the provider received one streamed request");
    assert.equal(seen[0]?.stream, true);
    child.kill("SIGKILL");
    const exited = await childExit;
    assert.equal(exited.signal, "SIGKILL");

    const crashedState = store.load(state.id);
    assert.equal(crashedState.activePid, child.pid, "the durable record names the killed child as its driver");
    assert.equal(crashedState.status, "RUNNING");
    assert.deepEqual(crashedState.pendingInferenceCalls, [1]);
    let resumedExecutions = 0;
    const recovered = await driveOperation(crashedState, {
      store,
      entry: "existing",
      executor: { run: async () => {
        resumedExecutions++;
        return { kind: "completed", summary: "partial provider output must not be accepted", outcome: "NOT_REQUIRED" };
      } },
    });
    assert.equal(resumedExecutions, 0, "recovery blocks before accepting partial output as completed work");
    assert.equal(seen.length, 1, "recovery does not resend the streamed request");
    assert.equal(recovered.inferenceOutcomeUnknowns, 1);
    assert.deepEqual(recovered.pendingInferenceCalls, []);
    assert.equal(recovered.status, "BLOCKED");
    assert.match(recovered.pauseReason ?? "", /provider request outcome.*unknown/i);
  });
});

test("a process crash after a complete SSE response before durable settlement recovers as unknown without replay", { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-sse-settlement-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const providerResponseMarker = path.join(root, "provider-response-received");
  const settlementMarker = path.join(root, "settlement-reached");
  await withServer((_req, res, body) => {
    fs.writeFileSync(providerResponseMarker, "server accepted streaming request before responding");
    respondToChatRequest(res, body, "complete SSE response before the crash");
  }, async (base, seen) => {
    const workspace = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    fs.mkdirSync(workspace);
    fs.mkdirSync(home);
    const store = new OperationStore(workspace, stateDir, home);
    const state = newOperation(
      "op-provider-sse-settlement-crash",
      "Recover a streamed response not durably settled",
      [{ id: "unit", prompt: "one bounded streaming request" }],
      [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 2 },
    );
    store.save(state);

    const script = `
      import fs from "node:fs";
      import { LocalLlmClient } from "./src/client.js";
      import { driveOperation, OperationStore } from "./src/core/operation_runner.js";
      const store = new OperationStore(process.env.TEST_WORKSPACE, process.env.TEST_STATE_DIR, process.env.TEST_HOME);
      const state = store.load("op-provider-sse-settlement-crash");
      const originalSave = store.save.bind(store);
      store.save = (saved) => {
        if (fs.existsSync(process.env.TEST_PROVIDER_RESPONSE_MARKER) && saved.inferenceCalls === 1 && saved.pendingInferenceCalls?.length === 0) {
          fs.writeFileSync(process.env.TEST_SETTLEMENT_MARKER, "complete SSE response received; settlement save not yet attempted");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        originalSave(saved);
      };
      await driveOperation(state, {
        store,
        entry: "existing",
        executor: { run: async () => {
          await new LocalLlmClient({ endpoint: process.env.TEST_GATEWAY, model: "m", apiKey: "test-key" })
            .chatCompletionStream([{ role: "user", content: "request" }], [], () => {});
          return { kind: "completed", summary: "unexpectedly reached unit completion", outcome: "NOT_REQUIRED" };
        } },
      });
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        TEST_GATEWAY: base,
        TEST_WORKSPACE: workspace,
        TEST_STATE_DIR: stateDir,
        TEST_HOME: home,
        TEST_PROVIDER_RESPONSE_MARKER: providerResponseMarker,
        TEST_SETTLEMENT_MARKER: settlementMarker,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let childOutput = "";
    child.stdout.on("data", (chunk) => { childOutput += String(chunk); });
    child.stderr.on("data", (chunk) => { childOutput += String(chunk); });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });

    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(settlementMarker) && child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(fs.existsSync(settlementMarker), `child did not reach the complete SSE response-settlement barrier: ${childOutput}`);
    assert.equal(fs.existsSync(providerResponseMarker), true, "the test provider observed the streaming request");
    assert.equal(seen.length, 1, "the provider returned one complete SSE response before the crash");
    assert.equal(seen[0]?.stream, true, "the request exercised the streaming transport");
    child.kill("SIGKILL");
    const exited = await childExit;
    assert.equal(exited.signal, "SIGKILL");

    const crashedState = store.load(state.id);
    assert.equal(crashedState.activePid, child.pid, "the durable record names the killed child as its driver");
    assert.equal(crashedState.status, "RUNNING");
    assert.deepEqual(crashedState.pendingInferenceCalls, [1], "the pre-crash durable record still identifies the dispatched request");
    let resumedExecutions = 0;
    const recovered = await driveOperation(crashedState, {
      store,
      entry: "existing",
      executor: { run: async () => {
        resumedExecutions++;
        return { kind: "completed", summary: "must not replay", outcome: "NOT_REQUIRED" };
      } },
    });
    assert.equal(resumedExecutions, 0, "recovery pauses for reconciliation before rerunning the unit");
    assert.equal(seen.length, 1, "recovery does not send a duplicate provider request");
    assert.equal(recovered.inferenceOutcomeUnknowns, 1);
    assert.deepEqual(recovered.pendingInferenceCalls, []);
    assert.equal(recovered.status, "BLOCKED");
    assert.match(recovered.pauseReason ?? "", /provider request outcome.*unknown/i);
  });
});

test("a process crash after a complete native response before durable settlement recovers as unknown without replay across adapters", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-native-settlement-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const adapters = [
    {
      id: "test-openai-responses-native-crash",
      protocol: "openai-responses",
      auth: "bearer",
      response: { id: "resp-crash", model: "m", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "complete native response before the crash" }] }], usage: { input_tokens: 1, output_tokens: 1 } },
    },
    {
      id: "test-anthropic-native-crash",
      protocol: "anthropic-messages",
      auth: "bearer",
      response: { id: "msg-crash", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "complete native response before the crash" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
    },
    {
      id: "test-gemini-native-crash",
      protocol: "gemini-generate-content",
      auth: "bearer",
      response: { responseId: "gemini-crash", modelVersion: "m", candidates: [{ content: { role: "model", parts: [{ text: "complete native response before the crash" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } },
    },
    {
      id: "test-bedrock-native-crash",
      protocol: "bedrock-converse",
      auth: "sigv4",
      response: { output: { message: { role: "assistant", content: [{ text: "complete native response before the crash" }] } }, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
    },
  ] as const;
  const providerResponseMarker = path.join(root, "provider-response-received");
  const settlementMarker = path.join(root, "settlement-reached");
  let response: (typeof adapters)[number]["response"] = adapters[0].response;
  await withServer((_req, res) => {
    fs.writeFileSync(providerResponseMarker, "server accepted native request before responding");
    res.end(JSON.stringify(response));
  }, async (base, seen) => {
    for (const [index, adapter] of adapters.entries()) {
      fs.rmSync(providerResponseMarker, { force: true });
      fs.rmSync(settlementMarker, { force: true });
      response = adapter.response;
      const caseRoot = path.join(root, adapter.id);
      const workspace = path.join(caseRoot, "workspace");
      const stateDir = path.join(caseRoot, "state");
      const home = path.join(caseRoot, "home");
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      const store = new OperationStore(workspace, stateDir, home);
      const operationId = `op-provider-native-settlement-crash-${index}`;
      const state = newOperation(
        operationId,
        `Recover a ${adapter.protocol} response not durably settled`,
        [{ id: "unit", prompt: "one bounded native request" }],
        [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
        Date.now(),
        { maxInferenceCalls: 2 },
      );
      store.save(state);

      const script = `
        import fs from "node:fs";
        import { LocalLlmClient } from "./src/client.js";
        import { setOperatorProviders } from "./src/providers.js";
        import { driveOperation, OperationStore } from "./src/core/operation_runner.js";
        setOperatorProviders([{
          id: process.env.TEST_PROVIDER_ID,
          label: process.env.TEST_PROVIDER_ID,
          protocol: process.env.TEST_PROTOCOL,
          auth: process.env.TEST_AUTH,
          baseUrl: process.env.TEST_GATEWAY,
          usage: "native",
          methods: [],
        }]);
        const store = new OperationStore(process.env.TEST_WORKSPACE, process.env.TEST_STATE_DIR, process.env.TEST_HOME);
        const state = store.load(process.env.TEST_OPERATION_ID);
        const originalSave = store.save.bind(store);
        store.save = (saved) => {
          if (fs.existsSync(process.env.TEST_PROVIDER_RESPONSE_MARKER) && saved.inferenceCalls === 1 && saved.pendingInferenceCalls?.length === 0) {
            fs.writeFileSync(process.env.TEST_SETTLEMENT_MARKER, "complete native response received; settlement save not yet attempted");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          }
          originalSave(saved);
        };
        await driveOperation(state, {
          store,
          entry: "existing",
          executor: { run: async () => {
            await new LocalLlmClient({ model: "m", endpoint: process.env.TEST_GATEWAY, apiKey: "test-key", provider: process.env.TEST_PROVIDER_ID })
              .chatCompletion([{ role: "user", content: "request" }], []);
            return { kind: "completed", summary: "unexpectedly reached unit completion", outcome: "NOT_REQUIRED" };
          } },
        });
      `;
      const requestCount = seen.length;
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, ".config"),
          TEST_GATEWAY: base,
          TEST_WORKSPACE: workspace,
          TEST_STATE_DIR: stateDir,
          TEST_HOME: home,
          TEST_OPERATION_ID: operationId,
          TEST_PROVIDER_ID: adapter.id,
          TEST_PROTOCOL: adapter.protocol,
          TEST_AUTH: adapter.auth,
          TEST_PROVIDER_RESPONSE_MARKER: providerResponseMarker,
          TEST_SETTLEMENT_MARKER: settlementMarker,
          AWS_ACCESS_KEY_ID: "AKIDTEST",
          AWS_SECRET_ACCESS_KEY: "secret-test-value",
          AWS_REGION: "us-east-1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let childOutput = "";
      child.stdout.on("data", (chunk) => { childOutput += String(chunk); });
      child.stderr.on("data", (chunk) => { childOutput += String(chunk); });
      const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });

      const deadline = Date.now() + 15_000;
      while (!fs.existsSync(settlementMarker) && child.exitCode === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(fs.existsSync(settlementMarker), `${adapter.protocol}: child did not reach the complete native response-settlement barrier: ${childOutput}`);
      assert.equal(fs.existsSync(providerResponseMarker), true, `${adapter.protocol}: test provider observed the request`);
      assert.equal(seen.length - requestCount, 1, `${adapter.protocol}: provider returned one complete response before the crash`);
      assert.equal(seen[requestCount]?.stream, false, `${adapter.protocol}: the request used non-streaming transport`);
      child.kill("SIGKILL");
      const exited = await childExit;
      assert.equal(exited.signal, "SIGKILL", `${adapter.protocol}: child was killed at the settlement barrier`);

      const crashedState = store.load(state.id);
      assert.equal(crashedState.activePid, child.pid, `${adapter.protocol}: durable record names killed child as driver`);
      assert.equal(crashedState.status, "RUNNING", `${adapter.protocol}: pre-settlement state remains running`);
      assert.deepEqual(crashedState.pendingInferenceCalls, [1], `${adapter.protocol}: pre-crash state identifies the dispatched request`);
      let resumedExecutions = 0;
      const recovered = await driveOperation(crashedState, {
        store,
        entry: "existing",
        executor: { run: async () => {
          resumedExecutions++;
          return { kind: "completed", summary: "must not replay", outcome: "NOT_REQUIRED" };
        } },
      });
      assert.equal(resumedExecutions, 0, `${adapter.protocol}: recovery pauses before rerunning the unit`);
      assert.equal(seen.length - requestCount, 1, `${adapter.protocol}: recovery does not duplicate the provider request`);
      assert.equal(recovered.inferenceOutcomeUnknowns, 1, `${adapter.protocol}: request is recorded as one unknown outcome`);
      assert.deepEqual(recovered.pendingInferenceCalls, [], `${adapter.protocol}: pending reservation is settled as unknown`);
      assert.equal(recovered.status, "BLOCKED", `${adapter.protocol}: operation requires reconciliation`);
      assert.match(recovered.pauseReason ?? "", /provider request outcome.*unknown/i, `${adapter.protocol}: operator status explains the unknown result`);
    }
  });
});

test("a process crash after a complete native stream before durable settlement recovers as unknown without replay across adapters", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-native-stream-settlement-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const event = (value: unknown, name?: string) => `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(value)}\n\n`;
  const adapters = [
    {
      id: "test-openai-responses-stream-crash",
      protocol: "openai-responses",
      auth: "bearer",
      response: event({ type: "response.output_text.delta", delta: "complete native streaming response" })
        + event({ type: "response.output_item.done", output_index: 0, item: { type: "message", content: [{ type: "output_text", text: "complete native streaming response" }] } })
        + event({ type: "response.completed", response: { id: "resp-stream-crash", model: "m", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "complete native streaming response" }] }], usage: { input_tokens: 1, output_tokens: 1 } } }),
      contentType: "text/event-stream",
    },
    {
      id: "test-anthropic-stream-crash",
      protocol: "anthropic-messages",
      auth: "bearer",
      response: event({ type: "message_start", message: { id: "msg-stream-crash", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }, "message_start")
        + event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start")
        + event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "complete native streaming response" } }, "content_block_delta")
        + event({ type: "content_block_stop", index: 0 }, "content_block_stop")
        + event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, "message_delta")
        + event({ type: "message_stop" }, "message_stop"),
      contentType: "text/event-stream",
    },
    {
      id: "test-gemini-stream-crash",
      protocol: "gemini-generate-content",
      auth: "bearer",
      response: event({ responseId: "gemini-stream-crash", modelVersion: "m", candidates: [{ content: { role: "model", parts: [{ text: "complete native streaming response" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }),
      contentType: "text/event-stream",
    },
    {
      id: "test-bedrock-stream-crash",
      protocol: "bedrock-converse",
      auth: "sigv4",
      response: Buffer.concat([
        encodeFrame({ ":event-type": "messageStart", ":message-type": "event" }, JSON.stringify({ role: "assistant" })),
        encodeFrame({ ":event-type": "contentBlockStart", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0, start: {} })),
        encodeFrame({ ":event-type": "contentBlockDelta", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0, delta: { text: "complete native streaming response" } })),
        encodeFrame({ ":event-type": "contentBlockStop", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0 })),
        encodeFrame({ ":event-type": "messageStop", ":message-type": "event" }, JSON.stringify({ stopReason: "end_turn" })),
        encodeFrame({ ":event-type": "metadata", ":message-type": "event" }, JSON.stringify({ usage: { inputTokens: 1, outputTokens: 1 } })),
      ]),
      contentType: "application/vnd.amazon.eventstream",
    },
  ] as const;
  const providerResponseMarker = path.join(root, "provider-response-received");
  const settlementMarker = path.join(root, "settlement-reached");
  let response: (typeof adapters)[number]["response"] = adapters[0].response;
  let responseContentType = adapters[0].contentType;
  await withServer((_req, res) => {
    res.writeHead(200, { "Content-Type": responseContentType, Connection: "close" });
    fs.writeFileSync(providerResponseMarker, "server accepted native stream request before responding");
    res.end(response);
  }, async (base, seen) => {
    for (const [index, adapter] of adapters.entries()) {
      fs.rmSync(providerResponseMarker, { force: true });
      fs.rmSync(settlementMarker, { force: true });
      response = adapter.response;
      responseContentType = adapter.contentType;
      const caseRoot = path.join(root, adapter.id);
      const workspace = path.join(caseRoot, "workspace");
      const stateDir = path.join(caseRoot, "state");
      const home = path.join(caseRoot, "home");
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      const store = new OperationStore(workspace, stateDir, home);
      const operationId = `op-provider-native-stream-settlement-crash-${index}`;
      const state = newOperation(
        operationId,
        `Recover a ${adapter.protocol} stream not durably settled`,
        [{ id: "unit", prompt: "one bounded native streaming request" }],
        [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
        Date.now(),
        { maxInferenceCalls: 2 },
      );
      store.save(state);

      const script = `
        import fs from "node:fs";
        import { LocalLlmClient } from "./src/client.js";
        import { setOperatorProviders } from "./src/providers.js";
        import { driveOperation, OperationStore } from "./src/core/operation_runner.js";
        setOperatorProviders([{
          id: process.env.TEST_PROVIDER_ID,
          label: process.env.TEST_PROVIDER_ID,
          protocol: process.env.TEST_PROTOCOL,
          auth: process.env.TEST_AUTH,
          baseUrl: process.env.TEST_GATEWAY,
          usage: "native",
          methods: [],
        }]);
        const store = new OperationStore(process.env.TEST_WORKSPACE, process.env.TEST_STATE_DIR, process.env.TEST_HOME);
        const state = store.load(process.env.TEST_OPERATION_ID);
        const originalSave = store.save.bind(store);
        store.save = (saved) => {
          if (fs.existsSync(process.env.TEST_PROVIDER_RESPONSE_MARKER) && saved.inferenceCalls === 1 && saved.pendingInferenceCalls?.length === 0) {
            fs.writeFileSync(process.env.TEST_SETTLEMENT_MARKER, "complete native stream received; settlement save not yet attempted");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          }
          originalSave(saved);
        };
        await driveOperation(state, {
          store,
          entry: "existing",
          executor: { run: async () => {
            await new LocalLlmClient({ model: "m", endpoint: process.env.TEST_GATEWAY, apiKey: "test-key", provider: process.env.TEST_PROVIDER_ID })
              .chatCompletionStream([{ role: "user", content: "request" }], []);
            return { kind: "completed", summary: "unexpectedly reached unit completion", outcome: "NOT_REQUIRED" };
          } },
        });
      `;
      const requestCount = seen.length;
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, ".config"),
          TEST_GATEWAY: base,
          TEST_WORKSPACE: workspace,
          TEST_STATE_DIR: stateDir,
          TEST_HOME: home,
          TEST_OPERATION_ID: operationId,
          TEST_PROVIDER_ID: adapter.id,
          TEST_PROTOCOL: adapter.protocol,
          TEST_AUTH: adapter.auth,
          TEST_PROVIDER_RESPONSE_MARKER: providerResponseMarker,
          TEST_SETTLEMENT_MARKER: settlementMarker,
          AWS_ACCESS_KEY_ID: "AKIDTEST",
          AWS_SECRET_ACCESS_KEY: "secret-test-value",
          AWS_REGION: "us-east-1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let childOutput = "";
      child.stdout.on("data", (chunk) => { childOutput += String(chunk); });
      child.stderr.on("data", (chunk) => { childOutput += String(chunk); });
      const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });

      const deadline = Date.now() + 15_000;
      while (!fs.existsSync(settlementMarker) && child.exitCode === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(fs.existsSync(settlementMarker), `${adapter.protocol}: child did not consume the complete native stream before settlement: ${childOutput}`);
      assert.equal(fs.existsSync(providerResponseMarker), true, `${adapter.protocol}: test provider observed the request`);
      assert.equal(seen.length - requestCount, 1, `${adapter.protocol}: provider returned one complete stream before the crash`);
      const dispatched = seen[requestCount];
      assert.ok(dispatched?.url, `${adapter.protocol}: the native stream request path was captured`);
      if (adapter.protocol === "bedrock-converse") {
        assert.match(dispatched.url, /\/converse-stream$/, "Bedrock uses the native streaming endpoint");
      } else if (adapter.protocol === "gemini-generate-content") {
        assert.match(dispatched.url, /:streamGenerateContent\?alt=sse(?:&|$)/, "Gemini uses its native streaming endpoint and SSE mode");
      } else {
        assert.equal(dispatched.stream, true, `${adapter.protocol}: request enabled its native streaming transport`);
      }
      child.kill("SIGKILL");
      const exited = await childExit;
      assert.equal(exited.signal, "SIGKILL", `${adapter.protocol}: child was killed at the settlement barrier`);

      const crashedState = store.load(state.id);
      assert.equal(crashedState.activePid, child.pid, `${adapter.protocol}: durable record names killed child as driver`);
      assert.equal(crashedState.status, "RUNNING", `${adapter.protocol}: pre-settlement state remains running`);
      assert.deepEqual(crashedState.pendingInferenceCalls, [1], `${adapter.protocol}: pre-crash state identifies the dispatched request`);
      let resumedExecutions = 0;
      const recovered = await driveOperation(crashedState, {
        store,
        entry: "existing",
        executor: { run: async () => {
          resumedExecutions++;
          return { kind: "completed", summary: "must not replay", outcome: "NOT_REQUIRED" };
        } },
      });
      assert.equal(resumedExecutions, 0, `${adapter.protocol}: recovery pauses before rerunning the unit`);
      assert.equal(seen.length - requestCount, 1, `${adapter.protocol}: recovery does not duplicate the provider request`);
      assert.equal(recovered.inferenceOutcomeUnknowns, 1, `${adapter.protocol}: request is recorded as one unknown outcome`);
      assert.deepEqual(recovered.pendingInferenceCalls, [], `${adapter.protocol}: pending reservation is settled as unknown`);
      assert.equal(recovered.status, "BLOCKED", `${adapter.protocol}: operation requires reconciliation`);
      assert.match(recovered.pauseReason ?? "", /provider request outcome.*unknown/i, `${adapter.protocol}: operator status explains the unknown result`);
    }
  });
});

test("native non-streaming response settlement preserves the durable persistence error", async () => {
  await withServer((_req, res) => {
    res.end(JSON.stringify({
      id: "msg-1",
      type: "message",
      role: "assistant",
      model: "m",
      content: [{ type: "text", text: "answer" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  }, async (base, seen) => {
    setOperatorProviders([{
      id: "test-anthropic-native",
      label: "Anthropic test fixture",
      protocol: "anthropic-messages",
      auth: "none",
      baseUrl: base,
      usage: "native",
      methods: [],
    }]);
    const outcomes: string[] = [];
    try {
      await withInferenceSubmissionAdmissionScope(async (scope) => {
        activateInferenceSubmissionAdmissionScope(scope, () => undefined, {
          reserve: () => 1,
          markDispatched: () => undefined,
          settle: (_reservation, outcome) => {
            outcomes.push(outcome);
            if (outcome === "response_received") throw new Error("injected native settlement persistence failure");
          },
        });
        await assert.rejects(
          () => client(base, { provider: "test-anthropic-native" }).chatCompletion(msgs, []),
          (error: unknown) => error instanceof InferenceAdmissionPersistenceError,
        );
      });
    } finally {
      setOperatorProviders([]);
    }
    assert.equal(seen.length, 1, "the native provider answered once");
    assert.deepEqual(outcomes, ["response_received"], "native error handling must not attempt to settle the lease twice");
  });
});

test("native response-settlement persistence failure remains pending until recovery records unknown", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-native-settlement-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let providerResponded = false;
  await withServer((_req, res) => {
    providerResponded = true;
    res.end(JSON.stringify({
      id: "msg-settlement-failure",
      type: "message",
      role: "assistant",
      model: "m",
      content: [{ type: "text", text: "native response completed" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  }, async (base, seen) => {
    const workspace = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    fs.mkdirSync(workspace);
    fs.mkdirSync(home);
    const store = new OperationStore(workspace, stateDir, home);
    const state = newOperation(
      "op-native-settlement-recovery",
      "Recover native provider response settlement failure safely",
      [{ id: "unit", prompt: "one bounded native request" }],
      [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 1 },
    );
    store.save(state);
    setOperatorProviders([{
      id: "test-anthropic-native-recovery",
      label: "Anthropic test fixture",
      protocol: "anthropic-messages",
      auth: "none",
      baseUrl: base,
      usage: "native",
      methods: [],
    }]);
    let settlementFailureInjected = false;
    try {
      const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
        executor: { run: async () => {
          const answer = await client(base, { provider: "test-anthropic-native-recovery" }).chatCompletion(msgs, []);
          return { kind: "completed", summary: answer.content, outcome: "NOT_REQUIRED" };
        } },
        persist: (saved) => {
          if (!settlementFailureInjected && providerResponded && saved.inferenceCalls === 1 && saved.pendingInferenceCalls?.length === 0) {
            settlementFailureInjected = true;
            throw new Error("injected native response-settlement persistence failure");
          }
          store.save(saved);
        },
      });
      const result = await runner.run();
      assert.equal(settlementFailureInjected, true, "the injected failure occurs at the native response settlement save");
      assert.equal(seen.length, 1, "the provider completed exactly one request");
      assert.notEqual(result.status, "COMPLETE", "a response whose settlement was not saved cannot complete the unit");
      const durable = store.load(state.id);
      assert.equal(durable.inferenceCalls, 1, "the dispatched request remains charged");
      assert.deepEqual(durable.pendingInferenceCalls, [1], "failed settlement retains the durable dispatched marker");
      assert.equal(durable.inferenceOutcomeUnknowns, 0, "recovery has not yet classified the pending result");
      assert.equal(durable.status, "PAUSED", "the failed settlement stops further work");

      let executorCalled = false;
      const recovered = await driveOperation(durable, {
        store,
        entry: "existing",
        resumeAfterDecision: true,
        executor: { run: async () => {
          executorCalled = true;
          throw new Error("must not replay the native provider request");
        } },
        prepare: () => { throw new Error("must not prepare work before unknown-outcome reconciliation"); },
      });
      assert.equal(executorCalled, false, "recovery records uncertainty before executor dispatch");
      assert.equal(recovered.inferenceCalls, 1, "recovery does not refund the dispatched submission");
      assert.equal(recovered.inferenceOutcomeUnknowns, 1, "recovery durably classifies the unresolved provider outcome");
      assert.deepEqual(recovered.pendingInferenceCalls, [], "recovery clears pending only after recording unknown");
      assert.notEqual(recovered.status, "COMPLETE");
      assert.equal(seen.length, 1, "recovery does not submit a duplicate provider request");
    } finally {
      setOperatorProviders([]);
    }
  });
});

test("operator cancellation after a partial provider stream persists an unknown outcome and does not retry", async (t) => {
  let markAccepted!: () => void;
  const accepted = new Promise<void>((resolve) => { markAccepted = resolve; });
  const abort = new AbortController();
  await withServer(
    (_req, res) => {
      sseHead(res);
      res.write(text("partial response"));
      markAccepted();
    },
    async (base, seen) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-cancelled-stream-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const workspace = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      const home = path.join(root, "home");
      fs.mkdirSync(workspace);
      fs.mkdirSync(home);
      const store = new OperationStore(workspace, stateDir, home);
      const state = newOperation(
        "op-cancelled-provider-stream",
        "Retain an interrupted provider outcome",
        [{ id: "unit", prompt: "one bounded request" }],
        [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
        Date.now(),
        { maxInferenceCalls: 1 },
      );
      const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
        executor: {
          run: async () => {
            try {
              await client(base).chatCompletionStream(msgs, [], () => {}, undefined, abort.signal);
              return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
            } catch (error) {
              expectError(error, /Inference request aborted by operator/);
              return {
                kind: "failed",
                cause: "EXECUTION_FAILED",
                reason: "provider stream was cancelled after dispatch",
                question: "The provider response was interrupted. Stop or resume the operation?",
                options: [],
              };
            }
          },
        },
        persist: (saved) => store.save(saved),
      });

      const running = runner.run();
      await accepted;
      abort.abort(new Error("operator cancelled provider stream"));
      const result = await running;
      const durable = store.load(state.id);
      assert.notEqual(result.status, "COMPLETE", "partial output cannot complete the unit");
      assert.equal(seen.length, 1, "cancellation does not trigger a resubmission");
      assert.equal(durable.inferenceCalls, 1, "the admitted provider request remains charged");
      assert.equal(durable.inferenceOutcomeUnknowns, 1, "the dispatched partial stream is recorded as unknown");
      assert.deepEqual(durable.pendingInferenceCalls, []);
    },
  );
});

test("a stale keep-alive reset cannot send an operation POST more than once", async (t) => {
  let requests = 0;
  await withServer((_req, res) => {
    requests++;
    if (requests === 1) {
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "first response" }, finish_reason: "stop" }] }));
    } else {
      // The server has consumed the full POST, then loses the connection before returning a response.
      _req.socket.destroy();
    }
  }, async (base, seen) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-stale-post-admission-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workspace = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    fs.mkdirSync(workspace);
    fs.mkdirSync(home);
    const store = new OperationStore(workspace, stateDir, home);
    const state = newOperation(
      "op-stale-post-once",
      "Charge every inference submission",
      [{ id: "unit", prompt: "two bounded requests" }],
      [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 2 },
    );
    const llm = client(base);
    const runner = new OperationRunner(state, {
        resourceAdmission: new SharedResourceAdmission(path.join(home, "resource-admission")),
      executor: {
        run: async () => {
          await llm.chatCompletion(msgs, []);
          try {
            await llm.chatCompletion(msgs, []);
          } catch (error) {
            expectError(error, /other side closed/);
            return {
              kind: "failed",
              cause: "EXECUTION_FAILED",
              reason: "second provider outcome is unknown",
              question: "The second provider response was lost. Stop or resume the operation?",
              options: [],
            };
          }
          return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
        },
      },
      persist: (saved) => store.save(saved),
    });

    await runner.run();
    const durable = store.load(state.id);
    assert.equal(seen.length, 2, "the second POST was accepted once and not hiddenly replayed");
    assert.equal(durable.inferenceCalls, 2, "the persisted submission counter equals the actual provider POST count");
    assert.equal(durable.inferenceOutcomeUnknowns, 1, "the lost second response is recorded as unknown");
    assert.deepEqual(durable.pendingInferenceCalls, []);
  });
});

test("chatCompletion 401 token-reload retry settles first lease as response_received before recursing", async () => {
  let reqCount = 0;
  await withServer((_req, res) => {
    reqCount++;
    if (reqCount === 1) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "expired token" } }));
    } else {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream error" } }));
    }
  }, async (base) => {
    const events: string[] = [];
    let nextId = 0;
    const llm = client(base);
    let reloaded = 0;
    (llm as any).reloadAuthToken = () => {
      reloaded++;
      return reloaded === 1;
    };

    await withInferenceSubmissionAdmissionScope(async (scope) => {
      activateInferenceSubmissionAdmissionScope(scope, () => 256, {
        reserve: () => {
          const id = ++nextId;
          events.push(`reserve:${id}`);
          return id;
        },
        markDispatched: (r) => {
          events.push(`dispatch:${r}`);
        },
        settle: (r, outcome) => {
          events.push(`settle:${r}:${outcome}`);
        },
      });
      await assert.rejects(
        () => llm.chatCompletion(msgs, []),
        (err: unknown) => err instanceof InferenceError && err.httpStatus === 500,
      );
    });

    assert.deepEqual(events, [
      "reserve:1",
      "dispatch:1",
      "settle:1:response_received",
      "reserve:2",
      "dispatch:2",
      "settle:2:unknown",
    ]);
  });
});

test("pre-dispatch throw after admission settles lease as not_dispatched in chat, stream, and native paths", async () => {
  const runCase = async (
    label: string,
    makeClient: () => LocalLlmClient,
    invoke: (llm: LocalLlmClient) => Promise<unknown>,
  ) => {
    const events: string[] = [];
    let nextId = 0;
    await withInferenceSubmissionAdmissionScope(async (scope) => {
      activateInferenceSubmissionAdmissionScope(scope, () => 256, {
        reserve: () => {
          const id = ++nextId;
          events.push(`reserve:${id}`);
          return id;
        },
        markDispatched: (r) => {
          events.push(`dispatch:${r}`);
        },
        settle: (r, outcome) => {
          events.push(`settle:${r}:${outcome}`);
        },
      });
      const llm = makeClient();
      await assert.rejects(() => invoke(llm), /simulated pre-dispatch credential failure/);
    });
    assert.deepEqual(events, ["reserve:1", "settle:1:not_dispatched"], `${label} must settle pre-dispatch failure as not_dispatched`);
  };

  // Trigger pre-dispatch failure via prepareCredential throwing before fetch
  const failingClient = (extra: Record<string, unknown> = {}) => {
    const llm = client("http://127.0.0.1:1/v1", extra);
    (llm as any).prepareCredential = async () => {
      throw new Error("simulated pre-dispatch credential failure");
    };
    return llm;
  };

  await runCase("chatCompletion", () => failingClient(), (llm) => llm.chatCompletion(msgs, []));
  await runCase("chatCompletionStream", () => failingClient(), (llm) => llm.chatCompletionStream(msgs, [], () => {}));

  setOperatorProviders([
    { id: "anthropic-predispatch", label: "Anthropic predispatch fixture", protocol: "anthropic-messages", auth: "x-api-key", baseUrl: "http://127.0.0.1:1/v1", usage: "native", methods: [] },
  ]);
  try {
    await runCase(
      "nativeCompletion",
      () => failingClient({ provider: "anthropic-predispatch" }),
      (llm) => llm.chatCompletionStream(msgs, [], () => {}),
    );
  } finally {
    setOperatorProviders([]);
  }
});

test("stalled response body in probeAvailability and listModels aborts within deadline", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.flushHeaders();
    // Intentionally never end the body to simulate a stalled server after headers.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const llm = client(base);

    const probeStart = Date.now();
    const probe = await llm.probeAvailability(undefined, { timeoutMs: 150 });
    const probeElapsed = Date.now() - probeStart;
    assert.equal(probe.available, false);
    assert.equal(probe.timedOut, true);
    assert.ok(probeElapsed < 2_000, `probeAvailability should abort stalled body promptly, took ${probeElapsed}ms`);

    const listStart = Date.now();
    await assert.rejects(() => llm.listModels(AbortSignal.timeout(150)), { name: "TimeoutError" });
    const listElapsed = Date.now() - listStart;
    assert.ok(listElapsed < 2_000, `listModels should abort stalled body promptly, took ${listElapsed}ms`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/**
 * DR21 / D37: once a native stream has said it refused, whatever happens to the stream afterwards (a failure frame, a
 * dropped connection, a malformed event) does not make the request retryable, and refused text never streams.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { InferenceError, LocalLlmClient, setCredentialAuthority } from "../src/client.js";
import { DEFAULT_RECOVERY_POLICY, ProviderRecoveryController } from "../src/core/provider_recovery.js";
import { encodeFrame } from "../src/protocols/aws_eventstream.js";
import { UsageLedger } from "../src/usage.js";
import { parseProvidersDocument } from "../src/provider_file.js";
import { setOperatorProviders } from "../src/providers.js";
import type { ChatMessage, HarnessConfig, ToolDefinition } from "../src/types.js";
import { fakeClock } from "./helpers/provider_fixture.js";

const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const frame = (event: string, payload: unknown) => encodeFrame({ ":message-type": "event", ":event-type": event }, JSON.stringify(payload));
const exception = (type: string, message: string) => encodeFrame({ ":message-type": "exception", ":exception-type": type }, JSON.stringify({ message }));
const SECRET = "raw-refused-marker";

const TOOLS: ToolDefinition[] = [{ type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object", properties: {} } } }];
const MSGS: ChatMessage[] = [{ role: "user", content: "hi" }];
const toolItem = { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}", status: "completed" };

interface Fixture {
  provider: string;
  /** The stream up to and including the refusal evidence. */
  refusal: Array<string | Buffer>;
  /** A provider failure frame of this protocol. */
  failure: string | Buffer;
  /** An ordinary, complete reply carrying a tool call: what a resubmission would receive. */
  success: Array<string | Buffer>;
}

const responsesSuccess = [data({ type: "response.completed", response: { id: "r2", status: "completed", output: [toolItem] } })];
const responsesFailed = data({ type: "response.failed", response: { error: { code: "server_error", message: "boom" } } });
const responsesError = data({ type: "error", code: "server_error", message: "boom" });
const anthropicStart = data({ type: "message_start", message: { id: "m1", usage: {} } });
const geminiChunk = (parts: unknown[], finishReason?: string) => data({ candidates: [{ content: { parts }, ...(finishReason ? { finishReason } : {}) }] });

const FIXTURES: Record<string, Fixture> = {
  "responses delta then response.failed": { provider: "openai", refusal: [data({ type: "response.refusal.delta", delta: "no" })], failure: responsesFailed, success: responsesSuccess },
  "responses done then error": { provider: "openai", refusal: [data({ type: "response.refusal.done", refusal: "no" })], failure: responsesError, success: responsesSuccess },
  "responses content part then response.failed": { provider: "openai", refusal: [data({ type: "response.content_part.done", part: { type: "refusal", refusal: "no" } })], failure: responsesFailed, success: responsesSuccess },
  "responses message item then error": { provider: "openai", refusal: [data({ type: "response.output_item.done", output_index: 0, item: { type: "message", content: [{ type: "refusal", refusal: "no" }] } })], failure: responsesError, success: responsesSuccess },
  "responses content filter then error": { provider: "openai", refusal: [data({ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] } })], failure: responsesError, success: responsesSuccess },
  "anthropic stop_reason then error": {
    provider: "anthropic",
    refusal: [anthropicStart, data({ type: "message_delta", delta: { stop_reason: "refusal" }, usage: {} })],
    failure: data({ type: "error", error: { type: "overloaded_error", message: "boom" } }),
    success: [anthropicStart, data({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "read_file" } }), data({ type: "content_block_stop", index: 0 }), data({ type: "message_delta", delta: { stop_reason: "tool_use" } }), data({ type: "message_stop" })],
  },
  "gemini SAFETY chunk then error": {
    provider: "gemini-fixture",
    refusal: [geminiChunk([{ text: SECRET }], "SAFETY")],
    failure: data({ error: { status: "UNAVAILABLE", message: "boom" } }),
    success: [geminiChunk([{ functionCall: { name: "read_file", args: {} } }], "STOP")],
  },
  "bedrock guardrail stop then exception": {
    provider: "bedrock-fixture",
    refusal: [frame("messageStart", { role: "assistant" }), frame("messageStop", { stopReason: "guardrail_intervened" })],
    failure: exception("throttlingException", "boom"),
    success: [
      frame("contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: "t1", name: "read_file" } } }),
      frame("contentBlockStop", { contentBlockIndex: 0 }),
      frame("messageStop", { stopReason: "tool_use" }),
    ],
  },
};

describe("a refusal stays terminal when the stream fails after it (DR21/D37)", { concurrency: false }, () => {
  let server: http.Server;
  let origin: string;
  let requests: number;
  let respond: (res: http.ServerResponse, n: number) => void;
  const AWS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION", "AWS_SESSION_TOKEN"] as const;
  let saved: Array<string | undefined>;

  beforeEach(async () => {
    saved = AWS.map((k) => process.env[k]);
    Object.assign(process.env, { AWS_ACCESS_KEY_ID: "AK", AWS_SECRET_ACCESS_KEY: "SK", AWS_REGION: "us-east-1" });
    delete process.env.AWS_SESSION_TOKEN;
    UsageLedger.resetGlobal();
    UsageLedger.global().limits = {};
    setCredentialAuthority({}, fs.mkdtempSync(path.join(os.tmpdir(), "nexus-refusal-home-")));
    requests = 0;
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => respond(res, ++requests));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    setOperatorProviders(parseProvidersDocument({ providers: {
      "bedrock-fixture": { label: "Bedrock fixture", protocol: "bedrock-converse", baseUrl: origin, auth: "sigv4" },
      "gemini-fixture": { label: "Gemini fixture", protocol: "gemini-generate-content", baseUrl: `${origin}/v1beta`, auth: "header", authHeader: "x-goog-api-key", credentialEnv: "GEMINI_FIXTURE_KEY" },
    } }));
  });
  afterEach(async () => {
    setOperatorProviders([]);
    UsageLedger.resetGlobal();
    AWS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    await new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  });

  const client = (provider: string) => new LocalLlmClient({
    provider,
    endpoint: provider === "bedrock-fixture" ? origin : provider === "gemini-fixture" ? `${origin}/v1beta` : `${origin}/v1`,
    model: "fixture-model", apiKey: "sk-fixture-key-0001", maxSteps: 2, temperature: 0.2, workspace: os.tmpdir(), shell: "bash",
  } as HarnessConfig);

  /** One request through the real client and the recovery controller, as a turn submits it. */
  async function submit(provider: string, tokens: string[]) {
    const c = client(provider);
    const controller = new ProviderRecoveryController(DEFAULT_RECOVERY_POLICY, fakeClock(), 1);
    let n = 0;
    return controller.run("rid-0", {
      submit: () => c.chatCompletionStream(MSGS, TOOLS, (t) => tokens.push(t), `rid-${n++}`),
      probe: async () => ({ available: true, condition: "AVAILABLE" as const }),
      classify: (e) => (e instanceof InferenceError && e.kind !== "output_truncated" ? e.toFailure() : null),
      newRequestId: () => `rid-next-${n}`,
    });
  }

  const serve = (first: Array<string | Buffer>, success: Array<string | Buffer>, ending: "end" | "drop") => {
    respond = (res, n) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const part of n === 1 ? first : success) res.write(part);
      if (n === 1 && ending === "drop") setTimeout(() => res.destroy(), 20);
      else res.end();
    };
  };

  for (const [name, f] of Object.entries(FIXTURES)) {
    for (const [how, tail, ending] of [["failure frame", [f.failure], "end"], ["dropped connection", [], "drop"]] as const) {
      test(`${name} (${how}): one submission, no call, no completed receipt`, async () => {
        serve([...f.refusal, ...tail], f.success, ending);
        const tokens: string[] = [];
        const e = await submit(f.provider, tokens).then((m) => assert.fail(`resolved: ${JSON.stringify(m)}`), (err: InferenceError) => err);
        assert.equal(requests, 1, "a refusal is never resubmitted");
        assert.equal(e.kind, "protocol_error", e.message);
        assert.match(e.message, /refus/i);
        assert.deepEqual(tokens, [], "refused text never reaches the token callback");
        assert.deepEqual(UsageLedger.global().all().map((r) => r.outcome), ["failed"]);
      });
    }
  }

  test("control: the same server failure without a refusal is still recovered", async () => {
    serve([data({ type: "response.output_text.delta", delta: "partial" }), responsesFailed], responsesSuccess, "end");
    const m = await submit("openai", []);
    assert.equal(requests, 2);
    assert.equal(m.tool_calls?.length, 1);
  });

  test("gemini: a SAFETY chunk alone never reaches the callback; ordinary STOP text streams once", async () => {
    for (const [reason, streamed] of [["SAFETY", []], ["STOP", [SECRET]]] as const) {
      requests = 0;
      serve([geminiChunk([{ text: SECRET }], reason)], [], "end");
      const tokens: string[] = [];
      const run = submit("gemini-fixture", tokens);
      if (reason === "SAFETY") await assert.rejects(run, (e: InferenceError) => e.kind === "protocol_error");
      else assert.equal((await run).content, SECRET);
      assert.deepEqual(tokens, streamed);
    }
  });

  test("gemini: a blocked prompt carrying text is a refusal and streams nothing", async () => {
    serve([data({ promptFeedback: { blockReason: "SAFETY" }, candidates: [{ content: { parts: [{ text: SECRET }] } }] })], [], "end");
    const tokens: string[] = [];
    await assert.rejects(submit("gemini-fixture", tokens), (e: InferenceError) => e.kind === "protocol_error");
    assert.deepEqual(tokens, []);
    assert.equal(requests, 1);
  });

  test("no false refusal: an unspecified block reason, or omitted refusal fields, leave an ordinary reply alone", async () => {
    for (const [provider, chunk] of [
      ["gemini-fixture", data({ promptFeedback: { blockReason: "BLOCK_REASON_UNSPECIFIED" }, candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] })],
      ["openai", data({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] } })],
    ]) {
      serve([chunk], [], "end");
      requests = 0;
      assert.equal((await submit(provider, [])).content, "ok", provider);
    }
  });

  test("a malformed event after a refusal does not replace the refusal", async () => {
    serve([data({ type: "response.refusal.delta", delta: "no" }), "data: {not json\n\n"], responsesSuccess, "end");
    await assert.rejects(submit("openai", []), (e: InferenceError) => e.kind === "protocol_error" && /refus/i.test(e.message));
    assert.equal(requests, 1);
  });

  test("an operator abort after a refusal is still an abort", async () => {
    respond = (res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(data({ type: "response.output_text.delta", delta: "hi" }) + data({ type: "response.refusal.delta", delta: "no" }));
    };
    const ac = new AbortController();
    const run = client("openai").chatCompletionStream(MSGS, TOOLS, () => setTimeout(() => ac.abort(), 20), "rid-abort", ac.signal);
    await assert.rejects(run, (e: InferenceError) => e.kind === "aborted");
  });
});

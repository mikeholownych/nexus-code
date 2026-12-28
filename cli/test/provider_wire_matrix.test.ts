/**
 * PR-11: one recorded-style conversation per provider definition, no live calls. For every definition that authenticates
 * with a key (the built-ins plus operator-declared fixtures) a streamed request goes to a local mock and the test asserts
 * what reached the wire (path, query, credential header, static headers, body keys) and that a text reply and a tool call
 * for the definition's protocol are parsed. Sign-in-only providers (chatgpt, copilot) are asserted separately.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { InferenceError, LocalLlmClient, setCredentialAuthority } from "../src/client.js";
import { InferenceAdmissionPersistenceError } from "../src/core/inference_admission.js";
import { parseProvidersDocument } from "../src/provider_file.js";
import { allProviders, connectionFor, setOperatorProviders, type ProviderDefinition } from "../src/providers.js";
import { UsageLedger } from "../src/usage.js";
import { encodeFrame } from "../src/protocols/aws_eventstream.js";
import { readSse } from "../src/protocols/common.js";
import { chatStreamParser, readChatStream } from "../src/protocols/openai_chat.js";
import type { ChatMessage, HarnessConfig, ToolDefinition } from "../src/types.js";
import { newOperation } from "../src/core/operation.js";
import { driveOperation, OperationRunner, OperationStore } from "../src/core/operation_runner.js";
import { expectError } from "./helpers/expected_errors.js";

const sse = (o: unknown, name?: string) => `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(o)}\n\n`;
const TOOLS: ToolDefinition[] = [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
const msgs: ChatMessage[] = [{ role: "system", content: "sys" }, { role: "user", content: "hi" }];
const KEY = "sk-matrix-key-0001";

type Scenario = "text" | "tool" | "reasoning" | "truncated" | "error" | "cancel" | "cancel-buffered" | "incomplete" | "mid-event" | "malformed" | "stall" | "post-terminal";

/** The streamed reply a provider of this protocol sends for a scenario. */
function reply(protocol: ProviderDefinition["protocol"], scenario: Scenario): string {
  if (scenario === "post-terminal") {
    const complete = reply(protocol, "text");
    if (protocol === "openai-chat") return `${complete}${sse({ id: "late", choices: [{ index: 0, delta: { content: "late" } }] })}`;
    if (protocol === "openai-responses") return `${complete}${sse({ type: "response.output_text.delta", delta: "late" })}`;
    if (protocol === "anthropic-messages") return `${complete}${sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "late" } })}`;
    if (protocol === "gemini-generate-content") return `${complete}${sse({ candidates: [{ content: { role: "model", parts: [{ text: "late" }] } }] })}`;
    throw new Error(`post-terminal fixture is not defined for ${protocol}`);
  }
  if (protocol === "openai-chat") {
    if (scenario === "reasoning") return sse({ id: "c1", choices: [{ index: 0, delta: { reasoning_content: "thinking it over" } }] }) + sse({ id: "c1", choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n";
    if (scenario === "truncated") return sse({ id: "c1", choices: [{ index: 0, delta: { content: "he" }, finish_reason: "length" }] }) + "data: [DONE]\n\n";
    return scenario === "text"
      ? sse({ id: "chat-response-1", model: "chat-effective-model", choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } }) + "data: [DONE]\n\n"
      : sse({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n";
  }
  if (protocol === "anthropic-messages") {
    const start = sse({ type: "message_start", message: { id: "anthropic-message-1", model: "anthropic-effective-model", usage: { input_tokens: 3, output_tokens: 1 } } }, "message_start");
    const stopReason = scenario === "truncated" ? "max_tokens" : scenario === "text" ? "end_turn" : "tool_use";
    const end = sse({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 2 } }) + sse({ type: "message_stop" });
    const body = scenario === "text" || scenario === "truncated"
      ? sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) + sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }) + sse({ type: "content_block_stop", index: 0 })
      : sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: "read_file", input: {} } }) + sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"}' } }) + sse({ type: "content_block_stop", index: 0 });
    return start + body + end;
  }
  if (protocol === "gemini-generate-content") {
    const part = scenario === "text" || scenario === "truncated"
      ? { text: "hello" }
      : { functionCall: { id: "call_1", name: "read_file", args: { path: "a.txt" } } };
    return sse({ responseId: "gemini-response-1", modelVersion: "gemini-effective-model", candidates: [{ content: { role: "model", parts: [part] }, finishReason: scenario === "truncated" ? "MAX_TOKENS" : "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } });
  }
  const item = scenario === "text" || scenario === "truncated"
    ? { type: "message", content: [{ type: "output_text", text: "hello" }] }
    : { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}', status: "completed" };
  const incomplete = scenario === "truncated";
  return (scenario === "text" || incomplete ? sse({ type: "response.output_text.delta", output_index: 0, delta: "hello" }) : "")
    + sse({ type: "response.output_item.done", output_index: 0, item })
    + sse({ type: incomplete ? "response.incomplete" : "response.completed", response: { id: "responses-response-1", model: "responses-effective-model", status: incomplete ? "incomplete" : "completed", ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}), output: [item], usage: { input_tokens: 3, output_tokens: 2 } } });
}

/** One response write with partial output, trailing output, and a valid terminal event. */
function bufferedCancellationReply(protocol: ProviderDefinition["protocol"]): string | Buffer {
  if (protocol === "openai-chat") {
    return sse({ choices: [{ index: 0, delta: { content: "partial" } }] })
      + sse({ choices: [{ index: 0, delta: { content: "late" } }] })
      + sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
      + "data: [DONE]\n\n";
  }
  if (protocol === "openai-responses") {
    const item = { type: "message", content: [{ type: "output_text", text: "partial late" }] };
    return sse({ type: "response.output_text.delta", delta: "partial" })
      + sse({ type: "response.output_text.delta", delta: "late" })
      + sse({ type: "response.output_item.done", output_index: 0, item })
      + sse({ type: "response.completed", response: { id: "responses-cancel-buffered", model: "model-x", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 2 } } });
  }
  if (protocol === "anthropic-messages") {
    return sse({ type: "message_start", message: { id: "anthropic-cancel-buffered", model: "model-x", usage: { input_tokens: 1, output_tokens: 0 } } }, "message_start")
      + sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start")
      + sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }, "content_block_delta")
      + sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "late" } }, "content_block_delta")
      + sse({ type: "content_block_stop", index: 0 }, "content_block_stop")
      + sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }, "message_delta")
      + sse({ type: "message_stop" }, "message_stop");
  }
  if (protocol === "gemini-generate-content") {
    return sse({ candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }] })
      + sse({ candidates: [{ content: { role: "model", parts: [{ text: "late" }] }, finishReason: "STOP" }] });
  }
  return Buffer.concat([
    encodeFrame({ ":event-type": "contentBlockStart", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0, start: {} })),
    encodeFrame({ ":event-type": "contentBlockDelta", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0, delta: { text: "partial" } })),
    encodeFrame({ ":event-type": "contentBlockDelta", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0, delta: { text: "late" } })),
    encodeFrame({ ":event-type": "contentBlockStop", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0 })),
    encodeFrame({ ":event-type": "messageStop", ":message-type": "event" }, JSON.stringify({ stopReason: "end_turn" })),
    encodeFrame({ ":event-type": "metadata", ":message-type": "event" }, JSON.stringify({ usage: { inputTokens: 1, outputTokens: 2 } })),
  ]);
}

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: any }
async function mock(protocol: ProviderDefinition["protocol"], scenario: Scenario) {
  const seen: Seen[] = [];
  let received!: () => void;
  let closed!: () => void;
  const requestReceived = new Promise<void>((resolve) => { received = resolve; });
  const responseClosed = new Promise<void>((resolve) => { closed = resolve; });
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any;
      body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      received();
      if (scenario === "cancel-buffered") {
        res.writeHead(200, { "Content-Type": protocol === "bedrock-converse" ? "application/vnd.amazon.eventstream" : "text/event-stream" });
        res.end(bufferedCancellationReply(protocol));
        return;
      }
      if (scenario === "cancel" || scenario === "incomplete" || scenario === "mid-event" || scenario === "malformed" || scenario === "stall") {
        res.on("close", closed);
        let partial: string | Buffer;
        if (protocol === "bedrock-converse") {
          res.writeHead(200, { "Content-Type": "application/vnd.amazon.eventstream" });
          partial = encodeFrame({ ":event-type": "contentBlockDelta", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0, delta: { text: "partial" } }));
        } else {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          partial = protocol === "openai-chat"
            ? sse({ choices: [{ index: 0, delta: { content: "partial" } }] })
            : protocol === "openai-responses"
              ? sse({ type: "response.output_text.delta", delta: "partial" })
              : protocol === "anthropic-messages"
                ? sse({ type: "message_start", message: { id: "m-cancel", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }, "message_start")
                  + sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start")
                  + sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }, "content_block_delta")
                : sse({ candidates: [{ content: { parts: [{ text: "partial" }] } }] });
        }
        if (scenario === "incomplete") res.end(partial);
        else if (scenario === "mid-event") {
          const unfinished = protocol === "bedrock-converse"
            ? encodeFrame({ ":event-type": "contentBlockDelta", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 1, delta: { text: "unfinished" } })).subarray(0, 20)
            : "data: {\"unfinished\":";
          res.end(protocol === "bedrock-converse" ? Buffer.concat([Buffer.from(partial), Buffer.from(unfinished)]) : `${partial}${unfinished}`);
        }
        else if (scenario === "malformed") {
          const invalid = protocol === "bedrock-converse"
            ? encodeFrame({ ":event-type": "contentBlockDelta", ":message-type": "event" }, "{")
            : "data: {invalid-json\n\n";
          res.end(protocol === "bedrock-converse" ? Buffer.concat([partial, invalid]) : `${partial}${invalid}`);
        } else res.write(partial);
        return;
      }
      if (scenario === "error") {
        res.writeHead(429, { "Content-Type": "application/json", "retry-after": "1" });
        return res.end(JSON.stringify({ error: { type: "rate_limit_exceeded", message: "slow down" } }));
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(reply(protocol, scenario));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, seen, requestReceived, responseClosed, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

const OPERATOR_FIXTURES = parseProvidersDocument({
  providers: {
    "azure-like": { label: "Azure-like", baseUrl: "http://127.0.0.1/openai/deployments/{d}", variables: { d: "gpt-4o" }, query: { "api-version": "2024-10-21" }, auth: "header", authHeader: "api-key", credentialEnv: "AZURE_LIKE_KEY" },
    "groq-like": { label: "Groq-like", baseUrl: "http://127.0.0.1/openai/v1", credentialEnv: "GROQ_LIKE_KEY", headers: { "X-Client": "nexus" } },
    "xapi-like": { label: "x-api-key style", protocol: "anthropic-messages", baseUrl: "http://127.0.0.1/v1", auth: "x-api-key", credentialEnv: "XAPI_LIKE_KEY", headers: { "anthropic-version": "2023-06-01" } },
    "responses-like": { label: "Responses style", protocol: "openai-responses", baseUrl: "http://127.0.0.1/v1", credentialEnv: "RESP_LIKE_KEY", omitParams: ["temperature"] },
    "gemini-like": { label: "Gemini style", protocol: "gemini-generate-content", baseUrl: "http://127.0.0.1/v1", credentialEnv: "GEMINI_LIKE_KEY" },
  },
});

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = { HOME: process.env.HOME };
  UsageLedger.resetGlobal();
  UsageLedger.global().limits = {};
  setCredentialAuthority({}, fs.mkdtempSync(path.join(os.tmpdir(), "nexus-matrix-home-")));
  setOperatorProviders(OPERATOR_FIXTURES);
});
afterEach(() => {
  setOperatorProviders([]);
  process.env.HOME = saved.HOME;
  UsageLedger.resetGlobal();
});

const keyed = () => allProviders().filter((d) => d.auth !== "oauth");
const OPERATION: Record<ProviderDefinition["protocol"], string> = { "openai-chat": "/chat/completions", "openai-responses": "/responses", "anthropic-messages": "/messages", "gemini-generate-content": "/models/model-x:streamGenerateContent" };
/** The path part of a definition's base URL; definitions with no URL (the operator supplies it) use a stand-in. */
const basePathOf = (def: ProviderDefinition) => (def.baseUrl ? new URL(def.baseUrl).pathname.replace(/\/+$/, "") : "/custom/v1");

const CATALOG = ["mistral", "groq", "togetherai", "deepseek", "xai", "fireworks-ai", "cerebras", "perplexity", "gemini", "cloudflare-workers-ai", "azure-openai", "bedrock-openai"];

describe("provider stream cancellation conformance", () => {
  const protocols: Array<{ id: string; protocol: ProviderDefinition["protocol"] }> = [
    { id: "compatible", protocol: "openai-chat" },
    { id: "openai", protocol: "openai-responses" },
    { id: "anthropic", protocol: "anthropic-messages" },
    { id: "gemini-like", protocol: "gemini-generate-content" },
    { id: "bedrock-cancel", protocol: "bedrock-converse" },
  ];

  for (const { id, protocol } of protocols) {
    test(`${protocol}: EOF without a terminal event is rejected as an incomplete stream`, { timeout: 10_000 }, async () => {
      const m = await mock(protocol, "incomplete");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock cancellation fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        const d = allProviders().find((provider) => provider.id === id)!;
        const config = { provider: d.id, endpoint: `${m.origin}${basePathOf(d)}`, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: os.tmpdir(), shell: "bash" } as HarnessConfig;
        await assert.rejects(
          new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, undefined, "req-incomplete"),
          (error: unknown) => error instanceof InferenceError && error.kind === "stream_incomplete",
        );
        assert.equal(m.seen.length, 1, "the partial request is not silently retried");
      } finally {
        await m.close();
        if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
        if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
        if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
      }
    });

    test(`${protocol}: EOF inside an event cannot complete a response`, { timeout: 10_000 }, async () => {
      const m = await mock(protocol, "mid-event");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock cancellation fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        const d = allProviders().find((provider) => provider.id === id)!;
        const config = { provider: d.id, endpoint: `${m.origin}${basePathOf(d)}`, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: os.tmpdir(), shell: "bash" } as HarnessConfig;
        await assert.rejects(
          new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, undefined, "req-mid-event"),
          (error: unknown) => error instanceof InferenceError && error.kind === "malformed_event",
        );
        assert.equal(m.seen.length, 1, "an incomplete event is not replayed");
      } finally {
        await m.close();
        if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
        if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
        if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
      }
    });

    test(`${protocol}: abort after partial output closes the provider stream without returning a result`, { timeout: 10_000 }, async () => {
      const m = await mock(protocol, "cancel");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      const controller = new AbortController();
      let tokenReceived!: () => void;
      const partialOutputReceived = new Promise<void>((resolve) => { tokenReceived = resolve; });
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock cancellation fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        const d = allProviders().find((provider) => provider.id === id)!;
        const config = { provider: d.id, endpoint: `${m.origin}${basePathOf(d)}`, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: os.tmpdir(), shell: "bash" } as HarnessConfig;
        const pending = new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, () => tokenReceived(), "req-cancel", controller.signal);
        const rejected = assert.rejects(pending, (error: any) => error instanceof InferenceError && error.kind === "aborted" && error.origin === "operator");
        await Promise.all([m.requestReceived, partialOutputReceived]);
        assert.equal(m.seen.length, 1, "the server accepted exactly one provider request");
        controller.abort();
        await m.responseClosed;
        await rejected;
      } finally {
        setOperatorProviders([]);
        for (const [key, value] of [["AWS_ACCESS_KEY_ID", savedAws.id], ["AWS_SECRET_ACCESS_KEY", savedAws.key], ["AWS_REGION", savedAws.region]] as const) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        await m.close();
      }
    });

    test(`${protocol}: cancellation after partial output settles the durable operation as unknown`, { timeout: 10_000 }, async (t) => {
      const m = await mock(protocol, "cancel");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-wire-cancel-op-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const controller = new AbortController();
      let partialReceived!: () => void;
      const partial = new Promise<void>((resolve) => { partialReceived = resolve; });
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock cancellation fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        const d = allProviders().find((provider) => provider.id === id)!;
        const endpoint = `${m.origin}${basePathOf(d)}`;
        const config = { provider: d.id, endpoint, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: root, shell: "bash" } as HarnessConfig;
        const workspace = path.join(root, "workspace");
        const stateDir = path.join(root, "state");
        const home = path.join(root, "home");
        fs.mkdirSync(workspace);
        fs.mkdirSync(home);
        const store = new OperationStore(workspace, stateDir, home);
        const state = newOperation(
          `op-provider-cancel-${protocol}`,
          "Persist provider cancellation as an unknown outcome",
          [{ id: "unit", prompt: "one bounded provider request" }],
          [{ id: "provider", provider: "https://provider.invalid", endpoint, model: "model-x", capabilities: ["tools"], rank: 0 }],
          Date.now(),
          { maxInferenceCalls: 1 },
        );
        const runner = new OperationRunner(state, {
          executor: {
            run: async () => {
              try {
                await new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, () => partialReceived(), "req-cancel", controller.signal);
                return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
              } catch (error) {
                expectError(error, /Inference request aborted by operator/);
                return { kind: "failed", cause: "EXECUTION_FAILED", reason: "provider stream cancelled after dispatch", question: "The provider response was interrupted.", options: [] };
              }
            },
          },
          persist: (saved) => store.save(saved),
        });

        const running = runner.run();
        await partial;
        controller.abort(new Error("operator cancelled provider stream"));
        const result = await running;
        const durable = store.load(state.id);
        assert.notEqual(result.status, "COMPLETE", "partial provider output cannot complete the unit");
        assert.equal(m.seen.length, 1, "cancellation does not dispatch another provider request");
        assert.equal(durable.inferenceCalls, 1, "the admitted request remains charged");
        assert.equal(durable.inferenceOutcomeUnknowns, 1, "the incomplete dispatched stream is durably unknown");
        assert.deepEqual(durable.pendingInferenceCalls, [], "the unknown outcome is settled, not left pending");
      } finally {
        await m.close();
        if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
        if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
        if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
      }
    });

    test(`${protocol}: a post-dispatch stream timeout settles durable state as unknown without replay`, { timeout: 10_000 }, async (t) => {
      const m = await mock(protocol, "stall");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      const timeoutEnv = {
        total: process.env.LOCAL_LLM_TIMEOUT_MS,
        idle: process.env.LOCAL_LLM_IDLE_TIMEOUT_MS,
        firstByte: process.env.LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS,
      };
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-timeout-op-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock timeout fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        process.env.LOCAL_LLM_TIMEOUT_MS = "300";
        process.env.LOCAL_LLM_IDLE_TIMEOUT_MS = "1000";
        process.env.LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS = "1000";
        const d = allProviders().find((provider) => provider.id === id)!;
        const endpoint = `${m.origin}${basePathOf(d)}`;
        const config = { provider: d.id, endpoint, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: root, shell: "bash" } as HarnessConfig;
        const workspace = path.join(root, "workspace");
        const stateDir = path.join(root, "state");
        const home = path.join(root, "home");
        fs.mkdirSync(workspace);
        fs.mkdirSync(home);
        const store = new OperationStore(workspace, stateDir, home);
        const state = newOperation(
          `op-provider-timeout-${protocol}`,
          "Persist provider stream timeout as an unknown outcome",
          [{ id: "unit", prompt: "one bounded provider request" }],
          [{ id: "provider", provider: "https://provider.invalid", endpoint, model: "model-x", capabilities: ["tools"], rank: 0 }],
          Date.now(),
          { maxInferenceCalls: 1 },
        );
        const runner = new OperationRunner(state, {
          executor: {
            run: async () => {
              try {
                await new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, undefined, "req-timeout");
                return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
              } catch (error) {
                expectError(error, /Total inference timeout of 0\.3s exceeded/);
                return { kind: "failed", cause: "EXECUTION_FAILED", reason: "provider stream timed out after dispatch", question: "The provider response timed out.", options: [] };
              }
            },
          },
          persist: (saved) => store.save(saved),
        });

        const result = await runner.run();
        const durable = store.load(state.id);
        assert.notEqual(result.status, "COMPLETE", "a timed-out partial response cannot complete the unit");
        assert.equal(m.seen.length, 1, "a timed-out request is not replayed");
        assert.equal(durable.inferenceCalls, 1, "the admitted request remains charged");
        assert.equal(durable.inferenceOutcomeUnknowns, 1, "the dispatched incomplete response is durably unknown");
        assert.deepEqual(durable.pendingInferenceCalls, [], "the unknown outcome is settled, not left pending");
        await m.responseClosed;
      } finally {
        await m.close();
        if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
        if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
        if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
        if (timeoutEnv.total === undefined) delete process.env.LOCAL_LLM_TIMEOUT_MS; else process.env.LOCAL_LLM_TIMEOUT_MS = timeoutEnv.total;
        if (timeoutEnv.idle === undefined) delete process.env.LOCAL_LLM_IDLE_TIMEOUT_MS; else process.env.LOCAL_LLM_IDLE_TIMEOUT_MS = timeoutEnv.idle;
        if (timeoutEnv.firstByte === undefined) delete process.env.LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS; else process.env.LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS = timeoutEnv.firstByte;
      }
    });

    test(`${protocol}: malformed event after partial output fails closed`, { timeout: 10_000 }, async () => {
      const m = await mock(protocol, "malformed");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock cancellation fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        const d = allProviders().find((provider) => provider.id === id)!;
        const config = { provider: d.id, endpoint: `${m.origin}${basePathOf(d)}`, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: os.tmpdir(), shell: "bash" } as HarnessConfig;
        await assert.rejects(
          new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, undefined, "req-malformed"),
          (error: unknown) => error instanceof InferenceError && error.kind === "malformed_event",
        );
        assert.equal(m.seen.length, 1, "a malformed provider response is not replayed");
      } finally {
        await m.close();
        if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
        if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
        if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
      }
    });

    test(`${protocol}: malformed event settles durable operation as unknown without replay`, { timeout: 10_000 }, async (t) => {
      const m = await mock(protocol, "malformed");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-malformed-op-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock malformed fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        const d = allProviders().find((provider) => provider.id === id)!;
        const endpoint = `${m.origin}${basePathOf(d)}`;
        const config = { provider: d.id, endpoint, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: root, shell: "bash" } as HarnessConfig;
        const workspace = path.join(root, "workspace");
        const stateDir = path.join(root, "state");
        const home = path.join(root, "home");
        fs.mkdirSync(workspace);
        fs.mkdirSync(home);
        const store = new OperationStore(workspace, stateDir, home);
        const state = newOperation(
          `op-provider-malformed-${protocol}`,
          "Persist malformed provider response as an unknown outcome",
          [{ id: "unit", prompt: "one bounded provider request" }],
          [{ id: "provider", provider: "https://provider.invalid", endpoint, model: "model-x", capabilities: ["tools"], rank: 0 }],
          Date.now(),
          { maxInferenceCalls: 1 },
        );
        const runner = new OperationRunner(state, {
          executor: {
            run: async () => {
              try {
                await new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, undefined, "req-malformed-operation");
                return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
              } catch (error) {
                expectError(error, /Malformed stream event/);
                return { kind: "failed", cause: "EXECUTION_FAILED", reason: "provider stream was malformed after dispatch", question: "The provider response was malformed.", options: [] };
              }
            },
          },
          persist: (saved) => store.save(saved),
        });

        const result = await runner.run();
        const durable = store.load(state.id);
        assert.notEqual(result.status, "COMPLETE", "malformed provider output cannot complete the unit");
        assert.equal(m.seen.length, 1, "a malformed dispatched request is not replayed");
        assert.equal(durable.inferenceCalls, 1, "the admitted request remains charged");
        assert.equal(durable.inferenceOutcomeUnknowns, 1, "the dispatched malformed response is durably unknown");
        assert.deepEqual(durable.pendingInferenceCalls, [], "the unknown outcome is settled, not left pending");
      } finally {
        await m.close();
        if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
        if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
        if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
      }
    });

    test(`${protocol}: malformed stream settlement-save failure stays pending until recovery`, { timeout: 10_000 }, async (t) => {
      const m = await mock(protocol, "malformed");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-provider-malformed-settlement-save-fail-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock cancellation fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        const d = allProviders().find((provider) => provider.id === id)!;
        const endpoint = `${m.origin}${basePathOf(d)}`;
        const config = { provider: d.id, endpoint, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: root, shell: "bash" } as HarnessConfig;
        const workspace = path.join(root, "workspace");
        const stateDir = path.join(root, "state");
        const home = path.join(root, "home");
        fs.mkdirSync(workspace);
        fs.mkdirSync(home);
        const store = new OperationStore(workspace, stateDir, home);
        const state = newOperation(
          `op-provider-malformed-persist-fail-${protocol}`,
          "Keep malformed streamed response settlement recoverable",
          [{ id: "unit", prompt: "one bounded provider request" }],
          [{ id: "provider", provider: "https://provider.invalid", endpoint, model: "model-x", capabilities: ["tools"], rank: 0 }],
          Date.now(),
          { maxInferenceCalls: 1 },
        );
        store.save(state);
        let settlementFailureInjected = false;
        const runner = new OperationRunner(state, {
          executor: {
            run: async () => {
              try {
                await new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, undefined, "req-malformed-settlement-fail");
                return { kind: "completed", summary: "unexpected success", outcome: "NOT_REQUIRED" };
              } catch (error) {
                if (error instanceof InferenceAdmissionPersistenceError) throw error;
                if (error instanceof InferenceError) {
                  return { kind: "failed", cause: "EXECUTION_FAILED", reason: "provider stream was malformed after dispatch", question: "The provider response was malformed.", options: [] };
                }
                throw error;
              }
            },
          },
          persist: (saved) => {
            if (!settlementFailureInjected && saved.inferenceCalls === 1 && saved.inferenceOutcomeUnknowns === 1 && saved.pendingInferenceCalls?.length === 0) {
              settlementFailureInjected = true;
              throw new Error(`injected ${protocol} malformed-stream settlement persistence failure`);
            }
            store.save(saved);
          },
        });

        const result = await runner.run();
        assert.equal(settlementFailureInjected, true, `${protocol}: the unknown-settlement save failure was injected`);
        assert.equal(m.seen.length, 1, `${protocol}: the malformed request was dispatched once`);
        assert.equal(result.status, "PAUSED", `${protocol}: failed persistence stops the operation`);
        const durable = store.load(state.id);
        assert.equal(durable.inferenceCalls, 1, `${protocol}: the dispatched request remains charged`);
        assert.deepEqual(durable.pendingInferenceCalls, [1], `${protocol}: failed persistence retains the durable dispatch marker`);
        assert.equal(durable.inferenceOutcomeUnknowns, 0, `${protocol}: unknown is not claimed before its persistence succeeds`);

        let executorCalled = false;
        let prepared = false;
        const recovered = await driveOperation(durable, {
          store,
          entry: "existing",
          resumeAfterDecision: true,
          executor: { run: async () => { executorCalled = true; throw new Error("recovery must not replay the malformed provider request"); } },
          prepare: () => { prepared = true; throw new Error("recovery must reconcile before preparing the unit"); },
        });
        assert.equal(executorCalled, false, `${protocol}: recovery does not call the executor before reconciliation`);
        assert.equal(prepared, false, `${protocol}: recovery does not prepare the unit before reconciliation`);
        assert.equal(recovered.inferenceCalls, 1, `${protocol}: recovery does not refund the dispatched request`);
        assert.equal(recovered.inferenceOutcomeUnknowns, 1, `${protocol}: recovery durably records the unknown outcome`);
        assert.deepEqual(recovered.pendingInferenceCalls, [], `${protocol}: recovery clears pending only after recording unknown`);
        assert.notEqual(recovered.status, "COMPLETE", `${protocol}: malformed partial output cannot become successful work`);
        assert.equal(m.seen.length, 1, `${protocol}: recovery sends no duplicate provider request`);
      } finally {
        await m.close();
        if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
        if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
        if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
      }
    });

    test(`${protocol}: a stalled stream stops at the finite total timeout without replay`, { timeout: 10_000 }, async () => {
      const m = await mock(protocol, "stall");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      const timeoutEnv = {
        total: process.env.LOCAL_LLM_TIMEOUT_MS,
        idle: process.env.LOCAL_LLM_IDLE_TIMEOUT_MS,
        firstByte: process.env.LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS,
      };
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock cancellation fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        process.env.LOCAL_LLM_TIMEOUT_MS = "300";
        process.env.LOCAL_LLM_IDLE_TIMEOUT_MS = "1000";
        process.env.LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS = "1000";
        const d = allProviders().find((provider) => provider.id === id)!;
        const config = { provider: d.id, endpoint: `${m.origin}${basePathOf(d)}`, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: os.tmpdir(), shell: "bash" } as HarnessConfig;
        await assert.rejects(
          new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, undefined, "req-stall"),
          (error: unknown) => error instanceof InferenceError && error.kind === "timeout",
        );
        assert.equal(m.seen.length, 1, "a timed-out response is not replayed");
        await m.responseClosed;
      } finally {
        await m.close();
        if (savedAws.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = savedAws.id;
        if (savedAws.key === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = savedAws.key;
        if (savedAws.region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedAws.region;
        if (timeoutEnv.total === undefined) delete process.env.LOCAL_LLM_TIMEOUT_MS; else process.env.LOCAL_LLM_TIMEOUT_MS = timeoutEnv.total;
        if (timeoutEnv.idle === undefined) delete process.env.LOCAL_LLM_IDLE_TIMEOUT_MS; else process.env.LOCAL_LLM_IDLE_TIMEOUT_MS = timeoutEnv.idle;
        if (timeoutEnv.firstByte === undefined) delete process.env.LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS; else process.env.LOCAL_LLM_FIRST_BYTE_TIMEOUT_MS = timeoutEnv.firstByte;
      }
    });
  }

  for (const { id, protocol } of protocols) {
    test(`${protocol}: abort during a buffered response suppresses later output and completion`, { timeout: 10_000 }, async () => {
      const m = await mock(protocol, "cancel-buffered");
      const savedAws = { id: process.env.AWS_ACCESS_KEY_ID, key: process.env.AWS_SECRET_ACCESS_KEY, region: process.env.AWS_REGION };
      const controller = new AbortController();
      const tokens: string[] = [];
      try {
        if (protocol === "bedrock-converse") {
          process.env.AWS_ACCESS_KEY_ID = "AKIDTEST";
          process.env.AWS_SECRET_ACCESS_KEY = "secret-test-value";
          process.env.AWS_REGION = "us-east-1";
          setOperatorProviders([...OPERATOR_FIXTURES, parseProvidersDocument({ providers: {
            "bedrock-cancel": { label: "Bedrock cancellation fixture", protocol: "bedrock-converse", baseUrl: "http://127.0.0.1/v1", auth: "sigv4" },
          } })[0]!]);
        }
        const d = allProviders().find((provider) => provider.id === id)!;
        const config = { provider: d.id, endpoint: `${m.origin}${basePathOf(d)}`, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: os.tmpdir(), shell: "bash" } as HarnessConfig;
        await assert.rejects(
          new LocalLlmClient(config).chatCompletionStream(
            msgs,
            TOOLS,
            (token) => {
              tokens.push(token);
              if (tokens.length === 1) controller.abort();
            },
            "req-cancel-buffered",
            controller.signal,
          ),
          (error: unknown) =>
            error instanceof InferenceError &&
            error.kind === "aborted" &&
            error.origin === "operator" &&
            error.partialText === "partial",
        );
        assert.deepEqual(tokens, ["partial"], "no output from events buffered after cancellation may escape");
        assert.equal(m.seen.length, 1, "buffered cancellation does not dispatch another provider request");
      } finally {
        setOperatorProviders([]);
        for (const [key, value] of [["AWS_ACCESS_KEY_ID", savedAws.id], ["AWS_SECRET_ACCESS_KEY", savedAws.key], ["AWS_REGION", savedAws.region]] as const) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        await m.close();
      }
    });
  }
});

describe("per-definition request shape and reply parsing", () => {
  test("the matrix covers every key-authenticated definition: built-in, shipped catalog and operator", () => {
    assert.deepEqual(keyed().map((d) => d.id), ["openrouter", "openai", "anthropic", "compatible", ...CATALOG, "azure-like", "groq-like", "xapi-like", "responses-like", "gemini-like"]);
  });

  for (const def of allProviders().filter((d) => d.auth !== "oauth").concat(OPERATOR_FIXTURES)) {
    const scenarios: Scenario[] = def.protocol === "openai-chat" ? ["text", "tool", "reasoning", "truncated", "error", "post-terminal"] : ["text", "tool", "truncated", "post-terminal"];
    for (const scenario of scenarios) {
      test(`${def.id}: ${scenario}`, async () => {
        setOperatorProviders(OPERATOR_FIXTURES);
        const d = allProviders().find((x) => x.id === def.id)!;
        const m = await mock(d.protocol, scenario);
        try {
          const basePath = basePathOf(d);
          const config = { provider: d.id, endpoint: `${m.origin}${basePath}`, model: "model-x", apiKey: KEY, maxSteps: 2, temperature: 0.2, workspace: os.tmpdir(), shell: "bash" } as HarnessConfig;
          const client = new LocalLlmClient(config);
          if (scenario === "error") {
            await assert.rejects(client.chatCompletionStream(msgs, TOOLS, undefined, "req-matrix"), (e: any) => e instanceof InferenceError && e.httpStatus === 429);
          } else if (scenario === "truncated") {
            await assert.rejects(client.chatCompletionStream(msgs, TOOLS, undefined, "req-matrix"), (e: any) => e instanceof InferenceError && e.kind === "output_truncated");
            assert.equal(m.seen.length, 1, "reported truncation is not retried");
          } else if (scenario === "post-terminal") {
            await assert.rejects(client.chatCompletionStream(msgs, TOOLS, undefined, "req-matrix"), (e: any) => e instanceof InferenceError && e.kind === "malformed_event");
            assert.equal(m.seen.length, 1, "invalid events after a terminal marker are not replayed");
          } else {
            const out = await client.chatCompletionStream(msgs, TOOLS, undefined, "req-matrix");
            if (scenario === "tool") assert.deepEqual(out.tool_calls, [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }]);
            else {
              assert.equal(out.content, "hello", scenario === "reasoning" ? "reasoning text is not part of the answer" : undefined);
              if (scenario === "text") {
                assert.deepEqual(client.getLastUsage(), { inputTokens: 3, outputTokens: 2 }, "provider usage is normalized without changing its input/output provenance");
                const expected = {
                  "openai-chat": ["chat-response-1", "chat-effective-model"],
                  "openai-responses": ["responses-response-1", "responses-effective-model"],
                  "anthropic-messages": ["anthropic-message-1", "anthropic-effective-model"],
                  "gemini-generate-content": ["gemini-response-1", "gemini-effective-model"],
                  "bedrock-converse": [undefined, undefined],
                }[d.protocol];
                assert.ok(expected, `identity expectation exists for ${d.protocol}`);
                assert.equal(client.getLastEffectiveModel(), expected[1], "provider-reported model identity remains available through the client");
                const receipt = UsageLedger.global().all()[0];
                assert.equal(receipt.providerRequestId, expected[0], "provider request identity is recorded in the inference receipt");
                assert.equal(receipt.effectiveModel, expected[1], "effective model identity is recorded in the inference receipt");
              }
            }
          }

          const req = m.seen[0];
          const conn = connectionFor(d.id, "model-x");
          assert.equal(req.method, "POST");
          const url = new URL(req.url, "http://x");
          assert.equal(url.pathname, `${basePath}${OPERATION[conn.protocol]}`);
          assert.deepEqual(Object.fromEntries(url.searchParams), {
            ...(d.query ?? {}),
            ...(conn.protocol === "gemini-generate-content" ? { alt: "sse" } : {}),
          });
          // Exactly the credential header the definition declares carries the key; no other header does.
          const carrying = Object.entries(req.headers).filter(([, v]) => String(v).includes(KEY)).map(([k]) => k);
          const expected = conn.auth === "x-api-key" ? "x-api-key" : conn.auth === "header" ? conn.authHeader!.toLowerCase() : "authorization";
          assert.deepEqual(carrying, [expected]);
          for (const [k, v] of Object.entries(d.staticHeaders ?? {})) assert.equal(req.headers[k.toLowerCase()], v);
          assert.equal(req.headers["x-task-class"], undefined);
          if (conn.protocol !== "gemini-generate-content") assert.equal(req.body.stream, true);
          for (const p of d.omitParams ?? []) assert.equal(req.body[p], undefined, `${p} is never sent`);
        } finally { await m.close(); }
      });
    }
  }
});

describe("sign-in-only definitions", () => {
  test("chatgpt and copilot carry no key variable and resolve their tokens per request", () => {
    for (const id of ["chatgpt", "copilot"]) {
      const def = allProviders().find((d) => d.id === id)!;
      assert.equal(def.auth, "oauth");
      assert.equal(def.credentialEnv, undefined);
    }
    assert.deepEqual(connectionFor("chatgpt").omitParams, ["temperature", "max_output_tokens"]);
    assert.equal(connectionFor("chatgpt").streamOnly, true);
    assert.equal(connectionFor("copilot", "gpt-5").protocol, "openai-responses");
  });
});

describe("audit remediation regressions", () => {
  test("Gemini streaming MALFORMED_FUNCTION_CALL maps parser.result() ProviderStreamError to typed malformed_event", async () => {
    setOperatorProviders(OPERATOR_FIXTURES);
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          sse({
            candidates: [
              {
                content: { role: "model", parts: [{ text: "partial-gemini" }] },
                finishReason: "MALFORMED_FUNCTION_CALL",
              },
            ],
            responseId: "gem-malformed-1",
            modelVersion: "gemini-2.5-pro",
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const d = allProviders().find((p) => p.id === "gemini-like")!;
      const config = {
        provider: d.id,
        endpoint: `${origin}${basePathOf(d)}`,
        model: "model-x",
        apiKey: KEY,
        maxSteps: 2,
        temperature: 0.2,
        workspace: os.tmpdir(),
        shell: "bash",
      } as HarnessConfig;
      await assert.rejects(
        new LocalLlmClient(config).chatCompletionStream(msgs, TOOLS, undefined, "req-gemini-malformed"),
        (error: unknown) =>
          error instanceof InferenceError &&
          error.kind === "malformed_event" &&
          error.origin === "provider" &&
          error.partialText === "partial-gemini",
      );
    } finally {
      setOperatorProviders([]);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("mid-chunk abort preserves partialText and stops buffered tool-call frames in readChatStream and readSse", async () => {
    // 1. End-to-end openai-chat: single chunk contains text delta followed by tool-call delta.
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          sse({ id: "c1", choices: [{ index: 0, delta: { content: "before-abort" } }] }) +
          sse({
            id: "c1",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
                },
                finish_reason: "tool_calls",
              },
            ],
          }) +
          "data: [DONE]\n\n",
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const controller = new AbortController();
      const config = {
        provider: "compatible",
        endpoint: `${origin}/v1`,
        model: "model-x",
        apiKey: KEY,
        maxSteps: 2,
        temperature: 0.2,
        workspace: os.tmpdir(),
        shell: "bash",
      } as HarnessConfig;
      await assert.rejects(
        new LocalLlmClient(config).chatCompletionStream(
          msgs,
          TOOLS,
          () => controller.abort(),
          "req-abort-tool-delta",
          controller.signal,
        ),
        (error: unknown) =>
          error instanceof InferenceError &&
          error.kind === "aborted" &&
          error.origin === "operator" &&
          error.partialText === "before-abort",
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 2. Direct readChatStream with no onToken callback: abort between buffered tool-call frames stops parsing.
    const chatAc = new AbortController();
    const chatParser = chatStreamParser();
    const origLine = chatParser.line.bind(chatParser);
    let chatFrames = 0;
    chatParser.line = (raw: string) => {
      origLine(raw);
      if (raw.startsWith("data:")) {
        chatFrames++;
        if (chatFrames === 1) chatAc.abort(new DOMException("aborted", "AbortError"));
      }
    };
    const chatChunk = new TextEncoder().encode(
      sse({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] }) +
      sse({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }, finish_reason: "tool_calls" }] }),
    );
    const chatBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(chatChunk);
        c.close();
      },
    });
    await assert.rejects(() => readChatStream(chatBody, chatParser, undefined, chatAc.signal), /aborted/i);
    assert.equal(chatFrames, 1, "buffered tool-call frames after abort must not be parsed in readChatStream");

    // 3. Direct readSse: abort between buffered SSE events stops dispatching subsequent events.
    const sseAc = new AbortController();
    let sseEvents = 0;
    const sseChunk = new TextEncoder().encode(
      sse({ type: "content_block_start", index: 0 }, "content_block_start") +
      sse({ type: "content_block_delta", index: 0 }, "content_block_delta"),
    );
    const sseBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(sseChunk);
        c.close();
      },
    });
    await assert.rejects(
      () =>
        readSse(
          sseBody,
          () => {
            sseEvents++;
            if (sseEvents === 1) sseAc.abort(new DOMException("aborted", "AbortError"));
          },
          undefined,
          sseAc.signal,
        ),
      /aborted/i,
    );
    assert.equal(sseEvents, 1, "buffered SSE events after abort must not be dispatched in readSse");
  });
});

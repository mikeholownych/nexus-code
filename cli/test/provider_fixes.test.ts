/**
 * Small provider fixes (PLAN-05 PR-5c): a content filter ending a Responses reply is a refusal, not an interrupted
 * stream to retry (PRV-16); a key-less compatible server the operator declared is listed as connected (PRV-14);
 * addFallbackEndpoint pins provider connections (PRV-13); stream parser robustness for tool names, object arguments,
 * and reasoning content (REQ-PRV-105).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import { parseResponsesResponse, responsesStreamParser } from "../src/protocols/openai_responses.js";
import { UsageLedger } from "../src/usage.js";
import { connectionOf } from "../src/model_catalog.js";
import { LocalLlmClient } from "../src/client.js";

async function server(handler: (req: http.IncomingMessage, body: any, res: http.ServerResponse) => void) {
  const seen: any[] = [];
  const s = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any = null;
      try { body = JSON.parse(raw); } catch {}
      seen.push({ url: req.url, body });
      handler(req, body, res);
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return {
    url: `http://127.0.0.1:${(s.address() as any).port}/v1`,
    seen,
    close: () => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); }),
  };
}
const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

test("a Responses reply stopped by a content filter is a refusal; one cut at the output limit is truncation", () => {
  const output = [{ type: "message", content: [{ type: "output_text", text: "partial" }] }];
  assert.equal(parseResponsesResponse({ status: "incomplete", incomplete_details: { reason: "content_filter" }, output }, "openai", false).finish, "refusal");
  assert.equal(parseResponsesResponse({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output }, "openai", false).finish, "length");
});

test("a compatible server declared key-less by the operator is connected (PRV-14)", () => {
  const saved = { auth: process.env.NEXUS_COMPATIBLE_AUTH, url: process.env.NEXUS_COMPATIBLE_BASE_URL, key: process.env.NEXUS_COMPATIBLE_API_KEY };
  try {
    delete process.env.NEXUS_COMPATIBLE_API_KEY;
    process.env.NEXUS_COMPATIBLE_BASE_URL = "http://127.0.0.1:8000/v1";
    delete process.env.NEXUS_COMPATIBLE_AUTH;
    assert.equal(connectionOf("compatible").connected, false);
    process.env.NEXUS_COMPATIBLE_AUTH = "none";
    const c = connectionOf("compatible");
    assert.equal(c.connected, true);
    assert.match(String(c.source), /NEXUS_COMPATIBLE_AUTH=none/);
  } finally {
    for (const [k, v] of [["NEXUS_COMPATIBLE_AUTH", saved.auth], ["NEXUS_COMPATIBLE_BASE_URL", saved.url], ["NEXUS_COMPATIBLE_API_KEY", saved.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("addFallbackEndpoint is a no-op on pinned provider connections and normalizes local endpoints (PRV-13)", () => {
  const localClient = new LocalLlmClient({ endpoint: "http://127.0.0.1:8000/v1", model: "m", workspace: "/tmp", maxSteps: 1 } as any);
  localClient.addFallbackEndpoint("http://127.0.0.1:9000");
  assert.deepEqual(localClient.getEndpoints(), ["http://127.0.0.1:8000/v1", "http://127.0.0.1:9000/v1"]);
  // Duplicate is ignored
  localClient.addFallbackEndpoint("http://127.0.0.1:9000/v1");
  assert.deepEqual(localClient.getEndpoints(), ["http://127.0.0.1:8000/v1", "http://127.0.0.1:9000/v1"]);

  // Pinned provider connection ignores fallback endpoints
  const pinnedClient = new LocalLlmClient({ endpoint: "https://openrouter.ai/api/v1", model: "openai/gpt-4o", provider: "openrouter", apiKey: "sk-or-test", workspace: "/tmp", maxSteps: 1 } as any);
  pinnedClient.addFallbackEndpoint("http://127.0.0.1:9000");
  assert.deepEqual(pinnedClient.getEndpoints(), ["https://openrouter.ai/api/v1"]);
});

test("stream parser handles tool name chunks, repeated tool names, and object arguments (PRV-04 / REQ-PRV-105)", async () => {
  const srv = await server((_req, _body, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    // Chunk 1: first part of name
    res.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read_", arguments: '{"path":' } }] } }] }));
    // Chunk 2: second part of name
    res.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "file", arguments: '"foo.txt"}' } }] } }] }));
    // Chunk 3: repeated full name in later delta (should not be appended)
    res.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "read_file" } }] } }] }));
    // Chunk 4: second tool call with object-typed arguments and missing index
    res.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{ id: "call_2", function: { name: "run_command", arguments: { command: "ls -la" } } }] } }] }));
    // Chunk 5: finish
    res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    res.end("data: [DONE]\n\n");
  });
  try {
    const c = new LocalLlmClient({ endpoint: srv.url, model: "m", workspace: "/tmp", maxSteps: 1 } as any);
    const reply = await c.chatCompletionStream([{ role: "user", content: "hi" }], [], undefined, "req-stream-tools");
    assert.ok(reply.tool_calls);
    assert.equal(reply.tool_calls.length, 2);
    assert.equal(reply.tool_calls[0].function.name, "read_file");
    assert.equal(reply.tool_calls[0].function.arguments, '{"path":"foo.txt"}');
    assert.equal(reply.tool_calls[1].function.name, "run_command");
    assert.equal(reply.tool_calls[1].function.arguments, '{"command":"ls -la"}');
  } finally {
    await srv.close();
  }
});

test("non-streaming chat completion serializes object-typed tool arguments (REQ-PRV-105)", async () => {
  const srv = await server((_req, _body, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_obj",
            type: "function",
            function: {
              name: "write_file",
              arguments: { path: "hello.txt", content: "world" },
            },
          }],
        },
        finish_reason: "tool_calls",
      }],
    }));
  });
  try {
    const c = new LocalLlmClient({ endpoint: srv.url, model: "m", workspace: "/tmp", maxSteps: 1 } as any);
    const reply = await c.chatCompletion([{ role: "user", content: "hi" }], [], "req-nonstream-tools");
    assert.ok(reply.tool_calls);
    assert.equal(reply.tool_calls.length, 1);
    assert.equal(reply.tool_calls[0].function.name, "write_file");
    assert.equal(typeof reply.tool_calls[0].function.arguments, "string");
    assert.deepEqual(JSON.parse(reply.tool_calls[0].function.arguments), { path: "hello.txt", content: "world" });
  } finally {
    await srv.close();
  }
});

test("stream parser captures delta.reasoning_content and delta.reasoning (REQ-PRV-105)", async () => {
  const srv = await server((_req, _body, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse({ choices: [{ index: 0, delta: { reasoning_content: "thinking step 1; " } }] }));
    res.write(sse({ choices: [{ index: 0, delta: { reasoning_content: "thinking step 2" } }] }));
    res.write(sse({ choices: [{ index: 0, delta: { content: "Final answer." }, finish_reason: "stop" }] }));
    res.end("data: [DONE]\n\n");
  });
  try {
    const c = new LocalLlmClient({ endpoint: srv.url, model: "m", workspace: "/tmp", maxSteps: 1 } as any);
    const reply = await c.chatCompletionStream([{ role: "user", content: "hi" }], [], undefined, "req-stream-reasoning");
    assert.equal(reply.content, "Final answer.");
    assert.equal((reply as any).reasoning_content, "thinking step 1; thinking step 2");
  } finally {
    await srv.close();
  }
});

test("only affirmative completion evidence completes a Responses reply (DR22/D38)", () => {
  const output = [{ type: "message", content: [{ type: "output_text", text: "partial" }] }];
  const parse = (extra: object) => parseResponsesResponse({ output, ...extra }, "openai", false).finish;
  assert.equal(parse({ status: "completed", error: null, incomplete_details: null }), "stop");
  for (const status of [undefined, "queued", "in_progress", "cancelled", "something_new"]) {
    assert.equal(parse({ status }), "incomplete", String(status));
  }
  assert.equal(parse({ status: "incomplete" }), "incomplete", "incomplete without a reason");
  assert.throws(() => parse({ status: "failed", error: { message: "boom" } }), /Response failed: boom/);
  assert.throws(() => parse({ status: "completed", error: { message: "boom" } }), /Response failed: boom/);
  assert.throws(() => parse({ status: "completed", incomplete_details: { reason: "max_output_tokens" } }), /inconsistent/);
});

test("a Responses stream's terminal event is not overridden or contradicted by its nested status (DR22/D38)", () => {
  const output = [{ type: "message", content: [{ type: "output_text", text: "partial" }] }];
  const run = (type: string, response: object | undefined) => {
    const parser = responsesStreamParser("openai", false);
    parser.event(undefined, { type: "response.output_item.done", output_index: 0, item: output[0] });
    parser.event(undefined, { type, ...(response ? { response } : {}) });
    return parser.result();
  };
  // The completed-output fallback: an empty final output is filled from the done items.
  assert.equal(run("response.completed", { status: "completed", output: [] }).text, "partial");
  assert.equal(run("response.completed", { output }).finish, "stop", "the event name is completion evidence");
  assert.equal(run("response.incomplete", undefined).finish, "incomplete");
  assert.equal(run("response.incomplete", { output }).finish, "incomplete");
  assert.equal(run("response.incomplete", { output, status: "completed" }).finish, "incomplete");
  assert.equal(run("response.incomplete", { output, incomplete_details: { reason: "max_output_tokens" } }).finish, "length");
  assert.equal(run("response.incomplete", { output, incomplete_details: { reason: "content_filter" } }).finish, "refusal");
  for (const status of ["incomplete", "cancelled", "in_progress", "queued", "something_new"]) {
    assert.throws(() => run("response.completed", { output, status }), /inconsistent/, status);
  }
  assert.throws(() => run("response.completed", { output, incomplete_details: { reason: "content_filter" } }), /inconsistent/);
  assert.throws(() => run("response.completed", { output, status: "failed", error: { message: "boom" } }), /Response failed: boom/);
  assert.throws(() => run("response.incomplete", { output, status: "failed", error: { message: "boom" } }), /Response failed: boom/);
});

test("a Responses reply without completion evidence yields no successful receipt (DR22/D38)", async () => {
  const srv = await server((_req, _body, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "r1", status: "in_progress", output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }] }));
  });
  try {
    UsageLedger.resetGlobal();
    const client = new LocalLlmClient({ endpoint: srv.url, model: "gpt-test", provider: "openai", apiKey: "sk-test", workspace: os.tmpdir(), maxSteps: 1 } as any);
    await assert.rejects(client.chatCompletion([{ role: "user", content: "hi" }], []), (e: any) => e.kind === "stream_incomplete");
    assert.deepEqual(UsageLedger.global().all().map((r) => r.outcome), ["failed"]);
  } finally {
    UsageLedger.resetGlobal();
    await srv.close();
  }
});

test("Responses stream refusal delta is not forwarded as a token and ends as refusal", () => {
  const forwarded: string[] = [];
  const p = responsesStreamParser("openai", false, (t) => forwarded.push(t));
  p.event("", { type: "response.output_text.delta", delta: "partial answer" });
  p.event("", { type: "response.refusal.delta", delta: "I cannot do that" });
  assert.equal(p.text(), "partial answer", "refusal text stays out of the streamed text that abort paths report");
  assert.deepEqual(forwarded, ["partial answer"], "refusal delta must not be forwarded via onToken");
  const r = p.result();
  assert.equal(r.finish, "refusal");
  assert.equal(r.text, "I cannot do that");
});

test("Responses stream refusal delta overrides completed function-call payload", () => {
  const forwarded: string[] = [];
  const p = responsesStreamParser("openai", false, (t) => forwarded.push(t));
  p.event("", { type: "response.refusal.delta", delta: "refused" });
  p.event("", {
    type: "response.completed",
    response: {
      id: "resp_1",
      model: "m",
      status: "completed",
      output: [{ type: "function_call", call_id: "call_1", name: "run_command", arguments: "ls", status: "completed" }],
    },
  });
  const r = p.result();
  assert.equal(r.finish, "refusal");
  assert.equal(r.text, "refused");
  assert.equal(r.message.refusal, "refused");
  assert.equal(r.message.tool_calls, undefined, "no tool call may be returned after refusal");
  assert.deepEqual(forwarded, [], "refusal delta must not be forwarded via onToken");
});

test("Responses refusal takes precedence over max_output_tokens status override", () => {
  const p = responsesStreamParser("openai", false);
  p.event("", { type: "response.refusal.delta", delta: "refused" });
  p.event("", {
    type: "response.incomplete",
    response: {
      id: "resp_1",
      model: "m",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }],
    },
  });
  const r = p.result();
  assert.equal(r.finish, "refusal", "refusal must not be overridden to length by max_output_tokens");
});

test("Responses stream refusal keeps usage and ids, and refusal.done completes the text", () => {
  const p = responsesStreamParser("openai", false);
  p.event("", { type: "response.refusal.delta", delta: "I can" });
  p.event("", { type: "response.refusal.done", refusal: "I cannot do that" });
  p.event("", {
    type: "response.completed",
    response: { id: "resp_9", model: "m", status: "completed", usage: { input_tokens: 5, output_tokens: 3 }, output: [{ type: "message", content: [{ type: "output_text", text: "all done" }] }] },
  });
  assert.equal(p.text(), "");
  const r = p.result();
  assert.equal(r.finish, "refusal");
  assert.equal(r.text, "I cannot do that");
  assert.equal(r.providerRequestId, "resp_9");
  assert.equal(r.usage?.inputTokens, 5);
});

test("Responses stream refusal beats a function call and an incomplete reason, with no refusal part in the final output", () => {
  for (const status of ["completed", "incomplete"]) {
    const p = responsesStreamParser("openai", false);
    p.event("", { type: "response.refusal.delta", delta: "nope" });
    p.event("", {
      type: status === "completed" ? "response.completed" : "response.incomplete",
      response: {
        status,
        ...(status === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        output: [{ type: "function_call", call_id: "c1", name: "run_command", arguments: "{}", status: "completed" }, { type: "message", content: [{ type: "output_text", text: "ordinary" }] }],
      },
    });
    const r = p.result();
    assert.equal(r.finish, "refusal", status);
    assert.equal(r.message.tool_calls, undefined, status);
    assert.equal(r.text, "nope", status);
  }
});

test("a refusal part beats an output-limit status, and a stream refusal beats completed-item fallback tool calls (DR22 review)", () => {
  const nonStream = parseResponsesResponse({
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }],
  }, "openai", false);
  assert.equal(nonStream.finish, "refusal");
  assert.equal(nonStream.text, "no");

  const p = responsesStreamParser("openai", false);
  p.event("", { type: "response.refusal.delta", delta: "no" });
  p.event("", { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "c1", name: "run_command", arguments: "{}", status: "completed" } });
  p.event("", { type: "response.completed", response: { status: "completed", output: [] } });
  const r = p.result();
  assert.equal(r.finish, "refusal");
  assert.equal(r.message.tool_calls, undefined);
});
||||||| ea62dd018


test("a refusal in a completed content part or message item latches without any delta, against a tool-only final (DR21 review)", () => {
  const call = { type: "function_call", call_id: "c1", name: "run_command", arguments: "{}", status: "completed" };
  const events: Array<[string, unknown[]]> = [
    ["content part", [{ type: "response.content_part.done", part: { type: "refusal", refusal: "no way" } }]],
    ["message item", [{ type: "response.output_item.done", output_index: 0, item: { type: "message", content: [{ type: "refusal", refusal: "no way" }] } }]],
  ];
  for (const [label, before] of events) {
    const p = responsesStreamParser("openai", false);
    for (const ev of before) p.event("", ev);
    p.event("", { type: "response.completed", response: { status: "completed", output: [call] } });
    const r = p.result();
    assert.equal(r.finish, "refusal", label);
    assert.equal(r.message.tool_calls, undefined, label);
    assert.equal(r.text, "no way", label);
    assert.equal(p.text(), "", label);
  }
});

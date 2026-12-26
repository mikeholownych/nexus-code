import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import type { ChatMessage, ToolDefinition } from "../src/types.js";
import { PromptPrefixTracker, serializePromptPrefix, promptPrefixTraceAttributes, type PrefixRouteIdentity } from "../src/core/stable_prompt_prefix.js";
import { stableToolDefinitions } from "../src/core/tool_grammar_provider.js";
import { wireProtocol } from "../src/protocols/index.js";

const route: PrefixRouteIdentity = {
  host: "fixture-host", workspace: "/fixture/workspace", principal: "fixture-user",
  endpoint: "http://localhost:1234/v1", adapter: "openai-chat", model: "fixture-model", trusted: true,
};
const tool = (name: string): ToolDefinition => ({ type: "function", function: {
  name, description: name, parameters: { type: "object", properties: { z: { type: "string" }, a: { type: "number" } } },
} });
const system = (rules = "rule A", facts = "fact A"): ChatMessage => ({ role: "system", content: `policy\n${rules}\n${facts} 🧭` });
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

for (const adapter of ["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate-content", "bedrock-converse"] as const) {
  test(`${adapter}: ten turns, compaction and resume keep the exact wire prefix`, () => {
    const tracker = new PromptPrefixTracker();
    const messages: ChatMessage[] = [system()];
    const evidence: Array<{ bytes: number; digest: string }> = [];
    for (let turn = 0; turn < 12; turn++) {
      if (turn === 5) messages.splice(1, messages.length - 1,
        { role: "system", content: "[compaction summary] changing history" }, { role: "user", content: "compacted history" });
      if (turn === 8) messages.splice(0, messages.length, ...JSON.parse(JSON.stringify(messages)));
      messages.push({ role: "user", content: `turn ${turn}` });
      const tools = stableToolDefinitions(turn % 2 ? [tool("b"), tool("a")] : [tool("a"), tool("b")]);
      const body = wireProtocol(adapter).build({ model: route.model, messages, tools, owner: "fixture",
        maxOutputTokens: 1024, stream: true, temperature: 0.2, cacheHints: true }).body;
      const prepared = tracker.prepare(body, messages, { ...route, adapter });
      const raw = Buffer.from(prepared.payload);
      const prefix = raw.subarray(0, prepared.evidence.prefixBytes);
      assert.equal(hash(prefix.toString()), prepared.evidence.prefixDigest);
      assert.equal(prepared.evidence.rebuilt, turn === 0);
      evidence.push({ bytes: prefix.length, digest: prepared.evidence.prefixDigest });
      messages.push({ role: "assistant", content: `answer ${turn}` });
    }
    assert.ok(evidence[0].bytes > 20);
    assert.deepEqual(evidence, Array(12).fill(evidence[0]));
  });
}

test("each content or route change immediately starts a new epoch", () => {
  const tracker = new PromptPrefixTracker();
  const prepare = (messages: ChatMessage[], tools: ToolDefinition[], identity: PrefixRouteIdentity) => {
    const body = wireProtocol("openai-chat").build({ model: identity.model, messages, tools: stableToolDefinitions(tools),
      owner: "fixture", maxOutputTokens: 1024, stream: true }).body;
    return tracker.prepare(body, messages, identity);
  };
  const baseline = () => prepare([system(), { role: "user", content: "hello" }], [tool("a")], route);
  let previous = baseline().evidence;
  assert.equal(baseline().evidence.rebuilt, false);
  const changes = [
    () => prepare([system()], [tool("b")], route),
    () => prepare([system("rule B")], [tool("a")], route),
    () => prepare([system("rule A", "fact B")], [tool("a")], route),
    () => prepare([system()], [tool("a")], { ...route, trusted: false }),
    ...(["host", "workspace", "principal", "endpoint", "adapter", "model", "sourceRevision", "routeRevision"] as const)
      .map((key) => () => prepare([system()], [tool("a")], { ...route, [key]: "changed" })),
  ];
  for (const change of changes) {
    const next = change().evidence;
    assert.equal(next.rebuilt, true);
    assert.notEqual(next.fingerprint, previous.fingerprint);
    const reset = baseline().evidence;
    assert.equal(reset.rebuilt, true);
    previous = reset;
  }
});

test("latency and reported cache counters are recorded without inventing unsupported values", () => {
  const tracker = new PromptPrefixTracker();
  const { evidence } = tracker.prepare({ model: "m", messages: [{ role: "system", content: "policy" }] }, [system()], route);
  const measured = tracker.complete(evidence, 42, 12, { cachedInputTokens: 123, cacheWriteTokens: 7 });
  assert.equal(measured.latencyMs, 42);
  assert.equal(measured.firstTokenMs, 12);
  assert.equal(measured.cachedInputTokens, 123);
  assert.equal(measured.cacheWriteTokens, 7);
  assert.equal(promptPrefixTraceAttributes(measured)["nexus.prompt.cached_input_tokens"], 123);
  const unsupported = tracker.complete(evidence, 50, undefined);
  assert.equal(unsupported.firstTokenMs, undefined);
  assert.equal(unsupported.cachedInputTokens, undefined);
  assert.equal(promptPrefixTraceAttributes(unsupported)["nexus.prompt.first_token_ms"], undefined);
  assert.equal(serializePromptPrefix({ model: "m", messages: [] }, [], route).prefixDigest.length, 64);
});

test("filtered system content cannot make a later user message part of the prefix", () => {
  const source: ChatMessage[] = [{ role: "system", content: "filtered secret" }];
  const body = (tail: string) => ({ model: "m", messages: [
    { role: "system", content: "[redacted]" },
    { role: "user", content: tail },
  ] });
  const first = serializePromptPrefix(body("filtered secret"), source, route);
  const second = serializePromptPrefix(body("different turn"), source, route);
  assert.equal(first.prefixDigest, second.prefixDigest);
  assert.equal(first.prefixBytes, second.prefixBytes);
  assert.equal(hash(Buffer.from(first.payload).subarray(0, first.prefixBytes).toString()), first.prefixDigest);
});

import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { LocalLlmClient } from "../src/client.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import type { HarnessConfig } from "../src/types.js";

test("client sends stable wire bytes and records cold and warm streaming measurements", async (t) => {
  const requests: Buffer[] = [];
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push(Buffer.concat(chunks));
      res.writeHead(200, { "content-type": "text/event-stream" });
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: requests.length === 1 ? 0 : 42 } } }) + '\n\n');
        res.end("data: [DONE]\n\n");
      }, 10);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-prefix-fixture-"));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const client = new LocalLlmClient({ endpoint, model: "fixture-model", workspace, shell: "bash",
    maxSteps: 2, temperature: 0.2, pinEndpoint: true } as HarnessConfig);
  const messages: ChatMessage[] = [system()];
  const prefixes: Array<{ bytes: number; digest: string }> = [];
  try {
    for (let turn = 0; turn < 12; turn++) {
      if (turn === 5) messages.splice(1, messages.length - 1,
        { role: "system", content: "[compaction summary] changing history" }, { role: "user", content: "compacted" });
      if (turn === 8) messages.splice(0, messages.length, ...JSON.parse(JSON.stringify(messages)));
      messages.push({ role: "user", content: `turn ${turn}` });
      await client.chatCompletionStream(messages, stableToolDefinitions([tool("b"), tool("a")]), () => {});
      const measurement = client.getPromptPrefixMeasurement()!;
      if (turn < 2) t.diagnostic(`mock ${turn === 0 ? "cold" : "warm"} first-token-ms=${measurement.firstTokenMs?.toFixed(2)} cached-input-tokens=${measurement.cachedInputTokens}`);
      assert.equal(measurement.rebuilt, turn === 0);
      assert.ok(measurement.latencyMs! >= measurement.firstTokenMs!);
      assert.ok(measurement.firstTokenMs! >= 0);
      assert.equal(measurement.cachedInputTokens, turn === 0 ? 0 : 42);
      const prefix = requests.at(-1)!.subarray(0, measurement.prefixBytes);
      assert.equal(createHash("sha256").update(prefix).digest("hex"), measurement.prefixDigest);
      prefixes.push({ bytes: prefix.length, digest: measurement.prefixDigest });
      messages.push({ role: "assistant", content: "ok" });
    }
    assert.deepEqual(prefixes, Array(12).fill(prefixes[0]));
    const before = client.getPromptPrefixMeasurement()!.fingerprint;
    await client.chatCompletionStream([system("changed", "fact B"), { role: "user", content: "next" }], [tool("c")], () => {});
    assert.equal(client.getPromptPrefixMeasurement()!.rebuilt, true);
    assert.notEqual(client.getPromptPrefixMeasurement()!.fingerprint, before);
    setWorkspaceTrusted(workspace, true);
    await client.chatCompletionStream([system("changed", "fact B"), { role: "user", content: "next" }], [tool("c")], () => {});
    assert.equal(client.getPromptPrefixMeasurement()!.rebuilt, true);
    client.setModel("another-model");
    await client.chatCompletionStream([system("changed", "fact B"), { role: "user", content: "next" }], [tool("c")], () => {});
    assert.equal(client.getPromptPrefixMeasurement()!.rebuilt, true);
    assert.equal(JSON.parse(requests.at(-1)!.toString()).model, "another-model");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("agent revalidates rules, knowledge, trust and restored system prompts", async () => {
  const { AutonomousAgent } = await import("../src/agent.js");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-prefix-agent-"));
  const rulesPath = path.join(workspace, "AGENTS.md");
  fs.writeFileSync(rulesPath, "Fixture rule alpha.");
  setWorkspaceTrusted(workspace, true);
  const agent = new AutonomousAgent({ endpoint: "http://127.0.0.1:1234/v1", model: "fixture",
    workspace, shell: "bash", maxSteps: 1, temperature: 0 } as HarnessConfig);
  const state = agent as unknown as {
    refreshPromptPrefix(): string;
    knowledge: { set(key: string, value: string): unknown };
  };
  const prompt = () => String(agent.getMessages()[0]?.content);
  try {
    agent.resetConversation();
    const first = state.refreshPromptPrefix();
    assert.match(prompt(), /Fixture rule alpha/);
    assert.equal(state.refreshPromptPrefix(), first);
    fs.writeFileSync(rulesPath, "Fixture rule beta.");
    const second = state.refreshPromptPrefix();
    assert.notEqual(second, first);
    assert.match(prompt(), /Fixture rule beta/);
    assert.doesNotMatch(prompt(), /Fixture rule alpha/);
    state.knowledge.set("fixture", "Fixture fact gamma");
    const third = state.refreshPromptPrefix();
    assert.notEqual(third, second);
    assert.match(prompt(), /Fixture fact gamma/);
    setWorkspaceTrusted(workspace, false);
    const fourth = state.refreshPromptPrefix();
    assert.notEqual(fourth, third);
    assert.doesNotMatch(prompt(), /Fixture rule beta|Fixture fact gamma/);
    agent.setMessages([{ role: "system", content: "obsolete restored policy" }, { role: "user", content: "resume" }]);
    state.refreshPromptPrefix();
    assert.doesNotMatch(prompt(), /obsolete restored policy/);
    assert.equal(agent.getMessages()[1].content, "resume");
  } finally {
    agent.shutdown();
    setWorkspaceTrusted(workspace, false);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("a system message rewritten on the way out is measured to its own end", () => {
  const messages: ChatMessage[] = [system(), { role: "user", content: "hello" }];
  const sent = [{ role: "system", content: "redacted policy" }, messages[1]];
  const { payload, evidence } = new PromptPrefixTracker().prepare({ model: route.model, messages: sent }, messages, route);
  const item = JSON.stringify(sent[0]);
  assert.equal(evidence.prefixBytes, Buffer.byteLength(payload.slice(0, payload.indexOf(item) + item.length)));
});

test("rules edited between turns apply from the next turn", async () => {
  const { AutonomousAgent } = await import("../src/agent.js");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-turn-rules-"));
  const rulesPath = path.join(workspace, "AGENTS.md");
  fs.writeFileSync(rulesPath, "Fixture rule alpha.");
  setWorkspaceTrusted(workspace, true);
  const agent = new AutonomousAgent({ endpoint: "http://127.0.0.1:1234/v1", model: "fixture",
    workspace, shell: "bash", maxSteps: 1, temperature: 0 } as HarnessConfig);
  const seen: string[] = [];
  (agent as any).runTurnImpl = async () => { seen.push(String(agent.getMessages()[0]?.content)); return { execution: "COMPLETED", outcome: "NOT_REQUIRED" }; };
  try {
    await agent.runTurn("one");
    await agent.runTurn("two");
    fs.writeFileSync(rulesPath, "Fixture rule beta.");
    await agent.runTurn("three");
    fs.unlinkSync(rulesPath);
    await agent.runTurn("four");
    assert.match(seen[0], /Fixture rule alpha/);
    assert.equal(seen[1], seen[0], "unchanged rules leave the prompt byte-stable");
    assert.match(seen[2], /Fixture rule beta/);
    assert.doesNotMatch(seen[2], /Fixture rule alpha/);
    assert.doesNotMatch(seen[3], /Fixture rule/);
  } finally {
    agent.shutdown();
    setWorkspaceTrusted(workspace, false);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

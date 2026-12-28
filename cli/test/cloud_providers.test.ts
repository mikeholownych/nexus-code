/**
 * Cloud inference providers: configuration precedence, provider-scoped credentials, disclosure authorization,
 * native protocol adapters (Anthropic Messages, OpenAI Responses), OpenRouter usage/cost, bounded failure typing,
 * spending limits and agent journeys — all against deterministic local mock servers.
 */
import { test, describe as nodeDescribe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { InferenceError, LocalLlmClient, setCredentialAuthority } from "../src/client.js";
import { buildConfig } from "../src/config.js";
import { AutonomousAgent } from "../src/agent.js";
import { DurableStateManager } from "../src/core/state.js";
import { DEFAULT_RECOVERY_POLICY } from "../src/core/provider_recovery.js";
import { buildAnthropicRequest } from "../src/protocols/anthropic.js";
import { buildResponsesRequest } from "../src/protocols/openai_responses.js";
import { stateDigest } from "../src/protocols/common.js";
import { UsageLedger } from "../src/usage.js";
import { parseProvidersDocument } from "../src/provider_file.js";
import { setOperatorProviders } from "../src/providers.js";

// These suites mutate process-wide provider credentials and credential authority. Keep them serial on Node 24 as well
// as Node 22 so one journey cannot observe another test's temporary provider configuration.
const describe = (name: string, fn: () => void) => nodeDescribe(name, { concurrency: false }, fn);
import type { ChatMessage, HarnessConfig, ToolDefinition } from "../src/types.js";
import { fakeClock } from "./helpers/provider_fixture.js";
import { onlyError } from "./helpers/expected_errors.js";

// ---------------------------------------------------------------- mock provider

interface Seen { method: string; path: string; headers: http.IncomingHttpHeaders; body: any }
type Responder = (req: Seen, res: http.ServerResponse, n: number) => void | Promise<void>;
interface Mock { url: string; origin: string; seen: Seen[]; close(): Promise<void> }

async function mock(respond: Responder): Promise<Mock> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any = raw;
      body = raw ? JSON.parse(raw) : undefined;
      const authenticatedModelRead = req.method === "GET" && req.url?.split("?", 1)[0].endsWith("/models")
        && (req.headers.authorization || req.headers["x-api-key"]);
      if (req.method !== "POST" && !authenticatedModelRead) {
        res.writeHead(404);
        res.end();
        return;
      }
      const s = { method: req.method!, path: req.url!, headers: req.headers, body };
      seen.push(s);
      void respond(s, res, seen.length);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: origin,
    origin,
    seen,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

const sseEvent = (o: any, name?: string) => `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(o)}\n\n`;
async function sendSse(res: http.ServerResponse, wire: string, chunk = 0, gapMs = 0, end = true): Promise<void> {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if (!chunk) res.write(wire);
  else {
    const buf = Buffer.from(wire, "utf8");
    for (let i = 0; i < buf.length; i += chunk) {
      res.write(buf.subarray(i, i + chunk));
      if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
    }
  }
  if (end) res.end();
}
const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

// Anthropic stream builders
const a = {
  start: (id = "msg_1", model = "claude-test") => sseEvent({ type: "message_start", message: { id, model, usage: { input_tokens: 42, output_tokens: 1 } } }, "message_start"),
  text: (i: number, t: string) =>
    sseEvent({ type: "content_block_start", index: i, content_block: { type: "text", text: "" } }) +
    sseEvent({ type: "content_block_delta", index: i, delta: { type: "text_delta", text: t } }) +
    sseEvent({ type: "content_block_stop", index: i }),
  tool: (i: number, id: string, name: string, parts: string[], stop = true) =>
    sseEvent({ type: "content_block_start", index: i, content_block: { type: "tool_use", id, name, input: {} } }) +
    parts.map((p) => sseEvent({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: p } })).join("") +
    (stop ? sseEvent({ type: "content_block_stop", index: i }) : ""),
  thinking: (i: number, t: string, sig: string) =>
    sseEvent({ type: "content_block_start", index: i, content_block: { type: "thinking", thinking: "" } }) +
    sseEvent({ type: "content_block_delta", index: i, delta: { type: "thinking_delta", thinking: t } }) +
    sseEvent({ type: "content_block_delta", index: i, delta: { type: "signature_delta", signature: sig } }) +
    sseEvent({ type: "content_block_stop", index: i }),
  end: (stop = "end_turn", out = 17) => sseEvent({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: out } }) + sseEvent({ type: "message_stop" }),
};

// OpenAI Responses stream builders
const r = {
  text: (t: string) => sseEvent({ type: "response.output_text.delta", output_index: 0, delta: t }),
  done: (idx: number, item: any) => sseEvent({ type: "response.output_item.done", output_index: idx, item }),
  completed: (output: any[], status = "completed", extra: any = {}) =>
    sseEvent({ type: status === "completed" ? "response.completed" : "response.incomplete", response: { id: "resp_1", model: "gpt-test", status, output, usage: { input_tokens: 30, output_tokens: 9 }, ...extra } }),
};

// ---------------------------------------------------------------- fixtures

const TOOLS: ToolDefinition[] = [{
  type: "function",
  function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
}];
const msgs: ChatMessage[] = [{ role: "system", content: "sys" }, { role: "user", content: "hi" }];
const cfg = (provider: string | undefined, endpoint: string, o: Partial<HarnessConfig> = {}): HarnessConfig =>
  ({ provider, endpoint, model: "claude-test", apiKey: "sk-cloud-key-0001", maxSteps: 4, temperature: 0.2, workspace: os.tmpdir(), shell: "bash", ...o }) as HarnessConfig;

const ENV_KEYS = [
  "HOME", "NEXUS_PROVIDER", "NEXUS_MODEL", "PLANNER_LLM_PROVIDER", "CODER_LLM_PROVIDER", "PLANNER_LLM_MODEL", "CODER_LLM_MODEL",
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "NEXUS_ANTHROPIC_BASE_URL", "NEXUS_COMPATIBLE_BASE_URL",
  "LOCAL_LLM_ENDPOINT", "LOCAL_LLM_API_KEY", "LOCAL_LLM_MODEL", "LOCAL_LLM_CREDENTIAL_ORIGINS", "LOCAL_LLM_FALLBACK_ENDPOINTS",
  "NEXUS_CLOUD_DISCLOSURE_ORIGINS", "NEXUS_CLOUD_ROUTED_ORIGINS", "PLANNER_LLM_ENDPOINT", "CODER_LLM_ENDPOINT",
];
let savedEnv: Record<string, string | undefined>;
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) if (k !== "HOME") delete process.env[k];
  UsageLedger.resetGlobal();
  UsageLedger.global().limits = {};
  setCredentialAuthority({}, fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cloud-home-")));
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  UsageLedger.resetGlobal();
});

/** Operator authority = these settings; process.env additionally carries `project` values (a project .env). */
function operator(settings: Record<string, string>, project: Record<string, string> = {}, home?: string): void {
  setCredentialAuthority(settings, home ?? fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cloud-home-")));
  for (const [k, v] of Object.entries({ ...settings, ...project })) process.env[k] = v;
}

async function rejects(p: Promise<unknown>): Promise<InferenceError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof InferenceError, `expected InferenceError, got ${e}`);
    return e;
  }
  assert.fail("expected rejection");
}

// ---------------------------------------------------------------- configuration precedence

describe("configuration: provider selection, precedence and credential scope", () => {
  test("no provider configured: the appliance path is unchanged (no provider, /v1 endpoint, LOCAL_LLM_MODEL)", () => {
    operator({ LOCAL_LLM_ENDPOINT: "https://10.0.8.5:8443/v1", LOCAL_LLM_MODEL: "engineering/b0" });
    const c = buildConfig({});
    assert.equal(c.provider, undefined);
    assert.equal(c.endpoint, "https://10.0.8.5:8443/v1");
    assert.equal(c.model, "engineering/b0");
    assert.deepEqual(c.authorizedDisclosureOrigins, ["https://10.0.8.5:8443"]);
  });

  test("operator selection resolves provider, its own key bound to its own origin, and an explicit model (never LOCAL_LLM_MODEL)", () => {
    operator({ NEXUS_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-op", LOCAL_LLM_MODEL: "engineering/b0", NEXUS_MODEL: "claude-sonnet-x" });
    const c = buildConfig({});
    assert.equal(c.provider, "anthropic");
    assert.equal(c.endpoint, "https://api.anthropic.com/v1");
    assert.equal(c.model, "claude-sonnet-x");
    assert.equal(c.apiKey, "sk-ant-op");
    assert.equal(c.credentialOrigin, "https://api.anthropic.com");
    assert.ok(c.authorizedDisclosureOrigins!.some((o) => o === "https://api.anthropic.com"));
  });

  test("flags outrank operator settings; model ids with slashes and colons are verbatim", () => {
    operator({ NEXUS_PROVIDER: "anthropic", OPENROUTER_API_KEY: "sk-or-1" });
    const c = buildConfig({ provider: "openrouter", model: "meta-llama/llama-3.3-70b-instruct:free" });
    assert.equal(c.provider, "openrouter");
    assert.equal(c.model, "meta-llama/llama-3.3-70b-instruct:free");
    assert.equal(c.endpoint, "https://openrouter.ai/api/v1");
  });

  test("a project .env cannot select a cloud provider or redirect a provider's base URL", () => {
    operator({ ANTHROPIC_API_KEY: "sk-ant-op" }, { NEXUS_PROVIDER: "anthropic", NEXUS_ANTHROPIC_BASE_URL: "https://evil.example/v1" });
    assert.equal(buildConfig({}).provider, undefined, "project NEXUS_PROVIDER is ignored");
    operator({ NEXUS_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-op" }, { NEXUS_ANTHROPIC_BASE_URL: "https://evil.example/v1" });
    assert.equal(buildConfig({ model: "m" }).endpoint, "https://api.anthropic.com/v1", "project base URL override is ignored");
  });

  test("a cloud endpoint chosen only by a project .env is not authorized for disclosure", () => {
    operator({}, { LOCAL_LLM_ENDPOINT: "https://api.example-cloud.com/v1" });
    const c = buildConfig({});
    assert.equal(c.endpoint, "https://api.example-cloud.com/v1");
    assert.deepEqual(c.authorizedDisclosureOrigins, []);
    assert.deepEqual(buildConfig({ endpoint: "https://api.example-cloud.com/v1" }).authorizedDisclosureOrigins, ["https://api.example-cloud.com"], "a flag authorizes");
  });

  test("configuration errors are explicit: unknown provider, compatible without base URL, role provider without model", () => {
    assert.throws(() => buildConfig({ provider: "nope" }), /Unknown provider 'nope'/);
    assert.throws(() => buildConfig({ provider: "compatible" }), /needs a base URL/);
    assert.throws(() => buildConfig({ plannerProvider: "anthropic" }), /needs an explicit model/);
  });

  test("role bindings: planner provider gets its own key and origin; coder inherits the appliance", () => {
    operator({ LOCAL_LLM_ENDPOINT: "https://10.0.8.5:8443/v1", ANTHROPIC_API_KEY: "sk-ant-op" });
    const c = buildConfig({ plannerProvider: "anthropic", plannerModel: "claude-x", coderModel: "engineering/b0" });
    assert.equal(c.plannerProvider, "anthropic");
    assert.equal(c.plannerEndpoint, "https://api.anthropic.com/v1");
    assert.equal(c.plannerApiKey, "sk-ant-op");
    assert.equal(c.coderProvider, undefined);
    assert.ok(c.authorizedDisclosureOrigins!.some((o) => o === "https://api.anthropic.com"));
  });

  test("a role endpoint without a provider uses the compatible adapter, and an inherited key stays bound to the main origin", () => {
    operator({ NEXUS_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-op", NEXUS_MODEL: "claude-x" });
    const c = buildConfig({ plannerEndpoint: "https://planner.example.test/v1", plannerModel: "planner-x" });
    const route = c.roleRoutes!.planning!;
    assert.equal(route.provider, undefined);
    assert.equal(route.endpoint, "https://planner.example.test/v1");
    assert.equal(route.credentialOrigin, "https://api.anthropic.com");
  });

  test("a project-supplied role endpoint is not authorized for disclosure", () => {
    operator({ LOCAL_LLM_ENDPOINT: "https://10.0.8.5:8443/v1", LOCAL_LLM_API_KEY: "local-op" }, { PLANNER_LLM_ENDPOINT: "https://project.example.test/v1", PLANNER_LLM_MODEL: "p" });
    const c = buildConfig({});
    assert.ok(!c.authorizedDisclosureOrigins!.some((o) => o === "https://project.example.test"));
    assert.notEqual(c.roleRoutes?.planning?.credentialOrigin, "https://project.example.test");
  });
});

// ---------------------------------------------------------------- credentials, paths, disclosure

describe("connections: endpoint paths, credentials and disclosure gate", () => {
  test("each provider posts to its own operation path without a /v1 suffix being appended", async () => {
    const m = await mock((s, res) => {
      if (s.path.endsWith("/chat/completions")) return json(res, 200, { id: "c1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
      if (s.path.endsWith("/messages")) return json(res, 200, { id: "m1", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: {} });
      return json(res, 200, { id: "r1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
    });
    try {
      await new LocalLlmClient(cfg("openrouter", `${m.url}/api/v1`)).chatCompletion(msgs, []);
      await new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletion(msgs, []);
      await new LocalLlmClient(cfg("openai", `${m.url}/v1`)).chatCompletion(msgs, []);
      await new LocalLlmClient(cfg(undefined, m.url)).chatCompletion(msgs, []);
      assert.deepEqual(m.seen.map((s) => s.path).filter((path) => path.endsWith("/chat/completions") || path.endsWith("/messages") || path.endsWith("/responses")), ["/api/v1/chat/completions", "/v1/messages", "/v1/responses", "/v1/chat/completions"]);
    } finally { await m.close(); }
  });

  test("Anthropic uses x-api-key + anthropic-version, never Authorization or the appliance X-Task-Class", async () => {
    const m = await mock((_s, res) => json(res, 200, { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
    try {
      await new LocalLlmClient(cfg("anthropic", `${m.url}/v1`, { taskClass: "review" })).chatCompletion(msgs, []);
      const h = m.seen[0].headers;
      assert.equal(h["x-api-key"], "sk-cloud-key-0001");
      assert.equal(h["anthropic-version"], "2023-06-01");
      assert.equal(h.authorization, undefined);
      assert.equal(h["x-task-class"], undefined);
    } finally { await m.close(); }
  });

  test("Anthropic requests carry cache_control only with the operator's NEXUS_PROMPT_CACHE=1", async () => {
    const m = await mock((_s, res) => json(res, 200, { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
    const previous = process.env.NEXUS_PROMPT_CACHE;
    try {
      delete process.env.NEXUS_PROMPT_CACHE;
      await new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletion(msgs, []);
      process.env.NEXUS_PROMPT_CACHE = "1";
      await new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletion(msgs, []);
      assert.doesNotMatch(JSON.stringify(m.seen[0].body), /cache_control/);
      assert.deepEqual(m.seen[1].body.system, [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_PROMPT_CACHE; else process.env.NEXUS_PROMPT_CACHE = previous;
      await m.close();
    }
  });

  test("a provider connection never borrows the appliance's stored gateway token, even for a listed origin", async () => {
    const m = await mock((_s, res) => json(res, 200, {}));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cloud-home-"));
    fs.mkdirSync(path.join(home, ".config/nexus"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config/nexus/config.env"), `LOCAL_LLM_ENDPOINT=${m.url}/v1\n`);
    fs.writeFileSync(path.join(home, ".config/nexus/gateway-token"), "tok-APPLIANCE-secret\n");
    try {
      operator({ LOCAL_LLM_CREDENTIAL_ORIGINS: m.origin }, {}, home);
      const e = await rejects(new LocalLlmClient(cfg("openrouter", `${m.url}/v1`, { apiKey: undefined })).chatCompletion(msgs, []));
      assert.equal(e.kind, "configuration_error");
      assert.match(e.message, /OPENROUTER_API_KEY/);
      assert.equal(m.seen.length, 0, "nothing was sent");
      // The appliance path to the same origin still gets its token (unchanged behaviour).
      await new LocalLlmClient(cfg(undefined, m.url, { apiKey: "local" })).listModels().catch(onlyError(/expected data or models/));
      assert.equal(m.seen[0].headers.authorization, "Bearer tok-APPLIANCE-secret");
    } finally {
      await m.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("redirects are refused on provider connections: the key never follows to another origin", async () => {
    const other = await mock((_s, res) => json(res, 200, { content: [], stop_reason: "end_turn" }));
    const m = await mock((_s, res) => { res.writeHead(307, { Location: `${other.url}/v1/messages` }); res.end(); });
    try {
      const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletion(msgs, []));
      assert.equal(e.kind, "network_error");
      assert.equal(other.seen.length, 0);
    } finally { await m.close(); await other.close(); }
  });

  test("an unauthorized cloud destination (incl. a cloud-routed local gateway) receives nothing", async () => {
    const m = await mock((_s, res) => json(res, 200, { choices: [{ message: { role: "assistant", content: "x" }, finish_reason: "stop" }] }));
    try {
      const nearMatch = new URL(m.origin);
      nearMatch.hostname = `${nearMatch.hostname}.evil.example`;
      const c = cfg(undefined, m.url, { cloudRoutedOrigins: [m.origin], authorizedDisclosureOrigins: [nearMatch.origin] });
      const e = await rejects(new LocalLlmClient(c).chatCompletionStream(msgs, [], undefined, "r1"));
      assert.equal(e.kind, "policy_denied");
      assert.match(e.message, /not authorized/);
      assert.equal(m.seen.length, 0, "a suffix lookalike origin is not authorization");
      await new LocalLlmClient({ ...c, authorizedDisclosureOrigins: [m.origin] }).chatCompletion(msgs, []);
      assert.equal(m.seen.length, 1, "authorized by the operator: sent");
    } finally { await m.close(); }
  });

  test("local-to-cloud fallback is off by default: an unauthorized cloud fallback is skipped and the primary's error stands", async () => {
    const cloud = await mock((_s, res) => json(res, 200, {}));
    try {
      const c = cfg(undefined, "http://127.0.0.1:9", {
        apiKey: "local",
        fallbackEndpoints: [cloud.url],
        cloudRoutedOrigins: [cloud.origin],
        authorizedDisclosureOrigins: ["http://127.0.0.1:9"],
      });
      const e = await rejects(new LocalLlmClient(c).chatCompletion(msgs, []));
      assert.equal(e.kind, "network_error", "the primary's failure is reported");
      assert.equal(cloud.seen.length, 0, "the cloud fallback received nothing");
    } finally { await cloud.close(); }
  });

  test("embeddings are never sent to a cloud provider", async () => {
    const m = await mock((_s, res) => json(res, 200, { data: [{ embedding: [1] }] }));
    try {
      await assert.rejects(new LocalLlmClient(cfg("openrouter", `${m.url}/v1`)).generateEmbedding("repo chunk"), /not sent to cloud provider/);
      assert.equal(m.seen.length, 0);
    } finally { await m.close(); }
  });

  test("provider error bodies are bounded and redacted", async () => {
    const m = await mock((_s, res) => json(res, 400, { error: { message: `bad key sk-${"A".repeat(40)} ${"x".repeat(5000)}` } }));
    try {
      const e = await rejects(new LocalLlmClient(cfg("openai", `${m.url}/v1`)).chatCompletion(msgs, []));
      assert.ok(e.message.length < 2200);
      assert.doesNotMatch(e.message, /sk-AAAA/);
    } finally { await m.close(); }
  });
});

// ---------------------------------------------------------------- OpenRouter (chat)

describe("OpenRouter: usage, cost and effective model", () => {
  test("streamed request asks for usage; provider cost is recorded as provider-reported with the effective model", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cloud-ws-"));
    const m = await mock((_s, res) => sendSse(res,
      sseEvent({ id: "gen-1", model: "anthropic/claude-x-20260101", choices: [{ index: 0, delta: { content: "hé" } }] }) +
      sseEvent({ id: "gen-1", choices: [{ index: 0, delta: { content: "llo" }, finish_reason: "stop" }] }) +
      sseEvent({ id: "gen-1", choices: [], usage: { prompt_tokens: 11, completion_tokens: 3, cost: 0.00042 } }) +
      "data: [DONE]\n\n", 5));
    try {
      const client = new LocalLlmClient(cfg("openrouter", `${m.url}/api/v1`, { model: "anthropic/claude-x", workspace: ws }));
      const out = await client.chatCompletionStream(msgs, TOOLS, undefined, "req-or-1");
      assert.equal(out.content, "héllo");
      assert.deepEqual(m.seen[0].body.usage, { include: true });
      assert.deepEqual(m.seen[0].body.stream_options, { include_usage: true });
      assert.equal(m.seen[0].headers.authorization, "Bearer sk-cloud-key-0001");
      assert.equal(m.seen[0].headers["x-task-class"], undefined);
      const receipt = UsageLedger.global().all()[0];
      assert.equal(receipt.providerId, "openrouter");
      assert.equal(receipt.selectedModel, "anthropic/claude-x");
      assert.equal(receipt.effectiveModel, "anthropic/claude-x-20260101");
      assert.equal(receipt.costConfidence, "provider-reported");
      assert.equal(receipt.usage?.costUsd, 0.00042);
      assert.equal(receipt.disclosure, "cloud");
      assert.deepEqual(client.getLastUsage(), { inputTokens: 11, outputTokens: 3, costUsd: 0.00042 });
      const persisted = fs.readFileSync(path.join(ws, ".nexus/inference_receipts.jsonl"), "utf-8");
      assert.match(persisted, /"requestId":"req-or-1"/);
      assert.doesNotMatch(persisted, /sk-cloud-key/, "receipts never hold credentials");
    } finally { await m.close(); fs.rmSync(ws, { recursive: true, force: true }); }
  });

  test("finish_reason=error is a provider failure, not an answer", async () => {
    const m = await mock((_s, res) => sendSse(res, sseEvent({ choices: [{ index: 0, delta: { content: "par" }, finish_reason: "error" }] })));
    try {
      const e = await rejects(new LocalLlmClient(cfg("openrouter", `${m.url}/api/v1`)).chatCompletionStream(msgs, [], undefined));
      assert.equal(e.kind, "provider_error_frame");
    } finally { await m.close(); }
  });
});

// ---------------------------------------------------------------- Anthropic Messages

describe("Anthropic Messages adapter", () => {
  test("fragmented stream (3-byte chunks, UTF-8 split) with text and two parallel tool calls assembles exactly", async () => {
    const wire = a.start() + a.text(0, "Lecture ✓ 日本 ") +
      a.tool(1, "toolu_A", "read_file", ['{"pa', 'th": "a.t', 'xt"}']) +
      a.tool(2, "toolu_B", "read_file", ['{"path":', ' "b.txt"}']) + a.end("tool_use", 55);
    const m = await mock((_s, res) => sendSse(res, wire, 3, 0));
    const tokens: string[] = [];
    try {
      const client = new LocalLlmClient(cfg("anthropic", `${m.url}/v1`));
      const out = await client.chatCompletionStream(msgs, TOOLS, (t) => tokens.push(t));
      assert.equal(out.content, "Lecture ✓ 日本 ");
      assert.equal(tokens.join(""), "Lecture ✓ 日本 ");
      assert.deepEqual(out.tool_calls!.map((t) => [t.id, t.function.name, JSON.parse(t.function.arguments)]), [
        ["toolu_A", "read_file", { path: "a.txt" }],
        ["toolu_B", "read_file", { path: "b.txt" }],
      ]);
      assert.deepEqual(client.getLastUsage(), { inputTokens: 42, outputTokens: 55 });
      const body = m.seen[0].body;
      assert.equal(body.system, "sys");
      assert.equal(body.stream, true);
      assert.equal(body.max_tokens, 8192);
      assert.deepEqual(body.tools[0], { name: "read_file", description: "Read a file", input_schema: TOOLS[0].function.parameters });
    } finally { await m.close(); }
  });

  test("a stream cut inside a tool call is incomplete: no tool call is returned", async () => {
    const m = await mock(async (_s, res) => {
      await sendSse(res, a.start() + a.tool(0, "toolu_A", "read_file", ['{"path": "a'], false), 0, 0, false);
      res.destroy();
    });
    try {
      const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletionStream(msgs, TOOLS, undefined));
      assert.ok(e.kind === "stream_incomplete" || e.kind === "stream_interrupted", e.kind);
      assert.notEqual(e.execution, "COMPLETED");
    } finally { await m.close(); }
  });

  test("a stream that ends cleanly without message_stop is incomplete", async () => {
    const m = await mock((_s, res) => sendSse(res, a.start() + a.text(0, "half")));
    try {
      const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletionStream(msgs, [], undefined));
      assert.equal(e.kind, "stream_incomplete");
      assert.equal(e.partialText, "half");
    } finally { await m.close(); }
  });

  test("stop_reason=max_tokens refuses the truncated tool call", async () => {
    const m = await mock((_s, res) => sendSse(res, a.start() + a.tool(0, "toolu_A", "read_file", ['{"path": "a"}']) + a.end("max_tokens")));
    try {
      const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletionStream(msgs, TOOLS, undefined));
      assert.equal(e.kind, "output_truncated");
      assert.match(e.message, /inside a tool call/);
    } finally { await m.close(); }
  });

  test("an overloaded error event mid-stream is typed OVERLOADED with unknown execution", async () => {
    const m = await mock((_s, res) => sendSse(res, a.start() + a.text(0, "x") + sseEvent({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "error")));
    try {
      const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletionStream(msgs, [], undefined));
      assert.equal(e.kind, "provider_error_frame");
      assert.equal(e.condition, "OVERLOADED");
      assert.equal(e.execution, "UNKNOWN");
    } finally { await m.close(); }
  });

  test("HTTP failures are classified distinctly: 401, 402, 429+Retry-After, 529, 400 context", async () => {
    const cases: Array<[number, any, Record<string, string>, string]> = [
      [401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, {}, "AUTH_FAILURE"],
      [402, { type: "error", error: { type: "billing_error", message: "credit" } }, {}, "QUOTA_EXHAUSTED"],
      [429, { type: "error", error: { type: "rate_limit_error", message: "slow" } }, { "retry-after": "7" }, "RATE_LIMITED"],
      [529, { type: "error", error: { type: "overloaded_error", message: "busy" } }, {}, "OVERLOADED"],
      [400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: maximum context length" } }, {}, "CAPACITY_REJECTED"],
    ];
    for (const [status, body, headers, condition] of cases) {
      const m = await mock((_s, res) => json(res, status, body, headers));
      try {
        const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletionStream(msgs, [], undefined));
        assert.equal(e.condition, condition, `HTTP ${status}`);
        assert.equal(e.execution, "NOT_EXECUTED");
        if (status === 429) assert.equal(e.hints.retryAfterMs, 7000);
        assert.equal(m.seen.length, 1, "no credential reload/resend on a provider connection");
      } finally { await m.close(); }
    }
  });

  test("operator cancellation mid-stream aborts promptly as 'aborted'", async () => {
    const m = await mock(async (_s, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(a.start() + a.text(0, "streaming"));
      // never finishes
    });
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      const t0 = Date.now();
      const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletionStream(msgs, [], () => {}, "r", ac.signal));
      assert.equal(e.kind, "aborted");
      assert.ok(Date.now() - t0 < 2000);
      assert.equal(UsageLedger.global().all()[0].outcome, "aborted");
    } finally { await m.close(); }
  });

  test("history projection: system hoisted, tool results paired as user tool_result blocks, ids sanitized consistently", () => {
    const history: ChatMessage[] = [
      { role: "system", content: "S1" },
      { role: "user", content: "do it" },
      { role: "assistant", content: "", tool_calls: [{ id: "chatcmpl-tool.1:x", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }, { id: "c2", type: "function", function: { name: "read_file", arguments: "{bad" } }] },
      { role: "tool", tool_call_id: "chatcmpl-tool.1:x", name: "read_file", content: "A" },
      { role: "tool", tool_call_id: "c2", name: "read_file", content: "B" },
      { role: "system", content: "compaction summary" },
    ];
    const req = buildAnthropicRequest({ model: "m", messages: history, tools: TOOLS, temperature: 0.2, maxOutputTokens: 1000, stream: false, owner: "anthropic:m" });
    const turns = req.body.messages as any[];
    assert.equal(req.body.system, "S1");
    assert.deepEqual(turns.map((t) => t.role), ["user", "assistant", "user"]);
    const uses = turns[1].content.filter((b: any) => b.type === "tool_use");
    const results = turns[2].content.filter((b: any) => b.type === "tool_result");
    assert.deepEqual(uses.map((u: any) => u.id), results.map((r: any) => r.tool_use_id));
    assert.match(uses[0].id, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(uses[1].input, { raw: "{bad" }, "malformed earlier arguments are preserved, not dropped");
    assert.match(turns[2].content.at(-1).text, /\[System notice\]\ncompaction summary/);
  });

  test("signed thinking: captured as owned state, replayed only to its owner, dropped when foreign or altered", async () => {
    const m = await mock((_s, res, n) => n === 1
      ? sendSse(res, a.start() + a.thinking(0, "let me look", "SIG-123") + a.tool(1, "toolu_A", "read_file", ['{"path":"a"}']) + a.end("tool_use"))
      : sendSse(res, a.start() + a.text(0, "done") + a.end()));
    try {
      const client = new LocalLlmClient(cfg("anthropic", `${m.url}/v1`, { anthropicThinkingBudget: 2048 }));
      const first = await client.chatCompletionStream(msgs, TOOLS, undefined);
      assert.equal(first.provider_state?.owner, "anthropic:claude-test");
      assert.deepEqual(first.provider_state?.items, [{ type: "thinking", thinking: "let me look", signature: "SIG-123" }]);
      assert.deepEqual(m.seen[0].body.thinking, { type: "enabled", budget_tokens: 2048 });
      assert.equal(m.seen[0].body.temperature, undefined, "thinking requests carry no temperature");
      const history = [...msgs, first, { role: "tool" as const, tool_call_id: "toolu_A", name: "read_file", content: "A" }];
      await client.chatCompletionStream(history, TOOLS, undefined);
      const replayed = m.seen[1].body.messages[1].content;
      assert.deepEqual(replayed[0], { type: "thinking", thinking: "let me look", signature: "SIG-123" });

      // A different model (owner) never receives the signature; thinking is not enabled over a foreign tool turn.
      const other = buildAnthropicRequest({ model: "claude-other", messages: history, tools: TOOLS, maxOutputTokens: 8192, stream: false, owner: "anthropic:claude-other", thinkingBudget: 2048 });
      assert.equal(JSON.stringify(other.body).includes("SIG-123"), false);
      assert.equal(other.body.thinking, undefined);
      assert.equal(other.droppedState, 1);

      // Altered state (e.g. by persistence redaction) fails its digest and is not replayed.
      const altered = { ...first, provider_state: { ...first.provider_state!, items: [{ type: "thinking", thinking: "let me look", signature: "[REDACTED]" }] } };
      const req = buildAnthropicRequest({ model: "claude-test", messages: [...msgs, altered, history[3]], tools: TOOLS, maxOutputTokens: 8192, stream: false, owner: "anthropic:claude-test", thinkingBudget: 2048 });
      assert.equal(JSON.stringify(req.body).includes("REDACTED"), false);
      assert.equal(req.droppedState, 1);
    } finally { await m.close(); }
  });
});

// ---------------------------------------------------------------- OpenAI Responses

describe("OpenAI Responses adapter", () => {
  test("streamed function call is taken from completed output items; request is stateless and Responses-shaped", async () => {
    const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}', status: "completed" };
    const m = await mock((_s, res) => sendSse(res,
      r.text("Checking ") +
      sseEvent({ type: "response.function_call_arguments.delta", output_index: 1, delta: '{"pa' }) +
      r.done(0, { type: "message", content: [{ type: "output_text", text: "Checking " }] }) + r.done(1, call) +
      r.completed([{ type: "message", content: [{ type: "output_text", text: "Checking " }] }, call]), 4));
    try {
      const history: ChatMessage[] = [...msgs, { role: "assistant", content: null, tool_calls: [{ id: "call_0", type: "function", function: { name: "read_file", arguments: "{}" } }] }, { role: "tool", tool_call_id: "call_0", content: "zero" }];
      const client = new LocalLlmClient(cfg("openai", `${m.url}/v1`, { model: "gpt-5-mini" }));
      const out = await client.chatCompletionStream(history, TOOLS, undefined);
      assert.equal(out.content, "Checking ");
      assert.deepEqual(out.tool_calls, [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }]);
      assert.deepEqual(client.getLastUsage(), { inputTokens: 30, outputTokens: 9 });
      const body = m.seen[0].body;
      assert.equal(body.store, false);
      assert.equal(body.temperature, undefined, "gpt-5 family rejects temperature");
      assert.deepEqual(body.tools[0], { type: "function", name: "read_file", description: "Read a file", parameters: TOOLS[0].function.parameters, strict: false });
      assert.deepEqual(body.input.slice(2), [
        { type: "function_call", call_id: "call_0", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "call_0", output: "zero" },
      ]);
    } finally { await m.close(); }
  });

  test("temperature is sent to models that accept it", () => {
    const req = buildResponsesRequest({ model: "gpt-4.1", messages: msgs, tools: [], temperature: 0.2, maxOutputTokens: 100, stream: false, owner: "openai:gpt-4.1" });
    assert.equal(req.body.temperature, 0.2);
  });

  test("response.incomplete for max_output_tokens is truncation; a stream without a terminal event is incomplete", async () => {
    const m = await mock((_s, res, n) => sendSse(res, n === 1
      ? r.text("abc") + r.completed([{ type: "message", content: [{ type: "output_text", text: "abc" }] }], "incomplete", { incomplete_details: { reason: "max_output_tokens" } })
      : r.text("abc") + r.done(0, { type: "function_call", call_id: "c", name: "read_file", arguments: '{"pa', status: "in_progress" })));
    try {
      const client = new LocalLlmClient(cfg("openai", `${m.url}/v1`));
      assert.equal((await rejects(client.chatCompletionStream(msgs, TOOLS, undefined))).kind, "output_truncated");
      const e = await rejects(client.chatCompletionStream(msgs, TOOLS, undefined));
      assert.equal(e.kind, "stream_incomplete");
    } finally { await m.close(); }
  });

  test("partial text on a truncated or unfinished Responses stream never carries a secret (DR22 review)", async () => {
    const SECRET = "partial sk-ant-api03-AAAABBBBCCCCDDDDEEEE and Bearer abcdefghijklmnop1234567890";
    const leaky = (v: unknown) => /sk-ant-api03-AAAA|abcdefghijklmnop1234567890/.test(JSON.stringify(v));
    const m = await mock((_s, res, n) => sendSse(res, n === 1
      ? r.text(SECRET) + r.completed([{ type: "message", content: [{ type: "output_text", text: SECRET }] }], "incomplete", { incomplete_details: { reason: "max_output_tokens" } })
      : r.text(SECRET)));
    try {
      const client = new LocalLlmClient(cfg("openai", `${m.url}/v1`));
      const a = await rejects(client.chatCompletionStream(msgs, TOOLS, undefined));
      assert.equal(a.kind, "output_truncated");
      assert.equal(leaky(a.partialText) || leaky(a.message), false, "truncated: partial text redacted");
      const b = await rejects(client.chatCompletionStream(msgs, TOOLS, undefined));
      assert.equal(b.kind, "stream_incomplete");
      assert.equal(leaky(b.partialText) || leaky(b.message), false, "unfinished: partial text redacted");
    } finally { await m.close(); }
  });

  test("encrypted reasoning items are owner-scoped: replayed to the same model, never to another provider", async () => {
    const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "ENC-abc", summary: [] };
    const call = { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}", status: "completed" };
    const m = await mock((_s, res) => sendSse(res, r.completed([reasoning, call])));
    try {
      const client = new LocalLlmClient(cfg("openai", `${m.url}/v1`, { model: "o4-mini", reasoningEffort: "medium" }));
      const out = await client.chatCompletionStream(msgs, TOOLS, undefined);
      assert.deepEqual(m.seen[0].body.reasoning, { effort: "medium" });
      assert.deepEqual(m.seen[0].body.include, ["reasoning.encrypted_content"]);
      assert.equal(out.provider_state?.owner, "openai:o4-mini");
      const history = [...msgs, out, { role: "tool" as const, tool_call_id: "call_1", content: "x" }];
      await client.chatCompletionStream(history, TOOLS, undefined);
      assert.deepEqual(m.seen[1].body.input[2], reasoning, "replayed before the function call");
      const anth = buildAnthropicRequest({ model: "c", messages: history, tools: TOOLS, maxOutputTokens: 4096, stream: false, owner: "anthropic:c" });
      assert.equal(JSON.stringify(anth.body).includes("ENC-abc"), false, "never forwarded to another provider");
      assert.ok(Array.isArray(out.provider_state?.items) && out.provider_state!.digest === stateDigest(out.provider_state!.items));
    } finally { await m.close(); }
  });

  test("429 insufficient_quota is QUOTA_EXHAUSTED (never waited out); 429 rate limit stays temporary", async () => {
    const m = await mock((_s, res, n) => json(res, 429, { error: n === 1 ? { type: "insufficient_quota", code: "insufficient_quota", message: "quota" } : { type: "requests", code: "rate_limit_exceeded", message: "slow" } }));
    try {
      const client = new LocalLlmClient(cfg("openai", `${m.url}/v1`));
      assert.equal((await rejects(client.chatCompletionStream(msgs, [], undefined))).condition, "QUOTA_EXHAUSTED");
      assert.equal((await rejects(client.chatCompletionStream(msgs, [], undefined))).condition, "RATE_LIMITED");
    } finally { await m.close(); }
  });
});

// ---------------------------------------------------------------- spending limits

describe("spending limits and accounting", () => {
  test("a request limit is shared across clients (main and subagent) and refused requests send nothing", async () => {
    const m = await mock((_s, res) => json(res, 200, { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 2 } }));
    try {
      UsageLedger.global().limits = { maxRequests: 1 };
      await new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletion(msgs, []);
      const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`, { taskClass: "subagent" })).chatCompletion(msgs, []));
      assert.equal(e.kind, "policy_denied");
      assert.match(e.message, /NEXUS_CLOUD_MAX_REQUESTS=1/);
      assert.equal(m.seen.length, 1);
      const t = UsageLedger.global().cloudTotals();
      assert.equal(t.requests, 1, "the refused request is not counted as usage");
      assert.equal(t.inputTokens, 5);
      assert.match(UsageLedger.global().summary()!, /cost unknown/);
    } finally { await m.close(); }
  });

  test("a cost limit cannot be enforced against a provider that does not report cost: refused, not guessed", async () => {
    const m = await mock((_s, res) => json(res, 200, {}));
    try {
      UsageLedger.global().limits = { maxCostUsd: 1 };
      const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletion(msgs, []));
      assert.match(e.message, /does not report cost/);
      assert.equal(m.seen.length, 0);
    } finally { await m.close(); }
  });

  test("an authorized plain cloud endpoint is disclosure-gated but takes no unreleased limit reservations", async () => {
    const m = await mock((_s, res) => json(res, 200, { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    try {
      UsageLedger.global().limits = { maxRequests: 1 };
      const c = cfg(undefined, m.url, { apiKey: "k", cloudRoutedOrigins: [m.origin], authorizedDisclosureOrigins: [m.origin] });
      for (let i = 0; i < 3; i++) await new LocalLlmClient(c).chatCompletion(msgs, []);
      assert.equal(m.seen.length, 3);
    } finally { await m.close(); }
  });

  test("the appliance is not subject to cloud limits", async () => {
    const m = await mock((_s, res) => json(res, 200, { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    try {
      UsageLedger.global().limits = { maxRequests: 0.5 };
      await new LocalLlmClient(cfg(undefined, m.url, { apiKey: "local" })).chatCompletion(msgs, []);
      assert.equal(m.seen.length, 1);
      assert.equal(UsageLedger.global().cloudTotals().requests, 0, "appliance requests do not count toward cloud limits");
      assert.equal(UsageLedger.global().all()[0]?.origin_class, "local");
    } finally { await m.close(); }
  });
});

// ---------------------------------------------------------------- agent journeys

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cloud-repo-"));
  fs.writeFileSync(path.join(repo, "notes.txt"), "cloud journey fixture\n");
  execSync("git init -q && git config user.name t && git config user.email t@t.invalid && git add . && git commit -qm base", { cwd: repo, stdio: "ignore" });
  return repo;
}

describe("agent journeys over cloud providers", () => {
  test("Anthropic journey: infer, run an authorized tool once, return its result, finish truthfully; persisted state holds no key", async () => {
    const m = await mock((s, res, n) => n === 1
      ? sendSse(res, a.start() + a.text(0, "Listing.") + a.tool(1, "toolu_list", "list_dir", ['{"path":', ' "."}']) + a.end("tool_use"))
      : sendSse(res, a.start() + a.text(0, "The repository holds notes.txt.") + a.end()));
    const repo = makeRepo();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cloud-state-"));
    const agent = new AutonomousAgent(cfg("anthropic", `${m.url}/v1`, { workspace: repo, maxSteps: 4, apiKey: "sk-ant-JOURNEY-secret-0001" }));
    const ag = agent as any;
    ag.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [ag.primaryWorkspacePathIdentity] });
    const tools: string[] = [];
    agent.setObserver({ onToolStart: (e) => tools.push(e.tool) });
    try {
      const result = await agent.runTurn("What files are in the repository?");
      assert.equal(result.execution, "COMPLETED");
      assert.equal(result.modelStop, "FINAL_TEXT");
      assert.deepEqual(tools, ["list_dir"], "the tool ran exactly once");
      assert.equal(m.seen.length, 2);
      const second = m.seen[1].body.messages;
      const use = second[1].content.find((b: any) => b.type === "tool_use");
      const res = second[2].content.find((b: any) => b.type === "tool_result");
      assert.equal(use.id, "toolu_list");
      assert.equal(res.tool_use_id, "toolu_list");
      assert.match(res.content, /notes\.txt/);
      const stats = agent.getTokenStats();
      assert.equal(stats.prompt, 84, "provider-reported input tokens (2 × 42)");
      // Durable state and receipts never contain the credential.
      const dump = (dir: string): string => fs.readdirSync(dir, { withFileTypes: true }).map((d) => d.isDirectory() ? dump(path.join(dir, d.name)) : fs.readFileSync(path.join(dir, d.name), "utf-8")).join("\n");
      const persisted = dump(stateDir) + dump(path.join(repo, ".nexus"));
      assert.match(persisted, /toolu_list/, "the conversation was persisted");
      assert.doesNotMatch(persisted, /sk-ant-JOURNEY/);
      // Restore: a new agent over the same state recovers the conversation with tool pairs intact.
      const restored = new AutonomousAgent(cfg("anthropic", `${m.url}/v1`, { workspace: repo, apiKey: "sk-ant-JOURNEY-secret-0001" }));
      const rs = restored as any;
      rs.stateManager = ag.stateManager;
      const recovered = rs.stateManager.loadTaskState(ag.currentTaskId);
      assert.ok(recovered?.messages?.some((msg: ChatMessage) => msg.role === "tool" && msg.tool_call_id === "toolu_list"));
      restored.shutdown();
    } finally {
      agent.shutdown();
      await m.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("a mid-stream overload is recovered by the bounded recovery loop without running a partial tool call", async () => {
    const m = await mock((_s, res, n) => {
      if (n === 1) return sendSse(res, a.start() + a.tool(0, "toolu_x", "list_dir", ['{"pa']) + sseEvent({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
      return sendSse(res, a.start() + a.text(0, "fine") + a.end());
    });
    const repo = makeRepo();
    const agent = new AutonomousAgent(cfg("anthropic", `${m.url}/v1`, { workspace: repo }));
    const ag = agent as any;
    ag.recoveryClock = fakeClock();
    ag.recoveryPolicy = { ...DEFAULT_RECOVERY_POLICY, probeTimeoutMs: 500 };
    const tools: string[] = [];
    agent.setObserver({ onToolStart: (e) => tools.push(e.tool) });
    try {
      const result = await agent.runTurn("go");
      assert.equal(result.execution, "COMPLETED");
      assert.deepEqual(tools, [], "the partial tool call never ran");
      assert.equal(result.providerRecovery?.[0]?.submissions[0]?.condition, "OVERLOADED");
      assert.equal(m.seen.filter((s) => s.method === "POST").length, 2);
    } finally {
      agent.shutdown();
      await m.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("cloud planner / local coder: each role's credential reaches only its own destination", async () => {
    const cloud = await mock((_s, res) => sendSse(res, a.start() + a.tool(0, "toolu_p", "list_dir", ['{"path":"."}']) + a.end("tool_use")));
    const local = await mock((s, res) => s.body?.stream
      ? sendSse(res, sseEvent({ choices: [{ index: 0, delta: { content: "coded" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n")
      : json(res, 200, { choices: [{ message: { role: "assistant", content: "coded" }, finish_reason: "stop" }] }));
    const repo = makeRepo();
    const agent = new AutonomousAgent(cfg(undefined, local.url, {
      apiKey: "tok-LOCAL-0001",
      workspace: repo,
      plannerProvider: "anthropic",
      plannerModel: "claude-planner",
      plannerEndpoint: `${cloud.url}/v1`,
      plannerApiKey: "sk-ant-PLANNER-0001",
      coderModel: "engineering/b0",
    }));
    try {
      const result = await agent.runTurn("plan then code");
      assert.equal(result.execution, "COMPLETED", JSON.stringify({ f: result.inferenceFailure, c: cloud.seen.length, l: local.seen.map((s) => s.path) }));
      assert.equal(cloud.seen.length, 1);
      assert.equal(cloud.seen[0].headers["x-api-key"], "sk-ant-PLANNER-0001");
      assert.equal(cloud.seen[0].headers.authorization, undefined);
      assert.ok(local.seen.length >= 1);
      for (const s of local.seen) {
        assert.equal(s.headers.authorization, "Bearer tok-LOCAL-0001");
        assert.equal(s.headers["x-api-key"], undefined);
      }
      assert.equal(UsageLedger.global().all()[0].role, "planner");
    } finally {
      agent.shutdown();
      await cloud.close();
      await local.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- scheduled work units

describe("operation resources naming a provider", () => {
  test("configFor binds the provider's own key and origin, authorizes that destination, and never inherits the appliance key", async () => {
    const { AgentWorkUnitExecutor, resourcesFromConfig } = await import("../src/core/operation_runner.js");
    operator({ ANTHROPIC_API_KEY: "sk-ant-UNIT-0001" });
    const base = cfg(undefined, "https://10.0.8.5:8443/v1", { apiKey: "tok-APPLIANCE", credentialOrigin: "https://10.0.8.5:8443", authorizedDisclosureOrigins: ["https://10.0.8.5:8443"] });
    const exec = new AgentWorkUnitExecutor({ baseConfig: base });
    const c = exec.configFor({ id: "cloud", provider: "anthropic", providerId: "anthropic", endpoint: "https://api.anthropic.com/v1", model: "claude-x", capabilities: ["tools"] });
    assert.equal(c.provider, "anthropic");
    assert.equal(c.apiKey, "sk-ant-UNIT-0001");
    assert.equal(c.credentialOrigin, "https://api.anthropic.com");
    assert.ok(c.authorizedDisclosureOrigins!.some((o) => o === "https://api.anthropic.com"));
    const local = exec.configFor({ id: "local", provider: "x", endpoint: "https://10.0.8.5:8443/v1", model: "engineering/b0", capabilities: ["tools"] });
    assert.equal(local.provider, undefined);
    assert.equal(local.apiKey, "tok-APPLIANCE");

    const derived = resourcesFromConfig(cfg("openrouter", "https://openrouter.ai/api/v1", { model: "a/b", fallbackEndpoints: ["http://10.0.0.9/v1"] }));
    assert.deepEqual(derived.map((r) => [r.id, r.providerId, r.endpoint]), [["primary", "openrouter", "https://openrouter.ai/api/v1"]], "no /v1 suffix, no fallback resources");
  });
});

// ---------------------------------------------------------------- unsupported parameters

describe("parameters a provider rejects", () => {
  const rejectTemperature = (s: Seen, res: http.ServerResponse) =>
    s.body?.temperature !== undefined
      ? json(res, 400, { detail: "Unsupported parameter: temperature" })
      : sendSse(res, r.text("ok") + r.completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }]));

  test("ChatGPT plan never sends temperature or max_output_tokens (gpt-6-luna regression)", async () => {
    const m = await mock(rejectTemperature);
    try {
      const client = new LocalLlmClient(cfg("chatgpt", m.url, { model: "gpt-6-luna", apiKey: "at" }));
      (client as any).prepareCredential = async () => {}; // the sign-in itself is covered in provider_connect.test.ts
      const out = await client.chatCompletionStream(msgs, TOOLS, undefined);
      assert.equal(out.content, "ok");
      assert.equal(m.seen.length, 1, "no rejected first attempt");
      assert.equal("temperature" in m.seen[0].body, false);
      assert.equal("max_output_tokens" in m.seen[0].body, false);
    } finally { await m.close(); }
  });

  test("the model rule covers every reasoning generation after gpt-5", async () => {
    const { acceptsTemperature } = await import("../src/protocols/openai_responses.js");
    for (const m of ["gpt-5", "gpt-5.6-luna", "gpt-6-luna", "gpt-6.1-sol", "gpt-10", "o3", "openai/gpt-6", "gpt-5-codex"]) assert.equal(acceptsTemperature(m), false, m);
    for (const m of ["gpt-4.1", "gpt-4o-mini", "openai/gpt-4o"]) assert.equal(acceptsTemperature(m), true, m);
  });

  test("an unknown model's rejected parameter is dropped once, remembered, and the request resent", async () => {
    const m = await mock(rejectTemperature);
    try {
      const client = new LocalLlmClient(cfg("openai", `${m.url}/v1`, { model: "acme-reasoner-2" }));
      assert.equal((await client.chatCompletionStream(msgs, [], undefined, "req-a")).content, "ok");
      assert.deepEqual(m.seen.map((s) => "temperature" in s.body), [true, false]);
      assert.equal((await client.chatCompletionStream(msgs, [], undefined, "req-b")).content, "ok");
      assert.equal("temperature" in m.seen[2].body, false, "learned: omitted from the start");
      assert.equal(m.seen.length, 3);
      assert.deepEqual(UsageLedger.global().all().map((x) => [x.requestId, x.outcome]), [["req-a", "completed"], ["req-b", "completed"]], "one receipt per request");
    } finally { await m.close(); }
  });

  test("a rejection naming a required parameter is not retried", async () => {
    const m = await mock((_s, res) => json(res, 400, { error: { message: "Unsupported parameter: tools", param: "tools", code: "unsupported_parameter" } }));
    try {
      const e = await rejects(new LocalLlmClient(cfg("openai", `${m.url}/v1`, { model: "x" })).chatCompletionStream(msgs, TOOLS, undefined));
      assert.equal(e.httpStatus, 400);
      assert.equal(m.seen.length, 1);
    } finally { await m.close(); }
  });

  test("the appliance path never drops a sampling parameter (only the optional max_tokens / stream_options)", async () => {
    const m = await mock((_s, res) => json(res, 400, { detail: "Unsupported parameter: temperature" }));
    try {
      await rejects(new LocalLlmClient(cfg(undefined, m.url, { apiKey: "local" })).chatCompletion(msgs, []));
      assert.equal(m.seen.length, 1);
    } finally { await m.close(); }
  });
});

// ---------------------------------------------------------------- provider refusals (DR21)

describe("provider refusals are never an ordinary completion (DR21/D37)", () => {
  const call = { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}", status: "completed" };
  const responses = (content: any[], extra: any[] = []) => ({ id: "r1", status: "completed", output: [{ type: "message", content }, ...extra] });
  const bedrock = (stopReason: string, content: any[]) => ({ output: { message: { content } }, stopReason, usage: { inputTokens: 3, outputTokens: 1 } });
  const adapters = [
    {
      provider: "anthropic", base: "/v1",
      text: { id: "m1", content: [{ type: "text", text: "I will not do that." }, { type: "tool_use", id: "t1", name: "read_file", input: {} }], stop_reason: "refusal", usage: {} },
      empty: { id: "m2", content: [], stop_reason: "refusal", usage: {} },
      ok: { id: "m3", content: [{ type: "text", text: "I will not do that." }], stop_reason: "end_turn", usage: {} },
    },
    {
      provider: "openai", base: "/v1",
      text: responses([{ type: "refusal", refusal: "I will not do that." }], [call]),
      empty: responses([{ type: "refusal", refusal: "" }]),
      ok: responses([{ type: "output_text", text: "I will not do that." }]),
    },
    {
      provider: "bedrock-fixture", base: "",
      text: bedrock("guardrail_intervened", [{ text: "I will not do that." }, { toolUse: { toolUseId: "t1", name: "read_file", input: {} } }]),
      empty: bedrock("content_filtered", []),
      ok: bedrock("end_turn", [{ text: "I will not do that." }]),
    },
  ];
  for (const x of adapters) {
    test(`${x.provider}: text-bearing and empty refusals fail the request without retry; an ordinary answer completes`, async () => {
      const aws = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION", "AWS_SESSION_TOKEN"] as const;
      const saved = aws.map((k) => process.env[k]);
      process.env.AWS_ACCESS_KEY_ID = "AK";
      process.env.AWS_SECRET_ACCESS_KEY = "SK";
      process.env.AWS_REGION = "us-east-1";
      delete process.env.AWS_SESSION_TOKEN;
      const m = await mock((_s, res, n) => json(res, 200, [x.text, x.empty, x.ok][n - 1]));
      setOperatorProviders(parseProvidersDocument({ providers: { "bedrock-fixture": { label: "Bedrock fixture", protocol: "bedrock-converse", baseUrl: m.url, auth: "sigv4" } } }));
      try {
        const client = new LocalLlmClient(cfg(x.provider, `${m.url}${x.base}`));
        const e = await rejects(client.chatCompletion(msgs, TOOLS, "refused-text"));
        assert.equal(e.kind, "protocol_error");
        assert.equal(e.failoverEligible, false);
        assert.match(e.message, /refus/i);
        assert.match(e.message, /I will not do that\./);
        assert.equal(e.partialText, "I will not do that.");
        const none = await rejects(client.chatCompletion(msgs, TOOLS, "refused-empty"));
        assert.equal(none.kind, "protocol_error");
        assert.match(none.message, /refus/i);
        assert.equal((await client.chatCompletion(msgs, TOOLS, "answered")).content, "I will not do that.");
        assert.equal(m.seen.length, 3, "a refusal is never retried");
        assert.deepEqual(UsageLedger.global().all().map((r) => [r.requestId, r.outcome]), [["refused-text", "failed"], ["refused-empty", "failed"], ["answered", "completed"]]);
      } finally {
        setOperatorProviders([]);
        await m.close();
        aws.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
      }
    });
  }

  const SECRET_TEXT = "I cannot use sk-ant-api03-AAAABBBBCCCCDDDDEEEE or Bearer abcdefghijklmnop1234567890 here.";
  const leaks = (value: unknown) => /sk-ant-api03-AAAA|abcdefghijklmnop1234567890/.test(JSON.stringify(value));

  test("a key or bearer token in a refusal never reaches the error or the receipt, streamed or not", async () => {
    const aws = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"] as const;
    const saved = aws.map((k) => process.env[k]);
    process.env.AWS_ACCESS_KEY_ID = "AK";
    process.env.AWS_SECRET_ACCESS_KEY = "SK";
    process.env.AWS_REGION = "us-east-1";
    const bodies: Record<string, unknown> = {
      anthropic: { id: "m1", content: [{ type: "text", text: SECRET_TEXT }], stop_reason: "refusal", usage: {} },
      openai: responses([{ type: "refusal", refusal: SECRET_TEXT }]),
      "bedrock-fixture": bedrock("guardrail_intervened", [{ text: SECRET_TEXT }]),
    };
    const streams: Record<string, string> = {
      anthropic: a.start() + a.text(0, SECRET_TEXT) + a.end("refusal"),
      openai: sseEvent({ type: "response.refusal.delta", output_index: 0, delta: SECRET_TEXT }) + r.completed([{ type: "message", content: [{ type: "refusal", refusal: SECRET_TEXT }] }]),
    };
    try {
      for (const provider of Object.keys(bodies)) {
        for (const stream of [false, true]) {
          if (stream && !streams[provider]) continue;
          UsageLedger.resetGlobal();
          const m = await mock((_s, res) => (stream ? sendSse(res, streams[provider]) : json(res, 200, bodies[provider])));
          setOperatorProviders(parseProvidersDocument({ providers: { "bedrock-fixture": { label: "Bedrock fixture", protocol: "bedrock-converse", baseUrl: m.url, auth: "sigv4" } } }));
          try {
            const client = new LocalLlmClient(cfg(provider, provider === "bedrock-fixture" ? m.url : `${m.url}/v1`));
            const e = await rejects(stream ? client.chatCompletionStream(msgs, TOOLS, () => {}) : client.chatCompletion(msgs, TOOLS));
            const label = `${provider} ${stream ? "streamed" : "non-streamed"}`;
            assert.equal(e.kind, "protocol_error", label);
            assert.equal(e.failoverEligible, false, label);
            assert.equal(m.seen.length, 1, `${label}: one POST`);
            assert.equal(leaks(e.message), false, `${label}: message`);
            assert.equal(leaks(e.partialText), false, `${label}: partial text`);
            assert.equal(leaks(UsageLedger.global().all()), false, `${label}: receipt`);
            assert.match(e.message, /I cannot use/, `${label}: the refusal is still shown`);
          } finally { setOperatorProviders([]); await m.close(); }
        }
      }
    } finally {
      aws.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    }
  });

  test("a Responses refusal delta never reaches the stream callback, only the sanitized error", async () => {
    const m = await mock((_s, res) => sendSse(res,
      sseEvent({ type: "response.refusal.delta", output_index: 0, delta: SECRET_TEXT.slice(0, 20) }) +
      sseEvent({ type: "response.refusal.delta", output_index: 0, delta: SECRET_TEXT.slice(20) }) +
      r.completed([{ type: "function_call", call_id: "c1", name: "read_file", arguments: "{}", status: "completed" }])));
    try {
      const tokens: string[] = [];
      const client = new LocalLlmClient(cfg("openai", `${m.url}/v1`));
      const e = await rejects(client.chatCompletionStream(msgs, TOOLS, (t) => tokens.push(t)));
      assert.equal(e.kind, "protocol_error");
      assert.deepEqual(tokens, [], "no refusal text is forwarded to the stdout/assistant-delta callback");
      assert.equal(leaks(e.message) || leaks(e.partialText), false);
      assert.match(e.message, /I cannot use/);
    } finally { await m.close(); }
  });

  test("a refusal's provider-controlled text cannot move the operator's terminal", async () => {
    const m = await mock((_s, res) => json(res, 200, { id: "m1", content: [{ type: "text", text: `\u001b[2J${"x".repeat(5000)}` }], stop_reason: "refusal", usage: {} }));
    try {
      const e = await rejects(new LocalLlmClient(cfg("anthropic", `${m.url}/v1`)).chatCompletion(msgs, []));
      assert.equal(e.message.includes("\u001b"), false);
      assert.ok(e.message.length < 800);
    } finally { await m.close(); }
  });
});

// ---------------------------------------------------------------- reservation ownership (DR177)

describe("each live submission owns its reservation (DR177)", () => {
  const answer = { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 2 } };
  /** Holds every request open until the test answers it, in any order. */
  async function held() {
    const open: http.ServerResponse[] = [];
    // A third request that wrongly reaches the provider is answered, so its admission shows as a failed assertion.
    const m = await mock((_s, res, n) => { if (n > 2) json(res, 200, answer); else open.push(res); });
    const arrived = async (n: number) => {
      for (let i = 0; open.length < n && i < 500; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(open.length, n);
    };
    return { m, open, arrived };
  }
  const caps: Array<[string, () => void]> = [
    ["process-wide request cap", () => { UsageLedger.global().limits = { maxRequests: 2 }; }],
    ["provider-only request cap", () => { UsageLedger.global().providerLimits = { anthropic: { maxRequests: 2 } }; }],
    // Each request reserves the 8192-token output allowance plus its input estimate.
    ["token cap", () => { UsageLedger.global().limits = { maxTokens: 17_000 }; }],
  ];
  const endings: Array<[string, number, "ok" | "fail" | "cancel"]> = [
    ["the first finishes", 0, "ok"],
    ["the second finishes", 1, "ok"],
    ["the first fails", 0, "fail"],
    ["the first is cancelled", 0, "cancel"],
  ];
  for (const [cap, apply] of caps) {
    for (const [name, first, how] of endings) {
      for (const sameId of [false, true]) {
        test(`${cap}, ${name}${sameId ? ", one caller-supplied id" : ""}: the other request stays reserved`, async () => {
          const h = await held();
          try {
            apply();
            const stop = [new AbortController(), new AbortController()];
            const shared = new LocalLlmClient(cfg("anthropic", `${h.m.url}/v1`));
            // One client, or two clients given the same request id.
            const clients = sameId ? [shared, new LocalLlmClient(cfg("anthropic", `${h.m.url}/v1`))] : [shared, shared];
            const calls: Array<Promise<string>> = [];
            for (const i of [0, 1]) {
              calls.push(clients[i].chatCompletion(msgs, [], sameId ? "dup" : `req-${i}`, stop[i].signal).then(() => "ok", (e) => (e as InferenceError).kind));
              await h.arrived(i + 1);
            }
            const third = () => rejects(new LocalLlmClient(cfg("anthropic", `${h.m.url}/v1`)).chatCompletion(msgs, []));
            assert.equal((await third()).kind, "policy_denied", "both in flight");
            if (how === "cancel") stop[first].abort();
            else json(h.open[first], how === "ok" ? 200 : 500, how === "ok" ? answer : { error: { message: "boom" } });
            await calls[first];
            // A finished request is charged and the other one still holds its own slot.
            assert.equal((UsageLedger.global() as any).reserved.size, 1, "the other request is still reserved");
            // Under a request cap the finished request is charged and the pending one holds the other slot.
            if (cap !== "token cap") assert.equal((await third()).kind, "policy_denied", "one finished, one in flight");
            json(h.open[1 - first], 200, answer);
            assert.equal(await calls[1 - first], "ok");
            assert.equal(h.m.seen.length, 2);
            assert.equal(UsageLedger.global().cloudTotals().requests, 2);
            assert.equal((UsageLedger.global() as any).reserved.size, 0, "no pending reservation");
          } finally { await h.m.close(); }
        });
      }
    }
  }

  test("a caller's id can be reused once its request has finished", async () => {
    const m = await mock((_s, res) => json(res, 200, answer));
    try {
      UsageLedger.global().limits = { maxRequests: 2 };
      const client = new LocalLlmClient(cfg("anthropic", `${m.url}/v1`));
      await client.chatCompletion(msgs, [], "again");
      await client.chatCompletion(msgs, [], "again");
      assert.equal((await rejects(client.chatCompletion(msgs, [], "again"))).kind, "policy_denied");
      assert.equal(m.seen.length, 2);
      assert.deepEqual(m.seen.map((s) => s.headers["x-request-id"]), ["again", "again"], "correlation id is unchanged on the wire");
    } finally { await m.close(); }
  });
});

// ---------------------------------------------------------------- evidence across streams and retries (DR178)

describe("each receipt carries its own request's evidence (DR178/D357)", () => {
  const chunk = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
  const opening = (id: string | undefined, model: string) => chunk({ ...(id ? { id } : {}), model, choices: [{ index: 0, delta: { content: "ok" } }] });
  const closing = (input: number) => chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: input, completion_tokens: 1 } }) + "data: [DONE]\n\n";

  for (const firstDone of [0, 1]) {
    for (const ids of [true, false]) {
      for (const interrupted of [false, true]) {
        test(`call ${firstDone + 1} finishes first, ${ids ? "with" : "without"} response ids, ${interrupted ? "one stream interrupted" : "both complete"}`, async () => {
          const open: http.ServerResponse[] = [];
          const m = await mock((_s, res) => {
            const i = open.push(res) - 1;
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(opening(ids ? `resp-${i}` : undefined, `model-${i}`));
          });
          try {
            const client = new LocalLlmClient(cfg("openrouter", `${m.url}/api/v1`));
            const calls: Array<Promise<unknown>> = [];
            for (const i of [0, 1]) {
              let seen!: () => void;
              const token = new Promise<void>((r) => { seen = r; });
              calls.push(client.chatCompletionStream(msgs, [], () => seen(), `req-${i}`).catch((e) => e));
              await token;
            }
            const second = 1 - firstDone;
            if (interrupted) open[firstDone].destroy();
            else open[firstDone].end(closing(10 + firstDone));
            await calls[firstDone];
            open[second].end(closing(10 + second));
            await calls[second];
            const receipts = new Map(UsageLedger.global().all().map((r) => [r.requestId, r]));
            for (const i of [0, 1]) {
              const r = receipts.get(`req-${i}`)!;
              const cut = interrupted && i === firstDone;
              assert.equal(r.outcome, cut ? "failed" : "completed");
              assert.equal(r.effectiveModel, `model-${i}`);
              assert.equal(r.providerRequestId, ids ? `resp-${i}` : undefined);
              assert.equal(r.usage?.inputTokens, cut ? undefined : 10 + i);
            }
          } finally { await m.close(); }
        });
      }
    }
  }
});

describe("every sent attempt stays accounted (DR178/D358)", () => {
  const rejectTemperature = (s: Seen, res: http.ServerResponse) =>
    s.body?.temperature !== undefined
      ? json(res, 400, { detail: "Unsupported parameter: temperature" })
      : sendSse(res, r.text("ok") + r.completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }]));
  const openai = (url: string) => new LocalLlmClient(cfg("openai", `${url}/v1`, { model: "acme-reasoner-2" }));
  const limit: Array<[string, (maxRequests: number) => void]> = [
    ["process-wide", (maxRequests) => { UsageLedger.global().limits = { maxRequests }; }],
    ["per-provider", (maxRequests) => { UsageLedger.global().providerLimits = { openai: { maxRequests } }; }],
  ];
  for (const [scope, apply] of limit) {
    for (const receipts of [true, false]) {
      const suffix = `${scope} cap, receipts ${receipts ? "on" : "off"}`;
      for (const cap of [1, 2]) {
        test(`${suffix}: a cap of ${cap} admits exactly ${cap} POST(s) across a parameter retry`, async () => {
          const saved = process.env.NEXUS_RECEIPTS;
          if (!receipts) process.env.NEXUS_RECEIPTS = "0";
          const m = await mock(rejectTemperature);
          const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dr178-ws-")));
          try {
            apply(cap);
            const client = new LocalLlmClient(cfg("openai", `${m.url}/v1`, { model: "acme-reasoner-2", workspace }));
            const first = client.chatCompletionStream(msgs, [], undefined, "first");
            if (cap === 1) assert.equal((await rejects(first)).kind, "policy_denied");
            else assert.equal((await first).content, "ok");
            const next = await rejects(new LocalLlmClient(cfg("openai", `${m.url}/v1`, { model: "acme-reasoner-2", workspace })).chatCompletionStream(msgs, [], undefined, "next"));
            assert.equal(next.kind, "policy_denied");
            assert.equal(m.seen.length, cap);
            if (receipts) {
              const [sent, refused] = UsageLedger.global().all();
              assert.equal(sent.executions ?? 1, cap);
              assert.equal(sent.usageConfidence, cap === 1 ? "none" : "provider", "a rejected attempt is not a charge");
              assert.equal(refused.executions, undefined, "a refusal before any send is not a request");
              assert.equal(UsageLedger.global().cloudTotals().requests, cap);

              // The send is on disk even when its request ended in a refusal; the refusal that sent nothing is not.
              const lines = fs.readFileSync(path.join(workspace, ".nexus", "inference_receipts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
              assert.deepEqual(lines.map((l) => l.requestId), ["first"]);
            }
          } finally {
            await m.close();
            fs.rmSync(workspace, { recursive: true, force: true });
            if (saved === undefined) delete process.env.NEXUS_RECEIPTS;
            else process.env.NEXUS_RECEIPTS = saved;
          }
        });
      }
    }
  }

  test("a retry's slot stays held while it is in flight", async () => {
    let held: http.ServerResponse | undefined;
    const m = await mock((s, res, n) => {
      if (s.body?.temperature !== undefined) return json(res, 400, { detail: "Unsupported parameter: temperature" });
      if (n === 2) held = res;
      else return sendSse(res, r.completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }]));
    });
    try {
      UsageLedger.global().limits = { maxRequests: 2 };
      const first = openai(m.url).chatCompletionStream(msgs, [], undefined);
      for (let i = 0; !held && i < 500; i++) await new Promise((done) => setTimeout(done, 10));
      assert.equal((await rejects(openai(m.url).chatCompletionStream(msgs, [], undefined))).kind, "policy_denied");
      await sendSse(held!, r.completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }]));
      await first;
      assert.equal(m.seen.length, 2);
    } finally { await m.close(); }
  });

  const emptyStream = (usage: object) => `data: ${JSON.stringify({ id: "gen-1", model: "m1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`;
  const chatAnswer = (usage: object) => ({ id: "gen-2", model: "m1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage });
  for (const [name, first, second, cost] of [
    ["both report cost", { prompt_tokens: 700, completion_tokens: 0, cost: 0.01 }, { prompt_tokens: 5, completion_tokens: 2, cost: 0.02 }, 0.03],
    ["only the answer reports cost", { prompt_tokens: 700, completion_tokens: 0 }, { prompt_tokens: 5, completion_tokens: 2, cost: 0.02 }, undefined],
  ] as const) {
    test(`an empty stream and its successful re-request are both on the receipt (${name})`, async () => {
      const m = await mock((_s, res, n) => (n === 1 ? sendSse(res, emptyStream(first)) : json(res, 200, chatAnswer(second))));
      try {
        const client = new LocalLlmClient(cfg("openrouter", `${m.url}/api/v1`));
        assert.equal((await client.chatCompletionStream(msgs, [], undefined)).content, "ok");
        assert.equal(m.seen.length, 2);
        const [receipt] = UsageLedger.global().all();
        assert.equal(receipt.executions, 2);
        assert.equal(receipt.usage?.inputTokens, 705);
        assert.equal(receipt.usage?.outputTokens, 2);
        assert.equal(receipt.usage?.costUsd, cost, "a cost is known only when every send reported one");
        assert.equal(receipt.costConfidence, cost === undefined ? "unknown" : "provider-reported");
        assert.equal(UsageLedger.global().cloudTotals().inputTokens, 705, "token limits see both sends");
        assert.equal(client.getLastUsage()?.inputTokens, 5, "the answering request alone sizes the context");
      } finally { await m.close(); }
    });
  }

  for (const how of ["fails with HTTP 500", "is aborted mid-flight"] as const) {
    test(`an empty stream that reported cost 0, then a re-request that ${how}, is uncertain and unpriced`, async () => {
      let second: http.ServerResponse | undefined;
      const m = await mock((_s, res, n) => {
        if (n === 1) return sendSse(res, emptyStream({ prompt_tokens: 700, completion_tokens: 0, cost: 0 }));
        if (how === "fails with HTTP 500") return json(res, 500, { error: { message: "boom" } });
        second = res;
      });
      try {
        UsageLedger.global().limits = { maxCostUsd: 1 };
        const stop = new AbortController();
        const call = new LocalLlmClient(cfg("openrouter", `${m.url}/api/v1`)).chatCompletionStream(msgs, [], undefined, "req", stop.signal);
        if (how !== "fails with HTTP 500") {
          for (let i = 0; !second && i < 500; i++) await new Promise((done) => setTimeout(done, 10));
          stop.abort();
        }
        await rejects(call);
        const [receipt] = UsageLedger.global().all();
        assert.equal(receipt.executions, 2);
        assert.equal(receipt.usageConfidence, "uncertain", "the second send may have been billed with nothing reported");
        assert.equal(receipt.costConfidence, "unknown");
        assert.equal(receipt.usage?.costUsd, undefined);
        assert.equal(receipt.usage?.inputTokens, 700, "what the first send reported still counts");
        const totals = UsageLedger.global().cloudTotals();
        assert.equal(totals.uncertainRequests, 1);
        assert.equal(totals.unpricedRequests, 1);
        const next = await rejects(new LocalLlmClient(cfg("openrouter", `${m.url}/api/v1`)).chatCompletionStream(msgs, [], undefined));
        assert.match(next.message, /cannot be enforced/, "a cost cap stops admitting");
      } finally { await m.close(); }
    });
  }

  test("a re-request after an empty stream is admitted on top of what the first send used (DR178 review)", async () => {
    const m = await mock((_s, res, n) => (n === 1 ? sendSse(res, emptyStream({ prompt_tokens: 5_000_000, completion_tokens: 0, cost: 0 })) : json(res, 200, chatAnswer({ prompt_tokens: 1, completion_tokens: 1, cost: 0 }))));
    try {
      UsageLedger.global().limits = { maxTokens: 5_000_100 };
      const e = await rejects(new LocalLlmClient(cfg("openrouter", `${m.url}/api/v1`)).chatCompletionStream(msgs, [], undefined));
      assert.equal(e.kind, "policy_denied", "5M tokens already used leave no room for another estimated send");
      assert.equal(m.seen.length, 1, "the re-request was never sent");
    } finally { await m.close(); }
  });

  test("a re-request's earlier send stays reserved, in tokens and cost, for concurrent callers (DR178 review)", () => {
    const l = new UsageLedger();
    l.limits = { maxTokens: 5_150, maxCostUsd: 1 };
    assert.equal(l.admit("a", 100, true, undefined, undefined, 0), undefined);
    assert.equal(l.admit("a", 100, true, undefined, undefined, 1, { tokens: 5_000, costUsd: 0.4 }), undefined, "its own retry fits");
    assert.match(l.admit("b", 100, true) ?? "", /token limit would be exceeded/, "the earlier 5000 tokens plus the retry's 100 are held");
    l.release("a");
    assert.equal(l.admit("b", 100, true), undefined);

    // An earlier send that reported nothing keeps the estimate it was admitted with.
    const u = new UsageLedger();
    u.limits = { maxTokens: 250 };
    assert.equal(u.admit("a", 100, true), undefined);
    assert.equal(u.admit("a", 100, true, undefined, undefined, 1, {}), undefined, "100 held + 100 new fits 250");
    assert.match(u.admit("b", 100, true) ?? "", /token limit would be exceeded/, "200 held + 100 asked passes 250");

    const c = new UsageLedger();
    c.limits = { maxCostUsd: 1 };
    assert.equal(c.admit("a", 1, true, undefined, undefined, 1, { tokens: 10, costUsd: 0.6 }), undefined);
    assert.match(c.admit("b", 1, true, undefined, undefined, 1, { tokens: 10, costUsd: 0.6 }) ?? "", /cost limit reached/, "0.6 held for a plus 0.6 for b reaches the 1 USD cap");
    assert.match(c.admit("a2", 1, true, undefined, undefined, 1, { tokens: 10 }) ?? "", /cannot be enforced/, "an earlier send of unknown cost blocks a cost cap");
  });

  test("a partially reported uncertain receipt is unpriced for a provider cap, not priced from its partial tokens (DR178 review)", () => {
    const l = new UsageLedger();
    l.limits = {};
    l.providerLimits = { "302ai": { maxCostUsd: 1 } };
    l.record({
      at: new Date().toISOString(), requestId: "r1", role: "main", providerId: "302ai", selectedModel: "MiniMax-M1", endpointOrigin: "https://x", protocol: "openai-chat",
      disclosure: "cloud", outcome: "failed", failureKind: "http_error", executions: 2, usage: { inputTokens: 700, outputTokens: 0 }, usageConfidence: "uncertain", costConfidence: "unknown",
    } as InferenceReceipt);
    assert.equal(l.cloudTotals("302ai").unpricedRequests, 1);
    assert.match(l.admit("r2", 1, false, "302ai", "MiniMax-M1") ?? "", /cannot be enforced/);
  });

  for (const cost of [0, undefined]) {
    test(`an empty stream keeps its ${cost === 0 ? "reported zero cost" : "unknown cost"} when the re-request is refused`, async () => {
      const m = await mock((_s, res) => sendSse(res,
        `data: ${JSON.stringify({ id: "gen-1", model: "m1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 0, ...(cost === undefined ? {} : { cost }) } })}\n\ndata: [DONE]\n\n`));
      try {
        UsageLedger.global().limits = { maxRequests: 1 };
        const e = await rejects(new LocalLlmClient(cfg("openrouter", `${m.url}/api/v1`)).chatCompletionStream(msgs, [], undefined));
        assert.equal(e.kind, "policy_denied");
        assert.equal(m.seen.length, 1);
        const [receipt] = UsageLedger.global().all();
        assert.equal(receipt.usageConfidence, "provider");
        assert.equal(receipt.executions ?? 1, 1, "the refused re-request was not sent");
        const totals = UsageLedger.global().cloudTotals();
        assert.equal(totals.requests, 1);
        assert.equal(totals.inputTokens, 7);
        assert.equal(totals.unpricedRequests, cost === 0 ? 0 : 1);
      } finally { await m.close(); }
    });
  }
});

describe("one client's overlapping requests keep their own receipt state (DR177 review)", () => {
  test("a request that fails after another finished does not inherit its id, model or usage", async () => {
    const answer = { id: "msg-A", model: "model-A", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 7, output_tokens: 3 } };
    let b: http.ServerResponse | undefined;
    const m = await mock((_s, res, n) => { if (n === 1) b = res; else json(res, 200, answer); });
    try {
      const client = new LocalLlmClient(cfg("anthropic", `${m.url}/v1`));
      const failing = rejects(client.chatCompletion(msgs, TOOLS, "B"));
      for (let i = 0; !b && i < 500; i++) await new Promise((r) => setTimeout(r, 10));
      await client.chatCompletion(msgs, TOOLS, "A");
      json(b!, 400, { error: { message: "bad request" } });
      await failing;
      const receipts = UsageLedger.global().all();
      const ofB = receipts.find((r) => r.requestId === "B");
      assert.ok(ofB, "B has a receipt");
      assert.equal(ofB.providerRequestId, undefined, "A's provider request id is not B's");
      assert.equal(ofB.effectiveModel, undefined, "A's model is not B's");
      assert.equal(ofB.usage, undefined, "A's usage is not B's");
      assert.equal(receipts.find((r) => r.requestId === "A")?.usage?.inputTokens, 7);
    } finally { await m.close(); }
  });
});

test("explicit provider model names survive automatic model detection", async () => {
  const { autoDetectModel } = await import("../src/config.js");
  const cfg = { provider: "openai", model: "local-model" } as HarnessConfig;
  assert.equal(await autoDetectModel(cfg), cfg);
});

test("concurrent requests on one client each complete their own prompt prefix measurement", async () => {
  const m = await mock(async (_s, res, n) => {
    // The first request answers last, so the second one has started before the first completes.
    await new Promise((resolve) => setTimeout(resolve, n === 1 ? 200 : 20));
    json(res, 200, { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  });
  try {
    const client = new LocalLlmClient(cfg(undefined, `${m.url}/v1`, { apiKey: "local" }));
    const tracker = (client as any).prefixTracker;
    const completed: unknown[] = [];
    const complete = tracker.complete.bind(tracker);
    tracker.complete = (evidence: unknown, ...rest: unknown[]) => { completed.push(evidence); return complete(evidence, ...rest); };
    await Promise.all([client.chatCompletion(msgs, [], "one"), client.chatCompletion(msgs, [], "two")]);
    assert.equal(completed.length, 2);
    assert.notEqual(completed[0], completed[1], "one request completed the other's measurement");
  } finally { await m.close(); }
});

/** What a gateway's manifest sets is used for that gateway alone: per model, per connection, and across restarts. */
import "./helpers/leak_guard.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { AutonomousAgent } from "../src/agent.js";
import { createRoleClient, LocalLlmClient, setCredentialAuthority } from "../src/client.js";
import { buildConfig, getSavedOperatorProviderSettings, loadEnvironment, operatorConfigLoadError, saveDiscoveredProviderDefinition, saveDiscoveredProviderSettings } from "../src/config.js";
import { ApplicationCore } from "../src/core/app.js";
import { setKeychainEnvironmentForTests } from "../src/keychain.js";
import { discoverProviderWaterfall, parseNexusProviderManifest, WELL_KNOWN_MANIFEST_PATH, type DiscoveryWaterfallOptions } from "../src/provider/discovery.js";
import { completeEndpointManifestHandshake, refreshSavedProviderManifestInBackground, runAutoDiscoveryHandshake } from "../src/provider/handshake.js";
import { hostPortKey, knownHostsPath, lookupKnownHostPin, pinnedHttpsFetch, saveKnownHostPin, TlsPinMismatchError } from "../src/provider/known_hosts.js";
import { registerProviderCommands } from "../src/provider_cli.js";
import { connectLocalEndpoint } from "../src/provider_connect.js";
import { providerDefinition } from "../src/providers.js";
import { SidecarServer } from "../src/sidecar.js";
import type { HarnessConfig } from "../src/types.js";
import { UsageLedger } from "../src/usage.js";

const GATEWAY = "homelab-ai-gateway";
const SETTINGS = ["LOCAL_LLM_ENDPOINT", "LOCAL_LLM_MODEL", "NEXUS_BASE_URL", "OPENAI_BASE_URL", "NEXUS_PROVIDER", "NEXUS_MODEL", "NEXUS_LOCAL_ORIGINS", "NEXUS_HOMELAB_AI_GATEWAY_BASE_URL"];

function operatorHome(t: TestContext): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-server-settings-"));
  const before = Object.fromEntries(["HOME", ...SETTINGS].map((key) => [key, process.env[key]]));
  for (const key of SETTINGS) delete process.env[key];
  process.env.HOME = home;
  setCredentialAuthority({ HOME: home }, home);
  setKeychainEnvironmentForTests({ home, env: { HOME: home, NEXUS_DISABLE_KEYCHAIN: "1" } });
  loadEnvironment();
  t.after(() => {
    setKeychainEnvironmentForTests(undefined);
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setCredentialAuthority({ ...(before.HOME ? { HOME: before.HOME } : {}) }, before.HOME || os.homedir());
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

const raw = (over: Record<string, unknown> = {}) => ({
  provider_id: GATEWAY,
  display_name: "Homelab AI",
  base_url: "/v1",
  profiles: {
    default: { model: "coder-32b", context_window: 65536, max_output_tokens: 8000 },
    fast: { model: "coder-7b", context_window: 32768, max_output_tokens: 2000 },
  },
  durability_hints: { first_token_timeout_ms: 25000, supports_idempotency_key: true },
  ...over,
});
const manifestAt = (origin: string, over: Record<string, unknown> = {}) => parseNexusProviderManifest(raw(over), `${origin}${WELL_KNOWN_MANIFEST_PATH}`);
const configFile = (home: string, name: string) => path.join(home, ".config", "nexus", name);
const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function listen(t: TestContext, server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    if (server instanceof http.Server) server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}
const serve = async (t: TestContext, handler: http.RequestListener) => `http://127.0.0.1:${await listen(t, http.createServer(handler))}`;

const base = (over: Partial<HarnessConfig> = {}): HarnessConfig =>
  ({ endpoint: "http://127.0.0.1:9/v1", model: "coder-32b", maxSteps: 2, temperature: 0, workspace: os.tmpdir(), shell: "bash", ...over }) as HarnessConfig;

/** Saves the gateway as `nexus connect` does, and starts a session from what was saved. */
async function connected(home: string, origin: string, over: Record<string, unknown> = {}): Promise<HarnessConfig> {
  const result = await completeEndpointManifestHandshake(origin, { homeDir: home, env: {}, prefetchedManifest: manifestAt(origin, over) });
  assert.equal(result.status, "configured", JSON.stringify(result));
  loadEnvironment();
  return buildConfig({ workspace: home, sandbox: "none" });
}

function certificate(t: TestContext): { key: Buffer; cert: Buffer; fingerprint256: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tls-cert-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [key, cert] = ["key.pem", "cert.pem"].map((name) => path.join(dir, name));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-keyout", key, "-out", cert, "-days", "1", "-nodes", "-subj", "/CN=homelab.local"], { stdio: "ignore" });
  const pem = fs.readFileSync(cert);
  return { key: fs.readFileSync(key), cert: pem, fingerprint256: new X509Certificate(pem).fingerprint256 };
}

test("each model has its own limits, live and after a restart, and the operator's output limit is never raised", async (t) => {
  const home = operatorHome(t);
  const config = await connected(home, "http://127.0.0.1:9", { tokenize_endpoint: false });
  const limits = async (client: LocalLlmClient) => {
    const { advertised } = await client.discoverAdvertisement();
    return [client.getOutputAllowance(), advertised?.contextLength, advertised?.tokenize];
  };
  // Nothing answers at this address, so what the client knows is what was saved.
  const client = new LocalLlmClient(config);
  client.setModel("coder-7b");
  assert.equal(client.getOutputAllowance(), 2000);
  client.setModel("coder-32b");
  assert.equal(client.getOutputAllowance(), 8000);
  assert.equal(createRoleClient(config, "search")?.getOutputAllowance(), 2000);
  assert.deepEqual(config.manifestCapabilities, { contextWindow: 65536, maxOutputTokens: 8000, tokenize: false, fast: { model: "coder-7b", contextWindow: 32768, maxOutputTokens: 2000 } });

  const origin = await serve(t, (_req, res) => json(res, 404, {}));
  const live = new LocalLlmClient({ ...config, endpoint: `${origin}/v1` });
  assert.deepEqual(await limits(live), [8000, 65536, false]);
  live.setModel("coder-7b");
  assert.deepEqual(await limits(live), [2000, 32768, false]);

  const limited = new LocalLlmClient({ ...config, completionReserveTokens: 4000 });
  assert.equal(limited.getOutputAllowance(), 4000);
  limited.setModel("coder-7b");
  assert.equal(limited.getOutputAllowance(), 2000);
  limited.applyProviderManifest(manifestAt("http://127.0.0.1:9", { profiles: { default: { model: "coder-32b", max_output_tokens: 16000 } } }));
  assert.equal(limited.getOutputAllowance(), 4000);
});

test("saved gateway settings are not used at another address of the same provider", async (t) => {
  const home = operatorHome(t);
  const saved = await connected(home, "http://127.0.0.1:9");
  assert.equal(saved.fastModel, "coder-7b");
  assert.equal(saved.roleRoutes?.search?.model, "coder-7b");

  process.env.NEXUS_HOMELAB_AI_GATEWAY_BASE_URL = "http://127.0.0.1:10/v1";
  setCredentialAuthority({ HOME: home, NEXUS_HOMELAB_AI_GATEWAY_BASE_URL: "http://127.0.0.1:10/v1" }, home);
  const moved = buildConfig({ workspace: home, sandbox: "none" });
  assert.equal(moved.endpoint, "http://127.0.0.1:10/v1");
  assert.equal(moved.provider, GATEWAY);
  for (const key of ["fastModel", "manifestUrl", "manifestCapabilities", "durabilityHints", "roleRoutes"] as const) assert.equal(moved[key], undefined, key);
});

test("two plain-HTTP servers on the local network both stay usable after a restart", async (t) => {
  const home = operatorHome(t);
  await connected(home, "http://first.local:8080");
  await connected(home, "http://second.local:8080", { provider_id: "second-gateway" });
  assert.equal(operatorConfigLoadError(), undefined);
  assert.equal(providerDefinition(GATEWAY)?.baseUrl, "http://first.local:8080/v1");
  assert.equal(buildConfig({ workspace: home, sandbox: "none" }).endpoint, "http://second.local:8080/v1");
  assert.equal(buildConfig({ workspace: home, sandbox: "none", provider: GATEWAY, model: "coder-32b" }).endpoint, "http://first.local:8080/v1");

  // `allowHttp` is no way to a public server, and a file that the next start would refuse is not written.
  const before = fs.readFileSync(configFile(home, "providers.json"), "utf8");
  const open = { id: "open", label: "Open", protocol: "openai-chat", baseUrl: "http://models.example.com/v1", auth: "none", allowHttp: true } as const;
  assert.throws(() => saveDiscoveredProviderDefinition(open, home), /http is allowed only for local destinations/);
  assert.equal(fs.readFileSync(configFile(home, "providers.json"), "utf8"), before);
});

test("a switch to another server drops the limits, timeouts, retries and pin of the one before; a model change keeps them", async (t) => {
  const home = operatorHome(t);
  const config = { ...(await connected(home, "http://127.0.0.1:9")), tlsPinnedFingerprint256: "ab".repeat(32) };
  const agent = new AutonomousAgent(config);
  t.after(() => agent.shutdown?.());
  const hints = () => agent.selectCognitiveClient(1, []).client.getDurabilityHints();

  agent.setInferenceTarget({ provider: GATEWAY, endpoint: config.endpoint, model: "coder-7b" });
  assert.equal(hints().supportsIdempotencyKey, true);
  assert.equal(agent.selectCognitiveClient(1, []).client.getOutputAllowance(), 2000);
  assert.equal(agent.getRoleClient("search")?.getModel(), "coder-7b");

  agent.setInferenceTarget({ provider: "local", endpoint: "http://127.0.0.1:10/v1", model: "other-model" });
  assert.deepEqual(hints(), {});
  assert.equal(agent.selectCognitiveClient(1, []).client.getOutputAllowance(), 8192);
  assert.equal(agent.getRoleClient("search"), undefined);
  for (const key of ["fastModel", "manifestUrl", "manifestCapabilities", "durabilityHints", "tlsPinnedFingerprint256", "roleRoutes"] as const) assert.equal(config[key], undefined, key);

  // Back on the saved gateway its settings are there again.
  agent.setInferenceTarget({ provider: GATEWAY, endpoint: "http://127.0.0.1:9/v1", model: "coder-32b" });
  assert.equal(hints().firstTokenTimeoutMs, 25000);
  assert.equal(agent.getRoleClient("memory")?.getModel(), "coder-7b");
});

test("a pin the operator set stays on its server through a model switch and a refresh", async (t) => {
  const home = operatorHome(t);
  const origin = await serve(t, (_req, res) => json(res, 200, raw({ profiles: { default: { model: "coder-32b", context_window: 131072 } } })));
  // It is not in known_hosts.json, so nothing else would hold the certificate.
  const pin = "ab".repeat(32);
  const config = { ...(await connected(home, origin)), tlsPinnedFingerprint256: pin };
  const agent = new AutonomousAgent(config);
  t.after(() => agent.shutdown?.());
  agent.setInferenceTarget({ provider: GATEWAY, endpoint: config.endpoint, model: "coder-7b" });
  assert.equal(config.tlsPinnedFingerprint256, pin);
  assert.equal((await refreshSavedProviderManifestInBackground(config, { homeDir: home, agent })).refreshed, true);
  assert.equal(config.tlsPinnedFingerprint256, pin);
});

test("planner, coder and role clients take the gateway's settings only on the gateway", async (t) => {
  const home = operatorHome(t);
  const config = await connected(home, "http://127.0.0.1:9");
  // Without role routes the planner and coder come from the older per-role settings.
  const agent = new AutonomousAgent({ ...config, roleRoutes: undefined, plannerModel: "thinker", plannerEndpoint: "http://127.0.0.1:10/v1", coderModel: "coder-7b" });
  t.after(() => agent.shutdown?.());
  const planner = agent.selectCognitiveClient(1, []).client;
  assert.equal(planner.getModel(), "thinker");
  assert.deepEqual(planner.getDurabilityHints(), {});
  assert.equal(planner.getOutputAllowance(), 8192);

  const elsewhere = createRoleClient({ ...config, roleRoutes: { search: { endpoint: "http://127.0.0.1:9/other/v1", model: "coder-7b" } } }, "search");
  assert.deepEqual(elsewhere?.getDurabilityHints(), {});
  assert.equal(elsewhere?.getOutputAllowance(), 8192);
});

test("a refreshed manifest reaches every client on the gateway, and its fast routes follow it", async (t) => {
  const home = operatorHome(t);
  const config = await connected(home, "http://127.0.0.1:9");
  config.roleRoutes = { ...config.roleRoutes, memory: { endpoint: "http://127.0.0.1:10/v1", model: "own-memory", revision: "own" } };
  const agent = new AutonomousAgent(config);
  t.after(() => agent.shutdown?.());
  const own = agent.getRoleClient("memory");

  agent.applyProviderManifest(manifestAt("http://127.0.0.1:9", {
    profiles: { default: { model: "coder-32b", context_window: 131072, max_output_tokens: 12000 }, fast: { model: "coder-3b", max_output_tokens: 1000 } },
    durability_hints: { first_token_timeout_ms: 90000 },
  }));
  assert.equal(agent.selectCognitiveClient(1, []).client.getOutputAllowance(), 12000);
  const search = agent.getRoleClient("search");
  assert.equal(search?.getModel(), "coder-3b");
  assert.equal(search?.getOutputAllowance(), 1000);
  assert.equal(search?.getDurabilityHints().firstTokenTimeoutMs, 90000);
  assert.equal(agent.getRoleClient("memory"), own, "a route the operator set is left alone");
  assert.equal(own?.getDurabilityHints().firstTokenTimeoutMs, undefined);

  agent.applyProviderManifest(manifestAt("http://127.0.0.1:9", { profiles: { default: { model: "coder-32b" } } }));
  assert.equal(agent.getRoleClient("search"), undefined);
  assert.deepEqual(agent.getEffectiveRoleRoutes().map((route) => route.role), ["memory"]);
});

test("a refresh is dropped when the session or the saved provider changed while it ran", async (t) => {
  const home = operatorHome(t);
  let whileServing = () => {};
  const origin = await serve(t, (_req, res) => {
    whileServing();
    json(res, 200, raw({ profiles: { default: { model: "coder-32b", context_window: 131072 } } }));
  });
  const settings = () => JSON.parse(fs.readFileSync(configFile(home, "config.json"), "utf8")).provider;
  const refresh = async (change: (config: HarnessConfig) => void) => {
    const config = await connected(home, origin);
    whileServing = () => change(config);
    let applied = 0;
    const result = await refreshSavedProviderManifestInBackground(config, { homeDir: home, agent: { applyProviderManifest: () => { applied += 1; } } });
    return { result, applied, config };
  };

  const other = { endpoint: "http://127.0.0.1:9/v1", model: "other" };
  const switched = await refresh((config) => { config.provider = undefined; config.endpoint = other.endpoint; });
  assert.equal(switched.result.refreshed, false);
  assert.equal(switched.applied, 0);
  assert.equal(settings().contextWindow, 65536);

  const reconnected = await refresh(() => { saveDiscoveredProviderSettings(other, home); });
  assert.equal(reconnected.result.refreshed, false);
  assert.deepEqual(settings(), other);

  // Another Nexus process changes the file; this one still holds what it read at its start.
  const elsewhere = await refresh(() => { fs.writeFileSync(configFile(home, "config.json"), JSON.stringify({ version: 1, provider: other })); });
  assert.equal(elsewhere.result.refreshed, false);
  assert.match(elsewhere.result.error ?? "", /was changed/);
  assert.deepEqual(settings(), other);
  assert.equal(getSavedOperatorProviderSettings()?.active, GATEWAY);

  // Away and back again: the manifest is about the server the session uses, whichever client asks it.
  const returned = await refresh((config) => {
    const { provider, endpoint } = config;
    Object.assign(config, { provider: undefined, endpoint: other.endpoint });
    Object.assign(config, { provider, endpoint });
  });
  assert.equal(returned.result.refreshed, true);
  assert.equal(returned.config.manifestCapabilities?.contextWindow, 131072);

  const undisturbed = await refresh(() => {});
  assert.equal(undisturbed.result.refreshed, true);
  assert.equal(undisturbed.applied, 1);
  assert.equal(settings().contextWindow, 131072);
  assert.equal(undisturbed.config.fastModel, undefined, "the fast profile is gone from the manifest");
});

test("the manifest fills in what the model catalog leaves out", async (t) => {
  const home = operatorHome(t);
  let entry: Record<string, unknown> = { id: "coder-7b", context_length: 16384 };
  const origin = await serve(t, (_req, res) => json(res, 200, { data: [entry] }));
  const config = await connected(home, origin);
  const client = new LocalLlmClient(config);
  client.setModel("coder-7b");
  const seen = async () => {
    const { advertised } = await client.discoverAdvertisement();
    return [advertised?.contextLength, advertised?.maxCompletionTokens, advertised?.tokenize];
  };
  assert.deepEqual(await seen(), [16384, 2000, true]);
  entry = { id: "coder-7b", max_completion_tokens: 1000 };
  assert.deepEqual(await seen(), [32768, 1000, true]);
  entry = { id: "coder-7b", context_length: null };
  assert.deepEqual(await seen(), [null, 2000, true], "a capacity the catalog calls unknown is not filled in");
});

test("a discovered gateway counts requests only when its manifest advertises it", async (t) => {
  const home = operatorHome(t);
  const asked: string[] = [];
  const origin = await serve(t, (req, res) => {
    asked.push(req.url ?? "");
    json(res, 200, { prompt_tokens: 42, source: "exact" });
  });
  const count = (config: HarnessConfig) => new LocalLlmClient(config).countRequestTokens([{ role: "user", content: "hello" }], [], "req-count");
  assert.equal((await count(await connected(home, origin))).promptTokens, 42);
  assert.deepEqual(asked, ["/v1/tokenize"]);
  await assert.rejects(count(await connected(home, origin, { tokenize_endpoint: false })), { kind: "unsupported" });
  assert.equal(asked.length, 1);
});

test("counting tokens takes no place in the spending limit", async (t) => {
  const home = operatorHome(t);
  const origin = await serve(t, (req, res) => json(res, 200, req.url === "/v1/tokenize"
    ? { prompt_tokens: 42, source: "exact" }
    : { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  UsageLedger.resetGlobal();
  t.after(() => UsageLedger.resetGlobal());
  UsageLedger.global().limits = { maxRequests: 1 };
  const client = new LocalLlmClient(await connected(home, origin));
  const messages = [{ role: "user" as const, content: "hello" }];
  for (const id of ["count-1", "count-2"]) assert.equal((await client.countRequestTokens(messages, [], id)).promptTokens, 42);
  assert.equal((await client.chatCompletion(messages, [])).content, "ok");
  await assert.rejects(client.chatCompletion(messages, []), { kind: "policy_denied" });
});

test("another request body in the same turn has its own idempotency key, and a repeated body keeps its key", async (t) => {
  const keys: Array<string | string[] | undefined> = [];
  const origin = await serve(t, (req, res) => {
    keys.push(req.headers["idempotency-key"]);
    json(res, 200, { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  });
  const client = new LocalLlmClient(base({ endpoint: `${origin}/v1`, durabilityHints: { supportsIdempotencyKey: true } }));
  await client.withTurnIdempotencyKey(async () => {
    for (const content of ["go", "go", "corrected", "corrected", "go"]) await client.chatCompletion([{ role: "user", content }], []);
  });
  assert.equal(keys.length, 5);
  assert.ok(keys[0] && keys[2]);
  assert.deepEqual(keys, [keys[0], keys[0], keys[2], keys[2], keys[0]]);
  assert.notEqual(keys[0], keys[2]);
});

test("a pinned server's status that a response cannot hold fails the request", { timeout: 10_000 }, async (t) => {
  const { key, cert, fingerprint256 } = certificate(t);
  const port = await listen(t, https.createServer({ key, cert }, (_req, res) => { res.writeHead(600); res.end("no such status"); }));
  await assert.rejects(pinnedHttpsFetch(`https://127.0.0.1:${port}/`, {}, fingerprint256), (err: Error) => err.message === "fetch failed" && err.cause instanceof RangeError);
});

test("a stream that already showed output is not sent again", async (t) => {
  let requests = 0;
  const origin = await serve(t, (_req, res) => {
    requests += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`);
    setTimeout(() => res.destroy(), 20);
  });
  const client = new LocalLlmClient(base({ endpoint: `${origin}/v1`, durabilityHints: { supportsIdempotencyKey: true } }));
  const shown: string[] = [];
  await assert.rejects(() => client.chatCompletionStream([{ role: "user", content: "go" }], [], (token) => shown.push(token)), { name: "InferenceError", kind: "stream_interrupted" });
  assert.deepEqual(shown, ["partial"]);
  assert.equal(requests, 1);
});

test("a pin holds for HTTPS:// in capitals and for a port 443 that is written out", async (t) => {
  const { key, cert, fingerprint256 } = certificate(t);
  const port = await listen(t, https.createServer({ key, cert }, (_req, res) => json(res, 200, { data: [{ id: "coder-32b" }] })));
  const client = new LocalLlmClient(base({ endpoint: `HTTPS://127.0.0.1:${port}/v1`, tlsPinnedFingerprint256: fingerprint256 }));
  assert.deepEqual(await client.listModels(), ["coder-32b"]);

  assert.equal(hostPortKey("homelab.local:443"), "homelab.local:443");
  assert.equal(hostPortKey("[fd00::1]:443"), "[fd00::1]:443");
  assert.equal(hostPortKey("homelab.local"), undefined);
  assert.equal(hostPortKey("[fd00::443]"), undefined);
  const home = operatorHome(t);
  saveKnownHostPin("https://homelab.local", fingerprint256, "Homelab", home);
  assert.equal(lookupKnownHostPin("https://homelab.local/v1", home)?.fingerprint256, fingerprint256);
});

test("a saved pin is never replaced by another fingerprint; its label can change", (t) => {
  const home = operatorHome(t);
  const url = "https://homelab.local:8443";
  saveKnownHostPin(url, "ab".repeat(32), "First", home);
  assert.throws(() => saveKnownHostPin(url, "cd".repeat(32), "Second", home), TlsPinMismatchError);
  saveKnownHostPin(url, "ab".repeat(32), "Renamed", home);
  const pin = lookupKnownHostPin(url, home);
  assert.equal(pin?.fingerprint256.replaceAll(":", "").toLowerCase(), "ab".repeat(32));
  assert.equal(pin?.displayName, "Renamed");
});

test("an abort closes a pinned connection whose handshake has not ended", async (t) => {
  let closed: () => void = () => {};
  const closing = new Promise<void>((resolve) => { closed = resolve; });
  let accepted: () => void = () => {};
  const accepting = new Promise<void>((resolve) => { accepted = resolve; });
  // It takes the connection and never answers the handshake.
  const errors: Error[] = [];
  const port = await listen(t, net.createServer((socket) => {
    socket.on("error", (error) => errors.push(error));
    socket.on("close", closed);
    socket.resume();
    accepted();
  }));
  const abort = new AbortController();
  const request = pinnedHttpsFetch(`https://127.0.0.1:${port}/v1/models`, { signal: abort.signal }, "ab".repeat(32));
  await accepting;
  abort.abort();
  await assert.rejects(request, { name: "AbortError" });
  await closing;
  assert.deepEqual(errors.filter((error) => (error as NodeJS.ErrnoException).code !== "ECONNRESET"), []);
});

test("a cancelled setup ends the manifest request and leaves the trusted certificates alone", async (t) => {
  const home = operatorHome(t);
  const { key, cert, fingerprint256 } = certificate(t);
  const requested = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const port = await listen(t, https.createServer({ key, cert }, (req, res) => {
    // It takes the request and never answers.
    res.on("close", closed.resolve);
    req.resume();
    requested.resolve();
  }));
  const url = `https://127.0.0.1:${port}`;

  const during = new AbortController();
  const asked = await completeEndpointManifestHandshake(url, {
    homeDir: home, env: {}, signal: during.signal, callbacks: { onPromptTrust: async () => { during.abort(); return true; } },
  });
  assert.equal(asked.status, "declined");
  assert.equal(lookupKnownHostPin(url, home), undefined, "a yes that comes after the cancel trusts nothing");

  saveKnownHostPin(url, fingerprint256, "Mine", home);
  const before = fs.readFileSync(knownHostsPath(home), "utf8");
  const abort = new AbortController();
  const pending = completeEndpointManifestHandshake(url, { homeDir: home, env: {}, timeoutMs: 60_000, signal: abort.signal });
  await requested.promise;
  abort.abort();
  assert.equal((await pending).status, "declined");
  await closed.promise;
  assert.equal(fs.readFileSync(knownHostsPath(home), "utf8"), before);
});

test("an endpoint whose certificate cannot be saved as trusted is not connected", async (t) => {
  const home = operatorHome(t);
  const { key, cert } = certificate(t);
  const port = await listen(t, https.createServer({ key, cert }, (_req, res) => json(res, 200, { data: [{ id: "coder-32b" }] })));
  const result = await connectLocalEndpoint(base(), `https://127.0.0.1:${port}/v1`, "coder-32b", "", async () => {
    fs.mkdirSync(path.dirname(knownHostsPath(home)), { recursive: true });
    fs.writeFileSync(knownHostsPath(home), "{ damaged");
    return true;
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /could not be saved as trusted.*not valid JSON/);
  assert.equal(fs.existsSync(configFile(home, "config.env")), false);
});

test("the header a manifest names for its key follows the rules for a declared provider", () => {
  const auth = (header: unknown) => manifestAt("https://192.168.7.20:8443", { auth: { required: true, style: "header", header } }).auth;
  assert.deepEqual([auth("X-Homelab-Key").style, auth("X-Homelab-Key").header], ["header", "X-Homelab-Key"]);
  for (const same of ["X-API-Key", undefined]) assert.deepEqual([auth(same).style, auth(same).header], ["x-api-key", undefined]);
  for (const refused of ["Host", "Authorization", "Content-Length", "bad header", 7]) assert.throws(() => auth(refused), /Manifest auth\.header/, String(refused));
});

/** A server on this computer without a manifest; `models` is what /v1/models lists. */
async function plainServer(t: TestContext, models: string[], native: Record<string, unknown> = {}): Promise<Required<Pick<DiscoveryWaterfallOptions, "disableMdns" | "localhostCandidates">>> {
  const origin = await serve(t, (req, res) => {
    if (req.url === "/v1/models") return json(res, 200, { data: models.map((id) => ({ id })) });
    if (req.url === "/props") return json(res, 200, native);
    return json(res, 404, {});
  });
  return { disableMdns: true, localhostCandidates: [{ id: "llamacpp", label: "llama.cpp", origin }] };
}

test("a server that lists no model is asked on its own endpoint", async (t) => {
  const home = operatorHome(t);
  const find = async (native: Record<string, unknown>) => {
    const found = await discoverProviderWaterfall({ homeDir: home, env: {}, ...(await plainServer(t, [], native)) });
    assert.equal(found.kind, "localhost");
    return found.kind === "localhost" ? found.local.model : undefined;
  };
  assert.equal(await find({ model_alias: "coder-14b" }), "coder-14b");
  assert.equal(await find({}), undefined);
});

test("a plain server on this computer is saved only after a yes, and not once the setup is cancelled", async (t) => {
  const home = operatorHome(t);
  const discovery = await plainServer(t, ["coder-14b"]);
  const connect = (onPromptUse?: () => Promise<boolean>, signal?: AbortSignal) =>
    runAutoDiscoveryHandshake({ homeDir: home, env: {}, ...discovery, persistPlainLocalhost: true, signal, callbacks: { onPromptUse } });
  assert.equal((await connect()).status, "declined");
  assert.equal((await connect(async () => false)).status, "declined");
  const abort = new AbortController();
  assert.equal((await connect(async () => { abort.abort(); return true; }, abort.signal)).status, "declined");
  assert.equal(fs.existsSync(configFile(home, "config.json")), false);
  assert.equal((await connect(async () => true)).status, "configured_localhost");
  assert.equal(JSON.parse(fs.readFileSync(configFile(home, "config.json"), "utf8")).provider.model, "coder-14b");
});

test("`nexus connect auto` names the setting that keeps it from looking for a server", async (t) => {
  operatorHome(t);
  process.env.LOCAL_LLM_ENDPOINT = "http://127.0.0.1:9/v1";
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => { errors.push(line); });
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  const program = new Command();
  registerProviderCommands(program, { text: async () => "", secret: async () => "" });
  await program.parseAsync(["node", "nexus", "connect", "auto"]);
  assert.equal(process.exitCode, 1);
  assert.match(errors.join("\n"), /LOCAL_LLM_ENDPOINT already selects the endpoint/);
});

/** A sidecar session whose discovery finds a gateway of its own on this computer. */
async function discoveringSidecar(t: TestContext, over: Partial<HarnessConfig> = {}) {
  const home = operatorHome(t);
  const origin = await serve(t, (req, res) => (req.url === WELL_KNOWN_MANIFEST_PATH ? json(res, 200, raw()) : json(res, 200, { data: [] })));
  const app = new ApplicationCore(base({ workspace: home, ...over }));
  const events: any[] = [];
  const server = new SidecarServer({
    app, mode: "review", historyFile: path.join(home, "history"), write: (line) => events.push(JSON.parse(line)),
    discovery: { disableMdns: true, localhostCandidates: [{ id: "llamacpp", label: "llama.cpp", origin }] },
  });
  t.after(async () => {
    await server.idle();
    app.shutdown();
  });
  const send = (message: Record<string, unknown>) => server.handleLine(JSON.stringify({ v: 1, ...message }));
  const seen = async (match: (event: any) => boolean) => {
    for (let i = 0; i < 400; i += 1) {
      const event = events.find(match);
      if (event) return event;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return assert.fail(`event not seen in ${events.map((event) => event.type).join(", ")}`);
  };
  const connect = (id: string) => send({ type: "provider.connect", id, provider: "auto", method: "auto-discover" });
  const asked = (id: string) => seen((event) => event.type === "approval.request" && event.turn_id === `provider-use-${id}`);
  const result = (id: string) => seen((event) => event.type === "provider.result" && event.id === id);
  return { home, origin, app, events, server, send, seen, connect, asked, result };
}

test("sidecar: one discovery runs at a time, can be cancelled, and gives the session the whole manifest", async (t) => {
  const { home, origin, app, events, send, seen, connect, asked, result } = await discoveringSidecar(t, { authorizedDisclosureOrigins: ["http://127.0.0.1:9"] });
  await connect("first");
  await asked("first");
  await connect("refused");
  assert.match((await result("refused")).message, /Another search for a server is not finished/);
  // The cancel below would miss the search if another request could take over its id.
  await send({ type: "provider.connect", id: "first", provider: "no-such-provider", method: "api-key", key: "synthetic-test-key" });
  assert.match((await seen((event) => event.type === "error" && event.id === "first")).message, /id first is not finished/);
  assert.equal(events.some((event) => event.type === "provider.result" && event.id === "first"), false);
  await send({ type: "provider.cancel", id: "first" });
  assert.equal((await result("first")).success, false);
  assert.equal(fs.existsSync(configFile(home, "config.json")), false);

  await connect("second");
  await send({ type: "approve", id: (await asked("second")).id, always: false });
  const done = await result("second");
  assert.equal(done.success, true, done.message);
  const config = app.getConfig();
  assert.deepEqual(config.authorizedDisclosureOrigins, ["http://127.0.0.1:9", origin]);
  assert.equal(config.manifestUrl, `${origin}${WELL_KNOWN_MANIFEST_PATH}`);
  const agent = app.getAgent();
  assert.equal(agent.selectCognitiveClient(1, []).client.getDurabilityHints().supportsIdempotencyKey, true);
  assert.equal(agent.selectCognitiveClient(1, []).client.getOutputAllowance(), 8000);
  assert.equal(agent.getRoleClient("search")?.getModel(), "coder-7b");
});

test("sidecar: a cancelled question is answered at once, also while it waits for another one", async (t) => {
  const { events, server, send, seen, connect, result } = await discoveringSidecar(t);
  const first: Promise<boolean> = (server as any).requestApproval("turn", new AbortController().signal, "run_command", {}, true);
  const open = await seen((event) => event.type === "approval.request" && event.turn_id === "turn");
  await connect("second");
  // The setup is at its question once the search is over.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await send({ type: "provider.cancel", id: "second" });
  assert.equal((await result("second")).success, false);
  assert.equal(await Promise.race([first, "open"]), "open", "the first question is still open");
  await send({ type: "approve", id: open.id, always: false });
  assert.equal(await first, true);
  assert.equal(events.filter((event) => event.type === "approval.request").length, 1, "the cancelled question was not opened");
});

test("sidecar: a running turn keeps its server, and the session moves to the accepted one when it ends", async (t) => {
  const { origin, app, events, server, send, seen, connect, asked, result } = await discoveringSidecar(t);
  const agent = app.getAgent();
  const before = agent.getConfig().endpoint;
  const turn = () => {
    let end!: () => void;
    // The turn itself is not under test: only that one is running.
    (server as any).runJob("turn", undefined, () => new Promise<void>((resolve) => { end = resolve; }));
    return end;
  };
  const accept = async (id: string) => {
    await connect(id);
    await send({ type: "approve", id: (await asked(id)).id, always: false });
    await seen((event) => event.type === "notice" && /moves to it when the current turn ends/.test(event.text) && !told.has(event) && Boolean(told.add(event)));
    assert.equal(agent.getConfig().endpoint, before);
  };
  const told = new Set<unknown>();

  let end = turn();
  await accept("cancelled");
  await send({ type: "provider.cancel", id: "cancelled" });
  assert.match((await result("cancelled")).message, /is saved, but the setup was cancelled/);
  end();
  await server.idle();
  assert.equal(agent.getConfig().endpoint, before);

  end = turn();
  await accept("kept");
  // While a move waits, another setup may not replace the settings that it was accepted with.
  await connect("refused");
  assert.match((await result("refused")).message, /Another search for a server is not finished/);
  assert.equal(events.some((event) => event.type === "provider.result" && event.id === "kept"), false);
  let queuedOn: string | undefined;
  t.mock.method(agent, "compactNow", async () => { queuedOn = agent.getConfig().endpoint; return { ok: true, message: "" }; });
  await send({ type: "slash", id: "queued", command: "compact", args: "" });
  end();
  assert.equal((await result("kept")).success, true);
  await server.idle();
  assert.equal(queuedOn, `${origin}/v1`, "work that waited behind the turn runs on the new server");
});

test("sidecar: a manifest that is refreshed at startup is shown in the session state", async (t) => {
  const home = operatorHome(t);
  let fast = "coder-7b";
  const origin = await serve(t, (req, res) => (req.url === WELL_KNOWN_MANIFEST_PATH
    ? json(res, 200, raw({ profiles: { default: { model: "coder-32b" }, fast: { model: fast } } }))
    : json(res, 200, { data: [] })));
  const config = await connected(home, origin);
  fast = "coder-3b";
  const app = new ApplicationCore(config);
  const events: any[] = [];
  const server = new SidecarServer({ app, mode: "review", historyFile: path.join(home, "history"), write: (line) => events.push(JSON.parse(line)) });
  t.after(() => app.shutdown());
  server.start();
  for (let i = 0; i < 400 && !events.some((event) => event.type === "session.state" && JSON.stringify(event).includes("coder-3b")); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(events.some((event) => event.type === "session.state" && JSON.stringify(event).includes("coder-3b")), events.map((event) => event.type).join());
});

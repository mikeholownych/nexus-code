/** What a server that Nexus finds on the network may decide by itself, and what the operator is asked first. */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setCredentialAuthority } from "../src/client.js";
import { buildConfig, loadEnvironment } from "../src/config.js";
import { ApplicationCore } from "../src/core/app.js";
import { credentialsPath, replaceCredential, resolveCredential, saveCredential } from "../src/credentials.js";
import { setKeychainEnvironmentForTests } from "../src/keychain.js";
import { fetchProviderManifestWithTofu, parseNexusProviderManifest, WELL_KNOWN_MANIFEST_PATH } from "../src/provider/discovery.js";
import { completeEndpointManifestHandshake, refreshSavedProviderManifestAtStart, refreshSavedProviderManifestInBackground, type ProviderUseRequest } from "../src/provider/handshake.js";
import { knownHostsPath, lookupKnownHostPin, readKnownHosts, saveKnownHostPin } from "../src/provider/known_hosts.js";

const run = promisify(execFile);
const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const moduleUrl = (file: string) => JSON.stringify(pathToFileURL(path.join(cliDir, "src", file)).href);

function operatorHome(t: TestContext): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-discovery-consent-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  setCredentialAuthority({ HOME: home }, home);
  setKeychainEnvironmentForTests({ home, env: { HOME: home, NEXUS_DISABLE_KEYCHAIN: "1" } });
  loadEnvironment();
  t.after(() => {
    setKeychainEnvironmentForTests(undefined);
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    setCredentialAuthority({ ...(previous ? { HOME: previous } : {}) }, previous || os.homedir());
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

const raw = (over: Record<string, unknown> = {}) => ({
  provider_id: "homelab-ai-gateway",
  display_name: "Homelab AI",
  base_url: "/v1",
  profiles: { default: { model: "coder-32b", context_window: 65536 } },
  ...over,
});
const manifestAt = (origin: string, over: Record<string, unknown> = {}) => parseNexusProviderManifest(raw(over), `${origin}${WELL_KNOWN_MANIFEST_PATH}`);
const configFile = (home: string, name: string) => path.join(home, ".config", "nexus", name);
const savedUrl = (home: string) => JSON.parse(fs.readFileSync(configFile(home, "providers.json"), "utf8")).providers["homelab-ai-gateway"].baseUrl;

async function serve(t: TestContext, handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("a server found by discovery is used only after a yes, and an unencrypted one is named as such", async (t) => {
  const home = operatorHome(t);
  const origin = "http://192.168.7.20:8080";
  const connect = (onPromptUse?: (request: ProviderUseRequest) => Promise<boolean>) =>
    completeEndpointManifestHandshake(origin, { homeDir: home, env: {}, discovered: true, prefetchedManifest: manifestAt(origin), callbacks: { onPromptUse } });

  assert.equal((await connect()).status, "declined");
  assert.equal((await connect(async () => false)).status, "declined");
  assert.equal(fs.existsSync(configFile(home, "providers.json")), false);
  assert.equal(fs.existsSync(configFile(home, "config.json")), false);

  const asked: string[] = [];
  const accepted = await connect(async (request) => {
    asked.push(request.prompt);
    return true;
  });
  assert.equal(accepted.status, "configured");
  assert.deepEqual(asked, ["Use Homelab AI at http://192.168.7.20:8080 (coder-32b)? Your prompts and code will be sent there WITHOUT encryption. [y/N]"]);
  assert.equal(savedUrl(home), `${origin}/v1`);
});

test("a saved provider and its key move to another address only after a yes", async (t) => {
  const home = operatorHome(t);
  const auth = { auth: { required: true } };
  const first = "https://192.168.7.20:8443";
  const second = "https://192.168.7.66:8443";
  const connect = (origin: string, onPromptUse?: (request: ProviderUseRequest) => Promise<boolean>) =>
    completeEndpointManifestHandshake(origin, {
      homeDir: home, env: {}, prefetchedManifest: manifestAt(origin, auth), callbacks: { onPromptUse, onPromptApiKey: async () => "first-server-key" },
    });
  assert.equal((await connect(first)).status, "configured", "an address the operator typed needs no second question");
  assert.equal((await connect(first)).status, "configured", "nor does the same server again");

  let prompt = "";
  const refused = await connect(second, async (request) => {
    prompt = request.prompt;
    return false;
  });
  assert.equal(refused.status, "declined");
  assert.match(prompt, /replaces the saved address https:\/\/192\.168\.7\.20:8443\..*saved homelab-ai-gateway API key will be sent there too/);
  assert.equal(savedUrl(home), `${first}/v1`);
  assert.equal((await connect(second, async () => true)).status, "configured");
  assert.equal(savedUrl(home), `${second}/v1`);
});

test("a key saved for an id that has no entry is not sent to a server that takes this id", async (t) => {
  const home = operatorHome(t);
  fs.mkdirSync(path.dirname(configFile(home, "config.env")), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configFile(home, "config.env"), "HOMELAB_AI_API_KEY=older-key\n", { mode: 0o600 });
  const origin = "https://192.168.7.20:8443";
  const result = await completeEndpointManifestHandshake(origin, { homeDir: home, env: {}, prefetchedManifest: manifestAt(origin, { auth: { required: true } }) });
  assert.equal(result.status, "declined");
});

test("a manifest cannot take the id of a known provider or ask for another provider's key", async (t) => {
  const home = operatorHome(t);
  const origin = "http://127.0.0.1:8080";
  for (const id of ["openai", "groq"]) {
    const result = await completeEndpointManifestHandshake(origin, {
      homeDir: home, env: {}, prefetchedManifest: manifestAt(origin, { provider_id: id }), callbacks: { onPromptUse: async () => true },
    });
    assert.equal(result.status, "error", id);
  }
  assert.equal(fs.existsSync(configFile(home, "providers.json")), false);
  for (const name of ["OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "HOMELAB_SECRET"]) {
    assert.throws(() => manifestAt(origin, { auth: { required: true, env_hint: name } }), /env_hint/, name);
  }
  assert.equal(manifestAt(origin, { auth: { required: true, env_hint: "HOMELAB_LAB2_API_KEY" } }).auth.envHint, "HOMELAB_LAB2_API_KEY");
});

test("an id that Nexus keeps for itself is refused before providers.json changes", async (t) => {
  const home = operatorHome(t);
  const connect = (id: string) => completeEndpointManifestHandshake("http://127.0.0.1:8080", { homeDir: home, env: {}, prefetchedManifest: manifestAt("http://127.0.0.1:8080", { provider_id: id }) });
  assert.equal((await connect("homelab-ai-gateway")).status, "configured");
  const before = fs.readFileSync(configFile(home, "providers.json"), "utf8");
  for (const id of ["session", "appliance"]) assert.equal((await connect(id)).status, "not_saved", id);
  assert.equal(fs.readFileSync(configFile(home, "providers.json"), "utf8"), before);
});

test("a setup that cannot be saved whole leaves the earlier one as it was", async (t) => {
  const home = operatorHome(t);
  const auth = { auth: { required: true } };
  const [first, second] = ["https://192.168.7.20:8443", "https://192.168.7.66:8443"];
  const file = (name: string) => configFile(home, name);
  const text = (name: string) => fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8") : undefined;
  const connect = (origin: string, over: Record<string, unknown>, whileAsked = () => {}) => completeEndpointManifestHandshake(origin, {
    homeDir: home, env: {}, prefetchedManifest: manifestAt(origin, over),
    callbacks: { onPromptUse: async () => true, onPromptApiKey: async () => { whileAsked(); return "second-server-key"; } },
  });
  assert.equal((await connect(first, {})).status, "configured");
  const [providers, settings] = [text("providers.json"), text("config.json")];

  // The definition is written, then the key cannot be.
  const store = credentialsPath();
  const noKey = await connect(second, auth, () => { fs.mkdirSync(path.dirname(store), { recursive: true }); fs.writeFileSync(store, "{ damaged"); });
  assert.equal(noKey.status, "not_saved");
  assert.deepEqual([text("providers.json"), text("config.json")], [providers, settings]);
  fs.rmSync(store);

  // The definition and the key are written, then the settings cannot be.
  const noSettings = await connect(second, auth, () => fs.writeFileSync(file("config.json"), "{ damaged"));
  assert.equal(noSettings.status, "not_saved");
  assert.doesNotMatch(noSettings.status === "not_saved" ? noSettings.message : "", /could not be restored/);
  assert.equal(text("providers.json"), providers);
  assert.equal(resolveCredential("homelab-ai-gateway"), undefined, "the new key is gone too");
  assert.doesNotMatch(text("config.env") ?? "", /second-server-key/);
});

test("a key is put back only while the one that replaced it is still there", (t) => {
  operatorHome(t);
  const key = (value: string, second: number) => ({ type: "api" as const, key: value, savedAt: new Date(second * 1000).toISOString() });
  // Without a keychain, a provider's key is in config.env and a local endpoint's key in the credential store.
  for (const [id, envVar] of [["openai", "OPENAI_API_KEY"], ["nexus-local-endpoint:test", undefined]] as const) {
    const held = () => {
      const credential = resolveCredential(id, envVar)?.credential;
      return credential?.type === "api" ? credential.key : undefined;
    };
    replaceCredential(id, key("first", 1))();
    assert.equal(held(), undefined, id);
    saveCredential(id, key("first", 1));
    replaceCredential(id, key("second", 2))();
    assert.equal(held(), "first", id);
    const undo = replaceCredential(id, key("second", 2));
    saveCredential(id, key("from another process", 3));
    undo();
    assert.equal(held(), "from another process", id);
  }
});

test("putting a key back says when config.env cannot be read", (t) => {
  const home = operatorHome(t);
  const key = (value: string, second: number) => ({ type: "api" as const, key: value, savedAt: new Date(second * 1000).toISOString() });
  const file = path.join(home, ".config/nexus/config.env");
  saveCredential("openai", key("first", 1));
  const undo = replaceCredential("openai", key("second", 2));
  fs.chmodSync(file, 0o644);
  assert.throws(undo, /cannot be read, so it was left as it is: .*permissions/);
  fs.chmodSync(file, 0o600);
  assert.match(fs.readFileSync(file, "utf8"), /second/);
  undo();
  assert.match(fs.readFileSync(file, "utf8"), /first/);

  const gone = replaceCredential("openai", key("second", 2));
  fs.rmSync(file);
  gone();
  assert.equal(fs.existsSync(file), false, "a file that is gone holds no key to put back");
});

test("a key is not replaced while the earlier one cannot be read", (t) => {
  const home = operatorHome(t);
  const key = (value: string, second: number) => ({ type: "api" as const, key: value, savedAt: new Date(second * 1000).toISOString() });
  const file = path.join(home, ".config/nexus/config.env");
  saveCredential("openai", key("first", 1));
  fs.chmodSync(file, 0o644);
  assert.throws(() => replaceCredential("openai", key("second", 2)), /earlier key cannot be read, so it was not replaced: .*permissions/);
  assert.match(fs.readFileSync(file, "utf8"), /first/);
  fs.rmSync(file);

  let secret: string | undefined;
  let failures = 0;
  setKeychainEnvironmentForTests({ platform: "linux", env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, home, hasExecutable: () => true, runner: ({ args, stdin }) => {
    if (args[0] === "store") secret = stdin;
    if (args[0] === "clear") secret = undefined;
    if (args[0] !== "lookup") return { status: 0, stdout: "", stderr: "" };
    if (failures > 0) { failures--; return { status: 1, stdout: "", stderr: "The collection is locked." }; }
    return { status: secret === undefined ? 1 : 0, stdout: secret ?? "", stderr: "" };
  } });
  saveCredential("openai", key("first", 1));
  assert.equal(secret, "first");
  failures = 1; // the keychain answers again right after
  assert.throws(() => replaceCredential("openai", key("second", 2)), /earlier key cannot be read from the keychain, so it was not replaced/);
  assert.equal(secret, "first");
  replaceCredential("openai", key("second", 2))();
  assert.equal(secret, "first");
  secret = undefined; // removed with another program: there is nothing to put back
  const undo = replaceCredential("openai", key("second", 2));
  assert.equal(secret, "second");
  undo();
  assert.equal(secret, undefined);
});

test("a refresh at startup that fails is told, with the reason", async (t) => {
  const home = operatorHome(t);
  let served: Record<string, unknown> | undefined = raw();
  const origin = await serve(t, (_req, res) => {
    res.writeHead(served ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(served ?? {}));
  });
  await completeEndpointManifestHandshake(origin, { homeDir: home, env: {} });
  loadEnvironment();
  const config = buildConfig({ workspace: home, sandbox: "none" });
  const told: string[] = [];
  let applied = 0;
  const agent = { getConfig: () => config, applyProviderManifest: () => { applied += 1; } };
  const refresh = () => refreshSavedProviderManifestAtStart(agent, { homeDir: home }, (text) => told.push(text));
  assert.equal(await refresh(), true);
  assert.deepEqual([told, applied], [[], 1]);
  served = raw({ provider_id: "another-gateway" });
  assert.equal(await refresh(), false);
  served = undefined;
  assert.equal(await refresh(), false);
  assert.deepEqual([told.length, applied], [2, 1]);
  assert.match(told[0], /saved ones stay in use: Homelab AI now gives another id or address\. Run `nexus connect`/);
  assert.match(told[1], /saved ones stay in use: it does not describe itself any more/);
});

test("a refresh at startup is not applied to a server that the session moved to in the meantime", async (t) => {
  const home = operatorHome(t);
  let whileRead = () => {};
  const origin = await serve(t, (_req, res) => {
    whileRead();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(raw({ profiles: { default: { model: "coder-32b", context_window: 1024 }, fast: { model: "coder-7b" } } })));
  });
  assert.equal((await completeEndpointManifestHandshake(origin, { homeDir: home, env: {}, prefetchedManifest: manifestAt(origin) })).status, "configured");
  loadEnvironment();
  const app = new ApplicationCore(buildConfig({ workspace: home, sandbox: "none" }));
  t.after(() => app.shutdown());
  const agent = app.getAgent();
  whileRead = () => agent.setInferenceTarget({ endpoint: "http://127.0.0.1:9/v1", model: "other-model" });
  const told: string[] = [];
  assert.equal(await refreshSavedProviderManifestAtStart(agent, { homeDir: home }, (text) => told.push(text)), false);
  assert.match(told.join(), /provider was changed while its manifest was read/);
  assert.deepEqual([agent.getConfig().endpoint, agent.getConfig().fastModel, agent.getConfig().contextWindow], ["http://127.0.0.1:9/v1", undefined, undefined]);
});

test("the refresh at startup takes limits over, but no other id, address or key name", async (t) => {
  const home = operatorHome(t);
  let served = raw();
  const origin = await serve(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(served));
  });
  assert.equal((await completeEndpointManifestHandshake(origin, { homeDir: home, env: {} })).status, "configured");
  loadEnvironment();
  const config = buildConfig({ workspace: home, sandbox: "none" });
  const providers = fs.readFileSync(configFile(home, "providers.json"), "utf8");
  const settings = () => JSON.parse(fs.readFileSync(configFile(home, "config.json"), "utf8")).provider;

  served = raw({ profiles: { default: { model: "coder-32b", context_window: 131072 } }, auth: { required: true, env_hint: "HOMELAB_OTHER_API_KEY" } });
  assert.equal((await refreshSavedProviderManifestInBackground(config, { homeDir: home })).refreshed, true);
  assert.equal(settings().contextWindow, 131072);
  assert.equal(fs.readFileSync(configFile(home, "providers.json"), "utf8"), providers);

  for (const changed of [raw({ provider_id: "someone-else" }), raw({ base_url: "/other" })]) {
    served = changed;
    const before = settings();
    const result = await refreshSavedProviderManifestInBackground(config, { homeDir: home });
    assert.equal(result.refreshed, false);
    assert.match(result.error ?? "", /nexus connect/);
    assert.deepEqual(settings(), before);
  }

  // A session with another provider leaves the gateway's settings alone and does not get its limits.
  assert.equal((await refreshSavedProviderManifestInBackground({ ...config, provider: "openai", manifestUrl: undefined }, { homeDir: home })).refreshed, false);
});

test("an oversized manifest is not read to its end", async (t) => {
  let sent = 0;
  const origin = await serve(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const chunk = Buffer.alloc(64 * 1024, 32);
    const more = () => {
      while (!res.destroyed && sent < 512) {
        sent += 1;
        if (!res.write(chunk)) return void res.once("drain", more);
      }
      res.end();
    };
    more();
  });
  const outcome = await fetchProviderManifestWithTofu(origin, { homeDir: os.tmpdir() });
  assert.equal(outcome.status, "error");
  assert.match(outcome.status === "error" ? outcome.message : "", /256 KiB/);
  assert.ok(sent < 512, `the server sent ${sent} chunks`);
});

test("a pin store that cannot be read is reported, not taken for an empty one", async (t) => {
  const home = operatorHome(t);
  fs.mkdirSync(path.dirname(knownHostsPath(home)), { recursive: true });
  fs.writeFileSync(knownHostsPath(home), "{ damaged");
  assert.throws(() => lookupKnownHostPin("https://192.168.7.20:8443", home), /not valid JSON/);
  const outcome = await fetchProviderManifestWithTofu("https://192.168.7.20:8443", { homeDir: home });
  assert.match(outcome.status === "error" ? outcome.message : "", /not valid JSON/);
  assert.throws(() => saveKnownHostPin("https://192.168.7.20:8443", "ab".repeat(32), undefined, home), /not valid JSON/);
  assert.equal(fs.readFileSync(knownHostsPath(home), "utf8"), "{ damaged");
});

test("a saved pin that cannot be read refuses its own host only, and stays when another is saved", async (t) => {
  const home = operatorHome(t);
  const store = knownHostsPath(home);
  fs.mkdirSync(path.dirname(store), { recursive: true });
  for (const entry of [{ fingerprint256: "not-a-fingerprint" }, null]) {
    fs.writeFileSync(store, JSON.stringify({ version: 1, hosts: { "192.168.7.20:8443": entry } }));
    let requests = 0;
    const fetchImpl = async () => { requests += 1; return new Response("{}"); };
    const outcome = await fetchProviderManifestWithTofu("https://192.168.7.20:8443", { homeDir: home, fetchImpl });
    assert.match(outcome.status === "error" ? outcome.message : "", /192\.168\.7\.20:8443 in known_hosts\.json cannot be read/);
    assert.equal(requests, 0, "no request falls back to the ordinary certificate check");
    assert.throws(() => saveKnownHostPin("https://192.168.7.20:8443", "ab".repeat(32), undefined, home), /cannot be read/);

    assert.equal(lookupKnownHostPin("https://192.168.7.21:8443", home), undefined);
    saveKnownHostPin("https://192.168.7.21:8443", "ab".repeat(32), undefined, home);
    assert.ok(lookupKnownHostPin("https://192.168.7.21:8443", home));
    assert.throws(() => lookupKnownHostPin("https://192.168.7.20:8443", home), /cannot be read/);
  }
});

test("an unreadable pin still refuses its host after another is saved, when a second spelling of the host can be read", (t) => {
  const home = operatorHome(t);
  const store = knownHostsPath(home);
  fs.mkdirSync(path.dirname(store), { recursive: true });
  const [damaged, readable] = [{ fingerprint256: "not-a-fingerprint" }, { fingerprint256: "ab".repeat(32) }];
  for (const [lower, upper] of [[damaged, readable], [readable, damaged]]) {
    const hosts = { "gateway.local:8443": lower, "GATEWAY.local:8443": upper };
    fs.writeFileSync(store, JSON.stringify({ version: 1, hosts }));
    saveKnownHostPin("https://192.168.7.21:8443", "cd".repeat(32), undefined, home);
    assert.throws(() => lookupKnownHostPin("https://gateway.local:8443", home), /cannot be read/);
    const { "192.168.7.21:8443": added, ...rest } = JSON.parse(fs.readFileSync(store, "utf8")).hosts;
    assert.ok(added);
    assert.deepEqual(rest, hosts);
  }
});

test("pins saved by several processes at the same time are all kept", async (t) => {
  const home = operatorHome(t);
  const script = `import { saveKnownHostPin } from ${moduleUrl("provider/known_hosts.ts")};
    for (let i = 0; i < 8; i += 1) saveKnownHostPin("https://10.0.0." + process.argv[1] + ":" + (9000 + i), "ab".repeat(32), "Gateway", ${JSON.stringify(home)});`;
  await Promise.all(["1", "2", "3", "4"].map((n) => run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, n], { cwd: cliDir })));
  assert.equal(Object.keys(readKnownHosts(home).hosts).length, 32);
});

test("discovery that finds nothing still returns when nothing else keeps the process alive", async (t) => {
  const home = operatorHome(t);
  const script = `import { discoverProviderWaterfall } from ${moduleUrl("provider/discovery.ts")};
    const found = await discoverProviderWaterfall({ homeDir: ${JSON.stringify(home)}, env: {}, localhostCandidates: [], mdns: { mdnsHost: "127.0.0.1", mdnsPort: 9 } });
    console.log(found.kind);`;
  const { stdout } = await run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: cliDir });
  assert.equal(stdout.trim(), "cloud_fallback");
});

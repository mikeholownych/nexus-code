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
import { setKeychainEnvironmentForTests } from "../src/keychain.js";
import { fetchProviderManifestWithTofu, parseNexusProviderManifest, WELL_KNOWN_MANIFEST_PATH } from "../src/provider/discovery.js";
import { completeEndpointManifestHandshake, refreshSavedProviderManifestInBackground, type ProviderUseRequest } from "../src/provider/handshake.js";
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

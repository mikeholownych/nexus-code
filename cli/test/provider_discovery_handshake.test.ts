import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import * as dgram from "node:dgram";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { Command } from "commander";
import { LocalLlmClient, setCredentialAuthority } from "../src/client.js";
import { buildConfig, loadEnvironment } from "../src/config.js";
import { manifestToAdvertisement, resolveLimits } from "../src/core/provider_capabilities.js";
import { resolveCredential } from "../src/credentials.js";
import { runFirstRunOnboarding, type OnboardingInputStream, type OnboardingOutputStream } from "../src/first_run_onboarding.js";
import { setKeychainEnvironmentForTests } from "../src/keychain.js";
import { registerProviderCommands } from "../src/provider_cli.js";
import {
  browseMdnsNexusLlm,
  discoverProviderWaterfall,
  fetchProviderManifestWithTofu,
  NEXUS_MDNS_SERVICE,
  parseNexusProviderManifest,
  WELL_KNOWN_MANIFEST_PATH,
} from "../src/provider/discovery.js";
import {
  completeEndpointManifestHandshake,
  refreshSavedProviderManifestInBackground,
  runAutoDiscoveryHandshake,
} from "../src/provider/handshake.js";
import {
  isTofuEligibleHost,
  knownHostsPath,
  lookupKnownHostPin,
  pinnedHttpsFetch,
  saveKnownHostPin,
  TlsPinMismatchError,
} from "../src/provider/known_hosts.js";

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeTempHome(prefix = "nexus-discovery-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function generateSelfSignedCert(cn = "homelab.local"): {
  key: Buffer;
  cert: Buffer;
  fingerprint256: string;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tls-cert-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      `/CN=${cn}`,
    ],
    { stdio: "ignore" },
  );
  const key = fs.readFileSync(keyPath);
  const cert = fs.readFileSync(certPath);
  const x509 = new X509Certificate(cert);
  return {
    key,
    cert,
    fingerprint256: x509.fingerprint256.toUpperCase(),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function encodeDnsLabels(name: string): Buffer {
  const labels = name.replace(/\.$/, "").split(".").filter(Boolean);
  const bufs: Buffer[] = [];
  for (const label of labels) {
    const b = Buffer.from(label, "utf8");
    bufs.push(Buffer.from([b.length]), b);
  }
  bufs.push(Buffer.from([0]));
  return Buffer.concat(bufs);
}

function buildMockMdnsResponsePacket(opts: {
  instanceName: string;
  targetHost: string;
  port: number;
  ipv4?: string;
  txt: Record<string, string>;
}): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x1234, 0);
  header.writeUInt16BE(0x8400, 2); // QR=1, AA=1
  header.writeUInt16BE(0, 4);      // QDCOUNT=0
  header.writeUInt16BE(opts.ipv4 ? 4 : 3, 6); // ANCOUNT=3 or 4 (PTR + SRV + TXT [+ A])
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);

  const makeRr = (owner: string, rtype: number, rdata: Buffer): Buffer => {
    const nameBuf = encodeDnsLabels(owner);
    const meta = Buffer.alloc(10);
    meta.writeUInt16BE(rtype, 0);
    meta.writeUInt16BE(1, 2); // IN
    meta.writeUInt32BE(120, 4); // TTL
    meta.writeUInt16BE(rdata.length, 8);
    return Buffer.concat([nameBuf, meta, rdata]);
  };

  const fullInstance = `${opts.instanceName}.${NEXUS_MDNS_SERVICE}`;
  const ptrRr = makeRr(NEXUS_MDNS_SERVICE, 12, encodeDnsLabels(fullInstance));

  const srvHead = Buffer.alloc(6);
  srvHead.writeUInt16BE(0, 0);
  srvHead.writeUInt16BE(0, 2);
  srvHead.writeUInt16BE(opts.port, 4);
  const srvRr = makeRr(fullInstance, 33, Buffer.concat([srvHead, encodeDnsLabels(opts.targetHost)]));

  const txtParts: Buffer[] = [];
  for (const [k, v] of Object.entries(opts.txt)) {
    const entry = Buffer.from(`${k}=${v}`, "utf8");
    txtParts.push(Buffer.from([entry.length]), entry);
  }
  const txtRr = makeRr(fullInstance, 16, Buffer.concat(txtParts));

  const records = [ptrRr, srvRr, txtRr];
  if (opts.ipv4) {
    const octets = opts.ipv4.split(".").map((n) => Number(n));
    records.push(makeRr(opts.targetHost, 1, Buffer.from(octets)));
  }

  return Buffer.concat([header, ...records]);
}

test("manifest parsing and capability mapping set context_window, max_output_tokens, fast profile, and durability_hints", () => {
  const manifest = parseNexusProviderManifest(
    {
      provider_id: "homelab-ai-gateway",
      display_name: "Homelab AI Gateway",
      base_url: "/v1",
      tokenize_endpoint: true,
      auth: {
        required: true,
        env_hint: "HOMELAB_AI_API_KEY",
      },
      profiles: {
        default: {
          model: "qwen2.5-coder-32b",
          context_window: 131072,
          max_output_tokens: 16384,
        },
        fast: {
          model: "qwen2.5-coder-7b",
          context_window: 32768,
          max_output_tokens: 4096,
        },
      },
      durability_hints: {
        first_token_timeout_ms: 45000,
        stream_idle_timeout_ms: 30000,
        supports_idempotency_key: false,
      },
    },
    "https://homelab.local:8443/.well-known/nexus-provider.json",
  );

  assert.equal(manifest.providerId, "homelab-ai-gateway");
  assert.equal(manifest.baseUrl, "https://homelab.local:8443/v1");
  assert.equal(manifest.profiles.default.model, "qwen2.5-coder-32b");
  assert.equal(manifest.profiles.default.contextWindow, 131072);
  assert.equal(manifest.profiles.default.maxOutputTokens, 16384);
  assert.equal(manifest.profiles.fast?.model, "qwen2.5-coder-7b");
  assert.equal(manifest.durabilityHints.firstTokenTimeoutMs, 45000);
  assert.equal(manifest.durabilityHints.streamIdleTimeoutMs, 30000);
  assert.equal(manifest.durabilityHints.supportsIdempotencyKey, false);

  const defaultAd = manifestToAdvertisement(manifest, "qwen2.5-coder-32b");
  const defaultLimits = resolveLimits(defaultAd);
  assert.equal(defaultLimits.contextLimit, 131072);
  assert.equal(defaultLimits.contextSource, "advertised");
  assert.equal(defaultLimits.outputAllowance, 16384);
  assert.equal(defaultLimits.outputSource, "advertised");

  const fastAd = manifestToAdvertisement(manifest, "qwen2.5-coder-7b");
  const fastLimits = resolveLimits(fastAd);
  assert.equal(fastLimits.contextLimit, 32768);
  assert.equal(fastLimits.outputAllowance, 4096);

  // Off-origin base_url in manifest must be rejected to prevent cross-origin SSRF.
  assert.throws(
    () =>
      parseNexusProviderManifest(
        {
          base_url: "https://evil.example.com/v1",
          profiles: { default: { model: "m" } },
        },
        "https://homelab.local:8443/.well-known/nexus-provider.json",
      ),
    /must stay on the discovered endpoint origin/,
  );
});

test("LocalLlmClient applies durability timeouts and reuses UUIDv4 Idempotency-Key across transient retries only when enabled", async () => {
  const seenRequests: Array<{ requestId?: string; idempotencyKey?: string }> = [];
  let attempt = 0;

  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/v1/chat/completions") {
        attempt += 1;
        seenRequests.push({
          requestId: req.headers["x-request-id"] as string | undefined,
          idempotencyKey: req.headers["idempotency-key"] as string | undefined,
        });
        if (attempt === 1) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "worker warming up", code: "pre_generation" } }));
          return;
        }
        if (attempt === 3) {
          // Streaming interruption mid-response on turn 2 attempt 1
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ id: "cmpl-partial", choices: [{ delta: { content: "partial" } }] })}\n\n`);
          res.destroy();
          return;
        }
        if (attempt === 4) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl-ok",
              choices: [{ delta: { content: "streamed-ok" }, finish_reason: "stop" }],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-1",
            choices: [{ message: { role: "assistant", content: "recovered-ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const endpoint = `http://127.0.0.1:${port}/v1`;

    // 1. supportsIdempotencyKey: true -> retries transient 503 and mid-stream interruption reusing the exact turn UUIDv4
    const idempotentClient = new LocalLlmClient({
      endpoint,
      model: "qwen2.5-coder-32b",
      apiKey: "local",
      maxSteps: 5,
      temperature: 0.2,
      workspace: os.tmpdir(),
      shell: "bash",
      durabilityHints: {
        firstTokenTimeoutMs: 42_000,
        streamIdleTimeoutMs: 18_000,
        supportsIdempotencyKey: true,
      },
    });

    assert.deepEqual(idempotentClient.getEffectiveTimeouts(), {
      firstTokenTimeoutMs: 42_000,
      streamIdleTimeoutMs: 18_000,
    });

    const turn1 = await idempotentClient.chatCompletion([{ role: "user", content: "ping" }], []);
    assert.equal(turn1.content, "recovered-ok");
    assert.equal(seenRequests.length, 2);
    assert.ok(seenRequests[0].idempotencyKey && UUID_V4_REGEX.test(seenRequests[0].idempotencyKey));
    assert.equal(seenRequests[0].idempotencyKey, seenRequests[1].idempotencyKey, "retry must reuse exact Idempotency-Key");

    const turn2 = await idempotentClient.chatCompletionStream([{ role: "user", content: "stream" }], []);
    assert.equal(turn2.content, "streamed-ok");
    assert.equal(seenRequests.length, 4);
    assert.ok(seenRequests[2].idempotencyKey && UUID_V4_REGEX.test(seenRequests[2].idempotencyKey));
    assert.equal(seenRequests[2].idempotencyKey, seenRequests[3].idempotencyKey, "stream retry must reuse exact Idempotency-Key");
    assert.notEqual(seenRequests[0].idempotencyKey, seenRequests[2].idempotencyKey, "next turn must generate a fresh UUIDv4");

    // 2. supportsIdempotencyKey: false -> never sends Idempotency-Key and does not auto-retry POSTs
    seenRequests.length = 0;
    attempt = 0;
    const nonIdempotentClient = new LocalLlmClient({
      endpoint,
      model: "qwen2.5-coder-32b",
      apiKey: "local",
      maxSteps: 5,
      temperature: 0.2,
      workspace: os.tmpdir(),
      shell: "bash",
      durabilityHints: {
        supportsIdempotencyKey: false,
      },
    });

    await assert.rejects(
      () => nonIdempotentClient.chatCompletion([{ role: "user", content: "ping" }], []),
      /HTTP 503/,
    );
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0].idempotencyKey, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("TOFU TLS leaf SHA-256 fingerprint pinning prompts when unpinned, persists 0600 known_hosts.json, and rejects mismatches before sending HTTP data", async () => {
  const homeDir = makeTempHome("nexus-tofu-pin-");
  const certA = generateSelfSignedCert("homelab.local");
  const certB = generateSelfSignedCert("homelab.local");
  let activeHttpRequests = 0;

  const manifestPayload = {
    provider_id: "homelab-ai-gateway",
    display_name: "Homelab AI",
    base_url: "/v1",
    auth: { required: false },
    profiles: {
      default: { model: "qwen2.5-coder-32b", context_window: 65536, max_output_tokens: 8192 },
    },
    durability_hints: {
      first_token_timeout_ms: 30000,
      stream_idle_timeout_ms: 45000,
      supports_idempotency_key: true,
    },
  };

  const serverA = https.createServer({ key: certA.key, cert: certA.cert }, (req, res) => {
    activeHttpRequests += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === WELL_KNOWN_MANIFEST_PATH) {
        res.end(JSON.stringify(manifestPayload));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        res.end(
          JSON.stringify({
            id: "tls-ok",
            choices: [{ message: { role: "assistant", content: "pinned-tls-verified" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ data: [{ id: "qwen2.5-coder-32b" }] }));
    });
  });

  await new Promise<void>((resolve) => serverA.listen(0, "127.0.0.1", resolve));
  const { port } = serverA.address() as AddressInfo;
  const httpsOrigin = `https://127.0.0.1:${port}`;

  try {
    // Public internet domains must NEVER be eligible for TOFU pinning.
    assert.equal(isTofuEligibleHost("https://models.example.com/v1"), false);
    assert.equal(isTofuEligibleHost("https://203.0.113.8:8443"), false);
    assert.equal(isTofuEligibleHost("https://homelab.local:8443"), true);
    assert.equal(isTofuEligibleHost("https://192.168.1.50:8443"), true);
    assert.equal(isTofuEligibleHost(httpsOrigin), true);

    // 1. Without confirmation callback, returns untrusted_tls with formatted SHA256 prompt and writes no pin.
    const unprompted = await fetchProviderManifestWithTofu(httpsOrigin, {
      homeDir,
      displayName: "Homelab AI",
    });
    assert.equal(unprompted.status, "untrusted_tls");
    assert.equal(
      unprompted.prompt,
      `Trust Homelab AI at 127.0.0.1:${port} [SHA256:${certA.fingerprint256}]? [y/N]`,
    );
    assert.equal(fs.existsSync(knownHostsPath(homeDir)), false);

    // 2. Operator approves TOFU prompt -> persists 0600 known_hosts.json and fetches manifest over pinned TLS.
    let promptSeen = "";
    const approved = await fetchProviderManifestWithTofu(httpsOrigin, {
      homeDir,
      displayName: "Homelab AI",
      onPromptTrust: async (ctx) => {
        promptSeen = ctx.prompt;
        return true;
      },
    });
    assert.equal(approved.status, "ok");
    assert.equal(approved.newlyPinned, true);
    assert.equal(approved.pinnedFingerprint256, certA.fingerprint256);
    assert.equal(
      promptSeen,
      `Trust Homelab AI at 127.0.0.1:${port} [SHA256:${certA.fingerprint256}]? [y/N]`,
    );

    const pinFile = knownHostsPath(homeDir);
    assert.equal(fs.statSync(pinFile).mode & 0o777, 0o600);
    const savedPin = lookupKnownHostPin(httpsOrigin, homeDir);
    assert.equal(savedPin?.fingerprint256, certA.fingerprint256);
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);

    // 3. LocalLlmClient succeeds over HTTPS using the pinned fingerprint.
    const prevHome = process.env.HOME;
    setCredentialAuthority({ HOME: homeDir }, homeDir);
    try {
      const client = new LocalLlmClient({
        endpoint: `${httpsOrigin}/v1`,
        model: "qwen2.5-coder-32b",
        apiKey: "local",
        maxSteps: 5,
        temperature: 0.2,
        workspace: homeDir,
        shell: "bash",
      });
      const reply = await client.chatCompletion([{ role: "user", content: "hello" }], []);
      assert.equal(reply.content, "pinned-tls-verified");
    } finally {
      setCredentialAuthority({ ...(prevHome ? { HOME: prevHome } : {}) }, prevHome || os.homedir());
    }

    // 4. Replace server on the exact same <host>:<port> with a DIFFERENT certificate -> hard rejection, zero HTTP requests delivered!
    await new Promise<void>((resolve) => serverA.close(() => resolve()));
    let rogueRequestsReceived = 0;
    const rogueServer = https.createServer({ key: certB.key, cert: certB.cert }, (_req, res) => {
      rogueRequestsReceived += 1;
      res.writeHead(200);
      res.end("{}");
    });
    await new Promise<void>((resolve) => rogueServer.listen(port, "127.0.0.1", resolve));
    try {
      const mismatchOutcome = await fetchProviderManifestWithTofu(httpsOrigin, {
        homeDir,
        onPromptTrust: async () => {
          throw new Error("must never re-prompt when an existing pin mismatches");
        },
      });
      assert.equal(mismatchOutcome.status, "pin_mismatch");
      assert.ok(mismatchOutcome.error instanceof TlsPinMismatchError);
      assert.equal(mismatchOutcome.error.code, "ERR_TLS_CERT_PIN_MISMATCH");
      assert.equal(rogueRequestsReceived, 0, "zero HTTP payload bytes may reach a certificate-mismatched server");

      await assert.rejects(
        () =>
          pinnedHttpsFetch(
            `${httpsOrigin}/v1/models`,
            { headers: { Authorization: "Bearer super-secret-token" } },
            certA.fingerprint256,
          ),
        (err: any) => err?.cause instanceof TlsPinMismatchError,
      );
      assert.equal(rogueRequestsReceived, 0);
    } finally {
      await new Promise<void>((resolve) => rogueServer.close(() => resolve()));
    }
  } finally {
    serverA.close();
    certA.cleanup();
    certB.cleanup();
    fs.rmSync(homeDir, { recursive: true, force: true });
    assert.ok(activeHttpRequests >= 2);
  }
});

test("discovery waterfall completes <= 500ms when mDNS errors or times out and no local servers exist, and skips immediately on overrides", async () => {
  const homeDir = makeTempHome("nexus-waterfall-bounds-");
  const blackholeUdp = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => blackholeUdp.bind(0, "127.0.0.1", resolve));
  const blackholeMdnsPort = (blackholeUdp.address() as AddressInfo).port;

  // Ephemeral closed TCP port for guaranteed non-listening localhost candidate
  const closedTcp = http.createServer();
  await new Promise<void>((resolve) => closedTcp.listen(0, "127.0.0.1", resolve));
  const closedPort = (closedTcp.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closedTcp.close(() => resolve()));

  // Hanging TCP server that accepts connections and never answers (tests worst-case timeout bound!)
  const hangingSockets = new Set<any>();
  const hangingServer = http.createServer(() => {
    // Intentionally never respond
  });
  hangingServer.on("connection", (sock) => {
    hangingSockets.add(sock);
    sock.on("close", () => hangingSockets.delete(sock));
  });
  await new Promise<void>((resolve) => hangingServer.listen(0, "127.0.0.1", resolve));
  const hangingPort = (hangingServer.address() as AddressInfo).port;

  try {
    // 1. Explicit override (NEXUS_BASE_URL / OPENAI_BASE_URL) skips probing in < 25ms
    const overrideRes = await discoverProviderWaterfall({
      homeDir,
      env: { HOME: homeDir, OPENAI_BASE_URL: "http://127.0.0.1:9999/v1" },
    });
    assert.equal(overrideRes.kind, "explicit_override");
    assert.equal(overrideRes.source, "env:OPENAI_BASE_URL");
    assert.ok(overrideRes.elapsedMs < 50);

    // 2. Worst-case timeout: silent mDNS + hanging localhost server must stay strictly <= 500ms
    const t0 = performance.now();
    const timeoutRes = await discoverProviderWaterfall({
      homeDir,
      env: { HOME: homeDir },
      mdns: { mdnsHost: "127.0.0.1", mdnsPort: blackholeMdnsPort },
      localhostCandidates: [
        { id: "llamacpp", label: "llama.cpp", origin: `http://127.0.0.1:${hangingPort}` },
        { id: "ollama", label: "Ollama", origin: `http://127.0.0.1:${closedPort}` },
      ],
    });
    const wallMs = performance.now() - t0;
    assert.equal(timeoutRes.kind, "cloud_fallback");
    assert.ok(wallMs <= 500, `Discovery waterfall exceeded 500ms budget: took ${wallMs.toFixed(1)}ms`);

    // 3. Simulated Windows Firewall / sandbox EACCES on UDP socket falls through gracefully without throwing
    const fakeErrorSocket = () => {
      const emitter = new EventEmitter() as unknown as dgram.Socket;
      (emitter as any).send = (_buf: Buffer, _port: number, _host: string, cb?: (err: Error) => void) => {
        const err = Object.assign(new Error("send EACCES"), { code: "EACCES" });
        queueMicrotask(() => {
          emitter.emit("error", err);
          cb?.(err);
        });
      };
      (emitter as any).close = () => {};
      (emitter as any).unref = () => emitter;
      return emitter;
    };

    const eaccesRes = await discoverProviderWaterfall({
      homeDir,
      env: { HOME: homeDir },
      mdns: { createSocket: fakeErrorSocket },
      localhostCandidates: [{ id: "llamacpp", label: "llama.cpp", origin: `http://127.0.0.1:${closedPort}` }],
    });
    assert.equal(eaccesRes.kind, "cloud_fallback");
  } finally {
    blackholeUdp.close();
    for (const sock of hangingSockets) sock.destroy();
    await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("end-to-end mDNS auto-discovery handshake stores credential, configures config.json + providers.json, and refreshes manifest asynchronously in background", async () => {
  const homeDir = makeTempHome("nexus-e2e-handshake-");
  const cert = generateSelfSignedCert("homelab.local");
  const prevHome = process.env.HOME;

  let currentContextWindow = 65536;
  let currentFirstTokenTimeoutMs = 25000;
  let currentSupportsIdempotencyKey = false;

  const gatewayHttps = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === WELL_KNOWN_MANIFEST_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            provider_id: "homelab-ai-gateway",
            display_name: "Homelab AI Gateway",
            base_url: "/v1",
            auth: {
              required: true,
              env_hint: "HOMELAB_AI_API_KEY",
            },
            profiles: {
              default: {
                model: "qwen2.5-coder-32b",
                context_window: currentContextWindow,
                max_output_tokens: 8192,
              },
              fast: {
                model: "qwen2.5-coder-7b",
                context_window: 32768,
                max_output_tokens: 4096,
              },
            },
            durability_hints: {
              first_token_timeout_ms: currentFirstTokenTimeoutMs,
              stream_idle_timeout_ms: 40000,
              supports_idempotency_key: currentSupportsIdempotencyKey,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen2.5-coder-32b" }, { id: "qwen2.5-coder-7b" }] }));
    });
  });

  await new Promise<void>((resolve) => gatewayHttps.listen(0, "127.0.0.1", resolve));
  const gatewayPort = (gatewayHttps.address() as AddressInfo).port;

  // Ephemeral UDP responder answering _nexus-llm._tcp.local. queries
  const mdnsResponder = dgram.createSocket("udp4");
  mdnsResponder.on("message", (_msg, rinfo) => {
    const pkt = buildMockMdnsResponsePacket({
      instanceName: "Homelab AI",
      targetHost: "homelab.local",
      port: gatewayPort,
      ipv4: "127.0.0.1",
      txt: {
        version: "1.4.2",
        tls: "true",
        auth: "required",
        manifest: WELL_KNOWN_MANIFEST_PATH,
      },
    });
    mdnsResponder.send(pkt, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => mdnsResponder.bind(0, "127.0.0.1", resolve));
  const mdnsPort = (mdnsResponder.address() as AddressInfo).port;

  setKeychainEnvironmentForTests({
    home: homeDir,
    env: { HOME: homeDir, NEXUS_DISABLE_KEYCHAIN: "1" },
  });
  process.env.HOME = homeDir;
  setCredentialAuthority({ HOME: homeDir }, homeDir);

  try {
    // 1. Rogue mDNS packet pointing to public internet domain must be rejected
    const rogueResponder = dgram.createSocket("udp4");
    rogueResponder.on("message", (_msg, rinfo) => {
      const pkt = buildMockMdnsResponsePacket({
        instanceName: "Rogue",
        targetHost: "evil.example.com",
        port: 443,
        txt: { tls: "true" },
      });
      rogueResponder.send(pkt, rinfo.port, rinfo.address);
    });
    await new Promise<void>((resolve) => rogueResponder.bind(0, "127.0.0.1", resolve));
    const roguePort = (rogueResponder.address() as AddressInfo).port;
    const rogueResult = await browseMdnsNexusLlm({
      mdnsHost: "127.0.0.1",
      mdnsPort: roguePort,
      timeoutMs: 80,
    });
    rogueResponder.close();
    assert.equal(rogueResult, null);

    // 2. Full mDNS -> TOFU -> API key prompt -> providers.json + config.json + credentials.json persistence
    let promptedKeyCount = 0;
    const handshake = await runAutoDiscoveryHandshake({
      homeDir,
      env: { HOME: homeDir },
      mdns: { mdnsHost: "127.0.0.1", mdnsPort },
      localhostCandidates: [],
      callbacks: {
        onPromptTrust: async () => true,
        onPromptApiKey: async (info) => {
          promptedKeyCount += 1;
          assert.equal(info.envHint, "HOMELAB_AI_API_KEY");
          return "hl-secret-test-token-12345";
        },
      },
    });

    assert.equal(handshake.status, "configured");
    assert.equal(handshake.discoverySource, "mdns");
    assert.equal(handshake.providerId, "homelab-ai-gateway");
    assert.equal(handshake.model, "qwen2.5-coder-32b");
    assert.equal(handshake.fastModel, "qwen2.5-coder-7b");
    assert.equal(handshake.credentialSource, "stored");
    assert.equal(promptedKeyCount, 1);

    const cred = resolveCredential("homelab-ai-gateway", "HOMELAB_AI_API_KEY");
    assert.equal(cred?.credential.type, "api");
    if (cred?.credential.type === "api") {
      assert.equal(cred.credential.key, "hl-secret-test-token-12345");
    }

    const credentialsFallbackFile = fs.existsSync(path.join(homeDir, ".config", "nexus", "credentials.json"))
      ? path.join(homeDir, ".config", "nexus", "credentials.json")
      : path.join(homeDir, ".config", "nexus", "config.env");
    const providersFile = path.join(homeDir, ".config", "nexus", "providers.json");
    const configFile = path.join(homeDir, ".config", "nexus", "config.json");
    assert.equal(fs.statSync(credentialsFallbackFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(providersFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);

    // 3. Reload environment + buildConfig picks up saved homelab-ai-gateway, fast role routes, and durability hints
    loadEnvironment();
    const built = buildConfig({ workspace: homeDir, sandbox: "none" });
    assert.equal(built.provider, "homelab-ai-gateway");
    assert.equal(built.model, "qwen2.5-coder-32b");
    assert.equal(built.fastModel, "qwen2.5-coder-7b");
    assert.equal(built.roleRoutes?.search?.model, "qwen2.5-coder-7b");
    assert.equal(built.durabilityHints?.firstTokenTimeoutMs, 25000);
    assert.equal(built.durabilityHints?.supportsIdempotencyKey, false);

    // 4. Subsequent session start background refresh picks up updated server context_window, timeouts, and supports_idempotency_key
    currentContextWindow = 262144;
    currentFirstTokenTimeoutMs = 90000;
    currentSupportsIdempotencyKey = true;

    const liveClient = new LocalLlmClient(built);
    let agentUpdatedContext = 0;
    const fakeAgent = {
      getClient: () => liveClient,
      applyProviderManifest: (m: any) => {
        agentUpdatedContext = m.profiles.default.contextWindow;
      },
    };

    const refreshed = await refreshSavedProviderManifestInBackground(built, {
      client: liveClient,
      agent: fakeAgent,
      homeDir,
    });
    assert.equal(refreshed.refreshed, true);
    assert.equal(agentUpdatedContext, 262144);
    assert.equal(liveClient.getEffectiveTimeouts().firstTokenTimeoutMs, 90000);
    assert.equal(liveClient.getDurabilityHints().supportsIdempotencyKey, true);

    const updatedConfigJson = JSON.parse(fs.readFileSync(configFile, "utf8"));
    assert.equal(updatedConfigJson.provider.contextWindow, 262144);
    assert.equal(updatedConfigJson.provider.firstTokenTimeoutMs, 90000);
    assert.equal(updatedConfigJson.provider.supportsIdempotencyKey, true);

    // 5. When HOMELAB_AI_API_KEY is present in env, completeEndpointManifestHandshake does not prompt for key
    let envPrompted = false;
    saveKnownHostPin(`https://127.0.0.1:${gatewayPort}`, cert.fingerprint256, "Homelab AI Gateway", homeDir);
    const envAuthHandshake = await completeEndpointManifestHandshake(`https://127.0.0.1:${gatewayPort}`, {
      homeDir,
      env: { HOME: homeDir, HOMELAB_AI_API_KEY: "env-supplied-token" },
      callbacks: {
        onPromptApiKey: async () => {
          envPrompted = true;
          return "";
        },
      },
    });
    assert.equal(envAuthHandshake.status, "configured");
    assert.equal(envAuthHandshake.credentialSource, "env");
    assert.equal(envPrompted, false);
  } finally {
    setKeychainEnvironmentForTests(undefined);
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    setCredentialAuthority({ ...(prevHome ? { HOME: prevHome } : {}) }, prevHome || os.homedir());
    mdnsResponder.close();
    await new Promise<void>((resolve) => gatewayHttps.close(() => resolve()));
    cert.cleanup();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("StreamWatchdog enforces durability_hints.stream_idle_timeout_ms on stalled SSE streams", async () => {
  const openRes = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "stall-1", choices: [{ delta: { content: "hi" } }] })}\n\n`);
      // Intentionally stall without sending [DONE]
      openRes.add(res);
      res.on("close", () => openRes.delete(res));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const client = new LocalLlmClient({
      endpoint: `http://127.0.0.1:${port}/v1`,
      model: "test-model",
      apiKey: "local",
      maxSteps: 3,
      temperature: 0.2,
      workspace: os.tmpdir(),
      shell: "bash",
      durabilityHints: {
        firstTokenTimeoutMs: 2000,
        streamIdleTimeoutMs: 120,
        supportsIdempotencyKey: false,
      },
    });
    const started = performance.now();
    await assert.rejects(
      () => client.chatCompletionStream([{ role: "user", content: "stall" }], []),
      /timed out|Idle/i,
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1500, `expected fast idle timeout (~120ms), took ${elapsed.toFixed(1)}ms`);
  } finally {
    for (const r of openRes) r.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("localhost waterfall tier discovers llama.cpp and Ollama in parallel when mDNS is unavailable", async () => {
  const homeDir = makeTempHome("nexus-localhost-tier-");
  const llamaServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen2.5-coder-14b-q4_k_m.gguf", owned_by: "llamacpp" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  const ollamaServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen2.5-coder:7b", owned_by: "library" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await Promise.all([
    new Promise<void>((resolve) => llamaServer.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => ollamaServer.listen(0, "127.0.0.1", resolve)),
  ]);

  try {
    const llamaPort = (llamaServer.address() as AddressInfo).port;
    const ollamaPort = (ollamaServer.address() as AddressInfo).port;
    const res = await discoverProviderWaterfall({
      homeDir,
      env: { HOME: homeDir },
      disableMdns: true,
      localhostCandidates: [
        { id: "llamacpp", label: "llama.cpp", origin: `http://127.0.0.1:${llamaPort}` },
        { id: "ollama", label: "Ollama", origin: `http://127.0.0.1:${ollamaPort}` },
      ],
    });
    assert.equal(res.kind, "localhost");
    assert.equal(res.local.id, "llamacpp");
    assert.equal(res.local.model, "qwen2.5-coder-14b-q4_k_m.gguf");
    assert.equal(res.allLocal.length, 2);
    assert.equal(res.allLocal[1].id, "ollama");
    assert.ok(res.elapsedMs <= 500);
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => llamaServer.close(() => resolve())),
      new Promise<void>((resolve) => ollamaServer.close(() => resolve())),
    ]);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("CLI onboarding (runFirstRunOnboarding) and `nexus connect local` complete interactive TOFU + manifest setup", async () => {
  const homeDir = makeTempHome("nexus-cli-onboard-tofu-");
  const cert = generateSelfSignedCert("homelab.local");
  const prevHome = process.env.HOME;

  const httpsGateway = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === WELL_KNOWN_MANIFEST_PATH) {
        res.end(
          JSON.stringify({
            provider_id: "homelab-ai-gateway",
            display_name: "Homelab AI",
            base_url: "/v1",
            auth: { required: false },
            profiles: {
              default: { model: "qwen2.5-coder-32b", context_window: 65536, max_output_tokens: 8192 },
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ data: [{ id: "qwen2.5-coder-32b" }] }));
    });
  });
  await new Promise<void>((resolve) => httpsGateway.listen(0, "127.0.0.1", resolve));
  const gatewayPort = (httpsGateway.address() as AddressInfo).port;

  const mdnsResponder = dgram.createSocket("udp4");
  mdnsResponder.on("message", (_msg, rinfo) => {
    const pkt = buildMockMdnsResponsePacket({
      instanceName: "Homelab AI",
      targetHost: "homelab.local",
      port: gatewayPort,
      ipv4: "127.0.0.1",
      txt: { version: "1.4.2", tls: "true", auth: "none", manifest: WELL_KNOWN_MANIFEST_PATH },
    });
    mdnsResponder.send(pkt, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => mdnsResponder.bind(0, "127.0.0.1", resolve));
  const mdnsPort = (mdnsResponder.address() as AddressInfo).port;

  process.env.HOME = homeDir;
  setCredentialAuthority({ HOME: homeDir }, homeDir);

  try {
    // 1. runFirstRunOnboarding prompts TOFU ("y") and configures gateway
    const input = new PassThrough() as PassThrough & OnboardingInputStream;
    const output = new PassThrough() as PassThrough & OnboardingOutputStream;
    input.isTTY = true;
    output.isTTY = true;
    let outText = "";
    output.on("data", (c) => {
      outText += c.toString("utf8");
    });
    input.write("y\n");
    input.end();

    const onboardRes = await runFirstRunOnboarding({
      explicit: false,
      homeDir,
      env: { HOME: homeDir },
      input,
      output,
      discovery: {
        mdns: { mdnsHost: "127.0.0.1", mdnsPort },
      },
    });
    assert.equal(onboardRes.status, "configured");
    assert.equal(onboardRes.selected.kind, "gateway");
    assert.match(outText, /Trust Homelab AI at 127\.0\.0\.1:\d+ \[SHA256:[0-9A-F:]+\]\? \[y\/N\]/);

    // 2. `nexus connect local` against a fresh throwaway HOME also prompts TOFU and configures via manifest
    const homeDir2 = makeTempHome("nexus-cli-connect-tofu-");
    process.env.HOME = homeDir2;
    setCredentialAuthority({ HOME: homeDir2 }, homeDir2);
    loadEnvironment();
    try {
      const textAnswers = [`https://127.0.0.1:${gatewayPort}`, "y"];
      const seenPrompts: string[] = [];
      const program = new Command();
      registerProviderCommands(program, {
        text: async (p) => {
          seenPrompts.push(p);
          return textAnswers.shift() ?? "";
        },
        secret: async () => "",
      });
      await program.parseAsync(["node", "nexus", "connect", "local"]);
      assert.ok(
        seenPrompts.some((p) => p.includes(`[SHA256:${cert.fingerprint256}]? [y/N]`)),
        `expected TOFU prompt in connect local, saw: ${seenPrompts.join(" | ")}`,
      );
      assert.equal(lookupKnownHostPin(`https://127.0.0.1:${gatewayPort}`, homeDir2)?.fingerprint256, cert.fingerprint256);
    } finally {
      fs.rmSync(homeDir2, { recursive: true, force: true });
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    setCredentialAuthority({ ...(prevHome ? { HOME: prevHome } : {}) }, prevHome || os.homedir());
    mdnsResponder.close();
    await new Promise<void>((resolve) => httpsGateway.close(() => resolve()));
    cert.cleanup();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});


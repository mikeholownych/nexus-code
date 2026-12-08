import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync } from "node:child_process";
import {
  detectAvailableProviders,
  isLoopbackEndpoint,
  runFirstRunOnboarding,
  shouldAutoRunFirstRunOnboarding,
  writeOnboardingConfig,
  type DetectedCloudProvider,
  type DetectedLocalProvider,
  type OnboardingInputStream,
  type OnboardingOutputStream,
} from "../src/first_run_onboarding.js";

function startLoopbackServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; endpoint: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected server address"));
        return;
      }
      resolve({
        server,
        endpoint: `http://127.0.0.1:${addr.port}/v1`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

function createMockTtyStreams(lines: string[], tty = true): {
  input: OnboardingInputStream;
  output: OnboardingOutputStream;
  readOutput: () => string;
} {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  const output = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = tty;
  output.isTTY = tty;
  let captured = "";
  output.on("data", (chunk) => {
    captured += chunk.toString("utf8");
  });
  for (const line of lines) {
    input.write(`${line}\n`);
  }
  input.end();
  return { input, output, readOutput: () => captured };
}

test("detectAvailableProviders discovers Ollama, LM Studio, and vLLM on loopback", async () => {
  const ollama = await startLoopbackServer((req, res) => {
    assert.equal(req.url, "/v1/models");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "qwen2.5-coder:7b" }, { id: "llama3.2:3b" }] }));
  });
  const lmStudio = await startLoopbackServer((req, res) => {
    assert.equal(req.url, "/v1/models");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "lmstudio-community/qwen2.5-7b-instruct" }] }));
  });
  const vllm = await startLoopbackServer((req, res) => {
    assert.equal(req.url, "/v1/models");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "Qwen/Qwen2.5-Coder-32B-Instruct" }] }));
  });

  try {
    const detected = await detectAvailableProviders({
      localCandidates: [
        { id: "ollama", label: "Ollama", endpoint: ollama.endpoint },
        { id: "lm-studio", label: "LM Studio", endpoint: lmStudio.endpoint },
        { id: "vllm", label: "vLLM", endpoint: vllm.endpoint },
        // Non-loopback candidate must be ignored and never probed.
        { id: "remote", label: "Remote", endpoint: "https://example.invalid/v1" },
      ],
      timeoutMs: 1000,
      env: {},
    });

    assert.equal(detected.length, 3);
    assert.deepEqual(
      detected.map((d) => ({ kind: d.kind, id: d.id, model: d.model })),
      [
        { kind: "local", id: "ollama", model: "qwen2.5-coder:7b" },
        { kind: "local", id: "lm-studio", model: "lmstudio-community/qwen2.5-7b-instruct" },
        { kind: "local", id: "vllm", model: "Qwen/Qwen2.5-Coder-32B-Instruct" },
      ],
    );
  } finally {
    await Promise.all([ollama.close(), lmStudio.close(), vllm.close()]);
  }
});

test("isLoopbackEndpoint allows only loopback hosts without credentials or query strings", () => {
  assert.equal(isLoopbackEndpoint("http://127.0.0.1:11434/v1"), true);
  assert.equal(isLoopbackEndpoint("http://localhost:1234/v1"), true);
  assert.equal(isLoopbackEndpoint("http://[::1]:8000/v1"), true);
  assert.equal(isLoopbackEndpoint("http://192.168.1.10:11434/v1"), false);
  assert.equal(isLoopbackEndpoint("https://api.openai.com/v1"), false);
  assert.equal(isLoopbackEndpoint("http://user:pass@127.0.0.1:11434/v1"), false);
  assert.equal(isLoopbackEndpoint("http://127.0.0.1:11434/v1?foo=bar"), false);
});

test("detectAvailableProviders detects cloud env keys without exposing key values", async () => {
  const fakeAnthropicKey = "sk-ant-test-secret-never-leak-123456";
  const fakeOpenAiKey = "sk-openai-test-secret-never-leak-789012";
  const fakeGeminiKey = "AIzaSyTestSecretNeverLeak345678901234567";

  const detected = await detectAvailableProviders({
    localCandidates: [],
    env: {
      ANTHROPIC_API_KEY: fakeAnthropicKey,
      OPENAI_API_KEY: fakeOpenAiKey,
      GEMINI_API_KEY: fakeGeminiKey,
    },
  });

  assert.equal(detected.length, 3);
  assert.deepEqual(
    detected.map((d) => (d.kind === "cloud" ? { id: d.id, providerId: d.providerId, env: d.credentialEnv } : null)),
    [
      { id: "anthropic", providerId: "anthropic", env: "ANTHROPIC_API_KEY" },
      { id: "openai", providerId: "openai", env: "OPENAI_API_KEY" },
      { id: "gemini", providerId: "gemini", env: "GEMINI_API_KEY" },
    ],
  );
  const serialized = JSON.stringify(detected);
  assert.equal(serialized.includes(fakeAnthropicKey), false);
  assert.equal(serialized.includes(fakeOpenAiKey), false);
  assert.equal(serialized.includes(fakeGeminiKey), false);

  // Whitespace-only env vars are ignored.
  const emptyDetected = await detectAvailableProviders({
    localCandidates: [],
    env: { ANTHROPIC_API_KEY: "   ", OPENAI_API_KEY: "" },
  });
  assert.equal(emptyDetected.length, 0);
});

test("detectAvailableProviders handles unreachable ports, HTTP errors, and timeouts cleanly", async () => {
  // Reserve and immediately close a port so it is guaranteed unreachable.
  const closed = await startLoopbackServer((_req, res) => res.end());
  const unreachableEndpoint = closed.endpoint;
  await closed.close();

  const slowTimers: ReturnType<typeof setTimeout>[] = [];
  const slowServer = await startLoopbackServer((_req, res) => {
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "too-slow" }] }));
      }
    }, 2000);
    timer.unref();
    slowTimers.push(timer);
  });

  const errorServer = await startLoopbackServer((_req, res) => {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("service unavailable");
  });

  try {
    const started = Date.now();
    const detected = await detectAvailableProviders({
      localCandidates: [
        { id: "closed", label: "Closed", endpoint: unreachableEndpoint },
        { id: "slow", label: "Slow", endpoint: slowServer.endpoint },
        { id: "err", label: "Error", endpoint: errorServer.endpoint },
      ],
      timeoutMs: 150,
      env: {},
    });
    const elapsed = Date.now() - started;

    assert.equal(detected.length, 0);
    assert.ok(elapsed < 1500, `expected bounded timeout, took ${elapsed}ms`);
  } finally {
    for (const timer of slowTimers) clearTimeout(timer);
    await Promise.all([slowServer.close(), errorServer.close()]);
  }
});

test("writeOnboardingConfig writes atomically with 0700 dir, 0600 file, and never writes cloud API keys", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-onboard-write-"));
  try {
    const configPath = path.join(tmpHome, ".config", "nexus", "config.env");
    const localCandidate: DetectedLocalProvider = {
      kind: "local",
      id: "ollama",
      label: "Ollama",
      endpoint: "http://127.0.0.1:11434/v1",
      model: "qwen2.5-coder:7b",
      models: ["qwen2.5-coder:7b"],
    };

    writeOnboardingConfig(configPath, localCandidate);

    const dirMode = fs.statSync(path.dirname(configPath)).mode & 0o777;
    const fileMode = fs.statSync(configPath).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    const localContent = fs.readFileSync(configPath, "utf8");
    assert.match(localContent, /LOCAL_LLM_ENDPOINT="http:\/\/127\.0\.0\.1:11434\/v1"/);
    assert.match(localContent, /LOCAL_LLM_MODEL="qwen2\.5-coder:7b"/);
    assert.match(localContent, /LOCAL_LLM_API_KEY=local/);

    // No stray temporary files left behind.
    const filesInDir = fs.readdirSync(path.dirname(configPath));
    assert.deepEqual(filesInDir, ["config.env"]);

    // Updating to a cloud provider preserves unrelated keys and never writes raw secrets.
    fs.appendFileSync(configPath, "NEXUS_CUSTOM_FLAG=keep_me\n", "utf8");
    const cloudCandidate: DetectedCloudProvider = {
      kind: "cloud",
      id: "anthropic",
      providerId: "anthropic",
      label: "Anthropic",
      credentialEnv: "ANTHROPIC_API_KEY",
    };
    writeOnboardingConfig(configPath, cloudCandidate);

    const cloudContent = fs.readFileSync(configPath, "utf8");
    assert.match(cloudContent, /NEXUS_PROVIDER="anthropic"/);
    assert.match(cloudContent, /NEXUS_CUSTOM_FLAG=keep_me/);
    assert.equal(/^\s*ANTHROPIC_API_KEY\s*=/m.test(cloudContent), false);
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);

    // Symlink at configPath must be refused.
    const symlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-onboard-sym-"));
    try {
      const target = path.join(symlinkDir, "real.env");
      const link = path.join(symlinkDir, "config.env");
      fs.writeFileSync(target, "", "utf8");
      fs.symlinkSync(target, link);
      assert.throws(() => writeOnboardingConfig(link, localCandidate), /not a regular file/);
    } finally {
      fs.rmSync(symlinkDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("runFirstRunOnboarding interactive picker selects default #1 on Enter, supports numbered choice, and skips on q", async () => {
  const ollama = await startLoopbackServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "qwen2.5-coder:14b" }] }));
  });
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-onboard-tty-"));
  const fakeKey = "sk-ant-interactive-secret-value-99999";

  try {
    const configPath = path.join(tmpHome, ".config", "nexus", "config.env");

    // 1) Enter selects default #1 (Ollama local).
    const enterStreams = createMockTtyStreams([""], true);
    const enterResult = await runFirstRunOnboarding({
      explicit: false,
      homeDir: tmpHome,
      configPath,
      localCandidates: [{ id: "ollama", label: "Ollama", endpoint: ollama.endpoint }],
      env: { HOME: tmpHome, ANTHROPIC_API_KEY: fakeKey },
      input: enterStreams.input,
      output: enterStreams.output,
    });

    assert.equal(enterResult.status, "configured");
    assert.equal(enterResult.selected.kind, "local");
    assert.equal(enterResult.selected.id, "ollama");
    assert.equal(enterResult.selected.model, "qwen2.5-coder:14b");
    assert.equal(fs.existsSync(configPath), true);
    assert.equal(enterStreams.readOutput().includes(fakeKey), false);

    // 2) Invalid input then "2" selects Anthropic cloud (explicit mode overwrites existing config.env).
    const pick2Streams = createMockTtyStreams(["invalid", "2"], true);
    const pick2Result = await runFirstRunOnboarding({
      explicit: true,
      homeDir: tmpHome,
      configPath,
      localCandidates: [{ id: "ollama", label: "Ollama", endpoint: ollama.endpoint }],
      env: { HOME: tmpHome, ANTHROPIC_API_KEY: fakeKey },
      input: pick2Streams.input,
      output: pick2Streams.output,
    });

    assert.equal(pick2Result.status, "configured");
    assert.equal(pick2Result.selected.kind, "cloud");
    assert.equal(pick2Result.selected.providerId, "anthropic");
    const savedCloud = fs.readFileSync(configPath, "utf8");
    assert.match(savedCloud, /NEXUS_PROVIDER="anthropic"/);
    assert.equal(savedCloud.includes(fakeKey), false);
    assert.equal(pick2Streams.readOutput().includes(fakeKey), false);

    // 3) "q" skips without creating config.env.
    fs.rmSync(configPath, { force: true });
    const skipStreams = createMockTtyStreams(["q"], true);
    const skipResult = await runFirstRunOnboarding({
      explicit: false,
      homeDir: tmpHome,
      configPath,
      localCandidates: [{ id: "ollama", label: "Ollama", endpoint: ollama.endpoint }],
      env: { HOME: tmpHome },
      input: skipStreams.input,
      output: skipStreams.output,
    });

    assert.equal(skipResult.status, "skipped");
    assert.equal(skipResult.reason, "user_skipped");
    assert.equal(fs.existsSync(configPath), false);
  } finally {
    await ollama.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("first-run auto-onboarding is suppressed for non-TTY, NEXUS_NO_AUTODETECT=1, NODE_TEST_CONTEXT, and existing config/overrides", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-onboard-guard-"));
  try {
    const configPath = path.join(tmpHome, ".config", "nexus", "config.env");
    const ttyStreams = createMockTtyStreams([""], true);
    const nonTtyStreams = createMockTtyStreams([""], false);

    // Eligible when TTY, no config, no overrides, no suppression flags.
    assert.equal(
      shouldAutoRunFirstRunOnboarding({
        homeDir: tmpHome,
        configPath,
        env: { HOME: tmpHome },
        input: ttyStreams.input,
        output: ttyStreams.output,
      }),
      true,
    );

    // Suppressed when non-TTY.
    assert.equal(
      shouldAutoRunFirstRunOnboarding({
        homeDir: tmpHome,
        configPath,
        env: { HOME: tmpHome },
        input: nonTtyStreams.input,
        output: nonTtyStreams.output,
      }),
      false,
    );
    const nonTtyAuto = await runFirstRunOnboarding({
      explicit: false,
      homeDir: tmpHome,
      configPath,
      env: { HOME: tmpHome },
      input: nonTtyStreams.input,
      output: nonTtyStreams.output,
    });
    assert.equal(nonTtyAuto.status, "skipped");
    assert.equal(nonTtyAuto.reason, "non_tty");

    // Suppressed when NEXUS_NO_AUTODETECT=1.
    const disabledResult = await runFirstRunOnboarding({
      explicit: false,
      homeDir: tmpHome,
      configPath,
      env: { HOME: tmpHome, NEXUS_NO_AUTODETECT: "1" },
      input: ttyStreams.input,
      output: ttyStreams.output,
    });
    assert.equal(disabledResult.status, "skipped");
    assert.equal(disabledResult.reason, "disabled");

    // Suppressed when NODE_TEST_CONTEXT is set.
    const testContextResult = await runFirstRunOnboarding({
      explicit: false,
      homeDir: tmpHome,
      configPath,
      env: { HOME: tmpHome, NODE_TEST_CONTEXT: "child-v8" },
      input: ttyStreams.input,
      output: ttyStreams.output,
    });
    assert.equal(testContextResult.status, "skipped");
    assert.equal(testContextResult.reason, "test_context");

    // Suppressed when explicit env or CLI override is provided.
    const envOverrideResult = await runFirstRunOnboarding({
      explicit: false,
      homeDir: tmpHome,
      configPath,
      env: { HOME: tmpHome, LOCAL_LLM_ENDPOINT: "http://127.0.0.1:1234/v1" },
      input: ttyStreams.input,
      output: ttyStreams.output,
    });
    assert.equal(envOverrideResult.status, "skipped");
    assert.equal(envOverrideResult.reason, "already_configured");

    const cliOverrideResult = await runFirstRunOnboarding({
      explicit: false,
      homeDir: tmpHome,
      configPath,
      env: { HOME: tmpHome },
      cliOptions: { provider: "anthropic" },
      input: ttyStreams.input,
      output: ttyStreams.output,
    });
    assert.equal(cliOverrideResult.status, "skipped");
    assert.equal(cliOverrideResult.reason, "already_configured");

    // Suppressed when config.env already exists.
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath, "LOCAL_LLM_ENDPOINT=http://127.0.0.1:11434/v1\n", { mode: 0o600 });
    const existingConfigResult = await runFirstRunOnboarding({
      explicit: false,
      homeDir: tmpHome,
      configPath,
      env: { HOME: tmpHome },
      input: ttyStreams.input,
      output: ttyStreams.output,
    });
    assert.equal(existingConfigResult.status, "skipped");
    assert.equal(existingConfigResult.reason, "already_configured");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("CLI exposes `nexus setup --help`", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-setup-cli-"));
  try {
    const cliEntry = path.resolve(import.meta.dirname, "../src/index.ts");
    const out = execFileSync(process.execPath, ["--import", "tsx", cliEntry, "setup", "--help"], {
      env: { ...process.env, HOME: tmpHome },
      encoding: "utf8",
    });
    assert.match(out, /Usage: nexus setup/);
    assert.match(out, /Auto-detect local LLM servers and cloud API keys/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

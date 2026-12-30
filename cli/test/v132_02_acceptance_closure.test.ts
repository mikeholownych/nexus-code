/**
 * V132-02 acceptance closure tests:
 * 1. Real SIGKILL after durable dispatch-marker save and before fetch() reaches the network.
 * 2. Real SIGKILL after durable inference settlement and before task-state save (AutonomousAgent turn).
 * 3. Real mid-stream SIGKILL across all 4 native streaming adapters (openai-responses,
 *    anthropic-messages, gemini-generate-content, bedrock-converse).
 */
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/leak_guard.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newOperation } from "../src/core/operation.js";
import { driveOperation, OperationStore } from "../src/core/operation_runner.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function publishPartialMarker(file: string, chunk: string, write: (file: string, content: string) => void): void {
  const temporary = file + ".tmp";
  try {
    write(temporary, chunk);
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

test("V132-02: a partially written streaming marker is never visible", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-marker-publication-"));
  const marker = path.join(root, "partial.marker");
  try {
    publishPartialMarker(marker, "complete", (file, content) => {
      fs.writeFileSync(file, content.slice(0, 2));
      assert.equal(fs.existsSync(marker), false, "observers must not see incomplete marker contents");
      fs.appendFileSync(file, content.slice(2));
    });
    assert.equal(fs.readFileSync(marker, "utf8"), "complete");
    const failed = marker + ".failed";
    assert.throws(() => publishPartialMarker(failed, "incomplete", (file, content) => {
      fs.writeFileSync(file, content);
      throw new Error("interrupted write");
    }), /interrupted write/);
    assert.deepEqual(fs.readdirSync(root), ["partial.marker"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function encodeBedrockFrame(headers: Record<string, string>, payload: string): Buffer {
  const headerChunks: Buffer[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const kb = Buffer.from(k, "utf8");
    const vb = Buffer.from(v, "utf8");
    const h = Buffer.alloc(1 + kb.length + 1 + 2 + vb.length);
    let o = 0;
    h.writeUInt8(kb.length, o++);
    kb.copy(h, o); o += kb.length;
    h.writeUInt8(7, o++);
    h.writeUInt16BE(vb.length, o); o += 2;
    vb.copy(h, o);
    headerChunks.push(h);
  }
  const hb = Buffer.concat(headerChunks);
  const pb = Buffer.from(payload, "utf8");
  const totalLen = 12 + hb.length + pb.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(totalLen, 0);
  prelude.writeUInt32BE(hb.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude), 0);
  const body = Buffer.concat([prelude, preludeCrc, hb, pb]);
  const msgCrc = Buffer.alloc(4);
  msgCrc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([body, msgCrc]);
}

async function withServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void,
  fn: (baseUrl: string, seen: Array<{ method?: string; url?: string; body: any }>) => Promise<void>,
): Promise<void> {
  const seen: Array<{ method?: string; url?: string; body: any }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body: any = undefined;
      if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seen.push({ method: req.method, url: req.url, body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  try {
    await fn(baseUrl, seen);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("V132-02: SIGKILL after dispatch-marker save and before fetch() recovers as unknown with zero requests sent", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13202-pre-fetch-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preFetchMarker = path.join(root, "before-fetch.marker");

  await withServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "unexpected", choices: [{ message: { role: "assistant", content: "should not reach" }, finish_reason: "stop" }] }));
  }, async (base, seen) => {
    const workspace = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const store = new OperationStore(workspace, stateDir, home);
    const state = newOperation(
      "op-pre-fetch-crash",
      "Kill after dispatch-marker save before fetch reaches network",
      [{ id: "unit", prompt: "one bounded request" }],
      [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 2 },
    );
    store.save(state);

    const script = `
      import fs from "node:fs";
      import { LocalLlmClient } from "./src/client.js";
      import { driveOperation, OperationStore } from "./src/core/operation_runner.js";
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        fs.writeFileSync(process.env.TEST_PREFETCH_MARKER, "at-fetch-boundary");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        return origFetch(...args);
      };
      const store = new OperationStore(process.env.TEST_WORKSPACE, process.env.TEST_STATE_DIR, process.env.TEST_HOME);
      await driveOperation(store.load("op-pre-fetch-crash"), {
        store,
        entry: "existing",
        executor: { run: async () => {
          await new LocalLlmClient({ endpoint: process.env.TEST_GATEWAY, model: "m", apiKey: "test-key" })
            .chatCompletion([{ role: "user", content: "hello" }], []);
          return { kind: "completed", summary: "unreachable", outcome: "NOT_REQUIRED" };
        } },
      });
    `;

    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: cliDir,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        TEST_GATEWAY: base,
        TEST_WORKSPACE: workspace,
        TEST_STATE_DIR: stateDir,
        TEST_HOME: home,
        TEST_PREFETCH_MARKER: preFetchMarker,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (c) => { output += String(c); });
    child.stderr.on("data", (c) => { output += String(c); });
    const exitedP = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.once("exit", (code, signal) => r({ code, signal })));
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });

    const deadline = Date.now() + 20_000;
    while (!fs.existsSync(preFetchMarker) && child.exitCode === null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(fs.existsSync(preFetchMarker), `child did not reach fetch boundary: ${output}`);
    assert.equal(seen.length, 0, "no HTTP request reached server before SIGKILL");

    const beforeKill = store.load("op-pre-fetch-crash");
    assert.deepEqual(beforeKill.pendingInferenceCalls, [1], "dispatch marker must already be persisted before fetch()");

    child.kill("SIGKILL");
    const exited = await exitedP;
    assert.equal(exited.signal, "SIGKILL");

    let resumedRuns = 0;
    const recovered = await driveOperation(store.load("op-pre-fetch-crash"), {
      store,
      entry: "existing",
      executor: { run: async () => { resumedRuns++; return { kind: "completed", summary: "must not replay", outcome: "NOT_REQUIRED" }; } },
    });
    assert.equal(resumedRuns, 0, "recovery must not silently replay pending dispatch");
    assert.equal(seen.length, 0, "zero HTTP requests sent before or during recovery");
    assert.equal(recovered.inferenceOutcomeUnknowns, 1);
    assert.deepEqual(recovered.pendingInferenceCalls, []);
    assert.equal(recovered.status, "BLOCKED");
  });
});

test("V132-02: SIGKILL after inference settlement and before task-state save preserves settlement without replay", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13202-post-settle-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const postSettleMarker = path.join(root, "post-settle-pre-task-save.marker");

  await withServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m", object: "model" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-post-settle",
      object: "chat.completion",
      model: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "settled answer before task save" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  }, async (base, seen) => {
    const workspace = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    const home = path.join(root, "home");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const store = new OperationStore(workspace, stateDir, home);
    const state = newOperation(
      "op-post-settle-crash",
      "Kill after settleInferenceSubmission and before saveTaskState",
      [{ id: "unit", prompt: "say hello" }],
      [{ id: "provider", provider: new URL(base).origin, endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
      Date.now(),
      { maxInferenceCalls: 2 },
    );
    store.save(state);

    const script = `
      import fs from "node:fs";
      import { AutonomousAgent } from "./src/agent.js";
      import { DurableStateManager } from "./src/core/state.js";
      import { AgentWorkUnitExecutor, driveOperation, OperationStore } from "./src/core/operation_runner.js";
      const workspace = process.env.TEST_WORKSPACE;
      const stateDir = process.env.TEST_STATE_DIR;
      const home = process.env.TEST_HOME;
      const store = new OperationStore(workspace, stateDir, home);
      const origSaveTask = DurableStateManager.prototype.saveTaskState;
      DurableStateManager.prototype.saveTaskState = function(taskState, ...args) {
        // Intercept the first saveTaskState AFTER the provider inference call has been durably settled.
        if (taskState.id !== "op-post-settle-crash") {
          const op = store.load("op-post-settle-crash");
          if (op.inferenceCalls === 1 && (op.pendingInferenceCalls?.length ?? 0) === 0) {
            fs.writeFileSync(process.env.TEST_POST_SETTLE_MARKER, "settled-before-task-save");
            process.kill(process.pid, "SIGKILL");
          }
        }
        return origSaveTask.call(this, taskState, ...args);
      };
      const executor = new AgentWorkUnitExecutor({
        baseConfig: { endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 1, temperature: 0, workspace, shell: "bash", streaming: false },
        createAgent: (c, depth, opts) => {
          const agent = new AutonomousAgent(c, depth, undefined, opts);
          agent.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [agent.primaryWorkspacePathIdentity] });
          return agent;
        },
      });
      await driveOperation(store.load("op-post-settle-crash"), { store, entry: "existing", executor, workspace });
    `;

    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: cliDir,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        TEST_GATEWAY: base,
        TEST_WORKSPACE: workspace,
        TEST_STATE_DIR: stateDir,
        TEST_HOME: home,
        TEST_POST_SETTLE_MARKER: postSettleMarker,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (c) => { output += String(c); });
    child.stderr.on("data", (c) => { output += String(c); });
    const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timeout\n${output}`)); }, 30_000);
      child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });

    assert.equal(exited.signal, "SIGKILL", `expected SIGKILL before saveTaskState\n${output}`);
    assert.ok(fs.existsSync(postSettleMarker), "settlement must have persisted before SIGKILL");
    const postPosts = seen.filter((s) => s.method === "POST");
    assert.equal(postPosts.length, 1, "exactly one provider POST before SIGKILL");

    const crashedState = store.load("op-post-settle-crash");
    assert.equal(crashedState.inferenceCalls, 1, "settled submission count must survive SIGKILL");
    assert.deepEqual(crashedState.pendingInferenceCalls, [], "settled call must not revert to pending");
    assert.equal(crashedState.inferenceOutcomeUnknowns, 0, "already-settled call must not be reclassified as unknown");

    let resumedExecutions = 0;
    const recovered = await driveOperation(crashedState, {
      store,
      entry: "existing",
      executor: { run: async () => { resumedExecutions++; return { kind: "completed", summary: "must not silently replay", outcome: "NOT_REQUIRED" }; } },
    });
    assert.equal(resumedExecutions, 0, "stale-driver recovery blocks rather than silently replaying");
    assert.equal(seen.filter((s) => s.method === "POST").length, 1, "recovery must not send a second provider POST");
    assert.equal(recovered.status, "BLOCKED");
    assert.equal(recovered.inferenceCalls, 1);
  });
});

test("V132-02: mid-stream SIGKILL across all 4 native streaming adapters recovers as unknown without replay", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v13202-native-midstream-crash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sseEvent = (value: unknown, name?: string) => `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(value)}\n\n`;

  const adapters = [
    {
      id: "test-openai-responses-midstream",
      protocol: "openai-responses",
      auth: "bearer",
      partialChunk: sseEvent({ type: "response.output_text.delta", delta: "partial-openai-responses" }),
      expectedText: "partial-openai-responses",
      contentType: "text/event-stream",
    },
    {
      id: "test-anthropic-midstream",
      protocol: "anthropic-messages",
      auth: "bearer",
      partialChunk:
        sseEvent({ type: "message_start", message: { id: "msg-mid", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }, "message_start")
        + sseEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start")
        + sseEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial-anthropic" } }, "content_block_delta"),
      expectedText: "partial-anthropic",
      contentType: "text/event-stream",
    },
    {
      id: "test-gemini-midstream",
      protocol: "gemini-generate-content",
      auth: "bearer",
      // No finishReason yet — stream stays open mid-generation.
      partialChunk: sseEvent({ responseId: "gem-mid", modelVersion: "m", candidates: [{ content: { role: "model", parts: [{ text: "partial-gemini" }] } }] }),
      expectedText: "partial-gemini",
      contentType: "text/event-stream",
    },
    {
      id: "test-bedrock-midstream",
      protocol: "bedrock-converse",
      auth: "sigv4",
      partialChunk: Buffer.concat([
        encodeBedrockFrame({ ":event-type": "messageStart", ":message-type": "event" }, JSON.stringify({ role: "assistant" })),
        encodeBedrockFrame({ ":event-type": "contentBlockStart", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0, start: {} })),
        encodeBedrockFrame({ ":event-type": "contentBlockDelta", ":message-type": "event" }, JSON.stringify({ contentBlockIndex: 0, delta: { text: "partial-bedrock" } })),
      ]),
      expectedText: "partial-bedrock",
      contentType: "application/vnd.amazon.eventstream",
    },
  ] as const;

  let currentAdapter: (typeof adapters)[number] = adapters[0];
  let acceptedMarker = "";
  const openResponses: http.ServerResponse[] = [];

  await withServer((_req, res) => {
    openResponses.push(res);
    res.writeHead(200, { "Content-Type": currentAdapter.contentType, "Cache-Control": "no-cache" });
    fs.writeFileSync(acceptedMarker, "accepted");
    // Write ONLY partial chunk and leave the stream open (no terminal frame).
    res.write(currentAdapter.partialChunk);
  }, async (base, seen) => {
    t.after(() => { for (const r of openResponses) { r.destroy(); } });

    for (const [index, adapter] of adapters.entries()) {
      currentAdapter = adapter;
      const caseRoot = path.join(root, adapter.id);
      const workspace = path.join(caseRoot, "workspace");
      const stateDir = path.join(caseRoot, "state");
      const home = path.join(caseRoot, "home");
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      acceptedMarker = path.join(caseRoot, "accepted.marker");
      const partialMarker = path.join(caseRoot, "partial.marker");

      const store = new OperationStore(workspace, stateDir, home);
      const opId = `op-native-midstream-${index}`;
      const state = newOperation(
        opId,
        `Mid-stream SIGKILL for ${adapter.protocol}`,
        [{ id: "unit", prompt: "stream" }],
        [{ id: "provider", provider: "https://provider.invalid", endpoint: base, model: "m", capabilities: ["tools"], rank: 0 }],
        Date.now(),
        { maxInferenceCalls: 2 },
      );
      store.save(state);

      const script = `
        import fs from "node:fs";
        import { LocalLlmClient } from "./src/client.js";
        import { setOperatorProviders } from "./src/providers.js";
        import { driveOperation, OperationStore } from "./src/core/operation_runner.js";
        ${publishPartialMarker.toString()}
        setOperatorProviders([{
          id: process.env.TEST_PROVIDER_ID,
          label: process.env.TEST_PROVIDER_ID,
          protocol: process.env.TEST_PROTOCOL,
          auth: process.env.TEST_AUTH,
          baseUrl: process.env.TEST_GATEWAY,
          usage: "native",
          methods: [],
        }]);
        const store = new OperationStore(process.env.TEST_WORKSPACE, process.env.TEST_STATE_DIR, process.env.TEST_HOME);
        await driveOperation(store.load(process.env.TEST_OP_ID), {
          store,
          entry: "existing",
          executor: { run: async () => {
            await new LocalLlmClient({ model: "m", endpoint: process.env.TEST_GATEWAY, apiKey: "test-key", provider: process.env.TEST_PROVIDER_ID })
              .chatCompletionStream([{ role: "user", content: "hello" }], [], (chunk) => {
                publishPartialMarker(process.env.TEST_PARTIAL_MARKER, chunk, fs.writeFileSync);
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
              });
            return { kind: "completed", summary: "unreachable", outcome: "NOT_REQUIRED" };
          } },
        });
      `;

      const beforeCount = seen.length;
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: cliDir,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, ".config"),
          TEST_GATEWAY: base,
          TEST_WORKSPACE: workspace,
          TEST_STATE_DIR: stateDir,
          TEST_HOME: home,
          TEST_OP_ID: opId,
          TEST_PROVIDER_ID: adapter.id,
          TEST_PROTOCOL: adapter.protocol,
          TEST_AUTH: adapter.auth,
          TEST_PARTIAL_MARKER: partialMarker,
          AWS_ACCESS_KEY_ID: "AKIDTEST",
          AWS_SECRET_ACCESS_KEY: "secret-test-value",
          AWS_REGION: "us-east-1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (c) => { output += String(c); });
      child.stderr.on("data", (c) => { output += String(c); });
      const exitedP = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.once("exit", (code, signal) => r({ code, signal })));
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });

      const deadline = Date.now() + 20_000;
      while ((!fs.existsSync(acceptedMarker) || !fs.existsSync(partialMarker)) && child.exitCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(fs.existsSync(partialMarker), `${adapter.protocol}: client did not receive partial token before SIGKILL\n${output}`);
      assert.equal(fs.readFileSync(partialMarker, "utf8"), adapter.expectedText);
      assert.equal(seen.length - beforeCount, 1);

      child.kill("SIGKILL");
      const exited = await exitedP;
      assert.equal(exited.signal, "SIGKILL", `${adapter.protocol}: child must die via SIGKILL mid-stream`);

      const crashedState = store.load(opId);
      assert.deepEqual(crashedState.pendingInferenceCalls, [1], `${adapter.protocol}: pending call persisted`);

      let resumedRuns = 0;
      const recovered = await driveOperation(crashedState, {
        store,
        entry: "existing",
        executor: { run: async () => { resumedRuns++; return { kind: "completed", summary: "must not accept partial", outcome: "NOT_REQUIRED" }; } },
      });
      assert.equal(resumedRuns, 0, `${adapter.protocol}: recovery must not accept partial stream or replay`);
      assert.equal(seen.length - beforeCount, 1, `${adapter.protocol}: no duplicate provider request on recovery`);
      assert.equal(recovered.inferenceOutcomeUnknowns, 1);
      assert.deepEqual(recovered.pendingInferenceCalls, []);
      assert.equal(recovered.status, "BLOCKED");
    }
  });
});

/**
 * SDK-1 slice (i): NexusClient connect, close, dispose, and lifecycle invariants (E-4, F-14).
 * Covers fail-closed option allowlisting, Q4 process-option forwarding, deterministic close-during-initialize interleavings,
 * production hello-wait close abort, real SIGKILL timeout/shutdown escalation, and real sidecar negotiation.
 */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import {
  SidecarClient,
  SidecarClientError,
  type SidecarChild,
  type SpawnSidecarOptions,
} from "../src/sidecar_client.js";
import {
  NexusClient,
  NexusClientError,
  NEXUS_PROTOCOL_MIN,
  NEXUS_PROTOCOL_MAX,
  createNexusClientWithSpawner,
} from "../src/nexus_client.js";
import { makeHome, makeRepo, processGone, waitUntil } from "./helpers/fixtures.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = import.meta.resolve("tsx");

function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const process_ = new EventEmitter();
  let written = "";
  stdin.on("data", (chunk) => (written += chunk));
  const signals: string[] = [];
  const child = {
    pid: 4242,
    stdin,
    stdout,
    stderr,
    kill: (signal?: NodeJS.Signals) => {
      signals.push(signal ?? "SIGTERM");
      return true;
    },
    once: (event: string, listener: (...args: any[]) => void) => process_.once(event, listener),
  } as unknown as SidecarChild;
  return {
    child,
    signals,
    error: () => process_.emit("error", new Error("signal failed")),
    commands: () =>
      written
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; id?: string; protocol_min?: number; protocol_max?: number }),
    say: async (event: Record<string, unknown>) => {
      stdout.write(`${JSON.stringify({ v: 1, ...event })}\n`);
      await tick();
    },
    exit: async (code: number | null, signal: NodeJS.Signals | null = null) => {
      process_.emit("exit", code, signal);
      await tick();
    },
  };
}

function scriptedSpawn(
  onInitialize: (id: string, fake: ReturnType<typeof fakeChild>) => Promise<void> | void,
  options: { autoExitOnShutdown?: boolean } = {},
) {
  const fake = fakeChild();
  const client = new SidecarClient(fake.child);
  let calls = 0;
  let answered = false;
  let exited = false;
  const autoExit = options.autoExitOnShutdown ?? true;
  fake.child.stdin?.on("data", () => {
    const commands = fake.commands();
    const init = commands.find((command) => command.type === "initialize");
    if (init?.id && !answered) {
      answered = true;
      void onInitialize(init.id, fake);
    }
    if (autoExit && !exited && commands.some((command) => command.type === "shutdown")) {
      exited = true;
      void fake.exit(0, null);
    }
  });
  const spawner = async (_spawnOptions: SpawnSidecarOptions) => {
    calls += 1;
    await fake.say({ type: "hello", protocol: 1, pid: 4242, commands: [] });
    return client;
  };
  return { fake, client, spawner, calls: () => calls };
}

const isNexus = (code: string) => (error: unknown): boolean =>
  error instanceof NexusClientError && !(error instanceof SidecarClientError) && error.code === code;

test("importing nexus_client.ts has zero side effects (no HOME, timers, or listeners)", { timeout: 120_000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-client-import-"));
  const home = path.join(base, "nonexistent-home");
  const url = pathToFileURL(path.join(CLI_DIR, "src", "nexus_client.ts")).href;
  const probe = `
    const beforeTimers = process.getActiveResourcesInfo().filter((k) => k === "Timeout" || k === "Immediate").length;
    const beforeExit = process.listenerCount("exit");
    await import(${JSON.stringify(url)});
    const afterTimers = process.getActiveResourcesInfo().filter((k) => k === "Timeout" || k === "Immediate").length;
    const afterExit = process.listenerCount("exit");
    if (beforeTimers !== afterTimers || beforeExit !== afterExit) process.exitCode = 3;
  `;
  try {
    const child = spawn(process.execPath, ["--import", TSX, "--input-type=module", "-e", probe], {
      cwd: base,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: `${home}/.config` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
    assert.equal(fs.existsSync(home), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("constructing a client does not spawn; close/dispose before connect are idempotent and prevent later connect", async () => {
  let calls = 0;
  const client = createNexusClientWithSpawner({ workspace: "/w" }, async () => {
    calls += 1;
    throw new Error("should not spawn");
  });
  assert.equal(client.hello, undefined);
  assert.equal(calls, 0);
  await client.close();
  await client[Symbol.asyncDispose]();
  assert.equal(calls, 0);
  await assert.rejects(client.connect(), isNexus("CLOSED"));
  assert.equal(calls, 0);
});

test("already-aborted signal rejects ABORTED without spawning", async () => {
  let calls = 0;
  const client = createNexusClientWithSpawner(
    { workspace: "/w", signal: AbortSignal.abort() },
    async () => {
      calls += 1;
      throw new Error("should not spawn");
    },
  );
  await assert.rejects(client.connect(), isNexus("ABORTED"));
  assert.equal(calls, 0);
});

test("connect negotiates protocol 1..1, forwards allowlisted options, exposes hello, and shuts down once", async () => {
  assert.equal(NEXUS_PROTOCOL_MIN, 1);
  assert.equal(NEXUS_PROTOCOL_MAX, 1);
  const seen: SpawnSidecarOptions[] = [];
  const scripted = scriptedSpawn(async (id, fake) => {
    await fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  const client = createNexusClientWithSpawner(
    {
      workspace: "/repo",
      endpoint: "http://127.0.0.1:9/v1",
      model: "m",
      mode: "read-only",
      deliverableFiles: ["out.txt"],
      readyTimeoutMs: 1500,
    },
    async (options) => {
      seen.push(options);
      return scripted.spawner(options);
    },
  );
  await client.connect();
  assert.equal(scripted.calls(), 1);
  assert.equal(client.hello?.protocol, 1);
  assert.equal(seen[0].workspace, "/repo");
  assert.equal(seen[0].endpoint, "http://127.0.0.1:9/v1");
  assert.equal(seen[0].model, "m");
  assert.equal(seen[0].mode, "read-only");
  assert.deepEqual(seen[0].deliverableFiles, ["out.txt"]);
  assert.equal(seen[0].readyTimeoutMs, 1500);
  const init = scripted.fake.commands().find((c) => c.type === "initialize");
  assert.equal(init?.protocol_min, 1);
  assert.equal(init?.protocol_max, 1);
  await client.close();
  await client[Symbol.asyncDispose]();
  assert.equal(scripted.fake.commands().filter((c) => c.type === "shutdown").length, 1);
});

test("invalid mode, sandbox, and extraArgs values are refused before spawn", async () => {
  let calls = 0;
  const badConfigs: Array<Record<string, unknown>> = [
    { workspace: "/w", mode: "auto" },
    { workspace: "/w", sandbox: "automatic" },
    { workspace: "/w", extraArgs: [1] },
  ];
  for (const config of badConfigs) {
    const client = createNexusClientWithSpawner(config as any, async () => {
      calls += 1;
      throw new Error("must not spawn");
    });
    await assert.rejects(client.connect(), isNexus("SPAWN_FAILED"), JSON.stringify(config));
    await assert.rejects(client.connect(), isNexus("CLOSED"), "misconfigured client cannot be reused");
  }
  assert.equal(calls, 0);
});

test("concurrent connect while connecting or connected rejects BUSY without spawning twice", async () => {
  let release: (client: SidecarClient) => void = () => {};
  const gate = new Promise<SidecarClient>((resolve) => {
    release = resolve;
  });
  const scripted = scriptedSpawn(async (id, fake) => {
    await fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  let calls = 0;
  const client = createNexusClientWithSpawner({ workspace: "/w" }, () => {
    calls += 1;
    return gate;
  });
  const first = client.connect();
  await assert.rejects(client.connect(), isNexus("BUSY"));
  release(await scripted.spawner({ workspace: "/w" }));
  await first;
  await assert.rejects(client.connect(), isNexus("BUSY"));
  assert.equal(calls, 1);
  await client.close();
});

test("unsupported protocol or mismatched version shuts child down and rejects PROTOCOL_ERROR", async () => {
  for (const reply of [
    (id: string) => ({ type: "error", id, code: "UNSUPPORTED_PROTOCOL", message: "no common version" }),
    (id: string) => ({ type: "initialized", id, protocol: 2, capabilities: [], experimental: [] }),
    (id: string) => ({ type: "initialized", id, protocol: 0, capabilities: [], experimental: [] }),
  ]) {
    const scripted = scriptedSpawn(async (id, fake) => {
      await fake.say(reply(id));
    });
    const client = createNexusClientWithSpawner({ workspace: "/w" }, scripted.spawner);
    await assert.rejects(client.connect(), isNexus("PROTOCOL_ERROR"));
    assert.ok(scripted.fake.commands().some((c) => c.type === "shutdown"));
    await assert.rejects(client.connect(), isNexus("CLOSED"));
    assert.equal(scripted.calls(), 1);
  }
});

test("Finding 1 regression: close during in-flight initialize still rejects connect CLOSED even if initialized arrives before exit", async () => {
  let resolveInitEvent!: () => void;
  let capturedInitId = "";
  const initGate = new Promise<void>((resolve) => {
    resolveInitEvent = resolve;
  });
  const scripted = scriptedSpawn(
    async (id, fake) => {
      capturedInitId = id;
      await initGate;
      await fake.say({ type: "initialized", id: capturedInitId, protocol: 1, capabilities: [], experimental: [] });
    },
    { autoExitOnShutdown: false },
  );
  const client = createNexusClientWithSpawner({ workspace: "/w" }, scripted.spawner);
  let connectState: "pending" | "resolved" | "rejected" = "pending";
  const connecting = client.connect().then(
    () => {
      connectState = "resolved";
    },
    (err) => {
      connectState = "rejected";
      throw err;
    },
  );
  await waitUntil(() => scripted.fake.commands().some((c) => c.type === "initialize"), 5_000);

  // Close before initialize resolves and before child exits.
  let closeSettled = false;
  const closing = client.close().then(() => {
    closeSettled = true;
  });
  await tick();
  assert.ok(scripted.fake.commands().some((c) => c.type === "shutdown"));
  assert.equal(closeSettled, false, "close waits for child shutdown exit");

  // Initialize resolves with protocol 1 BEFORE the child exits!
  const connectRejection = assert.rejects(connecting, isNexus("CLOSED"), "connect MUST reject CLOSED, never resolve connected");
  resolveInitEvent();
  await tick();
  await tick();
  assert.notEqual(connectState, "resolved", "connect MUST NEVER resolve after close was called");
  assert.equal(closeSettled, false);

  await scripted.fake.exit(0, null);
  await connectRejection;
  await closing;
  assert.equal(closeSettled, true);
  assert.equal(scripted.fake.commands().filter((c) => c.type === "shutdown").length, 1);
  await assert.rejects(client.connect(), isNexus("CLOSED"));
});

test("Finding 2: close during production hello wait aborts child promptly (normal and SIGTERM-ignoring)", { timeout: 120_000 }, async () => {
  for (const ignoreTerm of [false, true]) {
    const repo = makeRepo({
      "silent-hello.mjs": [
        'import fs from "node:fs";',
        'import path from "node:path";',
        ...(ignoreTerm ? ['process.on("SIGTERM", () => {});'] : []),
        "const w = process.argv[process.argv.indexOf('-w') + 1];",
        'fs.writeFileSync(path.join(w, "child.pid"), String(process.pid));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    });
    const fakeSidecarPath = path.join(repo, "sidecar.ts");
    // Spawn real sidecar script via sidecar.ts filename convention? No — NexusClient has no sidecarScript option;
    // exercise real production spawnSidecar by temporarily testing a fake PATH/node? Even better: drive NexusClient
    // backed by production spawnSidecar against real cli/src/sidecar.ts with a hung HOME/pipe?
    // Wait: let's test BOTH production spawnSidecar via NexusClient (where cli/src/sidecar.ts is spawned)
    // AND real subprocess spawnSidecar via createNexusClientWithSpawner forwarding signal!
    fs.writeFileSync(fakeSidecarPath, fs.readFileSync(path.join(repo, "silent-hello.mjs"), "utf8"));
    try {
      const pidFile = path.join(repo, "child.pid");
      const { spawnSidecar } = await import("../src/sidecar_client.js");
      const client = createNexusClientWithSpawner({ workspace: repo, readyTimeoutMs: 30_000 }, (opts) =>
        spawnSidecar({ ...opts, sidecarScript: fakeSidecarPath }),
      );
      const started = Date.now();
      const connecting = client.connect();
      await waitUntil(() => fs.existsSync(pidFile), 10_000);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      assert.equal(processGone(pid), false);

      const closeStart = Date.now();
      await client.close();
      const closeElapsed = Date.now() - closeStart;
      await assert.rejects(connecting, isNexus("CLOSED"));
      assert.equal(processGone(pid), true, "child process exited before close() returned");
      const limit = ignoreTerm ? 15_000 : 5_000;
      assert.ok(closeElapsed < limit && Date.now() - started < 20_000, `close took ${closeElapsed}ms (limit ${limit}ms)`);
      await assert.rejects(client.connect(), isNexus("CLOSED"));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("Finding 3: real process readyTimeoutMs kills silent child with SIGKILL and rejects TIMEOUT", { timeout: 120_000 }, async () => {
  const repo = makeRepo({
    "stubborn-silent.mjs": [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'process.on("SIGTERM", () => {});',
      "const w = process.argv[process.argv.indexOf('-w') + 1];",
      'fs.writeFileSync(path.join(w, "child.pid"), String(process.pid));',
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  });
  try {
    const pidFile = path.join(repo, "child.pid");
    const { spawnSidecar } = await import("../src/sidecar_client.js");
    const client = createNexusClientWithSpawner({ workspace: repo, readyTimeoutMs: 400 }, (opts) =>
      spawnSidecar({ ...opts, sidecarScript: path.join(repo, "stubborn-silent.mjs") }),
    );
    const err = await client.connect().catch((e) => e);
    assert.ok(isNexus("TIMEOUT")(err), String(err));
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.equal(processGone(pid), true, "SIGTERM-ignoring child must be SIGKILLed before connect() rejects TIMEOUT");
    await assert.rejects(client.connect(), isNexus("CLOSED"));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Finding 3: real process close escalates SIGTERM to SIGKILL when child ignores shutdown and SIGTERM", { timeout: 120_000 }, async () => {
  const repo = makeRepo({
    "stubborn-connected.mjs": [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import readline from "node:readline";',
      'process.on("SIGTERM", () => {});',
      "const w = process.argv[process.argv.indexOf('-w') + 1];",
      'fs.writeFileSync(path.join(w, "child.pid"), String(process.pid));',
      `const send = (obj) => process.stdout.write(JSON.stringify({ v: 1, ...obj }) + "\\n");`,
      'send({ type: "hello", protocol: 1, pid: process.pid, commands: ["initialize"] });',
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "rl.on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      '  if (msg.type === "initialize") send({ type: "initialized", id: msg.id, protocol: 1, capabilities: [], experimental: [] });',
      "  // Deliberately ignore shutdown and stdin close",
      "});",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  });
  try {
    const pidFile = path.join(repo, "child.pid");
    const { spawnSidecar } = await import("../src/sidecar_client.js");
    const client = createNexusClientWithSpawner({ workspace: repo, readyTimeoutMs: 15_000 }, (opts) =>
      spawnSidecar({ ...opts, sidecarScript: path.join(repo, "stubborn-connected.mjs") }),
    );
    await client.connect();
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.equal(processGone(pid), false);
    await client.close();
    assert.equal(processGone(pid), true, "close() waited for SIGTERM->SIGKILL escalation");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("real SPAWN_FAILED rejects SPAWN_FAILED and child exit after connect never restarts (F-14)", { timeout: 120_000 }, async () => {
  const { spawnSidecar } = await import("../src/sidecar_client.js");
  const failing = createNexusClientWithSpawner({ workspace: "/nonexistent" }, (opts) =>
    spawnSidecar({ ...opts, node: "/nonexistent/node-binary" }),
  );
  await assert.rejects(failing.connect(), isNexus("SPAWN_FAILED"));
  await assert.rejects(failing.connect(), isNexus("CLOSED"));

  const scripted = scriptedSpawn(async (id, fake) => {
    await fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  const client = createNexusClientWithSpawner({ workspace: "/w" }, scripted.spawner);
  await client.connect();
  await scripted.fake.exit(1, "SIGTERM");
  await assert.rejects(client.connect(), isNexus("CHILD_EXITED"));
  assert.equal(scripted.calls(), 1);
  await client.close();
  await assert.rejects(client.connect(), isNexus("CHILD_EXITED"));
});

test("user AbortSignal after connected shuts child down cleanly", async () => {
  const scripted = scriptedSpawn(async (id, fake) => {
    await fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  const abort = new AbortController();
  const client = createNexusClientWithSpawner({ workspace: "/w", signal: abort.signal }, scripted.spawner);
  await client.connect();
  abort.abort();
  await waitUntil(() => scripted.fake.commands().some((c) => c.type === "shutdown"), 5_000);
  await assert.rejects(client.connect(), isNexus("ABORTED"));
});

test("production new NexusClient without test seam spawns real sidecar, negotiates protocol 1, and closes", { timeout: 120_000 }, async () => {
  const repo = makeRepo();
  const home = makeHome();
  const oldHome = process.env.HOME;
  const oldXdgConfig = process.env.XDG_CONFIG_HOME;
  let pid: number | undefined;
  try {
    // Isolate HOME for child inheritance without changing the explicit child env option.
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = `${home}/.config`;
    const client = new NexusClient({ workspace: repo, mode: "read-only", readyTimeoutMs: 60_000 });
    await client.connect();
    pid = client.hello?.pid;
    assert.equal(client.hello?.protocol, 1);
    assert.equal(typeof pid, "number");
    assert.equal(processGone(pid as number), false);
    await client.close();
    assert.equal(processGone(pid as number), true);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldXdgConfig;
    if (pid !== undefined && !processGone(pid)) process.kill(pid, "SIGKILL");
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});


test("NexusClient forwards the complete Q4 process option set to spawnSidecar", async () => {
  const scripted = scriptedSpawn(async (id, fake) => {
    await fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  const options: ConstructorParameters<typeof NexusClient>[0] = {
    workspace: "/workspace",
    endpoint: "https://inference.example/v1",
    model: "model-x",
    mode: "read-only",
    sandbox: "seatbelt",
    authoritativeVerifier: "/tools/verifier",
    deliverableFiles: ["out.txt"],
    env: { NEXUS_CHILD_SETTING: "set" },
    node: "/opt/node",
    sidecarScript: "/opt/sidecar.mjs",
    extraArgs: ["--allow-experimental-option"],
  };
  const client = createNexusClientWithSpawner(options, async (spawnOptions) => {
    assert.deepEqual(spawnOptions, {
      ...options,
      readyTimeoutMs: undefined,
      signal: spawnOptions.signal,
    });
    return scripted.spawner(spawnOptions);
  });
  await client.connect();
  await client.close();
});

test("Q4 process options reach the real sidecar child process", { timeout: 30_000 }, async () => {
  let repo: string | undefined;
  let home: string | undefined;
  let client: NexusClient | undefined;
  const priorParentOnlyValue = process.env.NEXUS_Q4_PARENT_ONLY;
  try {
    repo = makeRepo({});
    home = makeHome();
    const sidecarScript = path.join(repo, "option-capture-sidecar.mjs");
    const nodeWrapper = path.join(repo, "node-wrapper");
    const capture = path.join(repo, "captured-options.json");
    const wrapperInvoked = path.join(repo, "node-wrapper-invoked");
    fs.writeFileSync(sidecarScript, [
      'import fs from "node:fs";',
      'fs.writeFileSync(process.env.NEXUS_TEST_CAPTURE, JSON.stringify({ script: process.argv[1], args: process.argv.slice(2), setting: process.env.NEXUS_CHILD_SETTING, path: process.env.PATH, parentOnly: process.env.NEXUS_Q4_PARENT_ONLY }));',
      'const send = (event) => process.stdout.write(`${JSON.stringify({ v: 1, ...event })}\\n`);',
      'send({ type: "hello", protocol: 1, pid: process.pid, commands: [] });',
      'let pending = "";',
      'for await (const chunk of process.stdin) {',
      '  pending += chunk;',
      '  for (;;) {',
      '    const end = pending.indexOf("\\n");',
      '    if (end < 0) break;',
      '    const line = pending.slice(0, end); pending = pending.slice(end + 1);',
      '    const request = JSON.parse(line);',
      '    if (request.type === "initialize") send({ type: "initialized", id: request.id, protocol: 1, capabilities: [], experimental: [] });',
      '    if (request.type === "shutdown") process.exit(0);',
      '  }',
      '}',
    ].join("\n"));
    fs.writeFileSync(nodeWrapper, [
      "#!/bin/sh",
      'printf invoked > "$NEXUS_TEST_WRAPPER_MARKER"',
      'exec "$NEXUS_TEST_REAL_NODE" "$@"',
      "",
    ].join("\n"), { mode: 0o700 });
    process.env.NEXUS_Q4_PARENT_ONLY = "must-not-reach-child";
    const options = {
      workspace: repo,
      endpoint: "https://inference.example/v1",
      model: "model-x",
      mode: "read-only" as const,
      sandbox: "none" as const,
      authoritativeVerifier: "/tools/verify with spaces",
      deliverableFiles: ["out file.txt"],
      extraArgs: ["--allow-operator-option", "value with spaces"],
      node: nodeWrapper,
      sidecarScript,
      env: {
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        NEXUS_TEST_CAPTURE: capture,
        NEXUS_TEST_WRAPPER_MARKER: wrapperInvoked,
        NEXUS_TEST_REAL_NODE: process.execPath,
        NEXUS_CHILD_SETTING: "explicit-child-value",
      },
    };
    client = new NexusClient(options);
    await client.connect();
    assert.equal(fs.existsSync(wrapperInvoked), true, "the configured Node executable must launch the sidecar");
    const child = JSON.parse(fs.readFileSync(capture, "utf8")) as { script: string; args: string[]; setting: string; path?: string; parentOnly?: string };
    assert.equal(child.script, sidecarScript, "the configured sidecar script must be launched");
    assert.deepEqual(child.args, [
      "-w", repo,
      "-e", options.endpoint,
      "-m", options.model,
      "--mode", options.mode,
      "--authoritative-verifier", options.authoritativeVerifier,
      "--deliverable-file", options.deliverableFiles[0],
      "--sandbox", options.sandbox,
      ...options.extraArgs,
    ]);
    assert.equal(child.setting, options.env.NEXUS_CHILD_SETTING);
    assert.equal(child.path, undefined, "the explicit child environment replaces inherited host variables");
    assert.equal(child.parentOnly, undefined, "a parent-only sentinel must not leak into the child");
  } finally {
    try {
      await client?.close();
    } finally {
      if (priorParentOnlyValue === undefined) delete process.env.NEXUS_Q4_PARENT_ONLY;
      else process.env.NEXUS_Q4_PARENT_ONLY = priorParentOnlyValue;
      if (repo) fs.rmSync(repo, { recursive: true, force: true });
      if (home) fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("NexusClient rejects malformed sandbox selection before spawning", async () => {
  let spawnCalls = 0;
  const options = { workspace: "/workspace", sandbox: "automatic" } as unknown as ConstructorParameters<typeof NexusClient>[0];
  const client = createNexusClientWithSpawner(options, async () => {
    spawnCalls += 1;
    throw new Error("must not spawn");
  });
  await assert.rejects(client.connect(), (error: unknown) => error instanceof NexusClientError && error.code === "SPAWN_FAILED");
  assert.equal(spawnCalls, 0);
});

test("a child error after spawn does not imply termination", async () => {
  const scripted = scriptedSpawn(async (id, fake) => {
    await fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  }, { autoExitOnShutdown: false });
  const client = createNexusClientWithSpawner({ workspace: "/w" }, scripted.spawner);
  await client.connect();
  scripted.fake.error();
  let closed = false;
  const closing = client.close().then(() => { closed = true; });
  await tick();
  assert.equal(closed, false);
  assert.equal(scripted.fake.commands().filter(c => c.type === "shutdown").length, 1);
  await scripted.fake.exit(0);
  await closing;
  await client.close();
});

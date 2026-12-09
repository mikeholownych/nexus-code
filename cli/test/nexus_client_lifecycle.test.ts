/**
 * SDK-1 slice (i): NexusClient connect / close / dispose. The client spawns nothing until connect, negotiates
 * protocol 1 only (an unsupported range shuts the child down), and never starts a second process after the first exits.
 */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SidecarClient, SidecarClientError, type SidecarChild, type SpawnSidecarOptions } from "../src/sidecar_client.js";
import { NexusClient, NexusClientError } from "../src/nexus_client.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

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
    kill: (signal?: NodeJS.Signals) => { signals.push(signal ?? "SIGTERM"); return true; },
    once: (event: string, listener: (...args: any[]) => void) => process_.once(event, listener),
  } as unknown as SidecarChild;
  return {
    child,
    signals,
    commands: () => written.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type?: string; id?: string; protocol_min?: number; protocol_max?: number }),
    say: async (event: Record<string, unknown>) => { stdout.write(`${JSON.stringify({ v: 1, ...event })}\n`); await tick(); },
    exit: async (code: number | null, signal: NodeJS.Signals | null = null) => { process_.emit("exit", code, signal); await tick(); },
  };
}

/** A spawn stand-in that hands back an in-memory sidecar and answers `initialize` from `onInitialize`. */
function scriptedSpawn(onInitialize: (id: string) => Promise<void> | void) {
  const fake = fakeChild();
  const client = new SidecarClient(fake.child);
  let calls = 0;
  let answered = false;
  let exited = false;
  fake.child.stdin?.on("data", () => {
    const commands = fake.commands();
    const init = commands.find((command) => command.type === "initialize");
    if (init?.id && !answered) {
      answered = true;
      void onInitialize(init.id);
    }
    if (!exited && commands.some((command) => command.type === "shutdown")) {
      exited = true;
      void fake.exit(0, null);
    }
  });
  const spawn = async (_options: SpawnSidecarOptions) => {
    calls += 1;
    return client;
  };
  return { fake, spawn, calls: () => calls };
}

const isNexus = (code: string) => (error: unknown) =>
  error instanceof NexusClientError && !(error instanceof SidecarClientError) && error.code === code;

test("constructing a client does not spawn, and close before connect is a no-op", async () => {
  let calls = 0;
  const client = new NexusClient({
    workspace: "/w",
    spawn: async () => { calls += 1; throw new Error("spawned"); },
  });
  assert.equal(calls, 0);
  await client.close();
  await client[Symbol.asyncDispose]();
  assert.equal(calls, 0);
});

test("connect negotiates protocol 1 and forwards the embedder options to the spawn", async () => {
  const seen: SpawnSidecarOptions[] = [];
  const scripted = scriptedSpawn(async (id) => {
    await scripted.fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  const client = new NexusClient({
    workspace: "/repo",
    endpoint: "http://127.0.0.1:9/v1",
    model: "m",
    mode: "read-only",
    sandbox: "bwrap",
    deliverableFiles: ["out.txt"],
    env: { HOME: "/tmp/nexus-home" },
    readyTimeoutMs: 1500,
    spawn: async (options) => { seen.push(options); return scripted.spawn(options); },
  });
  await client.connect();
  assert.equal(scripted.calls(), 1);
  assert.equal(seen[0].workspace, "/repo");
  assert.equal(seen[0].endpoint, "http://127.0.0.1:9/v1");
  assert.equal(seen[0].model, "m");
  assert.equal(seen[0].mode, "read-only");
  assert.equal(seen[0].sandbox, "bwrap");
  assert.deepEqual(seen[0].deliverableFiles, ["out.txt"]);
  assert.equal(seen[0].env?.HOME, "/tmp/nexus-home");
  assert.equal(seen[0].readyTimeoutMs, 1500);
  assert.equal(seen[0].extraArgs, undefined);
  assert.equal(seen[0].node, undefined);
  assert.equal(seen[0].sidecarScript, undefined);
  assert.equal(seen[0].authoritativeVerifier, undefined);
  const init = scripted.fake.commands().find((command) => command.type === "initialize");
  assert.equal(init?.protocol_min, 1);
  assert.equal(init?.protocol_max, 1);
  await client.close();
});

test("authority options and an unsandboxed child are refused before spawn", async () => {
  let calls = 0;
  const refused = async (options: SpawnSidecarOptions) => {
    const client = new NexusClient({ ...options, spawn: async () => { calls += 1; throw new Error("spawned"); } });
    await assert.rejects(client.connect(), isNexus("SPAWN_FAILED"));
  };
  await refused({ workspace: "/w", extraArgs: ["-y"] });
  await refused({ workspace: "/w", node: "/tmp/other-node" });
  await refused({ workspace: "/w", sidecarScript: "/tmp/other-sidecar.js" });
  await refused({ workspace: "/w", authoritativeVerifier: "embedder" });
  await refused({ workspace: "/w", sandbox: "none" });
  await refused({ workspace: "/w", sandbox: "workspace-write" });
  await refused({ workspace: "/w", mode: "auto" as "review" });
  assert.equal(calls, 0);
});

test("a second connect while the first is still spawning does not start another child", async () => {
  let calls = 0;
  let release: (client: SidecarClient) => void = () => {};
  const gate = new Promise<SidecarClient>((resolve) => { release = resolve; });
  const scripted = scriptedSpawn(async (id) => {
    await scripted.fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  const client = new NexusClient({ workspace: "/w", spawn: () => { calls += 1; return gate; } });
  const pending = client.connect();
  await assert.rejects(client.connect(), isNexus("BUSY"));
  assert.equal(calls, 1);
  release(await scripted.spawn({ workspace: "/w" }));
  await pending;
  await client.close();
});

test("close while the child is still spawning shuts that child down", async () => {
  let release: (client: SidecarClient) => void = () => {};
  const gate = new Promise<SidecarClient>((resolve) => { release = resolve; });
  const scripted = scriptedSpawn(async (id) => {
    await scripted.fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  const client = new NexusClient({ workspace: "/w", spawn: () => gate });
  const pending = client.connect();
  await client.close();
  release(await scripted.spawn({ workspace: "/w" }));
  await assert.rejects(pending, isNexus("CLOSED"));
  assert.ok(scripted.fake.commands().some((command) => command.type === "shutdown"));
  assert.equal(scripted.calls(), 1);
  await assert.rejects(client.connect(), isNexus("CLOSED"));
});

test("a child that exits during initialize is not replaced", async () => {
  const scripted = scriptedSpawn(() => {});
  const client = new NexusClient({ workspace: "/w", spawn: scripted.spawn });
  const pending = client.connect();
  const rejected = assert.rejects(pending, isNexus("CHILD_EXITED"));
  await tick();
  await scripted.fake.exit(1, "SIGTERM");
  await rejected;
  await assert.rejects(client.connect(), isNexus("CHILD_EXITED"));
  assert.equal(scripted.calls(), 1);
});

test("a sidecar that never says hello becomes TIMEOUT, not a SidecarClientError", async () => {
  const client = new NexusClient({
    workspace: "/w",
    spawn: async () => { throw new SidecarClientError("TIMEOUT", "the sidecar did not say hello in time"); },
  });
  await assert.rejects(client.connect(), isNexus("TIMEOUT"));
});

test("a sidecar that fails to spawn becomes SPAWN_FAILED", async () => {
  const client = new NexusClient({
    workspace: "/w",
    spawn: async () => { throw new SidecarClientError("SPAWN_FAILED", "the sidecar did not start"); },
  });
  await assert.rejects(client.connect(), isNexus("SPAWN_FAILED"));
});

test("an unsupported protocol shuts the child down and rejects PROTOCOL_ERROR", async () => {
  const scripted = scriptedSpawn(async (id) => {
    await scripted.fake.say({ type: "error", id, code: "UNSUPPORTED_PROTOCOL", message: "no common version" });
  });
  const client = new NexusClient({ workspace: "/w", spawn: scripted.spawn });
  await assert.rejects(client.connect(), isNexus("PROTOCOL_ERROR"));
  assert.equal(scripted.calls(), 1);
  assert.ok(scripted.fake.commands().some((command) => command.type === "shutdown"), "the child is shut down");
  await client.close();
  assert.equal(scripted.calls(), 1, "a failed connect does not start another sidecar");
});

test("an initialized protocol outside 1 is refused and the child is shut down", async () => {
  const scripted = scriptedSpawn(async (id) => {
    await scripted.fake.say({ type: "initialized", id, protocol: 2, capabilities: [], experimental: [] });
  });
  const client = new NexusClient({ workspace: "/w", spawn: scripted.spawn });
  await assert.rejects(client.connect(), isNexus("PROTOCOL_ERROR"));
  assert.ok(scripted.fake.commands().some((command) => command.type === "shutdown"));
});

test("after the child exits, connect does not start another process", async () => {
  const scripted = scriptedSpawn(async (id) => {
    await scripted.fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  const client = new NexusClient({ workspace: "/w", spawn: scripted.spawn });
  await client.connect();
  await scripted.fake.exit(1, "SIGTERM");
  await assert.rejects(client.connect(), isNexus("CHILD_EXITED"));
  assert.equal(scripted.calls(), 1);
  await client.close();
  await client.close();
  assert.equal(scripted.calls(), 1);
});

test("close and dispose shut the child down once", async () => {
  const scripted = scriptedSpawn(async (id) => {
    await scripted.fake.say({ type: "initialized", id, protocol: 1, capabilities: [], experimental: [] });
  });
  const client = new NexusClient({ workspace: "/w", spawn: scripted.spawn });
  await client.connect();
  await client.close();
  await client[Symbol.asyncDispose]();
  const shutdowns = scripted.fake.commands().filter((command) => command.type === "shutdown");
  assert.equal(shutdowns.length, 1);
  assert.equal(scripted.calls(), 1);
});

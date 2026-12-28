import "./helpers/leak_guard.js";
import "./helpers/throwaway_home.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once, type EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { CORE_PROTOCOL_VERSION, RustCoreBridge } from "../src/tools.js";
import { getBuildIdentity } from "../src/build_identity.js";
import { isAlive, signalIfAlive } from "./helpers/expected_errors.js";

let root = "";
let workspace = "";
let fakeCore = "";
let starts = "";

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rpc-timeout-"));
  workspace = path.join(root, "workspace");
  fakeCore = path.join(root, "harness-core");
  starts = path.join(root, "starts.log");
  fs.mkdirSync(workspace);
  const version = getBuildIdentity().version;
  fs.writeFileSync(fakeCore, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
fs.appendFileSync(${JSON.stringify(starts)}, String(process.pid) + "\\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.method === "hello") {
    process.stdout.write(JSON.stringify({ id: request.id, result: { version: ${JSON.stringify(version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false } }) + "\\n");
  }
});
input.on("close", () => setTimeout(() => process.exit(0), 1000));
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 1000));
`, { mode: 0o755 });
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

test("oversized UTF-8 requests are refused before reaching the worker", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const worker = path.join(root, "size-worker");
  const received = path.join(root, "size-received");
  fs.writeFileSync(worker, `#!/usr/bin/env node
const fs = require("node:fs");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(received)}, request.method + "\\n");
  const result = request.method === "hello"
    ? { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false }
    : "ok";
  process.stdout.write(JSON.stringify({ id: request.id, result }) + "\\n");
});
`, { mode: 0o755 });
  const bridge = new RustCoreBridge(workspace, "bash", worker, false, false, false);
  try {
    await bridge.ensureHandshake((bridge as any).channels.primary);
    const processBefore = (bridge as any).channels.primary.process;
    const rejected = await (bridge as any).executeViaRpc("write_file", { path: "large.txt", content: "é".repeat(8 * 1024 * 1024) });
    assert.equal(rejected.success, false);
    assert.match(rejected.error, /not started.*byte limit/);
    assert.notEqual(rejected.outcomeUnknown, true);
    assert.equal((bridge as any).channels.primary.process, processBefore);
    const next = await (bridge as any).executeViaRpc("read_file", { path: "small.txt" });
    assert.equal(next.success, true);
    assert.deepEqual(fs.readFileSync(received, "utf8").trim().split("\n"), ["hello", "read_file"]);
  } finally {
    await bridge.shutdown();
  }
});

test("overlapping background cleanup requests run a subsequent sweep", async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  const worker = {};
  Object.defineProperty(bridge, "rpcProcess", { get: () => worker });
  const completions: Array<(value: unknown) => void> = [];
  Object.defineProperty(bridge, "executeViaRpc", {
    value: (method: string) => {
      assert.equal(method, "end_background");
      return new Promise((resolve) => completions.push(resolve));
    },
  });
  const first = bridge.endBackground();
  const second = bridge.endBackground();
  const third = bridge.endBackground();
  try {
    assert.equal(completions.length, 1);
    completions[0]({ success: true, output: '{"ended":1}' });
    await Promise.resolve();
    assert.equal(completions.length, 2);
    completions[1]({ success: true, output: '{"ended":2}' });
    assert.deepEqual(await Promise.all([first, second, third]), [3, 3, 3]);
  } finally {
    Reflect.deleteProperty(bridge, "rpcProcess");
    await bridge.shutdown();
  }
});

test("repeated stderr bursts cannot stall worker replies", { skip: process.platform === "win32", timeout: 20_000 }, async () => {
  const noisy = path.join(root, "noisy-worker");
  fs.writeFileSync(noisy, `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  const result = method === "hello"
    ? { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION} }
    : "ok";
  process.stderr.write("x".repeat(1024 * 1024), () => console.log(JSON.stringify({ id, result })));
});
`, { mode: 0o755 });
  const bridge = new RustCoreBridge(workspace, "bash", noisy);
  try {
    for (let i = 0; i < 3; i++) {
      const reply = await bridge.executeTool("read_file", { path: "file.txt", timeout_secs: 1 });
      assert.equal(reply.success, true, reply.error);
      assert.equal(reply.output, "ok");
    }
  } finally {
    await bridge.shutdown();
  }
});

test("an unanswered RPC retires its worker and does not leave pending calls behind", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  try {
    const channel = (bridge as any).channels.primary;
    const hello = await (bridge as any).executeViaRpc("hello", {});
    assert.equal(hello.success, true);
    const worker = channel.process;
    assert.ok(worker);
    const exited = once(worker, "exit");

    const pending = Promise.all([
      (bridge as any).executeViaRpc("read_file", { path: "first.txt", timeout_secs: 1 }),
      (bridge as any).executeViaRpc("read_file", { path: "second.txt", timeout_secs: 1 }),
    ]);
    const results = await pending;

    assert.equal(results[0].success, false);
    assert.equal(results[0].timedOut, true);
    assert.equal(results[0].outcomeUnknown, true);
    assert.equal(results[1].success, false);
    assert.equal(results[1].outcomeUnknown, true, "other in-flight calls must be settled as unknown when their worker is retired");
    assert.equal(channel.retiring, worker, "the worker must enter shutdown instead of continuing the timed-out work");

    const whileStopping = await (bridge as any).executeViaRpc("read_file", { path: "third.txt", timeout_secs: 1 });
    assert.equal(whileStopping.success, false);
    assert.match(whileStopping.error, /not started/);
    assert.equal(channel.process, worker, "the retiring worker is not replaced before it exits");
    assert.equal(fs.readFileSync(starts, "utf8").trim().split("\n").length, 1, "no second worker starts during shutdown");

    const [code, signal] = await exited;
    assert.equal(code, 0);
    assert.equal(signal, null);
    assert.equal(channel.process, null);
    assert.equal(channel.pending.size, 0);
    const restarted = await (bridge as any).executeViaRpc("hello", {});
    assert.equal(restarted.success, true, "the bridge can start a new worker after the old process has exited");
    assert.notEqual(channel.process, worker);
    assert.equal(fs.readFileSync(starts, "utf8").trim().split("\n").length, 2);
  } finally {
    bridge.shutdown();
  }
});

test("changed Git settings do not start a second worker beside one that is shutting down", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  // Retired before the next request, and while it is asked for its services.
  for (const when of ["before", "during"]) {
    const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
    const channel = (bridge as any).channels.primary;
    try {
      await bridge.ensureHandshake(channel);
      const worker = channel.process;
      const retire = () => (bridge as any).retireRpcWorker(channel, worker, "timed out");
      channel.gitSettings = "settings that changed since";
      if (when === "before") retire();
      const request = (bridge as any).executeViaRpc("run_command", { command: "true" });
      if (when === "during") {
        while (channel.pending.size === 0) await new Promise((resolve) => setImmediate(resolve));
        retire();
      }
      const refused = await request;
      assert.equal(refused.success, false);
      assert.match(refused.error, /not started.*shutting down/);
      assert.equal(channel.process, worker, when);
    } finally {
      await bridge.shutdown();
    }
  }
});

test("a request that arrives while the worker is replaced waits, even when the settings are as before again", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const slow = path.join(root, "slow-worker");
  fs.writeFileSync(slow, `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  const result = method === "hello" ? { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false }
    : method === "list_services" ? [] : "ok";
  setTimeout(() => console.log(JSON.stringify({ id, result })), { hello: 0, list_services: 200 }[method] ?? 600);
});
`, { mode: 0o755 });
  const bridge = new RustCoreBridge(workspace, "bash", slow, false, false, false);
  const channel = (bridge as any).channels.primary;
  try {
    await bridge.ensureHandshake(channel);
    const settings = channel.gitSettings;
    channel.gitSettings = "settings that changed since";
    const first = (bridge as any).executeViaRpc("run_command", { command: "true" });
    channel.gitSettings = settings;
    const second = (bridge as any).executeViaRpc("run_command", { command: "true" });
    for (const result of await Promise.all([first, second])) assert.equal(result.success, true, result.error);
  } finally {
    await bridge.shutdown();
  }
});

test("a cancelled turn stops waiting for the replacement and leaves it to the other requests", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  const channel = (bridge as any).channels.primary;
  let finish!: () => void;
  const replacing = new Promise<void>((resolve) => { finish = resolve; });
  const launch = Reflect.get(bridge, "ensureRpcDaemon") as (...args: unknown[]) => unknown;
  let launches = 0;
  Object.defineProperty(bridge, "ensureRpcDaemon", { value: (...args: unknown[]) => { launches++; return launch.apply(bridge, args); } });
  try {
    channel.replacing = replacing;
    const controller = new AbortController();
    bridge.setTurnSignal(controller.signal);
    const waiting = (bridge as any).executeViaRpc("run_command", { command: "true" });
    controller.abort();
    const result = await waiting;
    assert.equal(result.cancelled, true);
    assert.match(result.error, /not started: the turn was cancelled/);
    assert.equal(launches, 0, "a cancelled request starts no worker");
    assert.equal(channel.replacing, replacing, "the shared replacement goes on");
  } finally {
    finish();
    await bridge.shutdown();
  }
});

test("a worker that does not list its services in time is reported as such", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  const channel = (bridge as any).channels.primary;
  try {
    await bridge.ensureHandshake(channel);
    channel.gitSettings = "settings that changed since";
    const request = (bridge as any).executeViaRpc("run_command", { command: "true" });
    while (channel.pending.size === 0) await new Promise((resolve) => setImmediate(resolve));
    (bridge as any).retireRpcWorker(channel, channel.process, "timed out");
    await request;
    const notes = Reflect.get(bridge, "sandboxNotes") as string[];
    assert.equal(notes.length, 1);
    assert.match(notes[0], /did not answer.*services started in it ended/);
    assert.doesNotMatch(notes[0], /started again/);
  } finally {
    await bridge.shutdown();
  }
});

test("a retiring worker only runs cleanup callbacks owned by its own launch", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  const cleaned: string[] = [];
  const workerScript = `
const readline = require("node:readline");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "hello") process.stdout.write(JSON.stringify({ id: request.id, result: { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false } }) + "\\n");
});
input.on("close", () => setTimeout(() => process.exit(0), 1500));
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 1500));
`;
  const launches = ["A", "B"].map((name) => ({
    command: process.execPath,
    args: ["-e", workerScript],
    sandboxed: true,
    engine: "seatbelt",
    cleanup: () => cleaned.push(name),
  }));
  Object.defineProperty(bridge, "workerLaunch", { value: () => launches.shift() });
  const channels = Reflect.get(bridge, "channels") as { primary: { process: EventEmitter | null } };
  const channel = channels.primary;
  const executeViaRpc = Reflect.get(bridge, "executeViaRpc") as (method: string, args: Record<string, unknown>) => Promise<{ success: boolean }>;
  try {
    assert.equal((await executeViaRpc.call(bridge, "hello", {})).success, true);
    const retiringWorker = channel.process;
    assert.ok(retiringWorker);
    const oldClose = once(retiringWorker, "close");
    const cleanupChannel = Reflect.get(bridge, "cleanupChannel") as (channel: unknown) => void;
    cleanupChannel.call(bridge, channel);
    assert.equal((await executeViaRpc.call(bridge, "hello", {})).success, true);
    await oldClose;
    assert.deepEqual(cleaned, ["A"], "the old close handler cannot clean up the replacement worker");
  } finally {
    await bridge.shutdown();
  }
});

test("a workspace side effect followed by worker exit before the RPC reply is reported as unknown", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const effectPath = path.join(workspace, "rpc-effect-before-lost-ack.txt");
  const lostAckCore = path.join(root, "lost-ack-core");
  fs.writeFileSync(lostAckCore, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.method === "hello") {
    process.stdout.write(JSON.stringify({ id: request.id, result: { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false } }) + "\\n");
  } else if (request.method === "write_file") {
    fs.writeFileSync(${JSON.stringify(effectPath)}, request.params.content);
    process.exit(23);
  }
});
`, { mode: 0o755 });

  const bridge = new RustCoreBridge(workspace, "bash", lostAckCore, false, false, false);
  try {
    const result = await (bridge as any).executeViaRpc("write_file", {
      path: path.basename(effectPath),
      content: "effect completed before acknowledgement was lost\n",
    });

    assert.equal(fs.readFileSync(effectPath, "utf8"), "effect completed before acknowledgement was lost\n");
    assert.equal(result.success, false, "the lost reply is not a successful RPC result");
    assert.equal(result.outcomeUnknown, true, "a side effect may have happened before the worker exited");
    assert.match(result.error, /RPC daemon disconnected/i);
  } finally {
    bridge.shutdown();
  }
});

test("a per-tool deadline retires a hung RPC worker and reports its outcome as unknown", { skip: process.platform === "win32", timeout: 12_000 }, async () => {
  const name = "NEXUS_TOOL_TIMEOUT_SECS_READ_FILE";
  const saved = process.env[name];
  process.env[name] = "1";
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  try {
    const channel = (bridge as any).channels.primary;
    const result = await (bridge as any).executeViaRpc("read_file", { path: "per-tool-deadline.txt" });
    assert.equal(result.success, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.outcomeUnknown, true);
    assert.match(result.error, /timed out after 6s/);

    const worker = channel.retiring;
    assert.ok(worker, "a timed-out worker must be retired rather than reused");
    const exited = once(worker, "exit");
    await exited;
    assert.equal(channel.process, null);
    assert.equal(channel.pending.size, 0);
  } finally {
    bridge.shutdown();
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
});

test("cancelling a non-command RPC stops the worker and marks its result unknown", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  try {
    const channel = (bridge as any).channels.primary;
    await bridge.ensureHandshake(channel);
    const worker = channel.process;
    assert.ok(worker);
    const exited = once(worker, "exit");
    const startsBefore = fs.readFileSync(starts, "utf8").trim().split("\n").length;
    const controller = new AbortController();
    bridge.setTurnSignal(controller.signal);
    const request = (bridge as any).executeViaRpc("read_file", { path: "cancelled.txt" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    const result = await request;
    assert.equal(result.success, false);
    assert.equal(result.cancelled, true);
    assert.equal(result.outcomeUnknown, true);
    assert.equal(channel.retiring, worker);
    const notStarted = await (bridge as any).executeViaRpc("read_file", { path: "after-cancel.txt" });
    assert.equal(notStarted.success, false);
    assert.match(notStarted.error, /not started/);
    assert.equal(fs.readFileSync(starts, "utf8").trim().split("\n").length, startsBefore);
    await exited;
    assert.equal(channel.process, null);
    assert.equal(channel.pending.size, 0);
  } finally {
    bridge.shutdown();
  }
});

test("an unconfirmed command cancellation retires the worker after the confirmation bound", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  try {
    const channel = (bridge as any).channels.primary;
    await bridge.ensureHandshake(channel);
    const worker = channel.process;
    assert.ok(worker);
    const exited = once(worker, "exit");
    const startsBefore = fs.readFileSync(starts, "utf8").trim().split("\n").length;
    const controller = new AbortController();
    bridge.setTurnSignal(controller.signal);
    const request = (bridge as any).executeViaRpc("run_command", { command: "sleep 60", timeout_secs: 60 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    const result = await request;
    assert.equal(result.success, false);
    assert.equal(result.cancelled, true);
    assert.equal(result.outcomeUnknown, true);
    assert.equal(channel.retiring, worker);
    assert.equal(fs.readFileSync(starts, "utf8").trim().split("\n").length, startsBefore);
    await exited;
    assert.equal(channel.process, null);
    assert.equal(channel.pending.size, 0);
  } finally {
    bridge.shutdown();
  }
});

test("a worker that ignores graceful shutdown is force-killed after the bounded grace period", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const stuckCore = path.join(root, "stuck-core");
  fs.writeFileSync(stuckCore, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
fs.appendFileSync(${JSON.stringify(starts)}, String(process.pid) + "\\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.method === "hello") {
    process.stdout.write(JSON.stringify({ id: request.id, result: { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false } }) + "\\n");
  }
});
input.on("close", () => setInterval(() => {}, 1000));
`, { mode: 0o755 });
  const bridge = new RustCoreBridge(workspace, "bash", stuckCore, false, false, false);
  try {
    const channel = (bridge as any).channels.primary;
    const hello = await (bridge as any).executeViaRpc("hello", {});
    assert.equal(hello.success, true);
    const worker = channel.process;
    assert.ok(worker);
    // Observe the channel during exit itself: the stdio close event may follow on a later tick.
    const exited = once(worker, "exit");
    const channelAtExit = new Promise((resolve) => worker.once("exit", () => resolve(channel.process)));
    const result = await (bridge as any).executeViaRpc("read_file", { path: "stuck.txt", timeout_secs: 1 });
    assert.equal(result.timedOut, true);
    assert.equal(result.outcomeUnknown, true);
    assert.equal(channel.retiring, worker);
    const [code, signal] = await exited;
    assert.equal(code, null);
    assert.equal(signal, "SIGKILL");
    assert.equal(await channelAtExit, null, "the retired worker must release its channel when it exits");
    assert.equal(channel.process, null);
    assert.equal(channel.pending.size, 0);
  } finally {
    bridge.shutdown();
  }
});

test("worker shutdown grace allows Rust-style command cleanup to finish", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const cleanupMarker = path.join(root, "worker-cleanup-complete");
  const cleanupWorker = path.join(root, "cleanup-worker");
  fs.writeFileSync(cleanupWorker, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "hello") process.stdout.write(JSON.stringify({ id: request.id, result: { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false } }) + "\\n");
});
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(cleanupMarker)}, "complete");
    process.exit(0);
  }, 1500);
}
input.on("close", shutdown);
process.on("SIGTERM", shutdown);
`, { mode: 0o755 });
  const bridge = new RustCoreBridge(workspace, "bash", cleanupWorker, false, false, false);
  try {
    const hello = await (bridge as any).executeViaRpc("hello", {});
    assert.equal(hello.success, true);
    bridge.shutdown();
    for (let attempt = 0; attempt < 40 && !fs.existsSync(cleanupMarker); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(fs.existsSync(cleanupMarker), true, "the bridge must leave time for the worker's bounded command cleanup");
  } finally {
    bridge.shutdown();
  }
});

test("retiring a worker also kills a SIGTERM-ignoring process it started", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  const childPidFile = path.join(root, "worker-child.pid");
  const descendantCore = path.join(root, "descendant-core");
  fs.writeFileSync(descendantCore, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "hello") {
    const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
    process.stdout.write(JSON.stringify({ id: request.id, result: { version: ${JSON.stringify(getBuildIdentity().version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false } }) + "\\n");
  }
});
input.on("close", () => setInterval(() => {}, 1000));
process.on("SIGTERM", () => {});
`, { mode: 0o755 });
  const bridge = new RustCoreBridge(workspace, "bash", descendantCore, false, false, false);
  let descendantPid: number | undefined;
  try {
    const channel = (bridge as any).channels.primary;
    const hello = await (bridge as any).executeViaRpc("hello", {});
    assert.equal(hello.success, true);
    descendantPid = Number(fs.readFileSync(childPidFile, "utf8"));
    assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);
    const worker = channel.process;
    assert.ok(worker);
    const exited = once(worker, "exit");
    const result = await (bridge as any).executeViaRpc("read_file", { path: "stuck.txt", timeout_secs: 1 });
    assert.equal(result.timedOut, true);
    await exited;

    let descendantAlive = true;
    for (let attempt = 0; attempt < 40; attempt++) {
      if (!isAlive(descendantPid!)) { descendantAlive = false; break; }
        const state = spawnSync("ps", ["-o", "stat=", "-p", String(descendantPid)], { encoding: "utf8" }).stdout.trim();
        if (state.startsWith("Z")) { descendantAlive = false; break; }

      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(descendantAlive, false, "the child started by the retired worker must not survive its process-group kill");
  } finally {
    bridge.shutdown();
    if (descendantPid) {
      signalIfAlive(descendantPid, "SIGKILL");
    }
  }
});

test("a FIFO filesystem RPC is refused without retiring its Rust worker", { skip: process.platform === "win32", timeout: 20_000 }, async () => {
  const fifo = path.join(workspace, "blocked.fifo");
  const created = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
  assert.equal(created.status, 0, `mkfifo failed: ${created.stderr}`);
  fs.writeFileSync(path.join(workspace, "after.txt"), "ready\n");

  const bridge = new RustCoreBridge(workspace, "bash", undefined, false, false, false);
  try {
    const channel = (bridge as any).channels.primary;
    const result = await (bridge as any).executeViaRpc("read_file", { path: "blocked.fifo", timeout_secs: 1 });
    assert.equal(result.success, false);
    assert.match(result.error, /regular file/);
    assert.notEqual(result.timedOut, true, "a FIFO is refused before the RPC deadline");
    assert.notEqual(result.outcomeUnknown, true);
    const worker = channel.process;
    assert.ok(worker, "the worker remains running after refusing the FIFO");
    assert.equal(channel.retiring, null);
    assert.equal(channel.pending.size, 0);

    const recovered = await (bridge as any).executeViaRpc("read_file", { path: "after.txt" });
    assert.equal(recovered.success, true, recovered.error);
    assert.equal(channel.process, worker, "the existing worker remains usable after FIFO refusal");
    assert.equal(JSON.parse(recovered.output).content, "    1 | ready\n");
  } finally {
    bridge.shutdown();
  }
});

test("client admission bounds outstanding requests before sending more", { timeout: 15_000 }, async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  const pending: Promise<unknown>[] = [];
  try {
    for (let i = 0; i < 32; i++) {
      pending.push((bridge as any).executeViaRpc("read_file", { path: "example" }, { ignoreTurnSignal: true }));
    }
    const channel = (bridge as any).channels.primary;
    const deadline = Date.now() + 5000;
    while (channel.pending.size < 32 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(channel.pending.size, 32);
    const refused = await (bridge as any).executeViaRpc("read_file", { path: "example" }, { ignoreTurnSignal: true });
    assert.equal(refused.success, false);
    assert.match(refused.error, /not started|client busy/);
    assert.equal(channel.pending.size, 32);
  } finally {
    bridge.shutdown();
    await Promise.allSettled(pending);
  }
});

test("shutdown does not restart a worker for a queued background sweep", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const bridge = new RustCoreBridge(workspace, "bash", fakeCore, false, false, false);
  try {
    const channel = (bridge as any).channels.primary;
    await bridge.ensureHandshake(channel);
    const worker = channel.process;
    const exited = once(worker, "exit");
    const startsBefore = fs.readFileSync(starts, "utf8");
    const first = bridge.endBackground();
    const second = bridge.endBackground();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(channel.pending.size, 1);
    await bridge.shutdown();
    assert.deepEqual(await Promise.all([first, second]), [0, 0]);
    await exited;
    assert.equal(channel.process, null);
    assert.equal(fs.readFileSync(starts, "utf8"), startsBefore);
  } finally {
    await bridge.shutdown();
  }
});

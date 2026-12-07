import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { RustCoreBridge, resolveCoreBinary } from "../src/tools.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${path.basename(file)}`);
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await delay(10);
    } catch (error: any) {
      if (error?.code === "ESRCH") return;
      throw error;
    }
  }
  throw new Error(`Timed out waiting for Rust worker ${pid} to exit`);
}

test("a real Rust RPC side effect with its acknowledgement withheld remains unknown", {
  skip: process.platform === "win32",
  timeout: 15_000,
}, async () => {
  const realCore = resolveCoreBinary();
  assert.ok(realCore && fs.existsSync(realCore), "the worktree's built harness-core is required");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-real-rpc-lost-ack-"));
  const workspace = path.join(root, "workspace");
  const proxy = path.join(root, "withhold-write-ack");
  const ready = path.join(root, "write-response-ready");
  const workerPid = path.join(root, "worker.pid");
  const effect = path.join(workspace, "effect.txt");
  fs.mkdirSync(workspace);
  fs.writeFileSync(proxy, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const child = spawn(${JSON.stringify(realCore)}, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] });
fs.writeFileSync(${JSON.stringify(workerPid)}, String(child.pid));
const methods = new Map();
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  try {
    const request = JSON.parse(line);
    methods.set(String(request.id), request.method);
  } catch {}
  child.stdin.write(line + "\\n");
});
input.on("close", () => child.stdin.end());
let buffer = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const response = JSON.parse(line);
      const method = methods.get(String(response.id));
      methods.delete(String(response.id));
      if (method === "write_file") {
        fs.writeFileSync(${JSON.stringify(ready)}, "Rust response received after the file mutation\\n");
        continue;
      }
    } catch {}
    process.stdout.write(line + "\\n");
  }
});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("error", (error) => { console.error(error); process.exitCode = 1; });
child.on("close", (code) => process.exit(code ?? 0));
`, { mode: 0o755 });

  const bridge = new RustCoreBridge(workspace, "bash", proxy, false, false, false);
  const controller = new AbortController();
  bridge.setTurnSignal(controller.signal);
  try {
    const channel = (bridge as any).channels.primary;
    const pending = (bridge as any).executeViaRpc("write_file", {
      path: "effect.txt",
      content: "the real Rust worker completed this mutation before the acknowledgement was lost\n",
    });

    await waitForFile(ready, 8_000);
    assert.equal(fs.readFileSync(effect, "utf8"), "the real Rust worker completed this mutation before the acknowledgement was lost\n");

    const worker = channel.process;
    assert.ok(worker, "the RPC proxy must still be alive while holding the response");
    const exited = once(worker, "exit");
    controller.abort();

    const result = await pending;
    assert.equal(result.success, false);
    assert.equal(result.cancelled, true);
    assert.equal(result.outcomeUnknown, true);
    assert.match(result.error, /result unknown/i);

    const [code, signal] = await exited;
    assert.equal(code, 0);
    assert.equal(signal, null);
    assert.equal(channel.process, null);
    assert.equal(channel.pending.size, 0);
    const pid = Number(fs.readFileSync(workerPid, "utf8"));
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the real Rust child must not outlive the retired RPC worker");
  } finally {
    await bridge.shutdown();
    if (fs.existsSync(workerPid)) {
      const pid = Number(fs.readFileSync(workerPid, "utf8"));
      if (Number.isInteger(pid) && pid > 0) await waitForProcessExit(pid, 3_000);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

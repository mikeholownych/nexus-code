import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { RustCoreBridge } from "../src/tools.js";

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-tool-deadline-"));

function bridgeWithHangingFallback(workspace: string): RustCoreBridge {
  const bridge = new RustCoreBridge(workspace, "bash");
  const internal = bridge as any;
  internal.executeViaRpc = async () => null;
  const pidFile = JSON.stringify(path.join(workspace, "worker-pids.json"));
  const script = [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { stdio: 'ignore' });",
    `fs.writeFileSync(${pidFile}, JSON.stringify([process.pid, child.pid]));`,
    "process.on('SIGTERM', () => {});",
    "setInterval(() => {}, 1000);",
  ].join(" ");
  internal.workerLaunch = () => ({ command: process.execPath, args: ["-e", script], sandboxed: false, engine: "none" });
  return bridge;
}

async function waitForProcessExit(pid: number): Promise<boolean> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      if (process.platform === "linux") {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        if (stat.split(" ")[2] === "Z") return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    } catch (err: any) {
      // The process may exit after kill(pid, 0) succeeds but before Linux opens /proc/<pid>/stat.
      if (err?.code === "ESRCH" || err?.code === "ENOENT") return true;
      throw err;
    }
  }
  return false;
}

async function waitForWorkerPids(pidFile: string): Promise<number[]> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(fs.readFileSync(pidFile, "utf8")) as number[];
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error("fallback worker should have started");
}

test("one-shot worker fallback is cancelled with its process group and reports unknown outcome", async () => {
  const workspace = tempDir();
  const bridge = bridgeWithHangingFallback(workspace);
  const controller = new AbortController();
  bridge.setTurnSignal(controller.signal);
  const started = Date.now();
  const execution = bridge.executeTool("read_file", { path: "missing.txt" });
  try {
    const pids = await waitForWorkerPids(path.join(workspace, "worker-pids.json"));
    controller.abort();
    const result = await execution;
    assert.equal(result.success, false);
    assert.equal(result.cancelled, true);
    assert.equal(result.outcomeUnknown, true);
    assert.match(result.error ?? "", /cancelled/);
    assert.ok(Date.now() - started < 3000, "fallback must return promptly after turn cancellation");
    for (const pid of (process.platform === "win32" ? pids.slice(0, 1) : pids)) {
      assert.equal(await waitForProcessExit(pid), true, `fallback process ${pid} must not survive cancellation`);
    }
  } finally {
    controller.abort();
    await execution;
    await bridge.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("one-shot worker fallback applies the per-call deadline and reports unknown outcome", async () => {
  const workspace = tempDir();
  const bridge = bridgeWithHangingFallback(workspace);
  const started = Date.now();
  try {
    const result = await bridge.executeTool("run_command", { command: "sleep 30", timeout_secs: 1 });
    assert.equal(result.success, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.outcomeUnknown, true);
    assert.match(result.error ?? "", /deadline/);
    assert.ok(Date.now() - started < 7000, "fallback must stop at the bridge deadline plus kill grace");
    const pids = JSON.parse(fs.readFileSync(path.join(workspace, "worker-pids.json"), "utf8")) as number[];
    for (const pid of (process.platform === "win32" ? pids.slice(0, 1) : pids)) {
      assert.equal(await waitForProcessExit(pid), true, `timed-out fallback process ${pid} must not survive its deadline`);
    }
  } finally {
    bridge.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("one-shot worker fallback preserves tool output beyond the read-only shell cap", async () => {
  const workspace = tempDir();
  const bridge = new RustCoreBridge(workspace, "bash");
  const output = "x".repeat(40_000);
  const internal = bridge as any;
  internal.executeViaRpc = async () => null;
  internal.workerLaunch = () => ({
    command: process.execPath,
    args: ["-e", `process.stdout.write(${JSON.stringify(output)})`],
    sandboxed: false,
    engine: "none",
  });
  try {
    const result = await bridge.executeTool("read_file", { path: "large.txt" });
    assert.equal(result.success, true);
    assert.equal(result.output, output);
  } finally {
    bridge.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("bridge shutdown cancels and awaits a one-shot worker process group", async () => {
  const workspace = tempDir();
  const bridge = bridgeWithHangingFallback(workspace);
  const controller = new AbortController();
  bridge.setTurnSignal(controller.signal);
  const pidFile = path.join(workspace, "worker-pids.json");
  const execution = bridge.executeTool("read_file", { path: "missing.txt" });
  try {
    const deadline = Date.now() + 2000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fs.existsSync(pidFile), true, "fallback worker should have started");

    await bridge.shutdown();
    const completed = await Promise.race([
      execution.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    assert.equal(completed, true, "shutdown must wait for fallback cancellation and process cleanup");
    const result = await execution;
    assert.equal(result.cancelled, true);
    assert.equal(result.outcomeUnknown, true);
    const pids = JSON.parse(fs.readFileSync(pidFile, "utf8")) as number[];
    for (const pid of (process.platform === "win32" ? pids.slice(0, 1) : pids)) {
      assert.equal(await waitForProcessExit(pid), true, `shutdown fallback process ${pid} must not survive`);
    }
  } finally {
    controller.abort();
    await execution;
    await bridge.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

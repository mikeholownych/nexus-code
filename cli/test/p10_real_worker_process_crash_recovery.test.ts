import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AutonomousAgent } from "../src/agent.js";
import { parseAnswers } from "../src/core/needs_input.js";
import { resolveCoreBinary } from "../src/tools.js";
import { makeRepo, startGateway } from "./helpers/fixtures.js";
import { trackResource } from "./helpers/leak_guard.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(description: string, check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(`timed out waiting for ${description}`);
}

test("a CLI process crash after a real Rust write survives restart as unknown and requires explicit retry approval", { timeout: 60_000 }, async () => {
  const realCore = resolveCoreBinary();
  assert.ok(realCore && fs.existsSync(realCore), "the release-built harness-core is required");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-p10-real-worker-process-crash-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const previous = { home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");

  const repo = makeRepo({ "README.md": "base\n" });
  const taskIdFile = path.join(root, "task-id.txt");
  const effectPath = path.join(repo, "real-worker-effect.txt");
  const responseLog = path.join(root, "worker-write-responses.log");
  const proxyPidFile = path.join(root, "proxy-pids.log");
  const workerPidFile = path.join(root, "worker-pids.log");
  const proxyExitFile = path.join(root, "proxy-exits.log");
  const workerExitFile = path.join(root, "worker-exits.jsonl");
  const effectSeen = path.join(root, "effect-before-ack-marker");
  const proxy = path.join(root, "real-worker-rpc-proxy");
  let child: ChildProcess | undefined;
  let resumed: AutonomousAgent | undefined;
  let childOutput = "";
  let taskId: string | undefined;

  fs.writeFileSync(proxy, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const child = spawn(${JSON.stringify(realCore)}, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] });
fs.appendFileSync(${JSON.stringify(proxyPidFile)}, String(process.pid) + "\\n");
fs.appendFileSync(${JSON.stringify(workerPidFile)}, String(child.pid) + "\\n");
const methods = new Map();
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  try { const request = JSON.parse(line); methods.set(String(request.id), request.method); } catch {}
  child.stdin.write(line + "\\n");
});
input.on("close", () => child.stdin.end());
process.on("SIGTERM", () => child.kill("SIGTERM"));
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
        fs.appendFileSync(${JSON.stringify(responseLog)}, "write_file response\\n");
        if (!fs.existsSync(${JSON.stringify(effectSeen)})) {
          fs.writeFileSync(${JSON.stringify(effectSeen)}, "real Rust worker responded after the file mutation\\n");
          continue;
        }
      }
    } catch {}
    process.stdout.write(line + "\\n");
  }
});
child.on("error", (error) => { console.error(error); process.exitCode = 1; });
child.on("close", (code, signal) => {
  fs.appendFileSync(${JSON.stringify(workerExitFile)}, JSON.stringify({ pid: child.pid, code, signal }) + "\\n");
  process.exit(code ?? (signal ? 23 : 0));
});
process.on("exit", () => fs.appendFileSync(${JSON.stringify(proxyExitFile)}, String(process.pid) + "\\n"));
`, { mode: 0o755 });

  const gateway = await startGateway((requestNumber) => ({
    kind: "tools",
    calls: [...(requestNumber > 1 ? [{ name: "read_file", args: { path: "real-worker-effect.txt" } }] : []), { name: "write_file", id: `real-worker-write-${requestNumber}`, args: { path: "real-worker-effect.txt", content: "effect occurred before the lost acknowledgement\n", overwrite: true } }],
  }));

  try {
    const childScript = `
      import fs from "node:fs";
      import { AutonomousAgent } from "./src/agent.ts";
      const agent = new AutonomousAgent({ endpoint: process.env.TEST_GATEWAY, model: "m", maxSteps: 1, temperature: 0, workspace: process.env.TEST_WORKSPACE, shell: "bash", approvalMode: "auto", fullAccess: true, coreBinaryPath: process.env.TEST_CORE_PROXY }, 0, undefined, { durable: true });
      agent.ui = new Proxy({}, { get: () => () => {} });
      fs.writeFileSync(process.env.TEST_TASK_ID_FILE, agent.getTaskId());
      await agent.runTurn("Write the file once and report the result.");
      process.exit(0);
    `;
    const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
      cwd: cliRoot,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        ...(process.env.NEXUS_CORE_BIN ? { NEXUS_CORE_BIN: process.env.NEXUS_CORE_BIN } : {}),
        TEST_GATEWAY: gateway.url,
        TEST_WORKSPACE: repo,
        TEST_TASK_ID_FILE: taskIdFile,
        TEST_CORE_PROXY: proxy,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackResource("child process", `real-worker crash fixture CLI pid ${child.pid}`, () => child?.exitCode === null && child?.signalCode === null, () => child?.kill("SIGKILL"));
    child.stdout?.on("data", (chunk) => { childOutput += String(chunk); });
    child.stderr?.on("data", (chunk) => { childOutput += String(chunk); });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child!.once("exit", (code, signal) => resolve({ code, signal })));

    await waitFor("the durable task id", () => {
      if (child?.exitCode !== null || child?.signalCode !== null) {
        assert.fail(`CLI process exited before writing the task id (code=${child?.exitCode}, signal=${child?.signalCode}): ${childOutput}`);
      }
      return fs.existsSync(taskIdFile);
    }).catch((error) => {
      if (error instanceof Error && error.message.includes("timed out")) {
        throw new Error(`${error.message}; CLI output: ${childOutput}`);
      }
      throw error;
    });
    taskId = fs.readFileSync(taskIdFile, "utf8").trim();
    await waitFor("the actual Rust worker to mutate the workspace and return its acknowledgement", () => fs.existsSync(effectSeen));
    assert.equal(fs.readFileSync(effectPath, "utf8"), "effect occurred before the lost acknowledgement\n");
    assert.equal(fs.readFileSync(responseLog, "utf8").trim().split("\n").length, 1);

    child.kill("SIGKILL");
    const crashed = await childExit;
    assert.equal(crashed.signal, "SIGKILL", `CLI process exited before the intentional crash: ${JSON.stringify(crashed)} ${childOutput}`);
    const firstProxyPid = Number(fs.readFileSync(proxyPidFile, "utf8").trim().split("\n")[0]);
    const firstWorkerPid = Number(fs.readFileSync(workerPidFile, "utf8").trim().split("\n")[0]);
    await waitFor("the real Rust worker process to exit after the CLI dies", () => fs.existsSync(workerExitFile) && fs.readFileSync(workerExitFile, "utf8").includes(`\"pid\":${firstWorkerPid},`));
    // The proxy's exit record is written by its own exit handler, which can land just after the worker's.
    await waitFor("the test proxy to exit after the CLI and worker exit", () => fs.existsSync(proxyExitFile) && fs.readFileSync(proxyExitFile, "utf8").trim().split("\n").map(Number).includes(firstProxyPid));

    resumed = new AutonomousAgent({ endpoint: gateway.url, model: "m", maxSteps: 1, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true, coreBinaryPath: proxy } as any, 0, undefined, { durable: true });
    resumed.ui = new Proxy({}, { get: () => () => {} });
    const recovery = await resumed.recoverFromTaskState(taskId);
    assert.equal(recovery.interrupted, true, "fresh process identifies the operation left in flight");
    assert.ok(((resumed as any).messages as any[]).some((message) => message.role === "tool" && message.name === "write_file" && /unknown|interrupted/i.test(String(message.content))));

    await resumed.runTurn("Continue from the recovered task.", undefined, { resume: true });
    assert.equal(gateway.requests.length, 2);
    assert.ok((resumed as any).pendingNeedsInput, "the same non-idempotent tool call requires operator approval after recovery");
    assert.equal(fs.readFileSync(responseLog, "utf8").trim().split("\n").length, 1, "recovery did not replay the original write");
    const pending = (resumed as any).pendingNeedsInput as { id: string } | undefined;
    assert.ok(pending, "the exact retry must be operator-gated");

    resumed.setOperatorAnswers(parseAnswers([`${pending.id}=approve`]));
    await resumed.runTurn("I inspected the file and approve this exact retry once.");
    assert.equal(gateway.requests.length, 3);
    assert.equal(fs.readFileSync(responseLog, "utf8").trim().split("\n").length, 2, "only the explicit retry reaches the real worker");
    assert.equal(fs.readFileSync(effectPath, "utf8"), "effect occurred before the lost acknowledgement\n");
    assert.equal((resumed as any).pendingNeedsInput, undefined);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await resumed?.shutdown();
    let leakedProcess: string | undefined;
    try {
      await waitFor("all real worker proxies and workers to exit", () => {
        if (!fs.existsSync(proxyPidFile) || !fs.existsSync(workerPidFile)) return true;
        const proxies = fs.readFileSync(proxyPidFile, "utf8").trim().split("\n").filter(Boolean);
        const workers = fs.readFileSync(workerPidFile, "utf8").trim().split("\n").filter(Boolean);
        const proxyExits = fs.existsSync(proxyExitFile) ? fs.readFileSync(proxyExitFile, "utf8").trim().split("\n").filter(Boolean) : [];
        const workerExits = fs.existsSync(workerExitFile)
          ? fs.readFileSync(workerExitFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).pid as number)
          : [];
        return proxies.every((pid) => proxyExits.includes(pid)) && workers.every((pid) => workerExits.includes(Number(pid)));
      }, 5_000);
    } catch (error) {
      leakedProcess = String(error);
    } finally {
      const proxyPids = fs.existsSync(proxyPidFile) ? fs.readFileSync(proxyPidFile, "utf8").trim().split("\n").filter(Boolean).map(Number) : [];
      const workerPids = fs.existsSync(workerPidFile) ? fs.readFileSync(workerPidFile, "utf8").trim().split("\n").filter(Boolean).map(Number) : [];
      const proxyExits = fs.existsSync(proxyExitFile) ? fs.readFileSync(proxyExitFile, "utf8").trim().split("\n").filter(Boolean).map(Number) : [];
      const workerExits = fs.existsSync(workerExitFile)
        ? fs.readFileSync(workerExitFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).pid as number)
        : [];
      for (const pid of proxyPids.filter((id) => id > 1 && !proxyExits.includes(id))) {
        try { process.kill(pid, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      for (const pid of workerPids.filter((id) => id > 1 && !workerExits.includes(id))) {
        try { process.kill(pid, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home;
    if (previous.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.xdg;
    assert.equal(leakedProcess, undefined, "all Rust workers and test proxies exit after recovery and shutdown");
  }
});

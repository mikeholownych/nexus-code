import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { resolveCoreBinary } from "../src/tools.js";
import { makeWorld } from "./helpers/tool_characterization.js";
import { startGateway } from "./helpers/fixtures.js";

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("a real Rust lost acknowledgement remains operator-gated across a full CLI process restart", { timeout: 60_000 }, async (t) => {
  const world = makeWorld();
  const realCore = resolveCoreBinary();
  assert.ok(realCore && fs.existsSync(realCore), "the worktree's built harness-core is required");

  const marker = path.join(world.home, "restart-phase.json");
  const writeResponses = path.join(world.home, "real-worker-write-responses.log");
  const proxy = path.join(world.home, "real-worker-rpc-proxy");
  const effectPath = path.join(world.repo, "restart-lost-ack.txt");
  fs.writeFileSync(proxy, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const child = spawn(${JSON.stringify(realCore)}, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] });
const methods = new Map();
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  try { const request = JSON.parse(line); methods.set(String(request.id), request.method); } catch {}
  child.stdin.write(line + "\\n");
});
input.on("close", () => child.stdin.end());
let firstAckLost = false;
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
        fs.appendFileSync(${JSON.stringify(writeResponses)}, "write_file\\n");
        if (fs.readFileSync(${JSON.stringify(writeResponses)}, "utf8").trim().split("\\n").length === 1) {
          firstAckLost = true;
          child.kill("SIGTERM");
          continue;
        }
      }
    } catch {}
    process.stdout.write(line + "\\n");
  }
});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("error", (error) => { console.error(error); process.exitCode = 1; });
child.on("close", (code, signal) => process.exit(firstAckLost ? 23 : (code ?? (signal ? 23 : 0))));
`, { mode: 0o755 });

  const gateway = await startGateway((requestNumber) => ({
    kind: "tools",
    calls: [{ name: "write_file", id: requestNumber === 2 ? "unrelated-write" : "restart-lost-ack-write", args: requestNumber === 2 ? {
      path: "unrelated.txt",
      content: "a different side effect must stay blocked while the first is unresolved\n",
      overwrite: true,
    } : {
      path: "restart-lost-ack.txt",
      content: "the real Rust worker completed this mutation before its acknowledgement was lost\n",
      overwrite: true,
    } }],
  }));

  const moduleUrl = (relative: string) => pathToFileURL(path.join(CLI_DIR, "src", relative)).href;
  const makeChildScript = (mode: "first" | "resume", taskId?: string) => `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { AutonomousAgent } from ${JSON.stringify(moduleUrl("agent.ts"))};
    import { DurableStateManager } from ${JSON.stringify(moduleUrl("core/state.ts"))};
    import { ApprovalPolicy } from ${JSON.stringify(moduleUrl("core/approval_policy.ts"))};
    import { SecurityManager } from ${JSON.stringify(moduleUrl("security.ts"))};
    import { policyWorld } from ${JSON.stringify(pathToFileURL(path.join(CLI_DIR, "test/helpers/policy_enforcement.ts")).href)};
    const repo = ${JSON.stringify(world.repo)};
    const stateDir = ${JSON.stringify(world.stateDir)};
    const agent = new AutonomousAgent({
      endpoint: ${JSON.stringify(gateway.url)}, model: "m", maxSteps: 1, temperature: 0,
      workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true,
      coreBinaryPath: ${JSON.stringify(proxy)}, sandbox: "none",
    }, 0, undefined, { durable: true });
    const a = agent;
    a.stateManager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [a.primaryWorkspacePathIdentity] });
    const policy = policyWorld({});
    a.bridge.securityManager = new SecurityManager(repo, { policyFor: (workspace) => policy.load(workspace), notify: () => {} });
    agent.setApprovalPolicy(new ApprovalPolicy(() => policy.host.managed().effective));
    agent.setApprovalMode("auto");
    agent.ui = new Proxy({}, { get: () => () => {} });
    agent.setObserver({ onNotice: () => {} });
    if (${JSON.stringify(mode)} === "first") {
      const turn = await agent.runTurn("Write restart-lost-ack.txt once and report the outcome.");
      const id = a.currentTaskId;
      assert.ok(id, "the first process created a durable task");
      const saved = a.getStateManager().loadTaskState(id);
      assert.ok(saved.messages.some((message) => message.role === "tool" && message.name === "write_file" && /outcome unknown|RPC daemon disconnected/i.test(String(message.content))));
      fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ taskId: id, outcome: turn.outcome, currentOperation: saved.currentOperation, receipt: agent.lastToolReceipts.at(-1) }));
      setInterval(() => {}, 1_000);
      await new Promise(() => {});
    } else {
      const recovery = await agent.recoverFromTaskState(${JSON.stringify(taskId)}, { revalidateCandidate: false });
      assert.equal(recovery.state.taskId, ${JSON.stringify(taskId)});
      assert.equal(recovery.interruptedOperation?.outcomeUnknown, true, "the restarted process recovers the unknown side effect");
      await agent.runTurn("Continue the task using the recovered conversation.");
      assert.equal(a.pendingNeedsInput, undefined, "a different effect is blocked without an operator prompt");
      await agent.runTurn("Repeat the original write only after inspection.");
      const saved = a.getStateManager().loadTaskState(${JSON.stringify(taskId)});
      fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ phase: "resumed", pendingNeedsInput: a.pendingNeedsInput, currentOperation: saved.currentOperation }));
      await agent.shutdown();
    }
  `;

  const processes: ChildProcess[] = [];
  const spawnPhase = (mode: "first" | "resume", taskId?: string) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", makeChildScript(mode, taskId)], {
      cwd: CLI_DIR,
      env: { ...process.env, HOME: world.home, XDG_CONFIG_HOME: path.join(world.home, ".config"), NEXUS_STATE_DIR: world.stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    processes.push(child);
    let output = "";
    child.stdout?.on("data", (chunk) => { output += String(chunk); });
    child.stderr?.on("data", (chunk) => { output += String(chunk); });
    return { child, output: () => output };
  };

  t.after(async () => {
    for (const child of processes) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.all(processes.map((child) => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("close", () => resolve());
    })));
    await gateway.close();
    world.close();
  });

  const first = spawnPhase("first");
  await waitForFile(marker, first.child, first.output);
  const firstState = JSON.parse(fs.readFileSync(marker, "utf8"));
  assert.equal(firstState.receipt.outcomeUnknown, true);
  assert.equal(firstState.receipt.status, "UNKNOWN");
  assert.notEqual(firstState.outcome, "VERIFIED");
  assert.equal(fs.readFileSync(effectPath, "utf8"), "the real Rust worker completed this mutation before its acknowledgement was lost\n");
  assert.equal(fs.readFileSync(writeResponses, "utf8").trim().split("\n").length, 1);
  assert.equal(gateway.requests.length, 1);

  first.child.kill("SIGKILL");
  const firstExit = await onceClose(first.child);
  assert.equal(firstExit.signal, "SIGKILL", `the original CLI process must die before recovery: ${first.output()}`);

  fs.rmSync(marker, { force: true });
  const resumed = spawnPhase("resume", firstState.taskId);
  await waitForFile(marker, resumed.child, resumed.output);
  const resumedState = JSON.parse(fs.readFileSync(marker, "utf8"));
  assert.equal(resumedState.phase, "resumed");
  assert.ok(resumedState.pendingNeedsInput, `the resumed process presents an operator decision; state=${JSON.stringify(resumedState)}`);
  assert.equal(resumedState.currentOperation?.outcomeUnknown, true, `the unresolved effect remains durable while the retry is blocked; state=${JSON.stringify(resumedState)}`);
  assert.equal(gateway.requests.length, 3, "the restarted process made the expected blocked-different and operator-gated retry requests");
  assert.equal(fs.readFileSync(writeResponses, "utf8").trim().split("\n").length, 1, "the repeated side effect never reached the real Rust worker");
  assert.equal(fs.readFileSync(effectPath, "utf8"), "the real Rust worker completed this mutation before its acknowledgement was lost\n", "restart did not duplicate the effect");
  const resumedExit = await onceClose(resumed.child);
  assert.equal(resumedExit.code, 0, `the recovery process must exit cleanly: ${resumed.output()}`);
});

async function waitForFile(file: string, child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!fs.existsSync(file)) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`child exited before writing ${file}: ${output()}`);
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}: ${output()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function onceClose(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve({ code: child.exitCode, signal: child.signalCode });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

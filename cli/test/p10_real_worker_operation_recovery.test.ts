import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveCoreBinary } from "../src/tools.js";
import { parseAnswers } from "../src/core/needs_input.js";
import { makeAgent, makeWorld } from "./helpers/tool_characterization.js";
import { startGateway } from "./helpers/fixtures.js";

test("a real Rust RPC lost acknowledgement stays operator-gated after task recovery", { timeout: 30_000 }, async (t) => {
  const world = makeWorld();
  t.after(() => world.close());

  const realCore = resolveCoreBinary();
  assert.ok(realCore && fs.existsSync(realCore), "the worktree's built harness-core is required");
  const effectPath = path.join(world.repo, "lost-ack-spine.txt");
  const writeResponseLog = path.join(world.home, "real-worker-write-response-count.log");
  const workerPids = path.join(world.home, "real-worker-pids.log");
  const workerExits = path.join(world.home, "real-worker-exits.jsonl");
  const lostAck = path.join(world.home, "real-worker-ack-withheld");
  const proxy = path.join(world.home, "real-worker-rpc-proxy");

  fs.writeFileSync(proxy, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const child = spawn(${JSON.stringify(realCore)}, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] });
fs.appendFileSync(${JSON.stringify(workerPids)}, String(child.pid) + "\\n");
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
        fs.appendFileSync(${JSON.stringify(writeResponseLog)}, "write_file response\\n");
        const count = fs.readFileSync(${JSON.stringify(writeResponseLog)}, "utf8").trim().split("\\n").length;
        if (count === 1) {
          firstAckLost = true;
          fs.writeFileSync(${JSON.stringify(lostAck)}, "Rust worker returned after mutation; proxy withheld the response\\n");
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
child.on("close", (code, signal) => {
  fs.appendFileSync(${JSON.stringify(workerExits)}, JSON.stringify({ pid: child.pid, code, signal }) + "\\n");
  process.exit(firstAckLost ? 23 : (code ?? (signal ? 23 : 0)));
});
`, { mode: 0o755 });

  const gateway = await startGateway((requestNumber) => ({
    kind: "tools",
    calls: [...(requestNumber > 2 ? [{ name: "read_file", args: { path: "lost-ack-spine.txt" } }] : []), requestNumber === 2
      ? { name: "write_file", id: "unrelated-write", args: { path: "unrelated.txt", content: "must stay blocked while the first effect is unresolved\n" } }
      : { name: "write_file", id: "lost-ack-write", args: { path: "lost-ack-spine.txt", content: "effect happened before the Rust RPC acknowledgement\n", overwrite: true } }],
  }));
  t.after(() => gateway.close());

  const makeRealWorkerAgent = () => makeAgent(world, {
    mode: "auto",
    fullAccess: true,
    config: { endpoint: gateway.url, maxSteps: 1, coreBinaryPath: proxy, sandbox: "none" },
  });

  const firstAgent = makeRealWorkerAgent();
  const firstTurn = await firstAgent.runTurn("Write lost-ack-spine.txt once and report the outcome.");
  const taskId = (firstAgent as any).currentTaskId as string;
  const firstReceipt = firstAgent.lastToolReceipts.at(-1)!;

  assert.ok(fs.existsSync(lostAck), "the proxy saw the real Rust response after the filesystem mutation");
  assert.equal(fs.readFileSync(effectPath, "utf8"), "effect happened before the Rust RPC acknowledgement\n");
  assert.equal(fs.readFileSync(writeResponseLog, "utf8").trim().split("\n").length, 1);
  assert.equal(firstReceipt.success, false);
  assert.equal(firstReceipt.outcomeUnknown, true);
  assert.equal(firstReceipt.status, "UNKNOWN");
  assert.equal(firstReceipt.candidateMutated, true);
  assert.notEqual(firstTurn.outcome, "VERIFIED");
  assert.equal(gateway.requests.length, 1);

  const saved = firstAgent.getStateManager().loadTaskState(taskId);
  assert.ok(saved.messages.some((message) =>
    message.role === "tool" && message.name === "write_file" && /outcome unknown|RPC daemon disconnected/i.test(String(message.content)),
  ));

  const recoveredAgent = makeRealWorkerAgent();
  const recovery = await recoveredAgent.recoverFromTaskState(taskId, { revalidateCandidate: false });
  assert.equal(recovery.state.taskId, taskId);
  assert.ok(((recoveredAgent as any).messages as any[]).some((message) =>
    message.role === "tool" && message.name === "write_file" && /outcome unknown|RPC daemon disconnected/i.test(String(message.content)),
  ));

  await recoveredAgent.runTurn("Continue the task using the recovered conversation.");
  assert.equal(gateway.requests.length, 2);
  assert.equal(fs.readFileSync(writeResponseLog, "utf8").trim().split("\n").length, 1, "unrelated effects are not sent to the real worker");
  assert.equal(fs.existsSync(path.join(world.repo, "unrelated.txt")), false);
  assert.equal((recoveredAgent as any).pendingNeedsInput, undefined);

  await recoveredAgent.runTurn("Repeat the original write only after inspection.");
  assert.equal(gateway.requests.length, 3);
  assert.equal(fs.readFileSync(writeResponseLog, "utf8").trim().split("\n").length, 1, "the exact repeated side effect still needs an operator decision");
  const pendingNeedsInput = (recoveredAgent as any).pendingNeedsInput as { id: string } | undefined;
  assert.ok(pendingNeedsInput);

  recoveredAgent.setOperatorAnswers(parseAnswers([`${pendingNeedsInput.id}=approve`]));
  await recoveredAgent.runTurn("I inspected the file and approve retrying that exact operation once.");

  assert.equal(gateway.requests.length, 4);
  assert.equal(fs.readFileSync(writeResponseLog, "utf8").trim().split("\n").length, 2, "approval permits one explicit retry response from the real Rust worker");
  const retryReceipt = recoveredAgent.lastToolReceipts.at(-1);
  assert.equal(retryReceipt?.success, true, `approved retry receipt: ${JSON.stringify(retryReceipt)}`);
  const reconciled = recoveredAgent.getStateManager().loadTaskState(taskId);
  assert.equal(reconciled.currentOperation, null);
  assert.ok(reconciled.messages.some((message) => message.role === "tool" && message.name === "write_file" && /bytes_written/.test(String(message.content))));
  assert.equal((recoveredAgent as any).pendingNeedsInput, undefined);

  await Promise.all(world.agents.map((agent) => agent.shutdown()));
  const pids = fs.readFileSync(workerPids, "utf8").trim().split("\n").map(Number);
  const deadline = Date.now() + 2_000;
  let exits: Array<{ pid: number; code: number | null; signal: NodeJS.Signals | null }> = [];
  while (Date.now() < deadline) {
    exits = fs.existsSync(workerExits)
      ? fs.readFileSync(workerExits, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    if (exits.length >= pids.length) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(
    exits.map((event) => event.pid).sort((a, b) => a - b),
    pids.sort((a, b) => a - b),
    `every spawned Rust worker must emit its own child-exit event; pids=${JSON.stringify(pids)} exits=${JSON.stringify(exits)}`,
  );
});

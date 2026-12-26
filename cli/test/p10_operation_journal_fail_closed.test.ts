import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import "./helpers/leak_guard.js";
import { CORE_PROTOCOL_VERSION } from "../src/tools.js";
import { getBuildIdentity } from "../src/build_identity.js";
import { parseAnswers } from "../src/core/needs_input.js";
import { makeAgent, makeWorld } from "./helpers/tool_characterization.js";
import { startGateway } from "./helpers/fixtures.js";

test("a mutating tool is not dispatched when its durable start journal cannot be written", async (t) => {
  const world = makeWorld();
  t.after(() => world.close());
  const gateway = await startGateway(() => ({
    kind: "tools",
    calls: [{ name: "write_file", args: { path: "journal-failure.txt", content: "must not be written\n" } }],
  }));
  t.after(() => gateway.close());

  const agent = makeAgent(world, {
    mode: "auto",
    fullAccess: true,
    config: { endpoint: gateway.url, maxSteps: 1 },
  });
  const stateManager = agent.getStateManager();
  let starts = 0;
  stateManager.recordOperationStart = (() => {
    starts++;
    throw new Error("injected durable start-journal failure");
  }) as typeof stateManager.recordOperationStart;

  const result = await agent.runTurn("Write journal-failure.txt");

  assert.equal(starts, 1, "the durable start boundary was reached exactly once");
  assert.equal(gateway.requests.length, 1, "the model requested one tool call");
  const activeWorktree = agent.getActiveWorktree();
  assert.equal(
    [world.repo, ...(activeWorktree ? [activeWorktree.worktreePath] : [])]
      .some((root) => fs.existsSync(path.join(root, "journal-failure.txt"))),
    false,
    "no mutating handler runs without its durable start record",
  );
  assert.equal(result.persistence?.durable, false);
  assert.ok(result.persistence?.failures.some((failure) => failure.includes("operation_start")));
});

test("a mutating tool result is not accepted when its durable end journal cannot be written", async (t) => {
  const world = makeWorld();
  t.after(() => world.close());
  const gateway = await startGateway((n) => ({
    kind: "tools",
    calls: n === 1
      ? [{ name: "write_file", args: { path: "journal-end-failure.txt", content: "effect happened\n" } }]
      : [{ name: "task_completed", args: { summary: "The write succeeded." } }],
  }));
  t.after(() => gateway.close());

  const agent = makeAgent(world, {
    mode: "auto",
    fullAccess: true,
    config: { endpoint: gateway.url, maxSteps: 3 },
  });
  const stateManager = agent.getStateManager();
  const recordOperationEnd = stateManager.recordOperationEnd.bind(stateManager);
  let ends = 0;
  stateManager.recordOperationEnd = ((...args: Parameters<typeof stateManager.recordOperationEnd>) => {
    ends++;
    if (ends === 1) throw new Error("injected durable end-journal failure");
    return recordOperationEnd(...args);
  }) as typeof stateManager.recordOperationEnd;

  const result = await agent.runTurn("Write journal-end-failure.txt and finish the task.");

  assert.equal(result.execution, "FAILED");
  assert.equal(result.reason, "PERSISTENCE_FAILED");
  assert.notEqual(result.outcome, "VERIFIED");
  assert.equal(ends, 1, "the durable end boundary was reached exactly once");
  assert.equal(gateway.requests.length, 1, "no completion request follows an unrecorded side effect");
  const activeWorktree = agent.getActiveWorktree();
  const effectRoots = [world.repo, ...(activeWorktree ? [activeWorktree.worktreePath] : [])];
  assert.ok(
    effectRoots.some((root) => {
      const target = path.join(root, "journal-end-failure.txt");
      return fs.existsSync(target) && fs.readFileSync(target, "utf8") === "effect happened\n";
    }),
    "the write happened even though its durable result record failed",
  );
  const lastReceipt = (agent as any).lastToolReceipts.at(-1);
  assert.equal(lastReceipt.success, false);
  assert.equal(lastReceipt.outcomeUnknown, true);
  assert.match(lastReceipt.error, /outcome could not be durably recorded/i);
  assert.ok(result.persistence?.failures.some((failure) => failure.includes("operation_end")));
  const taskId = (agent as any).currentTaskId as string;
  const savedState = stateManager.loadTaskState(taskId);
  assert.equal(savedState.currentOperation?.toolName, "write_file");
  assert.equal(savedState.currentOperation?.status, "outcome_unknown", "the failed end write is preserved as an unknown outcome instead of being overwritten with completion");
  const recovered = stateManager.recoverTaskState(taskId, { revalidateCandidate: false });
  assert.equal(recovered.interrupted, true);
  assert.equal(recovered.interruptedOperation?.toolName, "write_file");
  assert.match(recovered.interruptedOperation?.error ?? "", /outcome (?:is|was) unknown/i);
});

test("a lost RPC acknowledgement remains operator-gated through the spine receipt and task recovery", async (t) => {
  const world = makeWorld();
  t.after(() => world.close());
  const effectPath = path.join(world.repo, "lost-ack-spine.txt");
  const writeLog = path.join(world.home, "lost-ack-write-count.log");
  const fakeCore = path.join(world.home, "lost-ack-core");
  const version = getBuildIdentity().version;
  fs.writeFileSync(fakeCore, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const path = require("node:path");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.method === "hello") {
    process.stdout.write(JSON.stringify({ id: request.id, result: { version: ${JSON.stringify(version)}, protocol: ${CORE_PROTOCOL_VERSION}, files_only: false } }) + "\\n");
  } else if (request.method === "read_file") {
    const content = fs.readFileSync(${JSON.stringify(effectPath)}, "utf8");
    const content_sha256 = require("node:crypto").createHash("sha256").update(content).digest("hex");
    process.stdout.write(JSON.stringify({ id: request.id, result: { path: request.params.path, content, content_sha256 } }) + "\\n");
  } else if (request.method === "write_file") {
    fs.appendFileSync(${JSON.stringify(writeLog)}, "write\\n");
    fs.writeFileSync(${JSON.stringify(effectPath)}, request.params.content);
    const count = fs.readFileSync(${JSON.stringify(writeLog)}, "utf8").trim().split("\\n").length;
    if (count === 1) process.exit(23);
    process.stdout.write(JSON.stringify({ id: request.id, result: { path: request.params.path, bytes_written: Buffer.byteLength(request.params.content), status: "created" } }) + "\\n");
  }
});
`, { mode: 0o755 });

  const gateway = await startGateway((requestNumber) => ({
    kind: "tools",
    calls: [...(requestNumber > 2 ? [{ name: "read_file", args: { path: "lost-ack-spine.txt" } }] : []), requestNumber === 2
      ? { name: "write_file", id: "unrelated-write", args: { path: "unrelated.txt", content: "must not run while the first effect is unresolved\n" } }
      : { name: "write_file", id: "lost-ack-write", args: { path: "lost-ack-spine.txt", content: "effect happened before RPC acknowledgement\n" } }],
  }));
  t.after(() => gateway.close());

  const makeLostAckAgent = () => makeAgent(world, {
    mode: "auto",
    fullAccess: true,
    config: { endpoint: gateway.url, maxSteps: 1, coreBinaryPath: fakeCore, sandbox: "none" },
  });
  const firstAgent = makeLostAckAgent();
  const firstTurn = await firstAgent.runTurn("Write lost-ack-spine.txt once and report the outcome.");
  const taskId = (firstAgent as any).currentTaskId as string;
  const firstReceipt = firstAgent.lastToolReceipts.at(-1)!;

  assert.equal(fs.readFileSync(effectPath, "utf8"), "effect happened before RPC acknowledgement\n");
  assert.equal(fs.readFileSync(writeLog, "utf8").trim().split("\n").length, 1, "the fake worker performed the effect once before exiting");
  assert.equal(firstReceipt.success, false);
  assert.equal(firstReceipt.outcomeUnknown, true);
  assert.equal(firstReceipt.status, "UNKNOWN");
  assert.equal(firstReceipt.candidateMutated, true);
  assert.notEqual(firstTurn.outcome, "VERIFIED", "an unknown mutating tool result cannot be accepted as success");
  assert.equal(gateway.requests.length, 1);

  const saved = firstAgent.getStateManager().loadTaskState(taskId);
  assert.ok(saved.messages.some((message) =>
    message.role === "tool" && message.name === "write_file" && /outcome unknown|RPC daemon disconnected/i.test(String(message.content)),
  ), "the durable conversation must retain the spine's unknown-outcome receipt");

  const recoveredAgent = makeLostAckAgent();
  const recovery = await recoveredAgent.recoverFromTaskState(taskId, { revalidateCandidate: false });
  assert.equal(recovery.state.taskId, taskId);
  assert.ok(recoveredAgent.messages.some((message) =>
    message.role === "tool" && message.name === "write_file" && /outcome unknown|RPC daemon disconnected/i.test(String(message.content)),
  ), "a fresh agent must restore the unknown result before asking the model for another step");

  await recoveredAgent.runTurn("Continue the task using the recovered conversation.");

  assert.equal(gateway.requests.length, 2, "the new process can ask the provider for the next step");
  assert.equal(fs.readFileSync(writeLog, "utf8").trim().split("\n").length, 1, "a different model-requested side effect cannot replace the unresolved operation");
  assert.equal(fs.existsSync(path.join(world.repo, "unrelated.txt")), false, "unrelated side effects stay blocked until reconciliation");
  assert.equal(recoveredAgent.pendingNeedsInput, undefined, "the system does not ask approval for a different operation as a substitute for reconciling the unknown one");

  await recoveredAgent.runTurn("Repeat the original write only after inspection.");
  assert.equal(gateway.requests.length, 3);
  assert.equal(fs.readFileSync(writeLog, "utf8").trim().split("\n").length, 1, "the exact retry waits for explicit operator approval too");
  assert.equal(fs.readFileSync(effectPath, "utf8"), "effect happened before RPC acknowledgement\n");
  assert.ok(recoveredAgent.pendingNeedsInput, "the repeated call should be blocked for an explicit operator decision");
  const afterRecovery = recoveredAgent.getStateManager().loadTaskState(taskId);
  assert.ok(
    afterRecovery.currentOperation?.status === "outcome_unknown" || afterRecovery.currentOperation?.status === "interrupted",
    "a blocked retry must not replace the durable unknown-outcome operation record",
  );

  recoveredAgent.setOperatorAnswers(parseAnswers([`${recoveredAgent.pendingNeedsInput.id}=approve`]));
  await recoveredAgent.runTurn("I inspected the file and approve retrying that exact operation once.");

  assert.equal(gateway.requests.length, 4, "the exact retry is admitted only after the bound operator answer");
  assert.equal(fs.readFileSync(writeLog, "utf8").trim().split("\n").length, 2, "operator approval permits one explicit retry");
  const reconciled = recoveredAgent.getStateManager().loadTaskState(taskId);
  assert.equal(recoveredAgent.lastToolReceipts.at(-1)?.success, true, "the approved retry returns a successful execution receipt");
  assert.equal(reconciled.currentOperation, null, "the successful result is saved before the settled journal entry is cleared");
  assert.ok(reconciled.messages.some((message) => message.role === "tool" && message.name === "write_file" && /bytes_written/.test(String(message.content))));
  assert.equal(recoveredAgent.pendingNeedsInput, undefined);
});

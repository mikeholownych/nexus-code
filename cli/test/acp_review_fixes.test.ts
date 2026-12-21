import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AcpStdioServer, acpStartupRefusal } from "../src/acp_stdio.js";
import { encodeMessage } from "../src/acp/jsonrpc.js";
import { encodeEvent } from "../src/protocol.js";
import { makeRepo } from "./helpers/fixtures.js";

// The four defects the review of the adapter found by running it: auto approval was served, a signal did not end the
// process, a checkpoint choice was never answered, and a cancelled prompt left its permission behind.

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = [path.join(cli, "node_modules/tsx/dist/cli.mjs"), path.join(cli, "src/index.ts")];
const SESSION = "session_20261123_020000_abcdefgh";

function messages(output: string[]): any[] { return output.flatMap((line) => line.trim() ? [JSON.parse(line)] : []); }

async function until<T>(read: () => T | undefined | false, what: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function scratchHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-acp-fix-"));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
  delete env.NEXUS_APPROVAL_MODE;
  return { home, env };
}

/** A sidecar that asks for one approval per prompt and ends the turn when told to cancel. */
function fakeAdapter(onPrompt: (write: (line: string) => void, n: number) => void, extra: { receiptTimeoutMs?: number } = {}) {
  const output: string[] = [];
  const commands: any[] = [];
  let prompts = 0;
  const server = new AcpStdioServer({
    config: { endpoint: "http://127.0.0.1:1/v1", model: "m", workspace: "/tmp", shell: "bash" } as any,
    version: "test", write: (line) => output.push(line), ...extra,
    createSidecar: (_config, _resume, write) => ({
      start() { write(encodeEvent({ type: "session.state", session: SESSION, workspace: "/tmp", workspace_name: "tmp", model: "m", mode: "review", git: null, busy: false } as any)); },
      async handleLine(line) {
        const command = JSON.parse(line); commands.push(command);
        if (command.type === "prompt.submit") onPrompt(write, ++prompts);
      },
    }),
  });
  const send = (message: object) => server.push(Buffer.from(encodeMessage(message)));
  const sidecarEvent = (event: object) => (server as any).onSidecarLine((server as any).sessions.get(SESSION), encodeEvent(event as any));
  const open = async () => {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "fixture", version: "1" }, clientCapabilities: {} } });
    await until(() => messages(output).some((item) => item.id === 1), "initialize");
    send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } });
    await until(() => messages(output).some((item) => item.id === 2 && item.result?.sessionId), "session/new");
  };
  return { server, output, commands, send, sidecarEvent, open };
}

const approval = (n: number) => ({ type: "approval.request", id: `approval-${n}`, turn_id: `turn-${n}`, tool: "write_file", subject: "x", preview: "x", review: { kind: "args", text: "x", truncated: false } });
const interrupted = (commandId: string) => ({ type: "turn.result", turn_id: commandId, heading: "Interrupted", line: "", turn: { execution: "INTERRUPTED" }, model_summary: null, saved: false });

test("nexus acp is refused under automatic approval, whichever way it was selected", () => {
  assert.equal(acpStartupRefusal({ approvalMode: "review" }), undefined);
  assert.equal(acpStartupRefusal({ approvalMode: "read-only" }), undefined);
  assert.equal(acpStartupRefusal({}), undefined);
  assert.match(acpStartupRefusal({ approvalMode: "auto" })!, /does not run with automatic approval/);
  assert.match(acpStartupRefusal({ approvalMode: "review", fullAccess: true })!, /does not run with automatic approval/);

  const { home, env } = scratchHome();
  try {
    const cases: Array<[string, string[], NodeJS.ProcessEnv]> = [
      ["--yes", ["--yes", "acp"], env],
      ["--mode auto", ["--mode", "auto", "acp"], env],
      ["NEXUS_APPROVAL_MODE=auto", ["acp"], { ...env, NEXUS_APPROVAL_MODE: "auto" }],
    ];
    for (const [name, args, childEnv] of cases) {
      // stdin is closed at once: a process that did start would read end-of-input and exit 0.
      const run = spawnSync(process.execPath, [...entry, ...args], { cwd: home, env: childEnv, encoding: "utf8", input: "", timeout: 60_000 });
      assert.equal(run.status, 2, `${name}: exit status (stderr: ${run.stderr.slice(0, 400)})`);
      assert.match(run.stderr, /nexus acp does not run with automatic approval/, name);
      assert.equal(run.stdout, "", `${name}: nothing is written to the protocol stream`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

for (const [signal, status] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
  test(`${signal} ends nexus acp with status ${status} while it waits for input`, async () => {
    const { home, env } = scratchHome();
    const child = spawn(process.execPath, [...entry, "acp"], { cwd: home, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    try {
      child.stdin.write(encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "fixture", version: "1" }, clientCapabilities: {} } }));
      await until(() => out.includes('"id":1'), "the initialize reply", 60_000);
      const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
      child.kill(signal);
      // stdin stays open: before the fix only closing it ended the process.
      let timer: NodeJS.Timeout | undefined;
      const code = await Promise.race([exited, new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still running"), 10_000); })]);
      clearTimeout(timer);
      assert.equal(code, status);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

test("a prompt cancelled while it waits for a permission leaves nothing behind: the next prompt asks again", async () => {
  const adapter = fakeAdapter((write, n) => write(encodeEvent(approval(n) as any)));
  try {
    await adapter.open();
    adapter.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "write a file" }] } });
    const first = await until(() => messages(adapter.output).find((item) => item.method === "session/request_permission"), "the first permission request");
    adapter.send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 3 } });
    await until(() => messages(adapter.output).some((item) => item.id === 3 && item.error?.code === -32800), "the cancelled prompt's error");
    assert.ok(adapter.commands.some((command) => command.type === "deny" && command.id === "approval-1"), "the abandoned approval is denied in the sidecar");
    assert.ok(adapter.commands.some((command) => command.type === "cancel"));

    // Until the cancelled turn has ended, its result must not be able to answer a new prompt.
    adapter.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "too early" }] } });
    const early = await until(() => messages(adapter.output).find((item) => item.id === 4), "the early prompt's refusal");
    assert.equal(early.error?.code, -32603);
    assert.match(early.error.message, /still stopping/);
    assert.equal(adapter.commands.filter((command) => command.type === "prompt.submit").length, 1);

    adapter.sidecarEvent(interrupted(adapter.commands.filter((command) => command.type === "prompt.submit")[0].id));
    adapter.send({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "write a file" }] } });
    const requests = await until(() => {
      const all = messages(adapter.output).filter((item) => item.method === "session/request_permission");
      return all.length === 2 ? all : undefined;
    }, "a second permission request");
    assert.notEqual(requests[1].id, first.id);
    assert.equal(adapter.commands.some((command) => command.type === "deny" && command.id === "approval-2"), false, "the new approval is not denied on the old one's account");

    // A late answer to the first request approves nothing.
    adapter.send({ jsonrpc: "2.0", id: first.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(adapter.commands.some((command) => command.type === "approve"), false);
    adapter.send({ jsonrpc: "2.0", id: requests[1].id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    const approve = await until(() => adapter.commands.find((command) => command.type === "approve"), "the approval of the second request");
    assert.deepEqual({ id: approve.id, always: approve.always }, { id: "approval-2", always: false });
  } finally {
    await adapter.server.close();
  }
});

test("a checkpoint choice is answered with cancel and fails the prompt; no client reply can pick another choice", async () => {
  const adapter = fakeAdapter((write, n) => {
    if (n === 1) write(encodeEvent({ type: "checkpoint.choice.request", id: "checkpoint-choice-1", turn_id: "turn-1", message: "Sensitive content blocked the checkpoint. Choose 1 read-only, 2 continue without a rollback checkpoint." } as any));
    else write(encodeEvent(approval(n) as any));
  });
  try {
    await adapter.open();
    adapter.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "change something" }] } });
    const failed = await until(() => messages(adapter.output).find((item) => item.id === 3), "the prompt's answer");
    assert.equal(failed.error?.code, -32603);
    assert.match(failed.error.message, /Sensitive content blocked the checkpoint/);
    const choices = adapter.commands.filter((command) => command.type === "checkpoint.choice");
    assert.deepEqual(choices.map((command) => [command.id, command.choice]), [["checkpoint-choice-1", "cancel"]]);
    assert.equal(messages(adapter.output).some((item) => item.method === "session/request_permission"), false, "the client is not asked to choose");

    // The refused turn is still winding down: its result must not be able to answer a new prompt.
    adapter.send({ jsonrpc: "2.0", id: 9, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "too early" }] } });
    const early = await until(() => messages(adapter.output).find((item) => item.id === 9), "the early prompt's refusal");
    assert.match(early.error?.message ?? "", /still stopping/);

    // The real sidecar's checkpoint-cancel path emits a terminal error and then an idle session.state; it does not
    // emit turn.result because agent.runTurn never started. The adapter must release its stop latch on that sequence.
    adapter.sidecarEvent({ type: "error", id: adapter.commands.filter((command) => command.type === "prompt.submit").at(-1).id, code: "INTERNAL", message: "This turn was cancelled before it started." });
    adapter.sidecarEvent({ type: "session.state", session: SESSION, workspace: "/tmp", workspace_name: "tmp", model: "m", mode: "review", git: null, busy: false });
    assert.equal(messages(adapter.output).filter((item) => item.id === 3).length, 1, "a terminal sidecar error does not answer the failed prompt a second time");
    adapter.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "again" }] } });
    await until(() => messages(adapter.output).some((item) => item.method === "session/request_permission"), "the next prompt running normally");
  } finally {
    await adapter.server.close();
  }
});

test("a prompt whose turn has ended is answered once, even when its cancellation arrives while the receipt is fetched", async () => {
  // The fake sidecar never answers the receipt command, so the adapter waits its 2 s for it: the window under test.
  const adapter = fakeAdapter(() => {});
  try {
    await adapter.open();
    adapter.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "do it" }] } });
    await until(() => adapter.commands.some((command) => command.type === "prompt.submit"), "the prompt reaching the sidecar");
    adapter.sidecarEvent(interrupted(adapter.commands.filter((command) => command.type === "prompt.submit")[0].id));
    await until(() => adapter.commands.some((command) => command.type === "receipt"), "the receipt being fetched");
    adapter.send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 3 } });
    await until(() => messages(adapter.output).some((item) => item.id === 3), "the prompt's answer", 10_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const answers = messages(adapter.output).filter((item) => item.id === 3);
    assert.equal(answers.length, 1, JSON.stringify(answers));
    assert.equal(answers[0].result?.stopReason, "cancelled");
    assert.equal(adapter.commands.some((command) => command.type === "cancel"), false, "no cancel is sent for a turn that has ended");

    // The session is still usable: nothing is left waiting for a turn result that will never come.
    adapter.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "again" }] } });
    await until(() => adapter.commands.filter((command) => command.type === "prompt.submit").length === 2, "the next prompt reaching the sidecar");
    assert.equal(messages(adapter.output).some((item) => item.id === 4 && item.error), false);
  } finally {
    await adapter.server.close();
  }
});

test("a signalled adapter exits within its grace period although a session never finishes stopping", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-acp-hang-"));
  const script = path.join(dir, "hang.mts");
  // A sidecar whose shutdown never resolves stands for a session stuck while stopping.
  fs.writeFileSync(script, `
import { runAcpStdio } from ${JSON.stringify(path.join(cli, "src/acp_stdio.ts"))};
import { encodeEvent } from ${JSON.stringify(path.join(cli, "src/protocol.ts"))};
runAcpStdio({
  config: { endpoint: "http://127.0.0.1:1/v1", model: "m", workspace: "/tmp", shell: "bash" },
  version: "test", shutdownGraceMs: 500,
  createSidecar: (_config, _resume, write) => ({
    start() { write(encodeEvent({ type: "session.state", session: ${JSON.stringify(SESSION)}, workspace: "/tmp", workspace_name: "tmp", model: "m", mode: "review", git: null, busy: false })); },
    handleLine(line) { return JSON.parse(line).type === "shutdown" ? new Promise(() => {}) : Promise.resolve(); },
  }),
});
`);
  const { home, env } = scratchHome();
  const child = spawn(process.execPath, [entry[0], script], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  try {
    child.stdin.write(encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "fixture", version: "1" }, clientCapabilities: {} } }));
    child.stdin.write(encodeMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } }));
    await until(() => out.includes('"id":2'), "the session", 60_000);
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.kill("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    const code = await Promise.race([exited, new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still running"), 10_000); })]);
    clearTimeout(timer);
    assert.equal(code, 143);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the shutdown grace timer keeps the signal exit alive after stdio handles are unreferenced", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-acp-unref-shutdown-"));
  const script = path.join(dir, "unref.mts");
  fs.writeFileSync(script, `
import { runAcpStdio } from ${JSON.stringify(path.join(cli, "src/acp_stdio.ts"))};
import { encodeEvent } from ${JSON.stringify(path.join(cli, "src/protocol.ts"))};
runAcpStdio({
  config: { endpoint: "http://127.0.0.1:1/v1", model: "m", workspace: "/tmp", shell: "bash" },
  version: "test", shutdownGraceMs: 500,
  createSidecar: (_config, _resume, write) => ({
    start() { write(encodeEvent({ type: "session.state", session: ${JSON.stringify(SESSION)}, workspace: "/tmp", workspace_name: "tmp", model: "m", mode: "review", git: null, busy: false })); },
    handleLine(line) { return JSON.parse(line).type === "shutdown" ? new Promise(() => {}) : Promise.resolve(); },
  }),
});
// runAcpStdio's signal handler runs first; remove these otherwise-live handles after it schedules its deadline.
process.once("SIGTERM", () => {
  process.stdin.unref();
  process.stdout.unref();
  process.stderr.unref();
});
`);
  const { home, env } = scratchHome();
  const child = spawn(process.execPath, [entry[0], script], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  try {
    child.stdin.write(encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "fixture", version: "1" }, clientCapabilities: {} } }));
    child.stdin.write(encodeMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } }));
    await until(() => out.includes('"id":2'), "the session", 60_000);
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.kill("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    const code = await Promise.race([exited, new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still running"), 10_000); })]);
    clearTimeout(timer);
    assert.equal(code, 143);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a signalled adapter waits past its grace period for a running verification to finish stopping", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-acp-verify-shutdown-"));
  const repo = makeRepo();
  const script = path.join(dir, "verify.mts");
  const started = path.join(dir, "started");
  const cleaned = path.join(dir, "cleaned");
  // The runner stands for a worker that needs 1.5 s after the stop to remove its scratch trees: longer than the
  // 300 ms grace, shorter than the bound a running verification is given.
  fs.writeFileSync(script, `
import fs from "node:fs";
import { runAcpStdio } from ${JSON.stringify(path.join(cli, "src/acp_stdio.ts"))};
import { encodeEvent } from ${JSON.stringify(path.join(cli, "src/protocol.ts"))};
import { mergePolicies } from ${JSON.stringify(path.join(cli, "src/core/managed_policy.ts"))};
runAcpStdio({
  config: { endpoint: "http://127.0.0.1:1/v1", model: "m", workspace: ${JSON.stringify(repo)}, shell: "bash", approvalMode: "review", authoritativeVerifierCommand: "npm test" },
  version: "test", shutdownGraceMs: 300,
  verifyDeps: {
    policy: () => mergePolicies(),
    run: (_job, signal) => new Promise((resolve) => {
      fs.writeFileSync(${JSON.stringify(started)}, "");
      signal.addEventListener("abort", () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(cleaned)}, ""); resolve({ interrupted: true }); }, 1500), { once: true });
    }),
  },
  createSidecar: (_config, _resume, write) => ({
    start() { write(encodeEvent({ type: "session.state", session: ${JSON.stringify(SESSION)}, workspace: ${JSON.stringify(repo)}, workspace_name: "fixture", model: "m", mode: "review", git: null, busy: false })); },
    handleLine() { return Promise.resolve(); },
  }),
});
`);
  const { home, env } = scratchHome();
  const child = spawn(process.execPath, [entry[0], script], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  try {
    child.stdin.write(encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "fixture", version: "1" }, clientCapabilities: {} } }));
    child.stdin.write(encodeMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: repo, mcpServers: [] } }));
    await until(() => out.includes('"id":2'), "the session", 60_000);
    child.stdin.write(encodeMessage({ jsonrpc: "2.0", id: 3, method: "_nexus/verify", params: { sessionId: SESSION } }));
    await until(() => fs.existsSync(started), "the verification starting");
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.kill("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    const code = await Promise.race([exited, new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still running"), 10_000); })]);
    clearTimeout(timer);
    assert.equal(code, 143);
    assert.ok(fs.existsSync(cleaned), "the process exited before the verification had finished stopping");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const target of [dir, repo, home]) fs.rmSync(target, { recursive: true, force: true });
  }
});


// DR52: receipts stay distinct and ordered.
const promptParams = (text: string) => ({ sessionId: SESSION, prompt: [{ type: "text", text }] });
const submits = (adapter: ReturnType<typeof fakeAdapter>) => adapter.commands.filter((command) => command.type === "prompt.submit");
const endTurn = (adapter: ReturnType<typeof fakeAdapter>, commandId: string, execution = "COMPLETED") =>
  adapter.sidecarEvent({ type: "turn.result", turn_id: commandId, heading: execution, line: "", turn: { execution, outcome: "NOT_ESTABLISHED" }, model_summary: null, saved: false });
const answerReceipt = (adapter: ReturnType<typeof fakeAdapter>, commandId: string, title = "evidence") =>
  adapter.sidecarEvent({ type: "receipt", id: `acp-receipt-${commandId}`, sections: [{ title, rows: [["note", commandId]] }] });

test("every accepted turn owns a distinct receipt, whatever its request id looks like or whether it was reused", async () => {
  const long = "x".repeat(180);
  const ids: Array<number | string> = [3, "3", `${long}a`, `${long}b`, 3];
  const adapter = fakeAdapter(() => {});
  try {
    await adapter.open();
    const receiptIds: string[] = [];
    for (const [index, id] of ids.entries()) {
      adapter.send({ jsonrpc: "2.0", id, method: "session/prompt", params: promptParams(`turn ${index}`) });
      await until(() => submits(adapter).length === index + 1 && true, `prompt ${index} reaching the sidecar`);
      const commandId = submits(adapter)[index].id;
      endTurn(adapter, commandId, index === 0 ? "INTERRUPTED" : "COMPLETED");
      await until(() => adapter.commands.some((command) => command.type === "receipt" && command.id === `acp-receipt-${commandId}`), `receipt ${index} being fetched`);
      answerReceipt(adapter, commandId);
      const reply = await until(() => messages(adapter.output).filter((item) => item.id === id && item.result).at(index === 4 ? 1 : 0), `prompt ${index}'s answer`);
      assert.equal(typeof reply.id, typeof id, "the reply carries the request id's exact type");
      receiptIds.push(reply.result._meta["nexus/verification"].receipt_id);
    }
    assert.equal(new Set(submits(adapter).map((command) => command.id)).size, ids.length, "each turn has its own identity");
    assert.equal(new Set(receiptIds).size, ids.length, "each turn has its own receipt");
    let next = 100;
    for (const [index, receiptId] of receiptIds.entries()) {
      const askId = next++;
      adapter.send({ jsonrpc: "2.0", id: askId, method: "_nexus/receipt/get", params: { sessionId: SESSION, receiptId } });
      const got = await until(() => messages(adapter.output).find((item) => item.id === askId && item.result), `receipt ${index}`);
      assert.equal(got.result.receipt_id, receiptId);
      assert.equal(got.result.verification.execution, index === 0 ? "INTERRUPTED" : "COMPLETED");
      assert.equal(got.result.sections[0].rows[0][1], submits(adapter)[index].id, "the receipt holds its own turn's evidence");
    }
  } finally {
    await adapter.server.close();
  }
});

test("a new prompt waits for the previous receipt: no reply is lost and the latest receipt stays the latest turn's", async () => {
  const adapter = fakeAdapter(() => {});
  try {
    await adapter.open();
    adapter.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: promptParams("first") });
    await until(() => submits(adapter).length === 1, "the first prompt");
    const first = submits(adapter)[0].id;
    endTurn(adapter, first);
    await until(() => adapter.commands.some((command) => command.type === "receipt"), "the first receipt being fetched");

    adapter.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: promptParams("second") });
    const refused = await until(() => messages(adapter.output).find((item) => item.id === 4), "the second prompt's refusal");
    assert.match(refused.error?.message ?? "", /still finishing/);
    assert.equal(submits(adapter).length, 1, "the refused prompt never reached the sidecar");

    answerReceipt(adapter, first);
    const answered = await until(() => messages(adapter.output).find((item) => item.id === 3 && item.result), "the first prompt's answer");
    adapter.send({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: promptParams("second again") });
    await until(() => submits(adapter).length === 2, "the second prompt after the first finished");
    const second = submits(adapter)[1].id;
    endTurn(adapter, second);
    await until(() => adapter.commands.filter((command) => command.type === "receipt").length === 2, "the second receipt being fetched");
    answerReceipt(adapter, second);
    await until(() => messages(adapter.output).find((item) => item.id === 5 && item.result), "the second prompt's answer");

    adapter.send({ jsonrpc: "2.0", id: 6, method: "_nexus/receipt/get", params: { sessionId: SESSION } });
    const latest = await until(() => messages(adapter.output).find((item) => item.id === 6 && item.result), "the latest receipt");
    assert.equal(latest.result.sections[0].rows[0][1], second);
    adapter.send({ jsonrpc: "2.0", id: 7, method: "_nexus/receipt/get", params: { sessionId: SESSION, receiptId: answered.result._meta["nexus/verification"].receipt_id } });
    const original = await until(() => messages(adapter.output).find((item) => item.id === 7 && item.result), "the first receipt");
    assert.equal(original.result.sections[0].rows[0][1], first);
  } finally {
    await adapter.server.close();
  }
});

test("a receipt that never arrives is answered as missing evidence, a late reply changes no other turn, and a reused request id keeps its own receipt", async () => {
  const adapter = fakeAdapter(() => {}, { receiptTimeoutMs: 20 });
  try {
    await adapter.open();
    adapter.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: promptParams("first") });
    await until(() => submits(adapter).length === 1, "the first prompt");
    const first = submits(adapter)[0].id;
    endTurn(adapter, first);
    const timedOut = await until(() => messages(adapter.output).find((item) => item.id === 3 && item.result), "the first answer after the receipt timed out");
    const firstReceipt = timedOut.result._meta["nexus/verification"].receipt_id;

    // The same request id is used again once its first use has been answered.
    adapter.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: promptParams("second") });
    await until(() => submits(adapter).length === 2, "the second prompt");
    const second = submits(adapter)[1].id;
    endTurn(adapter, second);
    await until(() => adapter.commands.filter((command) => command.type === "receipt").length === 2, "the second receipt being fetched");
    answerReceipt(adapter, first, "late");
    answerReceipt(adapter, second);
    await until(() => messages(adapter.output).filter((item) => item.id === 3 && item.result).length === 2, "the second answer");
    const secondReceipt = messages(adapter.output).filter((item) => item.id === 3 && item.result)[1].result._meta["nexus/verification"].receipt_id;
    assert.notEqual(secondReceipt, firstReceipt, "a reused request id does not reuse a receipt");

    adapter.send({ jsonrpc: "2.0", id: 5, method: "_nexus/receipt/get", params: { sessionId: SESSION, receiptId: firstReceipt } });
    const early = await until(() => messages(adapter.output).find((item) => item.id === 5 && item.result), "the first receipt");
    assert.deepEqual(early.result.sections, [], "the first turn stays without evidence; the late reply was not attached to it or to another turn");
    adapter.send({ jsonrpc: "2.0", id: 6, method: "_nexus/receipt/get", params: { sessionId: SESSION, receiptId: secondReceipt } });
    const latest = await until(() => messages(adapter.output).find((item) => item.id === 6 && item.result), "the second receipt");
    assert.equal(latest.result.sections.length, 1);
    assert.equal(latest.result.sections[0].rows[0][1], second);
  } finally {
    await adapter.server.close();
  }
});

const sharedValidation = (commandId: string) => [
  { title: "Validation receipt", rows: [["receipt", "vr-shared"], ["status", "active"]] },
  { title: "evidence", rows: [["note", commandId]] },
];
const answerWithValidation = (adapter: ReturnType<typeof fakeAdapter>, commandId: string) =>
  adapter.sidecarEvent({ type: "receipt", id: `acp-receipt-${commandId}`, sections: sharedValidation(commandId) });
const waitReceiptFetch = (adapter: ReturnType<typeof fakeAdapter>, commandId: string) =>
  until(() => adapter.commands.some((command) => command.type === "receipt" && command.id === `acp-receipt-${commandId}`), `the receipt of ${commandId} being fetched`);

test("turns that share one validation receipt keep separate, retrievable receipts and the validation metadata", async () => {
  const adapter = fakeAdapter(() => {});
  try {
    await adapter.open();
    const ids: string[] = [];
    for (const [index, execution] of ["INTERRUPTED", "COMPLETED"].entries()) {
      adapter.send({ jsonrpc: "2.0", id: 10 + index, method: "session/prompt", params: promptParams(`turn ${index}`) });
      await until(() => submits(adapter).length === index + 1, `prompt ${index}`);
      const commandId = submits(adapter)[index].id;
      endTurn(adapter, commandId, execution);
      await waitReceiptFetch(adapter, commandId);
      answerWithValidation(adapter, commandId);
      const reply = await until(() => messages(adapter.output).find((item) => item.id === 10 + index && item.result), `answer ${index}`);
      const verification = reply.result._meta["nexus/verification"];
      assert.equal(verification.validation_receipt.id, "vr-shared", "the validation receipt is still reported");
      ids.push(verification.receipt_id);
    }
    assert.equal(ids[0], ids[1], "the validation receipt id is what verification.receipt_id reports, as documented");
    const turnKeys = submits(adapter).map((command) => `turn:${SESSION}:${command.id}`);
    for (const [index, receiptId] of turnKeys.entries()) {
      adapter.send({ jsonrpc: "2.0", id: 50 + index, method: "_nexus/receipt/get", params: { sessionId: SESSION, receiptId } });
      const got = await until(() => messages(adapter.output).find((item) => item.id === 50 + index && item.result), `lookup ${index}`);
      assert.equal(got.result.verification.execution, index === 0 ? "INTERRUPTED" : "COMPLETED");
      assert.equal(got.result.sections[1].rows[0][1], submits(adapter)[index].id);
    }
    // The shared validation id names the latest turn it covered.
    adapter.send({ jsonrpc: "2.0", id: 70, method: "_nexus/receipt/get", params: { sessionId: SESSION, receiptId: ids[0] } });
    const byValidation = await until(() => messages(adapter.output).find((item) => item.id === 70 && item.result), "lookup by the validation id");
    assert.equal(byValidation.result.verification.execution, "COMPLETED");
  } finally {
    await adapter.server.close();
  }
});

test("only the submitted turn's result answers a prompt: a replayed, missing or foreign result changes nothing", async () => {
  const adapter = fakeAdapter(() => {});
  try {
    await adapter.open();
    adapter.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: promptParams("first") });
    await until(() => submits(adapter).length === 1, "the first prompt");
    const first = submits(adapter)[0].id;
    endTurn(adapter, first, "INTERRUPTED");
    await waitReceiptFetch(adapter, first);
    answerReceipt(adapter, first);
    await until(() => messages(adapter.output).find((item) => item.id === 3 && item.result), "the first answer");

    adapter.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: promptParams("second") });
    await until(() => submits(adapter).length === 2, "the second prompt");
    const second = submits(adapter)[1].id;
    const receiptsBefore = adapter.commands.filter((command) => command.type === "receipt").length;
    endTurn(adapter, first, "INTERRUPTED"); // replay of the first turn's result
    adapter.sidecarEvent({ type: "turn.result", heading: "x", line: "", turn: { execution: "FAILED", outcome: "NOT_ESTABLISHED" }, model_summary: null, saved: false });
    endTurn(adapter, "acp-999", "FAILED");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(adapter.commands.filter((command) => command.type === "receipt").length, receiptsBefore, "no receipt is fetched for a result that is not the second turn's");
    assert.equal(messages(adapter.output).some((item) => item.id === 4), false, "the second prompt is still waiting");

    endTurn(adapter, second, "COMPLETED");
    await waitReceiptFetch(adapter, second);
    answerReceipt(adapter, second);
    const answered = await until(() => messages(adapter.output).find((item) => item.id === 4 && item.result), "the second answer");
    assert.equal(answered.result._meta["nexus/verification"].execution, "COMPLETED");
    assert.equal(answered.result._meta["nexus/verification"].turn_id, second);
  } finally {
    await adapter.server.close();
  }
});

test("a turn's completion is claimed once: duplicate results in one tick and a cancellation right after answer once", async () => {
  const adapter = fakeAdapter(() => {});
  try {
    await adapter.open();
    adapter.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: promptParams("first") });
    await until(() => submits(adapter).length === 1, "the first prompt");
    const first = submits(adapter)[0].id;
    endTurn(adapter, first);
    endTurn(adapter, first);
    await waitReceiptFetch(adapter, first);
    answerReceipt(adapter, first);
    await until(() => messages(adapter.output).find((item) => item.id === 3 && item.result), "the first answer");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(adapter.commands.filter((command) => command.type === "receipt").length, 1, "one receipt fetch for one turn");
    assert.equal(messages(adapter.output).filter((item) => item.id === 3).length, 1, "one answer");

    adapter.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: promptParams("second") });
    await until(() => submits(adapter).length === 2, "the second prompt");
    const second = submits(adapter)[1].id;
    endTurn(adapter, second);
    adapter.send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 4 } });
    await waitReceiptFetch(adapter, second);
    answerReceipt(adapter, second);
    await until(() => messages(adapter.output).some((item) => item.id === 4), "the second answer");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const answers = messages(adapter.output).filter((item) => item.id === 4);
    assert.equal(answers.length, 1, JSON.stringify(answers));
    assert.equal(answers[0].error, undefined, "the turn that had ended is not also answered as cancelled");
    assert.equal(adapter.commands.some((command) => command.type === "cancel"), false);

    adapter.send({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: promptParams("third") });
    await until(() => submits(adapter).length === 3, "a third prompt is accepted afterwards");
    assert.equal(messages(adapter.output).some((item) => item.id === 5 && item.error), false);
  } finally {
    await adapter.server.close();
  }
});

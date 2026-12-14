import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { makeRepo } from "./helpers/fixtures.js";
import { validate } from "./helpers/json_schema.js";
import type { SessionKind } from "../src/core/integrator_transport.js";
import { ExecutionSpine } from "../src/core/spine.js";
import { HookRegistry } from "../src/core/hooks.js";
import { createContextAdmission, IntegratorClient } from "../src/core/context_admission.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "peer-"));
const previous = process.env.HOME;
process.env.HOME = path.join(root, "home");
const dir = path.join(process.env.HOME, ".config/nexus");
const workspace = path.join(root, "project");
const fixture = fileURLToPath(new URL("fixtures/integrator/peer.py", import.meta.url));
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(workspace);
after(() => {
  if (previous === undefined) delete process.env.HOME;
  else process.env.HOME = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function setup(t: import("node:test").TestContext, mode: string, required: boolean, name = "peer", kind: SessionKind = "agent") {
  const log = path.join(root, mode + required + name);
  const command = ["python3", "-I", fixture, mode, log, name];
  fs.writeFileSync(path.join(dir, "integrators.json"), JSON.stringify({ version: 1,
    integrators: [{ command, name, required, decision_deadline_ms: 1000 }] }), { mode: 0o600 });
  const hooks = new HookRegistry({ workspace: () => workspace, readOnly: () => false, permissionMode: () => "review", sessionId: () => "stable" });
  const notices: string[] = [];
  const integrator = new IntegratorClient({ kind, sessionId: "stable", workspace: () => workspace, mode: () => "review", notify: text => notices.push(text) });
  t.after(() => integrator.close());
  const spine = new ExecutionSpine({ hooks: { contextAdmission: createContextAdmission({ hooks, integrator }), evidenceEmission: hooks.postToolEmission } });
  let calls = 0;
  spine.registerHandler("read_file", async () => { calls++; return { success: true, output: "read" }; });
  const run = (extra = {}) => spine.execute({ invocationId: "one", toolName: "read_file", args: { path: "a" } }, { workspaceRoot: workspace, ...extra });
  return { run, notices, spine, calls: () => calls, requests: () => fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) };
}

for (const required of [true, false]) {
  for (const [mode, failure] of Object.entries({ none: "", deny: "DENIED", escalate: "ESCALATION_NO_OPERATOR",
    allow: "MALFORMED", garbage: "MALFORMED", wrong: "MALFORMED", overflow: "MALFORMED",
    timeout: "TIMEOUT", crash: "UNAVAILABLE", mismatch: "UNAVAILABLE" })) {
    test(mode + " required=" + required, async t => {
      const peer = setup(t, mode, required);
      const receipt = await peer.run();
      const blocked = failure && (required || mode === "deny" || mode === "escalate");
      assert.equal(receipt.denialReason, blocked ? "INTEGRATOR_" + failure : undefined, receipt.error);
      assert.equal(peer.calls(), blocked ? 0 : 1);
      assert.equal(receipt.integrator?.name, "peer");
      assert.equal(receipt.integrator?.required, required);
      if (mode === "deny") assert.match(receipt.error!, /data.*"peer says stop"/);
      if (failure && !blocked) assert.ok(peer.notices.some(text => text.includes(failure)));
      if (mode === "escalate") assert.ok((await peer.run({ confirmIntegrator: async () => true })).success);
    });
  }
  test("restart window required=" + required, async t => {
    const peer = setup(t, "crash", required, "restart");
    for (let i = 0; i < 6; i++) await peer.run();
    assert.equal(peer.requests().filter(r => r.type === "hello").length, 4);
  });
}
test("rewrite repeats admission with original id and cannot execute", async t => {
  const peer = setup(t, "rewrite", true);
  const receipt = await peer.run({ middleware: (_: string, args: object, next: Function) => next({ ...args, path: "other" }) });
  assert.equal(receipt.denialReason, "MIDDLEWARE_REWRITE_DENIED");
  assert.match(receipt.error!, /INTEGRATOR_DENIED/);
  assert.equal(peer.calls(), 0);
  const [, first, second] = peer.requests();
  assert.equal(first.call_id, second.call_id);
  assert.equal(second.rewrite, true);
  assert.equal(second.tool_input.path, "other");
});

test("none never overrides authority and provenance names cannot affect that decision", async t => {
  for (const name of ["first", "second"]) {
    const peer = setup(t, "none", true, name);
    peer.spine.setHook("authorityAdmission", async () => ({ admitted: false, reason: "independent refusal" }));
    const receipt = await peer.run();
    assert.equal(receipt.status, "DENIED");
    assert.equal(receipt.error, "independent refusal");
    assert.equal(receipt.integrator?.name, name);
    assert.equal(receipt.integrator?.version, "0.1");
    assert.equal(peer.calls(), 0);
  }
});

test("an unknown tool is reported with redacted input and cannot execute", async t => {
  const peer = setup(t, "none", true, "unknown");
  const secret = "sk-" + "x".repeat(32);
  const result = await peer.spine.execute({ toolName: "unknown_tool", args: { value: secret } }, { workspaceRoot: workspace });
  assert.equal(result.success, false);
  const [, request] = peer.requests();
  assert.equal(request.known_tool, false);
  assert.equal(JSON.stringify(request).includes(secret), false);
});

test("one process serves concurrent calls with unique attempt ids and a stable session", async t => {
  const peer = setup(t, "none", true, "concurrent");
  const receipts = await Promise.all([peer.run(), peer.run()]);
  assert.ok(receipts.every(r => r.success));
  const messages = peer.requests();
  assert.deepEqual(messages.map(m => m.type), ["hello", "decide", "decide"]);
  assert.notEqual(messages[1].call_id, messages[2].call_id);
  assert.equal(messages[1].session_id, messages[2].session_id);
  assert.equal(messages[1].known_tool, true);
});

test("optional admission cancellation still cancels the call", async t => {
  const peer = setup(t, "timeout", false, "cancel");
  const controller = new AbortController();
  const pending = peer.run({ integratorSignal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  assert.equal((await pending).denialReason, "INTEGRATOR_CANCELLED");
  assert.equal(peer.calls(), 0);
});

test("a command hook refusal stops admission before spawning the peer", async t => {
  const peer = setup(t, "none", true, "never");
  const file = path.join(dir, "hooks.json");
  fs.writeFileSync(file, "{", { mode: 0o600 });
  t.after(() => fs.unlinkSync(file));
  assert.equal((await peer.run()).denialReason, "HOOKS_CONFIG_INVALID");
  assert.throws(peer.requests, { code: "ENOENT" });
});

test("rewrite keeps both hook records and a hook denial skips the second decision", async t => {
  const peer = setup(t, "none", true, "command");
  const file = path.join(dir, "hooks.json");
  const command = ["python3", "-I", "-c", "import json,sys; sys.exit(2 if json.load(sys.stdin)['tool_input']['path']=='other' else 0)"];
  fs.writeFileSync(file, JSON.stringify({ version: 1, hooks: { "pre-tool": [{ name: "check", tools: ["read_file"], command }] } }), { mode: 0o600 });
  t.after(() => fs.unlinkSync(file));
  const receipt = await peer.run({ middleware: (_: string, args: object, next: Function) => next({ ...args, path: "other" }) });
  assert.equal(receipt.denialReason, "MIDDLEWARE_REWRITE_DENIED", receipt.error);
  assert.equal(peer.calls(), 0);
  assert.deepEqual(peer.requests().map(row => row.type), ["hello", "decide"]);
  assert.equal(receipt.hooks?.length, 2);
});

for (const kind of ["agent", "subagent", "operation_unit", "sidecar", "acp", "serve_mcp", "bang_command"] as const) {
  test("published handshake and decision match " + kind, async t => {
    const inferred = kind === "operation_unit" || kind === "bang_command" || kind === "subagent";
    const peer = setup(t, "deny", true, kind, inferred ? "agent" : kind);
    let cwd = workspace;
    if (kind === "operation_unit") {
      const repo = makeRepo();
      t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
      cwd = path.join(repo, ".nexus/worktrees/op-demo/units/first");
      execFileSync("git", ["worktree", "add", "-q", "-b", "nexus/op-demo/first", cwd], { cwd: repo });
    }
    const actor = kind === "bang_command" ? "operator" : kind === "subagent" ? "subagent" : "agent";
    const receipt = await peer.spine.execute({ actor, toolName: "read_file", args: { path: "a" } }, { workspaceRoot: cwd });
    assert.equal(receipt.denialReason, "INTEGRATOR_DENIED");
    assert.equal(peer.calls(), 0);
    const schema = JSON.parse(fs.readFileSync("../docs/protocol/integrator-v1.schema.json", "utf8"));
    const messages = peer.requests();
    assert.deepEqual(messages.map(m => m.type), ["hello", "decide"]);
    for (const message of messages) {
      assert.equal(message.session_kind, kind);
      assert.deepEqual(validate(message, schema), []);
    }
  });
}

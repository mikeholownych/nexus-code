import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ExecutionSpine } from "../src/core/spine.js";
import { HookRegistry } from "../src/core/hooks.js";
import { createContextAdmission, createEvidenceEmission, forIntegrator, IntegratorClient } from "../src/core/context_admission.js";
import { EVENT_QUEUE_LIMIT } from "../src/core/integrator_transport.js";
import { completeJsonLines } from "./helpers/expected_errors.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "events-"));
const previous = process.env.HOME;
process.env.HOME = path.join(root, "home");
const dir = path.join(process.env.HOME, ".config/nexus");
const workspace = path.join(root, "project");
const fixture = fileURLToPath(new URL("fixtures/integrator/events_peer.py", import.meta.url));
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(workspace);
after(() => {
  if (previous === undefined) delete process.env.HOME;
  else process.env.HOME = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function parsePeerRows(text: string) {
  return completeJsonLines(text, line => line.startsWith("{"));
}

test("peer log readers wait for complete newline-terminated records", () => {
  assert.deepEqual(parsePeerRows('{"type":"hello"}\n{"type":'), [{ type: "hello" }]);
  assert.deepEqual(parsePeerRows('{"type":"hello"}\n{"type":"event"}'), [{ type: "hello" }], "Peer log consumed a valid but unterminated record");
  assert.deepEqual(parsePeerRows('{"type":"hello"}\n{"type":"event"}\n'),
    [{ type: "hello" }, { type: "event" }]);
  assert.throws(() => parsePeerRows('{"type":}\n'), SyntaxError);
  assert.deepEqual(parsePeerRows('diagnostic\n{"type":"event"}\n'), [{ type: "event" }]);
});

function setup(t: import("node:test").TestContext, mode: string, options: { events?: boolean; required?: boolean; deadline?: number } = {}) {
  const { events = true, required = true, deadline = 1000 } = options;
  const name = "peer";
  const log = path.join(root, mode + events + required);
  fs.writeFileSync(path.join(dir, "integrators.json"), JSON.stringify({ version: 1,
    integrators: [{ command: ["python3", "-I", fixture, mode, log, name], name, required, events, decision_deadline_ms: deadline }] }), { mode: 0o600 });
  const hooks = new HookRegistry({ workspace: () => workspace, readOnly: () => false, permissionMode: () => "review", sessionId: () => "stable" });
  const notices: string[] = [];
  const integrator = new IntegratorClient({ kind: "agent", sessionId: "stable", workspace: () => workspace, mode: () => "review", notify: text => notices.push(text) });
  t.after(() => integrator.close());
  const spine = new ExecutionSpine({ hooks: { contextAdmission: createContextAdmission({ hooks, integrator }),
    evidenceEmission: createEvidenceEmission({ emit: hooks.postToolEmission, integrator }) } });
  spine.registerHandler("read_file", async () => ({ success: true, output: "read sk-" + "x".repeat(32) + " " + "y".repeat(6000) }));
  const run = (extra: Record<string, unknown> = {}, args: Record<string, unknown> = { path: "a" }, invocationId = "one") =>
    spine.execute({ invocationId, toolName: "read_file", args }, { workspaceRoot: workspace, ...extra });
  // The peer may be mid-write: a line that is not complete JSON yet is simply not there yet.
  const rows = () => (fs.existsSync(log) ? parsePeerRows(fs.readFileSync(log, "utf8")) : []);
  const until = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await new Promise(r => setTimeout(r, 50)); };
  return { run, rows, until, integrator, spine, notices };
}

test("a receipt is streamed with capped, redacted output", async t => {
  const peer = setup(t, "none");
  const receipt = await peer.run();
  assert.ok(receipt.success);
  await peer.until(() => peer.rows().some(row => row.type === "event"));
  const event = peer.rows().find(row => row.type === "event");
  assert.equal(event.schema_version, 1);
  assert.equal(event.session_id, "stable");
  assert.equal(event.event.kind, "receipt");
  assert.equal(event.event.invocation_id, "one");
  assert.equal(event.event.status, "COMPLETED");
  assert.ok(event.event.output.length <= 4096);
  assert.equal(event.event.output.includes("x".repeat(32)), false);
});

test("events are off unless the registration asks for them", async t => {
  const peer = setup(t, "none", { events: false });
  await peer.run();
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(peer.rows().map(row => row.type), ["hello", "decide"]);
});

test("a peer that does not accept events never receives them and the gap is counted", async t => {
  const peer = setup(t, "noevents");
  await peer.run();
  await peer.until(() => peer.integrator.droppedEvents() > 0);
  assert.equal(peer.integrator.droppedEvents(), 1);
  assert.equal(peer.rows().some(row => row.type === "event"), false);
});

test("a dead peer drops events without delaying or failing an optional call", async t => {
  const peer = setup(t, "dead", { required: false });
  const started = Date.now();
  const receipt = await peer.run();
  assert.ok(receipt.success);
  assert.ok(Date.now() - started < 1500);
  await peer.until(() => peer.integrator.droppedEvents() > 0);
  assert.ok(peer.integrator.droppedEvents() >= 1);
});

test("a peer that never reads cannot make the queue grow or block the caller", async t => {
  const peer = setup(t, "slow", { required: false });
  const flood = EVENT_QUEUE_LIMIT * 3;
  const started = Date.now();
  for (let i = 0; i < flood; i++) peer.integrator.observe({ kind: "receipt", n: i, pad: "p".repeat(512) });
  assert.ok(Date.now() - started < 2000, "observe must not wait for the peer");
  await peer.until(() => peer.rows().some(row => row.type === "hello"));
  // Whatever the pipe took plus the queue bound is all that can be held; the rest is counted, never silent.
  assert.ok(peer.integrator.droppedEvents() >= flood - EVENT_QUEUE_LIMIT - 400, String(peer.integrator.droppedEvents()));
});

test("annotations are stored untrusted by id and hash, and malformed ones are dropped", async t => {
  const peer = setup(t, "annotate");
  const receipt = await peer.run();
  assert.ok(receipt.success, "an annotation never changes the decision");
  assert.deepEqual(receipt.integratorAnnotations?.map(({ id, sha256 }) => [id, sha256]),
    [["guard-receipt:1", "a".repeat(64)], ["second", "b".repeat(64)]]);
  for (const note of receipt.integratorAnnotations!) {
    assert.equal(note.untrusted, true);
    assert.equal(note.source, "peer");
    assert.deepEqual(Object.keys(note).sort(), ["call_id", "id", "sha256", "source", "untrusted"]);
  }
  assert.equal(receipt.integrator?.decision, "none");
});

test("no annotations means no field on the receipt", async t => {
  const peer = setup(t, "none");
  assert.equal((await peer.run()).integratorAnnotations, undefined);
});

test("cancelling one call leaves the shared integrator process and the other pending call alone", async t => {
  const peer = setup(t, "late", { required: true, deadline: 5000 });
  const controller = new AbortController();
  const slow = peer.run({ integratorSignal: controller.signal }, { path: "slow" }, "slow");
  const other = peer.run({}, { path: "fast" }, "fast");
  setTimeout(() => controller.abort(), 100);
  assert.equal((await slow).denialReason, "INTEGRATOR_CANCELLED");
  const result = await other;
  assert.ok(result.success, result.error);
  // The late answer to the cancelled call is ignored, so a later call still works on the same process.
  assert.ok((await peer.run({}, { path: "later" }, "later")).success);
  assert.equal(peer.rows().filter(row => row.type === "hello").length, 1, "the integrator was not restarted");
});

test("a middleware rewrite keeps the annotations the first decision collected", async t => {
  const peer = setup(t, "rewrite_note");
  const receipt = await peer.run({ middleware: (_: string, args: object, next: Function) => next({ ...args, path: "b" }) });
  assert.deepEqual(receipt.integratorAnnotations?.map(note => note.id), ["guard-receipt:1", "second"]);
});

test("text handed to an integrator is redacted and capped", () => {
  const secret = "sk-" + "x".repeat(32);
  const text = forIntegrator("failed with " + secret + " " + "y".repeat(10000));
  assert.equal(text.includes(secret), false);
  assert.ok(text.length <= 4096);
});

test("the waiting notice appears only for a decision that is actually slow", async t => {
  const fast = setup(t, "none");
  await fast.run();
  assert.deepEqual(fast.notices, [], "a prompt decision says nothing");
  const slow = setup(t, "slowdecide", { deadline: 5000 });
  assert.ok((await slow.run()).success);
  assert.deepEqual(slow.notices, ["waiting for peer"]);
});

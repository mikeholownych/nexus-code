import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { ChildDetailStream, CHILD_DETAIL_MAX_BYTES, CHILD_DETAIL_MAX_EVENTS } from "../src/core/child_detail_stream.js";
import { parseCommand } from "../src/protocol.js";
import { AutonomousAgent } from "../src/agent.js";
import { startGateway, makeRepo } from "./helpers/fixtures.js";
import * as fs from "node:fs";

const a = { session: "s", parent: "p", child: "a" };
const b = { ...a, child: "b" };
test("DX3 snapshots isolate children and retain decisions through bounded gaps", () => {
  const stream = new ChildDetailStream();
  stream.append(a, "gate", "blocked");
  stream.append(b, "inputs", "other child");
  for (let i = 0; i < 300; i++) stream.append(a, "tool", "x".repeat(1800));
  const snap = stream.snapshot(a)!;
  assert.equal(snap.seq, 301);
  assert.equal(snap.decisions.gate, "blocked");
  assert.equal(snap.lost, true);
  assert.ok(snap.events.length <= CHILD_DETAIL_MAX_EVENTS);
  assert.ok(Buffer.byteLength(JSON.stringify(snap)) <= CHILD_DETAIL_MAX_BYTES);
  assert.ok(snap.events.every(e => e.child === "a"));
  assert.equal(stream.snapshot(b)!.seq, 1);
  assert.equal(stream.snapshot({ ...a, session: "old" }), undefined);
});
test("DX3 coalesces progress and returns independent snapshots", () => {
  const stream = new ChildDetailStream();
  stream.append(a, "progress", "one");
  stream.append(a, "progress", "two");
  const snap = stream.snapshot(a)!;
  assert.equal(snap.events.length, 1);
  assert.equal(snap.events[0].seq, 2);
  snap.events[0].text = "changed";
  assert.equal(stream.snapshot(a)!.events[0].text, "two");
});
test("DX3 bounds event count and preserves decisions after progress and late events", () => {
  const stream = new ChildDetailStream();
  stream.append(a, "approval", "declined");
  stream.append(a, "waiver", "none");
  for (let i = 0; i < 150; i++) stream.append(a, "tool", String(i));
  const snap = stream.snapshot(a)!;
  assert.equal(snap.events.length, 128);
  assert.equal(snap.events[0].seq, 25);
  assert.equal(snap.seq, 152);
  assert.equal(snap.decisions.approval, "declined");
  assert.equal(snap.decisions.waiver, "none");
  assert.equal(snap.lost, true);
});
test("DX3 validates subscription keys and redacts before storing", () => {
  assert.deepEqual(parseCommand(JSON.stringify({ v: 1, type: "child.subscribe", key: a })), { type: "child.subscribe", key: a });
  assert.throws(() => parseCommand(JSON.stringify({ v: 1, type: "child.subscribe", key: { ...a, child: "" } })), /Child detail requires a bounded session, parent and child key/);
  const stream = new ChildDetailStream();
  stream.append(a, "inputs", "API_KEY=sk-test-123456789012345678901234567890");
  assert.ok(!JSON.stringify(stream.snapshot(a)).includes("sk-test-123456789012345678901234567890"));
});
test("DX3 never restarts an active child's sequence when the journal is full", () => {
  const stream = new ChildDetailStream();
  for (let i = 0; i < 256; i++) stream.append({ ...a, child: String(i) }, "status", "running");
  assert.equal(stream.append(b, "status", "running"), undefined);
  assert.equal(stream.append({ ...a, child: "0" }, "tool", "read")!.seq, 2);
  stream.finish({ ...a, child: "0" });
  assert.ok(stream.append(b, "status", "running"));
  assert.equal(stream.snapshot({ ...a, child: "0" }), undefined);
});
for (const followed of [true, false]) test(followed
  ? "DX3 forwards actual child tool activity under the parent dispatch"
  : "DX3 does not inspect the receipt gate of a child that nobody follows", { timeout: 30_000 }, async (t) => {
  const repo = makeRepo({ "notes.txt": "A note.\n" });
  let probes = 0;
  const spawn = (ChildProcess.prototype as any).spawn;
  t.mock.method(ChildProcess.prototype as any, "spawn", function (this: ChildProcess, options: { args?: string[] }) {
    // By checkout: a probe that the test before this one queued can still start here.
    if (options.args?.some(arg => arg.includes("gate_probe")) && options.args.includes(repo)) probes++;
    return spawn.call(this, options);
  });
  const gateway = await startGateway((_n, request) => {
    const messages = request.messages ?? [];
    const child = messages.some((m: any) => String(m.content ?? "").includes("[Subagent Objective]"));
    const results = messages.filter((m: any) => m.role === "tool");
    if (child) return results.length
      ? { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Read the note." } }] }
      : { kind: "tools", calls: [{ name: "read_file", args: { path: "notes.txt" } }] };
    return results.length
      ? { kind: "text", content: "Done." }
      : { kind: "tools", calls: [{ name: "spawn_subagent", args: { prompt: "Read notes.txt." } }] };
  });
  const agent = new AutonomousAgent({
    endpoint: gateway.url, model: "m", maxSteps: 4, temperature: 0,
    workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true,
  });
  const starts: number[] = [];
  const details: Array<{ dispatch: number; kind: string; text: string }> = [];
  agent.setObserver({
    onToolStart: e => { if (e.tool === "spawn_subagent") starts.push(e.dispatch); },
    ...(followed ? { onChildDetail: (e: { dispatch: number; kind: string; text: string }) => { details.push(e); } } : {}),
  });
  try {
    await agent.runTurn("Inspect the note with a delegate.");
    assert.equal(starts.length, 1);
    assert.equal(probes > 0, followed);
    if (!followed) return;
    assert.ok(details.every(e => e.dispatch === starts[0]));
    assert.ok(details.some(e => e.kind === "inputs"));
    assert.ok(details.some(e => e.kind === "rules"));
    assert.ok(details.some(e => e.kind === "tool" && e.text.includes("read_file")));
    assert.ok(details.some(e => e.kind === "status" && e.text === "completed"));
  } finally {
    agent.shutdown();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

/** A parent that delegates once, and a child scripted by its own reply count. */
async function steeredChild(t: { after: (fn: () => void | Promise<void>) => void }, child: (turn: number, body: any, steer: (id: string, text: string, context?: string) => string) => any,
  options: { approvalMode?: "auto" | "review"; onStatus?: (text: string, steer: (id: string, text: string, context?: string) => string) => void } = {}) {
  const repo = makeRepo({ "notes.txt": "A note.\n" });
  let dispatch = 0, turns = 0;
  const bodies: any[] = [];
  let parentResult = "";
  const steer = (id: string, text: string, context = "") => agent.steerDelegatedChild(dispatch, id, text, context);
  const gateway = await startGateway((_n, request) => {
    const messages = request.messages ?? [];
    if (messages.some((m: any) => String(m.content ?? "").includes("[Subagent Objective]"))) {
      bodies.push(messages);
      return child(++turns, messages, steer);
    }
    const result = messages.find((m: any) => m.role === "tool");
    if (result) parentResult = String(result.content);
    return result ? { kind: "text", content: "Done." } : { kind: "tools", calls: [{ name: "spawn_subagent", args: { prompt: "Read notes.txt.", profile: options.approvalMode ? "implementer" : "researcher" } }] };
  });
  const agent = new AutonomousAgent({ endpoint: gateway.url, model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash",
    approvalMode: options.approvalMode ?? "auto", ...(options.approvalMode ? { worktree: true } : { fullAccess: true }) });
  agent.setObserver({
    onToolStart: e => { if (e.tool === "spawn_subagent") dispatch = e.dispatch; },
    onChildDetail: e => { if (e.kind === "status") options.onStatus?.(e.text, steer); },
  });
  t.after(async () => { agent.shutdown(); await gateway.close(); fs.rmSync(repo, { recursive: true, force: true }); });
  await agent.runTurn("Delegate it.");
  return { bodies, parentResult: () => parentResult, steer };
}

test("guidance that arrives while a delegate finishes is delivered before its report is accepted", { timeout: 60_000 }, async t => {
  for (const finish of [{ kind: "text", content: "First report." }, { kind: "tools", calls: [{ name: "task_completed", args: { summary: "First report." } }] }]) {
    const acks: string[] = [];
    const run = await steeredChild(t, (turn, _messages, steer) => {
      if (turn > 1) return { kind: "text", content: "Second report." };
      acks.push(steer("s1", "Also check the title."));
      return finish;
    });
    assert.deepEqual(acks, ["queued"]);
    assert.equal(run.bodies.length, 2);
    assert.match(JSON.stringify(run.bodies[1]), /\[Operator steering s1\]: Also check the title\./);
    assert.match(run.parentResult(), /Second report\./);
    assert.equal(run.steer("late", "Too late."), "rejected");
  }
});

test("guidance a stopped delegate never read is named in its result", { timeout: 60_000 }, async t => {
  const run = await steeredChild(t, (_turn, _messages, steer) => {
    steer("s1", "Also check the title.");
    return { kind: "text", content: "" };
  });
  assert.match(run.parentResult(), /operator guidance not delivered to the subagent: \[s1\] Also check the title\./);
});

test("an answer with attached files still counts as approval and follows every tool result", { timeout: 60_000 }, async t => {
  const acks: string[] = [];
  const run = await steeredChild(t, (turn, _messages, steer) => {
    if (turn === 1) {
      // The queue is already full when the question is raised: the answer must still get through.
      acks.push(steer("q1", "First."), steer("q2", "Second."), steer("q3", "Third."));
      return { kind: "tools", calls: [{ name: "write_file", args: { path: "a.txt", content: "x" } }, { name: "read_file", args: { path: "notes.txt" } }] };
    }
    return turn === 2 ? { kind: "tools", calls: [{ name: "write_file", args: { path: "a.txt", content: "x" } }] } : { kind: "text", content: "Written." };
  }, { approvalMode: "review", onStatus: (text, steer) => { if (text === "needs_input") setImmediate(() => acks.push(steer("answer", "approve", "\n\n[Attached file: plan.txt]\nThe plan."))); } });
  assert.deepEqual(acks, ["queued", "deferred", "rejected", "queued"]);
  const lastTool = run.bodies[2].filter((m: any) => m.role === "tool").at(-1);
  assert.match(String(lastTool.content), /a\.txt/);
  assert.doesNotMatch(String(lastTool.content), /^Error/);
  const second = run.bodies[1];
  const at = second.findIndex((m: any) => m.role === "user" && String(m.content).startsWith("[Operator answer to "));
  assert.ok(at > 0 && String(second[at].content).includes("The plan."));
  assert.deepEqual(second.slice(at - 2, at).map((m: any) => m.role), ["tool", "tool"]);
});

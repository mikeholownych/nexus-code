import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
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
test("DX3 forwards actual child tool activity under the parent dispatch", { timeout: 30_000 }, async () => {
  const repo = makeRepo({ "notes.txt": "A note.\n" });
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
    onChildDetail: e => details.push(e),
  });
  try {
    await agent.runTurn("Inspect the note with a delegate.");
    assert.equal(starts.length, 1);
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

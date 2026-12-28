import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer } from "../src/sidecar.js";
import { parseCommand } from "../src/protocol.js";
import { goalPauseLine } from "../src/core/goal_pause_line.js";
import { DEFAULT_CONTINUATION } from "../src/types.js";
import { makeRepo, makeHome, startGateway, waitForEvent } from "./helpers/fixtures.js";

test("RH-QUEUE and RH-STEER validate bounded attachment and child identities", () => {
  const parse = (command: object) => parseCommand(JSON.stringify({ v: 1, ...command }));
  const ids = Array.from({ length: 8 }, (_, i) => `a${i}`);
  assert.deepEqual((parse({ type: "steer", id: "s", text: "hello", attachment_ids: ids }) as any).attachment_ids, ids);
  assert.throws(() => parse({ type: "steer", id: "s", text: "hello", attachment_ids: [...ids, "extra"] }), /up to 8 distinct attachment ids/);
  assert.throws(() => parse({ type: "steer", id: "s", text: "hello", attachment_ids: ["a", "a"] }), /up to 8 distinct attachment ids/);
  assert.equal((parse({ type: "child.steer", id: "s", child_id: "child", text: "hello", attachment_ids: ids }) as any).child_id, "child");
  assert.throws(() => parse({ type: "child.steer", id: "s", text: "hello" }), /child\.steer requires a child id and text/);
});

test("RH-GOAL formats the same bounded pause sentence for both projections", () => {
  assert.equal(goalPauseLine({ status: "PAUSED", reason: "STALLED_DIFF", nextChoice: "Review the diff." }),
    "Paused: STALLED_DIFF · Review the diff.");
  assert.equal(goalPauseLine({ status: "ACTIVE", reason: null, nextChoice: null }), undefined);
});

test("RH-QUEUE returns unknown, refused, and cancelled attachment ids and keeps follow-ups separate", { timeout: 30000 }, async () => {
  const gateway = await startGateway(() => ({ kind: "text", content: "done", delayMs: 2000 }));
  const repo = makeRepo(), home = makeHome(), oldHome = process.env.HOME;
  process.env.HOME = home;
  const app = new ApplicationCore({ endpoint: gateway.url, model: "m", maxSteps: 4, temperature: 0,
    workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true, continuation: { ...DEFAULT_CONTINUATION } } as any);
  const events: any[] = [];
  const server = new SidecarServer({ app, mode: "auto", write: line => events.push(JSON.parse(line)), historyFile: path.join(home, "history") });
  const send = (command: object) => server.handleLine(JSON.stringify({ v: 1, ...command }));
  server.start();
  try {
    await send({ type: "steer", id: "unknown", text: "keep this", attachment_ids: ["missing"] });
    const rejected = await waitForEvent(events, e => e.type === "steer.ack" && e.id === "unknown");
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.text, "keep this");
    assert.deepEqual(rejected.attachment_ids, ["missing"]);
    await send({ type: "attachment.store", id: "store", attachment_id: "a", text: "attachment content" });
    await send({ type: "prompt.submit", id: "turn", text: "start" });
    await waitForEvent(events, e => e.type === "activity" && e.phase === "inference");
    app.getAgent().queueSteering = () => ({ status: "conflict", held: false, requirements: ["keep the API stable"] });
    await send({ type: "steer", id: "refused", text: "remove the API", attachment_ids: ["a"] });
    const refused = await waitForEvent(events, e => e.type === "steer.ack" && e.id === "refused");
    assert.equal(refused.status, "rejected");
    assert.equal(refused.text, "remove the API");
    assert.deepEqual(refused.attachment_ids, ["a"]);
    app.getAgent().queueSteering = () => ({ status: "no_active_turn" });
    await send({ type: "steer", id: "one", text: "first", attachment_ids: ["a"] });
    await send({ type: "steer", id: "two", text: "second", attachment_ids: ["a"] });
    await send({ type: "cancel" });
    for (const [id, text] of [["one", "first"], ["two", "second"]]) {
      const ack = await waitForEvent(events, e => e.type === "steer.ack" && e.id === id && e.status === "cancelled");
      assert.equal(ack.text, text);
      assert.deepEqual(ack.attachment_ids, ["a"]);
    }
    await server.idle();
  } finally {
    await send({ type: "cancel" });
    await server.idle();
    app.shutdown();
    await gateway.close();
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("RH-STEER targets only the live child and preserves the parent turn", { timeout: 45000 }, async () => {
  const repo = makeRepo({ "notes.txt": "note" }), home = makeHome(), oldHome = process.env.HOME;
  process.env.HOME = home;
  const gateway = await startGateway((_n, request) => {
    const messages = request.messages ?? [];
    const child = messages.some((m: any) => String(m.content ?? "").includes("[Subagent Objective]"));
    const results = messages.filter((m: any) => m.role === "tool");
    if (child) return results.length
      ? { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Read note." } }] }
      : { kind: "tools", calls: [{ name: "read_file", args: { path: "notes.txt" } }], delayMs: 700 };
    return results.length ? { kind: "text", content: "done" }
      : { kind: "tools", calls: [{ name: "spawn_subagent", args: { prompt: "Read notes.txt." } }] };
  });
  const app = new ApplicationCore({ endpoint: gateway.url, model: "m", maxSteps: 8, temperature: 0,
    workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true, continuation: { ...DEFAULT_CONTINUATION } } as any);
  const events: any[] = [];
  const server = new SidecarServer({ app, mode: "auto", write: line => events.push(JSON.parse(line)), historyFile: path.join(home, "history") });
  const send = (command: object) => server.handleLine(JSON.stringify({ v: 1, ...command }));
  server.start();
  try {
    await send({ type: "prompt.submit", id: "turn", text: "Inspect the note." });
    const start = await waitForEvent(events, e => e.type === "tool.start" && e.tool === "spawn_subagent", 30000);
    assert.ok(start.child_id);
    await waitForEvent(events, e => e.type === "child.status" && e.status === "running", 30000);
    await send({ type: "child.steer", id: "steer", child_id: start.child_id, text: "Include the note verbatim." });
    const ack = await waitForEvent(events, e => e.type === "steer.ack" && e.id === "steer");
    assert.equal(ack.status, "queued");
    assert.equal(ack.child_id, start.child_id);
    await server.idle();
    const end = events.find(e => e.type === "tool.end" && e.tool === "spawn_subagent");
    assert.equal(end?.child_id, start.child_id);
    assert.ok(gateway.requests.some((r: any) => r.messages?.some((m: any) => String(m.content).includes("Include the note verbatim."))));
    await send({ type: "child.steer", id: "late", child_id: start.child_id, text: "late" });
    assert.equal((await waitForEvent(events, e => e.type === "steer.ack" && e.id === "late")).status, "rejected");
  } finally {
    await send({ type: "cancel" });
    await server.idle();
    app.shutdown();
    await gateway.close();
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("RH-TURNS and RH-FORK count only settled turns in a prefix", async () => {
  const { SessionManager } = await import("../src/session.js");
  const { WorkspacePath } = await import("../src/core/workspace_path.js");
  const repo = makeRepo(), home = makeHome(), oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const sessions = new SessionManager(path.join(home, "sessions"), () => WorkspacePath.fromSelectedWorkspace(repo));
    const id = sessions.generateSessionId();
    sessions.saveSession({ id, title: "source", workspace: repo, model: "m", settledTurns: 2,
      messages: [
        { role: "user", content: "one", settledTurn: true }, { role: "assistant", content: "done" },
        { role: "user", content: "two", settledTurn: true }, { role: "assistant", content: "done" },
        { role: "user", content: "in flight" },
      ] } as any);
    const prefix = sessions.forkSession(id, { atMessage: 2 });
    const whole = sessions.forkSession(id);
    assert.equal(sessions.loadSession(prefix.id)?.settledTurns, 1);
    assert.equal(sessions.loadSession(whole.id)?.settledTurns, 2);
    assert.equal(sessions.loadSession(id)?.settledTurns, 2);
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

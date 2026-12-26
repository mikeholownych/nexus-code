/** RULES4/DX1: an attached interface gets rules and memory counts, only after negotiation, and never any text. */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer } from "../src/sidecar.js";
import { DEFAULT_CONTINUATION, type HarnessConfig } from "../src/types.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { addMemoryFact } from "../src/core/memory_store.js";
import { projectMemory } from "../src/core/memory_admission.js";
import { SnapshotCounter, summarizeMemory } from "../src/session_summaries.js";
import { makeHome, makeRepo, startGateway, type Reply } from "./helpers/fixtures.js";

async function withSidecar(files: Record<string, string>, script: (n: number) => Reply, run: (rig: { events: any[]; repo: string; home: string; send: (msg: object) => Promise<void>; server: SidecarServer }) => Promise<void>, prepare?: (repo: string, home: string) => void) {
  const gateway = await startGateway(script);
  const repo = makeRepo(files), home = makeHome(), previous = process.env.HOME;
  process.env.HOME = home;
  setWorkspaceTrusted(repo, true);
  try {
    prepare?.(repo, home);
  } catch (error) {
    await gateway.close();
    throw error;
  }
  const app = new ApplicationCore({ endpoint: gateway.url, model: "m", maxSteps: 10, temperature: 0, workspace: repo, shell: "bash", continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 }, approvalMode: "auto", fullAccess: true } as HarnessConfig);
  const events: any[] = [];
  const server = new SidecarServer({ app, mode: "auto", write: (line) => events.push(JSON.parse(line)), historyFile: path.join(home, "history") });
  server.start();
  try {
    await run({ events, repo, home, server, send: (msg) => server.handleLine(JSON.stringify({ v: 1, ...msg })) });
  } finally {
    await server.idle();
    app.shutdown();
    await gateway.close();
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    for (const dir of [repo, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
}
const init = { type: "initialize", id: "i1", client: { name: "test", version: "0" }, protocol_min: 1, protocol_max: 1 };
const states = (events: any[]) => events.filter((event) => event.type === "session.state");

test("rules counts follow the files a turn touches; nothing is sent before negotiation", { timeout: 60_000 }, async () => {
  await withSidecar({
    "AGENTS.md": "ROOT-RULE-TEXT\n", "src/a.ts": "export const a = 1;\n",
    ".nexus/rules/10-src.md": "---\npaths:\n  - src/**\n---\nSCOPED-RULE-TEXT\n",
  }, (n) => n === 1 ? { kind: "tools", calls: [{ name: "read_file", args: { path: "src/a.ts" } }] } : { kind: "text", content: "ok" }, async ({ events, send, server, repo }) => {
    assert.deepEqual([states(events)[0].rules, states(events)[0].memory], [undefined, undefined]);
    await send(init);
    const before = states(events).at(-1);
    assert.equal(before.rules.active, 1);
    assert.equal(before.memory, null, "no request yet: unknown, not zero");
    await send({ type: "prompt.submit", id: "t1", text: "Look at the source." });
    await server.idle();
    const after = states(events).at(-1);
    assert.equal(after.rules.active, 2);
    assert.equal(after.rules.budget, "ok");
    assert.ok(after.rules.sequence > before.rules.sequence && after.rules.generation !== before.rules.generation && /^[0-9a-f]{12}$/.test(after.rules.generation));
    assert.ok(after.rules.estimated_tokens > before.rules.estimated_tokens);
    assert.equal(after.memory.session_id, after.session);
    assert.equal(after.memory.limit_tokens, 6000);
    assert.equal(after.memory.subagent, null);
    fs.writeFileSync(path.join(repo, ".nexus/rules/20-bad.md"), "---\npaths: 7\n---\nBROKEN\n");
    await send({ type: "slash", id: "s1", command: "mode", args: "review" });
    const warned = states(events).at(-1);
    assert.ok(warned.rules.warnings > after.rules.warnings, "a rule file problem is counted");
    assert.doesNotMatch(JSON.stringify(states(events).map((event) => [event.rules, event.memory])), /RULE-TEXT|BROKEN|\.md|src\//);
  });
});

test("the running child's memory is shown apart from the parent's total and disappears with it", { timeout: 60_000 }, async () => {
  await withSidecar({ "a.txt": "a\n" }, (n) => n === 1
    ? { kind: "tools", calls: [{ name: "spawn_subagent", args: { prompt: "Read a.txt and report." } }] }
    : { kind: "text", content: "done" }, async ({ events, send, server }) => {
    await send(init);
    await send({ type: "prompt.submit", id: "t1", text: "Delegate it." });
    await server.idle();
    const children = states(events).map((event) => event.memory?.subagent).filter(Boolean);
    assert.ok(children.length > 0, JSON.stringify(events.filter((event) => event.type === "tool.end")));
    assert.ok(children[0].child_id && children[0].limit_tokens > 0 && children[0].omitted === 0);
    const last = states(events).at(-1).memory;
    assert.equal(last.subagent, null);
  });
});

test("memory counts name each slot's own use and what did not fit", async () => {
  await withSidecar({ "a.txt": "a\n" }, () => ({ kind: "text", content: "ok" }), async ({ repo, home }) => {
    const memory = projectMemory({ workspace: repo, homeDir: home, trusted: true, sessionId: "s1" });
    const counts = summarizeMemory(memory, { tokens: 0 }, true);
    assert.equal(counts.prefix.used_tokens + counts.recall.used_tokens > 0, true);
    assert.ok(counts.prefix.omitted > 0, "pinned facts past the prefix limit are counted");
    assert.ok(counts.prefix.used_tokens <= counts.prefix.limit_tokens);
    assert.equal(counts.warnings, memory.warnings.length + 1);
  }, (repo, home) => {
    for (let i = 0; i < 12; i++) addMemoryFact({ workspace: repo, homeDir: home, tier: "project", trusted: true, category: "architecture", pinned: true, statement: `Module src/m${i}.ts ${"word ".repeat(70)}`.trim() });
  });
});

test("a repeated snapshot keeps its number", () => {
  const counter = new SnapshotCounter();
  assert.deepEqual([{ a: 1 }, { a: 1 }, { a: 2 }].map((value) => counter.next(value)), [1, 1, 2]);
});

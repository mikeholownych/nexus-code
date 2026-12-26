/** M1: the session's recovery index survives compaction and restart, never carries old proof, and never adds project files unasked. */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { SessionManager } from "../src/session.js";
import { DEFAULT_CONTINUATION } from "../src/types.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { addMemoryFact, loadMemoryState } from "../src/core/memory_store.js";
import { encodeMemory } from "../src/core/memory_schema.js";
import { advanceWorkingSet, invariantId, publishWorkingMemory, restoreWorkingSet, toSessionDigest, toWorkingState, type WorkingFacts } from "../src/core/working_set.js";
import { memory } from "../src/slash/memory_commands.js";
import { makeRepo, startGateway, type Reply } from "./helpers/fixtures.js";

const FACTS: WorkingFacts = {
  sessionId: "s1", branch: "main", stage: "dev", outstandingRequirementIds: ["r1"], changedPaths: ["src/a.ts"],
  invariants: [{ id: "npm-test-1234abcd", candidateId: "c1" }], blockers: [], nextAction: "Write the parser",
};

test("the revision moves only when something changed; recent paths and failures are kept newest first", () => {
  const first = advanceWorkingSet(undefined, FACTS);
  assert.equal(first.revision, 1);
  assert.equal(advanceWorkingSet(first, FACTS), first);
  let set = first;
  for (let i = 0; i < 7; i++) set = advanceWorkingSet(set, { ...FACTS, changedPaths: [`src/${i}.ts`], newFailure: `check ${i}\n failed` });
  assert.deepEqual(set.failedAttempts, [6, 5, 4, 3, 2].map((i) => `check ${i} failed`));
  assert.deepEqual(set.changedPaths.slice(0, 2), ["src/6.ts", "src/5.ts"]);
  assert.equal(set.changedPaths.at(-1), "src/a.ts");
});

test("a restart turns an earlier pass into work to repeat and ignores foreign, newer or malformed records", () => {
  const saved = JSON.parse(JSON.stringify(advanceWorkingSet(undefined, FACTS)));
  const restored = restoreWorkingSet(saved, "s1")!;
  assert.deepEqual(restored.invariants, []);
  assert.deepEqual(restored.blockers.map((item) => item.kind), ["stale_proof"]);
  assert.match(toWorkingState(restored, "Goal").next_step ?? "", /stale proof: npm-test/);
  for (const bad of [null, "x", { ...saved, version: 2 }, { ...saved, sessionId: "other" }, { ...saved, changedPaths: [1] }, { ...saved, blockers: [{ kind: "run_this", detail: "x" }] }, { ...saved, invariants: undefined }]) {
    assert.equal(restoreWorkingSet(bad, "s1"), undefined);
  }
});

test("projections always fit their file limits and hold no secrets", () => {
  let set = advanceWorkingSet(undefined, { ...FACTS, changedPaths: Array.from({ length: 200 }, (_, i) => `${"deep/".repeat(60)}${i}.ts`) });
  const secret = `ghp_${"a1B2".repeat(9)}`;
  for (let i = 0; i < 5; i++) set = advanceWorkingSet(set, { ...FACTS, newFailure: `${i} token ${secret} ${"é".repeat(400)}` });
  const state = toWorkingState(set, "é".repeat(5000));
  assert.ok(encodeMemory("working", state).length <= 4096);
  assert.ok(state.active_goal?.endsWith("…"));
  const digest = toSessionDigest(set, "Goal", "VERIFIED", new Date(0));
  assert.ok(encodeMemory("digest", digest).length <= 1536);
  assert.doesNotMatch(JSON.stringify([set, state, digest]), new RegExp(secret));
});

function fixture(): { home: string; repo: string; restore: () => void } {
  const previous = process.env.HOME;
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-working-home-")));
  process.env.HOME = home;
  const repo = makeRepo({ "a.js": "exports.v = 1;\n" });
  setWorkspaceTrusted(repo, true);
  return { home, repo, restore: () => {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    for (const dir of [repo, home]) fs.rmSync(dir, { recursive: true, force: true });
  } };
}

test("the project mirror is written only where project memory is in use, and a refused write is reported", () => {
  const f = fixture();
  try {
    const set = advanceWorkingSet(undefined, FACTS);
    const publish = () => publishWorkingMemory({ workspace: f.repo, homeDir: f.home, set, goal: "Goal", settled: { outcome: "VERIFIED", now: new Date(0) } });
    assert.deepEqual(publish(), { written: false });
    assert.equal(fs.existsSync(path.join(f.repo, ".nexus")), false, "no project files appear unasked");
    addMemoryFact({ workspace: f.repo, homeDir: f.home, tier: "project", trusted: true, category: "pitfall", statement: "Run npm test before committing." });
    assert.deepEqual(publish(), { written: true });
    const loaded = loadMemoryState({ workspace: f.repo, homeDir: f.home, trusted: true, sessionId: "s1" });
    assert.deepEqual(loaded.working?.modified_files, ["src/a.ts"]);
    assert.deepEqual(loaded.digests.map((item) => [item.session_id, item.branch, item.touched_paths]), [["s1", "main", ["src/a.ts"]]]);
    fs.rmSync(path.join(f.repo, ".nexus/memory/working_state.json"));
    fs.mkdirSync(path.join(f.repo, ".nexus/memory/working_state.json"));
    const { problem } = publish();
    assert.ok(problem, "the reason is returned, not swallowed");
    const host = { app: { getConfig: () => ({ workspace: f.repo }), getAgent: () => ({ getMemoryMirrorProblem: () => problem }) }, mode: () => "review", sessionId: () => "s1" };
    const text = (args: string) => JSON.stringify(memory({ host, args } as any));
    assert.match(text("list project"), /working-memory file could not be updated/);
    assert.doesNotMatch(text("list project --json"), /could not be updated/);
  } finally { f.restore(); }
});

const tool = (name: string, args: Record<string, unknown>): Reply => ({ kind: "tools", calls: [{ name, args }] });

test("a restarted session shows the model what was changed and what must be proved again; a compaction keeps it", { timeout: 60_000 }, async () => {
  const f = fixture();
  const requests: any[] = [];
  const script: Reply[] = [
    tool("read_file", { path: "a.js" }), tool("edit_file", { path: "a.js", old_content: "1", new_content: "2" }), { kind: "text", content: "Changed." },
  ];
  const gateway = await startGateway((n, body) => { requests.push(structuredClone(body)); return script[n - 1] ?? { kind: "text", content: "ok" }; });
  const make = () => {
    const agent = new AutonomousAgent({
      endpoint: gateway.url, model: "fixture", maxSteps: 6, temperature: 0, workspace: f.repo, shell: "bash", approvalMode: "auto", fullAccess: true,
      continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 },
    } as any, 0, undefined, { durable: true });
    (agent as any).ui = new Proxy({}, { get: () => () => {} });
    return agent;
  };
  const working = (body: any) => body.messages.map((m: any) => String(m.content)).join("\n").split("Working Memory (session projection")[1];
  const first = make();
  let second: AutonomousAgent | undefined;
  try {
    await first.runTurn("Change the exported value.");
    assert.equal(working(requests.at(-1)), undefined, "an uncondensed conversation already shows its own work");
    const taskId = first.checkpointDurableState().taskId;
    const saved = first.checkpointDurableState();
    assert.deepEqual(saved.workingSet?.changedPaths, ["a.js"]);
    first.shutdown();

    second = make();
    await second.recoverFromTaskState(taskId);
    await second.runTurn("Continue.");
    assert.match(working(requests.at(-1)) ?? "", /Modified files: a\.js/);
    const again = second.checkpointDurableState().workingSet!;
    assert.deepEqual(again.changedPaths, saved.workingSet!.changedPaths, "nothing is lost across the restart");
    assert.ok(again.revision >= saved.workingSet!.revision);
    await second.compactNow(false);
    await second.runTurn("Continue again.");
    assert.match(working(requests.at(-1)) ?? "", /Modified files: a\.js/);
    assert.equal(second.getMessages().some((m) => String(m.content).includes("Working Memory (session projection")), false, "the projection never enters the stored conversation");
  } finally {
    second?.shutdown();
    await gateway.close();
    f.restore();
  }
});

test("a saved interactive session carries the index", () => {
  const f = fixture();
  try {
    const manager = new SessionManager(path.join(f.home, "sessions"));
    const workingSet = advanceWorkingSet(undefined, FACTS);
    manager.saveSession({ id: "s1", workspace: "/workspace", messages: [{ role: "system", content: "x" }, { role: "user", content: "y" }], workingSet });
    assert.deepEqual(restoreWorkingSet(manager.loadSession("s1")?.workingSet, "s1")?.changedPaths, ["src/a.ts"]);
  } finally { f.restore(); }
});

test("a check's identifier names an ordinary command and never a secret in it", () => {
  assert.match(invariantId("npm run test"), /^npm-run-test-[0-9a-f]{8}$/);
  const secret = `ghp_${"a1B2".repeat(9)}`;
  for (const command of [`npm test --token=${secret}`, `API_TOKEN=${secret} npm test`]) assert.match(invariantId(command), /^check-[0-9a-f]{8}$/, command);
});

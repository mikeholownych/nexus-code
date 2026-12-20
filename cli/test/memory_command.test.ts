import assert from "node:assert/strict";
import "./helpers/leak_guard.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeMemoryCommand } from "../src/memory_command.js";
import { findSlash, type SlashHost, type SlashReply } from "../src/slash/catalog.js";
import { routeSlash } from "../src/slash/router.js";
import { addMemoryFact, loadMemoryState, memoryPaths, saveWorkingState } from "../src/core/memory_store.js";
import { decodeMemory } from "../src/core/memory_schema.js";
import { buildConfig } from "../src/config.js";
import { AutonomousAgent } from "../src/agent.js";
import type { ChatMessage } from "../src/types.js";

function fixture(): { root: string; home: string; workspace: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-memory-command-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  return { root, home, workspace, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const NOW = new Date("2026-12-20T12:00:00.000Z");

test("/memory exposes list/show/add/pin/unpin/delete/prune with JSON, dry-run and read-only guards", () => {
  const f = fixture();
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  try {
    const addGlobal = executeMemoryCommand('add invariant "Always run make build" --global --json', options);
    assert.equal(addGlobal.success, true, addGlobal.output);
    assert.equal(addGlobal.mutated, true);
    const globalReport = JSON.parse(addGlobal.output);
    assert.equal(globalReport.fact.tier, "global");
    assert.equal(globalReport.fact.statement, "Always run make build");

    const addProject = executeMemoryCommand('add architecture "core/src/lib.rs owns the engine" --path "core/**" --pinned', options);
    assert.equal(addProject.success, true, addProject.output);
    assert.match(addProject.output, /Added project memory/);
    assert.match(addProject.output, /pinned/);
    const id = /Added project memory ([a-z0-9]+)/.exec(addProject.output)?.[1] ?? "";
    assert.ok(id);

    const listed = executeMemoryCommand("list", options);
    assert.equal(listed.success, true, listed.output);
    assert.match(listed.output, /Always run make build/);
    assert.match(listed.output, /core\/src\/lib\.rs owns the engine/);
    const json = JSON.parse(executeMemoryCommand("list --json", options).output);
    assert.equal(json.schemaVersion, 1);
    assert.equal(json.facts.length, 2);
    assert.ok(json.facts.every((item: { statement: string }, index: number) => !item.statement.includes("Bearer") && index >= 0));

    const shown = executeMemoryCommand(`show ${id}`, options);
    assert.equal(shown.success, true);
    assert.match(shown.output, /Pinned: yes/);
    assert.match(shown.output, /core\/src\/lib\.rs/);
    assert.equal(executeMemoryCommand("show missing", options).success, false);

    const unpinned = executeMemoryCommand(`unpin ${id}`, options);
    assert.equal(unpinned.success, true);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts[0]?.pinned, false);
    assert.equal(executeMemoryCommand(`pin ${id}`, options).success, true);

    const dry = executeMemoryCommand('add invariant "Dry run only" --global --dry-run', options);
    assert.equal(dry.success, true);
    assert.match(dry.output, /Would add/);
    assert.equal(dry.mutated, false);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).userFacts.length, 1);

    const readOnly = executeMemoryCommand('add invariant "Blocked edit" --global', { ...options, readOnly: true });
    assert.equal(readOnly.success, false);
    assert.match(readOnly.output, /Read-only/);
    assert.equal(executeMemoryCommand("list", { ...options, readOnly: true }).success, true);
    const secret = executeMemoryCommand('add invariant "Bearer abcdefghijklmnopqrstuvwxyz012345" --global', options);
    assert.equal(secret.success, false);
    assert.match(secret.output, /MEMORY_SECRET/);
    assert.ok(!secret.output.includes("abcdefghijklmnopqrstuvwxyz"));
    assert.equal(executeMemoryCommand(`add invariant "${"x".repeat(401)}" --global`, options).success, false);
    assert.equal(executeMemoryCommand('add invariant "unterminated', options).success, false);

    const deletePreview = JSON.parse(executeMemoryCommand(`delete ${id} --json`, options).output);
    assert.equal(deletePreview.deleted, false);
    assert.equal(deletePreview.pinned, true);
    assert.match(deletePreview.revision, /^[a-f0-9]{64}$/);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 1, "preview does not delete");
    assert.equal(executeMemoryCommand(`delete ${id} --confirm ${"0".repeat(64)}`, options).success, false);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 1, "stale confirmation does not delete");
    const confirmed = executeMemoryCommand(`delete ${id} --confirm ${deletePreview.revision}`, options);
    assert.equal(confirmed.success, true, confirmed.output);
    assert.equal(confirmed.mutated, true);
    assert.match(confirmed.output, /Archive records purged: 0/);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 0);

    addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "build_env", statement: "npm test builds cli/package.json", now: new Date("2026-01-01T00:00:00.000Z") });
    const prunePreview = executeMemoryCommand("prune --dry-run --json", options);
    assert.equal(prunePreview.success, true);
    const preview = JSON.parse(prunePreview.output);
    assert.equal(preview.candidates.length, 1);
    assert.equal(preview.removed.length, 0);
    const pruned = executeMemoryCommand("prune --json", options);
    assert.equal(pruned.success, true);
    assert.equal(JSON.parse(pruned.output).removed.length, 1);
    assert.match(executeMemoryCommand("list", { ...options, trusted: false }).output, /not trusted/);
    assert.throws(() => addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: false, category: "invariant", statement: "No trust" }), /MEMORY_UNTRUSTED/);
  } finally {
    f.cleanup();
  }
});

test("/memory is registered in the slash catalogue and routes through the shared handler", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  process.env.HOME = f.home;
  try {
    assert.ok(findSlash("memory"));
    const agent = { getConfig: () => ({ workspace: f.workspace, readOnly: false, approvalMode: "review" }) };
    const host = {
      app: { getConfig: () => ({ workspace: f.workspace, readOnly: false, approvalMode: "review" }), getAgent: () => agent },
      mode: () => "review",
      sessionId: () => "session-1",
    } as unknown as SlashHost;
    const outcome = await routeSlash(host, "memory", 'add invariant "Slash memory fact" --global --json', new AbortController().signal);
    assert.equal(outcome.kind, "reply");
    const reply = outcome as SlashReply;
    assert.equal(reply.command, "memory");
    assert.equal(reply.success, true, reply.output);
    assert.equal(JSON.parse(reply.output).fact.statement, "Slash memory fact");
    const listed = await routeSlash(host, "memory", "list --json", new AbortController().signal);
    assert.match((listed as SlashReply).output, /Slash memory fact/);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    f.cleanup();
  }
});

test("agent prompt orders memory after Markdown rules, survives reset/compaction and refreshes after /memory edits", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.writeFileSync(path.join(f.workspace, "AGENTS.md"), "PROJECT-RULE-MARKER");
  executeMemoryCommand('add invariant "GLOBAL-MEMORY-MARKER" --global', { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
  executeMemoryCommand('add invariant "PINNED-PROJECT-MEMORY-MARKER" --pinned', { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
  let agent: AutonomousAgent | undefined;
  try {
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", rulesMaxBytes: "1024", rulesMaxTokens: "512" });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const prompt = String(agent.getMessages()[0]?.content ?? "");
    assert.match(prompt, /PROJECT-RULE-MARKER/);
    assert.match(prompt, /GLOBAL-MEMORY-MARKER/);
    assert.match(prompt, /PINNED-PROJECT-MEMORY-MARKER/);
    assert.ok(prompt.indexOf("### Project Instructions") < prompt.indexOf("### Memory Prefix"), "memory prefix follows the rules block");
    assert.ok(prompt.indexOf("PROJECT-RULE-MARKER") < prompt.indexOf("GLOBAL-MEMORY-MARKER"));
    agent.resetConversation();
    const afterReset = String(agent.getMessages()[0]?.content ?? "");
    assert.match(afterReset, /PINNED-PROJECT-MEMORY-MARKER/);
    assert.match(afterReset, /PROJECT-RULE-MARKER/);
    const added = executeMemoryCommand('add invariant "NEW-SESSION-MEMORY" --global', { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    assert.equal(added.success, true);
    const addedFact = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).userFacts.find((fact) => fact.statement === "NEW-SESSION-MEMORY");
    assert.ok(addedFact);
    executeMemoryCommand('add invariant "UNSCOPED-RECALL-MARKER"', { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    saveWorkingState({ workspace: f.workspace, homeDir: f.home, trusted: true, state: { session_id: agent.getTaskId(), active_goal: "WORKING-MEMORY-MARKER", modified_files: [], verified_invariants: [], failed_attempts: [], next_step: "next", tokens: 20 } });
    agent.refreshMemoryPromptSection();
    assert.match(String(agent.getMessages()[0]?.content ?? ""), /PINNED-PROJECT-MEMORY-MARKER/);
    const requestMessages = (agent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages;
    const shaped = requestMessages.call(agent, [{ role: "system", content: String(agent.getMessages()[0]?.content ?? "") }, { role: "user", content: "hello" }]);
    const recallIndex = shaped.findIndex((message) => message.role === "system" && String(message.content).includes("UNSCOPED-RECALL-MARKER"));
    const workingIndex = shaped.findIndex((message) => message.role === "system" && String(message.content).includes("WORKING-MEMORY-MARKER"));
    const userIndex = shaped.findIndex((message) => message.role === "user");
    assert.ok(recallIndex > 0 && workingIndex > recallIndex && userIndex > workingIndex, shaped.map((m) => m.role).join(","));
    assert.equal(shaped.some((message) => message.role === "system" && String(message.content).includes("PROJECT-RULE-MARKER")), true);
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE;
    else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("read-only authority excludes project memory from prompt and slash inspection for a previously trusted workspace", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    executeMemoryCommand('add invariant "GLOBAL-READONLY-VISIBLE" --global', { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    executeMemoryCommand('add invariant "PROJECT-READONLY-HIDDEN" --pinned', { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    const config = buildConfig({ workspace: f.workspace, readOnly: true, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model" });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const prompt = String(agent.getMessages()[0]?.content ?? "");
    assert.match(prompt, /GLOBAL-READONLY-VISIBLE/);
    assert.ok(!prompt.includes("PROJECT-READONLY-HIDDEN"), "read-only prompt never receives project memory");
    const host = {
      app: { getConfig: () => ({ ...config, readOnly: true, approvalMode: "read-only" }), getAgent: () => agent },
      mode: () => "read-only",
      sessionId: () => agent!.getTaskId(),
    } as unknown as SlashHost;
    const listed = await routeSlash(host, "memory", "list --json", new AbortController().signal);
    const reply = listed as SlashReply;
    assert.equal(reply.success, true, reply.output);
    const report = JSON.parse(reply.output);
    assert.equal(report.trusted, false);
    assert.ok(report.facts.some((fact: { statement: string }) => fact.statement === "GLOBAL-READONLY-VISIBLE"));
    assert.ok(!reply.output.includes("PROJECT-READONLY-HIDDEN"));
    const denied = await routeSlash(host, "memory", 'add invariant "READONLY-ADD-DENIED" --global', new AbortController().signal);
    assert.equal((denied as SlashReply).success, false);
    assert.match((denied as SlashReply).output, /Read-only/);
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("request-time Recall receives active file targets and the current branch", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const { execFileSync } = await import("node:child_process");
  let agent: AutonomousAgent | undefined;
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: f.workspace });
    executeMemoryCommand('add invariant "SCOPED-RECALL-FACT" --path "src/**"', { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    const { saveSessionDigest } = await import("../src/core/memory_store.js");
    saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: {
        session_id: "prior-session", timestamp: "2026-12-19T12:00:00.000Z", branch: "main",
        summary: "PRIOR-BRANCH-DIGEST", touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 12,
      },
    });
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model" });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const requestMessages = (agent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages;
    const source: ChatMessage[] = [
      { role: "system", content: String(agent.getMessages()[0]?.content ?? "") },
      { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }) } }] },
      { role: "tool", tool_call_id: "call-1", name: "read_file", content: "fixture content" },
      { role: "user", content: "continue" },
    ];
    const shaped = requestMessages.call(agent, source);
    const recall = shaped.find((message) => message.role === "system" && String(message.content).includes("Memory Recall"));
    assert.ok(recall, "request-level projection includes a Recall slot");
    assert.match(String(recall?.content), /SCOPED-RECALL-FACT/);
    assert.match(String(recall?.content), /PRIOR-BRANCH-DIGEST/);
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("entering and leaving read-only authority rebuilds the stored prefix for project memory", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    executeMemoryCommand('add invariant "GLOBAL-TRANSITION" --global', { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    executeMemoryCommand('add invariant "PROJECT-TRANSITION" --pinned', { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    agent = new AutonomousAgent(config, 0, { durable: false });
    assert.match(String(agent.getMessages()[0]?.content ?? ""), /PROJECT-TRANSITION/);
    agent.setApprovalMode("read-only");
    const readOnlyPrompt = String(agent.getMessages()[0]?.content ?? "");
    assert.match(readOnlyPrompt, /GLOBAL-TRANSITION/);
    assert.ok(!readOnlyPrompt.includes("PROJECT-TRANSITION"), "stored prefix drops project memory on entering read-only");
    agent.setApprovalMode("review");
    assert.match(String(agent.getMessages()[0]?.content ?? ""), /PROJECT-TRANSITION/, "leaving read-only restores eligible project memory");
    agent.setCheckpointReadOnlyFallback(true);
    assert.ok(!String(agent.getMessages()[0]?.content ?? "").includes("PROJECT-TRANSITION"), "checkpoint fallback also rebuilds prefix");
    agent.setCheckpointReadOnlyFallback(false);
    assert.match(String(agent.getMessages()[0]?.content ?? ""), /PROJECT-TRANSITION/);
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("slash supersession omits omitted --pinned so the inherited pin is preserved", () => {
  const f = fixture();
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const first = JSON.parse(executeMemoryCommand('add invariant "Pinned slash fact" --pinned --json', options).output);
    assert.equal(first.fact.pinned, true);
    const successor = JSON.parse(executeMemoryCommand(`add invariant "Pinned slash successor" --supersedes ${first.fact.id} --json`, options).output);
    assert.equal(successor.fact.pinned, true);
    assert.equal(successor.fact.supersedes, first.fact.id);
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts;
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.pinned, true);
  } finally {
    f.cleanup();
  }
});

test("delete previews pinned facts and archive matches, requires matching confirmation, and honors dry-run", () => {
  const f = fixture();
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const added = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "ARCHIVE-MATCHED-PINNED-FACT", pinned: true, now: NOW,
    });
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(path.dirname(paths.projectArchive), { recursive: true });
    fs.writeFileSync(paths.projectArchive, JSON.stringify(added.fact) + "\n", { mode: 0o600 });
    const beforeFacts = fs.readFileSync(paths.projectFacts);
    const beforeArchive = fs.readFileSync(paths.projectArchive);

    const previewRun = executeMemoryCommand(`delete ${added.fact.id} --json`, options);
    assert.equal(previewRun.success, true, previewRun.output);
    assert.equal(previewRun.mutated, false);
    const preview = JSON.parse(previewRun.output);
    assert.equal(preview.tier, "project");
    assert.equal(preview.pinned, true);
    assert.equal(preview.archive_matches, 1);
    assert.equal(preview.deleted, false);

    const launchDryRun = executeMemoryCommand(`delete ${added.fact.id} --confirm ${preview.revision} --json`, { ...options, dryRun: true });
    assert.equal(launchDryRun.success, true, launchDryRun.output);
    assert.equal(launchDryRun.mutated, false);
    assert.equal(JSON.parse(launchDryRun.output).deleted, false);
    assert.deepEqual(fs.readFileSync(paths.projectFacts), beforeFacts, "launch dry-run keeps active facts unchanged");
    assert.deepEqual(fs.readFileSync(paths.projectArchive), beforeArchive, "launch dry-run keeps archives unchanged");

    const readOnlyConfirmed = executeMemoryCommand(`delete ${added.fact.id} --confirm ${preview.revision}`, { ...options, readOnly: true });
    assert.equal(readOnlyConfirmed.success, false);
    assert.match(readOnlyConfirmed.output, /Read-only/);
    assert.deepEqual(fs.readFileSync(paths.projectFacts), beforeFacts);

    const confirmed = executeMemoryCommand(`delete ${added.fact.id} --confirm ${preview.revision} --json`, options);
    assert.equal(confirmed.success, true, confirmed.output);
    assert.equal(confirmed.mutated, true);
    const report = JSON.parse(confirmed.output);
    assert.equal(report.deleted, true);
    assert.equal(report.archive_purged, 1);
    assert.equal(report.pinned, true);
    assert.equal(decodeMemory("project", fs.readFileSync(paths.projectFacts)).length, 0);
    assert.doesNotMatch(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(added.fact.id));

    const pinnedAgain = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "DRY RUN PIN FACT", pinned: true, now: NOW,
    });
    const beforePinDry = fs.readFileSync(paths.projectFacts);
    const pinDry = executeMemoryCommand(`unpin ${pinnedAgain.fact.id}`, { ...options, dryRun: true });
    assert.equal(pinDry.success, true, pinDry.output);
    assert.equal(pinDry.mutated, false);
    assert.match(pinDry.output, /Would unpin memory/);
    assert.deepEqual(fs.readFileSync(paths.projectFacts), beforePinDry, "launch dry-run keeps pin unchanged");
    const pinDryPreview = executeMemoryCommand(`pin ${pinnedAgain.fact.id} --dry-run`, options);
    assert.equal(pinDryPreview.mutated, false);
    assert.deepEqual(fs.readFileSync(paths.projectFacts), beforePinDry);
    const addDry = executeMemoryCommand('add invariant "LAUNCH DRY RUN ADD" --global', { ...options, dryRun: true });
    assert.equal(addDry.success, true, addDry.output);
    assert.equal(addDry.mutated, false);
    assert.match(addDry.output, /Would add/);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).userFacts.length, 0);
  } finally {
    f.cleanup();
  }
});

test("dry-run add on a fresh operator home creates no lock directory or store files", () => {
  const f = fixture();
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  try {
    const globalDry = executeMemoryCommand('add invariant "FRESH HOME GLOBAL DRY RUN" --global --dry-run', options);
    assert.equal(globalDry.success, true, globalDry.output);
    assert.equal(globalDry.mutated, false);
    assert.equal(fs.existsSync(path.join(f.home, ".nexus")), false, "global dry-run does not create the operator memory directory");
    const projectDry = executeMemoryCommand('add invariant "FRESH WORKSPACE PROJECT DRY RUN" --dry-run', options);
    assert.equal(projectDry.success, true, projectDry.output);
    assert.equal(projectDry.mutated, false);
    assert.equal(fs.existsSync(path.join(f.workspace, ".nexus")), false, "project dry-run does not create workspace memory state");
  } finally {
    f.cleanup();
  }
});

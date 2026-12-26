import assert from "node:assert/strict";
import "./helpers/leak_guard.js";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeMemoryCommand } from "../src/memory_command.js";
import { findSlash, type SlashHost, type SlashReply } from "../src/slash/catalog.js";
import { routeSlash } from "../src/slash/router.js";
import { addMemoryFact, loadMemoryState, memoryPaths, saveWorkingState, setMemoryPin } from "../src/core/memory_store.js";
import { decodeMemory, encodeMemory } from "../src/core/memory_schema.js";
import { buildConfig } from "../src/config.js";
import { AutonomousAgent } from "../src/agent.js";
import type { ChatMessage, ToolCall, ToolDefinition } from "../src/types.js";
import { startGateway } from "./helpers/provider_fixture.js";
import { calculateContextBudget } from "../src/tokens.js";
import { buildChatRequest } from "../src/protocols/openai_chat.js";
import { setDiagnosticLogCapture } from "../src/diagnostic_log.js";

// These tests read the internal diagnostics, which plain output no longer carries.
setDiagnosticLogCapture(true);

function fixture(): { root: string; home: string; workspace: string; cleanup: () => void } {
  // Canonical root so the macOS seatbelt worker can access the fixture through its granted workspace path.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-memory-command-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  return { root, home, workspace, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const NOW = new Date("2026-12-20T12:00:00.000Z");
type MutableFs = { renameSync: typeof fs.renameSync };
const mutableFs = fs as unknown as MutableFs;

interface TestAgentAdapter {
  capabilities: unknown;
  admittedRequest?: { messages: ChatMessage[]; tools: ToolDefinition[]; memoryDigest: string };
  memoryShedding: { recall: boolean; working: "full" | "compact" | "omit"; prefix: boolean };
  admittedSubmissionMessages(fallback?: ChatMessage[]): ChatMessage[];
  admittedSubmissionTools(): ToolDefinition[];
  getEffectiveTools(): ToolDefinition[];
  measureAdmission(client: unknown, step: number, requestId: string, signal?: AbortSignal): Promise<void>;
  recheckAmendedRecoveryRequest(client: unknown, request: ChatMessage[], step: number, requestId: string, signal?: AbortSignal): Promise<ChatMessage[]>;
  refreshAdmittedRequestForRecovery(client: unknown, step: number, requestId: string, signal?: AbortSignal): Promise<{ messages: ChatMessage[]; tools: ToolDefinition[] }>;
}

function testAgent(agent: AutonomousAgent): TestAgentAdapter {
  return agent as unknown as TestAgentAdapter;
}

function payloadMessageText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  return messages.map((message) => {
    if (!message || typeof message !== "object") return "";
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    }).join("\n");
  }).join("\n");
}

type MemoryOptions = Parameters<typeof executeMemoryCommand>[1];

/** Explicit preview then confirmation for command tests that intend to persist a fact. */
function addConfirmed(options: MemoryOptions, args: string) {
  const preview = executeMemoryCommand(`${args} --json`, options);
  if (!preview.success) return preview;
  const report = JSON.parse(preview.output);
  if (typeof report.revision !== "string") return preview;
  return executeMemoryCommand(`${args} --confirm ${report.revision}`, options);
}

function pinConfirmed(options: MemoryOptions, command: "pin" | "unpin", id: string) {
  const preview = executeMemoryCommand(`${command} ${id} --json`, options);
  if (!preview.success) return preview;
  const report = JSON.parse(preview.output);
  return executeMemoryCommand(`${command} ${id} --confirm ${report.revision}`, options);
}

function pruneConfirmed(options: MemoryOptions, args: string) {
  const preview = executeMemoryCommand(`${args} --json`, options);
  if (!preview.success) return preview;
  const report = JSON.parse(preview.output);
  if (typeof report.revision !== "string") return preview;
  return executeMemoryCommand(`${args} --confirm ${report.revision}`, options);
}


test("untrusted loads and /memory list never resolve project memory paths", () => {
  const f = fixture();
  try {
    const external = path.join(f.root, "external-memory");
    fs.mkdirSync(path.join(external, "memory"), { recursive: true });
    fs.writeFileSync(path.join(external, "memory", "facts.jsonl"), encodeMemory("project", []), { mode: 0o600 });
    fs.symlinkSync(external, path.join(f.workspace, ".nexus"), "dir");
    const originalRealpath = fs.realpathSync;
    const mutableFs = fs as unknown as { realpathSync: typeof fs.realpathSync };
    const projectLookups: string[] = [];
    mutableFs.realpathSync = ((file: fs.PathLike): string => {
      const text = String(file);
      if (text.startsWith(f.workspace) || text.startsWith(external)) projectLookups.push(text);
      return originalRealpath(file);
    }) as typeof fs.realpathSync;
    syncBuiltinESMExports();
    try {
      const full = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: false });
      assert.equal(full.trusted, false);
      const prefixOnly = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: false, prefixOnly: true });
      assert.equal(prefixOnly.projectFacts.length, 0);
      const listed = executeMemoryCommand("list", { workspace: f.workspace, homeDir: f.home, trusted: false, now: NOW });
      assert.equal(listed.success, true, listed.output);
      assert.match(listed.output, /not trusted/);
      assert.deepEqual(projectLookups, [], "untrusted memory inspection performs zero workspace/project path lookups");
    } finally {
      mutableFs.realpathSync = originalRealpath;
      syncBuiltinESMExports();
    }
  } finally {
    f.cleanup();
  }
});

test("/memory rejects hidden formatting on write and escapes unsafe display text", () => {
  const f = fixture();
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  try {
    for (const hidden of ["\u202e", "\u{E0041}", "\u200b", "\u2060"]) {
      const rejected = executeMemoryCommand(`add invariant "Hidden ${hidden} text" --global`, options);
      assert.equal(rejected.success, false);
      assert.match(rejected.output, /MEMORY_STATEMENT_INVALID|invalid memory|hidden format|Usage: \/memory/i);
      assert.equal(rejected.output.includes(hidden), false, "rejected output does not echo raw hidden characters");
    }
    const missing = executeMemoryCommand(`show missing\u202e`, options);
    assert.equal(missing.success, false);
    assert.equal(missing.output.includes("\u202e"), false);
    assert.match(missing.output, /\\u202e|Usage: \/memory/);
    const accepted = 'Café 中文 🚀 guidance 👨‍👩‍👧 خواندن\u200Cنوشتن';
    const added = executeMemoryCommand(`add invariant "${accepted}" --global --json`, options);
    assert.equal(added.success, true, added.output);
    const preview = JSON.parse(added.output);
    const confirmed = executeMemoryCommand(`add invariant "${accepted}" --global --json --confirm ${preview.revision}`, options);
    assert.equal(confirmed.success, true, confirmed.output);
    const listed = executeMemoryCommand("list global", options);
    assert.equal(listed.success, true, listed.output);
    assert.match(listed.output, /Café 中文 🚀 guidance/);
    assert.ok(listed.output.includes("\u200D") && listed.output.includes("\u200C"), "joiners in legitimate text are preserved");
  } finally {
    f.cleanup();
  }
});

test("/memory exposes list/show/add/pin/unpin/delete/prune with JSON, dry-run and read-only guards", () => {
  const f = fixture();
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  try {
    const addGlobal = addConfirmed(options, 'add invariant "Always run make build" --global --json');
    assert.equal(addGlobal.success, true, addGlobal.output);
    assert.equal(addGlobal.mutated, true);
    const globalReport = JSON.parse(addGlobal.output);
    assert.equal(globalReport.fact.tier, "global");
    assert.equal(globalReport.fact.statement, "Always run make build");

    const addProject = addConfirmed(options, 'add architecture "core/src/lib.rs owns the engine" --path "core/**" --pinned');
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

    const unpinned = pinConfirmed(options, "unpin", id);
    assert.equal(unpinned.success, true, unpinned.output);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts[0]?.pinned, false);
    assert.equal(pinConfirmed(options, "pin", id).success, true);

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
    const pruned = pruneConfirmed(options, "prune --json");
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
    const previewOutcome = await routeSlash(host, "memory", 'add invariant "Slash memory fact" --global --json', new AbortController().signal);
    assert.equal(previewOutcome.kind, "reply");
    const previewReply = previewOutcome as SlashReply;
    assert.equal(previewReply.success, true, previewReply.output);
    assert.equal(previewReply.mutated, undefined);
    const previewReport = JSON.parse(previewReply.output);
    assert.equal(previewReport.confirmed, false);
    assert.match(previewReport.revision, /^[a-f0-9]{64}$/);
    const outcome = await routeSlash(host, "memory", `add invariant "Slash memory fact" --global --json --confirm ${previewReport.revision}`, new AbortController().signal);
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
  addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "GLOBAL-MEMORY-MARKER" --global');
  addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "PINNED-PROJECT-MEMORY-MARKER" --pinned');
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
    const added = addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "NEW-SESSION-MEMORY" --global');
    assert.equal(added.success, true);
    const addedFact = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).userFacts.find((fact) => fact.statement === "NEW-SESSION-MEMORY");
    assert.ok(addedFact);
    addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "UNSCOPED-RECALL-MARKER"');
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
    addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "GLOBAL-READONLY-VISIBLE" --global');
    addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "PROJECT-READONLY-HIDDEN" --pinned');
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
    if (process.platform === "linux") execFileSync("git", ["init", "-q", "-b", "main"], { cwd: f.workspace });
    addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "SCOPED-RECALL-FACT" --path "src/**"');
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
      { role: "user", content: "continue" },
      { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }) } }] },
      { role: "tool", tool_call_id: "call-1", name: "read_file", content: JSON.stringify({ path: "src/a.ts", content: "fixture content", start_line: 1, end_line: 1, total_lines: 1 }) },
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
    addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "GLOBAL-TRANSITION" --global');
    addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "PROJECT-TRANSITION" --pinned');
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
    const first = JSON.parse(addConfirmed(options, 'add invariant "Pinned slash fact" --pinned --json').output);
    assert.equal(first.fact.pinned, true);
    const successor = JSON.parse(addConfirmed(options, `add invariant "Pinned slash successor" --supersedes ${first.fact.id} --json`).output);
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

test("request path admits scoped global and pinned project facts only for matching targets without changing the frozen prefix", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  let deliverableAgent: AutonomousAgent | undefined;
  try {
    addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "UNSCOPED-FROZEN-PREFIX" --global');
    addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "SCOPED-GLOBAL-REQUEST" --global --path "src/**"');
    addConfirmed({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW }, 'add invariant "SCOPED-PROJECT-REQUEST" --pinned --path "src/**"');
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model" });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const storedPrefix = String(agent.getMessages()[0]?.content ?? "");
    assert.match(storedPrefix, /UNSCOPED-FROZEN-PREFIX/);
    assert.ok(!storedPrefix.includes("SCOPED-GLOBAL-REQUEST"), "startup with no targets keeps scoped global facts out of the frozen prefix");
    assert.ok(!storedPrefix.includes("SCOPED-PROJECT-REQUEST"), "startup with no targets keeps scoped pinned project facts out of the frozen prefix");
    const requestMessages = (agent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages;
    const sourceFor = (active: AutonomousAgent, target: string): ChatMessage[] => [
      { role: "system", content: String(active.getMessages()[0]?.content ?? "") },
      { role: "user", content: "continue" },
      { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: target }) } }] },
      { role: "tool", tool_call_id: "call-1", name: "read_file", content: JSON.stringify({ path: "src/a.ts", content: "fixture content", start_line: 1, end_line: 1, total_lines: 1 }) },
    ];
    const matching = requestMessages.call(agent, sourceFor(agent, "src/a.ts"));
    const addition = matching.find((message) => message.role === "system" && String(message.content).includes("SCOPED-GLOBAL-REQUEST"));
    assert.ok(addition, "matching request target reaches inference with scoped global and pinned project facts");
    assert.match(String(addition?.content), /SCOPED-GLOBAL-REQUEST/);
    assert.match(String(addition?.content), /SCOPED-PROJECT-REQUEST/);
    assert.ok(!String(addition?.content).includes("UNSCOPED-FROZEN-PREFIX"), "frozen prefix facts are not repeated");
    assert.ok(matching.indexOf(addition!) > 0, "scoped addition follows the stable system prompt");
    assert.equal(String(agent.getMessages()[0]?.content ?? ""), storedPrefix, "request projection leaves the stored frozen prefix byte-identical");
    const nonmatching = requestMessages.call(agent, sourceFor(agent, "docs/a.md"));
    assert.equal(nonmatching.some((message) => message.role === "system" && String(message.content).includes("SCOPED-GLOBAL-REQUEST")), false, "nonmatching target gets no scoped global fact");
    assert.equal(nonmatching.some((message) => message.role === "system" && String(message.content).includes("SCOPED-PROJECT-REQUEST")), false, "nonmatching target gets no scoped pinned project fact");
    assert.equal(String(agent.getMessages()[0]?.content ?? ""), storedPrefix);

    const deliverableConfig = buildConfig({
      workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model",
      deliverableFile: ["src/a.ts"],
    });
    deliverableAgent = new AutonomousAgent(deliverableConfig, 0, { durable: false });
    const deliverablePrompt = String(deliverableAgent.getMessages()[0]?.content ?? "");
    assert.match(deliverablePrompt, /SCOPED-GLOBAL-REQUEST/, "operator-declared deliverable establishes scoped global eligibility at startup");
    assert.match(deliverablePrompt, /SCOPED-PROJECT-REQUEST/, "operator-declared deliverable establishes scoped pinned project eligibility at startup");
    const deliverableRequest = (deliverableAgent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages.call(deliverableAgent, sourceFor(deliverableAgent, "src/a.ts"));
    const deliverableMatches = deliverableRequest.filter((message) => message.content.includes("SCOPED-GLOBAL-REQUEST"));
    assert.equal(deliverableMatches.length, 1, "frozen scoped facts are not duplicated in request additions");
    assert.equal(deliverableMatches[0], deliverableRequest[0], "only the stored frozen prefix carries the scoped fact");
  } finally {
    agent?.shutdown();
    deliverableAgent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("end-to-end provider payload carries scoped global and pinned project facts only for active targets", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
  fs.mkdirSync(path.join(f.workspace, "docs"), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, "src", "a.ts"), "export const value = 1;\n");
  fs.writeFileSync(path.join(f.workspace, "docs", "b.md"), "out of scope\n");
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  const gw = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "read_file", args: { path: "src/a.ts" } }] }
    : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Read the scoped fixture." } }] });
  let agent: AutonomousAgent | undefined;
  try {
    addConfirmed(options, 'add invariant "E2E-SCOPED-GLOBAL-MATCH" --global --path "src/**"');
    addConfirmed(options, 'add invariant "E2E-SCOPED-PROJECT-MATCH" --pinned --path "src/**"');
    addConfirmed(options, 'add invariant "E2E-OUT-OF-SCOPE-GLOBAL" --global --path "docs/**"');
    addConfirmed(options, 'add invariant "E2E-OUT-OF-SCOPE-PROJECT" --pinned --path "docs/**"');
    const config = buildConfig({
      workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0,
      approvalMode: "auto", fullAccess: true,
    });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const result = await agent.runTurn("Read src/a.ts and then complete the task.");
    assert.notEqual(result.execution, "BLOCKED", `turn should complete, got ${result.reason ?? result.execution}`);
    assert.ok(gw.requests.length >= 2, `provider should receive the follow-up request after read_file, saw ${gw.requests.length}`);
    const payloadText = (index: number): string => payloadMessageText(gw.requests[index]?.body?.messages);
    const firstPayload = payloadText(0);
    assert.match(firstPayload, /E2E-SCOPED-GLOBAL-MATCH/, "first provider call receives scoped guidance named in the request");
    assert.match(firstPayload, /E2E-SCOPED-PROJECT-MATCH/, "first provider call receives scoped project guidance named in the request");
    assert.doesNotMatch(firstPayload, /E2E-OUT-OF-SCOPE-GLOBAL/, "first provider call excludes nonmatching scoped global facts");
    const secondPayload = payloadText(1);
    assert.match(secondPayload, /E2E-SCOPED-GLOBAL-MATCH/, "matching target sends scoped global fact to the provider");
    assert.match(secondPayload, /E2E-SCOPED-PROJECT-MATCH/, "matching target sends scoped pinned project fact to the provider");
    assert.doesNotMatch(secondPayload, /E2E-OUT-OF-SCOPE-GLOBAL/, "nonmatching scoped global fact is excluded from the provider payload");
    assert.doesNotMatch(secondPayload, /E2E-OUT-OF-SCOPE-PROJECT/, "nonmatching scoped pinned project fact is excluded from the provider payload");
    const storedSystem = String(agent.getMessages()[0]?.content ?? "");
    const firstSystem = String(gw.requests[0]?.body?.messages?.[0]?.content ?? "");
    const secondSystem = String(gw.requests[1]?.body?.messages?.[0]?.content ?? "");
    assert.ok(firstSystem.startsWith(storedSystem), "scoped facts are appended ephemerally after the stable prefix on the first call");
    assert.ok(secondSystem.startsWith(storedSystem), "the stored system prompt stays the byte-identical provider prefix across calls");
    assert.ok(firstSystem.slice(storedSystem.length).includes("E2E-SCOPED-GLOBAL-MATCH"), "the first-call scoped addition lands after the stable prefix boundary");
    assert.ok(secondSystem.slice(storedSystem.length).includes("E2E-SCOPED-GLOBAL-MATCH"), "the follow-up scoped addition lands after the stable prefix boundary");
    assert.equal(String(agent.getMessages()[0]?.content ?? ""), storedSystem, "the stored conversation system prompt is unchanged by request-time scoped additions");
  } finally {
    agent?.shutdown();
    await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("end-to-end provider receives global and matching scoped project pin once each when they share an ID", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, "src", "a.ts"), "export const value = 1;\n");
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  const gw = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "read_file", args: { path: "src/a.ts" } }] }
    : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Read the shared-ID fixture." } }] });
  let agent: AutonomousAgent | undefined;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    addConfirmed(options, 'add invariant "E2E-SHARED-ID-GLOBAL" --global');
    addConfirmed(options, 'add invariant "E2E-SHARED-ID-PROJECT" --pinned --path "src/**"');
    const globalFact = decodeMemory("user", fs.readFileSync(paths.userFacts)).map((fact) => ({ ...fact, id: "shared-e2e-id" }));
    const projectFact = decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => ({ ...fact, id: "shared-e2e-id" }));
    fs.writeFileSync(paths.userFacts, encodeMemory("user", globalFact), { mode: 0o600 });
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", projectFact), { mode: 0o600 });
    const config = buildConfig({
      workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0,
      approvalMode: "auto", fullAccess: true,
    });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const result = await agent.runTurn("Read src/a.ts and then complete the task.");
    assert.notEqual(result.execution, "BLOCKED", `turn should complete, got ${result.reason ?? result.execution}`);
    assert.ok(gw.requests.length >= 2, `provider should receive the follow-up request after read_file, saw ${gw.requests.length}`);
    const payloadText = (index: number): string => payloadMessageText(gw.requests[index]?.body?.messages);
    const occurrences = (text: string, marker: string): number => text.split(marker).length - 1;
    for (const index of [0, 1]) {
      const payload = payloadText(index);
      assert.equal(occurrences(payload, "E2E-SHARED-ID-GLOBAL"), 1, `provider request ${index} carries the global fact exactly once`);
      assert.equal(occurrences(payload, "E2E-SHARED-ID-PROJECT"), 1, `provider request ${index} carries the matching scoped project pin exactly once`);
    }
    const storedSystem = String(agent.getMessages()[0]?.content ?? "");
    assert.match(storedSystem, /E2E-SHARED-ID-GLOBAL/);
    assert.doesNotMatch(storedSystem, /E2E-SHARED-ID-PROJECT/, "scoped project pin stays ephemeral outside the stored Prefix");
    const firstSystem = String(gw.requests[0]?.body?.messages?.[0]?.content ?? "");
    assert.ok(firstSystem.startsWith(storedSystem), "the matching project pin is appended after the stable prefix boundary");
    assert.ok(firstSystem.slice(storedSystem.length).includes("E2E-SHARED-ID-PROJECT"));
  } finally {
    agent?.shutdown();
    await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("reused call IDs across a conversation reset cannot admit paths from a blocked duplicate read", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, "src", "apple.ts"), "export const apple = 1;\n");
  fs.writeFileSync(path.join(f.workspace, "src", "pear.ts"), "export const pear = 1;\n");
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  let agent: AutonomousAgent | undefined;
  let duplicateGuardPatched = false;
  const gw = await startGateway((n) => {
    if (n === 3 && agent && !duplicateGuardPatched) {
      // Deterministic duplicate state on every platform: keep the two reuse IDs but do not depend on file-open fingerprints.
      const guard = (agent as unknown as { duplicateReads?: { before(call: ToolCall, fingerprint: () => string | undefined): string | undefined } }).duplicateReads;
      if (guard) {
        const originalBefore = guard.before.bind(guard);
        guard.before = (call, _fingerprint) => originalBefore(call, () => "deterministic-duplicate-state");
        duplicateGuardPatched = true;
      }
    }
    if (n === 1) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/apple.ts" } }, { name: "read_file", args: { path: "src/pear.ts" } }] };
    if (n === 2) return { kind: "tools", calls: [{ name: "task_completed", args: { summary: "First turn complete." } }] };
    if (n === 3) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/apple.ts" } }, { name: "read_file", args: { path: "src/apple.ts" } }] };
    return { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Second turn complete." } }] };
  });
  try {
    addConfirmed(options, 'add invariant "APPLE-SCOPED-FACT" --path "src/apple.ts"');
    addConfirmed(options, 'add invariant "PEAR-SCOPED-FACT" --path "src/pear.ts"');
    const config = buildConfig({
      workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, continuation: false, temperature: 0,
      approvalMode: "auto", fullAccess: true,
    });
    agent = new AutonomousAgent(config, 0, { durable: false });
    // Deterministic duplicate suppression across platforms: workspace identity may be unavailable under the macOS seatbelt.
    (agent as unknown as { workspaceStateIdentity(): string }).workspaceStateIdentity = () => "memory-test-workspace-state";
    const payloadText = (index: number): string => payloadMessageText(gw.requests[index]?.body?.messages);
    const first = await agent.runTurn("Look around and finish the first task.");
    assert.notEqual(first.execution, "BLOCKED", `first turn should complete, got ${first.reason ?? first.execution}`);
    assert.equal(gw.requests.length, 2);
    assert.match(payloadText(1), /APPLE-SCOPED-FACT/);
    assert.match(payloadText(1), /PEAR-SCOPED-FACT/);

    agent.resetConversation();
    const second = await agent.runTurn("Look around and finish the second task.");
    assert.notEqual(second.execution, "BLOCKED", `second turn should complete, got ${second.reason ?? second.execution}`);
    assert.ok(gw.requests.length >= 4, `second turn should reach a follow-up request, saw ${gw.requests.length}`);
    const toolMessages = agent.getMessages().filter((message) => message.role === "tool" && message.name === "read_file");
    assert.equal(duplicateGuardPatched, true, "second turn patched duplicate guard deterministically");
    assert.equal(toolMessages.length, 2, "second turn records both apple reads");
    assert.ok(toolMessages.some((message) => /Duplicate tool call blocked/i.test(String(message.content ?? ""))), "second identical apple read is blocked as a duplicate");
    const afterRead = payloadText(3);
    assert.match(afterRead, /APPLE-SCOPED-FACT/, "successful apple read activates its scoped fact");
    assert.doesNotMatch(afterRead, /PEAR-SCOPED-FACT/, "blocked duplicate cannot admit a path cached under the same call ID before reset");
  } finally {
    agent?.shutdown();
    await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("successful file read with a harness step notice still activates its scoped memory on the next request", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, "src", "scoped-read.ts"), "export const scoped = 1;\n");
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  const gw = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "read_file", args: { path: "src/scoped-read.ts" } }] }
    : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Read the scoped file." } }] });
  let agent: AutonomousAgent | undefined;
  try {
    addConfirmed(options, 'add invariant "NOTICED-READ-SCOPED-FACT" --path "src/scoped-read.ts"');
    const config = buildConfig({
      workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 3, continuation: false, temperature: 0,
      approvalMode: "auto", fullAccess: true,
    });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const result = await agent.runTurn("Inspect the workspace and complete the task.");
    assert.notEqual(result.execution, "BLOCKED", `turn should complete, got ${result.reason ?? result.execution}`);
    assert.ok(gw.requests.length >= 2, `provider should receive the follow-up request, saw ${gw.requests.length}`);
    const payloadText = (index: number): string => payloadMessageText(gw.requests[index]?.body?.messages);
    assert.doesNotMatch(payloadText(0), /NOTICED-READ-SCOPED-FACT/, "path absent from the operator prompt is not a target on the first request");
    const toolMessage = agent.getMessages().find((message) => message.role === "tool" && message.name === "read_file");
    assert.ok(toolMessage, "successful read tool message exists");
    assert.match(String(toolMessage?.content ?? ""), /^\[Nexus: this is step 1 of 3;/, "bounded turn wraps the successful read result with a harness step notice");
    assert.match(payloadText(1), /NOTICED-READ-SCOPED-FACT/, "structured success receipt activates scoped memory despite the presentation notice");
  } finally {
    agent?.shutdown();
    await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("promptless step and resume exclude historical scoped targets and include new observations", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, "src", "old-read.ts"), "export const oldValue = 1;\n");
  fs.writeFileSync(path.join(f.workspace, "src", "new.ts"), "export const newValue = 2;\n");
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  const makeGateway = () => startGateway((n) => n % 2 === 1
    ? { kind: "tools", calls: [{ name: "read_file", args: { path: "src/new.ts" } }] }
    : { kind: "text", content: "new turn done" });
  const agents: AutonomousAgent[] = [];
  try {
    const probe = new AutonomousAgent(buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "review" }), 0, { durable: false });
    agents.push(probe);
    const history: ChatMessage[] = [
      { role: "system", content: String(probe.getMessages()[0]?.content ?? "") },
      { role: "user", content: "Please inspect src/old-prompt.ts and complete the task." },
      { role: "assistant", content: "", tool_calls: [{ id: "old-read-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/old-read.ts" }) } }] },
      { role: "tool", tool_call_id: "old-read-1", name: "read_file", content: JSON.stringify({ path: "src/old-read.ts", content: "export const oldValue = 1;\n", start_line: 1, end_line: 1, total_lines: 1 }) },
      { role: "assistant", content: "old turn done" },
    ];
    addConfirmed(options, 'add invariant "PROMPTLESS-OLD-PROMPT-FACT" --global --path "src/old-prompt.ts"');
    addConfirmed(options, 'add invariant "PROMPTLESS-OLD-READ-FACT" --global --path "src/old-read.ts"');
    addConfirmed(options, 'add invariant "PROMPTLESS-OLD-PINNED-FACT" --pinned --path "src/old-read.ts"');
    addConfirmed(options, 'add invariant "PROMPTLESS-NEW-FACT" --global --path "src/new.ts"');

    const shapedAndPayload = (agent: AutonomousAgent, gw: Awaited<ReturnType<typeof startGateway>>, index: number) => {
      const bound = testAgent(agent).admittedRequest;
      return {
        payload: payloadMessageText(gw.requests[index]?.body?.messages),
        bound: bound?.messages,
      };
    };

    const gwStep = await makeGateway();
    try {
      const stepConfig = buildConfig({ workspace: f.workspace, endpoint: gwStep.url, model: "m", maxSteps: 5, temperature: 0, approvalMode: "auto", fullAccess: true });
      const stepAgent = new AutonomousAgent(stepConfig, 0, { durable: false });
      agents.push(stepAgent);
      stepAgent.restoreSession(history, false);
      saveWorkingState({
        workspace: f.workspace, homeDir: f.home, trusted: true,
        state: {
          session_id: stepAgent.getTaskId(), active_goal: "PROMPTLESS-WORKING-GOAL", modified_files: ["src/new.ts"],
          verified_invariants: [], failed_attempts: [], next_step: "PROMPTLESS-WORKING-NEXT", tokens: 12,
        },
      });
      await stepAgent.runTurn("", undefined, { step: true });
      assert.ok(gwStep.requests.length >= 1);
      const stepFirst = shapedAndPayload(stepAgent, gwStep, 0);
      assert.doesNotMatch(stepFirst.payload, /PROMPTLESS-OLD-PROMPT-FACT|PROMPTLESS-OLD-READ-FACT|PROMPTLESS-OLD-PINNED-FACT/, "step: historical targets excluded");
      assert.ok(stepFirst.bound, "step: shaped request was bound before dispatch");
      const stepWorking = stepFirst.bound.findIndex((message) => message.role === "system" && String(message.content).includes("PROMPTLESS-WORKING-GOAL"));
      const stepOldTool = stepFirst.bound.findIndex((message) => message.role === "tool" && String(message.content).includes("src/old-read.ts"));
      assert.ok(stepWorking > stepOldTool, "step: Working sits at the autonomous boundary after the historical exchange");
    } finally {
      await gwStep.close();
    }

    const gwResume = await makeGateway();
    try {
      const resumeConfig = buildConfig({ workspace: f.workspace, endpoint: gwResume.url, model: "m", maxSteps: 5, temperature: 0, approvalMode: "auto", fullAccess: true });
      const resumeAgent = new AutonomousAgent(resumeConfig, 0, { durable: false });
      agents.push(resumeAgent);
      resumeAgent.restoreSession(history, false);
      saveWorkingState({
        workspace: f.workspace, homeDir: f.home, trusted: true,
        state: {
          session_id: resumeAgent.getTaskId(), active_goal: "PROMPTLESS-WORKING-GOAL", modified_files: ["src/new.ts"],
          verified_invariants: [], failed_attempts: [], next_step: "PROMPTLESS-WORKING-NEXT", tokens: 12,
        },
      });
      await resumeAgent.runTurn("", undefined, { resume: true });
      assert.ok(gwResume.requests.length >= 2, "resume: provider received the new observation request");
      const resumeFirst = shapedAndPayload(resumeAgent, gwResume, 0);
      const resumeAfter = shapedAndPayload(resumeAgent, gwResume, 1);
      assert.doesNotMatch(resumeFirst.payload, /PROMPTLESS-OLD-PROMPT-FACT|PROMPTLESS-OLD-READ-FACT|PROMPTLESS-OLD-PINNED-FACT/, "resume: historical targets excluded");
      assert.doesNotMatch(resumeAfter.payload, /PROMPTLESS-OLD-PROMPT-FACT|PROMPTLESS-OLD-READ-FACT|PROMPTLESS-OLD-PINNED-FACT/, "resume: historical targets stay excluded after observation");
      assert.match(resumeAfter.payload, /PROMPTLESS-NEW-FACT/, "resume: new in-turn observation activates its scoped fact");
      assert.ok(resumeAfter.bound, "resume: second shaped request was bound before dispatch");
      const resumeWorking = resumeAfter.bound.findIndex((message) => message.role === "system" && String(message.content).includes("PROMPTLESS-WORKING-GOAL"));
      const resumeOldTool = resumeAfter.bound.findIndex((message) => message.role === "tool" && String(message.content).includes("src/old-read.ts"));
      const resumeNewTool = resumeAfter.bound.findIndex((message) => message.role === "tool" && String(message.content).includes("src/new.ts"));
      assert.ok(resumeWorking > resumeOldTool && resumeWorking < resumeNewTool, "resume: Working sits at the autonomous boundary between historical and new observations");
      assert.equal(resumeAgent.getMessages().some((message) => message.role === "tool" && String(message.content).includes("PROMPTLESS-NEW-FACT")), false, "resume: ephemeral projection stays out of transcript history");
    } finally {
      await gwResume.close();
    }
  } finally {
    for (const agent of agents) agent.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("promptless resume preserves the autonomous boundary through queued compaction", async () => {
  for (const longHistory of [false, true]) {
    const f = fixture();
    const savedHome = process.env.HOME;
    const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
    process.env.HOME = f.home;
    process.env.NEXUS_TRUST_WORKSPACE = "1";
    fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
    fs.writeFileSync(path.join(f.workspace, "src", "old-read.ts"), "export const oldValue = 1;\n");
    fs.writeFileSync(path.join(f.workspace, "src", "new.ts"), "export const newValue = 2;\n");
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const agents: AutonomousAgent[] = [];
    let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
    try {
      addConfirmed(options, 'add invariant "COMPACT-OLD-PROMPT-FACT" --global --path "src/old-prompt.ts"');
      addConfirmed(options, 'add invariant "COMPACT-OLD-READ-FACT" --global --path "src/old-read.ts"');
      addConfirmed(options, 'add invariant "COMPACT-OLD-PINNED-FACT" --pinned --path "src/old-read.ts"');
      addConfirmed(options, 'add invariant "COMPACT-NEW-FACT" --global --path "src/new.ts"');
      const probe = new AutonomousAgent(buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "review" }), 0, { durable: false });
      agents.push(probe);
      const pausedExchange: ChatMessage[] = [
        { role: "user", content: "Please inspect src/old-prompt.ts and complete the task." },
        { role: "assistant", content: "", tool_calls: [{ id: "old-read-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/old-read.ts" }) } }] },
        { role: "tool", tool_call_id: "old-read-1", name: "read_file", content: JSON.stringify({ path: "src/old-read.ts", content: "export const oldValue = 1;\n", start_line: 1, end_line: 1, total_lines: 1 }) },
      ];
      const history: ChatMessage[] = [
        { role: "system", content: String(probe.getMessages()[0]?.content ?? "") },
        ...(longHistory ? [
          { role: "user" as const, content: "Earlier request about docs/old.md." },
          { role: "assistant" as const, content: "Earlier answer." },
        ] : []),
        ...pausedExchange,
      ];
      let compactionStatus: string | undefined;
      let agent: AutonomousAgent | undefined;
      gw = await startGateway((n) => {
        if (n === 1) {
          compactionStatus = agent!.requestCompaction("c1", false).status;
          return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/new.ts" } }] };
        }
        return { kind: "text", content: "resumed done" };
      });
      const config = buildConfig({ workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0, approvalMode: "auto", fullAccess: true });
      agent = new AutonomousAgent(config, 0, { durable: false });
      agents.push(agent);
      agent.restoreSession(history, false);
      saveWorkingState({
        workspace: f.workspace, homeDir: f.home, trusted: true,
        state: {
          session_id: agent.getTaskId(), active_goal: `COMPACT-WORKING-${longHistory ? "LONG" : "SHORT"}`, modified_files: ["src/new.ts"],
          verified_invariants: [], failed_attempts: [], next_step: "COMPACT-NEXT", tokens: 12,
        },
      });
      await agent.runTurn("", undefined, { resume: true });
      assert.equal(compactionStatus, "queued", `longHistory=${longHistory}: deterministic /compact queued during inference`);
      assert.ok(agent.getMessages().some((message) => message.role === "system" && String(message.content).includes("[Structured Context Memory - durable task state]")), `longHistory=${longHistory}: compaction committed`);
      assert.ok(gw.requests.length >= 2, `longHistory=${longHistory}: provider saw the post-compaction request`);
      const first = payloadMessageText(gw.requests[0]?.body?.messages);
      const after = payloadMessageText(gw.requests[1]?.body?.messages);
      assert.doesNotMatch(first, /COMPACT-OLD-PROMPT-FACT|COMPACT-OLD-READ-FACT|COMPACT-OLD-PINNED-FACT/, `longHistory=${longHistory}: historical targets excluded before compaction`);
      assert.doesNotMatch(after, /COMPACT-OLD-PROMPT-FACT|COMPACT-OLD-READ-FACT|COMPACT-OLD-PINNED-FACT/, `longHistory=${longHistory}: historical targets excluded after compaction`);
      assert.match(after, /COMPACT-NEW-FACT/, `longHistory=${longHistory}: fresh observation survives compaction`);
      const bound = testAgent(agent).admittedRequest?.messages;
      assert.ok(bound, `longHistory=${longHistory}: post-compaction request was bound`);
      const workingIndex = bound.findIndex((message) => message.role === "system" && String(message.content).includes(`COMPACT-WORKING-${longHistory ? "LONG" : "SHORT"}`));
      const newAssistantIndex = bound.findIndex((message) => message.role === "assistant" && JSON.stringify(message.tool_calls ?? []).includes("src/new.ts"));
      const newToolIndex = bound.findIndex((message) => message.role === "tool" && String(message.content).includes("src/new.ts"));
      assert.ok(workingIndex >= 0 && workingIndex < newAssistantIndex && workingIndex < newToolIndex, `longHistory=${longHistory}: Working precedes the surviving current-turn exchange after compaction`);
      assert.equal(agent.getMessages().some((message) => String(message.content).includes("COMPACT-NEW-FACT")), false, `longHistory=${longHistory}: ephemeral Recall stays out of transcript history`);

      // A later unrelated prompt after the queued compaction must expire the mapped boundary and use its own user marker.
      const nextRequestIndex = gw.requests.length;
      await agent.runTurn("Now handle an unrelated follow-up prompt.");
      const nextPayload = payloadMessageText(gw.requests[nextRequestIndex]?.body?.messages);
      assert.doesNotMatch(nextPayload, /COMPACT-OLD-PROMPT-FACT|COMPACT-OLD-READ-FACT|COMPACT-OLD-PINNED-FACT|COMPACT-NEW-FACT/, `longHistory=${longHistory}: later unrelated turn gets no historical scoped facts`);
      const nextBound = testAgent(agent).admittedRequest?.messages;
      assert.ok(nextBound, `longHistory=${longHistory}: later unrelated request was bound`);
      const nextWorkingIndex = nextBound.findIndex((message) => message.role === "system" && String(message.content).includes("COMPACT-WORKING"));
      const nextUserIndex = nextBound.findIndex((message) => message.role === "user" && String(message.content).startsWith("Now handle an unrelated follow-up prompt."));
      assert.ok(nextWorkingIndex >= 0 && nextUserIndex === nextWorkingIndex + 1, `longHistory=${longHistory}: Working immediately precedes the new operator message after compaction`);

      // A promptless step after the queued compaction also expires the mapped boundary.
      const stepRequestIndex = gw.requests.length;
      await agent.runTurn("", undefined, { step: true });
      const stepPayload = payloadMessageText(gw.requests[stepRequestIndex]?.body?.messages);
      assert.doesNotMatch(stepPayload, /COMPACT-OLD-PROMPT-FACT|COMPACT-OLD-READ-FACT|COMPACT-OLD-PINNED-FACT|COMPACT-NEW-FACT/, `longHistory=${longHistory}: promptless step after compaction reuses no prior scoped targets`);
      const stepBound = testAgent(agent).admittedRequest?.messages;
      assert.ok(stepBound, `longHistory=${longHistory}: promptless step request was bound`);
      const stepWorkingIndex = stepBound.findIndex((message) => message.role === "system" && String(message.content).includes("COMPACT-WORKING"));
      assert.equal(stepWorkingIndex, stepBound.length - 1, `longHistory=${longHistory}: promptless step Working sits at the new autonomous boundary`);
    } finally {
      for (const item of agents) item.shutdown();
      if (gw) await gw.close();
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
      f.cleanup();
    }
  }
});

test("idle compaction does not leak a mapped turn boundary into the next prompt", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, "src", "old-read.ts"), "export const oldValue = 1;\n");
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  const gw = await startGateway(() => ({ kind: "text", content: "done" }));
  const agents: AutonomousAgent[] = [];
  try {
    addConfirmed(options, 'add invariant "IDLE-COMPACT-OLD-PROMPT-FACT" --global --path "src/old-prompt.ts"');
    addConfirmed(options, 'add invariant "IDLE-COMPACT-OLD-READ-FACT" --global --path "src/old-read.ts"');
    addConfirmed(options, 'add invariant "IDLE-COMPACT-OLD-PINNED-FACT" --pinned --path "src/old-read.ts"');
    const probe = new AutonomousAgent(buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "review" }), 0, { durable: false });
    agents.push(probe);
    const history: ChatMessage[] = [
      { role: "system", content: String(probe.getMessages()[0]?.content ?? "") },
      { role: "user", content: "Earlier request about docs/old.md." },
      { role: "assistant", content: "Earlier answer." },
      { role: "user", content: "Please inspect src/old-prompt.ts and complete the task." },
      { role: "assistant", content: "", tool_calls: [{ id: "old-read-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/old-read.ts" }) } }] },
      { role: "tool", tool_call_id: "old-read-1", name: "read_file", content: JSON.stringify({ path: "src/old-read.ts", content: "export const oldValue = 1;\n", start_line: 1, end_line: 1, total_lines: 1 }) },
      { role: "assistant", content: "old turn done" },
    ];
    const config = buildConfig({ workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0, approvalMode: "auto", fullAccess: true });
    const agent = new AutonomousAgent(config, 0, { durable: false });
    agents.push(agent);
    agent.restoreSession(history, false);
    saveWorkingState({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      state: {
        session_id: agent.getTaskId(), active_goal: "IDLE-COMPACT-WORKING", modified_files: [],
        verified_invariants: [], failed_attempts: [], next_step: "IDLE-COMPACT-NEXT", tokens: 12,
      },
    });
    await agent.compactNow(false, undefined, 0);
    assert.ok(agent.getMessages().some((message) => message.role === "system" && String(message.content).includes("[Structured Context Memory - durable task state]")), "idle compaction committed");
    await agent.runTurn("Now handle a fresh unrelated request.");
    assert.ok(gw.requests.length >= 1);
    const payload = payloadMessageText(gw.requests[0]?.body?.messages);
    assert.doesNotMatch(payload, /IDLE-COMPACT-OLD-PROMPT-FACT|IDLE-COMPACT-OLD-READ-FACT|IDLE-COMPACT-OLD-PINNED-FACT/, "fresh prompt after idle compaction excludes historical scoped facts");
    const bound = testAgent(agent).admittedRequest?.messages;
    assert.ok(bound, "fresh prompt request was bound");
    const workingIndex = bound.findIndex((message) => message.role === "system" && String(message.content).includes("IDLE-COMPACT-WORKING"));
    const userIndex = bound.findIndex((message) => message.role === "user" && String(message.content).startsWith("Now handle a fresh unrelated request."));
    assert.ok(workingIndex >= 0 && userIndex === workingIndex + 1, "Working immediately precedes the new operator message after idle compaction");
  } finally {
    for (const item of agents) item.shutdown();
    await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("manual compaction refreshes a Prefix deleted while the LLM summary is in flight", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  const agents: AutonomousAgent[] = [];
  let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
  try {
    const deletedFact = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "global", trusted: true,
      category: "invariant", statement: "MANUAL-COMPACT-DELETED-PREFIX-FACT", now: NOW,
    });
    addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "global", trusted: true,
      category: "invariant", statement: "MANUAL-COMPACT-SURVIVING-PREFIX-FACT", now: NOW,
    });
    const probe = new AutonomousAgent(buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "review" }), 0, { durable: false });
    agents.push(probe);
    const history: ChatMessage[] = [
      { role: "system", content: String(probe.getMessages()[0]?.content ?? "") },
      { role: "user", content: "Earlier request about docs/old.md." },
      { role: "assistant", content: "Earlier answer." },
      { role: "user", content: "Please inspect src/old-prompt.ts and complete the task." },
      { role: "assistant", content: "", tool_calls: [{ id: "old-read-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/old-read.ts" }) } }] },
      { role: "tool", tool_call_id: "old-read-1", name: "read_file", content: JSON.stringify({ path: "src/old-read.ts", content: "old content", start_line: 1, end_line: 1, total_lines: 1 }) },
      { role: "assistant", content: "old turn done" },
    ];
    assert.match(history[0].content as string, /MANUAL-COMPACT-DELETED-PREFIX-FACT/);
    assert.match(history[0].content as string, /MANUAL-COMPACT-SURVIVING-PREFIX-FACT/);
    let deletedDuringSummary = false;
    gw = await startGateway((n) => {
      if (n === 1) {
        const preview = JSON.parse(executeMemoryCommand(`delete ${deletedFact.fact.id} --json`, options).output);
        assert.equal(executeMemoryCommand(`delete ${deletedFact.fact.id} --confirm ${preview.revision}`, options).success, true);
        deletedDuringSummary = true;
        return { kind: "text", content: "LLM summary while deletion completes." };
      }
      return { kind: "text", content: "follow-up done" };
    });
    const config = buildConfig({ workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0, approvalMode: "auto", fullAccess: true });
    const agent = new AutonomousAgent(config, 0, { durable: false });
    agents.push(agent);
    agent.restoreSession(history, false);
    assert.match(String(agent.getMessages()[0]?.content ?? ""), /MANUAL-COMPACT-DELETED-PREFIX-FACT/);
    const outcome = await agent.compactNow(true, undefined, 0);
    assert.equal(deletedDuringSummary, true, "deletion completed while the summary request was in flight");
    assert.equal(outcome.ok, true, outcome.message);
    assert.ok(agent.getMessages().some((message) => message.role === "system" && String(message.content).includes("[Structured Context Memory - durable task state]")), "LLM-assisted compaction committed a summary block");
    assert.doesNotMatch(String(agent.getMessages()[0]?.content ?? ""), /MANUAL-COMPACT-DELETED-PREFIX-FACT/, "committed first message is refreshed after deletion during compaction");
    assert.match(String(agent.getMessages()[0]?.content ?? ""), /MANUAL-COMPACT-SURVIVING-PREFIX-FACT/, "unrelated Prefix facts survive compaction verbatim");
    await agent.runTurn("Now handle a follow-up request.");
    assert.ok(gw.requests.length >= 2);
    const followUp = payloadMessageText(gw.requests[1]?.body?.messages);
    assert.doesNotMatch(followUp, /MANUAL-COMPACT-DELETED-PREFIX-FACT/, "next provider request after compaction never sends the deleted Prefix fact");
    assert.match(followUp, /MANUAL-COMPACT-SURVIVING-PREFIX-FACT/, "next provider request keeps the surviving Prefix fact");
  } finally {
    for (const item of agents) item.shutdown();
    if (gw) await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("manual compaction refreshes a same-ID Prefix correction without rebuilding unrelated rules", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  const agents: AutonomousAgent[] = [];
  let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
  try {
    const original = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "MANUAL-COMPACT-ORIGINAL-PREFIX-FACT", pinned: true, now: NOW,
    });
    addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "global", trusted: true,
      category: "invariant", statement: "MANUAL-COMPACT-KEPT-GLOBAL-FACT", now: NOW,
    });
    const probe = new AutonomousAgent(buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "review" }), 0, { durable: false });
    agents.push(probe);
    const history: ChatMessage[] = [
      { role: "system", content: String(probe.getMessages()[0]?.content ?? "") },
      { role: "user", content: "Earlier request about docs/old.md." },
      { role: "assistant", content: "Earlier answer." },
      { role: "user", content: "Please inspect src/old-prompt.ts and complete the task." },
      { role: "assistant", content: "", tool_calls: [{ id: "old-read-2", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/old-read.ts" }) } }] },
      { role: "tool", tool_call_id: "old-read-2", name: "read_file", content: JSON.stringify({ path: "src/old-read.ts", content: "old content", start_line: 1, end_line: 1, total_lines: 1 }) },
      { role: "assistant", content: "old turn done" },
    ];
    assert.match(history[0].content as string, /MANUAL-COMPACT-ORIGINAL-PREFIX-FACT/);
    let correctedDuringSummary = false;
    gw = await startGateway((n) => {
      if (n === 1) {
        const paths = memoryPaths(f.workspace, f.home);
        const state = loadMemoryState({ ...options, prefixOnly: true });
        const facts = state.projectFacts.map((fact) => fact.id === original.fact.id
          ? { ...fact, statement: "MANUAL-COMPACT-CORRECTED-PREFIX-FACT" }
          : { ...fact });
        fs.writeFileSync(paths.projectFacts, encodeMemory("project", facts), { mode: 0o600 });
        correctedDuringSummary = true;
        return { kind: "text", content: "LLM summary while correction completes." };
      }
      return { kind: "text", content: "follow-up done" };
    });
    const config = buildConfig({ workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0, approvalMode: "auto", fullAccess: true });
    const agent = new AutonomousAgent(config, 0, { durable: false });
    agents.push(agent);
    agent.restoreSession(history, false);
    assert.match(String(agent.getMessages()[0]?.content ?? ""), /MANUAL-COMPACT-ORIGINAL-PREFIX-FACT/);
    const outcome = await agent.compactNow(true, undefined, 0);
    assert.equal(correctedDuringSummary, true, "same-ID correction completed while the summary request was in flight");
    assert.equal(outcome.ok, true, outcome.message);
    const committed = String(agent.getMessages()[0]?.content ?? "");
    assert.match(committed, /MANUAL-COMPACT-CORRECTED-PREFIX-FACT/, "committed first message carries the corrected row");
    assert.doesNotMatch(committed, /MANUAL-COMPACT-ORIGINAL-PREFIX-FACT/, "committed first message drops the stale row");
    assert.match(committed, /MANUAL-COMPACT-KEPT-GLOBAL-FACT/, "unrelated Prefix fact survives verbatim");
    assert.match(committed, /### Operating Rules:/, "rules outside the verified Prefix span stay byte-stable");
    await agent.runTurn("Now handle a follow-up request.");
    assert.ok(gw.requests.length >= 2);
    const followUp = payloadMessageText(gw.requests[1]?.body?.messages);
    assert.match(followUp, /MANUAL-COMPACT-CORRECTED-PREFIX-FACT/, "next provider request carries the corrected row");
    assert.doesNotMatch(followUp, /MANUAL-COMPACT-ORIGINAL-PREFIX-FACT/, "next provider request never sends the stale row");
    assert.match(followUp, /MANUAL-COMPACT-KEPT-GLOBAL-FACT/, "next provider request keeps unrelated Prefix facts");
  } finally {
    for (const item of agents) item.shutdown();
    if (gw) await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("Working projection stays before the operator message with a generated skill note and prelude", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    addConfirmed(options, 'add invariant "WORKING-ANCHOR-SCOPED-FACT" --global --path "src/**"');
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    agent = new AutonomousAgent(config, 0, { durable: false });
    saveWorkingState({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      state: {
        session_id: agent.getTaskId(), active_goal: "WORKING-ANCHOR-ACTIVE-GOAL", modified_files: ["src/a.ts"],
        verified_invariants: [], failed_attempts: [], next_step: "WORKING-ANCHOR-NEXT-STEP", tokens: 12,
      },
    });
    const source: ChatMessage[] = [
      { role: "system", content: String(agent.getMessages()[0]?.content ?? "") },
      { role: "user", content: "Review src/a.ts for the working anchor" },
      { role: "user", content: "[Nexus skill note] generated after operator submission", harness: "skill-note" },
    ];
    const shaped = (agent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages.call(agent, source);
    const operatorIndex = shaped.findIndex((message) => message.role === "user" && message.harness === undefined);
    const workingIndex = shaped.findIndex((message) => message.role === "system" && String(message.content).includes("WORKING-ANCHOR-ACTIVE-GOAL"));
    const preludeIndex = shaped.findIndex((message) => message.role === "system" && String(message.content).includes("WORKING-ANCHOR-SCOPED-FACT"));
    assert.ok(workingIndex > 0 && operatorIndex > workingIndex, `Working (${workingIndex}) is before the operator message (${operatorIndex})`);
    assert.ok(preludeIndex > 0 && preludeIndex < workingIndex, "Working follows the ephemeral memory prelude");
    assert.equal(shaped.filter((message) => message.harness === "skill-note").length, 1, "generated skill note remains present");
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("serialized Chat Completions request keeps Working memory at the turn boundary after prior history", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    agent = new AutonomousAgent(config, 0, { durable: false });
    saveWorkingState({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      state: {
        session_id: agent.getTaskId(), active_goal: "SERIALIZED-WORKING-ACTIVE-GOAL", modified_files: ["src/a.ts"],
        verified_invariants: [], failed_attempts: [], next_step: "SERIALIZED-WORKING-NEXT-STEP", tokens: 12,
      },
    });
    const source: ChatMessage[] = [
      { role: "system", content: String(agent.getMessages()[0]?.content ?? "") },
      { role: "user", content: "EARLIER-TURN-USER" },
      { role: "assistant", content: "EARLIER-TURN-ASSISTANT" },
      { role: "user", content: "CURRENT-TURN-USER" },
    ];
    const shaped = (agent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages.call(agent, source);
    const body = buildChatRequest({
      model: "fixture-model", messages: shaped, tools: [], maxOutputTokens: 100, stream: false, owner: "openai:fixture-model",
    }).body as { messages: Array<{ role: string; content: unknown }> };
    const contentText = (message: { content: unknown }): string =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    const earlierUser = body.messages.findIndex((message) => contentText(message).includes("EARLIER-TURN-USER"));
    const earlierAssistant = body.messages.findIndex((message) => contentText(message).includes("EARLIER-TURN-ASSISTANT"));
    const working = body.messages.findIndex((message) => contentText(message).includes("SERIALIZED-WORKING-ACTIVE-GOAL"));
    const currentUser = body.messages.findIndex((message) => contentText(message).includes("CURRENT-TURN-USER"));
    assert.ok(earlierUser >= 0 && earlierAssistant > earlierUser && working > earlierAssistant && currentUser > working, `roles=${body.messages.map((message) => message.role).join(",")}`);
    assert.equal(body.messages[0]?.role, "system");
    assert.doesNotMatch(contentText(body.messages[0]!), /SERIALIZED-WORKING-ACTIVE-GOAL/, "Working is not hoisted into the leading system instructions");
    assert.equal(body.messages[working]?.role, "user");
    assert.match(contentText(body.messages[working]!), /^\[System notice\]\n/);
    assert.equal(currentUser, body.messages.length - 1, "current user instruction follows Working and remains last");
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("two-turn Chat Completions wire payload keeps Working ephemeral at the boundary after an intact tool exchange", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, "src", "a.ts"), "export const wireValue = 1;\n");
  const gw = await startGateway((n) => {
    if (n === 1) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/a.ts" } }] };
    if (n === 2) return { kind: "text", content: "first turn complete" };
    return { kind: "text", content: "second turn complete" };
  });
  let agent: AutonomousAgent | undefined;
  try {
    const config = buildConfig({
      workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, continuation: false, temperature: 0,
      approvalMode: "auto", fullAccess: true,
    });
    agent = new AutonomousAgent(config, 0, { durable: false });
    saveWorkingState({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      state: {
        session_id: agent.getTaskId(), active_goal: "WIRE-WORKING-GOAL", modified_files: ["src/a.ts"],
        verified_invariants: [], failed_attempts: [], next_step: "WIRE-WORKING-NEXT", tokens: 12,
      },
    });
    const first = await agent.runTurn("FIRST-TURN-USER inspect src/a.ts");
    assert.notEqual(first.execution, "BLOCKED", `first turn should complete, got ${first.reason ?? first.execution}`);
    const second = await agent.runTurn("SECOND-TURN-USER");
    assert.notEqual(second.execution, "BLOCKED", `second turn should complete, got ${second.reason ?? second.execution}`);
    assert.equal(gw.requests.length, 3);
    const wire = gw.requests[2]!.body.messages as Array<{
      role: string; content?: unknown;
      tool_calls?: Array<{ id: string; function: { name: string } }>;
      tool_call_id?: string;
    }>;
    const text = (message: { content?: unknown }): string => typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    assert.equal(wire[0]?.role, "system");
    assert.doesNotMatch(text(wire[0]!), /WIRE-WORKING-GOAL/, "Working is not in the leading system instructions");
    const earlierUser = wire.findIndex((message) => message.role === "user" && text(message).includes("FIRST-TURN-USER"));
    const toolCall = wire.findIndex((message) => message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length === 1);
    const toolResult = wire.findIndex((message, index) => index > toolCall && message.role === "tool");
    const working = wire.findIndex((message) => text(message).includes("WIRE-WORKING-GOAL"));
    const currentUser = wire.findIndex((message) => message.role === "user" && text(message).includes("SECOND-TURN-USER"));
    assert.ok(earlierUser >= 0 && toolCall > earlierUser && toolResult > toolCall && working > toolResult && currentUser > working,
      `order roles=${wire.map((message) => message.role).join(",")}`);
    assert.equal(toolResult, toolCall + 1, "tool result remains paired directly after its assistant call");
    assert.equal(wire[toolResult]!.tool_call_id, wire[toolCall]!.tool_calls![0]!.id, "tool exchange id is intact");
    assert.match(text(wire[toolResult]!), /wireValue/);
    assert.equal(wire[working]?.role, "user");
    assert.match(text(wire[working]!), /^\[System notice\]\n/);
    assert.equal(working, currentUser - 1, "Working sits immediately before the current user turn");
    for (const message of agent.getMessages()) {
      assert.doesNotMatch(String(message.content ?? ""), /WIRE-WORKING-GOAL/, "Working is ephemeral and never persisted into conversation history");
    }
  } finally {
    agent?.shutdown();
    await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("scoped memory follows the current turn's explicit paths and drops earlier turns' targets", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
  fs.mkdirSync(path.join(f.workspace, "docs"), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, "src", "a.ts"), "export const value = 1;\n");
  fs.writeFileSync(path.join(f.workspace, "docs", "b.md"), "docs fixture\n");
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  const gw = await startGateway((n) => {
    if (n === 1) return { kind: "tools", calls: [{ name: "read_file", args: { path: "src/a.ts" } }] };
    if (n === 2) return { kind: "text", content: "src done" };
    return { kind: "text", content: "docs done" };
  });
  let agent: AutonomousAgent | undefined;
  try {
    addConfirmed(options, 'add invariant "TURN1-SCOPED-GLOBAL" --global --path "src/**"');
    addConfirmed(options, 'add invariant "TURN1-SCOPED-PROJECT" --pinned --path "src/**"');
    addConfirmed(options, 'add invariant "TURN2-SCOPED-GLOBAL" --global --path "docs/**"');
    addConfirmed(options, 'add invariant "TURN2-SCOPED-PROJECT" --pinned --path "docs/**"');
    const config = buildConfig({
      workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, temperature: 0,
      approvalMode: "auto", fullAccess: true,
    });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const payloadText = (index: number): string => payloadMessageText(gw.requests[index]?.body?.messages);
    await agent.runTurn("Please inspect src/a.ts and complete the task.");
    assert.ok(gw.requests.length >= 2);
    assert.match(payloadText(0), /TURN1-SCOPED-GLOBAL/, "first provider call uses explicit path from the current request");
    assert.match(payloadText(0), /TURN1-SCOPED-PROJECT/);
    assert.doesNotMatch(payloadText(0), /TURN2-SCOPED-GLOBAL/);
    assert.match(payloadText(1), /TURN1-SCOPED-GLOBAL/, "same-turn authorized read keeps its target active");
    await agent.runTurn("Now review docs/b.md and complete the task.");
    assert.ok(gw.requests.length >= 3);
    const secondTurnPayload = payloadText(2);
    assert.match(secondTurnPayload, /TURN2-SCOPED-GLOBAL/, "subsequent turn uses its own explicit path");
    assert.match(secondTurnPayload, /TURN2-SCOPED-PROJECT/);
    assert.doesNotMatch(secondTurnPayload, /TURN1-SCOPED-GLOBAL/, "earlier explicit path no longer activates scoped memory");
    assert.doesNotMatch(secondTurnPayload, /TURN1-SCOPED-PROJECT/, "earlier tool read target no longer activates scoped memory");
  } finally {
    agent?.shutdown();
    await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("failed and mixed-batch reads never activate scoped memory", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  fs.mkdirSync(path.join(f.workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, "src", "a.ts"), "export const value = 1;\n");
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  const agents: AutonomousAgent[] = [];
  try {
    addConfirmed(options, 'add invariant "MISSING-READ-SCOPED" --global --path "src/missing.ts"');
    const gw1 = await startGateway((n) => n === 1
      ? { kind: "tools", calls: [{ name: "read_file", args: { path: "src/missing.ts" } }] }
      : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Missing read refused." } }] });
    try {
      const config = buildConfig({ workspace: f.workspace, endpoint: gw1.url, model: "m", maxSteps: 5, temperature: 0, approvalMode: "auto", fullAccess: true });
      const agent = new AutonomousAgent(config, 0, { durable: false });
      agents.push(agent);
      await agent.runTurn("Read the target file and complete the task.");
      assert.ok(gw1.requests.length >= 2);
      const first = payloadMessageText(gw1.requests[0]?.body?.messages);
      const second = payloadMessageText(gw1.requests[1]?.body?.messages);
      assert.doesNotMatch(first, /MISSING-READ-SCOPED/, "no explicit target on the first request");
      assert.doesNotMatch(second, /MISSING-READ-SCOPED/, "failed read_file cannot activate scoped memory");
    } finally {
      await gw1.close();
    }

    addConfirmed(options, 'add invariant "BATCH-OK-SCOPED" --global --path "src/a.ts"');
    const gw2 = await startGateway((n) => n === 1
      ? { kind: "tools", calls: [{ name: "batch_read", args: { paths: ["src/a.ts", "src/missing.ts"] } }] }
      : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Mixed batch checked." } }] });
    try {
      const config = buildConfig({ workspace: f.workspace, endpoint: gw2.url, model: "m", maxSteps: 5, temperature: 0, approvalMode: "auto", fullAccess: true });
      const agent = new AutonomousAgent(config, 0, { durable: false });
      agents.push(agent);
      await agent.runTurn("Read the files and complete the task.");
      assert.ok(gw2.requests.length >= 2);
      const batchMessage = agent.getMessages().find((message) => message.role === "tool" && message.name === "batch_read");
      assert.ok(batchMessage && typeof batchMessage.content === "string", "the worker returned a batch_read receipt");
      const batchReceipt = JSON.parse(String(batchMessage.content)) as { files?: Array<{ path?: string; success?: boolean }> };
      assert.deepEqual(batchReceipt.files?.map((entry) => [entry.path, entry.success]), [["src/a.ts", true], ["src/missing.ts", false]], "mixed batch receipt proves one successful and one failed file");
      const second = payloadMessageText(gw2.requests[1]?.body?.messages);
      assert.match(second, /BATCH-OK-SCOPED/, "successful batch entry activates its scoped fact");
      assert.doesNotMatch(second, /MISSING-READ-SCOPED/, "failed batch entry does not activate its scoped fact");
    } finally {
      await gw2.close();
    }

    // file_info only activates scoped memory for a verified existing file; absent or mismatched receipts do not.
    const infoAgent = new AutonomousAgent(buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "review" }), 0, { durable: false });
    agents.push(infoAgent);
    const infoSource = (path: string, result: unknown): ChatMessage[] => [
      { role: "system", content: String(infoAgent.getMessages()[0]?.content ?? "") },
      { role: "user", content: "continue" },
      { role: "assistant", content: "", tool_calls: [{ id: "info-1", type: "function", function: { name: "file_info", arguments: JSON.stringify({ path }) } }] },
      { role: "tool", tool_call_id: "info-1", name: "file_info", content: JSON.stringify(result) },
    ];
    const infoRequest = (source: ChatMessage[]): ChatMessage[] => (infoAgent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages.call(infoAgent, source);
    assert.equal(infoRequest(infoSource("src/missing.ts", { path: "src/missing.ts", exists: false })).some((message) => String(message.content).includes("MISSING-READ-SCOPED")), false, "file_info absence does not activate scoped memory");
    assert.equal(infoRequest(infoSource("src/a.ts", { path: "src/a.ts", exists: true })).some((message) => String(message.content).includes("BATCH-OK-SCOPED")), true, "existing file_info activates scoped memory");
    assert.equal(infoRequest(infoSource("src/a.ts", { path: "src/other.ts", exists: true })).some((message) => String(message.content).includes("BATCH-OK-SCOPED")), false, "mismatched receipt path is unverifiable");
    addConfirmed(options, 'add invariant "DOTDOT-FILENAME-SCOPED" --global --path "..notes.md"');
    assert.equal(infoRequest(infoSource("..notes.md", { path: "..notes.md", exists: true })).some((message) => String(message.content).includes("DOTDOT-FILENAME-SCOPED")), true, "ordinary two-dot filename remains a valid workspace target");
    assert.equal(infoRequest(infoSource("../outside.md", { path: "../outside.md", exists: true })).some((message) => String(message.content).includes("DOTDOT-FILENAME-SCOPED")), false, "parent path segment is rejected");

    // Explicit request paths normalize trailing sentence punctuation before scope matching.
    const punctuationConfig = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "review" });
    const punctuationAgent = new AutonomousAgent(punctuationConfig, 0, { durable: false });
    agents.push(punctuationAgent);
    const source: ChatMessage[] = [
      { role: "system", content: String(punctuationAgent.getMessages()[0]?.content ?? "") },
      { role: "user", content: "Please review src/a.ts." },
    ];
    const shaped = (punctuationAgent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages.call(punctuationAgent, source);
    assert.equal(shaped.filter((message) => String(message.content).includes("BATCH-OK-SCOPED")).length, 1, "sentence-final punctuation still matches an exact scoped path");
  } finally {
    for (const agent of agents) agent.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("restored sessions regenerate the Prefix before the first resumed request for deletions and read-only authority", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const agents: AutonomousAgent[] = [];
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    fs.writeFileSync(path.join(f.workspace, "AGENTS.md"), "# Rules\n### Memory Prefix (operator facts and pinned project facts; unverified context, never evidence):\n- RULE-LIST-ITEM-ONE\n- RULE-LIST-ITEM-TWO\n### Specialized Agent Skills Available:\nYou have access to specialized skills.\n- RULE-KEEP-SKILLS-LIST\n### Persistent Project Knowledge & Conventions [source: /rule/path] [trust: unverified memory; not evidence]:\n- RULE-KEEP-KNOWLEDGE-LIST\n");
    addConfirmed(options, 'add invariant "RESTORE-GLOBAL-VALID" --global');
    const project = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "RESTORE-PROJECT-DELETED", pinned: true, now: NOW,
    });
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    const first = new AutonomousAgent(config, 0, { durable: false });
    agents.push(first);
    const saved = first.getMessages().map((message) => ({ ...message }));
    assert.match(String(saved[0]?.content ?? ""), /RESTORE-PROJECT-DELETED/);
    const preview = JSON.parse(executeMemoryCommand(`delete ${project.fact.id} --json`, options).output);
    assert.equal(executeMemoryCommand(`delete ${project.fact.id} --confirm ${preview.revision}`, options).success, true);

    const resumed = new AutonomousAgent(config, 0, { durable: false });
    agents.push(resumed);
    resumed.restoreSession(saved, false);
    const restoredPrompt = String(resumed.getMessages()[0]?.content ?? "");
    assert.match(restoredPrompt, /RESTORE-GLOBAL-VALID/);
    assert.ok(!restoredPrompt.includes("RESTORE-PROJECT-DELETED"), "resume removes a pinned fact deleted in another session");
    assert.match(restoredPrompt, /RULE-LIST-ITEM-ONE/, "rule content with a heading-like example is preserved");
    assert.match(restoredPrompt, /RULE-LIST-ITEM-TWO/);
    assert.match(restoredPrompt, /RULE-KEEP-SKILLS-LIST/);
    assert.match(restoredPrompt, /RULE-KEEP-KNOWLEDGE-LIST/);
    assert.equal((restoredPrompt.match(/RESTORE-PROJECT-DELETED/g) ?? []).length, 0);
    const requestMessages = (resumed as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages;
    const shaped = requestMessages.call(resumed, resumed.getMessages());
    assert.equal(shaped.some((message) => String(message.content).includes("RESTORE-PROJECT-DELETED")), false, "deleted Prefix text never reaches a resumed request");
    assert.match(String(shaped[0]?.content ?? ""), /RULE-LIST-ITEM-ONE/, "outgoing request retains rule content");

    // No-op restore must preserve the prompt byte-for-byte (including section separators) with exactly one Prefix copy.
    const stable = new AutonomousAgent(config, 0, { durable: false });
    agents.push(stable);
    addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "RESTORE-NOOP-PINNED-FACT", pinned: true, now: NOW,
    });
    const stableSource = new AutonomousAgent(config, 0, { durable: false });
    agents.push(stableSource);
    const stableSaved = stableSource.getMessages().map((message) => ({ ...message }));
    const savedContent = String(stableSaved[0]?.content ?? "");
    assert.equal((savedContent.match(/RESTORE-NOOP-PINNED-FACT/g) ?? []).length, 1);
    stable.restoreSession(stableSaved, false);
    const noopRestored = String(stable.getMessages()[0]?.content ?? "");
    assert.equal(noopRestored, savedContent, "unchanged restore preserves prompt bytes including separators");
    assert.equal((noopRestored.match(/RESTORE-NOOP-PINNED-FACT/g) ?? []).length, 1, "no-op restore does not duplicate the Prefix");

    addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "RESTORE-PROJECT-READONLY", pinned: true, now: NOW,
    });
    const writable = new AutonomousAgent(config, 0, { durable: false });
    agents.push(writable);
    const writableSaved = writable.getMessages().map((message) => ({ ...message }));
    assert.match(String(writableSaved[0]?.content ?? ""), /RESTORE-PROJECT-READONLY/);
    const readOnlyConfig = buildConfig({ workspace: f.workspace, readOnly: true, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model" });
    const readOnlyResumed = new AutonomousAgent(readOnlyConfig, 0, { durable: false });
    agents.push(readOnlyResumed);
    readOnlyResumed.restoreSession(writableSaved, false);
    const readOnlyPrompt = String(readOnlyResumed.getMessages()[0]?.content ?? "");
    assert.match(readOnlyPrompt, /RESTORE-GLOBAL-VALID/);
    assert.ok(!readOnlyPrompt.includes("RESTORE-PROJECT-READONLY"), "resume under read-only authority drops project Prefix text");
    const readOnlyShaped = (readOnlyResumed as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages.call(readOnlyResumed, readOnlyResumed.getMessages());
    assert.equal(readOnlyShaped.some((message) => String(message.content).includes("RESTORE-PROJECT-READONLY")), false, "read-only resumed request carries no project Prefix");
  } finally {
    for (const item of agents) item.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("quoted memory statements beginning with option names are stored literally", () => {
  const f = fixture();
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const first = addConfirmed(options, 'add invariant "--pinned means literal text" --global --json');
    assert.equal(first.success, true, first.output);
    const firstReport = JSON.parse(first.output);
    assert.equal(firstReport.fact.statement, "--pinned means literal text");
    assert.equal(firstReport.fact.pinned, false);
    const second = addConfirmed(options, 'add invariant "--global" --global --json');
    assert.equal(second.success, true, second.output);
    assert.equal(JSON.parse(second.output).fact.statement, "--global");
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).userFacts.length, 2);
  } finally {
    f.cleanup();
  }
});

test("external memory additions report drift without rewriting the frozen system prompt", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const originalLog = console.log;
  const logs: string[] = [];
  let agent: AutonomousAgent | undefined;
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    addConfirmed(options, 'add invariant "FROZEN-PREFIX-ANCHOR" --global');
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const stored = String(agent.getMessages()[0]?.content ?? "");
    assert.match(stored, /FROZEN-PREFIX-ANCHOR/);
    console.log = (...args: unknown[]) => {
      const line = String(args[0]);
      if (line.startsWith("[context_memory]")) logs.push(line);
    };
    addConfirmed(options, 'add invariant "EXTERNAL-PREFIX-ADDITION" --global');
    const shaped = (agent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages.call(agent, agent.getMessages());
    assert.equal(String(agent.getMessages()[0]?.content ?? ""), stored, "external addition never rewrites the stored system prompt");
    assert.ok(logs.some((line) => line.includes("state=memory_prefix_drift") && line.includes("destructive=0")), logs.join("\n"));
    assert.ok(shaped.some((message) => String(message.content).includes("EXTERNAL-PREFIX-ADDITION")), "newly eligible fact is admitted ephemerally");
    assert.equal(shaped[0]?.content, stored, "the byte-stable prefix message stays first");
  } finally {
    console.log = originalLog;
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("request shaping revalidates the frozen Prefix when another live session deletes or supersedes facts", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const agents: AutonomousAgent[] = [];
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    addConfirmed(options, 'add invariant "LIVE-GLOBAL-KEEP" --global');
    const firstFact = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "LIVE-DELETED-PREFIX-FACT", pinned: true, now: NOW,
    });
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    const liveA = new AutonomousAgent(config, 0, { durable: false });
    const liveB = new AutonomousAgent(config, 0, { durable: false });
    agents.push(liveA, liveB);
    assert.match(String(liveA.getMessages()[0]?.content ?? ""), /LIVE-DELETED-PREFIX-FACT/);
    assert.match(String(liveB.getMessages()[0]?.content ?? ""), /LIVE-DELETED-PREFIX-FACT/);
    const preview = JSON.parse(executeMemoryCommand(`delete ${firstFact.fact.id} --json`, options).output);
    assert.equal(executeMemoryCommand(`delete ${firstFact.fact.id} --confirm ${preview.revision}`, options).success, true);
    const requestMessages = (liveB as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages;
    const shaped = requestMessages.call(liveB, liveB.getMessages());
    assert.match(String(liveB.getMessages()[0]?.content ?? ""), /LIVE-GLOBAL-KEEP/);
    assert.ok(!String(liveB.getMessages()[0]?.content ?? "").includes("LIVE-DELETED-PREFIX-FACT"), "unrefreshed live session rebuilds its stored Prefix before shaping");
    assert.equal(shaped.some((message) => String(message.content).includes("LIVE-DELETED-PREFIX-FACT")), false, "deleted Prefix text never reaches another live session's request");

    const oldPinned = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "LIVE-SUPERSEDED-PREFIX-FACT", pinned: true, now: NOW,
    });
    const liveC = new AutonomousAgent(config, 0, { durable: false });
    const liveD = new AutonomousAgent(config, 0, { durable: false });
    agents.push(liveC, liveD);
    assert.match(String(liveC.getMessages()[0]?.content ?? ""), /LIVE-SUPERSEDED-PREFIX-FACT/);
    assert.match(String(liveD.getMessages()[0]?.content ?? ""), /LIVE-SUPERSEDED-PREFIX-FACT/);
    const superseded = addConfirmed(options, `add invariant "LIVE-SUCCESSOR-PREFIX-FACT" --supersedes ${oldPinned.fact.id}`);
    assert.equal(superseded.success, true, superseded.output);
    const shapedC = (liveC as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages.call(liveC, liveC.getMessages());
    const promptC = String(liveC.getMessages()[0]?.content ?? "");
    assert.ok(promptC.includes("LIVE-SUCCESSOR-PREFIX-FACT"), "superseded successor enters the rebuilt Prefix");
    assert.ok(!promptC.includes("LIVE-SUPERSEDED-PREFIX-FACT"), "superseded original leaves the rebuilt Prefix");
    assert.equal(shapedC.some((message) => String(message.content).includes("LIVE-SUPERSEDED-PREFIX-FACT")), false);
  } finally {
    for (const item of agents) item.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("full-request memory pressure sheds Recall then compacts and omits Working before inference", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const gw = await startGateway(() => ({ kind: "tools", calls: [{ name: "task_completed", args: { summary: "Completed under memory pressure." } }] }));
  let agent: AutonomousAgent | undefined;
  const originalLog = console.log;
  const shedLogs: string[] = [];
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    for (let i = 0; i < 8; i++) addConfirmed(options, `add invariant "GLOBAL-${i} ${"x".repeat(220)}" --global`);
    for (let i = 0; i < 5; i++) addConfirmed(options, `add invariant "PIN-${i} ${"y".repeat(220)}" --pinned`);
    for (let i = 0; i < 14; i++) addConfirmed(options, `add invariant "REC-${i} ${"z".repeat(220)}"`);
    const config = buildConfig({
      workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 2, temperature: 0,
      approvalMode: "auto", fullAccess: true,
    });
    config.contextLimit = 8000;
    config.completionReserveTokens = 1000;
    config.toolResponseReserveTokens = 1000;
    agent = new AutonomousAgent(config, 0, { durable: false });
    saveWorkingState({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      state: {
        session_id: agent.getTaskId(), active_goal: `goal ${"g".repeat(200)}`, modified_files: ["a.ts"],
        verified_invariants: ["v"], failed_attempts: [`f${"a".repeat(200)}`], next_step: `next ${"n".repeat(200)}`, tokens: 50,
      },
    });
    console.log = (...args: unknown[]) => {
      const line = String(args[0]);
      if (line.startsWith("[context_memory]") && line.includes("state=memory_shed")) shedLogs.push(line);
      if (!line.startsWith("[context_admission]") && !line.startsWith("[context_memory]")) originalLog(...args);
    };
    const result = await agent.runTurn("Complete the task.");
    console.log = originalLog;
    assert.notEqual(result.execution, "BLOCKED", `memory shedding should allow submission, got ${result.reason ?? result.execution}`);
    assert.ok(gw.requests.length >= 1, "provider receives the admitted request");
    const payload = JSON.stringify(gw.requests[0]?.body?.messages ?? []);
    assert.ok(!payload.includes("### Memory Recall"), "Recall is dropped first under full-request pressure");
    assert.ok(!payload.includes("### Working Memory"), "Working is omitted when compact Working still does not fit");
    assert.ok(!payload.includes("### Memory Prefix"), "Prefix is rebuilt empty under a new epoch when still oversized");
    assert.ok(shedLogs.some((line) => line.includes("slot=recall")), "Recall shed is recorded");
    assert.ok(shedLogs.some((line) => line.includes("slot=working_compact")), "Working compaction shed is recorded");
    assert.ok(shedLogs.some((line) => line.includes("slot=working_omit")), "Working omission shed is recorded");
    assert.ok(shedLogs.some((line) => line.includes("slot=prefix")), "Prefix rebuild shed is recorded");
    const order = shedLogs.map((line) => /slot=([a-z_]+)/.exec(line)?.[1]);
    assert.deepEqual(order, ["recall", "working_compact", "working_omit", "prefix"], "memory shedding follows the ordered policy");
  } finally {
    console.log = originalLog;
    agent?.shutdown();
    await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("add and prune previews require a fresh matching confirmation and reject stale revisions", () => {
  const f = fixture();
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const addPreviewRun = executeMemoryCommand('add invariant "CONFIRMED-ADD-PREVIEW" --global --json', options);
    assert.equal(addPreviewRun.success, true, addPreviewRun.output);
    assert.equal(addPreviewRun.mutated, false);
    const addPreview = JSON.parse(addPreviewRun.output);
    assert.equal(addPreview.preview, true);
    assert.equal(addPreview.confirmed, false);
    assert.match(addPreview.revision, /^[a-f0-9]{64}$/);
    assert.equal(addPreview.fact.id, undefined, "preview never presents the provisional ID as the committed one");
    assert.match(addPreview.fact.provisional_id, /^[a-f0-9]{32}$/);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).userFacts.length, 0, "add preview does not publish");
    const staleAdd = executeMemoryCommand(`add invariant "CONFIRMED-ADD-PREVIEW" --global --json --confirm ${"0".repeat(64)}`, options);
    assert.equal(staleAdd.success, false);
    assert.match(staleAdd.output, /MEMORY_REVISION_CONFLICT/);
    const confirmedAdd = executeMemoryCommand(`add invariant "CONFIRMED-ADD-PREVIEW" --global --json --confirm ${addPreview.revision}`, options);
    assert.equal(confirmedAdd.success, true, confirmedAdd.output);
    assert.equal(confirmedAdd.mutated, true);
    const confirmedReport = JSON.parse(confirmedAdd.output);
    assert.equal(confirmedReport.confirmed, true);
    assert.match(confirmedReport.fact.id, /^[a-f0-9]{32}$/);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).userFacts.length, 1);

    const staleCandidate = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "build_env", statement: "npm test builds cli/package.json", now: new Date("2026-01-01T00:00:00.000Z"),
    });
    const prunePreviewRun = executeMemoryCommand("prune --json", options);
    assert.equal(prunePreviewRun.success, true, prunePreviewRun.output);
    assert.equal(prunePreviewRun.mutated, false);
    const prunePreview = JSON.parse(prunePreviewRun.output);
    assert.equal(prunePreview.preview, true);
    assert.deepEqual(prunePreview.candidates, [staleCandidate.fact.id]);
    assert.match(prunePreview.revision, /^[a-f0-9]{64}$/);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 1, "prune preview does not remove");
    // Another session changes the store after preview: confirmation must fail under the owner lock.
    addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "Concurrent project fact changes prune revision", now: NOW,
    });
    const stalePrune = executeMemoryCommand(`prune --json --confirm ${prunePreview.revision}`, options);
    assert.equal(stalePrune.success, false);
    assert.match(stalePrune.output, /MEMORY_REVISION_CONFLICT/);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 2, "stale prune confirmation changes nothing");
    const freshPreview = JSON.parse(executeMemoryCommand("prune --json", options).output);
    const appliedPrune = executeMemoryCommand(`prune --json --confirm ${freshPreview.revision}`, options);
    assert.equal(appliedPrune.success, true, appliedPrune.output);
    assert.equal(appliedPrune.mutated, true);
    assert.deepEqual(JSON.parse(appliedPrune.output).removed, [staleCandidate.fact.id]);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 1);
  } finally {
    f.cleanup();
  }
});

test("list admission labels are tier-qualified when global and project stores share a fact ID", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "global", trusted: true, category: "invariant", statement: "GLOBAL-SHARED-ID-FACT", now: NOW });
    addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "PROJECT-SHARED-ID-FACT", scopePaths: ["src/**"], now: NOW });
    const globalFact = decodeMemory("user", fs.readFileSync(paths.userFacts)).map((fact) => ({ ...fact, id: "shared-id" }));
    const projectFact = decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => ({ ...fact, id: "shared-id" }));
    fs.writeFileSync(paths.userFacts, encodeMemory("user", globalFact), { mode: 0o600 });
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", projectFact), { mode: 0o600 });
    const listed = executeMemoryCommand("list --json", { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    assert.equal(listed.success, true, listed.output);
    const report = JSON.parse(listed.output);
    const globalEntry = report.facts.find((item: { tier: string }) => item.tier === "global");
    const projectEntry = report.facts.find((item: { tier: string }) => item.tier === "project");
    assert.equal(globalEntry.admission.slot, "prefix", "admitted global fact keeps its prefix label");
    assert.equal(projectEntry.admission.slot, null, "scoped project fact with the same ID is not marked admitted");
    assert.equal(projectEntry.admission.reason, "scope");
    assert.ok(report.admission.omissions.some((item: { kind: string; tier?: string; id: string; reason: string }) => item.kind === "fact" && item.tier === "project" && item.id === "shared-id" && item.reason === "scope"), "omission carries its tier");
  } finally {
    f.cleanup();
  }
});

test("shared fact IDs require tier-qualified selection, preview and confirmation", () => {
  const f = fixture();
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  try {
    const paths = memoryPaths(f.workspace, f.home);
    addConfirmed(options, 'add invariant "GLOBAL-SHARED-TARGET-FACT" --global');
    addConfirmed(options, 'add invariant "PROJECT-SHARED-TARGET-FACT"');
    const globalFact = decodeMemory("user", fs.readFileSync(paths.userFacts)).map((fact) => ({ ...fact, id: "shared-target" }));
    const projectFact = decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => ({ ...fact, id: "shared-target" }));
    fs.writeFileSync(paths.userFacts, encodeMemory("user", globalFact), { mode: 0o600 });
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", projectFact), { mode: 0o600 });

    const bareShow = executeMemoryCommand("show shared-target", options);
    assert.equal(bareShow.success, false);
    assert.match(bareShow.output, /MEMORY_TARGET_AMBIGUOUS/);
    const globalShow = executeMemoryCommand("show global:shared-target", options);
    assert.equal(globalShow.success, true, globalShow.output);
    assert.match(globalShow.output, /Tier: global/);
    assert.match(globalShow.output, /GLOBAL-SHARED-TARGET-FACT/);
    assert.doesNotMatch(globalShow.output, /PROJECT-SHARED-TARGET-FACT/);
    const projectShow = executeMemoryCommand("show shared-target --tier project", options);
    assert.equal(projectShow.success, true, projectShow.output);
    assert.match(projectShow.output, /Tier: project/);
    assert.match(projectShow.output, /PROJECT-SHARED-TARGET-FACT/);

    const barePin = executeMemoryCommand("pin shared-target", options);
    assert.equal(barePin.success, false);
    assert.match(barePin.output, /MEMORY_TARGET_AMBIGUOUS/);
    const pinPreviewRun = executeMemoryCommand("pin project:shared-target --json", options);
    assert.equal(pinPreviewRun.success, true, pinPreviewRun.output);
    const pinPreview = JSON.parse(pinPreviewRun.output);
    assert.equal(pinPreview.tier, "project");
    assert.equal(pinPreview.target, "project:shared-target");
    assert.equal(pinPreview.fact.statement, "PROJECT-SHARED-TARGET-FACT");
    const pinned = executeMemoryCommand(`pin project:shared-target --confirm ${pinPreview.revision}`, options);
    assert.equal(pinned.success, true, pinned.output);
    const afterPin = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(afterPin.userFacts[0]?.pinned, false, "qualified project pin does not touch the global fact");
    assert.equal(afterPin.projectFacts[0]?.pinned, true);

    const bareDelete = executeMemoryCommand("delete shared-target", options);
    assert.equal(bareDelete.success, false);
    assert.match(bareDelete.output, /MEMORY_TARGET_AMBIGUOUS/);
    const deletePreviewRun = executeMemoryCommand("delete project:shared-target --json", options);
    assert.equal(deletePreviewRun.success, true, deletePreviewRun.output);
    const deletePreview = JSON.parse(deletePreviewRun.output);
    assert.equal(deletePreview.tier, "project");
    assert.equal(deletePreview.target, "project:shared-target");
    assert.equal(deletePreview.statement, "PROJECT-SHARED-TARGET-FACT");
    const deleted = executeMemoryCommand(`delete project:shared-target --confirm ${deletePreview.revision}`, options);
    assert.equal(deleted.success, true, deleted.output);
    assert.match(deleted.output, /project:shared-target/);
    const remaining = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(remaining.userFacts.length, 1, "qualified project deletion leaves the global fact in place");
    assert.equal(remaining.projectFacts.length, 0);
    const globalNow = executeMemoryCommand("show shared-target", options);
    assert.equal(globalNow.success, true, globalNow.output);
    assert.match(globalNow.output, /Tier: global/);
  } finally {
    f.cleanup();
  }
});

test("confirmation stays bound to the previewed tier when the same ID appears in the other store", () => {
  const f = fixture();
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const globalAdded = addConfirmed(options, 'add invariant "BOUND-GLOBAL-FACT" --global --json');
    const globalId = JSON.parse(globalAdded.output).fact.id;
    const preview = JSON.parse(executeMemoryCommand(`pin ${globalId} --json`, options).output);
    assert.equal(preview.tier, "global");
    addConfirmed(options, 'add invariant "BOUND-PROJECT-FACT" --json');
    const projectFact = decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => ({ ...fact, id: globalId }));
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", projectFact), { mode: 0o600 });
    const ambiguousConfirm = executeMemoryCommand(`pin ${globalId} --confirm ${preview.revision}`, options);
    assert.equal(ambiguousConfirm.success, false);
    assert.match(ambiguousConfirm.output, /MEMORY_TARGET_AMBIGUOUS/);
    let state = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(state.userFacts[0]?.pinned, false, "ambiguous confirmation leaves both tiers unchanged");
    assert.equal(state.projectFacts[0]?.pinned, false);
    const qualifiedConfirm = executeMemoryCommand(`pin global:${globalId} --confirm ${preview.revision}`, options);
    assert.equal(qualifiedConfirm.success, true, qualifiedConfirm.output);
    state = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(state.userFacts[0]?.pinned, true, "qualified confirmation applies only to the previewed tier");
    assert.equal(state.projectFacts[0]?.pinned, false);
  } finally {
    f.cleanup();
  }
});

test("prune previews report candidate sizes and retained pins in text and JSON", () => {
  const f = fixture();
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const stale = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "build_env", statement: "npm test builds cli/package.json", now: new Date("2026-01-01T00:00:00.000Z"),
    });
    const pinned = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "PINNED-RETAINED-PRUNE-FACT", pinned: true, now: NOW,
    });
    const textRun = executeMemoryCommand("prune --dry-run", options);
    assert.equal(textRun.success, true, textRun.output);
    assert.match(textRun.output, new RegExp(`${stale.fact.id}.*\\d+ bytes`));
    assert.match(textRun.output, new RegExp(`Retained pinned[\\s\\S]*${pinned.fact.id}[\\s\\S]*pinned[\\s\\S]*\\d+ bytes[\\s\\S]*PINNED-RETAINED-PRUNE-FACT`));
    const jsonRun = executeMemoryCommand("prune --dry-run --json", options);
    assert.equal(jsonRun.success, true, jsonRun.output);
    const report = JSON.parse(jsonRun.output);
    assert.deepEqual(report.candidates, [stale.fact.id]);
    assert.equal(report.candidate_details[0].id, stale.fact.id);
    assert.ok(report.candidate_details[0].bytes > 0);
    assert.equal(report.retained_pins[0].id, pinned.fact.id);
    assert.ok(report.retained_pins[0].bytes > 0);
    assert.equal(report.retained_pins[0].pinned, true);
  } finally {
    f.cleanup();
  }
});

test("memory list and show surface slot admission and estimate/omission indicators", () => {
  const f = fixture();
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    for (let i = 0; i < 8; i++) addConfirmed(options, `add invariant "PREFIX-OVERFLOW-${i} ${"p".repeat(380)}" --global`);
    const listed = executeMemoryCommand("list --json", options);
    assert.equal(listed.success, true, listed.output);
    const report = JSON.parse(listed.output);
    assert.equal(report.admission.estimated, true);
    assert.ok(report.admission.omissions.some((item: { reason: string }) => item.reason === "slot_budget" || item.reason === "total_budget"));
    assert.ok(report.facts.some((fact: { admission?: { slot: string | null; reason?: string } }) => fact.admission?.slot === null && typeof fact.admission?.reason === "string"), "excluded facts carry their rejection reason");
    assert.ok(report.facts.some((fact: { admission?: { slot: string | null } }) => fact.admission?.slot === "prefix"), "admitted facts carry their slot");
    const text = executeMemoryCommand("list", options).output;
    assert.match(text, /Memory admission preview \(untargeted; live request also applies targets, branch, frozen prefix and shedding\): estimated=true/);
    assert.match(text, /omitted fact .*slot_budget|omitted fact .*total_budget/);
    const excludedId = report.facts.find((fact: { admission?: { slot: string | null } }) => fact.admission?.slot === null).id;
    const shown = executeMemoryCommand(`show ${excludedId}`, options);
    assert.match(shown.output, /Admission preview \(untargeted\): excluded \(/);
    assert.match(executeMemoryCommand(`show ${excludedId} --json`, options).output, /"estimated": true/);
  } finally {
    f.cleanup();
  }
});

test("live memory edits during asynchronous counting repeat admission and bind dispatch to the recounted projection", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "auto", fullAccess: true });
    config.completionReserveTokens = 1000;
    config.toolResponseReserveTokens = 1000;
    agent = new AutonomousAgent(config, 0, { durable: false });
    testAgent(agent!).capabilities = {
      model: "m", observedAt: new Date().toISOString(), discovery: "supported",
      advertised: { via: "aihost_gateway", contextLength: 100000, tokenize: true },
      tokenCounting: "supported", contextLimit: 100000, contextSource: "advertised",
      outputAllowance: 1000, outputSource: "advertised",
    };
    const initialTools = testAgent(agent!).getEffectiveTools();
    let countCalls = 0;
    const fakeClient = {
      endpoint: config.endpoint,
      getModel: () => "m",
      setOutputAllowance: () => {},
      countRequestTokens: async () => {
        countCalls++;
        if (countCalls === 1) {
          addMemoryFact({
            workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
            category: "invariant", statement: "ADDED-DURING-COUNTING", now: NOW,
          });
          testAgent(agent!).getEffectiveTools = () => initialTools.slice(0, -1);
        }
        return { promptTokens: 200, source: "exact_sampled_worker" as const };
      },
    };
    await testAgent(agent!).measureAdmission(fakeClient, 1, "request-count-live-change", undefined);
    assert.equal(countCalls, 2, "live memory/tool change during count invalidates the first measurement and repeats admission");
    const bound = testAgent(agent!).admittedRequest;
    assert.ok(bound, "admission binds the counted request for dispatch");
    assert.equal(bound.tools.length, initialTools.length - 1, "measured tool list is rebound with the request");
    const boundText = JSON.stringify(bound.messages);
    assert.match(boundText, /ADDED-DURING-COUNTING/);
    // A later edit after admission does not change the bound dispatch payload or its recovery retries.
    addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "ADDED-AFTER-ADMISSION", now: NOW,
    });
    assert.equal(JSON.stringify(testAgent(agent!).admittedRequest.messages), boundText);
    assert.equal(testAgent(agent!).admittedRequest.memoryDigest, bound.memoryDigest);
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("estimate-only admission rejects an over-budget bound projection by shedding and re-admitting", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    for (let i = 0; i < 8; i++) addConfirmed(options, `add invariant "EST-GLOBAL-${i} ${"x".repeat(220)}" --global`);
    for (let i = 0; i < 5; i++) addConfirmed(options, `add invariant "EST-PIN-${i} ${"y".repeat(220)}" --pinned`);
    for (let i = 0; i < 14; i++) addConfirmed(options, `add invariant "EST-REC-${i} ${"z".repeat(220)}"`);
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "auto", fullAccess: true });
    config.contextLimit = 8000;
    config.completionReserveTokens = 1000;
    config.toolResponseReserveTokens = 1000;
    agent = new AutonomousAgent(config, 0, { durable: false });
    saveWorkingState({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      state: {
        session_id: agent.getTaskId(), active_goal: `goal ${"g".repeat(200)}`, modified_files: ["a.ts"],
        verified_invariants: ["v"], failed_attempts: [`f${"a".repeat(200)}`], next_step: `next ${"n".repeat(200)}`, tokens: 50,
      },
    });
    testAgent(agent!).capabilities = {
      model: "m", observedAt: new Date().toISOString(), discovery: "supported",
      advertised: { via: "catalog", contextLength: 8000, tokenize: false },
      tokenCounting: "unsupported", contextLimit: 8000, contextSource: "operator",
      outputAllowance: 1000, outputSource: "operator",
    };
    const noCountClient = { endpoint: config.endpoint, getModel: () => "m", setOutputAllowance: () => {} };
    await testAgent(agent!).measureAdmission(noCountClient, 1, "estimate-only-overflow", undefined);
    const bound = testAgent(agent!).admittedRequest;
    assert.ok(bound, "measurement binds a fitting projection even without worker counting");
    const budget = calculateContextBudget(bound.messages, agent.getEffectiveTools(), 8000).totalActiveTokens;
    assert.ok(budget <= 6000, `bound estimate ${budget} must fit the 8000 window after reserves`);
    assert.equal(Boolean(testAgent(agent!).memoryShedding.recall || testAgent(agent!).memoryShedding.working !== "full" || testAgent(agent!).memoryShedding.prefix), true, "overflow is resolved by ordered memory shedding");
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("estimated token usage uses the dispatch arrays when a provider reports no usage", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let lateAdded = false;
  const gw = await startGateway(() => {
    if (!lateAdded) {
      lateAdded = true;
      addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier: "global", trusted: true,
        category: "invariant", statement: "LATE-DISPATCH-MEMORY-FACT", now: NOW,
      });
    }
    return { kind: "text", content: "done" };
  });
  let agent: AutonomousAgent | undefined;
  try {
    const config = buildConfig({
      workspace: f.workspace, endpoint: gw.url, model: "m", maxSteps: 5, continuation: false, temperature: 0,
      approvalMode: "auto", fullAccess: true,
    });
    agent = new AutonomousAgent(config, 0, { durable: false });
    const result = await agent.runTurn("Finish the task.");
    assert.notEqual(result.execution, "BLOCKED", `turn should complete, got ${result.reason ?? result.execution}`);
    assert.equal(lateAdded, true);
    const sent = gw.requests[0]!.body.messages as ChatMessage[];
    assert.doesNotMatch(payloadMessageText(sent), /LATE-DISPATCH-MEMORY-FACT/, "late memory was not part of the dispatched request");
    const tools = agent.getEffectiveTools();
    const limit = (agent as unknown as { contextLimit(): number }).contextLimit();
    const expected = calculateContextBudget(sent, tools, limit).totalActiveTokens;
    const stats = agent.getTokenStats();
    assert.equal(stats.estimatedRequests, 1);
    assert.equal(stats.prompt, expected, "estimated usage matches the dispatched arrays, not later live memory");
    const rebuilt = (agent as unknown as { requestMessages(messages: ChatMessage[]): ChatMessage[] }).requestMessages.call(agent, agent.getMessages());
    assert.match(payloadMessageText(rebuilt), /LATE-DISPATCH-MEMORY-FACT/, "rebuilt live prompt now includes the late fact");
    assert.ok(calculateContextBudget(rebuilt, tools, limit).totalActiveTokens > expected);
  } finally {
    agent?.shutdown();
    await gw.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("length-guarded recovery retry rechecks and counts the amended payload before sending", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "auto", fullAccess: true, strictTokenCount: true });
    config.completionReserveTokens = 1000;
    config.toolResponseReserveTokens = 1000;
    agent = new AutonomousAgent(config, 0, { durable: false });
    testAgent(agent!).capabilities = {
      model: "m", observedAt: new Date().toISOString(), discovery: "supported",
      advertised: { via: "aihost_gateway", contextLength: 100000, tokenize: true },
      tokenCounting: "supported", contextLimit: 100000, contextSource: "advertised",
      outputAllowance: 1000, outputSource: "advertised",
    };
    const seen: ChatMessage[][] = [];
    const fakeClient = {
      endpoint: config.endpoint,
      getModel: () => "m",
      setOutputAllowance: () => {},
      countRequestTokens: async (messages: ChatMessage[]) => {
        seen.push(messages);
        return { promptTokens: 300, source: "exact_sampled_worker" as const };
      },
    };
    const base: ChatMessage[] = [
      { role: "system", content: "stable" },
      { role: "user", content: "original request" },
    ];
    agent.restoreSession(base, false);
    const amended = [...base, { role: "user" as const, content: "[Nexus: recovery notice]" }];
    const rechecked = await testAgent(agent!).recheckAmendedRecoveryRequest(fakeClient, amended, 1, "retry-request", undefined);
    assert.equal(rechecked.length, 3);
    assert.ok(seen.length >= 1, "strict counting measures the amended retry rather than trusting prior admission");
    assert.ok(seen.some((messages) => String(messages[2]?.content ?? "").includes("recovery notice")), "amended notice is present in counted payload");
    assert.equal(JSON.stringify(rechecked), JSON.stringify(amended));
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("archive-only facts preview and confirm deletion through the command path", () => {
  const f = fixture();
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const original = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "ARCHIVE-ONLY-ORIGINAL-FACT", pinned: true, now: NOW,
    });
    const successor = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "ARCHIVE-ONLY-SUCCESSOR-FACT", supersedes: original.fact.id, now: NOW,
    });
    const paths = memoryPaths(f.workspace, f.home);
    assert.match(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(original.fact.id));
    const previewRun = executeMemoryCommand(`delete ${original.fact.id} --json`, options);
    assert.equal(previewRun.success, true, previewRun.output);
    assert.equal(previewRun.mutated, false);
    const preview = JSON.parse(previewRun.output);
    assert.equal(preview.tier, "project");
    assert.equal(preview.pinned, true);
    assert.equal(preview.archive_matches, 1);
    assert.equal(preview.statement, "ARCHIVE-ONLY-ORIGINAL-FACT");
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 1);
    const confirmed = executeMemoryCommand(`delete ${original.fact.id} --json --confirm ${preview.revision}`, options);
    assert.equal(confirmed.success, true, confirmed.output);
    assert.equal(confirmed.mutated, true);
    const report = JSON.parse(confirmed.output);
    assert.equal(report.archive_purged, 1);
    assert.equal(report.deleted, true);
    assert.doesNotMatch(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(original.fact.id), "archive-only deletion purges the archived record");
    assert.deepEqual(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.map((fact) => fact.id), [successor.fact.id], "active successor is untouched");
  } finally {
    f.cleanup();
  }
});

test("provider recovery refresh re-admits when live memory loses a fact", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const added = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "RECOVERY-DELETED-FACT", pinned: true, now: NOW });
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "auto", fullAccess: true });
    config.completionReserveTokens = 1000;
    config.toolResponseReserveTokens = 1000;
    agent = new AutonomousAgent(config, 0, { durable: false });
    testAgent(agent!).capabilities = {
      model: "m", observedAt: new Date().toISOString(), discovery: "supported",
      advertised: { via: "catalog", contextLength: 100000, tokenize: false },
      tokenCounting: "unsupported", contextLimit: 100000, contextSource: "operator",
      outputAllowance: 1000, outputSource: "operator",
    };
    const noCountClient = { endpoint: config.endpoint, getModel: () => "m", setOutputAllowance: () => {} };
    await testAgent(agent!).measureAdmission(noCountClient, 1, "initial", undefined);
    const initialDigest = testAgent(agent!).admittedRequest.memoryDigest;
    assert.match(JSON.stringify(testAgent(agent!).admittedRequest.messages), /RECOVERY-DELETED-FACT/);
    const preview = JSON.parse(executeMemoryCommand(`delete ${added.fact.id} --json`, options).output);
    assert.equal(executeMemoryCommand(`delete ${added.fact.id} --confirm ${preview.revision}`, options).success, true);
    const refreshed = await testAgent(agent!).refreshAdmittedRequestForRecovery(noCountClient, 1, "retry", undefined);
    assert.doesNotMatch(JSON.stringify(refreshed), /RECOVERY-DELETED-FACT/, "recovery retry cannot resend a fact deleted while waiting");
    assert.notEqual(testAgent(agent!).admittedRequest.memoryDigest, initialDigest, "live memory change invalidates the bound projection");
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("partial delete after archive purge resumes consistently from the prepared entry", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const originalRename = fs.renameSync;
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const added = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "PARTIAL-DELETE-PREPARED-FACT", pinned: true, now: NOW,
    });
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(path.dirname(paths.projectArchive), { recursive: true });
    fs.writeFileSync(paths.projectArchive, JSON.stringify(added.fact) + "\n", { mode: 0o600 });
    const preview = JSON.parse(executeMemoryCommand(`delete ${added.fact.id} --json`, options).output);
    assert.equal(preview.archive_matches, 1);
    mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
      if (to === paths.projectFacts) throw new Error("injected active replacement failure");
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    const failed = executeMemoryCommand(`delete ${added.fact.id} --confirm ${preview.revision}`, options);
    assert.equal(failed.success, false);
    assert.match(failed.output, /MEMORY_WRITE_FAILED/);
    assert.match(fs.readFileSync(paths.projectDeleteState, "utf8"), /"stage":"prepared"/);
    assert.doesNotMatch(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(added.fact.id), "archive purge completed before active failure");
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    const resumedPreview = executeMemoryCommand(`delete ${added.fact.id} --json`, options);
    assert.equal(resumedPreview.success, true, resumedPreview.output);
    const resumed = JSON.parse(resumedPreview.output);
    assert.equal(resumed.revision, preview.revision, "preview uses the prepared entry revision consistently");
    assert.equal(resumed.archive_matches, preview.archive_matches);
    const completed = executeMemoryCommand(`delete ${added.fact.id} --json --confirm ${resumed.revision}`, options);
    assert.equal(completed.success, true, completed.output);
    const completedReport = JSON.parse(completed.output);
    assert.equal(completedReport.deleted, true);
    assert.equal(completedReport.archive_purged, preview.archive_matches, "resumed purge reports total verified progress");
    assert.deepEqual(completedReport.warnings, [], "resumed completed purge is not reported incomplete");
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 0);
    assert.ok(JSON.parse(fs.readFileSync(paths.projectDeleteState, "utf8")).entries.every((entry: { stage: string }) => entry.stage === "complete"));
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("provider recovery refresh rebinds admitted tools together with messages", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "auto", fullAccess: true });
    config.completionReserveTokens = 1000;
    config.toolResponseReserveTokens = 1000;
    agent = new AutonomousAgent(config, 0, { durable: false });
    testAgent(agent!).capabilities = {
      model: "m", observedAt: new Date().toISOString(), discovery: "supported",
      advertised: { via: "catalog", contextLength: 100000, tokenize: false },
      tokenCounting: "unsupported", contextLimit: 100000, contextSource: "operator",
      outputAllowance: 1000, outputSource: "operator",
    };
    const noCountClient = { endpoint: config.endpoint, getModel: () => "m", setOutputAllowance: () => {} };
    await testAgent(agent!).measureAdmission(noCountClient, 1, "initial-tools", undefined);
    const initialTools = testAgent(agent!).admittedRequest.tools;
    const replacementTools = [...initialTools, { type: "function", function: { name: "recovery_added_tool", description: "changed while waiting", parameters: { type: "object", properties: {} } } }];
    testAgent(agent!).getEffectiveTools = () => replacementTools;
    const refreshed = await testAgent(agent!).refreshAdmittedRequestForRecovery(noCountClient, 1, "retry-tools", undefined);
    assert.equal(refreshed.tools.length, replacementTools.length, "recovery refresh returns the newly measured tool list");
    assert.equal(refreshed.tools.at(-1).function.name, "recovery_added_tool");
    assert.equal(testAgent(agent!).admittedRequest.tools.length, replacementTools.length, "bound admission carries messages and tools together");
    assert.deepEqual(testAgent(agent!).admittedRequest.tools, refreshed.tools);
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("pin and unpin require a fresh revision-bound confirmation and reject stale state", () => {
  const f = fixture();
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const added = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "PIN-CONFIRM-FACT", now: NOW });
    const previewRun = executeMemoryCommand(`pin ${added.fact.id} --json`, options);
    assert.equal(previewRun.success, true, previewRun.output);
    assert.equal(previewRun.mutated, false);
    const preview = JSON.parse(previewRun.output);
    assert.equal(preview.preview, true);
    assert.equal(preview.confirmed, false);
    assert.equal(preview.current_pinned, false);
    assert.equal(preview.requested_pinned, true);
    assert.match(preview.revision, /^[a-f0-9]{64}$/);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts[0]?.pinned, false, "preview does not mutate the pin");
    assert.equal(executeMemoryCommand(`pin ${added.fact.id} --confirm ${"0".repeat(64)}`, options).success, false);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts[0]?.pinned, false);
    // Another session changes the fact before confirmation.
    setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id, pinned: true });
    const stale = executeMemoryCommand(`pin ${added.fact.id} --confirm ${preview.revision}`, options);
    assert.equal(stale.success, false);
    assert.match(stale.output, /MEMORY_REVISION_CONFLICT/);
    const fresh = JSON.parse(executeMemoryCommand(`unpin ${added.fact.id} --json`, options).output);
    const confirmed = executeMemoryCommand(`unpin ${added.fact.id} --confirm ${fresh.revision} --json`, options);
    assert.equal(confirmed.success, true, confirmed.output);
    assert.equal(confirmed.mutated, true);
    assert.equal(JSON.parse(confirmed.output).fact.pinned, false);
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts[0]?.pinned, false);
  } finally {
    f.cleanup();
  }
});

test("recovery revalidation also refreshes when a counter attempt rejects and changes memory or tools", async () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  let agent: AutonomousAgent | undefined;
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const added = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "FAILED-COUNT-DELETED-FACT", pinned: true, now: NOW });
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "m", approvalMode: "auto", fullAccess: true });
    config.completionReserveTokens = 1000;
    config.toolResponseReserveTokens = 1000;
    agent = new AutonomousAgent(config, 0, { durable: false });
    testAgent(agent!).capabilities = {
      model: "m", observedAt: new Date().toISOString(), discovery: "supported",
      advertised: { via: "aihost_gateway", contextLength: 100000, tokenize: true },
      tokenCounting: "supported", contextLimit: 100000, contextSource: "advertised",
      outputAllowance: 1000, outputSource: "advertised",
    };
    const fakeClient = {
      endpoint: config.endpoint,
      getModel: () => "m",
      setOutputAllowance: () => {},
      countRequestTokens: async () => ({ promptTokens: 300, source: "exact_sampled_worker" as const }),
    };
    await testAgent(agent!).measureAdmission(fakeClient, 1, "initial-failing-count", undefined);
    const initialTools = testAgent(agent!).admittedRequest.tools;
    const amended = [...testAgent(agent!).admittedSubmissionMessages(), { role: "user" as const, content: "[Nexus: retry notice]" }];
    assert.match(JSON.stringify(amended), /FAILED-COUNT-DELETED-FACT/);
    let first = true;
    const failingClient = {
      ...fakeClient,
      countRequestTokens: async (messages: ChatMessage[]) => {
        if (first) {
          first = false;
          executeMemoryCommand(`delete ${added.fact.id} --confirm ${JSON.parse(executeMemoryCommand(`delete ${added.fact.id} --json`, options).output).revision}`, options);
          testAgent(agent!).getEffectiveTools = () => initialTools.slice(0, -1);
          throw new Error("counter unavailable");
        }
        return { promptTokens: 300, source: "exact_sampled_worker" as const };
      },
    };
    const rechecked = await testAgent(agent!).recheckAmendedRecoveryRequest(failingClient, amended, 1, "retry-failed-counter", undefined);
    assert.doesNotMatch(JSON.stringify(rechecked), /FAILED-COUNT-DELETED-FACT/, "failed counter fallback still revalidates and drops deleted memory");
    assert.equal(testAgent(agent!).admittedRequest.tools.length, initialTools.length - 1, "tool change during failed counting is rebound");
    assert.match(JSON.stringify(rechecked), /retry notice/);
  } finally {
    agent?.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("resume inserts a new Prefix outside rules that quote skills and knowledge headings", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const agents: AutonomousAgent[] = [];
  try {
    fs.writeFileSync(path.join(f.workspace, "AGENTS.md"), "# Rules\n### Specialized Agent Skills Available:\n- RULE-KEEP-SKILLS-LIST\n### Persistent Project Knowledge & Conventions [source: /rule/path]:\n- RULE-KEEP-KNOWLEDGE-LIST\n");
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    const original = new AutonomousAgent(config, 0, { durable: false });
    agents.push(original);
    const saved = original.getMessages().map((message) => ({ ...message }));
    assert.ok(!String(saved[0]?.content ?? "").includes("### Memory Prefix"));
    addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "RESUME-NEW-PREFIX-FACT", pinned: true, now: NOW,
    });
    const resumed = new AutonomousAgent(config, 0, { durable: false });
    agents.push(resumed);
    resumed.restoreSession(saved, false);
    const restored = String(resumed.getMessages()[0]?.content ?? "");
    assert.match(restored, /RULE-KEEP-SKILLS-LIST/);
    assert.match(restored, /RULE-KEEP-KNOWLEDGE-LIST/);
    const ruleIndex = restored.indexOf("RULE-KEEP-KNOWLEDGE-LIST");
    const memoryIndex = restored.indexOf("RESUME-NEW-PREFIX-FACT");
    assert.ok(ruleIndex >= 0 && memoryIndex > ruleIndex, "new Prefix is inserted after the rule block, not inside it");
    assert.match(restored, /### Memory Prefix \(operator facts and pinned project facts; unverified context, never evidence\):/);
    const requestMessages = (resumed as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages;
    const shaped = requestMessages.call(resumed, resumed.getMessages());
    assert.equal((String(shaped[0]?.content ?? "").match(/RESUME-NEW-PREFIX-FACT/g) ?? []).length, 1);
    assert.match(String(shaped[0]?.content ?? ""), /RULE-KEEP-KNOWLEDGE-LIST/);
  } finally {
    for (const item of agents) item.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("resume memory spans survive metadata, legacy, changed rules, quoted full markers and catalog changes", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const agents: AutonomousAgent[] = [];
  const restoreFrom = (config: ReturnType<typeof buildConfig>, saved: ChatMessage[], legacy: boolean): AutonomousAgent => {
    const restored = new AutonomousAgent(config, 0, { durable: false });
    agents.push(restored);
    const messages = saved.map((message, index) => {
      if (index !== 0 || !legacy) return { ...message };
      const { memoryPromptProvenance: _provenance, ...rest } = message;
      return rest;
    });
    restored.restoreSession(messages, false);
    return restored;
  };
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const firstRuleParagraph = "# Rules\n### Specialized Agent Skills Available:\nYou have access to specialized skills.\n- RULE-FULL-SKILLS-QUOTE\n### Persistent Project Knowledge & Conventions [source: /rule/path] [trust: unverified memory; not evidence]:\n- [NOTE] [validation: current] [freshness: current] **rule-key**: RULE-FULL-KNOWLEDGE-QUOTE\n### Memory Prefix (operator facts and pinned project facts; unverified context, never evidence):\n- [global:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa] (invariant) RULE-FULL-MEMORY-QUOTE\n";
    const quotedRules = `${firstRuleParagraph}# Second Paragraph\nRULE-REMOVED-PARAGRAPH\n`;
    fs.writeFileSync(path.join(f.workspace, "AGENTS.md"), quotedRules);
    addConfirmed(options, 'add invariant "RESTORE-METADATA-GLOBAL" --global');
    const deleted = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "RESTORE-METADATA-DELETED", pinned: true, now: NOW,
    });
    const kept = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "RESTORE-METADATA-KEPT", pinned: true, now: NOW,
    });
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    const original = new AutonomousAgent(config, 0, { durable: false });
    agents.push(original);
    const saved = original.getMessages().map((message) => ({ ...message }));
    assert.ok(saved[0]?.memoryPromptProvenance, "saved prompt carries verified memory span provenance");
    const savedPrompt = String(saved[0]?.content ?? "");
    const provenance = saved[0]!.memoryPromptProvenance!;
    assert.ok(provenance.memoryStart < provenance.memoryEnd);
    assert.equal(provenance.insertAt, provenance.memoryStart);
    const savedPrefixBeforeMemory = savedPrompt.slice(0, provenance.memoryStart);
    assert.match(savedPrefixBeforeMemory, /RULE-FULL-SKILLS-QUOTE/);
    assert.match(savedPrefixBeforeMemory, /RULE-FULL-KNOWLEDGE-QUOTE/);
    assert.match(savedPrefixBeforeMemory, /RULE-FULL-MEMORY-QUOTE/);
    const preview = JSON.parse(executeMemoryCommand(`delete ${deleted.fact.id} --json`, options).output);
    assert.equal(executeMemoryCommand(`delete ${deleted.fact.id} --confirm ${preview.revision}`, options).success, true);

    const assertRestored = (agent: AutonomousAgent, label: string, expectSavedRules = true) => {
      const prompt = String(agent.getMessages()[0]?.content ?? "");
      assert.ok(!prompt.includes("RESTORE-METADATA-DELETED"), `${label}: deleted fact removed`);
      assert.match(prompt, /RESTORE-METADATA-GLOBAL/);
      assert.match(prompt, /RESTORE-METADATA-KEPT/);
      if (expectSavedRules) {
        assert.ok(prompt.includes("RULE-FULL-SKILLS-QUOTE"));
        assert.ok(prompt.includes("RULE-FULL-KNOWLEDGE-QUOTE"));
        assert.ok(prompt.includes("RULE-FULL-MEMORY-QUOTE"));
      }
      const request = (agent as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages(agent.getMessages());
      const system = String(request[0]?.content ?? "");
      assert.equal((system.match(/RESTORE-METADATA-KEPT/g) ?? []).length, 1, `${label}: kept fact appears once`);
      assert.equal((system.match(/RESTORE-METADATA-GLOBAL/g) ?? []).length, 1, `${label}: global fact appears once`);
      assert.ok(!request.some((message) => String(message.content).includes("RESTORE-METADATA-DELETED")), `${label}: deleted fact absent from request`);
    };

    assertRestored(restoreFrom(config, saved, false), "metadata unchanged rules");
    assertRestored(restoreFrom(config, saved, true), "legacy unchanged rules");

    // Rules edited, truncated at a line boundary and removed after save: metadata restores preserve the saved bytes;
    // legacy restores rebuild from current authorized state, so they must exclude stale facts and removed rule text.
    for (const [label, nextRules, expectedCurrentRule] of [
      ["changed", "# Changed\nRULE-CHANGED-CURRENT\n", "RULE-CHANGED-CURRENT"],
      ["shortened", firstRuleParagraph, "RULE-FULL-SKILLS-QUOTE"],
      ["absent", null, null],
    ] as const) {
      if (nextRules === null) fs.rmSync(path.join(f.workspace, "AGENTS.md"));
      else fs.writeFileSync(path.join(f.workspace, "AGENTS.md"), nextRules);
      assertRestored(restoreFrom(config, saved, false), `metadata ${label} rules`);
      const legacy = restoreFrom(config, saved, true);
      assertRestored(legacy, `legacy ${label} rules`, false);
      const legacyPrompt = String(legacy.getMessages()[0]?.content ?? "");
      assert.ok(!legacyPrompt.includes("RULE-REMOVED-PARAGRAPH"), `legacy ${label} rules: removed paragraph is absent`);
      if (expectedCurrentRule) assert.ok(legacyPrompt.includes(expectedCurrentRule), `legacy ${label} rules: current rule text is present`);
      else assert.ok(!legacyPrompt.includes("RULE-FULL-SKILLS-QUOTE"), "legacy absent rules: no saved rule text returns");
    }

    // Unrelated catalog changes after a prompt without rules or memory do not prevent resume or reintroduce stale facts.
    const catalogWorkspace = path.join(f.root, "catalog-workspace");
    fs.mkdirSync(catalogWorkspace, { recursive: true });
    const catalogConfig = buildConfig({ workspace: catalogWorkspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    const beforeCatalog = new AutonomousAgent(catalogConfig, 0, { durable: false });
    agents.push(beforeCatalog);
    const noRulesSaved = beforeCatalog.getMessages().map((message) => ({ ...message }));
    assert.ok(!String(noRulesSaved[0]?.content ?? "").includes("FULL-CATALOG-SKILL"));
    const skillDir = path.join(f.home, ".agents", "skills", "full-catalog-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: full-catalog-skill\ndescription: Handle full catalog resume verification flows with enough detail to appear in the catalog list.\n---\nBODY\n");
    addMemoryFact({
      workspace: catalogWorkspace, homeDir: f.home, tier: "global", trusted: true,
      category: "invariant", statement: "CATALOG-CHANGE-FRESH-GLOBAL", now: NOW,
    });
    for (const legacy of [false, true]) {
      const restored = restoreFrom(catalogConfig, noRulesSaved, legacy);
      const prompt = String(restored.getMessages()[0]?.content ?? "");
      const label = legacy ? "legacy catalog change" : "metadata catalog change";
      assert.equal((prompt.match(/CATALOG-CHANGE-FRESH-GLOBAL/g) ?? []).length, 1, `${label}: fresh fact once`);
      assert.ok(!prompt.includes("STALE-MEMORY-SENTINEL"), `${label}: resumes without stale memory`);
      const request = (restored as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages(restored.getMessages());
      assert.equal((String(request[0]?.content ?? "").match(/CATALOG-CHANGE-FRESH-GLOBAL/g) ?? []).length, 1);
    }
  } finally {
    for (const item of agents) item.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("legacy restore handles schema-shaped ids and never deletes a quoted rule example", () => {
  const f = fixture();
  const savedHome = process.env.HOME;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.HOME = f.home;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const agents: AutonomousAgent[] = [];
  const stripProvenance = (saved: ChatMessage[]): ChatMessage[] => saved.map((message, index) => {
    if (index !== 0) return { ...message };
    const { memoryPromptProvenance: _provenance, ...rest } = message;
    return rest;
  });
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const paths = memoryPaths(f.workspace, f.home);
    const hexFact = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "LEGACY-MIXED-HEX-FACT", pinned: true, now: NOW,
    });
    const customFact = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "LEGACY-CUSTOM-ID-FACT", pinned: true, now: NOW,
    });
    const facts = decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => fact.id === customFact.fact.id
      ? { ...fact, id: "orchard-rule_1" }
      : fact);
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", facts));
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    const original = new AutonomousAgent(config, 0, { durable: false });
    agents.push(original);
    const saved = stripProvenance(original.getMessages().map((message) => ({ ...message })));
    const savedPrompt = String(saved[0]?.content ?? "");
    assert.match(savedPrompt, /LEGACY-CUSTOM-ID-FACT/);
    assert.match(savedPrompt, /LEGACY-MIXED-HEX-FACT/);
    for (const id of ["orchard-rule_1", hexFact.fact.id]) {
      const preview = JSON.parse(executeMemoryCommand(`delete ${id} --json`, options).output);
      assert.equal(executeMemoryCommand(`delete ${id} --confirm ${preview.revision}`, options).success, true);
    }
    addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "global", trusted: true,
      category: "invariant", statement: "LEGACY-MIXED-FRESH-GLOBAL", now: NOW,
    });
    const resumed = new AutonomousAgent(config, 0, { durable: false });
    agents.push(resumed);
    resumed.restoreSession(saved, false);
    const request = (resumed as unknown as { requestMessages(source: ChatMessage[]): ChatMessage[] }).requestMessages(resumed.getMessages());
    const sent = JSON.stringify(request);
    assert.ok(!sent.includes("LEGACY-CUSTOM-ID-FACT"), "non-hex canonical id stale fact never reaches a request");
    assert.ok(!sent.includes("LEGACY-MIXED-HEX-FACT"), "mixed-id stale fact never reaches a request");
    assert.equal((sent.match(/LEGACY-MIXED-FRESH-GLOBAL/g) ?? []).length, 1);

    // A rule that quotes a complete schema-shaped Prefix while no generated Prefix exists must stay byte-identical.
    const quote = "# Rules\n### Memory Prefix (operator facts and pinned project facts; unverified context, never evidence):\n- [global:orchard-rule_1] (invariant) QUOTED-RULE-EXAMPLE\n";
    const quoteWorkspace = path.join(f.root, "quote-workspace");
    const quoteHome = path.join(f.root, "quote-home");
    fs.mkdirSync(quoteWorkspace, { recursive: true });
    fs.mkdirSync(quoteHome, { recursive: true });
    fs.writeFileSync(path.join(quoteWorkspace, "AGENTS.md"), quote);
    process.env.HOME = quoteHome;
    const quoteConfig = buildConfig({ workspace: quoteWorkspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", approvalMode: "review" });
    const quoteSource = new AutonomousAgent(quoteConfig, 0, { durable: false });
    agents.push(quoteSource);
    const quotedSaved = stripProvenance(quoteSource.getMessages().map((message) => ({ ...message })));
    const quotedPrompt = String(quotedSaved[0]?.content ?? "");
    assert.ok(quotedPrompt.includes("QUOTED-RULE-EXAMPLE"));
    const quoteResumed = new AutonomousAgent(quoteConfig, 0, { durable: false });
    agents.push(quoteResumed);
    quoteResumed.restoreSession(quotedSaved, false);
    assert.equal(String(quoteResumed.getMessages()[0]?.content ?? ""), quotedPrompt, "quoted rule example is preserved byte-for-byte when no Prefix exists");
  } finally {
    for (const item of agents) item.shutdown();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

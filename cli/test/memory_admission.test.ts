import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { MemoryFact, SessionDigest, WorkingState } from "../src/core/memory_schema.js";
import type { ChatMessage } from "../src/types.js";
import { MEMORY_ADMISSION_LIMITS, projectMemory } from "../src/core/memory_admission.js";
import { addMemoryFact, saveSessionDigest, saveWorkingState } from "../src/core/memory_store.js";
import { SYSTEM_NOTICE_PREFIX } from "../src/protocols/common.js";
import { buildChatRequest } from "../src/protocols/openai_chat.js";
import { buildResponsesRequest } from "../src/protocols/openai_responses.js";
import { buildAnthropicRequest } from "../src/protocols/anthropic.js";
import { buildGeminiRequest } from "../src/protocols/gemini.js";
import { buildBedrockRequest } from "../src/protocols/bedrock_converse.js";

function fact(id: string, overrides: Partial<MemoryFact> = {}): MemoryFact {
  return {
    id, category: "invariant", scope_paths: [], statement: `Fact ${id}`, source: "user_explicit",
    confidence: 1, pinned: false, tokens: 10, created_at: "2026-12-01T00:00:00.000Z",
    last_used_at: "2026-12-20T00:00:00.000Z", use_count: 0, supersedes: null, ...overrides,
  };
}

const NOW = new Date("2026-12-20T12:00:00.000Z");

test("prefix selects global then pinned project facts in stable ID order and excludes unpinned project facts", () => {
  const globalZ = fact("global-z");
  const globalA = fact("global-a");
  const pinnedB = fact("pinned-b", { pinned: true });
  const pinnedA = fact("pinned-a", { pinned: true });
  const unpinned = fact("project-unpinned");
  const projection = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [globalZ, globalA], project: [pinnedB, unpinned, pinnedA], working: null, digests: [] },
  });
  const text = projection.prefix?.text ?? "";
  assert.ok(text.length > 0);
  const order = [globalA.id, globalZ.id, pinnedA.id, pinnedB.id].map((id) => text.indexOf(`[global:${id}]`) >= 0 ? text.indexOf(`[global:${id}]`) : text.indexOf(`[project:${id}]`));
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(!text.includes(unpinned.id));
  assert.ok((projection.recall?.text ?? "").includes(unpinned.id), "unscoped unpinned project facts are recall-eligible");
  assert.equal(projection.estimated, true);
  assert.ok(projection.tokens <= MEMORY_ADMISSION_LIMITS.prefixTokens);
  assert.equal(projection.prefix?.bytes, Buffer.byteLength(text, "utf8") + 2, "stored Prefix span includes leading/trailing LF delimiters");
});

test("prefix byte budget includes the stored leading and trailing newline delimiters", () => {
  const header = "### Memory Prefix (operator facts and pinned project facts; unverified context, never evidence):";
  const linePrefix = "- [global:fit] (invariant) ";
  const targetUnwrappedBytes = MEMORY_ADMISSION_LIMITS.prefixTokens;
  const fitStatementLength = targetUnwrappedBytes - Buffer.byteLength(`${header}\n${linePrefix}`, "utf8");
  const rejected = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [fact("fit", { statement: "x".repeat(fitStatementLength) })], project: [], working: null, digests: [] },
  });
  assert.equal(rejected.prefix, null, "a Prefix whose stored span adds 2 bytes over the ceiling is rejected");
  assert.ok(rejected.omissions.some((item) => item.id === "fit" && item.reason === "slot_budget"));
  const accepted = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [fact("fit", { statement: "x".repeat(fitStatementLength - 2) })], project: [], working: null, digests: [] },
  });
  assert.ok(accepted.prefix);
  assert.equal(accepted.prefix!.bytes, Buffer.byteLength(accepted.prefix!.text, "utf8") + 2);
  assert.ok(accepted.prefix!.bytes <= MEMORY_ADMISSION_LIMITS.prefixTokens);
});

test("combined totals include the stored Prefix delimiters and slot separators", () => {
  const prefixOnly = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [fact("global-one")], project: [], working: null, digests: [] },
  });
  assert.ok(prefixOnly.prefix);
  assert.equal(prefixOnly.bytes, prefixOnly.prefix!.bytes, "single Prefix total equals its stored span bytes");
  assert.equal(prefixOnly.bytes, Buffer.byteLength(prefixOnly.prefix!.text, "utf8") + 2);
  const prefixAndRecall = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [fact("global-one")], project: [fact("project-recall", { statement: "Project recall fact" })], working: null, digests: [] },
  });
  assert.ok(prefixAndRecall.prefix && prefixAndRecall.recall);
  assert.equal(prefixAndRecall.bytes, prefixAndRecall.prefix!.bytes + 2 + prefixAndRecall.recall!.bytes, "two slots add their rendered spans plus a two-byte separator");
});

test("recall selects scoped unpinned project facts by match count/score/id and includes up to two relevant digests", () => {
  const broad = fact("broad", { scope_paths: ["src/**"] });
  const specific = fact("specific", { scope_paths: ["Cargo.toml", "src/api/**"] });
  const unscoped = fact("unscoped");
  const lowConfidence = fact("low", { scope_paths: ["src/api/**"], confidence: 0.2 });
  const otherScope = fact("other", { scope_paths: ["docs/**"] });
  const stale = fact("stale", { category: "build_env", scope_paths: ["src/api/**"], last_used_at: "2026-01-01T00:00:00.000Z" });
  const digests: SessionDigest[] = [
    { session_id: "current", timestamp: "2026-12-20T11:00:00.000Z", branch: "main", summary: "Current session", touched_paths: ["src/api/a.ts"], promoted_fact_ids: [], tokens: 10 },
    { session_id: "s-related", timestamp: "2026-12-19T11:00:00.000Z", branch: "feature", summary: "Related session", touched_paths: ["src/api/a.ts", "src/api/b.ts"], promoted_fact_ids: [], tokens: 10 },
    { session_id: "s-branch", timestamp: "2026-12-18T11:00:00.000Z", branch: "main", summary: "Same branch session", touched_paths: ["docs/x.md"], promoted_fact_ids: [], tokens: 10 },
    { session_id: "s-zero", timestamp: "2026-12-17T11:00:00.000Z", branch: "other", summary: "Unrelated", touched_paths: ["other/x.ts"], promoted_fact_ids: [], tokens: 10 },
  ];
  const projection = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "current", branch: "main",
    targets: ["Cargo.toml", "docs/x.md", "src/api/a.ts"], now: NOW,
    facts: { user: [fact("global-fact")], project: [broad, specific, unscoped, lowConfidence, otherScope, stale], working: null, digests },
  });
  const recall = projection.recall?.text ?? "";
  const indexOf = (id: string) => recall.indexOf(id);
  assert.ok(indexOf(specific.id) >= 0);
  assert.ok(indexOf(broad.id) >= 0);
  assert.ok(indexOf(unscoped.id) >= 0);
  assert.ok(indexOf(lowConfidence.id) >= 0);
  assert.ok(indexOf(otherScope.id) >= 0);
  assert.ok(!recall.includes(stale.id), "stale build_env excluded");
  assert.ok(!recall.includes("current"), "current session digest excluded");
  assert.ok(recall.includes("s-related") && recall.includes("s-branch"));
  assert.ok(!recall.includes("s-zero"));
  assert.ok(indexOf(specific.id) < indexOf(broad.id), "more matched targets rank first");
  assert.ok(indexOf(broad.id) < indexOf(lowConfidence.id), "higher score ranks first");
  assert.ok(projection.omissions.some((item) => item.id === stale.id && item.reason === "stale"));
});

test("working slot is session-matched, compacted within its ceiling and ordered in/between slots consistently", () => {
  const working: WorkingState = {
    session_id: "s1", active_goal: "Implement memory admission", modified_files: ["a.ts", "b.ts"],
    verified_invariants: ["check-1"], failed_attempts: ["attempt one failed"], next_step: "Run focused tests", tokens: 99,
  };
  const matched = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [fact("global")], project: [fact("project")], working, digests: [] },
  });
  assert.match(matched.working?.text ?? "", /Active goal: Implement memory admission/);
  assert.ok(matched.tokens <= MEMORY_ADMISSION_LIMITS.totalTokens);
  assert.ok(matched.bytes <= MEMORY_ADMISSION_LIMITS.totalBytes);
  const mismatch = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s2", now: NOW,
    facts: { user: [], project: [], working, digests: [] },
  });
  assert.equal(mismatch.working, null);
  assert.ok(mismatch.omissions.some((item) => item.kind === "working" && item.reason === "session_mismatch"));

  const longWorking: WorkingState = {
    ...working, active_goal: "g".repeat(2000), modified_files: Array.from({ length: 15 }, (_, i) => `very/long/path/file-${i}.ts`),
    failed_attempts: ["f".repeat(1000)], next_step: "n".repeat(1000),
  };
  const compact = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [], project: [], working: longWorking, digests: [] },
  });
  assert.ok(compact.working, "working slot stays available in compact form");
  assert.ok(compact.working!.tokens <= MEMORY_ADMISSION_LIMITS.workingTokens);
  assert.ok(compact.working!.text.includes("[truncated]") || compact.working!.text.length < Buffer.byteLength(JSON.stringify(longWorking)));
});

test("combined budgets cap every slot and report omissions without splitting items", () => {
  const user = Array.from({ length: 20 }, (_, i) => fact(`user-${String(i).padStart(2, "0")}`, { statement: `Operator fact ${i} ${"a".repeat(180)}` }));
  const pinned = Array.from({ length: 5 }, (_, i) => fact(`pin-${i}`, { pinned: true, statement: `Pinned fact ${i} ${"b".repeat(180)}` }));
  const project = Array.from({ length: 60 }, (_, i) => fact(`proj-${String(i).padStart(2, "0")}`, { scope_paths: ["src/**"], statement: `Project fact ${i} ${"c".repeat(180)}` }));
  const working: WorkingState = { session_id: "s1", active_goal: "Goal", modified_files: [], verified_invariants: [], failed_attempts: [], next_step: "Next", tokens: 1 };
  const projection = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", targets: ["src/a.ts"], now: NOW,
    facts: { user, project: [...pinned, ...project], working, digests: [] },
  });
  assert.ok(projection.tokens <= MEMORY_ADMISSION_LIMITS.totalTokens);
  assert.ok(projection.bytes <= MEMORY_ADMISSION_LIMITS.totalBytes);
  if (projection.prefix) assert.ok(projection.prefix.tokens <= MEMORY_ADMISSION_LIMITS.prefixTokens);
  if (projection.recall) assert.ok(projection.recall.tokens <= MEMORY_ADMISSION_LIMITS.recallTokens);
  if (projection.working) assert.ok(projection.working.tokens <= MEMORY_ADMISSION_LIMITS.workingTokens);
  assert.ok(projection.omissions.some((item) => item.reason === "slot_budget" || item.reason === "total_budget"));
  const first = projectMemory({ workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", targets: ["src/a.ts"], now: NOW, facts: { user, project: [...pinned, ...project], working, digests: [] } });
  assert.equal(projection.digest, first.digest);
  assert.deepEqual(projection.prefix?.text, first.prefix?.text);
  const tokenized = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [fact("g")], project: [], working: null, digests: [] }, routeTokenizer: (text) => text.length / 4,
  });
  assert.equal(tokenized.estimated, false);
  assert.ok(tokenized.tokens < tokenized.bytes);
});

test("hidden format characters are omitted from admission while legitimate Unicode is preserved", () => {
  const good = fact("unicode-good", { statement: "Café 中文 🚀 guidance" });
  const bidi = fact("hidden-bidi", { statement: "Hidden \u202e bidi guidance" });
  const tag = fact("hidden-tag", { statement: "Hidden \u{E0041} tag guidance" });
  const projection = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [good, bidi, tag], project: [], working: null, digests: [] },
  });
  const prefix = projection.prefix?.text ?? "";
  assert.ok(prefix.includes("Café 中文 🚀 guidance"));
  assert.equal(prefix.includes("\u202e"), false);
  assert.equal(prefix.includes("\u{E0041}"), false);
  assert.ok(projection.omissions.some((item) => item.id === bidi.id));
  assert.ok(projection.omissions.some((item) => item.id === tag.id));
});

test("secret facts are omitted from every slot and untrusted workspaces load no project memory", () => {
  const secret = fact("secret-fact", { statement: "Bearer abcdefghijklmnopqrstuvwxyz012345" });
  const project = fact("project-fact", { pinned: true });
  const projection = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [secret, fact("operator-fact")], project: [secret, project], working: null, digests: [] },
  });
  assert.ok(!(projection.prefix?.text ?? "").includes("abcdefghijklmnopqrstuvwxyz"));
  assert.ok(projection.omissions.some((item) => item.id === secret.id && item.reason === "secret"));
  const untrusted = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: false, sessionId: "s1", now: NOW,
    facts: { user: [fact("g")], project: [project], working: null, digests: [] },
  });
  assert.ok(!(untrusted.prefix?.text ?? "").includes(project.id));
  assert.equal(untrusted.recall, null);
  const secretWorking = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: {
      user: [], project: [], digests: [],
      working: { session_id: "s1", active_goal: "Safe goal", modified_files: [], verified_invariants: [], failed_attempts: [], next_step: "Bearer abcdefghijklmnopqrstuvwxyz012345", tokens: 1 },
    },
  });
  assert.equal(secretWorking.working, null);
  assert.ok(secretWorking.omissions.some((item) => item.kind === "working" && item.reason === "secret"));
});

test("projectMemory reads persisted stores and respects session working state and digest selection", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-memory-admit-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  try {
    const global = addMemoryFact({ workspace, homeDir: home, tier: "global", category: "invariant", statement: "Global operator fact", now: NOW });
    const project = addMemoryFact({ workspace, homeDir: home, tier: "project", trusted: true, category: "invariant", statement: "Project pinned fact", pinned: true, now: NOW });
    saveWorkingState({ workspace, homeDir: home, trusted: true, state: { session_id: "s1", active_goal: "Persisted goal", modified_files: [], verified_invariants: [], failed_attempts: [], next_step: null, tokens: 7 } });
    saveSessionDigest({ workspace, homeDir: home, trusted: true, digest: { session_id: "s0", timestamp: "2026-12-19T00:00:00.000Z", branch: "main", summary: "Prior session summary", touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 9 } });
    const projection = projectMemory({ workspace, homeDir: home, trusted: true, sessionId: "s1", targets: ["src/a.ts"], now: NOW });
    assert.ok((projection.prefix?.text ?? "").includes(global.fact.id));
    assert.ok((projection.prefix?.text ?? "").includes(project.fact.id));
    assert.ok((projection.recall?.text ?? "").includes("Prior session summary"));
    assert.match(projection.working?.text ?? "", /Persisted goal/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prefix excludes scoped global and pinned project facts unless target eligibility is established", () => {
  const scopedGlobal = fact("global-scoped", { scope_paths: ["src/**"] });
  const global = fact("global-unscoped");
  const scopedPinned = fact("project-scoped-pinned", { pinned: true, scope_paths: ["docs/**"] });
  const pinned = fact("project-unscoped-pinned", { pinned: true });
  const noTargets = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [scopedGlobal, global], project: [scopedPinned, pinned], working: null, digests: [] },
  });
  const prefix = noTargets.prefix?.text ?? "";
  assert.ok(prefix.includes(global.id));
  assert.ok(prefix.includes(pinned.id));
  assert.ok(!prefix.includes(scopedGlobal.id), "scoped global facts stay out of the frozen prefix without targets");
  assert.ok(!prefix.includes(scopedPinned.id), "scoped pinned project facts stay out of the frozen prefix without targets");
  assert.ok(noTargets.omissions.some((item) => item.id === scopedGlobal.id && item.reason === "scope"));
  assert.ok(noTargets.omissions.some((item) => item.id === scopedPinned.id && item.reason === "scope"));
  const eligible = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    targets: ["src/a.ts", "docs/guide.md"],
    facts: { user: [scopedGlobal, global], project: [scopedPinned, pinned], working: null, digests: [] },
  });
  assert.ok((eligible.prefix?.text ?? "").includes(scopedGlobal.id), "matching target establishes global scope eligibility");
  assert.ok((eligible.prefix?.text ?? "").includes(scopedPinned.id), "matching target establishes pinned project scope eligibility");
});

test("frozen Prefix reserves stored bytes/tokens and returns only newly eligible scoped facts", () => {
  const frozenGlobal = fact("frozen-global");
  const scopedGlobal = fact("scoped-global", { scope_paths: ["src/**"] });
  const scopedPinned = fact("scoped-pinned", { pinned: true, scope_paths: ["src/**"] });
  const startup = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [frozenGlobal, scopedGlobal], project: [scopedPinned], working: null, digests: [] },
  });
  assert.ok(startup.prefix);
  assert.ok(!startup.prefix!.text.includes(scopedGlobal.id));
  const request = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    targets: ["src/a.ts"],
    frozenPrefix: { factIds: startup.prefix!.factIds, factTargets: startup.prefix!.factTargets, tokens: startup.prefix!.tokens, bytes: startup.prefix!.bytes },
    facts: { user: [frozenGlobal, scopedGlobal], project: [scopedPinned], working: null, digests: [] },
  });
  const additions = request.prefix?.text ?? "";
  assert.ok(request.prefix);
  assert.ok(additions.includes(scopedGlobal.id));
  assert.ok(additions.includes(scopedPinned.id));
  assert.ok(!additions.includes(frozenGlobal.id), "already-rendered frozen fact is not repeated");
  assert.deepEqual(request.prefix!.factIds.slice().sort(), [scopedGlobal.id, scopedPinned.id].sort());
  assert.ok(request.tokens >= startup.prefix!.tokens + request.prefix!.tokens, "combined accounting reserves the stored Prefix");
  assert.ok(request.tokens <= MEMORY_ADMISSION_LIMITS.totalTokens);
  assert.ok(request.bytes <= MEMORY_ADMISSION_LIMITS.totalBytes);
  const withoutTargets = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    frozenPrefix: { factIds: startup.prefix!.factIds, factTargets: startup.prefix!.factTargets, tokens: startup.prefix!.tokens, bytes: startup.prefix!.bytes },
    facts: { user: [frozenGlobal, scopedGlobal], project: [scopedPinned], working: null, digests: [] },
  });
  assert.equal(withoutTargets.prefix, null, "nonmatching or absent targets add no scoped Prefix slot");
  assert.equal(withoutTargets.tokens, startup.prefix!.tokens);
});

test("frozen Prefix skips only the tier-qualified identity so a scoped project pin sharing a global ID is admitted", () => {
  const sharedId = "shared-frozen-id";
  const global = { ...fact(sharedId), statement: "GLOBAL-FROZEN-SHARED" };
  const projectPinned = { ...fact(sharedId, { pinned: true, scope_paths: ["src/**"] }), statement: "PROJECT-FROZEN-SHARED" };
  const startup = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [global], project: [projectPinned], working: null, digests: [] },
  });
  assert.ok(startup.prefix);
  assert.ok(startup.prefix!.text.includes("GLOBAL-FROZEN-SHARED"));
  assert.ok(!startup.prefix!.text.includes("PROJECT-FROZEN-SHARED"));
  assert.deepEqual(startup.prefix!.factIds, [sharedId], "public fact_ids shape remains bare IDs");
  assert.deepEqual(startup.prefix!.factTargets, [`global:${sharedId}`]);
  const request = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    targets: ["src/a.ts"],
    frozenPrefix: { factIds: startup.prefix!.factIds, factTargets: startup.prefix!.factTargets, tokens: startup.prefix!.tokens, bytes: startup.prefix!.bytes },
    facts: { user: [global], project: [projectPinned], working: null, digests: [] },
  });
  assert.ok(request.prefix, "matching project pin is returned as a new Prefix addition");
  assert.match(request.prefix!.text, /PROJECT-FROZEN-SHARED/);
  assert.doesNotMatch(request.prefix!.text, /GLOBAL-FROZEN-SHARED/, "frozen global fact is not repeated");
  assert.deepEqual(request.prefix!.factIds, [sharedId]);
  assert.deepEqual(request.prefix!.factTargets, [`project:${sharedId}`]);
  assert.equal(request.omissions.some((item) => item.id === sharedId), false, "shared-ID project pin is not silently omitted");
  const unmatched = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    targets: ["docs/guide.md"],
    frozenPrefix: { factIds: startup.prefix!.factIds, factTargets: startup.prefix!.factTargets, tokens: startup.prefix!.tokens, bytes: startup.prefix!.bytes },
    facts: { user: [global], project: [projectPinned], working: null, digests: [] },
  });
  assert.equal(unmatched.prefix, null, "nonmatching path does not admit the scoped project pin");
  assert.ok(unmatched.omissions.some((item) => item.tier === "project" && item.id === sharedId && item.reason === "scope"));
});

test("route tokenizer fallback preserves rendered Prefix measurement and omits an over-budget remaining Prefix", () => {
  const penalty = (text: string): number => text.length > 240 ? 10_000 : text.length;
  const projection = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", targets: ["src/a.ts"], now: NOW,
    routeTokenizer: penalty,
    facts: {
      user: [fact("prefix-fallback", { statement: "PREFIX-FALLBACK-STATEMENT" })],
      project: [fact("recall-fallback", { scope_paths: ["src/**"], statement: "RECALL-FALLBACK-STATEMENT" })],
      working: null, digests: [],
    },
  });
  assert.ok(projection.prefix, "the Prefix remains after dropping Recall from an over-budget combination");
  assert.equal(projection.recall, null);
  assert.equal(projection.working, null);
  const rendered = `\n${projection.prefix!.text}\n`;
  assert.equal(projection.tokens, penalty(rendered), "fallback tokens equal the rendered Prefix measurement");
  assert.equal(projection.bytes, Buffer.byteLength(rendered, "utf8"), "fallback bytes include the rendered Prefix delimiters");
  assert.ok(projection.omissions.some((item) => item.kind === "fact" && item.id === "recall-fallback" && item.reason === "total_budget"), "dropped Recall fact is recorded");

  const overflowTokenizer = (text: string): number =>
    text.startsWith("\n\n") ? MEMORY_ADMISSION_LIMITS.totalTokens + 1000 : text.length;
  const frozen = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    routeTokenizer: overflowTokenizer,
    frozenPrefix: { factIds: [], factTargets: [], tokens: 10, bytes: 10 },
    facts: { user: [fact("new-prefix-addition", { statement: "NEW-PREFIX-ADDITION-STATEMENT" })], project: [], working: null, digests: [] },
  });
  assert.equal(frozen.prefix, null, "remaining Prefix is omitted when its rendered combination exceeds the ceiling");
  assert.equal(frozen.tokens, 10, "only the stored Prefix reservation remains accounted");
  assert.equal(frozen.bytes, 10);
  assert.ok(frozen.omissions.some((item) => item.kind === "fact" && item.id === "new-prefix-addition" && item.reason === "total_budget"), "omitted remaining Prefix fact is recorded");
});

test("Working notice label is included in slot admission and all provider notice paths stay within the ceiling", () => {
  const header = "### Working Memory (session projection; unverified context, never evidence):";
  const prefixText = `${SYSTEM_NOTICE_PREFIX}${header}\nActive goal: `;
  const goal = "g".repeat(MEMORY_ADMISSION_LIMITS.workingTokens - Buffer.byteLength(prefixText, "utf8"));
  const working: WorkingState = {
    session_id: "s1", active_goal: goal, modified_files: [], verified_invariants: [], failed_attempts: [], next_step: "", tokens: 1,
  };
  const projection = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [], project: [], working, digests: [] },
  });
  assert.ok(projection.working);
  const expected = `${prefixText}${goal}`;
  assert.equal(projection.working!.text, expected);
  assert.equal(Buffer.byteLength(projection.working!.text, "utf8"), MEMORY_ADMISSION_LIMITS.workingTokens, "slot text includes the notice label at the exact ceiling");
  assert.equal(projection.working!.bytes, MEMORY_ADMISSION_LIMITS.workingTokens);
  assert.equal(projection.working!.tokens, MEMORY_ADMISSION_LIMITS.workingTokens);
  assert.ok(projection.tokens <= MEMORY_ADMISSION_LIMITS.totalTokens);
  const messages: ChatMessage[] = [
    { role: "system", content: "stable system prompt" },
    { role: "user", content: "earlier user turn" },
    { role: "assistant", content: "earlier reply" },
    { role: "system", content: projection.working!.text },
    { role: "user", content: "current user turn" },
  ];
  const input = { model: "m", messages, tools: [], maxOutputTokens: 1024, stream: false, owner: "test:m" };
  const chat = buildChatRequest(input).body as { messages: Array<{ role: string; content: unknown }> };
  const chatWorking = chat.messages.find((message) => JSON.stringify(message.content ?? "").includes("Active goal:"));
  assert.equal(chatWorking?.role, "user");
  assert.equal(chatWorking?.content, expected);
  assert.equal(Buffer.byteLength(String(chatWorking?.content), "utf8"), MEMORY_ADMISSION_LIMITS.workingTokens);

  const responses = buildResponsesRequest(input).body as { input: Array<{ content: unknown }> };
  const responsesWorking = responses.input.find((item) => JSON.stringify(item.content ?? "").includes("Active goal:"));
  assert.equal(responsesWorking?.content, expected);

  const anthropic = buildAnthropicRequest(input).body as { messages: Array<{ content: Array<{ text?: string }> }> };
  const anthropicWorking = anthropic.messages.flatMap((message) => message.content).find((block) => block.text?.includes("Active goal:"));
  assert.equal(anthropicWorking?.text, expected);

  const gemini = buildGeminiRequest(input).body as { contents: Array<{ parts: Array<{ text?: string }> }> };
  const geminiWorking = gemini.contents.flatMap((content) => content.parts).find((part) => part.text?.includes("Active goal:"));
  assert.equal(geminiWorking?.text, expected);

  const bedrock = buildBedrockRequest(input).body as { messages: Array<{ content: Array<{ text?: string }> }> };
  const bedrockWorking = bedrock.messages.flatMap((message) => message.content).find((block) => block.text?.includes("Active goal:"));
  assert.equal(bedrockWorking?.text, expected);

  for (const serialized of [chat, responses, anthropic, gemini, bedrock]) {
    const text = JSON.stringify(serialized);
    assert.equal(text.split("[System notice]").length - 1, 1, "notice label appears once, never doubled");
  }
});

test("memory pressure policy drops Recall, compacts/omits Working and omits Prefix additively", () => {
  const working: WorkingState = {
    session_id: "s1", active_goal: "Goal text", modified_files: ["a.ts"], verified_invariants: ["check-1"],
    failed_attempts: ["failed attempt"], next_step: "Next step", tokens: 50,
  };
  const input = {
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", targets: ["src/a.ts"], now: NOW,
    facts: { user: [fact("g")], project: [fact("p", { pinned: true, scope_paths: ["src/**"] }), fact("r", { scope_paths: ["src/**"] })], working, digests: [] },
  };
  const dropped = projectMemory({ ...input, memoryPolicy: { omitRecall: true } });
  assert.equal(dropped.recall, null);
  assert.ok(dropped.prefix);
  assert.match(dropped.working?.text ?? "", /Modified files:/);
  const compact = projectMemory({ ...input, memoryPolicy: { omitRecall: true, working: "compact" } });
  assert.ok(compact.working);
  assert.match(compact.working!.text, /Active goal: Goal text/);
  assert.match(compact.working!.text, /Next step: Next step/);
  assert.doesNotMatch(compact.working!.text, /Modified files:/);
  const omitted = projectMemory({ ...input, memoryPolicy: { omitRecall: true, working: "omit" } });
  assert.equal(omitted.working, null);
  assert.ok(omitted.omissions.some((item) => item.kind === "working" && item.reason === "memory_pressure"));
  const noPrefix = projectMemory({ ...input, memoryPolicy: { omitRecall: true, working: "omit", omitPrefix: true } });
  assert.equal(noPrefix.prefix, null);
  assert.equal(noPrefix.recall, null);
  assert.equal(noPrefix.working, null);
});

test("route tokenizer slot fit is checked on the complete rendered slot, not summed fragments", () => {
  const facts = Array.from({ length: 6 }, (_, i) => fact(`long-${i}`, { statement: `Statement ${i} ${"s".repeat(370)}` }));
  const boundaryTokenizer = (text: string): number => Math.max(0, text.length - 100);
  const projection = projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    routeTokenizer: boundaryTokenizer,
    facts: { user: facts, project: [], working: null, digests: [] },
  });
  assert.ok(projection.prefix);
  assert.ok(projection.prefix!.tokens <= MEMORY_ADMISSION_LIMITS.prefixTokens, `prefix tokens ${projection.prefix!.tokens} must fit the slot ceiling`);
  assert.ok(projection.prefix!.tokens === boundaryTokenizer(`\n${projection.prefix!.text}\n`));
  assert.ok(projection.prefix!.factIds.length < facts.length, "items that would push the complete rendered slot over the ceiling are omitted whole");
  assert.ok(projection.omissions.some((item) => item.reason === "slot_budget"));
});

test("another session's stored working record never replaces the state the caller restored", () => {
  const state = (session_id: string, active_goal: string): WorkingState => ({ session_id, active_goal, modified_files: [], verified_invariants: [], failed_attempts: [], next_step: null, tokens: 1 });
  const project = (stored: WorkingState) => projectMemory({
    workspace: "/tmp/ws", homeDir: "/tmp/home", trusted: true, sessionId: "s1", now: NOW,
    facts: { user: [], project: [], working: stored, digests: [] }, working: { state: state("s1", "Restored goal"), mirrored: false },
  });
  assert.match(project(state("other", "Foreign goal")).working?.text ?? "", /Restored goal/);
  assert.match(project(state("s1", "Newer stored goal")).working?.text ?? "", /Newer stored goal/);
});

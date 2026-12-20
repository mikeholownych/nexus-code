/**
 * Read/write operator interface for durable memory (docs/DURABLE_MEMORY_V1_4_2.md, "Commands and Ratatui").
 * Inspection never initializes stores; persistent edits are explicit commands and never model-tool reachable.
 */
import { redactSecrets } from "./ui.js";
import {
  MEMORY_LIMITS,
  MemoryStoreError,
  addMemoryFact,
  deleteMemoryFact,
  loadMemoryState,
  pruneMemoryFacts,
  setMemoryPin,
  type MemoryCategory,
  type MemoryTier,
} from "./core/memory_store.js";
import type { MemoryFact } from "./core/memory_schema.js";

export interface MemoryCommandOptions {
  readonly workspace: string;
  readonly homeDir: string;
  readonly trusted?: boolean;
  readonly readOnly?: boolean;
  readonly sessionId?: string;
  readonly now?: Date;
  readonly dryRun?: boolean;
}

export interface MemoryCommandResult {
  readonly success: boolean;
  readonly output: string;
  readonly mutated?: boolean;
}

const USAGE = "Usage: /memory [list [global|project|session] [--json] | show <id> | add <category> \"<statement>\" [--global] [--path <glob>]... [--supersedes <id>] [--pinned] [--dry-run] [--json] | pin <id> | unpin <id> | delete <id> | prune [global|project] [--dry-run] [--json]]";

function safeText(value: string): string {
  return redactSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function tokenize(input: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (const char of input) {
    if (escaped) { cur += char; escaped = false; continue; }
    if (char === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = undefined; else cur += char; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (/\s/.test(char)) { if (cur) { out.push(cur); cur = ""; } continue; }
    cur += char;
  }
  if (quote || escaped) return null;
  if (cur) out.push(cur);
  return out;
}

function factSummary(fact: MemoryFact, tier: MemoryTier): string {
  const scope = fact.scope_paths.length ? fact.scope_paths.join(",") : "workspace";
  return `${fact.id}  ${tier}  ${fact.category}${fact.pinned ? "  pinned" : ""}  ${fact.source}  scope=${safeText(scope)}  tokens=${fact.tokens}  ${safeText(fact.statement)}`;
}

function factReport(fact: MemoryFact, tier: MemoryTier): Record<string, unknown> {
  return {
    id: fact.id, tier, category: fact.category, source: fact.source, confidence: fact.confidence,
    pinned: fact.pinned, scope_paths: fact.scope_paths, statement: safeText(fact.statement),
    tokens: fact.tokens, created_at: fact.created_at, last_used_at: fact.last_used_at,
    use_count: fact.use_count, supersedes: fact.supersedes,
  };
}

function listMemory(options: MemoryCommandOptions, args: string[]): MemoryCommandResult {
  let tier: "all" | MemoryTier | "session" = "all";
  let json = false;
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (lower === "--json") { json = true; continue; }
    if (lower === "global" || lower === "project" || lower === "session" || lower === "all") { tier = lower === "all" ? "all" : lower; continue; }
    return { success: false, output: USAGE };
  }
  const loaded = loadMemoryState({ workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true, ...(options.sessionId ? { sessionId: options.sessionId } : {}) });
  const showGlobal = tier === "all" || tier === "global";
  const showProject = tier === "all" || tier === "project";
  const showSession = tier === "all" || tier === "session";
  const warnings = [...loaded.warnings];
  if (!loaded.trusted && (tier === "project" || tier === "session" || tier === "all")) warnings.push("Project memory is not loaded: workspace is not trusted");
  if (json) {
    return {
      success: true,
      output: JSON.stringify({
        schemaVersion: 1,
        trusted: loaded.trusted,
        facts: [
          ...(showGlobal ? loaded.userFacts.map((fact) => factReport(fact, "global")) : []),
          ...(showProject && loaded.trusted ? loaded.projectFacts.map((fact) => factReport(fact, "project")) : []),
        ],
        working: showSession && loaded.working ? {
          session_id: loaded.working.session_id, active_goal: loaded.working.active_goal ? safeText(loaded.working.active_goal) : null,
          modified_files: loaded.working.modified_files, verified_invariants: loaded.working.verified_invariants,
          failed_attempts: loaded.working.failed_attempts.map(safeText), next_step: loaded.working.next_step ? safeText(loaded.working.next_step) : null,
          tokens: loaded.working.tokens,
        } : null,
        digests: showSession && loaded.trusted ? loaded.digests.map((digest) => ({
          session_id: digest.session_id, timestamp: digest.timestamp, branch: digest.branch,
          summary: safeText(digest.summary), touched_paths: digest.touched_paths,
          promoted_fact_ids: digest.promoted_fact_ids, tokens: digest.tokens,
        })) : [],
        limits: MEMORY_LIMITS,
        diagnostics: loaded.diagnostics.map((item) => ({ tier: item.tier, location: item.location, code: item.code, message: safeText(item.message) })),
        warnings: warnings.map(safeText),
      }, null, 2),
    };
  }
  const lines: string[] = [];
  const facts = [
    ...(showGlobal ? loaded.userFacts.map((fact) => factSummary(fact, "global")) : []),
    ...(showProject && loaded.trusted ? loaded.projectFacts.map((fact) => factSummary(fact, "project")) : []),
  ];
  if (facts.length) lines.push(...facts);
  if (showSession && loaded.trusted) {
    if (loaded.working) {
      lines.push(`session  working  ${loaded.working.session_id}  tokens=${loaded.working.tokens}  ${safeText(loaded.working.active_goal ?? loaded.working.next_step ?? "(empty)")}`);
    }
    for (const digest of loaded.digests) lines.push(`session  digest  ${digest.session_id}  ${safeText(digest.summary)}`);
  }
  if (!lines.length) lines.push("No memory records.");
  if (loaded.diagnostics.length) {
    lines.push("", "Diagnostics:");
    for (const item of loaded.diagnostics) lines.push(`! ${item.tier} ${safeText(item.location)}: ${item.code} (${safeText(item.message)})`);
  }
  if (warnings.length) {
    lines.push("", ...warnings.map((warning) => `! ${safeText(warning)}`));
  }
  return { success: true, output: lines.join("\n") };
}

function showMemory(options: MemoryCommandOptions, id: string, json: boolean): MemoryCommandResult {
  if (!id) return { success: false, output: "Usage: /memory show <id>" };
  const loaded = loadMemoryState({ workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true });
  for (const [tier, facts] of [["global", loaded.userFacts], ["project", loaded.projectFacts]] as const) {
    const fact = facts.find((item) => item.id === id);
    if (!fact) continue;
    if (json) return { success: true, output: JSON.stringify({ schemaVersion: 1, ...factReport(fact, tier), limits: MEMORY_LIMITS }, null, 2) };
    const lines = [
      `Memory ${fact.id}`,
      `Tier: ${tier}`,
      `Category: ${fact.category}`,
      `Source: ${fact.source} · confidence ${fact.confidence} · uses ${fact.use_count}`,
      `Pinned: ${fact.pinned ? "yes" : "no"}`,
      `Scope: ${fact.scope_paths.length ? safeText(fact.scope_paths.join(", ")) : "workspace"}`,
      `Tokens: ${fact.tokens} (estimate) · created ${fact.created_at} · last used ${fact.last_used_at}`,
      `Supersedes: ${fact.supersedes ?? "none"}`,
      `Statement: ${safeText(fact.statement)}`,
    ];
    return { success: true, output: lines.join("\n") };
  }
  if (options.trusted === true && loaded.working && loaded.working.session_id === id) {
    return { success: true, output: JSON.stringify({ schemaVersion: 1, kind: "working", ...loaded.working }, null, 2) };
  }
  const digest = options.trusted === true ? loaded.digests.find((item) => item.session_id === id) : undefined;
  if (digest) return { success: true, output: JSON.stringify({ schemaVersion: 1, kind: "digest", ...digest }, null, 2) };
  const suffix = options.trusted === true ? "" : " (project memory requires a trusted workspace)";
  return { success: false, output: `Memory record not found: ${safeText(id)}${suffix}` };
}

function parseAdd(args: string[]): { category: MemoryCategory; statement: string; tier: MemoryTier; scopePaths: string[]; supersedes?: string; pinned?: boolean; json: boolean; dryRun: boolean } | string {
  if (args.length < 2) return USAGE;
  const category = args[0]!.toLowerCase() as MemoryCategory;
  const words: string[] = [];
  const scopePaths: string[] = [];
  let tier: MemoryTier = "project";
  let supersedes: string | undefined;
  let pinned: boolean | undefined;
  let json = false;
  let dryRun = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--global") { tier = "global"; continue; }
    if (arg === "--pinned") { pinned = true; continue; }
    if (arg === "--json") { json = true; continue; }
    if (arg === "--dry-run") { dryRun = true; continue; }
    if (arg === "--path") {
      const value = args[++i];
      if (!value) return "--path requires a workspace-relative glob";
      scopePaths.push(value);
      continue;
    }
    if (arg === "--supersedes") {
      const value = args[++i];
      if (!value) return "--supersedes requires a fact id";
      supersedes = value;
      continue;
    }
    if (arg.startsWith("--")) return `Unknown option: ${safeText(arg)}`;
    words.push(arg);
  }
  const statement = words.join(" ").trim();
  if (!statement) return "Memory statement must not be empty";
  return { category, statement, tier, scopePaths, ...(supersedes ? { supersedes } : {}), ...(pinned !== undefined ? { pinned } : {}), json, dryRun };
}

function mutationAllowed(options: MemoryCommandOptions, dryRun: boolean): string | null {
  if (options.readOnly && !dryRun) return "Read-only mode blocks persistent memory edits.";
  return null;
}

export function executeMemoryCommand(args: string, options: MemoryCommandOptions): MemoryCommandResult {
  const tokens = tokenize(args.trim());
  if (tokens === null) return { success: false, output: USAGE };
  const command = (tokens[0] ?? "list").toLowerCase();
  try {
    if (command === "list") return listMemory(options, tokens.slice(1));
    if (command === "show") {
      const rest = tokens.slice(1);
      const json = rest.includes("--json");
      const id = rest.find((item) => item !== "--json") ?? "";
      if (rest.some((item) => item !== "--json" && item !== id)) return { success: false, output: "Usage: /memory show <id>" };
      return showMemory(options, id, json);
    }
    if (command === "add") {
      const parsed = parseAdd(tokens.slice(1));
      if (typeof parsed === "string") return { success: false, output: parsed };
      const blocked = mutationAllowed(options, parsed.dryRun || options.dryRun === true);
      if (blocked) return { success: false, output: blocked };
      const result = addMemoryFact({
        workspace: options.workspace, homeDir: options.homeDir, tier: parsed.tier, trusted: options.trusted === true,
        category: parsed.category, statement: parsed.statement, scopePaths: parsed.scopePaths,
        ...(parsed.supersedes ? { supersedes: parsed.supersedes } : {}), ...(parsed.pinned !== undefined ? { pinned: parsed.pinned } : {}),
        ...(options.now ? { now: options.now } : {}), dryRun: parsed.dryRun || options.dryRun === true,
      });
      if (parsed.json) {
        return {
          success: true,
          mutated: result.status === "added" && !(parsed.dryRun || options.dryRun === true),
          output: JSON.stringify({
            schemaVersion: 1, status: result.status, dry_run: parsed.dryRun || options.dryRun === true,
            fact: factReport(result.fact, parsed.tier), superseded: result.superseded ? factReport(result.superseded, parsed.tier) : null,
            evicted: result.evicted.map((fact) => fact.id), warnings: result.warnings.map(safeText),
          }, null, 2),
        };
      }
      const action = result.status === "duplicate" ? `Duplicate of ${parsed.tier} memory ${result.fact.id}` : `${parsed.dryRun || options.dryRun === true ? "Would add" : "Added"} ${parsed.tier} memory ${result.fact.id} (${result.fact.category}${result.fact.pinned ? ", pinned" : ""})`;
      const extras = [
        result.superseded ? `supersedes ${result.superseded.id}` : "",
        result.evicted.length ? `evicted ${result.evicted.map((fact) => fact.id).join(", ")}` : "",
        ...result.warnings,
      ].filter(Boolean);
      return { success: true, mutated: result.status === "added" && !(parsed.dryRun || options.dryRun === true), output: [action, ...extras.map((line) => `  ${safeText(line)}`)].join("\n") };
    }
    if (command === "pin" || command === "unpin") {
      const id = tokens[1] ?? "";
      if (!id || tokens.length > 2) return { success: false, output: `Usage: /memory ${command} <id>` };
      const blocked = mutationAllowed(options, false);
      if (blocked) return { success: false, output: blocked };
      const fact = setMemoryPin({ workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true, id, pinned: command === "pin" });
      return { success: true, mutated: true, output: `${command === "pin" ? "Pinned" : "Unpinned"} memory ${fact.id}` };
    }
    if (command === "delete") {
      const id = tokens[1] ?? "";
      if (!id || tokens.length > 2) return { success: false, output: "Usage: /memory delete <id>" };
      const blocked = mutationAllowed(options, false);
      if (blocked) return { success: false, output: blocked };
      const removed = deleteMemoryFact({ workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true, id });
      return { success: true, mutated: true, output: `Deleted memory ${removed.id} (${removed.category})` };
    }
    if (command === "prune") {
      let tier: MemoryTier = "project";
      let json = false;
      let dryRun = options.dryRun === true;
      for (const arg of tokens.slice(1)) {
        const lower = arg.toLowerCase();
        if (lower === "--dry-run") { dryRun = true; continue; }
        if (lower === "--json") { json = true; continue; }
        if (lower === "global" || lower === "project") { tier = lower; continue; }
        return { success: false, output: USAGE };
      }
      const blocked = mutationAllowed(options, dryRun);
      if (blocked) return { success: false, output: blocked };
      const result = pruneMemoryFacts({ workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true, tier, dryRun, ...(options.now ? { now: options.now } : {}) });
      if (json) {
        return {
          success: true, mutated: !dryRun && result.removed.length > 0,
          output: JSON.stringify({ schemaVersion: 1, tier, dry_run: dryRun, candidates: result.candidates.map((fact) => fact.id), removed: result.removed.map((fact) => fact.id), warnings: result.warnings }, null, 2),
        };
      }
      const rows = result.candidates.map((fact) => `- ${fact.id}  ${fact.category}  ${safeText(fact.statement)}`);
      return {
        success: true, mutated: !dryRun && result.removed.length > 0,
        output: [rows.length ? `${dryRun ? "Prunable" : "Pruned"} ${result.candidates.length} ${tier} memory record(s):` : `No prune candidates in ${tier} memory.`, ...rows].join("\n"),
      };
    }
    return { success: false, output: USAGE };
  } catch (error) {
    const message = error instanceof MemoryStoreError ? error.message : error instanceof Error ? error.message : String(error);
    return { success: false, output: safeText(message) };
  }
}

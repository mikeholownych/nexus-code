/**
 * Read/write operator interface for durable memory (docs/DURABLE_MEMORY_V1_4_2.md, "Commands and Ratatui").
 * Inspection never initializes stores; persistent edits are explicit commands and never model-tool reachable.
 */
import { redactSecrets } from "./ui.js";
import {
  MEMORY_LIMITS,
  MemoryStoreError,
  addMemoryFact,
  deleteMemoryFactDetailed,
  loadMemoryState,
  previewMemoryDelete,
  previewMemoryPin,
  pruneMemoryFacts,
  setMemoryPin,
  type MemoryCategory,
  type MemoryTier,
} from "./core/memory_store.js";
import type { MemoryFact } from "./core/memory_schema.js";
import { projectMemory } from "./core/memory_admission.js";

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

const USAGE = "Usage: /memory [list [global|project|session] [--json] | show [<global|project>:]<id> [--tier global|project] [--json] | add <category> \"<statement>\" [--global] [--path <glob>]... [--supersedes <id>] [--pinned] [--confirm <digest>] [--dry-run] [--json] | pin [<global|project>:]<id> [--tier global|project] [--confirm <digest>] [--dry-run] [--json] | unpin [<global|project>:]<id> [--tier global|project] [--confirm <digest>] [--dry-run] [--json] | delete [<global|project>:]<id> [--tier global|project] [--confirm <digest>] [--dry-run] [--json] | prune [global|project] [--confirm <digest>] [--dry-run] [--json]]";

function parseTargetSpec(raw: string, explicit?: MemoryTier): { tier?: MemoryTier; id: string } | string {
  if (!raw) return "a fact id is required";
  let tier = explicit;
  let id = raw;
  const match = /^(global|project):(.*)$/.exec(raw);
  if (match) {
    const qualified = match[1] as MemoryTier;
    if (tier && tier !== qualified) return `conflicting tier qualifiers for fact id ${safeText(raw)}`;
    tier = qualified;
    id = match[2] ?? "";
  }
  if (!id) return "fact id must not be empty";
  return tier ? { tier, id } : { id };
}

function targetLabel(tier: MemoryTier, id: string): string {
  return `${tier}:${id}`;
}

function factSizeBytes(fact: { id: string }): number {
  return Buffer.byteLength(JSON.stringify(fact), "utf8") + 1;
}

export function safeText(value: string): string {
  // Same accepted-character policy as memory_schema.containsHiddenFormat: only ZWJ/ZWNJ are legitimate joiners.
  return redactSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/gu, (c) => {
    if (c === "\u200C" || c === "\u200D") return c;
    const code = c.codePointAt(0)!;
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

interface MemoryToken {
  readonly value: string;
  readonly quoted: boolean;
}

function tokenize(input: string): MemoryToken[] | null {
  const out: MemoryToken[] = [];
  let cur = "";
  let quoted = false;
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (const char of input) {
    if (escaped) { cur += char; escaped = false; continue; }
    if (char === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = undefined; else cur += char; continue; }
    if (char === '"' || char === "'") { quote = char; quoted = true; continue; }
    if (/\s/.test(char)) { if (cur) { out.push({ value: cur, quoted }); cur = ""; quoted = false; } continue; }
    cur += char;
  }
  if (quote || escaped) return null;
  if (cur) out.push({ value: cur, quoted });
  return out;
}

function plainTokens(tokens: readonly MemoryToken[]): string[] {
  return tokens.map((token) => token.value);
}

interface FactAdmissionStatus {
  readonly slot: "prefix" | "recall" | null;
  readonly reason?: string;
}

function factSummary(fact: MemoryFact, tier: MemoryTier, admission?: FactAdmissionStatus): string {
  const scope = fact.scope_paths.length ? fact.scope_paths.join(",") : "workspace";
  const admissionText = admission ? (admission.slot ? `  slot=${admission.slot}` : `  excluded=${admission.reason ?? "not_admitted"}`) : "";
  return `${fact.id}  ${tier}  ${fact.category}${fact.pinned ? "  pinned" : ""}  ${fact.source}  scope=${safeText(scope)}  tokens=${fact.tokens}${admissionText}  ${safeText(fact.statement)}`;
}

function factReport(fact: MemoryFact, tier: MemoryTier, admission?: FactAdmissionStatus): Record<string, unknown> {
  return {
    id: fact.id, tier, target: targetLabel(tier, fact.id), category: fact.category, source: fact.source, confidence: fact.confidence,
    pinned: fact.pinned, scope_paths: fact.scope_paths, statement: safeText(fact.statement),
    tokens: fact.tokens, created_at: fact.created_at, last_used_at: fact.last_used_at,
    use_count: fact.use_count, supersedes: fact.supersedes,
    ...(admission ? { admission: { slot: admission.slot, ...(admission.reason ? { reason: admission.reason } : {}) } } : {}),
  };
}

function provisionalFactReport(fact: MemoryFact, tier: MemoryTier): Record<string, unknown> {
  const { id: provisionalId, ...rest } = factReport(fact, tier);
  return { ...rest, provisional_id: provisionalId };
}

function admissionStatuses(
  projection: ReturnType<typeof projectMemory>,
  loaded: ReturnType<typeof loadMemoryState>,
): Map<string, FactAdmissionStatus> {
  const map = new Map<string, FactAdmissionStatus>();
  const keyOf = (tier: MemoryTier, id: string): string => `${tier}:${id}`;
  const assignSlot = (slot: "prefix" | "recall"): void => {
    const text = slot === "prefix" ? projection.prefix?.text ?? "" : projection.recall?.text ?? "";
    for (const match of text.matchAll(/^- \[(global|project):([^\]]+)\]/gm)) {
      const key = keyOf(match[1] as MemoryTier, match[2]!);
      if (!map.has(key)) map.set(key, { slot });
    }
  };
  assignSlot("prefix");
  assignSlot("recall");
  for (const omission of projection.omissions) {
    if (omission.kind !== "fact") continue;
    const tiers: MemoryTier[] = omission.tier ? [omission.tier] : ["global", "project"];
    for (const tier of tiers) {
      const facts = tier === "global" ? loaded.userFacts : loaded.projectFacts;
      if (!facts.some((fact) => fact.id === omission.id)) continue;
      const key = keyOf(tier, omission.id);
      if (slotOf(map.get(key))) continue;
      if (!map.has(key)) map.set(key, { slot: null, reason: omission.reason });
    }
  }
  return map;
}

function slotOf(status: FactAdmissionStatus | undefined): "prefix" | "recall" | null {
  return status?.slot ?? null;
}

/** Project admission from the exact loaded snapshot displayed by inspection (no second store read). */
function projectLoadedMemory(options: MemoryCommandOptions, loaded: ReturnType<typeof loadMemoryState>) {
  return projectMemory({
    workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}), ...(options.now ? { now: options.now } : {}),
    facts: { user: loaded.userFacts, project: loaded.projectFacts, working: loaded.working, digests: loaded.digests },
  });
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
  const projection = projectLoadedMemory(options, loaded);
  const admissionByFact = admissionStatuses(projection, loaded);
  const admissionOf = (fact: MemoryFact, tier: MemoryTier): FactAdmissionStatus => admissionByFact.get(`${tier}:${fact.id}`) ?? { slot: null };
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
          ...(showGlobal ? loaded.userFacts.map((fact) => factReport(fact, "global", admissionOf(fact, "global"))) : []),
          ...(showProject && loaded.trusted ? loaded.projectFacts.map((fact) => factReport(fact, "project", admissionOf(fact, "project"))) : []),
        ],
        admission: {
          preview: true,
          untargeted: true,
          estimated: projection.estimated,
          tokens: projection.tokens,
          bytes: projection.bytes,
          limits: projection.limits,
          slots: {
            prefix: projection.prefix ? { used_tokens: projection.prefix.tokens, limit_tokens: projection.limits.prefixTokens, bytes: projection.prefix.bytes, fact_ids: projection.prefix.factIds } : null,
            recall: projection.recall ? { used_tokens: projection.recall.tokens, limit_tokens: projection.limits.recallTokens, bytes: projection.recall.bytes, fact_ids: projection.recall.factIds } : null,
            working: projection.working ? { used_tokens: projection.working.tokens, limit_tokens: projection.limits.workingTokens, bytes: projection.working.bytes } : null,
          },
          omissions: projection.omissions.map((item) => ({ kind: item.kind, id: item.id, ...(item.tier ? { tier: item.tier } : {}), reason: item.reason })),
        },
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
    ...(showGlobal ? loaded.userFacts.map((fact) => factSummary(fact, "global", admissionOf(fact, "global"))) : []),
    ...(showProject && loaded.trusted ? loaded.projectFacts.map((fact) => factSummary(fact, "project", admissionOf(fact, "project"))) : []),
  ];
  if (facts.length) lines.push(...facts);
  if (showSession && loaded.trusted) {
    if (loaded.working) {
      lines.push(`session  working  ${loaded.working.session_id}  tokens=${loaded.working.tokens}  ${safeText(loaded.working.active_goal ?? loaded.working.next_step ?? "(empty)")}`);
    }
    for (const digest of loaded.digests) lines.push(`session  digest  ${digest.session_id}  ${safeText(digest.summary)}`);
  }
  if (!lines.length) lines.push("No memory records.");
  lines.push("", `Memory admission preview (untargeted; live request also applies targets, branch, frozen prefix and shedding): estimated=${projection.estimated} tokens=${projection.tokens}/${projection.limits.totalTokens} bytes=${projection.bytes}/${projection.limits.totalBytes} omissions=${projection.omissions.length}`);
  for (const item of projection.omissions) lines.push(`! omitted ${item.kind}${item.tier ? ` ${item.tier}` : ""} ${safeText(item.id)}: ${item.reason}`);
  if (loaded.diagnostics.length) {
    lines.push("", "Diagnostics:");
    for (const item of loaded.diagnostics) lines.push(`! ${item.tier} ${safeText(item.location)}: ${item.code} (${safeText(item.message)})`);
  }
  if (warnings.length) {
    lines.push("", ...warnings.map((warning) => `! ${safeText(warning)}`));
  }
  return { success: true, output: lines.join("\n") };
}

function showMemory(options: MemoryCommandOptions, id: string, explicitTier: MemoryTier | undefined, json: boolean): MemoryCommandResult {
  const loaded = loadMemoryState({ workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true, ...(options.sessionId ? { sessionId: options.sessionId } : {}) });
  const projection = projectLoadedMemory(options, loaded);
  const admissionByFact = admissionStatuses(projection, loaded);
  const candidates: Array<{ tier: MemoryTier; fact: MemoryFact }> = [
    ...loaded.userFacts.filter((fact) => fact.id === id).map((fact) => ({ tier: "global" as const, fact })),
    ...(loaded.trusted ? loaded.projectFacts.filter((fact) => fact.id === id).map((fact) => ({ tier: "project" as const, fact })) : []),
  ].filter((candidate) => explicitTier === undefined || candidate.tier === explicitTier);
  if (candidates.length > 1) {
    return { success: false, output: `MEMORY_TARGET_AMBIGUOUS: fact id exists in both global and project memory; use /memory show global:${safeText(id)} or project:${safeText(id)}` };
  }
  if (candidates.length === 1) {
    const { tier, fact } = candidates[0]!;
    const admission: FactAdmissionStatus = admissionByFact.get(`${tier}:${fact.id}`) ?? { slot: null };
    if (json) return { success: true, output: JSON.stringify({ schemaVersion: 1, ...factReport(fact, tier, admission), estimated: projection.estimated, admission_reasons: projection.omissions.filter((item) => item.id === fact.id && (item.tier === undefined || item.tier === tier)), limits: MEMORY_LIMITS }, null, 2) };
    const lines = [
      `Memory ${fact.id}`,
      `Tier: ${tier}`,
      `Target: ${targetLabel(tier, fact.id)}`,
      `Category: ${fact.category}`,
      `Source: ${fact.source} · confidence ${fact.confidence} · uses ${fact.use_count}`,
      `Pinned: ${fact.pinned ? "yes" : "no"}`,
      `Scope: ${fact.scope_paths.length ? safeText(fact.scope_paths.join(", ")) : "workspace"}`,
      `Tokens: ${fact.tokens} (estimate) · created ${fact.created_at} · last used ${fact.last_used_at}`,
      `Supersedes: ${fact.supersedes ?? "none"}`,
      `Statement: ${safeText(fact.statement)}`,
      `Admission preview (untargeted): ${admission.slot ? `slot=${admission.slot}` : `excluded${admission.reason ? ` (${admission.reason})` : ""}`} · estimated=${projection.estimated}`,
    ];
    return { success: true, output: lines.join("\n") };
  }
  if (explicitTier === undefined && options.trusted === true && loaded.working && loaded.working.session_id === id) {
    return { success: true, output: JSON.stringify({ schemaVersion: 1, kind: "working", ...loaded.working }, null, 2) };
  }
  const digest = explicitTier === undefined && options.trusted === true ? loaded.digests.find((item) => item.session_id === id) : undefined;
  if (digest) return { success: true, output: JSON.stringify({ schemaVersion: 1, kind: "digest", ...digest }, null, 2) };
  const suffix = options.trusted === true ? "" : " (project memory requires a trusted workspace)";
  return { success: false, output: `Memory record not found: ${safeText(id)}${suffix}` };
}

function parseAdd(args: readonly MemoryToken[]): { category: MemoryCategory; statement: string; tier: MemoryTier; scopePaths: string[]; supersedes?: string; pinned?: boolean; confirm?: string; json: boolean; dryRun: boolean } | string {
  if (args.length < 2) return USAGE;
  const category = args[0]!.value.toLowerCase() as MemoryCategory;
  const words: string[] = [];
  const scopePaths: string[] = [];
  let tier: MemoryTier = "project";
  let supersedes: string | undefined;
  let pinned: boolean | undefined;
  let confirm: string | undefined;
  let json = false;
  let dryRun = false;
  for (let i = 1; i < args.length; i++) {
    const token = args[i]!;
    const arg = token.value;
    if (!token.quoted && arg === "--global") { tier = "global"; continue; }
    if (!token.quoted && arg === "--pinned") { pinned = true; continue; }
    if (!token.quoted && arg === "--json") { json = true; continue; }
    if (!token.quoted && arg === "--dry-run") { dryRun = true; continue; }
    if (!token.quoted && arg === "--path") {
      const value = args[++i]?.value;
      if (!value) return "--path requires a workspace-relative glob";
      scopePaths.push(value);
      continue;
    }
    if (!token.quoted && arg === "--supersedes") {
      const value = args[++i]?.value;
      if (!value) return "--supersedes requires a fact id";
      supersedes = value;
      continue;
    }
    if (!token.quoted && arg === "--confirm") {
      const value = args[++i]?.value;
      if (!value) return "--confirm requires the fresh preview digest";
      confirm = value;
      continue;
    }
    if (!token.quoted && arg.startsWith("--")) return `Unknown option: ${safeText(arg)}`;
    words.push(arg);
  }
  const statement = words.join(" ").trim();
  if (!statement) return "Memory statement must not be empty";
  return { category, statement, tier, scopePaths, ...(supersedes ? { supersedes } : {}), ...(pinned !== undefined ? { pinned } : {}), ...(confirm ? { confirm } : {}), json, dryRun };
}

function parseDelete(args: readonly MemoryToken[]): { id: string; tier?: MemoryTier; confirm?: string; dryRun: boolean; json: boolean } | string {
  let id = "";
  let explicitTier: MemoryTier | undefined;
  let confirm: string | undefined;
  let dryRun = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const arg = token.value;
    if (!token.quoted && arg === "--dry-run") { dryRun = true; continue; }
    if (!token.quoted && arg === "--json") { json = true; continue; }
    if (!token.quoted && arg === "--tier") {
      const value = args[++i]?.value;
      if (value !== "global" && value !== "project") return "--tier requires global or project";
      explicitTier = value;
      continue;
    }
    if (!token.quoted && arg === "--confirm") {
      const value = args[++i]?.value;
      if (!value) return "--confirm requires the fresh preview digest";
      confirm = value;
      continue;
    }
    if ((!token.quoted && arg.startsWith("--")) || id) return "Usage: /memory delete [<global|project>:]<id> [--tier global|project] [--confirm <digest>] [--dry-run] [--json]";
    id = arg;
  }
  if (!id) return "Usage: /memory delete [<global|project>:]<id> [--tier global|project] [--confirm <digest>] [--dry-run] [--json]";
  const target = parseTargetSpec(id, explicitTier);
  if (typeof target === "string") return target;
  return { id: target.id, ...(target.tier ? { tier: target.tier } : {}), ...(confirm ? { confirm } : {}), dryRun, json };
}


function mutationAllowed(options: MemoryCommandOptions, dryRun: boolean): string | null {
  if (options.readOnly && !dryRun) return "Read-only mode blocks persistent memory edits.";
  return null;
}

export function executeMemoryCommand(args: string, options: MemoryCommandOptions): MemoryCommandResult {
  const tokens = tokenize(args.trim());
  if (tokens === null) return { success: false, output: USAGE };
  const command = (tokens[0]?.value ?? "list").toLowerCase();
  try {
    if (command === "list") return listMemory(options, plainTokens(tokens.slice(1)));
    if (command === "show") {
      let id = "";
      let json = false;
      let explicitTier: MemoryTier | undefined;
      for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i]!;
        const arg = token.value;
        if (!token.quoted && arg === "--json") { json = true; continue; }
        if (!token.quoted && arg === "--tier") {
          const value = tokens[++i]?.value;
          if (value !== "global" && value !== "project") return { success: false, output: "--tier requires global or project" };
          explicitTier = value;
          continue;
        }
        if ((!token.quoted && arg.startsWith("--")) || id) return { success: false, output: "Usage: /memory show [<global|project>:]<id> [--tier global|project] [--json]" };
        id = arg;
      }
      if (!id) return { success: false, output: "Usage: /memory show [<global|project>:]<id> [--tier global|project] [--json]" };
      const target = parseTargetSpec(id, explicitTier);
      if (typeof target === "string") return { success: false, output: target };
      return showMemory(options, target.id, target.tier, json);
    }
    if (command === "add") {
      const parsed = parseAdd(tokens.slice(1));
      if (typeof parsed === "string") return { success: false, output: parsed };
      const launchDry = options.dryRun === true;
      const blocked = mutationAllowed(options, parsed.dryRun || launchDry);
      if (blocked) return { success: false, output: blocked };
      const previewOnly = parsed.confirm === undefined || parsed.dryRun || launchDry;
      const preview = addMemoryFact({
        workspace: options.workspace, homeDir: options.homeDir, tier: parsed.tier, trusted: options.trusted === true,
        category: parsed.category, statement: parsed.statement, scopePaths: parsed.scopePaths,
        ...(parsed.supersedes ? { supersedes: parsed.supersedes } : {}), ...(parsed.pinned !== undefined ? { pinned: parsed.pinned } : {}),
        ...(options.now ? { now: options.now } : {}), dryRun: true,
      });
      if (previewOnly) {
        if (parsed.dryRun || launchDry) {
          if (parsed.json) {
            return {
              success: true, mutated: false,
              output: JSON.stringify({
                schemaVersion: 1, status: preview.status, dry_run: true, preview: true, confirmed: false,
                fact: provisionalFactReport(preview.fact, parsed.tier), superseded: preview.superseded ? factReport(preview.superseded, parsed.tier) : null,
                evicted: preview.evicted.map((fact) => fact.id), warnings: preview.warnings.map(safeText), revision: preview.revision,
              }, null, 2),
            };
          }
          const action = preview.status === "duplicate" ? `Duplicate of ${parsed.tier} memory ${preview.fact.id}` : `Would add ${parsed.tier} memory (${preview.fact.category}${preview.fact.pinned ? ", pinned" : ""})`;
          const extras = [
            preview.superseded ? `supersedes ${preview.superseded.id}` : "",
            preview.evicted.length ? `evicted ${preview.evicted.map((fact) => fact.id).join(", ")}` : "",
            ...preview.warnings,
            `Digest: ${preview.revision}`,
          ].filter(Boolean);
          return { success: true, mutated: false, output: [action, ...extras.map((line) => `  ${safeText(line)}`)].join("\n") };
        }
        const previewReport = {
          schemaVersion: 1, status: preview.status, preview: true, confirmed: false, dry_run: false,
          fact: provisionalFactReport(preview.fact, parsed.tier), superseded: preview.superseded ? factReport(preview.superseded, parsed.tier) : null,
          evicted: preview.evicted.map((fact) => fact.id), warnings: preview.warnings.map(safeText), revision: preview.revision,
        };
        if (parsed.json) return { success: true, mutated: false, output: JSON.stringify(previewReport, null, 2) };
        const lines = [
          `${preview.status === "duplicate" ? `Duplicate of ${parsed.tier} memory ${preview.fact.id}` : `Add preview: ${parsed.tier} memory (${preview.fact.category}${preview.fact.pinned ? ", pinned" : ""})`}`,
          `Statement: ${safeText(preview.fact.statement)}`,
          ...(preview.superseded ? [`Supersedes: ${preview.superseded.id}`] : []),
          ...(preview.evicted.length ? [`Evicts: ${preview.evicted.map((fact) => fact.id).join(", ")}`] : []),
          ...preview.warnings.map((warning) => `Warning: ${safeText(warning)}`),
          `Digest: ${preview.revision}`,
          `Confirmation required: rerun the add command with --confirm ${preview.revision}`,
        ];
        return { success: true, mutated: false, output: lines.join("\n") };
      }
      if (parsed.confirm !== preview.revision) {
        throw new MemoryStoreError("MEMORY_REVISION_CONFLICT", "memory store changed since preview; run the add command again for a fresh digest");
      }
      const result = addMemoryFact({
        workspace: options.workspace, homeDir: options.homeDir, tier: parsed.tier, trusted: options.trusted === true,
        category: parsed.category, statement: parsed.statement, scopePaths: parsed.scopePaths,
        ...(parsed.supersedes ? { supersedes: parsed.supersedes } : {}), ...(parsed.pinned !== undefined ? { pinned: parsed.pinned } : {}),
        ...(options.now ? { now: options.now } : {}), dryRun: false, expectedRevision: parsed.confirm,
      });
      if (parsed.json) {
        return {
          success: true,
          mutated: result.status === "added",
          output: JSON.stringify({
            schemaVersion: 1, status: result.status, dry_run: false, preview: false, confirmed: true,
            fact: factReport(result.fact, parsed.tier), superseded: result.superseded ? factReport(result.superseded, parsed.tier) : null,
            evicted: result.evicted.map((fact) => fact.id), warnings: result.warnings.map(safeText), revision: result.revision,
          }, null, 2),
        };
      }
      const action = result.status === "duplicate" ? `Duplicate of ${parsed.tier} memory ${result.fact.id}` : `Added ${parsed.tier} memory ${result.fact.id} (${result.fact.category}${result.fact.pinned ? ", pinned" : ""})`;
      const extras = [
        result.superseded ? `supersedes ${result.superseded.id}` : "",
        result.evicted.length ? `evicted ${result.evicted.map((fact) => fact.id).join(", ")}` : "",
        ...result.warnings,
      ].filter(Boolean);
      return { success: true, mutated: result.status === "added", output: [action, ...extras.map((line) => `  ${safeText(line)}`)].join("\n") };
    }
    if (command === "pin" || command === "unpin") {
      let id = "";
      let explicitTier: MemoryTier | undefined;
      let dryRun = options.dryRun === true;
      let json = false;
      let confirm: string | undefined;
      for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i]!;
        const arg = token.value;
        if (!token.quoted && arg === "--dry-run") { dryRun = true; continue; }
        if (!token.quoted && arg === "--json") { json = true; continue; }
        if (!token.quoted && arg === "--tier") {
          const value = tokens[++i]?.value;
          if (value !== "global" && value !== "project") return { success: false, output: "--tier requires global or project" };
          explicitTier = value;
          continue;
        }
        if (!token.quoted && arg === "--confirm") {
          const value = tokens[++i]?.value;
          if (!value) return { success: false, output: "--confirm requires the fresh preview digest" };
          confirm = value;
          continue;
        }
        if ((!token.quoted && arg.startsWith("--")) || id) return { success: false, output: `Usage: /memory ${command} [<global|project>:]<id> [--tier global|project] [--confirm <digest>] [--dry-run] [--json]` };
        id = arg;
      }
      if (!id) return { success: false, output: `Usage: /memory ${command} [<global|project>:]<id> [--tier global|project] [--confirm <digest>] [--dry-run] [--json]` };
      const target = parseTargetSpec(id, explicitTier);
      if (typeof target === "string") return { success: false, output: target };
      const blocked = mutationAllowed(options, dryRun);
      if (blocked) return { success: false, output: blocked };
      const preview = previewMemoryPin({
        workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true,
        id: target.id, ...(target.tier ? { tier: target.tier } : {}), pinned: command === "pin",
      });
      const previewLabel = targetLabel(preview.tier, preview.fact.id);
      const previewOnly = dryRun || confirm === undefined;
      if (previewOnly) {
        const report = {
          schemaVersion: 1, preview: true, confirmed: false, dry_run: dryRun, action: command,
          id: preview.fact.id, tier: preview.tier, target: previewLabel, current_pinned: preview.fact.pinned, requested_pinned: preview.pinned,
          fact: factReport(preview.fact, preview.tier), revision: preview.revision,
        };
        if (json) return { success: true, mutated: false, output: JSON.stringify(report, null, 2) };
        const label = command === "pin" ? "pin" : "unpin";
        const lines = [
          dryRun
            ? `Would ${label} memory ${previewLabel} (${preview.fact.category}${preview.fact.pinned ? ", pinned" : ""})${options.dryRun === true ? " [launch dry-run]" : ""}`
            : `${command === "pin" ? "Pin" : "Unpin"} preview: memory ${previewLabel} (${preview.fact.category}${preview.fact.pinned ? ", pinned" : ""})`,
          ...(dryRun ? [] : [`Current pin: ${preview.fact.pinned ? "yes" : "no"} -> requested: ${preview.pinned ? "yes" : "no"}`]),
          `Digest: ${preview.revision}`,
          ...(dryRun ? [] : [`Confirmation required: rerun with --confirm ${preview.revision} (target ${previewLabel})`]),
        ];
        return { success: true, mutated: false, output: lines.join("\n") };
      }
      if (confirm !== preview.revision) {
        throw new MemoryStoreError("MEMORY_REVISION_CONFLICT", "memory fact or pin state changed since preview; run the command again for a fresh digest");
      }
      const fact = setMemoryPin({
        workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true,
        tier: preview.tier, id: preview.fact.id, pinned: command === "pin", expectedRevision: confirm,
      });
      if (json) {
        return {
          success: true, mutated: true,
          output: JSON.stringify({ schemaVersion: 1, preview: false, confirmed: true, action: command, tier: preview.tier, target: previewLabel, fact: factReport(fact, preview.tier), revision: preview.revision }, null, 2),
        };
      }
      return { success: true, mutated: true, output: `${command === "pin" ? "Pinned" : "Unpinned"} memory ${previewLabel}` };
    }
    if (command === "delete") {
      const parsed = parseDelete(tokens.slice(1));
      if (typeof parsed === "string") return { success: false, output: parsed };
      const preview = previewMemoryDelete({
        workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true,
        id: parsed.id, ...(parsed.tier ? { tier: parsed.tier } : {}),
      });
      const previewLabel = targetLabel(preview.tier, preview.id);
      const dryRun = parsed.dryRun || options.dryRun === true;
      const statement = safeText(preview.fact.statement);
      const previewReport = {
        schemaVersion: 1, dry_run: dryRun, deleted: false, id: preview.id, tier: preview.tier, target: previewLabel,
        category: preview.fact.category, pinned: preview.pinned, statement,
        archive_matches: preview.archiveMatches, revision: preview.revision,
      };
      if (!parsed.confirm || dryRun) {
        const lines = [
          `Delete preview: ${previewLabel} (${preview.fact.category}${preview.pinned ? ", pinned" : ""})`,
          `Statement: ${statement ?? "(redacted)"}`,
          `Archive matches: ${preview.archiveMatches}`,
          `Digest: ${preview.revision}`,
          dryRun
            ? `Dry run: no memory was changed.${parsed.confirm ? "" : ` Run /memory delete ${previewLabel} --confirm ${preview.revision} to apply.`}`
            : `Confirmation required: run /memory delete ${previewLabel} --confirm ${preview.revision}`,
        ];
        return { success: true, mutated: false, output: parsed.json ? JSON.stringify(previewReport, null, 2) : lines.join("\n") };
      }
      const blocked = mutationAllowed(options, dryRun);
      if (blocked) return { success: false, output: blocked };
      if (parsed.confirm !== preview.revision) {
        throw new MemoryStoreError("MEMORY_REVISION_CONFLICT", "memory target changed since preview; run /memory delete again for a fresh digest");
      }
      const result = deleteMemoryFactDetailed({
        workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true,
        tier: preview.tier, id: preview.id,
        expectedRevision: parsed.confirm, ...(options.now ? { now: options.now } : {}),
      });
      const warnings = [...result.warnings];
      if (result.archivePurged < result.archiveMatches) warnings.push("MEMORY_DELETE_INCOMPLETE: some matching archive records were not removed");
      if (parsed.json) {
        return {
          success: true, mutated: true,
          output: JSON.stringify({
            schemaVersion: 1, deleted: true, id: result.fact.id, tier: result.tier, target: targetLabel(result.tier, result.fact.id),
            category: result.fact.category, pinned: result.fact.pinned,
            archive_matches: result.archiveMatches, archive_purged: result.archivePurged,
            warnings: warnings.map(safeText),
          }, null, 2),
        };
      }
      const extras = warnings.length ? ["", ...warnings.map((warning) => `! ${safeText(warning)}`)] : [];
      return {
        success: true, mutated: true,
        output: [`Deleted memory ${targetLabel(result.tier, result.fact.id)} (${result.fact.category}${result.fact.pinned ? ", pinned" : ""})`, `Archive records purged: ${result.archivePurged}`, ...extras].join("\n"),
      };
    }
    if (command === "prune") {
      let tier: MemoryTier = "project";
      let json = false;
      let dryRun = options.dryRun === true;
      let confirm: string | undefined;
      for (let i = 0; i < tokens.slice(1).length; i++) {
        const token = tokens.slice(1)[i]!;
        const arg = token.value;
        const lower = arg.toLowerCase();
        if (!token.quoted && lower === "--dry-run") { dryRun = true; continue; }
        if (!token.quoted && lower === "--json") { json = true; continue; }
        if (!token.quoted && lower === "--confirm") {
          const value = tokens.slice(1)[++i]?.value;
          if (!value) return { success: false, output: "--confirm requires the fresh prune preview digest" };
          confirm = value;
          continue;
        }
        if (lower === "global" || lower === "project") { tier = lower; continue; }
        return { success: false, output: USAGE };
      }
      const previewOnly = dryRun || confirm === undefined;
      const blocked = mutationAllowed(options, previewOnly);
      if (blocked) return { success: false, output: blocked };
      const result = pruneMemoryFacts({
        workspace: options.workspace, homeDir: options.homeDir, trusted: options.trusted === true, tier,
        dryRun: previewOnly, ...(confirm ? { expectedRevision: confirm } : {}), ...(options.now ? { now: options.now } : {}),
      });
      const candidateDetails = result.candidates.map((fact) => ({
        id: fact.id, category: fact.category, statement: safeText(fact.statement), bytes: factSizeBytes(fact), pinned: fact.pinned,
      }));
      const retainedPins = result.retainedPins.map((fact) => ({
        id: fact.id, category: fact.category, statement: safeText(fact.statement), bytes: factSizeBytes(fact), pinned: true,
      }));
      const candidateRows = result.candidates.map((fact) => `- ${fact.id}  ${fact.category}  ${factSizeBytes(fact)} bytes  ${safeText(fact.statement)}`);
      const pinRows = result.retainedPins.map((fact) => `- ${fact.id}  pinned  ${fact.category}  ${factSizeBytes(fact)} bytes  ${safeText(fact.statement)}`);
      const pinSection = pinRows.length ? ["", `Retained pinned ${tier} memory record(s):`, ...pinRows] : [];
      if (previewOnly) {
        if (json) {
          return {
            success: true, mutated: false,
            output: JSON.stringify({ schemaVersion: 1, tier, dry_run: dryRun, preview: true, confirmed: false, candidates: result.candidates.map((fact) => fact.id), candidate_details: candidateDetails, retained_pins: retainedPins, removed: [], warnings: result.warnings, revision: result.revision }, null, 2),
          };
        }
        return {
          success: true, mutated: false,
          output: [candidateRows.length ? `${dryRun ? "Prunable" : "Prune preview"} ${result.candidates.length} ${tier} memory record(s):` : `No prune candidates in ${tier} memory.`, ...candidateRows, ...pinSection, `Digest: ${result.revision}`, dryRun ? `Dry run: no memory was changed.` : `Confirmation required: rerun with --confirm ${result.revision}`].join("\n"),
        };
      }
      if (json) {
        return {
          success: true, mutated: result.removed.length > 0,
          output: JSON.stringify({ schemaVersion: 1, tier, dry_run: false, preview: false, confirmed: true, candidates: result.candidates.map((fact) => fact.id), candidate_details: candidateDetails, retained_pins: retainedPins, removed: result.removed.map((fact) => fact.id), warnings: result.warnings, revision: result.revision }, null, 2),
        };
      }
      return {
        success: true, mutated: result.removed.length > 0,
        output: [candidateRows.length ? `Pruned ${result.candidates.length} ${tier} memory record(s):` : `No prune candidates in ${tier} memory.`, ...candidateRows, ...pinSection].join("\n"),
      };
    }
    return { success: false, output: USAGE };
  } catch (error) {
    const message = error instanceof MemoryStoreError ? error.message : error instanceof Error ? error.message : String(error);
    return { success: false, output: safeText(message) };
  }
}

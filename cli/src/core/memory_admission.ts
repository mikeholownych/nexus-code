/**
 * Deterministic memory prompt admission (docs/DURABLE_MEMORY_V1_4_2.md, "Three bounded slots").
 * Prefix (global facts + pinned project facts), Recall (scoped project facts + up to two session digests)
 * and Working (latest session projection) have independent ceilings and never relax Markdown-rule budgets.
 */
import { createHash } from "node:crypto";
import {
  loadMemoryState,
  type MemoryTier,
} from "./memory_store.js";
import { containsHiddenFormat, type MemoryFact, type SessionDigest, type WorkingState } from "./memory_schema.js";
import { matchRulePath } from "../rules/scope.js";
import { SYSTEM_NOTICE_PREFIX } from "../protocols/common.js";
import { redactForPersistence } from "./persistence_protection.js";

export const MEMORY_ADMISSION_LIMITS = Object.freeze({
  prefixTokens: 2000,
  recallTokens: 2500,
  workingTokens: 1500,
  totalTokens: 6000,
  totalBytes: 24_576,
  staleEnvDays: 30,
});

export interface MemoryOmission {
  /** The slot that had no room for it, or refused it. */
  readonly slot: MemorySlot["kind"];
  readonly kind: "fact" | "digest" | "working";
  readonly id: string;
  readonly tier?: MemoryTier;
  readonly reason: "stale" | "secret" | "scope" | "slot_budget" | "total_budget" | "working_budget" | "session_mismatch" | "untrusted" | "memory_pressure";
}

export interface MemorySheddingPolicy {
  /** Drop Slot 1 additions under full-request pressure; the stored fleet Prefix is rebuilt empty separately. */
  readonly omitPrefix?: boolean;
  /** Drop Slot 2 (Recall) first under full-request pressure. */
  readonly omitRecall?: boolean;
  /** Keep Slot 3 full, compact it to active_goal/next_step, or omit the working mirror. */
  readonly working?: "full" | "compact" | "omit";
}

export interface MemorySlot {
  readonly kind: "prefix" | "recall" | "working";
  readonly text: string;
  readonly tokens: number;
  readonly bytes: number;
  /** Public ID list shape remains bare IDs; `factTargets` carries tier-qualified identities. */
  readonly factIds: readonly string[];
  readonly factTargets: readonly string[];
  readonly digestIds: readonly string[];
}

export interface MemoryProjection {
  readonly prefix: MemorySlot | null;
  readonly recall: MemorySlot | null;
  readonly working: MemorySlot | null;
  readonly tokens: number;
  readonly bytes: number;
  readonly limits: typeof MEMORY_ADMISSION_LIMITS;
  readonly estimated: boolean;
  readonly warnings: readonly string[];
  readonly omissions: readonly MemoryOmission[];
  readonly digest: string;
}

export interface FrozenMemoryPrefix {
  /** Public fact IDs already rendered in the stable system-prompt Prefix. */
  readonly factIds: readonly string[];
  /** Tier-qualified identities (`global:<id>`, `project:<id>`) already rendered in the stored Prefix. */
  readonly factTargets?: readonly string[];
  /** Exact measured tokens/bytes of the stored Prefix slot, reserved against the combined memory ceilings. */
  readonly tokens: number;
  readonly bytes: number;
}

export interface MemoryAdmissionInput {
  readonly workspace: string;
  readonly homeDir: string;
  readonly trusted?: boolean;
  readonly targets?: readonly string[];
  readonly sessionId?: string;
  readonly branch?: string | null;
  readonly now?: Date;
  readonly routeTokenizer?: (text: string) => number;
  /** Stored Prefix epoch: return only newly eligible facts while accounting for the stored Prefix usage. */
  readonly frozenPrefix?: FrozenMemoryPrefix;
  /** Ordered full-request overflow shedding for optional memory slots. */
  readonly memoryPolicy?: MemorySheddingPolicy;
  /** Prefix-only loads omit working state and session digest I/O. */
  readonly prefixOnly?: boolean;
  /**
   * The caller's own current working state. Once `mirrored`, the workspace file is only a copy of it and is ignored;
   * until then a state already stored for this session is kept. `null`: there is nothing to add.
   */
  readonly working?: { readonly state: WorkingState; readonly mirrored: boolean } | null;
  /** Test/integration seam: preloaded records avoid re-reading the stores. */
  readonly facts?: { readonly user: readonly MemoryFact[]; readonly project: readonly MemoryFact[]; readonly working: WorkingState | null; readonly digests: readonly SessionDigest[] };
}

function measure(text: string, tokenizer?: (text: string) => number): { tokens: number; bytes: number } {
  const bytes = Buffer.byteLength(text, "utf8");
  const conservative = bytes;
  const tokens = tokenizer ? Math.max(0, Math.ceil(tokenizer(text))) : conservative;
  return { tokens, bytes };
}

function safeText(value: string): string | null {
  if (containsHiddenFormat(value)) return null;
  try {
    const redacted = redactForPersistence(value);
    if (redacted !== value) return null;
    return value;
  } catch {
    return null;
  }
}

function factStale(fact: MemoryFact, nowMs: number): boolean {
  if (fact.category !== "build_env") return false;
  const used = Date.parse(fact.last_used_at);
  if (!Number.isFinite(used)) return true;
  return Math.max(0, nowMs - used) > MEMORY_ADMISSION_LIMITS.staleEnvDays * 86_400_000;
}

function scoreOf(fact: MemoryFact, nowMs: number): number {
  const used = Date.parse(fact.last_used_at);
  const days = Number.isFinite(used) ? Math.max(0, nowMs - used) / 86_400_000 : 0;
  return Math.round((fact.confidence * 2 + Math.log(1 + fact.use_count) - 0.05 * days) * 1e6) / 1e6;
}

function normalizedTargets(targets: readonly string[] | undefined): string[] {
  return [...new Set((targets ?? []).map((target) => target.trim()).filter(Boolean))].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

function matchedPaths(fact: MemoryFact, targets: readonly string[]): string[] {
  if (fact.scope_paths.length === 0) return [...targets];
  return targets.filter((target) => fact.scope_paths.some((glob) => matchRulePath(glob, target)));
}

interface BuiltSlot {
  readonly kind: MemorySlot["kind"];
  readonly text: string;
  readonly tokens: number;
  readonly bytes: number;
  readonly factIds: string[];
  readonly factTargets: string[];
  readonly digestIds: string[];
}

class SlotBuilder {
  private lines: string[] = [];
  readonly factIds: string[] = [];
  readonly factTargets: string[] = [];
  readonly digestIds: string[] = [];
  constructor(
    private readonly header: string,
    private readonly tokenLimit: number,
    private readonly byteLimit: number,
    private readonly tokenizer?: (text: string) => number,
    private readonly delimiters = "",
  ) {}
  private rendered(lines: readonly string[]): string {
    const text = `${this.header}\n${lines.join("\n")}`;
    return `${this.delimiters}${text}${this.delimiters}`;
  }
  /** Fit is decided on the complete rendered candidate slot, including header, separators and stored delimiters. */
  tryAdd(line: string): boolean {
    const candidate = [...this.lines, line];
    const measured = measure(this.rendered(candidate), this.tokenizer);
    if (measured.tokens > this.tokenLimit || measured.bytes > this.byteLimit) return false;
    this.lines = candidate;
    return true;
  }
  build(kind: MemorySlot["kind"]): BuiltSlot | null {
    if (!this.lines.length) return null;
    const text = `${this.header}\n${this.lines.join("\n")}`;
    const measured = measure(this.rendered(this.lines), this.tokenizer);
    if (measured.tokens > this.tokenLimit || measured.bytes > this.byteLimit) return null;
    return { kind, text, tokens: measured.tokens, bytes: measured.bytes, factIds: [...this.factIds], factTargets: [...this.factTargets], digestIds: [...this.digestIds] };
  }
}

function factLine(tier: MemoryTier, fact: MemoryFact, statement: string): string {
  const pin = fact.pinned ? ", pinned" : "";
  return `- [${tier}:${fact.id}] (${fact.category}${pin}) ${statement}`;
}

function selectPrefix(input: MemoryAdmissionInput, load: ReturnType<typeof loadMemoryState>, nowMs: number, omissions: MemoryOmission[], tokenizer?: (text: string) => number): BuiltSlot | null {
  if (input.memoryPolicy?.omitPrefix) return null;
  const frozen = input.frozenPrefix;
  const frozenTargets = frozen?.factTargets
    ? new Set(frozen.factTargets)
    : new Set((frozen?.factIds ?? []).flatMap((id) => [`global:${id}`, `project:${id}`]));
  const header = frozen
    ? "### Memory Prefix (newly eligible facts; unverified context, never evidence):"
    : "### Memory Prefix (operator facts and pinned project facts; unverified context, never evidence):";
  const tokenLimit = frozen ? Math.max(0, MEMORY_ADMISSION_LIMITS.prefixTokens - frozen.tokens) : MEMORY_ADMISSION_LIMITS.prefixTokens;
  const byteLimit = frozen ? Math.max(0, MEMORY_ADMISSION_LIMITS.totalBytes - frozen.bytes) : MEMORY_ADMISSION_LIMITS.totalBytes;
  // The stored Prefix is rendered with a leading and trailing LF in messages[0]; reserve both delimiters in its span.
  const builder = new SlotBuilder(header, tokenLimit, byteLimit, tokenizer, "\n");
  const global = [...load.userFacts].sort((a, b) => a.id.localeCompare(b.id));
  const pinnedProject = load.trusted ? [...load.projectFacts].filter((fact) => fact.pinned).sort((a, b) => a.id.localeCompare(b.id)) : [];
  const candidates: Array<{ tier: MemoryTier; fact: MemoryFact }> = [
    ...global.map((fact) => ({ tier: "global" as const, fact })),
    ...pinnedProject.map((fact) => ({ tier: "project" as const, fact })),
  ];
  const targets = normalizedTargets(input.targets);
  for (const { tier, fact } of candidates) {
    const target = `${tier}:${fact.id}`;
    if (frozenTargets.has(target)) continue;
    if (factStale(fact, nowMs)) { omissions.push({ slot: "prefix", kind: "fact", id: fact.id, tier, reason: "stale" }); continue; }
    if (fact.scope_paths.length > 0 && matchedPaths(fact, targets).length === 0) {
      omissions.push({ slot: "prefix", kind: "fact", id: fact.id, tier, reason: "scope" });
      continue;
    }
    const statement = safeText(fact.statement);
    if (statement === null) { omissions.push({ slot: "prefix", kind: "fact", id: fact.id, tier, reason: "secret" }); continue; }
    const line = factLine(tier, fact, statement);
    if (!builder.tryAdd(line)) { omissions.push({ slot: "prefix", kind: "fact", id: fact.id, tier, reason: frozen ? "slot_budget" : "slot_budget" }); continue; }
    builder.factIds.push(fact.id);
    builder.factTargets.push(target);
  }
  return builder.build("prefix");
}

function rankDigests(digests: readonly SessionDigest[], targets: readonly string[], sessionId: string | undefined, branch: string | null | undefined): Array<{ digest: SessionDigest; overlap: number }> {
  const targetSet = new Set(targets);
  const ranked: Array<{ digest: SessionDigest; overlap: number; sameBranch: number }> = [];
  for (const digest of digests) {
    if (sessionId && digest.session_id === sessionId) continue;
    const overlap = digest.touched_paths.filter((item) => targetSet.has(item)).length;
    const sameBranch = branch !== null && branch !== undefined && digest.branch === branch ? 1 : 0;
    if (overlap === 0 && sameBranch === 0) continue;
    ranked.push({ digest, overlap, sameBranch });
  }
  ranked.sort((a, b) => b.overlap - a.overlap || b.sameBranch - a.sameBranch || b.digest.timestamp.localeCompare(a.digest.timestamp) || a.digest.session_id.localeCompare(b.digest.session_id));
  return ranked.map(({ digest, overlap }) => ({ digest, overlap }));
}

function selectRecall(input: MemoryAdmissionInput, load: ReturnType<typeof loadMemoryState>, targets: readonly string[], nowMs: number, remainingCombinedTokens: number, remainingCombinedBytes: number, omissions: MemoryOmission[], tokenizer?: (text: string) => number): BuiltSlot | null {
  if (!load.trusted) return null;
  const header = "### Memory Recall (project facts and recent session digests; unverified context, never evidence):";
  const tokenLimit = Math.min(MEMORY_ADMISSION_LIMITS.recallTokens, remainingCombinedTokens);
  const byteLimit = Math.min(MEMORY_ADMISSION_LIMITS.totalBytes, remainingCombinedBytes);
  const builder = new SlotBuilder(header, tokenLimit, byteLimit, tokenizer);
  const digests = rankDigests(load.digests, targets, input.sessionId, input.branch).slice(0, 2);
  for (const { digest } of digests) {
    const summary = safeText(digest.summary);
    if (summary === null) { omissions.push({ slot: "recall", kind: "digest", id: digest.session_id, reason: "secret" }); continue; }
    const touched = digest.touched_paths.slice(0, 8).join(", ");
    const line = `- [digest:${digest.session_id}] ${summary}${touched ? ` (paths: ${safeText(touched) ?? "omitted"})` : ""}`;
    if (!builder.tryAdd(line)) { omissions.push({ slot: "recall", kind: "digest", id: digest.session_id, reason: "slot_budget" }); continue; }
    builder.digestIds.push(digest.session_id);
  }
  const candidates = load.projectFacts.filter((fact) => !fact.pinned).map((fact) => {
    const matched = matchedPaths(fact, targets);
    return { fact, matched };
  }).filter(({ fact, matched }) => {
    if (factStale(fact, nowMs)) { omissions.push({ slot: "recall", kind: "fact", id: fact.id, tier: "project", reason: "stale" }); return false; }
    if (safeText(fact.statement) === null) { omissions.push({ slot: "recall", kind: "fact", id: fact.id, tier: "project", reason: "secret" }); return false; }
    if (fact.scope_paths.length > 0 && matched.length === 0) { omissions.push({ slot: "recall", kind: "fact", id: fact.id, tier: "project", reason: "scope" }); return false; }
    return true;
  }).sort((a, b) => b.matched.length - a.matched.length || scoreOf(b.fact, nowMs) - scoreOf(a.fact, nowMs) || a.fact.id.localeCompare(b.fact.id));
  for (const { fact } of candidates) {
    const statement = safeText(fact.statement);
    if (statement === null) continue;
    const line = factLine("project", fact, statement);
    if (!builder.tryAdd(line)) { omissions.push({ slot: "recall", kind: "fact", id: fact.id, tier: "project", reason: "slot_budget" }); continue; }
    builder.factIds.push(fact.id);
    builder.factTargets.push(`project:${fact.id}`);
  }
  return builder.build("recall");
}

function truncateDisplay(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = " …[truncated]";
  const room = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  let out = "";
  for (const char of text) {
    if (Buffer.byteLength(out + char, "utf8") > room) break;
    out += char;
  }
  return out + marker;
}

function workingLines(state: WorkingState, compact: boolean): string[] {
  const lines: string[] = [];
  if (state.active_goal) lines.push(`Active goal: ${state.active_goal}`);
  if (compact) {
    if (state.next_step) lines.push(`Next step: ${state.next_step}`);
    return lines;
  }
  if (state.modified_files.length) lines.push(`Modified files: ${state.modified_files.join(", ")}`);
  if (state.verified_invariants.length) lines.push(`Verified invariants: ${state.verified_invariants.join(", ")}`);
  if (state.failed_attempts.length) lines.push(`Failed attempts: ${state.failed_attempts.join(" | ")}`);
  if (state.next_step) lines.push(`Next step: ${state.next_step}`);
  return lines;
}

function selectWorking(input: MemoryAdmissionInput, working: WorkingState | null, remainingCombinedTokens: number, remainingCombinedBytes: number, omissions: MemoryOmission[], tokenizer?: (text: string) => number): BuiltSlot | null {
  if (!working) return null;
  if (input.memoryPolicy?.working === "omit") {
    omissions.push({ slot: "working", kind: "working", id: working.session_id, reason: "memory_pressure" });
    return null;
  }
  if (input.sessionId && working.session_id !== input.sessionId) {
    omissions.push({ slot: "working", kind: "working", id: working.session_id, reason: "session_mismatch" });
    return null;
  }
  const workingText = [
    working.active_goal ?? "", working.next_step ?? "",
    ...working.modified_files, ...working.verified_invariants, ...working.failed_attempts,
  ].filter((value) => value.length > 0);
  if (workingText.some((value) => safeText(value) === null)) {
    omissions.push({ slot: "working", kind: "working", id: working.session_id, reason: "secret" });
    return null;
  }
  const header = `${SYSTEM_NOTICE_PREFIX}### Working Memory (session projection; unverified context, never evidence):`;
  const modes = input.memoryPolicy?.working === "compact" ? [true] : [false, true];
  for (const compact of modes) {
    let lines = workingLines(working, compact);
    if (!lines.length) {
      omissions.push({ slot: "working", kind: "working", id: working.session_id, reason: "working_budget" });
      return null;
    }
    const build = (candidateLines: string[]): BuiltSlot | null => {
      const text = `${header}\n${candidateLines.join("\n")}`;
      const measured = measure(text, tokenizer);
      if (measured.tokens > MEMORY_ADMISSION_LIMITS.workingTokens || measured.tokens > remainingCombinedTokens || measured.bytes > remainingCombinedBytes) return null;
      return { kind: "working", text, tokens: measured.tokens, bytes: measured.bytes, factIds: [], factTargets: [], digestIds: [] };
    };
    const direct = build(lines);
    if (direct) return direct;
    const over = measure(`${header}\n${lines.join("\n")}`, tokenizer);
    if (compact) {
      let perLine = Math.max(32, Math.floor(Math.min(MEMORY_ADMISSION_LIMITS.workingTokens, remainingCombinedTokens, remainingCombinedBytes) / Math.max(1, lines.length)) - 96);
      for (let attempt = 0; attempt < 12 && perLine >= 16; attempt++) {
        const truncatedLines = lines.map((line) => truncateDisplay(line, perLine));
        const truncated = build(truncatedLines);
        if (truncated) {
          omissions.push({ slot: "working", kind: "working", id: working.session_id, reason: over.tokens > MEMORY_ADMISSION_LIMITS.workingTokens ? "working_budget" : "total_budget" });
          return truncated;
        }
        perLine = Math.floor(perLine * 0.75);
      }
    }
  }
  omissions.push({ slot: "working", kind: "working", id: working.session_id, reason: "working_budget" });
  return null;
}

export function projectMemory(input: MemoryAdmissionInput): MemoryProjection {
  const load = input.facts
    ? {
        userFacts: input.facts.user, projectFacts: input.facts.project, working: input.facts.working,
        digests: input.facts.digests, diagnostics: [], warnings: [], trusted: input.trusted === true,
        blocked: { user: false, project: false },
      }
    : loadMemoryState({
        workspace: input.workspace, homeDir: input.homeDir, trusted: input.trusted === true,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.prefixOnly ? { prefixOnly: true } : {}),
      });
  // Another session's stored record never stands in for the state the caller restored.
  const stored = load.working && (!input.sessionId || load.working.session_id === input.sessionId) ? load.working : undefined;
  const workingState = input.working === null ? null : input.working?.mirrored ? input.working.state : stored ?? input.working?.state ?? load.working ?? null;
  const nowMs = (input.now ?? new Date()).getTime();
  const targets = normalizedTargets(input.targets);
  const omissions: MemoryOmission[] = [];
  const warnings: string[] = [...load.warnings];
  const tokenizer = input.routeTokenizer;
  const frozen = input.frozenPrefix;
  const frozenTokens = Math.max(0, frozen?.tokens ?? 0);
  const frozenBytes = Math.max(0, frozen?.bytes ?? 0);
  const frozenActive = frozen !== undefined && (frozenTokens > 0 || frozenBytes > 0 || frozen.factIds.length > 0 || (frozen.factTargets?.length ?? 0) > 0);
  const prefix = selectPrefix(input, load, nowMs, omissions, tokenizer);
  let tokensUsed = frozenActive ? frozenTokens : 0;
  let bytesUsed = frozenActive ? frozenBytes : 0;
  let slotCount = frozenActive ? 1 : 0;
  if (prefix) {
    const sep = slotCount > 0 ? measure("\n\n", tokenizer) : { tokens: 0, bytes: 0 };
    tokensUsed += sep.tokens + prefix.tokens;
    bytesUsed += sep.bytes + prefix.bytes;
    slotCount++;
  }
  const separatorCost = (): { tokens: number; bytes: number } => slotCount > 0 ? measure("\n\n", tokenizer) : { tokens: 0, bytes: 0 };
  const availableForWorking = (): { tokens: number; bytes: number } => {
    const sep = separatorCost();
    return {
      tokens: Math.max(0, MEMORY_ADMISSION_LIMITS.totalTokens - tokensUsed - sep.tokens),
      bytes: Math.max(0, MEMORY_ADMISSION_LIMITS.totalBytes - bytesUsed - sep.bytes),
    };
  };
  let working = selectWorking(input, workingState, availableForWorking().tokens, availableForWorking().bytes, omissions, tokenizer);
  if (working) {
    const sep = separatorCost();
    tokensUsed += sep.tokens + working.tokens;
    bytesUsed += sep.bytes + working.bytes;
    slotCount++;
  }
  const sepForRecall = separatorCost();
  const recallLimits = {
    tokens: Math.max(0, MEMORY_ADMISSION_LIMITS.totalTokens - tokensUsed - sepForRecall.tokens),
    bytes: Math.max(0, MEMORY_ADMISSION_LIMITS.totalBytes - bytesUsed - sepForRecall.bytes),
  };
  let recall = input.memoryPolicy?.omitRecall
    ? null
    : selectRecall(input, load, targets, nowMs, recallLimits.tokens, recallLimits.bytes, omissions, tokenizer);
  if (recall) {
    const sep = separatorCost();
    if (tokensUsed + sep.tokens + recall.tokens > MEMORY_ADMISSION_LIMITS.totalTokens || bytesUsed + sep.bytes + recall.bytes > MEMORY_ADMISSION_LIMITS.totalBytes) {
      for (const id of recall.factIds) omissions.push({ slot: "recall", kind: "fact", id, tier: "project", reason: "total_budget" });
      for (const id of recall.digestIds) omissions.push({ slot: "recall", kind: "digest", id, reason: "total_budget" });
      recall = null;
    } else {
      tokensUsed += sep.tokens + recall.tokens;
      bytesUsed += sep.bytes + recall.bytes;
      slotCount++;
    }
  }
  // Combined usage includes the rendered Prefix span (stored with LF delimiters) plus separators in display order.
  const ordered = [prefix, recall, working].filter((slot): slot is BuiltSlot => slot !== null);
  const renderedText = (slot: BuiltSlot): string => slot.kind === "prefix" && !frozenActive ? `\n${slot.text}\n` : slot.text;
  const combinedText = ordered.map(renderedText).join("\n\n");
  const combined = measure(frozenActive && combinedText ? `\n\n${combinedText}` : combinedText, tokenizer);
  const totalTokens = combined.tokens + (frozenActive ? frozenTokens : 0);
  const totalBytes = combined.bytes + (frozenActive ? frozenBytes : 0);
  if (totalTokens > MEMORY_ADMISSION_LIMITS.totalTokens || totalBytes > MEMORY_ADMISSION_LIMITS.totalBytes) {
    warnings.push("memory projection exceeded combined budget; slots were omitted");
    if (recall) {
      for (const id of recall.factIds) omissions.push({ slot: "recall", kind: "fact", id, tier: "project", reason: "total_budget" });
      for (const id of recall.digestIds) omissions.push({ slot: "recall", kind: "digest", id, reason: "total_budget" });
    }
    if (working) omissions.push({ slot: "working", kind: "working", id: workingState?.session_id ?? "working", reason: "total_budget" });
    return finalize(prefix, omissions, warnings, tokenizer, frozenActive ? { tokens: frozenTokens, bytes: frozenBytes } : undefined);
  }
  const digest = createHash("sha256").update(JSON.stringify({
    frozenPrefix: frozenActive ? { factIds: frozen?.factIds ?? [], factTargets: frozen?.factTargets ?? [], tokens: frozenTokens, bytes: frozenBytes } : null,
    prefix: prefix?.text ?? null,
    recall: recall?.text ?? null,
    working: working?.text ?? null,
  })).digest("hex").slice(0, 16);
  const result = {
    prefix,
    recall,
    working,
    tokens: totalTokens,
    bytes: totalBytes,
    limits: MEMORY_ADMISSION_LIMITS,
    estimated: tokenizer === undefined,
    warnings: Object.freeze(warnings),
    omissions: Object.freeze(omissions.map((item) => Object.freeze({ ...item }))),
    digest: `memory-${digest}`,
  };
  return Object.freeze(result);
}

function finalize(prefix: BuiltSlot | null, omissions: MemoryOmission[], warnings: string[], tokenizer?: (text: string) => number, frozen?: { tokens: number; bytes: number }): MemoryProjection {
  const text = prefix?.text ?? "";
  const frozenTokens = frozen?.tokens ?? 0;
  const frozenBytes = frozen?.bytes ?? 0;
  // Mirror the normal combined rendering: stored Prefix plus additions use a separator, an unfrozen Prefix keeps its delimiters.
  const rendered = text ? (frozen ? `\n\n${text}` : `\n${text}\n`) : "";
  const measured = measure(rendered, tokenizer);
  let tokens = measured.tokens + frozenTokens;
  let bytes = measured.bytes + frozenBytes;
  let retained = prefix;
  if (tokens > MEMORY_ADMISSION_LIMITS.totalTokens || bytes > MEMORY_ADMISSION_LIMITS.totalBytes) {
    if (prefix) {
      for (const target of prefix.factTargets) {
        const split = target.indexOf(":");
        const tier = split > 0 ? target.slice(0, split) as MemoryTier : "project";
        omissions.push({ slot: "prefix", kind: "fact", id: split > 0 ? target.slice(split + 1) : target, tier, reason: "total_budget" });
      }
    }
    retained = null;
    tokens = frozenTokens;
    bytes = frozenBytes;
  }
  return Object.freeze({
    prefix: retained ? Object.freeze(retained) : null,
    recall: null,
    working: null,
    tokens,
    bytes,
    limits: MEMORY_ADMISSION_LIMITS,
    estimated: tokenizer === undefined,
    warnings: Object.freeze(warnings),
    omissions: Object.freeze(omissions.map((item) => Object.freeze({ ...item }))),
    digest: `memory-${createHash("sha256").update(JSON.stringify({ frozenPrefix: frozen ?? null, prefix: retained?.text ?? null, recall: null, working: null })).digest("hex").slice(0, 16)}`,
  });
}

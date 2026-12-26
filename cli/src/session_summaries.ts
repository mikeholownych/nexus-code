/**
 * The rules and memory counts an attached interface shows. Only counts and limits leave the sidecar: never a rule's or
 * a fact's text, a path or a command. An absent summary means "not known", which an interface must not show as zero.
 */
import { MEMORY_ADMISSION_LIMITS, type FrozenMemoryPrefix, type MemoryOmission, type MemoryProjection } from "./core/memory_admission.js";
import type { RulesResolution } from "./rules/projection.js";

export interface RulesSummaryCounts {
  /** Identifies the exact rule sources, stage and targets the counts describe. */
  generation: string;
  stage: "dev" | "test" | "release";
  active: number;
  estimated_tokens: number;
  warnings: number;
  /** Active rules whose text was left out. */
  omitted: number;
  /** `partial`: some active rule text did not fit. `blocked`: a mandatory rule did not, so no request can be sent. */
  budget: "ok" | "partial" | "blocked";
}

export interface MemorySlotUse {
  used_tokens: number;
  limit_tokens: number;
  /** Entries left out because the slot or the whole budget was full. */
  omitted: number;
}

export interface MemorySummaryCounts {
  /** Token counts are the conservative local estimate, not the provider's. */
  estimated: boolean;
  prefix: MemorySlotUse;
  recall: MemorySlotUse;
  working: MemorySlotUse;
  total_tokens: number;
  limit_tokens: number;
  total_bytes: number;
  warnings: number;
}

/** `sequence` and `revision` grow with every change, so a late or repeated snapshot can be recognized. */
export interface RulesSummary extends RulesSummaryCounts { session: string; sequence: number }
export interface MemorySummary extends MemorySummaryCounts {
  session_id: string;
  revision: number;
  /** The running delegated child, counted against its own limit and not part of the totals. */
  subagent: (MemorySlotUse & { child_id: string }) | null;
}

export function summarizeRules(rules: RulesResolution): RulesSummaryCounts {
  const status = (wanted: string): number => rules.entries.filter((entry) => entry.projectionStatus === wanted).length;
  const omitted = status("OMITTED");
  return {
    // Shortened, or the outgoing event filter takes the digest for a secret.
    generation: rules.generation.replace(/^rules-/, "").slice(0, 12), stage: rules.stage, active: rules.selection.active.length, estimated_tokens: rules.tokens,
    warnings: rules.warnings.length, omitted,
    budget: rules.contextLimitReached ? "blocked" : omitted || status("PARTIAL") ? "partial" : "ok",
  };
}

const NO_ROOM: readonly MemoryOmission["reason"][] = ["slot_budget", "total_budget", "working_budget", "memory_pressure"];

export function summarizeMemory(memory: MemoryProjection, storedPrefix: Pick<FrozenMemoryPrefix, "tokens">, mirrorFailed: boolean): MemorySummaryCounts {
  const slot = (kind: MemoryOmission["slot"], limit: number, stored = 0): MemorySlotUse => ({
    used_tokens: stored + (memory[kind]?.tokens ?? 0), limit_tokens: limit,
    omitted: new Set(memory.omissions.filter((item) => item.slot === kind && NO_ROOM.includes(item.reason)).map((item) => `${item.kind}:${item.tier ?? ""}:${item.id}`)).size,
  });
  return {
    estimated: memory.estimated,
    prefix: slot("prefix", MEMORY_ADMISSION_LIMITS.prefixTokens, storedPrefix.tokens),
    recall: slot("recall", MEMORY_ADMISSION_LIMITS.recallTokens),
    working: slot("working", MEMORY_ADMISSION_LIMITS.workingTokens),
    total_tokens: memory.tokens, limit_tokens: MEMORY_ADMISSION_LIMITS.totalTokens, total_bytes: memory.bytes,
    warnings: memory.warnings.length + (mirrorFailed ? 1 : 0),
  };
}

/** Numbers each distinct value it is given, so repeated snapshots keep their number. */
export class SnapshotCounter {
  private last = "";
  private count = 0;

  next(value: unknown): number {
    const text = JSON.stringify(value);
    if (text !== this.last) { this.last = text; this.count++; }
    return this.count;
  }
}

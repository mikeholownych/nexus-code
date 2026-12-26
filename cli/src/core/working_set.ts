/**
 * M1: the bounded recovery index of one session: what it changed, what is still open, what failed and what comes next.
 *
 * It is stored with the protected task state and rebuilt from the ledger, the edit tracker and the verifier evidence at
 * every save, so it never has authority of its own. The workspace mirror and the session digest under `.nexus/memory/`
 * are lossy projections of it, written only where project memory is already in use.
 */
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { redactForPersistence } from "./persistence_protection.js";
import { containsHiddenFormat, encodeMemory, type SessionDigest, type WorkingState } from "./memory_schema.js";
import { memoryPaths, saveSessionDigest, saveWorkingState } from "./memory_store.js";

const MAX_PATHS = 200;
const MAX_ITEMS = 64;
const MAX_ATTEMPTS = 5;
const MIRROR_PATHS = 15;
const TEXT_CHARS = 300;

export type WorkingBlockerKind = "interrupted_effect" | "failed_check" | "stale_proof" | "needs_input";
export interface WorkingBlocker { readonly kind: WorkingBlockerKind; readonly detail: string }
export interface WorkingInvariant { readonly id: string; readonly candidateId: string }

export interface WorkingSet {
  readonly version: 1;
  readonly revision: number;
  readonly sessionId: string;
  readonly branch: string | null;
  readonly stage: "dev" | "test" | "release";
  readonly outstandingRequirementIds: readonly string[];
  /** Workspace-relative, most recent first. */
  readonly changedPaths: readonly string[];
  /** Checks that passed on a named candidate; meaningful only while that candidate is the current one. */
  readonly invariants: readonly WorkingInvariant[];
  /** Normalized failure lines, most recent first. */
  readonly failedAttempts: readonly string[];
  readonly blockers: readonly WorkingBlocker[];
  /** A suggestion from the plan; it authorizes nothing. */
  readonly nextAction: string | null;
}

export type WorkingFacts = Omit<WorkingSet, "version" | "revision" | "failedAttempts" | "changedPaths"> & {
  readonly changedPaths: readonly string[];
  readonly newFailure?: string;
};

/** One display line, or undefined when it holds nothing safe to store. */
function line(value: string): string | undefined {
  const text = value.replace(/\s+/g, " ").trim();
  if (!text || containsHiddenFormat(text)) return undefined;
  const chars = [...redactForPersistence(text)];
  return chars.length > TEXT_CHARS ? `${chars.slice(0, TEXT_CHARS - 1).join("")}…` : chars.join("");
}
const lines = (values: readonly string[]): string[] => values.flatMap((value) => line(value) ?? []);
const recent = (first: readonly string[], rest: readonly string[], max: number): string[] => [...new Set([...first, ...rest])].slice(0, max);

/**
 * An identifier the memory schema accepts for a check, readable enough to recognize its command. The command is
 * classified before its separators go, because a secret such as `--token=…` is not recognizable afterwards.
 */
export function invariantId(command: string): string {
  const name = redactForPersistence(command) !== command ? "" : command.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  return `${name || "check"}-${createHash("sha256").update(command).digest("hex").slice(0, 8)}`;
}

/** The next revision, or `previous` itself when nothing changed. */
export function advanceWorkingSet(previous: WorkingSet | undefined, facts: WorkingFacts): WorkingSet {
  const { newFailure, ...rest } = facts;
  const failure = newFailure === undefined ? undefined : line(newFailure);
  const next = {
    ...rest,
    changedPaths: recent(facts.changedPaths, previous?.changedPaths ?? [], MAX_PATHS),
    outstandingRequirementIds: facts.outstandingRequirementIds.slice(0, MAX_ITEMS),
    invariants: facts.invariants.slice(0, MAX_ITEMS),
    failedAttempts: failure ? recent([failure], previous?.failedAttempts ?? [], MAX_ATTEMPTS) : previous?.failedAttempts ?? [],
    blockers: facts.blockers.slice(0, MAX_ITEMS).flatMap((item) => { const detail = line(item.detail); return detail ? [{ kind: item.kind, detail }] : []; }),
    nextAction: facts.nextAction === null ? null : line(facts.nextAction) ?? null,
  };
  if (previous && JSON.stringify({ ...next, version: 1, revision: previous.revision }, sorted) === JSON.stringify(previous, sorted)) return previous;
  return { version: 1, revision: (previous?.revision ?? 0) + 1, ...next };
}
const sorted = (_key: string, value: unknown): unknown =>
  value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;

const isText = (value: unknown): value is string => typeof value === "string" && value.length <= 4096;
const isTexts = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max && value.every(isText);
const KINDS: readonly string[] = ["interrupted_effect", "failed_check", "stale_proof", "needs_input"];

/**
 * The saved index of `sessionId`, prepared for a resumed process. A check that passed earlier is not proof now, so it
 * becomes a `stale_proof` blocker. A record of another session, of an unknown version or of the wrong shape is ignored:
 * the ledger, the history and the operation records still restore the session.
 */
export function restoreWorkingSet(value: unknown, sessionId: string): WorkingSet | undefined {
  if (!value || typeof value !== "object") return undefined;
  const saved = value as WorkingSet;
  if (saved.version !== 1 || saved.sessionId !== sessionId || !Number.isSafeInteger(saved.revision) || saved.revision < 1) return undefined;
  if (saved.branch !== null && !isText(saved.branch) || saved.nextAction !== null && !isText(saved.nextAction)) return undefined;
  if (!["dev", "test", "release"].includes(saved.stage) || !isTexts(saved.changedPaths, MAX_PATHS) || !isTexts(saved.failedAttempts, MAX_ATTEMPTS) || !isTexts(saved.outstandingRequirementIds, MAX_ITEMS)) return undefined;
  if (!Array.isArray(saved.invariants) || saved.invariants.length > MAX_ITEMS || !saved.invariants.every((item) => isText(item?.id) && isText(item?.candidateId))) return undefined;
  if (!Array.isArray(saved.blockers) || saved.blockers.length > MAX_ITEMS || !saved.blockers.every((item) => KINDS.includes(item?.kind) && isText(item?.detail))) return undefined;
  if (!saved.invariants.length) return saved;
  const stale = saved.invariants.map((item) => ({ kind: "stale_proof" as const, detail: `${item.id} passed before the restart and must run again` }));
  return { ...saved, revision: saved.revision + 1, invariants: [], blockers: [...stale, ...saved.blockers].slice(0, MAX_ITEMS) };
}

const mirrorPath = (file: string): boolean => {
  try {
    encodeMemory("working", { session_id: "check", active_goal: null, modified_files: [file], verified_invariants: [], failed_attempts: [], next_step: null, tokens: 0 });
    return true;
  } catch { return false; }
};

/** The model-facing projection. Oldest attempts go first when it is too large, then oldest paths, then checks. */
export function toWorkingState(set: WorkingSet, goal: string | undefined): WorkingState {
  const attempts = lines(set.failedAttempts);
  const files = set.changedPaths.filter(mirrorPath).slice(0, MIRROR_PATHS);
  const checks = set.invariants.map((item) => item.id);
  const open = set.blockers.find((item) => item.kind !== "failed_check");
  const next = open ? `${open.kind.replace("_", " ")}: ${open.detail}` : set.nextAction;
  for (;;) {
    const state: WorkingState = {
      session_id: set.sessionId, active_goal: goal === undefined ? null : line(goal) ?? null, modified_files: files,
      verified_invariants: checks, failed_attempts: attempts, next_step: next === null ? null : line(next) ?? null, tokens: 0,
    };
    state.tokens = Math.ceil(Buffer.byteLength(JSON.stringify(state), "utf8") / 4);
    try { encodeMemory("working", state); return state; } catch (error) {
      if (!attempts.pop() && !files.pop() && !checks.pop()) throw error;
    }
  }
}

export function toSessionDigest(set: WorkingSet, goal: string | undefined, outcome: string, now: Date): SessionDigest {
  const files = set.changedPaths.filter(mirrorPath).slice(0, MIRROR_PATHS);
  const summary = line([goal ?? "No recorded objective", `outcome ${outcome}`, ...(set.failedAttempts[0] ? [`last failure: ${set.failedAttempts[0]}`] : [])].join("; ")) ?? `outcome ${outcome}`;
  for (;;) {
    const digest: SessionDigest = { session_id: set.sessionId, timestamp: now.toISOString(), branch: set.branch, summary, touched_paths: files, promoted_fact_ids: [], tokens: 0 };
    digest.tokens = Math.ceil(Buffer.byteLength(JSON.stringify(digest), "utf8") / 4);
    try { encodeMemory("digest", { ...digest, store_id: "0".repeat(64) }); return digest; } catch (error) { if (!files.pop()) throw error; }
  }
}

/**
 * Refreshes the workspace mirror, and the session digest once a turn has settled. A project that never used project
 * memory is left untouched. Returns why the mirror is out of date; the protected copy is already saved by then.
 */
export function publishWorkingMemory(input: {
  readonly workspace: string; readonly homeDir: string; readonly set: WorkingSet; readonly goal: string | undefined;
  readonly settled?: { readonly outcome: string; readonly now: Date };
}): { readonly written: boolean; readonly problem?: string } {
  try {
    if (!fs.existsSync(memoryPaths(input.workspace, input.homeDir).projectFacts)) return { written: false };
    const target = { workspace: input.workspace, homeDir: input.homeDir, trusted: true };
    saveWorkingState({ ...target, state: toWorkingState(input.set, input.goal) });
    if (input.settled && input.set.changedPaths.length) saveSessionDigest({ ...target, digest: toSessionDigest(input.set, input.goal, input.settled.outcome, input.settled.now) });
    return { written: true };
  } catch (error) {
    return { written: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

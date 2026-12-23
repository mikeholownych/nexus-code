import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isWorkspaceTrusted } from "../workspace_trust.js";
import { KnowledgeGraph, type KnowledgeEntry } from "../knowledge.js";
import { KnowledgeSuggestions } from "../knowledge_suggestions.js";
import { resolveChildUnitEvidence } from "../knowledge_operation_evidence.js";
import { redactForPersistence } from "./persistence_protection.js";

type Entry = Readonly<Pick<KnowledgeEntry, "key" | "value" | "category"> & { refs: readonly string[] }>;
export interface ChildMemorySnapshot {
  readonly id: string;
  readonly workspace: string;
  readonly role: string;
  readonly displayWorkspace?: string;
  readonly scope: string | undefined;
  readonly revision: string;
  readonly entries: readonly Entry[];
  readonly evidenceRefs: readonly string[];
}
interface ParentMemory {
  readonly workspace: string;
  readonly scope: string | undefined;
  readonly revision: string;
  readonly entries: readonly Entry[];
}
const context = new AsyncLocalStorage<ChildMemorySnapshot>();
const batches = new WeakMap<object, ParentMemory>();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function readParentMemory(workspace: string): ParentMemory {
  const graph = new KnowledgeGraph(workspace, { readOnly: true, trusted: isWorkspaceTrusted(workspace) });
  const entries = graph.isTrusted() ? graph.list().map(({ key, value, category, provenance }) =>
    Object.freeze({ key, value, category, refs: Object.freeze((provenance?.sourceRefs ?? [])
      .filter(ref => /^operation\/[A-Za-z0-9_-]+\/unit\/\d{1,6}$/.test(ref))) })).sort((a, b) => a.key.localeCompare(b.key)) : [];
  let scope: string | undefined;
  try { scope = new KnowledgeSuggestions(workspace, { readOnly: true }).scopeFingerprint(); } catch { /* No writable scope. */ }
  return Object.freeze({ workspace, scope, entries: Object.freeze(entries), revision: hash([workspace, scope, entries]) });
}

/** One parent revision per admission batch. Nested delegates can only narrow their inherited view. */
export function captureChildMemory(workspace: string, role: string, batch?: object): ChildMemorySnapshot {
  const inherited = context.getStore();
  let parent = batch && batches.get(batch);
  if (!parent) {
    parent = readParentMemory(workspace);
    if (inherited) {
      const entries = inherited.workspace === workspace ? parent.entries.flatMap(e => {
        const prior = inherited.entries.find(i => i.key === e.key && i.value === e.value && i.category === e.category);
        return prior ? [Object.freeze({ ...e, refs: Object.freeze(e.refs.filter(ref => prior.refs.includes(ref))) })] : [];
      }) : [];
      parent = Object.freeze({ ...parent, entries: Object.freeze(entries) });
    }
    if (batch) batches.set(batch, parent);
  }
  if (parent.workspace !== workspace) throw new Error("Parent workspace changed during admission");
  const allowed = ["researcher", "semantic_explorer", "explorer"].includes(role) ? ["architecture", "dependency"]
    : ["implementer", "coder"].includes(role) ? ["architecture", "dependency", "idiom", "troubleshooting", "rule"]
    : [];
  const entries = Object.freeze(parent.entries.filter(e => allowed.includes(e.category)));
  return Object.freeze({ workspace, role, scope: parent.scope, revision: parent.revision, entries,
    id: parent.revision, evidenceRefs: Object.freeze([...new Set(entries.flatMap(e => e.refs))]) });
}

export function assertChildMemoryCurrent(snapshot: ChildMemorySnapshot): void {
  const current = readParentMemory(snapshot.workspace);
  if (!snapshot.scope || current.revision !== snapshot.revision) throw new Error("parent_changed");
}

export function withChildMemory<T>(snapshot: ChildMemorySnapshot, run: () => T): T {
  return context.run(snapshot, run);
}
export function childMemoryPrompt(workspace?: string): string | undefined {
  const snapshot = context.getStore();
  if (!snapshot) return undefined;
  if (workspace !== undefined && workspace !== (snapshot.displayWorkspace ?? snapshot.workspace)) return "";
  return snapshot.entries.length ? "### Parent memory snapshot (unverified, not evidence)\n" +
    snapshot.entries.map(e => `- [${e.category}] ${e.key}: ${e.value}`).join("\n") +
    (snapshot.evidenceRefs.length ? `\nParent source references: ${JSON.stringify(snapshot.evidenceRefs)}` : "") + "\n" : "";
}

export interface DistilledFinding {
  child_id: string; attempt_id: string; snapshot_id: string;
  category: "architecture" | "build_env" | "invariant" | "pitfall" | "user_correction";
  scope_paths: string[]; statement: string; evidence_ref: string;
}
const categories = new Set(["architecture", "build_env", "invariant", "pitfall", "user_correction"]);
/** Reject the entire response on malformed or excessive output; never slice JSON or evidence. */
export function parseDistillation(raw: string, binding: { child: string; attempt: string; snapshot: string }): DistilledFinding[] {
  if (Buffer.byteLength(raw, "utf8") > 2048) throw new Error("Distillation exceeds 2 KiB");
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || value.length > 4) throw new Error("Invalid candidate count");
  return value.map((v: DistilledFinding) => {
    if (!v || typeof v !== "object" || Object.keys(v).sort().join(",") !== "attempt_id,category,child_id,evidence_ref,scope_paths,snapshot_id,statement" ||
      v.child_id !== binding.child || v.attempt_id !== binding.attempt || v.snapshot_id !== binding.snapshot ||
      !categories.has(v.category) || typeof v.statement !== "string" || !v.statement.trim() ||
      [...v.statement].length > 400 || /[\p{Cc}\p{Cs}]/u.test(v.statement) ||
      typeof v.evidence_ref !== "string" || !/^operation\/[A-Za-z0-9_-]+\/(?:unit|verification)\/\d{1,6}$/.test(v.evidence_ref) ||
      !Array.isArray(v.scope_paths) || v.scope_paths.length > 16 ||
      !v.scope_paths.every(p => typeof p === "string" && p.length > 0 && !p.includes("\\") && p.split("/").every(s => s && s !== "." && s !== "..")) ||
      JSON.stringify(redactForPersistence(v)) !== JSON.stringify(v)) throw new Error("Invalid candidate");
    return { ...v, scope_paths: [...v.scope_paths] };
  });
}

/** Suggestions are staged for operator review. The store guard encloses all freshness checks. */
export function mergeChildFindings(workspace: string, snapshot: ChildMemorySnapshot,
  findings: readonly DistilledFinding[], authorizedRefs: readonly string[] = snapshot.evidenceRefs, authorizedScope: readonly string[] = ["*"]): { accepted: string[]; dropped: string[] } {
  const accepted: string[] = [], dropped: string[] = [];
  const store = new KnowledgeSuggestions(workspace, { resolveEvidence: ref => authorizedRefs.includes(ref) ? resolveChildUnitEvidence(workspace, ref) : undefined });
  const ordered = [...findings].sort((a,b) => a.child_id.localeCompare(b.child_id) ||
    a.attempt_id.localeCompare(b.attempt_id) || a.evidence_ref.localeCompare(b.evidence_ref));
  for (const f of ordered) {
    const key = hash([f.category, f.statement.trim(), [...f.scope_paths].sort()]);
    try {
      if (f.snapshot_id !== snapshot.id || !authorizedScope.length ||
        (!authorizedScope.includes("*") && (!f.scope_paths.length ||
          !f.scope_paths.every(p => authorizedScope.some(root => p === root || p.startsWith(root.replace(/\/$/, "") + "/")))))) {
        throw new Error("scope_or_snapshot_changed");
      }
      const evidence = authorizedRefs.includes(f.evidence_ref) ? resolveChildUnitEvidence(workspace, f.evidence_ref) : undefined;
      if (!evidence) throw new Error("source_unavailable");
      const category = f.category === "architecture" ? "architecture" : f.category === "invariant" ? "rule" :
        f.category === "pitfall" ? "troubleshooting" : "dependency";
      const result = store.propose({ key, value: f.statement, category, sourceRefs: [f.evidence_ref], paths: f.scope_paths }, {
        scope: snapshot.scope ?? "", deduplicate: true, evidence: new Map([[f.evidence_ref, evidence]]),
        revalidate: () => {
          assertChildMemoryCurrent(snapshot);
        },
      });
      if (!accepted.includes(result.id)) accepted.push(result.id);
    } catch (error) { dropped.push(error instanceof Error ? error.message : "revalidation_failed"); }
  }
  return { accepted, dropped };
}

interface PendingFindings {
  snapshot: ChildMemorySnapshot;
  findings: DistilledFinding[];
  refs: readonly string[];
  scope: readonly string[];
}
const pendingBatches = new WeakMap<object, PendingFindings[]>();

/** Queue results until the scheduler has settled every unit in this batch. */
export function queueChildFindings(batch: object, item: PendingFindings): void {
  const pending = pendingBatches.get(batch) ?? [];
  pending.push(item);
  pendingBatches.set(batch, pending);
}

export function flushChildFindings(batch: object, completed: ReadonlySet<string>): void {
  const pending = pendingBatches.get(batch) ?? [];
  pendingBatches.delete(batch);
  const ordered = pending.flatMap(item => item.findings
    .filter(f => completed.has(f.child_id))
    .map(finding => ({ ...item, finding })))
    .sort((a, b) => a.finding.child_id.localeCompare(b.finding.child_id) ||
      a.finding.attempt_id.localeCompare(b.finding.attempt_id) ||
      a.finding.evidence_ref.localeCompare(b.finding.evidence_ref) ||
      hash(a.finding).localeCompare(hash(b.finding)));
  for (const item of ordered) {
    mergeChildFindings(item.snapshot.workspace, item.snapshot, [item.finding], item.refs, item.scope);
  }
}

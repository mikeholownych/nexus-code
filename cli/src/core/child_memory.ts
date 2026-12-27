import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import os from "node:os";
import { isWorkspaceTrusted } from "../workspace_trust.js";
import { KnowledgeGraph, type KnowledgeEntry } from "../knowledge.js";
import { KnowledgeSuggestions } from "../knowledge_suggestions.js";
import { resolveChildUnitEvidence } from "../knowledge_operation_evidence.js";
import { redactForPersistence } from "./persistence_protection.js";

export type ChildMemoryStage = "dev" | "test" | "release";
export type ChildMemoryCategory = "architecture" | "build_env" | "invariant" | "pitfall";
export type ChildMemoryEntry = Readonly<Pick<KnowledgeEntry, "key" | "value" | "category"> & {
  refs: readonly string[];
  paths: readonly string[];
  invalidScope: boolean;
  stages: readonly ChildMemoryStage[];
  hosts: readonly string[];
  tools: readonly string[];
  pinned: boolean;
}>;
export interface ChildMemoryAllowance {
  readonly categories: readonly ChildMemoryCategory[];
  /** Empty means no path target was authorized; only unscoped memory may be considered. */
  readonly paths: readonly string[];
  readonly pathCompatible: boolean;
  readonly allowUnscoped: boolean;
  readonly stage: ChildMemoryStage | undefined;
  readonly stageCompatible: boolean;
  readonly host: string;
  readonly tools: readonly string[];
  readonly maxTokens: number;
  readonly write: "none" | "candidate";
  readonly pinnedOnly: boolean;
}
export interface ChildMemorySnapshot {
  readonly id: string;
  readonly workspace: string;
  readonly role: string;
  readonly displayWorkspace?: string;
  readonly scope: string | undefined;
  readonly allowance: ChildMemoryAllowance;
  readonly revision: string;
  readonly entries: readonly ChildMemoryEntry[];
  readonly evidenceRefs: readonly string[];
  /** What the admitted entries cost against `allowance.maxTokens`, and how many eligible ones did not fit. */
  readonly usedTokens: number;
  readonly omitted: number;
}
interface ParentMemory {
  readonly workspace: string;
  readonly scope: string | undefined;
  readonly revision: string;
  readonly entries: readonly ChildMemoryEntry[];
}
const context = new AsyncLocalStorage<ChildMemorySnapshot>();
const batches = new WeakMap<object, ParentMemory>();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function parseTags(tags: readonly string[] | undefined) {
  const result = { paths: [] as string[], stages: [] as ChildMemoryStage[], hosts: [] as string[], tools: [] as string[], pinned: false, invalidScope: false };
  for (const tag of tags ?? []) {
    if (tag === "pinned" || tag === "pinned:true") { result.pinned = true; continue; }
    const split = tag.indexOf(":");
    if (split < 1) continue;
    const kind = tag.slice(0, split), value = tag.slice(split + 1).trim();
    if (kind === "path") {
      if (value && !value.includes("\\") && value.split("/").every(part => part && part !== "." && part !== "..")) result.paths.push(value);
      else result.invalidScope = true;
    } else if (kind === "stage") {
      if (["dev", "test", "release"].includes(value)) result.stages.push(value as ChildMemoryStage);
      else result.invalidScope = true;
    } else if (kind === "host") {
      if (/^[A-Za-z0-9_.-]{1,128}$/.test(value)) result.hosts.push(value);
      else result.invalidScope = true;
    } else if (kind === "tool") {
      if (/^[a-z][a-z0-9_]{0,63}$/.test(value)) result.tools.push(value);
      else result.invalidScope = true;
    }
  }
  return result;
}

function categoryFor(entry: Pick<KnowledgeEntry, "category">): ChildMemoryCategory {
  return entry.category === "idiom" || entry.category === "architecture" ? "architecture"
    : entry.category === "dependency" ? "build_env"
    : entry.category === "troubleshooting" ? "pitfall" : "invariant";
}

function rolePolicy(role: string): Pick<ChildMemoryAllowance, "categories" | "maxTokens" | "write" | "pinnedOnly"> {
  if (["researcher", "semantic_explorer", "explorer", "call_site_analyzer"].includes(role)) return { categories: ["architecture", "build_env"], maxTokens: 1000, write: "candidate", pinnedOnly: false };
  if (["implementer", "coder"].includes(role)) return { categories: ["architecture", "build_env", "invariant", "pitfall"], maxTokens: 2500, write: "candidate", pinnedOnly: false };
  if (role === "test_writer") return { categories: ["build_env", "invariant", "pitfall"], maxTokens: 1500, write: "candidate", pinnedOnly: false };
  // Frozen reviewers have a separate evidence channel and never inherit ambient memory.
  if (["security_reviewer", "acceptance_reviewer", "reviewer"].includes(role)) return { categories: [], maxTokens: 1000, write: "none", pinnedOnly: true };
  return { categories: ["invariant"], maxTokens: 1000, write: "none", pinnedOnly: true };
}

function normalizePaths(paths: readonly string[] | undefined): readonly string[] {
  if (!paths) return Object.freeze([]);
  const normalized = [...new Set(paths.map(value => value.replace(/^\.\//, "")).filter(value =>
    value === "*" || (value.length > 0 && !value.includes("\\") && value.split("/").every(part => part && part !== "." && part !== ".."))))].sort();
  return Object.freeze(normalized);
}

function validPathScope(paths: readonly string[] | undefined): boolean {
  return !paths || paths.every(value => typeof value === "string" && (value === "*" ||
    (value.length > 0 && !value.includes("\\") && value.split("/").every(part => part && part !== "." && part !== ".."))));
}

function pathAllowed(entryPaths: readonly string[], allowed: readonly string[], allowUnscoped: boolean): boolean {
  if (!entryPaths.length) return allowUnscoped && allowed.length === 0;
  if (!allowed.length) return false;
  return entryPaths.some(path => allowed.some(root => root === "*" || path === root || path.startsWith(root.replace(/\/$/, "") + "/")));
}

function intersectPaths(parent: readonly string[], child: readonly string[]): readonly string[] {
  if (!parent.length || !child.length) return Object.freeze([]);
  if (parent.includes("*")) return normalizePaths(child);
  if (child.includes("*")) return normalizePaths(parent);
  const result: string[] = [];
  for (const a of parent) for (const b of child) {
    if (a === b || a.startsWith(b.replace(/\/$/, "") + "/")) result.push(a);
    else if (b.startsWith(a.replace(/\/$/, "") + "/")) result.push(b);
  }
  return normalizePaths(result);
}

function readParentMemory(workspace: string): ParentMemory {
  const graph = new KnowledgeGraph(workspace, { readOnly: true, trusted: isWorkspaceTrusted(workspace) });
  const entries = graph.isTrusted() ? graph.list().map(({ key, value, category, provenance, tags }) =>
    Object.freeze({ key, value, category, ...parseTags(tags), refs: Object.freeze((provenance?.sourceRefs ?? [])
      .filter(ref => /^operation\/[A-Za-z0-9_-]+\/unit\/\d{1,6}$/.test(ref))) })).sort((a, b) => a.key.localeCompare(b.key)) : [];
  let scope: string | undefined;
  try { scope = new KnowledgeSuggestions(workspace, { readOnly: true }).scopeFingerprint(); } catch { /* No writable scope. */ }
  return Object.freeze({ workspace, scope, entries: Object.freeze(entries), revision: hash([workspace, scope, entries]) });
}

/** One parent revision per admission batch. Nested delegates can only narrow their inherited view. */
export function captureChildMemory(workspace: string, role: string, batch?: object, requested: {
  paths?: readonly string[]; stage?: ChildMemoryStage; host?: string; tools?: readonly string[];
} = {}): ChildMemorySnapshot {
  const inherited = context.getStore();
  let parent = batch && batches.get(batch);
  if (!parent) {
    parent = readParentMemory(workspace);
    if (batch) batches.set(batch, parent);
  }
  if (parent.workspace !== workspace) throw new Error("Parent workspace changed during admission");
  if (inherited) {
    const entries = inherited.workspace === workspace ? parent.entries.flatMap(e => {
      const prior = inherited.entries.find(i => i.key === e.key && i.value === e.value && i.category === e.category);
      return prior ? [Object.freeze({ ...e, refs: Object.freeze(e.refs.filter(ref => prior.refs.includes(ref))) })] : [];
    }) : [];
    parent = Object.freeze({ ...parent, entries: Object.freeze(entries) });
  }
  const policy = rolePolicy(role);
  let categories = [...policy.categories];
  let paths = normalizePaths(requested.paths);
  let pathCompatible = validPathScope(requested.paths);
  let allowUnscoped = paths.length === 0;
  let stage = requested.stage;
  let stageCompatible = true;
  let host = requested.host ?? os.hostname();
  let tools = [...new Set(requested.tools ?? [])].sort();
  let maxTokens = policy.maxTokens;
  let write = policy.write;
  let pinnedOnly = policy.pinnedOnly;
  if (inherited) {
    categories = categories.filter(category => inherited.allowance.categories.includes(category));
    const requestedHasPath = paths.length > 0;
    paths = intersectPaths(inherited.allowance.paths, paths);
    pathCompatible = pathCompatible && inherited.allowance.pathCompatible;
    allowUnscoped = inherited.allowance.allowUnscoped && !requestedHasPath && inherited.allowance.paths.length === 0;
    if (stage === undefined) stage = inherited.allowance.stage;
    else if (stage !== inherited.allowance.stage) { stage = undefined; stageCompatible = false; }
    stageCompatible = stageCompatible && inherited.allowance.stageCompatible;
    if (host !== inherited.allowance.host) host = "";
    tools = tools.filter(tool => inherited.allowance.tools.includes(tool));
    maxTokens = Math.min(maxTokens, inherited.allowance.maxTokens);
    if (inherited.allowance.write === "none") write = "none";
    pinnedOnly = pinnedOnly || inherited.allowance.pinnedOnly;
  }
  const allowance: ChildMemoryAllowance = Object.freeze({ categories: Object.freeze(categories),
    paths, pathCompatible, allowUnscoped: allowUnscoped && pathCompatible, stage, stageCompatible, host, tools: Object.freeze(tools), maxTokens, write, pinnedOnly });
  const currentHost = os.hostname();
  const eligible = parent.entries.filter(e => !e.invalidScope && allowance.pathCompatible && allowance.categories.includes(categoryFor(e)) &&
    (!allowance.pinnedOnly || e.pinned) &&
    allowance.stageCompatible && (!e.stages.length || (allowance.stage !== undefined && e.stages.includes(allowance.stage))) &&
    (!e.hosts.length || e.hosts.includes(allowance.host)) &&
    (!e.tools.length || e.tools.some(tool => allowance.tools.includes(tool))) &&
    pathAllowed(e.paths, allowance.paths, allowance.allowUnscoped) && allowance.host === currentHost);
  let usedBytes = Buffer.byteLength("### Parent memory snapshot (unverified, not evidence)\n", "utf8");
  const fitting = Object.freeze(eligible.filter(e => {
    const bytes = Buffer.byteLength(`- [${categoryFor(e)}] ${e.key}: ${e.value}\n`, "utf8");
    if (usedBytes + bytes > allowance.maxTokens) return false;
    usedBytes += bytes;
    return true;
  }));
  // Identifies the memory this child may be given. The workspace fingerprint is left out: it moves with any write, and on
  // macOS it is unavailable once there is an untracked file. `revision` covers it and is checked separately
  // (assertChildMemoryCurrent). Without a fingerprint the entries are withheld, which only narrows what was admitted.
  const id = hash([workspace, role, allowance, fitting]);
  const entries = parent.scope ? fitting : Object.freeze([]);
  return Object.freeze({ workspace, role, scope: parent.scope, revision: parent.revision, allowance, entries,
    id, evidenceRefs: Object.freeze([...new Set(entries.flatMap(e => e.refs))]),
    usedTokens: entries.length ? usedBytes : 0, omitted: eligible.length - entries.length });
}

export function assertChildMemoryCurrent(snapshot: ChildMemorySnapshot): void {
  const current = readParentMemory(snapshot.workspace);
  if (!snapshot.scope || snapshot.allowance.host !== os.hostname() || current.revision !== snapshot.revision) throw new Error("parent_changed");
}

export function withChildMemory<T>(snapshot: ChildMemorySnapshot, run: () => T): T {
  return context.run(snapshot, run);
}
export function currentChildMemory(workspace?: string): ChildMemorySnapshot | undefined {
  const snapshot = context.getStore();
  if (!snapshot || (workspace !== undefined && workspace !== (snapshot.displayWorkspace ?? snapshot.workspace))) return undefined;
  return snapshot;
}
export function hasChildMemoryContext(): boolean { return context.getStore() !== undefined; }
export function childMemoryAllowsWrite(workspace?: string): boolean {
  return currentChildMemory(workspace)?.allowance.write === "candidate";
}
export function childMemoryEntries(workspace?: string): readonly ChildMemoryEntry[] | undefined {
  return currentChildMemory(workspace)?.entries;
}
export function childMemoryPrompt(workspace?: string): string | undefined {
  const snapshot = context.getStore();
  if (!snapshot) return undefined;
  if (workspace !== undefined && workspace !== (snapshot.displayWorkspace ?? snapshot.workspace)) return "";
  return snapshot.entries.length ? "### Parent memory snapshot (unverified, not evidence)\n" +
    snapshot.entries.map(e => `- [${categoryFor(e)}] ${e.key}: ${e.value}`).join("\n") + "\n" : "";
}

export interface DistilledFinding {
  child_id: string; attempt_id: string; snapshot_id: string;
  category: "architecture" | "build_env" | "invariant" | "pitfall";
  scope_paths: string[]; statement: string; evidence_ref: string;
}
/** What a child may propose. `user_correction` is the operator's own statement, so a child never offers one. */
const categories = new Set(["architecture", "build_env", "invariant", "pitfall"]);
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
      const findingCategory: ChildMemoryCategory | undefined = f.category === "architecture" ? "architecture"
        : f.category === "build_env" ? "build_env" : f.category === "invariant" ? "invariant"
        : f.category === "pitfall" ? "pitfall" : undefined;
      if (snapshot.allowance.write !== "candidate" || !findingCategory ||
        !snapshot.allowance.categories.includes(findingCategory) || f.snapshot_id !== snapshot.id || !authorizedScope.length ||
        (!authorizedScope.includes("*") && (!f.scope_paths.length ||
          !f.scope_paths.every(p => authorizedScope.some(root => p === root || p.startsWith(root.replace(/\/$/, "") + "/"))))) ||
        !snapshot.allowance.paths.length || (!snapshot.allowance.paths.includes("*") &&
          (!f.scope_paths.length || !f.scope_paths.every(p => snapshot.allowance.paths.some(root => p === root || p.startsWith(root.replace(/\/$/, "") + "/")))))) {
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

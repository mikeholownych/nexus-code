import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computeCandidateIdentitySync } from "./core/candidate.js";
import { ensurePrivateDir } from "./core/durable_file.js";
import { acquireFileGuard, releaseFileGuard } from "./core/file_guard.js";
import { assertNoSensitivePersistenceContent, redactForPersistence, writeProtectedTextFile } from "./core/persistence_protection.js";
import { inspectWorkspaceGitSafety } from "./core/workspace_git_safety.js";
import { assertPrivateDir, readPrivateJson } from "./core/runner_store.js";
import type { KnowledgeCategory } from "./knowledge.js";
import { resolveKnowledgeOperationEvidence } from "./knowledge_operation_evidence.js";
import { resolveKnowledgeSessionEvidence } from "./knowledge_session_evidence.js";
import { originOf } from "./providers.js";
import { isPathStrictlyWithin } from "./path_within.js";
import { currentEntry, openRepo } from "./worktrunk/repo.js";

const MAX_RECORDS = 100;
const MAX_STORE_BYTES = 1024 * 1024;
const RETENTION_MS = 30 * 86_400_000;
const CATEGORIES: readonly KnowledgeCategory[] = ["idiom", "architecture", "dependency", "troubleshooting", "rule"];
const SOURCE_CLASSES = ["operator", "model", "tool", "verified_evidence"] as const;
const STATES = ["candidate", "reviewed", "promoted", "rejected", "expired", "deleted"] as const;
const SCOPE_CHANGES = {
  repository: "repository_changed",
  workspace: "workspace_changed",
  worktree: "worktree_changed",
  candidate: "candidate_changed",
} as const;

type ScopeChangeReason = typeof SCOPE_CHANGES[keyof typeof SCOPE_CHANGES];
type InvalidationCause =
  | { reason: ScopeChangeReason; observedDigest: string }
  | { reason: "source_revision_changed" | "source_class_changed"; sourceIndex: number; observedDigest: string };
type Invalidation = InvalidationCause & { observedAt: string };


export interface KnowledgeEvidence {
  source: typeof SOURCE_CLASSES[number];
  /** Digest of a durable record already scoped by the trusted resolver to this workspace. */
  revision: string;
}

interface EvidenceReference extends KnowledgeEvidence { ref: string }

export interface KnowledgeInferenceProvenance {
  resourceId: string;
  model: string;
  disclosure: "local" | "cloud";
  effectiveModel?: string;
  fallbackFrom?: string;
  policy: "local_preferred" | "operator_authorized_origin";
  authorizedOrigin?: string;
  fallbackReason?: "local_resource_failed" | "no_eligible_local_resource";
}

export interface KnowledgeProposal {
  key: string;
  value: string;
  category: KnowledgeCategory;
  sourceRefs: string[];
  paths?: string[];
}

interface SuggestionScope {
  repository: string;
  workspace: string;
  worktree: string;
  candidate: string;
}

type SuggestionState = typeof STATES[number];

interface StoredSuggestion {
  id: string;
  contentDigest: string;
  state: SuggestionState;
  proposal?: KnowledgeProposal;
  evidence?: EvidenceReference[];
  scope: SuggestionScope;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  actor?: string;
  decisions?: Array<{ state: SuggestionState; at: string; actor?: string }>;
  invalidation?: Invalidation;
  inference?: KnowledgeInferenceProvenance;
}

export interface KnowledgeSuggestion extends StoredSuggestion {
  validationStatus: "model_suggestion_unverified";
  redactionStatus: "screened";
  freshness: "current" | "stale" | "unknown";
}

export interface KnowledgeSuggestionOptions {
  /** Read-only workspace posture also applies to private suggestion state. */
  readOnly?: boolean;
  stateDir?: string;
  /** Production callers must resolve canonical references from durable records in this exact workspace. */
  resolveEvidence?: (ref: string) => KnowledgeEvidence | undefined;
  now?: () => number;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && value.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value);
}

function isList(value: unknown, max: number, limit: number): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every((item: unknown) => isText(item, limit));
}

function directoryId(directory: string): string {
  const stat = fs.statSync(directory);
  return sha256([directory, stat.dev, stat.ino]);
}

function inspectScope(workspace: string): SuggestionScope {
  if (!inspectWorkspaceGitSafety(workspace).safe) throw new Error("Cannot safely establish workspace identity for knowledge suggestions");
  const repo = openRepo(workspace);
  const worktree = currentEntry(repo);
  if (!worktree?.head) throw new Error("Knowledge suggestions require a Git worktree with a committed base");
  const candidate = computeCandidateIdentitySync(repo.cwd, {
    baseRef: worktree.head, includeUntracked: true, maxEntries: 4096, maxTotalBytes: 16 * 1024 * 1024,
  });
  return {
    repository: directoryId(repo.commonDir),
    workspace: directoryId(repo.cwd),
    worktree: directoryId(fs.realpathSync(worktree.path)),
    candidate: candidate.candidateId,
  };
}

function checkProtectedContent(value: unknown): void {
  assertNoSensitivePersistenceContent(value, "project knowledge suggestions");
  if (JSON.stringify(redactForPersistence(value)) !== JSON.stringify(value)) {
    throw new Error("Sensitive content cannot be persisted as a knowledge suggestion");
  }
}

function normalizeProposal(value: unknown): KnowledgeProposal {
  const item = value as Partial<KnowledgeProposal> | null;
  if (!item || typeof item !== "object" || Array.isArray(item) ||
    !isText(item.key, 120) || !isText(item.value, 3000) || !CATEGORIES.includes(item.category as KnowledgeCategory)) {
    throw new Error("Invalid knowledge suggestion");
  }
  if (!isList(item.sourceRefs, 12, 240) || item.sourceRefs.length === 0) {
    throw new Error("Invalid knowledge suggestion provenance references");
  }
  if (item.paths !== undefined && !isList(item.paths, 20, 240)) throw new Error("Invalid knowledge suggestion path scope");
  const paths = [...new Set(item.paths ?? [])].sort();
  if (paths.some((value) => value.includes("\\") || value.split("/").some((component) => !component || component === "." || component === ".."))) {
    throw new Error("Invalid knowledge suggestion path scope");
  }
  return {
    key: item.key.trim(),
    value: item.value.trim(),
    category: item.category!,
    sourceRefs: [...new Set(item.sourceRefs)].sort(),
    paths,
  };
}

function checkPathScopes(workspace: string, paths: string[]): void {
  for (const scope of paths) {
    const fullPath = path.resolve(workspace, scope);
    if (!isPathStrictlyWithin(fullPath, workspace)) throw new Error("Invalid knowledge suggestion path scope");
    let cursor = fullPath;
    while (cursor !== workspace) {
      const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) throw new Error("Invalid knowledge suggestion path scope through a symbolic link");
      cursor = path.dirname(cursor);
    }
  }
}

function validEvidence(value: unknown): value is KnowledgeEvidence {
  const evidence = value as KnowledgeEvidence | null;
  return Boolean(evidence && SOURCE_CLASSES.includes(evidence.source) && isDigest(evidence.revision));
}

function suggestionId(contentDigest: string, scope: SuggestionScope, evidence: EvidenceReference[]): string {
  return sha256([contentDigest, scope.repository, scope.workspace, scope.worktree, evidence]);
}

function validInvalidation(value: Invalidation): boolean {
  if (!value || typeof value !== "object" || !isDigest(value.observedDigest) ||
    typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt))) return false;
  if (value.reason === "source_revision_changed" || value.reason === "source_class_changed") {
    return Number.isSafeInteger(value.sourceIndex) && value.sourceIndex >= 0 && value.sourceIndex < 12;
  }
  return Object.values(SCOPE_CHANGES).includes(value.reason) && !("sourceIndex" in value);
}

function validInference(item: KnowledgeInferenceProvenance): boolean {
  if (!item || typeof item !== "object" ||
    !isText(item.resourceId, 120) || !isText(item.model, 240) ||
    (item.effectiveModel !== undefined && !isText(item.effectiveModel, 240)) ||
    (item.fallbackFrom !== undefined && !isText(item.fallbackFrom, 120))) return false;
  if (item.disclosure === "local") {
    return item.policy === "local_preferred" && item.authorizedOrigin === undefined && item.fallbackReason === undefined;
  }
  return item.disclosure === "cloud" && item.policy === "operator_authorized_origin" &&
    isText(item.authorizedOrigin, 240) && originOf(item.authorizedOrigin) === item.authorizedOrigin &&
    (item.fallbackReason === "local_resource_failed" || item.fallbackReason === "no_eligible_local_resource");
}

function validateStored(value: unknown): StoredSuggestion {
  const item = value as StoredSuggestion | null;
  if (!item || typeof item !== "object" || !isDigest(item.id) || !isDigest(item.contentDigest) || !STATES.includes(item.state) ||
    !item.scope || ![item.scope.repository, item.scope.workspace, item.scope.worktree, item.scope.candidate].every(isDigest) ||
    ![item.createdAt, item.updatedAt, item.expiresAt].every((v) => typeof v === "string" && Number.isFinite(Date.parse(v))) ||
    (item.actor !== undefined && !isText(item.actor, 120)) ||
    (item.invalidation !== undefined && !validInvalidation(item.invalidation)) ||
    (item.inference !== undefined && !validInference(item.inference)) ||
    (item.decisions !== undefined && (!Array.isArray(item.decisions) || item.decisions.length > 4 ||
      item.decisions.some((decision) => !decision || !STATES.includes(decision.state) ||
        typeof decision.at !== "string" || !Number.isFinite(Date.parse(decision.at)) ||
        (decision.actor !== undefined && !isText(decision.actor, 120)))))) {
    throw new Error("Invalid stored knowledge suggestion");
  }
  if (item.state === "deleted" || item.state === "expired" || (item.state === "rejected" && !item.proposal)) {
    if (item.proposal !== undefined || item.evidence !== undefined) throw new Error("Invalid knowledge suggestion tombstone");
    checkProtectedContent(item);
    return item;
  }
  const proposal = normalizeProposal(item.proposal);
  if (JSON.stringify(item.proposal) !== JSON.stringify(proposal) || item.contentDigest !== sha256(proposal) ||
    !Array.isArray(item.evidence) || item.evidence.length !== proposal.sourceRefs.length ||
    !item.evidence.every((evidence, index) => validEvidence(evidence) && evidence.ref === proposal.sourceRefs[index]) ||
    item.id !== suggestionId(item.contentDigest, item.scope, item.evidence)) {
    throw new Error("Invalid stored knowledge suggestion provenance or content digest");
  }
  checkProtectedContent(item);
  return item;
}

/** Private repository-worktree suggestion records. Model responses supply proposal data only. */
export class KnowledgeSuggestions {
  private readonly workspace: string;
  private readonly dir: string;
  private readonly file: string;

  constructor(workspace: string, private readonly options: KnowledgeSuggestionOptions = {}) {
    this.workspace = fs.realpathSync(workspace);
    this.dir = path.join(options.stateDir ?? process.env.NEXUS_STATE_DIR ?? path.join(os.homedir(), ".nexus"), "knowledge-suggestions");
    this.file = path.join(this.dir, `${sha256(this.workspace)}.json`);
  }

  scopeFingerprint(): string {
    return sha256(inspectScope(this.workspace));
  }

  propose(input: unknown, binding?: {
    scope: string;
    evidence: ReadonlyMap<string, KnowledgeEvidence>;
    inference?: KnowledgeInferenceProvenance;
    revalidate?: () => void;
    deduplicate?: boolean;
  }): KnowledgeSuggestion {
    const proposal = normalizeProposal(input);
    checkProtectedContent(proposal);
    const inference = binding?.inference;
    if (inference) {
      if (!validInference(inference)) throw new Error("Invalid knowledge suggestion inference provenance");
      checkProtectedContent(inference);
    }
    return this.update((records, now) => {
      binding?.revalidate?.();
      checkPathScopes(this.workspace, proposal.paths ?? []);
      const scope = inspectScope(this.workspace);
      if (binding && binding.scope !== sha256(scope)) throw new Error("Workspace changed while generating the knowledge suggestion");
      const evidence = proposal.sourceRefs.map((ref): EvidenceReference => {
        const resolved = this.resolveEvidence(ref);
        if (!validEvidence(resolved)) throw new Error("Knowledge suggestion provenance could not be resolved");
        if (binding) {
          const selected = binding.evidence.get(ref);
          if (!selected || selected.revision !== resolved.revision || selected.source !== resolved.source) {
            throw new Error("Knowledge suggestion selected source changed during extraction");
          }
        }
        return { ref, source: resolved.source, revision: resolved.revision };
      });
      if (binding?.deduplicate) {
        // A record from another candidate or other evidence is a different claim: reusing it would drop the new evidence.
        const duplicate = records.find(entry => sha256(entry.scope) === sha256(scope) && !entry.invalidation &&
          sha256(entry.evidence ?? []) === sha256(evidence) && entry.proposal?.category === proposal.category &&
          entry.proposal.value === proposal.value && JSON.stringify(entry.proposal.paths ?? []) === JSON.stringify(proposal.paths ?? []));
        if (duplicate) return this.present(duplicate, scope, now);
      }
      const contentDigest = sha256(proposal);
      const id = suggestionId(contentDigest, scope, evidence);
      const prior = records.find((entry) => entry.id === id);
      if (prior) return this.present(prior, scope, now);
      if (records.length >= MAX_RECORDS) throw new Error("Knowledge suggestion store has reached its retention limit");
      const createdAt = new Date(now).toISOString();
      const record: StoredSuggestion = {
        id, contentDigest, scope, proposal, evidence,
        ...(inference ? { inference } : {}),
        state: "candidate", createdAt, updatedAt: createdAt, expiresAt: new Date(now + RETENTION_MS).toISOString(),
      };
      records.push(record);
      return this.present(record, scope);
    });
  }

  list(options: { state?: SuggestionState; persistInvalidations?: boolean } = {}): KnowledgeSuggestion[] {
    const records = this.load();
    const now = this.now();
    this.expire(records, now);
    const selected = options.state ? records.filter((record) => record.state === options.state) : records;
    if (!selected.length) return [];
    const scope = this.currentScope();
    const observed = new Map<string, Invalidation>();
    const persistInvalidations = !this.options.readOnly && options.persistInvalidations !== false;
    const result = selected.map((record) => {
      const previous = record.invalidation;
      const projection = this.present(record, scope, persistInvalidations ? now : undefined);
      if (!previous && record.invalidation) observed.set(record.id, record.invalidation);
      return projection;
    });
    if (observed.size) {
      const persisted = this.update((current) => {
        const applied = new Map<string, Invalidation>();
        for (const item of current) {
          const invalidation = observed.get(item.id);
          if (invalidation && item.evidence) {
            item.invalidation ??= invalidation;
            applied.set(item.id, item.invalidation);
          }
        }
        return applied;
      });
      for (const item of result) {
        if (observed.has(item.id)) item.invalidation = persisted.get(item.id);
      }
    }
    return result;
  }

  review(id: string, actor: string): KnowledgeSuggestion {
    return this.transition(id, actor, "reviewed", ["candidate"]);
  }

  reject(id: string, actor: string): KnowledgeSuggestion {
    return this.transition(id, actor, "rejected", ["candidate", "reviewed"]);
  }

  promote(id: string, actor: string): KnowledgeSuggestion {
    return this.transition(id, actor, "promoted", ["reviewed"]);
  }

  delete(id: string, actor: string): KnowledgeSuggestion {
    return this.transition(id, actor, "deleted", ["candidate", "reviewed", "rejected", "expired", "promoted"]);
  }

  /** Persist expiry and definitive invalidations without changing read-only inspection. */
  reconcile(): KnowledgeSuggestion[] {
    return this.update((records, now) => {
      const scope = records.length ? this.currentScope() : undefined;
      return records.map((record) => this.present(record, scope, now));
    });
  }

  private transition(id: string, actor: string, state: SuggestionState, allowed: SuggestionState[]): KnowledgeSuggestion {
    if (!isText(actor, 120)) throw new Error("A valid operator identity is required");
    checkProtectedContent(actor);
    const result = this.update((records, now) => {
      const item = records.find((entry) => entry.id === id);
      if (!item) throw new Error("Knowledge suggestion not found");
      const scope = this.currentScope();
      const before = this.present(item, scope, now);
      if (item.state === state) return before;
      if (!allowed.includes(item.state)) throw new Error(`Cannot transition a ${item.state} knowledge suggestion to ${state}`);
      if ((state === "reviewed" || state === "promoted") && before.freshness !== "current") {
        // Return the blocked outcome after writing the observation in this transaction.
        return undefined;
      }
      if (state === "promoted" && records.some((other) => other.state === "promoted" && other.id !== item.id && other.proposal?.key === item.proposal?.key && this.present(other, scope, now).freshness === "current")) {
        throw new Error("A current promoted suggestion already uses that knowledge key");
      }
      item.state = state;
      item.actor = actor;
      item.updatedAt = new Date(now).toISOString();
      (item.decisions ??= []).push({ state, at: item.updatedAt, actor });
      if (state === "deleted") {
        delete item.proposal;
        delete item.evidence;
      }
      return this.present(item, scope, now);
    });
    if (!result) throw new Error("Knowledge suggestion review or promotion requires fresh evidence");
    return result;
  }

  private currentScope(): SuggestionScope | undefined {
    try { return inspectScope(this.workspace); } catch { return undefined; }
  }

  private present(item: StoredSuggestion, scope?: SuggestionScope, now?: number): KnowledgeSuggestion {
    const observation = this.observeFreshness(item, scope);
    if (now !== undefined && observation.invalidate) {
      item.invalidation = { ...observation.invalidate, observedAt: new Date(now).toISOString() };
    }
    return { ...item, freshness: observation.freshness, validationStatus: "model_suggestion_unverified", redactionStatus: "screened" };
  }

  private observeFreshness(item: StoredSuggestion, scope?: SuggestionScope): {
    freshness: KnowledgeSuggestion["freshness"];
    invalidate?: InvalidationCause;
  } {
    if (item.invalidation) return { freshness: "stale" };
    if (!scope || !item.evidence) return { freshness: "unknown" };
    for (const key of ["repository", "workspace", "worktree", "candidate"] as const) {
      if (item.scope[key] !== scope[key]) {
        return { freshness: "stale", invalidate: { reason: SCOPE_CHANGES[key], observedDigest: scope[key] } };
      }
    }
    let unknown = false;
    for (const [sourceIndex, evidence] of item.evidence.entries()) {
      let current: KnowledgeEvidence | undefined;
      try { current = this.resolveEvidence(evidence.ref); } catch {}
      if (!validEvidence(current)) {
        unknown = true;
        continue;
      }
      if (evidence.revision !== current.revision || evidence.source !== current.source) {
        return {
          freshness: "stale",
          invalidate: {
            reason: evidence.source !== current.source ? "source_class_changed" : "source_revision_changed",
            sourceIndex,
            observedDigest: current.revision,
          },
        };
      }
    }
    return { freshness: unknown ? "unknown" : "current" };
  }

  private resolveEvidence(ref: string): KnowledgeEvidence | undefined {
    if (this.options.resolveEvidence) return this.options.resolveEvidence(ref);
    return ref.startsWith("operation/")
      ? resolveKnowledgeOperationEvidence(this.workspace, ref)
      : resolveKnowledgeSessionEvidence(this.workspace, ref);
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  private expire(records: StoredSuggestion[], now: number): void {
    for (const item of records) {
      if (!item.proposal || now < Date.parse(item.expiresAt)) continue;
      if (item.state !== "rejected") {
        item.state = "expired";
        item.updatedAt = new Date(now).toISOString();
        (item.decisions ??= []).push({ state: "expired", at: item.updatedAt });
      }
      delete item.proposal;
      delete item.evidence;
    }
  }

  private load(): StoredSuggestion[] {
    if (!fs.lstatSync(this.dir, { throwIfNoEntry: false })) return [];
    assertPrivateDir(this.dir);
    const raw = readPrivateJson(this.file, { label: "Knowledge suggestions", limit: MAX_STORE_BYTES });
    if (raw === undefined) return [];
    const data = raw as { version?: unknown; records?: unknown } | null;
    if (data?.version !== 1 || !Array.isArray(data.records) || data.records.length > MAX_RECORDS) {
      throw new Error("Invalid knowledge suggestion store schema");
    }
    const records = data.records.map(validateStored);
    if (new Set(records.map((record) => record.id)).size !== records.length) throw new Error("Duplicate knowledge suggestion records");
    return records;
  }

  private update<T>(callback: (records: StoredSuggestion[], now: number) => T): T {
    if (this.options.readOnly) throw new Error("Read-only mode blocks changes to knowledge suggestions");
    ensurePrivateDir(this.dir);
    assertPrivateDir(this.dir);
    const guard = acquireFileGuard(`${this.file}.guard`, { label: "Knowledge suggestions guard", waitMs: 1000 });
    if (!guard) throw new Error("Another operator command is updating knowledge suggestions");
    try {
      const records = this.load();
      const previous = JSON.stringify({ version: 1, records });
      const now = this.now();
      this.expire(records, now);
      const result = callback(records, now);
      const serialized = JSON.stringify({ version: 1, records });
      if (Buffer.byteLength(serialized) > MAX_STORE_BYTES) throw new Error("Knowledge suggestion store size limit reached");
      if (serialized !== previous) writeProtectedTextFile(this.file, serialized);
      return result;
    } finally {
      releaseFileGuard(guard);
    }
  }
}

/** Content-free operator audit projection. The full proposal stays in private state. */
export function knowledgeSuggestionAudit(
  workspace: string,
  selection?: string | { operationId: string },
): Array<Omit<KnowledgeSuggestion, "proposal">> {
  const operationRef = typeof selection === "object" ? `operation/${selection.operationId}` : undefined;
  return new KnowledgeSuggestions(workspace, { readOnly: true }).list()
    .filter((item) => !selection || item.evidence?.some(({ ref }) => operationRef
      ? ref === operationRef || ref.startsWith(`${operationRef}/`)
      : ref.startsWith(`${selection}:`)))
    .map(({ proposal: _proposal, ...audit }) => audit);
}
